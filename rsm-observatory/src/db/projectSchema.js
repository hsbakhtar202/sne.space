import crypto from 'node:crypto';

/**
 * Creates a canonical RSM project schema with all core L0/L1/L2 tables (including
 * cyclo_instance and praxis_instance), registers it in public.projects, and installs
 * non-bypassable FINALIZED immutability triggers + delivery_receipt + composite_uniqueness_guard.
 */
export async function createObservatoryProjectSchema(adminPool, { slug = 'sne_observatory', name = 'SNE Transient Observatory', projectId = crypto.randomUUID() } = {}) {
  const client = await adminPool.connect();
  try {
    await client.query('BEGIN');

    await client.query(
      `INSERT INTO public.developers (id, email, password_hash, name, api_key)
       VALUES ($1, 'system@sne.space', 'DISABLED', 'SNE Observatory System', $2)
       ON CONFLICT (email) DO NOTHING`,
      [crypto.randomUUID(), crypto.randomBytes(24).toString('hex')]
    );
    const existingDev = await client.query(
      "SELECT id FROM public.developers WHERE email = 'system@sne.space'"
    );
    const devId = existingDev.rows[0].id;

    const existingProj = await client.query(
      'SELECT id, slug FROM public.projects WHERE slug = $1',
      [slug]
    );
    const finalProjectId = existingProj.rows.length > 0 ? existingProj.rows[0].id : projectId;
    if (existingProj.rows.length === 0) {
      await client.query(
        `INSERT INTO public.projects (id, developer_id, name, slug)
         VALUES ($1, $2, $3, $4)`,
        [finalProjectId, devId, name || slug, slug]
      );
    }

    const schemaName = `project_${String(finalProjectId).replace(/-/g, '_')}`;

    await client.query(`CREATE SCHEMA IF NOT EXISTS "${schemaName}"`);
    await client.query(`SET LOCAL search_path TO "${schemaName}", public`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS source (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name VARCHAR(255) UNIQUE NOT NULL,
        type public.source_type NOT NULL,
        verification_method VARCHAR(255) NOT NULL,
        last_verified TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS elementum (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        type public.elementum_type NOT NULL,
        code VARCHAR(255),
        name VARCHAR(255) NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
        source_id UUID NOT NULL REFERENCES source(id) ON DELETE RESTRICT,
        is_instantiable BOOLEAN NOT NULL DEFAULT TRUE,
        instance_schema JSONB,
        version INT NOT NULL DEFAULT 1,
        UNIQUE (code, source_id)
      );

      CREATE TABLE IF NOT EXISTS property (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        elementum_id UUID NOT NULL REFERENCES elementum(id) ON DELETE CASCADE,
        key VARCHAR(255) NOT NULL,
        value_type VARCHAR(20) NOT NULL CHECK (value_type IN ('STRING', 'INTEGER', 'FLOAT', 'BOOLEAN', 'DATE', 'ARRAY')),
        sub_type VARCHAR(32) CHECK (sub_type IN ('STRING', 'INTEGER', 'FLOAT', 'BOOLEAN', 'DATE', 'CALENDAR_DATE', 'LOCAL_DATETIME', 'ZONED_DATETIME', 'UTC_INSTANT', NULL)),
        validation_rules JSONB,
        required BOOLEAN NOT NULL DEFAULT FALSE,
        UNIQUE (elementum_id, key)
      );

      CREATE TABLE IF NOT EXISTS role (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name VARCHAR(255) UNIQUE NOT NULL,
        description TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS access_grant (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        elementum_id UUID NOT NULL REFERENCES elementum(id) ON DELETE CASCADE,
        role_id UUID NOT NULL REFERENCES role(id) ON DELETE CASCADE,
        permission public.permission NOT NULL,
        UNIQUE (elementum_id, role_id, permission)
      );

      CREATE TABLE IF NOT EXISTS "system_user" (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        is_admin BOOLEAN NOT NULL DEFAULT FALSE,
        ui_preferences JSONB NOT NULL DEFAULT '{}',
        access_grants UUID[] NOT NULL DEFAULT '{}'
      );

      CREATE TABLE IF NOT EXISTS predicate (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        type public.predicate_type NOT NULL,
        operator public.comparison_operator,
        left_operand VARCHAR(255),
        right_operand VARCHAR(255),
        logic_operator public.logic_operator
      );

      CREATE TABLE IF NOT EXISTS validation (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        elementum_id UUID NOT NULL REFERENCES elementum(id) ON DELETE CASCADE,
        predicate_id UUID NOT NULL REFERENCES predicate(id) ON DELETE CASCADE,
        error_message TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS dependency (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        antecedent_id UUID NOT NULL REFERENCES elementum(id) ON DELETE CASCADE,
        dependent_id UUID NOT NULL REFERENCES elementum(id) ON DELETE CASCADE,
        type public.dependency_type NOT NULL,
        propagation public.propagation_type NOT NULL,
        UNIQUE (antecedent_id, dependent_id)
      );

      CREATE TABLE IF NOT EXISTS elementum_instance (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        elementum_id UUID NOT NULL REFERENCES elementum(id) ON DELETE CASCADE,
        status public.instance_status NOT NULL DEFAULT 'DRAFT',
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
        parent_instance_id UUID REFERENCES elementum_instance(id) ON DELETE SET NULL,
        CONSTRAINT temporal_sanity CHECK (updated_at >= created_at)
      );

      CREATE TABLE IF NOT EXISTS property_instance (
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

      CREATE TABLE IF NOT EXISTS instance_dependency (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        antecedent_instance_id UUID NOT NULL REFERENCES elementum_instance(id) ON DELETE CASCADE,
        dependent_instance_id UUID NOT NULL REFERENCES elementum_instance(id) ON DELETE CASCADE,
        dependency_rule_id UUID NULL REFERENCES dependency(id) ON DELETE SET NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        UNIQUE (antecedent_instance_id, dependent_instance_id, dependency_rule_id)
      );

      CREATE TABLE IF NOT EXISTS cyclo (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name VARCHAR(255) UNIQUE NOT NULL,
        description TEXT,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS praxis (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name VARCHAR(255) NOT NULL,
        nature public.praxis_nature NOT NULL,
        logic JSONB,
        threshold TIMESTAMP,
        source_elementum_id UUID REFERENCES elementum(id) ON DELETE CASCADE,
        target_elementum_id UUID REFERENCES elementum(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS praxis_property_mapping (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        praxis_id UUID NOT NULL REFERENCES praxis(id) ON DELETE CASCADE,
        source_property_id UUID NOT NULL REFERENCES property(id) ON DELETE CASCADE,
        target_property_id UUID NOT NULL REFERENCES property(id) ON DELETE CASCADE,
        transformation_logic JSONB,
        UNIQUE (praxis_id, source_property_id, target_property_id)
      );

      CREATE TABLE IF NOT EXISTS praxis_instance (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        praxis_id UUID NOT NULL REFERENCES praxis(id) ON DELETE CASCADE,
        source_instance_id UUID NOT NULL REFERENCES elementum_instance(id) ON DELETE CASCADE,
        target_instance_id UUID NOT NULL REFERENCES elementum_instance(id) ON DELETE CASCADE,
        status public.cyclo_status DEFAULT 'PENDING',
        started_at TIMESTAMP DEFAULT NOW(),
        finished_at TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS execution_log (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        instance_id UUID NOT NULL REFERENCES praxis_instance(id) ON DELETE CASCADE,
        status VARCHAR(20) NOT NULL,
        timestamp TIMESTAMP DEFAULT NOW(),
        details TEXT
      );

      CREATE TABLE IF NOT EXISTS cyclo_praxis (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        cyclo_id UUID REFERENCES cyclo(id) ON DELETE CASCADE,
        praxis_id UUID NOT NULL REFERENCES praxis(id) ON DELETE CASCADE,
        sequence INT NOT NULL,
        UNIQUE (cyclo_id, praxis_id)
      );

      CREATE TABLE IF NOT EXISTS cyclo_instance (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        cyclo_id UUID NOT NULL REFERENCES cyclo(id) ON DELETE CASCADE,
        status public.cyclo_status NOT NULL DEFAULT 'PENDING',
        current_sequence INT NOT NULL DEFAULT 0,
        context_data JSONB NOT NULL DEFAULT '{}',
        started_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
        finished_at TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS system_event (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        type VARCHAR(50) NOT NULL CHECK (type IN ('SCHEDULED', 'TRIGGER', 'MANUAL')),
        payload JSONB NOT NULL,
        processed BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT NOW(),
        processed_at TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS webhook (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        elementum_id UUID NOT NULL REFERENCES elementum(id) ON DELETE CASCADE,
        url TEXT NOT NULL,
        event VARCHAR(50) NOT NULL CHECK (event IN ('CREATE', 'UPDATE', 'DELETE')),
        active BOOLEAN NOT NULL DEFAULT TRUE
      );

      CREATE INDEX IF NOT EXISTS idx_elementum_instance_elementum ON elementum_instance(elementum_id);
      CREATE INDEX IF NOT EXISTS idx_property_instance_instance ON property_instance(instance_id);
      CREATE INDEX IF NOT EXISTS idx_property_instance_property ON property_instance(property_id);
      CREATE INDEX IF NOT EXISTS idx_instance_dependency_ant ON instance_dependency(antecedent_instance_id);
      CREATE INDEX IF NOT EXISTS idx_instance_dependency_dep ON instance_dependency(dependent_instance_id);
    `);

    await client.query('SELECT public.install_observatory_project_guards($1)', [schemaName]);
    await client.query('COMMIT');
    return { projectId: finalProjectId, slug, schemaName };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
