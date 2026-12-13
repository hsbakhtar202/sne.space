import crypto from 'node:crypto';
import {
  angularSeparationArcsec,
  inferAliasNamespace,
  normalizeAlias,
  normalizeTriTemporal,
  sha256Hex,
} from '../utils/astroTime.js';

function lockKeyFromSchema(schemaName) {
  // Deterministic 32-bit signed integer advisory lock key scoped to project schema
  const buf = crypto.createHash('sha256').update(`identity_graph:${schemaName}`).digest();
  return buf.readInt32BE(0);
}

/**
 * Phase 1: Temporal & Reversible Canonical Identity Resolution Engine
 *
 * Guarantees:
 *   1. Persistent internal UUID `object_id` independent of external names.
 *   2. Cross-survey aliases (`obs_aliases`) stored append-only with provenance layer & tri-temporal timestamps.
 *   3. Coordinate-based candidate matching (`obs_candidate_matches`) — coordinates ALONE NEVER auto-merge!
 *   4. Temporalized reversible merges (`obs_identity_merges.published_at`):
 *      - `getClusterObjectIdsAsOf(objectId, asOf)` reconstructs the EXACT historical identity graph
 *        known at `asOf`, eliminating historical identity leakage!
 *   5. Transaction-scoped PostgreSQL advisory locking prevents inconsistent/cyclic graphs under concurrent merges.
 */
export class IdentityResolver {
  constructor({ adminPool, schemaName, rsmClient = null, cycloRunner = null }) {
    this.adminPool = adminPool;
    this.schemaName = schemaName;
    this.rsmClient = rsmClient;
    this.cycloRunner = cycloRunner;
  }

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
   * Present-day cluster (all objects currently sharing the same canonical_object_id).
   * MUST ONLY be used for current-state views, NEVER for historical point-in-time replay!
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
   * HISTORICAL IDENTITY GRAPH RECONSTRUCTION (Zero Historical Identity Leakage!).
   *
   * Reconstructs the connected component containing `seedObjectId` using ONLY
   * `obs_identity_merges` edges that were KNOWN at `asOfIso` and NOT YET reverted at `asOfIso`:
   *   - Edge active at `asOf` iff:
   *       published_at_status = 'KNOWN' AND published_at <= asOf
   *       AND (reverted_at IS NULL OR reverted_at > asOf)
   *   - If an edge was established on Jan 10, replaying Jan 5 returns ONLY `[seedObjectId]`!
   *   - If an edge was established on Jan 10 and reverted on Jan 20, replaying Jan 15 returns `[A, B]`
   *     and replaying Jan 25 returns ONLY `[seedObjectId]`.
   */
  async getClusterObjectIdsAsOf(seedObjectId, asOfIso, { unknownPublishedPolicy = 'EXCLUDE', client = this.adminPool } = {}) {
    const exists = await client.query(
      `SELECT object_id FROM public.obs_objects WHERE project_schema = $1 AND object_id = $2`,
      [this.schemaName, seedObjectId]
    );
    if (exists.rows.length === 0) return { clusterIds: [], excludedUnknownMerges: 0 };

    const relaxed = unknownPublishedPolicy === 'INCLUDE_BY_OBSERVED_AT';
    const edgeTimeClause = relaxed
      ? `(
          (published_at_status = 'KNOWN' AND published_at <= $2)
          OR (published_at_status = 'UNKNOWN' AND merged_at <= $2)
        )`
      : `(published_at_status = 'KNOWN' AND published_at <= $2)`;

    const edgesRes = await client.query(
      `SELECT source_object_id, target_object_id
       FROM public.obs_identity_merges
       WHERE project_schema = $1
         AND ${edgeTimeClause}
         AND (reverted_at IS NULL OR reverted_at > $2)`,
      [this.schemaName, asOfIso]
    );

    // Build undirected adjacency list over historical merges active at `asOf`
    const adj = new Map();
    const addEdge = (u, v) => {
      if (!adj.has(u)) adj.set(u, new Set());
      if (!adj.has(v)) adj.set(v, new Set());
      adj.get(u).add(v);
      adj.get(v).add(u);
    };
    for (const e of edgesRes.rows) {
      addEdge(e.source_object_id, e.target_object_id);
    }

    // BFS from seedObjectId
    const visited = new Set([seedObjectId]);
    const queue = [seedObjectId];
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const nxt of adj.get(cur) || []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }

    const unkRes = await client.query(
      `SELECT COUNT(*)::int AS c FROM public.obs_identity_merges
       WHERE project_schema = $1
         AND published_at_status = 'UNKNOWN'
         AND (source_object_id = ANY($2::uuid[]) OR target_object_id = ANY($2::uuid[]))`,
      [this.schemaName, [...visited]]
    );

    return {
      clusterIds: [...visited].sort(),
      excludedUnknownMerges: relaxed ? 0 : unkRes.rows[0].c,
    };
  }

  /**
   * Look up origin & canonical object by external alias.
   * For historical replay, `origin_object_id` is the exact object to which the alias was originally attached.
   */
  async findByAlias(aliasValue, client = this.adminPool) {
    const norm = normalizeAlias(aliasValue);
    if (!norm) return null;
    const res = await client.query(
      `SELECT o.canonical_object_id, a.origin_object_id, o.object_id, o.display_name,
              a.alias_namespace, a.alias_value, a.published_at, a.published_at_status
       FROM public.obs_aliases a
       JOIN public.obs_objects o ON o.object_id = a.origin_object_id
       WHERE a.project_schema = $1 AND a.normalized_alias = $2
       ORDER BY a.published_at ASC NULLS LAST, a.ingested_at ASC
       LIMIT 1`,
      [this.schemaName, norm]
    );
    return res.rows[0] || null;
  }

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
    const pubSource = tri.published_at_status === 'KNOWN'
      ? (input.publishedAtSource || 'EXPLICIT_UPSTREAM_TIMESTAMP')
      : 'UNKNOWN';
    const provLayer = input.provenanceLayer || 'SURVEY_ORIGINAL';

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
      canonicalObjectId = matchedCanonicalIds[0];
      matchedBy = 'MULTI_ALIAS_MATCH';
      if (allowSourceBackedMerge) {
        for (let i = 1; i < matchedCanonicalIds.length; i++) {
          const merged = await this.mergeObjects(matchedCanonicalIds[i], canonicalObjectId, {
            sourceCode,
            evidenceType: 'SOURCE_CROSSMATCH',
            reason: `Source ${sourceCode} asserted shared aliases (${normalizedKeys.slice(0, 4).join(', ')})`,
            evidenceJson: { aliases: normalizedKeys, raw: input.rawJson || {} },
            publishedAt: tri.published_at,
            publishedAtSource: tri.published_at ? (pubSource === 'ALERT_PACKET_APPROXIMATION' ? 'EXPLICIT_UPSTREAM_TIMESTAMP' : pubSource) : 'UNKNOWN',
            client,
          });
          mergesExecuted.push(merged);
        }
      }
    } else {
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

    const rawStr = JSON.stringify(input.rawJson || { displayName, aliases: [...aliasMap.values()] });
    for (const alias of aliasMap.values()) {
      const sha = sha256Hex({ objectId: canonicalObjectId, sourceCode, alias });
      await client.query(
        `INSERT INTO public.obs_aliases
           (project_schema, origin_object_id, alias_namespace, alias_value, normalized_alias,
            source_code, evidence_type, observed_at, published_at, published_at_status,
            published_at_source, provenance_layer, ingested_at,
            raw_json, payload_sha256, batch_capture_record_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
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
          pubSource,
          provLayer,
          tri.ingested_at,
          rawStr,
          sha,
          input.batchCaptureRecordId || null,
        ]
      );
    }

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
   * Concurrency-safe, temporalized, REVERSIBLE identity merge.
   *
   * Acquires a PostgreSQL transaction-scoped advisory lock (`pg_advisory_xact_lock`)
   * so concurrent merges can NEVER produce cycles, dangling canonical pointers, or split brains.
   * Records `published_at` (when the identity association became known) for zero-leakage replay.
   */
  async mergeObjects(sourceObjectId, targetObjectId, {
    sourceCode = 'operator',
    evidenceType = 'OPERATOR_MERGE',
    reason = 'Source-backed identity association',
    evidenceJson = {},
    publishedAt = null,
    publishedAtSource = null,
    client = null,
  } = {}) {
    const ownClient = !client;
    const db = ownClient ? await this.adminPool.connect() : client;
    try {
      if (ownClient) await db.query('BEGIN');
      // Serialize identity graph mutations per project_schema to guarantee consistency under concurrency
      await db.query('SELECT pg_advisory_xact_lock($1)', [lockKeyFromSchema(this.schemaName)]);

      const srcCanonical = await this.resolveCanonicalId(sourceObjectId, db);
      const dstCanonical = await this.resolveCanonicalId(targetObjectId, db);
      if (!srcCanonical) throw new Error(`Source object not found: ${sourceObjectId}`);
      if (!dstCanonical) throw new Error(`Target object not found: ${targetObjectId}`);
      if (srcCanonical === dstCanonical) {
        if (ownClient) await db.query('COMMIT');
        return { alreadyMerged: true, sourceObjectId: srcCanonical, targetObjectId: dstCanonical };
      }

      const tri = normalizeTriTemporal({ publishedAt });
      const effPubSource = tri.published_at_status === 'KNOWN'
        ? (publishedAtSource || (evidenceType === 'OPERATOR_MERGE' ? 'OPERATOR_ASSERTION' : 'EXPLICIT_UPSTREAM_TIMESTAMP'))
        : 'UNKNOWN';

      const mergeRes = await db.query(
        `INSERT INTO public.obs_identity_merges
           (project_schema, source_object_id, target_object_id, merge_status, evidence_type,
            source_code, reason, evidence_json, published_at, published_at_status, published_at_source)
         VALUES ($1, $2, $3, 'ACTIVE', $4, $5, $6, $7, $8, $9, $10)
         RETURNING *`,
        [
          this.schemaName,
          srcCanonical,
          dstCanonical,
          evidenceType,
          sourceCode,
          reason,
          JSON.stringify(evidenceJson),
          tri.published_at,
          tri.published_at_status,
          effPubSource,
        ]
      );
      const mergeRow = mergeRes.rows[0];

      // Flatten all pointers in srcCanonical's component to dstCanonical atomically under lock
      await db.query(
        `UPDATE public.obs_objects
         SET canonical_object_id = $3,
             identity_status = CASE WHEN object_id = $3 THEN 'ACTIVE' ELSE 'MERGED' END,
             updated_at = now()
         WHERE project_schema = $1 AND canonical_object_id = $2`,
        [this.schemaName, srcCanonical, dstCanonical]
      );

      const [objA, objB] = srcCanonical < dstCanonical ? [srcCanonical, dstCanonical] : [dstCanonical, srcCanonical];
      await db.query(
        `UPDATE public.obs_candidate_matches
         SET match_status = 'MERGED', resolved_at = now()
         WHERE project_schema = $1 AND object_a_id = $2 AND object_b_id = $3 AND match_status = 'PENDING'`,
        [this.schemaName, objA, objB]
      );

      if (ownClient) await db.query('COMMIT');
      return { alreadyMerged: false, merge: mergeRow };
    } catch (err) {
      if (ownClient) await db.query('ROLLBACK');
      throw err;
    } finally {
      if (ownClient) db.release();
    }
  }

  /**
   * Concurrency-safe REVERT of a prior merge, recomputing canonical pointers cleanly
   * from the remaining ACTIVE edges in `obs_identity_merges`.
   */
  async revertMerge(mergeId, { reason = 'Association disproved', revertedAt = null, client = null } = {}) {
    const ownClient = !client;
    const db = ownClient ? await this.adminPool.connect() : client;
    try {
      if (ownClient) await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock($1)', [lockKeyFromSchema(this.schemaName)]);

      const res = await db.query(
        `SELECT * FROM public.obs_identity_merges
         WHERE project_schema = $1 AND merge_id = $2`,
        [this.schemaName, mergeId]
      );
      if (res.rows.length === 0) throw new Error(`Merge not found: ${mergeId}`);
      const m = res.rows[0];
      if (m.merge_status === 'REVERTED') {
        if (ownClient) await db.query('COMMIT');
        return { alreadyReverted: true, merge: m };
      }

      const revIso = revertedAt ? new Date(revertedAt).toISOString() : new Date().toISOString();
      const upd = await db.query(
        `UPDATE public.obs_identity_merges
         SET merge_status = 'REVERTED', reverted_at = $3, revert_reason = $4
         WHERE project_schema = $1 AND merge_id = $2
         RETURNING *`,
        [this.schemaName, mergeId, revIso, reason]
      );

      // Recompute canonical_object_id cleanly for every node in the affected component from remaining ACTIVE edges
      const affectedRes = await db.query(
        `SELECT object_id FROM public.obs_objects
         WHERE project_schema = $1
           AND (canonical_object_id = $2 OR object_id = $3 OR canonical_object_id = $3)`,
        [this.schemaName, m.target_object_id, m.source_object_id]
      );
      const affectedIds = affectedRes.rows.map((r) => r.object_id);

      const activeEdges = await db.query(
        `SELECT source_object_id, target_object_id
         FROM public.obs_identity_merges
         WHERE project_schema = $1
           AND merge_status = 'ACTIVE'
           AND (source_object_id = ANY($2::uuid[]) OR target_object_id = ANY($2::uuid[]))
         ORDER BY merged_at ASC`,
        [this.schemaName, affectedIds]
      );

      // Build parent map from remaining ACTIVE directed edges
      const parent = new Map();
      for (const id of affectedIds) parent.set(id, id);
      const findRoot = (x) => {
        let cur = x;
        const seen = new Set();
        while (parent.has(cur) && parent.get(cur) !== cur && !seen.has(cur)) {
          seen.add(cur);
          cur = parent.get(cur);
        }
        return cur;
      };
      for (const e of activeEdges.rows) {
        if (!parent.has(e.source_object_id)) parent.set(e.source_object_id, e.source_object_id);
        if (!parent.has(e.target_object_id)) parent.set(e.target_object_id, e.target_object_id);
        const rSrc = findRoot(e.source_object_id);
        const rDst = findRoot(e.target_object_id);
        if (rSrc !== rDst) parent.set(rSrc, rDst);
      }

      for (const id of affectedIds) {
        const root = findRoot(id);
        await db.query(
          `UPDATE public.obs_objects
           SET canonical_object_id = $3,
               identity_status = $4,
               updated_at = now()
           WHERE project_schema = $1 AND object_id = $2`,
          [this.schemaName, id, root, root === id ? 'ACTIVE' : 'MERGED']
        );
      }

      if (ownClient) await db.query('COMMIT');
      return { alreadyReverted: false, merge: upd.rows[0] };
    } catch (err) {
      if (ownClient) await db.query('ROLLBACK');
      throw err;
    } finally {
      if (ownClient) db.release();
    }
  }

  /**
   * Verify identity graph integrity invariant (zero cycles, every canonical_object_id points to an ACTIVE root).
   */
  async verifyIdentityGraphIntegrity() {
    const res = await this.adminPool.query(
      `SELECT o.object_id, o.canonical_object_id, o.identity_status,
              c.canonical_object_id AS parent_canonical, c.identity_status AS parent_status
       FROM public.obs_objects o
       LEFT JOIN public.obs_objects c
         ON c.project_schema = o.project_schema AND c.object_id = o.canonical_object_id
       WHERE o.project_schema = $1`,
      [this.schemaName]
    );
    const violations = [];
    for (const r of res.rows) {
      if (!r.parent_canonical) {
        violations.push({ object_id: r.object_id, issue: 'DANGLING_CANONICAL_POINTER' });
      } else if (r.parent_canonical !== r.canonical_object_id || r.parent_status !== 'ACTIVE') {
        violations.push({ object_id: r.object_id, issue: 'NON_ROOT_OR_INACTIVE_CANONICAL', canonical: r.canonical_object_id });
      }
      if (r.identity_status === 'ACTIVE' && r.canonical_object_id !== r.object_id) {
        violations.push({ object_id: r.object_id, issue: 'ACTIVE_OBJECT_POINTS_ELSEWHERE' });
      }
    }
    return { valid: violations.length === 0, totalObjects: res.rows.length, violations };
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
