// What each GHL webhook path does. Every route: save the event, update the client, queue the work.
// Routes never do slow work themselves; the worker runs the jobs. GHL gets its answer in milliseconds.

const { parseGhlWebhook } = require('./shared/ghlPayload');
const { enqueue } = require('./shared/queue');
const { encrypt } = require('./shared/secrets');

const COLS = new Set(['company', 'owner_name', 'phone', 'email', 'website', 'website_platform', 'gbp_url', 'registered_city',
  'service_cities', 'services_offered', 'growth_services', 'job_software', 'has_phone_system', 'competitors', 'brand_voice',
  'guarantees', 'approved_safety_wording', 'review_requests_now', 'review_tool_name', 'ask_commercial', 'legal_name', 'ein',
  'business_type', 'street_address', 'city', 'state', 'postal_code', 'start_date', 'status', 'plan', 'humor', 'past_customer_offer']);

// Statuses only move forward through onboarding; pause and cancel can happen any time.
const ORDER = ['prospect', 'purchased', 'onboarded', 'active'];

async function upsertClient(db, contactId, fields, raw) {
  const cols = Object.keys(fields).filter((c) => COLS.has(c));
  const names = ['ghl_contact_id', ...cols, 'raw_fields'];
  const vals = [contactId, ...cols.map((c) => fields[c]), JSON.stringify(raw || {})];
  const sets = cols.map((c) => c === 'status'
    ? `status = case when array_position($${names.length + 1}::text[], excluded.status) > coalesce(array_position($${names.length + 1}::text[], barrier.clients.status), 0)
         or excluded.status in ('paused','cancelled') then excluded.status else barrier.clients.status end`
    : `${c} = excluded.${c}`);
  sets.push('raw_fields = barrier.clients.raw_fields || excluded.raw_fields', 'updated_at = now()');
  const r = await db.query(
    `insert into barrier.clients (${names.join(', ')}) values (${names.map((_, i) => `$${i + 1}`).join(', ')})
     on conflict (ghl_contact_id) do update set ${sets.join(', ')} returning id, status`,
    cols.includes('status') ? [...vals, ORDER] : vals);
  await fillRegisteredCity(db, r.rows[0].id);
  return r.rows[0];
}

// Paying = C1 (purchase) reached the bot for this contact: it has a plan, or a status past purchase.
async function isPaying(db, contactId) {
  const r = await db.query(`select 1 from barrier.clients where ghl_contact_id = $1
    and (plan is not null or status in ('purchased','onboarded','active','paused'))`, [contactId]);
  return r.rows.length > 0;
}

async function notPaying(what, parsed, notify = require('./shared/alert').alert) {
  const who = [parsed.raw.full_name || parsed.raw.first_name, parsed.raw.company_name].filter(Boolean).join(' / ') || parsed.contactId;
  await notify('onboarding', `Ignored a Barrier ${what} from ${who}: no purchase on file, so no sub-account or work was started.`);
  return { ignored: 'no purchase on file' };
}

// The territory is "Barrier - Registered City" (from the scan form). A client who bought without a scan only has the
// address city: copy it over, here and in GHL, so city alerts and the city-conflict check never see a blank.
async function fillRegisteredCity(db, clientId, { ghl } = {}) {
  const r = await db.query(`update barrier.clients set registered_city = city, updated_at = now()
    where id = $1 and coalesce(trim(registered_city), '') = '' and coalesce(trim(city), '') <> '' returning ghl_contact_id, registered_city`, [clientId]);
  const row = r.rows[0];
  if (!row) return null;
  Promise.resolve().then(() => (ghl || new (require('./shared/ghl').Ghl)()).setFieldsByName(row.ghl_contact_id, { 'Barrier - Registered City': row.registered_city }))
    .catch((e) => console.error('[registered city]', e.message));
  return row.registered_city;
}

async function saveEvent(db, path, contactId, locationId, body) {
  const r = await db.query(
    `insert into barrier.events (path, ghl_contact_id, ghl_location_id, payload) values ($1, $2, $3, $4) returning id`,
    [path, contactId, locationId, JSON.stringify(body || {})]);
  return r.rows[0].id;
}

function planFromTags(body) {
  const tags = String((body && body.tags) || '').toLowerCase();
  if (tags.includes('barrier-rebuild')) return 'new_website';
  if (tags.includes('barrier-ads-rate')) return 'ads_rate';
  return 'standard';
}

const KPI_EVENTS = new Set(['form_lead', 'chat_lead', 'facebook_lead', 'instagram_lead', 'inbound_call', 'review']);

// path -> async (ctx) => result. ctx: { db, body, parsed, eventId }
const ROUTES = {
  // S4: a prospect asked for a Territory Scan.
  'territory-scan': async ({ db, parsed, eventId }) => {
    const c = await upsertClient(db, parsed.contactId, { ...parsed.fields, status: 'prospect' }, parsed.raw);
    await enqueue(db, { type: 'territory_scan', clientId: c.id, eventId, dedupeKey: parsed.contactId });
    return { clientId: c.id };
  },
  // v4 nurture, Path A: S1 asks the bot to scan a contact it has a company, city and state for (no form needed).
  // Contacts Grok marked closed, not pest control or unsure are never scanned.
  'nurture-scan': async ({ db, parsed, eventId }) => {
    const tags = String(parsed.raw.tags || '').toLowerCase();
    if (/barrier-data-(closed|not-pest|unsure)/.test(tags)) return { skipped: 'contact marked by the data check' };
    const c = await upsertClient(db, parsed.contactId, { ...parsed.fields, status: 'prospect' }, parsed.raw);
    await enqueue(db, { type: 'nurture_scan', clientId: c.id, eventId, dedupeKey: parsed.contactId });
    return { clientId: c.id };
  },
  // v4 nurture, week 9: scan again and say what changed.
  'nurture-rescan': async ({ db, parsed, eventId }) => {
    const c = await upsertClient(db, parsed.contactId, { ...parsed.fields, status: 'prospect' }, parsed.raw);
    await enqueue(db, { type: 'territory_rescan', clientId: c.id, eventId, dedupeKey: parsed.contactId });
    return { clientId: c.id };
  },
  // C1: paid. Start the baseline audit so it's ready before the kickoff call.
  'client/create': async ({ db, body, parsed, eventId }) => {
    const c = await upsertClient(db, parsed.contactId, { ...parsed.fields, status: 'purchased', plan: planFromTags(body) }, parsed.raw);
    await enqueue(db, { type: 'baseline_audit', clientId: c.id, eventId, dedupeKey: parsed.contactId });
    await enqueue(db, { type: 'city_conflict_check', clientId: c.id, eventId, dedupeKey: `${parsed.contactId}:create` });
    await enqueue(db, { type: 'set_term', clientId: c.id, eventId, dedupeKey: parsed.contactId });
    await enqueue(db, { type: 'founding_check', clientId: c.id, eventId, dedupeKey: parsed.contactId });
    if (parsed.raw['Barrier - Referred By']) await enqueue(db, { type: 'referral', clientId: c.id, eventId, dedupeKey: parsed.contactId });
    return { clientId: c.id };
  },
  // C3: onboarding form in. Now there is an EIN, so the client's GHL sub-account can be made.
  'client/update': async ({ db, parsed, eventId }) => {
    // Only a paying client gets a sub-account. A form from anyone else (a test, a shared link) is logged and flagged.
    if (!(await isPaying(db, parsed.contactId))) return notPaying('onboarding form', parsed);
    const c = await upsertClient(db, parsed.contactId, { ...parsed.fields, status: 'onboarded' }, parsed.raw);
    await enqueue(db, { type: 'create_subaccount', clientId: c.id, eventId, dedupeKey: parsed.contactId });
    await enqueue(db, { type: 'access_check', clientId: c.id, eventId, dedupeKey: parsed.contactId });
    await enqueue(db, { type: 'city_conflict_check', clientId: c.id, eventId, dedupeKey: `${parsed.contactId}:update` });
    return { clientId: c.id };
  },
  // C5b: kickoff call done. Month 1 starts.
  'client/activate': async ({ db, parsed, eventId }) => {
    if (!(await isPaying(db, parsed.contactId))) return notPaying('kickoff marked done', parsed);
    const c = await upsertClient(db, parsed.contactId, { status: 'active' }, parsed.raw);
    await db.query('update barrier.clients set activated_at = coalesce(activated_at, now()) where id = $1', [c.id]);
    await enqueue(db, { type: 'start_month1', clientId: c.id, eventId, dedupeKey: parsed.contactId });
    return { clientId: c.id };
  },
  'client/pause': async ({ db, parsed }) => {
    const c = await upsertClient(db, parsed.contactId, { status: 'paused' }, parsed.raw);
    return { clientId: c.id };
  },
  // C8b: a paused client's payment went through. Back to active.
  'client/resume': async ({ db, parsed, eventId }) => {
    const c = await upsertClient(db, parsed.contactId, { status: 'active' }, parsed.raw);
    await enqueue(db, { type: 'resume', clientId: c.id, eventId, dedupeKey: parsed.contactId });
    return { clientId: c.id };
  },
  'client/offboard': async ({ db, parsed, eventId }) => {
    const c = await upsertClient(db, parsed.contactId, { status: 'cancelled' }, parsed.raw);
    await enqueue(db, { type: 'offboard', clientId: c.id, eventId, dedupeKey: parsed.contactId });
    return { clientId: c.id };
  },
  // C12: software API key from the Software Connect form. Encrypted before it touches the database.
  'client/software': async ({ db, parsed, eventId, original }) => {
    const c = await upsertClient(db, parsed.contactId, {}, {});
    const f = parseGhlWebhook(original).raw; // the keys themselves are only in the unredacted body
    const software = f['Barrier - Job Software'] || 'Other';
    const secret = JSON.stringify({ key: f['Barrier - Software API Key'] || null, token: f['Barrier - Software API Token'] || null,
      subdomain: f['Barrier - Software Subdomain'] || null });
    await db.query(
      `insert into barrier.client_connections (client_id, software, secret_enc, status) values ($1, $2, $3, 'untested')
       on conflict (client_id) do update set software = excluded.software, secret_enc = excluded.secret_enc, status = 'untested', updated_at = now()`,
      [c.id, software, encrypt(secret)]);
    await enqueue(db, { type: 'software_test', clientId: c.id, eventId, dedupeKey: parsed.contactId });
    return { clientId: c.id, software };
  },
  // Sub-account token form (Kenny or Grok fills it after making the client's sub-account). Encrypted before saving.
  // Also finishes a waiting create_subaccount job, so a sub-account made by hand never gets made twice.
  'client/ghl-token': async ({ db, parsed, original }) => {
    const c = await upsertClient(db, parsed.contactId, {}, {});
    const f = parseGhlWebhook(original).raw;
    const locationId = String(f['Barrier - Subaccount ID'] || '').trim();
    const token = String(f['Barrier - Subaccount Token'] || '').trim();
    if (!/^[A-Za-z0-9]{10,40}$/.test(locationId) || token.length < 20) return { error: 'missing sub-account id or token' };
    await db.query('update barrier.clients set ghl_location_id = $2, ghl_location_token_enc = $3, updated_at = now() where id = $1', [c.id, locationId, encrypt(token)]);
    await db.query(`update barrier.jobs set status = 'done', finished_at = now(), result = '{"exists":"set by form"}'::jsonb
      where client_id = $1 and type = 'create_subaccount' and status = 'pending'`, [c.id]);
    // Release any month's work that was waiting on this token.
    await db.query(`update barrier.jobs set run_after = now() where client_id = $1 and status = 'pending' and error like 'NEEDS SETUP%'`, [c.id]);
    return { clientId: c.id, locationId };
  },
  // Website login form: WordPress address, username and an Application Password (never the real password).
  'client/website-login': async ({ db, parsed, original }) => {
    const c = await upsertClient(db, parsed.contactId, {}, {});
    const f = parseGhlWebhook(original).raw;
    const login = { url: f['Barrier - Website Login URL'] || null, user: f['Barrier - Website Username'] || null, appPassword: f['Barrier - Website App Password'] || null };
    if (!login.user || !login.appPassword) return { error: 'missing username or application password' };
    await db.query('update barrier.clients set website_login_enc = $2, updated_at = now() where id = $1', [c.id, encrypt(JSON.stringify(login))]);
    await db.query(`update barrier.jobs set run_after = now() where client_id = $1 and type = 'monthly_work' and status = 'pending'`, [c.id]);
    return { clientId: c.id };
  },
  // Client sub-account workflows (template): reviews and photos. Keyed by the sub-account's location id.
  'review/done': async ({ db, parsed, eventId }) => {
    await enqueue(db, { type: 'review_done', eventId, dedupeKey: `${parsed.locationId}:${parsed.contactId}` });
    return {};
  },
  'review/approval': async ({ db, parsed, eventId }) => {
    await enqueue(db, { type: 'review_approval', eventId, dedupeKey: `${parsed.locationId}:${parsed.contactId}:${eventId}` });
    return {};
  },
  'review/do-not-ask': async ({ db, parsed, eventId }) => {
    await enqueue(db, { type: 'review_do_not_ask', eventId, dedupeKey: `${parsed.locationId}:${eventId}` });
    return {};
  },
  // Lead tracking (template workflow "A2 Lead Tracking to Bot"): one call per new lead, inbound call or review.
  // The event row itself is the record (path 'kpi/event', the sub-account's location id, customData.event);
  // reports and the first-win check count from barrier.events. Rules: DECISIONS.md (Client sub-account).
  'kpi/event': async ({ parsed }) => {
    const ev = String((parsed.raw && parsed.raw.event) || '').trim();
    if (!KPI_EVENTS.has(ev)) return { ignored: `unknown event "${ev.slice(0, 40)}"` };
    if (!parsed.locationId) return { ignored: 'no location id' };
    return { event: ev };
  },
  // Digital Blitz account form "Past Customer Upload": the client's customer export (CSV) for reactivation.
  'client/customer-export': async ({ db, parsed, eventId }) => {
    if (!(await isPaying(db, parsed.contactId))) return notPaying('customer export', parsed);
    const c = (await db.query('select id from barrier.clients where ghl_contact_id = $1', [parsed.contactId])).rows[0];
    // clientId lets a finished Grok task (offer, A2P) wake this job right away.
    await enqueue(db, { type: 'customer_export', clientId: c ? c.id : null, eventId, dedupeKey: `${parsed.contactId}:${eventId}` });
    return {};
  },
  // Template workflow "R6 Tech Review Text": a tech texted R + a customer's number.
  'tech-review': async ({ db, parsed, eventId }) => {
    await enqueue(db, { type: 'tech_review', eventId, dedupeKey: `${parsed.locationId}:${eventId}` });
    return {};
  },
  photo: async ({ db, eventId }) => {
    await enqueue(db, { type: 'photo_intake', eventId, dedupeKey: String(eventId) });
    return {};
  },
};

// GHL sends EVERY custom field on the contact, including fields from Kenny's other offers (logins, passwords,
// license photos). Only standard contact fields, "Barrier - " fields, customData and workflow info are kept.
// Software API keys are never kept in plain text, not even in the event log.
// The job-software login (Barrier - Software Username/Password) goes to Kenny's password manager, never to the bot.
const SECRET_FIELDS = ['Barrier - Software API Key', 'Barrier - Software API Token', 'Barrier - Software Username', 'Barrier - Software Password',
  'Barrier - Subaccount Token', 'Barrier - Website App Password'];
const KEEP = new Set(['contact_id', 'first_name', 'last_name', 'full_name', 'name', 'email', 'phone', 'company_name', 'tags',
  'address1', 'city', 'state', 'postal_code', 'country', 'timezone', 'contact_source', 'contact_type', 'date_created',
  'location', 'workflow', 'customData']);
function redact(body) {
  const copy = {};
  for (const [k, v] of Object.entries(body || {})) if (KEEP.has(k) || k.startsWith('Barrier - ')) copy[k] = v;
  if (copy.customData) copy.customData = { ...copy.customData };
  for (const obj of [copy, copy.customData]) if (obj && typeof obj === 'object') for (const k of SECRET_FIELDS) if (k in obj) obj[k] = '[redacted]';
  return JSON.parse(JSON.stringify(copy));
}

async function handle(db, path, body) {
  const route = ROUTES[path];
  if (!route) {
    // Keep it, so a call we can't place is never lost and can be looked at.
    const clean = redact(body);
    const p0 = parseGhlWebhook(clean);
    const eventId = await saveEvent(db, '_unknown', p0.contactId, p0.locationId, clean);
    return { status: 404, body: { error: 'unknown path', path, eventId } };
  }
  const original = body;
  body = redact(body);
  const parsed = parseGhlWebhook(body);
  const needsContact = !['photo', 'review/do-not-ask', 'kpi/event'].includes(path);
  if (needsContact && !parsed.contactId) return { status: 400, body: { error: 'no contact_id' } };
  const eventId = await saveEvent(db, path, parsed.contactId, parsed.locationId, body);
  const result = await route({ db, body, parsed, eventId, original });
  return { status: 200, body: { ok: true, eventId, ...result } };
}

module.exports = { KPI_EVENTS, fillRegisteredCity, isPaying, handle, ROUTES, upsertClient, planFromTags, redact };
