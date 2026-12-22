#!/usr/bin/env python3
"""Builds demo/library from openly licensed files on Wikimedia Commons.

Each entry in sources.json names a Commons file. For each one this script:

1. Asks the Commons API for the file's license, author and source metadata,
   and skips the file unless its license is in ALLOWED_LICENSES. A file
   Commons marks with a personality-rights notice is skipped unless the entry
   lists the people in it (the curated historic portraits).
2. Downloads a scaled copy (never the full original), shrinks it to
   MAX_EDGE pixels and writes it in the format the output name asks for.
3. Writes clean metadata: camera, date and GPS from the source when it has
   them, otherwise the entry's synthetic fallback. Serial numbers, owner
   names, maker notes and editing software are never copied.
4. Records the source page, author, license and every synthetic field in
   demo/CREDITS.md and demo/credits.json.

Videos are cut to a few seconds from a Commons transcode and re-encoded.

Run from the repo root:  python3 demo/build_demo_library.py
Needs: Python 3.10+, ffmpeg, and `pip install pillow pillow-heif piexif`.
Options: --only SUBSTRING (rebuild matching entries), --cache DIR (reuse
downloads), --budget-mb N (fail when the library is larger).
"""

from __future__ import annotations

import argparse
import html
import io
import json
import re
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from datetime import datetime
from fractions import Fraction
from pathlib import Path

import piexif
import pillow_heif
from PIL import Image, ImageOps

pillow_heif.register_heif_opener()

HERE = Path(__file__).resolve().parent
LIBRARY = HERE / "library"
API = "https://commons.wikimedia.org/w/api.php"
USER_AGENT = "photrix-demo-builder/1.0 (https://github.com/scottdrichards/photrix)"

MAX_EDGE = 1600
DOWNLOAD_BOX = 2048
JPEG_QUALITY = 80

# Commons LicenseShortName values we accept. Public domain and CC0 need
# nothing; CC BY / BY-SA need the attribution CREDITS.md gives.
ALLOWED_LICENSES = re.compile(
    r"^(public domain|pd(-.*)?|cc0( 1\.0)?|cc[ -]by(-sa)?[ -]\d\.\d( [a-z-]+)?)$",
    re.IGNORECASE,
)

# EXIF fields copied from the source. Everything else (serials, owner,
# artist, maker notes, software, thumbnails) is dropped.
COPIED_EXIF = ("Make", "Model", "LensModel", "DateTimeOriginal", "ExposureTime", "FNumber",
               "ISOSpeedRatings", "FocalLength", "GPSLatitude", "GPSLongitude", "GPSAltitude")


@dataclass
class Credit:
    path: str
    title: str
    page: str
    author: str
    license: str
    license_url: str
    changes: list[str] = field(default_factory=list)
    synthetic: list[str] = field(default_factory=list)
    people: list[str] = field(default_factory=list)


# --------------------------------------------------------------------------
# Commons access

def http_get(url: str, cache: Path | None) -> bytes:
    if cache:
        key = cache / re.sub(r"[^A-Za-z0-9._-]", "_", url)[-180:]
        if key.exists():
            return key.read_bytes()
    for attempt in range(4):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=120) as resp:
                data = resp.read()
            break
        except Exception as error:  # retry transient errors and 429s
            if attempt == 3:
                raise
            print(f"  retrying after {error}", file=sys.stderr)
            time.sleep(5 * (attempt + 1))
    if cache:
        key.write_bytes(data)
    time.sleep(0.5)  # be polite to Wikimedia
    return data


def api(params: dict, cache: Path | None) -> dict:
    query = urllib.parse.urlencode({"format": "json", "formatversion": "2", **params})
    return json.loads(http_get(f"{API}?{query}", cache))


def plain(value: str | None) -> str:
    text = re.sub(r"<[^>]+>", "", value or "")
    return " ".join(html.unescape(text).split())


def file_info(title: str, video: bool, cache: Path | None) -> dict | None:
    if video:
        params = {"action": "query", "titles": title, "prop": "videoinfo",
                  "viprop": "url|size|mime|extmetadata|derivatives"}
    else:
        params = {"action": "query", "titles": title, "prop": "imageinfo",
                  "iiprop": "url|size|mime|extmetadata|commonmetadata",
                  "iiurlwidth": DOWNLOAD_BOX, "iiurlheight": DOWNLOAD_BOX}
    pages = api(params, cache)["query"]["pages"]
    page = pages[0]
    if page.get("missing"):
        return None
    info = page.get("videoinfo" if video else "imageinfo")
    return info[0] if info else None


def meta(info: dict, key: str) -> str:
    return plain(info.get("extmetadata", {}).get(key, {}).get("value"))


def common_metadata(info: dict) -> dict:
    return {item["name"]: item["value"] for item in info.get("commonmetadata", [])
            if isinstance(item, dict) and "name" in item}


# --------------------------------------------------------------------------
# Metadata helpers

def to_float(value) -> float | None:
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    try:
        return float(Fraction(str(value).strip().split()[0]))
    except (ValueError, ZeroDivisionError, IndexError):
        return None


def rational(value: float, denominator: int = 1000) -> tuple[int, int]:
    frac = Fraction(value).limit_denominator(denominator)
    return frac.numerator, frac.denominator


def dms(value: float) -> tuple:
    value = abs(value)
    degrees = int(value)
    minutes = int((value - degrees) * 60)
    seconds = (value - degrees - minutes / 60) * 3600
    return ((degrees, 1), (minutes, 1), rational(seconds, 100))


def source_gps(common: dict) -> tuple[float, float] | None:
    lat, lon = to_float(common.get("GPSLatitude")), to_float(common.get("GPSLongitude"))
    if lat is None or lon is None:
        return None
    if str(common.get("GPSLatitudeRef", "")).upper().startswith("S"):
        lat = -abs(lat)
    if str(common.get("GPSLongitudeRef", "")).upper().startswith("W"):
        lon = -abs(lon)
    return lat, lon


def resolve_fields(entry: dict, common: dict, credit: Credit) -> dict:
    """Pick each field from override, then the source, then fallback."""
    override, fallback = entry.get("override", {}), entry.get("fallback", {})
    source = {
        "date": common.get("DateTimeOriginal"),
        "gps": source_gps(common),
        "make": common.get("Make"),
        "model": common.get("Model"),
    }
    fields = {}
    for name in ("date", "gps", "make", "model"):
        if name in override:
            fields[name] = override[name]
            credit.synthetic.append(name)
        elif source[name]:
            fields[name] = source[name]
        elif name in fallback:
            fields[name] = fallback[name]
            credit.synthetic.append(name)
    for name in ("LensModel", "ExposureTime", "FNumber", "ISOSpeedRatings", "FocalLength"):
        if common.get(name) is not None:
            fields[name] = common[name]
    return fields


def parse_date(value: str) -> datetime | None:
    for fmt in ("%Y-%m-%dT%H:%M:%S", "%Y:%m:%d %H:%M:%S", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d"):
        try:
            return datetime.strptime(str(value).strip()[:19], fmt)
        except ValueError:
            continue
    return None


def build_exif(fields: dict, credit: Credit, orientation: int) -> bytes:
    zeroth, exif, gps = {}, {}, {}
    zeroth[piexif.ImageIFD.Orientation] = orientation
    if fields.get("make"):
        zeroth[piexif.ImageIFD.Make] = str(fields["make"])[:64]
    if fields.get("model"):
        zeroth[piexif.ImageIFD.Model] = str(fields["model"])[:64]
    zeroth[piexif.ImageIFD.Copyright] = f"{credit.author} ({credit.license})"[:200]
    date = parse_date(fields["date"]) if fields.get("date") else None
    if date:
        exif[piexif.ExifIFD.DateTimeOriginal] = date.strftime("%Y:%m:%d %H:%M:%S")
        exif[piexif.ExifIFD.DateTimeDigitized] = date.strftime("%Y:%m:%d %H:%M:%S")
    if fields.get("LensModel"):
        exif[piexif.ExifIFD.LensModel] = str(fields["LensModel"])[:64]
    for name, tag in (("ExposureTime", piexif.ExifIFD.ExposureTime),
                      ("FNumber", piexif.ExifIFD.FNumber),
                      ("FocalLength", piexif.ExifIFD.FocalLength)):
        number = to_float(fields.get(name))
        if number:
            exif[tag] = rational(number, 100000)
    iso = to_float(fields.get("ISOSpeedRatings"))
    if iso:
        exif[piexif.ExifIFD.ISOSpeedRatings] = int(iso)
    if fields.get("gps"):
        lat, lon = fields["gps"]
        gps[piexif.GPSIFD.GPSVersionID] = (2, 3, 0, 0)
        gps[piexif.GPSIFD.GPSLatitudeRef] = "N" if lat >= 0 else "S"
        gps[piexif.GPSIFD.GPSLatitude] = dms(lat)
        gps[piexif.GPSIFD.GPSLongitudeRef] = "E" if lon >= 0 else "W"
        gps[piexif.GPSIFD.GPSLongitude] = dms(lon)
    return piexif.dump({"0th": zeroth, "Exif": exif, "GPS": gps, "1st": {}, "thumbnail": None})


def build_xmp(entry: dict, credit: Credit, description: str, date: datetime | None) -> bytes:
    def esc(text: str) -> str:
        return html.escape(text, quote=True)

    tags = "".join(f"<rdf:li>{esc(t)}</rdf:li>" for t in entry.get("tags", []))
    people = "".join(f"<rdf:li>{esc(p)}</rdf:li>" for p in entry.get("people", []))
    parts = [
        # TIFF has no EXIF date here, so the XMP date carries it.
        f'<photoshop:DateCreated>{date.strftime("%Y-%m-%dT%H:%M:%S")}</photoshop:DateCreated>' if date else "",
        f'<xmp:Rating>{int(entry["rating"])}</xmp:Rating>' if entry.get("rating") else "",
        f'<dc:subject><rdf:Bag>{tags}</rdf:Bag></dc:subject>' if tags else "",
        f'<Iptc4xmpExt:PersonInImage><rdf:Bag>{people}</rdf:Bag></Iptc4xmpExt:PersonInImage>' if people else "",
        f'<dc:description><rdf:Alt><rdf:li xml:lang="x-default">{esc(description)}</rdf:li></rdf:Alt></dc:description>' if description else "",
        f'<dc:rights><rdf:Alt><rdf:li xml:lang="x-default">{esc(credit.author)} ({esc(credit.license)})</rdf:li></rdf:Alt></dc:rights>',
        f'<xmpRights:WebStatement>{esc(credit.page)}</xmpRights:WebStatement>',
    ]
    return (
        '<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>'
        '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
        '<rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" '
        'xmlns:dc="http://purl.org/dc/elements/1.1/" '
        'xmlns:xmpRights="http://ns.adobe.com/xap/1.0/rights/" '
        'xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" '
        'xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/">'
        + "".join(parts)
        + '</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>'
    ).encode("utf-8")


# --------------------------------------------------------------------------
# Writers

def shrink(image: Image.Image) -> Image.Image:
    image = ImageOps.exif_transpose(image)
    if image.mode not in ("RGB", "L"):
        image = image.convert("RGB")
    image.thumbnail((MAX_EDGE, MAX_EDGE), Image.LANCZOS)
    return image


def save_image(image: Image.Image, out: Path, exif: bytes, xmp: bytes) -> None:
    out.parent.mkdir(parents=True, exist_ok=True)
    ext = out.suffix.lower()
    if ext in (".jpg", ".jpeg"):
        image.save(out, "JPEG", quality=JPEG_QUALITY, optimize=True, progressive=True,
                   exif=exif, xmp=xmp)
    elif ext == ".webp":
        image.save(out, "WEBP", quality=78, method=6, exif=exif, xmp=xmp)
    elif ext == ".avif":
        image.save(out, "AVIF", quality=60, exif=exif, xmp=xmp)
    elif ext in (".heic", ".heif"):
        pillow_heif.from_pillow(image).save(out, quality=60, exif=exif, xmp=xmp)
    elif ext == ".png":
        # A PNG is a screenshot-style lossless file: keep it smaller.
        image = image.copy()
        image.thumbnail((1200, 1200), Image.LANCZOS)
        image = image.quantize(colors=256, method=Image.Quantize.MEDIANCUT).convert("RGB") \
            if image.mode == "RGB" else image
        image.save(out, "PNG", optimize=True, exif=exif)
    elif ext in (".tif", ".tiff"):
        # libtiff can't write EXIF sub-IFDs from Pillow, so a TIFF carries its
        # date, camera and rights as plain IFD0 tags plus the XMP packet.
        ifd0 = piexif.load(exif)["0th"]
        date = piexif.load(exif)["Exif"].get(piexif.ExifIFD.DateTimeOriginal)
        info = {tag: value.decode() if isinstance(value, bytes) else value
                for tag, value in ifd0.items()
                if tag in (piexif.ImageIFD.Make, piexif.ImageIFD.Model, piexif.ImageIFD.Copyright)}
        if date:
            info[piexif.ImageIFD.DateTime] = date.decode() if isinstance(date, bytes) else date
        info[piexif.ImageIFD.XMLPacket] = xmp
        image.save(out, "TIFF", compression="jpeg", quality=75, tiffinfo=info)
    else:
        raise ValueError(f"unsupported output type {ext}")


def rotate_for_orientation(image: Image.Image, orientation: int) -> Image.Image:
    """Store pixels so a viewer must apply `orientation` to show them upright."""
    if orientation == 6:  # viewer rotates 90 degrees clockwise
        return image.transpose(Image.Transpose.ROTATE_90)
    if orientation == 8:
        return image.transpose(Image.Transpose.ROTATE_270)
    if orientation == 3:
        return image.transpose(Image.Transpose.ROTATE_180)
    return image


# --------------------------------------------------------------------------
# Builders

def check_license(entry: dict, info: dict, credit: Credit) -> str | None:
    """Returns a reason to skip the file, or None when it may be used."""
    license_name = meta(info, "LicenseShortName")
    credit.license = license_name
    credit.license_url = meta(info, "LicenseUrl")
    credit.author = meta(info, "Artist") or meta(info, "Credit") or "Unknown"
    if not ALLOWED_LICENSES.match(license_name.strip()):
        return f"license '{license_name}' is not on the allow-list"
    restrictions = meta(info, "Restrictions").lower()
    if "personality" in restrictions and not entry.get("people"):
        return "Commons marks it with a personality-rights notice"
    if "trademark" in restrictions:
        return "Commons marks it as showing a trademark"
    return None


def build_image(entry: dict, cache: Path | None) -> tuple[Credit | None, str | None]:
    title = entry["title"]
    credit = Credit(path=entry["out"], title=title, page="", author="", license="",
                    license_url="", people=entry.get("people", []))
    info = file_info(title, video=False, cache=cache)
    if info is None:
        return None, "not found on Commons"
    credit.page = info.get("descriptionurl", "")
    reason = check_license(entry, info, credit)
    if reason:
        return None, reason

    url = info.get("thumburl") or info["url"]
    image = shrink(Image.open(io.BytesIO(http_get(url, cache))))
    fields = resolve_fields(entry, common_metadata(info), credit)
    orientation = int(entry.get("orientation", 1))
    image = rotate_for_orientation(image, orientation)
    description = meta(info, "ImageDescription")[:300]
    out = LIBRARY / entry["out"]
    date = parse_date(fields["date"]) if fields.get("date") else None
    save_image(image, out, build_exif(fields, credit, orientation),
               build_xmp(entry, credit, description, date))
    credit.changes.append(f"resized to fit {MAX_EDGE}px and saved as {out.suffix.lstrip('.').upper()}")
    if orientation != 1:
        credit.changes.append(f"pixels stored rotated with EXIF orientation {orientation}")
    credit.changes.append("metadata rewritten (tags, rating, people and description added)")
    return credit, None


VIDEO_CODECS = {
    "h264": ["-c:v", "libx264", "-preset", "slow", "-crf", "28", "-pix_fmt", "yuv420p"],
    "hevc": ["-c:v", "libx265", "-preset", "slow", "-crf", "32", "-pix_fmt", "yuv420p", "-tag:v", "hvc1", "-x265-params", "log-level=error"],
    "vp9": ["-c:v", "libvpx-vp9", "-crf", "40", "-b:v", "0", "-row-mt", "1"],
    "av1": ["-c:v", "libsvtav1", "-crf", "42", "-preset", "6", "-pix_fmt", "yuv420p", "-svtav1-params", "enable-overlays=0"],
}


def pick_derivative(info: dict, height: int) -> str:
    options = []
    for item in info.get("derivatives", []):
        h = int(item.get("height") or 0)
        if h and str(item.get("type", "")).startswith("video/") and h >= height:
            options.append((h, item["src"]))
    if options:
        return min(options)[1]
    return info["url"]


def iso6709(lat: float, lon: float) -> str:
    return f"{lat:+08.4f}{lon:+09.4f}/"


def build_video(entry: dict, cache: Path | None, work: Path) -> tuple[Credit | None, str | None]:
    title = entry["title"]
    credit = Credit(path=entry["out"], title=title, page="", author="", license="", license_url="")
    info = file_info(title, video=True, cache=cache)
    if info is None:
        return None, "not found on Commons"
    credit.page = info.get("descriptionurl", "")
    reason = check_license(entry, info, credit)
    if reason:
        return None, reason

    source = work / re.sub(r"[^A-Za-z0-9._-]", "_", title)
    if not source.exists():
        source.write_bytes(http_get(pick_derivative(info, entry["height"]), cache))
    fields = resolve_fields(entry, {}, credit)
    out = LIBRARY / entry["out"]
    out.parent.mkdir(parents=True, exist_ok=True)
    tags = []
    if fields.get("date"):
        date = parse_date(fields["date"])
        tags += ["-metadata", f"creation_time={date.strftime('%Y-%m-%dT%H:%M:%S')}Z"]
    if fields.get("gps"):
        location = iso6709(*fields["gps"])
        tags += ["-metadata", f"location={location}",
                 "-metadata", f"com.apple.quicktime.location.ISO6709={location}"]
    if fields.get("make"):
        tags += ["-metadata", f"com.apple.quicktime.make={fields['make']}"]
    if fields.get("model"):
        tags += ["-metadata", f"com.apple.quicktime.model={fields['model']}"]
    tags += ["-metadata", f"copyright={credit.author} ({credit.license})"]
    container = ["-movflags", "+faststart+use_metadata_tags"] if out.suffix in (".mp4", ".mov") else []
    # "keep_top" crops to the top fraction of the frame, to leave out
    # bystanders at the bottom of a shot.
    video_filter = f"scale=-2:{entry['height']}"
    if entry.get("keep_top"):
        video_filter += f",crop=iw:trunc(ih*{float(entry['keep_top'])}/2)*2:0:0"
    cmd = ["ffmpeg", "-y", "-loglevel", "error", "-ss", str(entry["start"]), "-i", str(source),
           "-t", str(entry["duration"]), "-an", "-map_metadata", "-1",
           "-vf", video_filter, *VIDEO_CODECS[entry["codec"]], *tags,
           *container, str(out)]
    subprocess.run(cmd, check=True)
    credit.changes.append(f"cut to {entry['duration']}s from {entry['start']}s, "
                          f"{entry['height']}p {entry['codec'].upper()}, audio removed"
                          + (f", cropped to the top {round(float(entry['keep_top']) * 100)}%"
                             if entry.get("keep_top") else ""))
    return credit, None


# --------------------------------------------------------------------------

def write_credits(credits: list[Credit]) -> None:
    credits.sort(key=lambda c: c.path)
    (HERE / "credits.json").write_text(json.dumps([c.__dict__ for c in credits], indent=2) + "\n")
    lines = [
        "# Demo library credits",
        "",
        "Every file in `demo/library` comes from Wikimedia Commons under the license shown.",
        "Files were shrunk and re-encoded, and their metadata was rewritten.",
        "Fields listed as synthetic (date, gps, make, model) were made up for the demo",
        "and are not facts about the original photo or video.",
        "",
        "Generated by `demo/build_demo_library.py`; do not edit by hand.",
        "",
    ]
    for c in credits:
        lines.append(f"## {c.path}")
        lines.append("")
        lines.append(f"- Source: [{c.title}]({c.page})")
        lines.append(f"- Author: {c.author}")
        license_text = f"[{c.license}]({c.license_url})" if c.license_url else c.license
        lines.append(f"- License: {license_text}")
        if c.people:
            lines.append(f"- People: {', '.join(c.people)}")
        lines.append(f"- Changes: {'; '.join(c.changes)}")
        if c.synthetic:
            lines.append(f"- Synthetic metadata: {', '.join(c.synthetic)}")
        lines.append("")
    (HERE / "CREDITS.md").write_text("\n".join(lines))


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--only", help="rebuild only entries whose title or output contains this")
    parser.add_argument("--cache", type=Path, help="directory to keep downloads in between runs")
    parser.add_argument("--budget-mb", type=float, default=15.0)
    args = parser.parse_args()
    if args.cache:
        args.cache.mkdir(parents=True, exist_ok=True)
    work = args.cache or Path("/tmp/photrix-demo-work")
    work.mkdir(parents=True, exist_ok=True)

    sources = json.loads((HERE / "sources.json").read_text())
    old = {c["path"]: Credit(**c) for c in json.loads((HERE / "credits.json").read_text())} \
        if (HERE / "credits.json").exists() and args.only else {}
    credits: dict[str, Credit] = dict(old)
    skipped = []

    jobs = [(e, False) for e in sources["images"] + sources["people"]] + [(e, True) for e in sources["videos"]]
    for entry, is_video in jobs:
        if args.only and args.only not in entry["title"] and args.only not in entry["out"]:
            continue
        print(f"- {entry['out']}")
        try:
            credit, reason = (build_video(entry, args.cache, work) if is_video
                              else build_image(entry, args.cache))
        except Exception as error:  # report and keep going
            credit, reason = None, f"failed: {error}"
        if credit:
            credits[credit.path] = credit
        else:
            skipped.append((entry["title"], reason))
            credits.pop(entry["out"], None)
            print(f"  skipped: {reason}")

    write_credits(list(credits.values()))
    total = sum(p.stat().st_size for p in LIBRARY.rglob("*") if p.is_file())
    print(f"\n{len(credits)} files, {total / 1e6:.1f} MB in {LIBRARY.relative_to(HERE.parent)}")
    for title, reason in skipped:
        print(f"skipped {title}: {reason}")
    if total > args.budget_mb * 1e6:
        print(f"over the {args.budget_mb} MB budget", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
