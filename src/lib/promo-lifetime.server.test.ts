import { beforeEach, describe, expect, it } from "bun:test";
import {
  applyPromoCodeToMyProfile,
  clearLifetimeCodeCache,
  grantLifetimeFreeAccess,
  isLifetimeFreeCode,
  validatePromoCode,
} from "./promo.server";
import { applyClubExitGrace } from "./club-exit.server";
import { COACH_USER, coachRow, fakeAdmin } from "./app-store-test-helpers";

const LIFETIME = { code: "FREEFOREVER", active: true, percent_off: 100, duration: "forever" };
const seed = (coach: any = {}, codes: any[] = [LIFETIME]) =>
  fakeAdmin({
    coach_profiles: [coachRow({ entitlement: "pending", promo_code: "FREEFOREVER", ...coach })],
    promo_codes: codes,
  });
const coach = (a: any) => a.tables.coach_profiles[0];

describe("lifetime 100%-off codes (2026-11-27)", () => {
  beforeEach(() => clearLifetimeCodeCache());

  it("only active, 100% off, forever, Coach-valid codes count", () => {
    expect(isLifetimeFreeCode(LIFETIME)).toBe(true);
    expect(isLifetimeFreeCode({ ...LIFETIME, percent_off: 50 })).toBe(false);
    expect(isLifetimeFreeCode({ ...LIFETIME, duration: "repeating" })).toBe(false);
    expect(isLifetimeFreeCode({ ...LIFETIME, active: false })).toBe(false);
    expect(isLifetimeFreeCode({ ...LIFETIME, applies_to_plans: ["coach_pro"] })).toBe(false);
  });

  it("a coach with no access gets free access, with no checkout", async () => {
    const admin = seed();
    expect(await grantLifetimeFreeAccess(admin as any, COACH_USER)).toBe(true);
    expect(coach(admin).entitlement).toBe("promo_free");
    expect(coach(admin).free_access_until).toBeNull();
  });

  it("grants the Coach tier only, even when an ended web Pro plan left its tier behind", async () => {
    const admin = seed({ subscription_tier: "coach_pro", subscription_status: "canceled" });
    expect(await grantLifetimeFreeAccess(admin as any, COACH_USER)).toBe(true);
    expect(coach(admin)).toMatchObject({ entitlement: "promo_free", subscription_tier: null });
  });

  it("is not reported applied when no profile row took the code yet", async () => {
    const admin = fakeAdmin({ coach_profiles: [], parent_profiles: [], promo_codes: [LIFETIME] });
    const res = await applyPromoCodeToMyProfile(
      { userId: COACH_USER, admin, supabase: admin } as any,
      "FREEFOREVER",
    );
    expect(res.applied).toBe(false);
    const has = seed({ promo_code: "FREEFOREVER", entitlement: "promo_free" });
    const again = await applyPromoCodeToMyProfile(
      { userId: COACH_USER, admin: has, supabase: has } as any,
      "FREEFOREVER",
    );
    expect(again.applied).toBe(true);
  });

  it("an expired free window after leaving a club counts as no access", async () => {
    const admin = seed({ entitlement: "promo_free", free_access_until: "2020-01-01T00:00:00Z" });
    expect(await grantLifetimeFreeAccess(admin as any, COACH_USER)).toBe(true);
    expect(coach(admin).free_access_until).toBeNull();
  });

  it("never touches a paying, club-covered, or web-plan coach, or a partial code", async () => {
    for (const over of [
      { entitlement: "paid" },
      { entitlement: "club_covered", organization_id: "org-1" },
      { subscription_status: "trialing" },
    ]) {
      const admin = seed(over);
      expect(await grantLifetimeFreeAccess(admin as any, COACH_USER)).toBe(false);
      expect(coach(admin).entitlement).toBe(over.entitlement ?? "pending");
    }
    const partial = seed({}, [{ ...LIFETIME, percent_off: 50 }]);
    expect(await grantLifetimeFreeAccess(partial as any, COACH_USER)).toBe(false);
    expect(coach(partial).entitlement).toBe("pending");
  });

  it("validation says whether the code grants free access", async () => {
    const admin = seed({}, [
      { ...LIFETIME, label: "Free", duration_in_months: null },
      { ...LIFETIME, code: "PROONLY", label: "Pro", applies_to_plans: ["coach_pro"] },
    ]);
    expect(await validatePromoCode({ admin } as any, "FREEFOREVER")).toMatchObject({
      valid: true,
      lifetimeFree: true,
    });
    expect(await validatePromoCode({ admin } as any, "PROONLY")).toMatchObject({
      valid: true,
      lifetimeFree: false,
    });
  });

  it("FOUNDING_COACH can't be entered: assigned by join date, never typed (2026-11-28)", async () => {
    const founding = { ...LIFETIME, code: "FOUNDING_COACH", applies_to_plans: ["coach"] };
    const typed = seed({ promo_code: null }, [founding]);
    expect(await validatePromoCode({ admin: typed } as any, "FOUNDING_COACH")).toMatchObject({
      valid: false,
    });
    const applied = await applyPromoCodeToMyProfile(
      { userId: COACH_USER, admin: typed, supabase: typed } as any,
      "FOUNDING_COACH",
    );
    expect(applied.applied).toBe(false);
    expect(coach(typed)).toMatchObject({ promo_code: null, entitlement: "pending" });

    // Carried onto a profile some other way (an invite, an old row): still no access from it.
    const carried = seed({ promo_code: "FOUNDING_COACH" }, [founding]);
    expect(await grantLifetimeFreeAccess(carried as any, COACH_USER)).toBe(false);
    expect(coach(carried).entitlement).toBe("pending");
  });

  it("FOUNDING_COACH is recognized in any casing", async () => {
    const { isReservedPromoCode } = await import("./paywall-flag");
    for (const c of ["FOUNDING_COACH", "founding_coach", " Founding_Coach "]) {
      expect(isReservedPromoCode(c)).toBe(true);
    }
    expect(isReservedPromoCode("WELCOME_BACK")).toBe(false);
    expect(isReservedPromoCode(null)).toBe(false);
  });

  it("leaving a club with a lifetime code: free for good, no 90-day window", async () => {
    const admin = seed({ entitlement: "club_covered", organization_id: "org-1" });
    const out = await applyClubExitGrace(admin as any, coach(admin).id, {
      existingPromoCode: "FREEFOREVER",
    });
    expect(out.freeUntil).toBeNull();
    expect(coach(admin)).toMatchObject({
      organization_id: null,
      entitlement: "promo_free",
      free_access_until: null,
    });
  });

  it("leaving a club with any other code keeps the 90-day window", async () => {
    const admin = seed({ entitlement: "club_covered", organization_id: "org-1" }, [
      { ...LIFETIME, percent_off: 50 },
    ]);
    const out = await applyClubExitGrace(admin as any, coach(admin).id, {
      existingPromoCode: "FREEFOREVER",
    });
    expect(out.freeUntil).not.toBeNull();
  });
});
