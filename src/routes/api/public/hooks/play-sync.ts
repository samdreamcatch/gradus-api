// Keep every Google Play plan's profile right (Android PRD §6.8 D "The
// reconcile job") — meant to run once an hour; not scheduled yet
// (Lovable won't apply a vault-reading cron, see migration 20261128120000).
// Same credential as the other hooks: the service role key
// (src/lib/cron-auth.ts).

import { createFileRoute } from "@tanstack/react-router";
import { cronKeyMatches } from "@/lib/cron-auth";

export const Route = createFileRoute("/api/public/hooks/play-sync")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
        if (!serviceKey) return Response.json({ error: "server misconfigured" }, { status: 500 });
        const apikey =
          request.headers.get("apikey") ??
          request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ??
          "";
        if (!cronKeyMatches(apikey, serviceKey)) {
          return Response.json({ error: "unauthorized" }, { status: 401 });
        }
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const { sweepPlayPlans } = await import("@/lib/play-sync.server");
        try {
          return Response.json({ ok: true, ...(await sweepPlayPlans(supabaseAdmin)) });
        } catch (err) {
          console.error("[play-sync] sweep failed", err);
          return Response.json({ error: "sweep_failed" }, { status: 500 });
        }
      },
    },
  },
});
