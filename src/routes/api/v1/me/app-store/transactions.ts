import { createFileRoute } from "@tanstack/react-router";
import { defineApiRoute } from "@/lib/api/define-route";
import { requireContext } from "@/lib/api/auth";
import {
  recordTransactionsInputSchema,
  recordTransactionsResultSchema,
} from "@/lib/api/app-store-purchases-schema";
import { recordTransactions } from "@/lib/app-store-subscriptions.server";

/**
 * Thin wrapper over the shared `recordTransactions` (PRD decision #70, §6.8
 * B 6): the iOS app sends the signed transactions StoreKit gave it. One
 * outcome each, all final. Not gated by `APPLE_IAP_ENABLED`: a purchase
 * already made must always land (§6.8 B 1). 403 `wrong_role` for an athlete;
 * 503 `unavailable` until the migration is applied.
 */
export const Route = createFileRoute("/api/v1/me/app-store/transactions")({
  server: {
    handlers: defineApiRoute({
      method: "POST",
      path: "/api/v1/me/app-store/transactions",
      operationId: "recordAppStoreTransactions",
      auth: "user",
      summary: "Record the caller's App Store subscription transactions",
      input: recordTransactionsInputSchema,
      output: recordTransactionsResultSchema,
      rateLimit: { windowSeconds: 3600, max: 120 },
      handler: async ({ ctx, input }) => {
        const { admin, userId } = requireContext(ctx);
        return recordTransactions(admin, userId, input);
      },
    }),
  },
});
