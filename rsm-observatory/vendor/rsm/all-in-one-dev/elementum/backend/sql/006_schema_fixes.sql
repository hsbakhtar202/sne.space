-- Add created_at to cyclo
ALTER TABLE cyclo ADD COLUMN created_at TIMESTAMP NOT NULL DEFAULT NOW();

-- Fix praxis_instance check constraint by moving it to a trigger
DROP TABLE IF EXISTS execution_log;
DROP TABLE IF EXISTS praxis_instance;

CREATE TABLE praxis_instance (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    praxis_id UUID NOT NULL REFERENCES praxis(id) ON DELETE CASCADE,
    source_instance_id UUID NOT NULL REFERENCES elementum_instance(id) ON DELETE CASCADE,
    target_instance_id UUID NOT NULL REFERENCES elementum_instance(id) ON DELETE CASCADE,
    status cyclo_status DEFAULT 'PENDING',
    started_at TIMESTAMP DEFAULT NOW(),
    finished_at TIMESTAMP
);

-- Create trigger function to check property mapping
CREATE OR REPLACE FUNCTION check_praxis_property_mapping()
RETURNS TRIGGER AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM praxis_property_mapping ppm
        WHERE ppm.praxis_id = NEW.praxis_id
    ) THEN
        RAISE EXCEPTION 'Praxis must have at least one property mapping';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER ensure_property_mapping
    BEFORE INSERT OR UPDATE ON praxis_instance
    FOR EACH ROW
    EXECUTE FUNCTION check_praxis_property_mapping();

-- Recreate execution_log
CREATE TABLE execution_log (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    instance_id UUID NOT NULL REFERENCES praxis_instance(id) ON DELETE CASCADE,
    status VARCHAR(20) NOT NULL,
    timestamp TIMESTAMP DEFAULT NOW(),
    details TEXT
); 