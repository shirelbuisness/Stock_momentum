# Academic OS Handoff — Next Session

**Status:** Foundation + Core 3 (learning layer) + Core 4 (auto-planning) + Core 5 (quiz links, phone reminders, API tests) + focus helpers (daily quote, exam countdown, weekly summary) + Moodle sign-in with course files (app and/or Google Drive) built. 174 tests passing.  
**Branch:** foundation on `claude/academic-os-foundation-c7qjvh`; Core 3 + 4 in PR #2 from `claude/project-thread-4me4ws`  
**Date:** 2026-12-09  
**Next:** Shilly tries it on one real course; then the Moodle probe on real TAU data (see section 6)

---

## 0. Core 3 + Core 4 (built 2026-12-09, PR #2)

Built in a separate session, then merged onto this foundation (per-user rows, versions, budget).
Design was simplified from the plan in the old section 6: self-ratings instead of an evidence table,
exams are ordinary `quiz`/`exam_prep` tasks instead of an `exam_schedule` table.

**Core 3: learning layer** (`migrations/0005_learning.sql`, `src/domain/mastery.ts`, `src/repo/topics.ts`, `web/src/topics.tsx`)
- `topics` (user_id, version), `topic_ratings`, `task_topics`, `topic_prerequisites`; `tasks.review_topic_id`.
- Ratings 1–5 with fixed meanings (1 couldn't recall … 5 could teach it). Mastery = recency-weighted mean (half-life 30 d); weak < 3 or unrated; stale after 30 d.
- Spaced review ladder 1/3/7/14/30 d (≤2 resets, 3 holds, 4–5 climbs), pulled to the day before an upcoming exam. Review tasks: 20 min, created 3 days ahead, ≤ 6/day, one open per topic, idempotent. Exams ≤ 14 d away give unrated topics a "First review". Deleting a pending review skips it one interval.
- An exam task with no linked topics covers its whole course. Prerequisites: loop-free, cross-course allowed; study order = prerequisites first, then nearest exam, then weakest; a low rating returns the topic's weak prerequisites.
- Rating from a review task marks that task done (version bumped). Rating changes review state without bumping the topic's version.
- Today integration: review suggestions get reason `review`; future-dated reviews are never pulled forward; reviews are not "at risk"; `overview.weak_areas` (top 5) and `overview.focus` (weakest topic before an exam ≤ 21 d).

**Core 4: auto-planning** (`migrations/0006_planner.sql`, `src/domain/planner.ts`, `src/repo/planner.ts`, `web/src/planner.tsx`)
- `study_windows` (per user, per weekday), `users.auto_plan`, `study_sessions.auto`.
- `POST /api/plan/auto`: books sessions for open tasks' unscheduled effort into study windows for 14 days. Earliest deadline first, 25–90 min chunks, 10 min breaks, one session per task per day unless a deadline needs more, never before a review's own date, never above `daily_study_minutes` per day (existing sessions count). Replaces only its own untouched sessions (auto = 1, version 1). Reports deadlines it can't meet.
- Cron: `materializeReviewsAll` + `autoPlanAll` (users with auto_plan on), after calendar sync.
- UI: "Plan my next 2 weeks" on Today; Settings → Study hours card with the auto re-plan switch.
- Fixed: web client POSTs to `/api/sync/run` without a JSON body were rejected with 415.

**Tests:** `test/core3.test.ts`, `test/core4.test.ts` (incl. cross-user isolation and daily budget). `npm run check` green. Exercised end-to-end in `wrangler dev` + Playwright (Asia/Jerusalem).

---

## 0b. Core 5 (in progress, same PR #2): the app rates, imports and reminds for you

Order agreed with Shilly: 1 quizzes from notes, 2 semester import, 3 phone reminders, 4 API tests for the new routes.

**Changed 2026-12-10 (Shilly's decision): no Claude inside the app.** The in-app quizzes from notes and the syllabus import were built, then removed before merging: Shilly takes quizzes on Moodle and doesn't want them in the app. Instead each topic has `quiz_url` (migration 0007_quiz_links, http(s) only), shown as "Open quiz ↗" on the topic, on its review task and on the Today focus card; rating stays the manual 1–5. No Anthropic SDK, no API key. (The removed code is in the PR 2 history, commits 191c35c and 87cca59, if it is ever wanted again.)

**5.3 Phone reminders: done** (`migrations/0008_push.sql`, `src/push/webpush.ts`, `src/repo/push.ts`, `web/src/reminders.tsx`, `web/public/sw.js` + manifest + icons, `scripts/vapid-keys.mjs`, `test/core5-push.test.ts`)
- Settings → Phone reminders: turn on per device, pick the hour (default 08:00), send a test. One message a day: today's sessions (first one's time), due reviews, next exam ≤ 14 days, overdue count; none on an empty day.
- Web Push implemented with WebCrypto (no npm dependency): RFC 8291 encryption (matches the RFC's Appendix A vector byte for byte), VAPID ES256 JWT (signature verified in tests). Push-service allowlist, device cap 10, dead devices removed.
- Cron changed to hourly (`17 * * * *`); reminders every hour, the old jobs only at UTC hours 0/6/12/18.
- Config: `VAPID_PUBLIC_KEY`, `VAPID_SUBJECT` (vars), `VAPID_PRIVATE_KEY` (secret).
- Verified: 8 tests; browser: card, permission, service worker registered, a push delivered through Chrome DevTools shows the right notification; workerd: `__scheduled` run claimed the day, built the reminder, sent it, FCM answered 410 for the fake token (so it accepted our VAPID + encryption) and the device was removed.
- **Not verified:** a real phone (Android Chrome, iPhone home-screen app), tapping the notification, Firefox/Safari push services.

**5.4 API tests: done** (`test/core34-api.test.ts`; push routes in `test/core5-push.test.ts`)
- Every Core 3/4 route through `handleApi`: status codes (201/200/400/404/405/409/428), every topic route refuses another user's topic (404), lists never leak, rating validation, review completion, prerequisite loops/self-links, task-topic linking, study-window validation, auto-plan (no overlaps even with overlapping windows, inside study hours, ≤ daily budget, re-plan replaces instead of adding), `auto_plan` type check.
- Mutation-checked: weakening two assertions made the tests fail, so they test what they claim.

**5.5 Focus helpers: done** (`src/domain/quotes.ts`, `src/domain/exams.ts`, `src/repo/weekly.ts`, `migrations/0009_weekly_summary.sql`, `test/core6-focus.test.ts`)
- Daily quote: 20 quotes, each with author and source, checked before adding (no "attributed to"). Same quote all day, cycles through the list. Shown on Today and at the end of the morning reminder.
- Exam countdown (Today): exam_prep/quiz tasks ≤ 60 days away. Status: ready / on pace (rest is planned) / needs plan (X min a day, fits the daily time) / at risk (more than the daily time) / no estimate. Topics counted per exam: linked topics, else the whole course.
- Weekly summary: `GET /api/weekly-summary`, a card on Week, and a Sunday notification (own tag, so it doesn't replace the daily one) at the reminder hour, claimed by `users.last_weekly_on`.
- Shilly asked for these on 2026-12-10 (quotes; "2 and 4" = weekly summary + exam countdown). No AI.

**5.6 Moodle sign-in + course files: built, not yet tried on the real TAU login** (`src/moodle/{http,login,api,sync}.ts`, `src/drive/google.ts`, `src/repo/{moodle-account,drive,course-files}.ts`, `web/src/moodle.tsx`, `migrations/0010_moodle_account.sql`, `test/moodle.test.ts`)
- 2026-12-10 Shilly decided: no manual course entry; the app keeps her Moodle (TAU) password, encrypted, and signs in itself. Main goal: course materials on her iPad. Each user picks: files in the app (Files page, R2), Google Drive, both, or none.
- Login: Moodle login page → SAML IdP form (fills the username/password fields) → SAMLResponse auto-post back → session + sesskey. Then Moodle's own AJAX endpoint (works even with the mobile web service off): enrolled courses, timeline deadlines. Files: `course/resources.php` per course → File resources (revision from the pluginfile redirect) and Folders. A file is downloaded again only when its revision changes.
- Errors are fixed codes: `moodle_login_failed`, `moodle_mfa_required`, `moodle_unexpected_page`, …
- **Open:** does TAU login ask for a code (MFA)? If yes, auto sign-in can't work. The first real run must be watched with Shilly; this session had no network access to moodle.tau.ac.il (the "Stock_momentum + TAU Moodle" environment has it).

**Before deploying Core 5:** run `npm run db:migrate:remote` (0007–0010), set the three `VAPID_*` values, and note the cron is now hourly.

## 1. What We're Building

**Personal Academic Operating System** — a device-independent web app that helps students understand what they know, plan study strategically, and adapt when reality changes.

**Current state:** Task + schedule tracker with Moodle calendar sync (calendar export, not gradebook). All manual + encrypted.  
**Next sprint:** Add learning objectives, mastery tracking, spaced retrieval, prerequisites.

**Tech Stack:**
- **Frontend:** Preact (TypeScript), responsive HTML/CSS, no frameworks
- **Backend:** Cloudflare Workers (Node.js runtime)
- **Database:** D1 (SQLite)
- **Auth:** Cloudflare Access (JWT, RS256, email-based)
- **Encryption:** WebCrypto AES-256-GCM (integration URLs)
- **Build:** Vite, TypeScript, vitest (unit), Playwright (browser)
- **Deploy:** `wrangler deploy` to Cloudflare (not yet done)

---

## 2. Files Built & Status

### **Schema (Migrations)**
| File | Purpose | Status |
|------|---------|--------|
| `0001_init.sql` | Base schema (courses, tasks, recurrence, sessions, files, links) | ✅ Working |
| `0002_users.sql` | Multi-user (user_id on all tables) | ✅ Working |
| `0003_concurrency_integrations.sql` | Versioning + ical_feed integrations | ✅ Working |
| `0004_sync_lease.sql` | Sync concurrency (lease + cooldown) | ✅ Working |

**Built:** `0005_learning.sql` (Core 3), `0006_planner.sql` (Core 4). See section 0.

### **Core Repo (Data Access)**
| File | Purpose | Status |
|------|---------|--------|
| `src/repo/courses.ts` | Course CRUD, versioned updates | ✅ Working |
| `src/repo/tasks.ts` | Task CRUD, versioning, session-skip guards | ✅ Working |
| `src/repo/sessions.ts` | Study session CRUD, missed-session recovery | ✅ Working |
| `src/repo/recurrences.ts` | Recurrence rule CRUD, 21-day materialization | ✅ Working |
| `src/repo/users.ts` | User profile, timezone, study budget | ✅ Working |
| `src/repo/integrations.ts` | Calendar feed CRUD, encrypted URL, versioning | ✅ Working |
| `src/repo/ownership.ts` | Legacy data claim (atomic batch) | ✅ Working |
| `src/repo/overview.ts` | Today view, workload, suggestions, course balance | ✅ Working |
| `src/repo/util.ts` | Version checks, error handling | ✅ Working |

**Built:** `src/repo/topics.ts` (Core 3), `src/repo/planner.ts` (Core 4).

### **Domain Logic (Pure Functions)**
| File | Purpose | Status |
|------|---------|--------|
| `src/domain/types.ts` | TypeScript interfaces (Course, Task, Session, etc.) | ✅ Working |
| `src/domain/time.ts` | Timezone math, DST handling, local dates | ✅ Working |
| `src/domain/validate.ts` | Input validation helpers | ✅ Working |
| `src/domain/workload.ts` | Effort tracking (estimate, done, remaining, unscheduled) | ✅ Working |
| `src/domain/planning.ts` | suggestToday() (ordered rules, budget-capped) | ✅ Working |
| `src/domain/recurrence.ts` | rrule parsing, materialization | ✅ Working |

**Built:** `src/domain/mastery.ts` (Core 3), `src/domain/planner.ts` (Core 4).

### **Sync & Integration**
| File | Purpose | Status |
|------|---------|--------|
| `src/sync/url-policy.ts` | URL allowlist, host validation, error codes | ✅ Working |
| `src/sync/moodle-ical.ts` | iCalendar parser, event→task mapping, 500-event cap | ✅ Working, **not verified on real Moodle** |
| `src/sync/integrations.ts` | syncIntegration() (lease, cooldown, decrypt, sync, error handling) | ✅ Working |
| `src/sync/merge.ts` | 3-way merge (source, local, user) for calendar events | ✅ Working |
| `src/sync/secrets.ts` | AES-256-GCM seal/open with per-integration AAD | ✅ Working |
| `src/sync/types.ts` | SourceAdapter interface, ExternalCourse/ExternalItem types | ✅ Working |

**Status:** Calendar sync works (manual verification only; TAU Moodle never actually fetched).

### **Worker & API**
| File | Purpose | Status |
|------|---------|--------|
| `src/worker/auth.ts` | Cloudflare Access JWT verification, JWKS refetch throttle | ✅ Working |
| `src/worker/index.ts` | Entry point, cron scheduler, environment config | ✅ Working |
| `src/worker/api.ts` | HTTP router, error handling, all endpoints | ✅ Working |

**Endpoints:**
- `GET /api/me` — user profile + integrations_available
- `GET /api/overview` — today view, workload, suggestions, course balance
- `GET /api/courses`, `POST /api/courses`, `PATCH /api/courses/:id` — course CRUD
- `GET /api/tasks`, `POST /api/tasks`, `PATCH /api/tasks/:id`, `DELETE /api/tasks/:id` — task CRUD
- `GET /api/sessions`, `POST /api/sessions`, `PATCH /api/sessions/:id` — session CRUD
- `GET /api/recurrence-rules`, `POST /api/recurrence-rules`, `PATCH/DELETE` — recurrence CRUD
- `GET /api/integrations`, `POST /api/integrations`, `PATCH /api/integrations/:id`, `DELETE` — integration CRUD
- `POST /api/sync/run` — manual sync (5-min cooldown)
- `GET /api/admin/legacy`, `POST /api/admin/legacy/claim` — legacy data claim
- Scheduled cron: materializeAll() + syncDueIntegrations() every 6 hours

**All endpoints:** Versioning required for PATCH, 428/409 error handling, per-user isolation enforced.

### **Web UI**
| File | Purpose | Status |
|------|---------|--------|
| `web/src/api.ts` | Client fetch wrappers, error handling, 409 conflict flow | ✅ Working |
| `web/src/format.ts` | Date/time/priority labels, human-readable formatting | ✅ Working |
| `web/src/main.tsx` | App init, timezone adoption, error reporting | ✅ Working |
| `web/src/views.tsx` | Today view, task list, quick-add form, course balance, suggestions | ✅ Working |
| `web/src/task-panel.tsx` | Task editor with 409 conflict flow (applyMine/discardMine) | ✅ Working |
| `web/src/settings.tsx` | Timezone, week start, daily budget, integrations, legacy claim | ✅ Working |

**UI Features:**
- Today view with 5-7 suggestions (ranked, capped by budget)
- Workload: open tasks, due in 7 days, at-risk count
- Course balance: % studied per course in last 7d
- Task editor: full edit + conflict resolution
- Settings: integrations (connect, sync, disconnect), legacy claim
- Export: JSON (workspace) + .ics (calendar)
- Responsive: 10 viewports tested (phone to desktop)

**Conflict handling:** 409 returns current record + "stale_version" error. UI shows conflict notice, allows applyMine (changed fields only) or discardMine (reload).

### **Tests**
| File | Tests | Status |
|------|-------|--------|
| `test/domain.test.ts` | Types, validation, time, recurrence | ✅ 20 passing |
| `test/planning.test.ts` | suggestToday(), requiredDailyPace, courseBalance, iCal escaping | ✅ 15 passing |
| `test/repo.test.ts` | CRUD, versioning, user isolation, 404 on cross-user access | ✅ 25 passing |
| `test/sync.test.ts` | 3-way merge, conflict tracking, missing items, event cap | ✅ 15 passing |
| `test/hardening.test.ts` | Legacy claim (owner-only, one-time, atomic), concurrency (409/428), integrations (encryption, AAD, cooldown, lease), multi-device races | ✅ 25 passing |
| `test/security.test.ts` | URL policy (accept/reject), no redirects, timeout, size cap, event cap, non-calendar rejection, host allowlist, AAD binding, JWKS throttle, token length, stale email | ✅ 47 passing |
| `test/worker.test.ts` | Endpoints, error responses, auth (fail-closed), 503 when config missing | ✅ 10 passing |
| `test/multiuser.test.ts` | Cross-user 404, shared cron respects user_id | ✅ 4 passing |

**Total:** 141 tests passing (121 foundation + 20 Core 3/4). Browser conflict test + layout audit also passing.

### **Build & Config**
| File | Purpose | Status |
|------|---------|--------|
| `wrangler.jsonc` | Cloudflare Workers config (cron, bindings, env comments) | ✅ Working |
| `.dev.vars` | Local dev (DEV_NO_AUTH, INTEGRATION_KEY, LEGACY_OWNER_EMAIL, ICAL_ALLOWED_HOSTS) | ✅ Working |
| `.dev.vars.example` | Template | ✅ Working |
| `package.json` | Dependencies, scripts (build, test, dev, deploy) | ✅ Working |
| `tsconfig.json`, `vite.config.ts`, `vitest.config.ts` | TypeScript + build config | ✅ Working |
| `README.md` | Architecture, deploy steps, known limits | ✅ Updated 2026-12-09 |

---

## 3. What Actually Works (Verified)

### **Data & Isolation**
- ✅ Per-user workspaces: every table has user_id, queries filter by owner
- ✅ Versioning: PATCH requires version; stale writes get 409 with current record
- ✅ 428 on missing version (precondition required)
- ✅ Cross-user 404: accessing another user's task returns 404

### **Concurrency**
- ✅ Optimistic locking: session-skip guard in transaction (EXISTS check before UPDATE)
- ✅ Conflict recovery UI: show latest + allow apply-changed-fields-only or discard
- ✅ Calendar sync bumps version: opened editor sees change instead of overwriting

### **Planning & Workload**
- ✅ Today suggestions: overdue → deadline by pace → undated by priority + course balance
- ✅ Budget capping: suggestions stop when daily budget is used
- ✅ Required daily pace: minutes/day needed from today to meet all deadlines
- ✅ At-risk detection: tasks due in 7 days with unscheduled effort > 0
- ✅ Course balance: 7-day study distribution, flags neglected courses
- ✅ Missed-session recovery: marks planned sessions that passed without being done/skipped

### **Integrations**
- ✅ Encrypted URL storage (AES-256-GCM, random IV, per-integration AAD)
- ✅ Manual calendar sync: 5-min cooldown, per-integration lease (5 min expiry)
- ✅ 3-way merge: source owns title/deadline/type; user owns priority/status/sessions; conflicts tracked
- ✅ Error codes only (no URL/body leaked): feed_unreachable, feed_redirect, feed_http_status, feed_too_large, feed_not_calendar, feed_host_not_allowed, import_failed, sync_too_soon, sync_in_progress, secret_unreadable
- ✅ URL allowlist: exact-host only, no IP/localhost/redirects, 10s timeout, 2 MiB cap, 500 events cap
- ✅ No redirects followed: 3xx treated as error

### **Auth & Security**
- ✅ Cloudflare Access JWT (RS256, aud/iss/exp/nbf checks, fail-closed)
- ✅ Email allowlist (checked inside Worker, not just in Access)
- ✅ JWKS refetch throttled: 1/minute per team (no AMPLIFICATION)
- ✅ Token length capped: 8192 bytes (reject before parsing)
- ✅ Email refreshed on every sign-in: ownership check uses fresh identity
- ✅ DEV_NO_AUTH: localhost-only (rejected on other hosts)
- ✅ No credentials in URL: feeds don't pass auth tokens in body

### **Legacy Data**
- ✅ Explicit one-time claim: single-row table (id=1), atomic batch, rolls back on failure
- ✅ Owner-only: only LEGACY_OWNER_EMAIL can claim
- ✅ Atomic: INSERT ownership_claims + UPDATE courses/tasks/recurrence_rules/sync_runs + UPDATE external_links in one batch

### **Export**
- ✅ JSON export: full workspace (no secrets, no URLs, no tokens)
- ✅ .ics export: standard calendar format, iCal escaping, line folding

### **UI**
- ✅ Responsive layout: 10 viewports (320px phone to 1920px desktop)
- ✅ Touch targets: ≥44px on coarse pointers
- ✅ Keyboard: focus trap in dialogs, Escape returns focus, Shift+Enter submits
- ✅ RTL-ready: `dir="auto"` on user text
- ✅ Conflict flow: notice + applyMine (changed fields only) + discardMine (reload)

---

## 4. What's Unfinished / Broken

### **Moodle Integration**
- ❌ **Never fetched from real TAU Moodle.** Only tested with hand-written fixtures.
- ❌ No gradebook sync (only calendar export; grades need separate API or manual entry).
- ❌ No course structure import (topics are manual).
- ⚠️  Moodle calendar export URL is a secret bearer token; must be treated as sensitive.

### **Learning Layer (Core 3, built; gaps)**
- ❌ No exam readiness forecast (coverage %, pace to exam) yet
- ❌ No quiz/grade evidence: mastery is self-rated only
- ❌ No bulk topic import (syllabus paste)
- ❌ No push reminders (needs PWA)

### **Product Features (Deferred)**
- ❌ Public sign-up (only single email via Access allowlist)
- ❌ Account deletion (rows must cascade from users table)
- ❌ File storage (task_files table exists, but R2 integration not done)
- ❌ Rate limits (all users share free-tier limits)
- ❌ Key rotation (schema supports key_id, but loader only handles 1 key)
- ❌ Delete versioning (delete is unversioned; can lose concurrent edits)

---

## 5. Current Errors & Blockers

### **Local Dev**
- Worker runs at `http://localhost:8787` (Cloudflare dev server)
- Browser access from other machines: blocked (localhost-only)
- Moodle calendar export URL requires manual retrieval (can't automate without full OAuth)

### **Known Limits (Documented in README)**
- **D1 migration atomicity:** Files are not atomic (SQLite semantics; recovery by hand if partial failure)
- **DNS rebinding:** No IP pinning available on Cloudflare Workers; allowlist is name-based only
- **Private-address fetches:** Unknown if Workers blocks 10.0.0.0/8, 192.168.0.0/16 (untested)
- **Survivorship bias:** Alpaca asset list (Moodle's course list) only current; deleted items are missing from sync
- **Event cap:** 500 events per import (measured in Node; untested in Workers runtime)

### **Not Verified**
- Real Moodle data (calendar export format assumed; never tested with TAU)
- Real student usage (synthetic test data only)
- Cloudflare Access behavior (tested locally with DEV_NO_AUTH; real Access JWT untested)
- Workers runtime: CPU budget, D1 batch limits, redirect handling with redirect:'manual'

---

## 6. Next Steps

1. Shilly uses it on one real course: Settings → Study hours, add topics, add the exam task, press "Plan my next 2 weeks", rate reviews from Today.
2. Moodle calendar probe on real TAU data (deadlines arrive by themselves; biggest effort reducer left).
3. Exam readiness card (coverage of exam topics, minutes/day needed), using `topics` + exam tasks.
4. PWA + push reminders; bulk topic import; learn estimates from actual minutes.
5. Deferred as before: files (R2), visual design (show options first), public sign-up, account deletion.

## 7. Git & Deployment

- Foundation: `claude/academic-os-foundation-c7qjvh`. Core 3 + 4: PR #2 from `claude/project-thread-4me4ws` into it (base merged in, conflicts resolved).
- Push only when Shilly says so.
- Deploy needs, in addition to the foundation's settings, nothing new: migrations 0005/0006 run with `npm run db:migrate:remote`.

## 8. Resume Checklist (Next Session)

- [ ] Read this HANDOFF.md (section 0 first)
- [ ] `cd academic-os && npm ci && npm run check`
- [ ] Check PR #2 state
- [ ] Ask Shilly what real use showed, then pick from section 6
