"""功能场景：真实后端进程 + 真实 Terminal Worker + 假模型，经 HTTP / SSE 驱动。用法：python functional.py <后端代码目录>"""

from __future__ import annotations

import concurrent.futures as cf
import io
import json
import sys
import tempfile
import threading
import time
from pathlib import Path

from harness import Api, Backend, FakeLLM, Feed, Mirror, check

code_dir = Path(sys.argv[1])
root = Path(tempfile.mkdtemp(prefix="cosir-func-"))
llm = FakeLLM(root)
backend = Backend(code_dir, root / "data", llm.port)
backend.start()
api = Api(backend)
ws = api.workspace(root / "ws")
results: list[bool] = []


def new_session() -> int:
    # 未开始的会话每个工作区只有一个：先发一条让它成为普通会话，再取新的。
    return api.session(ws)


def texts(state: dict) -> str:
    return json.dumps(state["messages"], ensure_ascii=False)


def _first_diff(a, b, path=""):
    if type(a) is not type(b):
        return f"{path}: {a!r} | {b!r}"
    if isinstance(a, dict):
        for k in sorted(set(a) | set(b)):
            d = _first_diff(a.get(k), b.get(k), f"{path}.{k}")
            if d:
                return d
    elif isinstance(a, list):
        if len(a) != len(b):
            return f"{path}: len {len(a)} | {len(b)}"
        for i, (x, y) in enumerate(zip(a, b)):
            d = _first_diff(x, y, f"{path}[{i}]")
            if d:
                return d
    elif a != b:
        return f"{path}: {a!r} | {b!r}"
    return ""


def comparable(state: dict) -> dict:
    """实时镜像与冷重建应一致的部分：消息与 Run 结局（去掉瞬时的模型阶段与耗时）。"""
    messages = json.loads(json.dumps(state["messages"]))
    for m in messages:
        if m.get("outcome"):
            m["outcome"].pop("durationMs", None)
    activity = dict(state.get("activity") or {})
    activity.pop("modelActivity", None)
    return {"messages": messages, "status": activity.get("status"), "title": state.get("title")}


def run_to_settle(sid: int, text: str, m: Mirror, timeout: float = 30) -> None:
    before = len(m.state["messages"])
    r = api.send(sid, text)
    assert r.status_code == 200, r.text
    m.wait(lambda m: len(m.state["messages"]) > before and m.status() in ("running", "suspended", "completed", "failed", "cancelled"), 10, "started")
    m.wait_settled(timeout)


feed = Feed(api)
try:
    # S1 完整 Run：流式正文 → execute_terminal（真实 Worker）→ observe → 最终回复
    sid = new_session()
    m = Mirror(api, sid)
    run_to_settle(sid, "tool", m)
    results.append(check("S1 工具调用跑通并落定 completed", m.status() == "completed", m.status()))
    results.append(check("S1 真实 Worker 输出进卡片", "hello-from-worker" in texts(m.state)))
    results.append(check("S1 最终回复", "tool done" in texts(m.state)))
    results.append(check("S1 有逐帧追加（流式投影在线程里仍按帧到达）", m.frames > 5, f"frames={m.frames}"))

    # S2 实时镜像 == 冷重建
    time.sleep(0.5)
    cold = api.cold_state(sid)
    results.append(check("S2 SSE 实时镜像与冷重建一致", comparable(m.state) == comparable(cold)))
    s1_cold = cold
    m.close()

    # S3 委派：子会话汇报回父，父开新 Run 答复
    sid3 = new_session()
    m3 = Mirror(api, sid3)
    api.send(sid3, "delegate")
    m3.wait(lambda m: "parent saw report" in texts(m.state), 40, "parent saw report")
    m3.wait_settled()
    results.append(check("S3 委派→汇报→父续跑完成", m3.status() == "completed" and "parent saw report" in texts(m3.state)))
    board = m3.state.get("background", {}).get("tasks", [])
    results.append(check("S3 看板上有子会话条目", any(t.get("kind") == "session" for t in board), len(board)))
    time.sleep(0.5)
    results.append(check("S3 镜像与冷重建一致", comparable(m3.state) == comparable(api.cold_state(sid3))))
    m3.close()

    # S4 流式中途停止
    sid4 = new_session()
    m4 = Mirror(api, sid4)
    api.send(sid4, "slow")
    m4.wait(lambda m: m.appends >= 3, 15, "streaming")
    r = api.c.post(f"/sessions/{sid4}/cancel")
    m4.wait_settled(15)
    results.append(check("S4 停止后 Run 为 cancelled", m4.status() == "cancelled", f"{r.status_code} {m4.status()}"))
    partial = texts(m4.state)
    results.append(check("S4 保留了部分正文、没有跑完", "s0" in partial and "s399" not in partial))
    time.sleep(0.5)
    results.append(check("S4 镜像与冷重建一致", comparable(m4.state) == comparable(api.cold_state(sid4))))
    m4.close()

    # S5 终端审批（登记表的通知线程 → 快照与状态推送）
    sid5 = new_session()
    m5 = Mirror(api, sid5)
    r = api.c.post(f"/sessions/{sid5}/terminal-permission", json={"mode": "request_approval"})
    results.append(check("S5 切到请求批准", r.status_code == 200, r.text[:100]))
    api.send(sid5, "approve")
    m5.wait(lambda m: m.state["terminal"]["approvals"], 20, "approval card")
    approval = m5.state["terminal"]["approvals"][0]
    time.sleep(0.3)
    fs = feed.latest.get(sid5, {})
    results.append(check("S5 审批卡进快照、推送里待审批 = 1", fs.get("awaitingApprovals") == 1, fs))
    r = api.c.post(f"/sessions/{sid5}/terminal-approvals/{approval['id']}/decision", json={"decision": "approve"})
    m5.wait_settled(20)
    results.append(check("S5 批准后命令在沙箱内真实执行", "approved-ran" in texts(m5.state) and m5.status() == "completed", r.status_code))
    m5.wait(lambda m: not m.state["terminal"]["approvals"], 5, "card gone")
    time.sleep(0.3)
    results.append(check("S5 批准后卡片消失、待审批归零", feed.latest.get(sid5, {}).get("awaitingApprovals") == 0, feed.latest.get(sid5)))
    # S5b 审批中用户插话：批准被取代
    api.send(sid5, "approve")
    m5.wait(lambda m: m.state["terminal"]["approvals"], 20, "approval card 2")
    api.send(sid5, "say:2")
    m5.wait(lambda m: not m.state["terminal"]["approvals"], 10, "card superseded")
    time.sleep(0.5)
    results.append(check("S5b 插话取代批准：卡片消失、推送待审批归零", feed.latest.get(sid5, {}).get("awaitingApprovals") == 0, feed.latest.get(sid5)))
    m5.wait_settled(20)
    m5.close()

    # S6 附件上传（同步路由 + 线程池）
    from PIL import Image

    def png(size: int, seed: int) -> bytes:
        img = Image.effect_noise((size, size), 60 + seed).convert("RGB")
        buf = io.BytesIO()
        img.save(buf, "PNG")
        return buf.getvalue()

    def upload(data: bytes, name: str = "a.png", ctype: str = "image/png"):
        return api.c.post(f"/workspaces/{ws}/attachments", files={"file": (name, data, ctype)})

    image = png(600, 1)
    first = upload(image)
    again = upload(image, "renamed.png")
    results.append(check("S6 上传成功", first.status_code == 200, first.text[:120]))
    results.append(check("S6 相同内容去重为同一 id", first.json().get("id") == again.json().get("id")))
    bad = upload(b"not an image", "x.png")
    results.append(check("S6 非图片被拒", bad.status_code >= 400, bad.status_code))
    with cf.ThreadPoolExecutor(4) as pool:
        codes = list(pool.map(lambda i: upload(png(800, 10 + i)).status_code, range(4)))
    results.append(check("S6 并发 4 个上传都成功", codes == [200] * 4, codes))
    files = list((root / "ws" / ".cosir" / "Attachment").glob("*"))
    results.append(check("S6 临时文件都已清掉", not [f for f in files if f.name.endswith(".part")], [f.name for f in files]))

    # S7 并发：三个会话同时流式
    mirrors = []
    for _ in range(3):
        s = new_session()
        mirrors.append(Mirror(api, s))
        api.send(s, "say:30")
    for mm in mirrors:
        mm.wait(lambda m: m.status() == "completed" and "w29" in texts(m.state), 30, "concurrent done")
    time.sleep(0.5)
    diffs = []
    for mm in mirrors:
        warm = api.cold_state(mm.sid)
        d = _first_diff(comparable(mm.state), comparable(warm))
        diffs.append(d)
        if d:
            for name, msgs in (("live", mm.state["messages"]), ("warm", warm["messages"])):
                print("   S7", mm.sid, name, json.dumps([(m["role"], [(p["type"], p.get("text", "")[-30:], p.get("status"), p.get("sourceSequence")) for p in m["parts"]]) for m in msgs], ensure_ascii=False)[:900])
    results.append(check("S7 三个会话并发流式都完成、各自镜像与冷重建一致", not any(diffs), diffs))
    for mm in mirrors:
        mm.close()

    # S8 重启：优雅退出写 stopped；重启后冷重建与重启前一致
    feed.close()
    code = backend.stop()
    boot = json.loads(backend.boot.read_text())
    results.append(check("S8 关闭存活管道后优雅退出、启动状态 stopped", code == 0 and boot.get("phase") == "stopped", (code, boot)))
    backend.start()
    boot = json.loads(backend.boot.read_text())
    results.append(check("S8 重启后启动状态 ready", boot.get("phase") == "ready", boot))
    api = Api(backend)
    after = api.cold_state(sid)
    # 实时投影与冷重建同源：重启前的工作副本（实时投影维护）与重启后的冷重建逐字段相等，含耗时。
    results.append(check("S8 重启后冷重建与重启前逐字段一致（含 durationMs、finalReply 等）",
                         after["messages"] == s1_cold["messages"], _first_diff(s1_cold["messages"], after["messages"])))
    m9 = Mirror(api, sid)
    run_to_settle(sid, "say:3", m9)
    results.append(check("S8 重启后同一会话还能继续跑", m9.status() == "completed" and "w2" in texts(m9.state)))
    m9.close()
finally:
    try:
        backend.stop()
    except Exception:  # noqa: BLE001
        pass
    llm.stop()
    log = sorted((root / "data").glob("backend-*.log"))
    errors = [line for f in log for line in f.read_text().splitlines() if "Traceback" in line or " ERROR" in line]
    print(f"后端日志里的 ERROR/Traceback 行数：{len(errors)}")
    for line in errors[:10]:
        print("   ", line[:200])
    print(f"\n{sum(results)}/{len(results)} 通过   数据目录：{root}")
