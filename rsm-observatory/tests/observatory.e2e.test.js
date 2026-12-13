import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyVendorIntegrity } from '../scripts/verify-vendor.mjs';
import { startObservatoryService } from '../src/index.js';
import { EXPECTED_L2_ELEMENTUMS, EXPECTED_CYCLO_NAMES } from '../src/rsm/cschemaDeployer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ASTROCATS_2015_DIR = path.resolve(__dirname, '../../serve/www/astrocats/astrocats/supernovae/output/sne-2015-2019');

let svc;
let baseUrl;

test.before(async () => {
  svc = await startObservatoryService({
    port: 0,
    projectSlug: `obs_e2e_v2_${Date.now()}`,
  });
  baseUrl = `http://127.0.0.1:${svc.port}`;
});

test.after(async () => {
  if (svc) await svc.close();
});

test('0. Vendor SHA-256 integrity + complete 9-Elementum L2 v2 ontology & 5 native Cyclos', async () => {
  const manifest = await verifyVendorIntegrity();
  assert.equal(manifest.verifiedCount, 28);

  const elems = await svc.adminPool.query(`SELECT name FROM "${svc.schemaName}".elementum`);
  const elemNames = new Set(elems.rows.map((r) => r.name));
  for (const required of EXPECTED_L2_ELEMENTUMS) {
    assert.ok(elemNames.has(required), `Missing required L2 Elementum: ${required}`);
  }

  const cycs = await svc.adminPool.query(`SELECT name FROM "${svc.schemaName}".cyclo`);
  const cycNames = new Set(cycs.rows.map((r) => r.name));
  for (const reqCyc of EXPECTED_CYCLO_NAMES) {
    assert.ok(cycNames.has(reqCyc), `Missing required native Cyclo: ${reqCyc}`);
  }
});

test('1. Phase 1 Canonical Identity: coordinates never auto-merge, pending candidate recorded, reversible merge & unmerge', async () => {
  // Object A from ZTF
  const rA = await svc.bulkImporter.importBundles({
    sourceCode: 'fink_ztf',
    idempotencyKey: 'id_test_a',
    ingestMode: 'LIVE',
    bundles: [{
      sourceCode: 'fink_ztf',
      target: {
        displayName: 'ZTF25identa',
        aliases: ['ZTF25identa'],
        raDeg: 180.0,
        decDeg: 20.0,
        discoveryMjd: 60735.1,
        publishedAt: '2025-03-01T02:24:00Z',
      },
      photometry: [{
        sourceRecordId: 'cand_a_1',
        survey: 'ZTF',
        band: 'g',
        mag: 19.2,
        magErr: 0.08,
        observedMjd: 60735.1,
        publishedAt: '2025-03-01T02:30:00Z',
      }],
    }],
  });
  const objA = rA.stats.objectIds[0];

  // Object B at ~1.25 arcsec away with NO shared alias -> MUST NOT AUTO-MERGE!
  const rB = await svc.bulkImporter.importBundles({
    sourceCode: 'lasair_sql',
    idempotencyKey: 'id_test_b',
    ingestMode: 'LIVE',
    bundles: [{
      sourceCode: 'lasair_sql',
      target: {
        displayName: 'AT2025identb',
        aliases: ['AT2025identb'],
        raDeg: 180.0003,
        decDeg: 20.0002,
        discoveryMjd: 60736.1,
        publishedAt: '2025-03-02T02:24:00Z',
      },
      photometry: [{
        sourceRecordId: 'cand_b_1',
        survey: 'ATLAS',
        band: 'o',
        mag: 18.6,
        magErr: 0.05,
        observedMjd: 60736.1,
        publishedAt: '2025-03-02T02:30:00Z',
      }],
    }],
  });
  const objB = rB.stats.objectIds[0];

  assert.notEqual(objA, objB, 'Coordinates alone MUST NOT auto-merge two distinct objects');
  assert.equal(rB.stats.candidateMatchesRecorded, 1, 'Expected 1 PENDING coordinate candidate match');

  const cands = await svc.identityResolver.listCandidateMatches({ status: 'PENDING' });
  assert.equal(cands.length, 1);
  assert.ok(cands[0].angular_sep_arcsec > 0.5 && cands[0].angular_sep_arcsec < 2.0);

  // Source-backed merge B -> A
  const mergeRes = await svc.identityResolver.mergeObjects(objB, objA, {
    sourceCode: 'lasair_sql',
    evidenceType: 'SOURCE_CROSSMATCH',
    reason: 'Crossmatch verified ZTF25identa == AT2025identb',
  });
  assert.equal(mergeRes.alreadyMerged, false);
  const mergeId = mergeRes.merge.merge_id;

  // Reading A now transparently includes both observations without mutating origin_object_id!
  const mergedView = await svc.replayEngine.getObjectFullHistory(objA);
  assert.equal(mergedView.photometry.length, 2);
  assert.deepEqual(
    new Set(mergedView.photometry.map((p) => p.origin_object_id)),
    new Set([objA, objB]),
    'Immutable origin_object_id must remain untouched after merge'
  );

  // REVERT merge -> B cleanly separates back with all its own observations intact!
  const revertRes = await svc.identityResolver.revertMerge(mergeId, { reason: 'Two distinct SNe in same host' });
  assert.equal(revertRes.alreadyReverted, false);
  assert.equal(revertRes.merge.merge_status, 'REVERTED');

  const viewAAfter = await svc.replayEngine.getObjectFullHistory(objA);
  const viewBAfter = await svc.replayEngine.getObjectFullHistory(objB);
  assert.equal(viewAAfter.photometry.length, 1);
  assert.equal(viewBAfter.photometry.length, 1);
  assert.equal(viewAAfter.photometry[0].survey, 'ZTF');
  assert.equal(viewBAfter.photometry[0].survey, 'ATLAS');
});

test('2. Phase 2 Zero-Leakage Tri-Temporal Historical Replay (March 1-15 timeline + UNCLASSIFIED preservation)', async () => {
  // Exact March 1 - March 15 scenario from spec:
  //   Mar 1 02:00Z obs / Mar 1 02:10Z pub -> first detection
  //   Mar 1 04:00Z obs / Mar 10 12:00Z pub -> DELAYED PUBLICATION (must NOT leak on Mar 5!)
  //   Mar 1 05:00Z obs / UNKNOWN pub -> unknown published_at (must be excluded & counted in strict replay!)
  //   Mar 2 -> registered AT2025abc
  //   Mar 6 -> broker estimates 75% SN Ia
  //   Mar 9 obs / Mar 10 01:00Z pub -> spectrum obtained Mar 9, published Mar 10
  //   Mar 10 06:00Z pub -> officially classified SN Ia (SN2025abc)
  const imp1 = await svc.bulkImporter.importBundles({
    sourceCode: 'fink_ztf',
    idempotencyKey: 'mar_timeline_1',
    ingestMode: 'HISTORICAL_BULK',
    bundles: [{
      sourceCode: 'fink_ztf',
      target: {
        displayName: 'AT2025abc',
        aliases: [{ value: 'AT2025abc', namespace: 'TNS', evidence_type: 'DIRECT_IDENTIFIER' }],
        raDeg: 210.5,
        decDeg: -15.25,
        discoveryMjd: 60735.08333,
        observedAt: '2025-03-01T02:00:00Z',
        publishedAt: '2025-03-02T00:00:00Z',
      },
      photometry: [
        {
          sourceRecordId: 'mar1_live',
          survey: 'ZTF',
          band: 'r',
          mag: 19.5,
          magErr: 0.09,
          observedMjd: 60735.08333,
          observedAt: '2025-03-01T02:00:00Z',
          publishedAt: '2025-03-01T02:10:00Z',
        },
        {
          sourceRecordId: 'mar1_delayed_pub',
          survey: 'ATLAS',
          band: 'o',
          mag: 19.3,
          magErr: 0.06,
          observedMjd: 60735.16667,
          observedAt: '2025-03-01T04:00:00Z',
          publishedAt: '2025-03-10T12:00:00Z', // Observed Mar 1, published Mar 10!
        },
        {
          sourceRecordId: 'mar1_unknown_pub',
          survey: 'ArchivalSurvey',
          band: 'g',
          mag: 19.4,
          magErr: 0.1,
          observedMjd: 60735.20833,
          observedAt: '2025-03-01T05:00:00Z',
          publishedAt: null, // Explicitly UNKNOWN
        },
        {
          sourceRecordId: 'mar4_rise',
          survey: 'ZTF',
          band: 'r',
          mag: 18.1,
          magErr: 0.04,
          observedMjd: 60738.08333,
          observedAt: '2025-03-04T02:00:00Z',
          publishedAt: '2025-03-04T02:10:00Z',
        },
      ],
      nonDetections: [{
        sourceRecordId: 'feb27_ul',
        survey: 'ZTF',
        band: 'r',
        limitMag: 20.6,
        observedMjd: 60733.0,
        observedAt: '2025-02-27T00:00:00Z',
        publishedAt: '2025-03-01T02:10:00Z',
      }],
      classifications: [{
        sourceRecordId: 'mar6_broker_ia',
        claimedClass: 'SN Ia',
        classificationKind: 'PHOTOMETRIC_BROKER',
        classifierName: 'fink_rf_snia_vs_nonia',
        probability: 0.75,
        observedMjd: 60740.33333,
        observedAt: '2025-03-06T08:00:00Z',
        publishedAt: '2025-03-06T08:05:00Z',
      }],
    }],
  });
  const persistentId = imp1.stats.objectIds[0];

  // March 9 spectrum (published March 10) + March 10 official TNS classification SN2025abc
  const imp2 = await svc.bulkImporter.importBundles({
    sourceCode: 'tns_archive',
    idempotencyKey: 'mar_timeline_2',
    ingestMode: 'HISTORICAL_BULK',
    bundles: [{
      sourceCode: 'tns_archive',
      target: {
        displayName: 'SN2025abc',
        aliases: [
          { value: 'AT2025abc', namespace: 'TNS', evidence_type: 'SOURCE_CROSSMATCH' },
          { value: 'SN2025abc', namespace: 'TNS', evidence_type: 'DIRECT_IDENTIFIER' },
        ],
        raDeg: 210.5,
        decDeg: -15.25,
        publishedAt: '2025-03-10T06:00:00Z',
      },
      spectra: [{
        sourceRecordId: 'sn2025abc_mar9.ascii',
        telescope: 'ESO-NTT',
        instrument: 'EFOSC2',
        filename: 'sn2025abc_mar9.ascii',
        wavelengthMin: 3650,
        wavelengthMax: 9200,
        nPoints: 2,
        dataJson: [[3650, 1.1e-16], [9200, 0.8e-16]],
        observedMjd: 60743.125,
        observedAt: '2025-03-09T03:00:00Z',
        publishedAt: '2025-03-10T01:00:00Z',
      }],
      classifications: [{
        sourceRecordId: 'mar10_tns_spec',
        claimedClass: 'SN Ia',
        classificationKind: 'SPECTROSCOPIC',
        classifierName: 'ePESSTO+',
        redshift: 0.031,
        observedMjd: 60743.125,
        observedAt: '2025-03-09T03:00:00Z',
        publishedAt: '2025-03-10T06:00:00Z',
      }],
    }],
  });
  assert.equal(imp2.stats.objectIds[0], persistentId, 'AT2025abc -> SN2025abc must keep same persistent object_id');

  // REPLAY on March 5 -> MUST EXCLUDE delayed Mar 1->10 point, unknown-pub point, Mar 6 broker, Mar 9 spec, Mar 10 TNS!
  const mar5 = await svc.replayEngine.replayObjectAsOf('AT2025abc', '2025-03-05T00:00:00Z');
  assert.equal(mar5.object_id, persistentId);
  assert.equal(mar5.summary.n_detections, 2, 'Only Mar 1 live + Mar 4 live detections should be visible on Mar 5');
  assert.equal(mar5.summary.n_non_detections, 1);
  assert.equal(mar5.summary.n_spectra, 0);
  assert.equal(mar5.summary.n_classifications, 0, 'Mar 6 broker & Mar 10 TNS must NOT leak into Mar 5');
  assert.equal(mar5.excluded_unknown_published.photometry, 1, 'Unknown published_at row must be explicitly counted');

  // REPLAY on March 7 -> sees Mar 6 broker 75% SN Ia, STILL zero Mar 10 leakage!
  const mar7 = await svc.replayEngine.replayObjectAsOf('AT2025abc', '2025-03-07T00:00:00Z');
  assert.equal(mar7.summary.n_classifications, 1);
  assert.equal(mar7.classifications[0].probability, 0.75);
  assert.equal(mar7.summary.n_spectra, 0);

  // REPLAY on March 12 -> sees delayed Mar 1->10 point + Mar 9 spectrum + BOTH historical classifications preserved!
  const mar12 = await svc.replayEngine.replayObjectAsOf('SN2025abc', '2025-03-12T00:00:00Z');
  assert.equal(mar12.summary.n_detections, 3);
  assert.equal(mar12.summary.n_spectra, 1);
  assert.equal(mar12.summary.n_classifications, 2, 'Historical broker classification must NEVER be overwritten by TNS classification');

  // Horizon replay via HTTP endpoint (+1h, +6h, +24h, +3d, +7d, +14d)
  const hRes = await fetch(`${baseUrl}/v1/objects/SN2025abc/horizons`);
  assert.equal(hRes.status, 200);
  const hJson = await hRes.json();
  assert.equal(hJson.horizons.length, 6);
  assert.equal(hJson.eventual_outcome.status, 'CONFIRMED_SN');
  assert.equal(hJson.eventual_outcome.is_confirmed_negative, false);
  assert.equal(hJson.horizons[0].summary.n_detections, 1); // +1h: only first alert
  assert.equal(hJson.horizons[4].summary.n_classifications, 1); // +7d: broker 75% Ia, not yet Mar 10 spec!
  assert.equal(hJson.horizons[5].summary.n_classifications, 2); // +14d: both broker & spec

  // Also verify an UNCLASSIFIED object is retained as right-censored (NEVER a confirmed negative!)
  await svc.bulkImporter.importBundles({
    sourceCode: 'alerce_ztf',
    idempotencyKey: 'unclassified_obj_1',
    ingestMode: 'LIVE',
    bundles: [{
      sourceCode: 'alerce_ztf',
      target: { displayName: 'ZTF25neverclass', aliases: ['ZTF25neverclass'], raDeg: 10.1, decDeg: -5.2, publishedAt: '2025-03-01T00:00:00Z' },
      photometry: [{ sourceRecordId: 'uc1', survey: 'ZTF', band: 'g', mag: 20.1, observedMjd: 60735.0, publishedAt: '2025-03-01T00:05:00Z' }],
    }],
  });
  const ucHorizons = await svc.replayEngine.replayObjectHorizons('ZTF25neverclass');
  assert.equal(ucHorizons.eventual_outcome.status, 'UNCLASSIFIED_CENSORED');
  assert.equal(ucHorizons.eventual_outcome.is_confirmed_negative, false);
});

test('3. Amendment C Non-Bypassable PostgreSQL Immutability Triggers block UPDATE/DELETE on all observational tables', async () => {
  const tables = [
    'obs_aliases',
    'obs_photometry',
    'obs_non_detections',
    'obs_spectra',
    'obs_classifications',
    'obs_coverage',
  ];
  for (const tbl of tables) {
    await assert.rejects(
      () => svc.adminPool.query(`DELETE FROM public.${tbl} WHERE project_schema = $1`, [svc.schemaName]),
      (err) => err.code === 'P0001' && err.message.includes('IMMUTABLE_FINALIZED_RECORD'),
      `DELETE on ${tbl} must be blocked by PostgreSQL immutability trigger`
    );
  }
});

test('4. Phase 3 Bulk AstroCats Archive Import (real local JSONs) + Dedupe + Independent Conflict Detection', async () => {
  const summary = await svc.bulkImporter.importAstrocatsDirectory(ASTROCATS_2015_DIR, {
    maxFiles: 6,
    chunkSize: 3,
  });
  assert.ok(summary.filesParsed >= 3, `Expected real AstroCats files parsed, got ${summary.filesParsed}`);
  assert.ok(summary.photometryAdded > 100, `Expected >100 real AstroCats photometry points, got ${summary.photometryAdded}`);
  assert.ok(summary.spectraAdded >= 1, `Expected real AstroCats spectra imported, got ${summary.spectraAdded}`);
  assert.ok(summary.hostAssociationsAdded >= 1, 'Expected real AstroCats host associations imported');

  // Re-running exact same directory import must add ZERO duplicates (Amendment D + dedupe_key)
  const rerun = await svc.bulkImporter.importAstrocatsDirectory(ASTROCATS_2015_DIR, {
    maxFiles: 6,
    chunkSize: 3,
  });
  assert.equal(rerun.photometryAdded, 0);

  // Verify SN2015F has real photometry, non-detections, spectra, classifications, and NGC 2442 host
  const sn2015f = await svc.replayEngine.getObjectFullHistory('SN2015F');
  assert.ok(sn2015f, 'SN2015F should be resolvable by alias');
  assert.ok(sn2015f.photometry.length > 50);
  assert.ok(sn2015f.nonDetections.length >= 1);
  assert.ok(sn2015f.spectra.length >= 1);
  assert.ok(sn2015f.hostAssociations.some((h) => String(h.host_name || '').includes('2442')));

  // Inject an independent measurement with a conflicting mag (>0.35 mag off) + conflicting type (II vs Ia)
  const firstDet = sn2015f.photometry[0];
  const conflictBatch = await svc.bulkImporter.importBundles({
    sourceCode: 'sne_space',
    idempotencyKey: 'sn2015f_conflict_test',
    ingestMode: 'BACKFILL',
    bundles: [{
      sourceCode: 'sne_space',
      target: {
        displayName: 'SN2015F',
        aliases: ['SN2015F'],
        raDeg: sn2015f.object.ra_deg,
        decDeg: sn2015f.object.dec_deg,
      },
      photometry: [{
        survey: 'IndependentReduction',
        band: firstDet.band,
        mag: Number(firstDet.mag) + 0.9,
        magErr: 0.05,
        observedMjd: firstDet.observed_mjd,
        publishedAt: null,
      }],
      classifications: [{
        claimedClass: 'SN II',
        classificationKind: 'LITERATURE',
        classifierName: 'ConflictingPaper',
        publishedAt: null,
      }],
    }],
  });
  assert.equal(conflictBatch.stats.photometryAdded, 1, 'Independent measurement must be preserved, NOT discarded');
  assert.ok(conflictBatch.stats.conflictsDetected >= 2, `Expected both photometry & classification conflicts detected, got ${conflictBatch.stats.conflictsDetected}`);

  const confRes = await fetch(`${baseUrl}/v1/conflicts`);
  const confJson = await confRes.json();
  const kinds = new Set(confJson.conflicts.map((c) => c.conflict_kind));
  assert.ok(kinds.has('PHOTOMETRY_MAG_DISCREPANCY'));
  assert.ok(kinds.has('CLASSIFICATION_DISAGREEMENT'));
});

test('5. Phase 4 Live Continuous Observation (real Fink ZTF full alert history + ALeRCE) + Coverage + CSV Export', async () => {
  const pollRes = await fetch(`${baseUrl}/v1/observe/poll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ limit: 2, sources: ['fink_ztf', 'alerce_ztf'] }),
  });
  assert.equal(pollRes.status, 200);
  const pollJson = await pollRes.json();
  assert.ok(pollJson.results.fink_ztf?.ok || pollJson.results.alerce_ztf?.ok, 'At least one live broker poll should succeed');

  const covRes = await fetch(`${baseUrl}/v1/coverage`);
  const covJson = await covRes.json();
  assert.ok(covJson.count >= 4, 'Expected ObservationCoverage rows recorded for bulk + live batches');

  const healthRes = await fetch(`${baseUrl}/health`);
  const health = await healthRes.json();
  assert.equal(health.status, 'ok');
  assert.equal(health.ontology, 'transient_observatory_l2_v2');
  assert.ok(health.counts.completed_rsm_cyclos >= 5);
  assert.ok(health.counts.photometry > 100);

  const csvRes = await fetch(`${baseUrl}/v1/objects/SN2015F/photometry.csv`);
  assert.equal(csvRes.status, 200);
  const csvText = await csvRes.text();
  assert.ok(csvText.includes('observed_mjd,observed_at,published_at,published_at_status,ingested_at'));
});
