import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { defineApiRoute } from "@/lib/api/define-route";
import {
  isCoachPaywallEnabled,
  isCoachProAvailable,
  FOUNDING_COACH_CUTOFF,
} from "@/lib/paywall-flag";
import { appStorePurchasesEnabled } from "@/lib/app-store-products";
import { playPurchasesEnabled } from "@/lib/play-products";
import { CURRENT_TERMS_VERSION } from "@/lib/terms";

const outputSchema = z.object({
  paywallEnabled: z.boolean(),
  coachProEnabled: z.boolean(),
  foundingCoachCutoff: z.string(),
  termsVersion: z.string(),
  // This server runs the message check on every send (PRD #64). Optional so an app built
  // against this contract still reads a server from before the check: there the app holds
  // flagged messages itself.
  messageCheck: z.boolean().optional(),
  // The iOS app may offer its plans through Apple (PRD #70). Optional for the same reason;
  // missing means no. It hides offers only, never a plan someone already has.
  appStorePurchases: z.boolean().optional(),
  // The Android app may offer its plans through Google Play (Android PRD §6.8 B 1).
  // Optional for the same reason; missing means no. Hides offers only.
  playPurchases: z.boolean().optional(),
});

export const Route = createFileRoute("/api/v1/meta/config")({
  server: {
    handlers: defineApiRoute({
      method: "GET",
      path: "/api/v1/meta/config",
      auth: "public",
      summary: "Public feature flags and terms version",
      output: outputSchema,
      handler: async () => ({
        paywallEnabled: isCoachPaywallEnabled(),
        coachProEnabled: isCoachProAvailable(),
        foundingCoachCutoff: FOUNDING_COACH_CUTOFF.toISOString(),
        termsVersion: CURRENT_TERMS_VERSION,
        messageCheck: true,
        appStorePurchases: appStorePurchasesEnabled(),
        playPurchases: playPurchasesEnabled(),
      }),
    }),
  },
});
