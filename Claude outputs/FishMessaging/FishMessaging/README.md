# FishMessaging

A private one-to-one messaging platform. Node.js + Express + SQLite (built-in `node:sqlite`, no native build step) with a dependency-light browser front end.

## Run it locally

Requires Node.js 22.13 or newer.

```
npm install
npm start
```

Open http://localhost:3000. In development, emails (verification and password-reset links) are printed to the terminal, so no mail server is needed. Run `npm test` for the end-to-end tests.

## Features

**Messaging**
- Accounts with username, email and password; friend requests; search by username
- Message friends only, one conversation at a time (no group chats); history is saved
- Edit and delete your own messages; "Delivered" / "Seen" under your latest message
- Profile pictures uploaded from your device (JPG/PNG/GIF/WebP, max 2 MB, verified by file contents)
- **Real-time delivery** over server-sent events: messages, edits, read receipts and friend requests appear instantly

**Account & trust**
- **Email verification** (required before searching, friending or messaging) and **password reset** by email
- Change email / password (other sessions are logged out), log in with username or email
- **Download your data** (JSON) and **delete your account** from Settings
- **Block and report** users; reports include a snapshot of the recent conversation as evidence
- **Moderation page** (`/admin.html`) for admins: review reports, suspend or unsuspend accounts
- **Terms of Service** and **Privacy Policy** pages (`/terms`, `/privacy`), accepted at signup

**Operations**
- `/healthz` endpoint, JSON request logs in production, graceful shutdown
- Automatic **backups** (database snapshot + avatars, rotated) and `npm run backup`
- Docker + **automatic HTTPS** via Caddy (`docker compose up -d`)

## Deploying to production

1. Get a server (any small VPS) with Docker, and point a domain's DNS at it.
2. Copy `.env.example` to `.env` and fill it in: `DOMAIN`, `APP_URL`, SMTP details for email (Postmark, SES, Mailgun, etc.), `ADMIN_USERNAMES`, `COMPANY_NAME`, `CONTACT_EMAIL`.
3. `docker compose up -d`. Caddy obtains and renews the HTTPS certificate automatically.
4. Sign up with each admin username **first**, verify the email, and use Settings → Moderation.
5. Have a lawyer review `legal/terms.html` and `legal/privacy.html` (fill in governing law and data-transfer sections), then set `LEGAL_REVIEWED=true` to remove the draft notice.
6. Copy the `fish-backups` volume (or `/app/backups`) off the server regularly. Backups on the same disk do not protect against losing the disk.

Without Docker: set `NODE_ENV=production`, `APP_URL` and the other variables, run `node server.js` behind any HTTPS reverse proxy (for event streaming, disable response buffering).

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `DATA_DIR` | `./data` | Database and avatars |
| `NODE_ENV` | – | `production` enables Secure cookies, JSON logs, and requires `APP_URL` |
| `APP_URL` | `http://localhost:PORT` | Public URL, used in emails and legal pages |
| `SMTP_HOST` `SMTP_PORT` `SMTP_USER` `SMTP_PASS` `MAIL_FROM` | – | Outgoing email. Without `SMTP_HOST`, emails are not delivered |
| `ADMIN_USERNAMES` | – | Comma-separated moderator usernames (must have a verified email) |
| `COMPANY_NAME` `CONTACT_EMAIL` `LEGAL_REVIEWED` | – | Shown on Terms/Privacy |
| `BACKUP_DIR` `BACKUP_INTERVAL_HOURS` `BACKUP_KEEP` | – / 24 / 14 | Automatic backups when `BACKUP_DIR` is set |

## Security built in

bcrypt password hashing; random session tokens stored hashed in HttpOnly SameSite cookies; single-use, expiring email tokens; no account enumeration on password reset; rate limiting on auth, email, reports and messaging; strict Content-Security-Policy and other headers (helmet); same-origin check on state-changing requests; parameterized SQL; all user content rendered as text; avatar uploads validated by magic bytes, size-limited and stored under random names; suspended users are logged out immediately.

## Known limits

- Messages are **not end-to-end encrypted** (the Privacy Policy says so). Operators can technically read the database.
- One server and SQLite: ample for a large early user base, but scaling to many servers would mean moving to PostgreSQL and object storage for avatars.
- No automated content scanning; moderation is report-driven.
- Real-time uses server-sent events; there are no mobile push notifications.

## Layout

```
server.js         API, auth, real-time, moderation
lib/              mailer, backups
public/           browser app (app.js, styles.css, admin page)
legal/            Terms and Privacy templates
deploy/Caddyfile  HTTPS reverse proxy config
scripts/backup.js manual backup (npm run backup)
test/api.test.js  end-to-end tests (npm test)
```
