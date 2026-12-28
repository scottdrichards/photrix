#!/usr/bin/env python3
"""Unit tests for the Whisper worker's move to the CPU. No GPU or model needed:
faster-whisper is faked."""
from __future__ import annotations

import io
import json
import unittest
import weakref
from types import SimpleNamespace
from unittest import mock

import whisper_worker
from whisper_worker import Transcriber

OUT_OF_MEMORY = "CUDA failed with error out of memory"


class FakeModel:
    """Fails with `error` part way through each file, or finds one segment in it."""

    def __init__(self, error: str | None = None) -> None:
        self.error = error
        self.files: list[str] = []

    def transcribe(self, video_path: str, **_options):
        self.files.append(video_path)

        # Lazy, like the real one: the work, and its errors, come while reading.
        def segments():
            yield SimpleNamespace(start=0.0, end=1.0, text=" hello ")
            if self.error:
                raise RuntimeError(self.error)

        return segments(), None


HELLO = [{"start": 0.0, "end": 1.0, "text": "hello"}]


class TranscriberTest(unittest.TestCase):
    def test_stays_on_the_gpu_while_it_works(self) -> None:
        with mock.patch.object(whisper_worker, "load_model") as load:
            answer = Transcriber(FakeModel(), "cuda", "int8").transcribe("a.mp4")
        self.assertEqual(answer, {"segments": HELLO})
        load.assert_not_called()

    def test_redoes_the_file_on_the_cpu_when_the_gpu_runs_out_of_memory(self) -> None:
        gpu = FakeModel(OUT_OF_MEMORY)
        gpu_model = weakref.ref(gpu)
        transcriber = Transcriber(gpu, "cuda", "int8")
        del gpu
        cpu = FakeModel()

        def load(device: str, compute_type: str) -> FakeModel:
            self.assertEqual((device, compute_type), ("cpu", "int8"))
            self.assertIsNone(gpu_model(), "the GPU model must be freed first")
            return cpu

        with mock.patch.object(whisper_worker, "load_model", side_effect=load) as loaded:
            first = transcriber.transcribe("a.mp4")
            second = transcriber.transcribe("b.mp4")

        self.assertEqual(
            first,
            {
                "segments": HELLO,
                "device": "cpu",
                "fallbackFrom": "cuda",
                "fallbackReason": OUT_OF_MEMORY,
            },
        )
        # Later files go straight to the CPU, on the same model.
        self.assertEqual(second, {"segments": HELLO})
        self.assertEqual(cpu.files, ["a.mp4", "b.mp4"])
        self.assertEqual(loaded.call_count, 1)

    def test_a_bad_file_is_not_the_gpus_fault(self) -> None:
        transcriber = Transcriber(FakeModel("Invalid data: /Barracuda/a.mp4"), "cuda", "int8")
        with mock.patch.object(whisper_worker, "load_model") as load:
            with self.assertRaisesRegex(RuntimeError, "Invalid data"):
                transcriber.transcribe("/Barracuda/a.mp4")
        load.assert_not_called()
        self.assertEqual(transcriber.device, "cuda")

    def test_an_error_on_the_cpu_is_reported(self) -> None:
        with mock.patch.object(whisper_worker, "load_model") as load:
            with self.assertRaisesRegex(RuntimeError, "out of memory"):
                Transcriber(FakeModel("out of memory"), "cpu", "int8").transcribe("a.mp4")
        load.assert_not_called()

    def test_tries_the_cpu_load_again_after_it_failed(self) -> None:
        transcriber = Transcriber(FakeModel(OUT_OF_MEMORY), "cuda", "int8")
        loads = [RuntimeError("no room"), FakeModel()]
        with mock.patch.object(whisper_worker, "load_model", side_effect=loads):
            with self.assertRaisesRegex(RuntimeError, "no room"):
                transcriber.transcribe("a.mp4")
            self.assertEqual(transcriber.transcribe("b.mp4"), {"segments": HELLO})


class MainTest(unittest.TestCase):
    def test_answers_a_request_from_the_cpu_after_the_gpu_fails(self) -> None:
        models = {"cuda": FakeModel(OUT_OF_MEMORY), "cpu": FakeModel()}
        request = json.dumps({"id": 7, "operation": "transcribe", "videoPath": "a.mp4"})
        with (
            mock.patch.object(whisper_worker, "detect_device", return_value="cuda"),
            mock.patch.object(whisper_worker, "load_model", side_effect=lambda d, _c: models[d]),
            mock.patch("sys.stdin", io.StringIO(request + "\n")),
            mock.patch("sys.stdout", new_callable=io.StringIO) as out,
        ):
            whisper_worker.main()
        ready, answer = (json.loads(line) for line in out.getvalue().splitlines())
        self.assertEqual(ready["device"], "cuda")
        self.assertEqual((answer["id"], answer["segments"], answer["device"]), (7, HELLO, "cpu"))


if __name__ == "__main__":
    unittest.main()
