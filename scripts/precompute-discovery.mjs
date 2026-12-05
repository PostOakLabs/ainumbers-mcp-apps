// Build-time precompute of the static MCP discovery responses.
//
// WHY: the Worker runs on the Cloudflare FREE plan (low per-invocation CPU). buildServer()
// registers ~160 tools and the SDK converts every tool's zod schema -> JSON Schema on each
// tools/list — rebuilding that per request on a cold isolate trips Cloudflare error 1102
// (exceeded CPU). These four discovery responses are immutable per deploy, so we capture them
// ONCE here (Node, unlimited CPU) and the Worker serves them statically — never rebuilding the
// server for initialize/tools/list/resources/list/prompts/list. Only tools/call still builds.
//
// HOW: import the REAL buildServer from worker.mjs and drive it through an in-memory transport
// at the RAW JSON-RPC layer (not the high-level Client, which validates and would strip
// execution/_meta/defaultConfig fields). The captured bytes therefore equal what the Worker's
// SDK path emits today — verified by a byte-diff against a live server in CI/local.
//
// Run:  node scripts/precompute-discovery.mjs   (also invoked at the end of generate.mjs)

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer, widgetGlue, stripCspMeta, HOT_TOOLS, orderToolsHotFirst, CALL_TOOL_NAME } from '../worker.mjs';
import { PILOT } from '../pilot.mjs';
import { lintRequired } from './lib/mcp-tool-lint.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = resolve(ROOT, 'data');

// Replicate worker.mjs loadData() from disk (env.ASSETS -> filesystem). Must produce the
// same shape buildServer expects: { manifests, widgets, catalog, chaingraph, searchIndex }.
function loadDataFromDisk() {
  const get = (p) => readFileSync(resolve(DATA, p), 'utf8');
  const glue = widgetGlue(get('ext-apps-inline.js'));
  const manifests = {}, widgets = {};
  for (const slug of PILOT) {
    manifests[slug] = JSON.parse(get('manifests/' + slug + '.manifest.json'));
    widgets[slug] = stripCspMeta(get('tools/' + slug + '.html')) + glue;
  }
  let fvStatusIndex = { entries: [] };
  try { fvStatusIndex = JSON.parse(get('mcp/fv-status-index.json')); } catch { /* none yet */ }
  let recipes = null;
  try { recipes = JSON.parse(get('mcp/recipes.json')); } catch { /* none yet — suite_howto/prompt loop degrade; generate.mjs self-check is the loud gate */ }
  let showcasePrompts = null;
  try { showcasePrompts = JSON.parse(get('mcp/showcase-prompts.json')); } catch { /* none yet — showcase prompt loop degrades; generate.mjs self-check is the loud gate */ }
  // MCP-TOOLSLIST-TRIM-DESCRIBE-1: give buildServer's describe_tool the same vendored inputs the
  // worker's dispatch path uses. Both tolerant: a first-ever run has no describe map yet (this
  // script writes it), and lifecycle.json is optional by contract (defaults to all-Active).
  let describeMap = null;
  try { describeMap = JSON.parse(get('mcp/static/tool-describe.json')); } catch { /* first run — written below */ }
  let lifecycle = { default: 'Active', overrides: {} };
  try { lifecycle = JSON.parse(get('mcp/lifecycle.json')); } catch { /* none yet */ }
  // Node Views (MCP-APPS-NODE-VIEWS-1): the generated ui:// resource set + the verbatim page
  // reader, mirroring worker.mjs loadData(). Tolerant: a pre-row tree has no node-views.json —
  // buildServer then registers zero views (tools/list carries no node _meta.ui, resources/list
  // no ui://ainumbers/node/ entries) and this script's output is unchanged.
  let nodeViews = null;
  try { nodeViews = JSON.parse(get('mcp/node-views.json')); } catch { /* pre-row — no views */ }
  const loadNodeView = async (toolId) => readFileSync(resolve(DATA, 'chaingraph', 'pages', toolId + '.html'), 'utf8');
  // MCP-TOOL-SCHEMA-PARAMS-1: mirror worker.mjs loadData() — tolerant, null degrades to free-form.
  let inputSpecs = null;
  try { inputSpecs = JSON.parse(get('mcp/input-schemas.json')); } catch { /* pre-row tree */ }
  return {
    manifests, inputSpecs, widgets,
    catalog: JSON.parse(get('mcp/catalog.json')),
    chaingraph: JSON.parse(get('chaingraph/chaingraph.json')),
    searchIndex: JSON.parse(get('search-index.json')),
    fvStatusIndex,
    recipes,
    showcasePrompts,
    describeMap,
    lifecycle,
    nodeViews,
    loadNodeView,
  };
}

export async function precomputeDiscovery() {
  const data = loadDataFromDisk();
  const server = buildServer(data);

  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  await clientT.start();

  // Raw JSON-RPC over the transport: resolve on the response whose id matches.
  const pending = new Map();
  clientT.onmessage = (msg) => {
    if (msg && msg.id !== undefined && pending.has(msg.id)) {
      const { resolve: r } = pending.get(msg.id);
      pending.delete(msg.id);
      r(msg);
    }
  };
  const rpc = (method, params, id) => new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    clientT.send({ jsonrpc: '2.0', id, method, params });
  });

  // Handshake (McpServer requires initialize before list calls).
  const initMsg = await rpc('initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'precompute', version: '1' },
  }, 0);
  await clientT.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

  const toolsMsg = await rpc('tools/list', {}, 1);

  // Tool deprecation lifecycle (§M2.2) — tools/list is served from THESE precomputed static
  // bytes at runtime (worker.mjs STATIC_DISCOVERY_METHODS fast path), so lifecycle_status must be
  // baked in here, not injected per-request. A Removed tool is DROPPED from the advertised set
  // entirely (tools/call also rejects it at request time — worker.mjs lifecycleStatusOf gate —
  // so tools/list and tools/call stay in agreement). Deprecated tools stay listed + callable,
  // just flagged (advisory).
  let lifecycle = { default: 'Active', overrides: {} };
  try { lifecycle = JSON.parse(readFileSync(resolve(DATA, 'mcp', 'lifecycle.json'), 'utf8')); } catch { /* none yet */ }
  const lifecycleStatusOf = (name) => lifecycle.overrides?.[name] ?? lifecycle.default ?? 'Active';
  toolsMsg.result.tools = toolsMsg.result.tools.filter((t) => lifecycleStatusOf(t.name) !== 'Removed');
  for (const t of toolsMsg.result.tools) t.lifecycle_status = lifecycleStatusOf(t.name);

  // CGMCP-TOOLSCHEMA-400-CURE-1 — draft 2020-12 schema declaration. The SDK's zod->JSON Schema
  // conversion stamps EVERY inputSchema/outputSchema with `$schema:
  // "http://json-schema.org/draft-07/schema#"`. The Anthropic API validates served tool schemas
  // against the JSON Schema draft 2020-12 META-schema with the full catalogue loaded
  // (ENABLE_TOOL_SEARCH=false / alwaysLoad) and hard-400s on the first offender
  // (`tools.41.custom.input_schema: JSON schema is invalid. It must match JSON Schema draft
  // 2020-12`, measured 2026-10-21). The schema BODIES are 2020-12-clean (ajv draft-2020-12
  // meta-schema sweep: 721/721 invalid ONLY on the declared $schema, 0 invalid once it is
  // re-declared), so the cure is exactly to re-declare the dialect: draft-07 $schema -> the
  // draft 2020-12 URI. Mirrored at runtime on the SDK fallback path in worker.mjs
  // (SCHEMA_DIALECT_2020) so the two paths stay byte-agreeable answers.
  // VENDOR-507-PIPEUNION-CURE-1 — normalize pipe-union `type` values. Kernel doc-comments carry
  // `match_column?: string|number|null`-shaped annotations that the schema pipeline emits
  // VERBATIM as a JSON Schema `type` value (`type: "string|number|null"`). A string `type` with
  // a `|` is invalid under the draft 2020-12 meta-schema (`type` must be a single primitive or
  // an array of primitives) — the Anthropic API hard-400s on the first offender even after the
  // $schema cure above. The JSON-Schema-valid form of `a|b|null` is the type ARRAY
  // ["a","b","null"] (anyOf is equivalent but array form preserves the authoring order and is
  // byte-cheaper). Mirrored at runtime on the SDK fallback path in worker.mjs so the two paths
  // stay byte-agreeable answers.
  const normalizePipeUnionTypes = (node) => {
    if (Array.isArray(node)) { for (const item of node) normalizePipeUnionTypes(item); return; }
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (key === 'type' && typeof value === 'string' && value.includes('|')) {
        node.type = value.split('|').map((s) => s.trim()).filter(Boolean);
      } else if (value && typeof value === 'object') {
        normalizePipeUnionTypes(value);
      }
    }
  };
  for (const t of toolsMsg.result.tools) {
    for (const slot of [t.inputSchema, t.outputSchema]) {
      if (slot && typeof slot === 'object' && typeof slot.$schema === 'string' && slot.$schema.includes('draft-07')) {
        slot.$schema = 'https://json-schema.org/draft/2020-12/schema';
      }
      normalizePipeUnionTypes(slot);
    }
  }

  // outputSchema (§M1.4) — read-only projection from repo/manifests/*, attach when present.
  let outputSchemas = {};
  try { outputSchemas = JSON.parse(readFileSync(resolve(DATA, 'mcp', 'output-schemas.json'), 'utf8')); } catch { /* none yet */ }
  for (const t of toolsMsg.result.tools) if (outputSchemas[t.name]) t.outputSchema = outputSchemas[t.name];

  // TOOL-ANNOTATIONS-AUDIT-1: fail LOUDLY instead of dropping. A tool without a title, one of the
  // four hints or a root-object outputSchema used to fall silently out of the dispatch allowlist
  // (fail-closed below) and ship a thinner definition; now the generate step refuses to emit.
  // Schemas here are either the manifest projection above or the worker's minimal root-object
  // declaration (buildServer MINIMAL_OUTPUT_SCHEMA) for tools that have no manifest output_schema.
  {
    const bad = toolsMsg.result.tools
      .map((t) => ({ name: t.name, errs: lintRequired(t).filter((f) => f.level === 'error').map((f) => f.msg) }))
      .filter((r) => r.errs.length);
    if (bad.length) {
      throw new Error('precompute-discovery: ' + bad.length + ' of ' + toolsMsg.result.tools.length
        + ' tools fail required mode (title / four hints / outputSchema): '
        + bad.slice(0, 8).map((r) => r.name + ' [' + r.errs.join('; ') + ']').join(' | '));
    }
  }

  // ── MCP-TOOLSLIST-TRIM-DESCRIBE-1 ────────────────────────────────────────────────────────────
  // (1) Capture the FULL definitions (outputSchema still attached, descriptions still original)
  //     into the describe map describe_tool serves: data/mcp/static/tool-describe.json. Exactly
  //     the keys describe_tool's outputSchema declares — transport hints (cacheHint,
  //     defaultConfig) are deliberately not part of a definition.
  // (2) Trim outputSchema OUT of every list entry (597 tools ≈ 463KB of the 2.24MB reply), and
  //     append to each trimmed description EXACTLY ONE pointer sentence — the manifest prose
  //     itself is never rewritten. The map above keeps the original description + schema, so
  //     describe_tool("<name>") returns the definition the list no longer carries.
  const trimStats = { tools: toolsMsg.result.tools.length, trimmed: 0, outputSchemaBytes: 0, pointerBytes: 0 };
  const describeEntries = toolsMsg.result.tools.map((t) => {
    const def = { name: t.name, description: t.description, inputSchema: t.inputSchema };
    if (t.outputSchema !== undefined) { def.outputSchema = t.outputSchema; }
    if (t.annotations !== undefined) { def.annotations = t.annotations; }
    return def;
  });
  for (const t of toolsMsg.result.tools) {
    if (t.outputSchema === undefined) continue;
    const dropped = JSON.stringify(t.outputSchema);
    trimStats.outputSchemaBytes += dropped.length;
    delete t.outputSchema;
    // describe_tool itself is THE pointer target: its own (SDK-declared, self-describing) schema
    // is reachable by describing it — pointing it at itself would read as a bug, so no sentence.
    if (t.name !== 'describe_tool') {
      const pointer = ' Output schema: call describe_tool("' + t.name + '").';
      t.description += pointer;
      trimStats.trimmed++;
      trimStats.pointerBytes += pointer.length;
    }
  }
  const describeMapOut = {};
  for (const def of describeEntries) describeMapOut[def.name] = def; // registration order (page order); names unique (check-tool-names gate)

  // ttlMs cache metadata (§M1.5) — every AINumbers tool is deterministic pure compute (CONTRACT
  // zero-fetch/zero-side-effect invariant: same inputs -> same execution_hash, forever), so a
  // conservative client-side cache is always safe to advertise. The cache KEY a client should use
  // is the RFC 8785/JCS canonical `policy_parameters` preimage (the same preimage execution_hash is
  // derived from) — never wall-clock, never a session id. The worker holds no server-side cache
  // (stays stateless); this is metadata only.
  const TTL_MS = 86400000; // 24h — conservative; a tool's compute never changes for the same input.
  for (const t of toolsMsg.result.tools) {
    t.cacheHint = { ttlMs: TTL_MS, cacheKey: 'input_hash', note: 'cache by the JCS-canonical policy_parameters hash only; never by wall-clock or session' };
  }

  // SEP-2549 `CacheableResult` (2026-07-28 changelog, minor change 5): the RESULT object of every
  // list method carries `ttlMs` (freshness hint, ms) and `cacheScope` ("public" | "private"). These
  // are RESULT-level fields — a different shape from the per-tool `cacheHint` above and from the
  // per-item `_meta.ttlMs` worker.mjs puts on resource descriptors; all three coexist (additive).
  // One number per list, defined once here and consumed by frame() below.
  const RESULT_TTL_MS = {
    'tools/list':     TTL_MS,   // 24h — the SAME constant the per-tool cacheHint advertises, not a second number
    'prompts/list':   TTL_MS,   // 24h — prompts are generated from the same static definitions as the tools
    'resources/list': 21600000, // 6h — matches worker.mjs's TOOL_TTL_MS on the tool:// descriptors this list serves
  };
  // "public" for all three: every list is byte-identical for every caller (no per-caller bytes), so a
  // shared cache can hold one copy — the same reasoning the worker already records for resources/read.
  const RESULT_CACHE_SCOPE = 'public';

  // ⛔ NO `defaultConfig:{defer_loading:true}` ON THE DEFAULT LIST (MCP-REACH-DISPATCH-1 D4).
  // Measured 2026-09-24: 15,620 B per full walk for a field NO host reads — `defer_loading` is a
  // CLIENT-side setting in both documented implementations (Anthropic `mcp_toolset.default_config`,
  // OpenAI `defer_loading` + `tool_search`); named toolsets (retired, TOOLSETS-RETIRE-1) used to
  // set it on their own non-advertised entries.
  //
  // MCP-REACH-DISPATCH-1 D2 — hot tools to page-1 positions 1-13, via the ONE ordering function
  // worker.mjs's runtime fallback path also calls. Applied BEFORE framing, so every artifact below
  // (default list, profile lists, the paginated pages the worker slices out of these bytes) shares
  // one order. Registration order had left the hot set at positions 17-34 (R-P6).
  toolsMsg.result.tools = orderToolsHotFirst(toolsMsg.result.tools);

  // MCP-REACH-DISPATCH-1 D1 — the GENERATED dispatch allowlist. Derived here, from the SAME tool
  // definitions the list serves, so it can never drift from what is advertised: every tool whose
  // annotations say readOnlyHint===true AND openWorldHint===false, minus call_tool itself.
  // ⛔ FAIL CLOSED: a tool missing either annotation is EXCLUDED, because "unannotated" and
  // "harmless" are different claims. Measured 2026-09-24: 722/722 tools carry both hints; 712 are
  // eligible and 10 are not (8 not read-only + 2 open-world).
  const allowTools = [];
  const excludedTools = [];
  for (const t of toolsMsg.result.tools) {
    if (t.name === CALL_TOOL_NAME) continue;
    const a = t.annotations ?? {};
    if (a.readOnlyHint === true && a.openWorldHint === false) allowTools.push(t.name);
    else excludedTools.push(t.name);
  }

  // MCP-REACH-DISPATCH-1 D1 — the non-node tool index for find_tool. search-index.json (vendored
  // from the site repo) indexes ChainGraph NODES only, so before this file no discovery tool could
  // name a utility or widget tool. Emitted for exactly those: every served tool that is not a node
  // mcp_name. Descriptions are capped — find_tool returns at most 3 of these per call.
  const nodeNames = new Set((data.chaingraph?.nodes ?? []).map((n) => n.mcp_name).filter(Boolean));
  const utilityIndexTools = toolsMsg.result.tools
    .filter((t) => !nodeNames.has(t.name))
    .map((t) => ({ name: t.name, title: t.title ?? null, description: String(t.description ?? '').slice(0, 400) }));

  let resources = [], prompts = [];
  try { resources = (await rpc('resources/list', {}, 2)).result.resources ?? []; } catch { /* none */ }
  try { prompts   = (await rpc('prompts/list',   {}, 3)).result.prompts   ?? []; } catch { /* none */ }

  await clientT.close(); await server.close();

  // initialize result is constant per deploy EXCEPT protocolVersion (echoes the client's
  // requested version at runtime). Store capabilities + serverInfo; the Worker fills
  // protocolVersion from the live request.
  const initResult = initMsg.result;

  mkdirSync(resolve(DATA, 'mcp', 'static'), { recursive: true });
  const w = (name, obj) => writeFileSync(resolve(DATA, 'mcp', 'static', name), JSON.stringify(obj) + '\n');
  // initialize stays a small parsed object (protocolVersion is echoed from the live request).
  // MCP-REACH-DISPATCH-1 D2: `instructions` is captured from the REAL server result (McpServer was
  // constructed with SERVER_INSTRUCTIONS), never re-typed here — worker.mjs serves these bytes on
  // both `initialize` and `server/discover`, so all three surfaces carry one string by construction.
  if (initResult.instructions && initResult.instructions.length > 600) {
    throw new Error('precompute: initialize.instructions is ' + initResult.instructions.length
      + ' chars — the MCP-REACH-DISPATCH-1 D2 bound is 600 (it is prepended to model context every session)');
  }
  w('initialize.json', { protocolVersion: initResult.protocolVersion, capabilities: initResult.capabilities, serverInfo: initResult.serverInfo,
                         ...(initResult.instructions ? { instructions: initResult.instructions } : {}) });

  // MCP-REACH-DISPATCH-1 D1 — the dispatch allowlist, one directory up from the static bytes
  // (worker.mjs getDispatchAllowlist reads mcp/dispatch-allowlist.json). Sorted for a stable diff.
  mkdirSync(resolve(DATA, 'mcp'), { recursive: true });
  writeFileSync(resolve(DATA, 'mcp', 'dispatch-allowlist.json'), JSON.stringify({
    generated_by: 'scripts/precompute-discovery.mjs (MCP-REACH-DISPATCH-1 D1)',
    rule: 'annotations.readOnlyHint === true && annotations.openWorldHint === false, minus ' + CALL_TOOL_NAME + '; a tool missing either annotation is excluded (fail closed)',
    tool_count: allowTools.length,
    excluded_count: excludedTools.length,
    excluded: [...excludedTools].sort(),
    tools: [...allowTools].sort(),
  }, null, 2) + '\n');
  writeFileSync(resolve(DATA, 'mcp', 'utility-tool-index.json'), JSON.stringify({
    generated_by: 'scripts/precompute-discovery.mjs (MCP-REACH-DISPATCH-1 D1)',
    note: 'non-node (utility + PILOT widget) tools, so find_tool can name them; search-index.json covers nodes only',
    tool_count: utilityIndexTools.length,
    tools: utilityIndexTools,
  }) + '\n');

  // LIST responses → PRE-FRAMED SSE text with an id placeholder, so the Worker serves them with a
  // single string replace (no JSON.parse / no re-stringify of the ~330KB tools/list on a cold
  // isolate). id is placed FIRST so the splice scans only ~25 chars. The framed JSON is byte-for-
  // byte what the Worker emitted before (envelope {jsonrpc,id,result} + the same result object), so
  // served output is unchanged — verified by byte-diff. Assert the placeholder is unique (never
  // appears inside the payload itself).
  const ID_PLACEHOLDER = '__OCG_ID__';
  const wtxt = (name, str) => writeFileSync(resolve(DATA, 'mcp', 'static', name), str);
  // ⭐ THE SINGLE FRAMING POINT for tools/list, resources/list and prompts/list. `resultType` is
  // stamped HERE, once, rather than on 548 tools — the FINAL text requires "The result MUST
  // include a resultType field", and "complete" is the defined value for a finished result
  // (MCP728-CONFORM-FIX-2). The worker's SDK fallback path stamps the same field the same way,
  // so static bytes and SDK output stay in agreement. The SEP-2549 `ttlMs`/`cacheScope` pair rides
  // the same single point, in this key order — `resultType`, `ttlMs`, `cacheScope`, then the list —
  // which keeps the `"result":{"resultType":"complete",` prologue worker.mjs splices `total` into.
  const frame = (label, resultObj, ttlMs) => {
    if (typeof ttlMs !== 'number' || !(ttlMs > 0)) throw new Error('precompute: no SEP-2549 ttlMs for ' + label);
    const txt = 'event: message\ndata: {"jsonrpc":"2.0","id":' + ID_PLACEHOLDER + ',"result":' + JSON.stringify({ resultType: 'complete', ttlMs, cacheScope: RESULT_CACHE_SCOPE, ...resultObj }) + '}\n\n';
    if (txt.split(ID_PLACEHOLDER).length !== 2) throw new Error('precompute: id placeholder collision in ' + label + ' — choose a more unique ID_PLACEHOLDER');
    return txt;
  };
  wtxt('tools-list.sse.txt',     frame('tools/list',     { tools: toolsMsg.result.tools }, RESULT_TTL_MS['tools/list']));
  // MCP-LITE-PROFILE-1: the lite discovery template — the SAME trimmed, captured tools array
  // filtered to the discovery set, framed by the SAME single framing point (identical envelope,
  // ttlMs, cacheScope; same pagination-ready generated shape). Nothing hand-typed: names filter
  // the registration order, descriptions keep their interpolated counts (A5.3). Served by
  // worker.mjs only when the request URL carries ?profile=lite; the default template above is
  // untouched, so every gate reading it (surface-parity, build-mcp-parity, invariants) is
  // unaffected. A name missing from the served set fails the build LOUD here rather than serving
  // a silently-shrunken lite profile.
  const LITE_TOOL_NAMES = ['find_tool', 'describe_tool', 'call_tool', 'list_ainumbers_tools'];
  const liteByName = new Map(toolsMsg.result.tools.map((t) => [t.name, t]));
  const liteMissing = LITE_TOOL_NAMES.filter((n) => !liteByName.has(n));
  if (liteMissing.length) throw new Error('precompute: lite profile tool(s) absent from the served set: ' + liteMissing.join(', ') + ' — update LITE_TOOL_NAMES or re-register the tool.');
  wtxt('tools-list-lite.sse.txt', frame('tools/list', { tools: LITE_TOOL_NAMES.map((n) => liteByName.get(n)) }, RESULT_TTL_MS['tools/list']));
  wtxt('resources-list.sse.txt', frame('resources/list', { resources },                   RESULT_TTL_MS['resources/list']));
  wtxt('prompts-list.sse.txt',   frame('prompts/list',   { prompts },                     RESULT_TTL_MS['prompts/list']));

  // describe_tool map (MCP-TOOLSLIST-TRIM-DESCRIBE-1) — one entry per SERVED (non-Removed) tool,
  // keyed by mcp_name, single-line JSON so the worker's O(entry) extractor can slice it without a
  // full-map parse (worker.mjs getDescribeTemplate/extractDescribeEntry).
  writeFileSync(resolve(DATA, 'mcp', 'static', 'tool-describe.json'), JSON.stringify(describeMapOut));
  console.log('tools/list trim: dropped outputSchema from ' + trimStats.trimmed + '/' + trimStats.tools
    + ' entries (' + trimStats.outputSchemaBytes + 'B of schemas out, +' + trimStats.pointerBytes
    + 'B of pointer sentences in); describe map: ' + Object.keys(describeMapOut).length
    + ' entries -> data/mcp/static/tool-describe.json');

  console.log('dispatch allowlist: ' + allowTools.length + ' eligible, ' + excludedTools.length
    + ' excluded -> data/mcp/dispatch-allowlist.json; utility index: ' + utilityIndexTools.length
    + ' non-node tools -> data/mcp/utility-tool-index.json');
  return { tools: toolsMsg.result.tools.length, resources: resources.length, prompts: prompts.length,
           dispatchAllowlist: allowTools.length, dispatchExcluded: excludedTools.length };
}

// Standalone invocation
if (process.argv[1] && process.argv[1].endsWith('precompute-discovery.mjs')) {
  precomputeDiscovery()
    .then((r) => console.log('precomputed discovery static responses:', r))
    .catch((e) => { console.error('precompute-discovery FAILED:', e); process.exit(1); });
}
