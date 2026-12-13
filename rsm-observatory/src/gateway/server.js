import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import { parseAstrocatsJson } from '../importers/astrocatsParser.js';
import { parseTnsPublicCsv } from '../importers/historicalConnectors.js';

export function createGatewayApp({
  adminPool,
  schemaName,
  identityResolver,
  bulkImporter,
  replayEngine,
  continuousObserver,
}) {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '25mb' }));

  app.get('/health', async (_req, res) => {
    try {
      const [obj, alias, phot, nondet, spec, cls, host, cov, conf, cyc] = await Promise.all([
        adminPool.query(`SELECT COUNT(*)::int AS c FROM public.obs_objects WHERE project_schema = $1 AND identity_status = 'ACTIVE'`, [schemaName]),
        adminPool.query(`SELECT COUNT(*)::int AS c FROM public.obs_aliases WHERE project_schema = $1`, [schemaName]),
        adminPool.query(`SELECT COUNT(*)::int AS c FROM public.obs_photometry WHERE project_schema = $1`, [schemaName]),
        adminPool.query(`SELECT COUNT(*)::int AS c FROM public.obs_non_detections WHERE project_schema = $1`, [schemaName]),
        adminPool.query(`SELECT COUNT(*)::int AS c FROM public.obs_spectra WHERE project_schema = $1`, [schemaName]),
        adminPool.query(`SELECT COUNT(*)::int AS c FROM public.obs_classifications WHERE project_schema = $1`, [schemaName]),
        adminPool.query(`SELECT COUNT(*)::int AS c FROM public.obs_host_associations WHERE project_schema = $1`, [schemaName]),
        adminPool.query(`SELECT COUNT(*)::int AS c FROM public.obs_coverage WHERE project_schema = $1`, [schemaName]),
        adminPool.query(`SELECT COUNT(*)::int AS c FROM public.obs_conflicts WHERE project_schema = $1`, [schemaName]),
        adminPool.query(`SELECT COUNT(*)::int AS c FROM "${schemaName}".cyclo_instance WHERE status = 'COMPLETED'`),
      ]);
      res.json({
        status: 'ok',
        service: 'sne-rsm-observatory',
        ontology: 'transient_observatory_l2_v2',
        schema: schemaName,
        counts: {
          active_objects: obj.rows[0].c,
          aliases: alias.rows[0].c,
          photometry: phot.rows[0].c,
          non_detections: nondet.rows[0].c,
          spectra: spec.rows[0].c,
          classifications: cls.rows[0].c,
          host_associations: host.rows[0].c,
          coverage_windows: cov.rows[0].c,
          conflicts_detected: conf.rows[0].c,
          completed_rsm_cyclos: cyc.rows[0].c,
        },
      });
    } catch (err) {
      res.status(500).json({ status: 'error', error: err.message });
    }
  });

  // =========================================================================
  // PHASE 1: CANONICAL IDENTITY RESOLUTION & REVERSIBLE MERGES
  // =========================================================================

  app.post('/v1/identity/resolve', async (req, res) => {
    try {
      const out = await identityResolver.resolveOrCreateObject(req.body || {}, {
        candidateRadiusArcsec: Number(req.body?.candidateRadiusArcsec || 3.0),
        allowSourceBackedMerge: Boolean(req.body?.allowSourceBackedMerge),
      });
      res.status(out.created ? 201 : 200).json(out);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get('/v1/identity/candidates', async (req, res) => {
    try {
      const status = String(req.query.status || 'PENDING').toUpperCase();
      const limit = Math.min(500, Math.max(1, Number(req.query.limit || 100)));
      const rows = await identityResolver.listCandidateMatches({ status, limit });
      res.json({ count: rows.length, candidates: rows });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/v1/identity/merge', async (req, res) => {
    try {
      const { sourceObjectId, targetObjectId, sourceCode, evidenceType, reason, evidenceJson, publishedAt, publishedAtSource } = req.body || {};
      const out = await identityResolver.mergeObjects(sourceObjectId, targetObjectId, {
        sourceCode: sourceCode || 'operator',
        evidenceType: evidenceType || 'OPERATOR_MERGE',
        reason: reason || 'Explicit identity merge',
        evidenceJson: evidenceJson || {},
        publishedAt: publishedAt || null,
        publishedAtSource: publishedAtSource || null,
      });
      res.json(out);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/v1/identity/merges/:mergeId/revert', async (req, res) => {
    try {
      const out = await identityResolver.revertMerge(req.params.mergeId, {
        reason: req.body?.reason || 'Association disproved',
      });
      res.json(out);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // =========================================================================
  // OBJECT QUERIES & ZERO-LEAKAGE HISTORICAL REPLAY ENGINE
  // =========================================================================

  app.get('/v1/objects', async (req, res) => {
    try {
      const limit = Math.min(500, Math.max(1, Number(req.query.limit || 100)));
      const offset = Math.max(0, Number(req.query.offset || 0));
      const rows = await replayEngine.listObjects({ limit, offset });
      res.json({ count: rows.length, objects: rows });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Accepts either internal UUID object_id OR any external alias (e.g. SN2024ggi, ZTF26...)
  app.get('/v1/objects/:ref', async (req, res) => {
    try {
      const data = await replayEngine.getObjectFullHistory(req.params.ref);
      if (!data) return res.status(404).json({ error: 'Object not found' });
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Strict point-in-time causal replay: GET /v1/objects/:ref/replay?as_of=2025-03-05T00:00:00Z
  app.get('/v1/objects/:ref/replay', async (req, res) => {
    try {
      const asOf = String(req.query.as_of || '').trim();
      if (!asOf) return res.status(400).json({ error: 'Query parameter as_of (ISO-8601 UTC) is required' });
      const policy = req.query.unknown_policy === 'INCLUDE_BY_OBSERVED_AT' ? 'INCLUDE_BY_OBSERVED_AT' : 'EXCLUDE';
      const pubSourcePolicy = req.query.pub_source_policy === 'STRICT_EXPLICIT_ONLY' ? 'STRICT_EXPLICIT_ONLY' : 'INCLUDE_ALERT_APPROX';
      const data = await replayEngine.replayObjectAsOf(req.params.ref, asOf, {
        unknownPublishedPolicy: policy,
        publishedAtSourcePolicy: pubSourcePolicy,
      });
      if (!data) return res.status(404).json({ error: 'Object not found' });
      res.json(data);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Multi-horizon replay (+1h, +6h, +24h, +3d, +7d, +14d) + strictly separated eventual_outcome
  app.get('/v1/objects/:ref/horizons', async (req, res) => {
    try {
      const rawHours = String(req.query.hours || '1,6,24,72,168,336');
      const horizonsHours = rawHours
        .split(',')
        .map((x) => Number(x.trim()))
        .filter((n) => Number.isFinite(n) && n >= 0);
      const policy = req.query.unknown_policy === 'INCLUDE_BY_OBSERVED_AT' ? 'INCLUDE_BY_OBSERVED_AT' : 'EXCLUDE';
      const pubSourcePolicy = req.query.pub_source_policy === 'STRICT_EXPLICIT_ONLY' ? 'STRICT_EXPLICIT_ONLY' : 'INCLUDE_ALERT_APPROX';
      const data = await replayEngine.replayObjectHorizons(req.params.ref, {
        horizonsHours: horizonsHours.length ? horizonsHours : [1, 6, 24, 72, 168, 336],
        unknownPublishedPolicy: policy,
        publishedAtSourcePolicy: pubSourcePolicy,
      });
      if (!data) return res.status(404).json({ error: 'Object not found' });
      res.json(data);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Raw CSV export of tri-temporal photometry for offline Python / notebook analysis
  app.get('/v1/objects/:ref/photometry.csv', async (req, res) => {
    try {
      const data = await replayEngine.getObjectFullHistory(req.params.ref);
      if (!data) return res.status(404).send('Object not found');
      const cols = [
        'obs_id', 'origin_object_id', 'source_code', 'survey', 'telescope', 'instrument',
        'band', 'mag_system', 'mag', 'mag_err', 'flux_ujy', 'flux_err_ujy', 'is_forced_phot',
        'observed_mjd', 'observed_at', 'published_at', 'published_at_status', 'ingested_at',
      ];
      const lines = [cols.join(',')];
      for (const p of data.photometry) {
        lines.push(cols.map((c) => {
          const v = p[c];
          if (v === null || v === undefined) return '';
          const s = v instanceof Date ? v.toISOString() : String(v);
          return s.includes(',') ? `"${s.replace(/"/g, '""')}"` : s;
        }).join(','));
      }
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.send(lines.join('\n') + '\n');
    } catch (err) {
      res.status(500).send(err.message);
    }
  });

  // =========================================================================
  // PHASE 3: BULK HISTORICAL IMPORT (AstroCats, TNS CSV, Lasair, Fink/ALeRCE)
  // =========================================================================

  // Import raw structured bundles directly (PostgreSQL bulk transaction)
  app.post('/v1/import/bundles', async (req, res) => {
    try {
      const { sourceCode, bundles, idempotencyKey, ingestMode } = req.body || {};
      const out = await bulkImporter.importBundles({
        sourceCode: sourceCode || 'astrocats',
        bundles: Array.isArray(bundles) ? bundles : [],
        idempotencyKey: idempotencyKey || `api_${crypto.randomUUID()}`,
        ingestMode: ingestMode || 'HISTORICAL_BULK',
      });
      res.status(201).json(out);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Import a single AstroCats JSON payload directly
  app.post('/v1/import/astrocats-json', async (req, res) => {
    try {
      const parsed = parseAstrocatsJson(req.body, { sourceCode: 'astrocats' });
      if (!parsed) return res.status(400).json({ error: 'Invalid AstroCats JSON payload' });
      const out = await bulkImporter.importBundles({
        sourceCode: 'astrocats',
        bundles: [parsed],
        idempotencyKey: `astrocats_json:${parsed.target.displayName}:${Date.now()}`,
        ingestMode: 'HISTORICAL_BULK',
      });
      res.status(201).json(out);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Bulk-import a local AstroCats directory tree
  app.post('/v1/import/astrocats-dir', async (req, res) => {
    try {
      const { dirPath, maxFiles = 500, chunkSize = 50 } = req.body || {};
      if (!dirPath) return res.status(400).json({ error: 'dirPath is required' });
      const summary = await bulkImporter.importAstrocatsDirectory(dirPath, {
        maxFiles: Number(maxFiles),
        chunkSize: Number(chunkSize),
      });
      res.json(summary);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Import TNS public objects CSV text
  app.post('/v1/import/tns-csv', async (req, res) => {
    try {
      const csvText = String(req.body?.csvText || '');
      if (!csvText) return res.status(400).json({ error: 'csvText is required' });
      const bundles = parseTnsPublicCsv(csvText, { limit: Number(req.body?.limit || 5000) });
      const out = await bulkImporter.importBundles({
        sourceCode: 'tns_archive',
        bundles,
        idempotencyKey: req.body?.idempotencyKey || `tns_csv:${Date.now()}`,
        ingestMode: 'HISTORICAL_BULK',
      });
      res.status(201).json(out);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Pull one event from sne.space
  app.post('/v1/import/sne-space/:eventName', async (req, res) => {
    try {
      const out = await continuousObserver.importSneSpaceEvent(req.params.eventName);
      res.json(out);
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  // Pull full historical broker alerts & lightcurve for one ZTF object (Fink + ALeRCE)
  app.post('/v1/import/broker-history/:ztfOid', async (req, res) => {
    try {
      const out = await continuousObserver.importZtfObjectHistory(req.params.ztfOid);
      res.json(out);
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  // Backfill a 2022–2026 date window from Lasair crossmatch_tns
  app.post('/v1/import/lasair-window', async (req, res) => {
    try {
      const { startDate, endDate = null, limit = 500 } = req.body || {};
      if (!startDate) return res.status(400).json({ error: 'startDate (YYYY-MM-DD) is required' });
      const out = await continuousObserver.backfillLasairWindow({ startDate, endDate, limit: Number(limit) });
      res.json(out);
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  // =========================================================================
  // PHASE 4: CONTINUOUS OBSERVATION, CONFLICTS & COVERAGE / GAP TELEMETRY
  // =========================================================================

  app.post('/v1/observe/poll', async (req, res) => {
    try {
      const limitPerSource = Math.min(25, Math.max(1, Number(req.body?.limit || 5)));
      const sources = Array.isArray(req.body?.sources) ? req.body.sources : undefined;
      const out = await continuousObserver.pollAll({ limitPerSource, sources });
      res.json(out);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/v1/conflicts', async (req, res) => {
    try {
      const limit = Math.min(500, Math.max(1, Number(req.query.limit || 100)));
      const rows = await adminPool.query(
        `SELECT c.*, o.display_name
         FROM public.obs_conflicts c
         JOIN public.obs_objects o ON o.object_id = c.canonical_object_id
         WHERE c.project_schema = $1
         ORDER BY c.detected_at DESC
         LIMIT $2`,
        [schemaName, limit]
      );
      res.json({ count: rows.rows.length, conflicts: rows.rows });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/v1/coverage', async (req, res) => {
    try {
      const limit = Math.min(500, Math.max(1, Number(req.query.limit || 100)));
      const gapsOnly = req.query.gaps_only === 'true';
      const rows = await adminPool.query(
        `SELECT * FROM public.obs_coverage
         WHERE project_schema = $1 ${gapsOnly ? 'AND gap_detected = TRUE' : ''}
         ORDER BY captured_at DESC
         LIMIT $2`,
        [schemaName, limit]
      );
      res.json({ count: rows.rows.length, coverage: rows.rows });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/v1/cursors', async (_req, res) => {
    try {
      const rows = await adminPool.query(
        `SELECT * FROM public.obs_source_cursors WHERE project_schema = $1 ORDER BY updated_at DESC`,
        [schemaName]
      );
      res.json({ count: rows.rows.length, cursors: rows.rows });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return app;
}
