# 临时：Linux 上的真实链路测试脚本（测完随分支删除，不合并）

从 `apps/backend` 目录、用后端 venv 的 Python 运行（脚本要 import app）：

    cd apps/backend
    uv run python ../../tmp-linux-e2e/terminal_scenarios.py "$PWD"   # 终端、沙箱、超长输出、后台回投、进程清理、填入
    uv run python ../../tmp-linux-e2e/functional.py "$PWD"           # 对话、投影、审批、附件、并发、重启
    uv run python ../../tmp-linux-e2e/perf.py "$PWD" linux           # 事件循环心跳
    SLOW_SQL_MS=30 uv run python ../../tmp-linux-e2e/perf.py "$PWD" linux-slow

前置：先 `cargo build`（在 apps/terminal-worker，产出 target/debug/terminal-worker 与 cosir-bwrap）。
harness 用 `target/debug/terminal-worker`，假模型 `fake_llm.py` 由 harness 自动拉起。
