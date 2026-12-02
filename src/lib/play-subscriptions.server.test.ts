import { describe, expect, it } from "bun:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { ApiError } from "./api/errors";
import {
  ATHLETE_USER,
  COACH_USER,
  DAY,
  NOW,
  OTHER_COACH_USER,
  PARENT_USER,
  PRO,
  coachRow,
  deps as appleDeps,
  fakeAdmin,
  parentRow,
  sign,
  tx,
} from "./app-store-test-helpers";
import { recordTransactions } from "./app-store-subscriptions.server";
import { PlayApiError } from "./play-api.server";
import { handlePlayNotification } from "./play-notifications.server";
import { parseSubscription, playStatus, type PlayRow } from "./play-state";
import {
  chargingPlayPlan,
  playPlan,
  recordPlayPurchases,
  recordPlayToken,
} from "./play-subscriptions.server";
import { sweepPlayPlans } from "./play-sync.server";
import {
  PLAY_COACH,
  PLAY_PRO,
  PLAY_TEAM,
  fakePlayApi,
  googleSub,
  pushBody,
  subscriptionNotification,
} from "./play-test-helpers";
import { teamPlanActiveFrom } from "./team.server";

/* eslint-disable @typescript-eslint/no-explicit-any */
const at = (offset: number) => new Date(NOW.getTime() + offset);
const iso = (offset: number) => at(offset).toISOString();
const coach = (admin: any) => admin.tables.coach_profiles[0];
const subs = (admin: any): PlayRow[] => admin.tables.play_subscriptions ?? [];
const row = (admin: any, token: string) => subs(admin).find((r) => r.purchase_token === token)!;

function deps(api = fakePlayApi(), over: Record<string, unknown> = {}) {
  return { ...appleDeps(), api, ...over } as any;
}
const seed = (over: any = {}) =>
  fakeAdmin({ coach_profiles: [coachRow(over)], parent_profiles: [], athletes: [] });
const report = (admin: any, user: string, tokens: string[], d: any) =>
  recordPlayPurchases(
    admin,
    user,
    { purchases: tokens.map((t) => ({ purchaseToken: t, productId: PLAY_PRO })) },
    d,
  );

describe("buying through Google Play", () => {
  it("puts Coach Pro on the coach, acknowledges, and pushes a silent refresh", async () => {
    const admin = seed();
    const api = fakePlayApi({ t1: googleSub() });
    const d = deps(api);
    const res = await report(admin, COACH_USER, ["t1"], d);
    expect(res.results).toEqual([{ purchaseToken: "t1", productId: PLAY_PRO, outcome: "active" }]);
    expect(coach(admin)).toMatchObject({
      entitlement: "paid",
      subscription_tier: "coach_pro",
      subscription_status: "active",
      current_period_end: iso(29 * DAY),
    });
    expect(row(admin, "t1")).toMatchObject({
      user_id: COACH_USER,
      projected: true,
      acknowledged: true,
      environment: "Production",
      base_plan_id: "monthly",
    });
    expect(api.acknowledged).toEqual(["t1"]);
    const ack = api.calls.find((c) => c.op === "acknowledge")!.args as { payload: string };
    expect(JSON.parse(ack.payload)).toEqual({ gradusUserId: COACH_USER });
    expect(d.pushed).toEqual([[COACH_USER]]);
  });
  it("is idempotent: the same token again acknowledges nothing twice and pushes nothing", async () => {
    const admin = seed();
    const api = fakePlayApi({ t1: googleSub() });
    await report(admin, COACH_USER, ["t1"], deps(api));
    const d = deps(api);
    await report(admin, COACH_USER, ["t1"], d);
    expect(api.acknowledged).toEqual(["t1"]);
    expect(d.pushed).toEqual([]);
  });
  it("records a purchase whatever the kill switch says", async () => {
    const admin = seed();
    const d = deps(fakePlayApi({ t1: googleSub() }), { env: { PLAY_BILLING_ENABLED: "false" } });
    expect((await report(admin, COACH_USER, ["t1"], d)).results[0].outcome).toBe("active");
  });
  it("judges each item on its own: unknown token, foreign product, wrong role, real", async () => {
    const admin = seed();
    const api = fakePlayApi({
      t1: googleSub(),
      other: googleSub({ productId: "com.other.thing" }),
      team: googleSub({ productId: PLAY_TEAM, accountId: null }),
    });
    const res = await report(admin, COACH_USER, ["nope", "other", "team", "t1"], deps(api));
    expect(res.results.map((r) => r.outcome)).toEqual([
      "invalid",
      "ignored",
      "wrong_role",
      "active",
    ]);
    // The Team purchase names nobody and the coach cannot hold it: recorded, never acknowledged.
    expect(row(admin, "team")).toMatchObject({ user_id: null, acknowledged: false });
    expect(api.acknowledged).toEqual(["t1"]);
  });
  it("buys Team for a parent", async () => {
    const admin = fakeAdmin({ coach_profiles: [], parent_profiles: [parentRow()], athletes: [] });
    const api = fakePlayApi({ tm: googleSub({ productId: PLAY_TEAM, accountId: PARENT_USER }) });
    const res = await report(admin, PARENT_USER, ["tm"], deps(api));
    expect(res.results[0].outcome).toBe("active");
    expect(teamPlanActiveFrom(admin.tables.parent_profiles[0], NOW.getTime())).toBe(true);
  });
  it("answers 503 unavailable before the migration and without a Google key", async () => {
    const admin = fakeAdmin(
      { coach_profiles: [coachRow()], parent_profiles: [], athletes: [] },
      { missing: ["play_subscriptions"] },
    );
    const err = await report(
      admin,
      COACH_USER,
      ["t1"],
      deps(fakePlayApi({ t1: googleSub() })),
    ).catch((e) => e);
    expect([err.status, err.code]).toEqual([503, "unavailable"]);
    expect(await playPlan(admin, COACH_USER, "coach", NOW)).toBeNull();
    const noKey = await report(seed(), COACH_USER, ["t1"], { ...appleDeps(), api: null }).catch(
      (e) => e,
    );
    expect(noKey).toBeInstanceOf(ApiError);
    expect(noKey.status).toBe(503);
  });
  it("a Google outage is thrown, never answered, so the app sends the token again", async () => {
    const api = fakePlayApi({ t1: googleSub() });
    api.failing.add("get");
    await expect(report(seed(), COACH_USER, ["t1"], deps(api))).rejects.toThrow("google down");
  });
  it("a failed acknowledgement leaves the row for the job and still grants access", async () => {
    const admin = seed();
    const api = fakePlayApi({ t1: googleSub() });
    api.failing.add("acknowledge");
    expect((await report(admin, COACH_USER, ["t1"], deps(api))).results[0].outcome).toBe("active");
    expect(row(admin, "t1").acknowledged).toBe(false);
    expect(coach(admin).entitlement).toBe("paid");
    api.failing.delete("acknowledge");
    const swept = await sweepPlayPlans(admin, deps(api));
    expect(swept.acknowledged).toBe(1);
    expect(row(admin, "t1").acknowledged).toBe(true);
  });
});

describe("test purchases (§6.8 G)", () => {
  const test = () => googleSub({ testPurchase: {} });
  it("are ignored when switched off, recorded otherwise", async () => {
    const off = await report(
      seed(),
      COACH_USER,
      ["t1"],
      deps(fakePlayApi({ t1: test() }), { env: { PLAY_BILLING_ACCEPT_TEST: "false" } }),
    );
    expect(off.results[0].outcome).toBe("ignored");
    const admin = seed({ is_test: true });
    expect(
      (await report(admin, COACH_USER, ["t1"], deps(fakePlayApi({ t1: test() })))).results[0]
        .outcome,
    ).toBe("active");
    expect(row(admin, "t1").environment).toBe("Test");
  });
  it("unlock only a test account by default; `true` lets every account count one", async () => {
    const real = seed();
    const res = await report(real, COACH_USER, ["t1"], deps(fakePlayApi({ t1: test() })));
    expect(res.results[0].outcome).toBe("ignored");
    expect(coach(real).entitlement).toBe("pending");
    expect(await playPlan(real, COACH_USER, "coach", NOW)).toBeNull();
    const all = seed();
    const d = deps(fakePlayApi({ t1: test() }), { env: { PLAY_BILLING_ACCEPT_TEST: "true" } });
    expect((await report(all, COACH_USER, ["t1"], d)).results[0].outcome).toBe("active");
    expect(coach(all).entitlement).toBe("paid");
  });
});

describe("rule 7: what each Google state writes", () => {
  // A live plan first, then Google's next state for it; the row holds the columns throughout.
  const states: [string, Record<string, unknown>, string, boolean][] = [
    ["SUBSCRIPTION_STATE_ACTIVE", { expiryTime: iso(59 * DAY) }, "active", true],
    [
      "SUBSCRIPTION_STATE_ACTIVE",
      { offerId: "founding-pro-trial", expiryTime: iso(89 * DAY) },
      "trialing",
      true,
    ],
    ["SUBSCRIPTION_STATE_CANCELED", { autoRenewEnabled: false }, "active", true],
    ["SUBSCRIPTION_STATE_IN_GRACE_PERIOD", { expiryTime: iso(31 * DAY) }, "past_due", true],
    ["SUBSCRIPTION_STATE_ON_HOLD", { expiryTime: iso(-DAY) }, "unpaid", false],
    ["SUBSCRIPTION_STATE_PAUSED", { expiryTime: iso(-DAY) }, "unpaid", false],
    ["SUBSCRIPTION_STATE_EXPIRED", { expiryTime: iso(-DAY) }, "canceled", false],
  ];
  for (const [state, over, status, access] of states) {
    it(`${state} ${JSON.stringify(over)} → ${status}`, async () => {
      const admin = seed({ founding_coach: true });
      const api = fakePlayApi({ t1: googleSub() });
      await report(admin, COACH_USER, ["t1"], deps(api, { now: at(-60_000) }));
      api.subs.set("t1", googleSub({ subscriptionState: state, ...over }));
      const res = await report(admin, COACH_USER, ["t1"], deps(api));
      expect(res.results[0].outcome).toBe(access ? "active" : "ended");
      expect(coach(admin).subscription_status).toBe(status);
      expect(coach(admin).entitlement).toBe(access ? "paid" : "promo_free");
      expect(coach(admin).subscription_tier).toBe(access ? "coach_pro" : null);
      expect(coach(admin).current_period_end).toBe((over.expiryTime as string) ?? iso(29 * DAY));
      if (status === "trialing") {
        expect(coach(admin).trial_ends_at).toBe(iso(89 * DAY));
        expect(coach(admin).founding_pro_trial_used).toBe(true);
      } else {
        expect(coach(admin).trial_ends_at).toBeNull();
      }
    });
  }
  it("a first purchase that is not live writes nothing onto a profile that shows no plan", async () => {
    const admin = seed();
    const api = fakePlayApi({
      t1: googleSub({ subscriptionState: "SUBSCRIPTION_STATE_ON_HOLD", expiryTime: iso(-DAY) }),
    });
    expect((await report(admin, COACH_USER, ["t1"], deps(api))).results[0].outcome).toBe("ended");
    expect(coach(admin)).toMatchObject({ entitlement: "pending", subscription_status: null });
    expect(await playPlan(admin, COACH_USER, "coach", NOW)).toMatchObject({
      status: "on_hold",
      inForce: false,
    });
  });
  it("a pending purchase grants nothing, is not acknowledged, and is not final", async () => {
    const admin = seed();
    const api = fakePlayApi({
      t1: googleSub({ subscriptionState: "SUBSCRIPTION_STATE_PENDING", expiryTime: undefined }),
    });
    const res = await report(admin, COACH_USER, ["t1"], deps(api));
    expect(res.results[0].outcome).toBe("pending");
    expect(coach(admin).entitlement).toBe("pending");
    expect(api.acknowledged).toEqual([]);
    api.subs.set("t1", googleSub());
    expect(
      (await report(admin, COACH_USER, ["t1"], deps(api, { now: at(60_000) }))).results[0].outcome,
    ).toBe("active");
    expect(api.acknowledged).toEqual(["t1"]);
  });
  it("a revoked period ends access at the revocation time; an earlier period's refund changes nothing", async () => {
    const admin = seed();
    const api = fakePlayApi({ t1: googleSub() });
    await report(admin, COACH_USER, ["t1"], deps(api));
    // Refund of an earlier period: Google still says active.
    const req = (type: number, time = NOW.getTime()) =>
      new Request("https://x/api/public/webhooks/google-play", {
        method: "POST",
        headers: { authorization: "Bearer ok" },
        body: pushBody(subscriptionNotification("t1", type, { eventTimeMillis: String(time) })),
      });
    const d = deps(api, { oidcKeys: async () => OIDC_KEY.publicKey, env: OIDC_ENV });
    const okToken = await oidcToken({});
    await handlePlayNotification(
      admin,
      new Request("https://x", {
        method: "POST",
        headers: { authorization: `Bearer ${okToken}` },
        body: pushBody(subscriptionNotification("t1", 12)),
      }),
      d,
    );
    expect(coach(admin).subscription_status).toBe("active");
    expect(row(admin, "t1").revoked_at).toBeNull();
    // Revoked for the period covering now: Google reports EXPIRED, the notification's time is the end.
    api.subs.set(
      "t1",
      googleSub({ subscriptionState: "SUBSCRIPTION_STATE_EXPIRED", expiryTime: iso(0) }),
    );
    const when = NOW.getTime() + 60_000;
    await handlePlayNotification(
      admin,
      new Request("https://x", {
        method: "POST",
        headers: { authorization: `Bearer ${okToken}` },
        body: pushBody(subscriptionNotification("t1", 12, { eventTimeMillis: String(when) })),
      }),
      d,
    );
    expect(row(admin, "t1").revoked_at).toBe(new Date(when).toISOString());
    expect(coach(admin)).toMatchObject({
      subscription_status: "canceled",
      entitlement: "pending",
      current_period_end: new Date(when).toISOString(),
    });
    void req;
  });
  it("an older read never overwrites a newer one", async () => {
    const admin = seed();
    const api = fakePlayApi({ t1: googleSub() });
    await report(admin, COACH_USER, ["t1"], deps(api, { now: at(60_000) }));
    api.subs.set(
      "t1",
      googleSub({ subscriptionState: "SUBSCRIPTION_STATE_EXPIRED", expiryTime: iso(-DAY) }),
    );
    await report(admin, COACH_USER, ["t1"], deps(api, { now: NOW }));
    expect(row(admin, "t1").subscription_state).toBe("SUBSCRIPTION_STATE_ACTIVE");
    expect(coach(admin).entitlement).toBe("paid");
  });
});

describe("rule 5: plan changes and the token chain", () => {
  it("an upgrade's new token inherits the binding and the old one stops counting", async () => {
    const admin = seed();
    const api = fakePlayApi({ old: googleSub({ productId: PLAY_COACH }) });
    await report(admin, COACH_USER, ["old"], deps(api));
    expect(coach(admin).subscription_tier).toBe("coach");
    api.subs.set("new", googleSub({ linkedPurchaseToken: "old", accountId: null }));
    api.subs.set(
      "old",
      googleSub({
        productId: PLAY_COACH,
        subscriptionState: "SUBSCRIPTION_STATE_EXPIRED",
        expiryTime: iso(0),
        canceledStateContext: { replacementCancellation: {} },
      }),
    );
    const res = await report(admin, COACH_USER, ["new"], deps(api, { now: at(1000) }));
    expect(res.results[0].outcome).toBe("active");
    expect(row(admin, "new")).toMatchObject({
      user_id: COACH_USER,
      linked_purchase_token: "old",
      projected: true,
    });
    expect(row(admin, "old").superseded_by).toBe("new");
    expect(coach(admin).subscription_tier).toBe("coach_pro");
    expect(api.revoked).toEqual([]);
  });
  it("the replaced token's EXPIRED is not a lapse: access holds until the new token lands", async () => {
    const admin = seed();
    const api = fakePlayApi({ old: googleSub({ productId: PLAY_COACH }) });
    await report(admin, COACH_USER, ["old"], deps(api));
    api.subs.set(
      "old",
      googleSub({
        productId: PLAY_COACH,
        subscriptionState: "SUBSCRIPTION_STATE_EXPIRED",
        expiryTime: iso(0),
        canceledStateContext: { replacementCancellation: {} },
      }),
    );
    await recordPlayToken(
      admin,
      { purchaseToken: "old", reporter: null },
      deps(api, { now: at(1000) }),
    );
    expect(playStatus(row(admin, "old"), at(2000))).toBe("active");
    expect(coach(admin)).toMatchObject({ entitlement: "paid", subscription_tier: "coach" });
    // Google is the truth: a later plain EXPIRED (no replacement context) ends it.
    api.subs.set(
      "old",
      googleSub({
        productId: PLAY_COACH,
        subscriptionState: "SUBSCRIPTION_STATE_EXPIRED",
        expiryTime: iso(0),
      }),
    );
    await recordPlayToken(
      admin,
      { purchaseToken: "old", reporter: null },
      deps(api, { now: at(3000) }),
    );
    expect(playStatus(row(admin, "old"), at(4000))).toBe("expired");
    expect(coach(admin).entitlement).toBe("pending");
  });
  it("a deferred downgrade shows the next plan and keeps the current one", () => {
    const sub = parseSubscription(
      googleSub({
        lineItems: [
          {
            productId: PLAY_PRO,
            expiryTime: iso(10 * DAY),
            autoRenewingPlan: { autoRenewEnabled: true },
            deferredItemReplacement: { productId: PLAY_COACH },
          },
          {
            productId: PLAY_COACH,
            expiryTime: iso(40 * DAY),
            autoRenewingPlan: { autoRenewEnabled: true },
          },
        ],
      }),
      NOW,
    )!;
    expect([sub.plan, sub.nextProductId, sub.expiresAt]).toEqual([
      "coach_pro",
      PLAY_COACH,
      at(10 * DAY).getTime(),
    ]);
  });
  it("an out-of-app resubscription binds through outOfAppPurchaseContext, stored on the first read", async () => {
    const admin = seed();
    const api = fakePlayApi({
      old: googleSub({ subscriptionState: "SUBSCRIPTION_STATE_EXPIRED", expiryTime: iso(-DAY) }),
    });
    await report(admin, COACH_USER, ["old"], deps(api));
    api.subs.set(
      "resub",
      googleSub({
        accountId: null,
        outOfAppPurchaseContext: {
          expiredPurchaseToken: "old",
          expiredExternalAccountIdentifiers: { obfuscatedExternalAccountId: COACH_USER },
        },
      }),
    );
    // Arrives by notification, with the app closed.
    const res = await recordPlayToken(admin, { purchaseToken: "resub", reporter: null }, deps(api));
    expect(res.outcome).toBe("active");
    expect(row(admin, "resub")).toMatchObject({
      user_id: COACH_USER,
      expired_purchase_token: "old",
      expired_account_token: COACH_USER,
      acknowledged: true,
    });
    expect(coach(admin).entitlement).toBe("paid");
  });
  it("a purchase nobody can be tied to is recorded, never acknowledged, and flagged after a day", async () => {
    const admin = seed();
    const api = fakePlayApi({ promo: googleSub({ accountId: null }) });
    const res = await recordPlayToken(admin, { purchaseToken: "promo", reporter: null }, deps(api));
    expect(res).toMatchObject({ outcome: "ended", owner: null });
    expect(row(admin, "promo").acknowledged).toBe(false);
    expect(api.acknowledged).toEqual([]);
    expect(coach(admin).entitlement).toBe("pending");
    expect((await sweepPlayPlans(admin, deps(api))).flagged).toBe(0);
    const later = await sweepPlayPlans(admin, deps(api, { now: at(2 * DAY) }));
    expect(later.flagged).toBe(1);
    expect(admin.tables.billing_events[0].event_type).toBe("google_play.unattributed_purchase");
    // The app reports it from a signed-in coach: it binds and is acknowledged then.
    const claimed = await report(admin, COACH_USER, ["promo"], deps(api));
    expect(claimed.results[0].outcome).toBe("active");
    expect(row(admin, "promo")).toMatchObject({ user_id: COACH_USER, acknowledged: true });
  });
  it("a deleted account's row is free to bind again; a bound one answers other_account", async () => {
    const admin = fakeAdmin({
      coach_profiles: [coachRow(), coachRow({ id: "coach-2", user_id: OTHER_COACH_USER })],
      parent_profiles: [],
      athletes: [],
    });
    const api = fakePlayApi({ t1: googleSub() });
    await report(admin, COACH_USER, ["t1"], deps(api));
    expect((await report(admin, OTHER_COACH_USER, ["t1"], deps(api))).results[0].outcome).toBe(
      "other_account",
    );
    // The account is deleted: the foreign key unbinds the row.
    admin.tables.coach_profiles.splice(0, 1);
    row(admin, "t1").user_id = null;
    api.subs.set("t1", googleSub({ accountId: OTHER_COACH_USER }));
    expect((await report(admin, OTHER_COACH_USER, ["t1"], deps(api))).results[0].outcome).toBe(
      "active",
    );
    expect(row(admin, "t1").user_id).toBe(OTHER_COACH_USER);
  });
});

describe("rule 3 and 4: refusals are revoked with a full refund and never acknowledged", () => {
  it("an athlete's report changes nothing unless the purchase names the athlete", async () => {
    const admin = fakeAdmin({
      coach_profiles: [coachRow()],
      parent_profiles: [],
      athletes: [{ id: "a1", user_id: ATHLETE_USER }],
    });
    const api = fakePlayApi({ t1: googleSub(), mine: googleSub({ accountId: ATHLETE_USER }) });
    const res = await report(admin, ATHLETE_USER, ["t1", "mine"], deps(api));
    expect(res.results.map((r) => r.outcome)).toEqual(["wrong_role", "wrong_role"]);
    expect(subs(admin).map((r) => r.purchase_token)).toEqual(["mine"]);
    expect(row(admin, "mine")).toMatchObject({ refusal_reason: "wrong_role", acknowledged: false });
    expect(typeof row(admin, "mine").refused_at).toBe("string");
    expect(typeof row(admin, "mine").refund_revoked_at).toBe("string");
    expect(api.revoked).toEqual(["mine"]);
    expect(api.acknowledged).toEqual([]);
    expect(coach(admin).entitlement).toBe("pending");
  });
  it("a coach product on a parent account that names it is refunded", async () => {
    const admin = fakeAdmin({ coach_profiles: [], parent_profiles: [parentRow()], athletes: [] });
    const api = fakePlayApi({ t1: googleSub({ accountId: PARENT_USER }) });
    const res = await report(admin, PARENT_USER, ["t1"], deps(api));
    expect(res.results[0].outcome).toBe("wrong_role");
    expect(api.revoked).toEqual(["t1"]);
    expect(row(admin, "t1").refusal_reason).toBe("wrong_role");
  });
  it("a Play purchase for someone with a live Apple plan is refunded, and Apple keeps the columns", async () => {
    const admin = seed();
    await recordTransactions(
      admin,
      COACH_USER,
      { signedTransactions: [await sign(tx())] },
      appleDeps(),
    );
    const api = fakePlayApi({ t1: googleSub() });
    const res = await report(admin, COACH_USER, ["t1"], deps(api));
    expect(res.results[0].outcome).toBe("refunded");
    expect(row(admin, "t1")).toMatchObject({
      refusal_reason: "charging_elsewhere",
      acknowledged: false,
      projected: false,
    });
    expect(api.revoked).toEqual(["t1"]);
    expect(admin.tables.app_store_subscriptions[0].projected).toBe(true);
    expect(await playPlan(admin, COACH_USER, "coach", NOW)).toBeNull();
  });
  it("a Play purchase for someone with a live web plan is refunded", async () => {
    const admin = seed({
      entitlement: "paid",
      subscription_tier: "coach",
      subscription_status: "active",
      subscription_environment: "live",
      stripe_subscription_id: "sub_1",
      current_period_end: iso(10 * DAY),
    });
    const api = fakePlayApi({ t1: googleSub() });
    expect((await report(admin, COACH_USER, ["t1"], deps(api))).results[0].outcome).toBe(
      "refunded",
    );
    expect(coach(admin).subscription_tier).toBe("coach");
    expect(api.revoked).toEqual(["t1"]);
  });
  it("a second Play plan of the same kind off the chain is a duplicate; account hold with renewal on counts", async () => {
    const admin = seed();
    const api = fakePlayApi({ t1: googleSub({ productId: PLAY_COACH }) });
    await report(admin, COACH_USER, ["t1"], deps(api));
    api.subs.set("t2", googleSub());
    expect((await report(admin, COACH_USER, ["t2"], deps(api))).results[0].outcome).toBe(
      "refunded",
    );
    expect(row(admin, "t2").refusal_reason).toBe("duplicate_play");
    // On hold, still renewing: Google is still trying to take the money.
    const held = seed();
    const api2 = fakePlayApi({
      h1: googleSub({
        productId: PLAY_COACH,
        subscriptionState: "SUBSCRIPTION_STATE_ON_HOLD",
        expiryTime: iso(-DAY),
      }),
    });
    await report(held, COACH_USER, ["h1"], deps(api2));
    expect(await chargingPlayPlan(held, COACH_USER, "coach", NOW)).toMatchObject({
      status: "on_hold",
      autoRenew: true,
    });
    api2.subs.set("h2", googleSub());
    expect((await report(held, COACH_USER, ["h2"], deps(api2))).results[0].outcome).toBe(
      "refunded",
    );
    // On hold with renewal off is not charging: a fresh purchase is welcome.
    const off = seed();
    const api3 = fakePlayApi({
      h1: googleSub({
        productId: PLAY_COACH,
        subscriptionState: "SUBSCRIPTION_STATE_ON_HOLD",
        expiryTime: iso(-DAY),
        autoRenewEnabled: false,
      }),
    });
    await report(off, COACH_USER, ["h1"], deps(api3));
    expect(await chargingPlayPlan(off, COACH_USER, "coach", NOW)).toBeNull();
    api3.subs.set("h2", googleSub());
    expect((await report(off, COACH_USER, ["h2"], deps(api3))).results[0].outcome).toBe("active");
  });
  it("a refusal whose revoke fails is stored, never acknowledged, and retried by the job", async () => {
    const admin = seed();
    await recordTransactions(
      admin,
      COACH_USER,
      { signedTransactions: [await sign(tx())] },
      appleDeps(),
    );
    const api = fakePlayApi({ t1: googleSub() });
    api.failing.add("revoke");
    expect((await report(admin, COACH_USER, ["t1"], deps(api))).results[0].outcome).toBe(
      "refunded",
    );
    expect(row(admin, "t1")).toMatchObject({ refund_revoked_at: null, acknowledged: false });
    expect(typeof row(admin, "t1").refused_at).toBe("string");
    // Reported again: still refused, still not acknowledged.
    expect((await report(admin, COACH_USER, ["t1"], deps(api))).results[0].outcome).toBe(
      "refunded",
    );
    expect(api.acknowledged).toEqual([]);
    api.failing.delete("revoke");
    const swept = await sweepPlayPlans(admin, deps(api));
    expect(swept.revoked).toBe(1);
    expect(typeof row(admin, "t1").refund_revoked_at).toBe("string");
    expect(api.acknowledged).toEqual([]);
  });
});

describe("rule 8: who wins across web, Apple and Google Play", () => {
  it("the higher real tier wins; a Play test plan ranks below an Apple Production plan", async () => {
    const admin = seed({ is_test: true });
    const api = fakePlayApi({ t1: googleSub({ productId: PLAY_PRO, testPurchase: {} }) });
    await report(admin, COACH_USER, ["t1"], deps(api));
    expect(coach(admin).subscription_tier).toBe("coach_pro");
    // A real Apple Coach plan arrives: real beats test, even at a lower tier.
    await recordTransactions(
      admin,
      COACH_USER,
      { signedTransactions: [await sign(tx({ productId: "training.gradus.app.coach.monthly" }))] },
      appleDeps(),
    );
    expect(coach(admin).subscription_tier).toBe("coach");
    expect(admin.tables.app_store_subscriptions[0].projected).toBe(true);
    expect(row(admin, "t1").projected).toBe(false);
  });
  it("on a tie of tier the plan holding the columns stays, so the profile never flip-flops", async () => {
    // An Apple Production Coach Pro plan already in force; a Play Coach Pro plan is refused as a
    // duplicate by rule 4, so a tie can only arise from a Play plan recorded first.
    const admin = seed();
    const api = fakePlayApi({ t1: googleSub() });
    await report(admin, COACH_USER, ["t1"], deps(api));
    // Apple lands by notification (bought outside the app): both are live and real (N110: no revoke).
    await recordTransactions(
      admin,
      COACH_USER,
      { signedTransactions: [await sign(tx({ purchaseDate: NOW.getTime() - 2 * DAY }))] },
      appleDeps(),
    );
    expect(row(admin, "t1").projected).toBe(true);
    expect(admin.tables.app_store_subscriptions[0].projected).toBe(false);
    expect(coach(admin).subscription_tier).toBe("coach_pro");
  });
  it("a Play plan ending returns a founding coach to free access and a web plan it parked comes back", async () => {
    const admin = seed({ founding_coach: true, entitlement: "promo_free" });
    const api = fakePlayApi({ t1: googleSub() });
    await report(admin, COACH_USER, ["t1"], deps(api));
    expect(coach(admin)).toMatchObject({ entitlement: "paid", subscription_tier: "coach_pro" });
    api.subs.set(
      "t1",
      googleSub({ subscriptionState: "SUBSCRIPTION_STATE_EXPIRED", expiryTime: iso(30 * DAY) }),
    );
    await report(admin, COACH_USER, ["t1"], deps(api, { now: at(31 * DAY) }));
    expect(coach(admin)).toMatchObject({
      entitlement: "promo_free",
      subscription_tier: null,
      subscription_status: "canceled",
    });
    const dto = await playPlan(admin, COACH_USER, "coach", at(31 * DAY));
    expect(dto).toMatchObject({ status: "expired", inForce: false, accessEndsAt: iso(30 * DAY) });
  });
  it("a club seat is never replaced by a Play plan", async () => {
    const admin = seed({ entitlement: "club_covered", organization_id: "org-1" });
    await report(admin, COACH_USER, ["t1"], deps(fakePlayApi({ t1: googleSub() })));
    expect(coach(admin).entitlement).toBe("club_covered");
    expect(coach(admin).subscription_tier).toBe("coach_pro");
  });
});

/* ------------------------------------------------------------- RTDN */

const OIDC_ENV = {
  PLAY_RTDN_AUDIENCE: "https://gradus.training/api/public/webhooks/google-play",
  PLAY_RTDN_PUSH_SA_EMAIL: "rtdn-push@gradus.iam.gserviceaccount.com",
};
const OIDC_KEY = await generateKeyPair("RS256");
const OIDC_KEYS = createLocalJWKSet({
  keys: [{ ...(await exportJWK(OIDC_KEY.publicKey)), kid: "k1", alg: "RS256" }],
});

async function oidcToken(over: Record<string, unknown>, key = OIDC_KEY.privateKey) {
  const {
    iss = "https://accounts.google.com",
    aud = OIDC_ENV.PLAY_RTDN_AUDIENCE,
    email = OIDC_ENV.PLAY_RTDN_PUSH_SA_EMAIL,
    email_verified = true,
    exp,
  } = over as any;
  const jwt = new SignJWT({ email, email_verified })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(iss)
    .setAudience(aud)
    .setIssuedAt(Math.floor(NOW.getTime() / 1000));
  jwt.setExpirationTime(exp ?? Math.floor(NOW.getTime() / 1000) + 3600);
  return jwt.sign(key);
}
const rtdnDeps = (api: any, over: Record<string, unknown> = {}) =>
  deps(api, { oidcKeys: OIDC_KEYS, env: OIDC_ENV, ...over });
const post = (token: string, body: string) =>
  new Request("https://gradus.training/api/public/webhooks/google-play", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body,
  });

describe("real-time developer notifications", () => {
  it("refuses a bad OIDC token: wrong audience, wrong email, unverified, expired, bad signature, none", async () => {
    const admin = seed();
    const api = fakePlayApi({ t1: googleSub() });
    const body = pushBody(subscriptionNotification("t1", 4));
    const cases = [
      await oidcToken({ aud: "https://evil" }),
      await oidcToken({ email: "someone@else.iam.gserviceaccount.com" }),
      await oidcToken({ email_verified: false }),
      await oidcToken({ exp: Math.floor(NOW.getTime() / 1000) - 10 }),
      await oidcToken({}, (await generateKeyPair("RS256")).privateKey),
      "",
    ];
    for (const token of cases) {
      const res = await handlePlayNotification(admin, post(token, body), rtdnDeps(api));
      expect(res.status).toBe(401);
    }
    expect(subs(admin)).toEqual([]);
    // Not configured: everything is refused.
    const res = await handlePlayNotification(
      admin,
      post(await oidcToken({}), body),
      rtdnDeps(api, { env: {} }),
    );
    expect(res.status).toBe(401);
  });
  it("a test notification answers 200 and is logged; a foreign package is ignored", async () => {
    const admin = seed();
    const api = fakePlayApi();
    const test = await handlePlayNotification(
      admin,
      post(
        await oidcToken({}),
        pushBody({
          version: "1.0",
          packageName: "training.gradus.app",
          eventTimeMillis: "1",
          testNotification: { version: "1.0" },
        }),
      ),
      rtdnDeps(api),
    );
    expect(test.status).toBe(200);
    expect(await test.json()).toEqual({ ok: true, test: true });
    expect(admin.tables.billing_events[0].event_type).toBe("google_play.test");
    const foreign = await handlePlayNotification(
      admin,
      post(
        await oidcToken({}),
        pushBody(subscriptionNotification("t1", 4, { packageName: "com.other" })),
      ),
      rtdnDeps(api),
    );
    expect(await foreign.json()).toEqual({ ok: true, ignored: "package" });
    expect(api.calls).toEqual([]);
  });
  it("a purchase made in the Play Store with the app closed unlocks by notification alone", async () => {
    const admin = seed();
    const api = fakePlayApi({ t1: googleSub() });
    const res = await handlePlayNotification(
      admin,
      post(await oidcToken({}), pushBody(subscriptionNotification("t1", 4), "m1")),
      rtdnDeps(api),
    );
    expect(res.status).toBe(200);
    expect(coach(admin).entitlement).toBe("paid");
    expect(api.acknowledged).toEqual(["t1"]);
    expect(admin.tables.billing_events[0]).toMatchObject({
      stripe_event_id: "google_play_m1",
      event_type: "google_play.subscription.purchased",
      user_id: COACH_USER,
    });
    // Delivered twice: harmless.
    await handlePlayNotification(
      admin,
      post(await oidcToken({}), pushBody(subscriptionNotification("t1", 4), "m1")),
      rtdnDeps(api),
    );
    expect(admin.tables.billing_events).toHaveLength(1);
  });
  it("a chargeback review is logged to Admin → Billing and not answered (N106)", async () => {
    const admin = seed();
    const res = await handlePlayNotification(
      admin,
      post(
        await oidcToken({}),
        pushBody({
          version: "1.0",
          packageName: "training.gradus.app",
          eventTimeMillis: "1",
          pendingRefundReviewNotification: {
            version: "1.0",
            pendingRefundToken: "x",
            orderId: "GPA.1",
            refundReason: 7,
          },
        }),
      ),
      rtdnDeps(fakePlayApi()),
    );
    expect(await res.json()).toEqual({ ok: true, logged: "pending_refund_review" });
    expect(admin.tables.billing_events[0].event_type).toBe("google_play.pending_refund_review");
  });
  it("a Google outage answers 500 so Pub/Sub retries", async () => {
    const api = fakePlayApi({ t1: googleSub() });
    api.failing.add("get");
    await expect(
      handlePlayNotification(
        seed(),
        post(await oidcToken({}), pushBody(subscriptionNotification("t1", 2))),
        rtdnDeps(api),
      ),
    ).rejects.toThrow("google down");
  });
});

describe("the reconcile job", () => {
  it("ends a lapsed plan with no news once Google has answered, and keeps it on for a while when Google is down", async () => {
    const admin = seed();
    const api = fakePlayApi({ t1: googleSub() });
    await report(admin, COACH_USER, ["t1"], deps(api));
    api.failing.add("get");
    // Two hours past the end with Google unreachable: still on.
    await sweepPlayPlans(admin, deps(api, { now: at(29 * DAY + 2 * 3_600_000) }));
    expect(coach(admin).entitlement).toBe("paid");
    // Seven hours past: ended anyway.
    const late = await sweepPlayPlans(admin, deps(api, { now: at(29 * DAY + 7 * 3_600_000) }));
    expect(late.failed).toBe(0);
    expect(coach(admin)).toMatchObject({ entitlement: "pending", subscription_status: "canceled" });
    // Google back and the plan renewed: restored.
    api.failing.delete("get");
    api.subs.set("t1", googleSub({ expiryTime: iso(59 * DAY) }));
    await sweepPlayPlans(admin, deps(api, { now: at(29 * DAY + 8 * 3_600_000) }));
    expect(coach(admin)).toMatchObject({ entitlement: "paid", subscription_status: "active" });
  });
  it("the Voided Purchases backstop revokes a plan Google voided without telling us", async () => {
    const admin = seed();
    const api = fakePlayApi({ t1: googleSub() });
    await report(admin, COACH_USER, ["t1"], deps(api));
    api.subs.set(
      "t1",
      googleSub({ subscriptionState: "SUBSCRIPTION_STATE_EXPIRED", expiryTime: iso(0) }),
    );
    api.voided.push({
      purchaseToken: "t1",
      orderId: "GPA.0000-0000-0000-00001",
      voidedTimeMillis: NOW.getTime() + 5000,
      purchaseTimeMillis: null,
      voidedSource: 1,
      voidedReason: 1,
    });
    const swept = await sweepPlayPlans(admin, deps(api, { now: at(10_000) }));
    expect(swept.voided).toBe(1);
    expect(row(admin, "t1").revoked_at).toBe(new Date(NOW.getTime() + 5000).toISOString());
    expect(coach(admin)).toMatchObject({ entitlement: "pending", subscription_status: "canceled" });
  });
  it("does nothing before the migration", async () => {
    const admin = fakeAdmin({ coach_profiles: [coachRow()] }, { missing: ["play_subscriptions"] });
    expect(await sweepPlayPlans(admin, deps(fakePlayApi()))).toMatchObject({
      scanned: 0,
      failed: 0,
    });
  });
});

describe("what the app shows", () => {
  it("the Play plan DTO: live, parked web plan, and the ended states", async () => {
    const admin = seed({
      entitlement: "paid",
      subscription_tier: "coach",
      subscription_status: "active",
      subscription_environment: "sandbox",
      stripe_subscription_id: "sub_test",
      current_period_end: iso(10 * DAY),
    });
    const api = fakePlayApi({
      t1: googleSub({ offerId: "founding-pro-trial", expiryTime: iso(89 * DAY) }),
    });
    // A sandbox web plan loses to a real Play plan (rule 8) and is parked beside it.
    await report(admin, COACH_USER, ["t1"], deps(api));
    expect(await playPlan(admin, COACH_USER, "coach", NOW)).toEqual({
      productId: PLAY_PRO,
      basePlanId: "monthly",
      status: "trialing",
      accessEndsAt: iso(89 * DAY),
      autoRenew: true,
      nextProductId: null,
      test: false,
      inForce: true,
      webPlanParked: true,
    });
    expect(await playPlan(admin, COACH_USER, "team", NOW)).toBeNull();
    expect(PRO).toBeTruthy();
  });
});
