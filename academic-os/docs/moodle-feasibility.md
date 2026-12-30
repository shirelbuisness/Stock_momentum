# TAU Moodle integration: feasibility (gate 1)

Probed 2026-11-30 from a cloud container with **no account**: anonymous requests only, no login attempted, nothing bypassed. **Nothing here proves what an authenticated student can do.** Every authenticated capability is still [U].

> **Update 2026-12-30:** a real TAU export was imported locally: 7 courses and 56 tasks. `CATEGORIES` holds the course number and name. It had no exam dates, grades, topics or files, and three courses were absent. Statements below that the export is unverified are out of date; the rest stands. Connecting it: [deploy.md](deploy.md).

Legend: **[V]** verified on TAU · **[D]** documented by Moodle, not verified on TAU · **[A]** needs a TAU admin to change · **[U]** needs a test with your account

## Findings

| # | Question | Finding | Status |
|---|---|---|---|
| 1 | Sites | Per-year paths exist: `/2026/` and `/2025/` each have their own SAML login, `/2027/` is 404, and the root login redirects to `/2026/`. Root and `/2026/` behave differently: `calendar/export_execute.php` is 404 at the root and live under `/2026/`, and `admin/tool/mobile/launch.php` is the reverse. That they are separate Moodle installs is a strong inference, not proven. | paths [V] · separate sites [inferred] |
| 2 | Version | The page config exposes `apibase: …/r.php/api`, which only recent Moodle versions have (about 4.5 and later). | config [V] · version [inferred] |
| 3 | Web services globally | `tool_mobile_get_public_config` returns `enablewebservices = 1`. `/webservice/rest/server.php` answers `invalidtoken`, so the REST endpoint exists. | [V] |
| 4 | **Mobile web service** | Same call returns **`enablemobilewebservice = 0`** at both the root and `/2026/` paths. The two responses were byte-identical, so they may come from the same backend; `/2026/admin/tool/mobile/launch.php` is also 404. The official Moodle app service is **disabled**, so a student cannot get a `moodle_mobile_app` token. That rules out the usual way students reach courses, contents, assignments, quizzes, calendar and files through the API (`core_enrol_get_users_courses`, `core_course_get_contents`, `mod_assign_get_assignments`, `mod_quiz_get_quizzes_by_courses`, `core_calendar_get_action_events_by_timesort`). | [V] |
| 5 | Other token routes | A student can only get a token if an admin set up a custom service and gave students `moodle/webservice:createtoken`. That is rare and could not be checked anonymously. Look for **Preferences → Security keys** (`/2026/user/managetoken.php`) while logged in. | [U], likely [A] |
| 6 | Login / SSO | `/2026/login/index.php` redirects to SAML (`auth/saml2`) at the NetIQ IdP `nidp.tau.ac.il`, and `typeoflogin = 2` means browser SSO [V]. Username/password token requests (`login/token.php`) normally fail for SAML-only accounts [D]: the anonymous probe only returned `invalidlogin` for fake credentials, which proves nothing. MFA could not be seen without logging in [U]. | see cell |
| 7 | **Calendar export (iCal)** | `/2026/calendar/export_execute.php` is **enabled**: a fake token gets `Invalid authentication` (200), not 404. Any student can create a personal export URL in **Calendar → Import or export calendars → Export calendar**. The URL carries a per-user `authtoken` that only gives read access to that user's calendar. Moodle puts module deadlines in it (assignment due, quiz open/close), as well as course and user events. The export has **no files, no course contents and no module type**. | endpoint [V] · content [U] |
| 8 | Browser automation | Technically possible with your own logged-in browser session. Running it **unattended in the cloud** would mean storing your TAU password and getting past SAML and any MFA. That is fragile, likely against TAU's terms, and conflicts with "do not store passwords". **Not recommended.** A user-started variant is possible later: a bookmarklet or extension that runs in your already-logged-in tab and sends course structure and file links to your backend. | [D] |

## Recommended integration path

1. **Now (no admin needed): iCal calendar export → deadlines.** A cloud cron fetches the export URL, which is stored as a Worker secret. Each item is imported with its Moodle event id as a stable key. The adapter and merge engine are built and tested, but **not verified against real TAU data**. Background sync stays off until the probe below passes.
2. **Ask TAU** (moodle@tau.ac.il / help desk) whether students may use the Moodle mobile app service, or a custom read-only service. If they enable it, a REST adapter for courses, contents and files plugs into the same `SourceAdapter` boundary. No change to the data model is needed.
3. **Only if (2) is refused, and only if you want files: the user-started bookmarklet or extension** from row 8. It never stores credentials.

## Unresolved risks

- What the export actually contains (event titles, whether `CATEGORIES` holds the course short name, how far ahead `recentupcoming` reaches) is **unverified**. The probe answers this.
- The export URL's token is long-lived. Moodle derives it from the user id, the stored password hash and a site salt [D]. For SSO accounts the stored password is normally a fixed placeholder, so **you may be unable to revoke the token yourself** [U]. It must stay a server-side secret. If it leaks, ask TAU to reset it.
- No automatic access to files or course materials exists until (2) or (3) happens.
- Each new academic year needs a new export URL and source id.

## The exact test you need to run (about 5 minutes)

1. Log in to `https://moodle.tau.ac.il/2026/`, then open **Calendar → Import or export calendars → Export calendar**.
2. Choose **Events to export: All**, **Time period: Recent and next 60 days** (or "Custom range" if offered), then **Get calendar URL**. Copy it, and **do not paste it into chat**.
3. On your own computer, inside `academic-os/`, run:
   `MOODLE_ICAL_URL='<url>' node scripts/probe-moodle-ical.mjs`
   It makes one GET request and prints counts, structure and up to 8 titles. It never prints the URL.
4. Paste the output to Claude. Also report whether you see **Preferences → Security keys**, and whether login asked for a second factor.
