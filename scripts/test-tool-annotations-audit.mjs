// test-tool-annotations-audit.mjs — proof harness for TOOL-ANNOTATIONS-AUDIT-1.
//
// Drives the Worker's real fetch handler (same local ASSETS stub as test-describe-tool.mjs, i.e. the
// binding wrangler serves) with REAL JSON-RPC: a paginated tools/list walk and real tools/call
// requests. Asserts, quoting numbers for the PR:
//   1. required mode over the ENTIRE walked list: every tool has a title, the four boolean hints, and
//      (list entries are trimmed) the describe_tool pointer sentence that marks its outputSchema;
//   2. the describe map (what describe_tool serves) carries a root-object outputSchema with no
//      external $ref for every listed tool, and the walked count equals counts.json mcp_tools_total;
//   3. a sample of tools across the kernel, utility and widget classes is really called; each
//      non-error result carries structuredContent that VALIDATES (ajv, draft 2020-12) against that
//      tool's outputSchema from describe_tool, plus a text content block;
//   4. the lint library's `required` mode rejects a deliberately incomplete definition (negative test).
//
// Run: node scripts/test-tool-annotations-audit.mjs

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer, widgetGlue, stripCspMeta } from '../worker.mjs';
import { PILOT } from '../pilot.mjs';
import { lintRequired } from './lib/mcp-tool-lint.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(HERE, '..', 'data');

const env = {
  ASSETS: {
    fetch: async (url) => {
      const u = new URL(typeof url === 'string' ? url : url.url);
      const filePath = join(DATA_DIR, decodeURIComponent(u.pathname).replace(/^\/+/, ''));
      if (!filePath.startsWith(DATA_DIR)) return new Response('Not Found', { status: 404 });
      try { return new Response(readFileSync(filePath), { status: 200 }); } catch { return new Response('Not Found', { status: 404 }); }
    },
  },
};
const worker = (await import('../worker.mjs')).default;

let failed = 0;
function check(label, cond, detail = '') {
  if (cond) console.log('test-tool-annotations-audit: ' + label + '... ok');
  else { failed++; console.error('test-tool-annotations-audit: ' + label + '... FAIL' + (detail ? ' — ' + detail : '')); }
}

let nextId = 1;
const parseBody = (text) => {
  try {
    if (text.startsWith('event:')) return JSON.parse(text.split('\n').find((l) => l.startsWith('data: ')).slice(6));
    return JSON.parse(text);
  } catch { return {}; }
};
async function post(body) {
  const res = await worker.fetch(new Request('https://mcp.ainumbers.co/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2025-06-18', 'Mcp-Method': body.method,
      ...(body.method === 'tools/call' ? { 'Mcp-Name': String(body.params?.name) } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, ...body }),
  }), env, { waitUntil: () => {}, passThroughOnException: () => {} });
  return { status: res.status, body: parseBody(await res.text()) };
}

// ── 1+2. walk tools/list, required mode on every entry ─────────────────────────────────────────
const tools = [];
{
  let cursor;
  for (let page = 1; page <= 100; page++) {
    const r = await post({ method: 'tools/list', params: cursor ? { cursor } : {} });
    if (r.body?.error) { failed++; console.error('walk error: ' + JSON.stringify(r.body.error)); break; }
    tools.push(...(r.body?.result?.tools ?? []));
    cursor = r.body?.result?.nextCursor;
    if (!cursor) break;
  }
}
const expectedTotal = JSON.parse(readFileSync(join(DATA_DIR, 'counts.json'), 'utf8')).mcp_tools_total;
check('tools/list walk total equals counts.json mcp_tools_total (' + expectedTotal + ')', tools.length === expectedTotal, String(tools.length));
check('0 duplicate tool names', new Set(tools.map((t) => t.name)).size === tools.length);

const describeMap = JSON.parse(readFileSync(join(DATA_DIR, 'mcp', 'static', 'tool-describe.json'), 'utf8'));
const bad = [];
let missingTitle = 0, missingHints = 0, missingSchema = 0;
for (const t of tools) {
  const def = describeMap[t.name];
  const full = { ...t, outputSchema: def?.outputSchema };
  const errs = lintRequired(full).filter((f) => f.level === 'error');
  if (errs.length) bad.push(t.name + ': ' + errs.map((f) => f.msg).join(' | '));
  if (!t.title) missingTitle++;
  if (['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'].some((k) => typeof t.annotations?.[k] !== 'boolean')) missingHints++;
  if (!def?.outputSchema) missingSchema++;
  const pointer = t.name === 'describe_tool' || / Output schema: call describe_tool\("[^"]+"\)\.$/.test(t.description ?? '');
  if (!pointer) bad.push(t.name + ': list entry has no outputSchema pointer sentence');
}
check('required mode: 0 of ' + tools.length + ' tools miss title / four hints / root-object outputSchema', bad.length === 0, bad.slice(0, 5).join(' ;; '));
console.log('· missing counts: title=' + missingTitle + ' hints=' + missingHints + ' outputSchema=' + missingSchema + ' of ' + tools.length);

// ── 3. real tools/call across kernel, utility and widget classes ───────────────────────────────
const ajv = new Ajv2020({ strict: false, allErrors: false });
const SAMPLE = [
  ['utility', 'list_ainumbers_tools', {}],
  ['utility', 'find_tool', { query: 'payment waterfall' }],
  ['utility', 'find_chain', { query: 'kyc' }],
  ['utility', 'describe_tool', { name: 'recompute_payment_waterfall' }],
  ['utility', 'suite_howto', {}],
  ['utility', 'verify_execution_hash', { policy_parameters: { a: 1 }, output_payload: { b: 2 }, claimed_hash: 'deadbeef' }],
  ['utility', 'redline_diff', { before: 'a b', after: 'a c' }],
  ['widget', 'baas_provider_comparator', {}],
  ['widget', 'validate_ap2_mcp_policy', {}],
  ['kernel', 'recompute_payment_waterfall', {}],
  ['kernel', 'check_stablecoin_cash_equiv', {}],
  ['kernel', 'lint_pan_sad_exposure', {}],
];
let validated = 0;
const quote = [];
// The worker's fetch handler cannot serve an SDK-transport tools/call offline (HTTP 400, the same
// limit test-call-tool-dispatch documents), so the calls go to the REAL registered tool over an
// InMemoryTransport: the SDK's own tools/call path, wrapper and outputSchema validation included.
function loadDataFromDisk() {
  const get = (p) => readFileSync(join(DATA_DIR, p), 'utf8');
  const glue = widgetGlue(get('ext-apps-inline.js'));
  const manifests = {}, widgets = {};
  for (const slug of PILOT) {
    manifests[slug] = JSON.parse(get('manifests/' + slug + '.manifest.json'));
    widgets[slug] = stripCspMeta(get('tools/' + slug + '.html')) + glue;
  }
  return {
    manifests, widgets,
    catalog: JSON.parse(get('mcp/catalog.json')),
    chaingraph: JSON.parse(get('chaingraph/chaingraph.json')),
    searchIndex: JSON.parse(get('search-index.json')),
    chainFixtures: JSON.parse(get('chain-fixtures.json')),
    describeMap: JSON.parse(get('mcp/static/tool-describe.json')),
  };
}
const sdkData = loadDataFromDisk();
async function sdkCall(name, args) {
  const server = buildServer(sdkData, { onlyTool: name });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  await clientT.start();
  const pending = new Map();
  let id = 0;
  clientT.onmessage = (m) => { if (m && m.id !== undefined && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const rpc = (method, params) => new Promise((res) => { const i = ++id; pending.set(i, res); clientT.send({ jsonrpc: '2.0', id: i, method, params }); });
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'tool-annotations-audit', version: '1' } });
  await clientT.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  try { return { body: await rpc('tools/call', { name, arguments: args }) }; } finally { await clientT.close(); await server.close(); }
}
for (const [cls, name, args] of SAMPLE) {
  const r = await sdkCall(name, args);
  const res = r.body?.result;
  const schema = describeMap[name]?.outputSchema;
  if (r.body?.error || !res) { failed++; console.error(`${cls}/${name}: protocol error ${JSON.stringify(r.body?.error)}`); continue; }
  if (res.isError) { console.log(`· ${cls}/${name}: isError result (argument-validation path) — not counted: ${JSON.stringify(res.content).slice(0, 120)}`); continue; }
  const sc = res.structuredContent;
  const hasText = Array.isArray(res.content) && res.content.some((c) => c.type === 'text' && typeof c.text === 'string');
  const ok = !!sc && typeof sc === 'object' && hasText && schema && ajv.validate(schema, sc);
  check(`${cls}/${name}: structuredContent validates against its outputSchema, text block present`, ok, ok ? '' : (ajv.errorsText() + ' sc=' + JSON.stringify(sc)?.slice(0, 120) + ' hasText=' + hasText));
  if (ok) { validated++; quote.push(`${cls}/${name}`); }
}
check('at least 10 sampled tools validated against their outputSchema', validated >= 10, String(validated));
console.log('· validated calls: ' + quote.join(', '));

// ── 4. negative: required mode rejects an incomplete definition ───────────────────────────────
{
  const errs = lintRequired({ name: 'x_tool', description: 'a tool', inputSchema: { type: 'object' } }).filter((f) => f.level === 'error');
  check('required mode flags a bare definition (title + 4 hints + outputSchema = 6 errors)', errs.length === 6, String(errs.length));
  const okDef = { name: 'x_tool', title: 'X', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, outputSchema: { type: 'object' } };
  check('required mode accepts a complete definition', lintRequired(okDef).length === 0);
  const ext = lintRequired({ ...okDef, outputSchema: { type: 'object', properties: { a: { $ref: 'https://example.com/s.json' } } } });
  check('required mode flags an external $ref in an outputSchema', ext.some((f) => /external \$ref/.test(f.msg)));
}

if (failed) { console.error('test-tool-annotations-audit: ' + failed + ' FAILED'); process.exit(1); }
console.log('test-tool-annotations-audit: all checks passed');
