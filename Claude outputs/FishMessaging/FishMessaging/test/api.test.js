'use strict';
// End-to-end API test. Run with: npm test
const os = require('os');
const path = require('path');
const fs = require('fs');
const assert = require('assert');

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-'));
process.env.ADMIN_USERNAMES = 'alice';
process.env.RATE_LIMIT_AUTH = '1000';
const app = require('../server');
const { runBackup } = require('../lib/backup');

function client(base) {
  let cookie = '';
  return async (method, url, body, raw) => {
    const headers = {};
    if (cookie) headers.cookie = cookie;
    let payload;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(base + url, { method, headers, body: payload });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    if (raw) return res;
    const data = await res.json().catch(() => ({}));
    return { ...data, status: res.status };
  };
}

const lastToken = (kind) => {
  const mail = app.mailer.outbox.at(-1);
  const m = mail.text.match(new RegExp(`[?&]${kind}=([a-f0-9]+)`));
  assert.ok(m, `no ${kind} token in last email`);
  return { token: m[1], mail };
};

(async () => {
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const anon = client(base);
  let n = 0;
  const ok = (name) => console.log(`  ok ${++n} - ${name}`);

  async function join(name, { verify = true } = {}) {
    const c = client(base);
    const r = await c('POST', '/api/signup', { username: name, email: `${name}@example.com`, password: 'password123', acceptTerms: true });
    assert.equal(r.status, 201, `signup ${name}: ${r.error}`);
    if (verify) {
      const { token } = lastToken('verify');
      assert.equal((await c('POST', '/api/email/verify', { token })).status, 200);
    }
    c.id = r.user.id;
    return c;
  }

  try {
    // ---- accounts ----
    const good = { username: 'alice', email: 'alice@example.com', password: 'password123', acceptTerms: true };
    assert.equal((await anon('POST', '/api/signup', { ...good, username: 'a!' })).status, 400);
    assert.equal((await anon('POST', '/api/signup', { ...good, password: 'short' })).status, 400);
    assert.equal((await anon('POST', '/api/signup', { ...good, email: 'nope' })).status, 400);
    assert.equal((await anon('POST', '/api/signup', { ...good, acceptTerms: false })).status, 400, 'terms required');
    const alice = await join('alice');
    assert.equal((await anon('POST', '/api/signup', { ...good, username: 'ALICE', email: 'x@example.com' })).status, 409);
    assert.equal((await anon('POST', '/api/signup', { ...good, username: 'alice2' })).status, 409, 'duplicate email');
    const bob = await join('bob_the_fish');
    const carol = await join('carol');
    assert.equal((await anon('POST', '/api/login', { username: 'alice', password: 'wrong' })).status, 401);
    assert.equal((await anon('GET', '/api/me')).status, 401);
    const me = await alice('GET', '/api/me');
    assert.equal(me.user.username, 'alice');
    assert.equal(me.user.emailVerified, true);
    assert.equal(me.user.isAdmin, true);
    assert.equal((await anon('POST', '/api/login', { username: 'ALICE@example.com', password: 'password123' })).status, 200, 'login by email');
    ok('signup / login / sessions / terms');

    // ---- email verification gating ----
    const dave = await join('dave', { verify: false });
    assert.equal((await dave('GET', '/api/users/search?q=al')).code, 'EMAIL_UNVERIFIED');
    assert.equal((await dave('POST', '/api/friend-requests', { userId: alice.id })).status, 403);
    assert.equal((await anon('POST', '/api/email/verify', { token: 'bad' })).status, 400);
    await dave('POST', '/api/email/resend');
    const v = lastToken('verify');
    assert.equal((await dave('POST', '/api/email/verify', { token: v.token })).status, 200);
    assert.equal((await dave('POST', '/api/email/verify', { token: v.token })).status, 400, 'token single-use');
    assert.equal((await dave('GET', '/api/users/search?q=al')).status, 200);
    // change email requires password and re-verification
    assert.equal((await dave('POST', '/api/me/email', { email: 'new@example.com', password: 'bad' })).status, 403);
    const ch = await dave('POST', '/api/me/email', { email: 'new@example.com', password: 'password123' });
    assert.equal(ch.user.emailVerified, false);
    assert.equal(app.mailer.outbox.at(-1).to, 'new@example.com');
    ok('email verification + change email');

    // ---- search ----
    const s = await alice('GET', '/api/users/search?q=FISH');
    assert.equal(s.users.length, 1);
    assert.equal(s.users[0].username, 'bob_the_fish');
    assert.equal((await alice('GET', '/api/users/search?q=%25')).users.length, 0);
    assert.ok(!JSON.stringify(s).includes('password') && !JSON.stringify(s).includes('@'));
    ok('username search');

    assert.equal((await alice('POST', `/api/conversations/${bob.id}/messages`, { body: 'hi' })).status, 403);
    ok('non-friends cannot message');

    // ---- friends ----
    assert.equal((await alice('POST', '/api/friend-requests', { userId: bob.id })).status, 201);
    assert.equal((await alice('POST', '/api/friend-requests', { userId: bob.id })).status, 409);
    assert.equal((await alice('POST', '/api/friend-requests', { userId: 9999 })).status, 404);
    const reqs = await bob('GET', '/api/friend-requests');
    assert.equal(reqs.incoming.length, 1);
    assert.equal((await carol('POST', `/api/friend-requests/${reqs.incoming[0].id}/accept`)).status, 404);
    assert.equal((await bob('POST', `/api/friend-requests/${reqs.incoming[0].id}/accept`)).status, 200);
    await carol('POST', '/api/friend-requests', { userId: bob.id });
    const cr = await bob('GET', '/api/friend-requests');
    assert.equal((await bob('DELETE', `/api/friend-requests/${cr.incoming[0].id}`)).status, 200);
    await carol('POST', '/api/friend-requests', { userId: bob.id });
    assert.equal((await bob('POST', '/api/friend-requests', { userId: carol.id })).status, 200, 'mutual auto-accept');
    ok('friend requests');

    // ---- messages ----
    const m1 = await alice('POST', `/api/conversations/${bob.id}/messages`, { body: 'Hello Bob' });
    assert.equal(m1.status, 201);
    assert.equal((await alice('POST', `/api/conversations/${bob.id}/messages`, { body: '  ' })).status, 400);
    assert.equal((await alice('POST', `/api/conversations/${bob.id}/messages`, { body: 'x'.repeat(4001) })).status, 400);
    assert.equal((await bob('GET', '/api/friends')).friends.find((f) => f.username === 'alice').unread, 1);
    let av = await alice('GET', `/api/conversations/${bob.id}/messages`);
    assert.equal(av.messages[0].readAt, null);
    await bob('GET', `/api/conversations/${alice.id}/messages`);
    av = await alice('GET', `/api/conversations/${bob.id}/messages`);
    assert.ok(av.messages[0].readAt, 'read receipt');
    assert.equal((await bob('GET', '/api/friends')).friends.find((f) => f.username === 'alice').unread, 0);
    const m2 = await bob('POST', `/api/conversations/${alice.id}/messages`, { body: 'Hi Alice' });
    assert.equal((await alice('GET', `/api/conversations/${bob.id}/messages`)).messages.at(-1).readAt, null);
    assert.equal((await carol('GET', `/api/conversations/${alice.id}/messages`)).status, 403);
    assert.equal((await bob('PATCH', `/api/messages/${m1.message.id}`, { body: 'hax' })).status, 404);
    ok('messages, unread counts, read receipts, privacy');

    const ed = await alice('PATCH', `/api/messages/${m1.message.id}`, { body: 'Hello Bob!!' });
    assert.ok(ed.message.editedAt);
    const del = await alice('DELETE', `/api/messages/${m1.message.id}`);
    assert.equal(del.message.deleted, true);
    const afterDel = await bob('GET', `/api/conversations/${alice.id}/messages`);
    assert.equal(afterDel.messages[0].body, '');
    assert.equal((await alice('PATCH', `/api/messages/${m1.message.id}`, { body: 'again' })).status, 410);
    ok('edit + delete');

    // ---- real-time events ----
    const bobCookie = (await (async () => { // reuse bob's cookie via a login
      const r = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'bob_the_fish', password: 'password123' }) });
      return r.headers.get('set-cookie').split(';')[0];
    })());
    const ctrl = new AbortController();
    const stream = await fetch(base + '/api/events', { headers: { cookie: bobCookie }, signal: ctrl.signal });
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get('content-type'), /text\/event-stream/);
    const reader = stream.body.getReader();
    await reader.read(); // retry: line
    setTimeout(() => alice('POST', `/api/conversations/${bob.id}/messages`, { body: 'live!' }), 50);
    const chunk = Buffer.from((await Promise.race([reader.read(), new Promise((_, rej) => setTimeout(() => rej(new Error('no SSE event')), 3000))])).value).toString();
    assert.match(chunk, /"t":"update"/);
    assert.ok(chunk.includes(`"with":${alice.id}`));
    ctrl.abort();
    assert.equal((await client(base)('GET', '/api/events')).status, 401);
    ok('real-time events pushed to recipient');

    // ---- password reset / change ----
    assert.equal((await anon('POST', '/api/password/forgot', { email: 'nobody@example.com' })).status, 200, 'no account enumeration');
    const before = app.mailer.outbox.length;
    assert.equal((await anon('POST', '/api/password/forgot', { email: 'carol@example.com' })).status, 200);
    assert.equal(app.mailer.outbox.length, before + 1);
    const rt = lastToken('reset').token;
    assert.equal((await anon('POST', '/api/password/reset', { token: rt, password: 'short' })).status, 400);
    assert.equal((await anon('POST', '/api/password/reset', { token: rt, password: 'brand-new-pass' })).status, 200);
    assert.equal((await anon('POST', '/api/password/reset', { token: rt, password: 'brand-new-pass2' })).status, 400, 'reset token single-use');
    assert.equal((await carol('GET', '/api/me')).status, 401, 'old sessions revoked');
    assert.equal((await anon('POST', '/api/login', { username: 'carol', password: 'password123' })).status, 401);
    const carol2 = client(base);
    assert.equal((await carol2('POST', '/api/login', { username: 'carol', password: 'brand-new-pass' })).status, 200);
    assert.equal((await carol2('POST', '/api/me/password', { current: 'wrong', password: 'another-pass-1' })).status, 403);
    assert.equal((await carol2('POST', '/api/me/password', { current: 'brand-new-pass', password: 'another-pass-1' })).status, 200);
    assert.equal((await carol2('GET', '/api/me')).status, 200, 'current session kept');
    ok('password reset + change');

    // ---- blocking ----
    assert.equal((await bob('POST', '/api/blocks', { userId: carol.id })).status, 200);
    assert.equal((await bob('GET', '/api/friends')).friends.some((f) => f.username === 'carol'), false, 'block removes friendship');
    assert.equal((await carol2('POST', `/api/conversations/${bob.id}/messages`, { body: 'hey' })).status, 403);
    assert.equal((await carol2('POST', '/api/friend-requests', { userId: bob.id })).status, 404, 'blocked user cannot request');
    assert.equal((await carol2('GET', '/api/users/search?q=bob')).users.length, 0, 'hidden from blocked user');
    assert.equal((await bob('GET', '/api/users/search?q=carol')).users.length, 0, 'blocked hidden from blocker');
    assert.equal((await bob('GET', '/api/blocks')).blocked[0].username, 'carol');
    assert.equal((await bob('DELETE', `/api/blocks/${carol.id}`)).status, 200);
    assert.equal((await carol2('GET', '/api/users/search?q=bob')).users.length, 1);
    ok('blocking');

    // ---- reporting + admin ----
    assert.equal((await bob('POST', '/api/reports', { userId: alice.id, reason: 'nonsense' })).status, 400);
    assert.equal((await bob('POST', '/api/reports', { userId: bob.id, reason: 'spam' })).status, 400);
    assert.equal((await bob('POST', '/api/reports', { userId: alice.id, reason: 'harassment', details: 'rude', messageId: m2.message.id })).status, 201);
    assert.equal((await bob('GET', '/api/admin/reports')).status, 403, 'non-admin blocked');
    const rep = await alice('GET', '/api/admin/reports');
    assert.equal(rep.reports.length, 1);
    assert.equal(rep.reports[0].reported, 'alice');
    assert.ok(rep.reports[0].context.messages.length >= 2, 'evidence snapshot');
    // report carol so we can suspend her
    await alice('POST', '/api/reports', { userId: carol.id, reason: 'spam' });
    const open = (await alice('GET', '/api/admin/reports')).reports;
    const carolReport = open.find((r) => r.reported === 'carol');
    assert.equal((await alice('POST', `/api/admin/reports/${open.find((r) => r.reported === 'alice').id}/resolve`, { action: 'suspend' })).status, 400, 'admins protected');
    assert.equal((await alice('POST', `/api/admin/reports/${carolReport.id}/resolve`, { action: 'suspend', note: 'spam' })).status, 200);
    assert.equal((await carol2('GET', '/api/me')).status, 401, 'suspended user logged out');
    assert.equal((await anon('POST', '/api/login', { username: 'carol', password: 'another-pass-1' })).status, 403);
    assert.equal((await alice('GET', '/api/admin/reports?status=resolved')).reports.length, 1);
    assert.equal((await alice('POST', `/api/admin/users/${carol.id}/unsuspend`)).status, 200);
    assert.equal((await anon('POST', '/api/login', { username: 'carol', password: 'another-pass-1' })).status, 200);
    ok('reports, admin moderation, suspend / unsuspend');

    // ---- avatars ----
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    let fd = new FormData(); fd.append('avatar', new Blob([png], { type: 'image/png' }), 'a.png');
    const up = await alice('POST', '/api/me/avatar', fd);
    assert.match(up.user.avatar, /^\/avatars\/[a-f0-9]{32}\.png$/);
    assert.equal((await alice('GET', up.user.avatar, undefined, true)).status, 200);
    fd = new FormData(); fd.append('avatar', new Blob([Buffer.from('<script>alert(1)</script>padding')], { type: 'image/png' }), 'evil.png');
    assert.equal((await alice('POST', '/api/me/avatar', fd)).status, 400);
    fd = new FormData(); fd.append('avatar', new Blob([Buffer.concat([png, Buffer.alloc(2.5 * 1024 * 1024)])]), 'big.png');
    assert.equal((await alice('POST', '/api/me/avatar', fd)).status, 400);
    assert.equal((await alice('DELETE', '/api/me/avatar')).user.avatar, null);
    assert.equal((await alice('GET', up.user.avatar, undefined, true)).status, 404);
    ok('profile pictures');

    // ---- unfriend ----
    assert.equal((await alice('DELETE', `/api/friends/${bob.id}`)).status, 200);
    assert.equal((await alice('POST', `/api/conversations/${bob.id}/messages`, { body: 'x' })).status, 403);
    assert.equal((await bob('PATCH', `/api/messages/${m2.message.id}`, { body: 'edit after unfriend' })).status, 403);
    ok('unfriending blocks messaging');

    // ---- export, delete account ----
    await alice('POST', '/api/friend-requests', { userId: bob.id });
    await bob('POST', `/api/friend-requests/${(await bob('GET', '/api/friend-requests')).incoming[0].id}/accept`);
    const exp = await bob('GET', '/api/me/export');
    assert.equal(exp.account.username, 'bob_the_fish');
    assert.ok(exp.messages.length >= 3);
    assert.ok(exp.friends.some((f) => f.username === 'alice'));
    assert.ok(!JSON.stringify(exp).includes('password_hash'));
    assert.equal((await client(base)('GET', '/api/me/export')).status, 401);
    assert.equal((await bob('DELETE', '/api/me', { password: 'wrong' })).status, 403);
    assert.equal((await bob('DELETE', '/api/me', { password: 'password123' })).status, 200);
    assert.equal((await bob('GET', '/api/me')).status, 401);
    assert.equal((await anon('POST', '/api/login', { username: 'bob_the_fish', password: 'password123' })).status, 401);
    assert.equal((await alice('GET', '/api/friends')).friends.some((f) => f.username === 'bob_the_fish'), false);
    const reports = (await alice('GET', '/api/admin/reports?status=open')).reports;
    assert.ok(reports.length === 0 || reports.every((r) => r.reporter), 'reports survive deletion');
    ok('data export + account deletion');

    // ---- ops ----
    assert.equal((await anon('GET', '/healthz')).ok, true);
    const terms = await (await anon('GET', '/terms', undefined, true)).text();
    assert.match(terms, /Terms of Service/);
    assert.ok(!terms.includes('{{'), 'placeholders filled');
    assert.match(await (await anon('GET', '/privacy', undefined, true)).text(), /Privacy Policy/);
    assert.equal((await anon('GET', '/', undefined, true)).status, 200);
    const bdir = fs.mkdtempSync(path.join(os.tmpdir(), 'fishbk-'));
    const { DatabaseSync } = require('node:sqlite');
    const dbc = new DatabaseSync(path.join(process.env.DATA_DIR, 'fishmessaging.db'));
    const out = runBackup(dbc, { dataDir: process.env.DATA_DIR, backupDir: bdir, keep: 1 });
    runBackup(dbc, { dataDir: process.env.DATA_DIR, backupDir: bdir, keep: 1 });
    assert.equal(fs.readdirSync(bdir).length, 1, 'old backups pruned');
    const bk = new DatabaseSync(path.join(bdir, fs.readdirSync(bdir)[0], 'fishmessaging.db'));
    assert.ok(bk.prepare('SELECT COUNT(*) AS c FROM users').get().c >= 3, 'backup contains data');
    fs.rmSync(bdir, { recursive: true, force: true });
    ok('health check, legal pages, backups');

    console.log(`\nAll ${n} test groups passed.`);
  } catch (e) {
    console.error('\nFAILED:', e);
    process.exitCode = 1;
  } finally {
    server.closeAllConnections?.();
    server.close();
    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
    setTimeout(() => process.exit(), 100);
  }
})();
