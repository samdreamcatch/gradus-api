/**
 * Google's Gemini API, called directly (no Lovable gateway) with `GEMINI_API_KEY`: the
 * "Build from" plan builder (src/lib/ai-plan-build.server.ts). One `generateContent`
 * call takes text, audio and video alike and answers JSON in a given schema.
 *
 * Speed: `thinkingLevel` (`GEMINI_THINKING_LEVEL`, default `minimal`) keeps Gemini's
 * thinking short, which is most of its latency on extraction work; video is read at low
 * media resolution. Media up to `INLINE_MEDIA_MAX_BYTES` rides inside the request;
 * bigger files go through the Files API first and are deleted after.
 */
import { ApiError } from "./api/errors";

const API = "https://generativelanguage.googleapis.com";

/** The fast model; `GEMINI_PLAN_MODEL` overrides it. */
export const GEMINI_FLASH_LITE = "gemini-3.1-flash-lite";

/** Under Gemini's 20 MB request cap once base64'd (×4/3) with the prompt. */
export const INLINE_MEDIA_MAX_BYTES = 14 * 1024 * 1024;

export function geminiApiKey(): string | undefined {
  return process.env.GEMINI_API_KEY?.trim() || undefined;
}

export function planModelId(): string {
  return (
    process.env.GEMINI_PLAN_MODEL?.trim() ||
    process.env.GEMINI_DOCUMENT_MODEL?.trim() ||
    GEMINI_FLASH_LITE
  );
}

/** A response schema in Gemini's OpenAPI subset (`type: "OBJECT"`, `nullable`, …). */
export type GeminiSchema = Record<string, unknown>;

export type GeminiPart =
  | { text: string }
  | { inline_data: { mime_type: string; data: string } }
  | { file_data: { mime_type: string; file_uri: string } };

export class GeminiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "GeminiError";
  }
}

export interface GenerateJsonOptions {
  model?: string;
  system: string;
  parts: GeminiPart[];
  schema: GeminiSchema;
  /** Video: read frames at low resolution (much faster, plenty for reading a plan). */
  lowMediaResolution?: boolean;
  timeoutMs?: number;
  /** Tests: the HTTP call. */
  fetch?: typeof fetch;
}

/** One `generateContent` call answering JSON in `schema`; returns the parsed object. */
export async function geminiGenerateJson<T>(opts: GenerateJsonOptions): Promise<T> {
  const key = geminiApiKey();
  if (!key) throw new GeminiError("GEMINI_API_KEY is not set", 0);
  const doFetch = opts.fetch ?? fetch;
  const res = await doFetch(`${API}/v1beta/models/${opts.model ?? planModelId()}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    signal: AbortSignal.timeout(opts.timeoutMs ?? 45_000),
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: opts.system }] },
      contents: [{ role: "user", parts: opts.parts }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: "application/json",
        responseSchema: opts.schema,
        thinkingConfig: { thinkingLevel: process.env.GEMINI_THINKING_LEVEL?.trim() || "minimal" },
        ...(opts.lowMediaResolution ? { mediaResolution: "MEDIA_RESOLUTION_LOW" } : {}),
      },
    }),
  });
  const body = (await res.json().catch(() => null)) as {
    error?: { message?: string };
    candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
  } | null;
  if (!res.ok) throw new GeminiError(body?.error?.message ?? `HTTP ${res.status}`, res.status);
  const text = body?.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
  if (!text.trim()) {
    throw new GeminiError(
      `empty answer (${body?.candidates?.[0]?.finishReason ?? "no candidate"})`,
      502,
    );
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new GeminiError("answer wasn't JSON", 502);
  }
}

/** Media as a request part: inline when small, else uploaded through the Files API. */
export async function geminiMediaPart(
  bytes: Uint8Array,
  mimeType: string,
  opts: { fetch?: typeof fetch } = {},
): Promise<{ part: GeminiPart; cleanup: () => Promise<void> }> {
  if (bytes.byteLength <= INLINE_MEDIA_MAX_BYTES) {
    return {
      part: { inline_data: { mime_type: mimeType, data: Buffer.from(bytes).toString("base64") } },
      cleanup: async () => {},
    };
  }
  const file = await uploadToFilesApi(bytes, mimeType, opts.fetch ?? fetch);
  return {
    part: { file_data: { mime_type: mimeType, file_uri: file.uri } },
    cleanup: () => deleteGeminiFile(file.name, opts.fetch ?? fetch),
  };
}

/** Resumable upload, then wait until Gemini has processed it (videos take a few seconds). */
async function uploadToFilesApi(
  bytes: Uint8Array,
  mimeType: string,
  doFetch: typeof fetch,
): Promise<{ name: string; uri: string }> {
  const key = geminiApiKey();
  if (!key) throw new GeminiError("GEMINI_API_KEY is not set", 0);
  const start = await doFetch(`${API}/upload/v1beta/files`, {
    method: "POST",
    headers: {
      "x-goog-api-key": key,
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(bytes.byteLength),
      "X-Goog-Upload-Header-Content-Type": mimeType,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ file: { display_name: "gradus-plan-upload" } }),
  });
  const uploadUrl = start.headers.get("x-goog-upload-url");
  if (!start.ok || !uploadUrl) throw new GeminiError("upload start failed", start.status || 502);
  const done = await doFetch(uploadUrl, {
    method: "POST",
    headers: {
      "X-Goog-Upload-Command": "upload, finalize",
      "X-Goog-Upload-Offset": "0",
      "Content-Length": String(bytes.byteLength),
    },
    body: bytes.slice(),
  });
  const uploaded = (await done.json().catch(() => null)) as {
    file?: { name: string; uri: string; state?: string };
  } | null;
  if (!done.ok || !uploaded?.file) throw new GeminiError("upload failed", done.status || 502);
  let file = uploaded.file;
  const deadline = Date.now() + 60_000;
  while (file.state === "PROCESSING") {
    if (Date.now() > deadline) throw new GeminiError("file processing timed out", 504);
    await new Promise((r) => setTimeout(r, 1_000));
    const poll = await doFetch(`${API}/v1beta/${file.name}`, {
      headers: { "x-goog-api-key": key },
    });
    file = (await poll.json()) as typeof file;
  }
  if (file.state === "FAILED") throw new GeminiError("Gemini couldn't process that file", 422);
  return { name: file.name, uri: file.uri };
}

async function deleteGeminiFile(name: string, doFetch: typeof fetch): Promise<void> {
  const key = geminiApiKey();
  if (!key) return;
  await doFetch(`${API}/v1beta/${name}`, {
    method: "DELETE",
    headers: { "x-goog-api-key": key },
  }).catch(() => {});
}

/** A Gemini failure as the coach-facing API error. */
export function geminiApiError(e: unknown): ApiError {
  if (e instanceof ApiError) return e;
  const status = e instanceof GeminiError ? e.status : 0;
  if (status === 429) {
    return new ApiError({
      code: "ai_busy",
      status: 503,
      message: "AI is busy — try again in a moment.",
    });
  }
  return new ApiError({
    code: "ai_unavailable",
    status: 503,
    message: "We couldn't read a plan from that right now. Try again in a moment.",
  });
}
