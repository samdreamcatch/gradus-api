/**
 * Email squatting (security re-check 2026-11-21, finding 2, review of the
 * email-confirmation change). With confirmation on, anyone can still register
 * a password account with someone else's email straight against the auth
 * backend. It stays unconfirmed, but the backend keeps it: when the real
 * owner later signs up, the backend re-sends the link for the SQUATTER's
 * account and keeps the squatter's password, and an Apple or Google sign-in
 * for that email fails because the address is taken.
 *
 * So before the owner signs up, or signs in with a provider that verified
 * the email, an unconfirmed account holding that exact address is removed.
 * The newest sign-up always wins, and only a confirmed account (someone
 * proved the mailbox) is ever kept. An unconfirmed account can't sign in, so
 * it has nothing in the app to lose.
 *
 * Except an invited one: Admin → add club admin creates an unconfirmed,
 * invited account and gives it a club seat straight away (org_admins cascades
 * on the auth user). Removing it would drop the seat, the owner's included,
 * so an account with `invited_at` is never removed.
 *
 * The release runs before the auth backend checks the sign-up's human-check
 * token (the token is single use, so it can't be checked here first). That
 * lets anyone remove a pending, uninvited account by starting a sign-up for
 * its email; the owner just asks for a new link. Accepted: such an account
 * holds nothing.
 */
import type { supabaseAdmin } from "@/integrations/supabase/client.server";
import { deleteAuthUser } from "./auth-user-deletion.server";

type Admin = typeof supabaseAdmin;

export type AuthUserLookup = {
  id: string;
  email?: string | null;
  email_confirmed_at?: string | null;
  confirmed_at?: string | null;
  invited_at?: string | null;
};

type Fetch = typeof fetch;
type Init = { fetchImpl?: Fetch; env?: NodeJS.ProcessEnv };

/** True for "that function does not exist" (PGRST202 / 42883). */
function isMissingFunction(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  if (error.code === "PGRST202" || error.code === "42883") return true;
  return /could not find the function|function .+ does not exist/i.test(error.message ?? "");
}

/**
 * The account holding exactly `email`: the exact-match database function
 * (migration 20261204120000), or the admin search while that migration is
 * still waiting for Lovable to apply it.
 */
export async function lookupAuthUserByEmail(
  admin: Admin,
  email: string,
  init: Init = {},
): Promise<AuthUserLookup | null> {
  // Not in the generated types until the migration is applied.
  const { data, error } = (await (
    admin as unknown as { rpc: (fn: string, args: object) => Promise<unknown> }
  ).rpc("find_auth_user_for_signup", {
    _email: email.trim().toLowerCase(),
  })) as {
    data: AuthUserLookup[] | null;
    error: { code?: string; message?: string } | null;
  };
  if (!error) return data?.[0] ?? null;
  if (!isMissingFunction(error))
    throw new Error(`[unconfirmed-account] lookup failed: ${error.message}`);
  return findAuthUserByEmail(email, init);
}

/**
 * The auth user whose email is exactly `email` (case-insensitive), or null.
 * Uses the backend's admin user search, which matches substrings, so the
 * exact address is checked here.
 */
export async function findAuthUserByEmail(
  email: string,
  init: Init = {},
): Promise<AuthUserLookup | null> {
  const env = init.env ?? process.env;
  const url = env.SUPABASE_URL;
  const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceRoleKey) throw new Error("Missing Supabase environment variables.");
  const wanted = email.trim().toLowerCase();
  const doFetch = init.fetchImpl ?? fetch;
  for (let page = 1; page <= 5; page += 1) {
    const res = await doFetch(
      `${url}/auth/v1/admin/users?filter=${encodeURIComponent(wanted)}&page=${page}&per_page=50`,
      { headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` } },
    );
    if (!res.ok) throw new Error(`[unconfirmed-account] user search failed (${res.status})`);
    const body = (await res.json()) as { users?: AuthUserLookup[] };
    const users = body.users ?? [];
    const hit = users.find((u) => (u.email ?? "").toLowerCase() === wanted);
    if (hit) return hit;
    if (users.length < 50) return null;
  }
  return null;
}

/**
 * The owner can click their link between the lookup and the delete, and a
 * check made earlier would then remove a confirmed account. So the delete
 * re-checks: `delete_unconfirmed_auth_user` (migration 20261204120000) does
 * it inside the DELETE itself. Until Lovable applies it, the account is read
 * again right before the admin API delete, which narrows the gap to one
 * request.
 */
async function guardedDelete(admin: Admin, userId: string): Promise<boolean | null> {
  const { data, error } = (await (
    admin as unknown as { rpc: (fn: string, args: object) => Promise<unknown> }
  ).rpc("delete_unconfirmed_auth_user", { _id: userId })) as {
    data: boolean | null;
    error: { code?: string; message?: string } | null;
  };
  if (!error) return data === true;
  if (isMissingFunction(error)) return null;
  throw new Error(`[unconfirmed-account] delete failed: ${error.message}`);
}

async function stillUnconfirmed(admin: Admin, userId: string): Promise<boolean> {
  const fresh = await admin.auth.admin.getUserById(userId);
  if (fresh.error) {
    // Already gone (another sign-up released it first): nothing to do.
    if (/not found/i.test(fresh.error.message ?? "")) return false;
    throw new Error(`[unconfirmed-account] re-read failed: ${fresh.error.message}`);
  }
  const u = fresh.data.user as AuthUserLookup | null;
  return Boolean(u && !u.email_confirmed_at && !u.confirmed_at && !u.invited_at);
}

/**
 * Remove an unconfirmed, uninvited account holding `email`, if there is one.
 * Returns true when one was removed. A confirmed or invited account is never
 * touched, including one confirmed while this runs.
 */
export async function releaseUnconfirmedEmail(
  admin: Admin,
  email: string,
  init: Init = {},
): Promise<boolean> {
  const user = await lookupAuthUserByEmail(admin, email, init);
  if (!user) return false;
  if (user.email_confirmed_at || user.confirmed_at) return false;
  if (user.invited_at) return false;
  const removed = await deleteAuthUser(admin, user.id, {
    guardedDelete: () => guardedDelete(admin, user.id),
    stillWanted: () => stillUnconfirmed(admin, user.id),
  });
  if (removed)
    console.warn("[unconfirmed-account] released an unconfirmed account for a new sign-up");
  return removed;
}
