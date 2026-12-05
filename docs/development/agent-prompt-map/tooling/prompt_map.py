"""提示词地图的数据模型：读入 `data/` 下的章节数据，装成页面用的章节，并列出全部「提示词段」。

三页（数据流图、系统提示词、工具）是同一份章节的几种读法，哪一章在哪一页见 PAGES；页面都嵌全量章节，跨页链接靠它。
系统提示词一章不手写：由 `export_system_prompt.py` 调真实的 builder 导出模板（`data/system_prompt_export.json`），
这里按七个顶层块切成条目，翻译与同步的单位是模板的一行。
提示词段是同步与翻译的单位：条目里的提示词原文（不含参数 schema JSON）与工具参数的字段描述，
按原文的 sha1 前 16 位去重。基线（`baseline.json`）、中文译文（`prompts.zh.md`）与页面都按这个
sha 对齐；原文一变 sha 就变，旧译文与旧基线自然对不上，不需要额外的版本号。
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
REPO = ROOT.parents[2]

# map（数据流图）看运行中什么在流转；prompts 是整份系统提示词；tools 是工具的描述与参数。
# body 是页面主体模板（tooling/ 下），各页共用外壳 page_shell.html。
PAGES = {
    "map": {"file": "index.html", "body": "map_page.html", "title": {"zh": "数据流图", "en": "Flow map"}},
    "prompts": {"file": "prompts.html", "body": "system_prompt_page.html", "title": {"zh": "系统提示词", "en": "System prompt"}},
    "tools": {"file": "tools.html", "body": "doc_page.html", "title": {"zh": "工具", "en": "Tools"}},
}
# 章按页成组、按页内的阅读顺序排列。疑点章没有整章的归属，按组定（ISSUE_GROUPS 的 page）。
CHAPTERS = [
    ("flow", {"zh": "节点流转", "en": "Node flow"}, "map"),
    ("inject", {"zh": "交互中注入的文字", "en": "Text injected during the run"}, "map"),
    ("results", {"zh": "工具结果回流", "en": "Tool results back to the model"}, "map"),
    ("branch", {"zh": "支线与收尾", "en": "Side branches and endings"}, "map"),
    ("system", {"zh": "系统提示词", "en": "System prompt"}, "prompts"),
    ("tools", {"zh": "工具与参数", "en": "Tools and parameters"}, "tools"),
    ("issues", {"zh": "提示词疑点清单", "en": "Prompt issues found"}, None),
]
ISSUE_GROUPS = {
    "sys": {"zh": "系统提示词", "en": "System prompt", "page": "map"},
    "tool": {"zh": "工具与参数", "en": "Tools", "page": "tools"},
    "inj": {"zh": "交互中注入", "en": "Injected text", "page": "map"},
    "flow": {"zh": "流转、结果与支线", "en": "Flow, results, branches", "page": "map"},
}
# 系统提示词的出处：漂移检查拿它们定锚与做文件级提醒（正文本身由导出逐字比对）。
SYSTEM_PROMPT_SOURCES = ["apps/backend/app/core/context/system_prompt_builder.py"]
# 模板里只有标签或只有变量的行不需要翻译
_UNTRANSLATABLE_LINE = re.compile(r"</?[a-z_]+>|\{[a-z_]+\}")
# 节点条目补上「流入它的提示词」：章节数据各自成文，这几条跨章引用在装配时补齐。
NODE_INPUTS = {"flow-observe": ["inj-tool-image"]}


def SYSTEM_LAYER_ID(tag: str) -> str:  # noqa: N802  <runtime_context> → sys-runtime-context
    return "sys-" + tag.replace("_", "-")


def segment_sha(text: str) -> str:
    return hashlib.sha1(text.encode()).hexdigest()[:16]


@dataclass
class Segment:
    sha: str
    src: str
    entries: list[str] = field(default_factory=list)
    sources: list[str] = field(default_factory=list)  # 条目登记的源码文件（仓库相对路径）


class PromptMap:
    """全部章节 + 提示词段。只读数据文件，不碰业务代码。"""

    def __init__(self) -> None:
        self.tools_export = json.loads((DATA / "tools_export.json").read_text())
        self.chapters = [self._chapter(cid, title, page) for cid, title, page in CHAPTERS]
        self.items = {it["id"]: it for ch in self.chapters for g in ch["groups"] for it in g["items"]}
        # 疑点章的组自带 page；其余章的组跟随所在章。
        self._pages = {it["id"]: g.get("page", ch["page"]) for ch in self.chapters for g in ch["groups"] for it in g["items"]}
        self._link_node_inputs()
        self.segments = self._collect_segments()

    def page_of(self, item_id: str) -> str:
        """条目所在的页（PAGES 的键）。"""
        return self._pages[item_id]

    def unmatched_marks(self) -> list[str]:
        """动态值标注里在原文中找不到的（代码改了措辞或数值）：标注会静默失效，所以交给漂移检查报出来。"""
        out = []
        for it in self.items.values():
            for mk in it.get("marks", []):
                if "match" not in mk:
                    continue
                if mk["in"] == "description":
                    text = it["prompts"][0]["text"]
                else:
                    text = next((r[2] for r in it["table"]["rows"] if r[0] == mk["in"].removeprefix("param:")), "")
                if mk["match"] not in text:
                    out.append(f"{it['id']}「{mk['match'][:40]}」")
        return out

    def dangling_links(self) -> list[str]:
        """指向不存在条目的引用（see / issues / related）。"""
        return sorted({r for it in self.items.values() for r in [*it.get("see", []), *it.get("issues", []), *it.get("related", [])]
                       if r not in self.items})

    # ---------- 章节装配 ----------
    def _chapter(self, cid: str, title: dict, page: str | None) -> dict:
        if cid == "system":
            ch = self._system_chapter()
        elif cid == "tools":
            ch = self._tools_chapter()
        elif cid == "issues":
            ch = self._issues_chapter()
        else:
            ch = self._load(f"{cid}.json")
        ch["id"], ch["title"], ch["page"] = cid, title, page
        return ch

    @staticmethod
    def _load(name: str):
        return json.loads((DATA / name).read_text())

    def _system_chapter(self) -> dict:
        """系统提示词：导出的模板按顶层块切成条目（每块带各版本的原文），另附变量条目；版本全文挂在章上给页面铺。"""
        texts = self._load("system_prompt_export.json")
        spec = self._load("system_prompt_vars.json")
        variants = [{"id": vid, "title": spec["variants"][vid], "text": texts[vid]} for vid in spec["variants"]]
        layers = []
        for tag, title in spec["layers"].items():
            blocks = [(v, self._block(v["text"], tag)) for v in variants]
            prompts, seen = [], set()
            for v, block in blocks:
                if block and block not in seen:
                    seen.add(block)
                    prompts.append({"label": v["title"], "text": block})
            if prompts:
                layers.append({"id": SYSTEM_LAYER_ID(tag), "name": f"<{tag}>", "title": title, "tags": ["fixed"],
                               "prompts": prompts, "source": SYSTEM_PROMPT_SOURCES})
        variables = [{"id": f"sys-var-{name}", "name": "{%s}" % name, "title": {"zh": name, "en": name}, "desc": desc,
                      "source": SYSTEM_PROMPT_SOURCES} for name, desc in spec["variables"].items()]
        summary = {"zh": "会话创建时生成一次、之后固化的系统提示词，由真实代码导出；变量保持占位，含义见文末。",
                   "en": "The system prompt generated once at Session creation and frozen afterwards, exported from the real code; variables stay as placeholders, explained at the end."}
        return {"summary": summary, "variants": variants,
                "groups": [{"id": "system-layers", "title": {"zh": "七个顶层块", "en": "Seven top-level blocks"}, "items": layers},
                           {"id": "system-variables", "title": {"zh": "变量", "en": "Variables"}, "items": variables}]}

    @staticmethod
    def _block(text: str, tag: str) -> str:
        start, end = text.find(f"<{tag}>"), text.find(f"</{tag}>")
        return text[start:end + len(tag) + 3] if start >= 0 and end > start else ""

    def _tools_chapter(self) -> dict:
        exported = {t["name"]: t for t in self.tools_export}
        meta = self._load("tools_meta.json")
        windows = self._load("tools_export.windows.json")
        missing = set(exported) ^ set(meta["tools"])
        if missing:
            raise SystemExit(f"tools_meta.json 与注册表导出不一致：{sorted(missing)}")
        groups = []
        for g in meta["groups"]:
            items = [self._tool_item(exported[name], meta["tools"][name], windows) for name in g["tools"]]
            groups.append({"id": f"tools-{g['id']}", "title": g["title"], "items": items})
        return {"summary": meta["summary"], "groups": groups}

    def _tool_item(self, ex: dict, m: dict, windows: dict) -> dict:
        md = ex["model_def"]
        tags = ["deferred" if ex["deferred"] else "base"] + (["strict"] if ex["strict"] else [])
        ses = m.get("sessions", {})
        if ses.get("sidebar") and not ses.get("general") and not ses.get("readonly"):
            tags.append("user-facing-only")
        who = [(zh, en) for key, zh, en in [("sidebar", "侧栏会话", "sidebar"), ("general", "子 Agent·通用", "sub-agent: general"),
                                            ("readonly", "子 Agent·Explore/Plan", "sub-agent: Explore/Plan")] if ses.get(key)]
        prompts = [
            {"label": {"zh": "工具描述 description", "en": "Tool description"}, "text": md["description"]},
            {"label": {"zh": "发给模型的参数 schema（含每个字段的描述）", "en": "Parameter schema sent to the model"},
             "text": json.dumps(md["parameters"], ensure_ascii=False, indent=2), "late": True},
        ]
        if ex["name"] == "execute_terminal":
            prompts.append({"label": {"zh": "参数 schema · Windows 下的差异", "en": "Parameter schema · Windows variant"},
                            "text": json.dumps(windows, ensure_ascii=False, indent=2), "late": True})
        desc = m.get("desc", {})
        return {
            "id": f"tool-{ex['name']}", "name": ex["name"], "title": m["title"], "when": m["when"], "tags": tags,
            "desc": {"zh": (desc.get("zh", "") + ("　可用于：" + "、".join(z for z, _ in who) if who else "")).strip(),
                     "en": (desc.get("en", "") + (" Available to: " + ", ".join(e for _, e in who) if who else "")).strip()},
            "prompts": prompts,
            # 可空已在类型里（`… | null`），不另占一列
            "table": {"headers": [{"zh": "参数", "en": "Param"}, {"zh": "类型", "en": "Type"}, {"zh": "字段描述", "en": "Field description"}],
                      "rows": self._param_rows(md["parameters"])},
            "source": sorted({ex["handler_src"], ex["args_model_src"], *[s.split(":")[0] for s in m.get("source", [])]}),
            "issues": m.get("issues", []),
            # 随配置或本机环境变化的值：页面在正文（in=description）或参数描述（in=param:<名>）里就地标出、悬停看出处；
            # 没有 match 的只在参数名上标一个说明
            "marks": m.get("dynamics", []),
        }

    @classmethod
    def _param_rows(cls, params: dict, prefix: str = "") -> list[list[str]]:
        rows, defs = [], params.get("$defs", {})
        for key, sch in params.get("properties", {}).items():
            rows.append([prefix + key, cls._param_type(sch), sch.get("description", "")])
            ref = next((x.get("$ref") for x in [sch, *sch.get("anyOf", []), sch.get("items", {})] if x.get("$ref")), None)
            target = defs.get(ref.split("/")[-1], {}) if ref else {}
            if target.get("properties"):
                rows.extend(cls._param_rows({**target, "$defs": defs}, prefix + key + "."))
        return rows

    @classmethod
    def _param_type(cls, sch: dict) -> str:
        if "anyOf" in sch:
            return " | ".join(cls._param_type(x) for x in sch["anyOf"])
        if "enum" in sch:
            return " | ".join(json.dumps(v, ensure_ascii=False) for v in sch["enum"])
        if "$ref" in sch:
            return sch["$ref"].split("/")[-1]
        if sch.get("type") == "array":
            return f"array<{cls._param_type(sch.get('items', {}))}>"
        return sch.get("type", "object")

    def _issues_chapter(self) -> dict:
        groups = []
        for key, title in ISSUE_GROUPS.items():
            items = [{"id": x["id"], "name": x["id"].removeprefix("iss-"), "title": x["title"], "when": {"zh": "", "en": ""},
                      "tags": [x.get("kind", "prompt")], "desc": x["desc"], "source": x.get("source", []), "related": x.get("related", [])}
                     for x in self._load(f"issues_{key}.json")]
            groups.append({"id": f"issues-{key}", "title": {k: v for k, v in title.items() if k != "page"}, "page": title["page"], "items": items})
        return {"summary": {"zh": "整理过程中发现的提示词问题、注释漂移与行为不符。只记录、未修改；每条都链回相关条目。",
                            "en": "Prompt problems, docstring drift and behaviour mismatches found while mapping. Recorded only; each links back to related entries."},
                "groups": groups}

    def _link_node_inputs(self) -> None:
        inputs = dict(NODE_INPUTS)
        layers = next(g for ch in self.chapters if ch["id"] == "system" for g in ch["groups"] if g["id"] == "system-layers")
        inputs["flow-model"] = [i["id"] for i in layers["items"]]
        for node, refs in inputs.items():
            see = self.items[node].setdefault("see", [])
            see.extend(r for r in refs if r in self.items and r not in see)

    # ---------- 提示词段 ----------
    def _collect_segments(self) -> dict[str, Segment]:
        segments: dict[str, Segment] = {}

        def add(text: str, entry: str, sources: list[str]) -> None:
            if not text or not text.strip():
                return
            seg = segments.setdefault(segment_sha(text), Segment(segment_sha(text), text))
            if entry not in seg.entries:
                seg.entries.append(entry)
            for s in sources:
                if s not in seg.sources:
                    seg.sources.append(s)

        for ch in self.chapters:
            if ch["id"] == "system":
                for it in ch["groups"][0]["items"]:
                    for p in it["prompts"]:
                        for line in p["text"].split("\n"):
                            if self.system_line_translatable(line):
                                add(line.strip(), it["id"], it["source"])
                continue
            if ch["id"] == "issues":
                continue
            for g in ch["groups"]:
                for it in g["items"]:
                    sources = [p for p in (s.split(":")[0].split("（")[0].strip() for s in it.get("source", []))
                               if p and (REPO / p).is_file()]
                    for p in it.get("prompts", []):
                        if not p.get("late"):
                            add(p["text"], it["id"], sources)
                    if it["id"].startswith("tool-"):
                        for row in it["table"]["rows"]:
                            add(row[2], f"{it['id']}#{row[0]}", sources)
        return segments

    @staticmethod
    def system_line_translatable(line: str) -> bool:
        return bool(line.strip()) and not _UNTRANSLATABLE_LINE.fullmatch(line.strip())

    def tool_by_name(self) -> dict[str, dict]:
        return {t["name"]: t for t in self.tools_export}
