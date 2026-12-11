"""键盘动作：往输入框里打字、按键或按快捷键。"""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.core.tool.validation.omittable_argument import OmittableStr
from app.tools.client_tools.browser.args._shared import (
    MODIFIERS,
    REF_FIELD,
    REF_PATTERN,
    repeat_field,
)

_KEY_BY_KEY_MAX_CHARS = 500

_NAMED_KEY = Literal[
    "Enter",
    "Tab",
    "Escape",
    "Backspace",
    "Delete",
    "ArrowUp",
    "ArrowDown",
    "ArrowLeft",
    "ArrowRight",
    "Home",
    "End",
    "PageUp",
    "PageDown",
    "Space",
]
# 单个小写字母或数字：配合修饰键组成快捷键（大写用 Shift）。
_CHARACTER_KEY = Annotated[str, Field(pattern=r"^[a-z0-9]$")]


class TypeAction(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    type: Literal["type"]
    ref: str = REF_FIELD
    text: str = Field(max_length=10_000, description="Text to type.")
    clear: bool = Field(default=False, description="Clear the field first.")
    submit: bool = Field(default=False, description="Press Enter after typing.")
    key_by_key: bool = Field(
        default=False,
        description=(
            "Send a key event per character instead of inserting the text at once, for fields "
            "that react to each keystroke (autocomplete, masked or code inputs). Slower; at most "
            f"{_KEY_BY_KEY_MAX_CHARS} characters."
        ),
    )

    # 逐键输入每个字符两条 CDP 命令：限长让一次动作的耗时可预期（宿主的方法总时限是固定的，动作要在它之内收尾）。
    @model_validator(mode="after")
    def _key_by_key_length(self) -> "TypeAction":
        if self.key_by_key and len(self.text) > _KEY_BY_KEY_MAX_CHARS:
            raise ValueError(f"key_by_key takes at most {_KEY_BY_KEY_MAX_CHARS} characters")
        return self


class PressAction(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    type: Literal["press"]
    key: _NAMED_KEY | _CHARACTER_KEY = Field(
        description="A named key, or one lowercase letter or digit (add Shift for uppercase)."
    )
    modifiers: MODIFIERS | None = Field(
        default=None,
        max_length=4,
        description=(
            "Keys held while pressing, for shortcuts the page handles, e.g. ControlOrMeta with "
            "Enter to send. Editing shortcuts (select-all, undo) do not work; edit text with type."
        ),
    )
    ref: OmittableStr = Field(
        default=None,
        pattern=REF_PATTERN,
        description="Focus this element first; null presses on the focused element.",
    )
    repeat: int = repeat_field("Press it")
