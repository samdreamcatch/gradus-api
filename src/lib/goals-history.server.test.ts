import { describe, expect, it } from "bun:test";
import {
  applyCoachStartingLevels,
  authorshipFromRows,
  goalsDiffer,
  prefilledGoalsForAthletes,
  recordGoalsChange,
  type GoalsHistoryRow,
} from "./goals-history.server";

const row = (
  role: "parent" | "athlete" | "coach",
  at: string,
  values: Partial<GoalsHistoryRow> = {},
): GoalsHistoryRow => ({
  sport: "figure_skating",
  changed_by_role: role,
  current_level_key: "juvenile",
  season_goal_key: "intermediate",
  long_term_goal: "Pass the test.",
  created_at: at,
  ...values,
});

describe("goalsDiffer", () => {
  it("compares levels exactly and the long-term goal trimmed", () => {
    const a = { currentLevelKey: "l1", seasonGoalKey: "g1", longTermGoal: "Go " };
    expect(goalsDiffer(a, { ...a, longTermGoal: "  Go" })).toBe(false);
    expect(goalsDiffer(a, { ...a, seasonGoalKey: "g2" })).toBe(true);
    expect(goalsDiffer(a, { ...a, longTermGoal: "Go far" })).toBe(true);
  });
});

describe("authorshipFromRows", () => {
  it("credits the latest row and flags the other author's version when it differs", () => {
    const out = authorshipFromRows([
      row("parent", "2026-09-06T14:30:00Z", { season_goal_key: "juvenile" }),
      row("athlete", "2026-09-13T16:10:00Z"),
    ]);
    const fs = out.get("figure_skating")!;
    expect(fs.lastSetBy).toEqual({ role: "athlete", at: "2026-09-13T16:10:00Z" });
    expect(fs.differsFrom).toEqual({
      role: "parent",
      at: "2026-09-06T14:30:00Z",
      currentLevelKey: "juvenile",
      seasonGoalKey: "juvenile",
      longTermGoal: "Pass the test.",
    });
  });

  it("does not flag agreement, or a sport only one person ever set", () => {
    const agree = authorshipFromRows([
      row("parent", "2026-09-06T14:30:00Z"),
      row("athlete", "2026-09-13T16:10:00Z"),
    ]).get("figure_skating")!;
    expect(agree.lastSetBy?.role).toBe("athlete");
    expect(agree.differsFrom).toBeNull();

    const solo = authorshipFromRows([
      row("parent", "2026-09-01T00:00:00Z", { season_goal_key: "juvenile" }),
      row("parent", "2026-09-06T14:30:00Z"),
    ]).get("figure_skating")!;
    expect(solo.lastSetBy).toEqual({ role: "parent", at: "2026-09-06T14:30:00Z" });
    expect(solo.differsFrom).toBeNull();
  });

  it("uses the other author's most recent row, not their first, and keeps sports apart", () => {
    const out = authorshipFromRows([
      row("athlete", "2026-09-01T00:00:00Z", { season_goal_key: "novice" }),
      row("athlete", "2026-09-05T00:00:00Z", { season_goal_key: "juvenile" }),
      row("parent", "2026-09-10T00:00:00Z"),
      row("parent", "2026-09-11T00:00:00Z", {
        sport: "hockey",
        current_level_key: "l1",
        season_goal_key: "g1",
      }),
    ]);
    expect(out.get("figure_skating")?.differsFrom?.seasonGoalKey).toBe("juvenile");
    expect(out.get("hockey")?.differsFrom).toBeNull();
    expect(out.get("hockey")?.lastSetBy?.role).toBe("parent");
  });
});

describe("authorshipFromRows with a floor", () => {
  it("ignores rows from before the goal now on file was created", () => {
    const rows = [
      row("parent", "2026-08-01T00:00:00Z", { season_goal_key: "juvenile" }),
      row("athlete", "2026-09-13T16:10:00Z"),
    ];
    // The parent's row predates a re-created goal (coach unlinked, then re-set).
    const fs = authorshipFromRows(rows, { figure_skating: "2026-09-01T00:00:00Z" }).get(
      "figure_skating",
    )!;
    expect(fs.lastSetBy?.role).toBe("athlete");
    expect(fs.differsFrom).toBeNull();
    // No floor for the sport: every row counts.
    expect(
      authorshipFromRows(rows, { hockey: "2026-09-01T00:00:00Z" }).get("figure_skating")
        ?.differsFrom?.role,
    ).toBe("parent");
  });
});

describe("recordGoalsChange", () => {
  /** `latestRole` answers the newest history row's author (null = no history). */
  const fakeAdmin = (calls: unknown[], latestRole: string | null = null) =>
    ({
      from: (table: string) => {
        const self: Record<string, unknown> = {};
        for (const m of ["select", "eq", "order", "limit"]) self[m] = () => self;
        self.maybeSingle = async () => ({
          data: latestRole ? { changed_by_role: latestRole } : null,
          error: null,
        });
        self.insert = async (payload: unknown) => {
          calls.push({ table, payload });
          return { error: null };
        };
        return self;
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any;
  const next = { currentLevelKey: "l1", seasonGoalKey: "g2", longTermGoal: "Go" };

  it("inserts a row carrying what it replaced", async () => {
    const calls: unknown[] = [];
    await recordGoalsChange(fakeAdmin(calls), {
      athleteId: "a1",
      sport: "hockey",
      role: "athlete",
      userId: "u1",
      next,
      previous: { currentLevelKey: "l1", seasonGoalKey: "g1", longTermGoal: "Go" },
    });
    expect(calls).toEqual([
      {
        table: "athlete_goals_history",
        payload: {
          athlete_id: "a1",
          sport: "hockey",
          changed_by_role: "athlete",
          changed_by_user_id: "u1",
          current_level_key: "l1",
          season_goal_key: "g2",
          long_term_goal: "Go",
          previous_current_level_key: "l1",
          previous_season_goal_key: "g1",
          previous_long_term_goal: "Go",
        },
      },
    ]);
  });

  it("writes nothing when the save changed nothing", async () => {
    const calls: unknown[] = [];
    await recordGoalsChange(fakeAdmin(calls), {
      athleteId: "a1",
      sport: "hockey",
      role: "parent",
      userId: null,
      next,
      previous: { ...next, longTermGoal: " Go " },
    });
    expect(calls).toEqual([]);
  });

  it("records a parent's or athlete's unchanged save when the goal on file is still the coach's suggestion (decision #60)", async () => {
    const calls: unknown[] = [];
    await recordGoalsChange(fakeAdmin(calls, "coach"), {
      athleteId: "a1",
      sport: "hockey",
      role: "parent",
      userId: "u1",
      next,
      previous: { ...next },
    });
    expect(calls).toHaveLength(1);
    expect((calls[0] as { payload: { changed_by_role: string } }).payload.changed_by_role).toBe(
      "parent",
    );
    // Once the family has saved, an identical save stays silent, as before.
    const quiet: unknown[] = [];
    await recordGoalsChange(fakeAdmin(quiet, "parent"), {
      athleteId: "a1",
      sport: "hockey",
      role: "athlete",
      userId: "u2",
      next,
      previous: { ...next },
    });
    expect(quiet).toEqual([]);
    // And the coach re-sending the same levels never records anything.
    const coach: unknown[] = [];
    await recordGoalsChange(fakeAdmin(coach, "coach"), {
      athleteId: "a1",
      sport: "hockey",
      role: "coach",
      userId: "c1",
      next,
      previous: { ...next },
    });
    expect(coach).toEqual([]);
  });

  it("records a first save with null previous values", async () => {
    const calls: unknown[] = [];
    await recordGoalsChange(fakeAdmin(calls), {
      athleteId: "a1",
      sport: "hockey",
      role: "parent",
      userId: "u1",
      next,
      previous: null,
    });
    expect(
      (calls[0] as { payload: { previous_season_goal_key: unknown } }).payload
        .previous_season_goal_key,
    ).toBeNull();
  });
});

describe("authorshipFromRows with a coach's starting levels (decision #60)", () => {
  it("credits the coach as last set when nobody in the family has saved yet, with nothing to differ from", () => {
    const out = authorshipFromRows([row("coach", "2026-10-27T10:00:00Z")]);
    expect(out.get("figure_skating")).toEqual({
      lastSetBy: { role: "coach", at: "2026-10-27T10:00:00Z" },
      differsFrom: null,
    });
  });

  it("never flags the coach's suggestion as the other version once the parent saves something else", () => {
    const out = authorshipFromRows([
      row("coach", "2026-10-27T10:00:00Z", { season_goal_key: "juvenile" }),
      row("parent", "2026-10-28T10:00:00Z", { season_goal_key: "intermediate" }),
    ]);
    expect(out.get("figure_skating")).toEqual({
      lastSetBy: { role: "parent", at: "2026-10-28T10:00:00Z" },
      differsFrom: null,
    });
  });

  it("keeps the parent-versus-athlete rule with a coach row in the history", () => {
    const out = authorshipFromRows([
      row("coach", "2026-10-27T10:00:00Z", { season_goal_key: "juvenile" }),
      row("parent", "2026-10-28T10:00:00Z", { season_goal_key: "intermediate" }),
      row("athlete", "2026-10-29T10:00:00Z", { season_goal_key: "novice" }),
    ]);
    const a = out.get("figure_skating")!;
    expect(a.lastSetBy).toEqual({ role: "athlete", at: "2026-10-29T10:00:00Z" });
    expect(a.differsFrom).toMatchObject({ role: "parent", seasonGoalKey: "intermediate" });
  });
});

/** Chainable fake: `rows[table]` answers `maybeSingle`; `lists[table]` answers awaited selects; writes are recorded. */
function fakeAdmin(
  rows: Record<string, unknown | null>,
  lists: Record<string, unknown[]> = {},
  writes: { table: string; method: string; payload: unknown }[] = [],
) {
  const chain = (table: string) => {
    const self: Record<string, unknown> = {};
    for (const m of ["select", "eq", "in", "order"]) self[m] = () => self;
    for (const m of ["insert", "upsert"]) {
      self[m] = (payload: unknown) => {
        writes.push({ table, method: m, payload });
        return self;
      };
    }
    self.maybeSingle = async () => ({ data: rows[table] ?? null, error: null });
    self.then = (resolve: (v: unknown) => void) =>
      resolve({ data: lists[table] ?? [], error: null });
    return self;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { from: (table: string) => chain(table) } as any;
}

describe("applyCoachStartingLevels", () => {
  const args = {
    athleteId: "a1",
    sport: "figure_skating",
    coachId: "coach-1",
    coachUserId: "coach-user",
    currentLevelKey: "pre_juvenile",
    seasonGoalKey: "juvenile",
  };
  type Write = { table: string; method: string; payload: unknown };
  type DbError = { code: string; message: string };

  /** Inserts answer with `errors[table]` (or the new goal's id); deletes are recorded. */
  function writesFake(errors: Record<string, DbError> = {}, writes: Write[] = []) {
    const chain = (table: string) => {
      let result: { data: unknown; error: DbError | null } = { data: null, error: null };
      const self: Record<string, unknown> = {};
      self.insert = (payload: unknown) => {
        writes.push({ table, method: "insert", payload });
        result = errors[table]
          ? { data: null, error: errors[table] }
          : { data: { id: "goal-1" }, error: null };
        return self;
      };
      let deleting: Record<string, unknown> | null = null;
      self.delete = () => {
        deleting = {};
        writes.push({ table, method: "delete", payload: deleting });
        return self;
      };
      self.select = () => self;
      // A delete's filters are recorded on its write; reads ignore them.
      self.eq = (column: string, value: unknown) => {
        if (deleting) deleting[column] = value;
        return self;
      };
      self.maybeSingle = async () => result;
      self.then = (resolve: (v: unknown) => void) => resolve(result);
      return self;
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { from: (table: string) => chain(table) } as any;
  }

  it("inserts the first goals row, then records the coach change after it", async () => {
    const writes: Write[] = [];
    expect(await applyCoachStartingLevels(writesFake({}, writes), args)).toBe(true);
    // Goal first: history older than the goal row is read as an earlier era, so a
    // coach row written first was never credited ("Set by you" never showed).
    expect(writes).toEqual([
      {
        table: "athlete_goals",
        method: "insert",
        payload: {
          athlete_id: "a1",
          coach_id: "coach-1",
          sport: "figure_skating",
          current_level_key: "pre_juvenile",
          season_goal_key: "juvenile",
          long_term_goal: "",
        },
      },
      {
        table: "athlete_goals_history",
        method: "insert",
        payload: expect.objectContaining({
          athlete_id: "a1",
          sport: "figure_skating",
          changed_by_role: "coach",
          changed_by_user_id: "coach-user",
          current_level_key: "pre_juvenile",
          season_goal_key: "juvenile",
          long_term_goal: "",
          previous_current_level_key: null,
        }),
      },
    ]);
  });

  it("never overwrites goals the family saved first, even a moment before: no history row", async () => {
    const writes: Write[] = [];
    const admin = writesFake(
      { athlete_goals: { code: "23505", message: "duplicate key value" } },
      writes,
    );
    expect(await applyCoachStartingLevels(admin, args)).toBe(false);
    expect(writes.map((w) => `${w.table}.${w.method}`)).toEqual(["athlete_goals.insert"]);
  });

  it("takes the goal back out when history refuses the coach row, so nothing is unattributed", async () => {
    const writes: Write[] = [];
    const admin = writesFake(
      { athlete_goals_history: { code: "23514", message: "violates check constraint" } },
      writes,
    );
    await expect(applyCoachStartingLevels(admin, args)).rejects.toThrow();
    expect(writes.map((w) => `${w.table}.${w.method}`)).toEqual([
      "athlete_goals.insert",
      "athlete_goals_history.insert",
      "athlete_goals.delete",
    ]);
    // Only while the row still holds the coach's values: a family save that
    // landed on it in between stays.
    expect(writes[2].payload).toEqual({
      id: "goal-1",
      current_level_key: "pre_juvenile",
      season_goal_key: "juvenile",
      long_term_goal: "",
    });
  });
});

describe("prefilledGoalsForAthletes", () => {
  it("names the coach who set the levels, not the primary coach the goal row is stamped with", async () => {
    const admin = fakeAdmin(
      {},
      {
        athlete_goals: [
          {
            athlete_id: "a1",
            sport: "figure_skating",
            coach_id: "coach-primary",
            current_level_key: "pre_juvenile",
            season_goal_key: "juvenile",
            long_term_goal: "",
            created_at: "2026-11-28T10:00:00Z",
          },
        ],
        athlete_goals_history: [
          {
            athlete_id: "a1",
            sport: "figure_skating",
            changed_by_role: "coach",
            changed_by_user_id: "co-coach-user",
            created_at: "2026-11-28T10:00:01Z",
          },
        ],
        coach_profiles: [
          {
            id: "coach-primary",
            user_id: "primary-user",
            first_name: "Renata",
            last_name: "Pruitt",
          },
          { id: "coach-co", user_id: "co-coach-user", first_name: "Linnea", last_name: "Corwin" },
        ],
      },
    );
    const out = await prefilledGoalsForAthletes(admin, ["a1"]);
    expect(out.get("a1")?.[0]).toMatchObject({
      suggestedByCoach: true,
      suggestedByCoachName: "Linnea Corwin",
    });
  });

  it("names the coach while the latest author is the coach, and not after the family saved", async () => {
    const admin = fakeAdmin(
      {},
      {
        athlete_goals: [
          {
            athlete_id: "a1",
            sport: "figure_skating",
            coach_id: "coach-1",
            current_level_key: "pre_juvenile",
            season_goal_key: "juvenile",
            long_term_goal: "",
            created_at: "2026-10-27T10:00:00Z",
          },
          {
            athlete_id: "a2",
            sport: "figure_skating",
            coach_id: "coach-1",
            current_level_key: "juvenile",
            season_goal_key: "intermediate",
            long_term_goal: "Pass the test.",
            created_at: "2026-10-20T10:00:00Z",
          },
        ],
        // Newest first, as the query orders them.
        athlete_goals_history: [
          {
            athlete_id: "a2",
            sport: "figure_skating",
            changed_by_role: "parent",
            created_at: "2026-10-21T10:00:00Z",
          },
          {
            athlete_id: "a2",
            sport: "figure_skating",
            changed_by_role: "coach",
            created_at: "2026-10-20T10:00:00Z",
          },
          {
            athlete_id: "a1",
            sport: "figure_skating",
            changed_by_role: "coach",
            created_at: "2026-10-27T10:00:00Z",
          },
        ],
        coach_profiles: [{ id: "coach-1", first_name: "Renata", last_name: "Pruitt" }],
      },
    );
    const out = await prefilledGoalsForAthletes(admin, ["a1", "a2"]);
    expect(out.get("a1")).toEqual([
      {
        sport: "figure_skating",
        currentLevelKey: "pre_juvenile",
        seasonGoalKey: "juvenile",
        longTermGoal: "",
        suggestedByCoach: true,
        suggestedByCoachName: "Renata Pruitt",
      },
    ]);
    expect(out.get("a2")).toEqual([
      {
        sport: "figure_skating",
        currentLevelKey: "juvenile",
        seasonGoalKey: "intermediate",
        longTermGoal: "Pass the test.",
        suggestedByCoach: false,
        suggestedByCoachName: null,
      },
    ]);
  });

  it("ignores history from before the goal now on file was created (an earlier, deleted goal's era)", async () => {
    const goal = {
      athlete_id: "a1",
      sport: "figure_skating",
      coach_id: "coach-1",
      current_level_key: "pre_juvenile",
      season_goal_key: "juvenile",
      long_term_goal: "",
      created_at: "2026-10-27T10:00:00Z",
    };
    const profiles = [{ id: "coach-1", first_name: "Renata", last_name: "Pruitt" }];
    // The parent's row predates the goal on file: a previous era (goals are
    // deleted when a coach is unlinked), so the coach's row is the latest author.
    const admin = fakeAdmin(
      {},
      {
        athlete_goals: [goal],
        athlete_goals_history: [
          {
            athlete_id: "a1",
            sport: "figure_skating",
            changed_by_role: "coach",
            created_at: "2026-10-27T10:00:00Z",
          },
          {
            athlete_id: "a1",
            sport: "figure_skating",
            changed_by_role: "parent",
            created_at: "2026-09-01T10:00:00Z",
          },
        ],
        coach_profiles: profiles,
      },
    );
    expect((await prefilledGoalsForAthletes(admin, ["a1"])).get("a1")?.[0]).toMatchObject({
      suggestedByCoach: true,
      suggestedByCoachName: "Renata Pruitt",
    });
    // The parent saved after the coach's row: no longer a suggestion.
    const admin2 = fakeAdmin(
      {},
      {
        athlete_goals: [goal],
        athlete_goals_history: [
          {
            athlete_id: "a1",
            sport: "figure_skating",
            changed_by_role: "parent",
            created_at: "2026-10-28T10:00:00Z",
          },
          {
            athlete_id: "a1",
            sport: "figure_skating",
            changed_by_role: "coach",
            created_at: "2026-10-27T10:00:00Z",
          },
        ],
        coach_profiles: profiles,
      },
    );
    expect((await prefilledGoalsForAthletes(admin2, ["a1"])).get("a1")?.[0]).toMatchObject({
      suggestedByCoach: false,
      suggestedByCoachName: null,
    });
    // Only a coach row, but from before the goal on file: a previous era, so
    // not a suggestion (without the floor this would read as suggested).
    const admin3 = fakeAdmin(
      {},
      {
        athlete_goals: [goal],
        athlete_goals_history: [
          {
            athlete_id: "a1",
            sport: "figure_skating",
            changed_by_role: "coach",
            created_at: "2026-09-01T10:00:00Z",
          },
        ],
        coach_profiles: profiles,
      },
    );
    expect((await prefilledGoalsForAthletes(admin3, ["a1"])).get("a1")?.[0]).toMatchObject({
      suggestedByCoach: false,
      suggestedByCoachName: null,
    });
  });

  it("reads nothing for no athletes", async () => {
    const writes: never[] = [];
    const out = await prefilledGoalsForAthletes(fakeAdmin({}, {}, writes), []);
    expect(out.size).toBe(0);
  });
});
