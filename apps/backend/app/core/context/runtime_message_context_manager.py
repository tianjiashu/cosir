"""Session context 的唯一运行时协调入口：SDK 负责模型聚合，本层负责 working copy、序号、回合与
协议闭合。

行级持久化（追加、原地替换）经 ``ContextStore``，本层不直接碰存储；固定系统提示词由物化方生成或恢复后
交来，配置变化的对账在 ``request_notices``。每一行所属的
回合在这里写入时判定一次（:meth:`_opens_turn`），快照分组、实时投影与 fork 切点都读这个事实。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal, cast

from openai.types.chat import (
    ChatCompletionAssistantMessageParam,
    ChatCompletionMessageFunctionToolCallParam,
    ChatCompletionMessageParam,
)
from sqlalchemy.orm import Session as DbSession

from app.common.config.logging.logger import log
from app.common.message_content import content_to_text
from app.core.context.context_entry import ContextEntry
from app.core.context.context_store import (
    SESSION_SYSTEM_PROMPT_SEQUENCE,
    ContextStore,
)
from app.core.context.final_reply import CommittedResponse, final_reply_sequences
from app.core.context.tool_call_closure import (
    ContextProtocolError,
    ToolCallClosurePlan,
    build_placeholder_tool_message,
    plan_tool_call_closures,
)
from app.core.context.turn_visibility import is_turn_input, is_visible_turn_content
from app.core.context.vision_input import resolve_messages_for_model
from app.core.llm_provider.base.model_response import ModelResponse
from app.core.llm_provider.model_factory import rename_tool_call
from app.models.external_tool import ExternalToolDefinition
from app.models.message_context.message_metadata.assistant_message_metadata import (
    AssistantMessageMetadata,
)
from app.models.message_context.message_metadata.base.message_metadata_base import MessageMetadata
from app.models.message_context.message_metadata.system_message_metadata import (
    PromptSourceBaseline,
    SystemMessageMetadata,
)
from app.models.message_context.message_metadata.tool_message_metadata import (
    ToolMessageMetadata,
    ToolResultFacts,
)
from app.models.message_context.message_metadata.user_message_metadata import (
    NoticeEntry,
    UserMessageMetadata,
)
from app.models.message_context.session_context import (
    SessionContextRecord,
)
from app.models.run.run_record import RunRecord


@dataclass
class RuntimeMessageContextManager:
    """一个 Session 的 Agent context 读写边界与内存消息列表 owner。

    内存消息列表（``_entries``）是模型请求的唯一来源，``load_message`` 只读它；每次
    :meth:`begin_run` 从数据库按 ``include_in_context`` 重建一次，撤回、fork 等改库用例因此
    不必通知或卸载本对象。列表与序号只经 :meth:`_track` 推进，且只接纳已写库的行。
    """

    current_session_id: int
    # 行级持久化边界：追加、原地替换与序号都经它读写。
    context_store: ContextStore
    # 模型请求的附件解析按工作区定位（:meth:`load_message`）。
    workspace_id: int
    # Session 固定系统提示词（seq 0），不参与压缩，每次模型调用都位于消息前缀。由物化方交来：已有 Session
    # 恢复首次持久化的原文，新 Session 先生成并写库（``SessionRuntimeSpace``），本层不知道提示词怎么来。
    system_entry: ContextEntry
    current_run_id: int | None = None
    _entries: list[ContextEntry] = field(default_factory=list, init=False)
    # 从持久化 context 恢复序号；每条新消息在成功落库后占用一个序号。
    _message_sequence: int = field(default=0, init=False)
    # 当前模型调用正在流式写入的响应行身份（``include_in_context`` 仍为 False）。
    # 只用于「同一次调用持续替换同一行」；提交、放弃或绑定新 Run 时清空。
    _draft_response: ContextEntry | None = field(default=None, init=False)
    # Session 内已用的调用 id：每次 begin_run 从库重建，之后随冻结的新 id 增长，不随响应清空。
    _used_call_ids: set[str] = field(default_factory=set, init=False)
    # 本次响应按 SDK 位置冻结的规范 id：首帧写库前就开始记录，与 ``_draft_response`` 同时清空。
    _response_call_ids: dict[int, str] = field(default_factory=dict, init=False)
    # 回合判定的写入期状态（见 :meth:`_opens_turn`）：Session 已用的最大回合号、本 Run 当前回合（还没写
    # 任何行时为 None）、本 Run 是否已有可见内容（用户输入、来信或可见回复）。
    _max_turn: int = field(default=0, init=False)
    _run_turn: int | None = field(default=None, init=False)
    _run_shown: bool = field(default=False, init=False)

    def begin_run(self, run: RunRecord) -> None:
        """绑定当前 Run，并从数据库重建内存消息列表与序号。

        每次都重建而不是沿用上一个 Run 的内存列表：撤回会把旧行移出上下文，fork、删除
        历史 Run 也会改库，无条件重建让这些用例无需卸载或刷新本对象。代价是每个 Run 多一次读库。
        """

        if run.session_id != self.current_session_id:
            raise ValueError(f"run {run.id} belongs to session {run.session_id}")

        self.current_run_id = run.id
        # 草稿行属于上一个 Run 的调用栈，绑定新 Run 时不得沿用到本次调用。
        self._draft_response = None
        self._response_call_ids = {}
        self._used_call_ids = self.context_store.tool_call_ids(self.current_session_id)
        entries = self.context_store.entries_in_context(self.current_session_id)
        self._entries = [
            entry for entry in entries if entry.sequence != SESSION_SYSTEM_PROMPT_SEQUENCE
        ]
        self._message_sequence = self.context_store.max_sequence(self.current_session_id) + 1
        # 回合号不复用：编辑移出的回合也占号。回合按 Run 而不是按驱动：挂起后唤醒、取消后恢复都是
        # 同一个 Run 的新驱动，从它已写下的行接着判定，不另开回合。
        self._max_turn = self.context_store.max_turn(self.current_session_id)
        written = self.context_store.run_records(self.current_session_id, run.id)
        # 取最大值而不是最后一行：补给本 Run 早先调用的占位排在最后，却属于更早的回合。
        self._run_turn = max((r.turn for r in written), default=None)
        self._run_shown = any(
            is_visible_turn_content(r.message, r.metadata, r.project_to_transport)
            for r in written
        )

    @property
    def current_turn(self) -> int | None:
        """本 Run 当前回合号（还没写任何行时为 ``None``）；刚写下的输入或响应就属于这一回合。

        ``prepare_input`` 写完一条回合输入后读它交给消费事件，实时投影据此按回合找到回复。
        """
        return self._run_turn

    def _opens_turn(
        self, message: ChatCompletionMessageParam, metadata: MessageMetadata, project: bool
    ) -> bool:
        """这一行（尚未写入）是否开启新回合：回合规则的唯一实现。

        - Run 写下的第一行开启回合：没有输入开头的回复（唤醒、结果续跑）也是一个回合；
        - 已有可见内容（用户输入、来信或可见回复）后，用户输入开启下一回合；首个输入沿用前置通知所在回合；
        - Agent 消息从不开回合：它是当前回复的一段（Run 由它开出时，回合已由第一条规则开启）；
        - 其余行（回复、通知、工具结果与图片、决定与后台结论）留在当前回合。

        工具结果不经这里，属于发起调用的那一回合。
        """
        if self._run_turn is None:
            return True
        if not is_turn_input(message, metadata, project):
            return False
        # 首条可见输入沿用前置运行通知预占的回合；通知本身不能多制造一轮对话。用户输入不论亲手打的还是主人交代的
        # （带来源）都开回合：主人中途的追加和用户插话一样，是对话里新的一来一回。
        return self._run_shown

    def _turn_for_new_row(
        self, message: ChatCompletionMessageParam, metadata: MessageMetadata, project: bool
    ) -> int:
        """按 :meth:`_opens_turn` 取这一行的回合号并推进写入期状态；调用方随即写库。"""
        if self._opens_turn(message, metadata, project):
            self._max_turn += 1
            self._run_turn = self._max_turn
        self._run_shown |= is_visible_turn_content(message, metadata, project)
        return cast(int, self._run_turn)

    def _track(self, entry: ContextEntry, *, in_context: bool) -> None:
        """内存消息列表与序号的唯一推进入口；调用方保证该行已落库。

        序号按已落库行推进（流式草稿落库即占号，提交时不再推进）；只有进入模型上下文的行才加入
        内存列表。
        """
        self._message_sequence = max(self._message_sequence, entry.sequence + 1)
        if in_context:
            self._entries.append(entry)

    def add_message(
        self,
        message: ChatCompletionMessageParam,
        *,
        include_in_context: bool = True,
        metadata: MessageMetadata | None = None,
        project_to_transport: bool = True,
        message_id: int | None = None,
        db: DbSession | None = None,
    ) -> Literal["appended", "replaced"]:
        """写入完整 SDK 消息；工具结果必须属于当前最后一批调用的同一 Run。

        外部消息队列投递来的用户输入与通知也经本方法写入，不另设接纳入口。
        ``message_id`` 只有用户输入需要传：沿用队列行身份，排队与已消费阶段前端消息 id 不变；
        其余消息没有身份。``db`` 让追加加入调用方事务（``prepare_input`` 把队列确认与写入放在
        同一事务）；内存列表随即推进、不等提交——事务失败会经 Run 失败边界结束本次驱动，下个 Run
        的 :meth:`begin_run` 从库重建，不会留下错位的 working copy。

        当前批次里已有的结果（如取消、中断占位）原地覆盖，保留消息身份和序号。HITL 的等待
        占位写下后不再覆盖：用户的决定另行作为 user 消息并入，占位只经
        :meth:`update_tool_result_metadata` 更新卡片状态，历史前缀因此不变。缺少调用依据的新
        结果在写库前报 ContextProtocolError，不伪造调用或丢弃执行结果。流式预览的取消占位
        可以没有纳入上下文的调用，但必须 include_in_context=False，仅供 Transport 重建。
        替换时提交完整 metadata，旧占位状态和错误展示不会被隐式保留。
        """

        target_run_id = self.current_run_id
        # 类型窄化不进入推导式作用域，故先固化标识；后续日志与覆盖分支都复用它。
        tool_call_id = message.get("tool_call_id") if message["role"] == "tool" else ""
        existing: ContextEntry | None = None
        if message["role"] == "tool":
            plans = self._plan_tool_calls()
            plan = plans[-1] if plans else None
            paired = (
                next((slot for slot in plan.slots if slot.call_id == tool_call_id), None)
                if plan is not None and plan.target_run_id == target_run_id
                else None
            )
            if paired is None and include_in_context:
                error = ContextProtocolError(
                    "tool_result_without_current_call",
                    # 只用于定位错误：这行没有写入，回合号取当前值。
                    ContextEntry(
                        message, target_run_id, self._message_sequence, turn=self._max_turn
                    ),
                    message["tool_call_id"],
                )
                self._log_protocol_error(error)
                raise error
            if paired is not None and paired.tool_index is not None:
                existing = self._entries[paired.tool_index]
            owner = self._entries[plan.target_index] if paired is not None and plan else None
        resolved_metadata = (
            metadata if metadata is not None else MessageMetadata.empty(message["role"])
        )
        if existing is not None:
            # 同一批次内，调用可能先写了取消或中断占位，随后才拿到真实结果；
            # 用 replace_message(...) 保留原来的 sequence 和 run_id、更新消息内容与 Transport
            # 元数据，库里始终只有一条结果，不会同一调用留两行。
            self.context_store.replace_message(
                SessionContextRecord(
                    session_id=self.current_session_id,
                    run_id=existing.run_id,
                    message_id=existing.message_id,
                    message=message,
                    include_in_context=True,
                    sequence=existing.sequence,
                    turn=existing.turn,
                    project_to_transport=project_to_transport,
                    metadata=resolved_metadata,
                )
            )
            existing.message = message
            existing.metadata = resolved_metadata
            log.info(
                "tool_result_row_replaced",
                extra={
                    "msg": "同一工具调用的既有结果行已被真实结果覆盖",
                    "data": {
                        "session_id": self.current_session_id,
                        "run_id": existing.run_id,
                        "tool_call_id": tool_call_id,
                        "sequence": existing.sequence,
                    },
                },
            )
            return "replaced"
        if message["role"] == "tool":
            # 已配对的结果属于发起调用的回合；流式取消预览（未配对、不进上下文）留在当前回合。
            turn = (
                owner.turn
                if owner is not None
                else self._turn_for_new_row(message, resolved_metadata, project_to_transport)
            )
        else:
            turn = self._turn_for_new_row(message, resolved_metadata, project_to_transport)
        self._append_message(
            message,
            target_run_id,
            include_in_context,
            resolved_metadata,
            project_to_transport,
            turn=turn,
            message_id=message_id,
            db=db,
        )
        return "appended"

    def _append_message(
        self,
        message: ChatCompletionMessageParam,
        run_id: int | None,
        include_in_context: bool,
        metadata: MessageMetadata,
        project_to_transport: bool = True,
        *,
        turn: int,
        message_id: int | None = None,
        db: DbSession | None = None,
    ) -> ContextEntry:
        """调用方已验证结果归属并取好回合号；写库成功后才推进内存列表和序号。"""
        entry = self.context_store.append(
            self.current_session_id,
            run_id,
            message,
            self._message_sequence,
            include_in_context,
            metadata,
            project_to_transport=project_to_transport,
            db=db,
            turn=turn,
            message_id=message_id,
        )
        self._track(entry, in_context=include_in_context)
        return entry

    @property
    def prompt_source_baseline(self) -> PromptSourceBaseline:
        """Agent 当前看到的配置：上下文里最近一条配置变化通知记下的，没有就是系统提示词生成时的。

        取自上下文而不是进程内记忆（与 ``drive_notices`` 同一做法）：撤回移出通知后基准随之回退，分叉随
        系统行与通知行继承，重启后照样成立。内存列表倒序扫描，每步一次的成本可以忽略。对账在
        ``request_notices``。
        """
        latest = self.latest_notice("configuration_changed")
        if latest is not None and latest[1].prompt_sources is not None:
            return latest[1].prompt_sources
        return cast(SystemMessageMetadata, self.system_entry.metadata).prompt_sources

    def latest_notice(self, notice_kind: str) -> tuple[int | None, NoticeEntry] | None:
        """上下文里最近一条 ``notice_kind`` 通知与它所在行的 Run（继承行为 ``None``）。

        驱动开始时推导 Run 级通知的比对基准（``drive_notices``）：基准取自上下文而不是进程内记忆，
        重启、缓存卸载、撤回与分叉之后都与模型实际看到的一致。
        """
        for entry in reversed(self._entries):
            metadata = entry.metadata
            if isinstance(metadata, UserMessageMetadata) and metadata.kind == "notice":
                for notice in reversed(metadata.notices):
                    if notice.notice_kind == notice_kind:
                        return entry.run_id, notice
        return None

    def external_tool_loads(self) -> dict[str, tuple[ExternalToolDefinition, ...]]:
        """上下文里各次 ``tool_search``（按调用 id）加载的外部工具定义，按写入顺序。

        同一工具可出现多次，取舍见 ``RequestTools``。

        含继承行（分叉复制来的结果行 ``run_id`` 为空）：分支沿用来源的工具面，也沿用来源已加载的工具。
        撤回移出的行不在内存列表里，加载随之失效。内置工具见 :meth:`loaded_builtin_tools`，规则相同。
        """
        return {
            entry.message["tool_call_id"]: tuple(entry.metadata.facts.loaded_external_tools)
            for entry in self._entries
            if isinstance(entry.metadata, ToolMessageMetadata)
            and entry.metadata.facts is not None
            and entry.metadata.facts.loaded_external_tools
        }

    def loaded_builtin_tools(self) -> set[str]:
        """上下文里 ``tool_search`` 加载过的内置延迟工具名；定义取 Session 工具面固化的那一份。"""
        return {name for facts in self._tool_facts() for name in facts.loaded_builtin_tools or ()}

    def visible_result_facts(self) -> tuple[ToolResultFacts, ...]:
        """模型请求使用的同一批有效消息里的结果事实（上下文顺序）：原样交给工具层，core 不解读。

        core 层向工具层提供"模型当前能看到哪些工具执行过的事实"的查询接口
        来源有两种行：工具结果行，与后台结论行（``background_result``，结论在那一行才被模型看到，见
        ``UserMessageMetadata.facts``）。按上下文顺序交出是契约：文件系统按顺序折叠「最近读到的版本」。
        """
        facts: list[ToolResultFacts] = []
        for entry in self._effective_entries():
            metadata = entry.metadata
            if (
                isinstance(metadata, ToolMessageMetadata | UserMessageMetadata)
                and metadata.facts is not None
            ):
                facts.append(metadata.facts)
        return tuple(facts)

    def _tool_facts(self) -> list[ToolResultFacts]:
        return [
            entry.metadata.facts
            for entry in self._entries
            if isinstance(entry.metadata, ToolMessageMetadata) and entry.metadata.facts is not None
        ]

    def _find_tool_call(
        self, tool_call_id: str
    ) -> ChatCompletionMessageFunctionToolCallParam | None:
        """在纳入上下文的 assistant 消息里按身份找回一次工具调用（含名称与原始参数）。

        跨 Run 查找：HITL 调用可能在早先的 Run 里发起，决定在之后的 Run 才到。找不到（如已被
        撤回移出上下文）时返回 ``None``，由调用方决定如何告知模型。
        """
        for entry in reversed(self._entries):
            if entry.run_id is None or entry.message["role"] != "assistant":
                continue
            for call in entry.message.get("tool_calls") or ():
                if call["id"] == tool_call_id and call["type"] == "function":
                    return call
        return None

    def awaiting_decision_calls(self) -> list[tuple[str, str]]:
        """上下文里仍在等用户决定的调用「id、工具名」，按写入顺序（跨 Run，不含继承副本）。

        与决定入口同一条等待条件（``ToolMessageMetadata.awaiting_decision``）。找不到发起调用的
        行（协议不完整）跳过：没有工具名就无从读它的声明。
        """
        calls: list[tuple[str, str]] = []
        for entry in self._entries:
            metadata = entry.metadata
            if (
                entry.run_id is None
                or entry.message["role"] != "tool"
                or not isinstance(metadata, ToolMessageMetadata)
                or not metadata.awaiting_decision
            ):
                continue
            call = self._find_tool_call(entry.message["tool_call_id"])
            if call is not None:
                calls.append((call["id"], call["function"]["name"]))
        return calls

    def tool_result_metadata(self, tool_call_id: str) -> ToolMessageMetadata | None:
        """按调用身份取工具结果行的展示 metadata（跨 Run）；没有结果行时返回 ``None``。"""
        for entry in reversed(self._entries):
            if (
                entry.run_id is not None
                and entry.message["role"] == "tool"
                and entry.message["tool_call_id"] == tool_call_id
            ):
                metadata = entry.metadata
                return metadata if isinstance(metadata, ToolMessageMetadata) else None
        return None

    def update_tool_result_metadata(
        self, tool_call_id: str, metadata: ToolMessageMetadata, *, db: DbSession | None = None
    ) -> ToolMessageMetadata:
        """只替换一条工具结果行的展示 metadata，模型可见正文不变；返回实际写入的 metadata。

        HITL 的决定另行作为消息并入，等待占位仍是模型协议上的结果；这里只把占位的卡片状态推到
        终态，历史前缀因此不变。新 metadata 没有带展示数据时沿用占位的（HITL 卡片由占位的展示数据
        决定，如提问的题目）。传入
        ``db`` 时加入调用方事务（决定并入时与确认同一事务把占位推到 ``completed``）。

        异常:
            KeyError: 上下文中没有该调用的结果行。
        """
        entry = next(
            (
                item
                for item in reversed(self._entries)
                if item.run_id is not None
                and item.message["role"] == "tool"
                and item.message["tool_call_id"] == tool_call_id
            ),
            None,
        )
        if entry is None:
            raise KeyError(tool_call_id)
        if isinstance(entry.metadata, ToolMessageMetadata):
            metadata = metadata.merged_onto(entry.metadata)
        self.context_store.replace_message(
            SessionContextRecord(
                session_id=self.current_session_id,
                run_id=entry.run_id,
                message_id=entry.message_id,
                message=entry.message,
                include_in_context=True,
                sequence=entry.sequence,
                turn=entry.turn,
                project_to_transport=True,
                metadata=metadata,
            ),
            db=db,
        )
        entry.metadata = metadata
        return metadata

    def save_model_response(
        self,
        response: ModelResponse,
        *,
        context_window: int,
        include_in_context: bool,
    ) -> ContextEntry:
        """保存模型的累计响应；同一次调用内持续替换同一行，不重新聚合。

        ``response.message`` 的调用 id 在这里就地冻结成 Session 内唯一的规范 id（见
        ``_freeze_tool_call_ids``），所以调用方要读调用身份时读返回行的消息，不读自己手里的旧值。

        行身份由本层持有，调用方不再传递。流式写入（``include_in_context=False``）只保留身份
        供下一帧替换，不进入 working copy；响应结束后仅一次以
        ``include_in_context=True`` 提交，提交即清空草稿，下一次调用自然新起一行。中断行继续
        留库供展示，后续模型上下文不会加载它——它所在的模型调用要么已提交、要么终结了 Run，
        因此不会出现「下一次调用沿用中断行身份」的情况。
        """
        message = response.message
        self._freeze_tool_call_ids(message)
        metadata = AssistantMessageMetadata(
            completion_id=response.completion_id,
            model=response.model,
            stop=response.stop,
            finish_reason=response.stop_reason,
            usage=response.usage,
            context_window=context_window,
        )
        draft = self._draft_response
        if draft is None:
            entry = self._append_message(
                message,
                self.current_run_id,
                include_in_context,
                metadata,
                turn=self._turn_for_new_row(message, metadata, True),
            )
            # ``_append_message`` 已按准入决定写 working copy；只有未提交时需留身份供下一帧替换。
            if include_in_context:
                self._response_call_ids = {}
            else:
                self._draft_response = entry
            return entry
        # 草稿首帧常是空的，正文与调用在后续帧才到；回合判定要知道本 Run 已有可见回复。
        self._run_shown |= is_visible_turn_content(message, metadata, True)
        self.context_store.replace_message(
            SessionContextRecord(
                session_id=self.current_session_id,
                run_id=draft.run_id,
                message_id=draft.message_id,
                message=message,
                include_in_context=include_in_context,
                sequence=draft.sequence,
                turn=draft.turn,
                metadata=metadata,
            )
        )
        draft.message = message
        draft.metadata = metadata
        if include_in_context:
            # 提交进模型上下文即本次调用结束：清空草稿身份，下一次调用新起一行。
            self._track(draft, in_context=True)
            self._draft_response = None
            self._response_call_ids = {}
        return draft

    def _freeze_tool_call_ids(self, message: ChatCompletionAssistantMessageParam) -> None:
        """就地把响应里的调用 id 改成 Session 内唯一的规范 id，全部下游都从这里读到同一份身份。

        决定、取消、占位结算、看板和前端开合都按 id 寻址，而厂商可能跨响应甚至在同一响应里重复
        id。只在冲突时改写：表现正常的厂商字节不变（Kimi K2 等依赖自己的 id 形状，且会模仿历史
        里的 id）。改写发生在首次回传模型之前，之后历史不再变化，不破坏前缀缓存。后缀只用
        ``_`` 与数字：部分网关的 id 只接受 ``[A-Za-z0-9_-]``，改写出非法 id 后每次请求都会被拒。

        身份按调用在响应里的位置冻结：id 首次出现后不再跟随后续分片，顺带挡住每片重发 id 的厂商（SDK
        会把它拼成 ``call_0call_0``）。改名经 ``model_factory.rename_tool_call``，回放状态里带这个 id 的地方
        由产生它的协议实现一起改。
        """
        calls = cast(
            list[ChatCompletionMessageFunctionToolCallParam], message.get("tool_calls") or []
        )
        for position, call in enumerate(calls):
            raw = call["id"]
            canonical = self._response_call_ids.get(position)
            if canonical is None:
                canonical, suffix = raw, 1
                while canonical in self._used_call_ids:
                    suffix += 1
                    canonical = f"{raw}_{suffix}"
                self._used_call_ids.add(canonical)
                self._response_call_ids[position] = canonical
            if canonical != raw:
                rename_tool_call(message, position, canonical)

    def abandon_model_response(self) -> None:
        """结束未准入的响应草稿；保留数据库展示行，下一次模型请求使用新消息身份。"""
        self._draft_response = None
        self._response_call_ids = {}

    def _log_protocol_error(self, error: ContextProtocolError) -> None:
        """记录可定位的上下文完整性错误，不泄露工具正文到 UI 错误通道。"""
        log.error(
            "runtime_context_tool_protocol_invalid",
            extra={
                "msg": "上下文工具结果缺少可靠配对依据，保留事实并停止执行",
                "data": {
                    "session_id": self.current_session_id,
                    "run_id": self.current_run_id,
                    **error.log_data(),
                },
            },
        )

    def _plan_tool_calls(self) -> tuple[ToolCallClosurePlan, ...]:
        try:
            return plan_tool_call_closures(self._entries)
        except ContextProtocolError as error:
            self._log_protocol_error(error)
            raise

    def _close_unclosed_tool_calls(self) -> None:
        """按全部批次恢复模型协议顺序；只为真实调用补中断占位，不重放工具。

        先完成整段配对校验，避免遇到孤儿时已经写入部分占位。已落库结果紧跟所属调用，
        其余消息保持相对顺序；数据库序号不变，因此每次冷加载都按同一规则投影全部历史。
        占位沿用调用的 Run，持久化后可重建；协议错误保留事实并向 Run 失败边界传播。
        """
        plans = self._plan_tool_calls()
        if not plans:
            return
        entries = list(self._entries)
        by_index = {plan.target_index: plan for plan in plans}
        claimed = {index for plan in plans for index in plan.claimed_tool_indices}
        normalized: list[ContextEntry] = []
        created = 0
        reordered = 0
        for index, entry in enumerate(entries):
            if index in claimed:
                continue
            normalized.append(entry)
            plan = by_index.get(index)
            if plan is None:
                continue
            for offset, slot in enumerate(plan.slots, start=1):
                if slot.tool_index is not None:
                    normalized.append(entries[slot.tool_index])
                    reordered += int(slot.tool_index != index + offset)
                else:
                    normalized.append(
                        self._append_message(
                            build_placeholder_tool_message(slot.call_id, slot.tool_name),
                            plan.target_run_id,
                            True,
                            ToolMessageMetadata(status="cancelled"),
                            # 补的占位属于发起调用的那一回合。
                            turn=entry.turn,
                        )
                    )
                    created += 1
        self._entries = normalized
        if created or reordered:
            log.warning(
                "runtime_context_tool_call_protocol_repaired",
                extra={
                    "msg": "上下文中的工具调用结果已闭合或恢复到合法消息顺序",
                    "data": {
                        "session_id": self.current_session_id,
                        "created_placeholder_count": created,
                        "reordered_tool_count": reordered,
                    },
                },
            )

    def load_message(self) -> list[ChatCompletionMessageParam]:
        """闭合工具协议后，由内存消息列表返回**模型请求副本**：附件定位符已解析为 data URL。

        canonical context 只保存 ``cosir-attachment://`` 定位符，解析结果（base64）只存在于返回
        副本，不会回写 working copy。返回副本由 ``resolve_messages_for_model`` 统一深拷贝。

        副作用:
            命中图片附件时读文件并 base64 编码，属于阻塞 IO；调用方必须放到工作线程执行
            （``asyncio.to_thread``），不得在事件循环里直接调用。
        """
        self._close_unclosed_tool_calls()
        return resolve_messages_for_model([entry.message for entry in self._effective_entries()])

    def final_reply(self, reply_tools: frozenset[str]) -> tuple[list[int], str]:
        """本 Run 最终回复的回复序号与正文（各段按顺序、空段跳过，以空行相连）；规则见 ``core/context/final_reply``。

        只在 Run 以无工具调用的回复结束时调用：那条回复已提交进 working copy。
        """

        responses = [
            entry
            for entry in self._entries
            if entry.run_id == self.current_run_id and entry.message["role"] == "assistant"
        ]
        sequences = final_reply_sequences(
            [
                CommittedResponse.from_message(entry.sequence, entry.turn, entry.message)
                for entry in responses
            ],
            reply_tools,
        )
        texts = (
            content_to_text(entry.message.get("content"))
            for entry in responses
            if entry.sequence in sequences
        )
        return sequences, "\n\n".join(text for text in texts if text.strip())

    def _effective_entries(self) -> list[ContextEntry]:
        """返回 system、历史和当前 run 条目的有序列表。"""

        return [self.system_entry, *self._entries]
