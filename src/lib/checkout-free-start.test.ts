import { describe, expect, it } from "bun:test";
import { MAX_STRIPE_TRIAL_DAYS, addMonths, planCheckoutStart } from "./checkout-free-start";

const now = new Date("2026-11-27T15:00:00.000Z");
const sec = (d: Date) => Math.floor(d.getTime() / 1000);

describe("addMonths", () => {
  it("adds calendar months", () => {
    expect(addMonths(now, 3).toISOString()).toBe("2027-02-27T15:00:00.000Z");
  });
  it("clamps to the last day of a shorter month", () => {
    expect(addMonths(new Date("2027-01-31T00:00:00.000Z"), 1).toISOString()).toBe(
      "2027-02-28T00:00:00.000Z",
    );
  });
});

describe("planCheckoutStart", () => {
  it("starts a 100%-off months code as a no-card trial that cancels without a card", () => {
    const start = planCheckoutStart({
      promo: { percentOff: 100, duration: "repeating", durationInMonths: 3, stripePromoId: null },
      foundingTrialDays: 90,
      now,
    });
    expect(start).toMatchObject({
      promoUsed: true,
      trialEnd: sec(addMonths(now, 3)),
      paymentMethodCollection: "if_required",
      cancelTrialWithoutCard: true,
      missingCoupon: false,
    });
    expect(start.discountPromoId).toBeUndefined();
    // The promo wins over the founding trial.
    expect(start.trialPeriodDays).toBeUndefined();
  });

  it("does not need a minted Stripe coupon for a 100%-off months code", () => {
    const start = planCheckoutStart({
      promo: { percentOff: 100, duration: "repeating", durationInMonths: 12, stripePromoId: null },
      foundingTrialDays: null,
      now,
    });
    expect(start.promoUsed).toBe(true);
    expect(start.missingCoupon).toBe(false);
  });

  it("keeps a coupon and a card for a 100%-off code longer than Stripe's longest trial", () => {
    const start = planCheckoutStart({
      promo: {
        percentOff: 100,
        duration: "repeating",
        durationInMonths: 36,
        stripePromoId: "promo_1",
      },
      foundingTrialDays: null,
      now,
    });
    expect(start).toMatchObject({
      promoUsed: true,
      discountPromoId: "promo_1",
      paymentMethodCollection: "always",
      cancelTrialWithoutCard: false,
    });
    expect(start.trialEnd).toBeUndefined();
  });

  it("never asks for a card on a 100%-off forever code", () => {
    const start = planCheckoutStart({
      promo: { percentOff: 100, duration: "forever", durationInMonths: null, stripePromoId: "p" },
      foundingTrialDays: null,
      now,
    });
    expect(start).toMatchObject({ discountPromoId: "p", paymentMethodCollection: "if_required" });
  });

  it("asks for a card on a partial discount", () => {
    const start = planCheckoutStart({
      promo: { percentOff: 50, duration: "repeating", durationInMonths: 3, stripePromoId: "p" },
      foundingTrialDays: null,
      now,
    });
    expect(start).toMatchObject({ discountPromoId: "p", paymentMethodCollection: "always" });
    expect(start.trialEnd).toBeUndefined();
  });

  it("flags a coupon promo that isn't minted", () => {
    const start = planCheckoutStart({
      promo: { percentOff: 50, duration: "forever", durationInMonths: null, stripePromoId: null },
      foundingTrialDays: 90,
      now,
    });
    expect(start).toMatchObject({ missingCoupon: true, promoUsed: false });
  });

  it("starts the founding trial with no card, cancelled if none is added", () => {
    const start = planCheckoutStart({ promo: null, foundingTrialDays: 90, now });
    expect(start).toMatchObject({
      trialPeriodDays: 90,
      paymentMethodCollection: "if_required",
      cancelTrialWithoutCard: true,
      promoUsed: false,
    });
  });

  it("ignores a 0% attribution code and falls through to the founding trial", () => {
    const start = planCheckoutStart({
      promo: { percentOff: 0, duration: "forever", durationInMonths: null, stripePromoId: null },
      foundingTrialDays: 90,
      now,
    });
    expect(start).toMatchObject({ trialPeriodDays: 90, promoUsed: false });
  });

  it("asks for a card at full price", () => {
    expect(planCheckoutStart({ promo: null, foundingTrialDays: null, now })).toMatchObject({
      paymentMethodCollection: "always",
      cancelTrialWithoutCard: false,
    });
  });

  it("runs a 24-month code as a trial, trimmed to Stripe's 730-day limit", () => {
    const start = planCheckoutStart({
      promo: { percentOff: 100, duration: "repeating", durationInMonths: 24, stripePromoId: null },
      foundingTrialDays: null,
      now,
    });
    // 2026-11-27 + 24 months crosses 2028-02-29, which makes it 731 days.
    expect(start.trialEnd).toBe(sec(now) + MAX_STRIPE_TRIAL_DAYS * 86_400);
    expect(start.paymentMethodCollection).toBe("if_required");
  });
});
