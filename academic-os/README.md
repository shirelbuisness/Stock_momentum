# Academic OS

A personal academic planning system: courses, tasks, scheduled study sessions, recurring study, workload and deadlines. It is built so that Moodle data can flow in later without changing the manual planning system.

> **Moodle:** a real TAU calendar export imports correctly (checked locally on 2026-12-30). It carries courses and deadlines only: no topics, grades or files. No running deployment is connected yet. Background: [docs/moodle-feasibility.md](docs/moodle-feasibility.md).

## Status

| Area | State |
|---|---|
| Courses (manual, any institution or none), tasks, sessions, recurrence | Working; unit, API and browser tests |
| Per-user workspaces (owner on every row, enforced in every query) | Working; cross-user isolation tests |
| Optimistic concurrency (version on every mutable record; stale writes get 409) | Working; multi-device regression tests and a browser conflict check |
| Per-user calendar connections (encrypted feed URL, owner-bound) | Working with tests; a real TAU export was imported locally |
| Legacy-data claim (explicit, owner-only, one-time, atomic) | Working; tested with a forced mid-transaction failure |
| "Today": quick add, suggested focus, pace needed per day, missed-session recovery, course balance | Working, rule-based and transparent |
| Learning engine: topics, mastery, spaced review, prerequisites, focus order | Working; unit, API and browser tests |
| Export: full JSON backup, `.ics` calendar file | Working (standard downloads) |
| Integration boundary (`SourceAdapter` → three-way merge) | Working, tested with hand-written fixtures |
| Public sign-up, file storage, offline/PWA, visual design, study-availability per weekday | Not started (see "Before going public") |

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
- **Sync ownership.** The source (a calendar feed) owns title, type, deadline, link, description and course. You own status, priority, estimate, notes, sessions and files. Each Moodle-owned field gets a three-way merge: if you didn't change it, it follows Moodle; if you did, your value stays and a conflict is recorded. Items missing upstream are flagged, never deleted. An edit you save while an import is running is kept, and the import merges on its next run. Tasks you delete are never resurrected.
- **What counts as work.** Imported late-submission boxes ("תיבת הגשה למאחרים") and items Moodle no longer lists stay visible, but add nothing to the workload, suggestions or course balance until you use them: set an estimate, start, plan a session, or rename the box. The rule is derived on read (`countsAsWork`).
- **Exams.** The Moodle calendar had no exam dates. `POST /api/exams` takes a course, a local date and optionally a time, title, estimate and topics. It creates an exam-preparation task linked to the chosen topics, or to all topics in the course. On screen, use "+ Task" with type Exam prep; that does not link topics by itself.
- Times are stored as UTC instants. Recurrence and "today" use local dates in each user's own timezone, so DST is handled.

### Why Cloudflare

The background job is tiny: a few HTTP fetches and a few hundred rows per day. The Workers, D1 and Access sign-up facts below were checked in Cloudflare's documentation on 2026-12-30; the R2 limits and the Access user count were not.
- Workers Free: 100k requests/day, 10 ms CPU per invocation, 5 cron triggers per account. Static asset requests are free.
- D1 Free: 5M rows read/day, 100k rows written/day, 5 GB total storage. Time Travel gives point-in-time restore for 7 days.
- R2 (only for files, later): 10 GB-month storage free and no egress fees, but a payment method is required to enable it.
- Access (Zero Trust Free): up to 50 users. Sign-up asks for payment details even on the free plan, without charging.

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

Nothing is deployed. The step-by-step guide is [docs/deploy.md](docs/deploy.md): address, sign-in, secrets, checks, connecting the calendar, errors, rollback and backups.

- The API returns 503 until `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` and `ALLOWED_EMAILS` are set, and the app has no public address until you choose one.
- Calendar connections need `INTEGRATION_KEY`. Feeds may only point to hosts in `ICAL_ALLOWED_HOSTS` (now `moodle.tau.ac.il`); this is checked again before every request.
- Optional, to restore data from before accounts existed: set `LEGACY_OWNER_EMAIL` to your address, sign in, then use Settings → "Claim unowned data" once.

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
- **Calendar feeds (outbound fetch).** A feed URL must be `https`, have no credentials and no explicit port, name a public host (no IP literal, no single-label or localhost name), and its host must be in `ICAL_ALLOWED_HOSTS`. The check runs on input and again before every request. Redirects are not followed. Each request has a 10 s timeout, the body is capped at 2 MiB (streamed, cut off at the cap), and an import is refused above 500 events. Errors are reported as fixed codes (listed in [docs/deploy.md](docs/deploy.md)). A download that was cut off, or a calendar that suddenly lost everything (3 or more upcoming items), is refused rather than read as deletions. No URL and no response text is stored, logged, or returned. A run holds a per-integration lease (5 min, expires on its own), and a manual "Sync now" is refused within 5 minutes of the last sync. The URL is sealed with AES-256-GCM under `INTEGRATION_KEY` and bound to its owner and row, so a copied ciphertext fails to open.
- **Known limits of this approach.** The Workers runtime does not let code pin the IP address it connects to, so DNS answers for an allowed name are trusted as the platform gives them (no DNS-rebinding protection beyond that). The allowlist is exact-match, and because redirects are not followed, an allowed host cannot send the Worker on to a second destination. Whether the platform itself blocks requests to private address space was not verified in this environment.

- **Planning.** "Suggested focus" uses ordered rules, not a score: overdue work; then deadline work by the daily amount it still needs; then undated work by priority, favouring the least-studied course. Suggestions are capped by the daily study budget minus what is already planned today.

## Learning engine

Only facts are stored: topics, prerequisites, task links and results (0–100). Everything else is derived on read by `src/domain/learning.ts`, so the rules, or a full scheduler such as FSRS, can replace these without a data migration.

- **Mastery** is a weighted average of the last 5 results; newer results count more and self-checks count half. Below 70 is *weak*, from 70 *solid*. *Strong* needs 85 plus tests of 85 or more on two different days, so self-checks alone never reach it.
- **Review** intervals are 1, 3, 7, 14, 30 and 60 days. An on-time result of 85+ moves to the next interval, 70–84 repeats it, below 70 restarts. Early reviews never lengthen it. A review is brought forward to the day before a linked deadline.
- **Prerequisites** are advice, not locks. Cycles are rejected.
- **Focus order:** topics needed by a deadline within 14 days, due reviews, other weak topics, then new topics whose prerequisites are solid. Unmet prerequisites are listed before the topic that needs them.

Endpoints: `GET/POST /api/topics`, `PATCH/DELETE /api/topics/:id`, `POST /api/topics/:id/evidence`, `DELETE /api/evidence/:id`.

Why these rules (thresholds and exact intervals are our own choices):
- The best review gap grows with the time until the test: roughly 20–40% of a one-week delay, 5–10% of a one-year delay ([Cepeda et al. 2008](https://pubmed.ncbi.nlm.nih.gov/19076480/)).
- Repeated retrieval over several sessions raised course exam scores by about a letter grade ([summary of Rawson, Dunlosky & Sciartelli 2013](https://www.retrievalpractice.org/archive/2018/successive-relearning)).
- Immediate self-judgements tend to be overconfident ([Bjork, Dunlosky & Kornell](https://bjorklab.psych.ucla.edu/wp-content/uploads/sites/13/2016/07/RBjork_Dunlosky_Kornell_2012.pdf)).
- Khan Academy also uses a 70% line and requires later tests to reach its top level ([help page](https://support.khanacademy.org/hc/en-us/articles/115002552631)). Math Academy orders topics by a prerequisite graph ([how it works](https://mathacademy.com/how-it-works)).
- [FSRS](https://expertium.github.io/Algorithm.html) models single flashcards; a course topic is broader, so it is not used here.

### Before going public

1. **Sign-up and account deletion**, with their own identity provider. Account deletion must remove all of a user's rows (rows cascade from `users`).
2. **Rate limits and quotas** per user; free-tier limits are shared.
3. **Delete is not versioned.** Deleting a task that another device just edited deletes it. Acceptable for a single student; revisit for shared data.
4. **Key rotation** for `INTEGRATION_KEY` (the schema stores `key_id`; the loader supports one key today). Rotating the key without a re-seal step makes every stored feed unreadable; users then reconnect.
5. **Migrations are not atomic across files.** A migration file is one or more statements; D1 batches are transactional, but applying a file that fails part-way can leave the schema partly changed. Recovery: check `d1_migrations` and the schema (`wrangler d1 execute … --command ".schema"`), finish or undo the partial change by hand, then re-apply. Keep each new migration to one logical change and additive where possible.
6. **Availability** is a single daily number. Per-weekday or per-date availability needs its own table and UI.
7. **Backups**: D1 Time Travel plus the JSON export. Add a scheduled off-platform export before real data matters.
