import {
  fetchAlerceObjectHistory,
  fetchAlerceRecent,
  fetchFinkLsstRecent,
  fetchFinkObjectHistory,
  fetchFinkZtfWithHistory,
  fetchFromSneSpace,
  fetchLasairHistoricalWindow,
} from '../importers/historicalConnectors.js';

/**
 * Phase 4: Continuous Live Observation Orchestrator (Zero LLM Inference).
 *
 * Polls live brokers & catalog feeds, appends only genuinely new measurements,
 * preserves classification progression, detects conflicts deterministically,
 * and records ObservationCoverage + explicit gap flags whenever a source fails
 * or returns zero records.
 */
export class ContinuousObserver {
  constructor({ bulkImporter, adminPool, schemaName }) {
    this.bulkImporter = bulkImporter;
    this.adminPool = adminPool;
    this.schemaName = schemaName;
    this._timer = null;
  }

  /**
   * Run one complete deterministic live observation cycle across enabled sources.
   */
  async pollAll({ limitPerSource = 5, sources = ['fink_ztf', 'fink_lsst', 'alerce_ztf', 'lasair_sql'] } = {}) {
    const windowEnd = new Date().toISOString();
    const hourBucket = windowEnd.slice(0, 13);
    const results = {};

    const tasks = {
      fink_ztf: async () => fetchFinkZtfWithHistory({ nPerClass: limitPerSource }),
      fink_lsst: async () => fetchFinkLsstRecent({ n: limitPerSource }),
      alerce_ztf: async () => fetchAlerceRecent({ pageSizePerClass: limitPerSource }),
      lasair_sql: async () => {
        if (!process.env.LASAIR_API_TOKEN) return null; // unconfigured -> skip cleanly
        const startDate = new Date(Date.now() - 14 * 86400 * 1000).toISOString().slice(0, 10);
        return fetchLasairHistoricalWindow({ startDate, limit: Math.min(200, limitPerSource * 20) });
      },
    };

    for (const srcCode of sources) {
      const fn = tasks[srcCode];
      if (!fn) continue;
      const pollKey = `live:${srcCode}:${hourBucket}:${Date.now()}`;
      try {
        const bundles = await fn();
        if (bundles === null) {
          results[srcCode] = { skipped: true, reason: 'credentials_not_configured' };
          continue;
        }
        const imp = await this.bulkImporter.importBundles({
          sourceCode: srcCode,
          bundles,
          idempotencyKey: pollKey,
          ingestMode: 'LIVE',
          windowEndAt: windowEnd,
          gapDetected: bundles.length === 0,
          gapReason: bundles.length === 0 ? `Source ${srcCode} returned 0 live items` : null,
        });
        results[srcCode] = { ok: true, ...imp };
      } catch (err) {
        // Record an explicit ObservationCoverage gap row so ingestion gaps are observable!
        const gapRes = await this.bulkImporter.importBundles({
          sourceCode: srcCode,
          bundles: [],
          idempotencyKey: `${pollKey}:gap`,
          ingestMode: 'LIVE',
          windowEndAt: windowEnd,
          gapDetected: true,
          gapReason: `Poll error: ${err.message}`,
        }).catch(() => null);
        results[srcCode] = { ok: false, error: err.message, gapRecorded: Boolean(gapRes) };
      }
    }

    return { polledAt: windowEnd, results };
  }

  /**
   * Pull full historical lightcurve + alert packets for a specific ZTF object from both Fink and ALeRCE.
   */
  async importZtfObjectHistory(ztfOid) {
    const out = {};
    const [fink, alerce] = await Promise.allSettled([
      fetchFinkObjectHistory(ztfOid),
      fetchAlerceObjectHistory(ztfOid),
    ]);

    if (fink.status === 'fulfilled' && fink.value) {
      out.fink_ztf = await this.bulkImporter.importBundles({
        sourceCode: 'fink_ztf',
        bundles: [fink.value],
        idempotencyKey: `hist:fink:${ztfOid}:${Date.now()}`,
        ingestMode: 'BACKFILL',
      });
    } else {
      out.fink_ztf = { skipped: true, error: fink.reason?.message || 'no_alerts' };
    }

    if (alerce.status === 'fulfilled' && alerce.value) {
      out.alerce_ztf = await this.bulkImporter.importBundles({
        sourceCode: 'alerce_ztf',
        bundles: [alerce.value],
        idempotencyKey: `hist:alerce:${ztfOid}:${Date.now()}`,
        ingestMode: 'BACKFILL',
      });
    } else {
      out.alerce_ztf = { skipped: true, error: alerce.reason?.message || 'no_lightcurve' };
    }

    return { ztfOid, ...out };
  }

  /**
   * Pull one event from sne.space and import all photometry, non-detections, spectra, classifications, and hosts.
   */
  async importSneSpaceEvent(eventName) {
    const bundle = await fetchFromSneSpace(eventName);
    return this.bulkImporter.importBundles({
      sourceCode: 'sne_space',
      bundles: [bundle],
      idempotencyKey: `sne_space:${bundle.target.displayName}:${new Date().toISOString().slice(0, 13)}`,
      ingestMode: 'BACKFILL',
    });
  }

  /**
   * Backfill a historical date range from Lasair `crossmatch_tns` (e.g. 2022-01-01 to 2026-12-31).
   */
  async backfillLasairWindow({ startDate, endDate, limit = 500 }) {
    const bundles = await fetchLasairHistoricalWindow({ startDate, endDate, limit });
    return this.bulkImporter.importBundles({
      sourceCode: 'lasair_sql',
      bundles,
      idempotencyKey: `lasair_window:${startDate}:${endDate || 'now'}:${limit}`,
      ingestMode: 'BACKFILL',
      windowStartAt: startDate ? `${startDate}T00:00:00.000Z` : null,
      windowEndAt: endDate ? `${endDate}T00:00:00.000Z` : new Date().toISOString(),
      gapDetected: bundles.length === 0,
      gapReason: bundles.length === 0 ? `No Lasair rows in [${startDate}, ${endDate || 'now'})` : null,
    });
  }

  startBackgroundPolling(intervalMs) {
    if (!intervalMs || intervalMs < 60000) return;
    this.stopBackgroundPolling();
    this._timer = setInterval(() => {
      this.pollAll({ limitPerSource: 5 }).catch((err) => {
        console.error('[ContinuousObserver] Background poll failed:', err.message);
      });
    }, intervalMs);
    this._timer.unref?.();
  }

  stopBackgroundPolling() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }
}
