const NON_SN_BROAD_CLASSES = new Set(['AGN', 'QSO', 'CV', 'VARSTAR', 'STAR', 'NOVA', 'ASTEROID', 'BOGUS', 'LBV', 'VS']);

function classifyEventualOutcome(authoritativeRows) {
  if (!authoritativeRows || authoritativeRows.length === 0) {
    return {
      status: 'UNCLASSIFIED_CENSORED',
      is_confirmed_negative: false,
      censoring_note: 'Right-censored: an unclassified transient is NOT a confirmed non-supernova.',
    };
  }
  const latest = authoritativeRows[authoritativeRows.length - 1];
  const upper = String(latest.claimed_class || '').toUpperCase().trim();
  const isNonSn = [...NON_SN_BROAD_CLASSES].some((k) => upper === k || upper.startsWith(`${k} `));
  if (isNonSn) {
    return {
      status: 'CONFIRMED_NON_SN',
      is_confirmed_negative: true,
      censoring_note: null,
    };
  }
  return {
    status: 'CONFIRMED_SN',
    is_confirmed_negative: false,
    censoring_note: null,
  };
}

/**
 * Historical Replay Engine — Zero Temporal & Zero Identity Leakage!
 *
 * Key guarantees:
 *   1. Historical Identity Graph Reconstruction:
 *      Uses `identityResolver.getClusterObjectIdsAsOf(seedObjectId, asOf)` so an identity merge
 *      established on Jan 10 NEVER combines objects A & B when replaying Jan 5!
 *   2. Strict Publication-Time Filtering:
 *      A measurement observed Mar 1 and published Mar 10 is EXCLUDED on Mar 5.
 *   3. Timestamp Precision Tier Control (`publishedAtSourcePolicy`):
 *      - `'INCLUDE_ALERT_APPROX'` (default): includes explicit upstream timestamps, live ingest receipts,
 *        AND alert-stream approximations (`ALERT_PACKET_APPROXIMATION`), while keeping UNKNOWN excluded.
 *      - `'STRICT_EXPLICIT_ONLY'`: includes ONLY `EXPLICIT_UPSTREAM_TIMESTAMP` and `LIVE_INGEST_RECEIPT`
 *        (excludes even alert-stream approximations!).
 *   4. Unbiased Training Labels:
 *      Unclassified objects are explicitly marked `UNCLASSIFIED_CENSORED` with `is_confirmed_negative: false`.
 */
export class ReplayEngine {
  constructor({ adminPool, schemaName, identityResolver }) {
    this.adminPool = adminPool;
    this.schemaName = schemaName;
    this.identityResolver = identityResolver;
  }

  /**
   * Resolve to present-day canonical object_id (for current full-history views only).
   */
  async resolveTargetRef(idOrAlias) {
    const raw = String(idOrAlias || '').trim();
    if (!raw) return null;
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)) {
      return this.identityResolver.resolveCanonicalId(raw);
    }
    const found = await this.identityResolver.findByAlias(raw);
    return found ? found.canonical_object_id : null;
  }

  /**
   * Resolve to the exact `origin_object_id` (NEVER jumping through future present-day merges!)
   * so historical replay reconstructs identity strictly at `asOf`.
   */
  async resolveHistoricalSeedObjectId(idOrAlias) {
    const raw = String(idOrAlias || '').trim();
    if (!raw) return null;
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)) {
      const check = await this.adminPool.query(
        `SELECT object_id FROM public.obs_objects WHERE project_schema = $1 AND object_id = $2`,
        [this.schemaName, raw]
      );
      return check.rows[0]?.object_id || null;
    }
    const found = await this.identityResolver.findByAlias(raw);
    return found ? found.origin_object_id : null;
  }

  async getObjectFullHistory(idOrAlias) {
    const canonicalId = await this.resolveTargetRef(idOrAlias);
    if (!canonicalId) return null;
    const clusterIds = await this.identityResolver.getClusterObjectIds(canonicalId);

    const [objRes, aliasRes, photRes, nonDetRes, specRes, clsRes, hostRes, confRes, mergeRes] = await Promise.all([
      this.adminPool.query(`SELECT * FROM public.obs_objects WHERE project_schema = $1 AND object_id = $2`, [this.schemaName, canonicalId]),
      this.adminPool.query(`SELECT * FROM public.obs_aliases WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[]) ORDER BY ingested_at ASC`, [this.schemaName, clusterIds]),
      this.adminPool.query(`SELECT * FROM public.obs_photometry WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[]) ORDER BY observed_mjd ASC, ingested_at ASC`, [this.schemaName, clusterIds]),
      this.adminPool.query(`SELECT * FROM public.obs_non_detections WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[]) ORDER BY observed_mjd ASC`, [this.schemaName, clusterIds]),
      this.adminPool.query(`SELECT spec_id, origin_object_id, source_code, survey, telescope, instrument, filename, observer, reducer, wavelength_min, wavelength_max, wavelength_unit, flux_unit, n_points, redshift, source_citation, observed_mjd, observed_at, published_at, published_at_status, published_at_source, provenance_layer, ingested_at FROM public.obs_spectra WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[]) ORDER BY observed_mjd ASC NULLS LAST`, [this.schemaName, clusterIds]),
      this.adminPool.query(`SELECT * FROM public.obs_classifications WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[]) ORDER BY published_at ASC NULLS LAST, observed_at ASC NULLS LAST, ingested_at ASC`, [this.schemaName, clusterIds]),
      this.adminPool.query(`SELECT * FROM public.obs_host_associations WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[]) ORDER BY published_at ASC NULLS LAST, ingested_at ASC`, [this.schemaName, clusterIds]),
      this.adminPool.query(`SELECT * FROM public.obs_conflicts WHERE project_schema = $1 AND canonical_object_id = $2 ORDER BY detected_at DESC`, [this.schemaName, canonicalId]),
      this.adminPool.query(`SELECT * FROM public.obs_identity_merges WHERE project_schema = $1 AND (target_object_id = $2 OR source_object_id = ANY($3::uuid[])) ORDER BY merged_at ASC`, [this.schemaName, canonicalId, clusterIds]),
    ]);

    return {
      object: objRes.rows[0],
      clusterObjectIds: clusterIds,
      aliases: aliasRes.rows,
      photometry: photRes.rows,
      nonDetections: nonDetRes.rows,
      spectra: specRes.rows,
      classifications: clsRes.rows,
      hostAssociations: hostRes.rows,
      conflicts: confRes.rows,
      merges: mergeRes.rows,
    };
  }

  /**
   * Reconstruct the EXACT informational & relational state of an object at `asOfIso`.
   * Reconstructs BOTH historical identity merges AND historical observations/aliases/classifications/hosts.
   */
  async replayObjectAsOf(idOrAlias, asOfIso, {
    unknownPublishedPolicy = 'EXCLUDE',
    publishedAtSourcePolicy = 'INCLUDE_ALERT_APPROX',
  } = {}) {
    const asOfDate = new Date(asOfIso);
    if (Number.isNaN(asOfDate.getTime())) throw new Error(`Invalid as_of timestamp: ${asOfIso}`);
    const asOf = asOfDate.toISOString();

    const seedObjectId = await this.resolveHistoricalSeedObjectId(idOrAlias);
    if (!seedObjectId) return null;

    // CRITICAL FIX: Historical identity graph at `asOf` (NOT present-day canonical_object_id!)
    const { clusterIds, excludedUnknownMerges } = await this.identityResolver.getClusterObjectIdsAsOf(
      seedObjectId,
      asOf,
      { unknownPublishedPolicy }
    );

    const relaxed = unknownPublishedPolicy === 'INCLUDE_BY_OBSERVED_AT';
    const allowedPubSources = publishedAtSourcePolicy === 'STRICT_EXPLICIT_ONLY'
      ? `('EXPLICIT_UPSTREAM_TIMESTAMP', 'LIVE_INGEST_RECEIPT')`
      : `('EXPLICIT_UPSTREAM_TIMESTAMP', 'LIVE_INGEST_RECEIPT', 'ALERT_PACKET_APPROXIMATION')`;

    const causalWhere = relaxed
      ? `(
          (published_at_status = 'KNOWN' AND published_at_source IN ${allowedPubSources} AND published_at <= $3 AND (observed_at IS NULL OR observed_at <= $3))
          OR
          (published_at_status = 'UNKNOWN' AND observed_at IS NOT NULL AND observed_at <= $3)
        )`
      : `(published_at_status = 'KNOWN' AND published_at_source IN ${allowedPubSources} AND published_at <= $3 AND (observed_at IS NULL OR observed_at <= $3))`;

    const [
      objRes,
      aliases,
      photometry,
      nonDetections,
      spectra,
      classifications,
      hostAssociations,
      unkCounts,
    ] = await Promise.all([
      this.adminPool.query(`SELECT * FROM public.obs_objects WHERE project_schema = $1 AND object_id = $2`, [this.schemaName, seedObjectId]),
      this.adminPool.query(`SELECT * FROM public.obs_aliases WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[]) AND ${causalWhere} ORDER BY published_at ASC NULLS LAST`, [this.schemaName, clusterIds, asOf]),
      this.adminPool.query(`SELECT * FROM public.obs_photometry WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[]) AND ${causalWhere} ORDER BY observed_mjd ASC`, [this.schemaName, clusterIds, asOf]),
      this.adminPool.query(`SELECT * FROM public.obs_non_detections WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[]) AND ${causalWhere} ORDER BY observed_mjd ASC`, [this.schemaName, clusterIds, asOf]),
      this.adminPool.query(`SELECT spec_id, origin_object_id, source_code, survey, telescope, instrument, filename, wavelength_min, wavelength_max, n_points, redshift, observed_mjd, observed_at, published_at, published_at_status, published_at_source, provenance_layer FROM public.obs_spectra WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[]) AND ${causalWhere} ORDER BY observed_mjd ASC NULLS LAST`, [this.schemaName, clusterIds, asOf]),
      this.adminPool.query(`SELECT * FROM public.obs_classifications WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[]) AND ${causalWhere} ORDER BY published_at ASC NULLS LAST, observed_at ASC NULLS LAST`, [this.schemaName, clusterIds, asOf]),
      this.adminPool.query(`SELECT * FROM public.obs_host_associations WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[]) AND ${causalWhere} ORDER BY published_at ASC NULLS LAST`, [this.schemaName, clusterIds, asOf]),
      this.adminPool.query(
        `SELECT
           (SELECT COUNT(*)::int FROM public.obs_photometry WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[]) AND published_at_status = 'UNKNOWN') AS photometry,
           (SELECT COUNT(*)::int FROM public.obs_non_detections WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[]) AND published_at_status = 'UNKNOWN') AS non_detections,
           (SELECT COUNT(*)::int FROM public.obs_spectra WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[]) AND published_at_status = 'UNKNOWN') AS spectra,
           (SELECT COUNT(*)::int FROM public.obs_classifications WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[]) AND published_at_status = 'UNKNOWN') AS classifications,
           (SELECT COUNT(*)::int FROM public.obs_host_associations WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[]) AND published_at_status = 'UNKNOWN') AS host_associations`,
        [this.schemaName, clusterIds]
      ),
    ]);

    const photRows = photometry.rows;
    const bands = [...new Set(photRows.map((p) => p.band).filter(Boolean))];
    const surveys = [...new Set(photRows.map((p) => p.survey).filter(Boolean))];
    const mags = photRows.map((p) => p.mag).filter((m) => m !== null && Number.isFinite(Number(m)));
    const specClasses = classifications.rows.filter((c) => c.classification_kind === 'SPECTROSCOPIC' || c.classification_kind === 'TNS_REPORT');
    const brokerClasses = classifications.rows.filter((c) => c.classification_kind === 'PHOTOMETRIC_BROKER');

    return {
      object_id: seedObjectId,
      historical_cluster_object_ids: clusterIds,
      as_of: asOf,
      unknown_published_policy: unknownPublishedPolicy,
      published_at_source_policy: publishedAtSourcePolicy,
      leakage_guard: relaxed ? 'RELAXED_UNKNOWN_PUBLISHED_BY_OBSERVED_AT' : 'STRICT_TEMPORAL_IDENTITY_AND_PUBLISHED_AT',
      excluded_unknown_published: relaxed
        ? null
        : { ...unkCounts.rows[0], identity_merges: excludedUnknownMerges },
      object: {
        object_id: objRes.rows[0].object_id,
        ra_deg: objRes.rows[0].ra_deg,
        dec_deg: objRes.rows[0].dec_deg,
      },
      summary: {
        n_merged_identities_known: clusterIds.length,
        n_aliases_known: aliases.rows.length,
        n_detections: photRows.length,
        n_non_detections: nonDetections.rows.length,
        n_spectra: spectra.rows.length,
        n_classifications: classifications.rows.length,
        n_broker_assertions: brokerClasses.length,
        n_spectroscopic_or_tns_assertions: specClasses.length,
        n_host_associations: hostAssociations.rows.length,
        bands,
        surveys,
        brightest_mag: mags.length ? Math.min(...mags) : null,
        latest_mag: photRows.length ? photRows[photRows.length - 1].mag : null,
        latest_observed_mjd: photRows.length ? photRows[photRows.length - 1].observed_mjd : null,
      },
      aliases: aliases.rows,
      photometry: photRows,
      non_detections: nonDetections.rows,
      spectra: spectra.rows,
      classifications: classifications.rows,
      host_associations: hostAssociations.rows,
    };
  }

  /**
   * Reconstruct standard discovery horizons (+1h, +6h, +24h, +3d, +7d, +14d),
   * paired with an unbiased `eventual_outcome` block (explicitly distinguishing
   * CONFIRMED_SN, CONFIRMED_NON_SN, and UNCLASSIFIED_CENSORED!).
   */
  async replayObjectHorizons(idOrAlias, {
    horizonsHours = [1, 6, 24, 72, 168, 336],
    unknownPublishedPolicy = 'EXCLUDE',
    publishedAtSourcePolicy = 'INCLUDE_ALERT_APPROX',
  } = {}) {
    const seedId = await this.resolveHistoricalSeedObjectId(idOrAlias);
    if (!seedId) return null;

    // Anchor strictly on the seed object's own earliest known timestamp (never leaking a future merged object's earlier timestamp!)
    const anchorRes = await this.adminPool.query(
      `SELECT MIN(ts) AS first_published_at, MIN(obs_ts) AS first_observed_at FROM (
         SELECT published_at AS ts, observed_at AS obs_ts FROM public.obs_photometry WHERE project_schema = $1 AND origin_object_id = $2
         UNION ALL
         SELECT published_at AS ts, observed_at AS obs_ts FROM public.obs_aliases WHERE project_schema = $1 AND origin_object_id = $2
         UNION ALL
         SELECT published_at AS ts, observed_at AS obs_ts FROM public.obs_classifications WHERE project_schema = $1 AND origin_object_id = $2
       ) t`,
      [this.schemaName, seedId]
    );

    const firstPub = anchorRes.rows[0]?.first_published_at;
    const firstObs = anchorRes.rows[0]?.first_observed_at;
    const anchorTs = firstPub || (unknownPublishedPolicy === 'INCLUDE_BY_OBSERVED_AT' ? firstObs : null);
    const anchorKind = firstPub ? 'FIRST_PUBLISHED_AT' : (anchorTs ? 'FIRST_OBSERVED_AT_FALLBACK' : 'NO_TIMED_RECORDS');

    const horizons = [];
    if (anchorTs) {
      const anchorMs = new Date(anchorTs).getTime();
      for (const h of horizonsHours) {
        const asOf = new Date(anchorMs + Number(h) * 3600 * 1000).toISOString();
        const state = await this.replayObjectAsOf(seedId, asOf, { unknownPublishedPolicy, publishedAtSourcePolicy });
        horizons.push({
          horizon_hours: Number(h),
          as_of: asOf,
          historical_cluster_object_ids: state.historical_cluster_object_ids,
          summary: state.summary,
          known_aliases: state.aliases.map((a) => a.alias_value),
          classifications_known_at_horizon: state.classifications.map((c) => ({
            claimed_class: c.claimed_class,
            kind: c.classification_kind,
            classifier: c.classifier_name,
            probability: c.probability,
            published_at: c.published_at,
            published_at_source: c.published_at_source,
            provenance_layer: c.provenance_layer,
          })),
        });
      }
    }

    // Eventual ground truth uses the full present-day physical object cluster (strictly separated from horizon features!)
    const presentCluster = await this.identityResolver.getClusterObjectIds(seedId);
    const finalCls = await this.adminPool.query(
      `SELECT claimed_class, classification_kind, classifier_name, probability, redshift, published_at, published_at_status, source_code
       FROM public.obs_classifications
       WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[])
       ORDER BY published_at ASC NULLS LAST, ingested_at ASC`,
      [this.schemaName, presentCluster]
    );
    const authoritative = finalCls.rows.filter((c) => c.classification_kind !== 'PHOTOMETRIC_BROKER');
    const outcome = classifyEventualOutcome(authoritative);

    return {
      object_id: seedId,
      present_day_physical_cluster: presentCluster,
      anchor_kind: anchorKind,
      anchor_timestamp: anchorTs ? new Date(anchorTs).toISOString() : null,
      unknown_published_policy: unknownPublishedPolicy,
      published_at_source_policy: publishedAtSourcePolicy,
      horizons,
      eventual_outcome: {
        ...outcome,
        authoritative_classifications: authoritative,
        all_classification_assertions_count: finalCls.rows.length,
      },
    };
  }

  async listObjects({ limit = 100, offset = 0 } = {}) {
    const res = await this.adminPool.query(
      `SELECT o.object_id, o.display_name, o.ra_deg, o.dec_deg, o.discovery_mjd, o.identity_status, o.created_at, o.updated_at,
              (SELECT COUNT(*)::int FROM public.obs_aliases a JOIN public.obs_objects c ON c.object_id = a.origin_object_id WHERE a.project_schema = o.project_schema AND c.canonical_object_id = o.object_id) AS alias_count,
              (SELECT COUNT(*)::int FROM public.obs_photometry p JOIN public.obs_objects c ON c.object_id = p.origin_object_id WHERE p.project_schema = o.project_schema AND c.canonical_object_id = o.object_id) AS photometry_count,
              (SELECT COUNT(*)::int FROM public.obs_non_detections n JOIN public.obs_objects c ON c.object_id = n.origin_object_id WHERE n.project_schema = o.project_schema AND c.canonical_object_id = o.object_id) AS non_detection_count,
              (SELECT COUNT(*)::int FROM public.obs_spectra s JOIN public.obs_objects c ON c.object_id = s.origin_object_id WHERE s.project_schema = o.project_schema AND c.canonical_object_id = o.object_id) AS spectra_count,
              (SELECT COUNT(*)::int FROM public.obs_classifications cl JOIN public.obs_objects c ON c.object_id = cl.origin_object_id WHERE cl.project_schema = o.project_schema AND c.canonical_object_id = o.object_id) AS classification_count
       FROM public.obs_objects o
       WHERE o.project_schema = $1 AND o.identity_status = 'ACTIVE'
       ORDER BY o.updated_at DESC
       LIMIT $2 OFFSET $3`,
      [this.schemaName, limit, offset]
    );
    return res.rows;
  }
}
