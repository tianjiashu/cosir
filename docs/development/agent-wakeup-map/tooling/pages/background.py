"""后台命令：转后台、Run 可以先结束、结论回投；需要结果时 wait_messages 挂起等（四条横向泳道）。"""

from snippets import S
from svg import arrow, badge, box, dot, g, hbar, svg, text

SLUG = "4-background.html"
NAV = "后台命令"

YA, YB, YC, YD = 64, 176, 276, 366
ALT = [5, 6]
RECEIPT = 7


def _lanes() -> str:
    out = []
    for y, title, sub in ((YA, "主会话", "Run「修登录 bug」"), (YB, "主会话的队列", "调度员在这里判定"),
                          (YC, "后台登记表", "command_results"), (YD, "测试命令", "Terminal Worker 里跑")):
        out.append(f'<line x1="150" y1="{y}" x2="892" y2="{y}" class="life"/>')
        out.append(text(10, y - 2, title, "t", "start", size=15, weight="600"))
        out.append(text(10, y + 16, sub, "sub", "start", size=11.5))
    return g("".join(out), "lane fixed")


def _diagram() -> str:
    b = [_lanes()]
    every = [5, 6, RECEIPT]

    # 1 转后台
    b.append(hbar(160, 400, YA, "run", label="Run 在跑：改代码", show=1))
    b.append(dot(188, YA, 6, "msg", "execute_terminal(background=true)", anchor="start", dy=-18, show=1))
    b.append(arrow([(188, YA + 12), (188, YD - 12)], cls="msg", show=1))
    b.append(g(text(196, YD - 18, "启动 pytest", "al", "start", size=12.5), "", show=1))
    b.append(box(202, YC - 18, 170, 36, "登记：结论归这条调用", "", size=13, show=1))
    b.append(hbar(198, 640, YD, "run", label="pytest 在跑", show=1, skip=RECEIPT))
    b.append(g(text(200, YA + 34, "当场返回占位「在后台跑」", "al", "start", size=12.5), "", show=1))

    # 2 不挂起，Run 可以先结束
    b.append(hbar(400, 760, YA, "done", label="Run 已结束——没有在等它", show=2, skip=every))
    b.append(badge(560, YA + 40, "后台占位 ≠ 等待：Run 不挂起", "ok", size=12.5, anchor="middle", show=2, skip=every))

    # 3 跑完 → 结论入队
    b.append(dot(640, YD, 6, "", "跑完", anchor="middle", dy=24, show=3, skip=RECEIPT))
    b.append(arrow([(652, YD - 10), (652, YB + 20)], cls="msg", show=3, skip=RECEIPT))
    b.append(g(text(660, YC + 4, "登记表把结论入队", "al", "start", size=12.5), "", show=3, skip=RECEIPT))
    b.append(box(600, YB - 22, 128, 44, "外部队列", "q", sub="background_result", size=14, show=3, skip=RECEIPT))
    b.append(g(text(588, YB + 4, "没有活动 Run：卡片当场按结论结算", "al", "end", size=12.5), "", show=3, skip=every))

    # 4 空闲 → 开 Run 续跑
    b.append(arrow([(728, YB), (776, YB), (776, YA + 13)], "空闲 → 开新 Run", lx=768, ly=YA + 60, anchor="end",
                   show=4, skip=every))
    b.append(g(text(768, YA + 78, "（续跑，算自动）", "al", "end", size=12.5), "", show=4, skip=every))
    b.append(hbar(776, 892, YA, "run", label="新 Run 读结论", show=4, skip=every))

    # 5–6 另一种：wait_messages 挂起等
    b.append(dot(400, YA, 6, "user", "wait_messages", anchor="start", dy=34, only=ALT))
    b.append(hbar(406, 776, YA, "susp", label="挂起：没有执行者，等结论", only=ALT))
    b.append(g(text(400, YA + 56, "挂起前先看 mailbox：结论已到就不挂起", "al", "start", size=12.5), "", only=5))
    b.append(arrow([(728, YB), (776, YB), (776, YA + 13)], "挂起 → 唤醒同一个 Run", lx=768, ly=YA + 60,
                   anchor="end", only=6))
    b.append(hbar(776, 892, YA, "run", label="同一个 Run", only=6))
    b.append(g(text(768, YA + 78, "并入结论 + 结算卡片", "al", "end", size=12.5), "", only=6))

    # 7 单独停下的回执
    b.append(hbar(400, 892, YA, "done", label="空闲：回执不叫醒它——主会话不欠谁汇报", only=RECEIPT))
    b.append(hbar(198, 520, YD, "run", label="pytest 在跑", only=RECEIPT))
    b.append(dot(526, YD, 7, "bad", "用户 / Agent 单独停下这条命令", anchor="start", dy=26, only=RECEIPT))
    b.append(arrow([(540, YD - 10), (540, YB + 20)], cls="msg", only=RECEIPT))
    b.append(box(476, YB - 22, 160, 44, "外部队列", "q", sub="回执：cancelled", size=14, only=RECEIPT))
    b.append(g(text(650, YB - 8, "唤醒范围 owed：", "al", "start", size=13, weight="600")
               + text(650, YB + 12, "只叫醒挂起的 Run，", "al", "start", size=12.5)
               + text(650, YB + 30, "或欠汇报的子 Agent", "al", "start", size=12.5), "", only=RECEIPT))
    for i, (t, cls) in enumerate((("挂起中的 Run → 唤醒", "ok"), ("空闲的主会话 / 子会话 → 不动", "no"),
                                  ("空闲的子 Agent（欠汇报）→ 开 Run 去交差", "ok"))):
        b.append(badge((160, 318, 520)[i], 440, t, cls, size=12.5, only=RECEIPT))
    return svg(900, 460, "".join(b))


def page() -> dict:
    et = "tools/tool_handler/terminal/execute_terminal.py"
    pi = "core/workflow/nodes/prepare_input_node.py"
    return {
        "beat": "③",
        "conclusion": "后台命令不让 Run 等：Run 可以先结束；命令跑完，结论作为一条消息回到队列，"
                      "空闲就<u>开新 Run 续跑</u>，挂起就<u>唤醒同一个 Run</u>。"
                      "<small>故事 ③：主会话把测试转到后台跑，接着改代码。</small>",
        "svg": _diagram(),
        "steps": [
            {"t": "全貌：命令归会话，不归 Run", "legend": True,
             "note": "四条横线从上到下：主会话、它的队列、后台登记表、测试命令。从左往右是时间。"
                     "命令跑多久都行，它的结论总能找回这条调用。"},
            {"t": "转后台：登记、开跑、当场返回占位",
             "note": "background=true 时，工具把命令交给 Terminal Worker，在<b>登记表</b>里记下「这条调用的结论归谁」，"
                     "然后立刻返回一个占位结果。占位带着 terminal_id，Agent 之后能读输出、能停它。",
             "code": [S(et, ("        detached = None if background else threading.Event()", 10),
                        ("        if detached is None:", 4),
                        ("            waiting=RunInBackground(work),", 1),
                        hl=["registered = command_results.register(", "if detached is None:",
                            "waiting=RunInBackground(work),"])]},
            {"t": "占位不是等待：Run 照常往下走，可以先结束",
             "note": "只有「等用户决定」和「显式等消息」会让 Run 挂起；后台占位只是告诉模型「结论稍后到」。"
                     "所以主会话改完代码就可以正常结束这个 Run，不用守着测试。",
             "code": [S("core/tool/schemas/tool_observation.py", ("    def suspend(self) -> bool:", 3),
                        hl=["return isinstance(self.waiting, AwaitDecision | AwaitMessages)"])]},
            {"t": "命令跑完：结论作为一条消息入队",
             "note": "登记表把结论包成 <b>background_result</b> 投进主会话的外部队列，跟用户消息、汇报走同一个入口。"
                     "此时没有活动 Run，就顺手把对话里的卡片改成「已完成」，不等下一个 Run。",
             "code": [S("tools/tool_handler/terminal/background_result_delivery.py",
                        ("        message = SessionMessage.of(conclusion.to_background_result(self.tool_call_id))", 6),
                        ("            settle_queued_results(self.session_id)", 1),
                        hl=["session_runtime_spaces.enqueue(self.session_id, message)",
                            "settle_queued_results(self.session_id)"])]},
            {"t": "主会话空闲：开一个新 Run 续跑",
             "note": "后台结论能开 Run（唤醒范围 new_or_active）。它不是输入，没有自己的配置，"
                     "所以沿用上一个 Run 的配置，记为 <b>continuation</b>——算自动 Run，计入连续 8 次的额度（第 6 页）。",
             "code": [S("core/workflow/dispatch_policy.py",
                        ("        if not any(message.wakes(None, owes_report=owes_report) for message in fresh):", 2),
                        ("        selected = pending.next_input(available, principal_only=budget.exhausted)", 1),
                        ("        launch = RunLaunch.from_run(current)", 7),
                        hl=["launch = RunLaunch.from_run(current)",
                            "return StartRun(launch, None, opened_by=PendingMessages.opener(decision))"])]},
            {"t": "另一种：没结论就没法往下做 → wait_messages 挂起",
             "note": "Agent 主动调用 wait_messages 才会挂起。挂起前先看 mailbox 里有没有现成能唤醒它的消息，"
                     "有就直接继续，省掉「挂起再被叫醒」一圈。",
             "code": [S("core/tool/handler/wait_messages.py",
                        (("            content=f\"Paused until a result arrives.", -2), 5),
                        hl=["waiting=AwaitMessages(),"]),
                      S(pi, ("    if state.wait_for_input:", 4),
                        hl=["if not rc.mailbox.has_wakeable(rc.run.id):"], caption="挂起前的最后一眼")]},
            {"t": "结论到达：唤醒同一个 Run，并入结论、结算卡片",
             "note": "挂起的 Run 被唤醒后从 prepare_input 继续：结论写进上下文，同一笔事务里把卡片从「后台运行中」结算成终态。",
             "code": [S(pi, ("        if isinstance(current.body, BackgroundResultBody):", 4),
                        hl=["background_event = settle_background_placeholder("])]},
            {"t": "单独停下一条命令：回执只叫醒等它的人",
             "note": "被单独停下的命令也回投一条结论（cancelled），但唤醒范围降为 <b>owed</b>："
                     "挂起中的 Run 会被叫醒；空闲时只有欠派生方汇报的<b>子 Agent</b>会为它开 Run 去交差，"
                     "主会话和子会话不会被一张回执拉起来。",
             "code": [S("core/workflow/message_queue/message_bodies/background_result.py",
                        ("    def wake_scope(self) -> WakeScope:", 2),
                        hl=["return \"owed\" if self.placeholder_status == \"cancelled\" else \"new_or_active\""]),
                      S("core/workflow/message_queue/session_message.py",
                        ("        scope = self.body.wake_scope()", 6),
                        hl=["return scope in (\"active\", \"owed\")", "return scope == \"owed\" and owes_report"],
                        caption="owed 的口径")]},
        ],
    }
