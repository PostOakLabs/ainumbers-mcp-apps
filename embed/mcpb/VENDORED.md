# Vendored trees — `embed/mcpb/vendored/`

| Tree | Upstream + pinned commit | License | Vendored by |
|---|---|---|---|
| `embed/mcpb/vendored/` | [modelcontextprotocol/mcpb](https://github.com/modelcontextprotocol/mcpb) @ `70fe3b34cd6dff1b3bba046638edc72a6467a4fb` | Apache-2.0/MIT/CC-BY-4.0 (hybrid; LICENSE carried in-tree) | MCPB-LOCAL-BUNDLE-1 (2026-11-28) — MCPB `manifest.json` JSON Schema (Draft 07, `manifest_version` 0.3; byte-identical to `schemas/mcpb-manifest-latest.schema.json` at the pin); used offline and zero-dep by `scripts/build-local-mcpb.mjs` to validate the `.mcpb` bundle manifest. |

## Provenance and hashes

The bytes were taken from the workspace's **helm** vendored copy
(`helm/hub/vendored/mcpb-schema/`), which HELM-MCPB-1 (2026-09-10) sha256-verified
byte-identical to `schemas/mcpb-manifest-latest.schema.json` at the pinned commit — the
same commit the MCPB-LOCAL-STUDY-1 snapshot pinned (`research/clause-snapshots/mcpb-2026-11/`).
This tree is a data document with its upstream LICENSE carried in-tree; it is never
re-fetched live.

| File | SHA-256 |
|---|---|
| `mcpb-manifest-v0.3.schema.json` | `3a0ac9d845711a1b9b17dfa5a52f8b60628239d6a86a9db417206a9efc78592d` |
| `LICENSE` | `0382b0057770ca05e9c350a50aa3b1c1fea84da0bc81d723bf00b9aa841be58a` |

Both hashes are pinned as literals in `scripts/build-local-mcpb.test.mjs`, which recomputes
them over the vendored bytes on every run — a silently swapped schema fails the selftest.

Upstream changes: copy the pinned schema bytes + LICENSE from a fresh pin, rotate the two
hashes here AND the two literals in the selftest.
