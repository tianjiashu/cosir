"""中文译文文件 `prompts.zh.md` 的读写。

用户只改这个文件里的中文块；英文块是生成时写进去的只读参考，读取时忽略（英文的事实源是代码）。
每段以 `<!-- seg <sha> -->` 开头，后跟 `~~~~~en` 与 `~~~~~zh` 两个围栏块；中文块留空表示这一段
保持英文（纯模板、纯代码，或还没译）。用五个波浪号做围栏，是因为提示词原文里常有 ``` 代码块。

原文一变 sha 就变，旧 sha 下的中文就成了过期译文。例外是「用户照中文改了英文」：新英文本来就是按
那段中文写的，所以对齐时按条目把中文带到新段上（`carried`）。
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


def carried(pm: PromptMap, zh: dict[str, str], previous: dict[str, list[str]]) -> dict[str, str]:
    """把「用户改过中文、英文随后又变了」的段的中文带到新段上，返回补过的译文表。

    `previous` 是这些旧段（sha）原先登记的条目。旧段与新段恰好在同一条目上一对一时才带：新英文
    就是照那段中文改的。原文被拆开或合并时对新英文都不再成立，不带，留给人重新译。
    """
    news_by_old: dict[str, list[str]] = {}
    for old, entries in previous.items():
        news_by_old[old] = [sha for sha, seg in pm.segments.items() if sha not in zh and set(seg.entries) & set(entries)]
    out = dict(zh)
    for old, news in news_by_old.items():
        if len(news) == 1 and sum(news[0] in other for other in news_by_old.values()) == 1 and zh.get(old):
            out[news[0]] = zh[old]
    return out


def write(pm: PromptMap, zh: dict[str, str]) -> list[str]:
    """按地图顺序重写文件，保留已有中文；返回不在地图里的旧段（原文已经变了或被去掉）。"""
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
