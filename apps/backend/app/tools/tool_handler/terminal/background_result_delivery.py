"""把转到后台的命令结论写进 Session 的外部队列，并在没有活动 Run 时按结论结算卡片。

只由 ``CommandResultRegistry.complete`` 在条目出队后调用：出队之后结论只剩这一份，没有别人会重投，
``wait_messages`` 上的 Agent 还在等它，所以写不进去时改投「结论丢失」，让卡片照常结算、等待方照常被唤醒；
这条也写不进去才只记录，交给重启收尾（``RecoverService``）。登记表管「投不投、何时投」，这里只管「怎么投」。
"""

from __future__ import annotations

from dataclasses import dataclass

from app.common.config.logging.logger import log
from app.core.tool.placeholder_settlement import settle_queued_results
from app.core.workflow.message_queue.session_message import SessionMessage
from app.session_runtime.session_runtime_space_registry import session_runtime_spaces
from app.storage.lock_retry import retry_when_locked
from app.tools.tool_handler.terminal.command_conclusion import CommandConclusion


@dataclass(frozen=True)
class BackgroundResultDelivery:
    """一次结论回投；会同步写 SQLite，调用方不得在 PTY 读线程等热路径上调用。"""

    session_id: int
    tool_call_id: str

    @property
    def _data(self) -> dict[str, object]:
        return {"session_id": self.session_id, "tool_call_id": self.tool_call_id}

    def deliver(self, conclusion: CommandConclusion) -> bool:
        """投递结论，返回它（或替身）是否进了队列。不抛异常。

        Session 已删除时入队抛 ``KeyError``，只在这里收敛为丢弃（结算失败在入队之后、由 :meth:`_enqueue`
        自己记录，到不了这里）。
        """
        try:
            self._enqueue(conclusion)
        except KeyError:
            log.info(
                "background_result_dropped_session_missing",
                extra={"msg": "Session 已删除，丢弃后台结论", "data": self._data},
            )
            return False
        except Exception:
            log.exception(
                "background_result_enqueue_failed",
                extra={"msg": "后台结论写不进消息队列，改投「结论丢失」", "data": self._data},
            )
            try:
                self._enqueue(
                    CommandConclusion.lost(
                        "the command ended, but its result could not be saved; its output is lost"
                    )
                )
            except Exception:
                log.exception(
                    "background_result_lost",
                    extra={"msg": "「结论丢失」也写不进去；卡片与等待方要等重启收尾", "data": self._data},
                )
                return False
        return True

    def _enqueue(self, conclusion: CommandConclusion) -> None:
        """入队，再按「没有活动 Run 就按结论结算卡片」收尾（规则与另两个调用时刻见
        ``placeholder_settlement.settle_queued_results``）。

        先入队再结算：结算失败时结论仍在队列里，卡片随之后的并入或 Run 落定结算，只记录、不抛。入队遇到主库
        被占用时退避重试（入队是一笔事务，重试不会重复写）；重试用完或其他错误照常抛给 :meth:`deliver`。
        """
        message = SessionMessage.of(conclusion.to_background_result(self.tool_call_id))
        retry_when_locked(
            lambda: session_runtime_spaces.enqueue(self.session_id, message),
            what="background_result",
            data=self._data,
        )
        log.info("background_result_delivered", extra={"msg": "投递后台结论", "data": self._data})
        try:
            settle_queued_results(self.session_id)
        except Exception:
            log.exception(
                "background_result_settle_failed",
                extra={"msg": "按结论结算卡片失败；卡片随之后的并入或 Run 落定结算", "data": self._data},
            )
