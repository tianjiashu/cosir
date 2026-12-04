"""真实后端端到端的统一入口：按参数跑套件，结果写成一份 JSON（契约见 ``scripts/vm-regression/results-schema.md``）。

用法（在 ``apps/backend`` 下，用后端 venv）::

    uv run python tests/e2e_real/run_all.py [套件 ...] [--out 结果.json] [--env 环境标签] [--work-dir 目录]

套件：``functional``（E1）、``terminal``（E2）、``batch``（E3）、``perf``（E6）、``stream_repeat``；缺省跑前三个。
每个套件在 ``--work-dir`` 下有自己的数据根与工作区，跑完保留供排查。有任何 ``fail`` 时退出码为 1。
"""

from __future__ import annotations

import argparse
import datetime as dt
import importlib
import json
import platform
import subprocess
import sys
import tempfile
import time
import traceback
from pathlib import Path

from case_report import CaseRecorder
from harness import BACKEND_DIR, PY, REPO, WORKER

SUITES = {
    "functional": "functional",
    "terminal": "terminal_scenarios",
    "batch": "batch_budget",
    "perf": "perf",
    "stream_repeat": "stream_repeat",
}
DEFAULT_SUITES = ["functional", "terminal", "batch"]
# 汇总里每个套件最多带多少行后端错误日志（全文在各套件的数据根里）。
_SUMMARY_ERROR_LINES = 30


def _auto_env() -> str:
    """``系统/发行版-版本/内核/架构``，如 ``linux/ubuntu-24.04/6.8.0-51-generic/aarch64``。"""
    distro = platform.system().lower()
    os_release = Path("/etc/os-release")
    if os_release.exists():
        fields = dict(
            line.split("=", 1) for line in os_release.read_text().splitlines() if "=" in line
        )
        distro = f"{fields.get('ID', 'linux').strip(chr(34))}-{fields.get('VERSION_ID', 'rolling').strip(chr(34))}"
    elif sys.platform == "darwin":
        distro = f"macos-{platform.mac_ver()[0]}"
    return f"{platform.system().lower()}/{distro}/{platform.release()}/{platform.machine()}"


def _git_head() -> str:
    try:
        return subprocess.run(
            ["git", "rev-parse", "HEAD"], cwd=REPO, capture_output=True, text=True, check=True
        ).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return "unknown"  # 源码快照没有 .git，属预期


def _run_suite(name: str, env: str, work: Path) -> tuple[CaseRecorder, float]:
    rec = CaseRecorder(name, env)
    t0 = time.monotonic()
    if not Path(WORKER).is_file():
        rec.mark(
            f"{name}:preflight",
            "Terminal Worker 可执行文件存在",
            "env",
            f"找不到 {WORKER}：先 cargo build -p cosir-terminal-worker，或设 COSIR_E2E_WORKER",
        )
        return rec, 0.0
    root = work / name
    root.mkdir(parents=True, exist_ok=True)
    try:
        importlib.import_module(SUITES[name]).run(rec, root)
    except Exception:  # 套件装配或收尾崩溃：记一条失败，继续跑下一个套件
        rec.mark(f"{name}:crash", "套件未跑完", "fail", traceback.format_exc(limit=6))
    return rec, round(time.monotonic() - t0, 1)


def main() -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument(
        "suites", nargs="*", help=f"可选 {', '.join(SUITES)}；缺省 {' '.join(DEFAULT_SUITES)}"
    )
    parser.add_argument(
        "--out", type=Path, default=None, help="结果 JSON 路径，缺省写到 work-dir/results.json"
    )
    parser.add_argument("--env", default=None, help="环境标签（如 U24-default），缺省自动生成")
    parser.add_argument(
        "--work-dir", type=Path, default=None, help="数据根与工作区的父目录，缺省新建临时目录"
    )
    args = parser.parse_args()
    unknown = set(args.suites) - set(SUITES)
    if unknown:
        parser.error(f"未知套件 {sorted(unknown)}，可选 {list(SUITES)}")

    env = args.env or _auto_env()
    work = (args.work_dir or Path(tempfile.mkdtemp(prefix="cosir-e2e-"))).resolve()
    work.mkdir(parents=True, exist_ok=True)
    out = args.out or work / "results.json"
    started = dt.datetime.now(dt.UTC).isoformat(timespec="seconds")

    results, suites_meta = [], {}
    for name in args.suites or DEFAULT_SUITES:
        print(f"\n=== {name}", flush=True)
        rec, elapsed = _run_suite(name, env, work)
        results += [r.to_json() for r in rec.results]
        errors = rec.error_lines()
        suites_meta[name] = {
            "duration_s": elapsed,
            "data_root": str(work / name),
            "sandbox": next((b.sandbox for b in rec.backends if b.sandbox), {}),
            "backend_error_count": len(errors),
            "backend_errors": [line[:400] for line in errors[:_SUMMARY_ERROR_LINES]],
        }

    counts = {v: sum(r["verdict"] == v for r in results) for v in ("pass", "fail", "env", "skip")}
    report = {
        "meta": {
            "env": env,
            "started_at": started,
            "git_head": _git_head(),
            "python": PY,
            "worker": WORKER,
            "backend_dir": str(BACKEND_DIR),
            "work_dir": str(work),
        },
        "summary": counts,
        "suites": suites_meta,
        "results": results,
    }
    out.write_text(json.dumps(report, ensure_ascii=False, indent=1))
    print(
        f"\n{counts}  后端错误日志行数：{ {k: v['backend_error_count'] for k, v in suites_meta.items()} }"
    )
    print(f"结果：{out}")
    return 1 if counts["fail"] else 0


if __name__ == "__main__":
    sys.exit(main())
