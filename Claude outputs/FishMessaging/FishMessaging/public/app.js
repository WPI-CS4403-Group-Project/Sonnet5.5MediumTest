'use strict';
(() => {
  const $app = document.getElementById('app');
  const state = {
    me: null, tab: 'chats', friends: [], incoming: [], outgoing: [],
    active: null, messages: [], lastSentId: null, hasOlder: false, editingId: null,
    timers: [], es: null,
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
    if (res.status === 401 && state.me) { goToLogin(); throw Object.assign(new Error('Session expired.'), { status: 401 }); }
    if (!res.ok) throw Object.assign(new Error(data.error || 'Request failed.'), { status: res.status, code: data.code });
    return data;
  }
  function toast(msg) {
    const t = h('div', { class: 'toast', role: 'status', text: msg });
    document.body.append(t);
    setTimeout(() => t.remove(), 3500);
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
  function stopLive() {
    state.timers.forEach(clearInterval); state.timers = [];
    if (state.es) { state.es.close(); state.es = null; }
    document.removeEventListener('visibilitychange', onVisible);
  }
  const field = (label, input) => h('label', { class: 'field' }, h('span', { text: label }), input);

  // ---------- auth screens ----------
  function goToLogin() {
    stopLive();
    Object.assign(state, { me: null, active: null, messages: [], friends: [], incoming: [], outgoing: [] });
    document.querySelectorAll('.modal-back').forEach((m) => m.remove());
    renderAuth('login');
  }

  function authCard(title, tagline, ...body) {
    $app.replaceChildren(h('main', { class: 'auth' }, h('div', { class: 'auth-card' },
      h('div', { class: 'brand' }, h('img', { src: '/logo.svg', alt: '' }), 'FishMessaging'),
      h('p', { class: 'tag', text: tagline }), ...body)));
  }

  function renderAuth(mode) {
    const signup = mode === 'signup';
    const err = h('div', { class: 'error', role: 'alert' });
    const user = h('input', { name: 'username', autocomplete: 'username', required: true, maxlength: signup ? 20 : 254, autocapitalize: 'none' });
    const email = h('input', { name: 'email', type: 'email', autocomplete: 'email', required: true, maxlength: 254 });
    const pass = h('input', { name: 'password', type: 'password', required: true, maxlength: 72,
      autocomplete: signup ? 'new-password' : 'current-password', minlength: signup ? 8 : null });
    const terms = h('input', { type: 'checkbox', required: true });
    const btn = h('button', { class: 'btn block', type: 'submit', text: signup ? 'Create account' : 'Log in' });
    const form = h('form', {
      onsubmit: async (e) => {
        e.preventDefault();
        btn.disabled = true; err.textContent = '';
        try {
          const body = signup
            ? { username: user.value, email: email.value, password: pass.value, acceptTerms: terms.checked }
            : { username: user.value, password: pass.value };
          const { user: u } = await api('POST', signup ? '/api/signup' : '/api/login', body);
          state.me = u;
          startApp();
          if (signup) toast('Check your email to verify your account.');
        } catch (ex) { err.textContent = ex.message; btn.disabled = false; }
      },
    },
      field(signup ? 'Username' : 'Username or email', user),
      signup ? field('Email', email) : null,
      field(signup ? 'Password (8+ characters)' : 'Password', pass),
      signup ? h('label', { class: 'check' }, terms, h('span', {}, 'I am 13 or older and agree to the ',
        h('a', { href: '/terms', target: '_blank', rel: 'noopener', text: 'Terms of Service' }), ' and ',
        h('a', { href: '/privacy', target: '_blank', rel: 'noopener', text: 'Privacy Policy' }), '.')) : null,
      err, btn);
    authCard('', signup ? 'Create your account and start chatting with friends.' : 'Welcome back. Log in to your chats.',
      form,
      signup ? null : h('p', { class: 'switch' }, h('button', { class: 'link', type: 'button', onclick: renderForgot, text: 'Forgot your password?' })),
      h('p', { class: 'switch' }, signup ? 'Already have an account? ' : 'New here? ',
        h('button', { class: 'link', type: 'button', onclick: () => renderAuth(signup ? 'login' : 'signup'),
          text: signup ? 'Log in' : 'Create an account' })),
      h('p', { class: 'switch small' }, h('a', { href: '/terms', text: 'Terms' }), ' · ', h('a', { href: '/privacy', text: 'Privacy' })));
    user.focus();
  }

  function renderForgot() {
    const err = h('div', { class: 'error', role: 'alert' });
    const email = h('input', { type: 'email', required: true, autocomplete: 'email', maxlength: 254 });
    const btn = h('button', { class: 'btn block', type: 'submit', text: 'Send reset link' });
    const form = h('form', {
      onsubmit: async (e) => {
        e.preventDefault(); btn.disabled = true; err.textContent = '';
        try {
          await api('POST', '/api/password/forgot', { email: email.value });
          form.replaceChildren(h('p', { text: 'If an account exists for that email, a reset link is on its way. It is valid for one hour.' }));
        } catch (ex) { err.textContent = ex.message; btn.disabled = false; }
      },
    }, field('Email address', email), err, btn);
    authCard('', 'Reset your password.', form,
      h('p', { class: 'switch' }, h('button', { class: 'link', onclick: () => renderAuth('login'), text: 'Back to log in' })));
    email.focus();
  }

  function renderReset(token) {
    const err = h('div', { class: 'error', role: 'alert' });
    const pass = h('input', { type: 'password', required: true, minlength: 8, maxlength: 72, autocomplete: 'new-password' });
    const btn = h('button', { class: 'btn block', type: 'submit', text: 'Set new password' });
    authCard('', 'Choose a new password.', h('form', {
      onsubmit: async (e) => {
        e.preventDefault(); btn.disabled = true; err.textContent = '';
        try { await api('POST', '/api/password/reset', { token, password: pass.value }); toast('Password updated. Please log in.'); renderAuth('login'); }
        catch (ex) { err.textContent = ex.message; btn.disabled = false; }
      },
    }, field('New password (8+ characters)', pass), err, btn));
    pass.focus();
  }

  // ---------- app shell ----------
  function startApp() {
    buildShell();
    refreshSide();
    connectEvents();
    // Slow polling is only a safety net; live updates arrive through the event stream.
    state.timers.push(setInterval(() => { if (!document.hidden) refreshSide(); }, 15000));
    state.timers.push(setInterval(() => { if (!document.hidden && state.active) loadMessages(); }, 10000));
    document.addEventListener('visibilitychange', onVisible);
  }
  function onVisible() { if (!document.hidden && state.me) { refreshSide(); if (state.active) loadMessages(); } }

  function connectEvents() {
    if (!window.EventSource) return;
    const es = new EventSource('/api/events');
    es.onmessage = (e) => {
      let d; try { d = JSON.parse(e.data); } catch { return; }
      if (document.hidden) return;
      refreshSide();
      if (state.active && (d.t === 'social' || d.with === state.active.id)) loadMessages();
    };
    state.es = es;
  }

  function buildShell() {
    ui.meName = h('div', { class: 'name' });
    ui.meAvatarSlot = h('div');
    ui.banner = h('div', { class: 'banner', hidden: true });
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
          h('button', { class: 'btn ghost small', onclick: openSettings, text: 'Settings' }),
          h('button', { class: 'btn ghost small', onclick: logout, text: 'Log out' })),
        ui.banner, ui.tabsEl, ui.chatsList, ui.requestsList, ui.findPane,
        h('div', { class: 'side-foot' }, h('a', { href: '/terms', target: '_blank', rel: 'noopener', text: 'Terms' }), ' · ',
          h('a', { href: '/privacy', target: '_blank', rel: 'noopener', text: 'Privacy' }))),
      ui.chat);
    $app.replaceChildren(ui.shell);
    renderMe(); renderBanner(); renderTabs(); showTab(); renderChatPane(); doSearch();
  }

  async function logout() {
    try { await api('POST', '/api/logout'); } catch {}
    goToLogin();
  }

  function renderMe() {
    ui.meName.textContent = state.me.username;
    ui.meAvatarSlot.replaceChildren(h('button', { class: 'avatar-btn', title: 'Settings and profile picture',
      'aria-label': 'Open settings', onclick: openSettings }, avatar(state.me)));
  }

  function renderBanner() {
    const me = state.me;
    if (me.email && me.emailVerified) { ui.banner.hidden = true; return; }
    ui.banner.hidden = false;
    if (!me.email) {
      const input = h('input', { type: 'email', placeholder: 'Your email', maxlength: 254, 'aria-label': 'Email' });
      const pw = h('input', { type: 'password', placeholder: 'Your password', maxlength: 72, 'aria-label': 'Password' });
      ui.banner.replaceChildren(h('div', { text: 'Add your email address to keep using FishMessaging.' }), input, pw,
        h('button', { class: 'btn small', text: 'Save', onclick: async () => {
          try { const { user } = await api('POST', '/api/me/email', { email: input.value, password: pw.value }); state.me = user; renderBanner(); toast('Verification email sent.'); }
          catch (ex) { toast(ex.message); }
        } }));
      return;
    }
    ui.banner.replaceChildren(h('div', {}, 'Please verify your email (', h('b', { text: me.email }), ') to add friends and send messages. '),
      h('button', { class: 'link', text: 'Resend email', onclick: async () => {
        try { await api('POST', '/api/email/resend'); toast('Verification email sent.'); } catch (ex) { toast(ex.message); }
      } }));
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
    if (!state.me) return;
    try {
      const [f, r] = await Promise.all([api('GET', '/api/friends'), api('GET', '/api/friend-requests')]);
      state.friends = f.friends; state.incoming = r.incoming; state.outgoing = r.outgoing;
      if (state.active && !state.friends.some((x) => x.id === state.active.id)) {
        toast(`You can no longer message ${state.active.username}.`); closeChat();
      }
      renderTabs(); renderFriends(); renderRequests();
      if (!state.me.emailVerified) {
        const { user } = await api('GET', '/api/me');
        if (user.emailVerified) { state.me = user; renderBanner(); doSearch(); }
      }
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
    state.active = friend; state.messages = []; state.lastSentId = null; state.editingId = null; state.hasOlder = false; lastSig = '';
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
    const item = (label, cls, fn) => h('button', { class: cls, onclick: (e) => { e.target.closest('details').open = false; fn(); }, text: label });
    ui.chatHead.replaceChildren(
      h('button', { class: 'back', 'aria-label': 'Back to chats', onclick: closeChat, text: '‹' }),
      avatar(f, 'sm'), h('div', { class: 'grow', text: f.username }),
      h('details', { class: 'menu' }, h('summary', { 'aria-label': 'More options', text: '⋯' }),
        h('div', { class: 'menu-pop' },
          item('Report…', '', () => openReport(f)),
          item(`Block ${f.username}`, 'del', async () => {
            if (!confirm(`Block ${f.username}? You will be unfriended, and neither of you can contact the other.`)) return;
            await act(() => api('POST', '/api/blocks', { userId: f.id }), `${f.username} is blocked.`); closeChat();
          }),
          item('Unfriend', 'del', async () => {
            if (!confirm(`Remove ${f.username} from your friends? You will no longer be able to message each other.`)) return;
            await act(() => api('DELETE', `/api/friends/${f.id}`)); closeChat();
          }))));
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
      const firstId = data.messages.length ? data.messages[0].id : Infinity;
      const older = state.messages.filter((m) => m.id < firstId);
      state.messages = [...older, ...data.messages];
      renderMessages(force);
      const row = state.friends.find((x) => x.id === friend.id);
      if (row && row.unread) { row.unread = 0; renderFriends(); }
    } catch (ex) {
      if (ex.status === 403 || ex.status === 404) { toast(`You can no longer message ${friend.username}.`); closeChat(); refreshSide(); }
      else if (force) toast(ex.message);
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

  function cancelEdit() { state.editingId = null; lastSig = ''; renderMessages(false); }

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
        if (e.key === 'Escape') cancelEdit();
        else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) save();
      });
      setTimeout(() => { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); });
      return h('div', { class: cls }, h('div', { class: 'edit-box' }, ta, h('div', { class: 'actions' },
        h('button', { class: 'btn ghost small', onclick: cancelEdit, text: 'Cancel' }),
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
    } else {
      meta.append(h('span', { class: 'tools' }, h('button', { class: 'del', text: 'Report', onclick: () => openReport(state.active, m.id) })));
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

  // ---------- modals ----------
  function modal(title, wide, ...body) {
    const back = h('div', { class: 'modal-back', onclick: (e) => { if (e.target === back) close(); } },
      h('div', { class: 'modal' + (wide ? ' wide' : ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        h('h2', { text: title }), ...body));
    const close = () => { back.remove(); document.removeEventListener('keydown', esc); };
    const esc = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', esc);
    document.body.append(back);
    return close;
  }

  function openReport(user, messageId) {
    const reason = h('select', {}, ...[['harassment', 'Harassment or bullying'], ['spam', 'Spam or scams'],
      ['inappropriate', 'Inappropriate content'], ['impersonation', 'Impersonation'], ['other', 'Something else']]
      .map(([v, l]) => h('option', { value: v, text: l })));
    const details = h('textarea', { rows: 3, maxlength: 1000, placeholder: 'Anything else we should know? (optional)' });
    const block = h('input', { type: 'checkbox', checked: true });
    const err = h('div', { class: 'error', role: 'alert' });
    const close = modal(`Report ${user.username}`, true,
      h('p', { class: 'hint', text: 'Our moderators will review your report along with the recent messages between you and this user.' }),
      field('Reason', reason), field('Details', details),
      h('label', { class: 'check' }, block, h('span', { text: `Also block ${user.username}` })), err,
      h('div', { class: 'btns' },
        h('button', { class: 'btn', text: 'Send report', onclick: async () => {
          try {
            await api('POST', '/api/reports', { userId: user.id, reason: reason.value, details: details.value, messageId });
            if (block.checked) await api('POST', '/api/blocks', { userId: user.id });
            close(); toast('Report sent. Thank you.');
            await refreshSide();
            if (block.checked && state.active && state.active.id === user.id) closeChat();
          } catch (ex) { err.textContent = ex.message; }
        } }),
        h('button', { class: 'btn ghost', text: 'Cancel', onclick: () => close() })));
  }

  function openSettings() {
    const me = state.me;
    const file = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/gif,image/webp', hidden: true });
    const preview = h('div', { class: 'preview' });
    const drawAvatar = () => preview.replaceChildren(avatar(state.me, 'lg'));
    drawAvatar();
    file.addEventListener('change', async () => {
      const f = file.files[0]; if (!f) return;
      if (f.size > 2 * 1024 * 1024) { toast('Image must be 2 MB or smaller.'); return; }
      const fd = new FormData(); fd.append('avatar', f);
      try { const { user } = await api('POST', '/api/me/avatar', fd); state.me = user; drawAvatar(); renderMe(); toast('Profile picture updated.'); }
      catch (ex) { toast(ex.message); }
    });

    const emailInput = h('input', { type: 'email', maxlength: 254, value: me.email || '', autocomplete: 'email' });
    const emailPw = h('input', { type: 'password', maxlength: 72, autocomplete: 'current-password' });
    const curPw = h('input', { type: 'password', maxlength: 72, autocomplete: 'current-password' });
    const newPw = h('input', { type: 'password', minlength: 8, maxlength: 72, autocomplete: 'new-password' });
    const delPw = h('input', { type: 'password', maxlength: 72, autocomplete: 'current-password' });
    const blockedBox = h('div', { class: 'blocked' });

    async function loadBlocked() {
      try {
        const { blocked } = await api('GET', '/api/blocks');
        blockedBox.replaceChildren(...(blocked.length ? blocked.map((u) => h('div', { class: 'row slim' }, avatar(u, 'sm'),
          h('span', { class: 'grow', text: u.username }),
          h('button', { class: 'btn ghost small', text: 'Unblock', onclick: async () => {
            try { await api('DELETE', `/api/blocks/${u.id}`); loadBlocked(); } catch (ex) { toast(ex.message); }
          } }))) : [h('p', { class: 'hint', text: 'You haven’t blocked anyone.' })]));
      } catch {}
    }
    loadBlocked();

    const section = (title, ...kids) => h('section', { class: 'sec' }, h('h3', { text: title }), ...kids);
    const close = modal('Settings', true,
      section('Profile picture', preview, file,
        h('div', { class: 'btns inline' },
          h('button', { class: 'btn small', onclick: () => file.click(), text: 'Upload from device' }),
          h('button', { class: 'btn ghost small', text: 'Remove', onclick: async () => {
            try { const { user } = await api('DELETE', '/api/me/avatar'); state.me = user; drawAvatar(); renderMe(); } catch (ex) { toast(ex.message); }
          } }))),
      section('Email', h('p', { class: 'hint', text: me.email ? (me.emailVerified ? 'Verified' : 'Not verified yet') : 'No email on file' }),
        field('Email address', emailInput), field('Current password', emailPw),
        h('button', { class: 'btn small', text: 'Update email', onclick: async () => {
          try {
            const { user } = await api('POST', '/api/me/email', { email: emailInput.value, password: emailPw.value });
            state.me = user; renderBanner(); emailPw.value = ''; toast('Check your inbox to verify your email.');
          } catch (ex) { toast(ex.message); }
        } })),
      section('Password', field('Current password', curPw), field('New password (8+ characters)', newPw),
        h('button', { class: 'btn small', text: 'Change password', onclick: async () => {
          try { await api('POST', '/api/me/password', { current: curPw.value, password: newPw.value }); curPw.value = newPw.value = ''; toast('Password changed. Other devices were logged out.'); }
          catch (ex) { toast(ex.message); }
        } })),
      section('Blocked users', blockedBox),
      section('Your data', h('p', { class: 'hint', text: 'Download your account details, friends and messages as a JSON file.' }),
        h('a', { class: 'btn ghost small', href: '/api/me/export', download: 'fishmessaging-data.json', text: 'Download my data' })),
      me.isAdmin ? section('Moderation', h('a', { class: 'btn ghost small', href: '/admin.html', text: 'Open moderation queue' })) : null,
      section('Delete account', h('p', { class: 'hint', text: 'Permanently deletes your profile, friends and the messages in all your conversations. This cannot be undone.' }),
        field('Confirm with your password', delPw),
        h('button', { class: 'btn danger small', text: 'Delete my account', onclick: async () => {
          if (!confirm('Permanently delete your account and all your messages?')) return;
          try { await api('DELETE', '/api/me', { password: delPw.value }); close(); goToLogin(); toast('Your account was deleted.'); }
          catch (ex) { toast(ex.message); }
        } })),
      h('div', { class: 'btns' }, h('button', { class: 'btn ghost', onclick: () => close(), text: 'Close' })));
  }

  // ---------- boot ----------
  (async () => {
    const params = new URLSearchParams(location.search);
    const verify = params.get('verify'), reset = params.get('reset');
    if (verify || reset) history.replaceState(null, '', location.pathname);
    if (reset) return renderReset(reset);
    if (verify) {
      try { await api('POST', '/api/email/verify', { token: verify }); toast('Email verified. Thank you!'); }
      catch (ex) { toast(ex.message); }
    }
    try {
      const res = await fetch('/api/me', { credentials: 'same-origin' });
      if (!res.ok) throw 0;
      state.me = (await res.json()).user; startApp();
    } catch { renderAuth('login'); }
  })();
})();
