const test = require('node:test');
const assert = require('node:assert');
const { scanSummary, scanInsight, rescanSummary, missingDirection, cidFromUrl } = require('../code/shared/scanFacts');
const { territoryScan } = require('../code/handlers/territoryScan');

const base = (over = {}) => ({
  city: 'Grand Rapids', business: { name: 'Pest Pros of Michigan', onMaps: true, reviews: 190 },
  grid: { checked: 49, top3: 13, notFound: 34, leaders: [{ name: 'Smitter Pest Control Co', spots: 20, reviews: 129 }] },
  ai: { asked: 12, mentioned: 6 }, points: [], ...over,
});

test('summary: three true lines from the real Grand Rapids scan', () => {
  assert.equal(scanSummary(base()), [
    '- Top 3 on Google Maps in 13 of 49 spots around Grand Rapids',
    '- Smitter Pest Control Co is top 3 in 20 spots',
    '- AI assistants named you in 6 of 12 answers',
  ].join('\n'));
});

test('summary: winning, not on Maps, and no AI answers read correctly', () => {
  assert.match(scanSummary(base({ grid: { checked: 49, top3: 30, notFound: 5, leaders: [{ name: 'X', spots: 10 }] } })), /No other company is top 3 in more spots than you/);
  assert.match(scanSummary(base({ business: { name: 'Acme', onMaps: false } })), /couldn't find Acme on Google Maps around Grand Rapids/);
  assert.doesNotMatch(scanSummary(base({ ai: { asked: 0, mentioned: 0 } })), /AI assistants/);
});

test('insight: fewer reviews but more spots is the headline', () => {
  assert.equal(scanInsight(base()), "Smitter Pest Control Co has 129 Google reviews to your 190, and still shows up top 3 in more of Grand Rapids than you do, so reviews aren't what's holding you back.");
});

test('insight: falls through to missing spots, then AI, then the fallback', () => {
  const pts = [];
  for (let r = 0; r < 7; r++) for (let c = 0; c < 7; c++) pts.push({ row: r, col: c, rank: r >= 4 ? 1 : null });
  const noLeader = base({ grid: { checked: 49, top3: 21, notFound: 28, leaders: [] }, points: pts });
  assert.equal(scanInsight(noLeader), "You didn't show up at all in 28 of the 49 spots we checked, mostly north of your listing.");
  assert.match(scanInsight(base({ grid: { checked: 49, top3: 40, notFound: 2, leaders: [] }, ai: { asked: 12, mentioned: 0 } })), /None of the AI assistants named you/);
  assert.match(scanInsight(base({ grid: { checked: 49, top3: 40, notFound: 2, leaders: [] } })), /top 3 in 40 of 49 spots/);
});

test('direction is only given when one side clearly holds the missing spots', () => {
  const even = []; for (let r = 0; r < 7; r++) for (let c = 0; c < 7; c++) even.push({ row: r, col: c, rank: null });
  assert.equal(missingDirection(even), null);
});

test('rescan: what changed, with real numbers on both sides', () => {
  const before = base(); const after = base({ grid: { checked: 49, top3: 16, notFound: 30, leaders: [{ name: 'Smitter Pest Control Co', spots: 22 }] }, ai: { asked: 12, mentioned: 8 } });
  assert.equal(rescanSummary(before, after), [
    '- Top 3 in 16 of 49 spots, up from 13',
    '- Smitter Pest Control Co: 20 spots then, 22 now',
    '- AI answers naming you: 6 of 12 then, 8 of 12 now',
  ].join('\n'));
});

test('cid from a Google Maps link', () => {
  assert.equal(cidFromUrl('https://maps.google.com/?cid=15210830497904236888'), '15210830497904236888');
  assert.equal(cidFromUrl('https://www.google.com/maps/place/X/data=!4m2!3m1!1s0x8819b20f9f8b8c8b:0xd317e0a10a6b2a58'), BigInt('0xd317e0a10a6b2a58').toString());
  assert.equal(cidFromUrl('https://g.page/acme'), null);
});

test('nurture scan without a state: no scan, S1 is told to send the ask texts', async () => {
  const tags = [];
  const db = { async query() { return { rows: [{ id: 2, ghl_contact_id: 'c2', company: 'Acme', registered_city: 'Kentwood', state: '' }] }; } };
  const out = await territoryScan({ db, job: { client_id: 2 }, mode: 'nurture', deps: { ghl: { async addTags(id, t) { tags.push(...t); } } } });
  assert.match(out.skipped, /state/);
  assert.deepEqual(tags, ['barrier-autoscan-skipped']);
});

test('rescan writes only the rescan fields and barrier-rescan-ready', async () => {
  process.env.ANTHROPIC_API_KEY = '';
  const own = { type: 'maps_search', title: 'Bug Busters', domain: 'bugbusters.com', cid: '42', latitude: 42.96, longitude: -85.67, rating: { value: 4.8, votes_count: 120 } };
  const dfs = { spent: 0, async post(path, body) { if (path.startsWith('ai_optimization')) return { items: [{ sections: [{ text: 'Bug Busters' }] }] }; if (body.keyword.startsWith('Bug Busters')) return { items: [own] }; return { items: [{ ...own, rank_group: 1 }] }; } };
  const prev = { grid: { checked: 49, top3: 10, leaders: [] }, ai: { asked: 12, mentioned: 3 } };
  const db = { async query(sql) {
    if (/status = any/.test(sql)) return { rows: [] };
    if (/select data from barrier.scans/.test(sql)) return { rows: [{ data: prev }] };
    if (/from barrier.clients/.test(sql)) return { rows: [{ id: 1, ghl_contact_id: 'c1', company: 'Bug Busters', registered_city: 'Grand Rapids', state: 'MI', website: 'bugbusters.com' }] };
    return { rows: [] };
  } };
  const writes = []; const tags = [];
  const ghl = { async setFieldsByName(id, f) { writes.push(f); }, async setFields(id, f) { writes.push(f); }, async addTags(id, t) { tags.push(...t); } };
  const out = await territoryScan({ db, job: { id: 5, client_id: 1 }, mode: 'rescan', deps: { dfs, ghl, log: () => {} } });
  assert.equal(out.rescan, true);
  assert.deepEqual(tags, ['barrier-rescan-ready']);
  assert.match(writes[0]['Barrier - Rescan Summary'], /Top 3 in 49 of 49 spots, up from 10/);
  assert.ok(writes.every((w) => !('contact.barrier_offer_deadline' in w)));
});
