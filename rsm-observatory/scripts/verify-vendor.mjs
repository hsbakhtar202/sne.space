import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const VENDOR_ROOT = path.join(PROJECT_ROOT, 'vendor', 'rsm');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export async function verifyVendorIntegrity() {
  const manifestPath = path.join(VENDOR_ROOT, 'MANIFEST.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  const failures = [];

  for (const entry of manifest.files) {
    const filePath = path.join(VENDOR_ROOT, entry.relativePath);
    try {
      const content = await fs.readFile(filePath);
      const actualHash = sha256(content);
      if (actualHash !== entry.sha256) {
        failures.push(`SHA-256 mismatch: ${entry.relativePath}`);
      }
    } catch {
      failures.push(`Missing vendored file: ${entry.relativePath}`);
    }
  }

  if (failures.length > 0) {
    const err = new Error(`Vendor integrity verification failed:\n${failures.join('\n')}`);
    err.failures = failures;
    throw err;
  }
  return { verifiedCount: manifest.files.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  verifyVendorIntegrity()
    .then(({ verifiedCount }) => {
      console.log(`Vendor integrity OK: ${verifiedCount}/${verifiedCount} canonical RSM files match SHA-256 MANIFEST.json.`);
    })
    .catch((err) => {
      console.error(err.message);
      process.exit(1);
    });
}
