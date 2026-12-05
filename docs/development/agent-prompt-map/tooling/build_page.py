"""生成 PAGES 里的各个单文件页面：数据流图 `index.html`、系统提示词 `prompts.html`、工具 `tools.html`。

各页嵌同一份章节数据，都带全量章节，所以能互相搜索、互相链接，各自只渲染属于自己的章。
数据嵌进共用外壳 `page_shell.html`，再接上该页的主体模板（PAGES 里的 body）。
系统提示词按行配译文：每个版本铺成 `lines`（英文行 + 对得上的中文行），页面逐行显示。
译文没过 `translation_check` 的段照英文显示，所以页面上看到的中文一定保住了标签、变量与代码。
"""

import json
import subprocess
from datetime import date

import zh_file
from prompt_map import PAGES, REPO, ROOT, PromptMap, segment_sha
from translation_check import problems


def build(pm: PromptMap) -> dict:
    zh = {k: v for k, v in zh_file.read().items() if k in pm.segments and not problems(pm.segments[k].src, v)}
    applied = 0
    for it in pm.items.values():
        for p in it.get("prompts", []):
            if not p.get("late") and segment_sha(p["text"]) in zh:
                p["zh"] = zh[segment_sha(p["text"])]
                applied += 1
        if it["id"].startswith("tool-"):
            for row in it["table"]["rows"]:
                if row[2] and segment_sha(row[2]) in zh:
                    row[2] = {"en": row[2], "zh": zh[segment_sha(row[2])]}
                    applied += 1
    for ch in pm.chapters:
        if ch["id"] == "system":
            _attach_system_lines(pm, ch, zh)
    dangling = pm.dangling_links()
    if dangling:
        raise SystemExit(f"地图数据里有悬空引用（指向不存在的条目）：{', '.join(dangling)}")
    meta = {"commit": subprocess.check_output(["git", "-C", str(REPO), "log", "-1", "--format=%h"], text=True).strip(),
            "date": date.today().isoformat()}
    shell = (ROOT / "tooling/page_shell.html").read_text()
    pages = {}
    for page, spec in PAGES.items():
        payload = {"meta": meta, "page": page, "pages": PAGES, "chapters": pm.chapters}
        blob = json.dumps(payload, ensure_ascii=False).replace("</", "<\\/")
        body = (ROOT / "tooling" / spec["body"]).read_text()
        out = ROOT / spec["file"]
        out.write_text(shell.replace("/*__DATA__*/", blob).replace("<!--__BODY__-->", body))
        pages[spec["file"]] = out.stat().st_size
    return {"items": len(pm.items), "segments": len(pm.segments), "translated": len(zh), "applied": applied, "pages": pages}


def _attach_system_lines(pm: PromptMap, ch: dict, zh: dict[str, str]) -> None:
    """每个版本的全文按行配上中文（没有或没过核对的行为 None，页面照英文显示）；各块条目也拼出中文，供搜索与跳转。"""
    def zh_line(line: str) -> str | None:
        return zh.get(segment_sha(line.strip())) if pm.system_line_translatable(line) else None

    def zh_text(text: str) -> str:
        return "\n".join((lambda z: line[: len(line) - len(line.lstrip())] + z if z else line)(zh_line(line)) for line in text.split("\n"))

    for v in ch["variants"]:
        v["lines"] = [{"en": line, "zh": zh_line(line)} for line in v.pop("text").split("\n")]
    for it in ch["groups"][0]["items"]:
        for p in it["prompts"]:
            p["zh"] = zh_text(p["text"])


if __name__ == "__main__":
    print(build(PromptMap()))
