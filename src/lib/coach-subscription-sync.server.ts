import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import type { StripeEnv } from "@/lib/stripe.server";
import { inBackground } from "./background";
import { notifyUsers } from "./push-notify.server";
import {
  appStorePlanHoldingColumns,
  settleAppStorePlan,
  stripeMayWrite,
} from "./app-store-guards.server";

/** Silent push so the app refreshes `/me` after Stripe changed the entitlement (PRD §6.6). */
async function pushEntitlementChanged(supabase: AdminClient, userId: string): Promise<void> {
  await inBackground("push:entitlement", () =>
    notifyUsers(supabase, [userId], {
      type: "entitlement",
      route: "settings/plan",
      silent: true,
      collapseId: `entitlement:${userId}`,
    }),
  );
}

type AdminClient = SupabaseClient<Database>;

const PRICE_TIER: Record<string, "coach" | "coach_pro"> = {
  coach_monthly: "coach",
  coach_yearly: "coach",
  coach_pro_monthly: "coach_pro",
  coach_pro_yearly: "coach_pro",
};

/** A Stripe subscription in the profile's billing columns. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function coachPlanColumns(subscription: any) {
  const item = subscription.items?.data?.[0];
  const priceLookup = item?.price?.lookup_key ?? item?.price?.metadata?.lovable_external_id ?? null;
  const periodEnd = item?.current_period_end ?? subscription.current_period_end ?? null;
  const trialEnd = subscription.trial_end ?? null;
  return {
    subscription_status: subscription.status as string,
    subscription_tier: priceLookup ? (PRICE_TIER[priceLookup] ?? null) : null,
    trial_ends_at: trialEnd ? new Date(trialEnd * 1000).toISOString() : null,
    current_period_end: periodEnd ? new Date(periodEnd * 1000).toISOString() : null,
  };
}

function isActive(status: string | null | undefined): boolean {
  return status === "active" || status === "trialing" || status === "past_due";
}

/**
 * Idempotent sync of a Stripe Subscription onto public.coach_profiles.
 * Shared by the Stripe webhook and the synchronous verify-checkout server
 * function so both code paths arrive at the same profile state.
 *
 * Requires a Supabase client with permission to update coach_profiles
 * for the target user (service-role admin client).
 */
export async function syncCoachSubscription(
  supabase: AdminClient,
  subscription: any,
  env: StripeEnv,
): Promise<void> {
  const userId = subscription.metadata?.userId;
  if (!userId) {
    console.error("syncCoachSubscription: no userId in metadata", subscription.id);
    return;
  }

  const columns = coachPlanColumns(subscription);
  const tier = columns.subscription_tier;
  const customerId =
    typeof subscription.customer === "string" ? subscription.customer : subscription.customer?.id;

  const { data: existing } = await supabase
    .from("coach_profiles")
    .select(
      "entitlement, stripe_subscription_id, subscription_status, subscription_tier, founding_coach",
    )
    .eq("user_id", userId)
    .maybeSingle();
  const currentEnt = (existing as any)?.entitlement as string | undefined;
  const currentSubId = (existing as any)?.stripe_subscription_id as string | undefined;
  const foundingCoach = Boolean((existing as any)?.founding_coach);
  // While an App Store plan holds the columns they show Apple's plan; the web
  // plan to compare with is the one parked beside it (PRD #70, §6.8 B 8).
  const { rows: appRows, held: appleHeld } = await appStorePlanHoldingColumns(
    supabase,
    userId,
    "coach",
  );
  const parked = appleHeld?.displaced_web ?? null;
  const currentStatus = (
    appleHeld ? (parked?.subscription_status ?? null) : (existing as any)?.subscription_status
  ) as string | undefined;
  const currentTier = (
    appleHeld ? (parked?.subscription_tier ?? null) : (existing as any)?.subscription_tier
  ) as string | undefined;
  const currentIsActive = isActive(currentStatus);
  const incomingIsActive = isActive(subscription.status);
  const tierRank: Record<string, number> = { coach: 1, coach_pro: 2 };

  if (currentSubId && currentSubId !== subscription.id) {
    if (currentIsActive && !incomingIsActive) return;
    if (
      currentIsActive &&
      incomingIsActive &&
      (tierRank[tier ?? ""] ?? 0) <= (tierRank[currentTier ?? ""] ?? 0)
    ) {
      return;
    }
  }

  // Entitlement resolution:
  //  - An incoming ACTIVE subscription always wins → 'paid'. A founding
  //    coach who upgrades to Coach Pro must not be left on 'promo_free'.
  //  - Only preserve club_covered / promo_free when the incoming
  //    subscription is not active (e.g. incomplete, canceled races).
  // A live App Store plan that outranks this one keeps the columns; the web
  // plan's state waits on its row (PRD #70, §6.8 B 8).
  if (
    !(await stripeMayWrite(
      supabase,
      userId,
      "coach",
      { live: incomingIsActive, environment: env, columns },
      new Date(),
      appRows,
    ))
  ) {
    // The web plan's own columns: the projection never writes these, and the
    // parked plan is read back by them when Apple's ends.
    const ids = await supabase
      .from("coach_profiles")
      .update({
        stripe_customer_id: customerId,
        stripe_subscription_id: subscription.id,
        subscription_environment: env,
      })
      .eq("user_id", userId);
    if (ids.error) throw ids.error;
    return;
  }

  const preserve =
    !incomingIsActive && (currentEnt === "club_covered" || currentEnt === "promo_free");
  //  - A founding coach whose subscription is canceled (e.g. a no-card Pro
  //    trial Stripe cancels at trial end) goes back to the free Founding plan.
  const nextEnt = preserve
    ? currentEnt
    : incomingIsActive
      ? "paid"
      : foundingCoach && subscription.status === "canceled"
        ? "promo_free"
        : "pending";

  const { error } = await supabase
    .from("coach_profiles")
    .update({
      stripe_customer_id: customerId,
      stripe_subscription_id: subscription.id,
      ...columns,
      // Effective tier reads subscription_tier alone, so an ended subscription
      // must not write a paid tier onto a coach who stays on a free plan.
      subscription_tier: incomingIsActive || nextEnt === "pending" ? tier : null,
      subscription_environment: env,
      entitlement: nextEnt,
    })
    .eq("user_id", userId);

  if (error) {
    console.error("syncCoachSubscription: failed to update coach_profiles", error);
    throw error;
  }
  const writtenTier = incomingIsActive || nextEnt === "pending" ? tier : null;
  if (nextEnt !== currentEnt || writtenTier !== (currentTier ?? null)) {
    await pushEntitlementChanged(supabase, userId);
  }
  await settleAppStorePlan(supabase, userId);
}

export async function markCoachSubscriptionDeleted(
  supabase: AdminClient,
  subscription: any,
): Promise<void> {
  const userId = subscription.metadata?.userId;
  if (!userId) return;

  const { data: existing } = await supabase
    .from("coach_profiles")
    .select("entitlement, stripe_subscription_id, founding_coach")
    .eq("user_id", userId)
    .maybeSingle();
  const currentEnt = (existing as any)?.entitlement as string | undefined;
  const preserve = currentEnt === "club_covered" || currentEnt === "promo_free";
  const currentSubId = (existing as any)?.stripe_subscription_id as string | undefined;
  if (currentSubId && currentSubId !== subscription.id) return;
  if (
    !(await stripeMayWrite(supabase, userId, "coach", {
      live: false,
      environment: "live",
      columns: coachPlanColumns(subscription),
    }))
  ) {
    return;
  }

  // Founding coaches are free for life: when their paid plan or Pro trial
  // ends, they land back on the Founding plan (same write as
  // restoreFoundingCoachTier), not on the paywall.
  const backToFounding = !preserve && Boolean((existing as any)?.founding_coach);
  const { error } = await supabase
    .from("coach_profiles")
    .update(
      backToFounding
        ? {
            subscription_status: "canceled",
            entitlement: "promo_free",
            subscription_tier: null,
            stripe_subscription_id: null,
          }
        : {
            subscription_status: "canceled",
            entitlement: preserve ? currentEnt : "pending",
          },
    )
    .eq("user_id", userId);
  if (error) {
    console.error("markCoachSubscriptionDeleted: failed to update coach_profiles", error);
    return;
  }
  if (!preserve && currentEnt !== (backToFounding ? "promo_free" : "pending")) {
    await pushEntitlementChanged(supabase, userId);
  }
  await settleAppStorePlan(supabase, userId);
}
