import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startObservatoryService } from '../src/index.js';
import { parseFinkAlertPackets } from '../src/importers/historicalConnectors.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ASTROCATS_2015_DIR = path.resolve(__dirname, '../../serve/www/astrocats/astrocats/supernovae/output/sne-2015-2019');

let svc;

test.before(async () => {
  svc = await startObservatoryService({
    port: 0,
    projectSlug: `obs_adv_${Date.now()}`,
  });
});

test.after(async () => {
  if (svc) await svc.close();
});

test('Adv 1: Observation published 9 days late is strictly excluded from earlier replay', async () => {
  await svc.bulkImporter.importBundles({
    sourceCode: 'tns_archive',
    idempotencyKey: 'adv1_late_pub',
    ingestMode: 'HISTORICAL_BULK',
    bundles: [{
      sourceCode: 'tns_archive',
      target: {
        displayName: 'AT2025latepub',
        aliases: ['AT2025latepub'],
        raDeg: 45.1,
        decDeg: 12.2,
        publishedAt: '2025-01-01T00:00:00Z',
      },
      photometry: [
        {
          sourceRecordId: 'adv1_ontime',
          survey: 'ZTF',
          band: 'r',
          mag: 19.0,
          magErr: 0.05,
          observedMjd: 60676.0,
          observedAt: '2025-01-01T00:00:00Z',
          publishedAt: '2025-01-01T00:15:00Z',
          publishedAtSource: 'EXPLICIT_UPSTREAM_TIMESTAMP',
        },
        {
          sourceRecordId: 'adv1_9days_late',
          survey: 'ATLAS',
          band: 'o',
          mag: 18.8,
          magErr: 0.04,
          observedMjd: 60676.1,
          observedAt: '2025-01-01T02:24:00Z',
          publishedAt: '2025-01-10T02:24:00Z', // 9 days late!
          publishedAtSource: 'EXPLICIT_UPSTREAM_TIMESTAMP',
        },
      ],
    }],
  });

  const jan5 = await svc.replayEngine.replayObjectAsOf('AT2025latepub', '2025-01-05T00:00:00Z');
  assert.equal(jan5.summary.n_detections, 1);
  assert.equal(jan5.photometry[0].source_record_id, 'adv1_ontime');

  const jan11 = await svc.replayEngine.replayObjectAsOf('AT2025latepub', '2025-01-11T00:00:00Z');
  assert.equal(jan11.summary.n_detections, 2);
});

test('Adv 2: Classification subsequently corrected -> BOTH historical classifications preserved', async () => {
  await svc.bulkImporter.importBundles({
    sourceCode: 'tns_archive',
    idempotencyKey: 'adv2_cls_1',
    ingestMode: 'HISTORICAL_BULK',
    bundles: [{
      sourceCode: 'tns_archive',
      target: { displayName: 'SN2025reclass', aliases: ['SN2025reclass'], raDeg: 55.0, decDeg: -10.0, publishedAt: '2025-02-01T00:00:00Z' },
      classifications: [
        {
          sourceRecordId: 'cls_initial',
          claimedClass: 'SN Ic',
          classificationKind: 'SPECTROSCOPIC',
          classifierName: 'GroupA',
          publishedAt: '2025-02-03T12:00:00Z',
          publishedAtSource: 'EXPLICIT_UPSTREAM_TIMESTAMP',
        },
        {
          sourceRecordId: 'cls_corrected',
          claimedClass: 'SN Ia',
          classificationKind: 'SPECTROSCOPIC',
          classifierName: 'GroupB',
          publishedAt: '2025-02-08T12:00:00Z',
          publishedAtSource: 'EXPLICIT_UPSTREAM_TIMESTAMP',
        },
      ],
    }],
  });

  const feb5 = await svc.replayEngine.replayObjectAsOf('SN2025reclass', '2025-02-05T00:00:00Z');
  assert.equal(feb5.classifications.length, 1);
  assert.equal(feb5.classifications[0].claimed_class, 'SN Ic');

  const feb10 = await svc.replayEngine.replayObjectAsOf('SN2025reclass', '2025-02-10T00:00:00Z');
  assert.equal(feb10.classifications.length, 2);
  assert.deepEqual(feb10.classifications.map((c) => c.claimed_class), ['SN Ic', 'SN Ia']);

  // Spectroscopic Ic vs Ia must be flagged as an ESTABLISHED_CONTRADICTION
  const full = await svc.replayEngine.getObjectFullHistory('SN2025reclass');
  assert.ok(full.conflicts.some((c) => c.conflict_kind === 'CLASSIFICATION_DISAGREEMENT' && c.conflict_severity === 'ESTABLISHED_CONTRADICTION'));
});

test('Adv 3: HISTORICAL IDENTITY LEAKAGE GUARD — Jan 1 ZTF A + Jan 3 ATLAS B merged Jan 10 -> strictly distinct on Jan 5, unified on Jan 12, re-split if reverted Jan 20', async () => {
  // Jan 1: ZTF discovers object A
  const resA = await svc.bulkImporter.importBundles({
    sourceCode: 'fink_ztf',
    idempotencyKey: 'adv3_jan1_a',
    ingestMode: 'HISTORICAL_BULK',
    bundles: [{
      sourceCode: 'fink_ztf',
      target: { displayName: 'ZTF25histA', aliases: ['ZTF25histA'], raDeg: 150.0, decDeg: 30.0, publishedAt: '2025-01-01T04:00:00Z' },
      photometry: [{
        sourceRecordId: 'ztf_jan1',
        survey: 'ZTF',
        band: 'g',
        mag: 19.4,
        magErr: 0.06,
        observedMjd: 60676.16667,
        observedAt: '2025-01-01T04:00:00Z',
        publishedAt: '2025-01-01T04:10:00Z',
        publishedAtSource: 'EXPLICIT_UPSTREAM_TIMESTAMP',
      }],
    }],
  });
  const objA = resA.stats.objectIds[0];

  // Jan 3: ATLAS discovers object B nearby (no shared alias yet)
  const resB = await svc.bulkImporter.importBundles({
    sourceCode: 'lasair_sql',
    idempotencyKey: 'adv3_jan3_b',
    ingestMode: 'HISTORICAL_BULK',
    bundles: [{
      sourceCode: 'lasair_sql',
      target: { displayName: 'ATLAS25histB', aliases: ['ATLAS25histB'], raDeg: 150.0002, decDeg: 30.0001, publishedAt: '2025-01-03T06:00:00Z' },
      photometry: [{
        sourceRecordId: 'atlas_jan3',
        survey: 'ATLAS',
        band: 'o',
        mag: 18.7,
        magErr: 0.04,
        observedMjd: 60678.25,
        observedAt: '2025-01-03T06:00:00Z',
        publishedAt: '2025-01-03T06:15:00Z',
        publishedAtSource: 'EXPLICIT_UPSTREAM_TIMESTAMP',
      }],
    }],
  });
  const objB = resB.stats.objectIds[0];
  assert.notEqual(objA, objB);

  // Jan 10: Researchers establish A and B are the same physical object!
  const mergeOut = await svc.identityResolver.mergeObjects(objB, objA, {
    sourceCode: 'tns_archive',
    evidenceType: 'SOURCE_CROSSMATCH',
    reason: 'TNS crossmatch confirmed ZTF25histA == ATLAS25histB',
    publishedAt: '2025-01-10T12:00:00Z',
    publishedAtSource: 'EXPLICIT_UPSTREAM_TIMESTAMP',
  });

  // Jan 15: Classified as SN Ia
  await svc.bulkImporter.importBundles({
    sourceCode: 'tns_archive',
    idempotencyKey: 'adv3_jan15_cls',
    ingestMode: 'HISTORICAL_BULK',
    bundles: [{
      sourceCode: 'tns_archive',
      target: { displayName: 'ZTF25histA', aliases: ['ZTF25histA'], raDeg: 150.0, decDeg: 30.0, publishedAt: '2025-01-15T12:00:00Z' },
      classifications: [{
        sourceRecordId: 'adv3_spec_ia',
        claimedClass: 'SN Ia',
        classificationKind: 'SPECTROSCOPIC',
        classifierName: 'TNS',
        publishedAt: '2025-01-15T12:00:00Z',
        publishedAtSource: 'EXPLICIT_UPSTREAM_TIMESTAMP',
      }],
    }],
  });

  // REPLAY JAN 5 (BEFORE Jan 10 merge!): MUST NOT LEAK ATLAS B INTO ZTF A OR ZTF A INTO ATLAS B!
  const jan5A = await svc.replayEngine.replayObjectAsOf('ZTF25histA', '2025-01-05T00:00:00Z');
  assert.deepEqual(jan5A.historical_cluster_object_ids, [objA], 'Jan 5 replay of A must NOT include B before Jan 10 merge');
  assert.equal(jan5A.summary.n_detections, 1);
  assert.deepEqual(jan5A.summary.surveys, ['ZTF']);
  assert.equal(jan5A.summary.n_classifications, 0);

  const jan5B = await svc.replayEngine.replayObjectAsOf('ATLAS25histB', '2025-01-05T00:00:00Z');
  assert.deepEqual(jan5B.historical_cluster_object_ids, [objB], 'Jan 5 replay of B must NOT include A before Jan 10 merge');
  assert.equal(jan5B.summary.n_detections, 1);
  assert.deepEqual(jan5B.summary.surveys, ['ATLAS']);

  // REPLAY JAN 12 (AFTER Jan 10 merge, BEFORE Jan 15 classification): sees BOTH ZTF + ATLAS, zero SN Ia leakage!
  const jan12A = await svc.replayEngine.replayObjectAsOf('ZTF25histA', '2025-01-12T00:00:00Z');
  assert.equal(jan12A.historical_cluster_object_ids.length, 2);
  assert.equal(jan12A.summary.n_detections, 2);
  assert.deepEqual(jan12A.summary.surveys.sort(), ['ATLAS', 'ZTF']);
  assert.equal(jan12A.summary.n_classifications, 0);

  // REPLAY JAN 16 (AFTER Jan 15 classification): sees BOTH surveys + SN Ia
  const jan16A = await svc.replayEngine.replayObjectAsOf('ZTF25histA', '2025-01-16T00:00:00Z');
  assert.equal(jan16A.summary.n_detections, 2);
  assert.equal(jan16A.summary.n_classifications, 1);

  // Now suppose on Jan 20 the merge is REVERTED: Jan 12 STILL reflects historical belief (merged!), Jan 25 reflects reverted!
  await svc.identityResolver.revertMerge(mergeOut.merge.merge_id, {
    reason: 'Follow-up AO imaging resolved two stars',
    revertedAt: '2025-01-20T00:00:00Z',
  });
  const jan12AfterRevert = await svc.replayEngine.replayObjectAsOf('ZTF25histA', '2025-01-12T00:00:00Z');
  assert.equal(jan12AfterRevert.historical_cluster_object_ids.length, 2, 'Jan 12 historical belief remains intact even after Jan 20 revert');

  const jan25AfterRevert = await svc.replayEngine.replayObjectAsOf('ZTF25histA', '2025-01-25T00:00:00Z');
  assert.deepEqual(jan25AfterRevert.historical_cluster_object_ids, [objA], 'Jan 25 replay reflects Jan 20 revert');
});

test('Adv 4: Identical alert redelivered 1,000 times -> exactly 1 stored observation', async () => {
  const repeatedPhot = Array.from({ length: 1000 }, () => ({
    sourceRecordId: 'ztf_alert_999999',
    reductionId: 'ztf_psf_v1',
    survey: 'ZTF',
    band: 'g',
    mag: 18.42,
    magErr: 0.03,
    observedMjd: 60700.25,
    publishedAt: '2025-01-25T06:00:00Z',
  }));

  const res = await svc.bulkImporter.importBundles({
    sourceCode: 'fink_ztf',
    idempotencyKey: 'adv4_1000x_redelivery',
    ingestMode: 'LIVE',
    bundles: [{
      sourceCode: 'fink_ztf',
      target: { displayName: 'ZTF25redeliver', aliases: ['ZTF25redeliver'], raDeg: 80.0, decDeg: 15.0, publishedAt: '2025-01-25T06:00:00Z' },
      photometry: repeatedPhot,
    }],
  });

  assert.equal(res.stats.photometryAdded, 1, '1,000 identical redeliveries must yield exactly 1 stored observation');
  assert.equal(res.stats.duplicatesSkipped, 999);

  // Also test redelivery across a brand-new idempotencyKey batch
  const res2 = await svc.bulkImporter.importBundles({
    sourceCode: 'fink_ztf',
    idempotencyKey: 'adv4_second_delivery',
    ingestMode: 'LIVE',
    bundles: [{
      sourceCode: 'fink_ztf',
      target: { displayName: 'ZTF25redeliver', aliases: ['ZTF25redeliver'], raDeg: 80.0, decDeg: 15.0 },
      photometry: [repeatedPhot[0]],
    }],
  });
  assert.equal(res2.stats.photometryAdded, 0);
});

test('Adv 5: Different reductions of the SAME exposure -> BOTH retained with shared exposure_key provenance + scientific conflict severity', async () => {
  const res = await svc.bulkImporter.importBundles({
    sourceCode: 'fink_ztf',
    idempotencyKey: 'adv5_two_reductions',
    ingestMode: 'HISTORICAL_BULK',
    bundles: [{
      sourceCode: 'fink_ztf',
      target: { displayName: 'ZTF25twored', aliases: ['ZTF25twored'], raDeg: 90.0, decDeg: 25.0, publishedAt: '2025-02-01T00:00:00Z' },
      photometry: [
        {
          sourceRecordId: 'cand_exp_777',
          exposureKey: 'ZTF:pid:777001',
          reductionId: 'realtime_psf_v1',
          survey: 'ZTF',
          instrument: 'ZTF',
          band: 'r',
          magSystem: 'AB',
          mag: 18.20,
          magErr: 0.03,
          observedMjd: 60707.2,
          publishedAt: '2025-02-01T04:48:00Z',
        },
        {
          sourceRecordId: 'cand_exp_777',
          exposureKey: 'ZTF:pid:777001',
          reductionId: 'forced_phot_v2',
          survey: 'ZTF',
          instrument: 'ZTF',
          band: 'r',
          magSystem: 'AB',
          mag: 18.24,
          magErr: 0.02,
          isForcedPhot: true,
          observedMjd: 60707.2,
          publishedAt: '2025-02-10T00:00:00Z',
        },
        // Add a Vega-system measurement from another instrument differing by 0.6 mag -> must be CANDIDATE_DISCREPANCY (confounded), NOT ESTABLISHED_CONTRADICTION!
        {
          sourceRecordId: 'other_inst_vega',
          exposureKey: 'OTHER:777',
          reductionId: 'vega_pipeline',
          survey: 'OtherTel',
          instrument: 'CamX',
          band: 'r',
          magSystem: 'Vega',
          mag: 18.85,
          magErr: 0.05,
          observedMjd: 60707.21,
          publishedAt: '2025-02-02T00:00:00Z',
        },
      ],
    }],
  });

  assert.equal(res.stats.photometryAdded, 3, 'All independent reductions must be retained');
  const full = await svc.replayEngine.getObjectFullHistory('ZTF25twored');
  const sameExp = full.photometry.filter((p) => p.exposure_key === 'ZTF:pid:777001');
  assert.equal(sameExp.length, 2, 'Both reductions of the same exposure must share exposure_key');
  assert.deepEqual(sameExp.map((p) => p.reduction_id).sort(), ['forced_phot_v2', 'realtime_psf_v1']);

  // Verify cross-system Vega vs AB offset is classified as CANDIDATE_DISCREPANCY with explicit confounders!
  const vegaConf = full.conflicts.find((c) => c.conflict_kind === 'PHOTOMETRY_MAG_DISCREPANCY');
  assert.ok(vegaConf, 'Cross-system offset should be logged as a candidate discrepancy');
  assert.equal(vegaConf.conflict_severity, 'CANDIDATE_DISCREPANCY');
  assert.ok(vegaConf.confounders_json.includes('DIFFERENT_OR_UNKNOWN_MAG_SYSTEM'));
  assert.ok(vegaConf.confounders_json.includes('DIFFERENT_INSTRUMENT_FILTER_CURVE'));
});

test('Adv 6: Concurrent identity merges produce ZERO cycles and a 100% consistent identity graph', async () => {
  // Create 5 distinct objects
  const ids = [];
  for (let i = 0; i < 5; i++) {
    const r = await svc.identityResolver.resolveOrCreateObject({
      displayName: `CONC_OBJ_${i}`,
      aliases: [`CONC_OBJ_${i}`],
      raDeg: 200 + i * 2,
      decDeg: 10,
      sourceCode: 'fink_ztf',
    });
    ids.push(r.objectId);
  }

  // Fire racing concurrent merges including opposing directions (0->1, 1->2, 2->0, 3->1, 4->2)!
  const results = await Promise.all([
    svc.identityResolver.mergeObjects(ids[0], ids[1], { reason: 'race 0->1', publishedAt: '2025-03-01T00:00:00Z' }),
    svc.identityResolver.mergeObjects(ids[1], ids[2], { reason: 'race 1->2', publishedAt: '2025-03-01T00:00:00Z' }),
    svc.identityResolver.mergeObjects(ids[2], ids[0], { reason: 'race 2->0 cycle attempt', publishedAt: '2025-03-01T00:00:00Z' }),
    svc.identityResolver.mergeObjects(ids[3], ids[1], { reason: 'race 3->1', publishedAt: '2025-03-01T00:00:00Z' }),
    svc.identityResolver.mergeObjects(ids[4], ids[2], { reason: 'race 4->2', publishedAt: '2025-03-01T00:00:00Z' }),
  ]);

  assert.equal(results.length, 5);
  const integrity = await svc.identityResolver.verifyIdentityGraphIntegrity();
  assert.equal(integrity.valid, true, `Identity graph violated invariant: ${JSON.stringify(integrity.violations)}`);

  // All 5 objects must now resolve to ONE single active canonical root
  const canonicals = new Set(await Promise.all(ids.map((id) => svc.identityResolver.resolveCanonicalId(id))));
  assert.equal(canonicals.size, 1, 'All 5 concurrently merged objects must resolve to exactly 1 consistent canonical root');
});

test('Adv 7: Broker schema evolution (fields appearing & disappearing mid-object) preserves ALL original data verbatim', async () => {
  // Simulate Fink v1 alert (old fields) followed by Fink v2 alert (brand new fields, dropped old fields)
  const bundle = parseFinkAlertPackets('ZTF25schemaevol', [
    {
      'i:candid': 10001, 'i:pid': 5001, 'i:jd': 2460700.5, 'i:ra': 123.4, 'i:dec': -22.1,
      'i:fid': 1, 'i:magpsf': 19.1, 'i:sigmapsf': 0.05, 'i:fink_broker_version': '3.0',
      'd:legacy_score_v1': 0.42, 'd:rf_snia_vs_nonia': 0.55,
    },
    {
      'i:candid': 10002, 'i:pid': 5002, 'i:jd': 2460702.5, 'i:ra': 123.4, 'i:dec': -22.1,
      'i:fid': 2, 'i:magpsf': 18.4, 'i:sigmapsf': 0.04, 'i:fink_broker_version': '4.2',
      // legacy_score_v1 disappeared; brand new fields appeared!
      'd:brand_new_rubin_transformer_score': 0.913,
      'd:nested_future_feature': { alpha: 1.7, tags: ['rising', 'extragalactic'] },
    },
  ]);

  const imp = await svc.bulkImporter.importBundles({
    sourceCode: 'fink_ztf',
    idempotencyKey: 'adv7_schema_evol',
    ingestMode: 'LIVE',
    bundles: [bundle],
  });
  assert.equal(imp.stats.photometryAdded, 2);

  const full = await svc.replayEngine.getObjectFullHistory('ZTF25schemaevol');
  assert.equal(full.photometry[0].raw_json['d:legacy_score_v1'], 0.42);
  assert.equal(full.photometry[0].published_at_source, 'ALERT_PACKET_APPROXIMATION');
  assert.equal(full.photometry[0].provenance_layer, 'SURVEY_ORIGINAL');
  assert.equal(full.photometry[1].raw_json['d:brand_new_rubin_transformer_score'], 0.913);
  assert.deepEqual(full.photometry[1].raw_json['d:nested_future_feature'], { alpha: 1.7, tags: ['rising', 'extragalactic'] });

  // Verify STRICT_EXPLICIT_ONLY policy excludes ALERT_PACKET_APPROXIMATION rows cleanly!
  const strictRep = await svc.replayEngine.replayObjectAsOf('ZTF25schemaevol', '2026-01-01T00:00:00Z', {
    publishedAtSourcePolicy: 'STRICT_EXPLICIT_ONLY',
  });
  assert.equal(strictRep.summary.n_detections, 0, 'STRICT_EXPLICIT_ONLY must exclude alert-packet approximations');

  const approxRep = await svc.replayEngine.replayObjectAsOf('ZTF25schemaevol', '2026-01-01T00:00:00Z', {
    publishedAtSourcePolicy: 'INCLUDE_ALERT_APPROX',
  });
  assert.equal(approxRep.summary.n_detections, 2);
});

test('Adv 8: Import interrupted halfway -> complete, duplicate-free recovery on resume', async () => {
  // Run 1: crash after chunk 0 (chunkSize = 2, maxFiles = 6 -> chunk 0 commits, chunk 1 throws!)
  await assert.rejects(
    () => svc.bulkImporter.importAstrocatsDirectory(ASTROCATS_2015_DIR, {
      maxFiles: 6,
      chunkSize: 2,
      failAfterChunk: 1,
    }),
    /SIMULATED_INTERRUPTION_AT_CHUNK_1/
  );

  // Run 2: resume from start -> chunk 0 skipped via Amendment D delivery_receipt, chunks 1 & 2 complete with zero duplicates!
  const resumed = await svc.bulkImporter.importAstrocatsDirectory(ASTROCATS_2015_DIR, {
    maxFiles: 6,
    chunkSize: 2,
  });
  assert.equal(resumed.chunksSkippedAlreadyIngested, 1, 'Chunk 0 must be skipped cleanly via delivery_receipt');
  assert.ok(resumed.chunksCommitted >= 2, 'Remaining chunks must commit cleanly on resume');
  assert.equal(resumed.duplicatesSkipped, 0, 'Resumed import must have zero duplicate collisions');

  // Run 3: full re-run -> all chunks already ingested, 0 added!
  const third = await svc.bulkImporter.importAstrocatsDirectory(ASTROCATS_2015_DIR, {
    maxFiles: 6,
    chunkSize: 2,
  });
  assert.equal(third.chunksCommitted, 0);
  assert.equal(third.photometryAdded, 0);
});

test('Adv 9 & 10: Incomplete pagination -> PARTIAL_TRUNCATED (gap=true) | Empty success -> COMPLETE_EMPTY (gap=false) | Error -> FAILED_ERROR (gap=true)', async () => {
  // Adv 9: Source returned exactly requestedLimit=100 -> incomplete pagination!
  const trunc = await svc.bulkImporter.importBundles({
    sourceCode: 'lasair_sql',
    idempotencyKey: 'adv9_truncated',
    ingestMode: 'BACKFILL',
    bundles: [],
    requestedLimit: 100,
    upstreamReturned: 100,
  });
  assert.equal(trunc.retrievalStatus, 'PARTIAL_TRUNCATED');
  assert.equal(trunc.gapDetected, true);

  // Adv 10a: Source SUCCEEDED and legitimately returned 0 observations -> NOT an ingestion gap!
  const emptyOk = await svc.bulkImporter.importBundles({
    sourceCode: 'fink_lsst',
    idempotencyKey: 'adv10_empty_success',
    ingestMode: 'LIVE',
    bundles: [],
    requestedLimit: 50,
    upstreamReturned: 0,
  });
  assert.equal(emptyOk.retrievalStatus, 'COMPLETE_EMPTY');
  assert.equal(emptyOk.gapDetected, false, 'Successful zero-observation retrieval MUST NOT be misclassified as an ingestion gap');

  // Adv 10b: Source FAILED with an error -> IS an ingestion gap!
  const failed = await svc.bulkImporter.importBundles({
    sourceCode: 'fink_lsst',
    idempotencyKey: 'adv10_failed_err',
    ingestMode: 'LIVE',
    bundles: [],
    retrievalStatus: 'FAILED_ERROR',
    upstreamReturned: 0,
    gapDetected: true,
    gapReason: 'HTTP 503 Service Unavailable',
  });
  assert.equal(failed.retrievalStatus, 'FAILED_ERROR');
  assert.equal(failed.gapDetected, true);

  // Verify persisted obs_coverage distinguishes all three cleanly!
  const covRows = await svc.adminPool.query(
    `SELECT coverage_key, retrieval_status, gap_detected, requested_limit, upstream_returned
     FROM public.obs_coverage
     WHERE project_schema = $1 AND coverage_key = ANY($2::text[])`,
    [svc.schemaName, [trunc.coverageKey, emptyOk.coverageKey, failed.coverageKey]]
  );
  const byKey = new Map(covRows.rows.map((r) => [r.coverage_key, r]));
  assert.equal(byKey.get(trunc.coverageKey).retrieval_status, 'PARTIAL_TRUNCATED');
  assert.equal(byKey.get(trunc.coverageKey).gap_detected, true);
  assert.equal(byKey.get(emptyOk.coverageKey).retrieval_status, 'COMPLETE_EMPTY');
  assert.equal(byKey.get(emptyOk.coverageKey).gap_detected, false);
  assert.equal(byKey.get(failed.coverageKey).retrieval_status, 'FAILED_ERROR');
  assert.equal(byKey.get(failed.coverageKey).gap_detected, true);
});
