/**
 * Pure rules for an App Store subscription (PRD §6.8 B 7, 8): what its stored
 * row means right now, which of several wins, and when newer data replaces
 * older. No I/O, so every state in the PRD's table has a direct test.
 */
import type { AppStorePlan } from "./app-store-products";

export type AppStoreEnvironment = "Production" | "Sandbox";

export interface AppStoreRow {
  original_transaction_id: string;
  environment: AppStoreEnvironment;
  user_id: string | null;
  account_token: string | null;
  product_id: string;
  plan: AppStorePlan;
  transaction_id: string;
  purchased_at: string;
  expires_at: string;
  revoked_at: string | null;
  offer_type: number | null;
  offer_identifier: string | null;
  offer_discount_type: string | null;
  transaction_signed_at: string;
  first_signed_at: string;
  previous_plan: AppStorePlan | null;
  auto_renew: boolean | null;
  next_product_id: string | null;
  in_billing_retry: boolean;
  grace_expires_at: string | null;
  renewal_signed_at: string | null;
  projected: boolean;
  projected_columns: ProjectedColumns | null;
  displaced_web: DisplacedWeb | null;
  prior_entitlement: string | null;
  version: number;
  checked_at: string | null;
}

/** What the projection wrote to the profile; `subscription_tier` is null for a parent. */
export interface ProjectedColumns {
  subscription_status: string | null;
  subscription_tier: string | null;
  current_period_end: string | null;
}

export interface DisplacedWeb extends ProjectedColumns {
  trial_ends_at: string | null;
}

export type AppStoreStatus =
  | "active"
  | "trialing"
  | "grace"
  | "billing_retry"
  | "expired"
  | "revoked";

const ms = (iso: string | null | undefined): number => (iso ? new Date(iso).getTime() : 0);

/**
 * Apple usually renews before the period ends, but the news can reach us a
 * little late. A renewing Production plan is not cut off for that. Sandbox
 * months last minutes, so it gets none.
 */
export const RENEWAL_LEEWAY_MS = 60 * 60 * 1000;

const LIVE: ReadonlySet<AppStoreStatus> = new Set(["active", "trialing", "grace"]);
export const isLiveStatus = (status: AppStoreStatus): boolean => LIVE.has(status);

/**
 * When this transaction was really bought. Apple may renew up to a day before
 * the period starts, and then `purchaseDate` is in the future: the moment of
 * purchase is the first signature.
 */
const boughtAt = (row: AppStoreRow): number =>
  Math.min(ms(row.purchased_at), ms(row.first_signed_at));
const boughtAtOf = (tx: SignedTransaction): number => Math.min(tx.purchasedAt, tx.signedAt);

/** Renewal info signed before this period was bought describes the one before it. */
const renewalAppliesTo = (row: AppStoreRow): boolean => ms(row.renewal_signed_at) >= boughtAt(row);

/** The plan in force: an early renewal's new plan starts when its period does. */
export function planInForce(row: AppStoreRow, now: Date): AppStorePlan {
  return row.previous_plan && ms(row.purchased_at) > now.getTime() ? row.previous_plan : row.plan;
}

/** How long past `expires_at` a renewing Production plan is kept on for late news. */
export function renewalLeeway(row: AppStoreRow): number {
  const renewalApplies = renewalAppliesTo(row);
  const retrying = renewalApplies && row.in_billing_retry;
  const willRenew = !(renewalApplies && row.auto_renew === false);
  return row.environment === "Production" && willRenew && !retrying ? RENEWAL_LEEWAY_MS : 0;
}

export function appStoreStatus(row: AppStoreRow, now: Date): AppStoreStatus {
  const t = now.getTime();
  if (row.revoked_at) return "revoked";
  const renewalApplies = renewalAppliesTo(row);
  const retrying = renewalApplies && row.in_billing_retry;
  if (ms(row.expires_at) + renewalLeeway(row) > t) {
    return row.offer_discount_type === "FREE_TRIAL" ? "trialing" : "active";
  }
  if (renewalApplies && ms(row.grace_expires_at) > t) return "grace";
  return retrying ? "billing_retry" : "expired";
}

export const isLive = (row: AppStoreRow, now: Date): boolean =>
  isLiveStatus(appStoreStatus(row, now));

/** The date access ends (or ended) as things stand. */
export function accessEndsAt(row: AppStoreRow, now: Date): string {
  const status = appStoreStatus(row, now);
  if (status === "revoked") return row.revoked_at as string;
  if (status === "grace") return row.grace_expires_at as string;
  return row.expires_at;
}

/** The profile's `subscription_status` for an App Store state: Stripe's words, which every reader knows. */
export function profileStatus(status: AppStoreStatus): string {
  switch (status) {
    case "active":
      return "active";
    case "trialing":
      return "trialing";
    case "grace":
      return "past_due";
    case "billing_retry":
      return "unpaid";
    case "expired":
    case "revoked":
      return "canceled";
  }
}

const TIER_RANK: Record<AppStorePlan, number> = { coach: 1, coach_pro: 2, team: 1 };
export const tierRank = (plan: AppStorePlan): number => TIER_RANK[plan];

/** The live row that wins: Production over Sandbox, then the higher plan, then the later end. */
export function pickLive(rows: AppStoreRow[], now: Date): AppStoreRow | null {
  const live = rows.filter((r) => isLive(r, now));
  live.sort(
    (a, b) =>
      Number(b.environment === "Production") - Number(a.environment === "Production") ||
      tierRank(planInForce(b, now)) - tierRank(planInForce(a, now)) ||
      ms(b.expires_at) - ms(a.expires_at),
  );
  return live[0] ?? null;
}

export interface SignedTransaction {
  transactionId: string;
  originalTransactionId: string;
  environment: AppStoreEnvironment;
  productId: string;
  plan: AppStorePlan;
  accountToken: string | null;
  purchasedAt: number;
  expiresAt: number;
  revokedAt: number | null;
  isUpgraded: boolean;
  offerType: number | null;
  offerIdentifier: string | null;
  offerDiscountType: string | null;
  signedAt: number;
  priceMilliunits: number | null;
  currency: string | null;
}

export interface SignedRenewal {
  originalTransactionId: string;
  environment: AppStoreEnvironment;
  autoRenew: boolean;
  nextProductId: string | null;
  inBillingRetry: boolean;
  graceExpiresAt: number | null;
  signedAt: number;
}

const iso = (t: number): string => new Date(t).toISOString();

/**
 * Whether `tx` should replace what the row holds. The same transaction: the
 * newer signature. A different one: the later purchase, so a refund of an
 * earlier period (signed today) never replaces the period being paid for, and
 * an early renewal never outranks an upgrade bought after it. `isUpgraded`
 * transactions were replaced by another one and never win. `authoritative`
 * (Apple's status endpoint names it as the latest) wins unless it is older news.
 */
export function transactionWins(
  row: AppStoreRow,
  tx: SignedTransaction,
  opts: { authoritative?: boolean } = {},
): boolean {
  if (tx.transactionId === row.transaction_id || opts.authoritative) {
    return tx.signedAt >= ms(row.transaction_signed_at);
  }
  if (tx.isUpgraded) return false;
  if (boughtAtOf(tx) !== boughtAt(row)) return boughtAtOf(tx) > boughtAt(row);
  return tx.signedAt > ms(row.transaction_signed_at);
}

/** The row's fields after taking `tx`; `row` is what it replaces, if anything. */
export function transactionFields(tx: SignedTransaction, row: AppStoreRow | null, now: Date) {
  const same = row?.transaction_id === tx.transactionId;
  const startsLater = tx.purchasedAt > now.getTime();
  return {
    first_signed_at: iso(same ? Math.min(ms(row.first_signed_at), tx.signedAt) : tx.signedAt),
    previous_plan: same
      ? row.previous_plan
      : row && startsLater && isLive(row, now)
        ? planInForce(row, now)
        : null,
    account_token: tx.accountToken,
    product_id: tx.productId,
    plan: tx.plan,
    transaction_id: tx.transactionId,
    purchased_at: iso(tx.purchasedAt),
    expires_at: iso(tx.expiresAt),
    revoked_at: tx.revokedAt === null ? null : iso(tx.revokedAt),
    offer_type: tx.offerType,
    offer_identifier: tx.offerIdentifier,
    offer_discount_type: tx.offerDiscountType,
    transaction_signed_at: iso(tx.signedAt),
  };
}

export function renewalFields(renewal: SignedRenewal) {
  return {
    auto_renew: renewal.autoRenew,
    next_product_id: renewal.nextProductId,
    in_billing_retry: renewal.inBillingRetry,
    grace_expires_at: renewal.graceExpiresAt === null ? null : iso(renewal.graceExpiresAt),
    renewal_signed_at: iso(renewal.signedAt),
  };
}

export const renewalWins = (row: AppStoreRow, renewal: SignedRenewal): boolean =>
  renewal.signedAt >= ms(row.renewal_signed_at);

/**
 * Who a subscription belongs to after `tx` (PRD §6.8 B 5): the Gradus account
 * the newest purchase names, when it still exists. Restoring never moves it,
 * because a restored transaction still names the account that bought it. Only
 * a purchase that names nobody goes to whoever reports it, if it is unclaimed.
 */
export function ownerAfter(input: {
  currentOwner: string | null;
  /** The transaction is (now) the newest one the row holds. */
  isNewest: boolean;
  tokenUser: string | null;
  reporter: string | null;
}): string | null {
  if (input.isNewest && input.tokenUser) return input.tokenUser;
  return input.currentOwner ?? input.tokenUser ?? input.reporter;
}
