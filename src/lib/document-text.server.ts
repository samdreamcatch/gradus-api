/**
 * The text of an uploaded document for "Build from → Upload a document": PDF (pdf.js via
 * `unpdf`), Word .docx (a zip; its `word/document.xml`) or plain text. Pure apart from
 * the file: no AI, no database.
 */
import { ApiError } from "./api/errors";

/** The largest file accepted. */
export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
/** The most text sent to the model: plan documents are short, and this keeps it fast. */
export const MAX_DOCUMENT_CHARS = 30_000;
/** Less than this much text (after extraction) is "nothing to read". */
const MIN_DOCUMENT_CHARS = 20;

export type DocumentKind = "pdf" | "docx" | "text";

/* ---------------- Text extraction ---------------- */

const unsupported = () =>
  new ApiError({
    code: "unsupported_media_type",
    status: 415,
    message: "Upload a PDF, a Word file (.docx) or a text file.",
  });

const nothingToRead = () =>
  new ApiError({
    code: "unprocessable",
    status: 422,
    message:
      "We couldn't find any text in that file. If it's a scan or a photo, type the plan out instead.",
  });

function extensionOf(name: string | undefined): string {
  const m = /\.([a-z0-9]+)$/i.exec(name ?? "");
  return m ? m[1]!.toLowerCase() : "";
}

/**
 * What kind of file this is: its first bytes, then its extension, then its declared
 * type (least trusted). Legacy `.doc` and anything else is null.
 */
export function detectDocumentKind(
  bytes: Uint8Array,
  type: string,
  name?: string,
): DocumentKind | null {
  const ext = extensionOf(name);
  if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46)
    return "pdf"; // %PDF
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    // A zip: only a Word document is readable here.
    return ext === "docx" || type.includes("wordprocessingml") || ext === "" ? "docx" : null;
  }
  // The extension beats the part's declared type: the app labels every upload as a PDF.
  if (ext === "pdf") return "pdf";
  if (["txt", "md", "markdown", "csv", "tsv", "text"].includes(ext) || type.startsWith("text/")) {
    return "text";
  }
  if (looksLikeText(bytes)) return "text";
  if (type === "application/pdf") return "pdf";
  return null;
}

/** No NUL bytes in the first 4 KB, and it decodes as UTF-8. */
function looksLikeText(bytes: Uint8Array): boolean {
  const head = bytes.subarray(0, 4096);
  if (head.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(head);
    return true;
  } catch {
    return false;
  }
}

/** The file's readable text, whitespace tidied. Throws 415 / 422 for what can't be read. */
export async function extractDocumentText(file: Blob & { name?: string }): Promise<{
  kind: DocumentKind;
  text: string;
  truncated: boolean;
}> {
  if (file.size > MAX_DOCUMENT_BYTES) {
    throw new ApiError({
      code: "payload_too_large",
      status: 413,
      message: "That file is too big. Keep documents under 10 MB.",
    });
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const kind = detectDocumentKind(bytes, file.type ?? "", file.name);
  if (!kind) throw unsupported();

  let raw: string;
  try {
    raw =
      kind === "pdf"
        ? await pdfText(bytes)
        : kind === "docx"
          ? await docxText(bytes)
          : new TextDecoder("utf-8").decode(bytes);
  } catch (e) {
    if (e instanceof ApiError) throw e;
    console.error("[document] extract failed", kind, (e as Error)?.message);
    throw new ApiError({
      code: "unprocessable",
      status: 422,
      message: "We couldn't open that file. Check it isn't password-protected or damaged.",
    });
  }

  const text = tidy(raw);
  if (text.replace(/\s/g, "").length < MIN_DOCUMENT_CHARS) throw nothingToRead();
  const truncated = text.length > MAX_DOCUMENT_CHARS;
  return { kind, text: truncated ? text.slice(0, MAX_DOCUMENT_CHARS) : text, truncated };
}

export function tidy(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function pdfText(bytes: Uint8Array): Promise<string> {
  // Loaded only here (pdf.js is 2.2 MB), as in src/lib/knowledge-pdf.server.ts.
  const { getDocumentProxy } = await import("unpdf");
  const pdf = await getDocumentProxy(bytes);
  const pages: string[] = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const page = await pdf.getPage(n);
    const content = await page.getTextContent();
    let text = "";
    for (const item of content.items as { str?: string; hasEOL?: boolean }[]) {
      if (typeof item.str === "string") text += item.str;
      text += item.hasEOL ? "\n" : " ";
    }
    pages.push(text);
    page.cleanup();
    if (pages.join("\n").length > MAX_DOCUMENT_CHARS) break;
  }
  return pages.join("\n\n");
}

/** A .docx is a zip; its text is in `word/document.xml`. */
async function docxText(bytes: Uint8Array): Promise<string> {
  const xml = await readZipEntry(bytes, "word/document.xml");
  if (xml === null) throw unsupported();
  return wordXmlToText(xml);
}

/** Paragraphs and line breaks become new lines, tabs stay tabs, everything else is dropped. */
export function wordXmlToText(xml: string): string {
  let out = "";
  const token = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\/>|<w:(?:br|cr)\b[^>]*\/>|<\/w:p>/g;
  for (const m of xml.matchAll(token)) {
    if (m[1] !== undefined) out += decodeXmlEntities(m[1]);
    else if (m[0] === "<w:tab/>") out += "\t";
    else out += "\n";
  }
  return out;
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&");
}

/**
 * One file out of a zip, as UTF-8 text; null when it isn't there. Reads the central
 * directory, so data descriptors and odd local headers don't matter. Stored (0) and
 * deflated (8) entries only, which is all Word writes.
 */
export async function readZipEntry(zip: Uint8Array, wanted: string): Promise<string | null> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  // End of central directory: signature 0x06054b50, within the last 64 KB + 22 bytes.
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65_557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a zip");
  const entries = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  const names = new TextDecoder();
  for (let n = 0; n < entries; n++) {
    if (view.getUint32(p, true) !== 0x02014b50) throw new Error("bad central directory");
    const method = view.getUint16(p + 10, true);
    const compressedSize = view.getUint32(p + 20, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const localOffset = view.getUint32(p + 42, true);
    const name = names.decode(zip.subarray(p + 46, p + 46 + nameLen));
    if (name === wanted) {
      const localNameLen = view.getUint16(localOffset + 26, true);
      const localExtraLen = view.getUint16(localOffset + 28, true);
      const start = localOffset + 30 + localNameLen + localExtraLen;
      const data = zip.subarray(start, start + compressedSize);
      if (method === 0) return new TextDecoder().decode(data);
      if (method !== 8) throw new Error(`zip method ${method}`);
      return await inflateRaw(data);
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

/** Raw-deflate decompress: the web stream where there is one, else Node's zlib. */
async function inflateRaw(data: Uint8Array): Promise<string> {
  if (typeof DecompressionStream === "function") {
    const stream = new Blob([data.slice()])
      .stream()
      .pipeThrough(new DecompressionStream("deflate-raw"));
    return await new Response(stream).text();
  }
  const { inflateRawSync } = await import("node:zlib");
  return new TextDecoder().decode(inflateRawSync(data));
}
