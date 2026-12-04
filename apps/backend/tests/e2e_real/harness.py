"""真实后端端到端测试的公共设施：拉起后端进程与假模型、HTTP 客户端、SSE 镜像、状态推送、心跳、占写锁。

本目录不进默认 pytest 收集（文件名都不以 ``test_`` 开头、没有 conftest），只经 ``run_all.py`` 运行；
必须用后端自己的 venv 跑（``Mirror`` 要 import ``app`` 的 ``ConversationStateMutation`` 重放增量帧）。

运行位置全部从环境变量取，默认值对应仓库内的开发布局，换机器不改代码：

- ``COSIR_E2E_WORKER``：Terminal Worker 可执行文件，默认 ``<仓库>/target/debug/terminal-worker``
  （Windows 带 ``.exe``）；
- ``COSIR_E2E_PYTHON``：拉起后端与假模型用的解释器，默认当前解释器；
- ``COSIR_E2E_BACKEND_DIR``：后端代码目录（``python -m app`` 的 cwd），默认本文件所在的 ``apps/backend``。

数据根一律是每个套件自己的临时目录，经 ``CODING_AGENT_DATA_DIR`` 注入后端，绝不落到用户主目录的 ``.cosir``。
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

HERE = Path(__file__).resolve().parent
BACKEND_DIR = Path(os.environ.get("COSIR_E2E_BACKEND_DIR", HERE.parents[1])).resolve()
REPO = HERE.parents[3]
WORKER = os.environ.get(
    "COSIR_E2E_WORKER",
    str(
        REPO
        / "target"
        / "debug"
        / ("terminal-worker.exe" if os.name == "nt" else "terminal-worker")
    ),
)
PY = os.environ.get("COSIR_E2E_PYTHON", sys.executable)
TOKEN = "real-e2e-capability"  # noqa: S105 —— 只给本测试拉起的后端用的固定身份

# Mirror 重放增量帧要用后端的投影代码。
sys.path.insert(0, str(BACKEND_DIR))


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class FakeLLM:
    """OpenAI 兼容的假模型子进程（``fake_llm.py``）；每次流式请求记一行到 ``llm-requests.jsonl``。"""

    def __init__(self, root: Path) -> None:
        self.port = free_port()
        self.log = root / "llm-requests.jsonl"
        env = {**os.environ, "REQUEST_LOG": str(self.log)}
        self.proc = subprocess.Popen([PY, str(HERE / "fake_llm.py"), str(self.port)], env=env)
        _wait_http(f"http://127.0.0.1:{self.port}/v1/models")

    def requests(self) -> list[dict]:
        return (
            [json.loads(line) for line in self.log.read_text().splitlines()]
            if self.log.exists()
            else []
        )

    def stop(self) -> None:
        self.proc.terminate()
        self.proc.wait(5)


class Backend:
    """一个真实后端进程；stdin 是宿主存活管道（关掉即优雅退出），与桌面宿主一致。

    后端的控制台输出落在数据根下的 ``backend-<ms>.log``（每次启动一份），结构化运行日志在
    ``<数据根>/.cosir/logs/``；``error_lines`` 两处一起扫。
    """

    def __init__(self, data_dir: Path, llm_port: int, extra_env: dict | None = None) -> None:
        self.data_dir = data_dir
        self.extra_env = extra_env or {}
        self.port = free_port()
        self.base = f"http://127.0.0.1:{self.port}"
        self.boot = data_dir / "boot.json"
        config = data_dir / ".cosir" / "config"
        config.mkdir(parents=True, exist_ok=True)
        (config / "models.json").write_text(
            json.dumps(
                {
                    "connections": [
                        {
                            "id": "fake",
                            "name": "Fake",
                            "protocol": "openai",
                            "base_url": f"http://127.0.0.1:{llm_port}/v1",
                            "api_key": "x",
                            "models": [{"model_name": "fake", "context_window_k": 128}],
                        }
                    ]
                }
            )
        )
        self.model_id = "fake/fake"
        self.proc: subprocess.Popen | None = None
        self.sandbox: dict = {}

    @property
    def db(self) -> Path:
        return self.data_dir / ".cosir" / "storage" / "app.sqlite3"

    def start(self) -> None:
        """起后端并等 ``/health``，再等沙箱探测落定（之后建的会话才有确定的默认终端权限，避开缺陷 B1）。"""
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
        # 跨 start/stop 持有：后端进程活多久，控制台日志文件就开多久，stop 时关闭。
        console = self.data_dir / f"backend-{int(time.time() * 1000)}.log"
        self.console = open(console, "w")  # noqa: SIM115
        self.proc = subprocess.Popen(
            [PY, "-m", "app"],
            cwd=BACKEND_DIR,
            env=env,
            stdin=subprocess.PIPE,
            stdout=self.console,
            stderr=subprocess.STDOUT,
        )
        _wait_http(f"{self.base}/health", timeout=60)
        with self.client() as c:
            self.sandbox = c.get("/terminal/sandbox", timeout=60).json()

    @property
    def sandbox_supported(self) -> bool:
        return self.sandbox.get("status") == "supported"

    def stop(self) -> int:
        """关掉存活管道，等它自己优雅退出（宿主的正常退出路径）；已停过时直接返回上次的退出码。"""
        assert self.proc is not None
        if self.proc.returncode is None:
            self.proc.stdin.close()
            self.proc.wait(30)
            self.console.close()
        return self.proc.returncode

    def client(self) -> httpx.Client:
        return httpx.Client(base_url=self.base, headers={"X-Cosir-Capability": TOKEN}, timeout=30)

    def error_lines(self) -> list[str]:
        """控制台日志里的 ERROR / Traceback 行，加结构化日志里 level 为 ERROR 的行。"""
        out = []
        for f in sorted(self.data_dir.glob("backend-*.log")):
            out += [
                ln
                for ln in f.read_text(errors="replace").splitlines()
                if "Traceback" in ln or " ERROR" in ln
            ]
        for f in sorted((self.data_dir / ".cosir" / "logs").glob("backend-*.log")):
            out += [
                ln
                for ln in f.read_text(errors="replace").splitlines()
                if '"level": "ERROR"' in ln or "Traceback" in ln
            ]
        return out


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
        """取工作区的未开始会话；每个工作区只有一个，上一个建出首个 Run 后这里拿到的才是新的。

        「发送返回 200」不等于 Run 已建：发送只在闸门内判定并入队，Run 由 Session 的 actor 随后建立，这段窗口里
        再取拿到的仍是同一个会话。连着开几个会话时用 ``start_session``。
        """
        r = self.c.put(f"/workspaces/{workspace_id}/unstarted-session")
        r.raise_for_status()
        return r.json()["session_id"]

    def start_session(self, workspace_id: int, text: str, timeout: float = 10) -> int:
        """取未开始的会话、发首条消息，等它的首个 Run 建立（之后再取就是新会话）。"""
        sid = self.session(workspace_id)
        r = self.send(sid, text)
        assert r.status_code == 200, r.text
        deadline = time.monotonic() + timeout
        while self.cold_state(sid).get("activity") is None:
            assert time.monotonic() < deadline, f"session {sid} 的首个 Run 没有建立"
            time.sleep(0.05)
        return sid

    def send(self, sid: int, text: str, queue: bool = False) -> httpx.Response:
        return self.c.post(
            f"/sessions/{sid}/messages",
            json={
                "message": {"role": "user", "parts": [{"type": "text", "text": text}]},
                "modelConfigId": self.b.model_id,
                "queue": queue,
                "clientMessageId": uuid.uuid4().hex,
            },
        )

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
        from app.assistant_transport.state.conversation_state_mutation import (
            ConversationStateMutation,
        )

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
                        self.errors.append(
                            f"unexpected frame {frame['kind']} {frame.get('resyncReason')}"
                        )
                        continue
                    self.frames += 1
                    for m in frame["mutations"]:
                        if m["kind"] == "append-text":
                            self.appends += 1
                        self._mutation(m["kind"], tuple(m["path"]), m["value"]).apply_to(self.state)
        except Exception as exc:  # 订阅线程的任何异常都记进 errors，由 wait 抛出
            if not self._stop.is_set():
                self.errors.append(repr(exc))
        finally:
            client.close()

    def status(self) -> str | None:
        activity = (self.state or {}).get("activity")
        return activity["status"] if activity else None

    def texts(self) -> str:
        return json.dumps((self.state or {}).get("messages", []), ensure_ascii=False)

    def wait(self, predicate, timeout: float = 30, what: str = "") -> None:
        deadline = time.monotonic() + timeout
        while not predicate(self):
            assert not self.errors, self.errors
            assert time.monotonic() < deadline, f"timeout waiting {what}: status={self.status()}"
            time.sleep(0.05)

    def wait_settled(self, timeout: float = 30) -> None:
        self.wait(lambda m: m.status() not in (None, "running", "suspended"), timeout, "settled")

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
        return {
            "n": len(lat),
            "max_ms": round(max(lat) * 1000),
            "p99_ms": round(statistics.quantiles(lat, n=100)[98] * 1000),
        }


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
        except Exception:  # noqa: S110 —— 后端停止时连接断开属预期，latest 停在最后值
            pass

    def close(self) -> None:
        self._stop.set()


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

    threading.Thread(target=hold, daemon=True).start()
    time.sleep(0.05)
    try:
        yield
    finally:
        done.wait(seconds + 10)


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
