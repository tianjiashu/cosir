"""总览：所有叫醒 Agent 的东西都是一条入队消息，由每个会话的调度员按「此刻在干什么」处理。"""

from snippets import S
from svg import arrow, box, diamond, g, svg, text

SLUG = "index.html"
NAV = "总览"


def _diagram() -> str:
    b = []
    # 区域底色
    b.append(g('<rect x="4" y="8" width="186" height="372" rx="12" class="zone"/>'
               + text(97, 28, "谁会发消息", "zone-t", size=12.5), "fixed"))
    b.append(g('<rect x="386" y="392" width="508" height="160" rx="12" class="zone"/>'
               + text(398, 412, "Run 执行（一个会话同时至多一个）", "zone-t", "start", size=12.5), "fixed"))
    sources = [
        ("用户", "发消息 · 作答 · 批准", "user"),
        ("派生方", "给子 Agent 的任务", ""),
        ("下级", "Run 落定时的汇报", "rep"),
        ("别的会话", "session_send", ""),
        ("后台命令", "跑完的结论", ""),
        ("系统", "通知", "ghost"),
    ]
    for i, (name, sub, cls) in enumerate(sources):
        y = 40 + i * 56
        b.append(box(14, y, 166, 46, name, cls, sub=sub, size=14.5, show=1))
        b.append(arrow([(180, y + 23), (232, 140 + i * 23)], cls="msg", show=1, hl=[1]))
    b.append(box(232, 120, 128, 156, "外部队列", "q", sub="session_messages\n落库 · 不会丢", size=16,
                 show=1, hl=[1, 2]))
    b.append(arrow([(360, 198), (392, 198)], cls="msg", show=2))
    b.append(box(392, 150, 140, 96, "调度员", "actor", sub="SessionActor\n每个会话一个", size=17, show=2))
    b.append(arrow([(532, 198), (551, 198)], show=3))
    b.append(diamond(610, 198, 118, 92, "会话此刻\n在干什么？", size=14, show=3))
    # 三条分支
    b.append(arrow([(610, 152), (610, 70), (700, 70)], "运行中", lx=652, ly=62, show=3, hl=[3, 4]))
    b.append(arrow([(669, 198), (700, 198)], "挂起", lx=684, ly=188, show=3, hl=[3, 5]))
    b.append(arrow([(610, 244), (610, 326), (700, 326)], "空闲", lx=652, ly=318, show=3, hl=[3, 6]))
    b.append(box(700, 40, 180, 60, "投进 mailbox", "run", sub="下一次模型请求前看到", show=4))
    b.append(box(700, 166, 180, 64, "唤醒同一个 Run", "susp", sub="够格才唤醒，否则不动", show=5))
    b.append(box(700, 292, 180, 70, "开新 Run", "run", sub="够格才开；额度用完\n只认主人，其余扣着", show=6))
    # 三个结果都把消息交给这次驱动的 mailbox
    b.append(arrow([(880, 70), (893, 70), (893, 430), (884, 430)], show=4, hl=[4]))
    b.append(g('<path d="M880,198 L893,198 M880,326 L893,326" class="line"/>', "arrow", show=5, hl=[5, 6]))
    b.append(box(704, 412, 180, 38, "mailbox", "q", sub="", size=14, show=4, hl=[4, 7]))
    b.append(arrow([(704, 431), (495, 431), (495, 466)], show=7))
    b.append(box(406, 466, 178, 56, "prepare_input", "actor", sub="确认删行＋写进上下文", size=15, show=7))
    b.append(box(616, 470, 104, 48, "模型", "", show=7))
    b.append(box(764, 470, 104, 48, "工具", "", show=7))
    b.append(arrow([(584, 494), (616, 494)], show=7))
    b.append(arrow([(720, 494), (764, 494)], show=7))
    b.append(arrow([(816, 518), (816, 540), (495, 540), (495, 522)], show=7))
    # 落定与回程
    b.append(arrow([(406, 494), (346, 494)], "结束 / 挂起", lx=376, ly=484, show=8))
    b.append(box(196, 466, 150, 56, "Run 落定", "done", sub="完成 · 失败 · 被停止", show=8))
    b.append(arrow([(196, 494), (150, 494)], "汇报", lx=173, ly=484, cls="rep", show=8))
    b.append(box(14, 466, 136, 56, "上级会话\n的外部队列", "ghost", size=13.5, show=8))
    b.append(arrow([(272, 466), (272, 300), (462, 300), (462, 246)],
                   "队列里还剩消息：再判一次", lx=372, ly=292, show=8))
    return svg(900, 560, "".join(b))


def page() -> dict:
    decide = "core/workflow/dispatch_policy.py"
    actor = "core/session_actor.py"
    return {
        "beat": "①",
        "conclusion": "所有能叫醒 Agent 的东西，都是往同一个队列里放一条消息；"
                      "每个会话有一个调度员，只看「会话此刻在干什么」决定：投递、唤醒、开新 Run，还是不动。"
                      "<small>故事开头：用户在主会话里说「修一下登录 bug」——这句话也只是一条入队消息。</small>",
        "svg": _diagram(),
        "steps": [
            {"t": "全貌", "legend": True,
             "note": "左边六类消息汇进一个队列 → 调度员 → 按会话状态分三路 → Run 执行 → 落定后汇报上级。"
                     "点「开始」一段段看；键盘 ← → 也能翻。"},
            {"t": "入口只有一个：写进这个会话的外部队列",
             "note": "用户发消息、子 Agent 汇报、后台命令的结论、系统通知……发送方都只做一件事：入队。"
                     "<b>发送方不判断要不要叫醒谁</b>，那是调度员的事。队列落库，进程崩了也不丢。",
             "code": [S("session_runtime/session_runtime_space_registry.py",
                        ("    def enqueue(", "return get_session_message_queue().put("),
                        hl=["self.get_or_create(session_id)", "return get_session_message_queue().put("],
                        caption="确保调度员在，再入队")]},
            {"t": "调度员只被「新」消息叫醒",
             "note": "它常驻等队列；水位之后入队的才算新消息。残留的旧消息不会反复触发，随下一次推进一起处理。",
             "code": [S(actor, ("        while True:", "fresh, self._watermark = read.fresh"),
                        ("                await self._advance(fresh)", 1),
                        hl=["read = await self._queue.wait_unhandled", "await self._advance(fresh)"])]},
            {"t": "先看会话此刻在干什么：运行中 / 挂起 / 空闲",
             "note": "三种状态只在这一处算出来。<b>运行中</b>＝有执行者；<b>挂起</b>＝Run 在等消息、没人在跑；"
                     "<b>空闲</b>＝Run 已结束或还没有 Run。",
             "code": [S(actor, ("    def _phase(self, current: RunRecord | None) -> Phase:", 1),
                        ("        if self.driving:", "return \"idle\""),
                        hl=["return \"driving\"", "return \"suspended\"", "return \"idle\""])]},
            {"t": "运行中：消息投进 mailbox，下一步模型就看到",
             "note": "正在跑的 Run 不会被打断，新消息相当于<b>插话</b>：在下一次请求模型之前并进上下文。",
             "code": [S(decide, ("        if phase == \"driving\":", 2), hl=["return Deliver("])]},
            {"t": "挂起：只有「够格」的消息才唤醒同一个 Run",
             "note": "够不够格看消息自己声明的<b>唤醒范围</b>。系统通知大多不够格，留在队列里等下次一起看。"
                     "唤醒的是<b>同一个</b> Run，不是新开。",
             "code": [S(decide, ("        if phase == \"suspended\":", 4), hl=["wakes = any("]),
                      S("core/workflow/message_queue/session_message.py",
                        ("        scope = self.body.wake_scope()", "return scope == \"owed\" and owes_report"),
                        caption="够不够格")]},
            {"t": "空闲：能开 Run 才开；连续自动开太多就只认主人",
             "note": "新消息够格就开新 Run。额外一道<b>刹车</b>：连续 8 个自动开出的 Run，或上一个 Run 被停止 / 失败，"
                     "之后只有主人（用户；子 Agent 的派生方）开口才开，别的消息扣在队列里。详见第 1 页和第 6 页。",
             "code": [S(decide, ("        if not any(message.wakes(None", "return StartRun(launch, selected"),
                        hl=["if not any(message.wakes(None", "if budget.exhausted and not any(",
                            "return Stay(held=True)", "return StartRun(launch, selected"])]},
            {"t": "mailbox → prepare_input：进 Run 的唯一一道门",
             "note": "每次请求模型前，prepare_input 把 mailbox 里的消息<b>在同一个事务里</b>从队列删掉并写进上下文："
                     "不会丢，也不会并两次。挂起、停止也都在这里落定。",
             "code": [S("core/workflow/nodes/prepare_input_node.py",
                        (("        acked = service_depends.get_session_message_queue().ack(db, [cast(int", -1),
                         "return False"),
                        ("        context.add_message(", "message_id=current.id if presented else None,"),
                        hl=["with main_db_factory().begin() as db:", "acked = service_depends.get_session_message_queue().ack(", "context.add_message("],
                        caption="确认删行与写上下文同一事务")]},
            {"t": "Run 落定：先向上级汇报，再处理队列里剩下的",
             "note": "落定（完成 / 失败 / 被停止，挂起不算）时：作废没人答的提问和审批、<b>向上级汇报</b>（汇报是投进上级队列的一条消息，"
                     "又从第 1 步开始）。正常完成或挂起后，队列里还剩的消息再判一次；被停止、失败后不自动接着跑。",
             "code": [S(actor, ("    async def _run_settled(self, run: RunRecord) -> None:", 1),
                        ("        await self._expire_decisions(run)", 1),
                        ("            await asyncio.to_thread(DerivedReport.deliver_settled, run)", 1),
                        hl=["DerivedReport.deliver_settled"], caption="落定点"),
                      S(actor, ("        if reason is None and settled.status in CONTINUE_AFTER_STATUSES:",
                                "await self._advance(pending)"), hl=["await self._advance(pending)"],
                        caption="接续")]},
        ],
    }
