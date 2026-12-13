/**
 * Historical Replay Engine — Zero Temporal Leakage!
 *
 * Reconstructs EXACTLY what was known about any transient at any timestamp `asOfIso`
 * (or at standard discovery horizons: +1h, +6h, +24h, +3d, +7d, +14d).
 *
 * Core Anti-Leakage Rule:
 *   A measurement observed on March 1 (`observed_at = Mar 1`) but published on March 10
 *   (`published_at = Mar 10`) is STRICTLY EXCLUDED when replaying `asOf = Mar 5`.
 *   Records with `published_at_status = 'UNKNOWN'` (`published_at IS NULL`) are excluded
 *   by default and explicitly counted in `excluded_unknown_published` — never fabricated!
 */
export class ReplayEngine {
  constructor({ adminPool, schemaName, identityResolver }) {
    this.adminPool = adminPool;
    this.schemaName = schemaName;
    this.identityResolver = identityResolver;
  }

  /**
   * Resolve either an object_id UUID or any external alias into canonical object_id.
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
   * Full current view of a canonical object (spanning all active merged children without mutating origin_object_id).
   */
  async getObjectFullHistory(idOrAlias) {
    const canonicalId = await this.resolveTargetRef(idOrAlias);
    if (!canonicalId) return null;
    const clusterIds = await this.identityResolver.getClusterObjectIds(canonicalId);

    const [objRes, aliasRes, photRes, nonDetRes, specRes, clsRes, hostRes, confRes, mergeRes] = await Promise.all([
      this.adminPool.query(`SELECT * FROM public.obs_objects WHERE project_schema = $1 AND object_id = $2`, [this.schemaName, canonicalId]),
      this.adminPool.query(`SELECT * FROM public.obs_aliases WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[]) ORDER BY ingested_at ASC`, [this.schemaName, clusterIds]),
      this.adminPool.query(`SELECT * FROM public.obs_photometry WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[]) ORDER BY observed_mjd ASC, ingested_at ASC`, [this.schemaName, clusterIds]),
      this.adminPool.query(`SELECT * FROM public.obs_non_detections WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[]) ORDER BY observed_mjd ASC`, [this.schemaName, clusterIds]),
      this.adminPool.query(`SELECT spec_id, origin_object_id, source_code, survey, telescope, instrument, filename, observer, reducer, wavelength_min, wavelength_max, wavelength_unit, flux_unit, n_points, redshift, source_citation, observed_mjd, observed_at, published_at, published_at_status, ingested_at FROM public.obs_spectra WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[]) ORDER BY observed_mjd ASC NULLS LAST`, [this.schemaName, clusterIds]),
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
   * Reconstruct the exact informational state of an object at `asOfIso`.
   *
   * @param {string} idOrAlias
   * @param {string} asOfIso - ISO-8601 UTC timestamp
   * @param {object} [opts]
   * @param {'EXCLUDE'|'INCLUDE_BY_OBSERVED_AT'} [opts.unknownPublishedPolicy='EXCLUDE']
   */
  async replayObjectAsOf(idOrAlias, asOfIso, { unknownPublishedPolicy = 'EXCLUDE' } = {}) {
    const asOfDate = new Date(asOfIso);
    if (Number.isNaN(asOfDate.getTime())) throw new Error(`Invalid as_of timestamp: ${asOfIso}`);
    const asOf = asOfDate.toISOString();

    const canonicalId = await this.resolveTargetRef(idOrAlias);
    if (!canonicalId) return null;
    const clusterIds = await this.identityResolver.getClusterObjectIds(canonicalId);

    const relaxed = unknownPublishedPolicy === 'INCLUDE_BY_OBSERVED_AT';
    const causalWhere = relaxed
      ? `(
          (published_at_status = 'KNOWN' AND published_at <= $3 AND (observed_at IS NULL OR observed_at <= $3))
          OR
          (published_at_status = 'UNKNOWN' AND observed_at IS NOT NULL AND observed_at <= $3)
        )`
      : `(published_at_status = 'KNOWN' AND published_at <= $3 AND (observed_at IS NULL OR observed_at <= $3))`;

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
      this.adminPool.query(`SELECT * FROM public.obs_objects WHERE project_schema = $1 AND object_id = $2`, [this.schemaName, canonicalId]),
      this.adminPool.query(`SELECT * FROM public.obs_aliases WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[]) AND ${causalWhere} ORDER BY published_at ASC NULLS LAST`, [this.schemaName, clusterIds, asOf]),
      this.adminPool.query(`SELECT * FROM public.obs_photometry WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[]) AND ${causalWhere} ORDER BY observed_mjd ASC`, [this.schemaName, clusterIds, asOf]),
      this.adminPool.query(`SELECT * FROM public.obs_non_detections WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[]) AND ${causalWhere} ORDER BY observed_mjd ASC`, [this.schemaName, clusterIds, asOf]),
      this.adminPool.query(`SELECT spec_id, origin_object_id, source_code, survey, telescope, instrument, filename, wavelength_min, wavelength_max, n_points, redshift, observed_mjd, observed_at, published_at, published_at_status FROM public.obs_spectra WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[]) AND ${causalWhere} ORDER BY observed_mjd ASC NULLS LAST`, [this.schemaName, clusterIds, asOf]),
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
      object_id: canonicalId,
      as_of: asOf,
      unknown_published_policy: unknownPublishedPolicy,
      leakage_guard: relaxed ? 'RELAXED_UNKNOWN_PUBLISHED_BY_OBSERVED_AT' : 'STRICT_PUBLISHED_AT_ONLY',
      excluded_unknown_published: relaxed ? null : unkCounts.rows[0],
      object: {
        object_id: objRes.rows[0].object_id,
        ra_deg: objRes.rows[0].ra_deg,
        dec_deg: objRes.rows[0].dec_deg,
      },
      summary: {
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
   * Reconstruct the informational state at standard discovery horizons (+1h, +6h, +24h, +3d, +7d, +14d),
   * paired with a strictly separated `eventual_outcome` block (including UNCLASSIFIED objects to avoid selection bias).
   */
  async replayObjectHorizons(idOrAlias, {
    horizonsHours = [1, 6, 24, 72, 168, 336],
    unknownPublishedPolicy = 'EXCLUDE',
  } = {}) {
    const canonicalId = await this.resolveTargetRef(idOrAlias);
    if (!canonicalId) return null;
    const clusterIds = await this.identityResolver.getClusterObjectIds(canonicalId);

    // Anchor t0 = earliest KNOWN publication timestamp across photometry/aliases/classifications
    const anchorRes = await this.adminPool.query(
      `SELECT MIN(ts) AS first_published_at, MIN(obs_ts) AS first_observed_at FROM (
         SELECT published_at AS ts, observed_at AS obs_ts FROM public.obs_photometry WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[])
         UNION ALL
         SELECT published_at AS ts, observed_at AS obs_ts FROM public.obs_aliases WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[])
         UNION ALL
         SELECT published_at AS ts, observed_at AS obs_ts FROM public.obs_classifications WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[])
       ) t`,
      [this.schemaName, clusterIds]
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
        const state = await this.replayObjectAsOf(canonicalId, asOf, { unknownPublishedPolicy });
        horizons.push({
          horizon_hours: Number(h),
          as_of: asOf,
          summary: state.summary,
          known_aliases: state.aliases.map((a) => a.alias_value),
          classifications_known_at_horizon: state.classifications.map((c) => ({
            claimed_class: c.claimed_class,
            kind: c.classification_kind,
            classifier: c.classifier_name,
            probability: c.probability,
            published_at: c.published_at,
          })),
        });
      }
    }

    // Eventual outcome (strictly separated from horizon snapshots — preserves UNCLASSIFIED objects!)
    const finalCls = await this.adminPool.query(
      `SELECT claimed_class, classification_kind, classifier_name, probability, redshift, published_at, published_at_status, source_code
       FROM public.obs_classifications
       WHERE project_schema = $1 AND origin_object_id = ANY($2::uuid[])
       ORDER BY published_at ASC NULLS LAST, ingested_at ASC`,
      [this.schemaName, clusterIds]
    );
    const authoritative = finalCls.rows.filter((c) => c.classification_kind !== 'PHOTOMETRIC_BROKER');

    return {
      object_id: canonicalId,
      anchor_kind: anchorKind,
      anchor_timestamp: anchorTs ? new Date(anchorTs).toISOString() : null,
      unknown_published_policy: unknownPublishedPolicy,
      horizons,
      eventual_outcome: {
        status: authoritative.length > 0 ? 'CLASSIFIED' : 'UNCLASSIFIED',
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
