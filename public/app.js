'use strict';
(() => {
  const $app = document.getElementById('app');
  const state = {
    me: null, tab: 'chats', friends: [], incoming: [], outgoing: [],
    active: null, messages: [], lastSentId: null, hasOlder: false, editingId: null,
    timers: [],
  };
  let ui = {};

  // ---------- helpers ----------
  function h(tag, props = {}, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'text') el.textContent = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null) el.append(kid);
    return el;
  }
  async function api(method, url, body) {
    const opts = { method, headers: {}, credentials: 'same-origin' };
    if (body instanceof FormData) opts.body = body;
    else if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && state.me) { goToLogin(); throw new Error('Session expired.'); }
    if (!res.ok) throw new Error(data.error || 'Request failed.');
    return data;
  }
  function toast(msg) {
    const t = h('div', { class: 'toast', role: 'status', text: msg });
    document.body.append(t);
    setTimeout(() => t.remove(), 3000);
  }
  function avatar(user, cls = '') {
    if (user.avatar) return h('img', { class: `avatar ${cls}`, src: user.avatar, alt: '' });
    return h('div', { class: `avatar ${cls}`, 'aria-hidden': 'true', text: user.username[0].toUpperCase() });
  }
  const fmtTime = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const fmtDay = (t) => {
    const d = new Date(t), today = new Date();
    const diff = Math.round((new Date(today.toDateString()) - new Date(d.toDateString())) / 86400000);
    if (diff === 0) return 'Today';
    if (diff === 1) return 'Yesterday';
    return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
  };
  function stopTimers() { state.timers.forEach(clearInterval); state.timers = []; }

  // ---------- auth screen ----------
  function goToLogin() {
    stopTimers();
    Object.assign(state, { me: null, active: null, messages: [], friends: [], incoming: [], outgoing: [] });
    renderAuth('login');
  }

  function renderAuth(mode) {
    const signup = mode === 'signup';
    const err = h('div', { class: 'error', role: 'alert' });
    const user = h('input', { name: 'username', autocomplete: 'username', required: true, maxlength: 20, autocapitalize: 'none' });
    const pass = h('input', { name: 'password', type: 'password', required: true, maxlength: 72,
      autocomplete: signup ? 'new-password' : 'current-password', minlength: signup ? 8 : null });
    const btn = h('button', { class: 'btn block', type: 'submit', text: signup ? 'Create account' : 'Log in' });
    const form = h('form', {
      onsubmit: async (e) => {
        e.preventDefault();
        btn.disabled = true; err.textContent = '';
        try {
          const { user: u } = await api('POST', signup ? '/api/signup' : '/api/login',
            { username: user.value, password: pass.value });
          state.me = u;
          startApp();
        } catch (ex) { err.textContent = ex.message; btn.disabled = false; }
      },
    },
      h('label', { class: 'field' }, h('span', { text: 'Username' }), user),
      h('label', { class: 'field' }, h('span', { text: signup ? 'Password (8+ characters)' : 'Password' }), pass),
      err, btn);
    $app.replaceChildren(h('main', { class: 'auth' }, h('div', { class: 'auth-card' },
      h('div', { class: 'brand' }, h('img', { src: '/logo.svg', alt: '' }), 'FishMessaging'),
      h('p', { class: 'tag', text: signup ? 'Create your account and start chatting with friends.' : 'Welcome back. Log in to your chats.' }),
      form,
      h('p', { class: 'switch' }, signup ? 'Already have an account? ' : 'New here? ',
        h('button', { class: 'link', type: 'button', onclick: () => renderAuth(signup ? 'login' : 'signup'),
          text: signup ? 'Log in' : 'Create an account' }))
    )));
    user.focus();
  }

  // ---------- app shell ----------
  function startApp() {
    buildShell();
    refreshSide();
    state.timers.push(setInterval(() => { if (!document.hidden) refreshSide(); }, 4000));
    state.timers.push(setInterval(() => { if (!document.hidden && state.active) loadMessages(); }, 2000));
    document.addEventListener('visibilitychange', onVisible);
  }
  function onVisible() { if (!document.hidden && state.me) { refreshSide(); if (state.active) loadMessages(); } }

  function buildShell() {
    ui.meName = h('div', { class: 'name' });
    ui.meAvatarSlot = h('div');
    ui.tabsEl = h('div', { class: 'tabs', role: 'tablist' });
    ui.chatsList = h('div', { class: 'list' });
    ui.requestsList = h('div', { class: 'list' });
    ui.searchInput = h('input', { type: 'search', placeholder: 'Search by username…', 'aria-label': 'Search users', maxlength: 20, autocomplete: 'off' });
    ui.searchResults = h('div', { class: 'list' });
    ui.findPane = h('div', { class: 'list', style: 'display:flex;flex-direction:column' },
      h('div', { class: 'search' }, ui.searchInput), ui.searchResults);
    let searchTimer;
    ui.searchInput.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(doSearch, 250); });

    ui.chatHead = h('div', { class: 'chat-head' });
    ui.messagesEl = h('div', { class: 'messages', 'aria-live': 'polite' });
    ui.input = h('textarea', { rows: 1, placeholder: 'Write a message…', maxlength: 4000, 'aria-label': 'Message' });
    ui.sendBtn = h('button', { class: 'btn', type: 'submit', text: 'Send' });
    ui.composer = h('form', { class: 'composer', onsubmit: sendMessage }, ui.input, ui.sendBtn);
    ui.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); ui.composer.requestSubmit(); }
    });
    ui.input.addEventListener('input', () => {
      ui.input.style.height = 'auto';
      ui.input.style.height = Math.min(ui.input.scrollHeight, 140) + 'px';
    });
    ui.placeholder = h('div', { class: 'placeholder' }, h('div', {}, h('img', { src: '/logo.svg', alt: '' }),
      h('div', { text: 'Pick a friend to start chatting.' })));
    ui.chat = h('section', { class: 'chat' });
    ui.shell = h('div', { class: 'shell' },
      h('aside', { class: 'side' },
        h('div', { class: 'me' }, ui.meAvatarSlot, ui.meName,
          h('button', { class: 'btn ghost small', onclick: logout, text: 'Log out' })),
        ui.tabsEl, ui.chatsList, ui.requestsList, ui.findPane),
      ui.chat);
    $app.replaceChildren(ui.shell);
    renderMe(); renderTabs(); showTab(); renderChatPane(); doSearch();
  }

  async function logout() {
    try { await api('POST', '/api/logout'); } catch {}
    document.removeEventListener('visibilitychange', onVisible);
    goToLogin();
  }

  function renderMe() {
    ui.meName.textContent = state.me.username;
    ui.meAvatarSlot.replaceChildren(h('button', { class: 'avatar-btn', title: 'Change profile picture',
      'aria-label': 'Change profile picture', onclick: openAvatarModal }, avatar(state.me)));
  }

  function renderTabs() {
    const pending = state.incoming.length;
    const defs = [['chats', 'Chats'], ['requests', 'Requests'], ['find', 'Find people']];
    ui.tabsEl.replaceChildren(...defs.map(([id, label]) => h('button', {
      class: 'tab', role: 'tab', 'aria-selected': String(state.tab === id),
      onclick: () => { state.tab = id; renderTabs(); showTab(); if (id === 'find') ui.searchInput.focus(); },
    }, label, id === 'requests' && pending ? h('span', { class: 'badge', text: pending }) : null)));
  }
  function showTab() {
    ui.chatsList.hidden = state.tab !== 'chats';
    ui.requestsList.hidden = state.tab !== 'requests';
    ui.findPane.hidden = state.tab !== 'find';
  }

  // ---------- sidebar data ----------
  async function refreshSide() {
    try {
      const [f, r] = await Promise.all([api('GET', '/api/friends'), api('GET', '/api/friend-requests')]);
      state.friends = f.friends; state.incoming = r.incoming; state.outgoing = r.outgoing;
      renderTabs(); renderFriends(); renderRequests();
    } catch {}
  }

  function renderFriends() {
    if (!state.friends.length) {
      ui.chatsList.replaceChildren(h('div', { class: 'empty' }, 'No friends yet. Use ',
        h('button', { class: 'link', onclick: () => { state.tab = 'find'; renderTabs(); showTab(); ui.searchInput.focus(); }, text: 'Find people' }),
        ' to send a friend request.'));
      return;
    }
    ui.chatsList.replaceChildren(...state.friends.map((f) => h('button', {
      class: 'row' + (state.active && state.active.id === f.id ? ' sel' : ''), onclick: () => openChat(f),
    }, avatar(f), h('span', { class: 'grow', text: f.username }),
      f.unread ? h('span', { class: 'badge', text: f.unread }) : null)));
  }

  function renderRequests() {
    const out = [];
    out.push(h('div', { class: 'section-title', text: 'Received' }));
    if (!state.incoming.length) out.push(h('div', { class: 'empty', text: 'No pending requests.' }));
    for (const r of state.incoming) out.push(h('div', { class: 'row' }, avatar(r.user), h('span', { class: 'grow', text: r.user.username }),
      h('div', { class: 'actions' },
        h('button', { class: 'btn small', onclick: () => act(() => api('POST', `/api/friend-requests/${r.id}/accept`), `You and ${r.user.username} are now friends.`), text: 'Accept' }),
        h('button', { class: 'btn ghost small', onclick: () => act(() => api('DELETE', `/api/friend-requests/${r.id}`)), text: 'Decline' }))));
    if (state.outgoing.length) out.push(h('div', { class: 'section-title', text: 'Sent' }));
    for (const r of state.outgoing) out.push(h('div', { class: 'row' }, avatar(r.user), h('span', { class: 'grow', text: r.user.username }),
      h('button', { class: 'btn ghost small', onclick: () => act(() => api('DELETE', `/api/friend-requests/${r.id}`)), text: 'Cancel' })));
    ui.requestsList.replaceChildren(...out);
  }

  async function act(fn, okMsg) {
    try { await fn(); if (okMsg) toast(okMsg); await refreshSide(); if (ui.searchInput.value.trim()) doSearch(); }
    catch (ex) { toast(ex.message); }
  }

  async function doSearch() {
    const term = ui.searchInput.value.trim();
    if (!term) { ui.searchResults.replaceChildren(h('div', { class: 'empty', text: 'Type a username to search.' })); return; }
    try {
      const { users } = await api('GET', `/api/users/search?q=${encodeURIComponent(term)}`);
      if (ui.searchInput.value.trim() !== term) return;
      if (!users.length) { ui.searchResults.replaceChildren(h('div', { class: 'empty', text: `No users match “${term}”.` })); return; }
      ui.searchResults.replaceChildren(...users.map((u) => {
        let control;
        if (u.relation === 'friends') control = h('span', { class: 'meta', text: 'Friends' });
        else if (u.relation === 'sent') control = h('span', { class: 'meta', text: 'Request sent' });
        else control = h('button', { class: 'btn small', text: u.relation === 'received' ? 'Accept request' : 'Add friend',
          onclick: () => act(() => api('POST', '/api/friend-requests', { userId: u.id }),
            u.relation === 'received' ? `You and ${u.username} are now friends.` : 'Friend request sent.') });
        return h('div', { class: 'row' }, avatar(u), h('span', { class: 'grow', text: u.username }), control);
      }));
    } catch (ex) { ui.searchResults.replaceChildren(h('div', { class: 'empty', text: ex.message })); }
  }

  // ---------- chat ----------
  function openChat(friend) {
    state.active = friend; state.messages = []; state.lastSentId = null; state.editingId = null; state.hasOlder = false;
    renderChatPane(); renderFriends();
    ui.shell.classList.add('in-chat');
    loadMessages(true).then(() => ui.input.focus());
  }
  function closeChat() {
    state.active = null; ui.shell.classList.remove('in-chat'); renderChatPane(); renderFriends();
  }

  function renderChatPane() {
    if (!state.active) { ui.chat.replaceChildren(ui.placeholder); return; }
    const f = state.active;
    ui.chatHead.replaceChildren(
      h('button', { class: 'back', 'aria-label': 'Back to chats', onclick: closeChat, text: '‹' }),
      avatar(f, 'sm'), h('div', { class: 'grow', text: f.username }),
      h('button', { class: 'btn danger small', text: 'Unfriend', onclick: async () => {
        if (!confirm(`Remove ${f.username} from your friends? You will no longer be able to message each other.`)) return;
        await act(() => api('DELETE', `/api/friends/${f.id}`)); closeChat();
      } }));
    ui.messagesEl.replaceChildren();
    ui.chat.replaceChildren(ui.chatHead, ui.messagesEl, ui.composer);
  }

  let loading = false, lastSig = '';
  async function loadMessages(force) {
    const friend = state.active;
    if (!friend || (loading && !force) || (state.editingId && !force)) return;
    loading = true;
    try {
      const data = await api('GET', `/api/conversations/${friend.id}/messages`);
      if (state.active !== friend) return;
      state.lastSentId = data.lastSentId;
      state.hasOlder = data.messages.length >= 100;
      // keep any older pages already loaded
      const firstId = data.messages.length ? data.messages[0].id : Infinity;
      const older = state.messages.filter((m) => m.id < firstId);
      state.messages = [...older, ...data.messages];
      renderMessages(force);
      // unread badge for this friend is now cleared
      const row = state.friends.find((x) => x.id === friend.id);
      if (row && row.unread) { row.unread = 0; renderFriends(); }
    } catch (ex) {
      if (force) toast(ex.message);
    } finally { loading = false; }
  }

  async function loadOlder() {
    const first = state.messages[0];
    if (!first) return;
    try {
      const data = await api('GET', `/api/conversations/${state.active.id}/messages?before=${first.id}&limit=100`);
      state.hasOlder = data.messages.length >= 100;
      state.messages = [...data.messages, ...state.messages];
      lastSig = ''; renderMessages(false);
    } catch (ex) { toast(ex.message); }
  }

  function renderMessages(forceScroll) {
    const sig = JSON.stringify([state.messages, state.lastSentId, state.hasOlder, state.editingId]);
    if (sig === lastSig && !forceScroll) return;
    lastSig = sig;
    const el = ui.messagesEl;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    const kids = [];
    if (state.hasOlder) kids.push(h('button', { class: 'btn ghost small load-older', onclick: loadOlder, text: 'Load earlier messages' }));
    if (!state.messages.length) kids.push(h('div', { class: 'empty', text: `Say hi to ${state.active.username}!` }));
    let prevDay = '';
    for (const m of state.messages) {
      const day = new Date(m.createdAt).toDateString();
      if (day !== prevDay) { kids.push(h('div', { class: 'day', text: fmtDay(m.createdAt) })); prevDay = day; }
      kids.push(messageEl(m));
    }
    el.replaceChildren(...kids);
    if (forceScroll || nearBottom) el.scrollTop = el.scrollHeight;
  }

  function messageEl(m) {
    const cls = `msg ${m.mine ? 'mine' : 'theirs'}`;
    if (m.deleted) {
      return h('div', { class: cls }, h('div', { class: 'bubble deleted', text: m.mine ? 'You deleted this message' : 'This message was deleted' }),
        h('div', { class: 'meta', text: fmtTime(m.createdAt) }));
    }
    if (state.editingId === m.id) {
      const ta = h('textarea', { maxlength: 4000, 'aria-label': 'Edit message' }); ta.value = m.body;
      const save = async () => {
        const body = ta.value.trim();
        if (!body) return;
        try { await api('PATCH', `/api/messages/${m.id}`, { body }); state.editingId = null; await loadMessages(true); }
        catch (ex) { toast(ex.message); }
      };
      ta.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { state.editingId = null; lastSig = ''; renderMessages(false); }
        else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) save();
      });
      setTimeout(() => { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); });
      return h('div', { class: cls }, h('div', { class: 'edit-box' }, ta, h('div', { class: 'actions' },
        h('button', { class: 'btn ghost small', onclick: () => { state.editingId = null; lastSig = ''; renderMessages(false); }, text: 'Cancel' }),
        h('button', { class: 'btn small', onclick: save, text: 'Save' }))));
    }
    const meta = h('div', { class: 'meta' });
    meta.append(h('span', { text: fmtTime(m.createdAt) + (m.editedAt ? ' · edited' : '') }));
    if (m.mine) {
      meta.append(h('span', { class: 'tools' },
        h('button', { onclick: () => { state.editingId = m.id; lastSig = ''; renderMessages(false); }, text: 'Edit' }),
        h('button', { class: 'del', text: 'Delete', onclick: async () => {
          if (!confirm('Delete this message for everyone?')) return;
          try { await api('DELETE', `/api/messages/${m.id}`); await loadMessages(true); } catch (ex) { toast(ex.message); }
        } })));
      if (m.id === state.lastSentId) {
        meta.append(m.readAt
          ? h('span', { class: 'receipt seen', text: `✓✓ Seen ${fmtTime(m.readAt)}` })
          : h('span', { class: 'receipt', text: '✓ Delivered' }));
      }
    }
    return h('div', { class: cls }, h('div', { class: 'bubble', text: m.body }), meta);
  }

  async function sendMessage(e) {
    e.preventDefault();
    const body = ui.input.value.trim();
    if (!body || !state.active) return;
    ui.sendBtn.disabled = true;
    try {
      await api('POST', `/api/conversations/${state.active.id}/messages`, { body });
      ui.input.value = ''; ui.input.style.height = 'auto';
      await loadMessages(true);
      refreshSide();
    } catch (ex) { toast(ex.message); }
    finally { ui.sendBtn.disabled = false; ui.input.focus(); }
  }

  // ---------- profile picture ----------
  function openAvatarModal() {
    const file = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/gif,image/webp', hidden: true });
    const err = h('div', { class: 'error', role: 'alert' });
    const preview = h('div');
    const close = () => back.remove();
    const draw = () => preview.replaceChildren(avatar(state.me, 'lg'));
    draw();
    file.addEventListener('change', async () => {
      const f = file.files[0]; if (!f) return;
      if (f.size > 2 * 1024 * 1024) { err.textContent = 'Image must be 2 MB or smaller.'; return; }
      err.textContent = '';
      const fd = new FormData(); fd.append('avatar', f);
      try {
        const { user } = await api('POST', '/api/me/avatar', fd);
        state.me = user; draw(); renderMe(); toast('Profile picture updated.');
      } catch (ex) { err.textContent = ex.message; }
    });
    const back = h('div', { class: 'modal-back', onclick: (e) => { if (e.target === back) close(); } },
      h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Profile picture' },
        h('h2', { text: 'Profile picture' }), preview, file, err,
        h('div', { class: 'btns' },
          h('button', { class: 'btn', onclick: () => file.click(), text: 'Upload from device' }),
          h('button', { class: 'btn danger', text: 'Remove picture', onclick: async () => {
            try { const { user } = await api('DELETE', '/api/me/avatar'); state.me = user; draw(); renderMe(); } catch (ex) { err.textContent = ex.message; }
          } }),
          h('button', { class: 'btn ghost', onclick: close, text: 'Close' }))));
    document.addEventListener('keydown', function esc(e) { if (e.key === 'Escape') { close(); document.removeEventListener('keydown', esc); } });
    document.body.append(back);
  }

  // ---------- boot ----------
  (async () => {
    try {
      const { user } = await fetch('/api/me', { credentials: 'same-origin' }).then((r) => { if (!r.ok) throw 0; return r.json(); });
      state.me = user; startApp();
    } catch { renderAuth('login'); }
  })();
})();
