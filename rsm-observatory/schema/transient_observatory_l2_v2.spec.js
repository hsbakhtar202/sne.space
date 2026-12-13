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
# S3 - ObservatoryRuntime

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
 * Complete L2 Transient Observatory Ontology Specification (v2).
 *
 * Implements all 9 domain Elementums:
 *   1. ObservationSource        (V) - Survey, instrument and provenance
 *   2. TransientTarget          (T) - Astronomical object with persistent internal object_id
 *   3. TargetAlias              (A) - External catalog identifiers with provenance
 *   4. PhotometricObservation   (P) - Brightness measurements (tri-temporal, FINALIZED)
 *   5. SpectroscopicObservation (O) - Spectral measurements (tri-temporal, FINALIZED)
 *   6. NonDetection             (N) - Observational upper limits (tri-temporal, FINALIZED)
 *   7. Classification           (C) - Historical classification assertions (append-only, FINALIZED)
 *   8. HostAssociation          (H) - Potential host galaxy associations (append-only, FINALIZED)
 *   9. ObservationCoverage      (K) - Where and when observations were available + gaps
 * Plus operational Elementums:
 *  10. SurveyIngestAttempt      (Q) - Idempotent batch/live ingestion attempt
 *  11. IdentityMergeEvent       (M) - Reversible merge / unmerge audit record
 */
export const OBSERVATORY_L2_SPEC_V2 = {
  version: 'transient_observatory_l2_v2',
  elementums: [
    // S2 = ObservatorySpec
    {
      name: 'ObservationSource',
      code: 'V',
      type: 'STRUCTURAL',
      source: 'S2',
      dependencies: [{ target: 'Entity', propagation: 'r' }],
      properties: [
        { name: 'source_code', type: 's', required: true },
        { name: 'config_version', type: 'i', required: true },
        { name: 'display_name', type: 's', required: true },
        {
          name: 'survey_class',
          type: 's',
          required: true,
          enumValues: ['ARCHIVE_CATALOG', 'CATALOG_API', 'ZTF_BROKER', 'LSST_BROKER', 'FORCED_PHOT', 'SPECTROSCOPY', 'LITERATURE'],
        },
        { name: 'instrument', type: 's', required: false },
        { name: 'base_url', type: 's', required: true },
        { name: 'rate_limit_requests', type: 'i', required: true },
        { name: 'rate_limit_window_sec', type: 'i', required: true },
        { name: 'status', type: 's', required: true, enumValues: ['DRAFT', 'ACTIVE', 'DEPRECATED', 'DISABLED', 'FINALIZED'] },
      ],
    },

    // S3 = ObservatoryRuntime
    {
      name: 'TransientTarget',
      code: 'T',
      type: 'COMPOSITE',
      source: 'S3',
      dependencies: [{ target: 'Entity', propagation: 'r' }],
      properties: [
        { name: 'object_id', type: 's', required: true },
        { name: 'canonical_object_id', type: 's', required: true },
        { name: 'display_name', type: 's', required: true },
        { name: 'ra_deg', type: 'f', required: true },
        { name: 'dec_deg', type: 'f', required: true },
        { name: 'discovery_mjd', type: 'f', required: false },
        { name: 'identity_status', type: 's', required: true, enumValues: ['ACTIVE', 'MERGED', 'SPLIT'] },
        { name: 'step_marker', type: 's', required: false },
      ],
    },
    {
      name: 'TargetAlias',
      code: 'A',
      type: 'COMPOSITE',
      source: 'S3',
      dependencies: [
        { target: 'Entity', propagation: 'r' },
        { target: 'TransientTarget', propagation: 'r' },
        { target: 'ObservationSource', propagation: 'r' },
      ],
      properties: [
        { name: 'alias_namespace', type: 's', required: true },
        { name: 'alias_value', type: 's', required: true },
        { name: 'normalized_alias', type: 's', required: true },
        { name: 'evidence_type', type: 's', required: true, enumValues: ['DIRECT_IDENTIFIER', 'SOURCE_CROSSMATCH', 'CATALOG_ALIAS', 'OPERATOR_ASSERTION'] },
        { name: 'observed_at_iso', type: 's', required: false },
        { name: 'published_at_iso', type: 's', required: false },
        { name: 'published_at_status', type: 's', required: true, enumValues: ['KNOWN', 'UNKNOWN'] },
        { name: 'ingested_at_iso', type: 's', required: true },
        { name: 'payload_sha256', type: 's', required: true },
        { name: 'status', type: 's', required: true, enumValues: ['DRAFT', 'FINALIZED'] },
      ],
    },
    {
      name: 'IdentityMergeEvent',
      code: 'M',
      type: 'COMPOSITE',
      source: 'S3',
      dependencies: [
        { target: 'Entity', propagation: 'r' },
        { target: 'TransientTarget', propagation: 'r' },
      ],
      properties: [
        { name: 'merge_id', type: 's', required: true },
        { name: 'source_object_id', type: 's', required: true },
        { name: 'target_object_id', type: 's', required: true },
        { name: 'evidence_type', type: 's', required: true, enumValues: ['SOURCE_CROSSMATCH', 'SHARED_ALIAS', 'OPERATOR_MERGE'] },
        { name: 'source_code', type: 's', required: true },
        { name: 'reason', type: 's', required: true },
        { name: 'merge_status', type: 's', required: true, enumValues: ['ACTIVE', 'REVERTED'] },
        { name: 'revert_reason', type: 's', required: false },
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
        { target: 'ObservationSource', propagation: 'r' },
      ],
      properties: [
        { name: 'attempt_key', type: 's', required: true },
        { name: 'idempotency_key', type: 's', required: true },
        { name: 'source_code', type: 's', required: true },
        { name: 'ingest_mode', type: 's', required: true, enumValues: ['LIVE', 'HISTORICAL_BULK', 'BACKFILL'] },
        { name: 'status', type: 's', required: true, enumValues: ['AUTHORIZED', 'IN_PROGRESS', 'INGESTED', 'RECOVERY_REQUIRED', 'FAILED'] },
        { name: 'records_added', type: 'i', required: false },
        { name: 'payload_sha256', type: 's', required: false },
        { name: 'error_detail', type: 's', required: false },
        { name: 'step_marker', type: 's', required: false },
      ],
    },
    {
      name: 'PhotometricObservation',
      code: 'P',
      type: 'COMPOSITE',
      source: 'S3',
      dependencies: [
        { target: 'Entity', propagation: 'r' },
        { target: 'TransientTarget', propagation: 'r' },
        { target: 'ObservationSource', propagation: 'r' },
        { target: 'CaptureRecord', propagation: 'r' },
      ],
      properties: [
        { name: 'dedupe_key', type: 's', required: true },
        { name: 'observed_mjd', type: 'f', required: true },
        { name: 'observed_at_iso', type: 's', required: true },
        { name: 'published_at_iso', type: 's', required: false },
        { name: 'published_at_status', type: 's', required: true, enumValues: ['KNOWN', 'UNKNOWN'] },
        { name: 'ingested_at_iso', type: 's', required: true },
        { name: 'survey', type: 's', required: true },
        { name: 'band', type: 's', required: true },
        { name: 'mag', type: 'f', required: false },
        { name: 'mag_err', type: 'f', required: false },
        { name: 'flux_ujy', type: 'f', required: false },
        { name: 'is_forced_phot', type: 'b', required: true },
        { name: 'raw_json', type: 's', required: true },
        { name: 'payload_sha256', type: 's', required: true },
        { name: 'status', type: 's', required: true, enumValues: ['DRAFT', 'FINALIZED'] },
      ],
    },
    {
      name: 'NonDetection',
      code: 'N',
      type: 'COMPOSITE',
      source: 'S3',
      dependencies: [
        { target: 'Entity', propagation: 'r' },
        { target: 'TransientTarget', propagation: 'r' },
        { target: 'ObservationSource', propagation: 'r' },
        { target: 'CaptureRecord', propagation: 'r' },
      ],
      properties: [
        { name: 'dedupe_key', type: 's', required: true },
        { name: 'observed_mjd', type: 'f', required: true },
        { name: 'observed_at_iso', type: 's', required: true },
        { name: 'published_at_iso', type: 's', required: false },
        { name: 'published_at_status', type: 's', required: true, enumValues: ['KNOWN', 'UNKNOWN'] },
        { name: 'ingested_at_iso', type: 's', required: true },
        { name: 'survey', type: 's', required: true },
        { name: 'band', type: 's', required: true },
        { name: 'limit_mag', type: 'f', required: true },
        { name: 'raw_json', type: 's', required: true },
        { name: 'payload_sha256', type: 's', required: true },
        { name: 'status', type: 's', required: true, enumValues: ['DRAFT', 'FINALIZED'] },
      ],
    },
    {
      name: 'SpectroscopicObservation',
      code: 'O',
      type: 'COMPOSITE',
      source: 'S3',
      dependencies: [
        { target: 'Entity', propagation: 'r' },
        { target: 'TransientTarget', propagation: 'r' },
        { target: 'ObservationSource', propagation: 'r' },
        { target: 'CaptureRecord', propagation: 'r' },
      ],
      properties: [
        { name: 'dedupe_key', type: 's', required: true },
        { name: 'observed_mjd', type: 'f', required: false },
        { name: 'observed_at_iso', type: 's', required: false },
        { name: 'published_at_iso', type: 's', required: false },
        { name: 'published_at_status', type: 's', required: true, enumValues: ['KNOWN', 'UNKNOWN'] },
        { name: 'ingested_at_iso', type: 's', required: true },
        { name: 'instrument', type: 's', required: false },
        { name: 'filename', type: 's', required: false },
        { name: 'n_points', type: 'i', required: true },
        { name: 'payload_sha256', type: 's', required: true },
        { name: 'status', type: 's', required: true, enumValues: ['DRAFT', 'FINALIZED'] },
      ],
    },
    {
      name: 'Classification',
      code: 'C',
      type: 'COMPOSITE',
      source: 'S3',
      dependencies: [
        { target: 'Entity', propagation: 'r' },
        { target: 'TransientTarget', propagation: 'r' },
        { target: 'ObservationSource', propagation: 'r' },
        { target: 'CaptureRecord', propagation: 'r' },
      ],
      properties: [
        { name: 'dedupe_key', type: 's', required: true },
        { name: 'claimed_class', type: 's', required: true },
        { name: 'classification_kind', type: 's', required: true, enumValues: ['SPECTROSCOPIC', 'PHOTOMETRIC_BROKER', 'CATALOG_CLAIM', 'TNS_REPORT', 'LITERATURE'] },
        { name: 'classifier_name', type: 's', required: true },
        { name: 'probability', type: 'f', required: false },
        { name: 'redshift', type: 'f', required: false },
        { name: 'observed_at_iso', type: 's', required: false },
        { name: 'published_at_iso', type: 's', required: false },
        { name: 'published_at_status', type: 's', required: true, enumValues: ['KNOWN', 'UNKNOWN'] },
        { name: 'ingested_at_iso', type: 's', required: true },
        { name: 'payload_sha256', type: 's', required: true },
        { name: 'status', type: 's', required: true, enumValues: ['DRAFT', 'FINALIZED'] },
      ],
    },
    {
      name: 'HostAssociation',
      code: 'H',
      type: 'COMPOSITE',
      source: 'S3',
      dependencies: [
        { target: 'Entity', propagation: 'r' },
        { target: 'TransientTarget', propagation: 'r' },
        { target: 'ObservationSource', propagation: 'r' },
        { target: 'CaptureRecord', propagation: 'r' },
      ],
      properties: [
        { name: 'dedupe_key', type: 's', required: true },
        { name: 'host_name', type: 's', required: false },
        { name: 'angular_sep_arcsec', type: 'f', required: false },
        { name: 'physical_sep_kpc', type: 'f', required: false },
        { name: 'host_redshift', type: 'f', required: false },
        { name: 'direct_dist_mpc', type: 'f', required: false },
        { name: 'sherlock_class', type: 's', required: false },
        { name: 'published_at_iso', type: 's', required: false },
        { name: 'published_at_status', type: 's', required: true, enumValues: ['KNOWN', 'UNKNOWN'] },
        { name: 'ingested_at_iso', type: 's', required: true },
        { name: 'payload_sha256', type: 's', required: true },
        { name: 'status', type: 's', required: true, enumValues: ['DRAFT', 'FINALIZED'] },
      ],
    },
    {
      name: 'ObservationCoverage',
      code: 'K',
      type: 'COMPOSITE',
      source: 'S3',
      dependencies: [
        { target: 'Entity', propagation: 'r' },
        { target: 'ObservationSource', propagation: 'r' },
        { target: 'SurveyIngestAttempt', propagation: 'r' },
        { target: 'CaptureRecord', propagation: 'r' },
      ],
      properties: [
        { name: 'coverage_key', type: 's', required: true },
        { name: 'survey', type: 's', required: true },
        { name: 'window_start_iso', type: 's', required: false },
        { name: 'window_end_iso', type: 's', required: false },
        { name: 'targets_seen', type: 'i', required: true },
        { name: 'records_ingested', type: 'i', required: true },
        { name: 'duplicates_skipped', type: 'i', required: true },
        { name: 'conflicts_detected', type: 'i', required: true },
        { name: 'gap_detected', type: 'b', required: true },
        { name: 'gap_reason', type: 's', required: false },
        { name: 'status', type: 's', required: true, enumValues: ['DRAFT', 'FINALIZED'] },
      ],
    },
  ],

  praxisMappings: [
    // Immutability guards for FINALIZED Elementums
    { source: 'TargetAlias.status', target: 'TargetAlias.status', op: 'v', logic: { type: 'VALIDATE_TRANSITION', transitions: { FINALIZED: [] }, immutable_when: { status: 'FINALIZED' } } },
    { source: 'PhotometricObservation.status', target: 'PhotometricObservation.status', op: 'v', logic: { type: 'VALIDATE_TRANSITION', transitions: { FINALIZED: [] }, immutable_when: { status: 'FINALIZED' } } },
    { source: 'NonDetection.status', target: 'NonDetection.status', op: 'v', logic: { type: 'VALIDATE_TRANSITION', transitions: { FINALIZED: [] }, immutable_when: { status: 'FINALIZED' } } },
    { source: 'SpectroscopicObservation.status', target: 'SpectroscopicObservation.status', op: 'v', logic: { type: 'VALIDATE_TRANSITION', transitions: { FINALIZED: [] }, immutable_when: { status: 'FINALIZED' } } },
    { source: 'Classification.status', target: 'Classification.status', op: 'v', logic: { type: 'VALIDATE_TRANSITION', transitions: { FINALIZED: [] }, immutable_when: { status: 'FINALIZED' } } },
    { source: 'HostAssociation.status', target: 'HostAssociation.status', op: 'v', logic: { type: 'VALIDATE_TRANSITION', transitions: { FINALIZED: [] }, immutable_when: { status: 'FINALIZED' } } },
    { source: 'ObservationCoverage.status', target: 'ObservationCoverage.status', op: 'v', logic: { type: 'VALIDATE_TRANSITION', transitions: { FINALIZED: [] }, immutable_when: { status: 'FINALIZED' } } },

    // --- CYCLO_TARGET_IDENTITY_RESOLUTION (3 steps) ---
    { source: 'Entity.name', target: 'TransientTarget.step_marker', op: 'v', logic: { step: 'MintPersistentObjectId' } },
    { source: 'TransientTarget.object_id', target: 'TargetAlias.normalized_alias', op: 'i', logic: { step: 'AttachSourceBackedAliases' } },
    { source: 'TransientTarget.identity_status', target: 'TransientTarget.step_marker', op: 'n', logic: { step: 'ActivateCanonicalIdentity' } },

    // --- CYCLO_IDENTITY_MERGE_CONTROL (3 steps) ---
    { source: 'TransientTarget.object_id', target: 'IdentityMergeEvent.step_marker', op: 'v', logic: { step: 'ValidateIdentityMergeEvidence' } },
    { source: 'IdentityMergeEvent.merge_id', target: 'TransientTarget.step_marker', op: 't', logic: { step: 'ApplyOrRevertCanonicalPointer' } },
    { source: 'IdentityMergeEvent.merge_status', target: 'IdentityMergeEvent.step_marker', op: 'n', logic: { step: 'CommitReversibleMergeAudit' } },

    // --- CYCLO_BULK_ARCHIVE_IMPORT (4 steps) ---
    { source: 'ObservationSource.source_code', target: 'SurveyIngestAttempt.step_marker', op: 'v', logic: { step: 'AuthorizeBulkArchiveImport' } },
    { source: 'SurveyIngestAttempt.idempotency_key', target: 'CaptureRecord.status', op: 't', logic: { type: 'SET', value: 'CAPTURED' } },
    { source: 'CaptureRecord.status', target: 'SurveyIngestAttempt.step_marker', op: 'i', logic: { step: 'CommitBulkTriTemporalRecords' } },
    { source: 'SurveyIngestAttempt.attempt_key', target: 'ObservationCoverage.coverage_key', op: 'v', logic: { step: 'FinalizeObservationCoverage' } },

    // --- CYCLO_CONTINUOUS_OBSERVE (4 steps) ---
    { source: 'ObservationSource.source_code', target: 'SurveyIngestAttempt.step_marker', op: 'v', logic: { step: 'AuthorizeLiveObservationPoll' } },
    { source: 'SurveyIngestAttempt.idempotency_key', target: 'CaptureRecord.status', op: 't', logic: { type: 'SET', value: 'CAPTURED' } },
    { source: 'CaptureRecord.status', target: 'SurveyIngestAttempt.step_marker', op: 'i', logic: { step: 'AppendNewMeasurementsAndDetectConflicts' } },
    { source: 'SurveyIngestAttempt.attempt_key', target: 'ObservationCoverage.coverage_key', op: 'n', logic: { step: 'RecordCoverageAndGapStatus' } },

    // --- CYCLO_INGEST_RECOVERY (3 steps) ---
    { source: 'SurveyIngestAttempt.idempotency_key', target: 'SurveyIngestAttempt.step_marker', op: 'v', logic: { step: 'DetectFailedOrGappedIngest' } },
    { source: 'SurveyIngestAttempt.error_detail', target: 'SurveyIngestAttempt.step_marker', op: 'i', logic: { step: 'ReconcileUpstreamSourceState' } },
    { source: 'SurveyIngestAttempt.attempt_key', target: 'SurveyIngestAttempt.step_marker', op: 't', logic: { type: 'SET', value: 'RECOVERED' } },
  ],

  cyclos: [
    {
      name: 'CYCLO_TARGET_IDENTITY_RESOLUTION',
      steps: [
        '<Entity.name>(v:{"step":"MintPersistentObjectId"})<TransientTarget.step_marker>',
        '<TransientTarget.object_id>(i:{"step":"AttachSourceBackedAliases"})<TargetAlias.normalized_alias>',
        '<TransientTarget.identity_status>(n:{"step":"ActivateCanonicalIdentity"})<TransientTarget.step_marker>',
      ],
    },
    {
      name: 'CYCLO_IDENTITY_MERGE_CONTROL',
      steps: [
        '<TransientTarget.object_id>(v:{"step":"ValidateIdentityMergeEvidence"})<IdentityMergeEvent.step_marker>',
        '<IdentityMergeEvent.merge_id>(t:{"step":"ApplyOrRevertCanonicalPointer"})<TransientTarget.step_marker>',
        '<IdentityMergeEvent.merge_status>(n:{"step":"CommitReversibleMergeAudit"})<IdentityMergeEvent.step_marker>',
      ],
    },
    {
      name: 'CYCLO_BULK_ARCHIVE_IMPORT',
      steps: [
        '<ObservationSource.source_code>(v:{"step":"AuthorizeBulkArchiveImport"})<SurveyIngestAttempt.step_marker>',
        '<SurveyIngestAttempt.idempotency_key>(t:{"type":"SET","value":"CAPTURED"})<CaptureRecord.status>',
        '<CaptureRecord.status>(i:{"step":"CommitBulkTriTemporalRecords"})<SurveyIngestAttempt.step_marker>',
        '<SurveyIngestAttempt.attempt_key>(v:{"step":"FinalizeObservationCoverage"})<ObservationCoverage.coverage_key>',
      ],
    },
    {
      name: 'CYCLO_CONTINUOUS_OBSERVE',
      steps: [
        '<ObservationSource.source_code>(v:{"step":"AuthorizeLiveObservationPoll"})<SurveyIngestAttempt.step_marker>',
        '<SurveyIngestAttempt.idempotency_key>(t:{"type":"SET","value":"CAPTURED"})<CaptureRecord.status>',
        '<CaptureRecord.status>(i:{"step":"AppendNewMeasurementsAndDetectConflicts"})<SurveyIngestAttempt.step_marker>',
        '<SurveyIngestAttempt.attempt_key>(n:{"step":"RecordCoverageAndGapStatus"})<ObservationCoverage.coverage_key>',
      ],
    },
    {
      name: 'CYCLO_INGEST_RECOVERY',
      steps: [
        '<SurveyIngestAttempt.idempotency_key>(v:{"step":"DetectFailedOrGappedIngest"})<SurveyIngestAttempt.step_marker>',
        '<SurveyIngestAttempt.error_detail>(i:{"step":"ReconcileUpstreamSourceState"})<SurveyIngestAttempt.step_marker>',
        '<SurveyIngestAttempt.attempt_key>(t:{"type":"SET","value":"RECOVERED"})<SurveyIngestAttempt.step_marker>',
      ],
    },
  ],

  accessGrants: [
    '1:ObservationSource,R,W',
    '1:TransientTarget,R,W',
    '1:TargetAlias,R',
    '1:IdentityMergeEvent,R,W',
    '1:SurveyIngestAttempt,R,W',
    '1:PhotometricObservation,R',
    '1:NonDetection,R',
    '1:SpectroscopicObservation,R',
    '1:Classification,R',
    '1:HostAssociation,R',
    '1:ObservationCoverage,R',
  ],
};

export function composeObservatoryCschemaV2() {
  const baseWithKernel = ensureCschemaKernelIntegrity(L1_BASE_CSCHEMA);
  const builder = new CschemaVerticalExtensionPromptBuilder();
  const composed = builder.composeExtendedCschema(baseWithKernel, OBSERVATORY_L2_SPEC_V2);
  const integrity = validateCschemaKernelIntegrity(composed);
  const errors = Array.isArray(integrity) ? integrity : (integrity?.valid ? [] : (integrity?.errors || []));
  if (errors.length > 0) {
    const err = new Error(`L2 Observatory v2 CSchema violated canonical kernel integrity: ${JSON.stringify(errors)}`);
    err.integrity = errors;
    throw err;
  }
  return composed;
}
