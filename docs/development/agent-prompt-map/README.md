# Agent 提示词地图

同一份地图数据的三个页面，用浏览器直接打开，或在仓库根目录执行 `scripts/start-prompt-map.sh`：

- `index.html` · **数据流图**：运行中什么在流转、经哪个节点进模型，以及疑点清单。系统提示词与工具在这里只留入口卡片。
- `prompts.html` · **系统提示词**：整份系统提示词从头到尾铺开，可切换侧栏会话（主 Agent）与委派子 Agent 两个版本、中英两种语言；变量保持占位，文末是变量说明。正文由 `tooling/export_system_prompt.py` 调真实的 builder 导出，不手写。
- `tools.html` · **工具**：工具的描述与参数、工具相关的疑点。

各页互相链接、互相搜得到：落在别的页的条目直接跳过去，搜索结果里标着页名。

它是从代码整理出来的快照，不改业务代码；与代码的一致性靠下面的分工和漂移检查维持。

## 分工

- **中文**：用户只改 `prompts.zh.md` 里每段的 `zh` 块（`en` 块是只读参考，留空 `zh` = 保持英文）。
- **英文**：Agent 改代码里的英文，并同步 `data/*.json` 里的原文。
- 两边都改完后，Agent 跑 `--accept` 对齐基线、重新导出系统提示词与工具定义、重新生成页面。你改过的中文会跟着新英文带到新的段上，不用再填一次。

## 命令

```bash
scripts/start-prompt-map.sh                                                   # 用默认浏览器打开各页面（不重新生成）
python3 docs/development/agent-prompt-map/tooling/drift_check.py            # 完整检查
python3 docs/development/agent-prompt-map/tooling/drift_check.py --accept   # 对齐并重新生成页面
```

检查报四类：**确定变了**（锚点句、工具定义或系统提示词模板变了）、**中文改了**（按中文改代码英文）、**可能变了**（相关文件改过、目录多了新文件，允许误报）、**未对齐**（数据改了没对齐、数据里有指向不存在条目的引用、译文没过机器核对）。

## 提醒在哪出现

- Claude Code：`.claude/settings.json` 的 PostToolUse hook，Agent 每次 Edit / Write 承载提示词的文件后，提醒进它的上下文。用 shell 命令改文件不触发，靠完整检查兜底。
- 提交：`.pre-commit-config.yaml` 的 `prompt-map-drift`，只打印、不阻断。

## 目录

- `index.html`、`prompts.html`、`tools.html`：生成的单文件页面，各嵌全量章节数据
- `data/`：章节数据（说明文字人写，原文逐字），一章归哪一页在 `prompt_map.py` 的 `PAGES` 与 `CHAPTERS`；条目的 `source` 只供漂移检查定锚，页面不显示；`system_prompt_export.json` 与 `tools_export*.json` 由导出脚本生成（`--accept` 时刷新）；`system_prompt_vars.json` 是系统提示词的版本名、顶层块标题与变量说明（人写）
- `prompts.zh.md`：中文译文（系统提示词按行）；`baseline.json`：上次对齐的锚点与指纹
- `tooling/`：`prompt_map.py` 数据模型、`build_page.py` 生成页面、`page_shell.html` 各页共用的外壳、`map_page.html` 数据流图主体、`system_prompt_page.html` 系统提示词页主体、`doc_page.html` 文档页主体（工具页用）、`drift_check.py` 漂移检查、`translation_check.py` 译文机器核对、`zh_file.py` 译文文件读写、`export_tools.py` 与 `export_system_prompt.py` 只读导出
