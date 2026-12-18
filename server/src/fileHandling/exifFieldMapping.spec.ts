import { describe, it, expect } from "@jest/globals";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { mapRawExifToMetadata, toStringList } from "./exifFieldMapping.ts";
import { getExifMetadataFromFile } from "./fileUtils.ts";
import { rowToFileRecord } from "../indexDatabase/rowFileRecordConversionFunctions.ts";

const xmpWithBags = (people: string[], keywords: string[]) => {
  const bag = (items: string[]) =>
    `<rdf:Bag>${items.map((item) => `<rdf:li>${item}</rdf:li>`).join("")}</rdf:Bag>`;
  return `<x:xmpmeta xmlns:x="adobe:ns:meta/">
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about=""
  xmlns:dc="http://purl.org/dc/elements/1.1/"
  xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/">
<Iptc4xmpExt:PersonInImage>${bag(people)}</Iptc4xmpExt:PersonInImage>
<dc:subject>${bag(keywords)}</dc:subject>
</rdf:Description>
</rdf:RDF>
</x:xmpmeta>`;
};

const jpegWithXmp = async (xmp: string) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "photrix-xmp-lists-"));
  const file = path.join(dir, "photo.jpg");
  const buffer = await sharp({
    create: { width: 16, height: 16, channels: 3, background: { r: 90, g: 120, b: 150 } },
  })
    .jpeg()
    .withXmp(xmp)
    .toBuffer();
  writeFileSync(file, buffer);
  return file;
};

describe("toStringList", () => {
  it("turns a single value into a one-item list", () => {
    expect(toStringList("Mark Twain")).toEqual(["Mark Twain"]);
    expect(toStringList(1909)).toEqual(["1909"]);
  });

  it("keeps lists and drops blanks and non-text items", () => {
    expect(toStringList(["Orville", " ", "Wilbur", { lang: "en" }])).toEqual([
      "Orville",
      "Wilbur",
    ]);
    expect(toStringList("  ")).toBeUndefined();
    expect(toStringList([])).toBeUndefined();
  });
});

describe("mapRawExifToMetadata lists", () => {
  it("returns one named person and one keyword as lists", () => {
    const metadata = mapRawExifToMetadata({
      PersonInImage: "Mark Twain",
      subject: "portrait",
    });
    expect(metadata.personInImage).toEqual(["Mark Twain"]);
    expect(metadata.tags).toEqual(["portrait"]);
  });

  it("still prefers the later tag fields when several are present", () => {
    const metadata = mapRawExifToMetadata({
      Keywords: "old",
      hierarchicalSubject: ["a|b", "c"],
    });
    expect(metadata.tags).toEqual(["a|b", "c"]);
  });
});

describe("one-item XMP bags in a real file", () => {
  it("reads one person and one keyword as lists, like longer bags", async () => {
    const single = await getExifMetadataFromFile(
      await jpegWithXmp(xmpWithBags(["Mark Twain"], ["portrait"])),
    );
    expect(single.personInImage).toEqual(["Mark Twain"]);
    expect(single.tags).toEqual(["portrait"]);

    const pair = await getExifMetadataFromFile(
      await jpegWithXmp(
        xmpWithBags(["Orville Wright", "Wilbur Wright"], ["flight", "1909"]),
      ),
    );
    expect(pair.personInImage).toEqual(["Orville Wright", "Wilbur Wright"]);
    expect(pair.tags).toEqual(["flight", "1909"]);
  });
});

describe("rowToFileRecord lists", () => {
  it("reads a bare string saved by an older index as a one-item list", () => {
    const record = rowToFileRecord({
      folder: "/History/",
      fileName: "portrait.jpg",
      personInImage: JSON.stringify("Mark Twain"),
      tags: JSON.stringify(["portrait", "1871"]),
    });
    expect(record.personInImage).toEqual(["Mark Twain"]);
    expect(record.tags).toEqual(["portrait", "1871"]);
  });
});

describe("XML escapes in XMP text", () => {
  it("decodes them in captions, names and keywords", () => {
    const metadata = mapRawExifToMetadata({
      description: {
        value: "View from Verkamp&#x27;s Visitor Center",
        lang: "x-default",
      },
      PersonInImage: ["Salt &amp; Pepper", "O&#39;Brien"],
      subject: "fish &amp; chips",
    });
    expect(metadata.description).toBe("View from Verkamp's Visitor Center");
    expect(metadata.personInImage).toEqual(["Salt & Pepper", "O'Brien"]);
    expect(metadata.tags).toEqual(["fish & chips"]);
  });

  it("leaves text that only looks like an escape alone", () => {
    const metadata = mapRawExifToMetadata({ description: "R&D; fees &nbsp; &#0; stay" });
    expect(metadata.description).toBe("R&D; fees &nbsp; &#0; stay");
  });

  it("decodes a caption read from a real file", async () => {
    // One line on purpose: with the newlines this made a 636-byte file, and
    // exifr 7.1.3 on Node 20 throws reading a few exact tiny file sizes
    // (636, 705, 774 bytes here), which is a test-fixture accident, not this.
    const file = await jpegWithXmp(
      `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">` +
        `<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/">` +
        `<dc:description><rdf:Alt><rdf:li xml:lang="x-default">Verkamp&#x27;s &amp; Kolb</rdf:li></rdf:Alt></dc:description>` +
        `</rdf:Description></rdf:RDF></x:xmpmeta>`,
    );
    const metadata = await getExifMetadataFromFile(file);
    expect(metadata.description).toBe("Verkamp's & Kolb");
  });
});
