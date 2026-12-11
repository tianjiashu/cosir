"""browser_evaluate：在页面里求值一段表达式。"""

from pydantic import BaseModel, ConfigDict, Field

from app.core.tool.validation.omittable_argument import OmittableStr
from app.tools.client_tools.browser.args._shared import REF_PATTERN, tab_field
from app.tools.tool_models.call_intent import intent_field


class BrowserEvaluateArgs(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    # 脚本和终端命令一样难一眼读懂，所以与终端一起带意图（见 ``call_intent``）；只服务展示，不发给宿主。
    intent: str = intent_field()
    expression: str = Field(
        min_length=1,
        max_length=20_000,
        description=(
            "A single expression, not statements: wrap statements in an IIFE, e.g. "
            "(async () => { ... })(); a returned Promise is awaited. Return plain data (e.g. "
            "el.textContent, not el): DOM nodes and functions come back only as a short "
            "description, and a value over 8,000 characters is cut off."
        ),
    )
    # 在元素所在框架的主世界里求值：跨源、跨进程 iframe 里的元素也够得着（宿主 ``page-evaluate.ts``）。
    ref: OmittableStr = Field(
        default=None,
        pattern=REF_PATTERN,
        description=(
            "Element ref from a snapshot, e.g. e12: the expression sees it as el and runs in its "
            "frame, the way to reach content inside iframes (cross-origin too). Null runs in the "
            "top frame."
        ),
    )
    tab: OmittableStr = tab_field()
