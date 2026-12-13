-- Function to evaluate a predicate
CREATE OR REPLACE FUNCTION evaluate_predicate(
    p_type predicate_type,
    p_operator comparison_operator,
    p_left_operand VARCHAR,
    p_right_operand VARCHAR,
    p_logic_operator logic_operator
) RETURNS BOOLEAN AS $$
DECLARE
    left_value TEXT;
    right_value TEXT;
BEGIN
    -- Handle different predicate types
    CASE p_type
        WHEN 'COMPARISON' THEN
            -- Get actual values for comparison
            EXECUTE format('SELECT %s::text', p_left_operand) INTO left_value;
            EXECUTE format('SELECT %s::text', p_right_operand) INTO right_value;

            -- Perform comparison based on operator
            RETURN CASE p_operator
                WHEN 'EQ' THEN left_value = right_value
                WHEN 'NEQ' THEN left_value != right_value
                WHEN 'GT' THEN left_value::numeric > right_value::numeric
                WHEN 'GTE' THEN left_value::numeric >= right_value::numeric
                WHEN 'LT' THEN left_value::numeric < right_value::numeric
                WHEN 'LTE' THEN left_value::numeric <= right_value::numeric
                WHEN 'LIKE' THEN left_value LIKE right_value
                WHEN 'ILIKE' THEN left_value ILIKE right_value
                WHEN 'IN' THEN left_value = ANY(string_to_array(right_value, ','))
                ELSE FALSE
            END;

        WHEN 'LOGICAL' THEN
            -- Handle logical operations (AND, OR, NOT)
            RETURN CASE p_logic_operator
                WHEN 'AND' THEN 
                    evaluate_predicate('COMPARISON', p_operator, p_left_operand, NULL, NULL) AND
                    evaluate_predicate('COMPARISON', p_operator, p_right_operand, NULL, NULL)
                WHEN 'OR' THEN 
                    evaluate_predicate('COMPARISON', p_operator, p_left_operand, NULL, NULL) OR
                    evaluate_predicate('COMPARISON', p_operator, p_right_operand, NULL, NULL)
                WHEN 'NOT' THEN 
                    NOT evaluate_predicate('COMPARISON', p_operator, p_left_operand, NULL, NULL)
                ELSE FALSE
            END;

        WHEN 'EXISTENCE' THEN
            -- Check if a value exists
            EXECUTE format('
                SELECT EXISTS(
                    SELECT 1
                    FROM %s
                    WHERE %s
                )',
                p_left_operand,
                p_right_operand
            ) INTO left_value;
            RETURN left_value::boolean;

        ELSE
            RETURN FALSE;
    END CASE;
END;
$$ LANGUAGE plpgsql;

-- Function to add a predicate to a validation rule
CREATE OR REPLACE FUNCTION add_predicate_to_validation(
    validation_id UUID,
    predicate_id UUID
) RETURNS VOID AS $$
BEGIN
    UPDATE validation
    SET predicate_id = predicate_id
    WHERE id = validation_id;
END;
$$ LANGUAGE plpgsql;

-- Function to validate an elementum instance
CREATE OR REPLACE FUNCTION validate_elementum_instance(instance_id UUID)
RETURNS TABLE(is_valid BOOLEAN, error_messages TEXT[]) AS $$
DECLARE
    validation_record RECORD;
    error_list TEXT[] := '{}';
    instance_valid BOOLEAN := TRUE;
BEGIN
    -- Check all validation rules for the elementum
    FOR validation_record IN
        SELECT v.*, p.*
        FROM elementum_instance ei
        JOIN elementum e ON e.id = ei.elementum_id
        JOIN validation v ON v.elementum_id = e.id
        JOIN predicate p ON p.id = v.predicate_id
        WHERE ei.id = instance_id
        ORDER BY v.priority
    LOOP
        -- Evaluate each predicate
        IF NOT evaluate_predicate(
            validation_record.type,
            validation_record.operator,
            validation_record.left_operand,
            validation_record.right_operand,
            validation_record.logic_operator
        ) THEN
            instance_valid := FALSE;
            error_list := array_append(error_list, validation_record.error_message);
        END IF;
    END LOOP;

    RETURN QUERY SELECT instance_valid, error_list;
END;
$$ LANGUAGE plpgsql;

-- Function to validate property values
CREATE OR REPLACE FUNCTION validate_property_value(
    property_id UUID,
    value_text TEXT
) RETURNS TABLE(is_valid BOOLEAN, error_message TEXT) AS $$
DECLARE
    prop_record RECORD;
BEGIN
    -- Get property definition
    SELECT p.*, e.name as elementum_name
    INTO prop_record
    FROM property p
    JOIN elementum e ON e.id = p.elementum_id
    WHERE p.id = property_id;

    -- Check required constraint
    IF prop_record.required AND (value_text IS NULL OR value_text = '') THEN
        RETURN QUERY SELECT FALSE::boolean, 
            format('%s.%s is required', prop_record.elementum_name, prop_record.key);
        RETURN;
    END IF;

    -- Check value type constraints
    CASE prop_record.value_type
        WHEN 'INTEGER' THEN
            IF NOT value_text ~ '^\d+$' THEN
                RETURN QUERY SELECT FALSE::boolean, 
                    format('%s.%s must be an integer', prop_record.elementum_name, prop_record.key);
                RETURN;
            END IF;

        WHEN 'FLOAT' THEN
            IF NOT value_text ~ '^\d*\.?\d+$' THEN
                RETURN QUERY SELECT FALSE::boolean, 
                    format('%s.%s must be a number', prop_record.elementum_name, prop_record.key);
                RETURN;
            END IF;

        WHEN 'BOOLEAN' THEN
            IF NOT value_text ~ '^(true|false)$' THEN
                RETURN QUERY SELECT FALSE::boolean, 
                    format('%s.%s must be true or false', prop_record.elementum_name, prop_record.key);
                RETURN;
            END IF;

        WHEN 'DATE' THEN
            IF NOT value_text ~ '^\d{4}-\d{2}-\d{2}' THEN
                RETURN QUERY SELECT FALSE::boolean, 
                    format('%s.%s must be a valid date', prop_record.elementum_name, prop_record.key);
                RETURN;
            END IF;

        WHEN 'ARRAY' THEN
            IF NOT value_text ~ '^\[.*\]$' THEN
                RETURN QUERY SELECT FALSE::boolean, 
                    format('%s.%s must be an array', prop_record.elementum_name, prop_record.key);
                RETURN;
            END IF;
    END CASE;

    -- Check custom validation rules if defined
    IF prop_record.validation_rules IS NOT NULL THEN
        -- Apply custom validation rules
        -- This could involve parsing the JSONB validation_rules
        -- and applying each rule in sequence
    END IF;

    RETURN QUERY SELECT TRUE::boolean, NULL::text;
END;
$$ LANGUAGE plpgsql; 