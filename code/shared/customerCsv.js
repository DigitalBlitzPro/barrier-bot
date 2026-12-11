// Past customers from a client's own customer export (any job software): a CSV with names, phone or email, and the last
// service date. Column names differ by software, so columns are matched on common words. Rules: DECISIONS.md (Client sub-account).

// RFC 4180-style parser: quoted fields, doubled quotes, commas and newlines inside quotes.
function parseCsv(text) {
  const s = String(text || '').replace(/^﻿/, '');
  const rows = []; let row = []; let field = ''; let q = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === '"' && s[i + 1] === '"') { field += '"'; i++; } else if (ch === '"') q = false; else field += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((f) => f.trim())) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((f) => f.trim())) rows.push(row);
  return rows;
}

const norm = (h) => String(h || '').toLowerCase().replace(/[^a-z]/g, '');
// Each target: header words that count, first match wins. Order matters (e.g. "last name" before "name").
const COLUMNS = {
  firstName: [/^firstname$/, /^fname$/, /^first$/, /^customerfirstname$/],
  lastName: [/^lastname$/, /^lname$/, /^last$/, /^customerlastname$/],
  fullName: [/^(customer|client)?(full)?name$/, /^customer$/, /^client$/, /^billingname$/],
  phone: [/mobile|cell/, /^(primary)?phone(1|number)?$/, /phone/],
  email: [/^(primary)?e?mail(address)?$/, /email/],
  lastService: [/last(service|serviced|visit|job|appointment|treatment)(date)?/, /lastcompleted/, /dateoflastservice/, /lastworkdate/],
  type: [/^(customer|account|property)?type$/, /commercial/],
};
function mapColumns(header) {
  const h = header.map(norm);
  const out = {};
  for (const [key, res] of Object.entries(COLUMNS)) {
    for (const re of res) { const i = h.findIndex((x, j) => re.test(x) && !Object.values(out).includes(j)); if (i >= 0) { out[key] = i; break; } }
  }
  return out;
}

// "2025-03-01", "3/1/2025", "03/01/25", "Mar 1, 2025", "2025-03-01 14:00". US month/day order. null if unreadable.
function parseDate(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})\b/);
  if (m) { const y = +m[3] < 100 ? 2000 + +m[3] : +m[3]; return new Date(Date.UTC(y, +m[1] - 1, +m[2])); }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

const digits = (p) => String(p || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');

// -> { ok, customers: [{ customerId, firstName, lastName, phone, email, lastJobAt }], counts } or { ok: false, reason }.
function pastFromCsv(text, cutoff) {
  const rows = parseCsv(text);
  if (rows.length < 2) return { ok: false, reason: 'the file has no customer rows' };
  const col = mapColumns(rows[0]);
  if (col.lastService === undefined) return { ok: false, reason: 'no last service date column (e.g. "Last Service Date")' };
  if (col.phone === undefined && col.email === undefined) return { ok: false, reason: 'no phone or email column' };
  const counts = { rows: rows.length - 1, recent: 0, noDate: 0, commercial: 0, noContact: 0, duplicate: 0 };
  const seen = new Set(); const customers = [];
  for (const r of rows.slice(1)) {
    const get = (k) => (col[k] === undefined ? '' : String(r[col[k]] || '').trim());
    const at = parseDate(get('lastService'));
    if (!at) { counts.noDate++; continue; }
    if (at >= cutoff) { counts.recent++; continue; }
    if (/commercial|business/i.test(get('type'))) { counts.commercial++; continue; }
    const phone = digits(get('phone')).length === 10 ? digits(get('phone')) : '';
    const email = /@/.test(get('email')) ? get('email').toLowerCase() : '';
    if (!phone && !email) { counts.noContact++; continue; }
    const id = `csv:${phone || email}`;
    if (seen.has(id)) { counts.duplicate++; continue; }
    seen.add(id);
    let first = get('firstName'), last = get('lastName');
    if (!first && !last && get('fullName')) {
      const full = get('fullName');
      if (full.includes(',')) { [last, first] = full.split(',').map((x) => x.trim()); } // "Smith, Jane"
      else { const parts = full.split(/\s+/); first = parts[0]; last = parts.slice(1).join(' '); }
    }
    customers.push({ customerId: id, firstName: first || '', lastName: last || '', phone, email, lastJobAt: at.toISOString().slice(0, 10) });
  }
  return { ok: true, customers, counts };
}

module.exports = { parseCsv, mapColumns, parseDate, pastFromCsv };
