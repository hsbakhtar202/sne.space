import crypto from 'node:crypto';
import { loadSchemaMetadata } from './cschemaDeployer.js';

export class RsmClient {
  constructor({ engineBaseUrl, adminPool, schemaName }) {
    this.engineBaseUrl = engineBaseUrl;
    this.adminPool = adminPool;
    this.schemaName = schemaName;
    this._meta = null;
  }

  async getMeta(force = false) {
    if (!this._meta || force) {
      this._meta = await loadSchemaMetadata(this.adminPool, this.schemaName);
    }
    return this._meta;
  }

  async rpc(service, method, args = []) {
    const res = await fetch(`${this.engineBaseUrl}/internal/rpc/${service}/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-rsm-schema': this.schemaName,
      },
      body: JSON.stringify({ args }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      const err = new Error(data.error || `RSM RPC ${service}.${method} failed (${res.status})`);
      err.code = data.code;
      err.statusCode = res.status;
      throw err;
    }
    return data.result;
  }

  async _upsertPropertyRow(dbClient, instId, propDef, value) {
    let vs = null;
    let vi = null;
    let vf = null;
    let vb = null;
    let vd = null;
    let vj = null;

    switch (propDef.value_type) {
      case 'INTEGER':
        vi = Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : 0;
        break;
      case 'FLOAT':
        vf = Number.isFinite(Number(value)) ? Number(value) : 0;
        break;
      case 'BOOLEAN':
        vb = Boolean(value);
        break;
      case 'DATE': {
        const sub = String(propDef.sub_type || '').trim().toUpperCase();
        if (value instanceof Date) {
          if (Number.isNaN(value.getTime())) throw new Error(`Invalid DATE for ${propDef.key}`);
          const iso = value.toISOString();
          if (sub === 'CALENDAR_DATE') {
            const dOnly = iso.slice(0, 10);
            vd = `${dOnly}T00:00:00.000Z`;
            vs = dOnly;
            vj = { temporal_kind: 'CALENDAR_DATE', date: dOnly };
          } else {
            vd = iso;
            vj = { temporal_kind: 'UTC_INSTANT', utc: iso };
          }
        } else {
          const s = String(value).trim();
          if (/^\d{4}-\d{2}-\d{2}$/.test(s) || (sub === 'CALENDAR_DATE' && /^\d{4}-\d{2}-\d{2}/.test(s))) {
            const dOnly = s.slice(0, 10);
            const chk = new Date(`${dOnly}T00:00:00.000Z`);
            if (Number.isNaN(chk.getTime()) || chk.toISOString().slice(0, 10) !== dOnly) {
              throw new Error(`Invalid CALENDAR_DATE value "${s}" for ${propDef.key}`);
            }
            vd = `${dOnly}T00:00:00.000Z`;
            vs = dOnly;
            vj = { temporal_kind: 'CALENDAR_DATE', date: dOnly };
          } else {
            const parsed = new Date(s);
            if (Number.isNaN(parsed.getTime())) throw new Error(`Invalid DATE value "${s}" for ${propDef.key}`);
            vd = parsed.toISOString();
            vj = { temporal_kind: 'UTC_INSTANT', utc: vd };
          }
        }
        break;
      }
      case 'ARRAY':
        vj = Array.isArray(value) ? value : [value];
        break;
      default:
        vs = typeof value === 'string' ? value : JSON.stringify(value);
        break;
    }

    await dbClient.query(
      `INSERT INTO property_instance
         (instance_id, property_id, value_string, value_int, value_float, value_bool, value_date, value_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (instance_id, property_id) DO UPDATE SET
         value_string = EXCLUDED.value_string,
         value_int = EXCLUDED.value_int,
         value_float = EXCLUDED.value_float,
         value_bool = EXCLUDED.value_bool,
         value_date = EXCLUDED.value_date,
         value_json = EXCLUDED.value_json`,
      [instId, propDef.id, vs, vi, vf, vb, vd, vj ? JSON.stringify(vj) : null]
    );
  }

  /**
   * Creates an Elementum instance with properties and antecedent dependencies.
   * Inserts `status` LAST so FINALIZED instances lock atomically via Postgres trigger.
   */
  async createInstance(
    elementumName,
    properties = {},
    { antecedentIds = [], uniqueScope = null, uniqueKey = null, client = null } = {}
  ) {
    const meta = await this.getMeta();
    const elem = meta.elementumsByName.get(elementumName);
    if (!elem) {
      throw new Error(`Unknown Elementum: ${elementumName} in schema ${this.schemaName}`);
    }
    const propMap = meta.propertiesByElemName.get(elementumName) || new Map();

    const run = async (dbClient) => {
      await dbClient.query(`SET LOCAL search_path TO "${this.schemaName}", public`);
      const instId = crypto.randomUUID();
      await dbClient.query(
        `INSERT INTO elementum_instance (id, elementum_id, status) VALUES ($1, $2, 'ACTIVE')`,
        [instId, elem.id]
      );

      if (uniqueScope && uniqueKey) {
        await dbClient.query(
          `INSERT INTO composite_uniqueness_guard (scope, composite_key, instance_id) VALUES ($1, $2, $3)`,
          [uniqueScope, uniqueKey, instId]
        );
      }

      for (const antId of antecedentIds) {
        if (!antId) continue;
        await dbClient.query(
          `INSERT INTO instance_dependency (antecedent_instance_id, dependent_instance_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [antId, instId]
        );
      }

      const entries = Object.entries(properties).filter(([, v]) => v !== undefined && v !== null);
      entries.sort(([a], [b]) => (a === 'status' ? 1 : b === 'status' ? -1 : 0));

      for (const [key, value] of entries) {
        const propDef = propMap.get(key);
        if (!propDef) {
          throw new Error(`Unknown property ${elementumName}.${key} in schema ${this.schemaName}`);
        }
        await this._upsertPropertyRow(dbClient, instId, propDef, value);
      }
      return { id: instId, elementumId: elem.id, elementumName, properties };
    };

    if (client) return run(client);

    const dbClient = await this.adminPool.connect();
    try {
      await dbClient.query('BEGIN');
      const result = await run(dbClient);
      await dbClient.query('COMMIT');
      return result;
    } catch (err) {
      await dbClient.query('ROLLBACK');
      throw err;
    } finally {
      dbClient.release();
    }
  }

  async updateProperties(elementumName, instanceId, properties = {}, { client = null } = {}) {
    const meta = await this.getMeta();
    const propMap = meta.propertiesByElemName.get(elementumName) || new Map();

    const run = async (dbClient) => {
      await dbClient.query(`SET LOCAL search_path TO "${this.schemaName}", public`);
      const entries = Object.entries(properties).filter(([, v]) => v !== undefined && v !== null);
      entries.sort(([a], [b]) => (a === 'status' ? 1 : b === 'status' ? -1 : 0));
      for (const [key, value] of entries) {
        const propDef = propMap.get(key);
        if (!propDef) throw new Error(`Unknown property ${elementumName}.${key}`);
        await this._upsertPropertyRow(dbClient, instanceId, propDef, value);
      }
    };

    if (client) return run(client);
    const dbClient = await this.adminPool.connect();
    try {
      await dbClient.query('BEGIN');
      await run(dbClient);
      await dbClient.query('COMMIT');
    } catch (err) {
      await dbClient.query('ROLLBACK');
      throw err;
    } finally {
      dbClient.release();
    }
  }

  async getInstanceProperties(instanceId) {
    const res = await this.adminPool.query(
      `SELECT p.key, p.value_type, pi.value_string, pi.value_int, pi.value_float, pi.value_bool, pi.value_date, pi.value_json
       FROM "${this.schemaName}".property_instance pi
       JOIN "${this.schemaName}".property p ON p.id = pi.property_id
       WHERE pi.instance_id = $1`,
      [instanceId]
    );
    const out = {};
    for (const r of res.rows) {
      if (r.value_type === 'INTEGER') out[r.key] = r.value_int;
      else if (r.value_type === 'FLOAT') out[r.key] = r.value_float;
      else if (r.value_type === 'BOOLEAN') out[r.key] = r.value_bool;
      else if (r.value_type === 'DATE') out[r.key] = r.value_string ?? r.value_date;
      else if (r.value_type === 'ARRAY') out[r.key] = r.value_json;
      else out[r.key] = r.value_string;
    }
    return out;
  }
}
