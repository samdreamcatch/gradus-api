import { createServerFn } from "@tanstack/react-start";
import { getRequestIP, getRequestHeader } from "@tanstack/react-start/server";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { getOrCreateAdultAthleteInviteCode as getOrCreateAdultAthleteInviteCodeShared } from "./adult-athlete-invite.server";
import {
  claimAdultAthleteInvite as claimAdultAthleteInviteShared,
  claimInviteInput,
  previewAdultAthleteInvite,
} from "./invites.server";

const codeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .length(8, "Enter the full invite code")
  .regex(/^[A-Z2-9]+$/, "Invalid characters in code");

const RATE_WINDOW_SECONDS = 60;
const RATE_MAX_PER_WINDOW = 10;

function clientIp(): string {
  try {
    const ip = getRequestIP({ xForwardedFor: true });
    if (ip) return ip;
  } catch {
    /* ignore */
  }
  const ua = (() => {
    try {
      return getRequestHeader("user-agent") ?? "";
    } catch {
      return "";
    }
  })();
  return `ua:${ua.slice(0, 64)}`;
}

/**
 * Returns the signed-in adult (self-managed) athlete's invite code, creating
 * one on first use. Coaches use this code (or link) to roster this athlete.
 * Thin wrapper over src/lib/adult-athlete-invite.server.ts, shared with
 * `GET /api/v1/adult-athlete/invite-code`.
 */
export const getOrCreateAdultAthleteInviteCode = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    return getOrCreateAdultAthleteInviteCodeShared({
      userId: context.userId,
      admin: supabaseAdmin,
    });
  });

/**
 * Public: preview the athlete an adult-athlete invite belongs to. Rate-limited
 * per IP. Thin wrapper over src/lib/invites.server.ts, shared with
 * `POST /api/v1/invites/adult-athlete/preview`.
 */
export const getAdultAthleteByInviteCode = createServerFn({ method: "POST" })
  .inputValidator((input: unknown) => z.object({ code: codeSchema }).parse(input))
  .handler(async ({ data }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    return previewAdultAthleteInvite(supabaseAdmin, clientIp(), data.code);
  });

/**
 * Called by an authenticated, onboarded coach to claim an adult-athlete
 * invite. Thin wrapper over src/lib/invites.server.ts, shared with
 * `POST /api/v1/invites/adult-athlete/claim`. Idempotent.
 */
export const claimAdultAthleteInvite = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => claimInviteInput.parse(input))
  .handler(async ({ data, context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    return claimAdultAthleteInviteShared({ userId: context.userId, admin: supabaseAdmin }, data);
  });
