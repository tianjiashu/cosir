# 真实后端端到端（e2e_real）

真实后端进程 + 真实 Terminal Worker + OpenAI 兼容的假模型，经 HTTP / SSE 驱动业务场景。用于虚拟机跨平台回归
（`docs/plan/vm-cross-platform-regression.md` §5.3），不进默认 pytest：文件名都不以 `test_` 开头、本目录没有
conftest，`uv run pytest` 的收集数不受影响。

| 文件 | 用途 |
|---|---|
| `run_all.py` | 统一入口：按参数跑套件，结果写 JSON（字段见 `scripts/vm-regression/results-schema.md`） |
| `harness.py` | 拉起后端与假模型、HTTP 客户端、SSE 镜像、状态推送、心跳、占写锁 |
| `fake_llm.py` | 按用户消息里的关键字决定回复与工具调用的假模型 |
| `case_report.py` | 一条断言一条结果；失败时附上后端新出现的 ERROR / Traceback |
| `process_scan.py` | 列进程命令行（Linux 读 `/proc`，macOS 用 `ps`），找孤儿进程 |
| `state_diff.py` | 快照比较：实时镜像与冷重建、重启前后 |
| `functional.py` | E1：S1–S8 对话全链路 |
| `terminal_scenarios.py` | E2：T1–T6 终端、沙箱、超长输出、后台回投、fork 清理、填命令 |
| `batch_budget.py` | E3：同批 1 / 8 / 25 个终端调用均分篇幅、后台份额、重启一致、删除回收临时目录 |
| `perf.py` | E6：事件循环心跳基线（`SLOW_SQL_MS` 时跑慢存储变体，经 `slowsql/sitecustomize.py`） |
| `stream_repeat.py` | 三会话并发流式的重复探测（`COSIR_E2E_ROUNDS` 轮） |

## 在一台全新的 Linux 上跑

```bash
# 1. 依赖（Debian / Ubuntu 示例；Fedora 用 dnf 装 gcc make pkgconf-pkg-config libcap-devel，Arch 用 base-devel libcap）
sudo apt-get install -y build-essential pkg-config libcap-dev python3 git curl procps zsh
curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal && . "$HOME/.cargo/env"
curl -LsSf https://astral.sh/uv/install.sh | sh && export PATH="$HOME/.local/bin:$PATH"

# 2. 构建 Worker（产出 target/debug/terminal-worker 与 cosir-bwrap），同步后端依赖
cd <仓库根>
CARGO_BUILD_JOBS=4 cargo build -p cosir-terminal-worker
cd apps/backend && uv sync --frozen

# 3. 跑（缺省 functional terminal batch；perf、stream_repeat 按需加）
uv run python tests/e2e_real/run_all.py --env U24-default --work-dir ~/e2e/u24 --out ~/e2e/u24.json
uv run python tests/e2e_real/run_all.py perf --env U24-default --work-dir ~/e2e/u24-perf
SLOW_SQL_MS=30 uv run python tests/e2e_real/run_all.py perf --env U24-slowsql --work-dir ~/e2e/u24-slow
```

退出码：有 `fail` 为 1，否则 0。每个套件的数据根在 `--work-dir/<套件>/data`（后端控制台日志 `backend-*.log`，
结构化日志 `.cosir/logs/`），跑完保留，复查时直接看。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `COSIR_E2E_WORKER` | `<仓库>/target/debug/terminal-worker` | Worker 路径；找不到时各套件记 `env` |
| `COSIR_E2E_PYTHON` | 当前解释器 | 拉起后端与假模型的解释器（须能 `import app`） |
| `COSIR_E2E_BACKEND_DIR` | 本目录上两级（`apps/backend`） | `python -m app` 的工作目录 |
| `SLOW_SQL_MS` | 不设 | 只对 `perf` 生效 |
| `COSIR_E2E_ROUNDS` | 5 | 只对 `stream_repeat` 生效 |

数据根一律由 harness 经 `CODING_AGENT_DATA_DIR` 注入到各套件的临时目录，不会写用户主目录下的 `.cosir`。

## 平台差异

- 沙箱探测为「确定不支持」时：E1.S5 改为核对「切请求批准返回 409」并把审批部分记 `skip`；E2.T3 改为核对
  「新会话默认完全访问」，日常写法在完全访问下照跑。后端启动后先等 `GET /terminal/sandbox` 落定再建会话，
  所以这里测不到缺陷 B1（探测未落定时建的会话），B1 由 S6 单独测。
- E2.T4（停止持续 fork 的命令）只在 Linux 跑：macOS 每用户进程上限低，会拖累宿主。
- 命令都是 POSIX 写法，Windows 尚未适配（`process_scan` 在 Windows 上直接报错，不会假通过）。
- Ubuntu 的 `/etc/zsh/zshrc` 遇到 compaudit 不安全目录会停在提问上，zsh 相关用例超时时先按
  `.github/workflows/desktop-host.yml` 的「Install zsh」一步收回写权限。
