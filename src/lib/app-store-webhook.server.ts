/**
 * Subscription notifications from the App Store (PRD decision #70, §6.8 B 6,
 * 7). `handleAppStoreNotification` has already verified the outer payload and
 * the bundle; the transaction and renewal info inside are signed separately
 * and verified here. Recording is idempotent, so a redelivery needs no
 * receipt; a thrown error answers 500 and Apple sends it again.
 */
import type { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { AppStoreDeps } from "./app-store-notifications.server";
import type { SignedTransaction } from "./app-store-state";
import {
  recordAppStoreData,
  verifyRenewalInfo,
  verifySubscriptionTransaction,
} from "./app-store-subscriptions.server";
import { refreshFromApple } from "./app-store-sync.server";

type Admin = typeof supabaseAdmin;

export interface SubscriptionNotification {
  type: string;
  subtype: string | null;
  uuid: string;
  environment: string | null;
  signedTransactionInfo: string | null;
  signedRenewalInfo: string | null;
}

/** Money went back, or the plan changed: which period is in force is Apple's to say. */
const SETTLE_WITH_APPLE = new Set([
  "REFUND",
  "REFUND_REVERSED",
  "REVOKE",
  "DID_CHANGE_RENEWAL_PREF",
  "OFFER_REDEEMED",
]);

/** True when it was recorded; false when it is not about a plan this server sells. */
export async function applySubscriptionNotification(
  admin: Admin,
  notification: SubscriptionNotification,
  deps: AppStoreDeps = {},
): Promise<boolean> {
  const transaction = notification.signedTransactionInfo
    ? await verifySubscriptionTransaction(notification.signedTransactionInfo, deps)
    : null;
  // A transaction that is not ours makes the renewal info beside it not ours either.
  if (notification.signedTransactionInfo && !transaction) return false;
  const renewal = notification.signedRenewalInfo
    ? await verifyRenewalInfo(notification.signedRenewalInfo, deps)
    : null;
  const environment = transaction?.environment ?? renewal?.environment;
  if (!environment || (notification.environment && notification.environment !== environment)) {
    console.error("[app-store] subscription data does not match its notification");
    return false;
  }
  const recorded = await recordAppStoreData(admin, { transaction, renewal, reporter: null }, deps);
  if (!recorded) return false;
  if (SETTLE_WITH_APPLE.has(notification.type)) await refreshFromApple(admin, recorded.row, deps);
  await audit(admin, notification, transaction, recorded.owner);
  return true;
}

/** One `billing_events` row per notification, as the Stripe webhook keeps. Never fails the webhook. */
async function audit(
  admin: Admin,
  notification: SubscriptionNotification,
  transaction: SignedTransaction | null,
  userId: string | null,
): Promise<void> {
  // Only these say money moved; the others repeat the price of the period they are about.
  const charged = notification.type === "SUBSCRIBED" || notification.type === "DID_RENEW";
  const price = transaction?.priceMilliunits;
  const { error } = await admin.from("billing_events").insert({
    user_id: userId,
    stripe_event_id: `apple_${notification.uuid}`,
    event_type: ["app_store", notification.type, notification.subtype]
      .filter(Boolean)
      .join(".")
      .toLowerCase(),
    amount_cents: charged && typeof price === "number" ? Math.round(price / 10) : null,
    currency: transaction?.currency?.toLowerCase() ?? null,
    period_start: transaction ? new Date(transaction.purchasedAt).toISOString() : null,
    period_end: transaction ? new Date(transaction.expiresAt).toISOString() : null,
    environment: transaction?.environment === "Production" ? "live" : "sandbox",
    payload: {
      provider: "app_store",
      product_id: transaction?.productId ?? null,
      original_transaction_id: transaction?.originalTransactionId ?? null,
    },
  });
  if (error && (error as { code?: string }).code !== "23505") {
    console.error("[app-store] billing_events insert failed", error);
  }
}
