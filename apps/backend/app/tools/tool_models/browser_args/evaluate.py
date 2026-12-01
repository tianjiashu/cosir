"""browser_evaluate：在页面里求值一段表达式。"""

from pydantic import BaseModel, ConfigDict, Field

from app.core.tool.validation.omittable_argument import OmittableStr
from app.tools.tool_models.browser_args._shared import REF_PATTERN, tab_field
from app.tools.tool_models.call_intent import intent_field


class BrowserEvaluateArgs(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    # 脚本和终端命令一样难一眼读懂，所以与终端一起带意图（见 ``call_intent``）；只服务展示，不发给宿主。
    intent: str = intent_field()
    expression: str = Field(
        min_length=1,
        max_length=20_000,
        description=(
            "JavaScript expression evaluated in the page; its value comes back as JSON. Use an "
            "IIFE such as (() => { ... })() for statements; a returned Promise is awaited. With "
            "ref, the element is available as el, e.g. el.value."
        ),
    )
    # 在元素所在框架的主世界里求值：跨源、跨进程 iframe 里的元素也够得着（宿主 ``page-evaluate.ts``）。
    ref: OmittableStr = Field(
        default=None,
        pattern=REF_PATTERN,
        description=(
            "Element ref such as e12 from a snapshot: the expression runs with that element as el, "
            "inside the frame it belongs to, which also reaches elements in cross-origin iframes. "
            "Null to run in the page's main frame."
        ),
    )
    tab: OmittableStr = tab_field()
