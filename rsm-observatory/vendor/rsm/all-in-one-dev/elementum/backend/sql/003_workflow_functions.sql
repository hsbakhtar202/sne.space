-- Function to add a praxis to a workflow
CREATE OR REPLACE FUNCTION add_praxis_to_workflow(workflow_id UUID, praxis_id UUID)
RETURNS UUID AS $$
DECLARE
    next_sequence INT;
    result UUID;
BEGIN
    -- Get next sequence number
    SELECT COALESCE(MAX(sequence), 0) + 1
    INTO next_sequence
    FROM cyclo_praxis
    WHERE cyclo_id = workflow_id;

    -- Insert new step
    INSERT INTO cyclo_praxis (cyclo_id, praxis_id, sequence)
    VALUES (workflow_id, praxis_id, next_sequence)
    RETURNING id INTO result;

    RETURN result;
END;
$$ LANGUAGE plpgsql;

-- Function to execute a workflow
CREATE OR REPLACE FUNCTION execute_workflow(workflow_id UUID)
RETURNS BOOLEAN AS $$
DECLARE
    step RECORD;
    praxis_instance_id UUID;
    source_instance_id UUID;
    target_instance_id UUID;
BEGIN
    -- Update workflow status
    UPDATE cyclo
    SET status = 'RUNNING'
    WHERE id = workflow_id;

    -- Execute each step in sequence
    FOR step IN 
        SELECT cp.*, p.*
        FROM cyclo_praxis cp
        JOIN praxis p ON p.id = cp.praxis_id
        WHERE cp.cyclo_id = workflow_id
        ORDER BY cp.sequence
    LOOP
        -- Create praxis instance
        INSERT INTO praxis_instance 
            (praxis_id, source_instance_id, target_instance_id, status)
        VALUES 
            (step.praxis_id, source_instance_id, target_instance_id, 'RUNNING')
        RETURNING id INTO praxis_instance_id;

        -- Log execution start
        INSERT INTO execution_log 
            (instance_id, status, details)
        VALUES 
            (praxis_instance_id, 'STARTED', format('Executing step %s', step.sequence));

        -- Execute praxis based on nature
        CASE step.nature
            WHEN 'TRANSFORM' THEN
                PERFORM execute_transformation(praxis_instance_id);
            WHEN 'VALIDATE' THEN
                PERFORM execute_validation(praxis_instance_id);
            WHEN 'NOTIFY' THEN
                PERFORM execute_notification(praxis_instance_id);
        END CASE;

        -- Update instance status
        UPDATE praxis_instance
        SET status = 'COMPLETED',
            finished_at = NOW()
        WHERE id = praxis_instance_id;

        -- Log execution completion
        INSERT INTO execution_log 
            (instance_id, status, details)
        VALUES 
            (praxis_instance_id, 'COMPLETED', 'Step completed successfully');
    END LOOP;

    -- Update workflow status
    UPDATE cyclo
    SET status = 'COMPLETED'
    WHERE id = workflow_id;

    RETURN TRUE;

EXCEPTION WHEN OTHERS THEN
    -- Log error
    IF praxis_instance_id IS NOT NULL THEN
        INSERT INTO execution_log 
            (instance_id, status, details)
        VALUES 
            (praxis_instance_id, 'FAILED', SQLERRM);

        UPDATE praxis_instance
        SET status = 'FAILED',
            finished_at = NOW()
        WHERE id = praxis_instance_id;
    END IF;

    -- Update workflow status
    UPDATE cyclo
    SET status = 'FAILED'
    WHERE id = workflow_id;

    RETURN FALSE;
END;
$$ LANGUAGE plpgsql;

-- Function to execute a transformation
CREATE OR REPLACE FUNCTION execute_transformation(instance_id UUID)
RETURNS VOID AS $$
DECLARE
    mapping RECORD;
    source_value TEXT;
BEGIN
    FOR mapping IN 
        SELECT ppm.*, p.value_type
        FROM praxis_instance pi
        JOIN praxis_property_mapping ppm ON ppm.praxis_id = pi.praxis_id
        JOIN property p ON p.id = ppm.target_property_id
        WHERE pi.id = instance_id
    LOOP
        -- Get source value based on type
        EXECUTE format('
            SELECT value_%s 
            FROM property_instance 
            WHERE instance_id = $1 
            AND property_id = $2',
            mapping.value_type)
        INTO source_value
        USING instance_id, mapping.source_property_id;

        -- Apply transformation if defined
        IF mapping.transformation_logic IS NOT NULL THEN
            source_value := apply_transformation(
                source_value,
                mapping.transformation_logic
            );
        END IF;

        -- Set target value
        EXECUTE format('
            INSERT INTO property_instance 
                (instance_id, property_id, value_%s)
            VALUES 
                ($1, $2, $3)',
            mapping.value_type)
        USING instance_id, mapping.target_property_id, source_value;
    END LOOP;
END;
$$ LANGUAGE plpgsql;

-- Function to execute validation
CREATE OR REPLACE FUNCTION execute_validation(instance_id UUID)
RETURNS VOID AS $$
DECLARE
    validation_result RECORD;
BEGIN
    FOR validation_result IN
        SELECT v.*, p.*
        FROM praxis_instance pi
        JOIN elementum e ON e.id = pi.source_instance_id
        JOIN validation v ON v.elementum_id = e.id
        JOIN predicate p ON p.id = v.predicate_id
        WHERE pi.id = instance_id
        ORDER BY v.priority
    LOOP
        -- Evaluate predicate
        IF NOT evaluate_predicate(
            validation_result.type,
            validation_result.operator,
            validation_result.left_operand,
            validation_result.right_operand,
            validation_result.logic_operator
        ) THEN
            RAISE EXCEPTION '%', validation_result.error_message;
        END IF;
    END LOOP;
END;
$$ LANGUAGE plpgsql;

-- Function to execute notification
CREATE OR REPLACE FUNCTION execute_notification(instance_id UUID)
RETURNS VOID AS $$
DECLARE
    webhook_record RECORD;
BEGIN
    FOR webhook_record IN
        SELECT w.*
        FROM praxis_instance pi
        JOIN webhook w ON w.elementum_id = pi.source_instance_id
        WHERE pi.id = instance_id
        AND w.is_active = TRUE
    LOOP
        -- Insert event for webhook processing
        INSERT INTO system_event
            (type, payload)
        VALUES
            ('TRIGGER', jsonb_build_object(
                'webhook_id', webhook_record.id,
                'instance_id', instance_id,
                'url', webhook_record.url,
                'secret_token', webhook_record.secret_token
            ));

        -- Update webhook last fired timestamp
        UPDATE webhook
        SET last_fired = NOW()
        WHERE id = webhook_record.id;
    END LOOP;
END;
$$ LANGUAGE plpgsql; 