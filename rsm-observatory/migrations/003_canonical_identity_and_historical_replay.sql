-- Migration 003: Phase 1 Canonical Identity Resolution (Persistent IDs, Cross-Survey Aliases,
-- Coordinate Candidate Matches, Reversible Merges) + Phase 2 Complete Tri-Temporal L2 Observational
-- Tables (Photometry, NonDetections, Spectra, Classifications, HostAssociations, Coverage, Conflicts)
-- with Non-Bypassable PostgreSQL Immutability Triggers (Amendment C equivalent for bulk ingestion).

-- ============================================================================
-- PHASE 1: CANONICAL IDENTITY RESOLUTION
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.obs_objects (
  object_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_schema TEXT NOT NULL,
  canonical_object_id UUID NOT NULL,
  display_name TEXT NOT NULL,
  ra_deg DOUBLE PRECISION NOT NULL,
  dec_deg DOUBLE PRECISION NOT NULL,
  discovery_mjd DOUBLE PRECISION,
  identity_status TEXT NOT NULL DEFAULT 'ACTIVE'
    CHECK (identity_status IN ('ACTIVE', 'MERGED', 'SPLIT')),
  rsm_instance_id UUID,
  batch_capture_record_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_obs_objects_schema_canonical
  ON public.obs_objects (project_schema, canonical_object_id);
CREATE INDEX IF NOT EXISTS idx_obs_objects_schema_coords
  ON public.obs_objects (project_schema, ra_deg, dec_deg);
CREATE INDEX IF NOT EXISTS idx_obs_objects_schema_status
  ON public.obs_objects (project_schema, identity_status, updated_at DESC);

CREATE TABLE IF NOT EXISTS public.obs_aliases (
  alias_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_schema TEXT NOT NULL,
  origin_object_id UUID NOT NULL REFERENCES public.obs_objects(object_id) ON DELETE RESTRICT,
  alias_namespace TEXT NOT NULL,
  alias_value TEXT NOT NULL,
  normalized_alias TEXT NOT NULL,
  source_code TEXT NOT NULL,
  evidence_type TEXT NOT NULL
    CHECK (evidence_type IN ('DIRECT_IDENTIFIER', 'SOURCE_CROSSMATCH', 'CATALOG_ALIAS', 'OPERATOR_ASSERTION')),
  observed_at TIMESTAMPTZ,
  published_at TIMESTAMPTZ,
  published_at_status TEXT NOT NULL DEFAULT 'UNKNOWN'
    CHECK (published_at_status IN ('KNOWN', 'UNKNOWN')),
  ingested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  raw_json JSONB NOT NULL DEFAULT '{}',
  payload_sha256 TEXT NOT NULL,
  rsm_instance_id UUID,
  batch_capture_record_id UUID,
  record_status TEXT NOT NULL DEFAULT 'FINALIZED'
    CHECK (record_status = 'FINALIZED'),
  UNIQUE (project_schema, normalized_alias, source_code, origin_object_id)
);

CREATE INDEX IF NOT EXISTS idx_obs_aliases_lookup
  ON public.obs_aliases (project_schema, normalized_alias);
CREATE INDEX IF NOT EXISTS idx_obs_aliases_origin
  ON public.obs_aliases (project_schema, origin_object_id);

-- Coordinate-based candidate matches (coordinates alone NEVER auto-merge)
CREATE TABLE IF NOT EXISTS public.obs_candidate_matches (
  candidate_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_schema TEXT NOT NULL,
  object_a_id UUID NOT NULL REFERENCES public.obs_objects(object_id) ON DELETE RESTRICT,
  object_b_id UUID NOT NULL REFERENCES public.obs_objects(object_id) ON DELETE RESTRICT,
  angular_sep_arcsec DOUBLE PRECISION NOT NULL,
  source_code TEXT NOT NULL,
  match_status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (match_status IN ('PENDING', 'MERGED', 'REJECTED')),
  evidence_json JSONB NOT NULL DEFAULT '{}',
  detected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ,
  CONSTRAINT chk_candidate_pair_order CHECK (object_a_id < object_b_id),
  UNIQUE (project_schema, object_a_id, object_b_id)
);

CREATE INDEX IF NOT EXISTS idx_obs_candidates_status
  ON public.obs_candidate_matches (project_schema, match_status, angular_sep_arcsec ASC);

-- Reversible identity merge audit ledger
CREATE TABLE IF NOT EXISTS public.obs_identity_merges (
  merge_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_schema TEXT NOT NULL,
  source_object_id UUID NOT NULL REFERENCES public.obs_objects(object_id) ON DELETE RESTRICT,
  target_object_id UUID NOT NULL REFERENCES public.obs_objects(object_id) ON DELETE RESTRICT,
  merge_status TEXT NOT NULL DEFAULT 'ACTIVE'
    CHECK (merge_status IN ('ACTIVE', 'REVERTED')),
  evidence_type TEXT NOT NULL
    CHECK (evidence_type IN ('SOURCE_CROSSMATCH', 'SHARED_ALIAS', 'OPERATOR_MERGE')),
  source_code TEXT NOT NULL,
  reason TEXT NOT NULL,
  evidence_json JSONB NOT NULL DEFAULT '{}',
  merged_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reverted_at TIMESTAMPTZ,
  revert_reason TEXT,
  rsm_instance_id UUID,
  CONSTRAINT chk_merge_distinct CHECK (source_object_id <> target_object_id)
);

CREATE INDEX IF NOT EXISTS idx_obs_merges_active
  ON public.obs_identity_merges (project_schema, merge_status, target_object_id);

-- ============================================================================
-- PHASE 2: COMPLETE TRI-TEMPORAL IMMUTABLE OBSERVATIONAL TABLES
-- ============================================================================

-- 1. PhotometricObservation (Brightness measurements — detections only)
CREATE TABLE IF NOT EXISTS public.obs_photometry (
  obs_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_schema TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  origin_object_id UUID NOT NULL REFERENCES public.obs_objects(object_id) ON DELETE RESTRICT,
  source_code TEXT NOT NULL,
  source_record_id TEXT,
  survey TEXT NOT NULL,
  telescope TEXT,
  instrument TEXT,
  band TEXT NOT NULL,
  mag_system TEXT,
  mag DOUBLE PRECISION,
  mag_err DOUBLE PRECISION,
  flux_ujy DOUBLE PRECISION,
  flux_err_ujy DOUBLE PRECISION,
  zeropoint DOUBLE PRECISION,
  is_forced_phot BOOLEAN NOT NULL DEFAULT FALSE,
  sgscore1 DOUBLE PRECISION,
  drb DOUBLE PRECISION,
  source_citation TEXT,
  observed_mjd DOUBLE PRECISION NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL,
  published_at TIMESTAMPTZ,
  published_at_status TEXT NOT NULL DEFAULT 'UNKNOWN'
    CHECK (published_at_status IN ('KNOWN', 'UNKNOWN')),
  ingested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  raw_json JSONB NOT NULL DEFAULT '{}',
  payload_sha256 TEXT NOT NULL,
  rsm_instance_id UUID,
  batch_capture_record_id UUID,
  record_status TEXT NOT NULL DEFAULT 'FINALIZED'
    CHECK (record_status = 'FINALIZED'),
  CONSTRAINT chk_phot_published_consistency CHECK (
    (published_at_status = 'KNOWN' AND published_at IS NOT NULL) OR
    (published_at_status = 'UNKNOWN' AND published_at IS NULL)
  ),
  UNIQUE (project_schema, dedupe_key)
);

CREATE INDEX IF NOT EXISTS idx_obs_phot_origin_time
  ON public.obs_photometry (project_schema, origin_object_id, observed_mjd ASC);
CREATE INDEX IF NOT EXISTS idx_obs_phot_origin_published
  ON public.obs_photometry (project_schema, origin_object_id, published_at ASC)
  WHERE published_at IS NOT NULL;

-- 2. NonDetection (Observational upper limits)
CREATE TABLE IF NOT EXISTS public.obs_non_detections (
  nondet_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_schema TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  origin_object_id UUID NOT NULL REFERENCES public.obs_objects(object_id) ON DELETE RESTRICT,
  source_code TEXT NOT NULL,
  source_record_id TEXT,
  survey TEXT NOT NULL,
  telescope TEXT,
  instrument TEXT,
  band TEXT NOT NULL,
  mag_system TEXT,
  limit_mag DOUBLE PRECISION NOT NULL,
  limit_sigma DOUBLE PRECISION,
  is_forced_phot BOOLEAN NOT NULL DEFAULT FALSE,
  source_citation TEXT,
  observed_mjd DOUBLE PRECISION NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL,
  published_at TIMESTAMPTZ,
  published_at_status TEXT NOT NULL DEFAULT 'UNKNOWN'
    CHECK (published_at_status IN ('KNOWN', 'UNKNOWN')),
  ingested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  raw_json JSONB NOT NULL DEFAULT '{}',
  payload_sha256 TEXT NOT NULL,
  rsm_instance_id UUID,
  batch_capture_record_id UUID,
  record_status TEXT NOT NULL DEFAULT 'FINALIZED'
    CHECK (record_status = 'FINALIZED'),
  CONSTRAINT chk_nondet_published_consistency CHECK (
    (published_at_status = 'KNOWN' AND published_at IS NOT NULL) OR
    (published_at_status = 'UNKNOWN' AND published_at IS NULL)
  ),
  UNIQUE (project_schema, dedupe_key)
);

CREATE INDEX IF NOT EXISTS idx_obs_nondet_origin_time
  ON public.obs_non_detections (project_schema, origin_object_id, observed_mjd ASC);

-- 3. SpectroscopicObservation (Spectral measurements)
CREATE TABLE IF NOT EXISTS public.obs_spectra (
  spec_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_schema TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  origin_object_id UUID NOT NULL REFERENCES public.obs_objects(object_id) ON DELETE RESTRICT,
  source_code TEXT NOT NULL,
  source_record_id TEXT,
  survey TEXT,
  telescope TEXT,
  instrument TEXT,
  filename TEXT,
  observer TEXT,
  reducer TEXT,
  wavelength_min DOUBLE PRECISION,
  wavelength_max DOUBLE PRECISION,
  wavelength_unit TEXT,
  flux_unit TEXT,
  n_points INTEGER NOT NULL DEFAULT 0,
  redshift DOUBLE PRECISION,
  data_json JSONB NOT NULL DEFAULT '[]',
  source_citation TEXT,
  observed_mjd DOUBLE PRECISION,
  observed_at TIMESTAMPTZ,
  published_at TIMESTAMPTZ,
  published_at_status TEXT NOT NULL DEFAULT 'UNKNOWN'
    CHECK (published_at_status IN ('KNOWN', 'UNKNOWN')),
  ingested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  raw_json JSONB NOT NULL DEFAULT '{}',
  payload_sha256 TEXT NOT NULL,
  rsm_instance_id UUID,
  batch_capture_record_id UUID,
  record_status TEXT NOT NULL DEFAULT 'FINALIZED'
    CHECK (record_status = 'FINALIZED'),
  CONSTRAINT chk_spec_published_consistency CHECK (
    (published_at_status = 'KNOWN' AND published_at IS NOT NULL) OR
    (published_at_status = 'UNKNOWN' AND published_at IS NULL)
  ),
  UNIQUE (project_schema, dedupe_key)
);

CREATE INDEX IF NOT EXISTS idx_obs_spectra_origin_time
  ON public.obs_spectra (project_schema, origin_object_id, observed_mjd ASC);

-- 4. Classification (Historical classification assertions — append-only, NEVER overwritten)
CREATE TABLE IF NOT EXISTS public.obs_classifications (
  classification_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_schema TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  origin_object_id UUID NOT NULL REFERENCES public.obs_objects(object_id) ON DELETE RESTRICT,
  source_code TEXT NOT NULL,
  source_record_id TEXT,
  claimed_class TEXT NOT NULL,
  classification_kind TEXT NOT NULL
    CHECK (classification_kind IN ('SPECTROSCOPIC', 'PHOTOMETRIC_BROKER', 'CATALOG_CLAIM', 'TNS_REPORT', 'LITERATURE')),
  classifier_name TEXT NOT NULL,
  classifier_version TEXT,
  probability DOUBLE PRECISION,
  redshift DOUBLE PRECISION,
  source_citation TEXT,
  observed_mjd DOUBLE PRECISION,
  observed_at TIMESTAMPTZ,
  published_at TIMESTAMPTZ,
  published_at_status TEXT NOT NULL DEFAULT 'UNKNOWN'
    CHECK (published_at_status IN ('KNOWN', 'UNKNOWN')),
  ingested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  raw_json JSONB NOT NULL DEFAULT '{}',
  payload_sha256 TEXT NOT NULL,
  rsm_instance_id UUID,
  batch_capture_record_id UUID,
  record_status TEXT NOT NULL DEFAULT 'FINALIZED'
    CHECK (record_status = 'FINALIZED'),
  CONSTRAINT chk_class_published_consistency CHECK (
    (published_at_status = 'KNOWN' AND published_at IS NOT NULL) OR
    (published_at_status = 'UNKNOWN' AND published_at IS NULL)
  ),
  UNIQUE (project_schema, dedupe_key)
);

CREATE INDEX IF NOT EXISTS idx_obs_class_origin_published
  ON public.obs_classifications (project_schema, origin_object_id, published_at ASC);

-- 5. HostAssociation (Potential host galaxy associations — append-only)
CREATE TABLE IF NOT EXISTS public.obs_host_associations (
  host_assoc_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_schema TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  origin_object_id UUID NOT NULL REFERENCES public.obs_objects(object_id) ON DELETE RESTRICT,
  source_code TEXT NOT NULL,
  source_record_id TEXT,
  host_name TEXT,
  host_ra_deg DOUBLE PRECISION,
  host_dec_deg DOUBLE PRECISION,
  angular_sep_arcsec DOUBLE PRECISION,
  physical_sep_kpc DOUBLE PRECISION,
  host_redshift DOUBLE PRECISION,
  direct_dist_mpc DOUBLE PRECISION,
  sherlock_class TEXT,
  association_probability DOUBLE PRECISION,
  source_citation TEXT,
  observed_at TIMESTAMPTZ,
  published_at TIMESTAMPTZ,
  published_at_status TEXT NOT NULL DEFAULT 'UNKNOWN'
    CHECK (published_at_status IN ('KNOWN', 'UNKNOWN')),
  ingested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  raw_json JSONB NOT NULL DEFAULT '{}',
  payload_sha256 TEXT NOT NULL,
  rsm_instance_id UUID,
  batch_capture_record_id UUID,
  record_status TEXT NOT NULL DEFAULT 'FINALIZED'
    CHECK (record_status = 'FINALIZED'),
  CONSTRAINT chk_host_published_consistency CHECK (
    (published_at_status = 'KNOWN' AND published_at IS NOT NULL) OR
    (published_at_status = 'UNKNOWN' AND published_at IS NULL)
  ),
  UNIQUE (project_schema, dedupe_key)
);

CREATE INDEX IF NOT EXISTS idx_obs_host_origin
  ON public.obs_host_associations (project_schema, origin_object_id);

-- 6. ObservationCoverage (Where and when observations were available + ingestion gap tracking)
CREATE TABLE IF NOT EXISTS public.obs_coverage (
  coverage_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_schema TEXT NOT NULL,
  coverage_key TEXT NOT NULL,
  source_code TEXT NOT NULL,
  survey TEXT NOT NULL,
  window_start_at TIMESTAMPTZ,
  window_end_at TIMESTAMPTZ,
  window_start_mjd DOUBLE PRECISION,
  window_end_mjd DOUBLE PRECISION,
  sky_region_json JSONB NOT NULL DEFAULT '{}',
  targets_seen INTEGER NOT NULL DEFAULT 0,
  records_ingested INTEGER NOT NULL DEFAULT 0,
  duplicates_skipped INTEGER NOT NULL DEFAULT 0,
  conflicts_detected INTEGER NOT NULL DEFAULT 0,
  gap_detected BOOLEAN NOT NULL DEFAULT FALSE,
  gap_reason TEXT,
  captured_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  batch_capture_record_id UUID,
  rsm_instance_id UUID,
  record_status TEXT NOT NULL DEFAULT 'FINALIZED'
    CHECK (record_status = 'FINALIZED'),
  UNIQUE (project_schema, coverage_key)
);

CREATE INDEX IF NOT EXISTS idx_obs_coverage_source_time
  ON public.obs_coverage (project_schema, source_code, captured_at DESC);

-- 7. Deterministic Conflict Log (Conflicting photometry / classifications across independent sources)
CREATE TABLE IF NOT EXISTS public.obs_conflicts (
  conflict_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_schema TEXT NOT NULL,
  conflict_key TEXT NOT NULL,
  canonical_object_id UUID NOT NULL REFERENCES public.obs_objects(object_id) ON DELETE RESTRICT,
  conflict_kind TEXT NOT NULL
    CHECK (conflict_kind IN ('PHOTOMETRY_MAG_DISCREPANCY', 'CLASSIFICATION_DISAGREEMENT', 'HOST_DISAGREEMENT', 'COORDINATE_OFFSET')),
  record_a_id UUID NOT NULL,
  record_b_id UUID NOT NULL,
  source_a TEXT NOT NULL,
  source_b TEXT NOT NULL,
  delta_metric DOUBLE PRECISION,
  detail_json JSONB NOT NULL DEFAULT '{}',
  detected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  record_status TEXT NOT NULL DEFAULT 'FINALIZED'
    CHECK (record_status = 'FINALIZED'),
  UNIQUE (project_schema, conflict_key)
);

CREATE INDEX IF NOT EXISTS idx_obs_conflicts_object
  ON public.obs_conflicts (project_schema, canonical_object_id, detected_at DESC);

-- ============================================================================
-- NON-BYPASSABLE IMMUTABILITY TRIGGERS ON ALL FINALIZED OBSERVATIONAL TABLES
-- (Equivalent to Amendment C for PostgreSQL bulk ingestion)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.guard_immutable_observational_row()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'IMMUTABLE_FINALIZED_RECORD: table % rows are append-only and cannot be %d',
    TG_TABLE_NAME, lower(TG_OP)
    USING ERRCODE = 'P0001';
END;
$$;

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'obs_aliases',
    'obs_photometry',
    'obs_non_detections',
    'obs_spectra',
    'obs_classifications',
    'obs_host_associations',
    'obs_coverage',
    'obs_conflicts'
  ]
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_immutable_%s ON public.%I;', tbl, tbl);
    EXECUTE format(
      'CREATE TRIGGER trg_immutable_%s BEFORE UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.guard_immutable_observational_row();',
      tbl, tbl
    );
  END LOOP;
END;
$$;
