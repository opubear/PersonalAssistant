"""Run the installed runtime with synthetic desktop, model and microphone processes."""
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import time

from test_service import Service


PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AWMwYmD4DwABzAEybRx4DwAAAABJRU5ErkJggg=="


def executable(path, body):
    path.write_text("#!" + sys.executable + "\n" + body, encoding="utf-8")
    path.chmod(0o700)
    return path


def smoke(package, temporary):
    macos = sys.platform == "darwin"
    runtime = package / ("Contents/Resources/desktop" if macos else "desktop")
    executable_path = package / ("Contents/MacOS/Qiyi" if macos else "Qiyi")
    launcher = runtime / "capture-service" if macos else package / "qiyi-capture-service"
    node = os.environ.get("QIYI_NODE_EXECUTABLE", "node")
    subprocess.run([executable_path, "--help"], env={**os.environ, "QT_QPA_PLATFORM": "offscreen"},
                   stdout=subprocess.DEVNULL, check=True, timeout=10)
    subprocess.run([launcher, "--help"], stdout=subprocess.DEVNULL, check=True, timeout=10)
    pi_probe = (
        "import register from " + json.dumps((runtime / "pi-screen-mcp.mjs").as_uri()) +
        "; process.env.QIYI_SESSION_MCP_SERVER = JSON.stringify({ name: 'fixture', command: 'node', args: [] });"
        " let called = false;"
        " register({ registerMcpServer(name, spec) { called = name === 'fixture' && spec.exposure === 'direct'; } });"
        " if (!called) process.exit(1);"
    )
    subprocess.run([node, "--input-type=module", "-e", pi_probe], check=True, timeout=10)
    helper = executable(temporary / "platform-fixture", f"""
import json
import sys

if sys.argv[1] == 'status':
    print(json.dumps({{'captureSupported': True, 'captureBackend': 'x11', 'captureMode': 'focusedWindow'}}))
else:
    for line in sys.stdin:
        request = json.loads(line)
        method = request.get('method')
        result = {{'captureSupported': True, 'platform': 'macOS'}} if method == 'permissions/status' else {{}}
        if method in ('frame', 'screen/frame'):
            result = {{'png': {PNG!r}}}
        print(json.dumps({{'id': request['id'], 'result': result}}), flush=True)
""")
    override = "--native-backend" if macos else "--platform-helper"
    wrapper = temporary / "capture"
    wrapper.write_text("#!/bin/sh\nexec " + shlex.join([str(launcher), override, str(helper)]) + ' "$@"\n')
    wrapper.chmod(0o700)
    voice = "import sys, time\nwhile True:\n sys.stdout.buffer.write(bytes(960))\n sys.stdout.flush()\n time.sleep(.02)\n"
    executable(temporary / "pw-record", voice)
    executable(temporary / "pw-play", "import sys\nsys.stdin.buffer.read()\n")
    data = temporary / "data"
    data.mkdir()
    for name, provider in (("agent-settings.json", "codex"), ("reader-settings.json", "pi")):
        config = {"provider": provider, "executable": sys.executable,
                  "arguments": [str(Path(__file__).with_name(f"fake_{provider}.py"))], "basePrompt": ""}
        (data / name).write_text(json.dumps(config))
    fetch_fixture = temporary / "model-fixture.mjs"
    fetch_fixture.write_text("""
import { isMainThread } from 'node:worker_threads';
import { writeFileSync } from 'node:fs';

globalThis.fetch = async (_url, { body, signal }) => {
  if (isMainThread) throw new Error('API request ran on the capture event loop');
  if (body.includes('中断合成测试')) {
    writeFileSync(process.env.QIYI_TEST_API_PENDING, 'pending');
    return new Promise((_, reject) => {
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  }
  if (!body.includes('data:image/png;base64,' + process.env.QIYI_TEST_SCREEN_PNG)) {
    const tool_calls = [{ id: 'fixture', type: 'function', function: {
      name: 'read_screen_frame', arguments: JSON.stringify({ id: 1 }),
    } }];
    return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls } }] });
  }
  return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'API worker 收到合成画面' } }] });
};
""", encoding="utf-8")
    pending = temporary / "api-pending"
    service = Service(data, [node, str(runtime / "main.js"), "--capture-backend", str(wrapper),
                             "--local-directory", str(temporary / "local")], {
        "PATH": str(temporary) + os.pathsep + os.environ["PATH"],
        "QIYI_OPENAI_API_KEY": "fixture",
        "QIYI_TEST_SCREEN_PNG": PNG,
        "QIYI_TEST_API_PENDING": str(pending),
        "NODE_OPTIONS": "--import " + str(fetch_fixture),
        "XDG_SESSION_TYPE": "x11",
        "TMPDIR": str(temporary),
    })
    try:
        assert service.request("initialize")["protocolVersion"] == 1
        session = service.request("screen/start", {"context": "summary"})
        frame = service.wait(lambda event: event.get("event") == "screenFrame")
        assert frame["data"]["thumbnail"].startswith("iVBOR")
        reply = service.request("screen/ask", {"sessionId": session["id"], "text": "检查合成画面"})
        assert reply["response"] == "已通过 MCP 读到合成画面", reply
        voice_status = service.request("voice/status")
        if macos:
            assert not voice_status["supported"]
        else:
            active = service.request("voice/start", {"screenSessionId": session["id"]})
            assert active["state"] == "waiting", active
            service.request("voice/stop", {"screenSessionId": session["id"]})
        service.request("screen/stop")
        assert service.request("voice/status")["state"] == "stopped"
        service.request("agent/start", {"configuration": {"provider": "openai", "basePrompt": ""}})
        service.request("agent/stop")
        for context in ("direct", "summary"):
            session = service.request("screen/start", {"context": context})
            reply = service.request("screen/ask", {"sessionId": session["id"], "text": "检查 API 合成画面"})
            assert reply["response"] == "API worker 收到合成画面", reply
            if context == "summary":
                blocked = service.send("screen/ask", {"sessionId": session["id"], "text": "中断合成测试"})
                deadline = time.monotonic() + 5
                while not pending.exists() and time.monotonic() < deadline:
                    time.sleep(.01)
                assert pending.exists(), "API worker did not start the held request"
                service.request("screen/stop")
                assert "error" in service.wait(lambda record: record.get("id") == blocked)
            else:
                service.request("screen/stop")
    finally:
        service.close()
    assert service.process.returncode == 0


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="qiyi-smoke-", dir="/tmp") as directory:
        smoke(Path(sys.argv[1]).resolve(strict=True), Path(directory))
    print("Installed Qt launcher, desktop RPC, screen worker, MCP image and voice RPC passed.")
