/**
 * The store-agnostic projection (Android PRD §6.8 D "Precedence and
 * one-plan-per-person"; iOS PRD §6.8 B 7, 8): put the winning paid plan on a
 * person's profile, whichever store sold it.
 *
 * Both stores keep their own rows (`app_store_subscriptions`,
 * `play_subscriptions`) with their own evidence. What they share is this
 * decision, so each row is turned into one common `StoreRow` shape (store,
 * real or test, the plan in force, status, access end, start, the projection
 * marks, version) and the rules run once over the union:
 *
 *   1. an active club seat (never replaced; the effective tier puts it first);
 *   2. a live real plan from any source: the higher tier; on a tie the web
 *      plan, then the store plan already holding the columns, then the one
 *      that started first;
 *   3. a live test plan (Stripe sandbox, Apple Sandbox, a Play test
 *      purchase), in the same order;
 *   4. founding, a running `free_access_until`, or lifetime free access;
 *   5. nothing (`pending`).
 *
 * Access is read from the profile's billing columns everywhere, so after
 * each change the winning row is written there ("projected"), in the words
 * the Stripe sync uses, and the row is marked as the one those columns hold.
 * The write goes through `commit_store_projection`, which locks and
 * version-checks every row named, in both tables, with the profile, so two
 * doors (the app, a notification, the sweep, Stripe) never half-apply.
 */
import type { supabaseAdmin } from "@/integrations/supabase/client.server";
import { isCoachPlan, sandboxUnlocks, type AppStorePlan } from "./app-store-products";
import {
  accessEndsAt as appleAccessEndsAt,
  appStoreStatus,
  isLiveStatus as appleIsLiveStatus,
  planInForce,
  renewalLeeway as appleRenewalLeeway,
  tierRank,
  type AppStoreRow,
  type DisplacedWeb,
  type ProjectedColumns,
} from "./app-store-state";
import type { AppStoreDeps } from "./app-store-notifications.server";
import { inBackground } from "./background";
import { dbError } from "./db-error";
import { FOUNDING_PRO_TRIAL_OFFER_ID, playTestUnlocks } from "./play-products";
import {
  accessEndsAt as playAccessEndsAt,
  counts as playCounts,
  isCharging as playIsCharging,
  isLiveStatus as playIsLiveStatus,
  playStatus,
  renewalLeeway as playRenewalLeeway,
  type PlayRow,
} from "./play-state";
import { notifyUsers } from "./push-notify.server";

/**
 * Whether a Gradus account exists at all for this id (any role). A store
 * row's `user_id` has no foreign key (the platform allows none into the auth
 * schema), so an account removed outside `deleteAuthUser`, from the backend's
 * users page say, leaves the id behind, and such a row is free for the next
 * account. A profile alone doesn't prove the account is there: only
 * `coach_profiles` lets go of the id when the auth user goes, while
 * `parent_profiles` and `athletes` keep it. So a profile hit is confirmed
 * against the auth user itself.
 */
export async function storeAccountExists(admin: Admin, userId: string | null): Promise<boolean> {
  if (!userId) return false;
  const reads = await Promise.all(
    (["coach_profiles", "parent_profiles", "athletes"] as const).map((t) =>
      admin.from(t).select("id").eq("user_id", userId).limit(1),
    ),
  );
  for (const r of reads) if (r.error) dbError(r.error);
  if (!reads.some((r) => (r.data ?? []).length > 0)) return false;
  // Test doubles of the admin client may have no auth API; the profile decides there.
  const getUserById = admin.auth?.admin?.getUserById?.bind(admin.auth.admin);
  if (!getUserById) return true;
  const { data, error } = await getUserById(userId);
  if (error) {
    // Only the auth API's own answer counts as gone; any other failure (a
    // proxy's 404 page, an outage) throws rather than freeing a live plan.
    const e = error as { status?: number; code?: string };
    if (e.status === 404 && e.code === "user_not_found") return false;
    throw new Error(`[store] account check failed: ${error.message}`);
  }
  return Boolean(data?.user);
}

type Admin = typeof supabaseAdmin;
// The generated types gain these tables once Lovable applies the migrations.
/* eslint-disable @typescript-eslint/no-explicit-any */
const appleTable = (admin: Admin): any => (admin as any).from("app_store_subscriptions");
const playTable = (admin: Admin): any => (admin as any).from("play_subscriptions");
/* eslint-enable @typescript-eslint/no-explicit-any */

export type Store = "apple" | "google_play";
export type Role = "coach" | "parent";

export type StoreStatus =
  | "active"
  | "trialing"
  | "grace"
  | "billing_retry"
  | "on_hold"
  | "paused"
  | "pending"
  | "expired"
  | "revoked";

/** One store subscription in the words the projection reads. */
export interface StoreRow {
  store: Store;
  /** The row's primary key, as the commit function names it. */
  key: Record<string, string>;
  /** `store:key`, stable, for maps and ordering. */
  id: string;
  /** Production (Apple) or a non-test purchase (Play); false for Sandbox and license-tester purchases. */
  real: boolean;
  /** The plan in force right now. */
  plan: AppStorePlan;
  productId: string;
  nextProductId: string | null;
  autoRenew: boolean;
  status: StoreStatus;
  /** Gives access now. */
  live: boolean;
  /** The store is still taking money for it (live, or retrying / on hold with renewal on). */
  charging: boolean;
  /** When access ends (or ended) as things stand. */
  accessEndsAt: string;
  /** The period end the store reported. */
  expiresAt: string;
  /** Late-news leeway added to `expiresAt` for a renewing real plan. */
  leewayMs: number;
  startedAt: number;
  /** A founding Coach Pro free trial on a real plan: the profile remembers it was used. */
  foundingTrial: boolean;
  projected: boolean;
  projected_columns: ProjectedColumns | null;
  displaced_web: DisplacedWeb | null;
  prior_entitlement: string | null;
  version: number;
  user_id: string | null;
}

const ms = (iso: string | null | undefined): number => (iso ? new Date(iso).getTime() : 0);

export function fromAppStore(row: AppStoreRow, now: Date): StoreRow {
  const status = appStoreStatus(row, now);
  const live = appleIsLiveStatus(status);
  return {
    store: "apple",
    key: { original_transaction_id: row.original_transaction_id, environment: row.environment },
    id: `apple:${row.original_transaction_id}:${row.environment}`,
    real: row.environment === "Production",
    plan: planInForce(row, now),
    productId: row.product_id,
    nextProductId: row.next_product_id,
    autoRenew: row.auto_renew !== false,
    status,
    live,
    charging: live || (status === "billing_retry" && row.auto_renew !== false),
    accessEndsAt: appleAccessEndsAt(row, now),
    expiresAt: row.expires_at,
    leewayMs: appleRenewalLeeway(row),
    startedAt: Math.min(ms(row.purchased_at), ms(row.first_signed_at)),
    foundingTrial:
      row.offer_type === 3 &&
      row.offer_discount_type === "FREE_TRIAL" &&
      row.plan === "coach_pro" &&
      row.environment === "Production",
    projected: row.projected,
    projected_columns: row.projected_columns,
    displaced_web: row.displaced_web,
    prior_entitlement: row.prior_entitlement,
    version: row.version,
    user_id: row.user_id,
  };
}

export function fromPlay(row: PlayRow, now: Date): StoreRow {
  const status = playStatus(row, now);
  const live = playCounts(row) && playIsLiveStatus(status);
  return {
    store: "google_play",
    key: { purchase_token: row.purchase_token },
    id: `google_play:${row.purchase_token}`,
    real: row.environment === "Production",
    plan: row.plan,
    productId: row.product_id,
    nextProductId: row.next_product_id,
    autoRenew: row.auto_renew !== false,
    status,
    live,
    charging: playIsCharging(row, now),
    accessEndsAt: playAccessEndsAt(row, now),
    expiresAt: row.expires_at ?? row.fetched_at,
    leewayMs: playRenewalLeeway(row),
    startedAt: ms(row.started_at ?? row.fetched_at),
    foundingTrial:
      row.offer_id === FOUNDING_PRO_TRIAL_OFFER_ID &&
      row.trialing &&
      row.plan === "coach_pro" &&
      row.environment === "Production",
    projected: row.projected,
    projected_columns: row.projected_columns,
    displaced_web: row.displaced_web,
    prior_entitlement: row.prior_entitlement,
    version: row.version,
    user_id: row.user_id,
  };
}

/** The profile's `subscription_status` for a store state: Stripe's words, which every reader knows. */
export function profileStatus(status: StoreStatus): string {
  switch (status) {
    case "active":
      return "active";
    case "trialing":
      return "trialing";
    case "grace":
      return "past_due";
    case "billing_retry":
    case "on_hold":
    case "paused":
      return "unpaid";
    case "pending":
    case "expired":
    case "revoked":
      return "canceled";
  }
}

/**
 * The live row that wins (rule 8): real over test, then the higher plan.
 * On a tie across stores, the row already holding the columns stays, then
 * the one that started first; within one store, the later end (a resubscribe
 * or a restored transaction outranks the row it continues).
 */
export function pickLiveStore(rows: StoreRow[], heldId: string | null = null): StoreRow | null {
  const live = rows.filter((r) => r.live);
  live.sort((a, b) => {
    const byReal = Number(b.real) - Number(a.real);
    if (byReal) return byReal;
    const byTier = tierRank(b.plan) - tierRank(a.plan);
    if (byTier) return byTier;
    if (a.store !== b.store) {
      const byHeld = Number(b.id === heldId) - Number(a.id === heldId);
      if (byHeld) return byHeld;
      return a.startedAt - b.startedAt;
    }
    return ms(b.expiresAt) - ms(a.expiresAt);
  });
  return live[0] ?? null;
}

/* ------------------------------------------------------------- profiles */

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

export async function readProfile(
  admin: Admin,
  userId: string,
  role: Role,
): Promise<BillingProfile | null> {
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
export function holds(profile: BillingProfile, row: StoreRow): boolean {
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

/** A live web plan beats this store row (rule 4, 8): real over test, then the web wins a tie of tier. */
export function webPlanWinsStore(
  web: { tier: string | null; environment: string | null },
  row: StoreRow,
): boolean {
  const webReal = web.environment !== "sandbox";
  if (webReal !== row.real) return webReal;
  return (web.tier === "coach_pro" ? 2 : 1) >= tierRank(row.plan);
}

/** What a coach falls back to when paid access ends (rule 8). */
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

/* ---------------------------------------------------------------- marks */

export interface Mark {
  projected: boolean;
  projected_columns: ProjectedColumns | null;
  displaced_web: DisplacedWeb | null;
  prior_entitlement: string | null;
}

export const UNMARKED: Mark = {
  projected: false,
  projected_columns: null,
  displaced_web: null,
  prior_entitlement: null,
};

const markOf = (row: StoreRow): Mark => ({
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

type Projection = "changed" | "same" | "retry";

/** The function is not in the database yet (the migration is pending). */
const isMissingFunction = (error: { code?: string; message?: string } | null | undefined) =>
  error?.code === "PGRST202" ||
  error?.code === "42883" ||
  /commit_store_projection/.test(error?.message ?? "");

export function isMissingTable(error: { code?: string } | null | undefined): boolean {
  return error?.code === "42P01" || error?.code === "PGRST205";
}

/**
 * Write the profile and the marks together, only if every row and the billing
 * columns are still what was read (`commit_store_projection`). "retry" when
 * something (Stripe, a club change, another delivery) wrote first. Before
 * the Play migration is applied the App Store function does the same for
 * App Store rows alone.
 */
export async function commit(
  admin: Admin,
  userId: string,
  role: Role,
  profile: BillingProfile,
  rows: StoreRow[],
  patch: Record<string, unknown>,
  marks: Map<StoreRow, Mark>,
): Promise<Projection> {
  const current = profile as unknown as Record<string, unknown>;
  const differs = Object.entries(patch).some(([k, v]) => !sameValue(current[k], v));
  const changedMarks = rows.filter((r) => {
    const mark = marks.get(r);
    return !!mark && !sameMark(mark, markOf(r));
  });
  if (!differs && changedMarks.length === 0) return "same";
  const args = {
    p_role: role,
    p_user_id: userId,
    p_expected: {
      ...shown(profile),
      entitlement: profile.entitlement ?? null,
      organization_id: profile.organization_id ?? null,
    },
    p_profile: patch,
  };
  const rowArg = (r: StoreRow, withStore: boolean) => ({
    ...(withStore ? { store: r.store } : {}),
    ...r.key,
    version: r.version,
    mark: changedMarks.includes(r) ? marks.get(r) : null,
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let res = await (admin as any).rpc("commit_store_projection", {
    ...args,
    p_rows: rows.map((r) => rowArg(r, true)),
  });
  if (res.error && isMissingFunction(res.error) && rows.every((r) => r.store === "apple")) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    res = await (admin as any).rpc("commit_app_store_projection", {
      ...args,
      p_rows: rows.map((r) => rowArg(r, false)),
    });
  }
  if (res.error) dbError(res.error);
  if (res.data !== true) return "retry";
  return differs ? "changed" : "same";
}

/* ----------------------------------------------------------- the rows */

async function appleRows(admin: Admin, userId: string): Promise<AppStoreRow[]> {
  const res = await appleTable(admin).select("*").eq("user_id", userId);
  if (res.error) {
    if (isMissingTable(res.error)) return [];
    dbError(res.error);
  }
  return (res.data ?? []) as AppStoreRow[];
}

async function playRows(admin: Admin, userId: string): Promise<PlayRow[]> {
  const res = await playTable(admin).select("*").eq("user_id", userId);
  if (res.error) {
    if (isMissingTable(res.error)) return [];
    dbError(res.error);
  }
  return (res.data ?? []) as PlayRow[];
}

/** Every store row bound to this user, in the common shape. */
export async function storeRowsForUser(
  admin: Admin,
  userId: string,
  now: Date,
): Promise<StoreRow[]> {
  const [apple, play] = await Promise.all([appleRows(admin, userId), playRows(admin, userId)]);
  return [...apple.map((r) => fromAppStore(r, now)), ...play.map((r) => fromPlay(r, now))];
}

/** Test rows (Sandbox, license testers) count only where the switches and the account allow (§6.8 C, G). */
export function rowsThatUnlock(
  rows: StoreRow[],
  profile: { is_test?: boolean | null },
  env: NodeJS.ProcessEnv | undefined,
): StoreRow[] {
  const apple = sandboxUnlocks(profile, env);
  const play = playTestUnlocks(profile, env);
  return rows.filter((r) => r.real || (r.store === "apple" ? apple : play));
}

/* ----------------------------------------------------------- projection */

const MAX_WRITE_ATTEMPTS = 5;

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
 * any number of times; does nothing for someone with no store rows. Throws
 * when it cannot settle, so the store, the app or the sweep tries again.
 */
export async function projectUser(
  admin: Admin,
  userId: string,
  deps: AppStoreDeps = {},
): Promise<void> {
  let changed = false;
  let settled = false;
  for (let pass = 0; pass < MAX_WRITE_ATTEMPTS && !settled; pass += 1) {
    const now = deps.now ?? new Date();
    const rows = await storeRowsForUser(admin, userId, now);
    if (rows.length === 0) break;
    const coachRows = rows.filter((r) => isCoachPlan(r.plan));
    const teamRows = rows.filter((r) => r.plan === "team");
    const coach = await projectRole(admin, userId, "coach", coachRows, deps);
    const parent = await projectRole(admin, userId, "parent", teamRows, deps);
    changed = changed || coach === "changed" || parent === "changed";
    settled = coach === "same" && parent === "same";
  }
  if (changed) await pushEntitlementChanged(admin, userId, deps);
  if (!settled && (await storeRowsForUser(admin, userId, deps.now ?? new Date())).length > 0) {
    throw new Error("store projection: the profile kept changing");
  }
}

async function projectRole(
  admin: Admin,
  userId: string,
  role: Role,
  rows: StoreRow[],
  deps: AppStoreDeps,
): Promise<Projection> {
  if (rows.length === 0) return "same";
  const now = deps.now ?? new Date();
  const profile = await readProfile(admin, userId, role);
  if (!profile) return "same";

  const held = rows.find((r) => holds(profile, r)) ?? null;
  const live = pickLiveStore(rowsThatUnlock(rows, profile, deps.env), held?.id ?? null);
  const webLive = !held && webPlanLive(profile, role, now);
  const marks = new Map<StoreRow, Mark>(rows.map((r) => [r, UNMARKED]));

  if (live) {
    const tier = role === "coach" ? (profile.subscription_tier ?? null) : "team";
    if (
      webLive &&
      webPlanWinsStore({ tier, environment: profile.subscription_environment }, live)
    ) {
      // Both are paying. Nothing is cancelled silently; the web plan stays in force.
      console.error(`[store] paying on the web and through ${live.store}`, role, profile.id);
      return commit(admin, userId, role, profile, rows, {}, marks);
    }
    const { patch, mark } = liveDecision(role, profile, live, { held, webLive });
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
  live: StoreRow,
  before: { held: StoreRow | null; webLive: boolean },
): { patch: Record<string, unknown>; mark: Mark } {
  const end = live.accessEndsAt;
  const columns: ProjectedColumns = {
    subscription_status: profileStatus(live.status),
    subscription_tier: role === "coach" ? live.plan : null,
    // Team readers end access at `current_period_end` to the second, so a plan
    // about to renew shows the end of its leeway. Coach readers don't look.
    current_period_end:
      role === "parent" && live.status !== "grace"
        ? new Date(Date.parse(end) + live.leewayMs).toISOString()
        : end,
  };
  const patch: Record<string, unknown> =
    role === "coach"
      ? { ...columns, trial_ends_at: live.status === "trialing" ? live.expiresAt : null }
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
    if (live.foundingTrial && profile.founding_coach && !profile.founding_pro_trial_used) {
      patch.founding_pro_trial_used = true;
      patch.founding_pro_trial_started_at = new Date(live.startedAt).toISOString();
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
  held: StoreRow,
  deps: AppStoreDeps,
  now: Date,
): Promise<Record<string, unknown>> {
  // A web plan this one took the columns from: Stripe says whether it still
  // runs. No answer throws, and the store plan stays shown until there is one.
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
    subscription_status: profileStatus(held.status),
    current_period_end: held.accessEndsAt,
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

/**
 * A subscription moves to another account: the old profile stops showing it,
 * if it does. Unmarking bumps the row's version, so the caller reads it
 * again before moving it.
 */
export async function releaseProfile(
  admin: Admin,
  userId: string,
  row: StoreRow,
  deps: AppStoreDeps,
): Promise<void> {
  const role: Role = isCoachPlan(row.plan) ? "coach" : "parent";
  const now = deps.now ?? new Date();
  const profile = await readProfile(admin, userId, role);
  if (!profile) return;
  if (!holds(profile, row)) {
    // Something else already wrote those columns; only the mark goes.
    await commit(admin, userId, role, profile, [row], {}, new Map([[row, UNMARKED]]));
    return;
  }
  const ended: StoreRow = {
    ...row,
    status: "revoked",
    live: false,
    charging: false,
    accessEndsAt: row.status === "revoked" ? row.accessEndsAt : now.toISOString(),
  };
  const patch = await endedPatch(admin, userId, role, profile, ended, deps, now);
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
export async function readWebPlan(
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
