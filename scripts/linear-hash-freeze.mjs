#!/usr/bin/env node
// linear-hash-freeze.mjs — OCG v0.8 gate 3 (LINEAR-HASH-FREEZE).
//
// Every existing chain is LINEAR (no decision gates). v0.8 adds gates + new
// composite_policy/composite_output keys, but ALL of those keys are
// CONDITIONAL-PRESENCE (emitted only when a chain has >=1 gate). Therefore NO
// linear chain's composite_execution_hash may move. This gate is the proof:
// it captures a golden composite_execution_hash for every fixture-runnable
// linear chain BEFORE the v0.8 change (committed first, separately), and fails
// if any hash moves after.
//
// Uses the embedded runChain (byte-identical to the Worker run_chain server
// path — enforced by the surface-parity gate), so it needs no network / MCP
// transport and is fully deterministic.
//
// Usage:
//   node scripts/linear-hash-freeze.mjs --capture   # write goldens (pre-change, once)
//   node scripts/linear-hash-freeze.mjs             # verify goldens unchanged (CI)

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runChain } from '../embed/runChain.mjs';
import { getKernel } from '../kernels/index.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = resolve(ROOT, 'data');
const GOLDENS = resolve(ROOT, 'test', 'linear-hash-freeze.goldens.json');

const rd = (p) => JSON.parse(readFileSync(resolve(DATA, p), 'utf8'));
const chaingraph = rd('chaingraph/chaingraph.json');
const fixtures = rd('chain-fixtures.json');
const deps = { getKernel, chaingraph, fixtures };

async function captureAll() {
  const out = {};
  for (const chainName of Object.keys(fixtures)) {
    // Skip chains not in the catalog (fixtures may outlive a renamed chain).
    if (!(chaingraph.chains ?? []).some((c) => c.name === chainName)) continue;
    try {
      const r = await runChain(chainName, undefined, deps);
      if (r.composite_execution_hash) {
        out[chainName] = { composite_execution_hash: r.composite_execution_hash, steps_ran: r.steps_ran };
      }
    } catch { /* unrunnable chain — not a golden */ }
  }
  return out;
}

// ── VENDOR-GOLDEN-RECAPTURE-AUTO-1: attribution mode ─────────────────────────
// `--recapture-if-explained --base <dir> [--root <dir>]` — <dir> is a checkout of the
// PREVIOUS vendored tree (the PR's merge base); --root (default: this repo) is the new
// tree. Every golden chain is run with each tree's own embedded runChain. A moved chain
// is EXPLAINED only when every step that differs between the two runs has the same
// tool_id + status and a vendored kernel file (kernels/<tool_id>.kernel.mjs) whose bytes
// differ between the trees, and the base run still equals the golden. All moved chains
// explained -> only those golden entries are rewritten, exit 0. Anything else -> nothing
// is written, the unexplained chains/steps are printed, exit 1.

const short = (h) => (h ? String(h).slice(0, 12) : 'none');

async function loadTree(root) {
  const rdT = (p) => JSON.parse(readFileSync(resolve(root, 'data', p), 'utf8'));
  const { runChain: run } = await import(pathToFileURL(resolve(root, 'embed', 'runChain.mjs')).href);
  const { getKernel: gk } = await import(pathToFileURL(resolve(root, 'kernels', 'index.mjs')).href);
  return { root, run, chaingraph: rdT('chaingraph/chaingraph.json'), fixtures: rdT('chain-fixtures.json'), getKernel: gk };
}

async function runTree(tree, names) {
  const deps = { getKernel: tree.getKernel, chaingraph: tree.chaingraph, fixtures: tree.fixtures };
  const out = {};
  for (const name of names) {
    try {
      const r = await tree.run(name, undefined, deps);
      if (r.composite_execution_hash) {
        out[name] = {
          composite: r.composite_execution_hash,
          steps_ran: r.steps_ran,
          steps: (r.steps ?? []).map((s) => ({ order: s.order, tool_id: s.tool_id, status: s.status, execution_hash: s.execution_hash ?? null })),
        };
      }
    } catch { /* unrunnable on this tree */ }
  }
  return out;
}

function kernelBytes(root, toolId) {
  try { return readFileSync(resolve(root, 'kernels', `${toolId}.kernel.mjs`)); } catch { return null; }
}
function kernelChanged(baseRoot, newRoot, toolId) {
  const a = kernelBytes(baseRoot, toolId), b = kernelBytes(newRoot, toolId);
  if (a === null && b === null) return false;
  if (a === null || b === null) return true;
  return !a.equals(b);
}

// Pure attribution core (selftested). Returns { explained:[{chain,old,new,steps}], unexplained:[{chain,reason}] }.
function attribute({ goldens, baseRuns, newRuns, kernelChangedFn }) {
  const explained = [], unexplained = [];
  for (const chain of Object.keys(goldens)) {
    const want = goldens[chain].composite_execution_hash;
    const nu = newRuns[chain];
    if (!nu) { unexplained.push({ chain, reason: 'ran before (golden) but no longer runs on the new tree' }); continue; }
    if (nu.composite === want) continue; // unmoved
    const ba = baseRuns[chain];
    if (!ba) { unexplained.push({ chain, reason: 'does not run on the base tree, so the move cannot be attributed' }); continue; }
    if (ba.composite !== want) { unexplained.push({ chain, reason: `base tree composite ${short(ba.composite)} != golden ${short(want)}; base was already red` }); continue; }
    if (ba.steps.length !== nu.steps.length) { unexplained.push({ chain, reason: `step count ${ba.steps.length} -> ${nu.steps.length}` }); continue; }
    const moved = [], bad = [];
    for (let i = 0; i < nu.steps.length; i++) {
      const a = ba.steps[i], b = nu.steps[i];
      if (a.tool_id === b.tool_id && a.status === b.status && a.execution_hash === b.execution_hash) continue;
      if (a.tool_id !== b.tool_id) { bad.push(`step ${b.order} tool_id ${a.tool_id} -> ${b.tool_id}`); continue; }
      if (a.status !== b.status) { bad.push(`step ${b.order} ${b.tool_id} status ${a.status} -> ${b.status}`); continue; }
      if (kernelChangedFn(b.tool_id)) moved.push(`step ${b.order} ${b.tool_id} (kernel changed)`);
      else bad.push(`step ${b.order} ${b.tool_id} hash moved ${short(a.execution_hash)} -> ${short(b.execution_hash)} with NO kernel change`);
    }
    if (bad.length || moved.length === 0) {
      unexplained.push({ chain, reason: bad.length ? bad.join('; ') : 'composite moved but no step differs' });
    } else {
      explained.push({ chain, old: want, new: nu.composite, steps_ran: nu.steps_ran, steps: moved });
    }
  }
  return { explained, unexplained };
}

async function recaptureIfExplained(argv) {
  const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const baseDir = opt('--base');
  const rootDir = resolve(opt('--root') ?? ROOT);
  if (!baseDir) { console.error('✗ --recapture-if-explained needs --base <previous vendored tree dir>'); process.exit(2); }
  const base = resolve(baseDir);
  const goldensPath = resolve(rootDir, 'test', 'linear-hash-freeze.goldens.json');
  let goldens;
  try { goldens = JSON.parse(readFileSync(goldensPath, 'utf8')); }
  catch { console.error('✗ goldens missing in the new tree.'); process.exit(2); }
  const names = Object.keys(goldens);
  const [baseTree, newTree] = [await loadTree(base), await loadTree(rootDir)];
  const baseRuns = await runTree(baseTree, names);
  const newRuns = await runTree(newTree, names);
  const { explained, unexplained } = attribute({ goldens, baseRuns, newRuns, kernelChangedFn: (id) => kernelChanged(base, rootDir, id) });
  if (unexplained.length) {
    for (const u of unexplained) console.log(`unexplained ${u.chain}: ${u.reason}`);
    console.error(`✗ LINEAR-HASH-FREEZE recapture REFUSED: ${unexplained.length} chain(s) moved or failed with no kernel-change explanation. Nothing written.`);
    process.exit(1);
  }
  for (const e of explained) {
    goldens[e.chain] = { composite_execution_hash: e.new, steps_ran: e.steps_ran };
    console.log(`chain ${e.chain} ${short(e.old)}→${short(e.new)}; ${e.steps.join('; ')}`);
  }
  if (explained.length) writeFileSync(goldensPath, JSON.stringify(goldens, null, 2) + '\n');
  console.log(`✅ recapture: ${explained.length} moved chain(s) re-captured, every move explained by a vendored kernel change; ${names.length - explained.length} unmoved goldens untouched.`);
}

async function main() {
  const mode = process.argv[2];
  if (mode === '--recapture-if-explained') { await recaptureIfExplained(process.argv.slice(2)); return; }
  const current = await captureAll();
  const count = Object.keys(current).length;

  if (mode === '--capture') {
    writeFileSync(GOLDENS, JSON.stringify(current, null, 2) + '\n');
    console.log(`✅ captured ${count} linear-chain composite goldens → test/linear-hash-freeze.goldens.json`);
    return;
  }

  let goldens;
  try {
    goldens = JSON.parse(readFileSync(GOLDENS, 'utf8'));
  } catch {
    console.error('✗ goldens missing — run `node scripts/linear-hash-freeze.mjs --capture` (pre-change) first.');
    process.exit(1);
  }

  let failed = 0;
  const gk = Object.keys(goldens);
  if (gk.length < 10) {
    console.error(`✗ only ${gk.length} goldens recorded — the freeze set MUST cover >=10 linear chains.`);
    failed++;
  }
  for (const chain of gk) {
    const want = goldens[chain].composite_execution_hash;
    const got = current[chain]?.composite_execution_hash ?? null;
    if (got !== want) {
      console.error(`✗ ${chain}: composite hash MOVED\n    golden:  ${want}\n    current: ${got}`);
      failed++;
    }
  }
  if (failed) {
    console.error(`\n✗ LINEAR-HASH-FREEZE: ${failed} problem(s). A linear chain's composite_execution_hash changed — v0.8 keys must be conditional-presence (gated chains only).`);
    process.exit(1);
  }
  console.log(`✅ LINEAR-HASH-FREEZE: all ${gk.length} linear composite hashes unchanged.`);
}

main().catch((e) => { console.error('✗ linear-hash-freeze ERROR:', e); process.exit(1); });
