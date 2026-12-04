/**
 * Documents the model reads in its own request: their type and page count.
 *
 * Constructs covered:
 * - A PDF is counted by its page tree (`pdf-lib`). A DOCX by the larger of `docProps/app.xml`
 *   (`<Pages>`) and an estimate from the length of its text: generators leave a template's count
 *   there (review of part 2, 4 December 2026). A PPTX by its slide parts, whatever `<Slides>` says.
 * - The main part is found by `[Content_Types].xml`, not by its usual name (`word/document2.xml`);
 *   a part's type comes from its Override or, without one, from the Default of its extension, and
 *   part names compare without case (OPC). A DOCX estimate reads every text part (footnotes
 *   too), so a stale `<Pages>` cannot hide the text there (repeat review of part 2).
 * - Text is stripped of tags in linear time: unclosed `<` made it quadratic (a 404-byte DOCX took
 *   18 s).
 * - Old DOC and PPT (an OLE compound file) are named as such: their page count cannot be read, and
 *   the owner chose an honest refusal.
 * - Bytes of no supported document are not a document; a document whose pages cannot be read says
 *   so (`pages: null`).
 */
import zlib from "node:zlib";

import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";

import { DOCUMENT_MAX_PAGES, documentInfo } from "./document-pages.js";

async function pdf(pages: number): Promise<Uint8Array> {
  const document = await PDFDocument.create();
  for (let page = 0; page < pages; page += 1) document.addPage([200, 200]);
  return await document.save();
}

/** A ZIP of deflated entries, as Office writes them. */
function zip(entries: Readonly<Record<string, string>>): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const raw = Buffer.from(text, "utf8");
    const data = zlib.deflateRawSync(raw);
    const nameBytes = Buffer.from(name, "utf8");
    const crc = zlib.crc32(raw) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, directory, end]));
}

const WORD_MAIN =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";
const SLIDES_MAIN =
  "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml";
const SLIDE = "application/vnd.openxmlformats-officedocument.presentationml.slide+xml";

function contentTypes(overrides: readonly (readonly [string, string])[]): string {
  const parts = overrides
    .map(([part, type]) => `<Override ContentType="${type}" PartName="/${part}"/>`)
    .join("");
  return `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${parts}</Types>`;
}

function docx(appXml: string | null, text = "Привет", main = "word/document.xml"): Uint8Array {
  return zip({
    "[Content_Types].xml": contentTypes([[main, WORD_MAIN]]),
    ...(appXml === null ? {} : { "docProps/app.xml": appXml }),
    [main]: `<w:document><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
  });
}

function pptx(appXml: string | null, slides: number): Uint8Array {
  const names = Array.from({ length: slides }, (_, index) => `ppt/slides/slide${index + 1}.xml`);
  const parts: Record<string, string> = {
    "[Content_Types].xml": contentTypes([
      ["ppt/presentation.xml", SLIDES_MAIN],
      ...names.map((name) => [name, SLIDE] as const),
    ]),
    "ppt/presentation.xml": "<p:presentation/>",
  };
  if (appXml !== null) parts["docProps/app.xml"] = appXml;
  for (const name of names) parts[name] = "<p:sld/>";
  return zip(parts);
}

describe("documentInfo", () => {
  it("counts the pages of a PDF", async () => {
    expect(await documentInfo(await pdf(3))).toEqual({
      kind: "pdf",
      mediaType: "application/pdf",
      pages: 3,
    });
  });

  it("counts a DOCX by the larger of its stated pages and its text, finding its main part", async () => {
    expect(await documentInfo(docx("<Properties><Pages>12</Pages></Properties>"))).toMatchObject({
      kind: "docx",
      pages: 12,
    });
    const long = "слово ".repeat(60_000);
    for (const appXml of [null, "<Properties><Pages>1</Pages></Properties>"]) {
      const info = await documentInfo(docx(appXml, long));
      expect(info?.kind).toBe("docx");
      expect(info?.pages).toBeGreaterThan(DOCUMENT_MAX_PAGES);
    }
    expect(await documentInfo(docx(null, "Привет", "word/document2.xml"))).toMatchObject({
      kind: "docx",
      pages: 1,
    });
  });

  it("counts the slides of a PPTX by its slide parts, whatever its properties say", async () => {
    expect(
      await documentInfo(pptx("<Properties><Slides>7</Slides></Properties>", 2)),
    ).toMatchObject({ kind: "pptx", pages: 2 });
    expect(
      await documentInfo(pptx("<Properties><Slides>1</Slides></Properties>", 60)),
    ).toMatchObject({ kind: "pptx", pages: 60 });
    expect(await documentInfo(pptx(null, 4))).toMatchObject({ kind: "pptx", pages: 4 });
  });

  it("types the parts by their extension's Default and names without case", async () => {
    const slides: Record<string, string> = {};
    for (let slide = 1; slide <= 60; slide += 1) slides[`ppt/slides/s${slide}.xml`] = "<p:sld/>";
    const byDefault = zip({
      "[Content_Types].xml": `<Types><Default Extension="XML" ContentType="${SLIDE}"/><Override PartName="/ppt/presentation.xml" ContentType="${SLIDES_MAIN}"/></Types>`,
      "ppt/presentation.xml": "<p:presentation/>",
      ...slides,
    });
    expect(await documentInfo(byDefault)).toMatchObject({ kind: "pptx", pages: 60 });

    const otherCase = zip({
      "[Content_Types].xml": contentTypes([["Word/Document.xml", WORD_MAIN]]),
      "word/document.xml": "<w:document><w:t>Привет</w:t></w:document>",
    });
    expect(await documentInfo(otherCase)).toMatchObject({ kind: "docx", pages: 1 });
  });

  it("estimates a DOCX from all its text parts, footnotes included", async () => {
    const FOOTNOTES =
      "application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml";
    const info = await documentInfo(
      zip({
        "[Content_Types].xml": contentTypes([
          ["word/document.xml", WORD_MAIN],
          ["word/footnotes.xml", FOOTNOTES],
        ]),
        "docProps/app.xml": "<Properties><Pages>1</Pages></Properties>",
        "word/document.xml": "<w:document><w:t>См. сноску</w:t></w:document>",
        "word/footnotes.xml": `<w:footnotes><w:t>${"слово ".repeat(60_000)}</w:t></w:footnotes>`,
      }),
    );

    expect(info?.pages).toBeGreaterThan(DOCUMENT_MAX_PAGES);
  });

  // Repeat review of part 2, 4 December 2026: the estimate counted styles and settings parts and
  // the indentation between tags; a 20-page DOCX from python-docx's template came out at 51 pages.
  it("estimates a DOCX only from the text runs of its text parts, not styles or indentation", async () => {
    const STYLES = "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml";
    const indent = "\n" + " ".repeat(40);
    const info = await documentInfo(
      zip({
        "[Content_Types].xml": contentTypes([
          ["word/document.xml", WORD_MAIN],
          ["word/styles.xml", STYLES],
        ]),
        "word/document.xml": `<w:document>${indent}<w:body>${indent}<w:p>${indent}<w:r>${indent}<w:t xml:space="preserve">Короткий текст</w:t>${indent}</w:r></w:p></w:body>${indent.repeat(5_000)}</w:document>`,
        "word/styles.xml": `<w:styles>${`${indent}<w:style w:type="paragraph"/>`.repeat(5_000)}</w:styles>`,
      }),
    );

    expect(info).toMatchObject({ kind: "docx", pages: 1 });
  });

  it("strips the tags of a DOCX in linear time, unclosed ones included", async () => {
    const started = performance.now();

    const info = await documentInfo(
      zip({
        "[Content_Types].xml": contentTypes([["word/document.xml", WORD_MAIN]]),
        "word/document.xml": "<".repeat(400_000),
      }),
    );

    expect(info?.kind).toBe("docx");
    // Quadratic stripping took about 40 s here (80 000 characters took 1.7 s on 4 December 2026).
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("names an old DOC or PPT, whose pages it cannot read", async () => {
    const compoundFile = Buffer.alloc(1024);
    Buffer.from("d0cf11e0a1b11ae1", "hex").copy(compoundFile);

    expect(await documentInfo(new Uint8Array(compoundFile))).toEqual({
      kind: "legacy",
      mediaType: "application/x-cfb",
      pages: null,
    });
  });

  it("says a broken PDF has no readable page count, and plain text is no document", async () => {
    const broken = new TextEncoder().encode("%PDF-1.7\nnot really a pdf");

    expect(await documentInfo(broken)).toEqual({
      kind: "pdf",
      mediaType: "application/pdf",
      pages: null,
    });
    expect(await documentInfo(new TextEncoder().encode("просто текст"))).toBeNull();
  });
});
