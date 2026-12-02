/**
 * How a coach checkout starts: with a free trial, a Stripe coupon, or at
 * full price, and whether Stripe asks for a card.
 *
 * No card is asked for when nothing is due today (Mariah, 2026-11-27). A
 * free start that ends without a card must end cleanly, not leave a
 * `past_due` subscription (which keeps Coach Pro), so:
 *  - 100%-off "repeating" codes start as a Stripe trial of the same length
 *    instead of a coupon. Stripe cancels a trial that ends with no card.
 *  - The founding Coach Pro trial is cancelled the same way.
 *  - 100%-off "forever" codes never charge, so they need no card at all.
 *  - Anything charged today (full price, partial discounts) still takes a card.
 *    So does a 100%-off repeating code too long for a Stripe trial: as a coupon
 *    it would roll into a charge with no card on file.
 */

/** Subscription metadata key naming the code a free-months trial came from. */
export const PROMO_TRIAL_METADATA_KEY = "gradus_promo_trial";

/** Stripe's longest trial. */
export const MAX_STRIPE_TRIAL_DAYS = 730;
/** Longest months code that runs as a trial (trimmed to 730 days when a leap day makes it 731). */
export const MAX_FREE_TRIAL_MONTHS = 24;

export type CheckoutPromo = {
  percentOff: number;
  duration: "forever" | "repeating";
  durationInMonths: number | null;
  /** Stripe promotion code id in this environment, if minted. */
  stripePromoId: string | null;
};

export type CheckoutStart = {
  /** Stripe promotion code to attach, when the promo runs as a coupon. */
  discountPromoId?: string;
  /** Trial end (unix seconds) for a 100%-off months code. */
  trialEnd?: number;
  /** Founding Coach Pro trial length. */
  trialPeriodDays?: number;
  paymentMethodCollection: "always" | "if_required";
  /** Cancel the subscription when the trial ends with no card on file. */
  cancelTrialWithoutCard: boolean;
  /** The promo needs a Stripe coupon that isn't minted in this environment. */
  missingCoupon: boolean;
  /** True when the promo (not the founding trial) shapes the start. */
  promoUsed: boolean;
};

/** `now` plus whole calendar months, clamped to the month's last day. */
export function addMonths(now: Date, months: number): Date {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const day = Math.min(now.getUTCDate(), lastDay);
  return new Date(
    Date.UTC(
      y,
      m,
      day,
      now.getUTCHours(),
      now.getUTCMinutes(),
      now.getUTCSeconds(),
      now.getUTCMilliseconds(),
    ),
  );
}

export function planCheckoutStart(input: {
  promo: CheckoutPromo | null;
  foundingTrialDays: number | null;
  now: Date;
}): CheckoutStart {
  const { promo, foundingTrialDays, now } = input;
  const base = { cancelTrialWithoutCard: false, missingCoupon: false, promoUsed: false };

  if (promo && promo.percentOff > 0) {
    const months = promo.durationInMonths ?? 0;
    if (
      promo.percentOff >= 100 &&
      promo.duration === "repeating" &&
      months > 0 &&
      months <= MAX_FREE_TRIAL_MONTHS
    ) {
      const end = Math.min(
        addMonths(now, months).getTime(),
        now.getTime() + MAX_STRIPE_TRIAL_DAYS * 86_400_000,
      );
      return {
        ...base,
        promoUsed: true,
        trialEnd: Math.floor(end / 1000),
        paymentMethodCollection: "if_required",
        cancelTrialWithoutCard: true,
      };
    }

    if (!promo.stripePromoId) {
      return { ...base, missingCoupon: true, paymentMethodCollection: "always" };
    }
    const neverCharges = promo.percentOff >= 100 && promo.duration === "forever";
    return {
      ...base,
      promoUsed: true,
      discountPromoId: promo.stripePromoId,
      paymentMethodCollection: neverCharges ? "if_required" : "always",
    };
  }

  if (foundingTrialDays && foundingTrialDays > 0) {
    return {
      ...base,
      trialPeriodDays: foundingTrialDays,
      paymentMethodCollection: "if_required",
      cancelTrialWithoutCard: true,
    };
  }

  return { ...base, paymentMethodCollection: "always" };
}
