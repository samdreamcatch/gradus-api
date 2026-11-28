/**
 * Lesson wrap-ups (PRD §7.2 "Lesson wrap-ups"): after a slot ends, the
 * coach is asked once per athlete per day to edit, redeploy, or dismiss.
 * Single source of truth for lesson-wrap-ups.functions.ts and
 * `GET /api/v1/coach/wrap-ups/pending` + `POST /api/v1/coach/wrap-ups`.
 * Reads and writes go through the caller's RLS client, as on the web.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { Database } from "@/integrations/supabase/types";
import { ApiError } from "./api/errors";
import { getCoachLessonsOn } from "./coach-day-lessons.server";
import { readAll } from "./db-batch";
import { dbError } from "./db-error";

export type WrapUpClient = SupabaseClient<Database>;

export type WrapUpContext = { userId: string; supabase: WrapUpClient };

export async function getCoachIdOrNull(
  supabase: WrapUpClient,
  userId: string,
): Promise<string | null> {
  const { data, error } = await supabase
    .from("coach_profiles")
    .select("id")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) dbError(error);
  return data?.id ?? null;
}

/** One of the coach's own active plans for an athlete, as the wrap-up prompt offers it. */
export type WrapUpPlan = { id: string; title: string };

export type PendingWrapUp = {
  athleteId: string;
  athleteName: string;
  lessonDate: string; // YYYY-MM-DD
  lessonEndMinute: number;
  /** The first of `activePlans`, or null when there are none. */
  activePlanId: string | null;
  /**
   * The coach's own active plans for this athlete, newest first: the same
   * plans, in the same order, as `GET /coach/athletes/{id}/active-plans`
   * answers with, carried here so the client asks once for the whole list.
   * This server sets it on every row (empty when the athlete has no active
   * plan from this coach). Optional on the wire all the same, as every field
   * added to an existing response is: a client built from this contract must
   * still decode a server that predates the field, and reads its absence as
   * "ask the per-athlete route".
   */
  activePlans?: WrapUpPlan[];
  /**
   * Set when the lesson was a group lesson (PRD §6.16 F): pending wrap-ups that
   * share it are one prompt on the client. Absent for a private lesson.
   */
  groupId?: string;
};

export type WrapUpAction = "edited" | "redeployed" | "dismissed" | "did_not_happen";

/**
 * The client's local "now", since slots are wall-clock times in the coach's
 * day. `currentMinute` goes to 1440 so a client at the stroke of midnight can
 * ask for the lessons that ended at 24:00 (Android E5); a client that sends
 * 0–1439 gets those with the next day's request instead.
 */
export const pendingWrapUpsInput = z.object({
  lessonDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  dayOfWeek: z.coerce.number().int().min(0).max(6),
  currentMinute: z.coerce.number().int().min(0).max(1440),
});

/** The last minute of a day: a slot's `end_minute` may be 1440 (a lesson ending at midnight). */
export const END_OF_DAY_MINUTE = 1440;

/** The calendar day before `lessonDate` (YYYY-MM-DD), with its day of week. */
export function previousLessonDay(
  lessonDate: string,
  dayOfWeek: number,
): { lessonDate: string; dayOfWeek: number } {
  const d = new Date(`${lessonDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return { lessonDate: d.toISOString().slice(0, 10), dayOfWeek: (dayOfWeek + 6) % 7 };
}

/**
 * `getPendingLessonWrapUps`: today's ended lessons not yet wrapped up, latest
 * first. "Today's lessons" is the same day view "up next" reads: a slot off its
 * biweekly / monthly week or canceled for today is not pending, and a
 * rescheduled one ends at its new time. A lesson that ended at midnight
 * (`end_minute` 1440) is never reachable with a `currentMinute` of 0–1439 on
 * its own day, so yesterday's midnight lessons are pending today (E5).
 */
export async function getPendingLessonWrapUps(
  ctx: WrapUpContext,
  data: z.infer<typeof pendingWrapUpsInput>,
): Promise<PendingWrapUp[]> {
  const { supabase, userId } = ctx;
  const coachId = await getCoachIdOrNull(supabase, userId);
  if (!coachId) return [];

  // Today's lessons as they actually happen (recurrence and overrides resolved)
  // that have already ended, by their effective end time, and yesterday's
  // that ended at 24:00. `endOrdinal` orders both days on one line.
  const yesterday = previousLessonDay(data.lessonDate, data.dayOfWeek);
  const [todayLessons, yesterdayLessons] = await Promise.all([
    getCoachLessonsOn(supabase, coachId, data),
    getCoachLessonsOn(supabase, coachId, yesterday),
  ]);
  const ended = [
    ...yesterdayLessons
      .filter((l) => l.endMinute >= END_OF_DAY_MINUTE)
      .map((l) => ({ ...l, lessonDate: yesterday.lessonDate, endOrdinal: l.endMinute })),
    ...todayLessons
      .filter((l) => l.endMinute <= data.currentMinute)
      .map((l) => ({
        ...l,
        lessonDate: data.lessonDate,
        endOrdinal: END_OF_DAY_MINUTE + l.endMinute,
      })),
  ];
  if (ended.length === 0) return [];

  const athleteIds = Array.from(new Set(ended.map((l) => l.athleteId)));
  const dates = Array.from(new Set(ended.map((l) => l.lessonDate)));

  const [handledRes, planRows, athletesRes] = await Promise.all([
    supabase
      .from("lesson_wrap_ups")
      .select("athlete_id, lesson_date")
      .eq("coach_id", coachId)
      .in("lesson_date", dates)
      .in("athlete_id", athleteIds),
    // The same filter and order as `getAthleteActivePlans`, for every athlete
    // at once. Newest first (created_at, then id, both descending), so
    // `activePlanId`, the first of the list, is the athlete's most recent
    // active plan, and the list is the same on every read; "up next" orders
    // its copy of this query the same way.
    //
    // Read to the end, page by page: there is no cap on active plans (#52),
    // and a single response stops at 1,000 rows without saying so. Cut short,
    // this list would lose whole athletes' plans (those made longest ago),
    // and the client trusts it enough not to ask again. The order ends in the
    // primary key, so it is total and the pages neither repeat nor skip a row.
    readAll(
      (from, to) =>
        supabase
          .from("plans")
          .select("id, athlete_id, title", { count: "exact" })
          .eq("coach_id", coachId)
          .eq("kind", "plan")
          .eq("status", "active")
          .in("athlete_id", athleteIds)
          .order("created_at", { ascending: false })
          .order("id", { ascending: false })
          .range(from, to),
      dbError,
    ),
    supabase.from("athletes").select("id, first_name, last_name").in("id", athleteIds),
  ]);
  if (handledRes.error) dbError(handledRes.error);
  if (athletesRes.error) dbError(athletesRes.error);

  const handled = new Set(
    (handledRes.data ?? []).map(
      (r) => `${r.athlete_id as string}|${(r.lesson_date as string | null) ?? data.lessonDate}`,
    ),
  );
  const activePlansByAthlete = new Map<string, WrapUpPlan[]>();
  for (const p of planRows) {
    const athleteId = p.athlete_id as string;
    const plans = activePlansByAthlete.get(athleteId) ?? [];
    // The title as stored, as the per-athlete route returns it.
    plans.push({ id: p.id as string, title: p.title as string });
    activePlansByAthlete.set(athleteId, plans);
  }
  const athleteById = new Map<string, { first_name: string; last_name: string }>();
  for (const a of athletesRes.data ?? []) {
    athleteById.set(a.id as string, {
      first_name: a.first_name as string,
      last_name: a.last_name as string,
    });
  }

  // Keep only the latest-ending lesson per athlete that isn't handled yet.
  const byAthlete = new Map<string, { row: PendingWrapUp; endOrdinal: number }>();
  for (const { athleteId, endMinute, groupId, lessonDate, endOrdinal } of ended) {
    if (handled.has(`${athleteId}|${lessonDate}`)) continue;
    const a = athleteById.get(athleteId);
    if (!a) continue;
    const existing = byAthlete.get(athleteId);
    if (!existing || endOrdinal > existing.endOrdinal) {
      const activePlans = activePlansByAthlete.get(athleteId) ?? [];
      byAthlete.set(athleteId, {
        endOrdinal,
        row: {
          athleteId,
          athleteName: `${a.first_name} ${a.last_name}`.trim(),
          lessonDate,
          lessonEndMinute: endMinute,
          activePlanId: activePlans[0]?.id ?? null,
          activePlans,
          ...(groupId ? { groupId } : {}),
        },
      });
    }
  }

  return Array.from(byAthlete.values())
    .sort((a, b) => b.endOrdinal - a.endOrdinal)
    .map((e) => e.row);
}

export const recordWrapUpInput = z.object({
  athleteId: z.string().uuid(),
  lessonDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  action: z.enum(["edited", "redeployed", "dismissed", "did_not_happen"]),
});

const NOT_ON_ROSTER = "Athlete is not on your roster";

/**
 * The caller must coach this athlete. Mirrors the roster clause of the
 * lesson_wrap_ups insert and update policies (read through the same RLS client,
 * so the two cannot disagree). One answer for "not on your roster" and "no such
 * athlete", so athlete ids cannot be probed.
 */
async function assertAthleteOnRoster(supabase: WrapUpClient, coachId: string, athleteId: string) {
  const { data, error } = await supabase
    .from("coach_athletes")
    .select("athlete_id")
    .eq("coach_id", coachId)
    .eq("athlete_id", athleteId)
    .maybeSingle();
  if (error) dbError(error);
  if (!data) {
    throw new ApiError({ code: "forbidden", status: 403, message: NOT_ON_ROSTER });
  }
}

/** `recordLessonWrapUp`: one row per (coach, athlete, date); a repeat replaces the action. */
export async function recordLessonWrapUp(
  ctx: WrapUpContext,
  data: z.infer<typeof recordWrapUpInput>,
): Promise<{ ok: true }> {
  const { supabase, userId } = ctx;
  const coachId = await getCoachIdOrNull(supabase, userId);
  if (!coachId) throw new ApiError({ code: "wrong_role", status: 403, message: "Not a coach" });
  await assertAthleteOnRoster(supabase, coachId, data.athleteId);

  const { error } = await supabase.from("lesson_wrap_ups").upsert(
    {
      coach_id: coachId,
      athlete_id: data.athleteId,
      lesson_date: data.lessonDate,
      action: data.action,
    },
    { onConflict: "coach_id,athlete_id,lesson_date" },
  );
  // The write is scoped to the caller's own coach_id, so the roster clause is the
  // only one that can fail with 42501.
  if (error?.code === "42501") {
    throw new ApiError({ code: "forbidden", status: 403, message: NOT_ON_ROSTER });
  }
  if (error) dbError(error);
  return { ok: true as const };
}
