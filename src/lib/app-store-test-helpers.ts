/** Test-only: an in-memory Supabase-shaped fake and App Store payload builders. */
import { signTestJws, TEST_ROOTS } from "./apple-signed-data.test-helpers";

/* eslint-disable @typescript-eslint/no-explicit-any */
export type Row = Record<string, any>;

const UNIQUE: Record<string, string[]> = {
  app_store_subscriptions: ["original_transaction_id", "environment"],
  play_subscriptions: ["purchase_token"],
  billing_events: ["stripe_event_id"],
};
const DEFAULTS: Record<string, Row> = {
  app_store_subscriptions: {
    user_id: null,
    account_token: null,
    revoked_at: null,
    auto_renew: null,
    next_product_id: null,
    in_billing_retry: false,
    grace_expires_at: null,
    renewal_signed_at: null,
    projected: false,
    projected_columns: null,
    checked_at: null,
    displaced_web: null,
    previous_plan: null,
    prior_entitlement: null,
    version: 1,
  },
  play_subscriptions: {
    linked_purchase_token: null,
    superseded_by: null,
    user_id: null,
    account_token: null,
    base_plan_id: null,
    offer_id: null,
    next_product_id: null,
    started_at: null,
    expires_at: null,
    auto_renew: null,
    trialing: false,
    acknowledged: false,
    refused_at: null,
    refusal_reason: null,
    refund_revoked_at: null,
    expired_purchase_token: null,
    expired_account_token: null,
    replaced_at: null,
    revoked_at: null,
    latest_order_id: null,
    projected: false,
    projected_columns: null,
    displaced_web: null,
    prior_entitlement: null,
    version: 1,
    checked_at: null,
  },
};

export interface FakeOptions {
  /** Tables that do not exist yet. */
  missing?: string[];
  /** Runs before each write; may mutate `tables` to simulate a concurrent writer. */
  beforeWrite?: (table: string, mode: string, tables: Record<string, Row[]>, payload: any) => void;
}

export function fakeAdmin(seed: Record<string, Row[]>, opts: FakeOptions = {}) {
  const tables: Record<string, Row[]> = {};
  for (const [k, v] of Object.entries(seed)) tables[k] = v.map((r) => ({ ...r }));
  const writes: { table: string; mode: string; payload: any }[] = [];

  function from(table: string) {
    const st = {
      filters: [] as ((r: Row) => boolean)[],
      mode: "select",
      payload: null as any,
      columns: "*",
      order: null as null | { c: string; asc: boolean; nullsFirst: boolean },
      limit: Infinity,
    };
    // Only the columns asked for come back, so a forgotten one shows.
    const pick = (r: Row): Row =>
      // Embedded relations ("x!inner(...)") come back whole.
      st.columns === "*" || st.columns.includes("(")
        ? { ...r }
        : Object.fromEntries(st.columns.split(",").map((c) => [c.trim(), r[c.trim()] ?? null]));
    const exec = (): { data: any; error: any } => {
      if (opts.missing?.includes(table)) {
        return { data: null, error: { code: "PGRST205", message: "no table" } };
      }
      tables[table] ??= [];
      if (st.mode !== "select") {
        opts.beforeWrite?.(table, st.mode, tables, st.payload);
        writes.push({ table, mode: st.mode, payload: st.payload });
      }
      if (st.mode === "insert") {
        const row = { ...(DEFAULTS[table] ?? {}), ...st.payload };
        const uk = UNIQUE[table];
        if (uk && tables[table].some((ex) => uk.every((k) => ex[k] === row[k]))) {
          return { data: null, error: { code: "23505", message: "duplicate key" } };
        }
        tables[table].push(row);
        return { data: [{ ...row }], error: null };
      }
      let rows = tables[table].filter((r) => st.filters.every((f) => f(r)));
      if (st.mode === "select" && st.order) {
        const { c, asc, nullsFirst } = st.order;
        rows = [...rows].sort((a, b) => {
          const x = a[c] ?? null;
          const y = b[c] ?? null;
          if (x === y) return 0;
          if (x === null) return nullsFirst ? -1 : 1;
          if (y === null) return nullsFirst ? 1 : -1;
          return (x < y ? -1 : 1) * (asc ? 1 : -1);
        });
      }
      if (st.mode === "select") rows = rows.slice(0, st.limit);
      if (st.mode === "update") {
        for (const r of rows) Object.assign(r, st.payload);
      }
      return { data: rows.map(pick), error: null };
    };
    const api: any = {
      select: (c?: string) => ((st.columns = c ?? "*"), api),
      insert: (p: any) => ((st.mode = "insert"), (st.payload = p), api),
      update: (p: any) => ((st.mode = "update"), (st.payload = p), api),
      eq: (c: string, v: unknown) => (st.filters.push((r) => r[c] === v), api),
      is: (c: string, v: unknown) => (st.filters.push((r) => (r[c] ?? null) === v), api),
      not: (c: string, _op: string, v: unknown) => (
        st.filters.push((r) => (r[c] ?? null) !== v),
        api
      ),
      in: (c: string, vs: unknown[]) => (st.filters.push((r) => vs.includes(r[c])), api),
      neq: (c: string, v: unknown) => (st.filters.push((r) => r[c] !== v), api),
      gt: (c: string, v: any) => (st.filters.push((r) => r[c] > v), api),
      lt: (c: string, v: any) => (st.filters.push((r) => r[c] < v), api),
      order: (c: string, o: { ascending?: boolean; nullsFirst?: boolean } = {}) => (
        (st.order = { c, asc: o.ascending !== false, nullsFirst: !!o.nullsFirst }),
        api
      ),
      limit: (n: number) => ((st.limit = n), api),
      maybeSingle: async () => {
        const res = exec();
        return res.error ? res : { data: res.data[0] ?? null, error: null };
      },
      single: async () => {
        const res = exec();
        return res.error ? res : { data: res.data[0] ?? null, error: null };
      },
      then: (ok: any, bad?: any) => Promise.resolve(exec()).then(ok, bad),
    };
    return api;
  }
  // `commit_store_projection` (and its predecessor `commit_app_store_projection`),
  // as the migrations define them. `missing` may name either function.
  async function rpc(name: string, p: any) {
    if (name !== "commit_app_store_projection" && name !== "commit_store_projection") {
      return { data: null, error: null };
    }
    if (opts.missing?.includes(name)) {
      return { data: null, error: { code: "PGRST202", message: `function ${name} not found` } };
    }
    const table = p.p_role === "coach" ? "coach_profiles" : "parent_profiles";
    opts.beforeWrite?.(table, "rpc", tables, p.p_profile);
    const rowOf = (r: any) =>
      (r.store ?? "apple") === "google_play"
        ? (tables.play_subscriptions ?? []).find(
            (x) => x.purchase_token === r.purchase_token && x.user_id === p.p_user_id,
          )
        : (tables.app_store_subscriptions ?? []).find(
            (x) =>
              x.original_transaction_id === r.original_transaction_id &&
              x.environment === r.environment &&
              x.user_id === p.p_user_id,
          );
    if (p.p_rows.some((r: any) => rowOf(r)?.version !== r.version)) {
      return { data: false, error: null };
    }
    const profile = tables[table].find((x) => x.user_id === p.p_user_id);
    const same = (a: any, b: any) =>
      (a ?? null) === (b ?? null) || (!!a && !!b && Date.parse(a) === Date.parse(b));
    const guards =
      table === "coach_profiles"
        ? [
            "subscription_status",
            "subscription_tier",
            "current_period_end",
            "entitlement",
            "organization_id",
          ]
        : ["subscription_status", "current_period_end"];
    if (!profile || guards.some((k) => !same(profile[k], p.p_expected[k]))) {
      return { data: false, error: null };
    }
    Object.assign(profile, p.p_profile);
    if (Object.keys(p.p_profile).length) writes.push({ table, mode: "rpc", payload: p.p_profile });
    for (const r of p.p_rows) {
      if (!r.mark) continue;
      const row = rowOf(r)!;
      Object.assign(row, r.mark, { version: row.version + 1 });
    }
    return { data: true, error: null };
  }
  return { from, rpc, tables, writes } as any;
}

export const NOW = new Date("2027-03-01T12:00:00Z");
export const DAY = 86_400_000;
export const COACH_USER = "0a0a0a0a-0000-4000-8000-000000000001";
export const OTHER_COACH_USER = "0a0a0a0a-0000-4000-8000-000000000002";
export const PARENT_USER = "0a0a0a0a-0000-4000-8000-000000000003";
export const ATHLETE_USER = "0a0a0a0a-0000-4000-8000-000000000004";

export const PRO = "training.gradus.app.coachpro.monthly";
export const COACH = "training.gradus.app.coach.monthly";
export const TEAM = "training.gradus.app.team.monthly";

export const coachRow = (over: Row = {}): Row => ({
  id: "coach-1",
  user_id: COACH_USER,
  entitlement: "pending",
  organization_id: null,
  subscription_tier: null,
  subscription_status: null,
  subscription_environment: null,
  stripe_subscription_id: null,
  trial_ends_at: null,
  current_period_end: null,
  founding_coach: false,
  founding_pro_trial_used: false,
  free_access_until: null,
  ...over,
});
export const parentRow = (over: Row = {}): Row => ({
  id: "parent-1",
  user_id: PARENT_USER,
  subscription_status: null,
  subscription_environment: null,
  stripe_subscription_id: null,
  current_period_end: null,
  ...over,
});

export const tx = (over: Row = {}): Row => ({
  transactionId: "1000",
  originalTransactionId: "1000",
  bundleId: "training.gradus.app",
  productId: PRO,
  type: "Auto-Renewable Subscription",
  environment: "Production",
  purchaseDate: NOW.getTime() - DAY,
  expiresDate: NOW.getTime() + 29 * DAY,
  signedDate: NOW.getTime() - 60_000,
  appAccountToken: COACH_USER,
  price: 70_000,
  currency: "USD",
  ...over,
});
export const renewal = (over: Row = {}): Row => ({
  originalTransactionId: "1000",
  environment: "Production",
  signedDate: NOW.getTime() - 60_000,
  autoRenewStatus: 1,
  autoRenewProductId: PRO,
  ...over,
});

export const sign = (payload: Row) => signTestJws(payload);

export function deps(over: Row = {}): any {
  const pushed: string[][] = [];
  return {
    now: NOW,
    roots: TEST_ROOTS,
    env: {},
    notify: async (_: unknown, users: string[]) => void pushed.push(users),
    readWebPlan: async () => null,
    pushed,
    ...over,
  };
}

export async function notification(
  type: string,
  transaction: Row | null,
  renewalInfo: Row | null = null,
  over: Row = {},
): Promise<Request> {
  const signedPayload = await sign({
    notificationType: type,
    notificationUUID: crypto.randomUUID(),
    version: "2.0",
    signedDate: NOW.getTime(),
    data: {
      bundleId: "training.gradus.app",
      environment: transaction?.environment ?? renewalInfo?.environment ?? "Production",
      ...(transaction ? { signedTransactionInfo: await sign(transaction) } : {}),
      ...(renewalInfo ? { signedRenewalInfo: await sign(renewalInfo) } : {}),
    },
    ...over,
  });
  return new Request("https://x/api/public/webhooks/app-store", {
    method: "POST",
    body: JSON.stringify({ signedPayload }),
  });
}
