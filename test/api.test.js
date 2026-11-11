'use strict';
// End-to-end API test. Run with: npm test
const os = require('os');
const path = require('path');
const fs = require('fs');
const assert = require('assert');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-'));
const app = require('../server');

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

(async () => {
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const alice = client(base), bob = client(base), carol = client(base), anon = client(base);
  let n = 0;
  const ok = (name) => console.log(`  ok ${++n} - ${name}`);

  try {
    // accounts
    assert.equal((await anon('POST', '/api/signup', { username: 'a!', password: 'longenough' })).status, 400);
    assert.equal((await anon('POST', '/api/signup', { username: 'alice', password: 'short' })).status, 400);
    assert.equal((await alice('POST', '/api/signup', { username: 'alice', password: 'password123' })).status, 201);
    assert.equal((await anon('POST', '/api/signup', { username: 'ALICE', password: 'password123' })).status, 409);
    const b = await bob('POST', '/api/signup', { username: 'bob_the_fish', password: 'password123' });
    const c = await carol('POST', '/api/signup', { username: 'carol', password: 'password123' });
    assert.equal(b.status, 201);
    assert.equal((await anon('POST', '/api/login', { username: 'alice', password: 'wrong' })).status, 401);
    assert.equal((await anon('GET', '/api/me')).status, 401);
    assert.equal((await alice('GET', '/api/me')).user.username, 'alice');
    ok('signup / login / sessions');

    // search
    const s = await alice('GET', '/api/users/search?q=FISH');
    assert.equal(s.users.length, 1);
    assert.equal(s.users[0].username, 'bob_the_fish');
    assert.equal(s.users[0].relation, 'none');
    assert.equal((await alice('GET', '/api/users/search?q=%25')).users.length, 0, 'wildcards are escaped');
    assert.ok(!(await alice('GET', '/api/users/search?q=alice')).users.length, 'self excluded');
    assert.ok(!JSON.stringify(s).includes('password'));
    ok('username search (case-insensitive, partial, safe)');

    // cannot message before friendship
    assert.equal((await alice('POST', `/api/conversations/${b.user.id}/messages`, { body: 'hi' })).status, 403);
    ok('non-friends cannot message');

    // friend requests
    assert.equal((await alice('POST', '/api/friend-requests', { userId: b.user.id })).status, 201);
    assert.equal((await alice('POST', '/api/friend-requests', { userId: b.user.id })).status, 409);
    assert.equal((await alice('POST', '/api/friend-requests', { userId: 999 })).status, 404);
    const reqs = await bob('GET', '/api/friend-requests');
    assert.equal(reqs.incoming.length, 1);
    assert.equal((await alice('GET', '/api/users/search?q=bob')).users[0].relation, 'sent');
    assert.equal((await carol('POST', `/api/friend-requests/${reqs.incoming[0].id}/accept`)).status, 404, 'only recipient can accept');
    assert.equal((await bob('POST', `/api/friend-requests/${reqs.incoming[0].id}/accept`)).status, 200);
    assert.equal((await alice('GET', '/api/friends')).friends[0].username, 'bob_the_fish');
    ok('friend requests send / accept');

    // carol <-> bob: decline flow and mutual auto-accept
    await carol('POST', '/api/friend-requests', { userId: b.user.id });
    const cr = await bob('GET', '/api/friend-requests');
    assert.equal((await bob('DELETE', `/api/friend-requests/${cr.incoming[0].id}`)).status, 200);
    assert.equal((await bob('GET', '/api/friend-requests')).incoming.length, 0);
    await carol('POST', '/api/friend-requests', { userId: b.user.id });
    assert.equal((await bob('POST', '/api/friend-requests', { userId: c.user.id })).status, 200, 'mutual request auto-accepts');
    ok('decline + mutual auto-accept');

    // messaging
    const m1 = await alice('POST', `/api/conversations/${b.user.id}/messages`, { body: 'Hello Bob' });
    assert.equal(m1.status, 201);
    assert.equal((await alice('POST', `/api/conversations/${b.user.id}/messages`, { body: '   ' })).status, 400);
    assert.equal((await alice('POST', `/api/conversations/${b.user.id}/messages`, { body: 'x'.repeat(4001) })).status, 400);
    assert.equal((await bob('GET', '/api/friends')).friends.find((f) => f.username === 'alice').unread, 1);

    // unread until bob opens it
    let aliceView = await alice('GET', `/api/conversations/${b.user.id}/messages`);
    assert.equal(aliceView.messages[0].readAt, null);
    assert.equal(aliceView.lastSentId, m1.message.id);
    ok('send messages + unread counts');

    await bob('GET', `/api/conversations/1/messages`);
    aliceView = await alice('GET', `/api/conversations/${b.user.id}/messages`);
    assert.ok(aliceView.messages[0].readAt, 'read receipt set after bob opens');
    assert.equal((await bob('GET', '/api/friends')).friends.find((f) => f.username === 'alice').unread, 0);
    // senders never see read state of the other party's messages being flipped by their own fetch
    const m2 = await bob('POST', `/api/conversations/1/messages`, { body: 'Hi Alice' });
    assert.equal((await alice('GET', `/api/conversations/${b.user.id}/messages`)).messages.at(-1).readAt, null);
    ok('read receipts');

    // privacy: carol can't see alice<->bob
    const cv = await carol('GET', `/api/conversations/1/messages`);
    assert.equal(cv.status, 403);
    assert.equal((await carol('PATCH', `/api/messages/${m1.message.id}`, { body: 'hax' })).status, 404);
    assert.equal((await bob('PATCH', `/api/messages/${m1.message.id}`, { body: 'hax' })).status, 404, 'cannot edit others');
    assert.equal((await bob('DELETE', `/api/messages/${m1.message.id}`)).status, 404, 'cannot delete others');
    ok('conversation privacy');

    // edit + delete
    const ed = await alice('PATCH', `/api/messages/${m1.message.id}`, { body: 'Hello Bob!!' });
    assert.equal(ed.message.body, 'Hello Bob!!');
    assert.ok(ed.message.editedAt);
    assert.equal((await bob('GET', '/api/conversations/1/messages')).messages[0].body, 'Hello Bob!!');
    const del = await alice('DELETE', `/api/messages/${m1.message.id}`);
    assert.equal(del.message.deleted, true);
    assert.equal(del.message.body, '');
    const afterDel = await bob('GET', '/api/conversations/1/messages');
    assert.equal(afterDel.messages[0].deleted, true);
    assert.equal(afterDel.messages[0].body, '', 'content not leaked');
    assert.equal((await alice('PATCH', `/api/messages/${m1.message.id}`, { body: 'again' })).status, 410);
    ok('edit + delete');

    // log persisted: row still exists
    assert.equal(afterDel.messages.length, 2);
    ok('message log saved');

    // avatars
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    let fd = new FormData(); fd.append('avatar', new Blob([png], { type: 'image/png' }), 'a.png');
    const up = await alice('POST', '/api/me/avatar', fd);
    assert.equal(up.status, 200);
    assert.match(up.user.avatar, /^\/avatars\/[a-f0-9]{32}\.png$/);
    const img = await alice('GET', up.user.avatar, undefined, true);
    assert.equal(img.status, 200);
    assert.equal(Buffer.from(await img.arrayBuffer()).length, png.length);
    assert.equal((await bob('GET', '/api/friends')).friends.find((f) => f.username === 'alice').avatar, up.user.avatar);
    fd = new FormData(); fd.append('avatar', new Blob([Buffer.from('<script>alert(1)</script>padding')], { type: 'image/png' }), 'evil.png');
    assert.equal((await alice('POST', '/api/me/avatar', fd)).status, 400, 'non-image rejected');
    fd = new FormData(); fd.append('avatar', new Blob([Buffer.concat([png, Buffer.alloc(2.5 * 1024 * 1024)])]), 'big.png');
    assert.equal((await alice('POST', '/api/me/avatar', fd)).status, 400, 'oversize rejected');
    assert.equal((await anon('POST', '/api/me/avatar', new FormData())).status, 401);
    const del2 = await alice('DELETE', '/api/me/avatar');
    assert.equal(del2.user.avatar, null);
    assert.equal((await alice('GET', up.user.avatar, undefined, true)).status, 404, 'old file removed');
    ok('profile pictures upload / validate / remove');

    // unfriend blocks messaging
    assert.equal((await alice('DELETE', '/api/friends/2')).status, 200);
    assert.equal((await alice('POST', '/api/conversations/2/messages', { body: 'x' })).status, 403);
    assert.equal((await bob('PATCH', `/api/messages/${m2.message.id}`, { body: 'edit after unfriend' })).status, 403);
    ok('unfriending blocks messaging');

    // logout
    await alice('POST', '/api/logout');
    assert.equal((await alice('GET', '/api/me')).status, 401);
    ok('logout');

    // static
    assert.equal((await anon('GET', '/', undefined, true)).status, 200);
    console.log(`\nAll ${n} test groups passed.`);
  } catch (e) {
    console.error('\nFAILED:', e);
    process.exitCode = 1;
  } finally {
    server.close();
    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
    setTimeout(() => process.exit(), 100);
  }
})();
