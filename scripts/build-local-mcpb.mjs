#!/usr/bin/env node
// build-local-mcpb.mjs — MCPB-LOCAL-BUNDLE-1. Packs the LOCAL .mcpb bundle:
// the embed stdio server + embed package + all kernels + catalog/fixtures, with a
// manifest per the pinned MCPB spec (manifest_version 0.3), into
// dist/ainumbers-local-<version>.mcpb.
//
// Contract (shape copied from the helm precedent, helm/scripts/build-mcpb.mjs):
//   - the bundle is a zip with store-only entries (no compression), sorted by name,
//     fixed DOS mtime, no extra fields, no comments, zero external attributes —
//     two builds of the same input tree are byte-identical, so the unsigned
//     artifact is reproducible and its sha256 can be published beside the release
//     asset (study MCPB-LOCAL-STUDY-2026-11.md §3/§4);
//   - the manifest is validated against the VENDORED mcpb manifest schema
//     (embed/mcpb/vendored/, see embed/mcpb/VENDORED.md) AFTER version injection
//     and BEFORE anything is written — a manifest that does not validate never
//     reaches dist/;
//   - zero npm dependencies: Node builtins only. @anthropic-ai/mcpb's validate/
//     sign CLI is a maintainer-side convenience, never a build dependency;
//   - NO user_config in the manifest (this row's contract: the local server needs
//     no secrets, no ports, no configuration — it is pure stdio, zero network);
//   - the manifest ships no icon (none exists in this repo; the field is optional
//     in the 0.3 schema and hosts render a default).
//
// Bundle-input digest (amendment a of MCPB-LOCAL-BUNDLE-1, SO #34c): every repo
// file the builder packs (except embed/mcpb/manifest.json, a builder product whose
// version is injected from embed/package.json) is folded — sorted per-file sha256
// lines — into ONE digest recorded in embed/mcpb/bundle-inputs.sha256. The build
// FAILS when the working tree digest differs from the recorded one, so a kernel /
// catalog / fixture / embed change that stales the shipped bundle cannot silently
// produce a mismatched release. Proved both directions (inputs consulted, sidecar
// consulted) in scripts/build-local-mcpb.test.mjs.
//
//   node scripts/build-local-mcpb.mjs                  # guarded build -> dist/
//   node scripts/build-local-mcpb.mjs --record-digest  # re-record the sidecar
//   node scripts/build-local-mcpb.mjs --check-digest   # compare only, exit 0/1
//   node scripts/build-local-mcpb.mjs --out <dir>      # build into <dir>
//
// Deliberately NOT packed: embed/vendor.mjs (reads canonical sources from a source
// repo checkout via repo-relative paths — unusable inside an installed bundle; the
// drift check is a repo-side tool), embed/package.json (npm bookkeeping; the
// package stays private:true and is never published), and every other repo tree
// (worker, scripts, tests).

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");

// Fixed DOS timestamp for every zip entry: 2000-01-01 00:00:00 local.
const DOS_TIME = 0x0000;
const DOS_DATE = 0x2821; // ((2000 - 1980) << 9) | (1 << 5) | 1

// ---------------------------------------------------------------------------
// Minimal JSON Schema (draft-07) validator — the subset the vendored MCPB
// manifest schema actually uses, plus enough of the combinator vocabulary
// (anyOf/oneOf/allOf/$ref) to walk it faithfully. `format` is deliberately
// not asserted: in draft-07 it is an annotation by default, and asserting
// it would need a second hand-rolled grammar to drift out of date.
// (Verbatim from the helm precedent's build-mcpb.mjs — same schema document.)
// ---------------------------------------------------------------------------
export function validateAgainstSchema(value, schema, root = schema, path = "$", errs = []) {
  if (schema.$ref !== undefined) {
    const target = resolveRef(schema.$ref, root);
    if (target === undefined) {
      errs.push(`${path}: unresolved $ref ${schema.$ref}`);
      return errs;
    }
    return validateAgainstSchema(value, target, root, path, errs);
  }
  if (schema.allOf) {
    for (const sub of schema.allOf) validateAgainstSchema(value, sub, root, path, errs);
  }
  if (schema.anyOf) {
    const branchErrs = schema.anyOf.map((s) => validateAgainstSchema(value, s, root, path, []));
    if (!branchErrs.some((e) => e.length === 0)) {
      errs.push(`${path}: matched none of ${schema.anyOf.length} anyOf branches`);
    }
  }
  if (schema.oneOf) {
    const passing = schema.oneOf.filter((s) => validateAgainstSchema(value, s, root, path, []).length === 0).length;
    if (passing !== 1) errs.push(`${path}: matched ${passing} of ${schema.oneOf.length} oneOf branches (need exactly 1)`);
  }
  if (schema.const !== undefined && JSON.stringify(value) !== JSON.stringify(schema.const)) {
    errs.push(`${path}: expected const ${JSON.stringify(schema.const)}`);
  }
  if (schema.enum && !schema.enum.some((v) => JSON.stringify(v) === JSON.stringify(value))) {
    errs.push(`${path}: ${JSON.stringify(value)} not in enum [${schema.enum.join(", ")}]`);
  }
  if (schema.type && !typeOk(schema.type, value)) {
    errs.push(`${path}: expected type ${schema.type}, got ${jsType(value)}`);
    return errs; // further checks assume the type
  }
  if (typeof value === "string") {
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
      errs.push(`${path}: ${JSON.stringify(trunc(value))} does not match /${schema.pattern}/`);
    }
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errs.push(`${path}: shorter than minLength ${schema.minLength}`);
    }
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) errs.push(`${path}: less than minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errs.push(`${path}: greater than maximum ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errs.push(`${path}: fewer than minItems ${schema.minItems}`);
    }
    if (schema.items) value.forEach((v, i) => validateAgainstSchema(v, schema.items, root, `${path}[${i}]`, errs));
  }
  if (isObj(value)) {
    for (const key of schema.required || []) {
      if (!(key in value)) errs.push(`${path}: missing required "${key}"`);
    }
    if (schema.properties) {
      for (const [key, sub] of Object.entries(schema.properties)) {
        if (key in value) validateAgainstSchema(value[key], sub, root, `${path}.${key}`, errs);
      }
    }
    if (schema.additionalProperties !== undefined && isObj(schema.additionalProperties)) {
      // additionalProperties as a SCHEMA (not the boolean strict flag) — the
      // MCPB schema uses this for user_config and platform_overrides maps.
      const sub = schema.additionalProperties;
      for (const [key, v] of Object.entries(value)) {
        if (schema.properties && key in schema.properties) continue;
        validateAgainstSchema(v, sub, root, `${path}.${key}`, errs);
      }
    } else if (schema.additionalProperties === false && schema.properties) {
      const allowed = new Set(Object.keys(schema.properties));
      for (const key of Object.keys(value)) {
        if (!allowed.has(key)) errs.push(`${path}: additional property "${key}" not allowed (strict)`);
      }
    }
  }
  return errs;
}

function resolveRef(ref, root) {
  if (!ref.startsWith("#/")) return undefined;
  return ref
    .slice(2)
    .split("/")
    .map((seg) => seg.replace(/~1/g, "/").replace(/~0/g, "~"))
    .reduce((o, seg) => (o === undefined || o === null ? undefined : o[seg]), root);
}
function typeOk(t, v) {
  if (Array.isArray(t)) return t.some((x) => typeOk(x, v));
  return t === "object" ? isObj(v)
    : t === "null" ? v === null
    : t === "array" ? Array.isArray(v)
    : t === "string" ? typeof v === "string"
    : t === "number" ? typeof v === "number" && !Number.isNaN(v)
    : t === "integer" ? Number.isInteger(v)
    : t === "boolean" ? typeof v === "boolean"
    : true;
}
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const jsType = (v) => (Array.isArray(v) ? "array" : v === null ? "null" : typeof v);
const trunc = (s) => (s.length > 50 ? s.slice(0, 47) + "..." : s);

// ---------------------------------------------------------------------------
// CRC-32 (zip), computed bitwise, no tables, no engine variance.
// ---------------------------------------------------------------------------
function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

// ---------------------------------------------------------------------------
// Bundle inputs — the exact repo file set the bundle carries. Sorted walk,
// deterministic. The embed stdio server, the embed package (runtime + verifiers +
// selftests + fixtures + vendored lib), the full kernels/ tree, the repo-root
// closure files embed imports, and the data subset.
// ---------------------------------------------------------------------------
const EMBED_FILES = [
  "embed/README.md",
  "embed/fixtures/conformance.json",
  "embed/index.mjs",
  "embed/lib/_computeproof.mjs",
  "embed/lib/_gateval.mjs",
  "embed/lib/_hash.mjs",
  "embed/lib/_noble-bn254.bundle.mjs",
  "embed/lib/_proof.mjs",
  "embed/runChain.mjs",
  "embed/selftest.mjs",
  "embed/stdio.mjs",
  "embed/stdio.selftest.mjs",
  "embed/verify.mjs",
];
const ROOT_FILES = ["_null_normalize.mjs", "kernel-invoke.mjs"];
const DATA_FILES = [
  "data/chaingraph/chaingraph.json",
  "data/chain-fixtures.json",
  "data/mcp/null-exemptions.json",
];

// Sorted, recursive *.mjs walk of kernels/ — the shipped tree is flat today; the
// walk stays recursive so a future subdirectory cannot silently drop out.
function walkKernels(dir, prefix = "kernels") {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walkKernels(p, prefix + "/" + name));
    else if (name.endsWith(".mjs")) out.push(prefix + "/" + name);
  }
  return out;
}

// Every repo file whose bytes become bundle content, EXCLUDING the two builder
// products (manifest.json — version-injected; README.md — packed from
// embed/mcpb/BUNDLE-README.md, which IS an input and listed here).
export function bundleInputPaths(root = ROOT) {
  return [...EMBED_FILES, ...ROOT_FILES, ...DATA_FILES, "embed/mcpb/BUNDLE-README.md", ...walkKernels(join(root, "kernels"))].sort();
}

// One digest over sorted "<sha256>  <repo-relative-path>\n" lines (byte-sorted by
// path). Recorded in embed/mcpb/bundle-inputs.sha256 (amendment a).
export function computeBundleInputDigest(root = ROOT, paths = bundleInputPaths(root)) {
  const lines = paths
    .map((rel) => ({ rel, sha: createHash("sha256").update(readFileSync(join(root, rel))).digest("hex") }))
    .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
    .map((e) => `${e.sha}  ${e.rel}\n`)
    .join("");
  return createHash("sha256").update(lines).digest("hex");
}

const SIDECAR = "embed/mcpb/bundle-inputs.sha256";
function readRecordedDigest(root = ROOT) {
  const text = readFileSync(join(root, SIDECAR), "utf8");
  const m = text.match(/^digest:\s*([0-9a-f]{64})\s*$/m);
  if (!m) throw new Error(`${SIDECAR}: no "digest: <64-hex>" line found — re-record with --record-digest.`);
  return m[1];
}
export function checkBundleInputDigest(root = ROOT, recorded = readRecordedDigest(root)) {
  const actual = computeBundleInputDigest(root);
  return { actual, recorded, matches: actual === recorded };
}

// ---------------------------------------------------------------------------
// Structural checks beyond the JSON Schema — this row's contract, enforced
// mechanically against the pinned spec snapshot (study §2: MANIFEST.md @ mcpb
// 70fe3b34, manifest_version 0.3).
// ---------------------------------------------------------------------------
export function structuralChecks(manifest) {
  const issues = [];
  if (manifest.manifest_version !== "0.3") issues.push(`manifest_version must be "0.3" (pinned snapshot)`);
  if (manifest.server?.type !== "node") issues.push(`server.type must be "node"`);
  if (manifest.server?.entry_point !== "embed/stdio.mjs") issues.push(`server.entry_point must be "embed/stdio.mjs"`);
  if (manifest.server?.mcp_config?.command !== "node") issues.push(`server.mcp_config.command must be "node"`);
  const wantArgs = ["${__dirname}/embed/stdio.mjs"];
  if (JSON.stringify(manifest.server?.mcp_config?.args) !== JSON.stringify(wantArgs)) {
    issues.push(`server.mcp_config.args must be exactly ${JSON.stringify(wantArgs)}`);
  }
  if ("user_config" in manifest) issues.push(`user_config must be ABSENT (local server needs no secrets/ports/config)`);
  if ("privacy_policies" in manifest) issues.push(`privacy_policies must be ABSENT (the local bundle connects to no external services; the privacy wording lives in the bundled README)`);
  if (manifest.tools_generated !== true) issues.push(`tools_generated must be true (one tool per catalog node is generated at runtime)`);
  if (!Array.isArray(manifest.tools) || manifest.tools.length !== 1 || manifest.tools[0]?.name !== "run_chain") {
    issues.push(`tools must list exactly the static run_chain entry`);
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Deterministic store-only zip (verbatim from the helm precedent).
// ---------------------------------------------------------------------------
export function buildZip(entries) {
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const nameBufs = sorted.map((e) => Buffer.from(e.name, "utf8"));
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (let i = 0; i < sorted.length; i++) {
    const { data } = sorted[i];
    const crc = crc32(data);
    const local = Buffer.alloc(30 + nameBufs[i].length);
    local.writeUInt32LE(0x04034b50, 0); // local file header signature
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(0, 8); // method: store
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); // compressed (= stored)
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBufs[i].length, 26);
    local.writeUInt16LE(0, 28); // extra len
    nameBufs[i].copy(local, 30);
    locals.push(local, data);

    const central = Buffer.alloc(46 + nameBufs[i].length);
    central.writeUInt32LE(0x02014b50, 0); // central directory signature
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0, 8); // flags
    central.writeUInt16LE(0, 10); // method: store
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBufs[i].length, 28);
    central.writeUInt16LE(0, 30); // extra len
    central.writeUInt16LE(0, 32); // comment len
    central.writeUInt16LE(0, 34); // disk start
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42); // local header offset
    nameBufs[i].copy(central, 46);
    centrals.push(central);

    offset += local.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // this disk
  eocd.writeUInt16LE(0, 6); // CD disk
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16); // CD offset
  eocd.writeUInt16LE(0, 20); // comment len
  return Buffer.concat([...locals, cd, eocd]);
}

// Parse a store-only zip built by buildZip back into {name, data} records —
// used by the row selftest to assert on the bundle's internals.
export function readZipEntries(bytes) {
  const eocd = bytes.readUInt32LE(bytes.length - 22) === 0x06054b50 ? bytes.length - 22 : -1;
  if (eocd === -1) throw new Error("not a zip this builder produced (no tail EOCD)");
  const count = bytes.readUInt16LE(eocd + 10);
  let off = bytes.readUInt32LE(eocd + 16);
  const out = [];
  for (let i = 0; i < count; i++) {
    if (bytes.readUInt32LE(off) !== 0x02014b50) throw new Error("bad central directory");
    const nameLen = bytes.readUInt16LE(off + 28);
    const localOffset = bytes.readUInt32LE(off + 42);
    const name = bytes.slice(off + 46, off + 46 + nameLen).toString("utf8");
    const localNameLen = bytes.readUInt16LE(localOffset + 26);
    const localExtraLen = bytes.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const size = bytes.readUInt32LE(off + 24);
    out.push({ name, data: bytes.slice(dataStart, dataStart + size) });
    off += 46 + nameLen + bytes.readUInt16LE(off + 30) + bytes.readUInt16LE(off + 32);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The build itself.
// ---------------------------------------------------------------------------
export function buildLocalMcpb(root = ROOT, outDir = join(ROOT, "dist")) {
  const pkg = JSON.parse(readFileSync(join(root, "embed", "package.json"), "utf8"));
  const sourceManifest = JSON.parse(readFileSync(join(root, "embed", "mcpb", "manifest.json"), "utf8"));
  const schema = JSON.parse(
    readFileSync(join(root, "embed", "mcpb", "vendored", "mcpb-manifest-v0.3.schema.json"), "utf8")
  );
  const bundleReadme = readFileSync(join(root, "embed", "mcpb", "BUNDLE-README.md"));

  // The manifest's version field is injected from embed/package.json at build
  // time — one source of truth for the release version, never retyped.
  const manifest = structuredClone(sourceManifest);
  manifest.version = pkg.version;

  const schemaErrs = validateAgainstSchema(manifest, schema);
  if (schemaErrs.length > 0) {
    throw new Error(`embed/mcpb/manifest.json (version injected) fails the vendored MCPB schema:\n  ${schemaErrs.join("\n  ")}`);
  }
  const structuralErrs = structuralChecks(manifest);
  if (structuralErrs.length > 0) {
    throw new Error(`embed/mcpb/manifest.json fails the row's structural contract:\n  ${structuralErrs.join("\n  ")}`);
  }

  // Privacy wording contract on the bundled README (study §2: binding wording).
  const readmeText = bundleReadme.toString("utf8");
  if (!readmeText.includes("needs no AINumbers server")) {
    throw new Error(`BUNDLE-README.md must carry the binding wording "needs no AINumbers server"`);
  }
  if (readmeText.includes("nothing leaves your machine")) {
    throw new Error(`BUNDLE-README.md must NOT carry the forbidden wording "nothing leaves your machine"`);
  }

  // Input-digest guard (amendment a): refuse to build from a tree that differs
  // from the recorded input set — the digest is the release's rebuild anchor.
  const digest = checkBundleInputDigest(root);
  if (!digest.matches) {
    throw new Error(
      `bundle inputs drifted from the recorded digest:\n  recorded ${digest.recorded}\n  current  ${digest.actual}\n` +
        `  Fix: node scripts/build-local-mcpb.mjs --record-digest  (then commit the refreshed sidecar with the input change)`
    );
  }

  const entries = [
    { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8") },
    { name: "README.md", data: bundleReadme },
    ...bundleInputPaths(root).map((rel) => ({ name: rel, data: readFileSync(join(root, rel)) })),
  ];
  const seen = new Set();
  for (const e of entries) {
    if (seen.has(e.name)) throw new Error(`duplicate bundle entry: ${e.name}`);
    seen.add(e.name);
  }

  const bytes = buildZip(entries);
  const name = `ainumbers-local-${pkg.version}.mcpb`;
  const outPath = join(outDir, name);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(outPath, bytes);
  return { name, outPath, bytes, entryCount: entries.length, inputDigest: digest.actual };
}

function recordDigest(root = ROOT) {
  const digest = computeBundleInputDigest(root);
  const header = [
    `# MCPB-LOCAL-BUNDLE-1 bundle-input digest (row amendment a, SO #34c).`,
    `# sha256 over the sorted "<sha256>  <repo-relative-path>\\n" lines of every repo file`,
    `# scripts/build-local-mcpb.mjs packs (embed runtime set + fixtures + lib,`,
    `# kernels/*.mjs, _null_normalize.mjs, kernel-invoke.mjs, data subset,`,
    `# embed/mcpb/BUNDLE-README.md) — excluding embed/mcpb/manifest.json (a builder`,
    `# product, version-injected from embed/package.json).`,
    `# Check: node scripts/build-local-mcpb.mjs --check-digest   (exit 1 on drift)`,
    `# Re-record: node scripts/build-local-mcpb.mjs --record-digest  (commit with the input change)`,
    ``,
  ].join("\n");
  writeFileSync(join(root, SIDECAR), header + `digest: ${digest}\n`, "utf8");
  console.log(`build-local-mcpb: recorded ${SIDECAR}`);
  console.log(`build-local-mcpb: digest ${digest}`);
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--record-digest")) return recordDigest();
  if (argv.includes("--check-digest")) {
    const d = checkBundleInputDigest();
    if (!d.matches) {
      console.error(`build-local-mcpb: DIGEST MISMATCH`);
      console.error(`  recorded ${d.recorded}`);
      console.error(`  current  ${d.actual}`);
      console.error(`  Fix: node scripts/build-local-mcpb.mjs --record-digest (commit with the input change)`);
      process.exit(1);
    }
    console.log(`build-local-mcpb: bundle inputs match the recorded digest ${d.actual}`);
    return;
  }
  const outIdx = argv.indexOf("--out");
  const outDir = outIdx !== -1 ? resolve(argv[outIdx + 1]) : join(ROOT, "dist");
  const { outPath, bytes, entryCount } = buildLocalMcpb(ROOT, outDir);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  console.log(`build-local-mcpb: wrote ${outPath}`);
  console.log(`build-local-mcpb: sha256 ${sha256} (${bytes.length} bytes, ${entryCount} entries, store-only, deterministic)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
