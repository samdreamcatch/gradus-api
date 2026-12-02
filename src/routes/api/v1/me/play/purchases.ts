import { createFileRoute } from "@tanstack/react-router";
import { defineApiRoute } from "@/lib/api/define-route";
import { requireContext } from "@/lib/api/auth";
import {
  recordPlayPurchasesInputSchema,
  recordPlayPurchasesResultSchema,
} from "@/lib/api/play-purchases-schema";
import { recordPlayPurchases } from "@/lib/play-subscriptions.server";

/**
 * Thin wrapper over the shared `recordPlayPurchases` (Android PRD §6.8 B 6,
 * D): the Android app sends each purchase token the Play Billing Library gave
 * it; the server reads Google and answers one outcome each. Every outcome but
 * `pending` is final. Not gated by `PLAY_BILLING_ENABLED`: a purchase already
 * made must always land (§6.8 B 1). An athlete's report answers `wrong_role`
 * per item and changes nothing; 503 `unavailable` until the migration is
 * applied or while the Play Developer API key is missing.
 */
export const Route = createFileRoute("/api/v1/me/play/purchases")({
  server: {
    handlers: defineApiRoute({
      method: "POST",
      path: "/api/v1/me/play/purchases",
      operationId: "recordPlayPurchases",
      auth: "user",
      summary: "Record the caller's Google Play subscription purchases",
      input: recordPlayPurchasesInputSchema,
      output: recordPlayPurchasesResultSchema,
      rateLimit: { windowSeconds: 3600, max: 120 },
      handler: async ({ ctx, input }) => {
        const { admin, userId } = requireContext(ctx);
        return recordPlayPurchases(admin, userId, input);
      },
    }),
  },
});
