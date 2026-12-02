"""search_mcp_registry 的参数。"""

from pydantic import BaseModel, ConfigDict, Field


class SearchMCPRegistryArgs(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    query: str = Field(
        min_length=1,
        description=(
            "Vendor or product name in English, matched against server names only (not capabilities), "
            "e.g. github, notion, lark; up to 3 words, searched one by one."
        ),
    )
    limit: int = Field(default=8, ge=1, le=20, description="How many servers to return.")
