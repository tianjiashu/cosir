"""browser_navigate：打开地址，或在标签里后退 / 前进 / 刷新。"""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.core.tool.validation.omittable_argument import OmittableStr
from app.tools.client_tools.browser.args._shared import tab_field


# Agent 固定的视口：宿主经 CDP 设备模拟按这个尺寸排版，面板只等比缩放显示；范围与宿主的模拟能力
# 一致。不固定时视口跟随面板（宿主 ``TabEmulation``）。
class BrowserViewport(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    width: int = Field(ge=320, le=3840, description="Viewport width in CSS pixels.")
    height: int = Field(ge=240, le=2160, description="Viewport height in CSS pixels.")
    mobile: bool = Field(
        default=False,
        description=(
            "Emulate a phone: mobile meta viewport and touch input. The user agent stays desktop."
        ),
    )


# url 与 action 二选一：打开地址，或在标签里后退 / 前进 / 刷新；new_tab 只配 url。
class BrowserNavigateArgs(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    url: OmittableStr = Field(
        default=None,
        max_length=4096,
        description=(
            "http(s) URL, file:// URL or absolute local path (~/ works). "
            "Without a scheme, https is assumed (http for localhost and LAN hosts, e.g. "
            "localhost:5173). null when using action."
        ),
    )
    action: Literal["back", "forward", "reload"] | None = Field(
        default=None,
        description="Go back, forward or reload instead of opening url; null when using url.",
    )
    tab: OmittableStr = tab_field()
    new_tab: bool = Field(
        default=False,
        description="Open url in a new tab; tab is ignored.",
    )
    viewport: BrowserViewport | Literal["auto"] | None = Field(
        default=None,
        description=(
            "Fix the tab's viewport before loading, e.g. 390x844 mobile to check a phone layout. "
            "It stays on this tab until changed: set auto when done to follow the browser panel "
            "again (the default). null keeps the current one."
        ),
    )
    color_scheme: Literal["light", "dark", "auto"] | None = Field(
        default=None,
        description=(
            "Emulate prefers-color-scheme before loading; auto follows the app's appearance (the "
            "default). It stays on this tab until changed; null keeps the current one."
        ),
    )

    @model_validator(mode="after")
    def _exactly_one_target(self) -> "BrowserNavigateArgs":
        if (self.url is None) == (self.action is None):
            raise ValueError("provide exactly one of url or action")
        if self.new_tab and self.url is None:
            raise ValueError("new_tab needs a url")
        return self
