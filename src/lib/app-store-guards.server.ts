/**
 * Where web billing meets App Store billing (PRD decision #70, §6.8 B 4, 8,
 * 10; milestone IAP3). Everything here fails open toward the person: before
 * the migration is applied, or when the table can't be read, nobody is
 * refused and nothing is skipped.
 */
import type { supabaseAdmin } from "@/integrations/supabase/client.server";
import { appStorePurchasesEnabled, isCoachPlan } from "./app-store-products";
import {
  isLive,
  pickLive,
  planInForce,
  type AppStoreRow,
  type DisplacedWeb,
} from "./app-store-state";
import {
  appStorePlan,
  isMissingAppStoreTable,
  projectUser,
  rowsThatCount,
  webPlanWins,
  type AppStorePlanDTO,
} from "./app-store-subscriptions.server";

type Admin = typeof supabaseAdmin;

/** What the web says while Apple is still trying to renew (billing retry). */
export const APP_STORE_RETRYING_MESSAGE =
  "Apple is still trying to renew your plan. Update your payment method in your Apple Account, or cancel the plan there, before buying here.";

/** What the web says to someone whose plan Apple bills. */
export const APP_STORE_BILLED_MESSAGE =
  "Your plan is billed through Apple. To change or cancel it, open Settings on your iPhone, tap your name, then Subscriptions.";

/**
 * What web checkout says while the app sells (2026-11-27, Mariah: every new
 * consumer plan is bought through Apple; web billing stays only for people
 * who already pay there, who switch plans and manage billing as before).
 */
export const WEB_CHECKOUT_CLOSED_MESSAGE =
  "New plans are sold in the Gradus iPhone app. Download Gradus from the App Store and subscribe there.";

/** Error code the API answers with when an action needs a web plan and Apple bills this one. */
export const APP_STORE_BILLED_CODE = "app_store_billed";

const LIVE_STATUSES = new Set(["active", "trialing", "grace"]);

/**
 * The live App Store plan this person pays for, in force or not; null when
 * there is none or it can't be read. Billing retry is not live: the person
 * may pay on the web then (§6.8 B 4).
 */
export async function liveAppStorePlan(
  admin: Admin,
  userId: string,
  kind: "coach" | "team",
  now: Date = new Date(),
): Promise<AppStorePlanDTO | null> {
  const plan = await appStorePlan(admin, userId, kind, now);
  return plan && LIVE_STATUSES.has(plan.status) ? plan : null;
}

async function rowsFor(admin: Admin, userId: string, role: "coach" | "parent") {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await (admin as any)
    .from("app_store_subscriptions")
    .select("*")
    .eq("user_id", userId);
  if (res.error) {
    if (!isMissingAppStoreTable(res.error))
      console.error("[app-store] rows read failed", res.error);
    return [] as AppStoreRow[];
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

/**
 * The App Store plan that holds this person's billing columns right now, if
 * any (projected and live). While it does, the columns show Apple's plan, so
 * anything comparing a Stripe event with "the current plan" must compare with
 * the web plan parked beside it (`displaced_web`) instead.
 */
export async function appStorePlanHoldingColumns(
  admin: Admin,
  userId: string,
  role: "coach" | "parent",
  now: Date = new Date(),
): Promise<{ rows: AppStoreRow[]; held: AppStoreRow | null }> {
  const rows = await rowsFor(admin, userId, role);
  const held = rows.find((r) => r.projected) ?? null;
  const live = pickLive(rows, now);
  return { rows, held: held && held === live && isLive(held, now) ? held : null };
}

/**
 * Before a Stripe event writes the billing columns: may it? No while a live
 * App Store plan holds them and outranks the web plan (§6.8 B 8). Then the
 * web plan's state is kept on the row instead (`displaced_web`), so it comes
 * back when Apple's ends, and the columns are left alone. Yes in every other
 * case; the caller writes and then calls `settleAfterStripe`.
 */
export async function stripeMayWrite(
  admin: Admin,
  userId: string,
  role: "coach" | "parent",
  web: { live: boolean; environment: string; columns: DisplacedWeb },
  now: Date = new Date(),
  preloaded?: AppStoreRow[],
): Promise<boolean> {
  const rows = preloaded ?? (await rowsFor(admin, userId, role));
  const held = rows.find((r) => r.projected);
  const live = pickLive(rows, now);
  if (!held || !live || held !== live || !isLive(held, now)) return true;
  if (
    web.live &&
    webPlanWins(
      {
        tier: role === "coach" ? web.columns.subscription_tier : "team",
        environment: web.environment,
      },
      held,
      now,
    )
  ) {
    return true;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await (admin as any)
    .from("app_store_subscriptions")
    .update({ displaced_web: web.live ? web.columns : null, version: held.version + 1 })
    .eq("original_transaction_id", held.original_transaction_id)
    .eq("environment", held.environment)
    .eq("version", held.version)
    .select("version");
  if (res.error) throw new Error(res.error.message);
  // Lost a race with Apple's side: let Stripe's retry decide again.
  if (!((res.data ?? []) as unknown[]).length) throw new Error("app_store_subscriptions changed");
  console.log(
    "[app-store] web plan change kept beside a live App Store plan",
    role,
    planInForce(held, now),
  );
  return false;
}

/**
 * An App Store plan Apple is still charging for: live, or in billing retry
 * with renewal on. Notices use this (§6.8 B 10: a club join, an account
 * deletion), and so does web checkout, which refuses it: a plan that
 * recovers after a web purchase would bill twice.
 */
export async function chargingAppStorePlan(
  admin: Admin,
  userId: string,
  kind: "coach" | "team",
  now: Date = new Date(),
): Promise<AppStorePlanDTO | null> {
  const plan = await appStorePlan(admin, userId, kind, now);
  if (!plan) return null;
  if (LIVE_STATUSES.has(plan.status)) return plan;
  return plan.status === "billing_retry" && plan.autoRenew ? plan : null;
}

/**
 * Why web checkout refuses this person, or null (§6.8 B 4). While the app
 * sells (`APPLE_IAP_ENABLED`), nobody starts a new web plan; tied to the
 * switch so the web keeps selling until the build that sells is live.
 */
export async function webCheckoutRefusal(
  admin: Admin,
  userId: string,
  kind: "coach" | "team",
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const plan = await chargingAppStorePlan(admin, userId, kind);
  if (plan) {
    return plan.status === "billing_retry" ? APP_STORE_RETRYING_MESSAGE : APP_STORE_BILLED_MESSAGE;
  }
  return appStorePurchasesEnabled(env) ? WEB_CHECKOUT_CLOSED_MESSAGE : null;
}

/** After anything else wrote the billing columns: let an App Store plan take over or step back. */
export async function settleAppStorePlan(admin: Admin, userId: string | null | undefined) {
  if (!userId) return;
  try {
    await projectUser(admin, userId);
  } catch (err) {
    // Before the migration there is nothing to settle; otherwise the sweep finishes it.
    if ((err as { code?: string }).code === "unavailable") return;
    console.error("[app-store] could not settle after a billing change", err);
  }
}
