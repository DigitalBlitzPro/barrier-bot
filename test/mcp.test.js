const test = require('node:test');
const assert = require('node:assert');
const agency = require('../code/shared/agency');
const mcp = require('../code/shared/mcp');
const { checkRequest } = require('../code/shared/grokGhl');
const { createServer } = require('../code/server');

const KEY = 'k'.repeat(40);
const LOC = '7OqBf9lvKvlbdJWwhYvb';

test('keyOk needs the exact Bearer key, and refuses a short configured key', () => {
  const env = { GROK_MCP_KEY: KEY };
  assert.equal(mcp.keyOk(`Bearer ${KEY}`, env), true);
  assert.equal(mcp.keyOk(`bearer ${KEY}`, env), true);
  assert.equal(mcp.keyOk(KEY, env), false);
  assert.equal(mcp.keyOk(`Bearer ${'x'.repeat(40)}`, env), false);
  assert.equal(mcp.keyOk('Bearer short', { GROK_MCP_KEY: 'short' }), false);
  assert.equal(mcp.keyOk(undefined, env), false);
});

test('checkRequest blocks deleting a sub-account, OAuth, SaaS and odd paths', () => {
  assert.match(checkRequest({ locationId: LOC, method: 'DELETE', path: `/locations/${LOC}` }).error, /not allowed/);
  assert.match(checkRequest({ locationId: LOC, method: 'POST', path: '/oauth/locationToken' }).error, /OAuth/);
  assert.match(checkRequest({ locationId: LOC, method: 'POST', path: '/saas-api/public-api/x' }).error, /SaaS/);
  assert.match(checkRequest({ locationId: LOC, method: 'GET', path: 'https://evil.com/x' }).error, /path/);
  assert.match(checkRequest({ locationId: LOC, method: 'GET', path: '/a/../b' }).error, /path/);
  assert.match(checkRequest({ locationId: 'x', method: 'GET', path: '/contacts/' }).error, /locationId/);
  assert.equal(checkRequest({ locationId: LOC, method: 'DELETE', path: `/locations/${LOC}/tags/abc` }).error, undefined);
  assert.equal(checkRequest({ locationId: LOC, method: 'put', path: '/workflows/abc' }).method, 'PUT');
});

test('initialize, tools/list and notifications follow MCP', async () => {
  const init = await mcp.handleMessage(null, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.ok(init.result.capabilities.tools);
  const list = await mcp.handleMessage(null, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map((t) => t.name), ['list_subaccounts', 'ghl_request']);
  assert.equal(await mcp.handleMessage(null, { jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.deepEqual(await mcp.handleHttp(null, { jsonrpc: '2.0', method: 'notifications/initialized' }), { status: 202, body: null });
  const unknown = await mcp.handleMessage(null, { jsonrpc: '2.0', id: 3, method: 'nope' });
  assert.equal(unknown.error.code, -32601);
});

test('ghl_request uses that sub-account\'s token and passes GHL\'s reply back', async (t) => {
  t.mock.method(agency, 'locationToken', async (db, id) => `tok-${id}`);
  let seen;
  const fetchImpl = async (url, opts) => { seen = { url, opts }; return new Response(JSON.stringify({ tags: [{ id: 't1' }] }), { status: 201 }); };
  const r = await mcp.handleMessage(null, { jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'ghl_request', arguments: { locationId: LOC, method: 'POST', path: `/locations/${LOC}/tags`, body: { name: 'barrier-x' } } } }, { fetchImpl });
  assert.equal(seen.url, `https://services.leadconnectorhq.com/locations/${LOC}/tags`);
  assert.equal(seen.opts.headers.Authorization, `Bearer tok-${LOC}`);
  assert.equal(seen.opts.body, JSON.stringify({ name: 'barrier-x' }));
  assert.equal(r.result.isError, false);
  assert.match(r.result.content[0].text, /"status": 201/);
});

test('a blocked or refused call comes back as a tool error, not a crash', async (t) => {
  t.mock.method(agency, 'locationToken', async () => 'tok');
  const blocked = await mcp.handleMessage(null, { jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'ghl_request', arguments: { locationId: LOC, method: 'DELETE', path: `/locations/${LOC}` } } });
  assert.equal(blocked.result.isError, true);
  const fetchImpl = async () => new Response(JSON.stringify({ message: 'scope' }), { status: 401 });
  const refused = await mcp.handleMessage(null, { jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: { name: 'ghl_request', arguments: { locationId: LOC, method: 'GET', path: '/workflows/?locationId=' + LOC } } }, { fetchImpl });
  assert.equal(refused.result.isError, true);
  assert.match(refused.result.content[0].text, /scope/);
});

test('/mcp refuses a missing key and GET', async () => {
  process.env.GROK_MCP_KEY = KEY;
  const server = createServer({ runWithDb: async (fn) => fn(null) });
  await new Promise((r) => server.listen(0, r));
  const { port } = server.address();
  try {
    const noKey = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) });
    assert.equal(noKey.status, 401);
    const get = await fetch(`http://127.0.0.1:${port}/mcp`);
    assert.equal(get.status, 405);
    const good = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    assert.equal(good.status, 200);
    assert.equal((await good.json()).result.tools.length, 2);
  } finally { server.close(); delete process.env.GROK_MCP_KEY; }
});
