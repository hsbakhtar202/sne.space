import 'dotenv/config';
import { verifyVendorIntegrity } from '../scripts/verify-vendor.mjs';
import { createPool, parseDbConfig } from './db/pool.js';
import { runMigrations } from './db/migrate.js';
import { createObservatoryProjectSchema } from './db/projectSchema.js';
import { deployObservatoryL2 } from './rsm/cschemaDeployer.js';
import { startInternalRsmEngine } from './rsm/engineProcess.js';
import { RsmClient } from './rsm/rsmClient.js';
import { CycloRunner } from './rsm/cycloRunner.js';
import { ObservatoryService } from './runtime/observatoryService.js';
import { createGatewayApp } from './gateway/server.js';

export async function startObservatoryService({ port = Number(process.env.PORT || 8090), dbConfig = parseDbConfig(), projectSlug = process.env.OBSERVATORY_PROJECT_SLUG || 'sne_observatory' } = {}) {
  await verifyVendorIntegrity();

  const adminPool = createPool(dbConfig);
  await runMigrations(adminPool);

  const project = await createObservatoryProjectSchema(adminPool, {
    slug: projectSlug,
    name: 'SNE Transient Time-Series Observatory',
  });

  await deployObservatoryL2(adminPool, project.schemaName, { writeArtifact: true });

  const engine = await startInternalRsmEngine({ dbConfig, port: 0 });
  const rsmClient = new RsmClient({ engineBaseUrl: engine.baseUrl, adminPool, schemaName: project.schemaName });
  const cycloRunner = new CycloRunner({ rsmClient });
  const observatory = new ObservatoryService({ rsmClient, cycloRunner, adminPool });
  await observatory.ensureBootstrapped();

  const app = createGatewayApp({ observatory, adminPool, schemaName: project.schemaName });
  const httpServer = await new Promise((resolve, reject) => {
    const s = app.listen(port, '0.0.0.0', () => resolve(s));
    s.on('error', reject);
  });

  const actualPort = httpServer.address().port;
  console.log(`[sne-rsm-observatory] Gateway on :${actualPort} | Internal RSM engine on 127.0.0.1:${engine.port} | Schema ${project.schemaName}`);

  return {
    port: actualPort,
    schemaName: project.schemaName,
    adminPool,
    engine,
    rsmClient,
    cycloRunner,
    observatory,
    async close() {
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
