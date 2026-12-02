"""冷重建：只依据规范会话事实（Session、Run、context 行）以纯函数装配 Session 级 Transport 快照。

与实时投影（``event_projection``）同源：回合、回复 id、结局与 ``activity`` 的规则两边一致，刷新后的
快照与实时推进出的快照同形。这里不访问 Session、快照存储、工具或进程内 registry；终端会话、看板、
前台等待与排队消息含进程内或队列事实，由 state service 在重建后填入。
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from itertools import groupby
from operator import attrgetter
from typing import cast

from openai.types.chat import (
    ChatCompletionAssistantMessageParam,
    ChatCompletionMessageFunctionToolCallParam,
)

from app.assistant_transport.projection.final_reply import is_final_reply
from app.assistant_transport.projection.snapshot_navigation import message
from app.assistant_transport.projection.tool_presentation import tool_presentation
from app.assistant_transport.projection.tool_result import project_tool_result
from app.assistant_transport.projection.user_input_projection import (
    build_agent_message_part,
    build_turn_input,
    wire_configuration_applied,
)
from app.assistant_transport.state.conversation_state_activity import (
    ConversationStateActivity,
    run_launch_snapshot,
)
from app.assistant_transport.state.conversation_state_message import (
    ConversationStateMessage,
    ConversationStateOutcome,
)
from app.assistant_transport.state.conversation_state_part import (
    ConversationStateTextPart,
    ConversationStateToolCallPart,
)
from app.assistant_transport.state.conversation_state_snapshot import (
    ConversationStateSnapshot,
    empty_snapshot,
)
from app.assistant_transport.state.message_identity import reply_id, user_message_id
from app.core.context.final_reply import CommittedResponse, final_reply_sequences
from app.core.context.turn_visibility import is_turn_input, is_visible_reply
from app.core.tool.presentation import ToolPresentation
from app.core.tool.validation.raw_arguments import display_arguments
from app.models.message_context.conversation_input import MessageSource
from app.models.message_context.message_metadata.assistant_message_metadata import (
    AssistantMessageMetadata,
)
from app.models.message_context.message_metadata.base.message_kinds import TURN_INPUT_KINDS
from app.models.message_context.message_metadata.tool_message_metadata import ToolMessageMetadata
from app.models.message_context.message_metadata.user_message_metadata import (
    UserInputPresentation,
    UserMessageMetadata,
)
from app.models.message_context.session_context import (
    SessionContextRecord,
    run_last_turn_withdrawn,
)
from app.models.run.run_record import RunError, RunRecord
from app.models.run.run_status import (
    RESUMABLE_RUN_STATUSES,
    TERMINAL_RUN_STATUSES,
)
from app.models.session.session_record import SessionRecord
from app.utils.datetime_utils import to_text
from app.utils.message_content import content_to_text


def run_error(run: RunRecord) -> RunError | None:
    """把持久化的 Run 错误契约（``run_terminal_error`` 写入）投影为 Transport 错误契约。

    ``message`` 保留原值（模型 HTTP 失败时可能是响应 message）；Run 没有错误契约时返回 ``None``。
    这里是读持久化 JSON 的信任边界：受控字段被污染时显式失败，而不是把非法数据投影成面向用户的
    文案（空白文案会让前端渲染出没有内容的错误气泡）。

    异常:
        ValueError: 错误契约不是映射，或不是恰好 ``{code, message}`` 两个非空白字符串。
    """

    error = run.error
    if error is None:
        return None
    if not isinstance(error, dict):
        raise ValueError(f"run {run.id} carries a non-mapping error contract")
    code = error.get("code")
    text = error.get("message")
    if (
        set(error) != {"code", "message"}
        or not isinstance(code, str)
        or not code.strip()
        or not isinstance(text, str)
        or not text.strip()
    ):
        raise ValueError(f"run {run.id} carries a malformed error contract")
    return RunError(code=code, message=text)


def pair_tool_parts(
    rows: list[SessionContextRecord],
    presentations: Mapping[str, ToolPresentation],
) -> dict[str, ConversationStateToolCallPart]:
    """把一段 context 行（已按 ``sequence`` 排序）里的工具调用按调用 id 配成 tool-call part。

    AI 消息里的每个调用先以 ``cancelled`` 登记，再由同一 ``tool_call_id`` 的 tool 行补全真实状态、
    展示数据与错误；未收到结果的调用保持 ``cancelled``。展示数据只读 tool 行的
    ``metadata.display_data``，不按工具名、委派或子会话记录推断。调用 id 在 Session 内唯一，由模型响应
    持久化入口保证。

    异常:
        RuntimeError: tool 行找不到同一段里对应的 AI 工具调用（上下文被破坏）。
    """

    parts: dict[str, ConversationStateToolCallPart] = {}
    for row in rows:
        row_message = row.message
        if row_message["role"] == "assistant" and row_message.get("tool_calls"):
            calls = cast(
                list[ChatCompletionMessageFunctionToolCallParam], row_message["tool_calls"]
            )
            for call in calls:
                # 中断输出可能只有部分调用身份；尚未建立的工具预览不重建为 part。
                if not call["id"] or not call["function"]["name"]:
                    continue
                parts[call["id"]] = ConversationStateToolCallPart(
                    type="tool-call",
                    toolCallId=call["id"],
                    toolName=call["function"]["name"],
                    presentation=tool_presentation(call["function"]["name"], presentations),
                    args=display_arguments(call["function"]["arguments"]),
                    status="cancelled",
                    awaitingUser=False,
                    # 冷重建没有运行中的调用，运行起点恒为空（与实时投影离开 running 后同形）。
                    startedAt=None,
                )
        if row_message["role"] == "tool" and isinstance(row.metadata, ToolMessageMetadata):
            part = parts.get(row_message["tool_call_id"])
            if part is None:
                raise RuntimeError("未闭合tool")
            part.update(project_tool_result(row.metadata))
            # 继承副本与撤回移出的调用不能作出决定：按行级规则纠正，不只看 metadata。
            part["awaitingUser"] = row.awaits_user
    return parts


def rebuild_snapshot(
    session: SessionRecord,
    runs: Sequence[RunRecord],
    context_rows: Sequence[SessionContextRecord],
    presentations: Mapping[str, ToolPresentation],
    *,
    reply_tools: frozenset[str] = frozenset(),
) -> ConversationStateSnapshot:
    """从 Session、它的全部 Run 与 context 行装配 Session 级快照。

    消息按回合扁平排列：继承来的回合在前，本地回合按 Run 的 ``created_at`` 再按 id、Run 内按 context
    序号；同一回合的 assistant 行合成一条回复 ``assistant-turn-{回合号}``（见 ``_turn_messages``）。
    按 Run 分组只为算 Run 级事实：已到终态的 Run 把结局写到它最后一条回复的 ``outcome``，当前 Run
    给出 ``activity``（``turn`` 是它最后一个可见回合，与实时投影推进 ``activity.turn`` 的规则相同）。
    Run 身份不进快照。中断输出也保留展示；已落库文本均已停止生成，不由 Run 状态反推。

    异常:
        RuntimeError: 某条工具结果行在同一 Run 内找不到对应的 AI 工具调用。
        ValueError: 某个 Run 的错误契约被污染（见 :func:`run_error`）。
    """

    # Session 系统提示词（``run_id=None``、序号 0）是模型上下文事实，不进快照；其余 ``run_id=None`` 的
    # 行是继承来的副本，可见性归行本身（只读委派复制时已隐藏），不查任何历史实体。
    run_groups = {
        run_id: sorted(rows, key=attrgetter("sequence"))
        for run_id, rows in groupby(
            sorted(
                (row for row in context_rows if row.run_id is not None), key=attrgetter("run_id")
            ),
            key=attrgetter("run_id"),
        )
    }
    inherited_rows = [row for row in context_rows if row.run_id is None and row.sequence > 0]
    snapshot = empty_snapshot(session.title, session.terminal_permission_mode)
    messages = snapshot["messages"]
    messages.extend(_turn_messages(inherited_rows, presentations, inherited=True))
    for run in runs:
        rows = run_groups.get(run.id, [])
        run_messages = _turn_messages(
            rows,
            presentations,
            inherited=False,
            final_sequences=_final_sequences(run, rows, reply_tools),
        )
        messages.extend(run_messages)
        last_reply = next((m for m in reversed(run_messages) if m["role"] == "assistant"), None)
        is_current = run.id == session.current_run_id
        if (last_reply is None or run.status not in TERMINAL_RUN_STATUSES) and not is_current:
            continue
        error = run_error(run)
        if last_reply is not None and run.status in TERMINAL_RUN_STATUSES:
            # 终态后 ``updated_at`` 还可能被结构化输出改写结果再推一点，与实时投影的终态时间差在秒级
            # 以内，耗时只供展示，不另存终态时间戳。
            elapsed = run.updated_at - run.created_at
            last_reply["outcome"] = ConversationStateOutcome(
                status=run.status,
                endReason=run.end_reason,
                error=error,
                usage=run.usage,
                contextWindowTotal=run.context_window_total,
                durationMs=max(0, int(elapsed.total_seconds() * 1000)),
            )
        if is_current:
            snapshot["activity"] = ConversationStateActivity(
                modelActivity=None,
                status=run.status,
                turn=last_reply["turn"] if last_reply is not None else None,
                resumable=run.status in RESUMABLE_RUN_STATUSES
                and not run_last_turn_withdrawn(rows),
                startedAt=to_text(run.created_at),
                endReason=run.end_reason,
                error=error,
                usage=run.usage,
                contextWindowTotal=run.context_window_total,
                launch=run_launch_snapshot(run.model_config_id, run.reasoning_effort),
            )
    started_by = session.extra.started_by
    if started_by is not None:
        snapshot["lineage"]["startedBy"] = {
            "sessionId": started_by.session_id,
            "title": started_by.source_title,
        }
    fork = session.extra.fork
    if fork:
        snapshot["lineage"]["fork"] = {
            "sourceSessionId": fork.source_session_id,
            "sourceTitle": fork.source_title,
            "initialLaunch": run_launch_snapshot(
                fork.initial_launch.model_config_id, fork.initial_launch.reasoning_effort
            ),
        }
    return snapshot


def _final_sequences(
    run: RunRecord, rows: list[SessionContextRecord], reply_tools: frozenset[str]
) -> frozenset[int]:
    """这个 Run 最终回复所在的 context 序号（与模型节点同一规则，见 ``core/context/final_reply``）；
    Run 没有正常结束、或最终回复全是空正文时为空。"""

    committed = [
        row
        for row in rows
        if row.project_to_transport
        and row.include_in_context
        and row.message["role"] == "assistant"
    ]
    sequences = final_reply_sequences(
        [CommittedResponse.from_message(row.sequence, row.turn, row.message) for row in committed],
        reply_tools,
    )
    if not sequences:
        return frozenset()
    texts = "".join(
        content_to_text(row.message.get("content"))
        for row in committed
        if row.sequence in sequences
    )
    if not is_final_reply(
        run.status, cast(AssistantMessageMetadata, committed[-1].metadata).stop, texts
    ):
        return frozenset()
    return frozenset(sequences)


def _turn_messages(
    rows: list[SessionContextRecord],
    presentations: Mapping[str, ToolPresentation],
    *,
    inherited: bool,
    final_sequences: frozenset[int] = frozenset(),
) -> list[ConversationStateMessage]:
    """把一个 Run（``inherited`` 时是继承来的历史）的 context 行按回合投影为消息。

    回合是行上记下的事实（``turn``，规则只在 ``RuntimeMessageContextManager._opens_turn``），这里不再
    判断「哪条输入开回合」：输入开头的回合投影为 user 消息加回复，没有输入开头的回合只有回复，回复
    id 一律是 ``assistant-turn-{回合号}``。回合途中到达的 Agent 消息是回复的一段。不投影的行（撤回
    移出的历史、内部通知与结果）跳过。

    由输入开启的回合总有回复（没有输出时是空回复），没有输入开头的回合只在有内容时才有：实时投影在
    并入输入时就建好回复、在第一次输出时才建没有输入开头的回复，两边规则相同。
    """

    tool_parts = pair_tool_parts(rows, presentations)
    turns: dict[int, list[SessionContextRecord]] = {}
    for row in rows:
        turns.setdefault(row.turn, []).append(row)
    turn_messages: list[ConversationStateMessage] = []
    for turn, turn_rows in turns.items():
        # 运行通知可以先于可见输入；回合的展示起点取第一条可见行。
        opener = next(
            (
                row
                for row in turn_rows
                if is_turn_input(row.message, row.metadata, row.project_to_transport)
                or (row.project_to_transport and is_visible_reply(row.message))
            ),
            None,
        )
        if opener is None:
            continue
        opener_metadata = opener.metadata
        opened_by_input = (
            opener.project_to_transport
            and opener.message["role"] == "user"
            and isinstance(opener_metadata, UserMessageMetadata)
            and opener_metadata.kind in TURN_INPUT_KINDS
        )
        if opened_by_input:
            # 只按展示绑定投影，不读 SDK 正文（正文是带 ``<user_input>`` 包装的模型输入）。
            input_metadata = cast(UserMessageMetadata, opener_metadata)
            presentation = cast(UserInputPresentation, input_metadata.presentation)
            parts, source, task = build_turn_input(presentation, input_metadata.source)
            turn_messages.append(
                message(
                    user_message_id(cast(int, opener.message_id)),
                    "user",
                    list(parts),
                    turn=turn,
                    inherited=inherited,
                    source=source,
                    client_message_id=presentation.client_message_id,
                    task=task,
                    configuration_applied=wire_configuration_applied(presentation.configuration_applied),
                )
            )
        reply = message(reply_id(turn), "assistant", [], turn=turn, inherited=inherited)
        for row in turn_rows:
            if (opened_by_input and row is opener) or not row.project_to_transport:
                continue
            row_message = row.message
            if row_message["role"] == "user":
                user_metadata = cast(UserMessageMetadata, row.metadata)
                # 只有回合输入（用户输入、Agent 消息）有展示形态；不开回合的只会是途中来信。
                if user_metadata.kind in TURN_INPUT_KINDS:
                    reply["parts"].append(
                        build_agent_message_part(
                            cast(int, row.message_id),
                            cast(UserInputPresentation, user_metadata.presentation),
                            cast(MessageSource, user_metadata.source),
                        )
                    )
            elif row_message["role"] == "assistant":
                _append_assistant_parts(
                    reply, row_message, tool_parts, row.sequence, row.sequence in final_sequences
                )
        if reply["parts"] or opened_by_input:
            turn_messages.append(reply)
    return turn_messages


def _append_assistant_parts(
    reply: ConversationStateMessage,
    ai_message: ChatCompletionAssistantMessageParam,
    tool_parts: dict[str, ConversationStateToolCallPart],
    source_sequence: int,
    final_reply: bool,
) -> None:
    # 只在正文非空时建 part：实时链路只在收到正文 delta 时才建 text part，而只带工具调用的 assistant
    # 记录 ``content`` 常是 ``""``；冷重建若照样追加空 part，刷新后回合里会多出实时快照没有的空正文，
    # 把本应连续的调用序列切开。
    content = content_to_text(ai_message.get("content"))
    if content:
        reply["parts"].append(
            ConversationStateTextPart(
                type="text",
                text=content,
                status="completed",
                sourceSequence=source_sequence,
                finalReply=final_reply,
            )
        )
    calls = cast(
        list[ChatCompletionMessageFunctionToolCallParam], ai_message.get("tool_calls") or []
    )
    for call in calls:
        # 中断输出里身份不全的调用：``pair_tool_parts`` 不为它们建 part，实时链路同样没有 part，此处
        # 必须跳过——展示层缺口不得让冷重建整张快照失败。
        tool_part = tool_parts.get(call["id"])
        if tool_part is not None:
            reply["parts"].append(tool_part)


__all__ = ["pair_tool_parts", "rebuild_snapshot", "run_error"]
