"""子 Agent：任务怎么下去、汇报怎么上来、三种结局各自会不会叫醒上级（时序图）。"""

from snippets import S
from svg import arrow, badge, bar, box, diamond, g, lane, svg, text

SLUG = "3-delegate.html"
NAV = "子 Agent"

X1, X2, X3, X4 = 100, 300, 540, 770


def _diagram() -> str:
    b = []
    b.append(lane(X1, 6, 600, "主会话", "Run「修登录 bug」", w=150, cls="fixed"))
    b.append(lane(X2, 6, 600, "主会话的队列", "调度员在这里判定", w=150, cls="fixed"))
    b.append(lane(X3, 6, 372, "子 Agent 的队列", "它自己的调度员", w=150, cls="fixed"))
    b.append(lane(X4, 6, 372, "子 Agent「查根因」", "delegated · 后台、只读", w=170, cls="fixed"))

    # 1 委派
    b.append(bar(X1, 70, 190, "run", show=1))
    b.append(arrow([(X1 + 7, 92), (X3 - 2, 92)], "delegate_task：建子会话，投任务说明", lx=(X1 + X3) / 2, ly=84,
                   cls="msg", show=1))
    b.append(arrow([(X3, 112), (X1 + 9, 112)], "当场返回 {status: started}", lx=(X1 + X3) / 2, ly=128,
                   dashed=True, show=1))
    # 2 子 Agent 开 Run
    b.append(arrow([(X3, 152), (X4 - 8, 152)], "空闲 → 开新 Run", lx=(X3 + X4) / 2, ly=144, show=2))
    b.append(g(text((X3 + X4) / 2, 172, "opened_by = deriver（主人开的）", "al", size=12.5), "", show=2))
    b.append(bar(X4, 152, 318, "run", label="它自己干活", show=2))
    # 3 主会话不必等
    b.append(g(text(X1 + 12, 150, "接着干别的……", "al", "start", size=12.5), "", show=3))
    b.append(bar(X1, 190, 404, "susp", show=3))
    b.append(g(text(X1 + 12, 214, "wait_messages", "al", "start", size=13)
               + text(X1 + 12, 232, "→ 挂起，等结论", "al", "start", size=13), "", show=3))
    # 4 落定 → 汇报
    b.append(g(text(X4 + 12, 312, "Run 落定", "al", "start", size=13), "", show=4))
    b.append(arrow([(X4 - 8, 330), (X2 + 2, 330)], "汇报：一条 Agent 消息（带结局）", lx=(X2 + X4) / 2, ly=322,
                   cls="rep", show=4))
    # 6 投递效果
    b.append(arrow([(X2, 404), (X1 + 9, 404)], "挂起 → 唤醒同一个 Run", lx=(X1 + X2) / 2 + 6, ly=396,
                   cls="rep", show=6))
    b.append(bar(X1, 404, 470, "run", label="读汇报，接着修", show=6))
    b.append(g(text(X1 - 60, 500, "如果主会话这时空闲：", "t", "start", size=13.5), "", show=6))
    for i, (t, cls) in enumerate((("最终 → 开新 Run（自动）", "ok"), ("已暂停 → 开新 Run（自动）", "ok"),
                                  ("中间 → 不开，等下次一起看", "no"))):
        b.append(badge(X1 - 60, 528 + i * 28, t, cls, size=12.5, show=6))
    # 7 不汇报
    for i, t in enumerate(("用户在子 Agent 里亲手开的 Run：不汇报", "被上游收回（停止 / 撤回）：不汇报，也不留通知")):
        b.append(badge(890, 354 + i * 24, t, "no", size=12, anchor="end", show=7))

    # 5 三种结局（判定树）
    b.append(g('<rect x="402" y="386" width="494" height="212" rx="12" class="zone" style="fill:#fff"/>'
               + text(414, 406, "汇报带哪种结局？落定那一刻判定", "zone-t", "start", size=12.5), "", show=5))
    b.append(diamond(520, 456, 196, 70, "它自己还会再跑吗？\n（队列有活 / 下游回来会接着跑）", size=12, show=5))
    b.append(arrow([(618, 456), (686, 456)], "会", lx=650, ly=448, show=5))
    b.append(box(686, 434, 200, 44, "中间 interim", "rep", sub="只唤醒挂起的上级，不开 Run", size=14, show=5))
    b.append(arrow([(520, 491), (520, 516)], "不会", lx=540, ly=508, anchor="start", show=5))
    b.append(diamond(520, 548, 196, 60, "名下还有活在跑？", size=12.5, show=5))
    b.append(arrow([(618, 548), (686, 548)], "有", lx=650, ly=540, show=5))
    b.append(box(686, 526, 200, 44, "已暂停 paused", "rep", sub="空闲的上级也开 Run 来决定", size=14, show=5))
    b.append(arrow([(422, 548), (412, 548), (412, 580), (686, 580)], show=5))
    b.append(g(text(470, 575, "没有", "al", size=12.5), "", show=5))
    b.append(box(686, 572, 200, 22, "最终 final：开 Run 收结论", "rep", size=12.5, rx=5, show=5))
    return svg(900, 600, "".join(b))


def page() -> dict:
    dt = "core/tool/multi_agent/delegate_task.py"
    rep = "core/orchestration/reporting.py"
    return {
        "beat": "②",
        "conclusion": "委派当场就完成；子 Agent 每跑完一个 Run 就向上汇报一次。"
                      "汇报分三种：<u>最终、已暂停</u>会把空闲的上级叫起来，<u>中间结果</u>只叫醒正在等它的上级。"
                      "<small>故事 ②：主会话派出子 Agent「查根因」，自己用 wait_messages 等结论。</small>",
        "svg": _diagram(),
        "steps": [
            {"t": "全貌：任务往下走（蓝），汇报往上走（紫）", "legend": True,
             "note": "四条竖线是四个参与者：主会话、它的队列、子 Agent 的队列、子 Agent。从上往下是时间。"},
            {"t": "委派当场就完成：建好子会话、投下任务说明就返回",
             "note": "delegate_task 不等子 Agent 跑：建一个 delegated 会话，把任务说明<b>入队到子 Agent 的队列</b>，"
                     "立即返回 started。之后的进展属于子 Agent 自己。",
             "code": [S(dt, ("            handed_over = SessionRecall(execution_context.session_id).hand_over_assignment(", 2),
                        ("                    origin=InputOrigin(", 2),
                        ("            if not handed_over:", 7),
                        hl=["hand_over_assignment(", "relation=\"delegated\"", "\"status\": \"started\","])]},
            {"t": "任务说明是「主人的话」：子 Agent 空闲，马上开 Run",
             "note": "任务说明是带来源的<b>用户输入</b>（relation=delegated），子 Agent 读成指令。"
                     "它开出的 Run 记为 <b>deriver</b>——派生方是子 Agent 的主人，额度随之重置。",
             "code": [S("core/workflow/message_queue/pending_messages.py",
                        ("    def opener(selected: SessionMessage | None) -> RunOpener:", "return RunOpener.DERIVER if"),
                        hl=["return RunOpener.DERIVER if"])]},
            {"t": "主会话不必等；需要结论才用 wait_messages 挂起",
             "note": "答复之后才到的汇报照样会叫醒它，所以只有「没结论就没法往下做」时才等。"
                     "挂起前先查有没有可等的东西：什么都没有就报错，不会挂起后没人叫醒。",
             "code": [S("core/tool/handler/wait_messages.py",
                        ("        pending = OutstandingWork.of(session_id).labels", 1),
                        ("        if not pending:", 2),
                        (("            content=f\"Paused until a result arrives.", -2), 4),
                        hl=["if not pending:", "waiting=AwaitMessages(),"])]},
            {"t": "子 Agent 每个 Run 落定都汇报一次",
             "note": "汇报发生在调度员的<b>落定点</b>：子 Agent 的 Run 完成或失败时（挂起不算；被用户停止只留通知，见第 7 步）。"
                     "汇报就是投进主会话队列的一条 Agent 消息，跟别的消息走同一套调度。",
             "code": [S(rep, ("        target_id = session.report_to()", 1),
                        ("        ending = cls._ending(session.id)", 5),
                        hl=["target_id = session.report_to()", "ending = cls._ending(session.id)"]),
                      S(rep, ("            delivered = retry_when_locked(self._write", 1),
                        ("            session_runtime_spaces.enqueue(self.deriver_id, self.message, db=db)", 1),
                        hl=["session_runtime_spaces.enqueue(self.deriver_id"], caption="投进上级队列")]},
            {"t": "三种结局：最终、已暂停、中间",
             "note": "<b>中间</b>：它下面还有活（后台命令、孙 Agent），回来后它会自己接着跑、再汇报。"
                     "<b>已暂停</b>：下面还有活，但它不会自己再跑了（额度用完 / 上次失败）。<b>最终</b>：什么都不剩。",
             "code": [S(rep, ("        if OutstandingWork.session_open(session_id):", 3),
                        hl=["return \"interim\"", "return \"paused\" if"]),
                      S("core/orchestration/outstanding_work.py",
                        ("        if cls._advancing(session_id, active=active, pending=True):", 3),
                        hl=["return AutoRunBudget.read(session_id).resumes and cls.exists(session_id)"],
                        caption="「还会自己再跑」的口径")]},
            {"t": "汇报到了：挂起的上级一定醒；空闲的上级只为最终、已暂停开 Run",
             "note": "中间汇报只唤醒正在等的上级，不为空闲的上级开 Run——否则下级每落定一次就把上级拉起来一次，层层放大。"
                     "空闲时开出的 Run 记为 agent（自动），计入额度。",
             "code": [S("core/workflow/message_queue/message_bodies/agent_message.py",
                        ("    def wake_scope(self) -> WakeScope:", 1),
                        ("        report = self.source.report", 2),
                        hl=["return \"active\" if report is not None and report.ending == \"interim\" else self.WAKE"])]},
            {"t": "不汇报的几种情况",
             "note": "用户直接在子 Agent 里开的 Run（那是用户和它之间的事）；被上游收回的 Run（上游就是要它停，连通知也不留）。"
                     "被<b>用户</b>停止则不交结论，只给上级留一条「被停止」通知（第 6 页）。",
             "code": [S(rep, (("            target_id is None", -1), "            return None"),
                        hl=["run.end_reason == Constant.Run.RUN_END_REASON_PARENT_CANCELLED",
                            "run.opened_by is RunOpener.USER"]),
                      S(rep, ("            if self.settled is not None and self._recalled(self.settled, db):", 2),
                        caption="收回截止之内的汇报作废")]},
        ],
    }
