/**
 * Pure rules for a Google Play subscription (Android PRD §6.8 B 5, 6, 7):
 * what Google's `subscriptionsv2.get` answer means, what a stored row means
 * right now, which of several wins, and when a newer read replaces an older
 * one. No I/O, so every state in the PRD's table has a direct test.
 */
import { FOUNDING_PRO_TRIAL_OFFER_ID, planForPlayProduct, type PlayPlan } from "./play-products";
import type { DisplacedWeb, ProjectedColumns } from "./app-store-state";
import { tierRank } from "./app-store-state";

export type PlayEnvironment = "Production" | "Test";

export interface PlayRow {
  purchase_token: string;
  linked_purchase_token: string | null;
  superseded_by: string | null;
  environment: PlayEnvironment;
  user_id: string | null;
  account_token: string | null;
  product_id: string;
  base_plan_id: string | null;
  offer_id: string | null;
  plan: PlayPlan;
  next_product_id: string | null;
  subscription_state: string;
  started_at: string | null;
  expires_at: string | null;
  auto_renew: boolean | null;
  trialing: boolean;
  acknowledged: boolean;
  refused_at: string | null;
  refusal_reason: "wrong_role" | "charging_elsewhere" | "duplicate_play" | null;
  refund_revoked_at: string | null;
  expired_purchase_token: string | null;
  expired_account_token: string | null;
  replaced_at: string | null;
  revoked_at: string | null;
  latest_order_id: string | null;
  fetched_at: string;
  projected: boolean;
  projected_columns: ProjectedColumns | null;
  displaced_web: DisplacedWeb | null;
  prior_entitlement: string | null;
  version: number;
  checked_at: string | null;
  created_at?: string;
}

export type PlayStatus =
  "active" | "trialing" | "grace" | "on_hold" | "paused" | "pending" | "expired" | "revoked";

const ms = (iso: string | null | undefined): number => (iso ? new Date(iso).getTime() : 0);
const iso = (t: number): string => new Date(t).toISOString();

/** Google's states, as `subscriptionsv2.get` spells them. */
export const PLAY_STATE = {
  pending: "SUBSCRIPTION_STATE_PENDING",
  active: "SUBSCRIPTION_STATE_ACTIVE",
  paused: "SUBSCRIPTION_STATE_PAUSED",
  grace: "SUBSCRIPTION_STATE_IN_GRACE_PERIOD",
  onHold: "SUBSCRIPTION_STATE_ON_HOLD",
  canceled: "SUBSCRIPTION_STATE_CANCELED",
  expired: "SUBSCRIPTION_STATE_EXPIRED",
  pendingCanceled: "SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED",
} as const;

/**
 * Google renews on time and tells us at once, but the news can reach us a
 * little late. A renewing real plan is not cut off for that. Test months last
 * minutes, so they get none.
 */
export const RENEWAL_LEEWAY_MS = 60 * 60 * 1000;

/**
 * How long a token replaced by a plan change keeps access while the new
 * token has not been recorded yet (§6.8 B 5). The reconcile job settles it
 * long before this runs out; the cap only stops a lost replacement from
 * giving access forever.
 */
export const REPLACEMENT_HOLD_MS = 48 * 60 * 60 * 1000;

/** The longest a founding free trial can run; a Coach Pro period under it with the founding offer is the trial. */
const FOUNDING_TRIAL_MAX_MS = 93 * 24 * 60 * 60 * 1000;

const LIVE: ReadonlySet<PlayStatus> = new Set(["active", "trialing", "grace"]);
export const isLiveStatus = (status: PlayStatus): boolean => LIVE.has(status);

/** Rows that stand for a plan: a refusal or a token replaced by a newer one never does. */
export const counts = (row: PlayRow): boolean => !row.refused_at && !row.superseded_by;

export function renewalLeeway(row: PlayRow): number {
  return row.environment === "Production" && row.auto_renew !== false ? RENEWAL_LEEWAY_MS : 0;
}

export function playStatus(row: PlayRow, now: Date): PlayStatus {
  const t = now.getTime();
  if (row.revoked_at) return "revoked";
  const state = row.subscription_state;
  if (state === PLAY_STATE.pending || state === PLAY_STATE.pendingCanceled) return "pending";
  if (row.replaced_at && !row.superseded_by) {
    // Replaced by a plan change whose new token has not landed: not a lapse.
    return ms(row.replaced_at) + REPLACEMENT_HOLD_MS > t
      ? row.trialing
        ? "trialing"
        : "active"
      : "expired";
  }
  const running = ms(row.expires_at) + renewalLeeway(row) > t;
  switch (state) {
    case PLAY_STATE.active:
      return running ? (row.trialing ? "trialing" : "active") : "expired";
    case PLAY_STATE.canceled:
      return ms(row.expires_at) > t ? (row.trialing ? "trialing" : "active") : "expired";
    case PLAY_STATE.grace:
      // Google rolls expiryTime forward during grace; past it with no news the plan is on hold.
      return running ? "grace" : row.auto_renew === false ? "expired" : "on_hold";
    case PLAY_STATE.onHold:
      return "on_hold";
    case PLAY_STATE.paused:
      return "paused";
    default:
      return "expired";
  }
}

export const isLive = (row: PlayRow, now: Date): boolean =>
  counts(row) && isLiveStatus(playStatus(row, now));

/**
 * Google is still trying to take money (§6.8 B 4): live, or on hold / paused
 * with auto-renew still on. A recovery after a second purchase would bill twice.
 */
export function isCharging(row: PlayRow, now: Date): boolean {
  if (!counts(row)) return false;
  const status = playStatus(row, now);
  if (isLiveStatus(status)) return true;
  return (status === "on_hold" || status === "paused") && row.auto_renew !== false;
}

/** The date access ends (or ended) as things stand. */
export function accessEndsAt(row: PlayRow, now: Date): string {
  const status = playStatus(row, now);
  if (status === "revoked") return row.revoked_at as string;
  if (row.replaced_at && !row.superseded_by && isLiveStatus(status)) {
    return iso(ms(row.replaced_at) + REPLACEMENT_HOLD_MS);
  }
  return row.expires_at ?? row.fetched_at;
}

/** The profile's `subscription_status` for a Play state: Stripe's words, which every reader knows. */
export function profileStatus(status: PlayStatus): string {
  switch (status) {
    case "active":
      return "active";
    case "trialing":
      return "trialing";
    case "grace":
      return "past_due";
    case "on_hold":
    case "paused":
      return "unpaid";
    case "pending":
    case "expired":
    case "revoked":
      return "canceled";
  }
}

/** The live row that wins among Play rows: real over test, then the higher plan, then the later end. */
export function pickLive(rows: PlayRow[], now: Date): PlayRow | null {
  const live = rows.filter((r) => isLive(r, now));
  live.sort(
    (a, b) =>
      Number(b.environment === "Production") - Number(a.environment === "Production") ||
      tierRank(b.plan) - tierRank(a.plan) ||
      ms(b.expires_at) - ms(a.expires_at),
  );
  return live[0] ?? null;
}

/* ------------------------------------------------------ Google's answer */

/** What `subscriptionsv2.get` said, reduced to the fields the server uses (§6.8 D "Reading Google"). */
export interface PlaySubscription {
  state: string;
  productId: string;
  plan: PlayPlan;
  basePlanId: string | null;
  offerId: string | null;
  nextProductId: string | null;
  startedAt: number | null;
  expiresAt: number | null;
  autoRenew: boolean | null;
  trialing: boolean;
  acknowledged: boolean;
  test: boolean;
  /** `obfuscatedExternalAccountId`, lowercased; null when the purchase names nobody. */
  accountToken: string | null;
  linkedPurchaseToken: string | null;
  expiredPurchaseToken: string | null;
  expiredAccountToken: string | null;
  /** EXPIRED because a plan change replaced this token. */
  replacement: boolean;
  latestOrderId: string | null;
  regionCode: string | null;
}

interface LineItem {
  productId?: string;
  expiryTime?: string;
  autoRenewingPlan?: { autoRenewEnabled?: boolean };
  prepaidPlan?: unknown;
  offerDetails?: { basePlanId?: string; offerId?: string; offerTags?: string[] };
  offerPhase?: string;
  deferredItemReplacement?: { productId?: string };
  latestSuccessfulOrderId?: string;
}

export interface GoogleSubscriptionJson {
  subscriptionState?: string;
  lineItems?: LineItem[];
  linkedPurchaseToken?: string;
  externalAccountIdentifiers?: { obfuscatedExternalAccountId?: string };
  outOfAppPurchaseContext?: {
    expiredPurchaseToken?: string;
    expiredExternalAccountIdentifiers?: {
      obfuscatedExternalAccountId?: string;
      obfuscatedAccountId?: string;
    };
  };
  acknowledgementState?: string;
  testPurchase?: unknown;
  startTime?: string;
  regionCode?: string;
  canceledStateContext?: { replacementCancellation?: unknown };
  latestOrderId?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The account id the app set (`setObfuscatedAccountId`, the Gradus user id); anything else names nobody. */
export function accountTokenOf(value: string | null | undefined): string | null {
  const v = (value ?? "").trim().toLowerCase();
  return UUID.test(v) ? v : null;
}

/**
 * Reduce Google's answer. Null when it is not about a plan this server sells
 * (an unknown product, or no line item at all).
 */
export function parseSubscription(
  json: GoogleSubscriptionJson,
  now: Date,
): PlaySubscription | null {
  const items = (json.lineItems ?? []).filter((i) => typeof i.productId === "string");
  if (items.length === 0) return null;
  // The line item in force now: the one whose period still runs, earliest end
  // first (a deferred change lists the old plan ending and the new one after it).
  const sorted = [...items].sort((a, b) => ms(a.expiryTime) - ms(b.expiryTime));
  const inForce = sorted.find((i) => ms(i.expiryTime) > now.getTime()) ?? sorted[sorted.length - 1];
  const productId = inForce.productId as string;
  const plan = planForPlayProduct(productId);
  if (!plan) return null;
  const later = sorted.find((i) => i !== inForce && ms(i.expiryTime) > ms(inForce.expiryTime));
  const nextProductId =
    inForce.deferredItemReplacement?.productId ??
    (later && later.productId !== productId ? (later.productId as string) : null);
  const startedAt = json.startTime ? ms(json.startTime) : null;
  const expiresAt = inForce.expiryTime ? ms(inForce.expiryTime) : null;
  const offerId = inForce.offerDetails?.offerId ?? null;
  const phase = (inForce.offerPhase ?? "").toUpperCase();
  const trialing = phase
    ? phase.includes("TRIAL")
    : offerId === FOUNDING_PRO_TRIAL_OFFER_ID &&
      plan === "coach_pro" &&
      startedAt !== null &&
      expiresAt !== null &&
      expiresAt - startedAt <= FOUNDING_TRIAL_MAX_MS;
  const outOfApp = json.outOfAppPurchaseContext;
  return {
    state: json.subscriptionState ?? "SUBSCRIPTION_STATE_UNSPECIFIED",
    productId,
    plan,
    basePlanId: inForce.offerDetails?.basePlanId ?? null,
    offerId,
    nextProductId: nextProductId && nextProductId !== productId ? nextProductId : null,
    startedAt,
    expiresAt,
    autoRenew: inForce.autoRenewingPlan
      ? inForce.autoRenewingPlan.autoRenewEnabled !== false
      : inForce.prepaidPlan
        ? false
        : null,
    trialing,
    acknowledged: json.acknowledgementState === "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
    test: json.testPurchase !== undefined && json.testPurchase !== null,
    accountToken: accountTokenOf(json.externalAccountIdentifiers?.obfuscatedExternalAccountId),
    linkedPurchaseToken: json.linkedPurchaseToken ?? null,
    expiredPurchaseToken: outOfApp?.expiredPurchaseToken ?? null,
    expiredAccountToken: accountTokenOf(
      outOfApp?.expiredExternalAccountIdentifiers?.obfuscatedExternalAccountId ??
        outOfApp?.expiredExternalAccountIdentifiers?.obfuscatedAccountId,
    ),
    replacement:
      json.subscriptionState === PLAY_STATE.expired &&
      json.canceledStateContext?.replacementCancellation !== undefined,
    latestOrderId: json.latestOrderId ?? inForce.latestSuccessfulOrderId ?? null,
    regionCode: json.regionCode ?? null,
  };
}

/** Whether a read made at `fetchedAt` should replace what the row holds. */
export const readWins = (row: Pick<PlayRow, "fetched_at">, fetchedAt: Date): boolean =>
  fetchedAt.getTime() > ms(row.fetched_at);

/** The row's fields after taking `sub`, read at `fetchedAt`; `row` is what it replaces, if anything. */
export function subscriptionFields(
  sub: PlaySubscription,
  row: PlayRow | null,
  fetchedAt: Date,
  eventAt: Date | null = null,
) {
  const replacedAt = sub.replacement ? (row?.replaced_at ?? eventAt ?? fetchedAt) : null;
  return {
    environment: (sub.test ? "Test" : "Production") as PlayEnvironment,
    // Whoever the purchase names stays on record even when it names nobody now.
    account_token: sub.accountToken ?? row?.account_token ?? null,
    product_id: sub.productId,
    base_plan_id: sub.basePlanId,
    offer_id: sub.offerId ?? row?.offer_id ?? null,
    plan: sub.plan,
    next_product_id: sub.nextProductId,
    subscription_state: sub.state,
    started_at: sub.startedAt === null ? (row?.started_at ?? null) : iso(sub.startedAt),
    expires_at: sub.expiresAt === null ? (row?.expires_at ?? null) : iso(sub.expiresAt),
    auto_renew: sub.autoRenew,
    trialing: sub.trialing,
    acknowledged: sub.acknowledged || (row?.acknowledged ?? false),
    linked_purchase_token: sub.linkedPurchaseToken ?? row?.linked_purchase_token ?? null,
    // Google returns the out-of-app context only while unacknowledged: keep the first read.
    expired_purchase_token: row?.expired_purchase_token ?? sub.expiredPurchaseToken,
    expired_account_token: row?.expired_account_token ?? sub.expiredAccountToken,
    replaced_at: replacedAt instanceof Date ? replacedAt.toISOString() : replacedAt,
    latest_order_id: sub.latestOrderId ?? row?.latest_order_id ?? null,
    fetched_at: fetchedAt.toISOString(),
  };
}
