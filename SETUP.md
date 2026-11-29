# Setup (one time)

Goal: Kenny does nothing after this. The bot does what has an API; Grok does the click-only jobs from its task page.

## Kenny
- [ ] Approve one database update when Claude asks (Supabase migration `barrier_agency_and_tasks`; SQL is at the end of `schema.sql`).
- [ ] Send Grok the setup doc (`grok-barrier-setup.md`, sent in chat on Nov 28).

## Grok (detailed steps in the setup doc)
1. Slack app token and channel IDs into Railway.
2. Private GHL Marketplace app, installed on the agency (replaces Make.com and per-client tokens).
3. Keep a snapshot named "BARRIER Template" up to date.
4. Five custom fields in Digital Blitz.
5. Onboarding form: client invites contact@digitalblitzpro.com to their Google profile and website.
6. Template: Reviews AI auto-reply, webhook Custom Data.
7. Daily: the task page /grok/<GROK_TASKS_SECRET>.
8. Subject lines; delete the QA key.

## What happens per client after that (no one involved)
C1 purchase -> term, baseline audit. C3 onboarding -> sub-account made from the snapshot, Grok tasks to accept the
Google and website invites. C12 -> software key tested. C5b kickoff -> month 1 work. Every month: posts, pages, report.
