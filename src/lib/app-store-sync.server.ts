/**
 * Keeping App Store plans right when no news arrives (PRD §6.8 B 7): ask
 * Apple about one subscription, and the cron that follows up on plans whose
 * paid time ran out.
 */
import type { supabaseAdmin } from "@/integrations/supabase/client.server";
import { appStoreApiConfig, latestSigned, type AppStoreApiFetch } from "./app-store-api.server";
import { isLive, type AppStoreRow } from "./app-store-state";
import type { AppStoreDeps } from "./app-store-notifications.server";
import {
  isMissingAppStoreTable,
  projectUser,
  recordAppStoreData,
  verifyRenewalInfo,
  verifySubscriptionTransaction,
} from "./app-store-subscriptions.server";

type Admin = typeof supabaseAdmin;
export type SyncDeps = AppStoreDeps & { fetch?: AppStoreApiFetch };

/** How long an unreachable Apple keeps a lapsed plan on before it is ended anyway. */
export const APPLE_UNREACHABLE_GRACE_MS = 6 * 60 * 60 * 1000;

/** True when Apple answered and the answer was recorded; false without a key or an answer. */
export async function refreshFromApple(
  admin: Admin,
  row: Pick<AppStoreRow, "original_transaction_id" | "environment">,
  deps: SyncDeps = {},
): Promise<boolean> {
  const config = appStoreApiConfig(deps.env);
  if (!config) return false;
  try {
    const latest = await latestSigned(
      config,
      row.environment,
      row.original_transaction_id,
      deps.fetch,
    );
    const mine = latest.find((l) => l.originalTransactionId === row.original_transaction_id);
    if (!mine) return false;
    const transaction = mine.signedTransactionInfo
      ? await verifySubscriptionTransaction(mine.signedTransactionInfo, deps)
      : null;
    const renewal = mine.signedRenewalInfo
      ? await verifyRenewalInfo(mine.signedRenewalInfo, deps)
      : null;
    if (!transaction || transaction.environment !== row.environment) return false;
    await recordAppStoreData(
      admin,
      { transaction, renewal, reporter: null, authoritative: true },
      deps,
    );
    return true;
  } catch (err) {
    console.error("[app-store] status check failed", err);
    return false;
  }
}

export interface SweepResult {
  scanned: number;
  checked: number;
  failed: number;
}

const BATCH = 200;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Apple retries a failed payment for 60 days; after that a plan is settled. */
const SETTLED_AFTER_MS = 62 * DAY_MS;
/** Leaves room inside the cron's 55-second request. */
const RUN_BUDGET_MS = 40_000;
const APPLE_FAILURES_PER_RUN = 2;

/**
 * Put every claimed plan's truth on its profile, longest unlooked-at first.
 * A plan shown as paid whose time has run out is asked about first; when
 * Apple can't be reached it stays on for `APPLE_UNREACHABLE_GRACE_MS`, and
 * without a key only the renewal leeway applies. Plans that are already right
 * write nothing but `checked_at`. One failing never stops the rest.
 */
export async function sweepPlans(admin: Admin, deps: SyncDeps = {}): Promise<SweepResult> {
  const now = deps.now ?? new Date();
  const startedAt = Date.now();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rowsTable = () => (admin as any).from("app_store_subscriptions");
  const read = () =>
    rowsTable()
      .select("*")
      .not("user_id", "is", null)
      .order("checked_at", { ascending: true, nullsFirst: true });
  const cutoff = new Date(now.getTime() - SETTLED_AFTER_MS).toISOString();
  const reads = await Promise.all([
    // Shown as paid after its end first: access must not outlast it by a whole rotation.
    read().eq("projected", true).lt("expires_at", now.toISOString()).limit(BATCH),
    read().eq("projected", true).not("revoked_at", "is", null).limit(BATCH),
    read().gt("expires_at", cutoff).limit(BATCH),
    // Anything still shown after that is worth ending.
    read().eq("projected", true).lt("expires_at", cutoff).limit(BATCH),
  ]);
  const result: SweepResult = { scanned: 0, checked: 0, failed: 0 };
  for (const r of reads) {
    if (!r.error) continue;
    if (isMissingAppStoreTable(r.error)) return result;
    throw new Error(r.error.message);
  }
  const rows = new Map<string, AppStoreRow>();
  for (const r of reads) {
    for (const row of (r.data ?? []) as AppStoreRow[]) {
      const id = `${row.original_transaction_id}:${row.environment}`;
      if (!rows.has(id)) rows.set(id, row);
    }
  }
  const hasKey = appStoreApiConfig(deps.env) !== null;
  let appleFailures = 0;
  for (const row of rows.values()) {
    if (Date.now() - startedAt > RUN_BUDGET_MS) break;
    if (!row.user_id) continue;
    result.scanned += 1;
    try {
      // First, so a row that always fails goes to the back of the line.
      const key = (q: ReturnType<typeof rowsTable>) =>
        q
          .eq("original_transaction_id", row.original_transaction_id)
          .eq("environment", row.environment);
      const stamped = await key(rowsTable().update({ checked_at: now.toISOString() }));
      if (stamped.error) throw new Error(stamped.error.message);

      const lapsed = new Date(row.expires_at) < now && !isLive(row, now);
      if (lapsed && hasKey && row.projected) {
        const answered =
          appleFailures < APPLE_FAILURES_PER_RUN && (await refreshFromApple(admin, row, deps));
        if (answered) {
          result.checked += 1;
          continue;
        }
        appleFailures += 1;
        const lapsedFor = now.getTime() - new Date(row.expires_at).getTime();
        if (!row.revoked_at && lapsedFor < APPLE_UNREACHABLE_GRACE_MS) continue;
      }
      await projectUser(admin, row.user_id, deps);
      if (row.previous_plan && new Date(row.purchased_at) < now) {
        // Only for the renewal it was about, and only once that period has started.
        const cleared = await key(rowsTable().update({ previous_plan: null }))
          .eq("transaction_id", row.transaction_id)
          .lt("purchased_at", now.toISOString());
        if (cleared.error) throw new Error(cleared.error.message);
      }
    } catch (err) {
      result.failed += 1;
      console.error("[app-store] sweep could not settle a plan", err);
    }
  }
  return result;
}
