import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  collectAllPages,
  listUserProvidersDetailed,
  saveUserProvider,
  type FirestoreDocSnapshotLike,
  type FirestoreProviderOps,
} from '../src/services/firestoreStore.ts';
import { PersistenceSyncManager } from '../src/services/persistenceSyncManager.ts';
import { createZkVaultRouter } from '../server/routes/zkVault.ts';

function makeInMemoryProviderOps(
  seed: Array<{ id: string; data: Record<string, unknown> }>,
  options?: { failWriteWithPermissionDenied?: boolean }
): FirestoreProviderOps & { store: Map<string, Record<string, unknown>> } {
  const store = new Map<string, Record<string, unknown>>();
  for (const item of seed) {
    store.set(item.id, { ...item.data });
  }
  return {
    store,
    queryOwnerDocs: async (uid) => {
      const out: FirestoreDocSnapshotLike[] = [];
      for (const [id, data] of store.entries()) {
        if (data.ownerId === uid) {
          out.push({ id, exists: true, data: { ...data } });
        }
      }
      return out;
    },
    queryAllDocs: async () => {
      const out: FirestoreDocSnapshotLike[] = [];
      for (const [id, data] of store.entries()) {
        out.push({ id, exists: true, data: { ...data } });
      }
      return out;
    },
    getProviderDoc: async (_uid, docId) => {
      const found = store.get(docId);
      return {
        id: docId,
        exists: Boolean(found),
        data: found ? { ...found } : undefined,
      };
    },
    setProviderDoc: async (_uid, docId, data) => {
      if (options?.failWriteWithPermissionDenied) {
        throw new Error('FirebaseError: Missing or insufficient permissions (permission-denied).');
      }
      store.set(docId, { ...data });
    },
    updateProviderDoc: async (_uid, docId, data) => {
      if (options?.failWriteWithPermissionDenied) {
        throw new Error('FirebaseError: Missing or insufficient permissions (permission-denied).');
      }
      const prev = store.get(docId) || {};
      store.set(docId, { ...prev, ...data });
    },
    deleteProviderDoc: async (_uid, docId) => {
      store.delete(docId);
    },
    serverTimestampValue: () => 'SERVER_TS',
    sealSecrets: async (input) => ({
      format: 'enc_v3',
      keyId: 'zktest01',
      verified: true,
      ...(input.secret ? { sealed: `enc:v3:zktest01:fakeiv:faketag:${Buffer.from(input.secret).toString('base64')}` } : {}),
      ...(input.backupSecrets
        ? {
            sealedBackups: input.backupSecrets.map(
              (s) => `enc:v3:zktest01:fakeiv:faketag:${Buffer.from(s).toString('base64')}`
            ),
          }
        : {}),
    }),
  };
}

describe('MINATO 3.1.1 Integral Audit — Synthetic Unit Tests', () => {
  it('collectAllPages paginates cleanly beyond 50, 100, and 200 documents with deduplication', async () => {
    const allDocs = Array.from({ length: 265 }, (_, i) => ({
      id: `doc_${String(i).padStart(4, '0')}`,
      data: { idx: i },
    }));
    const calls: Array<{ cursor: string | null; pageSize: number }> = [];
    const results = await collectAllPages(
      {
        fetchPage: async (cursor, pageSize) => {
          calls.push({ cursor, pageSize });
          const startIdx = cursor ? allDocs.findIndex((d) => d.id === cursor) + 1 : 0;
          const slice = allDocs.slice(startIdx, startIdx + pageSize);
          // Inject duplicate from previous page boundary to test deduplication
          const withDup = startIdx > 0 ? [allDocs[startIdx - 1], ...slice] : slice;
          return {
            docs: withDup,
            nextCursor: slice.length === pageSize ? slice[slice.length - 1].id : null,
          };
        },
      },
      100
    );

    expect(calls.length).toBe(3);
    expect(results.length).toBe(265);
    expect(results[0].id).toBe('doc_0000');
    expect(results[264].id).toBe('doc_0264');
  });

  it('recovers legacy ownerId-less provider docs while rejecting foreign ownerId docs', async () => {
    const uid = 'uid_alice_001';
    const ops = makeInMemoryProviderOps([
      {
        id: 'groq',
        data: {
          name: 'Groq',
          type: 'openai',
          url: 'https://api.groq.com/openai/v1',
          model: 'llama-3.3-70b-versatile',
          key: '',
          backupKeys: [],
          enabled: true,
          priority: 1,
          // legacy: ownerId omitted
        },
      },
      {
        id: 'foreign',
        data: {
          ownerId: 'uid_mallory_999',
          name: 'ForeignProvider',
          type: 'openai',
          url: 'https://example.com/v1',
          model: 'm',
          key: '',
          backupKeys: [],
          enabled: true,
          priority: 2,
        },
      },
    ]);

    const { providers } = await listUserProvidersDetailed(uid, ops);
    expect(providers.map((p) => p.name)).toContain('Groq');
    expect(providers.map((p) => p.name)).not.toContain('ForeignProvider');
  });

  it('reports encrypted_server_vault (not decrypted) when only backupKeys contain enc:v3 ciphertexts', async () => {
    const uid = 'uid_backup_only';
    const ops = makeInMemoryProviderOps([
      {
        id: 'gemini',
        data: {
          ownerId: uid,
          name: 'Gemini',
          type: 'gemini',
          url: 'https://generativelanguage.googleapis.com',
          model: 'gemini-2.5-flash',
          key: '',
          backupKeys: [
            {
              id: 'bk1',
              label: 'Backup 1',
              key: 'enc:v3:zk123456:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBB:CCCC',
              exhausted: false,
            },
          ],
          enabled: true,
          priority: 1,
        },
      },
    ]);

    const { providers } = await listUserProvidersDetailed(uid, ops);
    const gemini = providers.find((p) => p.name === 'Gemini');
    expect(gemini).toBeDefined();
    expect(gemini?.recoveryStatus).toBe('encrypted_server_vault');
  });

  it('preserves >10 backup keys with metadata and never silently truncates on permission-denied', async () => {
    const uid = 'uid_backups_test';
    const backups = Array.from({ length: 14 }, (_, i) => ({
      id: `bk_${i + 1}`,
      label: `Cuenta ${i + 1}`,
      key: `synthetic_fake_test_token_${i + 1}`,
      exhausted: false,
      enabled: i % 2 === 0,
      priority: i + 1,
      weight: 100,
    }));

    const okOps = makeInMemoryProviderOps([]);
    const saved = await saveUserProvider(
      uid,
      {
        name: 'OpenRouter',
        type: 'openai',
        url: 'https://openrouter.ai/api/v1',
        model: 'openai/gpt-4o-mini',
        key: 'synthetic_primary_token_000',
        backupKeys: backups,
        enabled: true,
        priority: 1,
      },
      okOps
    );
    expect(saved.backupKeys.length).toBe(14);
    expect(okOps.store.get('openrouter')).toBeDefined();
    const storedBackups = (okOps.store.get('openrouter')?.backupKeys || []) as Array<Record<string, unknown>>;
    expect(storedBackups.length).toBe(14);
    expect(storedBackups[13].label).toBe('Cuenta 14');

    const failOps = makeInMemoryProviderOps([], { failWriteWithPermissionDenied: true });
    await expect(
      saveUserProvider(
        uid,
        {
          name: 'OpenRouter',
          type: 'openai',
          url: 'https://openrouter.ai/api/v1',
          model: 'openai/gpt-4o-mini',
          key: 'synthetic_primary_token_000',
          backupKeys: backups,
          enabled: true,
          priority: 1,
        },
        failOps
      )
    ).rejects.toThrow(/No se truncaron ni eliminaron claves de respaldo/);
    expect(failOps.store.size).toBe(0);
  });

  it('PersistenceSyncManager tracks retryCount, detects conflicts, and flushes offline queue on reconnect', async () => {
    const mgr = new PersistenceSyncManager();
    mgr.setOwnerUid('uid_sync_test');
    let attempts = 0;

    mgr.enqueueOfflineOperation({
      key: 'proj_upsert_p1',
      label: 'Sincronizar proyecto Test',
      payload: { kind: 'project_upsert', projectId: 'p1', apiKey: 'should_not_leak' },
    });
    expect(mgr.getQueuedOperations().length).toBe(1);

    // First flush fails with CONFLICT -> stays in queue with retryCount=1 and conflictDetected=true
    mgr.setQueueExecutor(async () => {
      attempts += 1;
      throw new Error('CONFLICT: El proyecto fue actualizado más recientemente en otro dispositivo.');
    });
    await mgr.flushOfflineQueue();
    expect(attempts).toBe(1);
    const snapErr = mgr.getSnapshot();
    expect(snapErr.status).toBe('error');
    expect(snapErr.conflictDetected).toBe(true);
    expect(mgr.getQueuedOperations()[0].retryCount).toBe(1);

    // Second flush succeeds -> clears queue and conflict flag
    mgr.setQueueExecutor(async () => {
      attempts += 1;
    });
    await mgr.flushOfflineQueue();
    expect(attempts).toBe(2);
    expect(mgr.getQueuedOperations().length).toBe(0);
    expect(mgr.getSnapshot().status).toBe('saved');
    expect(mgr.getSnapshot().conflictDetected).toBe(false);
  });

  it('firestore.rules allows legacy ownerId-less list strictly within isOwner(userId) while keeping vault list/delete blocked', () => {
    const rules = fs.readFileSync(path.resolve('firestore.rules'), 'utf-8');
    const legacyListClause =
      "allow list: if isValidId(userId) && isOwner(userId) && (!('ownerId' in resource.data) || resource.data.ownerId == request.auth.uid);";
    expect(rules.split(legacyListClause).length - 1).toBeGreaterThanOrEqual(4);
    expect(rules).toContain('match /vault/{vaultId}');
    expect(rules).toContain('allow list: if false;');
    expect(rules).toContain('allow delete: if false;');
  });

  describe('WorkspaceManager persistence: demo dismissal & >60 projects', () => {
    let tmpDir = '';

    beforeAll(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-integral-ws-'));
    });

    afterAll(() => {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    });

    it('does not re-seed minato-demo-api after permanent deletion and keeps >60 projects', async () => {
      const prevDataDir = process.env.MINATO_DATA_DIR;
      const prevNodeEnv = process.env.NODE_ENV;
      process.env.MINATO_DATA_DIR = tmpDir;
      process.env.NODE_ENV = 'production';
      vi.resetModules();

      try {
        const { WorkspaceManager } = await import('../server/workspace.ts');
        const ws1 = new WorkspaceManager();
        const owner = 'uid_ws_test';

        // Initially fresh owner gets demo project
        const initial = ws1.listProjectRecords(owner, { includeArchived: true, includeTrashed: true });
        expect(initial.some((p) => p.name === 'minato-demo-api')).toBe(true);

        // Permanently delete minato-demo-api
        const demo = initial.find((p) => p.name === 'minato-demo-api')!;
        ws1.permanentlyDeleteProject(demo.projectId, owner);

        // Create 68 real projects (> 60 old cap)
        for (let i = 1; i <= 68; i += 1) {
          ws1.createStructuredProject(
            {
              name: `Proyecto Real ${i}`,
              projectType: 'web',
              techStack: ['TypeScript'],
            },
            owner
          );
        }

        // Simulate full server restart by instantiating a brand-new WorkspaceManager
        const ws2 = new WorkspaceManager();
        const afterRestart = ws2.listProjectRecords(owner, {
          includeArchived: true,
          includeTrashed: true,
        });
        expect(afterRestart.some((p) => p.name === 'minato-demo-api')).toBe(false);
        expect(afterRestart.length).toBe(68);
      } finally {
        process.env.MINATO_DATA_DIR = prevDataDir;
        process.env.NODE_ENV = prevNodeEnv;
        vi.resetModules();
      }
    });
  });

  it('ZK Vault router rejects overlapping concurrent mutations for the same UID with HTTP 409', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as express.Request & { minatoSession?: { uid: string } }).minatoSession = {
        uid: 'uid_concurrency_test',
      };
      next();
    });
    app.use('/api/vault/zk', createZkVaultRouter());

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}/api/vault/zk`;

    try {
      const payload = JSON.stringify({ passphrase: 'Strong#Passphrase!2026' });
      const [r1, r2] = await Promise.all([
        fetch(`${base}/create`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: payload,
        }),
        fetch(`${base}/create`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: payload,
        }),
      ]);
      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 409]);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });
});
