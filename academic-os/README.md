# Academic OS

A personal academic planning system: courses, tasks, scheduled study sessions, recurring study, workload and deadlines. It is built so that Moodle data can flow in later without changing the manual planning system.

> **Moodle is not connected.** Access with a real account has not been proven yet. See [docs/moodle-feasibility.md](docs/moodle-feasibility.md).

## Status

| Area | State |
|---|---|
| Courses, tasks, sessions, recurrence: model, migrations, API, UI | Working. Tested in unit tests and end-to-end in the local Workers runtime |
| Core 3: topics, mastery ratings, weak areas, exam-aware spaced reviews, prerequisites and study order | Working. Unit tests + checked end-to-end in the local Workers runtime |
| Core 4: study hours, auto-planner, exam coverage of unrated topics, Today plan | Working. Unit tests + checked end-to-end in the local Workers runtime |
| Integration boundary (`SourceAdapter` → three-way merge, tombstones, missing flags, sync log) | Working, tested with hand-written fixtures |
| Moodle iCal adapter | Written and tested against a generic RFC 5545 fixture. **Not verified on TAU data**, and off until `MOODLE_ICAL_URL` is set |
| Files (R2), PWA/offline, Moodle REST, visual design | Not started |

## Architecture

One Cloudflare Worker serves the UI (static assets) and the JSON API (`/api/*`). It also runs a 6-hourly cron that rolls recurring occurrences forward and syncs Moodle when that is configured. Data lives in one D1 (SQLite) database. Cloudflare Access sits in front for login.

```
src/domain/   pure logic: types, validation, timezone math, recurrence, workload, mastery (Core 3)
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
- **Sync ownership.** Moodle owns title, type, deadline, link, description and course. You own status, priority, estimate, notes, sessions and files. Each Moodle-owned field gets a three-way merge: if you didn't change it, it follows Moodle; if you did, your value stays and a conflict is recorded. Items missing upstream are flagged, never deleted. Tasks you delete are never resurrected.
- **Topics and mastery (Core 3).** You rate a topic 1–5 (1 = couldn't recall, 3 = with effort, 5 = could teach it). Mastery is a recency-weighted mean (a rating's weight halves every 30 days); below 3 or unrated counts as weak. Reviews follow a 1/3/7/14/30-day ladder (≤ 2 resets, 3 holds, 4–5 climbs), pulled in to the day before an upcoming exam. Review tasks are created 3 days ahead, at most 6 per day, one open per topic. An exam or quiz task with no linked topics covers its whole course. Prerequisites form a loop-free graph; the study order puts prerequisites first, then nearest exam, then weakest.
- **Auto-planner (Core 4).** You set weekly study hours once. "Plan my next 2 weeks" (or the 6-hourly cron, if turned on) books sessions for open tasks' unscheduled effort inside those hours: earliest deadline first, 25–90 min chunks, 10-min breaks, at most one session per task per day unless a deadline needs more, never before a review's own date. It replaces only its own untouched future sessions (`study_sessions.auto = 1`); anything you created or edited is kept and treated as busy. Deadlines it cannot meet are reported.
- **Today plan.** Overview opens with one ordered list: today's remaining sessions, due reviews, tasks due today or overdue, and one focus topic (weakest before the nearest exam).
- Times are stored as UTC instants. Recurrence uses local dates in `Asia/Jerusalem`, so DST is handled.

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
4. Only after the Moodle probe passes: run `npx wrangler secret put MOODLE_ICAL_URL`.
5. Backups: D1 Time Travel, plus `npx wrangler d1 export academic-os --remote --output backup.sql` whenever you want an offline copy.

## iPad and phone (planned, honest limits)

- The app is a responsive web app. Add it to the Home Screen on iPad and iPhone.
- iOS does not let a web app (or any app, without the user acting) write into the Files app in the background. The cloud can collect files while the iPad is offline, once file access exists (see feasibility). Getting them into Files is always a user action: tap a course's **Download all** to get a zip, then save to Files, where it unzips into a folder for that course. An iOS Shortcut can automate the "save to folder" step, but you still start it.
