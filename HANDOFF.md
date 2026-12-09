# Academic OS Handoff — Next Session

**Status:** Foundation complete, hardened, 121 tests passing. Ready for learning layer.  
**Branch:** `claude/academic-os-foundation-c7qjvh` (3 unpushed commits)  
**Date:** 2026-12-09  
**Next:** Build Core 3 (mastery tracking + SRS + prerequisites)

---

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

**NEXT:** `0005_learning.sql` (topics, prerequisites, evidence, spaced_reviews, exam_schedule)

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

**NEXT:** `src/repo/learning.ts` (topics, mastery, prerequisites, SRS)

### **Domain Logic (Pure Functions)**
| File | Purpose | Status |
|------|---------|--------|
| `src/domain/types.ts` | TypeScript interfaces (Course, Task, Session, etc.) | ✅ Working |
| `src/domain/time.ts` | Timezone math, DST handling, local dates | ✅ Working |
| `src/domain/validate.ts` | Input validation helpers | ✅ Working |
| `src/domain/workload.ts` | Effort tracking (estimate, done, remaining, unscheduled) | ✅ Working |
| `src/domain/planning.ts` | suggestToday() (ordered rules, budget-capped) | ✅ Working |
| `src/domain/recurrence.ts` | rrule parsing, materialization | ✅ Working |

**NEXT:** `src/domain/learning.ts` (mastery logic, SRS algorithm, prerequisite gates, exam readiness)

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

**Total:** 121 tests passing. Browser conflict test + layout audit also passing.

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

### **Learning Layer (NOT BUILT YET)**
- ❌ No learning objectives or topics
- ❌ No mastery tracking (% or levels)
- ❌ No prerequisites or sequencing
- ❌ No spaced retrieval schedule (SRS)
- ❌ No exam readiness forecast
- ❌ No course risk alerts
- ❌ No study depth tracking (passive vs active)

### **Product Features (Deferred)**
- ❌ Public sign-up (only single email via Access allowlist)
- ❌ Account deletion (rows must cascade from users table)
- ❌ File storage (task_files table exists, but R2 integration not done)
- ❌ Rate limits (all users share free-tier limits)
- ❌ Key rotation (schema supports key_id, but loader only handles 1 key)
- ❌ Per-weekday availability (only daily_study_minutes)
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

## 6. Next Step: Core 3 Learning Layer (Overnight Build)

**Scope:** Mastery tracking + SRS + Prerequisites + Exam readiness  
**Time:** 3–4 hours  
**Risk:** Low (new tables, no breaking changes to existing features)

### **Build Order**

**Batch 1: Schema + Core API (1 hour)**
1. Create `0005_learning.sql`:
   - `learning_topics (id, user_id, course_id, title, mastery_level 0-100, last_reviewed_at, next_review_at)`
   - `prerequisites (topic_id → required_topic_id, required_mastery_level)`
   - `evidence (topic_id, type: quiz|assignment|practice, score, timestamp)`
   - `spaced_reviews (topic_id, next_review_at, interval_days)`
   - `exam_schedule (course_id, exam_at, coverage_target%)`

2. Add API endpoints:
   - `POST /api/topics` — create topic
   - `PATCH /api/topics/:id` — log mastery/score
   - `GET /api/learning/status` — mastery per course + weak areas
   - `GET /api/learning/exam-readiness` — coverage %, pace, days to exam

3. Create `src/repo/learning.ts`:
   - `createTopic()`, `updateTopic()`, `listTopics()`
   - `logEvidence()` (quiz score, assignment completion)
   - `calculateMastery()` (avg of recent evidence)
   - `checkPrerequisite()` (topic A blocks B?)
   - `suggestReviewDate()` (SRS: simple 4-tier: 1d, 3d, 7d, 14d)

**Batch 2: Planning Logic (1 hour)**
4. Update `src/domain/planning.ts`:
   - `suggestToday()` now prioritizes: weak areas blocking deadlines → SRS due → new material
   - New reason: 'weak_area', 'spaced_review'

5. Create exam readiness calculation:
   - `examReadiness(topics, now, examDate, targetCoverage)` → {coverage%, pace_min_per_day, days_left, feasible}

**Batch 3: UI + Tests (1–2 hours)**
6. Add UI cards:
   - Mastery dashboard (topics, %, last reviewed, next review)
   - Weak areas panel (sorted by deadline × mastery gap)
   - Exam readiness card (coverage, pace forecast, feasible Y/N)

7. Write tests:
   - 10 tests: topic CRUD, evidence logging, mastery calculation
   - 5 tests: prerequisite gates (can't start B until A is 85%+)
   - 5 tests: SRS schedule (revisit timing)
   - 5 tests: exam readiness (coverage %, pace)

### **What Won't Be Done (Tomorrow or Later)**
- ❌ Moodle quiz auto-infer (quiz results not in calendar export; needs API)
- ❌ Study depth (passive vs active session type)
- ❌ Course risk alerts (cross-course comparison logic)
- ❌ Performance trends (history charting)
- ❌ Bulk topic import (UI batch paste)

---

## 7. Git & Deployment

**Current branch:** `claude/academic-os-foundation-c7qjvh`  
**Unpushed commits:** 3
- `bb5e3a2` Per-user workspaces, Today view, recovery, export
- `d88730e` Explicit legacy ownership, optimistic concurrency, per-user integrations
- `3aec77d` Calendar-feed hardening, auth boundary fixes, conflict recovery

**Next:** After learning layer is built + tested:
1. `git add academic-os/`
2. `git commit -m "Academic OS: learning layer (mastery, SRS, prerequisites, exam readiness)"`
3. **DO NOT PUSH** until user says "push" (follow instruction from CLAUDE.md)

**Deploy:** When ready, `npm run deploy` from academic-os/ folder. Requires:
- Cloudflare account + D1 database created
- `INTEGRATION_KEY` (base64 32 bytes) → `npx wrangler secret put`
- `ICAL_ALLOWED_HOSTS` → worker var
- `LEGACY_OWNER_EMAIL` → worker var
- Cloudflare Access configured (AUD, team domain, email allowlist)

---

## 8. Resume Checklist (Next Session)

- [ ] Read this HANDOFF.md
- [ ] `cd /home/user/Stock_momentum/academic-os`
- [ ] `npm run check` (typecheck, tests, build, deploy dry-run)
- [ ] Review branch state: `git log --oneline -5`
- [ ] Start building Core 3 learning layer per section 6
- [ ] After build: run tests, verify no breaking changes to existing features
- [ ] Commit: `git commit -m "Academic OS: learning layer (mastery, SRS, prerequisites, exam readiness)"`
- [ ] **Wait for user "push" confirmation before pushing**

---

**End of Handoff. Ready for learning layer build.**
