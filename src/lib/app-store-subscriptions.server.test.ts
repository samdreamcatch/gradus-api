import { describe, expect, it } from "bun:test";
import { ApiError } from "./api/errors";
import { handleAppStoreNotification } from "./app-store-notifications.server";
import {
  appStorePlan,
  projectUser,
  recordTransactions,
  fallbackEntitlement,
  webPlanWins,
} from "./app-store-subscriptions.server";
import { exportPKCS8, generateKeyPair } from "jose";
import { sweepPlans } from "./app-store-sync.server";
import { appStoreStatus, pickLive, type AppStoreRow } from "./app-store-state";
import { teamPlanActiveFrom } from "./team.server";
import {
  ATHLETE_USER,
  COACH,
  COACH_USER,
  DAY,
  NOW,
  OTHER_COACH_USER,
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

const at = (offset: number) => new Date(NOW.getTime() + offset);
const coach = (admin: any) => admin.tables.coach_profiles[0];
const subs = (admin: any) => admin.tables.app_store_subscriptions ?? [];
const report = async (admin: any, user: string, payloads: any[], d = deps()) =>
  recordTransactions(admin, user, { signedTransactions: await Promise.all(payloads.map(sign)) }, d);
const notify = async (admin: any, type: string, t: any, r: any = null, d = deps()) =>
  handleAppStoreNotification(admin, await notification(type, t, r), d);

const seed = (over: any = {}) =>
  fakeAdmin({ coach_profiles: [coachRow(over)], parent_profiles: [] });

describe("buying", () => {
  it("puts Coach Pro on the coach and pushes a silent refresh", async () => {
    const admin = seed();
    const d = deps();
    const res = await report(admin, COACH_USER, [tx()], d);
    expect(res.results).toEqual([{ transactionId: "1000", productId: PRO, outcome: "active" }]);
    expect(coach(admin)).toMatchObject({
      entitlement: "paid",
      subscription_tier: "coach_pro",
      subscription_status: "active",
    });
    expect(subs(admin)[0]).toMatchObject({ user_id: COACH_USER, projected: true });
    expect(d.pushed).toEqual([[COACH_USER]]);
  });
  it("is idempotent: the same transaction again changes nothing and pushes nothing", async () => {
    const admin = seed();
    await report(admin, COACH_USER, [tx()]);
    const d = deps();
    const before = admin.writes.length;
    await report(admin, COACH_USER, [tx()], d);
    expect(d.pushed).toEqual([]);
    expect(admin.writes.slice(before).map((w: any) => w.table)).not.toContain("coach_profiles");
  });
  it("refuses an athlete session before reading anything from the transaction", async () => {
    const admin = seed();
    const err = await report(admin, ATHLETE_USER, [tx()]).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe("wrong_role");
    expect(subs(admin)).toEqual([]);
  });
  it("judges each item on its own: forged, foreign bundle, Xcode, wrong role, real", async () => {
    const admin = seed();
    const good = await sign(tx());
    const forged = good.slice(0, -6) + "AAAAAA";
    const res = await recordTransactions(
      admin,
      COACH_USER,
      {
        signedTransactions: [
          forged,
          await sign(tx({ bundleId: "com.evil" })),
          await sign(tx({ environment: "Xcode" })),
          await sign(tx({ productId: TEAM })),
          good,
        ],
      },
      deps(),
    );
    expect(res.results.map((r) => r.outcome)).toEqual([
      "invalid",
      "ignored",
      "ignored",
      "wrong_role",
      "active",
    ]);
    expect(subs(admin)).toHaveLength(1);
  });
  it("refuses a product id that is an Object.prototype key or unknown", async () => {
    const admin = seed();
    const res = await report(admin, COACH_USER, [
      tx({ productId: "constructor" }),
      tx({ productId: "x" }),
    ]);
    expect(res.results.map((r) => r.outcome)).toEqual(["ignored", "ignored"]);
  });
  it("answers 503 unavailable before the migration", async () => {
    const admin = fakeAdmin(
      { coach_profiles: [coachRow()], parent_profiles: [] },
      { missing: ["app_store_subscriptions"] },
    );
    const err = await report(admin, COACH_USER, [tx()]).catch((e) => e);
    expect([err.status, err.code]).toEqual([503, "unavailable"]);
    expect(await appStorePlan(admin, COACH_USER, "coach", NOW)).toBeNull();
  });
  it("buys Team for a parent", async () => {
    const admin = fakeAdmin({ coach_profiles: [], parent_profiles: [parentRow()] });
    await report(admin, PARENT_USER, [tx({ productId: TEAM, appAccountToken: PARENT_USER })]);
    expect(teamPlanActiveFrom(admin.tables.parent_profiles[0], NOW.getTime())).toBe(true);
  });
  it("refuses Sandbox when it is switched off, accepts it otherwise", async () => {
    const a = seed();
    const off = await report(
      a,
      COACH_USER,
      [tx({ environment: "Sandbox" })],
      deps({ env: { APPLE_IAP_ACCEPT_SANDBOX: "false" } }),
    );
    expect(off.results[0].outcome).toBe("ignored");
    const b = seed({ is_test: true });
    expect((await report(b, COACH_USER, [tx({ environment: "Sandbox" })])).results[0].outcome).toBe(
      "active",
    );
  });

  it("a Sandbox plan unlocks only a test account by default; `true` lets every account count it", async () => {
    const real = seed();
    const res = await report(real, COACH_USER, [tx({ environment: "Sandbox" })]);
    expect(res.results[0].outcome).toBe("ignored");
    expect(coach(real).entitlement).not.toBe("paid");
    expect(subs(real)).toHaveLength(0);

    // Arriving by notification instead: recorded, but no access for a real account.
    const byNote = seed();
    await notify(
      byNote,
      "SUBSCRIBED",
      tx({ environment: "Sandbox" }),
      renewal({ environment: "Sandbox" }),
    );
    expect(subs(byNote)).toHaveLength(1);
    expect(coach(byNote).entitlement).not.toBe("paid");

    const testAccount = seed({ is_test: true });
    await report(testAccount, COACH_USER, [tx({ environment: "Sandbox" })]);
    expect(coach(testAccount)).toMatchObject({
      entitlement: "paid",
      subscription_tier: "coach_pro",
    });

    const everyone = seed();
    await report(
      everyone,
      COACH_USER,
      [tx({ environment: "Sandbox" })],
      deps({ env: { APPLE_IAP_ACCEPT_SANDBOX: "true" } }),
    );
    expect(coach(everyone).entitlement).toBe("paid");
  });
});

describe("whose subscription it is (§6.8 B 5)", () => {
  const two = () =>
    fakeAdmin({
      coach_profiles: [coachRow(), coachRow({ id: "coach-2", user_id: OTHER_COACH_USER })],
      parent_profiles: [],
    });
  it("a restore from another account is refused and nothing moves", async () => {
    const admin = two();
    await report(admin, COACH_USER, [tx()]);
    const res = await report(admin, OTHER_COACH_USER, [tx()]);
    expect(res.results[0].outcome).toBe("other_account");
    expect(admin.tables.coach_profiles[1].entitlement).toBe("pending");
    expect(subs(admin)[0].user_id).toBe(COACH_USER);
  });
  it("a first report by someone else binds to the account the token names", async () => {
    const admin = two();
    const res = await report(admin, OTHER_COACH_USER, [tx()]);
    expect(res.results[0].outcome).toBe("other_account");
    expect(coach(admin).entitlement).toBe("paid");
  });
  it("a purchase on the other account follows the buyer, and the first loses it", async () => {
    const admin = two();
    await report(admin, COACH_USER, [tx({ productId: COACH })]);
    const bought = tx({
      transactionId: "1001",
      appAccountToken: OTHER_COACH_USER,
      purchaseDate: NOW.getTime(),
    });
    expect((await report(admin, OTHER_COACH_USER, [bought])).results[0].outcome).toBe("active");
    expect(admin.tables.coach_profiles[0]).toMatchObject({
      entitlement: "pending",
      subscription_tier: null,
    });
    expect(admin.tables.coach_profiles[1].subscription_tier).toBe("coach_pro");
    // Restoring the older purchase does not take it back.
    expect((await report(admin, COACH_USER, [tx({ productId: COACH })])).results[0].outcome).toBe(
      "other_account",
    );
  });
  it("a failed release keeps the row with the first account, and the retry finishes", async () => {
    const admin = two();
    await report(admin, COACH_USER, [tx()]);
    const real = admin.rpc;
    admin.rpc = async (n: string, p: any) =>
      p.p_user_id === COACH_USER ? { data: null, error: { message: "boom" } } : real(n, p);
    const bought = tx({
      transactionId: "1001",
      appAccountToken: OTHER_COACH_USER,
      purchaseDate: NOW.getTime(),
    });
    await report(admin, OTHER_COACH_USER, [bought]).catch(() => {});
    expect(subs(admin)[0].user_id).toBe(COACH_USER);
    admin.rpc = real;
    await report(admin, OTHER_COACH_USER, [bought]);
    expect(admin.tables.coach_profiles[0].entitlement).toBe("pending");
    expect(admin.tables.coach_profiles[1].entitlement).toBe("paid");
  });
  it("once ended, a new purchase on the other account moves it and clears the first", async () => {
    const admin = two();
    await report(admin, COACH_USER, [tx()]);
    const d = deps({ now: at(60 * DAY) });
    const res = await report(
      admin,
      OTHER_COACH_USER,
      [
        tx({
          transactionId: "2000",
          appAccountToken: OTHER_COACH_USER,
          purchaseDate: at(60 * DAY).getTime() - 1000,
          expiresDate: at(90 * DAY).getTime(),
          signedDate: at(60 * DAY).getTime() - 500,
        }),
      ],
      d,
    );
    expect(res.results[0].outcome).toBe("active");
    expect(admin.tables.coach_profiles[0]).toMatchObject({
      entitlement: "pending",
      subscription_tier: null,
    });
    expect(admin.tables.coach_profiles[1]).toMatchObject({
      entitlement: "paid",
      subscription_tier: "coach_pro",
    });
  });
  it("no token (offer code): binds to whoever reports it first, then stays", async () => {
    const admin = two();
    const t = tx({ appAccountToken: undefined });
    await notify(admin, "SUBSCRIBED", t);
    expect(subs(admin)[0].user_id).toBeNull();
    expect((await report(admin, COACH_USER, [t])).results[0].outcome).toBe("active");
    expect((await report(admin, OTHER_COACH_USER, [t])).results[0].outcome).toBe("other_account");
  });
  it("a purchase on another account goes through when the first account's columns were overwritten", async () => {
    const admin = two();
    await report(admin, COACH_USER, [tx()]);
    Object.assign(admin.tables.coach_profiles[0], {
      subscription_status: "canceled",
      entitlement: "pending",
    });
    const bought = tx({
      transactionId: "1001",
      appAccountToken: OTHER_COACH_USER,
      purchaseDate: NOW.getTime(),
    });
    expect((await report(admin, OTHER_COACH_USER, [bought])).results[0].outcome).toBe("active");
    expect(admin.tables.coach_profiles[1].subscription_tier).toBe("coach_pro");
  });
  it("a deleted account's plan can be claimed, and never overwrites the claimer's web plan", async () => {
    const admin = fakeAdmin({
      coach_profiles: [
        coachRow(),
        coachRow({
          id: "coach-2",
          user_id: OTHER_COACH_USER,
          entitlement: "paid",
          subscription_tier: "coach_pro",
          subscription_status: "active",
          subscription_environment: "live",
          stripe_subscription_id: "sub_2",
        }),
      ],
      parent_profiles: [],
    });
    await report(admin, COACH_USER, [tx({ productId: COACH })]);
    // deleteAuthUser unbinds the row.
    admin.tables.coach_profiles = admin.tables.coach_profiles.slice(1);
    subs(admin)[0].user_id = null;
    const res = await report(admin, OTHER_COACH_USER, [tx({ productId: COACH })]);
    expect(res.results[0].outcome).toBe("active");
    expect(coach(admin).subscription_tier).toBe("coach_pro");
    expect(subs(admin)[0].projected).toBe(false);
  });
  it("an account deleted outside the app leaves its id on the row; the plan can still be claimed", async () => {
    const admin = fakeAdmin({
      coach_profiles: [coachRow(), coachRow({ id: "coach-2", user_id: OTHER_COACH_USER })],
      parent_profiles: [],
    });
    await report(admin, COACH_USER, [tx({ productId: COACH })]);
    // Removed from the backend's users page: the profile cascades, the row keeps its id.
    admin.tables.coach_profiles = admin.tables.coach_profiles.slice(1);
    expect(subs(admin)[0].user_id).toBe(COACH_USER);
    const res = await report(admin, OTHER_COACH_USER, [tx({ productId: COACH })]);
    expect(res.results[0].outcome).toBe("active");
    expect(subs(admin)[0].user_id).toBe(OTHER_COACH_USER);
    expect(coach(admin).entitlement).toBe("paid");
  });

  it("a parent deleted outside the app keeps their profile row, yet the plan can be claimed", async () => {
    const OTHER_PARENT_USER = "00000000-0000-4000-8000-0000000000a2";
    const admin = fakeAdmin({
      coach_profiles: [],
      parent_profiles: [parentRow(), parentRow({ id: "parent-2", user_id: OTHER_PARENT_USER })],
    });
    const gone = new Set<string>();
    admin.auth = {
      admin: {
        getUserById: async (id: string) =>
          gone.has(id)
            ? {
                data: { user: null },
                error: { status: 404, code: "user_not_found", message: "User not found" },
              }
            : { data: { user: { id } }, error: null },
      },
    };
    const team = tx({ productId: TEAM, appAccountToken: PARENT_USER });
    await report(admin, PARENT_USER, [team]);
    // parent_profiles.user_id has no key to the auth user: the row stays.
    gone.add(PARENT_USER);
    const res = await report(admin, OTHER_PARENT_USER, [team]);
    expect(res.results[0].outcome).toBe("active");
    expect(subs(admin)[0].user_id).toBe(OTHER_PARENT_USER);
  });

  it("a live owner with a profile keeps the plan when the auth check says so", async () => {
    const OTHER_PARENT_USER = "00000000-0000-4000-8000-0000000000a3";
    const admin = fakeAdmin({
      coach_profiles: [],
      parent_profiles: [parentRow(), parentRow({ id: "parent-2", user_id: OTHER_PARENT_USER })],
    });
    admin.auth = {
      admin: { getUserById: async (id: string) => ({ data: { user: { id } }, error: null }) },
    };
    const team = tx({ productId: TEAM, appAccountToken: PARENT_USER });
    await report(admin, PARENT_USER, [team]);
    expect((await report(admin, OTHER_PARENT_USER, [team])).results[0].outcome).toBe(
      "other_account",
    );
    expect(subs(admin)[0].user_id).toBe(PARENT_USER);
  });

  it("a notification alone binds by token (Ask to Buy approved with the app closed)", async () => {
    const admin = seed();
    const res = await notify(admin, "SUBSCRIBED", tx(), renewal());
    expect(res.status).toBe(200);
    expect(coach(admin).entitlement).toBe("paid");
  });
});

describe("Apple states (§6.8 B 7)", () => {
  const bought = async (over: any = {}) => {
    const admin = seed(over);
    await report(admin, COACH_USER, [tx()]);
    return admin;
  };
  const late = (offset: number) => deps({ now: at(offset) });
  it("cancelled but not ended keeps access", async () => {
    const admin = await bought();
    await notify(
      admin,
      "DID_CHANGE_RENEWAL_STATUS",
      tx(),
      renewal({ autoRenewStatus: 0, signedDate: NOW.getTime() }),
    );
    expect(coach(admin)).toMatchObject({
      subscription_status: "active",
      subscription_tier: "coach_pro",
    });
    expect((await appStorePlan(admin, COACH_USER, "coach", NOW))?.autoRenew).toBe(false);
  });
  it("grace: past_due with the grace end, tier kept", async () => {
    const admin = await bought();
    const t = at(29 * DAY + 3_600_000);
    const graceEnd = t.getTime() + 15 * DAY;
    await notify(
      admin,
      "DID_FAIL_TO_RENEW",
      tx(),
      renewal({
        isInBillingRetryPeriod: true,
        gracePeriodExpiresDate: graceEnd,
        signedDate: t.getTime(),
      }),
      deps({ now: t }),
    );
    expect(coach(admin)).toMatchObject({
      entitlement: "paid",
      subscription_status: "past_due",
      subscription_tier: "coach_pro",
      current_period_end: new Date(graceEnd).toISOString(),
    });
  });
  it("billing retry after grace: no access, and a recovery restores it", async () => {
    const admin = await bought();
    const t = at(50 * DAY);
    await notify(
      admin,
      "GRACE_PERIOD_EXPIRED",
      tx(),
      renewal({
        isInBillingRetryPeriod: true,
        gracePeriodExpiresDate: at(45 * DAY).getTime(),
        signedDate: t.getTime(),
      }),
      deps({ now: t }),
    );
    expect(coach(admin)).toMatchObject({
      entitlement: "pending",
      subscription_status: "unpaid",
      subscription_tier: null,
    });
    const r = at(51 * DAY);
    await notify(
      admin,
      "DID_RENEW",
      tx({
        transactionId: "1002",
        purchaseDate: r.getTime() - 1000,
        expiresDate: r.getTime() + 30 * DAY,
        signedDate: r.getTime(),
      }),
      renewal({ signedDate: r.getTime() }),
      deps({ now: r }),
    );
    expect(coach(admin)).toMatchObject({
      entitlement: "paid",
      subscription_status: "active",
      subscription_tier: "coach_pro",
    });
  });
  it("expired clears the tier, so the Pro roster cap goes", async () => {
    const admin = await bought();
    const t = at(30 * DAY);
    await notify(
      admin,
      "EXPIRED",
      tx(),
      renewal({ autoRenewStatus: 0, signedDate: t.getTime() }),
      deps({ now: t }),
    );
    expect(coach(admin)).toMatchObject({
      entitlement: "pending",
      subscription_status: "canceled",
      subscription_tier: null,
    });
  });
  it("a refund of the current period ends access at the revocation date; a reversal restores it", async () => {
    const admin = await bought();
    const t = at(DAY);
    await notify(
      admin,
      "REFUND",
      tx({ revocationDate: t.getTime(), signedDate: t.getTime() }),
      null,
      deps({ now: t }),
    );
    expect(coach(admin)).toMatchObject({
      entitlement: "pending",
      subscription_tier: null,
      current_period_end: t.toISOString(),
    });
    await notify(
      admin,
      "REFUND_REVERSED",
      tx({ signedDate: t.getTime() + 1000 }),
      null,
      deps({ now: at(DAY + 2000) }),
    );
    expect(coach(admin)).toMatchObject({ entitlement: "paid", subscription_tier: "coach_pro" });
  });
  it("a refund of an earlier period changes nothing", async () => {
    const admin = await bought();
    await report(admin, COACH_USER, [
      tx({
        transactionId: "1001",
        purchaseDate: NOW.getTime(),
        expiresDate: at(30 * DAY).getTime(),
      }),
    ]);
    await notify(
      admin,
      "REFUND",
      tx({ revocationDate: NOW.getTime(), signedDate: at(1000).getTime() }),
      null,
      deps({ now: at(2000) }),
    );
    expect(coach(admin)).toMatchObject({ entitlement: "paid", subscription_tier: "coach_pro" });
    expect(subs(admin)[0].revoked_at).toBeNull();
  });
  it("an upgraded-away transaction never replaces the upgrade, in either order", async () => {
    for (const order of [0, 1]) {
      const admin = seed();
      const oldTx = tx({
        productId: COACH,
        isUpgraded: true,
        revocationDate: NOW.getTime(),
        signedDate: at(5000).getTime(),
      });
      const newTx = tx({ transactionId: "1001", purchaseDate: NOW.getTime() });
      for (const t of order ? [oldTx, newTx] : [newTx, oldTx])
        await report(admin, COACH_USER, [t], deps({ now: at(6000) }));
      expect(coach(admin).subscription_tier).toBe("coach_pro");
    }
  });
  it("older notifications arriving late change nothing", async () => {
    const admin = await bought();
    await notify(
      admin,
      "DID_CHANGE_RENEWAL_STATUS",
      tx(),
      renewal({ autoRenewStatus: 0, signedDate: NOW.getTime() }),
    );
    await notify(
      admin,
      "DID_CHANGE_RENEWAL_STATUS",
      tx(),
      renewal({ autoRenewStatus: 1, signedDate: NOW.getTime() - 120_000 }),
    );
    expect(subs(admin)[0].auto_renew).toBe(false);
  });
  it("a downgrade shows the next product and keeps Pro", async () => {
    const admin = await bought();
    await notify(
      admin,
      "DID_CHANGE_RENEWAL_PREF",
      tx(),
      renewal({ autoRenewProductId: COACH, signedDate: NOW.getTime() }),
    );
    expect(coach(admin).subscription_tier).toBe("coach_pro");
    expect((await appStorePlan(admin, COACH_USER, "coach", NOW))?.nextProductId).toBe(COACH);
  });
  it("renewal info alone for a subscription never seen is not recorded", async () => {
    const admin = seed();
    expect(
      await (await notify(admin, "DID_CHANGE_RENEWAL_STATUS", null, renewal())).json(),
    ).toMatchObject({ ignored: true });
  });
  it("renewal info for a different subscription is not applied", async () => {
    const admin = await bought();
    await notify(
      admin,
      "DID_CHANGE_RENEWAL_STATUS",
      tx(),
      renewal({ originalTransactionId: "9999", autoRenewStatus: 0, signedDate: NOW.getTime() }),
    );
    expect(subs(admin)[0].auto_renew).toBeNull();
  });
  it("forged inner data answers 401 and records nothing", async () => {
    const admin = seed();
    const good = await sign(tx());
    const signedPayload = await sign({
      notificationType: "SUBSCRIBED",
      notificationUUID: "u1",
      signedDate: NOW.getTime(),
      data: {
        bundleId: "training.gradus.app",
        environment: "Production",
        signedTransactionInfo: good.slice(0, -6) + "AAAAAA",
      },
    });
    const res = await handleAppStoreNotification(
      admin,
      new Request("https://x", { method: "POST", body: JSON.stringify({ signedPayload }) }),
      deps(),
    );
    expect(res.status).toBe(401);
    expect(subs(admin)).toEqual([]);
  });
  it("TEST answers 200", async () => {
    const admin = seed();
    expect((await notify(admin, "TEST", null)).status).toBe(200);
  });
  it("keeps one audit row per notification and records money only when it moved", async () => {
    const admin = await bought();
    await notify(
      admin,
      "DID_RENEW",
      tx({ transactionId: "1003", purchaseDate: NOW.getTime() }),
      renewal(),
    );
    await notify(admin, "DID_CHANGE_RENEWAL_STATUS", tx(), renewal({ signedDate: NOW.getTime() }));
    expect(admin.tables.billing_events.map((e: any) => e.amount_cents)).toEqual([7000, null]);
  });
  void late;
});

describe("who wins (§6.8 B 4, 8)", () => {
  it("a club seat is never undone by a renewal, and the plan is still recorded", async () => {
    const admin = seed({ entitlement: "club_covered", organization_id: "org-1" });
    await notify(admin, "DID_RENEW", tx(), renewal());
    expect(coach(admin)).toMatchObject({
      entitlement: "club_covered",
      subscription_tier: "coach_pro",
    });
  });
  it("an ended plan returns a founding coach to the free plan", async () => {
    const admin = seed({ entitlement: "promo_free", founding_coach: true });
    await report(admin, COACH_USER, [tx()]);
    expect(coach(admin).entitlement).toBe("paid");
    const t = at(40 * DAY);
    await notify(
      admin,
      "EXPIRED",
      tx(),
      renewal({ autoRenewStatus: 0, signedDate: t.getTime() }),
      deps({ now: t }),
    );
    expect(coach(admin)).toMatchObject({ entitlement: "promo_free", subscription_tier: null });
  });
  it("a lifetime-free coach who is not founding gets it back too", async () => {
    const admin = seed({ entitlement: "promo_free" });
    await report(admin, COACH_USER, [tx()]);
    await report(admin, COACH_USER, [tx({ transactionId: "1001", purchaseDate: NOW.getTime() })]);
    const t = at(40 * DAY);
    await notify(
      admin,
      "EXPIRED",
      tx({ transactionId: "1001", purchaseDate: NOW.getTime() }),
      renewal({ autoRenewStatus: 0, signedDate: t.getTime() }),
      deps({ now: t }),
    );
    expect(coach(admin).entitlement).toBe("promo_free");
  });
  it("fallback honors a running or past free period", () => {
    expect(
      fallbackEntitlement(
        { founding_coach: false, free_access_until: at(DAY).toISOString() },
        null,
        NOW,
      ),
    ).toBe("promo_free");
    expect(
      fallbackEntitlement(
        { founding_coach: false, free_access_until: at(-DAY).toISOString() },
        "promo_free",
        NOW,
      ),
    ).toBe("pending");
  });
  it("a live web plan at the same or higher tier stays; a Sandbox plan never replaces a real one", async () => {
    const admin = seed({
      is_test: true,
      entitlement: "paid",
      subscription_tier: "coach_pro",
      subscription_status: "active",
      subscription_environment: "live",
      stripe_subscription_id: "sub_1",
    });
    await report(admin, COACH_USER, [tx({ environment: "Sandbox" })]);
    expect(subs(admin)[0].projected).toBe(false);
    const row = { environment: "Production", plan: "coach_pro" } as AppStoreRow;
    expect(webPlanWins({ tier: "coach", environment: "live" }, row, NOW)).toBe(false);
    expect(webPlanWins({ tier: "coach_pro", environment: "sandbox" }, row, NOW)).toBe(false);
    expect(
      webPlanWins({ tier: "coach", environment: "live" }, { ...row, environment: "Sandbox" }, NOW),
    ).toBe(true);
  });
  it("a displaced web plan: Stripe says whether it comes back, and no answer keeps the plan shown", async () => {
    const over = {
      entitlement: "paid",
      subscription_tier: "coach",
      subscription_status: "active",
      subscription_environment: "live",
      stripe_subscription_id: "sub_1",
      current_period_end: at(90 * DAY).toISOString(),
    };
    const t = at(40 * DAY);
    const gone = renewal({ autoRenewStatus: 0, signedDate: t.getTime() });
    const run = async (readWebPlan: any) => {
      const admin = seed(over);
      await report(admin, COACH_USER, [tx()]);
      expect(coach(admin).subscription_tier).toBe("coach_pro");
      await notify(admin, "EXPIRED", tx(), gone, deps({ now: t, readWebPlan })).catch(() => {});
      return coach(admin);
    };
    const running = {
      subscription_status: "active",
      subscription_tier: "coach",
      trial_ends_at: null,
      current_period_end: at(90 * DAY).toISOString(),
    };
    expect(await run(async () => running)).toMatchObject({
      entitlement: "paid",
      subscription_tier: "coach",
      subscription_status: "active",
    });
    // Cancelled in Stripe while Apple was paying: it does not come back.
    expect(await run(async () => null)).toMatchObject({
      entitlement: "pending",
      subscription_tier: null,
    });
    expect(
      await run(async () => {
        throw new Error("stripe down");
      }),
    ).toMatchObject({ entitlement: "paid", subscription_tier: "coach_pro" });
  });
  it("Stripe is not asked when there was no web plan to put back", async () => {
    const admin = seed({
      stripe_subscription_id: "sub_old",
      subscription_status: "canceled",
      subscription_environment: "live",
    });
    await report(admin, COACH_USER, [tx()]);
    const t = at(40 * DAY);
    await notify(
      admin,
      "EXPIRED",
      tx(),
      renewal({ autoRenewStatus: 0, signedDate: t.getTime() }),
      deps({
        now: t,
        readWebPlan: async () => {
          throw new Error("asked");
        },
      }),
    );
    expect(coach(admin)).toMatchObject({ entitlement: "pending", subscription_tier: null });
  });
  it("Production beats Sandbox, then the higher plan", () => {
    const base = {
      purchased_at: at(-DAY).toISOString(),
      expires_at: at(DAY).toISOString(),
      revoked_at: null,
      renewal_signed_at: null,
    } as AppStoreRow;
    const prodCoach = { ...base, environment: "Production", plan: "coach" } as AppStoreRow;
    const sandPro = { ...base, environment: "Sandbox", plan: "coach_pro" } as AppStoreRow;
    expect(pickLive([sandPro, prodCoach], NOW)).toBe(prodCoach);
  });
  it("records the founding trial once, only for founding coaches", async () => {
    const offer = { offerType: 3, offerIdentifier: "FOUNDING", offerDiscountType: "FREE_TRIAL" };
    const founding = seed({ founding_coach: true, entitlement: "promo_free" });
    await report(founding, COACH_USER, [tx(offer)]);
    expect(coach(founding)).toMatchObject({
      founding_pro_trial_used: true,
      subscription_status: "trialing",
    });
    const other = seed();
    await report(other, COACH_USER, [tx(offer)]);
    expect(coach(other).founding_pro_trial_used).toBe(false);
  });
});

describe("two writers at once", () => {
  const racing = (opts: any, profile: any = {}) => {
    const admin = fakeAdmin({ coach_profiles: [coachRow(profile)], parent_profiles: [] }, opts);
    admin.tables.app_store_subscriptions = [];
    return admin;
  };
  it("keeps what the other writer put in the row instead of overwriting it", async () => {
    let armed = false;
    const admin = racing({
      beforeWrite: (table: string, mode: string, tables: any, payload: any) => {
        if (!armed || table !== "app_store_subscriptions" || mode !== "update") return;
        if (!("version" in payload)) return;
        armed = false;
        Object.assign(tables.app_store_subscriptions[0], {
          revoked_at: NOW.toISOString(),
          transaction_signed_at: at(9000).toISOString(),
          version: 70,
        });
      },
    });
    await report(admin, COACH_USER, [tx()]);
    armed = true;
    await notify(
      admin,
      "DID_CHANGE_RENEWAL_STATUS",
      tx({ signedDate: NOW.getTime() }),
      renewal({ autoRenewStatus: 0, signedDate: NOW.getTime() }),
    );
    expect(subs(admin)[0]).toMatchObject({ revoked_at: NOW.toISOString(), auto_renew: false });
    expect(coach(admin).entitlement).toBe("pending");
  });
  it("a decision made from a row that changed is not written", async () => {
    let armed = true;
    const admin = racing({
      beforeWrite: (table: string, mode: string, tables: any) => {
        if (!armed || mode !== "rpc") return;
        armed = false;
        Object.assign(tables.app_store_subscriptions[0], {
          revoked_at: NOW.toISOString(),
          version: 70,
        });
      },
    });
    await report(admin, COACH_USER, [tx()]);
    expect(coach(admin)).toMatchObject({ entitlement: "pending", subscription_tier: null });
  });
  it("a decision made from columns Stripe has rewritten is not written", async () => {
    let armed = true;
    const admin = racing({
      beforeWrite: (table: string, mode: string, tables: any) => {
        if (!armed || mode !== "rpc") return;
        armed = false;
        Object.assign(tables.coach_profiles[0], {
          entitlement: "paid",
          subscription_tier: "coach_pro",
          subscription_status: "active",
          subscription_environment: "live",
          stripe_subscription_id: "sub_9",
          current_period_end: at(99 * DAY).toISOString(),
        });
      },
    });
    await report(admin, COACH_USER, [tx({ productId: COACH })]);
    expect(coach(admin)).toMatchObject({
      subscription_tier: "coach_pro",
      current_period_end: at(99 * DAY).toISOString(),
    });
    expect(subs(admin)[0].projected).toBe(false);
  });
  it("a decision for an account the row has left is not written", async () => {
    let armed = true;
    const admin = racing({
      beforeWrite: (table: string, mode: string, tables: any) => {
        if (!armed || mode !== "rpc") return;
        armed = false;
        Object.assign(tables.app_store_subscriptions[0], { user_id: OTHER_COACH_USER });
      },
    });
    await report(admin, COACH_USER, [tx()]);
    expect(coach(admin).entitlement).toBe("pending");
  });
  it("says so instead of answering active when it never settles", async () => {
    const admin = racing({
      beforeWrite: (table: string, mode: string, tables: any) => {
        if (mode === "rpc") tables.app_store_subscriptions[0].version += 1;
      },
    });
    const err = await report(admin, COACH_USER, [tx()]).catch((e: any) => e);
    expect(err).toBeInstanceOf(Error);
  });
});

describe("early renewals", () => {
  const H = 3_600_000;
  const end = NOW.getTime() + 29 * DAY;
  const early = (o: any = {}) =>
    tx({
      transactionId: "1002",
      purchaseDate: end,
      expiresDate: end + 30 * DAY,
      signedDate: end - 8 * H,
      ...o,
    });
  it("an upgrade bought after an early renewal wins, in either order of arrival", async () => {
    const up = tx({
      transactionId: "1003",
      purchaseDate: end - 7 * H,
      expiresDate: end + 23 * DAY,
      signedDate: end - 7 * H,
    });
    const low = early({ productId: COACH });
    for (const order of [
      [low, up],
      [up, low],
    ]) {
      const admin = seed();
      await report(admin, COACH_USER, [tx({ productId: COACH })]);
      for (const t of order)
        await report(admin, COACH_USER, [t], deps({ now: new Date(end - 6 * H) }));
      expect(coach(admin).subscription_tier).toBe("coach_pro");
    }
  });
  it("a downgrade renewed early starts when its period does", async () => {
    const admin = seed();
    await report(admin, COACH_USER, [tx()]);
    await notify(
      admin,
      "DID_RENEW",
      early({ productId: COACH }),
      null,
      deps({ now: new Date(end - 7 * H) }),
    );
    expect(coach(admin).subscription_tier).toBe("coach_pro");
    await sweepPlans(admin, deps({ now: new Date(end + 60_000) }));
    expect(coach(admin).subscription_tier).toBe("coach");
    expect(subs(admin)[0].previous_plan).toBeNull();
  });
  it("a cancellation signed inside the early window counts", async () => {
    const admin = seed();
    await report(admin, COACH_USER, [tx()]);
    await notify(admin, "DID_RENEW", early(), null, deps({ now: new Date(end - 7 * H) }));
    await notify(
      admin,
      "DID_CHANGE_RENEWAL_STATUS",
      early(),
      renewal({ autoRenewStatus: 0, signedDate: end - 6 * H }),
      deps({ now: new Date(end - 6 * H) }),
    );
    const after = new Date(end + 30 * DAY + 60_000);
    expect(appStoreStatus(subs(admin)[0], after)).toBe("expired");
  });
});

describe("the web plan and the App Store plan", () => {
  const web = (o: any = {}) => ({
    entitlement: "paid",
    subscription_tier: "coach",
    subscription_status: "active",
    subscription_environment: "live",
    stripe_subscription_id: "sub_1",
    current_period_end: at(20 * DAY).toISOString(),
    ...o,
  });
  it("a web plan bought during billing retry is left alone by every sweep", async () => {
    const admin = seed();
    await report(admin, COACH_USER, [tx()]);
    const t = at(50 * DAY);
    await notify(
      admin,
      "GRACE_PERIOD_EXPIRED",
      tx(),
      renewal({ isInBillingRetryPeriod: true, signedDate: t.getTime() }),
      deps({ now: t }),
    );
    expect(coach(admin).subscription_status).toBe("unpaid");
    Object.assign(
      coach(admin),
      web({ subscription_tier: "coach_pro", current_period_end: at(80 * DAY).toISOString() }),
    );
    const d = deps({ now: at(51 * DAY) });
    await sweepPlans(admin, d);
    await projectUser(admin, COACH_USER, d);
    expect(coach(admin)).toMatchObject({ entitlement: "paid", subscription_tier: "coach_pro" });
    expect(d.pushed).toEqual([]);
  });
  it("when the web plan that outranked it ends, the sweep hands over to Apple", async () => {
    const admin = seed(web({ subscription_tier: "coach_pro" }));
    await report(admin, COACH_USER, [tx({ productId: COACH })]);
    expect(coach(admin).subscription_tier).toBe("coach_pro");
    Object.assign(coach(admin), { subscription_status: "canceled", entitlement: "pending" });
    await sweepPlans(admin, deps({ now: at(DAY) }));
    expect(coach(admin)).toMatchObject({ entitlement: "paid", subscription_tier: "coach" });
  });
  it("a higher web plan written over an Apple plan is respected", async () => {
    const admin = seed();
    await report(admin, COACH_USER, [tx({ productId: COACH })]);
    Object.assign(coach(admin), web({ subscription_tier: "coach_pro" }));
    await notify(
      admin,
      "DID_CHANGE_RENEWAL_STATUS",
      tx({ productId: COACH }),
      renewal({ autoRenewStatus: 0, signedDate: NOW.getTime() }),
    );
    expect(coach(admin).subscription_tier).toBe("coach_pro");
  });
  it("a parent's running web Team plan stays, cancelled or not", async () => {
    for (const status of ["active", "canceled"]) {
      const admin = fakeAdmin({
        coach_profiles: [],
        parent_profiles: [
          parentRow({
            stripe_subscription_id: "s",
            subscription_environment: "live",
            subscription_status: status,
            current_period_end: at(5 * DAY).toISOString(),
          }),
        ],
      });
      await report(admin, PARENT_USER, [tx({ productId: TEAM, appAccountToken: PARENT_USER })]);
      expect(admin.tables.parent_profiles[0].subscription_status).toBe(status);
    }
  });
  it("only the winning row is marked", async () => {
    const admin = seed({ is_test: true });
    await report(admin, COACH_USER, [
      tx({ environment: "Sandbox", originalTransactionId: "77", transactionId: "77" }),
    ]);
    await report(admin, COACH_USER, [tx({ productId: COACH })]);
    expect(subs(admin).map((r: any) => r.projected)).toEqual([false, true]);
    expect(coach(admin).subscription_tier).toBe("coach");
  });
});

describe("the sweep", () => {
  it("repairs a live plan whose profile write never happened, or that something else overwrote", async () => {
    const admin = seed();
    const real = admin.rpc;
    admin.rpc = async () => ({ data: null, error: { message: "stalled" } });
    await report(admin, COACH_USER, [tx()]).catch(() => {});
    expect(coach(admin).entitlement).toBe("pending");
    admin.rpc = real;
    await sweepPlans(admin, deps());
    expect(coach(admin).entitlement).toBe("paid");
    // A redundant web plan is cancelled and its handler writes over Apple's columns.
    Object.assign(coach(admin), { entitlement: "pending", subscription_status: "canceled" });
    await sweepPlans(admin, deps());
    expect(coach(admin)).toMatchObject({ entitlement: "paid", subscription_status: "active" });
  });
  it("ends a lapsed plan first, however many other plans there are", async () => {
    const admin = seed();
    await report(admin, COACH_USER, [tx()]);
    admin.tables.app_store_subscriptions[0].checked_at = at(-60_000).toISOString();
    for (let i = 0; i < 450; i += 1) {
      admin.tables.app_store_subscriptions.push({
        ...admin.tables.app_store_subscriptions[0],
        original_transaction_id: `x${i}`,
        user_id: `fa0a0a0a-0000-4000-8000-${String(i).padStart(12, "0")}`,
        projected: false,
        checked_at: null,
        expires_at: at(99 * DAY).toISOString(),
      });
    }
    await sweepPlans(admin, deps({ now: at(29 * DAY + 2 * 3_600_000) }));
    expect(coach(admin).entitlement).toBe("pending");
  });
  it("keeps the plan of an early renewal recorded during the sweep", async () => {
    const admin = seed();
    await report(admin, COACH_USER, [tx()]);
    const end = NOW.getTime() + 29 * DAY;
    await notify(
      admin,
      "DID_RENEW",
      tx({
        transactionId: "1002",
        productId: COACH,
        purchaseDate: end,
        expiresDate: end + 30 * DAY,
        signedDate: end - 7 * 3_600_000,
      }),
      null,
      deps({ now: new Date(end - 7 * 3_600_000) }),
    );
    // A sweep that read the row before the renewal: its clear must not touch the new one.
    const row = subs(admin)[0];
    const stale = {
      ...row,
      transaction_id: "1000",
      purchased_at: at(-DAY).toISOString(),
      previous_plan: "coach",
    };
    admin.tables.app_store_subscriptions = [stale];
    await sweepPlans(admin, deps({ now: new Date(end - 6 * 3_600_000) }));
    admin.tables.app_store_subscriptions = [{ ...subs(admin)[0], ...row }];
    await sweepPlans(admin, deps({ now: new Date(end - 5 * 3_600_000) }));
    expect(subs(admin)[0].previous_plan).toBe("coach_pro");
  });
  it("writes nothing but checked_at when all is right", async () => {
    const admin = seed();
    await report(admin, COACH_USER, [tx()]);
    const before = admin.writes.length;
    const d = deps();
    await sweepPlans(admin, d);
    expect(admin.writes.slice(before).map((w: any) => Object.keys(w.payload))).toEqual([
      ["checked_at"],
    ]);
    expect(d.pushed).toEqual([]);
  });
  it("stops asking Apple after two failures in a run", async () => {
    const admin = fakeAdmin({ coach_profiles: [], parent_profiles: [] });
    admin.tables.app_store_subscriptions = [];
    for (let i = 0; i < 4; i += 1) {
      const user = `0a0a0a0a-0000-4000-8000-0000000000a${i}`;
      admin.tables.coach_profiles.push(coachRow({ id: `c${i}`, user_id: user }));
      await report(admin, user, [
        tx({ originalTransactionId: `9${i}`, transactionId: `9${i}`, appAccountToken: user }),
      ]);
    }
    const { privateKey } = await generateKeyPair("ES256", { extractable: true });
    const env = {
      APPLE_IAP_KEY_P8: await exportPKCS8(privateKey),
      APPLE_IAP_KEY_ID: "k",
      APPLE_IAP_ISSUER_ID: "i",
    };
    let calls = 0;
    await sweepPlans(
      admin,
      deps({
        now: at(29 * DAY + 2 * 3_600_000),
        env,
        fetch: async () => {
          calls += 1;
          throw new Error("down");
        },
      }),
    );
    expect(calls).toBe(2);
  });
  it("settles the rest when one profile fails", async () => {
    const admin = fakeAdmin({
      coach_profiles: [coachRow(), coachRow({ id: "coach-2", user_id: OTHER_COACH_USER })],
      parent_profiles: [],
    });
    await report(admin, COACH_USER, [tx()]);
    await report(admin, OTHER_COACH_USER, [
      tx({ originalTransactionId: "55", transactionId: "55", appAccountToken: OTHER_COACH_USER }),
    ]);
    const real = admin.from.bind(admin);
    let first = true;
    admin.from = (t: string) => {
      if (t === "coach_profiles" && first) {
        first = false;
        throw new Error("boom");
      }
      return real(t);
    };
    const res = await sweepPlans(admin, deps({ now: at(40 * DAY) }));
    expect(res).toMatchObject({ failed: 1, scanned: 2 });
    expect(
      admin.tables.coach_profiles.filter((c: any) => c.entitlement === "pending"),
    ).toHaveLength(1);
  });
  it("asks Apple, and Apple's answer wins: renewed, or really over", async () => {
    const { privateKey } = await generateKeyPair("ES256", { extractable: true });
    const env = {
      APPLE_IAP_KEY_P8: await exportPKCS8(privateKey),
      APPLE_IAP_KEY_ID: "k",
      APPLE_IAP_ISSUER_ID: "i",
    };
    const t = at(30 * DAY);
    const answer = (payload: any, r: any) => async () =>
      Response.json({
        data: [
          {
            lastTransactions: [
              {
                originalTransactionId: "other",
                signedTransactionInfo: await sign(
                  tx({ originalTransactionId: "other", expiresDate: 1, signedDate: t.getTime() }),
                ),
              },
              {
                originalTransactionId: "1000",
                signedTransactionInfo: await sign(payload),
                signedRenewalInfo: await sign(r),
              },
            ],
          },
        ],
      });
    const a = seed();
    await report(a, COACH_USER, [tx()]);
    const renewed = tx({
      transactionId: "1009",
      purchaseDate: at(29 * DAY).getTime(),
      expiresDate: at(59 * DAY).getTime(),
      signedDate: t.getTime(),
    });
    expect(
      await sweepPlans(
        a,
        deps({ now: t, env, fetch: answer(renewed, renewal({ signedDate: t.getTime() })) }),
      ),
    ).toMatchObject({ checked: 1 });
    expect(coach(a).entitlement).toBe("paid");
    const b = seed();
    await report(b, COACH_USER, [tx()]);
    await sweepPlans(
      b,
      deps({
        now: t,
        env,
        fetch: answer(
          tx({ signedDate: t.getTime() }),
          renewal({ autoRenewStatus: 0, signedDate: t.getTime() }),
        ),
      }),
    );
    expect(coach(b).entitlement).toBe("pending");
    // A refund is settled the same way: Apple says an earlier transaction is now the latest.
    const c = seed();
    await report(c, COACH_USER, [tx({ productId: COACH })]);
    await report(c, COACH_USER, [tx({ transactionId: "1001", purchaseDate: NOW.getTime() })]);
    const n = at(1000);
    await notify(
      c,
      "REFUND",
      tx({
        transactionId: "1001",
        purchaseDate: NOW.getTime(),
        revocationDate: n.getTime(),
        signedDate: n.getTime(),
      }),
      null,
      deps({
        now: at(2000),
        env,
        fetch: answer(
          tx({ productId: COACH, signedDate: at(2000).getTime() }),
          renewal({ signedDate: at(2000).getTime() }),
        ),
      }),
    );
    expect(coach(c)).toMatchObject({ entitlement: "paid", subscription_tier: "coach" });
  });
  it("finishes a refund whose profile write failed", async () => {
    const admin = seed();
    await report(admin, COACH_USER, [tx()]);
    subs(admin)[0].revoked_at = NOW.toISOString();
    await sweepPlans(admin, deps({ now: at(1000) }));
    expect(coach(admin).entitlement).toBe("pending");
  });

  const KEY = { APPLE_IAP_KEY_P8: "x", APPLE_IAP_KEY_ID: "k", APPLE_IAP_ISSUER_ID: "i" };
  const lapsed = async () => {
    const admin = seed();
    await report(admin, COACH_USER, [tx()]);
    return admin;
  };
  it("leaves a renewing plan on through the leeway, then ends it", async () => {
    const admin = await lapsed();
    const soon = deps({ now: at(29 * DAY + 30 * 60_000) });
    await sweepPlans(admin, soon);
    expect(coach(admin).entitlement).toBe("paid");
    const later = deps({ now: at(29 * DAY + 2 * 3_600_000) });
    await sweepPlans(admin, later);
    expect(coach(admin)).toMatchObject({ entitlement: "pending", subscription_tier: null });
  });
  it("with a key but Apple unreachable, waits six hours", async () => {
    const admin = await lapsed();
    const down = {
      env: KEY,
      fetch: async () => {
        throw new Error("down");
      },
    };
    await sweepPlans(admin, deps({ now: at(29 * DAY + 2 * 3_600_000), ...down }));
    expect(coach(admin).entitlement).toBe("paid");
    await sweepPlans(admin, deps({ now: at(29 * DAY + 7 * 3_600_000), ...down }));
    expect(coach(admin).entitlement).toBe("pending");
  });
  it("does nothing before the migration", async () => {
    const admin = fakeAdmin({}, { missing: ["app_store_subscriptions"] });
    expect(await sweepPlans(admin, deps())).toEqual({ scanned: 0, checked: 0, failed: 0 });
  });
});

describe("Team", () => {
  const team = (o: any = {}) => tx({ productId: TEAM, appAccountToken: PARENT_USER, ...o });
  it("stays on through a late renewal notice, and always has an end date", async () => {
    const admin = fakeAdmin({ coach_profiles: [], parent_profiles: [parentRow()] });
    await report(admin, PARENT_USER, [team()]);
    const p = admin.tables.parent_profiles[0];
    expect(p.current_period_end).not.toBeNull();
    expect(teamPlanActiveFrom(p, at(29 * DAY + 20 * 60_000).getTime())).toBe(true);
    expect(teamPlanActiveFrom(p, at(29 * DAY + 61 * 60_000).getTime())).toBe(false);
  });

  it("grace keeps the co-parent in; a refund ends it at once", async () => {
    const admin = fakeAdmin({ coach_profiles: [], parent_profiles: [parentRow()] });
    const team = (o: any = {}) => tx({ productId: TEAM, appAccountToken: PARENT_USER, ...o });
    await report(admin, PARENT_USER, [team()]);
    const t = at(30 * DAY);
    await notify(
      admin,
      "DID_FAIL_TO_RENEW",
      team(),
      renewal({
        autoRenewProductId: TEAM,
        isInBillingRetryPeriod: true,
        gracePeriodExpiresDate: at(40 * DAY).getTime(),
        signedDate: t.getTime(),
      }),
      deps({ now: t }),
    );
    expect(teamPlanActiveFrom(admin.tables.parent_profiles[0], t.getTime())).toBe(true);
    const r = at(DAY);
    const b = fakeAdmin({ coach_profiles: [], parent_profiles: [parentRow()] });
    await report(b, PARENT_USER, [team()]);
    await notify(
      b,
      "REFUND",
      team({ revocationDate: r.getTime(), signedDate: r.getTime() }),
      null,
      deps({ now: at(DAY + 1000) }),
    );
    expect(teamPlanActiveFrom(b.tables.parent_profiles[0], at(DAY + 1000).getTime())).toBe(false);
  });
});

it("a renewing Sandbox month gets no leeway", () => {
  const row = {
    environment: "Sandbox",
    purchased_at: at(-2000).toISOString(),
    expires_at: at(-1000).toISOString(),
    revoked_at: null,
    renewal_signed_at: null,
  } as AppStoreRow;
  expect(appStoreStatus(row, NOW)).toBe("expired");
});

describe("details that must not drift", () => {
  it("an upgraded-away transaction is never recorded first, nor beats the upgrade on purchase time", async () => {
    const gone = tx({ productId: COACH, isUpgraded: true });
    const admin = seed();
    expect((await report(admin, COACH_USER, [gone])).results[0].outcome).toBe("ended");
    expect(subs(admin)).toEqual([]);
    await report(admin, COACH_USER, [
      tx({ transactionId: "1001", purchaseDate: NOW.getTime() - 10_000 }),
    ]);
    await report(admin, COACH_USER, [
      tx({
        transactionId: "1005",
        productId: COACH,
        isUpgraded: true,
        purchaseDate: NOW.getTime() - 1000,
        signedDate: NOW.getTime(),
      }),
    ]);
    expect(coach(admin).subscription_tier).toBe("coach_pro");
  });
  it("Sandbox giving way to Production keeps what must come back", async () => {
    const admin = seed({ entitlement: "promo_free" });
    await report(admin, COACH_USER, [
      tx({ environment: "Sandbox", originalTransactionId: "77", transactionId: "77" }),
    ]);
    await report(admin, COACH_USER, [tx()]);
    const t = at(40 * DAY);
    await notify(
      admin,
      "EXPIRED",
      tx(),
      renewal({ autoRenewStatus: 0, signedDate: t.getTime() }),
      deps({ now: t }),
    );
    expect(coach(admin).entitlement).toBe("promo_free");
  });
  it("club_covered without a club is paid over", async () => {
    const admin = seed({ entitlement: "club_covered", organization_id: null });
    await report(admin, COACH_USER, [tx()]);
    expect(coach(admin).entitlement).toBe("paid");
  });
  it("a one-time product is ignored", async () => {
    const admin = seed();
    expect(
      (await report(admin, COACH_USER, [tx({ type: "Non-Consumable" })])).results[0].outcome,
    ).toBe("ignored");
  });
  it("a trial shows its end and clears it when paid", async () => {
    const admin = seed();
    await report(admin, COACH_USER, [tx({ offerType: 1, offerDiscountType: "FREE_TRIAL" })]);
    expect(coach(admin).trial_ends_at).toBe(at(29 * DAY).toISOString());
    const t = at(29 * DAY);
    await notify(
      admin,
      "DID_RENEW",
      tx({
        transactionId: "1001",
        purchaseDate: t.getTime(),
        expiresDate: at(59 * DAY).getTime(),
        signedDate: t.getTime(),
      }),
      null,
      deps({ now: t }),
    );
    expect(coach(admin)).toMatchObject({ trial_ends_at: null, subscription_status: "active" });
  });
  it("in one environment the higher plan wins", () => {
    const base = {
      environment: "Production",
      purchased_at: at(-DAY).toISOString(),
      first_signed_at: at(-DAY).toISOString(),
      revoked_at: null,
      renewal_signed_at: null,
    } as AppStoreRow;
    const low = { ...base, plan: "coach", expires_at: at(9 * DAY).toISOString() } as AppStoreRow;
    const high = { ...base, plan: "coach_pro", expires_at: at(DAY).toISOString() } as AppStoreRow;
    expect(pickLive([low, high], NOW)).toBe(high);
  });
  it("a cancelled plan gets no leeway", async () => {
    const admin = seed();
    await report(admin, COACH_USER, [tx()]);
    await notify(
      admin,
      "DID_CHANGE_RENEWAL_STATUS",
      tx(),
      renewal({ autoRenewStatus: 0, signedDate: NOW.getTime() }),
    );
    expect(appStoreStatus(subs(admin)[0], at(29 * DAY + 60_000))).toBe("expired");
  });
  it("data from the other environment than its notification is not recorded", async () => {
    const admin = seed();
    const req = await notification("SUBSCRIBED", tx({ environment: "Sandbox" }), null, {
      data: {
        bundleId: "training.gradus.app",
        environment: "Production",
        signedTransactionInfo: await sign(tx({ environment: "Sandbox" })),
      },
    });
    await handleAppStoreNotification(admin, req, deps());
    expect(subs(admin)).toEqual([]);
  });
  it("renewal info from the other environment is not applied", async () => {
    const admin = seed();
    await notify(
      admin,
      "SUBSCRIBED",
      tx(),
      renewal({ environment: "Sandbox", autoRenewStatus: 0 }),
    );
    expect(subs(admin)[0].auto_renew).toBeNull();
  });
});
