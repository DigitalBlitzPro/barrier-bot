// "Blitz Barrier Bot" connector for Grok (decided Dec 9, see DECISIONS.md).
// A remote MCP server at POST /mcp. Grok adds it once with the header
//   Authorization: Bearer <GROK_MCP_KEY>
// and can then work in every sub-account the agency app reaches (new ones included), with no per-account sign-in.
// Speaks MCP's Streamable HTTP transport in its simplest form: JSON-RPC in, JSON out, no event stream.

const crypto = require('crypto');
const grokGhl = require('./grokGhl');

const SERVER = { name: 'blitz-barrier-bot', version: '1.0.0' };
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const INSTRUCTIONS = `Access to every Digital Blitz GHL sub-account through the Barrier Bot agency app.
1. Call list_subaccounts to get sub-account ids.
2. Call ghl_request with that id plus a GHL API path, method and body, exactly as in https://marketplace.gohighlevel.com/docs/
   Most endpoints also want "locationId" in the body or query.
Rules: only change BARRIER items or what Kenny asked for; never edit Kenny's older non-BARRIER items without his OK.
Leave new or changed workflows as Draft unless Kenny said to publish. Deleting a sub-account, OAuth and SaaS billing calls are blocked.
A 401/403 usually means the app lacks that scope: report the endpoint instead of retrying.
The workflow API is a GHL beta that only works on sub-accounts HighLevel enabled (else 403 WORKFLOW_API_NOT_ENABLED_FOR_LOCATION).`;

const TOOLS = [
  {
    name: 'list_subaccounts',
    title: 'List GHL sub-accounts',
    description: 'Every Digital Blitz GHL sub-account this connector can work in: id, name, city, state. Optional name filter.',
    inputSchema: { type: 'object', properties: { nameContains: { type: 'string', description: 'Only sub-accounts whose name contains this text (case-insensitive).' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'ghl_request',
    title: 'Call the GHL API in a sub-account',
    description: 'Make one GHL API v2 call inside one sub-account, as that sub-account. Returns GHL\'s HTTP status and JSON reply. '
      + 'Paths and bodies follow https://marketplace.gohighlevel.com/docs/ (e.g. GET /contacts/?locationId=..., POST /locations/{id}/tags, '
      + 'GET /workflows/?locationId=...). Put query parameters in the path.',
    inputSchema: {
      type: 'object',
      required: ['locationId', 'method', 'path'],
      properties: {
        locationId: { type: 'string', description: 'Sub-account id from list_subaccounts.' },
        method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
        path: { type: 'string', description: 'API path starting with "/", with any query string. Not a full address.' },
        body: { type: 'object', description: 'JSON body for POST/PUT/PATCH/DELETE.' },
        version: { type: 'string', description: 'GHL "Version" header. Default 2021-07-28; some endpoints want 2023-02-21 or v3 (see the endpoint\'s docs).' },
      },
    },
    annotations: { destructiveHint: true, openWorldHint: true },
  },
];

function keyOk(header, env = process.env) {
  const want = String(env.GROK_MCP_KEY || '');
  if (want.length < 32) return false; // refuse to run with a weak or missing key
  const m = /^Bearer\s+(.+)$/i.exec(String(header || '').trim());
  if (!m) return false;
  const a = Buffer.from(m[1].trim()); const b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const text = (obj, isError = false) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 1) }], isError });

async function callTool(db, name, args, deps) {
  if (name === 'list_subaccounts') {
    const out = await grokGhl.locations(db, deps);
    if (out.status !== 200) return text(out.body, true);
    const f = String(args.nameContains || '').toLowerCase();
    const list = f ? out.body.locations.filter((l) => String(l.name || '').toLowerCase().includes(f)) : out.body.locations;
    return text({ count: list.length, subaccounts: list });
  }
  if (name === 'ghl_request') {
    const out = await grokGhl.call(db, args, deps);
    return text({ status: out.status, reply: out.body }, out.status >= 400);
  }
  return null;
}

// One JSON-RPC message -> a reply, or null for notifications.
async function handleMessage(db, msg, deps = {}) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(msg && msg.id, -32600, 'Invalid request');
  const isNote = msg.id === undefined || msg.id === null;
  if (isNote) return null; // notifications/initialized, cancelled, ...
  const p = msg.params || {};
  switch (msg.method) {
    case 'initialize': {
      const asked = String(p.protocolVersion || '');
      return ok(msg.id, {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[1],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER,
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping': return ok(msg.id, {});
    case 'tools/list': return ok(msg.id, { tools: TOOLS });
    case 'tools/call': {
      try {
        const r = await callTool(db, p.name, p.arguments || {}, deps);
        return r ? ok(msg.id, r) : fail(msg.id, -32602, `Unknown tool: ${p.name}`);
      } catch (e) {
        console.error('[mcp tool]', p.name, e.message);
        return ok(msg.id, text(`Error: ${String(e.message).slice(0, 400)}`, true));
      }
    }
    case 'resources/list': return ok(msg.id, { resources: [] });
    case 'prompts/list': return ok(msg.id, { prompts: [] });
    default: return fail(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

// Body (single message or batch) -> { status, body } for the HTTP reply.
async function handleHttp(db, body, deps) {
  if (Array.isArray(body)) {
    const replies = (await Promise.all(body.map((m) => handleMessage(db, m, deps)))).filter(Boolean);
    return replies.length ? { status: 200, body: replies } : { status: 202, body: null };
  }
  const reply = await handleMessage(db, body, deps);
  return reply ? { status: 200, body: reply } : { status: 202, body: null };
}

module.exports = { handleHttp, handleMessage, keyOk, TOOLS };
