"""browser_logs：读页面控制台与网络日志。"""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.core.tool.validation.omittable_argument import OmittableStr
from app.tools.client_tools.browser.args._shared import tab_field


# 页面日志：宿主按标签缓冲控制台消息与网络请求（``tab-log.ts``），条目带递增序号 seq；结果里的 next
# 是下次只读新条目用的 since。省略 since 只读当前页面，给了 since 跨导航读。
class BrowserLogsArgs(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    kind: Literal["console", "network"] = Field(
        description="console for console messages and uncaught errors, network for requests."
    )
    since: int | None = Field(
        default=None,
        ge=0,
        description=(
            "Sequence number to read from, across navigations: e.g. a previous result's next for "
            "only newer entries, or 0 for all still kept. Null: the newest entries of the current "
            "page (since the tab last loaded a document)."
        ),
    )
    level: Literal["error", "warning", "info", "debug"] | None = Field(
        default=None,
        description="console only: the lowest level to include, e.g. warning for warnings and "
        "errors. Null includes all levels.",
    )
    failed_only: bool = Field(
        default=False,
        description="network only: only requests that failed (canceled included) or got a status "
        "of 400 or more.",
    )
    pattern: OmittableStr = Field(
        default=None,
        min_length=1,
        max_length=200,
        description="Case-insensitive substring of the console message text or the request URL.",
    )
    limit: int = Field(
        default=50,
        ge=1,
        le=200,
        description="Maximum entries to return; ignored when reading a body.",
    )
    body: int | None = Field(
        default=None,
        ge=1,
        description=(
            "network only: the #N of a listed request, to read its response body instead of "
            "listing; since and pattern must be null and failed_only false."
        ),
    )
    tab: OmittableStr = tab_field()

    @model_validator(mode="after")
    def _filters_match_kind(self) -> "BrowserLogsArgs":
        if self.kind == "network" and self.level is not None:
            raise ValueError("level applies to console logs only")
        if self.kind == "console" and self.failed_only:
            raise ValueError("failed_only applies to network logs only")
        if self.body is not None:
            if self.kind != "network":
                raise ValueError("body applies to network logs only")
            if self.since is not None or self.pattern is not None or self.failed_only:
                raise ValueError(
                    "body reads one request; leave since and pattern null and failed_only false"
                )
        return self
