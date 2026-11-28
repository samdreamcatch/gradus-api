import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { defineApiRoute } from "@/lib/api/define-route";
import { requireContext } from "@/lib/api/auth";
import { okSchema } from "@/lib/api/onboarding-schema";
import {
  coachStartingLevelsInput,
  setCoachStartingLevels,
} from "@/lib/coach-starting-levels.server";

const athleteId = (params: Record<string, string>) => z.string().uuid().parse(params.id);

/** Thin wrapper over `setCoachStartingLevels` (decision #60, amended 2026-11-28). */
export const Route = createFileRoute("/api/v1/coach/athletes/$id/starting-levels")({
  server: {
    handlers: defineApiRoute({
      method: "PUT",
      path: "/api/v1/coach/athletes/{id}/starting-levels",
      operationId: "setCoachStartingLevels",
      auth: "user",
      summary:
        "Set a linked athlete's starting levels in a sport that has no goals yet (409 when goals exist)",
      input: coachStartingLevelsInput,
      output: okSchema,
      handler: async ({ ctx, input, params }) => {
        const { userId, admin } = requireContext(ctx);
        return setCoachStartingLevels({ userId, admin }, athleteId(params), input);
      },
    }),
  },
});
