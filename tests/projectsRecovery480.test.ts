import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectRecord } from '../src/types.ts';
import { extractPendingProjectOps, mergeProjectRecords } from '../src/utils/projectSync.ts';
import { StudioStore } from '../server/studioStore.ts';
import { createWorkspaceRouter } from '../server/routes/workspace.ts';
import { createLiveStudioRouter } from '../server/routes/liveStudio.ts';
import { hashPayload, issueApprovalToken } from '../server/security.ts';
import { WorkspaceManager, WorkspaceProjectError } from '../server/workspace.ts';

function makeProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  const now = '2026-12-10T10:00:00.000Z';
  return {
    projectId: 'proj-rec-1',
    ownerUid: 'uid-a',
    name: 'Proyecto Recuperable',
    path: '/sandbox/proj-rec-1',
    description: 'Desc',
    goal: 'Goal',
    projectType: 'web',
    techStack: ['TypeScript', 'React'],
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

describe('Firestore Legacy + Owned Pagination Merge (MOCKED)', () => {
  it('recovers ALL 17 projects (5 with ownerId + 12 legacy without ownerId) while rejecting foreign ownerId', async () => {
    vi.resetModules();

    const mockDocs = new Map<string, Record<string, unknown>>();
    for (let i = 1; i <= 5; i += 1) {
      mockDocs.set(`users/uid-a/projects/owned-${i}`, {
        ownerId: 'uid-a',
        projectId: `owned-${i}`,
        name: `Owned ${i}`,
        projectType: 'web',
        status: 'En desarrollo',
      });
    }
    for (let i = 1; i <= 12; i += 1) {
      mockDocs.set(`users/uid-a/projects/legacy-${i}`, {
        // Legacy document omits ownerId inside users/uid-a/projects
        projectId: `legacy-${i}`,
        name: `Legacy ${i}`,
        projectType: 'web',
        status: 'En desarrollo',
      });
    }
    // Foreign document must NEVER be included
    mockDocs.set('users/uid-a/projects/foreign-x', {
      ownerId: 'uid-other',
      projectId: 'foreign-x',
      name: 'Foreign',
    });

    vi.doMock('../src/firebase.ts', () => ({
      db: {},
      auth: { currentUser: { uid: 'uid-a' } },
    }));

    vi.doMock('firebase/firestore', () => ({
      Timestamp: class MockTimestamp {
        toDate() {
          return new Date('2026-12-10T10:00:00.000Z');
        }
      },
      doc: (_db: unknown, ...segments: string[]) => ({
        path: segments.join('/'),
        id: segments[segments.length - 1],
      }),
      collection: (_db: unknown, ...segments: string[]) => ({
        path: segments.join('/'),
      }),
      where: (field: string, op: string, value: unknown) => ({ field, op, value }),
      orderBy: (field: string) => ({ field }),
      documentId: () => '__name__',
      limit: (n: number) => ({ n }),
      startAfter: (v: unknown) => ({ after: v }),
      query: (col: { path: string }, ...constraints: Array<{ field?: string; op?: string; value?: unknown }>) => ({
        path: col.path,
        constraints,
      }),
      serverTimestamp: () => 'SERVER_TS',
      getDoc: async (ref: { path: string }) => {
        const d = mockDocs.get(ref.path);
        return {
          exists: () => Boolean(d),
          id: ref.path.split('/').pop(),
          data: () => d,
        };
      },
      getDocs: async (q: { path: string; constraints?: Array<{ field?: string; op?: string; value?: unknown }> }) => {
        const prefix = `${q.path}/`;
        const ownerConstraint = (q.constraints || []).find((c) => c.field === 'ownerId' && c.op === '==');
        const docs = Array.from(mockDocs.entries())
          .filter(([k]) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'))
          .filter(([, v]) => (ownerConstraint ? v.ownerId === ownerConstraint.value : true))
          .map(([k, v]) => ({
            id: k.slice(prefix.length),
            ref: { path: k },
            data: () => v,
          }));
        return { docs, size: docs.length, empty: docs.length === 0 };
      },
      setDoc: async () => {},
      updateDoc: async () => {},
      deleteDoc: async () => {},
      writeBatch: () => ({ delete: () => {}, commit: async () => {} }),
    }));

    const store = await import('../src/services/firestoreStore.ts');
    const projects = await store.listUserProjects('uid-a');
    expect(projects).toHaveLength(17);
    const ids = new Set(projects.map((p) => p.projectId));
    expect(ids.has('owned-1')).toBe(true);
    expect(ids.has('owned-5')).toBe(true);
    expect(ids.has('legacy-1')).toBe(true);
    expect(ids.has('legacy-12')).toBe(true);
    expect(ids.has('foreign-x')).toBe(false);

    vi.doUnmock('firebase/firestore');
    vi.doUnmock('../src/firebase.ts');
  });

  it('rejects stale updates when expectedUpdatedAt is older than remote updatedAt', async () => {
    vi.resetModules();

    const remoteDoc = {
      ownerId: 'uid-a',
      projectId: 'proj-conflict',
      name: 'Remoto Más Nuevo',
      updatedAt: { toDate: () => new Date('2026-12-12T12:00:00.000Z') },
    };

    vi.doMock('../src/firebase.ts', () => ({
      db: {},
      auth: { currentUser: { uid: 'uid-a' } },
      OperationType: {
        CREATE: 'create',
        UPDATE: 'update',
        DELETE: 'delete',
        LIST: 'list',
        GET: 'get',
        WRITE: 'write',
      },
      handleFirestoreError: (err: unknown) => {
        throw err;
      },
    }));

    vi.doMock('firebase/firestore', () => ({
      Timestamp: class MockTimestamp {
        toDate() {
          return new Date('2026-12-12T12:00:00.000Z');
        }
      },
      doc: (_db: unknown, ...segments: string[]) => ({ path: segments.join('/') }),
      collection: (_db: unknown, ...segments: string[]) => ({ path: segments.join('/') }),
      serverTimestamp: () => 'SERVER_TS',
      getDoc: async () => ({
        exists: () => true,
        id: 'proj-conflict',
        data: () => remoteDoc,
      }),
      updateDoc: async () => {
        throw new Error('should not overwrite newer remote');
      },
    }));

    const store = await import('../src/services/firestoreStore.ts');
    await expect(
      store.upsertUserProject(
        'uid-a',
        makeProject({ projectId: 'proj-conflict', ownerUid: 'uid-a' }),
        { expectedUpdatedAt: '2026-12-10T10:00:00.000Z' }
      )
    ).rejects.toThrow(/CONFLICT:/i);

    vi.doUnmock('firebase/firestore');
    vi.doUnmock('../src/firebase.ts');
  });
});

describe('Project Recovery Metadata & Conflict Classification', () => {
  it('assigns storageLocation, recoveryState, remoteUpdatedAt, and preserves fileCount', () => {
    const local = makeProject({
      projectId: 'p-both',
      localExists: true,
      fileCount: 42,
      folderCount: 7,
      deletedBackupCount: 3,
      updatedAt: '2026-12-10T10:00:00.000Z',
    });
    const remote = makeProject({
      projectId: 'p-both',
      path: '',
      updatedAt: '2026-12-11T10:00:00.000Z',
    });
    const remoteOnly = makeProject({
      projectId: 'p-cloud',
      path: '',
      updatedAt: '2026-12-11T12:00:00.000Z',
    });

    const merged = mergeProjectRecords({
      localRecords: [local],
      remoteRecords: [remote, remoteOnly],
      remoteAvailable: true,
      ownerUid: 'uid-a',
    });

    const byId = new Map(merged.map((p) => [p.projectId, p]));
    expect(byId.get('p-both')?.storageLocation).toBe('local_and_firebase');
    expect(byId.get('p-both')?.recoveryState).toBe('healthy');
    expect(byId.get('p-both')?.fileCount).toBe(42);
    expect(byId.get('p-both')?.deletedBackupCount).toBe(3);
    expect(byId.get('p-both')?.remoteUpdatedAt).toBe('2026-12-11T10:00:00.000Z');

    expect(byId.get('p-cloud')?.storageLocation).toBe('firebase');
    expect(byId.get('p-cloud')?.recoveryState).toBe('needs_local_recovery');
    expect(byId.get('p-cloud')?.localExists).toBe(false);

    const conflictOps = extractPendingProjectOps([
      {
        key: 'proj_upsert_p-both',
        lastAttemptError: 'CONFLICT: remoto más reciente',
        payload: { kind: 'project_upsert', project: local },
      },
    ]);
    const mergedConflict = mergeProjectRecords({
      localRecords: [local],
      remoteRecords: [remote],
      remoteAvailable: true,
      pendingOps: conflictOps,
      ownerUid: 'uid-a',
    });
    expect(mergedConflict[0].recoveryState).toBe('conflict');
    expect(mergedConflict[0].syncStatus).toBe('conflict');
  });
});

describe('Workspace Recovery, >500 Files, Deleted-File Trash & Bulk Restore (integration)', () => {
  const createdDirs: string[] = [];
  let workspace: WorkspaceManager;
  let studioStore: StudioStore;
  let storeDir: string;
  let app: express.Express;
  let baseUid = '';
  let currentUid = '';

  beforeEach(() => {
    storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-rec480-store-'));
    createdDirs.push(storeDir);
    workspace = new WorkspaceManager();
    studioStore = new StudioStore(storeDir);
    baseUid = `uid-rec480-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    currentUid = baseUid;

    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { minatoSession?: { uid: string; role: string } }).minatoSession = {
        uid: currentUid,
        role: 'workspace',
      };
      next();
    });
    app.use('/api', createWorkspaceRouter(workspace, studioStore));
    app.use('/api/live-studio', createLiveStudioRouter(workspace, studioStore));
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

  it('recovers a remote-only project preserving exact projectId, flags recoveryNeeded in Live Studio before recovery, and opens cleanly after', async () => {
    const remoteId = `proj-fb-exact-${Date.now()}`;
    try {
      // Before recovery, Live Studio explicitly signals recoveryNeeded
      const beforeStudio = await reqJson('GET', `/api/live-studio/state?projectId=${remoteId}`);
      expect(beforeStudio.status).toBe(200);
      expect(beforeStudio.data.recoveryNeeded).toBe(true);
      expect(beforeStudio.data.requestedProjectId).toBe(remoteId);

      // Recover preserving exact projectId
      const recRes = await reqJson('POST', '/api/workspace/projects/recover', {
        projectId: remoteId,
        name: 'App Desde Firebase',
        description: 'Recuperada sin duplicados',
        goal: 'Editar en Live Studio',
        projectType: 'web',
        techStack: ['React', 'TypeScript'],
      });
      expect(recRes.status).toBe(200);
      const recProject = recRes.data.project as ProjectRecord;
      createdDirs.push(recProject.path);
      expect(recProject.projectId).toBe(remoteId);
      expect(recProject.localExists).toBe(true);
      expect((recProject.fileCount || 0)).toBeGreaterThanOrEqual(2);

      // Write custom file and re-run recover: must NEVER overwrite existing files or duplicate project
      workspace.createFile('src/custom.ts', 'export const intact = true;\n', true, recProject.path, undefined, baseUid);
      const recAgain = await reqJson('POST', '/api/workspace/projects/recover', {
        projectId: remoteId,
        name: 'App Desde Firebase',
        projectType: 'web',
        techStack: ['React'],
      });
      expect(recAgain.status).toBe(200);
      expect(recAgain.data.existedLocally).toBe(true);
      expect(workspace.readFile('src/custom.ts', recProject.path, baseUid)).toBe(
        'export const intact = true;\n'
      );

      const allProjects = workspace.listProjectRecords(baseUid, { includeArchived: true, includeTrashed: true });
      expect(allProjects.filter((p) => p.projectId === remoteId)).toHaveLength(1);

      // Live Studio now opens the EXACT same workspace cleanly with recoveryNeeded=false
      const afterStudio = await reqJson('GET', `/api/live-studio/state?projectId=${remoteId}`);
      expect(afterStudio.status).toBe(200);
      expect(afterStudio.data.recoveryNeeded).toBe(false);
      expect(afterStudio.data.activeProjectId).toBe(remoteId);
      expect(afterStudio.data.activePath).toBe(recProject.path);

      // Cross-UID isolation
      currentUid = `${baseUid}-attacker`;
      const hijack = await reqJson('POST', '/api/workspace/projects/recover', {
        projectId: remoteId,
        name: 'Hijack',
        projectType: 'web',
      });
      expect(hijack.status).toBe(403);
      expect(hijack.data.code).toBe('PROJECT_OWNER_MISMATCH');
    } finally {
      currentUid = baseUid;
      try {
        workspace.permanentlyDeleteProject(remoteId, baseUid);
      } catch {
        // ignore if already absent
      }
    }
  });

  it('lists >500 files without truncation and restores 17 deleted files individually and in bulk preserving backups', async () => {
    const p = workspace.createStructuredProject(
      {
        name: `Big Recovery ${Date.now()}`,
        projectType: 'web',
        initialFiles: [{ path: 'README.md', content: '# Big' }],
      },
      baseUid
    );
    createdDirs.push(p.path);
    try {
      // Create 520 nested files to verify the 500-file cap is gone
      for (let i = 1; i <= 520; i += 1) {
        const subDir = path.join(p.path, 'src', `group-${Math.floor(i / 50)}`);
        fs.mkdirSync(subDir, { recursive: true });
        fs.writeFileSync(path.join(subDir, `file-${i}.ts`), `export const n = ${i};\n`, 'utf-8');
      }

      const studioState = await reqJson('GET', `/api/live-studio/state?projectId=${p.projectId}`);
      expect(studioState.status).toBe(200);
      const listedFiles = (studioState.data.files as Array<{ path: string }>) || [];
      expect(listedFiles.length).toBeGreaterThan(500);

      // Delete 17 nested files (creating 17 before-delete-* backups)
      for (let i = 1; i <= 17; i += 1) {
        const rel = `src/group-${Math.floor(i / 50)}/file-${i}.ts`;
        workspace.deleteEntry(rel, true, p.path, undefined, baseUid);
        expect(fs.existsSync(path.join(p.path, rel))).toBe(false);
      }

      // List ALL 17 deleted backups via HTTP endpoint (no cap of 5!)
      const trashRes = await reqJson('GET', `/api/workspace/projects/${p.projectId}/trash-files`);
      expect(trashRes.status).toBe(200);
      expect(trashRes.data.totalCount).toBe(17);
      const deletedEntries = trashRes.data.deletedFiles as Array<{ id: string; relative_path: string }>;
      expect(deletedEntries).toHaveLength(17);

      // Individual restore of the 1st deleted file
      const first = deletedEntries[0];
      const singleTok = issueApprovalToken('backup_restore', hashPayload({ backupId: first.id }));
      const singleRes = await reqJson('POST', '/api/backups/restore', {
        backupId: first.id,
        projectId: p.projectId,
        approvalToken: singleTok,
      });
      expect(singleRes.status).toBe(200);
      expect(fs.existsSync(path.join(p.path, first.relative_path))).toBe(true);

      // Bulk restore of the remaining 16 deleted files
      const remainingIds = deletedEntries.slice(1).map((e) => e.id);
      const bulkTok = issueApprovalToken(
        'backup_restore',
        hashPayload({ backupIds: remainingIds, projectId: p.projectId })
      );
      const bulkRes = await reqJson('POST', `/api/workspace/projects/${p.projectId}/trash-files/restore`, {
        backupIds: remainingIds,
        approvalToken: bulkTok,
      });
      expect(bulkRes.status).toBe(200);
      expect((bulkRes.data.restored as unknown[]).length).toBe(16);
      expect((bulkRes.data.failed as unknown[]).length).toBe(0);

      // Verify ALL 17 files exist again with exact original contents
      for (let i = 1; i <= 17; i += 1) {
        const rel = `src/group-${Math.floor(i / 50)}/file-${i}.ts`;
        expect(workspace.readFile(rel, p.path, baseUid)).toBe(`export const n = ${i};\n`);
      }

      // Backups themselves are NEVER deleted after restore
      const afterTrashRes = await reqJson('GET', `/api/workspace/projects/${p.projectId}/trash-files`);
      expect(afterTrashRes.data.totalCount).toBe(17);

      // Edit & verify persistence across fresh WorkspaceManager reload
      workspace.saveFile('README.md', '# Big Updated', true, p.path, undefined, baseUid);
      const reloaded = new WorkspaceManager();
      expect(reloaded.readFile('README.md', p.path, baseUid)).toBe('# Big Updated');

      // Cross-UID cannot list or restore deleted files
      currentUid = `${baseUid}-attacker`;
      const foreignList = await reqJson('GET', `/api/workspace/projects/${p.projectId}/trash-files`);
      expect(foreignList.status).toBe(403);
      expect(foreignList.data.code).toBe('PROJECT_OWNER_MISMATCH');

      currentUid = baseUid;
      expect(() => workspace.restoreBackup(first.id, true, p.path, `${baseUid}-attacker`)).toThrow(Error);
    } finally {
      currentUid = baseUid;
      try {
        workspace.permanentlyDeleteProject(p.projectId, baseUid);
      } catch {
        // ignore if already absent
      }
    }
  });

  it('supports bulk restore of multiple trashed projects without data loss', async () => {
    const p1 = workspace.createStructuredProject({ name: 'Trash One', projectType: 'web' }, baseUid);
    const p2 = workspace.createStructuredProject({ name: 'Trash Two', projectType: 'api' }, baseUid);
    createdDirs.push(p1.path, p2.path);
    try {
      workspace.trashProject(p1.projectId, baseUid);
      workspace.trashProject(p2.projectId, baseUid);

      const res = await reqJson('POST', '/api/workspace/projects/restore-bulk', {
        projectIds: [p1.projectId, p2.projectId],
      });
      expect(res.status).toBe(200);
      expect((res.data.restored as ProjectRecord[]).map((x) => x.projectId).sort()).toEqual(
        [p1.projectId, p2.projectId].sort()
      );
      expect((res.data.failed as unknown[]).length).toBe(0);
      expect(workspace.getProjectRecord(p1.projectId, baseUid)?.deletedAt).toBeNull();
      expect(workspace.getProjectRecord(p2.projectId, baseUid)?.deletedAt).toBeNull();

      // Verify WorkspaceProjectError export works cleanly
      expect(() => workspace.permanentlyDeleteProject('non-existent', baseUid)).toThrow(
        WorkspaceProjectError
      );
    } finally {
      try {
        workspace.permanentlyDeleteProject(p1.projectId, baseUid);
      } catch {
        // ignore
      }
      try {
        workspace.permanentlyDeleteProject(p2.projectId, baseUid);
      } catch {
        // ignore
      }
    }
  });
});
