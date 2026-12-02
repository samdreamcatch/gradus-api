import { createFileRoute } from "@tanstack/react-router";
import { defineApiRoute } from "@/lib/api/define-route";
import { requireContext } from "@/lib/api/auth";
import {
  registerPlayInstallInputSchema,
  registerPlayInstallResultSchema,
} from "@/lib/api/play-install-schema";
import { registerPlayInstall } from "@/lib/play-age-signals.server";

/**
 * Thin wrapper over the shared `registerPlayInstall` (Android PRD §6.13 B4,
 * S-11): an athlete session reports its Play Age Signals `installId` so a
 * revoked approval imported from Play Console can find the account. Coaches,
 * parents and unknown users answer `bound: false` and nothing is stored.
 * The Android twin of `POST /me/app-transaction`.
 */
export const Route = createFileRoute("/api/v1/me/play-install")({
  server: {
    handlers: defineApiRoute({
      method: "POST",
      path: "/api/v1/me/play-install",
      operationId: "registerPlayInstall",
      auth: "user",
      summary: "Bind the signed-in athlete to this device's Google Play install",
      input: registerPlayInstallInputSchema,
      output: registerPlayInstallResultSchema,
      rateLimit: { windowSeconds: 3600, max: 30 },
      handler: async ({ ctx, input }) => {
        const { admin, userId } = requireContext(ctx);
        return registerPlayInstall(admin, userId, input);
      },
    }),
  },
});
