"""停止与刹车：停主会话、停子 Agent、上游收回各自波及谁；连续自动 Run 的额度（派生树 + 额度条）。"""

from snippets import S
from svg import arrow, badge, box, g, svg, text

SLUG = "6-stop.html"
NAV = "停止与刹车"

RX, AX, BX, CX = 450, 150, 450, 750   # 主会话、子 Agent、后台命令、子会话的中心 x
TOP, KID, SUB = 30, 150, 272          # 三层的顶边 y


def _tree() -> str:
    b = [box(RX - 90, TOP, 180, 56, "主会话", "actor fixed", sub="Run「修登录 bug」", size=16)]
    for cx, label, cls, dashed in ((AX, "委派", "msg", False), (BX, "转后台", "msg", False),
                                    (CX, "提议开出（started_by）", "", True)):
        b.append(arrow([(RX, TOP + 56), (RX, 118), (cx, 118), (cx, KID)], label,
                       lx=cx + (0 if cx == RX else (-6 if cx < RX else 6)), ly=112 if cx == RX else 112,
                       anchor="middle" if cx == RX else ("end" if cx < RX else "start"), size=12.5,
                       cls=f"{cls} fixed", dashed=dashed))
    b.append(box(AX - 90, KID, 180, 50, "子 Agent「查根因」", "run fixed", sub="主人：主会话", size=14))
    b.append(box(BX - 90, KID, 180, 50, "后台命令「跑测试」", "q fixed", sub="归主会话这个会话", size=14))
    b.append(box(CX - 90, KID, 180, 50, "子会话「改文档」", "user fixed", sub="主人：用户", size=14))
    b.append(arrow([(AX, KID + 50), (AX, SUB)], cls="msg fixed"))
    b.append(box(AX - 90, SUB, 180, 44, "子 Agent 的下游", "run fixed", sub="孙 Agent、它的后台命令", size=13.5))
    return "".join(b)


def _state(k: int, root: tuple[str, str] | None, kids: list[tuple[str, str] | None],
           sub: tuple[str, str] | None) -> str:
    """第 k 步各节点旁的状态标签。"""
    out = []
    if root:
        out.append(badge(RX + 102, TOP + 34, root[0], root[1], size=12.5, only=k))
    for (cx, st) in zip((AX, BX, CX), kids):
        if st:
            out.append(badge(cx + 12 if cx == AX else cx, KID + 76, st[0], st[1], size=12.5,
                             anchor="start" if cx == AX else "middle", only=k))
    if sub:
        out.append(badge(AX + 102, SUB + 28, sub[0], sub[1], size=12.5, only=k))
    return "".join(out)


def _budget() -> str:
    b = [g(text(20, 372, "连续自动续跑的额度（AutoRunBudget）", "zone-t", "start", size=13.5), "fixed")]
    # 第 5 步：连续 8 个自动 Run
    y = 392
    b.append(box(20, y, 76, 34, "用户开", "run", size=13, show=5))
    for i in range(8):
        b.append(box(104 + i * 60, y, 54, 34, f"自动{i + 1}", "done", size=12.5, show=5))
    b.append(arrow([(586, y + 17), (612, y + 17)], show=5, cls="bad"))
    b.append(badge(618, y + 22, "再来汇报 / 结论：扣着，等主人开口", "hold", size=12.5, show=5))
    # 第 2 步：上一个 Run 被停止
    y = 446
    b.append(box(20, y, 76, 34, "用户开", "run", size=13, show=2))
    b.append(box(104, y, 112, 34, "被用户停止", "stopx", size=13, show=2))
    b.append(arrow([(216, y + 17), (242, y + 17)], show=2, cls="bad"))
    b.append(badge(248, y + 22, "上一个被停止 / 失败：额度直接为 0，汇报、结论都扣着", "hold", size=12.5, show=2))
    # 第 6 步：主人开口
    y = 500
    b.append(box(20, y, 150, 34, "主人开口", "run", sub="", size=13, show=6))
    b.append(arrow([(170, y + 17), (196, y + 17)], show=6, cls="ok"))
    b.append(badge(202, y + 22, "额度重置；扣着的消息随新 Run 一并并入", "ok", size=12.5, show=6))
    return "".join(b)


def _diagram() -> str:
    b = [_tree()]
    ok, warn, hold, no = "ok", "warn", "hold", "no"
    # 1 用户停主会话
    b.append(_state(1, ("用户停止：只停当前 Run", warn),
                    [("照常跑完", ok), ("照常跑完", ok), ("照常跑完", ok)], ("照常", ok)))
    # 2 结果回来，扣着
    b.append(arrow([(AX + 40, KID), (AX + 40, 128), (RX - 60, 128), (RX - 60, TOP + 56)], "汇报", lx=AX + 120,
                   ly=144, cls="rep", dashed=True, only=2))
    b.append(arrow([(BX + 20, KID), (BX + 20, TOP + 56)], "结论", lx=BX + 28, ly=TOP + 96, anchor="start",
                   cls="rep", dashed=True, only=2))
    b.append(_state(2, ("回来了，但扣在队列里", hold), [None, None, None], None))
    # 3 用户停子 Agent
    b.append(arrow([(AX - 40, KID), (AX - 40, TOP + 28), (RX - 90, TOP + 28)], "通知：被用户停止（owed）",
                   lx=AX + 6, ly=TOP + 20, anchor="start", cls="bad", only=3))
    b.append(_state(3, ("挂起就醒；空闲不开 Run", hold),
                    [("用户停它：连同下游收回", warn), None, None], ("一起收回", warn)))
    # 4 上游收回
    b.append(_state(4, ("session_stop 停子 Agent：先记截止，再停", warn),
                    [("收回：不汇报、不留通知", warn), ("不受影响", ok), ("收不回", ok)], ("逐层收回", warn)))
    b.append(g('<rect x="560" y="252" width="330" height="76" rx="8" class="corner-box"/>'
               + text(574, 274, "重启（本页只作角标）", "t", "start", size=13, weight="700")
               + text(574, 294, "运行中的 Run 收敛为已取消，挂起的保留，队列保留；", "al", "start", size=12)
               + text(574, 312, "「后端重启」通知只唤醒挂起的 Run，不为空闲会话开。", "al", "start", size=12),
               "fixed"))
    return svg(900, 540, "".join(b) + _budget())


def page() -> dict:
    actor = "core/session_actor.py"
    budget = "core/workflow/auto_run_budget.py"
    return {
        "beat": "⑤",
        "conclusion": "用户停止只停<u>当前 Run</u>，下面照常跑完、结果扣着；<u>上游收回</u>才连根拔。"
                      "刹车：连续 8 个自动 Run 或上一个被停，就等主人开口。"
                      "<small>故事 ⑤：用户点了停止。</small>",
        "svg": _diagram(),
        "steps": [
            {"t": "全貌：一棵派生树，加一条刹车", "legend": True,
             "note": "上半是主会话名下的东西：子 Agent（及其下游）、后台命令、子会话。下半是额度：自动 Run 连续能开几个。"},
            {"t": "用户停主会话：只打断当前 Run",
             "note": "子 Agent、后台命令、子会话都属于各自的会话，不是这个 Run 的一部分，照常跑完。"
                     "只有<b>子 Agent 被停</b>（欠汇报）或<b>上游收回</b>才连带收回下游。",
             "code": [S(actor, ("        - ``user``（打断）：只停当前执行或挂起的 Run。", 4),
                        ("        if self._execution.cancel(reason):", 4),
                        hl=["- ``user``（打断）", "if (await self._stop_policy()).recalls_work(reason):"]),
                      S("core/orchestration/stop_policy.py", ("    def recalls_work(self, reason: CancelReason) -> bool:", 3),
                        hl=["return reason == \"parent\" or self.owes_report"], caption="谁要连带收回")]},
            {"t": "结果陆续回来：扣在队列里，等用户开口",
             "note": "上一个 Run 被停止，额度直接为 0：汇报、后台结论都不能再把它拉起来。"
                     "消息不丢，用户下次开口时随新 Run 一起并入。",
             "code": [S(budget, ("        if latest and latest[0].status in (RunStatus.CANCELLED.value, RunStatus.FAILED.value):", 2),
                        hl=["return cls(exhausted=True)"]),
                      S("core/workflow/dispatch_policy.py",
                        ("        if budget.exhausted and not any(PendingMessages.from_principal(message) for message in fresh):", 3),
                        hl=["return Stay(held=True)"], caption="空闲时的判定")]},
            {"t": "用户停子 Agent：连同它的下游收回，给上级留通知",
             "note": "子 Agent 欠主会话一份汇报，被停了就交不出来，所以给主会话留一条「被用户停止」的通知。"
                     "它的唤醒范围是 owed：主会话挂起就醒，空闲则不开 Run（主会话不欠谁汇报）。",
             "code": [S("core/orchestration/reporting.py", ("        if run.status == RunStatus.CANCELLED.value:", 2),
                        hl=["return cls.for_user_stop(session, run)"]),
                      S("core/orchestration/reporting.py", ("    def _stopped_notice(", 1),
                        (("                notice_kind=\"derived_session_stopped\",", -2), 4),
                        hl=["notice_kind=\"derived_session_stopped\","], caption="通知种类")]},
            {"t": "上游收回：先记截止，再停，整棵子树不再汇报",
             "note": "主会话用 session_stop 停自己派生的子 Agent（用户撤回委派所在的回合时，收回子 Agent 也走这个入口）："
                     "先写<b>收回截止</b>，挡住还没赶上停止的汇报，再以 parent 停止逐层向下。"
                     "子会话不在派生树里，收不回；session_stop 也只能停自己派生的。",
             "code": [S(actor, ("        self._recall.mark_cutoff()", 1),
                        ("        future = asyncio.run_coroutine_threadsafe(self._cancel(\"parent\"), loop)", 1),
                        hl=["self._recall.mark_cutoff()", "self._cancel(\"parent\")"]),
                      S("core/tool/session_management/addressing.py", ("    return session.derived_by(caller_id)", 1),
                        caption="session_stop 只认自己派生的")]},
            {"t": "刹车：连续 8 个自动 Run 之后，等主人开口",
             "note": "汇报、Agent 消息、后台结论续跑开出的都是自动 Run。从最近一个主人开的 Run 往回数，连续 8 个就停手；"
                     "否则两个会话互相回信、上下级来回汇报，可以在没人说话时一直跑下去。",
             "code": [S(budget, ("        streak = 0", 6), hl=["if run.opened_by in PRINCIPAL_OPENERS:",
                                                              "return cls(exhausted=streak >= cls.LIMIT)"]),
                      S(budget, ("    LIMIT: ClassVar[int] = 8", 1), caption="上限")]},
            {"t": "谁是主人：用户，或子 Agent 的派生方",
             "note": "主人开口随时能开 Run，额度随之重置。按开 Run 的那条输入算：主会话、子会话的主人是用户；"
                     "子 Agent 的主人是派生它的会话（任务说明、追加指示）。用户作答、批准、驳回也算主人开口。",
             "code": [S("models/run/run_opener.py", ("PRINCIPAL_OPENERS = frozenset({RunOpener.USER, RunOpener.DERIVER, RunOpener.DECISION})", 1),
                        hl=["PRINCIPAL_OPENERS"]),
                      S("core/workflow/message_queue/pending_messages.py",
                        ("        if body.origin is None:", 4),
                        hl=["return RunOpener.USER",
                            "return RunOpener.DERIVER if body.origin.relation == \"delegated\" else RunOpener.AGENT"],
                        caption="开 Run 的输入记为谁开的")]},
        ],
    }
