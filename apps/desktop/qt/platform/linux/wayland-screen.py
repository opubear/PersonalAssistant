"""Sample the PipeWire remote on fd 3 from the Qt ScreenCast portal client."""
import base64
import json
import sys
import time

try:
    import gi
    gi.require_version("Gst", "1.0")
    from gi.repository import Gst
except (ImportError, ValueError) as exc:
    sys.exit(f"Wayland 屏幕共享需要系统 Python GI 和 GStreamer：{exc}")


class ScreenStreamEnded(RuntimeError):
    pass


def frame_pixels(sample):
    buffer = sample.get_buffer()
    return (sample.get_caps().to_string(), buffer.extract_dup(0, buffer.get_size()))


def latest_sample(pipeline, sink):
    # Static screens may produce no new buffers. Reuse the latest sample only
    # while the portal session and its PipeWire source are still alive.
    deadline = time.monotonic() + 5
    while True:
        event = pipeline.get_bus().pop_filtered(Gst.MessageType.ERROR | Gst.MessageType.EOS)
        if event:
            raise ScreenStreamEnded(event.parse_error()[0].message if event.type == Gst.MessageType.ERROR else "屏幕流已结束。")
        sample = sink.get_property("last-sample")
        if sample is not None:
            return sample
        if time.monotonic() >= deadline:
            raise RuntimeError("没有收到屏幕画面。")
        time.sleep(0.02)


def encode(sample, input_source, output_sink):
    if input_source.emit("push-sample", sample) != Gst.FlowReturn.OK:
        raise RuntimeError("无法读取屏幕像素。")
    encoded = output_sink.emit("try-pull-sample", 5 * Gst.SECOND)
    if encoded is None:
        raise RuntimeError("屏幕图像编码超时。")
    buffer = encoded.get_buffer()
    size = buffer.get_size()
    if not 0 < size <= 20 * 1024 * 1024:
        raise RuntimeError("屏幕截图为空或超过 20 MB。")
    return {"png": base64.b64encode(buffer.extract_dup(0, size)).decode("ascii")}


class FrameEncoder:
    def __init__(self, pipeline):
        self.pipeline = pipeline
        self.pixels = pipeline.get_by_name("pixels")
        self.output = pipeline.get_by_name("encoded")
        self.previous = None

    def read(self, sample):
        started = time.perf_counter()
        current = frame_pixels(sample)
        unchanged = current == self.previous
        comparison_ms = (time.perf_counter() - started) * 1000
        if unchanged:
            return {"unchanged": True, "comparisonMs": comparison_ms}
        try:
            result = encode(sample, self.pixels, self.output)
        except RuntimeError:
            # Flush a late encoded sample before the next request enters appsrc.
            for state in (Gst.State.READY, Gst.State.PLAYING):
                if self.pipeline.set_state(state) == Gst.StateChangeReturn.FAILURE:
                    raise ScreenStreamEnded("无法重新启动 PNG 编码器。")
            raise
        if self.previous is not None:
            result["comparisonMs"] = comparison_ms
        self.previous = current
        return result


def main(node, serial):
    Gst.init(None)
    stream = Gst.parse_launch(
        "pipewiresrc name=source ! video/x-raw,format=(string){ BGRx, BGRA, RGBx, RGBA, BGR, RGB, NV12, I420, YUY2 } "
        "! fakesink name=screen sync=false"
    )
    # Encode on a sampling request. GStreamer handles the negotiated stride,
    # padding and format across monitor resizes.
    encoder = Gst.parse_launch(
        "appsrc name=pixels format=time ! videoconvert ! video/x-raw,format=RGB "
        "! pngenc compression-level=1 ! appsink name=encoded sync=false"
    )
    source = stream.get_by_name("source")
    source.set_property("fd", 3)
    if serial and source.find_property("target-object"):
        source.set_property("target-object", serial)
    else:
        source.set_property("path", node)
    try:
        for pipeline in (stream, encoder):
            if pipeline.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
                raise RuntimeError("无法打开屏幕流或 PNG 编码器。")
        screen = stream.get_by_name("screen")
        frames = FrameEncoder(encoder)
        for line in sys.stdin:
            request = json.loads(line)
            try:
                result = frames.read(latest_sample(stream, screen))
                print(json.dumps({"id": request["id"], "result": result}), flush=True)
            except ScreenStreamEnded as error:
                print(json.dumps({"error": str(error)}), flush=True)
                return
            except RuntimeError as error:
                print(json.dumps({"id": request["id"], "error": {"message": str(error)}}), flush=True)
    finally:
        encoder.set_state(Gst.State.NULL)
        stream.set_state(Gst.State.NULL)


if __name__ == "__main__":
    main(*sys.argv[1:])
