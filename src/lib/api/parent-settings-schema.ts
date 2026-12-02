/**
 * Zod schemas for the parent settings DTOs, mirroring
 * `parent-settings.server.ts` field for field (`satisfies` keeps them
 * honest), so the OpenAPI document and the generated Swift client carry
 * the real shapes.
 */
import { z } from "zod";
import { pausedViaSchema } from "./play-install-schema";
import type { ParentSettingsDTO } from "@/lib/parent-settings.server";
import { scheduleSlotSchema } from "./athlete-schema";
import {
  athleteAccountStateSchema,
  parentVerificationSchema,
} from "./guardian-verification-schema";

const parentSettingsCoachSchema = z.object({
  coachId: z.string(),
  coachName: z.string(),
  sports: z.array(z.string()),
  messagingPaused: z.boolean(),
});

const parentSettingsSportSchema = z.object({
  sport: z.string(),
  primaryCoachId: z.string().nullable(),
  primaryCoachName: z.string().nullable(),
  eligibleCoaches: z.array(z.object({ coachId: z.string(), coachName: z.string() })),
  goals: z
    .object({
      currentLevelKey: z.string(),
      seasonGoalKey: z.string(),
      longTermGoal: z.string(),
    })
    .nullable(),
});

const parentSettingsScheduleSchema = z.object({
  coachId: z.string(),
  coachName: z.string(),
  slots: z.array(scheduleSlotSchema),
});

export const parentSettingsAthleteSchema = z.object({
  id: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  birthdate: z.string().nullable(),
  username: z.string().nullable(),
  hasAccount: z.boolean(),
  accountState: athleteAccountStateSchema,
  /** While paused (Android PRD §6.13 B4): app_store, google_play or support. Optional, plain string. */
  pausedVia: pausedViaSchema.optional(),
  inviteCode: z.string().nullable(),
  coaches: z.array(parentSettingsCoachSchema),
  sports: z.array(parentSettingsSportSchema),
  schedulesByCoach: z.array(parentSettingsScheduleSchema),
  locked: z.boolean(),
});

export const parentSettingsSchema = z.object({
  profile: z.object({ firstName: z.string(), lastName: z.string() }),
  verification: parentVerificationSchema,
  athletes: z.array(parentSettingsAthleteSchema),
}) satisfies z.ZodType<ParentSettingsDTO>;

export const addParentAthleteResultSchema = z.object({
  ok: z.literal(true),
  athleteId: z.string(),
});

export const messagingPauseResultSchema = z.object({
  ok: z.literal(true),
  paused: z.boolean(),
});

export const resetAthletePasswordResultSchema = z.object({
  ok: z.literal(true),
  username: z.string().nullable(),
});
