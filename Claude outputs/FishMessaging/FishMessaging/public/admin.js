'use strict';
(() => {
  const list = document.getElementById('list');
  let status = 'open';

  function h(tag, props = {}, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'text') el.textContent = v;
      else el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) if (kid != null) el.append(kid);
    return el;
  }
  async function api(method, url, body) {
    const res = await fetch(url, {
      method, credentials: 'same-origin',
      headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Request failed.');
    return data;
  }

  async function load() {
    try {
      const { reports } = await api('GET', `/api/admin/reports?status=${status}`);
      if (!reports.length) { list.replaceChildren(h('p', { class: 'empty', text: 'Nothing here.' })); return; }
      list.replaceChildren(...reports.map(card));
    } catch (e) { list.replaceChildren(h('p', { class: 'error', text: e.message })); }
  }

  function card(r) {
    const note = h('input', { placeholder: 'Note (optional)', maxlength: 400 });
    const run = async (action) => {
      try { await api('POST', `/api/admin/reports/${r.id}/resolve`, { action, note: note.value }); load(); }
      catch (e) { alert(e.message); }
    };
    const transcript = (r.context && r.context.messages || []).map((m) => h('div', {
      class: m.id === r.context.reportedMessageId ? 'ev flagged' : 'ev',
    }, h('b', { text: m.from + ': ' }), h('span', { text: m.deleted ? '[deleted]' : m.body }),
      h('small', { text: ' ' + new Date(m.at).toLocaleString() })));
    return h('article', { class: 'report' },
      h('h3', { text: `#${r.id} · ${r.reported} reported by ${r.reporter}` }),
      h('p', {}, h('b', { text: 'Reason: ' }), r.reason, r.reportedSuspended ? ' · (currently suspended)' : ''),
      r.details ? h('p', { text: `“${r.details}”` }) : null,
      h('small', { text: new Date(r.createdAt).toLocaleString() }),
      h('details', {}, h('summary', { text: `Conversation evidence (${transcript.length} messages)` }),
        h('div', { class: 'evidence' }, transcript.length ? transcript : h('i', { text: 'No messages.' }))),
      r.status === 'open'
        ? h('div', { class: 'row-actions' }, note,
          h('button', { class: 'btn ghost small', text: 'Dismiss', onclick: () => run('dismiss') }),
          h('button', { class: 'btn danger small', text: 'Suspend user', onclick: () => confirm(`Suspend ${r.reported}?`) && run('suspend') }))
        : h('p', {}, h('b', { text: `Resolved by ${r.resolvedBy}: ` }), r.resolution || ''),
      r.reportedSuspended ? h('button', { class: 'btn ghost small', text: 'Unsuspend user', onclick: async () => {
        try { await api('POST', `/api/admin/users/${r.reportedId}/unsuspend`); load(); } catch (e) { alert(e.message); }
      } }) : null);
  }

  for (const s of ['open', 'resolved']) {
    document.getElementById('t-' + s).addEventListener('click', () => {
      status = s;
      for (const t of ['open', 'resolved']) document.getElementById('t-' + t).setAttribute('aria-selected', String(t === s));
      load();
    });
  }
  load();
})();
