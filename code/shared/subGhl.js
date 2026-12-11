// Calls into a client's own GHL sub-account with that sub-account's Private Integration token
// (stored encrypted in barrier.clients.ghl_location_token_enc via the client/ghl-token route).
// Scopes the token needs: Social Planner (post write, account read), Users (read), Contacts (read/write), Custom Fields (read).

const { decrypt } = require('./secrets');
const { NeedsSetup } = require('./queue');

const BASE = 'https://services.leadconnectorhq.com';
// Tags the template's lead workflows (L1, L3) add once per real lead.
const LEAD_TAGS = ['barrier-lead-form', 'barrier-lead-chat', 'barrier-lead-fb', 'barrier-lead-ig'];

class SubGhl {
  constructor({ locationId, token, fetchImpl = fetch }) {
    this.locationId = locationId;
    this.token = token;
    this.fetch = fetchImpl;
  }

  // Prefers the agency app (a fresh token for any sub-account); falls back to a stored per-sub-account token.
  static async forClient(c, { fetchImpl, db } = {}) {
    if (!c.ghl_location_id) throw new NeedsSetup(`${c.company} has no GHL sub-account yet; the create_subaccount job makes it once the agency app is installed.`);
    if (db) {
      const agency = require('./agency');
      if (await agency.agencyToken(db).catch(() => null)) {
        return new SubGhl({ locationId: c.ghl_location_id, token: await agency.locationToken(db, c.ghl_location_id, { fetchImpl }), fetchImpl });
      }
    }
    if (!c.ghl_location_token_enc) throw new NeedsSetup('the Barrier Bot GHL app is not installed on the agency yet (Grok setup doc, Part 3).');
    return new SubGhl({ locationId: c.ghl_location_id, token: decrypt(c.ghl_location_token_enc), fetchImpl });
  }

  async call(method, path, body, version = '2021-07-28') {
    const res = await this.fetch(`${BASE}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.token}`, Version: version, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000),
    });
    const text = await res.text();
    if (res.status === 401 || res.status === 403) throw new NeedsSetup(`the sub-account token was refused (HTTP ${res.status}). Make a new token with the right scopes and submit it again.`);
    if (!res.ok) throw new Error(`GHL sub-account ${method} ${path.split('?')[0]}: HTTP ${res.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : {};
  }

  // The client's Google Business Profile account in the Social Planner.
  async googleAccount() {
    let r;
    try { r = await this.call('GET', `/social-media-posting/oauth/${this.locationId}/accounts`, null, '2023-02-21'); }
    catch (e) { if (e instanceof NeedsSetup) throw e; r = await this.call('GET', `/social-media-posting/${this.locationId}/accounts`, null, '2023-02-21'); }
    const list = r.results?.accounts || r.accounts || r.results || [];
    const g = (Array.isArray(list) ? list : []).find((a) => /google|gmb|gbp/i.test(String(a.platform || a.type || '')) && !a.isExpired && a.deleted !== true);
    if (!g) throw new NeedsSetup('Google Business Profile is not connected in the client\'s Social Planner yet (a Grok task covers it).');
    return g;
  }

  // A user to post as (required by GHL for posts to OAuth channels).
  async userId() {
    if (this._userId) return this._userId;
    const r = await this.call('GET', `/users/?locationId=${this.locationId}`);
    const users = r.users || [];
    const pick = users.find((u) => /digitalblitzpro\.com$/i.test(u.email || '')) || users.find((u) => (u.roles?.role || u.role) === 'admin') || users[0];
    if (!pick) throw new NeedsSetup('the sub-account has no users to post as.');
    this._userId = pick.id;
    return pick.id;
  }

  // Adds or updates a customer in the client's sub-account and tags them (review-eligible starts the review ask).
  // Tags are added in a second call: an upsert that carries tags can replace the contact's existing ones
  // (reviewed, review-do-not-ask, lead tags), so it never sends them.
  async upsertContact({ firstName, lastName, phone, email, tags = [], source = 'Blitz Barrier' }) {
    const r = await this.call('POST', '/contacts/upsert', {
      locationId: this.locationId, firstName: firstName || undefined, lastName: lastName || undefined,
      phone: phone || undefined, email: email || undefined, source,
    });
    const id = r.contact?.id || r.id || null;
    if (id && tags.length) await this.addTags(id, tags);
    return id;
  }

  // Recent leads (any lead tag, added in the last `days` days) that aren't marked booked yet. One search per tag.
  async openLeads(days = 14, now = new Date()) {
    const after = new Date(now.getTime() - days * 86400000).toISOString();
    const out = new Map();
    for (const tag of LEAD_TAGS) {
      const r = await this.call('POST', '/contacts/search', { locationId: this.locationId, pageLimit: 100,
        filters: [{ field: 'tags', operator: 'contains', value: [tag] }, { field: 'dateAdded', operator: 'range', value: { gt: after } }] });
      for (const ct of r.contacts || []) {
        const tags = (ct.tags || []).map((t) => String(t).toLowerCase());
        if (!tags.includes('barrier-booked')) out.set(ct.id, { id: ct.id, phone: ct.phone || '', email: ct.email || '' });
      }
    }
    return [...out.values()];
  }

  // A text to one contact in this sub-account, from its own number.
  async sendSms(contactId, message) {
    return this.call('POST', '/conversations/messages', { type: 'SMS', contactId, message });
  }

  // How many contacts carry ALL of these tags (e.g. barrier-reactivation + barrier-sms-opted-out).
  async countTagged(tags) {
    const r = await this.call('POST', '/contacts/search', { locationId: this.locationId, pageLimit: 1,
      filters: tags.map((t) => ({ field: 'tags', operator: 'contains', value: [t] })) });
    const n = Number(r.total ?? r.meta?.total);
    if (!Number.isFinite(n)) throw new Error('GHL contact search gave no total');
    return n;
  }

  async addTags(contactId, tags) {
    return this.call('POST', `/contacts/${contactId}/tags`, { tags });
  }

  // The template's location-wide values ({{custom_values.company_name}} etc.). Fills only blank ones, so a value
  // someone set by hand is never overwritten. Returns { set: [...names], missing: [...names that exist but stayed blank] }.
  // force: names the bot owns, rewritten whenever they differ (e.g. Past Customer Offer).
  async fillCustomValues(values, { force = [] } = {}) {
    const r = await this.call('GET', `/locations/${this.locationId}/customValues`);
    const list = r.customValues || [];
    const keyOf = (v) => String(v.fieldKey || '').replace(/[{}\s]/g, '').replace(/^custom_values\./, '');
    const set = [], missing = [];
    for (const [name, value] of Object.entries(values)) {
      const key = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_');
      const cur = list.find((v) => keyOf(v) === key) || list.find((v) => String(v.name).trim().toLowerCase() === name.trim().toLowerCase());
      if (!cur) throw new NeedsSetup(`custom value "${name}" is missing from the sub-account. Add it to the BARRIER Template sub-account and update the snapshot.`);
      if (String(cur.value || '').trim() && !(force.includes(name) && value && cur.value !== value)) continue;
      if (!value) { missing.push(name); continue; }
      await this.call('PUT', `/locations/${this.locationId}/customValues/${cur.id}`, { name: cur.name, value });
      set.push(name);
    }
    return { set, missing };
  }

  async schedulePost({ accountId, text, imageUrl, when, phone }) {
    const media = imageUrl ? [{ url: imageUrl, type: /\.png(\?|$)/i.test(imageUrl) ? 'image/png' : 'image/jpeg' }] : [];
    const r = await this.call('POST', `/social-media-posting/${this.locationId}/posts`, {
      accountIds: [accountId], summary: text, media, type: 'post', status: 'scheduled',
      scheduleDate: new Date(when).toISOString(), userId: await this.userId(),
      gmbPostDetails: { gmbEventType: 'STANDARD', actionType: phone ? 'call' : 'none' },
    }, '2023-02-21');
    return r.results?.post?._id || r.results?._id || r.post?._id || r.id || r._id || null;
  }
}

module.exports = { SubGhl, LEAD_TAGS };
