"""守卫：「是不是用户亲手打的」只问 ``from_user``，不直接比较 ``kind == "user_input"``。

主人交代的工作（委派方给子 Agent 的任务与追加、提议方给子会话的任务说明）也是 ``user_input``，只多一个来源
（``InputOrigin``）。直接比较种类的规则会悄悄把它当成用户本人的话：用户开的 Run 不汇报（委派链断）、能被撤回与
立即发送、打断子 Agent 的在途调用、作废提问、覆盖子会话的提议标题——都不报错，只有行为不对。
"""

import re
from pathlib import Path

APP = Path(__file__).resolve().parents[1] / "app"
_COMPARISON = re.compile(r"""(==|!=)\s*["']user_input["']""")

# 合理的例外：这里要的就是「用户输入这种消息」，不分是谁写的。
_ALLOWED: dict[str, str] = {
    "models/message_context/message_metadata/user_message_metadata.py": "谓词 from_user 与字段校验自身的定义",
    "storage/crud/session_message_crud.py": "SQL 条件：立即发送另按 payload 的 origin 过滤，标记打断只收到 from_user 的行",
}


def test_user_input_is_not_identified_by_kind_alone() -> None:
    offenders = []
    for path in APP.rglob("*.py"):
        relative = path.relative_to(APP).as_posix()
        if relative in _ALLOWED:
            continue
        for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            if _COMPARISON.search(line):
                offenders.append(f"{relative}:{number}: {line.strip()}")
    assert not offenders, "用 from_user 判断是不是用户亲手打的：\n" + "\n".join(offenders)


def test_allowlist_entries_are_still_needed() -> None:
    for relative in _ALLOWED:
        assert _COMPARISON.search((APP / relative).read_text(encoding="utf-8")), f"{relative} 已不需要例外"
