"""真实后端端到端测试的公共设施：拉起后端进程、HTTP 客户端、SSE 镜像、心跳、占写锁。

用后端自己的 venv 运行（要 import app 的 ConversationStateMutation 来重放帧）。
"""

from __future__ import annotations

import json
import os
import socket
import sqlite3
import statistics
import subprocess
import sys
import threading
import time
import uuid
from contextlib import contextmanager
from pathlib import Path

import httpx

TOKEN = "real-e2e-capability"
REPO = Path(__file__).resolve().parents[1]
WORKER = str(REPO / "target" / "debug" / "terminal-worker")
PY = sys.executable
HERE = Path(__file__).resolve().parent


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class FakeLLM:
    def __init__(self, root: Path) -> None:
        self.port = free_port()
        self.log = root / "llm-requests.jsonl"
        env = {**os.environ, "REQUEST_LOG": str(self.log)}
        self.proc = subprocess.Popen([PY, str(HERE / "fake_llm.py"), str(self.port)], env=env)
        _wait_http(f"http://127.0.0.1:{self.port}/v1/models")

    def stop(self) -> None:
        self.proc.terminate()
        self.proc.wait(5)


class Backend:
    """一个真实后端进程；stdin 是宿主存活管道（关掉即优雅退出），与桌面宿主一致。"""

    def __init__(self, code_dir: Path, data_dir: Path, llm_port: int, extra_env: dict | None = None) -> None:
        self.code_dir, self.data_dir = code_dir, data_dir
        self.extra_env = extra_env or {}
        self.port = free_port()
        self.base = f"http://127.0.0.1:{self.port}"
        self.boot = data_dir / "boot.json"
        config = data_dir / ".cosir" / "config"
        config.mkdir(parents=True, exist_ok=True)
        (config / "models.json").write_text(json.dumps({"connections": [{
            "id": "fake", "name": "Fake", "protocol": "openai",
            "base_url": f"http://127.0.0.1:{llm_port}/v1", "api_key": "x",
            "models": [{"model_name": "fake", "context_window_k": 128}],
        }]}))
        self.model_id = "fake/fake"
        self.proc: subprocess.Popen | None = None

    @property
    def db(self) -> Path:
        return self.data_dir / ".cosir" / "storage" / "app.sqlite3"

    def start(self) -> None:
        env = {
            **os.environ,
            "CODING_AGENT_DATA_DIR": str(self.data_dir),
            "CODING_AGENT_PORT": str(self.port),
            "CODING_AGENT_RELOAD": "false",
            "CODING_AGENT_API_TOKEN": TOKEN,
            "CODING_AGENT_TERMINAL_WORKER": WORKER,
            "CODING_AGENT_PARENT_PIPE": "stdin",
            "CODING_AGENT_BOOT_STATE_FILE": str(self.boot),
            "CODING_AGENT_LOG_LEVEL": "warning",
            **self.extra_env,
        }
        self.log = open(self.data_dir / f"backend-{int(time.time() * 1000)}.log", "w")
        self.proc = subprocess.Popen(
            [PY, "-m", "app"], cwd=self.code_dir, env=env, stdin=subprocess.PIPE,
            stdout=self.log, stderr=subprocess.STDOUT,
        )
        _wait_http(f"{self.base}/health", timeout=60)

    def stop(self) -> int:
        """关掉存活管道，等它自己优雅退出（宿主的正常退出路径）。"""
        assert self.proc is not None
        self.proc.stdin.close()
        code = self.proc.wait(30)
        self.log.close()
        return code

    def client(self) -> httpx.Client:
        return httpx.Client(base_url=self.base, headers={"X-Cosir-Capability": TOKEN}, timeout=30)


def _wait_http(url: str, timeout: float = 20) -> None:
    deadline = time.monotonic() + timeout
    while True:
        try:
            if httpx.get(url, timeout=1).status_code < 500:
                return
        except httpx.HTTPError:
            pass
        assert time.monotonic() < deadline, f"{url} not up"
        time.sleep(0.1)


class Api:
    def __init__(self, backend: Backend) -> None:
        self.b = backend
        self.c = backend.client()

    def workspace(self, root: Path) -> int:
        root.mkdir(parents=True, exist_ok=True)
        r = self.c.post("/workspaces", json={"name": root.name, "root_path": str(root)})
        r.raise_for_status()
        return r.json()["workspace_id"]

    def session(self, workspace_id: int) -> int:
        r = self.c.put(f"/workspaces/{workspace_id}/unstarted-session")
        r.raise_for_status()
        return r.json()["session_id"]

    def send(self, sid: int, text: str, queue: bool = False) -> httpx.Response:
        return self.c.post(f"/sessions/{sid}/messages", json={
            "message": {"role": "user", "parts": [{"type": "text", "text": text}]},
            "modelConfigId": self.b.model_id, "queue": queue, "clientMessageId": uuid.uuid4().hex,
        })

    def cold_state(self, sid: int) -> dict:
        """新开一次 attach，取首帧（冷读或工作副本的窗口）。"""
        with self.c.stream("POST", f"/sessions/{sid}/assistant/attach") as r:
            for line in r.iter_lines():
                if line.startswith("data: "):
                    frame = json.loads(line[6:])
                    assert frame["kind"] == "full", frame["kind"]
                    return frame["state"]
        raise AssertionError("no first frame")


class Mirror:
    """长连接 attach：逐帧重放到镜像上，随时可读当前镜像与帧统计。"""

    def __init__(self, api: Api, sid: int) -> None:
        from app.assistant_transport.state.conversation_state_mutation import ConversationStateMutation

        self._mutation = ConversationStateMutation
        self.api, self.sid = api, sid
        self.state: dict | None = None
        self.frames = 0
        self.appends = 0
        self.errors: list[str] = []
        self._stop = threading.Event()
        self._ready = threading.Event()
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()
        assert self._ready.wait(10), "attach did not open"

    def _run(self) -> None:
        client = self.api.b.client()
        try:
            with client.stream("POST", f"/sessions/{self.sid}/assistant/attach", timeout=None) as r:
                for line in r.iter_lines():
                    if self._stop.is_set():
                        return
                    if not line.startswith("data: "):
                        continue
                    frame = json.loads(line[6:])
                    if frame["kind"] == "full":
                        self.state = frame["state"]
                        self._ready.set()
                        continue
                    if frame["kind"] != "mutation":
                        self.errors.append(f"unexpected frame {frame['kind']} {frame.get('resyncReason')}")
                        continue
                    self.frames += 1
                    for m in frame["mutations"]:
                        if m["kind"] == "append-text":
                            self.appends += 1
                        self._mutation(m["kind"], tuple(m["path"]), m["value"]).apply_to(self.state)
        except Exception as exc:  # noqa: BLE001
            if not self._stop.is_set():
                self.errors.append(repr(exc))
        finally:
            client.close()

    def status(self) -> str | None:
        activity = (self.state or {}).get("activity")
        return activity["status"] if activity else None

    def wait(self, predicate, timeout: float = 30, what: str = "") -> None:
        deadline = time.monotonic() + timeout
        while not predicate(self):
            assert not self.errors, self.errors
            assert time.monotonic() < deadline, f"timeout waiting {what}: status={self.status()}"
            time.sleep(0.05)

    def wait_settled(self, timeout: float = 30) -> None:
        # 先等它跑起来，再等落定
        self.wait(lambda m: m.status() not in (None, "running", "suspended") or False, timeout, "settled")

    def close(self) -> None:
        self._stop.set()


class Heartbeat:
    """每 20ms 打一次 /health（主事件循环上的路由），记延迟；事件循环被卡住时延迟陡增。"""

    def __init__(self, backend: Backend) -> None:
        self.url = f"{backend.base}/health"
        self.samples: list[tuple[float, float]] = []
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def _run(self) -> None:
        with httpx.Client(timeout=30) as c:
            while not self._stop.is_set():
                t0 = time.monotonic()
                c.get(self.url)
                self.samples.append((t0, time.monotonic() - t0))
                time.sleep(0.02)

    def stop(self) -> dict:
        self._stop.set()
        self._thread.join(5)
        lat = [s[1] for s in self.samples]
        return {"n": len(lat), "max_ms": round(max(lat) * 1000), "p99_ms": round(statistics.quantiles(lat, n=100)[98] * 1000)}


@contextmanager
def hold_write_lock(db: Path, seconds: float):
    """另一个连接持写锁 ``seconds`` 秒（模拟别的写者长事务），后台线程里持有。"""
    done = threading.Event()

    def hold() -> None:
        conn = sqlite3.connect(db, timeout=30)
        conn.execute("BEGIN IMMEDIATE")
        time.sleep(seconds)
        conn.rollback()
        conn.close()
        done.set()

    t = threading.Thread(target=hold, daemon=True)
    t.start()
    time.sleep(0.05)
    try:
        yield
    finally:
        done.wait(seconds + 10)


class Feed:
    """应用级 Session 状态推送（NDJSON），记录每个 Session 的最新状态。"""

    def __init__(self, api: Api) -> None:
        self.latest: dict[int, dict] = {}
        self._stop = threading.Event()
        self._client = api.b.client()
        self._ready = threading.Event()
        threading.Thread(target=self._run, daemon=True).start()
        assert self._ready.wait(10)

    def _run(self) -> None:
        try:
            with self._client.stream("GET", "/session-feed/stream", timeout=None) as r:
                for line in r.iter_lines():
                    if self._stop.is_set():
                        return
                    if not line.strip():
                        continue
                    msg = json.loads(line)
                    if msg.get("type") in ("full", "changed"):
                        for sid, s in msg["sessions"].items():
                            self.latest[int(sid)] = s
                        self._ready.set()
        except Exception:  # noqa: BLE001
            pass

    def close(self) -> None:
        self._stop.set()


def check(name: str, ok: bool, detail: object = "") -> bool:
    print(f"{'PASS' if ok else 'FAIL'}  {name}  {detail}", flush=True)
    return ok


sys.path.insert(0, str(REPO / "apps" / "backend"))


@contextmanager
def write_lock_bursts(db: Path, hold: float = 0.4, gap: float = 0.15):
    """另一个写者反复「持锁 hold 秒、放开 gap 秒」，直到退出上下文：任何一次写入大概率撞上锁、要等最多 hold 秒。

    写在线程里的等待不影响事件循环；写在事件循环上的就会让心跳停顿约 hold 秒。
    """
    stop = threading.Event()

    def bursts() -> None:
        conn = sqlite3.connect(db, timeout=30, isolation_level=None)
        while not stop.is_set():
            conn.execute("BEGIN IMMEDIATE")
            time.sleep(hold)
            conn.execute("ROLLBACK")
            time.sleep(gap)
        conn.close()

    t = threading.Thread(target=bursts, daemon=True)
    t.start()
    try:
        yield
    finally:
        stop.set()
        t.join(hold + 5)
