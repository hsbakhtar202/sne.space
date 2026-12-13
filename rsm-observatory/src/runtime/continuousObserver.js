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
 * Correctly separates:
 *   - COMPLETE_WITH_DATA  (normal data received -> gap_detected = false)
 *   - COMPLETE_EMPTY      (source succeeded with 0 rows -> gap_detected = FALSE!)
 *   - PARTIAL_TRUNCATED   (hit pagination limit -> gap_detected = TRUE!)
 *   - FAILED_ERROR        (HTTP/network error -> gap_detected = TRUE!)
 */
export class ContinuousObserver {
  constructor({ bulkImporter, adminPool, schemaName }) {
    this.bulkImporter = bulkImporter;
    this.adminPool = adminPool;
    this.schemaName = schemaName;
    this._timer = null;
  }

  async pollAll({ limitPerSource = 5, sources = ['fink_ztf', 'fink_lsst', 'alerce_ztf', 'lasair_sql'] } = {}) {
    const windowEnd = new Date().toISOString();
    const hourBucket = windowEnd.slice(0, 13);
    const results = {};

    const tasks = {
      fink_ztf: async () => ({
        bundles: await fetchFinkZtfWithHistory({ nPerClass: limitPerSource }),
        requestedLimit: limitPerSource * 3,
      }),
      fink_lsst: async () => ({
        bundles: await fetchFinkLsstRecent({ n: limitPerSource }),
        requestedLimit: limitPerSource,
      }),
      alerce_ztf: async () => ({
        bundles: await fetchAlerceRecent({ pageSizePerClass: limitPerSource }),
        requestedLimit: limitPerSource * 3,
      }),
      lasair_sql: async () => {
        if (!process.env.LASAIR_API_TOKEN) return null;
        const startDate = new Date(Date.now() - 14 * 86400 * 1000).toISOString().slice(0, 10);
        const lim = Math.min(200, limitPerSource * 20);
        return {
          bundles: await fetchLasairHistoricalWindow({ startDate, limit: lim }),
          requestedLimit: lim,
        };
      },
    };

    for (const srcCode of sources) {
      const fn = tasks[srcCode];
      if (!fn) continue;
      const pollKey = `live:${srcCode}:${hourBucket}:${Date.now()}`;
      try {
        const out = await fn();
        if (out === null) {
          results[srcCode] = { skipped: true, reason: 'credentials_not_configured' };
          continue;
        }
        const { bundles, requestedLimit } = out;
        const imp = await this.bulkImporter.importBundles({
          sourceCode: srcCode,
          bundles,
          idempotencyKey: pollKey,
          ingestMode: 'LIVE',
          windowEndAt: windowEnd,
          requestedLimit,
          upstreamReturned: bundles.length,
          cursorName: 'live_poll',
          cursorAfter: windowEnd,
        });
        results[srcCode] = { ok: true, ...imp };
      } catch (err) {
        const gapRes = await this.bulkImporter.importBundles({
          sourceCode: srcCode,
          bundles: [],
          idempotencyKey: `${pollKey}:error`,
          ingestMode: 'LIVE',
          windowEndAt: windowEnd,
          retrievalStatus: 'FAILED_ERROR',
          upstreamReturned: 0,
          gapDetected: true,
          gapReason: `Poll error: ${err.message}`,
          cursorName: 'live_poll',
        }).catch(() => null);
        results[srcCode] = { ok: false, error: err.message, gapRecorded: Boolean(gapRes) };
      }
    }

    return { polledAt: windowEnd, results };
  }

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

  async importSneSpaceEvent(eventName) {
    const bundle = await fetchFromSneSpace(eventName);
    return this.bulkImporter.importBundles({
      sourceCode: 'sne_space',
      bundles: [bundle],
      idempotencyKey: `sne_space:${bundle.target.displayName}:${new Date().toISOString().slice(0, 13)}`,
      ingestMode: 'BACKFILL',
    });
  }

  async backfillLasairWindow({ startDate, endDate, limit = 500 }) {
    const bundles = await fetchLasairHistoricalWindow({ startDate, endDate, limit });
    return this.bulkImporter.importBundles({
      sourceCode: 'lasair_sql',
      bundles,
      idempotencyKey: `lasair_window:${startDate}:${endDate || 'now'}:${limit}`,
      ingestMode: 'BACKFILL',
      windowStartAt: startDate ? `${startDate}T00:00:00.000Z` : null,
      windowEndAt: endDate ? `${endDate}T00:00:00.000Z` : new Date().toISOString(),
      requestedLimit: limit,
      upstreamReturned: bundles.length,
      cursorName: 'lasair_historical',
      cursorBefore: startDate,
      cursorAfter: endDate || new Date().toISOString().slice(0, 10),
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
