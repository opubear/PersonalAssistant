"""Offline Codex app-server fixture. It never starts a model or reads account settings."""
import json
import os
import sys
import subprocess


def emit(record):
    print(json.dumps(record, ensure_ascii=False), flush=True)



def read_screen(server):
    child = subprocess.Popen([server["command"], *server["args"]], stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, text=True)
    try:
        def send(message):
            child.stdin.write(json.dumps({"jsonrpc": "2.0", **message}) + "\n")
            child.stdin.flush()

        send({"id": 1, "method": "initialize", "params": {
            "protocolVersion": "2025-11-25", "capabilities": {},
            "clientInfo": {"name": "package-smoke", "version": "1"},
        }})
        assert "result" in json.loads(child.stdout.readline())
        send({"method": "notifications/initialized"})
        send({"id": 2, "method": "tools/call", "params": {
            "name": "read_screen_frame", "arguments": {"id": 1},
        }})
        image = json.loads(child.stdout.readline())["result"]["content"][0]
        assert image == {"type": "image", "mimeType": "image/png", "data": os.environ["QIYI_TEST_SCREEN_PNG"]}
        return "已通过 MCP 读到合成画面"
    finally:
        child.stdin.close()
        try:
            child.wait(timeout=3)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()


screen_server = None

for line in sys.stdin:
    record = json.loads(line)
    trace = os.environ.get("QIYI_FAKE_CODEX_TRACE")
    if trace:
        with open(trace, "a", encoding="utf-8") as stream:
            stream.write(json.dumps(record, ensure_ascii=False) + "\n")
    method = record.get("method")
    result = {}
    if method == "thread/start":
        if record["params"].get("model") == "unavailable-model":
            emit({"id": record["id"], "error": {"code": -32602, "message": "所选读图模型不可用"}})
            continue
        result = {"thread": {"id": "offline-thread", "ephemeral": True}}
        screen_server = record["params"].get("config", {}).get("mcp_servers", {}).get("qiyi_screen")
    if "id" in record:
        emit({"jsonrpc": "2.0", "id": record["id"], "result": result})
    if method == "turn/start":
        answer = read_screen(screen_server) if screen_server and os.environ.get("QIYI_TEST_SCREEN_PNG") else "默认 Codex Luna 资料概述：交付日期与原文要点。"
        emit({"method": "item/completed", "params": {"threadId": "offline-thread", "item": {
            "type": "agentMessage", "text": answer}}})
        emit({"method": "turn/completed", "params": {"threadId": "offline-thread", "turn": {"status": "completed"}}})
