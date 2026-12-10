# Academic OS

A personal academic planning system: courses, tasks, scheduled study sessions, recurring study, workload and deadlines. It is built so that Moodle data can flow in later without changing the manual planning system.

> **Moodle sign-in is built but not yet tried against the real university login.** It is tested against a fake Moodle + login page. See [docs/moodle-feasibility.md](docs/moodle-feasibility.md) and "Moodle sign-in" below.

## Status

| Area | State |
|---|---|
| Courses (manual, any institution or none), tasks, sessions, recurrence | Working; unit, API and browser tests |
| Per-user workspaces (owner on every row, enforced in every query) | Working; cross-user isolation tests |
| Optimistic concurrency (version on every mutable record; stale writes get 409) | Working; multi-device regression tests and a browser conflict check |
| Per-user calendar connections (encrypted feed URL, owner-bound) | Working with tests; the Moodle calendar export itself is **not verified on real data** |
| Legacy-data claim (explicit, owner-only, one-time, atomic) | Working; tested with a forced mid-transaction failure |
| "Today": quick add, suggested focus, pace needed per day, missed-session recovery, course balance | Working, rule-based and transparent |
| Export: full JSON backup, `.ics` calendar file | Working (standard downloads) |
| Integration boundary (`SourceAdapter` → three-way merge) | Working, tested with hand-written fixtures |
| Core 3: topics, 1–5 recall ratings, mastery, weak areas, exam-aware spaced reviews, prerequisites and study order | Working; unit + repository tests, API checked by hand end-to-end in the local Workers runtime |
| Core 4: weekly study hours, auto-planner within the daily budget (button or 6-hourly cron), focus topic on Today | Working; unit + repository tests, API checked by hand end-to-end in the local Workers runtime |
| Quiz links: each topic can hold a link to its quiz (e.g. on Moodle); reviews and the focus card show an “Open quiz” button next to the 1–5 rating. The app does not write or run quizzes | Working; API tests (http(s) only) and a browser run |
| Core 5: phone reminders (Web Push, one message a day at your hour: today's sessions, due reviews, next exam, overdue) | Working; payload encryption matches the RFC 8291 test vector, VAPID signature verified, API/cron tests; in the browser the service worker shows the notification; in the Workers runtime the cron built, encrypted and sent a reminder that FCM accepted (410 for the test token). **Not yet tried on a real phone** |
| Focus helpers: a daily quote (20 real, sourced quotes on order, focus and saying no) on Today and in the morning reminder; an exam countdown on Today (days left, prep done, whether the rest is planned or how much a day is missing, weak topics per exam); a weekly summary on the Week page and as a Sunday notification | Working; unit + API + cron tests, checked in the browser on desktop and iPhone size |
| Moodle sign-in: each user saves their Moodle username/password once (sealed); every 3 hours the app signs in (Moodle form or university SSO via SAML), imports every enrolled course and the timeline deadlines, and copies course files (File resources and Folders) to the in-app Files page and/or the user's Google Drive (`drive.file` scope, folder per course) | Tested against a fake Moodle + identity provider and fake Drive; UI checked in the local Workers runtime with sample data. **Not tried against a real Moodle or a real Google account.** Fails plainly if the login asks for a code (MFA) |
| Public sign-up, offline/PWA, visual design | Not started (see "Before going public") |

## Architecture

One Cloudflare Worker serves the UI (static assets) and the JSON API (`/api/*`). It also runs a 6-hourly cron that rolls recurring occurrences forward and syncs Moodle when that is configured. Data lives in one D1 (SQLite) database. Cloudflare Access sits in front for login.

```
src/domain/   pure logic: types, validation, timezone math, recurrence, workload
src/repo/     SQL for courses, tasks, sessions, recurrence rules, overview
src/sync/     integration boundary: types.ts (SourceAdapter), merge.ts, ical.ts, moodle-ical.ts
src/worker/   HTTP router (api.ts), Access JWT check (auth.ts), entry + cron (index.ts)
web/src/      Preact UI (functional styling only)
migrations/   D1 schema
test/         vitest; real migrations on node:sqlite through a D1-shaped adapter
```

Key rules:
- **Task ≠ session.** A task has an estimate. Sessions are time blocks for doing it. Remaining effort = estimate − done sessions (actual minutes if recorded), and unscheduled = remaining − future planned sessions. Completing a task skips its future planned sessions.
- **Recurrence** creates real, individual task rows (plus a planned session when a time is set) only 21 days ahead. It never backfills the past and is idempotent through a unique `(rule, date)` index. Editing or deleting a rule regenerates or removes only occurrences you have not touched.
- **Sync ownership.** The source (a calendar feed) owns title, type, deadline, link, description and course. You own status, priority, estimate, notes, sessions and files. Each Moodle-owned field gets a three-way merge: if you didn't change it, it follows Moodle; if you did, your value stays and a conflict is recorded. Items missing upstream are flagged, never deleted. Tasks you delete are never resurrected.
- Times are stored as UTC instants. Recurrence and "today" use local dates in each user's own timezone, so DST is handled.

### Why Cloudflare

The background job is tiny: a few HTTP fetches and a few hundred rows per day. Free-tier limits below are taken from Cloudflare's documentation and **were not re-checked today**; confirm them on the pricing pages before relying on them.
- Workers Free: 100k requests/day, 10 ms CPU per invocation, 5 cron triggers per account. Static asset requests are free.
- D1 Free: 5M rows read/day, 100k rows written/day, 5 GB total storage. Time Travel gives point-in-time restore for 7 days.
- R2 (only for files, later): 10 GB-month storage free and no egress fees, but a payment method is required to enable it.
- Access (Zero Trust Free): up to 50 users. Sign-up may ask for a payment method.

Expected cost for one student: **$0/month**. Alternatives considered:
- Supabase Free pauses inactive projects, which breaks unattended sync.
- Vercel Hobby cron is limited to daily runs.
- GitHub Actions cron has no database and is delayed or disabled on inactive repos.

## Run locally

```bash
npm install
cp .dev.vars.example .dev.vars          # DEV_NO_AUTH=1, honoured on localhost only
npm run db:migrate:local
npm run build && npm run worker:dev     # http://localhost:8787
npm run check                           # typecheck + tests + build + deploy dry-run
```

## Deploy (when you decide to)

1. Run `npx wrangler login`, then `npx wrangler d1 create academic-os`, and put the printed id into `wrangler.jsonc`.
2. Run `npm run db:migrate:remote`, then `npm run deploy`.
3. In Cloudflare Zero Trust, create a self-hosted Access application for the Worker's custom domain, with a policy that allows only your e-mail. Put its AUD tag and team domain into `ACCESS_AUD` and `ACCESS_TEAM_DOMAIN` and your address into `ALLOWED_EMAILS` (Worker variables). All three are required: without them, the API returns 503. `workers_dev` is off, so the only route in is the Access-protected one.
4. Create the integration key: `openssl rand -base64 32 | npx wrangler secret put INTEGRATION_KEY`. Without it, calendar connections are unavailable (nothing is stored in clear).
   **Calendar feeds are off until you set `ICAL_ALLOWED_HOSTS`** (a comma-separated list of exact host names, for example `calendar.example.edu`). Feeds can only point to listed hosts, and the list is checked again before every request. This is a deliberate fail-closed default: the Worker must not fetch arbitrary URLs for authenticated users.
5. Optional, phone reminders: `node scripts/vapid-keys.mjs`, then `npx wrangler secret put VAPID_PRIVATE_KEY` (the private line) and set `VAPID_PUBLIC_KEY` and `VAPID_SUBJECT` (`mailto:` your address) as variables. Each user turns reminders on per device in Settings. On iPhone, add the app to the Home Screen first (iOS 16.4+).
6. Optional, to restore data from before accounts existed: set `LEGACY_OWNER_EMAIL` to your address, sign in, then use Settings → "Claim unowned data" once.
7. Backups: D1 Time Travel, plus `npx wrangler d1 export academic-os --remote --output backup.sql` whenever you want an offline copy.

## Devices

A responsive web app: standard HTML, CSS and JS only, with no platform-specific APIs.

| Level | What it covers |
|---|---|
| **Verified by automated tests** | Server logic, data isolation, migrations (unit and API tests); one keyboard-only flow (open a task, focus trap, Escape returns focus); `.ics`/`.json` downloads; recovery action. Run in Chromium against the local Workers runtime. |
| **Simulated only** (Chromium device emulation, `scratchpad` audit) | No horizontal overflow and touch targets ≥ 32 px on 320 px phone, iPhone 13, Pixel 7, 768 px tablet portrait, iPad Pro 11 / Galaxy Tab S4 landscape, 600/900 px intermediate, 1366 and 1920 desktop, for every view and the task dialog. |
| **Not tested** | Real Safari/WebKit and Firefox engines, real iOS/iPadOS/Android/ChromeOS devices, on-screen keyboards, screen readers, browser zoom at 200%, the native date/time pickers on each platform. |

Files: the server has no file storage yet. Tasks hold links. Exports are plain downloads, which every browser saves to its normal download location. A web app cannot write into a device's file system in the background on any platform, so a future "download course files" feature will also be a user-started download, for example a zip per course.

## Accounts, concurrency and integrations

- **Ownership.** Every row belongs to one user. Every query filters by owner, and child rows (sessions, files) are reached only through a task that was verified as the caller's. A request without a valid identity never reaches the data layer (`authenticate` fails closed: 401/403/503).
- **Legacy rows.** Rows created before accounts have no owner and are invisible to everyone. Signing in never assigns them. Only `LEGACY_OWNER_EMAIL` can claim them, once (a single-row claim table), in one transaction that rolls back on any failure.
- **Concurrency.** Every mutable record carries a `version`. Updates must send the version they read. A stale update gets `409` with the current record and changes nothing; a missing version gets `428`. Side effects (for example, skipping sessions when a task is completed) are guarded by the same version check. Calendar imports bump the version, so an open editor sees the change instead of overwriting it.
- **Calendar feeds (outbound fetch).** A feed URL must be `https`, have no credentials and no explicit port, name a public host (no IP literal, no single-label or localhost name), and its host must be in `ICAL_ALLOWED_HOSTS`. The check runs on input and again before every request. Redirects are not followed. Each request has a 10 s timeout, the body is capped at 2 MiB (streamed, cut off at the cap), and an import is refused above 500 events. Errors are reported as fixed codes (`feed_unreachable`, `feed_redirect`, `feed_not_calendar`, …). No URL and no response text is stored, logged, or returned. A run holds a per-integration lease (5 min, expires on its own), and a manual "Sync now" is refused within 5 minutes of the last sync. The URL is sealed with AES-256-GCM under `INTEGRATION_KEY` and bound to its owner and row, so a copied ciphertext fails to open.
- **Known limits of this approach.** The Workers runtime does not let code pin the IP address it connects to, so DNS answers for an allowed name are trusted as the platform gives them (no DNS-rebinding protection beyond that). The allowlist is exact-match, and because redirects are not followed, an allowed host cannot send the Worker on to a second destination. Whether the platform itself blocks requests to private address space was not verified in this environment.

- **Phone reminders (Web Push).** The browser's subscription (push-service URL + public keys) is stored per user and device (at most 10). The Worker only ever sends to known push services (FCM, Mozilla, Apple, Windows; https, no port), so a forged subscription cannot make it fetch another URL. Payloads are encrypted for the device (RFC 8291) and signed with the server's VAPID key (RFC 8292) using WebCrypto only. The cron now runs hourly: reminders go out in the first run in the 3 hours after the user's hour, once per local day (the day is claimed before sending), and nothing is sent on an empty day. Devices that answer 404/410, or fail 5 times in a row, are removed. The other cron jobs still run every 6 hours.

- **Planning.** "Suggested focus" uses ordered rules, not a score: overdue work; then deadline work by the daily amount it still needs; then undated work by priority, favouring the least-studied course. Suggestions are capped by the daily study budget minus what is already planned today.

### Before going public

1. **Sign-up and account deletion**, with their own identity provider. Account deletion must remove all of a user's rows (rows cascade from `users`).
2. **Rate limits and quotas** per user; free-tier limits are shared.
3. **Delete is not versioned.** Deleting a task that another device just edited deletes it. Acceptable for a single student; revisit for shared data.
4. **Key rotation** for `INTEGRATION_KEY` (the schema stores `key_id`; the loader supports one key today). Rotating the key without a re-seal step makes every stored feed unreadable; users then reconnect.
5. **Migrations are not atomic across files.** A migration file is one or more statements; D1 batches are transactional, but applying a file that fails part-way can leave the schema partly changed. Recovery: check `d1_migrations` and the schema (`wrangler d1 execute … --command ".schema"`), finish or undo the partial change by hand, then re-apply. Keep each new migration to one logical change and additive where possible.
6. **Availability** is a single daily number. Per-weekday or per-date availability needs its own table and UI.
7. **Backups**: D1 Time Travel plus the JSON export. Add a scheduled off-platform export before real data matters.

## Moodle sign-in (security notes)

- **What is stored:** the Moodle site, username and the password sealed with AES-256-GCM under `INTEGRATION_KEY`, bound to the owner and row (a copied ciphertext does not open). The API never returns it; nothing logs it. "Disconnect" deletes it.
- **Where it goes:** only to the hosts in `MOODLE_ALLOWED_HOSTS` (the Moodle site and its login host). Every redirect hop is checked against that list; anything else is refused before the request is made.
- **Often this is the user's whole university account** (mail, grades, registration), not only Moodle. Settings says so next to the password field.
- **Login with a code (MFA) cannot be automated.** The sync stops with `moodle_mfa_required`; the calendar link remains as a fallback.
- **Files:** at most 25 MB each, 15 per run (the rest follow next run). Served only as attachments (`application/octet-stream`, `nosniff`), never rendered on the app's origin. Google Drive uses the `drive.file` scope: the app sees only what it created. The refresh token is sealed like the password; the consent `state` is random, single-use, bound to the user and expires in 10 minutes.
- **Deploy:** run migration 0010, `wrangler r2 bucket create academic-os-files`, set `MOODLE_ALLOWED_HOSTS` (e.g. `moodle.tau.ac.il,nidp.tau.ac.il`) and optionally `MOODLE_DEFAULT_SITE`. For Drive: create an OAuth client (Web application) in Google Cloud with the Drive API on, redirect URI `https://<your app>/api/drive/callback`, then set `GOOGLE_CLIENT_ID` and `wrangler secret put GOOGLE_CLIENT_SECRET`. A sync makes many requests (one per file resource); the Workers Paid plan's request limit is assumed.
