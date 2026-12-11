"""指针动作：点击、悬停、拖放，以及它们共用的落点。

元素用快照里的 ref 指定，也可以给坐标覆盖快照里没有的东西（画布、地图、滑块上的某一点）；
坐标是此刻视口截图上的像素（宿主换回 CSS 像素，见 ``_shared.X_FIELD``）。
"""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.core.tool.validation.omittable_argument import OmittableStr
from app.tools.client_tools.browser.args._shared import (
    MODIFIERS,
    POINT_REF_DESCRIPTION,
    REF_PATTERN,
    X_FIELD,
    Y_FIELD,
    one_point,
    repeat_field,
)


class ClickAction(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    type: Literal["click"]
    ref: OmittableStr = Field(default=None, pattern=REF_PATTERN, description=POINT_REF_DESCRIPTION)
    x: float | None = X_FIELD
    y: float | None = Y_FIELD
    button: Literal["left", "right"] = Field(
        default="left", description="right opens the page's context menu."
    )
    click_count: Literal[1, 2, 3] = Field(
        default=1,
        description=(
            "2 double-clicks (select a word, open an item), 3 triple-clicks (select a line or "
            "paragraph); not together with repeat."
        ),
    )
    modifiers: MODIFIERS | None = Field(
        default=None,
        max_length=4,
        description=(
            "Keys held during the click, e.g. Shift to extend a selection, ControlOrMeta to add "
            "to it."
        ),
    )

    # 多击手势与连点不叠加：N 次多击没有场景，两者叠加后语义也含糊。
    repeat: int = repeat_field("Click")

    @model_validator(mode="after")
    def _point(self) -> "ClickAction":
        one_point(self.ref, self.x, self.y)
        if self.click_count > 1 and self.repeat > 1:
            raise ValueError(
                "use click_count for a double or triple click, or repeat for separate clicks, not both"
            )
        return self


class HoverAction(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    type: Literal["hover"]
    ref: OmittableStr = Field(
        default=None,
        pattern=REF_PATTERN,
        description="Element to hover, e.g. to open a hover menu; null when using x and y.",
    )
    x: float | None = X_FIELD
    y: float | None = Y_FIELD

    @model_validator(mode="after")
    def _point(self) -> "HoverAction":
        one_point(self.ref, self.x, self.y)
        return self


class BrowserPoint(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    ref: OmittableStr = Field(default=None, pattern=REF_PATTERN, description=POINT_REF_DESCRIPTION)
    x: float | None = X_FIELD
    y: float | None = Y_FIELD

    @model_validator(mode="after")
    def _point(self) -> "BrowserPoint":
        one_point(self.ref, self.x, self.y)
        return self


# 按住左键从 start 移到 end 再松开：拖放排序、滑块、在画布上画线。两端都要在视口里；ref 的那端
# 会先滚入视野，可能把另一端滚走，所以离得远时先 scroll 好再用坐标。
# start / end 不写字段描述：OpenAI SDK 导出时遇到带兄弟键（如 description）的 ``$ref`` 会把定义整份内联，
# 两端各复制一份 BrowserPoint、``$defs`` 里那份反而没人引用；字段名已说清是按下与松开的位置。
class DragAction(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    type: Literal["drag"]
    start: BrowserPoint
    end: BrowserPoint
