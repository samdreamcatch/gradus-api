/**
 * The Google Play subscriptions (Android PRD §6.8 A), the twin of
 * `app-store-products.ts`. Google's model is one subscription (the product)
 * with base plans (a price and a period) and offers; three subscriptions with
 * two base plans each give the same six choices as Apple's six products.
 * Product ids are permanent: a deleted subscription's id cannot be reused.
 * Prices live in Play Console only.
 */
import type { AppStorePlan } from "./app-store-products";

export type PlayPlan = AppStorePlan;

export const PLAY_PACKAGE_NAME = "training.gradus.app";

export const PLAY_PRODUCTS: Readonly<Record<string, PlayPlan>> = {
  "training.gradus.app.coachpro": "coach_pro",
  "training.gradus.app.coach": "coach",
  "training.gradus.app.team": "team",
};

export const PLAY_BASE_PLANS = ["monthly", "yearly"] as const;

/** The developer-determined free trial for founding coaches (§6.8 B 11), on Coach Pro `monthly`. */
export const FOUNDING_PRO_TRIAL_OFFER_ID = "founding-pro-trial";

export function planForPlayProduct(productId: string): PlayPlan | null {
  return Object.hasOwn(PLAY_PRODUCTS, productId) ? PLAY_PRODUCTS[productId] : null;
}

/** The Play package name, overridable for a test build. */
export function playPackageName(env: NodeJS.ProcessEnv = process.env): string {
  return (env.PLAY_PACKAGE_NAME ?? "").trim() || PLAY_PACKAGE_NAME;
}

/**
 * The kill switch for *offers* (§6.8 B 1): `/meta/config playPurchases`. It
 * never gates recording a purchase, notifications, acknowledgement, or
 * access someone already pays for.
 */
export function playPurchasesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.PLAY_BILLING_ENABLED ?? "").trim() === "true";
}

/**
 * Test purchases (license testers, marked `testPurchase` by Google) are
 * recorded unless switched off (§6.8 G), the twin of `APPLE_IAP_ACCEPT_SANDBOX`.
 */
export function acceptsPlayTest(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.PLAY_BILLING_ACCEPT_TEST ?? "").trim() !== "false";
}

/**
 * Whether a test purchase gives this account access. As with Apple Sandbox:
 * by default only test accounts (`is_test`), so a free license-tester
 * purchase never unlocks a real account; `PLAY_BILLING_ACCEPT_TEST=true` lets
 * every account count one; `"false"` records nothing.
 */
export function playTestUnlocks(
  profile: { is_test?: boolean | null },
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const setting = (env.PLAY_BILLING_ACCEPT_TEST ?? "").trim();
  if (setting === "false") return false;
  return setting === "true" || profile.is_test === true;
}
