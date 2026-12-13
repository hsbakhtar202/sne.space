import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import {
  fetchFromAlerce,
  fetchFromFinkLsst,
  fetchFromFinkZtf,
  fetchFromLasairSql,
  fetchFromSneSpace,
} from '../connectors/brokerConnectors.js';

export function createGatewayApp({ observatory, adminPool, schemaName }) {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '5mb' }));

  app.get('/health', async (_req, res) => {
    try {
      const [tCnt, eCnt, cCnt, cycCnt] = await Promise.all([
        adminPool.query('SELECT COUNT(*)::int AS c FROM public.observatory_targets WHERE project_schema = $1', [schemaName]),
        adminPool.query('SELECT COUNT(*)::int AS c FROM public.observatory_epochs WHERE project_schema = $1', [schemaName]),
        adminPool.query('SELECT COUNT(*)::int AS c FROM public.observatory_state_captures WHERE project_schema = $1', [schemaName]),
        adminPool.query(`SELECT COUNT(*)::int AS c FROM "${schemaName}".cyclo_instance WHERE status = 'COMPLETED'`),
      ]);
      res.json({
        status: 'ok',
        service: 'sne-rsm-observatory',
        schema: schemaName,
        targets: tCnt.rows[0].c,
        epochs_recorded: eCnt.rows[0].c,
        state_captures: cCnt.rows[0].c,
        completed_cyclos: cycCnt.rows[0].c,
      });
    } catch (err) {
      res.status(500).json({ status: 'error', error: err.message });
    }
  });

  // Register a target directly
  app.post('/v1/targets', async (req, res) => {
    try {
      const out = await observatory.registerTarget(req.body || {});
      res.status(201).json(out);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // List stored targets with reading counts
  app.get('/v1/targets', async (req, res) => {
    try {
      const limit = Math.min(500, Math.max(1, Number(req.query.limit || 100)));
      const rows = await observatory.listTargets({ limit });
      res.json({ count: rows.length, targets: rows });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Raw time-series readings + point-in-time captures + classifications for one target
  app.get('/v1/targets/:targetKey/readings', async (req, res) => {
    try {
      const data = await observatory.getTargetReadings(req.params.targetKey);
      if (!data) return res.status(404).json({ error: 'Target not found' });
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Export raw epochs for one target as CSV for offline Python/notebook analysis
  app.get('/v1/targets/:targetKey/epochs.csv', async (req, res) => {
    try {
      const data = await observatory.getTargetReadings(req.params.targetKey);
      if (!data) return res.status(404).send('Target not found');
      const cols = [
        'obs_key', 'target_key', 'source_code', 'observed_mjd', 'ingested_at',
        'survey', 'band', 'mag', 'mag_err', 'upper_limit_mag', 'flux_ujy',
        'flux_err_ujy', 'is_forced_phot', 'sgscore1', 'broker_p_sn', 'broker_p_ia',
      ];
      const lines = [cols.join(',')];
      for (const e of data.epochs) {
        lines.push(cols.map((c) => {
          const v = e[c];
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

  // Ingest explicit raw epochs for a target
  app.post('/v1/targets/:targetKey/ingest', async (req, res) => {
    try {
      const { sourceCode, idempotencyKey, epochs } = req.body || {};
      const out = await observatory.ingestEpochs({
        targetKey: req.params.targetKey,
        sourceCode,
        idempotencyKey: idempotencyKey || `ing_${crypto.randomUUID()}`,
        epochs: Array.isArray(epochs) ? epochs : [],
      });
      res.json(out);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Commit a factual point-in-time state capture
  app.post('/v1/targets/:targetKey/capture-state', async (req, res) => {
    try {
      const out = await observatory.captureTargetState(req.params.targetKey, {
        capturedAtIso: req.body?.capturedAtIso || new Date().toISOString(),
      });
      res.json(out);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Record a reported classification
  app.post('/v1/targets/:targetKey/classifications', async (req, res) => {
    try {
      const out = await observatory.recordClassification({
        targetKey: req.params.targetKey,
        ...(req.body || {}),
      });
      res.status(201).json(out);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Live pull from sne.space -> register + ingest raw epochs + capture point-in-time state
  app.post('/v1/sync/sne-space/:eventName', async (req, res) => {
    try {
      const fetched = await fetchFromSneSpace(req.params.eventName);
      await observatory.registerTarget(fetched.target);
      const idempotencyKey = `sne_space:${fetched.target.target_key}:${new Date().toISOString().slice(0, 13)}`;
      const ing = await observatory.ingestEpochs({
        targetKey: fetched.target.target_key,
        sourceCode: 'sne_space',
        idempotencyKey,
        epochs: fetched.epochs,
      });
      const cap = await observatory.captureTargetState(fetched.target.target_key);
      res.json({ targetKey: fetched.target.target_key, ingest: ing, stateCapture: cap.summary });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  // Live pull from Fink (ZTF + Rubin LSST), ALeRCE, and Lasair SQL -> zero TNS hammering
  app.post('/v1/sync/brokers', async (req, res) => {
    try {
      const limit = Math.min(50, Math.max(1, Number(req.body?.limit || 10)));
      const batches = [];
      const [finkZtf, finkLsst, alerce, lasair] = await Promise.allSettled([
        fetchFromFinkZtf({ nPerClass: limit }),
        fetchFromFinkLsst({ n: limit }),
        fetchFromAlerce({ pageSize: limit }),
        fetchFromLasairSql({ limit }),
      ]);
      for (const r of [finkZtf, finkLsst, alerce, lasair]) {
        if (r.status === 'fulfilled' && Array.isArray(r.value)) batches.push(...r.value);
      }

      const hourBucket = new Date().toISOString().slice(0, 13);
      let targetsProcessed = 0;
      let epochsAdded = 0;
      for (const item of batches) {
        await observatory.registerTarget(item.target);
        const ing = await observatory.ingestEpochs({
          targetKey: item.target.target_key,
          sourceCode: item.source_code,
          idempotencyKey: `${item.source_code}:${item.target.target_key}:${hourBucket}`,
          epochs: item.epochs,
        });
        if (ing.epochsAdded > 0) {
          await observatory.captureTargetState(item.target.target_key);
        }
        targetsProcessed += 1;
        epochsAdded += ing.epochsAdded;
      }
      res.json({ targetsProcessed, epochsAdded, sources: { finkZtf: finkZtf.status, finkLsst: finkLsst.status, alerce: alerce.status, lasair: lasair.status } });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return app;
}
