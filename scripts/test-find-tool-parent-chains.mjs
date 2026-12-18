// test-find-tool-parent-chains.mjs — offline proof for FIND-TOOL-PARENT-CHAINS-1.
// find_tool results carry `parent_chains: [{chain_name, title}]` (cap 5, stable order, key ALWAYS
// present — [] for a node in no chain), and nothing else about a result changes.
// Run: node scripts/test-find-tool-parent-chains.mjs
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const DATA = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'data');
const load = (p) => { try { return JSON.parse(readFileSync(resolve(DATA, p), 'utf8')); } catch { return null; } };
let failed = 0;
const check = (label, cond, detail) => {
  if (cond) console.log('test-find-tool-parent-chains: ' + label + '... ok');
  else { failed++; console.error('test-find-tool-parent-chains: ' + label + '... FAIL' + (detail ? ' — ' + detail : '')); }
};

const searchIndex = load('search-index.json');
const chaingraph = load('chaingraph/chaingraph.json');
const pc = load('mcp/node-parent-chains.json');
check('node-parent-chains.json present with a nodes map', !!pc && typeof pc.nodes === 'object' && pc.cap === 5);

// Pick fixtures from the generated artifacts: a live node in >=2 chains, and a live node in none.
const liveDocs = searchIndex.nodes.docs.filter((d) => d.mcp_name);
const multi = liveDocs.find((d) => (pc.nodes[d.tool_id] ?? []).length >= 2);
const none = liveDocs.find((d) => !pc.nodes[d.tool_id]);
check('fixture: a live node in >=2 chains exists', !!multi);
check('fixture: a live node in no chain exists', !!none);
check('map respects cap 5', Object.values(pc.nodes).every((l) => l.length >= 1 && l.length <= 5));

// Independent recompute for the multi-chain node: every listed chain really contains it, in
// chaingraph.json order.
const order = new Map(chaingraph.chains.map((c, i) => [c.name, i]));
const listed = pc.nodes[multi.tool_id];
check('multi node: every listed chain has the node as a step',
  listed.every((e) => chaingraph.chains.find((c) => c.name === e.chain_name)?.steps?.some((s) => s.tool_id === multi.tool_id)));
check('multi node: stable chaingraph.json order', listed.every((e, i) => i === 0 || order.get(listed[i - 1].chain_name) < order.get(e.chain_name)));
check('multi node: entries are exactly {chain_name,title}', listed.every((e) => Object.keys(e).sort().join() === 'chain_name,title' && e.title));

const { buildServer, widgetGlue, stripCspMeta } = await import('../worker.mjs');
const { PILOT } = await import('../pilot.mjs');
const get = (p) => readFileSync(resolve(DATA, p), 'utf8');
const glue = widgetGlue(get('ext-apps-inline.js'));
const pilotManifests = {}, pilotWidgets = {};
for (const slug of PILOT) {
  pilotManifests[slug] = JSON.parse(get('manifests/' + slug + '.manifest.json'));
  pilotWidgets[slug] = stripCspMeta(get('tools/' + slug + '.html')) + glue;
}
const baseData = {
  manifests: pilotManifests, widgets: pilotWidgets, catalog: load('mcp/catalog.json'), chaingraph, searchIndex,
  chainFixtures: load('chain-fixtures.json'),
  fvStatusIndex: load('mcp/fv-status-index.json') ?? { entries: [] },
  recipes: load('mcp/recipes.json'), showcasePrompts: load('mcp/showcase-prompts.json'),
  describeMap: load('mcp/static/tool-describe.json'),
  lifecycle: load('mcp/lifecycle.json') ?? { default: 'Active', overrides: {} },
  inputSpecs: load('mcp/input-schemas.json'),
  utilityIndex: load('mcp/utility-tool-index.json'),
};

async function findTool(data, query) {
  const server = buildServer(data, {});
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  await clientT.start();
  const pending = new Map();
  clientT.onmessage = (m) => { if (m && m.id !== undefined && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const rpc = (id, method, params) => new Promise((r) => { pending.set(id, r); clientT.send({ jsonrpc: '2.0', id, method, params }); });
  await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'parent-chains-test', version: '1' } });
  await clientT.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const res = await rpc(2, 'tools/call', { name: 'find_tool', arguments: { query, top_n: 20 } });
  await clientT.close(); await server.close();
  return res.result;
}

const withMap = await findTool({ ...baseData, nodeParentChains: pc }, multi.mcp_name + ' ' + none.mcp_name);
const rows = withMap?.structuredContent?.tools ?? [];
const mRow = rows.find((r) => r.tool_id === multi.tool_id);
const nRow = rows.find((r) => r.tool_id === none.tool_id);
check('multi node returned by find_tool', !!mRow);
check('multi node: structuredContent parent_chains == generated map', JSON.stringify(mRow?.parent_chains) === JSON.stringify(listed));
check('no-chain node returned by find_tool', !!nRow);
check('no-chain node: parent_chains key present and []', !!nRow && Array.isArray(nRow.parent_chains) && nRow.parent_chains.length === 0);
const rawText = withMap?.content?.[0]?.text ?? '';
const textRows = JSON.parse(rawText.slice(0, rawText.lastIndexOf('\n')) || 'null'); // last line = DISPATCH_STEER
const tText = Array.isArray(textRows) ? textRows : textRows?.tools;
check('text JSON mirrors structuredContent parent_chains',
  Array.isArray(tText) && JSON.stringify(tText.map((r) => r.parent_chains)) === JSON.stringify(rows.map((r) => r.parent_chains)));
check('every row carries the parent_chains key', rows.length > 0 && rows.every((r) => Array.isArray(r.parent_chains)));

// Additive only: with the map absent, the SAME query returns identical rows minus the key
// (ranking, scores, why_matched untouched), and parent_chains degrades to [].
const without = await findTool({ ...baseData, nodeParentChains: null }, multi.mcp_name + ' ' + none.mcp_name);
const rows0 = without?.structuredContent?.tools ?? [];
const strip = (rs) => JSON.stringify(rs.map(({ parent_chains, ...r }) => r));
check('ranking/scores/why_matched byte-identical with and without the map', strip(rows) === strip(rows0));
check('map absent: parent_chains is [] on every row', rows0.length > 0 && rows0.every((r) => Array.isArray(r.parent_chains) && !r.parent_chains.length));

console.log(failed ? `\n✗ test-find-tool-parent-chains FAILED (${failed})` : '\n✅ test-find-tool-parent-chains OK');
process.exit(failed ? 1 : 0);
