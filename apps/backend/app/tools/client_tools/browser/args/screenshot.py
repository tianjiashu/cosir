"""browser_screenshot：截图给模型看。"""

from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.core.tool.validation.omittable_argument import OmittableStr
from app.tools.client_tools.browser.args._shared import REF_PATTERN, tab_field


class BrowserRegion(BaseModel):
    """视口截图上的一块（像素，与动作坐标同一坐标系）；是否落在截图内由宿主按几何判断。"""

    model_config = ConfigDict(strict=True, extra="forbid")

    x: float = Field(ge=0, allow_inf_nan=False, description="Left edge in viewport screenshot pixels.")
    y: float = Field(ge=0, allow_inf_nan=False, description="Top edge in viewport screenshot pixels.")
    width: float = Field(gt=0, allow_inf_nan=False, description="Width in viewport screenshot pixels.")
    height: float = Field(gt=0, allow_inf_nan=False, description="Height in viewport screenshot pixels.")


# 截哪里：视口（默认）、整页（从顶端起、高度封顶，宿主 ``page-capture.ts`` 的 ``FULL_PAGE_MAX_HEIGHT``）、
# 单个元素（先滚入视野，宿主按修改操作处理），或视口里的一块（元素内部的一部分：画布上画的图表）。后两种图更小、
# 省上下文。验证码不在例子里：系统提示词把它交给用户亲自处理。
class BrowserScreenshotArgs(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    full_page: bool = Field(
        default=False,
        description="The whole page from its top; a very tall page is cut off, and the result says where.",
    )
    ref: OmittableStr = Field(
        default=None,
        pattern=REF_PATTERN,
        description=(
            "Only this element, e.g. an icon or an image; scrolls it into view first, adds a small "
            "margin and enlarges small ones."
        ),
    )
    region: BrowserRegion | None = Field(
        default=None,
        description=(
            "Only this part of the viewport, e.g. a chart drawn on a canvas; it must lie fully "
            "inside the viewport (scroll first). Small regions are enlarged."
        ),
    )
    tab: OmittableStr = tab_field()

    @model_validator(mode="after")
    def _one_area(self) -> "BrowserScreenshotArgs":
        if sum((self.full_page, self.ref is not None, self.region is not None)) > 1:
            raise ValueError("give at most one of full_page, ref and region")
        return self
