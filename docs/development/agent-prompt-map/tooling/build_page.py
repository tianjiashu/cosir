"""生成两个单文件页面：数据流图 `index.html`（地图主体）与提示词页 `prompts.html`（目录加正文）。

两页嵌同一份章节数据，都带全量章节，所以能互相搜索、互相链接，各自只渲染属于自己的章。
数据嵌进共用外壳 `page_shell.html`，再接上该页的主体 `<页名>_page.html`（页名即 PAGES 的键）。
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
        if it["id"].startswith("tool-") and not it["id"].startswith("tool-mech-"):
            for row in it["table"]["rows"]:
                if row[3] and segment_sha(row[3]) in zh:
                    row[3] = {"en": row[3], "zh": zh[segment_sha(row[3])]}
                    applied += 1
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
        body = (ROOT / "tooling" / f"{page}_page.html").read_text()
        out = ROOT / spec["file"]
        out.write_text(shell.replace("/*__DATA__*/", blob).replace("<!--__BODY__-->", body))
        pages[spec["file"]] = out.stat().st_size
    return {"items": len(pm.items), "segments": len(pm.segments), "translated": len(zh), "applied": applied, "pages": pages}


if __name__ == "__main__":
    print(build(PromptMap()))
