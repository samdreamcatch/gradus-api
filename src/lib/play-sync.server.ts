/**
 * The Google Play reconcile job (Android PRD §6.8 D "The reconcile job"),
 * hourly → `POST /api/public/hooks/play-sync` (not scheduled yet: migration
 * 20261128120000 says why). Each run takes, longest-unchecked first, with a
 * per-run budget:
 *
 *   1. refused rows not yet revoked: retry the revoke; never acknowledge them;
 *   2. rows still unacknowledged and bound to an account: acknowledge them
 *      (the three-day window is the hard deadline). Unattributed rows are
 *      left alone and flagged to Admin → Billing after 24 hours;
 *   3. rows replaced by a plan change whose new token has not landed: read again;
 *   4. live rows whose `expires_at` has passed with no news;
 *   5. rows not read in 24 hours that are live, in grace or on hold;
 *   6. a page of the Voided Purchases API, the backstop for a missed void.
 *
 * When Google can't be reached, a lapsed row keeps access for
 * `GOOGLE_UNREACHABLE_GRACE_MS` and then ends, matching Apple's sweep.
 */
import type { supabaseAdmin } from "@/integrations/supabase/client.server";
import { PlayApiError } from "./play-api.server";
import { isLive, playStatus, type PlayRow } from "./play-state";
import {
  acknowledge,
  isMissingPlayTable,
  playApi,
  recordPlayToken,
  revoke,
  type PlayDeps,
} from "./play-subscriptions.server";
import { projectUser } from "./store-projection.server";

type Admin = typeof supabaseAdmin;

export const GOOGLE_UNREACHABLE_GRACE_MS = 6 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Google keeps a purchase token readable for 60 days after expiry; after that a row is final. */
const FINAL_AFTER_MS = 62 * DAY_MS;
/** The Voided Purchases API looks back 30 days at most. */
export const VOIDED_LOOKBACK_MS = 30 * DAY_MS;
/** Unattributed purchases are flagged to Admin → Billing after this long (§6.8 B 6). */
export const UNATTRIBUTED_FLAG_AFTER_MS = DAY_MS;
const BATCH = 100;
/** States that say the plan runs or may recover; past `expires_at` with no news they are asked about. */
const LIVE_LOOKING_STATES = [
  "SUBSCRIPTION_STATE_ACTIVE",
  "SUBSCRIPTION_STATE_IN_GRACE_PERIOD",
  "SUBSCRIPTION_STATE_CANCELED",
  "SUBSCRIPTION_STATE_ON_HOLD",
  "SUBSCRIPTION_STATE_PAUSED",
];
/** Leaves room inside the cron's 55-second request. */
const RUN_BUDGET_MS = 40_000;
const GOOGLE_FAILURES_PER_RUN = 3;

export interface PlaySweepResult {
  scanned: number;
  checked: number;
  revoked: number;
  acknowledged: number;
  voided: number;
  flagged: number;
  failed: number;
}

export async function sweepPlayPlans(admin: Admin, deps: PlayDeps = {}): Promise<PlaySweepResult> {
  const now = deps.now ?? new Date();
  const startedAt = Date.now();
  const result: PlaySweepResult = {
    scanned: 0,
    checked: 0,
    revoked: 0,
    acknowledged: 0,
    voided: 0,
    flagged: 0,
    failed: 0,
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows = () => (admin as any).from("play_subscriptions");
  const read = () => rows().select("*").order("checked_at", { ascending: true, nullsFirst: true });
  const outOfTime = () => Date.now() - startedAt > RUN_BUDGET_MS;
  const nowIso = now.toISOString();
  const dayAgo = new Date(now.getTime() - DAY_MS).toISOString();
  const finalCutoff = new Date(now.getTime() - FINAL_AFTER_MS).toISOString();

  const reads = await Promise.all([
    read().not("refused_at", "is", null).is("refund_revoked_at", null).limit(BATCH),
    read().eq("acknowledged", false).is("refused_at", null).limit(BATCH),
    read().not("replaced_at", "is", null).is("superseded_by", null).limit(BATCH),
    read()
      .in("subscription_state", LIVE_LOOKING_STATES)
      .lt("expires_at", nowIso)
      .gt("expires_at", finalCutoff)
      .limit(BATCH),
    read()
      .not("user_id", "is", null)
      .lt("checked_at", dayAgo)
      .gt("expires_at", finalCutoff)
      .limit(BATCH),
    read().not("user_id", "is", null).is("checked_at", null).limit(BATCH),
  ]);
  for (const r of reads) {
    if (!r.error) continue;
    if (isMissingPlayTable(r.error)) return result;
    throw new Error(r.error.message);
  }
  const [refused, unacknowledged, replaced, lapsed, stale, fresh] = reads.map(
    (r) => (r.data ?? []) as PlayRow[],
  );

  let api;
  try {
    api = playApi(deps);
  } catch {
    api = null;
  }
  let googleFailures = 0;
  const canAsk = () => api !== null && googleFailures < GOOGLE_FAILURES_PER_RUN;
  const stamp = async (row: PlayRow) => {
    const res = await rows()
      .update({ checked_at: nowIso })
      .eq("purchase_token", row.purchase_token);
    if (res.error) throw new Error(res.error.message);
  };
  /** Re-read Google for one token and record it; false when Google could not be asked. */
  const reread = async (row: PlayRow): Promise<boolean> => {
    if (!canAsk()) return false;
    try {
      await recordPlayToken(admin, { purchaseToken: row.purchase_token, reporter: null }, deps);
      return true;
    } catch (err) {
      if (err instanceof PlayApiError && err.notFound) return true;
      googleFailures += 1;
      console.error("[play] sweep could not read Google", err);
      return false;
    }
  };

  // 1. Refusals whose revoke failed: try again; never acknowledge.
  for (const row of refused) {
    if (outOfTime()) break;
    result.scanned += 1;
    try {
      await stamp(row);
      if (api && canAsk() && (await revoke(admin, api, row))) result.revoked += 1;
    } catch (err) {
      result.failed += 1;
      console.error("[play] sweep could not revoke", err);
    }
  }

  // 2. Acknowledgements owed; unattributed rows flagged after a day.
  for (const row of unacknowledged) {
    if (outOfTime()) break;
    result.scanned += 1;
    try {
      await stamp(row);
      if (!row.user_id) {
        if (
          Date.parse(row.created_at ?? row.fetched_at) <
          now.getTime() - UNATTRIBUTED_FLAG_AFTER_MS
        ) {
          if (await flagUnattributed(admin, row, now)) result.flagged += 1;
        }
        continue;
      }
      if (playStatus(row, now) === "pending") continue;
      if (api && canAsk() && (await acknowledge(admin, api, row))) result.acknowledged += 1;
    } catch (err) {
      result.failed += 1;
      console.error("[play] sweep could not acknowledge", err);
    }
  }

  // 3–5. Rows whose truth may have moved: read Google again and project.
  const seen = new Set<string>();
  for (const row of [...replaced, ...lapsed, ...stale, ...fresh]) {
    if (outOfTime()) break;
    if (seen.has(row.purchase_token) || row.refused_at) continue;
    seen.add(row.purchase_token);
    result.scanned += 1;
    try {
      await stamp(row);
      const answered = await reread(row);
      if (answered) {
        result.checked += 1;
        continue;
      }
      if (!row.user_id) continue;
      const lapsedFor = now.getTime() - Date.parse(row.expires_at ?? row.fetched_at);
      if (row.projected && !isLive(row, now) && lapsedFor < GOOGLE_UNREACHABLE_GRACE_MS) continue;
      await projectUser(admin, row.user_id, deps);
    } catch (err) {
      result.failed += 1;
      console.error("[play] sweep could not settle a plan", err);
    }
  }

  // 6. The Voided Purchases backstop.
  if (api && canAsk() && !outOfTime()) {
    try {
      const voided = await api.listVoidedSubscriptions(
        now.getTime() - VOIDED_LOOKBACK_MS,
        now.getTime(),
      );
      for (const v of voided) {
        if (outOfTime()) break;
        const res = await rows().select("*").eq("purchase_token", v.purchaseToken).maybeSingle();
        if (res.error) throw new Error(res.error.message);
        const row = res.data as PlayRow | null;
        if (!row || row.revoked_at) continue;
        // An earlier period's refund changes nothing; Google's state settles it.
        const recorded = await recordPlayToken(
          admin,
          {
            purchaseToken: row.purchase_token,
            reporter: null,
            eventAt: v.voidedTimeMillis ? new Date(v.voidedTimeMillis) : now,
            voided: true,
          },
          deps,
        );
        if (recorded.row?.revoked_at) result.voided += 1;
      }
    } catch (err) {
      result.failed += 1;
      googleFailures += 1;
      console.error("[play] voided purchases poll failed", err);
    }
  }
  return result;
}

/** One Admin → Billing row per unattributed purchase (a Play Store promo redemption nobody reported). */
async function flagUnattributed(admin: Admin, row: PlayRow, now: Date): Promise<boolean> {
  const { error } = await admin.from("billing_events").insert({
    user_id: null,
    stripe_event_id: `google_play_unattributed_${row.purchase_token.slice(0, 64)}`,
    event_type: "google_play.unattributed_purchase",
    environment: row.environment === "Test" ? "sandbox" : "live",
    payload: {
      provider: "google_play",
      product_id: row.product_id,
      started_at: row.started_at,
      flagged_at: now.toISOString(),
    },
  });
  if (error) {
    if ((error as { code?: string }).code === "23505") return false;
    console.error("[play] could not flag an unattributed purchase", error);
    return false;
  }
  return true;
}
