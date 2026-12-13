-- Function to reorder workflow steps
CREATE OR REPLACE FUNCTION reorder_workflow_steps(
    step_id UUID,
    new_sequence INT
) RETURNS VOID AS $$
DECLARE
    workflow_id UUID;
    old_sequence INT;
BEGIN
    -- Get workflow ID and current sequence
    SELECT cyclo_id, sequence
    INTO workflow_id, old_sequence
    FROM cyclo_praxis
    WHERE id = step_id;

    -- Update sequences
    IF old_sequence < new_sequence THEN
        -- Moving down: update steps in between
        UPDATE cyclo_praxis
        SET sequence = sequence - 1
        WHERE cyclo_id = workflow_id
        AND sequence > old_sequence
        AND sequence <= new_sequence;
    ELSE
        -- Moving up: update steps in between
        UPDATE cyclo_praxis
        SET sequence = sequence + 1
        WHERE cyclo_id = workflow_id
        AND sequence >= new_sequence
        AND sequence < old_sequence;
    END IF;

    -- Update the moved step
    UPDATE cyclo_praxis
    SET sequence = new_sequence
    WHERE id = step_id;
END;
$$ LANGUAGE plpgsql;

-- Function to get form metadata
CREATE OR REPLACE FUNCTION get_form_metadata(table_name TEXT)
RETURNS JSONB AS $$
DECLARE
    result JSONB;
BEGIN
    -- Get table columns and their properties
    WITH columns AS (
        SELECT 
            a.attname as name,
            pg_catalog.format_type(a.atttypid, a.atttypmod) as type,
            NOT a.attnotnull as nullable,
            (SELECT pg_catalog.pg_get_expr(d.adbin, d.adrelid)
             FROM pg_catalog.pg_attrdef d
             WHERE d.adrelid = a.attrelid AND d.adnum = a.attnum) as default_value,
            col_description(a.attrelid, a.attnum) as description
        FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = table_name::regclass
        AND a.attnum > 0
        AND NOT a.attisdropped
    )
    SELECT jsonb_build_object(
        'table', table_name,
        'fields', (
            SELECT jsonb_agg(jsonb_build_object(
                'name', name,
                'type', type,
                'required', NOT nullable,
                'default', default_value,
                'description', description
            ))
            FROM columns
        )
    ) INTO result;

    -- Add validation rules from property table if applicable
    IF table_name = 'property' THEN
        result = result || jsonb_build_object(
            'validation_rules', (
                SELECT jsonb_object_agg(key, validation_rules)
                FROM property
                WHERE validation_rules IS NOT NULL
            )
        );
    END IF;

    RETURN result;
END;
$$ LANGUAGE plpgsql;

-- Function to get list metadata
CREATE OR REPLACE FUNCTION get_list_metadata(table_name TEXT)
RETURNS JSONB AS $$
DECLARE
    result JSONB;
BEGIN
    -- Get table columns for display
    WITH columns AS (
        SELECT 
            a.attname as name,
            pg_catalog.format_type(a.atttypid, a.atttypmod) as type,
            col_description(a.attrelid, a.attnum) as description
        FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = table_name::regclass
        AND a.attnum > 0
        AND NOT a.attisdropped
        AND a.attname NOT IN ('id', 'created_at', 'updated_at')
    )
    SELECT jsonb_build_object(
        'table', table_name,
        'columns', (
            SELECT jsonb_agg(jsonb_build_object(
                'name', name,
                'type', type,
                'description', description,
                'sortable', TRUE
            ))
            FROM columns
        ),
        'filters', (
            SELECT jsonb_agg(jsonb_build_object(
                'name', name,
                'type', type,
                'options', CASE
                    WHEN type LIKE '%enum%' THEN (
                        SELECT jsonb_agg(DISTINCT jsonb_build_object(
                            'value', value,
                            'label', value
                        ))
                        FROM (
                            SELECT DISTINCT value::text
                            FROM (
                                SELECT unnest(enum_range(NULL::text)) as value
                            ) e
                        ) v
                    )
                    ELSE NULL
                END
            ))
            FROM columns
            WHERE type LIKE '%enum%'
            OR name IN ('status', 'type', 'nature')
        )
    ) INTO result;

    RETURN result;
END;
$$ LANGUAGE plpgsql; 