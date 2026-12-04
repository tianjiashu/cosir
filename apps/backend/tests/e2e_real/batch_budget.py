"""E3 同批调用均分篇幅：一条模型响应里并行发 1 / 8 / 25 个终端调用，核对每条结果不超过
``ToolOutputBudget.per_call(n)``、全文文件逐字节相等且每个调用一份；后台命令的结论沿用启动时的份额；
重启后快照一致；删除会话回收临时目录（含全文文件）。份额取自后端代码本身，常量调整后本场景不用改。
"""

from __future__ import annotations

import re
import time
from pathlib import Path

from case_report import CaseRecorder
from harness import Api, Backend, FakeLLM, Mirror

# 截断结果里全文位置的写法（``core/tool/execute/full_output_file.py`` 的提示）。
_FULL_PATH = re.compile(r"full output: (.+?)\] \.\.\.")
# 后台结论外面还有一层 ``<background_result>`` 标签，篇幅核对给它留的余量。
_TAG_MARGIN = 400


def _seq(n: int) -> str:
    return "".join(f"{i}\n" for i in range(1, n + 1))


def run(rec: CaseRecorder, root: Path) -> None:
    from app.core.tool.execute.tool_output_budget import ToolOutputBudget

    llm = FakeLLM(root)
    backend = Backend(root / "data", llm.port)
    rec.watch(backend)
    backend.start()
    api = Api(backend)
    ws = api.workspace(root / "ws")
    sessions: dict[str, int] = {}

    def drive(key: str, text: str, timeout: float = 60) -> int:
        """开一个新会话发 ``text`` 并等 Run 完成；返回发送前的请求条数（之后的请求属于这个场景）。"""
        sid = sessions[key] = api.session(ws)
        before = len(llm.requests())
        mirror = Mirror(api, sid)
        try:
            api.send(sid, text).raise_for_status()
            mirror.wait(lambda m: m.status() == "completed", timeout, text)
        finally:
            mirror.close()
        return before

    def batch_results(before: int) -> dict[str, str]:
        """本场景里第一次带工具结果的流式请求中的工具结果。"""
        for req in llm.requests()[before:]:
            if req.get("stream") and req["tool"]:
                return req["tool"]
        raise AssertionError("no tool results seen")

    def verify(case: str, label: str, results: dict[str, str], n: int, lines: int) -> None:
        share = ToolOutputBudget.per_call(n)
        lens = [len(t) for t in results.values()]
        rec.check(case, f"{label}：{n} 个结果", len(results) == n, len(results))
        rec.check(
            case,
            f"{label}：每条 ≤ 份额 {share}",
            max(lens) <= share,
            f"max={max(lens)} min={min(lens)} sum={sum(lens)}",
        )
        expected = _seq(lines)
        paths = [(m.group(1) if (m := _FULL_PATH.search(t)) else "") for t in results.values()]
        rec.check(
            case,
            f"{label}：每条都有全文文件且逐字节相等",
            all(p and Path(p).read_text() == expected for p in paths),
            f"有路径 {sum(bool(p) for p in paths)}/{n}",
        )
        rec.check(
            case,
            f"{label}：全文文件互不相同（每个调用一份）",
            len(set(paths)) == n,
            len(set(paths)),
        )
        rec.check(
            case,
            f"{label}：每条都留了结尾",
            all(t.rstrip().endswith(f"\n{lines}") for t in results.values()),
        )

    try:
        with rec.guard("E3.single", "单个调用"):
            before = drive("single", "batch:1:200000")
            verify("E3.single", "单个调用", batch_results(before), 1, 200_000)

        with rec.guard("E3.batch8", "8 个并行"):
            before = drive("batch8", "batch:8:20000")
            results = batch_results(before)
            verify("E3.batch8", "8 个并行", results, 8, 20_000)

        with rec.guard("E3.batch25", "25 个并行"):
            before = drive("batch25", "batch:25:2000", timeout=120)
            results = batch_results(before)
            verify("E3.batch25", "25 个并行", results, 25, 2_000)

        with rec.guard("E3.bgmix", "后台命令沿用启动时的份额"):
            share = ToolOutputBudget.per_call(8)
            before = drive("bgmix", "bgmix")
            deadline = time.monotonic() + 60
            bg = None
            while bg is None and time.monotonic() < deadline:
                bg = next(
                    (r for r in llm.requests()[before:] if "<background_result" in r["last_user"]),
                    None,
                )
                time.sleep(0.2)
            rec.check("E3.bgmix", "结论到达模型", bg is not None)
            if bg:
                body = bg["last_user"]
                m = _FULL_PATH.search(body)
                rec.check(
                    "E3.bgmix",
                    f"回投正文 ≤ 份额 {share}（含标签外壳）",
                    len(body) <= share + _TAG_MARGIN,
                    len(body),
                )
                rec.check(
                    "E3.bgmix",
                    "全文逐字节相等",
                    bool(m) and Path(m.group(1)).read_text() == _seq(200_000),
                )
                rec.check("E3.bgmix", "留了结尾", "\n200000" in body)
            fg = batch_results(before)
            rec.check(
                "E3.bgmix",
                f"前台 7 个与后台占位都 ≤ {share}",
                max(map(len, fg.values())) <= share,
                max(map(len, fg.values())),
            )
            time.sleep(1.5)  # 等后台结论开出的收尾 Run 落定

        with rec.guard("E3.restart", "重启后快照一致"):
            before_states = {k: api.cold_state(v) for k, v in sessions.items()}
            code = backend.stop()
            rec.check("E3.restart", "优雅退出", code == 0, code)
            backend.start()
            api = Api(backend)
            for k, v in sessions.items():
                same = api.cold_state(v)["messages"] == before_states[k]["messages"]
                rec.check("E3.restart", f"重启后快照一致：{k}", same)

        with rec.guard("E3.delete", "删除会话回收临时目录"):
            scratch = root / "data" / ".cosir" / "scratch" / str(sessions["batch8"])
            rec.check("E3.delete", "删除前临时目录存在", (scratch / "tool-outputs").is_dir())
            r = api.c.delete(f"/sessions/{sessions['batch8']}")
            rec.check("E3.delete", "删除会话", r.status_code < 300, r.status_code)
            deadline = time.monotonic() + 10
            while scratch.exists() and time.monotonic() < deadline:
                time.sleep(0.1)
            rec.check("E3.delete", "删除后临时目录已回收", not scratch.exists())
    finally:
        backend.stop()
        llm.stop()
