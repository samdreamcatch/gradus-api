// Called by the web sign-up pages right before `supabase.auth.signUp`, so the
// newest sign-up for an email wins over an unconfirmed account squatting on
// it (unconfirmed-account.server.ts). Public by necessity (the person isn't
// signed in yet), so it is rate limited, returns nothing, and can only ever
// remove an account that never proved its mailbox.
import { createServerFn } from "@tanstack/react-start";
import { getRequestHeader, getRequestIP } from "@tanstack/react-start/server";
import { z } from "zod";

const input = z.object({ email: z.string().trim().toLowerCase().email().max(320) });

function callerIp(): string | null {
  try {
    return getRequestHeader("cf-connecting-ip") ?? getRequestIP({ xForwardedFor: true }) ?? null;
  } catch {
    return null;
  }
}

export const prepareEmailSignup = createServerFn({ method: "POST" })
  .inputValidator((raw: unknown) => input.parse(raw))
  .handler(async ({ data }): Promise<{ ok: true }> => {
    const [{ supabaseAdmin }, { checkRateLimit }, { releaseUnconfirmedEmail }] = await Promise.all([
      import("@/integrations/supabase/client.server"),
      import("./api/rate-limit"),
      import("./unconfirmed-account.server"),
    ]);
    const limited = await checkRateLimit(
      supabaseAdmin as never,
      { windowSeconds: 3600, max: 10 },
      { route: "web:signup/prepare", ip: callerIp(), userId: null },
    );
    // Over the limit or on any failure, sign-up simply goes ahead as before.
    // With no caller IP every request shares one "unknown" bucket, which can
    // only switch the release off, never widen it.
    if (!limited.allowed) return { ok: true };
    try {
      await releaseUnconfirmedEmail(supabaseAdmin, data.email);
    } catch (err) {
      console.error("[signup-prepare]", err instanceof Error ? err.message : err);
    }
    return { ok: true };
  });
