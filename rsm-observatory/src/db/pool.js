import pg from 'pg';

const { Pool } = pg;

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
