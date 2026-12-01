"""后台工作的 wire 契约与投影：snapshot 的 ``background`` 组（看板 ``tasks`` 与前台等待 ``foregroundWaits``）。

看板列这个 Session 交出去的工作（对齐 Claude Code 的 Background tasks：子 Agent 与后台命令同列），两种：

- 后台命令（``command``）：已结束的记录在各自后台占位行上（``BackgroundWork``），随工具 part 进入快照
  工作副本（后端工作副本保存完整历史，见 ``snapshot_window``）；还在跑的来自进程内登记表的活条目。
- 直接派生的子 Agent（``session``）：委派调用当场完成，part 的展示数据里有子会话 id。它此刻的状态不在
  这里：子会话的状态有自己的事实源（应用级会话状态推送），前端按 ``sessionId`` 读，委派行一直这么做。
  它带着 ``outstanding``（它没了结，口径只在 ``OutstandingWork``）与 ``subtasks``：它的派生子树里此刻还在跑的
  后台命令（含它自己的，带所属会话），与子树里更深层、还没了结的派生会话（状态由前端读推送）。对齐 Claude Code：
  子 Agent 名下的工作挂在它下面、可以逐项停；子 Agent 答完、底下还在跑（或马上会再推进）时仍算进行中。

所以看板就是「工作副本里的工具 part + 活条目 + 派生子树」的纯函数，不读库、不读墙钟（子树、各会话的活条目与
没了结的会话由 service 读好传入，见 :func:`project_subtasks`），撤回移出的回合已在构造 part 时排除。

继承来的条目（分叉复制来的历史里的工作，``inherited``）同样列出：分叉只复制已了结的历史（``ForkSource.require_settled``），
所以它们都是终态、不能停，状态停在分叉那一刻。命令的状态本来就取复制来的占位；子 Agent 属于来源，它此刻的状态
不代表分叉，冻结结局取继承历史里它最后一份最终汇报（:func:`_inherited_outcomes`），没有汇报时是「已结束」。

``foregroundWaits`` 是另一种事实：正在前台等待、可转到后台的调用，只服务工具卡片的「转到后台」，
只存在于登记表。工具卡片的状态不读这里——卡片状态的事实源是占位行（part 的 ``status`` /
``background``）。
"""

from collections.abc import Mapping, Sequence
from typing import Literal, cast, get_args

from typing_extensions import TypedDict

from app.assistant_transport.state.conversation_state_message import ConversationStateMessage
from app.assistant_transport.state.conversation_state_part import (
    ConversationBackgroundWork,
    ConversationStateToolCallPart,
)
from app.assistant_transport.state.wire_shape import (
    as_shape,
    require_int,
    require_list,
    require_non_empty_str,
    require_one_of,
    require_str,
)
from app.core.tool.schemas import TOOL_DELEGATE_TASK
from app.models.message_context.message_metadata.tool_message_metadata import BackgroundWork
from app.models.session.session_record import SessionRecord

# ``settling``：工作已不在登记表里，但占位行还没落定——结论已到、等活动 Run 的下一个模型步并入（没有
# 活动 Run 时按结论结算，见 ``placeholder_settlement.settle_queued_results``），或撤销已出队、结算还没写完
# （收回早于占位写入时，actor 在驱动释放后结算）。两者都会落到 ``completed`` / ``cancelled``，看板不猜结局，
# 也不让条目消失。
BackgroundTaskStatus = Literal["running", "settling", "completed", "cancelled"]
# 继承的子 Agent 的冻结结局：继承历史里它最后一份最终汇报的结局，没有汇报时是「已结束」。
InheritedSessionStatus = Literal["completed", "failed"]
BackgroundTaskKind = Literal["command", "session"]


class ConversationBackgroundSubtask(TypedDict):
    """子 Agent 名下（逐层）的一项工作：此刻还在跑的后台命令，或子树里更深层的派生会话。先是会话（子树先序），
    再是命令（按开始先后）。

    ``sessionId`` 是这项工作所属的会话：命令按它单停（``/sessions/{sessionId}/tool-calls/{toolCallId}/cancel``），
    会话就是它自己。``toolCallId`` / ``startedAt`` 只属于命令（会话为 ``None``）；会话的状态由前端读推送。
    """

    kind: BackgroundTaskKind
    toolCallId: str | None
    sessionId: int
    label: str
    startedAt: str | None


class ConversationBackgroundTask(TypedDict):
    """看板的一条：命令里进行中（运行、收尾）的在前，按开始先后；再是派生的子 Agent，按派生先后；最后是最近
    结束的若干条命令。子 Agent 进行中与否由前端按会话状态与子项分区。

    ``turn`` 是发起这项工作的回合（前端按它判断哪条回复还不能分叉，历史分页时消息不一定在前端）；``inherited``
    是分叉复制来的条目。``startedAt`` / ``endedAt`` 只属于命令；``status`` 属于命令与继承的子 Agent（冻结结局），
    自己派生的子 Agent 为 ``None``（状态读应用级会话状态推送）；``sessionId``、``outstanding`` 与 ``subtasks`` 只属于
    子 Agent（命令为 ``None``）。
    """

    toolCallId: str
    kind: BackgroundTaskKind
    turn: int
    inherited: bool
    label: str
    status: BackgroundTaskStatus | InheritedSessionStatus | None
    startedAt: str | None
    endedAt: str | None
    sessionId: int | None
    outstanding: bool | None
    subtasks: list[ConversationBackgroundSubtask] | None


_STATUSES = frozenset(get_args(BackgroundTaskStatus))
_KINDS = frozenset(get_args(BackgroundTaskKind))
# 仍在进行的状态：这些条目的 ``endedAt`` 恒为空，并排在看板最前。
_ACTIVE = frozenset({"running", "settling"})
_ENDED_SESSION = frozenset(get_args(InheritedSessionStatus))

# 展示策略：全部进行中的工作 + 最近结束的这么多条；持久化的历史不删。
MAX_ENDED_PER_SESSION = 20


def project_background_work(work: BackgroundWork) -> ConversationBackgroundWork:
    """后台工作记录的 wire 形状（camelCase）；工具 part 与看板活条目共用。"""

    return ConversationBackgroundWork(
        label=work.label,
        startedAt=work.started_at,
        endedAt=work.ended_at,
    )


def project_subtasks(
    session_id: int,
    tree: Sequence[SessionRecord],
    live: Mapping[int, Mapping[str, BackgroundWork]],
    open_ids: frozenset[int],
) -> dict[int, list[ConversationBackgroundSubtask]]:
    """``session_id`` 的派生树（``SessionCrud.list_derivation_tree``，先序）按直接子 Agent 分组成子项。

    ``live`` 是树里各会话的登记表活条目（``command_results.live_background``），``open_ids`` 是树里没了结的会话
    （``OutstandingWork.open_in``）：更深层的会话只列没了结的，已了结的记录在它自己的时间线上。子 Agent 自己的命令
    也是它的子项：子 Agent 那一行只代表它自己的 Run。返回值以直接子 Agent 的 id 为键。
    """
    parents = {node.id: node.deriver_session_id for node in tree}

    def root(node_id: int) -> int:
        while parents[node_id] != session_id:
            node_id = cast(int, parents[node_id])
        return node_id

    sessions: dict[int, list[ConversationBackgroundSubtask]] = {}
    commands: dict[int, list[ConversationBackgroundSubtask]] = {}
    for node in tree:
        owner = root(node.id)
        if node.id != owner and node.id in open_ids:
            sessions.setdefault(owner, []).append(
                ConversationBackgroundSubtask(
                    kind="session", toolCallId=None, sessionId=node.id, label=node.title, startedAt=None
                )
            )
        for tool_call_id, work in live.get(node.id, {}).items():
            commands.setdefault(owner, []).append(
                ConversationBackgroundSubtask(
                    kind="command",
                    toolCallId=tool_call_id,
                    sessionId=node.id,
                    label=work.label,
                    startedAt=work.started_at,
                )
            )
    return {
        owner: sessions.get(owner, []) + sorted(commands.get(owner, []), key=lambda c: c["startedAt"] or "")
        for owner in {*sessions, *commands}
    }


def project_background_tasks(
    messages: Sequence[ConversationStateMessage],
    live: Mapping[str, BackgroundWork],
    subtasks: Mapping[int, list[ConversationBackgroundSubtask]],
    open_ids: frozenset[int],
) -> list[ConversationBackgroundTask]:
    """从工作副本的工具 part、登记表活条目、子项（:func:`project_subtasks`）与没了结的会话投影看板。

    活条目优先：占位行要等同一批调用全部结束才写入，这期间 part 上还没有记录，名字与开始时间取自
    登记表。每个活条目的调用都有 part（卡片在模型流式输出时就已建好），所以只遍历 part。
    """

    entries: list[ConversationBackgroundTask] = []
    sessions: list[ConversationBackgroundTask] = []
    outcomes = _inherited_outcomes(messages)
    for message in messages:
        inherited = message["inherited"]
        for part in message["parts"]:
            if part["type"] != "tool-call":
                continue
            tool_call_id = part["toolCallId"]
            child = _derived_session(part)
            if child is not None:
                sessions.append(
                    ConversationBackgroundTask(
                        toolCallId=tool_call_id,
                        kind="session",
                        turn=message["turn"],
                        inherited=inherited,
                        label=child[1],
                        status=outcomes.get(child[0], "completed") if inherited else None,
                        startedAt=None,
                        endedAt=None,
                        sessionId=child[0],
                        outstanding=False if inherited else child[0] in open_ids,
                        subtasks=[] if inherited else list(subtasks.get(child[0], [])),
                    )
                )
                continue
            live_work = live.get(tool_call_id)
            if live_work is not None:
                work = project_background_work(live_work)
                status: BackgroundTaskStatus = "running"
            elif "background" in part:
                work = part["background"]
                status = (
                    "settling"
                    if part["status"] == "pending"
                    else "completed"
                    if part["status"] == "completed"
                    else "cancelled"
                )
            else:
                continue
            entries.append(
                ConversationBackgroundTask(
                    toolCallId=tool_call_id,
                    kind="command",
                    turn=message["turn"],
                    inherited=inherited,
                    label=work["label"],
                    status=status,
                    startedAt=work["startedAt"],
                    endedAt=None if status in _ACTIVE else work["endedAt"],
                    sessionId=None,
                    outstanding=None,
                    subtasks=None,
                )
            )
    active = sorted((e for e in entries if e["status"] in _ACTIVE), key=lambda e: e["startedAt"] or "")
    ended = sorted(
        (e for e in entries if e["status"] not in _ACTIVE), key=lambda e: e["endedAt"] or ""
    )
    return active + sessions + ended[-MAX_ENDED_PER_SESSION:]


def _inherited_outcomes(messages: Sequence[ConversationStateMessage]) -> dict[int, InheritedSessionStatus]:
    """继承历史里各子会话最后一份最终汇报的结局（会话 id → ``completed`` / ``failed``）。汇报是开启回合的 Agent
    消息（``source``），或回合途中到达的 ``agent-message`` part；中间结果不算交差。"""

    outcomes: dict[int, InheritedSessionStatus] = {}
    for message in messages:
        if not message["inherited"]:
            continue
        sources = [message["source"]] + [
            part["source"] for part in message["parts"] if part["type"] == "agent-message"
        ]
        for source in sources:
            report = source["report"] if source is not None else None
            if source is not None and report is not None and report["ending"] != "interim":
                outcomes[source["sessionId"]] = report["status"]
    return outcomes


def _derived_session(part: ConversationStateToolCallPart) -> tuple[int, str] | None:
    """委派调用派生出的子会话（id 与名字）；没建成子会话的委派（失败、还在执行）不算。"""
    if part["toolName"] != TOOL_DELEGATE_TASK:
        return None
    data = part.get("displayData") or {}
    child_id = data.get("child_session_id")
    if not isinstance(child_id, int) or isinstance(child_id, bool):
        return None
    title = data.get("title")
    return child_id, title if isinstance(title, str) and title else "子 Agent"


def validate_background_work(value: object) -> None:
    """精确校验工具 part 上的 ``background`` 工作记录。

    异常:
        ValueError: 不满足契约。
    """

    work = as_shape(value, ConversationBackgroundWork, "snapshot tool background record")
    require_str(work["label"], "snapshot tool background label")
    require_str(work["startedAt"], "snapshot tool background startedAt")
    require_str(work["endedAt"], "snapshot tool background endedAt", nullable=True)


def validate_background_tasks(value: object) -> None:
    """精确校验看板 ``tasks``：字段集合与取值词表。

    同一调用可能先作为进行中条目、后作为结束条目出现在不同时刻的列表里，但同一份列表里不会重复
    （一次调用只有一个 part），这里仍校验唯一，防止投影拼接出错。

    异常:
        ValueError: 任一条目不满足契约。
    """

    seen: set[str] = set()
    for entry in require_list(value, "snapshot background tasks"):
        task = as_shape(entry, ConversationBackgroundTask, "snapshot background result entry")
        tool_call_id = require_non_empty_str(task["toolCallId"], "background result toolCallId")
        if tool_call_id in seen:
            raise ValueError("snapshot contains duplicate background result toolCallId")
        seen.add(tool_call_id)
        require_one_of(task["kind"], _KINDS, "background result kind")
        require_int(task["turn"], "background result turn", minimum=1)
        if not isinstance(task["inherited"], bool):
            raise ValueError("background result inherited must be a boolean")
        require_str(task["label"], "background result label")
        if task["kind"] == "command":
            require_one_of(task["status"], _STATUSES, "background result status")
            require_str(task["startedAt"], "background result startedAt")
            require_str(task["endedAt"], "background result endedAt", nullable=True)
            if task["sessionId"] is not None or task["subtasks"] is not None or task["outstanding"] is not None:
                raise ValueError("background command must not carry sessionId, outstanding or subtasks")
        else:
            require_int(task["sessionId"], "background result sessionId", minimum=1)
            if task["startedAt"] is not None or task["endedAt"] is not None:
                raise ValueError("background session entry carries no times")
            # 继承的子 Agent 带冻结结局、不会没了结；自己派生的状态读推送。
            if task["inherited"]:
                require_one_of(task["status"], _ENDED_SESSION, "background inherited session status")
                if task["outstanding"] is not False or task["subtasks"] != []:
                    raise ValueError("inherited session entry is settled and has no subtasks")
            elif task["status"] is not None:
                raise ValueError("background session entry carries no status")
            if not isinstance(task["outstanding"], bool):
                raise ValueError("background session entry outstanding must be a boolean")
            for item in require_list(task["subtasks"], "background result subtasks"):
                _validate_subtask(item)


def _validate_subtask(value: object) -> None:
    subtask = as_shape(value, ConversationBackgroundSubtask, "background subtask")
    require_one_of(subtask["kind"], _KINDS, "background subtask kind")
    require_int(subtask["sessionId"], "background subtask sessionId", minimum=1)
    require_str(subtask["label"], "background subtask label")
    if subtask["kind"] == "command":
        require_non_empty_str(subtask["toolCallId"], "background subtask toolCallId")
        require_str(subtask["startedAt"], "background subtask startedAt")
    elif subtask["toolCallId"] is not None or subtask["startedAt"] is not None:
        raise ValueError("background subtask session carries no toolCallId or startedAt")


def validate_foreground_waits(value: object) -> None:
    """精确校验 ``foregroundWaits``：互不重复的非空调用 id 列表。

    异常:
        ValueError: 不满足契约。
    """

    waits = require_list(value, "snapshot background foregroundWaits")
    if any(not isinstance(item, str) or not item.strip() for item in waits):
        raise ValueError("background foregroundWaits entries must be non-empty strings")
    if len(set(waits)) != len(waits):
        raise ValueError("snapshot contains duplicate background foregroundWaits toolCallId")


class ConversationStateBackground(TypedDict):
    """snapshot 的后台工作组：看板 ``tasks`` 与可转到后台的前台等待 ``foregroundWaits``。

    看板的历史来自持久化占位、活状态来自后台结果登记表；前台等待只在登记表（进程内）。两者由
    ``ConversationStateService.refresh_background_results`` 同一帧刷新。
    """

    tasks: list[ConversationBackgroundTask]
    foregroundWaits: list[str]


def validate_background(value: object) -> None:
    """精确校验 snapshot 的 ``background`` 组。

    异常:
        ValueError: 不满足契约。
    """

    background = as_shape(value, ConversationStateBackground, "snapshot background")
    validate_background_tasks(background["tasks"])
    validate_foreground_waits(background["foregroundWaits"])
