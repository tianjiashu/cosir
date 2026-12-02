"""Worker 与后端的帧上限是同一个值：任一侧单改，另一侧会把合法的大屏幕帧当成协议错误而断开会话。"""

from __future__ import annotations

import re
from pathlib import Path

from app.config.constant import Constant

PROTOCOL = Path(__file__).resolve().parents[2] / "terminal-worker" / "src" / "protocol.rs"


def test_worker_and_backend_share_the_frame_limit() -> None:
    match = re.search(
        r"pub const MAX_FRAME_BYTES: usize = (\d+) \* (\d+) \* (\d+);", PROTOCOL.read_text()
    )
    assert match is not None, "MAX_FRAME_BYTES not found in protocol.rs"
    a, b, c = (int(group) for group in match.groups())
    assert a * b * c == Constant.Terminal.MAX_FRAME_BYTES
