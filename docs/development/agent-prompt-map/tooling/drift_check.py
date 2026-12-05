"""地图与代码的漂移检查。不改业务代码：只读源文件、只读导入工具注册表，与上次对齐时的基线比对。

基线 `baseline.json` 在对齐（`--accept`）时写下：每段提示词的锚点（这段英文在源码里逐字出现的几句）、
上次的中文指纹、被引用源文件的指纹，以及这些文件所在目录的文件清单。检查时报四类：

  确定变了   锚点句在源码里找不到了，或重新导出的工具定义、系统提示词模板变了 → 更新地图原文与中文
  中文改了   prompts.zh.md 里的中文与基线不同（用户改的）→ 按中文改代码里的英文；
             对齐时这段中文跟着新英文走，不用再填一次
  可能变了   被引用的文件改过但锚点还在、目录里多了新文件、这段原文没有锚点 → 看一眼（允许误报）
  未对齐     地图数据或译文改了还没 --accept；数据里有指向不存在条目的引用；译文没过机器核对

用法：
  drift_check.py               完整检查（含重新导出工具定义），打印报告
  drift_check.py --accept      对齐：重新导出工具、补齐 prompts.zh.md、写基线、生成两个页面（数据流图与提示词页）；
                               还有「确定变了」没处理时拒绝，除非加 --force
  drift_check.py --hook        Claude Code PostToolUse hook：从 stdin 读这次编辑，只看被改的文件，
                               有关时把提醒交给 Agent 的上下文；永远退出 0
  drift_check.py --precommit F...  pre-commit：只看暂存的文件，打印提醒，永远退出 0
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REPO = ROOT.parents[2]
BASELINE = ROOT / "baseline.json"
BACKEND = REPO / "apps/backend"
REL_ROOT = ROOT.relative_to(REPO).as_posix()
ANCHORS_PER_SEGMENT = 3
_CORPUS_SUFFIXES = {".py", ".md", ".json"}


def _sha(data: bytes) -> str:
    return hashlib.sha1(data).hexdigest()[:16]


def _rel(path: str) -> str | None:
    p = Path(path)
    p = (p if p.is_absolute() else REPO / p).resolve()
    try:
        return p.relative_to(REPO).as_posix()
    except ValueError:
        return None


class Baseline:
    """上次对齐时的事实；只由 --accept 写入。"""

    def __init__(self, data: dict) -> None:
        self.segments: dict[str, dict] = data.get("segments", {})
        self.files: dict[str, str] = data.get("files", {})
        self.dirs: dict[str, list[str]] = data.get("dirs", {})
        self.tools_sha: str = data.get("tools_sha", "")

    @classmethod
    def load(cls) -> Baseline:
        return cls(json.loads(BASELINE.read_text())) if BASELINE.exists() else cls({})

    def segments_in(self, rel: str) -> list[tuple[str, dict]]:
        return [(sha, s) for sha, s in self.segments.items() if rel in s["sources"] or any(f == rel for f, _ in s["anchors"])]

    @staticmethod
    def missing_anchors(seg: dict, texts: dict[str, str]) -> list[str]:
        return [a for f, a in seg["anchors"] if f in texts and a not in texts[f]]


class Corpus:
    """可能承载提示词的源文件全文，用于找锚点与核对锚点。"""

    def __init__(self) -> None:
        self.texts: dict[str, str] = {}
        for p in (BACKEND / "app").rglob("*"):
            if p.suffix in _CORPUS_SUFFIXES and "__pycache__" not in p.parts and p.is_file():
                self.texts[p.relative_to(REPO).as_posix()] = p.read_text(errors="ignore")

    @staticmethod
    def candidates(src: str) -> list[str]:
        """原文里适合当锚点的片段：按标点切到子句（源码常把长句拆成相邻字符串字面量，整句搜不到），
        够长、有字母、不含模板变量；长的优先。"""
        out = []
        for line in src.splitlines():
            for piece in re.split(r"(?<=[.!?;:,])\s+|\s+[—–]\s+", line.strip().lstrip("-*0123456789. ").strip()):
                piece = piece.strip()
                if len(piece) >= 20 and re.search(r"[A-Za-z]{3}", piece) and "{" not in piece:
                    out.append(piece)
        return sorted(dict.fromkeys(out), key=len, reverse=True)

    def find(self, sentence: str, prefer: list[str]) -> str | None:
        forms = {sentence, sentence.replace('"', '\\"'), sentence.replace("'", "\\'")}
        for f in [*prefer, *self.texts]:
            text = self.texts.get(f)
            if text and any(x in text for x in forms):
                return f
        return None

    def anchors(self, src: str, prefer: list[str]) -> list[list[str]]:
        found: list[list[str]] = []
        for sent in self.candidates(src):
            f = self.find(sent, prefer)
            if f:
                text = self.texts[f]
                form = next(x for x in (sent, sent.replace('"', '\\"'), sent.replace("'", "\\'")) if x in text)
                found.append([f, form])
                if len(found) == ANCHORS_PER_SEGMENT:
                    break
        return found


def _run_export(script: str, tmp: str) -> Path:
    """在后端虚拟环境里跑一个只读导出脚本（数据目录指向临时目录，不碰真实数据），返回输出文件。"""
    out = Path(tmp) / "export.json"
    env = {**os.environ, "PYTHONPATH": str(BACKEND), "CODING_AGENT_DATA_DIR": tmp}
    subprocess.run([str(BACKEND / ".venv/bin/python"), str(ROOT / "tooling" / script), str(out)],
                   cwd=BACKEND, env=env, check=True, capture_output=True, text=True)
    return out


def export_tools() -> tuple[list, dict]:
    """注册表导出的工具定义与 Windows 版 execute_terminal 参数。"""
    with tempfile.TemporaryDirectory() as tmp:
        out = _run_export("export_tools.py", tmp)
        return json.loads(out.read_text()), json.loads(out.with_name("export.windows.json").read_text())


def export_system_prompt() -> dict[str, str]:
    """真实 builder 导出的系统提示词模板，{版本: 全文}。"""
    with tempfile.TemporaryDirectory() as tmp:
        return json.loads(_run_export("export_system_prompt.py", tmp).read_text())


def _tools_sha(tools: list, windows: dict) -> str:
    return _sha(json.dumps([tools, windows], sort_keys=True, ensure_ascii=False).encode())


# ---------------------------------------------------------------- 完整检查
def check() -> dict[str, list[str]]:
    sys.path.insert(0, str(ROOT / "tooling"))
    import zh_file
    from prompt_map import DATA, PromptMap
    from translation_check import problems

    base, corpus, pm, zh = Baseline.load(), Corpus(), PromptMap(), zh_file.read()
    report: dict[str, list[str]] = {"确定变了": [], "中文改了": [], "可能变了": [], "未对齐": []}
    if not base.segments:
        report["未对齐"].append("还没有基线：跑 drift_check.py --accept")
        return report

    hit: set[str] = set()
    for sha, seg in base.segments.items():
        gone = Baseline.missing_anchors(seg, corpus.texts)
        if gone:
            hit.add(sha)
            report["确定变了"].append(f"{', '.join(seg['entries'])}：找不到「{gone[0][:70]}」")
    tools, windows = export_tools()
    if _tools_sha(tools, windows) != base.tools_sha:
        old = {t["name"]: t for t in json.loads((DATA / "tools_export.json").read_text())}
        new = {t["name"]: t for t in tools}
        for name in sorted(set(old) | set(new)):
            if name not in old:
                report["确定变了"].append(f"新增工具 {name}：补 tools_meta.json 再 --accept")
            elif name not in new:
                report["确定变了"].append(f"工具 {name} 已删除：从 tools_meta.json 去掉再 --accept")
            elif old[name]["model_def"] != new[name]["model_def"] or old[name]["deferred"] != new[name]["deferred"]:
                report["确定变了"].append(f"tool-{name}：工具描述或参数变了")
        if windows != json.loads((DATA / "tools_export.windows.json").read_text()):
            report["确定变了"].append("tool-execute_terminal：Windows 参数 schema 变了")
    system_now, system_old = export_system_prompt(), json.loads((DATA / "system_prompt_export.json").read_text())
    for variant in sorted(set(system_now) | set(system_old)):
        old, new = system_old.get(variant, "").split("\n"), system_now.get(variant, "").split("\n")
        if old != new:
            changed_lines = len(set(new) - set(old)) + len(set(old) - set(new))
            report["确定变了"].append(f"系统提示词（{variant}）变了约 {changed_lines} 行：--accept 重新导出，补译新行")

    for sha, seg in base.segments.items():
        now = _sha(zh.get(sha, "").encode())
        if now != seg["zh_sha"]:
            report["中文改了"].append(f"{', '.join(seg['entries'])}（seg {sha}）")

    changed = sorted(f for f, h in base.files.items() if (REPO / f).is_file() and _sha((REPO / f).read_bytes()) != h)
    for f in changed:
        names = sorted({e for sha, s in base.segments_in(f) if sha not in hit for e in s["entries"]})
        if names:
            report["可能变了"].append(f"{f} 改过（锚点都还在）：{', '.join(names[:8])}{' …' if len(names) > 8 else ''}")
    for d, listed in base.dirs.items():
        fresh = sorted(p.name for p in (REPO / d).glob("*.py") if p.name not in listed)
        if fresh:
            report["可能变了"].append(f"{d}/ 多了新文件 {', '.join(fresh)}：确认是否带新提示词")

    if set(pm.segments) != set(base.segments):
        report["未对齐"].append(f"地图数据改过还没对齐：新增 {len(set(pm.segments) - set(base.segments))} 段、"
                              f"去掉 {len(set(base.segments) - set(pm.segments))} 段 → --accept")
    unmatched = pm.unmatched_marks()
    if unmatched:
        report["未对齐"].append(f"{len(unmatched)} 处动态值标注在原文里找不到（改 tools_meta.json 的 dynamics）：{', '.join(unmatched[:6])}")
    dangling = pm.dangling_links()
    if dangling:
        report["未对齐"].append(f"地图数据里有悬空引用（指向不存在的条目）：{', '.join(dangling[:8])} → 修 data/")
    bad = [sha for sha, text in zh.items() if sha in pm.segments and problems(pm.segments[sha].src, text)]
    if bad:
        report["未对齐"].append(f"{len(bad)} 段译文没过机器核对（页面照英文显示）：{', '.join(bad[:6])}")
    return report


# ---------------------------------------------------------------- 对齐
def accept(force: bool) -> None:
    sys.path.insert(0, str(ROOT / "tooling"))
    import build_page
    import zh_file
    from prompt_map import DATA, PromptMap

    base, corpus = Baseline.load(), Corpus()
    # 导出的部分（工具定义、系统提示词）重新导出就是「更新地图原文」，先刷新再判断有没有没跟上的手写原文。
    tools, windows = export_tools()
    exports = {"tools_export.json": tools, "tools_export.windows.json": windows, "system_prompt_export.json": export_system_prompt()}
    previous = {name: (DATA / name).read_text() for name in exports}
    for name, value in exports.items():
        (DATA / name).write_text(json.dumps(value, ensure_ascii=False, indent=1))
    # 锚点丢了、但地图里这段原文还没改（sha 仍在）= 代码已变、手写的地图数据没跟上；这时对齐会把过期原文认作基线。
    current = PromptMap().segments
    unresolved = [s["entries"] for sha, s in base.segments.items()
                  if sha in current and Baseline.missing_anchors(s, corpus.texts)]
    if unresolved and not force:
        for name, text in previous.items():  # 拒绝对齐时不留下半截状态
            (DATA / name).write_text(text)
        sys.exit(f"还有 {len(unresolved)} 段「确定变了」没更新地图原文（如 {unresolved[0]}）。先改 data/，或加 --force。")
    pm = PromptMap()
    before = zh_file.read()
    # 中文与基线不同、而原文已经变了 = 用户照这段中文改了英文：新段本来就是按它写的，中文带过去
    edited = {sha: base.segments[sha]["entries"] for sha in before
              if sha not in pm.segments and sha in base.segments and _sha(before[sha].encode()) != base.segments[sha]["zh_sha"]}
    stale = zh_file.write(pm, zh_file.carried(pm, before, edited))
    zh = zh_file.read()
    carried = sum(1 for sha in zh if sha not in before)

    segments, files = {}, {}
    for seg in pm.segments.values():
        anchors = corpus.anchors(seg.src, seg.sources)
        segments[seg.sha] = {"entries": seg.entries, "sources": seg.sources, "anchors": anchors,
                             "zh_sha": _sha(zh.get(seg.sha, "").encode())}
        for f in [*seg.sources, *(a[0] for a in anchors)]:
            files.setdefault(f, _sha((REPO / f).read_bytes()))
    dirs = {}
    for f in files:
        d = Path(f).parent.as_posix()
        if f.endswith(".py"):
            dirs[d] = sorted(p.name for p in (REPO / d).glob("*.py"))
    BASELINE.write_text(json.dumps({"segments": segments, "files": dict(sorted(files.items())), "dirs": dict(sorted(dirs.items())),
                                    "tools_sha": _tools_sha(tools, windows)}, ensure_ascii=False, indent=1))
    result = build_page.build(PromptMap())
    anchored = sum(1 for s in segments.values() if s["anchors"])
    print(f"已对齐：{len(segments)} 段（{anchored} 段有锚点），监视 {len(files)} 个文件、{len(dirs)} 个目录；"
          f"页面 {result}；中文带到新段 {carried} 段，丢弃过期译文 {len(stale) - carried} 段")


# ---------------------------------------------------------------- 编辑时提醒
def remind(paths: list[str]) -> str:
    """只看被改的文件，返回给人或 Agent 的提醒；无关时返回空串。只读基线和被改文件，保持毫秒级。"""
    base = Baseline.load()
    lines = []
    for raw in paths:
        rel = _rel(raw)
        if rel is None:
            continue
        if rel.startswith(REL_ROOT + "/") and (rel.endswith("prompts.zh.md") or "/data/" in rel):
            lines.append(f"- 改了地图的 {rel.removeprefix(REL_ROOT + '/')}：核对完跑 `python3 {REL_ROOT}/tooling/drift_check.py --accept` 对齐并重新生成页面。")
            continue
        segs = base.segments_in(rel)
        in_dir = Path(rel).parent.as_posix() in base.dirs and rel.endswith(".py")
        if not segs and not in_dir:
            continue
        path = REPO / rel
        text = {rel: path.read_text(errors="ignore")} if path.is_file() else {rel: ""}
        sure = sorted({e for _, s in segs if Baseline.missing_anchors(s, text) for e in s["entries"]})
        maybe = sorted({e for _, s in segs for e in s["entries"]} - set(sure))
        if sure:
            lines.append(f"- {rel}：这些条目的英文原文已变，地图要更新：{', '.join(sure[:10])}")
        if maybe:
            lines.append(f"- {rel}：承载这些条目的提示词，确认是否改到了原文（允许误报）：{', '.join(maybe[:10])}{' …' if len(maybe) > 10 else ''}")
        if not segs and in_dir and Path(rel).name not in base.dirs[Path(rel).parent.as_posix()]:
            lines.append(f"- {rel} 是提示词目录里的新文件：确认是否带新提示词")
    if not lines:
        return ""
    return ("Agent 提示词地图（docs/development/agent-prompt-map）可能与代码不一致：\n" + "\n".join(lines)
            + f"\n处理：更新 data/*.json 的原文与 prompts.zh.md 的中文，跑 `python3 {REL_ROOT}/tooling/drift_check.py --accept`。")


def _print_report(report: dict[str, list[str]]) -> None:
    base = Baseline.load()
    unanchored = sum(1 for s in base.segments.values() if not s["anchors"])
    note = f"（{unanchored} 段没有锚点：运行时拼出的模板或本机配置，只靠文件级提醒）"
    if not sum(len(v) for v in report.values()):
        print("提示词地图与代码一致。" + note)
        return
    for kind, rows in report.items():
        if rows:
            print(f"【{kind}】{len(rows)}")
            for r in rows:
                print("  -", r)
    print(note)


if __name__ == "__main__":
    args = sys.argv[1:]
    if args[:1] == ["--hook"]:
        try:
            event = json.load(sys.stdin)
            inp = event.get("tool_input", {})
            msg = remind([inp["file_path"]] if "file_path" in inp else [])
            if msg:
                print(json.dumps({"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": msg}}, ensure_ascii=False))
        except Exception as exc:  # hook 只是提醒，任何失败都不能打断编辑
            print(f"prompt-map hook 跳过：{exc}", file=sys.stderr)
        sys.exit(0)
    if args[:1] == ["--precommit"]:
        msg = remind(args[1:])
        if msg:
            print(msg)
        sys.exit(0)
    if args[:1] == ["--accept"]:
        accept(force="--force" in args)
    else:
        _print_report(check())
