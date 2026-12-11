"""E1 功能场景：真实后端进程 + 真实 Terminal Worker + 假模型，经 HTTP / SSE 驱动对话全链路。

S1 工具调用全链路、S2 实时与冷重建一致、S3 委派汇报、S4 中途停止、S5 终端审批（含子 Agent 拒绝、大量会话同时等待）、
S6 附件、S7 三会话并发、S8 优雅退出后重启冷重建一致、审批仍可批准。
S5 依赖终端沙箱：本机确定不支持时改为核对降级（切请求批准被拒）。
"""

from __future__ import annotations

import concurrent.futures as cf
import io
import json
import os
import time
from pathlib import Path

from case_report import CaseRecorder
from harness import Api, Backend, FakeLLM, Feed, Mirror
from state_diff import comparable, first_diff


def run(rec: CaseRecorder, root: Path) -> None:
    llm = FakeLLM(root)
    backend = Backend(root / "data", llm.port)
    rec.watch(backend)
    backend.start()
    api = Api(backend)
    ws = api.workspace(root / "ws")
    feed = Feed(api)
    ctx: dict = {}

    def run_to_settle(sid: int, text: str, m: Mirror, timeout: float = 30) -> None:
        before = len(m.state["messages"])
        r = api.send(sid, text)
        assert r.status_code == 200, r.text
        m.wait(
            lambda m: len(m.state["messages"]) > before and m.status() is not None, 10, "started"
        )
        m.wait_settled(timeout)

    try:
        with rec.guard("E1.S1", "工具调用全链路"):
            sid = ctx["sid"] = api.session(ws)
            m = Mirror(api, sid)
            run_to_settle(sid, "tool", m)
            rec.check(
                "E1.S1", "工具调用跑通并落定 completed", m.status() == "completed", m.status()
            )
            rec.check("E1.S1", "真实 Worker 输出进卡片", "hello-from-worker" in m.texts())
            rec.check("E1.S1", "最终回复", "tool done" in m.texts())
            rec.check("E1.S1", "有逐帧追加（流式投影按帧到达）", m.frames > 5, f"frames={m.frames}")
            time.sleep(0.5)
            cold = ctx["s1_cold"] = api.cold_state(sid)
            rec.check(
                "E1.S2",
                "SSE 实时镜像与冷重建一致",
                comparable(m.state) == comparable(cold),
                first_diff(comparable(m.state), comparable(cold)),
            )
            m.close()

        with rec.guard("E1.S3", "委派汇报"):
            sid3 = api.session(ws)
            m3 = Mirror(api, sid3)
            api.send(sid3, "delegate")
            m3.wait(lambda m: "parent saw report" in m.texts(), 40, "parent saw report")
            m3.wait_settled()
            rec.check("E1.S3", "委派→汇报→父续跑完成", m3.status() == "completed", m3.status())
            board = m3.state.get("background", {}).get("tasks", [])
            rec.check(
                "E1.S3",
                "看板上有子会话条目",
                any(t.get("kind") == "session" for t in board),
                len(board),
            )
            time.sleep(0.5)
            cold = api.cold_state(sid3)
            rec.check(
                "E1.S3",
                "镜像与冷重建一致",
                comparable(m3.state) == comparable(cold),
                first_diff(comparable(m3.state), comparable(cold)),
            )
            m3.close()

        with rec.guard("E1.S4", "流式中途停止"):
            sid4 = api.session(ws)
            m4 = Mirror(api, sid4)
            api.send(sid4, "slow")
            m4.wait(lambda m: m.appends >= 3, 15, "streaming")
            r = api.c.post(f"/sessions/{sid4}/cancel")
            m4.wait_settled(15)
            rec.check(
                "E1.S4",
                "停止后 Run 为 cancelled",
                m4.status() == "cancelled",
                f"{r.status_code} {m4.status()}",
            )
            partial = m4.texts()
            rec.check(
                "E1.S4", "保留了部分正文、没有跑完", "s0" in partial and "s399" not in partial
            )
            time.sleep(0.5)
            cold = api.cold_state(sid4)
            rec.check(
                "E1.S4",
                "镜像与冷重建一致",
                comparable(m4.state) == comparable(cold),
                first_diff(comparable(m4.state), comparable(cold)),
            )
            m4.close()

        with rec.guard("E1.S5", "终端审批"):
            _approval(rec, api, ws, root, feed, backend)

        with rec.guard("E1.S6", "附件上传"):
            _attachments(rec, api, ws, root)

        with rec.guard("E1.S7", "三会话并发"):
            mirrors = []
            for _ in range(3):
                mirrors.append(Mirror(api, api.start_session(ws, "say:30")))
            for mm in mirrors:
                mm.wait(
                    lambda m: m.status() == "completed" and "w29" in m.texts(),
                    30,
                    "concurrent done",
                )
            time.sleep(0.5)
            diffs = [
                first_diff(comparable(mm.state), comparable(api.cold_state(mm.sid)))
                for mm in mirrors
            ]
            rec.check(
                "E1.S7", "三个会话并发流式都完成、各自镜像与冷重建一致", not any(diffs), diffs
            )
            for mm in mirrors:
                mm.close()

        with rec.guard("E1.S8", "优雅退出与重启"):
            held = root / "held-over-restart"
            held_sid = api.session(ws) if backend.sandbox_supported else None
            if held_sid is not None:
                api.c.post(
                    f"/sessions/{held_sid}/terminal-permission", json={"mode": "request_approval"}
                )
                before = Mirror(api, held_sid)
                api.send(held_sid, f"escalate:{held}")
                before.wait(lambda m: _held(m), 20, "card before restart")
                before.close()
            feed.close()
            code = backend.stop()
            boot = json.loads(backend.boot.read_text())
            rec.check(
                "E1.S8",
                "关闭存活管道后优雅退出、启动状态 stopped",
                code == 0 and boot.get("phase") == "stopped",
                (code, boot),
            )
            backend.start()
            boot = json.loads(backend.boot.read_text())
            rec.check("E1.S8", "重启后启动状态 ready", boot.get("phase") == "ready", boot)
            api = Api(backend)
            after = api.cold_state(ctx["sid"])
            # 实时投影与冷重建同源：重启前的工作副本与重启后的冷重建逐字段相等，含耗时。
            rec.check(
                "E1.S8",
                "重启后冷重建与重启前逐字段一致（含 durationMs）",
                after["messages"] == ctx["s1_cold"]["messages"],
                first_diff(ctx["s1_cold"]["messages"], after["messages"]),
            )
            m9 = Mirror(api, ctx["sid"])
            run_to_settle(ctx["sid"], "say:3", m9)
            rec.check(
                "E1.S8",
                "重启后同一会话还能继续跑",
                m9.status() == "completed" and "w2" in m9.texts(),
            )
            m9.close()
            if held_sid is not None:
                _approval_survives_restart(rec, api, held_sid, held)
    finally:
        feed.close()
        backend.stop()
        llm.stop()


def _held(m: Mirror) -> list[dict]:
    """页面上停在审批上的调用。"""
    parts = [part for message in m.state["messages"] for part in message["parts"]]
    return [part for part in parts if part["type"] == "tool-call" and part["awaitingUser"]]


def _calls(m: Mirror) -> list[str]:
    parts = [part for message in m.state["messages"] for part in message["parts"]]
    return [part["status"] for part in parts if part["type"] == "tool-call"]


def _approval(
    rec: CaseRecorder, api: Api, ws: int, root: Path, feed: Feed, backend: Backend
) -> None:
    def ask(command: str) -> tuple[int, Mirror]:
        sid = api.session(ws)
        mirror = Mirror(api, sid)
        r = api.c.post(f"/sessions/{sid}/terminal-permission", json={"mode": "request_approval"})
        assert r.status_code == 200, r.text
        api.send(sid, command)
        # 同一工作区只有一个未开始的会话：Run 开出之后，下一次取到的才是另一个。
        mirror.wait(lambda m: m.status() is not None, 20, "run started")
        return sid, mirror

    def decide(sid: int, mirror: Mirror, decision: str):
        path = f"/sessions/{sid}/tool-calls/{_held(mirror)[0]['toolCallId']}/decision"
        return api.c.post(path, json={"decision": decision}, timeout=10)

    def lines(path: Path) -> int:
        return len(path.read_text().splitlines()) if path.exists() else 0

    if not backend.sandbox_supported:
        sid = api.session(ws)
        r = api.c.post(f"/sessions/{sid}/terminal-permission", json={"mode": "request_approval"})
        detail = f"{r.status_code} {r.text[:200]}"
        rec.check("E1.S5", "沙箱不支持：切请求批准被拒 409", r.status_code == 409, detail)
        rec.mark("E1.S5", "终端审批", "skip", f"本机沙箱不支持：{backend.sandbox}")
        return

    # 写到工作区外的标记文件：数行数就知道命令真正执行了几次。
    outside = root / "outside"
    outside.mkdir()

    ran = outside / "approved"
    sid, m = ask(f"escalate:{ran}")
    m.wait(lambda m: _held(m), 20, "approval card")
    time.sleep(0.3)
    fs = feed.latest.get(sid, {})
    rec.check(
        "E1.S5",
        "等审批时 Run 挂起、推送里待处理 = 1",
        fs.get("awaitingDecisions") == 1 and m.status() == "suspended",
        fs,
    )
    rec.check("E1.S5", "批准前不执行", lines(ran) == 0)
    r = decide(sid, m, "approve")
    m.wait(lambda m: m.status() == "completed", 20, "approved run")
    time.sleep(0.3)
    rec.check(
        "E1.S5",
        "批准后在沙箱内恰好执行一次",
        r.status_code == 200 and lines(ran) == 1,
        f"{r.status_code} {lines(ran)}",
    )
    rec.check(
        "E1.S5",
        "待处理归零",
        feed.latest.get(sid, {}).get("awaitingDecisions") == 0,
        feed.latest.get(sid),
    )
    cold = api.cold_state(sid)
    same = comparable(m.state) == comparable(cold)
    rec.check(
        "E1.S5", "审批全程实时与冷重建一致", same, first_diff(comparable(m.state), comparable(cold))
    )
    m.close()

    for name, act in (
        ("rejected", lambda s, mm: decide(s, mm, "reject")),
        ("superseded", lambda s, _m: api.send(s, "say:2")),
    ):
        path = outside / name
        sid, m = ask(f"escalate:{path}")
        m.wait(lambda m: _held(m), 20, name)
        act(sid, m)
        m.wait(lambda m: m.status() == "completed" and not _held(m), 20, name)
        rec.check("E1.S5", f"{name}：不执行、卡片落定", lines(path) == 0, _calls(m))
        m.close()

    # 子 Agent 不能申请审批：不出卡片、命令不执行，上级照常收到汇报。
    path = outside / "child"
    sid, m = ask(f"escalate-child:{path}")
    m.wait(
        lambda m: m.status() == "completed" and "child refused" in m.texts(), 30, "child refused"
    )
    rec.check("E1.S5", "子 Agent 越权被拒、写进汇报", lines(path) == 0 and not _held(m), _calls(m))
    m.close()

    # 等审批不占线程：数量超过默认线程池，第一个仍能马上处理。
    count = min(32, (os.cpu_count() or 1) + 4) + 2
    waiting = [ask(f"escalate:{outside / f'many-{i}'}") for i in range(count)]
    for _, mirror in waiting:
        mirror.wait(lambda m: _held(m), 30, "many approvals")
    sid, m = waiting[0]
    started = time.monotonic()
    decide(sid, m, "approve")
    m.wait(lambda m: m.status() == "completed", 10, "first of many")
    rec.check(
        "E1.S5",
        f"{count} 个会话同时等审批时仍立即处理",
        lines(outside / "many-0") == 1,
        f"{time.monotonic() - started:.2f}s",
    )
    for _, mirror in waiting:
        mirror.close()


def _approval_survives_restart(rec: CaseRecorder, api: Api, sid: int, ran: Path) -> None:
    """重启前停在审批上的命令：卡片还在，批准后执行一次。"""
    m = Mirror(api, sid)
    m.wait(lambda m: _held(m), 20, "card after restart")
    before = ran.exists()
    api.c.post(
        f"/sessions/{sid}/tool-calls/{_held(m)[0]['toolCallId']}/decision",
        json={"decision": "approve"},
    )
    m.wait(lambda m: m.status() == "completed", 20, "approved after restart")
    once = ran.exists() and len(ran.read_text().splitlines()) == 1
    rec.check("E1.S8", "重启后审批卡还在，批准后执行一次", not before and once, _calls(m))
    m.close()


def _attachments(rec: CaseRecorder, api: Api, ws: int, root: Path) -> None:
    from PIL import Image

    def png(size: int, seed: int) -> bytes:
        buf = io.BytesIO()
        Image.effect_noise((size, size), 60 + seed).convert("RGB").save(buf, "PNG")
        return buf.getvalue()

    def upload(data: bytes, name: str = "a.png", ctype: str = "image/png"):
        return api.c.post(f"/workspaces/{ws}/attachments", files={"file": (name, data, ctype)})

    image = png(600, 1)
    first = upload(image)
    again = upload(image, "renamed.png")
    rec.check("E1.S6", "上传成功", first.status_code == 200, first.text[:120])
    rec.check("E1.S6", "相同内容去重为同一 id", first.json().get("id") == again.json().get("id"))
    bad = upload(b"not an image", "x.png")
    rec.check("E1.S6", "非图片被拒", bad.status_code >= 400, bad.status_code)
    with cf.ThreadPoolExecutor(4) as pool:
        codes = list(pool.map(lambda i: upload(png(800, 10 + i)).status_code, range(4)))
    rec.check("E1.S6", "并发 4 个上传都成功", codes == [200] * 4, codes)
    files = list((root / "ws" / ".cosir" / "Attachment").glob("*"))
    rec.check(
        "E1.S6",
        "临时文件都已清掉",
        not [f for f in files if f.name.endswith(".part")],
        [f.name for f in files],
    )
