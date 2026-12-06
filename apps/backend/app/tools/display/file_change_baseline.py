"""本回合里每条路径第一次被改之前的样子：改动卡净变化的起点。

按回合（``turn``）分桶，不按 Run：一个 Run 可以含多个回合（运行中用户插话即开新回合，见
``RuntimeMessageContextManager._opens_turn``），而改动卡是按回合聚合的产出——每个回合只有一条
回复（``assistant_transport/state/message_identity``），卡片就画在那条回复下。拿 Run 分桶会让
后一个回合的卡片把前一个回合的改动算进自己的数字和 diff。回合号只在 Session 内唯一（fork 会原样
复制），所以键带 ``session_id``。

展示旁路，不是业务事实：进程内、有总量上限、后端重启即空。取不到起点时这次操作自身就是净变化
（由 ``file_change_display`` 落实），不影响写入、模型侧事实与 ``write_attribution``。

为什么不接回合结束的显式释放：那要由 ``core/context`` 回调展示层，依赖方向反了；这里丢一条记录
只是退回「本次即净变化」，不会产出错误结果，按最久未用淘汰即可。
"""

from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass
from threading import Lock


@dataclass(frozen=True)
class FileChangeStart:
    """一条路径在本回合开始时的样子。

    Attributes:
        before: 第一次被改之前的完整内容；那次是新建时为空串。
        status: 第一次操作的状态（``added`` / ``modified``）。净差异据它决定是从
            ``/dev/null`` 还是从原文件算起。
    """

    before: str
    status: str


class FileChangeBaseline:
    """任意线程可调：文件工具在工作线程登记并取用，和 ``write_attribution`` 同构。"""

    # 起点要存全文，按字符数粗算总量；超出后最久未用的路径退回「本次即净变化」。
    _MAX_CHARS = 16 * 1024 * 1024

    def __init__(self) -> None:
        self._lock = Lock()
        self._starts: OrderedDict[tuple[int, int, str], FileChangeStart] = OrderedDict()
        self._chars = 0

    def remember(
        self, session_id: int, turn: int, path: str, start: FileChangeStart
    ) -> FileChangeStart | None:
        """记住这条路径在本回合的起点；之前已经记过就把更早的那一份交回来。

        查与登记在同一把锁里完成：拆成两步时，同一回合里并发的两次首改会各自认为自己是第一次，
        两边都拿不到起点。

        参数:
            session_id: 本次会话。回合号只在 Session 内唯一。
            turn: 这次调用的结果所在的回合（``ToolExecutionContext.turn``）。
            path: 文件的身份，解析后的绝对路径（展示载荷里的 ``absolutePath``）：同一文件写成相对、
                绝对两种路径也只有一个起点。
            start: 这次操作之前的样子，本回合第一次改到这条路径时作为起点登记。

        返回:
            本回合更早的起点；没有登记过（含已被淘汰）时为 ``None``。

        异常:
            无。

        副作用:
            本回合第一次见到这条路径时登记 ``start``；总量超限时按最久未用淘汰。
        """

        key = (session_id, turn, path)
        with self._lock:
            earlier = self._starts.get(key)
            if earlier is not None:
                self._starts.move_to_end(key)
                return earlier
            self._starts[key] = start
            self._chars += len(start.before)
            while self._chars > self._MAX_CHARS and len(self._starts) > 1:
                _, evicted = self._starts.popitem(last=False)
                self._chars -= len(evicted.before)
            return None


file_change_baseline = FileChangeBaseline()
