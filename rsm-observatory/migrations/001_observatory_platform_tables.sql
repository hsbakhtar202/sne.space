-- Migration 001: Canonical RSM ENUMs, Platform Tables & Pure Time-Series Observation Storage

DO $$ BEGIN CREATE TYPE public.source_type AS ENUM ('INTERNAL', 'EXTERNAL', 'IMPORTED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE public.elementum_type AS ENUM ('META', 'STRUCTURAL', 'COMPOSITE'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE public.permission AS ENUM ('READ', 'WRITE', 'DELETE', 'ADMIN'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE public.predicate_type AS ENUM ('CONDITION', 'VALIDATION', 'TRIGGER'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE public.comparison_operator AS ENUM ('EQUALS', 'NOT_EQUALS', 'GREATER_THAN', 'LESS_THAN', 'CONTAINS', 'NOT_CONTAINS'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE public.logic_operator AS ENUM ('AND', 'OR', 'NOT'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE public.dependency_type AS ENUM ('DIRECT', 'INVERSE', 'BIDIRECTIONAL'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE public.propagation_type AS ENUM ('CASCADE', 'RESTRICT', 'SET_NULL', 'NONE'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE public.instance_status AS ENUM ('DRAFT', 'ACTIVE', 'ARCHIVED', 'DELETED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE public.cyclo_status AS ENUM ('PENDING', 'IN_PROGRESS', 'COMPLETED', 'FAILED', 'CANCELLED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE public.praxis_nature AS ENUM ('TRANSFORM', 'VALIDATE', 'NOTIFY', 'INTEGRATE'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version TEXT PRIMARY KEY,
  checksum TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.developers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email VARCHAR(255) UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  name VARCHAR(255) DEFAULT '',
  api_key VARCHAR(64) UNIQUE NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.projects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  developer_id UUID NOT NULL REFERENCES public.developers(id) ON DELETE CASCADE,
  name VARCHAR(255) NOT NULL,
  slug VARCHAR(100) UNIQUE NOT NULL,
  schema_text TEXT DEFAULT '',
  schema_version INTEGER DEFAULT 0,
  form_config JSONB DEFAULT '{}',
  settings JSONB DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Pure measured time-series tables synchronized atomically with immutable RSM L2 instances
CREATE TABLE IF NOT EXISTS public.observatory_targets (
  project_schema TEXT NOT NULL,
  target_key TEXT NOT NULL,
  rsm_instance_id UUID NOT NULL,
  aliases_json JSONB NOT NULL DEFAULT '[]',
  ra_deg DOUBLE PRECISION NOT NULL,
  dec_deg DOUBLE PRECISION NOT NULL,
  discovery_mjd DOUBLE PRECISION,
  host_name TEXT,
  host_z DOUBLE PRECISION,
  host_direct_dist_mpc DOUBLE PRECISION,
  sherlock_class TEXT,
  sherlock_sep_kpc DOUBLE PRECISION,
  claimed_type TEXT,
  lifecycle_status TEXT NOT NULL DEFAULT 'UNCLASSIFIED',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_schema, target_key)
);

CREATE TABLE IF NOT EXISTS public.observatory_epochs (
  project_schema TEXT NOT NULL,
  obs_key TEXT NOT NULL,
  target_key TEXT NOT NULL,
  rsm_instance_id UUID NOT NULL,
  capture_record_id UUID NOT NULL,
  source_code TEXT NOT NULL,
  observed_mjd DOUBLE PRECISION NOT NULL,
  ingested_at TIMESTAMPTZ NOT NULL,
  survey TEXT NOT NULL,
  band TEXT NOT NULL,
  mag DOUBLE PRECISION,
  mag_err DOUBLE PRECISION,
  upper_limit_mag DOUBLE PRECISION,
  flux_ujy DOUBLE PRECISION,
  flux_err_ujy DOUBLE PRECISION,
  is_forced_phot BOOLEAN NOT NULL DEFAULT FALSE,
  sgscore1 DOUBLE PRECISION,
  broker_p_sn DOUBLE PRECISION,
  broker_p_ia DOUBLE PRECISION,
  raw_json JSONB NOT NULL DEFAULT '{}',
  payload_sha256 TEXT NOT NULL,
  PRIMARY KEY (project_schema, obs_key)
);
CREATE INDEX IF NOT EXISTS idx_obs_epochs_target_time
  ON public.observatory_epochs (project_schema, target_key, observed_mjd ASC, ingested_at ASC);

-- Purely factual point-in-time state log (no fabricated weights or heuristic scores)
CREATE TABLE IF NOT EXISTS public.observatory_state_captures (
  project_schema TEXT NOT NULL,
  capture_key TEXT NOT NULL,
  target_key TEXT NOT NULL,
  rsm_instance_id UUID NOT NULL,
  captured_at TIMESTAMPTZ NOT NULL,
  latest_mjd DOUBLE PRECISION,
  first_mjd DOUBLE PRECISION,
  n_detections INTEGER NOT NULL DEFAULT 0,
  n_limits INTEGER NOT NULL DEFAULT 0,
  n_bands INTEGER NOT NULL DEFAULT 0,
  n_surveys INTEGER NOT NULL DEFAULT 0,
  latest_mag DOUBLE PRECISION,
  latest_band TEXT,
  brightest_mag DOUBLE PRECISION,
  claimed_type TEXT,
  sherlock_class TEXT,
  host_name TEXT,
  host_direct_dist_mpc DOUBLE PRECISION,
  raw_summary_json JSONB NOT NULL DEFAULT '{}',
  summary_sha256 TEXT NOT NULL,
  PRIMARY KEY (project_schema, capture_key)
);
CREATE INDEX IF NOT EXISTS idx_obs_state_target_time
  ON public.observatory_state_captures (project_schema, target_key, captured_at ASC);

-- Real reported classifications (when TNS / WISeREP / brokers report a spectroscopic type)
CREATE TABLE IF NOT EXISTS public.observatory_classifications (
  project_schema TEXT NOT NULL,
  classification_key TEXT NOT NULL,
  target_key TEXT NOT NULL,
  rsm_instance_id UUID NOT NULL,
  classified_at TIMESTAMPTZ NOT NULL,
  canonical_class TEXT NOT NULL,
  source_name TEXT NOT NULL,
  redshift DOUBLE PRECISION,
  raw_json JSONB NOT NULL DEFAULT '{}',
  PRIMARY KEY (project_schema, classification_key)
);
CREATE INDEX IF NOT EXISTS idx_obs_class_target_time
  ON public.observatory_classifications (project_schema, target_key, classified_at ASC);
