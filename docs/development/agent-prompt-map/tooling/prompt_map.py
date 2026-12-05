"""提示词地图的数据模型：读入 `data/` 下的章节数据，装成页面用的章节，并列出全部「提示词段」。

提示词段是同步与翻译的单位：条目里的提示词原文（不含参数 schema JSON）与工具参数的字段描述，
按原文的 sha1 前 16 位去重。基线（`baseline.json`）、中文译文（`prompts.zh.md`）与页面都按这个
sha 对齐；原文一变 sha 就变，旧译文与旧基线自然对不上，不需要额外的版本号。
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
REPO = ROOT.parents[2]

CHAPTERS = [
    ("request", {"zh": "一次模型请求", "en": "One model request"}),
    ("flow", {"zh": "节点流转", "en": "Node flow"}),
    ("system", {"zh": "系统提示词", "en": "System prompt"}),
    ("tools", {"zh": "工具与参数", "en": "Tools and parameters"}),
    ("inject", {"zh": "交互中注入的文字", "en": "Text injected during the run"}),
    ("results", {"zh": "工具结果回流", "en": "Tool results back to the model"}),
    ("branch", {"zh": "支线与收尾", "en": "Side branches and endings"}),
    ("issues", {"zh": "提示词疑点清单", "en": "Prompt issues found"}),
]
ISSUE_GROUPS = {
    "sys": {"zh": "系统提示词", "en": "System prompt"},
    "tool": {"zh": "工具与参数", "en": "Tools"},
    "inj": {"zh": "交互中注入", "en": "Injected text"},
    "flow": {"zh": "流转、结果与支线", "en": "Flow, results, branches"},
}
# 节点条目补上「流入它的提示词」：章节数据各自成文，这几条跨章引用在装配时补齐。
NODE_INPUTS = {"flow-observe": ["inj-tool-image"]}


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
        self.chapters = [self._chapter(cid, title) for cid, title in CHAPTERS]
        self.items = {it["id"]: it for ch in self.chapters for g in ch["groups"] for it in g["items"]}
        self._link_node_inputs()
        self.segments = self._collect_segments()

    # ---------- 章节装配 ----------
    def _chapter(self, cid: str, title: dict) -> dict:
        if cid == "tools":
            ch = self._tools_chapter()
        elif cid == "issues":
            ch = self._issues_chapter()
        else:
            ch = self._load(f"{cid}.json")
        ch["id"], ch["title"] = cid, title
        return ch

    @staticmethod
    def _load(name: str):
        return json.loads((DATA / name).read_text())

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
        groups.append(self._load("tools_mech.json"))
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
            {"label": {"zh": "工具描述 description", "en": "Tool description"}, "text": md["description"], "vars": m.get("dynamic")},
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
            "table": {"headers": [{"zh": "参数", "en": "Param"}, {"zh": "类型", "en": "Type"}, {"zh": "可空", "en": "Null"},
                                  {"zh": "字段描述", "en": "Field description"}],
                      "rows": self._param_rows(md["parameters"])},
            "source": sorted({ex["handler_src"], ex["args_model_src"], *[s.split(":")[0] for s in m.get("source", [])]}),
            "issues": m.get("issues", []),
        }

    @classmethod
    def _param_rows(cls, params: dict, prefix: str = "") -> list[list[str]]:
        rows, defs = [], params.get("$defs", {})
        for key, sch in params.get("properties", {}).items():
            nullable = any(x.get("type") == "null" for x in sch.get("anyOf", []))
            rows.append([prefix + key, cls._param_type(sch), "✓" if nullable else "", sch.get("description", "")])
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
            groups.append({"id": f"issues-{key}", "title": title, "items": items})
        return {"summary": {"zh": "整理过程中发现的提示词问题、注释漂移与行为不符。只记录、未修改；每条都链回相关条目。",
                            "en": "Prompt problems, docstring drift and behaviour mismatches found while mapping. Recorded only; each links back to related entries."},
                "groups": groups}

    def _link_node_inputs(self) -> None:
        inputs = dict(NODE_INPUTS)
        layers = next(g for ch in self.chapters if ch["id"] == "system" for g in ch["groups"] if g["id"] == "system-layers")
        inputs["flow-model"] = [i["id"] for i in layers["items"]] + ["tool-mech-request", "tool-mech-protocol"]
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
            if ch["id"] == "issues":
                continue
            for g in ch["groups"]:
                for it in g["items"]:
                    sources = [p for p in (s.split(":")[0].split("（")[0].strip() for s in it.get("source", []))
                               if p and (REPO / p).is_file()]
                    for p in it.get("prompts", []):
                        if not p.get("late"):
                            add(p["text"], it["id"], sources)
                    if it["id"].startswith("tool-") and not it["id"].startswith("tool-mech-"):
                        for row in it["table"]["rows"]:
                            add(row[3], f"{it['id']}#{row[0]}", sources)
        return segments

    def tool_by_name(self) -> dict[str, dict]:
        return {t["name"]: t for t in self.tools_export}
