"""The wall screensaver and day-photo pickers never return a screen capture.

Runs both scripts in scripts/dayPhoto against a throwaway index with the
columns they read, so a capture that outweighs every photo on its day still
loses to the photo.
"""
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from datetime import datetime, timezone

SCRIPTS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts", "dayPhoto")
DAY_MS = 86_400_000


def build_db(path, rows, faces=None):
    conn = sqlite3.connect(path)
    conn.executescript(
        """
        CREATE TABLE files (folder TEXT, fileName TEXT, mimeType TEXT, dateTaken INTEGER,
                            rating INTEGER, photoQualityScore REAL, isScreenCapture INTEGER,
                            cameraMake TEXT, cameraModel TEXT);
        CREATE TABLE faces (folder TEXT, fileName TEXT, clusterId INTEGER, smileScore REAL);
        CREATE TABLE faceClusters (id INTEGER, name TEXT, personId INTEGER);
        """
    )
    # A row is (fileName, dateTaken, rating, isScreenCapture[, cameraMake[, cameraModel]]);
    # the camera defaults to a make and model so only the no-camera tests care.
    padded = [tuple(row) + ("Cam", "M1")[len(row) - 4:] for row in rows]
    conn.executemany(
        "INSERT INTO files VALUES ('/pics/', ?, 'image/png', ?, ?, NULL, ?, ?, ?)", padded
    )
    for i, name in enumerate(faces or []):
        conn.execute("INSERT INTO faces VALUES ('/pics/', ?, 1, 0.9)", (name,))
    if faces:
        conn.execute("INSERT INTO faceClusters VALUES (1, 'Alice Example', NULL)")
    conn.commit()
    conn.close()


def run(script, *args, db):
    out = subprocess.run(
        [sys.executable, os.path.join(SCRIPTS, script), *map(str, args)],
        env={**os.environ, "PHOTRIX_INDEX_DB": db},
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    return [json.loads(line) for line in out.splitlines() if line.strip()]


class ScreenCapturePicksTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = os.path.join(self.tmp.name, "index.db")

    def tearDown(self):
        self.tmp.cleanup()

    def test_screensaver_skips_captures(self):
        now = int(time.time() * 1000)
        rows = []
        for day in range(1, 31):
            t = now - day * DAY_MS
            rows.append((f"capture_{day}.png", t, 5, 1))  # heaviest on its day
            rows.append((f"photo_{day}.png", t + 1000, 0, 0 if day % 2 else None))
        build_db(self.db, rows)

        [result] = run("screensaver_pick.py", 200, 60, db=self.db)
        paths = [p["path"] for p in result["photos"]]
        self.assertEqual(result["pool"], 30)
        self.assertEqual(len(paths), 30)
        self.assertFalse([p for p in paths if "capture_" in p])

    def test_day_photo_skips_captures(self):
        day = datetime(2026, 3, 14, tzinfo=timezone.utc)
        t = int(day.timestamp() * 1000) + 3600_000
        build_db(self.db, [("capture.png", t, 5, 1), ("photo.png", t + 1000, 1, 0)])

        [result] = run("day_photo_pick.py", "2026-03-14", db=self.db)
        self.assertEqual(result["fileName"], "photo.png")
        self.assertEqual(result["candidateCount"], 1)

    def test_day_with_only_captures_has_no_winner(self):
        day = datetime(2026, 3, 15, tzinfo=timezone.utc)
        build_db(self.db, [("capture.png", int(day.timestamp() * 1000) + 60_000, 5, 1)])

        [result] = run("day_photo_pick.py", "2026-03-15", db=self.db)
        self.assertIsNone(result["winner"])

    def test_day_photo_skips_saved_images_without_a_named_person(self):
        day = datetime(2026, 3, 16, tzinfo=timezone.utc)
        t = int(day.timestamp() * 1000) + 3600_000
        # flyer: no camera, no person, rated highest; kept: shared photo of Alice
        # (no camera, named face); model-only: a model but no make; real: has both.
        build_db(
            self.db,
            [
                ("flyer.jpg", t, 5, 0, None, None),
                ("shared.jpg", t + 1000, 1, 0, None, None),
                ("model_only.jpg", t + 2000, 0, 0, None, "Galaxy"),
                ("real.jpg", t + 3000, 0, 0),
            ],
            faces=["shared.jpg"],
        )
        [result] = run("day_photo_pick.py", "2026-03-16", db=self.db)
        self.assertEqual(result["fileName"], "shared.jpg")
        self.assertEqual(result["candidateCount"], 3)

    def test_day_with_only_saved_images_has_no_winner(self):
        day = datetime(2026, 3, 17, tzinfo=timezone.utc)
        t = int(day.timestamp() * 1000) + 60_000
        build_db(self.db, [("flyer.jpg", t, 5, 0, None, None)])
        [result] = run("day_photo_pick.py", "2026-03-17", db=self.db)
        self.assertIsNone(result["winner"])

    def test_screensaver_skips_saved_images_without_a_named_person(self):
        now = int(time.time() * 1000)
        t = now - 3 * DAY_MS
        build_db(
            self.db,
            [
                ("flyer.jpg", t, 5, 0, None, None),
                ("shared.jpg", t - DAY_MS, 0, 0, None, None),
                ("model_only.jpg", t - 2 * DAY_MS, 0, 0, None, "Galaxy"),
            ],
            faces=["shared.jpg"],
        )
        [result] = run("screensaver_pick.py", 50, 30, db=self.db)
        names = sorted(p["path"] for p in result["photos"])
        self.assertEqual(names, ["/pics/model_only.jpg", "/pics/shared.jpg"])


if __name__ == "__main__":
    unittest.main()
