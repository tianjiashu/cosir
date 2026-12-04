"""测试用：给后端进程里每条 SQL 加固定延迟（SLOW_SQL_MS），模拟慢盘 / 大库。只在设置了环境变量时生效。"""

import os

_ms = os.environ.get("SLOW_SQL_MS")
if _ms:
    import time

    from sqlalchemy import event
    from sqlalchemy.engine import Engine

    _delay = int(_ms) / 1000

    @event.listens_for(Engine, "before_cursor_execute")
    def _slow(*_args):
        time.sleep(_delay)
