import { describe, expect, it } from "bun:test";
import { ApiError } from "./api/errors";
import {
  BLOCKED_MESSAGE,
  blockedError,
  getSellerSuspension,
  isBannedAuthError,
  restoreSeller,
  suspendSeller,
  suspendedCoachIds,
} from "./seller-suspension.server";

/* eslint-disable @typescript-eslint/no-explicit-any */

type Row = Record<string, any>;

/** Tables, the auth admin's ban calls, and the session RPC, in memory. */
function fakeAdmin(opts: { tables?: Record<string, Row[]>; missingTable?: boolean } = {}) {
  const tables: Record<string, Row[]> = {
    coach_profiles: [{ id: "coach-1", user_id: "user-coach" }],
    seller_suspensions: [],
    soft_deleted_users: [],
    ...opts.tables,
  };
  const bans: { userId: string; ban: string }[] = [];
  const rpcs: { fn: string; args: any }[] = [];
  const missing = { data: null, error: { code: "PGRST205", message: "schema cache" } };
  const from = (table: string) => {
    const filters: [string, unknown][] = [];
    let op: "select" | "upsert" | "delete" = "select";
    let payload: Row | null = null;
    const q: any = {};
    q.select = () => q;
    q.eq = (c: string, v: unknown) => (filters.push([c, v]), q);
    q.upsert = (p: Row) => ((op = "upsert"), (payload = p), q);
    q.delete = () => ((op = "delete"), q);
    const run = () => {
      if (opts.missingTable && table === "seller_suspensions") return missing;
      const all = (tables[table] ??= []);
      const hit = all.filter((r) => filters.every(([c, v]) => r[c] === v));
      if (op === "upsert") {
        tables[table] = [...all.filter((r) => r.coach_id !== payload!.coach_id), payload!];
        return { data: null, error: null };
      }
      if (op === "delete") {
        tables[table] = all.filter((r) => !hit.includes(r));
        return { data: null, error: null };
      }
      return { data: hit, error: null };
    };
    q.maybeSingle = async () => {
      const r = run();
      return r.error ? r : { data: (r.data as Row[])[0] ?? null, error: null };
    };
    q.then = (resolve: (v: unknown) => void) => resolve(run());
    return q;
  };
  const admin = {
    from,
    rpc: async (fn: string, args: any) => (rpcs.push({ fn, args }), { data: 1, error: null }),
    auth: {
      admin: {
        updateUserById: async (userId: string, attrs: { ban_duration: string }) => {
          bans.push({ userId, ban: attrs.ban_duration });
          return { data: {}, error: null };
        },
        getUserById: async () => ({ data: { user: { email: "admin@gradus.test" } }, error: null }),
      },
    },
  } as any;
  return { admin, tables, bans, rpcs };
}

describe("isBannedAuthError", () => {
  it("recognises Supabase Auth's banned refusal in its shapes, and nothing else", () => {
    expect(isBannedAuthError({ error_code: "user_banned" })).toBe(true);
    expect(isBannedAuthError({ code: "user_banned" })).toBe(true);
    expect(isBannedAuthError({ msg: "User is banned" })).toBe(true);
    expect(isBannedAuthError({ error_code: "invalid_credentials" })).toBe(false);
    expect(isBannedAuthError(null)).toBe(false);
  });

  it("the blocked error says so in the admin's words", () => {
    const e = blockedError();
    expect(e).toBeInstanceOf(ApiError);
    expect(e.status).toBe(403);
    expect(e.code).toBe("account_blocked");
    expect(e.message).toBe(BLOCKED_MESSAGE);
    expect(BLOCKED_MESSAGE).toBe("You are blocked by admin.");
  });
});

describe("suspending a seller", () => {
  it("records why and by whom, bans the account, and ends its sessions", async () => {
    const { admin, tables, bans, rpcs } = fakeAdmin();
    const state = await suspendSeller(admin, "coach-1", "  Selling stolen plans ", "user-admin");
    expect(state).toMatchObject({ suspended: true, reason: "Selling stolen plans" });
    expect(state.suspendedBy).toBe("admin@gradus.test");
    expect(tables.seller_suspensions).toHaveLength(1);
    expect(bans).toEqual([{ userId: "user-coach", ban: "876000h" }]);
    expect(rpcs).toEqual([{ fn: "admin_revoke_user_sessions", args: { p_user_id: "user-coach" } }]);
    expect((await suspendedCoachIds(admin)).has("coach-1")).toBe(true);
  });

  it("an admin can't suspend their own account", async () => {
    const { admin, bans } = fakeAdmin();
    await expect(suspendSeller(admin, "coach-1", "test", "user-coach")).rejects.toMatchObject({
      status: 400,
    });
    expect(bans).toHaveLength(0);
  });

  it("an unknown seller is not found", async () => {
    const { admin } = fakeAdmin();
    await expect(suspendSeller(admin, "nobody", "reason", "user-admin")).rejects.toMatchObject({
      status: 404,
    });
  });

  it("before the migration, suspending is refused and nobody is hidden", async () => {
    const { admin, bans } = fakeAdmin({ missingTable: true });
    await expect(suspendSeller(admin, "coach-1", "reason", "user-admin")).rejects.toMatchObject({
      status: 503,
    });
    expect(bans).toHaveLength(0);
    expect((await suspendedCoachIds(admin)).size).toBe(0);
    expect((await getSellerSuspension(admin, "coach-1")).available).toBe(false);
  });
});

describe("restoring a seller", () => {
  const suspended = {
    seller_suspensions: [
      {
        coach_id: "coach-1",
        user_id: "user-coach",
        reason: "x",
        suspended_by: null,
        suspended_at: "2026-12-01T00:00:00Z",
      },
    ],
  };

  it("lifts the ban and lists them again", async () => {
    const { admin, bans, tables } = fakeAdmin({ tables: suspended });
    const state = await restoreSeller(admin, "coach-1");
    expect(state.suspended).toBe(false);
    expect(bans).toEqual([{ userId: "user-coach", ban: "none" }]);
    expect(tables.seller_suspensions).toHaveLength(0);
  });

  it("a soft-deleted account keeps its ban", async () => {
    const { admin, bans } = fakeAdmin({
      tables: { ...suspended, soft_deleted_users: [{ user_id: "user-coach" }] },
    });
    expect((await restoreSeller(admin, "coach-1")).suspended).toBe(false);
    expect(bans).toHaveLength(0);
  });
});
