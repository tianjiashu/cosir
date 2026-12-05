#!/usr/bin/env bash

# 提示词地图启动脚本（macOS / Linux）。
# 负责用系统默认浏览器打开已生成的单文件页面：数据流图 index.html、工具 tools.html、系统提示词 prompts.html。
# 不重新生成页面，也不做对齐；页面比数据或译文旧时，先跑 docs/development/agent-prompt-map/tooling/drift_check.py --accept。

set -euo pipefail

readonly SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly REPOSITORY_ROOT="$(CDPATH= cd -- "${SCRIPT_DIR}/.." && pwd)"
readonly MAP_ROOT="${REPOSITORY_ROOT}/docs/development/agent-prompt-map"
# 系统提示词页最后开：后开的成为当前标签，调提示词主要看它。
readonly PAGES=("${MAP_ROOT}/index.html" "${MAP_ROOT}/tools.html" "${MAP_ROOT}/prompts.html")

log_step() {
    printf '[cosir] %s\n' "$1"
}

fail() {
    printf '[cosir] 错误：%s\n' "$1" >&2
    exit 1
}

require_command() {
    local command_name="$1"
    local install_hint="$2"

    if ! command -v "$command_name" >/dev/null 2>&1; then
        fail "未找到 ${command_name}。${install_hint}"
    fi
}

for page in "${PAGES[@]}"; do
    if [[ ! -f "${page}" ]]; then
        fail "未找到 ${page}。先生成页面：python3 docs/development/agent-prompt-map/tooling/build_page.py"
    fi
done

log_step "正在用默认浏览器打开提示词地图：数据流图与提示词页。"

if [[ "$(uname)" == "Darwin" ]]; then
    open "${PAGES[@]}"
else
    require_command "xdg-open" "Linux 通常由 xdg-utils 提供，请检查系统环境。"
    for page in "${PAGES[@]}"; do
        # xdg-open 一次只收一个文件；部分桌面环境会往标准输出写提示，丢掉它。
        xdg-open "${page}" >/dev/null
    done
fi
