import { createFileRoute } from "@tanstack/react-router";
import { defineApiRoute } from "@/lib/api/define-route";
import { requireContext } from "@/lib/api/auth";
import { codeResponseSchema } from "@/lib/api/signup-schema";
import { getOrCreateAdultAthleteInviteCode } from "@/lib/adult-athlete-invite.server";

/** Thin wrapper over the shared `getOrCreateAdultAthleteInviteCode`: the code a coach uses to roster this athlete. */
export const Route = createFileRoute("/api/v1/adult-athlete/invite-code")({
  server: {
    handlers: defineApiRoute({
      method: "GET",
      path: "/api/v1/adult-athlete/invite-code",
      operationId: "getAdultAthleteInviteCode",
      auth: "user",
      summary: "The self-managed athlete's shareable invite code",
      output: codeResponseSchema,
      handler: async ({ ctx }) => {
        const { userId, admin } = requireContext(ctx);
        return getOrCreateAdultAthleteInviteCode({ userId, admin });
      },
    }),
  },
});
