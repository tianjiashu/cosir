"""browser_snapshot：读页面的可访问性大纲或正文。"""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from app.core.tool.validation.omittable_argument import OmittableStr
from app.tools.client_tools.browser.args._shared import tab_field


# 快照的视图：投影（带 ref 的大纲或页面正文）、整页或只看视口、按关键词查找（可同时用），宿主按同一次读取
# 渲染，大纲里的 ref 是同一套。正文只用来读内容，体积约为大纲的 1/3 到 1/10。
class BrowserSnapshotArgs(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    tab: OmittableStr = tab_field()
    format: Literal["outline", "text"] = Field(
        default="outline",
        description=(
            "outline: one line per element (role, name, states, link url) with refs to act on; "
            "[cursor=pointer] marks elements that only look clickable. text: just the readable "
            "content (headings, lists, tables, image alt text) for articles, docs or search "
            "results, a fraction of the size, without refs, link urls, buttons or form fields."
        ),
    )
    scope: Literal["page", "viewport"] = Field(
        default="page",
        description="viewport: only what is on screen now, e.g. after scrolling; page: the whole page.",
    )
    find: OmittableStr = Field(
        default=None,
        min_length=1,
        max_length=200,
        description=(
            "Keep only lines containing this text, ignoring case, e.g. a button label; the whole "
            "line is matched, so a role such as checkbox works too. Combines with scope. Null for "
            "no filter."
        ),
    )
    from_line: int | None = Field(
        default=None,
        ge=1,
        description=(
            "Line to continue from after a long result was cut off; the cut-off note gives it. Keep "
            "format, scope and find unchanged. Null to start at the top."
        ),
    )
