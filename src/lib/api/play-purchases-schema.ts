/**
 * Zod schemas for Google Play purchases (Android PRD §6.8 D), mirroring
 * `play-subscriptions.server.ts` (`satisfies` keeps them honest). Plain
 * objects only (Swift and Kotlin codegen); outcomes and states are strings so
 * a build made before a new value still reads the answer.
 */
import { z } from "zod";
import {
  recordPlayPurchasesInput,
  type PlayPlanDTO,
  type RecordPlayPurchasesResult,
} from "@/lib/play-subscriptions.server";

export const recordPlayPurchasesInputSchema = recordPlayPurchasesInput;

export const recordPlayPurchasesResultSchema = z.object({
  results: z.array(
    z.object({
      purchaseToken: z.string(),
      productId: z.string(),
      /** active, pending, ended, other_account, wrong_role, refunded, ignored, invalid. */
      outcome: z.string(),
    }),
  ),
}) as unknown as z.ZodType<RecordPlayPurchasesResult>;

export const playPlanSchema = z.object({
  productId: z.string(),
  basePlanId: z.string().nullable(),
  /** active, trialing, grace, on_hold, paused, pending, expired, revoked. */
  status: z.string(),
  accessEndsAt: z.string(),
  autoRenew: z.boolean(),
  nextProductId: z.string().nullable(),
  test: z.boolean(),
  inForce: z.boolean(),
  webPlanParked: z.boolean(),
}) as unknown as z.ZodType<PlayPlanDTO>;

/** Where the plan in force is billed: web, apple, google_play, or null when nothing paid is in force. */
export const billedBySchema = z.enum(["web", "apple", "google_play"]).nullable();
