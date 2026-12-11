"""客户端工具：在用户设备上的应用（现在是桌面宿主）里执行、由后端定义的 Agent 工具。

模型与用户看到的一切都在后端定：名字、说明、参数、时限、结果怎么写给模型。客户端只负责执行并返回事实，连上时
上报自己能执行哪些（``HostLink.submit_tool`` 据此放行）。参数契约由 ``scripts/export_client_tool_contract.py``
从 :data:`app.tools.tool_registration.CLIENT_TOOLS` 导出成客户端的 ``client-tools/contract.json``。

加一个：写参数模型与子类，加进 ``CLIENT_TOOLS`` 并重新导出，再在客户端按同名注册执行函数。
"""

from __future__ import annotations

from abc import abstractmethod
from typing import Any, ClassVar

from app.core.tool.schemas import ToolDefinition, ToolExecutionContext, ToolObservation
from app.core.tool.tool_base import HandlerBase
from app.tools.client_tools.errors import HostCallError
from app.tools.client_tools.host_call import call_client_tool, host_error_observation
from app.tools.tool_models.call_intent import INTENT_FIELD


class ClientTool(HandlerBase):
    """一次调用的固定流程：参数原样交给客户端执行，成功交给 :meth:`render`，失败交给 :meth:`render_error`。"""

    # 客户端执行的时限（秒），随每次请求带去；后端的等待时限由 ``call_client_tool`` 在它之上加链路余量。
    timeout_seconds: ClassVar[float]
    # 是否延迟加载，见 ``ToolDefinition.deferred``。
    deferred: ClassVar[bool] = False

    def execute(
        self, *, execution_context: ToolExecutionContext, **arguments: Any
    ) -> ToolObservation:
        """``arguments`` 是校验后参数模型的全部字段（执行器按 ``model_dump()`` 展开），未给的为 ``None``：正是导出的
        契约描述的形状，不逐个转抄。调用意图只服务展示，不发给客户端（导出时同样去掉）。"""

        arguments.pop(INTENT_FIELD, None)
        try:
            result = call_client_tool(
                self.name,
                arguments,
                context=self.client_context(execution_context),
                execution_context=execution_context,
                timeout_seconds=self.timeout_seconds,
            )
        except HostCallError as error:
            return self.render_error(error)
        return self.render(result, arguments, execution_context)

    def client_context(self, execution_context: ToolExecutionContext) -> dict[str, Any]:
        """执行要用、只有后端知道的事实；``session_id`` 每次都带，不必写在这里。"""

        del execution_context
        return {}

    @abstractmethod
    def render(
        self, result: Any, arguments: dict[str, Any], execution_context: ToolExecutionContext
    ) -> ToolObservation:
        """把客户端返回的事实写成给模型的观察。"""

    def render_error(self, error: HostCallError) -> ToolObservation:
        """失败写成观察；有自己错误码的能力先解释自己的，其余交给 ``host_error_observation``。"""

        return host_error_observation(self.name, error)

    def to_definition(self) -> ToolDefinition:
        return ToolDefinition(
            name=self.name,
            group=self.group,
            description=self.description,
            handler=self.execute,
            args_model=self.args_model,
            deferred=self.deferred,
        )
