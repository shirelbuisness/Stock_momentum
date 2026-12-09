# HANDOFF: Academic OS

Last updated: 2026-12-09 (Core 3 + Core 4 session). App lives in `academic-os/`; read `academic-os/README.md` for architecture and rules.

> Note: the previous session's last 4 commits (including an earlier HANDOFF.md) were never pushed to GitHub.
> This file was rewritten from what is on the branch. If those commits are recovered, merge their notes in here.

## Done
- **Foundation (Core 1–2):** courses, tasks, study sessions, recurrence (21-day horizon), workload overview, Moodle iCal sync boundary (not verified on TAU data), Cloudflare Worker + D1 + Access.
- **Core 3 (this session):**
  - `migrations/0002_topics.sql`: `topics`, `topic_ratings`, `task_topics`, `topic_prerequisites`, `tasks.review_topic_id`.
  - `src/domain/mastery.ts`: mastery (recency-weighted), review ladder 1/3/7/14/30, exam pull-in, daily cap allocation (6/day, 3-day horizon), cycle check, topological study order.
  - `src/repo/topics.ts`: CRUD, `rateTopic` (closes its own review task, replaces untouched pending review, returns weak prerequisites), `materializeReviews` (runs on cron and on `/api/overview`), `weakAreas`, `studyPlan`, task↔topic links.
  - API: `/api/topics[?course_id]`, `/api/topics/weak`, `/api/topics/plan`, `/api/topics/:id` (GET/PATCH/DELETE), `/api/topics/:id/ratings` (GET/POST), `/api/topics/:id/prerequisites` (POST, DELETE `/:requires`), `/api/tasks/:id/topics` (GET/PUT).
  - UI: Topics tab (all topics, rate 1–5, prerequisites, weak areas, study order), Weak areas card on Overview, Topics section in the task panel (review tasks ask for a rating).
  - Review tasks are left out of "Needs planning" (they don't need a session).
- **Core 4 (same session), goal "top student with near-zero effort":**
  - `migrations/0003_planner.sql`: `study_windows`, `settings`, `study_sessions.auto`.
  - `src/domain/planner.ts` (free slots, EDF placement) and `src/repo/planner.ts` (`autoPlan`, windows, settings). Cron runs `autoPlan` when `auto_plan` is on.
  - API: `/api/study-windows` (GET/PUT), `/api/settings` (GET/PATCH), `POST /api/plan/auto`.
  - Exams ≤ 14 days away give unrated topics they cover a "First review" task.
  - Deleting a pending review task skips it by one interval (no longer re-created next day).
  - `Overview.today_plan` + Today card with "Plan my next 2 weeks"; Study hours tab.
  - Fixed: the web client sent POST without a JSON body for sync/run (would get 415).
- Checks: `npm run check` passes (typecheck, 56 tests, build, deploy dry-run). Both phases exercised end-to-end via `wrangler dev` + screenshots.

## Not verified / known limits
- No push notifications: reminders are review tasks shown in Overview/Tasks. Push needs the PWA (not started).
- A review task whose date has no study hours (e.g. Saturday) gets no session; it still shows in Today. Not reported as a risk.
- The planner reads browser-independent server time; times shown in the UI use the device's timezone.
- Weak areas list ranks by exam ≤ 21 days, then mastery; it does not yet weigh how many topics an exam covers.
- Visual design is still functional-only.

## Next step
1. Shilly tries it with one real course: set study hours, add topics, add the exam, press "Plan my next 2 weeks".
2. Biggest remaining effort reducers: Moodle probe on real TAU data (deadlines arrive by themselves), PWA + push reminders, auto-learn estimates from actual minutes, topics imported from the syllabus.
3. Also open: files (R2), visual design (show options first).
