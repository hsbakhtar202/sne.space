-- Drop trigger first
DROP TRIGGER IF EXISTS enforce_dependencies ON elementum_instance;

-- Drop existing functions
DROP FUNCTION IF EXISTS enforce_dependency_rules();
DROP FUNCTION IF EXISTS validate_dependency_propagation(uuid, character varying);
DROP FUNCTION IF EXISTS handle_dependency_cascade(uuid, character varying);
-- Keep DROP FUNCTION IF EXISTS get_dependency_graph(...); -- If needed elsewhere
-- Keep DROP FUNCTION IF EXISTS create_dependency(...); -- If needed elsewhere

-- Recreate Functions with corrections --

-- Function to validate dependency propagation (Corrected for RESTRICT)
CREATE OR REPLACE FUNCTION validate_dependency_propagation(
    p_instance_id_being_deleted UUID, -- Renamed for clarity (this is OLD.id)
    p_operation VARCHAR
) RETURNS TABLE(
    is_valid BOOLEAN,
    blocking_dependencies TEXT[] -- List of dependent instances blocking deletion
) AS $$
DECLARE
    v_blocking_deps TEXT[] := '{}';
    v_is_valid_op BOOLEAN := TRUE;
BEGIN
    -- Only perform check for DELETE operation on RESTRICT dependencies
    IF p_operation = 'DELETE' THEN
        SELECT
            COALESCE(ARRAY_AGG(idp.dependent_instance_id::text), '{}'), -- Aggregate IDs of blocking dependent instances
            FALSE -- Set validity to FALSE if any blocking dependencies are found
        INTO
            v_blocking_deps,
            v_is_valid_op
        FROM dependency d
        -- Find dependency rules where the instance being deleted is the ANTECEDENT
        -- JOIN elementum ante_elem ON d.antecedent_id = ante_elem.id -- Not needed for logic, but good for clarity if debugging
        -- JOIN elementum dep_elem ON d.dependent_id = dep_elem.id   -- Not needed for logic
        -- Find actual links in instance_dependency table
        JOIN instance_dependency idp ON d.id = idp.dependency_rule_id -- Match the rule
            AND idp.antecedent_instance_id = p_instance_id_being_deleted -- Match the instance being deleted
        WHERE
            d.propagation = 'RESTRICT' -- Only check for RESTRICT rules
            AND d.antecedent_id = (SELECT elementum_id FROM elementum_instance WHERE id = p_instance_id_being_deleted); -- Ensure the dependency rule matches the type being deleted

    END IF; -- End check for DELETE operation

    RETURN QUERY SELECT v_is_valid_op, v_blocking_deps;
END;
$$ LANGUAGE plpgsql;

-- Function to handle cascading operations (Placeholder - Review if needed)
CREATE OR REPLACE FUNCTION handle_dependency_cascade(
    instance_id UUID, -- Should be OLD.id for DELETE
    operation VARCHAR
) RETURNS VOID AS $$
BEGIN
    RAISE NOTICE 'handle_dependency_cascade called for instance %, operation %', instance_id, operation;
    -- Current FK constraints with ON DELETE CASCADE should handle most cases.
    -- Add logic here if specific SET NULL or other cascade actions are needed
    -- on the instance_dependency table itself beyond standard FK behavior.
END;
$$ LANGUAGE plpgsql;

-- Trigger function to enforce dependency rules (Corrected)
CREATE OR REPLACE FUNCTION enforce_dependency_rules()
RETURNS TRIGGER AS $$
DECLARE
    validation_result RECORD;
    instance_id_to_check UUID;
BEGIN
    -- Use OLD record for DELETE/UPDATE, NEW for INSERT
    IF (TG_OP = 'DELETE') THEN
        instance_id_to_check := OLD.id;
    ELSIF (TG_OP = 'UPDATE') THEN
        instance_id_to_check := OLD.id;
    ELSE -- INSERT
        -- No check needed on INSERT
        RETURN NEW;
    END IF;

    -- Check if operation is allowed based on RESTRICT rules (only for DELETE/UPDATE)
    SELECT * FROM validate_dependency_propagation(
        instance_id_to_check,
        TG_OP
    ) INTO validation_result;

    IF NOT validation_result.is_valid THEN
        RAISE EXCEPTION 'Operation on instance % blocked by RESTRICT dependencies: % ',
            instance_id_to_check,
            array_to_string(validation_result.blocking_dependencies, ', ');
    END IF;

    -- Handle cascading operations (if needed beyond FKs)
    -- PERFORM handle_dependency_cascade(instance_id_to_check, TG_OP);

    -- Return appropriate record
    IF (TG_OP = 'DELETE') THEN
        RETURN OLD;
    ELSIF (TG_OP = 'UPDATE') THEN
     RETURN NEW; -- Or OLD if update shouldn't change the row being returned by trigger
    END IF;
    -- Should not be reached for DELETE/UPDATE due to checks above
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Recreate trigger using the new function
CREATE TRIGGER enforce_dependencies
    BEFORE UPDATE OR DELETE ON elementum_instance
    FOR EACH ROW
    EXECUTE FUNCTION enforce_dependency_rules();

-- Keep other functions like create_dependency and get_dependency_graph if they are defined in this file --

-- Function to create a dependency with validation (assuming it's here)
CREATE OR REPLACE FUNCTION create_dependency(
    antecedent_id UUID,
    dependent_id UUID,
    dep_type dependency_type,
    propagation propagation_type
) RETURNS UUID AS $$
DECLARE
    result UUID;
BEGIN
    -- Validate dependency type and propagation combination
    IF NOT (
        (dep_type = 'DIRECT' AND propagation IN ('CASCADE', 'RESTRICT', 'SET_NULL')) OR
        (dep_type = 'INVERSE' AND propagation IN ('NONE', 'RESTRICT')) OR
        (dep_type = 'BIDIRECTIONAL' AND propagation IN ('CASCADE', 'RESTRICT'))
    ) THEN
        RAISE EXCEPTION 'Invalid dependency type and propagation combination';
    END IF;

    -- Check for circular dependencies
    IF EXISTS (
        WITH RECURSIVE dependency_chain AS (
            SELECT d.antecedent_id, d.dependent_id, 1 as depth
            FROM dependency d
            WHERE d.dependent_id = antecedent_id
            UNION ALL
            SELECT d.antecedent_id, d.dependent_id, dc.depth + 1
            FROM dependency d
            JOIN dependency_chain dc ON d.dependent_id = dc.antecedent_id
            WHERE dc.depth < 100
        )
        SELECT 1
        FROM dependency_chain
        WHERE antecedent_id = dependent_id
    ) THEN
        RAISE EXCEPTION 'Circular dependency detected';
    END IF;

    INSERT INTO dependency (antecedent_id, dependent_id, type, propagation)
    VALUES (antecedent_id, dependent_id, dep_type, propagation)
    RETURNING id INTO result;

    IF dep_type = 'BIDIRECTIONAL' THEN
        INSERT INTO dependency (antecedent_id, dependent_id, type, propagation)
        VALUES (dependent_id, antecedent_id, dep_type, propagation);
    END IF;

    RETURN result;
END;
$$ LANGUAGE plpgsql;

-- Function to get dependency graph (assuming it's here)
CREATE OR REPLACE FUNCTION get_dependency_graph(root_id UUID, max_depth INT DEFAULT 5)
RETURNS TABLE(
    node_id UUID,
    node_type elementum_type,
    node_name VARCHAR(255),
    node_code VARCHAR(255),
    node_version INT,
    parent_id UUID,
    dependency_type dependency_type,
    propagation propagation_type,
    depth INT
) AS $$
BEGIN
    RETURN QUERY
    WITH RECURSIVE dependency_tree AS (
        SELECT
            e.id as node_id,
            e.type as node_type,
            e.name as node_name,
            e.code as node_code,
            e.version as node_version,
            NULL::UUID as parent_id,
            NULL::dependency_type as dependency_type,
            NULL::propagation_type as propagation_type,
            0 as depth
        FROM elementum e
        WHERE e.id = root_id
        UNION ALL
        SELECT
            e.id,
            e.type,
            e.name,
            e.code,
            e.version,
            dt.node_id,
            d.type,
            d.propagation,
            dt.depth + 1
        FROM dependency_tree dt
        JOIN dependency d ON d.antecedent_id = dt.node_id
        JOIN elementum e ON e.id = d.dependent_id
        WHERE dt.depth < max_depth
    )
    SELECT * FROM dependency_tree;
END;
$$ LANGUAGE plpgsql; 