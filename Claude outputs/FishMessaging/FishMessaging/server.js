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
const { createMailer } = require('./lib/mailer');
const { runBackup } = require('./lib/backup');

// ---------- Config ----------
const PORT = process.env.PORT || 3000;
const PROD = process.env.NODE_ENV === 'production';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const AVATAR_DIR = path.join(DATA_DIR, 'avatars');
const BACKUP_DIR = process.env.BACKUP_DIR || '';
const APP_URL = (process.env.APP_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
const COMPANY_NAME = process.env.COMPANY_NAME || 'FishMessaging';
const CONTACT_EMAIL = process.env.CONTACT_EMAIL || 'support@example.com';
const LEGAL_REVIEWED = process.env.LEGAL_REVIEWED === 'true';
const ADMINS = new Set((process.env.ADMIN_USERNAMES || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
const AUTH_LIMIT = Number(process.env.RATE_LIMIT_AUTH || 30);
const SESSION_DAYS = 30;
const MAX_MESSAGE_LEN = 4000;
const REPORT_REASONS = ['spam', 'harassment', 'inappropriate', 'impersonation', 'other'];

if (PROD && !process.env.APP_URL) throw new Error('APP_URL must be set when NODE_ENV=production (e.g. https://chat.example.com).');
fs.mkdirSync(AVATAR_DIR, { recursive: true });
const mailer = createMailer();
if (PROD && !mailer.configured) console.warn('WARNING: SMTP_HOST is not set. Verification and password-reset emails cannot be delivered.');

// ---------- Database ----------
const db = new DatabaseSync(path.join(DATA_DIR, 'fishmessaging.db'));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  email TEXT COLLATE NOCASE,
  email_verified_at INTEGER,
  password_hash TEXT NOT NULL,
  avatar TEXT,
  terms_accepted_at INTEGER,
  suspended_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS email_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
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
CREATE TABLE IF NOT EXISTS blocks (
  blocker_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (blocker_id, blocked_id)
);
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reporter_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reported_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reporter_username TEXT NOT NULL,
  reported_username TEXT NOT NULL,
  reason TEXT NOT NULL,
  details TEXT,
  context TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  resolution TEXT,
  resolved_by TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages(sender_id, recipient_id, id);
CREATE INDEX IF NOT EXISTS idx_messages_unread ON messages(recipient_id, read_at);
CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status, id);
`);
// Upgrade databases created by the first version of the app.
const userCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
for (const [col, type] of [['email', 'TEXT COLLATE NOCASE'], ['email_verified_at', 'INTEGER'],
  ['terms_accepted_at', 'INTEGER'], ['suspended_at', 'INTEGER']]) {
  if (!userCols.includes(col)) db.exec(`ALTER TABLE users ADD COLUMN ${col} ${type}`);
}
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email COLLATE NOCASE)');

const q = {
  userByName: db.prepare('SELECT * FROM users WHERE username = ?'),
  userByEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
  userById: db.prepare('SELECT * FROM users WHERE id = ?'),
  insertUser: db.prepare(
    'INSERT INTO users (username, email, password_hash, terms_accepted_at, created_at) VALUES (?, ?, ?, ?, ?)'),
  setAvatar: db.prepare('UPDATE users SET avatar = ? WHERE id = ?'),
  setEmail: db.prepare('UPDATE users SET email = ?, email_verified_at = NULL WHERE id = ?'),
  verifyEmail: db.prepare('UPDATE users SET email_verified_at = ? WHERE id = ?'),
  setPassword: db.prepare('UPDATE users SET password_hash = ? WHERE id = ?'),
  deleteUser: db.prepare('DELETE FROM users WHERE id = ?'),
  suspend: db.prepare('UPDATE users SET suspended_at = ? WHERE id = ?'),
  insertSession: db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)'),
  sessionUser: db.prepare(
    'SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?'),
  deleteSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
  deleteUserSessions: db.prepare('DELETE FROM sessions WHERE user_id = ?'),
  deleteOtherSessions: db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?'),
  purgeSessions: db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),
  purgeTokens: db.prepare('DELETE FROM email_tokens WHERE expires_at <= ?'),
  clearTokens: db.prepare('DELETE FROM email_tokens WHERE user_id = ? AND kind = ?'),
  insertToken: db.prepare('INSERT INTO email_tokens (token_hash, user_id, kind, expires_at) VALUES (?, ?, ?, ?)'),
  findToken: db.prepare('SELECT * FROM email_tokens WHERE token_hash = ? AND kind = ? AND expires_at > ?'),
  deleteToken: db.prepare('DELETE FROM email_tokens WHERE token_hash = ?'),
  search: db.prepare(`
    SELECT id, username, avatar FROM users
    WHERE username LIKE @like ESCAPE '\\' AND id != @me AND suspended_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = @me AND b.blocked_id = users.id)
                                                  OR (b.blocker_id = users.id AND b.blocked_id = @me))
    ORDER BY username LIMIT 20`),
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
  deleteRequestsBetween: db.prepare(
    'DELETE FROM friend_requests WHERE (from_id = @a AND to_id = @b) OR (from_id = @b AND to_id = @a)'),
  messagesBetween: db.prepare(`SELECT * FROM (
      SELECT * FROM messages
      WHERE ((sender_id = @a AND recipient_id = @b) OR (sender_id = @b AND recipient_id = @a))
      ORDER BY id DESC LIMIT @limit) ORDER BY id ASC`),
  messagesBefore: db.prepare(`SELECT * FROM (
      SELECT * FROM messages
      WHERE ((sender_id = @a AND recipient_id = @b) OR (sender_id = @b AND recipient_id = @a)) AND id < @before
      ORDER BY id DESC LIMIT @limit) ORDER BY id ASC`),
  markRead: db.prepare(`UPDATE messages SET read_at = ? WHERE sender_id = ? AND recipient_id = ?
    AND read_at IS NULL AND deleted_at IS NULL`),
  insertMessage: db.prepare(
    'INSERT INTO messages (sender_id, recipient_id, body, created_at) VALUES (?, ?, ?, ?)'),
  messageById: db.prepare('SELECT * FROM messages WHERE id = ?'),
  editMessage: db.prepare('UPDATE messages SET body = ?, edited_at = ? WHERE id = ?'),
  deleteMessage: db.prepare("UPDATE messages SET body = '', deleted_at = ? WHERE id = ?"),
  lastSentMessage: db.prepare(
    'SELECT id FROM messages WHERE sender_id = ? AND recipient_id = ? ORDER BY id DESC LIMIT 1'),
  exportMessages: db.prepare(`SELECT m.*, s.username AS sender, r.username AS recipient FROM messages m
    JOIN users s ON s.id = m.sender_id JOIN users r ON r.id = m.recipient_id
    WHERE m.sender_id = ? OR m.recipient_id = ? ORDER BY m.id`),
  exportFriends: db.prepare(`SELECT u.username, f.created_at FROM friendships f
    JOIN users u ON u.id = CASE WHEN f.user_a = @me THEN f.user_b ELSE f.user_a END
    WHERE f.user_a = @me OR f.user_b = @me`),
  insertBlock: db.prepare('INSERT OR IGNORE INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)'),
  deleteBlock: db.prepare('DELETE FROM blocks WHERE blocker_id = ? AND blocked_id = ?'),
  blockedList: db.prepare(`SELECT u.id, u.username, u.avatar, b.created_at FROM blocks b
    JOIN users u ON u.id = b.blocked_id WHERE b.blocker_id = ? ORDER BY u.username`),
  blockedEitherWay: db.prepare(
    'SELECT 1 FROM blocks WHERE (blocker_id = @a AND blocked_id = @b) OR (blocker_id = @b AND blocked_id = @a)'),
  insertReport: db.prepare(`INSERT INTO reports
    (reporter_id, reported_id, reporter_username, reported_username, reason, details, context, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
  reportsByStatus: db.prepare(`SELECT r.*, u.suspended_at AS reported_suspended FROM reports r
    LEFT JOIN users u ON u.id = r.reported_id WHERE r.status = ? ORDER BY r.id DESC LIMIT 100`),
  reportById: db.prepare('SELECT * FROM reports WHERE id = ?'),
  resolveReport: db.prepare(
    "UPDATE reports SET status = 'resolved', resolution = ?, resolved_by = ?, resolved_at = ? WHERE id = ?"),
};

// ---------- Helpers ----------
const now = () => Date.now();
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const pair = (x, y) => (x < y ? [x, y] : [y, x]);
const areFriends = (x, y) => !!q.areFriends.get(...pair(x, y));
const isBlocked = (x, y) => !!q.blockedEitherWay.get({ a: x, b: y });
const avatarUrl = (u) => (u.avatar ? `/avatars/${u.avatar}` : null);
const publicUser = (u) => ({ id: u.id, username: u.username, avatar: avatarUrl(u) });
const isAdmin = (u) => ADMINS.has(u.username.toLowerCase()) && !!u.email_verified_at;
const selfUser = (u) => ({
  ...publicUser(u), email: u.email, emailVerified: !!u.email_verified_at, isAdmin: isAdmin(u),
});
const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/;
const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const validPassword = (p) => typeof p === 'string' && p.length >= 8 && Buffer.byteLength(p) <= 72;
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12);

function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}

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
  q.insertSession.run(sha(token), userId, now() + SESSION_DAYS * 86400000);
  res.cookie('fish_session', token, {
    httpOnly: true, sameSite: 'lax', secure: PROD, maxAge: SESSION_DAYS * 86400000, path: '/',
  });
}

function makeToken(userId, kind, ttlMs) {
  const token = crypto.randomBytes(32).toString('hex');
  q.clearTokens.run(userId, kind);
  q.insertToken.run(sha(token), userId, kind, now() + ttlMs);
  return token;
}
function consumeToken(token, kind) {
  const row = q.findToken.get(sha(String(token || '')), kind, now());
  if (!row) return null;
  q.deleteToken.run(row.token_hash);
  return row.user_id;
}

function sendVerification(user) {
  const token = makeToken(user.id, 'verify', 24 * 3600e3);
  return mailer.send({
    to: user.email,
    subject: `Verify your ${COMPANY_NAME} email`,
    text: `Hi ${user.username},\n\nConfirm your email address to start using ${COMPANY_NAME}:\n${APP_URL}/?verify=${token}\n\n` +
      'This link expires in 24 hours. If you did not create this account, you can ignore this email.\n',
  }).catch((e) => console.error('Failed to send verification email:', e.message));
}
function sendReset(user) {
  const token = makeToken(user.id, 'reset', 3600e3);
  return mailer.send({
    to: user.email,
    subject: `Reset your ${COMPANY_NAME} password`,
    text: `Hi ${user.username},\n\nReset your password using this link (valid for 1 hour):\n${APP_URL}/?reset=${token}\n\n` +
      'If you did not request this, you can ignore this email; your password has not changed.\n',
  }).catch((e) => console.error('Failed to send reset email:', e.message));
}

function serializeMessage(m, viewerId) {
  const mine = m.sender_id === viewerId;
  return {
    id: m.id, mine, body: m.deleted_at ? '' : m.body, createdAt: m.created_at,
    editedAt: m.edited_at, deleted: !!m.deleted_at, readAt: mine ? m.read_at : null,
  };
}

// ---------- Real-time (server-sent events) ----------
const streams = new Map(); // userId -> Set<res>
function notify(userId, evt) {
  const set = streams.get(userId);
  if (!set) return;
  const data = `data: ${JSON.stringify(evt)}\n\n`;
  for (const res of set) res.write(data);
}
function closeStreams(userId) {
  for (const res of streams.get(userId) || []) res.end();
  streams.delete(userId);
}
const heartbeat = setInterval(() => {
  for (const set of streams.values()) for (const res of set) res.write(':\n\n');
}, 25000);
heartbeat.unref();

// ---------- App ----------
const app = express();
app.set('trust proxy', 1);
app.mailer = mailer;

if (PROD) {
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => console.log(JSON.stringify({
      t: new Date().toISOString(), method: req.method, path: req.path, status: res.statusCode,
      ms: Date.now() - start, user: req.user ? req.user.id : null,
    })));
    next();
  });
}

app.get('/healthz', (_req, res) => {
  try { db.prepare('SELECT 1').get(); res.json({ ok: true, uptime: Math.round(process.uptime()) }); }
  catch { res.status(503).json({ ok: false }); }
});

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      imgSrc: ["'self'", 'data:', 'blob:'],
      styleSrc: ["'self'", "'unsafe-inline'"],
      scriptSrc: ["'self'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      upgradeInsecureRequests: PROD ? [] : null,
    },
  },
}));
app.use(express.json({ limit: '32kb' }));

app.use((req, _res, next) => {
  const token = parseCookies(req.headers.cookie).fish_session;
  req.sessionHash = token ? sha(token) : null;
  const u = req.sessionHash ? q.sessionUser.get(req.sessionHash, now()) : null;
  req.user = u && !u.suspended_at ? u : null;
  next();
});
const requireAuth = (req, _res, next) => (req.user ? next() : next(httpError(401, 'Please log in.')));
const requireVerified = (req, _res, next) => (req.user.email_verified_at ? next()
  : next(httpError(403, 'Please verify your email address first.', 'EMAIL_UNVERIFIED')));
const requireAdmin = (req, _res, next) => (isAdmin(req.user) ? next() : next(httpError(403, 'Admins only.')));

// Same-origin check for state-changing requests
app.use('/api', (req, _res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.headers.origin;
  if (origin && new URL(origin).host !== req.headers.host) return next(httpError(403, 'Bad origin.'));
  next();
});

const limiter = (limit, windowMs, message) => rateLimit({
  windowMs, limit, standardHeaders: true, legacyHeaders: false, message: { error: message },
});
const authLimiter = limiter(AUTH_LIMIT, 15 * 60 * 1000, 'Too many attempts. Try again later.');
const mailLimiter = limiter(Math.max(AUTH_LIMIT / 3, 5), 60 * 60 * 1000, 'Too many emails requested. Try again later.');
const reportLimiter = limiter(10, 60 * 60 * 1000, 'Too many reports. Try again later.');
app.use('/api', limiter(600, 60 * 1000, 'Too many requests.'));

// ---------- Auth ----------
app.post('/api/signup', authLimiter, async (req, res) => {
  const username = String(req.body.username || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = req.body.password;
  if (req.body.acceptTerms !== true) throw httpError(400, 'You must accept the Terms of Service and Privacy Policy.');
  if (!USERNAME_RE.test(username)) throw httpError(400, 'Username must be 3-20 letters, numbers or underscores.');
  if (!EMAIL_RE.test(email) || email.length > 254) throw httpError(400, 'Enter a valid email address.');
  if (!validPassword(password)) throw httpError(400, 'Password must be 8-72 characters.');
  if (q.userByName.get(username)) throw httpError(409, 'That username is taken.');
  if (q.userByEmail.get(email)) throw httpError(409, 'An account with that email already exists.');
  const hash = await bcrypt.hash(password, 12);
  const { lastInsertRowid } = q.insertUser.run(username, email, hash, now(), now());
  const user = q.userById.get(lastInsertRowid);
  startSession(res, user.id);
  sendVerification(user);
  res.status(201).json({ user: selfUser(user) });
});

app.post('/api/login', authLimiter, async (req, res) => {
  const id = String(req.body.username || '').trim();
  const user = id.includes('@') ? q.userByEmail.get(id.toLowerCase()) : q.userByName.get(id);
  const ok = await bcrypt.compare(String(req.body.password || ''), user ? user.password_hash : DUMMY_HASH);
  if (!user || !ok) throw httpError(401, 'Incorrect username or password.');
  if (user.suspended_at) throw httpError(403, 'This account has been suspended. Contact support if you think this is a mistake.');
  startSession(res, user.id);
  res.json({ user: selfUser(user) });
});

app.post('/api/logout', (req, res) => {
  if (req.sessionHash) q.deleteSession.run(req.sessionHash);
  res.clearCookie('fish_session', { path: '/' });
  res.json({ ok: true });
});

app.get('/api/me', requireAuth, (req, res) => res.json({ user: selfUser(req.user) }));

// Email verification
app.post('/api/email/verify', authLimiter, (req, res) => {
  const userId = consumeToken(req.body.token, 'verify');
  if (!userId) throw httpError(400, 'This verification link is invalid or has expired.');
  q.verifyEmail.run(now(), userId);
  res.json({ ok: true });
});
app.post('/api/email/resend', requireAuth, mailLimiter, (req, res) => {
  if (!req.user.email) throw httpError(400, 'Add an email address first.');
  if (req.user.email_verified_at) return res.json({ ok: true });
  sendVerification(req.user);
  res.json({ ok: true });
});
app.post('/api/me/email', requireAuth, mailLimiter, async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 254) throw httpError(400, 'Enter a valid email address.');
  if (!(await bcrypt.compare(String(req.body.password || ''), req.user.password_hash))) throw httpError(403, 'Incorrect password.');
  const taken = q.userByEmail.get(email);
  if (taken && taken.id !== req.user.id) throw httpError(409, 'An account with that email already exists.');
  if (email !== req.user.email) {
    q.setEmail.run(email, req.user.id);
    sendVerification(q.userById.get(req.user.id));
  }
  res.json({ user: selfUser(q.userById.get(req.user.id)) });
});

// Password reset / change
app.post('/api/password/forgot', authLimiter, async (req, res) => {
  const user = q.userByEmail.get(String(req.body.email || '').trim().toLowerCase());
  if (user && !user.suspended_at) sendReset(user);
  res.json({ ok: true }); // same answer whether or not the address exists
});
app.post('/api/password/reset', authLimiter, async (req, res) => {
  if (!validPassword(req.body.password)) throw httpError(400, 'Password must be 8-72 characters.');
  const userId = consumeToken(req.body.token, 'reset');
  if (!userId) throw httpError(400, 'This reset link is invalid or has expired.');
  q.setPassword.run(await bcrypt.hash(req.body.password, 12), userId);
  q.verifyEmail.run(now(), userId); // they proved they own the inbox
  q.deleteUserSessions.run(userId);
  res.json({ ok: true });
});
app.post('/api/me/password', requireAuth, authLimiter, async (req, res) => {
  if (!(await bcrypt.compare(String(req.body.current || ''), req.user.password_hash))) throw httpError(403, 'Current password is incorrect.');
  if (!validPassword(req.body.password)) throw httpError(400, 'New password must be 8-72 characters.');
  q.setPassword.run(await bcrypt.hash(req.body.password, 12), req.user.id);
  q.deleteOtherSessions.run(req.user.id, req.sessionHash);
  res.json({ ok: true });
});

// Data export & account deletion
app.get('/api/me/export', requireAuth, (req, res) => {
  const me = req.user;
  const iso = (t) => (t ? new Date(t).toISOString() : null);
  const data = {
    exportedAt: new Date().toISOString(),
    account: { username: me.username, email: me.email, emailVerified: !!me.email_verified_at,
      createdAt: iso(me.created_at), termsAcceptedAt: iso(me.terms_accepted_at) },
    friends: q.exportFriends.all({ me: me.id }).map((f) => ({ username: f.username, since: iso(f.created_at) })),
    blockedUsers: q.blockedList.all(me.id).map((b) => b.username),
    sentFriendRequests: q.outgoing.all(me.id).map((r) => r.username),
    receivedFriendRequests: q.incoming.all(me.id).map((r) => r.username),
    messages: q.exportMessages.all(me.id, me.id).map((m) => ({
      direction: m.sender_id === me.id ? 'sent' : 'received',
      with: m.sender_id === me.id ? m.recipient : m.sender,
      body: m.deleted_at ? null : m.body, deleted: !!m.deleted_at,
      sentAt: iso(m.created_at), editedAt: iso(m.edited_at), readAt: iso(m.read_at),
    })),
  };
  res.set('Content-Disposition', 'attachment; filename="fishmessaging-data.json"');
  res.json(data);
});

app.delete('/api/me', requireAuth, authLimiter, async (req, res) => {
  if (!(await bcrypt.compare(String(req.body.password || ''), req.user.password_hash))) throw httpError(403, 'Incorrect password.');
  const user = req.user;
  const friends = q.friendsOf.all({ me: user.id });
  tx(() => q.deleteUser.run(user.id)); // cascades to sessions, messages, friendships, requests, blocks
  removeAvatarFile(user.avatar);
  closeStreams(user.id);
  for (const f of friends) notify(f.id, { t: 'social' });
  res.clearCookie('fish_session', { path: '/' });
  res.json({ ok: true });
});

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
  res.json({ user: selfUser(q.userById.get(req.user.id)) });
});
app.delete('/api/me/avatar', requireAuth, (req, res) => {
  removeAvatarFile(req.user.avatar);
  q.setAvatar.run(null, req.user.id);
  res.json({ user: selfUser(q.userById.get(req.user.id)) });
});
app.use('/avatars', express.static(AVATAR_DIR, {
  maxAge: '7d', immutable: true, index: false, dotfiles: 'deny',
  setHeaders: (res) => res.setHeader('X-Content-Type-Options', 'nosniff'),
}));

// ---------- Real-time stream ----------
app.get('/api/events', requireAuth, (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  const set = streams.get(req.user.id) || new Set();
  streams.set(req.user.id, set);
  if (set.size >= 5) { const oldest = set.values().next().value; set.delete(oldest); oldest.end(); }
  set.add(res);
  req.on('close', () => { set.delete(res); if (!set.size && streams.get(req.user.id) === set) streams.delete(req.user.id); });
});

// ---------- Search & friends ----------
app.get('/api/users/search', requireAuth, requireVerified, (req, res) => {
  const term = String(req.query.q || '').trim().slice(0, 20);
  if (!term) return res.json({ users: [] });
  const like = `%${term.replace(/[\\%_]/g, '\\$&')}%`;
  const users = q.search.all({ like, me: req.user.id }).map((u) => {
    let relation = 'none';
    if (areFriends(req.user.id, u.id)) relation = 'friends';
    else if (q.requestBetween.get(req.user.id, u.id)) relation = 'sent';
    else if (q.requestBetween.get(u.id, req.user.id)) relation = 'received';
    return { ...publicUser(u), relation };
  });
  res.json({ users });
});

app.get('/api/friends', requireAuth, (req, res) => {
  res.json({
    friends: q.friendsOf.all({ me: req.user.id }).map((f) => ({
      id: f.id, username: f.username, avatar: avatarUrl(f), unread: f.unread,
    })),
  });
});

app.get('/api/friend-requests', requireAuth, (req, res) => {
  const map = (r) => ({
    id: r.id, createdAt: r.created_at,
    user: { id: r.user_id, username: r.username, avatar: r.avatar ? `/avatars/${r.avatar}` : null },
  });
  res.json({ incoming: q.incoming.all(req.user.id).map(map), outgoing: q.outgoing.all(req.user.id).map(map) });
});

app.post('/api/friend-requests', requireAuth, requireVerified, (req, res) => {
  const target = q.userById.get(Number(req.body.userId));
  if (!target || target.suspended_at || isBlocked(req.user.id, target.id)) throw httpError(404, 'User not found.');
  if (target.id === req.user.id) throw httpError(400, "You can't add yourself.");
  if (areFriends(req.user.id, target.id)) throw httpError(409, 'You are already friends.');
  const reverse = q.requestBetween.get(target.id, req.user.id);
  if (reverse) {
    q.deleteRequest.run(reverse.id);
    q.addFriendship.run(...pair(req.user.id, target.id), now());
    notify(target.id, { t: 'social' });
    return res.json({ status: 'friends' });
  }
  if (q.requestBetween.get(req.user.id, target.id)) throw httpError(409, 'Request already sent.');
  q.insertRequest.run(req.user.id, target.id, now());
  notify(target.id, { t: 'social' });
  res.status(201).json({ status: 'sent' });
});

app.post('/api/friend-requests/:id/accept', requireAuth, requireVerified, (req, res) => {
  const r = q.requestById.get(Number(req.params.id));
  if (!r || r.to_id !== req.user.id) throw httpError(404, 'Request not found.');
  q.deleteRequest.run(r.id);
  q.addFriendship.run(...pair(r.from_id, r.to_id), now());
  notify(r.from_id, { t: 'social' });
  res.json({ ok: true });
});

app.delete('/api/friend-requests/:id', requireAuth, (req, res) => {
  const r = q.requestById.get(Number(req.params.id));
  if (!r || (r.to_id !== req.user.id && r.from_id !== req.user.id)) throw httpError(404, 'Request not found.');
  q.deleteRequest.run(r.id);
  notify(r.to_id === req.user.id ? r.from_id : r.to_id, { t: 'social' });
  res.json({ ok: true });
});

app.delete('/api/friends/:id', requireAuth, (req, res) => {
  const other = Number(req.params.id);
  q.removeFriendship.run(...pair(req.user.id, other));
  notify(other, { t: 'social' });
  res.json({ ok: true });
});

// ---------- Blocking & reporting ----------
app.get('/api/blocks', requireAuth, (req, res) => {
  res.json({ blocked: q.blockedList.all(req.user.id).map(publicUser) });
});
app.post('/api/blocks', requireAuth, (req, res) => {
  const target = q.userById.get(Number(req.body.userId));
  if (!target) throw httpError(404, 'User not found.');
  if (target.id === req.user.id) throw httpError(400, "You can't block yourself.");
  tx(() => {
    q.removeFriendship.run(...pair(req.user.id, target.id));
    q.deleteRequestsBetween.run({ a: req.user.id, b: target.id });
    q.insertBlock.run(req.user.id, target.id, now());
  });
  notify(target.id, { t: 'social' });
  res.json({ ok: true });
});
app.delete('/api/blocks/:userId', requireAuth, (req, res) => {
  q.deleteBlock.run(req.user.id, Number(req.params.userId));
  res.json({ ok: true });
});

app.post('/api/reports', requireAuth, reportLimiter, (req, res) => {
  const target = q.userById.get(Number(req.body.userId));
  if (!target) throw httpError(404, 'User not found.');
  if (target.id === req.user.id) throw httpError(400, "You can't report yourself.");
  const reason = String(req.body.reason || '');
  if (!REPORT_REASONS.includes(reason)) throw httpError(400, 'Choose a reason for the report.');
  const details = String(req.body.details || '').trim().slice(0, 1000) || null;
  // Snapshot the recent conversation as evidence (deleted messages carry no text).
  const rows = q.messagesBetween.all({ a: req.user.id, b: target.id, limit: 30 });
  const reportedMessageId = req.body.messageId ? Number(req.body.messageId) : null;
  const context = JSON.stringify({
    reportedMessageId,
    messages: rows.map((m) => ({
      id: m.id, from: m.sender_id === req.user.id ? req.user.username : target.username,
      body: m.deleted_at ? null : m.body, at: m.created_at, deleted: !!m.deleted_at,
    })),
  });
  q.insertReport.run(req.user.id, target.id, req.user.username, target.username, reason, details, context, now());
  res.status(201).json({ ok: true });
});

// ---------- Admin moderation ----------
function suspendUser(id) {
  q.suspend.run(now(), id);
  q.deleteUserSessions.run(id);
  closeStreams(id);
}
app.get('/api/admin/reports', requireAuth, requireAdmin, (req, res) => {
  const status = req.query.status === 'resolved' ? 'resolved' : 'open';
  res.json({
    reports: q.reportsByStatus.all(status).map((r) => ({
      id: r.id, reporter: r.reporter_username, reported: r.reported_username, reportedId: r.reported_id,
      reason: r.reason, details: r.details, context: r.context ? JSON.parse(r.context) : null,
      status: r.status, resolution: r.resolution, resolvedBy: r.resolved_by, createdAt: r.created_at,
      reportedSuspended: !!r.reported_suspended,
    })),
  });
});
app.post('/api/admin/reports/:id/resolve', requireAuth, requireAdmin, (req, res) => {
  const r = q.reportById.get(Number(req.params.id));
  if (!r) throw httpError(404, 'Report not found.');
  const action = req.body.action;
  if (!['dismiss', 'suspend'].includes(action)) throw httpError(400, 'Unknown action.');
  if (action === 'suspend') {
    const target = r.reported_id && q.userById.get(r.reported_id);
    if (!target) throw httpError(400, 'That account no longer exists.');
    if (isAdmin(target)) throw httpError(400, 'Admins cannot be suspended here.');
    suspendUser(target.id);
  }
  q.resolveReport.run(`${action}${req.body.note ? `: ${String(req.body.note).slice(0, 500)}` : ''}`, req.user.username, now(), r.id);
  res.json({ ok: true });
});
app.post('/api/admin/users/:id/unsuspend', requireAuth, requireAdmin, (req, res) => {
  if (!q.userById.get(Number(req.params.id))) throw httpError(404, 'User not found.');
  q.suspend.run(null, Number(req.params.id));
  res.json({ ok: true });
});

// ---------- Messages ----------
function requireFriend(req) {
  const other = q.userById.get(Number(req.params.userId));
  if (!other) throw httpError(404, 'User not found.');
  if (!areFriends(req.user.id, other.id)) throw httpError(403, 'You can only message friends.');
  return other;
}

app.get('/api/conversations/:userId/messages', requireAuth, (req, res) => {
  const other = requireFriend(req);
  const me = req.user.id;
  const marked = q.markRead.run(now(), other.id, me);
  if (marked.changes > 0) notify(other.id, { t: 'update', with: me });
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 200);
  const before = Number(req.query.before) || 0;
  const rows = before
    ? q.messagesBefore.all({ a: me, b: other.id, before, limit })
    : q.messagesBetween.all({ a: me, b: other.id, limit });
  const last = q.lastSentMessage.get(me, other.id);
  res.json({
    with: publicUser(other), messages: rows.map((m) => serializeMessage(m, me)), lastSentId: last ? last.id : null,
  });
});

function cleanBody(req) {
  const body = String(req.body.body ?? '').trim();
  if (!body) throw httpError(400, 'Message is empty.');
  if (body.length > MAX_MESSAGE_LEN) throw httpError(400, `Messages are limited to ${MAX_MESSAGE_LEN} characters.`);
  return body;
}

const sendLimiter = limiter(120, 60 * 1000, 'You are sending messages too quickly.');
app.post('/api/conversations/:userId/messages', requireAuth, requireVerified, sendLimiter, (req, res) => {
  const other = requireFriend(req);
  if (other.suspended_at) throw httpError(403, 'This user cannot receive messages.');
  const body = cleanBody(req);
  const { lastInsertRowid } = q.insertMessage.run(req.user.id, other.id, body, now());
  notify(other.id, { t: 'update', with: req.user.id });
  notify(req.user.id, { t: 'update', with: other.id });
  res.status(201).json({ message: serializeMessage(q.messageById.get(lastInsertRowid), req.user.id) });
});

function ownMessage(req) {
  const m = q.messageById.get(Number(req.params.id));
  if (!m || m.sender_id !== req.user.id) throw httpError(404, 'Message not found.');
  if (m.deleted_at) throw httpError(410, 'Message was deleted.');
  if (!areFriends(m.sender_id, m.recipient_id)) throw httpError(403, 'You are no longer friends.');
  return m;
}
function pushUpdate(m) {
  notify(m.recipient_id, { t: 'update', with: m.sender_id });
  notify(m.sender_id, { t: 'update', with: m.recipient_id });
}

app.patch('/api/messages/:id', requireAuth, (req, res) => {
  const m = ownMessage(req);
  const body = cleanBody(req);
  if (body !== m.body) q.editMessage.run(body, now(), m.id);
  pushUpdate(m);
  res.json({ message: serializeMessage(q.messageById.get(m.id), req.user.id) });
});

app.delete('/api/messages/:id', requireAuth, (req, res) => {
  const m = ownMessage(req);
  q.deleteMessage.run(now(), m.id);
  pushUpdate(m);
  res.json({ message: serializeMessage(q.messageById.get(m.id), req.user.id) });
});

// ---------- Legal pages & static ----------
function legalPage(file) {
  const html = fs.readFileSync(path.join(__dirname, 'legal', file), 'utf8')
    .replaceAll('{{COMPANY}}', COMPANY_NAME).replaceAll('{{CONTACT_EMAIL}}', CONTACT_EMAIL)
    .replaceAll('{{APP_URL}}', APP_URL).replaceAll('{{DATE}}', new Date().toISOString().slice(0, 10))
    .replace('{{DRAFT_BANNER}}', LEGAL_REVIEWED ? ''
      : '<p class="draft-banner"><strong>Template notice:</strong> this text is a starting template and has not been reviewed by a lawyer. Set <code>LEGAL_REVIEWED=true</code> to hide this notice once it has.</p>');
  return (_req, res) => res.type('html').send(html);
}
app.get('/terms', legalPage('terms.html'));
app.get('/privacy', legalPage('privacy.html'));

app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html' }));
app.use('/api', (_req, _res, next) => next(httpError(404, 'Not found.')));

app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Image must be 2 MB or smaller.' : 'Upload failed.' });
  }
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Bad request.' });
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? 'Something went wrong.' : err.message, code: err.code });
});

// ---------- Housekeeping ----------
setInterval(() => { q.purgeSessions.run(now()); q.purgeTokens.run(now()); }, 60 * 60 * 1000).unref();

function backupNow() {
  try { console.log('Backup written to', runBackup(db, { dataDir: DATA_DIR, backupDir: BACKUP_DIR, keep: Number(process.env.BACKUP_KEEP || 14) })); }
  catch (e) { console.error('Backup failed:', e.message); }
}

if (require.main === module) {
  const server = app.listen(PORT, () => console.log(`${COMPANY_NAME} running at ${APP_URL}`));
  if (BACKUP_DIR) {
    backupNow();
    setInterval(backupNow, Number(process.env.BACKUP_INTERVAL_HOURS || 24) * 3600e3).unref();
  }
  const shutdown = () => {
    console.log('Shutting down…');
    for (const id of [...streams.keys()]) closeStreams(id);
    server.close(() => { db.close(); process.exit(0); });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.on('unhandledRejection', (e) => console.error('Unhandled rejection:', e));
}
module.exports = app;
