"""子会话（start_session）：两种开法、提议卡的三种去向，以及与子 Agent 的归属对比（分支图 + 两棵小树）。"""

from snippets import S
from svg import arrow, badge, box, diamond, g, svg, text

SLUG = "5-start-session.html"
NAV = "子会话"


def _compare() -> str:
    b = [g('<rect x="4" y="398" width="892" height="178" rx="12" class="zone"/>'
           + text(18, 420, "和子 Agent 比：谁是它的主人？", "zone-t", "start", size=13), "", show=7)]
    for x0, child, link, dashed, tags in (
        (20, "子 Agent", "派生（deriver）", False,
         (("主人：派生它的主会话", "rep"), ("欠派生方一份汇报", "rep"), ("上级被停止 / 撤回 → 一起收回", "no"),
          ("用户停它 → 连同它的下游收回", "no"))),
        (460, "子会话", "只记提议方\n（started_by）", True,
         (("主人：用户", "ok"), ("照样向提议方汇报", "rep"), ("提议方停止 / 撤回 → 收不回", "ok"),
          ("提议回合被撤回 → 只留短通知", "no"))),
    ):
        b.append(box(x0 + 30, 434, 120, 38, "主会话", "actor", size=14, show=7))
        b.append(arrow([(x0 + 90, 472), (x0 + 90, 516)], link, lx=x0 + 98, ly=500, anchor="start", size=12,
                       dashed=dashed, cls="" if dashed else "msg", show=7))
        b.append(box(x0 + 30, 516, 120, 40, child, "run" if not dashed else "user", size=14, show=7))
        for i, (t, cls) in enumerate(tags):
            b.append(badge(x0 + 250, 446 + i * 34, t, cls, size=12.5, show=7))
    return "".join(b)


def _diagram() -> str:
    b = []
    b.append(box(10, 118, 120, 56, "主会话", "actor fixed", sub="调 start_session", size=15))
    b.append(arrow([(130, 146), (160, 146)], show=1))
    b.append(diamond(230, 146, 140, 76, "谁的主意？", size=14, show=1))
    # user_asked：当场开出
    b.append(arrow([(300, 146), (500, 146)], "user_asked：用户叫它开的", lx=400, ly=138, show=1, cls="msg"))
    # own_initiative：提议卡
    b.append(arrow([(230, 184), (230, 262), (300, 262)], "own_initiative：Agent 自己的主意", lx=240, ly=214,
                   anchor="start", show=1))
    b.append(box(300, 236, 150, 52, "提议卡", "user", sub="工具当场完成，Run 不等", size=15, show=1, hl=[1, 4]))
    # 2 开出
    b.append(box(500, 118, 160, 56, "建子会话 + 投任务说明", "q", sub="同一个事务", size=13.5, show=2))
    b.append(arrow([(660, 146), (740, 146)], "任务说明", lx=700, ly=138, size=12.5, cls="msg", show=2))
    b.append(box(740, 110, 150, 72, "子会话", "user", sub="归用户 · 进侧栏\nrelation = started", size=16, show=2))
    # 3 开 Run 算自动
    b.append(g(text(815, 204, "空闲 → 开 Run", "al", size=13)
               + text(815, 222, "opened_by = agent（算自动）", "al", size=12.5), "", show=3))
    # 4 提议卡去向：开始 / 不要
    b.append(arrow([(450, 250), (580, 250), (580, 174)], "开始", lx=515, ly=242, show=4, cls="ok"))
    b.append(arrow([(375, 288), (375, 330)], "不要", lx=383, ly=314, anchor="start", show=4))
    b.append(box(300, 330, 150, 44, "只记结局", "done", sub="之后不能再开", size=14, show=4))
    b.append(badge(570, 300, "三种去向互斥：选了一种，另两种就被拒", "hold", size=12.5, show=4))
    # 5 在这里做
    b.append(arrow([(450, 276), (480, 276), (480, 352), (560, 352)], "在这里做", lx=488, ly=338, anchor="start",
                   show=5))
    b.append(box(560, 328, 230, 48, "主会话收到一条隐藏的用户消息", "actor", sub="照常开 Run（算用户亲手开的）", size=13.5,
                 show=5))
    # 6 汇报回提议方
    b.append(arrow([(815, 110), (815, 40), (70, 40), (70, 118)], "子会话每个 Run 落定 → 汇报给提议方（紫）",
                   lx=440, ly=33, cls="rep", show=6))
    b.append(_compare())
    return svg(900, 580, "".join(b))


def page() -> dict:
    sps = "service/session/session_proposal_service.py"
    return {
        "beat": None,
        "story_aside": "本页在故事之外",
        "conclusion": "子会话归用户：它照样向提议方汇报，但提议方停了、撤回了都<u>收不回它</u>。"
                      "Agent 自己想开，只能<u>递提议卡</u>等用户点。"
                      "<small>故事外：贯穿故事里没有开子会话，这一页单独讲。</small>",
        "svg": _diagram(),
        "steps": [
            {"t": "全貌：两种开法，一张提议卡，三种去向", "legend": True,
             "note": "上半是 start_session 的分支；下半拿子会话和子 Agent 并排比「谁是主人」。"},
            {"t": "谁的主意，决定当场开还是递提议卡",
             "note": "用户明确叫它开（user_asked）就当场开出；Agent 自己觉得该开（own_initiative）只能递一张提议卡，"
                     "由用户决定。两种都当场返回，Run 都不挂起。",
             "code": [S("core/tool/session_management/start_session.py",
                        ("        proposals = get_session_proposal_service()", 9),
                        hl=["if initiation == \"own_initiative\":", "started = proposals.start_requested("])]},
            {"t": "开出：建会话、投任务说明，同一个事务",
             "note": "任务说明是一条带来源的用户输入，relation=<b>started</b>（子 Agent 是 delegated）。"
                     "会话和任务说明一起提交，不会出现「会话建好了、任务没到」。",
             "code": [S(sps, ("        # 任务说明与会话同一事务写入；actor 要读到已提交的会话才能拉起，由调用方在提交后拉起。", 10),
                        hl=["origin=InputOrigin(session_id=proposer.id, name=proposer.title, relation=\"started\"),"])]},
            {"t": "任务说明开出的 Run 不算主人开的",
             "note": "子会话的主人是用户，不是提议方。所以提议方的任务说明开出的 Run 记为 <b>agent</b>，"
                     "计入连续 8 次的额度；子 Agent 的任务说明则记为 deriver，会重置额度。",
             "code": [S("core/workflow/message_queue/pending_messages.py",
                        ("        if body.origin is None:", 4),
                        hl=["return RunOpener.DERIVER if body.origin.relation == \"delegated\" else RunOpener.AGENT"])]},
            {"t": "提议卡：开始、不要、在这里做，三选一",
             "note": "提议卡不让 Run 等，卡片留在对话里等用户点。点「开始」按提议开出子会话（重复点返回同一个）；"
                     "点「不要」只记下结局。已经有了去向，再点别的一律拒绝。",
             "code": [S(sps, ("    def _settle(", 1),
                        ("        if metadata.proposal_outcome is not None or self._started_from(session_id, tool_call_id, db) is not None:", 3),
                        hl=["raise self._unavailable(\"这个提议已经处理过了\")"])]},
            {"t": "在这里做：主会话收到一条隐藏的用户消息",
             "note": "记结局和投消息在同一个事务里。这条消息是用户亲手发的（不在对话里显示），"
                     "所以照常开 Run，记为用户开的。",
             "code": [S("assistant_transport/service/assistant_transport_service.py",
                        (("            proposal, record = service_depends.get_session_proposal_service().claim_for_here(", -1), 4),
                        ("            session_runtime_spaces.enqueue(", 5),
                        hl=["claim_for_here(", "SessionMessage.of(body, delivery=delivery, project_to_transport=False),"])]},
            {"t": "子会话照样汇报给提议方",
             "note": "汇报对象：有派生方就报给派生方（子 Agent），否则报给开出它的那次提议的发起方（子会话）。"
                     "汇报怎么叫醒上级，和子 Agent 完全一样（第 3 页）。用户在子会话里亲手开的 Run 不汇报。",
             "code": [S("models/session/session_record.py", ("    def report_to(self) -> int | None:", 8),
                        hl=["return self.deriver_session_id",
                            "return self.extra.started_by.session_id if self.extra.started_by is not None else None"])]},
            {"t": "但收不回：收回只沿派生关系走",
             "note": "「欠汇报」只看有没有派生方，子会话没有；上游收回只找派生出的会话，子会话不在其中。"
                     "所以提议方被停止、被撤回，子会话照常跑完。",
             "code": [S("core/orchestration/stop_policy.py", ("    def owes_report(self) -> bool:", 7),
                        hl=["return self.session.deriver_session_id is not None",
                            "return reason == \"parent\" or self.owes_report"]),
                      S("core/orchestration/session_recall.py",
                        ("        for session in service_depends.get_session_service().list_derived_sessions(self.session_id):", 1),
                        hl=["list_derived_sessions(self.session_id)"], caption="上游收回只找派生出的")]},
        ],
    }
