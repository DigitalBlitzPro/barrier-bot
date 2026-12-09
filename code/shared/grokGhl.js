// Grok's GHL access to every sub-account, through the agency app (decided Dec 9, see DECISIONS.md).
// Lives behind Grok's private link: /grok/<GROK_TASKS_SECRET>/ghl...
//   GET  .../ghl            how-to page for Grok
//   GET  .../ghl/locations  every sub-account the app can reach (id, name, city, state)
//   POST .../ghl            { locationId, method, path, body?, version? } -> GHL's own status and reply
// The bot swaps its agency token for that sub-account's token, so Grok never signs in per sub-account.

const agency = require('./agency');

const BASE = 'https://services.leadconnectorhq.com';
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

// Calls Grok may never make through this door.
function refused(method, path) {
  const p = path.split('?')[0].toLowerCase();
  if (p.startsWith('/oauth')) return 'OAuth calls are the bot\'s job.';
  if (method === 'DELETE' && /^\/locations\/[^/]+\/?$/.test(p)) return 'Deleting a whole sub-account is not allowed here. Ask Kenny.';
  if (/^\/(saas-api|saas)\//.test(p)) return 'SaaS billing calls are not allowed here.';
  return null;
}

function checkRequest(r) {
  const method = String(r.method || 'GET').toUpperCase();
  const path = String(r.path || '');
  const locationId = String(r.locationId || '').trim();
  if (!/^[A-Za-z0-9]{10,40}$/.test(locationId)) return { error: 'locationId is missing or not a GHL sub-account id. Get ids from GET .../ghl/locations.' };
  if (!METHODS.has(method)) return { error: `method must be one of ${[...METHODS].join(', ')}` };
  if (!path.startsWith('/') || /:\/\/|\.\.|\\|\s/.test(path)) return { error: 'path must be a GHL API path like /contacts/upsert (no full address).' };
  const why = refused(method, path);
  if (why) return { error: why };
  const version = String(r.version || '2021-07-28');
  if (!/^[0-9v-]{2,12}$/.test(version)) return { error: 'version looks wrong (e.g. 2021-07-28).' };
  return { method, path, locationId, version, body: r.body };
}

async function call(db, r, { fetchImpl = fetch, env } = {}) {
  const c = checkRequest(r);
  if (c.error) return { status: 400, body: { error: c.error } };
  let token;
  try { token = await agency.locationToken(db, c.locationId, { fetchImpl, env }); }
  catch (e) { return { status: 502, body: { error: `couldn't get a token for ${c.locationId}: ${e.message}` } }; }
  const res = await fetchImpl(`${BASE}${c.path}`, {
    method: c.method,
    headers: { Authorization: `Bearer ${token}`, Version: c.version, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: c.body !== undefined && c.method !== 'GET' ? JSON.stringify(c.body) : undefined,
    signal: AbortSignal.timeout(60000),
  });
  const text = await res.text();
  let reply; try { reply = text ? JSON.parse(text) : {}; } catch { reply = { raw: text.slice(0, 4000) }; }
  console.log(`[grok ghl] ${c.method} ${c.path.split('?')[0]} location=${c.locationId} -> ${res.status}`);
  if (res.status === 401 || res.status === 403) {
    reply = { ghlStatus: res.status, ghl: reply, hint: 'GHL refused this. Usually the Barrier Bot app is missing the scope for this endpoint; tell Kenny/Claude which endpoint.' };
  }
  return { status: res.status, body: reply };
}

async function locations(db, { fetchImpl = fetch, env } = {}) {
  const all = [];
  for (let skip = 0; skip < 2000; skip += 100) {
    const cid = (await agency.agencyToken(db, { fetchImpl, env }))?.companyId;
    if (!cid) return { status: 503, body: { error: 'the Barrier Bot app is not installed on the agency' } };
    const res = await fetchImpl(`${BASE}/locations/search?companyId=${cid}&limit=100&skip=${skip}`, {
      headers: { Authorization: `Bearer ${(await agency.agencyToken(db, { fetchImpl, env })).access_token}`, Version: '2021-07-28', Accept: 'application/json' },
      signal: AbortSignal.timeout(60000),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) return { status: res.status, body: { error: 'GHL refused the sub-account list', ghl: j } };
    const page = j.locations || [];
    all.push(...page.map((l) => ({ id: l.id, name: l.name, city: l.city || null, state: l.state || null })));
    if (page.length < 100) break;
  }
  return { status: 200, body: { count: all.length, locations: all } };
}

const HELP = (base) => `Grok: GHL access to every Digital Blitz sub-account (no per-account sign-in).

1. List sub-accounts:
   GET ${base}/ghl/locations

2. Call any GHL API endpoint inside one sub-account:
   POST ${base}/ghl
   Content-Type: application/json
   { "locationId": "<id from step 1>", "method": "POST", "path": "/contacts/upsert",
     "body": { "locationId": "<same id>", "firstName": "Test" }, "version": "2021-07-28" }

   The reply is GHL's own status and JSON. Paths and bodies follow https://marketplace.gohighlevel.com/docs/
   Many endpoints also need "locationId" inside the body or query, same as GHL's docs say.

Rules:
- Only change BARRIER items or what Kenny asked for. Never touch Kenny's older non-BARRIER items without his OK.
- Not allowed here: deleting a sub-account, OAuth calls, SaaS billing.
- 401/403 from GHL usually means the app lacks that scope. Report the endpoint instead of retrying.
- GHL's API cannot build or edit workflows, funnels or forms. Those still happen in the GHL screen.
- Keep this link private. It is the same secret as your task page.
`;

module.exports = { call, locations, checkRequest, HELP };
