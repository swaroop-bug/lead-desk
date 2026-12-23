# Incidents

## 1. Late-night leads missing from next morning's summary
- **How I found it:** I checked `digestWindow` in `server/lib/digest.js` and tested it with a clock set to 09:00 IST (`03:30 UTC`) and leads created at 01:00 IST and 23:30 IST. When `TZ=UTC`, `start` evaluated to `00:00:00Z` (`05:30 IST`) instead of `00:00:00+05:30`, skipping leads between 00:00 and 05:30 IST (and shifting the window boundary).
- **Root cause:** `start` was constructed with `new Date(`${ymd}T00:00:00`)` without a timezone offset, while `end` used `+05:30`. When the process timezone is not IST, `start` is parsed in the local timezone instead of IST.
- **Fix:** Explicitly specified `+05:30` on `start` (`new Date(`${ymd}T00:00:00+05:30`)`).
- **Test:** `test/leads.test.js` `"1. digest includes late-night IST leads regardless of server TZ"`. Fails without the fix when `TZ=UTC` (early-morning IST lead is missed), passes with it.

## 2. "Leads today" counter drops back to zero on live site
- **How I found it:** I traced `GET /api/stats` and `POST /api/leads` in `server/app.js` and simulated two separate app instances sharing the same SQLite database (mirroring multiple AWS Lambda instances). The second instance returned `0` even after a lead was created on the first.
- **Root cause:** `leadsToday` was stored in an in-memory variable per Node process. Requests routed to different or newly-started Lambda instances saw `0` or stale counts.
- **Fix:** Removed the in-memory counter and updated `GET /api/stats` to compute the current IST calendar date (`now.getTime() + IST_OFFSET_MS`), convert IST midnight (`${ymd}T00:00:00+05:30`) to a UTC ISO string, and query `SELECT COUNT(*) AS count FROM leads WHERE created_at >= ?`.
- **Test:** `test/leads.test.js` `"2. stats leadsToday persists across app instances"`. Fails without the fix (second instance returns `0`), passes with it.

## 3. Leads list takes several seconds to load
- **How I found it:** I wrapped `db.prepare` in a query counter while calling `GET /api/leads` for 5 leads and observed 12 queries instead of 2 (`1 + 2N + 1`). With ~10 ms per hosted SQLite round trip, a few hundred leads takes several seconds.
- **Root cause:** N+1 query pattern in `GET /api/leads` (`server/app.js`): after fetching all leads, it ran two extra queries per lead (`owner` name and `notes` count).
- **Fix:** Replaced the per-lead queries with a single `SELECT` using `LEFT JOIN users` and `LEFT JOIN notes ... GROUP BY leads.id`.
- **Test:** `test/leads.test.js` `"3. listing leads uses a single query (no N+1)"`. Fails without the fix (executes 12 queries for 5 leads), passes with it (executes 2 queries: auth + leads list).

## 4. Sales manager can see Accounts team leads
- **How I found it:** I checked `leadScope` in `server/lib/access.js` and all lead endpoints in `server/app.js`. A sales manager calling `GET /api/leads` received Accounts leads, and `GET /api/leads/:id` and `POST /api/leads/:id/notes` did not apply `leadScope` at all.
- **Root cause:** `leadScope` treated `manager` the same as `admin` (`1 = 1`), and single-lead routes (`GET /api/leads/:id`, `POST /api/leads/:id/notes`) queried by `id` without `leadScope`.
- **Fix:** Added `if (user.role === 'manager') return { where: 'leads.team = ?', params: [user.team] };` in `server/lib/access.js`, and applied `leadScope` to `GET /api/leads/:id` and `POST /api/leads/:id/notes` in `server/app.js`.
- **Test:** `test/leads.test.js` `"4. sales manager only sees sales team leads, not accounts"`. Fails without the fix (sales manager sees Accounts leads in list and by ID), passes with it.

## 5. Notes show up empty after latest database migration
- **How I found it:** I checked `server/migrations/003_notes_content.sql` and queried `GET /api/leads/:id` for a note whose `body` was set and `content` was `NULL` (simulating a pre-003 note). `notes` returned `text: null`.
- **Root cause:** Migration `003_notes_content.sql` added `content` and ran `UPDATE notes SET content = body WHERE content IS NOT NULL;`. Because `content` was newly added as `NULL`, zero rows were updated.
- **Fix:** Added a new migration `server/migrations/004_backfill_notes_content.sql` (without editing the already-applied `003` migration) to run `UPDATE notes SET content = body WHERE content IS NULL;`.
- **Test:** `test/leads.test.js` `"5. notes created before migration 003 have content backfilled"`. Fails without the fix (`text` is `null`), passes with it (`text` is `'Legacy note'`).

## 6. Duplicate thank-you emails and duplicate leads
- **How I found it:** I sent two `POST /api/leads` requests with the same `submission_id` and checked the `leads` and `outbox` tables: 2 leads and 2 emails were created.
- **Root cause:** `submission_id` was stored but never checked for uniqueness, and `mailer.send` ran before `INSERT INTO leads`.
- **Fix:** Added `server/migrations/005_unique_submission_id.sql` to deduplicate any existing `submission_id` rows (keeping `MIN(id)`) and create a partial unique index `idx_leads_submission_id`. In `POST /api/leads`, moved `INSERT` before `mailer.send` and caught `UNIQUE constraint failed` to return the existing lead without sending another email—handling both sequential retries and concurrent requests.
- **Test:** `test/leads.test.js` `"6. duplicate submission_id does not create duplicate lead or email"`. Fails without the fix (2 leads and 2 outbox emails), passes with it (1 lead and 1 outbox email).
