/**
 * Promo codes as a member sees them: validate one, apply one to the caller's
 * own profile. Single source of truth for the web server functions
 * (promo-codes.functions.ts) and `/api/v1/promo-codes/validate` and
 * `/api/v1/me/promo-code` (PRD §6.2 pattern, Appendix A). Extracted without
 * behavior changes. Admin promo management stays in the web functions file.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { Database } from "@/integrations/supabase/types";
import type { supabaseAdmin } from "@/integrations/supabase/client.server";
import { dbError } from "./db-error";
import { isReservedPromoCode } from "./paywall-flag";

export { isReservedPromoCode };

type Client = SupabaseClient<Database>;
type Admin = typeof supabaseAdmin;

export const promoCodeSchema = z
  .string()
  .trim()
  .transform((s) => s.toUpperCase())
  .pipe(z.string().min(1).max(32));

export type PromoValidation =
  | { valid: false; label: null; percentOff: 0; duration: "forever"; durationInMonths: null }
  | {
      valid: true;
      label: string;
      percentOff: number;
      duration: "forever" | "repeating";
      durationInMonths: number | null;
      /** Grants free access on the server when applied (`isLifetimeFreeCode`); no purchase needed. */
      lifetimeFree?: boolean;
    };

/** `validatePromoCode`: what a code is worth, or an inert shape when unknown/inactive. */
export async function validatePromoCode(
  ctx: { admin: Admin },
  code: string,
): Promise<PromoValidation> {
  // Admin read: members have no SELECT on promo_codes (they could list every
  // code), so a code is only ever looked up here, one exact match at a time.
  const { data: row, error } = await ctx.admin
    .from("promo_codes")
    .select("code, label, active, percent_off, duration, duration_in_months, applies_to_plans")
    .eq("code", code)
    .maybeSingle();
  if (error) dbError(error);
  if (!row || !row.active || isReservedPromoCode(row.code as string)) {
    return {
      valid: false,
      label: null,
      percentOff: 0,
      duration: "forever",
      durationInMonths: null,
    };
  }
  return {
    valid: true,
    label: row.label as string,
    percentOff: (row.percent_off as number | null) ?? 0,
    duration: ((row.duration as string | null) ?? "forever") as "forever" | "repeating",
    durationInMonths: (row.duration_in_months as number | null) ?? null,
    lifetimeFree: isLifetimeFreeCode(row as Parameters<typeof isLifetimeFreeCode>[0]),
  };
}

/**
 * `applyPromoCodeToMyProfile`: stamps an active code on whichever profile
 * row the caller owns, only where none is set yet (first code wins).
 */
export async function applyPromoCodeToMyProfile(
  ctx: { userId: string; supabase: Client; admin: Admin },
  code: string | undefined,
): Promise<{ applied: boolean }> {
  if (!code) return { applied: false };

  const { data: row, error: lookupErr } = await ctx.admin
    .from("promo_codes")
    .select("code, active")
    .eq("code", code)
    .maybeSingle();
  if (lookupErr) dbError(lookupErr);
  if (!row || !row.active || isReservedPromoCode(row.code)) return { applied: false };

  const { userId, admin, supabase } = ctx;
  // promo_code is DB-locked to trusted writers on profile tables.
  const [p, c, a] = await Promise.all([
    admin
      .from("parent_profiles")
      .update({ promo_code: row.code })
      .eq("user_id", userId)
      .is("promo_code", null)
      .select("id"),
    admin
      .from("coach_profiles")
      .update({ promo_code: row.code })
      .eq("user_id", userId)
      .is("promo_code", null)
      .select("id"),
    supabase
      .from("athletes")
      .update({ promo_code: row.code })
      .eq("user_id", userId)
      .is("promo_code", null)
      .select("id"),
  ]);
  // Ignore individual errors — user may only own one of these rows. Applied
  // means a row now carries the code: an update that matched nothing (the
  // profile isn't created yet) is not, so sign-up tries again later.
  const stamped = [p, c, a].reduce(
    (n, r) => n + (r.error ? 0 : ((r.data as unknown[] | null)?.length ?? 0)),
    0,
  );
  if (!c.error) await grantLifetimeFreeAccess(admin, userId);
  if (stamped > 0) return { applied: true };
  const [pc, cc] = await Promise.all([
    admin.from("parent_profiles").select("promo_code").eq("user_id", userId).maybeSingle(),
    admin.from("coach_profiles").select("promo_code").eq("user_id", userId).maybeSingle(),
  ]);
  const already = [pc, cc].some(
    (r) => (r.data as { promo_code?: string | null } | null)?.promo_code === row.code,
  );
  return { applied: already };
}

/** A code that makes the Coach plan free for life: active, 100% off, forever, valid on Coach. */
export function isLifetimeFreeCode(row: {
  active?: boolean | null;
  percent_off?: number | null;
  duration?: string | null;
  applies_to_plans?: string[] | null;
}): boolean {
  return (
    row.active === true &&
    (row.percent_off ?? 0) >= 100 &&
    (row.duration ?? "forever") === "forever" &&
    (row.applies_to_plans ?? ["coach", "coach_pro"]).includes("coach")
  );
}

/**
 * Lifetime 100%-off codes grant free access with no purchase (2026-11-27,
 * Mariah: every new consumer plan is bought through Apple, so the web
 * checkout that used to attach the code as a $0 Stripe plan is closed).
 * Same footing as a founding coach: entitlement `promo_free` on the Coach
 * tier, and Coach Pro is still bought. Only a coach with no access of their
 * own changes: never one who pays, is club-covered, or has a web plan.
 * Best effort: a failure leaves the coach as they were.
 */
type GrantProfile = {
  id: string;
  promo_code: string | null;
  entitlement: string | null;
  organization_id: string | null;
  free_access_until: string | null;
  subscription_status: string | null;
};

/** No access of their own: pending, or a free window that has run out. */
function lacksAccess(p: GrantProfile, now: Date): boolean {
  if ((p.entitlement ?? "pending") === "pending") return true;
  return (
    p.entitlement === "promo_free" &&
    Boolean(p.free_access_until) &&
    new Date(p.free_access_until as string) < now
  );
}

// Code rows change rarely; a short per-isolate cache keeps the profile read
// path from querying promo_codes on every request for coaches with a code.
const lifetimeCache = new Map<string, { lifetime: boolean; at: number }>();
const LIFETIME_CACHE_MS = 5 * 60_000;

/** Tests only. */
export function clearLifetimeCodeCache() {
  lifetimeCache.clear();
}

/** Whether `code` is a lifetime free code right now. */
export async function isLifetimeFreeCodeName(admin: Admin, code: string): Promise<boolean> {
  // A founding coach is free by `founding_coach`, never by carrying the code.
  if (isReservedPromoCode(code)) return false;
  const hit = lifetimeCache.get(code);
  if (hit && Date.now() - hit.at < LIFETIME_CACHE_MS) return hit.lifetime;
  const { data, error } = await admin
    .from("promo_codes")
    .select("active, percent_off, duration, applies_to_plans")
    .eq("code", code)
    .maybeSingle();
  if (error) return false;
  const lifetime =
    Boolean(data) && isLifetimeFreeCode(data as Parameters<typeof isLifetimeFreeCode>[0]);
  lifetimeCache.set(code, { lifetime, at: Date.now() });
  return lifetime;
}

export async function grantLifetimeFreeAccess(
  admin: Admin,
  userId: string,
  known?: GrantProfile,
): Promise<boolean> {
  let profile: GrantProfile | null = known ?? null;
  if (!profile) {
    const { data } = await admin
      .from("coach_profiles")
      .select(
        "id, promo_code, entitlement, organization_id, free_access_until, subscription_status",
      )
      .eq("user_id", userId)
      .maybeSingle();
    profile = (data as GrantProfile | null) ?? null;
  }
  if (!profile?.promo_code || profile.organization_id) return false;
  const webPlan = ["active", "trialing", "past_due"].includes(profile.subscription_status ?? "");
  if (!lacksAccess(profile, new Date()) || webPlan) return false;
  if (!(await isLifetimeFreeCodeName(admin, profile.promo_code))) return false;
  const { data: updated, error } = await admin
    .from("coach_profiles")
    // Coach tier only: a tier left by an ended or failed web Pro plan would
    // otherwise read as free Coach Pro (the tier comes from this column).
    .update({ entitlement: "promo_free", free_access_until: null, subscription_tier: null })
    .eq("id", profile.id)
    .eq("entitlement", profile.entitlement ?? "pending")
    .select("id");
  return !error && (updated?.length ?? 0) > 0;
}
