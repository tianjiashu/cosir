"""本机 Terminal Worker 的平台沙箱能力：机器级事实，由进程内唯一的 :data:`worker_sandbox` 负责得出结论。

结论只有三种（``SandboxStatus``）。「这次没探出结论」必须与「确定不支持」分开：后者会让新会话默认完全访问权限、
禁止选请求批准，把一次偶发失败（临时目录、拉起进程）当成它，会在整个后端进程里悄悄关掉沙箱。分类在 worker 的
退出码里（``sandbox::PROBE_REFUSED_EXIT``，跨语言契约测试守着），这里只按码读。

消费方两种读法：会话默认权限与切换只看现状（:meth:`WorkerSandbox.peek`，HTTP 路径里不跑子进程），命令准入与
``GET /terminal/sandbox`` 等出结论（:meth:`WorkerSandbox.settle`）。lifespan 启动时就在后台开始探测，用户打开
界面时通常已有结论。
"""

from __future__ import annotations

import logging
import os
import subprocess
import threading
from concurrent.futures import Future
from typing import Literal

from pydantic import BaseModel, ConfigDict, computed_field

from app.common.config.constant import Constant
from app.common.config.logging.logger import log
from app.common.host_platform import HostPlatform
from app.tools.shell.command_environment import user_command_environment

SandboxStatus = Literal["supported", "unsupported", "inconclusive"]


class SandboxCapability(BaseModel):
    """一次探测的结论；也是 ``GET /terminal/sandbox`` 的响应。"""

    model_config = ConfigDict(frozen=True)
    status: SandboxStatus
    reason: str = ""

    @computed_field  # type: ignore[prop-decorator]  # pydantic 官方写法，mypy 不认装饰过的 property
    @property
    def grants_enforceable(self) -> bool:
        """这个平台能落实沙箱放行（只看平台、与探测无关，所以任何时候都有确定值）。配置页据此显示「终端沙箱」。"""
        return HostPlatform.current().sandbox_grants_enforceable

    def unavailable_note(self) -> str:
        """请求批准模式的命令因沙箱不可用而没启动时给模型的说明：确定不支持与暂时没结论的下一步不同。"""
        if self.status == "unsupported":
            return f"本机不支持终端沙箱：{self.reason}"
        return f"暂时无法确认本机终端沙箱（{self.reason}），稍后可重试这条命令"


class WorkerSandbox:
    """沙箱能力的唯一负责者：同一时刻只跑一个探测，只缓存确定的结论，没有结论时下次要结论再探。"""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._known: SandboxCapability | None = None
        self._probing: Future[SandboxCapability] | None = None

    def peek(self) -> SandboxCapability | None:
        """已有的确定结论；还没探出来时为 ``None``，不等待、不探测。"""
        return self._known

    def settle(self) -> SandboxCapability:
        """等出这次的结论：有确定结论直接返回，有探测在跑就等它，否则自己探一次。最长等一次探测的时限。"""
        with self._lock:
            if self._known is not None:
                return self._known
            probing = self._probing
            if probing is None:
                probing = self._probing = Future()
                owner = True
            else:
                owner = False
        if not owner:
            return probing.result()
        result = self._probe(os.environ.get(Constant.Terminal.WORKER_ENV, ""))
        with self._lock:
            if result.status != "inconclusive":
                self._known = result
            self._probing = None
        probing.set_result(result)
        return result

    def start(self) -> None:
        """在后台开始探测（lifespan 启动时调用一次），结论落进缓存供之后的 :meth:`peek`。"""
        threading.Thread(target=self.settle, name="sandbox-probe", daemon=True).start()

    @staticmethod
    def _probe(executable: str) -> SandboxCapability:
        """按实际 Worker 路径在最小沙箱里跑一条无副作用命令；退出码含义见 worker 的 ``ProbeVerdict``。"""
        if not executable:
            # 宿主恒注入 worker 路径，没有它只会是绕过宿主直跑或测试：不当成本机不支持，免得新会话被降成完全访问。
            return SandboxCapability(status="inconclusive", reason="Terminal Worker 尚未配置")
        try:
            result = subprocess.run(  # noqa: S603
                [executable, "--probe-sandbox"],
                capture_output=True,
                env=user_command_environment(),
                timeout=15,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            capability = SandboxCapability(status="inconclusive", reason=str(exc))
        else:
            reason = result.stderr.decode("utf-8", errors="replace")[-1500:].strip()
            if result.returncode == 0:
                capability = SandboxCapability(status="supported")
            elif result.returncode == Constant.Terminal.SANDBOX_PROBE_REFUSED_EXIT:
                capability = SandboxCapability(status="unsupported", reason=reason)
            else:
                capability = SandboxCapability(status="inconclusive", reason=reason)
        log.log(
            logging.WARNING if capability.status == "inconclusive" else logging.INFO,
            "terminal_sandbox_probed",
            extra={"msg": "沙箱探测结论（没有结论的下次再探）", "data": capability.model_dump()},
        )
        return capability


worker_sandbox = WorkerSandbox()
