import { describe, expect, it } from "bun:test";
import { deflateRawSync } from "node:zlib";
import { PDFDocument, StandardFonts } from "pdf-lib";
import {
  detectDocumentKind,
  extractDocumentText,
  readZipEntry,
  wordXmlToText,
} from "./document-text.server";

const enc = new TextEncoder();

async function pdfFile(lines: string[]): Promise<File> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage();
  lines.forEach((line, i) => page.drawText(line, { x: 50, y: 750 - i * 20, size: 12, font }));
  return new File([(await doc.save()).slice()], "plan.pdf", { type: "application/pdf" });
}

/** A minimal zip (what a .docx is) with one entry, stored or deflated. */
function zipOf(name: string, content: string, deflate: boolean): Uint8Array {
  const raw = enc.encode(content);
  const data = deflate ? new Uint8Array(deflateRawSync(raw)) : raw;
  const nameBytes = enc.encode(name);
  const local = new Uint8Array(30 + nameBytes.length);
  const lv = new DataView(local.buffer);
  lv.setUint32(0, 0x04034b50, true);
  lv.setUint16(8, deflate ? 8 : 0, true);
  lv.setUint32(18, data.length, true);
  lv.setUint32(22, raw.length, true);
  lv.setUint16(26, nameBytes.length, true);
  local.set(nameBytes, 30);
  const central = new Uint8Array(46 + nameBytes.length);
  const cv = new DataView(central.buffer);
  cv.setUint32(0, 0x02014b50, true);
  cv.setUint16(10, deflate ? 8 : 0, true);
  cv.setUint32(20, data.length, true);
  cv.setUint32(24, raw.length, true);
  cv.setUint16(28, nameBytes.length, true);
  central.set(nameBytes, 46);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, 1, true);
  ev.setUint16(10, 1, true);
  ev.setUint32(12, central.length, true);
  ev.setUint32(16, local.length + data.length, true);
  const out = new Uint8Array(local.length + data.length + central.length + end.length);
  out.set(local, 0);
  out.set(data, local.length);
  out.set(central, local.length + data.length);
  out.set(end, local.length + data.length + central.length);
  return out;
}

const WORD_XML =
  '<?xml version="1.0"?><w:document><w:body>' +
  "<w:p><w:r><w:t>Week 1 &amp; 2</w:t></w:r></w:p>" +
  '<w:p><w:r><w:t xml:space="preserve">Squats </w:t></w:r><w:r><w:t>3x10</w:t></w:r><w:r><w:tab/><w:t>keep chest up</w:t></w:r></w:p>' +
  "<w:p><w:r><w:t>Plank</w:t><w:br/><w:t>30 seconds</w:t></w:r></w:p>" +
  "</w:body></w:document>";

describe("detectDocumentKind", () => {
  it("goes by the first bytes, then the name, then the declared type", () => {
    expect(detectDocumentKind(enc.encode("%PDF-1.7"), "", "notes.txt")).toBe("pdf");
    expect(detectDocumentKind(new Uint8Array([0x50, 0x4b, 3, 4]), "", "plan.docx")).toBe("docx");
    expect(detectDocumentKind(enc.encode("Squats 3x10"), "application/pdf", "plan.txt")).toBe(
      "text",
    );
    expect(detectDocumentKind(enc.encode("Squats 3x10"), "application/octet-stream")).toBe("text");
  });
  it("refuses a legacy .doc, other zips and binaries", () => {
    expect(
      detectDocumentKind(
        new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0]),
        "application/msword",
        "plan.doc",
      ),
    ).toBeNull();
    expect(
      detectDocumentKind(new Uint8Array([0x50, 0x4b, 3, 4]), "application/zip", "a.zip"),
    ).toBeNull();
    expect(
      detectDocumentKind(new Uint8Array([0xff, 0xd8, 0xff, 0]), "image/jpeg", "a.jpg"),
    ).toBeNull();
  });
});

describe("extractDocumentText", () => {
  it("reads a PDF", async () => {
    const { kind, text } = await extractDocumentText(
      await pdfFile(["Edge control plan", "Forward crossovers 10 reps"]),
    );
    expect(kind).toBe("pdf");
    expect(text).toContain("Edge control plan");
    expect(text).toContain("Forward crossovers 10 reps");
  });
  it("reads a Word document, stored or deflated", async () => {
    for (const deflate of [false, true]) {
      const zip = zipOf("word/document.xml", WORD_XML, deflate);
      const { kind, text } = await extractDocumentText(new File([zip.slice()], "plan.docx"));
      expect(kind).toBe("docx");
      expect(text).toBe("Week 1 & 2\nSquats 3x10 keep chest up\nPlank\n30 seconds");
    }
  });
  it("reads a text file and tidies it", async () => {
    const file = new File(["Day 1 warm-up\r\n\r\n\r\n\r\nSquats   3x10  \n"], "plan.txt");
    expect((await extractDocumentText(file)).text).toBe("Day 1 warm-up\n\nSquats 3x10");
  });
  it("caps very long text", async () => {
    const { text, truncated } = await extractDocumentText(
      new File(["Squats 3x10. ".repeat(5000)], "plan.txt"),
    );
    expect(truncated).toBe(true);
    expect(text.length).toBe(30_000);
  });
  it("is 415 for what it can't read and 422 for no text", async () => {
    await expect(
      extractDocumentText(new File([new Uint8Array([0xff, 0xd8, 0xff, 0])], "a.jpg")),
    ).rejects.toMatchObject({ code: "unsupported_media_type", status: 415 });
    await expect(extractDocumentText(new File(["   \n  "], "empty.txt"))).rejects.toMatchObject({
      code: "unprocessable",
      status: 422,
    });
    await expect(
      extractDocumentText(new File([zipOf("readme.txt", "hi", false).slice()], "plan.docx")),
    ).rejects.toMatchObject({ code: "unsupported_media_type" });
  });
});

describe("readZipEntry / wordXmlToText", () => {
  it("finds an entry by name and misses an absent one", async () => {
    const zip = zipOf("word/document.xml", "<x/>", true);
    expect(await readZipEntry(zip, "word/document.xml")).toBe("<x/>");
    expect(await readZipEntry(zip, "word/other.xml")).toBeNull();
  });
  it("decodes entities", () => {
    expect(wordXmlToText("<w:p><w:t>a &lt;b&gt; &#233;</w:t></w:p>")).toBe("a <b> é\n");
  });
});
