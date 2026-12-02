import { describe, expect, it } from "bun:test";
import { syncCoachClubContent, type Admin } from "./org-content.server";
import { getSuggestedHours } from "./coach-sports";
import { clampPracticeHours, saveOrgLevelsInput } from "./org-levels";

const ORG = "11111111-1111-4111-8111-111111111111";
const SPORT = "figure_skating";
const CATALOG_LEVEL = "pre_preliminary";

type CoachLevel = {
  id: string;
  sport: string;
  level_key: string;
  practice_hours_per_week: number;
};
type ClubLevel = Omit<CoachLevel, "id"> & { archived_at: string | null };

/**
 * A club coach behind the club's content version. `coach_levels` updates
 * obey the table's 0–40 check, as Postgres does.
 */
function fakeClub(levels: CoachLevel[], clubLevels: ClubLevel[]) {
  const rows: Record<string, unknown> = {
    coach_profiles: { organization_id: ORG, last_synced_content_version: 1 },
    organizations: { content_version: 2 },
    moves: [],
    org_move_overrides: [],
    coach_levels: levels,
    org_levels: clubLevels,
  };
  const cursor: { synced: number | null } = { synced: null };
  const writes: { id: string; hours: number }[] = [];
  const from = (table: string) => {
    let patch: Record<string, number> | null = null;
    let id = "";
    const run = () => {
      if (!patch) return { data: rows[table], error: null };
      if (table === "coach_profiles") {
        cursor.synced = patch.last_synced_content_version;
      } else if (table === "coach_levels") {
        const hours = patch.practice_hours_per_week;
        if (!(hours >= 0 && hours <= 40)) {
          return {
            data: null,
            error: {
              code: "23514",
              message: "violates check constraint coach_levels_practice_hours_per_week_check",
            },
          };
        }
        writes.push({ id, hours });
      }
      return { data: null, error: null };
    };
    const self = {
      select: () => self,
      is: () => self,
      update: (p: Record<string, number>) => ((patch = p), self),
      eq: (col: string, value: string) => (col === "id" && (id = value), self),
      maybeSingle: async () => run(),
      then: (resolve: (v: unknown) => void) => resolve(run()),
    };
    return self;
  };
  return { admin: { from } as unknown as Admin, cursor, writes };
}

const coachLevel = (id: string, key: string, hours: number): CoachLevel => ({
  id,
  sport: SPORT,
  level_key: key,
  practice_hours_per_week: hours,
});
const clubLevel = (key: string, hours: number, archived_at: string | null = null): ClubLevel => ({
  sport: SPORT,
  level_key: key,
  practice_hours_per_week: hours,
  archived_at,
});

describe("syncCoachClubContent level hours", () => {
  it("copies a stored club value above 40 as 40, and the sync finishes", async () => {
    const db = fakeClub(
      [coachLevel("a", "club_elite_x1y2z", 0), coachLevel("b", "club_junior_x1y2z", 0)],
      [clubLevel("club_elite_x1y2z", 60), clubLevel("club_junior_x1y2z", 12)],
    );
    await syncCoachClubContent(db.admin, "c1");
    expect(db.writes).toEqual([
      { id: "a", hours: 40 },
      { id: "b", hours: 12 },
    ]);
    expect(db.cursor.synced).toBe(2);
  });

  it("does the same for hours still at the catalog suggestion", async () => {
    const suggested = getSuggestedHours(SPORT, CATALOG_LEVEL);
    const db = fakeClub(
      [coachLevel("a", CATALOG_LEVEL, suggested)],
      [clubLevel(CATALOG_LEVEL, 80)],
    );
    await syncCoachClubContent(db.admin, "c1");
    expect(db.writes).toEqual([{ id: "a", hours: 40 }]);
    expect(db.cursor.synced).toBe(2);
  });

  it("copies 0, 40 and a half hour unchanged", async () => {
    const keys = ["k1", "k2", "k3"];
    const db = fakeClub(
      keys.map((k) => coachLevel(k, k, 0)),
      [clubLevel("k1", 0), clubLevel("k2", 40), clubLevel("k3", 7.5)],
    );
    await syncCoachClubContent(db.admin, "c1");
    expect(db.writes.map((w) => w.hours)).toEqual([0, 40, 7.5]);
  });

  it("still leaves the coach's own hours and archived club levels alone", async () => {
    const db = fakeClub(
      [coachLevel("own", "k1", 9), coachLevel("gone", "k2", 0)],
      [clubLevel("k1", 60), clubLevel("k2", 60, "2026-11-01T00:00:00Z")],
    );
    await syncCoachClubContent(db.admin, "c1");
    expect(db.writes).toEqual([]);
    expect(db.cursor.synced).toBe(2);
  });
});

describe("saveOrgLevelsInput", () => {
  const parse = (hours: number) =>
    saveOrgLevelsInput.safeParse({
      organizationId: ORG,
      sport: SPORT,
      levels: [{ label: "Club Elite", practiceHoursPerWeek: hours }],
    }).success;

  it("accepts 0 through 40", () => {
    expect([0, 7.5, 40].map(parse)).toEqual([true, true, true]);
  });

  it("refuses hours below 0 or above 40", () => {
    expect([-1, 40.1, 41, 80].map(parse)).toEqual([false, false, false, false]);
  });
});

describe("clampPracticeHours", () => {
  it("keeps hours within 0–40", () => {
    expect([-3, 0, 7.5, 40, 41, Infinity, NaN].map(clampPracticeHours)).toEqual([
      0, 0, 7.5, 40, 40, 40, 0,
    ]);
  });
});
