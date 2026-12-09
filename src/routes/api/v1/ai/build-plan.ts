import { createFileRoute } from "@tanstack/react-router";
import { defineApiRoute } from "@/lib/api/define-route";
import { requireContext } from "@/lib/api/auth";
import { assertAiConsent } from "@/lib/ai-consent.server";
import { ApiError } from "@/lib/api/errors";
import { aiBuildInput, voiceApplyResultSchema } from "@/lib/api/plans-schema";
import { buildPlanWithAi, MAX_VIDEO_UPLOAD_BYTES } from "@/lib/ai-plan-build.server";

/**
 * Thin wrapper over `buildPlanWithAi` (plan editor → "Build from"): a
 * `multipart/form-data` request with `source` = text | document | audio | video, `mode`
 * = create | edit (`planId` for edit), and `text` (typed notes) or `file` (a PDF / Word
 * .docx / text document; an m4a, mp3, wav, aac, ogg or flac recording; an mp4, mov or
 * webm video). Gemini reads it, checks it is training material, and fills the plan; the
 * answer is the voice build's (`transcript` is the typed or document text, or what was
 * said in audio / video), so the app fills the same fields.
 *
 * Errors: 400 `validation_failed` (missing `file` / `text`, too little text), 413
 * `payload_too_large` (document 10 MB, audio 25 MB, video 100 MB), 415
 * `unsupported_media_type`, 422 `unprocessable` (no readable text, e.g. a scan), 422
 * `not_a_plan` (not training material; nothing saved), 503 `ai_unavailable` / `ai_busy`.
 * `[idem]`: a retried request never creates a second plan.
 */
export const Route = createFileRoute("/api/v1/ai/build-plan")({
  server: {
    handlers: defineApiRoute({
      method: "POST",
      path: "/api/v1/ai/build-plan",
      operationId: "aiBuildPlan",
      auth: "user",
      idempotent: true,
      body: "multipart",
      partContentTypes: { file: "application/octet-stream" },
      maxBodyBytes: MAX_VIDEO_UPLOAD_BYTES + 256 * 1024,
      rateLimit: { windowSeconds: 60, max: 10 },
      summary: "Build or edit a plan from typed notes, a document, audio or video",
      input: aiBuildInput,
      output: voiceApplyResultSchema,
      handler: async ({ ctx, input }) => {
        const { userId, supabase, admin } = requireContext(ctx);
        await assertAiConsent(admin, userId);
        if (input.mode === "edit" && !input.planId) {
          throw new ApiError({
            code: "validation_failed",
            status: 400,
            message: "Missing planId for edit",
          });
        }
        return buildPlanWithAi({ userId, supabase }, input);
      },
    }),
  },
});
