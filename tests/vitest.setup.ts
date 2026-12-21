import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach } from 'vitest';

// Ensure unit tests start in a deterministic local-host baseline instead of inheriting
// outer sandbox Cloud Run variables (K_SERVICE / CLOUD_RUN_JOB).
// Cloud Run fail-closed behavior is explicitly tested in tests/credentialAudit.test.ts.
delete process.env.K_SERVICE;
delete process.env.CLOUD_RUN_JOB;
delete process.env.MINATO_VAULT_SECRET;
delete process.env.MINATO_VAULT_DURABLE;

// Isolate every Vitest worker/file inside its own exclusive temp directory under os.tmpdir()
// so tests NEVER read/write /root/.minato or collide during parallel execution.
const realHomeMinato = path.resolve(os.homedir(), '.minato');
const existingDataDir = process.env.MINATO_DATA_DIR?.trim();
const isUnsafeOrUnset =
  !existingDataDir ||
  path.resolve(existingDataDir) === realHomeMinato ||
  path.resolve(existingDataDir).startsWith(realHomeMinato + path.sep);

let createdTempDir: string | null = null;
let testFailedInFile = false;

if (isUnsafeOrUnset) {
  createdTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-vitest-'));
  process.env.MINATO_DATA_DIR = createdTempDir;
}

afterEach((ctx) => {
  if (ctx.task.result?.state === 'fail') {
    testFailedInFile = true;
  }
});

function cleanupIsolatedDir(): void {
  if (!createdTempDir) return;
  const target = createdTempDir;
  createdTempDir = null;
  const keepTmp = process.env.MINATO_TEST_KEEP_TMP === '1';
  if (testFailedInFile || keepTmp) {
    process.stderr.write(
      `[vitest-isolation] Conservando directorio diagnóstico temporal: ${target}\n`
    );
    return;
  }
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup of temp dir only (never touches real user home)
  }
}

afterAll(() => {
  cleanupIsolatedDir();
});

process.once('exit', () => {
  cleanupIsolatedDir();
});
