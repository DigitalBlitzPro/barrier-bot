// Reads finished jobs from a client's job software, so review asks go out after each visit.
// Each connector: test() -> true or throws; finishedJobs(sinceDate) -> [{ jobId, firstName, lastName, phone, email, tech, commercial, at }];
// bookedJobs(fromDate) -> [{ jobId, phone, email, at }] for jobs scheduled on or after fromDate that aren't done or cancelled
// (L1 stops texting a lead once they're on the schedule);
// pastCustomers(cutoff) -> [{ customerId, firstName, lastName, phone, email, lastJobAt }]: residential customers with at least
// one finished job and none since cutoff (P1 reactivation).
// FieldRoutes/PestRoutes, GorillaDesk and Jobber (OAuth, shared/jobber.js) are built. The rest use the tech text and
// the customer export (DECISIONS.md, Review engine).
// Field names follow each vendor's public docs; verify against a live account before relying on them (STATUS.md).

const json = async (res, what) => {
  const text = await res.text();
  let j = {};
  try { j = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
  if (res.status === 401 || res.status === 403) throw new Error(`${what}: the API key was refused (HTTP ${res.status})`);
  if (!res.ok) throw new Error(`${what}: HTTP ${res.status} ${text.slice(0, 150)}`);
  return j;
};
const vals = (v) => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : []);
const ymd = (d) => new Date(d).toISOString().slice(0, 10);
const chunks = (a, n) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
const YEARS_BACK = 5; // how far back a past customer can be

// Shared by both connectors: last finished job per customer -> the ones whose last job is before cutoff.
function lapsed(lastByCustomer, cutoff) {
  return [...lastByCustomer.entries()].filter(([, at]) => at && new Date(at) < cutoff).map(([id, at]) => ({ id, at }));
}

function fieldRoutes({ subdomain, key, token }, fetchImpl = fetch) {
  if (!subdomain) throw new Error('FieldRoutes needs the company subdomain (the part before .fieldroutes.com)');
  const base = `https://${String(subdomain).replace(/\.fieldroutes\.com.*$/i, '').replace(/^https?:\/\//, '')}.fieldroutes.com/api`;
  const post = async (path, params) => json(await fetchImpl(`${base}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ authenticationKey: key, authenticationToken: token, ...params }).toString(),
    signal: AbortSignal.timeout(30000),
  }), `FieldRoutes ${path}`);
  return {
    async test() {
      const r = await post('employee/search', { active: '1' });
      if (r.success === false) throw new Error(`FieldRoutes: ${r.errorMessage || 'login refused'}`);
      return true;
    },
    async finishedJobs(since) {
      const r = await post('appointment/search', { status: '1', includeData: '1', dateCompleted: JSON.stringify({ operator: '>=', value: ymd(since) }) });
      const appts = vals(r.appointments).filter((a) => String(a.status) === '1');
      if (!appts.length) return [];
      const ids = (k) => [...new Set(appts.map((a) => a[k]).filter(Boolean))];
      const customers = Object.fromEntries(vals((await post('customer/get', { customerIDs: JSON.stringify(ids('customerID')) })).customers).map((c) => [String(c.customerID), c]));
      const empIds = ids('servicedBy').length ? ids('servicedBy') : ids('employeeID');
      const emps = empIds.length ? Object.fromEntries(vals((await post('employee/get', { employeeIDs: JSON.stringify(empIds) })).employees).map((e) => [String(e.employeeID), e])) : {};
      return appts.map((a) => {
        const c = customers[String(a.customerID)] || {};
        const e = emps[String(a.servicedBy || a.employeeID)] || {};
        return {
          jobId: `fr:${a.appointmentID}`, firstName: c.fname || '', lastName: c.lname || '', phone: c.phone1 || c.phone2 || '', email: c.email || '',
          tech: [e.fname, e.lname].filter(Boolean).join(' '), commercial: String(c.commercialAccount) === '1', at: a.dateCompleted || a.date,
        };
      });
    },
    async pastCustomers(cutoff, now = new Date()) {
      const since = new Date(now.getTime() - YEARS_BACK * 365 * 86400000);
      const r = await post('appointment/search', { status: '1', dateCompleted: JSON.stringify({ operator: '>=', value: ymd(since) }) });
      const apptIds = vals(r.appointmentIDs || r.appointmentIDsSearched || []);
      const last = new Map();
      for (const ids of chunks(apptIds, 1000)) {
        for (const a of vals((await post('appointment/get', { appointmentIDs: JSON.stringify(ids) })).appointments)) {
          if (String(a.status) !== '1') continue;
          const at = a.dateCompleted || a.date; const id = String(a.customerID);
          if (!last.has(id) || new Date(at) > new Date(last.get(id))) last.set(id, at);
        }
      }
      const gone = lapsed(last, cutoff);
      const out = [];
      for (const ids of chunks(gone.map((g) => g.id), 1000)) {
        for (const c of vals((await post('customer/get', { customerIDs: JSON.stringify(ids) })).customers)) {
          if (String(c.commercialAccount) === '1') continue;
          out.push({ customerId: `fr:${c.customerID}`, firstName: c.fname || '', lastName: c.lname || '', phone: c.phone1 || c.phone2 || '', email: c.email || '', lastJobAt: last.get(String(c.customerID)) });
        }
      }
      return out;
    },
    async bookedJobs(from) {
      const r = await post('appointment/search', { status: '0', date: JSON.stringify({ operator: '>=', value: ymd(from) }) });
      const appts = vals(r.appointments).filter((a) => String(a.status) === '0');
      if (!appts.length) return [];
      const ids = [...new Set(appts.map((a) => a.customerID).filter(Boolean))];
      const customers = Object.fromEntries(vals((await post('customer/get', { customerIDs: JSON.stringify(ids) })).customers).map((c) => [String(c.customerID), c]));
      return appts.map((a) => {
        const c = customers[String(a.customerID)] || {};
        return { jobId: `fr:${a.appointmentID}`, phone: c.phone1 || c.phone2 || '', email: c.email || '', at: a.date };
      });
    },
  };
}

function gorillaDesk({ key }, fetchImpl = fetch) {
  const get = async (path) => json(await fetchImpl(`https://api.gorilladesk.com/v1/${path}`, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' }, signal: AbortSignal.timeout(30000),
  }), 'GorillaDesk');
  return {
    async test() { await get('jobs?limit=1'); return true; },
    async finishedJobs(since) {
      const out = [];
      for (let offset = 0; offset < 1000; offset += 100) {
        const r = await get(`jobs?date%5Bgte%5D=${encodeURIComponent(new Date(since).toISOString())}&include=customer,schedules&limit=100&offset=${offset}`);
        for (const j of r.data || []) {
          const done = j.check_out_time || /complete|done|finished/i.test(j.status?.label || '');
          if (!done) continue;
          const c = j.customer || {};
          const phone = c.phone || c.mobile || (Array.isArray(c.phones) && (c.phones[0]?.number || c.phones[0])) || '';
          const email = c.email || (Array.isArray(c.emails) && (c.emails[0]?.email || c.emails[0])) || '';
          const tech = (j.schedules || []).map((s) => s.user?.name || [s.user?.first_name, s.user?.last_name].filter(Boolean).join(' ') || s.name).find(Boolean) || '';
          out.push({
            jobId: `gd:${j.id}`, firstName: c.first_name || c.firstName || String(c.name || '').split(' ')[0] || '', lastName: c.last_name || c.lastName || String(c.name || '').split(' ').slice(1).join(' '),
            phone: String(phone || ''), email: String(email || ''), tech, commercial: /commercial/i.test(c.type || c.customer_type || ''), at: j.check_out_time || j.date,
          });
        }
        if (!r.has_more) break;
      }
      return out;
    },
    async pastCustomers(cutoff, now = new Date()) {
      const since = new Date(now.getTime() - YEARS_BACK * 365 * 86400000);
      const last = new Map(); const who = new Map();
      for (let offset = 0; offset < 100000; offset += 100) {
        const r = await get(`jobs?date%5Bgte%5D=${encodeURIComponent(since.toISOString())}&include=customer&limit=100&offset=${offset}`);
        for (const j of r.data || []) {
          const done = j.check_out_time || /complete|done|finished/i.test(j.status?.label || '');
          const c = j.customer || {}; const id = String(c.id || j.customer_id || '');
          if (!done || !id) continue;
          const at = j.check_out_time || j.date;
          if (!last.has(id) || new Date(at) > new Date(last.get(id))) last.set(id, at);
          who.set(id, c);
        }
        if (!r.has_more) break;
      }
      return lapsed(last, cutoff).map(({ id, at }) => who.get(id) && { c: who.get(id), id, at }).filter(Boolean)
        .filter(({ c }) => !/commercial/i.test(c.type || c.customer_type || ''))
        .map(({ c, id, at }) => ({
          customerId: `gd:${id}`, firstName: c.first_name || c.firstName || String(c.name || '').split(' ')[0] || '',
          lastName: c.last_name || c.lastName || String(c.name || '').split(' ').slice(1).join(' '),
          phone: String(c.phone || c.mobile || (Array.isArray(c.phones) && (c.phones[0]?.number || c.phones[0])) || ''),
          email: String(c.email || (Array.isArray(c.emails) && (c.emails[0]?.email || c.emails[0])) || ''), lastJobAt: at,
        }));
    },
    async bookedJobs(from) {
      const out = [];
      for (let offset = 0; offset < 1000; offset += 100) {
        const r = await get(`jobs?date%5Bgte%5D=${encodeURIComponent(new Date(from).toISOString())}&include=customer&limit=100&offset=${offset}`);
        for (const j of r.data || []) {
          if (j.check_out_time || /cancel|complete|done|finished/i.test(j.status?.label || '')) continue;
          const c = j.customer || {};
          const phone = c.phone || c.mobile || (Array.isArray(c.phones) && (c.phones[0]?.number || c.phones[0])) || '';
          const email = c.email || (Array.isArray(c.emails) && (c.emails[0]?.email || c.emails[0])) || '';
          out.push({ jobId: `gd:${j.id}`, phone: String(phone || ''), email: String(email || ''), at: j.date });
        }
        if (!r.has_more) break;
      }
      return out;
    },
  };
}

// conn: { software, secret: { key, token, subdomain } }
// opts.onTokens(secret): Jobber only, saves a refreshed token set (see shared/jobber.js).
function connectorFor(software, secret, fetchImpl, opts = {}) {
  const s = String(software || '').toLowerCase().replace(/[^a-z]/g, '');
  if (s.includes('fieldroutes') || s.includes('pestroutes')) return { kind: 'fieldroutes', api: fieldRoutes(secret, fetchImpl) };
  if (s.includes('gorilla')) return { kind: 'gorilladesk', api: gorillaDesk(secret, fetchImpl) };
  if (s.includes('jobber')) return secret && secret.refreshToken
    ? { kind: 'jobber', api: require('./jobber').jobber(secret, fetchImpl, opts) }
    : { kind: 'jobber', api: null, needsConnect: true };
  return { kind: 'unsupported', api: null };
}

module.exports = { connectorFor, fieldRoutes, gorillaDesk, lapsed };
