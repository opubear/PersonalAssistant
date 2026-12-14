"""Use real GStreamer pipelines with synthetic pixels and no desktop session."""
import base64
import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch


module = Path(__file__).resolve().parent.parent / "platform/linux/wayland-screen.py"
spec = importlib.util.spec_from_file_location("wayland_screen", module)
screen = importlib.util.module_from_spec(spec)
spec.loader.exec_module(screen)
Gst = screen.Gst


class WaylandScreenTests(unittest.TestCase):
    def test_static_samples_skip_encoding_and_changed_pixels_are_sent(self):
        Gst.init(None)
        colors = ("red", "blue")
        sources = [
            Gst.parse_launch(f"videotestsrc num-buffers=1 pattern={color} ! video/x-raw,format=RGB,width=128,height=64 ! appsink name=sink")
            for color in colors
        ]
        encoder = Gst.parse_launch(
            "appsrc name=pixels format=time ! videoconvert ! video/x-raw,format=RGB "
            "! pngenc compression-level=1 ! appsink name=encoded sync=false"
        )
        for pipeline in [*sources, encoder]:
            pipeline.set_state(Gst.State.PLAYING)
            self.addCleanup(pipeline.set_state, Gst.State.NULL)
        samples = [source.get_by_name("sink").emit("try-pull-sample", Gst.SECOND) for source in sources]
        self.assertTrue(all(samples))
        frames = screen.FrameEncoder(encoder)
        results = [frames.read(sample) for sample in [samples[0]] * 10 + [samples[1]]]
        self.assertTrue(all(result.get("unchanged") for result in results[1:10]))
        self.assertNotIn("comparisonMs", results[0])
        self.assertTrue(all(result["comparisonMs"] >= 0 for result in results[1:]))
        encoded = [base64.b64decode(result["png"]) for result in results if "png" in result]
        self.assertEqual(len(encoded), 2)
        self.assertTrue(all(data.startswith(b"\x89PNG\r\n\x1a\n") for data in encoded))
        self.assertNotEqual(encoded[0], encoded[1])
        def timeout(sample, pixels, output):
            self.assertEqual(pixels.emit("push-sample", sample), Gst.FlowReturn.OK)
            raise RuntimeError("late sample")

        frames = screen.FrameEncoder(encoder)
        with patch.object(screen, "encode", timeout), self.assertRaisesRegex(RuntimeError, "late sample"):
            frames.read(samples[0])
        self.assertEqual(frames.read(samples[1])["png"], results[-1]["png"])
        size = lambda result: len(json.dumps(result).encode())
        print(f"Wayland pixel fixture: 11→2 encodes; {10 * size(results[0]) + size(results[-1])}→"
              f"{sum(map(size, results))} payload bytes")


if __name__ == "__main__":
    unittest.main()
