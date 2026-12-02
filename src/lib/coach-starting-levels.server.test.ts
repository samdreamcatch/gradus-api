import { describe, expect, it } from "bun:test";
import {
  coachStartingLevelsInput,
  GOALS_ALREADY_SET,
  NOT_ON_ROSTER,
  setCoachStartingLevels,
  SPORT_NOT_COACHED,
} from "./coach-starting-levels.server";
import { STARTING_LEVELS_UNKNOWN } from "./starting-levels";

type Write = { table: string; method: string; payload: unknown };
type DbError = { code: string; message: string };

/**
 * Per table: `single[table]` answers a read's `maybeSingle`, `lists[table]` an
 * awaited read, and `insertErrors[table]` an insert (otherwise it succeeds with
 * an id). Inserts and deletes are recorded in order. `.eq` filters are not
 * applied: each table holds only what the case puts there.
 */
function fakeAdmin(
  single: Record<string, unknown | null>,
  lists: Record<string, unknown[]> = {},
  writes: Write[] = [],
  insertErrors: Record<string, DbError> = {},
) {
  const chain = (table: string) => {
    let written: { data: unknown; error: DbError | null } | null = null;
    const self: Record<string, unknown> = {};
    for (const m of ["select", "eq", "in", "order", "limit"]) self[m] = () => self;
    self.insert = (payload: unknown) => {
      writes.push({ table, method: "insert", payload });
      written = insertErrors[table]
        ? { data: null, error: insertErrors[table] }
        : { data: { id: `${table}-new` }, error: null };
      return self;
    };
    self.delete = () => {
      writes.push({ table, method: "delete", payload: null });
      written = { data: null, error: null };
      return self;
    };
    self.maybeSingle = async () => written ?? { data: single[table] ?? null, error: null };
    self.then = (resolve: (v: unknown) => void) =>
      resolve(written ?? { data: lists[table] ?? [], error: null });
    return self;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { from: (table: string) => chain(table) } as any;
}

const input = {
  sport: "figure_skating",
  currentLevelKey: "pre_juvenile",
  seasonGoalKey: "juvenile",
};
const coached = {
  single: {
    coach_profiles: { id: "coach-1" },
    coach_athletes: { athlete_id: "a1" },
    athlete_primary_coaches: { coach_id: "coach-primary" },
  },
  lists: { coach_athlete_sports: [{ sport: "figure_skating" }] },
};
const noSeeding = async () => {};

describe("coachStartingLevelsInput", () => {
  it("needs both levels, each in the sport's catalog", () => {
    expect(coachStartingLevelsInput.safeParse(input).success).toBe(true);
    expect(coachStartingLevelsInput.safeParse({ ...input, seasonGoalKey: "" }).success).toBe(false);
    const unknown = coachStartingLevelsInput.safeParse({ ...input, currentLevelKey: "olympian" });
    expect(unknown.success).toBe(false);
    expect(unknown.error?.issues.map((i) => i.message)).toContain(STARTING_LEVELS_UNKNOWN);
  });
});

describe("setCoachStartingLevels", () => {
  it("writes the first goals row, stamped with the primary coach, then credits the caller in history", async () => {
    const writes: Write[] = [];
    const seeded: string[] = [];
    const admin = fakeAdmin(coached.single, coached.lists, writes);
    const seed = async (athleteId: string, sport: string, level: string) => {
      seeded.push(`${athleteId}:${sport}:${level}`);
    };
    expect(await setCoachStartingLevels({ userId: "u1", admin }, "a1", input, seed)).toEqual({
      ok: true,
    });
    expect(writes.map((w) => `${w.table}.${w.method}`)).toEqual([
      "athlete_goals.insert",
      "athlete_goals_history.insert",
    ]);
    expect(writes[0].payload).toMatchObject({
      athlete_id: "a1",
      // As every family write: unlinking a co-coach never takes the goals with it.
      coach_id: "coach-primary",
      current_level_key: "pre_juvenile",
      season_goal_key: "juvenile",
      long_term_goal: "",
    });
    expect(writes[1].payload).toMatchObject({ changed_by_role: "coach", changed_by_user_id: "u1" });
    expect(seeded).toEqual(["a1:figure_skating:pre_juvenile"]);
  });

  it("never overwrites goals the family saved first: 409, no history, no seeding", async () => {
    const writes: Write[] = [];
    let seeded = false;
    const admin = fakeAdmin(coached.single, coached.lists, writes, {
      athlete_goals: { code: "23505", message: "duplicate key value" },
    });
    await expect(
      setCoachStartingLevels({ userId: "u1", admin }, "a1", input, async () => {
        seeded = true;
      }),
    ).rejects.toMatchObject({ status: 409, code: "conflict", message: GOALS_ALREADY_SET });
    expect(writes.map((w) => `${w.table}.${w.method}`)).toEqual(["athlete_goals.insert"]);
    expect(seeded).toBe(false);
  });

  it("refuses an athlete who isn't on the caller's roster", async () => {
    const writes: Write[] = [];
    const admin = fakeAdmin({ coach_profiles: { id: "coach-1" } }, coached.lists, writes);
    await expect(
      setCoachStartingLevels({ userId: "u1", admin }, "a1", input, noSeeding),
    ).rejects.toMatchObject({ status: 403, message: NOT_ON_ROSTER });
    expect(writes).toEqual([]);
  });

  it("refuses a sport the coach doesn't coach this athlete in", async () => {
    const writes: Write[] = [];
    const admin = fakeAdmin(coached.single, { coach_athlete_sports: [] }, writes);
    await expect(
      setCoachStartingLevels({ userId: "u1", admin }, "a1", input, noSeeding),
    ).rejects.toMatchObject({ status: 422, message: SPORT_NOT_COACHED });
    expect(writes).toEqual([]);
  });

  it("refuses a caller with no coach profile", async () => {
    const admin = fakeAdmin({}, coached.lists);
    await expect(
      setCoachStartingLevels({ userId: "u1", admin }, "a1", input, noSeeding),
    ).rejects.toMatchObject({ status: 422 });
  });
});
