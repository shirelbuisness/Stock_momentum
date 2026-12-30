# Academic OS: handoff

Updated 2026-12-30. Code is in `academic-os/`; branch `claude/academic-os-foundation-c7qjvh`.
(The trading system in this repo is separate; see `CLAUDE.md`.)

## What it is
A personal academic planner: courses, tasks, study sessions, workload, calendar import, and now topics with
mastery, spaced review and prerequisites. Cloudflare Worker + D1 (SQLite) + Preact, TypeScript.
Architecture, rules and deploy steps: `academic-os/README.md`.

## State
| Area | State |
|---|---|
| Planner, per-user isolation, version conflicts, calendar import, export | Built and tested |
| Learning engine and API (`migrations/0005_learning.sql`, `src/domain/learning.ts`, `src/repo/learning.ts`) | Built and tested; also run once on the local Workers/D1 runtime |
| Learn screen (`web/src/learning.tsx`): next step, with all topics by course behind it (Shirel's choice) | Built; checked in Chromium at 320–1366 px, including a two-device conflict |
| Late-submission boxes and items removed in Moodle no longer inflate the workload (`countsAsWork`) | Built and tested |
| Exam dates by hand: `POST /api/exams`, links the course's topics | API built and tested; no screen of its own yet |
| Import hardening: duplicates, changed and deleted events, clock changes, failing or expired links | Built and tested with hand-written feeds |
| Deployment | Never deployed. Guide and config are ready: `academic-os/docs/deploy.md` |

Check: `cd academic-os && npm ci && npm run check` → 169 tests pass, then type check, build and deploy dry run.

## Not verified
- Moodle import on the Workers runtime. On 2026-12-30 the real TAU calendar was imported through the app's own API code
  in Node with a temporary database (7 courses, all items). Nothing was kept, and no deployment is connected.
- Anything on deployed Cloudflare (Access login, CPU and batch limits), real phones/tablets, Safari, Firefox.
- The learning thresholds and intervals. They are product choices informed by research, not fitted to data.

## Known gaps
- The calendar had no exam dates. On screen, an exam is added with "+ Task" (type Exam prep), which does not link topics;
  a proper exam form needs Shirel to choose a design.
- Late boxes are recognised by their title, so an unusual wording is missed. Settings shows import errors as raw codes.
- An emptied calendar with 3 or more upcoming items is refused until those dates pass, even if the teachers really deleted them.
- Topics are typed or pasted in by hand. The Moodle calendar has no topics and no grades.
- Learning focus is a separate list; it does not use up the daily study budget in `suggestToday`.
- Mastery does not fade with time; an overdue review shows up in the focus list instead.
- Exam-readiness forecast was left out on purpose: no scores yet to base it on.

## Security
Never put a TAU password or calendar link in chat, files or commits. One of each was pasted in chat on 2026-12-09;
Shirel was told to change the password and to have the calendar link reset. Enter a new link only in the app
(Settings); the server accepts only `moodle.tau.ac.il`.

## Next steps
1. Give Shirel a way to open the app (run it on their computer, or a private deployment: `academic-os/docs/deploy.md`).
2. Import the real calendar there with a new link, and fix what the real data breaks.
3. Enter the real courses and topics (Software, Data Structures, Probability and Statistics, Genetics, Endocrinology,
   Animal Behavior, Physiology and more; ask for the full list).
4. Then: study depth (active/passive) and course risk alerts.
