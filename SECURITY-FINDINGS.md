# FishMessaging security findings

**Date:** 2026-11-18
**Scope:** Both copies of the app in the `Sonnet5.5MediumTest` repository. Lack of encryption is excluded, as requested.

| Label | Location | Notes |
|---|---|---|
| **v1** | repo root (`server.js`, `public/`) | Original version: accounts, friends, messaging, avatars |
| **v2** | `Claude outputs/FishMessaging/FishMessaging/` | Adds email verification/reset, block/report, admin moderation, live events, Docker |

**Method:** I read all server, client and deployment code, ran `npm audit`, and confirmed each finding marked **Verified** by running the real server against a throwaway database. No project files were modified.

## Summary

| # | Severity | Finding | Version | Status |
|---|---|---|---|---|
| 1 | High | Admin rights can be claimed by registering an admin username | v2 | Verified |
| 2 | High | Rate limits bypassed by spoofing `X-Forwarded-For` | v1, v2 | Verified |
| 3 | Medium | Email-verification bypass: reset token verifies a *different* address | v2 | Verified |
| 4 | Medium | Password-reset tokens survive a password change or email change | v2 | Verified |
| 5 | Medium | Live event stream keeps working after the session is revoked | v2 | Verified |
| 6 | Medium | Synchronous bcrypt blocks the server (denial of service) | v1 | Verified |
| 7 | Medium | Email address enumeration and email squatting | v2 | Verified |
| 8 | Medium | Mail bombing through forgot-password, signup and email change | v2 | Verified |
| 9 | Medium | Profile pictures keep embedded metadata (e.g. GPS location) | v1, v2 | Verified |
| 10 | Medium | Abusers can destroy evidence before being reported | v2 | Verified |
| 11 | Low | Username enumeration through login response time | v1 | Verified |
| 12 | Low | Weak email validation bypasses the uniqueness check | v2 | Verified |
| 13 | Low | Image "decompression bomb" accepted as a profile picture | v1, v2 | Verified |
| 14 | Low | Senders cannot delete their messages after being blocked or unfriended | v1, v2 | Verified |
| 15 | Low | State change on GET (read receipts) | v1, v2 | Verified |
| 16 | Low | Unbounded abuse: account, friend-request, message and connection flooding | v1, v2 | Code review |
| 17 | Low | Session management weaknesses | v1, v2 | Code review |
| 18 | Low | Passwords silently truncated at 72 bytes | v1 | Verified |
| 19 | Info | Hardening notes (CSRF, CSP, admin, cookies, malformed input) | v1, v2 | Code review |

What held up well: no SQL injection (all queries are parameterized), no XSS sinks (the UI renders user content with `textContent` only), and access checks on messages, friend requests and edits are correct. `npm audit` reports 0 known vulnerabilities, and git tracks no secrets or databases.

---

## 1. High — Admin rights can be claimed by registering an admin username (v2)

**Location:** v2 `server.js:24`, `server.js:219`

```js
const isAdmin = (u) => ADMINS.has(u.username.toLowerCase()) && !!u.email_verified_at;
```

Admin status is derived from a username listed in the `ADMIN_USERNAMES` environment variable. Usernames are first-come, first-served at public signup, so anyone who registers a listed name before the intended moderator does becomes an admin. They only need to verify an email address they own. This was also the one finding in the existing `SECURITY-REVIEW.md`.

**Impact:** Full moderator powers. The attacker can read the conversation snapshots attached to every report, suspend any non-admin user, and dismiss reports against themselves.

**Proof:** With `ADMIN_USERNAMES=admin`, a stranger signed up as `admin` using `mallory@evil.test` and verified that address. `/api/me` then returned `"isAdmin": true`, and `GET /api/admin/reports` returned 200.

**Fix:** Store roles in the database (for example an `is_admin` column) and grant them out of band, through a CLI script or migration. Never derive privilege from user-chosen data. Optionally reserve admin-like usernames.

## 2. High — Rate limits bypassed by spoofing `X-Forwarded-For` (v1, v2)

**Location:** v1 `server.js:164`, v2 `server.js:310`: `app.set('trust proxy', 1)`

This setting tells Express to believe the last address in the `X-Forwarded-For` header. That is only safe when a reverse proxy always overwrites the header. When the app is reached directly, an attacker sends a different fake IP on every request. Express then reports a fresh `req.ip` each time, and every limiter keys on `req.ip`. Direct access covers v1 always, v2 run with `npm start`, and the README's "behind any reverse proxy" option.

**Impact:** All limiters are disabled, which enables:
- unlimited password guessing against any account
- mass account creation
- unlimited reset and verification emails (finding 8)
- CPU exhaustion through bcrypt (finding 6)

**Proof:** These counts are for failed logins against one account.

| Request pattern | v1 | v2 |
|---|---|---|
| Same IP, 35 attempts | 5 blocked (limit reached at 30) | 5 blocked (limit reached at 30) |
| New spoofed IP per request | 0 of 60 blocked | 0 of 60 blocked |

**Fix:** Only enable `trust proxy` when a proxy is actually present. Set it to that proxy's address (for example `'loopback'` or the container network), not a hop count. Make it configurable, defaulting to off. Also add per-account throttling or lockout for logins, not just per-IP limits. The Docker + Caddy setup is safe, because Caddy replaces the header by default.

## 3. Medium — Email-verification bypass: a reset token verifies a different address (v2)

**Location:** v2 `server.js:441-448` (`/api/password/reset`), `server.js:422-434` (`/api/me/email`)

A password reset marks `email_verified_at` for whatever address is on the account *now*. The reset token is not tied to the address it was sent to. An attacker can therefore get any address marked as verified without controlling it:
1. Request a reset link for their own address.
2. Change the account email to the victim's address (it becomes unverified).
3. Use the reset link from step 1.

**Impact:**
- The account shows a verified email it does not own, which supports impersonation.
- The victim's address is permanently claimed, because of the uniqueness rule (see finding 7).
- The whole "proof of email ownership" control is defeated.

**Proof:** Account `eve` reset her password using a token mailed to `eve@evil.test`, after changing her email to `ceo@bigbank.test`. Final state: `email: "ceo@bigbank.test", emailVerified: true`.

**Fix:** Store the target email inside the token row. On reset, only mark the email verified if it still equals that stored address. Better still, keep password reset and email verification separate. Also delete all outstanding `reset` tokens when the email changes (see finding 4).

## 4. Medium — Password-reset tokens survive a password change or email change (v2)

**Location:** v2 `server.js:450-455` (`/api/me/password`), `server.js:422-434` (`/api/me/email`), `makeToken` at `server.js:253`

Reset tokens are only cleared when a new reset token is created or when one is used. Changing the password or the email leaves any pending reset link valid for up to an hour.

**Impact:** A user who notices suspicious activity changes their password, but an attacker with an earlier reset link (for example from a briefly compromised inbox) can still take the account over. After an email change, links sent to the *old* inbox keep working.

**Proof:** After `bob` requested a reset and then changed his password normally, the old reset token still returned 200 and set a new password.

**Fix:** On password change, email change, and successful reset, run `DELETE FROM email_tokens WHERE user_id = ?` for all token kinds.

## 5. Medium — Live event stream keeps working after the session is revoked (v2)

**Location:** v2 `server.js:529-541` (`/api/events`); session revocation at `server.js:447` and `server.js:454`, and in logout

The server only checks the session when the server-sent-events connection opens. Password reset, password change and logout delete the session rows but do not close open streams. Only suspension calls `closeStreams`.

**Impact:** An attacker who stole a session cookie keeps receiving live events after the victim resets their password. Each event reveals who is messaging the victim and when, plus friend-request activity. This lasts for as long as the connection stays open.

**Proof:** I opened a stream with Carol's stolen cookie, then Carol reset her password. The cookie then got 401 on `/api/me`, but the stream still delivered `data: {"t":"update","with":6}` when Dave messaged her.

**Fix:** Track each stream's session hash and close the matching streams whenever sessions are deleted. Alternatively, re-check the session on every heartbeat and on each event sent.

## 6. Medium — Synchronous bcrypt blocks the server (v1)

**Location:** v1 `server.js:209` (`bcrypt.hashSync`) and `server.js:217` (`bcrypt.compareSync`), cost factor 12

Each signup or login holds Node's only thread for about 250 ms, and every other request waits during that time.

**Impact:** A few concurrent login requests freeze the whole site for every user. Combined with finding 2 there is no limit, so a single attacker can keep the server unresponsive.

**Proof:** A static page took 16 ms when idle and 1,242 ms while 8 logins were in flight.

**Fix:** Use the async `bcrypt.hash` / `bcrypt.compare` (v2 does). Better, run hashing off the main thread with native `bcrypt` or argon2, and fix finding 2 so hashing work stays bounded.

## 7. Medium — Email address enumeration and email squatting (v2)

**Location:** v2 `server.js:382` (signup), `server.js:427` (email change)

Signup and email change both answer **"An account with that email already exists."** Unverified accounts are never cleaned up, yet they still hold their address exclusively.

**Impact:**
- **Enumeration:** anyone can test whether a given person (by email) uses the service. The Privacy Policy treats email addresses as private.
- **Squatting:** an attacker can register a victim's address without verifying it, and the real owner can then never sign up with their own email.

**Proof:** Signing up with an existing address returned that 409 message. After `squatter` registered `victim@corp.test` without verifying it, the real owner's signup with that address was rejected with 409.

**Fix:**
- Respond identically whether or not the address exists ("check your inbox"), and email the owner instead.
- Only enforce uniqueness on *verified* addresses.
- Expire unverified accounts or unverified email claims after, say, 48 hours.

## 8. Medium — Mail bombing through forgot-password, signup and email change (v2)

**Location:** v2 `server.js:436-439` (`/api/password/forgot`), signup at `server.js:387`, email change at `server.js:422`

Each request makes the server send an email to an address the requester chooses. The only throttle is per-IP, and finding 2 bypasses it. There is no per-recipient limit.

**Impact:** An attacker can flood any registered user's inbox, or any arbitrary address through signup or email change. That harasses the target and can get the sending domain blacklisted.

**Proof:** 40 requests with rotating fake IPs produced 40 reset emails to `bob@example.com` within seconds.

**Fix:** Add a per-recipient cooldown, such as one email per address per few minutes, and a daily cap. Also fix finding 2, and consider a CAPTCHA on signup and forgot-password.

## 9. Medium — Profile pictures keep embedded metadata (v1, v2)

**Location:** v1 `server.js:248-257`, v2 `server.js:508-518`

Uploads are checked by their first bytes (magic bytes) and then saved byte-for-byte. Nothing is re-encoded or stripped, and `/avatars/*` is served to anyone without login.

**Impact:** Phone photos usually carry EXIF data, including the GPS coordinates of where the photo was taken (often the user's home) and the device model. Anyone who sees the avatar URL, which includes every user who can search for them, can download the original file and read it.

**Proof:** I uploaded a PNG with an embedded text chunk `lat=42.2746,lon=-71.8063 (home)`. The file served back without login was byte-identical and still contained the coordinates.

**Fix:** Decode and re-encode every upload server-side (for example with `sharp`): resize to a fixed size, strip all metadata, and output a single format. This also fixes finding 13.

## 10. Medium — Abusers can destroy evidence before being reported (v2)

**Location:** v2 `server.js:186` (delete blanks the body), `server.js:481-491` (account deletion cascades), report snapshot at `server.js:647`

Deleting a message erases its text from the database. Deleting an account cascade-deletes *both sides* of every conversation. The report evidence snapshot is only taken when the report is filed.

**Impact:** A harasser can send threats and delete them, or delete their whole account, before the victim reports. Moderators then see `[deleted]`, and the victim loses their own copy of the conversation too. That undermines the reporting and moderation system.

**Proof:** A harasser sent "THREATENING MESSAGE" and deleted it, and the victim then reported them. The evidence the admin saw was `{"from":"harasser","body":null,"deleted":true}`.

**Fix:**
- Soft-delete: hide the message from users but keep the original text, restricted to moderators, for a retention period.
- On account deletion, anonymize the sender instead of deleting messages from the other person's history.
- Document the retention period in the Privacy Policy.

## 11. Low — Username enumeration through login response time (v1)

**Location:** v1 `server.js:215-221`

```js
const ok = user && bcrypt.compareSync(...)
```

The password hash is only computed when the user exists, so the response time reveals whether the account is real.

**Proof:** Median login time was 247 ms for an existing user and 1 ms for a nonexistent one.

**Impact:** It confirms valid usernames for password guessing. The impact is lower because search already lists usernames to any logged-in user.

**Fix:** Always compare against a dummy hash when the user doesn't exist (v2 does this, `server.js:227` and `:394`).

## 12. Low — Weak email validation bypasses the uniqueness check (v2)

**Location:** v2 `server.js:224`

```js
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/
```

The pattern accepts characters such as `<`, `>`, `,` and `"`. The string `x<bob@example.com>` is accepted as a new, distinct address, but nodemailer parses it as display name `x` with address `bob@example.com`.

**Impact:** An attacker can register another account whose emails actually go to an address already in use. That bypasses the uniqueness rule, sends unsolicited mail to the real owner, and can combine with finding 3 to show a "verified" copy of someone else's address.

**Proof:** Signup with `x<bob@example.com>` returned 201 while `bob@example.com` was already registered. Nodemailer resolved it to `[{address: "bob@example.com", name: "x"}]`.

**Fix:** Validate with a strict address parser, reject display-name syntax, and store and compare a normalized form (lowercase, plain `local@domain`).

## 13. Low — Image "decompression bomb" accepted as a profile picture (v1, v2)

**Location:** same as finding 9

Only the file's first bytes and its byte size (2 MB) are checked, never the image dimensions.

**Impact:** A small file can declare enormous dimensions. Every client that renders that avatar (the friends list, search results, the chat header) tries to allocate a huge bitmap. That can freeze or crash other users' browser tabs, especially on phones.

**Proof:** A 48 KB PNG declaring 20,000 × 20,000 pixels (about 1.6 GB when decoded) was accepted and served. I did not open it in a browser.

**Fix:** Decode server-side with a pixel limit (for example `sharp`'s `limitInputPixels`) and re-encode to a fixed size, as in finding 9.

## 14. Low — Senders cannot delete their messages after being blocked or unfriended (v1, v2)

**Location:** v1 `server.js:377-383`, v2 `server.js:737-743` (`ownMessage` requires an existing friendship)

**Impact:** Once someone blocks or unfriends you, you lose control of everything you sent them. If the two people re-friend later, the old messages reappear. That is a data-control and privacy problem, for example for a message sent by mistake.

**Proof:** The sender's `DELETE` after being blocked returned 403 "You are no longer friends." After unblocking and re-friending, the message was visible again.

**Fix:** Let senders delete their own messages regardless of friendship status. Keep the friendship check only for sending and editing.

## 15. Low — State change on GET (read receipts) (v1, v2)

**Location:** v1 `server.js:354`, v2 `server.js:706`: `GET /api/conversations/:id/messages` runs `markRead`

GET requests should not change state. Top-level navigations carry `SameSite=Lax` cookies, so a link click or a pre-fetch marks messages as read.

**Impact:** A friend can make their messages show "Seen" without the victim reading them, for example by getting the victim to click a link to that URL. Link-preview tools and browser pre-fetching can do the same by accident. The read-receipt feature becomes unreliable.

**Proof:** `readAt` changed from null to a timestamp purely from the recipient's GET.

**Fix:** Mark messages read with an explicit `POST /api/conversations/:id/read`, sent by the client when the conversation is visible.

## 16. Low — Unbounded abuse: accounts, friend requests, messages, connections (v1, v2)

From code review; finding 2 makes each of these worse.

- **Accounts:** creation is unlimited apart from the per-IP limit, with no CAPTCHA.
- **Friend-request spam:** user IDs are sequential integers and `POST /api/friend-requests {userId}` accepts any ID, so a script can send a request to every user without searching. There is no rate limit on friend requests.
- **Message flooding:** messages up to 4,000 characters are allowed at 600 requests/min in v1, and 120/min per IP in v2, with no storage quota. Each account can repeatedly upload 2 MB avatars.
- **Open connections:** v2 allows 5 long-lived event-stream connections per account, but the number of accounts is unlimited. That can exhaust the server's sockets and file handles.

**Fix:** Add per-account limits on friend requests and messages, a CAPTCHA on signup, random (non-sequential) public user IDs, storage quotas, and a global cap on concurrent streams.

## 17. Low — Session management weaknesses (v1, v2)

From code review.

- Sessions last a fixed 30 days with no idle timeout (v1 `server.js:15`, v2 `server.js:26`).
- v1 has no password change and no "log out everywhere", so a stolen cookie works for 30 days.
- The cookie is only marked `Secure` when `NODE_ENV=production`. A deployment that forgets the variable sends the session over plain HTTP. It also does not use the `__Host-` prefix, which would bind the cookie to the exact host.
- Logout deletes only the current session.

**Fix:** Add an idle timeout of hours to days and rotate the token periodically. Add "log out of all devices". Always set `Secure` except on `localhost`, use the `__Host-fish_session` cookie name, and list active sessions in Settings.

## 18. Low — Passwords silently truncated at 72 bytes (v1)

**Location:** v1 `server.js:207` checks `password.length` (UTF-16 characters), but bcrypt only uses the first 72 **bytes**.

**Impact:** With multi-byte characters (emoji, non-Latin scripts), everything after byte 72 is ignored. Two different passwords that share the first 72 bytes are interchangeable, and users get less security than they think.

**Proof:** The passwords `🐟×18 + "correct-horse"` and `🐟×18 + "anything-else"` (49 characters, 85 bytes) matched the same hash.

**Fix:** Count bytes (v2 does, `Buffer.byteLength`), or pre-hash with SHA-256 before bcrypt, or switch to argon2.

## 19. Informational / hardening

- **CSRF:** Protection relies on `SameSite=Lax` plus an `Origin` check that is skipped when the header is missing (v2 `server.js:360`). This is fine in modern browsers. A dedicated CSRF token, or rejecting state-changing requests without `Origin`, would be defense in depth.
- **CSP:** `style-src 'unsafe-inline'` (v2 `server.js:334`) allows CSS injection if a style sink were ever introduced. The app does not need it if inline styles move into the stylesheet.
- **Admin hardening:** Moderation actions have no re-authentication or second factor, and logging is minimal (only `resolved_by`). Admin sessions get the same 30-day lifetime as everyone else.
- **Malformed input:** A `%` sequence in the cookie that can't be decoded makes `decodeURIComponent` throw (`parseCookies`), which returns HTTP 500 instead of 400. There's no security impact, but it adds noise to error logs.
- **Report snapshots:** These keep message text even if the sender later deletes the message. That is useful for moderation, but it contradicts the Privacy Policy's statement that deleted text is "erased immediately". Disclose it.
- **Positives:**
  - Parameterized SQL everywhere.
  - Output encoding via `textContent`, with no `innerHTML`.
  - Session tokens are random and stored hashed.
  - Email tokens are single-use, hashed and expiring.
  - Avatar files are stored under random names and served with `nosniff`.
  - Helmet security headers, clean `npm audit`, and `.env` / `data/` excluded from git.
  - `logo.svg` contains only provenance metadata, no script.

---

### How the findings were verified

The proof-of-concept scripts ran the real `server.js` from each version on a temporary database. They were never run against your `data/` folder.
- **v2:** run in an isolated workspace copy that was confirmed byte-identical to `Claude outputs/FishMessaging/FishMessaging/` by SHA-256.
- **v1:** run on your computer's Linux environment, from a temporary folder outside the project, which was deleted afterwards.

`git status` in the repository was clean after testing.
