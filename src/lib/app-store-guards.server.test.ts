import { describe, expect, it } from "bun:test";
import { recordTransactions } from "./app-store-subscriptions.server";
import { liveAppStorePlan, stripeMayWrite, webCheckoutRefusal } from "./app-store-guards.server";
import {
  markCoachSubscriptionDeleted,
  syncCoachSubscription,
} from "./coach-subscription-sync.server";
import { syncParentSubscription } from "./parent-subscription-sync.server";
import { handleAppStoreNotification } from "./app-store-notifications.server";
import {
  COACH,
  COACH_USER,
  DAY,
  NOW,
  PARENT_USER,
  PRO,
  TEAM,
  coachRow,
  deps,
  fakeAdmin,
  notification,
  parentRow,
  renewal,
  sign,
  tx,
} from "./app-store-test-helpers";

const at = (o: number) => new Date(NOW.getTime() + o);
const coach = (a: any) => a.tables.coach_profiles[0];
const buy = async (admin: any, user: string, t: any) =>
  recordTransactions(admin, user, { signedTransactions: [await sign(t)] }, deps());
// A Stripe subscription as the webhook hands it over.
const stripeSub = (over: any = {}) => ({
  id: "sub_1",
  status: "active",
  customer: "cus_1",
  metadata: { userId: COACH_USER },
  items: {
    data: [
      {
        price: { lookup_key: "coach_monthly" },
        current_period_end: Math.floor(at(30 * DAY).getTime() / 1000),
      },
    ],
  },
  ...over,
});
const seed = (over: any = {}) =>
  fakeAdmin({ coach_profiles: [coachRow(over)], parent_profiles: [parentRow()], push_tokens: [] });

describe("Stripe events beside a live App Store plan (§6.8 B 8)", () => {
  it("a lower web plan does not take the columns; it waits on the row and comes back later", async () => {
    const admin = seed();
    await buy(admin, COACH_USER, tx());
    await syncCoachSubscription(admin, stripeSub(), "live");
    expect(coach(admin)).toMatchObject({
      entitlement: "paid",
      subscription_tier: "coach_pro",
      stripe_subscription_id: "sub_1",
    });
    expect(admin.tables.app_store_subscriptions[0].displaced_web).toMatchObject({
      subscription_tier: "coach",
      subscription_status: "active",
    });
    const t = at(40 * DAY);
    const back = {
      subscription_status: "active",
      subscription_tier: "coach",
      trial_ends_at: null,
      current_period_end: at(60 * DAY).toISOString(),
    };
    await handleAppStoreNotification(
      admin,
      await notification("EXPIRED", tx(), renewal({ autoRenewStatus: 0, signedDate: t.getTime() })),
      deps({ now: t, readWebPlan: async () => back }),
    );
    expect(coach(admin)).toMatchObject({ entitlement: "paid", subscription_tier: "coach" });
  });
  it("a higher web plan takes over, and Apple steps back", async () => {
    const admin = seed();
    await buy(admin, COACH_USER, tx({ productId: COACH }));
    await syncCoachSubscription(
      admin,
      stripeSub({
        items: {
          data: [
            {
              price: { lookup_key: "coach_pro_monthly" },
              current_period_end: Math.floor(at(30 * DAY).getTime() / 1000),
            },
          ],
        },
      }),
      "live",
    );
    expect(coach(admin).subscription_tier).toBe("coach_pro");
    expect(admin.tables.app_store_subscriptions[0].projected).toBe(false);
  });
  it("a web plan ending (deleted, cancelled, past due) never writes over a live App Store plan", async () => {
    for (const run of [
      (a: any) => markCoachSubscriptionDeleted(a, stripeSub({ status: "canceled" })),
      (a: any) => syncCoachSubscription(a, stripeSub({ status: "canceled" }), "live"),
      (a: any) => syncCoachSubscription(a, stripeSub({ status: "incomplete_expired" }), "live"),
    ]) {
      const admin = seed({ stripe_subscription_id: "sub_1" });
      await buy(admin, COACH_USER, tx());
      await run(admin);
      expect(coach(admin)).toMatchObject({
        entitlement: "paid",
        subscription_tier: "coach_pro",
        subscription_status: "active",
      });
      expect(admin.tables.app_store_subscriptions[0].displaced_web).toBeNull();
    }
  });
  it("when the web plan in force ends, a live App Store plan takes over at once", async () => {
    const admin = seed({
      entitlement: "paid",
      subscription_tier: "coach_pro",
      subscription_status: "active",
      subscription_environment: "live",
      stripe_subscription_id: "sub_1",
    });
    await buy(admin, COACH_USER, tx({ productId: COACH }));
    expect(coach(admin).subscription_tier).toBe("coach_pro");
    await markCoachSubscriptionDeleted(admin, stripeSub());
    expect(coach(admin)).toMatchObject({
      entitlement: "paid",
      subscription_tier: "coach",
      subscription_status: "active",
    });
  });
  it("a Team plan the same way", async () => {
    const admin = seed();
    await buy(admin, PARENT_USER, tx({ productId: TEAM, appAccountToken: PARENT_USER }));
    await syncParentSubscription(
      admin,
      stripeSub({ status: "canceled", metadata: { userId: PARENT_USER, plan: "team" } }),
      "live",
    );
    expect(admin.tables.parent_profiles[0].subscription_status).toBe("active");
  });
  it("fails open before the migration", async () => {
    const admin = fakeAdmin(
      { coach_profiles: [coachRow()] },
      { missing: ["app_store_subscriptions"] },
    );
    expect(
      await stripeMayWrite(admin, COACH_USER, "coach", {
        live: true,
        environment: "live",
        columns: {
          subscription_status: "active",
          subscription_tier: "coach",
          trial_ends_at: null,
          current_period_end: null,
        },
      }),
    ).toBe(true);
    expect(await liveAppStorePlan(admin, COACH_USER, "coach")).toBeNull();
  });
});

describe("liveAppStorePlan (the web's refusals)", () => {
  it("is set while live, including cancelled-but-running and grace; not in billing retry", async () => {
    const admin = seed();
    await buy(admin, COACH_USER, tx());
    expect(await liveAppStorePlan(admin, COACH_USER, "coach", NOW)).not.toBeNull();
    expect(await liveAppStorePlan(admin, COACH_USER, "team", NOW)).toBeNull();
    const row = admin.tables.app_store_subscriptions[0];
    Object.assign(row, { auto_renew: false, renewal_signed_at: NOW.toISOString() });
    expect(await liveAppStorePlan(admin, COACH_USER, "coach", at(DAY))).not.toBeNull();
    Object.assign(row, {
      auto_renew: true,
      in_billing_retry: true,
      grace_expires_at: at(35 * DAY).toISOString(),
    });
    expect(await liveAppStorePlan(admin, COACH_USER, "coach", at(31 * DAY))).not.toBeNull();
    expect(await liveAppStorePlan(admin, COACH_USER, "coach", at(36 * DAY))).toBeNull();
  });
});
void PRO;

describe("what Gradus cannot do to an Apple plan (§6.8 B 10)", () => {
  it("Switch to free Coach answers 409 app_store_billed and changes nothing", async () => {
    const { restoreFoundingCoachTier } = await import("./founding-tier.server");
    const admin = seed({ founding_coach: true, entitlement: "promo_free" });
    await buy(admin, COACH_USER, tx());
    const err = await restoreFoundingCoachTier(
      { userId: COACH_USER, supabase: admin, admin },
      {},
      { apiContract: true },
      {
        createStripe: () => {
          throw new Error("Stripe must not be called");
        },
        defaultEnvironment: () => "live",
      } as never,
    ).catch((e: any) => e);
    expect([err.status, err.code]).toEqual([409, "app_store_billed"]);
    expect(coach(admin)).toMatchObject({ entitlement: "paid", subscription_tier: "coach_pro" });
  });
  it("the deletion impact names a renewing Apple plan and nothing once it is cancelled", async () => {
    const { renewingAppStorePlanFor } = await import("./account-deletion.server");
    const admin = seed();
    await buy(admin, COACH_USER, tx());
    expect(await renewingAppStorePlanFor(admin, COACH_USER)).toMatchObject({
      productId: PRO,
      autoRenew: true,
    });
    Object.assign(admin.tables.app_store_subscriptions[0], {
      auto_renew: false,
      renewal_signed_at: NOW.toISOString(),
    });
    expect(await renewingAppStorePlanFor(admin, COACH_USER)).toBeNull();
  });
});

describe("second review", () => {
  it("someone paying in both places is told, and keeps a way to cancel the web plan", async () => {
    const { appStorePlan } = await import("./app-store-subscriptions.server");
    const admin = seed({
      entitlement: "paid",
      subscription_tier: "coach",
      subscription_status: "active",
      subscription_environment: "live",
      stripe_subscription_id: "sub_1",
    });
    await buy(admin, COACH_USER, tx());
    expect(await appStorePlan(admin, COACH_USER, "coach", NOW)).toMatchObject({
      inForce: true,
      webPlanParked: true,
    });
  });
  it("billing retry with renewal on: web checkout refuses, notices still name the plan", async () => {
    const { webCheckoutRefusal, APP_STORE_RETRYING_MESSAGE } =
      await import("./app-store-guards.server");
    const { renewingAppStorePlanFor } = await import("./account-deletion.server");
    const admin = seed();
    await buy(admin, COACH_USER, tx());
    // These read the real clock.
    const ago = (d: number) => new Date(Date.now() - d * DAY).toISOString();
    Object.assign(admin.tables.app_store_subscriptions[0], {
      purchased_at: ago(32),
      first_signed_at: ago(32),
      expires_at: ago(2),
      in_billing_retry: true,
      auto_renew: true,
      renewal_signed_at: ago(1),
    });
    expect(await webCheckoutRefusal(admin, COACH_USER, "coach")).toBe(APP_STORE_RETRYING_MESSAGE);
    expect(await renewingAppStorePlanFor(admin, COACH_USER)).not.toBeNull();
    admin.tables.app_store_subscriptions[0].auto_renew = false;
    expect(await webCheckoutRefusal(admin, COACH_USER, "coach")).toBeNull();
  });
  it("while the app sells, web checkout refuses everyone new; off, it sells as before", async () => {
    const { webCheckoutRefusal, WEB_CHECKOUT_CLOSED_MESSAGE } =
      await import("./app-store-guards.server");
    const admin = seed();
    const on = { APPLE_IAP_ENABLED: "true" } as NodeJS.ProcessEnv;
    const off = {} as NodeJS.ProcessEnv;
    expect(await webCheckoutRefusal(admin, COACH_USER, "coach", on)).toBe(
      WEB_CHECKOUT_CLOSED_MESSAGE,
    );
    expect(await webCheckoutRefusal(admin, COACH_USER, "team", on)).toBe(
      WEB_CHECKOUT_CLOSED_MESSAGE,
    );
    expect(await webCheckoutRefusal(admin, COACH_USER, "coach", off)).toBeNull();
  });
  it("leaving a club with an Apple plan already cancelled keeps the free days for after it ends", async () => {
    const { clearOrganizationLink } = await import("./orgs.server");
    const admin = seed({ entitlement: "club_covered", organization_id: "org-1" });
    await buy(admin, COACH_USER, tx());
    admin.tables.app_store_subscriptions[0].auto_renew = false;
    await clearOrganizationLink({ supabase: admin, admin, userId: COACH_USER } as any);
    expect(coach(admin).organization_id).toBeNull();
    expect(coach(admin).free_access_until).not.toBeNull();
    expect(coach(admin).entitlement).toBe("paid");
  });
  it("leaving a club while paying Apple gives no free days to outlast it", async () => {
    const { leaveClubForAppStorePlan } = await import("./orgs.server");
    const admin = seed({ entitlement: "club_covered", organization_id: "org-1" });
    await buy(admin, COACH_USER, tx());
    expect(coach(admin).entitlement).toBe("club_covered");
    // The seat trigger's work, as the database would do it on the first update.
    const real = admin.from.bind(admin);
    admin.from = (t: string) => {
      const api = real(t);
      if (t !== "coach_profiles") return api;
      const update = api.update;
      api.update = (p: any) =>
        update(
          p.organization_id === null
            ? { ...p, entitlement: "promo_free", free_access_until: at(90 * DAY).toISOString() }
            : p,
        );
      return api;
    };
    // A settle that fails still leaves the coach their access.
    const realRpc = admin.rpc;
    admin.rpc = async () => ({ data: null, error: { message: "stalled" } });
    await leaveClubForAppStorePlan(admin, "coach-1", COACH_USER);
    expect(coach(admin).entitlement).toBe("paid");
    admin.rpc = realRpc;
    await leaveClubForAppStorePlan(admin, "coach-1", COACH_USER);
    expect(coach(admin)).toMatchObject({
      organization_id: null,
      entitlement: "paid",
      free_access_until: null,
      subscription_tier: "coach_pro",
    });
    const t = at(40 * DAY);
    await handleAppStoreNotification(
      admin,
      await notification("EXPIRED", tx(), renewal({ autoRenewStatus: 0, signedDate: t.getTime() })),
      deps({ now: t }),
    );
    expect(coach(admin).entitlement).toBe("pending");
  });
  it("a web plan in force stays the coach's to switch, even with an Apple plan kept beside it", async () => {
    const { restoreFoundingCoachTier } = await import("./founding-tier.server");
    const admin = seed({
      founding_coach: true,
      entitlement: "paid",
      subscription_tier: "coach_pro",
      subscription_status: "active",
      subscription_environment: "live",
      stripe_subscription_id: "sub_1",
      stripe_customer_id: "cus_1",
    });
    await buy(admin, COACH_USER, tx({ productId: COACH }));
    expect(admin.tables.app_store_subscriptions[0].projected).toBe(false);
    const canceled: string[] = [];
    await restoreFoundingCoachTier(
      { userId: COACH_USER, supabase: admin, admin },
      {},
      { apiContract: true },
      {
        createStripe: () => ({
          subscriptions: {
            list: async () => ({ data: [{ id: "sub_1", status: "active" }] }),
            cancel: async (id: string) => void canceled.push(id),
          },
        }),
        defaultEnvironment: () => "live",
      } as never,
    );
    expect(canceled).toEqual(["sub_1"]);
  });
  it("joining with a code during onboarding returns the Apple plan to cancel", async () => {
    const { claimOrganizationInviteCode } = await import("./orgs.server");
    const admin = seed();
    admin.tables.organization_invite_codes = [
      {
        code: "CLUB1",
        active: true,
        organization_id: "org-1",
        organizations: { id: "org-1", name: "Rink", active: true },
      },
    ];
    admin.tables.organizations = [{ id: "org-1", content_version: 0 }];
    await buy(admin, COACH_USER, tx());
    const res = await claimOrganizationInviteCode(
      { userId: COACH_USER, supabase: admin, admin } as never,
      "CLUB1",
    ).catch((e: any) => e);
    expect(res.appStoreBilled).toMatchObject({ productId: PRO, autoRenew: true });
  });
});

describe("third review", () => {
  it("a free TestFlight plan on a real account is no paid plan to any guard", async () => {
    const sandbox = tx({ environment: "Sandbox" });
    const real = seed({ entitlement: "club_covered", organization_id: "org-1" });
    await handleAppStoreNotification(
      real,
      await notification("SUBSCRIBED", sandbox, renewal({ environment: "Sandbox" })),
      deps(),
    );
    expect(real.tables.app_store_subscriptions).toHaveLength(1);
    expect(await liveAppStorePlan(real, COACH_USER, "coach", NOW)).toBeNull();
    expect(await webCheckoutRefusal(real, COACH_USER, "coach")).toBeNull();

    const tester = seed({ is_test: true });
    await handleAppStoreNotification(
      tester,
      await notification("SUBSCRIBED", sandbox, renewal({ environment: "Sandbox" })),
      deps(),
    );
    expect(await liveAppStorePlan(tester, COACH_USER, "coach", NOW)).not.toBeNull();
  });
  it("a new web plan beside Apple is parked even when an old cancelled web plan is on the profile", async () => {
    const admin = seed({ stripe_subscription_id: "sub_old", subscription_status: "canceled" });
    await buy(admin, COACH_USER, tx());
    await syncCoachSubscription(admin, stripeSub({ id: "sub_2" }), "live");
    expect(coach(admin)).toMatchObject({
      subscription_tier: "coach_pro",
      stripe_subscription_id: "sub_2",
    });
    expect(admin.tables.app_store_subscriptions[0].displaced_web).toMatchObject({
      subscription_tier: "coach",
      subscription_status: "active",
    });
  });
  it("a web plan parked beside Apple keeps its environment, so it can come back", async () => {
    const admin = seed({ subscription_environment: null });
    await buy(admin, COACH_USER, tx());
    await syncCoachSubscription(admin, stripeSub(), "live");
    expect(coach(admin)).toMatchObject({
      subscription_tier: "coach_pro",
      subscription_environment: "live",
    });
  });
});
