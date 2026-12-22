import { describe, expect, it, jest } from "@jest/globals";
import { ESCAPED_TEXT_BACKFILL_VERSION, ExifBackfills } from "./exifBackfills.ts";
import { DATABASE_TEST_TIMEOUT_MS, withTempDb } from "./withTempDb.fixture.ts";

jest.setTimeout(DATABASE_TEST_TIMEOUT_MS);

type Row = {
  fileName: string;
  description?: string;
  personInImage?: string;
  tags?: string;
  lens?: string;
  edited?: boolean;
};

const rows: Row[] = [
  { fileName: "apostrophe.jpg", description: "Verkamp&#x27;s visitor center" },
  { fileName: "ampersand.jpg", description: "Salt &AMP; Pepper" },
  { fileName: "person.jpg", personInImage: '["O&apos;Brien"]' },
  { fileName: "keyword.jpg", tags: '["Rock &amp; Roll"]' },
  { fileName: "lens.jpg", lens: "24&#8211;70mm" },
  {
    fileName: "plain.jpg",
    description: "Salt & Pepper; at the beach",
    tags: '["Beach"]',
  },
  { fileName: "edited.jpg", description: "Verkamp&#x27;s", edited: true },
  { fileName: "empty.jpg" },
];

describe("ExifBackfills.requeueEscapedText", () => {
  it("re-queues files whose stored text still has XML escapes, once", async () => {
    await withTempDb(async (_db, sqlite) => {
      for (const row of rows) {
        await sqlite.run(
          `INSERT INTO files (folder, fileName, mimeType, description, personInImage, tags, lens, exifProcessedAt, userMetadataDirtyAt)
           VALUES ('/2026/', ?, 'image/jpeg', ?, ?, ?, ?, 1000, ?)`,
          row.fileName,
          row.description ?? null,
          row.personInImage ?? null,
          row.tags ?? null,
          row.lens ?? null,
          row.edited ? 1000 : null,
        );
      }
      await sqlite.exec(`PRAGMA user_version = ${ESCAPED_TEXT_BACKFILL_VERSION - 1}`);

      const backfills = new ExifBackfills(sqlite, () => {});
      await backfills.requeueEscapedText();

      const requeued = async () =>
        (
          await sqlite.all<{ fileName: string }>(
            "SELECT fileName FROM files WHERE exifProcessedAt IS NULL ORDER BY fileName",
          )
        ).map((r) => r.fileName);
      expect(await requeued()).toEqual([
        "ampersand.jpg",
        "apostrophe.jpg",
        "keyword.jpg",
        "lens.jpg",
        "person.jpg",
      ]);
      expect(
        (await sqlite.get<{ user_version: number }>("PRAGMA user_version"))?.user_version,
      ).toBe(ESCAPED_TEXT_BACKFILL_VERSION);

      await sqlite.run("UPDATE files SET exifProcessedAt = 2000");
      await backfills.requeueEscapedText();
      expect(await requeued()).toEqual([]);
    });
  });
});
