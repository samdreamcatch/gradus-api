import { describe, expect, it } from "bun:test";
import {
  allOf,
  decodeMarketplaceCursor,
  encodeMarketplaceCursor,
  getMarketplaceCoach,
  getMarketplacePlans,
  isVerifiedCoach,
  searchTerms,
} from "./marketplace-plans.server";

type Row = Record<string, unknown>;
type Call = { table: string; filters: unknown[][] };

/**
 * A row-store fake for the query shapes this module issues. Plain-column
 * `.eq()`/`.in()` filter the rows; every call is recorded so tests can assert
 * the filters that only PostgREST evaluates (embedded columns, `or`).
 */
function fakeAdmin(tables: Record<string, Row[]>) {
  const calls: Call[] = [];
  const admin = {
    from: (table: string) => {
      const call: Call = { table, filters: [] };
      calls.push(call);
      let rows = [...(tables[table] ?? [])];
      const chain = {
        select: () => chain,
        eq: (col: string, val: unknown) => {
          call.filters.push(["eq", col, val]);
          if (!col.includes(".")) rows = rows.filter((r) => r[col] === val);
          return chain;
        },
        in: (col: string, vals: unknown[]) => {
          call.filters.push(["in", col, vals]);
          rows = rows.filter((r) => vals.includes(r[col]));
          return chain;
        },
        neq: (col: string, val: unknown) => {
          call.filters.push(["neq", col, val]);
          return chain;
        },
        gte: (col: string, val: unknown) => {
          call.filters.push(["gte", col, val]);
          return chain;
        },
        lte: (col: string, val: unknown) => {
          call.filters.push(["lte", col, val]);
          return chain;
        },
        is: (col: string, val: unknown) => {
          call.filters.push(["is", col, val]);
          return chain;
        },
        or: (filter: string) => {
          call.filters.push(["or", filter]);
          return chain;
        },
        order: () => chain,
        limit: (n: number) => {
          call.filters.push(["limit", n]);
          return Promise.resolve({ data: rows.slice(0, n), error: null });
        },
        maybeSingle: () => Promise.resolve({ data: rows[0] ?? null, error: null }),
        then: (resolve: (v: { data: Row[]; error: null }) => void) =>
          resolve({ data: rows, error: null }),
      };
      return chain;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
  return { admin, calls };
}

const COACH = {
  id: "c-pro",
  first_name: "Tami",
  last_name: "Taylor",
  checklist: { identityVerification: true },
  subscription_tier: "coach_pro",
  organization_id: null,
};
const listing = (id: string, updatedAt: string) => ({
  id,
  title: `Plan ${id}`,
  kind: "template",
  status: "active",
  listed: true,
  athlete_id: null,
  price: "24.99",
  product_type: "program",
  selected_level: "basic_skills",
  selected_level_to: "pre_juvenile",
  description: null,
  weeks: 8,
  sessions_per_week: 3,
  lesson_count: null,
  rating_avg: "4.50",
  rating_count: 2,
  media: null,
  share_token: `tok-${id}`,
  created_at: "2026-10-30T09:00:00.000Z",
  updated_at: updatedAt,
  notes: "private notes",
  coach: COACH,
});

describe("isVerifiedCoach", () => {
  it("is Coach Pro outside a club who passed identity verification", () => {
    const pro = { subscription_tier: "coach_pro", organization_id: null };
    expect(isVerifiedCoach(pro, true)).toBe(true);
    expect(isVerifiedCoach(pro, false)).toBe(false);
    expect(isVerifiedCoach({ subscription_tier: "coach", organization_id: null }, true)).toBe(
      false,
    );
    expect(isVerifiedCoach({ subscription_tier: null, organization_id: null }, true)).toBe(false);
    expect(
      isVerifiedCoach({ subscription_tier: "coach_pro", organization_id: "org-1" }, true),
    ).toBe(false);
  });
});

describe("searchTerms and allOf", () => {
  it("strips PostgREST syntax characters and keeps at most five words", () => {
    expect(searchTerms(undefined)).toEqual([]);
    expect(searchTerms("  double, (axel)  ")).toEqual(["double", "axel"]);
    expect(searchTerms("a b c d e f g")).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("combines or-groups so each one must hold", () => {
    expect(allOf([])).toBeNull();
    expect(allOf(["a.eq.1,b.eq.2"])).toBe("a.eq.1,b.eq.2");
    expect(allOf(["a.eq.1,b.eq.2", "c.eq.3"])).toBe("and(or(a.eq.1,b.eq.2),or(c.eq.3))");
  });
});

describe("marketplace cursor", () => {
  it("round-trips and refuses anything else", () => {
    const id = "6a1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
    const cursor = encodeMarketplaceCursor("2026-11-02T10:00:00.000Z", id);
    expect(decodeMarketplaceCursor(cursor)).toEqual({ updatedAt: "2026-11-02T10:00:00.000Z", id });
    expect(() => decodeMarketplaceCursor("not-a-cursor")).toThrow();
  });
});

describe("getMarketplacePlans", () => {
  it("lists active Coach Pro plans, the caller's own included, without assigned or children's plans", async () => {
    const { admin, calls } = fakeAdmin({
      coach_profiles: [{ id: "c-me", user_id: "me" }],
      athletes: [
        { id: "a-me", user_id: "me" },
        { id: "a-kid", parent_id: "p-me" },
      ],
      parent_profiles: [{ id: "p-me", user_id: "me" }],
      athlete_guardians: [],
      // The coach passed identity verification: the Verified badge.
      coach_verifications: [
        { coach_id: "c-pro", identity_status: "passed", override_status: null },
      ],
      plans: [listing("p1", "2026-11-02T10:00:00.000Z")],
      plan_moves: [
        {
          plan_id: "p1",
          position: 0,
          name: "Forward crossovers",
          cue: "Push from the outside edge.",
          why: "",
          target_kind: "reps",
          target_value: "20",
        },
        {
          plan_id: "p1",
          position: 1,
          name: "Spirals",
          cue: "",
          why: "",
          target_kind: "mins",
          target_value: 5,
        },
      ],
    });

    const page = await getMarketplacePlans({ userId: "me", admin }, { limit: 20 });

    expect(page).toEqual({
      items: [
        {
          id: "p1",
          title: "Plan p1",
          kind: "template",
          moveCount: 2,
          price: 24.99,
          productType: "program",
          selectedLevel: "basic_skills",
          selectedLevelTo: "pre_juvenile",
          description: null,
          weeks: 8,
          sessionsPerWeek: 3,
          lessonCount: null,
          rating: { average: 4.5, count: 2 },
          media: null,
          mediaVideo: null,
          shareToken: "tok-p1",
          createdAt: "2026-10-30T09:00:00.000Z",
          updatedAt: "2026-11-02T10:00:00.000Z",
          sampleMove: {
            name: "Forward crossovers",
            targetKind: "reps",
            targetValue: 20,
            cue: "Push from the outside edge.",
            why: null,
          },
          coach: {
            id: "c-pro",
            firstName: "Tami",
            lastName: "Taylor",
            verified: true,
            photoUrl: null,
            canSell: false,
          },
          isOwn: false,
          purchases: [],
        },
      ],
      nextCursor: null,
    });
    const plans = calls.find((c) => c.table === "plans")!;
    expect(plans.filters).toContainEqual(["eq", "status", "active"]);
    expect(plans.filters).toContainEqual(["eq", "coach.subscription_tier", "coach_pro"]);
    expect(plans.filters).toContainEqual(["is", "coach.organization_id", null]);
    expect(plans.filters.some((f) => f[0] === "neq")).toBe(false);
    // Only plans with "Publish in marketplace" on and no athlete of their own.
    expect(plans.filters).toContainEqual(["eq", "listed", true]);
    expect(plans.filters).toContainEqual(["is", "athlete_id", null]);
  });

  it("flags the caller's own plans so the apps hide Buy", async () => {
    const { admin } = fakeAdmin({
      coach_profiles: [{ id: "c-pro", user_id: "me" }],
      athletes: [],
      parent_profiles: [],
      plans: [listing("p1", "2026-11-02T10:00:00.000Z")],
      plan_moves: [],
    });

    const page = await getMarketplacePlans({ userId: "me", admin }, { limit: 20 });

    expect(page.items[0].isOwn).toBe(true);
  });

  it("matches the title or the coach's name, and pages with a cursor", async () => {
    const { admin, calls } = fakeAdmin({
      coach_profiles: [],
      athletes: [],
      parent_profiles: [],
      plans: [listing("p1", "2026-11-02T10:00:00.000Z"), listing("p2", "2026-11-01T10:00:00.000Z")],
      plan_moves: [],
    });

    const page = await getMarketplacePlans({ userId: "me", admin }, { q: "loop", limit: 1 });

    expect(page.items.map((i) => i.id)).toEqual(["p1"]);
    expect(page.nextCursor).not.toBeNull();
    const plans = calls.find((c) => c.table === "plans")!;
    // No coach is named "loop", so only the title can match.
    expect(plans.filters).toContainEqual(["or", "and(title.ilike.%loop%)"]);
    expect(plans.filters.some((f) => f[0] === "neq")).toBe(false);
  });

  it("filters by price, inclusive at both ends", async () => {
    const { admin, calls } = fakeAdmin({
      coach_profiles: [],
      athletes: [],
      parent_profiles: [],
      plans: [listing("p1", "2026-11-02T10:00:00.000Z")],
      plan_moves: [],
    });

    await getMarketplacePlans({ userId: "me", admin }, { minPrice: 10, maxPrice: 30, limit: 20 });

    const plans = calls.find((c) => c.table === "plans")!;
    expect(plans.filters).toContainEqual(["gte", "price", 10]);
    expect(plans.filters).toContainEqual(["lte", "price", 30]);
  });

  it("refuses a minimum price above the maximum", async () => {
    const { admin } = fakeAdmin({});
    await expect(
      getMarketplacePlans({ userId: "me", admin }, { minPrice: 50, maxPrice: 10, limit: 20 }),
    ).rejects.toThrow();
  });
});

describe("getMarketplaceCoach", () => {
  const proCoach = {
    id: "c-pro",
    user_id: "u-tami",
    photo_url: null,
    first_name: "Tami",
    last_name: "Taylor",
    checklist: { identityVerification: true },
    onboarded_at: "2026-09-01T10:00:00.000Z",
    subscription_tier: "coach_pro",
    organization_id: null,
  };
  const ownPlan = (id: string, avg: string | null, count: number) => ({
    ...listing(id, "2026-11-02T10:00:00.000Z"),
    coach_id: "c-pro",
    rating_avg: avg,
    rating_count: count,
  });

  it("returns the coach, their sports and levels, a weighted rating, and only their listings", async () => {
    const { admin, calls } = fakeAdmin({
      coach_profiles: [proCoach],
      coach_levels: [
        { coach_id: "c-pro", sport: "figure_skating", level_key: "basic_skills" },
        { coach_id: "c-pro", sport: "figure_skating", level_key: "pre_juvenile" },
        { coach_id: "c-pro", sport: "tennis", level_key: "beginner" },
      ],
      athletes: [],
      parent_profiles: [],
      plans: [ownPlan("p1", "4.00", 1), ownPlan("p2", "5.00", 3), ownPlan("p3", null, 0)],
      plan_moves: [],
      // The coach passed identity verification: the Verified badge.
      coach_verifications: [
        { coach_id: "c-pro", identity_status: "passed", override_status: null },
      ],
    });

    const profile = await getMarketplaceCoach({ userId: "me", admin }, "c-pro");

    expect(profile.coach).toEqual({
      id: "c-pro",
      firstName: "Tami",
      lastName: "Taylor",
      verified: true,
      photoUrl: null,
      isMe: false,
      onboardedAt: "2026-09-01T10:00:00.000Z",
      sports: ["figure_skating", "tennis"],
      levels: [
        { sport: "figure_skating", levelKey: "basic_skills" },
        { sport: "figure_skating", levelKey: "pre_juvenile" },
        { sport: "tennis", levelKey: "beginner" },
      ],
    });
    // (4 × 1 + 5 × 3) / 4
    expect(profile.rating).toEqual({ average: 4.75, count: 4 });
    expect(profile.plans.map((p) => p.id)).toEqual(["p1", "p2", "p3"]);
    const listings = calls.filter((c) => c.table === "plans").at(-1)!;
    expect(listings.filters).toContainEqual(["eq", "coach_id", "c-pro"]);
    expect(listings.filters).toContainEqual(["eq", "status", "active"]);
  });

  it("tells the coach it's their own profile, so they may change the photo", async () => {
    const { admin } = fakeAdmin({ coach_profiles: [proCoach], coach_levels: [], plans: [] });
    const profile = await getMarketplaceCoach({ userId: "u-tami", admin }, "c-pro");
    expect(profile.coach.isMe).toBe(true);
  });

  it("is 404 for a coach the marketplace doesn't show: not Coach Pro, in a club, or unknown", async () => {
    for (const coach of [
      { ...proCoach, subscription_tier: "coach" },
      { ...proCoach, organization_id: "org-1" },
      null,
    ]) {
      const { admin } = fakeAdmin({ coach_profiles: coach ? [coach] : [] });
      await expect(getMarketplaceCoach({ userId: "me", admin }, "c-pro")).rejects.toMatchObject({
        status: 404,
        code: "not_found",
      });
    }
  });
});
