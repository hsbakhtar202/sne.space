import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { verifyVendorIntegrity } from '../scripts/verify-vendor.mjs';
import { startObservatoryService } from '../src/index.js';
import { parseDbConfig } from '../src/db/pool.js';

let ctx;

test.before(async () => {
  const dbConfig = parseDbConfig();
  const slug = `sne_obs_test_${crypto.randomBytes(4).toString('hex')}`;
  ctx = await startObservatoryService({ port: 0, dbConfig, projectSlug: slug });
});

test.after(async () => {
  if (ctx) {
    const schema = ctx.schemaName;
    await ctx.adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    await ctx.adminPool.query(`DELETE FROM public.observatory_epochs WHERE project_schema = $1`, [schema]).catch(() => {});
    await ctx.adminPool.query(`DELETE FROM public.observatory_state_captures WHERE project_schema = $1`, [schema]).catch(() => {});
    await ctx.adminPool.query(`DELETE FROM public.observatory_classifications WHERE project_schema = $1`, [schema]).catch(() => {});
    await ctx.adminPool.query(`DELETE FROM public.observatory_targets WHERE project_schema = $1`, [schema]).catch(() => {});
    await ctx.close();
  }
});

test('1. Vendor SHA-256 manifest verifies 28/28 canonical RSM files', async () => {
  const res = await verifyVendorIntegrity();
  assert.equal(res.verifiedCount, 28);
});

test('2. Time-series readings, state captures, Amendment D idempotency, classification & all 5 native Cyclos', async () => {
  const baseUrl = `http://127.0.0.1:${ctx.port}`;

  // Register target (CYCLO_TARGET_REGISTRATION)
  const reg = await ctx.observatory.registerTarget({
    target_key: 'AT2026rsmtest',
    aliases: ['AT2026rsmtest', 'ZTF26rsmtest'],
    ra_deg: 180.5,
    dec_deg: 12.25,
    discovery_mjd: 61385.1,
    host_name: 'NGC 4321',
    host_z: 0.0052,
    host_direct_dist_mpc: 15.2,
    sherlock_class: 'SN',
    sherlock_sep_kpc: 4.1,
  });
  assert.equal(reg.alreadyExisted, false);
  assert.equal(reg.cyclo.cycloInstance.status, 'COMPLETED');
  assert.equal(reg.cyclo.praxisInstanceIds.length, 3);

  // Batch 1 at T0 (CYCLO_SURVEY_EPOCH_INGEST)
  const ing1 = await ctx.observatory.ingestEpochs({
    targetKey: 'AT2026rsmtest',
    sourceCode: 'alerce_ztf',
    idempotencyKey: 'batch-t0',
    epochs: [
      { observed_mjd: 61384.0, ingested_at_iso: '2026-12-10T01:00:00Z', survey: 'ZTF', band: 'g', upper_limit_mag: 20.4, is_forced_phot: false, raw_json: { kind: 'ul' } },
      { observed_mjd: 61385.1, ingested_at_iso: '2026-12-11T03:00:00Z', survey: 'ZTF', band: 'g', mag: 19.2, mag_err: 0.08, is_forced_phot: false, sgscore1: 0.04, broker_p_sn: 0.81, raw_json: { fid: 1 } },
      { observed_mjd: 61385.2, ingested_at_iso: '2026-12-11T05:00:00Z', survey: 'ZTF', band: 'r', mag: 19.4, mag_err: 0.09, is_forced_phot: false, sgscore1: 0.04, broker_p_sn: 0.84, raw_json: { fid: 2 } },
    ],
  });
  assert.equal(ing1.alreadyIngested, false);
  assert.equal(ing1.epochsAdded, 3);
  assert.equal(ing1.cyclo.cycloInstance.status, 'COMPLETED');
  assert.equal(ing1.cyclo.praxisInstanceIds.length, 4);

  // Amendment D: Duplicate batch with same idempotencyKey inserts zero duplicates
  const dup = await ctx.observatory.ingestEpochs({
    targetKey: 'AT2026rsmtest',
    sourceCode: 'alerce_ztf',
    idempotencyKey: 'batch-t0',
    epochs: [{ observed_mjd: 61385.1, survey: 'ZTF', band: 'g', mag: 19.2 }],
  });
  assert.equal(dup.alreadyIngested, true);
  assert.equal(dup.epochsAdded, 0);

  // Point-in-time State Capture #1 (CYCLO_STATE_CAPTURE)
  const cap1 = await ctx.observatory.captureTargetState('AT2026rsmtest', { capturedAtIso: '2026-12-11T06:00:00Z' });
  assert.equal(cap1.summary.n_detections, 2);
  assert.equal(cap1.summary.n_limits, 1);
  assert.equal(cap1.cyclo.cycloInstance.status, 'COMPLETED');

  // Batch 2 at T0 + 24h from a second survey source (fink_ztf)
  const ing2 = await ctx.observatory.ingestEpochs({
    targetKey: 'AT2026rsmtest',
    sourceCode: 'fink_ztf',
    idempotencyKey: 'batch-t24',
    epochs: [
      { observed_mjd: 61386.1, ingested_at_iso: '2026-12-12T03:00:00Z', survey: 'ZTF', band: 'g', mag: 18.1, mag_err: 0.04, is_forced_phot: false, raw_json: { fink: true } },
    ],
  });
  assert.equal(ing2.epochsAdded, 1);

  // Point-in-time State Capture #2
  const cap2 = await ctx.observatory.captureTargetState('AT2026rsmtest', { capturedAtIso: '2026-12-12T06:00:00Z' });
  assert.equal(cap2.summary.n_detections, 3);
  assert.equal(cap2.summary.brightest_mag, 18.1);

  // Record spectroscopic classification (CYCLO_CLASSIFICATION_RECORDING)
  const cls = await ctx.observatory.recordClassification({
    targetKey: 'AT2026rsmtest',
    canonicalClass: 'SN Ia',
    sourceName: 'WISeREP',
    redshift: 0.0052,
    rawPayload: { spectrum_id: 9991 },
  });
  assert.equal(cls.cyclo.cycloInstance.status, 'COMPLETED');

  // Recovery Cyclo (CYCLO_INGEST_RECOVERY)
  const rec = await ctx.observatory.recoverIngestAttempt({ attemptId: ing2.attemptId, resolutionNote: 'VERIFIED_COMPLETE' });
  assert.equal(rec.cyclo.cycloInstance.status, 'COMPLETED');

  // HTTP API + CSV export check
  const readingsRes = await fetch(`${baseUrl}/v1/targets/AT2026rsmtest/readings`);
  assert.equal(readingsRes.status, 200);
  const readings = await readingsRes.json();
  assert.equal(readings.epochs.length, 4);
  assert.equal(readings.stateCaptures.length, 2);
  assert.equal(readings.classifications.length, 1);
  assert.equal(readings.target.claimed_type, 'SN Ia');

  const csvRes = await fetch(`${baseUrl}/v1/targets/AT2026rsmtest/epochs.csv`);
  assert.equal(csvRes.status, 200);
  const csvText = await csvRes.text();
  assert.equal(csvText.trim().split('\n').length, 5); // header + 4 rows

  // Assert ALL 5 native Cyclos have COMPLETED cyclo_instance rows in Postgres!
  const cycRes = await ctx.adminPool.query(
    `SELECT c.name, COUNT(*)::int AS cnt
     FROM "${ctx.schemaName}".cyclo_instance ci
     JOIN "${ctx.schemaName}".cyclo c ON c.id = ci.cyclo_id
     WHERE ci.status = 'COMPLETED'
     GROUP BY c.name`
  );
  const byName = new Map(cycRes.rows.map((r) => [r.name, r.cnt]));
  for (const expected of [
    'CYCLO_TARGET_REGISTRATION',
    'CYCLO_SURVEY_EPOCH_INGEST',
    'CYCLO_STATE_CAPTURE',
    'CYCLO_CLASSIFICATION_RECORDING',
    'CYCLO_INGEST_RECOVERY',
  ]) {
    assert.ok((byName.get(expected) || 0) >= 1, `Expected >=1 COMPLETED cyclo_instance for ${expected}`);
  }
});

test('3. Amendment C: Non-bypassable PostgreSQL triggers block UPDATE and DELETE on FINALIZED observations', async () => {
  const epRow = await ctx.adminPool.query(
    `SELECT rsm_instance_id FROM public.observatory_epochs WHERE project_schema = $1 LIMIT 1`,
    [ctx.schemaName]
  );
  const obsId = epRow.rows[0].rsm_instance_id;

  // Vector 1: Direct UPDATE on property_instance of FINALIZED EpochObservation
  await assert.rejects(
    ctx.adminPool.query(
      `UPDATE "${ctx.schemaName}".property_instance SET value_float = 99.9 WHERE instance_id = $1`,
      [obsId]
    ),
    (err) => err.code === 'P0001' && /IMMUTABLE_FINALIZED_RECORD/.test(err.message)
  );

  // Vector 2: Direct DELETE on FINALIZED elementum_instance
  await assert.rejects(
    ctx.adminPool.query(
      `DELETE FROM "${ctx.schemaName}".elementum_instance WHERE id = $1`,
      [obsId]
    ),
    (err) => err.code === 'P0001' && /IMMUTABLE_FINALIZED_RECORD/.test(err.message)
  );

  // Vector 3: Direct DELETE on instance_dependency touching FINALIZED instance
  await assert.rejects(
    ctx.adminPool.query(
      `DELETE FROM "${ctx.schemaName}".instance_dependency WHERE dependent_instance_id = $1`,
      [obsId]
    ),
    (err) => err.code === 'P0001' && /IMMUTABLE_FINALIZED_RECORD/.test(err.message)
  );
});

test('4. Live Source #1 integration: pull real SN2024ggi from https://sne.space into PostgreSQL 16', async () => {
  const baseUrl = `http://127.0.0.1:${ctx.port}`;
  const syncRes = await fetch(`${baseUrl}/v1/sync/sne-space/SN2024ggi`, { method: 'POST' });
  assert.equal(syncRes.status, 200);
  const body = await syncRes.json();
  assert.equal(body.targetKey, 'SN2024ggi');
  assert.ok(body.ingest.epochsAdded > 100, `Expected >100 real epochs from sne.space, got ${body.ingest.epochsAdded}`);
  assert.equal(body.stateCapture.host_name, 'NGC3621');
  assert.equal(body.stateCapture.host_direct_dist_mpc, 6.73);
});
