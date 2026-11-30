import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { defineApiRoute } from "@/lib/api/define-route";
import { requireContext } from "@/lib/api/auth";
import { askParentOutput, askParentToBuy } from "@/lib/marketplace-ask-parent.server";

/**
 * Thin wrapper over `askParentToBuy` in `src/lib/marketplace-ask-parent.server.ts`:
 * a minor athlete's "Ask your parent to buy". Sends the parent (and co-guardians) a push
 * and an in-app notification that open this plan. 403 for a caller who isn't an athlete,
 * 404 for a plan that isn't listed, 422 `no_parent` when no parent is linked.
 */
export const Route = createFileRoute("/api/v1/marketplace/plans/$id/ask-parent")({
  server: {
    handlers: defineApiRoute({
      method: "POST",
      path: "/api/v1/marketplace/plans/{id}/ask-parent",
      operationId: "askParentToBuyMarketplacePlan",
      auth: "user",
      rateLimit: { windowSeconds: 3600, max: 20 },
      summary: "Ask your parent to buy a marketplace plan",
      output: askParentOutput,
      handler: async ({ ctx, params }) => {
        const { userId, admin } = requireContext(ctx);
        return askParentToBuy({ userId, admin }, z.string().uuid().parse(params.id));
      },
    }),
  },
});
