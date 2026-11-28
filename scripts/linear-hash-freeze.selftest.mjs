#!/usr/bin/env node
// linear-hash-freeze.selftest.mjs — VENDOR-GOLDEN-RECAPTURE-AUTO-1.
// Drives `linear-hash-freeze.mjs --recapture-if-explained` end-to-end against synthetic
// trees (stub runChain: step hash = sha256(kernel bytes + chain name + per-tool salt)),
// and tests the workflow's force-push guard text with a stub `gh`.
//   (a) one kernel changes, one chain step moves  -> re-captured, exit 0
//   (b) a chain moves with no kernel change        -> exit non-zero, nothing written
//   (c) a kernel changes but a different step moves -> exit non-zero, nothing written
//   (d) unmoved goldens stay byte-identical
//   (e) a chain that ran before and now fails      -> exit non-zero, nothing written
//   (f) guard: a PR branch with a non-App commit is skipped; App-only is not.

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = resolve(HERE, 'linear-hash-freeze.mjs');
const WORKFLOW = resolve(HERE, '..', '.github', 'workflows', 'vendor-freshness-schedule.yml');
const sha = (s) => createHash('sha256').update(s).digest('hex');
let failed = 0;
const ok = (cond, msg) => { if (cond) console.log('  ok  ' + msg); else { console.error('  FAIL ' + msg); failed++; } };

const STUB_RUNCHAIN = `import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sha = (s) => createHash('sha256').update(s).digest('hex');
export async function runChain(name, _inputs, deps) {
  const chain = deps.chaingraph.chains.find((c) => c.name === name);
  const salt = JSON.parse(readFileSync(resolve(ROOT, 'data', 'salt.json'), 'utf8'));
  const steps = chain.steps.map((s, i) => ({
    order: i + 1, tool_id: s.tool_id, status: 'ok',
    execution_hash: sha(readFileSync(resolve(ROOT, 'kernels', s.tool_id + '.kernel.mjs'), 'utf8') + '|' + name + '|' + (salt[s.tool_id] ?? '')),
  }));
  return { composite_execution_hash: sha(steps.map((s) => s.execution_hash).join(',')), steps_ran: steps.length, steps };
}
`;
const CHAINS = [
  { name: 'chain-a', steps: [{ tool_id: 'art-1' }, { tool_id: 'art-2' }] },
  { name: 'chain-b', steps: [{ tool_id: 'art-3' }] },
];

function makeTree(dir, { kernels, salt = {}, goldens }) {
  for (const d of ['embed', 'kernels', 'data/chaingraph', 'test']) mkdirSync(resolve(dir, d), { recursive: true });
  writeFileSync(resolve(dir, 'embed/runChain.mjs'), STUB_RUNCHAIN);
  writeFileSync(resolve(dir, 'kernels/index.mjs'), 'export function getKernel() { return {}; }\n');
  for (const [id, body] of Object.entries(kernels)) writeFileSync(resolve(dir, 'kernels', id + '.kernel.mjs'), body);
  writeFileSync(resolve(dir, 'data/chaingraph/chaingraph.json'), JSON.stringify({ chains: CHAINS }));
  writeFileSync(resolve(dir, 'data/chain-fixtures.json'), '{}');
  writeFileSync(resolve(dir, 'data/salt.json'), JSON.stringify(salt));
  if (goldens) writeFileSync(resolve(dir, 'test/linear-hash-freeze.goldens.json'), goldens);
}
// Mirror of the stub's hashing, so the test knows the golden for any tree state.
function expected(kernels, salt, chain) {
  const hs = chain.steps.map((s) => sha(kernels[s.tool_id] + '|' + chain.name + '|' + (salt[s.tool_id] ?? '')));
  return { composite_execution_hash: sha(hs.join(',')), steps_ran: hs.length };
}

const K0 = { 'art-1': 'k1 v1', 'art-2': 'k2 v1', 'art-3': 'k3 v1' };
const goldenText = (k, s) => JSON.stringify(Object.fromEntries(CHAINS.map((c) => [c.name, expected(k, s, c)])), null, 2) + '\n';
const run = (base, root) => spawnSync(process.execPath, [SCRIPT, '--recapture-if-explained', '--base', base, '--root', root], { encoding: 'utf8' });

const tmp = mkdtempSync(resolve(tmpdir(), 'lhf-selftest-'));
try {
  const scenario = (name, newKernels, newSalt) => {
    const base = resolve(tmp, name, 'base'), root = resolve(tmp, name, 'new');
    makeTree(base, { kernels: K0 });
    const g = goldenText(K0, {});
    makeTree(root, { kernels: newKernels, salt: newSalt, goldens: g });
    return { base, root, g, file: resolve(root, 'test/linear-hash-freeze.goldens.json') };
  };

  // (a) + (d): art-2 kernel changed -> chain-a moves (step 2); chain-b untouched.
  {
    const K1 = { ...K0, 'art-2': 'k2 v2' };
    const s = scenario('a', K1, {});
    const r = run(s.base, s.root);
    ok(r.status === 0, '(a) one kernel changed + one step moved: exit 0');
    ok(/^chain chain-a [0-9a-f]{12}→[0-9a-f]{12}; step 2 art-2 \(kernel changed\)$/m.test(r.stdout), '(a) prints "chain old→new; step 2 art-2 (kernel changed)"');
    const after = JSON.parse(readFileSync(s.file, 'utf8'));
    ok(after['chain-a'].composite_execution_hash === expected(K1, {}, CHAINS[0]).composite_execution_hash, '(a) chain-a golden re-captured to the new hash');
    ok(JSON.stringify(after['chain-b'], null, 2) === JSON.stringify(JSON.parse(s.g)['chain-b'], null, 2), '(d) unmoved chain-b entry identical');
    const lines = readFileSync(s.file, 'utf8').split('\n'), old = s.g.split('\n');
    ok(lines.length === old.length && lines.filter((l, i) => l !== old[i]).length === 1, '(d) exactly one golden line changed, all other bytes identical');
    const r2 = run(s.base, s.root);
    ok(r2.status === 0 && !/^chain /m.test(r2.stdout), '(a) idempotent: second run moves nothing');
  }
  // (b) a hash moves with NO kernel change (salt only).
  {
    const s = scenario('b', K0, { 'art-2': 'drift' });
    const r = run(s.base, s.root);
    ok(r.status !== 0, '(b) move without a kernel change: non-zero exit');
    ok(/^unexplained chain-a: step 2 art-2 hash moved .* with NO kernel change/m.test(r.stdout), '(b) names the unexplained chain + step');
    ok(readFileSync(s.file, 'utf8') === s.g, '(b) goldens file untouched');
  }
  // (c) art-1 kernel changed, but step 2 (art-2, kernel same) is what moves too.
  {
    const K1 = { ...K0, 'art-1': 'k1 v2' };
    const s = scenario('c', K1, { 'art-2': 'drift' });
    const r = run(s.base, s.root);
    ok(r.status !== 0, '(c) kernel changed but a different step moved: non-zero exit');
    ok(/unexplained chain-a: step 2 art-2/.test(r.stdout), '(c) names step 2 as the unexplained mover');
    ok(readFileSync(s.file, 'utf8') === s.g, '(c) goldens file untouched');
  }
  // (c2) mixed: one chain explained, another not -> nothing written at all.
  {
    const K1 = { ...K0, 'art-1': 'k1 v2' };
    const s = scenario('c2', K1, { 'art-3': 'drift' });
    const r = run(s.base, s.root);
    ok(r.status !== 0 && readFileSync(s.file, 'utf8') === s.g, '(c2) any unexplained chain blocks the whole re-capture (all-or-nothing)');
  }
  // (e) chain ran before, now fails (kernel file gone on the new tree).
  {
    const { 'art-3': _gone, ...K1 } = K0;
    const s = scenario('e', K1, {});
    const r = run(s.base, s.root);
    ok(r.status !== 0 && /unexplained chain-b: ran before/.test(r.stdout), '(e) chain that ran before and now fails: non-zero exit');
    ok(readFileSync(s.file, 'utf8') === s.g, '(e) goldens file untouched');
  }
  // (g) nothing changed at all.
  {
    const s = scenario('g', K0, {});
    const r = run(s.base, s.root);
    ok(r.status === 0 && readFileSync(s.file, 'utf8') === s.g, '(g) nothing moved: exit 0, goldens byte-identical');
  }

  // (f) force-push guard: extract the real GUARD-BEGIN..GUARD-END text from the workflow.
  {
    const wf = readFileSync(WORKFLOW, 'utf8');
    const m = wf.match(/# GUARD-BEGIN\n([\s\S]*?)# GUARD-END/);
    ok(!!m, '(f) workflow carries the GUARD-BEGIN/GUARD-END block');
    if (m) {
      const body = m[1].split('\n').map((l) => l.replace(/^ {10}/, '')).join('\n');
      const binDir = resolve(tmp, 'bin');
      mkdirSync(binDir, { recursive: true });
      // Stub gh: emit each commit's sha when its author email passes the real jq select, mimicked by a fixture file.
      writeFileSync(resolve(binDir, 'gh'), '#!/bin/sh\ncat "$GH_STUB_OUT"\n');
      chmodSync(resolve(binDir, 'gh'), 0o755);
      const guard = (n, shas) => {
        const out = resolve(tmp, 'gh-out.txt'), go = resolve(tmp, 'gh-output.txt');
        writeFileSync(out, shas.map((x) => x + '\n').join('')); writeFileSync(go, '');
        const r = spawnSync('bash', ['-c', `set -euo pipefail\nN=${n}\n${body}`], {
          encoding: 'utf8',
          env: { ...process.env, PATH: binDir + ':' + process.env.PATH, GH_STUB_OUT: out, GITHUB_OUTPUT: go, GITHUB_REPOSITORY: 'o/r' },
        });
        return { rc: r.status, out: r.stdout, flag: readFileSync(go, 'utf8').trim() };
      };
      const skip = guard(5, ['abc123']);
      ok(skip.rc === 0 && skip.flag === 'skip_update=true' && /NOT regenerating/.test(skip.out), '(f) non-App commit on the branch: skip_update=true, one log line');
      const keep = guard(5, []);
      ok(keep.rc === 0 && keep.flag === 'skip_update=false', '(f) App-only branch: skip_update=false (update in place as today)');
      const none = guard('', []);
      ok(none.flag === 'skip_update=false', '(f) no open PR: skip_update=false');
      ok(/--jq '\.\[\] \| select\(\.commit\.author\.email != "ainumbers-spec-sync\[bot\]@users\.noreply\.github\.com"\)/.test(body), '(f) the filter keys on the App bot email the workflow commits with');
      ok(/git config user\.email "ainumbers-spec-sync\[bot\]@users\.noreply\.github\.com"/.test(wf), '(f) same email is the one `git config user.email` sets');
    }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
if (failed) { console.error(`\n✗ linear-hash-freeze selftest: ${failed} failure(s)`); process.exit(1); }
console.log('\n✅ linear-hash-freeze selftest: all checks passed');
