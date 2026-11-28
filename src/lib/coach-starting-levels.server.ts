/**
 * Starting levels for an athlete already on the coach's roster (decision #60,
 * amended 2026-11-28, Mariah). Right after "Enter their code" links a family,
 * the iOS app shows each new athlete's lesson times and goals; where the family
 * has not set goals for a sport yet, the coach may set the starting levels
 * there, as on the New athlete sheet at invite.
 *
 * Same rules as #60: both keys, each in the sport's catalog; written only when
 * the athlete has no goals row for that sport, so a family's goals are never
 * overwritten; recorded in goals history as role `coach`, so the family's goals
 * screens read them as the coach's suggestion. The write is
 * `applyCoachStartingLevels` (goals-history.server.ts), shared with the invite
 * and schedule-import paths.
 *
 * `PUT /api/v1/coach/athletes/{id}/starting-levels`.
 */
import { z } from "zod";
import type { ApiContext } from "./api/auth";
import { ApiError } from "./api/errors";
import { dbError } from "./db-error";
import { applyCoachStartingLevels } from "./goals-history.server";
import { ensureStarterPrograms } from "./starter-programs.server";
import { refineStartingLevels } from "./starting-levels";

type Admin = ApiContext["admin"];

export type CoachStartingLevelsContext = { userId: string; admin: Admin };

export const NOT_ON_ROSTER = "Athlete is not on your roster";
export const SPORT_NOT_COACHED = "You don't coach them in this sport.";
export const GOALS_ALREADY_SET = "Their family has already set goals for this sport.";

export const coachStartingLevelsInput = z
  .object({
    sport: z.string().trim().min(1).max(40),
    currentLevelKey: z.string().trim().min(1).max(64),
    seasonGoalKey: z.string().trim().min(1).max(64),
  })
  .superRefine(refineStartingLevels);

/**
 * `setCoachStartingLevels`: the caller must coach this athlete in this sport
 * (`coach_athlete_sports`, the same set the coach's athlete detail shows goals
 * for). One answer for "not on your roster" and "no such athlete", so athlete
 * ids cannot be probed. 409 `conflict` when goals for the sport already exist
 * (the family set them, or this coach already did): the client re-reads them.
 *
 * The goal row is stamped with the athlete's primary coach for the sport, as
 * every family write is, so unlinking a co-coach later never takes the
 * family's goals with it. History credits the caller. Starter programs are
 * seeded for the level, as the family's first save does (best effort).
 */
export async function setCoachStartingLevels(
  ctx: CoachStartingLevelsContext,
  athleteId: string,
  data: z.infer<typeof coachStartingLevelsInput>,
  seedStarterPrograms: typeof ensureStarterPrograms = ensureStarterPrograms,
): Promise<{ ok: true }> {
  const { admin, userId } = ctx;
  const coach = await admin.from("coach_profiles").select("id").eq("user_id", userId).maybeSingle();
  if (coach.error) dbError(coach.error);
  if (!coach.data) {
    throw new ApiError({ code: "unprocessable", status: 422, message: "Coach profile not found" });
  }
  const coachId = coach.data.id as string;

  const link = await admin
    .from("coach_athletes")
    .select("athlete_id")
    .eq("coach_id", coachId)
    .eq("athlete_id", athleteId)
    .maybeSingle();
  if (link.error) dbError(link.error);
  if (!link.data) {
    throw new ApiError({ code: "forbidden", status: 403, message: NOT_ON_ROSTER });
  }

  const coached = await admin
    .from("coach_athlete_sports")
    .select("sport")
    .eq("coach_id", coachId)
    .eq("athlete_id", athleteId)
    .eq("sport", data.sport)
    .limit(1);
  if (coached.error) dbError(coached.error);
  if (!coached.data?.length) {
    throw new ApiError({ code: "unprocessable", status: 422, message: SPORT_NOT_COACHED });
  }

  // Read, never create: a request the family's goals then refuse (409) must
  // leave no primary-coach row behind. The claim sets one for every linked
  // sport, so a missing row is rare; then the caller stamps it.
  const primary = await admin
    .from("athlete_primary_coaches")
    .select("coach_id")
    .eq("athlete_id", athleteId)
    .eq("sport", data.sport)
    .maybeSingle();
  if (primary.error) dbError(primary.error);
  const primaryCoachId = (primary.data?.coach_id as string | undefined) ?? coachId;
  const applied = await applyCoachStartingLevels(admin, {
    athleteId,
    sport: data.sport,
    coachId: primaryCoachId,
    coachUserId: userId,
    currentLevelKey: data.currentLevelKey,
    seasonGoalKey: data.seasonGoalKey,
  });
  if (!applied) {
    throw new ApiError({ code: "conflict", status: 409, message: GOALS_ALREADY_SET });
  }
  await seedStarterPrograms(athleteId, data.sport, data.currentLevelKey);
  return { ok: true as const };
}
