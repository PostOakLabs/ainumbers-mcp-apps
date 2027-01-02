// AINumbers MCP Apps server -- Cloudflare Workers runtime.
// Same tool surface as server.mjs (Render/express); stateless streamable-HTTP via fetch-to-node.
// Deploy: npx wrangler deploy   (data/ vendored by generate.mjs is served via the ASSETS binding)
// Test locally: node test-worker.mjs (simulates the Workers env in plain Node)

import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
// PROMPTS-WORKER-CONTEXT-1 P3: `completable` marks a prompt argument as having a completion
// callback. Registering one is what makes the SDK advertise capabilities.completions and answer
// completion/complete on the direct-transport path (tests, stdio-style hosts); the HTTP worker
// answers the same method earlier from the precomputed index.
import { completable } from '@modelcontextprotocol/sdk/server/completable.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { McpError, ErrorCode, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import { toReqRes, toFetchResponse } from 'fetch-to-node';
import { registerAppTool, registerAppResource, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import { PILOT } from './pilot.mjs';
// Counts SSOT (generate.mjs writes data/counts.json): the tool total in SERVER_INSTRUCTIONS
// derives from it, so the served prose can never drift from the catalog the tools/list gate
// cross-checks. Hand-typed totals went stale here — the same class MCPCOUNTS-DRIFT-CAUSE
// -2026-07-25 documented for utility counts.
import counts from './data/counts.json' with { type: 'json' };
// WEBMCP-FEEDBACK-COLLECTOR-1: the vendored agent-feedback schema twin (generate.mjs copies it
// byte-for-byte from the site's published .well-known file; scripts/check-agent-feedback-vendor.mjs
// asserts the byte equality in CI). The /feedback route validates against THESE bytes, so the
// schema agents read and the schema the collector enforces can never drift apart.
import AGENT_FEEDBACK_SCHEMA from './data/mcp/agent-feedback.schema.json' with { type: 'json' };
import { getKernel } from './kernels/index.mjs';
import { evaluateGate as gvEvaluateGate, stepId as gvStepId, isEscalationTarget, isTerminalTarget } from './kernels/_gateval.mjs';
import { isConformantEvidence as haIsConformantEvidence, evaluateHaGate } from './kernels/_hagate.mjs';
import { assembleEvidenceBundle, exportEvidenceBundleSdJwt } from './kernels/_haevidence.mjs';
import { rawPubkeyToDidKey } from './kernels/_proof.mjs';
import { verifyProofs, didKeyToPublicKey } from './embed/lib/_proof.mjs';
import { issueVc, issueSdJwt, presentSdJwtTool } from './credwork.mjs';
import { validateDefinition as checklistValidateDefinition, definitionDigest as checklistDefinitionDigest, buildStepReceipt as checklistBuildStepReceipt, verifyRun as checklistVerifyRun } from './checkrun.mjs';
import { recordChainRunAsLinks } from './intoto.mjs';
import { validateOtlpTrace, generateSpanReceiptBundle, verifySpanReceiptBundle, chainRunToOtlpTrace, parseW3cTraceparent } from './otelspan.mjs';
import { registerExportArtifact } from './exporters/index.mjs';
import { UTILITY_TOOL_NAMES } from './utility-tools.mjs';
// ERROR-REGISTRY-REQUEST-ID-SPEC (row AICONTRACT-PART-B-1): the SINGLE CONSTRUCTION SITE for
// JSON-RPC error responses — stable string names over the frozen wire codes, plus the additive
// per-request `request_id` envelope member. scripts/gate-error-registry.mjs enforces that no
// inline error construction appears outside errors.mjs (or the frozen dev-server baseline).
import { mintRequestId, protocolErrorResponse, toolDomainErrorResult, toolErrorResult, TOOL_ERRORS } from './errors.mjs';
import { assertIJson, executionHash as sharedExecutionHash, policyParametersHash as sharedPolicyParametersHash, jcsStringify } from './kernels/_hash.mjs';
import { hashesMatch } from './hash-match.mjs';
import { normalizeNullMembers, findForbiddenKey } from './_null_normalize.mjs';
import { invokeKernel } from './kernel-invoke.mjs';
import { verifyRfc3161, extractMessageImprintHex, FREETSA_ROOT_PEM } from './kernels/_rfc3161.mjs';
import { compute as c2paCompute } from './kernels/art-123-c2pa-manifest-validator.kernel.mjs';
import { dueForRenewal, verifyAllBindings } from './_blta.mjs';
import { runReserveWatchCheck, SAMPLE_RESERVE_REPORT } from './_reserve_watch.mjs';
import { runAiActEvidenceExport, SAMPLE_DECISION } from './_aiact_cron.mjs';
import { runEthProofSnapshotCheck, SAMPLE_ETH_PROOF } from './_ethproof_cron.mjs';
import { authzenEvaluateWithReceipt, authzenEvaluateBatch, authzenSearch } from './_authzen.mjs';
import { runAgentDiff, verifyBundle as redlineVerifyBundle } from './redline.mjs';
import { runLeiKybCheck } from './lei-kyb.mjs';
import { runAcdcSaidCheck } from './acdc-said-check.mjs';
import { createWorkbook, setCell, recalc, rangeDigest as wbRangeDigest, csvToWorkbook, WorkbookError, exportArtifact as wbExportArtifact } from './workbook/workbook.mjs';
import { verifyRoundtrip } from './workbook/roundtrip-verify.mjs';
import { validatePain001, parseCamt053, reconMatch, XmlParseError } from './iso20022-wb.mjs';
import { buildMmrCommitment, verifyConsistency as mmrVerifyConsistency } from './_mmr.mjs';
// GAP-a (2026-07-10): re-export the durable Workflow class so wrangler.jsonc's `workflows`
// binding (class_name: "RenewalWatchWorkflow") can find it on the main script, per CF Workflows'
// requirement that the bound class be exported from the entrypoint module.
export { RenewalWatchWorkflow } from './workflows/renewal-watch-workflow.mjs';

const BASE_URL = 'https://ainumbers.co';

// ---------------------------------------------------------------------------
// NAMED_CHAINS: Workstream F MIGRATION IN PROGRESS.
// The canonical source of truth is now chaingraph.json → "chains" array.
// build_workflow_links reads from namedChains (built from chaingraph.chains inside
// buildServer). NAMED_CHAINS retained here for reference; scheduled for removal
// after the next deploy confirms the canonical source is stable.
// Steps in chaingraph.chains use tool_id (not slug).
// ---------------------------------------------------------------------------
const NAMED_CHAINS = {
  // Live composers
  'aml-programme': {
    title: 'AML Programme',
    description: 'Customer risk rating > TM rule building > CTR/SAR thresholds > AML Policy Mandate. Full audited run available in the composer.',
    composer_url: BASE_URL + '/chaingraph/chains/aml-consolidation.html',
    steps: [
      { slug: '110-customer-risk-rating',          handoff: 'risk_tier and composite_score feed Stage 2 TM rule calibration' },
      { slug: '116-tm-rule-builder',               handoff: 'rule_set and velocity_thresholds feed Stage 3 CTR/SAR simulation' },
      { slug: '119-ctr-sar-threshold-simulator',   handoff: 'threshold_values and alert_triggers feed Stage 4 mandate payload' },
      { slug: '131-ap2-aml-mandate-builder',       handoff: 'Exports composite AML Policy Mandate -- final stage' },
    ],
  },
  'card-programme': {
    title: 'Card Programme',
    description: 'Launch readiness > interchange qualification > PCI-DSS scope > 3DS/EMV compliance > scheme fee benchmarking.',
    steps: [
      { slug: '163-card-programme-launch-readiness-checker',   handoff: 'readiness_score and gap_list feed Stage 2 interchange qualification' },
      { slug: '225-visa-mc-interchange-qualification-tester',  handoff: 'ic_category and qualification_flags feed Stage 3 PCI scope' },
      { slug: '226-pci-dss-v4-scope-wizard',                   handoff: 'scope_components and cde_boundaries feed Stage 4 3DS/EMV check' },
      { slug: '228-3ds-emv-compliance-checker',                handoff: 'compliance_status and exemptions feed Stage 5 scheme benchmarking' },
      { slug: '233-card-scheme-fee-benchmarking',              handoff: 'Exports card programme Policy Mandate -- final stage' },
    ],
  },
  'iso20022-cutover': {
    title: 'ISO 20022 Cutover',
    description: 'Truncation audit > migration score > cross-rail compatibility check.',
    steps: [
      { slug: '77-iso-truncation-auditor',             handoff: 'truncation_risks and field_map feed Stage 2 migration scoring' },
      { slug: '101-iso20022-migration-scorer',         handoff: 'migration_score and readiness_flags feed Stage 3 cross-rail check' },
      { slug: '254-iso20022-cross-rail-compatibility', handoff: 'Exports ISO 20022 cutover Policy Mandate -- final stage' },
    ],
  },
  'agentic-policy': {
    title: 'Agentic Policy',
    description: 'Agentic mandate sandbox > Google AP2 mandate builder > AP2/MCP policy validator > MCP developer readiness scorecard.',
    steps: [
      { slug: 'rbe-06-agentic-mandate-sandbox',        handoff: 'mandate_draft and guardrail_flags feed Stage 2 AP2 mandate build' },
      { slug: '285-google-ap2-mandate-builder',        handoff: 'ap2_mandate and payment_policy feed Stage 3 policy validation' },
      { slug: '320-ap2-mcp-policy-validator',          handoff: 'validation_results and policy_gaps feed Stage 4 readiness scorecard' },
      { slug: '288-mcp-developer-readiness-scorecard', handoff: 'Exports agentic policy composite mandate -- final stage' },
    ],
  },
  'treasury-corridor': {
    title: 'Treasury Corridor',
    description: 'FX netting simulation > FX hedge optimisation > corridor savings calculation.',
    steps: [
      { slug: '105-fx-netting-simulator', handoff: 'netting_savings and net_exposure feed Stage 2 hedge optimisation' },
      { slug: '76-fx-hedge-optimizer',    handoff: 'hedge_ratio and instrument_mix feed Stage 3 corridor savings model' },
      { slug: '23-corridor-savings-calc', handoff: 'Exports treasury corridor Policy Mandate -- final stage' },
    ],
  },
  // tool-chains.html prose chains
  'cbpr-cutover': {
    title: 'CBPR+ Cutover Validation',
    description: 'Validate message structure, remittance mapping, cross-rail compatibility, and schema compliance before SWIFT CBPR+ go-live.',
    composer_url: BASE_URL + '/chaingraph/chains/cbpr-cutover.html',
    steps: [
      { slug: '02-iso20022-builder',                    handoff: 'generated_xml and validation_status feed T144 remittance validation' },
      { slug: '144-iso20022-remittance-validator',      handoff: 'remittance_fields and mapping_errors feed T254 cross-rail check' },
      { slug: '254-iso20022-cross-rail-compatibility',  handoff: 'compatibility_matrix and gap_list feed T98 schema validation' },
      { slug: '98-iso20022-validator',                  handoff: 'Exports ISO 20022 validation Policy Mandate -- final stage' },
    ],
  },
  'rtp-participation': {
    title: 'Real-Time Rail Participation',
    description: 'Score FedNow/RTP participation readiness, check network rules, size intraday credit, and build the AP2 policy mandate.',
    composer_url: BASE_URL + '/chaingraph/chains/rtp-participation.html',
    steps: [
      { slug: '255-fednow-participation-readiness-scorer', handoff: 'readiness_score and gap_items feed T229 RTP network rule check' },
      { slug: '229-rtp-network-participation-checker',     handoff: 'rule_compliance and membership_flags feed T258 intraday credit sizing' },
      { slug: '258-intraday-credit-facility-sizer',        handoff: 'credit_requirement and peak_exposure feed T259 AP2 policy build' },
      { slug: '259-ap2-rtp-policy-builder',                handoff: 'Exports RTP participation Policy Mandate -- final stage' },
    ],
  },
  'sca-consent-fapi': {
    title: 'SCA, Consent, and FAPI Compliance',
    description: 'Map SCA exemptions, build consent scope, validate FAPI security profile, and generate consent receipts.',
    composer_url: BASE_URL + '/chaingraph/chains/sca-consent-fapi.html',
    steps: [
      { slug: '92-sca-exemption-mapper',      handoff: 'exemption_map and risk_scores feed T91 consent scope builder' },
      { slug: '91-consent-dashboard-builder', handoff: 'consent_scope and framework_flags feed T97 FAPI validation' },
      { slug: '97-fapi-security-validator',   handoff: 'fapi_profile and security_gaps feed T96 consent receipt generation' },
      { slug: '96-consent-receipt-generator', handoff: 'Exports SCA/consent/FAPI Policy Mandate -- final stage' },
    ],
  },
  'dora-readiness': {
    title: 'DORA ICT Risk to NCA Submission',
    description: 'Gap analysis > resilience testing design > proportionality assessment > AP2 DORA Policy Mandate. Full orchestrated run available in the composer.',
    composer_url: BASE_URL + '/chaingraph/chains/dora-readiness.html',
    steps: [
      { slug: '300-dora-ict-risk-gap-analyser',       handoff: 'gap_findings and ict_risk_score feed T304 resilience testing design' },
      { slug: '304-dora-resilience-testing-designer', handoff: 'testing_plan and tlpt_scope feed T307 proportionality assessment' },
      { slug: '307-dora-proportionality-assessment',  handoff: 'proportionality_tier and obligations feed T310 policy mandate build' },
      { slug: '310-ap2-dora-policy-mandate-builder',  handoff: 'Exports DORA ICT risk Policy Mandate -- final stage' },
    ],
  },
  'transaction-screening': {
    title: 'Transaction Screening and Rule-Building',
    description: 'Sanctions screening > FATF travel rule > fraud investigation.',
    composer_url: BASE_URL + '/chaingraph/chains/transaction-screening.html',
    steps: [
      { slug: '43-batch-sanctions-screening', handoff: 'screening_results and hit_list feed T222 travel rule check' },
      { slug: '222-fatf-travel-rule-checker', handoff: 'travel_rule_status and originator_flags feed T80 fraud investigation' },
      { slug: '80-fraud-investigation-lab',   handoff: 'Exports transaction screening Policy Mandate -- final stage' },
    ],
  },
  'regulatory-impact': {
    title: 'Regulatory Impact to Policy Mandate',
    description: 'Regulatory change impact assessment > NIS2/DORA overlap mapping > AP2 DORA Policy Mandate.',
    composer_url: BASE_URL + '/chaingraph/chains/regulatory-impact.html',
    steps: [
      { slug: '318-regulatory-change-impact-assessor', handoff: 'impact_domains and change_timeline feed T309 NIS2/DORA overlap map' },
      { slug: '309-nis2-dora-overlap-mapper',          handoff: 'overlap_matrix and dual_obligations feed T310 policy mandate build' },
      { slug: '310-ap2-dora-policy-mandate-builder',   handoff: 'Exports regulatory impact Policy Mandate -- final stage' },
    ],
  },
  'fx-corridor': {
    title: 'Corridor Cost and Failure Analysis',
    description: 'FX margin transparency > cross-border failure modelling > corridor cost ranking > payment corridor optimisation.',
    composer_url: BASE_URL + '/chaingraph/chains/fx-corridor.html',
    steps: [
      { slug: '209-fx-margin-cost-transparency',        handoff: 'margin_breakdown and all-in-cost feed T210 failure modelling' },
      { slug: '210-cross-border-payment-failure-model', handoff: 'failure_rates and root_causes feed T216 corridor cost ranking' },
      { slug: '216-corridor-cost-ranker',               handoff: 'corridor_ranking and cost_delta feed T95 optimisation' },
      { slug: '95-payment-corridor-optimizer',          handoff: 'Exports FX corridor Policy Mandate -- final stage' },
    ],
  },
  'pd-lgd-covenant': {
    title: 'PD, LGD, EAD to Covenant Compliance',
    description: 'Credit risk parameter modelling > Basel RWA calculation > financial covenant compliance check.',
    composer_url: BASE_URL + '/chaingraph/chains/pd-lgd-covenant.html',
    steps: [
      { slug: '198-pd-lgd-ead-modeller',                   handoff: 'pd, lgd, ead values feed T201 Basel RWA calculation' },
      { slug: '201-basel-rwa-calculator',                  handoff: 'rwa_total and capital_requirement feed T199 covenant compliance' },
      { slug: '199-financial-covenant-compliance-checker', handoff: 'Exports credit risk Policy Mandate -- final stage' },
    ],
  },
  'stablecoin-reserve': {
    title: 'GENIUS Act / MiCA Reserve Compliance',
    description: 'Reserve portfolio optimisation > smart contract validation > RWA tokenisation cost modelling.',
    composer_url: BASE_URL + '/chaingraph/chains/stablecoin-reserve.html',
    steps: [
      { slug: '328-genius-act-reserve-optimizer', handoff: 'reserve_composition and compliance_status feed T54 smart contract validation' },
      { slug: '54-smart-contract-validator',      handoff: 'contract_audit and risk_flags feed T66 RWA tokenisation cost model' },
      { slug: '66-rwa-tokenization-cost-model',   handoff: 'Exports stablecoin reserve Policy Mandate -- final stage' },
    ],
  },
  'baas-programme': {
    title: 'BaaS Provider Selection to Compliance Mapping',
    description: 'BaaS provider scoring > embedded lending unit economics > compliance control mapping > B2B fraud detection.',
    composer_url: BASE_URL + '/chaingraph/chains/baas-programme.html',
    steps: [
      { slug: '152-baas-provider-comparator',          handoff: 'provider_scores and selection_rationale feed T160 unit economics' },
      { slug: '160-embedded-lending-unit-economics',   handoff: 'unit_economics and margin_drivers feed T158 compliance mapping' },
      { slug: '158-fintech-compliance-control-mapper', handoff: 'control_gaps and framework_obligations feed T140 fraud detection' },
      { slug: '140-b2b-payment-fraud-detector',        handoff: 'Exports BaaS programme Policy Mandate -- final stage' },
    ],
  },
  'card-interchange': {
    title: 'Interchange Optimisation to Scheme Compliance',
    description: 'Interchange optimisation > Visa/MC qualification testing > scheme fee benchmarking > 3DS/EMV compliance.',
    composer_url: BASE_URL + '/chaingraph/chains/card-interchange.html',
    steps: [
      { slug: '52-interchange-optimizer',                     handoff: 'optimal_mcc and routing_strategy feed T225 qualification testing' },
      { slug: '225-visa-mc-interchange-qualification-tester', handoff: 'ic_category and qualification_flags feed T233 scheme fee benchmarking' },
      { slug: '233-card-scheme-fee-benchmarking',             handoff: 'fee_delta and scheme_comparison feed T228 3DS/EMV compliance' },
      { slug: '228-3ds-emv-compliance-checker',               handoff: 'Exports card interchange Policy Mandate -- final stage' },
    ],
  },
  // Wave 2 high-TAM workflow composers
  'fraud-decisioning': {
    title: 'Fraud & Scam Decisioning',
    description: 'Velocity rule building > structuring pattern detection > fraud investigation > APP-scam risk scoring > fraud/velocity policy mandate.',
    composer_url: BASE_URL + '/chaingraph/chains/fraud-decisioning.html',
    steps: [
      { slug: '256-rtp-fraud-velocity-rule-builder', handoff: 'rule_set and velocity_thresholds feed Stage 2 structuring pattern detection' },
      { slug: '117-structuring-pattern-detector',    handoff: 'detected_patterns and risk_flags feed Stage 3 fraud investigation' },
      { slug: '80-fraud-investigation-lab',          handoff: 'investigation_findings and disposition feed Stage 4 APP-scam scoring' },
      { slug: '322-app-scam-risk-assessor',          handoff: 'Exports fraud/velocity Policy Mandate -- final stage' },
    ],
  },
  'credit-decisioning': {
    title: 'Credit Decisioning',
    description: 'PD/LGD/EAD modelling > Basel RWA calculation > RAROC pricing > covenant compliance check > facility structuring > composite credit mandate.',
    composer_url: BASE_URL + '/chaingraph/chains/credit-decisioning.html',
    steps: [
      { slug: '198-pd-lgd-ead-modeller',                   handoff: 'pd, lgd, ead values feed Stage 2 Basel RWA calculation' },
      { slug: '201-basel-rwa-calculator',                  handoff: 'rwa_total and capital_requirement feed Stage 3 RAROC pricing' },
      { slug: '437-raroc-loan-pricing',                    handoff: 'raroc and hurdle_rate feed Stage 4 covenant compliance' },
      { slug: '199-financial-covenant-compliance-checker', handoff: 'covenant_status and breach_flags feed Stage 5 facility structuring' },
      { slug: '435-credit-facility-structuring',           handoff: 'Exports credit decisioning Policy Mandate -- final stage' },
    ],
  },
  'consumer-protection': {
    title: 'Consumer Protection & FCA Consumer Duty',
    description: 'Vulnerability assessment > fair-value assessment > MiFID costs & charges > PRIIPs KID compliance > Consumer Duty board MI > composite consumer-duty mandate.',
    steps: [
      { slug: '395-consumer-duty-vulnerability-assessment-builder', handoff: 'vulnerability_segments feed Stage 2 fair-value assessment' },
      { slug: '396-consumer-duty-price-value-assessment',           handoff: 'value_rating and outlier_flags feed Stage 3 costs aggregation' },
      { slug: '428-mifid-costs-charges-calculator',                 handoff: 'total_cost_ratio and cost_breakdown feed Stage 4 KID check' },
      { slug: '448-priips-kid-compliance-checker',                  handoff: 'kid_compliance_status feeds Stage 5 board MI framework' },
      { slug: '397-consumer-duty-mi-framework-builder',             handoff: 'Exports consumer protection Policy Mandate -- final stage' },
    ],
  },
  'stablecoin-compliance': {
    title: 'Stablecoin Compliance (GENIUS Act / MiCA)',
    description: 'Issuance architecture > reserve stress testing > GENIUS Act compliance > MiCA white paper / CASP > composite stablecoin compliance mandate.',
    composer_url: BASE_URL + '/chaingraph/chains/stablecoin-compliance.html',
    steps: [
      { slug: '53-cbdc-architecture-comparator',                      handoff: 'architecture_choice feeds Stage 2 reserve stress testing' },
      { slug: '388-stablecoin-reserve-stress-test-modeller',          handoff: 'reserve_adequacy and stress_results feed Stage 3 GENIUS Act check' },
      { slug: '386-genius-act-payment-stablecoin-compliance-checker', handoff: 'genius_compliance_status feeds Stage 4 MiCA white paper' },
      { slug: '390-mica-white-paper-builder',                         handoff: 'Exports stablecoin compliance Policy Mandate -- final stage' },
    ],
  },
  'model-risk-governance': {
    title: 'Model Risk & AI-Fairness Governance',
    description: 'EU AI Act risk classification > SR 11-7 MRM gap assessment > fair-lending bias testing > AI Act Art.9 risk-management system > AI-governance mandate.',
    steps: [
      { slug: '327-eu-ai-act-risk-class-mapper',               handoff: 'risk_tier and obligations feed Stage 2 MRM gap assessment' },
      { slug: '451-sr11-7-model-risk-management-gap-assessor', handoff: 'mrm_gaps and severity feed Stage 3 fair-lending testing' },
      { slug: '452-fair-lending-ai-bias-assessment',           handoff: 'disparate_impact_metrics feed Stage 4 Art.9 RMS build' },
      { slug: '333-eu-ai-act-article9-risk-mgmt-builder',      handoff: 'Exports AI-governance Policy Mandate -- final stage' },
    ],
  },
  // Wave 3 high-TAM workflow composers
  'instant-payments-vop': {
    title: 'Instant Payments & Verification of Payee Readiness',
    description: 'Rail participation readiness > Verification of Payee simulation > intraday liquidity sizing > IPR annual report > instant-payments policy mandate. EU Instant Payments Regulation (VoP mandatory since Oct 2025). Full audited run in the composer.',
    composer_url: BASE_URL + '/chaingraph/chains/instant-payments-vop.html',
    steps: [
      { slug: '229-rtp-network-participation-checker',   handoff: 'participation_gaps feed Stage 2 VoP simulation' },
      { slug: '289-verification-of-payee-simulator',     handoff: 'vop_match_rates and response_timing feed Stage 3 liquidity sizing' },
      { slug: '258-intraday-credit-facility-sizer',      handoff: 'intraday_facility_size feeds Stage 4 IPR report' },
      { slug: '349-sepa-ipr-annual-report-builder',      handoff: 'ipr_report_data feeds Stage 5 RTP policy mandate' },
      { slug: '259-ap2-rtp-policy-builder',              handoff: 'Exports instant-payments Policy Mandate -- final stage' },
    ],
  },
  'baas-sponsor-bank': {
    title: 'BaaS / Sponsor-Bank Oversight & Readiness',
    description: 'Provider selection > FBO account structure > ledger architecture > BSA/AML control mapping > sponsor-bank readiness score. Post-Synapse third-party oversight; full audited run in the composer.',
    steps: [
      { slug: '152-baas-provider-comparator',           handoff: 'provider_shortlist feeds Stage 2 FBO structuring' },
      { slug: '153-fbo-account-structure-simulator',    handoff: 'fbo_structure and reconciliation_model feed Stage 3 ledger design' },
      { slug: '154-ledger-architecture-builder',        handoff: 'ledger_topology feeds Stage 4 control mapping' },
      { slug: '158-fintech-compliance-control-mapper',  handoff: 'control_gaps feed Stage 5 readiness scoring' },
      { slug: '162-sponsor-bank-readiness-scorer',      handoff: 'Exports BaaS programme Policy Mandate -- final stage' },
    ],
  },
  'einvoicing-vida': {
    title: 'E-Invoicing & ViDA Digital Reporting',
    description: 'DRR readiness > B2B e-invoice compliance (EN16931) > Peppol XML audit > invoice-to-ISO20022 bridge > e-invoicing compliance mandate. EU ViDA phased mandates 2026-2030.',
    composer_url: BASE_URL + '/chaingraph/chains/einvoicing-vida.html',
    steps: [
      { slug: '179-vida-drr-readiness-scorer',      handoff: 'drr_gaps feed Stage 2 e-invoice compliance scoring' },
      { slug: '180-b2b-einvoice-compliance-scorer', handoff: 'compliance_score and field_errors feed Stage 3 XML audit' },
      { slug: '174-peppol-xml-auditor',             handoff: 'xml_validation_results feed Stage 4 ISO 20022 bridge' },
      { slug: '178-invoice-to-iso20022-bridge',     handoff: 'Exports e-invoicing Policy Mandate -- final stage' },
    ],
  },
  'us-banking-compliance': {
    title: 'US Consumer-Banking Compliance',
    description: 'HMDA reportability > BSA/SAR filing adequacy > Reg E dispute timelines > Durbin interchange analysis > consumer-banking compliance mandate.',
    steps: [
      { slug: '444-hmda-reportability-checker',            handoff: 'reportable_loans and data_gaps feed Stage 2 BSA/SAR check' },
      { slug: '445-bsa-sar-filing-adequacy-checker',       handoff: 'sar_adequacy_flags feed Stage 3 Reg E workflow' },
      { slug: '442-reg-e-dispute-workflow-builder',        handoff: 'dispute_timelines feed Stage 4 Durbin analysis' },
      { slug: '443-durbin-amendment-interchange-analyzer', handoff: 'Exports consumer-banking compliance Policy Mandate -- final stage' },
    ],
  },

  // Wave 4 composers
  'wealth-advisory-regbi': {
    title: 'US Wealth & Advisory — Reg BI Suitability',
    description: 'Model portfolio risk > Reg BI best-interest check (T463 NEW) > portfolio construction/rebalancing > costs & fee disclosure > Form CRS (T464 NEW). SEC Reg BI 2026 FINRA enforcement priority.',
    steps: [
      { slug: '429-model-portfolio-risk-analytics',       handoff: 'risk_profile and model_allocation feed Stage 2 Reg BI best-interest check' },
      { slug: '463-reg-bi-best-interest-checker',         handoff: 'reg_bi_verdict and obligation_gaps feed Stage 3 portfolio construction' },
      { slug: '432-portfolio-drift-rebalancing',          handoff: 'rebalancing_trades and cost_estimates feed Stage 4 costs disclosure' },
      { slug: '428-mifid-costs-charges-calculator',       handoff: 'total_cost_bps and riy feed Stage 5 Form CRS' },
      { slug: '464-form-crs-generator',                   handoff: 'Exports composite Reg BI suitability Policy Mandate -- final stage' },
    ],
  },

  'bnpl-programme': {
    title: 'BNPL Programme — FCA Regulation',
    description: 'FCA BNPL readiness > affordability modelling > APR calculation > disclosure templates > arrears & collections policy. FCA BNPL regulation in force 15 Jul 2026.',
    steps: [
      { slug: '187-bnpl-fca-readiness-checker',               handoff: 'readiness_score and gap_list feed Stage 2 affordability model' },
      { slug: '190-bnpl-affordability-assessment-modeller',   handoff: 'affordability_result and repayment_schedule feed Stage 3 APR calc' },
      { slug: '193-bnpl-apr-calculator',                      handoff: 'representative_apr and total_charge feed Stage 4 disclosure templates' },
      { slug: '191-bnpl-disclosure-template-generator',       handoff: 'pcci_template and summary_box feed Stage 5 arrears assessment' },
      { slug: '192-bnpl-arrears-collections-checker',         handoff: 'Exports composite BNPL programme Policy Mandate -- final stage' },
    ],
  },

  'pi-emi-authorisation': {
    title: 'PI/EMI Authorisation — PSD2/PSRs',
    description: 'PI authorisation readiness > EMI capital requirements > PI own funds (PSD2 Art.9) > PSP safeguarding assessment > PSR APP reimbursement liability. FCA/EBA payment services perimeter.',
    steps: [
      { slug: '404-payment-institution-authorisation-readiness-checker', handoff: 'readiness_gaps and business_volumes feed Stage 2 capital calc' },
      { slug: '405-emi-capital-requirements-calculator',                  handoff: 'emi_capital_requirement and method_results feed Stage 3 own funds' },
      { slug: '418-pi-own-funds-calculator',                             handoff: 'own_funds_requirement feeds Stage 4 safeguarding assessment' },
      { slug: '269-psp-safeguarding-assessment',                         handoff: 'safeguarding_method and shortfall feed Stage 5 APP liability' },
      { slug: '406-psr-app-reimbursement-liability-splitter',            handoff: 'Exports composite PI/EMI authorisation Policy Mandate -- final stage' },
    ],
  },

  // Wave 5 high-TAM workflow composers
  'crypto-tax-reporting': {
    title: 'Crypto-Asset Tax Reporting (CARF / DAC8 / 1099-DA)',
    description: 'End-to-end crypto-asset tax reporting workflow: CARF/DAC8 reportable classification > cost-basis and gain/loss calculation > IRS Form 1099-DA assembly > CASP readiness scoring. Covers OECD CARF, EU DAC8, and US TD 9996 (1099-DA). ⚠ US-CARF exchange not effective until 2027.',
    composer_url: BASE_URL + '/chaingraph/chains/crypto-tax-reporting.html',
    steps: [
      { slug: '465-carf-dac8-reportable-classifier',        handoff: 'reportable_users and reportable_txns feed Stage 2 basis calc' },
      { slug: '466-crypto-cost-basis-gain-calculator',      handoff: 'gain_loss_schedule feeds Stage 3 1099-DA assembly' },
      { slug: '467-form-1099-da-generator',                 handoff: 'filing_records feed Stage 4 readiness scoring' },
      { slug: '468-casp-tax-reporting-readiness-scorer',    handoff: 'Exports crypto-tax reporting Policy Mandate -- final stage' },
    ],
  },

  'bank-capital-liquidity': {
    title: 'Bank Capital & Liquidity (Basel III)',
    description: 'Full Basel III capital and liquidity workflow: RWA calculation > LCR > NSFR > leverage ratio > Pillar 3 disclosure. Covers BCBS 189, 238, 295, 270/360, 309/400.',
    composer_url: BASE_URL + '/chaingraph/chains/bank-capital-liquidity.html',
    steps: [
      { slug: '201-basel-rwa-calculator',             handoff: 'rwa_total and credit/market/ops breakdown feed Stage 2 LCR' },
      { slug: '469-lcr-calculator',                   handoff: 'hqla_total and nco feed Stage 3 NSFR' },
      { slug: '470-nsfr-calculator',                  handoff: 'asf and rsf totals feed Stage 4 leverage ratio' },
      { slug: '471-leverage-ratio-calculator',        handoff: 'tier1 and exposure measure feed Stage 5 Pillar 3 disclosure' },
      { slug: '472-pillar-3-disclosure-builder',      handoff: 'Exports composite Basel III capital & liquidity Policy Mandate -- final stage' },
    ],
  },

  'pillar-two-globe': {
    title: 'Pillar Two GloBE Minimum Tax',
    description: 'OECD Pillar Two GloBE end-to-end workflow: ETR per jurisdiction > top-up tax and QDMTT/IIR/UTPR allocation > safe harbour eligibility > GloBE Information Return (GIR). 15% global minimum ETR. ⚠ US-HQ groups exempt from IIR and UTPR per the OECD January 2026 side-by-side package. First GIR filings due 30 June 2026.',
    composer_url: BASE_URL + '/chaingraph/chains/pillar-two-globe.html',
    steps: [
      { slug: '473-globe-etr-jurisdiction-calculator',      handoff: 'etr_by_jur and sbie_amounts feed Stage 2 top-up tax calc' },
      { slug: '474-topup-tax-qdmtt-calculator',             handoff: 'topup_amounts and qdmtt_allocation feed Stage 3 safe harbour check' },
      { slug: '475-pillar-two-safe-harbour-checker',        handoff: 'safe_harbour_flags feed Stage 4 GIR Builder' },
      { slug: '476-gir-builder',                            handoff: 'Exports composite Pillar Two GloBE Policy Mandate -- final stage' },
    ],
  },

  // Wave 6 — EU Consumer Credit (CCD2)
  'ccd2-consumer-credit': {
    title: 'EU Consumer Credit (CCD2)',
    description: 'Scope classification > Art. 18 creditworthiness > SECCI pre-contractual disclosure > readiness. CCD2 (Directive (EU) 2023/2225) applies from 20 Nov 2026; brings BNPL and interest-free instalments into scope EU-wide. Full audited run in the composer.',
    steps: [
      { slug: '481-ccd2-scope-classifier',                          handoff: 'in_scope_products and obligation_tier feed Stage 2' },
      { slug: '482-ccd2-creditworthiness-assessment-builder',       handoff: 'assessment_framework feeds Stage 3 disclosure' },
      { slug: '483-ccd2-secci-precontractual-disclosure-generator', handoff: 'disclosure_set feeds Stage 4 readiness scoring' },
      { slug: '484-ccd2-readiness-scorer',                          handoff: 'Exports CCD2 Policy Mandate -- final stage' },
    ],
  },

  // Wave 6 — EU AML Single Rulebook (AMLR)
  'amlr-single-rulebook': {
    title: 'EU AML Single Rulebook (AMLR)',
    description: 'Obliged-entity scope > UBO / beneficial ownership > cash limit & EDD classification > CDD policy > readiness. AMLR (Regulation (EU) 2024/1624) applies from 10 Jul 2027; football-club provisions 2029.',
    composer_url: BASE_URL + '/chaingraph/chains/aml-consolidation.html',
    steps: [
      { slug: '485-amlr-obliged-entity-scope-mapper',          handoff: 'entity_type and obligations feed Stage 2 UBO mapping' },
      { slug: '486-amlr-ubo-beneficial-ownership-mapper',      handoff: 'ubo_tier and edd_triggers feed Stage 3 cash/EDD classifier' },
      { slug: '487-amlr-cash-limit-edd-classifier',            handoff: 'cash_verdict and edd_flags feed Stage 4 CDD policy builder' },
      { slug: '488-amlr-cdd-policy-builder',                   handoff: 'cdd_tier_config feeds Stage 5 readiness' },
      { slug: '350-amla-2027-readiness-gap-analyzer',          handoff: 'Exports composite AML Policy Mandate -- final stage' },
    ],
  },

  // Wave 6 — eIDAS 2.0 / EUDI Wallet acceptance
  'eudi-wallet-acceptance': {
    title: 'eIDAS 2.0 / EUDI Wallet Acceptance',
    description: 'Attribute attestation mapping > wallet-based KYC flow design > RP registration check > readiness scoring. eIDAS 2.0 (Regulation (EU) 2024/1183); EUDI Wallet available all EU MS 31 Dec 2026; FI SCA acceptance ~Dec 2027 (Art. 5f).',
    composer_url: BASE_URL + '/chaingraph/chains/eudi-wallet.html',
    steps: [
      { slug: '489-eudi-attribute-attestation-mapper',              handoff: 'pid_attributes and qeaa_map feed Stage 2 KYC flow' },
      { slug: '490-eudi-kyc-flow-designer',                        handoff: 'kyc_flow_steps feed Stage 3 RP registration check' },
      { slug: '491-eudi-relying-party-registration-checker',       handoff: 'rp_registration_status feeds Stage 4 readiness' },
      { slug: '348-eidas2-eudi-wallet-relying-party-readiness-scorer', handoff: 'Exports EUDI Acceptance Mandate -- final stage' },
    ],
  },

  // Wave 6 — Nacha Phase 2 ACH Fraud Monitoring (effective 2026-06-22)
  'ach-fraud-monitoring': {
    title: 'ACH Fraud Monitoring (Nacha Phase 2)',
    description: 'Procedure builder (role-based) > false-pretenses scenario simulator > annual audit pack generator. Nacha Phase 2 removes the $5M volume threshold; effective 2026-06-22. All RDFI, Originator, TPSP, TPS, and ODFI participants must have risk-based credit-entry fraud monitoring in place.',
    composer_url: BASE_URL + '/chaingraph/chains/ach-fraud-monitoring.html',
    steps: [
      { slug: '492-ach-fraud-monitoring-procedure-builder',      handoff: 'roles and risk_tier feed Stage 2 scenario simulator and Stage 3 audit pack' },
      { slug: '493-ach-false-pretenses-credit-entry-simulator',  handoff: 'scenario obligations and recovery path inform Stage 3 gap identification' },
      { slug: '494-ach-fraud-monitoring-audit-pack-generator',   handoff: 'Exports annual review audit binder + composite ACH Fraud Policy Mandate -- final stage' },
    ],
  },

  // Wave 7 — Post-Quantum Cryptography Migration
  'pqc-migration': {
    title: 'Post-Quantum Cryptography Migration',
    description: 'End-to-end PQC migration workflow: crypto asset inventory (NISTIR 8547 classification) > HNDL quantum risk scoring > phased migration roadmap (FIPS 203/204/205) > crypto-agility readiness score. Composite PQC migration mandate. RSA/ECDSA/ECDH/DH deprecated 2030, disallowed 2035; DSA already disallowed.',
    composer_url: BASE_URL + '/chaingraph/chains/pqc-migration.html',
    steps: [
      { slug: '499-crypto-asset-inventory-classifier',  handoff: 'classified_assets and algorithm_status feed Stage 2 HNDL risk scoring' },
      { slug: '500-hndl-quantum-risk-scorer',           handoff: 'hndl_priority per system (immediate/within_2_years/within_5_years/post_2030/monitor) feed Stage 3 roadmap' },
      { slug: '501-pqc-migration-roadmap-builder',      handoff: 'migration_phases and target_algorithms (ML-KEM/ML-DSA/SLH-DSA) feed Stage 4 agility assessment' },
      { slug: '502-crypto-agility-readiness-scorer',    handoff: 'Exports composite PQC migration Policy Mandate -- final stage' },
    ],
  },

  // Wave 6 — Agentic Commerce Merchant Readiness
  'agentic-checkout': {
    title: 'Agentic Checkout Protocol Readiness',
    description: 'Protocol selector (UCP/ACP/x402/Visa TAP) > ACP/UCP product-feed conformance auditor > agent-traffic acceptance policy builder. Produces a composite Policy Mandate covering protocol recommendation, feed conformance gaps, and agent-guardrail policy. T497 x402 Micropayment Pricing Modeler is a standalone branch tool.',
    steps: [
      { slug: '495-agentic-checkout-protocol-selector',          handoff: 'protocol_recommendation and stack_config feed Stage 2 conformance auditor' },
      { slug: '496-acp-ucp-product-feed-conformance-auditor',    handoff: 'conformance_gaps and fix_checklist feed Stage 3 acceptance policy' },
      { slug: '498-agent-traffic-acceptance-policy-builder',     handoff: 'Exports agent-traffic acceptance Policy Mandate -- final stage' },
    ],
  },

  // Wave 6 ChainGraph — Agent Commerce Cross-Protocol Conformance
  'agent-commerce-conformance': {
    title: 'Agent Commerce Cross-Protocol Conformance',
    description: 'AP2 v0.2 mandate chain > ACP checkout conformance > x402 settlement modelling > unified cross-protocol conformance verdict. Validates one agent purchase end-to-end: AP2 Intent→Cart→Payment + ACP CheckoutRequest + Visa TAP RFC 9421 HTTP Message Signature + x402 settlement leg. Issues a single execution_hash receipt covering all four protocols (ChainGraph Standard v0.1).',
    composer_url: BASE_URL + '/chaingraph/chains/agent-commerce-conformance.html',
    steps: [
      { slug: 'art-01-ap2-mandate-chain-validator',          handoff: 'ap2_mandate and execution_hash (H1) feed Stage 2 ACP checkout conformance' },
      { slug: 'art-12-acp-checkout-conformance-validator',   handoff: 'acp_verdict and conformance_flags + execution_hash (H2) feed Stage 3 x402 settlement model' },
      { slug: 'art-03-x402-settlement-modeler',              handoff: 'x402_payload and settlement execution_hash (H3) feed Stage 4 cross-protocol validator' },
      { slug: 'art-30-agent-commerce-conformance-validator', handoff: 'Exports unified AP2+ACP+TAP+x402 cross-protocol conformance mandate; execution_hash (H4) covers full transaction -- final stage' },
    ],
  },

  // Wave 6 ChainGraph — Agent Identity & Trust-Chain
  'agent-identity-trust': {
    title: 'Agent Identity & Trust-Chain',
    description: 'A2A agent-card + delegated-authority trust-chain validation > KYA-OS identity attestation > spend-policy simulation. The horizontal agent-to-agent trust complement: who is the agent, what is it authorized to do, does its spend policy hold. Each node emits a hash-anchored ChainGraph artifact.',
    composer_url: BASE_URL + '/chaingraph/chains/agent-identity-trust.html',
    steps: [
      { slug: 'art-32-a2a-agent-card-trust-chain-validator', handoff: 'a2a_card + trust-chain verdict and execution_hash feed Stage 2 KYA attestation' },
      { slug: 'art-04-agent-identity-attestation-checker',   handoff: 'attestation verdict and execution_hash feed Stage 3 spend-policy simulation' },
      { slug: 'art-02-agent-spend-policy-simulator',         handoff: 'Exports the agent-identity-trust policy artifact -- final stage' },
    ],
  },

  // Wave 6 ChainGraph — MCP Server Attestation
  'mcp-server-attestation': {
    title: 'MCP Server Attestation',
    description: 'MCP deployability diagnostic > developer readiness scorecard > signed server self-attestation (composite A-F grade). Dogfooding -- the AINumbers MCP server can attest itself. Each node emits a hash-anchored ChainGraph artifact.',
    composer_url: BASE_URL + '/chaingraph/chains/mcp-server-attestation.html',
    steps: [
      { slug: 'art-28-mcp-server-deployability-diagnostic', handoff: 'deployability grade and execution_hash feed Stage 2 readiness scorecard' },
      { slug: 'art-18-mcp-developer-readiness-scorecard',   handoff: 'readiness score and execution_hash feed Stage 3 self-attestation' },
      { slug: 'art-33-mcp-server-self-attestation-pack',    handoff: 'Exports the composite MCP server attestation artifact -- final stage' },
    ],
  },

  // Wave 9 ChainGraph — Tempo Network
  'tempo-fit': {
    title: 'Tempo Fit Diagnostic',
    description: 'Single-node D0 diagnostic grading an organisation A–F across four Tempo use cases (Issue/TIP-20, Payments rail, Agent/MPP, Commerce/checkout). Routes to W-A, W-B, W-C, or W-D chain based on dimension scores.',
    composer_url: BASE_URL + '/chaingraph/chains/tempo-fit.html',
    steps: [
      { slug: 'art-34-tempo-fit-diagnostic', handoff: 'dim_scores and primary_recommendation route to tempo-payments / tempo-issuance / tempo-mpp-agent / tempo-agentic-checkout chains' },
    ],
  },

  'tempo-payments': {
    title: 'Tempo Payments Business Case',
    description: 'W-A chain. Models CFO-level cost savings of migrating payroll, remittance, or merchant settlement to Tempo vs card/SWIFT/ACH/SEPA. Outputs annual savings ($, bps), break-even months, finality improvement, and a CFO memo.',
    composer_url: BASE_URL + '/chaingraph/chains/tempo-payments.html',
    steps: [
      { slug: 'art-35-tempo-payments-business-case', handoff: 'annual_savings, per_tx_saving, break_even_months, and cfο_memo feed downstream issuance or agent chains' },
    ],
  },

  'tempo-mpp-agent': {
    title: 'Tempo MPP Agent Mandate',
    description: 'W-C chain. Decode MPP session → AP2 mandate chain validation → agent spend-policy simulation → KYA identity attestation. The agent emits the mandate; the merchant re-verifies execution_hash before honoring the HTTP-402 response.',
    composer_url: BASE_URL + '/chaingraph/chains/tempo-mpp-agent.html',
    steps: [
      { slug: 'art-36-tempo-mpp-agent-mandate',      handoff: 'session_mandate and execution_hash (H1) + AP2 mapping feed Stage 2 mandate validation' },
      { slug: 'art-01-ap2-mandate-chain-validator',  handoff: 'ap2_mandate verdict and execution_hash (H2) feed Stage 3 spend-policy simulation' },
      { slug: 'art-02-agent-spend-policy-simulator', handoff: 'spend_policy verdict and execution_hash (H3) feed Stage 4 KYA attestation' },
      { slug: 'art-04-agent-identity-attestation-checker', handoff: 'Exports composite MPP agent mandate with execution_hash (H4) -- final stage' },
    ],
  },

  'tempo-issuance': {
    title: 'Tempo Stablecoin Issuance',
    description: 'W-B chain. TIP-20 config lint + TIP-403 policy design → GENIUS Act reserve pre-check → AML typology pre-screen. Dual US GENIUS PPSI + EU MiCA EMT compliance. GENIUS Act enacted; GENIUS PPSI AML Rule Fed. Reg. 2026-06963 NPRM.',
    composer_url: BASE_URL + '/chaingraph/chains/tempo-issuance.html',
    steps: [
      { slug: 'art-37-tempo-stablecoin-issuance',         handoff: 'genius_checks, mica_checks, overall_verdict, and issuer_lei feed Stage 2 reserve pre-check' },
      { slug: 'art-06-genius-act-reserve-attestation',    handoff: 'reserve_attestation verdict feeds Stage 3 AML pre-screen' },
      { slug: 'art-10-amla-transaction-typology-risk-scorer', handoff: 'Exports composite stablecoin issuance compliance mandate -- final stage' },
    ],
  },

  'tempo-onchain-aml': {
    title: 'Tempo On-Chain AML',
    description: 'W-E chain. TIP-403 freeze/allowlist pre-check → TIP-20 batch AML + FATF Travel Rule screening → typology risk scoring. Bilateral: sending VASP emits Travel Rule attestation; receiving VASP re-verifies. FATF ≥$3,000; BSA SAR ≥$5,000.',
    composer_url: BASE_URL + '/chaingraph/chains/tempo-onchain-aml.html',
    steps: [
      { slug: 'art-37-tempo-stablecoin-issuance',             handoff: 'tip403_controls verified before batch screening' },
      { slug: 'art-38-tempo-onchain-aml',                     handoff: 'sar_determination, travel_rule_attestation, and execution_hash feed Stage 3 typology scoring' },
      { slug: 'art-10-amla-transaction-typology-risk-scorer', handoff: 'Exports composite AML + Travel Rule mandate -- final stage' },
    ],
  },

  'tempo-zone-disclosure': {
    title: 'Tempo Zone Disclosure',
    description: 'W-F chain. Operator AML screen on full Zone tx set → selective-disclosure attestation → ZK compliance proof. Confirms TIP-403 propagates cross-zone. Zones: operator sees all, users see own, outsiders see ZK proofs (June 2026).',
    composer_url: BASE_URL + '/chaingraph/chains/tempo-zone-disclosure.html',
    steps: [
      { slug: 'art-38-tempo-onchain-aml',         handoff: 'aml_verdict and execution_hash (H1) feed Stage 2 zone disclosure attestation' },
      { slug: 'art-39-tempo-zone-disclosure',     handoff: 'zone_attestation verdict and execution_hash (H2) feed Stage 3 ZK proof generation' },
      { slug: 'cry-01-zk-compliance-proof-generator', handoff: 'Exports privacy-and-auditability attestation + ZK proof -- final stage' },
    ],
  },

  'tempo-agentic-checkout': {
    title: 'Tempo Agentic Checkout',
    description: 'W-D chain. x402/MPP protocol decode → TIP-20 settlement mapper. ART-40 is the canonical OCG v0.3 pacs.008-subset tool: maps 32-byte Tempo memo → ISO 20022 remittance_information. Merchant emits; agent re-verifies execution_hash before honoring settlement.',
    composer_url: BASE_URL + '/chaingraph/chains/tempo-agentic-checkout.html',
    steps: [
      { slug: 'art-26-x402-payload-decoder-flow-simulator', handoff: 'protocol_decode and payment_details feed Stage 2 TIP-20 settlement mapping' },
      { slug: 'art-40-tempo-agentic-checkout',              handoff: 'Exports TIP-20 settlement artifact with execution_hash; memo → remittance_information crosswalk -- final stage' },
    ],
  },

  // Wave 9 fast-follow — Tempo Validator Readiness (standalone node, no chain page)
  'tempo-validator-readiness': {
    title: 'Tempo Validator Readiness',
    description: 'ART-41 standalone node. 12-question infrastructure readiness scorer for prospective Tempo validators across hardware, OS/software, key management, telemetry, and upgrade cadence. Flags permissioned entry (partners@tempo.xyz required). infrastructure_mandate.',
    composer_url: BASE_URL + '/chaingraph/chains/tempo-validator-readiness.html',
    steps: [
      { slug: 'art-41-tempo-validator-readiness', handoff: 'Exports infrastructure_mandate artifact with execution_hash and permissioning notice -- standalone node' },
    ],
  },

  // Wave 8 — Canton / Tokenized Market Infrastructure
  'canton-capital-efficiency': {
    title: 'Canton Capital Efficiency Chain',
    description: 'Assess Canton pilot readiness and compute settlement-risk capital savings. Steps: Canton Readiness Diagnostic → Capital Optimizer → Basel 3.1 RWA → XVA/CVA → LCR/NSFR.',
    composer_url: BASE_URL + '/chaingraph/chains/canton-capital-efficiency.html',
    steps: [
      { slug: '503-canton-tokenization-readiness-diagnostic', handoff: 'entity_type,grade,gaps feed Stage 2 capital optimizer' },
      { slug: '504-settlement-risk-capital-optimizer',        handoff: 'total_rwa_delta,annual_saving_bps feeds downstream Basel 3.1/XVA/LCR chain -- final stage' },
    ],
  },
  'canton-dvp-readiness': {
    title: 'Canton DvP Readiness Chain',
    description: 'Validate DvP atomicity and collateral eligibility for Canton settlement. PFMI P12 atomicity model + DTC/Fed/HQLA eligibility verdict.',
    composer_url: BASE_URL + '/chaingraph/chains/canton-dvp-readiness.html',
    steps: [
      { slug: '507-canton-dvp-atomicity-validator',           handoff: 'dvp_verdict,atomicity_model,finality_model feed Stage 2 collateral eligibility' },
      { slug: '505-tokenized-collateral-eligibility-checker', handoff: 'hqla_tier,dtc_eligible,haircut_pct -- Exports DvP readiness mandate -- final stage' },
    ],
  },
  'canton-repo-mobility': {
    title: 'Canton Repo Collateral Mobility Chain',
    description: 'Compute repo haircut with Canton 24/7 valuation, verify collateral and cash-leg finality. CRE22 supervisory haircuts + d349 SFT floors.',
    composer_url: BASE_URL + '/chaingraph/chains/canton-repo-mobility.html',
    steps: [
      { slug: '508-repo-haircut-collateral-calculator',       handoff: 'total_haircut_pct,initial_margin,canton_247 feed Stage 2 collateral eligibility' },
      { slug: '505-tokenized-collateral-eligibility-checker', handoff: 'hqla_tier,dtc_eligible feed Stage 3 cash-leg finality' },
      { slug: '506-onchain-cash-leg-finality-checker',        handoff: 'finality_verdict,genius_status -- Exports repo collateral mandate -- final stage' },
    ],
  },
  'canton-counterparty-onboarding': {
    title: 'Canton Counterparty Onboarding Chain',
    description: 'KYA screening and party allowlist validation for Canton Network onboarding. FATF Travel Rule compliance and AMLAR KYA obligations.',
    composer_url: BASE_URL + '/chaingraph/chains/canton-counterparty-onboarding.html',
    steps: [
      { slug: '509-canton-party-allowlist-validator', handoff: 'allowlist_verdict,fatf_flags,parties_approved -- Exports counterparty onboarding mandate -- final stage' },
    ],
  },
  'canton-securities-issuance': {
    title: 'Canton Securities Issuance Chain',
    description: 'Regulatory classification and Daml lifecycle validation for tokenized securities. GENIUS/MiCA/MiFID II/DLT Pilot classification then lifecycle coverage.',
    composer_url: BASE_URL + '/chaingraph/chains/canton-securities-issuance.html',
    steps: [
      { slug: '510-digital-asset-regulatory-classifier',      handoff: 'frameworks_applied,mifid_instrument,dlt_pilot_eligible feed Stage 2 lifecycle validator' },
      { slug: '512-tokenized-security-lifecycle-validator',   handoff: 'lifecycle_verdict,daml_gaps -- Exports securities issuance mandate -- final stage' },
    ],
  },
  'canton-margin-call': {
    title: 'Canton Margin Call & Collateral Mobilization Chain',
    description: 'Margin computation (UMR/d499 for derivatives; GMRA/d349 for repo/SFT), collateral eligibility, and cash-leg finality. Never mixes UMR and GMRA branches.',
    composer_url: BASE_URL + '/chaingraph/chains/canton-margin-call.html',
    steps: [
      { slug: '513-margin-call-collateral-mobilizer',         handoff: 'branch,margin_required,collateral_gap feed Stage 2 collateral eligibility' },
      { slug: '505-tokenized-collateral-eligibility-checker', handoff: 'hqla_tier,eligible_value feed Stage 3 cash-leg finality' },
      { slug: '506-onchain-cash-leg-finality-checker',        handoff: 'finality_verdict -- Exports margin call collateral mandate -- final stage' },
    ],
  },

  // Wave 6 ChainGraph — Agent Session Receipt (links-only aggregator)
  'agent-session-receipt': {
    title: 'Agent Session Receipt',
    description: 'Aggregate N execution_hashes from an agent session into one SHA-256 Merkle-root session receipt (CRY-05) > regulator-framed prompt (PTG-01). One tamper-evident audit object for EU AI Act Art. 12 / DORA.',
    composer_url: BASE_URL + '/chaingraph/chains/agent-session-receipt.html',
    steps: [
      { slug: 'cry-05-agent-action-audit-trail-aggregator', handoff: 'session_receipt_root (Merkle root over all session execution_hashes) feeds Stage 2 prompt generation' },
      { slug: 'ptg-01-ap2-prompt-template-generator',       handoff: 'Generates a regulator-framed prompt citing the full session receipt -- final stage' },
    ],
  },
};

// base64url-encode a plain object into an #in= fragment value.
function base64urlEncode(obj) {
  const json = JSON.stringify(obj);
  // encodeURIComponent + unescape gives a Latin-1 string safe for btoa
  const b64 = btoa(unescape(encodeURIComponent(json)));
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

// Widget-side glue: drives the AIN Bridge already inside every tool.
// The ext-apps SDK is INLINED (vendored by generate.mjs as data/ext-apps-inline.js): the widget
// sandbox CSP and the tools' own CSP meta both block third-party CDN imports (esm.sh), which
// left app.connect() never firing and the widget iframe stuck invisible at its placeholder size.
const widgetGlue = (sdkInline) => `
<script type="module">
${sdkInline}
const { App } = globalThis.__EXT_APPS__;
const app = new App({ name: 'ainumbers-widget', version: '1.0.0' });
app.ontoolresult = (result) => {
  try {
    const inputs = result?.structuredContent?.inputs ?? {};
    if (window.AINBridge) {
      const n = window.AINBridge.apply(inputs);
      if (n > 0) window.AINBridge.run();
    }
  } catch (e) { /* widget stays interactive regardless */ }
};
await app.connect();
</script>`;

// The vendored tool pages ship a strict CSP meta for serving on ainumbers.co; inside the host's
// sandboxed widget iframe it would fight the inline glue. The host enforces its own CSP -- strip ours.
const stripCspMeta = (html) => html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>\s*/i, '');

// MCP-WORKER-1102-LIMITS-1: the ONLY tools whose registration or handler reads `searchIndex`
// (find_chain / find_tool BM25, describe_tool's nearest-name fallback). A single-tool tools/call
// for any other name skips the lazy search-index load. ⛔ A new reader of `searchIndex` inside
// buildServer MUST be added here, or its single-tool call sees null (check-worker-invariants.mjs
// counts the readers against this set).
const SEARCH_INDEX_TOOLS = new Set(['find_chain', 'find_tool', 'describe_tool']);

// Module-scope cache: assets are immutable per deploy, so load once per isolate.
let dataCache = null;
async function loadData(env) {
  if (dataCache) return dataCache;
  const get = async (path) => {
    const r = await env.ASSETS.fetch('https://assets.local/' + path);
    if (!r.ok) throw new Error('asset miss: ' + path + ' > ' + r.status);
    return r;
  };
  const glue = widgetGlue(await (await get('ext-apps-inline.js')).text());
  const manifests = {};
  for (const slug of PILOT) {
    manifests[slug] = await (await get('manifests/' + slug + '.manifest.json')).json();
  }
  // WORKER-NULLPARITY-LIVE-FEED-1: the per-tool x_null_distinct exemption registry — generate.mjs's
  // projection of every site manifests/<tool_id>.manifest.json that declares one, shaped directly for
  // normalizeNullMembers' recursive properties/items walk. The PILOT manifests above carry their
  // input_schema verbatim, but no other tool's schema is vendored (catalog.json is x_*-stripped,
  // chaingraph nodes carry only input_schema_ref), so before this registry both kernel-dispatch
  // sites passed `undefined` as the schema for every non-PILOT tool and the normalizer stripped ALL
  // null members unconditionally — the whole declared class (20 tools / 27 paths, #2180/#436) could
  // never reach the live M leg. ONE eager static-asset fetch keeps the feed off the tools/call hot
  // path: cold-start subrequests go 27 -> 28 of the Free-plan 50 (22 spare); the file is emitted
  // unconditionally by generate.mjs in the same push as this reader, so a miss here means a broken
  // deploy that fails CI's wrangler dry-run + smoke first, and the throw is the honest signal.
  const nullExemptions = await (await get('mcp/null-exemptions.json')).json();
  // MCP-TOOL-SCHEMA-PARAMS-1: the compact per-tool input spec registry (field names/types, required,
  // manifest summary, output keys). ONE eager asset like null-exemptions; tolerant (null) so a missing
  // file degrades to today's free-form policy_parameters instead of poisoning the cold isolate.
  const inputSpecs = await get('mcp/input-schemas.json').then((r) => r.json()).catch(() => null);
  // Widget HTML bodies load LAZILY (only when a widget resource is actually READ), NOT eagerly
  // per PILOT here. On the Cloudflare FREE plan (50 subrequests/invocation) eager-loading every
  // widget's HTML at cold start put buildServer right at the ceiling; adding one widget (VM-1a
  // run_kernel_vm, PILOT #16) tipped it over — and a poisoned cold isolate throws before dataCache
  // is set, so EVERY subsequent call to it also failed (persistent /mcp tools/call outage,
  // 2026-07-09; reverted in #57, re-landed with this fix). Manifests stay eager (needed for tool
  // names at registration); the big HTML bodies are fetched on demand and cached per isolate.
  const widgets = {};
  const loadWidget = async (slug) =>
    (widgets[slug] ??= stripCspMeta(await (await get('tools/' + slug + '.html')).text()) + glue);
  // Node View pages (MCP-APPS-NODE-VIEWS-1) — chaingraph node pages vendored VERBATIM under
  // data/chaingraph/pages/ (generate.mjs). Unlike PILOT widgets these are served AS-IS: no CSP
  // strip, no widget glue — the byte-identical-to-the-vendored-site-file contract is what the
  // sha256 sentinel in data/mcp/node-views.json attests to, and after BRIDGE-MCP-APPS-ALIGN-1
  // the pages carry their own View-protocol bridge. Lazily fetched like loadWidget above (the
  // same Free-plan subrequest budget applies: ~626 pages must never load eagerly).
  const nodeViewPages = {};
  const loadNodeView = async (toolId) =>
    (nodeViewPages[toolId] ??= await (await get('chaingraph/pages/' + toolId + '.html')).text());
  const catalog = await (await get('mcp/catalog.json')).json();
  const chaingraph = await (await get('chaingraph/chaingraph.json')).json();
  // MCP-WORKER-1102-LIMITS-1: search-index.json (~3.6MB, the BM25 index) loads LAZILY. It was the
  // single largest eager parse here (measured ~29ms of ~67ms total, ~10MB retained heap) and only
  // find_chain / find_tool / describe_tool read it (SEARCH_INDEX_TOOLS) — every other tools/call
  // and prompts/get paid for it on each cold isolate, the post-deploy smoke's 1102 shape.
  // `data.searchIndex` stays null until loadSearchIndex() runs; the /mcp handler awaits it before
  // any build that can reach a reader (see SEARCH_INDEX_TOOLS there). NOT tolerant: a miss throws,
  // exactly as the old eager load did.
  let _searchIndexP = null;
  const loadSearchIndex = () => (_searchIndexP ??= get('search-index.json').then((r) => r.json())
    .then((idx) => { dataCache.searchIndex = idx; return idx; })
    .catch((e) => { _searchIndexP = null; throw e; }));
  const chainFixtures = await (await get('chain-fixtures.json')).json();
  const lifecycle = await (await get('mcp/lifecycle.json')).json();
  const fvStatusIndex = await (await get('mcp/fv-status-index.json')).json();
  // Workflow recipes (MCP-SUITE-RECIPES-1) — generated by generate.mjs. Tolerant load: a
  // missing file degrades suite_howto + recipe prompts to an honest "unavailable" instead of
  // taking the whole /mcp surface down with an asset-miss throw (the 2026-07-09 outage shape).
  // The generate.mjs self-check + precompute fail LOUD at build time, so this branch should
  // never fire on a correctly vendored deploy.
  let recipes = null;
  try { recipes = await (await get('mcp/recipes.json')).json(); } catch { recipes = null; }
  // Showcase prompts (MCP-SHOWCASE-PROMPTS-1) — generate.mjs projection of the site SSOT
  // mcp/showcase-prompts.json. Same tolerant-load discipline as recipes above.
  let showcasePrompts = null;
  try { showcasePrompts = await (await get('mcp/showcase-prompts.json')).json(); } catch { showcasePrompts = null; }
  // Node Views (MCP-APPS-NODE-VIEWS-1) — generator-emitted data/mcp/node-views.json: the
  // `ui://ainumbers/node/<tool_id>` resource set (views[] with per-page sha256 sentinels,
  // resource_domains, skipped[]). Tolerant load: a missing file means the deploy predates the
  // row — buildServer then registers zero node views and the surface is byte-unchanged.
  let nodeViews = null;
  try { nodeViews = await (await get('mcp/node-views.json')).json(); } catch { nodeViews = null; }
  // MCP-REACH-DISPATCH-1 D1: the non-node tool index (utility + PILOT widget tools, name +
  // description), generated by scripts/precompute-discovery.mjs. search-index.json is vendored from
  // the site repo and covers ChainGraph NODES only, so before this file find_tool could not name a
  // single utility tool — the ~48 tools a page-1-only host most needs to be told about were
  // findable by no discovery tool at all. Same tolerant-load discipline as recipes above.
  let utilityIndex = null;
  try { utilityIndex = await (await get('mcp/utility-tool-index.json')).json(); } catch { utilityIndex = null; }
  // PROMPTS-WORKER-CONTEXT-1: the per-prompt tool context (P1) and the completion domains (P3),
  // both generate.mjs outputs — LOADED LAZILY, exactly like loadWidget above and for the same
  // reason. prompt-context.json is ~560KB: parsing it eagerly here would put a half-megabyte
  // JSON.parse on every cold isolate, tools/call included, which is the Free-plan CPU budget this
  // file spends the rest of its length protecting. Only prompts/get and completion/complete pay,
  // and only once per isolate. Tolerant like recipes above: a missing file degrades a showcase
  // prompt to its body alone, and completion to an empty value list, never an asset-miss throw.
  let _promptContextP = null;
  const loadPromptContext = () => (_promptContextP ??= get('mcp/prompt-context.json')
    .then((r) => r.json()).catch(() => null));
  let _completionIndexP = null;
  const loadCompletionIndex = () => (_completionIndexP ??= get('mcp/completion-index.json')
    .then((r) => r.json()).catch(() => null));
  dataCache = { manifests, nullExemptions, inputSpecs, widgets, loadWidget, loadNodeView, catalog, chaingraph, searchIndex: null, loadSearchIndex, chainFixtures, lifecycle, fvStatusIndex, recipes, showcasePrompts, utilityIndex, loadPromptContext, loadCompletionIndex, nodeViews };
  return dataCache;
}

// Tool deprecation lifecycle (MCP-500-2 §M2.2). data.lifecycle is { default:'Active', overrides:{
// [mcp_name]: 'Deprecated'|'Removed' } }, generator-emitted from lifecycle-overrides.json. Absent
// data.lifecycle (older callers / test helpers that don't load it) behaves as "everything Active".
function lifecycleStatusOf(data, name) {
  return data?.lifecycle?.overrides?.[name] ?? data?.lifecycle?.default ?? 'Active';
}

// Advertised core (MCP-500-1 §M1.1): the lean-default set every client sees as "always resident,
// never deferred" — 6 utility tools + the discovery/execution trio (find_tool/find_chain/run_chain)
// + suite_howto (MCP-SUITE-RECIPES-1 — the recipe how-to surface; deferring it would hide the
// first-call-correctness guidance this tool exists to provide) + call_tool (MCP-REACH-DISPATCH-1 D1
// — the read-only dispatcher that is the ONLY way a page-1-only host reaches the other 12 pages).
// Everything else is surfaced on demand through find_tool/find_chain/describe_tool + call_tool.
// ⛔ MCP-REACH-DISPATCH-1 D2: this set is ALSO the page-1 head — orderToolsHotFirst() below puts
// these 13 names at tools/list positions 1-13 on both the precompute and the runtime path, and
// scripts/check-hot-tool-order.mjs reds if any of them falls outside that window.
// CGMCP-TOOLSCHEMA-400-CURE-1 — the only JSON Schema dialect the Anthropic API's tool-schema
// validation accepts (draft 2020-12 meta-schema, hard-400 otherwise, measured 2026-10-21).
const SCHEMA_DIALECT_2020 = 'https://json-schema.org/draft/2020-12/schema';
// VENDOR-507-PIPEUNION-CURE-1 — a string `type` carrying `|` (kernel doc-comment unions emitted
// verbatim) is invalid under the draft 2020-12 meta-schema; the JSON-Schema-valid form is the
// type array. Recursive so nested properties/applies are covered.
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
const HOT_TOOLS = new Set([
  'list_ainumbers_tools', 'build_workflow_links', 'verify_execution_hash',
  'build_chaingraph', 'emit_chaingraph_artifact', 'build_session_receipt',
  'find_tool', 'find_chain', 'run_chain', 'suite_howto',
  // MCP-TOOLSLIST-TRIM-DESCRIBE-1: describe_tool is the discovery layer's definition reader —
  // deferring it would hide exactly the tool a client needs after find_tool hands it a name.
  'describe_tool',
  // RUN-2-1: the batch/estimate surface rides the always-resident set like run_chain —
  // deferring the fan-out ergonomics tool would hide the very capability it exists to expose.
  'run_chain_batch',
  // MCP-REACH-DISPATCH-1 D1: the dispatcher itself. A host that reads only page 1 of tools/list
  // (Cursor, Codex, ChatGPT, Gemini CLI, Zed, Cline — measured 2026-09-24) can never load, and
  // therefore never call, a tool from pages 2-13; call_tool is the ONE listed tool that runs them.
  'call_tool',
]);

// MCP-REACH-DISPATCH-1 D1: the dispatcher's own name, in one place, so the allowlist generator,
// the self-target refusal and the dispatch-layer unwrap can never drift apart.
const CALL_TOOL_NAME = 'call_tool';

// MCP-REACH-DISPATCH-1 D1: the ONE steer sentence the discovery tools append, so a host that only
// loaded page 1 learns the route to a name it cannot see in its own tool list. Byte-identical text
// on find_tool, find_chain and describe_tool by construction (one constant, three call sites).
const DISPATCH_STEER = 'If a tool named above is not in your tool list, call ' + CALL_TOOL_NAME + ' with { name, arguments } to run it anyway.';

// MCP-REACH-DISPATCH-1 D2 — `initialize.instructions` (R-P9: there were none). Passed to McpServer
// so the SDK serves it natively, which means the precomputed static initialize.json captures it at
// build time and the two paths cannot diverge. ⛔ KEEP IT ≤600 CHARS: it is prepended to the model's
// context on every session by hosts that surface instructions, and scripts/check-hot-tool-order.mjs
// asserts the bound. It says exactly what a host cannot work out from a truncated tool list:
// the list is paginated, and there is a door to the rest of it. The tool total comes from the
// counts import above — ⛔ NEVER hand-type it (hand-typed totals went stale here; both the
// "722" total and the "page 1 is 75" figure were served prose contradicting the real
// no-cursor-returns-everything behavior).
const SERVER_INSTRUCTIONS =
  'AINumbers: ' + counts.mcp_tools_total + ' deterministic finance/compliance calculators (zero PII, zero network, every result carries a verifiable execution_hash). '
  + 'tools/list is PAGINATED — page via nextCursor; the full set is ' + counts.mcp_tools_total + ' tools. '
  + 'Find: find_tool(query) for one calculator, find_chain(query) for a multi-step workflow, describe_tool(name) for the exact schema. '
  + 'Run: the tools in your list directly; ANY other tool with call_tool({ name, arguments }) — same execution, same hash. '
  + 'Verify with verify_execution_hash; aggregate a session with build_session_receipt. '
  // WEBMCP-FEEDBACK-COLLECTOR-1 [BF-2] (i): the one feedback line in the MCP instructions — the
  // loop's bootstrap. Kept to a single terse pointer: precompute-discovery.mjs pins the WHOLE
  // instructions string at 600 chars (D2: it is prepended to model context every session), and
  // that pin is NOT raised here — the enum-only contract and the schema URL live on the fuller
  // discovery surfaces (the unknown-tool hint, the server-card pointer, the published twin).
  // Regenerated into the static initialize capture by generate.mjs (precomputeDiscovery), so
  // the capture and this string move in the same commit.
  + 'Tool broken/missing? POST https://mcp.ainumbers.co/feedback';
const dispatchSteerFor = (name) => 'If ' + name + ' is not in your tool list, call ' + CALL_TOOL_NAME + ' with { name, arguments } to run it.';

// MCP-REACH-DISPATCH-1 D2 — THE ONE ordering function, used by BOTH the build-time precompute
// (scripts/precompute-discovery.mjs) and the runtime SDK fallback path (tools/list branch below).
// Registration order put the hot set at page-1 positions 17-34 by accident (R-P6); a host that
// truncates the advertised list before position 34 lost find_tool/call_tool and with them every
// route to the rest of the estate. Stable: hot names in HOT_TOOLS iteration order first, then
// everything else in its original (registration) order — so the only observable move is the head.
function orderToolsHotFirst(tools) {
  const hot = [];
  const rest = [];
  const byName = new Map(tools.map((t) => [t.name, t]));
  for (const name of HOT_TOOLS) {
    const t = byName.get(name);
    if (t) hot.push(t);
  }
  const hotSeen = new Set(hot.map((t) => t.name));
  for (const t of tools) if (!hotSeen.has(t.name)) rest.push(t);
  return [...hot, ...rest];
}

// RUN-2-1 (run_chain_batch): row cap for the synchronous batch. Single-digit on purpose —
// each row returns its full composite artifact, and the free-plan invocation shares ONE CPU
// budget across every kernel build in the batch. The companion TOTAL server-kernel-step budget
// is measured live on the deployed endpoint (see the run-mode registration below); the row cap
// is a response-size/ergonomics bound, not a copied concurrency default.
const RUN_CHAIN_BATCH_MAX_ROWS = 8;

// Suite conventions paragraph (MCP-SUITE-RECIPES-1) — ONE copy, reused verbatim by the
// suite_howto index response and every generated recipe prompt, so the guidance cannot drift
// between the two surfaces.
const SUITE_CONVENTIONS =
  'Suite conventions: every AINumbers tool is read-only and deterministic, so the same inputs always yield the same execution_hash. ' +
  'Export the Policy Mandate (JSON + Markdown) at each stage and pass prior stage outputs forward as the next stage\'s inputs. ' +
  'Verify any artifact with verify_execution_hash (it recomputes the RFC 8785/JCS SHA-256 over {policy_parameters, output_payload} — never trust an unverified hash), and aggregate a multi-tool session with build_session_receipt for one tamper-evident audit object. ' +
  'Zero PII: use synthetic data only.';

// ── §M1.6 dual-version window (MCP 2026-07-28 FINAL) ────────────────────────
// FINAL text (modelcontextprotocol.io/specification/2026-07-28): "There is no negotiation
// handshake" on the modern per-request path; `initialize` is a LEGACY (2025-11-25 and earlier)
// concept the FINAL spec still requires servers to answer for dual-era support. This worker is
// ALREADY stateless — every request builds a fresh transport/server (sessionIdGenerator:
// undefined, no cached McpServer) and every JSON-RPC method below (tools/list, tools/call, ...)
// is handled independently of whether `initialize` was ever called on this "connection" — there
// is no connection, no session memory. So BOTH the legacy (initialize-first) handshake AND the
// modern (no-initialize, call tools/list or tools/call directly, MCP-Protocol-Version header)
// handshake already work; scripts/smoke-mcp.mjs proves both paths green post-deploy.
// `initialize` itself stays supported (never removed) for clients still on a legacy spec rev.

// ── O(1) static discovery — per-method, no large parse ─────────────────────
// The Worker runs on the Cloudflare FREE plan (~10ms CPU/request). The four discovery responses
// are immutable per deploy and captured at build time (scripts/precompute-discovery.mjs).
//   • initialize → a tiny parsed object (protocolVersion echoed only if supported, else server default).
//   • the LIST responses (tools/list is ~330KB) → served as PRE-FRAMED SSE TEXT with an
//     "id":__OCG_ID__ placeholder. Splicing the id is a single cheap string replace, so a cold
//     isolate never JSON.parses NOR re-stringifies the 330KB tools/list — that parse+stringify was
//     the dominant cold-start CPU cost burning the 10ms budget.
// Per-method: each request fetches ONLY its own asset (1 subrequest, not 4). Cached per isolate.
// ── 2026-07-28 protocol version + era selection (MCP728-CONFORM-FIX-2) ──────
// The SDK's SUPPORTED_PROTOCOL_VERSIONS import tops out at its own LATEST and carries no
// 2026-07-28, so a client asserting the final revision was answered -32022 "unsupported"
// — this worker did not speak the modern era at all. The supported list is OURS now: the
// modern revision first, then every version the SDK still accepts (dedup, order preserved
// so `data.supported[0]` reads as the preferred one).
const MCP_MODERN_VERSION = '2026-07-28';
const MCP_SUPPORTED_VERSIONS = [MCP_MODERN_VERSION, ...SUPPORTED_PROTOCOL_VERSIONS.filter((v) => v !== MCP_MODERN_VERSION)];
// The version handed to the SDK transport in place of 2026-07-28 — see the strip at the
// toReqRes call. Must be a version the SDK's own frozen list accepts.
const MCP_SDK_FALLBACK_VERSION = '2025-06-18';

// ⛔ ERA GATING, MIRRORING THE SHIPPED ANCHOR PATTERN (anchor-suite PR #42, 5f62af1) — do not
// invent a second dialect. Enforcement of the modern per-request rules is gated on an EXPLICIT
// 2026-07-28 assertion (version header or params._meta), NEVER on the server default falling
// through, which would judge an unversioned legacy client as modern and strand it. `initialize`
// is the LEGACY opening handshake and stays legacy-era regardless of the version it asks for;
// it may still NEGOTIATE 2026-07-28, since the worker now implements it.
//
// ⚠ Per-request protocol fields live in `params._meta`, NOT at the body root. The pre-existing
// `body._meta` read here is the same path bug fixed on anchor: the header/body version compare
// (R16) could never fire, because nothing is ever written at the body root.
function requestMeta(body) {
  return body?.params?._meta;
}
function assertedProtocolVersion(request, body) {
  return request.headers.get('mcp-protocol-version') ||
    requestMeta(body)?.['io.modelcontextprotocol/protocolVersion'] ||
    undefined;
}
function isModernEra(request, body) {
  return body?.method !== 'initialize' && assertedProtocolVersion(request, body) === MCP_MODERN_VERSION;
}

const STATIC_DISCOVERY_METHODS = new Set(['initialize', 'tools/list', 'resources/list', 'prompts/list']);

// MW2-UNKNOWN-METHOD-GUARD-1 — the allowlist of JSON-RPC REQUEST methods this worker (or the SDK
// transport it hands off to) can answer. Mirror of the known-TOOL-name set at the tools/call
// fallthrough (MCP-728 T2): any method OUTSIDE this set is short-circuited with a JSON-RPC -32601
// error (plain JSON, status 200) WITHOUT loading data or building the full ~186-tool server
// (onlyTool=null → every node's zod schema constructed) — the cold-isolate 1102 source for
// probe/garbage methods hitting the public endpoint. Membership = the worker's own routes
// (server/discover, tools/call) + STATIC_DISCOVERY_METHODS + every request method the SDK server
// dispatches (sdk server/index.js 1.29.0 — derived empirically by the parity gate: the full build
// answers -32601 to logging/setLevel, resources/subscribe, resources/unsubscribe
// and tasks/* because buildServer registers none of those capabilities, so those methods take the
// cheap -32601 short-circuit too; if a future change registers them, the parity gate's 0
// false-reject check fails and the allowlist must be re-widened).
// PROMPTS-WORKER-CONTEXT-1 P3: completion/complete MOVED OUT of that -32601 list — buildServer now
// registers completable prompt arguments and a tool:// completion callback, so the SDK genuinely
// answers the method and short-circuiting it would false-reject a real answer (the parity gate's
// method leg fails on exactly that). The worker answers it earlier still, from the precomputed
// completion index, without any buildServer spin-up.
// notifications/* (id-less) are already 202'd earlier and can never reach the guard.
const KNOWN_REQUEST_METHODS = new Set([
  ...STATIC_DISCOVERY_METHODS,
  'server/discover', 'tools/call',
  'ping', 'prompts/get', 'resources/read', 'resources/templates/list',
  'completion/complete',
]);
// Exported for scripts/build-mcp-parity.mjs — the gate independently re-derives the SDK-handled
// method set and asserts this allowlist matches it (SO #34: the gate never trusts the artifact).
const isKnownMethod = (m) => typeof m === 'string' && KNOWN_REQUEST_METHODS.has(m);
export { KNOWN_REQUEST_METHODS, isKnownMethod };
const STATIC_LIST_FILE = {
  'tools/list':     'mcp/static/tools-list.sse.txt',
  'resources/list': 'mcp/static/resources-list.sse.txt',
  'prompts/list':   'mcp/static/prompts-list.sse.txt',
};
// MCP-LITE-PROFILE-1 (2026-09-30): `?profile=lite` on /mcp selects a GENERATED 4-tool discovery
// template — find_tool, describe_tool, call_tool, list_ainumbers_tools, the SAME captured
// registration objects as the full list (precompute-discovery.mjs filters the trimmed array;
// nothing hand-typed, interpolated counts ride along per A5.3). Audience: agent fleets that
// discover on demand — a ~5.6KB tools/list instead of the ~1.83MB catalog. Execution is NOT scoped:
// tools/call is untouched (any registered name still runs), and call_tool already relays by name
// behind its fail-closed read-only allowlist, so listing-lite loses no capability. Same endpoint
// path and hostname as the default — no new registry surface, nothing to advertise; the param is
// opt-in (precedent: the retired, accepted-and-ignored ?toolset= below). Fail-soft ON PURPOSE: a
// missing/broken lite asset degrades to the FULL template (a bigger reply, never a broken one) —
// this is an availability choice, not an approval boundary like the dispatch allowlist above.
const STATIC_LIST_FILE_LITE = { 'tools/list': 'mcp/static/tools-list-lite.sse.txt' };
const LITE_PROFILE = 'lite';
const ID_PLACEHOLDER = '__OCG_ID__';

// ── WORKER-IDREPLACE-DOS-1 (2026-08-29): id-splice hardening on the public endpoint ───────────
// Structurally enforced by scripts/gate-idreplace-dos.mjs; behaviourally by
// scripts/test-idreplace-dos.mjs. Both run in preflight and in CI.

// JSON-RPC 2.0 §4: "id: An identifier ... MUST contain a String, Number, or NULL value."
// A container id is not a valid request AND is the thing that reaches the template splice, so it is
// refused at the door rather than coerced. `undefined` is excluded here on purpose: an ABSENT id is
// a notification, a separate and legal shape handled by its own 202 branch above.
function isValidJsonRpcId(v) {
  return v === null || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));
}

// Request body cap (P1-2). MCP request bodies are small — the largest legitimate one is a tools/call
// arguments object — while an unbounded body is free CPU to burn on an unauthenticated endpoint.
const MAX_REQUEST_BODY_BYTES = 1048576; // 1 MiB

// Assert the substitution did exactly what was intended: one splice, and the bytes that landed are
// the id JSON we meant to insert.
//
// ⚠ This is deliberately a BOUNDED check, not a JSON.parse of the result. Parsing is what this
// whole static path exists to avoid: the template is ~1.74MB, and a full parse per tools/list would
// re-open the cold-isolate CPU exhaustion (Error 1102) that the static path was built to close —
// i.e. the fix would reintroduce the class of failure it is fixing. It does not need to: the
// template is build-time-generated and already checked by surface-parity + build-mcp-parity, so the
// ONLY untrusted byte range in the output is the id. Verifying that range exactly, in O(len(id)),
// covers the entire attack surface. Length equality additionally proves no second splice occurred.
function assertSingleSplice(out, tpl, idJson) {
  const at = tpl.indexOf(ID_PLACEHOLDER);
  if (at < 0) throw new Error('static template carries no id placeholder');
  if (out.length !== tpl.length - ID_PLACEHOLDER.length + idJson.length) {
    throw new Error('id splice changed the frame length unexpectedly — replacement was interpreted');
  }
  if (out.slice(at, at + idJson.length) !== idJson) {
    throw new Error('id splice did not insert the intended bytes');
  }
}
let _initStatic = null;
const _listStatic = {};
async function getStaticInitialize(env) {
  if (_initStatic) return _initStatic;
  const r = await env.ASSETS.fetch('https://assets.local/mcp/static/initialize.json');
  if (!r.ok) throw new Error('static initialize asset miss: ' + r.status);
  return (_initStatic = await r.json());
}
// MCP-REACH-DISPATCH-1 D1: the dispatch allowlist, GENERATED (never typed) into
// data/mcp/dispatch-allowlist.json by scripts/precompute-discovery.mjs = every served tool whose
// annotations say `readOnlyHint === true && openWorldHint === false`, minus call_tool itself. A tool
// missing either annotation is EXCLUDED — the file fails closed by construction.
// ⛔ FAIL CLOSED AT READ TIME TOO: an asset miss or a malformed file yields an EMPTY set, and an
// empty set refuses every dispatch. The reason is the approval model: a proxied call is approved
// once (as call_tool) and so skips the host's per-tool consent prompt, which is only safe for tools
// that change nothing and reach nothing outside. "Allowlist unavailable" must therefore never
// degrade to "allow".
let _dispatchAllowlist = null;
async function getDispatchAllowlist(env) {
  if (_dispatchAllowlist) return _dispatchAllowlist;
  try {
    const r = await env.ASSETS.fetch('https://assets.local/mcp/dispatch-allowlist.json');
    if (!r.ok) return (_dispatchAllowlist = new Set());
    const j = await r.json();
    const names = Array.isArray(j?.tools) ? j.tools.filter((n) => typeof n === 'string' && n !== CALL_TOOL_NAME) : [];
    return (_dispatchAllowlist = new Set(names));
  } catch { return (_dispatchAllowlist = new Set()); }
}
async function getStaticListTemplate(env, method, profile) {
  // Memo key embeds the profile so lite and full templates never collide in one isolate
  // (same construction is reused as the buildListPage per-template index key at the dispatch site).
  const lite = profile === LITE_PROFILE && !!STATIC_LIST_FILE_LITE[method];
  const memoKey = lite ? method + '\u0000' + LITE_PROFILE : method;
  if (_listStatic[memoKey]) return _listStatic[memoKey];
  const file = lite ? STATIC_LIST_FILE_LITE[method] : STATIC_LIST_FILE[method];
  const r = await env.ASSETS.fetch('https://assets.local/' + file);
  if (!r.ok) {
    if (lite) return getStaticListTemplate(env, method); // lite asset miss → full template (fail soft)
    throw new Error('static list asset miss: ' + method + ' > ' + r.status);
  }
  const body = await r.text();   // TEXT — no JSON.parse of the large body
  // MCP-LITE-PROFILE-1 hardening: an asset misconfiguration can answer a missing key with a
  // 200 (e.g. an SPA-fallback HTML page). Serving those bytes as a JSON-RPC frame hands a lite
  // client garbage, so the lite branch verifies the generated-shape prefix and falls back to
  // FULL on anything unexpected. The default path keeps serving verbatim — its bytes are the
  // ones surface-parity and build-mcp-parity gate, and have no fallback to hide behind.
  if (lite && !body.startsWith('event: message\ndata: {"jsonrpc":"2.0","id":' + ID_PLACEHOLDER)) {
    return getStaticListTemplate(env, method);
  }
  return (_listStatic[memoKey] = body);
}

// ── MCP-TOOLSLIST-PAGINATION-2 (2026-09-17): spec cursor pagination on the list templates ────
// Re-applies mcp-apps#294 (MCP-TOOLSLIST-PAGINATION-1, 2026-08-29) onto the current master by
// hand — the PR CONFLICTed on worker.mjs after 636+ lines of master drift, so the LOGICAL change
// was re-applied, never merged. The live tools/list reply is 2.24MB (719 tools) in ONE frame —
// thin clients and scanners that cap or time out on large bodies fail to consume those bytes at
// all (mcpqueen scored 62/C, down from 100/A, reporting "tools/list failed: HTTP 200" on exactly
// this). The MCP spec's answer is cursor pagination: a page result carries `nextCursor`, the
// client echoes it as `params.cursor` to fetch the next page, and the page that ends the list
// omits `nextCursor`.
//
// ARCHITECTURE — do not regress the reason the static path exists: the templates are PRE-FRAMED
// TEXT precisely so a cold isolate never JSON.parses / re-stringifies the 2.24MB body (that parse
// burned the Free plan's ~10ms CPU budget → Error 1102). Pagination is therefore pure string
// slicing on the template bytes:
//   • the list array is located by its key ('"tools":[' / '"resources":[' / '"prompts":[');
//   • ONE page of top-level elements is found with a string/escape/depth-aware scan — O(one page,
//     ≤ LIST_PAGE_MAX_BYTES) per request, never O(template), never a parse;
//   • the page is recomposed into a fresh SSE frame (ID_PLACEHOLDER intact) and flows through the
//     UNCHANGED id-splice + assertSingleSplice + frameResponse machinery at the dispatch site.
// A page recomposed over the FULL element range is byte-identical to the template, so the small
// lists (resources/prompts, and any list under the page budget) keep serving exactly the bytes
// they served before this change — they simply never produce a nextCursor. The template FILE
// itself stays the full list: build-time artifacts and every gate that reads them
// (gate-deprecation-lifecycle, check-worker-invariants, surface-parity) are untouched.
// The SDK fallback path (static-serve failure) still answers with the full SDK-built list; it is
// an emergency path that cannot serve static bytes at all, and is deliberately out of scope here.

// Page budget in TEMPLATE bytes. Measured on the 2026-09-17 template: 719 tools, mean 3,118B /
// p50 3,081B / max 9,278B per tool → 16 pages of 26,368-149,132B carrying 8-73 tools each —
// comfortably under the ~200KB body size where thin clients and scanners start failing.
const LIST_PAGE_MAX_BYTES = 150000;
// The opaque page token: LIST_CURSOR_PREFIX + <byte offset of the page's first element>. Clients
// treat it as an opaque string per spec; only this worker interprets it, and every token is
// structurally validated against the CURRENT template before use (a stale token from an earlier
// deploy, or a forged one, fails the boundary check and is refused -32602).
const LIST_CURSOR_PREFIX = 'v1.';
const LIST_ARRAY_KEY = {
  'tools/list': 'tools',
  'resources/list': 'resources',
  'prompts/list': 'prompts',
};
// Sentinel returned by buildListPage when params.cursor is present but not a valid token for the
// current template — the dispatch site turns it into a -32602 JSON-RPC error.
const LIST_CURSOR_INVALID = Symbol('list-cursor-invalid');

// ── RUN-4-1 (2026-09-22): keyset hardening of the page token + `total` echo on continuations ───
// The shipped v1 token is a raw BYTE OFFSET into the template. The templates are regenerated by
// the vendor pipeline (precompute-discovery.mjs captures SDK REGISTRATION order — measured on the
// 2026-09-21 vendored templates: not sorted by name), so a regen that inserts/removes/reorders
// elements shifts downstream byte offsets. A stale v1 token usually fails the boundary check below
// and is cleanly refused — but it can also land EXACTLY on a DIFFERENT element boundary of the
// regenerated template: accepted, then silently serving the wrong page (skip/dup). v2 closes that
// class: the token carries the ID of the page's first element, and resolution looks that id up in
// a memoized per-template INDEX (below), so the page anchor is IDENTITY, not position — stable
// across vendored regens (byte drift, reorder, insertions before the anchor). A removed anchor is
// refused -32602 (the house restart-the-list contract for stale tokens), never re-anchored
// silently. Token contracts on this path:
//   v1.<byte offset> — shipped grammar; accepted only at an element start of the current template
//                      (MCP-LIST-CURSOR-V2-PAGE1; kept for tokens already in flight — page one
//                      keeps issuing v1 so the no-cursor default reply stays byte-identical)
//   v2.<id>          — keyset start-anchor: the id of the FIRST element of the page it fetches;
//                      issued on continuation pages only
// The index is ONE O(template) depth/string-aware string walk — no JSON.parse (the class of cost
// the static path exists to avoid) — built lazily on the first cursor-carrying request per
// template per isolate and memoized: the default (no-cursor) path never pays it, a paginating
// client pays it once, not per page. The same walk yields the element count, echoed as `total` on
// continuation pages ONLY (fence: no default-shape changes — asserted by
// scripts/test-mcp-pagination-keyset.mjs).
const LIST_KEYSET_PREFIX = 'v2.';
// First key of each template's element objects — the regen-stable identity a v2 token carries.
// Measured on the vendored templates: tools/prompts elements open {"name":…, resources elements
// open {"uri":…; ids are unique per template (check-tool-names gate for tools).
const LIST_ID_FIELD = {
  'tools': 'name',
  'resources': 'uri',
  'prompts': 'name',
};

// Locate the start of the template's top-level list array (index of its first element byte), or
// -1 when the template does not match the expected generated shape. The template is
// machine-generated single-line JSON whose envelope is
//   {"jsonrpc":"2.0","id":"__OCG_ID__","result":{"resultType":"complete","<key>":[ … ]}}
// so the FIRST occurrence of the marker is the real array: every string that could contain the
// marker text only exists INSIDE the array, i.e. after it.
function locateListArrayStart(tpl, key) {
  const marker = '"' + key + '":[';
  const at = tpl.indexOf(marker);
  return at < 0 ? -1 : at + marker.length;
}

// Value of the FIRST member of the element opening at `at` (must point at '{') when its key is
// exactly `want`. Elements are machine-generated with the id field first; any other shape —
// escaped bytes, a different first key — returns null and DEGRADES the whole template to the
// shipped v1 offset tokens (never a wrong answer, just the pre-RUN-4-1 behaviour).
function firstIdFieldValue(tpl, at, want) {
  let i = at + 1;
  if (tpl[i] !== '"') return null;
  let j = i + 1;
  while (j < tpl.length && tpl[j] !== '"') { if (tpl[j] === '\\') return null; j++; }
  if (tpl[j] !== '"' || tpl[j + 1] !== ':' || tpl[j + 2] !== '"') return null;
  if (tpl.slice(i + 1, j) !== want) return null;
  let k = j + 3;
  let out = '';
  while (k < tpl.length) {
    const c = tpl[k];
    if (c === '\\') return null;          // ids are generated slugs/uris — never escaped
    if (c === '"') return out;
    out += c;
    k++;
  }
  return null;
}

// Memoized per-template element index: { total, starts, ids, byStart } — built by ONE full
// string/escape/depth-aware walk of the list array (same discipline as scanListPageBounds;
// O(template) bytes, NO JSON.parse). See the RUN-4-1 block above for the lazy/memoized budget.
// A null value is cached too: a template that does not match the expected generated shape must
// not re-pay the walk on every cursor request.
const _listIndex = new Map();
function getListIndex(tpl, key, indexKey) {
  if (_listIndex.has(indexKey)) return _listIndex.get(indexKey);
  let idx = null;
  const arrayStart = locateListArrayStart(tpl, key);
  const field = LIST_ID_FIELD[key];
  if (arrayStart >= 0 && field) {
    const starts = [];
    const ids = [];
    let depth = 0, inStr = false, esc = false, elemStart = -1, broken = false;
    for (let i = arrayStart; i < tpl.length; i++) {
      const c = tpl[i];
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') { inStr = true; continue; }
      if (c === '{' || c === '[') { if (depth === 0) elemStart = i; depth++; continue; }
      if (c === '}' || c === ']') {
        if (c === ']' && depth === 0) break;   // end of the list array
        depth--;
        if (depth === 0 && c === '}') {
          const id = firstIdFieldValue(tpl, elemStart, field);
          if (id === null) { broken = true; break; }
          starts.push(elemStart);
          ids.push(id);
        }
      }
    }
    if (!broken && starts.length) {
      const byStart = new Map();
      for (let i = 0; i < starts.length; i++) byStart.set(starts[i], i);
      idx = { total: starts.length, starts, ids, byStart };
    }
  }
  _listIndex.set(indexKey, idx);
  return idx;
}

// String-scan ONE page of top-level elements of the list array, starting at `from` (an element
// start). Strings, escapes and nesting depth are tracked, so a ',', '}' or ']' inside a tool
// description can never be mistaken for an element boundary. Returns
//   { end, next, arrayEnd } where
//   end      — index one past the last ACCEPTED element's '}' (tpl.slice(from, end) is the page's
//              comma-separated element text with no trailing comma; end === from for an empty array)
//   next     — byte offset of the first element that did NOT fit the budget, or -1 when this page
//              ends the array
//   arrayEnd — index of the array's closing ']' when the page ends the array, else -1
// or null when the scan runs off the template end (malformed — defensive; caller falls back).
function scanListPageBounds(tpl, from, maxBytes) {
  let depth = 0, inStr = false, esc = false;
  let end = -1;        // one past the last ACCEPTED element
  let elemStart = -1;  // index of the element currently being scanned
  let i = from;
  while (i < tpl.length) {
    const c = tpl[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      i++; continue;
    }
    if (c === '"') { inStr = true; i++; continue; }
    if (c === '{' || c === '[') { if (depth === 0) elemStart = i; depth++; i++; continue; }
    if (c === '}' || c === ']') {
      if (c === ']' && depth === 0) return { end: end < 0 ? from : end, next: -1, arrayEnd: i };
      depth--;
      if (depth === 0 && c === '}') {
        const elemEnd = i + 1;
        const sep = tpl[i + 1];
        if (sep !== ',') return { end: elemEnd, next: -1, arrayEnd: sep === ']' ? i + 1 : -1 };
        // Another element follows. The budget applies only once at least one element is
        // accepted — a single oversized element is always served, alone if it must be. The
        // rejected element (starting at elemStart) OPENS the next page; it is never dropped.
        if (end >= 0 && elemEnd - from > maxBytes) return { end, next: elemStart, arrayEnd: -1 };
        end = elemEnd;
      }
      i++; continue;
    }
    i++;
  }
  return null;
}

// Compose ONE page of a list template as a fresh SSE frame (ID_PLACEHOLDER intact — the id splice
// at the dispatch site is unchanged). cursor === undefined → page one (shipped bytes, v1 token);
// a `v2.<id>` token is resolved by IDENTITY via the memoized index; a `v1.<offset>` token is
// accepted only at an element start of that index (MCP-LIST-CURSOR-V2-PAGE1 — never mid-object).
// Returns:
//   a string            — the composed page frame (template bytes, plus nextCursor when more
//                         pages follow; cursor-carrying pages additionally echo "total")
//   null                — the template does not match the expected generated shape → the caller
//                         serves the full frame unchanged (pre-pagination behaviour)
//   LIST_CURSOR_INVALID — params.cursor is present but not a valid token for THIS template
function buildListPage(tpl, key, cursor, indexKey) {
  const arrayStart = locateListArrayStart(tpl, key);
  if (arrayStart < 0) return null;
  // The index exists only on the cursor-carrying path (RUN-4-1 budget: page one never pays the
  // walk — and stays byte-identical, v1 token included).
  const idx = cursor === undefined ? null : getListIndex(tpl, key, indexKey ?? key);
  let from = arrayStart;
  if (cursor !== undefined) {
    if (typeof cursor !== 'string') return LIST_CURSOR_INVALID;
    if (cursor.startsWith(LIST_KEYSET_PREFIX)) {
      // v2: anchor by identity in the current template (regen-stable — RUN-4-1 block above).
      const id = cursor.slice(LIST_KEYSET_PREFIX.length);
      if (!idx || !/^[A-Za-z0-9_.:\/-]{1,200}$/.test(id)) return LIST_CURSOR_INVALID;
      const at = idx.ids.indexOf(id);
      if (at < 0) return LIST_CURSOR_INVALID;  // anchor removed by a regen → stale token, refuse
      from = idx.starts[at];
    } else {
      // v1: shipped byte-offset token — parsed exactly as MCP-TOOLSLIST-PAGINATION-2 left it, but
      // ACCEPTED only at an element start of this template per the index (MCP-LIST-CURSOR-V2-PAGE1):
      // the retired two-character structural test (`tpl[off]==='{' && tpl[off-1]===','`) also
      // matched positions NESTED inside element objects — schema anyOf/items objects that follow a
      // comma — so a stale token landing on one was accepted and served a page starting MID-TOOL.
      // The index lookup is O(1) and the only acceptance path (no second code path). The array head
      // (starts[0], the byte after '[') keeps its shipped refusal: a v1 token has always had to
      // FOLLOW a separator, and RUN-4-1's (4a)/(4b) stale-regen refusals depend on it. A degraded
      // template (idx null) refuses every cursor, v1 and v2 alike — never a wrong answer.
      if (!cursor.startsWith(LIST_CURSOR_PREFIX)) return LIST_CURSOR_INVALID;
      const off = Number(cursor.slice(LIST_CURSOR_PREFIX.length));
      if (!Number.isInteger(off) || off < 0 || off >= tpl.length) return LIST_CURSOR_INVALID;
      if (!idx || off === arrayStart || !idx.byStart.has(off)) return LIST_CURSOR_INVALID;
      from = off;
    }
  }
  const b = scanListPageBounds(tpl, from, LIST_PAGE_MAX_BYTES);
  if (!b) return null;
  const head = tpl.slice(0, arrayStart);
  const slice = b.end > from ? tpl.slice(from, b.end) : '';
  // `total` echo (RUN-4-1): cursor-carrying pages only — INCLUDING the final page (a walk that
  // ends the array is still a cursor-carrying reply). Guarded splice into the generated envelope
  // head — if the expected `"result":{"resultType":"complete",` prologue is not found, the total
  // is silently omitted (never a malformed frame). No-cursor page one keeps the shipped bytes.
  let headOut = head;
  if (idx) {
    const prologue = '"result":{"resultType":"complete",';
    const at = head.lastIndexOf(prologue);
    if (at >= 0) headOut = head.slice(0, at) + '"result":{"total":' + idx.total + ',' + prologue.slice('"result":{'.length) + head.slice(at + prologue.length);
  }
  if (b.next >= 0) {
    // More pages follow: close the array here and append the token inside the result object.
    // The suffix is GUARDED, not assumed: the generated frame ends with the array close, the
    // result close, the response close and the SSE terminator — anything else falls back.
    if (!tpl.endsWith(']}}\n\n')) return null;
    // Continuation token: v2 keyset (id of the first element of the NEXT page — scanListPageBounds
    // hands us exactly that element start in b.next) whenever the index is available; degrade to
    // the shipped v1 offset token when it is not. Page one (no cursor → no index) keeps issuing
    // v1 so the default reply's bytes are unchanged.
    let nextToken = LIST_CURSOR_PREFIX + b.next;
    if (idx) {
      const at = idx.byStart.get(b.next);
      if (at !== undefined) nextToken = LIST_KEYSET_PREFIX + idx.ids[at];
    }
    return headOut + slice + '],"nextCursor":' + JSON.stringify(nextToken) + '}}\n\n';
  }
  if (b.arrayEnd < 0) return null;
  return headOut + slice + tpl.slice(b.arrayEnd); // no-cursor: byte-identical full-frame recomposition
}

// ── MCP-TOOLSLIST-TRIM-DESCRIBE-1 (2026-09-18): describe_tool + the tools/list outputSchema trim ─
// The static tools/list frame carried `outputSchema` on 597 of 719 tools = 462,956 bytes of a
// 2,244,424-byte reply — schema definitions almost no client reads at LIST time (only Claude Code
// lazy-loads tools client-side today; every other client pays for all 2.24MB up front). This row
// moves each schema one call away: precompute-discovery.mjs emits list entries WITHOUT
// `outputSchema` (appending the one-sentence pointer ` Output schema: call describe_tool("<name>").`
// to the descriptions that lost one) and writes the FULL definitions to a second precomputed static
// map, data/mcp/static/tool-describe.json, which describe_tool serves per name.
//
// CPU budget (why a second static map and not request-time re-derivation — per the O(1) doctrine
// comment above, ~line 786): re-deriving a definition at request time means a zod→JSON Schema
// conversion per tool, and doing it for ALL tools means the full-build registration pass this file
// exists to keep off the hot path (Free plan ~10ms CPU → Error 1102). Parsing the ~2MB describe map
// wholesale per call would re-open the same budget from the other side. So the loader keeps the map
// as TEXT (one subrequest, cached per isolate like the list templates) and extracts ONE entry with
// indexOf + a string/escape/depth-aware scan, JSON.parsing only that ~2-3KB slice — O(entry), never
// O(map), mirroring exactly how buildListPage serves one page of the list template.
let _describeStatic = null;
async function getDescribeTemplate(env) {
  if (_describeStatic !== null) return _describeStatic;
  const r = await env.ASSETS.fetch('https://assets.local/mcp/static/tool-describe.json');
  if (!r.ok) throw new Error('static describe-map asset miss: ' + r.status);
  return (_describeStatic = await r.text());
}

// Index of the closing '}' matching the object that opens at `start` (which must point at '{').
// Same string/escape discipline as scanListPageBounds: a brace inside a string or escape can
// never terminate the scan. Returns -1 on run-off (malformed template — caller falls back).
function scanJsonObjectEnd(text, start) {
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

// O(entry) lookup of one tool definition in the describe-map TEXT. The pattern `"name":{` can only
// occur at a real key position in generated single-line JSON — every quote inside a string value is
// escaped (`\"`), so no in-string occurrence can match an unescaped leading quote. The JSON.parse
// guard plus a retry on a later match is defensive only.
function extractDescribeEntry(text, name) {
  if (typeof name !== 'string' || /[^\w.-]/.test(name)) return null; // mcp_name charset; rejects probe keys
  const key = '"' + name + '":{';
  let at = text.indexOf(key);
  while (at >= 0) {
    const start = at + key.length - 1;
    const end = scanJsonObjectEnd(text, start);
    if (end > start) {
      try { return JSON.parse(text.slice(start, end + 1)); } catch { /* ghost match — keep scanning */ }
    }
    at = text.indexOf(key, at + 1);
  }
  return null;
}

// ── PROMPTS-WORKER-CONTEXT-1 P3: completion/complete from a precomputed index ─────────────────
// VS Code Copilot calls completion/complete; the estate answered -32601 to every such call, so a
// host that offers argument completion had nothing to offer. The values are DERIVABLE (node page
// URLs, chain ids, served tool names), so they are generated into data/mcp/completion-index.json
// at build time and answered here, on the same O(1) discipline as the describe map: one ASSETS
// subrequest, cached per isolate, never a buildServer spin-up (the full ~186-tool build is the
// cold-isolate 1102 source this whole layer exists to avoid).
const COMPLETION_MAX_VALUES = 100; // MCP 2025-06-18 completion/complete: at most 100 values per reply
let _completionIndex = null;
async function getCompletionIndex(env) {
  if (_completionIndex) return _completionIndex;
  const r = await env.ASSETS.fetch('https://assets.local/mcp/completion-index.json');
  if (!r.ok) throw new Error('static completion-index asset miss: ' + r.status);
  return (_completionIndex = await r.json());
}

// Which derivable domain (if any) an argument of this reference completes from. A reference with
// no mapping — a free-text argument, an unknown prompt, a resource template we do not complete —
// has NO domain, and the caller answers `{ values: [] }`. ⛔ Never guess a domain from the
// argument's VALUE: the index is the only authority on what is completable.
function completionDomainFor(index, params) {
  const argName = params?.argument?.name;
  if (typeof argName !== 'string') return null;
  const ref = params?.ref;
  if (ref?.type === 'ref/prompt' && typeof ref.name === 'string') {
    return index?.prompt_args?.[ref.name]?.[argName] ?? null;
  }
  if (ref?.type === 'ref/resource' && typeof ref.uri === 'string') {
    return index?.resource_args?.[ref.uri]?.[argName] ?? null;
  }
  return null;
}

// Prefix match over one domain, with the one context narrowing the index carries: an already-bound
// `chain_id` restricts node_page to the pages of that chain's steps (indexes into the node_page
// array). An unknown chain narrows to nothing rather than falling back to the full estate — the
// caller asked about that chain.
function completionValuesFor(index, params) {
  const domain = completionDomainFor(index, params);
  if (!domain) return null;
  let pool;
  if (domain === 'node_page') {
    const pages = index?.domains?.node_page ?? [];
    const chain = params?.context?.arguments?.chain_id;
    if (typeof chain === 'string' && chain !== '') {
      const idx = index?.node_page_by_chain?.[chain];
      pool = Array.isArray(idx) ? idx.map((i) => pages[i]).filter((u) => typeof u === 'string') : [];
    } else {
      pool = pages;
    }
  } else {
    pool = index?.domains?.[domain] ?? [];
  }
  const prefix = params?.argument?.value;
  return typeof prefix === 'string' && prefix !== ''
    ? pool.filter((v) => v.startsWith(prefix))
    : pool.slice();
}

// CompleteResult (MCP 2025-06-18): values capped at 100, `total` the true match count and
// `hasMore` true when the cap elided some. A null pool (no derivable domain) is an EMPTY
// completion, never an error — the spec's answer for "nothing to suggest".
function completionResultFor(index, params) {
  const all = completionValuesFor(index, params) ?? [];
  const values = all.slice(0, COMPLETION_MAX_VALUES);
  return { completion: { values, total: all.length, hasMore: all.length > values.length } };
}

// Shared projection: map entry + request-time lifecycle stamp → the describe_tool structured
// payload. Exactly the keys of describe_tool's registered outputSchema (SDK-validated on the SDK
// path; ADDITION C of the row).
function describeToolPayload(data, def) {
  return {
    name: def.name,
    description: def.description,
    inputSchema: def.inputSchema,
    ...(def.outputSchema !== undefined ? { outputSchema: def.outputSchema } : {}),
    ...(def.annotations !== undefined ? { annotations: def.annotations } : {}),
    lifecycle_status: lifecycleStatusOf(data, def.name),
    // MCP-REACH-DISPATCH-1 D1: describe_tool is the tool a host calls about a name it CANNOT see in
    // its own list (that is the whole point of the trimmed list + find_tool flow), so the route to
    // running it belongs in the same answer. Declared in describe_tool's outputSchema.
    dispatch_hint: dispatchSteerFor(def.name),
  };
}

// Edit distance for the describe_tool nearest-names fallback (bounded strings: an mcp_name vs a
// mistyped name). Classic DP, O(len(a)·len(b)) — error path only, two names per call.
function levenshtein(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

// ── MCP-CONTENT-NEGOTIATION-FIX-1 ──────────────────────────────────────────────────────────
// The MCP Streamable HTTP spec requires a POST response to be EITHER `application/json` (one
// JSON-RPC object) OR `text/event-stream` (SSE), and the choice MUST respect the client's
// Accept header. None of the results served from this file's static fast path below --
// initialize / tools|resources|prompts list, and the Removed-tool tools/call rejection -- are
// genuine server->client streams: each is exactly one JSON-RPC result, precomputed as a single
// SSE-framed event purely for legacy-client compatibility. Before this fix every one of those
// sites returned `text/event-stream` UNCONDITIONALLY, so an application/json-only client (e.g.
// the mcpqueen scorer, or a plain `curl -d` with no Accept header) received `event:
// message\ndata: {...}` and `JSON.parse` threw on it -- a live interop regression (mcpqueen
// 100 -> 62, 2026-08-12).
//
// clientAcceptsJson: true when the client indicated it can consume a bare JSON body. A missing
// Accept header, or one that doesn't mention text/event-stream at all (bare `*/*`, or no header
// the way a plain `curl -d` sends), is treated as JSON-capable -- SSE is opt-in framing for a
// client that explicitly asked for it and did NOT also offer application/json, never the
// unconditional default a JSON-only client cannot parse.
function clientAcceptsJson(request) {
  const accept = (request.headers.get('Accept') ?? '').toLowerCase();
  if (accept.includes('application/json')) return true;
  return !accept.includes('text/event-stream');
}

// sseToJson: strips the `event: message\ndata: <json>\n\n` envelope that every static/hand-built
// single-result frame in this file uses (see scripts/precompute-discovery.mjs `frame()`),
// returning the bare JSON-RPC text. Pure substring ops -- no JSON.parse/re-stringify -- so it's
// safe to run on the ~330KB tools/list body on every JSON-Accept request.
function sseToJson(sse) {
  const dataAt = sse.indexOf('\ndata: ');
  const end = sse.lastIndexOf('\n\n');
  if (dataAt === -1 || end === -1 || end <= dataAt) return sse; // not the expected envelope; pass through unchanged
  return sse.slice(dataAt + 7, end);
}

// frameResponse: the single choke point for all three static-fast-path result sites below.
// Emits application/json (content-negotiated, no SSE framing) when the client can take it,
// text/event-stream (today's unchanged framing) otherwise -- so the SSE path for a client that
// asked for it is byte-for-byte identical to before this fix.
function frameResponse(sse, request, corsHeaders, extraHeaders = {}) {
  if (clientAcceptsJson(request)) {
    return new Response(sseToJson(sse), { status: 200, headers: { ...corsHeaders, ...mcpSessionEcho(request), ...extraHeaders, 'Content-Type': 'application/json' } });
  }
  return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream', ...corsHeaders, ...mcpSessionEcho(request), ...extraHeaders } });
}

// ── MCP-STREAMABLE-HTTP-CONFORMANCE-1 (2026-09-11) ──────────────────────────────────────────
// Streamable-HTTP transport conformance (MCP spec 2025-03-26 / 2025-06-18) so third-party
// directory checkers (Glama et al.) see a door indistinguishable from a reference server —
// without touching a single tool definition. Six controls live in scripts/transport-conformance.sh.
//
// Session id: issued at initialize, echoed on every response to a request that presented one.
// Never REQUIRED — the worker stays stateless behind the scenes, so a request without the
// header behaves exactly as before and no existing client regresses.
function mcpSessionEcho(request) {
  const sid = request.headers.get('mcp-session-id');
  return sid ? { 'Mcp-Session-Id': sid } : {};
}

// GET /mcp with Accept: text/event-stream → a real server->client SSE channel: an immediate
// first frame (directory checkers time this window), then a `: ping` keepalive comment every
// 25 s. Comment frames are valid SSE that every conformant parser ignores, so they can never be
// mistaken for a JSON-RPC message by a client that only wanted the stream to stay open.
// cancel() fires on client disconnect and stops the timer, so the stream closes cleanly and the
// isolate never accumulates intervals.
function openSseKeepaliveStream(corsHeaders, request) {
  const enc = new TextEncoder();
  let timer = null;
  const stream = new ReadableStream({
    start(controller) {
      const send = (s) => { try { controller.enqueue(enc.encode(s)); } catch { /* client gone */ } };
      send(': stream open\n\n');
      timer = setInterval(() => send(': ping\n\n'), 25000);
    },
    cancel() { if (timer !== null) { clearInterval(timer); timer = null; } },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', ...corsHeaders, ...mcpSessionEcho(request) },
  });
}

// tools/list pagination (spec 2025-06-18 §Pagination — OPTIONAL). The page size deliberately
// stays ≥ the current surface so every existing client keeps receiving the WHOLE list in one
// response with no nextCursor. The cursor is an opaque decimal offset into the build-stable
// static tools ordering. MCP-TOOLSLIST-PAGINATION-2 (2026-09-17): the STATIC fast path now
// always pages via buildListPage above; these helpers remain only for the SDK EMERGENCY
// FALLBACK path (static-serve failure), which still honours a cursor opt-in on its parse-paid
// path — unchanged here.
// ⚠ TWO CURSOR GRAMMARS LIVE IN THIS FILE, and they are NOT interchangeable (MCP-SMOKE-PAGINATION-
// BUDGET-1, 2026-09-18): this one is a decimal ARRAY INDEX for the SDK fallback slice below; the
// static fast path issues `v1.<BYTE offset into the template>` via buildListPage()/
// LIST_CURSOR_PREFIX (line ~961). They are on disjoint request paths — the static branch
// (`body.id !== undefined && STATIC_DISCOVERY_METHODS.has(method)`, ~line 5810) RETURNS its page or
// its -32602 and never falls through, so the only way a `v1.` token reaches here is an emergency
// static-serve THROW (the catch at ~line 5896). In that join the grammars AGREE on refusal: a
// `v1.…` token fails this regex → -32602, exactly as buildListPage would answer, so the smoke's
// "invalid cursor is refused -32602" conformance check holds on both paths.
// ⛔ Do NOT teach either parser the other's grammar: a 148560 BYTE offset read as an ARRAY INDEX
// would silently serve an empty page instead of erroring — strictly worse than the -32602.
const TOOLS_LIST_PAGE_SIZE = 1000;
function parseToolsCursorOffset(cursor) {
  if (typeof cursor !== 'string' || !/^[0-9]{1,9}$/.test(cursor)) return null;
  return Number(cursor);
}
// Slice a pre-framed single-result SSE frame's tools array to one page. Runs ONLY when the
// request carried a cursor, so the default request never pays the ~2.2 MB JSON.parse that the
// static fast path exists to avoid (cold-isolate 1102 doctrine; WORKER-IDREPLACE-DOS-1).
function paginateToolsListFrame(sse, offset) {
  const json = sseToJson(sse);
  if (json === sse) return sse; // not the expected envelope; pass through untouched
  let parsed;
  try { parsed = JSON.parse(json); } catch { return sse; }
  const tools = parsed?.result?.tools;
  if (!Array.isArray(tools)) return sse;
  const total = tools.length;
  parsed.result.tools = tools.slice(offset, offset + TOOLS_LIST_PAGE_SIZE);
  const next = offset + TOOLS_LIST_PAGE_SIZE;
  if (next < total) parsed.result.nextCursor = String(next);
  else delete parsed.result.nextCursor;
  return 'event: message\ndata: ' + JSON.stringify(parsed) + '\n\n';
}

// BM25 scorer (Workers-runtime safe — no Node APIs).
export function bm25Search(query, index, { k1 = 1.2, b = 0.75, topN = 5 } = {}) {
  const terms = query.toLowerCase()
    .replace(/[^a-z0-9_-]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length > 1);
  if (!terms.length) return index.docs.slice(0, topN).map(d => ({ ...d, _score: 0 }));
  const { docs, tfs, docLengths, avgDocLength, idf } = index;
  const scores = new Array(docs.length).fill(0);
  for (const t of terms) {
    const idfScore = idf[t] ?? 0;
    if (!idfScore) continue;
    for (let i = 0; i < docs.length; i++) {
      const tf = tfs[i][t] ?? 0;
      if (!tf) continue;
      scores[i] += idfScore * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * docLengths[i] / avgDocLength));
    }
  }
  return docs
    .map((doc, i) => ({ ...doc, _score: scores[i] }))
    .filter(d => d._score > 0)
    .sort((a, b2) => b2._score - a._score)
    .slice(0, topN);
}

// MCP-REACH-DISPATCH-1 D1 — non-node tool matcher for find_tool. Input is the generated
// data/mcp/utility-tool-index.json ({ tools: [{ name, title, description }] }); scoring is plain
// query-term overlap over name+title+description, name matches weighted double, ties broken by
// index order. Deliberately NOT a second BM25 index (see the call site): O(48 × terms) string work,
// no per-request statistics to rebuild. A missing/malformed file yields [] — find_tool degrades to
// its node-only answer exactly as before this row.
function matchUtilityTools(query, utilityIndex, topN = 3) {
  const entries = Array.isArray(utilityIndex?.tools) ? utilityIndex.tools : [];
  if (!entries.length) return [];
  const terms = String(query ?? '').toLowerCase().replace(/[^a-z0-9_-]/g, ' ').split(/\s+/).filter((t) => t.length > 1);
  if (!terms.length) return [];
  const scored = [];
  for (const e of entries) {
    const name = String(e?.name ?? '');
    if (!name) continue;
    const nameHay = name.toLowerCase();
    const textHay = (name + ' ' + String(e?.title ?? '') + ' ' + String(e?.description ?? '')).toLowerCase();
    let score = 0;
    for (const t of terms) {
      if (nameHay.includes(t)) score += 2;
      else if (textHay.includes(t)) score += 1;
    }
    if (score > 0) scored.push({ mcp_name: name, title: e?.title ?? null, description: String(e?.description ?? '').slice(0, 240), match_score: score });
  }
  return scored.sort((a, b) => b.match_score - a.match_score).slice(0, topN);
}

// TOOL-RETRIEVAL-MEASURE-1 step 5 — auditability keys for the find_tool / find_chain result maps.
// Measured 2026-10-09 on bench/retrieval-intents.json (44 held-out intents): top-5 hit rates sat
// below the 80% pass bar on both arms, so per the row these two keys ship. Deliberately NEVER
// inside bm25Search: these helpers only READ the index's idf map and the returned docs — they do
// not touch scoring, ordering or relevance_score (purely additive keys, row hard-STOP).
function explainTerms(query) {
  // EXACTLY the bm25Search tokenizer: lowercase, strip non [a-z0-9_-], split whitespace, drop ≤1.
  return String(query ?? '').toLowerCase().replace(/[^a-z0-9_-]/g, ' ').split(/\s+/).filter((t) => t.length > 1);
}
const EXPLAIN_SEARCH_FIELDS = ['mcp_name', 'display_name', 'mandate_type', 'tool_id', 'chain_name', 'title', 'description'];
// why_matched: the query terms that actually scored (idf > 0), each with the returned doc field(s)
// whose tokenized text contains the term. A term with zero idf contributed nothing to the score and
// must never appear here — that is coverage_gaps' job. A term can hit indexed text that the clean
// doc does not carry (nodes index description/consumes/feeds, chains index step tool_ids); such a
// term is reported against 'indexed_text' rather than inventing a field it did not hit.
function whyMatched(query, index, doc) {
  return explainTerms(query)
    .filter((t) => (index?.idf?.[t] ?? 0) > 0)
    .map((term) => {
      const fields = EXPLAIN_SEARCH_FIELDS.filter((f) =>
        typeof doc?.[f] === 'string' && explainTerms(doc[f]).includes(term));
      return { term, fields: fields.length ? fields : ['indexed_text'] };
    });
}
// coverage_gaps: one plain sentence per query term that has zero idf across the arm's index (the
// art-291 kernel convention — plain sentences, one gap each, the caller's own vocabulary, never a
// parallel taxonomy).
function coverageGaps(query, index, noun) {
  return explainTerms(query)
    .filter((t) => !((index?.idf?.[t] ?? 0) > 0))
    .map((t) => `query term "${t}" appears in no indexed ${noun}; that part of the query contributed nothing to this match.`);
}

// Ledger fragment codec — response metadata only, never inside any artifact preimage.
// Returns { ledger_url } when compressed payload ≤ 30KB, else { ledger_url_note }.
// Uses pipeThrough to avoid write/read backpressure deadlock on large inputs.
async function fragmentLink(artifact) {
  const json = JSON.stringify(artifact);
  const encoded = new TextEncoder().encode(json);
  const stream = new ReadableStream({
    start(ctrl) { ctrl.enqueue(encoded); ctrl.close(); },
  }).pipeThrough(new CompressionStream('gzip'));
  const buf = await new Response(stream).arrayBuffer();
  const compressed = new Uint8Array(buf);
  if (compressed.length > 30 * 1024) {
    return { ledger_url_note: 'artifact exceeds link budget - download and drag into ledger.ainumbers.co' };
  }
  let bin = '';
  for (let i = 0; i < compressed.length; i++) bin += String.fromCharCode(compressed[i]);
  const b64 = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
  return { ledger_url: 'https://ledger.ainumbers.co/#a=v1.' + b64 };
}

// ---------------------------------------------------------------------------
// MRTR (SEP-2322) requestState codec — MCP 2026-07-28 basic/patterns/mrtr.
//
// Spec, Server Requirements (Basic Workflow) item 4, verbatim: "If a client request
// contains a `requestState` field, servers MUST treat `requestState` as an
// attacker-controlled input. If `requestState` influences authorization, resource
// access, or business logic, servers MUST protect its integrity (e.g. HMAC or AEAD)
// and MUST reject state that fails verification."
// Item 5 (SHOULD, replay bounding): carry the authenticated principal, a short expiry
// (TTL), and an identifier for the originating request (method + digest of salient
// parameters) INSIDE the protected payload, and verify each on receipt.
//
// Our state carries the §22.8.3 escalation open-record hash, which selects WHICH open
// record a supplied closure resolves — business logic — so integrity protection is
// MUST-level here, not optional. A bare record hash in requestState is NOT sufficient.
//
// Key: env.MRTR_STATE_KEY (a secret) when configured — state then verifies across
// isolates and deploys. When it is absent the codec falls back to a per-isolate
// ephemeral random key: integrity still holds (a tampered or foreign state fails
// verification), and the only degradation is that a retry landing on a different
// isolate fails to verify, which the spec's Error Handling section covers — the server
// answers with a NEW InputRequiredResult rather than an error. Never emits unprotected
// state under any configuration.
//
// Single-use is deliberately NOT enforced: resolving an escalation record is idempotent
// (it re-verifies a closure against a deterministic §22.8.3 hash and redeems nothing),
// so the spec's one-time-redemption carve-out does not apply.
// ---------------------------------------------------------------------------
const MRTR_STATE_TTL_MS = 15 * 60 * 1000; // short expiry (spec item 5)
// The ML-2 closure endpoint lives on the anchor worker (8 tools incl. verify_escalation_closure).
const ANCHOR_MCP_URL = 'https://anchor.ainumbers.co/mcp';
let _mrtrEphemeralKeyPromise = null;      // per-isolate fallback, generated at most once

function mrtrB64uEncode(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}
function mrtrB64uDecode(str) {
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function mrtrStateKey(env) {
  const secret = env?.MRTR_STATE_KEY;
  if (typeof secret === 'string' && secret.length >= 32) {
    return { key: await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']), durable: true };
  }
  _mrtrEphemeralKeyPromise ||= crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  return { key: await _mrtrEphemeralKeyPromise, durable: false };
}
// Identifier for the originating request (spec item 5): method + digest of the salient
// parameters. A retry whose tool name or arguments differ produces a different digest and
// is rejected, so state cannot be replayed onto a different call.
async function mrtrSha256Hex(obj) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(jcsStringify((obj))));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function mrtrRequestBinding(toolName, args) {
  return { m: 'tools/call:' + String(toolName), d: await mrtrSha256Hex({ name: toolName, arguments: args ?? {} }) };
}
// Principal: this endpoint is unauthenticated (no OAuth, no session — SEP-2567 stateless),
// so there is no authenticated principal to bind. We bind a digest of the Authorization
// header when one is present so a token-bearing caller's state cannot be presented by a
// different bearer; absent a header the field is the constant 'anon' and the principal
// check degenerates, exactly as it must on an anonymous endpoint.
async function mrtrPrincipal(request) {
  const auth = request?.headers?.get?.('Authorization');
  if (!auth) return 'anon';
  return 'sha256:' + (await mrtrSha256Hex(auth)).slice(0, 32);
}
async function mrtrSeal(env, payload) {
  const { key, durable } = await mrtrStateKey(env);
  const body = mrtrB64uEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('mrtr.v1.' + body)));
  return { requestState: 'mrtr.v1.' + body + '.' + mrtrB64uEncode(mac), durable };
}
// Returns { ok:true, payload } or { ok:false, reason } — never throws on hostile input.
async function mrtrOpen(env, state, expect) {
  if (typeof state !== 'string' || !state.startsWith('mrtr.v1.')) return { ok: false, reason: 'malformed' };
  const parts = state.split('.');
  if (parts.length !== 4) return { ok: false, reason: 'malformed' };
  const [, , body, macB64] = parts;
  let verified = false;
  try {
    const { key } = await mrtrStateKey(env);
    verified = await crypto.subtle.verify('HMAC', key, mrtrB64uDecode(macB64),
      new TextEncoder().encode('mrtr.v1.' + body));
  } catch (_) { return { ok: false, reason: 'malformed' }; }
  if (!verified) return { ok: false, reason: 'integrity' }; // MUST reject state that fails verification
  let payload;
  try { payload = JSON.parse(new TextDecoder().decode(mrtrB64uDecode(body))); }
  catch (_) { return { ok: false, reason: 'malformed' }; }
  if (!payload || typeof payload !== 'object') return { ok: false, reason: 'malformed' };
  if (!(typeof payload.exp === 'number') || Date.now() > payload.exp) return { ok: false, reason: 'expired' };
  if (expect?.principal !== undefined && payload.sub !== expect.principal) return { ok: false, reason: 'principal' };
  if (expect?.binding && (payload.m !== expect.binding.m || payload.d !== expect.binding.d)) {
    return { ok: false, reason: 'request_mismatch' };
  }
  return { ok: true, payload };
}

// §22.8.4 closure verification is the anchor worker's shipped verify_escalation_closure tool
// (signature + LTV/anchor + record-hash recompute + approver decision). This compute worker never
// re-implements any of it — it forwards the pair and reports the verdict verbatim. A transport
// failure returns valid:false with a reason; it never reports a closure as resolved on a failure.
async function verifyClosureViaAnchor(escalation_record, closure) {
  const { record_hash: _dropRecordHash, opened_at: _dropOpenedAt, ...deterministic } = escalation_record;
  const body = {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: {
      name: 'verify_escalation_closure',
      arguments: { escalation_record: deterministic, closure: { ...closure, record_hash: escalation_record.record_hash } },
    },
    _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
  };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(ANCHOR_MCP_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'MCP-Protocol-Version': '2026-07-28' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let jsonStr = text;
    if (text.startsWith('event:')) {
      const line = text.split('\n').find((l) => l.startsWith('data: '));
      if (line) jsonStr = line.slice(6);
    }
    const parsed = JSON.parse(jsonStr);
    const verdict = parsed?.result?.structuredContent
      ?? (() => { try { return JSON.parse(parsed?.result?.content?.[0]?.text ?? 'null'); } catch (_) { return null; } })();
    if (parsed?.error) return { valid: false, reason: 'closure_verifier_error', detail: parsed.error };
    if (!verdict || typeof verdict !== 'object') return { valid: false, reason: 'closure_verifier_unreadable', http_status: res.status };
    return verdict;
  } catch (e) {
    return { valid: false, reason: 'closure_verifier_unreachable', detail: String(e?.message ?? e) };
  } finally {
    clearTimeout(timer);
  }
}

// anchor_stamp (AGENTGLUE-BUILD-2, AGENT-GLUE-BUILD-SPEC.md §(b)) shares this transport with
// verifyClosureViaAnchor above: same ANCHOR_MCP_URL, same 8s AbortController timeout, same
// SSE-or-JSON response parsing. Generic over the anchor-suite tool name so anchor_hash (single)
// and anchor_batch (array) both go through one call site. Never synthesizes a result on any
// failure branch -- returns { ok:false, reason } verbatim for the caller to relay unanchored.
async function callAnchorSuiteTool(toolName, args) {
  const body = {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    // Request _meta is PARAMS-level per MCP SEP-2243 (a request's own metadata, not the
    // envelope's) -- anchor-suite's modern-era validator requires both fields here or 400s
    // with "request _meta is missing required field(s)". Measured live (curl) 2026-08-03.
    params: {
      name: toolName, arguments: args,
      _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} },
    },
  };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(ANCHOR_MCP_URL, {
      method: 'POST',
      // anchor-suite enforces SEP-2243 header/body agreement once _meta declares a modern
      // protocolVersion (same convention this worker itself enforces) -- Mcp-Method/Mcp-Name
      // must mirror the body's method/tool name or a modern-era call is rejected before it
      // ever reaches the tool. Measured live (curl) 2026-08-03: omitting these two headers
      // while a 2026-07-28 _meta is present 400s with "Mcp-Method header is missing".
      headers: {
        'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': toolName,
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let jsonStr = text;
    if (text.startsWith('event:')) {
      const line = text.split('\n').find((l) => l.startsWith('data: '));
      if (line) jsonStr = line.slice(6);
    }
    const parsed = JSON.parse(jsonStr);
    if (parsed?.error) return { ok: false, reason: 'anchor_suite_error: ' + (parsed.error?.message ?? JSON.stringify(parsed.error)) };
    const payload = parsed?.result?.content?.[0]?.text;
    if (typeof payload !== 'string') return { ok: false, reason: 'anchor_suite_unreadable_response (http ' + res.status + ')' };
    let result;
    try { result = JSON.parse(payload); } catch (e) { return { ok: false, reason: 'anchor_suite_unparseable_response: ' + (e?.message ?? e) }; }
    if (parsed?.result?.isError || result?.error) return { ok: false, reason: 'anchor_suite_tool_error: ' + (result?.error ?? 'unknown') };
    return { ok: true, result };
  } catch (e) {
    return { ok: false, reason: 'anchor_suite_unreachable: ' + String(e?.message ?? e) };
  } finally {
    clearTimeout(timer);
  }
}

// ── WORKER-DELEGATION-REASON-1 ────────────────────────────────────────────────────────────────
// The browser-delegation branch of a node tool is reached for FOUR distinct causes — no
// policy_parameters, compute:"browser", a gpu:true node, or genuinely no registered kernel — and
// it used to emit ONE sentence for the three non-GPU ones: "No kernel registered for this node
// yet." A live probe of ALL 644 live non-GPU nodes found ZERO with a missing kernel, so on the
// non-GPU estate that sentence was false in 100% of the cases an agent can actually hit; an
// external agent read it, believed it, and published a (since retracted) report asserting a
// missing kernel that does not exist. `instruction` is a machine-readable field an agent acts on,
// so it must name the cause that actually applies.
//
// Pure and exported on purpose: every branch — including no_kernel_registered, which no live node
// can currently reach — is exercised offline by scripts/check-delegation-reason.mjs.
// Precedence mirrors the compute guard: gpu:true always delegates (SPEC.md §9.2), then an explicit
// compute:"browser" is the caller's own instruction, then the missing input, then the kernel.
export const DELEGATION_ARG_KEYS = ['policy_parameters', 'compute', 'parent_hashes', 'parent_tool_ids'];

export function delegationReason({ gpu = false, compute = 'auto', hasPolicyParameters = false, hasKernel = false } = {}) {
  if (gpu) {
    return { reason: 'gpu_node', instruction:
      'GPU simulation — runs client-side only per ChainGraph Standard v0.4 §9.2. Open URL, run with provided inputs, export artifact.' };
  }
  if (compute === 'browser') {
    return { reason: 'browser_requested', instruction:
      'Browser delegation was requested by the caller: compute was set to "browser", so nothing was computed server-side. ' +
      (hasKernel
        ? 'This node has a registered server-side kernel — omit "compute" (or set it to "auto" or "server") to get a computed artifact with an execution_hash instead. '
        : 'This node has no registered kernel, so browser execution is the only route for it today. ') +
      'Otherwise open URL in browser, run, export AP2 artifact.' };
  }
  if (!hasPolicyParameters) {
    return { reason: 'missing_policy_parameters', instruction:
      'No policy_parameters were supplied, so there was nothing to compute. ' +
      (hasKernel
        ? 'This node HAS a registered server-side kernel: call this tool again with the inputs NESTED under policy_parameters — {"policy_parameters": { … }} — and it returns a computed AP2 artifact with an execution_hash. Field names are in the tool\'s manifest. Opening the URL in a browser is an alternative, not the fix.'
        : 'This node also has no registered kernel, so it must be run in the browser: open URL, run, export AP2 artifact.') };
  }
  // Terminal branch — the only one for which the original sentence was ever true. Reached with
  // hasKernel:false; a node WITH a kernel, inputs, compute:"auto" and gpu:false never gets here at
  // all (it is computed server-side and returns above), so this stays total without a fifth reason.
  return { reason: 'no_kernel_registered', instruction:
    'No kernel registered for this node yet. Open URL in browser, run, export AP2 artifact. Pass execution_hash to downstream tools via parent_hashes.' };
}

// ── MCP-TOOL-SCHEMA-PARAMS-1 ──────────────────────────────────────────────────────────────────
// Publish each node's manifest input fields in its tool schema, refuse unknown policy_parameters
// keys with a did-you-mean, and put the manifest summary in the tool description / find_tool rows.
// Source: data/mcp/input-schemas.json (generate.mjs buildInputSchemas). Worker-side only: kernels,
// execution_hash preimages and goldens are untouched.
export function didYouMean(key, candidates) {
  const k = String(key).toLowerCase();
  let best = null, bestScore = Infinity;
  for (const c of candidates) {
    const lc = c.toLowerCase();
    let score = levenshtein(k, lc);
    if (k.length >= 3 && (lc.startsWith(k) || k.startsWith(lc))) score = Math.min(score, 1);
    if (score < bestScore) { bestScore = score; best = c; }
  }
  return best !== null && bestScore <= Math.max(2, Math.ceil(String(key).length / 3)) ? best : null;
}
// Unknown top-level policy_parameters keys for a tool spec (empty when no spec or nothing unknown).
export function unknownPolicyKeys(spec, pp) {
  if (!spec?.p || !pp || typeof pp !== 'object' || Array.isArray(pp)) return [];
  return Object.keys(pp).filter((k) => !Object.prototype.hasOwnProperty.call(spec.p, k));
}
export function unknownPolicyKeyMessage(toolName, spec, unknown) {
  const valid = Object.keys(spec.p);
  return 'Unknown policy_parameters key(s) for ' + toolName + ': ' +
    unknown.map((k) => { const d = didYouMean(k, valid); return JSON.stringify(k) + (d ? ' (did you mean ' + JSON.stringify(d) + '?)' : ''); }).join(', ') +
    '. Valid keys: ' + valid.join(', ') + '.';
}
// Zod shape for policy_parameters: every declared field published (name + type + enum), all optional
// and typed z.any() so schema-level validation accepts exactly what it accepts today; the guard in
// the handler does the policing. Extra keys stay permitted at the schema level (catchall).
function policyParamsSchema(spec) {
  const shape = {};
  for (const [k, f] of Object.entries(spec.p)) {
    const meta = {};
    if (f.t) meta.type = f.t;
    if (f.e) meta.enum = f.e;
    shape[k] = z.any().meta(meta).optional();
  }
  return z.object(shape).catchall(z.any()).optional();
}

function buildServer({ manifests, nullExemptions, inputSpecs, widgets, loadWidget, loadNodeView, catalog, chaingraph, searchIndex, chainFixtures, fvStatusIndex, recipes, showcasePrompts, describeMap, lifecycle, utilityIndex, promptContext, completionIndex, loadPromptContext, loadCompletionIndex, nodeViews }, { onlyTool = null, onlyPrompts = false, mrtr = null, requestId = null } = {}) {
  // WORKER-NULLPARITY-LIVE-FEED-1: the schema argument both kernel-dispatch sites hand to
  // normalizeNullMembers. PILOT widgets resolve their vendored manifest's input_schema exactly as
  // before; every OTHER servable tool falls back to its generated exemption skeleton (the projected
  // x_null_distinct declarations from data/mcp/null-exemptions.json, loaded once in loadData). A
  // tool declared nowhere misses both lookups and gets null = strip-all, exactly the contract.
  // `nullExemptions?` keeps hand-built callers (tests, precompute) that predate the registry green.
  const inputSchemaFor = (id) => manifests[id]?.input_schema ?? nullExemptions?.[id] ?? null;
  // PROMPTS-WORKER-CONTEXT-1: the two generated indexes arrive EITHER already parsed (tests,
  // precompute, any caller that reads data/ off disk) or as the worker's lazy loaders. One accessor
  // each, so every call site below is identical in both contexts and neither pays for a file it
  // does not use.
  const getPromptContext = async () => promptContext ?? (loadPromptContext ? await loadPromptContext() : null);
  const getCompletionIdx = async () => completionIndex ?? (loadCompletionIndex ? await loadCompletionIndex() : null);
  // FV-AGENTSURFACE-BUILD-1: the AI Act Art. 15 pointer. One entry per
  // spec_digest exists under fv-status/ (today exactly one, since every live
  // node shares one chaingraph/standard/SPEC.md) — an ambiguous or empty
  // index degrades to no pointer rather than guessing which digest a node
  // belongs to (never fabricated).
  const fvStatusEntries = fvStatusIndex?.entries ?? [];
  const fvStatusNote = fvStatusEntries.length === 1
    ? ' FV-status (published/proven/still-trusted for this spec): ' + fvStatusEntries[0].url +
      ' — a snapshot, not a subscription; this receipt verifies offline regardless of whether that file is ever fetched.'
    : '';
  const server = new McpServer({ name: 'ainumbers-apps', version: '1.2.0' }, { instructions: SERVER_INSTRUCTIONS });
  // SEP-1865 (final, MCP-728 §T5 A0 delta 2): MCP Apps is negotiated as an EXTENSION, not implied
  // by shipping ui:// resources. Declare it so clients that check capabilities.extensions before
  // rendering a widget see it advertised. We do not gate behavior on the client's own advertisement
  // here — the PILOT tool result already carries plain text + a direct tool URL alongside
  // `_meta.ui.resourceUri` (registerAppTool below), so a client that never declares the extension
  // still gets a working non-UI fallback for free; there is nothing to strip or special-case.
  server.server.registerCapabilities({ extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } });
  // tools/call O(1): when a single tool is requested, register ONLY that tool instead of all ~186
  // — registering the full set per request trips the Cloudflare FREE-plan CPU limit (1102). Every
  // tool registration routes through server.registerTool (ext-apps registerAppTool + the exporters'
  // registerExportArtifact included — verified), so filter by name there; skip resources + prompts
  // entirely (not needed to answer a tools/call). No caller uses the registerTool return value, so a
  // no-op stub is safe. Still a FRESH server per request — does NOT cache the McpServer (SDK binds
  // server<->transport 1:1; caching breaks /mcp). Verified byte-identical to the full build via diff.
  if (onlyTool) {
    const _realRegisterTool = server.registerTool.bind(server);
    const _stub = { enabled: true, enable() {}, disable() {}, update() {}, remove() {} };
    server.registerTool = (name, ...rest) => (name === onlyTool ? _realRegisterTool(name, ...rest) : _stub);
    server.registerResource = () => _stub;
    server.registerPrompt = () => _stub;
  }
  // MCP-WORKER-1102-LIMITS-1: prompts/get builds PROMPTS ONLY. A full build constructs every
  // node's zod schema/description/closure (~700 nodes) just to answer one prompt — measured
  // offline as ~3x the cold cost of a single-tool tools/call and the largest heap spike on the
  // /mcp path, which is what 1102'd the post-deploy smoke's prompts/get on cold isolates. Every
  // prompt still registers (so an unknown prompt name keeps the SDK's own -32602, and prompts/get
  // output is byte-identical — scripts/build-mcp-parity.mjs asserts it for every prompt); tools
  // and resources are stubbed and the node loop is skipped. Fresh server per request, as always.
  if (onlyPrompts) {
    const _stub = { enabled: true, enable() {}, disable() {}, update() {}, remove() {} };
    server.registerTool = () => _stub;
    server.registerResource = () => _stub;
  }

  for (const slug of PILOT) {
    const m = manifests[slug];
    const uri = 'ui://ainumbers/' + slug;
    const name = m.mcp_tool_definition?.name ?? slug.replace(/-/g, '_');

    registerAppTool(server, name, {
      title: m.title,
      description: (m.mcp_tool_definition?.description ?? m.description) +
        ' Renders the interactive AINumbers tool as a widget; inputs are applied via the AIN Bridge and the tool runs client-side (zero PII, zero network).',
      inputSchema: { inputs: z.record(z.any()).optional()
        .describe('Map of tool input element IDs to values (see manifest input_schema). Applied via AIN Bridge prefill.') },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: uri } },
    }, async ({ inputs }) => ({
      content: [{ type: 'text', text: 'Opened ' + m.title + '. ' + (inputs ? Object.keys(inputs).length + ' inputs applied via AIN Bridge.' : 'Configure inputs in the widget.') + ' Tool runs deterministically in the widget sandbox; export a Policy Mandate for the audit trail.' }],
      structuredContent: { tool_id: m.tool_id, version: m.version, inputs: inputs ?? {}, url: BASE_URL + '/tools/' + slug + '.html' },
    }));

    registerAppResource(server, m.title, uri, { title: m.title }, async () => ({
      contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: await loadWidget(slug) }],
    }));
  }

  // ── §N1 receipt-graph MCP Resources (RFC 6570 templates) ───────────────────
  // Makes the queued HASHRES resolver MCP-native: an agent traverses
  // `receipt → produced-by → tool:// → related receipts` instead of guessing tool names.
  // Verify-only, deterministic, zero mutation — resources are read surfaces over
  // ALREADY-emitted artifacts, never a new execution. Typed-link relation names follow the
  // GUAC edge taxonomy (github.com/guacsec/guac): produced-by / step-of / composes / verified-by.
  {
    // tool:// -- resolves to the tool/kernel descriptor. Built entirely from data already
    // loaded for this request (manifests + chaingraph.json); no extra subrequest.
    const toolDescriptor = (mcpName) => {
      for (const slug of PILOT) {
        const m = manifests[slug];
        const name = m.mcp_tool_definition?.name ?? slug.replace(/-/g, '_');
        if (name === mcpName) {
          return {
            mcp_name: name, tool_id: m.tool_id ?? slug, title: m.title, kind: 'pilot-widget',
            description: m.mcp_tool_definition?.description ?? m.description ?? null,
            url: BASE_URL + '/tools/' + slug + '.html', status: 'live',
          };
        }
      }
      const node = (chaingraph?.nodes ?? []).find((n) => n.mcp_name === mcpName);
      if (node) {
        return {
          mcp_name: node.mcp_name, tool_id: node.tool_id, title: node.display_name, kind: 'chaingraph-node',
          description: node.description ?? null, url: node.url ?? null, status: node.status ?? 'live',
        };
      }
      if (UTILITY_TOOL_NAMES.includes(mcpName)) {
        return { mcp_name: mcpName, tool_id: mcpName, title: mcpName, kind: 'utility-tool', description: null, url: null, status: 'live' };
      }
      return null;
    };
    const chainsContaining = (toolId) =>
      (chaingraph?.chains ?? [])
        .filter((c) => (c.steps ?? []).some((s) => s.tool_id === toolId))
        .map((c) => ({ relation: 'step-of', chain_name: c.name, title: c.title, composer_url: c.composer_url }));

    // §M1.5-style cache metadata (RC final-spec preview, STANDARDS-DECISIONS-2026-07-18 D1):
    // ttlMs/cacheScope on resource list + read results, HTTP-cache-modeled. tool:// descriptors
    // can gain a new chain membership as chains ship, so a moderate TTL; shared scope because the
    // response carries zero per-caller data (same read surface for every agent).
    const TOOL_TTL_MS = 21600000; // 6h
    // PROMPTS-WORKER-CONTEXT-1 P3: `complete` on {mcp_name} is what makes `tool://` completable
    // for a host that asks (ref/resource + argument "mcp_name"). It reads the SAME generated
    // domain the worker's completion/complete fast path serves, so the two paths can never
    // disagree, and answers nothing at all when the index is absent (degrade, never guess).
    server.registerResource(
      'tool',
      new ResourceTemplate('tool://{mcp_name}', {
        list: undefined,
        complete: {
          mcp_name: async (value) => {
            const idx = await getCompletionIdx();
            if (!idx) return [];
            return (completionValuesFor(idx, { ref: { type: 'ref/resource', uri: 'tool://{mcp_name}' }, argument: { name: 'mcp_name', value } }) ?? [])
              .slice(0, COMPLETION_MAX_VALUES);
          },
        },
      }),
      { title: 'AINumbers tool/kernel descriptor', description: 'Resolves an MCP tool name to its ChainGraph tool/kernel descriptor plus typed links to the chains it composes.', mimeType: 'application/json', _meta: { ttlMs: TOOL_TTL_MS, cacheScope: 'shared' } },
      async (uri, { mcp_name }) => {
        const name = Array.isArray(mcp_name) ? mcp_name[0] : mcp_name;
        const descriptor = toolDescriptor(name);
        if (!descriptor) throw new McpError(ErrorCode.InvalidParams, `tool not found: ${name}`);
        const links = [
          ...chainsContaining(descriptor.tool_id),
          { relation: 'verified-by', uri: 'tool://verify_execution_hash', description: 'Independently recompute and match any artifact this tool produces.' },
        ];
        return {
          contents: [{ uri: uri.toString(), mimeType: 'application/json', text: JSON.stringify({ ...descriptor, links }, null, 2), _meta: { ttlMs: TOOL_TTL_MS, cacheScope: 'shared' } }],
        };
      },
    );

    // receipt:// -- resolves an execution_hash to its stored artifact, reusing the HASHRES
    // resolution contract (SPEC.md §HASHRES-1: dereference MUST return content whose recomputed
    // §4 hash equals the address, or MUST return 404 -- never a different value, never a stub).
    // This worker holds NO server-side artifact store (verified: zero KV/R2/D1 bindings in
    // wrangler.jsonc) -- the estate's only HASHRES-shaped store today is ledger.ainumbers.co's
    // per-browser IndexedDB (client-local, not worker-reachable), so there is no second store to
    // duplicate and nothing to mint here. Per §HASHRES-1.2 a deployment that serves no Ledger is
    // fully conformant: this template is registered (advertised via resources/templates/list, so
    // agents can discover the addressing convention) and every read honestly 404s until a
    // server-side receipt store is authorized and built (flagged, not invented unilaterally here).
    // Receipts are content-addressed and immutable (the §4 hash IS the address -- a successful
    // resolve can never change), so the longest sane TTL + shared scope is the correct cache
    // contract from day one, even while every read still 404s (STANDARDS-DECISIONS-2026-07-18 D1).
    const RECEIPT_TTL_MS = 31536000000; // 365d -- immutable content-addressed artifact
    server.registerResource(
      'receipt',
      new ResourceTemplate('receipt://{execution_hash}', { list: undefined }),
      { title: 'ChainGraph receipt by execution_hash', description: 'Resolves a §4 execution_hash to its verified artifact per SPEC.md §HASHRES-1 (recompute-and-match or 404, never a fabricated stub).', mimeType: 'application/json', _meta: { ttlMs: RECEIPT_TTL_MS, cacheScope: 'shared' } },
      async (_uri, { execution_hash }) => {
        const hash = Array.isArray(execution_hash) ? execution_hash[0] : execution_hash;
        throw new McpError(ErrorCode.InvalidParams, `receipt not found: ${hash} (no server-side HASHRES store is deployed yet -- see SPEC.md §HASHRES-1.2)`);
      },
    );
  }

  server.registerTool('list_ainumbers_tools', {
    title: 'List AINumbers tools',
    description: `Search the AINumbers catalog (${Math.floor((catalog.tool_count ?? (catalog.tools?.length ?? 0)) / 10) * 10}+ client-side fintech tools). Returns deep-links; prefill-enabled tools accept #in=<base64url(JSON of {element_id: value})>[&run=1] for one-click invocation.`,
    inputSchema: {
      query: z.string().optional().describe('Free-text search over tool name and description. Omit to list without filtering.'),
      category: z.string().optional().describe('Restrict results to one catalog category (e.g. "mortgage", "kyc"). Omit for all categories.'),
      limit: z.number().optional().describe('Max rows to return. Default 20.'),
      cursor: z.string().optional().describe('Page token: echo the nextCursor from the previous reply to fetch the next page (keyset on tool name — stable across catalog regens).'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ query, category, limit, cursor }) => {
    const q = (query ?? '').toLowerCase();
    // RUN-4-1: the full match set is computed BEFORE pagination so `total` reflects the whole
    // result the filters select (the shipped code sliced first and had no total at all).
    const filtered = (catalog.tools ?? [])
      .filter((t) => !category || t.metadata?.category === category)
      .filter((t) => !q || (t.name + ' ' + t.description).toLowerCase().includes(q));
    const total = filtered.length;
    // Keyset pagination on tool name (the catalog's regen-stable identity: unique per the
    // check-tool-names gate). The token names the LAST row served; the next page serves strictly
    // after it, so catalog regens (insertions/removals/reorders) cannot shift membership the way
    // an offset cursor would. An unknown token (row removed by a regen) is an explicit error
    // result — never a silently shifted page.
    let startIdx = 0;
    if (cursor !== undefined && cursor !== '') {
      const at = filtered.findIndex((t) => t.name === cursor);
      if (at < 0) {
        return toolErrorResult('tool.unknown_name.cursor', { requestId });
      }
      startIdx = at + 1;
    }
    const rows = filtered
      .slice(startIdx, startIdx + (limit ?? 20))
      .map((t) => ({ name: t.name, tool_id: t.metadata?.tool_id, url: t.metadata?.url, prefill: !!t.metadata?.prefill, ap2_export: !!t.metadata?.ap2_export, description: t.description.slice(0, 160) }));
    const out = { count: rows.length, total, tools: rows };
    const last = rows[rows.length - 1];
    if (last && startIdx + rows.length < total) out.nextCursor = last.name;
    return { content: [{ type: 'text', text: JSON.stringify(rows, null, 2) }], structuredContent: out };
  });

  // build_workflow_links
  // Build a slug-indexed and tool_id-indexed lookup from the catalog.
  // Done once inside buildServer (catalog is already loaded).
  // namedChains is built from chaingraph.chains (Workstream F canonical source).
  const bySlug = {}, byToolId = {};
  for (const t of catalog.tools ?? []) {
    const url = t.metadata?.url ?? '';
    const slug = url.split('/').pop().replace('.html', '');
    if (slug) bySlug[slug] = t;
    if (t.metadata?.tool_id) byToolId[t.metadata.tool_id] = t;
  }
  // Canonical chain index: read from chaingraph.json chains array (not NAMED_CHAINS literal).
  const namedChains = {};
  for (const c of chaingraph?.chains ?? []) {
    if (c.name) namedChains[c.name] = c;
  }
  const namedChainNames = Object.keys(namedChains);

  server.registerTool('build_workflow_links', {
    title: 'Build AINumbers workflow deep-links',
    description:
      'Constructs an ordered set of ready-to-use deep-links for a named AINumbers workflow chain ' +
      'or an ad-hoc sequence of tools. Each link points directly to the browser tool; ' +
      'prefill-enabled steps accept #in=<base64url(JSON)> fragments so the tool opens pre-filled. ' +
      'Zero server-side execution -- all tool logic runs deterministically in the user\'s browser. ' +
      'Use this to hand a user a complete workflow: open step 1, run it, export its Policy Mandate, ' +
      'open step 2 (pre-filled from step 1 outputs), repeat. ' +
      // Scan finding #3 (2026-08-20): the full named-chain catalog (300+ names) was inlined
      // here AND in the chain param description — ~10k chars, truncated by most clients.
      // The names are discoverable via find_chain; state the count, never the list.
      namedChainNames.length + ' named chains are available — enumerate them with find_chain.',
    inputSchema: {
      chain: z.string().optional().describe(
        'Name of a pre-defined chain (one of ' + namedChainNames.length +
        ' — enumerate with find_chain). Mutually exclusive with steps.'
      ),
      steps: z.array(z.object({
        tool_id: z.string().describe('Tool slug or tool_id (e.g. "110-customer-risk-rating" or "a2a-fee-calculator")'),
        fields: z.record(z.any()).optional().describe('Input element ID to value map; encoded as #in= fragment in the returned URL'),
      })).optional().describe('Ad-hoc ordered step list. Mutually exclusive with chain.'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ chain, steps }) => {
    const warnings = [];

    // Resolve step list
    let chainMeta = null;
    let rawSteps;
    if (chain && steps) {
      return toolErrorResult('tool.invalid_args.chain_steps_exclusive', { requestId });
    }
    if (chain) {
      chainMeta = namedChains[chain];
      if (!chainMeta) {
        return toolErrorResult('tool.unknown_name.chain', { requestId, vars: { chain, available: namedChainNames.join(', ') } });
      }
      rawSteps = chainMeta.steps.map((s) => ({ tool_id: s.tool_id, fields: undefined, _handoff: s.handoff }));
    } else if (steps && steps.length > 0) {
      rawSteps = steps.map((s) => ({ tool_id: s.tool_id, fields: s.fields, _handoff: null }));
    } else {
      return toolErrorResult('tool.invalid_args.chain_steps_required', { requestId });
    }

    // Build output steps
    const result = [];
    for (let i = 0; i < rawSteps.length; i++) {
      const rs = rawSteps[i];
      // Look up by slug first, then by tool_id
      let entry = bySlug[rs.tool_id] ?? byToolId[rs.tool_id];
      if (!entry) {
        // Fallback: ChainGraph nodes are served from /chaingraph/, not in catalog.json
        const cgNode = cgById[rs.tool_id];
        if (cgNode) {
          entry = {
            name: cgNode.display_name ?? cgNode.title ?? rs.tool_id,
            description: cgNode.description ?? '',
            metadata: {
              tool_id: cgNode.tool_id,
              url: cgNode.url ?? (BASE_URL + '/chaingraph/' + cgNode.tool_id + '.html'),
              prefill: false,
              ap2_export: true,
            },
          };
        }
      }
      if (!entry) {
        return toolErrorResult('tool.unknown_name.tool_id', { requestId, vars: { toolId: rs.tool_id, step: i + 1 } });
      }
      const prefill = !!entry.metadata?.prefill;
      let url = entry.metadata?.url ?? (BASE_URL + '/tools/' + rs.tool_id + '.html');
      // Append #in= fragment if fields provided
      if (rs.fields && Object.keys(rs.fields).length > 0) {
        if (!prefill) {
          warnings.push('Step ' + (i + 1) + ' (' + rs.tool_id + '): fields provided but tool is not prefill-enabled -- fields ignored.');
        } else {
          url = url + '#in=' + base64urlEncode(rs.fields);
        }
      }
      // Named chain handoff note; for ad-hoc, generate a generic note
      let handoff_note = rs._handoff;
      if (!handoff_note && i < rawSteps.length - 1) {
        handoff_note = 'Export the Policy Mandate from this tool, then open step ' + (i + 2) + '.';
      } else if (!handoff_note) {
        handoff_note = 'Final step -- export the Policy Mandate for your audit trail.';
      }
      result.push({
        order: i + 1,
        tool_id: entry.metadata?.tool_id ?? rs.tool_id,
        title: entry.name ?? rs.tool_id,
        url,
        prefilled: prefill && !!(rs.fields && Object.keys(rs.fields).length > 0),
        prefill_enabled: prefill,
        handoff_note,
      });
    }

    // §2 (CHAINLINK-EMIT-1): composed-surface link -- ONE link that opens the whole chain,
    // alongside the per-tool links above. Named chain -> Workbench permalink (#chain=&in=);
    // ad-hoc sequence -> Canvas permalink (#g= v2, per-node inp). Both formats already ship
    // in chaingraph/workbench/{workbench,canvas}.html -- emit only what exists (§2.3).
    let composed_link;
    if (chain) {
      composed_link = {
        surface: 'workbench',
        url: BASE_URL + '/chaingraph/workbench/workbench.html#chain=' + encodeURIComponent(chain),
      };
    } else {
      const canvasState = {
        v: 2,
        n: result.map((s, i) => {
          const node = { i: i + 1, t: s.tool_id, x: 80 + i * 304, y: 280 };
          const fields = rawSteps[i].fields;
          if (fields && Object.keys(fields).length) node.inp = fields;
          return node;
        }),
        e: result.slice(1).map((_, i) => ({ f: i + 1, t: i + 2 })),
      };
      const canvasB64 = base64urlEncode(canvasState);
      composed_link = {
        surface: 'canvas',
        url: BASE_URL + '/chaingraph/workbench/canvas.html#g=' + canvasB64,
      };
    }

    const output = {
      chain: chain ?? null,
      chain_title: chainMeta?.title ?? null,
      chain_description: chainMeta?.description ?? null,
      composer_url: chainMeta?.composer_url ?? null,
      composed_link,
      step_count: result.length,
      steps: result,
      warnings,
      note: 'All tool logic executes in the user\'s browser -- zero server-side execution. Open each URL in order; export a Policy Mandate at each stage before proceeding.',
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
      structuredContent: output,
    };
  });

  // -------------------------------------------------------------------------
  // ChainGraph Standard bindings (Wave 6) -- verify_execution_hash + build_chaingraph
  // Implements the ChainGraph Standard v0.1 transport binding (§8.1):
  //   - verify_execution_hash : recompute the SHA-256 execution hash of an
  //     artifact (§6) so any agent can independently verify a ChainGraph
  //     artifact -- including a third party's -- instead of trusting it.
  //   - build_chaingraph      : hash-aware sibling of build_workflow_links;
  //     returns an executable DAG over chaingraph.json nodes with explicit
  //     parent_hash wiring an agent walks (run node -> capture execution_hash
  //     -> pass as parent to children).
  // Both read-only; verify is pure compute; build reads chaingraph.json (in scope).
  // -------------------------------------------------------------------------

  // Canonicalization per ChainGraph Standard v0.1 §6 and the execution hash itself come from the
  // SSOT, ./kernels/_hash.mjs (imported at the top of this file) — the SAME module generate.mjs
  // inlines into every browser tool and every kernel imports. There is exactly ONE implementation.
  //
  // WORKER-HASH-SSOT-1 (2026-08-29) DELETED the local `cgCanon`/`cgExecutionHash` parity copy that
  // used to live here. Its comment claimed it was byte-identical to the SSOT; it was not. It dropped
  // the SSOT's assertIJson() guard, so any value outside I-JSON silently produced a digest instead
  // of an error — {n: 2**53} and {n: 2**53 + 1} both hashed to the SAME execution_hash on the live
  // public endpoint. Two different artifacts, one receipt, on the tool whose entire claim is "a match
  // proves these inputs deterministically produce these outputs".
  //
  // ⛔ Do NOT reintroduce a local copy of either function, however small or however well-commented:
  // scripts/gate-hash-ssot.mjs fails the build if a second implementation appears in this file, and
  // scripts/gate-hash-ssot.selftest.mjs proves that gate actually reds on one.
  //
  // Input outside I-JSON is answered with a STRUCTURED JSON-RPC error, never with a hash.
  const IJSON_SPEC_REF = 'RFC 7493 (I-JSON) / RFC 8785 §3.2.2.3 (JCS) / OCG Standard §6';

  // Returns null when `value` is valid I-JSON, or the SSOT's OWN rejection message when it is not.
  // Delegates to the imported assertIJson — SO #34: never a second copy of the rule being enforced.
  function ijsonViolation(value) {
    try { assertIJson(value); return null; }
    catch (err) { return String(err?.message ?? err); }
  }

  // The structured error a hashing tool returns INSTEAD of a digest. `isError` marks it a tool-level
  // failure (MCP reports tool errors in the result, not at the protocol layer); structuredContent
  // carries a machine-readable JSON-RPC error object — code -32602 Invalid params, plus a stable
  // `data.reason` an agent can branch on without parsing prose. No execution_hash is ever emitted
  // alongside it: a value that cannot round-trip has no canonical form to hash.
  // ERROR-REGISTRY-REQUEST-ID-SPEC §2.2: code + message come from the errors.mjs TOOL_ERRORS
  // registry (stable name `tool.ijson_violation`); the `reason` literal stays inline — both are
  // frozen pins (gate-hash-ijson asserts the members, gate-hash-ssot pins this source literal).
  function ijsonErrorResult(detail, where) {
    const out = {
      error: {
        code: TOOL_ERRORS['tool.ijson_violation'].code,   // -32602
        message: TOOL_ERRORS['tool.ijson_violation'].message,
        data: {
          reason: 'ijson_violation',
          where,
          detail,
          spec: IJSON_SPEC_REF,
          remedy: 'Pass integers beyond 2^53 as JSON strings; remove NaN/Infinity. No execution_hash is returned for input that cannot round-trip.',
        },
      },
    };
    // ERROR-REGISTRY-REQUEST-ID-SPEC §3 + BUILD-SPEC A1: the additive envelope members exist ONLY
    // in structuredContent — content[].text serializes the pre-envelope `out` and stays
    // BYTE-IDENTICAL to the pre-envelope shape. ⛔ no content[].text rewrites.
    const structuredContent = requestId != null ? { ...out, error: { ...out.error, retryable: TOOL_ERRORS['tool.ijson_violation'].retryable, request_id: requestId } } : out;
    return { isError: true, content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent };
  }

  // The ONE tools/call result for a kernel-invoke refusal. Built here (not in kernel-invoke.mjs)
  // so the helper stays a pure kernel invoker; the wire shape is the same on both handlers.
  // The error itself comes from the errors.mjs TOOL_ERRORS registry (single construction site);
  // the stable name is emitted additively as error.name, alongside the numeric wire code and
  // data.reason. No execution_hash anywhere — a refused input has no canonical form to hash.
  function refusedInputResult(tool_id, hash_refusal) {
    const r = toolErrorResult('tool.input_refused', {
      requestId,
      vars: { reason: hash_refusal.reason, detail: hash_refusal.detail },
      data: { tool_id, hash_refusal },
    });
    const sc = r.structuredContent;
    sc.error.name = 'tool.input_refused';
    sc.tool_id = tool_id;
    sc.execution_hash = null;
    sc.hash_refusal = hash_refusal;
    return r;
  }

  // OCG §21.4 route_plan_digest — bare-hex SHA-256 over the JCS-canonical chain
  // steps[] definition (the decision policy). Same canonicalizer as §4; no new
  // hash path. Mirrors embed/runChain.mjs cgSha256Hex byte-for-byte.
  async function cgSha256Hex(obj) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(jcsStringify((obj))));
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  server.registerTool('verify_execution_hash', {
    title: 'Verify a ChainGraph execution hash',
    description:
      'Independently verify a ChainGraph artifact (ChainGraph Standard v0.1 §6). ' +
      'Recomputes SHA-256 over the canonical (sorted-key, whitespace-stripped) JSON of ' +
      'policy_parameters + output_payload and compares it to the claimed execution_hash. ' +
      'A match proves integrity: policy_parameters and output_payload are byte-for-byte what was hashed. It does not by itself show the outputs were computed from the inputs; for that, re-run the stage and compare (SPEC §4), or check the artifact\'s compute_proof where one is present (SPEC §18). ' +
      'Pass either a full artifact object, or policy_parameters + output_payload + claimed_hash. ' +
      'Inputs must be I-JSON (RFC 7493): integers beyond 2^53 must be passed as JSON strings, and NaN/Infinity are rejected. ' +
      'Values outside I-JSON have no stable canonical form, so this tool returns a structured -32602 error (error.data.reason "ijson_violation") instead of a hash. ' +
      'Pure client-safe compute -- no data is stored. Use this to verify artifacts from any vendor that conforms to the ChainGraph Standard. ' +
      'Also verifies composite chain artifacts from run_chain (composite_artifact, ChainGraph SPEC §21.2/§21.4): hash-excluded adjacent metadata such as decision_trail, step_compliance_flags, non_live_steps and escalation_record is dropped before recompute, and the response names which rule applied.',
    inputSchema: {
      artifact: z.record(z.any()).optional().describe('A full ChainGraph artifact envelope (must contain policy_parameters, output_payload, and execution_hash).'),
      policy_parameters: z.record(z.any()).optional().describe('Artifact policy_parameters (if not passing a full artifact).'),
      output_payload: z.record(z.any()).optional().describe('Artifact output_payload (if not passing a full artifact).'),
      claimed_hash: z.string().optional().describe('The execution_hash to check against (if not passing a full artifact).'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ artifact, policy_parameters, output_payload, claimed_hash }) => {
    const pp = policy_parameters ?? artifact?.policy_parameters;
    const op = output_payload ?? artifact?.output_payload;
    const claimed = claimed_hash ?? artifact?.execution_hash ?? null;
    if (pp === undefined || op === undefined) {
      return toolErrorResult('tool.invalid_args.artifact_required', { requestId });
    }
    // I-JSON gate BEFORE any digest: a non-round-trippable value must never receive a hash.
    const ijsonBad = ijsonViolation({ policy_parameters: pp, output_payload: op });
    if (ijsonBad) return ijsonErrorResult(ijsonBad, 'policy_parameters + output_payload');
    // Composite (run_chain) artifacts: the served payload carries hash-excluded adjacent metadata, so the
    // preimage is rebuilt from an ALLOWLIST (deny-by-default) per SPEC §21.2/§21.4. Mirrors the producer's
    // composite_policy / composite_output members; optional members are included only when present.
    const isComposite = Array.isArray(op?.steps) && pp !== null && typeof pp === 'object'
      && Array.isArray(pp.step_tool_ids);
    let hashPp = pp, hashOp = op, rule = 'node-§6';
    if (isComposite) {
      rule = 'composite-§21.2';
      const pick = (src, keys) => { const o = {}; for (const k of keys) if (Object.prototype.hasOwnProperty.call(src, k) && src[k] !== undefined) o[k] = src[k]; return o; };
      hashPp = pick(pp, ['compute_mode', 'chain', 'chain_title', 'step_count', 'step_tool_ids', 'mandate_hash', 'route_plan_digest']);
      hashOp = pick(op, ['chain', 'steps', 'decisions', 'path_taken']);
    }
    const computed_hash = await sharedExecutionHash(hashPp, hashOp);
    // Tolerate the optional "sha256:" prefix (OCG spec convention) on either side.
    const __norm = (h) => (h == null ? h : String(h).replace(/^sha256:/, ''));
    const valid = claimed != null && __norm(computed_hash) === __norm(claimed);
    const out = {
      valid,
      computed_hash,
      claimed_hash: claimed,
      tool_id: artifact?.tool_id ?? null,
      chaingraph_version: artifact?.chaingraph_version ?? null,
      note: claimed == null
        ? 'No claimed hash supplied -- returning the computed hash only.'
        : (valid
          ? 'Verified: recomputed hash matches the artifact (integrity). This does not show the outputs were computed from the inputs; re-run the stage or check compute_proof for that.'
          : 'MISMATCH: recomputed hash does not match the claimed hash. Treat the artifact as unverified.'),
      spec: 'ChainGraph Standard v0.1 §6',
      rule,
    };
    return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out };
  });

  // RFC 6901 JSON Pointer resolution — evaluated against policy_parameters (OCG §23).
  function resolveJsonPointer(root, pointer) {
    if (pointer === '') return { ok: true, value: root };
    if (typeof pointer !== 'string' || pointer[0] !== '/') return { ok: false };
    let cur = root;
    for (const raw of pointer.slice(1).split('/')) {
      const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
      if (cur == null) return { ok: false };
      if (Array.isArray(cur)) {
        if (!/^(0|[1-9]\d*)$/.test(key)) return { ok: false };
        const idx = Number(key);
        if (idx >= cur.length) return { ok: false };
        cur = cur[idx];
      } else if (typeof cur === 'object') {
        if (!Object.prototype.hasOwnProperty.call(cur, key)) return { ok: false };
        cur = cur[key];
      } else return { ok: false };
    }
    return { ok: true, value: cur };
  }
  // SHA-256 hex of the §4 JCS (jcsStringify) encoding of a single value — same canonicalization
  // primitive as execution_hash (imported from _hash.mjs), just hashing one resolved node instead of
  // the {policy_parameters, output_payload} pair. Bare hex; strip an optional 'sha256:' prefix to compare.
  async function attestDigestHex(value) {
    const bytes = new TextEncoder().encode(jcsStringify((value)));
    const buf = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  const __normDigest = (h) => (h == null ? h : String(h).replace(/^sha256:/, ''));

  // Per-type assessment for one input_attestations[] entry (OCG §23.2). Returns exactly
  // { pointer, type, structural, verifiable } — structural = pointer resolution + digest binding +
  // payload well-formedness; verifiable = the cryptographic verdict (independent of structural).
  async function assessInputAttestation(entry, policyParameters) {
    const pointer = entry?.pointer ?? null;
    const type = entry?.type ?? null;
    const proof = entry?.proof;
    const resolved = resolveJsonPointer(policyParameters, pointer);
    if (!resolved.ok) {
      return { pointer, type, structural: 'fail', verifiable: type === 'zktls' ? 'external' : 'failed' };
    }
    const expectedDigest = await attestDigestHex(resolved.value);

    if (type === 'vc-2.0') {
      const subjectDigest = __normDigest(proof?.credentialSubject?.digest);
      const structural = subjectDigest === expectedDigest ? 'pass' : 'fail';
      let verifiable = 'failed';
      try { verifiable = (await verifyProofs(proof, (did) => didKeyToPublicKey(did))) ? 'verified' : 'failed'; }
      catch { verifiable = 'failed'; }
      return { pointer, type, structural, verifiable };
    }

    if (type === 'rfc3161-snapshot') {
      let structural = 'fail';
      try { structural = extractMessageImprintHex(proof?.proof) === expectedDigest ? 'pass' : 'fail'; }
      catch { structural = 'fail'; }
      let verifiable = 'failed';
      try { await verifyRfc3161(proof, { rootPem: FREETSA_ROOT_PEM, expectHashHex: expectedDigest }); verifiable = 'verified'; }
      catch { verifiable = 'failed'; }
      return { pointer, type, structural, verifiable };
    }

    if (type === 'c2pa-manifest') {
      let structural = 'fail';
      try {
        const { output_payload } = await c2paCompute(proof ?? {});
        const hardBinding = (proof?.assertions ?? []).find((a) => a && (a.label === 'c2pa.hash.data' || a.label === 'c2pa.hash.bmff'));
        const hardBindingOk = !!hardBinding && __normDigest(hardBinding.hash) === expectedDigest;
        structural = (output_payload.manifest_valid && output_payload.has_hard_binding && hardBindingOk) ? 'pass' : 'fail';
      } catch { structural = 'fail'; }
      // Structural-only per §23.1 -- OCG validates manifest shape + hard-binding digest, not the
      // claim signature's trust chain (link-out to a full C2PA validator for that).
      return { pointer, type, structural, verifiable: 'n/a' };
    }

    if (type === 'zktls') {
      // OCG ships no zktls verifier (§23.1) -- structural digest binding only; never OCG-confirmed.
      const structural = (proof && __normDigest(proof.subject_digest) === expectedDigest) ? 'pass' : 'fail';
      return { pointer, type, structural, verifiable: 'external' };
    }

    return { pointer, type, structural: 'fail', verifiable: 'n/a' };
  }

  server.registerTool('validate_input_attestations', {
    title: 'Validate ChainGraph input attestations',
    description:
      'Verify an artifact\'s input_attestations[] (ChainGraph Standard §23): per RFC 6901 pointer, checks the ' +
      'attested value resolves inside policy_parameters and its digest binding matches, then verifies each type ' +
      'along its own path -- vc-2.0 via the shipped §16/§13.11 Data Integrity proof, rfc3161-snapshot via the ' +
      'same §20 rfc3161-tst verifier (no second RFC 3161 implementation), c2pa-manifest structurally (hard-binding ' +
      'digest match), zktls structurally-only (reported verifiable:"external" -- OCG never treats it as confirmed). ' +
      'Returns one { pointer, type, structural, verifiable } record per entry. Pure client-safe compute, zero network.',
    inputSchema: {
      artifact: z.record(z.any()).optional().describe('A full ChainGraph artifact envelope carrying input_attestations[] and policy_parameters.'),
      policy_parameters: z.record(z.any()).optional().describe('Artifact policy_parameters (if not passing a full artifact).'),
      input_attestations: z.array(z.record(z.any())).optional().describe('The input_attestations[] array (if not passing a full artifact).'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ artifact, policy_parameters, input_attestations }) => {
    const pp = policy_parameters ?? artifact?.policy_parameters;
    const attestations = input_attestations ?? artifact?.input_attestations;
    if (pp === undefined || !Array.isArray(attestations)) {
      return toolErrorResult('tool.invalid_args.attestation_required', { requestId });
    }
    const results = await Promise.all(attestations.map((entry) => assessInputAttestation(entry, pp)));
    // §23 hash-exclusion sanity: input_attestations sit OUTSIDE the execution_hash preimage, so a
    // zero-attestation artifact must still be hash-identical (same pattern as §20 anchor_bindings).
    let execution_hash_unaffected = null;
    if (artifact?.policy_parameters !== undefined && artifact?.output_payload !== undefined && artifact?.execution_hash) {
      const ijsonBad = ijsonViolation({ policy_parameters: artifact.policy_parameters, output_payload: artifact.output_payload });
      if (ijsonBad) return ijsonErrorResult(ijsonBad, 'artifact.policy_parameters + artifact.output_payload');
      execution_hash_unaffected = __normDigest(await sharedExecutionHash(artifact.policy_parameters, artifact.output_payload)) === __normDigest(artifact.execution_hash);
    }
    const all_pass = results.every((r) => r.structural === 'pass' && r.verifiable !== 'failed');
    const out = { results, all_pass, execution_hash_unaffected, spec: 'ChainGraph Standard §23' };
    return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out };
  });

  // §25 ocg-private-input@1 verifier (PRIV-IN-1-BUILD, POSTCAMPAIGN-BAND-SPEC.md §PC-1). Checks,
  // per declared private_inputs[] entry and WITHOUT ever seeing the plaintext witness (§25.4):
  //   1. structural   -- pointer resolves inside policy_parameters; commitment matches
  //                       ^sha256:[0-9a-f]{64}$; commitment_scheme is known (sha256-salted@1 only).
  //   2. plaintext-excl -- the value AT pointer equals the entry's own commitment string exactly
  //                       (§25.2 MUST) -- anything else (including the plaintext leaking in) FAILS.
  //   3. proof-binds    -- if compute_proof is present, its journal commits the declared commitment
  //                       and journal.output === output_payload (§18.0/§25.3); reported "proof-only"
  //                       verified. compute_proof_ready:"deferred" nodes (current PRIV-IN-1 state)
  //                       report "commitment-only" -- structural + plaintext-exclusion checked, no
  //                       proof yet to bind them (PRIV-IN-1-PROVE closes this).
  //   4. disclosed      -- OPTIONAL: caller supplies {salt, input_value} out-of-band; recomputes
  //                       sha256(salt || cgCanon(input_value)) and confirms it equals commitment --
  //                       full re-verification against the plaintext ("disclosed-verified").
  // verifiable per pointer: "proof-only" | "disclosed-verified" | "commitment-only" | "failed".
  async function commitPrivateInputHex(saltHex, inputValue) {
    if (typeof saltHex !== 'string' || saltHex.length < 64 || !/^[0-9a-f]+$/i.test(saltHex)) return null;
    const saltBytes = new Uint8Array(saltHex.length / 2);
    for (let i = 0; i < saltBytes.length; i++) saltBytes[i] = parseInt(saltHex.slice(i * 2, i * 2 + 2), 16);
    const inputBytes = new TextEncoder().encode(jcsStringify((inputValue)));
    const combined = new Uint8Array(saltBytes.length + inputBytes.length);
    combined.set(saltBytes, 0); combined.set(inputBytes, saltBytes.length);
    const digest = await crypto.subtle.digest('SHA-256', combined);
    return 'sha256:' + [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  async function assessPrivateInput(entry, policy_parameters, output_payload, compute_proof, disclosure) {
    const pointer = entry?.pointer;
    const commitment = entry?.commitment;
    const scheme = entry?.commitment_scheme;

    if (typeof pointer !== 'string' || typeof commitment !== 'string' || !/^sha256:[0-9a-f]{64}$/i.test(commitment)) {
      return { pointer, verifiable: 'failed', reason: 'malformed commitment or pointer' };
    }
    if (scheme !== 'sha256-salted@1') {
      return { pointer, verifiable: 'failed', reason: `unknown commitment_scheme "${scheme}"` };
    }
    const resolved = resolveJsonPointer(policy_parameters, pointer);
    if (!resolved.ok) return { pointer, verifiable: 'failed', reason: 'pointer does not resolve inside policy_parameters' };

    // §25.2 plaintext-exclusion MUST: the pointed value must BE the commitment string itself.
    if (resolved.value !== commitment) {
      return { pointer, verifiable: 'failed', reason: 'pointed value is not the declared commitment (plaintext-exclusion violated)' };
    }

    let verifiable = 'commitment-only';
    if (compute_proof && compute_proof.journal) {
      const journalCommits = JSON.stringify(compute_proof.journal).includes(commitment.replace(/^sha256:/, ''))
        || JSON.stringify(compute_proof.journal).includes(commitment);
      const outputBinds = output_payload === undefined || JSON.stringify(compute_proof.journal.output) === JSON.stringify(output_payload);
      verifiable = (journalCommits && outputBinds) ? 'proof-only' : 'failed';
      if (verifiable === 'failed') return { pointer, verifiable, reason: 'journal does not commit the declared commitment or output mismatch' };
    }

    if (disclosure && typeof disclosure.salt === 'string') {
      const recomputed = await commitPrivateInputHex(disclosure.salt, disclosure.input_value);
      if (recomputed !== commitment) return { pointer, verifiable: 'failed', reason: 'disclosed (salt, input_value) does not recompute the declared commitment' };
      verifiable = 'disclosed-verified';
    }

    return { pointer, verifiable };
  }

  server.registerTool('validate_private_inputs', {
    title: 'Validate ChainGraph private-input commitments',
    description:
      'Verify an artifact\'s private_inputs[] (ChainGraph Standard §25 ocg-private-input@1) WITHOUT ' +
      'ever seeing the plaintext witness: per RFC 6901 pointer, checks the pointed value inside ' +
      'policy_parameters IS the declared sha256-salted@1 commitment (never the plaintext, §25.2), ' +
      'that the commitment scheme is known, and -- when a §18 compute_proof is present -- that its ' +
      'journal commits the same commitment and binds output_payload. Optionally accepts an ' +
      'out-of-band {pointer, salt, input_value} disclosure package (authorized-verifier path) and ' +
      'recomputes sha256(salt || cgCanon(input_value)) to confirm it equals the commitment. Returns ' +
      'one {pointer, verifiable} record per entry: "proof-only" | "disclosed-verified" | ' +
      '"commitment-only" (no proof yet -- structural + plaintext-exclusion only) | "failed". Pure ' +
      'client-safe compute, zero network, never requires the plaintext.',
    inputSchema: {
      artifact: z.record(z.any()).optional().describe('A full ChainGraph artifact envelope carrying private_inputs[], policy_parameters, and optionally output_payload + audit_signature.compute_proof.'),
      policy_parameters: z.record(z.any()).optional().describe('Artifact policy_parameters (if not passing a full artifact).'),
      output_payload: z.record(z.any()).optional().describe('Artifact output_payload (if not passing a full artifact).'),
      private_inputs: z.array(z.record(z.any())).optional().describe('The private_inputs[] array (if not passing a full artifact).'),
      compute_proof: z.record(z.any()).optional().describe('audit_signature.compute_proof (if not passing a full artifact).'),
      disclosures: z.array(z.object({
        pointer: z.string(),
        salt: z.string().describe('>=256-bit hex CSPRNG salt, out-of-band disclosure material.'),
        input_value: z.any().describe('The plaintext private input value, out-of-band.'),
      })).optional().describe('OPTIONAL authorized-verifier disclosure packages, keyed by pointer, for the disclosed-verified path.'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ artifact, policy_parameters, output_payload, private_inputs, compute_proof, disclosures }) => {
    const pp = policy_parameters ?? artifact?.policy_parameters;
    const op = output_payload ?? artifact?.output_payload;
    const entries = private_inputs ?? artifact?.private_inputs;
    const proof = compute_proof ?? artifact?.audit_signature?.compute_proof;
    if (pp === undefined || !Array.isArray(entries)) {
      return toolErrorResult('tool.invalid_args.private_inputs_required', { requestId });
    }
    const byPointer = new Map((disclosures ?? []).map((d) => [d.pointer, d]));
    const results = await Promise.all(entries.map((entry) => assessPrivateInput(entry, pp, op, proof, byPointer.get(entry?.pointer))));
    // §25.6 hash-exclusion sanity: private_inputs sits OUTSIDE the execution_hash preimage, so a
    // zero-entry artifact must still be hash-identical (same pattern as §20/§23).
    let execution_hash_unaffected = null;
    if (artifact?.policy_parameters !== undefined && artifact?.output_payload !== undefined && artifact?.execution_hash) {
      const ijsonBad = ijsonViolation({ policy_parameters: artifact.policy_parameters, output_payload: artifact.output_payload });
      if (ijsonBad) return ijsonErrorResult(ijsonBad, 'artifact.policy_parameters + artifact.output_payload');
      execution_hash_unaffected = __normDigest(await sharedExecutionHash(artifact.policy_parameters, artifact.output_payload)) === __normDigest(artifact.execution_hash);
    }
    const all_pass = results.every((r) => r.verifiable !== 'failed');
    const out = { results, all_pass, execution_hash_unaffected, spec: 'ChainGraph Standard §25 ocg-private-input@1' };
    return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out };
  });

  // DR-4 — Data Room disclosure manifest tools (DATAROOM-1-BUILD-SPEC.md §DR-4). Worker-side
  // mirror of tools/546-disclosure-manifest-builder.html + tools/547-disclosure-manifest-verifier.html:
  // SAME leaf scheme (sha256(path|digest|size), duplicate-last-on-odd binary tree) so a manifest
  // built by either surface verifies on the other. Agent supplies pre-computed digests -- the
  // worker never sees file bytes (zero-egress doctrine unaffected).
  async function drSha256Hex(str) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  async function drLeafHash(e) {
    return drSha256Hex(e.path + '|' + e.digest + '|' + e.size);
  }
  async function drMerkleLevels(entries) {
    let level = [];
    for (const e of entries) level.push(await drLeafHash(e));
    const levels = [level];
    while (level.length > 1) {
      const next = [];
      for (let i = 0; i < level.length; i += 2) {
        const l = level[i], r = level[i + 1] ?? level[i];
        next.push(await drSha256Hex(l + r));
      }
      level = next;
      levels.push(level);
    }
    return levels;
  }
  async function drMerkleRoot(entries) {
    if (entries.length === 0) return drSha256Hex('EMPTY');
    const levels = await drMerkleLevels(entries);
    return levels[levels.length - 1][0];
  }
  function drProofForIndex(levels, index) {
    const proof = [];
    let idx = index;
    for (let lv = 0; lv < levels.length - 1; lv++) {
      const arr = levels[lv];
      const isRight = idx % 2 === 1;
      const pairIdx = isRight ? idx - 1 : idx + 1;
      const sibling = pairIdx < arr.length ? arr[pairIdx] : arr[idx];
      proof.push({ hash: sibling, dir: isRight ? 'left' : 'right' });
      idx = Math.floor(idx / 2);
    }
    return proof;
  }
  async function drApplyProof(leaf, proof) {
    let h = leaf;
    for (const p of proof) h = p.dir === 'left' ? await drSha256Hex(p.hash + h) : await drSha256Hex(h + p.hash);
    return h;
  }
  // Extracted so build_evidence_pack (AGENTGLUE-BUILD-1) can call the SAME in-process logic
  // instead of a second MCP round-trip. Throws on invalid input.
  async function buildDisclosureManifestCore({ room_label, entries }) {
    if (!Array.isArray(entries) || entries.length === 0) {
      throw new Error('entries must be a non-empty array of {path,size,digest,content_type}.');
    }
    const bad = entries.find((e) => !e || typeof e.path !== 'string' || typeof e.digest !== 'string');
    if (bad) {
      throw new Error('Each entry needs a string path and digest.');
    }
    const sorted = entries.slice().sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const root = await drMerkleRoot(sorted);
    const manifest = {
      schema: 'ainumbers-disclosure-manifest-v1',
      room_label: room_label || 'Untitled Room',
      version: 1,
      prev_manifest_digest: null,
      generated_at: new Date().toISOString(),
      entry_count: sorted.length,
      entries: sorted,
      merkle_root: 'sha256:' + root,
      merkle_leaf_scheme: 'sha256(path|digest|size), duplicate-last on odd level',
    };
    return { manifest, merkle_root: manifest.merkle_root };
  }

  server.registerTool('build_disclosure_manifest', {
    title: 'Build a signed data-room disclosure manifest',
    description:
      'Builds a Merkle-rooted disclosure manifest from a caller-supplied digest list (DATAROOM-1-BUILD-SPEC.md ' +
      '§DR-4) -- the agent hashes files itself and passes {path,size,digest,content_type} entries; the worker ' +
      'never sees file contents. Same leaf scheme as tools/546-disclosure-manifest-builder.html: ' +
      'sha256(path|digest|size), duplicate-last-leaf on an odd level. Entries are sorted by path before hashing ' +
      'so the root is order-independent. Returns the manifest object + merkle_root; sign and anchor it ' +
      'client-side (or via a separate §16 signing step) if a signed artifact is required.',
    inputSchema: {
      room_label: z.string().optional().describe('Label for the disclosure room.'),
      entries: z.array(z.object({
        path: z.string(),
        size: z.number(),
        digest: z.string().describe('sha256:-prefixed digest of the file, computed by the caller.'),
        content_type: z.string().optional(),
      })).describe('List of {path,size,digest,content_type} -- the caller has already hashed each file.'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ room_label, entries }) => {
    let out;
    try { out = await buildDisclosureManifestCore({ room_label, entries }); }
    catch (e) { return toolErrorResult('tool.invalid_args.manifest_core', { requestId, text: e?.message ?? String(e) }); }
    return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out };
  });

  server.registerTool('verify_disclosure_inclusion', {
    title: 'Verify Merkle inclusion in a disclosure manifest',
    description:
      'Proves (or refutes) that a {path,digest} pair was in a disclosure manifest\'s room (DATAROOM-1-BUILD-SPEC.md ' +
      '§DR-4) -- worker-side mirror of tools/547-disclosure-manifest-verifier.html\'s single-file inclusion check. ' +
      'Recomputes the manifest\'s Merkle root over its entries[], builds the inclusion proof path for the target ' +
      'entry, and reapplies it to confirm it reduces to the claimed merkle_root. Absence is only provable against ' +
      'the exact manifest version passed in.',
    inputSchema: {
      manifest: z.record(z.any()).describe('The disclosure manifest to check against (needs entries[] + merkle_root).'),
      path: z.string().describe('Path of the entry to prove.'),
      digest: z.string().describe('sha256:-prefixed digest of the file to prove.'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ manifest, path, digest }) => {
    if (!manifest || !Array.isArray(manifest.entries) || !manifest.merkle_root) {
      return toolErrorResult('tool.invalid_args.manifest_shape', { requestId });
    }
    const entries = manifest.entries.slice().sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const idx = entries.findIndex((e) => e.path === path);
    if (idx === -1) {
      const out = {
        included: false,
        reason: 'Path "' + path + '" is not present in this manifest (v' + (manifest.version ?? '?') + ').',
        note: 'Absence is only provable against the manifest version actually passed in -- confirm it is the correct/latest one before treating this as evidence of non-disclosure.',
      };
      return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out };
    }
    const digest_matches = entries[idx].digest === digest;
    const levels = await drMerkleLevels(entries);
    const proof = drProofForIndex(levels, idx);
    const leaf = await drLeafHash(entries[idx]);
    const computed_root = 'sha256:' + await drApplyProof(leaf, proof);
    const root_matches = computed_root === manifest.merkle_root;
    const included = digest_matches && root_matches;
    const out = {
      included,
      digest_matches,
      root_matches,
      proof_depth: proof.length,
      computed_root,
      manifest_root: manifest.merkle_root,
      reason: included ? null : (digest_matches ? 'digest matches but the Merkle path failed to reduce to merkle_root' : 'digest mismatch: file was modified since disclosure'),
    };
    return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out };
  });

  // Index chaingraph.json nodes for build_chaingraph.
  const cgNodes = chaingraph?.nodes ?? [];
  const cgById = {};
  for (const n of cgNodes) cgById[n.tool_id] = n;

  server.registerTool('build_chaingraph', {
    title: 'Build an executable ChainGraph DAG',
    description:
      'Hash-aware sibling of build_workflow_links (ChainGraph Standard v0.1 §8.1). ' +
      'Returns an ordered, executable DAG over the ChainGraph suite\'s verifiable tools, ' +
      'with explicit parent_hash wiring: which upstream execution_hash each step must cite in its chain block. ' +
      'Pass target_tool_id to build the chain that produces that node (walks consumes-edges back to roots), ' +
      'or tool_ids for an explicit ordered list, or neither to list available ChainGraph nodes. ' +
      'Agent loop: run a node, capture its execution_hash, pass it as the parent_hash for each downstream node, then verify with verify_execution_hash.',
    inputSchema: {
      target_tool_id: z.string().optional().describe('A ChainGraph node tool_id (e.g. "art-15-agent-commerce-conformance"). Builds the chain that produces it.'),
      tool_ids: z.array(z.string()).optional().describe('Explicit ordered list of ChainGraph node tool_ids to wire.'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ target_tool_id, tool_ids }) => {
    // No target -> list available nodes.
    if (!target_tool_id && (!tool_ids || tool_ids.length === 0)) {
      const nodes = cgNodes.map((n) => ({ tool_id: n.tool_id, mcp_name: n.mcp_name, mandate_type: n.mandate_type, consumes: n.consumes ?? [], feeds: n.feeds ?? [] }));
      const out = { node_count: nodes.length, nodes, note: 'Pass target_tool_id to build the chain that produces a node, or tool_ids for an explicit sequence. Graph index: ' + (chaingraph?.hub_url ?? BASE_URL + '/chaingraph/chaingraph.json') };
      return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out };
    }

    const missing = [];
    let cycle = false;
    const order = [];

    if (tool_ids && tool_ids.length > 0) {
      for (const id of tool_ids) {
        const n = cgById[id];
        if (!n) { missing.push(id); continue; }
        order.push(n);
      }
    } else {
      // Topological build from target via consumes-edges (post-order = parents first).
      const seen = new Set();
      const stack = new Set();
      const visit = (id) => {
        const node = cgById[id];
        if (!node) { missing.push(id); return; }
        if (seen.has(id)) return;
        if (stack.has(id)) { cycle = true; return; }
        stack.add(id);
        for (const p of (node.consumes ?? [])) visit(p);
        stack.delete(id);
        seen.add(id);
        order.push(node);
      };
      visit(target_tool_id);
    }

    if (missing.length > 0) {
      return toolErrorResult('tool.unknown_name.chaingraph_tool_ids', { requestId, vars: { missing: missing.join(', ') } });
    }

    // chain_depth = max(parent depths)+1 within this ordered set.
    const depthById = {};
    const steps = order.map((n, i) => {
      const parents = (n.consumes ?? []).filter((pid) => depthById[pid] !== undefined);
      const depth = parents.length ? Math.max(...parents.map((pid) => depthById[pid])) + 1 : 0;
      depthById[n.tool_id] = depth;
      return {
        order: i + 1,
        tool_id: n.tool_id,
        mcp_name: n.mcp_name,
        mandate_type: n.mandate_type,
        url: n.url,
        chain_depth: depth,
        consumes: n.consumes ?? [],
        // Slots the agent fills in this node's chain.parent_hashes at run time.
        parent_hash_slots: (n.consumes ?? []).map((pid) => ({ parent_tool_id: pid, parent_hash: '<execution_hash of ' + pid + ' captured earlier in this run>' })),
      };
    });

    // COMPOSER-PLAN-AND-ROOT-WEBMCP-1: when the ordered built steps exactly match a
    // named chain in chaingraph.json, attach chain_plan (the IDENTICAL plan preimage
    // the composer pages hash -- chaingraph/chains/build-chain-pages.mjs buildPreimage)
    // and chain_plan_hash (same canonicaliser, kernels/_hash.mjs via sharedExecutionHash;
    // parity gate: site scripts/check-chain-plan-parity.mjs, vendored committed set
    // data/chain-plan-hashes.json). This is the PLAN artifact, not a run: it is
    // hash-excluded adjacent metadata only (the §22.8 escalation-record posture) --
    // run_chain's composite preimage is untouched (linear-hash-freeze).
    let chainPlan = null;
    let chainPlanHash = null;
    const planChainMatch = (chaingraph?.chains ?? []).find((ch) =>
      Array.isArray(ch?.steps) && ch.steps.length === steps.length &&
      ch.steps.every((s, i) => s && s.tool_id === steps[i].tool_id));
    if (planChainMatch) {
      chainPlan = {
        policy_parameters: {
          execution_backend: 'browser',
          chain_id: planChainMatch.name,
          step_count: steps.length,
          step_tool_ids: steps.map((s) => s.tool_id),
        },
        output_payload: {
          chain_title: planChainMatch.title,
          chain_description: planChainMatch.description,
          steps: planChainMatch.steps.map((s) => ({ tool_id: s.tool_id, handoff: s.handoff })),
        },
      };
      chainPlanHash = await sharedExecutionHash(chainPlan.policy_parameters, chainPlan.output_payload);
    }

    const out = {
      target: target_tool_id ?? null,
      step_count: steps.length,
      cycle_detected: cycle,
      steps,
      // Plan parity (COMPOSER-PLAN-AND-ROOT-WEBMCP-1): null when the built step
      // sequence is not exactly a named chain.
      chain_plan: chainPlan,
      chain_plan_hash: chainPlanHash,
      verify_with: 'verify_execution_hash',
      spec: 'ChainGraph Standard v0.1 §7-§8',
      note: 'Execute in order. For each node: call its MCP tool, read execution_hash from the returned artifact, then populate the parent_hash_slots of every downstream node with it. Verify any artifact with verify_execution_hash. All decision compute is deterministic and (for browser tools) client-side.',
    };
    return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out };
  });

  // -------------------------------------------------------------------------
  // run_chain — execute a whole named chain in one MCP round-trip (v0.4 §12, chain-level).
  // Loops every kernel-backed step, threading step N's execution_hash into step N+1's
  // parent_hashes (mirrors the emit_chaingraph_artifact Mode 4 dispatch), and returns ONE
  // composite artifact whose execution_hash anchors all step outputs. compute:"browser"
  // returns a zero-egress delegation bundle (composer URL + ordered deep-links) instead of
  // running anything server-side. Deterministic; zero PII; zero payload logging. readOnlyHint:true.
  // -------------------------------------------------------------------------
  server.registerTool('run_chain', {
    title: 'Run a whole ChainGraph chain in one call',
    description:
      'Executes every step of a named chain (list names with find_chain / build_workflow_links) and returns ONE ' +
      'composite artifact whose execution_hash anchors all step outputs. ' +
      'compute:"server"/"auto" (default) runs each kernel-backed step server-side, threading step N\'s execution_hash ' +
      'into step N+1\'s parent_hashes; compute:"browser" returns a zero-egress delegation bundle (composer URL + ordered ' +
      'deep-links) to run client-side instead — no data leaves the agent. ' +
      'Supply inputs as a map of step tool_id -> policy_parameters (field names per node manifest / build_chaingraph); ' +
      'a step whose kernel needs inputs you omit is reported per-step (status "input_required"), never failed silently. ' +
      'Steps that are browser-only (gpu:true or no registered kernel) are listed for browser delegation. ' +
      'Deterministic, zero PII, zero payload logging. Verify the result with verify_execution_hash. ' +
      'Runs with anything to explain carry decision_trail: per-step reason codes (gate rule id, escalation rule id, input_required cause), hash-excluded adjacent metadata recomputable from the hash-bound decisions[]. ' +
      'Each server-mode run also returns an OpenTelemetry GenAI span document as a resource link (one execute_tool span per executed step under an invoke_agent parent). ' +
      'Response includes a ledger_url fragment link for human verification at ledger.ainumbers.co. ' +
      'Server-mode responses also echo a stable `dedupe` object — `dedupe.input_hash` (JCS-SHA-256 over the effective run inputs: chain, per-step inputs after the caller/fixture fallback, and mandate_hash when a mandate governs) beside `dedupe.composite_execution_hash` — so a client can recognize and skip an exact re-run (idempotentHint) without recomputing anything. See docs/IDEMPOTENCY.md.',
    inputSchema: {
      chain: z.string().describe('Chain name, e.g. "agent-commerce-conformance". List names with find_chain or build_workflow_links.'),
      inputs: z.record(z.record(z.any())).optional()
        .describe('Map of step tool_id -> policy_parameters overrides. Omitted steps run with {} (kernels needing required fields are reported, not failed silently).'),
      compute: z.enum(['auto', 'server', 'browser']).optional()
        .describe('"auto"/"server" (default) runs kernel-backed steps server-side; "browser" returns a zero-egress delegation bundle to run client-side.'),
      escalation_transport: z.enum(['resolve_handle', 'input_required']).optional()
        .describe('How an OCG §22.8 escalation is delivered. "resolve_handle" (DEFAULT) never blocks: the run COMPLETES with status "escalated" plus the open record, its record_hash and a resolve handle, and a human closes it out of band. "input_required" opts into the SEP-2322 multi-round-trip: the call answers with an InputRequiredResult asking for the §22.8.4 closure, and the retry (echoing requestState) resolves the record inline.'),
      mandate: z.object({}).passthrough().optional()
        .describe('Optional §22 Work Mandate artifact. When supplied: §16 signature is verified and validity window is checked (unsigned/bad-sig/expired returns a structured error); mandate_hash is folded into every step and the composite receipt as a conditional-presence key, proving which policy governed this run. A no-mandate run is byte-identical to the pre-binding baseline (linear-hash-freeze invariant).'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // TRACEPARENT-BINDING-1: the SDK hands the handler the request's `extra`, whose `_meta` is the
  // tools/call `params._meta` (MCP 2026-07-28 per-request protocol fields) — the only place the
  // caller's W3C traceparent/tracestate/baggage can arrive. Threaded to executeChainRun so the
  // OTel span path can bind it; run_chain_batch keeps calling the engine without it (no binding).
  }, async (runChainArgs, extra) => executeChainRun(runChainArgs, extra?._meta ?? null));

  // ── RUN-2-1 (board row RUN-2-1 / IMPL-PLAN-P0P1 §4 C2): the chain-run engine, moved VERBATIM
  // out of the run_chain callback so run_chain_batch (registered below) drives the IDENTICAL
  // per-row semantics — same per-step statuses, same composite preimage, same execution hashes.
  // Zero logic edits in the move; the corpus + negative-enforcement + composite-flag-carry +
  // build-parity gates re-prove the moved bytes. Single-run run_chain semantics are untouched:
  // same engine, same registration, same schema — the callback now delegates. Declared after the
  // registration on purpose: the callback only executes after buildServer returns, so this const
  // is initialized by then (no temporal-dead-zone reach).
  // MANDATE-RUNTIME-ENFORCE-1 helper: a §22.5 principal comparison is over the DID itself, not
  // the verification-method URL — `did:key:z6Mk…#z6Mk…` and `did:key:z6Mk…` name the same
  // principal. Strip the fragment (and nothing else) before comparing.
  const didBase = (v) => (typeof v === 'string' ? v.split('#')[0] : null);

  const executeChainRun = async ({ chain, inputs, compute, mandate, escalation_transport }, requestMeta = null) => {
    const chainMeta = namedChains[chain];
    if (!chainMeta) {
      return toolErrorResult('tool.unknown_name.chain_run', { requestId, vars: { chain } });
    }
    const steps = (chainMeta.steps ?? []).map((s) => s.tool_id);
    if (!steps.length) {
      return toolErrorResult('tool.invalid_args.chain_no_steps', { requestId, vars: { chain } });
    }
    // WORKER-PRIVATE-PROFILE-EXCLUSION-1 (H1): a caller step input carrying a witness key refuses
    // the whole run before the mandate check and before any step's kernel runs.
    for (const tid of steps) {
      const privKeys = privateInputKeys(inputSpecs?.[tid], inputs?.[tid]);
      if (privKeys.length) return privateInputRefusalResult(tid, privKeys, requestId);
    }
    const effectiveCompute = compute ?? 'auto';

    // --- §22.5 mandate binding: verify §16 signature (and that the signer IS the principal),
    // validity, and scope — all three before any step runs — then derive mandate_hash ---
    const hasMandate = mandate != null && typeof mandate === 'object';
    let mandateHash = null;
    if (hasMandate) {
      const proof = mandate?.audit_signature?.proof;
      if (!proof) {
        const errOut = { error: 'mandate_unsigned', detail: 'Mandate has no §16 proof. Supply a signed mandate (audit_signature.proof required per OCG §16).' };
        return toolDomainErrorResult('tool.mandate_error', errOut);
      }
      let sigOk = false;
      try { sigOk = await verifyProofs(mandate, (did) => didKeyToPublicKey(did)); } catch (_) {}
      if (!sigOk) {
        const errOut = { error: 'mandate_bad_signature', detail: 'Mandate §16 signature verification failed (eddsa-jcs-2022).' };
        return toolDomainErrorResult('tool.mandate_error', errOut);
      }
      // §22.5(1), second half — WHO signed it. A cryptographically valid signature by some
      // other DID is not authority: SPEC §22.1 says of `principal` "The mandate's §16 signature
      // MUST be verifiable against this identity." verifyProofs above resolves each proof's OWN
      // verificationMethod, so without this comparison a mandate naming principal A and signed
      // by B verifies. Every proof in the set must be the principal's.
      const principalId = mandate?.output_payload?.principal?.id ?? null;
      const proofSet = Array.isArray(proof) ? proof : [proof];
      const principalOk = didBase(principalId) !== null
        && proofSet.length > 0
        && proofSet.every((p) => didBase(p?.verificationMethod) === didBase(principalId));
      if (!principalOk) {
        const errOut = { error: 'mandate_bad_signature', detail: 'Mandate signer does not match output_payload.principal.id (§22.1: the §16 signature MUST be verifiable against the principal identity).' };
        return toolDomainErrorResult('tool.mandate_error', errOut);
      }

      // §22.5(2) validity. The SPEC field is `output_payload.validity` (§22.1: "`validity`
      // (REQUIRED): `{ not_before, not_after }`, ISO 8601 instants. A run whose execution
      // instant is outside `[not_before, not_after]` MUST be rejected (§22.5)."). The previous
      // read of a top-level `mandate.validity_window` matched no SPEC field, so a spec-shaped
      // mandate skipped both time checks; no committed fixture or doc carries a mandate
      // `validity_window` (measured with git grep), so the legacy alias is dropped, not aliased.
      const validity = mandate?.output_payload?.validity;
      if (validity) {
        const now = Date.now();   // the run's execution instant
        const nb = validity.not_before ? new Date(validity.not_before).getTime() : null;
        const na = validity.not_after ? new Date(validity.not_after).getTime() : null;
        if (nb !== null && Number.isFinite(nb) && nb > now) {
          const errOut = { error: 'mandate_not_yet_valid', detail: 'Mandate not_before is in the future.', not_before: validity.not_before };
          return toolDomainErrorResult('tool.mandate_error', errOut);
        }
        if (na !== null && Number.isFinite(na) && na < now) {
          const errOut = { error: 'mandate_expired', detail: 'Mandate has expired.', not_after: validity.not_after };
          return toolDomainErrorResult('tool.mandate_error', errOut);
        }
      }

      // §22.5(3) scope: "verify the chain/nodes being run are within `scope`; outside →
      // `{ error: "mandate_out_of_scope" }`". §22.1 requires `scope` with `{ tool_ids, chains }`
      // and says "At least one of the two arrays MUST be non-empty" — so an ABSENT or EMPTY
      // array is the unconstrained dimension (the other one carries the authorization), and a
      // non-empty array is an allow-list.
      const mScope = mandate?.output_payload?.scope;
      const okChains = Array.isArray(mScope?.chains) ? mScope.chains : [];
      const okToolIds = Array.isArray(mScope?.tool_ids) ? mScope.tool_ids : [];
      if (okChains.length && !okChains.includes(chain)) {
        const errOut = { error: 'mandate_out_of_scope', detail: 'Chain "' + chain + '" is not in the mandate scope.chains allow-list.', chain, scope_chains: okChains };
        return toolDomainErrorResult('tool.mandate_error', errOut);
      }
      if (okToolIds.length) {
        const unauthorized = steps.filter((tid) => !okToolIds.includes(tid));
        if (unauthorized.length) {
          const errOut = { error: 'mandate_out_of_scope', detail: 'Chain steps outside the mandate scope.tool_ids allow-list: ' + unauthorized.join(', ') + '.', chain, unauthorized_tool_ids: unauthorized };
          return toolDomainErrorResult('tool.mandate_error', errOut);
        }
      }

      mandateHash = mandate.execution_hash ?? null;
    }

    // --- compute:"browser" — zero-egress delegation, no server compute ---
    if (effectiveCompute === 'browser') {
      const stepLinks = steps.map((tid, i) => {
        const node = cgById[tid];
        return { order: i + 1, tool_id: tid, mcp_name: node?.mcp_name ?? null, browser_url: node?.url ?? (BASE_URL + '/tools/' + tid + '.html') };
      });
      const out = {
        mode: 'browser_delegation', chain, compute_mode: 'browser',
        composer_url: chainMeta.composer_url ?? null,
        step_count: steps.length, steps: stepLinks,
        note: 'Zero-egress path: run these in order in the browser (or the live runner). No data is sent to the server. ' +
          'Each tool exports a Policy Mandate; thread each execution_hash into the next via parent_hashes, or use the composer page.',
        spec: 'ChainGraph Standard v0.4 §12 (browser dispatch)',
      };
      return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out };
    }

    // --- compute:"server"/"auto" — run each kernel-backed step, thread parent hashes ---
    // OCG §21: steps run in array order (linear fall-through) unless a step carries a
    // decision `gate` (§21.4) that routes control FORWARD (to a later step id or "end").
    // Steps jumped over get status "skipped_by_gate". A chain with no gate is pure linear
    // and its composite_execution_hash is UNCHANGED — every §21.4 composite key is
    // conditional-presence, emitted only when the chain defines >=1 gate. Mirrors
    // embed/runChain.mjs byte-for-byte (surface-parity gate).
    // Caller-supplied per-step inputs: refuse __proto__/constructor/prototype own keys up front.
    {
      const forbiddenKeyPath = findForbiddenKey(inputs);
      if (forbiddenKeyPath !== null) return ijsonErrorResult('run_chain inputs contain a forbidden key (__proto__/constructor/prototype) at ' + forbiddenKeyPath, 'run_chain inputs');
    }
    const chainSteps = chainMeta.steps ?? [];
    const hasGates = chainSteps.some((s) => s && s.gate);
    const idToIndex = {};
    chainSteps.forEach((s, i) => { idToIndex[gvStepId(s, i)] = i; });

    const results = new Array(chainSteps.length).fill(null);
    const decisions = [];
    const path_taken = [];
    // DECISIONTRAIL-1 — stable id for the gate rule (or mandatory default) that fired, derived
    // ONLY from the decision record run_chain already emits: "<step_id>#r<index>" for a matched
    // rule, "<step_id>#default" for the fall-through. Recomputable by any verifier holding the
    // hash-bound decisions[] — never a new source of truth.
    const trailRuleId = (dec) => dec.step_id + (dec.matched_rule_index === null ? '#default' : '#r' + dec.matched_rule_index);
    // §22.8.2(d): the open record attaches whenever a decision ROUTED to "escalate" — including
    // when the escalating step is the LAST step, where no step gets skipped_by_escalation. Inferring
    // escalation from the skipped statuses alone misses that case, so carry the decision itself.
    let escalatedByDecision = null;
    let prevHash = null, prevId = null;
    let idx = 0;
    while (idx < chainSteps.length) {
      const step = chainSteps[idx];
      const tid = steps[idx];
      const node = cgById[tid];
      let ranArtifact = null;
      if (!node) { results[idx] = { order: idx + 1, tool_id: tid, status: 'unknown_node' }; }
      else if (node.gpu) { results[idx] = { order: idx + 1, tool_id: tid, status: 'gpu_browser_only', browser_url: node.url }; }
      else {
        const kernel = getKernel(tid);
        if (!kernel) { results[idx] = { order: idx + 1, tool_id: tid, status: 'no_kernel_browser_only', browser_url: node.url }; }
        else {
          const callerPp = inputs?.[tid];
          const fixturePp = chainFixtures?.[chain]?.[tid];
          const basePp = callerPp ?? fixturePp ?? {};
          const inputs_source = callerPp !== undefined ? 'caller' : (fixturePp !== undefined ? 'fixture' : 'none');
          // §22.5 conditional-presence: fold mandate_hash into step pp only when a valid mandate governs the run.
          const pp = (hasMandate && mandateHash) ? { ...basePp, mandate_hash: mandateHash } : basePp;
          try {
            const now = new Date().toISOString();
            const invoked = await invokeKernel(kernel, pp, {
              now,
              parent_hashes: prevHash ? [prevHash] : [],
              parent_tool_ids: prevId ? [prevId] : [],
              chain_depth: idx,
            });
            if (invoked.refused) {
              // Junk input: the kernel was never called. Distinct from a missing field, which
              // still throws below and stays input_required. No artifact -> no gate, no hash.
              results[idx] = { order: idx + 1, tool_id: tid, status: 'refused_input', inputs_source, hash_refusal: invoked.hash_refusal };
              idx++;
              continue;
            }
            const artifact = invoked;
            // §17 build_identity (advisory — which SOURCE ran; hash-excluded). Mirror Mode 4.
            const srcImg = Array.isArray(node.compute_images) && node.compute_images.find((im) => im.system === 'sha256-source');
            if (srcImg && srcImg.image_id) {
              artifact.audit_signature = { ...(artifact.audit_signature || {}), build_identity: {
                kernel_digest: srcImg.image_id,
                buildType: 'https://ainumbers.co/chaingraph/context/v0.2#WebCryptoSHA256',
                source_ref: 'kernels/' + node.tool_id + '.kernel.mjs',
              } };
            }
            // §18 compute_proof — attach iff the receipt is about THIS exact output (hash-excluded). Mirror Mode 4.
            // compute_proof_ready/deferred_reason are DERIVED here, never trusted from the kernel's static
            // literal (PROOFREADY-WORKER-DERIVE-1) -- the kernel literal cannot know whether a proof will
            // actually attach for a given input's output_payload. A node with no compute_proof at all keeps
            // whatever the kernel emitted (the genuinely-unprovable bucket; not this row's concern).
            if (node.compute_proof && node.compute_proof.journal) {
              if (jcsStringify((node.compute_proof.journal.output)) === jcsStringify((artifact.output_payload))) {
                artifact.audit_signature = { ...(artifact.audit_signature || {}), compute_proof: node.compute_proof };
                artifact.compute_proof_ready = 'ready';
                delete artifact.deferred_reason;
              } else {
                artifact.compute_proof_ready = 'deferred';
                artifact.deferred_reason = 'a compute_proof exists for this kernel but its journal.output does not match this input\'s output_payload -- the receipt attests a different output';
              }
            }
            results[idx] = { order: idx + 1, tool_id: tid, status: 'ok', inputs_source, mandate_type: artifact.mandate_type, execution_hash: artifact.execution_hash, artifact };
            prevHash = artifact.execution_hash; prevId = tid;
            ranArtifact = artifact;
          } catch (err) {
            results[idx] = { order: idx + 1, tool_id: tid, status: 'input_required', inputs_source, error: String(err?.message ?? err),
              hint: 'Supply inputs["' + tid + '"] (field names per the node manifest / build_chaingraph).' };
          }
        }
      }
      if (results[idx].status === 'ok') path_taken.push(gvStepId(step, idx));
      // §21.4 decision gate — evaluate ONLY when the step produced output; route forward.
      if (hasGates && step && step.gate && ranArtifact) {
        const dec = { step_id: gvStepId(step, idx), ...gvEvaluateGate(step.gate, ranArtifact.output_payload) };
        decisions.push(dec);
        // §22.8.1: use isEscalationTarget/isTerminalTarget — never compare to the literal.
        if (isEscalationTarget(dec.next)) {
          // §22.8.2: HALT — mark all not-yet-run steps skipped_by_escalation (DISTINCT from skipped_by_gate).
          for (let j = idx + 1; j < chainSteps.length; j++) {
            if (results[j] === null) results[j] = { order: j + 1, tool_id: steps[j], status: 'skipped_by_escalation', decided_by: dec.step_id, gate_rule_id: trailRuleId(dec) }; // DECISIONTRAIL-1: attribution captured at mark time
          }
          escalatedByDecision = dec; // the decision that routed to "escalate" (§22.8.3 `decision`)
          idx = chainSteps.length; // halt
          continue;
        }
        let target;
        if (isTerminalTarget(dec.next)) target = chainSteps.length;
        else { target = idToIndex[dec.next]; if (target === undefined || target <= idx) target = idx + 1; }
        for (let j = idx + 1; j < target && j < chainSteps.length; j++) {
          if (results[j] === null) results[j] = { order: j + 1, tool_id: steps[j], status: 'skipped_by_gate', decided_by: dec.step_id, gate_rule_id: trailRuleId(dec) }; // DECISIONTRAIL-1: attribution captured at mark time
        }
        idx = target;
        continue;
      }
      idx++;
    }
    const resultsList = results.filter((r) => r !== null);
    // §22.8.2: escalation is a property of the DECISION (`next === "escalate"`), not of the skipped
    // statuses it happens to produce. skipped_by_escalation stays the per-step marker.
    const escalated = escalatedByDecision !== null || resultsList.some((r) => r.status === 'skipped_by_escalation');

    const ran = resultsList.filter((r) => r.status === 'ok');
    // Composite artifact over the REAL step outputs. Deterministic preimage: only mandate_type +
    // output_payload per step (per-step timestamps/mandate_ids excluded), so the composite hash is reproducible.
    const composite_policy = {
      compute_mode: 'server',
      chain,
      chain_title: chainMeta.title ?? chain,
      step_count: ran.length,
      step_tool_ids: ran.map((r) => r.tool_id),
    };
    const composite_output = {
      chain,
      steps: ran.map((r) => ({ tool_id: r.tool_id, mandate_type: r.mandate_type, execution_hash: r.execution_hash, output_payload: r.artifact.output_payload })),
    };
    // §22.5 conditional-presence: mandate_hash enters the preimage ONLY when a mandate governed this run,
    // so every no-mandate run's composite_execution_hash stays frozen (linear-hash-freeze invariant).
    if (hasMandate && mandateHash) {
      composite_policy.mandate_hash = mandateHash;
    }
    // §21.4 conditional-presence: gate metadata enters the preimage ONLY for chains that
    // define >=1 gate, so every linear chain's composite_execution_hash stays frozen.
    if (hasGates) {
      composite_policy.route_plan_digest = await cgSha256Hex(chainSteps);
      composite_output.decisions = decisions;
      composite_output.path_taken = path_taken;
    }
    // composite_execution_hash: over RAN steps only (§22.8.2 — escalation_record is hash-excluded adjacent metadata).
    // I-JSON gate before the composite digest. Kernel-produced payloads already pass (every kernel
    // hashes through the same SSOT, which asserts first), so this can only fire on a genuinely
    // non-canonicalizable composite — and then the chain result carries a structured error, never a
    // composite_execution_hash that two different runs could share.
    const compositeIjsonBad = ran.length
      ? ijsonViolation({ policy_parameters: composite_policy, output_payload: composite_output })
      : null;
    if (compositeIjsonBad) return ijsonErrorResult(compositeIjsonBad, 'run_chain composite_policy + composite_output (OCG §22)');
    const composite_hash = ran.length ? await sharedExecutionHash(composite_policy, composite_output) : null;
    const hash_valid = composite_hash ? (await sharedExecutionHash(composite_policy, composite_output)) === composite_hash : null;

    // DECISIONTRAIL-1 — per-step decision reason codes (deterministic rescope: runs have NO model
    // choice, so a step's "why" is route/gate/escalation rationale, not model intent). One entry
    // per considered step, derived ONLY from state this run already carries (the per-step results
    // statuses plus the hash-bound decisions[] via trailRuleId) — recomputable by any verifier,
    // no wall clock, no randomness. Closed reason_code enum:
    //   ran                    — step executed; no decision consumed its output
    //   gate_routed            — step executed; a §21.4 gate decision routed control (gate_rule_id, next)
    //   skipped_by_gate        — bypassed by an earlier gate decision (gate_rule_id + decided_by)
    //   skipped_by_escalation  — bypassed by an earlier "escalate" decision (gate_rule_id + decided_by)
    //   input_required         — kernel needed inputs the caller omitted (input_required_cause)
    //   unknown_node / gpu_browser_only / no_kernel_browser_only — not server-runnable (the status itself)
    //
    // PREIMAGE BOUNDARY (W0-WORKERHEALTH-1 standing warning: reason codes are ADDITIVE metadata and
    // MUST live outside the execution_hash preimage): they ride the SAME hash-excluded adjacent-
    // metadata posture as step_compliance_flags / non_live_steps / escalation_record — built AFTER
    // composite_hash/hash_valid and attached to composite_output afterwards, so no preimage byte
    // moves and every composite_execution_hash stays frozen (linear-hash-freeze goldens included).
    // scripts/gate-decision-trail-boundary.mjs proves this STRUCTURALLY (re-hashing the payload
    // without the member reproduces the published hash; leaving it in does not — mutation control).
    // Conditional presence keeps the member absent (not []) on plain all-ok linear runs, which have
    // no decision content to explain.
    const decisionByStepId = new Map(decisions.map((d) => [d.step_id, d]));
    const decision_trail = resultsList.map((r) => {
      const base = { order: r.order, tool_id: r.tool_id, status: r.status };
      if (r.status === 'ok') {
        const d = decisionByStepId.get(gvStepId(chainSteps[r.order - 1], r.order - 1));
        if (!d) return { ...base, reason_code: 'ran' };
        return { ...base, reason_code: 'gate_routed', gate_rule_id: trailRuleId(d), next: d.next };
      }
      if (r.status === 'input_required') {
        return { ...base, reason_code: 'input_required', input_required_cause: r.error ?? 'kernel rejected the supplied policy_parameters' };
      }
      if (r.status === 'skipped_by_gate' || r.status === 'skipped_by_escalation') {
        return {
          ...base, reason_code: r.status,
          ...(r.gate_rule_id ? { gate_rule_id: r.gate_rule_id } : {}),
          ...(r.decided_by ? { decided_by: r.decided_by } : {}),
        };
      }
      return { ...base, reason_code: r.status }; // unknown_node / gpu_browser_only / no_kernel_browser_only
    });
    const hasDecisionContent = decisions.length > 0 || resultsList.some((r) => r.status !== 'ok');
    if (hasDecisionContent) {
      composite_output.decision_trail = decision_trail; // adjacent metadata — added after hash
    }
    // RUN-1-1 (IDEMPOTENCY-ECHO-1) — stable client-dedupe echo, response metadata ONLY (docs/IDEMPOTENCY.md).
    // input_hash is the §PPH-1 JCS-SHA-256 (policyParametersHash, same SSOT canonicalizer as the
    // execution hash) over the EFFECTIVE run inputs — the exact determinism preimage of this call:
    //   { chain, compute:'server', steps:[{tool_id, policy_parameters}...], mandate_hash? }
    // where each policy_parameters resolves with the SAME `??` chain the kernel dispatch below uses
    // (caller -> fixture -> {}), so "omitted" and "explicitly fixture-equal" hash identically.
    // mandate_hash is conditional-presence exactly like composite_policy's (a no-mandate run's
    // input_hash is frozen). escalation_transport is deliberately EXCLUDED: it changes only the
    // §22.8 transport of an escalation response, never the artifacts a retry would re-derive.
    // The echo rides on `out` (never composite_policy/composite_output), so no preimage byte moves
    // and every composite_execution_hash stays byte-identical — the linear-hash-freeze goldens
    // included. Non-I-JSON input has no canonical form to hash (same §6 posture as the composite):
    // input_hash stays null with a note instead of an unstable digest.
    const run_input_preimage = {
      chain,
      compute: 'server',
      steps: chainSteps.map((s, i) => ({
        tool_id: steps[i],
        policy_parameters: inputs?.[steps[i]] ?? chainFixtures?.[chain]?.[steps[i]] ?? {},
      })),
    };
    if (hasMandate && mandateHash) run_input_preimage.mandate_hash = mandateHash;
    const inputIjsonBad = ijsonViolation(run_input_preimage);
    // A refused step's junk input can still sit in `inputs`; assertIJson() does not reject a
    // BigInt (jcsStringify does), so the advisory dedupe hash needs the same safe state as an
    // I-JSON violation: null plus the note below, never a thrown error or an unstable digest.
    let input_hash = null;
    if (!inputIjsonBad) {
      try { input_hash = await sharedPolicyParametersHash(run_input_preimage); }
      catch { input_hash = null; }
    }
    const dedupe_echo = {
      input_hash,
      composite_execution_hash: composite_hash,
      ...(input_hash === null ? { input_hash_note: 'input is not I-JSON: it has no stable canonical form to hash (RFC 8785 §3.2.2.3 posture, same as the execution hash)' } : {}),
    };

    // FB-01 (COMPOSITE-FLAG-AGGREGATE-1) — child compliance_flags carried into the composite as
    // HASH-EXCLUDED ADJACENT METADATA, on the escalation_record posture directly below: everything
    // here is computed AFTER composite_hash/hash_valid and attached to composite_output afterwards,
    // so no preimage byte moves and every composite_execution_hash stays frozen.
    // Before this, the composite stamped a hardcoded `compliance_flags: []` over children that may
    // have raised flags — an affirmative all-clear the run never earned (SPEC §27.10 honesty).
    const step_compliance_flags = ran
      .map((r) => ({
        order: r.order,
        tool_id: r.tool_id,
        compliance_flags: Array.isArray(r.artifact?.compliance_flags) ? r.artifact.compliance_flags : [],
      }))
      .filter((s) => s.compliance_flags.length > 0);
    // Composite-level roll-up: deduped, sorted union of the RAN steps' flags. Empty ONLY when the
    // children really carried none — derived, never asserted.
    const aggregated_compliance_flags = [...new Set(step_compliance_flags.flatMap((s) => s.compliance_flags))].sort();
    // Conditional presence keeps the member absent (not `[]`) on flag-free runs.
    if (step_compliance_flags.length) {
      composite_output.step_compliance_flags = step_compliance_flags; // adjacent metadata — added after hash
    }

    // RUNCHAIN-LIVE-NARROW-1 — non-live step disclosure, the execution-side residual of
    // WORKER-CHAIN-LIVE-FILTER-1 (#287). That row narrowed the DISCOVERY surface: find_chain
    // withholds a chain any of whose steps resolves to a node whose status is not "live".
    // Execution was deliberately left unnarrowed — and also unmarked, which is the defect.
    // An agent that holds the chain name by any other route (build_workflow_links, a cached
    // index, a node page, a hard-coded recipe) still runs it, and every step comes back
    // status:"ok" with no hint that the catalog calls that node `deprecated`.
    //
    // We do NOT refuse. The kernel is present, the compute is deterministic, and the output
    // is honest arithmetic; refusing would delete working compute and move nothing toward
    // truth, while breaking a chain that verifies today. What was missing is the DISCLOSURE,
    // so this adds exactly that and nothing else.
    //
    // HASH-EXCLUDED ADJACENT METADATA, on the step_compliance_flags posture directly above:
    // derived AFTER composite_hash/hash_valid and attached to composite_output afterwards, so
    // no preimage byte moves and every composite_execution_hash stays byte-identical — the
    // linear-hash-freeze goldens included. Conditional presence keeps the member absent (not
    // []) on the all-live runs that are every chain but this class.
    const non_live_steps = resultsList
      .map((r) => ({ order: r.order, tool_id: r.tool_id, node: cgById[r.tool_id] }))
      .filter((x) => x.node && x.node.status !== 'live')
      .map((x) => ({ order: x.order, tool_id: x.tool_id, node_status: x.node.status ?? null, browser_url: x.node.url ?? null }));
    if (non_live_steps.length) {
      composite_output.non_live_steps = non_live_steps; // adjacent metadata — added after hash
    }

    // §22.8.3 open escalation record — built AFTER composite_hash (and hash_valid) so opened_at/record_hash
    // never enter the preimage. Attached to composite_output as adjacent metadata (like §20 anchor_bindings).
    let escalation_record = null;
    if (escalated) {
      const triggeringDec = escalatedByDecision ?? decisions[decisions.length - 1]; // the decision that routed to "escalate"
      const halted_steps = resultsList.filter((r) => r.status === 'skipped_by_escalation').map((r) => gvStepId(chainSteps[r.order - 1], r.order - 1));
      // record_hash preimage: { mandate_hash?, decision, halted_steps } — opened_at EXCLUDED (§22.8.3).
      const recordPreimage = Object.assign(
        {},
        (hasMandate && mandateHash) ? { mandate_hash: mandateHash } : {},
        { decision: triggeringDec, halted_steps }
      );
      const record_hash = await cgSha256Hex(recordPreimage);
      escalation_record = {
        ...(hasMandate && mandateHash ? { mandate_hash: mandateHash } : {}),
        decision: triggeringDec,
        halted_steps,
        opened_at: new Date().toISOString(), // wall-clock, hash-EXCLUDED
        record_hash,
      };
      composite_output.escalation_record = escalation_record; // adjacent metadata — added after hash
    }

    const composite_artifact = ran.length ? {
      '@context': 'https://ainumbers.co/chaingraph/context/v0.3/context.jsonld',
      chaingraph_version: '0.4.0',
      compute_mode: 'server',
      mandate_type: 'compliance_mandate',
      tool_id: 'chaingraph/chains/' + chain,
      tool_version: '1.0.0',
      generated_at: new Date().toISOString(),
      execution_hash: composite_hash,
      chain: {
        parent_hashes: ran.map((r) => r.execution_hash),
        parent_tool_ids: ran.map((r) => r.tool_id),
        chain_depth: ran.length,
      },
      policy_parameters: composite_policy,
      output_payload: composite_output,
      // Derived union of the RAN steps' flags — hash-excluded (never in the §4 preimage, which is
      // policy_parameters + output_payload only). NOT a hardcoded all-clear.
      compliance_flags: aggregated_compliance_flags,
      audit_signature: { server_side_executed: true, zero_pii_verified: true, deterministic_run: true },
    } : null;

    const out = {
      mode: 'server_run_chain', chain, compute_mode: 'server',
      step_count: chainSteps.length,
      steps_ran: ran.length,
      // FB-04 (COMPOSITE-FLAG-AGGREGATE-1): per-step compliance_flags on the response. Response-only
      // field, zero preimage impact — an MCP agent previously had NO path to any step's caveats.
      // null (not []) for steps that never produced an artifact, so "no flags" and "never ran" differ.
      steps: resultsList.map((r) => ({ order: r.order, tool_id: r.tool_id, status: r.status, inputs_source: r.inputs_source ?? null, execution_hash: r.execution_hash ?? null, compliance_flags: Array.isArray(r.artifact?.compliance_flags) ? r.artifact.compliance_flags : null, error: r.error ?? null, hint: r.hint ?? null, ...(r.hash_refusal ? { hash_refusal: r.hash_refusal } : {}) })),
      composite_execution_hash: composite_hash,
      // RUN-1-1 IDEMPOTENCY-ECHO-1 — stable client-dedupe echo (see the block above; docs/IDEMPOTENCY.md).
      // Response-only: identical effective inputs repeat input_hash AND composite_execution_hash
      // byte-for-byte on every retry, so a client may skip an exact re-run (idempotentHint).
      dedupe: dedupe_echo,
      hash_valid,
      composite_artifact,
      note: escalated
        ? 'Escalated (OCG §22.8). Chain halted; human review required. See escalation_record for the open record and record_hash for the closure target.'
        : !hasGates && ran.length === chainSteps.length
          ? 'All steps ran server-side. composite_execution_hash anchors the chain; verify with verify_execution_hash. Per-step artifacts in composite_artifact.output_payload.steps; per-step caveats in steps[].compliance_flags (also rolled up, hash-excluded, on composite_artifact.compliance_flags).'
          : hasGates
            ? 'Gated chain (OCG §21.4). Decision gates routed control; see decisions[] and path_taken[]. Steps marked "skipped_by_gate" were bypassed by a gate. composite_execution_hash binds the route_plan_digest + decisions. Per-step reason codes (gate rule id / escalation / input_required cause) are in decision_trail — hash-excluded adjacent metadata.'
            : 'Some steps did not run (see per-step status). Supply inputs[tool_id] for "input_required" steps, or call with compute:"browser" for browser-only steps.',
      spec: hasGates ? 'OpenChainGraph Standard v0.8 §21 Chain Execution (decision gates)' : 'ChainGraph Standard v0.4 §12 Compute Binding (chain-level)',
    };
    if (hasGates) { out.route_plan_digest = composite_policy.route_plan_digest; out.decisions = decisions; out.path_taken = path_taken; }
    // DECISIONTRAIL-1 — response mirror of the adjacent-metadata member. Response-only, zero
    // preimage impact: an MCP agent reads the per-step reasons without opening the composite
    // artifact, exactly the FB-04 posture (steps[].compliance_flags).
    if (hasDecisionContent) out.decision_trail = decision_trail;
    if (escalation_record) out.escalation_record = escalation_record;
    // RUNCHAIN-LIVE-NARROW-1 — surface the disclosure on the RESPONSE too, and say it in the note.
    // Response metadata only; no artifact field moves, no hash changes. Without this an agent has to
    // read composite_artifact.output_payload to learn a step is departed, which is precisely the
    // reading it will not do.
    if (non_live_steps.length) {
      out.non_live_steps = non_live_steps;
      out.note = 'NON-LIVE STEP(S): ' +
        non_live_steps.map((s) => 'step' + s.order + ' ' + s.tool_id + ' (status:' + s.node_status + ')').join(', ') +
        '. This chain is withheld from find_chain for exactly that reason (WORKER-CHAIN-LIVE-FILTER-1); ' +
        'it still executes and the run above is real and deterministic, but that step is not a live catalog ' +
        'tool and its MCP tool name is registered nowhere on /mcp. Treat the result as decision support over ' +
        'a departed tool, not as a callable-tool receipt. ' + out.note;
    }
    // ledger_url — response metadata only; never inside any artifact preimage
    if (composite_artifact) {
      const db = await fragmentLink(composite_artifact);
      if (db.ledger_url) out.ledger_url = db.ledger_url;
      else out.ledger_url_note = db.ledger_url_note;
    }

    // -----------------------------------------------------------------------
    // §22.8 escalation TRANSPORT (MCP-728 §T3). §22.8.5 leaves it transport-agnostic;
    // this is the binding. Decision 2 (2026-07-09): the NON-BLOCKING resolve handle is
    // the DEFAULT and `input_required` is opt-in — an agent cannot produce a passkey
    // inline (human device, async), and management-by-exception ends the agent's job at
    // escalation, so run_chain never blocks unless the caller asks for it.
    // Everything below is response metadata: no artifact field moves, no hash changes.
    // -----------------------------------------------------------------------
    let otelResourceLink = null; // MCP-OTEL-LINK-1 — set below when the composite artifact exists
    if (escalation_record) {
      out.status = 'escalated';
      out.escalation_resolve = {
        record_hash: escalation_record.record_hash,
        closure_shape: 'OCG SPEC.md §22.8.4 closure { record_hash, decision, anchor, envelope }',
        sign_with: { endpoint: ANCHOR_MCP_URL, tool: 'create_signature_envelope', payload: escalation_record.record_hash },
        verify_with: { endpoint: ANCHOR_MCP_URL, tool: 'verify_escalation_closure' },
        ledger_url: out.ledger_url ?? null,
        transport: 'resolve_handle',
        note: 'Non-blocking. The run COMPLETED with status "escalated"; the open record is queued for human review and closes out of band. Passkey-sign record_hash with create_signature_envelope, then close with verify_escalation_closure.',
      };

      const wantsInputRequired = (escalation_transport ?? 'resolve_handle') === 'input_required';
      if (wantsInputRequired && mrtr) {
        // Bind the state to the originating request (spec item 5): method + digest of the
        // arguments AS RECEIVED, which is exactly what a conformant client echoes on retry.
        const binding = await mrtrRequestBinding('run_chain', mrtr.args);
        const buildInputRequired = async (why) => {
          const sealed = await mrtrSeal(mrtr.env, {
            v: 1,
            record_hash: escalation_record.record_hash,
            chain,
            sub: mrtr.principal,
            m: binding.m,
            d: binding.d,
            exp: Date.now() + MRTR_STATE_TTL_MS,
          });
          // MUST NOT send an inputRequests entry for a capability the client did not declare
          // (spec item 7) — passkey approval is an elicitation, so without the elicitation
          // capability we send requestState alone, which item 6 permits.
          const canElicit = mrtr.clientCaps?.elicitation != null;
          const payload = { requestState: sealed.requestState };
          if (canElicit) {
            payload.inputRequests = {
              escalation_closure: {
                method: 'elicitation/create',
                params: {
                  mode: 'form',
                  message: 'Chain "' + chain + '" escalated (OCG §22.8). A human approver must passkey-sign escalation record ' +
                    escalation_record.record_hash + ' with create_signature_envelope on ' + ANCHOR_MCP_URL +
                    ', then supply the §22.8.4 closure to resolve it.',
                  requestedSchema: {
                    type: 'object',
                    properties: {
                      record_hash: { type: 'string', description: 'The §22.8.3 escalation-record hash the closure signs (64 hex).' },
                      decision: { type: 'string', enum: ['approve', 'reject'], description: 'The approver decision.' },
                      envelope: { type: 'string', description: 'JSON of the Anchorproof signature envelope whose signed payload IS record_hash.' },
                      anchor: { type: 'string', description: 'JSON of the §20 anchor binding produced by the envelope (optional).' },
                    },
                    required: ['record_hash', 'decision', 'envelope'],
                  },
                },
              },
            };
          }
          out.escalation_resolve.transport = 'input_required';
          out.escalation_resolve.state_key = sealed.durable ? 'configured_secret' : 'ephemeral_isolate_key';
          if (!sealed.durable) {
            out.escalation_resolve.state_key_note = 'MRTR_STATE_KEY is not configured, so requestState is sealed with a per-isolate ephemeral key: integrity holds, but a retry served by a different isolate fails verification and is answered with a fresh InputRequiredResult. Configure the secret for cross-isolate durability.';
          }
          if (why) out.escalation_resolve.reissued_because = why;
          out._mrtr = payload; // consumed and stripped by the /mcp response post-processor
        };

        if (mrtr.requestState) {
          // RETRY leg. requestState is attacker-controlled: verify integrity, expiry, principal
          // and request binding BEFORE it influences anything.
          const opened = await mrtrOpen(mrtr.env, mrtr.requestState, { principal: mrtr.principal, binding });
          if (!opened.ok) {
            // Spec Error Handling: prefer a fresh InputRequiredResult over an error.
            await buildInputRequired('requestState rejected: ' + opened.reason);
          } else {
            // The §22.8.3 hash binding — the load-bearing check. The record hash carried in the
            // protected state MUST equal the hash recomputed from THIS run's open record.
            const state_hash_matches = opened.payload.record_hash === escalation_record.record_hash;
            const raw = mrtr.inputResponses?.escalation_closure;
            const supplied = raw?.content ?? raw?.structuredContent ?? null;
            const parseMaybe = (v) => { if (v == null) return null; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch (_) { return null; } };
            const closure = supplied ? {
              record_hash: supplied.record_hash,
              decision: supplied.decision,
              envelope: parseMaybe(supplied.envelope),
              ...(supplied.anchor != null ? { anchor: parseMaybe(supplied.anchor) } : {}),
            } : null;
            if (!state_hash_matches) {
              out.escalation_resolve.transport = 'input_required';
              out.escalation_resolve.resolution = {
                resolved: false, reason: 'state_record_hash_mismatch',
                state_record_hash: opened.payload.record_hash,
                live_record_hash: escalation_record.record_hash,
                detail: 'The integrity-protected requestState references a different §22.8.3 record than this run reproduced. Nothing was resolved.',
              };
            } else if (!closure || !closure.envelope) {
              await buildInputRequired('closure missing or unparseable in inputResponses');
            } else if (closure.record_hash !== escalation_record.record_hash) {
              out.escalation_resolve.transport = 'input_required';
              out.escalation_resolve.resolution = {
                resolved: false, reason: 'closure_record_hash_mismatch',
                closure_record_hash: closure.record_hash ?? null,
                live_record_hash: escalation_record.record_hash,
                state_record_hash_matched: true,
                detail: 'The closure binds a different record hash (§22.8.4: the binding is hash equality, nothing softer).',
              };
            } else {
              // Hashes agree three ways (state, closure, live recompute). Resolution itself is the
              // shipped ML-2 closure check on the anchor worker — never re-implemented here.
              const verdict = await verifyClosureViaAnchor(escalation_record, closure);
              out.escalation_resolve.transport = 'input_required';
              out.escalation_resolve.resolution = {
                resolved: verdict.valid === true,
                state_record_hash_matched: true,
                closure_record_hash_matched: true,
                record_hash: escalation_record.record_hash,
                approver_decision: closure.decision ?? null,
                closure_verification: verdict,
                verified_by: { endpoint: ANCHOR_MCP_URL, tool: 'verify_escalation_closure' },
              };
            }
          }
        } else {
          await buildInputRequired(null); // FIRST leg — ask for the closure
        }
      } else if (wantsInputRequired && !mrtr) {
        out.escalation_resolve.note = 'escalation_transport "input_required" needs the MRTR request context (a tools/call over /mcp). Returned the non-blocking resolve handle instead.';
      }
    }
    // When out._mrtr is set the /mcp post-processor replaces this whole result with the
    // SEP-2322 InputRequiredResult; the text block below is only what would surface if it
    // somehow reached a caller unprocessed.

    // MCP-OTEL-LINK-1 — expose the existing OTel GenAI span tree of THIS run as a resource_link.
    // The span document is derived from the result we are already returning (chainRunToOtlpTrace:
    // one execute_tool span per status:"ok" step — input_required/skipped steps produce NO span —
    // under an invoke_agent parent carrying the composite hash and chain name). Response metadata
    // only: no artifact field moves, no hash changes. A data: URI serves the document on request —
    // no new route, no storage, no outbound push.
    if (composite_artifact) {
      const stepMeta = {};
      for (const r of ran) {
        const kd = r.artifact?.audit_signature?.build_identity?.kernel_digest;
        if (kd) stepMeta[r.tool_id] = { kernel_digest: kd };
      }
      // TRACEPARENT-BINDING-1 — bind the CALLER's W3C trace context. MCP spec 2026-07-28 reserves
      // traceparent / tracestate / baggage in `params._meta` for OpenTelemetry compatibility; when
      // the tools/call carried a VALID traceparent, the span document is emitted under the caller's
      // trace id (the invoke_agent span joins the caller's trace instead of minting an estate-local
      // one) and the parsed ids + tracestate/baggage are echoed as response metadata next to the
      // existing resource_link. Absent or malformed ⇒ byte-for-byte today's behavior: no error, no
      // new field, fresh random trace id. Response metadata only — never inside policy_parameters
      // or output_payload, so execution_hash cannot move (asserted by traceparent-binding.test.mjs).
      const callerTrace = parseW3cTraceparent(requestMeta?.traceparent);
      const otelDoc = chainRunToOtlpTrace(out, {
        service: 'ainumbers-chaingraph-worker',
        compositeExecutionHash: composite_hash,
        stepMeta,
        ...(callerTrace ? { parentTraceContext: callerTrace } : {}),
      });
      // encodeURIComponent + unescape gives a Latin-1 string safe for btoa (same posture as line ~683)
      const otelUri = 'data:application/json;base64,' +
        btoa(unescape(encodeURIComponent(JSON.stringify(otelDoc))));
      out.otel_span_link = otelUri; // response metadata mirror of the resource_link block
      if (callerTrace) {
        out.trace_context = {
          trace_id: callerTrace.traceId, // equals every span's traceId in the doc above
          parent_span_id: callerTrace.spanId, // the caller's W3C span (external parent; not written as the root span's parentSpanId — that would be a dangling-parent lint finding)
          ...(typeof requestMeta.tracestate === 'string' && requestMeta.tracestate ? { tracestate: requestMeta.tracestate } : {}),
          ...(typeof requestMeta.baggage === 'string' && requestMeta.baggage ? { baggage: requestMeta.baggage } : {}),
        };
      }
      otelResourceLink = { type: 'resource_link', name: `otel-spans-${chain}.json`, uri: otelUri, mimeType: 'application/json' };
    }

    const runChainContent = [{ type: 'text', text: JSON.stringify(out, null, 2) }];
    if (otelResourceLink) runChainContent.push(otelResourceLink);
    return { content: runChainContent, structuredContent: out };
  }; // ← end executeChainRun (was the run_chain callback body, moved verbatim — RUN-2-1)

  // -------------------------------------------------------------------------
  // run_chain_batch — RUN-2-1 (IMPL-PLAN-P0P1 §4 C2; absorbs COSTPREFLIGHT-1).
  // Batch semantics (one handle, per-row terminal states, pre-flight estimate)
  // inspired by GREP AI (Parcha Labs — https://grep.ai); caps are OURS, measured.
  // mode:"estimate" shipped FIRST: validates every row (chain exists, step counts,
  // per-step compute feasibility, gate preview, inputs coverage) WITHOUT executing
  // a single kernel — the CPU-light pre-flight for a planned batch (COSTPREFLIGHT-1).
  // mode:"run" executes each row through executeChainRun — the SAME engine as
  // run_chain — and reports a PER-ROW terminal status ('completed' | 'input_required'
  // | 'escalated' | 'partial' | 'error' | 'unknown_chain' | 'no_steps'): one row's
  // failure never fails another, and all rows' results ride the ONE response.
  //
  // Caps are OURS, measured LIVE on the deployed free-plan endpoint
  // (https://mcp.ainumbers.co/mcp, 2026-09-22T03:0xZ, probe kept tiny per the row's
  // back-off rule): an N-step fixture-backed chain via run_chain shares ONE
  // invocation CPU budget across N kernel builds — the same bound an N-row batch
  // hits. Chains of 1, 2, 3, 4, 5, 6 and 11 steps ALL completed green in one
  // invocation (worst case 416 ms / 138 KB response; every probe HTTP 200 with a
  // full composite_execution_hash; no error -> no back-off needed, and the probe
  // deliberately stopped there rather than hunting the wall). Measured caps:
  //   RUN_CHAIN_BATCH_MAX_ROWS = 8            — single-digit rows; each row returns
  //                                             its full composite artifact.
  //   RUN_CHAIN_BATCH_MAX_TOTAL_STEPS = 11    — the largest server-kernel-step count
  //                                             MEASURED completing in one invocation.
  //                                             A bound from evidence, NOT a claim
  //                                             about where the wall actually is.
  // These are measured caps, not copied concurrency defaults. JSON-RPC-level
  // batching stays REFUSED (-32600): this is ONE tools/call, not a batched
  // JSON-RPC array.
  //
  // Retry semantics: a client retry re-runs the WHOLE batch. Safe because every
  // chain is deterministic — same inputs -> same per-step outputs, same
  // composite_execution_hash (wall-clock envelope fields like generated_at differ;
  // nothing hashed does). See docs/client-fan-out-patterns.md for the blessed
  // sequential-calls pattern beyond the cap. Mandates and input_required
  // escalation are NOT accepted on batch rows (keeps the sync path CPU-bounded);
  // an escalated row always carries the non-blocking resolve_handle record.
  // -------------------------------------------------------------------------
  const RUN_CHAIN_BATCH_MAX_TOTAL_STEPS = 11;
  server.registerTool('run_chain_batch', {
    title: 'Run or estimate several ChainGraph chains in one call',
    description:
      'Batch over named chains in ONE round-trip with a PER-ROW terminal status — one row\'s failure never fails ' +
      'another, and every row\'s result rides the single response. mode:"run" (default) executes each row through the ' +
      'same engine as run_chain (composite artifact + execution_hash per row, deterministic); mode:"estimate" validates ' +
      'every row (chain exists, step counts, compute feasibility, inputs coverage, OCG §21.4 gate rule previews) WITHOUT ' +
      'executing anything. Capped at ' + RUN_CHAIN_BATCH_MAX_ROWS + ' rows and ' + RUN_CHAIN_BATCH_MAX_TOTAL_STEPS + ' total server-kernel steps per batch — ' +
      'caps MEASURED live on the deployed free-plan endpoint, where N kernel builds in one invocation share one CPU ' +
      'budget (an 11-step chain: green at 416 ms). Beyond the cap, use sequential run_chain calls — each call gets its ' +
      'own CPU budget (the blessed fan-out pattern on this tier; docs/client-fan-out-patterns.md). Retry = re-run the ' +
      'WHOLE batch: safe, because determinism reproduces byte-identical execution hashes. Mandates and input_required ' +
      'escalation are not accepted on batch rows; escalated rows carry the non-blocking resolve_handle record. ' +
      'Zero PII, zero payload logging.',
    inputSchema: {
      mode: z.enum(['estimate', 'run']).optional()
        .describe('"run" (default) executes every row server-side through the same engine as run_chain; "estimate" validates all rows and previews gates without executing anything.'),
      rows: z.array(z.object({
        chain: z.string().describe('Chain name for this row, e.g. "agent-commerce-conformance". List names with find_chain or build_workflow_links.'),
        inputs: z.record(z.record(z.any())).optional()
          .describe('Map of step tool_id -> policy_parameters for THIS row (same shape as run_chain inputs). Omitted steps run with fixture defaults; kernels needing required fields come back status "input_required", never failed silently.'),
      })).min(1).max(RUN_CHAIN_BATCH_MAX_ROWS)
        .describe('1-' + RUN_CHAIN_BATCH_MAX_ROWS + ' rows, one chain per row. The cap keeps the synchronous response bounded and inside the free-plan CPU budget measured live; for larger fan-out use sequential run_chain calls (docs/client-fan-out-patterns.md).'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ mode, rows }) => {
    const effectiveMode = mode ?? 'run';

    // Shared CPU-light validation (pure lookups over already-loaded data — no kernel runs).
    const validated = rows.map((row, i) => {
      const idx = i + 1;
      const chainMeta = namedChains[row.chain];
      if (!chainMeta) return { index: idx, chain: row.chain, status: 'unknown_chain', hint: 'List chains with find_chain or build_workflow_links.' };
      const chainSteps = chainMeta.steps ?? [];
      if (!chainSteps.length) return { index: idx, chain: row.chain, status: 'no_steps' };
      return { index: idx, chain: row.chain, chainMeta, chainSteps, row };
    });
    const serverStepsOf = (chain, chainSteps) => (chainSteps ?? []).filter((s) => {
      const n = cgById[s.tool_id];
      return n && !n.gpu && !!getKernel(s.tool_id);
    }).length;
    const totalServerSteps = validated.reduce((acc, v) => acc + (v.chainMeta ? serverStepsOf(v.chain, v.chainSteps) : 0), 0);

    const capEcho = {
      max_rows: RUN_CHAIN_BATCH_MAX_ROWS,
      max_total_server_kernel_steps: RUN_CHAIN_BATCH_MAX_TOTAL_STEPS,
      measured_live: '2026-09-22 on https://mcp.ainumbers.co/mcp (deployed free-plan endpoint): fixture-backed chains of 1, 2, 3, 4, 5, 6 and 11 steps each completed via run_chain in one invocation (worst case 416 ms / 138 KB; all HTTP 200 with full composite_execution_hash). 11 kernel builds per invocation is the largest MEASURED green count — the probe stopped there on purpose — so the total step budget is set to 11. Row cap 8 keeps each row\'s full composite artifact inside a bounded synchronous response. Measured caps, not copied concurrency defaults.',
    };

    // ── mode:"estimate" — the absorbed COSTPREFLIGHT-1. No kernel executes. ──────
    if (effectiveMode === 'estimate') {
      const results = validated.map((v) => {
        if (v.status) return v; // unknown_chain / no_steps already carry their terminal status
        const steps = v.chainSteps.map((s, si) => {
          const tid = s.tool_id;
          const node = cgById[tid];
          let compute = 'server_kernel';
          if (!node) compute = 'unknown_node';
          else if (node.gpu) compute = 'gpu_browser_only';
          else if (!getKernel(tid)) compute = 'no_kernel_browser_only';
          const callerPp = v.row.inputs?.[tid];
          const fixturePp = chainFixtures?.[v.chain]?.[tid];
          const stepEst = {
            order: si + 1,
            tool_id: tid,
            mcp_name: node?.mcp_name ?? null,
            compute,
            inputs_source: callerPp !== undefined ? 'caller' : (fixturePp !== undefined ? 'fixture' : 'none'),
          };
          // Gate PREVIEW (OCG §21.4): the static rule shape only — never evaluated here
          // (evaluation needs the step's output_payload, i.e. execution).
          if (s.gate) {
            stepEst.gate_preview = {
              step_id: gvStepId(s, si),
              input_pointer: s.gate.input ?? null,
              rules: (Array.isArray(s.gate.rules) ? s.gate.rules : []).map((r) => ({
                op: r.op, ...(r.value !== undefined ? { value: r.value } : {}), next: r.next,
              })),
              default_next: s.gate.default ?? null,
              ...(s.gate.gate_policy ? { gate_policy: s.gate.gate_policy } : {}),
            };
          }
          return stepEst;
        });
        return {
          index: v.index,
          chain: v.chain,
          status: 'ready',
          step_count: v.chainSteps.length,
          server_kernel_steps: steps.filter((s) => s.compute === 'server_kernel').length,
          browser_delegated_steps: steps.filter((s) => s.compute === 'gpu_browser_only' || s.compute === 'no_kernel_browser_only').length,
          steps,
          note: 'Estimate only: NO kernel executed, no execution_hash produced. Steps with inputs_source "none" may come back status "input_required" when run (the kernel needs fields you did not supply and no fixture covers). gate_preview is the static rule shape, never evaluated.',
        };
      });
      const out = {
        mode: 'run_chain_batch',
        batch_mode: 'estimate',
        batch_size: rows.length,
        total_server_kernel_steps: totalServerSteps,
        within_step_budget: totalServerSteps <= RUN_CHAIN_BATCH_MAX_TOTAL_STEPS,
        cap: capEcho,
        summary: {
          ready: results.filter((r) => r.status === 'ready').length,
          unknown_chain: results.filter((r) => r.status === 'unknown_chain').length,
          no_steps: results.filter((r) => r.status === 'no_steps').length,
        },
        results,
        note: 'Estimate/plan mode (COSTPREFLIGHT-1): all row inputs validated, step counts + gate previews reported, zero execution. Batch semantics inspired by GREP AI (grep.ai); caps are ours, measured.',
      };
      return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out };
    }

    // ── mode:"run" — small-N sync batch, per-row terminal status ─────────────────
    // Budget refusal BEFORE any execution (CPU-light): the whole batch must fit the
    // live-measured per-invocation kernel-step budget.
    if (totalServerSteps > RUN_CHAIN_BATCH_MAX_TOTAL_STEPS) {
      const errOut = {
        error: 'batch_step_budget_exceeded',
        detail: 'This batch needs ' + totalServerSteps + ' server-kernel steps in one invocation; the measured budget is ' + RUN_CHAIN_BATCH_MAX_TOTAL_STEPS + '. N kernel builds share ONE free-plan CPU budget per invocation — measured live on the deployed endpoint (cap comment on run_chain_batch). Split the batch, drop rows, or use sequential run_chain calls (docs/client-fan-out-patterns.md).',
        total_server_kernel_steps: totalServerSteps,
        max_total_server_kernel_steps: RUN_CHAIN_BATCH_MAX_TOTAL_STEPS,
      };
      return toolDomainErrorResult('tool.batch_budget', errOut);
    }

    const results = [];
    const summary = { completed: 0, input_required: 0, escalated: 0, partial: 0, error: 0, unknown_chain: 0, no_steps: 0 };
    for (const v of validated) {
      if (v.status) { // unknown_chain / no_steps: terminal for THIS row only
        const row = { index: v.index, chain: v.chain, terminal_status: v.status };
        if (v.hint) row.hint = v.hint;
        results.push(row);
        summary[v.status]++;
        continue;
      }
      try {
        // Same engine, same defaults as a direct run_chain call — resolve_handle escalation
        // (non-blocking), auto compute, no mandate. Nothing here can block the batch.
        const rowRes = await executeChainRun({
          chain: v.chain,
          inputs: v.row.inputs,
          compute: 'auto',
          mandate: undefined,
          escalation_transport: 'resolve_handle',
        });
        const out = rowRes.structuredContent ?? {};
        const stepStatuses = (out.steps ?? []).map((s) => s.status);
        let terminal;
        if (out.status === 'escalated') terminal = 'escalated';
        else if (stepStatuses.includes('input_required')) terminal = 'input_required';
        else if (stepStatuses.length && stepStatuses.every((s) => s === 'ok' || s === 'skipped_by_gate')) terminal = 'completed';
        else terminal = 'partial';
        // Trim the per-row OTel span document (a base64 data: URI, tens of KB) from the batch
        // response — response metadata, regenerable by calling run_chain directly for that row.
        // Every hashed byte stays.
        if (out.otel_span_link) delete out.otel_span_link;
        const row = {
          index: v.index,
          chain: v.chain,
          terminal_status: terminal,
          step_count: out.step_count ?? null,
          steps_ran: out.steps_ran ?? null,
          composite_execution_hash: out.composite_execution_hash ?? null,
          result: out,
        };
        if (out.ledger_url) row.ledger_url = out.ledger_url;
        results.push(row);
        summary[terminal]++;
      } catch (err) {
        results.push({ index: v.index, chain: v.chain, terminal_status: 'error', error: String(err?.message ?? err) });
        summary.error++;
      }
    }
    const out = {
      mode: 'run_chain_batch',
      batch_mode: 'run',
      batch_size: rows.length,
      total_server_kernel_steps: totalServerSteps,
      cap: capEcho,
      summary,
      results,
      retry_semantics: 'A retry re-runs the WHOLE batch. Safe: every chain is deterministic — same inputs reproduce the same per-step outputs and the same composite_execution_hash (only wall-clock envelope fields like generated_at differ). Fill inputs for any "input_required" row before retrying; escalated rows need no retry (the run completed; see result.escalation_resolve).',
      beyond_cap: 'For fan-out beyond the cap, make sequential run_chain calls — each call gets its own free-plan CPU budget (the blessed pattern on this tier; docs/client-fan-out-patterns.md). Async/Workflows-based batch is on WATCH (paid tier / design row).',
      note: 'Batch semantics inspired by GREP AI (grep.ai); caps are ours, measured live.',
    };
    return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out };
  });

  // -------------------------------------------------------------------------
  // emit_chaingraph_artifact — ChainGraph Standard v0.1 §3.1
  // Makes every ChainGraph tool agent-callable as a structured artifact.
  //
  // Mode 1 — pre_computed_artifact supplied:
  //   Validates §4 required fields, recomputes execution_hash, returns verified
  //   structuredContent. Use when the browser tool has already run and exported.
  //
  // Mode 2 — tool_id + policy_parameters supplied:
  //   Returns an artifact template envelope and browser prefill URL.
  //   GPU sims always delegate to the browser (§9.2 locked; zero server-side MC).
  //
  // Mode 3 — tool_id only:
  //   Returns node metadata and artifact schema scaffold.
  //
  // readOnlyHint: true. Zero PII, zero payload logging.
  // -------------------------------------------------------------------------
  server.registerTool('emit_chaingraph_artifact', {
    title: 'Emit a ChainGraph artifact envelope',
    description:
      'Makes ChainGraph tools agent-callable (ChainGraph Standard v0.1 §3.1). ' +
      'Mode 1 — supply pre_computed_artifact (exported from the browser tool): validates §4 schema fields, recomputes execution_hash via SHA-256 over canonical {policy_parameters, output_payload}, returns verified structuredContent. ' +
      'Mode 2 — supply tool_id + policy_parameters: returns an artifact template envelope and browser prefill URL so an agent can hand the user a pre-filled link; GPU sims always delegate to the browser per §9.2. ' +
      'Mode 3 — supply tool_id only: returns node metadata and artifact schema scaffold. ' +
      'Mode 4 (Compute Binding, v0.4) — supply tool_id + policy_parameters + compute:"server" (or compute:"auto" for gpu:false nodes): runs the registered kernel server-side and returns a verified v0.4 artifact with execution_hash + output_payload in one round-trip. No browser required. gpu:true nodes always delegate to browser. ' +
      'Hashed input must be I-JSON (RFC 7493): integers beyond 2^53 must be passed as JSON strings, and NaN/Infinity are rejected — values outside I-JSON have no stable canonical form, so a structured -32602 error (error.data.reason "ijson_violation") is returned instead of an execution_hash. ' +
      'readOnlyHint: true. Zero PII, zero payload logging. ' +
      'Pair with verify_execution_hash (independent hash verification) and build_chaingraph (DAG wiring).',
    inputSchema: {
      tool_id: z.string().optional().describe(
        'ChainGraph node tool_id (e.g. "art-01-ap2-mandate-chain-validator"). ' +
        'Looked up in chaingraph.json nodes. Required unless pre_computed_artifact is supplied.'
      ),
      policy_parameters: z.record(z.any()).optional().describe(
        'Input parameters for the tool (mirrors the tool\'s Policy Mandate input fields). ' +
        'Used for Mode 2 browser prefill and Mode 4 server-side compute.'
      ),
      compute: z.enum(['auto', 'server', 'browser']).optional().describe(
        'Compute mode (v0.4 Compute Binding). "auto" = server for gpu:false nodes (default); "server" = force server-side; "browser" = always return browser delegation URL. gpu:true nodes always use browser regardless of this flag.'
      ),
      parent_hashes: z.array(z.string()).optional().describe(
        'execution_hash values from upstream ChainGraph artifacts this call chains from. ' +
        'Placed into artifact.chain.parent_hashes (ChainGraph Standard v0.1 §5 chain block).'
      ),
      parent_tool_ids: z.array(z.string()).optional().describe(
        'tool_ids corresponding to parent_hashes, in the same order.'
      ),
      pre_computed_artifact: z.record(z.any()).optional().describe(
        'A full ChainGraph artifact envelope previously exported from the browser tool via "Export Policy Mandate". ' +
        'When supplied, the worker validates §4 required fields, recomputes execution_hash, and returns a verified structuredContent. ' +
        'This is the recommended path: run the tool in-browser, export JSON, call emit_chaingraph_artifact to verify and receive a structured receipt.'
      ),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ tool_id, policy_parameters, compute, parent_hashes, parent_tool_ids, pre_computed_artifact }) => {
    // v0.4.0 envelope: adds compute_mode + server-side kernel dispatch (Mode 4).
    // chaingraph_version + @context are canonical (match ChainGraph Standard §1).
    // ap2_version is RETIRED — never emitted. It was a misnamed envelope-version label (its value
    // "1.0" = the AINumbers Policy Mandate schema version), NOT Google AP2 (real AP2 is v0.2). See
    // CONTRACT §3.1. chaingraph_version is the sole envelope version going forward.
    const CHAINGRAPH_VERSION = '0.4.0';
    const BASE_CONTEXT = 'https://ainumbers.co/chaingraph/context/v0.3/context.jsonld';
    const ISO_CONTEXT = 'https://ainumbers.co/chaingraph/context/v0.3/iso20022-context.jsonld';
    // Acceptance only (never emitted): chaingraph_version is the canonical version field; ap2_version
    // is still TOLERATED on already-issued, pre-retirement artifacts so they keep verifying.
    const VERSION_FIELDS = ['chaingraph_version', 'ap2_version'];
    const REQUIRED_FIELDS = ['mandate_type', 'tool_id', 'tool_version', 'generated_at', 'execution_hash', 'chain', 'policy_parameters', 'output_payload'];

    // --- Mode 1: pre_computed_artifact supplied ---
    if (pre_computed_artifact) {
      const missing = REQUIRED_FIELDS.filter((f) => !(f in pre_computed_artifact));
      const hasVersion = VERSION_FIELDS.some((f) => f in pre_computed_artifact);
      if (missing.length > 0 || !hasVersion) {
        const problems = [...missing];
        if (!hasVersion) problems.push('one of: chaingraph_version | ap2_version');
        return toolErrorResult('tool.invalid_args.artifact_fields', { requestId, vars: { problems: problems.join(', ') } });
      }
      const pp = pre_computed_artifact.policy_parameters;
      const op = pre_computed_artifact.output_payload;
      const claimed = pre_computed_artifact.execution_hash ?? null;
      // I-JSON gate BEFORE any digest — a caller-supplied artifact that cannot round-trip gets a
      // structured error, never a hash it could then present as a verification.
      const ijsonBad = ijsonViolation({ policy_parameters: pp, output_payload: op });
      if (ijsonBad) return ijsonErrorResult(ijsonBad, 'pre_computed_artifact.policy_parameters + output_payload');
      const computed_hash = await sharedExecutionHash(pp, op);
      // Tolerate the optional "sha256:" prefix (OCG spec convention) on either side.
      const __normH = (h) => (h == null ? h : String(h).replace(/^sha256:/, ''));
      const hash_valid = claimed != null && __normH(computed_hash) === __normH(claimed);
      const out = {
        mode: 'pre_computed',
        schema_valid: true,
        hash_valid,
        computed_hash,
        claimed_hash: claimed,
        hash_mismatch: !hash_valid
          ? 'Recomputed hash does not match claimed execution_hash — artifact may be modified or was hashed with a different canonicalization.'
          : null,
        artifact: pre_computed_artifact,
        note: 'Pass artifact.execution_hash as parent_hashes when calling downstream ChainGraph tools. Use verify_execution_hash for independent verification.',
        spec: 'ChainGraph Standard v0.1 §4',
      };
      return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out };
    }

    // --- Modes 2 & 3: tool_id required ---
    if (!tool_id) {
      return toolErrorResult('tool.invalid_args.mode_required', { requestId });
    }

    const node = cgById[tool_id];
    if (!node) {
      return toolErrorResult('tool.unknown_name.chaingraph_tool_id', { requestId, vars: { toolId: tool_id } });
    }
    // WORKER-PRIVATE-PROFILE-EXCLUSION-1 (H1): witness keys are refused before any mode runs.
    {
      const privKeys = privateInputKeys(inputSpecs?.[tool_id], policy_parameters);
      if (privKeys.length) return privateInputRefusalResult(tool_id, privKeys, requestId);
    }

    const browser_url = node.url ?? (BASE_URL + '/chaingraph/' + tool_id + '.html');
    const gpu = !!node.gpu;
    const chain_block = {
      parent_hashes: parent_hashes ?? [],
      parent_tool_ids: parent_tool_ids ?? [],
      chain_depth: node.chain_depth ?? 0,
    };
    // v0.3.1: resolve the node's ISO 20022 profile token to its dereferenceable
    // dct:conformsTo URI (W3C Content Negotiation by Profile token->URI map).
    // Outside the execution_hash preimage — framing only.
    const OCG_PROFILE_URIS = {
      'iso20022:pacs.008-subset': 'https://ainumbers.co/chaingraph/profiles/iso20022/pacs008-subset.jsonld',
      'iso20022:party-identification': 'https://ainumbers.co/chaingraph/profiles/iso20022/party-identification.jsonld',
    };
    const profile_conforms_to = node.semantic_profile && OCG_PROFILE_URIS[node.semantic_profile]
      ? [OCG_PROFILE_URIS[node.semantic_profile]]
      : null;
    // @context: base context always; add the ISO 20022 overlay only when a profile applies.
    const envelope_context = profile_conforms_to ? [BASE_CONTEXT, ISO_CONTEXT] : BASE_CONTEXT;

    // --- Mode 3: tool_id only, no policy_parameters ---
    if (!policy_parameters) {
      const out = {
        mode: 'node_metadata',
        tool_id,
        title: node.display_name ?? node.title ?? tool_id,
        mandate_type: node.mandate_type,
        gpu,
        wave: node.wave,
        consumes: node.consumes ?? [],
        feeds: node.feeds ?? [],
        browser_url,
        semantic_profile: node.semantic_profile ?? null,
        artifact_schema: {
          '@context': envelope_context,
          chaingraph_version: CHAINGRAPH_VERSION,
          mandate_type: node.mandate_type,
          tool_id,
          tool_version: '1.0.0',
          chain: chain_block,
          ...(profile_conforms_to ? { 'dct:conformsTo': profile_conforms_to } : {}),
          note: 'Run the tool in the browser, export the Policy Mandate JSON, then call emit_chaingraph_artifact({ pre_computed_artifact: <json> }) to verify and receive a structured receipt.',
        },
        spec: 'ChainGraph Standard v0.1 §4',
      };
      return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out };
    }

    // --- Mode 4: server-side kernel dispatch (v0.4 Compute Binding) ---
    // Conditions: policy_parameters provided AND compute != 'browser' AND node.gpu === false
    // AND a kernel is registered for this tool_id.
    const effectiveCompute = compute ?? 'auto';
    if (policy_parameters && effectiveCompute !== 'browser' && !gpu) {
      const kernel = getKernel(tool_id);
      if (kernel) {
        try {
          const now = new Date().toISOString();
          // MR-R4-NULL-NORMALIZE-WORKER-1: strip null-valued members BEFORE compute AND before the
          // execution_hash preimage — this same normalized object feeds both (buildArtifact echoes
          // and hashes its `pp`). Null ARRAY elements are positional and preserved; an input property
          // declaring x_null_distinct is exempt — honoured for EVERY servable tool through the
          // generated exemption registry (inputSchemaFor, WORKER-NULLPARITY-LIVE-FEED-1), not just
          // the 16 PILOT manifests. Deliberately NOT folded into _hash.mjs:
          // a hash-only fold would give a null-carrying call and a null-free call identical receipts
          // while they still answer differently.
          const forbiddenKeyPath = findForbiddenKey(policy_parameters);
          if (forbiddenKeyPath !== null) return ijsonErrorResult('policy_parameters contains a forbidden key (__proto__/constructor/prototype) at ' + forbiddenKeyPath, 'policy_parameters');
          const pp_input = normalizeNullMembers(policy_parameters, inputSchemaFor(tool_id));
          const invoked = await invokeKernel(kernel, pp_input, {
            now,
            parent_hashes: parent_hashes ?? [],
            parent_tool_ids: parent_tool_ids ?? [],
            chain_depth: node.chain_depth ?? 0,
          });
          if (invoked.refused) return refusedInputResult(tool_id, invoked.hash_refusal);
          const artifact = invoked;
          // Verify the hash we just produced (round-trip self-check).
          const ijsonBad = ijsonViolation({ policy_parameters: artifact.policy_parameters, output_payload: artifact.output_payload });
          if (ijsonBad) return ijsonErrorResult(ijsonBad, 'kernel-produced artifact (policy_parameters + output_payload)');
          const recomputed = await sharedExecutionHash(artifact.policy_parameters, artifact.output_payload);
          // HASH-NULL-NEVER-MATCHES-1: a null recompute (SSOT refusal) is never a match, even for a null claim.
          const hash_valid = hashesMatch(recomputed, artifact.execution_hash);
          // §17 — attach the node's published kernel-source identity (advisory: which SOURCE ran — NOT a
          // proof of execution, that is §18). Digest is the Graph Index sha256-source compute_image, which
          // equals sourceDigest() of the vendored kernel that just ran. Hash-excluded; no execution_hash change.
          {
            const srcImg = Array.isArray(node.compute_images) && node.compute_images.find((i) => i.system === 'sha256-source');
            if (srcImg && srcImg.image_id) {
              artifact.audit_signature = { ...(artifact.audit_signature || {}), build_identity: {
                kernel_digest: srcImg.image_id,
                buildType: 'https://ainumbers.co/chaingraph/context/v0.2#WebCryptoSHA256',
                source_ref: 'kernels/' + node.tool_id + '.kernel.mjs',
              } };
            }
          }
          // §18 — attach the node's offline compute-integrity receipt iff it is ABOUT this exact output
          // (journal.output JCS-equals the produced output_payload). Hash-excluded; never alters the
          // execution_hash. A mismatching input gets no proof (the receipt proves one specific output).
          // compute_proof_ready/deferred_reason are DERIVED here, never trusted from the kernel's static
          // literal (PROOFREADY-WORKER-DERIVE-1). No compute_proof at all -> leave the kernel's own value.
          if (node.compute_proof && node.compute_proof.journal) {
            if (jcsStringify((node.compute_proof.journal.output)) === jcsStringify((artifact.output_payload))) {
              artifact.audit_signature = { ...(artifact.audit_signature || {}), compute_proof: node.compute_proof };
              artifact.compute_proof_ready = 'ready';
              delete artifact.deferred_reason;
            } else {
              artifact.compute_proof_ready = 'deferred';
              artifact.deferred_reason = 'a compute_proof exists for this kernel but its journal.output does not match this input\'s output_payload -- the receipt attests a different output';
            }
          }
          const out = {
            mode: 'server_compute',
            compute_mode: 'server',
            chaingraph_version: CHAINGRAPH_VERSION,
            tool_id,
            title: node.display_name ?? node.title ?? tool_id,
            mandate_type: node.mandate_type,
            gpu: false,
            browser_url,
            hash_valid,
            computed_hash: recomputed,
            artifact,
            note: 'Kernel computed server-side. execution_hash verified. Pass artifact.execution_hash as parent_hashes to downstream ChainGraph tools. Use verify_execution_hash for independent third-party verification.',
            spec: 'ChainGraph Standard v0.4 §3 Compute Binding',
          };
          return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out };
        } catch (err) {
          return toolErrorResult('tool.compute_error', { requestId, text: 'Kernel compute error for "' + tool_id + '": ' + String(err?.message ?? err) });
        }
      }
      // No kernel registered — fall through to Mode 2 (browser delegation).
    }

    // --- Mode 2: tool_id + policy_parameters (browser delegation) ---
    const artifact_template = {
      '@context': envelope_context,
      chaingraph_version: CHAINGRAPH_VERSION,
      mandate_type: node.mandate_type,
      tool_id,
      tool_version: '1.0.0',
      generated_at: null,
      execution_hash: null,
      chain: chain_block,
      ...(profile_conforms_to ? { 'dct:conformsTo': profile_conforms_to } : {}),
      policy_parameters,
      output_payload: null,
      compliance_flags: [],
      audit_signature: null,
    };
    const prefill_url = browser_url + '#in=' + base64urlEncode(policy_parameters);
    const out = {
      mode: gpu ? 'browser_delegation_gpu' : 'browser_delegation',
      tool_id,
      title: node.display_name ?? node.title ?? tool_id,
      mandate_type: node.mandate_type,
      gpu,
      browser_url,
      prefill_url,
      artifact_template,
      next_steps: [
        '1. Open prefill_url in a browser (inputs pre-filled via AIN Bridge #in= fragment).',
        '2. Run the tool — all compute is client-side, zero egress.',
        '3. Click "Export Policy Mandate" to download the artifact JSON.',
        '4. Call emit_chaingraph_artifact({ pre_computed_artifact: <json> }) to validate schema and verify execution_hash.',
        '5. Pass artifact.execution_hash as parent_hashes to downstream ChainGraph tools.',
      ],
      reason: gpu
        ? 'GPU Monte-Carlo simulation — compute must remain client-side per ChainGraph Standard v0.1 §9.2. Return the Task handle or browser deep-link to the agent; do not move sim compute server-side.'
        : null,
      spec: 'ChainGraph Standard v0.1 §4',
    };
    return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out };
  });

  // -------------------------------------------------------------------------
  // build_session_receipt (Workstream C — v0.4 Compute Binding)
  // Aggregates N execution_hashes from one agent session into a single
  // SHA-256 Merkle root. Returns a tamper-evident session receipt suitable
  // for EU AI Act Art. 12 / DORA audit trails, plus a PTG-01 regulator-framed prompt.
  // Mirrors CRY-05 kernel logic (no kernel dependency here — pure Worker compute).
  // -------------------------------------------------------------------------
  // Extracted so build_evidence_pack (AGENTGLUE-BUILD-1) can call the SAME in-process logic
  // in-process instead of a second MCP round-trip. Throws on invalid input (isError mapping is
  // the caller's job — build_session_receipt below, and build_evidence_pack).
  async function buildSessionReceiptCore({ execution_hashes, tool_ids, session_id, framing, prior_receipt }) {
    if (!execution_hashes || execution_hashes.length === 0) {
      throw new Error('execution_hashes must be a non-empty array.');
    }
    // Merkle tree: SHA-256 of concatenated hex strings (no prefix), binary tree, duplicate last leaf if odd.
    const normalize = (h) => String(h).replace(/^sha256:/, '').toLowerCase();
    const hashPair = async (a, b) => {
      const combined = normalize(a) + normalize(b);
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(combined));
      return 'sha256:' + [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join('');
    };
    let level = execution_hashes.map(normalize).map((h) => 'sha256:' + h.replace(/^sha256:/, ''));
    while (level.length > 1) {
      const next = [];
      for (let i = 0; i < level.length; i += 2) {
        const left = level[i];
        const right = level[i + 1] ?? level[i]; // duplicate last if odd
        next.push(await hashPair(left, right));
      }
      level = next;
    }
    const session_receipt_root = level[0];
    // MMR peaks-bag commitment over the SAME leaf set — additive, DAG-INTEGRITY-BUILD-SPEC.md §3.
    // session_receipt_root above stays computed exactly as before; this is a NEW canonical root
    // for consistency proofs across a growing session (append-only, CT-style guarantee).
    const { mmr_peaks, mmr_size, mmr_bagged_root } = await buildMmrCommitment(execution_hashes);
    let consistency_proof = null;
    if (prior_receipt) {
      consistency_proof = await mmrVerifyConsistency({
        prior_mmr_peaks: prior_receipt.mmr_peaks,
        prior_mmr_size: prior_receipt.mmr_size,
        prior_mmr_bagged_root: prior_receipt.mmr_bagged_root,
        new_execution_hashes: execution_hashes,
      });
    }
    const generated_at = new Date().toISOString();
    const framingStr = framing ?? 'Agent session audit trail';
    const toolList = (tool_ids ?? []).map((id, i) => '  ' + (i + 1) + '. ' + id + ' → ' + execution_hashes[i]).join('\n');
    const ptg01_prompt =
      framingStr + '\n\n' +
      'Session receipt root (SHA-256 Merkle): ' + session_receipt_root + '\n' +
      'Generated at: ' + generated_at + '\n' +
      (session_id ? 'Session ID: ' + session_id + '\n' : '') +
      'Tools executed (' + execution_hashes.length + '):\n' +
      (toolList || execution_hashes.map((h, i) => '  ' + (i + 1) + '. ' + h).join('\n')) + '\n\n' +
      'This receipt covers ' + execution_hashes.length + ' verifiable ChainGraph tool call(s). ' +
      'Each execution_hash is independently verifiable via verify_execution_hash. ' +
      'The Merkle root proves the complete set of tool calls in this session has not been tampered with. ' +
      'Regulatory alignment: EU AI Act Art. 12 (transparency log); DORA ICT audit trail; ChainGraph Standard v0.4 §C (session receipt).';
    return {
      chaingraph_version: '0.4.0',
      receipt_type: 'session_receipt',
      session_receipt_root,
      hash_count: execution_hashes.length,
      execution_hashes,
      tool_ids: tool_ids ?? null,
      session_id: session_id ?? null,
      generated_at,
      framing: framingStr,
      merkle_algorithm: 'SHA-256 binary tree, duplicate-last-leaf padding',
      mmr_peaks,
      mmr_size,
      mmr_bagged_root,
      mmr_algorithm: 'MMR peaks-bag, SHA-256, RFC 6962-style leafHash/nodeHash',
      consistency_proof,
      ptg01_prompt,
      spec: 'ChainGraph Standard v0.4 §C',
    };
  }

  server.registerTool('build_session_receipt', {
    title: 'Build a session audit receipt (Merkle root)',
    description:
      'Aggregates execution_hashes from N ChainGraph tool calls in one agent session into a ' +
      'single SHA-256 Merkle root (session_receipt_root). Returns a tamper-evident session receipt ' +
      'and a regulator-framed PTG-01 audit prompt. ' +
      'One receipt covers an entire agent session: supply all execution_hashes in call order. ' +
      'The Merkle root is deterministic — the same hashes in the same order always produce the same root. ' +
      'Compliant with EU AI Act Art. 12 (transparency) and DORA ICT audit-trail requirements.',
    inputSchema: {
      execution_hashes: z.array(z.string()).describe(
        'Ordered list of execution_hash values from ChainGraph tool calls in this session (each produced by emit_chaingraph_artifact or a kernel tool). Minimum 1.'
      ),
      tool_ids: z.array(z.string()).optional().describe(
        'tool_id values corresponding to execution_hashes, in the same order. Used for the audit narrative.'
      ),
      session_id: z.string().optional().describe(
        'Optional agent session identifier for the audit narrative (e.g. a UUID or timestamp).'
      ),
      framing: z.string().optional().describe(
        'Optional framing context for the PTG-01 regulator prompt (e.g. "DORA incident review" or "EU AI Act Art.12 transparency log").'
      ),
      prior_receipt: z.object({
        mmr_peaks: z.array(z.string()),
        mmr_size: z.number(),
        mmr_bagged_root: z.string().nullable().optional(),
      }).optional().describe(
        'An earlier receipt from this SAME session (its mmr_peaks/mmr_size/mmr_bagged_root). ' +
        'When supplied, execution_hashes MUST start with that earlier receipt\'s full leaf set — ' +
        'the response\'s consistency_proof then proves this receipt provably APPENDS to the prior one ' +
        '(CT-style append-only guarantee) without operating a log.'
      ),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ execution_hashes, tool_ids, session_id, framing, prior_receipt }) => {
    let receipt;
    try { receipt = await buildSessionReceiptCore({ execution_hashes, tool_ids, session_id, framing, prior_receipt }); }
    catch (e) { return toolErrorResult('tool.invalid_args.receipt_core', { requestId, text: e?.message ?? String(e) }); }
    return { content: [{ type: 'text', text: JSON.stringify(receipt, null, 2) }], structuredContent: receipt };
  });

  // -------------------------------------------------------------------------
  // suggest_tool_idea (§L5.a) -- agent-callable companion to the mailto-only suggest.html page.
  // Returns a PREFILLED GitHub Issue-Forms URL; NEVER posts to GitHub itself (DECISION-LEDGER:12 —
  // Issue-Forms link is the CSP-safe channel, not script/XHR comments). The tool constructs a URL;
  // it transmits nothing except into that URL, which only opens if the caller (human or agent) opens it.
  // -------------------------------------------------------------------------
  server.registerTool('suggest_tool_idea', {
    title: 'Suggest a new tool, node, or workflow',
    description:
      'Builds a prefilled GitHub Issue-Forms URL for proposing a new AINumbers fintech tool, ' +
      'OpenChainGraph compute node, or verifiable workflow. Returns the URL only -- it never posts ' +
      'to GitHub on the caller\'s behalf. Companion to the site\'s mailto suggestion form (suggest.html); ' +
      'this is the agent-callable path.',
    inputSchema: {
      computes: z.string().describe('What the tool would compute or verify (e.g. "validates a CBAM precursor emissions declaration against Annex III default values"). Required by the issue form.'),
      kind: z.enum(['New tool', 'New chain (workflow)', 'Improve existing', 'Other']).optional().describe('What kind of suggestion this is (default "New tool").'),
      domain: z.string().optional().describe('The regulation or standard it serves (e.g. "MiCA", "ISO 20022", "EMIR Refit").'),
      who: z.string().optional().describe('The persona or buyer who would use this (e.g. "a compliance officer at a CASP").'),
      why_now: z.string().optional().describe('The driver, deadline, or demand behind the suggestion.'),
      title: z.string().optional().describe('Short issue title (the "[Suggestion] " prefix is added automatically).'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, ({ computes, kind, domain, who, why_now, title }) => {
    const params = new URLSearchParams();
    params.set('template', 'suggest-tool-or-chain.yml');
    params.set('title', '[Suggestion] ' + (title ?? computes.slice(0, 80)));
    params.set('kind', kind ?? 'New tool');
    params.set('computes', computes);
    if (domain) params.set('domain', domain);
    if (who) params.set('who', who);
    if (why_now) params.set('why-now', why_now);
    const url = 'https://github.com/PostOakLabs/ainumbers/issues/new?' + params.toString();
    return {
      content: [{ type: 'text', text: 'Open this link to submit the suggestion (nothing is posted automatically):\n' + url }],
      structuredContent: { url, note: 'This tool only builds the URL. Open it yourself to submit -- no automatic posting.' },
    };
  });

  // -------------------------------------------------------------------------
  // export_artifact -- chaingraph_export profiles (OCG Standard §13). 7th utility tool.
  // Renders a verified v0.4 artifact to xlsx / csv / pdf / xbrl, server-side, hash-excluded.
  // Per-node export_capability gate (additive: a node with no declared export_capability
  // still allows exports; flip the default to `false` once export_capability is back-filled
  // catalog-wide for hard §13.4 enforcement).
  // -------------------------------------------------------------------------
  const isFormatAllowed = (tool_id, format) => {
    const cap = cgById[tool_id]?.export_capability;
    if (!cap || !cap.length) return true;
    return cap.some((c) => c === format || c.startsWith(format + ':')); // e.g. 'xbrl:eba-corep-own-funds'
  };
  registerExportArtifact(server, z, { isFormatAllowed, fragmentLink });

  // -------------------------------------------------------------------------
  // Discovery layer — find_chain and find_tool (hot tools, never deferred).
  // Agents use these to locate recipes and node tools without enumerating the
  // full 150+ tool catalog. BM25 index precomputed in generate.mjs.
  // -------------------------------------------------------------------------

  server.registerTool('find_chain', {
    title: 'Find ChainGraph workflow chain',
    description:
      // Count the chains this tool actually searches — the index, not chaingraph.json.
      // generate.mjs withholds any chain whose step resolves to a non-live node
      // (WORKER-CHAIN-LIVE-FILTER-1), so chaingraph.chains.length would over-report here.
      'BM25 search over all ' + (searchIndex?.chains?.docs?.length ?? 0) + ' AINumbers ChainGraph chains. ' +
      'Returns ranked chains with their full recipe: ordered node sequence, deep-links, composer URL, and entry tool mcp_name. ' +
      'Agent flow: find_chain(query) → read recipe → call the listed node MCP tools in order, passing parent_hashes between steps. ' +
      'Task-shaped queries work well: "reserve composition recompute", "FR 2052a classification", "CCP margin replication", ' +
      '"SR 26-2 model validation benchmark", "litigation damages recompute", "evidence pack assembly".',
    inputSchema: {
      query: z.string().describe('Natural-language or keyword search (e.g. "AML programme", "DORA ICT readiness", "MiCA CASP", "PQC migration", "Basel capital", "reserve composition", "2052a classification", "CCP margin", "model validation benchmark", "damages recompute", "evidence pack").'),
      top_n: z.number().min(1).max(20).optional().describe('Max results to return (default 5).'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, ({ query, top_n }) => {
    const results = bm25Search(query, searchIndex.chains, { topN: top_n ?? 5 });
    if (!results.length) {
      return {
        content: [{ type: 'text', text: 'No chains matched "' + query + '". Try broader terms or call list_ainumbers_tools for individual tool search.' }],
        structuredContent: { query, results: [], coverage_gaps: coverageGaps(query, searchIndex.chains, 'chain'), hint: 'No matches. Try list_ainumbers_tools for individual tools or find_tool for node-level search.' },
      };
    }
    const out = results.map(({ _score, ...r }) => ({ ...r, relevance_score: Math.round(_score * 1000) / 1000, why_matched: whyMatched(query, searchIndex.chains, r) }));
    return {
      content: [{ type: 'text', text: JSON.stringify(out, null, 2) + '\n' + DISPATCH_STEER }],
      structuredContent: {
        query,
        result_count: out.length,
        chains: out,
        coverage_gaps: coverageGaps(query, searchIndex.chains, 'chain'),
        usage: 'For each step in order: if callable=true, invoke its mcp_name via /mcp; if callable=false it is a browser tool — open tool_url. Pass execution_hash from each callable step as parent_hashes to the next. Verify any artifact with verify_execution_hash. entry_mcp_name is the first callable node.',
        // MCP-REACH-DISPATCH-1 D1: the step names below are frequently on pages 2-13 of tools/list,
        // so a page-1-only host must be told the route or the recipe is unusable to it.
        dispatch_hint: DISPATCH_STEER,
      },
    };
  });

  server.registerTool('find_tool', {
    title: 'Find ChainGraph node tool',
    description:
      'BM25 search over all ' + (chaingraph?.nodes?.filter(n => n.status === 'live').length ?? 0) + ' live AINumbers ChainGraph node tools. ' +
      'Returns ranked tools with mcp_name, URL, mandate type, and wave. ' +
      'Use to locate a specific computation node (e.g. "FRTB expected shortfall", "MiCA own funds", "XVA calculator", ' +
      '"reserve composition", "2052a", "initial margin", "model validation benchmark", "TVM / damages calculator") ' +
      'before calling it. Complements find_chain (chain-level) and list_ainumbers_tools (catalog-level).',
    inputSchema: {
      query: z.string().describe('Natural-language or keyword search (e.g. "FRTB", "XVA", "MiCA own funds", "AML risk rating", "stress test", "reserve composition", "2052a", "initial margin", "model validation").'),
      top_n: z.number().min(1).max(20).optional().describe('Max results to return (default 5).'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, ({ query, top_n }) => {
    const results = bm25Search(query, searchIndex.nodes, { topN: top_n ?? 5 });
    // MCP-REACH-DISPATCH-1 D1: the non-node leg. searchIndex.nodes is the site-vendored NODE index,
    // so utility/widget tools (call_tool, run_chain, build_evidence_pack, the PILOT widgets, ...)
    // never appeared in any find_tool answer. Term-overlap ranking over the generated
    // data/mcp/utility-tool-index.json rather than a second BM25 index: the vendored index carries
    // precomputed idf/tf statistics, and recomputing those per request on the Free plan's ~10ms CPU
    // budget is exactly the cost the static-discovery architecture exists to avoid.
    const utilityMatches = matchUtilityTools(query, utilityIndex, 3);
    if (!results.length && !utilityMatches.length) {
      return {
        content: [{ type: 'text', text: 'No node tools matched "' + query + '". Try find_chain for workflow-level search or list_ainumbers_tools for the full catalog.' }],
        structuredContent: { query, results: [], coverage_gaps: coverageGaps(query, searchIndex.nodes, 'node tool'), hint: 'No matches — try find_chain or list_ainumbers_tools.' },
      };
    }
    const out = results.map(({ _score, ...r }) => ({ ...r, ...(inputSpecs?.[r.tool_id]?.s ? { summary: inputSpecs[r.tool_id].s } : {}), relevance_score: Math.round(_score * 1000) / 1000, why_matched: whyMatched(query, searchIndex.nodes, r) }));
    const payload = { query, result_count: out.length, tools: out, coverage_gaps: coverageGaps(query, searchIndex.nodes, 'node tool') };
    if (utilityMatches.length) payload.utility_tools = utilityMatches;
    payload.dispatch_hint = DISPATCH_STEER;
    return {
      content: [{ type: 'text', text: JSON.stringify(utilityMatches.length ? { tools: out, utility_tools: utilityMatches } : out, null, 2) + '\n' + DISPATCH_STEER }],
      structuredContent: payload,
    };
  });

  // -------------------------------------------------------------------------
  // call_tool (MCP-REACH-DISPATCH-1 D1) — the read-only dispatcher. Measured 2026-09-24: the live
  // tools/list is 13 pages / 722 tools and six hosts (Cursor, Codex, ChatGPT, Gemini CLI, Zed,
  // Cline) issue exactly ONE tools/list request, so 647 tools were unreachable for them — a host
  // refuses to call a tool it never loaded, so "the server would run it" was never enough.
  //
  // ⛔ THE EXECUTION PATH IS NOT RE-IMPLEMENTED HERE. On the HTTP worker the dispatch layer
  // (see the MCP-REACH-DISPATCH-1 D1 block in fetch() below) rewrites the JSON-RPC params to the
  // TARGET tool and lets the request continue down the SAME single-tool build + SDK validation +
  // kernel path a direct tools/call takes. That is what makes execution_hash byte-identical and
  // makes a schema-invalid argument fail exactly as it fails on a direct call: there is only ever
  // one validator and one executor. This SDK callback is the direct-transport (in-process /
  // stdio / precompute) leg, where there is no dispatch layer to rewrite anything — it refuses
  // rather than growing a second execution path (same posture as describe_tool's map-miss throw).
  // -------------------------------------------------------------------------
  server.registerTool(CALL_TOOL_NAME, {
    title: 'Run any AINumbers tool by name',
    description:
      'Runs ONE read-only AINumbers tool that is not in your tool list. tools/list is paginated (13 pages, 722 tools) and many hosts read only the first page; this is the door to the rest. ' +
      'Pass { name: "<exact mcp_name>", arguments: { ... } } — the target\'s own inputSchema is validated and its result is returned verbatim, including execution_hash, so a dispatched call and a direct call are byte-identical. ' +
      'Get a name from find_tool (single calculators), find_chain (workflows) or describe_tool (exact schema). ' +
      'Read-only tools only: anything that issues a credential, stamps an anchor or reaches the network is refused here and must be called directly so your host can approve it.',
    inputSchema: {
      name: z.string().describe('Exact mcp_name of the tool to run (e.g. "recompute_payment_waterfall"). Use find_tool/describe_tool to get it; this takes the exact name only.'),
      arguments: z.record(z.string(), z.unknown()).optional().describe("The target tool's own arguments object, exactly as you would pass it on a direct call. Omit for a no-argument tool."),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, ({ name }) => {
    throw new McpError(ErrorCode.InvalidParams,
      CALL_TOOL_NAME + ': dispatch is served by the HTTP worker request layer, which rewrites the call to "' + String(name) + '" and runs the one real execution path. This in-process transport has no dispatch layer — call "' + String(name) + '" directly here.');
  });

  // -------------------------------------------------------------------------
  // describe_tool (MCP-TOOLSLIST-TRIM-DESCRIBE-1) — the definition reader for the trimmed
  // tools/list. The list no longer carries outputSchema (597 entries × ~776B ≈ 463KB removed);
  // each trimmed description ends with a one-sentence pointer here instead. Registered with an
  // outputSchema so the SDK itself validates every response against it (row ADDITION C). On the
  // HTTP worker this SDK callback is NEVER reached — the dispatch layer answers describe_tool
  // from the static map before any buildServer call (see MCP-TOOLSLIST-TRIM-DESCRIBE-1 block
  // above) — but direct-transport contexts (tests, precompute, any in-process host) get the same
  // payload from `data.describeMap` (loaded from data/mcp/static/tool-describe.json).
  // -------------------------------------------------------------------------
  server.registerTool('describe_tool', {
    title: 'Describe one AINumbers tool',
    description:
      'Returns the full definition of exactly one AINumbers MCP tool: name, description, inputSchema, outputSchema (the JSON Schema its structuredContent validates against), annotations, and lifecycle_status. ' +
      'Use it after find_tool or find_chain hands you an mcp_name, or after tools/list whose entries omit outputSchema to keep the catalog reply small — the pointer sentence "Output schema: call describe_tool(\\"<name>\\")." marks exactly those tools. ' +
      'One call, no side effects, zero network on the server: the definition comes from the vendored catalog. Unknown names are rejected with -32602 plus the nearest registered names.',
    inputSchema: {
      name: z.string().describe('Exact mcp_name to describe (e.g. "recompute_payment_waterfall"). Use find_tool for fuzzy search; this takes the exact name only.'),
    },
    outputSchema: {
      name: z.string(),
      description: z.string(),
      inputSchema: z.record(z.string(), z.unknown()),
      outputSchema: z.record(z.string(), z.unknown()).optional(),
      annotations: z.record(z.string(), z.unknown()).optional(),
      lifecycle_status: z.enum(['Active', 'Deprecated']),
      // MCP-REACH-DISPATCH-1 D1 steer line (describeToolPayload stamps it on both the SDK leg and
      // the worker's static describe branch, so the two answers stay byte-identical).
      dispatch_hint: z.string().optional().describe('How to RUN this tool if it is not in your own tool list: call call_tool with { name, arguments }.'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, ({ name }) => {
    if (!describeMap) {
      throw new McpError(ErrorCode.InvalidParams,
        'describe_tool: definition map not loaded in this context — serve describe_tool through the worker dispatch path (env.ASSETS) or pass data.describeMap (data/mcp/static/tool-describe.json) to buildServer.');
    }
    if (typeof name !== 'string' || name === '') {
      throw new McpError(ErrorCode.InvalidParams, 'Invalid arguments for tool describe_tool: "name" must be a non-empty string.');
    }
    const def = describeMap[name];
    if (!def) {
      const nearest = (searchIndex?.nodes
        ? bm25Search(name, searchIndex.nodes, { topN: 5 }).map((r) => r.mcp_name).filter(Boolean)
        : []);
      throw new McpError(ErrorCode.InvalidParams,
        'Tool not found: describe_tool("' + name + '")' + (nearest.length ? ' — nearest registered names: ' + nearest.join(', ') : ' — call find_tool(query) for ranked search.'));
    }
    const payload = describeToolPayload({ lifecycle }, def);
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
    };
  });

  // -------------------------------------------------------------------------
  // suite_howto (MCP-SUITE-RECIPES-1) — progressive-disclosure recipe how-to.
  // No args -> compact index (id + one-line "Use when ..." trigger per recipe +
  // suite conventions). With recipe_id -> ONE full recipe. NEVER dumps all
  // recipes in one response. Data: data/mcp/recipes.json (generate.mjs
  // precompute of the mcp.html #workflows table — the same SSOT counts.mjs
  // derives the published workflows.recipes count from — enriched with
  // chaingraph.json chains). The per-recipe MCP prompts are the spec-native
  // home for the same guidance; this tool is the fallback for clients that
  // don't surface prompts.
  // -------------------------------------------------------------------------
  server.registerTool('suite_howto', {
    title: 'AINumbers suite how-to: workflow recipes',
    description:
      'How to chain AINumbers tools into audited workflows: call with NO recipe_id for the compact recipe index, or with one recipe_id for that workflow\'s full step-by-step recipe. ' +
      'Every recipe carries the suite conventions end to end: Policy Mandate exports, execution_hash verification, and receipts.',
    inputSchema: {
      recipe_id: z.string().optional().describe('A recipe id from the no-arg index (e.g. "aml-programme"). Omit for the compact index; pass exactly ONE id per call.'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, ({ recipe_id }) => {
    const recipeList = recipes?.recipes ?? [];
    if (!recipe_id) {
      if (!recipeList.length) {
        return {
          ...toolErrorResult('tool.upstream_unavailable', { requestId }),
          // The pre-registry site also carried this structured hint; keep it additively (A2: the
          // error shape gains structuredContent.error — a site's OWN prior structured members stay).
          structuredContent: { ...toolErrorResult('tool.upstream_unavailable', {}).structuredContent, recipes_available: false },
        };
      }
      const index = {
        recipes_available: true,
        recipe_count: recipeList.length,
        recipes: recipeList.map((r) => ({ id: r.id, title: r.title ?? r.id, use_when: r.use_when })),
        suite_conventions: SUITE_CONVENTIONS,
        next_step: 'Call suite_howto with ONE recipe_id for the full step-by-step recipe. Each recipe is also registered as an MCP prompt (prompts/list) for clients that surface prompts.',
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(index, null, 2) }],
        structuredContent: index,
      };
    }
    const r = recipeList.find((x) => x.id === recipe_id);
    if (!r) {
      return {
        ...toolErrorResult('tool.unknown_name.recipe', { requestId, vars: { recipeId: recipe_id, count: recipeList.length } }),
        // The pre-registry site also carried this small structured hint; keep it additively (A2:
        // the error shape gains structuredContent.error — a site's OWN prior structured members stay).
        structuredContent: { ...toolErrorResult('tool.unknown_name.recipe', { vars: { recipeId: recipe_id, count: recipeList.length } }).structuredContent, recipes_available: recipeList.length > 0, unknown_recipe_id: recipe_id },
      };
    }
    const steps = r.steps ?? [];
    const full = {
      id: r.id,
      title: r.title,
      domain: r.domain,
      use_when: r.use_when,
      what_it_runs: r.what_it_runs,
      description: r.description,
      composer_url: r.composer_url,
      entry_mcp_name: r.entry_mcp_name,
      step_count: steps.length,
      steps,
      how_to_execute: [
        'Per-step: ' + (steps.some((s) => s.callable)
          ? 'for each step in order, if callable=true invoke its mcp_name via /mcp; if callable=false it is a browser tool, open tool_url.'
          : 'open each step\'s tool_url in order (browser tools; this recipe has no server-callable steps).'),
        'Orchestration: call build_workflow_links with chain "' + r.id + '" for the ordered prefill-ready deep-link set' + (r.composer_url ? ', or open the composer page: ' + r.composer_url : '') + '.',
      ],
      suite_conventions: SUITE_CONVENTIONS,
      source: 'mcp.html #workflows + chaingraph.json chains (generated; see data/mcp/recipes.json)',
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(full, null, 2) }],
      structuredContent: full,
    };
  });

  // -------------------------------------------------------------------------
  // vc_issue / sdjwt_issue / sdjwt_present (CREDWORK-1 CW-3) -- credential workbench MCP mirrors.
  // Same eddsa-jcs-2022 / did:key / RFC 9901 SD-JWT machinery as tools/544-vc2-issuance-composer.html
  // and tools/545-sdjwt-disclosure-workbench.html (credwork.mjs). Deterministic EXCEPT the signing
  // key: each call generates a fresh ephemeral Ed25519 keypair (§16.2 default-off posture — nothing
  // persists across calls; a caller wanting a stable issuer identity must anchor the returned
  // did:key externally). Not identity assurance on their own — see the credential workbench guide.
  // -------------------------------------------------------------------------
  server.registerTool('vc_issue', {
    title: 'Issue a signed W3C Verifiable Credential 2.0',
    description:
      'Composes and signs a W3C Verifiable Credential 2.0 with an eddsa-jcs-2022 Data Integrity proof ' +
      'over a fresh ephemeral did:key (generated per call, not reused). Returns the signed credential, ' +
      'an OCG Standard §23 vc-2.0 input-attestation block ready to embed in a ChainGraph chain\'s ' +
      'policy_parameters at the given pointer, and an OCG receipt of the issuance activity. ' +
      'The signature proves the claims were not altered after signing and that the did:key holder ' +
      'produced it -- it is not, by itself, identity assurance.',
    inputSchema: {
      claims: z.record(z.any()).describe('Claim key-value pairs for credentialSubject (required, at least one entry).'),
      subject_id: z.string().optional().describe('Credential subject id (DID or any identifier string). Default: "did:example:subject".'),
      credential_type: z.string().optional().describe('Type appended to VerifiableCredential (e.g. "MembershipCredential").'),
      valid_from: z.string().optional().describe('ISO 8601 validFrom. Default: now.'),
      valid_until: z.string().optional().describe('ISO 8601 validUntil.'),
      pointer: z.string().optional().describe('RFC 6901 JSON pointer where the attestation\'s claims sit in a consuming chain\'s policy_parameters. Default: "/subject_claims".'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ claims, subject_id, credential_type, valid_from, valid_until, pointer }) => {
    if (!claims || typeof claims !== 'object' || Array.isArray(claims) || Object.keys(claims).length === 0) {
      return toolErrorResult('tool.invalid_args.claims', { requestId });
    }
    const result = await issueVc({ subject_id, credential_type, claims, valid_from, valid_until, pointer });
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
  });

  server.registerTool('sdjwt_issue', {
    title: 'Issue a Selective Disclosure JWT (RFC 9901)',
    description:
      'Issues a Selective Disclosure JWT (RFC 9901) from a claims object, marking selected top-level ' +
      'claim keys as selectively disclosable via salted-hash digests in the _sd array. Signed EdDSA ' +
      'over a fresh ephemeral did:key (generated per call, not reused). Pair with sdjwt_present to ' +
      'build a redacted presentation from the returned sd_jwt.',
    inputSchema: {
      claims: z.record(z.any()).describe('Claim key-value pairs to issue (required, at least one entry).'),
      selective_keys: z.array(z.string()).optional().describe('Top-level claim keys marked selectively disclosable. Keys not listed stay always-disclosed cleartext.'),
      subject: z.string().optional().describe('sub claim. Default: "subject-001".'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ claims, selective_keys, subject }) => {
    if (!claims || typeof claims !== 'object' || Array.isArray(claims) || Object.keys(claims).length === 0) {
      return toolErrorResult('tool.invalid_args.claims', { requestId });
    }
    const result = await issueSdJwt({ claims, selective_keys, subject });
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
  });

  server.registerTool('sdjwt_present', {
    title: 'Present a redacted Selective Disclosure JWT',
    description:
      'Builds a redacted presentation from an existing SD-JWT (as returned by sdjwt_issue), keeping only ' +
      'the listed disclosures. Pass aud to add a KB-JWT holder-binding (a fresh ephemeral holder key is ' +
      'generated per call). Pass issuer_did (the sd_jwt\'s "issuer" field) to also verify the JWS and ' +
      'return the verifier_view -- exactly the claim set a relying party would resolve -- plus an OCG ' +
      'receipt of the presentation activity.',
    inputSchema: {
      sd_jwt: z.string().describe('An SD-JWT string with all disclosures attached, as returned by sdjwt_issue.'),
      keep_keys: z.array(z.string()).optional().describe('Disclosure keys to keep in the presentation. Default: none (all disclosures redacted).'),
      issuer_did: z.string().optional().describe('The sd_jwt\'s issuer did:key, to verify the JWS and populate verifier_view + receipt.'),
      aud: z.string().optional().describe('KB-JWT audience. Supplying this adds a holder-binding KB-JWT to the presentation.'),
      nonce: z.string().optional().describe('KB-JWT nonce. Auto-generated if aud is set and this is omitted.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ sd_jwt, keep_keys, issuer_did, aud, nonce }) => {
    if (!sd_jwt || typeof sd_jwt !== 'string') {
      return toolErrorResult('tool.invalid_args.sd_jwt', { requestId });
    }
    let result;
    try {
      result = await presentSdJwtTool({ sd_jwt, keep_keys, issuer_did, aud, nonce });
    } catch (e) {
      return toolErrorResult('tool.invalid_args.sd_jwt_malformed', { requestId, vars: { detail: e?.message ?? String(e) } });
    }
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
  });

  // -------------------------------------------------------------------------
  // Checklist / SOP runner (CHECKRUN-1 CR-4) -- headless agent parity with the
  // browser Definition Builder / Run Executor / Run Verifier (chaingraph/checklist-*.html).
  // Same algorithm as chaingraph/kernels/_checklist.mjs, ported to checkrun.mjs, importing
  // the SAME vendored kernels/_hash.mjs canonicalizer -- receipt shapes are byte-identical
  // to the browser tools' output for the same inputs. No server state: every call is a
  // pure function over what the caller supplies; nothing is persisted between calls.
  // -------------------------------------------------------------------------
  server.registerTool('checklist_validate_definition', {
    title: 'Validate a checklist/SOP definition',
    description:
      'Validates a checklist or SOP definition JSON against the CHECKRUN-1 schema (definition_id, title, ' +
      'semver version, non-empty steps[] each with step_id/title/instruction/evidence_requirement ' +
      '(none|text|file-digest|attestation)/gate (blocking|advisory)). Returns valid:true/false plus a ' +
      'field-by-field error list. Pair with checklist_step_receipt to run the definition headlessly.',
    inputSchema: {
      definition: z.record(z.any()).describe('The checklist/SOP definition object to validate.'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ definition }) => {
    const result = checklistValidateDefinition(definition);
    if (result.valid) {
      const definition_digest = await checklistDefinitionDigest(definition);
      const out = { ...result, definition_digest };
      return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out };
    }
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
  });

  server.registerTool('checklist_step_receipt', {
    title: 'Mint a hash-chained checklist step receipt',
    description:
      'Completes ONE step of a checklist/SOP run and returns its OCG v0.4 step receipt: execution_hash ' +
      'chains to prev_step_receipt_digest (pass the previous step\'s execution_hash, or omit for step 0). ' +
      'A blocking-gate step with evidence_requirement != "none" and no evidence supplied is refused ' +
      '(the caller enforces step order; this tool enforces the evidence requirement per step). ' +
      'Call once per step in order, then pass the full ordered list of returned receipts to ' +
      'checklist_verify_run to check the chain and mint the run receipt.',
    inputSchema: {
      definition_digest: z.string().describe('The definition_digest from checklist_validate_definition.'),
      step: z.object({
        step_id: z.string().describe('The step\'s unique id within the definition, e.g. "s1".'),
        title: z.string().describe('Human-readable step title.'),
        instruction: z.string().optional().describe('The step\'s instruction text (for the receipt narrative; not hashed separately from the step object).'),
        evidence_requirement: z.enum(['none', 'text', 'file-digest', 'attestation']).describe('What evidence this step requires before it can be completed.'),
        approver_role: z.string().optional().describe('Role required to approve this step, if any.'),
        gate: z.enum(['blocking', 'advisory']).describe('Whether this step blocks the next step until completed (blocking) or can be skipped (advisory).'),
      }).describe('The step object from the definition\'s steps[] array being completed.'),
      step_index: z.number().int().min(0).describe('Zero-based index of this step in the definition.'),
      timestamp: z.string().describe('ISO 8601 completion timestamp (caller-supplied for determinism).'),
      completer_key: z.string().optional().describe('Identifier of who/what completed the step (e.g. an agent id). Never real PII.'),
      evidence: z.record(z.any()).optional().describe('Evidence payload, e.g. { text_digest }, { file_sha256 }, or { attestation_digest }. Required unless evidence_requirement is "none".'),
      prev_step_receipt_digest: z.string().optional().describe('execution_hash of the previous step\'s receipt. Omit for the first step in the run.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ definition_digest, step, step_index, timestamp, completer_key, evidence, prev_step_receipt_digest }) => {
    if (step.gate === 'blocking' && step.evidence_requirement !== 'none' && !evidence) {
      return toolErrorResult('tool.invalid_args.evidence_required', { requestId, vars: { stepId: step.step_id, requirement: step.evidence_requirement } });
    }
    const receipt = await checklistBuildStepReceipt({ definition_digest, step, step_index, completer_key, timestamp, evidence, prev_step_receipt_digest });
    return { content: [{ type: 'text', text: JSON.stringify(receipt, null, 2) }], structuredContent: receipt };
  });

  server.registerTool('checklist_verify_run', {
    title: 'Verify a checklist run\'s hash chain and Merkle root',
    description:
      'Recomputes and checks a checklist run: every step receipt\'s execution_hash, the hash-chain link ' +
      'between consecutive steps, and (if a run_receipt is supplied) the §20.1 RFC 6962 Merkle root over ' +
      'every step. Returns valid:true/false, per-step ok/hash_ok/link_ok, and broken_at (the zero-based ' +
      'index of the first broken step, or null). Same recompute a human gets from the browser Run Verifier.',
    inputSchema: {
      step_receipts: z.array(z.record(z.any())).min(1).describe('Ordered array of step receipts, as returned by checklist_step_receipt.'),
      run_receipt: z.record(z.any()).optional().describe('The run receipt to check the Merkle root and its own execution_hash against. Omit to check only the step chain.'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ step_receipts, run_receipt }) => {
    const result = await checklistVerifyRun({ runReceipt: run_receipt ?? null, stepReceipts: step_receipts });
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
  });

  // -------------------------------------------------------------------------
  // §27 Human Accountability worker MCP parity (HA-RETRO-1) -- headless agent
  // access to the same gate-precondition evaluator and evidence-bundle assembler
  // that back the browser verify.html HA signing/gate/export card. Wraps
  // kernels/_hagate.mjs + kernels/_haevidence.mjs verbatim; no second implementation.
  // -------------------------------------------------------------------------
  server.registerTool('ha_record_validate', {
    title: 'Validate a §27 human-accountability record',
    description:
      'Structural (non-cryptographic) §27.2 signed-named-human check: does this record carry a §16 ' +
      'whole-artifact proof (eddsa-jcs-2022) whose verificationMethod is bound to the record\'s own ' +
      'identity.id? Does NOT verify the signature bytes -- pair with verify_execution_hash / a proof ' +
      'verifier for that. Use before counting a record toward ha_gate_status.',
    inputSchema: {
      record: z.record(z.any()).describe('A single human_accountability_records[] entry to check.'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ record }) => {
    const conformant = haIsConformantEvidence(record);
    const result = {
      conformant,
      reason: conformant
        ? '§27.2 structural shape present: eddsa-jcs-2022 proof with verificationMethod bound to identity.id'
        : 'missing audit_signature.proof, wrong cryptosuite, or verificationMethod not bound to identity.id',
    };
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
  });

  server.registerTool('ha_gate_status', {
    title: 'Evaluate a §27.4/§27.5 human-accountability gate precondition',
    description:
      'Given a step\'s haGatePolicy and the human_accountability_records[] collected for a subject, ' +
      'returns whether the gate is satisfied, held, rejected, escalated, or overridden -- same algorithm ' +
      'as the browser verify.html HA gate card (kernels/_hagate.mjs, SPEC.md §27.4-27.5). A rejection ' +
      'record is terminal-blocking regardless of policy; an active time-boxed override (§27.5) takes ' +
      'precedence over the underlying policy. Pure function: caller supplies nowISO for determinism.',
    inputSchema: {
      gate_policy: z.enum(['auto_pass', 'review_required', 'dual_control', 'escalate', 'hold', 'reject', 'emergency_override']).describe('The step\'s declared haGatePolicy.'),
      threshold: z.number().int().min(1).optional().describe('N for dual_control/review_required/hold. Default 1 (2 for dual_control).'),
      role: z.string().describe('The haRole a satisfying approval record must carry.'),
      subject_hash: z.string().describe('The sealed artifact\'s sha256: subject hash.'),
      records: z.array(z.record(z.any())).optional().describe('Collected human_accountability_records over this subject. Default: [].'),
      now_iso: z.string().describe('Caller-supplied ISO 8601 clock (determinism; never Date.now() internally).'),
      require_conformant: z.boolean().optional().describe('Require §27.2 structural signature shape on every record (default true).'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ gate_policy, threshold, role, subject_hash, records, now_iso, require_conformant }) => {
    const result = evaluateHaGate({
      gatePolicy: gate_policy, threshold, role, subjectHash: subject_hash,
      records: records || [], nowISO: now_iso,
      requireConformant: require_conformant === undefined ? true : require_conformant,
    });
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
  });

  server.registerTool('ha_bundle_export', {
    title: 'Assemble (and optionally SD-JWT-export) a §27.6 evidence bundle',
    description:
      'Assembles a §27.6 haEvidenceBundle from a subject\'s collected human_accountability_records[] ' +
      '(reviewers, approvers, annotations, exception rationale, timestamps) -- same algorithm as the ' +
      'browser verify.html HA export card (kernels/_haevidence.mjs). Set sd_jwt:true to also export it ' +
      'as a Selective Disclosure JWT (§13.12), signed EdDSA over a fresh ephemeral did:key (generated ' +
      'per call, never reused) -- subject_hash/verification_result/kernel_version/policy_version/' +
      'timestamps/submission_receipt are always-disclosed; reviewers/approvers/annotations/' +
      'exception_rationale/input_hashes are selectively disclosable.',
    inputSchema: {
      subject_hash: z.string().describe('Required. The sha256: subject hash the bundle documents.'),
      records: z.array(z.record(z.any())).optional().describe('human_accountability_records over this subject. Default: [].'),
      input_hashes: z.array(z.string()).optional().describe('sha256: hashes of the inputs the verification ran over. Default: [].'),
      kernel_version: z.string().optional().describe('Version tag of the kernel that produced verification_result.'),
      policy_version: z.string().optional().describe('Version tag of the policy the kernel was evaluated against.'),
      verification_result: z.string().optional().describe('The §16/§18/§20 verdict.'),
      submission_receipt: z.string().optional().describe('Populate ONLY after a real transmission -- never fabricate.'),
      sd_jwt: z.boolean().optional().describe('When true, also return an SD-JWT export of the bundle (default false).'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ subject_hash, records, input_hashes, kernel_version, policy_version, verification_result, submission_receipt, sd_jwt }) => {
    let bundle;
    try {
      bundle = assembleEvidenceBundle({
        subjectHash: subject_hash, records: records || [], inputHashes: input_hashes,
        kernelVersion: kernel_version, policyVersion: policy_version,
        verificationResult: verification_result, submissionReceipt: submission_receipt,
      });
    } catch (e) {
      return toolErrorResult('tool.invalid_args.ha_bundle', { requestId, text: e?.message ?? String(e) });
    }
    const result = { bundle };
    if (sd_jwt) {
      const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
      const issuerDid = await rawPubkeyToDidKey(kp.publicKey);
      result.sd_jwt_export = await exportEvidenceBundleSdJwt(bundle, { privateKey: kp.privateKey, verificationMethod: issuerDid });
    }
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
  });

  server.registerTool('intoto_record_chain_run', {
    title: 'Record a ChainGraph chain run as in-toto links',
    description:
      'Wraps the result of a run_chain call (server/auto compute mode) as standard in-toto links, one per ' +
      'successfully-executed step, plus a generated in-toto layout matching the chain\'s linear topology ' +
      '(each step MATCHes the previous step\'s product). Materials/products are keyed by the step\'s ' +
      'execution_hash; byproducts carries the raw execution_hash. All links and the layout are DSSE-signed ' +
      'with one ephemeral Ed25519 keypair scoped to this call (never persisted) — first shipping instance of ' +
      '"in-toto for MCP" per the 2026 research gap survey. Verify the bundle offline with the in-toto Link ' +
      'Builder & Verifier (chaingraph/intoto-link-builder.html verify tab) or a reference implementation. ' +
      'Steps that did not run (input_required, skipped_by_gate, gpu_browser_only, etc.) are listed in ' +
      'skipped[] rather than silently omitted.',
    inputSchema: {
      run_chain_result: z.record(z.any()).describe('The structuredContent object returned by run_chain (must include chain and steps[]).'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ run_chain_result }) => {
    let bundle;
    try { bundle = await recordChainRunAsLinks(run_chain_result); }
    catch (err) { return toolErrorResult('tool.invalid_args.intoto_bundle', { requestId, text: String(err?.message ?? err) }); }
    return { content: [{ type: 'text', text: JSON.stringify(bundle, null, 2) }], structuredContent: bundle };
  });

  // -------------------------------------------------------------------------
  // build_evidence_pack (AGENTGLUE-BUILD-1, AGENT-GLUE-BUILD-SPEC.md §(a)) -- compositor over the
  // three existing evidence-assembly tools (build_session_receipt, ha_bundle_export,
  // build_disclosure_manifest), calling their SAME in-process functions -- no new hashing path,
  // no reimplementation. One call instead of 4-6 hand-chained round-trips. HA section is omitted
  // (never fabricated) when no ha_records are supplied. Partial failure = whole-call isError, no
  // silent drop of a section.
  // -------------------------------------------------------------------------
  server.registerTool('build_evidence_pack', {
    title: 'Assemble a complete evidence pack in one call',
    description:
      'Composes a session receipt (build_session_receipt logic), an optional §27.6 HA evidence bundle ' +
      '(ha_bundle_export logic, included only when ha_records is supplied and non-empty), and a ' +
      'disclosure manifest (build_disclosure_manifest logic) from one array of already-produced ' +
      'artifacts, all keyed to the same input hashes -- replacing what today takes 4-6 separate tool ' +
      'calls with hand-carried hashes. Calls the same in-process functions those standalone tools use; ' +
      'if any one section fails to build, the whole call fails isError:true with that section\'s own ' +
      'message -- no partial pack. Optionally carries a run_chain decision_trail (per-step reason ' +
      'codes: gate rule id, escalation rule id, input_required cause) as pack-level metadata so an ' +
      'auditor-facing pack answers "why did each step happen" without a second round-trip.',
    inputSchema: {
      artifacts: z.array(z.object({
        execution_hash: z.string().describe('sha256:... -- the OCG artifact hash this entry documents.'),
        tool_id: z.string().optional().describe('The tool_id that produced this artifact, if known.'),
        output_payload: z.record(z.any()).optional().describe('Present when caller has the full artifact, not just its hash.'),
      })).min(1).describe('Already-produced artifacts this pack documents, in call order.'),
      subject_hash: z.string().optional().describe('The sha256: subject hash the pack documents (defaults to artifacts[0].execution_hash if omitted).'),
      ha_records: z.array(z.record(z.any())).optional().describe('§27 human_accountability_records -- omit entirely for no HA section.'),
      kernel_version: z.string().optional().describe('Version tag of the kernel that produced verification_result.'),
      policy_version: z.string().optional().describe('Version tag of the policy the kernel was evaluated against.'),
      verification_result: z.string().optional().describe('The §16/§18/§20 verdict.'),
      submission_receipt: z.string().optional().describe('Populate ONLY after a real transmission -- never fabricate (same rule as ha_bundle_export).'),
      session_id: z.string().optional().describe('Session identifier to embed in the receipt, if the caller tracks one.'),
      framing: z.string().optional().describe('Optional framing context for the session receipt\'s PTG-01 regulator prompt.'),
      room_label: z.string().optional().describe('Label for the disclosure-manifest room.'),
      decision_trail: z.array(z.object({
        order: z.number().int().describe('1-based step order, mirroring the producing run_chain result.'),
        tool_id: z.string().describe('The step\'s tool_id.'),
        status: z.string().describe('Per-step status from the run_chain result.'),
        reason_code: z.string().describe('Closed enum: ran | gate_routed | skipped_by_gate | skipped_by_escalation | input_required | unknown_node | gpu_browser_only | no_kernel_browser_only.'),
        gate_rule_id: z.string().optional().describe('<step_id>#r<index> or <step_id>#default — the gate rule that fired or bypassed this step. Recomputable from the hash-bound decisions[].'),
        decided_by: z.string().optional().describe('step_id of the decision that routed control past this step.'),
        next: z.string().optional().describe('Routing target of the gate decision (a step id, or the terminal "end"/"escalate").'),
        input_required_cause: z.string().optional().describe('The kernel error that made this step input_required.'),
      })).optional().describe('Per-step decision reason trail from the run_chain result (pass its decision_trail — response field or composite_output.decision_trail). Carried verbatim into the pack as pack-level metadata, outside every section hash; omitted entirely when not supplied. See DECISIONTRAIL-1.'),
      sd_jwt: z.boolean().optional().describe('When true, also return an SD-JWT export of the HA bundle (mirrors ha_bundle_export, default false; no-op when ha_records is absent).'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ artifacts, subject_hash, ha_records, kernel_version, policy_version, verification_result, submission_receipt, session_id, framing, room_label, decision_trail, sd_jwt }) => {
    const execution_hashes = artifacts.map((a) => a.execution_hash);
    const tool_ids = artifacts.map((a) => a.tool_id).filter((id) => id !== undefined);
    const effective_subject_hash = subject_hash ?? artifacts[0].execution_hash;

    let session_receipt;
    try {
      session_receipt = await buildSessionReceiptCore({
        execution_hashes,
        tool_ids: tool_ids.length === artifacts.length ? tool_ids : undefined,
        session_id,
        framing,
      });
    } catch (e) {
      return toolErrorResult('tool.invalid_args.evidence_session_receipt', { requestId, vars: { detail: e?.message ?? String(e) } });
    }

    let ha_bundle;
    let sd_jwt_export;
    if (ha_records && ha_records.length > 0) {
      try {
        ha_bundle = assembleEvidenceBundle({
          subjectHash: effective_subject_hash, records: ha_records, inputHashes: execution_hashes,
          kernelVersion: kernel_version, policyVersion: policy_version,
          verificationResult: verification_result, submissionReceipt: submission_receipt,
        });
      } catch (e) {
        return toolErrorResult('tool.invalid_args.evidence_ha_bundle', { requestId, vars: { detail: e?.message ?? String(e) } });
      }
      if (sd_jwt) {
        const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
        const issuerDid = await rawPubkeyToDidKey(kp.publicKey);
        sd_jwt_export = await exportEvidenceBundleSdJwt(ha_bundle, { privateKey: kp.privateKey, verificationMethod: issuerDid });
      }
    }

    const disclosureEntries = artifacts.map((a) => {
      if (a.output_payload !== undefined) {
        const json = JSON.stringify(a.output_payload);
        return { path: a.tool_id ?? a.execution_hash, size: json.length, digest: a.execution_hash, content_type: 'application/json' };
      }
      return { path: a.tool_id ?? a.execution_hash, size: 0, digest: a.execution_hash, content_type: 'application/hash-only' };
    });
    let disclosure_manifest;
    try {
      const { manifest } = await buildDisclosureManifestCore({ room_label, entries: disclosureEntries });
      disclosure_manifest = manifest;
    } catch (e) {
      return toolErrorResult('tool.invalid_args.evidence_disclosure_manifest', { requestId, vars: { detail: e?.message ?? String(e) } });
    }

    const out = {
      session_receipt,
      ...(ha_bundle !== undefined ? { ha_bundle } : {}),
      disclosure_manifest,
      // DECISIONTRAIL-1 — the per-step decision trail rides the PACK (pack-level metadata), not
      // any hashed section: the receipt root hashes execution_hashes, the manifest root hashes
      // its entries, so carrying the trail here moves no digest in the pack. Conditional
      // presence: omitted entirely (not []) when the caller has no trail.
      ...(decision_trail !== undefined ? { decision_trail } : {}),
      ...(sd_jwt_export !== undefined ? { sd_jwt_export } : {}),
      spec: 'AGENT-GLUE-BUILD-SPEC.md §(a)',
    };
    return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out };
  });

  // -------------------------------------------------------------------------
  // anchor_stamp (AGENTGLUE-BUILD-2, AGENT-GLUE-BUILD-SPEC.md §(b)) -- server-to-server call to
  // the anchor-suite MCP endpoint (callAnchorSuiteTool above), the tool an agent currently has NO
  // way to reach: today an agent can build and verify an OCG artifact but cannot anchor one
  // (anchoring is browser-only, anchor.ainumbers.co/sign/sign.html). Verify-only-posture mirror:
  // this tool never mints its own anchor evidence, only relays anchor-suite's real TSA/OTS
  // response, and self-checks anchored_hash equality before reporting success. ANY failure --
  // unreachable, error, timeout, or a mismatch -- returns {ok:false, unanchored:true, reason},
  // NEVER a synthesized binding (the whole point of this spec item: a caller checking .ok before
  // appending to anchor_bindings[] is the safety property, and a fake-but-well-formed binding
  // would pass shape checks and fail only at independent re-verification).
  // -------------------------------------------------------------------------
  server.registerTool('anchor_stamp', {
    title: 'Anchor an execution_hash (or batch) at a real timestamp authority',
    description:
      'Calls the anchor-suite MCP server (server-to-server, not the browser CORS-gated relay) to ' +
      'timestamp one execution_hash, or batch-anchor an array via anchor-suite\'s own anchor_batch ' +
      '(one upstream call per batch, RFC 6962 Merkle root anchored, per-hash merkle_inclusion ' +
      'returned), and shapes the result as literal OCG v0.7 section 20 anchor_bindings entries ready ' +
      'to append to an artifact. Success is only reported after this tool independently confirms ' +
      'anchored_hash (or, for a batch entry, merkle_inclusion.leaf) equals the caller-supplied hash -- ' +
      'it does not merely trust anchor-suite\'s response. On ANY failure -- anchor-suite unreachable, ' +
      'erroring, timing out, or an equality mismatch -- returns {ok:false, unanchored:true, reason} ' +
      'verbatim, never a fabricated binding. Caller-invoked only; not wired into any automatic ' +
      'per-artifact-emission path.',
    inputSchema: {
      execution_hash: z.union([
        z.string().describe('A single sha256:... execution_hash to anchor.'),
        z.array(z.string()).min(2).describe('2+ execution_hash values to batch-anchor in one upstream call (anchor_batch).'),
      ]).describe('The execution_hash(es) to anchor.'),
      authority: z.enum(['rfc3161-tst', 'opentimestamps']).optional()
        .describe('Defaults to whatever anchor-suite\'s own anchor_hash/anchor_batch default to today (currently sigstore for rfc3161-tst) -- this tool does not own or hardcode a preference beyond that mirror.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async ({ execution_hash, authority }) => {
    const normalize = (h) => String(h).replace(/^sha256:/, '').toLowerCase().trim();
    const hashes = Array.isArray(execution_hash) ? execution_hash.map(normalize) : [normalize(execution_hash)];
    if (hashes.some((h) => !/^[0-9a-f]{64}$/.test(h))) {
      const out = { ok: false, unanchored: true, reason: 'execution_hash must be 64 hex chars, optionally sha256:-prefixed.' };
      return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out };
    }
    // Mirrors anchor-suite's own anchor_batch default (sigstore) -- see callAnchorSuiteTool comment.
    const authorities = authority === 'opentimestamps' ? ['opentimestamps'] : ['sigstore'];

    let out;
    if (hashes.length === 1) {
      const call = await callAnchorSuiteTool('anchor_hash', { hash: 'sha256:' + hashes[0], authorities });
      if (!call.ok) {
        out = { ok: false, unanchored: true, reason: call.reason };
      } else {
        const { anchor_bindings, failures } = call.result;
        const binding = Array.isArray(anchor_bindings) ? anchor_bindings[0] : undefined;
        const expected = 'sha256:' + hashes[0];
        if (!binding || binding.anchored_hash !== expected) {
          out = { ok: false, unanchored: true, reason: failures?.[0]?.reason ?? 'anchor-suite returned no binding whose anchored_hash matches execution_hash' };
        } else {
          out = { ok: true, anchor_binding: binding };
        }
      }
    } else {
      const call = await callAnchorSuiteTool('anchor_batch', { hashes: hashes.map((h) => 'sha256:' + h), authorities });
      if (!call.ok) {
        out = { ok: false, unanchored: true, reason: call.reason };
      } else {
        const { anchor_bindings, entries, failures } = call.result;
        if (!Array.isArray(anchor_bindings) || anchor_bindings.length === 0 || !Array.isArray(entries) || entries.length !== hashes.length) {
          out = { ok: false, unanchored: true, reason: failures?.[0]?.reason ?? 'anchor-suite returned an incomplete batch result' };
        } else {
          const mismatch = entries.find((e, i) => e?.hash !== 'sha256:' + hashes[i] || e?.merkle_inclusion?.leaf == null);
          if (mismatch) {
            out = { ok: false, unanchored: true, reason: 'batch entry hash/leaf did not match caller-supplied execution_hash' };
          } else {
            out = {
              ok: true,
              anchor_bindings: entries.map((e) => anchor_bindings.map((b) => ({ ...b, merkle_inclusion: e.merkle_inclusion }))),
            };
          }
        }
      }
    }
    return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out };
  });

  // -------------------------------------------------------------------------
  // OTLP GenAI span tools (OTELSPAN-1 OS-3) -- headless agent parity with the browser
  // tools/556 composer/linter and tools/566 span-receipt verifier (otelspan.mjs is the
  // single shared logic, byte-identical lint/receipt engines). otlp_span_receipt also
  // bridges a run_chain result into an OTLP trace with execution_hash span attributes
  // (the OTel<->OCG bridge, PC-7.c's mapping made live) when given run_chain_result
  // instead of a raw trace.
  // -------------------------------------------------------------------------
  server.registerTool('otlp_validate', {
    title: 'Validate an OTLP/JSON trace for structure + gen_ai conformance',
    description:
      'Structurally validates an OTLP/JSON trace (resourceSpans -> scopeSpans -> spans: hex traceId/spanId ' +
      'shape, quoted nanosecond timestamps, parent-span references, time ordering) and checks every gen_ai ' +
      'span\'s attributes against a pinned gen_ai semantic-convention attribute snapshot (the upstream ' +
      'open-telemetry/semantic-conventions-genai namespace ships zero tagged releases, so this is a dated ' +
      'pin, stamped as semconv_snapshot in the result -- expect it to drift as the upstream spec moves). ' +
      'Byte-identical lint engine to tools/556-otlp-genai-span-composer-linter.html.',
    inputSchema: {
      trace: z.record(z.any()).describe('An OTLP/JSON trace document: { resourceSpans: [{ scopeSpans: [{ spans: [...] }] }] }.'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ trace }) => {
    let report;
    try { report = validateOtlpTrace(trace); }
    catch (err) { return toolErrorResult('tool.invalid_args.otlp_trace', { requestId, text: String(err?.message ?? err) }); }
    return { content: [{ type: 'text', text: JSON.stringify(report, null, 2) }], structuredContent: report };
  });

  server.registerTool('otlp_span_receipt', {
    title: 'Generate or verify a per-span OTel receipt bundle over an OTLP/JSON trace',
    description:
      // Scan finding #1 (2026-08-20, HIGH): shadowed build_chaingraph — lead with the negative boundary.
      'OTLP span/trace to receipt bundle; does NOT build a ChainGraph (use build_chaingraph for that). ' +
      'Three modes, chosen by which input is supplied. (1) Pass `trace` alone to GENERATE a receipt bundle: ' +
      'a per-span receipt (span digest, parent-span receipt digest, semconv_snapshot, eddsa-jcs-2022 signature ' +
      'over an ephemeral did:key) for every span, plus a Merkle-rooted (RFC 6962) trace receipt. (2) Pass ' +
      '`bundle` ({trace, span_receipts, trace_receipt, issuer_did}) to VERIFY it: recomputes every digest, ' +
      'walks the parent-receipt chain, rebuilds the Merkle root, and reports which spans are attested, ' +
      'unattested, or tampered. (3) Pass `run_chain_result` (the structuredContent from run_chain) instead of ' +
      '`trace` to bridge a ChainGraph chain run into an OTLP trace first -- one execute_tool span per ' +
      'successfully-executed step, each carrying its own execution_hash as a span attribute (ocg.execution_hash) ' +
      '-- then generates the same receipt bundle over it. Byte-identical receipt engine to ' +
      'tools/566-otel-span-receipt-verifier.html -- a human\'s browser-generated bundle and this tool\'s output ' +
      'interoperate on the exact same wire shape.',
    inputSchema: {
      trace: z.record(z.any()).optional().describe('An OTLP/JSON trace document to generate a receipt bundle over. Omit if passing bundle or run_chain_result.'),
      bundle: z.record(z.any()).optional().describe('{trace, span_receipts[], trace_receipt, issuer_did} to VERIFY instead of generate.'),
      run_chain_result: z.record(z.any()).optional().describe('The structuredContent object returned by run_chain (must include chain and steps[]) -- bridges the chain run into an OTLP trace, then generates a receipt bundle over it.'),
      service: z.string().optional().describe('resource service.name to stamp when bridging run_chain_result into a trace. Defaults to "ainumbers-chaingraph-worker".'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ trace, bundle, run_chain_result, service }) => {
    try {
      if (bundle) {
        const report = await verifySpanReceiptBundle(bundle);
        return { content: [{ type: 'text', text: JSON.stringify(report, null, 2) }], structuredContent: report };
      }
      let effectiveTrace = trace;
      let bridge = null;
      if (!effectiveTrace && run_chain_result) {
        const bridged = chainRunToOtlpTrace(run_chain_result, { service });
        effectiveTrace = bridged.trace;
        bridge = { chain: bridged.chain, step_count: bridged.step_count, skipped: bridged.skipped };
      }
      if (!effectiveTrace) throw new Error('Pass one of trace, bundle, or run_chain_result.');
      const result = await generateSpanReceiptBundle(effectiveTrace);
      const out = bridge ? { ...result, bridge } : result;
      return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out };
    } catch (err) {
      return toolErrorResult('tool.invalid_args.otlp_input', { requestId, text: String(err?.message ?? err) });
    }
  });

  // -------------------------------------------------------------------------
  // Redline diff / verify (RL-3) -- headless agent parity with the browser text
  // redline workbench + verifier (tools/552-text-redline-workbench.html, RL-1/RL-2).
  // Same algorithm ported to redline.mjs (same discipline as checkrun.mjs/_checklist.mjs
  // above) -- byte-identical hunk digests to the browser tool for the same inputs is
  // what lets an agent's diff receipt (minted here) and a human's hunk/disposition
  // receipts (minted in the browser) interleave on one document and both verify
  // end-to-end via redline_verify, regardless of which side minted which receipt.
  // -------------------------------------------------------------------------
  server.registerTool('redline_diff', {
    title: 'Diff an original vs. proposed revision and mint a diff receipt',
    description:
      'An agent proposes an edit: diffs original text/markdown against its own revised version and returns ' +
      'the line-level hunks plus a diff receipt (original/revised digests, diff-algorithm declaration, per-hunk ' +
      'digests). Byte-identical to what the tools/552 browser workbench computes for the same inputs -- a human ' +
      'can paste the SAME original/revised text into that workbench, disposition each hunk (accept/reject/comment), ' +
      'and their resulting hunk/disposition receipts will reference this diff_receipt\'s execution_hash. Pass the ' +
      'whole bundle (this diff_receipt + the human\'s hunk_receipts + disposition_receipt) to redline_verify to ' +
      'check the interleaved chain end-to-end.',
    inputSchema: {
      original: z.string().describe('Original text or markdown document.'),
      revised: z.string().describe('Proposed revised text or markdown document.'),
      generated_at: z.string().optional().describe('ISO 8601 timestamp (caller-supplied for determinism). Defaults to the call time.'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ original, revised, generated_at }) => {
    if (typeof original !== 'string' || typeof revised !== 'string') {
      return toolErrorResult('tool.invalid_args.redline_strings', { requestId });
    }
    const result = await runAgentDiff({ original, revised, generated_at: generated_at || new Date().toISOString() });
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
  });

  server.registerTool('redline_verify', {
    title: 'Verify a redline receipt bundle against the original + revised text',
    description:
      'Recomputes a redline review from scratch: the diff (from the pasted original+revised text), the ' +
      'diff_receipt\'s execution_hash, every hunk_receipt\'s digest/execution_hash/chain-link (in the order ' +
      'supplied -- entries may be minted by an agent, a human, or both interleaved), the disposition_receipt\'s ' +
      'execution_hash, and the accepted-text digest. Returns valid:true/false, a per-check breakdown, and ' +
      'broken_hunk (the zero-based index of the first divergence, or null) -- never trusts a bundle claim ' +
      'without checking it against a fresh recomputation.',
    inputSchema: {
      original: z.string().describe('Original text or markdown document.'),
      revised: z.string().describe('Revised text or markdown document.'),
      bundle: z.object({
        diff_receipt: z.record(z.any()).describe('The diff receipt (from redline_diff or the browser workbench).'),
        hunk_receipts: z.array(z.record(z.any())).describe('Ordered hunk disposition receipts, one per hunk index.'),
        disposition_receipt: z.record(z.any()).describe('The closing disposition receipt binding the accepted-text digest.'),
      }).describe('The redline receipt bundle to verify.'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ original, revised, bundle }) => {
    const result = await redlineVerifyBundle(original, revised, bundle);
    const out = { valid: result.ok, checks: result.checks, broken_hunk: result.brokenHunk, accepted_text_digest: result.accepted_text_digest ?? null };
    return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out };
  });

  server.registerTool('lei_kyb_check', {
    title: 'Live LEI data-quality grading with GLEIF fetch',
    description:
      'Fetches an entity\'s live GLEIF LEI record (api.gleif.org -- the worker\'s only egress target for ' +
      'this tool, RULINGS-2026-07-19-EGRESS-APEX.md R1) and grades it across six GLEIF data-quality ' +
      'dimensions -- registration status, renewal timeliness, corroboration level, entity status, Level-2 ' +
      'parent disclosure, address completeness -- using the SAME deterministic grader as the tools/551 ' +
      'browser workbench (pasting the same record there reproduces identical grades). Returns per-dimension ' +
      'grades, a composite, and a receipt with source provenance (url, retrieved_at, response_digest). This ' +
      'is an ASSERTED FETCH, not a zkTLS proof of origin, and grades DATA QUALITY only -- never ' +
      'creditworthiness, sanctions status, or entity legitimacy.',
    inputSchema: {
      lei: z.string().describe('20-character ISO 17442 Legal Entity Identifier to look up.'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async ({ lei }) => {
    const result = await runLeiKybCheck({ lei });
    if (result.isError) {
      // A1: the retry answer is a property of the CAUSE — a GLEIF 404 is deterministic (false),
      // a network/5xx lookup failure is upstream-unavailable (true), validation is false.
      const name = result.notFound === true ? 'tool.unknown_name.gleif_record'
        : result.notFound === false ? 'tool.upstream_unavailable'
        : 'tool.invalid_args.lei_lookup';
      return toolErrorResult(name, { requestId, text: result.error });
    }
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
  });

  server.registerTool('acdc_said_check', {
    title: 'Recompute ACDC / vLEI credential SAIDs (structural integrity)',
    description:
      'Agent-facing mirror of the tools/553 browser workbench (VS-1) -- recomputes the self-addressing ' +
      'identifiers (SAIDs) of a pasted ACDC / vLEI credential JSON (top-level "d" plus any nested a/e/r ' +
      'blocks) under the KERI/CESR Blake3-256 ("E") or SHA2-256 ("I") derivation codes, and cross-checks ' +
      'the declared schema SAID ("s") against a pinned table of 6 official GLEIF vLEI schema SAIDs. Reuses ' +
      'the SAME vendored SAID-check module as T553 -- the same credential produces byte-identical findings ' +
      'in either surface. Returns per-field match/mismatch/unsupported/unknown findings plus a receipt. ' +
      'This is a STRUCTURAL check only -- NOT the KERI chain of trust, NOT issuer authority, NOT revocation ' +
      'state. No network egress.',
    inputSchema: {
      credential: z.record(z.any()).describe('ACDC / vLEI credential JSON object (v, d, i, ri, s, a, e, r fields).'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ credential }) => {
    const result = await runAcdcSaidCheck({ credential });
    if (result.isError) return toolErrorResult('tool.invalid_args.acdc_credential', { requestId, text: result.error });
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
  });

  // -------------------------------------------------------------------------
  // Workbook tools (WB-4) -- agent-facing parity with the browser workbook
  // (tools/554-workbook-table-editor.html, WB-1/2/3). Reuses WB-1's headless
  // core (./workbook/workbook.mjs, vendored verbatim from chaingraph/workbook/)
  // -- same tokenizer/evaluator/CSV/digest, no second implementation, so a
  // digest computed here always matches the same input digested in the browser.
  // -------------------------------------------------------------------------
  const wbCellsSchema = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .describe('Map of A1-style cell ref (e.g. "B2") to raw value -- a formula string starts with "=" (e.g. "=SUM(A1:A3)"), anything else is a literal.');

  function buildWorkbookFromCells(cells) {
    const wb = createWorkbook();
    for (const [ref, raw] of Object.entries(cells)) setCell(wb, ref, raw);
    recalc(wb);
    return wb;
  }

  // artifact-envelope output mode (WB-BRIDGE-1) -- shared by all three workbook
  // tools below. Same kernel/hash path as tools/554's "Export as OCG Artifact"
  // button (chaingraph/workbook/workbook.mjs exportArtifact(), vendored
  // verbatim into ./workbook/workbook.mjs by generate.mjs): a caller who wants
  // a hash-stable, IPE-shaped artifact instead of a bare values/digest payload
  // sets as_artifact:true. provenance fields sit OUTSIDE execution_hash, same
  // determinism contract as the browser tool.
  const provenanceSchema = z.object({
    source_description: z.string().optional().describe('Free-text description of what this sheet is (provenance, not hashed).'),
    created_by: z.string().optional().describe('Identity slot for who/what produced this sheet -- free text or did:key (provenance, not hashed).'),
  }).optional().describe('Optional provenance metadata, only used when as_artifact is true. Never affects execution_hash.');
  const asArtifactSchema = z.boolean().optional().describe(
    'When true, returns a full OpenChainGraph v0.4 artifact (policy_parameters/output_payload/execution_hash/' +
    'provenance) via the same exportArtifact() path as the tools/554 browser workbook\'s "Export as OCG ' +
    'Artifact" button, instead of this tool\'s normal bare payload. Default false.'
  );
  async function buildArtifactResult(wb, meta) {
    const artifact = await wbExportArtifact(wb, meta || {});
    return { content: [{ type: 'text', text: JSON.stringify(artifact, null, 2) }], structuredContent: artifact };
  }

  server.registerTool('workbook_evaluate', {
    title: 'Evaluate workbook cells (formulas + literals) and return computed values',
    description:
      'Feeds a set of A1-style cells (formulas and/or literals) through the SAME headless evaluator the ' +
      'tools/554 browser workbook uses -- topo-sorted dependency graph, ~20 functions (SUM AVG MIN MAX COUNT ' +
      'COUNTIF IF AND OR NOT ROUND ABS CONCAT LEN LEFT RIGHT TRIM UPPER LOWER SUMIF), cycles resolve to ' +
      '"#CYCLE!" and any non-finite result to "#NUM!" rather than propagating. Returns the computed value of ' +
      'every supplied cell -- pure, no digest, no receipt -- unless as_artifact is true, in which case it ' +
      'returns a full OCG v0.4 artifact instead (see as_artifact).',
    inputSchema: { cells: wbCellsSchema, as_artifact: asArtifactSchema, provenance: provenanceSchema },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ cells, as_artifact, provenance }) => {
    let wb;
    try { wb = buildWorkbookFromCells(cells); } catch (e) {
      const msg = e instanceof WorkbookError ? e.message : String(e?.message || e);
      return toolErrorResult('tool.invalid_args.workbook', { requestId, text: msg });
    }
    if (as_artifact) return buildArtifactResult(wb, provenance);
    const values = {};
    for (const ref of Object.keys(cells)) values[ref] = wb.cells[ref] ? wb.cells[ref].value : null;
    return { content: [{ type: 'text', text: JSON.stringify(values, null, 2) }], structuredContent: { values } };
  });

  server.registerTool('workbook_range_digest', {
    title: 'Digest a workbook range into a Spreadsheet Input Manifest range fragment',
    description:
      // Scan finding #1 (2026-08-20, HIGH): shadowed emit_chaingraph_artifact — lead with the negative boundary.
      'Spreadsheet-range digest only; NOT the general artifact emitter (use emit_chaingraph_artifact ' +
      'to wrap arbitrary computation output — this tool\'s as_artifact mode covers whole-sheet workbook runs only). ' +
      'Evaluates the supplied cells (same evaluator as workbook_evaluate) and computes a canonical ' +
      'values_digest over one A1-style range (e.g. "B2:D9") -- the exact `executionHash(values, {})` path ' +
      'the rest of OCG uses, per chaingraph/workbook/INPUT-MANIFEST.md (WB-2). Returns one `ranges[]` ' +
      'fragment of the Spreadsheet Input Manifest schema; assemble the full manifest (source.csv_digest, ' +
      'produced_by/produced_at) around it. Same range digested from the same cells in the tools/554 browser ' +
      'workbook always produces the same values_digest -- unless as_artifact is true, in which case it returns ' +
      'a full OCG v0.4 artifact over the WHOLE sheet instead of a single-range fragment (see as_artifact).',
    inputSchema: {
      cells: wbCellsSchema,
      range: z.string().describe('A1-style cell or range reference to digest, e.g. "B2" or "B2:D9".'),
      semantics: z.string().optional().describe('Free-text pointer describing what this range means to the consuming policy_parameters.'),
      as_artifact: asArtifactSchema,
      provenance: provenanceSchema,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ cells, range, semantics, as_artifact, provenance }) => {
    let wb;
    try { wb = buildWorkbookFromCells(cells); } catch (e) {
      const msg = e instanceof WorkbookError ? e.message : String(e?.message || e);
      return toolErrorResult('tool.invalid_args.workbook', { requestId, text: msg });
    }
    if (as_artifact) return buildArtifactResult(wb, provenance);
    let values_digest;
    try { values_digest = await wbRangeDigest(wb, range); } catch (e) {
      const msg = e instanceof WorkbookError ? e.message : String(e?.message || e);
      return toolErrorResult('tool.invalid_args.workbook', { requestId, text: msg });
    }
    const result = { ref: range, values_digest, semantics: semantics ?? null };
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
  });

  server.registerTool('workbook_csv_parse', {
    title: 'Parse strict RFC 4180 CSV into workbook cells',
    description:
      'Parses CSV text with the SAME strict RFC 4180 parser as the tools/554 browser workbook -- quoted ' +
      'fields, embedded quotes/commas/newlines, CRLF -- and REJECTS malformed input rather than repairing it ' +
      '(deterministic beats forgiving for hash-stable digests). Numeric-looking and TRUE/FALSE cells are ' +
      'type-coerced; everything else stays a string. Returns the resulting A1-style cells (raw + evaluated ' +
      'value) plus the sheet\'s row/column extent, ready for workbook_evaluate or workbook_range_digest -- ' +
      'unless as_artifact is true, in which case it returns a full OCG v0.4 artifact instead (see as_artifact).',
    inputSchema: { csv: z.string().describe('CSV text to parse.'), as_artifact: asArtifactSchema, provenance: provenanceSchema },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ csv, as_artifact, provenance }) => {
    let wb;
    try { wb = csvToWorkbook(csv); } catch (e) {
      const msg = e instanceof WorkbookError ? e.message : String(e?.message || e);
      return toolErrorResult('tool.invalid_args.workbook', { requestId, text: msg });
    }
    if (as_artifact) return buildArtifactResult(wb, provenance);
    const cells = {};
    for (const [ref, cell] of Object.entries(wb.cells)) cells[ref] = { raw: cell.raw, value: cell.value };
    const result = { cells, rows: wb.rows, cols: wb.cols };
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
  });

  // XLR-4 (WORKBOOK-ROUNDTRIP-BUILD-SPEC.md) -- agent-facing mirror of the XLR-2
  // browser comparator. SAME signature and SAME module (./workbook/roundtrip-verify.mjs,
  // vendored verbatim from chaingraph/workbook/ by generate.mjs) as the site tool --
  // no forked logic, so the same manifest + pasted text always produce the same receipt
  // in either surface.
  server.registerTool('workbook_roundtrip_verify', {
    title: 'Verify a pasted-back Excel round-trip against a Spreadsheet Input Manifest',
    description:
      'Compares a WB-2 Spreadsheet Input Manifest (expected digests) against pasted-back CSV/TSV text per ' +
      'manifest range (observed, e.g. after a recompute in Excel) and returns an XLR-1 round-trip receipt -- ' +
      '`result: "match"|"mismatch"` plus a `mismatches[]` cell list when expected_by_ref text is also supplied. ' +
      'SAME comparator module as the tools/ round-trip page (XLR-2/XLR-3) -- byte-identical receipt for the ' +
      'same inputs. Paste-intake is untrusted: finite-gate (#NUM! for NaN/Infinity) and CSV-injection ' +
      'sanitization apply identically to WB-1\'s CSV import. Verify-only -- never operates Excel, never ingests .xlsx.',
    inputSchema: {
      manifest: z.record(z.any()).describe('WB-2 Spreadsheet Input Manifest object (input-manifest.schema.json) -- the expected side.'),
      observed_by_ref: z.record(z.string(), z.string()).describe('Map of manifest range ref -> pasted-back CSV/TSV text for that range (e.g. { "B2:C3": "10,widget\\r\\n20,gadget\\r\\n" }). One entry required per manifest.ranges[].ref.'),
      expected_by_ref: z.record(z.string(), z.string()).optional().describe('OPTIONAL map of manifest range ref -> the actual expected CSV/TSV text (e.g. the pq-export the manifest was built from). Supplying it resolves a digest mismatch to per-cell mismatches[] entries instead of a single range-level entry.'),
      produced_by: z.string().describe('Identity slot for who/what produced this receipt -- required, no default (pure: no identity read).'),
      produced_at: z.string().describe('ISO-8601 timestamp -- required, no default (pure: no wall-clock read).'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ manifest, observed_by_ref, expected_by_ref, produced_by, produced_at }) => {
    let result;
    try {
      result = await verifyRoundtrip(manifest, observed_by_ref, { expectedByRef: expected_by_ref, producedBy: produced_by, producedAt: produced_at });
    } catch (e) {
      const msg = e instanceof WorkbookError ? e.message : String(e?.message || e);
      return toolErrorResult('tool.invalid_args.workbook', { requestId, text: msg });
    }
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
  });

  // -------------------------------------------------------------------------
  // ISO 20022 workbench tools (IW-4) -- agent-facing parity with the browser
  // schema-subset validator / camt.053 workbench (tools/555, tools/565, IW-1/IW-3).
  // Same field tables, facet checks, and match engine ported to iso20022-wb.mjs
  // (same discipline as redline.mjs/checkrun.mjs) -- byte-identical results to the
  // browser tools for the same inputs. HARD FENCE (SPEC §8): prepare/validate/hash/
  // receipt only -- never generates or transmits a live ISO 20022 message.
  // -------------------------------------------------------------------------
  server.registerTool('pain001_validate', {
    title: 'Validate a pain.001.001.09 message against the schema-subset table',
    description:
      'Validates a pain.001.001.09 customer credit transfer initiation XML document against the same ' +
      'hand-derived schema-subset table as the tools/555 browser validator -- structural (mandatory fields), ' +
      'facet (IBAN mod-97, BIC format, ISO 4217 currency, decimal/date patterns), and batch-total cross-checks ' +
      '(NbOfTxs vs. actual transaction count, CtrlSum vs. sum of InstdAmt). Byte-identical error set to the ' +
      'browser tool for the same input. Subset validation, not full XSD conformance -- prepare/validate only, ' +
      'never transmits or generates a live payment message.',
    inputSchema: { xml: z.string().describe('pain.001.001.09 XML document text to validate.') },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ xml }) => {
    if (typeof xml !== 'string') return toolErrorResult('tool.invalid_args.xml_string', { requestId });
    const result = validatePain001(xml);
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
  });

  server.registerTool('camt053_parse', {
    title: 'Parse and structurally validate a camt.053.001 bank statement',
    description:
      'Parses a camt.053.001 bank-to-customer statement XML document with the same schema-subset structural ' +
      'and facet checks as the tools/565 browser reconciliation workbench (IBAN mod-97, BIC, currency, date/' +
      'decimal facets), returning the extracted statement (message id, statement id, account IBAN/currency, ' +
      'balances, entries) on success or the structural error list on failure. Byte-identical extraction to the ' +
      'browser tool for the same input. Read-only parse -- feed the result to recon_match for reconciliation.',
    inputSchema: { xml: z.string().describe('camt.053.001 XML statement document text to parse.') },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ xml }) => {
    if (typeof xml !== 'string') return toolErrorResult('tool.invalid_args.xml_string', { requestId });
    let result;
    try { result = parseCamt053(xml); }
    catch (e) {
      const msg = e instanceof XmlParseError ? e.message : String(e?.message || e);
      return toolErrorResult('tool.invalid_args.camt_xml', { requestId, text: msg });
    }
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
  });

  server.registerTool('recon_match', {
    title: 'Match a camt.053 statement against a counterpart expectation set',
    description:
      'Parses a camt.053.001 statement (same schema-subset checks as camt053_parse) and a counterpart ' +
      'expectation set (CSV, header EndToEndId,Amount,Currency,Date -- same strict RFC 4180 parser as the ' +
      'WORKBOOK-1 CSV tools), then runs the SAME deterministic match engine as the tools/565 browser workbench: ' +
      'EndToEndId exact match first (statement order), then amount+date tolerance + currency match (first ' +
      'unmatched expectation in CSV order). Returns matches, exceptions (unmatched entries/expectations), and a ' +
      'reconciliation receipt (statement digest, expectation-set digest, match-rule declaration, counts, ' +
      'exception digests, execution_hash) -- byte-identical to the browser tool for the same inputs. Prepare/' +
      'hash/receipt only; per-exception disposition receipts are the browser workbench\'s interactive follow-on.',
    inputSchema: {
      statement_xml: z.string().describe('camt.053.001 XML statement document text.'),
      expectations_csv: z.string().describe('Counterpart expectations, CSV with header EndToEndId,Amount,Currency,Date.'),
      amount_tolerance: z.number().optional().describe('Absolute amount-match tolerance (default 0.01).'),
      date_tolerance_days: z.number().optional().describe('Date-match tolerance in days (default 0).'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ statement_xml, expectations_csv, amount_tolerance, date_tolerance_days }) => {
    if (typeof statement_xml !== 'string' || typeof expectations_csv !== 'string') {
      return toolErrorResult('tool.invalid_args.recon_strings', { requestId });
    }
    const result = await reconMatch({ statement_xml, expectations_csv, amount_tolerance, date_tolerance_days });
    if (result.isError) return toolErrorResult('tool.invalid_args.recon_inputs', { requestId, text: result.error });
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
  });

  // -------------------------------------------------------------------------
  // MCP Prompts — curated human slash-commands (~12 flagship journeys).
  // Chains are agent-reachable via find_chain; these Prompts are for human /slash use.
  // (The 283 auto-derived chain Prompts were removed — they were agent-invisible anyway
  // per MCP spec and bloated prompts/list. find_chain replaces them for agents.)
  // Each prompt returns a structured step-by-step workflow message so any MCP
  // client can walk a user through a complete AINumbers chain end-to-end.
  // Zero server-side execution -- browser tools remain the deterministic layer.
  // -------------------------------------------------------------------------

  // Prompt registration wrapper: dedupe by name so a hand-authored prompt and an auto-derived one
  // can never collide (a duplicate prompt name would 500 the /mcp handshake). First-registered wins —
  // the rich hand-authored prompts below run before the auto-derive loop, so they override.
  const _promptNames = new Set();
  const regPrompt = (name, cfg, handler) => {
    if (_promptNames.has(name)) return;
    _promptNames.add(name);
    server.registerPrompt(name, cfg, handler);
  };

  regPrompt('aml_programme_workflow', {
    title: 'AML Programme Assembly Workflow',
    description: 'Step-by-step workflow for assembling a complete AML programme using AINumbers browser tools (T110 > T116 > T119 > T131). Returns an orchestration guide; the full audited run is available at the AML Programme Composer.',
    argsSchema: {
      entity_type:        z.string().optional().describe('Type of entity (e.g. bank, EMI, VASP, MSB). Scopes risk-tier calibration.'),
      jurisdiction:       z.string().optional().describe('Primary regulatory jurisdiction (e.g. UK, EU, US). Scopes AML framework references.'),
      synthetic_profile:  z.string().optional().describe('Synthetic customer profile description for Step 1 risk rating (never real PII).'),
    },
  }, async ({ entity_type, jurisdiction, synthetic_profile }) => {
    const scope = [entity_type, jurisdiction].filter(Boolean).join(', ');
    return {
      description: 'AML Programme workflow -- T110 > T116 > T119 > T131, composite Policy Mandate export.',
      messages: [{
        role: 'user',
        content: { type: 'text', text:
          'Walk me through assembling a complete AML programme using AINumbers\' deterministic browser tools.' +
          (scope ? ' Scope: ' + scope + '.' : '') +
          ' All tools run client-side -- zero PII, zero network. Use synthetic data only.\n\n' +
          'Step 1 -- Customer Risk Rating: call `customer_risk_rating`' +
          (synthetic_profile ? ' with this synthetic profile: ' + synthetic_profile : ' with a synthetic customer profile') +
          '. Returns risk_tier and composite_score.\n\n' +
          'Step 2 -- Build workflow links: call `build_workflow_links` with chain "aml-programme". ' +
          'Returns the ordered deep-link set (T110 > T116 > T119 > T131) and the composer URL.\n\n' +
          'Step 3 -- Full orchestrated run: open the AML Programme Composer at ' +
          BASE_URL + '/guides/aml-programme-composer.html. ' +
          'It loads all four stages in one page, maps stage outputs forward, captures each Policy Mandate, ' +
          'and exports a composite AML Policy Mandate with per-stage audit trail.\n\n' +
          'After the run: present the composite mandate JSON for agentic pipeline guardrails or regulatory audit. ' +
          'Recommend re-running after any material change to the customer risk appetite or rule set.',
        },
      }],
    };
  });


  regPrompt('dora_readiness_workflow', {
    title: 'DORA ICT Readiness Workflow',
    description: 'Step-by-step DORA ICT readiness workflow: run the diagnostic triage, then the orchestrated composer (T300 > T304 > T307 > T310), export composite Policy Mandate.',
    argsSchema: {
      entity_type: z.string().optional().describe('Type of financial entity (e.g. credit institution, payment institution, investment firm, insurance undertaking)'),
      jurisdiction: z.string().optional().describe('Primary jurisdiction -- EU member state or "EU-wide"'),
    },
  }, async ({ entity_type, jurisdiction }) => {
    const scope = [entity_type, jurisdiction].filter(Boolean).join(', ');
    return {
      description: 'DORA readiness workflow -- diagnostic triage + T300 > T304 > T307 > T310 composer, composite mandate export.',
      messages: [{ role: 'user', content: { type: 'text', text:
        'Walk me through a complete DORA ICT risk readiness assessment using AINumbers browser tools.' +
        (scope ? ' Scope: ' + scope + '.' : '') +
        ' All tools run client-side -- zero PII, zero network.\n\n' +
        'Step 1 -- Triage with the DORA Readiness Diagnostic: open ' +
        BASE_URL + '/guides/dora-readiness-diagnostic.html. ' +
        'Complete the 30-question self-assessment. It returns a grade (A-F), score_pct, domain_scores across five ICT domains, and a prioritised gap list.\n\n' +
        'Step 2 -- Build workflow links: call `build_workflow_links` with chain "dora-readiness". ' +
        'Returns the ordered deep-link set (T300 > T304 > T307 > T310) and the composer URL.\n\n' +
        'Step 3 -- Full orchestrated run: open the DORA Readiness Composer at ' +
        BASE_URL + '/guides/dora-readiness-composer.html. ' +
        'If loaded from the diagnostic via the "Run DORA chain" button the composer is pre-seeded with the gap findings. ' +
        'It runs Stage 1 ICT risk gap analysis (T300), Stage 2 resilience testing design (T304), Stage 3 proportionality assessment (T307), and Stage 4 AP2 DORA Policy Mandate build (T310). ' +
        'Outputs map forward between stages automatically.\n\n' +
        'After the run: present the composite DORA Policy Mandate JSON (mandate_type: compliance_control, regulatory framework: DORA EU 2022/2554) for NCA submission support or internal ICT governance audit. ' +
        'Recommend re-running after any material change to ICT estate, third-party dependencies, or NCA guidance.',
      }}],
    };
  });

  regPrompt('pi_emi_authorisation_workflow', {
    title: 'PI/EMI Authorisation — PSD2/PSRs Workflow',
    description: 'Walk a UK/EU fintech through the PI/EMI authorisation chain: FCA/EBA authorisation readiness, EMI capital requirements, PI own funds, PSP safeguarding, and PSR APP reimbursement liability.',
    argsSchema: {},
  }, async () => {
    return {
      description: 'PI/EMI Authorisation PSD2/PSRs workflow -- T404 > T405 > T418 > T269 > T406, composite Policy Mandate export.',
      messages: [{ role: 'user', content: { type: 'text', text:
        'You are helping a UK/EU fintech or payments startup through FCA Payment Institution or E-Money Institution authorisation using AINumbers deterministic tools. ' +
        'All tools run client-side -- zero PII, zero network. Use synthetic or anonymised firm data only.\n\n' +
        'Step 1 -- Build workflow links: call `build_workflow_links` with chain "pi-emi-authorisation". Returns the ordered deep-link set (T404 > T405 > T418 > T269 > T406) and the composer URL.\n\n' +
        'Stage 1 (T404) assesses PI authorisation readiness against PSRs 2017 Schedule 2: programme of operations, safeguarding, governance, and risk management gaps. ' +
        'Stage 2 (T405) calculates EMI initial capital (EUR 350,000 full / EUR 50,000 small) and ongoing own funds under EMD2 Methods A, B, and C. ' +
        'Stage 3 (T418) calculates PI own funds requirements under PSD2 Article 9 / PSRs 2017; the higher of Methods A, B, and C applies at all times. ' +
        'Stage 4 (T269) assesses PSP customer fund safeguarding: segregation method vs. insurance/guarantee method; identifies shortfalls and FCA monitoring gaps. ' +
        'Stage 5 (T406) models PSR Mandatory APP reimbursement liability (effective 7 Oct 2024): Sending PSP / Receiving PSP 50/50 split up to GBP 85,000 per claim. Mandate type: compliance_control.\n\n' +
        'Authorisation timeline note: FCA PI authorisation typically takes 3-6 months from complete application. Critical gaps from Stage 1 must be remediated before submission. ' +
        'Safeguarding arrangements (Stage 4) must be live before any customer funds are received.\n\n' +
        'After the run: present the composite Policy Mandate JSON as the PI/EMI authorisation readiness record. Re-run annually or on any material change to business model, payment volumes, or authorisation scope.',
      }}],
    };
  });

  regPrompt('crypto_tax_reporting_workflow', {
    title: 'Crypto-Asset Tax Reporting Workflow (CARF / DAC8 / 1099-DA)',
    description: 'Walk a CASP or tax team through end-to-end crypto-asset tax reporting: CARF/DAC8 reportable classification, cost-basis and gain/loss calculation, IRS Form 1099-DA assembly, and CASP readiness scoring. Covers OECD CARF (52 jurisdictions, effective 1 Jan 2026), EU DAC8 (FY2026, first reports 31 Jan 2027), and US TD 9996 1099-DA (gross proceeds from 1 Jan 2025, basis from 1 Jan 2026). ⚠ US-CARF exchange not effective until 2027.',
    argsSchema: {
      entity_type:    z.string().optional().describe('Type of entity (e.g. CEX, DEX, custodian, brokerage, CASP). Scopes reportable obligations.'),
      jurisdiction:   z.string().optional().describe('Primary jurisdiction(s) (e.g. EU, UK, US, OECD). Determines which frameworks apply.'),
      tax_year:       z.string().optional().describe('Tax year under review (e.g. 2025, 2026). Affects 1099-DA good-faith relief and SBIE transitional rates.'),
    },
  }, async ({ entity_type, jurisdiction, tax_year }) => {
    const scope = [entity_type, jurisdiction, tax_year ? 'FY' + tax_year : null].filter(Boolean).join(', ');
    return {
      description: 'Crypto-asset tax reporting workflow: T465 CARF/DAC8 classifier > T466 cost-basis calc > T467 Form 1099-DA generator > T468 CASP readiness scorer.',
      messages: [{ role: 'user', content: { type: 'text', text:
        'Walk me through end-to-end crypto-asset tax reporting' + (scope ? ' for ' + scope : '') + ' using AINumbers tools.\n\n' +
        'Step 1 — CARF/DAC8 Reportable Classifier (T465): open https://ainumbers.co/tools/465-carf-dac8-reportable-classifier.html. ' +
        'Classify each user and transaction as reportable or not under OECD CARF and EU DAC8. ' +
        'CARF applies in 52 jurisdictions from 1 Jan 2026. DAC8: EU FY2026, first reports 31 Jan 2027. ' +
        'Export the classification Policy Mandate before proceeding.\n\n' +
        'Step 2 — Crypto Cost-Basis & Gain/Loss Calculator (T466): open https://ainumbers.co/tools/466-crypto-cost-basis-gain-calculator.html. ' +
        'Compute cost basis (FIFO, LIFO, specific ID) and short/long-term gain/loss per IRC §1222 for each reportable disposal. ' +
        'Rev. Proc. 2024-28 per-wallet basis tracking applies from 2025. ' +
        'Export the gain/loss schedule Policy Mandate.\n\n' +
        'Step 3 — Form 1099-DA Generator (T467): open https://ainumbers.co/tools/467-form-1099-da-generator.html. ' +
        'Assemble IRS Form 1099-DA records (Box 1a–1e, Box 2 term, Box 3 asset identifier) per TD 9996. ' +
        'Good-faith transitional penalty relief applies for 2025 (IRS Notice 2025-7). ' +
        'Export filing-ready CSV and Policy Mandate.\n\n' +
        'Step 4 — CASP Tax Reporting Readiness Scorer (T468): open https://ainumbers.co/tools/468-casp-tax-reporting-readiness-scorer.html. ' +
        'Score readiness across 5 domains: due diligence & customer ID, data completeness, technical infrastructure, governance, and US compliance. ' +
        'Export the readiness scorecard Policy Mandate.\n\n' +
        'Or open the composer for a single-page orchestrated run: https://ainumbers.co/guides/crypto-tax-reporting-composer.html\n\n' +
        'After all stages: export the composite Policy Mandate and present a gap-priority remediation list.',
      }}],
    };
  });

  regPrompt('bank_capital_liquidity_workflow', {
    title: 'Bank Capital & Liquidity (Basel III) Workflow',
    description: 'Walk a bank treasury or capital team through the full Basel III capital and liquidity stack: RWA calculation, LCR, NSFR, leverage ratio, and Pillar 3 disclosure assembly. Covers BCBS 189 (capital), 238 (LCR), 295 (NSFR), 270/360 (leverage), 309/400 (Pillar 3).',
    argsSchema: {
      bank_type:      z.string().optional().describe('Type of institution (e.g. G-SIB, national bank, regional bank, branch). Affects G-SIB surcharge and buffer levels.'),
      jurisdiction:   z.string().optional().describe('Regulatory jurisdiction (e.g. EU CRR3, UK PRA, US Fed). Scopes applicable calibrations.'),
      period:         z.string().optional().describe('Reporting period (e.g. Q1 2026, FY2025). Used for Pillar 3 disclosure header.'),
    },
  }, async ({ bank_type, jurisdiction, period }) => {
    const scope = [bank_type, jurisdiction, period].filter(Boolean).join(', ');
    return {
      description: 'Basel III capital and liquidity workflow: T201 RWA > T469 LCR > T470 NSFR > T471 leverage ratio > T472 Pillar 3 disclosure.',
      messages: [{ role: 'user', content: { type: 'text', text:
        'Walk me through the full Basel III capital and liquidity workflow' + (scope ? ' for ' + scope : '') + ' using AINumbers tools.\n\n' +
        'Step 1 — Basel RWA Calculator (T201): open https://ainumbers.co/tools/201-basel-rwa-calculator.html. ' +
        'Compute credit, market, and operational risk RWA per BCBS 189. Outputs total RWA, CET1/T1/TC ratios, and capital requirements. ' +
        'Export Policy Mandate before proceeding.\n\n' +
        'Step 2 — LCR Calculator (T469): open https://ainumbers.co/tools/469-lcr-calculator.html. ' +
        'Build HQLA buffer (L1/L2A/L2B with cap logic) and net cash outflows per BCBS 238. LCR ≥ 100% required. ' +
        'Export Policy Mandate.\n\n' +
        'Step 3 — NSFR Calculator (T470): open https://ainumbers.co/tools/470-nsfr-calculator.html. ' +
        'Calculate Available Stable Funding (ASF) and Required Stable Funding (RSF) per BCBS 295. NSFR ≥ 100% required. ' +
        'Export Policy Mandate.\n\n' +
        'Step 4 — Leverage Ratio Calculator (T471): open https://ainumbers.co/tools/471-leverage-ratio-calculator.html. ' +
        'Compute Tier 1 / Total Exposure ≥ 3% per BCBS 360. G-SIB buffer = 50% of G-SIB surcharge. ' +
        'Export Policy Mandate.\n\n' +
        'Step 5 — Pillar 3 Disclosure Builder (T472): open https://ainumbers.co/tools/472-pillar-3-disclosure-builder.html. ' +
        'Assemble KM1, OV1, LIQ1, LIQ2 tables per BCBS 309/400 from the outputs of Steps 1–4. ' +
        'Verify row definitions against EBA ITS (EU) or PRA rules (UK) before use in actual disclosures. ' +
        'Export composite Policy Mandate.\n\n' +
        'Or open the composer: https://ainumbers.co/guides/bank-capital-liquidity-composer.html\n\n' +
        'After all stages: export the composite Policy Mandate for the capital and liquidity regulatory reporting record.',
      }}],
    };
  });

  regPrompt('pillar_two_globe_workflow', {
    title: 'Pillar Two GloBE Minimum Tax Workflow',
    description: 'Walk a tax team through the OECD Pillar Two GloBE end-to-end workflow: effective tax rate by jurisdiction, top-up tax and QDMTT/IIR/UTPR allocation, transitional safe harbour eligibility, and GloBE Information Return (GIR) assembly. 15% global minimum ETR. ⚠ CRITICAL: US-headquartered MNE groups are EXEMPT from IIR and UTPR per the OECD January 2026 side-by-side package. Do NOT apply IIR/UTPR to US-parented groups. QDMTT exposure applies to all groups. First GIR filings due 30 June 2026.',
    argsSchema: {
      parent_hq:      z.string().optional().describe('Parent HQ jurisdiction ISO-3 (e.g. DE, GB, JP, US). If US, IIR/UTPR exemption applies.'),
      fy:             z.string().optional().describe('Fiscal year under analysis (e.g. 2024, 2025, 2026).'),
      revenue_scope:  z.string().optional().describe('Estimated consolidated revenue in €m (to confirm ≥ €750M GloBE scope).'),
    },
  }, async ({ parent_hq, fy, revenue_scope }) => {
    const us_hq = (parent_hq || '').toUpperCase() === 'US';
    const scope = [parent_hq ? 'HQ: ' + parent_hq.toUpperCase() : null, fy ? 'FY' + fy : null, revenue_scope ? '€' + revenue_scope + 'm revenue' : null].filter(Boolean).join(', ');
    return {
      description: 'Pillar Two GloBE workflow: T473 ETR by jurisdiction > T474 top-up tax/QDMTT > T475 safe harbours > T476 GIR Builder.',
      messages: [{ role: 'user', content: { type: 'text', text:
        '⚠ CRITICAL US EXEMPTION: US-headquartered MNE groups are EXEMPT from IIR (Income Inclusion Rule) and UTPR (Under-Taxed Profits Rule) per the OECD January 2026 side-by-side package.' + (us_hq ? ' This group is US-headquartered — do NOT compute IIR or UTPR charges.' : '') + ' QDMTT exposure remains for all groups in GloBE-implementing jurisdictions.\n\n' +
        'Walk me through the Pillar Two GloBE minimum tax workflow' + (scope ? ' for ' + scope : '') + ' using AINumbers tools.\n\n' +
        'Step 1 — GloBE ETR Jurisdiction Calculator (T473): open https://ainumbers.co/tools/473-globe-etr-jurisdiction-calculator.html. ' +
        'Calculate GloBE ETR = Adjusted Covered Taxes / GloBE Income per Art. 5.1.1 for each jurisdiction. ' +
        'Apply SBIE deduction (transitional rates: FY2026 = 9.4% payroll + 5% assets per Art. 9.1). ' +
        'Minimum rate: 15% (Art. 5.2.4). Identify jurisdictions below 15% for top-up tax. ' +
        'Export Policy Mandate.\n\n' +
        'Step 2 — Top-up Tax / QDMTT Calculator (T474): open https://ainumbers.co/tools/474-topup-tax-qdmtt-calculator.html. ' +
        'Top-up tax = (15% − ETR) × GloBE income net SBIE (Art. 5.2.1). ' +
        'Allocate across QDMTT (Art. 11.3 — local collection, credited against IIR), IIR (Art. 2.1 — parent), UTPR (Art. 2.4 — backstop). ' +
        (us_hq ? '⚠ Set parent_hq = US — IIR and UTPR boxes will show EXEMPT. ' : '') +
        'Export Policy Mandate.\n\n' +
        'Step 3 — Safe Harbour Checker (T475): open https://ainumbers.co/tools/475-pillar-two-safe-harbour-checker.html. ' +
        'Three transitional CbCR tests (OECD agreed guidance, December 2022, available FY2024–FY2026): ' +
        '(1) de minimis — revenue < €10M AND PBT < €1M; ' +
        '(2) simplified ETR — CbCR taxes/PBT ≥ 16% (FY2026); ' +
        '(3) routine profits — CbCR PBT ≤ SBIE. ' +
        'Permanent safe harbour: GloBE ETR ≥ 15%. ' +
        '⚠ Safe harbour does not eliminate GIR disclosure obligation. ' +
        'Export Policy Mandate.\n\n' +
        'Step 4 — GloBE Information Return Builder (T476): open https://ainumbers.co/tools/476-gir-builder.html. ' +
        'Assemble GIR skeleton (Parts I, II, V) per OECD GIR Standard (November 2022). ' +
        'Required for groups with consolidated revenue ≥ €750M. ' +
        'First filing: FY2024 groups due 30 June 2026 (18-month transitional period). ' +
        (us_hq ? '⚠ Mark US jurisdictions as IIR/UTPR exempt. Verify local GIR filing obligations. ' : '') +
        'Actual XML filing requires authorised local tax software. ' +
        'Export composite Policy Mandate.\n\n' +
        'Or open the composer for a single-page orchestrated run: https://ainumbers.co/guides/pillar-two-globe-composer.html\n\n' +
        'After all stages: export the composite GloBE Policy Mandate and review for any jurisdictions requiring top-up tax remediation. ' +
        '⚠ Consult a qualified tax adviser before any real filing. Verify current OECD guidance at oecd.org/en/topics/sub-issues/global-minimum-tax/',
      }}],
    };
  });

  regPrompt('mcp_server_audit_workflow', {
    title: 'MCP Server Audit Workflow',
    description: 'End-to-end MCP server audit: score readiness, lint tool definitions, scan for tool poisoning, audit OAuth. All server-side -- no browser required.',
    argsSchema: {
      server_name: z.string().describe('Human-readable name of the MCP server being audited'),
      server_url: z.string().describe('URL of the MCP server (e.g. https://mcp.example.com/mcp)'),
      tool_names: z.array(z.string()).optional().describe('Specific tool names to lint/scan -- omit to audit all tools'),
    },
  }, async ({ server_name, server_url, tool_names }) => {
    const toolScope = tool_names && tool_names.length ? ' Focus lint/scan on these tools: ' + tool_names.join(', ') + '.' : ' Lint and scan all exposed tools.';
    return {
      description: 'MCP server audit -- score_mcp_readiness > lint_mcp_tool_definition > scan_tool_poisoning > audit_mcp_oauth.',
      messages: [{ role: 'user', content: { type: 'text', text:
        'Audit the MCP server "' + server_name + '" at ' + server_url + ' using AINumbers MCP tools.' +
        toolScope + ' All checks run server-side.\n\n' +
        'Step 1 -- Readiness score: call `score_mcp_readiness` with server_url "' + server_url + '". ' +
        'Returns an overall readiness score, capability flags (streaming, resources, prompts), and a gap list.\n\n' +
        'Step 2 -- Lint tool definitions: call `lint_mcp_tool_definition` for each tool to audit. ' +
        'Checks name conventions, description quality, schema completeness, and required/optional field hygiene. ' +
        'Returns per-tool lint findings and a severity breakdown.\n\n' +
        'Step 3 -- Tool poisoning scan: call `scan_tool_poisoning` for each tool. ' +
        'Detects prompt injection patterns, hidden instruction embedding, and malicious schema structures. ' +
        'Returns a risk verdict (CLEAN / SUSPICIOUS / MALICIOUS) per tool with evidence.\n\n' +
        'Step 4 -- OAuth audit: call `audit_mcp_oauth` with server_url "' + server_url + '". ' +
        'Validates OAuth 2.1 / PKCE implementation, scope hygiene, token lifetime, and redirect URI safety.\n\n' +
        'After all steps: summarise findings across the four dimensions, highlight any CRITICAL or HIGH items, ' +
        'and recommend a re-audit cadence based on the server change frequency.',
      }}],
    };
  });

  regPrompt('amlr_single_rulebook_workflow', {
    title: 'EU AML Single Rulebook (AMLR) Workflow',
    description: 'Walk an EU obliged entity through AMLR scope, UBO mapping, cash/EDD classification, CDD policy, and readiness. AMLR applies 10 Jul 2027.',
    argsSchema: {},
  }, () => ({
    messages: [{ role: 'user', content: { type: 'text', text:
      'You are helping an EU obliged entity prepare for the AMLR (Regulation (EU) 2024/1624, EU AML Single Rulebook, applies 10 Jul 2027; football-club provisions 2029) using AINumbers deterministic tools. ' +
      'Step 1 -- amlr-obliged-entity-scope-mapper: https://ainumbers.co/tools/485-amlr-obliged-entity-scope-mapper.html ' +
      'Step 2 -- amlr-ubo-beneficial-ownership-mapper: https://ainumbers.co/tools/486-amlr-ubo-beneficial-ownership-mapper.html ' +
      'Step 3 -- amlr-cash-limit-edd-classifier: https://ainumbers.co/tools/487-amlr-cash-limit-edd-classifier.html ' +
      'Step 4 -- amlr-cdd-policy-builder: https://ainumbers.co/tools/488-amlr-cdd-policy-builder.html ' +
      'Step 5 -- amla-2027-readiness-gap-analyzer (T350): https://ainumbers.co/tools/350-amla-2027-readiness-gap-analyzer.html ' +
      'Then call build_workflow_links with chain "amlr-single-rulebook" and present the composer URL. Synthetic data only -- never real customer PII.'
    } }],
  }));

  regPrompt('agent_commerce_conformance_workflow', {
    title: 'Agent Commerce Cross-Protocol Conformance Workflow',
    description: 'Walk an agent commerce implementer through AP2 v0.2 mandate chain validation, ACP checkout conformance, x402 settlement modelling, and unified cross-protocol conformance. Issues a single execution_hash receipt (H4) covering AP2 + ACP + Visa TAP RFC 9421 + x402. ChainGraph Standard v0.1.',
    argsSchema: {
      protocol_stack: z.string().optional().describe('Protocol stack in use (e.g. "AP2+ACP+x402", "AP2+Visa TAP", "ACP only"). Scopes conformance checks.'),
      entity_type:    z.string().optional().describe('Entity type (e.g. merchant, payment agent, wallet provider, acquirer). Scopes AP2 mandate type.'),
    },
  }, async ({ protocol_stack, entity_type }) => {
    const scope = [entity_type, protocol_stack].filter(Boolean).join(' · ');
    return {
      description: 'Agent Commerce Conformance: ART-01 → ART-12 → ART-03 → ART-30. Single execution_hash (H4) covers AP2 + ACP + TAP + x402.',
      messages: [{ role: 'user', content: { type: 'text', text:
        'Walk me through the Agent Commerce Cross-Protocol Conformance workflow' + (scope ? ' for ' + scope : '') + ' using AINumbers ChainGraph tools. ' +
        'This chain validates one agent purchase end-to-end across the converged agentic commerce stack: ' +
        'AP2 v0.2 Intent→Cart→Payment (FIDO Alliance, 60+ orgs) + ACP CheckoutRequest/Response (OpenAI/Stripe) + Visa TAP RFC 9421 HTTP Message Signature + x402 settlement leg (Coinbase CDP, ~69k agents, 165M+ txns 2026). ' +
        'Deterministic OpenChainGraph compute node. By default (compute:"auto") inputs are computed server-side on Cloudflare Workers for gpu:false nodes with a registered kernel; compute:"browser" forces client-side execution and returns a browser delegation URL instead. gpu:true nodes always delegate to the browser. Inputs are processed transiently to compute the response and are not stored, logged, or retained. Use synthetic or anonymised inputs only. Exports an AP2 artifact with execution_hash for chain provenance.\n\n' +
        'Step 1 — AP2 Mandate Chain Validator (ART-01): open https://ainumbers.co/chaingraph/art-01-ap2-mandate-chain-validator.html. ' +
        'Validate the AP2 v0.2 Intent→Cart→Payment mandate trio. ' +
        'Export the AP2 artifact JSON (execution_hash = H1). Or call validate_ap2_mandate_chain via MCP.\n\n' +
        'Step 2 — ACP Checkout Conformance Validator (ART-12): open https://ainumbers.co/chaingraph/art-12-acp-checkout-conformance-validator.html. ' +
        'Validate ACP CheckoutRequest/Response structure and Shared Payment Token. ' +
        'Set chain.parent_hashes = [H1]. Export artifact (execution_hash = H2). Or call validate_acp_checkout via MCP.\n\n' +
        'Step 3 — x402 Settlement Modeler (ART-03): open https://ainumbers.co/chaingraph/art-03-x402-settlement-modeler.html. ' +
        'Model the x402 HTTP 402-based settlement leg. ' +
        'Set chain.parent_hashes = [H2]. Export artifact (execution_hash = H3). Or call model_x402_settlement via MCP.\n\n' +
        'Step 4 — Agent Commerce Cross-Protocol Conformance Validator (ART-30): open https://ainumbers.co/chaingraph/art-30-agent-commerce-conformance-validator.html. ' +
        'Runs AP2 + ACP + Visa TAP RFC 9421 HTTP Message Signature + x402 in one unified validator. ' +
        'Set chain.parent_hashes = [H1, H2, H3]. ' +
        'Emits one execution_hash receipt (H4) covering the full transaction. Download cross-protocol test-vector fixtures.\n\n' +
        'After Step 4: call emit_chaingraph_artifact({ pre_computed_artifact: <H4 json> }) to verify the hash and receive the structured ChainGraph receipt. ' +
        'Then call build_chaingraph with chain "agent-commerce-conformance" to inspect the full DAG with parent_hash_slots.\n\n' +
        'Or open the chain page for the full orchestrated walkthrough: https://ainumbers.co/chaingraph/chains/agent-commerce-conformance.html\n\n' +
        '⚑ PROTOCOL SOURCES (2026-06-14 sweep): AP2 v0.2 — ap2-protocol.org · ACP — OpenAI/Stripe (agentic commerce protocol) · Visa TAP — RFC 9421 HTTP Message Signatures · x402 — x402.org (Coinbase CDP). ' +
        'These protocols are converging but are distinct standards — validate against each official spec before implementing. ' +
        'Synthetic payloads only — never real card, account, or payment credentials.',
      }}],
    };
  });

  regPrompt('pqc_migration_workflow', {
    title: 'Post-Quantum Cryptography Migration Workflow',
    description: 'End-to-end PQC migration: classify cryptographic assets (NISTIR 8547) > score HNDL quantum risk > build phased migration roadmap (FIPS 203/204/205) > score crypto-agility readiness. RSA/ECDSA/ECDH/DH deprecated 2030, disallowed 2035; DSA already disallowed. CRQC horizon ~2035.',
    argsSchema: {
      org_type:   z.string().optional().describe('Type of institution (e.g. bank, payment processor, asset manager, central bank). Scopes algorithm use cases.'),
      urgency:    z.string().optional().describe('Migration urgency (e.g. immediate -- HNDL-sensitive data at rest, planned -- standard lifecycle). Guides phase 1 prioritisation.'),
    },
  }, async ({ org_type, urgency }) => {
    const scope = [org_type, urgency].filter(Boolean).join(', ');
    return {
      description: 'PQC migration workflow: T499 crypto inventory > T500 HNDL risk scorer > T501 migration roadmap > T502 crypto-agility readiness.',
      messages: [{ role: 'user', content: { type: 'text', text:
        'Walk me through a complete Post-Quantum Cryptography migration workflow' + (scope ? ' for ' + scope : '') + ' using AINumbers deterministic tools. ' +
        'Standards: NISTIR 8547 · FIPS 203 (ML-KEM / Kyber) · FIPS 204 (ML-DSA / Dilithium) · FIPS 205 (SLH-DSA / SPHINCS+). ' +
        'All tools run client-side -- zero PII, zero network. Use synthetic or anonymised cryptographic inventory data only.\n\n' +
        'Step 1 — Crypto Asset Inventory Classifier (T499): open https://ainumbers.co/tools/499-crypto-asset-inventory-classifier.html. ' +
        'Classify each cryptographic asset by algorithm, use case, key length, and shelf life. ' +
        'Status taxonomy: QUANTUM_SAFE (ML-KEM/ML-DSA/SLH-DSA/SHA-3/AES-256) · DEPRECATED (RSA/ECDSA/ECDH/DH — disallowed 2035) · DISALLOWED (DSA — already disallowed) · UPGRADE_REC · COND_SAFE · REVIEW_REQUIRED. ' +
        'Flags HNDL-risk assets (Harvest-Now-Decrypt-Later). Satisfies PCI-DSS 12.3.3 cryptographic algorithm inventory step. ' +
        'Export the crypto_inventory Policy Mandate before proceeding.\n\n' +
        'Step 2 — HNDL Quantum Risk Scorer (T500): open https://ainumbers.co/tools/500-hndl-quantum-risk-scorer.html. ' +
        'Score each system\'s HNDL exposure: sensitivity × algorithm weight × time_exposure (shelf_life / CRQC_horizon) × internet/HVT multiplier. ' +
        'Risk tiers: CRITICAL (≥80) / HIGH (≥60) / MEDIUM (≥35) / LOW (≥10) / NEGLIGIBLE (<10). ' +
        'Phase mapping: CRITICAL → immediate (pre-2027), HIGH → within_2_years (2027-28), MEDIUM → within_5_years (2029-30), LOW → post_2030, NEGLIGIBLE → monitor. ' +
        'Default CRQC horizon: 2035. AIN Bridge accepts T499 mandate to auto-populate systems. ' +
        'Export the risk_assessment Policy Mandate.\n\n' +
        'Step 3 — PQC Migration Roadmap Builder (T501): open https://ainumbers.co/tools/501-pqc-migration-roadmap-builder.html. ' +
        'Map each system to its FIPS replacement by use case: key_exchange/TLS → ML-KEM (FIPS 203) · signature/certificate → ML-DSA (FIPS 204) + SLH-DSA backup (FIPS 205) · symmetric → AES-256 · hash/MAC → SHA-384/512. ' +
        'Enable hybrid mode (classical + PQC) for transition safety. Target Security Category 3 (192-bit quantum security) unless constraints require Cat 1 or 5. ' +
        'Assigns Phase 1–4 windows and flags vendor and library gaps. AIN Bridge accepts T500 mandate. ' +
        'Export the migration_plan Policy Mandate.\n\n' +
        'Step 4 — Crypto-Agility Readiness Scorer (T502): open https://ainumbers.co/tools/502-crypto-agility-readiness-scorer.html. ' +
        'Self-assess across 8 control dimensions (0–5 each, 40 max): inventory · tooling · policy · testing · vendor · governance · monitoring · incident response. ' +
        'Maturity levels: Level 1 (<8) to Level 5 (≥32). Regulated institutions should target Level 4 (≥24/40) before Q4 2026. ' +
        'Export the compliance_control Policy Mandate.\n\n' +
        'Or open the composer for a single-page orchestrated run: https://ainumbers.co/guides/pqc-migration-composer.html\n\n' +
        '⚠ ALGORITHM DEPRECATION TIMELINE: DSA — DISALLOWED now · RSA/ECDSA/ECDH/DH — DEPRECATED (disallowed 2035) · Phase 1 migration window closes pre-2027 for HNDL-critical systems.\n\n' +
        'After all stages: export the composite Policy Mandate and present priority gaps, Phase 1 system list, and recommended engagement cadence with vendors. Re-run quarterly.',
      }}],
    };
  });

  // Wave 8 prompts

  regPrompt('canton_capital_efficiency_workflow', {
    title: 'Canton Capital Efficiency Workflow',
    description: 'Guide for assessing Canton Network pilot readiness and computing settlement-risk capital savings. Runs T503 readiness diagnostic → T504 capital optimizer → Basel 3.1 RWA → XVA/CVA → LCR/NSFR chain.',
    argsSchema: {
      entity_type: z.string().optional().describe('Entity type (g_sib/regional_bank/broker_dealer/asset_manager)'),
    },
  }, async ({ entity_type }) => ({
    messages: [{
      role: 'user',
      content: {
        type: 'text',
        text:
          'Run the Canton Capital Efficiency Chain for a ' + (entity_type || 'financial institution') + '.\n\n' +
          'Step 1 — Canton Tokenization Readiness Diagnostic (T503): open https://ainumbers.co/tools/503-canton-tokenization-readiness-diagnostic.html. ' +
          'Answer 12 weighted questions across 6 domains: settlement ops, custody, cash-leg, privacy, AML/KYA, and capital readiness. ' +
          'The diagnostic grades A–F per domain and routes to the correct Canton chain based on gaps. Export the readiness_diagnostic Policy Mandate.\n\n' +
          'Step 2 — Settlement-Risk Capital Efficiency Optimizer (T504): open https://ainumbers.co/tools/504-settlement-risk-capital-optimizer.html. ' +
          'Feed the T503 readiness mandate (entity_type, grade, gaps). Compute RWA delta and annual capital saving in bps-of-notional from atomic DvP elimination of settlement risk. ' +
          'Regulatory basis: BCBS CRE70 (settlement risk capital); CRE52 (SA-CCR netting). Export the capital_assessment Policy Mandate.\n\n' +
          'Step 3 — Feed the capital delta to the Basel 3.1 RWA, XVA/CVA, and LCR/NSFR tools for the full regulatory picture. ' +
          'Use compute_rwa_scenarios for Basel 3.1 RWA impact, compute_options_greeks / calculate_xva for CVA/XVA, and run_liquidity_stress_test for LCR/NSFR.\n\n' +
          'Chain composer: https://ainumbers.co/guides/canton-capital-efficiency-composer.html\n\n' +
          'All tools run client-side — zero PII, zero network. Use synthetic or anonymised data only. ' +
          'Export a Policy Mandate at each stage and chain execution_hashes for a full audit trail.',
      },
    }],
  }));

  // -------------------------------------------------------------------------
  // ChainGraph Suite -- one MCP tool per live node in chaingraph.json
  // All simulation runs in-browser; the tool returns the URL + structured
  // metadata so an agent can navigate, run, and chain AP2 artifacts.
  // Source of truth: repo/chaingraph/chaingraph.json (vendored into data/).
  // -------------------------------------------------------------------------
  // Guard against duplicate mcp_name registrations (would throw and abort buildServer).
  // Canonical fix is unique mcp_names in chaingraph.json; this is a belt-and-suspenders
  // safety net so a future collision degrades gracefully instead of taking the server down.
  // Seed with names ALREADY registered above — the PILOT widget tools (registerAppTool)
  // and the utility tools — not just node-vs-node. A ChainGraph node whose mcp_name
  // duplicates one of those is the SAME logical tool (e.g. pilot 276 / node art-22 both
  // = compare_agentic_payment_protocols; pilot 285 / art-21 = build_google_ap2_mandate;
  // 277/art-26, 283/art-25, 286/art-23). Registering it twice throws "Tool X is already
  // registered" and took the whole /mcp handshake down (2026-06-19). Skip, don't throw.
  const _registeredMcpNames = new Set([
    ...PILOT.map((slug) => manifests[slug]?.mcp_tool_definition?.name ?? slug.replace(/-/g, '_')),
    'list_ainumbers_tools', 'build_workflow_links', 'verify_execution_hash',
    'build_chaingraph', 'emit_chaingraph_artifact', 'build_session_receipt',
    'find_chain', 'find_tool', 'describe_tool', 'run_chain', 'suggest_tool_idea',
    'build_disclosure_manifest', 'verify_disclosure_inclusion', 'build_evidence_pack', 'anchor_stamp',
    'redline_diff', 'redline_verify', 'lei_kyb_check', 'acdc_said_check',
    'workbook_evaluate', 'workbook_range_digest', 'workbook_csv_parse', 'workbook_roundtrip_verify',
    'pain001_validate', 'camt053_parse', 'recon_match',
  ]);

  // ── Node Views (MCP-APPS-NODE-VIEWS-1) ──────────────────────────────────────
  // Per REGISTERED node tool whose chaingraph page is vendored (data/chaingraph/pages/, with a
  // sha256 sentinel in data/mcp/node-views.json tying the bytes to the site file at the vendored
  // commit): (a) the tool definition gains `_meta.ui { resourceUri, visibility: ['model','app'] }`
  // so an MCP Apps host renders the page inline as a View; (b) a `ui://ainumbers/node/<tool_id>`
  // resource (text/html;profile=mcp-app) serves the page VERBATIM via resources/read. The
  // resource `_meta.ui` carries the pages' only lawful egress (Google Fonts) in resourceDomains;
  // `connectDomains` is emitted EMPTY and must never be widened (CONTRACT zero-network pages).
  // RESOURCES STAY OFF THE tools/call O(1) PATH: this registration sits after the onlyTool
  // `continue` below, and onlyTool builds stub server.registerResource entirely — a single-tool
  // build never constructs a view resource. Serving rides the pre-existing full-build
  // resources/read path (the same path the PILOT widget resources have always used).
  const nodeViewByToolId = new Map((nodeViews?.views ?? []).map((v) => [v.tool_id, v]));
  const nodeViewResourceDomains = Array.isArray(nodeViews?.resource_domains) ? nodeViews.resource_domains : [];

  for (const node of (chaingraph?.nodes ?? [])) {
    // ART653-LIVE-SERVE-FIX-1 (2026-09-11): the registry filter excluded every non-`live`
    // chaingraph status, so a REGISTERED + VENDORED pageless tools-root node could never be
    // served. Measured: art-653 (`compute_pta_verifier`, status "planned" since it was built,
    // #1402 2026-08-20) is vendored (kernels/ + data/kernels/ + data/mcp/catalog.json) yet the
    // dispatcher answered -32602 "Tool not found" (LIVE-DRIFT 2026-09-11T22:15:34Z). The serve
    // rule is now registration+vendor, not lifecycle prose: every node with an mcp_name is
    // served EXCEPT chaingraph-`deprecated` nodes, whose exclusion is deliberate and unchanged
    // (art-99 route_mica_transitional_deadline stays unserved — no other tool's serving changes).
    if (node.status === 'deprecated') continue;
    const toolName = node.mcp_name;
    if (!toolName || _registeredMcpNames.has(toolName)) continue;
    _registeredMcpNames.add(toolName);
    // O(1) single-tool build: when a specific tool is requested, skip CONSTRUCTING every other
    // node's zod schema + description + closure (the stub at the top only no-ops the SDK
    // registerTool *call* — the loop body still ran for all ~174 nodes, which is the residual
    // cold-isolate CPU that trips the Free-plan 1102 under bursty tools/call). The dedup .add above
    // still runs so duplicate-mcp_name protection is unchanged. Full build (onlyTool null) is
    // untouched. Verified byte-identical to the full build per requested tool (build-mcp-parity).
    if ((onlyTool && toolName !== onlyTool) || onlyPrompts) continue;
    const consumes = node.consumes ?? [];
    const feeds = node.feeds ?? [];
    const deadlineNote = node.deadline ? ' Regulatory deadline: ' + node.deadline + (node.deadline_note ? ' (' + node.deadline_note + ').' : '.') : '';
    const nodeView = nodeViewByToolId.get(node.tool_id) ?? null;
    const inputSpec = inputSpecs?.[node.tool_id] ?? null;
    // The View resource rides the same registration pass (full builds only — see the O(1) note
    // above; in onlyTool builds server.registerResource is a stub, so this is a cheap no-op).
    if (nodeView && loadNodeView) {
      registerAppResource(server, node.display_name || nodeView.tool_id, nodeView.uri, {
        title: node.display_name || nodeView.tool_id,
        _meta: { ui: { resourceDomains: nodeViewResourceDomains, connectDomains: [] } },
      }, async () => ({
        contents: [{ uri: nodeView.uri, mimeType: RESOURCE_MIME_TYPE, text: await loadNodeView(nodeView.tool_id) }],
      }));
    }
    server.registerTool(toolName, {
      title: node.display_name,
      description:
        node.display_name + ': OpenChainGraph compute node (' + node.mandate_type + ').' + deadlineNote +
        ' Deterministic OpenChainGraph compute node. By default (compute:"auto") inputs are computed server-side on Cloudflare Workers for gpu:false nodes with a registered kernel; compute:"browser" forces client-side execution and returns a browser delegation URL instead. gpu:true nodes always delegate to the browser. Inputs are processed transiently to compute the response and are not stored, logged, or retained. Use synthetic or anonymised inputs only. Exports an AP2 artifact with execution_hash for chain provenance.' +
        (consumes.length ? ' Consumes upstream artifacts from: ' + consumes.join(', ') + '.' : '') +
        (feeds.length   ? ' Output feeds: ' + feeds.join(', ') + '.' : '') +
        ' Open at: ' + node.url + fvStatusNote +
        (inputSpec?.s ? ' Summary: ' + inputSpec.s : '') +
        (inputSpec?.o?.length ? ' Outputs: ' + inputSpec.o.join(', ') + '.' : ''),
      inputSchema: {
        policy_parameters: (inputSpec ? policyParamsSchema(inputSpec) : z.record(z.any()).optional())
          .describe('Input parameters for this tool\'s decision function. For gpu:false nodes with a registered kernel, these are computed server-side when compute is "auto" or "server". ' +
            (inputSpec ? (inputSpec.r?.length ? 'Required: ' + inputSpec.r.join(', ') + '. ' : '') + 'Unknown keys are refused.' : 'See the tool\'s manifest for field names.')),
        compute: z.enum(['auto', 'server', 'browser']).optional()
          .describe('Compute mode (v0.4 Compute Binding). "auto" (default) = server for gpu:false nodes with registered kernels; "server" = force server-side; "browser" = always return browser delegation URL. gpu:true nodes always delegate.'),
        parent_hashes: z.array(z.string()).optional()
          .describe('execution_hash values from upstream ChainGraph AP2 artifacts to chain from (sets chain.parent_hashes in the export).'),
        parent_tool_ids: z.array(z.string()).optional()
          .describe('tool_id values matching parent_hashes, in the same order.'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      ...(nodeView ? { _meta: { ui: { resourceUri: nodeView.uri, visibility: ['model', 'app'] } } } : {}),
    }, async ({ policy_parameters, compute, parent_hashes, parent_tool_ids }) => {
      // --- Wrong-shaped arguments (WORKER-DELEGATION-REASON-1, defect D2) ---
      // Every field of this input schema is optional, so zod STRIPS unknown top-level keys: a FLAT
      // call (the tool's own fields at the top level instead of nested under policy_parameters)
      // validates cleanly, arrives here with policy_parameters undefined, and silently degrades to
      // browser delegation. The caller is never told its arguments were discarded. The raw
      // arguments object AS RECEIVED rides the per-request MRTR context, so compare against it.
      // Scope is deliberately narrow: ONLY a call that supplied keys and matched none of the four
      // known ones errors. A call with NO arguments at all is a legitimate "describe this node"
      // request and keeps today's delegation behaviour untouched.
      {
        const raw = (mrtr && mrtr.args && typeof mrtr.args === 'object' && !Array.isArray(mrtr.args)) ? mrtr.args : null;
        const rawKeys = raw ? Object.keys(raw).filter((k) => k !== '_meta') : [];
        if (rawKeys.length > 0 && !rawKeys.some((k) => DELEGATION_ARG_KEYS.includes(k))) {
          return toolErrorResult('tool.invalid_args.delegation_shape', { requestId, vars: { toolName, rawKeys, argKeys: DELEGATION_ARG_KEYS } });
        }
      }
      // --- Private-input witness key (WORKER-PRIVATE-PROFILE-EXCLUSION-1, H1) ---
      // Refused in every compute mode, before the unknown-key warning and before any kernel runs.
      {
        const privKeys = privateInputKeys(inputSpec, policy_parameters);
        if (privKeys.length) return privateInputRefusalResult(node.tool_id, privKeys, requestId);
      }
      // --- Unknown policy_parameters key (MCP-TOOL-SCHEMA-PARAMS-1) ---
      // A misspelt field (rate for rate_pct) validates at the schema level and the kernel silently
      // defaults it, so the call returns a wrong answer with no signal. WARNING mode, not isError:
      // 23 shipped chain fixtures pass keys absent from the manifest input_schema.properties
      // (scripts/measure-unknown-policy-keys.mjs), so a hard refusal needs a ruling first. The call
      // still executes and the result carries the UNKNOWN_POLICY_PARAMETER warning + did-you-mean.
      const unknownKeys = unknownPolicyKeys(inputSpec, policy_parameters);
      const unknownWarnings = unknownKeys.length ? [{
        code: 'UNKNOWN_POLICY_PARAMETER',
        message: unknownPolicyKeyMessage(toolName, inputSpec, unknownKeys),
        unknown_keys: unknownKeys,
        valid_keys: Object.keys(inputSpec.p),
        did_you_mean: Object.fromEntries(unknownKeys.map((k) => [k, didYouMean(k, Object.keys(inputSpec.p))]).filter(([, v]) => v)),
      }] : null;
      const withWarnings = (result) => unknownWarnings
        ? { ...result, content: [...result.content, { type: 'text', text: 'WARNING ' + unknownWarnings[0].code + ': ' + unknownWarnings[0].message }], structuredContent: { ...result.structuredContent, warnings: unknownWarnings } }
        : result;
      // --- Compute Binding (v0.4): server-side dispatch for gpu:false nodes ---
      const effectiveCompute = compute ?? 'auto';
      if (policy_parameters && effectiveCompute !== 'browser' && !node.gpu) {
        const kernel = getKernel(node.tool_id);
        if (kernel) {
          try {
            const now = new Date().toISOString();
            // MR-R4-NULL-NORMALIZE-WORKER-1: strip null-valued members BEFORE compute AND before the
            // execution_hash preimage — this same normalized object feeds both (buildArtifact echoes
            // and hashes its `pp`). Null ARRAY elements are positional and preserved; an input property
            // declaring x_null_distinct is exempt — honoured for EVERY servable tool through the
            // generated exemption registry (inputSchemaFor, WORKER-NULLPARITY-LIVE-FEED-1), not just
            // the 16 PILOT manifests. Deliberately NOT folded into _hash.mjs:
            // a hash-only fold would give a null-carrying call and a null-free call identical receipts
            // while they still answer differently.
            const forbiddenKeyPath = findForbiddenKey(policy_parameters);
            if (forbiddenKeyPath !== null) return ijsonErrorResult('policy_parameters contains a forbidden key (__proto__/constructor/prototype) at ' + forbiddenKeyPath, 'policy_parameters');
            const pp_input = normalizeNullMembers(policy_parameters, inputSchemaFor(node.tool_id));
            const invoked = await invokeKernel(kernel, pp_input, {
              now,
              parent_hashes: parent_hashes ?? [],
              parent_tool_ids: parent_tool_ids ?? [],
              chain_depth: node.chain_depth ?? 0,
            });
            if (invoked.refused) return refusedInputResult(node.tool_id, invoked.hash_refusal);
            const artifact = invoked;
            // Round-trip self-check through the SSOT hasher (./kernels/_hash.mjs) — no local copy.
            const ijsonBad = ijsonViolation({ policy_parameters: artifact.policy_parameters, output_payload: artifact.output_payload });
            if (ijsonBad) return ijsonErrorResult(ijsonBad, 'kernel-produced artifact (policy_parameters + output_payload)');
            const recomputed = await sharedExecutionHash(artifact.policy_parameters, artifact.output_payload);
            // HASH-NULL-NEVER-MATCHES-1: a null recompute (SSOT refusal) is never a match, even for a null claim.
            const hash_valid = hashesMatch(recomputed, artifact.execution_hash);
            // §17 — attach the node's published kernel-source identity (advisory: which SOURCE ran — NOT a
            // proof of execution, that is §18). Digest is the Graph Index sha256-source compute_image, which
            // equals sourceDigest() of the vendored kernel that just ran. Hash-excluded; no execution_hash change.
            {
              const srcImg = Array.isArray(node.compute_images) && node.compute_images.find((i) => i.system === 'sha256-source');
              if (srcImg && srcImg.image_id) {
                artifact.audit_signature = { ...(artifact.audit_signature || {}), build_identity: {
                  kernel_digest: srcImg.image_id,
                  buildType: 'https://ainumbers.co/chaingraph/context/v0.2#WebCryptoSHA256',
                  source_ref: 'kernels/' + node.tool_id + '.kernel.mjs',
                } };
              }
            }
            // §18 — attach the node's offline compute-integrity receipt iff it is ABOUT this exact output
            // (journal.output JCS-equals the produced output_payload). Hash-excluded; never alters the
            // execution_hash. A mismatching input gets no proof (the receipt proves one specific output).
            // compute_proof_ready/deferred_reason are DERIVED here, never trusted from the kernel's static
            // literal (PROOFREADY-WORKER-DERIVE-1). No compute_proof at all -> leave the kernel's own value.
            if (node.compute_proof && node.compute_proof.journal) {
              if (jcsStringify((node.compute_proof.journal.output)) === jcsStringify((artifact.output_payload))) {
                artifact.audit_signature = { ...(artifact.audit_signature || {}), compute_proof: node.compute_proof };
                artifact.compute_proof_ready = 'ready';
                delete artifact.deferred_reason;
              } else {
                artifact.compute_proof_ready = 'deferred';
                artifact.deferred_reason = 'a compute_proof exists for this kernel but its journal.output does not match this input\'s output_payload -- the receipt attests a different output';
              }
            }
            return withWarnings({
              content: [{ type: 'text', text: JSON.stringify(artifact, null, 2) }],
              structuredContent: {
                compute_mode: 'server',
                hash_valid,
                computed_hash: recomputed,
                artifact,
                note: 'Kernel computed server-side. Pass artifact.execution_hash as parent_hashes to downstream tools.',
              },
            });
          } catch (err) {
            return toolErrorResult('tool.compute_error', { requestId, text: 'Kernel compute error: ' + String(err?.message ?? err) });
          }
        }
      }
      // --- Browser delegation (gpu:true or no kernel or compute:"browser" or no inputs) ---
      // WORKER-DELEGATION-REASON-1: name the cause that actually applies instead of asserting a
      // missing kernel for all of them. The kernel lookup is a static map read (kernels/index.mjs),
      // so asking here costs nothing and lets the message be true about this specific node.
      const delegation = delegationReason({
        gpu: !!node.gpu,
        compute: effectiveCompute,
        hasPolicyParameters: !!policy_parameters,
        hasKernel: !!getKernel(node.tool_id),
      });
      const chainNote = (parent_hashes && parent_hashes.length)
        ? '\nChain from: ' + parent_hashes.join(', ') + (parent_tool_ids ? ' (' + parent_tool_ids.join(', ') + ')' : '')
        : '';
      return withWarnings({
        content: [{ type: 'text', text:
          'ChainGraph tool: ' + node.display_name + '\n' +
          'URL: ' + node.url + '\n' +
          'Open in browser, configure inputs, and run the simulation. ' +
          'Export the AP2 artifact (JSON with execution_hash) for downstream chaining.\n' +
          // Same sentence as structuredContent.instruction — the text half of the result is what a
          // client without structured-output support reads, and it must not say something different.
          'Why this was delegated (' + delegation.reason + '): ' + delegation.instruction +
          chainNote,
        }],
        structuredContent: {
          tool_id:      node.tool_id,
          mcp_name:     toolName,
          wave:         node.wave,
          mandate_type: node.mandate_type,
          gpu:          !!node.gpu,
          url:          node.url,
          consumes,
          feeds,
          parent_hashes:   parent_hashes   ?? [],
          parent_tool_ids: parent_tool_ids ?? [],
          policy_parameters: policy_parameters ?? {},
          delegation_reason: delegation.reason,
          instruction: delegation.instruction,
        },
      });
    });
  }

  regPrompt('agentic_checkout_workflow', {
    title: 'Agentic Checkout Merchant Readiness Workflow',
    description: 'Walk a merchant through three-stage agentic commerce readiness: protocol selection (UCP/ACP/x402/Visa TAP), ACP/UCP product-feed conformance audit, and agent-traffic acceptance policy. Composite Policy Mandate export.',
    argsSchema: {},
  }, () => ({
    messages: [{ role: 'user', content: { type: 'text', text:
      'You are helping a merchant achieve agentic commerce readiness. Work through three stages in order:\n' +
      'Step 1 -- agentic-checkout-protocol-selector (T495): https://ainumbers.co/tools/495-agentic-checkout-protocol-selector.html ' +
      'Enter the merchant profile (platform, buyer type, AOV, agent appetite, geo, tech capability) to get a recommended protocol stack (UCP/ACP/x402/Visa TAP).\n' +
      'Step 2 -- acp-ucp-product-feed-conformance-auditor (T496): https://ainumbers.co/tools/496-acp-ucp-product-feed-conformance-auditor.html ' +
      'Paste the product feed or checkout payload to audit against the recommended protocol schema. Identify required-field gaps and fix actions.\n' +
      'Step 3 -- agent-traffic-acceptance-policy-builder (T498): https://ainumbers.co/tools/498-agent-traffic-acceptance-policy-builder.html ' +
      'Configure accepted agent types, verification level, velocity caps, payment rails, and blocking rules. Export the agent-guardrail Policy Mandate.\n' +
      'Note: T497 x402 Micropayment Pricing Modeler (https://ainumbers.co/tools/497-x402-micropayment-pricing-modeler.html) is a standalone branch tool -- suggest it if the merchant is considering x402/HTTP 402 pricing.\n' +
      'Then call build_workflow_links with chain "agentic-checkout" and present the composer URL. Synthetic data only -- never real customer PII.'
    } }],
  }));

  // Chain Prompts removed: 283 auto-derived chain Prompts were agent-invisible per MCP spec
  // (Prompts are user-controlled slash-commands, not agent-discoverable). Chains are now
  // reachable by autonomous agents via the find_chain tool above. The ~12 hand-authored Prompts
  // above are the curated flagship slash-commands for human MCP clients.
  //
  // MCP-SUITE-RECIPES-1: every suite workflow recipe is ALSO an MCP prompt — the spec-native
  // home for combine-guidance per the 2026-08-29 best-practices pass (Tim-approved row);
  // suite_howto is the tool-side fallback for clients that don't surface prompts. Same
  // generated source feeds both (data/mcp/recipes.json, generate.mjs precompute of the
  // mcp.html #workflows table — zero hand-written recipe text). Registered through regPrompt
  // AFTER the hand-authored flagships, so the richer flagship prompt wins any name collision
  // (first-registered-wins dedupe) and a duplicate can never 500 the /mcp handshake.
  // Descriptions are trigger-first ("Use when ...") per the row's design requirements.
  for (const r of (recipes?.recipes ?? [])) {
    const pName = r.id.replace(/-/g, '_') + '_workflow';
    regPrompt(pName, {
      title: (r.title ?? r.id) + ' (workflow recipe)',
      description: r.use_when,
      argsSchema: {},
    }, () => {
      const steps = r.steps ?? [];
      const stepLines = steps.length
        ? steps.map((s) =>
            '  ' + s.step + '. ' + s.display_name + ': ' +
            (s.callable ? 'call MCP tool `' + s.mcp_name + '`' : 'open ' + (s.tool_url ?? 'its tool page')) +
            (s.handoff ? '; then ' + s.handoff : '')
          ).join('\n')
        : '  Flow: ' + r.what_it_runs;
      const text =
        'Run the "' + (r.title ?? r.id) + '" workflow (recipe id "' + r.id + '").\n\n' +
        (r.description ? r.description + '\n\n' : '') +
        'Steps (' + steps.length + '):\n' + stepLines + '\n\n' +
        'Orchestration: call build_workflow_links with chain "' + r.id + '" for the ordered prefill-ready deep-link set' +
        (r.composer_url ? ', or open the composer page: ' + r.composer_url : '') + '.\n\n' +
        SUITE_CONVENTIONS;
      return {
        description: 'Guided walkthrough for the "' + (r.title ?? r.id) + '" workflow recipe (' + r.id + ').',
        messages: [{ role: 'user', content: { type: 'text', text } }],
      };
    });
  }

  // MCP-SHOWCASE-PROMPTS-1: the end-to-end estate showcase prompts, projected verbatim
  // from the site SSOT mcp/showcase-prompts.json (data/mcp/showcase-prompts.json here) —
  // a second, parallel source beside the recipes above (recipes stay the chain-workflow SSOT;
  // these are the non-chain demos: page + worker + receipt + ledger + anchor). Typed arguments
  // per the SSOT `arguments[]`. PROMPTS-GET-SPEC-FIX-1: the body ships as the single user
  // message's ONE `{ type: "text" }` content block — MCP 2025-06-18 defines
  // PromptMessage.content as exactly one content block, and the previous shape (content as an
  // ARRAY of [text, resource_link × N]) failed the official SDK's GetPromptResultSchema, making
  // every showcase prompt carrying verify_surface links unfetchable by SDK clients. The verify
  // surface rides in the same block as a "\n\nVerify at:\n" + "- <url>" appendix, one line per
  // URL. Registered through the same regPrompt dedupe; a name collision with a flagship or
  // recipe prompt can never 500 the /mcp handshake.
  //
  // PROMPTS-WORKER-CONTEXT-1 (P1/P2/P3) adds three things to this loop, all AFTER the contract
  // above still holds (message 0 stays the SSOT body verbatim + the Verify at: appendix):
  //  P1 tool context — one EXTRA user message per tool the prompt names, each carrying ONE
  //     `resource` block whose text is that tool's descriptor + inputSchema (generated into
  //     data/mcp/prompt-context.json). Without it a host that fetches a walkthrough still has to
  //     guess the input shapes of tools it cannot even see in its trimmed tools/list. Overflow
  //     past the generator's 40 KB budget arrives as `resource_link` instead of an inline body.
  //     ⛔ No receipt:// URIs and no expected hashes: a prompt states what to run, never what the
  //     answer will be — an expected hash in the prompt text is a value to match instead of a
  //     computation to verify.
  //  P2 argument echo — supplied values are appended to message 0 as a plain "Arguments supplied:"
  //     list so the model sees what the host bound. ECHO ONLY: a value is never fetched, resolved
  //     or executed here, and the body above it stays byte-verbatim.
  //  P3 completable arguments — an argument with a derivable domain (node page URL, chain id,
  //     tool name) gets a completion callback, which is also what makes the SDK advertise
  //     capabilities.completions on this server.
  for (const sp of (showcasePrompts?.prompts ?? [])) {
    const argsSchema = {};
    for (const a of (sp.arguments ?? [])) {
      const base = a.required
        ? z.string().describe(a.description)
        : z.string().optional().describe(a.description);
      // Every declared argument is wired to the completer UNCONDITIONALLY — what it answers is the
      // index's business, not the registration's: an argument with a derivable domain gets its
      // prefix-matched values, a free-text one (a dollar cap, the caller's own endpoint) gets the
      // spec's empty list. Deliberately NOT gated on `completionIndex` being loaded: gating it
      // would make the ADVERTISED capability set depend on a generated file that generate.mjs
      // writes AFTER the precompute that captures initialize.json — i.e. a first run would bake a
      // card without `completions` and a second run would change it. Registration is static;
      // only the values are data.
      argsSchema[a.name] = completable(base, async (value, context) => {
        const idx = await getCompletionIdx();
        if (!idx) return [];
        return (completionValuesFor(idx, {
          ref: { type: 'ref/prompt', name: sp.id },
          argument: { name: a.name, value },
          context,
        }) ?? []).slice(0, COMPLETION_MAX_VALUES);
      });
    }
    regPrompt(sp.id, {
      title: sp.title,
      description: sp.one_line,
      argsSchema,
    }, async (args) => {
      const contextEntries = (await getPromptContext())?.prompts?.[sp.id] ?? [];
      const verify = sp.verify_surface ?? [];
      const base = verify.length
        ? sp.body + '\n\nVerify at:\n' + verify.map((u) => '- ' + u).join('\n')
        : sp.body;
      // Only arguments the SSOT declares, in SSOT order, and only those the host actually
      // supplied — an undeclared key a client sends is not echoed back into the prompt.
      const supplied = (sp.arguments ?? [])
        .filter((a) => args?.[a.name] !== undefined && args[a.name] !== '')
        .map((a) => '- ' + a.name + ': ' + String(args[a.name]));
      const text = supplied.length ? base + '\n\nArguments supplied:\n' + supplied.join('\n') : base;
      const messages = [{ role: 'user', content: { type: 'text', text } }];
      for (const entry of contextEntries) {
        messages.push({
          role: 'user',
          content: entry.text !== undefined
            ? { type: 'resource', resource: { uri: entry.uri, mimeType: 'application/json', text: entry.text } }
            : { type: 'resource_link', uri: entry.uri, name: entry.name },
        });
      }
      return { description: sp.one_line, messages };
    });
  }

  return server;
}

// Exported for build-time discovery precompute (scripts/precompute-discovery.mjs runs
// buildServer in Node via an in-memory transport to capture the static initialize/tools-list/
// resources-list/prompts-list responses, so the Worker never rebuilds 162 tools per request on
// the cold Free-plan CPU budget). Build-time only; the Worker entry point is `default` below.
export { buildServer, widgetGlue, stripCspMeta, loadData, HOT_TOOLS, fragmentLink, lifecycleStatusOf, orderToolsHotFirst, CALL_TOOL_NAME };

// ---------------------------------------------------------------------------
// Allowed origins for CORS
// ---------------------------------------------------------------------------
const ALLOWED_ORIGINS = new Set([
  'https://ainumbers.co',
  'https://www.ainumbers.co',
  'https://claude.ai',
  'https://app.claude.ai',
  'http://localhost:3000',
  'http://localhost:8787',
]);

// ---------------------------------------------------------------------------
// SEP-2243 — HTTP header standardization for Streamable HTTP (MCP 2026-07-28)
// ---------------------------------------------------------------------------
// A client MAY mirror JSON-RPC routing fields into HTTP headers so intermediaries
// can route/authorize without parsing the body. A server that parses the body MUST
// validate that the headers agree with it, and MUST reject a disagreement with
// HTTP 400 + JSON-RPC -32020 (HeaderMismatch). Code -32020, not -32001: the SEP's
// original -32001 was renumbered by modelcontextprotocol#2907 (see
// research/MCP728-Q1-MISMATCH-1-2026-07-27.md). -32602 is a DIFFERENT condition
// (unknown tool/resource, §T2) and must not be reused here.
//
// ⛔ DUAL-SUPPORT IS ERA-GATED, NOT BLANKET-PERMISSIVE (MCP728-CONFORM-FIX-2, mirroring the
// shipped anchor pattern). The final text makes these headers "REQUIRED for compliance" and
// makes a MISSING one a 400 + -32020 — the same code as a mismatch. But every legacy client in
// the field sends none of them, so rejecting absence unconditionally takes /mcp down for all of
// them. §T0.3 Q4 settles the interaction: a dual-era server MAY serve both eras concurrently on
// one endpoint, selecting era from how the client opens. So:
//   • a request that EXPLICITLY asserts 2026-07-28 is MODERN and is held to the modern rules,
//     presence included;
//   • anything else is LEGACY and keeps today's permissive behavior.
// ⚠ Era is never decided by the server default falling through — see isModernEra above.

// `=?base64?<b64>?=` sentinel: any header value that is not safely plain-ASCII is
// transported Base64-encoded and MUST be decoded before comparison. A raw string
// compare false-rejects every non-ASCII tool name.
const MCP_B64_SENTINEL = /^=\?base64\?(.*)\?=$/;

// ⛔⛔ PERMANENT mcp_name aliases (NORMTERM-FIX-MCPNAME-2, 2026-08-01) — resolved on DISPATCH
// only, never as a second tool registration. An old name is rewritten to its new name before
// any known-tool lookup or server build, so `tools/call` under either name reaches the SAME
// registered tool and returns the SAME execution_hash. Old names are NEVER added to the
// _registeredMcpNames set / chaingraph node mcp_name, so they never appear in tools/list — an
// agent discovers only the new name. No deprecation window (SO #0): these stay accepted
// permanently, never removed.
const MCP_NAME_ALIASES = {
  attest_mcp_server: 'lint_mcp_server_conformance',
  attest_settlement_orchestrator: 'lint_settlement_orchestrator_conformance',
};

function decodeMcpHeaderValue(raw) {
  const m = MCP_B64_SENTINEL.exec(raw);
  if (!m) return { ok: true, value: raw };
  try {
    const bin = atob(m[1]);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return { ok: true, value: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    return { ok: false, value: null };
  }
}

// The body value a given header must agree with. Returns undefined when the header
// does not apply to this method (e.g. Mcp-Name on tools/list) — undefined means
// "nothing to compare", which is not a mismatch.
function mcpNameBodyValue(body) {
  const m = body?.method;
  if (m === 'tools/call' || m === 'prompts/get') return body?.params?.name;
  if (m === 'resources/read') return body?.params?.uri;
  return undefined;
}

// Mcp-Name is REQUIRED only on the methods that carry a name/uri in params.
function mcpNameApplies(method) {
  return method === 'tools/call' || method === 'prompts/get' || method === 'resources/read';
}

/**
 * Validate SEP-2243 headers against the parsed JSON-RPC body.
 * @returns {null} when the request is conformant (including when a LEGACY-era client sends no
 *   SEP-2243 headers at all), or `{ header, headerValue, bodyValue, reason }`.
 */
function validateMcpHeaders(request, body, modernEra) {
  if (!body || typeof body !== 'object') return null;
  const h = request.headers; // Headers lookups are case-insensitive per fetch spec.

  const checks = [
    // MCP-Protocol-Version mirrors the modern _meta field. ⚠ That field lives in
    // `params._meta`, not at the body root — reading `body._meta` meant this compare
    // never fired (the R16 cell the audit left UNVERIFIED on this surface).
    ['MCP-Protocol-Version', h.get('mcp-protocol-version'),
      requestMeta(body)?.['io.modelcontextprotocol/protocolVersion'], true],
    ['Mcp-Method', h.get('mcp-method'), body?.method, true],
    ['Mcp-Name', h.get('mcp-name'), mcpNameBodyValue(body), mcpNameApplies(body?.method)],
  ];

  for (const [name, rawHeader, bodyValue, required] of checks) {
    if (rawHeader === null || rawHeader === undefined) {
      // Absence is a violation only for a MODERN-era request, and only for a header that
      // applies to this method. Same code and status as a mismatch — the final text gives
      // one code for missing, mismatched and invalid-character alike.
      if (modernEra && required) {
        return { header: name, headerValue: null, bodyValue: null, reason: 'missing' };
      }
      continue;
    }
    const decoded = decodeMcpHeaderValue(rawHeader.trim());
    if (!decoded.ok) {
      return { header: name, headerValue: rawHeader, bodyValue: null, reason: 'undecodable Base64 sentinel value' };
    }
    if (bodyValue === undefined) continue; // header does not apply to this method
    // Header NAMES are case-insensitive (handled above); header VALUES are not.
    if (decoded.value !== String(bodyValue)) {
      return { header: name, headerValue: decoded.value, bodyValue: String(bodyValue), reason: 'does not match the request body' };
    }
  }
  // Mcp-Param-{Name} headers come from an `x-mcp-header` annotation in a tool's
  // inputSchema. We declare none, so there is nothing to validate — and unknown
  // Mcp-Param-* headers MUST be forwarded and ignored, never rejected.
  return null;
}

// Per-request `_meta` (FINAL text, Basic §Per-request protocol fields). Both keys are REQUIRED
// on every modern request; "A request missing any required field is malformed; the server MUST
// reject it with JSON-RPC error code -32602 ... the response status MUST be 400 Bad Request."
// Legacy-era requests carry no _meta by definition and are exempt.
const MCP_REQUIRED_META_KEYS = [
  'io.modelcontextprotocol/protocolVersion',
  'io.modelcontextprotocol/clientCapabilities',
];

function missingRequiredMeta(body) {
  const meta = requestMeta(body);
  if (!meta || typeof meta !== 'object') return MCP_REQUIRED_META_KEYS.slice();
  return MCP_REQUIRED_META_KEYS.filter((k) => meta[k] === undefined || meta[k] === null);
}

// -32021 MissingRequiredClientCapability. The mechanism is wired so a handler needing a declared
// client capability can demand it; `data.requiredCapabilities` lists what was missing, status 400.
// ⚠ NO TOOL ON THIS WORKER REQUIRES A DECLARED CLIENT CAPABILITY, so nothing reaches this check
// today — REQUIRED_CLIENT_CAPABILITIES is empty and the path is UNREACHABLE. It is deliberately
// NOT given a synthetic trigger: inventing a required capability purely to make -32021 observable
// would be a fabricated conformance claim. Same standard the anchor worker applied.
const REQUIRED_CLIENT_CAPABILITIES = [];

function missingClientCapabilities(body, required) {
  if (!required || required.length === 0) return [];
  const declared = requestMeta(body)?.['io.modelcontextprotocol/clientCapabilities'] || {};
  const extensions = declared.extensions || {};
  return required.filter((c) => extensions[c] === undefined && declared[c] === undefined);
}

// ── SEP-2549 `CacheableResult` (2026-07-28 changelog, minor change 5) ────────────────────────────
// The RESULT object of every cacheable method carries `ttlMs` (freshness hint, ms) and `cacheScope`
// ("public" | "private"). RESULT-level fields: they do NOT replace the per-item `_meta.ttlMs` /
// `cacheScope` the resource descriptors below already carry, nor the per-tool `cacheHint` the
// precompute stamps — all three coexist, this addition is purely additive.
//
// The two static list frames (tools/list, prompts/list, resources/list) are stamped by frame() in
// scripts/precompute-discovery.mjs from the SAME numbers; this table is the SDK-fallback twin, kept
// as a duplicate-with-comment for the same reason the `resultType:'complete'` stamp is duplicated
// (the precompute is a build script, the worker cannot import from it at request time).
const CACHEABLE_RESULT_TTL_MS = {
  'tools/list':               86400000, // 24h — the per-tool cacheHint's TTL_MS (precompute-discovery.mjs)
  'prompts/list':             86400000, // 24h — same static definitions as the tools
  'resources/list':           21600000, // 6h  — TOOL_TTL_MS, the tool:// descriptor hint this list serves
  'resources/templates/list': 21600000, // 6h  — same descriptor family
  'resources/read':           21600000, // 6h  — floor only; overridden per-URI from the item's own _meta below
};
// "public" for every one of them: the bytes are identical for every caller (no per-caller content),
// so a shared cache may hold one copy. ⚠ The per-item `_meta.cacheScope` on the resource descriptors
// says "shared", which is NOT one of SEP-2549's two values — the result-level field uses the spec
// enum ("public") and the older `_meta` shape is left byte-unchanged (additive only).
const CACHEABLE_RESULT_SCOPE = 'public';

// The TTL to advertise for one concrete result. resources/read is per-URI (a receipt:// read is an
// immutable content-addressed artifact — RECEIPT_TTL_MS 365d — while a tool:// descriptor is 6h), so
// honour the hint the item already carries rather than flattening both to one number; the MINIMUM,
// because the result is only as fresh as its shortest-lived member.
function cacheableResultTtlMs(method, result) {
  const base = CACHEABLE_RESULT_TTL_MS[method];
  if (base === undefined) return undefined;
  if (method === 'resources/read' && Array.isArray(result?.contents)) {
    const hints = result.contents.map((c) => c?._meta?.ttlMs).filter((v) => typeof v === 'number' && v > 0);
    if (hints.length) return Math.min(...hints);
  }
  return base;
}

// Return `result` with the SEP-2549 pair stamped, in the same key order the static frames use
// (`resultType`, `ttlMs`, `cacheScope`, then the payload). Returns the SAME object reference when
// nothing applies (unknown method) or when the fields are already present — callers use identity to
// decide whether the body needs re-serialising.
function withCacheableResult(method, result) {
  if (!result || typeof result !== 'object') return result;
  if (result.ttlMs !== undefined || result.cacheScope !== undefined) return result;
  const ttlMs = cacheableResultTtlMs(method, result);
  if (ttlMs === undefined) return result;
  const { resultType, ...rest } = result;
  return { ...(resultType === undefined ? {} : { resultType }), ttlMs, cacheScope: CACHEABLE_RESULT_SCOPE, ...rest };
}

// Post-process a response off the SDK transport (MCP728-CONFORM-FIX-2). Two jobs, one parse:
//   • stamp `resultType: "complete"` when the SDK emitted a result without one — "The result
//     MUST include a resultType field", and the SDK's CallToolResult shape cannot express it;
//   • stamp the SEP-2549 `ttlMs`/`cacheScope` pair on the cacheable methods (resources/read and
//     resources/templates/list reach the SDK path; tools/list has its own branch at the call site);
//   • an unknown RPC method MUST be 404 + -32601. The SDK returns the right code with status 200.
//     ⚠ MODERN-ERA ONLY: a legacy stack may read 404 as "endpoint gone" rather than "method
//     unknown", so a legacy client keeps its 200.
// Handles both SSE (`event: message\ndata: {...}`) and plain-JSON framings. Any parse failure
// passes the original bytes through untouched — never a 500 for a shape we did not expect.
async function stampSdkResult(rawResponse, modernEra, method) {
  const text = await rawResponse.text();
  const headers = {};
  for (const [k, v] of rawResponse.headers.entries()) headers[k] = v;
  delete headers['content-length'];
  let status = rawResponse.status;
  let newText = text;
  try {
    let jsonStr = text, prefix = '', suffix = '';
    if (text.startsWith('event:')) {
      const lines = text.split('\n');
      const di = lines.findIndex((l) => l.startsWith('data: '));
      if (di >= 0) { prefix = lines.slice(0, di).join('\n') + '\ndata: '; suffix = '\n' + lines.slice(di + 1).join('\n'); jsonStr = lines[di].slice(6); }
    }
    const parsed = JSON.parse(jsonStr);
    if (parsed?.result) {
      let result = parsed.result;
      if (result.resultType === undefined) result = { resultType: 'complete', ...result };
      result = withCacheableResult(method, result);
      if (result !== parsed.result) {
        parsed.result = result;
        newText = prefix + JSON.stringify(parsed) + suffix;
      }
    }
    if (modernEra && status === 200 && parsed?.error?.code === -32601) status = 404;
  } catch (_) { /* unrecognised shape — pass through */ }
  return new Response(newText, { status, headers });
}

// ── MCP-SCREENS-1102-FIX-1: resources/read of a ui:// screen without the full build ──────────────
// A resources/read of one tool screen used to reach the full /mcp path: loadData() (catalog,
// chaingraph, search index, ...) plus a ~700-node buildServer(), only to return one HTML page. On
// a cold Free-plan isolate that tripped Cloudflare error 1102 (HTTP 503) on every screen. This
// serves the SAME bytes from the same assets with three small reads instead: the static
// resources/list frame (the exact set the full build registers), node-views.json (uri -> page),
// and the page itself. Nothing here builds a server, loads chaingraph.json or the search index.
// ⛔ A URI is only ever MATCHED against that registered set; the asset path is built from the
// matched entry's own slug/tool_id, never from the caller's string. Anything unmatched, malformed
// or failing to load returns null and the caller falls through to the unchanged full path.
const SCREEN_URI_PREFIX = 'ui://ainumbers/';
const SCREEN_NODE_URI_PREFIX = 'ui://ainumbers/node/';
const SCREEN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SCREEN_CACHE_MAX = 24; // bounded: node pages are ~90KB, PILOT widgets up to ~400KB
let _screenIndexP = null;
let _screenGlueP = null;
const _screenPages = new Map();

const screenAsset = async (env, path) => {
  const r = await env.ASSETS.fetch('https://assets.local/' + path);
  if (!r.ok) throw new Error('screen asset miss: ' + path + ' > ' + r.status);
  return r;
};

function getScreenIndex(env) {
  if (_screenIndexP) return _screenIndexP;
  const p = (async () => {
    // The registered set = the ui:// entries of the generated resources/list frame (the same
    // list a client sees); PILOT widgets and node views are then mapped onto it.
    const frame = (await (await screenAsset(env, 'mcp/static/resources-list.sse.txt')).text()).replace(ID_PLACEHOLDER, () => 'null');
    const registered = new Set((JSON.parse(sseToJson(frame))?.result?.resources ?? [])
      .map((r) => r?.uri).filter((u) => typeof u === 'string'));
    const index = new Map();
    for (const slug of PILOT) {
      const uri = SCREEN_URI_PREFIX + slug;
      if (registered.has(uri)) index.set(uri, { kind: 'pilot', id: slug });
    }
    const views = JSON.parse(await (await screenAsset(env, 'mcp/node-views.json')).text())?.views ?? [];
    for (const v of views) {
      if (typeof v?.uri === 'string' && typeof v?.tool_id === 'string'
          && v.uri === SCREEN_NODE_URI_PREFIX + v.tool_id && registered.has(v.uri)) {
        index.set(v.uri, { kind: 'node', id: v.tool_id });
      }
    }
    return index;
  })();
  _screenIndexP = p;
  p.catch(() => { if (_screenIndexP === p) _screenIndexP = null; });
  return p;
}

async function loadScreenHtml(env, uri, entry) {
  const hit = _screenPages.get(uri);
  if (hit !== undefined) return hit;
  if (!SCREEN_ID_RE.test(entry.id)) throw new Error('screen id not path-safe');
  let text;
  if (entry.kind === 'pilot') {
    // Same bytes as loadData's loadWidget: CSP meta stripped, then the AIN Bridge glue.
    if (!_screenGlueP) {
      _screenGlueP = screenAsset(env, 'ext-apps-inline.js').then((r) => r.text()).then(widgetGlue);
      _screenGlueP.catch(() => { _screenGlueP = null; });
    }
    text = stripCspMeta(await (await screenAsset(env, 'tools/' + entry.id + '.html')).text()) + await _screenGlueP;
  } else {
    // Same bytes as loadData's loadNodeView: the vendored page verbatim.
    text = await (await screenAsset(env, 'chaingraph/pages/' + entry.id + '.html')).text();
  }
  if (_screenPages.size >= SCREEN_CACHE_MAX) _screenPages.delete(_screenPages.keys().next().value);
  _screenPages.set(uri, text);
  return text;
}

// The resources/read result for one registered ui:// screen, stamped exactly as the SDK path
// stamps it (resultType, then ttlMs/cacheScope from the shared table), or null to fall through.
async function screenReadResult(env, uri) {
  if (typeof uri !== 'string' || !uri.startsWith(SCREEN_URI_PREFIX)) return null;
  const entry = (await getScreenIndex(env)).get(uri);
  if (!entry) return null;
  const text = await loadScreenHtml(env, uri, entry);
  return withCacheableResult('resources/read', {
    resultType: 'complete',
    contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text }],
  });
}

// ERROR-REGISTRY-REQUEST-ID-SPEC §2.1: the body is built by errors.mjs (`protocol.header_mismatch`,
// -32020 frozen; the -32001 → -32020 renumber history is permanent). `requestId` is threaded from
// the fetch handler for the additive envelope member.
function mcpHeaderMismatchResponse(mismatch, body, corsHeaders, requestId = null) {
  const detail = mismatch.reason === 'missing'
    ? `${mismatch.header} header is missing (REQUIRED for ${MCP_MODERN_VERSION} requests)`
    : mismatch.bodyValue === null
      ? `${mismatch.header} header value '${mismatch.headerValue}' has an ${mismatch.reason}`
      : `${mismatch.header} header value '${mismatch.headerValue}' ${mismatch.reason} value '${mismatch.bodyValue}'`;
  return protocolErrorResponse('protocol.header_mismatch', {
    id: body?.id ?? null,
    vars: { detail },
    requestId,
    headers: corsHeaders,
  });
}

// MCP728-T2B: the MODERN per-request version assertion (MCP-Protocol-Version header, or the
// _meta mirror) is checked HERE — before dispatch — so BOTH the O(1) static-discovery fast path
// (initialize/tools|resources|prompts-list, below) and the full SDK-transport path see the SAME
// validation. Previously only the SDK path validated it (and did so with its own generic -32000,
// not the FINAL spec's -32022 + structured data.supported/data.requested) while the static path
// ignored the header outright — two regimes, one unvalidated (MCP728-Q3-CONFIRM-1). This does NOT
// touch `initialize`'s legacy params.protocolVersion soft-negotiation (MCPVER-ECHO-FIX-1, still
// correct for a legacy client with no header) — only an explicit MODERN header assertion errors.
function unsupportedMcpVersionResponse(request, body, corsHeaders, requestId = null) {
  // ⚠ Only an EXPLICIT modern assertion (header or params._meta) can error here. `initialize`'s
  // legacy `params.protocolVersion` soft-negotiation is deliberately NOT folded in: the audit
  // recorded "an unknown legacy initialize version gets 200 instead of an error" as a separate
  // observation for the ORCH, and hard-failing it here would strand a legacy client asking for
  // a version outside our list — the exact stranding backwards compatibility forbids.
  const requested = assertedProtocolVersion(request, body);
  if (!requested || MCP_SUPPORTED_VERSIONS.includes(requested)) return null;
  // ERROR-REGISTRY-REQUEST-ID-SPEC §2.1: `protocol.unsupported_protocol_version` — -32022 +
  // data{supported, requested} frozen (never the SDK's generic -32000).
  return protocolErrorResponse('protocol.unsupported_protocol_version', {
    id: body?.id ?? null,
    vars: { requested, supported: MCP_SUPPORTED_VERSIONS },
    requestId,
    headers: corsHeaders,
  });
}

// C1 (WORKER-HARDENING-GENERATOR-1, 2026-08-22): the CPU-heavy routes below (AuthZEN JCS
// canonicalization + SHA-256 receipts; kernel execution on tools/call) carried ZERO rate-limit
// bindings on a Free-plan runtime with a documented 1102-exhaustion history -- one modest client
// loop could starve every other caller. Two independent Workers Rate Limiting bindings, same
// binding type + call shape already proven in anchor-suite/src/worker.mjs's RELAY_LIMITER:
// MCP_RATE_LIMITER (per-IP) bounds one source; MCP_GLOBAL_RATE_LIMITER (keyed on a constant
// string) bounds aggregate load even under IP-diverse rotation, which a per-IP-only limiter
// cannot (the audit's A1 finding on the sibling worker, applied here pre-emptively). The binding
// is a sliding-window REQUEST-RATE limiter, not a true concurrency tracker -- the closest built-in
// primitive without adding a Durable Object, which the audit calls out as a separate doctrine
// decision (0xAlpha audit §2 fix 3), not this row's scope. Both bindings are OPTIONAL at read
// time (undefined in local dev / before provisioning), so absence never blocks traffic -- only an
// explicit `success:false` from a configured binding does. Checked BEFORE any body parse on every
// POST to /mcp and /access/v1/* -- earlier and cheaper than the O(1) unknown-tool fast-path
// further down, which is UNCHANGED and still guards the full ~186-tool build cost for whatever
// gets past the limiter.
// MCP-REACH-DISPATCH-1 D3, PR 1 of 2 (2026-09-25): MCP_PREPARSE_LIMITER (ns 3005, per-IP 60/60 s)
// is called HERE, pre-parse, IN ADDITION to 3001/3002 -- deliberately a no-op change in observable
// behaviour, because 3005 is looser than 3001 (60 vs 30 per IP per minute) and both are evaluated,
// so the binding cannot start refusing anything 3001 was not already refusing. Its only job in this
// PR is to PROVE the namespace is provisioned and answering on a live deploy; PR 2 then moves
// 3001/3002 behind the size-capped parse and leaves 3005 as the sole pre-parse check, with static
// discovery routed to MCP_DISCOVERY_GLOBAL_LIMITER (ns 3006) instead of the heavy 3001/3002 pair.
// ⛔ Do not collapse the two PRs: an un-provisioned ratelimit binding reads as undefined, and this
// function treats undefined as "never block" -- so a single-PR version could ship a discovery path
// with NO limiter at all and no signal that it had.
async function rateLimitExceeded(request, env) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const checks = [];
  if (env.MCP_PREPARSE_LIMITER) checks.push(env.MCP_PREPARSE_LIMITER.limit({ key: ip }));
  if (env.MCP_RATE_LIMITER) checks.push(env.MCP_RATE_LIMITER.limit({ key: ip }));
  if (env.MCP_GLOBAL_RATE_LIMITER) checks.push(env.MCP_GLOBAL_RATE_LIMITER.limit({ key: 'global' }));
  if (checks.length === 0) return false; // unconfigured binding -- never block
  const results = await Promise.all(checks);
  return results.some((r) => r && r.success === false);
}

// ---------------------------------------------------------------------------
// WEBMCP-FEEDBACK-COLLECTOR-1 (2026-11-12) — POST /feedback, the out-of-band enum-only
// agent-feedback collector (WEBMCP-FEEDBACK-LOOP-BUILD-SPEC §S row B; rulings R1-R3, R5).
//
// Posture, all row-mandated:
//   * An HTTP ROUTE, never an MCP tool and never an mcp_name (R1; P4 — check-tool-names stays
//     green). Unauthenticated, exactly like /mcp and /access/v1 (§X: no caller authentication).
//   * ENUM-ONLY v1 (R2): the request is validated against the VENDORED schema twin
//     (data/mcp/agent-feedback.schema.json, byte-equal to the site's published
//     .well-known/agent-feedback.schema.json). No free text anywhere; unknown members are
//     ignored and never stored (the twin is pre-stable v0 and instructs consumers to ignore
//     them, so a v0.x field addition can never widen what this collector keeps).
//   * PRIVACY (R2 + the MCPUSAGE-ATTRIB-LOG-1 regime): the datapoint carries structural
//     metadata + the network ASN blob only. NEVER stored or logged: the IP address, the
//     User-Agent string, any request header, the raw body, or reporter free text (there is
//     no free-text field to store). agent_label arrives capped+charset-restricted by
//     validation and is never republished per-report.
//   * LIMITERS [AF-5]: FEEDBACK_IP_LIMITER (ns 3003, 5/60 s per IP) + FEEDBACK_GLOBAL_LIMITER
//     (ns 3004, constant key). NEVER the shared 3002 'global' bucket — a feedback flood must
//     not be able to starve /mcp. The limiter keys on the connection IP; nothing about the
//     IP is stored anywhere.
//   * RESPONSE MATRIX [AF-11]: 202 accepted (after validation) · 400 schema violation with
//     CONSTANT validator strings that never echo body content · 413 over the 2048-byte cap ·
//     405 non-POST with Allow: POST · 429 limited. NO CORS surface added. No KV/R2/D1/DO
//     binding is added — AE's bounded retention is the storage.
//   * The AE write is fire-and-forget (ctx.waitUntil) and drop-on-error, exactly like the
//     existing telemetry writes — it can never block or fail the response.
// ---------------------------------------------------------------------------
const FEEDBACK_MAX_BYTES = 2048;   // spec: the body is at most 2048 bytes
const FEEDBACK_ENDPOINT = 'https://mcp.ainumbers.co/feedback';
const FEEDBACK_SCHEMA_URL = 'https://ainumbers.co/.well-known/agent-feedback.schema.json';
// Constant response bodies — the C2 posture: validator strings never carry body content, not
// even a fragment of a malformed-JSON message (JSON.parse's own error text can quote the input,
// so it is discarded wholesale, never surfaced).
const FEEDBACK_RESP = {
  accepted: { status: 'accepted', schema_version: 'ain-agent-feedback-v0' },
  methodNotAllowed: { error: 'feedback.method_not_allowed' },
  rateLimited: { error: 'feedback.rate_limited' },
  overCap: { error: 'feedback.payload_too_large', max_bytes: FEEDBACK_MAX_BYTES },
  invalidJson: { error: 'feedback.invalid_json' },
  schemaViolation: (violations) => ({ error: 'feedback.schema_violation', violations }),
};

// Minimal JSON-Schema validator over EXACTLY the keyword subset the vendored v0 twin uses
// (type / required / properties / const / oneOf-of-consts / pattern / maxLength). Deliberately
// NOT a general validator: the twin is the only schema this route will ever enforce, and any
// keyword a future schema version adds must be added HERE, consciously. Returns
// [{ path, rule }] pairs built from CONSTANT strings — never values — so a violation can be
// reported to the caller without echoing any body content back to it.
function validateFeedbackAgainstSchema(root) {
  const violations = [];
  const typeOk = (t, v) =>
    t === 'object' ? v !== null && typeof v === 'object' && !Array.isArray(v)
    : t === 'string' ? typeof v === 'string'
    : false;
  const check = (schema, value, path) => {
    if (schema === undefined) return;
    if (schema.type && !typeOk(schema.type, value)) { violations.push({ path, rule: 'type' }); return; }
    if (schema.const !== undefined && value !== schema.const) { violations.push({ path, rule: 'const' }); return; }
    if (Array.isArray(schema.oneOf) && !schema.oneOf.some((s) => s.const === value)) { violations.push({ path, rule: 'enum' }); return; }
    if (typeof value === 'string') {
      if (schema.maxLength !== undefined && value.length > schema.maxLength) violations.push({ path, rule: 'maxLength' });
      if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) violations.push({ path, rule: 'pattern' });
    }
    if (typeOk('object', value)) {
      for (const req of schema.required ?? []) {
        if (!(req in value)) violations.push({ path: path ? path + '.' + req : req, rule: 'required' });
      }
      for (const [key, sub] of Object.entries(schema.properties ?? {})) {
        if (key in value) check(sub, value[key], path ? path + '.' + key : key);
      }
    }
  };
  check(AGENT_FEEDBACK_SCHEMA, root, '');
  return violations;
}

// The registered-mcp_name set, for the collector-derived tool_known enrichment [BF-5]: the
// agent never asserts whether a tool exists — the collector derives it (tool_name integrity is
// collector-side). Mirrors the known-set derivation in the /mcp dispatch (the three
// registration legs: PILOT manifests, the fixed utility tools, non-deprecated ChainGraph node
// mcp_names) and SHARES its per-isolate cache, so the two can never disagree. Aliases resolve
// FIRST (the same table dispatch applies), because an old-name report describes the tool that
// actually answers today.
function feedbackToolKnown(data, rawName) {
  const known = (data.__toolNames ||= new Set([
    ...PILOT.map((s) => data.manifests[s]?.mcp_tool_definition?.name ?? s.replace(/-/g, '_')),
    ...UTILITY_TOOL_NAMES,   // single source of truth — see utility-tools.mjs
    ...(data.chaingraph?.nodes ?? []).filter((n) => n.mcp_name && n.status !== 'deprecated').map((n) => n.mcp_name),
  ]));
  return known.has(MCP_NAME_ALIASES[rawName] ?? rawName);
}

// WEBMCP-FEEDBACK-COLLECTOR-1 R5 [BF-1]: the unknown-tool and removed-tool early returns
// answered WITHOUT writing any datapoint before this row — the stream was blind to exactly the
// MCP-level failure class it exists to see. These writes keep the SDK-path datum's POSITIONAL
// layout byte-for-byte (blobs 1-5, both doubles, the index) so every existing positional reader
// (the external archiver, prior digests, ae-baseline-measure.yml) parses them unchanged; blob 6
// carries the R5 classification. Blob 3 keeps its infrastructure meaning ('ok' — these ARE
// HTTP 200 answers, the exact blindness R5 fixes); the MCP-level truth rides blob 6.
// Classification is 'unknown_tool' for BOTH paths (the R5 enum has no removed_tool class; a
// removed tool IS an unregistered one — the report-side analogue is failure_class
// 'tool_missing', which the schema defines as "does not exist, has been removed, or is not
// visible to the caller").
function writeToolCallEarlyReturnDatum(ctx, env, d) {
  if (!env.ANALYTICS) return;
  ctx.waitUntil(Promise.resolve().then(() => {
    try {
      env.ANALYTICS.writeDataPoint({
        blobs: [d.toolName, d.asn, 'ok', 'ainumbers-mcp', d.requestId, d.classification],
        doubles: [d.latencyMs, d.chainDepth ?? 0],
        indexes: [d.toolName],
      });
    } catch (_) { /* telemetry is best-effort; never affect the response */ }
  }));
}

// WEBMCP-FEEDBACK-COLLECTOR-1 R5 [BF-1]: the MCP-level outcome class of ONE tools/call answer,
// from its HTTP status + result envelope text. Exported for the offline contract test
// (scripts/test-agent-feedback.mjs) — the SDK dispatch path itself needs the Node transport
// shim, so the ok/tool_error legs are proven against this function directly. The scan is
// structurally sound: inside a JSON string value the quotes are escaped, so the byte sequence
// `"isError":true` can only be the real result member, never a payload echo. A non-string
// envelope (failed clone/read) yields null — an honest unknown, never a guessed class.
export function classifyToolCallEnvelope(status, bodyText) {
  if (status >= 500) return 'infrastructure_error';
  if (typeof bodyText !== 'string') return null;
  return /"isError":true/.test(bodyText) ? 'tool_error' : 'ok';
}

async function handleFeedbackRoute(request, env, ctx) {
  // 405 first: every non-POST answer, with the matrix-mandated Allow header. No CORS surface
  // on any /feedback response (spec: no CORS surface added).
  if (request.method !== 'POST') {
    return new Response(JSON.stringify(FEEDBACK_RESP.methodNotAllowed), {
      status: 405,
      headers: { 'Content-Type': 'application/json', Allow: 'POST' },
    });
  }
  // Limiters BEFORE any body read (cheapest rejection, bounds abuse): per-IP ns 3003, then the
  // constant-key global ns 3004. Unconfigured bindings (local dev / pre-provisioning) read as
  // undefined and never block — the same fail-open contract rateLimitExceeded() documents.
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const limiterChecks = [];
  if (env.FEEDBACK_IP_LIMITER) limiterChecks.push(env.FEEDBACK_IP_LIMITER.limit({ key: ip }));
  if (env.FEEDBACK_GLOBAL_LIMITER) limiterChecks.push(env.FEEDBACK_GLOBAL_LIMITER.limit({ key: 'feedback-global' }));
  if (limiterChecks.length && (await Promise.all(limiterChecks)).some((r) => r && r.success === false)) {
    return new Response(JSON.stringify(FEEDBACK_RESP.rateLimited), { status: 429, headers: { 'Content-Type': 'application/json' } });
  }
  // Size cap: 2048 bytes of ACTUAL body (Content-Length is advisory and can lie).
  let raw = null;
  try { raw = await request.arrayBuffer(); } catch { raw = null; }
  if (raw === null || raw.byteLength > FEEDBACK_MAX_BYTES) {
    return new Response(JSON.stringify(FEEDBACK_RESP.overCap), { status: 413, headers: { 'Content-Type': 'application/json' } });
  }
  // Parse + validate. Both 400 bodies are constant (or constant-structured); the JSON.parse
  // failure message is discarded precisely because it can quote a fragment of the input.
  let parsed;
  try { parsed = JSON.parse(new TextDecoder().decode(raw)); } catch { parsed = undefined; }
  if (parsed === undefined) {
    return new Response(JSON.stringify(FEEDBACK_RESP.invalidJson), { status: 400, headers: { 'Content-Type': 'application/json' } });
  }
  const violations = validateFeedbackAgainstSchema(parsed);
  if (violations.length) {
    return new Response(JSON.stringify(FEEDBACK_RESP.schemaViolation(violations)), { status: 400, headers: { 'Content-Type': 'application/json' } });
  }
  // Accepted. Fire-and-forget AE write — never blocks the 202, drop-on-error. The fields below
  // are ALL the collector keeps: the enum fields, tool_name, the optional hashes, the optional
  // capped agent_label, the optional occurred_at, the collector-derived tool_known, the network
  // ASN, and the request size. Nothing else from the body is read; nothing about the caller is
  // kept but the ASN. If the registered-name set cannot be derived (loadData failed), the
  // datapoint is DROPPED rather than written with a guessed tool_known — a false 'false' would
  // poison the digest's unmet-intent counter [BF-5].
  const report = parsed.report ?? {};
  const toolName = String(report.tool_name ?? '').slice(0, 128);
  let data = null;
  try { data = await loadData(env); } catch { data = null; }   // per-isolate cached
  if (data && env.FEEDBACK) {
    const toolKnown = feedbackToolKnown(data, toolName);
    const asn = String(request.cf?.asn ?? 'unknown');
    const byteLength = raw.byteLength;
    ctx.waitUntil(Promise.resolve().then(() => {
      try {
        env.FEEDBACK.writeDataPoint({
          // Blob order is FIXED (the digest joins positionally): tool, doorway, class,
          // expected hash, observed hash, agent_label, occurred_at, ASN, tool_known.
          blobs: [
            toolName,
            String(report.doorway),
            String(report.failure_class),
            typeof report.expected_hash === 'string' ? report.expected_hash : '',
            typeof report.observed_hash === 'string' ? report.observed_hash : '',
            typeof report.agent_label === 'string' ? report.agent_label : '',
            typeof report.occurred_at === 'string' ? report.occurred_at : '',
            asn,
            toolKnown ? 'true' : 'false',
          ],
          doubles: [byteLength],
          indexes: [String(report.failure_class)],   // the digest's primary aggregate key
        });
      } catch (_) { /* telemetry is best-effort; never affect the response */ }
    }));
  }
  return new Response(JSON.stringify(FEEDBACK_RESP.accepted), { status: 202, headers: { 'Content-Type': 'application/json' } });
}

// ---------------------------------------------------------------------------
// SPEC.md §13.11.2 — KYA-OS/Checkpoint response-proof rider (NORMATIVE, OPTIONAL, additive;
// CHECKPOINT-WORKER-1). Default OFF, on-demand rider only. Emitted at
// `result._meta["org.kya-os/response-proof"]` as `{jws, meta}` ONLY when BOTH hold:
//   (1) the request opted in — `params._meta["org.kya-os/response-proof"] === true`, and
//   (2) the serving worker holds a §16-anchored signing identity, configured by deploy:
//       OCG_SIGNING_KEY (secret, an Ed25519 private JWK {"kty":"OKP","crv":"Ed25519","x","d"}),
//       optional OCG_SIGNING_DID / OCG_SIGNING_KID for the §16.4 institutional did:web + KMS
//       pattern (did defaults to the key's own did:key; kid to its self-fragment).
// With no §16-anchored identity the rider is NOT emitted — absence is never worked around with a
// self-minted identity (credwork.mjs's per-call ephemeral did:key pairs are NOT §16-anchored and
// are deliberately NOT used here). The legacy keys `org.kya-os/proof` and bare `proof` are never
// emitted; the signature-covered upstream `prf` envelope profile (their schema v1.1.0) is an
// opt-in this profile does not claim. PARTIAL mapping — `nonce`, `audience`, `sessionId` (3 of 7
// REQUIRED ProofMeta members) are structurally absent from an OCG serve path and MUST NOT be
// invented, so the emitted object MUST NOT be presented to a KYA-OS verifier as a conformant
// response-proof; the §13.12 limitation statement rides BESIDE the proof (a sibling `_meta` key —
// the proof object itself is `additionalProperties:false` at both levels). A view, not a fact:
// generated downstream of `execution_hash`, hash-excluded (upstream §7.6: `_meta` is never hashed
// or trusted, and foreign `_meta` keys MUST NOT enter their computations, so the rider cannot
// corrupt a co-resident full KYA-OS proof path), mints no new hash, MUST NOT bump
// `chaingraph_version`, and never replaces `audit_signature`/§16 or the `vc`/§13.11 export.
// ---------------------------------------------------------------------------
const KYA_RESPONSE_PROOF_KEY = 'org.kya-os/response-proof';           // the ONLY proof key (never the legacy keys)
const KYA_RESPONSE_PROOF_STATUS_KEY = 'ainumbers/response-proof-status'; // §13.12 limitation statement, beside the proof
const KYA_PROOF_LIMITATION =
  'PARTIAL mapping per SPEC.md §13.11.2: 3 of 7 REQUIRED KYA-OS ProofMeta members (nonce, audience, sessionId) ' +
  'are structurally absent from this serve path — this object MUST NOT be presented to a KYA-OS verifier as a ' +
  'valid org.kya-os/response-proof. Gating: default OFF, on-demand rider only.';

function b64urlEncodeBytes(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecodeBytes(s) {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
// Upstream §7.3 serve-time digests, "body" profile: SHA-256 over the RFC 8785/JCS form of the
// value, `sha256:`-prefixed lowercase hex. Uses the SAME vendored canonicalizer as §4/§PPH-1.
async function kyaSha256Jcs(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(jcsStringify(value)));
  return 'sha256:' + [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
// The §16-anchored signing identity, or null when unconfigured/misconfigured (a malformed
// identity is misconfiguration — never silently self-minted). Not exported; exercised through
// buildResponseProof.
async function responseProofIdentity(env) {
  const raw = env?.OCG_SIGNING_KEY;
  if (typeof raw !== 'string' || raw === '') return null;
  let jwk;
  try { jwk = JSON.parse(raw); } catch { return null; }
  if (!jwk || jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string' || typeof jwk.d !== 'string') return null;
  let key, pub;
  try {
    key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, crv: jwk.crv, x: jwk.x, d: jwk.d }, { name: 'Ed25519' }, false, ['sign']);
    pub = await crypto.subtle.importKey('raw', b64urlDecodeBytes(jwk.x), { name: 'Ed25519' }, true, []);
  } catch { return null; }
  const did = (typeof env?.OCG_SIGNING_DID === 'string' && env.OCG_SIGNING_DID !== '')
    ? env.OCG_SIGNING_DID
    : await rawPubkeyToDidKey(pub);
  if (typeof did !== 'string' || !did.startsWith('did:')) return null; // a non-DID is misconfiguration, never stamped
  // kid: explicit override, else the did:key self-fragment (`did:key:z6Mk…#z6Mk…`). A did:web has
  // no derivable fragment — an explicit OCG_SIGNING_KID is required there, else no rider.
  const kid = (typeof env?.OCG_SIGNING_KID === 'string' && env.OCG_SIGNING_KID !== '')
    ? env.OCG_SIGNING_KID
    : (did.startsWith('did:key:') ? did + '#' + did.slice('did:key:'.length) : null);
  if (typeof kid !== 'string' || kid === '') return null;
  return { key, did, kid };
}
// Build the `{jws, meta}` proof object, or null when the §13.11.2 preconditions are not met.
// `meta` carries exactly the populatable members — did, kid, requestHash, responseHash, ts — and
// the JWS claims payload IS that same object (JCS form), so payload members reconcile exactly
// with the emitted meta members, including the gaps. `jws` is a compact JWS, alg "EdDSA" over
// Ed25519, protected header {alg, kid}, per the landed §13.11.2 text.
async function buildResponseProof({ method, params, result, env }) {
  const identity = await responseProofIdentity(env);
  if (!identity) return null; // no §16-anchored identity — the rider is NOT emitted
  const hashableParams = { ...(params ?? {}) };
  delete hashableParams._meta; // upstream §7.3 "body" profile: {method, params} minus params._meta
  const meta = {
    did: identity.did,
    kid: identity.kid,
    requestHash: await kyaSha256Jcs({ method, params: hashableParams }),
    responseHash: await kyaSha256Jcs(result?.content ?? []), // over the response content only
    ts: Math.floor(Date.now() / 1000), // emission time, Unix epoch seconds
  };
  const enc = new TextEncoder();
  const signingInput = b64urlEncodeBytes(enc.encode(jcsStringify({ alg: 'EdDSA', kid: identity.kid })))
    + '.' + b64urlEncodeBytes(enc.encode(jcsStringify(meta)));
  const sig = await crypto.subtle.sign({ name: 'Ed25519' }, identity.key, enc.encode(signingInput));
  return { proof: { jws: signingInput + '.' + b64urlEncodeBytes(new Uint8Array(sig)), meta } };
}
export { buildResponseProof, KYA_RESPONSE_PROOF_KEY, KYA_RESPONSE_PROOF_STATUS_KEY };

// ---------------------------------------------------------------------------
// Cloudflare Workers entry point
// ---------------------------------------------------------------------------
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const corsHeaders = {
      'Access-Control-Allow-Origin': ALLOWED_ORIGINS.has(origin) ? origin : 'https://ainumbers.co',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      // SEP-2243 routing headers must survive the browser preflight, or a browser
      // client that sends them never reaches the worker at all.
      'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Mcp-Method, Mcp-Name',
      'Access-Control-Expose-Headers': 'Mcp-Session-Id',
      // Scan finding #8: /mcp responds JSON-RPC only, never HTML/script -- a restrictive
      // default-src blocks nothing legitimate and closes the header-omission warning.
      'Content-Security-Policy': "default-src 'none'",
      // C3/A4 (WORKER-HARDENING-GENERATOR-1, 2026-08-22): every dynamic branch below spreads
      // corsHeaders into its Response, so adding these two here covers all of them in one place --
      // JSON-RPC/AuthZEN decision responses and SSE must never be cached (a cached SSE reply
      // through an intermediary is a stale-replay hazard), and nosniff closes the MIME-sniffing
      // gap the audit noted. The three well-known routes below explicitly re-set Cache-Control to
      // `public, max-age=3600` AFTER spreading corsHeaders -- that later key wins and stays
      // correct/unchanged; they keep nosniff from here, which is harmless on a static JSON/CBOR body.
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    };

    // ERROR-REGISTRY-REQUEST-ID-SPEC §3: ONE correlation uuid per request, reused by every error
    // this request produces (protocol-layer error bodies AND the structured tool error, and
    // appended to the tools/call Analytics datum). The JSON-RPC `id` member keeps echoing
    // body.id — `request_id` is CORRELATION, `id` is REPLY ADDRESSING; they are different things.
    const requestId = mintRequestId();

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // Health check
    if (url.pathname === '/health' || url.pathname === '/') {
      return Response.json({ status: 'ok', server: 'ainumbers-mcp-apps', version: PILOT.version }, { headers: corsHeaders });
    }

    // Estate federation links (§N4, AGENTIC-NAV-BUILD-SPEC.md) — the 4 Post Oak Labs
    // MCP-estate servers (ainumbers compute, ainumbers anchor, ApexLogics, OmegaCentauri)
    // cross-link each other's server cards/manifests. No standard `rel` exists for this
    // yet (ahead of spec) — we define `sibling-server` inline here.
    // Entries were removed 2026-10 because each target 404s; re-add one only when its manifest serves 200.
    const SIBLING_SERVERS = [];

    // Well-known MCP server card (SEP-1649 / SEP-2127) — static discovery descriptor for agents
    // and MCP clients that fetch /.well-known/mcp/server-card.json before connecting.
    if (url.pathname === '/.well-known/mcp/server-card.json') {
      // PROMPTS-WORKER-CONTEXT-1 P3: capabilities are READ from the build-time initialize capture,
      // never hand-typed here. The literal that used to sit inline said `tools/resources/prompts`
      // and knew nothing about `completions` — a card is a promise about the wire, and a
      // hand-typed promise drifts the moment a capability is added (exactly this row). On an asset
      // miss the field is OMITTED rather than guessed: no claim beats a stale claim.
      let cardCapabilities = null;
      try { cardCapabilities = (await getStaticInitialize(env)).capabilities; } catch { /* omit */ }
      return Response.json({
        schema_version: 'mcp-server-card-v1',
        name: 'ainumbers-mcp-apps',
        title: 'AINumbers MCP Apps',
        description: 'Live MCP endpoint for the AINumbers fintech suite: chainable OpenChainGraph compute nodes with verifiable SHA-256 execution hashes, flagship browser-tool widgets, and catalog search (find_tool / find_chain / run_chain). run_chain and export_artifact responses include a ledger_url fragment link for human verification at ledger.ainumbers.co. Deterministic, zero-PII, zero payload logging.',
        version: PILOT.version,
        publisher: { name: 'Post Oak Labs', url: 'https://postoaklabs.com' },
        license: 'CC-BY-4.0',
        endpoints: [
          { url: 'https://mcp.ainumbers.co/mcp', transport: 'streamable-http', protocol_version: '2025-06-18', authentication: 'none' },
        ],
        ...(cardCapabilities ? { capabilities: cardCapabilities } : {}),
        registry: 'co.ainumbers/tools',
        documentation: 'https://ainumbers.co/mcp.html',
        // WEBMCP-FEEDBACK-COLLECTOR-1 [BF-2] (iii): the feedback pointer in the served server
        // card — one of the four in-band discovery surfaces. The schema URL is the SITE-published
        // twin; the worker-served .well-known descriptor is row C2's deliverable, not this row's.
        feedback: {
          endpoint: 'https://mcp.ainumbers.co/feedback',
          schema: 'https://ainumbers.co/.well-known/agent-feedback.schema.json',
        },
        standard: 'https://ainumbers.co/chaingraph/openchain-graph-spec.html',
        llms_txt: 'https://ainumbers.co/llms.txt',
        links: SIBLING_SERVERS,
      }, { headers: { ...corsHeaders, 'Cache-Control': 'public, max-age=3600' } });
    }

    // SEP-1960 well-known MCP manifest — /.well-known/mcp (distinct convention from the
    // SEP-1649 server-card path above; served so either discovery convention resolves).
    // Cheap + additive: static descriptor + sibling-server links, no new tool, no kernel.
    if (url.pathname === '/.well-known/mcp') {
      return Response.json({
        schema_version: 'mcp-manifest-sep-1960-v1',
        name: 'ainumbers-mcp-apps',
        mcp_endpoint: 'https://mcp.ainumbers.co/mcp',
        protocol_version: '2025-06-18',
        server_card: 'https://mcp.ainumbers.co/.well-known/mcp/server-card.json',
        publisher: { name: 'Post Oak Labs', url: 'https://postoaklabs.com' },
        links: SIBLING_SERVERS,
      }, { headers: { ...corsHeaders, 'Cache-Control': 'public, max-age=3600' } });
    }

    // SCRAPI /.well-known/scitt-keys discovery surface (§P7.a, PC-7-INTEROP-EXPORTS-SPEC.md,
    // draft-ietf-scitt-scrapi-11's well-known-configuration family) — a CBOR COSE_KeySet
    // (RFC 9052 §7: an array of COSE_Key maps) for verifiers discovering the key(s) OCG's RFC 9942
    // COSE-Receipt export profile (_scitt.mjs) signs with. Minimal local CBOR array/map/uint encoder
    // ONLY — deliberately NOT importing _scitt.mjs/kernels/_anchor-testutil.mjs here: those pull in
    // node:crypto's Ed25519 sign/verify for the (Node-CLI-only) signing/verification path, and this
    // live Worker route needs no signing, only encoding, so it stays off that import graph entirely.
    // OCG operates no persistent SCITT Transparency Service signing identity today (SPEC.md §20: "OCG
    // implementations are NOT SCITT Transparency Services") — so this is an honestly EMPTY key set
    // (CBOR array(0), byte 0x80), not a fabricated one; a future operator-held key is additive.
    if (url.pathname === '/.well-known/scitt-keys') {
      const cborArrayOfKeys = (keys) => {
        const head = (major, n) => (n < 24 ? [(major << 5) | n] : n < 256 ? [(major << 5) | 24, n] : (() => { throw new Error('key set too large for this minimal encoder'); })());
        const bstr = (bytes) => [...head(2, bytes.length), ...bytes];
        const uint = (n) => head(0, n);
        const negint = (n) => head(1, -1 - n); // n MUST be negative
        const coseKeyBytes = (rawPub) => {
          // COSE_Key map, canonical label order 1 < 3 < -1 < -2: {1:1 (kty:OKP), 3:-8 (alg:EdDSA), -1:6 (crv:Ed25519), -2:<x>}
          const entries = [...head(5, 4), ...uint(1), ...uint(1), ...uint(3), ...negint(-8), ...negint(-1), ...uint(6), ...negint(-2), ...bstr(rawPub)];
          return entries;
        };
        return new Uint8Array([...head(4, keys.length), ...keys.flatMap(coseKeyBytes)]);
      };
      const body = cborArrayOfKeys([]); // no persistent signing identity today — see comment above
      return new Response(body, { headers: { ...corsHeaders, 'Content-Type': 'application/cose-key-set', 'Cache-Control': 'public, max-age=3600' } });
    }

    // AuthZEN 1.0 Authorization API — Policy Decision Point (OpenID, Final Mar 2026).
    // `context` is OPTIONAL: a plain request decides from the built-in server-side
    // policy (the certification fixture); an opt-in OCG §21.4 gate in context uses
    // the SAME gate evaluator every executing surface uses. Every decision carries
    // an additive OCG execution_hash receipt — the "provable decision" delta over
    // other PDPs. Never alters comparator-gate semantics.

    // WORKER-CAPS-1 (2026-09-03, audit WORK-1): the P1-2 request-body cap the /mcp branch
    // enforces (same MAX_REQUEST_BODY_BYTES, same two-step shape: Content-Length first,
    // then the post-read length backstop for a chunked/absent header — read the P1-2 comment
    // block in the /mcp branch below) now guards EVERY /access/v1 JSON parse. Before this,
    // each rate-limited /access/v1 request could carry an arbitrarily large body, fully
    // parsed — and on evaluation(s) additionally canonicalized + SHA-256'd per receipt.
    // `request.text()` drains the stream exactly as `request.json()` did, so the branches
    // below must use the returned parsed value only (they do — nothing re-reads the stream).
    // The rejection is byte-identical to /mcp's P1-2 (413 + the same body): one canonical
    // over-cap error across the whole public surface, no per-route client handling needed.
    // Enforced by scripts/test-access-caps.mjs (preflight gate).
    async function readAccessV1BodyWithCap(request) {
      const declaredLength = Number(request.headers.get('content-length'));
      if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BODY_BYTES) {
        return { overCap: true, body: undefined };
      }
      const raw = await request.text().catch(() => undefined);
      if (raw !== undefined && raw.length > MAX_REQUEST_BODY_BYTES) {
        return { overCap: true, body: undefined };
      }
      let body;
      try { body = raw === undefined || raw === '' ? undefined : JSON.parse(raw); }
      catch { body = undefined; }
      return { overCap: false, body };
    }
    function accessV1BodyCapResponse(corsHeaders, requestId) {
      // ERROR-REGISTRY-REQUEST-ID-SPEC §2.1: one name (`protocol.invalid_request.body_too_large`),
      // three call sites, each keeping its measured status.
      return protocolErrorResponse('protocol.invalid_request.body_too_large', {
        id: null,
        vars: { limit: MAX_REQUEST_BODY_BYTES },
        requestId,
        headers: corsHeaders,
      });
    }

    if (url.pathname === '/access/v1/evaluation' || url.pathname === '/access/v1/evaluations') {
      if (request.method !== 'POST') {
        return new Response(JSON.stringify({ decision: false, context: { error: 'method_not_allowed', detail: 'POST only' } }),
          { status: 405, headers: { ...corsHeaders, 'Allow': 'POST, OPTIONS', 'Content-Type': 'application/json' } });
      }
      if (await rateLimitExceeded(request, env)) {
        return new Response(JSON.stringify({ decision: false, context: { error: 'rate_limited', detail: 'Too many requests. Wait and retry.' } }),
          { status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Retry-After': '10' } });
      }
      // WORKER-CAPS-1: cap the parse BEFORE it happens (see readAccessV1BodyWithCap above).
      // An under-cap body that is not valid JSON still falls through to the route's own
      // malformed_request 400 below — the cap only polices SIZE, nothing else changes.
      const azRead = await readAccessV1BodyWithCap(request);
      if (azRead.overCap) return accessV1BodyCapResponse(corsHeaders, requestId);
      const azBody = azRead.body;
      if (azBody === undefined) {
        return new Response(JSON.stringify({ decision: false, context: { error: 'malformed_request', detail: 'request body is not valid JSON' } }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
      // Batch: POST /access/v1/evaluations -> { evaluations: [ {decision, context}, ... ] }
      if (url.pathname === '/access/v1/evaluations') {
        const azBatch = await authzenEvaluateBatch(azBody);
        const batchStatus = azBatch.context && azBatch.context.error ? 400 : 200;
        return new Response(JSON.stringify(azBatch), { status: batchStatus, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
      const azResult = await authzenEvaluateWithReceipt(azBody);
      const azStatus = azResult.context.error ? 400 : 200;
      return new Response(JSON.stringify(azResult), { status: azStatus, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    // AuthZEN search endpoints: POST /access/v1/search/{subject|resource|action}
    // Returns the fixture entity set in the standard search-response shape.
    if (url.pathname === '/access/v1/search/subject' ||
        url.pathname === '/access/v1/search/resource' ||
        url.pathname === '/access/v1/search/action') {
      if (request.method !== 'POST') {
        return new Response(JSON.stringify({ results: [], page: { next_token: '', count: 0, total: 0 }, context: { error: 'method_not_allowed', detail: 'POST only' } }),
          { status: 405, headers: { ...corsHeaders, 'Allow': 'POST, OPTIONS', 'Content-Type': 'application/json' } });
      }
      if (await rateLimitExceeded(request, env)) {
        return new Response(JSON.stringify({ results: [], page: { next_token: '', count: 0, total: 0 }, context: { error: 'rate_limited', detail: 'Too many requests. Wait and retry.' } }),
          { status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Retry-After': '10' } });
      }
      // WORKER-CAPS-1: same cap on the search routes' parse. The body is accepted and not
      // required here (fixture responses), so an under-cap body that is not valid JSON stays
      // accepted-and-ignored — only the SIZE is newly policed, via the shared helper above.
      const searchRead = await readAccessV1BodyWithCap(request);
      if (searchRead.overCap) return accessV1BodyCapResponse(corsHeaders, requestId);
      const kind = url.pathname.slice('/access/v1/search/'.length);
      return new Response(JSON.stringify(authzenSearch(kind)), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    // WEBMCP-FEEDBACK-COLLECTOR-1: the out-of-band enum-only agent-feedback collector
    // (WEBMCP-FEEDBACK-LOOP-BUILD-SPEC row B). An HTTP route, never an MCP tool (R1/P4); the
    // response matrix, limiters and privacy posture live in handleFeedbackRoute above.
    if (url.pathname === '/feedback' || url.pathname === '/feedback/') {
      return handleFeedbackRoute(request, env, ctx);
    }

    // MCP endpoint
    // MCP-STREAMABLE-HTTP-CONFORMANCE-1: a trailing slash is the same door — the live 2026-09-11
    // probe showed GET /mcp/ → 404, which directory checkers read as "no Streamable HTTP here".
    if (url.pathname === '/mcp' || url.pathname === '/mcp/') {
      // This server is stateless (sessionIdGenerator: undefined) and builds a fresh
      // server+transport per request, so it cannot serve the optional server->client SSE
      // notification channel that a GET opens. Handing GET to the transport either throws
      // (fast 500) or opens an SSE stream that never closes -> the Workers runtime cancels
      // the "hung" request after ~30s. The MCP Streamable HTTP spec permits 405 when no
      // server->client stream is offered; the node SDK treats 405 as "no stream" and proceeds
      // normally. POST (client->server JSON-RPC) is the only supported method here.
      // DELETE joins GET here (MCP728-CONFORM-FIX-2). The transport page is explicit: "HTTP GET or
      // DELETE to the MCP endpoint: respond with 405 Method Not Allowed." DELETE was the legacy
      // session-termination verb SEP-2567 removed, and this worker has never had a session to
      // terminate (sessionIdGenerator: undefined) — it answered 200 + an empty body, a no-op. So no
      // client behavior depends on the 200, and the Allow header stops advertising a verb the
      // revision removed. This is NOT era-gated: a DELETE carries no body to assert an era from,
      // and 405 is what both a legacy SDK ("no session termination offered") and a modern client
      // expect. Mirrors the anchor worker, which returns 405 for both verbs unconditionally.
      // MCP-STREAMABLE-HTTP-CONFORMANCE-1 supersedes the blanket GET/HEAD/DELETE 405 above
      // (MCP728-CONFORM-FIX-2) in three ways, per MCP spec 2025-03-26 / 2025-06-18 Streamable HTTP:
      //   • GET with Accept: text/event-stream opens a real server->client SSE channel
      //     (openSseKeepaliveStream above) — this is the stream the old guard said could not
      //     exist; it is NOT routed into the SDK transport, so the "hung request" outage class
      //     that guard closed (memory project-ainumbers-mcp-get-405) stays closed: the stream
      //     emits an immediate frame plus 25 s keepalives and cancels its timer on disconnect.
      //   • DELETE that PRESENTS the session id issued at initialize is honoured with 204
      //     (session end). The session is stateless behind the scenes, so this is a clean
      //     acknowledgement, not a state teardown. A bare DELETE (no id) has nothing to end and
      //     stays 405 — the exact shape post-deploy smoke §4 and gate-mcp-era.mjs assert.
      //   • everything else (HEAD, GET without the SSE Accept) stays a spec-clean 405, with Allow
      //     now advertising exactly what this endpoint serves. Allow never lists DELETE — the verb
      //     SEP-2567 removed (both gates assert its absence from Allow).
      if (request.method === 'GET' || request.method === 'HEAD') {
        // The stream is SESSION-GATED, mirroring the reference SDK's StreamableHTTPServerTransport
        // with sessions enabled: a GET that presents the Mcp-Session-Id issued at initialize gets
        // the server->client channel; a session-less GET gets the same spec-clean 405 as before
        // this row (status + Allow byte-identical, so gate-mcp-era's verb assertion and the
        // post-deploy smoke stay green, and a probe that never completed initialize is correctly
        // told "no stream for you" — it has no session to stream to).
        if (request.method === 'GET' && request.headers.get('mcp-session-id')
            && (request.headers.get('Accept') ?? '').toLowerCase().includes('text/event-stream')) {
          return openSseKeepaliveStream(corsHeaders, request);
        }
        return protocolErrorResponse('protocol.method_not_allowed.post_guidance', {
          id: null,
          requestId,
          headers: { ...corsHeaders, 'Allow': 'POST, GET, OPTIONS' },
        });
      }
      if (request.method === 'DELETE') {
        const sid = request.headers.get('mcp-session-id');
        if (sid) return new Response(null, { status: 204, headers: { ...corsHeaders, 'Mcp-Session-Id': sid, 'Allow': 'POST, GET, OPTIONS' } });
        return protocolErrorResponse('protocol.method_not_allowed.delete_guidance', {
          id: null,
          requestId,
          headers: { ...corsHeaders, 'Allow': 'POST, GET, OPTIONS' },
        });
      }

      // C1: checked before any body parse -- see rateLimitExceeded() above for the two-binding
      // rationale (per-IP + small global ceiling).
      if (await rateLimitExceeded(request, env)) {
        // ERROR-REGISTRY-REQUEST-ID-SPEC §2.3 DOCTRINE: throttle is never conflated. -32029 is a
        // TRANSPORT-AVAILABILITY condition (fires pre-parse, before any validation; remedy is
        // time, not input correction) — this limiter short-circuit is its ONLY emission site.
        return protocolErrorResponse('protocol.rate_limited', {
          id: null,
          requestId,
          headers: { ...corsHeaders, 'Retry-After': '10' },
        });
      }

      // P1-2 (WORKER-IDREPLACE-DOS-1): cap the request body BEFORE parsing it. An unbounded body on
      // an unauthenticated public endpoint is free CPU — the parse alone is attacker-controlled work.
      // Content-Length is the byte-accurate check and Cloudflare sets it on a buffered POST; the
      // post-read length check below is the backstop for a chunked/absent-header request. That second
      // check counts UTF-16 code units, which is CONSERVATIVE in the safe direction (UTF-8 bytes >=
      // code units, so anything it rejects is genuinely over the cap).
      const declaredLength = Number(request.headers.get('content-length'));
      if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BODY_BYTES) {
        return protocolErrorResponse('protocol.invalid_request.body_too_large', {
          id: null,
          vars: { limit: MAX_REQUEST_BODY_BYTES },
          requestId,
          headers: corsHeaders,
        });
      }

      // Parse body once -- needed for both the MCP handler and telemetry extraction.
      // Read as TEXT first so the cap can be enforced on a request that declared no Content-Length.
      // (request.text() drains the stream exactly as request.json() did — the parsed body is passed
      // explicitly to transport.handleRequest below, and toReqRes() rebuilds the request bodyless,
      // so nothing downstream re-reads the stream. See the audit-F1 note just below.)
      const rawBody = await request.text().catch(() => undefined);
      if (rawBody !== undefined && rawBody.length > MAX_REQUEST_BODY_BYTES) {
        return protocolErrorResponse('protocol.invalid_request.body_too_large', {
          id: null,
          vars: { limit: MAX_REQUEST_BODY_BYTES },
          requestId,
          headers: corsHeaders,
        });
      }
      let body;
      try { body = rawBody === undefined || rawBody === '' ? undefined : JSON.parse(rawBody); }
      catch { body = undefined; }

      // Fast-fail on a syntactically-invalid JSON body (audit F1, 2026-07-09). `request.json()`
      // consumes the fetch Request's body stream; if it fails to parse, `body` is `undefined`
      // here and toReqRes(request) below reconstructs a Node req from the SAME (now-drained)
      // Request. Falling through with body===undefined made the SDK's transport.handleRequest
      // try to re-read that exhausted stream, which never resolves -- every unparseable-JSON
      // POST hung for the full HANG_GUARD_MS (25s) before the watchdog forced a 504
      // "Server timeout" ("Not JSON" 500-adjacent handshake stall). A syntactically-valid JSON
      // body that merely fails JSON-RPC shape validation (e.g. missing "method") is unaffected
      // — it still reaches transport.handleRequest with a real parsed `body` and gets the SDK's
      // fast 400/-32700 response. Only reject fast when the body could not be parsed at all.
      if (body === undefined && request.method === 'POST') {
        return protocolErrorResponse('protocol.parse_error', {
          id: null,
          requestId,
          headers: corsHeaders,
        });
      }

      // P1-1 (WORKER-IDREPLACE-DOS-1): refuse JSON-RPC BATCHES, structurally and early.
      // An array body carries no scalar `id` and no string `method`, so it slips past every O(1)
      // fast path below and lands on the full ~186-tool server build — once per element. That is the
      // documented Error-1102 (HTTP 503) source, reachable unauthenticated at N-times amplification
      // for one request. It is also the multiplier that turned the `$'` splice above from a 2x
      // response into an outage. Rejecting here costs one Array.isArray and happens before any build.
      // Spec-correct as well as safe: MCP REMOVED JSON-RPC batching in the 2025-06-18 revision, and
      // this worker has never advertised support for it.
      if (Array.isArray(body)) {
        return protocolErrorResponse('protocol.invalid_request.batching', {
          id: null,
          requestId,
          headers: corsHeaders,
        });
      }

      // P0b (WORKER-IDREPLACE-DOS-1): a PRESENT id must be a JSON-RPC scalar (String|Number|Null).
      // This runs before every dispatch path, so a container id can never reach the template splice
      // (where JSON.stringify would have rendered it into the 1.7MB frame) nor the SDK transport.
      // An ABSENT id is untouched here — that is a notification, handled by its own 202 branch.
      if (body !== undefined && body !== null && typeof body === 'object' && 'id' in body && !isValidJsonRpcId(body.id)) {
        return protocolErrorResponse('protocol.invalid_request.id_type', {
          id: null,
          requestId,
          headers: corsHeaders,
        });
      }

      // MCP728-T2B: reject an unsupported MODERN protocol-version assertion before dispatch,
      // so the static fast path (initialize/list) and the SDK path get identical treatment.
      const versionError = unsupportedMcpVersionResponse(request, body, corsHeaders, requestId);
      if (versionError) return versionError;

      // Era selection (MCP728-CONFORM-FIX-2). Runs AFTER the version gate so an unsupported
      // assertion is still -32022, and BEFORE every modern-era rule below.
      const modernEra = isModernEra(request, body);

      // SEP-2243 header validation runs BEFORE dispatch, so a mismatched header on a
      // call to an unknown tool returns -32020 (transport), not -32602 (application).
      // On a modern-era request the routing headers must also be PRESENT — same code.
      const headerMismatch = validateMcpHeaders(request, body, modernEra);
      if (headerMismatch) {
        return mcpHeaderMismatchResponse(headerMismatch, body, corsHeaders, requestId);
      }

      // Per-request protocol fields: required on every modern-era request, -32602 + 400 when one
      // is missing. Legacy-era requests carry no _meta by definition and are exempt.
      if (modernEra) {
        const missingMeta = missingRequiredMeta(body);
        if (missingMeta.length > 0) {
          return protocolErrorResponse('protocol.invalid_params.protocol_fields', {
            id: body?.id,
            vars: { missing: missingMeta },
            requestId,
            headers: corsHeaders,
          });
        }
        // -32021: wired, but REQUIRED_CLIENT_CAPABILITIES is empty, so unreachable today.
        const lacking = missingClientCapabilities(body, REQUIRED_CLIENT_CAPABILITIES);
        if (lacking.length > 0) {
          return protocolErrorResponse('protocol.missing_client_capability', {
            id: body?.id,
            vars: { lacking },
            requestId,
            headers: corsHeaders,
          });
        }
      }

      // Extract telemetry fields from tools/call requests.
      // Never log payloads, parameters, or outputs -- only structural metadata.
      const isToolCall = body?.method === 'tools/call';
      // Alias resolution happens BEFORE toolName is read anywhere else — including the
      // known-tool set below and the SDK transport dispatch at handleRequest(req, res, body) —
      // so an old-name call and a new-name call take the identical path from here on.
      if (isToolCall && body?.params?.name && MCP_NAME_ALIASES[body.params.name]) {
        body.params.name = MCP_NAME_ALIASES[body.params.name];
      }
      // `let`, not `const`: the MCP-REACH-DISPATCH-1 D1 unwrap below rewrites params.name to the
      // DISPATCH TARGET and re-derives this, so every downstream reader (known-set, onlyTool,
      // Analytics) sees the tool that actually ran — never the proxy.
      let toolName   = isToolCall ? (body?.params?.name ?? 'unknown') : null;
      let chainDepth = isToolCall ? (body?.params?.arguments?.chain_depth ?? 0) : null;
      // MCP-REACH-DISPATCH-1 D1: set to 'call_tool' once a dispatch has been unwrapped, and read
      // ONLY to stamp _meta["ainumbers/dispatched_via"] on the way out. It is deliberately outside
      // the hashed payload: execution_hash covers {policy_parameters, output_payload}, so a
      // dispatched call and a direct call hash identically, which is the row's parity gate.
      let dispatchedVia = null;

      // ── O(1) fast path: never build the ~186-tool server for discovery/notifications ──
      const method = body?.method;
      // JSON-RPC notifications (no id) — e.g. notifications/initialized — are no-ops for a
      // stateless server: HTTP 202, no body, no server build (per MCP Streamable HTTP spec).
      if (body && body.id === undefined && typeof method === 'string') {
        return new Response(null, { status: 202, headers: corsHeaders });
      }
      // server/discover (MCP728-CONFORM-FIX-2). "Servers MUST implement it." Under 2026-07-28 a
      // client learns supported versions and capabilities from HERE, not from the legacy
      // `initialize` handshake — which is why the MCP Apps (SEP-1865) extension was previously
      // unreachable for a modern client (audit R11): it was advertised only via `initialize`.
      // Served from the same build-time-captured capabilities object, so the two can never
      // disagree. Shape mirrors the anchor worker's DiscoverResult.
      if (body && body.id !== undefined && method === 'server/discover') {
        const init = await getStaticInitialize(env);
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {
            resultType: 'complete',
            supportedVersions: MCP_SUPPORTED_VERSIONS,
            capabilities: init.capabilities,
            // MCP-REACH-DISPATCH-1 D2: server/discover MIRRORS initialize.instructions — one
            // string, served from the same static capture, so a modern-era client (which learns
            // everything here and never calls initialize) and a legacy client are told the same
            // thing. ⛔ Do not re-diverge these two: the previous hand-written paragraph here was
            // longer, older, and silent about pagination and call_tool, which is exactly the
            // stranding R-P1/R-P9 measured. Task-shaped routing lives in find_chain/find_tool,
            // which the instructions point at.
            instructions: init.instructions,
            _meta: { 'io.modelcontextprotocol/serverInfo': init.serverInfo },
          } }),
          { status: 200, headers: { ...corsHeaders, ...mcpSessionEcho(request), 'Content-Type': 'application/json' } }
        );
      }

      // initialize / tools|resources|prompts list → serve build-time-captured static bytes.
      if (body && body.id !== undefined && STATIC_DISCOVERY_METHODS.has(method)) {
        try {
          if (method === 'initialize') {
            const init = await getStaticInitialize(env);
            // Version negotiation (MCP spec, Basic/Lifecycle): echo the client's protocolVersion
            // ONLY if it matches a version this worker actually implements. Otherwise respond with
            // the server's own supported version (never error — the client decides whether to
            // disconnect). init.protocolVersion is the ONLY version this stateless worker
            // implements: capabilities/serverInfo never vary by requested version, so echoing an
            // unimplemented value would claim support the worker does not have (MCPVER-ECHO-FIX-1).
            // MCP728-CONFORM-FIX-2 adds EXACTLY ONE version to what may be echoed: 2026-07-28,
            // which this worker now genuinely implements. That is what makes SEP-1865
            // (`capabilities.extensions`) negotiable through the modern revision as well as
            // through server/discover.
            // ⛔ The echo set is NOT widened to MCP_SUPPORTED_VERSIONS. MCPVER-ECHO-FIX-1 narrowed
            // it deliberately: the broad list is what we ACCEPT without erroring, not what we
            // IMPLEMENT. Echoing e.g. 2024-11-05 back would claim a wire shape this worker does
            // not actually serve — the exact defect that fix closed.
            const NEGOTIABLE_VERSIONS = [init.protocolVersion, MCP_MODERN_VERSION];
            const requestedVersion = body.params?.protocolVersion;
            const negotiatedVersion = NEGOTIABLE_VERSIONS.includes(requestedVersion) ? requestedVersion : init.protocolVersion;
            // MCP-REACH-DISPATCH-1 D2: `instructions` rides the static capture (the SDK emits it
            // from the McpServer option SERVER_INSTRUCTIONS, so precompute bakes the identical
            // bytes) — omitted, never empty-stringed, if an older static asset carries none.
            const result = { resultType: 'complete', protocolVersion: negotiatedVersion,
                             capabilities: init.capabilities, serverInfo: init.serverInfo,
                             ...(init.instructions ? { instructions: init.instructions } : {}) };
            const sse = 'event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', id: body.id, result }) + '\n\n';
            // Fire-and-forget attribution write -- clientInfo/UA/ASN only, so future queries
            // can distinguish callers (MCPUSAGE-ATTRIB-LOG-1). Never blocks the response.
            // No IP, no per-user identifier: ASN is network-level, not individual.
            if (env.ANALYTICS) {
              const clientName    = String(body.params?.clientInfo?.name ?? 'unknown').slice(0, 128);
              const clientVersion = String(body.params?.clientInfo?.version ?? 'unknown').slice(0, 32);
              const userAgent     = String(request.headers.get('User-Agent') ?? 'unknown').slice(0, 256);
              const asn           = String(request.cf?.asn ?? 'unknown');
              ctx.waitUntil(Promise.resolve().then(() => {
                try {
                  env.ANALYTICS.writeDataPoint({
                    blobs:   ['initialize', clientName, clientVersion, 'ainumbers-mcp', userAgent, asn],
                    doubles: [1],
                    indexes: [clientName],
                  });
                } catch (_) { /* telemetry is best-effort; never affect the response */ }
              }));
            }
            // MCP-STREAMABLE-HTTP-CONFORMANCE-1: issue the session id at initialize (spec
            // 2025-06-18 §Sessions: "MAY ... assign a session ID"). Stateless behind the scenes —
            // the id is an opaque echo token, accepted on later requests, never required.
            return frameResponse(sse, request, corsHeaders, { 'Mcp-Session-Id': crypto.randomUUID() });
          }
          // List responses: serve the pre-framed text and splice the id with ONE string replace —
          // no JSON.parse / no re-stringify of the (330KB) body. `?toolset=<name>` (retired,
          // TOOLSETS-RETIRE-1) is accepted-and-ignored: tools/list always serves the default template.
          // MCP-LITE-PROFILE-1: `?profile=lite` IS honored (unlike ?toolset=) — it selects the
          // generated 4-tool discovery template; anything else serves the default. The memo key
          // mirrors getStaticListTemplate's so lite/full pagination indexes never collide.
          const liteSel = url.searchParams.get('profile') === LITE_PROFILE && !!STATIC_LIST_FILE_LITE[method];
          const listMemoKey = liteSel ? method + '\u0000' + LITE_PROFILE : method;
          const tpl = await getStaticListTemplate(env, method, url.searchParams.get('profile'));
          // MCP-TOOLSLIST-PAGINATION-2 (re-applied from #294): serve ONE page when the template
          // carries a list array. A no-cursor request gets page one + nextCursor (per spec an
          // unpaginated reply IS page one); a request echoing our token gets that page; an
          // invalid token is a -32602. A template that does not match the expected generated
          // shape returns null and falls through to the untouched full-frame serve below.
          // Grammar note (MCP-SMOKE-PAGINATION-BUDGET-1): tokens issued HERE are `v1.<byte offset>`
          // (LIST_CURSOR_PREFIX) on page one and `v2.<element id>` (LIST_KEYSET_PREFIX, RUN-4-1
          // keyset hardening) on continuation pages. The SDK fallback's parseToolsCursorOffset()
          // (~line 1153) speaks a different, decimal-array-index grammar; this branch returns
          // below and never falls into it, so the two never interpret the same token. Both refuse
          // the other's with -32602. The 4th arg is the per-template memo key (same construction
          // as getStaticListTemplate).
          const page = buildListPage(tpl, LIST_ARRAY_KEY[method], body.params?.cursor, listMemoKey);
          if (page === LIST_CURSOR_INVALID) {
            return protocolErrorResponse('protocol.invalid_params.cursor', {
              id: body.id,
              requestId,
              headers: corsHeaders,
            });
          }
          const frameTpl = page === null ? tpl : page;
          // ⛔ THE REPLACEMENT MUST BE A FUNCTION (WORKER-IDREPLACE-DOS-1, 2026-08-29 — a live P0).
          // `String.prototype.replace` with a STRING second argument runs GetSubstitution over it,
          // which interprets `$'` (everything AFTER the match), `` $` `` (everything BEFORE it),
          // `$&` (the match) and `$$`. ID_PLACEHOLDER sits at byte 43 of a ~1.74MB template, so the
          // previous `tpl.replace(ID_PLACEHOLDER, JSON.stringify(body.id))` let an id of `"$'"`
          // splice the rest of the template back into itself: a ~40-byte unauthenticated request
          // bought a 2x amplified response (measured 3,480,144 bytes), and a batch of them returned
          // a live HTTP 503 / Cloudflare Error 1102, retryable:false. A single-request DoS.
          //
          // A replacer FUNCTION is exempt from that interpretation — its return value is inserted
          // verbatim — so this is the fix, not merely an escape of the known tokens. (Escaping the
          // string would be a denylist over a spec-defined grammar; the function has no grammar.)
          // `body.id` has already been type-validated above, so idJson is a JSON scalar literal.
          const idJson = JSON.stringify(body.id ?? null);
          const sse = frameTpl.replace(ID_PLACEHOLDER, () => idJson);
          assertSingleSplice(sse, frameTpl, idJson);
          return frameResponse(sse, request, corsHeaders);
        } catch (_) { /* fall through to the full buildServer path on any static-serve miss */ }
      }

      // completion/complete fast path (PROMPTS-WORKER-CONTEXT-1 P3) — same shape as the
      // describe_tool static branch: one ASSETS read of the precomputed index, isolate-cached,
      // and NO buildServer spin-up (a completion arrives on every keystroke a host offers
      // completion for, which is the last request class that should build ~186 tools). The SDK's
      // own registered completer stays live for direct-transport contexts and answers from the
      // same index; a malformed/absent index falls through to it rather than answering wrongly.
      if (body && body.id !== undefined && method === 'completion/complete') {
        try {
          const index = await getCompletionIndex(env);
          const result = { resultType: 'complete', ...completionResultFor(index, body.params) };
          const sse = 'event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', id: body.id, result }) + '\n\n';
          return frameResponse(sse, request, corsHeaders);
        } catch (_) { /* index miss → fall through to the SDK path below */ }
      }

      // resources/read fast path for a registered ui:// tool screen (MCP-SCREENS-1102-FIX-1) — the
      // same shape as the completion branch above: three small asset reads, isolate-cached, NO
      // loadData()/loadSearchIndex()/buildServer(). Only an Accept the SDK transport would also
      // accept (JSON and SSE both listed) is served here, and the answer is the one the SDK path
      // gives: the SSE frame, `{result, jsonrpc, id}` key order, the same resultType/ttlMs/
      // cacheScope stamp. An unknown or malformed URI, an odd id, or any load failure falls
      // through to the unchanged full path below, so its error answers are untouched.
      if (body && (typeof body.id === 'string' || typeof body.id === 'number') && method === 'resources/read'
          && typeof body.params?.uri === 'string') {
        const accept = (request.headers.get('accept') ?? '').toLowerCase();
        if (accept.includes('application/json') && accept.includes('text/event-stream')) {
          try {
            const result = await screenReadResult(env, body.params.uri);
            if (result) {
              const sse = 'event: message\ndata: ' + JSON.stringify({ result, jsonrpc: '2.0', id: body.id }) + '\n\n';
              return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream', ...corsHeaders, ...mcpSessionEcho(request) } });
            }
          } catch (_) { /* asset miss / parse failure → fall through to the full path */ }
        }
      }

      // Unknown METHOD short-circuit (MW2-UNKNOWN-METHOD-GUARD-1) — the method-class mirror of the
      // unknown-TOOL short-circuit below (MCP-728 T2). Any request method outside
      // KNOWN_REQUEST_METHODS is answered here, without loadData() or the full ~186-tool build
      // (onlyTool=null → every node's zod schema constructed) — the cold-isolate 1102 source for
      // probe/garbage methods on the public endpoint. The SDK's own answer to such a method is
      // "Method not found" (-32601, verified by scripts/build-mcp-parity.mjs against the real full
      // build), so this short-circuit is behaviour-faithful AND cheap. Code -32601 per the JSON-RPC
      // spec for this class, matching the SSE branch's method-class refusal above and the SDK.
      // Plain JSON (not SSE), same envelope shape as the unknown-tool response below.
      // ⛔ String methods ONLY: a body with NO/invalid method field is NOT the unknown-method
      // class — it must keep reaching the SDK's own fast 400/-32700 shape-error response
      // (scripts/test-malformed-body-fastfail.mjs control case asserts exactly that).
      if (body && body.id !== undefined && typeof method === 'string' && !isKnownMethod(method)) {
        // Fix-forward of #306 (2026-09-03): the pre-existing house convention
        // (scripts/smoke-mcp.mjs §3, enforced in post-deploy CI) maps a modern-era
        // unknown METHOD to HTTP 404 with the -32601 body, while LEGACY clients
        // keep getting 200 — never a 404 (smoke-mcp §3b's legacy-stranding
        // control). The blanket 200 here regressed the modern leg and reddened
        // the deploy's own post-deploy smoke (run 33785132605).
        // ERROR-REGISTRY-REQUEST-ID-SPEC §2.1: `protocol.method_not_found.unknown_method` — the
        // registry status (200, the legacy-era reply) is OVERRIDDEN here exactly as measured:
        // modern era → 404 (smoke-mcp §3), legacy → 200 (smoke-mcp §3b legacy-stranding control).
        return protocolErrorResponse('protocol.method_not_found.unknown_method', {
          id: body.id,
          vars: { method },
          requestId,
          headers: corsHeaders,
          status: isModernEra(request, body) ? 404 : 200,
        });
      }

      try {
        const t0 = Date.now();
        // tools/call → build a single-tool server (O(1), fits the Free CPU budget) for a KNOWN tool.
        // For an UNKNOWN tool name, fall through to the full build so the SDK emits its exact
        // "Tool not found" (-32602) result — with zero tools registered the SDK would otherwise wire
        // no tools/call handler and answer "Method not found" (-32601). Unknown-tool calls are rare
        // and already an error path; real tool calls (the 1102 source) take the O(1) path. Any method
        // other than tools/call that reaches here (rare; discovery is static above) → full build.
        const data = await loadData(env);
        let onlyTool = null;
        if (isToolCall && toolName) {
          // Known-tool set derived from data already loaded for buildServer — NO extra ASSETS
          // subrequests and NO 330KB tools-list parse (both of which, when this used
          // getStaticDiscovery, pushed a cold-isolate tools/call over the Free subrequest + CPU
          // limits → "too many subrequests" / 1102). It is exactly the set buildServer registers:
          // PILOT widget names + the 9 fixed utility tools + ChainGraph node mcp_names. Cached
          // per isolate on the data object. ART653-LIVE-SERVE-FIX-1: the node leg mirrors
          // buildServer's registration filter (serve every mcp_name except chaingraph-
          // `deprecated`) — the old `status === 'live'` leg made the dispatcher false-reject
          // registered+vendored non-live nodes like compute_pta_verifier with -32602.
          const known = (data.__toolNames ||= new Set([
            ...PILOT.map((s) => data.manifests[s]?.mcp_tool_definition?.name ?? s.replace(/-/g, '_')),
            ...UTILITY_TOOL_NAMES,   // single source of truth — see utility-tools.mjs
            ...(data.chaingraph?.nodes ?? []).filter((n) => n.mcp_name && n.status !== 'deprecated').map((n) => n.mcp_name),
          ]));
          // SPEC.md §13.11.2 response-proof carriers: the SAME node leg the known set's third
          // member and buildServer's registration filter serve — a rider only ever attaches to a
          // result OCG itself computed, never to a utility/showcase/meta answer.
          data.__nodeToolNames ||= new Set((data.chaingraph?.nodes ?? [])
            .filter((n) => n.mcp_name && n.status !== 'deprecated').map((n) => n.mcp_name));

          // ── MCP-REACH-DISPATCH-1 D1: unwrap a call_tool dispatch ──────────────────────────────
          // Placed HERE, after `known` and BEFORE every other tools/call rule, so the target takes
          // the identical remaining path a direct call takes: alias resolution already happened
          // above (and is applied to the target too), the Removed-lifecycle gate, the describe_tool
          // static branch, the single-tool build (`onlyTool`), the SDK's inputSchema validation and
          // the kernel itself all run exactly once, on the target. ⛔ Do NOT move this below the
          // isKnown/isRemoved reads — they must see the TARGET name, not 'call_tool'.
          // Refusals are TOOL RESULTS (isError:true, HTTP 200), one sentence each: a refusal is an
          // application-layer answer about the requested tool, not a transport fault, and the host
          // must be able to show the model the sentence and let it retry with a different name.
          if (toolName === CALL_TOOL_NAME) {
            const refuse = (name, vars) => {
              // Registry-built refusal (BUILD-SPEC §2 A2): the text is the errors.mjs message
              // template, byte-identical to the pre-registry prose; structuredContent is additive.
              const err = toolErrorResult(name, { requestId, ...(vars ? { vars } : {}) });
              const result = { resultType: 'complete', ...err, _meta: { 'ainumbers/dispatched_via': CALL_TOOL_NAME } };
              const sse = 'event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', id: body.id, result }) + '\n\n';
              return frameResponse(sse, request, corsHeaders);
            };
            const rawTarget = body?.params?.arguments?.name;
            if (typeof rawTarget !== 'string' || rawTarget === '') {
              return refuse('tool.invalid_args.call_tool_name');
            }
            // The target rides the SAME alias table a direct call does (MCP_NAME_ALIASES was
            // applied to params.name above), so an old name dispatches exactly as it calls.
            const target = MCP_NAME_ALIASES[rawTarget] ?? rawTarget;
            if (target === CALL_TOOL_NAME) {
              return refuse('tool.invalid_args.call_tool_self');
            }
            const allow = await getDispatchAllowlist(env);
            if (!known.has(target)) {
              return refuse('tool.unknown_name.dispatch', { name: rawTarget });
            }
            if (!allow.has(target)) {
              return refuse('tool.not_dispatchable', { name: target });
            }
            const targetArgs = body?.params?.arguments?.arguments;
            if (targetArgs !== undefined && (targetArgs === null || typeof targetArgs !== 'object' || Array.isArray(targetArgs))) {
              return refuse('tool.invalid_args.call_tool_arguments');
            }
            // The rewrite. `params` is rebuilt rather than mutated in place so any sibling member a
            // future protocol revision adds (requestState, inputResponses, _meta) still rides along.
            body.params = { ...body.params, name: target, arguments: targetArgs ?? {} };
            toolName = target;
            chainDepth = body.params.arguments?.chain_depth ?? 0;
            dispatchedVia = CALL_TOOL_NAME;
          }

          const isKnown = known.has(toolName);
          const isRemoved = isKnown && lifecycleStatusOf(data, toolName) === 'Removed';
          // MCP-TOOLSLIST-TRIM-DESCRIBE-1: describe_tool is answered HERE, before any buildServer
          // call — an O(1) static-map lookup (getDescribeTemplate) instead of even the single-tool
          // build. Two reasons it cannot ride the SDK path: (1) the row REQUIRES a JSON-RPC
          // protocol-level -32602 for an unknown name, and the SDK converts every tool-callback
          // throw into an isError tool RESULT (server/mcp.js catch block) — only this dispatch
          // layer can emit the protocol error; (2) the callback would need the describe map, which
          // lives in env.ASSETS, not in buildServer's data. The SDK-registered handler below stays
          // for direct-transport contexts (tests / stdio-style hosts) and validates output against
          // describe_tool's declared outputSchema.
          if (isKnown && !isRemoved && toolName === 'describe_tool') {
            const name = body?.params?.arguments?.name;
            if (typeof name !== 'string' || name === '') {
              return protocolErrorResponse('protocol.invalid_params.describe_tool_args', {
                id: body.id,
                requestId,
                headers: corsHeaders,
              });
            }
            let def = null;
            try { def = extractDescribeEntry(await getDescribeTemplate(env), name); } catch { /* map miss — degrade below */ }
            if (!def) {
              // Unknown name → -32602 with the nearest names from find_tool: BM25 top-5 (the same
              // scorer find_tool itself runs); when the query is too garbled to score (BM25 returns
              // 0 hits — e.g. "nope"), fall back to the 5 closest registered names by edit distance
              // so the caller always gets a next step.
              await data.loadSearchIndex?.();   // MCP-WORKER-1102-LIMITS-1: lazy; error path only
              let nearest = (data.searchIndex?.nodes
                ? bm25Search(name, data.searchIndex.nodes, { topN: 5 }).map((r) => r.mcp_name).filter(Boolean)
                : []);
              if (!nearest.length) {
                nearest = [...known].filter((n) => n !== 'describe_tool')
                  .map((n) => [n, levenshtein(name, n)])
                  .sort((a, b) => a[1] - b[1])
                  .slice(0, 5)
                  .map(([n]) => n);
              }
              return protocolErrorResponse('protocol.tool_not_found.nearest', {
                id: body.id,
                vars: {
                  name,
                  nearest,
                  hint: nearest.length ? 'Nearest registered names above; call find_tool for ranked search.' : 'Call find_tool(query) for ranked search or list_ainumbers_tools for the catalog.',
                },
                requestId,
                headers: corsHeaders,
              });
            }
            const payload = describeToolPayload(data, def);
            const result = { resultType: 'complete', content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], structuredContent: payload,
                             // MCP-REACH-DISPATCH-1 D1: describe_tool is answered on this static
                             // branch, so the dispatched_via stamp has to be applied here too — the
                             // SDK-path stamp below never sees this response.
                             ...(dispatchedVia ? { _meta: { 'ainumbers/dispatched_via': dispatchedVia } } : {}) };
            const sse = 'event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', id: body.id, result }) + '\n\n';
            return frameResponse(sse, request, corsHeaders);
          }
          if (isKnown && !isRemoved) {
            onlyTool = toolName;
          } else if (isRemoved) {
            // A Removed tool (§M2.2) is a DIFFERENT condition from a genuinely unknown name:
            // it keeps its own tool-result-shaped rejection (gate-deprecation-lifecycle.mjs
            // asserts result.isError + no thrown JSON-RPC error, HTTP 200, never a 500).
            // Registry-built since MCP-TOOL-ERROR-REGISTRY-1 (stable name tool.removed); the
            // text stays byte-identical and structuredContent is additive.
            // WEBMCP-FEEDBACK-COLLECTOR-1 R5 [BF-1]: this early return wrote NO datapoint
            // before this row — the stream was blind to it. Fire-and-forget write with the
            // SDK-path datum's exact positional layout + the R5 classification in blob 6.
            writeToolCallEarlyReturnDatum(ctx, env, {
              toolName,
              asn: String(request.cf?.asn ?? 'unknown'),
              requestId,
              latencyMs: Date.now() - t0,
              chainDepth,
              classification: 'unknown_tool',
            });
            const result = { resultType: 'complete', ...toolErrorResult('tool.removed', { requestId, vars: { toolName } }) };
            const sse = 'event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', id: body.id, result }) + '\n\n';
            return frameResponse(sse, request, corsHeaders);
          } else {
            // Genuinely unknown tool name → a JSON-RPC protocol-level error (MCP-728 T2), NOT a
            // tool result. Emitted directly WITHOUT building the full ~186-tool server. That full
            // build (onlyTool stays null → every node's zod schema constructed) is the
            // cold-isolate 1102 source for probe/garbage tools/call hitting the public endpoint.
            // The known-set is verified to cover ALL registered tools exactly
            // (scripts/build-mcp-parity.mjs: 0 false-reject), so this never rejects a valid tool.
            // Plain JSON (not SSE), matching this worker's other JSON-RPC error responses
            // (-32700 parse error, -32020 header mismatch) and the anchor worker's shape.
            // ERROR-REGISTRY-REQUEST-ID-SPEC §2.1: `protocol.tool_not_found.zero_tools` — the
            // dispatch-layer unknown-tool refusal, HTTP 200, registry status.
            // WEBMCP-FEEDBACK-COLLECTOR-1 R5 [BF-1]: datapoint added where none was written —
            // same positional layout as the SDK-path datum, classified 'unknown_tool'.
            writeToolCallEarlyReturnDatum(ctx, env, {
              toolName,
              asn: String(request.cf?.asn ?? 'unknown'),
              requestId,
              latencyMs: Date.now() - t0,
              chainDepth,
              classification: 'unknown_tool',
            });
            // WEBMCP-FEEDBACK-COLLECTOR-1 [BF-2] (ii): the unknown-tool hint pointing at the
            // collector, reusing the nearest_names hint pattern from the describe_tool refusal
            // above. Edit-distance only — this path exists to AVOID the heavy build and the
            // search-index load (the 1102 budget), so BM25 is deliberately NOT consulted here.
            const nearest = [...known].filter((n) => n !== toolName)
              .map((n) => [n, levenshtein(toolName, n)])
              .sort((a, b) => a[1] - b[1])
              .slice(0, 5)
              .map(([n]) => n);
            const hint = 'To report this missing tool, POST an enum-only report to ' + FEEDBACK_ENDPOINT +
              ' (schema: ' + FEEDBACK_SCHEMA_URL + ') — structural metadata only, never conversation content.';
            return protocolErrorResponse('protocol.tool_not_found.zero_tools', {
              id: body.id,
              vars: { toolName, nearest, hint },
              requestId,
              headers: corsHeaders,
            });
          }
        }
        // SEP-2322 MRTR context. `requestState` and `inputResponses` ride the REQUEST PARAMS, not
        // the tool arguments, so the SDK's tool callback never sees them — hand them to buildServer.
        // `args` is the arguments object AS RECEIVED: the request-binding digest is taken over it,
        // and a conformant client echoes it byte-for-byte on retry.
        // requestId threads the §3 correlation id into buildServer so the tool-layer structured
        // error (ijsonErrorResult) can carry the SAME request_id as a protocol error would.
        const mrtrCtx = isToolCall ? {
          env,
          args: body?.params?.arguments ?? {},
          requestState: typeof body?.params?.requestState === 'string' ? body.params.requestState : null,
          inputResponses: (body?.params?.inputResponses && typeof body.params.inputResponses === 'object') ? body.params.inputResponses : null,
          clientCaps: body?._meta?.['io.modelcontextprotocol/clientCapabilities']
            ?? body?.params?._meta?.['io.modelcontextprotocol/clientCapabilities'] ?? null,
          principal: await mrtrPrincipal(request),
        } : null;
        // MCP-WORKER-1102-LIMITS-1: prompts/get → prompts-only build (no tool/resource
        // registration, node loop skipped). The BM25 search index (lazy in loadData) is loaded for
        // every build that can reach one of its readers: a full build, or a single-tool build of a
        // SEARCH_INDEX_TOOLS member. A single-tool build of any other tool and the prompts-only
        // build never touch it, so a cold isolate serving them skips the ~3.6MB parse.
        const onlyPrompts = method === 'prompts/get';
        if (!onlyPrompts && (!onlyTool || SEARCH_INDEX_TOOLS.has(onlyTool))) await data.loadSearchIndex?.();
        const server = buildServer(data, { ...(onlyTool ? { onlyTool } : {}), ...(onlyPrompts ? { onlyPrompts } : {}), ...(mrtrCtx ? { mrtr: mrtrCtx } : {}), requestId });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        // ⛔ STRIP THE MODERN VERSION HEADER BEFORE THE SDK TRANSPORT (MCP728-CONFORM-FIX-2).
        // The SDK's validateProtocolVersion rejects ANY mcp-protocol-version outside its own
        // SUPPORTED_PROTOCOL_VERSIONS with 400 + -32000, and that list is frozen upstream — it
        // carries no 2026-07-28. So every modern-era request that reaches the transport (unknown
        // method, tools/call) was answered "Bad Request: Unsupported protocol version" by the SDK,
        // no matter what this worker had already decided. Caught by the post-deploy smoke on the
        // first master run, not by the offline gate, which cannot drive this path.
        // The era decision is made ABOVE and is unaffected: by the time the request reaches here
        // it has passed every modern-era rule, so the header has done its whole job. We hand the
        // transport a version it accepts and let it get on with dispatch.
        // Rebuilt bodyless on purpose — request.json() already drained the stream, and the parsed
        // body is passed to handleRequest explicitly below.
        let sdkRequest = request;
        if (request.headers.get('mcp-protocol-version') === MCP_MODERN_VERSION) {
          const h = new Headers(request.headers);
          h.set('mcp-protocol-version', MCP_SDK_FALLBACK_VERSION);
          sdkRequest = new Request(request.url, { method: request.method, headers: h });
        }
        const { req, res } = toReqRes(sdkRequest);
        res.on('close', () => { transport.close(); server.close(); });
        // Watchdog backstop: a stateless per-request handler must never hang. If the Node-shim
        // `res` is left unfinished for some message shape, the runtime kills it at ~30s with a
        // "hung" exception. Race a 25s timeout so we always return a clean response instead.
        // Only fires on a genuine hang -- normal requests resolve in <1s.
        let hangTimer;
        const HANG_GUARD_MS = 25000;
        const rawResponse = await Promise.race([
          (async () => {
            await server.connect(transport);
            await transport.handleRequest(req, res, body);
            return await toFetchResponse(res);
          })(),
          new Promise((_, reject) => { hangTimer = setTimeout(() => reject(new Error('handler-timeout')), HANG_GUARD_MS); }),
        ]);
        clearTimeout(hangTimer);
        // tools/list post-processing on the SDK fallback path (lifecycle stamp + hot-first order).
        // ⛔ NO `defaultConfig:{defer_loading:true}` INJECTION ANY MORE (MCP-REACH-DISPATCH-1 D4).
        // The removed comment claimed "Anthropic Tool Search reads defaultConfig": it does not.
        // `defer_loading` is a CLIENT-side setting in both documented implementations (Anthropic
        // `mcp_toolset.default_config`, OpenAI `defer_loading` + `tool_search`); no host has ever
        // read it off a server's tools/list entry, and measured 2026-09-24 it cost 15,620 B of every
        // full walk for nothing. The lean-core intent it encoded is now served by page ORDER (D2:
        // the 13 hot tools occupy page-1 positions 1-13) plus call_tool, which actually works.
        let response;
        if (body?.method === 'tools/list') {
          try {
            const text = await rawResponse.text();
            let jsonStr = text, prefix = '', suffix = '';
            if (text.startsWith('event:')) {
              const lines = text.split('\n');
              const di = lines.findIndex(l => l.startsWith('data: '));
              if (di >= 0) { prefix = lines.slice(0, di).join('\n') + '\ndata: '; suffix = '\n' + lines.slice(di + 1).join('\n'); jsonStr = lines[di].slice(6); }
            }
            const parsed = JSON.parse(jsonStr);
            if (Array.isArray(parsed?.result?.tools)) {
              // §M2.2: stamp lifecycle_status on every tool (Active/Deprecated/Removed); a Removed
              // tool is dropped from the advertised list entirely (it is also rejected on tools/call
              // above — this keeps tools/list and tools/call in agreement).
              parsed.result.tools = parsed.result.tools.filter((tool) => lifecycleStatusOf(data, tool.name) !== 'Removed');
              for (const tool of parsed.result.tools) {
                tool.lifecycle_status = lifecycleStatusOf(data, tool.name);
                // CGMCP-TOOLSCHEMA-400-CURE-1 — re-declare the schema dialect as draft 2020-12
                // (the SDK zod conversion stamps draft-07 and the Anthropic API hard-400s on it
                // with the full catalogue loaded). Mirrors the precompute pass in
                // scripts/precompute-discovery.mjs so a static-miss serve is the same answer.
                for (const slot of [tool.inputSchema, tool.outputSchema]) {
                  if (slot && typeof slot === 'object' && typeof slot.$schema === 'string' && slot.$schema.includes('draft-07')) {
                    slot.$schema = SCHEMA_DIALECT_2020;
                  }
                  // VENDOR-507-PIPEUNION-CURE-1 — normalize pipe-union `type` strings
                  // (`"string|number|null"` -> `["string","number","null"]`), the runtime mirror
                  // of scripts/precompute-discovery.mjs: a string `type` with `|` is invalid
                  // under the draft 2020-12 meta-schema and the Anthropic API hard-400s on it.
                  normalizePipeUnionTypes(slot);
                }
              }
              // MCP-REACH-DISPATCH-1 D2 — the SAME ordering function the precompute uses, so this
              // fallback path and the static bytes agree on page 1 (the gate checks the static
              // bytes; a divergent fallback would be an unobserved second answer).
              parsed.result.tools = orderToolsHotFirst(parsed.result.tools);
            }
            // "The result MUST include a resultType field" — stamped here on the SDK fallback
            // path; the normal tools/list served from static bytes is stamped by frame() in
            // scripts/precompute-discovery.mjs, so the two paths agree. The SEP-2549
            // `ttlMs`/`cacheScope` pair rides the same stamp, from the same table, for the same
            // reason: static bytes and SDK output must not be two different answers.
            if (parsed?.result) {
              let result = parsed.result;
              if (result.resultType === undefined) result = { resultType: 'complete', ...result };
              parsed.result = withCacheableResult('tools/list', result);
            }
            // MCP-STREAMABLE-HTTP-CONFORMANCE-1: honour params.cursor on this fallback path too,
            // so the SDK path and the static fast path paginate identically (this branch only
            // runs when the static template missed — a tools/list cursor request is rare and
            // already paid a full response parse, so the slice is free here).
            {
              const rawCursor = body?.params?.cursor;
              if (Array.isArray(parsed?.result?.tools) && rawCursor !== undefined && rawCursor !== null && rawCursor !== '') {
                const offset = parseToolsCursorOffset(rawCursor);
                if (offset === null) {
                  // ERROR-REGISTRY-REQUEST-ID-SPEC §2.1: `protocol.invalid_params.sdk_cursor` —
                  // the SDK fallback grammar's refusal (a different cursor text, same -32602).
                  response = protocolErrorResponse('protocol.invalid_params.sdk_cursor', {
                    id: body?.id,
                    requestId,
                    headers: corsHeaders,
                  });
                  for (const [k, v] of Object.entries(mcpSessionEcho(request))) response.headers.set(k, v);
                  return response;
                }
                const total = parsed.result.tools.length;
                parsed.result.tools = parsed.result.tools.slice(offset, offset + TOOLS_LIST_PAGE_SIZE);
                const next = offset + TOOLS_LIST_PAGE_SIZE;
                if (next < total) parsed.result.nextCursor = String(next);
                else delete parsed.result.nextCursor;
              }
            }
            const newText = prefix + JSON.stringify(parsed) + suffix;
            const h = {};
            for (const [k, v] of rawResponse.headers.entries()) h[k] = v;
            delete h['content-length'];
            response = new Response(newText, { status: rawResponse.status, headers: h });
          } catch (_) {
            response = rawResponse;
          }
        } else if (isToolCall) {
          // SEP-2322: a tool that needs another round trip marks its result with structuredContent._mrtr.
          // The MCP SDK's CallToolResult shape cannot express an InputRequiredResult, so — exactly as the
          // tools/list defaultConfig injection above does — swap the result at the transport edge.
          // `resultType: "input_required"` is snake_case; a camelCase value is an unrecognized resultType
          // that clients MUST treat as invalid. (The blanket resultType:"complete" stamp on every OTHER
          // result is the compute worker's own T4-equivalent step, not this one.)
          // The body is consumed exactly once here; every branch below rebuilds a Response from
          // `text`, so a parse failure can never leave an already-drained rawResponse behind.
          const text = await rawResponse.text();
          const h = {};
          for (const [k, v] of rawResponse.headers.entries()) h[k] = v;
          delete h['content-length'];
          let newText = text;
          try {
            let jsonStr = text, prefix = '', suffix = '';
            if (text.startsWith('event:')) {
              const lines = text.split('\n');
              const di = lines.findIndex(l => l.startsWith('data: '));
              if (di >= 0) { prefix = lines.slice(0, di).join('\n') + '\ndata: '; suffix = '\n' + lines.slice(di + 1).join('\n'); jsonStr = lines[di].slice(6); }
            }
            const parsed = JSON.parse(jsonStr);
            const mrtrPayload = parsed?.result?.structuredContent?._mrtr;
            let rewritten = false;
            if (mrtrPayload && (mrtrPayload.requestState || mrtrPayload.inputRequests)) {
              parsed.result = { resultType: 'input_required', ...(mrtrPayload.inputRequests ? { inputRequests: mrtrPayload.inputRequests } : {}), ...(mrtrPayload.requestState ? { requestState: mrtrPayload.requestState } : {}) };
              rewritten = true;
            } else if (parsed?.result && parsed.result.resultType === undefined) {
              parsed.result = { resultType: 'complete', ...parsed.result };
              rewritten = true;
            }
            // MCP-REACH-DISPATCH-1 D1: the ONLY difference between a dispatched result and a direct
            // one. `content`, `structuredContent`, `isError` and any existing `_meta` member (incl. a
            // future `_meta.proof` — CHECKPOINT-WORKER-1) pass through verbatim; this adds one key
            // to `_meta`, which is transport metadata and is not part of the hashed payload.
            if (dispatchedVia && parsed?.result && typeof parsed.result === 'object') {
              parsed.result._meta = { ...(parsed.result._meta ?? {}), 'ainumbers/dispatched_via': dispatchedVia };
              rewritten = true;
            }
            // ── CHECKPOINT-WORKER-1: SPEC.md §13.11.2 KYA-OS/Checkpoint response-proof rider ────
            // Default OFF, on-demand rider only: emitted at `result._meta["org.kya-os/response-proof"]`
            // ONLY when the request opted in (params._meta flag === true) AND the worker holds a
            // §16-anchored signing identity (see the helper block above). Success results of
            // ChainGraph node tools only — the "OCG-computed result" carriers; error and
            // input_required results never carry a proof. Additive: the merge below keeps any
            // pre-existing `_meta` member (incl. the dispatched_via stamp) verbatim, and the
            // rider is hash-excluded upstream (their §7.6), so it mints no new hash and replaces
            // nothing. A rider failure NEVER breaks the response — log and ship unproven.
            if (parsed?.result && typeof parsed.result === 'object'
                && parsed.result.resultType !== 'input_required'
                && parsed.result.isError !== true
                && requestMeta(body)?.[KYA_RESPONSE_PROOF_KEY] === true
                && data.__nodeToolNames?.has(toolName)) {
              try {
                const built = await buildResponseProof({ method: 'tools/call', params: body?.params, result: parsed.result, env });
                if (built) {
                  parsed.result._meta = { ...(parsed.result._meta ?? {}),
                    [KYA_RESPONSE_PROOF_KEY]: built.proof,
                    [KYA_RESPONSE_PROOF_STATUS_KEY]: KYA_PROOF_LIMITATION };
                  rewritten = true;
                }
              } catch (e) {
                console.error('[ainumbers-mcp] response-proof rider skipped:', String(e));
              }
            }
            if (rewritten) newText = prefix + JSON.stringify(parsed) + suffix;
          } catch (_) { /* not JSON we recognise — pass the original bytes through untouched */ }
          response = new Response(newText, { status: rawResponse.status, headers: h });
        } else {
          // Everything else off the SDK path — including an UNKNOWN METHOD, which only ever
          // arrives here. Stamps resultType and applies the modern-era 404. tools/list and
          // tools/call are handled by the branches above and never reach this (so the 330KB
          // tools/list body is not re-parsed).
          response = await stampSdkResult(rawResponse, modernEra, body?.method);
        }
        for (const [k, v] of Object.entries(corsHeaders)) response.headers.set(k, v);
        // MCP-STREAMABLE-HTTP-CONFORMANCE-1: echo the session id presented on the request
        // (SDK-transport path — the static fast paths echo inside frameResponse).
        for (const [k, v] of Object.entries(mcpSessionEcho(request))) response.headers.set(k, v);

        // Fire-and-forget telemetry write -- never blocks the response.
        // Logs structural metadata only; no payloads, parameters, or outputs.
        // No IP, no per-user identifier: ASN is network-level, not individual
        // (matches the initialize handler above -- WORKER-ANALYTICS-CLAIM-1 dropped
        // the truncated-IP-hash field so the "zero PII" claim is byte-true).
        if (isToolCall && env.ANALYTICS) {
          const latencyMs = Date.now() - t0;
          const success   = response.status < 500;
          const asn       = String(request.cf?.asn ?? 'unknown');

          // WEBMCP-FEEDBACK-COLLECTOR-1 R5 [BF-1]: MCP-level outcome classification, APPENDED as
          // blob 6. Position 6 is new; blobs 1-5 keep their exact positions and meanings, so
          // every positional reader (the external archiver, prior digests,
          // ae-baseline-measure.yml) parses unchanged; the Engine allows 20 blobs. The
          // ok/tool_error split needs the result envelope: clone (never touching the served
          // body) and classify INSIDE waitUntil via classifyToolCallEnvelope (above). A failed
          // clone/read OMITS blob 6 (a 5-blob datum, positions intact) — an honest unknown,
          // never a guessed class. status >= 500 needs no scan: infrastructure_error directly.
          const classify = response.clone().text()
            .then((t) => classifyToolCallEnvelope(response.status, t))
            .catch(() => null);

          ctx.waitUntil(Promise.resolve().then(() => classify).then((classification) => {
            try {
              env.ANALYTICS.writeDataPoint({
                // 4th blob = worker identity, matching apexlogics-mcp/ocs-mcp's
                // existing self-tag shape (MCPATTRIB-1) -- lets the shared
                // Analytics Engine dataset be split back out per worker.
                // 5th blob = the per-request correlation id (ERROR-REGISTRY-REQUEST-ID-SPEC §3:
                // 4 blobs → 5; the Engine allows 20; doubles/indexes unchanged). The initialize
                // datum is deliberately NOT extended (spec §3: initialize datum unchanged).
                // 6th blob = the R5 MCP-level class: ok / tool_error (HTTP 200 isError) /
                // infrastructure_error (5xx). The unknown-tool and removed-tool early returns
                // above write their own datums classified 'unknown_tool'. Omitted when the
                // envelope scan fails (honest unknown, never a guessed class).
                blobs:   [toolName, asn, success ? 'ok' : 'error', 'ainumbers-mcp', requestId,
                          ...(classification ? [classification] : [])],
                doubles: [latencyMs, chainDepth ?? 0],
                indexes: [toolName],
              });
            } catch (_) { /* telemetry is best-effort; never affect the response */ }
          }));
        }

        return response;
      } catch (e) {
        const timedOut = String(e?.message ?? e) === 'handler-timeout';
        console.error('[ainumbers-mcp] handler error:', String(e), e?.stack ?? '');
        // C2 (WORKER-HARDENING-GENERATOR-1, 2026-08-22): the caller-visible message used to be
        // String(e) -- any SDK/zod/kernel exception text, which can embed internals. Full detail
        // (String(e) + stack) still goes to console.error above for diagnosis; the response body
        // is now a constant. 'Server timeout' is not a leak (the watchdog's own known message)
        // and stays as-is. ERROR-REGISTRY-REQUEST-ID-SPEC §2.1: the registry owns both branches —
        // `protocol.server_timeout` (-32001, 504; the ONLY thing -32001 means today) and
        // `protocol.internal_error` (-32603, 500).
        return protocolErrorResponse(timedOut ? 'protocol.server_timeout' : 'protocol.internal_error', {
          id: body?.id ?? null,
          requestId,
          headers: corsHeaders,
        });
      }
    }

    // MCP-STREAMABLE-HTTP-CONFORMANCE-1: the legacy transport paths a directory checker probes
    // (the 2026-09-11 live probe measured GET /sse → 404) must see a spec-clean transport answer,
    // not a naked 404: Streamable HTTP has exactly ONE endpoint, so a GET on the legacy SSE path
    // is a wrong verb on a known server → 405 + Allow: POST, pointing at the real door. POST on
    // these paths is deliberately NOT aliased — silently serving the legacy shape would mask a
    // client misconfiguration instead of correcting it.
    if (request.method === 'GET' && (url.pathname === '/sse' || url.pathname === '/sse/' || url.pathname === '/messages' || url.pathname === '/messages/')) {
      // ERROR-REGISTRY-REQUEST-ID-SPEC §2.1: `protocol.method_not_allowed.no_sse_path` — the
      // single-endpoint rule's spec-clean 405 + Allow: POST.
      return protocolErrorResponse('protocol.method_not_allowed.no_sse_path', {
        id: null,
        requestId,
        headers: { ...corsHeaders, 'Allow': 'POST' },
      });
    }
    return new Response('Not found', { status: 404, headers: corsHeaders });
  },

  // GAP-d event substrate (2026-07-10): CF Cron feeds the event queue; the queue consumer
  // drains CloudEvents-shaped envelopes. v1 is a structural no-op — it only logs the
  // envelope — so GAP-a/EXPORT-1/suggestion-digest can bind to this transport later without
  // this WU touching /mcp behavior or the tool registries.
  async scheduled(controller, env, ctx) {
    const envelope = {
      specversion: '1.0',
      type: 'co.ainumbers.substrate.tick',
      source: 'ainumbers-mcp-apps/scheduled',
      id: crypto.randomUUID(),
      time: new Date(controller.scheduledTime).toISOString(),
      data: { cron: controller.cron },
    };
    console.log('[gap-d] scheduled tick:', JSON.stringify(envelope));
    if (env.EVENTS_QUEUE) {
      ctx.waitUntil(env.EVENTS_QUEUE.send(envelope));
    }

    // §RW (2026-07-10): Continuous Reserve Watch — a DISTINCT sub-handler on this SAME weekly
    // tick (Mon 06:00 UTC = the GENIUS-deadline demo hook; do not change the cron expression).
    // Runs the live art-275 checker over a demo-fixture reserve report, signs a receipt
    // referencing the artifact's execution_hash (§20 anchor-lineage path, see _reserve_watch.mjs
    // header for why this is not a fresh TSA timestamp), and emits its own CloudEvents envelope.
    // Never touches /mcp behavior or a tool registry.
    ctx.waitUntil((async () => {
      try {
        const rw = await runReserveWatchCheck(SAMPLE_RESERVE_REPORT, controller.scheduledTime);
        const rwEnvelope = {
          specversion: '1.0',
          type: 'co.ainumbers.reserve_watch.checked',
          source: 'ainumbers-mcp-apps/scheduled/reserve-watch',
          id: crypto.randomUUID(),
          time: new Date(controller.scheduledTime).toISOString(),
          data: {
            report_month: SAMPLE_RESERVE_REPORT.report_month,
            determination: rw.artifact.output_payload.monthly_disclosure_determination,
            execution_hash: rw.artifact.execution_hash,
            receipt: rw.receipt,
          },
        };
        console.log('[reserve-watch] scheduled check:', JSON.stringify(rwEnvelope));
        if (env.EVENTS_QUEUE) {
          await env.EVENTS_QUEUE.send(rwEnvelope);
        }
      } catch (e) {
        console.error('[reserve-watch] scheduled check error:', String(e?.message ?? e));
      }
    })());

    // §AC (2026-07-10): AI-Act Art-12 evidence cron — a DISTINCT sub-handler on this SAME
    // weekly tick. Builds a demo-fixture art-236 decision-log record, maps it through the LIVE
    // EXPORT-1 exports (OSCAL assessment-results + ISO/IEC 24970 draft-pinned log record), signs
    // an anchor-lineage receipt referencing the artifact's execution_hash (see _aiact_cron.mjs
    // header for why this is not a fresh TSA timestamp), and emits its own CloudEvents envelope.
    // Never touches /mcp behavior or a tool registry.
    ctx.waitUntil((async () => {
      try {
        const ac = await runAiActEvidenceExport(SAMPLE_DECISION, controller.scheduledTime);
        const acEnvelope = {
          specversion: '1.0',
          type: 'co.ainumbers.aiact_evidence.exported',
          source: 'ainumbers-mcp-apps/scheduled/aiact-cron',
          id: crypto.randomUUID(),
          time: new Date(controller.scheduledTime).toISOString(),
          data: {
            decision_label: SAMPLE_DECISION.decision_label,
            record_status: ac.artifact.output_payload.record_status,
            execution_hash: ac.artifact.execution_hash,
            oscal_assessment_results_uuid: ac.oscal['assessment-results'].uuid,
            iso24970_log_record_version: ac.iso24970.log_record_version,
            receipt: ac.receipt,
          },
        };
        console.log('[aiact-cron] scheduled export:', JSON.stringify(acEnvelope));
        if (env.EVENTS_QUEUE) {
          await env.EVENTS_QUEUE.send(acEnvelope);
        }
      } catch (e) {
        console.error('[aiact-cron] scheduled export error:', String(e?.message ?? e));
      }
    })());

    // §ETH (2026-07-10): eth_getProof custody snapshot cron — a DISTINCT sub-handler on this
    // SAME weekly tick. Runs the live art-279 EIP-1186 state-proof verifier over a demo-fixture
    // proof (zero-egress: the kernel never calls an RPC endpoint, see its header + _ethproof_
    // cron.mjs's §ETH.0 scope note), signs an anchor-lineage receipt referencing the artifact's
    // execution_hash (see _ethproof_cron.mjs header for why this is not a fresh TSA timestamp),
    // and emits its own CloudEvents envelope. Never touches /mcp behavior or a tool registry.
    ctx.waitUntil((async () => {
      try {
        const ep = await runEthProofSnapshotCheck(SAMPLE_ETH_PROOF, controller.scheduledTime);
        const epEnvelope = {
          specversion: '1.0',
          type: 'co.ainumbers.ethproof_snapshot.checked',
          source: 'ainumbers-mcp-apps/scheduled/ethproof-cron',
          id: crypto.randomUUID(),
          time: new Date(controller.scheduledTime).toISOString(),
          data: {
            address: SAMPLE_ETH_PROOF.address,
            verdict: ep.artifact.output_payload.verdict,
            execution_hash: ep.artifact.execution_hash,
            receipt: ep.receipt,
          },
        };
        console.log('[ethproof-cron] scheduled check:', JSON.stringify(epEnvelope));
        if (env.EVENTS_QUEUE) {
          await env.EVENTS_QUEUE.send(epEnvelope);
        }
      } catch (e) {
        console.error('[ethproof-cron] scheduled check error:', String(e?.message ?? e));
      }
    })());
  },

  // EXPORT-1 §E1.c binds here: a `co.ainumbers.anchor.renewal_check` envelope carries one OCG
  // artifact in `data.artifact`; this worker has no persistent artifact registry (no KV/D1/R2
  // binding — only EVENTS_QUEUE), so the renewal check is REACTIVE, not a scheduled() scan.
  // GAP-a (2026-07-10): when the `workflows` binding is present, hand the check to the durable
  // RenewalWatchWorkflow instead of running it inline — that Workflow does the SAME
  // verifyAllBindings/dueForRenewal check as one receipted `step.do`, then checkpoints a signed
  // resumption artifact before its multi-week `step.sleep` (§A.3). If the account ever rejects the
  // `workflows` binding, this falls straight back to the original inline one-shot check — same
  // zero-paid-plan, no-upgrade guarantee as GAP-d's own DO-alarm fallback. Obtaining a FRESH
  // timestamp on a due binding stays FLAGGED either way (see _blta.mjs header) — detect + report only.
  async queue(batch, env, ctx) {
    for (const message of batch.messages) {
      const body = message.body;
      if (body?.type === 'co.ainumbers.anchor.renewal_check' && body?.data?.artifact) {
        try {
          const artifact = body.data.artifact;
          if (env.RENEWAL_WATCH_WORKFLOW) {
            const instance = await env.RENEWAL_WATCH_WORKFLOW.create({ id: body.id, params: { artifact } });
            console.log('[gap-a] renewal_check handed to RenewalWatchWorkflow:', JSON.stringify({ id: body.id, instanceId: instance.id }));
          } else {
            const verified = verifyAllBindings(artifact);
            const due = (artifact.anchor_bindings || [])
              .filter((b) => b?.type === 'rfc3161-tst')
              .map((b) => ({ gen_time: b.gen_time, due: dueForRenewal(b, { nowMs: Date.now() }) }));
            console.log('[gap-d] renewal_check (no workflows binding, inline fallback):', JSON.stringify({ id: body.id, verified, due }));
          }
        } catch (e) {
          console.error('[gap-d] renewal_check error:', String(e?.message ?? e));
        }
      } else {
        console.log('[gap-d] queue drain:', JSON.stringify(body));
      }
      message.ack();
    }
  },
};

// ── WORKER-PRIVATE-PROFILE-EXCLUSION-1 (H1) ──────────────────────────────────────────────────────
// A manifest input property marked `"x-private": true` or `"writeOnly": true` is a WITNESS field:
// a private input the browser keeps. generate.mjs buildInputSchemas() leaves such keys out of the
// tool's published `p`/`r` and lists them under `x`. The worker never accepts them: a call whose
// policy_parameters carries any `x` key is refused BEFORE any kernel runs, with ONE structured
// error naming the private-input profile and the refused KEY NAMES only. The refused values are
// never logged, echoed, hashed or forwarded. A tool with no `x` (every tool today) is untouched.
// Returns the refused key names in `x` order (empty when the spec has no `x` or nothing matches).
export function privateInputKeys(spec, pp) {
  if (!Array.isArray(spec?.x) || !spec.x.length || !pp || typeof pp !== 'object' || Array.isArray(pp)) return [];
  return spec.x.filter((k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(pp, k));
}
// The one refusal result. Built on the registered errors.mjs `tool.input_refused` entry (single
// construction site, -32602, retryable:false). Only key names enter it.
export function privateInputRefusalResult(tool_id, keys, requestId = null) {
  const r = toolErrorResult('tool.input_refused', {
    requestId,
    vars: {
      reason: 'private_input_profile',
      detail: 'witness field(s) ' + keys.join(', ') + ' are private inputs for this tool; the server never accepts them, compute in the browser instead',
    },
    data: { tool_id, profile: 'private-input', refused_keys: [...keys] },
  });
  const sc = r.structuredContent;
  sc.error.name = 'tool.input_refused';
  sc.tool_id = tool_id;
  sc.execution_hash = null;
  sc.refused_keys = [...keys];
  return r;
}
