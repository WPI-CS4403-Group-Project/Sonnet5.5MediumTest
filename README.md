# FishMessaging

A private one-to-one messaging platform. Node.js + Express + SQLite (built-in `node:sqlite`, no native build step), with a dependency-light browser front end.

## Run it

Requires Node.js 22.13 or newer.

```
npm install
npm start
```

Open http://localhost:3000. Run `npm test` for the end-to-end API tests.

## Features

| Requirement | How it works |
|---|---|
| Create an account | Username (3–20 letters/numbers/underscores, case-insensitive unique) + password (8–72 chars, bcrypt-hashed). |
| Friend requests | Send from **Find people**; the recipient accepts or declines under **Requests**. If both people request each other, they become friends immediately. |
| Message friends only | The API rejects messages between non-friends (403). Unfriending stops messaging. |
| Search by username | Partial, case-insensitive match; shows whether you're already friends or a request is pending. |
| Message logs saved | All messages live in SQLite (`data/fishmessaging.db`) and load when you reopen a chat. |
| One user at a time | Every message has exactly one recipient and there is no group or broadcast endpoint. The UI shows one conversation at a time. |
| Edit / delete | Hover a sent message (always visible on touch screens) for Edit and Delete. Edited messages are marked "edited"; deleted messages leave a "deleted" placeholder and their text is erased from the database. |
| Read receipts | Under your most recent message: "✓ Delivered", then "✓✓ Seen <time>" once the friend opens the chat while the tab is visible. |
| Profile pictures | Click your avatar → upload from your device (JPG/PNG/GIF/WebP, max 2 MB, verified by file contents). |

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `DATA_DIR` | `./data` | Database and uploaded avatars. **Back this up.** |
| `NODE_ENV` | – | Set to `production` so session cookies are `Secure` (requires HTTPS) |

## Security built in

bcrypt password hashing; random session tokens stored hashed, in HttpOnly SameSite cookies; rate limiting on login/signup and the API; strict Content-Security-Policy and other headers (helmet); same-origin check on state-changing requests; parameterized SQL; all user content rendered as text (no HTML injection); avatar uploads validated by magic bytes, size-limited and stored under random names.

## Before launching commercially

This is a solid working foundation. For a public launch you would still want to add:

- HTTPS in front of the app (e.g. a reverse proxy such as Caddy or nginx) and `NODE_ENV=production`
- Email verification and password reset (needs an email provider)
- Blocking / reporting users and moderation tools, plus Terms of Service and a Privacy Policy
- Real-time delivery (WebSockets); the app currently polls every 2 seconds for the open chat
- A move from SQLite to PostgreSQL, and object storage (S3 or similar) for avatars, if you need multiple servers
- Encrypted backups, monitoring, and account deletion / data export for privacy-law compliance

## Layout

```
server.js        API, auth, database
public/          browser app (index.html, app.js, styles.css)
test/api.test.js end-to-end tests
data/            created at runtime (database + avatars)
```
