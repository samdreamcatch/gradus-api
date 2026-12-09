import { describe, expect, it } from "bun:test";
import {
  buildPlanWithAi,
  detectMediaType,
  listingFields,
  matchAthlete,
  planContextPrompt,
  planSystemPrompt,
  toDraft,
  type PlanAnswer,
} from "./ai-plan-build.server";
import type { LibraryMove } from "./voice.server";
import type { Client } from "./voice.server";

const enc = new TextEncoder();
const ftyp = (brand: string) => enc.encode(`\0\0\0\x18ftyp${brand}\0\0\0\0`);

const answer = (over: Partial<PlanAnswer> = {}): PlanAnswer => ({
  isTrainingPlan: true,
  reason: "drills",
  title: "Edge work",
  athleteName: null,
  notes: null,
  transcript: null,
  moves: [],
  sport: null,
  levelFrom: null,
  levelTo: null,
  productType: null,
  lessonCount: null,
  weeks: null,
  sessionsPerWeek: null,
  price: null,
  description: null,
  useDefaultArtwork: null,
  ...over,
});
const move = (over: Partial<PlanAnswer["moves"][number]> = {}) => ({
  name: "Crossovers",
  description: null,
  cue: null,
  why: null,
  targetKind: null,
  targetValue: null,
  matchExistingMoveId: null,
  ...over,
});

describe("detectMediaType", () => {
  it("reads iPhone and common containers from their bytes", () => {
    expect(detectMediaType(ftyp("M4A "), "audio", "x")).toBe("audio/mp4");
    expect(detectMediaType(ftyp("qt  "), "video", "x")).toBe("video/quicktime");
    expect(detectMediaType(ftyp("isom"), "video", "x")).toBe("video/mp4");
    expect(detectMediaType(enc.encode("ID3\x04\0\0"), "audio")).toBe("audio/mp3");
    expect(detectMediaType(enc.encode("RIFF\0\0\0\0WAVEfmt "), "audio")).toBe("audio/wav");
    expect(detectMediaType(enc.encode("OggS\0\0"), "audio")).toBe("audio/ogg");
    expect(detectMediaType(enc.encode("fLaC\0\0"), "audio")).toBe("audio/flac");
  });
  it("falls back to the extension, then the declared type, else null", () => {
    expect(detectMediaType(new Uint8Array(16), "audio", "voice.aac")).toBe("audio/aac");
    expect(detectMediaType(new Uint8Array(16), "video", "clip.webm")).toBe("video/webm");
    expect(detectMediaType(new Uint8Array(16), "audio", "x", "audio/x-custom")).toBe(
      "audio/x-custom",
    );
    expect(detectMediaType(new Uint8Array(16), "video", "doc.pdf", "application/pdf")).toBeNull();
  });
});

describe("matchAthlete", () => {
  const roster = [
    { id: "a1", firstName: "Maya", lastName: "Chen" },
    { id: "a2", firstName: "Sam", lastName: "Lee" },
    { id: "a3", firstName: "Sam", lastName: "Ortiz" },
  ];
  it("matches a full name or a first name only one athlete has", () => {
    expect(matchAthlete("Maya Chen", roster)).toEqual({ id: "a1", unresolved: null });
    expect(matchAthlete("maya", roster)).toEqual({ id: "a1", unresolved: null });
    expect(matchAthlete("Sam Ortiz", roster)).toEqual({ id: "a3", unresolved: null });
  });
  it("leaves an ambiguous or unknown name for the coach", () => {
    expect(matchAthlete("Sam", roster)).toEqual({ id: null, unresolved: "Sam" });
    expect(matchAthlete("Tobias", roster)).toEqual({ id: null, unresolved: "Tobias" });
    expect(matchAthlete(null, roster)).toEqual({ id: null, unresolved: null });
  });
});

describe("toDraft", () => {
  const library: LibraryMove[] = [
    {
      id: "lib-1",
      name: "Forward crossovers",
      category: "Edges",
      description: "",
      cue: "",
      why: "",
      defaultTargetKind: "reps",
      defaultTargetValue: 12,
    },
  ];
  it("cleans placeholders, rounds targets and uses the library name", () => {
    const draft = toDraft(
      answer({
        moves: [
          move({
            name: "forward crossovers",
            cue: "N/A",
            why: "none",
            targetKind: "reps",
            targetValue: 30.4,
          }),
          move({ name: "Plank", targetKind: "mins", targetValue: 0.5 }),
          move({ name: "  " }),
        ],
      }),
      { library, roster: [] },
    );
    expect(draft.moves).toHaveLength(2);
    expect(draft.moves[0]).toMatchObject({
      libraryMoveId: "lib-1",
      name: "Forward crossovers",
      cue: "",
      why: "",
      targetValue: 30,
      targetFromVoice: true,
    });
    expect(draft.moves[1]).toMatchObject({ name: "Plank", targetKind: "mins", targetValue: 1 });
    expect(draft.droppedMoveCount).toBe(1);
  });
  it("defaults a missing target from the library, else 10 reps", () => {
    const draft = toDraft(
      answer({ moves: [move({ name: "Forward crossovers" }), move({ name: "Spirals" })] }),
      {
        library,
        roster: [],
      },
    );
    expect(draft.moves.map((m) => [m.targetValue, m.targetKind, m.targetFromVoice])).toEqual([
      [12, "reps", false],
      [10, "reps", false],
    ]);
  });
  it("only trusts an existing-move id from the open plan, and only changed notes", () => {
    const currentPlan = {
      title: "x",
      notes: "Same notes",
      moves: [{ id: "pm-1", name: "Spirals", targetKind: "reps", targetValue: 4 }],
    };
    const draft = toDraft(
      answer({
        notes: "Same notes",
        moves: [
          move({ name: "Spirals", matchExistingMoveId: "pm-1" }),
          move({ name: "Jumps", matchExistingMoveId: "made-up" }),
        ],
      }),
      { library: [], roster: [], currentPlan },
    );
    expect(draft.moves.map((m) => m.matchExistingMoveId)).toEqual(["pm-1", null]);
    expect(draft.notes).toBeUndefined();
  });
});

describe("listingFields", () => {
  it("keeps catalog keys and orders a level range", () => {
    expect(
      listingFields(answer({ sport: "golf", levelFrom: "low_handicap", levelTo: "beginner" })),
    ).toEqual({ sport: "golf", selectedLevel: "beginner", selectedLevelTo: "low_handicap" });
    expect(listingFields(answer({ sport: "golf", levelFrom: "beginner" }))).toEqual({
      sport: "golf",
      selectedLevel: "beginner",
      selectedLevelTo: null,
    });
  });
  it("drops an unknown sport, and levels of another sport", () => {
    expect(listingFields(answer({ sport: "quidditch", levelFrom: "beginner" }))).toEqual({});
    expect(listingFields(answer({ sport: "golf", levelFrom: "ntrp_3_0" }))).toEqual({
      sport: "golf",
    });
  });
  it("checks numbers against the columns' limits", () => {
    expect(
      listingFields(
        answer({
          price: 19.999,
          weeks: 60,
          sessionsPerWeek: 2,
          productType: "plan",
          lessonCount: 6,
        }),
      ),
    ).toEqual({ price: 20, sessionsPerWeek: 2, productType: "plan" });
    expect(listingFields(answer({ productType: "program", lessonCount: 6, price: 0 }))).toEqual({
      productType: "program",
      lessonCount: 6,
      price: 0,
    });
  });
  it("sets Gradus artwork only when asked", () => {
    expect(listingFields(answer({ useDefaultArtwork: true })).media).toContain("cloudinary");
    expect(listingFields(answer({ useDefaultArtwork: false })).media).toBeUndefined();
  });
  it("keeps a real description, not a placeholder", () => {
    expect(listingFields(answer({ description: "Short game work." }))).toEqual({
      description: "Short game work.",
    });
    expect(listingFields(answer({ description: "N/A" }))).toEqual({});
  });
});

describe("prompts", () => {
  it("ask for a transcript only from audio and video, and ids only in edit mode", () => {
    expect(planSystemPrompt("audio", "create")).toContain("word for word");
    expect(planSystemPrompt("document", "create")).toContain("transcript: always null");
    expect(planSystemPrompt("text", "edit")).toContain("CURRENT PLAN MOVES");
    const ctx = planContextPrompt([], "create", undefined, ["figure_skating"]);
    expect(ctx).toContain("figure skating");
    expect(ctx).toContain('high_handicap "');
    expect(ctx).not.toContain("CURRENT PLAN");
  });
});

/** A coach with an empty library and roster; any write fails the test. */
function fakeSupabase(): Client {
  const result = (table: string) => ({
    data: table === "coach_profiles" ? { id: "coach-1" } : [],
    error: null,
  });
  const chain = (table: string): unknown => {
    const q = {
      select: () => q,
      eq: () => q,
      is: () => q,
      order: () => q,
      maybeSingle: async () => result(table),
      then: (resolve: (v: unknown) => unknown) => resolve(result(table)),
      insert: () => {
        throw new Error(`unexpected write to ${table}`);
      },
      update: () => {
        throw new Error(`unexpected write to ${table}`);
      },
    };
    return q;
  };
  return { from: chain } as unknown as Client;
}

const ctx = { userId: "u1", supabase: fakeSupabase() };

describe("buildPlanWithAi", () => {
  it("refuses what isn't training material, and saves nothing", async () => {
    await expect(
      buildPlanWithAi(
        ctx,
        { source: "text", mode: "create", text: "Buy milk, eggs and bread on Sunday." },
        {
          generate: async () => answer({ isTrainingPlan: false, reason: "a shopping list" }),
        },
      ),
    ).rejects.toMatchObject({ code: "not_a_plan", status: 422 });
  });
  it("treats an empty answer as not a plan", async () => {
    await expect(
      buildPlanWithAi(
        ctx,
        { source: "text", mode: "create", text: "Some training words here please." },
        {
          generate: async () => answer({ title: null }),
        },
      ),
    ).rejects.toMatchObject({ code: "not_a_plan" });
  });
  it("needs enough typed text, and a file for files", async () => {
    await expect(
      buildPlanWithAi(
        ctx,
        { source: "text", mode: "create", text: "  ok " },
        { generate: async () => answer() },
      ),
    ).rejects.toMatchObject({ code: "validation_failed", status: 400 });
    await expect(
      buildPlanWithAi(ctx, { source: "audio", mode: "create" }, { generate: async () => answer() }),
    ).rejects.toMatchObject({ code: "validation_failed" });
  });
  it("refuses audio it can't recognise", async () => {
    await expect(
      buildPlanWithAi(
        ctx,
        {
          source: "audio",
          mode: "create",
          file: new File([enc.encode("%PDF-1.7 not audio")], "a.pdf"),
        },
        { generate: async () => answer() },
      ),
    ).rejects.toMatchObject({ code: "unsupported_media_type", status: 415 });
  });
  it("sends audio as media with the coach's context, at full resolution", async () => {
    let seen: { parts: unknown[]; lowMediaResolution: boolean; system: string } | null = null;
    let cleaned = false;
    await buildPlanWithAi(
      ctx,
      { source: "audio", mode: "create", file: new File([ftyp("M4A ").slice()], "voice.m4a") },
      {
        mediaPart: async (_bytes, mime) => ({
          part: { inline_data: { mime_type: mime, data: "AAAA" } },
          cleanup: async () => {
            cleaned = true;
          },
        }),
        generate: async (opts) => {
          seen = opts;
          return answer({ isTrainingPlan: false });
        },
      },
    ).catch(() => {});
    expect(seen!.parts).toContainEqual({ inline_data: { mime_type: "audio/mp4", data: "AAAA" } });
    expect(seen!.lowMediaResolution).toBe(false);
    expect(seen!.system).toContain("a recording of the coach talking");
    expect(cleaned).toBe(true);
  });
});
