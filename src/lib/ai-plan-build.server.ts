/**
 * "Build from" (plan editor): a coach's typed notes, document, voice recording / audio
 * file or video becomes a plan. ONE Gemini call (src/lib/gemini.server.ts, Flash-Lite,
 * minimal thinking) reads the source and answers, in a fixed JSON shape, both "is this
 * training material at all?" and the plan's fields: title, athlete, moves (description /
 * cue / why / target) and notes, plus what was said for audio and video.
 *
 *   text      the `text` field ("Type it out")
 *   document  PDF / Word .docx / text file → its text (src/lib/document-text.server.ts)
 *   audio     m4a, mp3, wav, aac, ogg, flac, … sent to Gemini as audio
 *   video     mp4, mov, webm, … sent to Gemini as video (low resolution)
 *
 * Not training material → 422 `not_a_plan`, nothing saved. Otherwise the draft is saved
 * by the voice build's `applyDraft` (used as is), so the app shows it like a voice build.
 */
import { ApiError } from "./api/errors";
import { dbError } from "./db-error";
import { extractDocumentText, MAX_DOCUMENT_CHARS, tidy } from "./document-text.server";
import {
  geminiApiError,
  geminiGenerateJson,
  geminiMediaPart,
  GeminiError,
  type GeminiPart,
  type GeminiSchema,
} from "./gemini.server";
// The save step and the library matcher are shared with the voice build, used as they are.
import {
  applyDraft,
  getCoachId,
  resolveLibraryMove,
  type ApplyResult,
  type Client,
  type LibraryMove,
} from "./voice.server";
import type { VoicePlanDraft } from "./voice-types";
import { SPORTS } from "./coach-sports";
import {
  DEFAULT_PLAN_MEDIA_URLS,
  setPlanMarketplaceFields,
  type PlanMarketplaceInput,
} from "./plan-marketplace-fields.server";

export type PlanSource = "text" | "document" | "audio" | "video";

export const MAX_AUDIO_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_VIDEO_UPLOAD_BYTES = 100 * 1024 * 1024;
/** Typed notes shorter than this (letters and digits) aren't enough to build from. */
const MIN_TEXT_CHARS = 10;
/** At most this many moves are kept. */
const MAX_MOVES = 30;

/* ---------------- Media type ---------------- */

const AUDIO_TYPES: Record<string, string> = {
  m4a: "audio/mp4",
  mp4: "audio/mp4",
  aac: "audio/aac",
  mp3: "audio/mp3",
  wav: "audio/wav",
  aif: "audio/aiff",
  aiff: "audio/aiff",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  flac: "audio/flac",
  webm: "audio/webm",
  caf: "audio/x-caf",
};
const VIDEO_TYPES: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  qt: "video/quicktime",
  webm: "video/webm",
  mkv: "video/webm",
  avi: "video/avi",
  mpeg: "video/mpeg",
  mpg: "video/mpeg",
  "3gp": "video/3gpp",
  wmv: "video/wmv",
  flv: "video/x-flv",
};

const ascii = (b: Uint8Array, from: number, to: number) =>
  String.fromCharCode(...b.subarray(from, to));

/**
 * The media type to send Gemini: the file's own bytes first (an iPhone .m4a / .mov /
 * .mp4, mp3, wav, ogg, flac, webm), then its extension, then its declared type. Null when
 * it isn't recognisable audio / video.
 */
export function detectMediaType(
  bytes: Uint8Array,
  kind: "audio" | "video",
  name?: string,
  declared?: string,
): string | null {
  const table = kind === "audio" ? AUDIO_TYPES : VIDEO_TYPES;
  if (bytes.length >= 12 && ascii(bytes, 4, 8) === "ftyp") {
    const brand = ascii(bytes, 8, 12);
    if (kind === "audio") return "audio/mp4";
    return brand === "qt  " ? "video/quicktime" : "video/mp4";
  }
  if (ascii(bytes, 0, 4) === "RIFF") {
    const fmt = ascii(bytes, 8, 12);
    if (kind === "audio" && fmt === "WAVE") return "audio/wav";
    if (kind === "video" && fmt.startsWith("AVI")) return "video/avi";
  }
  if (kind === "audio") {
    if (ascii(bytes, 0, 3) === "ID3" || (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0)) {
      return "audio/mp3";
    }
    if (ascii(bytes, 0, 4) === "OggS") return "audio/ogg";
    if (ascii(bytes, 0, 4) === "fLaC") return "audio/flac";
    if (ascii(bytes, 0, 4) === "FORM") return "audio/aiff";
  }
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return kind === "audio" ? "audio/webm" : "video/webm";
  }
  const ext = /\.([a-z0-9]+)$/i.exec(name ?? "")?.[1]?.toLowerCase();
  if (ext && table[ext]) return table[ext]!;
  if (declared?.startsWith(`${kind}/`)) return declared;
  return null;
}

/* ---------------- The answer ---------------- */

export interface PlanMoveAnswer {
  name: string;
  description: string | null;
  cue: string | null;
  why: string | null;
  targetKind: "reps" | "mins" | null;
  targetValue: number | null;
  matchExistingMoveId: string | null;
}

export interface PlanAnswer {
  isTrainingPlan: boolean;
  reason: string;
  title: string | null;
  athleteName: string | null;
  notes: string | null;
  transcript: string | null;
  moves: PlanMoveAnswer[];
  /** The plan's listing fields; each null when the source doesn't give it. */
  sport: string | null;
  levelFrom: string | null;
  levelTo: string | null;
  productType: "plan" | "program" | null;
  lessonCount: number | null;
  weeks: number | null;
  sessionsPerWeek: number | null;
  price: number | null;
  description: string | null;
  /** The coach asked for Gradus's default cover artwork. */
  useDefaultArtwork: boolean | null;
}

const nullableString = { type: "STRING", nullable: true };
const LISTING_KEYS = [
  "sport",
  "levelFrom",
  "levelTo",
  "productType",
  "lessonCount",
  "weeks",
  "sessionsPerWeek",
  "price",
  "description",
  "useDefaultArtwork",
] as const;

/** Gemini's schema for `PlanAnswer`. */
export const PLAN_ANSWER_SCHEMA: GeminiSchema = {
  type: "OBJECT",
  properties: {
    isTrainingPlan: { type: "BOOLEAN" },
    reason: { type: "STRING" },
    title: nullableString,
    athleteName: nullableString,
    notes: nullableString,
    transcript: nullableString,
    sport: { type: "STRING", enum: SPORTS.map((s) => s.key), nullable: true },
    levelFrom: nullableString,
    levelTo: nullableString,
    productType: { type: "STRING", enum: ["plan", "program"], nullable: true },
    lessonCount: { type: "INTEGER", nullable: true },
    weeks: { type: "INTEGER", nullable: true },
    sessionsPerWeek: { type: "INTEGER", nullable: true },
    price: { type: "NUMBER", nullable: true },
    description: nullableString,
    useDefaultArtwork: { type: "BOOLEAN", nullable: true },
    moves: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          name: { type: "STRING" },
          description: nullableString,
          cue: nullableString,
          why: nullableString,
          targetKind: { type: "STRING", enum: ["reps", "mins"], nullable: true },
          targetValue: { type: "NUMBER", nullable: true },
          matchExistingMoveId: nullableString,
        },
        required: [
          "name",
          "description",
          "cue",
          "why",
          "targetKind",
          "targetValue",
          "matchExistingMoveId",
        ],
        propertyOrdering: [
          "name",
          "description",
          "cue",
          "why",
          "targetKind",
          "targetValue",
          "matchExistingMoveId",
        ],
      },
    },
  },
  required: [
    ...LISTING_KEYS,
    "isTrainingPlan",
    "reason",
    "title",
    "athleteName",
    "notes",
    "transcript",
    "moves",
  ],
  propertyOrdering: [
    "isTrainingPlan",
    "reason",
    "transcript",
    "title",
    "athleteName",
    ...LISTING_KEYS,
    "moves",
    "notes",
  ],
};

type CurrentPlan = {
  title: string;
  notes: string;
  moves: { id: string; name: string; targetKind: string; targetValue: number }[];
};

const SOURCE_WORDS: Record<PlanSource, string> = {
  text: "notes the coach typed",
  document: "a document the coach uploaded",
  audio: "a recording of the coach talking",
  video:
    "a video the coach uploaded (what is said and what is shown, e.g. on-screen text or demonstrated drills)",
};

export function planSystemPrompt(source: PlanSource, mode: "create" | "edit"): string {
  const media = source === "audio" || source === "video";
  return [
    `You turn ${SOURCE_WORDS[source]} into a practice plan for an athlete.`,
    "",
    "FIRST decide isTrainingPlan:",
    "- true for sports or fitness training material in any sport, level or language, however informal: plans, workouts, drills, exercises, practice or lesson notes, session outlines, skill progressions, conditioning programs.",
    "- false for anything else (invoices, contracts, timetables with no training content, essays, stories, songs, chit-chat, recipes, marketing, blank, silent or garbled input). Then leave title, athleteName and notes null and moves empty.",
    "- reason: a short reason, under 15 words.",
    media
      ? "- transcript: what is said, word for word but without filler (um, uh, false starts); null when nothing is said."
      : "- transcript: always null.",
    "",
    "THEN, when it is training material, fill the fields from the source only:",
    "- title: the plan's title from the source; when there is none, a short one from what is practiced (2-6 words, e.g. 'Crossovers and spirals'). Never guess a sport the source doesn't name.",
    "- athleteName: the athlete the plan is for, exactly as given; null when none is named.",
    "- moves: every drill, exercise or skill to practice, in order. A warm-up or cool-down activity is a move too.",
    "  - name: a short noun phrase (2-5 words). When it clearly matches a name in KNOWN MOVES, copy that name exactly.",
    "  - description: brief, what the athlete does, from the source.",
    "  - cue: ONE short repeatable phrase the source gives as a cue or technique point (e.g. 'bend the knee'); null when it gives none. Never make one up.",
    "  - why: ONE sentence of the reason the source gives; null when it gives none. Never make one up.",
    "  - targetKind 'reps' for counts (sets x reps means total reps: '3x10' is 30), 'mins' for time (seconds become minutes, at least 1). targetValue the number. Both null when none is given.",
    mode === "edit"
      ? "  - matchExistingMoveId: the id from CURRENT PLAN MOVES when the source clearly changes that move; null for a new move."
      : "  - matchExistingMoveId: always null.",
    "- notes: other useful guidance (schedule, focus, reminders) as clean instructions to the athlete: one short paragraph or up to 3 bullets ('- '). No labels like 'Notes:'. null when there's nothing beyond the moves.",
    mode === "edit"
      ? "- notes in edit mode: the CURRENT PLAN notes merged with the new guidance, no duplicates; null when nothing changes."
      : "",
    "",
    "LISTING FIELDS (each null unless the source gives it):",
    "- sport: one key from SPORTS & LEVELS exactly (e.g. 'golf' for golf). If the source doesn't say but every drill clearly belongs to one of COACH'S SPORTS, use that one.",
    "- levelFrom / levelTo: level KEYS of that sport from SPORTS & LEVELS, never labels. One level: levelFrom only, levelTo null. A range: lower in levelFrom, higher in levelTo. 'Any level' / 'all levels' / 'everyone': the sport's first level in levelFrom and its last in levelTo. null when no level is said.",
    "- productType: 'program' when it's called a program or a course of lessons, 'plan' when it's called a plan; null otherwise. lessonCount: a program's number of lessons.",
    "- weeks: how many weeks it runs (1-52). sessionsPerWeek: practice sessions a week (1-14; 'twice a week' is 2). The editor shows them together, so 'weeks to 4 and the other one to 3' means sessionsPerWeek 3.",
    "- price: the price in US dollars as a number ('20 dollars' is 20, 'free' is 0); null when none is said.",
    "- description: 1-2 sentences describing the plan for its marketplace listing: the description the source gives, or, when it gives none, a plain summary of what the plan works on, from the source only (also when the coach says any description will do).",
    "- useDefaultArtwork: true when the coach asks for the default / Gradus image or artwork as the cover; null otherwise.",
    "RULES: never invent drills, names or numbers the source doesn't give. A field it doesn't give stays null; never write placeholders like 'N/A', 'None' or '-'.",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

/** The context sent with the source: the coach's library names and (edit) the open plan. */
export function planContextPrompt(
  library: LibraryMove[],
  mode: "create" | "edit",
  plan?: CurrentPlan,
  sports: string[] = [],
) {
  const parts = [
    `SPORTS & LEVELS (sport key: level keys in order, lowest first, with their labels):\n${SPORTS_CATALOG}`,
    `COACH'S SPORTS (read the source in this context): ${
      sports.length ? sports.map((s) => s.replace(/_/g, " ")).join(", ") : "(not set)"
    }`,
    `KNOWN MOVES (the coach's library):\n${
      library.length
        ? library
            .slice(0, 150)
            .map((m) => `- ${m.name}`)
            .join("\n")
        : "(none)"
    }`,
  ];
  if (mode === "edit" && plan) {
    parts.push(
      `CURRENT PLAN:\n- title: ${plan.title || "(untitled)"}\n- notes: ${plan.notes || "(none)"}`,
      `CURRENT PLAN MOVES (id — name, target):\n${
        plan.moves.length
          ? plan.moves
              .map((m) => `- ${m.id} — ${m.name} (${m.targetValue} ${m.targetKind})`)
              .join("\n")
          : "(none)"
      }`,
    );
  }
  return parts.join("\n\n");
}

/** The catalog the answer's sport and levels must come from, as the prompt shows it. */
const SPORTS_CATALOG = SPORTS.map(
  (s) => `- ${s.key} (${s.label}): ${s.levels.map((l) => `${l.key} "${l.label}"`).join(", ")}`,
).join("\n");

/**
 * The listing fields the answer gave, checked against the catalog and the columns'
 * limits; a value that doesn't fit is dropped (the coach picks it on screen). Only what
 * was given is returned, so nothing the coach already set is cleared.
 */
export function listingFields(answer: PlanAnswer): PlanMarketplaceInput {
  const out: PlanMarketplaceInput = {};
  const sport = SPORTS.find((s) => s.key === answer.sport);
  if (sport) {
    out.sport = sport.key;
    const keys = sport.levels.map((l) => l.key);
    const from = keys.indexOf(answer.levelFrom ?? "");
    const to = keys.indexOf(answer.levelTo ?? "");
    if (from >= 0 || to >= 0) {
      const lo = from >= 0 && to >= 0 ? Math.min(from, to) : Math.max(from, to);
      const hi = from >= 0 && to >= 0 ? Math.max(from, to) : -1;
      out.selectedLevel = keys[lo]!;
      out.selectedLevelTo = hi > lo ? keys[hi]! : null;
    }
  }
  if (answer.productType === "plan" || answer.productType === "program") {
    out.productType = answer.productType;
  }
  const int = (v: number | null, min: number, max: number) =>
    typeof v === "number" && Number.isFinite(v) && Math.round(v) >= min && Math.round(v) <= max
      ? Math.round(v)
      : undefined;
  const lessons = out.productType === "program" ? int(answer.lessonCount, 1, 100) : undefined;
  if (lessons !== undefined) out.lessonCount = lessons;
  const weeks = int(answer.weeks, 1, 52);
  if (weeks !== undefined) out.weeks = weeks;
  const sessions = int(answer.sessionsPerWeek, 1, 14);
  if (sessions !== undefined) out.sessionsPerWeek = sessions;
  if (typeof answer.price === "number" && Number.isFinite(answer.price) && answer.price >= 0) {
    out.price = Math.min(Math.round(answer.price * 100) / 100, 99_999_999.99);
  }
  const description = clean(answer.description);
  if (description) out.description = description.slice(0, 4000);
  if (answer.useDefaultArtwork === true && DEFAULT_PLAN_MEDIA_URLS[0]) {
    out.media = DEFAULT_PLAN_MEDIA_URLS[0];
  }
  return out;
}

/* ---------------- From the answer to a draft ---------------- */

const placeholder = /^\s*(n\/?a|none|null|nil|-+|\.+)\s*$/i;
const clean = (v: string | null | undefined): string => (v && !placeholder.test(v) ? v.trim() : "");

const normalizeName = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z\s'-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * The roster athlete a name means: the full name, else a first name only one athlete
 * has. Anything less certain is left for the coach (`unresolved`).
 */
export function matchAthlete(
  written: string | null,
  roster: { id: string; firstName: string; lastName: string }[],
): { id: string | null; unresolved: string | null } {
  const name = written ? normalizeName(written) : "";
  if (!name) return { id: null, unresolved: null };
  const full = roster.filter((a) => normalizeName(`${a.firstName} ${a.lastName}`) === name);
  if (full.length === 1) return { id: full[0]!.id, unresolved: null };
  const first = name.split(" ")[0]!;
  const byFirst = roster.filter((a) => normalizeName(a.firstName) === first);
  if (byFirst.length === 1) return { id: byFirst[0]!.id, unresolved: null };
  return { id: null, unresolved: written!.trim() };
}

/** The answer as the draft `applyDraft` saves. */
export function toDraft(
  answer: PlanAnswer,
  ctx: {
    library: LibraryMove[];
    roster: { id: string; firstName: string; lastName: string }[];
    currentPlan?: CurrentPlan;
  },
): VoicePlanDraft {
  const planMoveIds = new Set((ctx.currentPlan?.moves ?? []).map((m) => m.id));
  const named = (answer.moves ?? []).filter((m) => clean(m.name));
  const moves = named.slice(0, MAX_MOVES).map((m) => {
    const matchExistingMoveId =
      m.matchExistingMoveId && planMoveIds.has(m.matchExistingMoveId)
        ? m.matchExistingMoveId
        : null;
    const lib = matchExistingMoveId ? null : resolveLibraryMove(m.name, ctx.library);
    const value =
      typeof m.targetValue === "number" && Number.isFinite(m.targetValue) ? m.targetValue : null;
    const hasTarget = value !== null && value >= 0;
    const kind = m.targetKind === "mins" || m.targetKind === "reps" ? m.targetKind : null;
    return {
      matchExistingMoveId,
      libraryMoveId: lib?.id ?? null,
      name: (lib?.name ?? clean(m.name)).trim(),
      description: clean(m.description),
      cue: clean(m.cue),
      why: clean(m.why),
      targetKind: (kind ?? lib?.defaultTargetKind ?? "reps") as "reps" | "mins",
      targetValue: hasTarget
        ? Math.max(kind === "mins" ? 1 : 0, Math.min(Math.round(value), 10_000))
        : (lib?.defaultTargetValue ?? 10),
      targetFromVoice: hasTarget,
    };
  });
  const athlete = matchAthlete(answer.athleteName, ctx.roster);
  const notes = clean(answer.notes);
  const notesChanged = !!notes && notes !== (ctx.currentPlan?.notes ?? "");
  const dropped = (answer.moves ?? []).length - moves.length;
  return {
    title: clean(answer.title) || undefined,
    athleteId: athlete.id ?? undefined,
    unresolvedAthleteName: athlete.unresolved,
    notes: notesChanged ? notes : undefined,
    moves,
    droppedMoveCount: dropped > 0 ? dropped : undefined,
  };
}

/* ---------------- Errors ---------------- */

export const notAPlan = (source: PlanSource) =>
  new ApiError({
    code: "not_a_plan",
    status: 422,
    message:
      source === "audio" || source === "video"
        ? "We couldn't find a training plan in that. Talk through the drills, sets and reps you want."
        : source === "text"
          ? "That doesn't look like a training plan. Write the drills, sets and reps you want."
          : "This document doesn't look like a training plan. Upload a plan, drills or practice notes.",
  });

const badRequest = (message: string) =>
  new ApiError({ code: "validation_failed", status: 400, message });

/* ---------------- Build ---------------- */

export interface AiBuildData {
  source: PlanSource;
  mode: "create" | "edit";
  planId?: string;
  file?: Blob & { name?: string };
  text?: string;
}

export type AiBuildContext = { userId: string; supabase: Client };

export interface AiBuildDeps {
  /** Tests: the Gemini call. */
  generate?: (opts: {
    system: string;
    parts: GeminiPart[];
    lowMediaResolution: boolean;
  }) => Promise<PlanAnswer>;
  /** Tests: media upload (inline by default). */
  mediaPart?: typeof geminiMediaPart;
}

/** What Gemini reads: the source as parts, the text kept on the plan, and cleanup. */
async function sourceParts(
  data: AiBuildData,
  deps: AiBuildDeps,
): Promise<{ parts: GeminiPart[]; text: string | null; cleanup: () => Promise<void> }> {
  const none = async () => {};
  if (data.source === "text") {
    const text = tidy(data.text ?? "");
    if (text.replace(/[^\p{L}\p{N}]/gu, "").length < MIN_TEXT_CHARS) {
      throw badRequest("Write a bit more: the drills, sets and reps you want.");
    }
    const capped = text.slice(0, MAX_DOCUMENT_CHARS);
    return {
      parts: [{ text: `SOURCE (typed notes):\n"""${capped}"""` }],
      text: capped,
      cleanup: none,
    };
  }
  if (!data.file) throw badRequest("Missing file");
  if (data.source === "document") {
    const { text } = await extractDocumentText(data.file);
    return { parts: [{ text: `SOURCE (document text):\n"""${text}"""` }], text, cleanup: none };
  }
  const kind = data.source;
  const max = kind === "audio" ? MAX_AUDIO_UPLOAD_BYTES : MAX_VIDEO_UPLOAD_BYTES;
  if (data.file.size > max) {
    throw new ApiError({
      code: "payload_too_large",
      status: 413,
      message:
        kind === "audio"
          ? "That recording is too big. Keep audio under 25 MB."
          : "That video is too big. Keep videos under 100 MB.",
    });
  }
  const bytes = new Uint8Array(await data.file.arrayBuffer());
  const mime = detectMediaType(bytes, kind, data.file.name, data.file.type);
  if (!mime) {
    throw new ApiError({
      code: "unsupported_media_type",
      status: 415,
      message:
        kind === "audio"
          ? "Upload an audio file (m4a, mp3, wav, aac, ogg or flac)."
          : "Upload a video (mp4, mov or webm).",
    });
  }
  let media;
  try {
    media = await (deps.mediaPart ?? geminiMediaPart)(bytes, mime);
  } catch (e) {
    console.error("[ai-plan] media upload failed", (e as Error)?.message);
    if (e instanceof GeminiError && e.status === 422) {
      throw new ApiError({
        code: "unprocessable",
        status: 422,
        message: `We couldn't open that ${kind}.`,
      });
    }
    throw geminiApiError(e);
  }
  return {
    parts: [{ text: `SOURCE (${kind}): the attached ${kind}.` }, media.part],
    text: null,
    cleanup: media.cleanup,
  };
}

/** One Gemini call, retried once unless the request itself was refused. */
async function askGemini(opts: {
  system: string;
  parts: GeminiPart[];
  lowMediaResolution: boolean;
}) {
  let last: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await geminiGenerateJson<PlanAnswer>({ ...opts, schema: PLAN_ANSWER_SCHEMA });
    } catch (e) {
      last = e;
      const status = e instanceof GeminiError ? e.status : undefined;
      console.error(
        "[ai-plan] gemini failed",
        JSON.stringify({ attempt, status, message: (e as Error)?.message?.slice(0, 200) }),
      );
      if (status !== undefined && status >= 400 && status < 500 && status !== 429 && status !== 408)
        break;
      if (status === 0) break;
    }
  }
  throw geminiApiError(last);
}

/**
 * `aiBuildPlan`: read the source, have Gemini read the plan out of it, and apply the
 * draft (a new plan, or edits to `planId`). Nothing is saved when it isn't training
 * material (422 `not_a_plan`) or the AI couldn't answer (503).
 */
export async function buildPlanWithAi(
  ctx: AiBuildContext,
  data: AiBuildData,
  deps: AiBuildDeps = {},
): Promise<ApplyResult> {
  const { supabase } = ctx;
  const coachId = await getCoachId(supabase, ctx.userId);
  const [source, planContext] = await Promise.all([
    sourceParts(data, deps),
    loadPlanContext(supabase, coachId, data.mode, data.planId),
  ]);
  const { library, roster, sports, currentPlan } = planContext;

  const t0 = Date.now();
  let answer: PlanAnswer;
  try {
    answer = await (deps.generate ?? askGemini)({
      system: planSystemPrompt(data.source, data.mode),
      parts: [
        ...source.parts,
        { text: planContextPrompt(library, data.mode, currentPlan, sports) },
      ],
      lowMediaResolution: data.source === "video",
    });
  } finally {
    void source.cleanup();
  }
  console.info(
    "[ai-plan] read",
    JSON.stringify({
      source: data.source,
      mode: data.mode,
      ms: Date.now() - t0,
      isTrainingPlan: answer.isTrainingPlan,
      moves: answer.moves?.length ?? 0,
    }),
  );
  if (!answer.isTrainingPlan) throw notAPlan(data.source);

  const draft = toDraft(answer, { library, roster, currentPlan });
  if (data.mode === "create" && draft.moves.length === 0 && !draft.title)
    throw notAPlan(data.source);
  const kept = source.text ?? clean(answer.transcript);
  const result = await applyDraft(supabase, coachId, data.mode, data.planId, draft, kept);
  const listing = listingFields(answer);
  if (Object.keys(listing).length > 0) {
    // The plan is saved either way; a listing field that won't write is left for the coach.
    await setPlanMarketplaceFields(supabase, result.planId, listing).catch((e) =>
      console.error("[ai-plan] listing fields not saved", (e as Error)?.message),
    );
  }
  return result;
}

/** The coach's library, roster and (edit) the open plan. */
async function loadPlanContext(
  supabase: Client,
  coachId: string,
  mode: "create" | "edit",
  planId: string | undefined,
): Promise<{
  library: LibraryMove[];
  roster: { id: string; firstName: string; lastName: string }[];
  sports: string[];
  currentPlan?: CurrentPlan;
}> {
  const [libRes, rosterRes, levelsRes] = await Promise.all([
    supabase
      .from("moves")
      .select(
        "id, name, category, description, cue, why, default_target_kind, default_target_value",
      )
      .eq("coach_id", coachId)
      .is("archived_at", null),
    supabase
      .from("coach_athletes")
      .select("athlete_id, athletes!inner(id, first_name, last_name)")
      .eq("coach_id", coachId),
    supabase.from("coach_levels").select("sport").eq("coach_id", coachId),
  ]);
  if (libRes.error) dbError(libRes.error);
  if (rosterRes.error) dbError(rosterRes.error);
  // The sports only sharpen the reading; a failed lookup isn't worth failing the build.
  const sports = Array.from(
    new Set(((levelsRes.data ?? []) as { sport: string }[]).map((l) => l.sport).filter(Boolean)),
  );

  const library: LibraryMove[] = (libRes.data ?? []).map((r) => ({
    id: r.id as string,
    name: r.name as string,
    category: r.category as string,
    description: (r.description as string) ?? "",
    cue: (r.cue as string) ?? "",
    why: (r.why as string) ?? "",
    defaultTargetKind: (r.default_target_kind as "reps" | "mins") ?? "reps",
    defaultTargetValue: Number(r.default_target_value ?? 10),
  }));
  const roster = (rosterRes.data ?? []).map((row) => {
    const a = (
      row as unknown as { athletes: { id: string; first_name: string; last_name: string } }
    ).athletes;
    return { id: a.id, firstName: a.first_name ?? "", lastName: a.last_name ?? "" };
  });

  if (mode !== "edit" || !planId) return { library, roster, sports };
  const { data: plan, error } = await supabase
    .from("plans")
    .select("title, notes")
    .eq("id", planId)
    .eq("coach_id", coachId)
    .maybeSingle();
  if (error) dbError(error);
  if (!plan) throw new ApiError({ code: "not_found", status: 404, message: "Plan not found" });
  const { data: pm, error: pmError } = await supabase
    .from("plan_moves")
    .select("id, name, target_kind, target_value")
    .eq("plan_id", planId)
    .order("position", { ascending: true });
  if (pmError) dbError(pmError);
  return {
    library,
    roster,
    sports,
    currentPlan: {
      title: plan.title ?? "",
      notes: plan.notes ?? "",
      moves: (pm ?? []).map((m) => ({
        id: m.id as string,
        name: m.name as string,
        targetKind: m.target_kind as string,
        targetValue: Number(m.target_value),
      })),
    },
  };
}
