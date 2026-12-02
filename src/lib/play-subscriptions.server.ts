/**
 * Google Play subscriptions (Android PRD A10 revised, §6.8 B 3–8, D, E;
 * milestone PB2): read what Google says about a purchase token, record it,
 * and put the winning plan on the buyer's profile.
 *
 * Three doors lead here: the app (`POST /me/play/purchases`), Google's
 * real-time developer notifications (`handlePlayNotification`) and the
 * reconcile job (`sweepPlayPlans`). Each hands a purchase token to
 * `recordPlayToken`, which reads Google (`subscriptionsv2.get`, the only
 * source of state), decides who the purchase belongs to, refuses what the
 * rules refuse (revoked with a full refund, never acknowledged), stores the
 * row, acknowledges an accepted purchase, and projects the owner's profile
 * through the store-agnostic projection (`store-projection.server.ts`).
 * Order does not matter: an older read never overwrites a newer one.
 */
import { z } from "zod";
import type { supabaseAdmin } from "@/integrations/supabase/client.server";
import { ApiError } from "./api/errors";
import { isCoachPlan, sandboxUnlocks } from "./app-store-products";
import type { AppStoreDeps } from "./app-store-notifications.server";
import { dbError } from "./db-error";
import type { GoogleFetch } from "./google-oauth.server";
import { createPlayApi, playApiConfig, PlayApiError, type PlayApi } from "./play-api.server";
import { acceptsPlayTest, playTestUnlocks } from "./play-products";
import {
  accessEndsAt,
  counts,
  isCharging,
  isLive,
  isLiveStatus,
  parseSubscription,
  pickLive,
  playStatus,
  readWins,
  subscriptionFields,
  type PlayRow,
  type PlayStatus,
  type PlaySubscription,
} from "./play-state";
import {
  fromPlay,
  isMissingTable,
  projectUser,
  releaseProfile,
  storeRowsForUser,
  webPlanLive,
  readProfile,
  type Role,
} from "./store-projection.server";

type Admin = typeof supabaseAdmin;
// The generated types gain this table once Lovable applies the migration.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const table = (admin: Admin): any => (admin as any).from("play_subscriptions");

export type PlayDeps = AppStoreDeps & {
  /** The Play Developer API; replaced in tests. `null` means no key is configured. */
  api?: PlayApi | null;
  fetch?: GoogleFetch;
};

export const isMissingPlayTable = isMissingTable;

function tableError(error: { code?: string; message?: string }): never {
  if (isMissingTable(error)) {
    throw new ApiError({
      code: "unavailable",
      status: 503,
      message: "Purchases can't be recorded right now. Try again shortly.",
    });
  }
  dbError(error);
}

/** The API client, or a 503 when the key is not configured: nothing can be read without Google. */
export function playApi(deps: PlayDeps): PlayApi {
  if (deps.api) return deps.api;
  if (deps.api === null) throw unavailable();
  const config = playApiConfig(deps.env);
  if (!config) throw unavailable();
  return createPlayApi(config, deps.fetch);
}

const unavailable = () =>
  new ApiError({
    code: "unavailable",
    status: 503,
    message: "Purchases can't be recorded right now. Try again shortly.",
  });

/* ------------------------------------------------------------- reading */

async function readRow(admin: Admin, token: string): Promise<PlayRow | null> {
  const res = await table(admin).select("*").eq("purchase_token", token).maybeSingle();
  if (res.error) tableError(res.error);
  return (res.data as PlayRow | null) ?? null;
}

export async function playRowsForUser(admin: Admin, userId: string): Promise<PlayRow[]> {
  const res = await table(admin).select("*").eq("user_id", userId);
  if (res.error) tableError(res.error);
  return (res.data ?? []) as PlayRow[];
}

/** The account a purchase names, when it still exists in the role the plan is for. */
async function accountForPlan(
  admin: Admin,
  userId: string | null,
  plan: PlaySubscription["plan"],
): Promise<string | null> {
  if (!userId) return null;
  const res = await admin
    .from(isCoachPlan(plan) ? "coach_profiles" : "parent_profiles")
    .select("id")
    .eq("user_id", userId)
    .maybeSingle();
  if (res.error) dbError(res.error);
  return res.data ? userId : null;
}

/** Whether a Gradus account exists at all for this id (any role). */
async function accountExists(admin: Admin, userId: string | null): Promise<boolean> {
  if (!userId) return false;
  const reads = await Promise.all(
    (["coach_profiles", "parent_profiles", "athletes"] as const).map((t) =>
      admin.from(t).select("id").eq("user_id", userId).limit(1),
    ),
  );
  for (const r of reads) if (r.error) dbError(r.error);
  return reads.some((r) => (r.data ?? []).length > 0);
}

/* ------------------------------------------------------------ outcomes */

export type PlayOutcome =
  /** Recorded; this account has it and it gives access now. */
  | "active"
  /** Recorded without access; Google has not confirmed payment (defensive, §6.8 B 6). */
  | "pending"
  /** Recorded; it gives no access any more. */
  | "ended"
  /** It belongs to another Gradus account. */
  | "other_account"
  /** A coach plan on a parent account, an athlete's report, or the reverse. */
  | "wrong_role"
  /** Refused and revoked with a full refund (§6.8 B 4). */
  | "refunded"
  /** Genuine, but not a plan this server records. */
  | "ignored"
  /** Google does not know this token. */
  | "invalid";

export type RefusalReason = "wrong_role" | "charging_elsewhere" | "duplicate_play";

export interface Reporter {
  userId: string;
  coach: { is_test?: boolean | null } | null;
  parent: { is_test?: boolean | null } | null;
}

export interface RecordTokenInput {
  purchaseToken: string;
  /** The signed-in account that sent it (already read for its roles); null for a notification or the job. */
  reporter: Reporter | null;
  /** The notification's time, for a revocation Google reports without a time of its own. */
  eventAt?: Date | null;
  /** A voided-purchase notification or record: the subscription was revoked or refunded. */
  voided?: boolean;
}

export interface RecordTokenResult {
  outcome: PlayOutcome;
  /** The account the subscription belongs to now; null while nobody has claimed it. */
  owner: string | null;
  row: PlayRow | null;
}

const MAX_WRITE_ATTEMPTS = 5;

/**
 * The other Play rows of this kind that are charging and not on this token's
 * chain (§6.8 B 4): a second Play plan side by side, or the same plan paid
 * from a second Google account.
 */
export function duplicatePlayRows(
  rows: PlayRow[],
  token: string,
  sub: Pick<PlaySubscription, "linkedPurchaseToken" | "expiredPurchaseToken" | "plan">,
  now: Date,
): PlayRow[] {
  const chain = new Set(
    [sub.linkedPurchaseToken, sub.expiredPurchaseToken].filter((t): t is string => !!t),
  );
  return rows.filter(
    (r) =>
      r.purchase_token !== token &&
      isCoachPlan(r.plan) === isCoachPlan(sub.plan) &&
      !chain.has(r.purchase_token) &&
      r.linked_purchase_token !== token &&
      r.superseded_by !== token &&
      isCharging(r, now),
  );
}

/** Rule 4: is the owner already charged for a plan of this kind elsewhere? */
async function chargingElsewhere(
  admin: Admin,
  owner: string,
  plan: PlaySubscription["plan"],
  token: string,
  sub: PlaySubscription,
  deps: PlayDeps,
  now: Date,
): Promise<RefusalReason | null> {
  const role: Role = isCoachPlan(plan) ? "coach" : "parent";
  const [stores, profile] = await Promise.all([
    storeRowsForUser(admin, owner, now),
    readProfile(admin, owner, role),
  ]);
  const kindRows = stores.filter((r) => isCoachPlan(r.plan) === isCoachPlan(plan));
  // The store rows that count for this account (a free Sandbox or test purchase on a real account is none).
  const unlocks = (r: (typeof kindRows)[number]) =>
    r.real ||
    (r.store === "apple"
      ? sandboxUnlocks(profile ?? {}, deps.env)
      : playTestUnlocks(profile ?? {}, deps.env));
  if (kindRows.some((r) => r.store === "apple" && r.charging && unlocks(r))) {
    return "charging_elsewhere";
  }
  const playRows = await playRowsForUser(admin, owner);
  const dupes = duplicatePlayRows(playRows, token, sub, now).filter((r) =>
    unlocks(fromPlay(r, now)),
  );
  if (dupes.length) return "duplicate_play";
  if (
    profile &&
    profile.subscription_environment !== "sandbox" &&
    webPlanLive(profile, role, now)
  ) {
    // The web plan parked beside a store plan that holds the columns is not
    // "charging" here: it already lost to a store plan by rule 8, and the person
    // is already listed. A live web plan in the columns is.
    const heldByStore = kindRows.some((r) => r.projected && r.live);
    if (!heldByStore) return "charging_elsewhere";
  }
  return null;
}

/**
 * Store one token's state and refresh the profiles it touches. Reads Google
 * first: notifications carry only the token, and the app's word is never
 * trusted over Google's. Throws when Google or the database cannot be
 * reached, so the caller tries again (the app on its next resume, Pub/Sub
 * with backoff, the job on its next run).
 */
export async function recordPlayToken(
  admin: Admin,
  input: RecordTokenInput,
  deps: PlayDeps = {},
): Promise<RecordTokenResult> {
  const api = playApi(deps);
  const now = deps.now ?? new Date();
  const token = input.purchaseToken;
  const { reporter } = input;
  let json;
  try {
    json = await api.getSubscription(token);
  } catch (err) {
    if (err instanceof PlayApiError && err.notFound) {
      return {
        outcome: "invalid",
        owner: null,
        row: await readRow(admin, token).catch(() => null),
      };
    }
    throw err;
  }
  const sub = parseSubscription(json, now);
  if (!sub) return { outcome: "ignored", owner: null, row: null };
  if (sub.test && !acceptsPlayTest(deps.env)) return { outcome: "ignored", owner: null, row: null };

  const planRole: Role = isCoachPlan(sub.plan) ? "coach" : "parent";
  const reporterHasRole = reporter
    ? planRole === "coach"
      ? !!reporter.coach
      : !!reporter.parent
    : false;
  const reporterIsAthlete = !!reporter && !reporter.coach && !reporter.parent;
  const namesReporter = !!reporter && sub.accountToken === reporter.userId;

  // Who the purchase names, in the role the plan is for; "other" when it
  // names an account that exists but cannot hold this plan.
  const tokenUser = await accountForPlan(admin, sub.accountToken, sub.plan);
  const namesOther =
    !!sub.accountToken && !tokenUser && (await accountExists(admin, sub.accountToken));
  const existing = await readRow(admin, token);

  // Rule 3: a purchase from the wrong role. An athlete's report changes
  // nothing unless the purchase names that athlete; then it is refunded.
  if (reporter && !reporterHasRole) {
    if (namesReporter && !existing?.refused_at) {
      const row = await refuse(
        admin,
        token,
        sub,
        existing,
        reporter.userId,
        "wrong_role",
        api,
        now,
        input,
      );
      return { outcome: "wrong_role", owner: row.user_id, row };
    }
    if (reporterIsAthlete)
      return { outcome: "wrong_role", owner: existing?.user_id ?? null, row: existing };
  }
  if (!reporter && namesOther && !existing?.refused_at) {
    // A notification about a purchase whose account id names an account that
    // cannot hold this plan (a Team plan on a coach, a plan on an athlete).
    const row = await refuse(admin, token, sub, existing, null, "wrong_role", api, now, input);
    return { outcome: "wrong_role", owner: null, row };
  }

  // Who it binds to (§6.8 B 5): the account it names, else the chain it
  // continues (a plan change, an out-of-app resubscription), else the account
  // reporting it from the app, else nobody yet. A bound purchase never moves
  // while its account exists; once that account is gone it is free again.
  const bound =
    existing?.user_id && (await accountExists(admin, existing.user_id)) ? existing.user_id : null;
  const chainOwner = bound ? null : await chainOwnerFor(admin, sub, deps, now);
  const owner: string | null =
    bound ??
    tokenUser ??
    chainOwner ??
    (reporter && reporterHasRole && !namesOther ? reporter.userId : null);

  // Rule 4: a new, live purchase for someone already charged for this kind
  // of plan elsewhere is refused and refunded, not kept beside the other.
  const liveNow = isLiveStatus(statusOf(sub, existing, now));
  if (!existing && owner && liveNow) {
    const reason = await chargingElsewhere(admin, owner, sub.plan, token, sub, deps, now);
    if (reason) {
      const row = await refuse(admin, token, sub, null, owner, reason, api, now, input);
      return { outcome: "refunded", owner, row };
    }
  }
  if (existing?.refused_at) {
    // A refused row is only ever re-read and, if its revoke failed, revoked again.
    const row = await writeRow(admin, token, sub, existing, existing.user_id, now, input);
    if (!row.refund_revoked_at) await revoke(admin, api, row);
    return { outcome: "refunded", owner: row.user_id, row };
  }

  const row = await writeRow(admin, token, sub, existing, owner, now, input);
  // A plan change: the token this one replaced stops counting (§6.8 B 5).
  if (sub.linkedPurchaseToken) await supersede(admin, sub.linkedPurchaseToken, token);
  // Acknowledge an accepted purchase within Google's three days (§6.8 B 6).
  if (row.user_id && !row.acknowledged && statusOf(sub, row, now) !== "pending") {
    await acknowledge(admin, api, row);
  }
  if (existing?.user_id && existing.user_id !== row.user_id) {
    await releaseProfile(admin, existing.user_id, fromPlay(existing, now), deps);
  }
  if (row.user_id) await projectUser(admin, row.user_id, deps);

  const status = playStatus(row, now);
  if (reporter && row.user_id && row.user_id !== reporter.userId) {
    return { outcome: "other_account", owner: row.user_id, row };
  }
  if (!row.user_id) {
    // Bound to nobody: left unacknowledged, it refunds itself (§6.8 B 6). From the
    // app, it names another account (`other_account`) or one the reporter cannot hold.
    return {
      outcome: !reporter
        ? "ended"
        : namesOther
          ? "other_account"
          : reporterHasRole
            ? "ended"
            : "wrong_role",
      owner: null,
      row,
    };
  }
  const outcome: PlayOutcome =
    status === "pending" ? "pending" : isLive(row, now) ? "active" : "ended";
  return { outcome, owner: row.user_id, row };
}

/** The status the row will have once `sub` is written (for decisions made before the write). */
function statusOf(sub: PlaySubscription, existing: PlayRow | null, now: Date): PlayStatus {
  const draft: PlayRow = {
    ...(existing ?? emptyRow(sub)),
    ...subscriptionFields(sub, existing, now),
    purchase_token: existing?.purchase_token ?? "",
  };
  return playStatus(draft, now);
}

function emptyRow(sub: PlaySubscription): PlayRow {
  return {
    purchase_token: "",
    linked_purchase_token: null,
    superseded_by: null,
    environment: sub.test ? "Test" : "Production",
    user_id: null,
    account_token: null,
    product_id: sub.productId,
    base_plan_id: null,
    offer_id: null,
    plan: sub.plan,
    next_product_id: null,
    subscription_state: sub.state,
    started_at: null,
    expires_at: null,
    auto_renew: null,
    trialing: false,
    acknowledged: false,
    refused_at: null,
    refusal_reason: null,
    refund_revoked_at: null,
    expired_purchase_token: null,
    expired_account_token: null,
    replaced_at: null,
    revoked_at: null,
    latest_order_id: null,
    fetched_at: new Date(0).toISOString(),
    projected: false,
    projected_columns: null,
    displaced_web: null,
    prior_entitlement: null,
    version: 0,
    checked_at: null,
  };
}

/** The owner of the token this one continues: a plan change's old token, or an out-of-app resubscription's. */
async function chainOwnerFor(
  admin: Admin,
  sub: PlaySubscription,
  _deps: PlayDeps,
  _now: Date,
): Promise<string | null> {
  for (const previous of [sub.linkedPurchaseToken, sub.expiredPurchaseToken]) {
    if (!previous) continue;
    const row = await readRow(admin, previous);
    if (row?.user_id && (await accountExists(admin, row.user_id))) return row.user_id;
  }
  return accountForPlan(admin, sub.expiredAccountToken, sub.plan);
}

/** Revocation time for a voided or revoked subscription (rule 7). */
function revokedAtFor(
  sub: PlaySubscription,
  existing: PlayRow | null,
  input: RecordTokenInput,
  now: Date,
): string | null {
  if (existing?.revoked_at) return existing.revoked_at;
  if (!input.voided) return null;
  const ended =
    sub.state !== "SUBSCRIPTION_STATE_ACTIVE" &&
    sub.state !== "SUBSCRIPTION_STATE_IN_GRACE_PERIOD" &&
    sub.state !== "SUBSCRIPTION_STATE_CANCELED";
  return ended ? (input.eventAt ?? now).toISOString() : null;
}

async function writeRow(
  admin: Admin,
  token: string,
  sub: PlaySubscription,
  existing: PlayRow | null,
  owner: string | null,
  now: Date,
  input: RecordTokenInput,
): Promise<PlayRow> {
  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
    const row = attempt === 0 ? existing : await readRow(admin, token);
    if (!row) {
      const ins = await table(admin)
        .insert({
          purchase_token: token,
          user_id: owner,
          ...subscriptionFields(sub, null, now, input.eventAt ?? null),
          revoked_at: revokedAtFor(sub, null, input, now),
          version: 1,
        })
        .select("*")
        .single();
      if (ins.error?.code === "23505") continue; // the other door got there first
      if (ins.error) tableError(ins.error);
      return ins.data as PlayRow;
    }
    const newer = readWins(row, now);
    const moved = owner !== row.user_id;
    const revokedAt = revokedAtFor(sub, row, input, now);
    const revoking = revokedAt !== row.revoked_at;
    if (!newer && !moved && !revoking) return row;
    const upd = await table(admin)
      .update({
        ...(newer ? subscriptionFields(sub, row, now, input.eventAt ?? null) : {}),
        ...(revoking ? { revoked_at: revokedAt } : {}),
        user_id: owner,
        ...(moved
          ? {
              projected: false,
              projected_columns: null,
              displaced_web: null,
              prior_entitlement: null,
            }
          : {}),
        version: row.version + 1,
        updated_at: now.toISOString(),
      })
      .eq("purchase_token", token)
      .eq("version", row.version)
      .select("*");
    if (upd.error) tableError(upd.error);
    const written = ((upd.data ?? []) as PlayRow[])[0];
    if (written) return written;
  }
  throw new Error("play_subscriptions: too much contention");
}

/** Mark the token a plan change replaced; it no longer counts (§6.8 B 5). */
async function supersede(admin: Admin, oldToken: string, newToken: string): Promise<void> {
  const res = await table(admin)
    .update({ superseded_by: newToken })
    .eq("purchase_token", oldToken)
    .is("superseded_by", null)
    .select("purchase_token");
  if (res.error) tableError(res.error);
}

/**
 * Rule 4: store the refusal first (so a failed revoke is retried and the row
 * is never acknowledged), then revoke with a full refund.
 */
async function refuse(
  admin: Admin,
  token: string,
  sub: PlaySubscription,
  existing: PlayRow | null,
  owner: string | null,
  reason: RefusalReason,
  api: PlayApi,
  now: Date,
  input: RecordTokenInput,
): Promise<PlayRow> {
  let row = await writeRow(admin, token, sub, existing, owner, now, input);
  if (!row.refused_at) {
    const upd = await table(admin)
      .update({
        refused_at: now.toISOString(),
        refusal_reason: reason,
        version: row.version + 1,
        updated_at: now.toISOString(),
      })
      .eq("purchase_token", token)
      .eq("version", row.version)
      .select("*");
    if (upd.error) tableError(upd.error);
    row = ((upd.data ?? []) as PlayRow[])[0] ?? ((await readRow(admin, token)) as PlayRow);
  }
  console.error("[play] purchase refused", reason, sub.productId);
  await revoke(admin, api, row);
  return (await readRow(admin, token)) ?? row;
}

/** Revoke a refused purchase with a full refund; a failure is left for the job to retry. */
export async function revoke(admin: Admin, api: PlayApi, row: PlayRow): Promise<boolean> {
  try {
    await api.revokeWithFullRefund(row.purchase_token);
  } catch (err) {
    // Already revoked (Google refunds an unacknowledged purchase itself after three days).
    if (!(err instanceof PlayApiError && err.status === 400 && /revok|refund/i.test(err.body))) {
      console.error("[play] revoke failed", err);
      return false;
    }
  }
  const upd = await table(admin)
    .update({ refund_revoked_at: new Date().toISOString() })
    .eq("purchase_token", row.purchase_token)
    .is("refund_revoked_at", null);
  if (upd.error) tableError(upd.error);
  return true;
}

/** Acknowledge an accepted purchase; a failure is left for the job (the three-day window is the deadline). */
export async function acknowledge(admin: Admin, api: PlayApi, row: PlayRow): Promise<boolean> {
  try {
    await api.acknowledge(
      row.product_id,
      row.purchase_token,
      JSON.stringify({ gradusUserId: row.user_id }),
    );
  } catch (err) {
    // Already acknowledged by an earlier attempt that did not get to write it down.
    if (!(err instanceof PlayApiError && err.status === 400 && /acknowledg/i.test(err.body))) {
      console.error("[play] acknowledge failed", err);
      return false;
    }
  }
  const upd = await table(admin)
    .update({ acknowledged: true })
    .eq("purchase_token", row.purchase_token)
    .eq("acknowledged", false);
  if (upd.error) tableError(upd.error);
  row.acknowledged = true;
  return true;
}

/* -------------------------------------------------- the app's door (API) */

export const recordPlayPurchasesInput = z.object({
  purchases: z
    .array(
      z.object({
        purchaseToken: z.string().min(1).max(1024),
        productId: z.string().min(1).max(200),
      }),
    )
    .min(1)
    .max(20),
});

export interface RecordPlayPurchasesResult {
  results: { purchaseToken: string; productId: string; outcome: PlayOutcome }[];
}

/**
 * `POST /me/play/purchases` (§6.8 D). Every item is read from Google on its
 * own and judged by rule 6; every outcome but `pending` is final. An
 * athlete's report answers `wrong_role` and changes nothing, except that a
 * purchase whose account id names that athlete is refunded.
 */
export async function recordPlayPurchases(
  admin: Admin,
  userId: string,
  input: z.infer<typeof recordPlayPurchasesInput>,
  deps: PlayDeps = {},
): Promise<RecordPlayPurchasesResult> {
  const [coach, parent] = await Promise.all([
    admin.from("coach_profiles").select("id, is_test").eq("user_id", userId).maybeSingle(),
    admin.from("parent_profiles").select("id, is_test").eq("user_id", userId).maybeSingle(),
  ]);
  if (coach.error) dbError(coach.error);
  if (parent.error) dbError(parent.error);
  const reporter: Reporter = {
    userId,
    coach: (coach.data as Reporter["coach"]) ?? null,
    parent: (parent.data as Reporter["parent"]) ?? null,
  };
  const results: RecordPlayPurchasesResult["results"] = [];
  const seen = new Set<string>();
  for (const item of input.purchases) {
    if (seen.has(item.purchaseToken)) continue;
    seen.add(item.purchaseToken);
    const recorded = await recordPlayToken(
      admin,
      { purchaseToken: item.purchaseToken, reporter },
      deps,
    );
    let outcome = recorded.outcome;
    // A test purchase on an account it never unlocks is recorded but is no plan here (§6.8 G).
    if (
      outcome === "active" &&
      recorded.row?.environment === "Test" &&
      !playTestUnlocks(
        (isCoachPlan(recorded.row.plan) ? reporter.coach : reporter.parent) ?? {},
        deps.env,
      )
    ) {
      outcome = "ignored";
    }
    results.push({
      purchaseToken: item.purchaseToken,
      productId: recorded.row?.product_id ?? item.productId,
      outcome,
    });
  }
  return { results };
}

/* --------------------------------------------------- what the app shows */

export interface PlayPlanDTO {
  productId: string;
  basePlanId: string | null;
  /** active, trialing, grace, on_hold, paused, pending, or the ended states expired and revoked. */
  status: PlayStatus;
  /** When access ends (or ended) as things stand. */
  accessEndsAt: string;
  /** False once the person cancelled; access runs to `accessEndsAt`. */
  autoRenew: boolean;
  /** Set when a deferred change moves to another plan at the next renewal. */
  nextProductId: string | null;
  /** A license tester's purchase. */
  test: boolean;
  /** Access comes from this plan; false when a web or Apple plan is the one in force. */
  inForce: boolean;
  /** A web plan is paid as well and waits to take over: the web must still let them cancel it. */
  webPlanParked: boolean;
}

/**
 * The rows that can stand for a plan this person has: a test row on an
 * account it never unlocks (§6.8 G) is dropped, as are refused rows and
 * tokens replaced by a plan change. Reads the profile only when a test row
 * is there.
 */
export async function playRowsThatCount(
  admin: Admin,
  userId: string,
  role: Role,
  rows: PlayRow[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<PlayRow[]> {
  const counted = rows.filter(counts);
  if (!counted.some((r) => r.environment === "Test")) return counted;
  let profile: { is_test?: boolean | null } = {};
  if ((env.PLAY_BILLING_ACCEPT_TEST ?? "").trim() !== "true") {
    const res = await admin
      .from(role === "coach" ? "coach_profiles" : "parent_profiles")
      .select("is_test")
      .eq("user_id", userId)
      .maybeSingle();
    if (res.error) dbError(res.error);
    profile = (res.data as { is_test?: boolean | null } | null) ?? {};
  }
  return playTestUnlocks(profile, env) ? counted : counted.filter((r) => r.environment !== "Test");
}

export function toPlayPlanDTO(row: PlayRow, now: Date): PlayPlanDTO {
  const autoRenew = row.auto_renew !== false;
  return {
    productId: row.product_id,
    basePlanId: row.base_plan_id,
    status: playStatus(row, now),
    accessEndsAt: accessEndsAt(row, now),
    autoRenew,
    nextProductId:
      autoRenew && row.next_product_id && row.next_product_id !== row.product_id
        ? row.next_product_id
        : null,
    test: row.environment === "Test",
    inForce: row.projected,
    webPlanParked: row.projected && !!row.displaced_web,
  };
}

/**
 * The caller's Google Play plan for these plans: live first, then one Google
 * is still trying to charge (on hold, paused), then the most recently ended,
 * so a client can show "Ended {date}"; null when there is none, including
 * before the migration is applied (so a billing read can never fail because
 * of it).
 */
export async function playPlan(
  admin: Admin,
  userId: string,
  kind: "coach" | "team",
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<PlayPlanDTO | null> {
  const res = await table(admin).select("*").eq("user_id", userId);
  if (res.error) {
    if (!isMissingTable(res.error)) console.error("[play] plan read failed", res.error);
    return null;
  }
  const rows = await playRowsThatCount(
    admin,
    userId,
    kind === "team" ? "parent" : "coach",
    ((res.data ?? []) as PlayRow[]).filter((r) =>
      kind === "team" ? r.plan === "team" : isCoachPlan(r.plan),
    ),
    env,
  );
  const byEnd = (a: PlayRow, b: PlayRow) =>
    Date.parse(accessEndsAt(b, now)) - Date.parse(accessEndsAt(a, now));
  const row =
    pickLive(rows, now) ??
    rows.filter((r) => isCharging(r, now)).sort(byEnd)[0] ??
    rows.filter((r) => ["on_hold", "paused"].includes(playStatus(r, now))).sort(byEnd)[0] ??
    rows.filter((r) => playStatus(r, now) !== "pending").sort(byEnd)[0] ??
    null;
  return row ? toPlayPlanDTO(row, now) : null;
}

/** Google is still charging for a plan of this kind (§6.8 B 4): live, or on hold / paused with renewal on. */
export async function chargingPlayPlan(
  admin: Admin,
  userId: string,
  kind: "coach" | "team",
  now: Date = new Date(),
): Promise<PlayPlanDTO | null> {
  const plan = await playPlan(admin, userId, kind, now);
  if (!plan) return null;
  if (isLiveStatus(plan.status)) return plan;
  return (plan.status === "on_hold" || plan.status === "paused") && plan.autoRenew ? plan : null;
}
