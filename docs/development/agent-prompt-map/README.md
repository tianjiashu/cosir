# Agent 提示词地图

`index.html` 是一张单文件地图：影响 Agent 的提示词（系统提示词、工具与参数、交互中注入的文字、工具结果、支线与收尾）从哪来、在哪个节点流进模型。浏览器直接打开即可。

它是从代码整理出来的快照，不改业务代码；与代码的一致性靠下面的分工和漂移检查维持。

## 分工

- **中文**：用户只改 `prompts.zh.md` 里每段的 `zh` 块（`en` 块是只读参考，留空 `zh` = 保持英文）。
- **英文**：Agent 改代码里的英文，并同步 `data/*.json` 里的原文。
- 两边都改完后，Agent 跑 `--accept` 对齐基线、重新生成页面。

## 命令

```bash
python3 docs/development/agent-prompt-map/tooling/drift_check.py            # 完整检查
python3 docs/development/agent-prompt-map/tooling/drift_check.py --accept   # 对齐并重新生成 index.html
```

检查报四类：**确定变了**（锚点句或工具定义变了）、**中文改了**（按中文改代码英文）、**可能变了**（相关文件改过、目录多了新文件，允许误报）、**未对齐**（数据改了没对齐、译文没过机器核对）。

## 提醒在哪出现

- Claude Code：`.claude/settings.json` 的 PostToolUse hook，Agent 每次 Edit / Write 承载提示词的文件后，提醒进它的上下文。用 shell 命令改文件不触发，靠完整检查兜底。
- 提交：`.pre-commit-config.yaml` 的 `prompt-map-drift`，只打印、不阻断。

## 目录

- `data/`：章节数据（说明文字人写，原文逐字）、`tools_export*.json`（由注册表导出，`--accept` 时刷新）
- `prompts.zh.md`：中文译文；`baseline.json`：上次对齐的锚点与指纹
- `tooling/`：`prompt_map.py` 数据模型、`build_page.py` 生成页面、`drift_check.py` 漂移检查、`translation_check.py` 译文机器核对、`zh_file.py` 译文文件读写、`export_tools.py` 注册表导出、`page_template.html` 页面模板
