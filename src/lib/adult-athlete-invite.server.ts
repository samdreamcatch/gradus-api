/**
 * The signed-in self-managed athlete's invite code, created on first use:
 * coaches enter it (or open its link) to roster this athlete. Single source of
 * truth for the web's `getOrCreateAdultAthleteInviteCode` server function and
 * `GET /api/v1/adult-athlete/invite-code` (the iOS "My invite code" row in
 * Settings, Mariah 2026-11-28, as parents have).
 */
import type { ApiContext } from "./api/auth";
import { ApiError } from "./api/errors";
import { dbError } from "./db-error";
import { isReservedPromoCode } from "./paywall-flag";
import { ageInYears } from "./pending-athlete-dob";

type Admin = ApiContext["admin"];

export const NO_ATHLETE_PROFILE = "Finish setting up your athlete profile first.";
export const NEEDS_GUARDIAN = "Add a parent or guardian email in Settings before inviting a coach.";

// Crockford-style base32, minus I, L, O, 0, 1.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export function generateAdultInviteCode(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < 8; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

export async function getOrCreateAdultAthleteInviteCode(
  ctx: { userId: string; admin: Admin },
  generate: () => string = generateAdultInviteCode,
): Promise<{ code: string }> {
  const { admin, userId } = ctx;
  const me = await admin
    .from("athletes")
    .select("id, promo_code, birthdate, guardian_email, parent_id")
    .eq("user_id", userId)
    .maybeSingle();
  if (me.error) dbError(me.error);
  if (!me.data) {
    throw new ApiError({ code: "unprocessable", status: 422, message: NO_ATHLETE_PROFILE });
  }
  // Under-18 athletes can invite a coach, but only with a guardian reachable:
  // either an email on file or a linked parent account.
  const bd = me.data.birthdate as string | null;
  if (bd && ageInYears(bd) < 18 && !me.data.guardian_email && !me.data.parent_id) {
    throw new ApiError({ code: "unprocessable", status: 422, message: NEEDS_GUARDIAN });
  }

  const athleteId = me.data.id as string;
  // A reserved code (#323) is never passed on to the coaches this athlete invites.
  const inviterPromo = isReservedPromoCode(me.data.promo_code as string | null)
    ? null
    : ((me.data.promo_code as string | null) ?? null);

  const existing = await admin
    .from("adult_athlete_invite_codes")
    .select("code")
    .eq("athlete_id", athleteId)
    .maybeSingle();
  if (existing.error) dbError(existing.error);
  if (existing.data) return { code: existing.data.code as string };

  for (let attempt = 0; attempt < 8; attempt++) {
    const ins = await admin
      .from("adult_athlete_invite_codes")
      .insert({ athlete_id: athleteId, code: generate(), promo_code: inviterPromo })
      .select("code")
      .maybeSingle();
    if (!ins.error && ins.data) return { code: ins.data.code as string };
    // Collision on the athlete (a race) or on the code: re-read the athlete's row.
    const reread = await admin
      .from("adult_athlete_invite_codes")
      .select("code")
      .eq("athlete_id", athleteId)
      .maybeSingle();
    if (reread.data) return { code: reread.data.code as string };
  }
  throw new ApiError({
    code: "internal",
    status: 500,
    message: "Could not generate a unique invite code.",
  });
}
