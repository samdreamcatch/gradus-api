import { describe, expect, it } from "bun:test";
import {
  getOrCreateAdultAthleteInviteCode,
  NEEDS_GUARDIAN,
  NO_ATHLETE_PROFILE,
} from "./adult-athlete-invite.server";
import { FOUNDING_COACH_PROMO_CODE } from "./paywall-flag";

type Insert = { table: string; payload: unknown };

/** `reads[table]` answers each read's `maybeSingle` in turn; inserts answer `insertResults` in turn. */
function fakeAdmin(
  reads: Record<string, unknown[]>,
  insertResults: { data: unknown; error: unknown }[] = [],
  inserts: Insert[] = [],
) {
  const queue = Object.fromEntries(Object.entries(reads).map(([k, v]) => [k, [...v]]));
  const chain = (table: string) => {
    let inserted: { data: unknown; error: unknown } | null = null;
    const self: Record<string, unknown> = {};
    for (const m of ["select", "eq"]) self[m] = () => self;
    self.insert = (payload: unknown) => {
      inserts.push({ table, payload });
      inserted = insertResults.shift() ?? { data: null, error: { code: "23505" } };
      return self;
    };
    self.maybeSingle = async () =>
      inserted ?? { data: (queue[table] ?? []).shift() ?? null, error: null };
    return self;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { from: (table: string) => chain(table) } as any;
}

const adult = {
  id: "ath-1",
  promo_code: "PROMO1",
  birthdate: "1994-03-02",
  guardian_email: null,
  parent_id: null,
};

describe("getOrCreateAdultAthleteInviteCode", () => {
  it("returns the code on file without writing", async () => {
    const inserts: Insert[] = [];
    const admin = fakeAdmin(
      { athletes: [adult], adult_athlete_invite_codes: [{ code: "ATHL2345" }] },
      [],
      inserts,
    );
    expect(await getOrCreateAdultAthleteInviteCode({ userId: "u1", admin })).toEqual({
      code: "ATHL2345",
    });
    expect(inserts).toEqual([]);
  });

  it("creates one on first use, carrying the athlete's promo code", async () => {
    const inserts: Insert[] = [];
    const admin = fakeAdmin(
      { athletes: [adult] },
      [{ data: { code: "NEWC2345" }, error: null }],
      inserts,
    );
    expect(
      await getOrCreateAdultAthleteInviteCode({ userId: "u1", admin }, () => "NEWC2345"),
    ).toEqual({ code: "NEWC2345" });
    expect(inserts).toEqual([
      {
        table: "adult_athlete_invite_codes",
        payload: { athlete_id: "ath-1", code: "NEWC2345", promo_code: "PROMO1" },
      },
    ]);
  });

  it("never passes a reserved promo code on to the coaches the athlete invites", async () => {
    const inserts: Insert[] = [];
    const admin = fakeAdmin(
      { athletes: [{ ...adult, promo_code: FOUNDING_COACH_PROMO_CODE }] },
      [{ data: { code: "NEWC2345" }, error: null }],
      inserts,
    );
    await getOrCreateAdultAthleteInviteCode({ userId: "u1", admin }, () => "NEWC2345");
    expect(inserts[0].payload).toMatchObject({ promo_code: null });
  });

  it("takes the row a concurrent request created", async () => {
    const admin = fakeAdmin(
      { athletes: [adult], adult_athlete_invite_codes: [null, { code: "RACE2345" }] },
      [{ data: null, error: { code: "23505" } }],
    );
    expect(await getOrCreateAdultAthleteInviteCode({ userId: "u1", admin })).toEqual({
      code: "RACE2345",
    });
  });

  it("needs a guardian reachable for an athlete under 18", async () => {
    const minor = { ...adult, birthdate: "2012-06-01" };
    await expect(
      getOrCreateAdultAthleteInviteCode({ userId: "u1", admin: fakeAdmin({ athletes: [minor] }) }),
    ).rejects.toMatchObject({ status: 422, message: NEEDS_GUARDIAN });
    const withGuardian = { ...minor, guardian_email: "g@example.com" };
    const admin = fakeAdmin({
      athletes: [withGuardian],
      adult_athlete_invite_codes: [{ code: "MINR2345" }],
    });
    expect(await getOrCreateAdultAthleteInviteCode({ userId: "u1", admin })).toEqual({
      code: "MINR2345",
    });
  });

  it("refuses a caller with no athlete profile", async () => {
    await expect(
      getOrCreateAdultAthleteInviteCode({ userId: "u1", admin: fakeAdmin({}) }),
    ).rejects.toMatchObject({ status: 422, message: NO_ATHLETE_PROFILE });
  });
});
