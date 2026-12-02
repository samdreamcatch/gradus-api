// Google Play real-time developer notifications (Android PRD §6.8 D), posted
// by a Cloud Pub/Sub push subscription. Outside the /api/v1 kill switch on
// purpose, like the App Store webhook: a provider callback must not depend on
// the app API flag. Auth is the push subscription's OIDC token (signature,
// iss, aud = PLAY_RTDN_AUDIENCE, email = PLAY_RTDN_PUSH_SA_EMAIL); see
// handlePlayNotification. Set this URL as the push endpoint of the RTDN
// topic's subscription in Google Cloud, with authentication on and the
// audience set to the same URL.

import { createFileRoute } from "@tanstack/react-router";
import { handlePlayNotification } from "@/lib/play-notifications.server";

export const Route = createFileRoute("/api/public/webhooks/google-play")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        try {
          return await handlePlayNotification(supabaseAdmin, request);
        } catch (err) {
          console.error("[api] google play webhook failed", err);
          return Response.json({ error: "internal" }, { status: 500 });
        }
      },
    },
  },
});
