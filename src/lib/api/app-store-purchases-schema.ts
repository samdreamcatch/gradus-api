/**
 * Zod schemas for App Store purchases (PRD decision #70, §6.8), mirroring
 * `app-store-subscriptions.server.ts` (`satisfies` keeps them honest). Plain
 * objects only (Swift codegen); outcomes and states are strings so a build
 * made before a new value still reads the answer.
 */
import { z } from "zod";
import {
  recordTransactionsInput,
  type AppStorePlanDTO,
  type RecordTransactionsResult,
} from "@/lib/app-store-subscriptions.server";

export const recordTransactionsInputSchema = recordTransactionsInput;

export const recordTransactionsResultSchema = z.object({
  results: z.array(
    z.object({
      transactionId: z.string().nullable(),
      productId: z.string().nullable(),
      /** active, ended, other_account, wrong_role, ignored, invalid. */
      outcome: z.string(),
    }),
  ),
}) as unknown as z.ZodType<RecordTransactionsResult>;

export const appStorePlanSchema = z.object({
  productId: z.string(),
  /** active, trialing, grace, billing_retry. */
  status: z.string(),
  accessEndsAt: z.string(),
  autoRenew: z.boolean(),
  nextProductId: z.string().nullable(),
  sandbox: z.boolean(),
  inForce: z.boolean(),
  webPlanParked: z.boolean(),
}) as unknown as z.ZodType<AppStorePlanDTO>;
