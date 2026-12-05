/**
 * App Store subscriptions (PRD decision #70, §6.8; milestone IAP2): record
 * what Apple signed, and put the winning plan on the buyer's profile.
 *
 * Two doors lead here: the app (`POST /me/app-store/transactions`) and
 * Apple's notifications (`handleAppStoreNotification`). Both verify Apple's
 * signature first (`verifyAppleJws`), both end in `recordAppStoreData`, and
 * order does not matter: see `app-store-state.ts` for which data wins.
 *
 * Access is read from the profile's billing columns everywhere, so after each
 * change the winning row is written there ("projected"), in the words the
 * Stripe sync uses. `app_store_subscriptions.projected` marks the row those
 * columns hold, which is how a Stripe state in them is told apart.
 */
import { z } from "zod";
import type { supabaseAdmin } from "@/integrations/supabase/client.server";
import { ApiError } from "./api/errors";
import { AppleSignedDataError, verifyAppleJws } from "./apple-signed-data.server";
import { acceptsSandbox, isCoachPlan, planForProduct, sandboxUnlocks } from "./app-store-products";
import {
  accessEndsAt,
  appStoreStatus,
  isLive,
  ownerAfter,
  pickLive,
  renewalFields,
  renewalWins,
  transactionFields,
  transactionWins,
  type AppStoreRow,
  type AppStoreStatus,
  type SignedRenewal,
  type SignedTransaction,
} from "./app-store-state";
import type { AppStoreDeps } from "./app-store-notifications.server";
import { dbError } from "./db-error";
import {
  storeAccountExists,
  fromAppStore,
  projectUser,
  releaseProfile,
  webPlanWinsStore,
} from "./store-projection.server";

type Admin = typeof supabaseAdmin;
// The generated types gain this table once Lovable applies the migration.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const table = (admin: Admin): any => (admin as any).from("app_store_subscriptions");

const DEFAULT_BUNDLE_ID = "training.gradus.app";
const bundleId = (env: NodeJS.ProcessEnv = process.env): string =>
  (env.APNS_BUNDLE_ID ?? "").trim() || DEFAULT_BUNDLE_ID;

export function isMissingAppStoreTable(error: { code?: string } | null | undefined): boolean {
  return error?.code === "42P01" || error?.code === "PGRST205";
}

function tableError(error: { code?: string; message?: string }): never {
  if (isMissingAppStoreTable(error)) {
    throw new ApiError({
      code: "unavailable",
      status: 503,
      message: "Purchases can't be recorded right now. Try again shortly.",
    });
  }
  dbError(error);
}

/* --------------------------------------------------------- verification */

const transactionSchema = z.object({
  transactionId: z.string().min(1).max(64),
  originalTransactionId: z.string().min(1).max(64),
  bundleId: z.string(),
  productId: z.string(),
  type: z.string(),
  environment: z.enum(["Production", "Sandbox"]),
  purchaseDate: z.number(),
  expiresDate: z.number(),
  signedDate: z.number(),
  revocationDate: z.number().nullish(),
  isUpgraded: z.boolean().nullish(),
  appAccountToken: z.string().uuid().nullish(),
  offerType: z.number().nullish(),
  offerIdentifier: z.string().nullish(),
  offerDiscountType: z.string().nullish(),
  price: z.number().nullish(),
  currency: z.string().nullish(),
});

const renewalSchema = z.object({
  originalTransactionId: z.string().min(1).max(64),
  environment: z.enum(["Production", "Sandbox"]),
  signedDate: z.number(),
  autoRenewStatus: z.number(),
  autoRenewProductId: z.string().nullish(),
  isInBillingRetryPeriod: z.boolean().nullish(),
  gracePeriodExpiresDate: z.number().nullish(),
});

/**
 * A verified subscription transaction for this app, or null when it is
 * genuine but not ours to record (another bundle, another product, Xcode's
 * local signing, Sandbox while that is switched off). Throws
 * `AppleSignedDataError` for anything Apple did not sign.
 */
export async function verifySubscriptionTransaction(
  jws: string,
  deps: AppStoreDeps = {},
): Promise<SignedTransaction | null> {
  const { payload } = await verifyAppleJws(jws, { roots: deps.roots, now: deps.now });
  const parsed = transactionSchema.safeParse(payload);
  if (!parsed.success) return null;
  const tx = parsed.data;
  if (tx.bundleId !== bundleId(deps.env)) return null;
  if (tx.type !== "Auto-Renewable Subscription") return null;
  if (tx.environment === "Sandbox" && !acceptsSandbox(deps.env)) return null;
  const plan = planForProduct(tx.productId);
  if (!plan) return null;
  return {
    transactionId: tx.transactionId,
    originalTransactionId: tx.originalTransactionId,
    environment: tx.environment,
    productId: tx.productId,
    plan,
    accountToken: tx.appAccountToken?.toLowerCase() ?? null,
    purchasedAt: tx.purchaseDate,
    expiresAt: tx.expiresDate,
    revokedAt: tx.revocationDate ?? null,
    isUpgraded: tx.isUpgraded ?? false,
    offerType: tx.offerType ?? null,
    offerIdentifier: tx.offerIdentifier ?? null,
    offerDiscountType: tx.offerDiscountType ?? null,
    signedAt: tx.signedDate,
    priceMilliunits: tx.price ?? null,
    currency: tx.currency ?? null,
  };
}

export async function verifyRenewalInfo(
  jws: string,
  deps: AppStoreDeps = {},
): Promise<SignedRenewal | null> {
  const { payload } = await verifyAppleJws(jws, { roots: deps.roots, now: deps.now });
  const parsed = renewalSchema.safeParse(payload);
  if (!parsed.success) return null;
  const r = parsed.data;
  return {
    originalTransactionId: r.originalTransactionId,
    environment: r.environment,
    autoRenew: r.autoRenewStatus === 1,
    nextProductId: r.autoRenewProductId ?? null,
    inBillingRetry: r.isInBillingRetryPeriod ?? false,
    graceExpiresAt: r.gracePeriodExpiresDate ?? null,
    signedAt: r.signedDate,
  };
}

/* ------------------------------------------------------------ recording */

async function readRow(
  admin: Admin,
  originalTransactionId: string,
  environment: string,
): Promise<AppStoreRow | null> {
  const res = await table(admin)
    .select("*")
    .eq("original_transaction_id", originalTransactionId)
    .eq("environment", environment)
    .maybeSingle();
  if (res.error) tableError(res.error);
  return (res.data as AppStoreRow | null) ?? null;
}

export async function rowsForUser(admin: Admin, userId: string): Promise<AppStoreRow[]> {
  const res = await table(admin).select("*").eq("user_id", userId);
  if (res.error) tableError(res.error);
  return (res.data ?? []) as AppStoreRow[];
}

/** The account a purchase names, when it still exists in the role the plan is for. */
async function accountForPlan(
  admin: Admin,
  userId: string | null,
  plan: SignedTransaction["plan"],
): Promise<string | null> {
  if (!userId) return null;
  const res = await admin
    .from(isCoachPlan(plan) ? "coach_profiles" : "parent_profiles")
    .select("id")
    .eq("user_id", userId)
    .maybeSingle();
  if (res.error) dbError(res.error);
  if (!res.data) return null;
  // A parent profile outlives an auth user deleted outside the app.
  return (await storeAccountExists(admin, userId)) ? userId : null;
}

export interface RecordResult {
  /** The account the subscription belongs to now; null while nobody has claimed it. */
  owner: string | null;
  row: AppStoreRow;
}

const MAX_WRITE_ATTEMPTS = 5;

/**
 * Store verified data for one subscription and refresh the profiles it
 * touches. `reporter` is the signed-in account that sent it (already checked
 * for the role), null for a notification. Null when there is nothing to
 * record: renewal info alone for a subscription we have never seen, or a
 * transaction that was upgraded away before we ever saw it.
 */
export async function recordAppStoreData(
  admin: Admin,
  input: {
    transaction: SignedTransaction | null;
    renewal: SignedRenewal | null;
    reporter: string | null;
    authoritative?: boolean;
  },
  deps: AppStoreDeps = {},
): Promise<RecordResult | null> {
  const { transaction, reporter } = input;
  const key = transaction ?? input.renewal;
  if (!key) return null;
  // Renewal info for another subscription is not this transaction's.
  const renewal =
    input.renewal &&
    input.renewal.originalTransactionId === key.originalTransactionId &&
    input.renewal.environment === key.environment
      ? input.renewal
      : null;
  const now = deps.now ?? new Date();
  const tokenUser = transaction
    ? await accountForPlan(admin, transaction.accountToken, transaction.plan)
    : null;

  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
    const row = await readRow(admin, key.originalTransactionId, key.environment);
    if (!row) {
      if (!transaction || transaction.isUpgraded) return null;
      const owner = ownerAfter({ currentOwner: null, isNewest: true, tokenUser, reporter });
      const ins = await table(admin)
        .insert({
          original_transaction_id: transaction.originalTransactionId,
          environment: transaction.environment,
          user_id: owner,
          ...transactionFields(transaction, null, now),
          ...(renewal ? renewalFields(renewal) : {}),
          version: 1,
        })
        .select("*")
        .single();
      if (ins.error?.code === "23505") continue; // the other door got there first
      if (ins.error) tableError(ins.error);
      if (owner) await projectUser(admin, owner, deps);
      return { owner, row: ins.data as AppStoreRow };
    }

    const takeTransaction =
      !!transaction && transactionWins(row, transaction, { authoritative: input.authoritative });
    const takeRenewal = !!renewal && renewalWins(row, renewal);
    // An owner whose account is gone (removed outside deleteAuthUser, so the
    // row was never unbound) holds nothing: the row is free to move.
    // (Only a transaction can move the row, so only then is it checked.)
    const currentOwner =
      transaction && row.user_id && !(await storeAccountExists(admin, row.user_id))
        ? null
        : row.user_id;
    const owner = transaction
      ? ownerAfter({
          currentOwner,
          isNewest: takeTransaction || transaction.transactionId === row.transaction_id,
          tokenUser,
          reporter,
        })
      : row.user_id;
    const moved = owner !== row.user_id;
    if (!takeTransaction && !takeRenewal && !moved) {
      // Nothing new; still refresh, so a profile write that failed last time heals.
      if (owner) await projectUser(admin, owner, deps);
      return { owner, row };
    }
    // The old account first: a failure here is retried with the row unmoved.
    // A gone account is skipped: a coach's profile no longer names it, and
    // a parent's orphaned profile is left as is (it can't sign in).
    if (moved && currentOwner && row.projected) {
      await releaseProfile(admin, currentOwner, fromAppStore(row, now), deps);
      const again = await readRow(admin, key.originalTransactionId, key.environment);
      // Still shown there (a write got in between): decide again.
      if (!again || again.projected) continue;
      if (again.version !== row.version) {
        // Only the release's own unmarking is expected; anything else decides again.
        if (again.version !== row.version + 1) continue;
        row.version = again.version;
      }
    }
    const upd = await table(admin)
      .update({
        ...(takeTransaction ? transactionFields(transaction, row, now) : {}),
        ...(takeRenewal ? renewalFields(renewal) : {}),
        user_id: owner,
        ...(moved
          ? {
              projected: false,
              projected_columns: null,
              displaced_web: null,
              prior_entitlement: null,
            }
          : {}),
        version: row.version + 1,
        updated_at: now.toISOString(),
      })
      .eq("original_transaction_id", row.original_transaction_id)
      .eq("environment", row.environment)
      .eq("version", row.version)
      .select("*");
    if (upd.error) tableError(upd.error);
    const written = ((upd.data ?? []) as AppStoreRow[])[0];
    if (!written) {
      // Someone else wrote first. Undo a release that turned out wrong, then read again.
      if (moved && row.user_id) await projectUser(admin, row.user_id, deps);
      continue;
    }
    if (owner) await projectUser(admin, owner, deps);
    return { owner, row: written };
  }
  throw new Error("app_store_subscriptions: too much contention");
}

/* ----------------------------------------------------------- projection */

// The decision itself is store-agnostic (store-projection.server.ts); the
// names below stay for the callers and tests that grew up with the App Store.
export type { BillingProfile } from "./store-projection.server";
export { fallbackEntitlement, projectUser, webPlanLive } from "./store-projection.server";

/** A live web plan beats this App Store row (PRD §6.8 B 4, 8). */
export function webPlanWins(
  web: { tier: string | null; environment: string | null },
  row: AppStoreRow,
  now: Date,
): boolean {
  return webPlanWinsStore(web, fromAppStore(row, now));
}

/* -------------------------------------------------- the app's door (API) */

export const recordTransactionsInput = z.object({
  /** StoreKit's `jwsRepresentation`, untouched, newest first or in any order. */
  signedTransactions: z.array(z.string().min(1).max(16_384)).min(1).max(20),
});

export type TransactionOutcome =
  /** Recorded; this account has it and it gives access now. */
  | "active"
  /** Recorded; it gives no access any more. */
  | "ended"
  /** It belongs to another Gradus account. */
  | "other_account"
  /** A coach plan on a parent account, or the reverse. */
  | "wrong_role"
  /** Genuine, but not a plan this server records. */
  | "ignored"
  /** Apple did not sign it. */
  | "invalid";

export interface RecordTransactionsResult {
  results: {
    transactionId: string | null;
    productId: string | null;
    outcome: TransactionOutcome;
  }[];
}

/**
 * `POST /me/app-store/transactions`. Every item is judged on its own and
 * every outcome is final, so the app can finish the StoreKit transaction;
 * only a thrown error (the network, the database) means "send it again".
 */
export async function recordTransactions(
  admin: Admin,
  userId: string,
  input: z.infer<typeof recordTransactionsInput>,
  deps: AppStoreDeps = {},
): Promise<RecordTransactionsResult> {
  const [coach, parent] = await Promise.all([
    admin.from("coach_profiles").select("id, is_test").eq("user_id", userId).maybeSingle(),
    admin.from("parent_profiles").select("id, is_test").eq("user_id", userId).maybeSingle(),
  ]);
  if (coach.error) dbError(coach.error);
  if (parent.error) dbError(parent.error);
  if (!coach.data && !parent.data) {
    throw new ApiError({
      code: "wrong_role",
      status: 403,
      message: "Plans are for coaches and parents.",
    });
  }

  const results: RecordTransactionsResult["results"] = [];
  for (const jws of Array.from(new Set(input.signedTransactions))) {
    let tx: SignedTransaction | null;
    try {
      tx = await verifySubscriptionTransaction(jws, deps);
    } catch (err) {
      if (!(err instanceof AppleSignedDataError)) throw err;
      console.error("[app-store] transaction refused", err.reason);
      results.push({ transactionId: null, productId: null, outcome: "invalid" });
      continue;
    }
    if (!tx) {
      results.push({ transactionId: null, productId: null, outcome: "ignored" });
      continue;
    }
    const item = { transactionId: tx.transactionId, productId: tx.productId };
    if (isCoachPlan(tx.plan) ? !coach.data : !parent.data) {
      results.push({ ...item, outcome: "wrong_role" });
      continue;
    }
    // A free TestFlight purchase never unlocks a real account (§6.8 C).
    const reporter = (isCoachPlan(tx.plan) ? coach.data : parent.data) as { is_test?: boolean };
    if (tx.environment === "Sandbox" && !sandboxUnlocks(reporter, deps.env)) {
      results.push({ ...item, outcome: "ignored" });
      continue;
    }
    const recorded = await recordAppStoreData(
      admin,
      { transaction: tx, renewal: null, reporter: userId },
      deps,
    );
    if (!recorded) {
      results.push({ ...item, outcome: "ended" });
      continue;
    }
    if (recorded.owner !== userId) {
      results.push({ ...item, outcome: "other_account" });
      continue;
    }
    const live = isLive(recorded.row, deps.now ?? new Date());
    results.push({ ...item, outcome: live ? "active" : "ended" });
  }
  return { results };
}

/* --------------------------------------------------- what the app shows */

export interface AppStorePlanDTO {
  productId: string;
  status: AppStoreStatus;
  /** When access ends (or ended) as things stand. */
  accessEndsAt: string;
  /** False once the person cancelled; access runs to `accessEndsAt`. */
  autoRenew: boolean;
  /** Set when the next renewal changes plan or period. */
  nextProductId: string | null;
  sandbox: boolean;
  /** Access comes from this plan; false when a web plan is the one in force. */
  inForce: boolean;
  /** A web plan is paid as well and waits to take over: the web must still let them cancel it. */
  webPlanParked: boolean;
}

/**
 * The caller's App Store plan for these plans, live or in billing retry; null
 * when there is none, including before the migration is applied (so a billing
 * read can never fail because of it).
 */
/**
 * The rows that can stand for a plan this person has: a Sandbox row on an
 * account it never unlocks (§6.8 C) is dropped, so no guard, notice or
 * screen treats a free TestFlight purchase on a real account as a paid plan.
 * Reads the profile only when a Sandbox row is there.
 */
export async function rowsThatCount(
  admin: Admin,
  userId: string,
  role: "coach" | "parent",
  rows: AppStoreRow[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<AppStoreRow[]> {
  if (!rows.some((r) => r.environment === "Sandbox")) return rows;
  let profile: { is_test?: boolean | null } = {};
  if ((env.APPLE_IAP_ACCEPT_SANDBOX ?? "").trim() !== "true") {
    const res = await admin
      .from(role === "coach" ? "coach_profiles" : "parent_profiles")
      .select("is_test")
      .eq("user_id", userId)
      .maybeSingle();
    if (res.error) dbError(res.error);
    profile = (res.data as { is_test?: boolean | null } | null) ?? {};
  }
  return sandboxUnlocks(profile, env) ? rows : rows.filter((r) => r.environment !== "Sandbox");
}

export async function appStorePlan(
  admin: Admin,
  userId: string,
  kind: "coach" | "team",
  now: Date = new Date(),
): Promise<AppStorePlanDTO | null> {
  const res = await table(admin).select("*").eq("user_id", userId);
  if (res.error) {
    if (!isMissingAppStoreTable(res.error))
      console.error("[app-store] plan read failed", res.error);
    return null;
  }
  const rows = await rowsThatCount(
    admin,
    userId,
    kind === "team" ? "parent" : "coach",
    ((res.data ?? []) as AppStoreRow[]).filter((r) =>
      kind === "team" ? r.plan === "team" : isCoachPlan(r.plan),
    ),
  );
  const row =
    pickLive(rows, now) ?? rows.find((r) => appStoreStatus(r, now) === "billing_retry") ?? null;
  if (!row) return null;
  const autoRenew = row.auto_renew !== false;
  return {
    productId: row.product_id,
    status: appStoreStatus(row, now),
    accessEndsAt: accessEndsAt(row, now),
    autoRenew,
    nextProductId:
      autoRenew && row.next_product_id && row.next_product_id !== row.product_id
        ? row.next_product_id
        : null,
    sandbox: row.environment === "Sandbox",
    inForce: row.projected,
    webPlanParked: row.projected && !!row.displaced_web,
  };
}
