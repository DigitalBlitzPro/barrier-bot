// Jobber: OAuth (with PKCE) and the read-only connector. The client clicks a "Connect Jobber" link, approves the
// Blitz Barrier app in Jobber, and Jobber sends them back to /jobber/callback; the tokens are stored encrypted in
// barrier.client_connections like every other software secret. Access tokens last 60 minutes; with refresh token
// rotation on, each refresh returns a new refresh token, which is saved over the old one (onTokens).
// Field names follow Jobber's public docs and examples; verify against a live account (STATUS.md).
const crypto = require('crypto');

const API = 'https://api.getjobber.com/api';
const GQL_VERSION = '2025-04-16';
const YEARS_BACK = 5;

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function pkce() {
  const verifier = b64url(crypto.randomBytes(48));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

function authorizeUrl({ clientId, redirectUri, state, challenge }) {
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, state,
    code_challenge: challenge, code_challenge_method: 'S256' });
  return `${API}/oauth/authorize?${q}`;
}

// Form-encoded POST body, never the query string (Jobber's rule for the secret, code and refresh token).
async function tokenRequest(params, fetchImpl = fetch) {
  const res = await fetchImpl(`${API}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(), signal: AbortSignal.timeout(30000) });
  const text = await res.text();
  let j = {}; try { j = JSON.parse(text); } catch { /* not JSON */ }
  if (!res.ok || !j.access_token) throw new Error(`Jobber token request: HTTP ${res.status} ${String(j.error || j.message || text).slice(0, 150)}`);
  return j;
}

const toSecret = (j, prev = {}, now = Date.now()) => ({
  accessToken: j.access_token,
  refreshToken: j.refresh_token || prev.refreshToken, // keep the old one if the response leaves it out (Jobber docs)
  expiresAt: now + (Number(j.expires_in) || 3600) * 1000,
});

async function exchangeCode({ clientId, clientSecret, code, redirectUri, verifier }, fetchImpl) {
  return toSecret(await tokenRequest({ client_id: clientId, client_secret: clientSecret, grant_type: 'authorization_code',
    code, redirect_uri: redirectUri, code_verifier: verifier }, fetchImpl));
}

// secret: { accessToken, refreshToken, expiresAt }. onTokens(newSecret) saves a refreshed secret.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function jobber(secret, fetchImpl = fetch, { env = process.env, onTokens = async () => {}, now = () => Date.now() } = {}) {
  if (!secret || !secret.refreshToken) throw new Error('Jobber is not connected yet (no tokens). Send the client the Connect Jobber link.');
  let cur = { ...secret };
  async function token() {
    if (cur.accessToken && cur.expiresAt > now() + 60000) return cur.accessToken;
    if (!env.JOBBER_CLIENT_ID || !env.JOBBER_CLIENT_SECRET) throw new Error('JOBBER_CLIENT_ID / JOBBER_CLIENT_SECRET are not set in Railway');
    cur = toSecret(await tokenRequest({ client_id: env.JOBBER_CLIENT_ID, client_secret: env.JOBBER_CLIENT_SECRET,
      grant_type: 'refresh_token', refresh_token: cur.refreshToken }, fetchImpl), cur, now());
    await onTokens(cur);
    return cur.accessToken;
  }
  // Jobber limits each query by cost (extensions.cost). A "Throttled" answer is retried after the points refill;
  // a query that costs more than the maximum can never run, so that error says so with the numbers.
  async function gql(query, variables = {}, tries = 0) {
    const res = await fetchImpl(`${API}/graphql`, { method: 'POST', signal: AbortSignal.timeout(30000),
      headers: { Authorization: `Bearer ${await token()}`, 'X-JOBBER-GRAPHQL-VERSION': GQL_VERSION, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }) });
    const text = await res.text();
    let j = {}; try { j = JSON.parse(text); } catch { /* not JSON */ }
    if (res.status === 401 || res.status === 403) throw new Error(`Jobber refused the request (HTTP ${res.status}); the client may need to reconnect`);
    if (!res.ok) throw new Error(`Jobber: HTTP ${res.status} ${text.slice(0, 150)}`);
    if (j.errors && j.errors.length) {
      const msg = j.errors.map((e) => e.message).join('; ');
      const cost = (j.extensions || {}).cost || {};
      const t = cost.throttleStatus || {};
      if (/throttl/i.test(msg)) {
        if (cost.requestedQueryCost && t.maximumAvailable && cost.requestedQueryCost > t.maximumAvailable) {
          throw new Error(`Jobber: query costs ${cost.requestedQueryCost}, more than the ${t.maximumAvailable} allowed`);
        }
        if (tries < 3) {
          const need = Math.max(0, (cost.requestedQueryCost || 1000) - (t.currentlyAvailable || 0));
          await sleep(Math.min(20000, 1000 + 1000 * need / (t.restoreRate || 500)));
          return gql(query, variables, tries + 1);
        }
        throw new Error(`Jobber: Throttled (cost ${cost.requestedQueryCost || '?'}, available ${t.currentlyAvailable ?? '?'})`);
      }
      throw new Error(`Jobber: ${msg.slice(0, 200)}`);
    }
    return j.data || {};
  }
  const VISIT = `id startAt completedAt
    client { id firstName lastName companyName isCompany phones { number primary } emails { address primary } }
    assignedUsers(first: 2) { nodes { name { full } } }`;
  // All visits that start on or after `after`, oldest pages first, up to maxPages of 25 (kept small for Jobber's cost limit).
  async function visits(after, maxPages = 20) {
    const out = []; let cursor = null;
    for (let i = 0; i < maxPages; i++) {
      const d = await gql(`query($after: String, $since: ISO8601DateTime) {
        visits(first: 25, after: $after, filter: { startAt: { after: $since } }) { nodes { ${VISIT} } pageInfo { hasNextPage endCursor } } }`,
      { after: cursor, since: new Date(after).toISOString() });
      const v = d.visits || {};
      out.push(...(v.nodes || []));
      if (!v.pageInfo || !v.pageInfo.hasNextPage) break;
      cursor = v.pageInfo.endCursor;
    }
    return out;
  }
  const pick = (list, key) => { const l = list || []; const p = l.find((x) => x.primary) || l[0]; return p ? String(p[key] || '') : ''; };
  const person = (v) => {
    const c = v.client || {};
    return { firstName: c.firstName || '', lastName: c.lastName || '', phone: pick(c.phones, 'number'), email: pick(c.emails, 'address'), commercial: Boolean(c.isCompany) };
  };
  return {
    async test() { const d = await gql('{ account { id name } }'); if (!d.account) throw new Error('Jobber returned no account'); return d.account.name; },
    async finishedJobs(since) {
      return (await visits(new Date(new Date(since).getTime() - 7 * 86400000)))
        .filter((v) => v.completedAt && new Date(v.completedAt) >= new Date(since))
        .map((v) => ({ jobId: `jb:${v.id}`, ...person(v), tech: (((v.assignedUsers || {}).nodes || [])[0] || {}).name?.full || null, at: v.completedAt }));
    },
    async bookedJobs(from) {
      return (await visits(from)).filter((v) => !v.completedAt).map((v) => ({ jobId: `jb:${v.id}`, ...person(v), at: v.startAt }));
    },
    async pastCustomers(cutoff, nowDate = new Date()) {
      const all = await visits(new Date(nowDate.getTime() - YEARS_BACK * 365 * 86400000), 800);
      const last = new Map(); const who = new Map();
      for (const v of all) {
        if (!v.completedAt || !v.client) continue;
        const id = String(v.client.id);
        if (!last.has(id) || new Date(v.completedAt) > new Date(last.get(id))) last.set(id, v.completedAt);
        who.set(id, v);
      }
      return [...last.entries()].filter(([, at]) => new Date(at) < cutoff)
        .map(([id, at]) => ({ id, at, p: person(who.get(id)) })).filter((x) => !x.p.commercial)
        .map(({ id, at, p }) => ({ customerId: `jb:${id}`, firstName: p.firstName, lastName: p.lastName, phone: p.phone, email: p.email, lastJobAt: at }));
    },
  };
}

module.exports = { jobber, pkce, authorizeUrl, exchangeCode, toSecret, GQL_VERSION };
