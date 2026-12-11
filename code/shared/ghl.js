// Writes back to the Digital Blitz GHL account: custom fields and tags on a contact.
// Token: the agency app's token for the Digital Blitz sub-account (shared/agency.js). GHL_LOCATION_TOKEN (a Private
// Integration) is only a fallback, so deleting that key once the app works breaks nothing.

const BASE = 'https://services.leadconnectorhq.com';
const LOCATION_ID = () => process.env.GHL_LOCATION_ID || 'SLKT3cS69kwK14GJePYt';

const via = { last: null };

async function defaultToken() {
  try {
    const { withDb } = require('./db');
    const agency = require('./agency');
    const t = await withDb(async (db) => ((await agency.agencyToken(db)) ? agency.locationToken(db, LOCATION_ID()) : null));
    if (t) { via.last = 'agency app'; return t; }
  } catch (e) {
    if (!process.env.GHL_LOCATION_TOKEN) throw e;
  }
  if (!process.env.GHL_LOCATION_TOKEN) throw new Error('no GHL access: the agency app is not installed and GHL_LOCATION_TOKEN is not set');
  via.last = 'GHL_LOCATION_TOKEN';
  return process.env.GHL_LOCATION_TOKEN;
}

class Ghl {
  constructor({ token = null, fetchImpl = fetch, resolveToken } = {}) {
    this.token = token;
    this.resolveToken = resolveToken || defaultToken;
    this.fetch = fetchImpl;
    this.fieldIds = null;
  }

  async call(method, path, body) {
    const token = this.token || (this.token = await this.resolveToken());
    const res = await this.fetch(`${BASE}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, Version: '2021-07-28', 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`GHL ${method} ${path.split('?')[0]}: HTTP ${res.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : {};
  }

  // fieldKey (contact.barrier_scan_link) -> id, read once per run.
  async fieldId(key) {
    if (!this.fieldIds) {
      const r = await this.call('GET', `/locations/${LOCATION_ID()}/customFields`);
      this.fieldIds = Object.fromEntries((r.customFields || []).map((f) => [f.fieldKey, f.id]));
    }
    const id = this.fieldIds[key];
    if (!id) throw new Error(`GHL custom field ${key} not found`);
    return id;
  }

  // fields: { 'contact.barrier_scan_link': 'https://...' }
  async setFields(contactId, fields) {
    const customFields = [];
    for (const [key, value] of Object.entries(fields)) customFields.push({ id: await this.fieldId(key), field_value: value });
    return this.call('PUT', `/contacts/${contactId}`, { customFields });
  }

  // One custom field's value on a contact, by its name as shown in GHL. null when the field or the value is missing.
  async getFieldByName(contactId, name) {
    const r = await this.call('GET', `/locations/${LOCATION_ID()}/customFields`);
    const f = (r.customFields || []).find((x) => String(x.name).trim().toLowerCase() === name.trim().toLowerCase());
    if (!f) return null;
    const ct = (await this.call('GET', `/contacts/${contactId}`)).contact || {};
    const v = (ct.customFields || ct.customField || []).find((x) => x.id === f.id);
    const val = v && (v.value ?? v.field_value);
    return val === undefined || val === null || String(val).trim() === '' ? null : String(val);
  }

  // Same as setFields, but by the field's name as shown in GHL ("Barrier - Term End"), for fields whose key we don't know.
  async setFieldsByName(contactId, fields) {
    if (!this.fieldsByName) {
      const r = await this.call('GET', `/locations/${LOCATION_ID()}/customFields`);
      this.fieldsByName = Object.fromEntries((r.customFields || []).map((f) => [String(f.name).trim().toLowerCase(), f.id]));
    }
    const customFields = [];
    for (const [name, value] of Object.entries(fields)) {
      const id = this.fieldsByName[name.trim().toLowerCase()];
      if (!id) throw new Error(`GHL custom field "${name}" not found. Create it in GHL (Settings > Custom Fields) as a text field.`);
      customFields.push({ id, field_value: value });
    }
    return this.call('PUT', `/contacts/${contactId}`, { customFields });
  }

  // Location-wide custom values ({{custom_values.x}}). Matches on the merge key made from the name ("Barrier Offer Line"
  // -> barrier_offer_line) or on the name itself. Never creates one: a missing value is an error, so a near-duplicate
  // can't appear next to the one the messages use. force re-writes values that already match (proves write access).
  async setCustomValues(values, { force = false } = {}) {
    const r = await this.call('GET', `/locations/${LOCATION_ID()}/customValues`);
    const list = r.customValues || [];
    const keyOf = (v) => String(v.fieldKey || '').replace(/[{}\s]/g, '').replace(/^custom_values\./, '');
    const changed = [];
    for (const [name, value] of Object.entries(values)) {
      const key = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_');
      const cur = list.find((v) => keyOf(v) === key) || list.find((v) => String(v.name).trim().toLowerCase() === name.trim().toLowerCase());
      if (!cur) throw new Error(`custom value "${name}" ({{custom_values.${key}}}) doesn't exist in GHL`);
      if (cur.value === value && !force) continue;
      await this.call('PUT', `/locations/${LOCATION_ID()}/customValues/${cur.id}`, { name: cur.name, value });
      changed.push(name);
    }
    return changed;
  }

  async addTags(contactId, tags) {
    return this.call('POST', `/contacts/${contactId}/tags`, { tags });
  }
}

module.exports = { via, Ghl };
