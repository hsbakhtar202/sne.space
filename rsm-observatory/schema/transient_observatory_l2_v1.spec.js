import { createRequire } from 'node:module';
import {
  ensureCschemaKernelIntegrity,
  validateCschemaKernelIntegrity,
} from '../vendor/rsm/core/utils/cschemaKernel.js';

const require = createRequire(import.meta.url);
const CschemaVerticalExtensionPromptBuilder = require('../vendor/rsm/all-in-one-dev/multi/new-functionality/cschema-vertical-extension-prompt-builder.js');

/**
 * Minimal canonical L1 Base CSchema (Entity I;, Person J;) on top of which
 * ensureCschemaKernelIntegrity() injects the frozen L0 Kernel (W;, U;, b/, X;, a/, Z/, f/, g/, S1).
 */
export const L1_BASE_CSCHEMA = `# Elementum Dictionary
# I - Entity
# J - Person

# Property Dictionary
# n1(s)! - name
# n2(s) - entity_type
# n3(s) - email
# n4(s) - status

# Source Dictionary
# S2 - ObservatorySpec
# S3 - TransientRuntime

# Role Dictionary
# 1 - ObservatoryOperator

# Elementums
I;,S2
{J;;}{r}
n1(s)! n2(s) n4(s)
,

J;,S2
{;I;}{r}
n1(s)! n3(s)
,

# Property Mappings

# Predicates and Validations

# Access Grants
1:I,R,W
1:J,R,W

# Webhooks

# Cyclo Workflows
`;

/**
 * Versioned L2 Transient Observatory Ontology Specification (v1).
 * Pure measured data capture: stores every raw timestamped reading, untouched
 * broker payload, point-in-time factual state capture, and real reported
 * spectroscopic classification with zero fabricated models or heuristic weights.
 */
export const OBSERVATORY_L2_SPEC_V1 = {
  version: 'transient_observatory_l2_v1',
  elementums: [
    // S2 = ObservatorySpec (Versioned Declarative Survey Source Definitions)
    {
      name: 'SurveySource',
      code: 'V',
      type: 'STRUCTURAL',
      source: 'S2',
      dependencies: [{ target: 'Entity', propagation: 'r' }],
      properties: [
        { name: 'source_code', type: 's', required: true },
        { name: 'config_version', type: 'i', required: true },
        { name: 'display_name', type: 's', required: true },
        { name: 'survey_class', type: 's', required: true, enumValues: ['CATALOG_API', 'ZTF_BROKER', 'LSST_BROKER', 'FORCED_PHOT', 'SPECTROSCOPY'] },
        { name: 'base_url', type: 's', required: true },
        { name: 'rate_limit_requests', type: 'i', required: true },
        { name: 'rate_limit_window_sec', type: 'i', required: true },
        { name: 'data_ttl_sec', type: 'i', required: true },
        { name: 'status', type: 's', required: true, enumValues: ['DRAFT', 'ACTIVE', 'DEPRECATED', 'DISABLED', 'FINALIZED'] },
      ],
    },

    // S3 = TransientRuntime (Targets, Ingest Attempts & Strictly FINALIZED Observed Data)
    {
      name: 'TransientTarget',
      code: 'T',
      type: 'COMPOSITE',
      source: 'S3',
      dependencies: [{ target: 'Entity', propagation: 'r' }],
      properties: [
        { name: 'target_key', type: 's', required: true },
        { name: 'aliases_json', type: 's', required: false },
        { name: 'ra_deg', type: 'f', required: true },
        { name: 'dec_deg', type: 'f', required: true },
        { name: 'discovery_mjd', type: 'f', required: false },
        { name: 'host_name', type: 's', required: false },
        { name: 'host_z', type: 'f', required: false },
        { name: 'host_direct_dist_mpc', type: 'f', required: false },
        { name: 'sherlock_class', type: 's', required: false },
        { name: 'sherlock_sep_kpc', type: 'f', required: false },
        { name: 'claimed_type', type: 's', required: false },
        { name: 'lifecycle_status', type: 's', required: true, enumValues: ['UNCLASSIFIED', 'CLASSIFIED', 'ARCHIVED'] },
        { name: 'step_marker', type: 's', required: false },
      ],
    },
    {
      name: 'SurveyIngestAttempt',
      code: 'Q',
      type: 'COMPOSITE',
      source: 'S3',
      dependencies: [
        { target: 'Entity', propagation: 'r' },
        { target: 'TransientTarget', propagation: 'r' },
        { target: 'SurveySource', propagation: 'r' },
      ],
      properties: [
        { name: 'attempt_key', type: 's', required: true },
        { name: 'idempotency_key', type: 's', required: true },
        { name: 'source_code', type: 's', required: true },
        { name: 'target_key', type: 's', required: true },
        { name: 'status', type: 's', required: true, enumValues: ['AUTHORIZED', 'IN_PROGRESS', 'INGESTED', 'RECOVERY_REQUIRED', 'FAILED'] },
        { name: 'epochs_added', type: 'i', required: false },
        { name: 'payload_sha256', type: 's', required: false },
        { name: 'error_detail', type: 's', required: false },
        { name: 'step_marker', type: 's', required: false },
      ],
    },
    {
      name: 'EpochObservation',
      code: 'E',
      type: 'COMPOSITE',
      source: 'S3',
      dependencies: [
        { target: 'Entity', propagation: 'r' },
        { target: 'TransientTarget', propagation: 'r' },
        { target: 'SurveySource', propagation: 'r' },
        { target: 'SurveyIngestAttempt', propagation: 'r' },
        { target: 'CaptureRecord', propagation: 'r' },
      ],
      properties: [
        { name: 'obs_key', type: 's', required: true },
        { name: 'observed_mjd', type: 'f', required: true },
        { name: 'ingested_at_iso', type: 's', required: true },
        { name: 'survey', type: 's', required: true },
        { name: 'band', type: 's', required: true },
        { name: 'mag', type: 'f', required: false },
        { name: 'mag_err', type: 'f', required: false },
        { name: 'upper_limit_mag', type: 'f', required: false },
        { name: 'flux_ujy', type: 'f', required: false },
        { name: 'flux_err_ujy', type: 'f', required: false },
        { name: 'is_forced_phot', type: 'b', required: true },
        { name: 'sgscore1', type: 'f', required: false },
        { name: 'broker_p_sn', type: 'f', required: false },
        { name: 'broker_p_ia', type: 'f', required: false },
        { name: 'raw_json', type: 's', required: true },
        { name: 'payload_sha256', type: 's', required: true },
        // Amendment F: 6-field provenance pinning
        { name: 'source_config_version', type: 'i', required: true },
        { name: 'form_template_version', type: 's', required: true },
        { name: 'line_codes_digest', type: 's', required: true },
        { name: 'mapping_version', type: 's', required: true },
        { name: 'transform_logic_version', type: 's', required: true },
        { name: 'expires_at', type: 's', required: true },
        { name: 'status', type: 's', required: true, enumValues: ['DRAFT', 'FINALIZED'] },
      ],
    },
    {
      name: 'TargetStateCapture',
      code: 'S',
      type: 'COMPOSITE',
      source: 'S3',
      dependencies: [
        { target: 'Entity', propagation: 'r' },
        { target: 'TransientTarget', propagation: 'r' },
        { target: 'CaptureRecord', propagation: 'r' },
      ],
      properties: [
        { name: 'capture_key', type: 's', required: true },
        { name: 'captured_at_iso', type: 's', required: true },
        { name: 'latest_mjd', type: 'f', required: false },
        { name: 'first_mjd', type: 'f', required: false },
        { name: 'n_detections', type: 'i', required: true },
        { name: 'n_limits', type: 'i', required: true },
        { name: 'n_bands', type: 'i', required: true },
        { name: 'n_surveys', type: 'i', required: true },
        { name: 'latest_mag', type: 'f', required: false },
        { name: 'latest_band', type: 's', required: false },
        { name: 'brightest_mag', type: 'f', required: false },
        { name: 'claimed_type', type: 's', required: false },
        { name: 'sherlock_class', type: 's', required: false },
        { name: 'host_name', type: 's', required: false },
        { name: 'host_direct_dist_mpc', type: 'f', required: false },
        { name: 'raw_summary_json', type: 's', required: true },
        { name: 'summary_sha256', type: 's', required: true },
        { name: 'status', type: 's', required: true, enumValues: ['DRAFT', 'FINALIZED'] },
      ],
    },
    {
      name: 'ClassificationRecord',
      code: 'C',
      type: 'COMPOSITE',
      source: 'S3',
      dependencies: [
        { target: 'Entity', propagation: 'r' },
        { target: 'TransientTarget', propagation: 'r' },
      ],
      properties: [
        { name: 'classification_key', type: 's', required: true },
        { name: 'classified_at_iso', type: 's', required: true },
        { name: 'canonical_class', type: 's', required: true },
        { name: 'source_name', type: 's', required: true },
        { name: 'redshift', type: 'f', required: false },
        { name: 'raw_json', type: 's', required: true },
        { name: 'status', type: 's', required: true, enumValues: ['DRAFT', 'FINALIZED'] },
      ],
    },
  ],

  praxisMappings: [
    {
      source: 'EpochObservation.status',
      target: 'EpochObservation.status',
      op: 'v',
      logic: { type: 'VALIDATE_TRANSITION', transitions: { FINALIZED: [] }, immutable_when: { status: 'FINALIZED' } },
    },
    {
      source: 'TargetStateCapture.status',
      target: 'TargetStateCapture.status',
      op: 'v',
      logic: { type: 'VALIDATE_TRANSITION', transitions: { FINALIZED: [] }, immutable_when: { status: 'FINALIZED' } },
    },
    {
      source: 'ClassificationRecord.status',
      target: 'ClassificationRecord.status',
      op: 'v',
      logic: { type: 'VALIDATE_TRANSITION', transitions: { FINALIZED: [] }, immutable_when: { status: 'FINALIZED' } },
    },

    // --- CYCLO_TARGET_REGISTRATION (3 steps) ---
    { source: 'Entity.name', target: 'TransientTarget.step_marker', op: 'v', logic: { step: 'AuthorizeTargetRegistration' } },
    { source: 'TransientTarget.target_key', target: 'TransientTarget.step_marker', op: 'i', logic: { step: 'AttachTargetMetadata' } },
    { source: 'TransientTarget.lifecycle_status', target: 'TransientTarget.step_marker', op: 'n', logic: { step: 'ActivateTransientTarget' } },

    // --- CYCLO_SURVEY_EPOCH_INGEST (4 steps) ---
    { source: 'SurveySource.source_code', target: 'SurveyIngestAttempt.step_marker', op: 'v', logic: { step: 'AuthorizeSurveyIngest' } },
    { source: 'SurveyIngestAttempt.idempotency_key', target: 'SurveyIngestAttempt.step_marker', op: 'i', logic: { step: 'FetchAndNormalizeRawEpochs' } },
    { source: 'SurveyIngestAttempt.payload_sha256', target: 'CaptureRecord.status', op: 't', logic: { type: 'SET', value: 'CAPTURED' } },
    { source: 'CaptureRecord.status', target: 'EpochObservation.payload_sha256', op: 'v', logic: { step: 'FinalizeImmutableEpochObservations' } },

    // --- CYCLO_STATE_CAPTURE (3 steps) ---
    { source: 'TransientTarget.target_key', target: 'CaptureRecord.status', op: 't', logic: { type: 'SET', value: 'CAPTURED' } },
    { source: 'CaptureRecord.status', target: 'TargetStateCapture.summary_sha256', op: 'v', logic: { step: 'CommitPointInTimeStateCapture' } },
    { source: 'TargetStateCapture.summary_sha256', target: 'TransientTarget.step_marker', op: 'n', logic: { step: 'AcknowledgeStateCapture' } },

    // --- CYCLO_CLASSIFICATION_RECORDING (3 steps) ---
    { source: 'TransientTarget.target_key', target: 'ClassificationRecord.classification_key', op: 'v', logic: { step: 'RecordReportedClassification' } },
    { source: 'ClassificationRecord.canonical_class', target: 'TransientTarget.step_marker', op: 't', logic: { step: 'UpdateTargetClaimedType' } },
    { source: 'ClassificationRecord.classification_key', target: 'TransientTarget.step_marker', op: 'n', logic: { step: 'FinalizeClassificationRecord' } },

    // --- CYCLO_INGEST_RECOVERY (3 steps) ---
    { source: 'SurveyIngestAttempt.idempotency_key', target: 'SurveyIngestAttempt.step_marker', op: 'v', logic: { step: 'DetectFailedOrPendingIngest' } },
    { source: 'SurveyIngestAttempt.error_detail', target: 'SurveyIngestAttempt.step_marker', op: 'i', logic: { step: 'ReconcileUpstreamBrokerState' } },
    { source: 'SurveyIngestAttempt.attempt_key', target: 'SurveyIngestAttempt.step_marker', op: 't', logic: { type: 'SET', value: 'RECOVERED' } },
  ],

  cyclos: [
    {
      name: 'CYCLO_TARGET_REGISTRATION',
      steps: [
        '<Entity.name>(v:{"step":"AuthorizeTargetRegistration"})<TransientTarget.step_marker>',
        '<TransientTarget.target_key>(i:{"step":"AttachTargetMetadata"})<TransientTarget.step_marker>',
        '<TransientTarget.lifecycle_status>(n:{"step":"ActivateTransientTarget"})<TransientTarget.step_marker>',
      ],
    },
    {
      name: 'CYCLO_SURVEY_EPOCH_INGEST',
      steps: [
        '<SurveySource.source_code>(v:{"step":"AuthorizeSurveyIngest"})<SurveyIngestAttempt.step_marker>',
        '<SurveyIngestAttempt.idempotency_key>(i:{"step":"FetchAndNormalizeRawEpochs"})<SurveyIngestAttempt.step_marker>',
        '<SurveyIngestAttempt.payload_sha256>(t:{"type":"SET","value":"CAPTURED"})<CaptureRecord.status>',
        '<CaptureRecord.status>(v:{"step":"FinalizeImmutableEpochObservations"})<EpochObservation.payload_sha256>',
      ],
    },
    {
      name: 'CYCLO_STATE_CAPTURE',
      steps: [
        '<TransientTarget.target_key>(t:{"type":"SET","value":"CAPTURED"})<CaptureRecord.status>',
        '<CaptureRecord.status>(v:{"step":"CommitPointInTimeStateCapture"})<TargetStateCapture.summary_sha256>',
        '<TargetStateCapture.summary_sha256>(n:{"step":"AcknowledgeStateCapture"})<TransientTarget.step_marker>',
      ],
    },
    {
      name: 'CYCLO_CLASSIFICATION_RECORDING',
      steps: [
        '<TransientTarget.target_key>(v:{"step":"RecordReportedClassification"})<ClassificationRecord.classification_key>',
        '<ClassificationRecord.canonical_class>(t:{"step":"UpdateTargetClaimedType"})<TransientTarget.step_marker>',
        '<ClassificationRecord.classification_key>(n:{"step":"FinalizeClassificationRecord"})<TransientTarget.step_marker>',
      ],
    },
    {
      name: 'CYCLO_INGEST_RECOVERY',
      steps: [
        '<SurveyIngestAttempt.idempotency_key>(v:{"step":"DetectFailedOrPendingIngest"})<SurveyIngestAttempt.step_marker>',
        '<SurveyIngestAttempt.error_detail>(i:{"step":"ReconcileUpstreamBrokerState"})<SurveyIngestAttempt.step_marker>',
        '<SurveyIngestAttempt.attempt_key>(t:{"type":"SET","value":"RECOVERED"})<SurveyIngestAttempt.step_marker>',
      ],
    },
  ],

  accessGrants: [
    '1:SurveySource,R,W',
    '1:TransientTarget,R,W',
    '1:SurveyIngestAttempt,R,W',
    '1:EpochObservation,R',
    '1:TargetStateCapture,R',
    '1:ClassificationRecord,R',
  ],
};

export function composeObservatoryCschema() {
  const baseWithKernel = ensureCschemaKernelIntegrity(L1_BASE_CSCHEMA);
  const builder = new CschemaVerticalExtensionPromptBuilder();
  const composed = builder.composeExtendedCschema(baseWithKernel, OBSERVATORY_L2_SPEC_V1);
  const integrity = validateCschemaKernelIntegrity(composed);
  const errors = Array.isArray(integrity) ? integrity : (integrity?.valid ? [] : (integrity?.errors || []));
  if (errors.length > 0) {
    const err = new Error(`L2 Observatory CSchema violated canonical kernel integrity: ${JSON.stringify(errors)}`);
    err.integrity = errors;
    throw err;
  }
  return composed;
}
