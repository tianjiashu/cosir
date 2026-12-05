"""生成单文件页面 `index.html`：章节数据 + 过了机器核对的中文译文，嵌进 `page_template.html`。

译文没过 `translation_check` 的段照英文显示，所以页面上看到的中文一定保住了标签、变量与代码。
"""

import json
import subprocess
from datetime import date

import zh_file
from prompt_map import REPO, ROOT, PromptMap, segment_sha
from translation_check import problems

PAGE = ROOT / "index.html"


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
    known = set(pm.items)
    dangling = sorted({r for it in pm.items.values() for r in [*it.get("see", []), *it.get("issues", []), *it.get("related", [])] if r not in known})
    commit = subprocess.check_output(["git", "-C", str(REPO), "log", "-1", "--format=%h"], text=True).strip()
    payload = {"meta": {"commit": commit, "date": date.today().isoformat()}, "chapters": pm.chapters}
    blob = json.dumps(payload, ensure_ascii=False).replace("</", "<\\/")
    PAGE.write_text((ROOT / "tooling/page_template.html").read_text().replace("/*__DATA__*/", blob))
    return {"items": len(pm.items), "segments": len(pm.segments), "translated": len(zh), "applied": applied, "dangling": dangling}


if __name__ == "__main__":
    print(build(PromptMap()))
