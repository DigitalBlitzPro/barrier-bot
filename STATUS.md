# Status (updated 2026-11-28)

## Verified by running it
- `npm test`: 47 tests pass, no network (fakes for DataForSEO, Anthropic, GHL, FieldRoutes, the database).
- Live database: schema `barrier` in Supabase gsqhoctzennxffbbbxxr, RLS on. Migration `barrier_monthly_work` (snapshots,
  work_items, photos, review_events, new client columns) applied 2026-11-28.
- Live service: https://barrier-bot-production.up.railway.app. A real S4 test webhook arrived and queued a scan (Nov 25).
- Territory Scan: offline tests and a rendered page only. NOT yet run against the real services.

## Built, offline tests only (not run live)
- Lifecycle: `set_term`, `resume`, `offboard`; paused clients' work waits, cancelled clients' work is dropped; Slack alert on final failure.
- Monthly: scheduler, `baseline_audit` (map grid, AI answers, reviews, website check), `monthly_snapshot`, `monthly_report`,
  `monthly_work` (writer with voice rules, Social Planner scheduling, WordPress publishing or previews), dashboard `/dash/<token>`.
- Onboarding: `start_month1`, `access_check`, `create_subaccount` (needs agency env), routes `client/ghl-token`, `client/website-login`.
- Reviews: `software_test`, `software_sync` (FieldRoutes, GorillaDesk), `review_done`, `review_do_not_ask`, `review_approval`, `photo_intake`, `referral`.
- Setup-needed jobs wait daily and alert #barrier-onboarding once.
- Hands-off (Nov 28): agency Marketplace app (install, refresh, sub-account tokens, create sub-account from the snapshot),
  Grok task page with Done / Can't do (WordPress login entry, live page links), GitHub page publishing.
  Migration `barrier_agency_and_tasks` applied Nov 28; /oauth/app/status answers live ("not installed yet").

## GHL agency app (verified live Nov 28)
- Private Marketplace app "Barrier Bot", app ID `6b0b9ca31826285e7e0e7a36` (target Sub-Account, installs Agency and Sub-Account,
  bulk install, auto-install on future sub-accounts). Installed on the whole agency: 28 sub-accounts.
- `/oauth/app/status` live: connected, sub-account token for the template works, "BARRIER Template" snapshot found, agency key set.
- Railway: GHL_CLIENT_ID, GHL_CLIENT_SECRET, GHL_APP_SCOPES (the app's 20 scopes), GHL_AGENCY_TOKEN, GHL_COMPANY_ID.
- While the app is a draft, a re-install needs `/oauth/app/start?version_id=<app id>` (or set GHL_APP_VERSION_ID).

## Not verified (assumptions to check on the first live run)
- GHL Social Planner: accounts path and the Google platform value; posts need a userId (taken from the sub-account's users).
- GorillaDesk field names (customer phone/email, tech) and auth header; FieldRoutes `dateCompleted` filter and `employee/search` as the key test.
- GHL Marketplace private app install at agency level, location tokens for every sub-account, create-location with a snapshot.
- WordPress Application Password publishing.

## Waiting on Kenny
See `SETUP.md`.

## Next
1. Kenny's setup items, then a first real Territory Scan and one test client end to end.

## Grok connector (Dec 9)
- `/mcp` live (answers 401 without the key). GHL_APP_SCOPES in Railway now lists 54 scopes (22 old + 32 new for Grok).
- Waiting on Kenny: (1) add the 32 new scopes to the app in the Marketplace and re-install on the agency;
  (2) create Railway variable GROK_MCP_KEY (40+ random characters) and paste it into Grok's connector header.
- Not yet verified end to end: no ghl_request has run against a real sub-account (needs the key, which Claude doesn't hold).

## Client sub-account values (Dec 10)
- `kpi/event` route (lead tracking) and `template_values` job built, offline tests only: fills Company Name, Owner Mobile, Bot URL, Google Review Link in a new
  client sub-account. Not run live yet (no real client sub-account has been made). Baselines now keep the Maps `place_id`.
- Booked tag built, offline tests only: software sync tags recent leads found on the schedule `barrier-booked`.
  To check on the first live run: GHL contact search filter shape (tags contains, dateAdded range), FieldRoutes
  pending appointments (status 0 with a date filter), GorillaDesk job status labels for cancelled jobs.
- Reactivation built, offline tests only: `reactivation_list` (a week after month 1 starts, offer + A2P gates) and daily
  `reactivation_batch` (25 -> 50 -> 100, pauses on opt-outs). Migration barrier_reactivation applied Dec 10. GHL contact search `total` for the opt-out count is unverified. To check on the first live
  run: FieldRoutes `appointment/search` returning appointmentIDs and `appointment/get` in batches of 1,000; GorillaDesk paging
  over several years of jobs; P1 must be published in the client's sub-account before the tags land (tag triggers don't fire later).
- Tech review text built, offline tests only: route `tech-review`, job `tech_review`, replies via GHL conversations (SMS).
  Waiting on Grok's template workflow R6. Sending texts through the conversations API is unverified.
- Customer export built, offline tests only: route `client/customer-export`, job `customer_export` (CSV; columns matched by
  name). Waiting on Grok's "Past Customer Upload" form. GHL's file-upload link format in the webhook is unverified.
- Jobber connector built (Dec 11), offline tests only: /jobber/connect and /jobber/callback (PKCE), shared/jobber.js reads
  visits for review asks, the booked tag and past customers. First live check: connect Kenny's Jobber test account and
  confirm the visits query fields (completedAt, isCompany, assignedUsers) against Jobber's real schema.
