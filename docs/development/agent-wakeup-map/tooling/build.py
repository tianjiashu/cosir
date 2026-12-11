"""生成「Agent 唤醒地图」的全部页面。

在后端的 Python 环境里运行（唤醒矩阵要导入后端代码、调用真实的 ``Action.decide``）::

    cd apps/backend && uv run python ../../docs/development/agent-wakeup-map/tooling/build.py

做三件事：按锚点从源码抽代码片段（锚点失效即报错）、用真实规则算唤醒矩阵、把每页的图与分步数据嵌进同一个外壳，
写出可双击打开的单文件 HTML。另外核对页面上标红的已知问题是否仍然成立：规则改了、问题没了，生成会失败，提醒
你回来更新标注，而不是让页面继续说一件已经不存在的事。
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent
BACKEND_ROOT = HERE.parents[3] / "apps" / "backend"

# 导入后端模块时它会解析数据目录；生成页面不读写任何数据，给一个临时目录即可。
os.environ.setdefault("CODING_AGENT_DATA_DIR", tempfile.mkdtemp(prefix="wakeup-map-"))
sys.path.insert(0, str(BACKEND_ROOT))
sys.path.insert(0, str(HERE))

from pages import background, decisions, delegate, overview, start_session, stop, wake_rules  # noqa: E402

PAGES = [overview, wake_rules, decisions, delegate, background, start_session, stop]

STORY = [
    ("①", "用户：修一下登录 bug", "index.html"),
    ("②", "主会话派出子 Agent「查根因」", "3-delegate.html"),
    ("③", "后台跑测试", "4-background.html"),
    ("④", "主会话问用户一个问题", "2-decisions.html"),
    ("⑤", "用户点了停止", "6-stop.html"),
]

SVG_DEFS = (
    '<defs>'
    '<pattern id="hatch" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">'
    '<rect width="7" height="7" fill="#fef3c7"/><line x1="0" y1="0" x2="0" y2="7" stroke="#d97706" stroke-width="3"/></pattern>'
    '<pattern id="hatch2" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">'
    '<rect width="7" height="7" fill="#e2e8f0"/><line x1="0" y1="0" x2="0" y2="7" stroke="#475569" stroke-width="2.5"/></pattern>'
    '</defs>'
)

LEGEND = (
    '<div class="legend">'
    '<span><i class="sw" style="background:#16a34a"></i>Run 在跑</span>'
    '<span><i class="sw" style="background:repeating-linear-gradient(45deg,#d97706 0 3px,#fef3c7 3px 7px)"></i>Run 挂起（没有执行者）</span>'
    '<span><i class="sw" style="background:repeating-linear-gradient(45deg,#475569 0 3px,#e2e8f0 3px 7px)"></i>工具调用卡住等</span>'
    '<span><i class="sw" style="background:#94a3b8"></i>Run 已结束</span>'
    '<span><i class="sw" style="background:#dc2626"></i>被停止 / 有问题</span>'
    '<span><i class="sw" style="background:#2563eb;height:3px"></i>消息入队</span>'
    '<span><i class="sw" style="background:#7c3aed;height:3px"></i>下级汇报</span>'
    '</div>'
)


def nav(active: str) -> str:
    return "".join(
        f'<a href="{p.SLUG}" class="{"on" if p.SLUG == active else ""}">{p.NAV}</a>' for p in PAGES
    )


def story(beat: str | None, aside: str = "") -> str:
    parts = ["<b>贯穿故事</b>"]
    for i, (num, label, href) in enumerate(STORY):
        if i:
            parts.append('<span class="sep">→</span>')
        parts.append(f'<a href="{href}" class="{"on" if num == beat else ""}">{num} {label}</a>')
    if aside:
        parts.append(f'<span class="aside">{aside}</span>')
    return "".join(parts)


def stepper_body(page: dict, next_page) -> str:
    svg = page["svg"].replace(">", ">" + SVG_DEFS, 1)
    corner = f'<div class="corner">{page["corner"]}</div>' if page.get("corner") else ""
    nxt = (f'<a class="next-page" href="{next_page.SLUG}">下一页：{next_page.NAV} →</a>' if next_page else "")
    return (
        '<div class="stage">'
        f'<div class="diagram">{svg}{corner}</div>'
        '<aside class="side">'
        '<div class="ctrl"><button id="prev">◀ 上一步</button><button id="next" class="primary">下一步 ▶</button>'
        '<div class="dots"></div><span class="count"></span></div>'
        '<div class="step-title"></div><p class="note"></p><div class="flagbox"></div><div class="legendbox"></div>'
        f'<div class="codes"></div>{nxt}'
        '</aside></div>'
    )


def build() -> None:
    shell = (HERE / "shell.html").read_text(encoding="utf-8")
    stepper_js = (HERE / "stepper.js").read_text(encoding="utf-8")
    for i, mod in enumerate(PAGES):
        page = mod.page()
        next_page = PAGES[i + 1] if i + 1 < len(PAGES) else None
        if page.get("kind") == "custom":
            body, script, data = page["body"], page["script"], page["data"]
        else:
            body = stepper_body(page, next_page)
            script = stepper_js
            data = {
                "steps": [
                    {
                        "t": s["t"], "note": s.get("note", ""), "flag": s.get("flag", ""),
                        "legend": s.get("legend", False),
                        "code": [c.render() for c in s.get("code", [])],
                    }
                    for s in page["steps"]
                ],
                "legend": LEGEND,
            }
        html = (
            shell.replace("{{TITLE}}", mod.NAV)
            .replace("{{NAV}}", nav(mod.SLUG))
            .replace("{{STORY}}", story(page.get("beat"), page.get("story_aside", "")))
            .replace("{{CONCLUSION}}", page["conclusion"])
            .replace("{{EXTRA_CSS}}", page.get("css", ""))
            .replace("{{BODY}}", body)
            .replace("{{DATA}}", json.dumps(data, ensure_ascii=False).replace("</", "<\\/"))
            .replace("{{SCRIPT}}", script)
        )
        (OUT / mod.SLUG).write_text(html, encoding="utf-8")
        print(f"写出 {mod.SLUG}")


if __name__ == "__main__":
    build()
