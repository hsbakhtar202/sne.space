import crypto from 'node:crypto';
import {
  angularSeparationArcsec,
  inferAliasNamespace,
  normalizeAlias,
  normalizeTriTemporal,
  sha256Hex,
} from '../utils/astroTime.js';

/**
 * Phase 1: Canonical Identity Resolution Engine
 *
 * Guarantees:
 *   1. Persistent internal UUID `object_id` independent of external names (AT -> SN rename never changes object_id).
 *   2. Cross-survey aliases (`obs_aliases`) stored append-only with source & tri-temporal provenance.
 *   3. Coordinate-based candidate matching (`obs_candidate_matches`) — coordinates ALONE NEVER auto-merge!
 *   4. Source-backed identity associations can link objects via explicit `obs_identity_merges` rows.
 *   5. Reversible merges (`mergeObjects` / `revertMerge`) preserve every observation's immutable `origin_object_id`.
 */
export class IdentityResolver {
  constructor({ adminPool, schemaName, rsmClient = null, cycloRunner = null }) {
    this.adminPool = adminPool;
    this.schemaName = schemaName;
    this.rsmClient = rsmClient;
    this.cycloRunner = cycloRunner;
  }

  /**
   * Resolve any object_id to its active canonical_object_id.
   */
  async resolveCanonicalId(objectId, client = this.adminPool) {
    const res = await client.query(
      `SELECT object_id, canonical_object_id FROM public.obs_objects
       WHERE project_schema = $1 AND object_id = $2`,
      [this.schemaName, objectId]
    );
    if (res.rows.length === 0) return null;
    return res.rows[0].canonical_object_id;
  }

  /**
   * Return all object_ids belonging to the canonical cluster (canonical + all actively merged children).
   * Allows reading/replaying merged objects WITHOUT ever mutating immutable observations' origin_object_id.
   */
  async getClusterObjectIds(objectId, client = this.adminPool) {
    const canonicalId = await this.resolveCanonicalId(objectId, client);
    if (!canonicalId) return [];
    const res = await client.query(
      `SELECT object_id FROM public.obs_objects
       WHERE project_schema = $1 AND canonical_object_id = $2
       ORDER BY created_at ASC`,
      [this.schemaName, canonicalId]
    );
    return res.rows.map((r) => r.object_id);
  }

  /**
   * Look up canonical object_id by any external alias (e.g. "SN 2024ggi", "AT2024ggi", "ZTF24...").
   */
  async findByAlias(aliasValue, client = this.adminPool) {
    const norm = normalizeAlias(aliasValue);
    if (!norm) return null;
    const res = await client.query(
      `SELECT o.canonical_object_id, o.object_id, o.display_name, a.alias_namespace, a.alias_value
       FROM public.obs_aliases a
       JOIN public.obs_objects o ON o.object_id = a.origin_object_id
       WHERE a.project_schema = $1 AND a.normalized_alias = $2
       ORDER BY a.ingested_at ASC
       LIMIT 1`,
      [this.schemaName, norm]
    );
    return res.rows[0] || null;
  }

  /**
   * Coordinate cone search returning nearby active canonical objects (sorted by angular separation).
   */
  async findCoordinateCandidates(raDeg, decDeg, { radiusArcsec = 3.0, excludeObjectIds = [], client = this.adminPool } = {}) {
    if (!Number.isFinite(Number(raDeg)) || !Number.isFinite(Number(decDeg))) return [];
    const ra = Number(raDeg);
    const dec = Number(decDeg);
    const decRad = (dec * Math.PI) / 180;
    const cosDec = Math.max(0.05, Math.abs(Math.cos(decRad)));
    const dDec = (radiusArcsec / 3600) * 1.25;
    const dRa = Math.min(180, (dDec / cosDec) * 1.25);

    const res = await client.query(
      `SELECT object_id, canonical_object_id, display_name, ra_deg, dec_deg, discovery_mjd, identity_status
       FROM public.obs_objects
       WHERE project_schema = $1
         AND identity_status = 'ACTIVE'
         AND dec_deg BETWEEN $2 AND $3
         AND (
           ra_deg BETWEEN $4 AND $5
           OR ($4 < 0 AND ra_deg >= $4 + 360)
           OR ($5 > 360 AND ra_deg <= $5 - 360)
         )`,
      [this.schemaName, dec - dDec, dec + dDec, ra - dRa, ra + dRa]
    );

    const excludeSet = new Set(excludeObjectIds);
    const hits = [];
    for (const row of res.rows) {
      if (excludeSet.has(row.object_id) || excludeSet.has(row.canonical_object_id)) continue;
      const sep = angularSeparationArcsec(ra, dec, row.ra_deg, row.dec_deg);
      if (sep <= radiusArcsec) {
        hits.push({ ...row, angular_sep_arcsec: sep });
      }
    }
    hits.sort((a, b) => a.angular_sep_arcsec - b.angular_sep_arcsec);
    return hits;
  }

  /**
   * Resolve an incoming astronomical object description to a persistent `object_id`.
   *
   * Rules enforced:
   *   - Shared normalized alias -> attaches to existing canonical object (and appends any new aliases).
   *   - Multiple distinct objects linked by ONE source-backed crossmatch -> optional reversible merge
   *     when `allowSourceBackedMerge = true` (records full `obs_identity_merges` audit).
   *   - Coordinate match ONLY (no shared alias) -> NEVER auto-merges! Creates a distinct object
   *     AND records `PENDING` rows in `obs_candidate_matches` with exact angular separation.
   */
  async resolveOrCreateObject(input, { client = this.adminPool, candidateRadiusArcsec = 3.0, allowSourceBackedMerge = false } = {}) {
    const rawAliases = Array.isArray(input.aliases) ? input.aliases : [];
    const displayName = String(input.displayName || input.display_name || rawAliases[0]?.value || rawAliases[0] || '').trim();
    const raDeg = Number(input.raDeg ?? input.ra_deg);
    const decDeg = Number(input.decDeg ?? input.dec_deg);
    if (!displayName) throw new Error('displayName or at least one alias is required');
    if (!Number.isFinite(raDeg) || !Number.isFinite(decDeg)) {
      throw new Error(`Valid numeric ra_deg and dec_deg are required for ${displayName}`);
    }

    const sourceCode = String(input.sourceCode || input.source_code || 'unknown');
    const evidenceType = input.evidenceType || 'CATALOG_ALIAS';
    const tri = normalizeTriTemporal({
      observedMjd: input.discoveryMjd ?? input.discovery_mjd ?? null,
      observedAt: input.observedAt ?? null,
      publishedAt: input.publishedAt ?? null,
      ingestedAt: input.ingestedAt ?? null,
    });

    // Normalize alias list (always include displayName)
    const aliasMap = new Map();
    const addAlias = (a) => {
      if (!a) return;
      const val = typeof a === 'object' ? String(a.value || a.alias_value || '').trim() : String(a).trim();
      if (!val) return;
      const norm = normalizeAlias(val);
      if (!norm || aliasMap.has(norm)) return;
      const ns = (typeof a === 'object' && a.namespace) ? String(a.namespace) : inferAliasNamespace(val);
      aliasMap.set(norm, {
        alias_namespace: ns,
        alias_value: val,
        normalized_alias: norm,
        evidence_type: (typeof a === 'object' && a.evidence_type) ? a.evidence_type : evidenceType,
      });
    };
    addAlias(displayName);
    for (const a of rawAliases) addAlias(a);
    const normalizedKeys = [...aliasMap.keys()];

    // Step 1: Check existing alias matches
    const matchRes = await client.query(
      `SELECT DISTINCT o.canonical_object_id, o.created_at
       FROM public.obs_aliases a
       JOIN public.obs_objects o ON o.object_id = a.origin_object_id
       WHERE a.project_schema = $1 AND a.normalized_alias = ANY($2::text[])
       ORDER BY o.created_at ASC`,
      [this.schemaName, normalizedKeys]
    );

    const matchedCanonicalIds = [...new Set(matchRes.rows.map((r) => r.canonical_object_id))];
    let canonicalObjectId;
    let created = false;
    let matchedBy = 'NEW_OBJECT';
    const mergesExecuted = [];
    const candidateMatches = [];

    if (matchedCanonicalIds.length === 1) {
      canonicalObjectId = matchedCanonicalIds[0];
      matchedBy = 'ALIAS';
    } else if (matchedCanonicalIds.length > 1) {
      // Earliest created object is the surviving canonical target
      canonicalObjectId = matchedCanonicalIds[0];
      matchedBy = 'MULTI_ALIAS_MATCH';
      if (allowSourceBackedMerge) {
        for (let i = 1; i < matchedCanonicalIds.length; i++) {
          const merged = await this.mergeObjects(matchedCanonicalIds[i], canonicalObjectId, {
            sourceCode,
            evidenceType: 'SOURCE_CROSSMATCH',
            reason: `Source ${sourceCode} asserted shared aliases (${normalizedKeys.slice(0, 4).join(', ')})`,
            evidenceJson: { aliases: normalizedKeys, raw: input.rawJson || {} },
            client,
          });
          mergesExecuted.push(merged);
        }
      }
    } else {
      // No alias match -> check coordinate cone search, NEVER auto-merge!
      const nearby = await this.findCoordinateCandidates(raDeg, decDeg, {
        radiusArcsec: candidateRadiusArcsec,
        client,
      });

      const newId = crypto.randomUUID();
      await client.query(
        `INSERT INTO public.obs_objects
           (object_id, project_schema, canonical_object_id, display_name, ra_deg, dec_deg,
            discovery_mjd, identity_status, batch_capture_record_id)
         VALUES ($1, $2, $1, $3, $4, $5, $6, 'ACTIVE', $7)`,
        [
          newId,
          this.schemaName,
          displayName,
          raDeg,
          decDeg,
          tri.observed_mjd,
          input.batchCaptureRecordId || null,
        ]
      );
      canonicalObjectId = newId;
      created = true;

      // Record PENDING coordinate candidate matches for every object within radius
      for (const hit of nearby) {
        const [objA, objB] = newId < hit.canonical_object_id
          ? [newId, hit.canonical_object_id]
          : [hit.canonical_object_id, newId];
        const candRes = await client.query(
          `INSERT INTO public.obs_candidate_matches
             (project_schema, object_a_id, object_b_id, angular_sep_arcsec, source_code, match_status, evidence_json)
           VALUES ($1, $2, $3, $4, $5, 'PENDING', $6)
           ON CONFLICT (project_schema, object_a_id, object_b_id) DO NOTHING
           RETURNING candidate_id, object_a_id, object_b_id, angular_sep_arcsec, match_status`,
          [
            this.schemaName,
            objA,
            objB,
            hit.angular_sep_arcsec,
            sourceCode,
            JSON.stringify({
              new_display_name: displayName,
              existing_display_name: hit.display_name,
              new_coords: { ra_deg: raDeg, dec_deg: decDeg },
              existing_coords: { ra_deg: hit.ra_deg, dec_deg: hit.dec_deg },
            }),
          ]
        );
        if (candRes.rows[0]) candidateMatches.push(candRes.rows[0]);
      }
    }

    // Step 2: Append all source-backed aliases to this object (idempotent, append-only)
    const rawStr = JSON.stringify(input.rawJson || { displayName, aliases: [...aliasMap.values()] });
    for (const alias of aliasMap.values()) {
      const sha = sha256Hex({ objectId: canonicalObjectId, sourceCode, alias });
      await client.query(
        `INSERT INTO public.obs_aliases
           (project_schema, origin_object_id, alias_namespace, alias_value, normalized_alias,
            source_code, evidence_type, observed_at, published_at, published_at_status, ingested_at,
            raw_json, payload_sha256, batch_capture_record_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         ON CONFLICT (project_schema, normalized_alias, source_code, origin_object_id) DO NOTHING`,
        [
          this.schemaName,
          canonicalObjectId,
          alias.alias_namespace,
          alias.alias_value,
          alias.normalized_alias,
          sourceCode,
          alias.evidence_type,
          tri.observed_at,
          tri.published_at,
          tri.published_at_status,
          tri.ingested_at,
          rawStr,
          sha,
          input.batchCaptureRecordId || null,
        ]
      );
    }

    // Promote display_name from AT/ZTF -> SN if a confirmed SN alias arrived (convenience label only; object_id never changes)
    const snAlias = [...aliasMap.values()].find((a) => a.alias_namespace === 'TNS' && a.normalized_alias.startsWith('SN'));
    if (snAlias && !created) {
      await client.query(
        `UPDATE public.obs_objects
         SET display_name = $3, updated_at = now()
         WHERE project_schema = $1 AND object_id = $2
           AND display_name NOT LIKE 'SN%'`,
        [this.schemaName, canonicalObjectId, snAlias.alias_value]
      );
    }

    return {
      objectId: canonicalObjectId,
      created,
      matchedBy,
      aliasesAttached: aliasMap.size,
      candidateMatches,
      mergesExecuted,
    };
  }

  /**
   * Execute a REVERSIBLE merge of `sourceObjectId` into `targetObjectId`.
   * Never mutates any finalized observation's `origin_object_id`.
   */
  async mergeObjects(sourceObjectId, targetObjectId, {
    sourceCode = 'operator',
    evidenceType = 'OPERATOR_MERGE',
    reason = 'Source-backed identity association',
    evidenceJson = {},
    client = this.adminPool,
  } = {}) {
    const srcCanonical = await this.resolveCanonicalId(sourceObjectId, client);
    const dstCanonical = await this.resolveCanonicalId(targetObjectId, client);
    if (!srcCanonical) throw new Error(`Source object not found: ${sourceObjectId}`);
    if (!dstCanonical) throw new Error(`Target object not found: ${targetObjectId}`);
    if (srcCanonical === dstCanonical) {
      return { alreadyMerged: true, sourceObjectId: srcCanonical, targetObjectId: dstCanonical };
    }

    const mergeRes = await client.query(
      `INSERT INTO public.obs_identity_merges
         (project_schema, source_object_id, target_object_id, merge_status, evidence_type, source_code, reason, evidence_json)
       VALUES ($1, $2, $3, 'ACTIVE', $4, $5, $6, $7)
       RETURNING *`,
      [this.schemaName, srcCanonical, dstCanonical, evidenceType, sourceCode, reason, JSON.stringify(evidenceJson)]
    );
    const mergeRow = mergeRes.rows[0];

    // Point source (and any objects already pointing to source) to dstCanonical
    await client.query(
      `UPDATE public.obs_objects
       SET canonical_object_id = $3,
           identity_status = CASE WHEN object_id = $3 THEN 'ACTIVE' ELSE 'MERGED' END,
           updated_at = now()
       WHERE project_schema = $1 AND canonical_object_id = $2`,
      [this.schemaName, srcCanonical, dstCanonical]
    );

    // Mark matching coordinate candidate as MERGED if one existed
    const [objA, objB] = srcCanonical < dstCanonical ? [srcCanonical, dstCanonical] : [dstCanonical, srcCanonical];
    await client.query(
      `UPDATE public.obs_candidate_matches
       SET match_status = 'MERGED', resolved_at = now()
       WHERE project_schema = $1 AND object_a_id = $2 AND object_b_id = $3 AND match_status = 'PENDING'`,
      [this.schemaName, objA, objB]
    );

    return { alreadyMerged: false, merge: mergeRow };
  }

  /**
   * REVERT a prior merge cleanly without losing or altering a single observation.
   */
  async revertMerge(mergeId, { reason = 'Association disproved', client = this.adminPool } = {}) {
    const res = await client.query(
      `SELECT * FROM public.obs_identity_merges
       WHERE project_schema = $1 AND merge_id = $2`,
      [this.schemaName, mergeId]
    );
    if (res.rows.length === 0) throw new Error(`Merge not found: ${mergeId}`);
    const m = res.rows[0];
    if (m.merge_status === 'REVERTED') {
      return { alreadyReverted: true, merge: m };
    }

    const upd = await client.query(
      `UPDATE public.obs_identity_merges
       SET merge_status = 'REVERTED', reverted_at = now(), revert_reason = $3
       WHERE project_schema = $1 AND merge_id = $2
       RETURNING *`,
      [this.schemaName, mergeId, reason]
    );

    // Restore source_object_id back to its own independent canonical object
    await client.query(
      `UPDATE public.obs_objects
       SET canonical_object_id = object_id, identity_status = 'ACTIVE', updated_at = now()
       WHERE project_schema = $1 AND object_id = $2`,
      [this.schemaName, m.source_object_id]
    );

    // Re-apply any still-ACTIVE merges whose target was m.source_object_id
    await client.query(
      `UPDATE public.obs_objects o
       SET canonical_object_id = m.target_object_id, identity_status = 'MERGED', updated_at = now()
       FROM public.obs_identity_merges m
       WHERE o.project_schema = $1
         AND m.project_schema = $1
         AND m.merge_status = 'ACTIVE'
         AND m.target_object_id = $2
         AND o.object_id = m.source_object_id`,
      [this.schemaName, m.source_object_id]
    );

    return { alreadyReverted: false, merge: upd.rows[0] };
  }

  async listCandidateMatches({ status = 'PENDING', limit = 100 } = {}) {
    const res = await this.adminPool.query(
      `SELECT c.*, oa.display_name AS object_a_name, ob.display_name AS object_b_name
       FROM public.obs_candidate_matches c
       JOIN public.obs_objects oa ON oa.object_id = c.object_a_id
       JOIN public.obs_objects ob ON ob.object_id = c.object_b_id
       WHERE c.project_schema = $1 AND c.match_status = $2
       ORDER BY c.angular_sep_arcsec ASC
       LIMIT $3`,
      [this.schemaName, status, limit]
    );
    return res.rows;
  }
}
