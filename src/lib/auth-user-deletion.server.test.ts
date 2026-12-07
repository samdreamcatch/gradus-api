import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { deleteAuthUser, releaseStoreRowsForUser } from "./auth-user-deletion.server";

type Row = Record<string, unknown>;
type Err = { code?: string; message?: string } | null;

/**
 * In-memory tables shaped like the admin client: `select`/`update`/`delete`
 * with chained `.eq` filters, awaited at the end of the chain. `beforeUpdate`
 * lets a test run a competing writer between our read and our write.
 */
function fakeAdmin(
  tables: Record<string, Row[]>,
  opts: {
    missing?: string[];
    failing?: string[];
    authError?: string;
    beforeUpdate?: (table: string) => void;
  } = {},
) {
  const users = new Set(["u-gone", "u-other"]);
  const calls: string[] = [];
  const errFor = (t: string): Err =>
    opts.missing?.includes(t)
      ? { code: "PGRST205", message: "missing" }
      : opts.failing?.includes(t)
        ? { code: "XX000", message: "boom" }
        : null;

  function query(table: string, op: "select" | "update" | "delete", patch?: Row) {
    const filters: [string, unknown][] = [];
    const run = () => {
      calls.push(`${op} ${table}`);
      const error = errFor(table);
      if (error) return { data: null, error };
      const rows = tables[table] ?? [];
      const hit = (r: Row) => filters.every(([c, v]) => r[c] === v);
      if (op === "select") return { data: rows.filter(hit).map((r) => ({ ...r })), error: null };
      if (op === "update") {
        opts.beforeUpdate?.(table);
        for (const r of rows) if (hit(r)) Object.assign(r, patch);
        return { data: null, error: null };
      }
      tables[table] = rows.filter((r) => !hit(r));
      return { data: null, error: null };
    };
    const chain = {
      eq(col: string, val: unknown) {
        filters.push([col, val]);
        return chain;
      },
      then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) {
        return Promise.resolve().then(run).then(resolve, reject);
      },
    };
    return chain;
  }

  const admin = {
    from(table: string) {
      return {
        select: () => query(table, "select"),
        update: (patch: Row) => query(table, "update", patch),
        delete: () => query(table, "delete"),
      };
    },
    auth: {
      admin: {
        deleteUser(id: string) {
          calls.push(`deleteUser ${id}`);
          if (opts.authError) return Promise.resolve({ error: { message: opts.authError } });
          users.delete(id);
          return Promise.resolve({ error: null });
        },
      },
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { admin: admin as any, users, calls, tables };
}

function seed() {
  return {
    app_store_subscriptions: [
      { original_transaction_id: "a1", environment: "Production", user_id: "u-gone", version: 3 },
      { original_transaction_id: "a2", environment: "Production", user_id: "u-other", version: 1 },
    ],
    play_subscriptions: [
      { purchase_token: "p1", user_id: "u-gone", version: 1 },
      { purchase_token: "p2", user_id: "u-other", version: 1 },
    ],
    play_age_signal_installs: [
      { install_id: "i1", user_id: "u-gone" },
      { install_id: "i2", user_id: "u-other" },
    ],
  } as Record<string, Row[]>;
}

describe("deleteAuthUser", () => {
  it("unbinds the store rows, deletes the installs, then removes the user", async () => {
    const f = fakeAdmin(seed());
    await deleteAuthUser(f.admin, "u-gone");

    expect(f.tables.app_store_subscriptions.map((r) => r.user_id)).toEqual([null, "u-other"]);
    expect(f.tables.play_subscriptions.map((r) => r.user_id)).toEqual([null, "u-other"]);
    // The purchase records themselves stay.
    expect(f.tables.app_store_subscriptions).toHaveLength(2);
    expect(f.tables.play_subscriptions).toHaveLength(2);
    expect(f.tables.play_age_signal_installs.map((r) => r.install_id)).toEqual(["i2"]);
    expect(f.users.has("u-gone")).toBe(false);
    // The first release happens before the auth delete.
    expect(f.calls.indexOf("deleteUser u-gone")).toBeGreaterThan(
      f.calls.indexOf("delete play_age_signal_installs"),
    );
  });

  it("bumps the version, so a writer that read the row first cannot put the owner back", async () => {
    const f = fakeAdmin(seed());
    // A webhook read a1 at version 3 while it still named u-gone.
    const staleVersion = 3;
    await deleteAuthUser(f.admin, "u-gone");
    const row = f.tables.app_store_subscriptions[0];
    expect(row.version).toBe(staleVersion + 1);
    // Its compare-and-set (`.eq("version", 3)`) now matches nothing.
    const writerWouldMatch = row.version === staleVersion;
    expect(writerWouldMatch).toBe(false);
    expect(f.tables.play_subscriptions[0].version).toBe(2);
  });

  it("retries a row whose version moved between our read and our write", async () => {
    let raced = false;
    const f = fakeAdmin(seed(), {
      beforeUpdate: (table) => {
        if (table !== "app_store_subscriptions" || raced) return;
        raced = true;
        // A renewal lands first and bumps the version, still naming u-gone.
        f.tables.app_store_subscriptions[0].version = 4;
      },
    });
    await releaseStoreRowsForUser(f.admin, "u-gone");
    expect(f.tables.app_store_subscriptions[0]).toMatchObject({ user_id: null, version: 5 });
  });

  it("clears a row a writer bound during the auth delete, on the second pass", async () => {
    const f = fakeAdmin(seed());
    const realDelete = f.admin.auth.admin.deleteUser;
    f.admin.auth.admin.deleteUser = async (id: string) => {
      // An in-flight writer re-binds p1 between the first pass and the delete.
      f.tables.play_subscriptions[0].user_id = "u-gone";
      return realDelete(id);
    };
    await deleteAuthUser(f.admin, "u-gone");
    expect(f.tables.play_subscriptions[0].user_id).toBeNull();
  });

  it("skips tables that are not created yet", async () => {
    const f = fakeAdmin(seed(), {
      missing: ["app_store_subscriptions", "play_subscriptions", "play_age_signal_installs"],
    });
    await deleteAuthUser(f.admin, "u-gone");
    expect(f.users.has("u-gone")).toBe(false);
  });

  it("keeps the auth user when a store table fails, so a retry can finish", async () => {
    const f = fakeAdmin(seed(), { failing: ["play_subscriptions"] });
    await expect(deleteAuthUser(f.admin, "u-gone")).rejects.toThrow("play_subscriptions");
    expect(f.users.has("u-gone")).toBe(true);
    expect(f.calls.some((c) => c.startsWith("deleteUser"))).toBe(false);
  });

  it("throws when the auth delete fails", async () => {
    const f = fakeAdmin(seed(), { authError: "nope" });
    await expect(deleteAuthUser(f.admin, "u-gone")).rejects.toThrow("nope");
  });
});

describe("releaseStoreRowsForUser", () => {
  it("leaves other accounts' rows alone", async () => {
    const f = fakeAdmin(seed());
    await releaseStoreRowsForUser(f.admin, "u-gone");
    expect(f.tables.app_store_subscriptions[1]).toMatchObject({ user_id: "u-other", version: 1 });
    expect(f.tables.play_subscriptions[1]).toMatchObject({ user_id: "u-other", version: 1 });
    expect(f.tables.play_age_signal_installs).toEqual([{ install_id: "i2", user_id: "u-other" }]);
  });
});

describe("every auth user deletion goes through deleteAuthUser", () => {
  // A user created a moment earlier in the same request owns no store rows:
  // the signup rollback keeps exactly one plain delete.
  const allowed: Record<string, number> = {
    "src/lib/auth-user-deletion.server.ts": 1,
    "src/lib/athlete-signup.server.ts": 1,
  };

  it("has no other deleteUser call", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) {
          const count = (readFileSync(path, "utf8").match(/\.deleteUser\s*\(/g) ?? []).length;
          if (count !== (allowed[path] ?? 0)) offenders.push(`${path} (${count})`);
        }
      }
    };
    walk("src");
    expect(offenders).toEqual([]);
  });
});
