/**
 * Where web billing meets store billing (iOS PRD decision #70, §6.8 B 4, 8,
 * 10; milestone IAP3; Android PRD §6.8 D "Precedence and one-plan-per-person",
 * milestone PB3). The rules are store-agnostic: Apple and Google Play rows
 * are read through the shared `StoreRow` shape, and the names PR #316 gave
 * these guards stay beside their generic twins.
 *
 * Everything here fails open toward the person: before a migration is
 * applied, or when a table can't be read, nobody is refused and nothing is
 * skipped.
 */
import type { supabaseAdmin } from "@/integrations/supabase/client.server";
import { appStorePurchasesEnabled, isCoachPlan } from "./app-store-products";
import type { DisplacedWeb } from "./app-store-state";
import {
  appStorePlan,
  rowsThatCount,
  type AppStorePlanDTO,
} from "./app-store-subscriptions.server";
import type { AppStoreRow } from "./app-store-state";
import { playPurchasesEnabled } from "./play-products";
import { playPlan, playRowsThatCount, type PlayPlanDTO } from "./play-subscriptions.server";
import type { PlayRow } from "./play-state";
import {
  fromAppStore,
  fromPlay,
  isMissingTable,
  projectUser,
  webPlanWinsStore,
  type Store,
  type StoreRow,
} from "./store-projection.server";

type Admin = typeof supabaseAdmin;
type Kind = "coach" | "team";
type Role = "coach" | "parent";

/** What the web says while Apple is still trying to renew (billing retry). */
export const APP_STORE_RETRYING_MESSAGE =
  "Apple is still trying to renew your plan. Update your payment method in your Apple Account, or cancel the plan there, before buying here.";

/** What the web says to someone whose plan Apple bills. */
export const APP_STORE_BILLED_MESSAGE =
  "Your plan is billed through Apple. To change or cancel it, open Settings on your iPhone, tap your name, then Subscriptions.";

/** What the web says while Google Play is still trying to renew (account hold, pause). */
export const PLAY_ON_HOLD_MESSAGE =
  "Google Play is still trying to renew your plan. Fix your payment method in Google Play, or cancel the plan there, before buying here.";

/** What the web says to someone whose plan Google Play bills (Android PRD §6.8 D; verify the Play Store menu path). */
export const PLAY_BILLED_MESSAGE =
  "Your plan is billed through Google Play. To change or cancel it, open the Play Store app, tap your profile picture, then Payments & subscriptions, then Subscriptions.";

/**
 * What web checkout says while an app sells (2026-11-27, Mariah: every new
 * consumer plan is bought through a store; web billing stays only for people
 * who already pay there). Names the app(s) that sell right now.
 */
export const WEB_CHECKOUT_CLOSED_MESSAGE =
  "New plans are sold in the Gradus iPhone app. Download Gradus from the App Store and subscribe there.";
export const WEB_CHECKOUT_CLOSED_ANDROID_MESSAGE =
  "New plans are sold in the Gradus Android app. Download Gradus from Google Play and subscribe there.";
export const WEB_CHECKOUT_CLOSED_BOTH_MESSAGE =
  "New plans are sold in the Gradus iPhone and Android apps. Download Gradus from the App Store or Google Play and subscribe there.";

/** Error code the API answers with when an action needs a web plan and Apple bills this one. */
export const APP_STORE_BILLED_CODE = "app_store_billed";
/** The same for a plan Google Play bills. */
export const PLAY_BILLED_CODE = "play_billed";

const LIVE_STATUSES = new Set(["active", "trialing", "grace"]);

/** Which apps sell right now, from the two switches. */
export function storesSelling(env: NodeJS.ProcessEnv = process.env): {
  apple: boolean;
  play: boolean;
} {
  return { apple: appStorePurchasesEnabled(env), play: playPurchasesEnabled(env) };
}

/** Web checkout is closed to everyone new while either store sells (Android PRD §6.8 H). */
export function webCheckoutClosed(env: NodeJS.ProcessEnv = process.env): boolean {
  const { apple, play } = storesSelling(env);
  return apple || play;
}

/** The closed-checkout copy for the stores that sell; null while neither does. */
export function webCheckoutClosedMessage(env: NodeJS.ProcessEnv = process.env): string | null {
  const { apple, play } = storesSelling(env);
  if (apple && play) return WEB_CHECKOUT_CLOSED_BOTH_MESSAGE;
  if (apple) return WEB_CHECKOUT_CLOSED_MESSAGE;
  if (play) return WEB_CHECKOUT_CLOSED_ANDROID_MESSAGE;
  return null;
}

/** One store plan as the web's rules see it, whichever store sold it. */
export interface StorePlanDTO {
  store: Store;
  productId: string;
  status: string;
  accessEndsAt: string;
  autoRenew: boolean;
  inForce: boolean;
  webPlanParked: boolean;
}

const fromApple = (p: AppStorePlanDTO): StorePlanDTO => ({ store: "apple", ...p });
const fromGoogle = (p: PlayPlanDTO): StorePlanDTO => ({ store: "google_play", ...p });

/** The store is still taking money for this plan (live, or retrying / on hold / paused with renewal on). */
export function isChargingPlan(plan: { status: string; autoRenew: boolean }): boolean {
  if (LIVE_STATUSES.has(plan.status)) return true;
  return ["billing_retry", "on_hold", "paused"].includes(plan.status) && plan.autoRenew;
}

/**
 * This person's store plans of a kind, the one in force first. Each store's
 * DTO already drops test rows the account never unlocks and refused rows.
 */
export async function storePlans(
  admin: Admin,
  userId: string,
  kind: Kind,
  now: Date = new Date(),
): Promise<StorePlanDTO[]> {
  const [apple, play] = await Promise.all([
    appStorePlan(admin, userId, kind, now),
    playPlan(admin, userId, kind, now),
  ]);
  const plans: StorePlanDTO[] = [];
  if (apple) plans.push(fromApple(apple));
  if (play) plans.push(fromGoogle(play));
  plans.sort((a, b) => Number(b.inForce) - Number(a.inForce));
  return plans;
}

/**
 * The live App Store plan this person pays for, in force or not; null when
 * there is none or it can't be read. Billing retry is not live: the person
 * may pay on the web then (§6.8 B 4).
 */
export async function liveAppStorePlan(
  admin: Admin,
  userId: string,
  kind: Kind,
  now: Date = new Date(),
): Promise<AppStorePlanDTO | null> {
  const plan = await appStorePlan(admin, userId, kind, now);
  return plan && LIVE_STATUSES.has(plan.status) ? plan : null;
}

/** The live store plan (either store) this person pays for; the one in force first. */
export async function liveStorePlan(
  admin: Admin,
  userId: string,
  kind: Kind,
  now: Date = new Date(),
): Promise<StorePlanDTO | null> {
  const plans = await storePlans(admin, userId, kind, now);
  return plans.find((p) => LIVE_STATUSES.has(p.status)) ?? null;
}

async function appleRowsFor(admin: Admin, userId: string, role: Role): Promise<AppStoreRow[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await (admin as any)
    .from("app_store_subscriptions")
    .select("*")
    .eq("user_id", userId);
  if (res.error) {
    if (!isMissingTable(res.error)) console.error("[app-store] rows read failed", res.error);
    return [];
  }
  return rowsThatCount(
    admin,
    userId,
    role,
    ((res.data ?? []) as AppStoreRow[]).filter((r) =>
      role === "coach" ? isCoachPlan(r.plan) : r.plan === "team",
    ),
  );
}

async function playRowsFor(admin: Admin, userId: string, role: Role): Promise<PlayRow[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await (admin as any).from("play_subscriptions").select("*").eq("user_id", userId);
  if (res.error) {
    if (!isMissingTable(res.error)) console.error("[play] rows read failed", res.error);
    return [];
  }
  return playRowsThatCount(
    admin,
    userId,
    role,
    ((res.data ?? []) as PlayRow[]).filter((r) =>
      role === "coach" ? isCoachPlan(r.plan) : r.plan === "team",
    ),
  );
}

/** Every store row of this role that counts for this person, in the common shape. */
async function storeRowsFor(
  admin: Admin,
  userId: string,
  role: Role,
  now: Date,
): Promise<StoreRow[]> {
  const [apple, play] = await Promise.all([
    appleRowsFor(admin, userId, role),
    playRowsFor(admin, userId, role),
  ]);
  return [...apple.map((r) => fromAppStore(r, now)), ...play.map((r) => fromPlay(r, now))];
}

/**
 * The store plan that holds this person's billing columns right now, if any
 * (projected and live). While it does, the columns show the store's plan, so
 * anything comparing a Stripe event with "the current plan" must compare with
 * the web plan parked beside it (`displaced_web`) instead.
 */
export async function storePlanHoldingColumns(
  admin: Admin,
  userId: string,
  role: Role,
  now: Date = new Date(),
): Promise<{ rows: StoreRow[]; held: StoreRow | null }> {
  const rows = await storeRowsFor(admin, userId, role, now);
  const held = rows.find((r) => r.projected) ?? null;
  return { rows, held: held && held.live ? held : null };
}

/** The App Store form of `storePlanHoldingColumns`, for callers that grew up with it. */
export async function appStorePlanHoldingColumns(
  admin: Admin,
  userId: string,
  role: Role,
  now: Date = new Date(),
): Promise<{ rows: StoreRow[]; held: StoreRow | null }> {
  const { rows, held } = await storePlanHoldingColumns(admin, userId, role, now);
  return { rows, held: held?.store === "apple" ? held : null };
}

/**
 * Before a Stripe event writes the billing columns: may it? No while a live
 * store plan holds them and outranks the web plan (§6.8 B 8). Then the web
 * plan's state is kept on the row instead (`displaced_web`), so it comes
 * back when the store plan ends, and the columns are left alone. Yes in
 * every other case; the caller writes and then calls `settleStorePlans`.
 */
export async function storeMayWrite(
  admin: Admin,
  userId: string,
  role: Role,
  web: { live: boolean; environment: string; columns: DisplacedWeb },
  now: Date = new Date(),
  preloaded?: StoreRow[],
): Promise<boolean> {
  const rows = preloaded ?? (await storeRowsFor(admin, userId, role, now));
  const held = rows.find((r) => r.projected);
  if (!held || !held.live) return true;
  if (
    web.live &&
    webPlanWinsStore(
      {
        tier: role === "coach" ? web.columns.subscription_tier : "team",
        environment: web.environment,
      },
      held,
    )
  ) {
    return true;
  }
  const table = held.store === "apple" ? "app_store_subscriptions" : "play_subscriptions";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let q = (admin as any)
    .from(table)
    .update({ displaced_web: web.live ? web.columns : null, version: held.version + 1 });
  for (const [k, v] of Object.entries(held.key)) q = q.eq(k, v);
  const res = await q.eq("version", held.version).select("version");
  if (res.error) throw new Error(res.error.message);
  // Lost a race with the store's side: let Stripe's retry decide again.
  if (!((res.data ?? []) as unknown[]).length) throw new Error(`${table} changed`);
  console.log(`[store] web plan change kept beside a live ${held.store} plan`, role, held.plan);
  return false;
}

/** PR #316's name for `storeMayWrite`. */
export const stripeMayWrite = storeMayWrite;

/**
 * An App Store plan Apple is still charging for: live, or in billing retry
 * with renewal on. Notices use this (§6.8 B 10: a club join, an account
 * deletion), and so does web checkout, which refuses it: a plan that
 * recovers after a web purchase would bill twice.
 */
export async function chargingAppStorePlan(
  admin: Admin,
  userId: string,
  kind: Kind,
  now: Date = new Date(),
): Promise<AppStorePlanDTO | null> {
  const plan = await appStorePlan(admin, userId, kind, now);
  return plan && isChargingPlan(plan) ? plan : null;
}

/** A Google Play plan Google is still charging for (live, or on hold / paused with renewal on). */
export async function chargingPlayPlanFor(
  admin: Admin,
  userId: string,
  kind: Kind,
  now: Date = new Date(),
): Promise<PlayPlanDTO | null> {
  const plan = await playPlan(admin, userId, kind, now);
  return plan && isChargingPlan(plan) ? plan : null;
}

/** A plan either store is still charging for (Android PRD §6.8 B 4); the one in force first. */
export async function chargingStorePlan(
  admin: Admin,
  userId: string,
  kind: Kind,
  now: Date = new Date(),
): Promise<StorePlanDTO | null> {
  const plans = await storePlans(admin, userId, kind, now);
  return plans.find(isChargingPlan) ?? null;
}

/** What the web says about a store plan it must not sell over. */
export function storeBilledMessage(plan: StorePlanDTO): string {
  if (plan.store === "apple") {
    return plan.status === "billing_retry" ? APP_STORE_RETRYING_MESSAGE : APP_STORE_BILLED_MESSAGE;
  }
  return plan.status === "on_hold" || plan.status === "paused"
    ? PLAY_ON_HOLD_MESSAGE
    : PLAY_BILLED_MESSAGE;
}

/**
 * Why web checkout refuses this person, or null (§6.8 B 4). While an app
 * sells (`APPLE_IAP_ENABLED` or `PLAY_BILLING_ENABLED`), nobody starts a new
 * web plan; tied to the switches so the web keeps selling until a build
 * that sells is live.
 */
export async function webCheckoutRefusal(
  admin: Admin,
  userId: string,
  kind: Kind,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const plan = await chargingStorePlan(admin, userId, kind);
  if (plan) return storeBilledMessage(plan);
  return webCheckoutClosedMessage(env);
}

/** After anything else wrote the billing columns: let a store plan take over or step back. */
export async function settleStorePlans(admin: Admin, userId: string | null | undefined) {
  if (!userId) return;
  try {
    await projectUser(admin, userId);
  } catch (err) {
    // Before the migration there is nothing to settle; otherwise the sweep finishes it.
    if ((err as { code?: string }).code === "unavailable") return;
    console.error("[store] could not settle after a billing change", err);
  }
}

/** PR #316's name for `settleStorePlans`. */
export const settleAppStorePlan = settleStorePlans;
