"""Session 级的投递通道：进入一次执行的全部输入，在下一次模型请求前取光。"""

from __future__ import annotations

import heapq
import itertools
import threading
from collections.abc import Callable
from typing import cast

from app.core.workflow.message_queue.session_message import NoticeBody, SessionMessage


class RunMailbox:
    """进入 Run 的唯一通道，不是事实源：由 Session 的 actor 持有，每次开始执行时 :meth:`reset`，
    不跨重启。

    两种条目，按有没有 ``id`` 区分：

    - 外部队列行的副本（:meth:`post`，有 ``id``）：事实仍在外部队列，``prepare_input`` 并入时才
      确认删除；执行结束、取消或进程退出时未确认的留在外部队列，下次执行开始时重新投递。别的 Session、
      工具与 HTTP 交来的输入一律先进外部队列，再由调度方投到这里。副本是外部队列的子集：行在确认之外被
      删除（用户撤回）时，由投递方在同一 Session 闸门内经 :meth:`discard` 拿掉副本。
    - 本次执行自己产生的通知（:meth:`notify`，没有 ``id``）：工具准入、旧终端失效、续写提示只对
      这次执行的下一次请求有意义，不落库、不需要确认，随 :meth:`reset` 丢弃。只收 ``NoticeBody``，
      所以执行内无法绕过外部队列投递别的输入。

    挂起判定看 :meth:`has_wakeable`（消息体的唤醒范围，与调度规则同一条），不看是否为空：多数通知
    不值得为它推进，只有「等着的东西没了」那几种算（见 ``NOTICE_WAKE_SCOPES``）。
    工具产出的图片不经这里：它是调用结果的一部分，要紧跟本批 tool
    消息（见 ``write_tool_images``）。

    出队按消息体的固定优先级（``PRIORITY``），同优先级按投递顺序：用户输入、后台结果与决定之间不
    重排，保持对话时间线。通知由 prepare_input 经 :meth:`take_notices` 一次取光、合成一条写入；
    需要绕过模型直接执行的决定经 :meth:`take_first` 先挑出来——这条判定要查工具注册表，不放在这里。

    派发方在事件循环线程投递，``prepare_input`` 在工作线程取出，因此用锁保护；取出不阻塞。同一行
    在一次执行内只收一次：派发方每次都按外部队列全量投递，去重放在这里。
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        # (优先级, 投递序号, 消息)：序号保证同优先级先进先出，且不比较消息本身。
        self._heap: list[tuple[int, int, SessionMessage]] = []
        self._order = itertools.count()
        # 本次执行已收过的外部队列行 id。
        self._seen: set[int] = set()

    def reset(self) -> None:
        """开始一次新执行：丢弃残留消息（含没写入的执行内通知）与去重记录。"""
        with self._lock:
            self._heap.clear()
            self._seen.clear()

    def post(self, message: SessionMessage) -> bool:
        """投递外部队列副本，返回是否首次接收；重复投递不能再次触发输入接管。"""
        row_id = cast(int, message.id)
        with self._lock:
            if row_id in self._seen:
                return False
            self._seen.add(row_id)
            self._push(message)
            return True

    def notify(self, notice: NoticeBody) -> None:
        """投递一条本次执行产生的通知（没有队列行，不需要确认）。"""
        with self._lock:
            self._push(SessionMessage.of(notice))

    def take_notices(self) -> list[SessionMessage]:
        """按投递顺序取出全部通知（两种来源都在内），其余消息顺序不变。"""
        with self._lock:
            notices = sorted(entry for entry in self._heap if entry[2].kind == "notice")
            if notices:
                self._heap = [entry for entry in self._heap if entry[2].kind != "notice"]
                heapq.heapify(self._heap)
            return [entry[2] for entry in notices]

    def take_first(self, predicate: Callable[[SessionMessage], bool]) -> SessionMessage | None:
        """按出队顺序取出第一条满足条件的消息，其余消息顺序不变；没有时返回 ``None``。"""
        with self._lock:
            for entry in sorted(self._heap):
                if predicate(entry[2]):
                    self._heap.remove(entry)
                    heapq.heapify(self._heap)
                    return entry[2]
            return None

    def ordered(self) -> list[SessionMessage]:
        """按出队顺序列出当前全部消息，不取出（并入前要先看一眼会写下什么的调用方用）。"""
        with self._lock:
            return [entry[2] for entry in sorted(self._heap)]

    def pop(self) -> SessionMessage:
        with self._lock:
            return heapq.heappop(self._heap)[2]

    def isEmpty(self) -> bool:
        with self._lock:
            return not self._heap

    def has_wakeable(self, run_id: int) -> bool:
        """是否有能推进这个活动 Run 的消息（``SessionMessage.wakes``）；挂起前据此决定直接继续还是挂起。"""
        with self._lock:
            return any(entry[2].wakes(run_id) for entry in self._heap)

    def user_input_ids(self) -> list[int]:
        """已投递、尚未并入的用户输入（外部队列行 id）。在途工作是否为它们让位由
        ``SessionMessageQueue.mark_interrupted_work`` 按事实裁决：闸门外读到的副本可能刚被撤回。
        只有用户亲手打的让在途工作让位：Agent 消息与主人交代的工作（委派方的追加）不打断。"""
        with self._lock:
            return [cast(int, entry[2].id) for entry in self._heap if entry[2].from_user]

    def discard(self, row_id: int) -> None:
        """拿掉一行已撤回的副本（不在时什么也不做）；去重记录保留，同一行不会再被投进来。"""
        with self._lock:
            self._heap = [entry for entry in self._heap if entry[2].id != row_id]
            heapq.heapify(self._heap)

    def _push(self, message: SessionMessage) -> None:
        heapq.heappush(self._heap, (type(message.body).PRIORITY, next(self._order), message))
