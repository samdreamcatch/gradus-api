/**
 * Club level rules shared by the club Levels page, the server functions and
 * the coach sync. A level's practice hours are 0–40 everywhere:
 * `coach_levels` has a database check for it, and club hours are copied into
 * that table, so a club value above 40 must never be accepted or copied.
 */
import { z } from "zod";

export const MAX_PRACTICE_HOURS_PER_WEEK = 40;

/** Brings any number into 0–40; anything that isn't a number becomes 0. */
export function clampPracticeHours(hours: number): number {
  if (Number.isNaN(hours)) return 0;
  return Math.max(0, Math.min(MAX_PRACTICE_HOURS_PER_WEEK, hours));
}

export const saveOrgLevelsInput = z.object({
  organizationId: z.string().uuid(),
  sport: z.string().min(1).max(64),
  levels: z
    .array(
      z.object({
        levelKey: z.string().max(80).optional(),
        label: z.string().trim().min(1).max(80),
        practiceHoursPerWeek: z.number().min(0).max(MAX_PRACTICE_HOURS_PER_WEEK),
        archived: z.boolean().default(false),
      }),
    )
    .max(60),
});
