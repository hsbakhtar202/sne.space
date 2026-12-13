import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const SOURCE_ROOT = process.env.RSM_SOURCE_ROOT || '/Users/haseeb/Desktop/WorkingDev/RSM-views-updates';
const VENDOR_ROOT = path.join(PROJECT_ROOT, 'vendor', 'rsm');

export const PINNED_RSM_FILES = [
  // Canonical SQL DDL & functions
  'all-in-one-dev/elementum/backend/sql/001_platform_tables.sql',
  'all-in-one-dev/elementum/backend/sql/001_initial_schema.sql',
  'all-in-one-dev/elementum/backend/sql/003_workflow_functions.sql',
  'all-in-one-dev/elementum/backend/sql/004_validation_functions.sql',
  'all-in-one-dev/elementum/backend/sql/005_dependency_functions.sql',
  'all-in-one-dev/elementum/backend/sql/006_schema_fixes.sql',
  'all-in-one-dev/elementum/backend/sql/006_workflow_functions.sql',

  // Canonical L0/L1 Kernel, Builder & Deterministic Populator
  'core/utils/cschemaKernel.js',
  'core/utils/schemaFieldMetadata.js',
  'business/services/ruleEngine/ruleEngineRuntimeCore.js',
  'all-in-one-dev/multi/new-functionality/cschema-vertical-extension-prompt-builder.js',
  'all-in-one-dev/multi/services/cschema-populator.js',

  // Canonical :3050 Service Engine
  'src-backend/services/server.js',
  'src-backend/services/dbConnector.js',
  'src-backend/services/api/elementumService.js',
  'src-backend/services/api/instanceService.js',
  'src-backend/services/api/instanceValidation.js',
  'src-backend/services/api/propertyService.js',
  'src-backend/services/api/dependencyService.js',
  'src-backend/services/api/sourceService.js',
  'src-backend/services/api/validationService.js',
  'src-backend/services/api/accessGrantService.js',
  'src-backend/services/api/praxisService.js',
  'src-backend/services/api/cycloService.js',
  'src-backend/services/api/predicateService.js',
  'src-backend/utils/transformers.js',
  'src-backend/utils/apiClient.js',
  'src-backend/utils/constants.js',
];

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function syncVendor() {
  await fs.rm(VENDOR_ROOT, { recursive: true, force: true });
  await fs.mkdir(VENDOR_ROOT, { recursive: true });

  const manifestFiles = [];
  for (const relPath of PINNED_RSM_FILES) {
    const src = path.join(SOURCE_ROOT, relPath);
    const dst = path.join(VENDOR_ROOT, relPath);
    const content = await fs.readFile(src);
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.writeFile(dst, content);
    manifestFiles.push({
      relativePath: relPath,
      sha256: sha256(content),
      bytes: content.length,
    });
  }

  // CJS boundary + zero-LLM stub for cschema-populator.js
  const cjsPkgPath = path.join(VENDOR_ROOT, 'all-in-one-dev', 'multi', 'package.json');
  await fs.writeFile(cjsPkgPath, JSON.stringify({ type: 'commonjs' }, null, 2) + '\n');

  const stubUtilsPath = path.join(VENDOR_ROOT, 'all-in-one-dev', 'multi', 'utils', 'utils.js');
  await fs.mkdir(path.dirname(stubUtilsPath), { recursive: true });
  await fs.writeFile(
    stubUtilsPath,
    `'use strict';\nasync function callOpenAI() {\n  throw new Error('LLM inference is strictly disabled in sne-rsm-observatory runtime');\n}\nmodule.exports = { callOpenAI };\n`
  );

  const manifest = {
    sourceRoot: SOURCE_ROOT,
    generatedAt: new Date().toISOString(),
    fileCount: manifestFiles.length,
    files: manifestFiles,
  };
  await fs.writeFile(path.join(VENDOR_ROOT, 'MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(`Vendored ${manifestFiles.length} canonical RSM files into rsm-observatory/vendor/rsm/.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  syncVendor().catch((err) => {
    console.error('Vendor sync failed:', err);
    process.exit(1);
  });
}
