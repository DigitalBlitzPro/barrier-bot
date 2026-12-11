// Jobber connect flow (DECISIONS.md, Review engine). Two public pages:
//   GET /jobber/connect?c=<clientId>.<sig>  -> redirect to Jobber's approval screen (PKCE)
//   GET /jobber/callback?code&state          -> exchange the code, save the tokens, test, tell GHL "Connected"
// The link is signed with BARRIER_WEBHOOK_SECRET, so only the client it was made for can start it. The PKCE verifier
// waits in the client's (encrypted) connection row until Jobber sends them back, at most an hour.
const crypto = require('crypto');
const { pkce, authorizeUrl, exchangeCode, jobber } = require('./shared/jobber');
const { encrypt, decrypt } = require('./shared/secrets');

const page = (title, body) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} | Blitz Barrier</title><meta name="robots" content="noindex"><style>body{margin:0;background:#07141c;color:#e2eaf2;font:17px/1.6 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh}
main{max-width:460px;padding:32px 24px}h1{color:#fff;font-size:26px;margin:0 0 10px}p{margin:0 0 12px}</style></head><body><main><h1>${title}</h1>${body}</main></body></html>`;

const redirectUri = (env) => `${(env.BARRIER_PUBLIC_URL || 'https://barrier-bot-production.up.railway.app').replace(/\/$/, '')}/jobber/callback`;

function checkSigned(c, env) {
  const m = /^(\d+)\.([a-f0-9]{20})$/.exec(String(c || ''));
  if (!m || !env.BARRIER_WEBHOOK_SECRET) return null;
  const want = crypto.createHmac('sha256', env.BARRIER_WEBHOOK_SECRET).update(`jobber:${m[1]}`).digest('hex').slice(0, 20);
  return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(m[2])) ? Number(m[1]) : null;
}

async function connect(db, query, env = process.env) {
  const clientId = checkSigned(query.get('c'), env);
  if (!clientId) return { status: 400, html: page('This link isn\'t valid', '<p>Ask Digital Blitz for a new Connect Jobber link.</p>') };
  if (!env.JOBBER_CLIENT_ID) return { status: 503, html: page('Not ready yet', '<p>Jobber connections aren\'t switched on yet. Digital Blitz has been told.</p>') };
  const c = (await db.query('select id, company from barrier.clients where id = $1', [clientId])).rows[0];
  if (!c) return { status: 404, html: page('Client not found', '<p>Ask Digital Blitz for a new link.</p>') };
  const { verifier, challenge } = pkce();
  const state = `${c.id}.${crypto.randomBytes(16).toString('hex')}`;
  const pending = encrypt(JSON.stringify({ pending: { state, verifier, at: Date.now() } }));
  await db.query(`insert into barrier.client_connections (client_id, software, secret_enc, status) values ($1, 'Jobber', $2, 'untested')
    on conflict (client_id) do update set software = 'Jobber', secret_enc = $2, status = 'untested', updated_at = now()`, [c.id, pending]);
  return { status: 302, location: authorizeUrl({ clientId: env.JOBBER_CLIENT_ID, redirectUri: redirectUri(env), state, challenge }) };
}

async function callback(db, query, { env = process.env, fetchImpl = fetch, notify, ghl, enqueue } = {}) {
  const state = String(query.get('state') || '');
  const clientId = Number(state.split('.')[0]);
  if (query.get('error')) return { status: 400, html: page('Jobber wasn\'t connected', `<p>Jobber said: ${String(query.get('error_description') || query.get('error')).replace(/[<>&"]/g, '')}.</p><p>You can try the link again any time.</p>`) };
  const row = clientId ? (await db.query('select * from barrier.client_connections where client_id = $1', [clientId])).rows[0] : null;
  let pending = null;
  try { pending = row && JSON.parse(decrypt(row.secret_enc)).pending; } catch { /* not a pending row */ }
  const fresh = pending && pending.state === state && Date.now() - pending.at < 3600000;
  if (!fresh || !query.get('code')) return { status: 400, html: page('This link expired', '<p>Open your Connect Jobber link again to start over.</p>') };
  const c = (await db.query('select * from barrier.clients where id = $1', [clientId])).rows[0];
  if (c.check_only) return checkOnly(db, c, query, pending, { env, fetchImpl, notify });
  let secret;
  try {
    secret = await exchangeCode({ clientId: env.JOBBER_CLIENT_ID, clientSecret: env.JOBBER_CLIENT_SECRET, code: query.get('code'), redirectUri: redirectUri(env), verifier: pending.verifier }, fetchImpl);
  } catch (e) {
    await notify('onboarding', `${c.company}: Jobber connection failed at the token step: ${e.message.slice(0, 150)}`);
    return { status: 502, html: page('Jobber wasn\'t connected', '<p>Something went wrong on our side. Digital Blitz has been told and will follow up.</p>') };
  }
  const save = (s) => db.query(`update barrier.client_connections set secret_enc = $2, updated_at = now() where client_id = $1`, [clientId, encrypt(JSON.stringify(s))]);
  await save(secret);
  let account = null, status = 'Connected', reason = null;
  try { account = await jobber(secret, fetchImpl, { env, onTokens: save }).test(); } catch (e) { status = 'Failed'; reason = e.message.slice(0, 150); }
  await db.query(`update barrier.client_connections set status = $2, updated_at = now() where client_id = $1`, [clientId, status === 'Connected' ? 'connected' : 'failed']);
  await ghl.setFieldsByName(c.ghl_contact_id, { 'Barrier - Software Status': status });
  await ghl.addTags(c.ghl_contact_id, ['barrier-software-update']);
  if (status === 'Connected') {
    await notify('onboarding', `${c.company} connected Jobber${account ? ` (${account})` : ''}. Review requests and the booked tag will run from it.`);
    if (enqueue) await enqueue({ type: 'software_sync', clientId, dedupeKey: `${clientId}:jobber-first-sync` });
    return { status: 200, html: page('Jobber is connected', `<p>Thanks! Blitz Barrier can now see your completed jobs${account ? ` in ${String(account).replace(/[<>&"]/g, '')}` : ''}, so review requests go out after each visit.</p><p>You can close this page.</p>`) };
  }
  await notify('onboarding', `${c.company}: Jobber approved, but the test call failed: ${reason}`);
  return { status: 502, html: page('Almost there', '<p>Jobber approved the connection, but our test didn\'t go through. Digital Blitz has been told and will follow up.</p>') };
}

// Check-only connection (DECISIONS.md, Jobber): for a Jobber account that is not a Barrier client yet. Reads only and
// reports to Slack. It never touches GHL, creates no contacts, queues no sync, and the scheduler skips it.
async function checkOnly(db, c, query, pending, { env, fetchImpl, notify }) {
  let secret;
  try {
    secret = await exchangeCode({ clientId: env.JOBBER_CLIENT_ID, clientSecret: env.JOBBER_CLIENT_SECRET, code: query.get('code'), redirectUri: redirectUri(env), verifier: pending.verifier }, fetchImpl);
  } catch (e) {
    await notify('onboarding', `Jobber check (${c.company}) failed at the token step: ${e.message.slice(0, 150)}`);
    return { status: 502, html: page('Jobber wasn\'t connected', '<p>The token step failed. Claude has the details in Slack.</p>') };
  }
  await db.query(`update barrier.client_connections set secret_enc = $2, updated_at = now() where client_id = $1`, [c.id, encrypt(JSON.stringify(secret))]);
  const ok = await checkReport(db, c, secret, { env, fetchImpl, notify });
  return { status: 200, html: page(ok ? 'Jobber check done' : 'Jobber check had errors', '<p>The results are in #barrier-onboarding. Nothing was sent to anyone.</p><p>You can close this page.</p>') };
}

// Reads with saved tokens and posts what it found (also run later by the jobber_check job).
async function checkReport(db, c, secret, { env = process.env, fetchImpl = fetch, notify }) {
  const save = (s) => db.query(`update barrier.client_connections set secret_enc = $2, updated_at = now() where client_id = $1`, [c.id, encrypt(JSON.stringify(s))]);
  await save(secret);
  const api = jobber(secret, fetchImpl, { env, onTokens: save });
  const now = Date.now();
  const lines = [`Jobber check for ${c.company} (read only, nothing sent or created):`];
  const step = async (label, fn) => { try { return await fn(); } catch (e) { lines.push(`${label}: FAILED, ${e.message.slice(0, 200)}`); return null; } };
  const account = await step('Account', () => api.test());
  if (account) lines.push(`Account: ${account}`);
  const done = await step('Finished visits', () => api.finishedJobs(new Date(now - 30 * 86400000)));
  const booked = await step('Booked visits', () => api.bookedJobs(new Date(now)));
  const past = await step('Past customers', () => api.pastCustomers(new Date(now - 365 * 86400000), new Date(now)));
  const show = (j) => `${j.firstName || '?'} ${j.lastName ? j.lastName[0] + '.' : ''} | ${j.at || j.lastJobAt || ''} | tech: ${j.tech || 'none'} | phone: ${j.phone ? 'yes' : 'no'} | email: ${j.email ? 'yes' : 'no'}`;
  if (done) { lines.push(`Finished visits, last 30 days: ${done.length}`); done.slice(0, 3).forEach((j) => lines.push(`  ${show(j)}`)); }
  if (booked) lines.push(`Booked visits from today: ${booked.length}`);
  if (past) { lines.push(`Past customers (no visit in 12 months, residential): ${past.length}`); past.slice(0, 3).forEach((j) => lines.push(`  ${show(j)}`)); }
  const ok = Boolean(account && done && booked && past);
  await db.query(`update barrier.client_connections set status = $2, updated_at = now() where client_id = $1`, [c.id, ok ? 'connected' : 'failed']);
  await notify('onboarding', lines.join('\n'));
  return ok;
}

module.exports = { connect, callback, checkSigned, checkReport };
