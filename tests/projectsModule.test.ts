import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectRecord } from '../src/types.ts';
import { extractPendingProjectOps, mergeProjectRecords } from '../src/utils/projectSync.ts';
import { StudioStore } from '../server/studioStore.ts';
import { createWorkspaceRouter } from '../server/routes/workspace.ts';
import { createResearchRouter } from '../server/routes/research.ts';
import {
  BACKUPS_ROOT,
  VERSIONS_ROOT,
  WorkspaceManager,
  WorkspaceProjectError,
} from '../server/workspace.ts';

function makeProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  const now = '2026-12-01T10:00:00.000Z';
  return {
    projectId: 'proj-abc123',
    ownerUid: 'uid-a',
    name: 'Proyecto Test',
    path: '/sandbox/proj-abc123',
    description: 'Desc',
    goal: 'Goal',
    projectType: 'web',
    techStack: ['TypeScript'],
    customInstructions: '',
    status: 'En desarrollo',
    archived: false,
    deletedAt: null,
    createdAt: now,
    updatedAt: now,
    lastActivityAt: now,
    lastSavedAt: now,
    versionCount: 1,
    errorCount: 0,
    ...overrides,
  };
}

describe('Project Sync & Merge Engine (unit)', () => {
  it('merges local-only, remote-only, and synced records using projectId (never name)', () => {
    const localOnly = makeProject({
      projectId: 'proj-local-1',
      name: 'Mismo Nombre',
      path: '/sandbox/local-1',
      updatedAt: '2026-12-01T10:00:00.000Z',
    });
    const remoteOnly = makeProject({
      projectId: 'proj-remote-1',
      name: 'Mismo Nombre',
      path: '',
      updatedAt: '2026-12-01T11:00:00.000Z',
    });
    const syncedLocal = makeProject({
      projectId: 'proj-both',
      name: 'Nombre Viejo',
      path: '/sandbox/both',
      updatedAt: '2026-12-01T10:00:00.000Z',
    });
    const syncedRemote = makeProject({
      projectId: 'proj-both',
      name: 'Nombre Nuevo',
      path: '',
      updatedAt: '2026-12-01T12:00:00.000Z',
    });

    const merged = mergeProjectRecords({
      localRecords: [localOnly, syncedLocal],
      remoteRecords: [remoteOnly, syncedRemote],
      remoteAvailable: true,
      ownerUid: 'uid-a',
    });

    expect(merged).toHaveLength(3);
    const byId = new Map(merged.map((p) => [p.projectId, p]));

    expect(byId.get('proj-local-1')?.syncSource).toBe('local');
    expect(byId.get('proj-local-1')?.syncStatus).toBe('local_only');
    expect(byId.get('proj-local-1')?.localExists).toBe(true);
    expect(byId.get('proj-local-1')?.remoteExists).toBe(false);

    expect(byId.get('proj-remote-1')?.syncSource).toBe('firestore');
    expect(byId.get('proj-remote-1')?.syncStatus).toBe('remote_only');
    expect(byId.get('proj-remote-1')?.localExists).toBe(false);
    expect(byId.get('proj-remote-1')?.remoteExists).toBe(true);

    const both = byId.get('proj-both');
    expect(both?.syncSource).toBe('synced');
    expect(both?.syncStatus).toBe('synced');
    expect(both?.name).toBe('Nombre Nuevo');
    expect(both?.path).toBe('/sandbox/both');
  });

  it('prevents stale remote data from overwriting newer local or pending upsert', () => {
    const localNewer = makeProject({
      projectId: 'proj-sync',
      name: 'Edicion Local Reciente',
      updatedAt: '2026-12-02T10:00:00.000Z',
    });
    const remoteOlder = makeProject({
      projectId: 'proj-sync',
      name: 'Edicion Remota Antigua',
      updatedAt: '2026-12-01T10:00:00.000Z',
    });

    const merged = mergeProjectRecords({
      localRecords: [localNewer],
      remoteRecords: [remoteOlder],
      remoteAvailable: true,
      ownerUid: 'uid-a',
    });
    expect(merged[0].name).toBe('Edicion Local Reciente');

    const pendingOps = extractPendingProjectOps([
      {
        key: 'proj_upsert_proj-sync',
        retryCount: 1,
        lastAttemptError: 'CONFLICT: versión más reciente en remoto',
        enqueuedAt: '2026-12-02T10:05:00.000Z',
        payload: { kind: 'project_upsert', project: localNewer },
      },
    ]);
    const mergedPending = mergeProjectRecords({
      localRecords: [localNewer],
      remoteRecords: [
        makeProject({
          projectId: 'proj-sync',
          name: 'Remoto Mas Nuevo',
          updatedAt: '2026-12-03T10:00:00.000Z',
        }),
      ],
      remoteAvailable: true,
      pendingOps,
      ownerUid: 'uid-a',
    });
    expect(mergedPending[0].name).toBe('Edicion Local Reciente');
    expect(mergedPending[0].syncStatus).toBe('conflict');
  });

  it('hides projects with a pending delete tombstone so they do not reappear on sync', () => {
    const remote = makeProject({ projectId: 'proj-del-me' });
    const pendingOps = extractPendingProjectOps([
      {
        key: 'proj_del_proj-del-me',
        enqueuedAt: '2026-12-02T10:05:00.000Z',
        payload: { kind: 'project_delete', projectId: 'proj-del-me' },
      },
    ]);
    const merged = mergeProjectRecords({
      localRecords: [],
      remoteRecords: [remote],
      remoteAvailable: true,
      pendingOps,
      ownerUid: 'uid-a',
    });
    expect(merged).toHaveLength(0);
  });

  it('strictly filters out records belonging to another UID', () => {
    const mine = makeProject({ projectId: 'proj-mine', ownerUid: 'uid-a' });
    const foreignLocal = makeProject({ projectId: 'proj-foreign-l', ownerUid: 'uid-b' });
    const foreignRemote = makeProject({ projectId: 'proj-foreign-r', ownerUid: 'uid-b' });
    const merged = mergeProjectRecords({
      localRecords: [mine, foreignLocal],
      remoteRecords: [foreignRemote],
      remoteAvailable: true,
      ownerUid: 'uid-a',
    });
    expect(merged.map((p) => p.projectId)).toEqual(['proj-mine']);
  });
});

describe('Backend WorkspaceManager & HTTP Routes (integration)', () => {
  const createdDirs: string[] = [];
  let workspace: WorkspaceManager;
  let studioStore: StudioStore;
  let storeDir: string;
  let app: express.Express;
  let currentUid = 'uid-owner-a';

  function startApp(uid: string) {
    currentUid = uid;
  }

  beforeEach(() => {
    storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-proj-store-'));
    createdDirs.push(storeDir);
    workspace = new WorkspaceManager();
    studioStore = new StudioStore(storeDir);

    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { minatoSession?: { uid: string; role: string } }).minatoSession = {
        uid: currentUid === 'local' ? '' : currentUid,
        role: 'workspace',
      };
      next();
    });
    app.use('/api', createWorkspaceRouter(workspace, studioStore));
    app.use('/api/research', createResearchRouter({} as never, studioStore, workspace));
    startApp('uid-owner-a');
  });

  afterEach(() => {
    for (const dir of createdDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function reqJson(
    method: string,
    urlPath: string,
    body?: unknown
  ): Promise<{ status: number; data: Record<string, unknown> }> {
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = (await res.json()) as Record<string, unknown>;
      return { status: res.status, data };
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it('returns 404 LOCAL_NOT_FOUND (not 400) when deleting a missing/Firestore-only project', async () => {
    const res = await reqJson('DELETE', '/api/workspace/projects/proj-only-in-firestore');
    expect(res.status).toBe(404);
    expect(res.data.code).toBe('LOCAL_NOT_FOUND');
    expect(res.data.existedLocally).toBe(false);
    expect(res.data.deletedLocal).toBe(false);
  });

  it('runs full local lifecycle: create, edit, archive/unarchive, duplicate, version, trash, restore, delete with cleanup', async () => {
    // Create
    const p1 = workspace.createStructuredProject(
      {
        name: 'Alpha App',
        description: 'Primera versión',
        projectType: 'web',
        techStack: ['React'],
        initialFiles: [{ path: 'README.md', content: '# Alpha' }],
      },
      'uid-owner-a'
    );
    expect(fs.existsSync(p1.path)).toBe(true);
    createdDirs.push(p1.path);

    // Save research tied to project
    const research = studioStore.saveProjectResearch(
      {
        projectId: p1.projectId,
        query: 'mejores prácticas',
        plan: 'quick_web',
        enginesUsed: ['web'],
        findingsMarkdown: 'Hallazgos',
        citations: [],
        contradictions: [],
        staleWarnings: [],
        updatedAt: new Date().toISOString(),
      },
      'uid-owner-a'
    );
    expect(studioStore.listProjectResearch(p1.projectId, 'uid-owner-a')).toHaveLength(1);

    // Edit + archive + unarchive transitions status out of Archivado
    const archived = workspace.updateProjectMetadata(
      p1.projectId,
      { archived: true },
      'uid-owner-a'
    );
    expect(archived.status).toBe('Archivado');
    const unarchived = workspace.updateProjectMetadata(
      p1.projectId,
      { archived: false },
      'uid-owner-a'
    );
    expect(unarchived.status).toBe('Nuevo');

    // Snapshot & accurate versionCount
    workspace.createProjectVersionSnapshot(p1.projectId, { label: 'Snap 2' }, 'uid-owner-a');
    const vers = workspace.listProjectVersions(p1.projectId, 'uid-owner-a');
    const recAfterSnap = workspace.getProjectRecord(p1.projectId, 'uid-owner-a');
    expect(recAfterSnap?.versionCount).toBe(vers.length);

    // Duplicate
    const p2 = workspace.duplicateProject(p1.projectId, 'Alpha Copia', 'uid-owner-a');
    createdDirs.push(p2.path);
    expect(p2.projectId).not.toBe(p1.projectId);

    // Trash & restore preserves files
    const trashed = workspace.trashProject(p1.projectId, 'uid-owner-a');
    expect(trashed.deletedAt).toBeTruthy();
    expect(fs.existsSync(p1.path)).toBe(true);

    const restored = workspace.restoreProject(p1.projectId, 'uid-owner-a');
    expect(restored.deletedAt).toBeNull();

    // Permanent DELETE on untrashed project is blocked with 409
    const blockedDel = await reqJson('DELETE', `/api/workspace/projects/${p1.projectId}`);
    expect(blockedDel.status).toBe(409);

    // Move to trash first, then delete via HTTP cleans folder, versions, backups, and studioStore research
    workspace.trashProject(p1.projectId, 'uid-owner-a');
    const delRes = await reqJson('DELETE', `/api/workspace/projects/${p1.projectId}`);
    expect(delRes.status).toBe(200);
    expect(delRes.data.deleted).toBe(true);
    expect(delRes.data.deletedLocal).toBe(true);
    expect(delRes.data.cleanedResearch).toBe(1);
    expect(fs.existsSync(p1.path)).toBe(false);
    expect(studioStore.listProjectResearch(p1.projectId, 'uid-owner-a')).toHaveLength(0);
    expect(research.id).toBeTruthy();

    // Clean up p2
    workspace.permanentlyDeleteProject(p2.projectId, 'uid-owner-a', { requireTrash: false, confirmed: true });
    expect(fs.existsSync(VERSIONS_ROOT)).toBe(true);
    expect(fs.existsSync(BACKUPS_ROOT)).toBe(true);
  });

  it('enforces cross-UID isolation returning 403 PROJECT_OWNER_MISMATCH', async () => {
    const pA = workspace.createStructuredProject(
      { name: 'Privado A', projectType: 'api' },
      'uid-owner-a'
    );
    createdDirs.push(pA.path);

    // Switch request identity to another UID
    startApp('uid-owner-b');
    const delForeign = await reqJson('DELETE', `/api/workspace/projects/${pA.projectId}`);
    expect(delForeign.status).toBe(403);
    expect(delForeign.data.code).toBe('PROJECT_OWNER_MISMATCH');

    const patchForeign = await reqJson('PATCH', `/api/workspace/projects/${pA.projectId}`, {
      name: 'Hack',
    });
    expect(patchForeign.status).toBe(403);

    const activateForeign = await reqJson('POST', '/api/workspace/projects/active', {
      projectId: pA.projectId,
    });
    expect(activateForeign.status).toBe(403);

    expect(() => workspace.permanentlyDeleteProject(pA.projectId, 'uid-owner-b')).toThrow(
      WorkspaceProjectError
    );

    // Original owner must trash first, then can delete cleanly
    startApp('uid-owner-a');
    const blockedOwn = await reqJson('DELETE', `/api/workspace/projects/${pA.projectId}`);
    expect(blockedOwn.status).toBe(409);
    workspace.trashProject(pA.projectId, 'uid-owner-a');
    const delOwn = await reqJson('DELETE', `/api/workspace/projects/${pA.projectId}`);
    expect(delOwn.status).toBe(200);
  });

  it('does NOT delete external folders outside the owner sandbox root', () => {
    const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-external-keep-'));
    const markerFile = path.join(externalDir, 'keep.txt');
    fs.writeFileSync(markerFile, 'safe', 'utf-8');
    createdDirs.push(externalDir);

    const authorized = workspace.authorizeProject(externalDir, 'uid-owner-a');
    const rec = workspace.getProjectRecord(authorized, 'uid-owner-a');
    expect(rec).toBeTruthy();

    const result = workspace.permanentlyDeleteProject(rec!.projectId, 'uid-owner-a');
    expect(result.deletedLocal).toBe(false);
    expect(fs.existsSync(markerFile)).toBe(true);
  });

  it('allows saving research for an authenticated Firestore-only project while blocking cross-UID', async () => {
    startApp('uid-owner-a');
    const saveRes = await reqJson(
      'POST',
      '/api/research/projects/proj-cloud-only/research',
      {
        query: 'arquitectura cloud',
        plan: 'quick_web',
        findingsMarkdown: 'Resumen',
      }
    );
    expect(saveRes.status).toBe(200);
    expect(saveRes.data.ok).toBe(true);

    // Unauthenticated local user cannot save research to nonexistent project
    startApp('local');
    const localFail = await reqJson(
      'POST',
      '/api/research/projects/proj-cloud-only/research',
      {
        query: 'test',
        plan: 'quick_web',
        findingsMarkdown: 'test',
      }
    );
    expect(localFail.status).toBe(404);
  });
});

describe('Firestore Project Helpers (MOCKED firebase/firestore unit tests)', () => {
  it('deletes remote-only project with subcollections, detects owner mismatch and partial failure', async () => {
    vi.resetModules();

    const mockDocs = new Map<string, Record<string, unknown>>();
    mockDocs.set('users/uid-a/projects/proj-rem', {
      ownerId: 'uid-a',
      projectId: 'proj-rem',
      name: 'Remoto',
      versionCount: 1,
    });
    mockDocs.set('users/uid-a/projects/proj-rem/versions/v1', {
      ownerId: 'uid-a',
      projectId: 'proj-rem',
      versionId: 'v1',
    });
    mockDocs.set('users/uid-a/projects/proj-rem/research/r1', {
      ownerId: 'uid-a',
      projectId: 'proj-rem',
      query: 'q',
    });
    mockDocs.set('users/uid-a/projects/proj-foreign', {
      ownerId: 'uid-OTHER',
      projectId: 'proj-foreign',
      name: 'Ajeno',
    });

    let failResearchBatch = false;
    const writtenPayloads: Array<{ path: string; data: Record<string, unknown>; op: string }> = [];

    const makeRef = (...segments: string[]) => ({
      path: segments.join('/'),
      id: segments[segments.length - 1],
    });

    vi.doMock('../src/firebase.ts', () => ({
      db: {},
      auth: { currentUser: { uid: 'uid-a' } },
    }));

    vi.doMock('firebase/firestore', () => ({
      Timestamp: class MockTimestamp {
        toDate() {
          return new Date('2026-12-01T10:00:00.000Z');
        }
      },
      doc: (_db: unknown, ...segments: string[]) => makeRef(...segments),
      collection: (_db: unknown, ...segments: string[]) => ({
        path: segments.join('/'),
      }),
      where: (field: string, op: string, value: unknown) => ({ field, op, value }),
      orderBy: (field: string) => ({ field }),
      documentId: () => '__name__',
      limit: (n: number) => ({ n }),
      startAfter: (v: unknown) => ({ after: v }),
      query: (col: { path: string }) => col,
      serverTimestamp: () => 'SERVER_TS',
      getDoc: async (ref: { path: string }) => {
        const d = mockDocs.get(ref.path);
        return {
          exists: () => Boolean(d),
          id: ref.path.split('/').pop(),
          data: () => d,
        };
      },
      getDocs: async (col: { path: string }) => {
        if (failResearchBatch && col.path.endsWith('/research')) {
          throw new Error('permission-denied: blocked research list');
        }
        const prefix = `${col.path}/`;
        const docs = Array.from(mockDocs.entries())
          .filter(([k]) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'))
          .map(([k, v]) => ({
            id: k.slice(prefix.length),
            ref: { path: k },
            data: () => v,
          }));
        return { docs, size: docs.length, empty: docs.length === 0 };
      },
      setDoc: async (ref: { path: string }, data: Record<string, unknown>) => {
        writtenPayloads.push({ path: ref.path, data, op: 'set' });
        mockDocs.set(ref.path, data);
      },
      updateDoc: async (ref: { path: string }, data: Record<string, unknown>) => {
        writtenPayloads.push({ path: ref.path, data, op: 'update' });
        mockDocs.set(ref.path, { ...(mockDocs.get(ref.path) || {}), ...data });
      },
      deleteDoc: async (ref: { path: string }) => {
        mockDocs.delete(ref.path);
      },
      writeBatch: () => {
        const deletes: string[] = [];
        return {
          delete: (ref: { path: string }) => deletes.push(ref.path),
          commit: async () => {
            for (const p of deletes) mockDocs.delete(p);
          },
        };
      },
    }));

    const store = await import('../src/services/firestoreStore.ts');

    // 1. Update strips client-only sync metadata fields (firestore.rules compliance)
    await store.upsertUserProject('uid-a', makeProject({
      projectId: 'proj-rem',
      ownerUid: 'uid-a',
      name: 'Remoto Editado',
      syncSource: 'synced',
      syncStatus: 'synced',
      localExists: true,
      remoteExists: true,
      pendingSyncAction: null,
      lastSyncError: 'ignored',
    }));
    const lastUpdate = writtenPayloads[writtenPayloads.length - 1];
    expect(lastUpdate.op).toBe('update');
    expect(Object.keys(lastUpdate.data).sort()).toEqual([
      'archived',
      'customInstructions',
      'deletedAt',
      'description',
      'goal',
      'name',
      'projectType',
      'status',
      'techStack',
      'updatedAt',
    ]);

    // 2. Owner mismatch blocks delete
    const mismatch = await store.deleteUserProject('uid-a', 'proj-foreign');
    expect(mismatch.partialFailure).toBe(true);
    expect(mismatch.ownerMismatch).toBe(true);
    expect(mismatch.permissionDenied).toBe(true);
    expect(mockDocs.has('users/uid-a/projects/proj-foreign')).toBe(true);

    // 3. Partial failure keeps error info for safe retry
    failResearchBatch = true;
    const partial = await store.deleteUserProject('uid-a', 'proj-rem');
    expect(partial.partialFailure).toBe(true);
    expect(partial.errors.some((e) => e.startsWith('research:'))).toBe(true);
    expect(partial.permissionDenied).toBe(true);

    // 4. Retry succeeds cleanly for remote-only project & reports existedInFirestore
    failResearchBatch = false;
    mockDocs.set('users/uid-a/projects/proj-rem', {
      ownerId: 'uid-a',
      projectId: 'proj-rem',
      name: 'Remoto Editado',
    });
    const okDel = await store.deleteUserProject('uid-a', 'proj-rem');
    expect(okDel.existedInFirestore).toBe(true);
    expect(okDel.deletedProjectDoc).toBe(true);
    expect(okDel.deletedResearch).toBe(1);
    expect(okDel.partialFailure).toBe(false);
    expect(mockDocs.has('users/uid-a/projects/proj-rem')).toBe(false);
    expect(mockDocs.has('users/uid-a/projects/proj-rem/versions/v1')).toBe(false);
    expect(mockDocs.has('users/uid-a/projects/proj-rem/research/r1')).toBe(false);

    // 5. Truly nonexistent remote project reports existedInFirestore: false
    const missing = await store.deleteUserProject('uid-a', 'proj-does-not-exist');
    expect(missing.existedInFirestore).toBe(false);
    expect(missing.deletedProjectDoc).toBe(false);
    expect(missing.partialFailure).toBe(false);

    vi.doUnmock('firebase/firestore');
    vi.doUnmock('../src/firebase.ts');
  });
});
