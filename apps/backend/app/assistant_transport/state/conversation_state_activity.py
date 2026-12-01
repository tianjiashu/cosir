"""Session 当前活动（最新 Run 摘要）的 Transport 契约。"""

from typing_extensions import TypedDict

from app.assistant_transport.state.wire_shape import as_shape, require_str
from app.core.events.model_activity_event import ModelActivityPhase
from app.models.enums.reasoning_effort import ReasoningEffort
from app.models.run.run_record import RunError
from app.models.run.run_usage import RunUsage


class ModelActivity(TypedDict):
    """当前模型步的瞬时输出阶段；不持久化、不参与调度。

    ``startedAt`` 是这一模型步第一个阶段事件的发生时刻（ISO 8601），同一步内换阶段不变：前端「思考中」的
    计时只认它，与调用 part 的 ``startedAt`` 同源（事件时刻，投影器不读墙钟），运行中刷新也接得上。
    """

    stepId: str
    phase: ModelActivityPhase
    startedAt: str


class ConversationStateLaunch(TypedDict):
    """Run 冻结的发起配置；前端据此锁定运行期配置控件（运行期配置锁定）。

    ``modelConfigId`` 是「连接 id/模型名」；模型从配置文件删除后仍保留原 id，
    前端按目录查不到即视为已删除。
    """

    modelConfigId: str | None
    reasoningEffort: str | None


def validate_launch(value: object) -> None:
    """精确校验一份发起配置（当前活动与分叉继承共用）。"""

    launch = as_shape(value, ConversationStateLaunch, "snapshot launch")
    require_str(launch["modelConfigId"], "snapshot launch modelConfigId", nullable=True)
    require_str(launch["reasoningEffort"], "snapshot launch reasoningEffort", nullable=True)


def run_launch_snapshot(
    model_config_id: str | None, reasoning_effort: ReasoningEffort | None
) -> ConversationStateLaunch:
    return ConversationStateLaunch(modelConfigId=model_config_id, reasoningEffort=reasoning_effort)


class ConversationStateActivity(TypedDict):
    """Session 当前活动：最新 Run 的状态摘要，对话界面判断运行中、停止、恢复、配置锁定与用量都只读它。

    是最新 Run 的投影而不是第二套状态机：事实源仍是 ``RunModel.status``。Run 身份不上
    wire：``turn`` 是这个 Run 最后一个可见回合（还没有可见回合时为 ``None``），结局写到这一回合的
    回复上，前端据此认出「当前回复」；``resumable`` 是后端的恢复判定（cancelled / failed 且最后一个
    回合没被撤回），前端不另推断。投影保证：所有 Run 事件都在这个 Run 仍是当前活动时同步发出，所以
    事件不必再按 Run 号路由。
    ``error`` 只在 Run 进入失败 / 取消终态时携带 ``code`` + UI ``message``。``startedAt`` 是 Run
    记录的创建时间（ISO 8601），前端据此做运行中的本地计时；终态耗时在 ``outcome.durationMs``。
    """

    modelActivity: ModelActivity | None
    status: str
    turn: int | None
    resumable: bool
    startedAt: str
    endReason: str | None
    error: RunError | None
    usage: RunUsage | None
    contextWindowTotal: int | None
    launch: ConversationStateLaunch
