import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { composeObservatoryCschemaV2 } from '../../schema/transient_observatory_l2_v2.spec.js';

const require = createRequire(import.meta.url);
const CschemaPopulatorService = require('../../vendor/rsm/all-in-one-dev/multi/services/cschema-populator.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_ARTIFACT_PATH = path.resolve(__dirname, '../../schema/transient_observatory_l2_v2.cschema');

export const EXPECTED_CYCLO_NAMES = Object.freeze([
  'CYCLO_TARGET_IDENTITY_RESOLUTION',
  'CYCLO_IDENTITY_MERGE_CONTROL',
  'CYCLO_BULK_ARCHIVE_IMPORT',
  'CYCLO_CONTINUOUS_OBSERVE',
  'CYCLO_INGEST_RECOVERY',
]);

export const EXPECTED_L2_ELEMENTUMS = Object.freeze([
  'ObservationSource',
  'TransientTarget',
  'TargetAlias',
  'PhotometricObservation',
  'SpectroscopicObservation',
  'NonDetection',
  'Classification',
  'HostAssociation',
  'ObservationCoverage',
  'SurveyIngestAttempt',
  'IdentityMergeEvent',
]);

export async function deployObservatoryL2(adminPool, schemaName, { writeArtifact = false } = {}) {
  const composedCschema = composeObservatoryCschemaV2();
  if (writeArtifact) {
    await fs.writeFile(SCHEMA_ARTIFACT_PATH, composedCschema, 'utf8');
  }

  const preCheck = await adminPool.query(
    `SELECT COUNT(*)::int AS cnt FROM "${schemaName}".cyclo WHERE name = ANY($1::text[])`,
    [EXPECTED_CYCLO_NAMES]
  );
  if (preCheck.rows[0].cnt >= EXPECTED_CYCLO_NAMES.length) {
    return loadSchemaMetadata(adminPool, schemaName);
  }

  const populator = new CschemaPopulatorService({ cschemaContent: composedCschema });
  if (populator.pool && typeof populator.pool.end === 'function') {
    await populator.pool.end().catch(() => {});
  }

  populator.pool = {
    async connect() {
      const client = await adminPool.connect();
      await client.query(`SET search_path TO "${schemaName}", public`);
      return client;
    },
  };
  populator.cschemaContent = composedCschema;

  const result = await populator.run();
  if (!result || !result.success) {
    throw new Error(`Observatory L2 v2 CSchema deployment failed: ${JSON.stringify(result)}`);
  }

  await adminPool.query(
    `UPDATE "${schemaName}".cyclo
     SET name = regexp_replace(name, '^Workflow:\\s*', '')
     WHERE name LIKE 'Workflow:%'`
  );

  const meta = await loadSchemaMetadata(adminPool, schemaName);
  for (const elem of EXPECTED_L2_ELEMENTUMS) {
    if (!meta.elementumsByName.has(elem)) {
      throw new Error(`Expected L2 Elementum ${elem} was not populated into ${schemaName}`);
    }
  }
  for (const name of EXPECTED_CYCLO_NAMES) {
    if (!meta.cyclosByName.has(name)) {
      throw new Error(`Expected native Cyclo ${name} was not populated into ${schemaName}`);
    }
    const steps = meta.cycloStepsByName.get(name) || [];
    if (steps.length < 3) {
      throw new Error(`Expected native Cyclo ${name} to have >= 3 steps, found ${steps.length}`);
    }
  }
  return meta;
}

export async function loadSchemaMetadata(pool, schemaName) {
  const client = await pool.connect();
  try {
    await client.query(`SET search_path TO "${schemaName}", public`);
    const elems = await client.query('SELECT id, code, name, type FROM elementum');
    const props = await client.query('SELECT id, elementum_id, key, value_type, sub_type, required FROM property');
    const cyclos = await client.query('SELECT id, name FROM cyclo');
    const cycloSteps = await client.query(`
      SELECT c.name AS cyclo_name, cp.cyclo_id, cp.praxis_id, cp.sequence, p.name AS praxis_name, p.nature, p.logic
      FROM cyclo_praxis cp
      JOIN cyclo c ON c.id = cp.cyclo_id
      JOIN praxis p ON p.id = cp.praxis_id
      ORDER BY c.name, cp.sequence ASC
    `);

    const elementumsByName = new Map();
    const elementumsById = new Map();
    for (const e of elems.rows) {
      elementumsByName.set(e.name, e);
      elementumsById.set(e.id, e);
    }

    const propertiesByElemName = new Map();
    for (const p of props.rows) {
      const elem = elementumsById.get(p.elementum_id);
      if (!elem) continue;
      if (!propertiesByElemName.has(elem.name)) {
        propertiesByElemName.set(elem.name, new Map());
      }
      propertiesByElemName.get(elem.name).set(p.key, p);
    }

    const cyclosByName = new Map();
    for (const c of cyclos.rows) {
      cyclosByName.set(c.name, c);
    }

    const cycloStepsByName = new Map();
    for (const s of cycloSteps.rows) {
      if (!cycloStepsByName.has(s.cyclo_name)) {
        cycloStepsByName.set(s.cyclo_name, []);
      }
      cycloStepsByName.get(s.cyclo_name).push(s);
    }

    return { schemaName, elementumsByName, elementumsById, propertiesByElemName, cyclosByName, cycloStepsByName };
  } finally {
    client.release();
  }
}
