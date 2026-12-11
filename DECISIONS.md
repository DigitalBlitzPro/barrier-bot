# Decisions

The one place for every rule. Newest decisions win; date each one.

## Shape (2026-11-24)
- New repo, copied from the Tänder SEO agent where it works. Tänder is not changed.
- One Railway service runs the webhooks, the worker and the schedule. Supabase Postgres, schema `barrier`.
- Fully hands-off: no approval dashboard and no Slack sign-offs. Everything that passes the automatic checks publishes.
  Only failures reach Kenny (see Alerts).
- Google Business Profile posts go out through each client's GHL sub-account (Social Planner), not the Google API.

## Voice (2026-11-24)
- Blogs and Google posts: full comic relief. Puns, bug villains, a wink in every post. Facts stay straight.
- Never invent prices, reviews, awards, stats, licenses or guarantees. Only what the client gave us on the onboarding form.
- Safety wording never blocks a post. Absolute claims ("100% safe", "non-toxic", "harmless", "chemical-free") are swapped
  automatically for friendly wording ("kid- and pet-friendly service"), because some state regulators object to absolute
  claims. If the client gave approved wording on the onboarding form, that wording is used as written.
- Customer-facing name: "Blitz Barrier", never just "Barrier".

## Data (2026-11-24)
- The bot connects to Supabase with the project's main `postgres` login, the same one Tänder uses (Kenny, 2026-11-25). A limited `barrier_bot` login also exists (it can only use the `barrier` tables) if Kenny ever wants to switch; it has no password until he sets one. If the main password is ever reset, update Railway's SUPABASE_DB_URL and Tänder's GitHub secret together.
- Software API keys are encrypted before they are stored (AES-256-GCM, key derived from `BARRIER_SECRETS_KEY`; changing that variable makes stored keys unreadable) and are never written to
  the event log in plain text. GHL clears its copy within 10 minutes (workflow C12).
- The client's GHL sub-account is created after the onboarding form arrives (C3, `client/update`), because it needs the EIN.
- Every webhook body is kept in `barrier.events`, so a job can be re-run from what GHL actually sent, but only standard contact fields, "Barrier - " fields, customData and workflow info. GHL sends every custom field on the contact, including logins and license photos from Kenny's other offers; those are dropped before saving (2026-11-25). The software login and API key fields are blanked.
- A client's status only moves forward (prospect, purchased, onboarded, active); pause and cancel can happen at any time.

## City exclusivity (Nov 25)
- One pest company per city. A city is held by clients with status purchased, onboarded, active or paused; cancelling frees it. Cities compare loosely (`code/shared/city.js`: "St. Petersburg, FL" = "saint petersburg").
- The sales page asks `GET /city-check?city=` before checkout. If the bot can't be reached, the visitor still goes to checkout.
- After C1 and C3 the bot re-checks. A clash adds tag `barrier-city-conflict`, which GHL workflow C14 turns into a Kenny alert. The bot never refunds and never messages the client about it; Kenny decides.
- C8b Payment Recovered calls `client/resume`: the client goes from paused back to active.

## Alerts (Nov 27)
- No texts to Kenny. Alerts go to three private Slack channels: #barrier-prospects, #barrier-onboarding, #barrier-client-management.
- GHL workflows post with the Slack action. The bot posts as the "Barrier Bot" Slack app (`code/shared/alert.js`): SLACK_BOT_TOKEN plus
  SLACK_CHANNEL_PROSPECTS / SLACK_CHANNEL_ONBOARDING / SLACK_CHANNEL_CLIENT_MANAGEMENT (channel IDs) in Railway. Until set, alerts only go to the log.
- A job that fails for good alerts once: Territory Scan to #barrier-prospects, everything else to #barrier-client-management.

## Terms and lifecycle (Nov 28)
- Minimum term: New Website plan 12 months; the standard plan and Ads Client Rate 90 days, then month to month.
- After C1 the bot writes "Barrier - Plan Name" and "Barrier - Term End" (text, e.g. "February 26, 2027") onto the contact, for the cancel-request workflow.
- Paused client: the bot's work for them waits (re-checked daily) until C8b resumes them. Cancelled: their waiting work is dropped.

## Monthly rhythm (Nov 28)
- Client months count from kickoff (`activated_at`, set by C5b). The scheduler (`code/scheduler.js`, hourly) queues:
  day 0 `monthly_work`, day 26 `monthly_snapshot`, day 27 `monthly_report`. Software sync every 2 hours for connected clients.
- Monthly work: 4 Google posts (a week apart, 15:00 UTC, using unused tech photos), 2 local pages (growth services first,
  registered city first, never the same service and city twice) and 1 article (a homeowner question not used before).
- Google posts go through the client's GHL Social Planner (agency app token). Pages and articles: see Hands-off operations.
- Anything still missing (agency app, sub-account, Google connection) waits and re-checks daily;
  #barrier-onboarding hears about it once. Writing already paid for is kept.

## Monthly report (Nov 28)
- Compares this month's snapshot with last month's (or the baseline). Writes the report fields onto the client's contact in
  Digital Blitz's GHL and tags `barrier-report-ready`; C6 sends it.
- Milestone (tag `barrier-milestone`): map coverage crosses 25/50/75%, first time named by AI, or #1 at the center point.
- At risk (tag `barrier-at-risk` + Slack): coverage down 10+ points, rating falls under 4.0, or nothing went out that month.
- "Replies" = new reviews that month. It relies on GHL Reviews AI auto-reply being on in every sub-account (template setting).

## Review engine (Nov 28)
- Finished jobs from FieldRoutes or GorillaDesk become contacts in the client's sub-account with tag `review-eligible`;
  the template's Review Engine asks. A customer who reviewed or said "do not ask" is never asked again; one ask per job.
- Jobber (Dec 11): a read-only Jobber app ("Blitz Barrier", Kenny's developer account; scopes Clients, Jobs, Scheduled
  Items, read only). When a client picks Jobber, the software test sets Software Status "Jobber Link" and the field
  "Barrier - Software Link" (a link signed for that client); C13's existing Jobber Link branch sends it. The client approves in Jobber, the bot saves
  the tokens encrypted (refresh tokens rotate, each new one saved) and sets "Connected". Unlisted Jobber apps are limited to
  5 paying Jobber accounts; past that, submit the app for Jobber's review. Railway: JOBBER_CLIENT_ID, JOBBER_CLIENT_SECRET.
  Check-only clients (`clients.check_only`, status prospect, ghl_contact_id `check:<name>`): Claude queues a
  `jobber_check_link` job, the link is posted to #barrier-onboarding, and the callback only reads (account, finished and
  booked visits, past customers) and posts counts plus 3 samples. No GHL, no contacts, no sync, no texts. First use:
  Kenny's Jobber developer test account; SolTerra later only if Kenny decides (it uses one of the 5 slots).
- Software plan (Kenny, Dec 10): connectors for FieldRoutes/PestRoutes and GorillaDesk (built), then Jobber, Briostack, and
  Housecall Pro via GHL's own trigger. PestPac, ServSuite and ServiceTitan only for a client big enough to justify their fees.
- Any software (Dec 10): a tech (contact tagged `barrier-tech`) texts the client's GHL number "R <customer number> <first
  name>" (several numbers allowed). The template's "R6 Tech Review Text" sends it to `tech-review`; each new number becomes a
  `review-eligible` customer credited to that tech, and the tech gets a reply. Skips: reviewed, do-not-ask, asked in 30 days.
- Tech credit: a review is credited to the tech on the job that triggered the ask. Leaderboard on the dashboard.
- Template webhooks send `customData`: tech, rating, review_text, reviewer, photo_url, note.

## Referrals (Nov 28)
- C1 with "Barrier - Referred By" (Client ID or company): the bot finds the referrer and tells #barrier-client-management.
  Kenny applies the free month. Like refunds, the bot never moves money.

## Hands-off operations (Nov 28)
- Kenny does nothing per client. The bot does everything with an API. Grok does click-only jobs from its daily task page
  (`/grok/<GROK_TASKS_SECRET>`, `code/shared/grokTasks.js`), never Kenny.
- GHL access is a private Marketplace app installed on the agency: the bot makes sub-accounts from the "BARRIER Template"
  snapshot and gets a token for any sub-account on demand. No Make.com, no per-client tokens.
- Clients give access by inviting contact@digitalblitzpro.com (Google profile Manager, website admin). Grok accepts the invites.
- Pages go straight to the site through an API where one exists (WordPress via Application Password, GitHub-hosted sites we build).
  Every other platform (Wix, Squarespace, GHL sites, Shopify): Grok publishes from a monthly task with the text ready.
- New sites we build: GitHub repo deployed on a static host, so the bot publishes pages itself and pages load fast.
- Subject lines: every email, nurture included, capitalizes the first word only (sentence case). Kenny switched the S1/S2 nurture from lowercase on Dec 10.

## Pages (Dec 2)
- Each month: 2 city-specific service pages ("Rodent Control in Kentwood, MI") and 1 homeowner-question article.
- Order: main services (growth services, or the first two listed) in the home city, then main services in each other
  service city, then the other services in the home city, then everywhere else. Never the same service and city twice;
  "General Pest Control (recurring plan)" counts as General Pest Control.
- The milestone text reads the Milestone Keyword field as a full sentence.

## Scan and city (Dec 3)
- The $199 deadline counts 14 days from the scan's date in Detroit time. The bot also writes "Barrier - Offer Deadline Text"
  ("December 16") for texts, because GHL's date field can print oddly.
- If another client holds the scan's city, the scan page shows the waitlist instead of "Lock in {city}", and the contact
  gets barrier-city-taken together with barrier-scan-ready, so S5 can send the waitlist version.
- A scan request without a company or city doesn't fail: the contact gets barrier-scan-needs-info (GHL texts the form
  link) and #barrier-prospects is told.
- Messages use one city field, "Barrier - Area": Registered City if set, else the address city, else "your area".

## Directory listings (Dec 5)
- Every client gets GHL Listings, turned on in their own sub-account by Grok as a month-1 task (`m1_listings`). If GHL
  wants billing details to turn it on, Grok stops and Kenny handles it.

## Offer and founding clients (Dec 3, changed Dec 5)
- Standard plan: the first 5 clients are founding clients and get their first 3 months free. In exchange, at 90 days
  they do a recorded review call with Kenny (decided Dec 5): honest, positive or not, and they keep the free months
  either way. Anything published from it says they got 3 months free, and nothing goes on Google or Yelp.
- After those 5, the standard plan's first month is $199 (14-day deadline from the scan, as before).
- New Website plan: unchanged, $497/mo from month one on a 12-month term, never founding.
- Guarantee (all plans, already on the sales page): if the average map ranking for "pest control" in their city hasn't
  improved in 90 days, we keep working free until it does.
- The offer updates itself: the bot counts founding clients (`founding`) and writes the GHL custom values
  "Barrier Offer Line" (`{{custom_values.barrier_offer_line}}`: "3 months free for the first 5 pest companies with code
  FOUNDING (5 of 5 spots left)", then "$199 for your first month") and "Barrier Spots Left" (`{{custom_values.barrier_spots_left}}`) after each purchase and on every deploy. Every nurture message uses the
  offer line; scan pages and `GET /offer` (for the sales page) show the same state. If GHL refuses the update, Slack is
  told and Grok gets the exact values to type.
- If two people buy the last spot at the same moment, the database allows only 5; anyone past 5 pays $199.
- The bot tags `barrier-founding`, gives Grok a task to check the free months, and when spot 5 goes, a task to switch
  the checkout to $199. 90 days after kickoff it tags `barrier-founding-90` (C15 sends the booking link for the call) and posts their
  before-and-after numbers to #barrier-client-management so Kenny's questions are specific.

## Google Business Profile link (Dec 4)
- The Territory Scan form doesn't ask for the profile link. The scan finds the business on Google Maps from company name and city.
- The bot only saves a profile link that points at Google (Maps, Share links, g.page, Google Search/Maps listing pages).
  Anything else, usually the company's own website, counts as blank. The Onboarding Form still asks for it.

## Nurture v4 scans (Dec 5)
- Path A: S1 calls `/hook/<secret>/nurture-scan` for a contact with company, city and **state**. The bot scans them
  (same scan as S4, ~$0.34), fills the v4 fields and tags `barrier-scan-auto` + `barrier-scan-ready` together
  (N2 picks its opener from `barrier-scan-auto`). Missing company, city or state:
  no scan, tag `barrier-autoscan-skipped` (S1 sends the ask texts). Contacts tagged `barrier-data-closed`,
  `barrier-data-not-pest` or `barrier-data-unsure` are never scanned. The contact's State is used, never guessed,
  and a Barrier - GBP URL with a Google ID pins the exact listing.
- Every scan (S4 or Path A) fills Barrier - Scan Summary (3 lines), Scan Insight (one sentence), Top3 Spots,
  AI Mentioned and AI Asked. These lines are built from the numbers by code, not written by AI, so every word traces
  to the scan.
- Week 9: S1 calls `/hook/<secret>/nurture-rescan`. The bot scans again, writes Barrier - Rescan Summary and Rescan
  Link, and tags `barrier-rescan-ready` (never `barrier-scan-ready`, and no new deadline). No earlier scan: no tag,
  so E13 is skipped.
- A first scan (S4 or Path A) that fails for good tags `barrier-scan-needs-info`, so Scan Needs Info follows up and
  then moves them to the monthly nurture.
- S2 week 1 (Dec 5): S2 removes `barrier-rescan-ready`, calls `nurture-rescan` for contacts with a scan, and sends
  "your map this month" with the re-scan (about $0.34 per scanned contact per month).
- Spending check: no scan starts while the DataForSEO balance is under $5 (DATAFORSEO_MIN_BALANCE). Kenny gets one
  alert and the scan retries the next day.
- The offer sync also keeps "Barrier Founding Note" (the founding return line while spots remain, a single space after).

## Grok's connector to every sub-account (Dec 9)
- Grok reaches every GHL sub-account through Barrier Bot, not per-sub-account Lead Connector sign-ins: a remote MCP server at
  `POST /mcp` (code/shared/mcp.js), added in Grok as a custom connector "Blitz Barrier Bot" with header
  `Authorization: Bearer <GROK_MCP_KEY>` (Railway variable; Kenny copies it from Railway into Grok, never into chat).
- Tools: `list_subaccounts` and `ghl_request` (any GHL API call in one sub-account, using the agency app's token for it).
  Blocked: deleting a sub-account, OAuth, SaaS billing. `workflows.delete` is deliberately not a scope.
- The same calls are also on Grok's private link: `/grok/<GROK_TASKS_SECRET>/ghl` (help), `/ghl/locations`, `POST /ghl`.
- The app's scopes in the Marketplace must match `SCOPES` in code/shared/agency.js. New scopes only reach the token after a
  re-install on the agency (Marketplace Install link, or /oauth/app/start?version_id=<app id>).
- The workflow API is a GHL private beta: only sub-accounts HighLevel enabled accept it (else 403 WORKFLOW_API_NOT_ENABLED_FOR_LOCATION).

## Client sub-account (Dec 10)
- After the bot makes a client's sub-account, job `template_values` fills the template's custom values its workflows use:
  Company Name (company), Owner Mobile (the phone on the purchase contact), Bot URL (`<public url>/hook/<webhook secret>`),
  Google Review Link (`search.google.com/local/writereview?placeid=` from the baseline's Maps listing).
- It fills blank values only; a value set by hand is never overwritten. What the bot can't find goes to Grok as one task.
- Review asks read the location-wide Google Review Link, not a per-contact field (the bot never fills one per contact).
- Lead tracking: the template's "A2 Lead Tracking to Bot" posts `{{custom_values.bot_url}}/kpi/event` with customData
  `event` = form_lead, chat_lead, facebook_lead, instagram_lead, inbound_call or review. It fires on the lead tags (once per real
  lead, after the spam check), not on every message. The saved row in `barrier.events` is the record. The bot, not GHL,
  decides a client's first win.
- Booked leads: every software sync (2 hours), a lead from the last 14 days (any `barrier-lead-*` tag) whose phone or email
  is on a scheduled or finished job in FieldRoutes or GorillaDesk gets `barrier-booked`, which ends L1's follow-up texts.
  L1 also stops on a reply or an opportunity moved to Booked/Won/Lost. No calendar condition (Dec 10): the template has no
  calendar, and re-picking one per client would be a manual step that gets missed.
- Past customers (Kenny, Dec 10): a residential customer with at least one finished job and none in the last 12 months.
  A week after month 1 starts, the bot reads them from FieldRoutes or GorillaDesk (up to 5 years back, at most 3,000).
  Other software: Grok sends the client the "Past Customer Upload" form (Digital Blitz account) for a CSV export with names,
  phone, email and last service date; the bot reads it (`client/customer-export`), same 12-month rule. Excel files go back to
  the client as "save as CSV". The same list gets the past-customer offer.
- Before anything is sent, two gates: the client's past-customer offer is answered (onboarding form field
  "Barrier - Past Customer Offer", required; "none" = plain check-up reminder), and Grok confirms the sub-account's A2P brand
  and campaign are approved for marketing. Either missing: a Grok task, and nothing goes out.
- Pacing (Kenny, Dec 10, to avoid carrier flags): the bot, not P1, sets the pace. Daily batches of 25, then 50, then 100,
  growing only while opt-outs stay at or under 2% and bad numbers at or under 10% (held otherwise). Over 4% opt-outs or 20% bad
  numbers pauses that client and alerts #barrier-onboarding; only Kenny restarts it.
- The offer goes in P1's first text only, through the sub-account's custom value "Past Customer Offer". The bot owns that
  value: always lowercase `none` or the offer text, rewritten before the first batch. Nobody types it by hand.
- Contact upserts never carry tags (an upsert can replace existing tags); tags go on in a second call.
- Referrals from happy customers (Kenny, Dec 10): template P2 is referral asks only (no renewal text). R3 adds `barrier-referral`
  when a matched review is 4 or 5 stars; P2 texts 3 days later and once more 90 days after. Asking for referrals, never rewarding reviews.
- Check-in call (Dec 10): Digital Blitz account C20 invites every active client to a 15-minute check-in with Kenny 30 days after
  the kickoff (`barrier-kickoff-done`): one text, one email with the dashboard link, one reminder, then a Slack note to
  #barrier-client-management if not booked. C20b tags `barrier-checkin-booked`. No pressure lines (unlike Stone's version).
- Example scan (Kenny, Dec 11): `/scan/<token>?example=1` shows a real scan to other prospects without the owner's name
  (the verdict is replaced) or their offer box; the button goes to the free Territory Scan form. The Territory Scan page links
  to JM Pest Control's scan this way.
- Example report (Dec 11): `/dash/example` is the real client dashboard filled with made-up numbers for a made-up company
  (Riverbend Pest Control), with an "Example report" banner. The website's monthly report page links to it. No client data.
