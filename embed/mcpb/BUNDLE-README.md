# AINumbers Local (OpenChainGraph) — .mcpb bundle

One-click MCP extension that runs AINumbers' OpenChainGraph compliance compute **inside your
own environment** over the MCP stdio transport. **Needs no AINumbers server.** Zero npm
dependencies (Node builtins only), zero network calls (proved by the source grep in the
bundled `embed/selftest.mjs`), zero telemetry. The bundle carries the same deterministic
kernels, catalog and fixtures the remote worker at `mcp.ainumbers.co` runs, so a tool call
made locally returns the same `execution_hash` the remote worker would return for the same
input.

## Install

1. Install the `.mcpb` (Claude Desktop: double-click the file, or Settings → Extensions →
   Install from file). The host unpacks the bundle and registers the server from
   `manifest.json`.
2. Have Node.js **>= 18** on your `PATH` — the manifest declares
   `server.mcp_config: node ${__dirname}/embed/stdio.mjs`, so the host runs the stdio
   server with your local Node. Nothing else is needed: there is no `node_modules`, no
   install step, no account, no key.
3. The host model sees the tools immediately: one tool per OpenChainGraph node (named by
   the node's `mcp_name`, identical to the remote worker) plus `run_chain`.

## What runs locally

| Bundle member | Role |
|---|---|
| `embed/stdio.mjs` | Hand-written JSON-RPC 2.0 stdio loop (`initialize`, `ping`, `tools/list`, `tools/call`). stdout carries only valid MCP messages; logs go to stderr. |
| `embed/` (`index`, `runChain`, `verify`, `fixtures`, `lib/`) | The embed package: chain runner, offline verifiers (§4 execution hash, §16 W3C Data Integrity signature, §18 Groth16-BN254 compute proof), pinned conformance vectors. |
| `kernels/` | All deterministic node kernels (the same files the remote worker vendors). |
| `_null_normalize.mjs`, `kernel-invoke.mjs` | Repo-root closure files the embed surface imports. |
| `data/chaingraph/chaingraph.json`, `data/chain-fixtures.json`, `data/mcp/null-exemptions.json` | The node/chain catalog, per-step fixture inputs, null-normalization exemptions. |

Deliberately **not** shipped: `embed/vendor.mjs` (the vendored-copy refresh tool — it reads
canonical sources from a source-repo checkout via repo-relative paths and cannot work inside
an installed bundle; run it from the source repository instead), `embed/package.json` (npm
bookkeeping; the package stays `private: true` and is never published to npm), and the rest
of the source repository (worker, scripts, tests).

Local behavior the remote worker also enforces: the 15 `gpu:true` nodes and any
`compute:"browser"` request return a `needs_remote_worker` result **with no
`execution_hash`** — a clear pointer to the browser GPU lane, never a locally computed
answer.

## Verify your install offline

From the installed bundle directory:

```
node embed/selftest.mjs
```

Exits 0 when: `run_chain` reproduces the three pinned conformance composite
`execution_hash`es and each composite artifact passes §4 self-verification; a §16 signature
is accepted valid and rejected tampered; a live §18 compute proof is accepted and a tampered
one rejected; and a source grep over every bundled `.mjs` finds zero network/telemetry
constructs. `node embed/stdio.selftest.mjs` additionally drives the real stdio server
end-to-end (spawn, initialize, tools/list, tools/call parity).

## What the remote worker would see (and the local bundle does not)

Connecting to the remote worker instead of going local exposes the following, per the
ainumbers.co privacy section (quoted, not paraphrased):

- Per call (metadata record): tool name; success or failure; latency; chain depth;
  per-request correlation id (random UUID). "Inputs and outputs are never recorded."
- Once per connection (at MCP `initialize` only): client name and version; User-Agent
  header; network ASN.
- "Neither record stores your raw IP address or any per-user identifier." The page itself
  warns that the client name/version + ASN combination "can narrow to a specific
  organization or workstation", so it calls the pair pseudonymous.
- Also stated on the page: no accounts, no keys, no database; inputs processed transiently;
  nothing shared with or sold to third parties; telemetry exists "for abuse and
  rate-pattern monitoring".

None of these records exist on the local path: the bundled server makes no network calls
(proved, not promised — see the selftest above). The transport-level fact any network path
shares remains true for the remote worker only: the connection necessarily exposes a source
IP to the serving infrastructure even though no record stores it.

## Privacy wording — read it precisely

This bundle **needs no AINumbers server**. That is not the same as "nothing leaves your
machine": the **host model still sees your tool inputs and outputs** (it is the MCP client),
and the MCPB manifest spec enforces no network isolation for extensions. The local
zero-network claim rests on the bundle's own source grep (the selftest), not on the host.

## Determinism and the input digest

The bundle is built by `scripts/build-local-mcpb.mjs` in the source repository: a zip with
store-only entries, sorted by name, fixed DOS timestamps, no host metadata — two builds of
the same input tree are byte-identical, and the release publishes the **unsigned zip's
SHA-256 beside the release asset** so anyone can rebuild and compare.

`bundle-inputs.sha256` (this directory) records one digest over the sorted per-file SHA-256s
of every input the builder packs. `node scripts/build-local-mcpb.mjs --check-digest` fails
when the working tree drifts from the recorded digest — so any kernel, catalog, fixture or
embed change that stales the shipped bundle is caught before the next build, not after a
release.

## Signing status (study finding, recorded — no signing in this row)

The bundle ships **unsigned**, by decision (study `MCPB-LOCAL-STUDY-2026-11.md` §3, option
(a), cheapest-first): integrity comes from the published SHA-256 of the deterministic
unsigned zip, which anyone can reproduce. `mcpb sign`/`mcpb verify`
(`@anthropic-ai/mcpb`, PKCS#7 detached block over the zip; chain verified against the OS
trust store) exist as **maintainer-side tools, never a build dependency** — signing happens
outside this repo, by a human, if ever. Self-signed (`--self-signed`, integrity-against-
tamper only for holders of the exact cert, no provenance) and a CA code-signing certificate
(a spend) remain open options; a signed artifact differs byte-wise from the unsigned one
(cert + timestamp in the detached block), so a signed release would publish "unsigned body +
detached block" as its reproducibility contract.
