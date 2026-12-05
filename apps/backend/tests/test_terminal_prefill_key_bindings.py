"""填入在用户自定义按键绑定下也不会执行（真实 worker、zsh 与本仓集成脚本，经 ``terminal_write`` 新开终端）。

修复前：zsh 的提示符标记在 precmd 里，早于提示符展开与 ZLE 开启粘贴模式；提示符展开慢（主题里算 git 状态）
时，新开终端收到标记就填入，worker 按普通按键写进去，用户把 ``qq`` 绑成 accept-line，命令 5/5 次在没人按
回车时执行。现在填入只以粘贴送达，新开终端等行编辑器开启粘贴模式再填。
"""

from __future__ import annotations

import shutil
import time
import uuid
from pathlib import Path
from types import SimpleNamespace

import pytest
from terminal_test_support import ignore_session_changes, requires_terminal_worker, wait_until

from app.core.tool.schemas import ToolExecutionContext
from app.service import depends
from app.tools.terminal_runtime.session.session_service import TerminalSessionService
from app.tools.tool_handler.terminal.terminal_write import TerminalWriteTool
from tests.platform_marks import cross_platform

pytestmark = cross_platform

# 提示符展开 0.3 秒；qq 是一个会执行当前行的用户绑定。
SLOW_PROMPT_WITH_BINDING = (
    "setopt prompt_subst\nPROMPT='$(sleep 0.3)%# '\nbindkey 'qq' accept-line\n"
)


@requires_terminal_worker
@pytest.mark.skipif(shutil.which("zsh") is None, reason="zsh is not installed")
def test_a_filled_command_never_runs_through_user_key_bindings(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    home.mkdir()
    (home / ".zshrc").write_text(SLOW_PROMPT_WITH_BINDING)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("ZDOTDIR", str(home))
    monkeypatch.setenv("SHELL", shutil.which("zsh") or "zsh")

    for trial in range(3):
        terminals = TerminalSessionService(on_sessions_changed=ignore_session_changes)

        def accessor(terminals: TerminalSessionService = terminals) -> TerminalSessionService:
            return terminals

        # 进程单例带 lru_cache 接口（依赖重置时会调用），换成本轮的实例。
        accessor.cache_info = lambda: SimpleNamespace(currsize=0)  # type: ignore[attr-defined]
        accessor.cache_clear = lambda: None  # type: ignore[attr-defined]
        monkeypatch.setattr(depends, "get_terminal_session_service", accessor)
        marker = tmp_path / f"ran-{trial}"
        session_id = 500 + trial
        context = ToolExecutionContext(
            step_id="s",
            session_id=session_id,
            workspace_id=1,
            workspace_root=tmp_path,
            run_id=1, turn=1,
            tool_call_id=f"call-{uuid.uuid4().hex}",
        )
        try:
            observation = TerminalWriteTool().execute(
                terminal_id=None, command=f"echo RAN > {marker} qq", execution_context=context
            )
            assert observation.status == "success", observation.content
            runtime = terminals.session_runtimes(session_id)[0]
            # 给 shell 足够时间：若填入被当成按键，qq 会让这一行在这段时间里执行。
            time.sleep(1.0)
            assert not marker.exists(), f"trial {trial}: the filled command ran without Enter"
            assert runtime.prefill_pending is True
            assert runtime.user_input(b"\r") == "accepted"
            wait_until(lambda marker=marker: marker.exists(), timeout=5)
        finally:
            terminals.shutdown()
