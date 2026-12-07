"""read_file 参数校验模型；字段 description 会进入模型可见的工具 schema。"""

from pydantic import BaseModel, ConfigDict, Field


class ImageRegion(BaseModel):
    """图片上的一块：坐标是原图（转正后）的像素，即读图结果或 ``image_paths`` 给出的原尺寸。"""

    model_config = ConfigDict(strict=True, extra="forbid")

    x: int = Field(ge=0, description="Left edge in pixels of the full-size image.")
    y: int = Field(ge=0, description="Top edge in pixels of the full-size image.")
    width: int = Field(gt=0, description="Width in pixels of the full-size image.")
    height: int = Field(gt=0, description="Height in pixels of the full-size image.")


class ReadFileArgs(BaseModel):
    """定义 read_file 的参数约束；字段说明面向调用该工具的 Agent。"""

    model_config = ConfigDict(strict=True, extra="forbid")

    path: str = Field(
        description=(
            "For files inside the workspace, pass a path relative to the workspace root. "
            "For files outside it, pass an absolute path. Absolute paths inside the "
            "workspace are also accepted, and a leading '~' is expanded to the home directory."
        )
    )
    offset: int = Field(
        default=1,
        ge=1,
        description=(
            "Text files: 1-indexed line number to start reading from; use the continuation "
            "offset reported by a previous read to resume. Ignored for images."
        ),
    )
    limit: int = Field(default=500, ge=1, le=2000, description="Text files: maximum number of lines to return. Ignored for images.",
    )
    region: ImageRegion | None = Field(
        default=None,
        description=(
            "Images: only this part, at full resolution, to see detail the scaled-down image "
            "loses. Ignored for text files."
        ),
    )
