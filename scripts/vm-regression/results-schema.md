# 回归结果格式

虚拟机跨平台回归（`docs/plan/vm-cross-platform-regression.md`）的各执行者（A1–A6）统一用这份格式交结果。
`apps/backend/tests/e2e_real/run_all.py` 直接产出它；原生套件（N）、沙箱（S）、平台契约（P）、桌面（UI）用例
由执行者按同样字段手写或用脚本转换，一台虚拟机一个文件。

## 文件

```jsonc
{
  "meta": {
    "env": "U24-default",          // 与每条结果的 env 相同；见下文「env 取值」
    "started_at": "2026-12-04T01:00:00+00:00",
    "git_head": "d957bb31…",        // 源码快照没有 .git 时为 "unknown"，此时在 notes 里写快照文件名
    "python": "…/.venv/bin/python", // 手写文件可省略 python / worker / backend_dir / work_dir
    "worker": "…/target/debug/terminal-worker",
    "backend_dir": "…/apps/backend",
    "work_dir": "…",                // 原始证据（数据根、日志）所在目录
    "notes": "可选：内核、sysctl 改动、构建变体等"
  },
  "summary": {"pass": 0, "fail": 0, "env": 0, "skip": 0},
  "suites": {                        // run_all 产出；手写文件可省略
    "functional": {
      "duration_s": 30.1,
      "data_root": "…/functional",
      "sandbox": {"status": "supported", "reason": "", "grants_enforceable": true},
      "backend_error_count": 0,
      "backend_errors": ["…最多 30 行"]
    }
  },
  "results": [ /* CaseResult，见下 */ ]
}
```

## CaseResult（每条断言一条）

| 字段 | 类型 | 说明 |
|---|---|---|
| `case_id` | string | 方案里的用例编号，细分时加后缀：`E1.S5`、`E3.batch25`、`E6.P1#0`、`S7`、`N1`。套件装配失败为 `<套件>:crash`，前置条件不满足为 `<套件>:preflight` |
| `name` | string | 这条断言说的是什么（中文一句话） |
| `env` | string | 环境标签，见下 |
| `verdict` | `pass` \| `fail` \| `env` \| `skip` | 见下 |
| `evidence` | string | 判定依据：实际值、退出码、差异位置、证据文件路径；≤ 2000 字符 |
| `log_excerpt` | string[] | 只在 `fail` 时填：这一步新出现的后端 ERROR / Traceback 行（≤ 10 行，每行 ≤ 300 字符）；手写时放关键日志行 |
| `duration_s` | number | 这一步的耗时（秒，距上一条记录） |

同一 `case_id` 可以有多条（一个场景多条断言）；用例的总结论 = 其中最差的一条（`fail` > `env` > `skip` > `pass`）。

## verdict

- `pass`：符合预期。
- `fail`：与预期不符。交回时执行者再分类写进 `evidence` 开头：`[产品缺陷]`、`[脚本问题]` 或 `[不稳定]`
  （同一用例重跑一次结论不同）。`run_all` 产出的 `fail` 没有前缀，由执行者补。
- `env`：环境不满足前提（缺依赖、镜像问题、虚拟化不支持），不算产品缺陷；`evidence` 写缺什么。
- `skip`：本环境下这条不适用（如沙箱确定不支持时的审批断言、非 Linux 的 fork 场景）；`evidence` 写理由。

## env 取值

`<代号>-<配置>`，代号取方案 §3：`U24`、`U22`、`DEB13`、`F43`、`ARCH`、`W11`；配置写与默认不同的地方，
如 `U24-default`、`U24-userns-unrestricted`、`DEB13-userns-off`、`W11-ja-cp932`。`run_all` 不给 `--env` 时自动生成
`linux/ubuntu-24.04/<内核>/<架构>`，正式回归一律显式传 `--env`。

## 交付

- 结果文件命名 `<env>.json`，放执行者的 scratch 目录；原始日志、截图、trace 放同目录下的 `<env>/`，`evidence` 里
  引用相对路径。
- 多次运行（如改 sysctl 前后）各一个文件，不合并。
