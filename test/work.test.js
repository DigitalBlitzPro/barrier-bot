const test = require('node:test');
const assert = require('node:assert');
const { buildReport, monthlyReport } = require('../code/handlers/monthlyReport');
const { monthlyWork, postTimes } = require('../code/handlers/monthlyWork');
const { softwareSync, photoIntake, createSubaccount, templateValues, reviewLink, reactivationList } = require('../code/handlers/clientJobs');
const { renderDash, renderWork } = require('../code/dashPage');
const { sanitizeHtml } = require('../code/shared/writer');
const { NeedsSetup } = require('../code/shared/queue');

process.env.BARRIER_SECRETS_KEY = process.env.BARRIER_SECRETS_KEY || 'x'.repeat(64);
const { encrypt } = require('../code/shared/secrets');

test('report: compares with last month, finds milestones and risks only from the numbers', () => {
  const work = [{ kind: 'gbp_post', status: 'scheduled' }, { kind: 'gbp_post', status: 'draft' }, { kind: 'local_page', status: 'published' }, { kind: 'article', status: 'ready' }];
  const r = buildReport({ cur: { grid_pct: 55, reviews: 48, rating: 4.8, ai_hits: 2, ai_asked: 10 }, prev: { grid_pct: 40, reviews: 41, ai_hits: 0 }, work, now: new Date('2026-12-26T00:00:00Z') });
  assert.equal(r.month, 'December 2026');
  assert.deepEqual([r.grid, r.prevGrid, r.newReviews, r.posts, r.pages], [55, 40, 7, 1, 1]); // 'ready' pages aren't live yet
  assert.equal(r.milestone, "You're now top 3 on Google Maps in 50% or more of your area.");
  assert.deepEqual(r.risks, []);
  const bad = buildReport({ cur: { grid_pct: 20, reviews: 41, rating: 3.9, ai_hits: 0 }, prev: { grid_pct: 40, reviews: 41, rating: 4.2, ai_hits: 0 }, work: [] });
  assert.equal(bad.milestone, null);
  assert.equal(bad.risks.length, 3);
});

test('monthlyReport writes the GHL fields and tags, and waits if the snapshot is missing', async () => {
  const client = { id: 4, company: 'Bug Busters', ghl_contact_id: 'c4', registered_city: 'Mesa', dash_token: 'tok1234567890' };
  const cur = { id: 9, kind: 'monthly', cycle: 1, grid_pct: 30, reviews: 12, rating: 4.9, ai_hits: 1, ai_asked: 10, data: {} };
  const base = { id: 8, kind: 'baseline', cycle: 0, grid_pct: 10, reviews: 10, ai_hits: 0, data: {} };
  const mk = (snaps) => ({ async query(sql) {
    if (/from barrier.clients/.test(sql)) return { rows: [client] };
    if (/from barrier.snapshots/.test(sql)) return { rows: snaps };
    if (/from barrier.work_items/.test(sql)) return { rows: [{ kind: 'gbp_post', status: 'scheduled' }] };
    return { rows: [] };
  } });
  const sent = {};
  const ghl = { async setFieldsByName(id, f) { sent.fields = { ...(sent.fields || {}), ...f }; }, async addTags(id, t) { sent.tags = t; } };
  const out = await monthlyReport({ db: mk([cur, base]), job: { client_id: 4, dedupe_key: '4:report:1' }, deps: { ghl, notify: async () => {} } });
  assert.equal(out.newReviews, 2);
  assert.equal(sent.fields['Barrier - Grid Pct'], '30');
  assert.equal(sent.fields['Barrier - Milestone City'], 'Mesa');
  assert.deepEqual(sent.tags, ['barrier-report-ready', 'barrier-milestone']);
  assert.match(sent.fields['Barrier - Dashboard Link'], /\/dash\/tok1234567890$/);
  assert.equal(sent.fields['Barrier - AI Asked'], '10');
  await assert.rejects(monthlyReport({ db: mk([base]), job: { client_id: 4, dedupe_key: '4:report:1' }, deps: { ghl } }), /no snapshot yet/);
});

test('post times: a week apart, never in the past', () => {
  const t = postTimes('2026-11-01T12:00:00Z', new Date('2026-10-30T00:00:00Z'));
  assert.deepEqual(t.map((d) => d.toISOString().slice(0, 10)), ['2026-11-02', '2026-11-09', '2026-11-16', '2026-11-23']);
  const late = postTimes('2026-11-01T12:00:00Z', new Date('2026-11-12T00:00:00Z'));
  assert.ok(late.every((d) => d > new Date('2026-11-12T00:00:00Z')));
  assert.ok(late[1] - late[0] >= 86400000);
});

// A small in-memory stand-in for the tables monthlyWork touches.
function workDb(client) {
  const items = []; const jobs = [];
  return {
    items, jobs,
    async query(sql, p = []) {
      if (/from barrier.clients/.test(sql)) return { rows: [client] };
      if (/from barrier.work_items where client_id = \$1 and cycle/.test(sql)) return { rows: items.filter((w) => w.cycle === p[1]) };
      if (/select body from barrier.work_items/.test(sql)) return { rows: items.map((w) => ({ body: w.body })) };
      if (/from barrier.photos/.test(sql)) return { rows: [{ id: 1, url: 'https://x/a.jpg', note: 'sealed a gap under the garage door' }] };
      if (/insert into barrier.work_items/.test(sql)) {
        const kind = /'gbp_post'/.test(sql) ? 'gbp_post' : /'local_page'/.test(sql) ? 'local_page' : 'article';
        const row = { id: items.length + 1, client_id: p[0], cycle: p[1], kind, status: 'draft', title: p[2], body: JSON.parse(p[3]), token: p[4] || null };
        items.push(row); return { rows: [row] };
      }
      const m = /update barrier.work_items set status = '(\w+)'/.exec(sql);
      if (m) { const w = items.find((x) => x.id === p[0]); w.status = m[1]; return { rows: [] }; }
      if (/insert into barrier.grok_tasks/.test(sql)) {
        if (jobs.some((t) => t.dedupe === p[5])) return { rows: [] };
        jobs.push({ dedupe: p[5], title: p[2], instructions: p[3] }); return { rows: [{ id: jobs.length }] };
      }
      return { rows: [] };
    },
  };
}

test('monthlyWork writes 4 posts, 2 pages and an article, schedules posts, and never rewrites on a re-run', async () => {
  const client = { id: 3, company: 'Bug Busters', city: 'Mesa', registered_city: 'Mesa', phone: '4805551212', services_offered: ['Ants', 'Scorpions'], activated_at: '2026-11-01T12:00:00Z' };
  const db = workDb(client);
  let asks = 0;
  const ask = async ({ system }) => { asks++; return /JSON only/.test(system)
    ? { text: JSON.stringify({ title: 'Ant Control in Mesa', slug: 'Ant Control Mesa!', metaDescription: 'd', h1: 'Ants', html: `<p onclick="x()">${'a'.repeat(600)} 100% safe</p><script>bad()</script>` }), usd: 0.01 }
    : { text: 'Fall means mice. Our spray is non-toxic.', usd: 0.001 }; };
  const notes = [];
  const scheduledPosts = [];
  const sub = { async googleAccount() { return { id: 'acc1' }; }, async schedulePost(p) { scheduledPosts.push(p); return `post${scheduledPosts.length}`; } };
  const out = await monthlyWork({ db, job: { id: 1, client_id: 3, dedupe_key: '3:work:0' }, deps: { ask, sub, notify: async (ch, t) => notes.push(t), now: new Date('2026-11-01T13:00:00Z') } });
  assert.equal(asks, 7);
  assert.equal(out.posts, 4);
  assert.equal(out.pagesWaiting, 3);
  assert.equal(scheduledPosts[0].imageUrl, 'https://x/a.jpg');
  assert.match(scheduledPosts[0].text, /family-friendly/);
  const page = db.items.find((w) => w.kind === 'local_page');
  assert.equal(page.body.slug, 'ant-control-mesa');
  assert.doesNotMatch(page.body.html, /script|onclick|100% safe/);
  assert.equal(db.jobs.length, 1);
  assert.match(db.jobs[0].instructions, /\/work\//);
  assert.equal(notes.length, 0);
  await monthlyWork({ db, job: { id: 1, client_id: 3, dedupe_key: '3:work:0' }, deps: { ask, sub, notify: async (ch, t) => notes.push(t) } });
  assert.equal(asks, 7);
  assert.equal(scheduledPosts.length, 4);
  assert.equal(db.jobs.length, 1);
});

test('monthlyWork keeps the writing and waits when the sub-account is not set up', async () => {
  const client = { id: 3, company: 'Bug Busters', city: 'Mesa', services_offered: ['Ants'] };
  const db = workDb(client);
  const ask = async ({ system }) => (/JSON only/.test(system)
    ? { text: JSON.stringify({ title: 'T', slug: 't', metaDescription: 'd', h1: 'h', html: `<p>${'a'.repeat(600)}</p>` }), usd: 0 } : { text: 'post', usd: 0 });
  await assert.rejects(monthlyWork({ db, job: { id: 1, client_id: 3, dedupe_key: '3:work:0' }, deps: { ask, notify: async () => {} } }), NeedsSetup);
  assert.equal(db.items.filter((w) => w.kind === 'gbp_post' && w.status === 'draft').length, 4);
});

test('software sync asks each finished job once and skips do-not-ask and reviewed customers', async () => {
  const client = { id: 5, company: 'X', ghl_location_id: 'loc1', ask_commercial: false };
  const conn = { software: 'FieldRoutes', secret_enc: encrypt(JSON.stringify({ key: 'k', token: 't', subdomain: 'acme' })) };
  const inserted = [];
  const db = { async query(sql, p) {
    if (/from barrier.clients/.test(sql)) return { rows: [client] };
    if (/from barrier.client_connections/.test(sql)) return { rows: [conn] };
    if (/from barrier.review_events/.test(sql)) return { rows: [{ kind: 'asked', job_id: 'fr:1' }, { kind: 'do_not_ask', phone: '5550000002' }] };
    if (/insert into barrier.review_events/.test(sql)) { inserted.push(p); return { rows: [] }; }
    return { rows: [] };
  } };
  const responses = {
    'appointment/search': { appointments: [{ appointmentID: 1, status: 1, customerID: 11, servicedBy: 7 }, { appointmentID: 2, status: 1, customerID: 12, servicedBy: 7 }, { appointmentID: 3, status: 1, customerID: 13, servicedBy: 7 }, { appointmentID: 4, status: 1, customerID: 14, servicedBy: 7 }] },
    'customer/get': { customers: [{ customerID: 11, fname: 'A', phone1: '5550000001' }, { customerID: 12, fname: 'B', phone1: '5550000002' }, { customerID: 13, fname: 'C', phone1: '5550000003' }, { customerID: 14, fname: 'D', phone1: '5550000004', commercialAccount: '1' }] },
    'employee/get': { employees: [{ employeeID: 7, fname: 'Sam', lname: 'Tech' }] },
  };
  const fetchImpl = async (url) => ({ ok: true, status: 200, text: async () => JSON.stringify(responses[url.split('/api/')[1]]) });
  const upserts = [];
  const tagged = [];
  const sub = { async upsertContact(c) { upserts.push(c); return 'ct3'; },
    async openLeads() { return [{ id: 'L1', phone: '+1 (555) 000-0003' }, { id: 'L2', phone: '5559999999' }]; },
    async addTags(id, t) { tagged.push([id, t]); } };
  const out = await softwareSync({ db, job: { client_id: 5 }, deps: { fetchImpl, sub } });
  assert.deepEqual(out, { found: 4, asked: 1, skipped: 3, booked: 1 });
  assert.deepEqual(tagged, [['L1', ['barrier-booked']]]); // a lead whose job is done was booked too
  assert.equal(upserts[0].firstName, 'C');
  assert.deepEqual(upserts[0].tags, ['review-eligible']);
  assert.equal(inserted[0][3], 'Sam Tech');
});

test('photo intake saves photo links from the tech form', async () => {
  const rows = [];
  const payload = { contact_id: 'p1', location: { id: 'loc1' }, customData: { tech: 'Sam', note: 'webs cleared', photo_url: 'https://storage.example.com/u/123.jpg' } };
  const db = { async query(sql, p) {
    if (/from barrier.events/.test(sql)) return { rows: [{ id: 1, payload, ghl_location_id: 'loc1' }] };
    if (/from barrier.clients where ghl_location_id/.test(sql)) return { rows: [{ id: 5 }] };
    if (/insert into barrier.photos/.test(sql)) { rows.push(p); return { rows: [] }; }
    return { rows: [] };
  } };
  const out = await photoIntake({ db, job: { event_id: 1 } });
  assert.equal(out.photos, 1);
  assert.deepEqual(rows[0].slice(2), ['https://storage.example.com/u/123.jpg', 'Sam', 'webs cleared']);
});

test('sub-account creation waits until the agency app is installed', async () => {
  const db = { async query(sql) { return { rows: /barrier.settings/.test(sql) ? [] : [{ id: 1, company: 'X' }] }; } };
  await assert.rejects(createSubaccount({ db, job: { client_id: 1 } }), NeedsSetup);
});

test('dashboard and page preview render, and strip unsafe HTML', () => {
  const html = renderDash({ client: { company: 'Bug <Busters>', registered_city: 'Mesa' }, baseline: { grid_pct: 10, reviews: 5, ai_hits: 0, ai_asked: 10, created_at: '2026-11-01', data: { points: [{ row: 3, col: 3, rank: 4 }] } },
    latest: { grid_pct: 30, reviews: 9, ai_hits: 2, ai_asked: 10, created_at: '2026-11-27', data: { points: [] } },
    work: [{ kind: 'local_page', status: 'ready', title: 'Ants in Mesa', token: 'abcdefghijkl', created_at: '2026-11-02' }], leaders: [{ tech: 'Sam', month: 3, total: 9 }] });
  assert.match(html, /Bug &lt;Busters&gt;/);
  assert.match(html, /up 20 from the start/);
  assert.match(html, /\/work\/abcdefghijkl/);
  assert.match(html, /Sam/);
  assert.equal(sanitizeHtml('<p class="x">hi<script>alert(1)</script><a href="javascript:x">l</a><img src=x onerror=y></p>'), '<p>hil</p>');
  assert.doesNotMatch(renderWork({ kind: 'article', status: 'ready', body: { title: 't', html: '<p>ok</p><script>x</script>' } }, { company: 'X' }), /<script>x/);
});

test('sub-account creation saves the id and gives Grok the Google connect task once', async () => {
  const calls = [];
  const db = { async query(sql, p) { calls.push(sql); if (/from barrier.clients/.test(sql)) return { rows: [{ id: 1, company: 'X', registered_city: 'Mesa' }] };
    if (/insert into barrier.grok_tasks/.test(sql)) return { rows: [{ id: 5 }] }; return { rows: [] }; } };
  const out = await createSubaccount({ db, job: { client_id: 1 }, deps: { createLocation: async () => 'locNEW123456', locationToken: async () => 'tok', notify: async () => {} } });
  assert.equal(out.locationId, 'locNEW123456');
  assert.ok(calls.some((s) => /set ghl_location_id/.test(s)));
  assert.ok(calls.some((s) => /grok_tasks/.test(s)));
});

test('agency app: install refuses a single sub-account and refreshes an expiring token', async () => {
  const agency = require('../code/shared/agency');
  const store = {};
  const db = { async query(sql, p) {
    if (/insert into barrier.settings/.test(sql)) { store.v = p[1]; return { rows: [] }; }
    if (/from barrier.settings/.test(sql)) return { rows: store.v ? [{ value_enc: store.v }] : [] };
    return { rows: [] };
  } };
  const env = { GHL_CLIENT_ID: 'id', GHL_CLIENT_SECRET: 'sec' };
  let n = 0;
  const fetchImpl = async (url, o) => { n++; const b = new URLSearchParams(o.body);
    return { ok: true, status: 200, json: async () => ({ access_token: `a${n}`, refresh_token: `r${n}`, expires_in: b.get('grant_type') === 'refresh_token' ? 86400 : 1, userType: b.get('code') === 'loc' ? 'Location' : 'Company', companyId: 'co1' }) }; };
  await assert.rejects(agency.finishInstall(db, 'loc', { env, fetchImpl }), /Agency/);
  await agency.finishInstall(db, 'ok', { env, fetchImpl });
  const t = await agency.agencyToken(db, { env, fetchImpl });
  assert.equal(t.access_token, 'a3');
  assert.equal(t.companyId, 'co1');
  assert.match(agency.startUrl(env), /chooselocation\?.*client_id=id/);
});

test('Grok website task fits the platform', () => {
  const { websiteTask } = require('../code/shared/grokTasks');
  assert.equal(websiteTask({ company: 'X', website_platform: 'WordPress' }).kind, 'website_wordpress');
  assert.equal(websiteTask({ company: 'X', website_platform: 'Wix' }).kind, 'website_accept');
  assert.equal(websiteTask({ company: 'X', website_platform: "Don't know", raw_fields: { 'Barrier - Web Person': 'Joe, joe@x.com' } }).kind, 'website_web_person');
});

test('agency: redirect avoids the word GHL; agency key is used for making sub-accounts', async () => {
  const agency = require('../code/shared/agency');
  const url = new URL(agency.startUrl({ GHL_CLIENT_ID: 'id' }));
  assert.doesNotMatch(url.searchParams.get('redirect_uri'), /ghl|highlevel/i);
  assert.equal(new URL(agency.startUrl({ GHL_CLIENT_ID: 'id', GHL_APP_SCOPES: 'a b' })).searchParams.get('scope'), 'a b');
  assert.equal(new URL(agency.startUrl({ GHL_CLIENT_ID: 'id', GHL_APP_VERSION_ID: 'ver123456' })).searchParams.get('version_id'), 'ver123456');
  assert.equal(new URL(agency.startUrl({ GHL_CLIENT_ID: 'id' }, 'fromlink99')).searchParams.get('version_id'), 'fromlink99');
  assert.equal(new URL(agency.startUrl({ GHL_CLIENT_ID: 'id' })).searchParams.get('version_id'), null);
  const seen = [];
  const fetchImpl = async (u, o) => { seen.push([u, o.headers.Authorization]);
    return { ok: true, status: 200, text: async () => JSON.stringify(/snapshots/.test(u) ? { snapshots: [{ id: 'snap1', name: 'BARRIER Template' }] } : { id: 'loc9' }) }; };
  const db = { async query() { return { rows: [] }; } };
  const id = await agency.createLocation(db, { company: 'X' }, { fetchImpl, env: { GHL_AGENCY_TOKEN: 'pit', GHL_COMPANY_ID: 'co' } });
  assert.equal(id, 'loc9');
  assert.ok(seen.every(([, a]) => a === 'Bearer pit'));
  assert.match(seen[0][0], /companyId=co/);
});

test('main GHL client gets its token on first use (agency app first)', async () => {
  const { Ghl } = require('../code/shared/ghl');
  const seen = [];
  const g = new Ghl({ resolveToken: async () => 'apptok', fetchImpl: async (u, o) => { seen.push(o.headers.Authorization); return { ok: true, status: 200, text: async () => '{}' }; } });
  await g.addTags('c1', ['x']);
  assert.deepEqual(seen, ['Bearer apptok']);
});

test('registered city is filled from the address city only when blank', async () => {
  const { fillRegisteredCity } = require('../code/routes');
  const set = [];
  const ghl = { async setFieldsByName(id, f) { set.push([id, f]); } };
  const db = (row) => ({ async query() { return { rows: row ? [row] : [] }; } });
  assert.equal(await fillRegisteredCity(db({ ghl_contact_id: 'c1', registered_city: 'Grand Rapids' }), 1, { ghl }), 'Grand Rapids');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(set, [['c1', { 'Barrier - Registered City': 'Grand Rapids' }]]);
  assert.equal(await fillRegisteredCity(db(null), 1, { ghl }), null);
});

test('link codes are letters and digits only, so linkifiers never cut them off', () => {
  const { linkToken } = require('../code/shared/linkToken');
  for (let i = 0; i < 200; i++) assert.match(linkToken(), /^[A-Za-z0-9]{18}$/);
});

test('an answer cut off by the token limit is retried once with more room', async () => {
  process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test';
  const { ask } = require('../code/shared/claude');
  const limits = [];
  const fetchImpl = async (u, o) => { const b = JSON.parse(o.body); limits.push(b.max_tokens);
    return { ok: true, json: async () => (limits.length === 1 ? { content: [{ type: 'thinking', thinking: '...' }], stop_reason: 'max_tokens' } : { content: [{ type: 'text', text: 'ok' }], usage: {} }) }; };
  const r = await ask({ prompt: 'x', maxTokens: 500, fetchImpl });
  assert.equal(r.text, 'ok');
  assert.deepEqual(limits, [500, 2000]);
});

test('writer: made-up claims trigger one rewrite, then any left are cut; similar services make one page', async () => {
  const { writeGbpPost, unsupportedClaims, pickPages } = require('../code/shared/writer');
  const c = { company: 'Pest Pros', city: 'Grand Rapids', services_offered: ['General Pest Control'], approved_safety_wording: 'family and pet safe. Veteran owned.' };
  assert.deepEqual(unsupportedClaims('Serving Grand Rapids since 2003. Over 500 families helped. Veteran owned.', { a: 'Veteran owned' }), ['since 2003', '500 families']);
  const answers = ['We have served Grand Rapids since 2003. Call us.', 'Proud since 2003. Mice hate us. Call us.'];
  const prompts = [];
  const r = await writeGbpPost(c, { topic: 't', season: 'winter', avoid: ['Winter is here, and so are the mice.'] }, { ask: async ({ prompt }) => { prompts.push(prompt); return { text: answers[prompts.length - 1], usd: 0 }; } });
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /Do not reuse any of their jokes/);
  assert.match(prompts[1], /since 2003/);
  assert.equal(r.text, 'Mice hate us. Call us.');
  const pages = pickPages({ company: 'X', city: 'Grand Rapids', growth_services: ['General Pest Control (recurring plan)'], services_offered: ['General Pest Control', 'Rodent Control'] });
  assert.deepEqual(pages.map((p) => p.service), ['General Pest Control', 'Rodent Control']);
});

test('a cut-off answer is never used even if some text came back', async () => {
  const { ask } = require('../code/shared/claude');
  let n = 0;
  const fetchImpl = async () => { n++; return { ok: true, json: async () => (n === 1 ? { content: [{ type: 'text', text: 'Our service' }], stop_reason: 'max_tokens' } : { content: [{ type: 'text', text: 'Full post.' }], stop_reason: 'end_turn', usage: {} }) }; };
  assert.equal((await ask({ prompt: 'x', fetchImpl })).text, 'Full post.');
});

test('AI answers that failed are asked again before the month is counted', async () => {
  const { askAll } = require('../code/shared/aiCheck');
  let calls = 0;
  const dfs = { async post(path) { calls++; if (/gemini/.test(path) && calls <= 8) throw new Error('bad request'); return { items: [{ items: [{ type: 'message', sections: [{ text: 'Try Bug Busters.' }] }] }] }; } };
  const out = await askAll({ dfs, questions: ['q1', 'q2'], brand: { domain: 'bugbusters.com', nameMatchers: ['Bug Busters'] }, retryWaitMs: 0, concurrency: 1 });
  assert.equal(out.length, 8);
  assert.equal(out.filter((x) => x.error).length, 0);
});

test('scan deadline counts Detroit days, and prints as plain text', () => {
  const { deadlineFrom, deadlineText } = require('../code/handlers/territoryScan');
  // 9:30 pm Detroit on Dec 2 is already Dec 3 in UTC; the deadline must still be Dec 2 + 14.
  assert.equal(deadlineFrom(new Date('2026-12-03T02:30:00Z'), 14), '2026-12-16');
  assert.equal(deadlineFrom(new Date('2026-12-02T15:00:00Z'), 14), '2026-12-16');
  assert.equal(deadlineText('2026-12-16'), 'December 16');
});

test('scan without a company or city is tagged for the form link instead of failing', async () => {
  const { territoryScan } = require('../code/handlers/territoryScan');
  const tags = []; const notes = [];
  const db = { async query() { return { rows: [{ id: 3, ghl_contact_id: 'c3', company: null, city: null, owner_name: 'Sam' }] }; } };
  const out = await territoryScan({ db, job: { client_id: 3 }, deps: { ghl: { async addTags(id, t) { tags.push(...t); } }, notify: async (ch, t) => notes.push([ch, t]) } });
  assert.deepEqual(out, { skipped: 'needs company and city' });
  assert.deepEqual(tags, ['barrier-scan-needs-info']);
  assert.equal(notes[0][0], 'prospects');
});

test('going live gives Grok the month-1 setup tasks, including the audit fixes', () => {
  const { month1Tasks } = require('../code/shared/grokTasks');
  const t = month1Tasks({ company: 'Bug Busters', registered_city: 'Mesa', phone: '480', website: 'bb.com' }, ['Add your phone number as text.']);
  assert.deepEqual(t.map((x) => x.kind), ['m1_listings', 'm1_bing', 'm1_apple', 'm1_chatgpt', 'm1_techs', 'm1_site_fixes']);
  assert.match(t[5].instructions, /Add your phone number as text/);
  assert.match(t[4].instructions, /tag barrier-tech/);
  assert.equal(month1Tasks({ company: 'X' }).length, 5);
});

test('sub-account creation queues the template values job', async () => {
  const calls = [];
  const db = { async query(sql, p) { calls.push([sql, p]); if (/from barrier.clients/.test(sql)) return { rows: [{ id: 1, company: 'X' }] };
    if (/insert into barrier.grok_tasks|insert into barrier.jobs/.test(sql)) return { rows: [{ id: 5 }] }; return { rows: [] }; } };
  await createSubaccount({ db, job: { client_id: 1 }, deps: { createLocation: async () => 'locNEW123456', locationToken: async () => 'tok', notify: async () => {} } });
  assert.ok(calls.some(([s, p]) => /insert into barrier.jobs/.test(s) && p[0] === 'template_values'));
});

// A fake sub-account: the template's 4 values, one already set by hand.
function fakeSub(values) {
  const puts = [];
  const sub = new (require('../code/shared/subGhl').SubGhl)({ locationId: 'loc1', token: 't', fetchImpl: async (url, o) => {
    if (o.method === 'GET') return { ok: true, status: 200, text: async () => JSON.stringify({ customValues: values }) };
    puts.push([url, JSON.parse(o.body)]);
    return { ok: true, status: 200, text: async () => '{}' };
  } });
  return { sub, puts };
}
const TEMPLATE_VALUES = () => [
  { id: 'v1', name: 'Company Name', fieldKey: '{{ custom_values.company_name }}', value: '' },
  { id: 'v2', name: 'Owner Mobile', fieldKey: '{{ custom_values.owner_mobile }}', value: '' },
  { id: 'v3', name: 'Bot URL', fieldKey: '{{ custom_values.bot_url }}', value: '' },
  { id: 'v4', name: 'Google Review Link', fieldKey: '{{ custom_values.google_review_link }}', value: 'https://g.page/r/handset' },
  { id: 'v5', name: 'Past Customer Offer', fieldKey: '{{ custom_values.past_customer_offer }}', value: '' },
];

test('template values: fills blanks only, builds the bot URL and review link, never overwrites', async () => {
  const { sub, puts } = fakeSub(TEMPLATE_VALUES());
  const tasks = [];
  const db = { async query(sql, p) {
    if (/from barrier.clients/.test(sql)) return { rows: [{ id: 1, company: 'Bug Busters', phone: '+16165551234', past_customer_offer: 'none' }] };
    if (/from barrier.snapshots/.test(sql)) return { rows: [{ data: { business: { placeId: 'ChIJabc' } } }] };
    if (/grok_tasks/.test(sql)) tasks.push(p);
    return { rows: [] };
  } };
  const env = { BARRIER_WEBHOOK_SECRET: 's'.repeat(30), BARRIER_PUBLIC_URL: 'https://bot.example.com/' };
  const out = await templateValues({ db, job: { client_id: 1 }, deps: { sub, env } });
  assert.deepEqual(out, { set: ['Company Name', 'Owner Mobile', 'Bot URL', 'Past Customer Offer'], missing: [] });
  assert.deepEqual(puts.map(([u, b]) => [u.split('/').pop(), b.value]),
    [['v1', 'Bug Busters'], ['v2', '+16165551234'], ['v3', `https://bot.example.com/hook/${'s'.repeat(30)}`], ['v5', 'none']]);
  assert.equal(tasks.length, 0);
  assert.equal(reviewLink('ChIJabc'), 'https://search.google.com/local/writereview?placeid=ChIJabc');
});

test('template values: what the bot does not know goes to one Grok task; no secret means wait', async () => {
  const vals = TEMPLATE_VALUES(); vals[3].value = '';
  const { sub } = fakeSub(vals);
  const tasks = [];
  const db = { async query(sql, p) {
    if (/from barrier.clients/.test(sql)) return { rows: [{ id: 1, company: 'Bug Busters', phone: null }] };
    if (/grok_tasks/.test(sql)) { tasks.push(p); return { rows: [{ id: 9 }] }; }
    return { rows: [] };
  } };
  const out = await templateValues({ db, job: { client_id: 1 }, deps: { sub, env: { BARRIER_WEBHOOK_SECRET: 's'.repeat(30) } } });
  assert.deepEqual(out.missing, ['Owner Mobile', 'Google Review Link', 'Past Customer Offer']);
  assert.equal(tasks.length, 1);
  assert.match(tasks[0][3], /Owner Mobile[\s\S]*Past Customer Offer[\s\S]*Google Review Link/);
  await assert.rejects(templateValues({ db, job: { client_id: 1 }, deps: { sub, env: {} } }), NeedsSetup);
});

test('booked: a recent lead on a scheduled job gets barrier-booked; a booking error never blocks review asks', async () => {
  const client = { id: 5, company: 'X', ghl_location_id: 'loc1' };
  const conn = { software: 'GorillaDesk', secret_enc: encrypt(JSON.stringify({ key: 'k' })) };
  const db = { async query(sql) {
    if (/from barrier.clients/.test(sql)) return { rows: [client] };
    if (/from barrier.client_connections/.test(sql)) return { rows: [conn] };
    return { rows: [] };
  } };
  const jobs = [
    { id: 1, date: '2026-12-12', status: { label: 'Scheduled' }, customer: { phone: '616-555-0101' } },
    { id: 2, date: '2026-12-12', status: { label: 'Cancelled' }, customer: { phone: '616-555-0102' } },
    { id: 3, date: '2026-12-13', status: { label: 'Scheduled' }, customer: { email: 'Pat@Example.com' } },
  ];
  const fetchImpl = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ data: jobs, has_more: false }) });
  const tagged = [];
  const sub = { async upsertContact() { return 'x'; }, async addTags(id) { tagged.push(id); },
    async openLeads() { return [{ id: 'A', phone: '6165550101' }, { id: 'B', phone: '6165550102' }, { id: 'C', email: 'pat@example.com' }]; } };
  const out = await softwareSync({ db, job: { client_id: 5 }, deps: { fetchImpl, sub, now: new Date('2026-12-10T12:00:00Z') } });
  assert.equal(out.booked, 2);
  assert.deepEqual(tagged, ['A', 'C']); // B's job was cancelled
  const broken = { ...sub, async openLeads() { throw new Error('search refused'); } };
  const out2 = await softwareSync({ db, job: { client_id: 5 }, deps: { fetchImpl, sub: broken } });
  assert.equal(out2.booked, 0);
  assert.match(out2.bookedError, /search refused/);
});

test('open leads: one search per lead tag, recent only, already-booked and duplicates dropped', async () => {
  const { SubGhl, LEAD_TAGS } = require('../code/shared/subGhl');
  const bodies = [];
  const fetchImpl = async (url, o) => { const b = JSON.parse(o.body); bodies.push(b);
    const contacts = b.filters[0].value[0] === 'barrier-lead-form'
      ? [{ id: 'a', phone: '1', tags: ['barrier-lead-form'] }, { id: 'b', tags: ['Barrier-Booked'] }]
      : [{ id: 'a', phone: '1', tags: [] }];
    return { ok: true, status: 200, text: async () => JSON.stringify({ contacts }) }; };
  const leads = await new SubGhl({ locationId: 'loc1', token: 't', fetchImpl }).openLeads(14, new Date('2026-12-15T00:00:00Z'));
  assert.deepEqual(leads.map((l) => l.id), ['a']);
  assert.equal(bodies.length, LEAD_TAGS.length);
  assert.equal(bodies[0].filters[1].value.gt, '2026-12-01T00:00:00.000Z');
});

test('past customers (FieldRoutes): last finished job over 12 months ago, residential only', async () => {
  const { fieldRoutes } = require('../code/shared/software');
  const res = {
    'appointment/search': { appointmentIDs: [1, 2, 3, 4] },
    'appointment/get': { appointments: [
      { appointmentID: 1, status: 1, customerID: 11, dateCompleted: '2025-03-01' },
      { appointmentID: 2, status: 1, customerID: 11, dateCompleted: '2026-06-01' }, // 11 came back recently
      { appointmentID: 3, status: 1, customerID: 12, dateCompleted: '2025-01-15' },
      { appointmentID: 4, status: 1, customerID: 13, dateCompleted: '2024-08-01' } ] },
    'customer/get': { customers: [{ customerID: 12, fname: 'Pat', phone1: '6165550112' }, { customerID: 13, fname: 'Biz', commercialAccount: '1' }] },
  };
  const asked = [];
  const fetchImpl = async (url, o) => { const path = url.split('/api/')[1]; asked.push([path, new URLSearchParams(o.body)]);
    return { ok: true, status: 200, text: async () => JSON.stringify(res[path]) }; };
  const out = await fieldRoutes({ subdomain: 'acme', key: 'k', token: 't' }, fetchImpl).pastCustomers(new Date('2025-12-10'), new Date('2026-12-10'));
  assert.deepEqual(out.map((p) => [p.customerId, p.firstName, p.lastJobAt]), [['fr:12', 'Pat', '2025-01-15']]);
  assert.deepEqual(JSON.parse(asked.find(([p]) => p === 'customer/get')[1].get('customerIDs')), ['12', '13']);
});

test('past customers (GorillaDesk): pages through jobs, keeps the latest finished one per customer', async () => {
  const { gorillaDesk } = require('../code/shared/software');
  const pages = [
    { data: [{ id: 1, date: '2025-02-01', check_out_time: '2025-02-01', customer: { id: 5, first_name: 'Ann', phone: '6165550105' } },
      { id: 2, date: '2026-11-01', check_out_time: '2026-11-01', customer: { id: 6, first_name: 'Bo' } }], has_more: true },
    { data: [{ id: 3, date: '2025-04-01', status: { label: 'Completed' }, customer: { id: 5, first_name: 'Ann', phone: '6165550105' } },
      { id: 4, date: '2025-01-01', status: { label: 'Scheduled' }, customer: { id: 7, first_name: 'Cy' } }], has_more: false },
  ];
  let i = 0;
  const fetchImpl = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(pages[i++]) });
  const out = await gorillaDesk({ key: 'k' }, fetchImpl).pastCustomers(new Date('2025-12-10'), new Date('2026-12-10'));
  assert.deepEqual(out.map((p) => [p.customerId, p.lastJobAt]), [['gd:5', '2025-04-01']]); // Cy never had a finished job
});

// In-memory stand-in for the reactivation tables.
function reactDb(client, { a2p = 'done' } = {}) {
  const rows = []; const jobs = []; const tasks = [];
  const conn = { software: 'FieldRoutes', secret_enc: encrypt(JSON.stringify({ key: 'k', token: 't', subdomain: 'acme' })) };
  return { rows, jobs, tasks, client, async query(sql, p = []) {
    if (/from barrier.clients/.test(sql)) return { rows: [client] };
    if (/from barrier.client_connections/.test(sql)) return { rows: [conn] };
    if (/select status, note from barrier.grok_tasks/.test(sql)) return { rows: a2p ? [{ status: a2p, note: null }] : [] };
    if (/insert into barrier.grok_tasks/.test(sql)) { tasks.push(p); return { rows: [{ id: tasks.length }] }; }
    if (/insert into barrier.reactivation/.test(sql)) { if (!rows.some((r) => r.customer_id === p[1])) rows.push({ id: rows.length + 1, customer_id: p[1], first_name: p[2], phone: p[4], email: p[5], status: 'pending' }); return { rows: [] }; }
    if (/update barrier.clients set reactivation/.test(sql)) { client.reactivation = JSON.parse(p[1]); return { rows: [] }; }
    if (/count\(\*\).*status = 'added'/.test(sql)) return { rows: [{ n: rows.filter((r) => r.status === 'added').length }] };
    if (/count\(\*\).*status = 'pending'/.test(sql)) return { rows: [{ n: rows.filter((r) => r.status === 'pending').length }] };
    if (/select \* from barrier.reactivation/.test(sql)) return { rows: rows.filter((r) => r.status === 'pending').slice(0, p[1]) };
    if (/update barrier.reactivation set status = 'added'/.test(sql)) { rows.find((r) => r.id === p[0]).status = 'added'; return { rows: [] }; }
    if (/insert into barrier.jobs/.test(sql)) { jobs.push(p); return { rows: [{ id: jobs.length }] }; }
    return { rows: [] };
  } };
}
const frPast = (n) => {
  const res = {
    'appointment/search': { appointmentIDs: Array.from({ length: n + 1 }, (_, i) => i + 1) },
    'appointment/get': { appointments: [...Array.from({ length: n }, (_, i) => ({ status: 1, customerID: i + 1, dateCompleted: '2025-01-01' })), { status: 1, customerID: 999, dateCompleted: '2025-01-01' }] },
    'customer/get': { customers: [...Array.from({ length: n }, (_, i) => ({ customerID: i + 1, fname: `C${i + 1}`, phone1: `616555${String(1000 + i).padStart(4, '0')}` })), { customerID: 999, fname: 'NoContact' }] },
  };
  return async (url) => ({ ok: true, status: 200, text: async () => JSON.stringify(res[url.split('/api/')[1]]) });
};

test('reactivation list waits for the offer and the texting check, then saves the list and starts small', async () => {
  const noOffer = reactDb({ id: 5, company: 'Bug Busters', ghl_location_id: 'loc1' });
  await assert.rejects(reactivationList({ db: noOffer, job: { client_id: 5 }, deps: { fetchImpl: frPast(2) } }), NeedsSetup);
  assert.equal(noOffer.tasks[0][1], 'past_offer');
  const noA2p = reactDb({ id: 5, company: 'Bug Busters', ghl_location_id: 'loc1', past_customer_offer: 'none' }, { a2p: null });
  await assert.rejects(reactivationList({ db: noA2p, job: { client_id: 5 }, deps: { fetchImpl: frPast(2) } }), /registration/);
  assert.equal(noA2p.tasks[0][1], 'a2p_check');
  assert.equal(noA2p.rows.length, 0); // nothing saved before the checks pass
  const db = reactDb({ id: 5, company: 'Bug Busters', ghl_location_id: 'loc1', past_customer_offer: '$50 off' });
  const notes = [];
  const out = await reactivationList({ db, job: { client_id: 5 }, deps: { fetchImpl: frPast(60), now: new Date('2026-12-10'), notify: async (ch, m) => notes.push(m) } });
  assert.deepEqual(out, { found: 60, saved: 60 }); // NoContact dropped
  assert.deepEqual(db.client.reactivation, { status: 'running', size: 25, day: 0 });
  assert.equal(db.jobs[0][0], 'reactivation_batch');
  assert.match(notes[0], /60 past customers .* Starting at 25 a day/);
  const tasks = [];
  const none = { async query(sql, p) { if (/insert into barrier.grok_tasks/.test(sql)) tasks.push(p); return { rows: /from barrier.clients/.test(sql) ? [{ id: 5, company: 'Z', job_software: 'PestPac' }] : [] }; } };
  assert.deepEqual(await reactivationList({ db: none, job: { client_id: 5 } }), { waiting: 'customer export (Grok has the task)' });
  assert.equal(tasks[0][1], 'customer_export');
  assert.match(tasks[0][3], /Z uses PestPac[\s\S]*LAST SERVICE DATE/);
});

test('next batch: grows 25 -> 50 -> 100 while clean, holds when borderline, pauses on too many opt-outs', () => {
  const { nextBatch } = require('../code/handlers/clientJobs');
  assert.deepEqual(nextBatch({ size: 25, sent: 25, optedOut: 0, bad: 1 }), { size: 50, pause: null });
  assert.deepEqual(nextBatch({ size: 50, sent: 75, optedOut: 1, bad: 2 }), { size: 100, pause: null });
  assert.deepEqual(nextBatch({ size: 100, sent: 175, optedOut: 1, bad: 1 }), { size: 100, pause: null });
  assert.equal(nextBatch({ size: 50, sent: 75, optedOut: 2, bad: 0 }).held, true); // 2.7% opted out: hold at 50
  assert.equal(nextBatch({ size: 50, sent: 75, optedOut: 4, bad: 0 }).pause, '5.3% opted out');
  assert.equal(nextBatch({ size: 50, sent: 75, optedOut: 0, bad: 16 }).pause, '21.3% of numbers were bad');
  assert.deepEqual(nextBatch({ size: 25, sent: 10, optedOut: 5, bad: 0 }), { size: 25, pause: null }); // too few to judge
});

test('reactivation batches: tag each customer once, grow, pause and stop when done', async () => {
  const { reactivationBatch } = require('../code/handlers/clientJobs');
  const db = reactDb({ id: 5, company: 'Bug Busters', ghl_location_id: 'loc1', past_customer_offer: 'none' });
  await reactivationList({ db, job: { client_id: 5 }, deps: { fetchImpl: frPast(80), notify: async () => {} } });
  const tagged = []; let counts = { 'barrier-sms-opted-out': 0, 'barrier-invalid-number': 0 }; const notes = [];
  const sub = { async upsertContact(c) { tagged.push(c.phone); assert.deepEqual(c.tags, ['barrier-reactivation']); return 'x'; },
    async countTagged(t) { return counts[t[1]]; } };
  const deps = { sub, sleep: async () => {}, notify: async (ch, m) => notes.push(m), now: new Date('2026-12-17') };
  assert.deepEqual(await reactivationBatch({ db, job: { client_id: 5 }, deps }), { added: 25, left: 55, size: 25 });
  assert.deepEqual(await reactivationBatch({ db, job: { client_id: 5 }, deps }), { added: 50, left: 5, size: 50 });
  counts = { 'barrier-sms-opted-out': 4, 'barrier-invalid-number': 0 }; // 4 of 75 = 5.3%
  assert.equal((await reactivationBatch({ db, job: { client_id: 5 }, deps })).paused, '5.3% opted out');
  assert.equal(db.client.reactivation.status, 'paused');
  assert.match(notes.at(-1), /PAUSED after 75 sent/);
  assert.match((await reactivationBatch({ db, job: { client_id: 5 }, deps })).skipped, /paused/);
  assert.equal(new Set(tagged).size, 75);
  db.client.reactivation = { status: 'running', size: 50, day: 2 }; counts = { 'barrier-sms-opted-out': 1, 'barrier-invalid-number': 0 };
  assert.deepEqual(await reactivationBatch({ db, job: { client_id: 5 }, deps }), { added: 5, left: 0, done: true });
  assert.equal(db.client.reactivation.status, 'done');
});

test('past-customer offer from the onboarding form: text kept, "no offer" answers become none', () => {
  const { offerValue, parseGhlWebhook } = require('../code/shared/ghlPayload');
  assert.equal(offerValue('None'), 'none');
  assert.equal(offerValue('No offer, just a check-up reminder'), 'none');
  assert.equal(offerValue('$50 off your next treatment.'), '$50 off your next treatment');
  assert.equal(parseGhlWebhook({ contact_id: 'c', 'Barrier - Past Customer Offer': 'n/a' }).fields.past_customer_offer, 'none');
});

test('upsertContact never sends tags with the upsert (it could wipe existing ones); adds them after', async () => {
  const { SubGhl } = require('../code/shared/subGhl');
  const calls = [];
  const fetchImpl = async (url, o) => { calls.push([url.split('.com')[1], JSON.parse(o.body)]);
    return { ok: true, status: 200, text: async () => JSON.stringify({ contact: { id: 'ct1' } }) }; };
  await new SubGhl({ locationId: 'loc1', token: 't', fetchImpl }).upsertContact({ firstName: 'A', phone: '1', tags: ['review-eligible'] });
  assert.equal(calls[0][0], '/contacts/upsert');
  assert.equal(calls[0][1].tags, undefined);
  assert.deepEqual(calls[1], ['/contacts/ct1/tags', { tags: ['review-eligible'] }]);
});

test('month 1 start queues the reactivation list for a week later', async () => {
  const { startMonth1 } = require('../code/handlers/clientJobs');
  const jobs = [];
  const db = { async query(sql, p) {
    if (/from barrier.clients/.test(sql)) return { rows: [{ id: 3, company: 'X', dash_token: 'tok1234567890' }] };
    if (/insert into barrier.jobs/.test(sql)) { jobs.push(p); return { rows: [{ id: jobs.length }] }; }
    return { rows: [] };
  } };
  await startMonth1({ db, job: { client_id: 3 }, deps: { notify: async () => {}, now: new Date('2026-12-10T00:00:00Z') } });
  const r = jobs.find((p) => p[0] === 'reactivation_list');
  assert.equal(r[2], '3:reactivation');
  assert.equal(r[3], '2026-12-17T00:00:00.000Z');
});

test('tech text: parses R + numbers + names, ignores anything else', () => {
  const { parseTechText } = require('../code/handlers/clientJobs');
  assert.deepEqual(parseTechText('R 616-555-0101 Jane').customers, [{ phone: '6165550101', firstName: 'Jane', lastName: '' }]);
  assert.deepEqual(parseTechText('review (616) 555-0102 Bob Smith, 616.555.0103').customers.map((c) => [c.phone, c.firstName, c.lastName]),
    [['6165550102', 'Bob', 'Smith'], ['6165550103', '', '']]);
  assert.equal(parseTechText('r +1 616 555 0104').customers[0].phone, '6165550104');
  assert.equal(parseTechText('Running late, 616-555-0101').ok, false); // must start with R
  assert.equal(parseTechText('R tomorrow').reason, 'no phone number');
});

test('tech text: asks new customers once, credits the tech, skips blocked and recent, replies to the tech', async () => {
  const { techReview } = require('../code/handlers/clientJobs');
  const payload = { location: { id: 'loc1' }, contact_id: 'tech1', full_name: 'Sam Tech', phone: '+16165559999', tags: 'barrier-tech',
    customData: { message: 'R 616-555-0101 Jane, 616-555-0102, 616-555-0103 Al, 616-555-9999' } };
  const inserted = [];
  const db = { async query(sql, p) {
    if (/from barrier.events/.test(sql)) return { rows: [{ payload, ghl_location_id: 'loc1' }] };
    if (/from barrier.clients where ghl_location_id/.test(sql)) return { rows: [{ id: 5, company: 'Bug Busters', ghl_location_id: 'loc1' }] };
    if (/from barrier.review_events/.test(sql)) return { rows: [{ kind: 'do_not_ask', phone: '6165550102' }, { kind: 'asked', phone: '6165550103' }] };
    if (/insert into barrier.review_events/.test(sql)) { inserted.push(p); return { rows: [] }; }
    return { rows: [] };
  } };
  const ups = []; const sms = [];
  const sub = { async upsertContact(c) { ups.push(c); return 'ct1'; }, async sendSms(id, m) { sms.push([id, m]); } };
  const out = await techReview({ db, job: { event_id: 1 }, deps: { sub, now: new Date('2026-12-10T15:00:00Z') } });
  assert.deepEqual(out, { client: 5, asked: 1, skipped: 3, tech: 'Sam Tech' });
  assert.deepEqual(ups, [{ firstName: 'Jane', lastName: '', phone: '6165550101', tags: ['review-eligible'] }]);
  assert.equal(inserted[0][3], 'Sam Tech');
  assert.equal(JSON.parse(inserted[0][4]).jobId, 'tech:6165550101:2026-12-10');
  assert.equal(sms[0][0], 'tech1');
  assert.match(sms[0][1], /616-555-0101 \(Jane\): review request going out\. 616-555-0102: skipped \(already reviewed or asked us not to ask\)\. 616-555-0103: skipped \(already asked this month\)\. 616-555-9999: skipped \(that's your own number\)/);
});

test('tech text: a non-tech sender is ignored; no number gets a how-to reply', async () => {
  const { techReview } = require('../code/handlers/clientJobs');
  const mk = (payload) => ({ async query(sql) {
    if (/from barrier.events/.test(sql)) return { rows: [{ payload, ghl_location_id: 'loc1' }] };
    if (/from barrier.clients where ghl_location_id/.test(sql)) return { rows: [{ id: 5, company: 'X', ghl_location_id: 'loc1' }] };
    return { rows: [] };
  } });
  const sms = [];
  const sub = { async upsertContact() { throw new Error('should not ask'); }, async sendSms(id, m) { sms.push(m); } };
  const customer = await techReview({ db: mk({ location: { id: 'loc1' }, contact_id: 'c', tags: 'review-eligible', customData: { message: 'R 616-555-0101' } }), job: { event_id: 1 }, deps: { sub } });
  assert.equal(customer.reason, 'sender is not a tech');
  assert.equal(sms.length, 0);
  const noNum = await techReview({ db: mk({ location: { id: 'loc1' }, contact_id: 't', tags: 'barrier-tech', customData: { message: 'R done at the Smiths' } }), job: { event_id: 1 }, deps: { sub } });
  assert.equal(noNum.asked, 0);
  assert.match(sms[0], /R 616-555-0101 Jane/);
  // An ordinary tech text that only contains "R " somewhere gets no reply.
  const chat = await techReview({ db: mk({ location: { id: 'loc1' }, contact_id: 't', tags: 'barrier-tech', customData: { message: 'Running late, be there at 3' } }), job: { event_id: 1 }, deps: { sub } });
  assert.equal(chat.reason, 'no R at the start');
  assert.equal(sms.length, 1);
});

test('customer CSV: matches columns by name, keeps only residential customers last served over a year ago', () => {
  const { pastFromCsv, parseDate } = require('../code/shared/customerCsv');
  const csv = '﻿Customer Name,Mobile Phone,Email,Last Service Date,Account Type\r\n'
    + '"Smith, Jane",(616) 555-0101,jane@x.com,3/1/2025,Residential\r\n'
    + 'Bob Lee,616-555-0102,,11/20/2026,Residential\r\n'
    + 'Acme Corp,616-555-0103,,1/5/2024,Commercial\r\n'
    + 'Al Ray,,al@x.com,2024-06-30,\r\n'
    + 'No Date,616-555-0105,,,\r\n'
    + '"Pat ""PJ"" Kay",+1 616 555 0101,,Jan 5 2024,\r\n'
    + 'Gone Person,,,1/1/2023,\r\n';
  const out = pastFromCsv(csv, new Date('2025-12-10'));
  assert.deepEqual(out.customers.map((c) => [c.customerId, c.firstName, c.lastName, c.lastJobAt]),
    [['csv:6165550101', 'Jane', 'Smith', '2025-03-01'], ['csv:al@x.com', 'Al', 'Ray', '2024-06-30']]);
  assert.deepEqual(out.counts, { rows: 7, recent: 1, noDate: 1, commercial: 1, noContact: 1, duplicate: 1 });
  assert.equal(pastFromCsv('Name,Phone\nA,616-555-0101', new Date()).reason, 'no last service date column (e.g. "Last Service Date")');
  assert.equal(parseDate('03/01/25').toISOString().slice(0, 10), '2025-03-01');
});

test('customer export job: reads the uploaded CSV, flags Excel files, waits on the gates', async () => {
  const { customerExport } = require('../code/handlers/clientJobs');
  const mk = (payload, client) => {
    const db = { tasks: [], rows: [], async query(sql, p) {
      if (/from barrier.events/.test(sql)) return { rows: [{ id: 1, ghl_contact_id: 'c1', payload }] };
      if (/from barrier.clients where ghl_contact_id/.test(sql)) return { rows: [client] };
      if (/select status, note from barrier.grok_tasks/.test(sql)) return { rows: [{ status: 'done' }] };
      if (/insert into barrier.grok_tasks/.test(sql)) { db.tasks.push(p); return { rows: [{ id: 1 }] }; }
      if (/insert into barrier.reactivation/.test(sql)) { db.rows.push(p); return { rows: [] }; }
      return { rows: [] };
    } };
    return db;
  };
  const csv = 'First Name,Last Name,Phone,Last Visit\nJane,Smith,6165550101,2025-01-02\nBo,Diaz,6165550102,2026-11-01\n';
  const fetchImpl = async (u) => ({ ok: true, status: 200, text: async () => csv });
  const notes = [];
  const db = mk({ customData: { file: ['https://storage.example.com/uploads/customers.csv'] } }, { id: 5, company: 'Bug Busters', past_customer_offer: 'none' });
  const out = await customerExport({ db, job: { event_id: 1 }, deps: { fetchImpl, now: new Date('2026-12-10'), notify: async (c, m) => notes.push(m) } });
  assert.deepEqual(out, { found: 1, saved: 1 });
  assert.equal(db.rows[0][1], 'csv:6165550101');
  assert.match(notes[0], /from their customer export.*From 2 rows: 1 served in the last year/);
  const xl = mk({ customData: { file: 'https://storage.example.com/uploads/customers.xlsx' } }, { id: 5, company: 'Bug Busters', past_customer_offer: 'none' });
  const r = await customerExport({ db: xl, job: { event_id: 1 }, deps: { fetchImpl, notify: async () => {} } });
  assert.match(r.reason, /Excel/);
  assert.equal(xl.tasks[0][1], 'customer_export_fix');
  const noOffer = mk({ customData: { file: 'https://storage.example.com/uploads/customers.csv' } }, { id: 5, company: 'Bug Busters' });
  await assert.rejects(customerExport({ db: noOffer, job: { event_id: 1 }, deps: { fetchImpl, now: new Date('2026-12-10'), notify: async () => {} } }), NeedsSetup);
});

test('offer: read from GHL when Grok filled it later; the sub-account value is rewritten before the first batch', async () => {
  const db = reactDb({ id: 5, company: 'Bug Busters', ghl_location_id: 'loc1', ghl_contact_id: 'k1' });
  const ghl = { async getFieldByName(id, name) { assert.equal(name, 'Barrier - Past Customer Offer'); return 'No offer'; } };
  await reactivationList({ db, job: { client_id: 5 }, deps: { fetchImpl: frPast(30), ghl, notify: async () => {} } });
  assert.equal(db.client.past_customer_offer, 'none');
  const { reactivationBatch } = require('../code/handlers/clientJobs');
  const filled = [];
  const sub = { async fillCustomValues(v, o) { filled.push([v, o]); return { set: [], missing: [] }; }, async upsertContact() { return 'x'; }, async countTagged() { return 0; } };
  await reactivationBatch({ db, job: { client_id: 5 }, deps: { sub, sleep: async () => {} } });
  assert.deepEqual(filled[0], [{ 'Past Customer Offer': 'none' }, { force: ['Past Customer Offer'] }]);
  await reactivationBatch({ db, job: { client_id: 5 }, deps: { sub, sleep: async () => {} } });
  assert.equal(filled.length, 1); // only before the first batch
});

test('fillCustomValues: a forced value is rewritten when it differs; others are never overwritten', async () => {
  const vals = [{ id: 'v1', name: 'Company Name', fieldKey: '{{ custom_values.company_name }}', value: 'Old' },
    { id: 'v5', name: 'Past Customer Offer', fieldKey: '{{ custom_values.past_customer_offer }}', value: 'None' }];
  const { sub, puts } = fakeSub(vals);
  const out = await sub.fillCustomValues({ 'Company Name': 'New', 'Past Customer Offer': 'none' }, { force: ['Past Customer Offer'] });
  assert.deepEqual(out.set, ['Past Customer Offer']);
  assert.deepEqual(puts.map(([u, b]) => [u.split('/').pop(), b.value]), [['v5', 'none']]);
});

test('example dashboard: made-up company, banner, the website example map (2 then 13 top-3 spots), no client data', () => {
  const { renderExampleDash, exampleView } = require('../code/exampleDash');
  const v = exampleView(new Date('2026-12-11T12:00:00Z'));
  assert.equal(v.baseline.data.points.filter((p) => p.rank && p.rank <= 3).length, 2);
  assert.equal(v.latest.data.points.filter((p) => p.rank && p.rank <= 3).length, 13);
  const html = renderExampleDash(new Date('2026-12-11T12:00:00Z'));
  assert.match(html, /Example report\./);
  assert.match(html, /Riverbend Pest Control/);
  assert.match(html, /This is an example with made-up numbers\./);
  assert.doesNotMatch(html, /private to/);
});
