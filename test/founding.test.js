const test = require('node:test');
const assert = require('node:assert');
const { foundingCheck, foundingAsk } = require('../code/handlers/founding');
const { dueFor } = require('../code/scheduler');

function fakeDb(row) {
  const sqls = [];
  return { sqls, async query(sql, params) { sqls.push([sql, params]); if (/update barrier\.clients set founding/.test(sql)) return { rows: row ? [row] : [] }; if (/insert into barrier\.grok_tasks/.test(sql)) return { rows: [{ id: sqls.length }] }; return { rows: row ? [row] : [] }; } };
}

test('founding: a spot is taken, tagged, announced and the invoice check is queued for Grok', async () => {
  const db = fakeDb({ id: 7, company: 'Acme Pest', registered_city: 'Kentwood', ghl_contact_id: 'c7', n: '2' });
  const said = []; const tags = [];
  const out = await foundingCheck({ db, job: { client_id: 7 }, deps: { alert: async (ch, t) => said.push([ch, t]), ghl: { async addTags(id, t) { tags.push([id, t]); }, async setCustomValues() {} } } });
  assert.equal(out.founding, true); assert.equal(out.n, 2);
  assert.deepEqual(tags, [['c7', ['barrier-founding']]]);
  assert.match(said[0][1], /Founding client 2 of 5: Acme Pest \(Kentwood\). First 3 months free; at 90 days they do a recorded review call/);
  const tasks = db.sqls.filter(([s]) => /grok_tasks/.test(s)).map(([, p]) => p[1]);
  assert.deepEqual(tasks, ['founding_invoice']);
});

test('founding: the fifth spot also queues the turn-off task', async () => {
  const db = fakeDb({ id: 9, company: 'Bee Gone', registered_city: 'Wyoming', ghl_contact_id: 'c9', n: '5' });
  const said = [];
  await foundingCheck({ db, job: { client_id: 9 }, deps: { alert: async (ch, t) => said.push(t), skipGhl: true } });
  const tasks = db.sqls.filter(([s]) => /grok_tasks/.test(s)).map(([, p]) => p[1]);
  assert.deepEqual(tasks, ['founding_invoice', 'founding_full']);
  assert.match(said[1], /All 5 founding spots are taken/);
});

test('founding: no spot left means nothing happens', async () => {
  const db = fakeDb(null);
  const out = await foundingCheck({ db, job: { client_id: 3 }, deps: { alert: async () => assert.fail('no alert'), skipGhl: true } });
  assert.deepEqual(out, { founding: false });
});

test('founding ask: only active founding clients get tagged at day 90', async () => {
  const tags = [];
  const ghl = { async addTags(id, t) { tags.push(t); } };
  const yes = await foundingAsk({ db: fakeDb({ id: 1, company: 'A', ghl_contact_id: 'c1', founding: true, status: 'active' }), job: { client_id: 1 }, deps: { ghl, alert: async () => {} } });
  const no = await foundingAsk({ db: fakeDb({ id: 2, company: 'B', ghl_contact_id: 'c2', founding: false, status: 'active' }), job: { client_id: 2 }, deps: { ghl, alert: async () => {} } });
  assert.equal(yes.asked, true);
  assert.ok(no.skipped);
  assert.deepEqual(tags, [['barrier-founding-90']]);
});

test('scheduler: founding_ask is due 90 days after kickoff, founding clients only', () => {
  const base = { id: 4, status: 'active', activated_at: '2027-01-01T15:00:00Z' };
  const at = (d) => new Date(d);
  const has = (c, now) => dueFor(c, at(now)).some((j) => j.type === 'founding_ask');
  assert.equal(has({ ...base, founding: true }, '2027-03-31T00:00:00Z'), false);
  assert.equal(has({ ...base, founding: true }, '2027-04-01T16:00:00Z'), true);
  assert.equal(has({ ...base, founding: false }, '2027-04-01T16:00:00Z'), false);
});

const { offerFrom, syncOffer } = require('../code/shared/offer');

test('offer: founding line counts down, then becomes the $199 first month', () => {
  assert.equal(offerFrom(0).line, '3 months free for the first 5 pest companies with code FOUNDING (5 of 5 spots left)');
  assert.equal(offerFrom(4).line, '3 months free for the first 5 pest companies with code FOUNDING (1 of 5 spots left)');
  assert.deepEqual([offerFrom(5).founding, offerFrom(5).left, offerFrom(5).line], [false, 0, '$199 for your first month']);
  assert.equal(offerFrom(7).left, 0);
});

test('offer sync writes both custom values, and a failure becomes a Grok task instead of an error', async () => {
  const db = { async query(sql) { if (/count/.test(sql)) return { rows: [{ n: 2 }] }; return { rows: [{ id: 1 }] }; } };
  const written = [];
  const ok = await syncOffer(db, { ghl: { async setCustomValues(v) { written.push(v); } } });
  assert.equal(ok.synced, true);
  assert.deepEqual(written[0], { 'Barrier Offer Line': '3 months free for the first 5 pest companies with code FOUNDING (3 of 5 spots left)', 'Barrier Spots Left': '3', 'Barrier Founding Note': 'Founding companies do one thing in return: a 20-minute recorded call with me at 90 days about how it went, good or bad.' });
  const tasks = [];
  const bad = await syncOffer(db, { ghl: { async setCustomValues() { throw new Error('HTTP 401 scope'); } }, say: async () => {}, addTask: async (d, t) => tasks.push(t) });
  assert.equal(bad.synced, false);
  assert.equal(tasks[0].kind, 'offer_values');
});

test('the scan page shows the founding offer while spots remain, then the $199 month', () => {
  const { renderScan } = require('../code/scanPage');
  const scan = { city: 'Kentwood', state: 'MI', company: 'Acme', business: { name: 'Acme', onMaps: true }, grid: { checked: 49, top3: 10, top3Pct: 20, leaders: [], notFound: 30 }, points: [], ai: { asked: 0, mentioned: 0, answers: [] }, offerDeadline: '2026-12-19', createdAt: '2026-12-05T00:00:00Z' };
  assert.match(renderScan(scan, offerFrom(2)), /first 3 months free with code FOUNDING \(3 of 5 spots left\)/);
  assert.match(renderScan(scan, offerFrom(5)), /first month is \$199/);
  // Example mode (shown to other prospects): no owner name, no offer, button to the free scan.
  const ex = renderScan({ ...scan, verdict: 'Miguel, the ants are winning.' }, offerFrom(2), { example: true });
  assert.doesNotMatch(ex, /Miguel|FOUNDING|\$199/);
  assert.match(ex, /shown as an example[\s\S]*Get my free Territory Scan/);
});

test('90-day review call: Kenny gets their before-and-after numbers', () => {
  const { beforeAfter } = require('../code/handlers/founding');
  const out = beforeAfter({ id: 1, grid_pct: 27, avg_rank: 4.1, ai_hits: 6, ai_asked: 12, reviews: 190 }, { id: 4, grid_pct: 51, avg_rank: 2.3, ai_hits: 17, ai_asked: 40, reviews: 214 });
  assert.match(out, /Top 3 on the map: 27% of spots then 51% of spots/);
  assert.match(out, /AI answers naming them: 6\/12 then 17\/40/);
  assert.match(out, /Google reviews: 190 then 214/);
  assert.equal(beforeAfter({ id: 1 }, { id: 1 }), 'No monthly numbers yet to compare.');
});

test('custom values: matched by merge key, written with PUT, never created', async () => {
  const { Ghl } = require('../code/shared/ghl');
  const g = Object.create(Ghl.prototype);
  const calls = [];
  g.call = async (m, path, body) => { calls.push([m, path, body]); if (m === 'GET') return { customValues: [
    { id: 'a', name: 'Barrier Offer Line', fieldKey: '{{ custom_values.barrier_offer_line }}', value: 'old' },
    { id: 'b', name: 'barrier spots left', fieldKey: '{{ custom_values.barrier_spots_left }}', value: '5' } ] }; return {}; };
  const changed = await g.setCustomValues({ 'Barrier Offer Line': 'new', 'Barrier Spots Left': '5' });
  assert.deepEqual(changed, ['Barrier Offer Line']);
  assert.deepEqual(calls.filter(([m]) => m === 'PUT').map(([, p, b]) => [p.split('/').pop(), b.value]), [['a', 'new']]);
  const forced = await g.setCustomValues({ 'Barrier Spots Left': '5' }, { force: true });
  assert.deepEqual(forced, ['Barrier Spots Left']);
  await assert.rejects(g.setCustomValues({ 'Barrier Missing': 'x' }), /doesn't exist/);
});
