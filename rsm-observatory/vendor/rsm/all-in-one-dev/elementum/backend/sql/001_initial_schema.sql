-- ========================================
-- ENUMS
-- ========================================
CREATE TYPE source_type AS ENUM ('INTERNAL', 'EXTERNAL', 'IMPORTED');
CREATE TYPE elementum_type AS ENUM ('META', 'STRUCTURAL', 'COMPOSITE');
CREATE TYPE permission AS ENUM ('READ', 'WRITE', 'DELETE', 'ADMIN');
CREATE TYPE predicate_type AS ENUM ('CONDITION', 'VALIDATION', 'TRIGGER');
CREATE TYPE comparison_operator AS ENUM ('EQUALS', 'NOT_EQUALS', 'GREATER_THAN', 'LESS_THAN', 'CONTAINS', 'NOT_CONTAINS');
CREATE TYPE logic_operator AS ENUM ('AND', 'OR', 'NOT');
CREATE TYPE dependency_type AS ENUM ('DIRECT', 'INVERSE', 'BIDIRECTIONAL');
CREATE TYPE propagation_type AS ENUM ('CASCADE', 'RESTRICT', 'SET_NULL', 'NONE');
CREATE TYPE instance_status AS ENUM ('DRAFT', 'ACTIVE', 'ARCHIVED', 'DELETED');
CREATE TYPE cyclo_status AS ENUM ('PENDING', 'IN_PROGRESS', 'COMPLETED', 'FAILED', 'CANCELLED');
CREATE TYPE praxis_nature AS ENUM ('TRANSFORM', 'VALIDATE', 'NOTIFY', 'INTEGRATE');

-- ========================================
-- TABLE 1: SOURCE
-- ========================================
CREATE TABLE source (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(255) UNIQUE NOT NULL,
    type source_type NOT NULL,
    verification_method VARCHAR(255) NOT NULL,
    last_verified TIMESTAMP
);

-- ========================================
-- TABLE 2: ELEMENTUM (Core Data Model)
-- ========================================
CREATE TABLE elementum (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    type elementum_type NOT NULL,
    code VARCHAR(255),
    name VARCHAR(255) NOT NULL,
    description TEXT NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
    source_id UUID NOT NULL REFERENCES source(id),
    is_instantiable BOOLEAN NOT NULL DEFAULT TRUE,
    instance_schema JSONB,
    version INT NOT NULL DEFAULT 1,
    UNIQUE (code, source_id)
);

-- ========================================
-- TABLE 3: PROPERTY (Defines Data Fields for Elementum)
-- ========================================
CREATE TABLE property (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    elementum_id UUID NOT NULL REFERENCES elementum(id) ON DELETE CASCADE,
    key VARCHAR(255) NOT NULL,
    value_type VARCHAR(20) NOT NULL CHECK (value_type IN ('STRING', 'INTEGER', 'FLOAT', 'BOOLEAN', 'DATE', 'ARRAY')),
    sub_type VARCHAR(20) CHECK (sub_type IN ('STRING', 'INTEGER', 'FLOAT', 'BOOLEAN', 'DATE', NULL)),
    validation_rules JSONB,
    required BOOLEAN NOT NULL DEFAULT FALSE,
    UNIQUE (elementum_id, key)
);

-- ========================================
-- TABLE 4: ROLE & ACCESS CONTROL
-- ========================================
CREATE TABLE role (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(255) UNIQUE NOT NULL,
    description TEXT NOT NULL
);

CREATE TABLE access_grant (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    elementum_id UUID NOT NULL REFERENCES elementum(id) ON DELETE CASCADE,
    role_id UUID NOT NULL REFERENCES role(id) ON DELETE CASCADE,
    permission permission NOT NULL,
    UNIQUE (elementum_id, role_id, permission)
);

-- ========================================
-- TABLE 5: USER MANAGEMENT
-- ========================================
CREATE TABLE system_user (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    is_admin BOOLEAN NOT NULL DEFAULT FALSE,
    ui_preferences JSONB NOT NULL DEFAULT '{}',
    access_grants UUID[] NOT NULL DEFAULT '{}'
);

-- ========================================
-- TABLE 6: PREDICATE & VALIDATION (Defines Execution Conditions)
-- ========================================
CREATE TABLE predicate (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    type predicate_type NOT NULL,
    operator comparison_operator,
    left_operand VARCHAR(255),
    right_operand VARCHAR(255),
    logic_operator logic_operator
);

CREATE TABLE validation (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    elementum_id UUID NOT NULL REFERENCES elementum(id) ON DELETE CASCADE,
    predicate_id UUID NOT NULL REFERENCES predicate(id) ON DELETE CASCADE,
    error_message TEXT NOT NULL,
    priority INTEGER NOT NULL
);

-- ========================================
-- TABLE 7: DEPENDENCY MANAGEMENT
-- ========================================
CREATE TABLE dependency (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    antecedent_id UUID NOT NULL REFERENCES elementum(id) ON DELETE CASCADE,
    dependent_id UUID NOT NULL REFERENCES elementum(id) ON DELETE CASCADE,
    type dependency_type NOT NULL,
    propagation propagation_type NOT NULL,
    UNIQUE (antecedent_id, dependent_id),
    CONSTRAINT enforce_propagation CHECK (
        (type = 'DIRECT' AND propagation IN ('CASCADE', 'RESTRICT', 'SET_NULL')) OR
        (type = 'INVERSE' AND propagation IN ('NONE', 'RESTRICT')) OR
        (type = 'BIDIRECTIONAL' AND propagation IN ('CASCADE', 'RESTRICT'))
    )
);

-- ========================================
-- TABLE 8: INSTANCE MANAGEMENT (Tracks Runtime Data)
-- ========================================
CREATE TABLE elementum_instance (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    elementum_id UUID NOT NULL REFERENCES elementum(id) ON DELETE CASCADE,
    status instance_status NOT NULL DEFAULT 'DRAFT',
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
    parent_instance_id UUID REFERENCES elementum_instance(id) ON DELETE SET NULL,
    CONSTRAINT temporal_sanity CHECK (updated_at >= created_at)
);

CREATE TABLE property_instance (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    instance_id UUID NOT NULL REFERENCES elementum_instance(id) ON DELETE CASCADE,
    property_id UUID NOT NULL REFERENCES property(id) ON DELETE CASCADE,
    value_string TEXT,
    value_int INTEGER,
    value_float DOUBLE PRECISION,
    value_bool BOOLEAN,
    value_date TIMESTAMP,
    value_json JSONB,
    UNIQUE (instance_id, property_id)
);

-- ========================================
-- TABLE 8.5: INSTANCE DEPENDENCY (Explicit Instance Links)
-- ========================================
CREATE TABLE instance_dependency (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- The instance that is being depended upon (the parent/provider)
    antecedent_instance_id UUID NOT NULL
        REFERENCES elementum_instance(id) ON DELETE CASCADE,
        -- If the antecedent instance is deleted, this specific dependency link becomes invalid, so cascade the delete.
        -- RESTRICT logic will be handled by the trigger *before* this cascade happens.

    -- The instance that depends on the antecedent (the child/consumer)
    dependent_instance_id UUID NOT NULL
        REFERENCES elementum_instance(id) ON DELETE CASCADE,
        -- If the dependent instance is deleted, the record of its dependency is no longer relevant.

    -- Optional but recommended: Link to the dependency rule defining this relationship type
    dependency_rule_id UUID NULL
        REFERENCES dependency(id) ON DELETE SET NULL,
        -- If the underlying dependency *rule* is deleted, set this FK to NULL.
        -- The instance link might still be relevant even if the formal rule is removed.

    created_at TIMESTAMP NOT NULL DEFAULT NOW(),

    -- Prevent creating the exact same dependency link multiple times
    UNIQUE (antecedent_instance_id, dependent_instance_id, dependency_rule_id)
);

COMMENT ON TABLE instance_dependency IS 'Explicitly tracks dependency relationships between specific Elementum instances.';
COMMENT ON COLUMN instance_dependency.antecedent_instance_id IS 'The ID of the instance that is depended upon.';
COMMENT ON COLUMN instance_dependency.dependent_instance_id IS 'The ID of the instance that depends on the antecedent.';
COMMENT ON COLUMN instance_dependency.dependency_rule_id IS 'The ID of the rule in the dependency table that defines this relationship type.';

-- Add indexes for faster lookups
CREATE INDEX idx_instance_dependency_antecedent ON instance_dependency (antecedent_instance_id);
CREATE INDEX idx_instance_dependency_dependent ON instance_dependency (dependent_instance_id);
CREATE INDEX idx_instance_dependency_rule ON instance_dependency (dependency_rule_id);

-- ========================================
-- TABLE 9: WORKFLOW EXECUTION (Full Praxis Integration)
-- ========================================
CREATE TABLE cyclo (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(255) NOT NULL,
    status cyclo_status NOT NULL DEFAULT 'PENDING'
);

CREATE TABLE praxis (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(255) NOT NULL,
    nature praxis_nature NOT NULL,
    threshold TIMESTAMP,
    source_elementum_id UUID REFERENCES elementum(id) ON DELETE CASCADE,
    target_elementum_id UUID REFERENCES elementum(id) ON DELETE CASCADE
);

CREATE TABLE praxis_property_mapping (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    praxis_id UUID NOT NULL REFERENCES praxis(id) ON DELETE CASCADE,
    source_property_id UUID NOT NULL REFERENCES property(id) ON DELETE CASCADE,
    target_property_id UUID NOT NULL REFERENCES property(id) ON DELETE CASCADE,
    transformation_logic JSONB,
    UNIQUE (praxis_id, source_property_id, target_property_id)
);

CREATE TABLE praxis_instance (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    praxis_id UUID NOT NULL REFERENCES praxis(id) ON DELETE CASCADE,
    source_instance_id UUID NOT NULL REFERENCES elementum_instance(id) ON DELETE CASCADE,
    target_instance_id UUID NOT NULL REFERENCES elementum_instance(id) ON DELETE CASCADE,
    status cyclo_status DEFAULT 'PENDING',
    started_at TIMESTAMP DEFAULT NOW(),
    finished_at TIMESTAMP,
    CONSTRAINT valid_property_mapping CHECK (
        EXISTS (
            SELECT 1 FROM praxis_property_mapping ppm
            WHERE ppm.praxis_id = praxis_id
        )
    )
);

CREATE TABLE execution_log (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    instance_id UUID NOT NULL REFERENCES praxis_instance(id) ON DELETE CASCADE,
    status VARCHAR(20) NOT NULL,
    timestamp TIMESTAMP DEFAULT NOW(),
    details TEXT
);

CREATE TABLE cyclo_praxis (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    cyclo_id UUID REFERENCES cyclo(id) ON DELETE CASCADE,
    praxis_id UUID NOT NULL REFERENCES praxis(id) ON DELETE CASCADE,
    sequence INT NOT NULL,
    UNIQUE (cyclo_id, praxis_id)
);

-- ========================================
-- TABLE 10: SYSTEM EVENTS & INTEGRATION
-- ========================================
CREATE TABLE system_event (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    type VARCHAR(50) NOT NULL CHECK (type IN ('SCHEDULED', 'TRIGGER', 'MANUAL')),
    payload JSONB NOT NULL,
    processed BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP DEFAULT NOW(),
    processed_at TIMESTAMP
);

CREATE INDEX system_event_unprocessed_idx 
    ON system_event (type) 
    WHERE processed = false;

CREATE UNIQUE INDEX unique_pending_events 
    ON system_event (type, md5(payload::text))
    WHERE processed = false;

CREATE TABLE webhook (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    elementum_id UUID NOT NULL REFERENCES elementum(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    event_types TEXT[] NOT NULL,
    secret_token TEXT,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    last_fired TIMESTAMP
);

-- Add updated_at trigger function
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$ language 'plpgsql';

-- Add triggers for updated_at
CREATE TRIGGER update_elementum_updated_at
    BEFORE UPDATE ON elementum
    FOR EACH ROW
    EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_elementum_instance_updated_at
    BEFORE UPDATE ON elementum_instance
    FOR EACH ROW
    EXECUTE FUNCTION update_updated_at_column(); 