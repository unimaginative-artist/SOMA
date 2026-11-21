"""Offline feature checks; synthetic media is not a real-room accuracy benchmark."""
import base64
import importlib.util
from pathlib import Path
import unittest

import cv2
import numpy as np

spec = importlib.util.spec_from_file_location("tabletop_observer", Path(__file__).resolve().parents[1]
    / "appendages" / "provenance" / "tabletop_observer.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ObserverTests(unittest.TestCase):
    def test_flat_or_short_audio_never_yields_a_voice_identity(self):
        self.assertIsNone(module.voice_descriptor(np.zeros(64000, np.float32)))
        self.assertIsNone(module.voice_descriptor(np.ones(1000, np.float32)))

    def test_feature_extraction_is_finite_deterministic_and_marks_uncalibrated(self):
        t = np.arange(64000) / 16000
        signal = (0.15*np.sin(2*np.pi*150*t) + 0.08*np.sin(2*np.pi*300*t)).astype(np.float32)
        a = module.voice_descriptor(signal); b = module.voice_descriptor(signal)
        self.assertEqual(a, b)
        self.assertFalse(a["calibrated"])
        self.assertGreater(a["voicedMs"], 750)
        self.assertTrue(np.isfinite(a["vector"]).all())
        face = module.face_descriptor(np.arange(6400, dtype=np.uint8).reshape(80,80))
        self.assertEqual(len(face), 256)
        self.assertTrue(np.isfinite(face).all())

    def test_no_motion_or_no_varying_audio_does_not_claim_a_speaker(self):
        self.assertIsNone(module.active_speaker_scores([(i*200, 0.05, 0.0) for i in range(15)]))
        self.assertIsNone(module.active_speaker_scores([(i*200, 0, i*0.005) for i in range(15)]))

    def test_temporal_correlation_is_evidence_only(self):
        values = [0.01,0.03,0.01,0.06,0.02,0.08,0.01,0.04,0.02,0.07]
        score = module.active_speaker_scores([(i*200, value, value/2) for i,value in enumerate(values)])
        self.assertGreater(score, 0.99)

    def test_worker_processes_supplied_frames_and_rejects_old_timestamps(self):
        observer = module.Observer()
        _, image = cv2.imencode('.jpg', np.zeros((360,640), np.uint8))
        packet = {"streamId": "first", "capturedAtMs": 1000, "sampleRate": 16000,
                  "imageBase64": base64.b64encode(image).decode(),
                  "audioPcm16": base64.b64encode(bytes(6400)).decode()}
        result = observer.observe(packet)
        self.assertEqual(result["faces"], [])
        self.assertEqual(result["audio"]["overlap"], "UNKNOWN")
        with self.assertRaises(ValueError): observer.observe(packet)
        packet["streamId"] = "second"
        self.assertEqual(observer.observe(packet)["streamId"], "second")

    def test_invalid_media_is_reported_instead_of_fabricated_observations(self):
        observer = module.Observer()
        with self.assertRaises(ValueError):
            observer.observe({"streamId": "x", "capturedAtMs": 1, "sampleRate": 16000,
                              "audioPcm16": "", "imageBase64": "not base64!"})
        with self.assertRaises(ValueError): module.decode_pcm("AAA=", 48000)


if __name__ == '__main__': unittest.main()
