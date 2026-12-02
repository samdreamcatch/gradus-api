import { describe, expect, it } from "bun:test";
import { ApiError } from "./api/errors";
import {
  claimParentInvite,
  guardedAthleteIds,
  inviteCodeSchema,
  resolveInviteCode,
} from "./invites.server";

/**
 * A fake service-role client for `resolveInviteCode`: canned rows per
 * table for `.from(...).select(...).eq(...).maybeSingle()`, and a
 * scripted `rpc` for the lookup throttle.
 */
function fakeAdmin(rows: Record<string, unknown | null>, throttle = 1) {
  const calls: { table: string; column: string; value: string }[] = [];
  const admin = {
    rpc: async (_fn: string, _args: unknown) => ({ data: throttle, error: null }),
    from(table: string) {
      return {
        select() {
          return {
            eq(column: string, value: string) {
              calls.push({ table, column, value });
              return {
                maybeSingle: async () => ({ data: rows[table] ?? null, error: null }),
              };
            },
          };
        },
      };
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { admin: admin as any, calls };
}

describe("inviteCodeSchema", () => {
  it("accepts lowercase and surrounding whitespace, and normalizes to the stored form", () => {
    expect(inviteCodeSchema.parse("  ab2cd3ef ")).toBe("AB2CD3EF");
  });

  it("rejects wrong lengths and the digits the alphabet never uses", () => {
    for (const bad of ["ABCDEFG", "ABCDEFGHI", "ABCD0EFG", "ABCD1EFG", "ABC-DEFG"]) {
      expect(() => inviteCodeSchema.parse(bad)).toThrow();
    }
  });
});

describe("resolveInviteCode", () => {
  it("finds a coach code", async () => {
    const { admin } = fakeAdmin({ coach_invite_codes: { code: "AAAAAAAA" } });
    expect(await resolveInviteCode(admin, "1.2.3.4", "AAAAAAAA")).toEqual({
      kind: "coach",
      valid: true,
      promoCode: null,
    });
  });

  it("carries a parent's promo only while it is active", async () => {
    const withActive = fakeAdmin({
      parent_invite_codes: { code: "P", promo_code: "FRIEND10" },
      promo_codes: { code: "FRIEND10", active: true },
    });
    expect(await resolveInviteCode(withActive.admin, "ip", "PPPPPPPP")).toEqual({
      kind: "parent",
      valid: true,
      promoCode: "FRIEND10",
    });
    const withInactive = fakeAdmin({
      parent_invite_codes: { code: "P", promo_code: "FRIEND10" },
      promo_codes: { code: "FRIEND10", active: false },
    });
    expect((await resolveInviteCode(withInactive.admin, "ip", "PPPPPPPP")).promoCode).toBeNull();
  });

  it("marks a used or expired athlete code invalid, with the reason", async () => {
    const used = fakeAdmin({
      athlete_invite_codes: { code: "A", used_at: "2026-09-01T00:00:00Z", expires_at: null },
    });
    expect(await resolveInviteCode(used.admin, "ip", "AAAAAAA2")).toEqual({
      kind: "athlete",
      valid: false,
      used: true,
      expired: false,
      promoCode: null,
    });
    const expired = fakeAdmin({
      athlete_invite_codes: { code: "A", used_at: null, expires_at: "2020-01-01T00:00:00Z" },
    });
    expect(await resolveInviteCode(expired.admin, "ip", "AAAAAAA2")).toMatchObject({
      kind: "athlete",
      valid: false,
      expired: true,
    });
  });

  it("reports an unclaimed guardian code with its token, and a claimed one as used", async () => {
    const open = fakeAdmin({
      athletes: { guardian_claim_token: "tok", parent_id: null, guardian_claimed_at: null },
    });
    expect(await resolveInviteCode(open.admin, "ip", "GGGGGGGG")).toEqual({
      kind: "guardian",
      valid: true,
      used: false,
      guardianToken: "tok",
      promoCode: null,
    });
    const claimed = fakeAdmin({
      athletes: { guardian_claim_token: "tok", parent_id: "p1", guardian_claimed_at: null },
    });
    expect(await resolveInviteCode(claimed.admin, "ip", "GGGGGGGG")).toMatchObject({
      kind: "guardian",
      valid: false,
      used: true,
    });
  });

  it("answers null for an unknown code", async () => {
    const { admin } = fakeAdmin({});
    expect(await resolveInviteCode(admin, "ip", "ZZZZZZZZ")).toEqual({
      kind: null,
      valid: false,
      promoCode: null,
    });
  });

  it("throttles per IP as a 429 with the web's wording", async () => {
    const { admin } = fakeAdmin({}, -1);
    let caught: unknown;
    try {
      await resolveInviteCode(admin, "ip", "ZZZZZZZZ");
    } catch (err) {
      caught = err;
    }
    expect(caught instanceof ApiError).toBe(true);
    expect((caught as ApiError).status).toBe(429);
    expect((caught as ApiError).message).toBe(
      "Too many attempts. Please wait a minute and try again.",
    );
  });
});

/**
 * A chainable fake for the claim: `single[table]` answers `maybeSingle`, and
 * an awaited read takes the next entry of `lists[table]` (the last entry
 * repeats), so the same table can answer differently on successive reads.
 * Filters are not applied. Every write and every `maybeSingle` is recorded.
 */
function claimAdmin(
  single: Record<string, unknown | ((filters: Record<string, unknown>) => unknown)>,
  lists: Record<string, unknown[][]>,
) {
  const writes: { table: string; method: string; payload: unknown }[] = [];
  const reads: string[] = [];
  const rpcs: { fn: string; args: Record<string, unknown> }[] = [];
  const served: Record<string, number> = {};
  const nextList = (table: string) => {
    const answers = lists[table] ?? [[]];
    const i = Math.min(served[table] ?? 0, answers.length - 1);
    served[table] = (served[table] ?? 0) + 1;
    return answers[i];
  };
  const from = (table: string) => {
    let wrote = false;
    const filters: Record<string, unknown> = {};
    const self: Record<string, unknown> = {};
    for (const m of ["select", "in", "is", "order", "limit"]) self[m] = () => self;
    self.eq = (column: string, value: unknown) => {
      filters[column] = value;
      return self;
    };
    for (const m of ["insert", "upsert", "update"]) {
      self[m] = (payload: unknown) => {
        writes.push({ table, method: m, payload });
        wrote = true;
        return self;
      };
    }
    self.maybeSingle = async () => {
      reads.push(table);
      const answer = single[table];
      return {
        data: (typeof answer === "function" ? answer(filters) : answer) ?? null,
        error: null,
      };
    };
    self.then = (resolve: (v: unknown) => void) =>
      resolve(wrote ? { data: null, error: null } : { data: nextList(table), error: null });
    return self;
  };
  const rpc = async (fn: string, args: Record<string, unknown>) => {
    rpcs.push({ fn, args });
    return { data: null, error: null };
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { admin: { from, rpc } as any, writes, reads, rpcs };
}

const activeTeamPlan = {
  subscription_status: "active",
  current_period_end: "2099-01-01T00:00:00Z",
  user_id: "parent-user",
};
const coGuarded = (athleteId: string, primaryParentId: string) => ({
  athlete_id: athleteId,
  athletes: { parent_id: primaryParentId },
});

describe("guardedAthleteIds", () => {
  it("is the athletes a parent owns and the ones they co-guard on an active Team plan, owned first", async () => {
    const { admin } = claimAdmin(
      { parent_profiles: activeTeamPlan },
      {
        athletes: [[{ id: "own-1" }]],
        athlete_guardians: [[coGuarded("own-1", "me"), coGuarded("co-1", "primary-1")]],
      },
    );
    expect(await guardedAthleteIds(admin, "me")).toEqual(["own-1", "co-1"]);
  });

  it("leaves out co-guarded athletes once the primary's Team plan lapses (the co-guardian is read-only)", async () => {
    const { admin } = claimAdmin(
      {
        parent_profiles: {
          subscription_status: "canceled",
          current_period_end: "2020-01-01T00:00:00Z",
        },
      },
      { athletes: [[]], athlete_guardians: [[coGuarded("co-1", "primary-1")]] },
    );
    expect(await guardedAthleteIds(admin, "me")).toEqual([]);
  });
});

describe("claimParentInvite", () => {
  const coach = {
    coach_profiles: {
      id: "coach-1",
      promo_code: null,
      organization_id: null,
      subscription_tier: "coach_pro",
    },
    parent_invite_codes: { parent_id: "co-parent", promo_code: null },
  };

  it("links the athletes a co-guardian guards, and tells their primary parent too (Mariah, 2026-11-28)", async () => {
    const { admin, writes, rpcs } = claimAdmin(
      {
        ...coach,
        // Every parent account: an active Team plan and a login of its own.
        parent_profiles: (f: Record<string, unknown>) => ({
          ...activeTeamPlan,
          user_id: `${f.id}-user`,
        }),
      },
      {
        // The co-guardian owns one athlete; then the new athletes' owners, for the push.
        athletes: [
          [{ id: "own-1" }],
          [{ parent_id: "co-parent" }, { parent_id: "primary-1" }, { parent_id: "primary-1" }],
        ],
        athlete_guardians: [[coGuarded("sib-1", "primary-1"), coGuarded("sib-2", "primary-1")]],
        coach_athletes: [[]],
        coach_levels: [[{ sport: "figure_skating" }]],
      },
    );
    const result = await claimParentInvite(
      { userId: "coach-user", admin },
      { code: "COGUARD2", autoAckCoach: true },
    );
    expect(result).toEqual({ ok: true, athletes: 3, sports: 1 });
    const links = writes.find((w) => w.table === "coach_athletes");
    expect((links?.payload as { athlete_id: string }[]).map((r) => r.athlete_id)).toEqual([
      "own-1",
      "sib-1",
      "sib-2",
    ]);
    // One message each, counting only the athletes that parent answers for.
    const sent = rpcs.map((r) => [r.args.p_user_ids, r.args.p_body]);
    expect(sent).toEqual([
      [["co-parent-user"], "A coach connected with 3 of your athletes."],
      [["primary-1-user"], "A coach connected with 2 of your athletes."],
    ]);
  });

  it("links nobody through a co-guardian whose primary's Team plan has lapsed", async () => {
    const { admin, writes } = claimAdmin(coach, {
      athletes: [[]],
      athlete_guardians: [[coGuarded("sib-1", "primary-1")]],
    });
    expect(await claimParentInvite({ userId: "coach-user", admin }, { code: "COGUARD2" })).toEqual({
      ok: true,
      athletes: 0,
      sports: 0,
    });
    expect(writes).toEqual([]);
  });

  it("tells the parent once that a coach used their code, whether or not the coach has sports", async () => {
    for (const levels of [[{ sport: "figure_skating" }], []]) {
      const { admin, reads } = claimAdmin(coach, {
        athletes: [[{ id: "own-1" }], [{ parent_id: "co-parent" }]],
        athlete_guardians: [[]],
        coach_athletes: [[]],
        coach_levels: [levels],
      });
      await claimParentInvite({ userId: "coach-user", admin }, { code: "PARENTAA" });
      // Each push looks the parent's account up once.
      expect(reads.filter((t) => t === "parent_profiles").length).toBe(1);
    }
  });
});
