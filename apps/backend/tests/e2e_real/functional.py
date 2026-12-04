"""E1 功能场景：真实后端进程 + 真实 Terminal Worker + 假模型，经 HTTP / SSE 驱动对话全链路。

S1 工具调用全链路、S2 实时与冷重建一致、S3 委派汇报、S4 中途停止、S5 终端审批与插话取代批准、S6 附件、
S7 三会话并发、S8 优雅退出后重启冷重建一致。S5 依赖终端沙箱：本机确定不支持时改为核对降级（切请求批准被拒）。
"""

from __future__ import annotations

import concurrent.futures as cf
import io
import json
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
            _approval(rec, api, ws, feed, backend)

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
    finally:
        feed.close()
        backend.stop()
        llm.stop()


def _approval(rec: CaseRecorder, api: Api, ws: int, feed: Feed, backend: Backend) -> None:
    sid = api.session(ws)
    m = Mirror(api, sid)
    r = api.c.post(f"/sessions/{sid}/terminal-permission", json={"mode": "request_approval"})
    if not backend.sandbox_supported:
        rec.check(
            "E1.S5",
            "沙箱不支持：切请求批准被拒 409",
            r.status_code == 409,
            f"{r.status_code} {r.text[:200]}",
        )
        rec.mark("E1.S5", "终端审批与插话取代批准", "skip", f"本机沙箱不支持：{backend.sandbox}")
        m.close()
        return
    rec.check("E1.S5", "切到请求批准", r.status_code == 200, r.text[:100])
    api.send(sid, "approve")
    m.wait(lambda m: m.state["terminal"]["approvals"], 20, "approval card")
    approval = m.state["terminal"]["approvals"][0]
    time.sleep(0.3)
    fs = feed.latest.get(sid, {})
    rec.check("E1.S5", "审批卡进快照、推送里待审批 = 1", fs.get("awaitingApprovals") == 1, fs)
    r = api.c.post(
        f"/sessions/{sid}/terminal-approvals/{approval['id']}/decision",
        json={"decision": "approve"},
    )
    m.wait_settled(20)
    rec.check(
        "E1.S5",
        "批准后命令在沙箱内真实执行",
        "approved-ran" in m.texts() and m.status() == "completed",
        r.status_code,
    )
    m.wait(lambda m: not m.state["terminal"]["approvals"], 5, "card gone")
    time.sleep(0.3)
    rec.check(
        "E1.S5",
        "批准后卡片消失、待审批归零",
        feed.latest.get(sid, {}).get("awaitingApprovals") == 0,
        feed.latest.get(sid),
    )
    api.send(sid, "approve")
    m.wait(lambda m: m.state["terminal"]["approvals"], 20, "approval card 2")
    api.send(sid, "say:2")
    m.wait(lambda m: not m.state["terminal"]["approvals"], 10, "card superseded")
    time.sleep(0.5)
    rec.check(
        "E1.S5",
        "插话取代批准：卡片消失、推送待审批归零",
        feed.latest.get(sid, {}).get("awaitingApprovals") == 0,
        feed.latest.get(sid),
    )
    m.wait_settled(20)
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
