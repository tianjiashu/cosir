"""三会话并发流式的重复探测：反复跑 E1.S7 的场景，统计实时镜像与冷重建不一致的次数（偶发时序问题用）。

轮数取 ``COSIR_E2E_ROUNDS``（默认 5）；每轮一条结果，``evidence`` 带出不一致会话的第一处差异。
"""

from __future__ import annotations

import os
import time
from pathlib import Path

from case_report import CaseRecorder
from harness import Api, Backend, FakeLLM, Mirror
from state_diff import first_diff


def run(rec: CaseRecorder, root: Path) -> None:
    llm = FakeLLM(root)
    backend = Backend(root / "data", llm.port)
    rec.watch(backend)
    backend.start()
    api = Api(backend)
    ws = api.workspace(root / "ws")
    try:
        for rnd in range(int(os.environ.get("COSIR_E2E_ROUNDS", "5"))):
            with rec.guard(f"S7R#{rnd}", "三会话并发流式"):
                mirrors = []
                for _ in range(3):
                    mirrors.append(Mirror(api, api.start_session(ws, "say:30")))
                for mm in mirrors:
                    mm.wait(
                        lambda m: m.status() == "completed" and "w29" in m.texts(),
                        40,
                        "concurrent done",
                    )
                time.sleep(0.5)
                diffs = {}
                for mm in mirrors:
                    d = first_diff(mm.state["messages"], api.cold_state(mm.sid)["messages"])
                    if d:
                        diffs[mm.sid] = f"frames={mm.frames} {d[:200]}"
                    mm.close()
                rec.check(f"S7R#{rnd}", "三会话并发流式：镜像与冷重建一致", not diffs, diffs)
    finally:
        backend.stop()
        llm.stop()
