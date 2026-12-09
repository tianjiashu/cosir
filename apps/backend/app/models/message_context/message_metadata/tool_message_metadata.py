"""工具结果行的持久化事实：展示事实、等待状态、后台工作记录，以及工具交给运行时的结构化结果。

模型只读观察的 ``content``，卡片只读 ``display_data``；``ToolResultFacts`` 是既不进模型正文、也不进
卡片的那部分后端事实（交付记录、已加载的工具、文件事实与正文是否被截断）。
"""

from pydantic import BaseModel, ConfigDict, JsonValue

from app.models.configuration_proposal import ConfigurationProposal, ConfigurationProposalOutcome
from app.models.deliverable_file import Deliverable, DeliveredFile
from app.models.enums.tool_call_status import ToolCallEventStatus
from app.models.external_tool import ExternalToolDefinition
from app.models.mcp_sign_in_target import MCPSignInTarget
from app.models.message_context.message_metadata.base.message_metadata_base import MessageMetadata
from app.models.session.session_proposal import SessionProposal, SessionProposalOutcome

# 文件系统交出的事实（``app/tools/file_system`` 的 ``FileFacts`` 的 JSON 形态）：core 只存放、透传，不解读。
FileFactsPayload = dict[str, JsonValue]


class BackgroundWork(BaseModel):
    """一次后台工作的持久化记录，挂在这次调用的后台占位行上，看板与卡片都从它重建。

    后台工作目前只有终端命令（``execute_terminal`` 转后台或直接后台运行），所以不记种类；出现第二种时
    再加，不预留。

    为什么不单独建表：后台工作就是对话里的一次工具调用，占位行已经随对话 fork、撤回、Session
    删除；记录挂在它上面，看板就是对话的一个投影，没有第二个事实源要手工同步。工作是否还在跑
    不在这里（进程内 ``command_results`` 的活条目才是），这里只记重启后还需要的事实。

    时间都是 UTC ISO 字符串，取自工作本身而不是行的时间戳：fork 复制行时会重新生成时间戳。
    """

    model_config = ConfigDict(extra="forbid", frozen=True)
    # 启动工作的 Run（只是来历：工作属于 Session，生命周期不看它）。
    run_id: int | None
    # 看板与等待提示的标签，登记时由工具从事实里取（命令的意图、子 Agent 名）；UI 动词、图标与本地化仍归前端。
    label: str
    # 登记后台结果的时刻（转到后台的调用是它开始前台等待的时刻）。
    started_at: str
    # 结论到达、被撤销或被重启中断的时刻；还在等结论时为 ``None``。
    ended_at: str | None = None


class ToolResultFacts(BaseModel):
    """一次前台工具调用交出的后端事实集合，挂在结果行的 ``ToolMessageMetadata.facts`` 上；后台终端命令的
    结论在 ``background_result`` 行上才被模型看到，它的事实挂在那一行（``UserMessageMetadata.facts``）。

    它只给后端规则、投影与清单读：既不进模型正文（模型只看观察的 ``content``），也不进卡片展示
    （那归 ``display_data``）。这些事实也不能从正文反解——正文要过输出预算、可能被截断，也不带执行
    要用的定位信息，后端规则同样不解析正文。

    工具经 ``tool_success(facts=...)`` 交出，随结果行持久化，再随上下文继承（分叉）、移出（撤回）与
    重建（恢复、重启）。整份为空（``facts is None``）表示这次调用不交出任何后端事实。

    每个字段只属于一个工具（见各字段注释），新的同类事实在这里加一个字段即可，构造、投递与持久化
    都不用改。读取方按字段分工：

    - ``deliverables``：交付卡与产出清单的事实源（``assistant_transport/projection/tool_result``、
      ``conversation_state_output``）；
    - ``created_files``：产出清单的另一个来源，不出交付卡（同上）；
    - ``loaded_external_tools`` / ``loaded_builtin_tools``：下一次请求的工具集与准入
      （``runtime_message_context_manager``、``core/tool/external_tools``）；
    - ``file_facts``：文件读写证据，不透明，只有 ``app/tools/file_system`` 解读（core 经执行上下文原样交还）；
    - ``content_truncated``：通用输出预算截断了模型正文，文件系统据此不认这次结果里的读取证据；
    - ``session_proposal``：用户点提议卡时开出会话所读的内容（``SessionProposalService``）；
    - ``configuration_proposal``：用户应用配置提议时读的内容（``ConfigurationProposalService``）；
    - ``mcp_sign_in``：需要登录卡与登录后的通知（``assistant_transport/projection/tool_result``、
      ``notices.request_notices``）。

    实例构造后不可变（``frozen`` + ``extra="forbid"``）：事实只能在结果行产生时决定，读取方不得
    原地修改；需要改写时用 ``model_copy(update=...)`` 生成新副本。
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    # 交付记录（只有 ``present_deliverables``）：卡片与产出清单的事实源，见 ``app.models.deliverable_file``。
    deliverables: tuple[Deliverable, ...] | None = None
    # 文件工具在工作区里新建的文件（经 ``FileFacts.as_result``）：只进产出清单，不出交付卡。
    created_files: tuple[DeliveredFile, ...] | None = None
    # ``tool_search`` 加载的工具：两项合起来是「已加载」的唯一事实（见 ``RequestTools``）。外部工具存定义
    # 快照（见 ``app.models.external_tool``）；内置工具只存名字，定义取 Session 工具面固化的那一份。
    loaded_external_tools: tuple[ExternalToolDefinition, ...] | None = None
    loaded_builtin_tools: tuple[str, ...] | None = None
    # 文件读写工具交出。
    file_facts: FileFactsPayload | None = None
    # 由执行器的通用输出预算写下：模型看到的不是全文。
    content_truncated: bool = False
    # 提议开出的会话（只有 ``start_session``）：用户点开始时的唯一来源，见 ``app.models.session.session_proposal``。
    session_proposal: SessionProposal | None = None
    # 配置提议（只有 ``propose_configuration``）：应用时的唯一来源，见 ``app.models.configuration_proposal``。
    configuration_proposal: ConfigurationProposal | None = None
    # MCP 工具调用因需要用户登录而失败（只有 ``mcp__*`` 工具）：要登录的服务，见 ``app.models.mcp_sign_in_target``。
    mcp_sign_in: MCPSignInTarget | None = None


class ToolMessageMetadata(MessageMetadata):
    """工具结果的展示事实与等待状态：``pending`` 的等待占位就是「等你操作」（见 :attr:`awaiting_decision`），
    其余字段是卡片重建所需载荷。"""

    status: ToolCallEventStatus
    display_data: dict[str, object] | None = None
    # 只在 ``cancelled`` 时有：被谁、为什么没做完（已取消、已停止、已中断、未作答、分叉未继承），调用行照写。
    # 失败不带说明：失败在界面上只是一个标志，原因只交给模型。
    cancel_reason: str | None = None
    # 后台结果的后台占位（见 ``ToolObservation.background``）：存在即后台占位，卡片状态与看板条目
    # 的持久化事实源。
    background: BackgroundWork | None = None
    # 工具交给运行时的结构化结果（见 ``ToolResultFacts``）。与 ``background``
    # 一样「有才写」：投影不会因为某次事件没带它而清掉 part 上已有的。
    facts: ToolResultFacts | None = None
    # ``start_session`` 提议行的用户结局（见 ``SessionProposalOutcome``）：事后才发生，所以不进只在结果行产生时
    # 决定的 ``facts``，与 ``background`` 一样由事后的更新写入（``SessionProposalService``）。
    proposal_outcome: SessionProposalOutcome | None = None
    # ``propose_configuration`` 提议行的用户结局：同样事后写入（``ConfigurationProposalService``），且会前进
    # （待登录 → 已应用），所以新值整份取代旧值。
    configuration_outcome: ConfigurationProposalOutcome | None = None

    @property
    def awaiting_decision(self) -> bool:
        """决定入口与展示投影共用的等待条件。"""
        return self.status == "pending" and self.background is None

    def merged_onto(self, previous: "ToolMessageMetadata") -> "ToolMessageMetadata":
        """结果行 metadata 的更新规则，全仓只此一处：状态与取消原因取新值，展示数据、后台记录、结果事实与两种提议结局
        「有才写」
        ——新值为空时沿用旧值。

        更新方（决定并入、后台结论并入、Run 外的占位结算）常常只知道新的状态，不知道也不该覆盖卡片的
        展示数据与后台记录；所以空值表示「不变」，而不是「清空」。目前没有需要清空这几项的场景。
        """
        return ToolMessageMetadata(
            status=self.status,
            cancel_reason=self.cancel_reason,
            display_data=self.display_data or previous.display_data,
            background=self.background or previous.background,
            facts=self.facts or previous.facts,
            proposal_outcome=self.proposal_outcome or previous.proposal_outcome,
            configuration_outcome=self.configuration_outcome or previous.configuration_outcome,
        )
