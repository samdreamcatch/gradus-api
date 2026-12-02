/**
 * The App Store products (PRD §6.8 A). Ids are permanent: Apple never lets a
 * product id be reused. Prices live in App Store Connect only.
 */
export type AppStorePlan = "coach" | "coach_pro" | "team";

export const APP_STORE_PRODUCTS: Readonly<Record<string, AppStorePlan>> = {
  "training.gradus.app.coachpro.monthly": "coach_pro",
  "training.gradus.app.coachpro.yearly": "coach_pro",
  "training.gradus.app.coach.monthly": "coach",
  "training.gradus.app.coach.yearly": "coach",
  "training.gradus.app.team.monthly": "team",
  "training.gradus.app.team.yearly": "team",
};

export function planForProduct(productId: string): AppStorePlan | null {
  return Object.hasOwn(APP_STORE_PRODUCTS, productId) ? APP_STORE_PRODUCTS[productId] : null;
}

export const isCoachPlan = (plan: AppStorePlan): plan is "coach" | "coach_pro" => plan !== "team";

/**
 * The kill switch for *offers* (PRD §6.8 B 1). It never gates recording a
 * purchase, notifications, or access someone already pays for.
 */
export function appStorePurchasesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.APPLE_IAP_ENABLED ?? "").trim() === "true";
}

/** Sandbox purchases (TestFlight, App Review) are recorded unless switched off (PRD §6.8 C). */
export function acceptsSandbox(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.APPLE_IAP_ACCEPT_SANDBOX ?? "").trim() !== "false";
}

/**
 * Whether a Sandbox plan gives this account access (PRD §6.8 C). By default
 * only test accounts (`is_test`: the App Review demo account and the team's
 * test logins), so a free TestFlight purchase never unlocks a real account;
 * `APPLE_IAP_ACCEPT_SANDBOX=true` lets every account count one.
 */
export function sandboxUnlocks(
  profile: { is_test?: boolean | null },
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const setting = (env.APPLE_IAP_ACCEPT_SANDBOX ?? "").trim();
  if (setting === "false") return false;
  return setting === "true" || profile.is_test === true;
}
