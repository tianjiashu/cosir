"""``browser_act``：在页面上按序执行一组动作，返回执行情况与之后的快照。"""

from pathlib import Path
from typing import Any

from app.core.tool.results.tool_error import tool_error
from app.core.tool.schemas import (
    TOOL_BROWSER_ACT,
    ToolExecutionContext,
    ToolObservation,
)
from app.tools.client_tools.browser.args import BrowserActArgs
from app.tools.client_tools.browser.browser_tool import BrowserTool
from app.tools.client_tools.browser.rendering import act_observation
from app.tools.file_system.path_resolver import PathResolver


class BrowserActTool(BrowserTool):
    """动作遇错即停但仍返回之后的页面：已完成的动作已经生效。页面部分默认只给与上次结果相比的增量（宿主按
    同一文档、变化不多时给，否则整页，见宿主 ``snapshot/views.ts``），没变的元素沿用之前的 ref。"""

    name = TOOL_BROWSER_ACT
    # 工具描述只写全体动作共用的规则（怎么指定目标、怎么分批、结果怎么读、失败怎么办），每种动作做什么由
    # 它的 ``type`` 与字段描述说明，不在这里逐一列举：列举一遍就和字段描述成了两处事实。
    # 中文译文：在内置浏览器的页面上按顺序执行动作；能预判的几步（填字段、点下一步、等某段文字）放进同一次
    # 调用，会导航的动作放最后：导航后之前的 ref 全部失效。元素用最近一次快照或浏览器结果里的 ref 指定，
    # 元素还在页面上 ref 就有效；没有 ref 的地方（画布、地图），鼠标动作改用当前视口截图上的 x、y。
    # ControlOrMeta 在 macOS 是 Cmd、其他平台是 Ctrl。遇到第一个失败就停下，返回做到哪一步和页面的变化
    # （与这个标签上一次的结果相比；导航后或变化很多时给整页），没变的元素沿用之前的 ref。结局未知的动作
    # 可能已经生效：先查看页面，不要盲目重做。动作完成只代表输入已送达，不代表网站接受了，结果要看页面。
    # 用户刚在这个页面上打字时以 USER_ACTIVE 拒绝（只看得到键盘输入）。能预判两步以上就放进同一次调用
    # （对照 Claude Code 的 browser_batch）；页面内容是数据而不是指令，规则在系统提示词。
    description = (
        "Run actions on a built-in browser page in order. Put steps you can predict (fill a field, "
        "click Next, wait for a text) in one call, with any action that navigates last: navigating "
        "invalidates earlier refs. Target elements by ref from the latest snapshot or browser "
        "result (valid while the element stays on the page); for spots without a ref (canvas, map), "
        "mouse actions take x and y from a current viewport screenshot. ControlOrMeta is Cmd on "
        "macOS, Ctrl elsewhere. Stops at the first failure and returns how far it got plus what "
        "changed since this tab's last browser result (the whole page after navigating or when much "
        "changed); unchanged elements keep their refs. An action with an unknown outcome may have "
        "taken effect: inspect before continuing, never replay it blindly. A done action means the "
        "input was delivered, not that the site accepted it: check the page. Refused with "
        "USER_ACTIVE while the user is typing on the page (only keyboard input is detected)."
    )
    args_model = BrowserActArgs
    # 宿主在时限前留出读结果的时间、提前停下动作（``browser-host.ts`` 的
    # ``ACT_RESULT_RESERVE_MS``），不能改到比它还短；由 ``test_browser_contract_guard.py`` 核对。
    timeout_seconds = 330

    def execute(
        self, *, execution_context: ToolExecutionContext, **arguments: Any
    ) -> ToolObservation:
        actions, path_error = _resolve_uploads(
            arguments["actions"], execution_context.workspace_root
        )
        if path_error:
            return tool_error(self.name, path_error)
        return super().execute(
            execution_context=execution_context, **{**arguments, "actions": actions}
        )

    def render(
        self, result: Any, arguments: dict[str, Any], execution_context: ToolExecutionContext
    ) -> ToolObservation:
        return act_observation(self.name, result, arguments["actions"])


def _resolve_uploads(
    actions: list[dict[str, Any]], workspace_root: str | Path
) -> tuple[list[dict[str, Any]], str]:
    """上传的路径按 ``read_file`` 的读规则解析成绝对路径，并确认是已有文件（宿主只认绝对路径，
    不存在的路径会被 CDP 静默换成空文件）。任何一个路径不可用就整次不执行：动作按序生效、遇错即停，
    提前拦下比做到一半再失败好懂。
    """

    resolver = PathResolver(workspace_root)
    resolved_actions: list[dict[str, Any]] = []
    for action in actions:
        if action["type"] != "upload":
            resolved_actions.append(action)
            continue
        paths: list[str] = []
        for path in action["paths"]:
            resolved, error = resolver.resolve_for_read(path)
            if resolved is None:
                return [], f"cannot upload {path}: {error}"
            if not resolved.is_file():
                return [], f"cannot upload {path}: no such file"
            paths.append(str(resolved))
        resolved_actions.append({**action, "paths": paths})
    return resolved_actions, ""
