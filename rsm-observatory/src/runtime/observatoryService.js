import crypto from 'node:crypto';

export const TRANSFORM_LOGIC_VERSION = 'raw_epoch_ingest_v1.0.0';

export const DEFAULT_SURVEY_SOURCES = [
  {
    source_code: 'sne_space',
    config_version: 1,
    display_name: 'sne.space Open Supernova Catalog API',
    survey_class: 'CATALOG_API',
    base_url: 'https://sne.space',
    rate_limit_requests: 120,
    rate_limit_window_sec: 60,
    data_ttl_sec: 1800,
    status: 'ACTIVE',
  },
  {
    source_code: 'fink_ztf',
    config_version: 1,
    display_name: 'Fink ZTF Alert Broker',
    survey_class: 'ZTF_BROKER',
    base_url: 'https://api.ztf.fink-portal.org',
    rate_limit_requests: 60,
    rate_limit_window_sec: 60,
    data_ttl_sec: 900,
    status: 'ACTIVE',
  },
  {
    source_code: 'fink_lsst',
    config_version: 1,
    display_name: 'Fink Vera C. Rubin LSST Alert Broker',
    survey_class: 'LSST_BROKER',
    base_url: 'https://api.lsst.fink-portal.org',
    rate_limit_requests: 60,
    rate_limit_window_sec: 60,
    data_ttl_sec: 900,
    status: 'ACTIVE',
  },
  {
    source_code: 'alerce_ztf',
    config_version: 1,
    display_name: 'ALeRCE ZTF Alert Broker',
    survey_class: 'ZTF_BROKER',
    base_url: 'https://api.alerce.online',
    rate_limit_requests: 60,
    rate_limit_window_sec: 60,
    data_ttl_sec: 900,
    status: 'ACTIVE',
  },
  {
    source_code: 'lasair_sql',
    config_version: 1,
    display_name: 'Lasair ZTF SQL & Sherlock Mirror',
    survey_class: 'ZTF_BROKER',
    base_url: 'https://lasair-ztf.lsst.ac.uk',
    rate_limit_requests: 30,
    rate_limit_window_sec: 60,
    data_ttl_sec: 900,
    status: 'ACTIVE',
  },
];

function canonicalHash(obj) {
  return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex');
}

function obsIdempotencyKey(targetKey, sourceCode, epoch) {
  const mjdKey = Number(epoch.observed_mjd).toFixed(5);
  const kind = epoch.upper_limit_mag !== null && epoch.upper_limit_mag !== undefined ? 'UL' : 'DET';
  const raw = `${targetKey}|${sourceCode}|${epoch.survey || ''}|${mjdKey}|${epoch.band || ''}|${kind}`;
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32);
}

/**
 * Pure time-series data ingestion & immutable state capture orchestrator.
 * Zero fabricated models or heuristic scoring weights — records raw measured
 * observations, exact timestamps, and reported classifications verbatim.
 */
export class ObservatoryService {
  constructor({ rsmClient, cycloRunner, adminPool }) {
    this.rsmClient = rsmClient;
    this.cycloRunner = cycloRunner;
    this.adminPool = adminPool;
    this.schemaName = rsmClient.schemaName;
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
        name: 'sne.space Transient Observatory',
        entity_type: 'OBSERVATORY',
        status: 'ACTIVE',
      });
      entityId = ent.id;
    }

    const ensureL0Anchor = async (elemName, props) => {
      const res = await this.adminPool.query(
        `SELECT ei.id FROM "${this.schemaName}".elementum_instance ei
         JOIN "${this.schemaName}".elementum e ON e.id = ei.elementum_id
         WHERE e.name = $1 ORDER BY ei.created_at ASC LIMIT 1`,
        [elemName]
      );
      if (res.rows.length > 0) return res.rows[0].id;
      const meta = await this.rsmClient.getMeta();
      const propMap = meta.propertiesByElemName.get(elemName) || new Map();
      const safeProps = {};
      for (const [k, v] of Object.entries(props)) {
        if (propMap.has(k)) safeProps[k] = v;
      }
      const inst = await this.rsmClient.createInstance(elemName, safeProps, { antecedentIds: [entityId] });
      return inst.id;
    };

    const formTemplateId = await ensureL0Anchor('FormTemplate', {
      name: 'EPOCH_OBSERVATION_V1',
      code: 'EPOCH_OBSERVATION_V1',
      status: 'ACTIVE',
    });

    const sourcesByCode = new Map();
    for (const src of DEFAULT_SURVEY_SOURCES) {
      const key = `${src.source_code}:v${src.config_version}`;
      const found = await this.adminPool.query(
        `SELECT instance_id FROM "${this.schemaName}".composite_uniqueness_guard
         WHERE scope = 'survey_source' AND composite_key = $1`,
        [key]
      );
      if (found.rows.length > 0) {
        sourcesByCode.set(src.source_code, { id: found.rows[0].instance_id, ...src });
      } else {
        const inst = await this.rsmClient.createInstance('SurveySource', src, {
          antecedentIds: [entityId],
          uniqueScope: 'survey_source',
          uniqueKey: key,
        });
        sourcesByCode.set(src.source_code, { id: inst.id, ...src });
      }
    }

    const lineCodesDigest = canonicalHash([
      'OBS_KEY', 'OBSERVED_MJD', 'INGESTED_AT_ISO', 'SURVEY', 'BAND', 'MAG', 'MAG_ERR',
      'UPPER_LIMIT_MAG', 'FLUX_UJY', 'FLUX_ERR_UJY', 'IS_FORCED_PHOT', 'SGSCORE1',
      'BROKER_P_SN', 'BROKER_P_IA', 'RAW_JSON',
    ]);

    this._bootstrapped = { entityId, formTemplateId, sourcesByCode, lineCodesDigest };
    return this._bootstrapped;
  }

  /**
   * Native Cyclo #1: CYCLO_TARGET_REGISTRATION (3 steps).
   */
  async registerTarget(targetInput) {
    const boot = await this.ensureBootstrapped();
    const targetKey = String(targetInput.target_key || '').trim();
    if (!targetKey) throw new Error('target_key is required');

    const existing = await this.adminPool.query(
      `SELECT rsm_instance_id FROM public.observatory_targets
       WHERE project_schema = $1 AND target_key = $2`,
      [this.schemaName, targetKey]
    );

    const hasClass = Boolean(
      targetInput.claimed_type &&
      !['unclassified', 'none', 'null', ''].includes(String(targetInput.claimed_type).toLowerCase())
    );
    const lifecycle = hasClass ? 'CLASSIFIED' : 'UNCLASSIFIED';

    if (existing.rows.length > 0) {
      const targetId = existing.rows[0].rsm_instance_id;
      const patch = {};
      if (targetInput.host_name) patch.host_name = targetInput.host_name;
      if (Number.isFinite(targetInput.host_z)) patch.host_z = targetInput.host_z;
      if (Number.isFinite(targetInput.host_direct_dist_mpc)) patch.host_direct_dist_mpc = targetInput.host_direct_dist_mpc;
      if (targetInput.sherlock_class) patch.sherlock_class = targetInput.sherlock_class;
      if (Number.isFinite(targetInput.sherlock_sep_kpc)) patch.sherlock_sep_kpc = targetInput.sherlock_sep_kpc;
      if (hasClass) {
        patch.claimed_type = targetInput.claimed_type;
        patch.lifecycle_status = 'CLASSIFIED';
      }
      if (Object.keys(patch).length > 0) {
        await this.rsmClient.updateProperties('TransientTarget', targetId, patch);
        await this.adminPool.query(
          `UPDATE public.observatory_targets
           SET host_name = COALESCE($3, host_name),
               host_z = COALESCE($4, host_z),
               host_direct_dist_mpc = COALESCE($5, host_direct_dist_mpc),
               sherlock_class = COALESCE($6, sherlock_class),
               sherlock_sep_kpc = COALESCE($7, sherlock_sep_kpc),
               claimed_type = COALESCE($8, claimed_type),
               lifecycle_status = CASE WHEN $8 IS NOT NULL THEN 'CLASSIFIED' ELSE lifecycle_status END,
               updated_at = now()
           WHERE project_schema = $1 AND target_key = $2`,
          [
            this.schemaName, targetKey,
            targetInput.host_name || null,
            Number.isFinite(targetInput.host_z) ? targetInput.host_z : null,
            Number.isFinite(targetInput.host_direct_dist_mpc) ? targetInput.host_direct_dist_mpc : null,
            targetInput.sherlock_class || null,
            Number.isFinite(targetInput.sherlock_sep_kpc) ? targetInput.sherlock_sep_kpc : null,
            hasClass ? targetInput.claimed_type : null,
          ]
        );
      }
      return { targetId, targetKey, alreadyExisted: true, cyclo: null };
    }

    let targetInst;
    const cyclo = await this.cycloRunner.executeCyclo('CYCLO_TARGET_REGISTRATION', [
      {
        beforePraxis: async () => {
          targetInst = await this.rsmClient.createInstance(
            'TransientTarget',
            {
              target_key: targetKey,
              aliases_json: JSON.stringify(targetInput.aliases || [targetKey]),
              ra_deg: Number(targetInput.ra_deg) || 0,
              dec_deg: Number(targetInput.dec_deg) || 0,
              discovery_mjd: Number.isFinite(targetInput.discovery_mjd) ? targetInput.discovery_mjd : null,
              host_name: targetInput.host_name || null,
              host_z: Number.isFinite(targetInput.host_z) ? targetInput.host_z : null,
              host_direct_dist_mpc: Number.isFinite(targetInput.host_direct_dist_mpc) ? targetInput.host_direct_dist_mpc : null,
              sherlock_class: targetInput.sherlock_class || null,
              sherlock_sep_kpc: Number.isFinite(targetInput.sherlock_sep_kpc) ? targetInput.sherlock_sep_kpc : null,
              claimed_type: hasClass ? targetInput.claimed_type : null,
              lifecycle_status: lifecycle,
              step_marker: 'AUTHORIZED',
            },
            {
              antecedentIds: [boot.entityId],
              uniqueScope: 'transient_target',
              uniqueKey: targetKey,
            }
          );
        },
        sourceInstanceId: boot.entityId,
        targetInstanceId: () => targetInst.id,
      },
      {
        beforePraxis: async () => {
          await this.rsmClient.updateProperties('TransientTarget', targetInst.id, {
            step_marker: 'METADATA_ATTACHED',
          });
        },
        sourceInstanceId: () => targetInst.id,
        targetInstanceId: () => targetInst.id,
      },
      {
        beforePraxis: async () => {
          await this.rsmClient.updateProperties('TransientTarget', targetInst.id, {
            step_marker: 'ACTIVE',
          });
          await this.adminPool.query(
            `INSERT INTO public.observatory_targets
               (project_schema, target_key, rsm_instance_id, aliases_json, ra_deg, dec_deg, discovery_mjd,
                host_name, host_z, host_direct_dist_mpc, sherlock_class, sherlock_sep_kpc, claimed_type, lifecycle_status)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
             ON CONFLICT (project_schema, target_key) DO NOTHING`,
            [
              this.schemaName, targetKey, targetInst.id,
              JSON.stringify(targetInput.aliases || [targetKey]),
              Number(targetInput.ra_deg) || 0,
              Number(targetInput.dec_deg) || 0,
              Number.isFinite(targetInput.discovery_mjd) ? targetInput.discovery_mjd : null,
              targetInput.host_name || null,
              Number.isFinite(targetInput.host_z) ? targetInput.host_z : null,
              Number.isFinite(targetInput.host_direct_dist_mpc) ? targetInput.host_direct_dist_mpc : null,
              targetInput.sherlock_class || null,
              Number.isFinite(targetInput.sherlock_sep_kpc) ? targetInput.sherlock_sep_kpc : null,
              hasClass ? targetInput.claimed_type : null,
              lifecycle,
            ]
          );
        },
        sourceInstanceId: () => targetInst.id,
        targetInstanceId: () => targetInst.id,
      },
    ]);

    return { targetId: targetInst.id, targetKey, alreadyExisted: false, cyclo };
  }

  /**
   * Native Cyclo #2: CYCLO_SURVEY_EPOCH_INGEST (4 steps).
   * Commits strictly FINALIZED, immutable EpochObservation rows with untouched raw_json
   * guarded by Amendment D delivery_receipt + Amendment C Postgres immutability triggers.
   */
  async ingestEpochs({ targetKey, sourceCode, idempotencyKey, epochs = [] }) {
    const boot = await this.ensureBootstrapped();
    const src = boot.sourcesByCode.get(sourceCode);
    if (!src) throw new Error(`Unknown SurveySource: ${sourceCode}`);

    const targetRow = await this.adminPool.query(
      `SELECT rsm_instance_id FROM public.observatory_targets WHERE project_schema = $1 AND target_key = $2`,
      [this.schemaName, targetKey]
    );
    if (targetRow.rows.length === 0) throw new Error(`TransientTarget not registered: ${targetKey}`);
    const targetId = targetRow.rows[0].rsm_instance_id;

    // Amendment D: receiving-side idempotency receipt
    const receiptCheck = await this.adminPool.query(
      `SELECT capture_record_id, item_count FROM "${this.schemaName}".delivery_receipt
       WHERE source_id = $1 AND delivery_idempotency_key = $2`,
      [sourceCode, idempotencyKey]
    );
    if (receiptCheck.rows.length > 0) {
      return {
        alreadyIngested: true,
        targetKey,
        sourceCode,
        epochsAdded: 0,
        previousCount: receiptCheck.rows[0].item_count,
        captureRecordId: receiptCheck.rows[0].capture_record_id,
      };
    }

    const payloadSha = canonicalHash(epochs);
    const attemptKey = `att_${crypto.randomUUID().slice(0, 12)}`;
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + src.data_ttl_sec * 1000).toISOString();

    let attemptInst;
    let captureRecordInst;
    const committedEpochs = [];

    const cyclo = await this.cycloRunner.executeCyclo('CYCLO_SURVEY_EPOCH_INGEST', [
      {
        beforePraxis: async () => {
          attemptInst = await this.rsmClient.createInstance(
            'SurveyIngestAttempt',
            {
              attempt_key: attemptKey,
              idempotency_key: idempotencyKey,
              source_code: sourceCode,
              target_key: targetKey,
              status: 'AUTHORIZED',
              payload_sha256: payloadSha,
              step_marker: 'AUTHORIZED',
            },
            {
              antecedentIds: [boot.entityId, targetId, src.id],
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
          await this.rsmClient.updateProperties('SurveyIngestAttempt', attemptInst.id, {
            status: 'IN_PROGRESS',
            step_marker: 'FETCHED',
          });
        },
        sourceInstanceId: () => attemptInst.id,
        targetInstanceId: () => attemptInst.id,
      },
      {
        beforePraxis: async () => {
          const meta = await this.rsmClient.getMeta();
          const crMap = meta.propertiesByElemName.get('CaptureRecord') || new Map();
          const crProps = {};
          if (crMap.has('status')) crProps.status = 'CAPTURED';
          if (crMap.has('name')) crProps.name = `capture_${attemptKey}`;
          captureRecordInst = await this.rsmClient.createInstance('CaptureRecord', crProps, {
            antecedentIds: [boot.formTemplateId],
          });
        },
        sourceInstanceId: () => attemptInst.id,
        targetInstanceId: () => captureRecordInst.id,
      },
      {
        beforePraxis: async () => {
          for (const ep of epochs) {
            if (!Number.isFinite(Number(ep.observed_mjd))) continue;
            const obsKey = obsIdempotencyKey(targetKey, sourceCode, ep);
            const dup = await this.adminPool.query(
              `SELECT 1 FROM public.observatory_epochs WHERE project_schema = $1 AND obs_key = $2`,
              [this.schemaName, obsKey]
            );
            if (dup.rows.length > 0) continue;

            const ingestedIso = ep.ingested_at_iso || nowIso;
            const rawStr = JSON.stringify(ep.raw_json || ep);
            const epSha = canonicalHash(ep);

            const obsInst = await this.rsmClient.createInstance(
              'EpochObservation',
              {
                obs_key: obsKey,
                observed_mjd: Number(ep.observed_mjd),
                ingested_at_iso: ingestedIso,
                survey: String(ep.survey || sourceCode),
                band: String(ep.band || 'unknown'),
                mag: Number.isFinite(ep.mag) ? Number(ep.mag) : null,
                mag_err: Number.isFinite(ep.mag_err) ? Number(ep.mag_err) : null,
                upper_limit_mag: Number.isFinite(ep.upper_limit_mag) ? Number(ep.upper_limit_mag) : null,
                flux_ujy: Number.isFinite(ep.flux_ujy) ? Number(ep.flux_ujy) : null,
                flux_err_ujy: Number.isFinite(ep.flux_err_ujy) ? Number(ep.flux_err_ujy) : null,
                is_forced_phot: Boolean(ep.is_forced_phot),
                sgscore1: Number.isFinite(ep.sgscore1) ? Number(ep.sgscore1) : null,
                broker_p_sn: Number.isFinite(ep.broker_p_sn) ? Number(ep.broker_p_sn) : null,
                broker_p_ia: Number.isFinite(ep.broker_p_ia) ? Number(ep.broker_p_ia) : null,
                raw_json: rawStr,
                payload_sha256: epSha,
                source_config_version: src.config_version,
                form_template_version: 'EPOCH_OBSERVATION_V1.0',
                line_codes_digest: boot.lineCodesDigest,
                mapping_version: 'raw_epoch_mapping_v1',
                transform_logic_version: TRANSFORM_LOGIC_VERSION,
                expires_at: expiresAt,
                status: 'DRAFT',
              },
              {
                antecedentIds: [boot.entityId, targetId, src.id, attemptInst.id, captureRecordInst.id],
                uniqueScope: 'epoch_obs',
                uniqueKey: obsKey,
              }
            );

            await this.adminPool.query(
              `INSERT INTO public.observatory_epochs
                 (project_schema, obs_key, target_key, rsm_instance_id, capture_record_id, source_code,
                  observed_mjd, ingested_at, survey, band, mag, mag_err, upper_limit_mag,
                  flux_ujy, flux_err_ujy, is_forced_phot, sgscore1, broker_p_sn, broker_p_ia, raw_json, payload_sha256)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
               ON CONFLICT (project_schema, obs_key) DO NOTHING`,
              [
                this.schemaName, obsKey, targetKey, obsInst.id, captureRecordInst.id, sourceCode,
                Number(ep.observed_mjd), ingestedIso, String(ep.survey || sourceCode), String(ep.band || 'unknown'),
                Number.isFinite(ep.mag) ? Number(ep.mag) : null,
                Number.isFinite(ep.mag_err) ? Number(ep.mag_err) : null,
                Number.isFinite(ep.upper_limit_mag) ? Number(ep.upper_limit_mag) : null,
                Number.isFinite(ep.flux_ujy) ? Number(ep.flux_ujy) : null,
                Number.isFinite(ep.flux_err_ujy) ? Number(ep.flux_err_ujy) : null,
                Boolean(ep.is_forced_phot),
                Number.isFinite(ep.sgscore1) ? Number(ep.sgscore1) : null,
                Number.isFinite(ep.broker_p_sn) ? Number(ep.broker_p_sn) : null,
                Number.isFinite(ep.broker_p_ia) ? Number(ep.broker_p_ia) : null,
                rawStr, epSha,
              ]
            );
            committedEpochs.push({ obsKey, instanceId: obsInst.id });
          }

          await this.rsmClient.updateProperties('SurveyIngestAttempt', attemptInst.id, {
            status: 'INGESTED',
            epochs_added: committedEpochs.length,
            step_marker: 'FINALIZED',
          });

          await this.adminPool.query(
            `INSERT INTO "${this.schemaName}".delivery_receipt
               (source_id, delivery_idempotency_key, attempt_key, capture_record_id, item_count)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (source_id, delivery_idempotency_key) DO NOTHING`,
            [sourceCode, idempotencyKey, attemptKey, captureRecordInst.id, committedEpochs.length]
          );
        },
        sourceInstanceId: () => captureRecordInst.id,
        targetInstanceId: () => (committedEpochs[0]?.instanceId || captureRecordInst.id),
        afterPraxis: async () => {
          // Lock every committed EpochObservation to FINALIZED immediately after praxisService records the step
          for (const ce of committedEpochs) {
            await this.rsmClient.updateProperties('EpochObservation', ce.instanceId, { status: 'FINALIZED' });
          }
        },
      },
    ]);

    return {
      alreadyIngested: false,
      targetKey,
      sourceCode,
      attemptId: attemptInst.id,
      captureRecordId: captureRecordInst.id,
      epochsAdded: committedEpochs.length,
      epochInstanceIds: committedEpochs.map((e) => e.instanceId),
      cyclo,
    };
  }

  /**
   * Native Cyclo #3: CYCLO_STATE_CAPTURE (3 steps).
   * Records a strictly factual, immutable point-in-time snapshot of raw counts &
   * latest measurements for a target — zero heuristic scores or fabricated models.
   */
  async captureTargetState(targetKey, { capturedAtIso = new Date().toISOString() } = {}) {
    const boot = await this.ensureBootstrapped();
    const tRes = await this.adminPool.query(
      `SELECT * FROM public.observatory_targets WHERE project_schema = $1 AND target_key = $2`,
      [this.schemaName, targetKey]
    );
    if (tRes.rows.length === 0) throw new Error(`TransientTarget not found: ${targetKey}`);
    const target = tRes.rows[0];

    const epRes = await this.adminPool.query(
      `SELECT * FROM public.observatory_epochs
       WHERE project_schema = $1 AND target_key = $2 AND ingested_at <= $3
       ORDER BY observed_mjd ASC`,
      [this.schemaName, targetKey, capturedAtIso]
    );

    const detections = epRes.rows.filter((r) => r.mag !== null && r.upper_limit_mag === null);
    const limits = epRes.rows.filter((r) => r.upper_limit_mag !== null);
    const bands = [...new Set(detections.map((d) => d.band).filter(Boolean))];
    const surveys = [...new Set(detections.map((d) => d.survey).filter(Boolean))];
    const latest = detections.length ? detections[detections.length - 1] : null;
    const brightestMag = detections.length ? Math.min(...detections.map((d) => d.mag)) : null;

    const summary = {
      captured_at_iso: capturedAtIso,
      first_mjd: detections.length ? detections[0].observed_mjd : null,
      latest_mjd: latest ? latest.observed_mjd : null,
      n_detections: detections.length,
      n_limits: limits.length,
      n_bands: bands.length,
      n_surveys: surveys.length,
      bands,
      surveys,
      latest_mag: latest ? latest.mag : null,
      latest_band: latest ? latest.band : null,
      brightest_mag: brightestMag,
      claimed_type: target.claimed_type || null,
      sherlock_class: target.sherlock_class || null,
      host_name: target.host_name || null,
      host_direct_dist_mpc: target.host_direct_dist_mpc,
    };
    const summarySha = canonicalHash(summary);
    const captureKey = `cap_${targetKey}_${crypto.randomUUID().slice(0, 8)}`;

    let crInst;
    let stateInst;
    const cyclo = await this.cycloRunner.executeCyclo('CYCLO_STATE_CAPTURE', [
      {
        beforePraxis: async () => {
          const meta = await this.rsmClient.getMeta();
          const crMap = meta.propertiesByElemName.get('CaptureRecord') || new Map();
          const crProps = {};
          if (crMap.has('status')) crProps.status = 'CAPTURED';
          if (crMap.has('name')) crProps.name = captureKey;
          crInst = await this.rsmClient.createInstance('CaptureRecord', crProps, {
            antecedentIds: [boot.formTemplateId],
          });
        },
        sourceInstanceId: target.rsm_instance_id,
        targetInstanceId: () => crInst.id,
      },
      {
        beforePraxis: async () => {
          stateInst = await this.rsmClient.createInstance(
            'TargetStateCapture',
            {
              capture_key: captureKey,
              captured_at_iso: capturedAtIso,
              latest_mjd: summary.latest_mjd,
              first_mjd: summary.first_mjd,
              n_detections: summary.n_detections,
              n_limits: summary.n_limits,
              n_bands: summary.n_bands,
              n_surveys: summary.n_surveys,
              latest_mag: summary.latest_mag,
              latest_band: summary.latest_band,
              brightest_mag: summary.brightest_mag,
              claimed_type: summary.claimed_type,
              sherlock_class: summary.sherlock_class,
              host_name: summary.host_name,
              host_direct_dist_mpc: summary.host_direct_dist_mpc,
              raw_summary_json: JSON.stringify(summary),
              summary_sha256: summarySha,
              status: 'DRAFT',
            },
            {
              antecedentIds: [boot.entityId, target.rsm_instance_id, crInst.id],
              uniqueScope: 'target_state_capture',
              uniqueKey: captureKey,
            }
          );

          await this.adminPool.query(
            `INSERT INTO public.observatory_state_captures
               (project_schema, capture_key, target_key, rsm_instance_id, captured_at,
                latest_mjd, first_mjd, n_detections, n_limits, n_bands, n_surveys,
                latest_mag, latest_band, brightest_mag, claimed_type, sherlock_class,
                host_name, host_direct_dist_mpc, raw_summary_json, summary_sha256)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
            [
              this.schemaName, captureKey, targetKey, stateInst.id, capturedAtIso,
              summary.latest_mjd, summary.first_mjd, summary.n_detections, summary.n_limits,
              summary.n_bands, summary.n_surveys, summary.latest_mag, summary.latest_band,
              summary.brightest_mag, summary.claimed_type, summary.sherlock_class,
              summary.host_name, summary.host_direct_dist_mpc, JSON.stringify(summary), summarySha,
            ]
          );
        },
        sourceInstanceId: () => crInst.id,
        targetInstanceId: () => stateInst.id,
        afterPraxis: async () => {
          await this.rsmClient.updateProperties('TargetStateCapture', stateInst.id, { status: 'FINALIZED' });
        },
      },
      {
        beforePraxis: async () => {
          await this.rsmClient.updateProperties('TransientTarget', target.rsm_instance_id, {
            step_marker: `STATE_CAPTURED_${summary.n_detections}`,
          });
        },
        sourceInstanceId: () => stateInst.id,
        targetInstanceId: target.rsm_instance_id,
      },
    ]);

    return { targetKey, captureKey, stateInstanceId: stateInst.id, summary, cyclo };
  }

  /**
   * Native Cyclo #4: CYCLO_CLASSIFICATION_RECORDING (3 steps).
   * Records a real spectroscopic classification reported by WISeREP / TNS / brokers.
   */
  async recordClassification({ targetKey, canonicalClass, sourceName, redshift = null, rawPayload = {}, classifiedAtIso = new Date().toISOString() }) {
    const boot = await this.ensureBootstrapped();
    const tRes = await this.adminPool.query(
      `SELECT * FROM public.observatory_targets WHERE project_schema = $1 AND target_key = $2`,
      [this.schemaName, targetKey]
    );
    if (tRes.rows.length === 0) throw new Error(`TransientTarget not found: ${targetKey}`);
    const target = tRes.rows[0];

    const classificationKey = `cls_${targetKey}_${crypto.randomUUID().slice(0, 8)}`;
    let clsInst;

    const cyclo = await this.cycloRunner.executeCyclo('CYCLO_CLASSIFICATION_RECORDING', [
      {
        beforePraxis: async () => {
          clsInst = await this.rsmClient.createInstance(
            'ClassificationRecord',
            {
              classification_key: classificationKey,
              classified_at_iso: classifiedAtIso,
              canonical_class: canonicalClass,
              source_name: sourceName,
              redshift: Number.isFinite(redshift) ? Number(redshift) : null,
              raw_json: JSON.stringify(rawPayload),
              status: 'DRAFT',
            },
            {
              antecedentIds: [boot.entityId, target.rsm_instance_id],
              uniqueScope: 'classification_record',
              uniqueKey: classificationKey,
            }
          );
        },
        sourceInstanceId: target.rsm_instance_id,
        targetInstanceId: () => clsInst.id,
        afterPraxis: async () => {
          await this.rsmClient.updateProperties('ClassificationRecord', clsInst.id, { status: 'FINALIZED' });
        },
      },
      {
        beforePraxis: async () => {
          await this.rsmClient.updateProperties('TransientTarget', target.rsm_instance_id, {
            claimed_type: canonicalClass,
            lifecycle_status: 'CLASSIFIED',
            step_marker: `CLASSIFIED_${canonicalClass}`,
          });
          await this.adminPool.query(
            `UPDATE public.observatory_targets
             SET claimed_type = $3, lifecycle_status = 'CLASSIFIED', updated_at = now()
             WHERE project_schema = $1 AND target_key = $2`,
            [this.schemaName, targetKey, canonicalClass]
          );
        },
        sourceInstanceId: () => clsInst.id,
        targetInstanceId: target.rsm_instance_id,
      },
      {
        beforePraxis: async () => {
          await this.adminPool.query(
            `INSERT INTO public.observatory_classifications
               (project_schema, classification_key, target_key, rsm_instance_id, classified_at,
                canonical_class, source_name, redshift, raw_json)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [
              this.schemaName, classificationKey, targetKey, clsInst.id, classifiedAtIso,
              canonicalClass, sourceName,
              Number.isFinite(redshift) ? Number(redshift) : null,
              JSON.stringify(rawPayload),
            ]
          );
        },
        sourceInstanceId: () => clsInst.id,
        targetInstanceId: target.rsm_instance_id,
      },
    ]);

    return { targetKey, classificationKey, classificationId: clsInst.id, canonicalClass, cyclo };
  }

  /**
   * Native Cyclo #5: CYCLO_INGEST_RECOVERY (3 steps).
   */
  async recoverIngestAttempt({ attemptId, resolutionNote = 'RECONCILED_CLEANLY' }) {
    const cyclo = await this.cycloRunner.executeCyclo('CYCLO_INGEST_RECOVERY', [
      {
        beforePraxis: async () => {
          await this.rsmClient.updateProperties('SurveyIngestAttempt', attemptId, {
            status: 'RECOVERY_REQUIRED',
            step_marker: 'DETECTED',
          });
        },
        sourceInstanceId: attemptId,
        targetInstanceId: attemptId,
      },
      {
        beforePraxis: async () => {
          await this.rsmClient.updateProperties('SurveyIngestAttempt', attemptId, {
            error_detail: resolutionNote,
            step_marker: 'RECONCILED',
          });
        },
        sourceInstanceId: attemptId,
        targetInstanceId: attemptId,
      },
      {
        beforePraxis: async () => {
          await this.rsmClient.updateProperties('SurveyIngestAttempt', attemptId, {
            status: 'INGESTED',
            step_marker: 'RECOVERED',
          });
        },
        sourceInstanceId: attemptId,
        targetInstanceId: attemptId,
      },
    ]);
    return { attemptId, resolutionNote, cyclo };
  }

  async getTargetReadings(targetKey) {
    const [tRes, epRes, capRes, clsRes] = await Promise.all([
      this.adminPool.query(`SELECT * FROM public.observatory_targets WHERE project_schema = $1 AND target_key = $2`, [this.schemaName, targetKey]),
      this.adminPool.query(`SELECT * FROM public.observatory_epochs WHERE project_schema = $1 AND target_key = $2 ORDER BY observed_mjd ASC, ingested_at ASC`, [this.schemaName, targetKey]),
      this.adminPool.query(`SELECT * FROM public.observatory_state_captures WHERE project_schema = $1 AND target_key = $2 ORDER BY captured_at ASC`, [this.schemaName, targetKey]),
      this.adminPool.query(`SELECT * FROM public.observatory_classifications WHERE project_schema = $1 AND target_key = $2 ORDER BY classified_at ASC`, [this.schemaName, targetKey]),
    ]);
    if (tRes.rows.length === 0) return null;
    return {
      target: tRes.rows[0],
      epochs: epRes.rows,
      stateCaptures: capRes.rows,
      classifications: clsRes.rows,
    };
  }

  async listTargets({ limit = 100 } = {}) {
    const res = await this.adminPool.query(
      `SELECT t.*,
              (SELECT COUNT(*)::int FROM public.observatory_epochs e WHERE e.project_schema = t.project_schema AND e.target_key = t.target_key) AS epoch_count,
              (SELECT COUNT(*)::int FROM public.observatory_state_captures s WHERE s.project_schema = t.project_schema AND s.target_key = t.target_key) AS capture_count
       FROM public.observatory_targets t
       WHERE t.project_schema = $1
       ORDER BY t.updated_at DESC
       LIMIT $2`,
      [this.schemaName, limit]
    );
    return res.rows;
  }
}
