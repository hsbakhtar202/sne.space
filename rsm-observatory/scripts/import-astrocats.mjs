#!/usr/bin/env node
/**
 * Standalone CLI to bulk-import any local AstroCats directory tree directly into PostgreSQL 16.
 *
 * Usage:
 *   node scripts/import-astrocats.mjs --dir ../serve/www/astrocats/astrocats/supernovae/output --max-files 500 --chunk-size 50
 */
import 'dotenv/config';
import path from 'node:path';
import { startObservatoryService } from '../src/index.js';

function parseArgs(argv) {
  const opts = { dir: '', maxFiles: Infinity, chunkSize: 50 };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--dir' && argv[i + 1]) opts.dir = argv[++i];
    else if (argv[i] === '--max-files' && argv[i + 1]) opts.maxFiles = Number(argv[++i]);
    else if (argv[i] === '--chunk-size' && argv[i + 1]) opts.chunkSize = Number(argv[++i]);
  }
  return opts;
}

const args = parseArgs(process.argv);
if (!args.dir) {
  console.error('Usage: node scripts/import-astrocats.mjs --dir <astrocats-output-dir> [--max-files N] [--chunk-size 50]');
  process.exit(1);
}

const svc = await startObservatoryService({ port: 0 });
try {
  const t0 = Date.now();
  const summary = await svc.bulkImporter.importAstrocatsDirectory(path.resolve(args.dir), {
    maxFiles: args.maxFiles,
    chunkSize: args.chunkSize,
  });
  console.log(JSON.stringify({ elapsedMs: Date.now() - t0, ...summary }, null, 2));
} finally {
  await svc.close();
}
