import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, describe, expect, it } from 'vitest';
import { ExecutionHistoryStore } from '../server/executionHistory.ts';
import {
  MinatoNativeEngine,
  NATIVE_ENGINE_CONTRACT_VERSION,
  resolveAdaptiveMaxWorkers,
} from '../server/nativeEngine.ts';
import { createIntelligenceRouter } from '../server/routes/intelligence.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeMockWorkerScript(dir: string, mode: 'valid' | 'bad_contract' | 'hang' | 'fail'): string {
  const scriptPath = path.join(dir, `mock-native-${mode}.mjs`);
  const code = `
import readline from 'node:readline';
const mode = ${JSON.stringify(mode)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (mode === 'hang') return;
  if (mode === 'fail') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: false, contractVersion: '1.0.0', error: { code: 'ERR_BOOM', message: 'boom api_key=sk-proj-secret123456789012345' } }) + '\\n');
    return;
  }
  const cv = mode === 'bad_contract' ? '9.9.9' : '1.0.0';
  if (req.op === 'status') {
    process.stdout.write(JSON.stringify({
      id: req.id,
      ok: true,
      contractVersion: cv,
      result: {
        engine: 'mock-minato-native-engine',
        version: '4.8.0',
        contractVersion: cv,
        workers: 2,
        unsafeCode: false,
        externalCrates: 0,
        capabilities: ['batch_hash_and_inspect_files', 'json_structural_diff'],
      },
    }) + '\\n');
    return;
  }
  if (req.op === 'json_structural_diff') {
    process.stdout.write(JSON.stringify({
      id: req.id,
      ok: true,
      contractVersion: cv,
      result: { equal: false, changeCount: 1, changes: [{ path: 'version', kind: 'changed', before: '4.6.0', after: '4.8.0' }] },
    }) + '\\n');
    return;
  }
  if (req.op === 'batch_hash_and_inspect_files') {
    const files = (req.payload.paths || []).map((p) => ({
      path: p,
      exists: true,
      sizeBytes: 3,
      sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      modifiedMs: 1700000000000,
      error: null,
    }));
    process.stdout.write(JSON.stringify({
      id: req.id,
      ok: true,
      contractVersion: cv,
      result: { files, workersUsed: 2 },
    }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({ id: req.id, ok: false, contractVersion: cv, error: { code: 'ERR_UNKNOWN_OP', message: 'unknown' } }) + '\\n');
});
`;
  fs.writeFileSync(scriptPath, code, 'utf8');
  return scriptPath;
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('MINATO 4.8.0 — MinatoNativeEngine & Optimización de Historial', () => {
  it('reporta not_built honestamente cuando el binario Rust no está compilado', async () => {
    const engine = new MinatoNativeEngine({ binaryPath: '/nonexistent/minato-native-engine-xyz' });
    const status = await engine.probe();
    expect(status.state).toBe('not_built');
    expect(status.rustBinaryFound).toBe(false);
    expect(status.compatible).toBe(false);
    expect(status.contractVersion).toBe(NATIVE_ENGINE_CONTRACT_VERSION);
    expect(status.maxWorkers).toBeGreaterThanOrEqual(1);
    expect(status.maxWorkers).toBeLessThanOrEqual(2);
    expect(resolveAdaptiveMaxWorkers(1)).toBe(1);
    await engine.shutdown();
  });

  it('completa handshake IPC real stdio JSON-lines, respeta routing y enruta lotes al worker nativo', async () => {
    const dir = makeTempDir('minato-ipc-');
    const script = writeMockWorkerScript(dir, 'valid');
    const engine = new MinatoNativeEngine({
      binaryPath: process.execPath,
      binaryArgs: [script],
    });

    const probed = await engine.probe();
    expect(probed.state).toBe('ready');
    expect(probed.compatible).toBe(true);
    expect(probed.version).toBe('4.8.0');

    // Dynamic routing policy
    expect(engine.shouldUseNativeEngine('batch_hash_and_inspect_files', { itemCount: 2 })).toBe(false);
    expect(engine.shouldUseNativeEngine('batch_hash_and_inspect_files', { itemCount: 4 })).toBe(true);
    expect(engine.shouldUseNativeEngine('history_export_md', { itemCount: 50 })).toBe(false);
    expect(engine.shouldUseNativeEngine('history_export_md', { itemCount: 200 })).toBe(true);

    // Batch hash routes to native IPC for >= 4 files AND blocks path traversal before IPC
    const res = await engine.batchHashAndInspectFiles({
      root: dir,
      paths: ['a.txt', 'b.txt', 'c.txt', 'd.txt', '../../etc/passwd'],
    });
    expect(res.backend).toBe('rust_native');
    const traversal = res.files.find((f) => f.path === '../../etc/passwd');
    expect(traversal?.exists).toBe(false);
    expect(traversal?.error).toContain('Path traversal');

    // Large JSON diff routes to native IPC
    const big = 'x'.repeat(9000);
    const diffRes = await engine.jsonStructuralDiff({
      before: { version: '4.6.0', pad: big },
      after: { version: '4.8.0', pad: big },
    });
    expect(diffRes.backend).toBe('rust_native');
    expect(diffRes.equal).toBe(false);
    expect(diffRes.changeCount).toBe(1);

    await engine.shutdown();
  });

  it('detecta contrato incompatible, abre circuit breaker ante fallos y aplica fallback TS automático', async () => {
    const dir = makeTempDir('minato-cb-');
    const badContractScript = writeMockWorkerScript(dir, 'bad_contract');
    const badEngine = new MinatoNativeEngine({
      binaryPath: process.execPath,
      binaryArgs: [badContractScript],
    });
    const badStatus = await badEngine.probe();
    expect(badStatus.state).toBe('degraded');
    expect(badStatus.compatible).toBe(false);
    await badEngine.shutdown();

    const failScript = writeMockWorkerScript(dir, 'fail');
    const failEngine = new MinatoNativeEngine({
      binaryPath: process.execPath,
      binaryArgs: [failScript],
      circuitBreakerThreshold: 1,
      circuitBreakerCooldownMs: 10_000,
    });
    const failStatus = await failEngine.probe();
    expect(failStatus.state).toBe('degraded');
    expect(failStatus.circuitOpen).toBe(true);
    expect(failStatus.telemetry.lastError).not.toContain('secret123456789012345');

    // Automatic TS fallback produces real SHA-256 and JSON diff
    const sampleFile = path.join(dir, 'hello.txt');
    fs.writeFileSync(sampleFile, 'abc', 'utf8');
    const fallbackHash = await failEngine.batchHashAndInspectFiles({
      root: dir,
      paths: ['hello.txt', '../escape.txt'],
    });
    expect(fallbackHash.backend).toBe('typescript_fallback');
    expect(fallbackHash.files[0].sha256).toBe(
      crypto.createHash('sha256').update('abc').digest('hex')
    );
    expect(fallbackHash.files[1].error).toContain('Path traversal');

    const fallbackDiff = await failEngine.jsonStructuralDiff({
      before: { a: 1, removed: true },
      after: { a: 2, added: 'ok' },
    });
    expect(fallbackDiff.backend).toBe('typescript_fallback');
    expect(fallbackDiff.equal).toBe(false);
    expect(fallbackDiff.changeCount).toBe(3);

    await failEngine.shutdown();
  });

  it('mantiene caché WeakMap consistente en ExecutionHistoryStore y exporta sin pérdida ni truncamiento', () => {
    const dir = makeTempDir('minato-hist-opt-');
    const store = new ExecutionHistoryStore(dir);
    const engine = new MinatoNativeEngine({ binaryPath: '/nonexistent/bin' });
    store.setNativeEngine(engine);

    store.record({
      id: 'evt-1',
      ownerUid: 'u1',
      source: 'chat',
      agentName: 'MINATO ProviderRegistry',
      operation: 'credential_unseal',
      stage: 'unseal_sealedKey',
      providerName: 'Pollinations',
      modelId: 'community/sharktide/3D-agent',
      status: 'failed',
      originalError:
        'Bóveda Zero-Knowledge bloqueada (requiere zk4a10c2). Desbloquéala con tu passphrase o Recovery Code para recuperar esta credencial intacta. No reemplaces la API Key.',
      diagnosis: {
        errorCode: 'ERR_VAULT_LOCKED',
        errorCategory: 'unknown',
        rawOriginalError:
          'Bóveda Zero-Knowledge bloqueada (requiere zk4a10c2). api_key=sk-proj-NeverLeak9999999999999',
      },
    });

    expect(store.list({ ownerUid: 'u1', search: 'zk4a10c2' })).toHaveLength(1);
    expect(store.list({ ownerUid: 'u1', search: 'token-inexistente-xyz' })).toHaveLength(0);

    const mdFailed = store.exportMarkdown({ ownerUid: 'u1' });
    expect(mdFailed.content).toContain('ERR_VAULT_LOCKED');
    expect(mdFailed.content).toContain('zk4a10c2');
    expect(mdFailed.content).not.toContain('NeverLeak9999999999999');

    // Updating the same ID refreshes cached searchable text immediately
    store.record({
      id: 'evt-1',
      ownerUid: 'u1',
      source: 'chat',
      agentName: 'MINATO ProviderRegistry',
      operation: 'credential_unseal',
      stage: 'unseal_sealedKey',
      providerName: 'Pollinations',
      modelId: 'community/sharktide/3D-agent',
      status: 'recovered',
      recoverySummary: 'Desbloqueo completado marca-unica-480',
    });

    expect(store.list({ ownerUid: 'u1', search: 'marca-unica-480' })).toHaveLength(1);

    const md = store.exportMarkdown({ ownerUid: 'u1' });
    expect(md.content).toContain('zk4a10c2');
    expect(md.content).toContain('marca-unica-480');
    expect(md.content).not.toContain('NeverLeak9999999999999');

    const json = store.exportJson({ ownerUid: 'u1' });
    const parsed = JSON.parse(json.content);
    expect(parsed.metadata.truncated).toBe(false);
    expect(parsed.statistics.total).toBe(1);
    expect(engine.getStatus().telemetry.tsFallbackCalls).toBeGreaterThanOrEqual(4);
  });

  it('expone rutas HTTP /api/intelligence/native-engine con validación y confinamiento', async () => {
    const dir = makeTempDir('minato-http-native-');
    fs.writeFileSync(path.join(dir, 'ok.txt'), 'minato', 'utf8');

    const nativeEngine = new MinatoNativeEngine({ binaryPath: '/nonexistent/bin' });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { minatoSession: { uid: string } }).minatoSession = { uid: 'u1' };
      next();
    });

    const mockWorkspace = {
      authorizeProject: (p: string) => p,
      getActivePath: () => dir,
      safePath: (rel: string, root: string) => {
        const resolved = path.resolve(root, rel);
        if (resolved !== path.resolve(root) && !resolved.startsWith(path.resolve(root) + path.sep)) {
          throw new Error('Ruta fuera del proyecto.');
        }
        return resolved;
      },
    };

    app.use(
      '/api/intelligence',
      createIntelligenceRouter({
        supervisor: {} as never,
        repairEngine: {} as never,
        providers: {} as never,
        studioStore: {} as never,
        workspace: mockWorkspace as never,
        nativeEngine,
      })
    );

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}/api/intelligence`;

    try {
      const getRes = await fetch(`${base}/native-engine`);
      expect(getRes.status).toBe(200);
      const getJson = (await getRes.json()) as { nativeEngine: { state: string } };
      expect(getJson.nativeEngine.state).toBe('not_built');

      const probeRes = await fetch(`${base}/native-engine/probe`, { method: 'POST' });
      expect(probeRes.status).toBe(200);

      const goodHashRes = await fetch(`${base}/native-engine/batch-hash`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: ['ok.txt'] }),
      });
      expect(goodHashRes.status).toBe(200);
      const goodHashJson = (await goodHashRes.json()) as { files: Array<{ sha256: string }> };
      expect(goodHashJson.files[0].sha256).toBe(
        crypto.createHash('sha256').update('minato').digest('hex')
      );

      const badHashRes = await fetch(`${base}/native-engine/batch-hash`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: ['../../etc/passwd'] }),
      });
      expect(badHashRes.status).toBe(400);

      const diffRes = await fetch(`${base}/native-engine/json-diff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ before: { v: 1 }, after: { v: 2 } }),
      });
      expect(diffRes.status).toBe(200);
      const diffJson = (await diffRes.json()) as { changeCount: number };
      expect(diffJson.changeCount).toBe(1);
    } finally {
      server.close();
      await nativeEngine.shutdown();
    }
  });
});
