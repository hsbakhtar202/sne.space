import express from 'express';

/**
 * Hosts the vendored canonical RSM :3050 service modules strictly on 127.0.0.1 (loopback-only).
 * Zero edits to vendored L0/L1 code.
 */
export async function startInternalRsmEngine({ dbConfig, port = 0 }) {
  process.env.DB_HOST = dbConfig.host;
  process.env.DB_PORT = String(dbConfig.port);
  process.env.DB_NAME = dbConfig.database;
  process.env.DB_USER = dbConfig.user;
  process.env.DB_PASSWORD = dbConfig.password;

  const dbConnector = await import('../../vendor/rsm/src-backend/services/dbConnector.js');
  if (dbConnector.pool) {
    if (typeof dbConnector.pool.on === 'function') {
      dbConnector.pool.on('error', () => {});
    }
    if (dbConnector.pool.options && dbConnector.pool.options.database !== dbConfig.database) {
      dbConnector.pool.options.database = dbConfig.database;
      dbConnector.pool.options.host = dbConfig.host;
      dbConnector.pool.options.port = Number(dbConfig.port);
      dbConnector.pool.options.user = dbConfig.user;
      dbConnector.pool.options.password = dbConfig.password;
      for (const idle of [...(dbConnector.pool._idle || [])]) {
        idle.client.end().catch(() => {});
      }
    }
  }

  const [
    elementumService,
    instanceService,
    propertyService,
    dependencyService,
    sourceService,
    validationService,
    accessGrantService,
    praxisService,
    cycloService,
    predicateService,
  ] = await Promise.all([
    import('../../vendor/rsm/src-backend/services/api/elementumService.js'),
    import('../../vendor/rsm/src-backend/services/api/instanceService.js'),
    import('../../vendor/rsm/src-backend/services/api/propertyService.js'),
    import('../../vendor/rsm/src-backend/services/api/dependencyService.js'),
    import('../../vendor/rsm/src-backend/services/api/sourceService.js'),
    import('../../vendor/rsm/src-backend/services/api/validationService.js'),
    import('../../vendor/rsm/src-backend/services/api/accessGrantService.js'),
    import('../../vendor/rsm/src-backend/services/api/praxisService.js'),
    import('../../vendor/rsm/src-backend/services/api/cycloService.js'),
    import('../../vendor/rsm/src-backend/services/api/predicateService.js'),
  ]);

  const services = {
    elementum: elementumService,
    instance: instanceService,
    property: propertyService,
    dependency: dependencyService,
    source: sourceService,
    validation: validationService,
    accessGrant: accessGrantService,
    praxis: praxisService,
    cyclo: cycloService,
    predicate: predicateService,
  };

  const app = express();
  app.use(express.json({ limit: '10mb' }));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'sne-rsm-engine-internal' });
  });

  app.post('/internal/rpc/:service/:method', async (req, res) => {
    const { service, method } = req.params;
    const schemaName = req.headers['x-rsm-schema'];
    const mod = services[service];
    if (!mod || typeof mod[method] !== 'function') {
      return res.status(404).json({ ok: false, error: `Unknown RSM method ${service}.${method}` });
    }
    if (!schemaName || !/^project_[a-zA-Z0-9_]+$/.test(String(schemaName))) {
      return res.status(400).json({ ok: false, error: 'Valid x-rsm-schema header is required' });
    }
    const args = Array.isArray(req.body?.args) ? req.body.args : [];
    try {
      const result = await dbConnector.runWithProjectSchema(String(schemaName), () => mod[method](...args));
      return res.json({ ok: true, result });
    } catch (err) {
      return res.status(err.statusCode || 400).json({
        ok: false,
        error: err.message,
        code: err.code || undefined,
      });
    }
  });

  const server = await new Promise((resolve, reject) => {
    const s = app.listen(port, '127.0.0.1', () => resolve(s));
    s.on('error', reject);
  });

  const addr = server.address();
  return {
    host: '127.0.0.1',
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    services,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      if (dbConnector.pool && typeof dbConnector.pool.end === 'function') {
        await dbConnector.pool.end().catch(() => {});
      }
    },
  };
}
