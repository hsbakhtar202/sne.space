-- Migration 004: Temporal Identity Graphs (Eliminating Historical Identity Leakage),
-- Provenance Layers & Timestamp Precision, Exposure/Reduction Separation,
-- Scientific Conflict Severity (Candidate Discrepancy vs Established Contradiction),
-- Retrieval Status (COMPLETE_EMPTY vs PARTIAL_TRUNCATED vs FAILED_ERROR), and Durable Cursors.

-- 1. Temporalize obs_identity_merges so replay reconstructs historical identity beliefs!
ALTER TABLE public.obs_identity_merges
  ADD COLUMN IF NOT EXISTS published_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS published_at_status TEXT NOT NULL DEFAULT 'UNKNOWN'
    CHECK (published_at_status IN ('KNOWN', 'UNKNOWN')),
  ADD COLUMN IF NOT EXISTS published_at_source TEXT NOT NULL DEFAULT 'UNKNOWN'
    CHECK (published_at_source IN ('EXPLICIT_UPSTREAM_TIMESTAMP', 'LIVE_INGEST_RECEIPT', 'OPERATOR_ASSERTION', 'UNKNOWN'));

CREATE INDEX IF NOT EXISTS idx_obs_merges_temporal
  ON public.obs_identity_merges (project_schema, published_at, reverted_at);

-- 2. Provenance layer + timestamp precision + exposure/reduction tracking on observational tables
ALTER TABLE public.obs_photometry
  ADD COLUMN IF NOT EXISTS published_at_source TEXT NOT NULL DEFAULT 'UNKNOWN'
    CHECK (published_at_source IN ('EXPLICIT_UPSTREAM_TIMESTAMP', 'LIVE_INGEST_RECEIPT', 'ALERT_PACKET_APPROXIMATION', 'UNKNOWN')),
  ADD COLUMN IF NOT EXISTS provenance_layer TEXT NOT NULL DEFAULT 'SURVEY_ORIGINAL'
    CHECK (provenance_layer IN ('SURVEY_ORIGINAL', 'BROKER_DERIVED_ML', 'EXTERNAL_CATALOG_JOIN', 'CATALOG_ARCHIVE')),
  ADD COLUMN IF NOT EXISTS exposure_key TEXT,
  ADD COLUMN IF NOT EXISTS reduction_id TEXT;

CREATE INDEX IF NOT EXISTS idx_obs_phot_exposure
  ON public.obs_photometry (project_schema, origin_object_id, exposure_key)
  WHERE exposure_key IS NOT NULL;

ALTER TABLE public.obs_non_detections
  ADD COLUMN IF NOT EXISTS published_at_source TEXT NOT NULL DEFAULT 'UNKNOWN'
    CHECK (published_at_source IN ('EXPLICIT_UPSTREAM_TIMESTAMP', 'LIVE_INGEST_RECEIPT', 'ALERT_PACKET_APPROXIMATION', 'UNKNOWN')),
  ADD COLUMN IF NOT EXISTS provenance_layer TEXT NOT NULL DEFAULT 'SURVEY_ORIGINAL'
    CHECK (provenance_layer IN ('SURVEY_ORIGINAL', 'BROKER_DERIVED_ML', 'EXTERNAL_CATALOG_JOIN', 'CATALOG_ARCHIVE')),
  ADD COLUMN IF NOT EXISTS exposure_key TEXT,
  ADD COLUMN IF NOT EXISTS reduction_id TEXT;

ALTER TABLE public.obs_spectra
  ADD COLUMN IF NOT EXISTS published_at_source TEXT NOT NULL DEFAULT 'UNKNOWN'
    CHECK (published_at_source IN ('EXPLICIT_UPSTREAM_TIMESTAMP', 'LIVE_INGEST_RECEIPT', 'ALERT_PACKET_APPROXIMATION', 'UNKNOWN')),
  ADD COLUMN IF NOT EXISTS provenance_layer TEXT NOT NULL DEFAULT 'SURVEY_ORIGINAL'
    CHECK (provenance_layer IN ('SURVEY_ORIGINAL', 'BROKER_DERIVED_ML', 'EXTERNAL_CATALOG_JOIN', 'CATALOG_ARCHIVE'));

ALTER TABLE public.obs_classifications
  ADD COLUMN IF NOT EXISTS published_at_source TEXT NOT NULL DEFAULT 'UNKNOWN'
    CHECK (published_at_source IN ('EXPLICIT_UPSTREAM_TIMESTAMP', 'LIVE_INGEST_RECEIPT', 'ALERT_PACKET_APPROXIMATION', 'UNKNOWN')),
  ADD COLUMN IF NOT EXISTS provenance_layer TEXT NOT NULL DEFAULT 'BROKER_DERIVED_ML'
    CHECK (provenance_layer IN ('SURVEY_ORIGINAL', 'BROKER_DERIVED_ML', 'EXTERNAL_CATALOG_JOIN', 'CATALOG_ARCHIVE'));

ALTER TABLE public.obs_host_associations
  ADD COLUMN IF NOT EXISTS published_at_source TEXT NOT NULL DEFAULT 'UNKNOWN'
    CHECK (published_at_source IN ('EXPLICIT_UPSTREAM_TIMESTAMP', 'LIVE_INGEST_RECEIPT', 'ALERT_PACKET_APPROXIMATION', 'UNKNOWN')),
  ADD COLUMN IF NOT EXISTS provenance_layer TEXT NOT NULL DEFAULT 'EXTERNAL_CATALOG_JOIN'
    CHECK (provenance_layer IN ('SURVEY_ORIGINAL', 'BROKER_DERIVED_ML', 'EXTERNAL_CATALOG_JOIN', 'CATALOG_ARCHIVE'));

ALTER TABLE public.obs_aliases
  ADD COLUMN IF NOT EXISTS published_at_source TEXT NOT NULL DEFAULT 'UNKNOWN'
    CHECK (published_at_source IN ('EXPLICIT_UPSTREAM_TIMESTAMP', 'LIVE_INGEST_RECEIPT', 'ALERT_PACKET_APPROXIMATION', 'UNKNOWN')),
  ADD COLUMN IF NOT EXISTS provenance_layer TEXT NOT NULL DEFAULT 'SURVEY_ORIGINAL'
    CHECK (provenance_layer IN ('SURVEY_ORIGINAL', 'BROKER_DERIVED_ML', 'EXTERNAL_CATALOG_JOIN', 'CATALOG_ARCHIVE'));

-- 3. Distinguish candidate discrepancies from established contradictions in obs_conflicts
ALTER TABLE public.obs_conflicts
  ADD COLUMN IF NOT EXISTS conflict_severity TEXT NOT NULL DEFAULT 'CANDIDATE_DISCREPANCY'
    CHECK (conflict_severity IN ('CANDIDATE_DISCREPANCY', 'ESTABLISHED_CONTRADICTION')),
  ADD COLUMN IF NOT EXISTS confounders_json JSONB NOT NULL DEFAULT '[]';

-- 4. Distinguish COMPLETE_EMPTY (no observations, NOT a gap) from PARTIAL_TRUNCATED and FAILED_ERROR
ALTER TABLE public.obs_coverage
  ADD COLUMN IF NOT EXISTS retrieval_status TEXT NOT NULL DEFAULT 'COMPLETE_WITH_DATA'
    CHECK (retrieval_status IN ('COMPLETE_WITH_DATA', 'COMPLETE_EMPTY', 'PARTIAL_TRUNCATED', 'FAILED_ERROR')),
  ADD COLUMN IF NOT EXISTS requested_limit INTEGER,
  ADD COLUMN IF NOT EXISTS upstream_returned INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS cursor_before TEXT,
  ADD COLUMN IF NOT EXISTS cursor_after TEXT;

-- 5. Durable per-source cursors & reconciliation checkpoints for completeness verification
CREATE TABLE IF NOT EXISTS public.obs_source_cursors (
  project_schema TEXT NOT NULL,
  source_code TEXT NOT NULL,
  cursor_name TEXT NOT NULL DEFAULT 'default',
  last_cursor_value TEXT,
  last_observed_mjd DOUBLE PRECISION,
  last_published_at TIMESTAMPTZ,
  upstream_expected_count INTEGER,
  imported_total_count INTEGER NOT NULL DEFAULT 0,
  last_retrieval_status TEXT NOT NULL DEFAULT 'COMPLETE_WITH_DATA'
    CHECK (last_retrieval_status IN ('COMPLETE_WITH_DATA', 'COMPLETE_EMPTY', 'PARTIAL_TRUNCATED', 'FAILED_ERROR')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_schema, source_code, cursor_name)
);
