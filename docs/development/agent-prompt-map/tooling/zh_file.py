"""中文译文文件 `prompts.zh.md` 的读写。

用户只改这个文件里的中文块；英文块是生成时写进去的只读参考，读取时忽略（英文的事实源是代码）。
每段以 `<!-- seg <sha> -->` 开头，后跟 `~~~~~en` 与 `~~~~~zh` 两个围栏块；中文块留空表示这一段
保持英文（纯模板、纯代码，或还没译）。用五个波浪号做围栏，是因为提示词原文里常有 ``` 代码块。
"""

from __future__ import annotations

import re

from prompt_map import ROOT, PromptMap

ZH_FILE = ROOT / "prompts.zh.md"
_FENCE = "~~~~~"
_BLOCK = re.compile(rf"<!-- seg (?P<sha>[0-9a-f]{{16}}) -->.*?{_FENCE}en\n.*?\n{_FENCE}\n+{_FENCE}zh\n(?P<zh>.*?)\n?{_FENCE}\n", re.S)

_HEADER = """# Agent 提示词地图 · 中文译文

只改每段的 `zh` 块；`en` 块是代码里英文原文的只读副本，改了也不生效。
改完告诉 Agent（或跑 `python3 docs/development/agent-prompt-map/tooling/drift_check.py`），
它会按你的中文去改代码里的英文，再对齐基线、重新生成页面。`zh` 块留空 = 这一段保持英文。
"""


def read() -> dict[str, str]:
    """{sha: 中文}；中文块为空的段不在结果里。"""
    if not ZH_FILE.exists():
        return {}
    return {m["sha"]: m["zh"] for m in _BLOCK.finditer(ZH_FILE.read_text()) if m["zh"].strip()}


def write(pm: PromptMap, zh: dict[str, str]) -> list[str]:
    """按地图顺序重写文件，保留已有中文；返回被丢弃的过期段（原文已不在地图里）。"""
    stale = sorted(set(zh) - set(pm.segments))
    parts, current = [_HEADER], None
    for seg in pm.segments.values():
        entry = seg.entries[0].split("#")[0]
        if entry != current:
            item = pm.items[entry]
            parts.append(f"\n## {entry} · {item['title']['zh']}\n")
            current = entry
        where = "、".join(e.split("#")[1] for e in seg.entries if "#" in e)
        parts.append(f"\n<!-- seg {seg.sha} -->{f'  参数 {where}' if where else ''}\n"
                     f"{_FENCE}en\n{seg.src}\n{_FENCE}\n\n{_FENCE}zh\n{zh.get(seg.sha, '')}\n{_FENCE}\n")
    ZH_FILE.write_text("".join(parts))
    return stale
