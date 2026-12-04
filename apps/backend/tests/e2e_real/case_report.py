"""端到端用例的结果记录：每条断言一条 ``CaseResult``，字段契约见 ``scripts/vm-regression/results-schema.md``。

``verdict`` 只有四种：``pass`` / ``fail``（产品或脚本问题，待人分类）/ ``env``（环境不满足前提，如缺依赖）/
``skip``（本环境下该断言不适用，``evidence`` 写理由）。``duration_s`` 是距上一条记录的耗时，即这条断言所在步骤的耗时。
失败时 ``log_excerpt`` 带上一条记录之后后端新出现的 ERROR / Traceback 行，便于不翻日志就能初判。
"""

from __future__ import annotations

import time
import traceback
from contextlib import contextmanager
from dataclasses import asdict, dataclass, field


@dataclass
class CaseResult:
    case_id: str
    name: str
    env: str
    verdict: str
    evidence: str = ""
    log_excerpt: list[str] = field(default_factory=list)
    duration_s: float = 0.0

    def to_json(self) -> dict:
        return asdict(self)


class CaseRecorder:
    """一个套件的记录器；``watch`` 登记的后端都参与日志摘录与收尾汇总。"""

    _EXCERPT_LINES = 10
    _EXCERPT_CHARS = 300

    def __init__(self, suite: str, env: str) -> None:
        self.suite, self.env = suite, env
        self.results: list[CaseResult] = []
        self.backends: list = []
        self._last = time.monotonic()
        self._seen_errors = 0

    def watch(self, backend) -> None:
        self.backends.append(backend)

    def error_lines(self) -> list[str]:
        return [line for b in self.backends for line in b.error_lines()]

    def _record(self, case_id: str, name: str, verdict: str, evidence: object) -> CaseResult:
        now = time.monotonic()
        errors = self.error_lines()
        fresh, self._seen_errors = errors[self._seen_errors :], len(errors)
        excerpt = (
            [ln[: self._EXCERPT_CHARS] for ln in fresh[: self._EXCERPT_LINES]]
            if verdict == "fail"
            else []
        )
        result = CaseResult(
            case_id,
            name,
            self.env,
            verdict,
            str(evidence)[:2000],
            excerpt,
            round(now - self._last, 2),
        )
        self._last = now
        self.results.append(result)
        print(f"{verdict.upper():4}  {case_id}  {name}  {str(evidence)[:300]}", flush=True)
        return result

    def check(self, case_id: str, name: str, ok: bool, evidence: object = "") -> bool:
        self._record(case_id, name, "pass" if ok else "fail", evidence)
        return ok

    def mark(self, case_id: str, name: str, verdict: str, evidence: object) -> None:
        """记一条不是单条断言得出的结论：``env`` / ``skip``，或套件中途崩溃的 ``fail``。"""
        assert verdict in ("fail", "env", "skip"), verdict
        self._record(case_id, name, verdict, evidence)

    @contextmanager
    def guard(self, case_id: str, name: str):
        """一个场景的保护罩：场景中途抛异常（等待超时、HTTP 失败）记一条 ``fail``，后续场景照常跑。"""
        try:
            yield
        except Exception:  # 任何异常都是这个场景的失败证据，记录后继续下一个场景
            self._record(case_id, f"{name}（中途异常）", "fail", traceback.format_exc(limit=4))
