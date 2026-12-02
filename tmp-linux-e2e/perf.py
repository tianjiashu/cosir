"""事件循环响应性对照：同一组场景分别跑在「改动前」与「改动后」的后端上，量 /health 心跳延迟。

用法：python perf.py <后端代码目录> <标签>
"""

from __future__ import annotations

import io
import os
import json
import sys
import tempfile
import threading
import time
from pathlib import Path

from harness import Api, Backend, FakeLLM, Heartbeat, Mirror, write_lock_bursts

code_dir, label = Path(sys.argv[1]), sys.argv[2]
root = Path(tempfile.mkdtemp(prefix=f"cosir-perf-{label}-"))
llm = FakeLLM(root)
slow = os.environ.get("SLOW_SQL_MS")
extra = {"SLOW_SQL_MS": slow, "PYTHONPATH": str(Path(__file__).parent / "slowsql")} if slow else {}
backend = Backend(code_dir, root / "data", llm.port, extra)
backend.start()
api = Api(backend)
ws = api.workspace(root / "ws")
rows = []


def scenario(name: str, body) -> None:
    hb = Heartbeat(backend)
    time.sleep(0.3)
    t0 = time.monotonic()
    outcome = body()
    elapsed = round(time.monotonic() - t0, 2)
    stats = hb.stop()
    rows.append({"label": label, "scenario": name, **stats, "outcome": outcome, "elapsed_s": elapsed})
    print(json.dumps(rows[-1], ensure_ascii=False), flush=True)


def run_with_lock(text: str, lock_after, lock_seconds: float) -> str:
    sid = api.session(ws)
    m = Mirror(api, sid)
    api.send(sid, text)
    lock_after(m)
    with hold_write_lock(backend.db, lock_seconds):
        pass
    m.wait(lambda m: m.status() in ("completed", "failed", "cancelled"), 30, "settle")
    status = m.status()
    m.close()
    return status


try:
    def plain_run(text: str) -> str:
        sid = api.session(ws)
        m = Mirror(api, sid)
        api.send(sid, text)
        m.wait(lambda m: m.status() in ("completed", "failed", "cancelled") and len(m.state["messages"]) >= 2, 60, "settle")
        status = m.status()
        m.close()
        return status

    # P0 对照：无竞争；跑两次，区分进程里第一个 Run 的一次性开销
    scenario("P0 无竞争流式（进程内首个 Run）", lambda: plain_run("say:40"))
    scenario("P0 无竞争流式（第二个 Run）", lambda: plain_run("say:40"))
    if slow:
        for i in range(3):
            scenario(f"P4 慢存储下完整 Run（每条 SQL +{slow}ms）#{i}", lambda: plain_run("tool"))
        raise SystemExit(0)
    for i in range(3):
        # P1 写锁脉冲下的完整 Run：流式 + 真实工具 + 工具结果写入 + 落定
        def p1():
            with write_lock_bursts(backend.db):
                return plain_run("tool")
        scenario(f"P1 写锁脉冲下完整 Run #{i}", p1)
    # P2 写锁脉冲下三个会话并发
    def p2():
        with write_lock_bursts(backend.db):
            sids = []
            for _ in range(3):
                sid = api.session(ws)
                api.send(sid, "tool")
                sids.append(sid)
            deadline = time.monotonic() + 90
            while time.monotonic() < deadline:
                states = [(api.cold_state(s)["activity"] or {}).get("status") for s in sids]
                if all(st in ("completed", "failed", "cancelled") for st in states):
                    return states
                time.sleep(0.3)
            return states
    scenario("P2 写锁脉冲下三会话并发", p2)

    # P3 上传一张大图：解码与规范化是 CPU 活
    from PIL import Image

    img = Image.linear_gradient("L").resize((8000, 8000)).convert("RGB")
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=90)
    data = buf.getvalue()
    for i in range(3):
        scenario(f"P3 上传 8000x8000 JPEG({len(data) // 1024}KB) #{i}", lambda: api.c.post(
            f"/workspaces/{ws}/attachments", files={"file": (f"big{i}.jpg", data, "image/jpeg")}).status_code)
finally:
    backend.stop()
    llm.stop()
    (root / "perf.json").write_text(json.dumps(rows, ensure_ascii=False, indent=1))
    print("RESULT", root / "perf.json")
