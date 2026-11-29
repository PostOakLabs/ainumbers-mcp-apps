// build-local-mcpb.test.mjs — MCPB-LOCAL-BUNDLE-1 selftest. Zero-dep, offline.
//
// Proves, with no network access:
//   1. The vendored mcpb schema data file is byte-identical to the sha256 recorded in
//      embed/mcpb/VENDORED.md (pinned snapshot modelcontextprotocol/mcpb@70fe3b34) —
//      a silently swapped schema fails here.
//   2. The manifest validates against that vendored schema (version injected from
//      embed/package.json) — and the validator is not a rubber stamp: a manifest with
//      author.name removed produces named errors (RED control).
//   3. The row's structural contract (node server, embed/stdio.mjs entry, ${__dirname}
//      arg, NO user_config, NO privacy_policies) — and a doctored manifest carrying a
//      user_config secret fails it (RED control).
//   4. Two builds are byte-identical (store-only zip, sorted entries, fixed timestamps,
//      no host metadata) — sha256 quoted.
//   5. Zip internals: names strictly sorted, entry set is exactly manifest + README +
//      the enumerated input set; no vendor.mjs / package.json leakage; the bundled
//      verify.mjs is the composite-§21.2-parity copy; manifest version == embed pkg.
//   6. The bundle-input digest guard consults BOTH sides (SO #34c): a doctored recorded
//      digest mismatches (RED control), and a tree with one mutated input byte fails the
//      BUILD with the drift error in a temp-root replica (RED control, end-to-end).
//   7. The bundled embed tree passes the full embed selftest (conformance composite
//      hashes + §4 self-verify + §16 + §18 + zero-network grep) — the bundle verifies
//      its own output. Run against the repo tree, whose input bytes the digest guard
//      pins byte-identical to what the builder packs.
//
// Run:  node scripts/build-local-mcpb.test.mjs     (from the mcp-apps-poc/ repo root)
// Exit: 0 = all green; non-zero = a divergence (never papered over — it fails loud).

import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildLocalMcpb, checkBundleInputDigest, computeBundleInputDigest, readZipEntries, structuralChecks, validateAgainstSchema, bundleInputPaths } from './build-local-mcpb.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

let failures = 0;
const ok = (label) => console.log('  ✓ ' + label);
const bad = (label, detail) => { failures++; console.log('  ✗ ' + label + (detail ? ' — ' + detail : '')); };
const section = (s) => console.log('\n[' + s + ']');

const cleanups = [];
try {
  // ---------------------------------------------------------------------------
  section('1] vendored schema data file matches the recorded sha256 (pinned snapshot)');
  const schemaBytes = readFileSync(join(ROOT, 'embed/mcpb/vendored/mcpb-manifest-v0.3.schema.json'));
  const licenseBytes = readFileSync(join(ROOT, 'embed/mcpb/vendored/LICENSE'));
  const vendoredMd = readFileSync(join(ROOT, 'embed/mcpb/VENDORED.md'), 'utf8');
  for (const [file, bytes] of [['mcpb-manifest-v0.3.schema.json', schemaBytes], ['LICENSE', licenseBytes]]) {
    const got = sha256(bytes);
    const row = vendoredMd.match(new RegExp('\\| `' + file + '` \\| `([0-9a-f]{64})` \\|'));
    if (!row) bad(file, 'no recorded hash row in VENDORED.md');
    else if (row[1] !== got) bad(file, `sha256 ${got} != recorded ${row[1]}`);
    else ok(`${file} sha256 ${got.slice(0, 16)}… matches VENDORED.md`);
  }

  // ---------------------------------------------------------------------------
  section('2] manifest validates against the vendored schema — validator not a rubber stamp');
  const schema = JSON.parse(schemaBytes.toString('utf8'));
  const pkg = JSON.parse(readFileSync(join(ROOT, 'embed/package.json'), 'utf8'));
  const sourceManifest = JSON.parse(readFileSync(join(ROOT, 'embed/mcpb/manifest.json'), 'utf8'));
  const manifest = structuredClone(sourceManifest);
  manifest.version = pkg.version;
  const errs = validateAgainstSchema(manifest, schema);
  if (errs.length) bad('manifest schema validation', errs.join(' | '));
  else ok(`manifest (version ${manifest.version} injected from embed/package.json) validates`);

  const noAuthor = structuredClone(manifest);
  delete noAuthor.author.name;
  const redErrs = validateAgainstSchema(noAuthor, schema);
  if (!redErrs.length) bad('RED control (author.name removed)', 'validator accepted a manifest missing a required field');
  else ok(`RED control: author.name removed → ${redErrs.length} named error(s): ${redErrs[0]}`);

  // ---------------------------------------------------------------------------
  section('3] structural contract — doctored manifest refused');
  const sErrs = structuralChecks(manifest);
  if (sErrs.length) bad('structural checks', sErrs.join(' | '));
  else ok('structural contract: node/embed-stdio.mjs/${__dirname} args, no user_config, no privacy_policies, tools_generated');
  const doctored = structuredClone(manifest);
  doctored.user_config = { api_key: { type: 'string', title: 'API Key', description: 'should not exist', sensitive: true, required: true } };
  const dErrs = structuralChecks(doctored);
  if (!dErrs.some((e) => e.includes('user_config'))) bad('RED control (user_config injected)', 'structural checks accepted a user_config secret');
  else ok(`RED control: user_config injected → refused: ${dErrs.find((e) => e.includes('user_config'))}`);

  // ---------------------------------------------------------------------------
  section('4] two builds byte-identical (deterministic store-only zip)');
  const outA = mkdtempSync(join(tmpdir(), 'mcpb-test-a-'));
  const outB = mkdtempSync(join(tmpdir(), 'mcpb-test-b-'));
  cleanups.push(outA, outB);
  const a = buildLocalMcpb(ROOT, outA);
  const b = buildLocalMcpb(ROOT, outB);
  const shaA = sha256(a.bytes);
  const shaB = sha256(b.bytes);
  if (shaA !== shaB) bad('determinism', `${shaA} != ${shaB}`);
  else ok(`two builds byte-identical: sha256 ${shaA} (${a.bytes.length} bytes, ${a.entryCount} entries)`);
  if (a.bytes.length < 10 * 1024 * 1024) bad('bundle size', `${a.bytes.length} bytes — far below the ~15.6 MB input tree; entries missing?`);
  else ok(`bundle size ${a.bytes.length} bytes (store-only over the full input tree)`);

  // ---------------------------------------------------------------------------
  section('5] zip internals — exact membership, sorted, no leakage');
  const names = readZipEntries(a.bytes).map((e) => e.name);
  let sortedOk = true;
  for (let i = 1; i < names.length; i++) if (!(names[i - 1] < names[i])) { sortedOk = false; break; }
  if (!sortedOk) bad('entry order', 'names not strictly ascending (sorted+unique expected)');
  else ok(`${names.length} entries, strictly ascending (sorted, unique)`);

  const inputs = bundleInputPaths(ROOT);
  const expected = new Set(['manifest.json', 'README.md', ...inputs]);
  if (names.length !== expected.size) bad('entry count', `${names.length} != expected ${expected.size}`);
  else ok(`entry set == manifest + README + the ${inputs.length}-file input set`);

  const leak = names.filter((n) => n === 'embed/vendor.mjs' || n === 'embed/package.json' || n.includes('.tmp') || n.startsWith('scripts/'));
  if (leak.length) bad('no-leak contract', 'shipped: ' + leak.join(', '));
  else ok('no vendor.mjs / package.json / scripts / .tmp leakage');

  const zManifest = JSON.parse(readZipEntries(a.bytes).find((e) => e.name === 'manifest.json').data.toString('utf8'));
  if (zManifest.version !== pkg.version) bad('manifest version', `${zManifest.version} != embed pkg ${pkg.version}`);
  else ok(`manifest version in-bundle == embed/package.json (${pkg.version})`);
  const zReadme = readZipEntries(a.bytes).find((e) => e.name === 'README.md').data;
  if (!zReadme.equals(readFileSync(join(ROOT, 'embed/mcpb/BUNDLE-README.md')))) bad('README.md', 'bundle README != embed/mcpb/BUNDLE-README.md bytes');
  else ok('bundle README.md == embed/mcpb/BUNDLE-README.md (verbatim install docs)');

  const zVerify = readZipEntries(a.bytes).find((e) => e.name === 'embed/verify.mjs').data.toString('utf8');
  if (!zVerify.includes("rule = 'composite-§21.2'")) bad('bundled verify.mjs', 'missing the composite-§21.2 allowlist rule (stale verifier would reject flagged composites)');
  else ok('bundled embed/verify.mjs carries the composite-§21.2 parity rule');

  if (!zReadme.includes('needs no AINumbers server')) bad('README privacy wording', 'binding wording missing');
  else if (zReadme.includes('nothing leaves your machine')) bad('README privacy wording', 'forbidden wording present');
  else ok('privacy wording: "needs no AINumbers server" present, "nothing leaves your machine" absent');

  // ---------------------------------------------------------------------------
  section('6] bundle-input digest guard consults both sides (SO #34c)');
  const live = checkBundleInputDigest(ROOT);
  if (!live.matches) bad('digest vs recorded sidecar', `current ${live.actual} != recorded ${live.recorded}`);
  else ok(`working-tree inputs match the recorded digest (${live.actual.slice(0, 16)}…)`);

  const doctoredDigest = checkBundleInputDigest(ROOT, '0'.repeat(64));
  if (doctoredDigest.matches) bad('RED control (doctored recorded digest)', 'check accepted a bogus recorded digest');
  else ok('RED control: doctored recorded digest → mismatch (sidecar is consulted)');

  const paths = bundleInputPaths(ROOT);
  const subset = paths.slice(1); // drop one input path
  if (computeBundleInputDigest(ROOT, subset) === computeBundleInputDigest(ROOT, paths)) bad('RED control (input set perturbed)', 'digest blind to the input enumeration');
  else ok('RED control: one input dropped from the enumeration → digest moves (inputs are consulted)');

  // End-to-end RED: a temp-root replica with ONE mutated input byte must fail the BUILD.
  const tempRoot = mkdtempSync(join(tmpdir(), 'mcpb-test-root-'));
  cleanups.push(tempRoot);
  const need = [...inputs, 'embed/package.json', 'embed/mcpb/manifest.json', 'embed/mcpb/bundle-inputs.sha256', 'embed/mcpb/vendored/mcpb-manifest-v0.3.schema.json'];
  for (const rel of need) {
    const dst = join(tempRoot, rel);
    mkdirSync(dirname(dst), { recursive: true });
    cpSync(join(ROOT, rel), dst);
  }
  const victim = join(tempRoot, 'data/chain-fixtures.json');
  writeFileSync(victim, Buffer.concat([readFileSync(victim), Buffer.from('\n')]));
  let threw = null;
  try { buildLocalMcpb(tempRoot, join(tempRoot, 'out')); } catch (e) { threw = e; }
  if (!threw || !String(threw.message).includes('bundle inputs drifted from the recorded digest')) {
    bad('RED control (mutated input byte)', threw ? 'build failed with an unrelated error: ' + String(threw.message).slice(0, 120) : 'build SUCCEEDED on a drifted tree');
  } else ok('RED control: one mutated input byte → build refuses with the drift error (end-to-end)');

  // ---------------------------------------------------------------------------
  section('7] the bundled embed tree passes the full embed selftest');
  const st = spawnSync('node', [join(ROOT, 'embed', 'selftest.mjs')], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (st.status !== 0 || !String(st.stdout).includes('SELFTEST PASSED')) {
    bad('embed selftest', `exit ${st.status}: ${String(st.stdout + st.stderr).slice(-300)}`);
  } else ok('embed/selftest.mjs: conformance hashes + §4 self-verify + §16 + §18 + zero-network — SELFTEST PASSED (exit 0)');

  // ---------------------------------------------------------------------------
  console.log('');
  if (failures) { console.error(`SELFTEST FAILED: ${failures} check(s) failed.`); process.exit(1); }
  console.log('SELFTEST PASSED: schema pinned+enforced, manifest contract enforced, two builds byte-identical, zip membership exact, digest guard consulted both directions, bundled verifier verifies its own output.');
} finally {
  for (const dir of cleanups) rmSync(dir, { recursive: true, force: true });
}
