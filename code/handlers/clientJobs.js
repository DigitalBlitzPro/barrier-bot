// Onboarding and review-engine jobs: start_month1, access_check, create_subaccount, template_values, software_test, software_sync,
// review_done, review_do_not_ask, review_approval, photo_intake. Rules: DECISIONS.md (Onboarding, Review engine).

const { loadClient, ensureDashToken, dashLink } = require('./measureJobs');
const { enqueueOnce, NeedsSetup } = require('../shared/queue');
const { checkSite } = require('../shared/siteCheck');
const { alert } = require('../shared/alert');
const { Ghl } = require('../shared/ghl');
const { SubGhl } = require('../shared/subGhl');
const { decrypt, encrypt } = require('../shared/secrets');
const { connectorFor } = require('../shared/software');
const { pastFromCsv } = require('../shared/customerCsv');
const { offerValue } = require('../shared/ghlPayload');
const { parseGhlWebhook } = require('../shared/ghlPayload');
const agency = require('../shared/agency');
const { addTask, GBP_CONNECT, websiteTask, month1Tasks } = require('../shared/grokTasks');

const { siteRepo: siteRepoOf } = require('../shared/github');

const digits = (p) => String(p || '').replace(/\D/g, '').slice(-10);

// C5b: kickoff done. Month 1's work starts now (the scheduler would also queue it within the hour; same key, so never twice).
async function startMonth1({ db, job, deps = {} }) {
  const c = await loadClient(db, job.client_id);
  const id = await enqueueOnce(db, { type: 'monthly_work', clientId: c.id, dedupeKey: `${c.id}:work:0` });
  // Month-1 setup with no API (listings, Bing, Apple, ChatGPT profile, site fixes) goes to Grok's task page.
  const audit = (await db.query(`select body from barrier.work_items where client_id = $1 and kind = 'site_audit' order by id desc limit 1`, [c.id])).rows[0];
  const fixes = ((audit && audit.body && audit.body.checks) || []).filter((x) => !x.ok && x.fix).map((x) => x.fix);
  for (const t of month1Tasks(c, fixes)) await addTask(db, { clientId: c.id, ...t, dedupeKey: `${c.id}:${t.kind}` });
  // Past customers go into P1 reactivation a week in, after the kickoff call and once the template's P1 is live.
  await enqueueOnce(db, { type: 'reactivation_list', clientId: c.id, dedupeKey: `${c.id}:reactivation`,
    runAfter: new Date((deps.now || new Date()).getTime() + 7 * 86400000).toISOString() });
  const token = await ensureDashToken(db, c);
  await (deps.notify || alert)('onboarding', `${c.company} is live. Month 1 work is queued (4 Google posts, 2 local pages, 1 article). Dashboard: ${dashLink(token)}`);
  return { queued: !!id };
}

// C3: after the onboarding form. Checks what the bot can check on its own and tells Kenny what's missing.
async function accessCheck({ db, job, deps = {} }) {
  const c = await loadClient(db, job.client_id);
  const problems = [];
  const site = await checkSite({ website: c.website, city: c.registered_city || c.city, phone: c.phone, company: c.company }, deps.fetchImpl);
  if (site.skipped) problems.push('no website on file');
  else if (site.error || (site.checks || []).some((x) => x.id === 'up' && !x.ok)) problems.push(`website not reachable (${site.error || site.status})`);
  if (!c.gbp_url) problems.push('no Google Business Profile link on file');
  if (!c.registered_city) problems.push('no registered city');
  if (!c.services_offered || !c.services_offered.length) problems.push('no services listed');
  if (problems.length) await (deps.notify || alert)('onboarding', `Access check for ${c.company}: ${problems.join('; ')}.`);
  // Website access: the client invited contact@digitalblitzpro.com (onboarding form); Grok accepts and, for WordPress,
  // makes the publishing login. Sites we host on GitHub need nothing.
  if (c.website && !c.website_login_enc && !siteRepoOf(c)) {
    const t = websiteTask(c);
    await addTask(db, { clientId: c.id, ...t, dedupeKey: `${c.id}:${t.kind}` });
  }
  return { ok: !problems.length, problems, siteScore: site.score ?? null };
}

// C3: make the client's GHL sub-account from the "BARRIER Template" snapshot through the agency app,
// then give Grok the click-only part (accept the GBP manager invite, connect it in Social Planner).
async function createSubaccount({ db, job, deps = {} }) {
  const c = await loadClient(db, job.client_id);
  let locationId = c.ghl_location_id;
  if (!locationId) {
    locationId = await (deps.createLocation || agency.createLocation)(db, c, { fetchImpl: deps.fetchImpl });
    if (!locationId) throw new Error('GHL made the sub-account but returned no id');
    await db.query('update barrier.clients set ghl_location_id = $2, updated_at = now() where id = $1', [c.id, locationId]);
    await (deps.notify || alert)('onboarding', `Sub-account made for ${c.company} (${locationId}). Grok has the task to connect their Google profile.`);
  }
  // New sub-accounts don't always get the agency app automatically. If the bot can't reach this one, Grok installs it.
  const reach = deps.locationToken || agency.locationToken;
  try { await reach(db, locationId, { fetchImpl: deps.fetchImpl }); } catch (e) {
    await addTask(db, { clientId: c.id, kind: 'app_install', title: `${c.company}: add the Barrier Bot app to their sub-account`,
      instructions: `The bot can't reach ${c.company}'s new sub-account (${locationId}) yet.
1. In GoHighLevel Agency view: App Marketplace > Barrier Bot > Manage (or Install).
2. Add the sub-account "${c.company}" to the app's sub-accounts. Save.
3. Click Done. Error the bot saw: ${String(e.message).slice(0, 150)}`, dedupeKey: `${c.id}:app_install` });
  }
  await addTask(db, { clientId: c.id, kind: 'gbp_connect', title: `${c.company}: connect Google Business Profile`, instructions: GBP_CONNECT(c), dedupeKey: `${c.id}:gbp_connect` });
  await enqueueOnce(db, { type: 'template_values', clientId: c.id, dedupeKey: `${c.id}:template_values` });
  return { locationId };
}

const reviewLink = (placeId) => (placeId ? `https://search.google.com/local/writereview?placeid=${encodeURIComponent(placeId)}` : null);

// After the sub-account exists: fill the template's custom values its workflows use (company name in texts, owner
// alerts, bot calls, review link). Retries daily (NeedsSetup) until the bot can reach the sub-account.
// Anything the bot doesn't know goes to Grok as one task. Rules: DECISIONS.md (Client sub-account).
async function templateValues({ db, job, deps = {} }) {
  const c = await loadClient(db, job.client_id);
  const sub = deps.sub || await SubGhl.forClient(c, { fetchImpl: deps.fetchImpl, db });
  const secret = (deps.env || process.env).BARRIER_WEBHOOK_SECRET || '';
  if (secret.length < 24) throw new NeedsSetup('BARRIER_WEBHOOK_SECRET is not set in Railway, so the sub-account\'s Bot URL can\'t be filled.');
  const base = ((deps.env || process.env).BARRIER_PUBLIC_URL || 'https://barrier-bot-production.up.railway.app').replace(/\/$/, '');
  const snap = (await db.query(`select data from barrier.snapshots where client_id = $1 and data->'business'->>'placeId' is not null order by created_at desc limit 1`, [c.id])).rows[0];
  const out = await sub.fillCustomValues({
    'Company Name': c.company,
    'Owner Mobile': c.phone || null,
    'Bot URL': `${base}/hook/${secret}`,
    'Google Review Link': reviewLink(snap && snap.data.business.placeId),
    'Past Customer Offer': c.past_customer_offer || null,
  }, { force: ['Past Customer Offer'] });
  if (out.missing.length) {
    await addTask(db, { clientId: c.id, kind: 'template_values', title: `${c.company}: fill ${out.missing.join(', ')}`, dedupeKey: `${c.id}:template_values`,
      instructions: `The bot couldn't find these for ${c.company}: ${out.missing.join(', ')}.
In GoHighLevel, switch to the sub-account "${c.company}" and go to Settings > Custom Values.
${out.missing.includes('Owner Mobile') ? '- Owner Mobile: the owner\'s cell number, from the onboarding form or the kickoff call. Owner alerts (new leads, missed calls, reviews) text this number.\n' : ''}${out.missing.includes('Past Customer Offer') ? '- Past Customer Offer: ask the client what past customers get (e.g. "$50 off your next treatment"), or type none for a plain check-up reminder. Also put it on their contact in the Digital Blitz account (Barrier - Past Customer Offer), so reactivation can start.\n' : ''}${out.missing.includes('Google Review Link') ? '- Google Review Link: open their Google Business Profile, click "Ask for reviews" (or "Get more reviews"), copy the link and paste it here.\n' : ''}Save, then click Done here.` });
  }
  return out;
}

// C12: test the job software key, then tell GHL (Software Status) so C10/C11 can text the client.
// The connector for a saved connection; a refreshed Jobber token set is saved back encrypted.
function connFor(db, conn, deps = {}) {
  const save = async (secret) => db.query('update barrier.client_connections set secret_enc = $2, updated_at = now() where client_id = $1', [conn.client_id, encrypt(JSON.stringify(secret))]);
  return connectorFor(conn.software, JSON.parse(decrypt(conn.secret_enc)), deps.fetchImpl, { onTokens: save, env: deps.env || process.env });
}

const jobberConnectLink = (c, env = process.env) => {
  const base = (env.BARRIER_PUBLIC_URL || 'https://barrier-bot-production.up.railway.app').replace(/\/$/, '');
  return `${base}/jobber/connect?c=${signClient(c.id, env)}`;
};
function signClient(id, env = process.env) {
  const sig = require('crypto').createHmac('sha256', env.BARRIER_WEBHOOK_SECRET || '').update(`jobber:${id}`).digest('hex').slice(0, 20);
  return `${id}.${sig}`;
}

async function softwareTest({ db, job, deps = {} }) {
  const c = await loadClient(db, job.client_id);
  const conn = (await db.query('select * from barrier.client_connections where client_id = $1', [c.id])).rows[0];
  if (!conn) throw new Error('no software connection saved');
  let status, reason = null;
  let kind;
  try {
    const k = connFor(db, conn, deps);
    kind = k.kind;
    if (k.needsConnect) status = 'Jobber Link';
    else if (!k.api) { status = 'Failed'; reason = `${conn.software} isn't connected automatically yet`; }
    else { await k.api.test(); status = 'Connected'; }
  } catch (e) { status = 'Failed'; reason = e.message.slice(0, 200); }
  await db.query(`update barrier.client_connections set status = $2, updated_at = now() where client_id = $1`,
    [c.id, status === 'Connected' ? 'connected' : status === 'Jobber Link' ? 'untested' : 'failed']);
  const ghl = deps.ghl || new Ghl();
  // Jobber: C13 texts and emails the client this link to approve the Blitz Barrier app in Jobber.
  const fields = { 'Barrier - Software Status': status };
  if (status === 'Jobber Link') fields['Barrier - Software Link'] = jobberConnectLink(c, deps.env || process.env);
  await ghl.setFieldsByName(c.ghl_contact_id, fields);
  await ghl.addTags(c.ghl_contact_id, ['barrier-software-update']);
  if (status === 'Failed') await (deps.notify || alert)('onboarding', `Software connection failed for ${c.company} (${conn.software}): ${reason}.`);
  return { software: conn.software, kind, status, reason };
}

// Every 2 hours: finished jobs -> customers in the client's sub-account tagged review-eligible (the template's
// Review Engine sends the asks), and recent leads now on the schedule -> barrier-booked. Review asks skip customers who
// already left a review, asked not to be asked, or already got this job's ask.
async function softwareSync({ db, job, deps = {} }) {
  const c = await loadClient(db, job.client_id);
  if (c.check_only) return { skipped: 'check only' };
  const conn = (await db.query(`select * from barrier.client_connections where client_id = $1 and status = 'connected'`, [c.id])).rows[0];
  if (!conn) return { skipped: 'not connected' };
  const k = connFor(db, conn, deps);
  if (!k.api) return { skipped: k.kind };
  const sub = deps.sub || await SubGhl.forClient(c, { fetchImpl: deps.fetchImpl, db });
  const since = new Date((deps.now || new Date()).getTime() - 2 * 86400000);
  const jobs = await k.api.finishedJobs(since);
  const seen = (await db.query(
    `select kind, data->>'jobId' as job_id, data->>'phone' as phone from barrier.review_events where client_id = $1 and (kind in ('done','do_not_ask') or at > now() - interval '30 days')`,
    [c.id])).rows;
  const doneJobs = new Set(seen.filter((s) => s.kind === 'asked').map((s) => s.job_id));
  const blocked = new Set(seen.filter((s) => s.kind !== 'asked').map((s) => digits(s.phone)).filter(Boolean));
  let asked = 0, skipped = 0;
  for (const j of jobs) {
    const phone = digits(j.phone);
    if (doneJobs.has(j.jobId) || (phone && blocked.has(phone)) || (!phone && !j.email) || (j.commercial && c.ask_commercial === false)) { skipped++; continue; }
    const contactId = await sub.upsertContact({ firstName: j.firstName, lastName: j.lastName, phone: j.phone, email: j.email, tags: ['review-eligible'] });
    await db.query(`insert into barrier.review_events (client_id, ghl_location_id, ghl_contact_id, tech, kind, data) values ($1, $2, $3, $4, 'asked', $5)`,
      [c.id, c.ghl_location_id, contactId, j.tech || null, JSON.stringify({ jobId: j.jobId, phone, at: j.at })]);
    doneJobs.add(j.jobId);
    asked++;
  }
  // Booked: a recent lead whose phone or email is on a scheduled (or just-finished) job gets barrier-booked, which ends
  // the template's L1 follow-up texts. A failure here never blocks the review asks above.
  let booked = 0, bookedError = null;
  try {
    const now = deps.now || new Date();
    const scheduled = await k.api.bookedJobs(new Date(now.getTime() - 86400000));
    booked = await markBooked(sub, [...jobs, ...scheduled], now);
  } catch (e) { bookedError = String(e.message).slice(0, 200); }
  return { found: jobs.length, asked, skipped, booked, ...(bookedError ? { bookedError } : {}) };
}

// Past customers (DECISIONS.md, Client sub-account): residential customers with no finished job in 12 months.
// reactivation_list (once, a week after month 1 starts) checks the offer and the texting registration, then saves the list.
// reactivation_batch (daily) adds the next batch to the client's sub-account tagged barrier-reactivation, so P1 texts them.
// Batches start small and only grow while opt-outs and bad numbers stay low; too many opt-outs pause the client.
const REACTIVATION_CAP = 3000;
const BATCH_STEPS = [25, 50, 100];
const LIMITS = { holdOptOut: 0.02, holdBad: 0.10, pauseOptOut: 0.04, pauseBad: 0.20, minSent: 25 };

const A2P_TASK = (c) => `Before ${c.company}'s past customers get texts, check their texting registration:
1. In GoHighLevel, switch to the sub-account "${c.company}". Go to Settings > Phone System (or Trust Center) > A2P 10DLC.
2. The Brand and the Campaign must both show Approved, and the campaign's use case must allow marketing ("Marketing" or "Mixed").
3. All good: click Done. Anything else (pending, rejected, customer care only, no registration): mark "Can't do" and say which.`;

// Both gates before anything is saved or sent: the offer is answered and Grok confirmed the texting registration.
async function reactivationGates(db, c, deps = {}) {
  if (!c.past_customer_offer && c.ghl_contact_id) {
    // Grok may have filled the contact field after the onboarding form; GHL doesn't tell the bot, so look.
    const v = await (deps.ghl || new Ghl()).getFieldByName(c.ghl_contact_id, 'Barrier - Past Customer Offer').catch(() => null);
    const offer = v ? offerValue(v) : '';
    if (offer) {
      await db.query('update barrier.clients set past_customer_offer = $2, updated_at = now() where id = $1', [c.id, offer]);
      c.past_customer_offer = offer;
    }
  }
  if (!c.past_customer_offer) {
    await addTask(db, { clientId: c.id, kind: 'past_offer', title: `${c.company}: get the past-customer offer`, dedupeKey: `${c.id}:past_offer`,
      instructions: `${c.company} didn't answer "Offer for past customers" on the onboarding form, so their past-customer texts can't start.
1. Ask the client (or Kenny) what past customers get, e.g. "$50 off your next treatment", or "none" for a plain check-up reminder.
2. In the Digital Blitz GHL account, open ${c.company}'s contact and fill "Barrier - Past Customer Offer". Type none for no offer.
3. Click Done here.` });
    throw new NeedsSetup(`${c.company} has no past-customer offer yet (onboarding form). Grok has the task.`);
  }
  const a2p = (await db.query(`select status, note from barrier.grok_tasks where dedupe_key = $1`, [`${c.id}:a2p`])).rows[0];
  if (!a2p) await addTask(db, { clientId: c.id, kind: 'a2p_check', title: `${c.company}: check texting registration (A2P)`, instructions: A2P_TASK(c), dedupeKey: `${c.id}:a2p` });
  if (!a2p || a2p.status !== 'done') throw new NeedsSetup(`${c.company}'s texting registration isn't confirmed yet${a2p && a2p.status === 'cant' ? ` (Grok: ${a2p.note || 'can\'t do'})` : ''}.`);
}

async function startReactivation(db, c, past, { source, extra = '', notify = alert } = {}) {
  const list = past.slice(0, REACTIVATION_CAP);
  for (const p of list) {
    await db.query(`insert into barrier.reactivation (client_id, customer_id, first_name, last_name, phone, email, last_job_at)
      values ($1, $2, $3, $4, $5, $6, $7) on conflict (client_id, customer_id) do nothing`,
      [c.id, p.customerId, p.firstName || null, p.lastName || null, p.phone || null, p.email || null, p.lastJobAt || null]);
  }
  await db.query(`update barrier.clients set reactivation = $2 where id = $1`, [c.id, JSON.stringify({ status: 'running', size: BATCH_STEPS[0], day: 0 })]);
  await enqueueOnce(db, { type: 'reactivation_batch', clientId: c.id, dedupeKey: `${c.id}:react:1` });
  await notify('onboarding', `${c.company}: ${list.length} past customers (no job in 12 months, from ${source}) are lined up for reactivation`
    + `${past.length > list.length ? ` (capped at ${REACTIVATION_CAP} of ${past.length})` : ''}. Starting at ${BATCH_STEPS[0]} a day and growing only while opt-outs stay low.${extra}`);
  return { found: past.length, saved: list.length };
}

const EXPORT_TASK = (c, software) => `${c.company} uses ${software || 'job software the bot can\'t read'}, so their past customers come from a customer export.
1. Email the client (copy Kenny) the "Past Customer Upload" form link from the Digital Blitz GHL account. Ask for a CSV export of all customers with:
   first and last name, mobile phone, email, and LAST SERVICE DATE. Residential and commercial in one file is fine. Most software has this under Reports or Customers > Export.
   If their software only gives Excel (.xlsx), ask them to "Save As" CSV.
2. Click Done once they've uploaded it. The bot reads it within a minute.`;

async function reactivationList({ db, job, deps = {} }) {
  const c = await loadClient(db, job.client_id);
  if (c.check_only) return { skipped: 'check only' };
  const conn = (await db.query(`select * from barrier.client_connections where client_id = $1 and status = 'connected'`, [c.id])).rows[0];
  const k = conn ? connFor(db, conn, deps) : null;
  if (!k || !k.api) {
    await addTask(db, { clientId: c.id, kind: 'customer_export', title: `${c.company}: get their customer export`, instructions: EXPORT_TASK(c, c.job_software || (conn && conn.software)), dedupeKey: `${c.id}:customer_export` });
    return { waiting: 'customer export (Grok has the task)' };
  }
  await reactivationGates(db, c, deps);
  const now = deps.now || new Date();
  const past = (await k.api.pastCustomers(new Date(now.getTime() - 365 * 86400000), now)).filter((p) => digits(p.phone).length === 10 || p.email);
  return startReactivation(db, c, past, { source: conn.software, notify: deps.notify || alert });
}

// The client uploaded their customer export (Digital Blitz account form "Past Customer Upload" -> client/customer-export).
async function customerExport({ db, job, deps = {} }) {
  const ev = (await db.query('select * from barrier.events where id = $1', [job.event_id])).rows[0];
  if (!ev) throw new Error(`event ${job.event_id} not found`);
  const c = (await db.query('select * from barrier.clients where ghl_contact_id = $1', [ev.ghl_contact_id])).rows[0];
  if (!c) throw new Error(`no client for contact ${ev.ghl_contact_id}`);
  const notify = deps.notify || alert;
  const urls = []; const scan = (v) => {
    if (Array.isArray(v)) return v.forEach(scan);
    if (v && typeof v === 'object') return Object.values(v).forEach(scan);
    for (const m of String(v || '').matchAll(/https:\/\/[^\s"',]+/g)) urls.push(m[0]);
  };
  scan(ev.payload);
  const file = urls.find((u) => /\.(csv|xlsx?|txt)(\?|$)/i.test(u)) || urls.find((u) => /storage|filesafe|msgsndr|leadconnector|upload/i.test(u));
  const bad = async (why) => {
    await addTask(db, { clientId: c.id, kind: 'customer_export_fix', title: `${c.company}: customer export needs a fix`, dedupeKey: `${c.id}:export_fix:${job.event_id}`,
      instructions: `The bot couldn't use ${c.company}'s customer export: ${why}.\nAsk the client for a CSV with first name, last name, mobile phone, email and last service date, and have them upload it again on the "Past Customer Upload" form. Then click Done.` });
    await notify('onboarding', `${c.company}'s customer export couldn't be used: ${why}. Grok has the task.`);
    return { ok: false, reason: why };
  };
  if (!file) return bad('no file was attached');
  if (/\.xlsx?(\?|$)/i.test(file)) return bad('it is an Excel file, not a CSV');
  const res = await (deps.fetchImpl || fetch)(file, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) return bad(`the file couldn't be downloaded (HTTP ${res.status})`);
  const text = await res.text();
  if (text.length > 20 * 1024 * 1024) return bad('the file is over 20 MB');
  const now = deps.now || new Date();
  const out = pastFromCsv(text, new Date(now.getTime() - 365 * 86400000));
  if (!out.ok) return bad(out.reason);
  if (!out.customers.length) return bad(`none of its ${out.counts.rows} rows is a past customer with a phone or email (${JSON.stringify(out.counts)})`);
  await reactivationGates(db, c, deps);
  const k = out.counts;
  return startReactivation(db, c, out.customers, { source: 'their customer export', notify,
    extra: ` From ${k.rows} rows: ${k.recent} served in the last year, ${k.commercial} commercial, ${k.noDate} with no readable date, ${k.noContact} with no phone or email, ${k.duplicate} duplicates.` });
}

// Pure: next batch size and whether to pause, from what the earlier batches got back.
function nextBatch({ size, sent, optedOut, bad }) {
  if (sent < LIMITS.minSent) return { size, pause: null };
  const o = optedOut / sent, b = bad / sent;
  const pct = (x) => `${Math.round(x * 1000) / 10}%`;
  if (o > LIMITS.pauseOptOut) return { size, pause: `${pct(o)} opted out` };
  if (b > LIMITS.pauseBad) return { size, pause: `${pct(b)} of numbers were bad` };
  if (o > LIMITS.holdOptOut || b > LIMITS.holdBad) return { size, pause: null, held: true };
  return { size: BATCH_STEPS.find((s) => s > size) || size, pause: null };
}

async function reactivationBatch({ db, job, deps = {} }) {
  const c = await loadClient(db, job.client_id);
  const st = c.reactivation || {};
  if (st.status !== 'running') return { skipped: `reactivation is ${st.status || 'not started'}` };
  const sub = deps.sub || await SubGhl.forClient(c, { fetchImpl: deps.fetchImpl, db });
  // P1 reads the offer from the sub-account; make sure it matches before anyone is texted (the bot owns this value).
  if (!st.day && sub.fillCustomValues) await sub.fillCustomValues({ 'Past Customer Offer': c.past_customer_offer || null }, { force: ['Past Customer Offer'] });
  const sent = Number((await db.query(`select count(*)::int as n from barrier.reactivation where client_id = $1 and status = 'added'`, [c.id])).rows[0].n);
  let size = st.size || BATCH_STEPS[0];
  if (sent) {
    const [optedOut, bad] = [await sub.countTagged(['barrier-reactivation', 'barrier-sms-opted-out']), await sub.countTagged(['barrier-reactivation', 'barrier-invalid-number'])];
    const n = nextBatch({ size, sent, optedOut, bad });
    if (n.pause) {
      await db.query(`update barrier.clients set reactivation = $2 where id = $1`, [c.id, JSON.stringify({ ...st, status: 'paused', reason: n.pause })]);
      await (deps.notify || alert)('onboarding', `${c.company}: past-customer texts PAUSED after ${sent} sent: ${n.pause}. Nothing more goes out until Kenny decides.`);
      return { paused: n.pause, sent };
    }
    size = n.size;
  }
  const rows = (await db.query(`select * from barrier.reactivation where client_id = $1 and status = 'pending' order by id limit $2`, [c.id, size])).rows;
  const pause = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  let added = 0;
  for (const r of rows) {
    await sub.upsertContact({ firstName: r.first_name, lastName: r.last_name, phone: r.phone, email: r.email, tags: ['barrier-reactivation'] });
    await db.query(`update barrier.reactivation set status = 'added', added_at = now() where id = $1`, [r.id]);
    added++;
    if (added % 40 === 0) await pause(5000); // GHL allows about 100 calls per 10 seconds per sub-account
  }
  const left = Number((await db.query(`select count(*)::int as n from barrier.reactivation where client_id = $1 and status = 'pending'`, [c.id])).rows[0].n);
  const day = (st.day || 0) + 1;
  if (!left) {
    await db.query(`update barrier.clients set reactivation = $2 where id = $1`, [c.id, JSON.stringify({ status: 'done', size, day })]);
    await (deps.notify || alert)('onboarding', `${c.company}: all ${sent + added} past customers have been added to reactivation.`);
    return { added, left: 0, done: true };
  }
  await db.query(`update barrier.clients set reactivation = $2 where id = $1`, [c.id, JSON.stringify({ status: 'running', size, day })]);
  const now = deps.now || new Date();
  await enqueueOnce(db, { type: 'reactivation_batch', clientId: c.id, dedupeKey: `${c.id}:react:${day + 1}`, runAfter: new Date(now.getTime() + 86400000).toISOString() });
  return { added, left, size };
}

async function markBooked(sub, jobs, now) {
  const phones = new Set(jobs.map((j) => digits(j.phone)).filter((p) => p.length === 10));
  const emails = new Set(jobs.map((j) => String(j.email || '').trim().toLowerCase()).filter(Boolean));
  if (!phones.size && !emails.size) return 0;
  let n = 0;
  for (const lead of await sub.openLeads(14, now)) {
    const p = digits(lead.phone); const e = String(lead.email || '').trim().toLowerCase();
    if ((p.length === 10 && phones.has(p)) || (e && emails.has(e))) { await sub.addTags(lead.id, ['barrier-booked']); n++; }
  }
  return n;
}

// Events from client sub-accounts carry the sub-account's location id.
async function eventContext(db, job) {
  const ev = (await db.query('select * from barrier.events where id = $1', [job.event_id])).rows[0];
  if (!ev) throw new Error(`event ${job.event_id} not found`);
  const parsed = parseGhlWebhook(ev.payload);
  const locationId = parsed.locationId || ev.ghl_location_id;
  const c = locationId ? (await db.query('select * from barrier.clients where ghl_location_id = $1', [locationId])).rows[0] : null;
  if (!c) throw new Error(`no client has sub-account ${locationId}`);
  const raw = parsed.raw || {};
  const pick = (...names) => { for (const n of names) { const k = Object.keys(raw).find((x) => x.toLowerCase() === n.toLowerCase()); if (k && raw[k] !== '') return raw[k]; } return null; };
  return { c, parsed, raw, pick, locationId };
}

async function reviewDone({ db, job }) {
  const { c, parsed, pick, locationId } = await eventContext(db, job);
  const asked = (await db.query(
    `select tech, data from barrier.review_events where client_id = $1 and ghl_contact_id = $2 and kind = 'asked' order by at desc limit 1`, [c.id, parsed.contactId])).rows[0];
  const tech = asked?.tech || pick('tech', 'Tech Name', 'Technician', 'Barrier - Tech') || null;
  await db.query(`insert into barrier.review_events (client_id, ghl_location_id, ghl_contact_id, tech, kind, data) values ($1, $2, $3, $4, 'done', $5)`,
    [c.id, locationId, parsed.contactId, tech, JSON.stringify({ phone: digits(pick('phone')), jobId: asked?.data?.jobId || null })]);
  return { client: c.id, tech };
}

async function reviewDoNotAsk({ db, job }) {
  const { c, parsed, pick, locationId } = await eventContext(db, job);
  await db.query(`insert into barrier.review_events (client_id, ghl_location_id, ghl_contact_id, kind, data) values ($1, $2, $3, 'do_not_ask', $4)`,
    [c.id, locationId, parsed.contactId, JSON.stringify({ phone: digits(pick('phone')) })]);
  return { client: c.id };
}

// A review under 4 stars: the template sends the drafted reply to the client for approval; this records it and tells Kenny.
async function reviewApproval({ db, job, deps = {} }) {
  const { c, parsed, pick, locationId } = await eventContext(db, job);
  const rating = pick('rating', 'Review Rating', 'Barrier - Review Rating');
  const text = pick('review_text', 'Review Text', 'review', 'Barrier - Review Text');
  const reviewer = pick('reviewer', 'Reviewer Name', 'full_name', 'name');
  await db.query(`insert into barrier.review_events (client_id, ghl_location_id, ghl_contact_id, kind, data) values ($1, $2, $3, 'approval', $4)`,
    [c.id, locationId, parsed.contactId, JSON.stringify({ rating, text, reviewer })]);
  await (deps.notify || alert)('clients', `${c.company} got a ${rating || 'low'}★ review${reviewer ? ` from ${reviewer}` : ''}. The draft reply went to the client to approve.${text ? `\n"${String(text).slice(0, 300)}"` : ''}`);
  return { client: c.id, rating };
}

// Tech review text (DECISIONS.md, Review engine): for software the bot can't read, a tech texts the client's GHL number
// "R 616-555-0101 Jane" after a job. Each customer number becomes a review ask credited to that tech, and the tech gets a
// short reply saying what happened. Pure parser first.
const PHONE_RE = /(?:\+?1[\s.-]?)?\(?(\d{3})\)?[\s.-]?(\d{3})[\s.-]?(\d{4})(?!\d)/g;
function parseTechText(text) {
  const body = String(text || '').trim();
  if (!/^(r|review|rev)\b[\s:.-]*/i.test(body)) return { ok: false, reason: 'no R at the start' };
  const rest = body.replace(/^(r|review|rev)\b[\s:.-]*/i, '');
  const matches = [...rest.matchAll(PHONE_RE)];
  const out = [];
  matches.forEach((m, i) => {
    const phone = `${m[1]}${m[2]}${m[3]}`;
    const after = rest.slice(m.index + m[0].length, i + 1 < matches.length ? matches[i + 1].index : undefined);
    const name = after.split(/\r?\n|[,;]/)[0].replace(/[^A-Za-z' -]/g, ' ').replace(/\s+/g, ' ').trim();
    const [first, ...last] = name ? name.split(' ') : [];
    if (!out.some((o) => o.phone === phone)) out.push({ phone, firstName: first || '', lastName: last.join(' ') });
  });
  return out.length ? { ok: true, customers: out.slice(0, 10) } : { ok: false, reason: 'no phone number' };
}
const pretty = (p) => `${p.slice(0, 3)}-${p.slice(3, 6)}-${p.slice(6)}`;

async function techReview({ db, job, deps = {} }) {
  const { c, parsed, pick, locationId } = await eventContext(db, job);
  const tags = String(pick('tags') || '').toLowerCase();
  if (tags && !tags.split(/\s*,\s*/).includes('barrier-tech')) return { client: c.id, asked: 0, reason: 'sender is not a tech' };
  const tech = pick('tech', 'Tech Name', 'full_name', 'name') || null;
  const sub = deps.sub || await SubGhl.forClient(c, { fetchImpl: deps.fetchImpl, db });
  const reply = async (msg) => { if (parsed.contactId) await sub.sendSms(parsed.contactId, msg).catch((e) => console.error('[tech reply]', e.message)); };
  const p = parseTechText(pick('message', 'message_body', 'body'));
  if (!p.ok) {
    // R6's trigger matches "R " anywhere, so most tech texts that land here aren't review requests: stay quiet unless
    // the text starts with R but has no number.
    if (p.reason === 'no phone number') await reply('Couldn\'t find a customer number. Text R, then their number and first name, like: R 616-555-0101 Jane');
    return { client: c.id, asked: 0, reason: p.reason };
  }
  const seen = (await db.query(
    `select kind, data->>'phone' as phone from barrier.review_events where client_id = $1 and (kind in ('done','do_not_ask') or (kind = 'asked' and at > now() - interval '30 days'))`, [c.id])).rows;
  const why = new Map();
  for (const s of seen) if (s.phone) why.set(s.phone, why.get(s.phone) === 'blocked' || s.kind !== 'asked' ? 'blocked' : 'recent');
  const lines = []; let asked = 0;
  const day = (deps.now || new Date()).toISOString().slice(0, 10);
  for (const cu of p.customers) {
    const w = why.get(cu.phone);
    if (w) { lines.push(`${pretty(cu.phone)}: skipped (${w === 'blocked' ? 'already reviewed or asked us not to ask' : 'already asked this month'})`); continue; }
    if (cu.phone === digits(pick('phone'))) { lines.push(`${pretty(cu.phone)}: skipped (that's your own number)`); continue; }
    const contactId = await sub.upsertContact({ firstName: cu.firstName, lastName: cu.lastName, phone: cu.phone, tags: ['review-eligible'] });
    await db.query(`insert into barrier.review_events (client_id, ghl_location_id, ghl_contact_id, tech, kind, data) values ($1, $2, $3, $4, 'asked', $5)`,
      [c.id, locationId, contactId, tech, JSON.stringify({ jobId: `tech:${cu.phone}:${day}`, phone: cu.phone, via: 'tech_text' })]);
    lines.push(`${pretty(cu.phone)}${cu.firstName ? ` (${cu.firstName})` : ''}: review request going out`);
    asked++;
  }
  await reply(`Got it. ${lines.join('. ')}.`);
  return { client: c.id, asked, skipped: p.customers.length - asked, tech };
}

// Tech photo form in the client sub-account -> photos for Google posts.
async function photoIntake({ db, job }) {
  const { c, raw, pick, locationId } = await eventContext(db, job);
  const urls = new Set();
  const scan = (v) => {
    if (Array.isArray(v)) return v.forEach(scan);
    if (v && typeof v === 'object') return Object.values(v).forEach(scan);
    for (const m of String(v || '').matchAll(/https:\/\/[^\s"',]+/g)) if (/\.(jpe?g|png|webp|heic)(\?|$)/i.test(m[0]) || /photo|image|upload|storage|filesafe|msgsndr/i.test(m[0])) urls.add(m[0]);
  };
  const ev = (await db.query('select payload from barrier.events where id = $1', [job.event_id])).rows[0];
  scan(ev.payload);
  const tech = pick('tech', 'Tech Name', 'Technician', 'Barrier - Tech') || null;
  const note = pick('note', 'Photo Note', 'Note', 'Job Note', 'What was done', 'Barrier - Photo Note') || null;
  for (const url of urls) {
    await db.query(`insert into barrier.photos (client_id, ghl_location_id, url, tech, note) select $1, $2, $3, $4, $5 where not exists (select 1 from barrier.photos where client_id = $1 and url = $3)`,
      [c.id, locationId, url, tech, note]);
  }
  return { client: c.id, photos: urls.size, fields: Object.keys(raw).length };
}

// C1 with "Barrier - Referred By" (a Client ID or company name): the referrer earns a free month.
// Like refunds, credits are Kenny's to apply (DECISIONS.md, Referrals); the bot finds the referrer and tells him.
async function referral({ db, job, deps = {} }) {
  const c = await loadClient(db, job.client_id);
  const ref = String((c.raw_fields || {})['Barrier - Referred By'] || '').trim();
  if (!ref) return { skipped: 'no referrer' };
  const byId = /^\d+$/.test(ref) ? (await db.query('select * from barrier.clients where id = $1', [Number(ref)])).rows[0] : null;
  const byName = byId ? null : (await db.query(`select * from barrier.clients where lower(company) = lower($1) and id <> $2 order by id limit 2`, [ref, c.id])).rows;
  const who = byId || (byName && byName.length === 1 ? byName[0] : null);
  await (deps.notify || alert)('clients', who
    ? `Referral: ${c.company} signed up, referred by ${who.company} (client ${who.id}, ${who.status}). Apply one free month to ${who.company}'s subscription.`
    : `Referral: ${c.company} signed up and named "${ref}" as their referrer, but no single client matches. Check who it is and apply their free month.`);
  return { referrer: who ? who.id : null, given: ref };
}

// jobber_check_link: posts a check-only client's Connect Jobber link to #barrier-onboarding (queued by hand).
async function jobberCheckLink({ db, job, deps = {} }) {
  const c = await loadClient(db, job.client_id);
  if (!c.check_only) throw new Error('jobber_check_link is only for check-only clients');
  await (deps.notify || alert)('onboarding', `Jobber check link for ${c.company} (read only; open it, sign in to Jobber, press Allow; works for 1 hour after opening): ${jobberConnectLink(c, deps.env || process.env)}`);
  return { posted: true };
}

// jobber_check: re-runs the read-only Jobber check for a check-only client with its saved tokens (queued by hand).
async function jobberCheck({ db, job, deps = {} }) {
  const c = await loadClient(db, job.client_id);
  if (!c.check_only) throw new Error('jobber_check is only for check-only clients');
  const conn = (await db.query('select * from barrier.client_connections where client_id = $1', [c.id])).rows[0];
  if (!conn) throw new Error('no Jobber connection saved yet');
  const { checkReport } = require('../jobberOauth');
  return { ok: await checkReport(db, c, JSON.parse(decrypt(conn.secret_enc)), { env: deps.env || process.env, fetchImpl: deps.fetchImpl, notify: deps.notify || alert }) };
}

module.exports = { jobberCheck, jobberCheckLink, signClient, jobberConnectLink, customerExport, techReview, parseTechText, reactivationList, reactivationBatch, nextBatch, referral, startMonth1, accessCheck, createSubaccount, templateValues, reviewLink, softwareTest, softwareSync, reviewDone, reviewDoNotAsk, reviewApproval, photoIntake };
