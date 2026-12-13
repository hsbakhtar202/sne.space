import 'dotenv/config';
import { verifyVendorIntegrity } from '../scripts/verify-vendor.mjs';
import { createPool, parseDbConfig } from './db/pool.js';
import { runMigrations } from './db/migrate.js';
import { createObservatoryProjectSchema } from './db/projectSchema.js';
import { deployObservatoryL2 } from './rsm/cschemaDeployer.js';
import { startInternalRsmEngine } from './rsm/engineProcess.js';
import { RsmClient } from './rsm/rsmClient.js';
import { CycloRunner } from './rsm/cycloRunner.js';
import { IdentityResolver } from './identity/identityResolver.js';
import { BulkImporter } from './importers/bulkImporter.js';
import { ReplayEngine } from './replay/replayEngine.js';
import { ContinuousObserver } from './runtime/continuousObserver.js';
import { createGatewayApp } from './gateway/server.js';

export async function startObservatoryService({
  port = Number(process.env.PORT || 8090),
  dbConfig = parseDbConfig(),
  projectSlug = process.env.OBSERVATORY_PROJECT_SLUG || 'sne_observatory_v2',
  autoPollIntervalMs = Number(process.env.OBSERVATORY_AUTO_POLL_INTERVAL_MS || 0),
} = {}) {
  await verifyVendorIntegrity();

  const adminPool = createPool(dbConfig);
  await runMigrations(adminPool);

  const project = await createObservatoryProjectSchema(adminPool, {
    slug: projectSlug,
    name: 'SNE Historical Discovery Observatory (L2 v2)',
  });

  await deployObservatoryL2(adminPool, project.schemaName, { writeArtifact: true });

  const engine = await startInternalRsmEngine({ dbConfig, port: 0 });
  const rsmClient = new RsmClient({ engineBaseUrl: engine.baseUrl, adminPool, schemaName: project.schemaName });
  const cycloRunner = new CycloRunner({ rsmClient });

  // Phase 1: Canonical Identity Resolution
  const identityResolver = new IdentityResolver({
    adminPool,
    schemaName: project.schemaName,
    rsmClient,
    cycloRunner,
  });

  // Phase 3: Bulk Importer + Deterministic Conflict Detection + ObservationCoverage
  const bulkImporter = new BulkImporter({
    adminPool,
    schemaName: project.schemaName,
    rsmClient,
    cycloRunner,
    identityResolver,
  });
  await bulkImporter.ensureBootstrapped();

  // Phase 2 & 3 Query Layer: Zero-Leakage Historical Replay Engine
  const replayEngine = new ReplayEngine({
    adminPool,
    schemaName: project.schemaName,
    identityResolver,
  });

  // Phase 4: Continuous Live Observation
  const continuousObserver = new ContinuousObserver({
    bulkImporter,
    adminPool,
    schemaName: project.schemaName,
  });
  if (autoPollIntervalMs > 0) {
    continuousObserver.startBackgroundPolling(autoPollIntervalMs);
  }

  const app = createGatewayApp({
    adminPool,
    schemaName: project.schemaName,
    identityResolver,
    bulkImporter,
    replayEngine,
    continuousObserver,
  });

  const httpServer = await new Promise((resolve, reject) => {
    const s = app.listen(port, '0.0.0.0', () => resolve(s));
    s.on('error', reject);
  });

  const actualPort = httpServer.address().port;
  console.log(
    `[sne-rsm-observatory] L2 v2 Gateway on :${actualPort} | Internal RSM on 127.0.0.1:${engine.port} | Schema ${project.schemaName}`
  );

  return {
    port: actualPort,
    schemaName: project.schemaName,
    adminPool,
    engine,
    rsmClient,
    cycloRunner,
    identityResolver,
    bulkImporter,
    replayEngine,
    continuousObserver,
    async close() {
      continuousObserver.stopBackgroundPolling();
      await new Promise((resolve) => httpServer.close(resolve));
      await engine.close();
      await adminPool.end();
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startObservatoryService().catch((err) => {
    console.error('[sne-rsm-observatory] Fatal startup error:', err);
    process.exit(1);
  });
}
