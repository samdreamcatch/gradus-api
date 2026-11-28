/**
 * Who bills the plan in force (Android PRD §6.8 D "Contract additions"):
 * `web`, `apple`, `google_play`, or null when nothing paid is in force (a
 * club seat, founding, free access, pending). Computed by the server from the
 * store DTOs and the web plan, so no client guesses from `hasStripeCustomer`.
 * Pure, so the coach and parent readers share one rule.
 */
export type BilledBy = "web" | "apple" | "google_play" | null;

const LIVE_OR_CHARGING = new Set([
  "active",
  "trialing",
  "grace",
  "billing_retry",
  "on_hold",
  "paused",
]);

export function billedByFrom(input: {
  appStore: { inForce: boolean; status: string } | null | undefined;
  googlePlay: { inForce: boolean; status: string } | null | undefined;
  /** A live web (Stripe) plan sits in the billing columns. */
  webLive: boolean;
}): BilledBy {
  const inForce = (plan: { inForce: boolean; status: string } | null | undefined) =>
    !!plan?.inForce && LIVE_OR_CHARGING.has(plan.status);
  if (inForce(input.googlePlay)) return "google_play";
  if (inForce(input.appStore)) return "apple";
  return input.webLive ? "web" : null;
}
