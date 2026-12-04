"""E2 终端、沙箱与搜索链路：真实后端 + 真实 Terminal Worker + 假模型。

T1 超长输出落进会话临时目录、T2 后台命令在写锁竞争下回投、T3 沙箱日常写法（沙箱确定不支持时改为核对新会话
默认完全访问）、T4 停止持续 fork 的命令后不留孤儿（只在 Linux 跑：macOS 每用户进程数上限低，会拖累宿主）、
T5 灾难性正则不卡住、T6 往用户终端填命令；收尾核对有交互终端时仍能优雅退出、退出后无孤儿。
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path

from case_report import CaseRecorder
from harness import Api, Backend, FakeLLM, Mirror, write_lock_bursts
from process_scan import list_processes


def _leftovers() -> list[str]:
    """被测命令造出来的进程：跳号进程（argv 末尾是 forkmark）与循环起的 ``sleep 4``（测试外壳的命令行不会恰好是它）。"""
    return [
        f"{pid} {cmd[-80:]}"
        for pid, cmd in list_processes()
        if cmd.rstrip().endswith(" forkmark") or cmd.strip() == "sleep 4"
    ]


def _settled(m: Mirror) -> bool:
    return m.status() in ("completed", "failed", "cancelled") and len(m.state["messages"]) >= 2


def run(rec: CaseRecorder, root: Path) -> None:
    llm = FakeLLM(root)
    backend = Backend(root / "data", llm.port)
    rec.watch(backend)
    backend.start()
    api = Api(backend)
    wsroot = root / "ws"
    ws = api.workspace(wsroot)

    def start(text: str) -> tuple[int, Mirror]:
        sid = api.session(ws)
        m = Mirror(api, sid)
        r = api.send(sid, text)
        assert r.status_code == 200, r.text
        return sid, m

    def model_saw(fragment: str) -> list[str]:
        """假模型收到的请求里，最后一条消息含 fragment 的那些（看模型实际读到的工具结果）。"""
        return [req["last"][0] for req in llm.requests() if fragment in json.dumps(req["last"])]

    try:
        with rec.guard("E2.T1", "超长输出"):
            sid, m = start("bigout")
            m.wait(_settled, 30, "bigout")
            seen = model_saw("200000")
            scratch = root / "data" / ".cosir" / "scratch" / str(sid) / "tool-outputs"
            files = list(scratch.glob("*.txt")) if scratch.exists() else []
            rec.check("E2.T1", "超长输出：Run 完成", m.status() == "completed", m.status())
            rec.check(
                "E2.T1",
                "模型读到的是截断后的头尾，带全文位置",
                bool(seen) and "full output:" in seen[-1] and len(seen[-1]) < 60000,
                len(seen[-1]) if seen else None,
            )
            rec.check(
                "E2.T1",
                "全文写进会话临时目录、内容完整",
                len(files) == 1 and files[0].read_text().splitlines()[-1] == "200000",
                [f.name for f in files],
            )
            rec.check(
                "E2.T1",
                "工作区里没有 .cosir/tool-artifacts",
                not (wsroot / ".cosir" / "tool-artifacts").exists(),
            )
            m.close()

        with rec.guard("E2.T2", "后台命令回投"):
            with write_lock_bursts(backend.db):
                sid, m = start("bgcmd")
                m.wait(lambda m: "bg seen" in m.texts(), 40, "bg seen")
            m.wait(_settled, 20, "bg settle")
            rec.check(
                "E2.T2",
                "后台命令结论在写锁竞争下回投、Agent 被唤醒读到",
                bool(model_saw("bg-finished")) and "bg seen" in m.texts(),
            )
            board = m.state.get("background", {}).get("tasks", [])
            rec.check(
                "E2.T2",
                "后台卡片落定（看板没有还在跑的条目）",
                all(t.get("status") != "running" for t in board),
                [t.get("status") for t in board],
            )
            m.close()

        with rec.guard("E2.T3", "沙箱日常写法"):
            sid = api.session(ws)
            m = Mirror(api, sid)
            if backend.sandbox_supported:
                r = api.c.post(
                    f"/sessions/{sid}/terminal-permission", json={"mode": "request_approval"}
                )
                rec.check("E2.T3", "切到请求批准", r.status_code == 200, r.text[:200])
            else:
                mode = m.state["terminal"]["permissionMode"]
                rec.check(
                    "E2.T3",
                    "沙箱确定不支持：新会话默认完全访问",
                    mode == "full_access",
                    f"permissionMode={mode} sandbox={backend.sandbox}",
                )
            api.send(sid, "sandboxed")
            m.wait(lambda m: _settled(m) or m.state["terminal"]["approvals"], 30, "sandboxed")
            rec.check("E2.T3", "日常写法不需要审批", not m.state["terminal"]["approvals"])
            m.wait(_settled, 30, "sandboxed settle")
            rec.check(
                "E2.T3",
                "/dev/stderr、mktemp、pty 都成功",
                "sandbox-ok" in m.texts(),
                f"status={m.status()} sandbox={backend.sandbox.get('status')}",
            )
            m.close()

        if sys.platform.startswith("linux"):
            with rec.guard("E2.T4", "停止持续 fork 的命令"):
                sid, m = start("forkbomb")
                m.wait(
                    lambda m: "forkbomb" in m.texts() and "execute_terminal" in m.texts(),
                    20,
                    "fork running",
                )
                time.sleep(1.5)
                api.c.post(f"/sessions/{sid}/cancel")
                m.wait(_settled, 30, "fork stopped")
                time.sleep(1.0)
                leftovers = _leftovers()
                rec.check("E2.T4", "停止后 Run 为 cancelled", m.status() == "cancelled", m.status())
                rec.check("E2.T4", "持续 fork 的进程一个不剩", leftovers == [], leftovers[:10])
                log_text = "".join(f.read_text() for f in (root / "data").glob("backend-*.log"))
                rec.check("E2.T4", "后端没有报清理失败", "cleanup_failed" not in log_text)
                m.close()
        else:
            rec.mark(
                "E2.T4", "停止持续 fork 的命令", "skip", f"只在 Linux 跑（当前 {sys.platform}）"
            )

        with rec.guard("E2.T5", "灾难性正则"):
            (wsroot / "evil.txt").write_text("a" * 60000 + "b\n")
            t0 = time.monotonic()
            sid, m = start("regex")
            m.wait(_settled, 30, "regex")
            took = time.monotonic() - t0
            rec.check(
                "E2.T5",
                "(a+)+$ 在 6 万字符上不卡住",
                m.status() == "completed" and took < 10,
                f"{took:.1f}s",
            )
            m.close()

        with rec.guard("E2.T6", "往用户终端填命令"):
            sid, m = start("prefill")
            m.wait(_settled, 30, "prefill")
            sessions = m.state["terminal"]["sessions"]
            rec.check(
                "E2.T6",
                "新开了用户终端并填入命令（未执行）",
                len(sessions) == 1 and sessions[0].get("prefillPending") is True,
                [(s.get("status"), s.get("prefillPending")) for s in sessions],
            )
            rec.check("E2.T6", "模型知道填进去了、等用户回车", "tool done" in m.texts())
            m.close()
    finally:
        try:
            code = backend.stop()
            rec.check("E2.T*", "有交互终端时后端仍能优雅退出", code == 0, code)
        except Exception as exc:  # 退出失败本身就是要记录的结论
            rec.check("E2.T*", "有交互终端时后端仍能优雅退出", False, repr(exc))
        llm.stop()
        time.sleep(0.5)
        orphans = _leftovers()
        rec.check("E2.T*", "退出后没有孤儿进程", orphans == [], orphans[:10])
