# Agent 提示词地图

同一份地图数据的两个页面，用浏览器直接打开，或在仓库根目录执行 `scripts/start-prompt-map.sh`：

- `index.html` · **数据流图**：运行中什么在流转、经哪个节点进模型。系统提示词与工具在这里只留入口卡片。
- `prompts.html` · **提示词页**：会话创建时固化的文字，按模型读到的顺序铺开——系统提示词的七个块（各自的内部条目紧跟在后面）、工具的描述与参数、相关的疑点。调提示词在这里读。

两边互相链接、互相搜得到：「相关」「疑点」「被引用」落在另一页时直接跳过去，搜索结果里属于另一页的条目标着页名。

它是从代码整理出来的快照，不改业务代码；与代码的一致性靠下面的分工和漂移检查维持。

## 分工

- **中文**：用户只改 `prompts.zh.md` 里每段的 `zh` 块（`en` 块是只读参考，留空 `zh` = 保持英文）。
- **英文**：Agent 改代码里的英文，并同步 `data/*.json` 里的原文。
- 两边都改完后，Agent 跑 `--accept` 对齐基线、重新生成两个页面。你改过的中文会跟着新英文带到新的段上，不用再填一次。

## 命令

```bash
scripts/start-prompt-map.sh                                                   # 用默认浏览器打开两个页面（不重新生成）
python3 docs/development/agent-prompt-map/tooling/drift_check.py            # 完整检查
python3 docs/development/agent-prompt-map/tooling/drift_check.py --accept   # 对齐并重新生成两个页面
```

检查报四类：**确定变了**（锚点句或工具定义变了）、**中文改了**（按中文改代码英文）、**可能变了**（相关文件改过、目录多了新文件，允许误报）、**未对齐**（数据改了没对齐、数据里有指向不存在条目的引用、译文没过机器核对）。

## 提醒在哪出现

- Claude Code：`.claude/settings.json` 的 PostToolUse hook，Agent 每次 Edit / Write 承载提示词的文件后，提醒进它的上下文。用 shell 命令改文件不触发，靠完整检查兜底。
- 提交：`.pre-commit-config.yaml` 的 `prompt-map-drift`，只打印、不阻断。

## 目录

- `index.html`、`prompts.html`：生成的两个单文件页面，各嵌全量章节数据
- `data/`：章节数据（说明文字人写，原文逐字），一章归哪一页在 `prompt_map.py` 的 `PAGES` 与 `CHAPTERS`；条目的 `source`（源码文件与行号）只供漂移检查定锚，页面不显示；`tools_export*.json`（由注册表导出，`--accept` 时刷新）
- `prompts.zh.md`：中文译文，按页成组；`baseline.json`：上次对齐的锚点与指纹
- `tooling/`：`prompt_map.py` 数据模型、`build_page.py` 生成页面、`page_shell.html` 两页共用的外壳、`map_page.html` 数据流图主体、`prompts_page.html` 提示词页主体、`drift_check.py` 漂移检查、`translation_check.py` 译文机器核对、`zh_file.py` 译文文件读写、`export_tools.py` 注册表导出
