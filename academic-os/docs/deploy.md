# Deploying Academic OS

**Nothing has been deployed.** This is the plan to follow when you decide to. Cloudflare facts marked † were checked in Cloudflare's documentation on 2026-12-30; the commands were not run against a real account.

## What you get

A private web address that only you can sign in to. The app and database run on Cloudflare, and the calendar refreshes every 6 hours once you connect it.

Cost for one student should be **$0/month** on the free plans. Signing up for Cloudflare Access asks for payment details even on the free plan, without charging†.

| Free limit† | Value | Meaning here |
|---|---|---|
| Worker requests | 100,000 a day | far above one person's use |
| Worker CPU time | 10 ms per request or cron run | **the main risk**: a large calendar import may exceed it. Not measured on Cloudflare; see "If something goes wrong" |
| D1 rows | 5 million read, 100,000 written a day | far above one person's use |
| D1 restore (Time Travel) | last 7 days | take your own backups too |

## Choices to make first

1. **Address.** `workers_dev` is `false` in `wrangler.jsonc`, so the app has no public address until you choose one:
   - *No domain:* set `"workers_dev": true`. The address is `academic-os.<your-subdomain>.workers.dev`.
   - *Own domain on Cloudflare:* add `"routes": [{ "pattern": "study.example.com", "custom_domain": true }]`.
2. **Sign-in.** New Access accounts use your Cloudflare login by default. A code sent by e-mail (one-time PIN) can be added†.

## Steps

Run these in `academic-os/` on your own computer.

1. **Check the code:** `npm ci && npm run check`.
2. **Create the database:** `npx wrangler login`, then `npx wrangler d1 create academic-os`. Put the printed id in `wrangler.jsonc` as `database_id`, and set the address you chose.
3. **Create the tables:** `npm run db:migrate:remote`.
4. **Deploy:** `npm run deploy`. The API answers `503 server not configured` for now. That is intended: it stays closed until step 6.
5. **Turn on Access:** in the Cloudflare dashboard, open Workers & Pages → academic-os → Settings → Domains & Routes → Enable Cloudflare Access†. For a custom domain, create the Access application for that host name. Allow **only your own e-mail address**. Then copy the application's AUD tag: Zero Trust → Access controls → Applications → Edit → Additional settings†.
6. **Set the secrets.** Each command asks for the value, so it does not end up in a file or in your shell history:

   ```bash
   npx wrangler secret put ACCESS_TEAM_DOMAIN   # https://<team>.cloudflareaccess.com  (with https://, no slash at the end)
   npx wrangler secret put ACCESS_AUD           # the AUD tag
   npx wrangler secret put ALLOWED_EMAILS       # your e-mail address
   openssl rand -base64 32 | npx wrangler secret put INTEGRATION_KEY
   ```

   Use secrets, not dashboard variables: the next `wrangler deploy` removes plain variables that are not in `wrangler.jsonc`.
   `INTEGRATION_KEY` encrypts your calendar link. If you replace it later, you have to connect the calendar again.

## Check before you use it

- [ ] A private browser window shows the Access login, not the app.
- [ ] Another e-mail address is refused.
- [ ] After you sign in, the app opens and Settings shows the right time zone.
- [ ] Add a test task, reload, and it is still there. Delete it.
- [ ] Export the JSON backup from Settings.

## Connect the calendar (last)

1. Get a **new** calendar link from Moodle. A link that was ever pasted in a chat should be treated as public: ask TAU to reset it.
2. Paste the new link only in the app, under Settings. Never put it in a file, a command, a commit or a chat.
3. Press "Sync now" and compare a few deadlines with Moodle.

Only `moodle.tau.ac.il` is accepted (`ICAL_ALLOWED_HOSTS` in `wrangler.jsonc`). Allowing the host connects nothing by itself.

## If something goes wrong

A failed import never changes or deletes tasks. The next successful run catches up. Settings shows one of these codes:

| Code | Meaning | What to do |
|---|---|---|
| `feed_link_rejected` | Moodle refuses the link: it expired or was reset | make a new link, connect again |
| `feed_unreachable`, `feed_http_status` | Moodle is down or slow, or the address is wrong | wait; if it lasts a day, make a new link |
| `feed_incomplete` | the download was cut off | wait for the next run |
| `feed_emptied` | three or more upcoming items vanished at once, leaving an empty calendar | check Moodle. If it is really empty, this clears as those dates pass |
| `feed_not_calendar`, `feed_redirect` | a web page came back instead of a calendar | make a new link; each academic year has its own Moodle address |
| `feed_too_large` | over 2 MB or 500 events | choose a shorter period when exporting |

- **Error 1102, or syncs that stop without a code:** the CPU limit was exceeded. Choose a shorter export period, or move to the Workers Paid plan (from $5/month†).
- **A bad release:** `npx wrangler rollback` returns to the previous version of the code. It does not undo database changes.
- **Damaged data:** `npx wrangler d1 time-travel restore academic-os --timestamp=<time>`. This overwrites the whole database, so export it first.

## Updating and backing up

- Before every update: `npx wrangler d1 export academic-os --remote --output backup.sql`. Keep the file out of git; it holds your data.
- Then `npm run check`, `npm run db:migrate:remote`, `npm run deploy`, in that order.

## Switching it off

- Calendar only: remove the connection in Settings, then ask TAU to reset the link.
- Everything: export your data, then run `npx wrangler delete` and `npx wrangler d1 delete academic-os`. Deleting is permanent for practical purposes.
