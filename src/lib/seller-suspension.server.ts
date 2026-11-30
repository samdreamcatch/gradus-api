/**
 * Admin › Marketplace › Sellers: suspend or restore a seller (migration
 * 20261201130000_seller_suspensions).
 *
 * Suspending a seller:
 *   1. bans their auth user, so Supabase Auth refuses every sign-in (password, Apple,
 *      Google) and token refresh, and sign-in answers "You are blocked by admin.";
 *   2. ends their sessions, so the app signs out once its access token runs out;
 *   3. records who, when and why in `seller_suspensions`, which also hides their plans
 *      from the marketplace and checkout (`suspendedCoachIds`, `isSellerSuspended`).
 * Restoring lifts the ban (unless the account is soft-deleted, which keeps its own ban)
 * and deletes the row. Buyers keep the plans they already have either way.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { ApiError } from "./api/errors";
import { dbError } from "./db-error";

type Admin = SupabaseClient<Database>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = { from: (table: string) => any; rpc: (fn: string, args: object) => any };
const untyped = (client: Admin) => client as unknown as Untyped;

/** What a blocked account sees when it tries to sign in. */
export const BLOCKED_MESSAGE = "You are blocked by admin.";

/** 403 `account_blocked`: the account is banned (suspended by an admin). */
export const blockedError = () =>
  new ApiError({ code: "account_blocked", status: 403, message: BLOCKED_MESSAGE });

/**
 * Whether a Supabase Auth error is its refusal of a banned user (`user_banned`, or the
 * older "User is banned" text), from a grant response or a supabase-js error.
 */
export function isBannedAuthError(
  error:
    | {
        error_code?: string;
        code?: string;
        msg?: string;
        message?: string;
        error_description?: string;
      }
    | null
    | undefined,
): boolean {
  if (!error) return false;
  if (error.error_code === "user_banned" || error.code === "user_banned") return true;
  const text = `${error.msg ?? ""} ${error.message ?? ""} ${error.error_description ?? ""}`;
  return /user is banned/i.test(text);
}

/** About 100 years: Supabase Auth's ban has no "forever". The same as the admin soft delete. */
const BAN_DURATION = "876000h";

const isMissingTable = (error: { code?: string } | null | undefined) =>
  error?.code === "42P01" || error?.code === "PGRST205";

export interface SellerSuspensionState {
  /** False until the migration is applied. */
  available: boolean;
  suspended: boolean;
  reason: string | null;
  suspendedAt: string | null;
  /** The admin's email, when it can be read. */
  suspendedBy: string | null;
}

type SuspensionRow = {
  coach_id: string;
  user_id: string;
  reason: string;
  suspended_by: string | null;
  suspended_at: string;
};

const notSuspended = (available: boolean): SellerSuspensionState => ({
  available,
  suspended: false,
  reason: null,
  suspendedAt: null,
  suspendedBy: null,
});

async function coachUser(admin: Admin, coachId: string): Promise<string> {
  const { data, error } = await admin
    .from("coach_profiles")
    .select("user_id")
    .eq("id", coachId)
    .maybeSingle();
  if (error) dbError(error);
  if (!data) throw new ApiError({ code: "not_found", status: 404, message: "Seller not found." });
  return (data as { user_id: string }).user_id;
}

/** The seller's suspension, for the admin's seller page. */
export async function getSellerSuspension(
  admin: Admin,
  coachId: string,
): Promise<SellerSuspensionState> {
  const { data, error } = await untyped(admin)
    .from("seller_suspensions")
    .select("coach_id, user_id, reason, suspended_by, suspended_at")
    .eq("coach_id", coachId)
    .maybeSingle();
  if (isMissingTable(error)) return notSuspended(false);
  if (error) dbError(error);
  const row = data as SuspensionRow | null;
  if (!row) return notSuspended(true);
  let suspendedBy: string | null = null;
  if (row.suspended_by) {
    const by = await admin.auth.admin.getUserById(row.suspended_by);
    suspendedBy = by.data.user?.email ?? null;
  }
  return {
    available: true,
    suspended: true,
    reason: row.reason,
    suspendedAt: row.suspended_at,
    suspendedBy,
  };
}

/** Suspends a seller: bans the account, ends its sessions, and hides its listings. */
export async function suspendSeller(
  admin: Admin,
  coachId: string,
  reason: string,
  adminUserId: string,
): Promise<SellerSuspensionState> {
  const userId = await coachUser(admin, coachId);
  if (userId === adminUserId) {
    throw new ApiError({
      code: "validation_failed",
      status: 400,
      message: "You can't suspend your own account.",
    });
  }
  // The record first: if the ban then fails, the listings are hidden and the admin retries.
  const saved = await untyped(admin).from("seller_suspensions").upsert({
    coach_id: coachId,
    user_id: userId,
    reason: reason.trim(),
    suspended_by: adminUserId,
    suspended_at: new Date().toISOString(),
  });
  if (isMissingTable(saved.error)) {
    throw new ApiError({
      code: "suspension_unavailable",
      status: 503,
      message: "Suspending sellers isn't set up on this server yet.",
    });
  }
  if (saved.error) dbError(saved.error, "Couldn't suspend this seller");

  const banned = await admin.auth.admin.updateUserById(userId, {
    ban_duration: BAN_DURATION,
  } as never);
  if (banned.error) {
    throw new ApiError({
      code: "internal",
      status: 500,
      message: `Couldn't block the account: ${banned.error.message}`,
    });
  }
  const ended = await untyped(admin).rpc("admin_revoke_user_sessions", { p_user_id: userId });
  if (ended.error) console.error("[suspension] couldn't end sessions", ended.error);
  return getSellerSuspension(admin, coachId);
}

/** Restores a suspended seller: lifts the ban (unless soft-deleted) and lists them again. */
export async function restoreSeller(admin: Admin, coachId: string): Promise<SellerSuspensionState> {
  const userId = await coachUser(admin, coachId);
  const softDeleted = await untyped(admin)
    .from("soft_deleted_users")
    .select("user_id")
    .eq("user_id", userId)
    .maybeSingle();
  if (softDeleted.error && !isMissingTable(softDeleted.error)) dbError(softDeleted.error);
  if (!softDeleted.data) {
    const unbanned = await admin.auth.admin.updateUserById(userId, {
      ban_duration: "none",
    } as never);
    if (unbanned.error) {
      throw new ApiError({
        code: "internal",
        status: 500,
        message: `Couldn't unblock the account: ${unbanned.error.message}`,
      });
    }
  }
  const removed = await untyped(admin).from("seller_suspensions").delete().eq("coach_id", coachId);
  if (removed.error && !isMissingTable(removed.error)) dbError(removed.error);
  return getSellerSuspension(admin, coachId);
}

/** Every suspended seller, to keep their plans out of the marketplace. Never throws. */
export async function suspendedCoachIds(admin: Admin): Promise<Set<string>> {
  try {
    const { data, error } = await untyped(admin).from("seller_suspensions").select("coach_id");
    if (error) {
      if (!isMissingTable(error)) console.error("[suspension] read failed", error);
      return new Set();
    }
    return new Set(((data ?? []) as { coach_id: string }[]).map((r) => r.coach_id));
  } catch {
    return new Set();
  }
}

/** Whether one seller is suspended (checkout, the coach's marketplace page). */
export async function isSellerSuspended(admin: Admin, coachId: string): Promise<boolean> {
  return (await suspendedCoachIds(admin)).has(coachId);
}
