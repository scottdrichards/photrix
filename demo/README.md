# Demo library

A small, openly licensed photo and video library for showing photrix in public:
demos, screenshots and a hosted try-it instance. It is separate from
`server/exampleFolder`, which is the synthetic fixture the tests depend on and
must stay synthetic (see TESTING.md).

## What's in it

`sources.json` lists every file. `build_demo_library.py` turns that list into
`demo/library/`, and writes `CREDITS.md` and `credits.json` with each file's
source page, author, license and which metadata fields are synthetic.

- **Places:** Yellowstone, Grand Canyon, Acadia and night-sky shots from
  US National Park Service and Fish and Wildlife Service photographers (public
  domain) or under CC licenses, spread over 2011 to 2021.
- **People:** historic public-domain portraits of Mark Twain, Nikola Tesla and
  the Wright brothers, several per person and some together, so face
  clustering, People and the "Only" filter have something real to group.
- **Videos:** five clips of openly licensed footage, each a few seconds long: 4K HEVC MP4, 1080p VP9 WebM, H.264 MP4, H.264 MOV with Apple-style
  camera tags, and AV1 MP4.
- **Formats:** JPEG, HEIC, WebP, AVIF, PNG and TIFF, one orientation-6 JPEG,
  and GPS, camera, date, rating, keywords, descriptions and named people in the
  metadata.

Files are shrunk to 1600 px on the long edge and videos to a few seconds, so
the whole library stays under the 15 MB budget the script enforces. No Git LFS.

## People and privacy

Only people who died long ago appear, in photos whose copyright has expired.
Modern photos of identifiable people were left out on purpose: an open license
covers the photographer's copyright, not the subject's consent to appear in an
app demo, and stock-photo sites don't give model releases with free downloads.
The script skips any file Commons marks with a personality-rights notice unless
`sources.json` lists the people in it, and it never copies serial numbers,
owner names or maker notes into the output.

## Rebuilding

From the repo root, with Python 3.10+ and ffmpeg:

```
pip install pillow pillow-heif piexif
python3 demo/build_demo_library.py
```

`--only TEXT` rebuilds matching entries, `--cache DIR` keeps downloads between
runs, and `--budget-mb N` changes the size limit. The script fails if a file's
license isn't public domain, CC0, CC BY or CC BY-SA.

Point a server at it with `MEDIA_ROOT=../demo/library` (relative to `server/`).

## Known gaps

- photrix doesn't read metadata from WebP files yet, so the two WebP files use
  dated file names (`IMG_20160706_110500.webp`, `20150918_231000.webp`), which
  photrix falls back to.
- No RAW files: one is 10 to 25 MB on its own.
