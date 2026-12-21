import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { afterAll, describe, expect, it } from 'vitest';
import { StudioStore } from '../server/studioStore.ts';
import { createWorkspaceRouter } from '../server/routes/workspace.ts';
import { createLiveStudioRouter } from '../server/routes/liveStudio.ts';
import { hashPayload, issueApprovalToken } from '../server/security.ts';
import {
  BACKUPS_ROOT,
  EXPORTS_ROOT,
  SANDBOX_ROOT,
  VERSIONS_ROOT,
  WorkspaceManager,
  WorkspaceProjectError,
} from '../server/workspace.ts';
import { mergeProjectRecords } from '../src/utils/projectSync.ts';
import type { ProjectRecord } from '../src/types.ts';

function safeOwnerSlugLocal(ownerUid: string): string {
  if (ownerUid === 'local') return 'local';
  const digest = crypto.createHash('sha256').update(ownerUid).digest('hex').slice(0, 12);
  const prefix = ownerUid.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 18) || 'user';
  return `u-${prefix}-${digest}`;
}

function backupBucketLocal(ownerUid: string, rootPath: string): string {
  return crypto
    .createHash('sha1')
    .update(`${ownerUid}::${rootPath}`)
    .digest('hex')
    .slice(0, 12);
}

function rmSafe(target: string) {
  try {
    if (fs.existsSync(target)) {
      fs.rmSync(target, { recursive: true, force: true });
    }
  } catch {
    // ignore cleanup errors
  }
}

describe('MINATO 4.8.0 — Proteccion, Persistencia, Papelera y Archivado (Tests A-J)', () => {
  const runTag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ownerA = `prot-a-${runTag}`;
  const ownerB = `prot-b-${runTag}`;
  const extraCleanupDirs: string[] = [];
  let server: ReturnType<express.Express['listen']> | null = null;

  const trackProjectBackup = (owner: string, projectPath: string) => {
    extraCleanupDirs.push(path.join(BACKUPS_ROOT, backupBucketLocal(owner, projectPath)));
  };

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    for (const uid of [ownerA, ownerB]) {
      const slug = safeOwnerSlugLocal(uid);
      rmSafe(path.join(SANDBOX_ROOT, slug));
      rmSafe(path.join(VERSIONS_ROOT, slug));
      rmSafe(path.join(EXPORTS_ROOT, slug));
    }
    for (const d of extraCleanupDirs) rmSafe(d);
  });

  it('A & B: Persiste archivos, carpetas y contenido tras reinicio de WorkspaceManager y recarga de sesion UID', () => {
    const wm1 = new WorkspaceManager();
    const proj = wm1.createStructuredProject(
      { name: 'Persistencia Real', projectType: 'web' },
      ownerA
    );
    wm1.updateProjectMetadata(proj.projectId, { status: 'Producción' }, ownerA);
    trackProjectBackup(ownerA, proj.path);

    wm1.createFolder('src/components/ui', true, proj.path, undefined, ownerA);
    wm1.createFile(
      'src/components/ui/Button.tsx',
      'export const Button = () => "<button>OK</button>";',
      true,
      proj.path,
      undefined,
      ownerA
    );
    wm1.createFile(
      'config/settings.json',
      '{"theme":"dark-neon-glass"}',
      true,
      proj.path,
      undefined,
      ownerA
    );

    const activeMeta = wm1.listProjectRecords(ownerA).find((p) => p.projectId === proj.projectId);
    expect(activeMeta?.status).toBe('Producción');
    expect(activeMeta?.integrityStatus).toBe('verified');
    expect(activeMeta?.folderCount).toBeGreaterThanOrEqual(3);
    expect(activeMeta?.fileCount).toBeGreaterThanOrEqual(2);

    // Simulate backend restart / logout + login reload with fresh WorkspaceManager instance
    // (In NODE_ENV=test SHOULD_PERSIST_WORKSPACE_STATE is false, so reload discovers files directly from disk)
    const wm2 = new WorkspaceManager();
    const reloadedByPath = wm2.getProjectRecord(proj.path, ownerA);
    expect(reloadedByPath).toBeTruthy();

    const files = wm2.listFiles('', proj.path, 500, ownerA).map((f) => f.path);
    expect(files).toContain('src/components/ui/Button.tsx');
    expect(files).toContain('config/settings.json');
    expect(wm2.readFile('src/components/ui/Button.tsx', proj.path, ownerA)).toContain('<button>OK</button>');
  });

  it('C: Archivado conserva archivos, bloquea escrituras y restaura estado original al desarchivar', () => {
    const wm = new WorkspaceManager();
    const proj = wm.createStructuredProject(
      { name: 'Proyecto Archivable', projectType: 'api' },
      ownerA
    );
    wm.updateProjectMetadata(proj.projectId, { status: 'En pruebas' }, ownerA);
    trackProjectBackup(ownerA, proj.path);

    wm.createFile('src/index.ts', 'export const alive = true;', true, proj.path, undefined, ownerA);
    wm.createProjectVersionSnapshot(proj.projectId, { label: 'Snap previo' }, ownerA);

    const archived = wm.archiveProject(proj.projectId, ownerA);
    expect(archived.archived).toBe(true);
    expect(archived.status).toBe('Archivado');
    expect(archived.previousStatusBeforeArchive).toBe('En pruebas');
    expect(archived.archivedAt).toBeTruthy();
    expect(fs.existsSync(path.join(proj.path, 'src/index.ts'))).toBe(true);

    // Write protection when archived
    expect(() =>
      wm.createFile('src/blocked.ts', 'nope', true, proj.path, undefined, ownerA)
    ).toThrow(WorkspaceProjectError);
    expect(() =>
      wm.saveFile('src/index.ts', 'overwrite', true, proj.path, undefined, ownerA)
    ).toThrow(WorkspaceProjectError);
    expect(() =>
      wm.deleteEntry('src/index.ts', true, proj.path, undefined, ownerA)
    ).toThrow(WorkspaceProjectError);

    // Verify files remain untouched on disk even via fresh WorkspaceManager instance
    const wmRestart = new WorkspaceManager();
    expect(wmRestart.readFile('src/index.ts', proj.path, ownerA)).toBe('export const alive = true;');

    // Unarchive restores previousStatusBeforeArchive and unlocks writes
    const unarchived = wm.unarchiveProject(proj.projectId, ownerA);
    expect(unarchived.archived).toBe(false);
    expect(unarchived.status).toBe('En pruebas');
    expect(unarchived.archivedAt).toBeFalsy();
    wm.saveFile('src/index.ts', 'export const alive = "yes";', true, proj.path, undefined, ownerA);
    expect(wm.readFile('src/index.ts', proj.path, ownerA)).toBe('export const alive = "yes";');
  });

  it('D: Papelera conserva archivos, bloquea escrituras, exige papelera+confirmacion para borrar y permite restaurar', () => {
    const wm = new WorkspaceManager();
    const proj = wm.createStructuredProject(
      { name: 'Proyecto Papelera', projectType: 'web', status: 'En desarrollo' },
      ownerA
    );
    trackProjectBackup(ownerA, proj.path);
    wm.createFile('src/main.ts', 'console.log("safe");', true, proj.path, undefined, ownerA);

    // Active project cannot be permanently deleted
    expect(() =>
      wm.permanentlyDeleteProject(proj.projectId, ownerA, { requireTrash: true, confirmed: true })
    ).toThrow(WorkspaceProjectError);

    // Trash preserves files & sets deletedBy
    const trashed = wm.trashProject(proj.projectId, ownerA);
    expect(trashed.deletedAt).toBeTruthy();
    expect(trashed.deletedBy).toBe(ownerA);
    expect(fs.existsSync(path.join(proj.path, 'src/main.ts'))).toBe(true);

    // Write protection in Papelera
    expect(() =>
      wm.saveFile('src/main.ts', 'bad', true, proj.path, undefined, ownerA)
    ).toThrow(WorkspaceProjectError);
    expect(() =>
      wm.createFile('src/new.ts', 'bad', true, proj.path, undefined, ownerA)
    ).toThrow(WorkspaceProjectError);

    // Permanent delete without confirmation is blocked
    expect(() =>
      wm.permanentlyDeleteProject(proj.projectId, ownerA, { requireTrash: true, confirmed: false })
    ).toThrow(WorkspaceProjectError);

    // Restore brings everything back intact
    const restored = wm.restoreProject(proj.projectId, ownerA);
    expect(restored.deletedAt).toBeNull();
    expect(restored.deletedBy).toBeFalsy();
    expect(wm.readFile('src/main.ts', proj.path, ownerA)).toBe('console.log("safe");');
  });

  it('E & F: Eliminacion selectiva, restauracion masiva y eliminacion masiva permanente en Papelera', () => {
    const wm = new WorkspaceManager();
    const p1 = wm.createStructuredProject({ name: 'Trash 1', projectType: 'web' }, ownerA);
    const p2 = wm.createStructuredProject({ name: 'Trash 2', projectType: 'web' }, ownerA);
    const p3 = wm.createStructuredProject({ name: 'Trash 3', projectType: 'web' }, ownerA);
    const pActive = wm.createStructuredProject({ name: 'Activo Intacto', projectType: 'web' }, ownerA);
    [p1, p2, p3, pActive].forEach((p) => trackProjectBackup(ownerA, p.path));

    wm.createFile('keep.txt', 'data-1', true, p1.path, undefined, ownerA);
    wm.createFile('keep.txt', 'data-2', true, p2.path, undefined, ownerA);
    wm.createFile('keep.txt', 'data-3', true, p3.path, undefined, ownerA);

    wm.trashProject(p1.projectId, ownerA);
    wm.trashProject(p2.projectId, ownerA);
    wm.trashProject(p3.projectId, ownerA);

    // E: Delete only 1 of 3; verify the other 2 remain untouched on disk
    wm.permanentlyDeleteProject(p1.projectId, ownerA, { requireTrash: true, confirmed: true });
    expect(fs.existsSync(p1.path)).toBe(false);
    expect(fs.readFileSync(path.join(p2.path, 'keep.txt'), 'utf-8')).toBe('data-2');
    expect(fs.readFileSync(path.join(p3.path, 'keep.txt'), 'utf-8')).toBe('data-3');

    // Bulk restore remaining 2
    const bulkRestored = wm.restoreProjectsBulk([p2.projectId, p3.projectId], ownerA);
    expect(bulkRestored.restored.map((r) => r.projectId).sort()).toEqual(
      [p2.projectId, p3.projectId].sort()
    );
    expect(bulkRestored.failed).toHaveLength(0);

    // Trash p2 & p3 again, then test bulk permanent delete rejecting confirmed: false and protecting active project
    wm.trashProject(p2.projectId, ownerA);
    wm.trashProject(p3.projectId, ownerA);
    expect(() =>
      wm.permanentlyDeleteProjectsBulk([p2.projectId, p3.projectId], ownerA, {
        requireTrash: true,
        confirmed: false,
      })
    ).toThrow(WorkspaceProjectError);

    const bulkDel = wm.permanentlyDeleteProjectsBulk(
      [p2.projectId, p3.projectId, pActive.projectId],
      ownerA,
      { requireTrash: true, confirmed: true }
    );
    expect(bulkDel.deleted.map((d) => d.projectId).sort()).toEqual(
      [p2.projectId, p3.projectId].sort()
    );
    expect(bulkDel.failed).toHaveLength(1);
    expect(bulkDel.failed[0].projectId).toBe(pActive.projectId);
    expect(fs.existsSync(pActive.path)).toBe(true);
  });

  it('G: Metadatos incompletos de Firebase nunca sobrescriben codigo local ni inflan proyectos solo-remotos', () => {
    const localRec: ProjectRecord = {
      projectId: 'proj-shared-1',
      name: 'Local Rico',
      description: 'Local desc',
      goal: '',
      projectType: 'web',
      techStack: ['React'],
      customInstructions: '',
      status: 'En desarrollo',
      archived: false,
      path: '/root/.minato/minato-workspaces/u-test/local-rico',
      ownerUid: ownerA,
      storageLocation: 'local_and_cloud',
      syncStatus: 'synced',
      recoveryOutcome: 'full',
      fileCount: 42,
      folderCount: 8,
      versionCount: 5,
      errorCount: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-02-01T00:00:00.000Z',
    };
    const staleIncompleteRemote: ProjectRecord = {
      projectId: 'proj-shared-1',
      name: 'Remoto Viejo',
      description: '',
      goal: '',
      projectType: 'web',
      techStack: [],
      customInstructions: '',
      status: 'En desarrollo',
      archived: false,
      path: '',
      ownerUid: ownerA,
      storageLocation: 'cloud',
      syncStatus: 'synced',
      fileCount: 0,
      versionCount: 1,
      errorCount: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-10T00:00:00.000Z',
    };
    const remoteOnly: ProjectRecord = {
      projectId: 'proj-remote-only',
      name: 'Solo Nube',
      description: '',
      goal: '',
      projectType: 'api',
      techStack: [],
      customInstructions: '',
      status: 'En desarrollo',
      archived: false,
      path: '',
      ownerUid: ownerA,
      storageLocation: 'cloud',
      syncStatus: 'remote_only',
      versionCount: 0,
      errorCount: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-02-01T00:00:00.000Z',
    };

    const merged = mergeProjectRecords({
      localRecords: [localRec],
      remoteRecords: [staleIncompleteRemote, remoteOnly],
      remoteAvailable: true,
      ownerUid: ownerA,
    });

    const shared = merged.find((p) => p.projectId === 'proj-shared-1');
    expect(shared?.fileCount).toBe(42);
    expect(shared?.recoveryOutcome).toBe('full');
    expect(shared?.versionCount).toBe(5);
    expect(shared?.path).toBe(localRec.path);

    const onlyCloud = merged.find((p) => p.projectId === 'proj-remote-only');
    expect(onlyCloud?.syncStatus).toBe('remote_only');
    expect(onlyCloud?.recoveryOutcome).not.toBe('full');
  });

  it('H: Live Studio y Chat Global comparten el mismo workspace, distinguen actorType y respaldan carpetas antes de borrar', async () => {
    const wm = new WorkspaceManager();
    const store = new StudioStore();
    const proj = wm.createStructuredProject({ name: 'Shared Studio Chat', projectType: 'web' }, ownerA);
    trackProjectBackup(ownerA, proj.path);

    // Mount real routers on ephemeral port
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { minatoSession?: { uid: string; email: string } }).minatoSession = {
        uid: ownerA,
        email: `${ownerA}@test.local`,
      };
      next();
    });
    app.use('/api', createWorkspaceRouter(wm, store));
    app.use('/api', createLiveStudioRouter(wm, store));

    server = app.listen(0);
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;

    // Seed file before editing via Live Studio HTTP save endpoint (user actor)
    wm.createFile('src/studio.ts', 'export const fromStudio = false;', true, proj.path, undefined, ownerA);
    const savePayload = {
      path: 'src/studio.ts',
      content: 'export const fromStudio = true;',
      workspacePath: proj.path,
    };
    const token = issueApprovalToken(
      'workspace_file_save',
      hashPayload({
        path: savePayload.path,
        content: savePayload.content,
      })
    );
    const saveRes = await fetch(`${base}/api/workspace/file/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...savePayload, approvalToken: token }),
    });
    expect(saveRes.status).toBe(200);

    // Write via agent actor (simulating Chat Global)
    wm.createFile(
      'src/features/agent.ts',
      'export const fromAgent = true;',
      true,
      proj.path,
      { agentId: 'global-chat', agentName: 'Chat Global' },
      ownerA
    );
    wm.createFile(
      'src/features/helper.ts',
      'export const helper = 123;',
      true,
      proj.path,
      { agentId: 'global-chat', agentName: 'Chat Global' },
      ownerA
    );

    const ops = wm.listOperations(20, ownerA);
    expect(ops.some((o) => o.actorType === 'agent' && o.projectId === proj.projectId)).toBe(true);
    expect(ops.some((o) => o.actorType === 'user' && o.projectId === proj.projectId)).toBe(true);

    // Delete entire folder -> EVERY nested file MUST get a before-delete- backup!
    wm.deleteEntry('src/features', true, proj.path, { agentId: 'global-chat', agentName: 'Chat Global' }, ownerA);
    expect(fs.existsSync(path.join(proj.path, 'src/features'))).toBe(false);

    const deletedBackups = wm.listBackups(proj.path, false, ownerA, 'deleted');
    const backedUpPaths = deletedBackups.map((b) => b.relative_path);
    expect(backedUpPaths).toContain('src/features/agent.ts');
    expect(backedUpPaths).toContain('src/features/helper.ts');
  });

  it('I: Rollback respalda archivos removidos con before-delete y aborta ante snapshot con SHA-256 corrupto', () => {
    const wm = new WorkspaceManager();
    const proj = wm.createStructuredProject({ name: 'Rollback Safe', projectType: 'web' }, ownerA);
    trackProjectBackup(ownerA, proj.path);

    wm.createFile('src/a.ts', 'version-1', true, proj.path, undefined, ownerA);
    const snap = wm.createProjectVersionSnapshot(proj.projectId, { label: 'V1 Base' }, ownerA);

    wm.saveFile('src/a.ts', 'version-2', true, proj.path, undefined, ownerA);
    wm.createFile('src/extra.ts', 'must-be-backed-up', true, proj.path, undefined, ownerA);

    // Corrupt snapshot file SHA-256 -> rollback MUST throw and leave current files untouched
    const snapFile = path.join(VERSIONS_ROOT, safeOwnerSlugLocal(ownerA), proj.projectId, snap.versionId, 'files', 'src', 'a.ts');
    const originalSnapBytes = fs.readFileSync(snapFile, 'utf-8');
    fs.writeFileSync(snapFile, 'CORRUPTED-BYTES', 'utf-8');
    expect(() => wm.rollbackToVersion(proj.projectId, snap.versionId, ownerA)).toThrow(/SHA-256/);
    expect(wm.readFile('src/a.ts', proj.path, ownerA)).toBe('version-2');
    expect(wm.readFile('src/extra.ts', proj.path, ownerA)).toBe('must-be-backed-up');

    // Restore valid snapshot bytes -> rollback succeeds and backs up src/extra.ts before unlinking
    fs.writeFileSync(snapFile, originalSnapBytes, 'utf-8');
    wm.rollbackToVersion(proj.projectId, snap.versionId, ownerA);
    expect(wm.readFile('src/a.ts', proj.path, ownerA)).toBe('version-1');
    expect(fs.existsSync(path.join(proj.path, 'src/extra.ts'))).toBe(false);
    const deletedBackups = wm.listBackups(proj.path, false, ownerA, 'deleted');
    expect(deletedBackups.some((b) => b.relative_path === 'src/extra.ts')).toBe(true);
  });

  it('J: Seguridad cross-UID bloquea archive, unarchive, trash, restore y permanent delete', () => {
    const wm = new WorkspaceManager();
    const proj = wm.createStructuredProject({ name: 'Owner A Only', projectType: 'web' }, ownerA);
    trackProjectBackup(ownerA, proj.path);

    expect(() => wm.archiveProject(proj.projectId, ownerB)).toThrow(WorkspaceProjectError);
    expect(() => wm.unarchiveProject(proj.projectId, ownerB)).toThrow(WorkspaceProjectError);
    expect(() => wm.trashProject(proj.projectId, ownerB)).toThrow(WorkspaceProjectError);
    expect(() => wm.restoreProject(proj.projectId, ownerB)).toThrow(WorkspaceProjectError);
    expect(() =>
      wm.permanentlyDeleteProject(proj.projectId, ownerB, { requireTrash: false, confirmed: true })
    ).toThrow(WorkspaceProjectError);

    const bulkRes = wm.permanentlyDeleteProjectsBulk([proj.projectId], ownerB, {
      requireTrash: false,
      confirmed: true,
    });
    expect(bulkRes.deleted).toHaveLength(0);
    expect(bulkRes.failed).toHaveLength(1);
    expect(fs.existsSync(proj.path)).toBe(true);
  });
});
