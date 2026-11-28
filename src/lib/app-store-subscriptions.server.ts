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
  planInForce,
  profileStatus,
  renewalFields,
  renewalLeeway,
  renewalWins,
  tierRank,
  transactionFields,
  transactionWins,
  type AppStoreRow,
  type AppStoreStatus,
  type DisplacedWeb,
  type ProjectedColumns,
  type SignedRenewal,
  type SignedTransaction,
} from "./app-store-state";
import type { AppStoreDeps } from "./app-store-notifications.server";
import { inBackground } from "./background";
import { dbError } from "./db-error";
import { notifyUsers } from "./push-notify.server";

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
  return res.data ? userId : null;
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
    const owner = transaction
      ? ownerAfter({
          currentOwner: row.user_id,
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
    if (moved && row.user_id && row.projected) {
      await releaseProfile(admin, row.user_id, row, deps);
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

type Role = "coach" | "parent";
const ROLE_TABLE = { coach: "coach_profiles", parent: "parent_profiles" } as const;
const ROLE_COLUMNS: Record<Role, string> = {
  coach:
    "id, is_test, entitlement, organization_id, subscription_tier, subscription_status, subscription_environment, stripe_subscription_id, trial_ends_at, current_period_end, founding_coach, founding_pro_trial_used, free_access_until",
  parent:
    "id, is_test, subscription_status, subscription_environment, stripe_subscription_id, current_period_end",
};

export interface BillingProfile {
  id: string;
  subscription_status: string | null;
  subscription_environment: string | null;
  stripe_subscription_id: string | null;
  current_period_end: string | null;
  is_test?: boolean | null;
  // Coaches only.
  entitlement?: string | null;
  organization_id?: string | null;
  subscription_tier?: string | null;
  trial_ends_at?: string | null;
  founding_coach?: boolean | null;
  founding_pro_trial_used?: boolean | null;
  free_access_until?: string | null;
}

const WEB_LIVE = ["active", "trialing", "past_due"];

async function readProfile(admin: Admin, userId: string, role: Role) {
  const res = await admin
    .from(ROLE_TABLE[role])
    .select(ROLE_COLUMNS[role])
    .eq("user_id", userId)
    .maybeSingle();
  if (res.error) dbError(res.error);
  return (res.data as unknown as BillingProfile | null) ?? null;
}

const sameValue = (a: unknown, b: unknown): boolean => {
  const x = a ?? null;
  const y = b ?? null;
  if (x === y) return true;
  return (
    typeof x === "string" &&
    typeof y === "string" &&
    /^\d{4}-/.test(x) &&
    /^\d{4}-/.test(y) &&
    Date.parse(x) === Date.parse(y)
  );
};

const shown = (profile: BillingProfile): ProjectedColumns => ({
  subscription_status: profile.subscription_status ?? null,
  subscription_tier: profile.subscription_tier ?? null,
  current_period_end: profile.current_period_end ?? null,
});

/** The columns still read exactly what this row's projection wrote. */
function holds(profile: BillingProfile, row: AppStoreRow): boolean {
  const wrote = row.projected_columns;
  if (!row.projected || !wrote) return false;
  const reads = shown(profile);
  return (Object.keys(reads) as (keyof ProjectedColumns)[]).every((k) =>
    sameValue(reads[k], wrote[k]),
  );
}

/** A plan bought on the web that is live in these columns. */
export function webPlanLive(profile: BillingProfile, role: Role, now: Date): boolean {
  if (!profile.stripe_subscription_id) return false;
  if (WEB_LIVE.includes(profile.subscription_status ?? "")) return true;
  // A cancelled web Team plan runs to its period end (`teamPlanActiveFrom`).
  return (
    role === "parent" &&
    profile.subscription_status === "canceled" &&
    !!profile.current_period_end &&
    new Date(profile.current_period_end) > now
  );
}

/** A live web plan beats this App Store row (PRD §6.8 B 4, 8). */
export function webPlanWins(
  web: { tier: string | null; environment: string | null },
  row: AppStoreRow,
  now: Date,
): boolean {
  const webReal = web.environment !== "sandbox";
  const appleReal = row.environment === "Production";
  if (webReal !== appleReal) return webReal;
  return (web.tier === "coach_pro" ? 2 : 1) >= tierRank(planInForce(row, now));
}

/** What a coach falls back to when paid access ends (PRD §6.8 B 8). */
export function fallbackEntitlement(
  profile: Pick<BillingProfile, "founding_coach" | "free_access_until">,
  prior: string | null,
  now: Date,
): "promo_free" | "pending" {
  if (profile.founding_coach) return "promo_free";
  const until = profile.free_access_until;
  if (until) return new Date(until) > now ? "promo_free" : "pending";
  return prior === "promo_free" ? "promo_free" : "pending";
}

interface Mark {
  projected: boolean;
  projected_columns: ProjectedColumns | null;
  displaced_web: DisplacedWeb | null;
  prior_entitlement: string | null;
}

const UNMARKED: Mark = {
  projected: false,
  projected_columns: null,
  displaced_web: null,
  prior_entitlement: null,
};

const markOf = (row: AppStoreRow): Mark => ({
  projected: row.projected,
  projected_columns: row.projected_columns,
  displaced_web: row.displaced_web,
  prior_entitlement: row.prior_entitlement,
});

function sameMark(a: Mark, b: Mark): boolean {
  const sameColumns = (
    x: Record<string, unknown> | null | undefined,
    y: Record<string, unknown> | null | undefined,
  ) =>
    (!x && !y) ||
    (!!x &&
      !!y &&
      Array.from(new Set([...Object.keys(x), ...Object.keys(y)])).every((k) =>
        sameValue(x[k], y[k]),
      ));
  return (
    a.projected === b.projected &&
    a.prior_entitlement === b.prior_entitlement &&
    sameColumns(
      a.projected_columns as Record<string, unknown> | null,
      b.projected_columns as Record<string, unknown> | null,
    ) &&
    sameColumns(
      a.displaced_web as Record<string, unknown> | null,
      b.displaced_web as Record<string, unknown> | null,
    )
  );
}

/**
 * Write the profile and the marks together, only if every row and the billing
 * columns are still what was read (`commit_app_store_projection`). "retry"
 * when something (Stripe, a club change, another delivery) wrote first.
 */
async function commit(
  admin: Admin,
  userId: string,
  role: Role,
  profile: BillingProfile,
  rows: AppStoreRow[],
  patch: Record<string, unknown>,
  marks: Map<AppStoreRow, Mark>,
): Promise<Projection> {
  const current = profile as unknown as Record<string, unknown>;
  const differs = Object.entries(patch).some(([k, v]) => !sameValue(current[k], v));
  const changedMarks = rows.filter((r) => {
    const mark = marks.get(r);
    return !!mark && !sameMark(mark, markOf(r));
  });
  if (!differs && changedMarks.length === 0) return "same";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await (admin as any).rpc("commit_app_store_projection", {
    p_role: role,
    p_user_id: userId,
    p_expected: {
      ...shown(profile),
      entitlement: profile.entitlement ?? null,
      organization_id: profile.organization_id ?? null,
    },
    p_profile: patch,
    p_rows: rows.map((r) => ({
      original_transaction_id: r.original_transaction_id,
      environment: r.environment,
      version: r.version,
      mark: changedMarks.includes(r) ? marks.get(r) : null,
    })),
  });
  if (res.error) tableError(res.error);
  if (res.data !== true) return "retry";
  return differs ? "changed" : "same";
}

async function pushEntitlementChanged(admin: Admin, userId: string, deps: AppStoreDeps) {
  const notify = deps.notify ?? notifyUsers;
  await inBackground("push:entitlement", () =>
    notify(admin, [userId], {
      type: "entitlement",
      route: "settings/plan",
      silent: true,
      collapseId: `entitlement:${userId}`,
    }),
  );
}

/**
 * Put the winning plan on this user's profile. Safe to call at any time and
 * any number of times; does nothing for someone with no App Store rows.
 * Throws when it cannot settle, so Apple, the app or the sweep tries again.
 */
export async function projectUser(
  admin: Admin,
  userId: string,
  deps: AppStoreDeps = {},
): Promise<void> {
  let changed = false;
  let settled = false;
  for (let pass = 0; pass < MAX_WRITE_ATTEMPTS && !settled; pass += 1) {
    const rows = await rowsForUser(admin, userId);
    if (rows.length === 0) break;
    const coachRows = rows.filter((r) => isCoachPlan(r.plan));
    const teamRows = rows.filter((r) => r.plan === "team");
    const coach = await projectRole(admin, userId, "coach", coachRows, deps);
    const parent = await projectRole(admin, userId, "parent", teamRows, deps);
    changed = changed || coach === "changed" || parent === "changed";
    settled = coach === "same" && parent === "same";
  }
  if (changed) await pushEntitlementChanged(admin, userId, deps);
  if (!settled && (await rowsForUser(admin, userId)).length > 0) {
    throw new Error("app_store_subscriptions: the profile kept changing");
  }
}

type Projection = "changed" | "same" | "retry";

async function projectRole(
  admin: Admin,
  userId: string,
  role: Role,
  rows: AppStoreRow[],
  deps: AppStoreDeps,
): Promise<Projection> {
  if (rows.length === 0) return "same";
  const now = deps.now ?? new Date();
  const profile = await readProfile(admin, userId, role);
  if (!profile) return "same";

  const held = rows.find((r) => holds(profile, r)) ?? null;
  // A Sandbox plan unlocks only a test account unless switched on for all (§6.8 C).
  const unlocks = sandboxUnlocks(profile, deps.env);
  const live = pickLive(
    rows.filter((r) => r.environment !== "Sandbox" || unlocks),
    now,
  );
  const webLive = !held && webPlanLive(profile, role, now);
  const marks = new Map<AppStoreRow, Mark>(rows.map((r) => [r, UNMARKED]));

  if (live) {
    const tier = role === "coach" ? (profile.subscription_tier ?? null) : "team";
    if (
      webLive &&
      webPlanWins({ tier, environment: profile.subscription_environment }, live, now)
    ) {
      // Both are paying. Nothing is cancelled silently; the web plan stays in force.
      console.error("[app-store] paying on the web and through Apple", role, profile.id);
      return commit(admin, userId, role, profile, rows, {}, marks);
    }
    const { patch, mark } = liveDecision(role, profile, live, { held, webLive }, now);
    marks.set(live, mark);
    return commit(admin, userId, role, profile, rows, patch, marks);
  }

  // Nothing live. End what these columns show, if it is ours to end.
  const patch = held ? await endedPatch(admin, userId, role, profile, held, deps, now) : {};
  return commit(admin, userId, role, profile, rows, patch, marks);
}

function liveDecision(
  role: Role,
  profile: BillingProfile,
  live: AppStoreRow,
  before: { held: AppStoreRow | null; webLive: boolean },
  now: Date,
): { patch: Record<string, unknown>; mark: Mark } {
  const status = appStoreStatus(live, now);
  const end = accessEndsAt(live, now);
  const columns: ProjectedColumns = {
    subscription_status: profileStatus(status),
    subscription_tier: role === "coach" ? planInForce(live, now) : null,
    // Team readers end access at `current_period_end` to the second, so a plan
    // about to renew shows the end of its leeway. Coach readers don't look.
    current_period_end:
      role === "parent" && status !== "grace"
        ? new Date(Date.parse(end) + renewalLeeway(live)).toISOString()
        : end,
  };
  const patch: Record<string, unknown> =
    role === "coach"
      ? { ...columns, trial_ends_at: status === "trialing" ? live.expires_at : null }
      : {
          subscription_status: columns.subscription_status,
          current_period_end: columns.current_period_end,
        };
  const { held } = before;
  let prior = held?.prior_entitlement ?? null;
  if (role === "coach") {
    // A club seat is never replaced; the effective tier already puts it first.
    const clubSeat = profile.entitlement === "club_covered" && !!profile.organization_id;
    if (!clubSeat) {
      patch.entitlement = "paid";
      if (profile.entitlement === "promo_free") prior = "promo_free";
    }
    if (
      live.offer_type === 3 &&
      live.offer_discount_type === "FREE_TRIAL" &&
      live.plan === "coach_pro" &&
      live.environment === "Production" &&
      profile.founding_coach &&
      !profile.founding_pro_trial_used
    ) {
      patch.founding_pro_trial_used = true;
      patch.founding_pro_trial_started_at = live.purchased_at;
    }
  }
  return {
    patch,
    mark: {
      projected: true,
      projected_columns: columns,
      displaced_web: before.webLive
        ? { ...shown(profile), trial_ends_at: profile.trial_ends_at ?? null }
        : (held?.displaced_web ?? null),
      prior_entitlement: prior,
    },
  };
}

async function endedPatch(
  admin: Admin,
  userId: string,
  role: Role,
  profile: BillingProfile,
  held: AppStoreRow,
  deps: AppStoreDeps,
  now: Date,
): Promise<Record<string, unknown>> {
  // A web plan this one took the columns from: Stripe says whether it still
  // runs. No answer throws, and the Apple plan stays shown until there is one.
  const web = held.displaced_web
    ? await (deps.readWebPlan ?? readWebPlan)(admin, userId, role, profile)
    : null;
  if (web) {
    return role === "coach"
      ? { ...web }
      : {
          subscription_status: web.subscription_status,
          current_period_end: web.current_period_end,
        };
  }
  const patch: Record<string, unknown> = {
    subscription_status: profileStatus(appStoreStatus(held, now)),
    current_period_end: accessEndsAt(held, now),
  };
  if (role === "coach") {
    patch.subscription_tier = null;
    patch.trial_ends_at = null;
    if (profile.entitlement === "paid") {
      patch.entitlement = fallbackEntitlement(profile, held.prior_entitlement, now);
    }
  }
  return patch;
}

/** A subscription moves to another account: the old profile stops showing it, if it does. */
async function releaseProfile(admin: Admin, userId: string, row: AppStoreRow, deps: AppStoreDeps) {
  const role: Role = isCoachPlan(row.plan) ? "coach" : "parent";
  const now = deps.now ?? new Date();
  const profile = await readProfile(admin, userId, role);
  if (!profile) return;
  if (!holds(profile, row)) {
    // Something else already wrote those columns; only the mark goes.
    await commit(admin, userId, role, profile, [row], {}, new Map([[row, UNMARKED]]));
    return;
  }
  const ended: AppStoreRow = { ...row, revoked_at: row.revoked_at ?? now.toISOString() };
  const patch = await endedPatch(admin, userId, role, profile, ended, deps, now);
  // Unmarking bumps the row's version, so the caller reads it again before moving it.
  const result = await commit(
    admin,
    userId,
    role,
    profile,
    [row],
    patch,
    new Map([[row, UNMARKED]]),
  );
  if (result === "changed") await pushEntitlementChanged(admin, userId, deps);
}

/**
 * The web plan on file, as Stripe has it now, in the profile's columns; null
 * when it is over. Throws when Stripe cannot be asked.
 */
async function readWebPlan(
  _admin: Admin,
  _userId: string,
  role: Role,
  profile: { stripe_subscription_id: string | null; subscription_environment: string | null },
): Promise<DisplacedWeb | null> {
  const id = profile.stripe_subscription_id;
  const environment = profile.subscription_environment;
  if (!id || (environment !== "live" && environment !== "sandbox")) return null;
  const { createStripeClient } = await import("./stripe.server");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let sub: any;
  try {
    sub = await createStripeClient(environment).subscriptions.retrieve(id);
  } catch (err) {
    if ((err as { code?: string }).code === "resource_missing") return null;
    throw err;
  }
  if (!WEB_LIVE.includes(sub.status)) return null;
  const { coachPlanColumns } = await import("./coach-subscription-sync.server");
  const columns = coachPlanColumns(sub);
  return role === "coach" ? columns : { ...columns, subscription_tier: null, trial_ends_at: null };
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
  role: Role,
  rows: AppStoreRow[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<AppStoreRow[]> {
  if (!rows.some((r) => r.environment === "Sandbox")) return rows;
  let profile: { is_test?: boolean | null } = {};
  if ((env.APPLE_IAP_ACCEPT_SANDBOX ?? "").trim() !== "true") {
    const res = await admin
      .from(ROLE_TABLE[role])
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
