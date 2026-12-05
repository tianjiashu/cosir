"""工具输出全文的落盘：超过模型预算的输出写进产生它的会话的临时目录，模型凭提示里的路径读回全文。

为什么在会话临时目录（``<系统 .cosir>/scratch/<会话 id>/tool-outputs/``）：全文是这个会话的东西，只被它的上下文
与从它分叉的会话引用。临时目录已有完整的生命周期——驱动前建好、会话删除提交后回收、启动时对账
（``service/session/session_scratch.py``）——文件随会话消失；文件工具与请求批准模式下的终端都能读整棵 scratch
（``ProtectedPaths``）。曾经写在工作区的 ``.cosir/tool-artifacts``：没有主人、从不回收，混进用户仓库被提交。

写入方有两个：输出预算对任何工具的超长结果一次写入（``ToolOutputBudget``），终端命令边跑边写
（``CommandOutput``）。每个文件至多 ``FULL_OUTPUT_MAX_BYTES``：写满就停、文件末尾留一行说明，给模型的提示也说
「只存了开头」。写盘失败只记原因（``error``），调用方退化为纯截断，主流程不受影响；本类不打日志，调用方在带
会话与调用标识的日志里报告（终端那一路在 worker 读线程里写，没有日志上下文）。
"""

from __future__ import annotations

import contextlib
from typing import IO
from uuid import uuid4

from app.common.config.constant import Constant
from app.common.path.system_cosir import session_scratch_dir

_DIR_NAME = "tool-outputs"


class FullOutputFile:
    """一个全文文件：创建即打开，``write`` 累积到上限为止，``close`` 后只剩 ``path`` / ``capped`` / ``error``。"""

    # 全文没存下来时截断标记里的那一句：被省略的部分拿不回来，告诉模型下一步怎么取。
    UNAVAILABLE = "full output not saved; to see the omitted part, call again with paging or a filter"

    def __init__(self, session_id: int) -> None:
        target = session_scratch_dir(session_id) / _DIR_NAME / f"{uuid4().hex}.txt"
        self.path = ""
        self.error = ""
        self.capped = False
        self._written = 0
        self._file: IO[str] | None = None
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            # 终端那一路要跨多次输出保持打开：这里不能用 with。
            self._file = open(target, "w", encoding="utf-8", newline="")  # noqa: SIM115
            self.path = str(target)
        except OSError as exc:
            self.error = f"{target}: {exc}"

    @classmethod
    def write_all(cls, session_id: int, text: str) -> FullOutputFile:
        """一次写入并关闭（输出预算用：全文已在内存里）。"""
        file = cls(session_id)
        file.write(text)
        file.close()
        return file

    @property
    def location(self) -> str:
        """给模型的截断提示里「全文在哪」那一句。"""
        if not self.path:
            return self.UNAVAILABLE
        if self.capped:
            megabytes = Constant.Tools.FULL_OUTPUT_MAX_BYTES // (1024 * 1024)
            return f"first {megabytes} MiB of the full output: {self.path}"
        return f"full output: {self.path}"

    def write(self, text: str) -> None:
        """写入一段；到上限后写一行说明并停写，之后的写入直接丢弃。"""
        if self._file is None or self.capped:
            return
        data = text.encode("utf-8")
        room = Constant.Tools.FULL_OUTPUT_MAX_BYTES - self._written
        if len(data) > room:
            # 按字节截到上限，丢掉被切开的半个字符。
            text = data[:room].decode("utf-8", errors="ignore")
            self.capped = True
        try:
            self._file.write(text)
            self._written += len(text.encode("utf-8"))
            if self.capped:
                self._file.write(
                    f"\n[cosir: output beyond {Constant.Tools.FULL_OUTPUT_MAX_BYTES} bytes was not saved]\n"
                )
        except OSError as exc:
            self.error = f"{self.path}: {exc}"
            self.path = ""
            self.close()

    def close(self) -> None:
        file, self._file = self._file, None
        if file is not None:
            with contextlib.suppress(OSError):
                file.close()
