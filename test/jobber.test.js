const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
process.env.BARRIER_SECRETS_KEY = process.env.BARRIER_SECRETS_KEY || crypto.randomBytes(32).toString('base64');
const { jobber, pkce, authorizeUrl } = require('../code/shared/jobber');
const { encrypt, decrypt } = require('../code/shared/secrets');

const ok = (obj) => ({ ok: true, status: 200, text: async () => JSON.stringify(obj) });
const ENV = { JOBBER_CLIENT_ID: 'cid', JOBBER_CLIENT_SECRET: 'csec', BARRIER_WEBHOOK_SECRET: 's'.repeat(30), BARRIER_PUBLIC_URL: 'https://bot.example.com' };

test('jobber: PKCE challenge matches its verifier; the authorize link carries S256 and the state', () => {
  const { verifier, challenge } = pkce();
  const want = crypto.createHash('sha256').update(verifier).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  assert.equal(challenge, want);
  const u = new URL(authorizeUrl({ clientId: 'cid', redirectUri: 'https://bot.example.com/jobber/callback', state: '5.abc', challenge }));
  assert.equal(u.origin + u.pathname, 'https://api.getjobber.com/api/oauth/authorize');
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('state'), '5.abc');
});

test('jobber: an expired token is refreshed (form body, not query), the rotated token is saved, then GraphQL runs', async () => {
  const calls = []; const saved = [];
  const fetchImpl = async (url, o) => {
    calls.push([url, o]);
    if (url.endsWith('/oauth/token')) return ok({ access_token: 'new-at', refresh_token: 'new-rt', expires_in: 3600 });
    return ok({ data: { account: { id: '1', name: 'Bug Busters' } } });
  };
  const api = jobber({ accessToken: 'old', refreshToken: 'old-rt', expiresAt: 0 }, fetchImpl, { env: ENV, onTokens: async (s) => saved.push(s), now: () => 1000 });
  assert.equal(await api.test(), 'Bug Busters');
  assert.equal(calls[0][0], 'https://api.getjobber.com/api/oauth/token');
  const body = new URLSearchParams(calls[0][1].body);
  assert.equal(body.get('grant_type'), 'refresh_token');
  assert.equal(body.get('refresh_token'), 'old-rt');
  assert.equal(saved[0].refreshToken, 'new-rt');
  assert.equal(calls[1][1].headers.Authorization, 'Bearer new-at');
  assert.ok(calls[1][1].headers['X-JOBBER-GRAPHQL-VERSION']);
});

test('jobber: finished visits become review asks, booked visits stay open, past customers are the lapsed residential ones', async () => {
  const visit = (id, client, startAt, completedAt, tech) => ({ id, startAt, completedAt, client, assignedUsers: { nodes: tech ? [{ name: { full: tech } }] : [] } });
  const ann = { id: 'C1', firstName: 'Ann', lastName: 'Lee', isCompany: false, phones: [{ number: '616-555-0101', primary: true }], emails: [] };
  const biz = { id: 'C2', firstName: '', lastName: '', companyName: 'Acme', isCompany: true, phones: [{ number: '616-555-0102' }], emails: [] };
  const bo = { id: 'C3', firstName: 'Bo', lastName: 'Ray', isCompany: false, phones: [], emails: [{ address: 'bo@x.com' }] };
  const nodes = [
    visit('V1', ann, '2026-12-09T14:00:00Z', '2026-12-09T15:00:00Z', 'Sam Tech'),
    visit('V2', ann, '2026-12-14T14:00:00Z', null),
    visit('V3', biz, '2025-01-05T14:00:00Z', '2025-01-05T15:00:00Z'),
    visit('V4', bo, '2025-02-05T14:00:00Z', '2025-02-05T15:00:00Z'),
  ];
  let pages = 0;
  const fetchImpl = async () => { pages++; return ok({ data: { visits: { nodes, pageInfo: { hasNextPage: false } } } }); };
  const api = jobber({ accessToken: 'at', refreshToken: 'rt', expiresAt: Date.now() + 3600000 }, fetchImpl, { env: ENV });
  const done = await api.finishedJobs(new Date('2026-12-08T00:00:00Z'));
  assert.deepEqual(done.map((j) => [j.jobId, j.firstName, j.phone, j.tech]), [['jb:V1', 'Ann', '616-555-0101', 'Sam Tech']]);
  assert.deepEqual((await api.bookedJobs(new Date('2026-12-10'))).map((j) => j.jobId), ['jb:V2']);
  const past = await api.pastCustomers(new Date('2025-12-10'), new Date('2026-12-10'));
  assert.deepEqual(past.map((p) => [p.customerId, p.email]), [['jb:C3', 'bo@x.com']]); // Ann came back, Acme is commercial
});

// A fake database holding one client and their connection row.
function fakeDb() {
  const db = { conn: null, client: { id: 5, company: 'Bug Busters', ghl_contact_id: 'k5' }, async query(sql, p) {
    if (/from barrier.clients where id/.test(sql)) return { rows: [db.client] };
    if (/insert into barrier.client_connections/.test(sql)) { db.conn = { client_id: p[0], software: 'Jobber', secret_enc: p[1], status: 'untested' }; return { rows: [] }; }
    if (/select \* from barrier.client_connections/.test(sql)) return { rows: db.conn ? [db.conn] : [] };
    if (/set secret_enc/.test(sql)) { db.conn.secret_enc = p[1]; return { rows: [] }; }
    if (/set status/.test(sql)) { db.conn.status = p[1]; return { rows: [] }; }
    return { rows: [] };
  } };
  return db;
}

test('jobber connect: only a signed link starts it; the callback saves tokens, tests, tells GHL and queues a sync', async () => {
  const { connect, callback } = require('../code/jobberOauth');
  const { signClient } = require('../code/handlers/clientJobs');
  const db = fakeDb();
  const bad = await connect(db, new URLSearchParams({ c: '5.0000000000aaaaaaaaaa' }), ENV);
  assert.equal(bad.status, 400);
  const out = await connect(db, new URLSearchParams({ c: signClient(5, ENV) }), ENV);
  assert.equal(out.status, 302);
  const auth = new URL(out.location);
  const state = auth.searchParams.get('state');
  assert.equal(auth.searchParams.get('redirect_uri'), 'https://bot.example.com/jobber/callback');
  const pending = JSON.parse(decrypt(db.conn.secret_enc)).pending;
  assert.equal(pending.state, state);

  const calls = [];
  const fetchImpl = async (url, o) => {
    calls.push([url, o]);
    if (url.endsWith('/oauth/token')) return ok({ access_token: 'at', refresh_token: 'rt', expires_in: 3600 });
    return ok({ data: { account: { id: '1', name: 'Bug Busters LLC' } } });
  };
  const fields = []; const tags = []; const notes = []; const jobs = [];
  const ghl = { async setFieldsByName(id, f) { fields.push(f); }, async addTags(id, t) { tags.push(t); } };
  const wrong = await callback(db, new URLSearchParams({ code: 'abc', state: '5.nope' }), { env: ENV, fetchImpl, ghl, notify: async () => {} });
  assert.equal(wrong.status, 400);
  const res = await callback(db, new URLSearchParams({ code: 'abc', state }), { env: ENV, fetchImpl, ghl, notify: async (c, m) => notes.push(m), enqueue: async (j) => jobs.push(j) });
  assert.equal(res.status, 200);
  const tokenBody = new URLSearchParams(calls[0][1].body);
  assert.equal(tokenBody.get('code_verifier'), pending.verifier);
  assert.equal(tokenBody.get('grant_type'), 'authorization_code');
  assert.equal(JSON.parse(decrypt(db.conn.secret_enc)).refreshToken, 'rt');
  assert.equal(db.conn.status, 'connected');
  assert.deepEqual(fields[0], { 'Barrier - Software Status': 'Connected' });
  assert.deepEqual(tags[0], ['barrier-software-update']);
  assert.match(notes[0], /Bug Busters connected Jobber \(Bug Busters LLC\)/);
  assert.equal(jobs[0].type, 'software_sync');
});

test('software test: a Jobber client without tokens gets status "Jobber Connect" and their signed link', async () => {
  const { softwareTest } = require('../code/handlers/clientJobs');
  const db = { async query(sql) {
    if (/from barrier.clients/.test(sql)) return { rows: [{ id: 7, company: 'X', ghl_contact_id: 'k7' }] };
    if (/from barrier.client_connections/.test(sql)) return { rows: [{ client_id: 7, software: 'Jobber', secret_enc: encrypt(JSON.stringify({})) }] };
    return { rows: [] };
  } };
  const fields = [];
  const ghl = { async setFieldsByName(id, f) { fields.push(f); }, async addTags() {} };
  const out = await softwareTest({ db, job: { client_id: 7 }, deps: { ghl, env: ENV, notify: async () => {} } });
  assert.equal(out.status, 'Jobber Connect');
  assert.match(fields[0]['Barrier - Jobber Connect Link'], /^https:\/\/bot\.example\.com\/jobber\/connect\?c=7\.[a-f0-9]{20}$/);
});

test('jobber check-only: reads and reports to Slack, never touches GHL or queues a sync', async () => {
  const { connect, callback } = require('../code/jobberOauth');
  const { signClient } = require('../code/handlers/clientJobs');
  const db = fakeDb();
  db.client = { id: 9, company: 'Jobber Test Account', ghl_contact_id: 'check:jobber-test', check_only: true };
  const out = await connect(db, new URLSearchParams({ c: signClient(9, ENV) }), ENV);
  const state = new URL(out.location).searchParams.get('state');
  const fetchImpl = async (url, o) => {
    if (url.endsWith('/oauth/token')) return ok({ access_token: 'at', refresh_token: 'rt', expires_in: 3600 });
    const q = JSON.parse(o.body).query;
    if (/account/.test(q)) return ok({ data: { account: { id: '1', name: 'Test Co' } } });
    return ok({ data: { visits: { nodes: [{ id: 'V1', startAt: '2026-12-09T14:00:00Z', completedAt: new Date(Date.now() - 86400000).toISOString(),
      client: { id: 'C1', firstName: 'Ann', lastName: 'Lee', isCompany: false, phones: [{ number: '616-555-0101' }], emails: [] }, assignedUsers: { nodes: [{ name: { full: 'Sam' } }] } }], pageInfo: { hasNextPage: false } } } });
  };
  const notes = [];
  const ghl = { async setFieldsByName() { throw new Error('GHL touched'); }, async addTags() { throw new Error('GHL touched'); } };
  const res = await callback(db, new URLSearchParams({ code: 'abc', state }), { env: ENV, fetchImpl, ghl, notify: async (c, m) => notes.push(m), enqueue: async () => { throw new Error('sync queued'); } });
  assert.equal(res.status, 200);
  assert.equal(db.conn.status, 'connected');
  assert.match(notes[0], /Account: Test Co/);
  assert.match(notes[0], /Finished visits, last 30 days: 1\n  Ann L\. \|.*tech: Sam \| phone: yes/);
  const { softwareSync } = require('../code/handlers/clientJobs');
  const sdb = { async query(sql) { if (/from barrier.clients/.test(sql)) return { rows: [db.client] }; throw new Error('should stop first'); } };
  assert.deepEqual(await softwareSync({ db: sdb, job: { client_id: 9 }, deps: {} }), { skipped: 'check only' });
});
