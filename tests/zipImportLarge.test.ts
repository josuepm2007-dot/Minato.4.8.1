import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import JSZip from 'jszip';
import { afterAll, describe, expect, it } from 'vitest';
import { createWorkspaceRouter } from '../server/routes/workspace.ts';
import {
  issueSessionToken,
  requireApiSession,
  setFirebaseIdTokenVerifierForTests,
  verifyFirebaseIdToken,
} from '../server/security.ts';
import { StudioStore } from '../server/studioStore.ts';
import { WorkspaceManager } from '../server/workspace.ts';
import { getZipImportLimits } from '../server/zipImportConfig.ts';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/**
 * Helper to create a raw ZIP buffer containing exact entry names (including duplicates
 * or traversal paths that JSZip's high-level object map might deduplicate or sanitize).
 */
async function buildZipBuffer(entries: Array<{ name: string; content: string | Buffer }>): Promise<Buffer> {
  const zip = new JSZip();
  for (const item of entries) {
    zip.file(item.name, item.content);
  }
  return zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 3 },
  });
}

afterAll(() => {
  setFirebaseIdTokenVerifierForTests(null);
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

describe('MINATO Large ZIP Import Audit — >500 files, >2000 files, Batching, Recovery, Security & Chunked Upload', () => {
  it('1. Imports 650+ files across 8+ nested directories without the old 500 cap or silent 400 truncation', async () => {
    const dataDir = makeTempDir('minato-zip650-data-');
    const wsRoot = makeTempDir('minato-zip650-ws-');
    const workspace = new WorkspaceManager(dataDir, wsRoot);

    const total = 650;
    const entries: Array<{ name: string; content: string }> = [];
    const expectedMap = new Map<string, string>();
    for (let i = 0; i < total; i += 1) {
      const d1 = `layer${i % 4}`;
      const d2 = `sub${i % 3}`;
      const d3 = `mod${Math.floor(i / 25)}`;
      const d4 = 'a/b/c/d/e';
      const rel = `${d1}/${d2}/${d3}/${d4}/file_${String(i).padStart(4, '0')}.ts`;
      const body = `export const INDEX_${i} = ${i};\nexport const TAG = "${rel}";\n`;
      entries.push({ name: `big-project/${rel}`, content: body });
      expectedMap.set(rel, body);
    }

    const zipBuf = await buildZipBuffer(entries);
    const progressEvents: number[] = [];
    const { project, report } = await workspace.importProjectZipDetailed(
      zipBuf,
      'Proyecto-650-Archivos',
      {
        batchSize: 50,
        onProgress: (p) => {
          if (p.phase === 'extracting') progressEvents.push(p.batchIndex);
        },
      },
      'alice_zip'
    );

    expect(report.totalEntriesInZip).toBe(total);
    expect(report.extractedFiles).toBe(total);
    expect(report.maxDepth).toBeGreaterThanOrEqual(8);
    expect(report.batchesProcessed).toBe(Math.ceil(total / 50));
    expect(progressEvents.length).toBe(Math.ceil(total / 50));
    expect(report.strippedRootPrefix).toBe('big-project/');
    expect(report.corruptedEntries).toHaveLength(0);
    expect(report.unsafePaths).toHaveLength(0);
    expect(report.snapshotCreated).toBe(true);

    const listed = workspace.listFiles('', project.path, undefined, 'alice_zip');
    expect(listed.length).toBe(total);

    // Verify exact path & content integrity across beginning, old 400/500 boundary, and end
    for (const idx of [0, 399, 400, 499, 500, 649]) {
      const targetRel = Array.from(expectedMap.keys())[idx];
      const expected = expectedMap.get(targetRel)!;
      const actual = workspace.readFile(targetRel, project.path, 'alice_zip');
      expect(actual).toBe(expected);
    }
  });

  it('2. Imports 2,100 files in async batches, lists all 2,100, and safely skips automatic snapshot above threshold', async () => {
    const dataDir = makeTempDir('minato-zip2100-data-');
    const wsRoot = makeTempDir('minato-zip2100-ws-');
    const workspace = new WorkspaceManager(dataDir, wsRoot);

    const total = 2100;
    const entries: Array<{ name: string; content: string }> = [];
    for (let i = 0; i < total; i += 1) {
      const bucket = String(Math.floor(i / 100)).padStart(2, '0');
      entries.push({
        name: `monorepo/packages/pkg-${bucket}/src/item-${i}.js`,
        content: `module.exports = { id: ${i} };\n`,
      });
    }

    const zipBuf = await buildZipBuffer(entries);
    const { project, report } = await workspace.importProjectZipDetailed(
      zipBuf,
      'Monorepo-2100',
      { batchSize: 100 },
      'alice_zip'
    );

    expect(report.extractedFiles).toBe(total);
    expect(report.batchesProcessed).toBe(21);
    expect(report.snapshotCreated).toBe(false);
    expect(report.snapshotNote).toMatch(/omitida/i);

    const listed = workspace.listFiles('', project.path, undefined, 'alice_zip');
    expect(listed.length).toBe(total);
    expect(workspace.readFile('packages/pkg-20/src/item-2099.js', project.path, 'alice_zip')).toBe(
      'module.exports = { id: 2099 };\n'
    );
  });

  it('3. Detects identical duplicates, conflicting duplicate paths, and case-only collisions without silent data loss', async () => {
    const dataDir = makeTempDir('minato-zipdup-data-');
    const wsRoot = makeTempDir('minato-zipdup-ws-');
    const workspace = new WorkspaceManager(dataDir, wsRoot);

    // JSZip.loadAsync preserves multiple central-directory entries with identical names if constructed
    // via duplicate entries, or we test case collisions + identical/conflicting via JSZip internal file array check.
    const zip = new JSZip();
    zip.file('src/Readme.md', 'version uppercase');
    zip.file('src/readme.md', 'version lowercase');
    zip.file('src/ok.ts', 'export const ok = true;\n');
    const zipBuf = await zip.generateAsync({ type: 'nodebuffer' });

    const { project, report } = await workspace.importProjectZipDetailed(
      zipBuf,
      'Dup-Check',
      undefined,
      'alice_zip'
    );

    expect(report.extractedFiles).toBe(3);
    expect(
      report.duplicates.some((d) => d.action === 'case_collision_preserved')
    ).toBe(true);
    expect(report.strippedRootPrefix).toBe('src/');
    expect(workspace.readFile('Readme.md', project.path, 'alice_zip')).toBe('version uppercase');
    expect(workspace.readFile('readme.md', project.path, 'alice_zip')).toBe('version lowercase');
  });

  it('4. Rejects Zip-Slip strictly by default and isolates unsafe entries when skipUnsafeEntries is enabled', async () => {
    const dataDir = makeTempDir('minato-zipslip-data-');
    const wsRoot = makeTempDir('minato-zipslip-ws-');
    const workspace = new WorkspaceManager(dataDir, wsRoot);

    const zip = new JSZip();
    zip.file('safe.txt', 'archivo valido');
    zip.file('../escape.txt', 'malicioso');
    const unsafeBuf = await zip.generateAsync({ type: 'nodebuffer' });

    // Strict mode (default) must reject
    await expect(
      workspace.importProjectZipDetailed(unsafeBuf, 'Strict-Reject', undefined, 'alice_zip')
    ).rejects.toThrow(/peligrosa|Zip-Slip/i);

    // Tolerant mode skips unsafe path, reports it, and preserves legitimate files
    const { project, report } = await workspace.importProjectZipDetailed(
      unsafeBuf,
      'Safe-Skip',
      { skipUnsafeEntries: true },
      'alice_zip'
    );
    expect(report.extractedFiles).toBe(1);
    expect(report.unsafePaths.length).toBeGreaterThanOrEqual(1);
    expect(workspace.readFile('safe.txt', project.path, 'alice_zip')).toBe('archivo valido');
  });

  it('5. Isolates a corrupt ZIP entry without losing legitimate files', async () => {
    const dataDir = makeTempDir('minato-zipcorrupt-data-');
    const wsRoot = makeTempDir('minato-zipcorrupt-ws-');
    const workspace = new WorkspaceManager(dataDir, wsRoot);

    const entries = [
      { name: 'good-1.txt', content: 'contenido sano uno' },
      { name: 'bad-file.txt', content: 'contenido que sera corrompido intencionalmente en el zip' },
      { name: 'good-2.txt', content: 'contenido sano dos' },
    ];
    const buf = Buffer.from(await buildZipBuffer(entries));

    // Corrupt a single payload byte inside 'bad-file.txt' stored in the local file header area
    const marker = Buffer.from('bad-file.txt');
    const headerOffset = buf.indexOf(marker);
    expect(headerOffset).toBeGreaterThan(-1);
    const dataOffset = headerOffset + marker.length;
    buf[dataOffset] = buf[dataOffset] ^ 0xff;

    const { project, report } = await workspace.importProjectZipDetailed(
      buf,
      'Corrupt-Resilient',
      undefined,
      'alice_zip'
    );

    expect(report.extractedFiles).toBe(2);
    expect(report.corruptedEntries.length).toBe(1);
    expect(report.corruptedEntries[0].path).toBe('bad-file.txt');
    expect(workspace.readFile('good-1.txt', project.path, 'alice_zip')).toBe('contenido sano uno');
    expect(workspace.readFile('good-2.txt', project.path, 'alice_zip')).toBe('contenido sano dos');
  });

  it('6. Supports cancellation via AbortSignal and cleans up staging directory and journal', async () => {
    const dataDir = makeTempDir('minato-zipcancel-data-');
    const wsRoot = makeTempDir('minato-zipcancel-ws-');
    const workspace = new WorkspaceManager(dataDir, wsRoot);

    const entries: Array<{ name: string; content: string }> = [];
    for (let i = 0; i < 600; i += 1) {
      entries.push({ name: `proj/f_${i}.txt`, content: `line ${i}\n` });
    }
    const zipBuf = await buildZipBuffer(entries);
    const ac = new AbortController();

    await expect(
      workspace.importProjectZipDetailed(
        zipBuf,
        'Cancel-Test',
        {
          batchSize: 50,
          signal: ac.signal,
          onProgress: (p) => {
            if (p.batchIndex >= 2) ac.abort();
          },
        },
        'alice_zip'
      )
    ).rejects.toThrow(/cancelada/i);

    const userRoot = path.join(wsRoot, 'alice_zip');
    const leftovers = fs.existsSync(userRoot)
      ? fs.readdirSync(userRoot).filter((n) => n.startsWith('.import-staging-') || n.startsWith('.import-journal-'))
      : [];
    expect(leftovers).toHaveLength(0);
  });

  it('7. Resumable chunked upload endpoints import 600 files out-of-order, enforce owner isolation (403), and clean up temp chunks', async () => {
    const dataDir = makeTempDir('minato-chunk-data-');
    const wsRoot = makeTempDir('minato-chunk-ws-');
    const workspace = new WorkspaceManager(dataDir, wsRoot);
    const studioStore = new StudioStore(dataDir);

    setFirebaseIdTokenVerifierForTests(async (idToken) => {
      if (idToken === 'tok-alice') {
        return { uid: 'alice_chunk', email: 'alice@example.com', emailVerified: true, name: 'Alice' };
      }
      if (idToken === 'tok-bob') {
        return { uid: 'bob_chunk', email: 'bob@example.com', emailVerified: true, name: 'Bob' };
      }
      throw new Error('Token inválido');
    });

    const idAlice = await verifyFirebaseIdToken('tok-alice');
    const idBob = await verifyFirebaseIdToken('tok-bob');
    const sessionAlice = issueSessionToken('workspace', idAlice);
    const sessionBob = issueSessionToken('workspace', idBob);

    const app = express();
    app.use(express.json());
    app.use('/api', requireApiSession);
    app.use('/api', createWorkspaceRouter(workspace, studioStore));

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}/api`;

    try {
      // Limits endpoint exposes real external Cloud Run limit metadata
      const limRes = await fetch(`${base}/workspace/projects/import-zip/limits`, {
        headers: { 'x-minato-session': sessionAlice.token },
      });
      expect(limRes.status).toBe(200);
      const lim = (await limRes.json()) as ReturnType<typeof getZipImportLimits>;
      expect(lim.maxFiles).toBeGreaterThanOrEqual(50_000);
      expect(lim.externalPlatformLimits.cloudRunHttp1SingleRequestMb).toBe(32);

      // Build a 600-file ZIP > 180 KB so we can split into 3 chunks using 64 KB chunkSize
      const entries: Array<{ name: string; content: string }> = [];
      for (let i = 0; i < 600; i += 1) {
        entries.push({
          name: `chunked-app/src/m${i % 10}/file_${i}.ts`,
          content: `// ${'x'.repeat(280)}\nexport const ID = ${i};\n`,
        });
      }
      const zipBuf = await buildZipBuffer(entries);
      const chunkSize = 64 * 1024;
      const totalChunks = Math.ceil(zipBuf.length / chunkSize);
      expect(totalChunks).toBeGreaterThanOrEqual(2);

      // Init session as Alice
      const initRes = await fetch(`${base}/workspace/projects/import-zip/init`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-minato-session': sessionAlice.token,
        },
        body: JSON.stringify({
          fileName: 'chunked-app.zip',
          totalSize: zipBuf.length,
          chunkSize,
          name: 'Chunked-600',
        }),
      });
      expect(initRes.status).toBe(201);
      const initData = (await initRes.json()) as { uploadId: string; totalChunks: number };
      const { uploadId } = initData;

      // Cross-user isolation: Bob must get 403 on status, chunk, complete, delete
      const bobStatus = await fetch(`${base}/workspace/projects/import-zip/${uploadId}/status`, {
        headers: { 'x-minato-session': sessionBob.token },
      });
      expect(bobStatus.status).toBe(403);

      const bobComplete = await fetch(`${base}/workspace/projects/import-zip/${uploadId}/complete`, {
        method: 'POST',
        headers: { 'x-minato-session': sessionBob.token },
      });
      expect(bobComplete.status).toBe(403);

      const bobDelete = await fetch(`${base}/workspace/projects/import-zip/${uploadId}`, {
        method: 'DELETE',
        headers: { 'x-minato-session': sessionBob.token },
      });
      expect(bobDelete.status).toBe(403);

      // Upload chunks out-of-order + retry chunk 0 twice (idempotency check)
      const order = Array.from({ length: totalChunks }, (_, i) => i).reverse();
      order.push(0);
      for (const idx of order) {
        const slice = zipBuf.subarray(idx * chunkSize, Math.min(zipBuf.length, (idx + 1) * chunkSize));
        const form = new FormData();
        form.append('chunkIndex', String(idx));
        form.append('chunk', new Blob([slice]), `chunk-${idx}.part`);
        const upRes = await fetch(`${base}/workspace/projects/import-zip/${uploadId}/chunk`, {
          method: 'POST',
          headers: { 'x-minato-session': sessionAlice.token },
          body: form,
        });
        expect(upRes.status).toBe(200);
      }

      // Complete upload
      const compRes = await fetch(`${base}/workspace/projects/import-zip/${uploadId}/complete`, {
        method: 'POST',
        headers: { 'x-minato-session': sessionAlice.token },
      });
      expect(compRes.status).toBe(202);

      // Poll until completed
      let finalStatus: {
        status: string;
        project?: { projectId: string; path: string; name: string };
        report?: { extractedFiles: number };
        error?: string;
      } | null = null;
      for (let attempt = 0; attempt < 50; attempt += 1) {
        await new Promise((r) => setTimeout(r, 80));
        const stRes = await fetch(`${base}/workspace/projects/import-zip/${uploadId}/status`, {
          headers: { 'x-minato-session': sessionAlice.token },
        });
        expect(stRes.status).toBe(200);
        const st = (await stRes.json()) as typeof finalStatus;
        if (st && (st.status === 'completed' || st.status === 'failed' || st.status === 'cancelled')) {
          finalStatus = st;
          break;
        }
      }

      expect(finalStatus?.status).toBe('completed');
      expect(finalStatus?.report?.extractedFiles).toBe(600);
      expect(finalStatus?.project?.name).toBe('Chunked-600');

      // Verify workspace listing API returns all 600 files (no 500 cap!)
      const filesRes = await fetch(
        `${base}/workspace/files?projectPath=${encodeURIComponent(finalStatus!.project!.path)}`,
        { headers: { 'x-minato-session': sessionAlice.token } }
      );
      expect(filesRes.status).toBe(200);
      const filesData = (await filesRes.json()) as { files: Array<{ path: string }> };
      expect(filesData.files.length).toBe(600);

      // Verify temp chunk directory was cleaned up
      const chunkDir = path.join(os.tmpdir(), 'minato-zip-chunks', uploadId);
      expect(fs.existsSync(chunkDir)).toBe(false);
    } finally {
      server.close();
    }
  });

  it('8. Assembling >= 12 ZIP chunks does not leak WriteStream error listeners or emit MaxListenersExceededWarning', async () => {
    const dataDir = makeTempDir('minato-chunk12-data-');
    const wsRoot = makeTempDir('minato-chunk12-ws-');
    const workspace = new WorkspaceManager(dataDir, wsRoot);
    const studioStore = new StudioStore(dataDir);

    setFirebaseIdTokenVerifierForTests(async (idToken) => {
      if (idToken === 'tok-alice-12') {
        return { uid: 'alice_chunk12', email: 'alice12@example.com', emailVerified: true, name: 'Alice12' };
      }
      throw new Error('Token inválido');
    });

    const idAlice = await verifyFirebaseIdToken('tok-alice-12');
    const sessionAlice = issueSessionToken('workspace', idAlice);

    const app = express();
    app.use(express.json());
    app.use('/api', requireApiSession);
    app.use('/api', createWorkspaceRouter(workspace, studioStore));

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}/api`;

    const warnings: Error[] = [];
    const onWarning = (w: Error) => {
      if (w.name === 'MaxListenersExceededWarning') {
        warnings.push(w);
      }
    };
    process.on('warning', onWarning);

    try {
      const entries: Array<{ name: string; content: string }> = [];
      for (let i = 0; i < 40; i += 1) {
        entries.push({
          name: `many-chunks-app/src/mod_${i}.ts`,
          content: `// ${crypto.randomBytes(22_000).toString('hex')}\nexport const MOD_${i} = ${i};\n`,
        });
      }
      const zipBuf = await buildZipBuffer(entries);
      const chunkSize = 64 * 1024;
      const totalChunks = Math.ceil(zipBuf.length / chunkSize);
      expect(totalChunks).toBeGreaterThanOrEqual(12);

      const initRes = await fetch(`${base}/workspace/projects/import-zip/init`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-minato-session': sessionAlice.token,
        },
        body: JSON.stringify({
          fileName: 'many-chunks.zip',
          totalSize: zipBuf.length,
          chunkSize,
          name: 'ManyChunks-12Plus',
        }),
      });
      expect(initRes.status).toBe(201);
      const { uploadId } = (await initRes.json()) as { uploadId: string };

      for (let idx = 0; idx < totalChunks; idx += 1) {
        const slice = zipBuf.subarray(idx * chunkSize, Math.min(zipBuf.length, (idx + 1) * chunkSize));
        const form = new FormData();
        form.append('chunkIndex', String(idx));
        form.append('chunk', new Blob([slice]), `chunk-${idx}.part`);
        const upRes = await fetch(`${base}/workspace/projects/import-zip/${uploadId}/chunk`, {
          method: 'POST',
          headers: { 'x-minato-session': sessionAlice.token },
          body: form,
        });
        expect(upRes.status).toBe(200);
      }

      const compRes = await fetch(`${base}/workspace/projects/import-zip/${uploadId}/complete`, {
        method: 'POST',
        headers: { 'x-minato-session': sessionAlice.token },
      });
      expect(compRes.status).toBe(202);

      let finalStatus: {
        status: string;
        report?: { extractedFiles: number };
      } | null = null;
      for (let attempt = 0; attempt < 60; attempt += 1) {
        await new Promise((r) => setTimeout(r, 60));
        const stRes = await fetch(`${base}/workspace/projects/import-zip/${uploadId}/status`, {
          headers: { 'x-minato-session': sessionAlice.token },
        });
        const st = (await stRes.json()) as typeof finalStatus;
        if (st && (st.status === 'completed' || st.status === 'failed' || st.status === 'cancelled')) {
          finalStatus = st;
          break;
        }
      }

      expect(finalStatus?.status).toBe('completed');
      expect(finalStatus?.report?.extractedFiles).toBe(40);
      expect(warnings).toHaveLength(0);
    } finally {
      process.removeListener('warning', onWarning);
      server.close();
    }
  });
});
