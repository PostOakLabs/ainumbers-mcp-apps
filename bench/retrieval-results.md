# TOOL-RETRIEVAL-MEASURE-1 — measured retrieval quality (2026-10-09)

- Harness: `node bench/retrieval-measure.mjs` (calls the real `bm25Search` exported from
  `worker.mjs` — the only change to that function is the single `export` keyword; scorer,
  ordering and relevance_score untouched).
- Held-out set: `bench/retrieval-intents.json` — 44 intents (22 find_tool, 22 find_chain),
  written from the user's point of view; no query copies its target's own description text.
- **Threshold, fixed before measurement (row step 1):** pass = top-5 hit rate ≥ 80% on BOTH
  arms separately.

## Result (identical before and after step 5 — the added keys are purely additive)

| arm        | top-1      | top-5      | threshold |
|------------|-----------|------------|-----------|
| find_tool  | 7/22 (31.8%)  | 10/22 (45.5%) | FAIL |
| find_chain | 11/22 (50.0%) | 15/22 (68.2%) | FAIL |

Both arms sat below the 80% bar, so per the row's decision point step 5 ran: `why_matched`
(on every result) and `coverage_gaps` (in the structuredContent of both handlers, empty branch
included) were added OUTSIDE `bm25Search`, gated by `tests/retrieval-explain.test.mjs`
(3/3 pass). Step 7 re-run of the harness quotes the same numbers — before:
find_tool 45.5% / find_chain 68.2% top-5; after: identical, per the hard STOP that the keys
change no score, no order and no relevance_score for any query.

## Where the misses concentrate (from the harness MISS lines, pre-step-5 run)

- find_tool (12 misses): paraphrase gaps — user words ("break even", "electronic invoice",
  "court filings", "deposit insurance premium") never co-occur with the node's indexed
  name/mandate text; the right node often exists but ranks 6+.
- find_chain (7 misses): same shape at chain level; several expected chains rank top-10 but
  outside top-5 (e.g. ccp-margin-monitor, cbam-liability behind cbam-fit).

No index or scorer change was made in this row; these observations are recorded for a future row.

## Holdout-2 baseline (2026-12-03, RETRIEVAL-HOLDOUT-2)

- Set: `bench/retrieval-intents-holdout-2.json` — 44 fresh intents (22 find_tool, 22 find_chain),
  committed (87e7ec7b) before `retrieval-results.md`, the MISS output or `retrieval-intents.json`
  were read. Targets sampled across 16 mandate types (max 3 per type; compliance_mandate = 3);
  no query shares 3+ consecutive words with its target's title, description or id (checked by script).
- Harness: `node bench/retrieval-measure.mjs --intents bench/retrieval-intents-holdout-2.json`
  (new flag; default file unchanged). Against origin/master 0b107249; no scorer, index or worker change.
- Bar unchanged: top-5 ≥ 80% on BOTH arms.

| arm        | top-1         | top-5         | threshold |
|------------|---------------|---------------|-----------|
| find_tool  | 7/22 (31.8%)  | 15/22 (68.2%) | FAIL |
| find_chain | 7/22 (31.8%)  | 10/22 (45.5%) | FAIL |

Misses (expected id, not in top 5): find_tool — art-07-basel31-reporting-delta-calculator,
art-657-forecast-accuracy-scorer, art-682-rule-605-publication-composer,
art-250-model-stablecoin-corridor-economics, art-40-tempo-agentic-checkout,
ml-02-credit-default-risk-scorer, art-84-settlement-efficiency-kpi. find_chain —
aca-226j-response-composer, agent-identity-verification, baas-sponsor-bank, cbdc-dlt-architecture,
cfpb-1033-open-banking, einvoicing-vida, genius-act-issuer-licensing, kyc-onboarding-cdd,
mica-travel-rule, pqc-tls-pki, supplier-invoice-three-way-match-check, treasury-clearing-access-model.

Reading: find_chain is lower here (45.5% vs 68.2% on the first set); find_tool is higher
(68.2% vs 45.5%). Different samples, so the two sets differ by a wide margin in both directions;
neither arm clears the bar on either set. Any future alias/description row should tune against
the first set only and claim success on this one.
