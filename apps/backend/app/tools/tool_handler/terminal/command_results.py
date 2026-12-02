"""终端命令的结果登记：一次 ``execute_terminal`` 调用登记一条，结论作为工具结果返回或稍后以
``background_result`` 回投。

真正需要「调用闭合后工作继续、结论稍后回投」的只有终端命令（派生 Session 是多 Agent 编排，结论由
``reporting`` 汇报），所以这张表归终端工具层。条目以 ``tool_call_id`` 为键，每条
恰好产出一个结论；登记表只记录「结论回投给谁、谁在等、撤销时停哪个作业」，不持有命令本身的执行状态——
命令的进程与运行中观察归 ``terminal_runtime``（``running_commands``，进程退出即移除），登记表活到结论
交付完，两者生命周期不同、各管一段。

归属：后台工作属于 Session，不属于登记它的 Run——Run 可以先结束，结论稍后到达时照常唤醒或开出新 Run；
``wait_messages`` 等的是整个 Session 的后台工作。用户停止 Session 不碰它们（只打断当前驱动）；上游收回、
删除与关闭撤销 Session 的全部条目。

core 里有几处要问它（汇报是否为中间结果、``wait_messages``、收回时撤销），依赖方向只允许
``app.tools → core``，所以 core 经端口 ``core.tool.background_commands`` 问，lifespan 把这张表注入进去。

事实边界：进程内协调状态，不持久化、不跨重启、重启后不重建；重启收尾见 ``RecoverService``。

两种监听（``mode``）：后台条目的结论由登记表订阅作业、以消息回投；前台条目的工具线程还在等，结论作为
工具结果返回，可被 ``detach`` 改为后台（转到后台，登记表此时接过订阅）。只有后台条目在对话里有占位行
（卡片状态见设计文档「卡片状态」），占位行的结算由调用方完成，登记表不碰 context。

生命周期（每条恰好结束一次，由 ``_entries`` 的 pop 保证）：
- 完成：作业产出结论时经订阅调用 ``complete``，出队与投递在同一入口（pop-once 防重复投递，结局只有
  「投递」与「撤销」两种）；前台条目正常结束时调用 ``settle_foreground``，与 ``detach`` 在同一把锁内
  裁决先后；
- 单停：用户点卡片停止与 Agent 的 ``terminal_stop`` 同经 ``request_cancel``，只停作业、条目留到作业带着
  取消结论收尾，回执经 ``complete`` 投递（唤醒范围 ``owed``：唤醒活动 Run，空闲时只有委派子会话开 Run
  收尾）；Run 取消时前台等待经 ``cancel_foreground``，与 ``detach`` 在同一把锁内裁决先后；
- 撤销：撤销该 Session 的全部条目（含更早 Run 登记的）并停下作业，之后到达的 ``complete`` 不投递。上游
  收回经端口调用 ``recall_session``（要等作业带着已收集输出收尾，用来结算卡片）；Session 删除提交后
  ``SessionService`` 调用 ``drop_session``（占位行已随删除消失，不等）。``parent`` 信号在时 ``register``
  拒收，收回之后这次驱动剩下的工具不会再留下条目；撤回回合经 ``withdraw_calls``；
- 关闭：后端关闭时 lifespan 在停 actor、关终端之前调用 ``close``：撤销全部条目并等在途投递落定，
  此后 ``complete`` 一律不投递。关闭期间仍在跑的后台命令被杀后会以结论回调，若不先关闭，
  这些线程会在服务依赖关闭期间写 ``session_messages``，重启后挂起的 Run 先收到过期结论再收到
  ``backend_restarted``。正常完成与单停回执共用在途投递收尾，确保 ``close`` 返回后不再写库。

看板：登记表只回答「哪些后台工作还在跑」（``live_background``）。已结束的工作不在这里：它们的
记录持久化在各自后台占位行的 metadata 上（``BackgroundWork``），看板由 snapshot 投影从对话里读出，
所以跨重启保留、随对话 fork 与撤回。前台条目不进看板：结论作为工具结果返回，它只是一次普通的工具
调用；前台条目只经 ``foreground_calls`` 告诉工具卡片「可以转到后台」，转到后台后才算后台工作。
任何变化都经单线程通知执行器在锁外回调 ``set_listener`` 注入的监听方（lifespan 注入 snapshot 投影，
core 不依赖 transport）。不在调用方线程同步回调：变化可能发生在 HTTP 命令或作业线程里，投影要读
snapshot 工作副本，串到一条线程上既不阻塞调用方，也保证同一 Session 的通知按发生顺序到达。

投递要取 Session 当前 Run、结算占位与写外部队列，这几处依赖都在函数内导入：service 与 transport 在模块
顶层导入本表，顶层反向导入会成环。
"""

from __future__ import annotations

import json
import threading
from collections import Counter
from collections.abc import Callable, Collection
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Literal, cast

from app.config.logging.logger import log
from app.core.tool.schemas import TOOL_EXECUTE_TERMINAL
from app.core.workflow.cancel.run_cancellation_registry import cancellation_registry
from app.core.workflow.cancel.stop_cause import StopCause
from app.core.workflow.cancel.tool_call_cancellation_registry import tool_call_cancellation_registry
from app.core.workflow.message_queue.session_message import BackgroundResultBody, SessionMessage
from app.models.message_context.message_metadata.tool_message_metadata import BackgroundWork
from app.storage.lock_retry import retry_when_locked
from app.tools.tool_handler.terminal.command_job import CommandConclusion, CommandJob

BackgroundMode = Literal["foreground", "background"]
ForegroundOutcome = Literal["settled", "detached", "gone"]
ForegroundCancel = Literal["stopping", "detached", "gone"]
DetachOutcome = Literal["detached", "not_found", "not_foreground"]


@dataclass
class _Entry:
    session_id: int
    work: BackgroundWork
    job: CommandJob
    mode: BackgroundMode
    stop_requested: bool
    # 前台条目的等待线程持有的转后台信号；后台条目为 None。
    detached: threading.Event | None


class CommandResultRegistry:
    """按 ``tool_call_id`` 登记未完成的命令结果；线程安全，任意线程可调用。"""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._settled = threading.Condition(self._lock)
        # 调用 id 只在 Session 内唯一（见 ``RuntimeMessageContextManager``），两个 Session 可以同号。
        self._entries: dict[tuple[int, str], _Entry] = {}
        self._closed = False
        # 各 Session 已出队、还在锁外写消息的投递数：关闭等全部写完，撤回一轮等这个 Session 的写完。
        self._delivering: Counter[int] = Counter()
        self._listener: Callable[[int], None] | None = None
        self._notifier = ThreadPoolExecutor(max_workers=1, thread_name_prefix="background-notify")
        # 结论回投要写库（可能退避重试），不能落在交出结论的线程上：作业线程之外，结论已到时订阅方
        # （登记、转后台的 HTTP 请求）会当场收到回调，写库失败就成了它们的异常。
        self._deliverer = ThreadPoolExecutor(max_workers=1, thread_name_prefix="background-deliver")

    def open(self) -> None:
        """lifespan 启动时开放投递；同一进程内 lifespan 可能多次运行（测试），关闭状态不能残留。"""

        with self._lock:
            self._closed = False

    def set_listener(self, listener: Callable[[int], None] | None) -> None:
        """注入变化监听方（按 session_id 回调，在通知线程、锁外执行）；``None`` 解除。"""

        with self._lock:
            self._listener = listener

    def register(
        self,
        tool_call_id: str,
        *,
        session_id: int,
        run_id: int | None,
        label: str,
        job: CommandJob,
        detached: threading.Event | None = None,
    ) -> BackgroundWork | None:
        """登记作业的结果去向，返回持久化用的工作记录；被拒收时返回 ``None``，作业已被停下。

        ``detached`` 为 ``None`` 是一开始就在后台的命令：登记表订阅作业结论并回投。前台等待传入它持有的
        转后台信号，转后台与结算在同一把锁内裁决（见 :meth:`detach`）。
        重复调用 ID 是装配缺陷，抛 ValueError。关闭后、或 Session 正被收回（``parent`` 信号在）时的登记
        不入表：收回已撤销了表里的条目，被打断的驱动里还没登记完的工具不能再留下工作。被拒的调用不能
        写后台占位（没有人会结算它），调用方据 ``None`` 按取消返回。
        """
        mode: BackgroundMode = "background" if detached is None else "foreground"
        work = BackgroundWork(label=label, started_at=_now(), run_id=run_id)
        data = {
            "session_id": session_id,
            "run_id": run_id,
            "tool_call_id": tool_call_id,
            "mode": mode,
        }
        with self._lock:
            if (session_id, tool_call_id) in self._entries:
                raise ValueError(f"background result already registered: {tool_call_id}")
            rejected: StopCause | None = (
                StopCause.SHUTDOWN
                if self._closed
                else StopCause.DERIVER_RECALLED
                if cancellation_registry.reason(session_id) == "parent"
                else None
            )
            if rejected is None:
                self._entries[session_id, tool_call_id] = _Entry(
                    session_id=session_id,
                    work=work,
                    job=job,
                    mode=mode,
                    stop_requested=False,
                    detached=detached,
                )
                pending = sum(entry.session_id == session_id for entry in self._entries.values())
        if rejected is not None:
            log.info(
                "background_result_rejected",
                extra={
                    "msg": "后端正在关闭或 Session 正被收回，后台结果不登记",
                    "data": {**data, "reason": rejected},
                },
            )
            job.cancel(rejected)
            return None
        log.info(
            "background_result_registered",
            extra={
                "msg": "登记后台结果",
                "data": {**data, "label": work.label, "pending": pending},
            },
        )
        if mode == "background":
            self._deliver_on_done(session_id, tool_call_id, job)
        self._notify(session_id)
        # 命令在 handler 通过准入后、交接作业前就可能被点名停止。登记后接过该信号，
        # 工具线程返回时会清理它；此后单停直接按活条目处理。
        early = tool_call_cancellation_registry.cause(session_id, tool_call_id)
        if early is not None:
            self.request_cancel(session_id, tool_call_id, early)
        return work

    def request_cancel(self, session_id: int, tool_call_id: str, cause: StopCause) -> bool:
        """单停：停下作业，条目留到作业带着取消结论收尾；用户点卡片停止、立即发送与 Agent 的
        ``terminal_stop`` 共用，``cause`` 说明是谁停的（记到取消结论上，见 ``CommandJob.cancel``）。

        没有登记条目时，只有本 Session 当前执行中的那次调用能停：打工具信号，由工具轮询（终端命令
        登记作业时接过它）；没开始、已结束或不存在的调用返回 False，不受理一个无人消费的信号。
        """
        with self._lock:
            entry = self._entries.get((session_id, tool_call_id))
            if entry is None:
                return tool_call_cancellation_registry.running_call(
                    session_id
                ) == tool_call_id and tool_call_cancellation_registry.mark_cancelled(
                    session_id, tool_call_id, cause
                )
            if entry.stop_requested:
                return False
            entry.stop_requested = True
        entry.job.cancel(cause)
        log.info(
            "background_result_stop_requested",
            extra={
                "msg": "已请求停止，等待作业交付结论",
                "data": {"session_id": session_id, "tool_call_id": tool_call_id, "cause": cause},
            },
        )
        return True

    def complete(self, session_id: int, tool_call_id: str, conclusion: CommandConclusion) -> bool:
        """结束一条登记并把结论投递给它的 Session；已撤销、已完成或已关闭时不投递，返回 False。不抛异常。

        出队与「在途计数」在同一把锁内：``close`` 要么先于出队（不投递），要么等这次投递落定。不看取消
        信号：用户停止不结束后台工作，结论入队后由 loop 在执行落定后照常推进；删除中入队的结论随删除级联
        清掉，删除没提交时留给新 actor 照常处理。收回在打信号后立即撤销，结论恰落在两步之间时仍会入队并
        开出新 Run：窗口只有一次撤销调用，接受。
        出队之后结论只剩这一份，没有别人会重投，``wait_messages`` 上的 Agent 还在等它：写不进队列时改投
        「结论丢失」（:meth:`CommandConclusion.undeliverable`），让卡片照常结算、等待方照常被唤醒；这条也写
        不进去才只记录，交给重启收尾（``RecoverService``）。
        会同步写 SQLite，调用方不得在 PTY 读线程等热路径上调用。
        """

        with self._lock:
            entry = self._entries.get((session_id, tool_call_id))
            if entry is None or self._closed:
                return False
            del self._entries[session_id, tool_call_id]
            self._delivering[session_id] += 1
        data = {"session_id": session_id, "tool_call_id": tool_call_id}
        try:
            self._enqueue_result(session_id, tool_call_id, conclusion)
        except KeyError:
            # 「Session 已删除」只在这里收敛：取当前 Run 与入队都按 KeyError 报告 Session 不存在。
            log.info(
                "background_result_dropped_session_missing",
                extra={"msg": "Session 已删除，丢弃后台结论", "data": data},
            )
            return False
        except Exception:
            log.exception(
                "background_result_enqueue_failed",
                extra={"msg": "后台结论写不进消息队列，改投「结论丢失」", "data": data},
            )
            try:
                self._enqueue_result(session_id, tool_call_id, CommandConclusion.undeliverable())
            except Exception:
                log.exception(
                    "background_result_lost",
                    extra={"msg": "「结论丢失」也写不进去；卡片与等待方要等重启收尾", "data": data},
                )
                return False
        finally:
            self._finish_delivery(session_id)
            self._notify(session_id)
        return True

    def _finish_delivery(self, session_id: int) -> None:
        with self._lock:
            self._delivering[session_id] -= 1
            if not self._delivering[session_id]:
                del self._delivering[session_id]
            self._settled.notify_all()

    def settle_foreground(self, session_id: int, tool_call_id: str) -> ForegroundOutcome:
        """前台等待正常结束：仍是前台则出队（结论作为工具结果返回，不投递），返回 ``settled``。

        与 :meth:`detach` 在同一把锁内裁决：``detached`` 表示转后台先到，结论已由登记表接过的订阅回投，
        调用方返回「已转后台」占位；``gone`` 表示条目已被撤销或关闭，调用方按自己的取消结果返回。
        """

        with self._lock:
            entry = self._entries.get((session_id, tool_call_id))
            if entry is None:
                return "gone"
            if entry.mode == "background":
                return "detached"
            del self._entries[session_id, tool_call_id]
        self._notify(session_id)
        return "settled"

    def detach(self, session_id: int, tool_call_id: str) -> DetachOutcome:
        """把前台条目改为后台、置位等待线程持有的信号，并接过结论订阅（结论已到时立即回投）。

        已经要求停止的前台等待（单停或 Run 取消先到）不再转后台：命令正被停下，转过去只会留下一张
        马上取消的后台卡片。
        """

        with self._lock:
            entry = self._entries.get((session_id, tool_call_id))
            if entry is None:
                return "not_found"
            if entry.mode != "foreground" or entry.stop_requested:
                return "not_foreground"
            entry.mode = "background"
            cast(threading.Event, entry.detached).set()
        log.info(
            "background_result_detached",
            extra={
                "msg": "前台等待转到后台",
                "data": {"session_id": session_id, "tool_call_id": tool_call_id},
            },
        )
        self._deliver_on_done(session_id, tool_call_id, entry.job)
        self._notify(session_id)
        return "detached"

    def cancel_foreground(self, session_id: int, tool_call_id: str, cause: StopCause) -> ForegroundCancel:
        """Run 取消时停下前台等待；与 :meth:`detach` 在同一把锁内裁决，已转后台的命令不受 Run 取消影响。

        ``stopping``：仍是前台，作业已停下（或此前已被单停），调用方等它带着取消结论收尾；``detached``：
        转后台先到，调用方返回「已转后台」占位；``gone``：条目已被撤销，作业已由撤销方停下，调用方同样
        等取消结论。
        """

        with self._lock:
            entry = self._entries.get((session_id, tool_call_id))
            if entry is None:
                return "gone"
            if entry.mode == "background":
                return "detached"
            first = not entry.stop_requested
            entry.stop_requested = True
        if first:
            entry.job.cancel(cause)
        return "stopping"

    def withdraw_calls(self, session_id: int, tool_call_ids: Collection[str]) -> None:
        """撤回回合：放弃这些调用的作业与结论，并等这个 Session 的在途投递写完再返回。

        结论先在锁内出队、再到锁外写消息队列（见 :meth:`complete`）：只撤销登记的话，落在两步之间的
        结论已出队、撤销扑空，随后照常入队，以一条找不到调用的孤儿结论进入新 Run。等在途投递写完，
        调用方随后删除队列里属于这些调用的行就一定能看到它们。会阻塞，须在事件循环与写事务之外调用
        （在途投递要写库）。
        """

        wanted = set(tool_call_ids)
        with self._lock:
            dropped = [
                (call_id, self._entries.pop((session_id, call_id)))
                for call_id in list(wanted)
                if (session_id, call_id) in self._entries
            ]
            while self._delivering[session_id]:
                self._settled.wait()
        self._cancel_all(dropped, StopCause.TURN_WITHDRAWN)
        if dropped:
            self._notify(session_id)

    def pending(self, session_id: int) -> list[str]:
        """返回 Session 仍在后台执行的工作标签（含更早 Run 登记的），供 ``wait_messages`` 判定与提示。"""

        with self._lock:
            return [
                entry.work.label
                for entry in self._entries.values()
                if entry.session_id == session_id and entry.mode == "background"
            ]

    def has_work(self, session_id: int) -> bool:
        """Session 还有没交付完的工作：有登记条目，或有已出队、正在写入消息队列的结论。

        供 Session 静止判定：只看条目不够，结论出队到入队之间条目已不在、消息还没进队列，这时报静止会让
        等待方读走上一次 Run 的结论。变化经 ``set_listener`` 的监听方通知（见模块说明）。
        """

        with self._lock:
            return bool(self._delivering[session_id]) or any(
                owner == session_id for owner, _ in self._entries
            )

    def live_background(self, session_id: int) -> dict[str, BackgroundWork]:
        """Session 下还在跑的后台工作：``tool_call_id`` → 工作记录，按登记先后；前台条目不在其中。

        看板据此判断哪些工作仍在运行（已结束的记录在占位行上，见模块说明）。带完整记录而不只是
        调用 id：占位行要等同一批调用全部结束才写入，这段时间看板只能从这里拿到名字与开始时间。
        """

        with self._lock:
            return {
                tool_call_id: entry.work
                for (owner, tool_call_id), entry in self._entries.items()
                if owner == session_id and entry.mode == "background"
            }

    def foreground_calls(self, session_id: int) -> list[str]:
        """Session 下正在前台等待、可以转到后台的调用（按登记先后），供工具卡片的「转到后台」。"""

        with self._lock:
            return [
                tool_call_id
                for (owner, tool_call_id), entry in self._entries.items()
                if owner == session_id and entry.mode == "foreground"
            ]

    def drop_session(self, session_id: int) -> None:
        """Session 删除提交后撤销它的全部条目并停下作业；不等作业收尾（占位行已随删除消失，没有要结算的）。

        停作业的异常记录后继续，不阻断删除收尾。
        """
        self._take_session(session_id, StopCause.SESSION_DELETED)

    def recall_session(self, session_id: int) -> dict[str, dict[str, object] | None]:
        """上游收回：撤销 Session 的全部条目并停下作业，返回被撤销的后台调用及其卡片终态展示。

        在锁外等后台作业带着已收集输出的取消结论收尾，供调用方结算原占位；不向 Agent 投递消息。等待
        有上限：执行后端对任何停止请求只限时等收尾（见 ``LocalExecutionBackend``）。会阻塞，须在事件
        循环外调用。
        """
        return {
            call_id: cast(CommandConclusion, entry.job.wait(None)).display_data
            for call_id, entry in self._take_session(session_id, StopCause.DERIVER_RECALLED)
            if entry.mode == "background"
        }

    def close(self) -> None:
        """后端关闭：此后不再投递任何结论，撤销全部条目并等在途投递写完。

        先于 actor 与终端关闭调用（见模块说明）；会阻塞到在途投递落定，须在事件循环外调用。
        """

        with self._lock:
            self._closed = True
            dropped = [(call_id, entry) for (_, call_id), entry in self._entries.items()]
            self._entries.clear()
            while self._delivering:
                self._settled.wait()
        self._cancel_all(dropped, StopCause.SHUTDOWN)

    def _take_session(self, session_id: int, cause: StopCause) -> list[tuple[str, _Entry]]:
        """移走 Session 的全部条目并在锁外停下它们的作业。"""
        with self._lock:
            dropped = [
                (tool_call_id, entry)
                for (owner, tool_call_id), entry in self._entries.items()
                if owner == session_id
            ]
            for tool_call_id, _ in dropped:
                del self._entries[session_id, tool_call_id]
        self._cancel_all(dropped, cause)
        if dropped:
            self._notify(session_id)
        return dropped

    def _deliver_on_done(self, session_id: int, tool_call_id: str, job: CommandJob) -> None:
        """订阅后台条目的结论，交给投递线程回投；须在锁外调用。"""

        def deliver(conclusion: CommandConclusion) -> None:
            # 条目留在表里直到投递线程出队，这段时间 ``has_work`` / ``pending`` 照旧为真。
            self._deliverer.submit(self.complete, session_id, tool_call_id, conclusion)

        job.on_done(deliver)

    def _notify(self, session_id: int) -> None:
        """锁外把变化交给通知线程；监听方异常记录后丢弃，看板是诊断旁路、不影响结论投递。"""

        listener = self._listener
        if listener is None:
            return

        def run() -> None:
            try:
                listener(session_id)
            except Exception:
                log.exception(
                    "background_result_listener_failed",
                    extra={"msg": "后台结果变化通知失败", "data": {"session_id": session_id}},
                )

        self._notifier.submit(run)

    @staticmethod
    def _cancel_all(dropped: list[tuple[str, _Entry]], cause: StopCause) -> None:
        """锁外逐条停下作业；停止失败记录后继续，不阻断撤销或关闭收尾。"""

        for tool_call_id, entry in dropped:
            data = {"session_id": entry.session_id, "tool_call_id": tool_call_id}
            try:
                entry.job.cancel(cause)
            except Exception:
                log.exception(
                    "background_result_cancel_failed",
                    extra={"msg": "撤销后台结果时停止作业失败", "data": data},
                )
            log.info(
                "background_result_dropped",
                extra={
                    "msg": "撤销后台结果",
                    "data": {**data, "cause": cause},
                },
            )

    @staticmethod
    def _enqueue_result(
        session_id: int,
        tool_call_id: str,
        conclusion: CommandConclusion,
    ) -> None:
        """把结论作为 ``background_result`` 写进 Session 的外部队列（单停的回执要不要开 Run 由消息体的唤醒范围
        决定，见 ``BackgroundResultBody``），再按「没有活动 Run 就按结论结算卡片」收尾
        （规则与另两个调用时刻见 ``placeholder_settlement.settle_queued_results``）。

        先入队再结算：结算失败时结论仍在队列里，卡片随之后的并入或 Run 落定结算，只记录、不抛。入队遇到主库
        被占用时退避重试（入队是一笔事务，重试不会重复写）；重试用完或其他错误照常抛给 :meth:`complete`。
        会同步写 SQLite。Session 已删除时入队抛 ``KeyError``（由 :meth:`complete` 收敛）。卡片终态展示随消息
        持久化：结论可能早于占位行写入就到（这时改不到行，并入时再写），进程内暂存又扛不住重启，所以只能跟着
        消息走。
        """
        from app.core.tool.placeholder_settlement import settle_queued_results
        from app.session_runtime.session_runtime_space_registry import session_runtime_spaces

        data = {"session_id": session_id, "tool_call_id": tool_call_id}
        body = BackgroundResultBody(
            tool_call_id=tool_call_id,
            tool_name=TOOL_EXECUTE_TERMINAL,
            tool_result=json.dumps(conclusion.result, ensure_ascii=False),
            placeholder_display_data=conclusion.display_data,
            placeholder_status="cancelled" if conclusion.cancel_hint else "completed",
            placeholder_error=conclusion.cancel_hint,
            ended_at=_now(),
        )
        message = SessionMessage.of(body)
        retry_when_locked(
            lambda: session_runtime_spaces.enqueue(session_id, message),
            what="background_result",
            data=data,
        )
        log.info("background_result_delivered", extra={"msg": "投递后台结论", "data": data})
        try:
            settle_queued_results(session_id)
        except Exception:
            log.exception(
                "background_result_settle_failed",
                extra={"msg": "按结论结算卡片失败；卡片随之后的并入或 Run 落定结算", "data": data},
            )


def _now() -> str:
    return datetime.now(UTC).isoformat()


command_results = CommandResultRegistry()
