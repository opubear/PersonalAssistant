"""Offline Codex app-server fixture. It never starts a model or reads account settings."""
import json
import os
import sys


def emit(record):
    print(json.dumps(record, ensure_ascii=False), flush=True)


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
    if "id" in record:
        emit({"jsonrpc": "2.0", "id": record["id"], "result": result})
    if method == "turn/start":
        emit({"method": "item/completed", "params": {"threadId": "offline-thread", "item": {
            "type": "agentMessage", "text": "默认 Codex Luna 资料概述：交付日期与原文要点。"}}})
        emit({"method": "turn/completed", "params": {"threadId": "offline-thread", "turn": {"status": "completed"}}})
