// Agency access to GHL through Digital Blitz's private Marketplace app ("Barrier Bot").
// Installed once on the agency (Grok setup doc, Part 3). Gives the bot:
//   - an agency token (create sub-accounts from the BARRIER Template snapshot)
//   - a token for any client sub-account on demand (no per-client token, no Make.com)
// Tokens are stored encrypted in barrier.settings. Railway: GHL_CLIENT_ID, GHL_CLIENT_SECRET.

const { encrypt, decrypt } = require('./secrets');
const { NeedsSetup } = require('./queue');

const BASE = 'https://services.leadconnectorhq.com';
const KEY = 'ghl_agency_oauth';
const SCOPES = [
  'locations.write', 'locations.readonly', 'snapshots.readonly', 'oauth.write', 'oauth.readonly', 'users.readonly',
  'contacts.write', 'contacts.readonly', 'locations/customFields.readonly', 'locations/customFields.write',
  'socialplanner/post.write', 'socialplanner/post.readonly', 'socialplanner/account.readonly', 'socialplanner/oauth.readonly', 'socialplanner/oauth.write',
  'blogs/post.write', 'blogs/post-update.write', 'blogs/check-slug.readonly', 'blogs/category.readonly', 'blogs/author.readonly', 'blogs/list.readonly',
  'workflows.readonly', 'locations/customValues.readonly', 'locations/customValues.write',
  // Added Dec 9 for Grok's connector (code/shared/mcp.js). Must match the app's scopes in the Marketplace.
  'workflows.write', 'workflows.publish', 'workflows.logs', 'locations/tags.readonly', 'locations/tags.write',
  'opportunities.readonly', 'opportunities.write', 'calendars.readonly', 'calendars.write', 'calendars/events.readonly', 'calendars/events.write',
  'conversations.readonly', 'conversations.write', 'conversations/message.readonly', 'conversations/message.write',
  'forms.readonly', 'forms.write', 'surveys.readonly', 'medias.readonly', 'medias.write', 'links.readonly', 'links.write',
  'emails/builder.readonly', 'emails/builder.write', 'funnels/funnel.readonly', 'funnels/page.readonly', 'funnels/redirect.readonly', 'funnels/redirect.write',
  'locations/templates.readonly', 'locations/tasks.readonly', 'businesses.readonly', 'businesses.write',
];

const publicUrl = () => (process.env.BARRIER_PUBLIC_URL || 'https://barrier-bot-production.up.railway.app').replace(/\/$/, '');
// GHL refuses redirect addresses that mention it ("ghl", "highlevel"), so the app's routes live under /oauth/app/.
const redirectUri = () => `${publicUrl()}/oauth/app/callback`;

// Draft (unpublished) apps also need version_id on the install link: GHL_APP_VERSION_ID, or ?version_id= on /oauth/app/start.
function startUrl(env = process.env, versionId) {
  if (!env.GHL_CLIENT_ID) return null;
  // GHL_APP_SCOPES (space-separated) overrides the list when the app was saved with a different set of permissions.
  const scope = String(env.GHL_APP_SCOPES || '').trim() || SCOPES.join(' ');
  const q = new URLSearchParams({ response_type: 'code', redirect_uri: redirectUri(), client_id: env.GHL_CLIENT_ID, scope });
  const v = String(versionId || env.GHL_APP_VERSION_ID || '').trim();
  if (/^[A-Za-z0-9_-]{6,64}$/.test(v)) q.set('version_id', v);
  return `https://marketplace.gohighlevel.com/oauth/chooselocation?${q}`;
}

async function tokenCall(params, { env = process.env, fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${BASE}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ client_id: env.GHL_CLIENT_ID || '', client_secret: env.GHL_CLIENT_SECRET || '', redirect_uri: redirectUri(), ...params }).toString(),
    signal: AbortSignal.timeout(30000),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`GHL OAuth: HTTP ${res.status} ${j.error || ''} ${j.error_description || j.message || ''}`.trim());
  return j;
}

async function save(db, t) {
  const v = { access_token: t.access_token, refresh_token: t.refresh_token, expires_at: Date.now() + (Number(t.expires_in) || 86000) * 1000,
    companyId: t.companyId, userType: t.userType, userId: t.userId || null };
  await db.query(`insert into barrier.settings (key, value_enc) values ($1, $2)
    on conflict (key) do update set value_enc = excluded.value_enc, updated_at = now()`, [KEY, encrypt(JSON.stringify(v))]);
  return v;
}

async function load(db) {
  const r = (await db.query('select value_enc from barrier.settings where key = $1', [KEY])).rows[0];
  return r ? JSON.parse(decrypt(r.value_enc)) : null;
}

// OAuth callback: code -> agency tokens. Rejects a single-sub-account install (the bot needs the agency).
async function finishInstall(db, code, opts = {}) {
  const t = await tokenCall({ grant_type: 'authorization_code', code, user_type: 'Company' }, opts);
  if (t.userType && t.userType !== 'Company') throw new Error('installed on one sub-account; install it on the Agency instead');
  return save(db, t);
}

// A valid agency token, refreshed when it is within 10 minutes of expiring. null when the app isn't installed.
async function agencyToken(db, opts = {}) {
  const v = await load(db);
  if (!v) return null;
  if (v.expires_at - Date.now() > 600000) return v;
  const t = await tokenCall({ grant_type: 'refresh_token', refresh_token: v.refresh_token, user_type: 'Company' }, opts);
  return save(db, { ...t, companyId: t.companyId || v.companyId });
}

async function requireAgency(db, opts) {
  const v = await agencyToken(db, opts);
  if (!v) throw new NeedsSetup('the Barrier Bot GHL app is not installed on the agency yet (Grok setup doc, Part 3).');
  return v;
}

// Agency-only calls (create sub-account, list snapshots) can use an agency Private Integration (GHL_AGENCY_TOKEN +
// GHL_COMPANY_ID) when the app's own permissions don't include them. Sub-account tokens always come from the app.
async function agencyCall(db, method, path, body, { version = '2021-07-28', fetchImpl = fetch, form = false, env = process.env, usePit = false } = {}) {
  const v = usePit && env.GHL_AGENCY_TOKEN
    ? { access_token: env.GHL_AGENCY_TOKEN, companyId: env.GHL_COMPANY_ID || (await agencyToken(db, { fetchImpl, env }).catch(() => null))?.companyId }
    : await requireAgency(db, { fetchImpl, env });
  const res = await fetchImpl(`${BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${v.access_token}`, Version: version, Accept: 'application/json',
      'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json' },
    body: body ? (form ? new URLSearchParams(body).toString() : JSON.stringify(body)) : undefined,
    signal: AbortSignal.timeout(60000),
  });
  const text = await res.text();
  if (!res.ok) { const e = new Error(`GHL agency ${method} ${path.split('?')[0]}: HTTP ${res.status} ${text.slice(0, 200)}`); e.status = res.status; throw e; }
  return { json: text ? JSON.parse(text) : {}, companyId: v.companyId };
}

// Sub-account tokens, kept in memory until 10 minutes before they expire.
const cache = new Map();
async function locationToken(db, locationId, { fetchImpl = fetch, env } = {}) {
  const hit = cache.get(locationId);
  if (hit && hit.expires_at - Date.now() > 600000) return hit.token;
  const v = await requireAgency(db, { fetchImpl, env });
  let r;
  try {
    r = (await agencyCall(db, 'POST', '/oauth/location-token', { companyId: v.companyId, locationId }, { version: 'v3', fetchImpl, env })).json;
  } catch (e) {
    if (e.status === 401 || e.status === 403) throw new NeedsSetup(`the Barrier Bot app can't reach sub-account ${locationId}. Install the app on all sub-accounts (Grok setup doc, Part 3).`);
    r = (await agencyCall(db, 'POST', '/oauth/locationToken', { companyId: v.companyId, locationId }, { form: true, fetchImpl, env })).json;
  }
  cache.set(locationId, { token: r.access_token, expires_at: Date.now() + (Number(r.expires_in) || 86000) * 1000 });
  return r.access_token;
}

async function companyId(db, opts = {}) {
  const env = opts.env || process.env;
  if (env.GHL_COMPANY_ID) return env.GHL_COMPANY_ID;
  return (await requireAgency(db, opts)).companyId;
}

async function findSnapshot(db, opts = {}) {
  const cid = await companyId(db, opts);
  const { json } = await agencyCall(db, 'GET', `/snapshots/?companyId=${cid}`, null, { ...opts, usePit: true });
  const s = (json.snapshots || []).find((x) => /^barrier template/i.test(String(x.name || '').trim()));
  if (!s) throw new NeedsSetup('no snapshot named "BARRIER Template" in Account Snapshots (Grok setup doc, Part 4).');
  return s.id;
}

async function createLocation(db, c, opts = {}) {
  const v = { companyId: await companyId(db, opts) };
  const snapshotId = await findSnapshot(db, opts);
  const [first, ...rest] = String(c.owner_name || '').split(' ');
  const { json } = await agencyCall(db, 'POST', '/locations/', {
    name: c.company, phone: c.phone || undefined, companyId: v.companyId, address: c.street_address || undefined, city: c.city || undefined,
    state: c.state || undefined, country: 'US', postalCode: c.postal_code || undefined, website: c.website || undefined,
    prospectInfo: { firstName: first || c.company, lastName: rest.join(' ') || '-', email: c.email || undefined }, snapshotId,
  }, { ...opts, usePit: true });
  return json.id || json.location?.id;
}

async function status(db, opts = {}) {
  const v = await agencyToken(db, opts).catch((e) => ({ error: e.message }));
  if (!v) return { connected: false, reason: 'not installed yet' };
  if (v.error) return { connected: false, reason: v.error };
  let subAccounts = null;
  try { subAccounts = ((await agencyCall(db, 'GET', `/locations/search?companyId=${v.companyId}&limit=100`, null, opts)).json.locations || []).length; } catch { /* scope missing */ }
  // Proves the two things the bot relies on: a token for a real sub-account (the Barrier template) and the snapshot.
  const template = (opts.env || process.env).BARRIER_TEMPLATE_LOCATION || '7OqBf9lvKvlbdJWwhYvb';
  let subAccountToken = false, snapshot = false;
  try { subAccountToken = !!(await locationToken(db, template, opts)); } catch (e) { subAccountToken = `no: ${String(e.message).slice(0, 120)}`; }
  try { snapshot = !!(await findSnapshot(db, opts)); } catch (e) { snapshot = `no: ${String(e.message).slice(0, 120)}`; }
  // Read-only checks for Grok's connector (Dec 9): how many sub-accounts have the app, and whether the newer scopes reached the token.
  let appInstalledOn = null, tagsScope = null;
  const appId = String(process.env.GHL_CLIENT_ID || '').split('-')[0];
  try {
    const j = (await agencyCall(db, 'GET', `/oauth/installedLocations?companyId=${v.companyId}&appId=${appId}&isInstalled=true&limit=500`, null, opts)).json;
    appInstalledOn = (j.locations || []).length;
  } catch (e) { appInstalledOn = `no: ${String(e.message).slice(0, 120)}`; }
  try {
    const tok = await locationToken(db, template, opts);
    const r = await (opts.fetchImpl || fetch)(`${BASE}/locations/${template}/tags`, { headers: { Authorization: `Bearer ${tok}`, Version: '2021-07-28', Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
    tagsScope = r.ok ? true : `no: HTTP ${r.status}`;
  } catch (e) { tagsScope = `no: ${String(e.message).slice(0, 120)}`; }
  return { connected: true, subAccounts, appInstalledOn, subAccountToken, tagsScope, snapshot, agencyKey: !!(opts.env || process.env).GHL_AGENCY_TOKEN };
}

module.exports = { startUrl, finishInstall, agencyToken, locationToken, createLocation, findSnapshot, status, SCOPES, _cache: cache };
