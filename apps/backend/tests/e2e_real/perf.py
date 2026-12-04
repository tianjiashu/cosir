"""E6 事件循环响应性基线：一组场景跑在真实后端上，量 ``/health`` 心跳延迟（只记录、不设门槛）。

``SLOW_SQL_MS`` 设了时改跑「慢存储」变体：经 ``slowsql/sitecustomize.py`` 给后端每条 SQL 加固定延迟。
每个场景一条结果：``verdict`` 只看场景本身是否跑通，心跳的 n / p99 / max 放在 ``evidence`` 里供对照。
"""

from __future__ import annotations

import io
import json
import os
import time
from pathlib import Path

from case_report import CaseRecorder
from harness import HERE, Api, Backend, FakeLLM, Heartbeat, Mirror, write_lock_bursts

_DONE = ("completed", "failed", "cancelled")


def run(rec: CaseRecorder, root: Path) -> None:
    llm = FakeLLM(root)
    slow = os.environ.get("SLOW_SQL_MS")
    extra = {"SLOW_SQL_MS": slow, "PYTHONPATH": str(HERE / "slowsql")} if slow else {}
    backend = Backend(root / "data", llm.port, extra)
    rec.watch(backend)
    backend.start()
    api = Api(backend)
    ws = api.workspace(root / "ws")

    def scenario(case_id: str, name: str, body, ok) -> None:
        with rec.guard(case_id, name):
            hb = Heartbeat(backend)
            time.sleep(0.3)
            t0 = time.monotonic()
            outcome = body()
            stats = {**hb.stop(), "outcome": outcome, "elapsed_s": round(time.monotonic() - t0, 2)}
            rec.check(case_id, name, ok(outcome), json.dumps(stats, ensure_ascii=False))

    def plain_run(text: str) -> str:
        sid = api.session(ws)
        m = Mirror(api, sid)
        api.send(sid, text)
        m.wait(lambda m: m.status() in _DONE and len(m.state["messages"]) >= 2, 60, "settle")
        m.close()
        return m.status()

    def completed(outcome) -> bool:
        return outcome == "completed"

    try:
        # P0 对照：无竞争；跑两次，区分进程里第一个 Run 的一次性开销
        scenario("E6.P0a", "无竞争流式（进程内首个 Run）", lambda: plain_run("say:40"), completed)
        scenario("E6.P0b", "无竞争流式（第二个 Run）", lambda: plain_run("say:40"), completed)
        if slow:
            for i in range(3):
                scenario(
                    f"E6.P4#{i}",
                    f"慢存储下完整 Run（每条 SQL +{slow}ms）",
                    lambda: plain_run("tool"),
                    completed,
                )
            return
        for i in range(3):

            def p1():
                with write_lock_bursts(backend.db):
                    return plain_run("tool")

            scenario(f"E6.P1#{i}", "写锁脉冲下完整 Run", p1, completed)

        def p2():
            with write_lock_bursts(backend.db):
                sids = [api.start_session(ws, "tool") for _ in range(3)]
                deadline = time.monotonic() + 90
                states: list = []
                while time.monotonic() < deadline:
                    states = [(api.cold_state(s)["activity"] or {}).get("status") for s in sids]
                    if all(st in _DONE for st in states):
                        break
                    time.sleep(0.3)
                return states

        scenario("E6.P2", "写锁脉冲下三会话并发", p2, lambda s: s == ["completed"] * 3)

        # P3 上传一张大图：解码与规范化是 CPU 活
        from PIL import Image

        buf = io.BytesIO()
        Image.linear_gradient("L").resize((8000, 8000)).convert("RGB").save(buf, "JPEG", quality=90)
        data = buf.getvalue()
        for i in range(3):
            scenario(
                f"E6.P3#{i}",
                f"上传 8000x8000 JPEG（{len(data) // 1024}KB）",
                lambda: api.c.post(
                    f"/workspaces/{ws}/attachments",
                    files={"file": (f"big{i}.jpg", data, "image/jpeg")},  # noqa: B023 —— 当场调用
                ).status_code,
                lambda code: code == 200,
            )
    finally:
        backend.stop()
        llm.stop()
