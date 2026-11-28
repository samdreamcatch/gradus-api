import { describe, expect, it } from "bun:test";
import {
  PLAY_BILLED_MESSAGE,
  PLAY_ON_HOLD_MESSAGE,
  WEB_CHECKOUT_CLOSED_ANDROID_MESSAGE,
  WEB_CHECKOUT_CLOSED_BOTH_MESSAGE,
  WEB_CHECKOUT_CLOSED_MESSAGE,
  chargingStorePlan,
  liveStorePlan,
  storeMayWrite,
  webCheckoutClosed,
  webCheckoutRefusal,
} from "./app-store-guards.server";
import { recordTransactions } from "./app-store-subscriptions.server";
import {
  markCoachSubscriptionDeleted,
  syncCoachSubscription,
} from "./coach-subscription-sync.server";
import {
  COACH,
  COACH_USER,
  DAY,
  NOW,
  PARENT_USER,
  coachRow,
  deps as appleDeps,
  fakeAdmin,
  parentRow,
  sign,
  tx,
} from "./app-store-test-helpers";
import { recordPlayPurchases } from "./play-subscriptions.server";
import { PLAY_COACH, PLAY_PRO, PLAY_TEAM, fakePlayApi, googleSub } from "./play-test-helpers";

/* eslint-disable @typescript-eslint/no-explicit-any */
const at = (o: number) => new Date(NOW.getTime() + o);
const iso = (o: number) => at(o).toISOString();
const coach = (a: any) => a.tables.coach_profiles[0];
const playRow = (a: any, token = "t1") =>
  (a.tables.play_subscriptions ?? []).find((r: any) => r.purchase_token === token);
const deps = (api = fakePlayApi(), over: Record<string, unknown> = {}) =>
  ({ ...appleDeps(), api, ...over }) as any;
const seed = (over: any = {}) =>
  fakeAdmin({
    coach_profiles: [coachRow(over)],
    parent_profiles: [parentRow()],
    athletes: [],
    push_tokens: [],
  });
const buyPlay = (
  admin: any,
  user: string,
  token: string,
  sub: any,
  d = deps(fakePlayApi({ [token]: sub })),
) =>
  recordPlayPurchases(
    admin,
    user,
    { purchases: [{ purchaseToken: token, productId: PLAY_PRO }] },
    d,
  );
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

describe("Stripe events beside a live Google Play plan (§6.8 B 8, PB3)", () => {
  it("a lower web plan does not take the columns; it waits on the Play row and comes back later", async () => {
    const admin = seed();
    const api = fakePlayApi({ t1: googleSub() });
    await buyPlay(admin, COACH_USER, "t1", googleSub(), deps(api));
    await syncCoachSubscription(admin, stripeSub(), "live");
    expect(coach(admin)).toMatchObject({
      entitlement: "paid",
      subscription_tier: "coach_pro",
      stripe_subscription_id: "sub_1",
    });
    expect(playRow(admin).displaced_web).toMatchObject({
      subscription_tier: "coach",
      subscription_status: "active",
    });
    // The Play plan ends: the parked web plan comes back as Stripe has it.
    const t = at(40 * DAY);
    const back = {
      subscription_status: "active",
      subscription_tier: "coach",
      trial_ends_at: null,
      current_period_end: iso(60 * DAY),
    };
    api.subs.set(
      "t1",
      googleSub({ subscriptionState: "SUBSCRIPTION_STATE_EXPIRED", expiryTime: iso(29 * DAY) }),
    );
    await buyPlay(
      admin,
      COACH_USER,
      "t1",
      googleSub(),
      deps(api, { now: t, readWebPlan: async () => back }),
    );
    expect(coach(admin)).toMatchObject({ entitlement: "paid", subscription_tier: "coach" });
  });
  it("a higher web plan takes over, and Google Play steps back", async () => {
    const admin = seed();
    await buyPlay(admin, COACH_USER, "t1", googleSub({ productId: PLAY_COACH }));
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
    expect(playRow(admin).projected).toBe(false);
  });
  it("a web plan ending never writes over a live Play plan", async () => {
    for (const run of [
      (a: any) => markCoachSubscriptionDeleted(a, stripeSub({ status: "canceled" })),
      (a: any) => syncCoachSubscription(a, stripeSub({ status: "canceled" }), "live"),
    ]) {
      const admin = seed({ stripe_subscription_id: "sub_1" });
      await buyPlay(admin, COACH_USER, "t1", googleSub());
      await run(admin);
      expect(coach(admin)).toMatchObject({
        entitlement: "paid",
        subscription_tier: "coach_pro",
        subscription_status: "active",
      });
      expect(playRow(admin).displaced_web).toBeNull();
    }
  });
  it("storeMayWrite says no only while a live store row holds the columns", async () => {
    const admin = seed();
    const web = {
      live: true,
      environment: "live",
      columns: {
        subscription_status: "active",
        subscription_tier: "coach",
        trial_ends_at: null,
        current_period_end: iso(30 * DAY),
      },
    };
    expect(await storeMayWrite(admin, COACH_USER, "coach", web, NOW)).toBe(true);
    await buyPlay(admin, COACH_USER, "t1", googleSub());
    expect(await storeMayWrite(admin, COACH_USER, "coach", web, NOW)).toBe(false);
    expect(playRow(admin).displaced_web).toMatchObject({ subscription_tier: "coach" });
  });
});

describe("web checkout and the Play plan (§6.8 B 4)", () => {
  it("refuses a live Play plan, and account hold with renewal on; sells again once it is off", async () => {
    const admin = seed();
    const api = fakePlayApi({ t1: googleSub() });
    await buyPlay(admin, COACH_USER, "t1", googleSub(), deps(api));
    expect(await webCheckoutRefusal(admin, COACH_USER, "coach", {})).toBe(PLAY_BILLED_MESSAGE);
    expect(await liveStorePlan(admin, COACH_USER, "coach", NOW)).toMatchObject({
      store: "google_play",
      productId: PLAY_PRO,
    });
    // Team is another kind: nothing refuses it.
    expect(await webCheckoutRefusal(admin, COACH_USER, "team", {})).toBeNull();
    api.subs.set(
      "t1",
      googleSub({ subscriptionState: "SUBSCRIPTION_STATE_ON_HOLD", expiryTime: iso(-DAY) }),
    );
    await buyPlay(admin, COACH_USER, "t1", googleSub(), deps(api, { now: at(1000) }));
    expect(await webCheckoutRefusal(admin, COACH_USER, "coach", {})).toBe(PLAY_ON_HOLD_MESSAGE);
    expect(await chargingStorePlan(admin, COACH_USER, "coach", at(2000))).toMatchObject({
      status: "on_hold",
    });
    api.subs.set(
      "t1",
      googleSub({
        subscriptionState: "SUBSCRIPTION_STATE_ON_HOLD",
        expiryTime: iso(-DAY),
        autoRenewEnabled: false,
      }),
    );
    await buyPlay(admin, COACH_USER, "t1", googleSub(), deps(api, { now: at(3000) }));
    expect(await webCheckoutRefusal(admin, COACH_USER, "coach", {})).toBeNull();
  });
  it("closes to everyone new while either store sells, naming the app(s) that do", async () => {
    const admin = seed();
    expect(webCheckoutClosed({})).toBe(false);
    expect(await webCheckoutRefusal(admin, COACH_USER, "coach", {})).toBeNull();
    expect(
      await webCheckoutRefusal(admin, COACH_USER, "coach", { APPLE_IAP_ENABLED: "true" }),
    ).toBe(WEB_CHECKOUT_CLOSED_MESSAGE);
    expect(
      await webCheckoutRefusal(admin, COACH_USER, "coach", { PLAY_BILLING_ENABLED: "true" }),
    ).toBe(WEB_CHECKOUT_CLOSED_ANDROID_MESSAGE);
    expect(
      await webCheckoutRefusal(admin, COACH_USER, "coach", {
        APPLE_IAP_ENABLED: "true",
        PLAY_BILLING_ENABLED: "true",
      }),
    ).toBe(WEB_CHECKOUT_CLOSED_BOTH_MESSAGE);
    expect(webCheckoutClosed({ PLAY_BILLING_ENABLED: "true" })).toBe(true);
  });
  it("the plan in force is named first when both stores hold a plan", async () => {
    const admin = seed();
    await buyPlay(admin, COACH_USER, "t1", googleSub());
    // Apple lands after by notification (N110: both kept; Play holds the columns).
    await recordTransactions(
      admin,
      COACH_USER,
      { signedTransactions: [await sign(tx())] },
      appleDeps(),
    );
    const plan = await chargingStorePlan(admin, COACH_USER, "coach", NOW);
    expect(plan).toMatchObject({ store: "google_play", inForce: true });
    expect(await webCheckoutRefusal(admin, COACH_USER, "coach", {})).toBe(PLAY_BILLED_MESSAGE);
  });
});

describe("what Gradus does and does not do to a Play plan (§6.8 B 10)", () => {
  it("Switch to free Coach answers 409 play_billed and changes nothing", async () => {
    const { restoreFoundingCoachTier } = await import("./founding-tier.server");
    const admin = seed({ founding_coach: true, entitlement: "promo_free" });
    await buyPlay(admin, COACH_USER, "t1", googleSub());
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
    expect([err.status, err.code]).toEqual([409, "play_billed"]);
    expect(coach(admin)).toMatchObject({ entitlement: "paid", subscription_tier: "coach_pro" });
  });
  it("joining a club returns the Play plan to cancel; the club covers the coach at once", async () => {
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
    await buyPlay(admin, COACH_USER, "t1", googleSub());
    const res = await claimOrganizationInviteCode(
      { userId: COACH_USER, supabase: admin, admin } as never,
      "CLUB1",
    );
    expect(res.playBilled).toMatchObject({ productId: PLAY_PRO, autoRenew: true });
    expect(res.appStoreBilled).toBeNull();
    expect(coach(admin).organization_id).toBe("org-1");
  });
  it("leaving a club with a Play plan already cancelled keeps the 90 free days for after it ends", async () => {
    const { clearOrganizationLink } = await import("./orgs.server");
    const admin = seed({ entitlement: "club_covered", organization_id: "org-1" });
    await buyPlay(
      admin,
      COACH_USER,
      "t1",
      googleSub({ subscriptionState: "SUBSCRIPTION_STATE_CANCELED", autoRenewEnabled: false }),
    );
    await clearOrganizationLink({ supabase: admin, admin, userId: COACH_USER } as any);
    expect(coach(admin).organization_id).toBeNull();
    expect(coach(admin).free_access_until).not.toBeNull();
    expect(coach(admin).entitlement).toBe("paid");
  });
  it("leaving a club while paying Google Play gives no free days to outlast it", async () => {
    const { clearOrganizationLink } = await import("./orgs.server");
    const admin = seed({ entitlement: "club_covered", organization_id: "org-1" });
    await buyPlay(admin, COACH_USER, "t1", googleSub());
    expect(coach(admin).entitlement).toBe("club_covered");
    await clearOrganizationLink({ supabase: admin, admin, userId: COACH_USER } as any);
    expect(coach(admin)).toMatchObject({
      organization_id: null,
      entitlement: "paid",
      free_access_until: null,
      subscription_tier: "coach_pro",
    });
  });
  it("the deletion impact names a renewing Play plan; the person's yes stops it with DEVELOPER_REQUESTED_STOP_PAYMENTS", async () => {
    const { renewingPlayPlanFor, stopPlayRenewalFor } = await import("./account-deletion.server");
    const admin = seed();
    const api = fakePlayApi({
      t1: googleSub(),
      tm: googleSub({ productId: PLAY_TEAM, accountId: PARENT_USER }),
    });
    await buyPlay(admin, COACH_USER, "t1", googleSub(), deps(api));
    expect(await renewingPlayPlanFor(admin, COACH_USER)).toMatchObject({
      productId: PLAY_PRO,
      autoRenew: true,
    });
    const stopped = await stopPlayRenewalFor(admin, COACH_USER, { api });
    expect(stopped).toEqual(["t1"]);
    expect(api.canceled).toEqual([{ token: "t1", type: "DEVELOPER_REQUESTED_STOP_PAYMENTS" }]);
    expect(playRow(admin).auto_renew).toBe(false);
    expect(await renewingPlayPlanFor(admin, COACH_USER)).toBeNull();
    // Nothing renewing: nothing to cancel, no Google call.
    expect(await stopPlayRenewalFor(admin, PARENT_USER, { api })).toEqual([]);
    // Google refuses: the deletion must not go on.
    const other = seed();
    const api2 = fakePlayApi({ t1: googleSub() });
    await buyPlay(other, COACH_USER, "t1", googleSub(), deps(api2));
    api2.failing.add("cancel");
    const err = await stopPlayRenewalFor(other, COACH_USER, { api: api2 }).catch((e: any) => e);
    expect([err.status, err.code]).toEqual([502, "play_cancel_failed"]);
    expect(COACH).toBeTruthy();
  });
});
