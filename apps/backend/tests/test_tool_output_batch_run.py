"""同批调用均分结果篇幅的整链路。

真实工具注册表、执行器、Terminal Worker、actor、workflow、SQLite 与 projector，只替换模型流。

一条模型响应发起 9 个真实调用（大终端输出、大文件分页读、大量搜索命中、文件列表、Skill 正文与几个小结果），
从下一次模型请求里实际看到的 tool 消息、context 表、会话临时目录里的全文文件与快照几处核对：每条不超过份额、
合计不超过批上限、被省略的部分原样落盘且每个调用至多一份、模型凭标记里的路径读得回全文、分页读到的部分仍算已读、
实时投影与冷重建一致。
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

from sqlalchemy import select

from app.common.config.constant import Constant
from app.common.path.system_cosir import session_scratch_dir
from app.core.tool.execute.tool_output_budget import ToolOutputBudget
from app.storage.model.session_context_model import SessionContextModel
from app.storage.store_engines import main_db_factory
from tests.live_cold_support import LiveColdEnv, tool_call, tool_parts
from tests.model_fixtures import stream_frames
from tests.tool_output_support import truncated_artifact_path

_SEQ_LINES = 200_000


def _workspace(root: Path) -> None:
    (root / "big.txt").write_text("".join(f"row {i:05d}\n" for i in range(1, 5_001)), "utf-8")
    (root / "small.txt").write_text("just a few words\n", "utf-8")
    src = root / "src"
    src.mkdir()
    for i in range(300):
        (src / f"module_{i:03d}.py").write_text(
            "".join(f"def needle_{i}_{j}(): return {j}\n" for j in range(20)), "utf-8"
        )
    skill = root / ".agents" / "skills" / "big"
    skill.mkdir(parents=True)
    body = "".join(f"step {i:05d}: do the thing carefully\n" for i in range(2_000))
    (skill / "SKILL.md").write_text(f"---\nname: big\ndescription: 大 Skill\n---\n\n{body}", "utf-8")


_BATCH = [
    ("c-seq", "execute_terminal", {"command": f"seq 1 {_SEQ_LINES}", "intent": "print numbers"}),
    ("c-big", "read_file", {"path": "big.txt", "offset": 1, "limit": 2_000}),
    ("c-search", "search_content", {"pattern": "needle_", "path": "src", "limit": 200}),
    ("c-find", "find_files", {"pattern": "*.py", "path": "src", "limit": 200}),
    ("c-skill", "skill", {"action": "load", "skill_name": "big"}),
    ("c-small", "read_file", {"path": "small.txt"}),
    ("c-echo", "execute_terminal", {"command": "echo tiny", "intent": "say tiny"}),
    # 约 1.2 万字：超出份额、但不到单条上限。落盘阈值与正文裁剪若不是同一个数，它会被截断却没有全文。
    ("c-mid", "execute_terminal", {"command": "seq 1 2600", "intent": "print some numbers"}),
    ("c-bad", "read_file", {"path": "missing.txt"}),
]


def _tool_messages(request: list[dict[str, Any]]) -> dict[str, str]:
    return {m["tool_call_id"]: m["content"] for m in request if m["role"] == "tool"}


class _Script:
    """第二步按第一步的真实结果出调用：从 tool 消息里取终端全文路径，读回它的结尾，并改一行分页读到过的内容。"""

    def __init__(self) -> None:
        self.env: LiveColdEnv | None = None

    def read_back(self) -> AsyncIterator[Any]:
        assert self.env is not None
        results = _tool_messages(self.env.model.requests[-1])
        path = truncated_artifact_path(results["c-seq"])
        calls = [
            tool_call("c-back", "read_file", {"path": path, "offset": _SEQ_LINES - 4, "limit": 5}, 0),
            tool_call(
                "c-edit",
                "edit_file",
                {"path": "big.txt", "old_string": "row 00010\n", "new_string": "ROW 00010\n"},
                1,
            ),
        ]
        return _frames([{"tool_calls": calls}], "tool_calls")


async def _frames(deltas: list[dict[str, Any]], finish: str) -> AsyncIterator[Any]:
    for frame in stream_frames(deltas, finish_reason=finish):
        yield frame


async def test_a_wide_batch_shares_the_batch_limit_end_to_end(backend_env, tmp_path, monkeypatch):
    _workspace(tmp_path)
    script = _Script()
    first = [tool_call(cid, name, args, i) for i, (cid, name, args) in enumerate(_BATCH)]
    env = LiveColdEnv(
        tmp_path,
        monkeypatch,
        [
            ([{"tool_calls": first}], "tool_calls"),
            script.read_back,
            ([{"content": "done"}], "stop"),
        ],
    )
    script.env = env
    try:
        env.send()
        run = await env.parked()
        assert run.status == "completed", run

        share = ToolOutputBudget.per_call(len(_BATCH))
        results = _tool_messages(env.model.requests[1])
        assert set(results) == {cid for cid, _, _ in _BATCH}
        # 每条在份额内，合计在批上限内。
        assert all(len(text) <= share for text in results.values()), {
            cid: len(text) for cid, text in results.items()
        }
        assert sum(len(text) for text in results.values()) <= Constant.Tools.MAX_BATCH_OUTPUT_CHARS

        # 终端：只截一次，全文逐字节就是命令输出。
        seq_path = truncated_artifact_path(results["c-seq"])
        expected = "".join(f"{i}\n" for i in range(1, _SEQ_LINES + 1))
        assert Path(seq_path).read_text(encoding="utf-8") == expected
        assert results["c-seq"].rstrip().endswith(f"\n{_SEQ_LINES}")  # 结尾留给模型
        mid_path = truncated_artifact_path(results["c-mid"])
        assert mid_path, results["c-mid"][-400:]
        assert Path(mid_path).read_text(encoding="utf-8") == "".join(f"{i}\n" for i in range(1, 2_601))
        # 分页读在整行处停下、给出续读位置，不被通用预算挖掉中段。
        assert "[stopped at the character budget; continue with offset=" in results["c-big"]
        assert truncated_artifact_path(results["c-big"]) == ""
        # 小结果原样。
        assert "just a few words" in results["c-small"]
        assert "tiny" in results["c-echo"]

        # 每个被截断的调用至多一份全文文件，且全部可从标记找到。
        marked = {truncated_artifact_path(text) for text in results.values()} - {""}
        saved = {str(p) for p in (session_scratch_dir(env.session.id) / "tool-outputs").iterdir()}
        assert marked == saved
        generic = [cid for cid in ("c-search", "c-find", "c-skill") if truncated_artifact_path(results[cid])]
        assert generic == ["c-search"]  # 200 条命中超出份额；文件列表在份额内；Skill 自己截断、指向原文
        head = results["c-search"].split("\n\n... [output truncated")[0]
        full_search = Path(truncated_artifact_path(results["c-search"])).read_text(encoding="utf-8")
        assert full_search.startswith(head) and len(full_search) > share
        assert "[Truncated. The full instructions are in" in results["c-skill"]

        # 模型凭标记里的路径读回全文结尾；分页读到过的行可以直接改。
        second = _tool_messages(env.model.requests[2])
        assert f"{_SEQ_LINES}" in second["c-back"], second["c-back"]
        assert "error" not in second["c-edit"].lower()[:40], second["c-edit"]
        assert "ROW 00010\n" in (tmp_path / "big.txt").read_text(encoding="utf-8")

        # context 表里存的就是模型看到的那份。
        with main_db_factory()() as db:
            rows = db.scalars(
                select(SessionContextModel).where(SessionContextModel.session_id == env.session.id)
            ).all()
        messages = [json.loads(row.message_json) for row in rows if row.include_in_context]
        stored = {m["tool_call_id"]: m["content"] for m in messages if m.get("role") == "tool"}
        assert {cid: stored[cid] for cid in results} == results

        # 卡片不随份额截断：终端卡片仍是命令输出的最近一段。
        live = env.live()
        parts = {part["toolCallId"]: part for part in tool_parts(live)}
        assert parts["c-seq"]["status"] == "completed"
        seq_card = parts["c-seq"]["displayData"]
        assert len(seq_card["output"]) > share and seq_card["output"].rstrip().endswith(f"{_SEQ_LINES}")
        assert seq_card["full_output_path"] == seq_path
        # 列表卡片照列全部这一页，不随模型正文的份额变少。
        assert len(parts["c-search"]["displayData"]["matches"]) == 200
        assert len(parts["c-find"]["displayData"]["files"]) == 200
        env.assert_parity()
    finally:
        await env.close()
