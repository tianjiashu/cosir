"""一次模型选型的最终解析结果：模型配置（连接与能力）+ Agent 偏好 + 本次 Run 的推理强度。"""

from __future__ import annotations

from dataclasses import dataclass, field

from app.core.agents.model_settings import ModelSettings
from app.models.enums.model_protocol import ModelProtocol
from app.models.enums.reasoning_effort import ReasoningEffort, closest_effort
from app.models.model_config_record import ModelConfigRecord


@dataclass(frozen=True)
class ResolvedModel:
    """模型构建（``build_chat_model``）的唯一输入；连接与能力字段全部非空，下游不再校验完整性。

    Attributes:
        model_config_id: 本次选用的模型（「连接 id/模型名」）。
        connection_id: 所属连接；回放状态按它认来源（见 ``canonical_message``）。
        protocol: 连接的接口协议，决定用哪个聊天模型实现。
        api_key: 只在进程内流动，不进 repr、日志或任何持久化。
        effort_levels: 模型支持的推理强度档位；``reasoning_effort`` 一定落在其中或为 ``None``。
        temperature … max_tokens: 请求偏好，``None`` 表示不指定、请求里不带。
    """

    model_config_id: str
    connection_id: str
    protocol: ModelProtocol
    base_url: str
    api_key: str = field(repr=False)
    model_name: str
    context_window_k: int
    effort_levels: tuple[ReasoningEffort, ...]
    supports_image: bool
    temperature: float | None = None
    top_p: float | None = None
    max_tokens: int | None = None
    reasoning_effort: ReasoningEffort | None = None


def resolve_model(
    config: ModelConfigRecord,
    preferences: ModelSettings | None = None,
    *,
    reasoning_effort: ReasoningEffort | None = None,
) -> ResolvedModel:
    """把模型配置与偏好解析为可直接构建模型的 ``ResolvedModel``。

    优先级从高到低：``reasoning_effort``（本次 Run 选择）> ``preferences``（Agent 偏好）；连接与
    能力字段只来自 ``config``（地址与 Key 取自它所属的连接），偏好不可能改写它们。
    连接与模型字段的完整性由模型配置文件的契约在读取边界保证，这里不再校验。

    强度在这里收敛到模型的档位（``closest_effort``）：想要的档位模型没有时取最接近的一档，模型没有
    档位时不带强度。这是强度取值的唯一一处，下游拿到的强度可以直接发给厂商，解析因此不会失败。
    """

    connection, model = config.connection, config.model
    chosen = preferences or ModelSettings()
    return ResolvedModel(
        model_config_id=config.id,
        connection_id=connection.id,
        protocol=connection.protocol,
        base_url=connection.base_url,
        api_key=connection.api_key,
        model_name=model.model_name,
        context_window_k=model.context_window_k,
        effort_levels=model.effort_levels,
        supports_image=model.supports_image,
        temperature=chosen.temperature,
        top_p=chosen.top_p,
        max_tokens=chosen.max_tokens,
        reasoning_effort=closest_effort(
            model.effort_levels, reasoning_effort or chosen.reasoning_effort
        ),
    )
