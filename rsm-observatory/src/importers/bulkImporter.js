import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizeTriTemporal, sha256Hex } from '../utils/astroTime.js';
import { parseAstrocatsJson } from './astrocatsParser.js';

export const DEFAULT_OBSERVATION_SOURCES = [
  { source_code: 'astrocats', config_version: 1, display_name: 'AstroCats Open Supernova Catalog Archive', survey_class: 'ARCHIVE_CATALOG', instrument: 'multi', base_url: 'https://github.com/astrocatalogs', rate_limit_requests: 1000, rate_limit_window_sec: 60, status: 'ACTIVE' },
  { source_code: 'sne_space', config_version: 1, display_name: 'sne.space Live Event API', survey_class: 'CATALOG_API', instrument: 'multi', base_url: 'https://sne.space', rate_limit_requests: 120, rate_limit_window_sec: 60, status: 'ACTIVE' },
  { source_code: 'tns_archive', config_version: 1, display_name: 'Transient Name Server Reports Archive', survey_class: 'ARCHIVE_CATALOG', instrument: 'multi', base_url: 'https://www.wis-tns.org', rate_limit_requests: 30, rate_limit_window_sec: 60, status: 'ACTIVE' },
  { source_code: 'fink_ztf', config_version: 1, display_name: 'Fink ZTF Historical & Live Alert Stream', survey_class: 'ZTF_BROKER', instrument: 'ZTF', base_url: 'https://api.ztf.fink-portal.org', rate_limit_requests: 60, rate_limit_window_sec: 60, status: 'ACTIVE' },
  { source_code: 'fink_lsst', config_version: 1, display_name: 'Fink Vera C. Rubin LSST Alert Stream', survey_class: 'LSST_BROKER', instrument: 'LSSTCam', base_url: 'https://api.lsst.fink-portal.org', rate_limit_requests: 60, rate_limit_window_sec: 60, status: 'ACTIVE' },
  { source_code: 'alerce_ztf', config_version: 1, display_name: 'ALeRCE ZTF Alert Broker', survey_class: 'ZTF_BROKER', instrument: 'ZTF', base_url: 'https://api.alerce.online', rate_limit_requests: 60, rate_limit_window_sec: 60, status: 'ACTIVE' },
  { source_code: 'lasair_sql', config_version: 1, display_name: 'Lasair ZTF SQL & TNS Crossmatch Mirror', survey_class: 'ZTF_BROKER', instrument: 'ZTF', base_url: 'https://lasair-ztf.lsst.ac.uk', rate_limit_requests: 30, rate_limit_window_sec: 60, status: 'ACTIVE' },
];

/**
 * Dedupe key rules:
 *   - Identical redelivery (same origin_object_id + source_code + sourceRecordId + reductionId) -> deduplicated!
 *   - Different reductions of the SAME exposure (same exposureKey, different reductionId) -> BOTH RETAINED!
 *   - Independent measurements from different surveys/sources -> BOTH RETAINED!
 */
function photDedupeKey(originObjectId, sourceCode, p) {
  const red = p.reductionId ? String(p.reductionId) : '';
  if (p.sourceRecordId) {
    return sha256Hex(`PHOT|${originObjectId}|${sourceCode}|id:${p.sourceRecordId}|red:${red}`);
  }
  const mjd = Number(p.observedMjd).toFixed(5);
  const mag = p.mag !== null && p.mag !== undefined ? Number(p.mag).toFixed(4) : 'null';
  const err = p.magErr !== null && p.magErr !== undefined ? Number(p.magErr).toFixed(4) : 'null';
  const flux = p.fluxUjy !== null && p.fluxUjy !== undefined ? Number(p.fluxUjy).toFixed(4) : 'null';
  return sha256Hex(`PHOT|${originObjectId}|${sourceCode}|${p.survey || ''}|${p.instrument || ''}|${p.exposureKey || ''}|${red}|${mjd}|${p.band || ''}|${mag}|${err}|${flux}`);
}

function nonDetDedupeKey(originObjectId, sourceCode, n) {
  const red = n.reductionId ? String(n.reductionId) : '';
  if (n.sourceRecordId) {
    return sha256Hex(`NONDET|${originObjectId}|${sourceCode}|id:${n.sourceRecordId}|red:${red}`);
  }
  const mjd = Number(n.observedMjd).toFixed(5);
  const lim = Number(n.limitMag).toFixed(4);
  return sha256Hex(`NONDET|${originObjectId}|${sourceCode}|${n.survey || ''}|${n.instrument || ''}|${n.exposureKey || ''}|${red}|${mjd}|${n.band || ''}|${lim}`);
}

function specDedupeKey(originObjectId, sourceCode, s) {
  const idPart = s.sourceRecordId || s.filename || `${s.instrument || ''}|${s.observedMjd ?? 'na'}|${s.nPoints}`;
  return sha256Hex(`SPEC|${originObjectId}|${sourceCode}|${idPart}`);
}

function classDedupeKey(originObjectId, sourceCode, c) {
  if (c.sourceRecordId) {
    return sha256Hex(`CLS|${originObjectId}|${sourceCode}|id:${c.sourceRecordId}`);
  }
  return sha256Hex(`CLS|${originObjectId}|${sourceCode}|${c.classificationKind}|${c.classifierName}|${c.claimedClass}|${c.observedMjd ?? ''}|${c.publishedAt ?? ''}|${c.sourceCitation || ''}`);
}

function hostDedupeKey(originObjectId, sourceCode, h) {
  if (h.sourceRecordId) {
    return sha256Hex(`HOST|${originObjectId}|${sourceCode}|id:${h.sourceRecordId}`);
  }
  return sha256Hex(`HOST|${originObjectId}|${sourceCode}|${h.hostName || ''}|${h.sherlockClass || ''}|${h.sourceCitation || ''}`);
}

function normalizeBroadSnClass(raw) {
  const s = String(raw || '').toUpperCase().replace(/^SN\s*/, '').trim();
  if (!s) return null;
  if (s.startsWith('IA')) return 'IA';
  if (s.startsWith('IB') || s.startsWith('IC') || s.startsWith('IBC')) return 'IBC';
  if (s.startsWith('II')) return 'II';
  if (s.startsWith('SLSN')) return 'SLSN';
  if (s.startsWith('TDE')) return 'TDE';
  if (s.startsWith('AGN') || s.startsWith('QSO')) return 'AGN';
  if (s.startsWith('CV')) return 'CV';
  return s;
}

function resolvePubSource(tri, explicitPubSource) {
  if (tri.published_at_status !== 'KNOWN') return 'UNKNOWN';
  return explicitPubSource || 'EXPLICIT_UPSTREAM_TIMESTAMP';
}

/**
 * High-throughput PostgreSQL Bulk Importer, Scientific Conflict Classifier,
 * Retrieval Status Tracker, and Durable Source Cursor Manager.
 */
export class BulkImporter {
  constructor({ adminPool, schemaName, rsmClient, cycloRunner, identityResolver }) {
    this.adminPool = adminPool;
    this.schemaName = schemaName;
    this.rsmClient = rsmClient;
    this.cycloRunner = cycloRunner;
    this.identityResolver = identityResolver;
    this._bootstrapped = null;
  }

  async ensureBootstrapped() {
    if (this._bootstrapped) return this._bootstrapped;

    const existingEnt = await this.adminPool.query(
      `SELECT ei.id FROM "${this.schemaName}".elementum_instance ei
       JOIN "${this.schemaName}".elementum e ON e.id = ei.elementum_id
       WHERE e.name = 'Entity'
       ORDER BY ei.created_at ASC LIMIT 1`
    );

    let entityId;
    if (existingEnt.rows.length > 0) {
      entityId = existingEnt.rows[0].id;
    } else {
      const ent = await this.rsmClient.createInstance('Entity', {
        name: 'sne.space Historical Discovery Observatory',
        entity_type: 'OBSERVATORY',
        status: 'ACTIVE',
      });
      entityId = ent.id;
    }

    let formTemplateId;
    const ftRes = await this.adminPool.query(
      `SELECT ei.id FROM "${this.schemaName}".elementum_instance ei
       JOIN "${this.schemaName}".elementum e ON e.id = ei.elementum_id
       WHERE e.name = 'FormTemplate' ORDER BY ei.created_at ASC LIMIT 1`
    );
    if (ftRes.rows.length > 0) {
      formTemplateId = ftRes.rows[0].id;
    } else {
      const meta = await this.rsmClient.getMeta();
      const propMap = meta.propertiesByElemName.get('FormTemplate') || new Map();
      const safeProps = {};
      for (const [k, v] of Object.entries({ name: 'OBSERVATORY_BATCH_V2', code: 'OBSERVATORY_BATCH_V2', status: 'ACTIVE' })) {
        if (propMap.has(k)) safeProps[k] = v;
      }
      const ft = await this.rsmClient.createInstance('FormTemplate', safeProps, { antecedentIds: [entityId] });
      formTemplateId = ft.id;
    }

    const sourcesByCode = new Map();
    for (const src of DEFAULT_OBSERVATION_SOURCES) {
      const key = `${src.source_code}:v${src.config_version}`;
      const found = await this.adminPool.query(
        `SELECT instance_id FROM "${this.schemaName}".composite_uniqueness_guard
         WHERE scope = 'observation_source' AND composite_key = $1`,
        [key]
      );
      if (found.rows.length > 0) {
        sourcesByCode.set(src.source_code, { id: found.rows[0].instance_id, ...src });
      } else {
        const inst = await this.rsmClient.createInstance('ObservationSource', src, {
          antecedentIds: [entityId],
          uniqueScope: 'observation_source',
          uniqueKey: key,
        });
        sourcesByCode.set(src.source_code, { id: inst.id, ...src });
      }
    }

    this._bootstrapped = { entityId, formTemplateId, sourcesByCode };
    return this._bootstrapped;
  }

  /**
   * Import a batch of normalized Observatory bundles in PostgreSQL inside a single
   * native RSM Cyclo (`CYCLO_BULK_ARCHIVE_IMPORT` or `CYCLO_CONTINUOUS_OBSERVE`).
   *
   * Correctly distinguishes:
   *   - COMPLETE_WITH_DATA (gap_detected = false)
   *   - COMPLETE_EMPTY     (source succeeded with 0 rows -> gap_detected = FALSE!)
   *   - PARTIAL_TRUNCATED  (returned >= requestedLimit -> gap_detected = TRUE!)
   *   - FAILED_ERROR       (upstream error -> gap_detected = TRUE!)
   */
  async importBundles({
    sourceCode,
    bundles = [],
    idempotencyKey = `batch_${crypto.randomUUID()}`,
    ingestMode = 'HISTORICAL_BULK',
    survey = null,
    windowStartAt = null,
    windowEndAt = null,
    retrievalStatus = null,
    requestedLimit = null,
    upstreamReturned = null,
    cursorName = 'default',
    cursorBefore = null,
    cursorAfter = null,
    gapDetected = null,
    gapReason = null,
    allowSourceBackedMerge = true,
  }) {
    const boot = await this.ensureBootstrapped();
    const src = boot.sourcesByCode.get(sourceCode);
    if (!src) throw new Error(`Unknown ObservationSource: ${sourceCode}`);

    const receiptCheck = await this.adminPool.query(
      `SELECT capture_record_id, item_count FROM "${this.schemaName}".delivery_receipt
       WHERE source_id = $1 AND delivery_idempotency_key = $2`,
      [sourceCode, idempotencyKey]
    );
    if (receiptCheck.rows.length > 0) {
      return {
        alreadyIngested: true,
        sourceCode,
        idempotencyKey,
        captureRecordId: receiptCheck.rows[0].capture_record_id,
        previousCount: receiptCheck.rows[0].item_count,
      };
    }

    const effUpstreamReturned = upstreamReturned !== null ? Number(upstreamReturned) : bundles.length;
    let effStatus = retrievalStatus;
    if (!effStatus) {
      if (requestedLimit !== null && Number(requestedLimit) > 0 && effUpstreamReturned >= Number(requestedLimit)) {
        effStatus = 'PARTIAL_TRUNCATED';
      } else if (effUpstreamReturned === 0) {
        effStatus = 'COMPLETE_EMPTY';
      } else {
        effStatus = 'COMPLETE_WITH_DATA';
      }
    }
    const effGap = gapDetected !== null
      ? Boolean(gapDetected)
      : (effStatus === 'PARTIAL_TRUNCATED' || effStatus === 'FAILED_ERROR');
    const effGapReason = gapReason || (
      effStatus === 'PARTIAL_TRUNCATED'
        ? `Incomplete pagination: upstream returned ${effUpstreamReturned} rows matching requested limit ${requestedLimit}`
        : (effStatus === 'FAILED_ERROR' ? `Source retrieval failed for ${sourceCode}` : null)
    );

    const cycloName = ingestMode === 'LIVE' ? 'CYCLO_CONTINUOUS_OBSERVE' : 'CYCLO_BULK_ARCHIVE_IMPORT';
    const attemptKey = `att_${crypto.randomUUID().slice(0, 12)}`;
    const coverageKey = `cov_${sourceCode}_${crypto.randomUUID().slice(0, 10)}`;
    const payloadSha = sha256Hex({ sourceCode, count: bundles.length, idempotencyKey });

    let attemptInst;
    let captureRecordInst;
    let coverageInst;

    const stats = {
      targetsSeen: 0,
      targetsCreated: 0,
      candidateMatchesRecorded: 0,
      mergesExecuted: 0,
      photometryAdded: 0,
      nonDetectionsAdded: 0,
      spectraAdded: 0,
      classificationsAdded: 0,
      hostAssociationsAdded: 0,
      duplicatesSkipped: 0,
      conflictsDetected: 0,
      retrievalStatus: effStatus,
      gapDetected: effGap,
      objectIds: [],
    };

    const cyclo = await this.cycloRunner.executeCyclo(cycloName, [
      {
        beforePraxis: async () => {
          attemptInst = await this.rsmClient.createInstance(
            'SurveyIngestAttempt',
            {
              attempt_key: attemptKey,
              idempotency_key: idempotencyKey,
              source_code: sourceCode,
              ingest_mode: ingestMode,
              status: 'AUTHORIZED',
              payload_sha256: payloadSha,
              step_marker: 'AUTHORIZED',
            },
            {
              antecedentIds: [boot.entityId, src.id],
              uniqueScope: 'ingest_attempt',
              uniqueKey: `${sourceCode}:${idempotencyKey}`,
            }
          );
        },
        sourceInstanceId: src.id,
        targetInstanceId: () => attemptInst.id,
      },
      {
        beforePraxis: async () => {
          const meta = await this.rsmClient.getMeta();
          const crMap = meta.propertiesByElemName.get('CaptureRecord') || new Map();
          const crProps = {};
          if (crMap.has('status')) crProps.status = 'CAPTURED';
          if (crMap.has('name')) crProps.name = `batch_${attemptKey}`;
          captureRecordInst = await this.rsmClient.createInstance('CaptureRecord', crProps, {
            antecedentIds: [boot.formTemplateId],
          });
        },
        sourceInstanceId: () => attemptInst.id,
        targetInstanceId: () => captureRecordInst.id,
      },
      {
        beforePraxis: async () => {
          const client = await this.adminPool.connect();
          const touchedCanonicalIds = new Set();
          let maxMjdSeen = null;
          let maxPubSeen = null;
          try {
            await client.query('BEGIN');

            for (const b of bundles) {
              if (!b || !b.target) continue;
              stats.targetsSeen += 1;

              const idRes = await this.identityResolver.resolveOrCreateObject(
                {
                  ...b.target,
                  sourceCode: b.sourceCode || sourceCode,
                  batchCaptureRecordId: captureRecordInst.id,
                },
                {
                  client,
                  allowSourceBackedMerge,
                }
              );
              const objectId = idRes.objectId;
              touchedCanonicalIds.add(objectId);
              if (idRes.created) stats.targetsCreated += 1;
              stats.candidateMatchesRecorded += idRes.candidateMatches.length;
              stats.mergesExecuted += idRes.mergesExecuted.length;

              const srcCode = b.sourceCode || sourceCode;

              if (Array.isArray(b.photometry) && b.photometry.length > 0) {
                for (const p of b.photometry) {
                  if (Number.isFinite(Number(p.observedMjd)) && (maxMjdSeen === null || Number(p.observedMjd) > maxMjdSeen)) {
                    maxMjdSeen = Number(p.observedMjd);
                  }
                  if (p.publishedAt && (!maxPubSeen || p.publishedAt > maxPubSeen)) maxPubSeen = p.publishedAt;
                }
                const { inserted, skipped } = await this._bulkInsertPhotometry(client, objectId, srcCode, captureRecordInst.id, b.photometry);
                stats.photometryAdded += inserted;
                stats.duplicatesSkipped += skipped;
              }

              if (Array.isArray(b.nonDetections) && b.nonDetections.length > 0) {
                const { inserted, skipped } = await this._bulkInsertNonDetections(client, objectId, srcCode, captureRecordInst.id, b.nonDetections);
                stats.nonDetectionsAdded += inserted;
                stats.duplicatesSkipped += skipped;
              }

              if (Array.isArray(b.spectra) && b.spectra.length > 0) {
                const { inserted, skipped } = await this._bulkInsertSpectra(client, objectId, srcCode, captureRecordInst.id, b.spectra);
                stats.spectraAdded += inserted;
                stats.duplicatesSkipped += skipped;
              }

              if (Array.isArray(b.classifications) && b.classifications.length > 0) {
                const { inserted, skipped } = await this._bulkInsertClassifications(client, objectId, srcCode, captureRecordInst.id, b.classifications);
                stats.classificationsAdded += inserted;
                stats.duplicatesSkipped += skipped;
              }

              if (Array.isArray(b.hostAssociations) && b.hostAssociations.length > 0) {
                const { inserted, skipped } = await this._bulkInsertHosts(client, objectId, srcCode, captureRecordInst.id, b.hostAssociations);
                stats.hostAssociationsAdded += inserted;
                stats.duplicatesSkipped += skipped;
              }
            }

            for (const cid of touchedCanonicalIds) {
              stats.conflictsDetected += await this._detectConflictsForObject(client, cid);
            }

            stats.objectIds = [...touchedCanonicalIds];
            const totalAdded =
              stats.photometryAdded +
              stats.nonDetectionsAdded +
              stats.spectraAdded +
              stats.classificationsAdded +
              stats.hostAssociationsAdded;

            // Update durable per-source cursor atomically inside the same transaction
            await client.query(
              `INSERT INTO public.obs_source_cursors
                 (project_schema, source_code, cursor_name, last_cursor_value, last_observed_mjd,
                  last_published_at, imported_total_count, last_retrieval_status, updated_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
               ON CONFLICT (project_schema, source_code, cursor_name) DO UPDATE
               SET last_cursor_value = COALESCE(EXCLUDED.last_cursor_value, public.obs_source_cursors.last_cursor_value),
                   last_observed_mjd = GREATEST(COALESCE(public.obs_source_cursors.last_observed_mjd, -1e9), COALESCE(EXCLUDED.last_observed_mjd, -1e9)),
                   last_published_at = GREATEST(COALESCE(public.obs_source_cursors.last_published_at, '1900-01-01T00:00:00Z'::timestamptz), COALESCE(EXCLUDED.last_published_at, '1900-01-01T00:00:00Z'::timestamptz)),
                   imported_total_count = public.obs_source_cursors.imported_total_count + EXCLUDED.imported_total_count,
                   last_retrieval_status = EXCLUDED.last_retrieval_status,
                   updated_at = now()`,
              [this.schemaName, sourceCode, cursorName, cursorAfter || null, maxMjdSeen, maxPubSeen, totalAdded, effStatus]
            );

            await client.query(
              `INSERT INTO "${this.schemaName}".delivery_receipt
                 (source_id, delivery_idempotency_key, attempt_key, capture_record_id, item_count)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (source_id, delivery_idempotency_key) DO NOTHING`,
              [sourceCode, idempotencyKey, attemptKey, captureRecordInst.id, totalAdded]
            );

            await client.query('COMMIT');
          } catch (err) {
            await client.query('ROLLBACK');
            throw err;
          } finally {
            client.release();
          }

          const totalAdded =
            stats.photometryAdded +
            stats.nonDetectionsAdded +
            stats.spectraAdded +
            stats.classificationsAdded +
            stats.hostAssociationsAdded;

          await this.rsmClient.updateProperties('SurveyIngestAttempt', attemptInst.id, {
            status: effStatus === 'FAILED_ERROR' ? 'FAILED' : 'INGESTED',
            records_added: totalAdded,
            error_detail: effStatus === 'FAILED_ERROR' ? effGapReason : null,
            step_marker: effStatus === 'FAILED_ERROR' ? 'FAILED' : 'COMMITTED',
          });
        },
        sourceInstanceId: () => captureRecordInst.id,
        targetInstanceId: () => attemptInst.id,
      },
      {
        beforePraxis: async () => {
          const totalAdded =
            stats.photometryAdded +
            stats.nonDetectionsAdded +
            stats.spectraAdded +
            stats.classificationsAdded +
            stats.hostAssociationsAdded;

          coverageInst = await this.rsmClient.createInstance(
            'ObservationCoverage',
            {
              coverage_key: coverageKey,
              survey: survey || src.display_name,
              window_start_iso: windowStartAt || null,
              window_end_iso: windowEndAt || new Date().toISOString(),
              targets_seen: stats.targetsSeen,
              records_ingested: totalAdded,
              duplicates_skipped: stats.duplicatesSkipped,
              conflicts_detected: stats.conflictsDetected,
              gap_detected: effGap,
              gap_reason: effGapReason,
              status: 'DRAFT',
            },
            {
              antecedentIds: [boot.entityId, src.id, attemptInst.id, captureRecordInst.id],
              uniqueScope: 'observation_coverage',
              uniqueKey: coverageKey,
            }
          );

          await this.adminPool.query(
            `INSERT INTO public.obs_coverage
               (project_schema, coverage_key, source_code, survey, window_start_at, window_end_at,
                targets_seen, records_ingested, duplicates_skipped, conflicts_detected,
                gap_detected, gap_reason, retrieval_status, requested_limit, upstream_returned,
                cursor_before, cursor_after, batch_capture_record_id, rsm_instance_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
             ON CONFLICT (project_schema, coverage_key) DO NOTHING`,
            [
              this.schemaName,
              coverageKey,
              sourceCode,
              survey || src.display_name,
              windowStartAt || null,
              windowEndAt || new Date().toISOString(),
              stats.targetsSeen,
              totalAdded,
              stats.duplicatesSkipped,
              stats.conflictsDetected,
              effGap,
              effGapReason,
              effStatus,
              requestedLimit !== null ? Number(requestedLimit) : null,
              effUpstreamReturned,
              cursorBefore || null,
              cursorAfter || null,
              captureRecordInst.id,
              coverageInst.id,
            ]
          );
        },
        sourceInstanceId: () => attemptInst.id,
        targetInstanceId: () => coverageInst.id,
        afterPraxis: async () => {
          await this.rsmClient.updateProperties('ObservationCoverage', coverageInst.id, { status: 'FINALIZED' });
        },
      },
    ]);

    return {
      alreadyIngested: false,
      sourceCode,
      idempotencyKey,
      attemptId: attemptInst.id,
      captureRecordId: captureRecordInst.id,
      coverageKey,
      retrievalStatus: effStatus,
      gapDetected: effGap,
      stats,
      cyclo,
    };
  }

  async importAstrocatsDirectory(dirPath, { maxFiles = Infinity, chunkSize = 50, sourceCode = 'astrocats', failAfterChunk = null } = {}) {
    const jsonFiles = [];
    const walk = async (dir) => {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        if (jsonFiles.length >= maxFiles) return;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name.startsWith('.') || e.name === 'node_modules') continue;
          await walk(full);
        } else if (e.isFile() && e.name.endsWith('.json')) {
          if (e.name.includes('catalog') || e.name.includes('names')) continue;
          jsonFiles.push(full);
        }
      }
    };
    await walk(dirPath);

    const summary = {
      dirPath,
      filesScanned: jsonFiles.length,
      filesParsed: 0,
      filesFailed: 0,
      chunksCommitted: 0,
      chunksSkippedAlreadyIngested: 0,
      targetsCreated: 0,
      photometryAdded: 0,
      nonDetectionsAdded: 0,
      spectraAdded: 0,
      classificationsAdded: 0,
      hostAssociationsAdded: 0,
      duplicatesSkipped: 0,
      conflictsDetected: 0,
    };

    for (let i = 0; i < jsonFiles.length; i += chunkSize) {
      const chunkIdx = Math.floor(i / chunkSize);
      if (failAfterChunk !== null && chunkIdx === failAfterChunk) {
        throw new Error(`SIMULATED_INTERRUPTION_AT_CHUNK_${chunkIdx}`);
      }

      const slice = jsonFiles.slice(i, i + chunkSize);
      const bundles = [];
      for (const fp of slice) {
        try {
          const text = await fs.readFile(fp, 'utf8');
          const parsed = parseAstrocatsJson(JSON.parse(text), {
            sourceCode,
            fallbackName: path.basename(fp, '.json'),
          });
          if (parsed) {
            bundles.push(parsed);
            summary.filesParsed += 1;
          } else {
            summary.filesFailed += 1;
          }
        } catch {
          summary.filesFailed += 1;
        }
      }
      if (bundles.length === 0) continue;

      const chunkKey = `astrocats_dir:${sha256Hex(`${dirPath}|${i}|${slice.map((s) => path.basename(s)).join(',')}`).slice(0, 24)}`;
      const res = await this.importBundles({
        sourceCode,
        bundles,
        idempotencyKey: chunkKey,
        ingestMode: 'HISTORICAL_BULK',
        survey: 'AstroCats-Archive',
        cursorName: `dir:${path.basename(dirPath)}`,
        cursorBefore: String(i),
        cursorAfter: String(i + slice.length),
      });
      if (res.alreadyIngested) {
        summary.chunksSkippedAlreadyIngested += 1;
      } else {
        summary.chunksCommitted += 1;
        if (res.stats) {
          summary.targetsCreated += res.stats.targetsCreated;
          summary.photometryAdded += res.stats.photometryAdded;
          summary.nonDetectionsAdded += res.stats.nonDetectionsAdded;
          summary.spectraAdded += res.stats.spectraAdded;
          summary.classificationsAdded += res.stats.classificationsAdded;
          summary.hostAssociationsAdded += res.stats.hostAssociationsAdded;
          summary.duplicatesSkipped += res.stats.duplicatesSkipped;
          summary.conflictsDetected += res.stats.conflictsDetected;
        }
      }
    }

    return summary;
  }

  async _bulkInsertPhotometry(client, originObjectId, sourceCode, captureRecordId, rows) {
    let inserted = 0;
    let skipped = 0;
    const CHUNK = 150;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const slice = rows.slice(i, i + CHUNK);
      const values = [];
      const placeholders = [];
      let pIdx = 1;

      for (const r of slice) {
        const tri = normalizeTriTemporal({
          observedMjd: r.observedMjd,
          observedAt: r.observedAt,
          publishedAt: r.publishedAt,
          ingestedAt: r.ingestedAt,
        });
        if (tri.observed_mjd === null || !tri.observed_at) { skipped += 1; continue; }
        const dKey = photDedupeKey(originObjectId, sourceCode, r);
        const rawStr = JSON.stringify(r.rawJson || r);
        const sha = sha256Hex(rawStr);
        const pubSource = resolvePubSource(tri, r.publishedAtSource);
        const provLayer = r.provenanceLayer || 'SURVEY_ORIGINAL';

        placeholders.push(
          `(${Array.from({ length: 31 }, () => `$${pIdx++}`).join(',')})`
        );
        values.push(
          this.schemaName, dKey, originObjectId, sourceCode, r.sourceRecordId || null,
          String(r.survey || sourceCode), r.telescope || null, r.instrument || null,
          String(r.band || 'unknown'), r.magSystem || null,
          r.mag ?? null, r.magErr ?? null, r.fluxUjy ?? null, r.fluxErrUjy ?? null, r.zeropoint ?? null,
          Boolean(r.isForcedPhot), r.sgscore1 ?? null, r.drb ?? null, r.sourceCitation || null,
          tri.observed_mjd, tri.observed_at, tri.published_at, tri.published_at_status,
          pubSource, provLayer, r.exposureKey || null, r.reductionId || null,
          tri.ingested_at, rawStr, sha, captureRecordId
        );
      }

      if (placeholders.length === 0) continue;
      const res = await client.query(
        `INSERT INTO public.obs_photometry
           (project_schema, dedupe_key, origin_object_id, source_code, source_record_id,
            survey, telescope, instrument, band, mag_system,
            mag, mag_err, flux_ujy, flux_err_ujy, zeropoint,
            is_forced_phot, sgscore1, drb, source_citation,
            observed_mjd, observed_at, published_at, published_at_status,
            published_at_source, provenance_layer, exposure_key, reduction_id,
            ingested_at, raw_json, payload_sha256, batch_capture_record_id)
         VALUES ${placeholders.join(',')}
         ON CONFLICT (project_schema, dedupe_key) DO NOTHING`,
        values
      );
      inserted += res.rowCount;
      skipped += placeholders.length - res.rowCount;
    }
    return { inserted, skipped };
  }

  async _bulkInsertNonDetections(client, originObjectId, sourceCode, captureRecordId, rows) {
    let inserted = 0;
    let skipped = 0;
    const CHUNK = 150;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const slice = rows.slice(i, i + CHUNK);
      const values = [];
      const placeholders = [];
      let pIdx = 1;

      for (const r of slice) {
        const tri = normalizeTriTemporal({
          observedMjd: r.observedMjd,
          observedAt: r.observedAt,
          publishedAt: r.publishedAt,
          ingestedAt: r.ingestedAt,
        });
        if (tri.observed_mjd === null || !tri.observed_at || !Number.isFinite(Number(r.limitMag))) {
          skipped += 1;
          continue;
        }
        const dKey = nonDetDedupeKey(originObjectId, sourceCode, r);
        const rawStr = JSON.stringify(r.rawJson || r);
        const sha = sha256Hex(rawStr);
        const pubSource = resolvePubSource(tri, r.publishedAtSource);
        const provLayer = r.provenanceLayer || 'SURVEY_ORIGINAL';

        placeholders.push(`(${Array.from({ length: 26 }, () => `$${pIdx++}`).join(',')})`);
        values.push(
          this.schemaName, dKey, originObjectId, sourceCode, r.sourceRecordId || null,
          String(r.survey || sourceCode), r.telescope || null, r.instrument || null,
          String(r.band || 'unknown'), r.magSystem || null,
          Number(r.limitMag), r.limitSigma ?? null, Boolean(r.isForcedPhot), r.sourceCitation || null,
          tri.observed_mjd, tri.observed_at, tri.published_at, tri.published_at_status,
          pubSource, provLayer, r.exposureKey || null, r.reductionId || null,
          tri.ingested_at, rawStr, sha, captureRecordId
        );
      }

      if (placeholders.length === 0) continue;
      const res = await client.query(
        `INSERT INTO public.obs_non_detections
           (project_schema, dedupe_key, origin_object_id, source_code, source_record_id,
            survey, telescope, instrument, band, mag_system,
            limit_mag, limit_sigma, is_forced_phot, source_citation,
            observed_mjd, observed_at, published_at, published_at_status,
            published_at_source, provenance_layer, exposure_key, reduction_id,
            ingested_at, raw_json, payload_sha256, batch_capture_record_id)
         VALUES ${placeholders.join(',')}
         ON CONFLICT (project_schema, dedupe_key) DO NOTHING`,
        values
      );
      inserted += res.rowCount;
      skipped += placeholders.length - res.rowCount;
    }
    return { inserted, skipped };
  }

  async _bulkInsertSpectra(client, originObjectId, sourceCode, captureRecordId, rows) {
    let inserted = 0;
    let skipped = 0;
    for (const r of rows) {
      const tri = normalizeTriTemporal({
        observedMjd: r.observedMjd,
        observedAt: r.observedAt,
        publishedAt: r.publishedAt,
        ingestedAt: r.ingestedAt,
      });
      const dKey = specDedupeKey(originObjectId, sourceCode, r);
      const rawStr = JSON.stringify(r.rawJson || {});
      const dataStr = JSON.stringify(r.dataJson || []);
      const sha = sha256Hex({ meta: rawStr, nPoints: r.nPoints || 0 });
      const pubSource = resolvePubSource(tri, r.publishedAtSource);
      const provLayer = r.provenanceLayer || 'SURVEY_ORIGINAL';

      const res = await client.query(
        `INSERT INTO public.obs_spectra
           (project_schema, dedupe_key, origin_object_id, source_code, source_record_id,
            survey, telescope, instrument, filename, observer, reducer,
            wavelength_min, wavelength_max, wavelength_unit, flux_unit, n_points, redshift,
            data_json, source_citation, observed_mjd, observed_at,
            published_at, published_at_status, published_at_source, provenance_layer,
            ingested_at, raw_json, payload_sha256, batch_capture_record_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29)
         ON CONFLICT (project_schema, dedupe_key) DO NOTHING`,
        [
          this.schemaName, dKey, originObjectId, sourceCode, r.sourceRecordId || null,
          r.survey || null, r.telescope || null, r.instrument || null,
          r.filename || null, r.observer || null, r.reducer || null,
          r.wavelengthMin ?? null, r.wavelengthMax ?? null, r.wavelengthUnit || null,
          r.fluxUnit || null, Number(r.nPoints || 0), r.redshift ?? null,
          dataStr, r.sourceCitation || null, tri.observed_mjd, tri.observed_at,
          tri.published_at, tri.published_at_status, pubSource, provLayer,
          tri.ingested_at, rawStr, sha, captureRecordId,
        ]
      );
      if (res.rowCount > 0) inserted += 1;
      else skipped += 1;
    }
    return { inserted, skipped };
  }

  async _bulkInsertClassifications(client, originObjectId, sourceCode, captureRecordId, rows) {
    let inserted = 0;
    let skipped = 0;
    for (const r of rows) {
      if (!r.claimedClass) { skipped += 1; continue; }
      const tri = normalizeTriTemporal({
        observedMjd: r.observedMjd,
        observedAt: r.observedAt,
        publishedAt: r.publishedAt,
        ingestedAt: r.ingestedAt,
      });
      const dKey = classDedupeKey(originObjectId, sourceCode, r);
      const rawStr = JSON.stringify(r.rawJson || r);
      const sha = sha256Hex(rawStr);
      const pubSource = resolvePubSource(tri, r.publishedAtSource);
      const provLayer = r.provenanceLayer || (r.classificationKind === 'PHOTOMETRIC_BROKER' ? 'BROKER_DERIVED_ML' : 'EXTERNAL_CATALOG_JOIN');

      const res = await client.query(
        `INSERT INTO public.obs_classifications
           (project_schema, dedupe_key, origin_object_id, source_code, source_record_id,
            claimed_class, classification_kind, classifier_name, classifier_version,
            probability, redshift, source_citation, observed_mjd, observed_at,
            published_at, published_at_status, published_at_source, provenance_layer,
            ingested_at, raw_json, payload_sha256, batch_capture_record_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
         ON CONFLICT (project_schema, dedupe_key) DO NOTHING`,
        [
          this.schemaName, dKey, originObjectId, sourceCode, r.sourceRecordId || null,
          String(r.claimedClass), r.classificationKind || 'CATALOG_CLAIM',
          String(r.classifierName || sourceCode), r.classifierVersion || null,
          r.probability ?? null, r.redshift ?? null, r.sourceCitation || null,
          tri.observed_mjd, tri.observed_at,
          tri.published_at, tri.published_at_status, pubSource, provLayer,
          tri.ingested_at, rawStr, sha, captureRecordId,
        ]
      );
      if (res.rowCount > 0) inserted += 1;
      else skipped += 1;
    }
    return { inserted, skipped };
  }

  async _bulkInsertHosts(client, originObjectId, sourceCode, captureRecordId, rows) {
    let inserted = 0;
    let skipped = 0;
    for (const r of rows) {
      const tri = normalizeTriTemporal({
        observedAt: r.observedAt,
        publishedAt: r.publishedAt,
        ingestedAt: r.ingestedAt,
      });
      const dKey = hostDedupeKey(originObjectId, sourceCode, r);
      const rawStr = JSON.stringify(r.rawJson || r);
      const sha = sha256Hex(rawStr);
      const pubSource = resolvePubSource(tri, r.publishedAtSource);
      const provLayer = r.provenanceLayer || 'EXTERNAL_CATALOG_JOIN';

      const res = await client.query(
        `INSERT INTO public.obs_host_associations
           (project_schema, dedupe_key, origin_object_id, source_code, source_record_id,
            host_name, host_ra_deg, host_dec_deg, angular_sep_arcsec, physical_sep_kpc,
            host_redshift, direct_dist_mpc, sherlock_class, association_probability,
            source_citation, observed_at, published_at, published_at_status,
            published_at_source, provenance_layer, ingested_at, raw_json, payload_sha256, batch_capture_record_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)
         ON CONFLICT (project_schema, dedupe_key) DO NOTHING`,
        [
          this.schemaName, dKey, originObjectId, sourceCode, r.sourceRecordId || null,
          r.hostName || null, r.hostRaDeg ?? null, r.hostDecDeg ?? null,
          r.angularSepArcsec ?? null, r.physicalSepKpc ?? null,
          r.hostRedshift ?? null, r.directDistMpc ?? null,
          r.sherlockClass || null, r.associationProbability ?? null,
          r.sourceCitation || null, tri.observed_at,
          tri.published_at, tri.published_at_status, pubSource, provLayer,
          tri.ingested_at, rawStr, sha, captureRecordId,
        ]
      );
      if (res.rowCount > 0) inserted += 1;
      else skipped += 1;
    }
    return { inserted, skipped };
  }

  /**
   * Scientific Conflict Classifier:
   *   Distinguishes CANDIDATE_DISCREPANCY (e.g. different mag system AB vs Vega, different instrument/filter
   *   response curve, missing uncertainties, forced vs alert phot) from ESTABLISHED_CONTRADICTION
   *   (same known mag_system + same instrument/survey + finite uncertainties + >5-sigma and >0.35 mag offset,
   *   OR incompatible spectroscopic classifications).
   */
  async _detectConflictsForObject(client, canonicalObjectId) {
    const clusterIds = await this.identityResolver.getClusterObjectIds(canonicalObjectId, client);
    if (clusterIds.length === 0) return 0;
    let detected = 0;

    const photConflicts = await client.query(
      `SELECT a.obs_id AS id_a, b.obs_id AS id_b,
              a.source_code AS src_a, b.source_code AS src_b,
              a.survey AS survey_a, b.survey AS survey_b,
              a.instrument AS inst_a, b.instrument AS inst_b,
              a.mag_system AS sys_a, b.mag_system AS sys_b,
              a.is_forced_phot AS forced_a, b.is_forced_phot AS forced_b,
              a.band, a.observed_mjd AS mjd_a, b.observed_mjd AS mjd_b,
              a.mag AS mag_a, b.mag AS mag_b,
              a.mag_err AS err_a, b.mag_err AS err_b,
              ABS(a.mag - b.mag) AS delta_mag
       FROM public.obs_photometry a
       JOIN public.obs_photometry b
         ON a.project_schema = b.project_schema
        AND a.obs_id < b.obs_id
        AND LOWER(a.band) = LOWER(b.band)
        AND ABS(a.observed_mjd - b.observed_mjd) <= 0.05
        AND a.mag IS NOT NULL AND b.mag IS NOT NULL
        AND ABS(a.mag - b.mag) > 0.35
        AND (a.source_code <> b.source_code OR COALESCE(a.survey,'') <> COALESCE(b.survey,'') OR COALESCE(a.reduction_id,'') <> COALESCE(b.reduction_id,''))
       WHERE a.project_schema = $1
         AND a.origin_object_id = ANY($2::uuid[])
         AND b.origin_object_id = ANY($2::uuid[])
       LIMIT 25`,
      [this.schemaName, clusterIds]
    );

    for (const c of photConflicts.rows) {
      const confounders = [];
      if (!c.sys_a || !c.sys_b || String(c.sys_a).toLowerCase() !== String(c.sys_b).toLowerCase()) {
        confounders.push('DIFFERENT_OR_UNKNOWN_MAG_SYSTEM');
      }
      if (String(c.survey_a || '').toLowerCase() !== String(c.survey_b || '').toLowerCase() ||
          String(c.inst_a || '').toLowerCase() !== String(c.inst_b || '').toLowerCase()) {
        confounders.push('DIFFERENT_INSTRUMENT_FILTER_CURVE');
      }
      if (Boolean(c.forced_a) !== Boolean(c.forced_b)) {
        confounders.push('DIFFERENT_PHOTOMETRY_METHOD');
      }

      let sigmaSep = null;
      if (Number.isFinite(Number(c.err_a)) && Number.isFinite(Number(c.err_b)) && (Number(c.err_a) > 0 || Number(c.err_b) > 0)) {
        const combErr = Math.sqrt(Number(c.err_a) ** 2 + Number(c.err_b) ** 2);
        sigmaSep = combErr > 0 ? Number(c.delta_mag) / combErr : null;
        if (sigmaSep !== null && sigmaSep < 5.0) confounders.push('WITHIN_5SIGMA_UNCERTAINTY');
      } else {
        confounders.push('MISSING_MEASUREMENT_UNCERTAINTY');
      }

      const severity = confounders.length === 0 ? 'ESTABLISHED_CONTRADICTION' : 'CANDIDATE_DISCREPANCY';
      const cKey = sha256Hex(`PHOT_CONF|${c.id_a}|${c.id_b}`);
      const ins = await client.query(
        `INSERT INTO public.obs_conflicts
           (project_schema, conflict_key, canonical_object_id, conflict_kind,
            conflict_severity, confounders_json,
            record_a_id, record_b_id, source_a, source_b, delta_metric, detail_json)
         VALUES ($1,$2,$3,'PHOTOMETRY_MAG_DISCREPANCY',$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (project_schema, conflict_key) DO NOTHING`,
        [
          this.schemaName, cKey, canonicalObjectId,
          severity, JSON.stringify(confounders),
          c.id_a, c.id_b, c.src_a, c.src_b, c.delta_mag,
          JSON.stringify({
            band: c.band,
            mjd_a: c.mjd_a, mjd_b: c.mjd_b,
            mag_a: c.mag_a, mag_b: c.mag_b,
            err_a: c.err_a, err_b: c.err_b,
            sigma_separation: sigmaSep,
            sys_a: c.sys_a, sys_b: c.sys_b,
            survey_a: c.survey_a, survey_b: c.survey_b,
          }),
        ]
      );
      detected += ins.rowCount;
    }

    const clsRes = await client.query(
      `SELECT classification_id, source_code, claimed_class, classification_kind, classifier_name
       FROM public.obs_classifications
       WHERE project_schema = $1
         AND origin_object_id = ANY($2::uuid[])
         AND classification_kind IN ('SPECTROSCOPIC', 'TNS_REPORT', 'CATALOG_CLAIM', 'LITERATURE')`,
      [this.schemaName, clusterIds]
    );
    const rows = clsRes.rows;
    for (let i = 0; i < rows.length; i++) {
      const broadA = normalizeBroadSnClass(rows[i].claimed_class);
      if (!broadA) continue;
      for (let j = i + 1; j < rows.length; j++) {
        const broadB = normalizeBroadSnClass(rows[j].claimed_class);
        if (!broadB || broadA === broadB) continue;
        const [a, b] = rows[i].classification_id < rows[j].classification_id ? [rows[i], rows[j]] : [rows[j], rows[i]];
        const bothSpec = a.classification_kind === 'SPECTROSCOPIC' && b.classification_kind === 'SPECTROSCOPIC';
        const severity = bothSpec ? 'ESTABLISHED_CONTRADICTION' : 'CANDIDATE_DISCREPANCY';
        const confounders = bothSpec ? [] : ['NON_SPECTROSCOPIC_OR_CATALOG_CLAIM'];

        const cKey = sha256Hex(`CLS_CONF|${a.classification_id}|${b.classification_id}`);
        const ins = await client.query(
          `INSERT INTO public.obs_conflicts
             (project_schema, conflict_key, canonical_object_id, conflict_kind,
              conflict_severity, confounders_json,
              record_a_id, record_b_id, source_a, source_b, delta_metric, detail_json)
           VALUES ($1,$2,$3,'CLASSIFICATION_DISAGREEMENT',$4,$5,$6,$7,$8,$9,1.0,$10)
           ON CONFLICT (project_schema, conflict_key) DO NOTHING`,
          [
            this.schemaName, cKey, canonicalObjectId,
            severity, JSON.stringify(confounders),
            a.classification_id, b.classification_id, a.source_code, b.source_code,
            JSON.stringify({ class_a: a.claimed_class, class_b: b.claimed_class, broad_a: broadA, broad_b: broadB }),
          ]
        );
        detected += ins.rowCount;
      }
    }

    return detected;
  }
}
