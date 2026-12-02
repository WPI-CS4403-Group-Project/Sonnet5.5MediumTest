'use strict';
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const sharp = require('sharp');
const bcrypt = require('bcryptjs');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const AVATAR_DIR = path.join(DATA_DIR, 'avatars');
const SESSION_DAYS = 30;
const MAX_MESSAGE_LEN = 4000;
fs.mkdirSync(AVATAR_DIR, { recursive: true });

// ---------- Database ----------
const db = new DatabaseSync(path.join(DATA_DIR, 'fishmessaging.db'));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  avatar TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS friend_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  UNIQUE(from_id, to_id)
);
CREATE TABLE IF NOT EXISTS friendships (
  user_a INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_b INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_a, user_b),
  CHECK (user_a < user_b)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  edited_at INTEGER,
  deleted_at INTEGER,
  read_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages(sender_id, recipient_id, id);
CREATE INDEX IF NOT EXISTS idx_messages_unread ON messages(recipient_id, read_at);
`);

const q = {
  userByName: db.prepare('SELECT * FROM users WHERE username = ?'),
  userById: db.prepare('SELECT * FROM users WHERE id = ?'),
  insertUser: db.prepare('INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)'),
  setAvatar: db.prepare('UPDATE users SET avatar = ? WHERE id = ?'),
  insertSession: db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)'),
  sessionUser: db.prepare(
    'SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?'),
  deleteSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
  purgeSessions: db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),
  search: db.prepare(
    "SELECT id, username, avatar FROM users WHERE username LIKE ? ESCAPE '\\' AND id != ? ORDER BY username LIMIT 20"),
  areFriends: db.prepare('SELECT 1 FROM friendships WHERE user_a = ? AND user_b = ?'),
  addFriendship: db.prepare('INSERT OR IGNORE INTO friendships (user_a, user_b, created_at) VALUES (?, ?, ?)'),
  removeFriendship: db.prepare('DELETE FROM friendships WHERE user_a = ? AND user_b = ?'),
  friendsOf: db.prepare(`
    SELECT u.id, u.username, u.avatar,
      (SELECT COUNT(*) FROM messages m WHERE m.sender_id = u.id AND m.recipient_id = @me
         AND m.read_at IS NULL AND m.deleted_at IS NULL) AS unread,
      (SELECT MAX(id) FROM messages m WHERE (m.sender_id = u.id AND m.recipient_id = @me)
         OR (m.sender_id = @me AND m.recipient_id = u.id)) AS last_id
    FROM friendships f
    JOIN users u ON u.id = CASE WHEN f.user_a = @me THEN f.user_b ELSE f.user_a END
    WHERE f.user_a = @me OR f.user_b = @me
    ORDER BY last_id IS NULL, last_id DESC, u.username`),
  incoming: db.prepare(`SELECT r.id, r.created_at, u.id AS user_id, u.username, u.avatar
    FROM friend_requests r JOIN users u ON u.id = r.from_id WHERE r.to_id = ? ORDER BY r.id DESC`),
  outgoing: db.prepare(`SELECT r.id, r.created_at, u.id AS user_id, u.username, u.avatar
    FROM friend_requests r JOIN users u ON u.id = r.to_id WHERE r.from_id = ? ORDER BY r.id DESC`),
  requestBetween: db.prepare('SELECT * FROM friend_requests WHERE from_id = ? AND to_id = ?'),
  requestById: db.prepare('SELECT * FROM friend_requests WHERE id = ?'),
  insertRequest: db.prepare('INSERT INTO friend_requests (from_id, to_id, created_at) VALUES (?, ?, ?)'),
  deleteRequest: db.prepare('DELETE FROM friend_requests WHERE id = ?'),
  messagesBetween: db.prepare(`SELECT * FROM (
      SELECT * FROM messages
      WHERE ((sender_id = @a AND recipient_id = @b) OR (sender_id = @b AND recipient_id = @a))
      ORDER BY id DESC LIMIT @limit) ORDER BY id ASC`),
  messagesBefore: db.prepare(`SELECT * FROM (
      SELECT * FROM messages
      WHERE ((sender_id = @a AND recipient_id = @b) OR (sender_id = @b AND recipient_id = @a)) AND id < @before
      ORDER BY id DESC LIMIT @limit) ORDER BY id ASC`),
  markRead: db.prepare(`UPDATE messages SET read_at = ? WHERE sender_id = ? AND recipient_id = ?
    AND read_at IS NULL`),
  insertMessage: db.prepare(
    'INSERT INTO messages (sender_id, recipient_id, body, created_at) VALUES (?, ?, ?, ?)'),
  messageById: db.prepare('SELECT * FROM messages WHERE id = ?'),
  editMessage: db.prepare('UPDATE messages SET body = ?, edited_at = ? WHERE id = ?'),
  deleteMessage: db.prepare("UPDATE messages SET body = '', deleted_at = ? WHERE id = ?"),
  lastSentMessage: db.prepare(
    'SELECT id FROM messages WHERE sender_id = ? AND recipient_id = ? ORDER BY id DESC LIMIT 1'),
};

// ---------- Helpers ----------
const now = () => Date.now();
const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');
const pair = (x, y) => (x < y ? [x, y] : [y, x]);
const areFriends = (x, y) => !!q.areFriends.get(...pair(x, y));
const avatarUrl = (u) => (u.avatar ? `/avatars/${u.avatar}` : null);
const publicUser = (u) => ({ id: u.id, username: u.username, avatar: avatarUrl(u) });
const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function startSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = now() + SESSION_DAYS * 86400000;
  q.insertSession.run(hashToken(token), userId, expires);
  res.cookie('fish_session', token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: SESSION_DAYS * 86400000,
    path: '/',
  });
}

function serializeMessage(m, viewerId) {
  const mine = m.sender_id === viewerId;
  return {
    id: m.id,
    mine,
    body: m.deleted_at ? '' : m.body,
    createdAt: m.created_at,
    editedAt: m.edited_at,
    deleted: !!m.deleted_at,
    readAt: mine ? m.read_at : null,
  };
}

const httpError = (status, message) => Object.assign(new Error(message), { status });

// ---------- App ----------
const app = express();
app.set('trust proxy', 1);
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      imgSrc: ["'self'", 'data:', 'blob:'],
      styleSrc: ["'self'", "'unsafe-inline'"],
      scriptSrc: ["'self'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
    },
  },
}));
app.use(express.json({ limit: '32kb' }));

// Auth middleware
app.use((req, _res, next) => {
  const token = parseCookies(req.headers.cookie).fish_session;
  req.user = token ? q.sessionUser.get(hashToken(token), now()) || null : null;
  next();
});
const requireAuth = (req, _res, next) => (req.user ? next() : next(httpError(401, 'Please log in.')));

// Same-origin check for state-changing requests (CSRF defence in depth)
app.use('/api', (req, _res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.headers.origin;
  if (origin && new URL(origin).host !== req.headers.host) return next(httpError(403, 'Bad origin.'));
  next();
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many attempts. Try again later.' },
});
const apiLimiter = rateLimit({ windowMs: 60 * 1000, limit: 600, standardHeaders: true, legacyHeaders: false });
app.use('/api', apiLimiter);

// ---------- Auth ----------
app.post('/api/signup', authLimiter, (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  if (!USERNAME_RE.test(username)) throw httpError(400, 'Username must be 3-20 letters, numbers or underscores.');
  if (password.length < 8 || password.length > 72) throw httpError(400, 'Password must be 8-72 characters.');
  if (q.userByName.get(username)) throw httpError(409, 'That username is taken.');
  const hash = bcrypt.hashSync(password, 12);
  const { lastInsertRowid } = q.insertUser.run(username, hash, now());
  startSession(res, Number(lastInsertRowid));
  res.status(201).json({ user: publicUser(q.userById.get(lastInsertRowid)) });
});

app.post('/api/login', authLimiter, (req, res) => {
  const user = q.userByName.get(String(req.body.username || '').trim());
  const ok = user && bcrypt.compareSync(String(req.body.password || ''), user.password_hash);
  if (!ok) throw httpError(401, 'Incorrect username or password.');
  startSession(res, user.id);
  res.json({ user: publicUser(user) });
});

app.post('/api/logout', (req, res) => {
  const token = parseCookies(req.headers.cookie).fish_session;
  if (token) q.deleteSession.run(hashToken(token));
  res.clearCookie('fish_session', { path: '/' });
  res.json({ ok: true });
});

app.get('/api/me', requireAuth, (req, res) => res.json({ user: publicUser(req.user) }));

// ---------- Avatars ----------
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 1 } });

function detectImage(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.subarray(0, 4).toString('latin1') === 'GIF8') return 'gif';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

function removeAvatarFile(name) {
  if (name && /^[a-f0-9]{32}\.(jpg|png|gif|webp)$/.test(name)) fs.rmSync(path.join(AVATAR_DIR, name), { force: true });
}

app.post('/api/me/avatar', requireAuth, upload.single('avatar'), async (req, res) => {
  if (!req.file) throw httpError(400, 'Choose an image to upload.');
  // Re-encode the upload instead of storing it verbatim. Decoding to raw pixels and
  // encoding a fresh file drops all embedded metadata (EXIF/GPS, camera model, etc.);
  // limitInputPixels rejects decompression bombs; a decode failure rejects non-images.
  let output;
  try {
    output = await sharp(req.file.buffer, { limitInputPixels: 25_000_000 })
      .rotate()
      .resize(256, 256, { fit: 'cover' })
      .webp({ quality: 82 })
      .toBuffer();
  } catch {
    throw httpError(400, 'Only valid JPG, PNG, GIF or WebP images are allowed.');
  }
  const name = `${crypto.randomBytes(16).toString('hex')}.webp`;
  fs.writeFileSync(path.join(AVATAR_DIR, name), output);
  removeAvatarFile(req.user.avatar);
  q.setAvatar.run(name, req.user.id);
  res.json({ user: publicUser(q.userById.get(req.user.id)) });
});

app.delete('/api/me/avatar', requireAuth, (req, res) => {
  removeAvatarFile(req.user.avatar);
  q.setAvatar.run(null, req.user.id);
  res.json({ user: publicUser(q.userById.get(req.user.id)) });
});

app.use('/avatars', express.static(AVATAR_DIR, {
  maxAge: '7d', immutable: true, index: false, dotfiles: 'deny',
  setHeaders: (res) => res.setHeader('X-Content-Type-Options', 'nosniff'),
}));

// ---------- Search & friends ----------
app.get('/api/users/search', requireAuth, (req, res) => {
  const term = String(req.query.q || '').trim().slice(0, 20);
  if (!term) return res.json({ users: [] });
  const like = `%${term.replace(/[\\%_]/g, '\\$&')}%`;
  const users = q.search.all(like, req.user.id).map((u) => {
    let relation = 'none';
    if (areFriends(req.user.id, u.id)) relation = 'friends';
    else if (q.requestBetween.get(req.user.id, u.id)) relation = 'sent';
    else if (q.requestBetween.get(u.id, req.user.id)) relation = 'received';
    return { ...publicUser(u), relation };
  });
  res.json({ users });
});

app.get('/api/friends', requireAuth, (req, res) => {
  const friends = q.friendsOf.all({ me: req.user.id }).map((f) => ({
    id: f.id, username: f.username, avatar: avatarUrl(f), unread: f.unread,
  }));
  res.json({ friends });
});

app.get('/api/friend-requests', requireAuth, (req, res) => {
  const map = (r) => ({
    id: r.id, createdAt: r.created_at,
    user: { id: r.user_id, username: r.username, avatar: r.avatar ? `/avatars/${r.avatar}` : null },
  });
  res.json({
    incoming: q.incoming.all(req.user.id).map(map),
    outgoing: q.outgoing.all(req.user.id).map(map),
  });
});

app.post('/api/friend-requests', requireAuth, (req, res) => {
  const target = q.userById.get(Number(req.body.userId));
  if (!target) throw httpError(404, 'User not found.');
  if (target.id === req.user.id) throw httpError(400, "You can't add yourself.");
  if (areFriends(req.user.id, target.id)) throw httpError(409, 'You are already friends.');
  const reverse = q.requestBetween.get(target.id, req.user.id);
  if (reverse) { // they already asked us: accept
    q.deleteRequest.run(reverse.id);
    q.addFriendship.run(...pair(req.user.id, target.id), now());
    return res.json({ status: 'friends' });
  }
  if (q.requestBetween.get(req.user.id, target.id)) throw httpError(409, 'Request already sent.');
  q.insertRequest.run(req.user.id, target.id, now());
  res.status(201).json({ status: 'sent' });
});

app.post('/api/friend-requests/:id/accept', requireAuth, (req, res) => {
  const r = q.requestById.get(Number(req.params.id));
  if (!r || r.to_id !== req.user.id) throw httpError(404, 'Request not found.');
  q.deleteRequest.run(r.id);
  q.addFriendship.run(...pair(r.from_id, r.to_id), now());
  res.json({ ok: true });
});

// Decline (recipient) or cancel (sender)
app.delete('/api/friend-requests/:id', requireAuth, (req, res) => {
  const r = q.requestById.get(Number(req.params.id));
  if (!r || (r.to_id !== req.user.id && r.from_id !== req.user.id)) throw httpError(404, 'Request not found.');
  q.deleteRequest.run(r.id);
  res.json({ ok: true });
});

app.delete('/api/friends/:id', requireAuth, (req, res) => {
  q.removeFriendship.run(...pair(req.user.id, Number(req.params.id)));
  res.json({ ok: true });
});

// ---------- Messages ----------
// Each conversation is strictly one-to-one: a message has exactly one recipient and
// there is no group/broadcast endpoint.
function requireFriend(req) {
  const other = q.userById.get(Number(req.params.userId));
  if (!other) throw httpError(404, 'User not found.');
  if (!areFriends(req.user.id, other.id)) throw httpError(403, 'You can only message friends.');
  return other;
}

app.get('/api/conversations/:userId/messages', requireAuth, (req, res) => {
  const other = requireFriend(req);
  const me = req.user.id;
  // Opening/polling the conversation marks the other person's messages as read.
  q.markRead.run(now(), other.id, me);
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 200);
  const before = Number(req.query.before) || 0;
  const rows = before
    ? q.messagesBefore.all({ a: me, b: other.id, before, limit })
    : q.messagesBetween.all({ a: me, b: other.id, limit });
  const last = q.lastSentMessage.get(me, other.id);
  res.json({
    with: publicUser(other),
    messages: rows.map((m) => serializeMessage(m, me)),
    lastSentId: last ? last.id : null,
  });
});

app.post('/api/conversations/:userId/messages', requireAuth, (req, res) => {
  const other = requireFriend(req);
  const body = String(req.body.body ?? '').trim();
  if (!body) throw httpError(400, 'Message is empty.');
  if (body.length > MAX_MESSAGE_LEN) throw httpError(400, `Messages are limited to ${MAX_MESSAGE_LEN} characters.`);
  const { lastInsertRowid } = q.insertMessage.run(req.user.id, other.id, body, now());
  res.status(201).json({ message: serializeMessage(q.messageById.get(lastInsertRowid), req.user.id) });
});

function ownMessage(req) {
  const m = q.messageById.get(Number(req.params.id));
  if (!m || m.sender_id !== req.user.id) throw httpError(404, 'Message not found.');
  if (m.deleted_at) throw httpError(410, 'Message was deleted.');
  if (!areFriends(m.sender_id, m.recipient_id)) throw httpError(403, 'You are no longer friends.');
  return m;
}

app.patch('/api/messages/:id', requireAuth, (req, res) => {
  const m = ownMessage(req);
  const body = String(req.body.body ?? '').trim();
  if (!body) throw httpError(400, 'Message is empty.');
  if (body.length > MAX_MESSAGE_LEN) throw httpError(400, `Messages are limited to ${MAX_MESSAGE_LEN} characters.`);
  if (body !== m.body) q.editMessage.run(body, now(), m.id);
  res.json({ message: serializeMessage(q.messageById.get(m.id), req.user.id) });
});

app.delete('/api/messages/:id', requireAuth, (req, res) => {
  const m = ownMessage(req);
  q.deleteMessage.run(now(), m.id);
  res.json({ message: serializeMessage(q.messageById.get(m.id), req.user.id) });
});

// ---------- Static & errors ----------
app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html' }));
app.use('/api', (_req, _res, next) => next(httpError(404, 'Not found.')));

app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) {
    const msg = err.code === 'LIMIT_FILE_SIZE' ? 'Image must be 2 MB or smaller.' : 'Upload failed.';
    return res.status(400).json({ error: msg });
  }
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Bad request.' });
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? 'Something went wrong.' : err.message });
});

setInterval(() => q.purgeSessions.run(now()), 60 * 60 * 1000).unref();

if (require.main === module) {
  app.listen(PORT, () => console.log(`FishMessaging running at http://localhost:${PORT}`));
}
module.exports = app;
