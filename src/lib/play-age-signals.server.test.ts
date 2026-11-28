import { describe, expect, it } from "bun:test";
import {
  PLAY_INSTALL_ENVIRONMENT,
  PLAY_REVOKED_REASON,
  RESTORE_EXEMPTION_SOURCE,
  exemptionId,
  listPausedAthletes,
  pausedViaFor,
} from "./app-store-notifications.server";
import {
  importPlayRevocations,
  parsePlayRevocationsCsv,
  registerPlayInstall,
} from "./play-age-signals.server";
import type { PushMessage } from "./push-notify.server";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

const UNIQUE: Record<string, string[]> = {
  play_age_signal_installs: ["user_id", "install_id"],
  play_revoked_installs: ["install_id"],
  webhook_receipts: ["source", "external_id"],
  app_store_app_transactions: ["app_transaction_id", "environment", "athlete_id"],
  app_store_rescinded_transactions: ["app_transaction_id", "environment"],
};

/** A row-store fake covering the query shapes these modules issue. */
function fakeAdmin(seed: Record<string, Row[]>) {
  const tables: Record<string, Row[]> = {};
  for (const [k, v] of Object.entries(seed)) tables[k] = v.map((r) => ({ ...r }));
  function from(table: string) {
    const st = {
      filters: [] as Array<(r: Row) => boolean>,
      mode: "select" as string,
      payload: null as any,
      ignoreDuplicates: false,
    };
    const exec = (): { data: any; error: any } => {
      tables[table] ??= [];
      const uk = UNIQUE[table];
      const clash = (r: Row) => tables[table].find((ex) => uk?.every((k) => ex[k] === r[k]));
      if (st.mode === "insert") {
        const rows: Row[] = Array.isArray(st.payload) ? st.payload : [st.payload];
        if (uk && rows.some((r) => clash(r))) {
          return { data: null, error: { code: "23505", message: "duplicate key" } };
        }
        tables[table].push(...rows.map((r) => ({ ...r })));
        return { data: rows, error: null };
      }
      if (st.mode === "upsert") {
        const rows: Row[] = Array.isArray(st.payload) ? st.payload : [st.payload];
        const inserted: Row[] = [];
        for (const r of rows) {
          const existing = clash(r);
          if (existing) {
            if (!st.ignoreDuplicates) Object.assign(existing, r);
            continue;
          }
          tables[table].push({ first_seen_at: r.last_seen_at, ...r });
          inserted.push(r);
        }
        return { data: inserted, error: null };
      }
      const rows = tables[table].filter((r) => st.filters.every((f) => f(r)));
      if (st.mode === "update") {
        for (const r of rows) Object.assign(r, st.payload);
        return { data: rows, error: null };
      }
      return { data: rows, error: null };
    };
    const api: any = {
      select: () => api,
      insert: (p: any) => ((st.mode = "insert"), (st.payload = p), api),
      update: (p: any) => ((st.mode = "update"), (st.payload = p), api),
      upsert: (p: any, o?: { ignoreDuplicates?: boolean }) => (
        (st.mode = "upsert"),
        (st.payload = p),
        (st.ignoreDuplicates = !!o?.ignoreDuplicates),
        api
      ),
      eq: (c: string, v: unknown) => (st.filters.push((r) => r[c] === v), api),
      is: (c: string, v: unknown) => (st.filters.push((r) => (r[c] ?? null) === v), api),
      in: (c: string, vs: unknown[]) => (st.filters.push((r) => vs.includes(r[c])), api),
      maybeSingle: async () => {
        const res = exec();
        return res.error ? res : { data: res.data[0] ?? null, error: null };
      },
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve(exec()).then(resolve, reject),
    };
    return api;
  }
  return { from, tables } as any;
}

const NOW = new Date("2027-03-01T12:00:00Z");
const ATHLETE = "aaaaaaaa-0000-4000-8000-000000000001";
const SIBLING = "aaaaaaaa-0000-4000-8000-000000000002";
const PARENT = "pppppppp-0000-4000-8000-000000000001";
const PARENT_USER = "uuuuuuuu-0000-4000-8000-00000000000a";
const ATHLETE_USER = "uuuuuuuu-0000-4000-8000-00000000000b";
const SIBLING_USER = "uuuuuuuu-0000-4000-8000-00000000000d";
const COACH = "cccccccc-0000-4000-8000-000000000001";
const COACH_USER = "uuuuuuuu-0000-4000-8000-00000000000c";
const INSTALL = "play-install-7f3a";

function seed(): Record<string, Row[]> {
  return {
    athletes: [
      {
        id: ATHLETE,
        user_id: ATHLETE_USER,
        parent_id: PARENT,
        first_name: "Ava",
        account_state: "active",
      },
      {
        id: SIBLING,
        user_id: SIBLING_USER,
        parent_id: PARENT,
        first_name: "Bo",
        account_state: "active",
      },
    ],
    parent_profiles: [
      {
        id: PARENT,
        user_id: PARENT_USER,
        first_name: "Pat",
        last_name: "Lee",
        adult_verified_at: null,
      },
    ],
    coach_profiles: [{ id: COACH, user_id: COACH_USER }],
    coach_athletes: [{ athlete_id: ATHLETE, coach_id: COACH }],
    athlete_guardians: [],
    guardian_consents: [
      { id: "gc-1", athlete_id: ATHLETE, parent_id: PARENT, scope: "messaging", revoked_at: null },
      {
        id: "gc-2",
        athlete_id: ATHLETE,
        parent_id: PARENT,
        scope: "coach_connect",
        revoked_at: null,
      },
    ],
    play_age_signal_installs: [],
    play_revoked_installs: [],
    webhook_receipts: [],
    app_store_app_transactions: [],
    app_store_rescinded_transactions: [],
  };
}

function deps(now = NOW) {
  const pushed: { users: string[]; message: PushMessage }[] = [];
  const notify = async (_admin: unknown, users: Iterable<string>, message: PushMessage) => {
    pushed.push({ users: Array.from(users), message });
    return { recipients: 0, tokens: 0, sent: 0, failed: 0, pruned: 0 };
  };
  return { now, notify: notify as any, pushed };
}
const athlete = (admin: any, id = ATHLETE) => admin.tables.athletes.find((a: Row) => a.id === id);

describe("registerPlayInstall (POST /api/v1/me/play-install)", () => {
  it("binds the signed-in athlete to the install, once; never a parent or coach", async () => {
    const admin = fakeAdmin(seed());
    const d = deps();
    expect(await registerPlayInstall(admin, ATHLETE_USER, { installId: INSTALL }, d)).toEqual({
      ok: true,
      bound: true,
    });
    await registerPlayInstall(admin, ATHLETE_USER, { installId: INSTALL }, d);
    expect(admin.tables.play_age_signal_installs).toHaveLength(1);
    expect(admin.tables.play_age_signal_installs[0]).toMatchObject({
      user_id: ATHLETE_USER,
      install_id: INSTALL,
      athlete_id: ATHLETE,
    });
    expect(await registerPlayInstall(admin, PARENT_USER, { installId: INSTALL }, d)).toEqual({
      ok: true,
      bound: false,
    });
    expect(await registerPlayInstall(admin, COACH_USER, { installId: INSTALL }, d)).toEqual({
      ok: true,
      bound: false,
    });
    expect(await registerPlayInstall(admin, "nobody", { installId: INSTALL }, d)).toEqual({
      ok: true,
      bound: false,
    });
    expect(admin.tables.play_age_signal_installs).toHaveLength(1);
    expect(athlete(admin).account_state).toBe("active");
    expect(d.pushed).toEqual([]);
  });

  it("pauses an athlete who binds to an install revoked earlier, with the Google Play copy; an admin restore after the revocation exempts them", async () => {
    const s = seed();
    s.play_revoked_installs = [{ install_id: INSTALL, revoked_at: "2027-02-20T10:00:00Z" }];
    const admin = fakeAdmin(s);
    const d = deps();
    await registerPlayInstall(admin, ATHLETE_USER, { installId: INSTALL }, d);
    expect(athlete(admin).account_state).toBe("paused");
    expect(
      admin.tables.guardian_consents.every((c: Row) => c.revoked_reason === PLAY_REVOKED_REASON),
    ).toBe(true);
    const record = admin.tables.webhook_receipts.find(
      (r: Row) => r.source === "app_store_pause" && r.external_id === ATHLETE,
    );
    expect(record.payload).toEqual({ priorState: "active", via: "google_play" });
    expect(d.pushed.map((p) => p.users)).toEqual([[PARENT_USER], [COACH_USER]]);
    expect(d.pushed[0].message.body).toContain("through Google Play (Family Link)");
    expect(d.pushed[0].message.type).toBe("consent_rescinded");
    expect((await pausedViaFor(admin, [ATHLETE])).get(ATHLETE)).toBe("google_play");

    // The sibling was restored by an admin after that revocation: binding does not pause them.
    const exempt = fakeAdmin(s);
    exempt.tables.webhook_receipts.push({
      source: RESTORE_EXEMPTION_SOURCE,
      external_id: exemptionId(SIBLING, PLAY_INSTALL_ENVIRONMENT, INSTALL),
      received_at: "2027-02-25T10:00:00Z",
    });
    const d2 = deps();
    await registerPlayInstall(exempt, SIBLING_USER, { installId: INSTALL }, d2);
    expect(athlete(exempt, SIBLING).account_state).toBe("active");
    expect(d2.pushed).toEqual([]);
  });
});

describe("parsePlayRevocationsCsv", () => {
  it("reads the install id and time by header name, a header-less file, epoch millis, and counts unreadable lines", () => {
    const headed = parsePlayRevocationsCsv(
      "﻿Package,Install ID,Revocation time (UTC)\ncom.x,abc,2026-11-20T14:05:00Z\ncom.x,,2026-11-20T14:05:00Z\ncom.x,def,not a date\n",
    );
    expect(headed).toEqual({
      rows: [{ installId: "abc", revokedAt: "2026-11-20T14:05:00.000Z" }],
      malformed: 2,
    });
    expect(parsePlayRevocationsCsv("ghi,1763647500000\n")).toEqual({
      rows: [{ installId: "ghi", revokedAt: "2025-11-20T14:05:00.000Z" }],
      malformed: 0,
    });
    expect(parsePlayRevocationsCsv("")).toEqual({ rows: [], malformed: 0 });
  });
});

describe("importPlayRevocations (Admin → Paused athletes → Play revocations)", () => {
  const csv = `installId,revokedAt\n${INSTALL},2027-02-28T09:00:00Z\nunbound-install,2027-02-27T09:00:00Z\n`;

  it("pauses every athlete bound to a revoked install, tells the family and coaches, and is idempotent", async () => {
    const admin = fakeAdmin(seed());
    await registerPlayInstall(admin, ATHLETE_USER, { installId: INSTALL }, deps());
    const d = deps();
    const first = await importPlayRevocations(admin, csv, { ...d, adminUserId: "admin-1" });
    expect(first).toEqual({ rows: 2, applied: 2, skipped: 0, malformed: 0, paused: 1, revoked: 2 });
    expect(athlete(admin).account_state).toBe("paused");
    expect(admin.tables.play_revoked_installs.map((r: Row) => r.install_id).sort()).toEqual([
      INSTALL,
      "unbound-install",
    ]);
    expect(d.pushed).toHaveLength(2);
    expect(d.pushed[1].message.body).toContain("through Google Play (Family Link)");
    // The same export again: nothing new, nobody told twice.
    const d2 = deps();
    expect(await importPlayRevocations(admin, csv, d2)).toEqual({
      rows: 2,
      applied: 0,
      skipped: 2,
      malformed: 0,
      paused: 0,
      revoked: 0,
    });
    expect(d2.pushed).toEqual([]);
    // The list names where the pause came from.
    const listed = await listPausedAthletes(admin);
    expect(listed.map((r) => [r.athleteId, r.pausedVia, r.latestWithdrawalAt])).toEqual([
      [ATHLETE, "google_play", "2027-02-28T09:00:00.000Z"],
    ]);
  });

  it("an install nobody has reported yet pauses whoever reports it later", async () => {
    const admin = fakeAdmin(seed());
    await importPlayRevocations(admin, csv, deps());
    expect(athlete(admin).account_state).toBe("active");
    const d = deps();
    await registerPlayInstall(admin, SIBLING_USER, { installId: "unbound-install" }, d);
    expect(athlete(admin, SIBLING).account_state).toBe("paused");
    expect(d.pushed[0].users).toEqual([PARENT_USER]);
  });

  it("an admin restore after the revocation exempts that athlete, and only them", async () => {
    const admin = fakeAdmin(seed());
    await registerPlayInstall(admin, ATHLETE_USER, { installId: INSTALL }, deps());
    await registerPlayInstall(admin, SIBLING_USER, { installId: INSTALL }, deps());
    admin.tables.webhook_receipts.push({
      source: RESTORE_EXEMPTION_SOURCE,
      external_id: exemptionId(ATHLETE, PLAY_INSTALL_ENVIRONMENT, INSTALL),
      received_at: "2027-02-28T12:00:00Z",
    });
    const res = await importPlayRevocations(admin, csv, deps());
    expect(res.paused).toBe(1);
    expect(athlete(admin).account_state).toBe("active");
    expect(athlete(admin, SIBLING).account_state).toBe("paused");
  });
});

describe("pausedViaFor", () => {
  it("reads the pause record, else the withdrawal on file, else support", async () => {
    const s = seed();
    s.app_store_app_transactions = [
      { app_transaction_id: "tx-1", environment: "Production", athlete_id: SIBLING },
    ];
    s.app_store_rescinded_transactions = [
      {
        app_transaction_id: "tx-1",
        environment: "Production",
        rescinded_at: "2027-01-01T00:00:00Z",
      },
    ];
    s.webhook_receipts = [
      {
        source: "app_store_pause",
        external_id: ATHLETE,
        payload: { priorState: "active", via: "google_play" },
      },
    ];
    const admin = fakeAdmin(s);
    const via = await pausedViaFor(admin, [ATHLETE, SIBLING, "nobody"]);
    expect([via.get(ATHLETE), via.get(SIBLING), via.get("nobody")]).toEqual([
      "google_play",
      "app_store",
      "support",
    ]);
    expect((await pausedViaFor(admin, [])).size).toBe(0);
  });
});
