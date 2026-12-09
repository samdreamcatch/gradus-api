/**
 * Server-only account deletion. Removes the caller's identity and personal
 * data while keeping shared history (threads, plans, invoices) coherent for
 * the other participants. See the account-deletion plan for the full rules.
 *
 * Shared by the web server functions (account-deletion.functions.ts) and the
 * `GET /api/v1/me/deletion-impact` and `DELETE /api/v1/me` routes (PRD §6.4
 * "Delete account", §7.12). The confirmation phrase, its input schema, and
 * the phrase check live in account-deletion-shared.ts (browser-safe) so the
 * web dialog can import them without reaching this module.
 */
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { deleteAuthUser, releaseStoreRowsForUser } from "./auth-user-deletion.server";

export type DeletionRole = "coach" | "parent" | "athlete" | "unknown";

export type DeletionResult = {
  role: DeletionRole;
  athletesDeleted: number;
  athletesTransferred: number;
};

/** A minor who would be left without an adult on file — see `listOrphanedMinors`. */
export type OrphanedMinor = { id: string; firstName: string; guardianEmail: string | null };

async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value.trim().toLowerCase());
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function cancelSubscription(
  subscriptionId: string | null,
  environment: string | null,
): Promise<void> {
  if (!subscriptionId) return;
  try {
    const { createStripeClient } = await import("@/lib/stripe.server");
    const stripe = createStripeClient((environment as "sandbox" | "live") ?? "sandbox");
    await stripe.subscriptions.cancel(subscriptionId);
  } catch (err) {
    console.error("[account-deletion] subscription cancel failed", err);
  }
}

/** Remove every voice note this user sent from the private bucket. */
async function deleteVoiceNotes(userId: string): Promise<void> {
  const { data } = await supabaseAdmin
    .from("messages")
    .select("audio_url")
    .eq("sender_user_id", userId)
    .not("audio_url", "is", null);
  const paths = (data ?? []).map((r) => r.audio_url).filter((p): p is string => !!p);
  if (paths.length === 0) return;
  const { error } = await supabaseAdmin.storage.from("voice-notes").remove(paths);
  if (error) console.error("[account-deletion] voice note cleanup failed", error);
}

async function deleteCoachResources(coachId: string): Promise<void> {
  const { data } = await supabaseAdmin
    .from("resources")
    .select("id, storage_path")
    .eq("coach_id", coachId);
  const rows = data ?? [];
  const paths = rows.map((r) => r.storage_path).filter((p): p is string => !!p);
  if (paths.length > 0) {
    const { error } = await supabaseAdmin.storage.from("resource-pdfs").remove(paths);
    if (error) console.error("[account-deletion] resource cleanup failed", error);
  }
  if (rows.length > 0) {
    await supabaseAdmin
      .from("resources")
      .delete()
      .in(
        "id",
        rows.map((r) => r.id),
      );
  }
}

/** De-identify an athlete record in place so coach history and invoices survive. */
async function deIdentifyAthlete(athleteId: string): Promise<void> {
  await supabaseAdmin
    .from("athletes")
    .update({
      first_name: "Former",
      last_name: "athlete",
      user_id: null,
      username: null,
      birthdate: null,
      motivation: "",
      guardian_email: null,
      guardian_claim_token: null,
      guardian_claim_code: null,
      invite_recipient: null,
    })
    .eq("id", athleteId);
}

/**
 * Fully erase an athlete who has no account of their own and no remaining
 * guardian. Nobody is left to control this profile, so a de-identified shell
 * would just be orphaned personal data. Tables without a cascading foreign key
 * are cleared first; the athlete row cascades the rest (plans, sessions,
 * coach links, invoices, invites).
 */
export async function purgeAthlete(athleteId: string): Promise<void> {
  const { data: rooms } = await supabaseAdmin
    .from("message_rooms")
    .select("id")
    .eq("athlete_id", athleteId);
  const roomIds = (rooms ?? []).map((r) => r.id);
  if (roomIds.length > 0) {
    const { data: audio } = await supabaseAdmin
      .from("messages")
      .select("audio_url")
      .in("room_id", roomIds)
      .not("audio_url", "is", null);
    const paths = (audio ?? []).map((r) => r.audio_url).filter((p): p is string => !!p);
    if (paths.length > 0) {
      const { error } = await supabaseAdmin.storage.from("voice-notes").remove(paths);
      if (error) console.error("[account-deletion] athlete voice note cleanup failed", error);
    }
    await supabaseAdmin.from("messages").delete().in("room_id", roomIds);
    await supabaseAdmin.from("message_rooms").delete().in("id", roomIds);
  }

  await supabaseAdmin.from("plan_sessions").delete().eq("athlete_id", athleteId);
  await supabaseAdmin.from("athlete_goals").delete().eq("athlete_id", athleteId);
  await supabaseAdmin.from("athlete_lesson_slots").delete().eq("athlete_id", athleteId);
  await supabaseAdmin.from("athlete_invite_codes").delete().eq("athlete_id", athleteId);
  await supabaseAdmin.from("athletes").delete().eq("id", athleteId);
}

function isMinor(birthdate: string | null): boolean {
  if (!birthdate) return false;
  const dob = new Date(birthdate);
  const eighteen = new Date(dob.getFullYear() + 18, dob.getMonth(), dob.getDate());
  return eighteen.getTime() > Date.now();
}

/**
 * Athletes under 18 who sign in themselves and whose only guardian is this
 * user — deleting the guardian would leave them with no adult on file.
 */
export async function listOrphanedMinors(userId: string): Promise<OrphanedMinor[]> {
  const { data: parent } = await supabaseAdmin
    .from("parent_profiles")
    .select("id")
    .eq("user_id", userId)
    .maybeSingle();
  if (!parent) return [];

  const { data: athletes } = await supabaseAdmin
    .from("athletes")
    .select("id, first_name, birthdate, user_id, guardian_email")
    .eq("parent_id", parent.id);

  const out: OrphanedMinor[] = [];
  for (const a of athletes ?? []) {
    if (!a.user_id || !isMinor(a.birthdate)) continue;
    const { data: coGuardians } = await supabaseAdmin
      .from("athlete_guardians")
      .select("parent_id")
      .eq("athlete_id", a.id)
      .neq("parent_id", parent.id);
    if ((coGuardians ?? []).length > 0) continue;
    out.push({ id: a.id, firstName: a.first_name, guardianEmail: a.guardian_email });
  }
  return out;
}

export type MinorChoice = { athleteId: string; action: "keep" | "delete" };

/** Release store rows for the minors this deletion will remove. */
async function releaseMinorStoreRows(
  userId: string,
  choiceFor: Map<string, MinorChoice["action"]>,
): Promise<void> {
  const ids = [...choiceFor].filter(([, a]) => a === "delete").map(([id]) => id);
  if (ids.length === 0) return;
  // Only athletes the delete branch will really remove: this parent's minors
  // with their own sign-in and no other guardian. The choices come from the
  // request, and anyone else (transferred, adult) keeps their store rows.
  const wanted = new Set(ids);
  const minors = (await listOrphanedMinors(userId)).filter((m) => wanted.has(m.id));
  if (minors.length === 0) return;
  const { data: athletes, error } = await supabaseAdmin
    .from("athletes")
    .select("user_id")
    .in(
      "id",
      minors.map((m) => m.id),
    );
  if (error) throw new Error(error.message);
  for (const a of athletes ?? []) {
    if (a.user_id) await releaseStoreRowsForUser(supabaseAdmin, a.user_id);
  }
}

export async function deleteAccountForUser(
  userId: string,
  email: string | null,
  initiatedBy: "self" | "admin",
  minorChoices: MinorChoice[] = [],
  options: { stopPlayRenewal?: boolean } = {},
): Promise<DeletionResult> {
  const choiceFor = new Map(minorChoices.map((c) => [c.athleteId, c.action]));
  let role: DeletionRole = "unknown";
  let athletesDeleted = 0;
  let athletesTransferred = 0;

  // First, before anything is gone: with the person's yes, stop the Google
  // Play subscription from renewing (Android PRD §6.8 B 10, N105). A failure
  // stops the deletion, so nobody is left paying for an account that is gone.
  if (options.stopPlayRenewal) await stopPlayRenewalFor(supabaseAdmin, userId);

  // Also before anything is gone: release the store rows of each minor the
  // parent chose to delete. A failure throws and stops the whole deletion,
  // so it can be retried, rather than purging the athlete with their
  // sign-in left behind or quietly keeping a child the parent asked to delete.
  await releaseMinorStoreRows(userId, choiceFor);

  await deleteVoiceNotes(userId);

  // ---- Coach ----
  const { data: coach } = await supabaseAdmin
    .from("coach_profiles")
    .select("id, stripe_subscription_id, subscription_environment")
    .eq("user_id", userId)
    .maybeSingle();

  if (coach) {
    role = "coach";
    await cancelSubscription(coach.stripe_subscription_id, coach.subscription_environment);
    await deleteCoachResources(coach.id);
    await supabaseAdmin
      .from("coach_profiles")
      .update({
        user_id: null,
        first_name: "A former",
        last_name: "coach",
      })
      .eq("id", coach.id);
  }

  // ---- Parent ----
  const { data: parent } = await supabaseAdmin
    .from("parent_profiles")
    .select("id, stripe_subscription_id, subscription_environment")
    .eq("user_id", userId)
    .maybeSingle();

  if (parent) {
    role = "parent";
    await cancelSubscription(parent.stripe_subscription_id, parent.subscription_environment);

    const { data: athletes } = await supabaseAdmin
      .from("athletes")
      .select("id, user_id, birthdate")
      .eq("parent_id", parent.id);

    for (const athlete of athletes ?? []) {
      const { data: coGuardians } = await supabaseAdmin
        .from("athlete_guardians")
        .select("parent_id")
        .eq("athlete_id", athlete.id)
        .neq("parent_id", parent.id);
      const successor = (coGuardians ?? [])[0]?.parent_id ?? null;
      if (successor) {
        await supabaseAdmin.from("athletes").update({ parent_id: successor }).eq("id", athlete.id);
        athletesTransferred += 1;
      } else if (athlete.user_id && isMinor(athlete.birthdate)) {
        // Minor with their own sign-in and no other guardian. Either an adult
        // stays reachable on the profile, or the athlete goes too — we never
        // leave a minor with no adult on file. Default is to keep.
        if (choiceFor.get(athlete.id) === "delete") {
          await supabaseAdmin.from("athletes").update({ parent_id: null }).eq("id", athlete.id);
          const athleteUserId = athlete.user_id;
          // Their store rows were released at the top (releaseMinorStoreRows).
          await purgeAthlete(athlete.id);
          try {
            await deleteAuthUser(supabaseAdmin, athleteUserId);
          } catch (error) {
            console.error("[account-deletion] athlete auth delete failed", error);
          }
          athletesDeleted += 1;
        } else {
          // guardian_email stays on file so recaps and copies keep reaching
          // the departing guardian's address.
          await supabaseAdmin.from("athletes").update({ parent_id: null }).eq("id", athlete.id);
        }
      } else if (athlete.user_id) {
        // Adult athlete with their own sign-in: just drop the guardian link.
        await supabaseAdmin
          .from("athletes")
          .update({
            parent_id: null,
            guardian_email: null,
            guardian_claim_token: null,
            guardian_claim_code: null,
            invite_recipient: null,
          })
          .eq("id", athlete.id);
      } else {
        // No successor guardian and no account of their own: nobody is left to
        // control this profile, so erase it rather than leave a shell behind.
        await supabaseAdmin.from("athletes").update({ parent_id: null }).eq("id", athlete.id);
        await purgeAthlete(athlete.id);
        athletesDeleted += 1;
      }
    }

    // PRD §6.13 A3: the consent ledger keeps a revoked record rather than
    // losing the row with the profile (the FK sets parent_id to null).
    try {
      const { revokeGuardianConsent } = await import("./guardian-verification.server");
      for (const athlete of athletes ?? []) {
        await revokeGuardianConsent(supabaseAdmin, {
          athleteId: athlete.id,
          parentId: parent.id,
          reason: "parent_account_deleted",
        });
      }
    } catch (err) {
      console.error("[account-deletion] consent revocation failed", err);
    }

    await supabaseAdmin.from("parent_profiles").delete().eq("id", parent.id);
  }

  // ---- Athlete account (adult / self-managed) ----
  const { data: ownAthletes } = await supabaseAdmin
    .from("athletes")
    .select("id")
    .eq("user_id", userId);

  for (const athlete of ownAthletes ?? []) {
    if (role === "unknown") role = "athlete";
    await deIdentifyAthlete(athlete.id);
  }

  await supabaseAdmin.from("deleted_accounts").insert({
    user_id: userId,
    role,
    initiated_by: initiatedBy,
    email_hash: email ? await sha256Hex(email) : null,
  });

  // Sign in with Apple: revoke Apple's grant before the auth user (and its
  // auth_identities rows, which cascade) disappear. Best-effort — a failed
  // or unconfigured revoke never blocks the deletion.
  try {
    const { revokeAppleIdentitiesForUser } = await import("@/lib/api/auth-broker");
    await revokeAppleIdentitiesForUser(supabaseAdmin, userId);
  } catch (err) {
    console.error("[account-deletion] apple revoke failed", err);
  }

  // Last: removing the auth user tombstones their messages via the DB trigger.
  await deleteAuthUser(supabaseAdmin, userId);

  return { role, athletesDeleted, athletesTransferred };
}

/** A plan Apple bills that is still live and renewing (PRD #70, §6.8 B 10); null otherwise. */
export async function renewingAppStorePlan(userId: string) {
  return renewingAppStorePlanFor(supabaseAdmin, userId);
}

/** A plan Google Play bills that is still charging and renewing (Android PRD §6.8 B 10); null otherwise. */
export async function renewingPlayPlan(userId: string) {
  return renewingPlayPlanFor(supabaseAdmin, userId);
}

export async function renewingPlayPlanFor(
  admin: typeof supabaseAdmin,
  userId: string,
): Promise<{ productId: string; accessEndsAt: string; autoRenew: boolean } | null> {
  const { chargingPlayPlanFor } = await import("./app-store-guards.server");
  for (const kind of ["coach", "team"] as const) {
    const plan = await chargingPlayPlanFor(admin, userId, kind);
    if (plan?.autoRenew) {
      return { productId: plan.productId, accessEndsAt: plan.accessEndsAt, autoRenew: true };
    }
  }
  return null;
}

/**
 * Stop every renewing Google Play plan of this account from being paid again
 * (`subscriptionsv2.cancel`, `DEVELOPER_REQUESTED_STOP_PAYMENTS`: the paid
 * period is kept, nothing is refunded). Throws 502 `play_cancel_failed` when
 * Google could not be told, so the caller does not delete the account yet.
 */
export async function stopPlayRenewalFor(
  admin: typeof supabaseAdmin,
  userId: string,
  deps: { api?: import("./play-api.server").PlayApi | null } = {},
): Promise<string[]> {
  const { playRowsForUser, playApi } = await import("./play-subscriptions.server");
  const { isCharging } = await import("./play-state");
  const { ApiError } = await import("./api/errors");
  const now = new Date();
  let rows;
  try {
    rows = await playRowsForUser(admin, userId);
  } catch (err) {
    if ((err as { code?: string }).code === "unavailable") return [];
    throw err;
  }
  const renewing = rows.filter((r) => isCharging(r, now) && r.auto_renew !== false);
  if (renewing.length === 0) return [];
  let api;
  try {
    api = playApi(deps);
  } catch {
    throw new ApiError({
      code: "play_cancel_failed",
      status: 502,
      message:
        "We couldn't stop your Google Play subscription right now. Try again, or cancel it in Google Play first.",
    });
  }
  const stopped: string[] = [];
  for (const row of renewing) {
    try {
      await api.cancel(row.purchase_token, "DEVELOPER_REQUESTED_STOP_PAYMENTS");
      stopped.push(row.purchase_token);
    } catch (err) {
      console.error("[account-deletion] play cancel failed", err);
      throw new ApiError({
        code: "play_cancel_failed",
        status: 502,
        message:
          "We couldn't stop your Google Play subscription. Try again, or cancel it in Google Play first.",
      });
    }
  }
  // Google confirms by notification; record what we asked for meanwhile.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (admin as any)
    .from("play_subscriptions")
    .update({ auto_renew: false })
    .in("purchase_token", stopped);
  return stopped;
}

export async function renewingAppStorePlanFor(
  admin: typeof supabaseAdmin,
  userId: string,
): Promise<{ productId: string; accessEndsAt: string; autoRenew: boolean } | null> {
  const { chargingAppStorePlan } = await import("./app-store-guards.server");
  for (const kind of ["coach", "team"] as const) {
    const plan = await chargingAppStorePlan(admin, userId, kind);
    if (plan?.autoRenew) {
      return { productId: plan.productId, accessEndsAt: plan.accessEndsAt, autoRenew: true };
    }
  }
  return null;
}
