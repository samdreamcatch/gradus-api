/**
 * The one way to remove an auth user.
 *
 * Three store tables name an auth user in `user_id` without a foreign key
 * (the platform does not allow keys into the auth schema), so the database no
 * longer tidies them when the user goes. This does what the keys did, first:
 *
 *   - `app_store_subscriptions`, `play_subscriptions`: unbind (user_id null).
 *     The purchase record stays: Apple or Google keeps billing until the
 *     person cancels, a new account can claim it, and Admin → Billing still
 *     shows it.
 *   - `play_age_signal_installs`: delete the account's rows.
 *
 * A table that does not exist yet (migration not applied) is skipped. Any
 * other failure stops the deletion before the auth user is removed, so a
 * retry finishes the job rather than leaving rows naming a deleted person.
 */
import type { supabaseAdmin } from "@/integrations/supabase/client.server";

type Admin = typeof supabaseAdmin;
type DbError = { code?: string; message?: string } | null;

function isMissingTable(error: DbError): boolean {
  return error?.code === "42P01" || error?.code === "PGRST205";
}

function check(table: string, error: DbError): void {
  if (!error || isMissingTable(error)) return;
  throw new Error(`[auth-user-deletion] ${table}: ${error.message ?? error.code ?? "failed"}`);
}

type StoreTable = {
  table: "app_store_subscriptions" | "play_subscriptions";
  keys: readonly string[];
};
const STORE_TABLES: readonly StoreTable[] = [
  { table: "app_store_subscriptions", keys: ["original_transaction_id", "environment"] },
  { table: "play_subscriptions", keys: ["purchase_token"] },
];
const MAX_ATTEMPTS = 5;

/**
 * Unbind one table's rows for the user. Each row is written with the same
 * optimistic lock the purchase writers use (`version`): unbinding bumps it,
 * so a webhook or sweep that read the row before this cannot write the old
 * owner back; it fails its version check, reads again and finds no owner.
 * A row whose version moved under us is read again and retried.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function unbindTable(db: any, t: StoreTable, userId: string): Promise<void> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const { data, error } = await db
      .from(t.table)
      .select([...t.keys, "version"].join(","))
      .eq("user_id", userId);
    if (isMissingTable(error)) return;
    check(t.table, error);
    const rows = (data ?? []) as Record<string, unknown>[];
    if (rows.length === 0) return;
    for (const row of rows) {
      let q = db
        .from(t.table)
        .update({
          user_id: null,
          version: Number(row.version) + 1,
          updated_at: new Date().toISOString(),
        })
        .eq("user_id", userId)
        .eq("version", row.version);
      for (const k of t.keys) q = q.eq(k, row[k]);
      const res = await q;
      check(t.table, res.error);
    }
  }
  throw new Error(`[auth-user-deletion] ${t.table}: rows kept changing; try again`);
}

/** Unbind or delete the store rows that name this auth user. */
export async function releaseStoreRowsForUser(admin: Admin, userId: string): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = admin as any;
  for (const t of STORE_TABLES) await unbindTable(db, t, userId);
  const { error } = await db.from("play_age_signal_installs").delete().eq("user_id", userId);
  check("play_age_signal_installs", error);
}

export type DeleteAuthUserOptions = {
  /**
   * Removes the user in one guarded step when it can: true removed, false
   * kept (the guard said no), null not available (use the admin API).
   */
  guardedDelete?: () => Promise<boolean | null>;
  /** Asked right before the admin API delete; false keeps the user. */
  stillWanted?: () => Promise<boolean>;
};

/**
 * Release the user's store rows, remove the auth user, then release once
 * more: a writer that was mid-flight when the first pass ran can only have
 * bound a row to this user before the version bump, and the second pass
 * clears it. Throws on failure before the auth delete; after it, a failed
 * second pass is logged (the account is gone either way).
 *
 * A caller that must only delete under a condition (an account that is still
 * unconfirmed, say) passes `guardedDelete` and/or `stillWanted`. Returns
 * true when the user was removed.
 */
export async function deleteAuthUser(
  admin: Admin,
  userId: string,
  opts: DeleteAuthUserOptions = {},
): Promise<boolean> {
  // A guarded delete may keep the user, so their rows are only touched once
  // it is gone. (The guarded caller deletes accounts that can't sign in, so
  // they hold no store rows for a writer to race with.)
  const guarded = Boolean(opts.guardedDelete || opts.stillWanted);
  if (!guarded) await releaseStoreRowsForUser(admin, userId);
  let removed = opts.guardedDelete ? await opts.guardedDelete() : null;
  if (removed === null) {
    if (opts.stillWanted && !(await opts.stillWanted())) return false;
    const { error } = await admin.auth.admin.deleteUser(userId);
    if (error) throw new Error(error.message);
    removed = true;
  }
  if (!removed) return false;
  try {
    await releaseStoreRowsForUser(admin, userId);
  } catch (err) {
    console.error("[auth-user-deletion] second release failed", userId, err);
  }
  return true;
}
