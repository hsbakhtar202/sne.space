-- Migration 002: Non-Bypassable FINALIZED Immutability Triggers (Amendment C),
-- Receiving-Side Idempotency Receipt Table (Amendment D), and Composite Uniqueness Guard

CREATE OR REPLACE FUNCTION public.install_observatory_project_guards(target_schema TEXT)
RETURNS VOID
LANGUAGE plpgsql
AS $$
DECLARE
  s TEXT := quote_ident(target_schema);
BEGIN
  -- 1. Receiving-Side Idempotency Table (Amendment D)
  EXECUTE format($sql$
    CREATE TABLE IF NOT EXISTS %s.delivery_receipt (
      source_id TEXT NOT NULL,
      delivery_idempotency_key TEXT NOT NULL,
      attempt_key TEXT NOT NULL,
      capture_record_id UUID,
      item_count INTEGER NOT NULL DEFAULT 0,
      committed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (source_id, delivery_idempotency_key)
    );
  $sql$, s);

  -- 2. Composite Uniqueness Guard
  EXECUTE format($sql$
    CREATE TABLE IF NOT EXISTS %s.composite_uniqueness_guard (
      scope TEXT NOT NULL,
      composite_key TEXT NOT NULL,
      instance_id UUID NOT NULL REFERENCES %s.elementum_instance(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (scope, composite_key)
    );
  $sql$, s, s);

  -- 3. Helper checking whether an elementum_instance is FINALIZED
  EXECUTE format($sql$
    CREATE OR REPLACE FUNCTION %s.is_instance_finalized(p_instance_id UUID)
    RETURNS BOOLEAN
    LANGUAGE sql
    STABLE
    AS $fn$
      SELECT EXISTS (
        SELECT 1
        FROM %s.property_instance pi
        JOIN %s.property p ON p.id = pi.property_id
        WHERE pi.instance_id = p_instance_id
          AND p.key = 'status'
          AND pi.value_string = 'FINALIZED'
      );
    $fn$;
  $sql$, s, s, s);

  -- 4. Guard on elementum_instance (blocks UPDATE and DELETE on FINALIZED instances)
  EXECUTE format($sql$
    CREATE OR REPLACE FUNCTION %s.guard_finalized_elementum_instance()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    AS $fn$
    BEGIN
      IF %s.is_instance_finalized(OLD.id) THEN
        RAISE EXCEPTION 'IMMUTABLE_FINALIZED_RECORD: instance %% cannot be mutated or deleted', OLD.id
          USING ERRCODE = 'P0001';
      END IF;
      IF TG_OP = 'DELETE' THEN
        RETURN OLD;
      END IF;
      RETURN NEW;
    END;
    $fn$;

    DROP TRIGGER IF EXISTS trg_guard_finalized_elementum_instance ON %s.elementum_instance;
    CREATE TRIGGER trg_guard_finalized_elementum_instance
      BEFORE UPDATE OR DELETE ON %s.elementum_instance
      FOR EACH ROW
      EXECUTE FUNCTION %s.guard_finalized_elementum_instance();
  $sql$, s, s, s, s, s);

  -- 5. Guard on property_instance (blocks INSERT/UPDATE/DELETE once instance is FINALIZED)
  EXECUTE format($sql$
    CREATE OR REPLACE FUNCTION %s.guard_finalized_property_instance()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    AS $fn$
    DECLARE
      v_id UUID;
    BEGIN
      v_id := CASE WHEN TG_OP = 'INSERT' THEN NEW.instance_id ELSE OLD.instance_id END;
      IF %s.is_instance_finalized(v_id) THEN
        RAISE EXCEPTION 'IMMUTABLE_FINALIZED_RECORD: properties of finalized instance %% cannot be mutated', v_id
          USING ERRCODE = 'P0001';
      END IF;
      IF TG_OP = 'DELETE' THEN
        RETURN OLD;
      END IF;
      RETURN NEW;
    END;
    $fn$;

    DROP TRIGGER IF EXISTS trg_guard_finalized_property_instance ON %s.property_instance;
    CREATE TRIGGER trg_guard_finalized_property_instance
      BEFORE INSERT OR UPDATE OR DELETE ON %s.property_instance
      FOR EACH ROW
      EXECUTE FUNCTION %s.guard_finalized_property_instance();
  $sql$, s, s, s, s, s);

  -- 6. Guard on instance_dependency
  EXECUTE format($sql$
    CREATE OR REPLACE FUNCTION %s.guard_finalized_instance_dependency()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    AS $fn$
    BEGIN
      IF TG_OP = 'INSERT' THEN
        IF %s.is_instance_finalized(NEW.dependent_instance_id) THEN
          RAISE EXCEPTION 'IMMUTABLE_FINALIZED_RECORD: dependencies of finalized instance %% cannot be added', NEW.dependent_instance_id
            USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
      ELSIF TG_OP = 'UPDATE' THEN
        IF %s.is_instance_finalized(OLD.dependent_instance_id)
           OR %s.is_instance_finalized(NEW.dependent_instance_id)
           OR %s.is_instance_finalized(OLD.antecedent_instance_id) THEN
          RAISE EXCEPTION 'IMMUTABLE_FINALIZED_RECORD: dependency link involving finalized instance cannot be updated'
            USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
      ELSIF TG_OP = 'DELETE' THEN
        IF %s.is_instance_finalized(OLD.dependent_instance_id)
           OR %s.is_instance_finalized(OLD.antecedent_instance_id) THEN
          RAISE EXCEPTION 'IMMUTABLE_FINALIZED_RECORD: dependency link involving finalized instance cannot be deleted'
            USING ERRCODE = 'P0001';
        END IF;
        RETURN OLD;
      END IF;
      RETURN NULL;
    END;
    $fn$;

    DROP TRIGGER IF EXISTS trg_guard_finalized_instance_dependency ON %s.instance_dependency;
    CREATE TRIGGER trg_guard_finalized_instance_dependency
      BEFORE INSERT OR UPDATE OR DELETE ON %s.instance_dependency
      FOR EACH ROW
      EXECUTE FUNCTION %s.guard_finalized_instance_dependency();
  $sql$, s, s, s, s, s, s, s, s, s, s);
END;
$$;
