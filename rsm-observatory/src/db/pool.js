import pg from 'pg';

const { Pool, types } = pg;

// Mirror canonical L1 dbConnector.js: guarantee PostgreSQL TIMESTAMP WITHOUT TIME ZONE
// (OID 1114) is ALWAYS parsed as UTC regardless of host OS timezone.
types.setTypeParser(1114, (val) => {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  if (!s) return null;
  const iso = s.includes('T') ? s : s.replace(' ', 'T');
  return /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(iso) ? new Date(iso) : new Date(`${iso}Z`);
});

export function parseDbConfig(env = process.env) {
  if (env.DATABASE_URL) {
    const u = new URL(env.DATABASE_URL);
    return {
      host: u.hostname,
      port: Number(u.port || 5432),
      database: u.pathname.replace(/^\//, ''),
      user: decodeURIComponent(u.username || 'postgres'),
      password: decodeURIComponent(u.password || ''),
    };
  }
  return {
    host: env.PGHOST || env.DB_HOST || '127.0.0.1',
    port: Number(env.PGPORT || env.DB_PORT || 5432),
    database: env.PGDATABASE || env.DB_NAME || 'sne_observatory',
    user: env.PGUSER || env.DB_USER || 'postgres',
    password: env.PGPASSWORD || env.DB_PASSWORD || 'postgres',
  };
}

export function createPool(dbConfig = parseDbConfig()) {
  const pool = new Pool({
    host: dbConfig.host,
    port: dbConfig.port,
    database: dbConfig.database,
    user: dbConfig.user,
    password: dbConfig.password,
    max: 16,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  });
  pool.on('error', (err) => {
    console.error('[pg pool error]', err.message);
  });
  return pool;
}
