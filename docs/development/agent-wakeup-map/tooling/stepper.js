// 分步演示：按当前步给图元加 hl / past / fut / off，右侧换成这一步的结论与源码。
(function () {
  const steps = PAGE.steps;
  const els = [...document.querySelectorAll('svg.dia .el')];
  const list = (s) => (s ? s.split(',').map(Number) : null);
  els.forEach((e) => {
    e._show = +(e.dataset.show || 0);
    e._hl = list(e.dataset.hl) || [];
    e._only = list(e.dataset.only);
    e._hide = +(e.dataset.hide || 0);
    e._skip = list(e.dataset.skip) || [];
  });
  const $ = (s) => document.querySelector(s);
  const dots = $('.dots');
  steps.forEach((s, i) => {
    const d = document.createElement('i');
    d.title = (i === 0 ? '全貌' : i + '. ') + (i === 0 ? '' : s.t);
    d.onclick = () => go(i);
    dots.appendChild(d);
  });
  const seen = new Set();
  let cur = 0;

  function esc(s) { return s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])); }

  function renderCode(sn) {
    let h = '<div class="code"><div class="hd"><span class="p">' + esc(sn.file) + ' : ' + sn.range + '</span>';
    if (sn.caption) h += '<span class="cap">' + esc(sn.caption) + '</span>';
    h += '</div><div class="rows">';
    for (const r of sn.rows) {
      if (r.gap) { h += '<div class="gap">⋯ 省略 ' + r.gap + ' 行</div>'; continue; }
      h += '<div class="r' + (r.hl ? ' hl' : '') + '"><span class="ln">' + r.n + '</span><span class="src">' + (r.h || ' ') + '</span></div>';
    }
    return h + '</div></div>';
  }

  function go(k) {
    k = Math.max(0, Math.min(steps.length - 1, k));
    cur = k;
    seen.add(k);
    for (const e of els) {
      const off = (e._only && !e._only.includes(k)) || (e._hide && k >= e._hide) || e._skip.includes(k);
      e.classList.toggle('off', !!off);
      if (off) continue;
      const fixed = e.classList.contains('fixed');
      const hl = k > 0 && (e._hl.length ? e._hl.includes(k) : (e._only ? true : e._show === k));
      e.classList.toggle('hl', hl);
      e.classList.toggle('fut', !fixed && k > 0 && e._show > k);
      e.classList.toggle('past', !fixed && k > 0 && e._show <= k && !hl && !e._only);
    }
    const s = steps[k];
    $('.step-title').innerHTML = (k === 0 ? '<span class="n">◎</span>' : '<span class="n">' + k + '</span>') + s.t;
    $('.note').innerHTML = s.note || '';
    $('.flagbox').innerHTML = s.flag ? '<div class="flag">' + s.flag + '</div>' : '';
    $('.legendbox').innerHTML = s.legend ? PAGE.legend : '';
    $('.codes').innerHTML = (s.code || []).map(renderCode).join('');
    [...dots.children].forEach((d, i) => { d.classList.toggle('on', i === k); d.classList.toggle('seen', seen.has(i) && i !== k); });
    $('.count').textContent = k === 0 ? '全貌 · 共 ' + (steps.length - 1) + ' 步' : '第 ' + k + ' / ' + (steps.length - 1) + ' 步';
    $('#prev').disabled = k === 0;
    $('#next').disabled = k === steps.length - 1;
    $('#next').textContent = k === 0 ? '开始 ▶' : '下一步 ▶';
    const np = $('.next-page');
    if (np) np.classList.toggle('show', k === steps.length - 1);
    history.replaceState(null, '', '#' + k);
  }

  $('#prev').onclick = () => go(cur - 1);
  $('#next').onclick = () => go(cur + 1);
  document.addEventListener('keydown', (ev) => {
    if (ev.target.closest('input,textarea,select')) return;
    if (['ArrowRight', 'ArrowDown', 'PageDown', ' ', 'Enter'].includes(ev.key)) { ev.preventDefault(); go(cur + 1); }
    else if (['ArrowLeft', 'ArrowUp', 'PageUp', 'Backspace'].includes(ev.key)) { ev.preventDefault(); go(cur - 1); }
    else if (ev.key === 'Home') go(0);
    else if (ev.key === 'End') go(steps.length - 1);
  });
  const fromHash = () => { const h = parseInt(location.hash.slice(1), 10); go(Number.isFinite(h) ? h : 0); };
  window.addEventListener('hashchange', fromHash);
  fromHash();
})();
