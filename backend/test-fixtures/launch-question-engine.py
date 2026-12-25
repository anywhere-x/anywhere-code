"""Isolated source Engine + product-owned mock question scenario; no live account/model/profile."""
import argparse
import json
import os
from pathlib import Path
import signal
import sys
import tempfile
import threading
from http.server import ThreadingHTTPServer

parser = argparse.ArgumentParser()
parser.add_argument("--root", required=True)
args = parser.parse_args()
root = Path(args.root)
# Consume the host-selected interpreter's installed provider, never a worker snapshot path.
sys.path.insert(0, str(root / "packages/engine/tests"))
from python_runtime import subprocess_environment
env = subprocess_environment(root / "packages/engine/src", root / "packages/mock-model/src")
os.environ.clear()
os.environ.update(env)
sys.path[:0] = env["PYTHONPATH"].split(os.pathsep)
import assembly
import main as engine_main
from config.secrets import MasterKeyring
from config.startup import StartupConfig
from mock_model import MockModelServer, Scenario

scenario = {"turns": [
    {"response": {"text": "", "finished_reason": "tool_calls", "tool_calls": [{
        "id": "question-call", "name": "anywhere.ask_user_question",
        "arguments": {"title": "发布设置", "questions": [{"id": "environment", "title": "Where are we releasing to?",
            "type": "single_select", "options": ["staging", "prod"]}]}}]}},
    {"response": {"text": "收到回答，继续执行。", "finished_reason": "stop"}},
]}
# The scenario must never reuse an ambient mock port or persistent device profile.
os.environ.pop("MOCK_PORT", None)
profile = tempfile.TemporaryDirectory(prefix="anywhere-product-question-")
fixture_root = Path(profile.name).resolve()
device_root = fixture_root / "data"
device_root.mkdir()
profile_root = fixture_root / "private-runtime"
model = MockModelServer({"product-question": Scenario.from_dsl(scenario)}).start()
engine = None
server = None
thread = None
done = threading.Event()
signal.signal(signal.SIGTERM, lambda *_: done.set())
signal.signal(signal.SIGINT, lambda *_: done.set())
try:
    startup = StartupConfig.from_dict({
        "server": {
            "host": "127.0.0.1",
            "local_devices": "allow",
            "local_runtime": {
                "profile_dir": str(profile_root),
                "scope": {"operations": ["capabilities", "file.stat", "file.list", "file.read"],
                          "read_roots": [str(device_root)], "write_roots": [],
                          "deny_roots": [str(profile_root)],
                          "allow_unsandboxed": False},
            },
        },
        "auth": {"allow_product_registration": True},
        "components": {"store": {"type": "sqlite", "config": {"path": ":memory:"}},
                       "message_bus": {"type": "in_process", "config": {}}},
    }, source="product-question-fixture")
    deployment = assembly.build(startup, keyring=MasterKeyring({"fixture": os.urandom(32)}, active_kid="fixture"))
    engine = engine_main.Engine(deployment, {"model": {"name": "product-question", "base_url": model.base_url}})
    engine.start_patrol()
    server = ThreadingHTTPServer(("127.0.0.1", 0), type("Bound", (engine_main._Handler,), {"engine": engine}))
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": .02}, daemon=True)
    thread.start()
    print(json.dumps({"engine_base": f"http://127.0.0.1:{server.server_port}", "model_base": model.base_url,
                      "device_root": str(device_root)}), flush=True)
    done.wait()
finally:
    if server is not None:
        server.shutdown()
        server.server_close()
    if thread is not None:
        thread.join(2)
    if engine is not None:
        engine.close()
    model.stop()
    profile.cleanup()
