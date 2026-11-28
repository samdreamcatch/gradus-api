import { describe, expect, it } from "bun:test";
import {
  markCoachSubscriptionDeleted,
  syncCoachSubscription,
} from "./coach-subscription-sync.server";

/** Just enough of the Supabase client: one coach row, records the update. */
function fakeAdmin(row: Record<string, unknown>) {
  const updates: Record<string, unknown>[] = [];
  const client = {
    from: () => ({
      select: () => ({
        eq: () => ({ maybeSingle: async () => ({ data: row, error: null }) }),
      }),
      update: (patch: Record<string, unknown>) => {
        updates.push(patch);
        return { eq: async () => ({ error: null }) };
      },
    }),
  };
  return { client: client as never, updates };
}

const proSub = (status: string) => ({
  id: "sub_1",
  status,
  customer: "cus_1",
  metadata: { userId: "u1" },
  trial_end: null,
  items: { data: [{ price: { lookup_key: "coach_pro_monthly" }, current_period_end: 1 }] },
});

describe("markCoachSubscriptionDeleted", () => {
  it("puts a founding coach back on the Founding plan", async () => {
    const { client, updates } = fakeAdmin({
      entitlement: "paid",
      stripe_subscription_id: "sub_1",
      founding_coach: true,
    });
    await markCoachSubscriptionDeleted(client, proSub("canceled"));
    expect(updates).toEqual([
      {
        subscription_status: "canceled",
        entitlement: "promo_free",
        subscription_tier: null,
        stripe_subscription_id: null,
      },
    ]);
  });

  it("sends anyone else to pending", async () => {
    const { client, updates } = fakeAdmin({
      entitlement: "paid",
      stripe_subscription_id: "sub_1",
      founding_coach: false,
    });
    await markCoachSubscriptionDeleted(client, proSub("canceled"));
    expect(updates).toEqual([{ subscription_status: "canceled", entitlement: "pending" }]);
  });
});

describe("syncCoachSubscription", () => {
  it("returns a founding coach to the Founding plan with no paid tier when canceled", async () => {
    const { client, updates } = fakeAdmin({
      entitlement: "paid",
      stripe_subscription_id: "sub_1",
      subscription_status: "trialing",
      subscription_tier: "coach_pro",
      founding_coach: true,
    });
    await syncCoachSubscription(client, proSub("canceled"), "live");
    expect(updates[0]).toMatchObject({ entitlement: "promo_free", subscription_tier: null });
  });

  it("doesn't write Coach Pro back after the coach is already on the Founding plan", async () => {
    // Stripe's deleted event processed first, then a late "updated: canceled".
    const { client, updates } = fakeAdmin({
      entitlement: "promo_free",
      stripe_subscription_id: null,
      subscription_status: "canceled",
      subscription_tier: null,
      founding_coach: true,
    });
    await syncCoachSubscription(client, proSub("canceled"), "live");
    expect(updates[0]).toMatchObject({ entitlement: "promo_free", subscription_tier: null });
  });

  it("keeps the tier for a non-founding coach whose plan ended", async () => {
    const { client, updates } = fakeAdmin({
      entitlement: "paid",
      stripe_subscription_id: "sub_1",
      subscription_status: "active",
      subscription_tier: "coach_pro",
      founding_coach: false,
    });
    await syncCoachSubscription(client, proSub("canceled"), "live");
    expect(updates[0]).toMatchObject({ entitlement: "pending", subscription_tier: "coach_pro" });
  });

  it("marks an active trial paid with its tier", async () => {
    const { client, updates } = fakeAdmin({
      entitlement: "promo_free",
      stripe_subscription_id: null,
      subscription_status: null,
      subscription_tier: null,
      founding_coach: true,
    });
    await syncCoachSubscription(client, proSub("trialing"), "live");
    expect(updates[0]).toMatchObject({ entitlement: "paid", subscription_tier: "coach_pro" });
  });
});
