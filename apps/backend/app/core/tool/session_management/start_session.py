"""start_session 工具：给用户开一个新的侧栏会话。用户在对话里要求了就当场开出，Agent 自己想到的只出提议卡。

与委派的分工：委派是 Agent 的下属（后台、只读、随发起方收回）；这里开出的会话归用户——用户能打开、对话、
停止它，撤回发起调用所在的回合或停止发起方都不影响已开出的会话。它只借 ``SessionExtra.started_by`` 把每次
Run 的结论汇报回来（``SessionRecord.report_to``）。

两种发起方式（``initiation``）：``user_asked`` 在调用里经 ``SessionProposalService.start_requested`` 开出；
``own_initiative`` 只返回卡片，用户点开始走 ``POST /sessions/{id}/tool-calls/{call_id}/start-session``
（``SessionProposalService.start_proposed``）。两种都把提议记在结果行的 ``ToolResultFacts.session_proposal``，
卡片是否已开出由快照的 ``lineage.startedSessions`` 投影。需要用户界面，只给侧栏会话。
"""

import json

from app.common.config.logging.logger import log
from app.core.tool.results.tool_error import tool_error
from app.core.tool.results.tool_success import tool_success
from app.core.tool.schemas import (
    TOOL_START_SESSION,
    ToolDefinition,
    ToolExecutionContext,
    ToolObservation,
)
from app.core.tool.schemas.tool_grouping import TOOL_GROUP_CHILD_AGENT
from app.core.tool.session_management.args.start_session_args import StartSessionArgs
from app.core.tool.tool_base import HandlerBase
from app.models.message_context.message_metadata.tool_message_metadata import ToolResultFacts
from app.models.session.session_fork_errors import SessionForkConflictError
from app.models.session.session_proposal import (
    SessionProposal,
    SessionProposalContext,
    SessionProposalInitiation,
)
from app.service.depends import get_session_proposal_service


class StartSessionTool(HandlerBase):
    """用户要求的当场开出，Agent 提议的返回卡片；两种都当场完成、不挂起。"""

    name: str = TOOL_START_SESSION
    # 「何时用、用哪种发起方式、提几张、简报怎么写、之后怎么做」写在系统提示词
    # （``SystemPromptBuilder._proposal_rules``），这里只说工具做什么与两种发起方式、两种上下文的区别。
    description: str = (
        "Start or propose a new sidebar conversation for a task of its own. Once started it belongs "
        "to the user, who can open and talk to it, and each time it finishes work it reports back to "
        "you automatically.\n"
        '- initiation "user_asked": the user asked for it, so it starts at once and the result gives '
        "its id.\n"
        '- initiation "own_initiative": you are suggesting it; the user sees a card and the '
        "conversation is created only if they click start.\n"
        'With context "fork" it carries this whole conversation up to this call; results of the '
        'other calls in this same message are not carried over. With "fresh" it starts with only '
        "your message and background."
    )
    args_model: type[StartSessionArgs] = StartSessionArgs
    group = TOOL_GROUP_CHILD_AGENT

    def execute(
        self,
        title: str,
        message: str,
        context: SessionProposalContext,
        initiation: SessionProposalInitiation,
        execution_context: ToolExecutionContext,
        background: str | None = None,
    ) -> ToolObservation:
        """记下提议；``user_asked`` 当场开出。参数已由准入校验（``background`` 与 ``context`` 的搭配也在那里）。

        开出失败（工作区正有结构性操作、复制来源不可用）收口为工具错误，提示稍后重试或改为提议，不向上抛。
        """
        proposal = SessionProposal(
            title=title.strip(),
            message=message.strip(),
            context=context,
            initiation=initiation,
            background=background.strip() if background is not None else None,
        )
        proposals = get_session_proposal_service()
        if initiation == "own_initiative":
            content = self._proposed_content(proposals.open_proposal_titles(execution_context.session_id))
        else:
            try:
                started = proposals.start_requested(
                    execution_context.session_id,
                    run_id=execution_context.run_id,
                    tool_call_id=execution_context.tool_call_id,
                    proposal=proposal,
                )
            except SessionForkConflictError as exc:
                log.warning(
                    "start_session_conflict",
                    extra={
                        "msg": "用户要求的会话没能开出",
                        "data": {"session_id": execution_context.session_id, "code": exc.code},
                    },
                )
                return tool_error(
                    self.name,
                    # 不可重试的只剩「这段对话还有交出去的工作没结束」，消息里已写明怎么办。
                    f"could not start the conversation: {exc.message}."
                    + (" Retry in a moment." if exc.retryable else ""),
                )
            content = (
                json.dumps(
                    {"status": "started", "session_id": started.id, "title": started.title},
                    ensure_ascii=False,
                    separators=(",", ":"),
                )
                + f"\nSession {started.id} has started and runs on its own. Each time it finishes a run, "
                "its report reaches you as an <agent_message report=...>. Do not do its work here; say "
                "in one line that it started."
            )
        return tool_success(
            tool_name=self.name,
            content=content,
            display_data={
                "kind": "session-proposal",
                "title": proposal.title,
                "message": proposal.message,
                "context": proposal.context,
                "initiation": proposal.initiation,
                **({"background": proposal.background} if proposal.background else {}),
            },
            facts=ToolResultFacts(session_proposal=proposal),
        )

    @staticmethod
    def _proposed_content(still_open: list[str]) -> str:
        """提议之后告诉模型此刻的事实与下一步；还挂着别的待处理提议时一并列出（对照 Claude Code：同一件事不提两次）。

        ``still_open`` 不含这一次：这次调用的结果行还没写。用户在对话里说开它时，模型自己开不了（没有按原卡开出的
        入口），只能请用户去点卡片。
        """
        content = (
            "The proposal card is shown to the user; nothing runs unless they click start, and only they "
            "can start it. If the user tells you to start it, ask them to click Start on the card. Do not "
            "wait for it; continue with your own work and do not repeat the proposal in your reply."
        )
        if still_open:
            content += " Also still open: " + ", ".join(f'"{title}"' for title in still_open) + "."
        return content

    def to_definition(self) -> ToolDefinition:
        return ToolDefinition(
            # 卡片由前端按 ``session-proposal`` 汇总画在回复下方（同一回合的提议合成一张）；调用行只在失败时出现。
            conversation_presentation="quiet",
            name=self.name,
            group=self.group,
            needs_user_surface=True,
            description=self.description,
            handler=self.execute,
            args_model=self.args_model,
            # 只在协作场景用，延迟加载。
            deferred=True,
        )


def build_start_session_definition() -> ToolDefinition:
    """供工具注册表登记的 start_session 定义。"""
    return StartSessionTool().to_definition()
