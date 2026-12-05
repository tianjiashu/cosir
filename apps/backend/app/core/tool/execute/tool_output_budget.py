"""统一限制 ToolObservation 正文，超大输出的全文落盘到会话临时目录（见 ``FullOutputFile``）。

预算从哪来：一条模型响应可以同时发起多个调用，每条都卡在单条上限内，合起来仍可能一次塞进几万 token。所以
预算按批定、在执行前定：:meth:`ToolOutputBudget.per_call` 把 ``MAX_BATCH_OUTPUT_CHARS`` 按本批调用数均分
（不超过单条上限 ``MAX_OUTPUT_CHARS``、不低于 ``MIN_OUTPUT_CHARS``），``tools_node`` 写进每个调用的
``ToolExecutionContext.output_budget_chars``。不在整批执行完后再收缩较大的结果：终端等工具已在自己的那一次
截断里落盘全文，事后再裁要么套出第二份全文文件（模型跳两次才拿到原文），要么得记下旧标记的位置；执行前
定好，每个工具只在它本来就有的那一次截断里裁到份额。代价是小结果用不完的份额不让给大结果。

截断策略：模型可见 ``content`` 受这次调用的预算约束。超限时保留
**头尾两端**、中间以一行截断标记替代，而不是只留开头——终端日志、测试结果等工具输出的
结论与报错通常落在末尾，只留开头会让模型看不到关键信息。标记同时给出省略的字符数/行数
以及全文文件在哪（``FullOutputFile.location``），模型可据此按需读取全文。

预算口径：``头 + 标记 + 尾`` 的总长度不超过 ``max_chars``；头尾按 ``_HEAD_BUDGET_RATIO``
分配，切口回退/前推到整行边界，避免留下半行。标记长度取决于省略量、省略量又取决于预算，
为避免循环依赖，先按「最大可能位数」渲染标记取保守上界，再据此分配头尾预算；预算连标记都
装不下时退化为「只保留裁到预算内的标记」。

边界：截断只发生在模型通道。模型通道落盘的是完整正文（终端命令是整理后、不含控制序列的全文，
由 ``CommandOutput`` 边跑边写）；``display_data`` 不归这里截断（终端卡片只保留最近一段，见
``core/tool/terminal_output_window.py``）。

头尾算法的唯一一份实现是 :func:`fit_head_tail`：``CommandOutput`` 溢出后手里只有头尾两段，与
从这里裁一整段正文共用同一套切口与标记规则。
"""

from __future__ import annotations

from dataclasses import dataclass, replace

from app.common.config.constant import Constant
from app.common.config.logging.logger import log
from app.core.tool.execute.full_output_file import FullOutputFile
from app.core.tool.schemas import ToolExecutionContext, ToolObservation
from app.models.message_context.message_metadata.tool_message_metadata import ToolResultFacts

# 头尾预算分配：头部占比，其余给尾部。工具输出的结论/报错通常落在末尾，尾部必须保留；
# 该常量是头尾配比的唯一调节点。
_HEAD_BUDGET_RATIO = 0.5


def _render_truncation_marker(
    total_chars: int,
    omitted_chars: int,
    omitted_lines: int,
    location: str,
) -> str:
    """渲染夹在头尾之间的截断标记（纯函数，零 I/O）。

    参数:
        total_chars: 截断前正文的总字符数。
        omitted_chars: 被省略的字符数。
        omitted_lines: 被省略的行数（按 ``\\n`` 计）。
        location: 全文在哪的一句话（``FullOutputFile.location``）。

    返回:
        形如 ``"... [output truncated: omitted 3 of 5000 characters (7 lines); full
        output: <path>] ..."`` 的标记文本，首尾各带空行以便与正文分离。

    异常:
        无。

    副作用:
        无。
    """

    return (
        f"\n\n... [output truncated: omitted {omitted_chars} of {total_chars} characters "
        f"({omitted_lines} lines); {location}] ...\n\n"
    )


@dataclass(frozen=True)
class ClippedOutput:
    head: str
    marker: str
    tail: str

    @property
    def text(self) -> str:
        return self.head + self.marker + self.tail


def fit_head_tail(
    head: str,
    tail: str,
    *,
    total_chars: int,
    total_lines: int,
    location: str,
    max_chars: int,
) -> str:
    """拼接预算内保留的头尾文本及中间的截断标记。"""
    return clip_head_tail(head, tail, total_chars=total_chars, total_lines=total_lines,
                          location=location, max_chars=max_chars).text


def clip_head_tail(
    head: str,
    tail: str,
    *,
    total_chars: int,
    total_lines: int,
    location: str,
    max_chars: int,
) -> ClippedOutput:
    """从全文的前缀 ``head`` 与后缀 ``tail`` 里取「头 + 截断标记 + 尾」，总长不超过 ``max_chars``。

    调用方保证 ``head`` 至少有 ``max_chars`` 个字符或就是全文，``tail`` 同理；因此两个切片不会
    重叠。切口回退/前推到整行边界，避免留下半行；标记长度与省略量互相依赖，所以先用最大位数渲染
    保守上界。

    参数:
        head: 全文的前缀（可以就是全文）。
        tail: 全文的后缀（可以就是全文）。
        total_chars: 全文总字符数。
        total_lines: 全文总行数（按 ``\n`` 计）。
        location: 全文在哪的一句话（``FullOutputFile.location``），写进标记。
        max_chars: 「头 + 标记 + 尾」的总长度上限。

    异常:
        无。
    """

    digits = len(str(total_chars))
    marker_upper_bound = _render_truncation_marker(
        total_chars, 10**digits - 1, 10**digits - 1, location
    )
    if max_chars <= len(marker_upper_bound):
        # 预算连标记都装不下：退化为只保留标记本身（裁到预算内），不保留正文。
        marker = _render_truncation_marker(total_chars, total_chars, total_lines, location)
        return ClippedOutput("", marker[:max_chars], "")

    budget = max_chars - len(marker_upper_bound)
    head_len = min(budget, max(0, int(budget * _HEAD_BUDGET_RATIO)))
    tail_len = budget - head_len
    head_part = _snap_head_to_line_end(head[:head_len])
    tail_part = _snap_tail_to_line_start(tail[-tail_len:]) if tail_len and tail else ""
    marker = _render_truncation_marker(
        total_chars,
        total_chars - len(head_part) - len(tail_part),
        total_lines - head_part.count("\n") - tail_part.count("\n"),
        location,
    )
    return ClippedOutput(head_part, marker, tail_part)


def _snap_head_to_line_end(head: str) -> str:
    """把头部末端回退到最后一个换行之后，避免头部停在半行。"""

    cut = head.rfind("\n")
    return head[: cut + 1] if cut >= 0 else head


def _snap_tail_to_line_start(tail: str) -> str:
    """把尾部起点前推到第一个换行之后，避免尾部从半行开始。

    仅当换行之后还有内容时才前推：预算小于末行长度时，尾切片里唯一的换行就在末尾，
    此时前推会把尾部清空，反而不如保留这段半行。
    """

    cut = tail.find("\n")
    if 0 <= cut < len(tail) - 1:
        return tail[cut + 1 :]
    return tail


class ToolOutputBudget:
    """统一约束模型可见工具输出，超限内容的全文落盘到会话临时目录。"""

    @staticmethod
    def per_call(call_count: int) -> int:
        """同批 ``call_count`` 个调用时每个调用的正文上限（见模块说明）。"""
        tools = Constant.Tools
        share = tools.MAX_BATCH_OUTPUT_CHARS // max(call_count, 1)
        return min(tools.MAX_OUTPUT_CHARS, max(tools.MIN_OUTPUT_CHARS, share))

    def apply(
        self,
        observation: ToolObservation,
        execution_context: ToolExecutionContext,
    ) -> ToolObservation:
        """截断超大输出，全文落盘到会话临时目录。

        参数:
            observation: handler 返回的原始观察。
            execution_context: 当前 session/workspace 上下文。

        返回:
            未超限时返回原对象；超限时返回「头 + 截断标记 + 尾」的新对象，正文长度不超过
            ``execution_context.output_budget_chars``；全文文件在哪只写在截断标记里，模型凭它取回全文。

        异常:
            无。全文写入失败仅记日志并退化为纯截断。
        """

        content = observation.content or ""
        normalized_observation = (
            observation
            if observation.content is not None
            else replace(observation, content=content)
        )

        max_chars = execution_context.output_budget_chars
        # 未超限：原样返回，不加标记、不做复制。
        if len(content) <= max_chars:
            return normalized_observation

        # 超限：先把完整原文落盘，再把模型可见正文截断为「头 + 标记 + 尾」。
        full_output = self._save_full_output(normalized_observation, execution_context)
        # 截断是 core 的事实，记在结果事实上；文件系统据此不认这次结果里的读取证据（行号已不是模型所见）。
        facts = (normalized_observation.facts or ToolResultFacts()).model_copy(
            update={"content_truncated": True}
        )
        return replace(
            normalized_observation,
            content=self._truncate_content(content, full_output.location, max_chars),
            facts=facts,
        )

    @staticmethod
    def _truncate_content(content: str, location: str, max_chars: int) -> str:
        """把超限正文截断为「头 + 标记 + 尾」。

        参数:
            content: 截断前的完整正文。
            location: 全文在哪的一句话，写进标记。
            max_chars: 这次调用的正文上限。

        返回:
            保留头尾两端、中间带截断标记的正文；长度恒定不超过 ``max_chars``。

        异常:
            无。

        副作用:
            无（纯字符串处理）。
        """

        return fit_head_tail(
            content,
            content,
            total_chars=len(content),
            total_lines=content.count("\n"),
            location=location,
            max_chars=max_chars,
        )

    @staticmethod
    def _save_full_output(
        observation: ToolObservation, execution_context: ToolExecutionContext
    ) -> FullOutputFile:
        """把完整正文写进会话临时目录；失败只记日志，标记随之说明全文不可用。"""
        full_output = FullOutputFile.write_all(execution_context.session_id, observation.content or "")
        if full_output.error:
            log.warning(
                "tool_full_output_write_failed",
                extra={
                    "msg": "工具输出全文落盘失败，退化为纯截断",
                    "data": {
                        "tool_name": observation.tool_name,
                        "session_id": execution_context.session_id,
                        "error": full_output.error,
                    },
                },
            )
        return full_output
