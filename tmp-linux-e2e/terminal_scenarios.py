"""终端、沙箱与搜索链路：真实后端 + 真实 Terminal Worker + 假模型。用法：python terminal_scenarios.py <后端代码目录>"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path

def _leftovers():
    """被测命令造出来的进程：跳号进程（argv 末尾是 forkmark）与循环起的 sleep 4（排除测试脚本自己的外壳）。"""
    out = subprocess.run(["ps", "-axo", "pid=,command="], capture_output=True, text=True).stdout.splitlines()
    return [l.strip() for l in out if l.rstrip().endswith("_exit(0) forkmark") or l.split(None, 1)[1:] == ["sleep 4"]]


from harness import Api, Backend, FakeLLM, Mirror, check, write_lock_bursts

code_dir = Path(sys.argv[1])
root = Path(tempfile.mkdtemp(prefix="cosir-term-"))
llm = FakeLLM(root)
backend = Backend(code_dir, root / "data", llm.port)
backend.start()
api = Api(backend)
wsroot = root / "ws"
ws = api.workspace(wsroot)
results: list[bool] = []


def texts(state: dict) -> str:
    return json.dumps(state["messages"], ensure_ascii=False)


def settled(m: Mirror) -> bool:
    return m.status() in ("completed", "failed", "cancelled") and len(m.state["messages"]) >= 2


def start(text: str) -> tuple[int, Mirror]:
    sid = api.session(ws)
    m = Mirror(api, sid)
    r = api.send(sid, text)
    assert r.status_code == 200, r.text
    return sid, m


def model_saw(fragment: str) -> list[str]:
    """假模型收到的请求里，最后一条消息含 fragment 的那些（看模型实际读到的工具结果）。"""
    lines = llm.log.read_text().splitlines() if llm.log.exists() else []
    return [json.loads(l)["last"][0] for l in lines if fragment in l]


try:
    # T1（#3）超长输出：模型读到头尾 + 全文位置；全文写在会话临时目录、不在工作区
    sid, m = start("bigout")
    m.wait(settled, 30, "bigout")
    seen = model_saw("200000")
    scratch = root / "data" / ".cosir" / "scratch" / str(sid) / "tool-outputs"
    files = list(scratch.glob("*.txt")) if scratch.exists() else []
    results.append(check("T1 超长输出：Run 完成", m.status() == "completed", m.status()))
    results.append(check("T1 模型读到的是截断后的头尾，带全文位置", bool(seen) and "full output:" in seen[-1]
                         and len(seen[-1]) < 60000, len(seen[-1]) if seen else None))
    results.append(check("T1 全文写进会话临时目录、内容完整", len(files) == 1
                         and files[0].read_text().splitlines()[-1] == "200000", [f.name for f in files]))
    results.append(check("T1 工作区里没有 .cosir/tool-artifacts", not (wsroot / ".cosir" / "tool-artifacts").exists()))
    m.close()

    # T2（#7）后台命令：结论在写锁脉冲下照常回投，Agent 被唤醒读到结论；卡片落定
    with write_lock_bursts(backend.db):
        sid, m = start("bgcmd")
        m.wait(lambda m: "bg seen" in texts(m.state), 40, "bg seen")
    m.wait(settled, 20, "bg settle")
    results.append(check("T2 后台命令结论在写锁竞争下回投、Agent 被唤醒读到", "bg-finished" in " ".join(model_saw("bg-finished"))
                         and "bg seen" in texts(m.state)))
    board = m.state.get("background", {}).get("tasks", [])
    results.append(check("T2 后台卡片落定（看板没有还在跑的条目）", all(t.get("status") != "running" for t in board),
                         [t.get("status") for t in board]))
    m.close()

    # T3（#8）请求批准模式默认沙箱：写 /dev/stderr、mktemp、自开 pty 都能跑，不触发审批
    sid = api.session(ws)
    m = Mirror(api, sid)
    api.c.post(f"/sessions/{sid}/terminal-permission", json={"mode": "request_approval"})
    api.send(sid, "sandboxed")
    m.wait(lambda m: settled(m) or m.state["terminal"]["approvals"], 30, "sandboxed")
    results.append(check("T3 沙箱日常写法不需要审批", not m.state["terminal"]["approvals"]))
    m.wait(settled, 30, "sandboxed settle")
    results.append(check("T3 沙箱里 /dev/stderr、mktemp、pty 都成功", "sandbox-ok" in texts(m.state), m.status()))
    m.close()

    # T4（#9）停止一个忽略信号、持续 fork 的前台命令：进程全部结束，不留孤儿
    sid, m = start("forkbomb")
    m.wait(lambda m: "forkbomb" in texts(m.state) and "execute_terminal" in texts(m.state), 20, "fork running")
    time.sleep(1.5)
    api.c.post(f"/sessions/{sid}/cancel")
    m.wait(settled, 30, "fork stopped")
    time.sleep(1.0)
    leftovers = _leftovers()
    results.append(check("T4 停止后 Run 为 cancelled", m.status() == "cancelled", m.status()))
    results.append(check("T4 持续 fork 的进程一个不剩", leftovers == [], leftovers))
    log_text = "".join(f.read_text() for f in (root / "data").glob("backend-*.log"))
    results.append(check("T4 后端没有报清理失败", "cleanup_failed" not in log_text))
    m.close()

    # T5（#1）灾难性正则：线性时间引擎，搜索立刻返回
    (wsroot / "evil.txt").write_text("a" * 60000 + "b\n")
    t0 = time.monotonic()
    sid, m = start("regex")
    m.wait(settled, 30, "regex")
    took = time.monotonic() - t0
    results.append(check("T5 (a+)+$ 在 6 万字符上不卡住", m.status() == "completed" and took < 10, f"{took:.1f}s"))
    m.close()

    # T6（#4）往用户终端填命令：没有空闲终端时新开一个，填入、不执行，快照标「待回车」
    sid, m = start("prefill")
    m.wait(settled, 30, "prefill")
    sessions = m.state["terminal"]["sessions"]
    results.append(check("T6 新开了用户终端并填入命令（未执行）", len(sessions) == 1 and sessions[0].get("prefillPending") is True,
                         [(s.get("status"), s.get("prefillPending")) for s in sessions]))
    results.append(check("T6 模型知道填进去了、等用户回车", "tool done" in texts(m.state)))
    m.close()
finally:
    try:
        code = backend.stop()
        results.append(check("T* 有交互终端时后端仍能优雅退出", code == 0, code))
    except Exception as exc:  # noqa: BLE001
        results.append(check("T* 有交互终端时后端仍能优雅退出", False, repr(exc)))
    llm.stop()
    time.sleep(0.5)
    orphans = _leftovers()
    results.append(check("T* 退出后没有孤儿进程", orphans == [], orphans))
    errors = [l for f in (root / "data").glob("backend-*.log") for l in f.read_text().splitlines()
              if "Traceback" in l or " ERROR" in l]
    print(f"后端日志 ERROR/Traceback 行数：{len(errors)}")
    for line in errors[:8]:
        print("   ", line[:220])
    print(f"\n{sum(results)}/{len(results)} 通过   数据目录：{root}")
