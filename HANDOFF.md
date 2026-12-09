# HANDOFF: Academic OS

Last updated: 2026-12-09 (Core 3 session). App lives in `academic-os/`; read `academic-os/README.md` for architecture and rules.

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
- Checks: `npm run check` passes (typecheck, 48 tests, build, deploy dry-run). Exercised end-to-end via `wrangler dev` + screenshots.

## Not verified / known limits
- No push notifications: reminders are review tasks shown in Overview/Tasks. Push needs the PWA (not started).
- Deleting a review task without rating lets it be re-created on the next pass; marking it done or cancelled does not.
- Weak areas list ranks by exam ≤ 21 days, then mastery; it does not yet weigh how many topics an exam covers.
- Visual design is still functional-only.

## Next step
1. Get feedback from Shilly on Core 3 in real use (add topics for one real course).
2. Candidates for Core 4: PWA/offline + push reminders, files (R2), Moodle probe on real TAU data, visual design (show options first).
