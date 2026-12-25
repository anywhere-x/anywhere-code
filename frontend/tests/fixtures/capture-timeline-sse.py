"""录一份真实的「事件流帧序列 + 最终时间线」夹具，给前端一致性测试离线回放。

只在引擎协议变化时重录；前端测试只读产出的 JSON，不起任何服务。

    python3 frontend/tests/fixtures/capture-timeline-sse.py [--harness <anywhere 路径>]

流程与产品接入一致：先读一页历史拿 `rev`，再带 `rev` 开事件流；执行中途插一条消息
（步边界读入、不是触发输入），这次执行结束后再发一条开第二次执行。最终时间线是
历史页 + 每次执行展开（与刷新后首屏自动补过程同一组请求）。
"""

import argparse
import json
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCENARIO = "product-timeline-mix"
OUTPUT = HERE / "timeline-sse-mix.json"


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--harness", default=str(HERE.parents[3] / "anywhere"))
    harness = Path(parser.parse_args().harness).resolve()
    for sub in ("packages/engine/src", "packages/engine/tests", "packages/mock-model/src"):
        sys.path.insert(0, str(harness / sub))

    import deployments
    import main as engine_main
    from mock_model import MockModelServer
    from test_stream import _serve_in_thread

    workspace = Path(tempfile.mkdtemp(prefix="hv-capture-"))
    (workspace / "a.txt").write_text("hello\n", encoding="utf-8")

    model = MockModelServer.load(SCENARIO).start()
    model_config = {"name": SCENARIO, "base_url": model.base_url, "max_retries": 2}
    engine = engine_main.Engine(deployments.build(deployments.single()), {"model": model_config})
    token = deployments.jwt_auth(deployments.register_test_product(engine))
    server, port = _serve_in_thread(engine)
    base = f"http://127.0.0.1:{port}"
    config = {"model": model_config, "devices": deployments.request_devices(root=str(workspace))}

    def post(path: str, body: dict) -> dict:
        request = urllib.request.Request(
            f"{base}{path}", data=json.dumps(body).encode(),
            headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"})
        with urllib.request.urlopen(request, timeout=30) as response:
            return json.loads(response.read())

    try:
        session = engine.entry.create_session(
            "app-capture", "R-1", "m")["session_id"]
        initial = post("/v1/timeline", {"session_id": session, "agent_id": "m"})

        recorder = _Recorder(port, token, session, initial["rev"])
        recorder.start()
        recorder.wait_for(lambda frames: any(frame["event"] == "docs" for frame in frames), "开屏帧")
        post("/v1/sessions/messages", {"session_id": session, "agent_id": "m",
                                       "request_id": "R-1b", "content": "看看工作区里有什么", "config": config})
        recorder.wait_for(lambda frames: any(
            item.get("kind") == "tool.dispatched"
            for frame in frames if frame["event"] == "docs"
            for item in frame["data"].get("timeline") or []), "第一次工具派发")
        post("/v1/sessions/messages", {"session_id": session, "agent_id": "m",
                                       "request_id": "R-2", "content": "顺便说一句：别改文件"})
        engine.join_background(60)
        first_run = recorder.wait_for_idle_after(None)

        post("/v1/sessions/messages", {"session_id": session, "agent_id": "m",
                                       "request_id": "R-3", "content": "还有别的吗"})
        engine.join_background(60)
        recorder.wait_for_idle_after(first_run)
        time.sleep(0.3)
        recorder.stop()

        page = post("/v1/timeline", {"session_id": session, "agent_id": "m"})
        runs = {}
        for group in page["runs"]:
            run_id = group["run"]["entry_key"]
            runs[run_id] = post("/v1/timeline", {"session_id": session, "agent_id": "m",
                                                 "run_id": run_id})
    finally:
        server.shutdown()
        model.stop()

    fixture = {
        "meta": {
            "scenario": SCENARIO,
            "engine_commit": _commit(harness),
            "note": "由 capture-timeline-sse.py 生成；frames 是事件流按到达顺序的原样帧",
        },
        "initial": initial,
        "frames": recorder.frames,
        "final": {"page": page, "runs": runs},
    }
    OUTPUT.write_text(json.dumps(fixture, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    kinds = {}
    for frame in recorder.frames:
        # live 帧的 data 是对 live 文档的一次操作（SV-13）：按 op 统计
        name = frame["event"] if frame["event"] != "live" else f"live:{frame['data'].get('op')}"
        kinds[name] = kinds.get(name, 0) + 1
    print(f"已写入 {OUTPUT.relative_to(HERE.parents[2])}：{len(recorder.frames)} 帧 {kinds}")


class _Recorder:
    """一条事件流连接：后台线程读帧，按到达顺序记下 (事件名, data)。"""

    def __init__(self, port: int, token: str, session: str, rev: int):
        body = json.dumps({"session_id": session, "agent_id": "m", "rev": rev}).encode()
        self.sock = socket.create_connection(("127.0.0.1", port), timeout=60)
        self.sock.sendall((
            "POST /v1/stream HTTP/1.1\r\nHost: t\r\nContent-Type: application/json\r\n"
            f"Content-Length: {len(body)}\r\nAuthorization: Bearer {token}\r\n\r\n").encode() + body)
        self.frames = []
        self._buffer = b""
        self._headers_done = False
        self._stop = threading.Event()
        self._lock = threading.Lock()
        self._thread = threading.Thread(target=self._run, daemon=True)

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self.sock.close()

    def _run(self) -> None:
        self.sock.settimeout(0.2)
        while not self._stop.is_set():
            try:
                chunk = self.sock.recv(65536)
            except socket.timeout:
                continue
            except OSError:
                return
            if not chunk:
                return
            self._buffer += chunk
            if not self._headers_done:
                head, sep, rest = self._buffer.partition(b"\r\n\r\n")
                if not sep:
                    continue
                self._headers_done, self._buffer = True, rest
            while b"\n\n" in self._buffer:
                block, _, self._buffer = self._buffer.partition(b"\n\n")
                frame = _parse_block(block.decode())
                if frame is not None:
                    with self._lock:
                        self.frames.append(frame)

    def snapshot(self) -> list:
        with self._lock:
            return list(self.frames)

    def wait_for(self, done, what: str, timeout: float = 60.0) -> None:
        deadline = time.monotonic() + timeout
        while not done(self.snapshot()):
            if time.monotonic() > deadline:
                raise SystemExit(f"等不到：{what}")
            time.sleep(0.02)

    def wait_for_idle_after(self, previous_run):
        """等到某次执行（不是 previous_run）有了结局，返回它的执行编号。"""
        found = {}

        def done(frames) -> bool:
            for frame in frames:
                agent = frame["data"].get("agent") if frame["event"] == "docs" else None
                if (agent and agent.get("status") == "idle" and agent.get("last_outcome")
                        and agent.get("run_id") and agent.get("run_id") != previous_run):
                    found["run"] = agent["run_id"]
                    return True
            return False

        self.wait_for(done, "执行结束")
        return found["run"]


def _parse_block(block: str):
    name, data = "", None
    for line in block.split("\n"):
        if not line or line.startswith(":"):
            continue
        key, _, value = line.partition(":")
        if key == "event":
            name = value.strip()
        elif key == "data":
            data = json.loads(value)
    return {"event": name, "data": data} if name and data is not None else None


def _commit(harness: Path) -> str:
    try:
        return subprocess.run(["git", "-C", str(harness), "rev-parse", "--short", "HEAD"],
                              capture_output=True, text=True, check=True).stdout.strip()
    except Exception:
        return "unknown"


if __name__ == "__main__":
    main()
