// Keep every App Store plan's profile right (PRD §6.8 B 7) — called by pg_cron
// every 15 minutes (migration 20261126120000). Same credential as the other
// hooks: the service role key (src/lib/cron-auth.ts).

import { createFileRoute } from "@tanstack/react-router";
import { cronKeyMatches } from "@/lib/cron-auth";

export const Route = createFileRoute("/api/public/hooks/app-store-sync")({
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
        const { sweepPlans } = await import("@/lib/app-store-sync.server");
        try {
          return Response.json({ ok: true, ...(await sweepPlans(supabaseAdmin)) });
        } catch (err) {
          console.error("[app-store-sync] sweep failed", err);
          return Response.json({ error: "sweep_failed" }, { status: 500 });
        }
      },
    },
  },
});
