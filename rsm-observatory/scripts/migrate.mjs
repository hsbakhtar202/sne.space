import 'dotenv/config';
import { createPool } from '../src/db/pool.js';
import { runMigrations } from '../src/db/migrate.js';

const pool = createPool();
try {
  const res = await runMigrations(pool);
  console.log(`Migrations complete: ${res.applied.length} newly applied (${res.total} total).`);
} finally {
  await pool.end();
}
