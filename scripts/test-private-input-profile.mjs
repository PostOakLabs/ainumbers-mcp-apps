// test-private-input-profile.mjs — WORKER-PRIVATE-PROFILE-EXCLUSION-1 (H1).
//
// A manifest input property marked "x-private": true or "writeOnly": true is a WITNESS field. This
// test proves, with a SYNTHETIC private manifest (no site manifest carries either marker today):
//   G1  generate.mjs buildInputSchemaEntry leaves witness keys out of `p` and `r` and lists them
//       under `x`; a manifest without markers yields an entry with no `x` (byte-identical shape).
//   W1  a per-node tool call whose policy_parameters carries a witness key is REFUSED before any
//       kernel runs: one structured error (code -32602, data.reason "input_refused", profile
//       "private-input", refused_keys = the key NAMES), execution_hash null.
//   W2  the refused VALUE never appears in the response or in any console output.
//   W3  the same refusal holds on emit_chaingraph_artifact (tool_id + policy_parameters) and on
//       run_chain (caller inputs map), in every compute mode.
//   W4  control: a tool with NO `x` behaves exactly as before — the same call (that key then
//       counts as an unknown key: warning, still executes) returns the same execution_hash as a
//       build where the tool has no spec change at all; and on the private tool a call WITHOUT
//       the witness key still executes.
//
// Drives the REAL buildServer over InMemoryTransport (the gate-hash-ijson / test-error-envelope
// harness) against the committed ./data. No network.
// Run: node scripts/test-private-input-profile.mjs

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const DATA_DIR = join(ROOT, 'data');

let failed = 0;
const check = (ok, label, note) => {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${note ? ' — ' + note : ''}`);
  if (!ok) failed++;
};

// ── G1: the generator entry builder, lifted from generate.mjs source (importing it would run the
// whole vendor pass). The slice is the two pure functions between their markers. ─────────────────
console.log('▶ G1 generate.mjs buildInputSchemaEntry: witness keys -> x, never p/r');
let buildInputSchemaEntry = null;
{
  const src = readFileSync(join(ROOT, 'generate.mjs'), 'utf8');
  const a = src.indexOf('function isWitnessProperty(');
  const b = src.indexOf('function buildInputSchemas()');
  check(a > 0 && b > a, 'both pure functions found in generate.mjs');
  // eslint-disable-next-line no-new-func
  buildInputSchemaEntry = new Function(src.slice(a, b) + '\nreturn buildInputSchemaEntry;')();
}
const WITNESS = ['outstanding', 'outstanding_salt', 'reserves', 'reserves_salt'];
const privManifest = {
  description: 'Synthetic private-profile check. Second sentence.',
  input_schema: {
    type: 'object',
    properties: {
      commitment: { type: 'string' },
      outstanding: { type: 'string', 'x-private': true },
      outstanding_salt: { type: 'string', writeOnly: true },
      reserves: { type: 'string', 'x-private': true },
      reserves_salt: { type: 'string', writeOnly: true },
      mode: { type: 'string', enum: ['a', 'b'] },
    },
    required: ['commitment', 'outstanding', 'reserves'],
  },
  output_schema: { properties: { ok: {} } },
};
const plainManifest = JSON.parse(JSON.stringify(privManifest));
for (const k of WITNESS) { delete plainManifest.input_schema.properties[k]['x-private']; delete plainManifest.input_schema.properties[k].writeOnly; }
{
  const e = buildInputSchemaEntry(privManifest);
  check(WITNESS.every((k) => !(k in e.p)), 'witness keys absent from p', Object.keys(e.p).join(','));
  check(JSON.stringify(e.x) === JSON.stringify(WITNESS), 'witness keys listed in x, manifest order', JSON.stringify(e.x));
  check(JSON.stringify(e.r) === JSON.stringify(['commitment']), 'witness keys dropped from r', JSON.stringify(e.r));
  check(JSON.stringify(Object.keys(e)) === JSON.stringify(['p', 'r', 's', 'o', 'x']), 'x is the LAST key (earlier keys keep their order)');
  const pe = buildInputSchemaEntry(plainManifest);
  check(!('x' in pe), 'unmarked manifest: no x key');
  check(JSON.stringify(Object.keys(pe.p)) === JSON.stringify(Object.keys(plainManifest.input_schema.properties)), 'unmarked manifest: every property in p');
  check(JSON.stringify(pe) === '{"p":{"commitment":{"t":"string"},"outstanding":{"t":"string"},"outstanding_salt":{"t":"string"},"reserves":{"t":"string"},"reserves_salt":{"t":"string"},"mode":{"t":"string","e":["a","b"]}},"r":["commitment","outstanding","reserves"],"s":"Synthetic private-profile check.","o":["ok"]}', 'unmarked manifest: exact pre-change entry bytes');
  check(buildInputSchemaEntry({ input_schema: { properties: {} } }) === null, 'empty properties: no entry (unchanged skip)');
}

// ── Worker harness ──────────────────────────────────────────────────────────────────────────────
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const W = await import('../worker.mjs');
const { getKernel } = await import('../kernels/index.mjs');
const { PILOT } = await import('../pilot.mjs');
const get = (p) => readFileSync(join(DATA_DIR, p), 'utf8');
const glue = W.widgetGlue(get('ext-apps-inline.js'));
const manifests = {}, widgets = {};
for (const slug of PILOT) {
  manifests[slug] = JSON.parse(get('manifests/' + slug + '.manifest.json'));
  widgets[slug] = W.stripCspMeta(get('tools/' + slug + '.html')) + glue;
}
const chaingraph = JSON.parse(get('chaingraph/chaingraph.json'));
const chainFixtures = JSON.parse(get('chain-fixtures.json'));
const realSpecs = JSON.parse(get('mcp/input-schemas.json'));

// Target: the first step of the first named chain whose fixture input for that step exists, whose
// node is server-computable (gpu:false, kernel registered, non-PILOT, has an input spec).
const cgById = Object.fromEntries((chaingraph.nodes ?? []).map((n) => [n.tool_id, n]));
let target = null;
for (const [chain, fx] of Object.entries(chainFixtures)) {
  for (const [tid, pp] of Object.entries(fx ?? {})) {
    const n = cgById[tid];
    if (n && !n.gpu && n.mcp_name && n.status !== 'deprecated' && !PILOT.includes(tid) && realSpecs[tid] && getKernel(tid) && pp && typeof pp === 'object' && Object.keys(pp).length) {
      target = { chain, tid, node: n, pp }; break;
    }
  }
  if (target) break;
}
check(!!target, 'found a server-computable target node with a chain fixture', target ? `${target.tid} (${target.node.mcp_name}) in chain ${target.chain}` : 'none');
if (!target) { console.error('✗ no target — cannot run worker legs'); process.exit(1); }

const SECRET = 'WITNESS-SECRET-7f3a91c2-do-not-echo';
const WKEY = 'reserves_salt';
const privSpec = { ...realSpecs[target.tid], x: [WKEY, 'outstanding'] };

// Capture every console line so W2 can prove the value never reaches a log.
const logs = [];
const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug };
const tap = (k) => (...a) => { logs.push(a.map((x) => { try { return typeof x === 'string' ? x : JSON.stringify(x); } catch { return String(x); } }).join(' ')); if (k === 'log') orig.log(...a); };
const startTap = () => { for (const k of Object.keys(orig)) console[k] = tap(k); };
const stopTap = () => { for (const k of Object.keys(orig)) console[k] = orig[k]; };

async function session(inputSpecs) {
  const data = {
    manifests, widgets, inputSpecs, chaingraph,
    catalog: JSON.parse(get('mcp/catalog.json')),
    searchIndex: JSON.parse(get('search-index.json')),
    chainFixtures,
  };
  const requestId = crypto.randomUUID();
  const server = W.buildServer(data, { requestId });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  await clientT.start();
  const pending = new Map();
  clientT.onmessage = (msg) => { if (msg && msg.id !== undefined && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); } };
  let nextId = 1;
  const rpc = (method, params) => new Promise((res) => { const id = nextId++; pending.set(id, res); clientT.send({ jsonrpc: '2.0', id, method, params }); });
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-private-input-profile', version: '1' } });
  await clientT.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const call = async (name, args) => (await rpc('tools/call', { name, arguments: args }));
  const close = async () => { await clientT.close(); await server.close(); };
  return { call, close, requestId };
}

const isRefusal = (r, tid, keys) => {
  const sc = r?.structuredContent;
  return r?.isError === true && sc?.error?.code === -32602 && sc?.error?.data?.reason === 'input_refused' &&
    sc?.error?.data?.profile === 'private-input' && sc?.error?.name === 'tool.input_refused' &&
    sc?.tool_id === tid && sc?.execution_hash === null &&
    JSON.stringify(sc?.refused_keys) === JSON.stringify(keys) && JSON.stringify(sc?.error?.data?.refused_keys) === JSON.stringify(keys);
};

// A server-computed node result carries the artifact under structuredContent.artifact.
const hashOf = (r) => r?.structuredContent?.artifact?.execution_hash;
const privSpecs = { ...realSpecs, [target.tid]: privSpec };
const ppWithSecret = { ...target.pp, [WKEY]: SECRET };

// ── W1/W2: per-node tool, every compute mode ────────────────────────────────────────────────────
console.log(`▶ W1/W2 per-node tool ${target.node.mcp_name}: witness key refused before any kernel, value never echoed or logged`);
{
  const s = await session(privSpecs);
  for (const compute of [undefined, 'server', 'browser']) {
    logs.length = 0;
    startTap();
    const msg = await s.call(target.node.mcp_name, { policy_parameters: ppWithSecret, ...(compute ? { compute } : {}) });
    stopTap();
    const r = msg.result;
    check(isRefusal(r, target.tid, [WKEY]), `compute=${compute ?? 'auto'}: structured private-input refusal naming ${WKEY}`, r?.content?.[0]?.text);
    check(!JSON.stringify(msg).includes(SECRET), `compute=${compute ?? 'auto'}: refused value absent from the whole response`);
    check(!logs.some((l) => l.includes(SECRET)), `compute=${compute ?? 'auto'}: refused value absent from every console line`, `${logs.length} line(s)`);
  }
  // Both witness keys at once → both named, in x order.
  const r2 = (await s.call(target.node.mcp_name, { policy_parameters: { ...target.pp, outstanding: SECRET, [WKEY]: SECRET } })).result;
  check(isRefusal(r2, target.tid, [WKEY, 'outstanding']), 'two witness keys: both named, x order');
  // The private tool still computes when the witness key is NOT sent.
  const r3 = (await s.call(target.node.mcp_name, { policy_parameters: target.pp })).result;
  check(r3?.isError !== true && typeof hashOf(r3) === 'string', 'private tool without witness key still computes server-side', String(hashOf(r3)).slice(0, 16));

  // ── W3: emit_chaingraph_artifact + run_chain ─────────────────────────────────────────────────
  console.log('▶ W3 emit_chaingraph_artifact + run_chain refuse the same witness key');
  logs.length = 0;
  startTap();
  const e = await s.call('emit_chaingraph_artifact', { tool_id: target.tid, policy_parameters: ppWithSecret });
  const rc = await s.call('run_chain', { chain: target.chain, inputs: { [target.tid]: ppWithSecret } });
  const rcb = await s.call('run_chain', { chain: target.chain, inputs: { [target.tid]: ppWithSecret }, compute: 'browser' });
  stopTap();
  check(isRefusal(e.result, target.tid, [WKEY]), 'emit_chaingraph_artifact: structured private-input refusal', e.result?.content?.[0]?.text);
  check(isRefusal(rc.result, target.tid, [WKEY]), 'run_chain (server): whole run refused before any step', rc.result?.content?.[0]?.text);
  check(isRefusal(rcb.result, target.tid, [WKEY]), 'run_chain (browser): refused too');
  check(![e, rc, rcb].some((m) => JSON.stringify(m).includes(SECRET)), 'refused value absent from all three responses');
  check(!logs.some((l) => l.includes(SECRET)), 'refused value absent from every console line');
  await s.close();
}

// ── W4: a tool with no `x` is unchanged ─────────────────────────────────────────────────────────
console.log('▶ W4 control: with no x the same call behaves exactly as before');
{
  const sReal = await session(realSpecs);
  const a = (await sReal.call(target.node.mcp_name, { policy_parameters: ppWithSecret })).result;
  const b = (await sReal.call(target.node.mcp_name, { policy_parameters: target.pp })).result;
  await sReal.close();
  const sPriv = await session(privSpecs);
  const c = (await sPriv.call(target.node.mcp_name, { policy_parameters: target.pp })).result;
  await sPriv.close();
  check(a?.isError !== true && typeof hashOf(a) === 'string', 'no x: call carrying the would-be witness key still executes', String(hashOf(a)).slice(0, 16));
  check(Array.isArray(a?.structuredContent?.warnings) && a.structuredContent.warnings[0]?.code === 'UNKNOWN_POLICY_PARAMETER' && a.structuredContent.warnings[0].unknown_keys.includes(WKEY), 'no x: that key is still only an UNKNOWN_POLICY_PARAMETER warning');
  check(typeof hashOf(b) === 'string' && hashOf(b) === hashOf(c), 'adding x to a spec does not move the execution_hash of a witness-free call', String(hashOf(b)).slice(0, 16));
  check(W.privateInputKeys(realSpecs[target.tid], ppWithSecret).length === 0, 'privateInputKeys: real spec (no x) refuses nothing');
  check(Object.values(realSpecs).every((sp) => !('x' in sp)), 'committed data/mcp/input-schemas.json carries no x on any tool today', `${Object.keys(realSpecs).length} tool(s)`);
}

console.log('');
if (failed) {
  console.error(`✗ test-private-input-profile: ${failed} check(s) failed.`);
  process.exit(1);
}
console.log('✅ test-private-input-profile: witness keys leave p/r for x; the worker refuses them before any kernel on the node tool, emit_chaingraph_artifact and run_chain; refused values never reach a response or log; tools without x are unchanged.');
