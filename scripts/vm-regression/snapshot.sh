#!/usr/bin/env bash
# 把当前工作树（含未提交、未暂存与未跟踪但未被忽略的改动）打成 tar.gz，供 `limactl copy` 拷进虚拟机构建。
#
# 用法：scripts/vm-regression/snapshot.sh <输出路径.tar.gz>
#
# 文件清单取自 `git ls-files -co --exclude-standard`：遵守 .gitignore（target/、node_modules/、.venv/、各种缓存、
# test-results 都被它排除），读的是磁盘上的当前内容而不是提交；已删除但仍在索引里的文件跳过。只读 git、不改动
# 索引或工作树（不 stash、不切分支）。另外再按路径排除一遍构建产物与本机私有目录，防 .gitignore 漏写：
# .git/、.claude/（本机 Agent 会话与私有设置）、.env 类文件。包内顶层目录为 cosir/。
set -euo pipefail

out=${1:?用法：snapshot.sh <输出路径.tar.gz>}
repo=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
mkdir -p "$(dirname "$out")"
out=$(cd "$(dirname "$out")" && pwd)/$(basename "$out")
list=$(mktemp)
trap 'rm -f "$list"' EXIT

exclude='(^|/)(\.git|target|node_modules|\.venv[^/]*|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.uv-cache[^/]*|test-results[^/]*|playwright-report)(/|$)|^\.claude/|(^|/)\.env(\.[^/]*)?$'
cd "$repo"
git ls-files -z -co --exclude-standard \
  | while IFS= read -r -d '' path; do
      [[ -f "$path" || -L "$path" ]] || continue
      [[ "$path" =~ $exclude ]] && [[ "$path" != *.env.example ]] && continue
      printf 'cosir/%s\0' "$path"
    done >"$list"

count=$(tr -cd '\0' <"$list" | wc -c | tr -d ' ')
# 包内顶层目录叫 cosir/：在仓库的上一级、经一个指向仓库的同名链接打包，不依赖 GNU tar 的 --transform。
stage=$(mktemp -d)
trap 'rm -f "$list"; rm -rf "$stage"' EXIT
ln -s "$repo" "$stage/cosir"
COPYFILE_DISABLE=1 tar -C "$stage" -czf "$out" --null -T "$list"
echo "快照：$out（$count 个文件，$(du -h "$out" | cut -f1)，HEAD $(git rev-parse --short HEAD)）"
