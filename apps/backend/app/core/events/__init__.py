"""执行内核产出的事实事件与消费回调。

事件只描述「已经发生了什么」，不含投影逻辑；消费方（Assistant Transport projector 等）经
``EventSink`` 回调接收并自行决定如何呈现。

使用约定：

- 事件描述**已发生的事实**，不是待执行的意图；领域侧完成仲裁与落库后才发出。
- 除 ``*_delta`` 外，事件必须可按业务键（``run_id`` / ``tool_call_id``）重复投递。
"""

from app.core.events.event_sink import EventSink
from app.core.events.input_consumed_event import InputConsumedEvent
from app.core.events.message_event import (
    AssistantPartClosedEvent,
    AssistantTextDeltaEvent,
    ModelResponseCommittedEvent,
)
from app.core.events.model_activity_event import ModelActivityEvent
from app.core.events.run_event import (
    RunInitializedEvent,
    RunResultUpdatedEvent,
    RunStatusChangedEvent,
)
from app.core.events.session_event import SessionQueueChangedEvent, SessionTitleUpdatedEvent
from app.core.events.tool_call_event import (
    ToolCallArgumentsEvent,
    ToolCallCreatedEvent,
    ToolCallStatusChangedEvent,
)
from app.core.events.tool_runtime_event import (
    TerminalCommandStartedData,
    TerminalOutputDeltaData,
    ToolCallRuntimeUpdateEvent,
)
from app.core.events.workflow_event import WorkflowEvent
from app.core.events.workflow_event_envelope import WorkflowEventEnvelope

__all__ = [
    "AssistantPartClosedEvent",
    "AssistantTextDeltaEvent",
    "EventSink",
    "InputConsumedEvent",
    "ModelActivityEvent",
    "ModelResponseCommittedEvent",
    "RunInitializedEvent",
    "RunResultUpdatedEvent",
    "RunStatusChangedEvent",
    "SessionQueueChangedEvent",
    "SessionTitleUpdatedEvent",
    "TerminalCommandStartedData",
    "TerminalOutputDeltaData",
    "ToolCallArgumentsEvent",
    "ToolCallCreatedEvent",
    "ToolCallRuntimeUpdateEvent",
    "ToolCallStatusChangedEvent",
    "WorkflowEvent",
    "WorkflowEventEnvelope",
]
