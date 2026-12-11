// Barrier Bot's one always-on process (Railway): receives GHL webhooks and runs the job worker.
// GHL calls {{custom_values.barrier_bot_url}}/<path>. Kenny sets that custom value to
// https://<railway-app>/hook/<BARRIER_WEBHOOK_SECRET>, so the secret travels in the path and
// GHL's standard Webhook action needs no extra headers.

const http = require('http');
const { offerState } = require('./shared/offer');
const crypto = require('crypto');
const { withDb } = require('./shared/db');
const { handle } = require('./routes');
const { startWorker } = require('./worker');
const { startScheduler } = require('./scheduler');
const { renderScan } = require('./scanPage');
const { renderDash, loadDash, renderWork } = require('./dashPage');
const agency = require('./shared/agency');
const mcp = require('./shared/mcp');
const { renderTasks } = require('./grokPage');
const { markTask } = require('./shared/grokTasks');
const { encrypt } = require('./shared/secrets');
const { cityHolders } = require('./shared/city');

const MAX_BODY = 1024 * 1024;

function secretOk(given) {
  const want = process.env.BARRIER_WEBHOOK_SECRET || '';
  if (want.length < 24) return false; // refuse to run with a weak or missing secret
  const a = Buffer.from(String(given));
  const b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// /hook/<secret>/<path...> -> { secret, path }
// A backslash (raw or encoded) is treated as a slash, in case a GHL step was typed with "\" instead of "/".
function splitUrl(url) {
  let raw = String(url || '');
  try { raw = decodeURIComponent(raw); } catch { /* keep as is */ }
  const clean = raw.replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/^[^/]*?\/hook\//, '/hook/');
  const m = /^\/hook\/([^/?]+)(?:\/([^?]*?))?\/?(?:\?.*)?$/.exec(clean);
  return m ? { secret: m[1].trim(), path: (m[2] || '').trim() } : null;
}

async function checkKeys() {
  const out = {};
  const t = (fn) => fn().then(() => 'ok', (e) => String(e.message || e).replace(/Bearer\s+\S+/g, 'Bearer [hidden]').slice(0, 160));
  out.dataforseo = process.env.DATAFORSEO_LOGIN ? await t(async () => {
    const auth = Buffer.from(`${process.env.DATAFORSEO_LOGIN}:${process.env.DATAFORSEO_PASSWORD}`).toString('base64');
    const r = await fetch('https://api.dataforseo.com/v3/appendix/user_data', { headers: { Authorization: `Basic ${auth}` }, signal: AbortSignal.timeout(20000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.status_code !== 20000) throw new Error(`${r.status} ${j.status_message || ''}`);
    out.dataforseo_balance_usd = j.tasks?.[0]?.result?.[0]?.money?.balance ?? null;
  }) : 'missing';
  out.anthropic = process.env.ANTHROPIC_API_KEY ? await t(async () => {
    const r = await fetch('https://api.anthropic.com/v1/models?limit=1', { headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' }, signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
  }) : 'missing';
  out.jobber_app = process.env.JOBBER_CLIENT_ID && process.env.JOBBER_CLIENT_SECRET ? 'set' : 'missing';
  out.ghl = await t(async () => {
    const { Ghl } = require('./shared/ghl');
    await new Ghl().fieldId('contact.barrier_scan_link');
  });
  out.ghl_via = require('./shared/ghl').via.last;
  out.secrets_key = (process.env.BARRIER_SECRETS_KEY || '').length >= 32 ? 'ok' : 'missing or too short';
  out.webhook_secret = (process.env.BARRIER_WEBHOOK_SECRET || '').length >= 24 ? 'ok' : 'missing or too short';
  return out;
}

// Workflow name -> path, for calls that arrive without a path.
const WORKFLOW_PATHS = [
  [/\bS4\b|territory scan/i, 'territory-scan'],
  [/\bC12\b|software connect/i, 'client/software'],
  [/sub-?account token/i, 'client/ghl-token'],
  [/website login/i, 'client/website-login'],
  [/past customer upload|customer export/i, 'client/customer-export'],
  [/\bC1\b|purchase/i, 'client/create'],
  [/\bC3\b|onboarding submitted/i, 'client/update'],
  [/\bC5b\b|kickoff outcome/i, 'client/activate'],
  [/\bC8b\b|payment recovered/i, 'client/resume'],
  [/\bC8\b|payment failed/i, 'client/pause'],
  [/\bC9\b|cancelled/i, 'client/offboard'],
  [/review done/i, 'review/done'],
  [/negative review/i, 'review/approval'],
  [/do not ask/i, 'review/do-not-ask'],
  [/tech photo/i, 'photo'],
  [/tech review/i, 'tech-review'],
  [/lead tracking/i, 'kpi/event'],
];
function pathFromWorkflow(body) {
  const name = String((body && body.workflow && body.workflow.name) || (body && body.customData && body.customData.workflow) || '');
  const hit = WORKFLOW_PATHS.find(([re]) => re.test(name));
  return hit ? hit[1] : null;
}

// Shows the shape of a URL without the secret: /hook/<40 chars>/territory-scan
function maskUrl(url) {
  return String(url || '').replace(/(hook(?:\/|%2f))([^/\\%?]{6,})/i, (_, a, sec) => `${a}<${sec.length} chars>`).slice(0, 200);
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

function readForm(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 100000) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')))));
    req.on('error', reject);
  });
}

function sameSecret(given, expected) {
  if (!expected || expected.length < 24 || !given) return false;
  const a = Buffer.from(String(given)); const b = Buffer.from(String(expected));
  return a.length === b.length && require('crypto').timingSafeEqual(a, b);
}

const publicBase = () => (process.env.BARRIER_PUBLIC_URL || 'https://barrier-bot-production.up.railway.app').replace(/\/$/, '');
const page = (res, status, html) => { res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' }); res.end(html); };
const note = (title, text) => `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head><body style="font:17px/1.5 system-ui;max-width:640px;margin:40px auto;padding:0 16px"><h1>${title}</h1><p>${text}</p></body></html>`;

// Agency app install (Grok setup doc, Part 3) and Grok's task page (Part 8).
async function ownerRoutes(req, res, runWithDb) {
  const url = new URL(req.url || '/', 'http://x');
  if (req.method === 'GET' && /^\/oauth\/(app|ghl)\/start$/.test(url.pathname)) {
    const to = agency.startUrl(process.env, url.searchParams.get('version_id'));
    if (!to) { page(res, 500, note('Not ready', 'GHL_CLIENT_ID is not set in Railway yet.')); return true; }
    res.writeHead(302, { Location: to }); res.end(); return true;
  }
  if (req.method === 'GET' && /^\/oauth\/(app|ghl)\/callback$/.test(url.pathname)) {
    const code = url.searchParams.get('code');
    if (!code) { page(res, 400, note('No code', 'GHL did not send an install code. Start again from /oauth/app/start.')); return true; }
    try {
      await runWithDb((db) => agency.finishInstall(db, code));
      page(res, 200, note('Barrier Bot is connected to your agency.', 'You can close this tab.'));
    } catch (e) { page(res, 500, note('Install failed', String(e.message).replace(/[<>&]/g, ''))); }
    return true;
  }
  if (req.method === 'GET' && /^\/oauth\/(app|ghl)\/status$/.test(url.pathname)) {
    try { send(res, 200, await runWithDb((db) => agency.status(db))); } catch (e) { send(res, 500, { connected: false, reason: e.message }); }
    return true;
  }
  // Grok's GHL access to every sub-account (code/shared/grokGhl.js).
  const gg = /^\/grok\/([^/]+)\/ghl(\/locations)?\/?$/.exec(url.pathname);
  if (gg) {
    if (!sameSecret(gg[1], process.env.GROK_TASKS_SECRET)) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return true; }
    const grokGhl = require('./shared/grokGhl');
    try {
      if (req.method === 'GET' && !gg[2]) {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
        res.end(grokGhl.HELP(`${publicBase()}/grok/${gg[1]}`)); return true;
      }
      if (req.method === 'GET' && gg[2]) { const out = await runWithDb((db) => grokGhl.locations(db)); send(res, out.status, out.body); return true; }
      if (req.method === 'POST' && !gg[2]) {
        let body; try { body = await readJson(req); } catch { send(res, 400, { error: 'bad json' }); return true; }
        const out = await runWithDb((db) => grokGhl.call(db, body || {}));
        send(res, out.status, out.body); return true;
      }
    } catch (e) { console.error('[grok ghl]', e.message); send(res, 500, { error: String(e.message).slice(0, 300) }); return true; }
    res.writeHead(405); res.end(); return true;
  }
  const g = /^\/grok\/([^/]+)(?:\/task\/(\d+)\/(done|cant))?\/?$/.exec(url.pathname);
  if (!g) return false;
  if (!sameSecret(g[1], process.env.GROK_TASKS_SECRET)) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return true; }
  const base = `/grok/${g[1]}`;
  try {
    if (req.method === 'GET' && !g[2]) {
      const tasks = await runWithDb(async (db) => (await db.query(`select * from barrier.grok_tasks where status = 'open' order by created_at`)).rows);
      page(res, 200, renderTasks(tasks, base)); return true;
    }
    if (req.method === 'POST' && g[2]) {
      const form = await readForm(req);
      await runWithDb(async (db) => {
        const id = Number(g[2]);
        const t = (await db.query('select * from barrier.grok_tasks where id = $1', [id])).rows[0];
        if (!t) return;
        if (g[3] === 'done' && t.data && t.data.form === 'wordpress') {
          if (!form.wp_user || !form.wp_app_password) throw new Error('username and application password are both needed');
          await db.query(`update barrier.clients set website_login_enc = $2, website_access = 'wordpress', updated_at = now() where id = $1`,
            [t.client_id, encrypt(JSON.stringify({ url: form.wp_url || null, user: form.wp_user.trim(), appPassword: form.wp_app_password.trim() }))]);
        }
        if (g[3] === 'done' && t.kind === 'publish_pages') {
          for (const wid of t.data.workIds || []) {
            const live = String(form[`url_${wid}`] || '').trim();
            await db.query(`update barrier.work_items set status = 'published', published_at = now(),
              body = case when $2 <> '' then body || jsonb_build_object('url', $2::text) else body end, updated_at = now() where id = $1`, [wid, /^https?:\/\//.test(live) ? live : '']);
          }
        }
        if (g[3] === 'done' && /^website_/.test(t.kind) && t.kind !== 'website_web_person') {
          await db.query(`update barrier.clients set website_access = coalesce(website_access, 'grok'), updated_at = now() where id = $1`, [t.client_id]);
        }
        await markTask(db, id, { status: g[3], note: form.note });
      });
      res.writeHead(303, { Location: base }); res.end(); return true;
    }
  } catch (e) { page(res, 400, note('That didn\'t work', String(e.message).replace(/[<>&]/g, ''))); return true; }
  res.writeHead(405); res.end(); return true;
}

function createServer({ runWithDb = withDb } = {}) {
  return http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/health') return send(res, 200, { ok: true });
    // City check for the sales page: is this city still open? (One pest company per city.)
    const cityMatch = req.method === 'GET' && /^\/city-check\?/.exec(req.url || '');
    if (cityMatch) {
      const city = new URL(req.url, 'http://x').searchParams.get('city') || '';
      try {
        const holders = await runWithDb((db) => cityHolders(db, city));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ city: city.slice(0, 60), available: !(holders && holders.length) }));
      } catch (e) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        return res.end(JSON.stringify({ city: city.slice(0, 60), available: true, unchecked: true }));
      }
    }
    // The live offer for the sales page: founding spots left, or the $199 first month.
    if (req.method === 'GET' && /^\/offer\/?(\?.*)?$/.test(req.url || '')) {
      const o = await runWithDb((db) => offerState(db)).catch(() => null);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(o || { founding: false, unchecked: true, line: '$199 for your first month' }));
    }
    // A prospect's Territory Scan page.
    const scanMatch = req.method === 'GET' && /^\/scan\/([A-Za-z0-9_-]{10,40})\/?(?:\?.*)?$/.exec(req.url || '');
    if (scanMatch) {
      try {
        const r = await runWithDb((db) => db.query('select data from barrier.scans where token = $1', [scanMatch[1]]));
        const row = r && r.rows[0];
        if (!row) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Scan not found'); }
        const offer = await runWithDb((db) => offerState(db)).catch(() => null);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, max-age=60', 'X-Robots-Tag': 'noindex' });
        const example = /[?&]example=1\b/.test(req.url || '');
        return res.end(renderScan(row.data, offer, { example }));
      } catch (e) {
        console.error('[scan page]', e.message);
        res.writeHead(500, { 'Content-Type': 'text/plain' }); return res.end('Something went wrong loading this scan.');
      }
    }
    // Grok's "Blitz Barrier Bot" connector (code/shared/mcp.js).
    if (/^\/mcp\/?(\?.*)?$/.test(req.url || '')) {
      if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); return res.end(); }
      if (!mcp.keyOk(req.headers.authorization)) return send(res, 401, { error: 'unauthorized' });
      let body;
      try { body = await readJson(req); } catch { return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
      try {
        const out = await runWithDb((db) => mcp.handleHttp(db, body));
        if (!out) return send(res, 503, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'no database configured' } });
        if (out.status === 202) { res.writeHead(202); return res.end(); }
        return send(res, 200, out.body);
      } catch (e) {
        console.error('[mcp]', e.message);
        return send(res, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } });
      }
    }
    // A client's private dashboard, and previews of pages written for them.
    if (/^\/(oauth|grok)\//.test(req.url || '') && await ownerRoutes(req, res, runWithDb)) return;
    if (req.method === 'GET' && /^\/dash\/example\/?(\?.*)?$/.test(req.url || '')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=600', 'X-Robots-Tag': 'noindex' });
      return res.end(require('./exampleDash').renderExampleDash());
    }
    const dashMatch = req.method === 'GET' && /^\/(dash|work)\/([A-Za-z0-9_-]{10,40})\/?(?:\?.*)?$/.exec(req.url || '');
    if (dashMatch) {
      try {
        const html = await runWithDb(async (db) => {
          if (dashMatch[1] === 'dash') { const v = await loadDash(db, dashMatch[2]); return v && renderDash(v); }
          const r = await db.query(`select w.*, c.company from barrier.work_items w join barrier.clients c on c.id = w.client_id where w.token = $1`, [dashMatch[2]]);
          return r.rows[0] ? renderWork(r.rows[0], { company: r.rows[0].company }) : null;
        });
        if (!html) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, max-age=300', 'X-Robots-Tag': 'noindex' });
        return res.end(html);
      } catch (e) {
        console.error('[dash page]', e.message);
        res.writeHead(500, { 'Content-Type': 'text/plain' }); return res.end('Something went wrong loading this page.');
      }
    }
    // Jobber connect flow: the client's Connect Jobber link, and Jobber sending them back.
    const jm = req.method === 'GET' && /^\/jobber\/(connect|callback)(\?.*)?$/.exec(req.url || '');
    if (jm) {
      try {
        const jo = require('./jobberOauth');
        const q = new URL(req.url, 'http://x').searchParams;
        const out = await runWithDb((db) => (jm[1] === 'connect' ? jo.connect(db, q) : jo.callback(db, q, {
          notify: require('./shared/alert').alert, ghl: new (require('./shared/ghl').Ghl)(),
          enqueue: (j) => require('./shared/queue').enqueueOnce(db, j),
        })));
        if (!out) return send(res, 503, { error: 'database not configured' });
        if (out.location) { res.writeHead(302, { Location: out.location, 'Cache-Control': 'no-store' }); return res.end(); }
        res.writeHead(out.status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
        return res.end(out.html);
      } catch (e) {
        console.error('[jobber]', e.message);
        res.writeHead(500, { 'Content-Type': 'text/plain' }); return res.end('Something went wrong connecting Jobber. Digital Blitz has been told.');
      }
    }
    // Key check: tests each outside service with a free, read-only call. Shows only ok / the error, never a key.
    if (req.method === 'GET' && req.url === '/health/keys') {
      return send(res, 200, await checkKeys());
    }
    // Database check: says whether the bot can reach Supabase and see its tables. Shows no secrets.
    if (req.method === 'GET' && req.url === '/health/db') {
      try {
        const r = await runWithDb((db) => db.query('select count(*)::int as events from barrier.events'));
        if (!r) return send(res, 503, { ok: false, error: 'SUPABASE_DB_URL is not set' });
        return send(res, 200, { ok: true, events: r.rows[0].events });
      } catch (e) {
        return send(res, 500, { ok: false, error: String(e.code || '') + ' ' + String(e.message || '').replace(/postgres(ql)?:\/\/\S+/gi, '[url]').slice(0, 200) });
      }
    }
    const parts = splitUrl(req.url);
    if (req.method !== 'POST' || !parts) {
      // Log what arrived (secret masked) so a wrong GHL step can be diagnosed from Railway's logs.
      if (/hook/i.test(req.url || '')) console.warn(`[404] ${req.method} ${maskUrl(req.url)}`);
      return send(res, 404, { error: 'not found', method: req.method, got: maskUrl(req.url) });
    }
    if (!secretOk(parts.secret)) return send(res, 401, { error: 'unauthorized' });
    let body;
    try { body = await readJson(req); } catch { return send(res, 400, { error: 'bad json' }); }
    // GHL sometimes sends only the Bot URL without the path after it. Every GHL webhook body names its
    // workflow, so the path can be worked out from that instead.
    if (!parts.path) parts.path = pathFromWorkflow(body) || '_unknown';
    try {
      const out = await runWithDb((db) => handle(db, parts.path, body));
      if (!out) return send(res, 503, { error: 'no database configured' });
      return send(res, out.status, out.body);
    } catch (e) {
      console.error(`[hook ${parts.path}]`, e.message);
      return send(res, 500, { error: 'failed' }); // GHL retries on 5xx; the dedupe keys stop double work
    }
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  createServer().listen(port, () => console.log(`Barrier Bot listening on ${port}`));
  startWorker();
  startScheduler(withDb);
}

module.exports = { createServer, splitUrl, secretOk, pathFromWorkflow };
