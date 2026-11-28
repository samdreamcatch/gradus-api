import { createFileRoute } from "@tanstack/react-router";
import { buildAssetLinks } from "@/lib/assetlinks";

/**
 * `GET /.well-known/assetlinks.json` (Android PRD §6.10, S-10): App Links
 * verification and shared passwords for the Android app. Served as JSON
 * with no redirect, as Android's verifier requires; cacheable for a day.
 */
export const Route = createFileRoute("/.well-known/assetlinks.json")({
  server: {
    handlers: {
      GET: async () =>
        new Response(JSON.stringify(buildAssetLinks(), null, 2) + "\n", {
          status: 200,
          headers: {
            "content-type": "application/json",
            "cache-control": "public, max-age=86400",
          },
        }),
    },
  },
});
