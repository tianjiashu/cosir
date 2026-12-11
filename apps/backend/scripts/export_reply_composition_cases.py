"""导出编排清单的样例：前端测试用它核对自己那份夹具编排（``tests/support/compose-reply.mjs``）没有走样。

生产里清单只由后端推导，前端照着画；前端测试没有后端，用一份同一规则的移植给夹具补清单。两边各写一份就会漂移，所以
这里把有代表性的 parts 与后端算出的清单成对导出，两端各自核对：后端规则变了而没有重新导出，``test_reply_composition_cases_guard.py``
失败；重新导出后前端没跟上，``reply-composition.test.ts`` 失败。

用法（在 apps/backend 下）::

    uv run python scripts/export_reply_composition_cases.py
"""

import json
import os
import sys
import tempfile
from pathlib import Path
from typing import Any

BACKEND_ROOT = Path(__file__).resolve().parent.parent
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

if __name__ == "__main__":
    # 装配真实注册表要连主库，而数据目录在导入 app 时就读定了：必须先换成用完即弃的目录，否则连上的是本机数据。
    _DATA_DIR = tempfile.TemporaryDirectory()
    os.environ["CODING_AGENT_DATA_DIR"] = _DATA_DIR.name

import app.models  # noqa: E402, F401 —— 先装载，避开存量循环导入（见 export_client_tool_contract.py）
from app.assistant_transport.projection.reply_composition import compose_reply  # noqa: E402
from app.core.tool.tool_registry import ToolRegistry  # noqa: E402

CASES_PATH = BACKEND_ROOT.parent / "desktop" / "tests" / "support" / "reply-composition-cases.json"


def _text(text: str, sequence: int) -> dict[str, Any]:
    return {"type": "text", "text": text, "status": "completed", "sourceSequence": sequence}


def _letter(part_id: str) -> dict[str, Any]:
    source = {"sessionId": 3, "name": "子 Agent", "report": None}
    return {"type": "agent-message", "id": part_id, "text": "汇报", "source": source}


def _call(call_id: str, tool: str = "read_file", status: str = "completed", **fields: Any) -> dict[str, Any]:
    return {
        "type": "tool-call",
        "toolCallId": call_id,
        "toolName": tool,
        "status": status,
        "awaitingUser": False,
        **fields,
    }


def _widget(call_id: str, title: str) -> dict[str, Any]:
    return _call(call_id, "show_widget", widget={"title": title, "code": f"<p>{call_id}</p>", "height": 80, "screenshot": None})


def _shown(call_id: str, tool: str, kind: str, **data: Any) -> dict[str, Any]:
    return _call(call_id, tool, displayData={"kind": kind, **data})


def _deliver(call_id: str, *keys: str) -> dict[str, Any]:
    files = [{"type": "url", "key": key, "caption": None, "url": key} for key in keys]
    return _call(call_id, "present_deliverables", deliverables=files)


_FOOTERS = [
    _shown("n1", "offer_next_step", "next-step"),
    _shown("n2", "offer_next_step", "next-step"),
    _call("m1", status="failed", mcpSignIn={"scope": "system", "server": "gh"}),
    _call("m2", status="failed", mcpSignIn={"scope": "system", "server": "gh"}),
    _call("m3", status="failed", mcpSignIn={"scope": "workspace", "server": "gh"}),
    _shown("p1", "start_session", "session-proposal"),
    _shown("g1", "propose_configuration", "configuration-proposal"),
    _shown("f1", "write_file", "file-changes", changes=[{"workspacePath": "a.py"}]),
    _shown("f2", "write_file", "file-changes", changes=[{"workspacePath": None}]),
    _text("总结", 9),
]

# 名字 → (parts, 正文序号；None 表示还没有结局, 是否不再推进)
_CASES: dict[str, tuple[list[dict[str, Any]], list[int] | None, bool]] = {
    "卡片与前后的话按输出顺序": (
        [
            _text("我先查代码", 1), _call("c1"), _text("原理如下", 2), _widget("w1", "flow"),
            _text("图里可以看到", 3), _call("c2"), _text("总结", 4), _shown("n1", "offer_next_step", "next-step"),
        ],
        [2, 3, 4],
        True,
    ),
    "改过的卡片留在原位": (
        [_widget("w1", "flow"), _text("修一下", 2), _widget("w2", "flow"), _text("解释", 3), _widget("w3", "other")],
        [3],
        True,
    ),
    "没画出来的卡片只留失败的调用": (
        [_text("原理如下", 1), _call("w1", "show_widget", "failed"), _text("文字说明", 2)], [1, 2], True,
    ),
    "交付物不挪位、重交只留最后一次": (
        [_text("结论", 1), _deliver("d1", "a", "b"), _deliver("d2", "b"), _deliver("d3", "b")], [1], True,
    ),
    "停在审批上的调用自己成块，决定后归回活动段": (
        [_call("c1"), _call("c2", "execute_terminal", "pending", awaitingUser=True), _call("c3", status="cancelled")],
        None,
        False,
    ),
    "运行中全部可见": ([_text("旁白", 1), _call("c1", status="running"), _text("还在写", 2)], None, False),
    "停止的回复没有最终正文": ([_text("半截", 1), _call("c1", status="cancelled")], [], True),
    "空白不显示也不切断，来信成组": (
        [
            _call("c1"), _text("\n", 1), _call("c2"), _letter("m1"), _text(" ", 2), _letter("m2"), _call("c3"),
            _letter("m3"),
        ],
        None,
        True,
    ),
    "内部动作与没做成的卡片只在要看时出现": (
        [
            _call("q1", "wait_messages"), _call("q2", "wait_messages", "failed"),
            _call("q3", "wait_messages", "cancelled"),
            _call("q4", "wait_messages", "pending", background={"label": "x", "startedAt": "t", "endedAt": None}),
            _call("p0", "start_session", "running"), _call("p2", "start_session", "failed"),
            _call("g2", "propose_configuration", "failed"),
        ],
        None,
        True,
    ),
    "独占一行的调用切断前后的过程": ([_call("c1"), _call("a1", "ask_user"), _call("c2")], None, True),
    "末尾区段顺序固定": (_FOOTERS, [9], True),
    "运行中的末尾区段": (_FOOTERS, None, False),
}  # fmt: skip


def render_cases(registry: ToolRegistry) -> str:
    """导出文件的完整文本，生成结果稳定，守卫按文本比较。

    ``placements`` 是真实注册表里各工具的位置声明（不列的都是过程里合成一行）：前端夹具按工具名查它，不自己写一份。
    """

    placements = registry.placements()
    special = {
        definition.name: {"area": definition.placement.area, "card": definition.placement.card}
        for definition in sorted(registry.get_all_definitions(), key=lambda item: item.name)
        if definition.placement.area != "activity"
    }
    cases = []
    for name, (parts, body, settled) in _CASES.items():
        outcome = {"status": "completed", "endReason": "end", "error": None, "durationMs": 0}
        answer = [at for at, part in enumerate(parts) if part.get("sourceSequence") in (body or [])]
        message: Any = {
            "parts": parts,
            "outcome": None if body is None else outcome,
            "composition": {"final": bool(answer), "answer": answer, "sections": []},
        }
        cases.append(
            {
                "name": name,
                "parts": parts,
                "finished": body is not None,
                "settled": settled,
                "composition": compose_reply(message, settled=settled, placements=placements),
            }
        )
    return json.dumps({"placements": special, "cases": cases}, indent=2, ensure_ascii=False) + "\n"


def main() -> None:
    from app.storage.store_engines import init_storage, paths
    from app.tools.tool_registration import build_tool_registry

    if not Path(paths.DATABASE_FILE).resolve().is_relative_to(Path(_DATA_DIR.name).resolve()):
        raise RuntimeError(f"refusing to open {paths.DATABASE_FILE}: the export must not touch real data")
    init_storage()
    CASES_PATH.write_text(render_cases(build_tool_registry()), encoding="utf-8")
    print(f"wrote {CASES_PATH}")


if __name__ == "__main__":
    main()
