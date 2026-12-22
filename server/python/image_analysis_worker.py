#!/usr/bin/env python3
"""
Combined image-analysis worker: face detection (InsightFace) + CLIP embedding.

The whole point of this worker is to decode each image **once** and then run
whichever models are requested, so the background pipeline no longer loads and
decodes every photo twice (once for faces, once for the semantic embedding).

Communicates via stdin/stdout JSON lines, same protocol as the other workers.

Request formats:
  # Run faces, embedding, or both on a single decode. Omitted flags default off.
  {"id": 1, "operation": "analyzeImage", "imagePath": "/p.jpg", "faces": true, "embed": true}
  # Text embedding for search queries (no image decode).
  {"id": 2, "operation": "embedText", "text": "eating a burrito at night"}
  # Attributes for faces that were already detected and stored (backfill path):
  # scores the supplied boxes without re-detecting, so cluster assignments and
  # face identities are left completely untouched.
  {"id": 3, "operation": "faceAttributes", "imagePath": "/p.jpg",
   "faces": [{"id": 42, "box": {"x": 0.1, "y": 0.2, "width": 0.1, "height": 0.1}}]}

Response formats:
  {"id": 1, "faces": [ {box, confidence, embedding, attributes}, ... ], "embedding": [..512..]}
  {"id": 1, "faces": [...], "embeddingError": "..."}   # per-part failure
  {"id": 1, "error": "Image not found: ..."}           # decode/whole-request failure
  {"id": 2, "embedding": [..512..]}
  {"id": 3, "attributes": [ {"id": 42, "smile": 0.9, "eyesOpen": 1.0, ...}, ... ]}

Per-face `attributes` carry `smile` / `eyesOpen` / `focus` / `exposure` in 0..1.
Any attribute that cannot be judged for a face is simply absent, which the Node
side stores as NULL ("unknown") rather than as a low score.

Models are loaded lazily on first use so a library with only faces enabled never
pays to load CLIP (and vice versa). Face models run on the configured provider
(argv[1]) with a per-call CPU fallback when the GPU is full — see face_runtime.py. Requests are processed sequentially: running
both heavy models per image is already CPU-bound, and serial processing keeps the
worker from pegging a shared box — the Node side controls how many files are in
flight.
"""
import contextlib
import json
import os
import queue
import shutil
import sys
import threading
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps
from pillow_heif import register_heif_opener

from face_attributes import compute_face_attributes
from accel import CUDA_PROVIDER, empty_cache, is_gpu_device
from face_runtime import CPU_PROVIDER, FaceRuntime, is_gpu_resource_error
from worker_memory import trim_heap

# Local files can be legitimately large (panoramas, high-res cameras); both
# models downscale internally so the decompression-bomb guard adds no safety.
Image.MAX_IMAGE_PIXELS = None

# Cap the long edge of the decoded image. Both models shrink their input far
# below this (InsightFace det_size 640, CLIP 224), so this loses no accuracy —
# it just bounds peak RAM. Without it a single high-megapixel panorama decodes to
# a full-resolution RGB buffer (plus a full BGR copy for face detection), which
# can spike hundreds of MB per image past the task's fixed memory reservation and
# OOM the box. 2048px keeps ~3x headroom over the largest model input.
MAX_DECODE_EDGE = int(os.environ.get("PHOTRIX_IMAGE_MAX_DECODE_EDGE") or 2048)

# Camera raws Pillow can't open (or, for CR2, opens only as its embedded
# preview). Same list as server/src/imageProcessing/process_image.py, which
# decodes them with rawpy for thumbnails; decoding them the same way here keeps
# face boxes in the same frame as the images they are drawn on.
RAW_EXTENSIONS = {'.cr3', '.cr2', '.nef', '.arw', '.orf', '.raf', '.srw', '.rw2', '.dng', '.raw'}

# Suppress pthread_setaffinity_np / onnx warnings logged by ORT's thread pool in
# container/VM environments where CPU affinity doesn't cover all logical cores.
import onnxruntime as ort
ort.set_default_logger_severity(4)

register_heif_opener()

FACE_PROVIDER = (sys.argv[1] if len(sys.argv) > 1 else CPU_PROVIDER).strip()

# Only the modules something reads: detection + recognition for faces and
# clustering, the two landmark models for face_attributes. genderage is unused,
# and skipping it saves a model load and its GPU memory.
FACE_MODULES = ["detection", "recognition", "landmark_2d_106", "landmark_3d_68"]

# HEURISTIC rather than the default EXHAUSTIVE conv-algorithm search: exhaustive
# benchmarks every algorithm with large scratch buffers on first run, which a
# small, shared GPU can't spare. kSameAsRequested stops the CUDA arena from
# doubling past what the models actually use.
CUDA_PROVIDER_OPTIONS = {
    "cudnn_conv_algo_search": "HEURISTIC",
    "arena_extend_strategy": "kSameAsRequested",
}
CLIP_DEVICE = (sys.argv[2] if len(sys.argv) > 2 else "cpu").strip().lower()

# Lock held during any CLIP forward pass so the text-embedding thread and the
# image-analysis main thread don't run the model concurrently.
_clip_lock = threading.Lock()
# stdout is written from both threads; serialise to avoid interleaved JSON.
_send_lock = threading.Lock()
# embedText requests are enqueued here and processed by a dedicated thread so
# they are never blocked by a long-running analyzeImage on the main thread.
_text_queue: queue.SimpleQueue[tuple[int, str] | None] = queue.SimpleQueue()
# analyzeImage payloads are enqueued here and processed by the main thread.
_image_queue: queue.SimpleQueue[dict | None] = queue.SimpleQueue()

# Foreground (search) embedText requests must preempt the background image
# backlog. The Node side caps how many analyzeImage requests it dispatches, but
# several can still be sitting in _image_queue, and the main thread would drain
# them one CLIP pass at a time before the text thread ever wins _clip_lock — so a
# search query waits behind the whole queued backlog and times out under load.
# _text_pending counts queued/in-flight embedText requests; the image loop waits
# on this condition before starting each (CPU-heavy) image pass, so a search is
# delayed by at most the single image pass already running, never the backlog.
_text_pending = 0
_text_cond = threading.Condition()


def send(payload: dict) -> None:
    with _send_lock:
        sys.stdout.write(json.dumps(payload, separators=(",", ":")) + "\n")
        sys.stdout.flush()


# --------------------------------------------------------------------------- #
# Lazy model loading
# --------------------------------------------------------------------------- #

_clip = None  # (model, preprocess, tokenizer, torch, device)


def _release_gpu_cache() -> None:
    """Return cached-but-unused GPU blocks to the driver. No-op on CPU or before
    the CLIP model (which carries the torch handle) has loaded."""
    if _clip is None:
        return
    empty_cache(_clip[3], _clip[4])


def _purge_insightface_cache(model_name: str) -> None:
    model_root = Path.home() / ".insightface" / "models"
    for path in [model_root / f"{model_name}.zip", model_root / model_name]:
        if path.exists():
            print(f"Removing corrupted model cache: {path}", file=sys.stderr)
            if path.is_dir():
                shutil.rmtree(path)
            else:
                path.unlink()


_cuda_dlls_preloaded = False


def _preload_cuda_dlls() -> None:
    """Load the CUDA/cuDNN libraries that pip installed (alongside torch) so the
    GPU build of onnxruntime finds them without a system CUDA install. Without
    this, the CUDA provider can't load and every session quietly lands on CPU
    unless torch happened to load those libraries first."""
    global _cuda_dlls_preloaded
    if _cuda_dlls_preloaded:
        return
    _cuda_dlls_preloaded = True
    preload = getattr(ort, "preload_dlls", None)
    if preload is None:
        return
    try:
        with contextlib.redirect_stdout(sys.stderr):
            preload(cuda=True, cudnn=True, msvc=False)
    except Exception as exc:  # noqa: BLE001 - a failed preload just means CPU
        print(f"onnxruntime CUDA library preload failed: {exc}", file=sys.stderr)


def _create_face_app(provider: str, allow_redownload: bool = True):
    from insightface.app import FaceAnalysis

    on_cpu = provider == CPU_PROVIDER
    if on_cpu:
        providers, provider_options = [CPU_PROVIDER], [{}]
    else:
        # CLIP outranks the face models for GPU memory (search depends on it;
        # faces can run on CPU), so make sure it has claimed its share first.
        # A CLIP load failure must not stop the faces from loading.
        if is_gpu_device(CLIP_DEVICE):
            try:
                _get_clip()
            except Exception as exc:  # noqa: BLE001 - CLIP retries on its own use
                print(f"CLIP load before face models failed: {exc}", file=sys.stderr)
        if provider == CUDA_PROVIDER:
            _preload_cuda_dlls()
        options = CUDA_PROVIDER_OPTIONS if provider == CUDA_PROVIDER else {}
        providers, provider_options = [provider, CPU_PROVIDER], [options, {}]

    devnull = open(os.devnull, "w")
    old_stderr = sys.stderr
    try:
        sys.stderr = devnull
        with contextlib.redirect_stdout(sys.stderr):
            try:
                app = FaceAnalysis(
                    name="buffalo_l",
                    allowed_modules=FACE_MODULES,
                    providers=providers,
                    provider_options=provider_options,
                )
                app.prepare(ctx_id=-1 if on_cpu else 0)
            except Exception as exc:
                if allow_redownload and "INVALID_PROTOBUF" in str(exc):
                    _purge_insightface_cache("buffalo_l")
                    return _create_face_app(provider, allow_redownload=False)
                raise
    finally:
        sys.stderr = old_stderr
        devnull.close()

    if not on_cpu:
        # ORT drops to CPU on its own when the GPU provider can't load at all
        # (missing libraries), which would look fine and run 10x slower. Say so.
        active = app.det_model.session.get_providers()[0]
        if active == provider:
            print(f"face models loaded on {provider}", file=sys.stderr)
        else:
            print(
                f"face models asked for {provider} but are running on {active}",
                file=sys.stderr,
            )
    return app


# GPU-first with a per-call CPU fallback; models load on first use.
_faces = FaceRuntime(FACE_PROVIDER, _create_face_app)


def _create_clip():
    import open_clip
    import torch

    # Whatever the startup probe verified: cuda, xpu, mps or cpu.
    device = CLIP_DEVICE or "cpu"

    devnull = open(os.devnull, "w")
    old_stderr = sys.stderr
    try:
        sys.stderr = devnull
        model, _, preprocess = open_clip.create_model_and_transforms(
            "ViT-B-32", pretrained="openai", device=device
        )
        tokenizer = open_clip.get_tokenizer("ViT-B-32")
        model.eval()
    finally:
        sys.stderr = old_stderr
        devnull.close()
    return model, preprocess, tokenizer, torch, device


# Serialises the first CLIP load: the text thread and the image loop can both
# ask for it at once, and two copies on a small card is an OOM, not a waste.
_clip_load_lock = threading.Lock()


def _clip_first(step):
    """Run a CLIP step with priority over the face models for GPU memory.

    Search depends on CLIP; the face models have a CPU fallback. So when a CLIP
    load or forward pass runs out of GPU memory while the face models hold part
    of the card, the face models give it up (and stay on CPU for their cooldown)
    and the step is retried once.
    """
    try:
        return step()
    except Exception as exc:  # noqa: BLE001 - re-raised unless the retry applies
        if not is_gpu_device(CLIP_DEVICE) or not is_gpu_resource_error(exc):
            raise
        if not _faces.gpu_loaded:
            raise
        _faces.yield_gpu(f"CLIP needs the GPU: {exc}")
        torch = sys.modules.get("torch")
        if torch is not None:
            empty_cache(torch, CLIP_DEVICE)
        return step()


def _get_clip():
    global _clip
    if _clip is None:
        with _clip_load_lock:
            if _clip is None:
                _clip = _clip_first(_create_clip)
    return _clip


# --------------------------------------------------------------------------- #
# Per-decode model runs
# --------------------------------------------------------------------------- #


def _load_oriented_rgb(image_path: str) -> Image.Image:
    """Decode the image once, applying EXIF orientation. Shared by both models.

    The decode is capped at MAX_DECODE_EDGE on the long edge to bound peak RAM.
    For JPEGs, draft() asks the decoder to produce a reduced-scale image directly,
    so an oversized photo never materialises at full resolution; thumbnail() then
    enforces the cap for formats draft() can't shrink (HEIC, PNG, ...).
    """
    path = Path(image_path)
    if not path.exists():
        raise FileNotFoundError(f"Image not found: {image_path}")
    if path.suffix.lower() in RAW_EXTENSIONS:
        import rawpy

        with rawpy.imread(str(path)) as raw:
            # half_size skips demosaicing and yields a quarter of the pixels,
            # still well above MAX_DECODE_EDGE for any current camera.
            # postprocess applies the camera's orientation itself.
            rgb = Image.fromarray(
                raw.postprocess(use_camera_wb=True, output_bps=8, half_size=True)
            )
    else:
        with Image.open(path) as image:
            # Must run before the pixels are loaded (exif_transpose loads them).
            image.draft("RGB", (MAX_DECODE_EDGE, MAX_DECODE_EDGE))
            rgb = ImageOps.exif_transpose(image).convert("RGB")
    if max(rgb.size) > MAX_DECODE_EDGE:
        rgb.thumbnail((MAX_DECODE_EDGE, MAX_DECODE_EDGE), Image.Resampling.LANCZOS)
    return rgb


def _normalize_box(bbox, width: int, height: int) -> dict:
    x1, y1, x2, y2 = [float(v) for v in bbox]
    return {
        "x": x1 / width,
        "y": y1 / height,
        "width": max(0.0, (x2 - x1) / width),
        "height": max(0.0, (y2 - y1) / height),
    }


def _detect_faces(rgb: Image.Image) -> list[dict]:
    width, height = rgb.size
    rgb_array = np.asarray(rgb)
    # InsightFace expects a BGR numpy array.
    bgr = rgb_array[:, :, ::-1].copy()

    def detect(app):
        with contextlib.redirect_stdout(sys.stderr):
            return app.get(bgr)

    faces = _faces.run(detect)

    result: list[dict] = []
    for face in faces:
        embedding = face.normed_embedding
        if embedding is None:
            continue
        result.append(
            {
                "box": _normalize_box(face.bbox, width, height),
                "confidence": float(face.det_score),
                "embedding": [float(v) for v in embedding.tolist()],
                # Free: `app.get` already ran the landmark models on this face,
                # and the crop statistics run on the image we just decoded.
                # Never let an attribute failure lose a detection.
                "attributes": _safe_face_attributes(rgb_array, face),
            }
        )
    return result


def _safe_face_attributes(rgb_array: np.ndarray, face) -> dict:
    try:
        return compute_face_attributes(rgb_array, face)
    except Exception as exc:  # noqa: BLE001 - attributes are strictly optional
        print(f"face attribute derivation failed: {exc}", file=sys.stderr)
        return {}


def _face_attributes_for_boxes(rgb: Image.Image, requested: list) -> list[dict]:
    """Score already-detected faces without re-running detection.

    The backfill path. Re-detecting would replace the stored face rows and throw
    away their cluster assignments, so instead we hand the stored box straight to
    the landmark models — they only read `face.bbox`. Recognition and gender/age
    are skipped: recognition needs the 5-point keypoints we deliberately don't
    have here, and neither feeds an attribute.
    """
    from insightface.app.common import Face

    width, height = rgb.size
    rgb_array = np.asarray(rgb)
    bgr = rgb_array[:, :, ::-1].copy()

    def score(app) -> list[dict]:
        landmark_models = [
            model for name, model in app.models.items() if name.startswith("landmark_")
        ]
        results: list[dict] = []
        for item in requested:
            face_id = item.get("id")
            box = item.get("box") or {}
            try:
                x1 = float(box["x"]) * width
                y1 = float(box["y"]) * height
                x2 = x1 + float(box["width"]) * width
                y2 = y1 + float(box["height"]) * height
            except (KeyError, TypeError, ValueError):
                results.append({"id": face_id})
                continue

            face = Face(bbox=np.array([x1, y1, x2, y2], dtype=np.float32), det_score=1.0)
            try:
                with contextlib.redirect_stdout(sys.stderr):
                    for model in landmark_models:
                        model.get(bgr, face)
            except Exception as exc:  # noqa: BLE001 - fall through to crop-only stats
                # A GPU failure must reach the runtime so the whole request is
                # redone on CPU, not quietly downgraded to crop-only stats.
                if is_gpu_resource_error(exc):
                    raise
                print(f"landmark pass failed: {exc}", file=sys.stderr)
            results.append({"id": face_id, **_safe_face_attributes(rgb_array, face)})
        return results

    return _faces.run(score)


def _embed_image(rgb: Image.Image) -> list[float]:
    model, preprocess, _tokenizer, torch, device = _get_clip()

    def step() -> list[float]:
        tensor = preprocess(rgb).unsqueeze(0).to(device)
        with _clip_lock, torch.no_grad():
            features = model.encode_image(tensor)
            features = features / features.norm(dim=-1, keepdim=True)
        return features[0].cpu().float().tolist()

    return _clip_first(step)


def _embed_text(text: str) -> list[float]:
    model, _preprocess, tokenizer, torch, device = _get_clip()

    def step() -> list[float]:
        tokens = tokenizer([text]).to(device)
        with _clip_lock, torch.no_grad():
            features = model.encode_text(tokens)
            features = features / features.norm(dim=-1, keepdim=True)
        return features[0].cpu().float().tolist()

    return _clip_first(step)


def _run_text_worker() -> None:
    """Drain _text_queue, processing embedText requests as they arrive."""
    global _text_pending
    while True:
        item = _text_queue.get()
        if item is None:
            return
        req_id, text = item
        try:
            send({"id": req_id, "embedding": _embed_text(text)})
        except Exception as exc:  # noqa: BLE001
            send({"id": req_id, "error": str(exc)})
        finally:
            # Release the image loop once the foreground backlog clears.
            with _text_cond:
                _text_pending -= 1
                if _text_pending == 0:
                    _text_cond.notify_all()


# --------------------------------------------------------------------------- #
# Request handling
# --------------------------------------------------------------------------- #


def _handle_face_attributes(payload: dict) -> dict:
    req_id = payload.get("id")
    image_path = payload.get("imagePath")
    requested = payload.get("faces")

    if not isinstance(image_path, str) or not image_path:
        return {"id": req_id, "error": "imagePath must be a non-empty string"}
    if not isinstance(requested, list) or not requested:
        return {"id": req_id, "error": "faces must be a non-empty list of boxes"}

    try:
        rgb = _load_oriented_rgb(image_path)
    except Exception as exc:  # noqa: BLE001 - decode failures are permanent
        return {"id": req_id, "error": str(exc), "permanent": True}

    try:
        return {"id": req_id, "attributes": _face_attributes_for_boxes(rgb, requested)}
    except Exception as exc:  # noqa: BLE001 - report, keep the worker alive
        return {"id": req_id, "error": str(exc)}


def _handle_analyze_image(payload: dict) -> dict:
    if payload.get("operation") == "faceAttributes":
        return _handle_face_attributes(payload)

    req_id = payload.get("id")
    image_path = payload.get("imagePath")
    want_faces = bool(payload.get("faces"))
    want_embed = bool(payload.get("embed"))

    if not isinstance(image_path, str) or not image_path:
        return {"id": req_id, "error": "imagePath must be a non-empty string"}
    if not want_faces and not want_embed:
        return {"id": req_id, "error": "Nothing requested: set faces and/or embed"}

    # A decode failure fails the whole request; both parts share the one decode.
    # It must NOT propagate: this runs on the main thread, and an uncaught
    # exception here kills the worker process — taking down the search
    # text-embedding thread that shares it. Corrupt/truncated images are common
    # in a large library (e.g. PIL "image file is truncated"), so report the
    # decode failure as a per-request error and keep serving.
    #
    # Decode failures are permanent (a truncated file won't fix itself), so
    # "permanent": True tells the Node side to skip this file on future runs.
    try:
        rgb = _load_oriented_rgb(image_path)
    except Exception as exc:  # noqa: BLE001 - report and keep the worker alive
        return {"id": req_id, "error": str(exc), "permanent": True}

    response: dict = {"id": req_id}
    if want_faces:
        try:
            response["faces"] = _detect_faces(rgb)
            # Lets the server show "faces on CPU" while the GPU is full.
            if _faces.on_cpu_fallback:
                response["facesOnCpuFallback"] = True
        except Exception as exc:  # noqa: BLE001 - report per-part, keep worker alive
            response["facesError"] = str(exc)
    if want_embed:
        try:
            response["embedding"] = _embed_image(rgb)
        except Exception as exc:  # noqa: BLE001
            response["embeddingError"] = str(exc)
    return response


def _run_stdin_reader() -> None:
    """Read stdin and dispatch each request to the appropriate queue immediately.

    Running in a dedicated thread means an in-progress analyzeImage on the main
    thread never delays an incoming embedText request from reaching the text
    thread.
    """
    global _text_pending
    for line in sys.stdin:
        raw = line.strip()
        if not raw:
            continue

        req_id = None
        try:
            payload = json.loads(raw)
            req_id = payload.get("id")
            if not isinstance(req_id, int):
                raise ValueError("Request id must be an integer")

            operation = payload.get("operation", "analyzeImage")
            if operation in ("analyzeImage", "faceAttributes"):
                # Both decode an image and run models, so they share the single
                # background lane (and its yield-to-search discipline).
                _image_queue.put(payload)
            elif operation == "embedText":
                text = payload.get("text")
                if not isinstance(text, str) or not text:
                    raise ValueError("text must be a non-empty string")
                # Mark a foreground request pending *before* enqueuing so the
                # image loop sees it and stops starting new background passes.
                with _text_cond:
                    _text_pending += 1
                _text_queue.put((req_id, text))
            else:
                raise ValueError(f"Unknown operation: {operation!r}")
        except Exception as error:  # noqa: BLE001 - worker returns controlled errors
            send({"id": req_id, "error": str(error)})

    # stdin closed — signal both worker threads to exit.
    _text_queue.put(None)
    _image_queue.put(None)


def main() -> int:
    stdin_thread = threading.Thread(target=_run_stdin_reader, daemon=True)
    text_thread = threading.Thread(target=_run_text_worker, daemon=True)
    stdin_thread.start()
    text_thread.start()

    # Release the one-off weight-loading buffers glibc is still holding.
    trim_heap()

    send({"type": "ready"})

    # Main thread processes image analysis requests from the queue.
    while True:
        item = _image_queue.get()
        if item is None:
            break
        # Let any pending foreground search embedding go first. The text thread
        # and this loop share _clip_lock and the box's CPU; without yielding here
        # a queued backlog of image passes would each take the lock ahead of a
        # waiting search and push it past the Node-side timeout. Waiting here
        # bounds a search's delay to the single image pass already in flight.
        with _text_cond:
            while _text_pending > 0:
                _text_cond.wait()
        # Last line of defence: no single image may ever crash the worker, because
        # that also kills the shared search text-embedding thread and forces a
        # cold model reload. _handle_analyze_image already converts expected
        # failures to error responses; this guards anything unforeseen.
        try:
            send(_handle_analyze_image(item))
        except Exception as exc:  # noqa: BLE001 - keep the worker alive no matter what
            req_id = item.get("id") if isinstance(item, dict) else None
            send({"id": req_id, "error": str(exc)})
        # Once the backlog drains, hand freed GPU blocks back to the driver so an
        # on-demand video transcode can claim them. The model weights stay
        # resident (cheap re-use); only the transient activation cache is released.
        if _image_queue.empty():
            _release_gpu_cache()

    text_thread.join()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
