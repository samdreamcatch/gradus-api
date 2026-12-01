// Coach reminders — called by pg_cron hourly (src/lib/coach-reminders.server.ts).
//
// Unfinished marketplace drafts (3 and 10 days after the last edit) and sales waiting on
// payout setup (right away, 2 and 7 days later, then weekly), by the America/New_York
// clock; each is claimed in `coach_reminders_sent` before it's pushed.
// Same auth as the other hooks: the service role key in `apikey`.

import { createClient } from "@supabase/supabase-js";
import { createFileRoute } from "@tanstack/react-router";
import { runCoachReminders } from "@/lib/coach-reminders.server";
import { cronKeyMatches } from "@/lib/cron-auth";

export const Route = createFileRoute("/api/public/hooks/coach-reminders")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const supabaseUrl = process.env.SUPABASE_URL ?? import.meta.env.VITE_SUPABASE_URL;
        const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
        if (!supabaseUrl || !serviceKey) {
          return Response.json({ error: "server misconfigured" }, { status: 500 });
        }

        const apikey =
          request.headers.get("apikey") ??
          request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ??
          "";
        if (!cronKeyMatches(apikey, serviceKey)) {
          return Response.json({ error: "unauthorized" }, { status: 401 });
        }

        const admin = createClient(supabaseUrl, serviceKey, {
          auth: { persistSession: false, autoRefreshToken: false },
        });

        try {
          const result = await runCoachReminders({ admin });
          return Response.json({ ok: true, ...result });
        } catch (error) {
          console.error("[api] coach-reminders failed", error);
          const message = error instanceof Error ? error.message : "unknown error";
          return Response.json({ error: message }, { status: 500 });
        }
      },
    },
  },
});
