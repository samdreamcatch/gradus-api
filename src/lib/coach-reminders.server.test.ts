import { describe, expect, it } from "bun:test";
import {
  draftMessage,
  draftStageDue,
  newYorkClock,
  payoutMessage,
  payoutStageDue,
  runCoachReminders,
} from "./coach-reminders.server";

/* eslint-disable @typescript-eslint/no-explicit-any */

const DAY = 24 * 60 * 60 * 1000;
// 2026-12-01 15:00 UTC is 10:00 in New York (EST): a morning run.
const MORNING = new Date("2026-12-01T15:00:00Z");
const ago = (days: number, from = MORNING) => new Date(from.getTime() - days * DAY).toISOString();

describe("the clock", () => {
  it("reads New York's date and hour, across DST", () => {
    expect(newYorkClock(MORNING)).toEqual({ date: "2026-12-01", hour: 10 });
    // Summer (EDT, UTC-4): 14:00 UTC is 10 AM.
    expect(newYorkClock(new Date("2026-07-01T14:00:00Z")).hour).toBe(10);
    // Late UTC evening is still the day before in New York.
    expect(newYorkClock(new Date("2026-12-02T03:00:00Z")).date).toBe("2026-12-01");
  });
});

describe("draft reminder timing", () => {
  it("nothing before 3 days; the first at 3; the second at 10; then never", () => {
    expect(draftStageDue(2.9 * DAY, new Set())).toBeNull();
    expect(draftStageDue(3 * DAY, new Set())).toBe(1);
    expect(draftStageDue(5 * DAY, new Set([1]))).toBeNull();
    expect(draftStageDue(10 * DAY, new Set([1]))).toBe(2);
    expect(draftStageDue(40 * DAY, new Set([1, 2]))).toBeNull();
  });

  it("a draft first seen past 10 days gets only the second, once", () => {
    expect(draftStageDue(30 * DAY, new Set())).toBe(2);
    expect(draftStageDue(31 * DAY, new Set([2]))).toBeNull();
  });
});

describe("payout reminder timing", () => {
  const due = (sentCount: number, waitingDays: number, hour = 10, lastSentDaysAgo?: number) =>
    payoutStageDue({
      sentCount,
      waitingSinceMs: waitingDays * DAY,
      lastSentAt:
        lastSentDaysAgo === undefined ? null : new Date(MORNING.getTime() - lastSentDaysAgo * DAY),
      now: MORNING,
      hour,
    });

  it("the first goes out any daytime hour, not at night", () => {
    expect(due(0, 0, 16)).toBe(1);
    expect(due(0, 0, 8)).toBe(1);
    expect(due(0, 0, 22)).toBeNull();
    expect(due(0, 0, 6)).toBeNull();
  });

  it("then 2 and 7 days after the first waiting sale, mornings only", () => {
    expect(due(1, 1)).toBeNull();
    expect(due(1, 2)).toBe(2);
    expect(due(1, 2, 16)).toBeNull();
    expect(due(2, 6)).toBeNull();
    expect(due(2, 7)).toBe(3);
  });

  it("then weekly after the last one", () => {
    expect(due(3, 10, 10, 6)).toBeNull();
    expect(due(3, 14, 10, 7)).toBe(4);
    expect(due(4, 21, 10, 7)).toBe(5);
  });
});

describe("the words", () => {
  it("one draft by name and opens it; several by count and open the dashboard", () => {
    expect(draftMessage([{ id: "p1", title: "Spins Starter" }])).toEqual({
      title: "Finish your plan",
      body: '"Spins Starter" is almost ready. Finish it and publish it to the Marketplace.',
      route: "plans/p1",
    });
    expect(draftMessage([{ id: "p1", title: "Untitled plan" }]).body).toBe(
      "Your draft plan is almost ready. Finish it and publish it to the Marketplace.",
    );
    const many = draftMessage([
      { id: "a", title: "A" },
      { id: "b", title: "B" },
      { id: "c", title: "C" },
    ]);
    expect(many.body).toBe(
      "You have 3 unfinished plans. Finish them and publish them to the Marketplace.",
    );
    expect(many.route).toBe("marketplace/seller");
  });

  it("the first payout reminder celebrates the sale; later ones say how much is waiting", () => {
    expect(payoutMessage(1, 2499, 1)).toMatchObject({
      title: "You made a sale!",
      body: "Set up payouts to get paid. $24.99 in sales is waiting for you.",
    });
    expect(payoutMessage(2, 7406, 3).body).toBe(
      "$74.06 from 3 sales is waiting for you. Set up payouts to receive it.",
    );
    expect(payoutMessage(2, 2499, 1).body).toContain("from 1 sale is");
  });
});

/** An in-memory service-role client: tables, the tier RPC, and inbox writes. */
function fakeAdmin(tables: Record<string, any[]>, tiers: Record<string, string> = {}) {
  const inbox: any[] = [];
  const from = (table: string) => {
    const filters: ((r: any) => boolean)[] = [];
    let insertRow: any = null;
    const q: any = {};
    q.select = () => q;
    q.eq = (c: string, v: unknown) => (filters.push((r) => r[c] === v), q);
    q.is = (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), q);
    q.in = (c: string, vs: unknown[]) => (filters.push((r) => vs.includes(r[c])), q);
    q.delete = () => q;
    q.insert = (row: any) => ((insertRow = row), q);
    const run = () => {
      const all = (tables[table] ??= []);
      if (insertRow) {
        const key = (r: any) =>
          [r.coach_id, r.kind, r.plan_id ?? "", r.anchor_at, r.stage].join("|");
        if (all.some((r) => key(r) === key(insertRow))) {
          return { data: null, error: { code: "23505" } };
        }
        all.push({ ...insertRow, sent_at: MORNING.toISOString() });
        return { data: null, error: null };
      }
      return { data: all.filter((r) => filters.every((f) => f(r))), error: null };
    };
    q.maybeSingle = async () => ({ data: run().data?.[0] ?? null, error: null });
    q.then = (resolve: (v: unknown) => void) => resolve(run());
    return q;
  };
  const admin = {
    from,
    rpc: async (fn: string, args: any) => {
      if (fn === "coach_effective_tier")
        return { data: tiers[args._coach_id] ?? "coach", error: null };
      if (fn === "record_notifications") inbox.push(args);
      return { data: null, error: null };
    },
  } as any;
  return { admin, inbox, tables };
}

const coach = (id: string, connected = false) => ({
  id,
  user_id: `user-${id}`,
  stripe_connect_account_id: connected ? "acct_1" : null,
  stripe_connect_charges_enabled: connected,
  stripe_connect_payouts_enabled: connected,
});
const draft = (id: string, coachId: string, title: string, editedDaysAgo: number) => ({
  id,
  coach_id: coachId,
  title,
  updated_at: ago(editedDaysAgo),
  athlete_id: null,
  kind: "plan",
  status: "draft",
  deleted_at: null,
});
const sale = (coachId: string, cents: number, daysAgo: number) => ({
  coach_id: coachId,
  amount_cents: cents,
  created_at: ago(daysAgo),
  status: "fulfilled",
  payment_status: "awaiting_coach_setup",
});
const run = (admin: any, now = MORNING) => runCoachReminders({ admin, now }, { config: null });

describe("a run", () => {
  it("reminds a Coach Pro coach once about started drafts, grouped, and not again today", async () => {
    const { admin, inbox, tables } = fakeAdmin(
      {
        coach_profiles: [coach("c1")],
        plans: [
          draft("p1", "c1", "Spins Starter", 4),
          draft("p2", "c1", "Jumps", 12),
          draft("p3", "c1", "Untitled plan", 20), // never started: no reminder
          draft("p4", "c1", "Edges", 1), // too recent
        ],
        plan_moves: [],
        plan_purchases: [],
        coach_reminders_sent: [],
      },
      { c1: "coach_pro" },
    );
    expect(await run(admin)).toEqual({ drafts: 1, payouts: 0 });
    expect(inbox).toHaveLength(1);
    expect(inbox[0].p_user_ids).toEqual(["user-c1"]);
    expect(inbox[0].p_title).toBe("Finish your plans");
    expect(inbox[0].p_route).toBe("marketplace/seller");
    expect(tables.coach_reminders_sent.map((r: any) => [r.plan_id, r.stage])).toEqual([
      ["p1", 1],
      ["p2", 2],
    ]);
    // An hour later: nothing new.
    expect(await run(admin, new Date(MORNING.getTime() + 60 * 60 * 1000))).toEqual({
      drafts: 0,
      payouts: 0,
    });
  });

  it("a draft with a move counts as started; a basic coach gets no draft reminder", async () => {
    const started = fakeAdmin(
      {
        coach_profiles: [coach("c1")],
        plans: [draft("p1", "c1", "Untitled plan", 5)],
        plan_moves: [{ plan_id: "p1", created_at: ago(5) }],
        coach_reminders_sent: [],
      },
      { c1: "coach_pro" },
    );
    expect((await run(started.admin)).drafts).toBe(1);
    const basic = fakeAdmin({
      coach_profiles: [coach("c1")],
      plans: [draft("p1", "c1", "Spins", 5)],
      coach_reminders_sent: [],
    });
    expect((await run(basic.admin)).drafts).toBe(0);
  });

  it("editing a draft starts its reminders over", async () => {
    const { admin, tables } = fakeAdmin(
      {
        coach_profiles: [coach("c1")],
        plans: [draft("p1", "c1", "Spins", 3)],
        coach_reminders_sent: [],
      },
      { c1: "coach_pro" },
    );
    await run(admin);
    // Edited again and left 3 more days: reminded again for the new edit.
    tables.plans[0].updated_at = ago(0);
    const later = new Date(MORNING.getTime() + 3 * DAY);
    expect((await run(admin, later)).drafts).toBe(1);
    expect(tables.coach_reminders_sent).toHaveLength(2);
  });

  it("tells a coach not on Stripe about waiting sales, and stops once payouts are on", async () => {
    const { admin, inbox, tables } = fakeAdmin({
      coach_profiles: [coach("c1")],
      plans: [],
      plan_purchases: [sale("c1", 2499, 0.1), sale("c1", 2499, 0.05)],
      coach_reminders_sent: [],
    });
    expect((await run(admin)).payouts).toBe(1);
    expect(inbox[0].p_title).toBe("You made a sale!");
    expect(inbox[0].p_body).toContain("$49.98");
    // Two days later, in the morning: the second.
    const second = new Date(MORNING.getTime() + 2 * DAY);
    expect((await run(admin, second)).payouts).toBe(1);
    expect(inbox[1].p_title).toBe("Your earnings are waiting");
    // Payouts set up: nothing more.
    tables.coach_profiles[0] = coach("c1", true);
    expect((await run(admin, new Date(MORNING.getTime() + 7 * DAY))).payouts).toBe(0);
  });

  it("sends nothing at night, and nothing to a suspended seller", async () => {
    const night = fakeAdmin({
      coach_profiles: [coach("c1")],
      plan_purchases: [sale("c1", 2499, 0)],
    });
    expect(await run(night.admin, new Date("2026-12-01T07:00:00Z"))).toEqual({
      drafts: 0,
      payouts: 0,
    });
    const suspended = fakeAdmin({
      coach_profiles: [coach("c1")],
      plan_purchases: [sale("c1", 2499, 0)],
      seller_suspensions: [{ coach_id: "c1" }],
    });
    expect((await run(suspended.admin)).payouts).toBe(0);
  });
});
