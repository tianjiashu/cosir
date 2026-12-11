"""等人拍板：提问、终端审批、提议卡三套机制并排对比（三条时间线）。"""

from snippets import S
from svg import arrow, badge, box, dot, g, hbar, svg, text

SLUG = "2-decisions.html"
NAV = "等人拍板"

ISSUE = 9


def _lane_head(y: float, title: str, sub: str, tags: list[tuple[str, str]]) -> str:
    inner = text(80, y, title, "t", size=18, weight="700") + text(80, y + 21, sub, "sub", size=11.5)
    out = g(inner, "fixed")
    extra = (len(sub.split("\n")) - 1) * 15
    for i, (t, cls) in enumerate(tags):
        out += badge(80, y + 52 + extra + i * 26, t, cls, size=12.5, anchor="middle")
    return out


def _diagram() -> str:
    b = []
    for y0, h in ((8, 190), (206, 196), (410, 222)):
        b.append(g(f'<rect x="4" y="{y0}" width="892" height="{h}" rx="12" class="zone"/>', "fixed"))
    b.append(_lane_head(52, "提问", "ask_user", [("Run 挂起", "hold"), ("走消息队列", "")]))
    b.append(_lane_head(250, "终端审批", "execute_terminal", [("Run 不挂起", "ok"), ("不走队列", "")]))
    b.append(_lane_head(456, "提议卡", "start_session\npropose_configuration", [("当场完成", "ok"), ("不等任何人", "")]))

    # ── A 提问 ──
    y = 64
    b.append(hbar(165, 330, y, "run", label="Run 在跑", show=1))
    b.append(hbar(330, 640, y, "susp", label="挂起：没有执行者，等消息", show=1, skip=[7, 8, 9]))
    b.append(hbar(640, 890, y, "run", label="同一个 Run 继续", show=2, skip=[7, 8, 9]))
    b.append(dot(330, y - 11, 6, "user", "ask_user 写下「等待占位」", anchor="start", dy=-8, show=1))
    b.append(box(338, 92, 118, 40, "提问卡", "user", sub="等用户答", size=14, show=1, skip=[7, 8]))
    b.append(arrow([(456, 112), (500, 112)], show=2, cls="msg", skip=[7, 8, 9]))
    b.append(box(500, 92, 120, 40, "外部队列", "q", sub="DecisionBody", size=14, show=2, skip=[7, 8, 9]))
    b.append(arrow([(620, 112), (640, 112), (640, 76)], show=2, skip=[7, 8, 9]))
    b.append(text(648, 112, "调度员：唤醒同一个 Run", "al", "start", size=13))
    b[-1] = g(b[-1], "", show=2, skip=[7, 8, 9])
    b.append(g(text(648, 132, "prepare_input：占位 → 已作答", "al", "start", size=13), "", show=2,
               skip=[7, 8, 9]))
    # 7：不答、直接发新消息
    b.append(box(338, 92, 118, 40, "提问卡", "ghost", sub="已作废", size=14, only=[7, 8], hl=[]))
    b.append(hbar(330, 596, y, "susp", label="挂起", only=[7, 8], hl=[]))
    b.append(dot(560, 168, 6, "user", "用户没答，直接发了新消息", anchor="middle", dy=20, only=7))
    b.append(arrow([(560, 162), (560, 140)], only=7, cls="msg"))
    b.append(box(470, 96, 110, 40, "外部队列", "q", sub="新的用户消息", size=14, only=7))
    b.append(arrow([(580, 116), (596, 116), (596, 76)], only=7))
    b.append(hbar(596, 890, y, "run", label="同一个 Run 继续", only=7))
    b.append(g(text(606, 112, "prepare_input：提问作废，", "al", "start", size=13)
               + text(606, 130, "通知模型「这句话就是回答」", "al", "start", size=13), "", only=7))
    # 8：被停止
    b.append(dot(596, 39, 6, "bad", "用户点了停止", anchor="start", dy=-1, only=8))
    b.append(hbar(596, 890, y, "stopx", label="被停止（cancelled）", only=8))
    b.append(g(text(606, 112, "落定点：提问作废，", "al", "start", size=13)
               + text(606, 130, "留一条不唤醒的通知给下次", "al", "start", size=13), "", only=8))
    # 9：已知问题
    b.append(hbar(330, 410, y, "susp", label="挂起", only=9, hl=[]))
    b.append(hbar(410, 490, y, "run", label="被唤醒", only=9, hl=[]))
    b.append(hbar(490, 890, y, "done", label="Run 正常结束——提问还挂着（正常完成不作废）", only=9, hl=[]))
    b.append(badge(690, 42, "之后连续 8 个 Run 都是自动开的", "hold", size=12.5, anchor="middle", only=9, hl=[]))
    b.append(arrow([(456, 112), (640, 112)], "用户这时才作答", lx=548, ly=104, cls="msg", only=9))
    b.append(box(640, 92, 108, 40, "外部队列", "q", sub="DecisionBody", size=14, only=9))
    b.append(arrow([(748, 112), (770, 112)], only=9, cls="bad"))
    b.append(box(770, 90, 118, 44, "Stay(held)", "stopx", sub="回答扣在队列里", size=14, only=9))
    b.append(badge(740, 168, "⚠ Agent 不动，直到用户再发一条", "warn", size=12.5, anchor="middle", only=9))

    # ── B 终端审批 ──
    y = 246
    b.append(hbar(165, 890, y, "run", label="Run 一直在跑（没有挂起）", show=3, skip=[8]))
    b.append(g(text(300, 280, "execute_terminal 调用", "al", "start", size=12.5), "", show=3))
    b.append(hbar(300, 360, 298, "run", h=16, show=3))
    b.append(hbar(360, 640, 298, "block", h=16, label="", show=3, skip=[7, 8]))
    b.append(g(text(500, 330, "卡在原调用里等（每 0.1 秒看一眼）", "al", "middle", size=12.5), "", show=3,
               skip=[7, 8]))
    b.append(hbar(640, 760, 298, "run", h=16, label="命令开跑", show=4, skip=[7, 8]))
    b.append(box(368, 344, 118, 40, "审批卡", "user", sub="等用户批", size=14, show=3, skip=[7, 8]))
    b.append(arrow([(486, 364), (520, 364)], show=4, cls="ok", skip=[7, 8]))
    b.append(box(520, 344, 120, 40, "进程内登记表", "", sub="批准 → ready.set()", size=13, show=4, skip=[7, 8]))
    b.append(arrow([(640, 364), (652, 364), (652, 307)], show=4, cls="ok", skip=[7, 8]))
    b.append(badge(672, 372, "不进外部队列 · 重启即失效", "no", size=12.5, show=4, skip=[7, 8]))
    # 7 / 8
    b.append(box(368, 344, 118, 40, "审批卡", "ghost", sub="已撤销", size=14, only=[7, 8], hl=[]))
    b.append(hbar(360, 560, 298, "block", h=16, only=[7, 8], hl=[]))
    b.append(hbar(560, 610, 298, "stopx", h=16, only=[7, 8]))
    b.append(dot(560, 364, 6, "user", "用户发了新消息", anchor="start", dy=4, only=7))
    b.append(arrow([(560, 356), (560, 308)], only=7, cls="msg"))
    b.append(g(text(620, 303, "调用以「已取消」返回，", "al", "start", size=13)
               + text(620, 321, "模型接着看新消息", "al", "start", size=13), "", only=7))
    b.append(hbar(165, 560, y, "run", label="Run 在跑", only=8, hl=[]))
    b.append(hbar(560, 890, y, "stopx", label="被停止", only=8))
    b.append(g(text(620, 303, "审批随原调用撤销", "al", "start", size=13), "", only=8))

    # ── C 提议卡 ──
    y = 452
    b.append(hbar(165, 470, y, "run", label="Run 在跑", show=5))
    b.append(hbar(470, 890, y, "done", label="Run 照常结束——不等用户", show=5))
    b.append(dot(300, y - 11, 6, "user", "调用当场返回", anchor="start", dy=-8, show=5))
    b.append(hbar(300, 890, 494, "card", h=24, label="提议卡一直挂着，用户什么时候点都行", show=5))
    outs = [(330, "开始", "开出新会话（见第 5 页）"), (520, "不要", "只记下结局"),
            (710, "在这里做 / 应用配置", "本会话收到一条用户消息")]
    for x, t, s in outs:
        b.append(arrow([(x + 85, 506), (x + 85, 538)], show=6))
        b.append(box(x, 538, 176, 44, t, "user" if x != 520 else "done", sub=s, size=14, show=6))
    b.append(g(text(450, 612, "用户发新消息 / 点停止：卡片都不受影响（调用早已完成）", "al", "middle", size=13.5),
               "", only=[7, 8]))
    return svg(900, 640, "".join(b))


def page() -> dict:
    ask = "core/tool/handler/ask_user.py"
    terminal = "tools/tool_handler/terminal/execute_terminal.py"
    actor = "core/session_actor.py"
    return {
        "beat": "④",
        "conclusion": "三种「等人拍板」长得像，机制完全不同：<u>提问</u>让 Run 挂起、回答走消息队列；"
                      "<u>终端审批</u>卡在工具调用里、Run 一直在跑；<u>提议卡</u>当场就结束，谁也不等。"
                      "<small>故事 ④：主会话问用户「要不要顺便改登录接口？」——看三条时间线里 Run 的颜色就知道区别。</small>",
        "svg": _diagram(),
        "steps": [
            {"t": "全貌：三条时间线，看 Run 的颜色", "legend": True,
             "note": "绿＝Run 在跑；橙色斜纹＝Run 挂起（没人在跑，等消息）；灰色斜纹＝某个工具调用卡住在等。"},
            {"t": "提问：调用只写一个「等待占位」，Run 随即挂起",
             "note": "ask_user 本身什么都不等：它返回一个带「等决定」标记的占位结果，prepare_input 看到标记就把 Run 挂起。"
                     "挂起时<b>没有执行者</b>，不占资源。",
             "code": [S(ask, ("    def execute(", "        )"), hl=["return tool_awaiting_decision("]),
                      S("core/workflow/nodes/prepare_input_node.py", ("    if state.wait_for_input:", 4),
                        hl=["await asyncio.to_thread(_suspend"])]},
            {"t": "回答是一条消息：入队 → 唤醒同一个 Run → 并入时把占位结掉",
             "note": "用户点了答案，后端只做一件事：把 <b>DecisionBody</b> 放进队列。之后和其他消息一样由调度员唤醒挂起的 Run，"
                     "prepare_input 在同一事务里把占位改成「已作答」。",
             "code": [S("service/conversation/tool_decision_service.py",
                        ("            body = DecisionBody(", "session_runtime_spaces.enqueue(session_id, SessionMessage.of(body), db=db)"),
                        hl=["session_runtime_spaces.enqueue("]),
                      S("core/workflow/nodes/prepare_input_node.py",
                        ("        if isinstance(current.body, DecisionBody):", 2), hl=["settle_answered("],
                        caption="并入时结算")]},
            {"t": "终端审批：在工具调用里原地等，Run 不挂起",
             "note": "需要批准的命令，工具线程在 <b>await_decision</b> 里阻塞等待。Run 状态一直是「运行中」，"
                     "这段时间新来的消息照常插话进 mailbox。",
             "code": [S(terminal, ("        if mode == \"request_approval\" and escalation is not None:",
                                   "            ).await_decision()"), hl=[").await_decision()"]),
                      S("core/tool/terminal_approval/pending_terminal_approval.py",
                        ("            while not self.ready.wait(0.1):", 4), hl=["while not self.ready.wait(0.1):"],
                        caption="阻塞等待")]},
            {"t": "批准直接叫醒那根线程：不走队列，重启就没了",
             "note": "用户点「批准」，登记表在内存里 <b>ready.set()</b>，卡住的调用立刻往下跑。它只活在进程内存里："
                     "后端重启、Run 被取消，这次批准就失效，也不会自动重放。",
             "code": [S("core/tool/terminal_approval/terminal_approval_registry.py",
                        ("    def decide(", "        self._changed(request, decision)"),
                        hl=["request.decision = decision", "request.ready.set()"])]},
            {"t": "提议卡：调用当场完成，Run 照常往下走",
             "note": "开新会话（own_initiative）和改配置的提议，工具都<b>直接返回成功</b>，结果里没有「等待」标记，Run 不挂起。"
                     "卡片常驻，用户先追问再决定也行。",
             "code": [S("core/tool/session_management/start_session.py",
                        ("        if initiation == \"own_initiative\":", 1),
                        ("        return tool_success(", "facts=ToolResultFacts(session_proposal=proposal),"),
                        hl=["if initiation == \"own_initiative\":", "return tool_success("]),
                      S("core/tool/session_management/start_session.py",
                        ("            \"The proposal card is shown to the user; nothing runs unless", 2),
                        caption="告诉模型：别等")]},
            {"t": "卡片之后的三个去向：开始 / 不要 / 在这里做",
             "note": "<b>开始</b>：开出子会话（第 5 页）。<b>不要</b>：只记结局，不发消息、不叫醒谁（配置提议另留一条不唤醒的通知）。"
                     "<b>在这里做 / 应用配置</b>：本会话收到一条（界面上不显示的）用户消息，照常开 Run。三者互斥。",
             "code": [S("assistant_transport/service/assistant_transport_service.py",
                        ("            proposal, record = service_depends.get_session_proposal_service().claim_for_here(",
                         "SessionMessage.of(body, delivery=delivery, project_to_transport=False),"),
                        hl=["RunCommand(text=f\"在这里做：「{proposal.title}」\")", "session_runtime_spaces.enqueue("],
                        caption="在这里做")]},
            {"t": "用户不答、直接发新消息：提问作废、审批作废、卡片不受影响",
             "note": "就算用户选了「排队」，只要有提问在等，这条消息也立即送达（否则 Run 等回答、消息等 Run，互相等死），"
                     "并入前把提问作废，并告诉模型<b>这句话就是回答</b>。终端审批被新消息取代，调用以「已取消」返回。",
             "code": [S(actor, (("            not queue", -1), "        return \"next_run\""),
                        hl=["or awaits_terminal_approval", "or (phase == \"suspended\" and awaits_user_reply)"],
                        caption="新消息的投递时机"),
                      S("core/tool/terminal_approval/pending_terminal_approval.py",
                        ("        for request in terminal_approvals.displayed(display_session_id):", 1),
                        (("                own = True", -1), "terminal_approvals.cancel(request, StopCause.USER_MESSAGE)"),
                        hl=["terminal_approvals.cancel(request, StopCause.USER_MESSAGE)"], caption="审批被取代")]},
            {"t": "用户点停止：提问作废，审批撤销，卡片不受影响",
             "note": "Run 被停下或失败时，落定点把还在等的提问作废，并留一条不唤醒的通知，下次开口时模型读到。"
                     "<b>正常完成不作废</b>（下一步的问题就出在这里）。停止同时撤销本会话发起的终端审批。",
             "code": [S(actor, ("        if run.status == RunStatus.COMPLETED.value:", 2),
                        ("            expired = await asyncio.to_thread(", "await asyncio.to_thread(self._queue.put"),
                        hl=["if run.status == RunStatus.COMPLETED.value:", "expire_decisions_after_run,"]),
                      S("assistant_transport/service/assistant_transport_service.py",
                        ("        terminal_approvals.cancel_originated(session_id, StopCause.USER_STOPPED_SESSION)", 1),
                        caption="停止时撤销审批")]},
            {"t": "⚠ 已知问题：用户回答了，Agent 却可能不动",
             "note": "条件：提问还挂着、Run 已<b>正常结束</b>（被别的消息唤醒后说完就结束了），且之前连续 8 个 Run 都是自动开的。"
                     "这时会话空闲、额度用完，只认主人的话——而回答不是「输入」，不算主人的话。",
             "flag": "<b>验证到哪一步：</b>只用真实规则函数验证——唤醒矩阵里这一格由 <code>Action.decide</code> 算出为 "
                     "<code>Stay(held=True)</code>，页面生成时断言它仍成立；<u>没有在完整应用里复现</u>。只标注，未修。"
                     "回答被扣在队列里，直到用户再发一条消息，才随那条消息的新 Run 一起并入。",
             "code": [S("core/workflow/dispatch_policy.py",
                        ("        if budget.exhausted and not any(PendingMessages.from_principal", 3),
                        hl=["if budget.exhausted and not any(", "return Stay(held=True)"]),
                      S("core/workflow/message_queue/pending_messages.py",
                        ("    def from_principal(cls, message: SessionMessage) -> bool:", 3),
                        hl=["return isinstance(message.body, LAUNCH_INPUT_BODIES)"],
                        caption="DecisionBody 不是 LAUNCH_INPUT_BODIES")]},
        ],
    }
