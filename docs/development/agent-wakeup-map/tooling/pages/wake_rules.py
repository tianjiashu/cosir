"""唤醒规则：消息种类 × 会话状态的可探索矩阵；每一格由真实的 ``Action.decide`` 算出（见 ``matrix.py``）。"""

from __future__ import annotations

import json

import matrix
from snippets import S

SLUG = "1-wake-rules.html"
NAV = "唤醒规则"

DECIDE = "core/workflow/dispatch_policy.py"

SCOPE_ZH = {
    "new_or_active": ("能开也能唤醒", "空闲时能开新 Run，挂起时能唤醒"),
    "active": ("只唤醒", "只唤醒挂起的 Run，空闲时不开新 Run"),
    "owed": ("欠汇报才开", "能唤醒挂起的 Run；空闲时只有欠派生方汇报的子 Agent 才开 Run"),
    "none": ("不推进", "不唤醒也不开 Run，随下一次推进一起并入"),
}

# 页面上标红的已知问题：生成时核对它仍然成立（规则改了、问题没了，生成失败，提醒回来更新标注）。
KNOWN_ISSUE = ("decision", "idle_held")
RELATED = ("decision", "idle")


def _explain(row: dict, col: dict, cell: dict) -> list[str]:
    """按 ``decide`` 的分支顺序写出这一格的判断链；最后核对结论与真实结果一致。"""
    scope = row["wake_scope"]
    zh, _ = SCOPE_ZH[scope]
    out: list[str]
    if col["phase"] == "driving":
        out = ["会话<b>运行中</b>：不看种类，立即投进这次驱动的 mailbox。",
               "下一次请求模型之前并进上下文（用户选了「排队」的消息除外，它等下一个 Run）。"]
        kind = "deliver"
    elif col["phase"] == "suspended":
        if scope == "none":
            out = ["会话<b>挂起</b>，等可唤醒的消息。", f"这条消息的唤醒范围是 <code>{scope}</code>（{zh}）→ 叫不醒。",
                   "留在队列里，下一次被别的消息唤醒时一起并入。"]
            kind = "stay"
        else:
            out = ["会话<b>挂起</b>，等可唤醒的消息。", f"唤醒范围 <code>{scope}</code>（{zh}）→ 能推进活动 Run。",
                   "唤醒<b>同一个</b> Run，从 prepare_input 继续。"]
            kind = "wake"
    else:
        owes = col["owes"]
        can_open = scope == "new_or_active" or (scope == "owed" and owes)
        who = "子 Agent（欠派生方汇报）" if owes else "主会话 / 子会话（不欠汇报）"
        out = [f"会话<b>空闲</b>；这是{who}。"]
        if not can_open:
            reason = {"active": "只对活动 Run 起作用", "none": "不推进",
                      "owed": "只有欠汇报的子 Agent 才为它开 Run"}[scope]
            out += [f"唤醒范围 <code>{scope}</code>：{reason} → 不开新 Run。", "留在队列里，随下一次推进一起并入。"]
            kind = "stay"
        else:
            out.append(f"唤醒范围 <code>{scope}</code> → 有资格开新 Run。")
            principal = row["principal"]
            if col["exhausted"]:
                if principal:
                    out.append("自动续跑额度<b>用完</b>了，但这是<b>主人</b>的话 → 照开（额度随之重置）。")
                else:
                    out += ["自动续跑额度<b>用完</b>了，而这条不是主人的输入 → <b>扣在队列里</b>。",
                            "等主人下次开口，随那个新 Run 一起并入。"]
                    kind = "held"
                    _check(cell, kind)
                    return out
            opener = cell.get("opened_by")
            if opener in ("user", "deriver"):
                out.append(f"新 Run 记为 <code>opened_by={opener}</code>：主人开的，额度重置。")
                kind = "start"
            elif opener == "agent":
                out.append("新 Run 记为 <code>opened_by=agent</code>：不是主人开的，计入连续自动 Run 额度。")
                kind = "start_auto"
            else:
                out.append("它不是输入，没有自带配置：沿用当前 Run 的配置续跑，记为 <code>opened_by=continuation</code>，"
                           "计入连续自动 Run 额度。")
                kind = "start_auto"
    _check(cell, kind)
    return out


def _check(cell: dict, kind: str) -> None:
    assert cell["kind"] == kind, f"说明与真实判定不一致：{cell['kind']} != {kind}"


def _scope_snippet(row: dict):
    cls = row["body_class"]
    base = "core/workflow/message_queue/message_bodies/"
    if cls == "UserInputBody":
        return S(base + "user_input.py", ("class UserInputBody(EnqueuedMessageBody):", 1),
                 ("    WAKE: ClassVar[WakeScope] = \"new_or_active\"", 1), hl=["WAKE:"], caption="唤醒范围")
    if cls == "DecisionBody":
        return S(base + "decision.py", ("class DecisionBody(EnqueuedMessageBody):", 1),
                 ("    WAKE: ClassVar[WakeScope] = \"new_or_active\"", 1), hl=["WAKE:"], caption="唤醒范围")
    if cls == "AgentMessageBody":
        return S(base + "agent_message.py", ("    WAKE: ClassVar[WakeScope] = \"new_or_active\"", 1),
                 ("    def wake_scope(self) -> WakeScope:", 1),
                 ("        report = self.source.report", 2), hl=["return \"active\" if report"], caption="唤醒范围")
    if cls == "BackgroundResultBody":
        return S(base + "background_result.py", ("    def wake_scope(self) -> WakeScope:", 2),
                 hl=["return \"owed\" if"], caption="唤醒范围")
    kind = row["notice"]
    return S(base + "notice.py", ("NOTICE_WAKE_SCOPES: dict[NoticeKind, WakeScope] = {", 1),
             (f'    "{kind}": ', 1), hl=[f'"{kind}": '], caption="唤醒范围")


def _level_snippet(kind: str):
    return S("core/workflow/message_queue/message_bodies/notice.py",
             ("NOTICE_LEVELS: dict[NoticeKind, NoticeLevel] = {", 1), (f'    "{kind}": ', 1),
             hl=[f'"{kind}": '], caption="通知级别")


def page() -> dict:
    data = matrix.compute()
    cells = data["cells"]
    issue = cells["|".join(KNOWN_ISSUE)]
    assert issue["kind"] == "held", "已知问题（回答被扣住）不再成立：请更新页面标注"
    assert cells["|".join(RELATED)]["opened_by"] == "continuation", "「回答开出的 Run 记为续跑」不再成立：请更新标注"
    rows, cols = data["rows"], data["cols"]
    for row in rows:
        row["scope_zh"], row["scope_tip"] = SCOPE_ZH[row["wake_scope"]]
        row["enqueued"] = row.get("level", "session") == "session"
        row["scope_code"] = _scope_snippet(row).render()
        if "notice" in row:
            row["level_code"] = _level_snippet(row["notice"]).render()
        for col in cols:
            cell = cells[f"{row['id']}|{col['id']}"]
            cell["why"] = _explain(row, col, cell)
    data["decide_code"] = S(DECIDE, ("        if phase == \"driving\":",
                                     "return StartRun(launch, None, opened_by=RunOpener.CONTINUATION)"),
                            caption="Action.decide · 亮的是这一格实际执行的行").render()
    data["wakes_code"] = S("core/workflow/message_queue/session_message.py",
                           ("        scope = self.body.wake_scope()", "return scope == \"owed\" and owes_report"),
                           caption="SessionMessage.wakes · 实际执行的行").render()
    data["principal_code"] = S("core/workflow/message_queue/pending_messages.py",
                               ("    def from_principal(cls, message: SessionMessage) -> bool:", 3),
                               caption="是不是主人的话").render()
    data["issue"] = list(KNOWN_ISSUE)
    data["related"] = list(RELATED)
    return {
        "kind": "custom",
        "beat": None,
        "story_aside": "这一页适用于故事里的每一步",
        "conclusion": "一条消息能不能叫醒 Agent，只看两样：<u>消息自己声明的唤醒范围</u>，和<u>会话此刻的状态</u>；"
                      "空闲时还要过「自动续跑额度」这一关。"
                      "<small>每一格都是用真实规则函数 <code>Action.decide</code> 算出来的。点任意一格看结果、判断链和执行到的代码行。</small>",
        "body": BODY,
        "script": SCRIPT,
        "css": CSS,
        "data": data,
    }


BODY = """
<div class="mx-stage">
 <div class="mx-left">
  <div class="mx-top">
   <div class="chips">
    <span class="pill deliver">插话</span><span class="cap">运行中：投进 mailbox，下一步看到</span>
    <span class="pill wake">唤醒</span><span class="cap">挂起的同一个 Run 继续</span>
    <span class="pill start">开 Run</span><span class="cap">主人开的</span>
    <span class="pill start_auto">开 Run·自动</span><span class="cap">计入额度</span>
    <span class="pill stay">不动</span><span class="cap">留队列，下次一起并入</span>
    <span class="pill held">扣着</span><span class="cap">额度用完，等主人开口</span>
   </div>
   <div class="picks"><b>故事里的几格：</b></div>
  </div>
  <table class="mx"><thead></thead><tbody></tbody></table>
  <p class="foot">额度用完 = 连续 <span class="lim"></span> 个 Run 都不是主人开的，或上一个 Run 被停止 / 失败（两种成因在生成时都核对过，判定相同）。
  主人 = 用户本人；对子 Agent 还有它的派生方。</p>
 </div>
 <aside class="mx-side"></aside>
</div>
"""

CSS = """
.mx-stage{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(400px,1fr);gap:16px;align-items:start}
.mx-left{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:12px 14px}
.mx-top{display:flex;flex-direction:column;gap:8px;margin-bottom:10px}
.chips{display:flex;flex-wrap:wrap;align-items:center;gap:4px 6px;font-size:12.5px;color:#64748b}
.chips .cap{margin-right:10px}
.picks{display:flex;flex-wrap:wrap;gap:6px;font-size:13px;align-items:center}
.picks button{font:inherit;font-size:12.5px;border:1px solid #fdba74;background:#fff7ed;color:#9a3412;border-radius:999px;padding:3px 10px;cursor:pointer}
.picks button.bad{border-color:#dc2626;background:#fef2f2;color:#991b1b}
table.mx{border-collapse:separate;border-spacing:2px;width:100%;font-size:12.5px}
table.mx th{font-weight:600;color:#334155;padding:3px 4px;text-align:center;font-size:12.5px;line-height:1.3}
table.mx th small{display:block;font-weight:400;color:#64748b;font-size:11.5px}
table.mx th.ph-driving{background:#dcfce7;border-radius:6px}
table.mx th.ph-suspended{background:#fef3c7;border-radius:6px}
table.mx th.ph-idle{background:#f1f5f9;border-radius:6px}
table.mx th.ph-held{background:#ffedd5;border-radius:6px}
table.mx td.rl{padding:1px 6px 1px 2px;white-space:nowrap}
table.mx td.rl .lb{color:#0f172a}
table.mx td.rl .sc{display:inline-block;margin-left:6px;font-size:11px;color:#64748b;border:1px solid #e2e8f0;border-radius:4px;padding:0 4px}
table.mx tr.grp td{font-size:12px;font-weight:700;color:#94a3b8;padding:5px 2px 0}
table.mx tr.grp td button{font:inherit;font-size:12px;border:none;background:none;color:#2563eb;cursor:pointer;padding:0 0 0 8px;font-weight:500}
table.mx td.c{cursor:pointer;text-align:center;padding:0}
table.mx td.c .pill{width:100%;display:block}
table.mx td.c.sel .pill{outline:2.5px solid #0f172a;outline-offset:1px}
table.mx td.c.issue .pill{outline:2.5px solid #dc2626;outline-offset:1px}
table.mx td.c.issue.sel .pill{outline-color:#0f172a}
table.mx tr.runlevel td.rl .lb{color:#94a3b8}
.pill{display:inline-block;border-radius:5px;padding:1px 6px;font-size:12px;font-weight:600;white-space:nowrap}
.pill.deliver{background:#dcfce7;color:#166534}
.pill.wake{background:#fef3c7;color:#92400e}
.pill.start{background:#16a34a;color:#fff}
.pill.start_auto{background:#86efac;color:#14532d}
.pill.stay{background:#f1f5f9;color:#64748b;font-weight:500}
.pill.held{background:#fed7aa;color:#9a3412}
.pill.na{background:transparent;color:#cbd5e1;font-weight:400}
.pill.big{font-size:16px;padding:5px 12px}
.foot{font-size:12.5px;color:#64748b;margin:10px 2px 0}
.mx-side{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px 16px;display:flex;flex-direction:column;gap:10px;position:sticky;top:64px;max-height:calc(100vh - 80px);overflow:auto}
.mx-side h2{font-size:17px;margin:0;line-height:1.4}
.mx-side h2 small{display:block;font-size:12.5px;color:#64748b;font-weight:400}
.mx-side ol{margin:0;padding-left:20px;font-size:14px;color:#334155}
.mx-side ol li{margin:2px 0}
.mx-side code,.conclusion code{font-size:.9em;background:#f1f5f9;border-radius:4px;padding:0 4px}
.res{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:13.5px;color:#334155}
@media (max-width:1180px){.mx-stage{grid-template-columns:1fr}.mx-side{position:static;max-height:none}}
"""

SCRIPT = r"""
(function(){
const D = PAGE, rows = D.rows, cols = D.cols, cells = D.cells;
const $ = (s)=>document.querySelector(s);
document.querySelector('.lim').textContent = D.limit;
const SHORT = {deliver:'插话', wake:'唤醒', start:'开 Run', start_auto:'开 Run·自动', stay:'不动', held:'扣着'};
const isIssue = (r,c)=> r===D.issue[0] && c===D.issue[1];
let showRunLevel = false, sel = null;
// 表头
const ph = (c)=> c.phase==='idle' ? (c.exhausted ? 'held':'idle') : c.phase;
let h1 = '<tr><th></th><th class="ph-driving" rowspan="2">运行中<small>有执行者</small></th><th class="ph-suspended" rowspan="2">挂起<small>Run 在等消息</small></th>'
 + '<th class="ph-idle" colspan="2">空闲<small>额度正常</small></th><th class="ph-held" colspan="2">空闲 · 额度用完<small>只认主人</small></th></tr>';
let h2 = '<tr><th></th>' + cols.filter(c=>c.phase==='idle').map(c=>'<th class="ph-'+ph(c)+'">'+c.sub.replace('（','<small>（').replace('）','）</small>')+'</th>').join('') + '</tr>';
$('table.mx thead').innerHTML = h1 + h2;
function render(){
  let html = '', group = null;
  for (const r of rows){
    const g = r.group==='系统通知' ? (r.enqueued ? '系统通知 · 入队的 7 种' : 'run') : r.group;
    if (g !== group){
      group = g;
      if (g==='run') html += '<tr class="grp"><td colspan="7">系统通知 · Run 内的 9 种（不入外部队列，不经过这张表的判定）<button class="tog">'+(showRunLevel?'收起':'展开')+'</button></td></tr>';
      else html += '<tr class="grp"><td colspan="7">'+g+'</td></tr>';
    }
    if (g==='run' && !showRunLevel) continue;
    html += '<tr class="'+(g==='run'?'runlevel':'')+'"><td class="rl" title="'+r.who+'"><span class="lb">'+r.label+'</span><span class="sc" title="'+r.scope_tip+'">'+r.scope_zh+'</span></td>';
    for (const c of cols){
      const k = r.id+'|'+c.id, cell = cells[k];
      const cls = 'c' + (isIssue(r.id,c.id)?' issue':'') + (sel===k?' sel':'');
      const pill = r.enqueued ? '<span class="pill '+cell.kind+'">'+(isIssue(r.id,c.id)?'⚠ ':'')+SHORT[cell.kind]+'</span>' : '<span class="pill na">—</span>';
      html += '<td class="'+cls+'" data-k="'+k+'">'+pill+'</td>';
    }
    html += '</tr>';
  }
  $('table.mx tbody').innerHTML = html;
  document.querySelectorAll('td.c').forEach(td=>td.onclick=()=>select(td.dataset.k));
  const t = document.querySelector('.tog'); if (t) t.onclick = ()=>{showRunLevel=!showRunLevel; render();};
}
function esc(s){return s.replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));}
function code(sn, lines){
  let h='<div class="code"><div class="hd"><span class="p">'+esc(sn.file)+' : '+sn.range+'</span>'+(sn.caption?'<span class="cap">'+esc(sn.caption)+'</span>':'')+'</div><div class="rows">';
  for (const r of sn.rows){
    if (r.gap){h+='<div class="gap">⋯ 省略 '+r.gap+' 行</div>';continue;}
    let c = 'r';
    if (lines) c += lines.includes(r.n) ? ' hl' : ' dim'; else if (r.hl) c += ' hl';
    h+='<div class="'+c+'"><span class="ln">'+r.n+'</span><span class="src">'+(r.h||' ')+'</span></div>';
  }
  return h+'</div></div>';
}
function select(k){
  sel = k; render();
  const [rid, cid] = k.split('|');
  const r = rows.find(x=>x.id===rid), c = cols.find(x=>x.id===cid), cell = cells[k];
  const colName = c.label + ' · ' + c.sub;
  let h = '<h2>'+r.label+' × '+colName+'<small>谁发的：'+r.who+'</small></h2>';
  if (!r.enqueued){
    h += '<div class="res"><span class="pill big stay">不经调度</span><span>这类通知在 Run 内生成，直接写进当次驱动（<code>mailbox.notify</code>），不进外部队列，也就不会叫醒谁。</span></div>';
    h += code(r.level_code) + code(r.scope_code);
    $('.mx-side').innerHTML = h; history.replaceState(null,'','#'+k); return;
  }
  h += '<div class="res"><span class="pill big '+cell.kind+'">'+(isIssue(rid,cid)?'⚠ ':'')+cell.text+'</span><span>'+cell.detail+'</span></div>';
  if (isIssue(rid,cid)) h += '<div class="flag"><b>已知问题：用户回答了，Agent 却不动。</b> 提问还挂着、Run 已正常结束（正常完成不作废提问），且之前连续 '+D.limit+' 个 Run 都是自动开的。此时回答（<code>DecisionBody</code>）不是「输入」，<code>from_principal</code> 判它不是主人的话，于是 <code>Stay(held=True)</code>：回答扣在队列里，直到用户再发一条消息。<br><b>验证到哪一步：</b>只用真实规则函数验证（本格由 <code>Action.decide</code> 算出，生成时断言仍成立）；<u>没有在完整应用里复现</u>。只标注，未修。</div>';
  if (rid===D.related[0] && cid===D.related[1]) h += '<div class="flag"><b>相关疑点：</b>用户回答开出的 Run 记为 <code>continuation</code>（自动），会计入连续自动额度、也不重置额度——用户亲手点的回答被当成了「自动续跑」。这正是上面那格被扣住的前提之一。只标注，未修。</div>';
  h += '<b style="font-size:14px">判断链</b><ol>' + cell.why.map(x=>'<li>'+x+'</li>').join('') + '</ol>';
  h += code(D.decide_code, cell.trace.decide);
  if (cell.trace.wakes.length) h += code(D.wakes_code, cell.trace.wakes);
  if (cell.trace.from_principal.length) h += code(D.principal_code, cell.trace.from_principal);
  h += code(r.scope_code);
  $('.mx-side').innerHTML = h;
  history.replaceState(null,'','#'+k);
}
const picks = [['final|idle','② 子 Agent 最终汇报 → 空闲的主会话'],['bg_done|suspended','③ 测试跑完 → 挂起等结论的主会话'],['decision|suspended','④ 用户回答提问 → 挂起的主会话'],['bg_done|idle_held','⑤ 停止后测试才跑完'],[D.issue.join('|'),'⚠ 回答被扣住']];
$('.picks').innerHTML += picks.map(([k,l])=>'<button data-k="'+k+'" class="'+(l.startsWith('⚠')?'bad':'')+'">'+l+'</button>').join('');
document.querySelectorAll('.picks button').forEach(b=>b.onclick=()=>select(b.dataset.k));
render();
const hk = decodeURIComponent(location.hash.slice(1));
select(cells[hk] ? hk : 'user|idle');
document.addEventListener('keydown',(ev)=>{
  if(!sel) return; const [rid,cid]=sel.split('|');
  const vis = rows.filter(r=>r.enqueued||showRunLevel).map(r=>r.id);
  let ri = vis.indexOf(rid), ci = cols.findIndex(c=>c.id===cid);
  if(ev.key==='ArrowDown') ri=Math.min(vis.length-1,ri+1); else if(ev.key==='ArrowUp') ri=Math.max(0,ri-1);
  else if(ev.key==='ArrowRight') ci=Math.min(cols.length-1,ci+1); else if(ev.key==='ArrowLeft') ci=Math.max(0,ci-1); else return;
  ev.preventDefault(); select(vis[ri]+'|'+cols[ci].id);
});
})();
"""
