"""等人拍板：提问与终端审批共用一条链路，提议卡不等人（三条时间线）。"""

from snippets import S
from svg import arrow, badge, box, dot, g, hbar, svg, text

SLUG = "2-decisions.html"
NAV = "等人拍板"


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
    b.append(_lane_head(250, "终端审批", "execute_terminal", [("Run 挂起", "hold"), ("走消息队列", "")]))
    b.append(_lane_head(456, "提议卡", "start_session\npropose_configuration", [("当场完成", "ok"), ("不等任何人", "")]))

    # ── A 提问 ──
    y = 64
    b.append(hbar(165, 330, y, "run", label="Run 在跑", show=1))
    b.append(hbar(330, 640, y, "susp", label="挂起：没有执行者，等消息", show=1, skip=[7, 8]))
    b.append(hbar(640, 890, y, "run", label="同一个 Run 继续", show=2, skip=[7, 8]))
    b.append(dot(330, y - 11, 6, "user", "ask_user 写下「等待占位」", anchor="start", dy=-8, show=1))
    b.append(box(338, 92, 118, 40, "提问卡", "user", sub="等用户答", size=14, show=1, skip=[7, 8]))
    b.append(arrow([(456, 112), (500, 112)], show=2, cls="msg", skip=[7, 8]))
    b.append(box(500, 92, 120, 40, "外部队列", "q", sub="DecisionBody", size=14, show=2, skip=[7, 8]))
    b.append(arrow([(620, 112), (640, 112), (640, 76)], show=2, skip=[7, 8]))
    b.append(text(648, 112, "调度员：唤醒同一个 Run", "al", "start", size=13))
    b[-1] = g(b[-1], "", show=2, skip=[7, 8])
    b.append(g(text(648, 132, "prepare_input：占位 → 已作答", "al", "start", size=13), "", show=2,
               skip=[7, 8]))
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

    # ── B 终端审批 ──：前半段与提问逐格相同，只差批准之后
    y = 262
    b.append(hbar(165, 330, y, "run", label="Run 在跑", show=3, skip=[9]))
    b.append(hbar(330, 640, y, "susp", label="挂起：没有执行者，等消息", show=3, skip=[7, 8, 9]))
    b.append(hbar(640, 890, y, "run", label="同一个 Run 继续", show=4, skip=[7, 8, 9]))
    b.append(dot(330, y - 11, 6, "user", "execute_terminal 写下「等待占位」，命令没跑", anchor="start", dy=-8, show=3,
                 skip=[9]))
    b.append(box(338, 290, 118, 40, "审批卡", "user", sub="等用户批", size=14, show=3, skip=[7, 8, 9]))
    b.append(arrow([(456, 310), (500, 310)], show=4, cls="msg", skip=[7, 8, 9]))
    b.append(box(500, 290, 120, 40, "外部队列", "q", sub="DecisionBody", size=14, show=4, skip=[7, 8, 9]))
    b.append(arrow([(620, 310), (640, 310), (640, 274)], show=4, skip=[7, 8, 9]))
    b.append(box(652, 290, 236, 40, "系统照原参数执行这一条", "ok", sub="至多一次，不经模型重发", size=14, show=4,
                 skip=[7, 8, 9]))
    b.append(g(text(652, 352, "驳回：和回答一样，直接交给模型", "al", "start", size=12.5), "", show=4, skip=[7, 8, 9]))
    # 7 / 8
    b.append(box(338, 290, 118, 40, "审批卡", "ghost", sub="已作废", size=14, only=[7, 8], hl=[]))
    b.append(hbar(330, 596, y, "susp", label="挂起", only=[7, 8], hl=[]))
    b.append(hbar(596, 890, y, "run", label="同一个 Run 继续", only=7))
    b.append(g(text(606, 310, "审批作废，命令没有执行，", "al", "start", size=13)
               + text(606, 328, "模型按这句新话接着做", "al", "start", size=13), "", only=7))
    b.append(hbar(596, 890, y, "stopx", label="被停止（cancelled）", only=8))
    b.append(g(text(606, 310, "审批作废；刚点的批准若还没", "al", "start", size=13)
               + text(606, 328, "生效，一并撤掉，不会再开 Run", "al", "start", size=13), "", only=8))
    # 9：子 Agent
    b.append(hbar(165, 890, y, "run", label="子 Agent 的 Run 一直在跑——不挂起，也没有卡片", only=9))
    b.append(dot(330, y - 11, 6, "bad", "越权的命令", anchor="start", dy=-8, only=9))
    b.append(box(338, 290, 170, 40, "当场拒绝", "stopx", sub="refuse_without_user", size=14, only=9))
    b.append(arrow([(508, 310), (552, 310)], only=9))
    b.append(box(552, 290, 336, 40, "写进最终汇报，交给上级", "", sub="上级自己跑这条命令时，再由用户批", size=14, only=9))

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
    held = "core/workflow/user_decision/held_call.py"
    prepare = "core/workflow/nodes/prepare_input_node.py"
    return {
        "beat": "④",
        "conclusion": "<u>提问</u>和<u>终端审批</u>是同一条链路：写占位、Run 挂起、决定走消息队列叫醒；只差批准之后——"
                      "回答交给模型，批准的命令由系统直接执行。<u>提议卡</u>当场就结束，谁也不等。"
                      "<small>故事 ④：主会话问用户「要不要顺便改登录接口？」——前两条时间线的颜色一模一样，第三条没有挂起。</small>",
        "svg": _diagram(),
        "steps": [
            {"t": "全貌：三条时间线，看 Run 的颜色", "legend": True,
             "note": "绿＝Run 在跑；橙色斜纹＝Run 挂起（没人在跑，等消息）。前两条一样，第三条不等人。"},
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
            {"t": "终端审批：同一条链路，占位、挂起、作答入口都一样",
             "note": "需要批准的命令同样只写一个「等待占位」就返回，<b>命令没有执行</b>，同批后面的调用也不再跑。"
                     "用户点批准或驳回，走的就是上一步那个入口。重启不丢：占位在库里，挂起的 Run 照样等。",
             "code": [S(terminal, ("        if mode == \"request_approval\" and escalation is not None", 3),
                        hl=["return tool_awaiting_decision("]),
                      S("core/workflow/nodes/tools_node.py", ("        if observation.awaiting_decision:", 2),
                        hl=["skipped = StopCause.AWAITING_DECISION"], caption="同批后面的不执行")]},
            {"t": "唯一的不同：批准之后，系统照原参数执行这一条",
             "note": "提问的回答本身就是结果，交给模型；审批等的是一个<b>还没做的操作</b>，所以批准后绕过模型直接执行原调用——"
                     "让模型重发，它可能改了内容。先确认批准、再执行，所以<b>至多一次</b>：中途退出只标「已中断」，不重跑。",
             "code": [S(held, ("def runs_held_call(message: SessionMessage) -> bool:",
                               "return definition is None or not definition.user_decision"),
                        hl=["return definition is None or not definition.user_decision"], caption="按工具声明分两种"),
                      S(prepare, ("    approved = rc.mailbox.take_first(runs_held_call)", 9),
                        hl=["ToolBatch(calls=[call], approved=True)"], caption="批准后去执行")]},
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
            {"t": "用户不答、直接发新消息：提问和审批都作废，卡片不受影响",
             "note": "就算用户选了「排队」，只要有决定在等，这条消息也立即送达（否则 Run 等决定、消息等 Run，互相等死），"
                     "并入前把等待作废，并告诉模型<b>这句话就是回应</b>。",
             "code": [S(actor, (("            or (phase == \"suspended\" and awaits_user_reply)", -3), "        return \"next_run\""),
                        hl=["or (phase == \"suspended\" and awaits_user_reply)"], caption="新消息的投递时机"),
                      S("core/workflow/user_decision/decision_expiry.py",
                        ("        expired_notice(call_id, \"user_message\")", 2),
                        hl=["expired_notice("], caption="作废并告诉模型")]},
            {"t": "用户点停止：提问和审批都作废，卡片不受影响",
             "note": "Run 被停下或失败时，落定点把还在等的决定作废，并留一条不唤醒的通知，下次开口时模型读到。"
                     "已经点了、还没生效的决定一并撤掉，刚停下的会话不会自己又跑起来。<b>正常完成不作废</b>：卡片还在，之后仍可决定。",
             "code": [S(actor, ("        if run.status == RunStatus.COMPLETED.value:", 2),
                        ("            expired = await asyncio.to_thread(", "await asyncio.to_thread(self._queue.put"),
                        hl=["if run.status == RunStatus.COMPLETED.value:", "expire_decisions_after_run,"]),
                      S("core/workflow/user_decision/decision_expiry.py",
                        ("        withdrawn = service_depends.get_session_message_queue().withdraw_matching(", 5),
                        hl=["withdraw_matching("], caption="撤掉来不及生效的决定")]},
            {"t": "子 Agent 不问用户：越权的命令当场拒绝",
             "note": "子 Agent 对用户只读，它的审批没人该批。所有工具共用一个收口点：占位写下之前换成拒绝，并说清去路——"
                     "能做的先做完，把这条命令和原因<b>写进汇报</b>，由派它的上级来跑。",
             "code": [S(held, ("def refuse_without_user(", 1),
                        ("    if not observation.awaiting_decision or SESSION_KINDS", 3),
                        hl=["return tool_error("], caption="唯一的收口点"),
                      S(held, ("_NO_USER_HERE = (", 5), caption="告诉子 Agent 怎么办")]},
        ],
    }
