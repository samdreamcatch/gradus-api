/**
 * Zod schemas for binding an athlete to their Google Play install (Android
 * PRD §6.13 B4, S-11), mirroring `play-age-signals.server.ts` (`satisfies`
 * keeps them honest). Plain objects only (Kotlin codegen).
 */
import { z } from "zod";
import {
  registerPlayInstallInput,
  type RegisterPlayInstallResult,
} from "@/lib/play-age-signals.server";

export const registerPlayInstallInputSchema = registerPlayInstallInput;

export const registerPlayInstallResultSchema = z.object({
  ok: z.literal(true),
  bound: z.boolean(),
}) satisfies z.ZodType<RegisterPlayInstallResult>;

/**
 * Where a paused athlete's pause came from: `app_store`, `google_play` or
 * `support`. A plain string on the wire so a build made before a new value
 * still decodes; a missing or unknown value reads as the generic copy.
 */
export const pausedViaSchema = z.string();
