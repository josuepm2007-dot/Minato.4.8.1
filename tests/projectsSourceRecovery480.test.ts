import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import JSZip from 'jszip';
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

describe('MINATO 4.8.0 — Multi-Source Original Code Recovery', () => {
  const runTag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ownerA = `src-rec-a-${runTag}`;
  const ownerB = `src-rec-b-${runTag}`;
  const extraCleanupDirs: string[] = [];

  afterAll(() => {
    for (const uid of [ownerA, ownerB]) {
      const slug = safeOwnerSlugLocal(uid);
      rmSafe(path.join(SANDBOX_ROOT, slug));
      rmSafe(path.join(VERSIONS_ROOT, slug));
      rmSafe(path.join(EXPORTS_ROOT, slug));
    }
    for (const d of extraCleanupDirs) rmSafe(d);
  });

  it('recovers original source code from newest version snapshot and protects newer local edits', () => {
    const wm = new WorkspaceManager();
    const proj = wm.createStructuredProject(
      {
        name: 'Snapshot Source Project',
        projectType: 'web',
        description: 'Proyecto con múltiples snapshots',
      },
      ownerA
    );
    const bucket = backupBucketLocal(ownerA, proj.path);
    extraCleanupDirs.push(path.join(BACKUPS_ROOT, bucket));

    // Write v1 real files and snapshot
    wm.createFile('src/App.tsx', 'export const App = () => "v1";', true, proj.path, undefined, ownerA);
    wm.createFile('package.json', '{"name":"snap-v1"}', true, proj.path, undefined, ownerA);
    const v1 = wm.createProjectVersionSnapshot(
      proj.projectId,
      { label: 'v1 · Inicial', trigger: 'manual' },
      ownerA
    );

    // Update to v2 and snapshot
    wm.saveFile('src/App.tsx', 'export const App = () => "v2-newest";', true, proj.path, undefined, ownerA);
    wm.createFile('src/utils/calc.ts', 'export const add = (a: number, b: number) => a + b;', true, proj.path, undefined, ownerA);
    const v2 = wm.createProjectVersionSnapshot(
      proj.projectId,
      { label: 'v2 · Actualizado', trigger: 'manual' },
      ownerA
    );

    expect(v2.versionNumber).toBeGreaterThan(v1.versionNumber);

    // Simulate local folder deletion (snapshots remain untouched)
    fs.rmSync(proj.path, { recursive: true, force: true });
    expect(fs.existsSync(proj.path)).toBe(false);

    // Recovery MUST discover v2 snapshot FIRST (never generate default README stub!)
    const discovery = wm.discoverRecoverySources(
      { projectId: proj.projectId, name: proj.name },
      ownerA
    );
    expect(discovery.recommendedSource).toBe('version_snapshot');
    expect(discovery.availableVersions[0].versionId).toBe(v2.versionId);

    const rec = wm.recoverOrHydrateProject(
      { projectId: proj.projectId, name: proj.name, projectType: 'web' },
      ownerA
    );
    expect(rec.recoveryReport.outcome).toBe('full');
    expect(rec.recoveryReport.sourceKind).toBe('version_snapshot');
    expect(rec.recoveryReport.selectedVersionId).toBe(v2.versionId);
    expect(rec.recoveryReport.backupsPreserved).toBe(true);
    expect(fs.readFileSync(path.join(rec.project.path, 'src/App.tsx'), 'utf-8')).toBe(
      'export const App = () => "v2-newest";'
    );
    expect(fs.readFileSync(path.join(rec.project.path, 'src/utils/calc.ts'), 'utf-8')).toContain(
      'export const add'
    );

    // Modify local file with NEWER mtime and trigger recovery from snapshot — MUST NOT overwrite!
    const appPath = path.join(rec.project.path, 'src/App.tsx');
    fs.writeFileSync(appPath, 'export const App = () => "local-newer-edit";', 'utf-8');
    const futureDate = new Date(Date.now() + 60_000);
    fs.utimesSync(appPath, futureDate, futureDate);

    const recConflict = wm.recoverOrHydrateProject(
      {
        projectId: proj.projectId,
        name: proj.name,
        preferredSource: 'version_snapshot',
        preferredVersionId: v2.versionId,
      },
      ownerA
    );
    expect(recConflict.recoveryReport.outcome).toBe('partial');
    expect(recConflict.recoveryReport.conflictsDetected.some((c) => c.path === 'src/App.tsx')).toBe(true);
    expect(fs.readFileSync(appPath, 'utf-8')).toBe('export const App = () => "local-newer-edit";');

    // Authorized overwrite creates before-restore- safety backup and restores snapshot content
    const recOverwrite = wm.recoverOrHydrateProject(
      {
        projectId: proj.projectId,
        name: proj.name,
        preferredSource: 'version_snapshot',
        preferredVersionId: v2.versionId,
        allowOverwriteNewer: true,
      },
      ownerA
    );
    expect(recOverwrite.recoveryReport.outcome).toBe('full');
    expect(fs.readFileSync(appPath, 'utf-8')).toBe('export const App = () => "v2-newest";');
    const safetyBackups = wm.listBackups(recOverwrite.project.path, true, ownerA, 'safety');
    expect(safetyBackups.some((b) => b.relative_path === 'src/App.tsx')).toBe(true);
  });

  it('reconstructs deleted/edited files from local backup history and honestly marks outcome partial', () => {
    const wm = new WorkspaceManager();
    const proj = wm.createStructuredProject(
      {
        name: 'Backup History Project',
        projectType: 'backend',
        description: 'Solo backups de archivos',
      },
      ownerA
    );
    const bucket = backupBucketLocal(ownerA, proj.path);
    extraCleanupDirs.push(path.join(BACKUPS_ROOT, bucket));

    // Create, edit (generates edit backup), and delete (generates before-delete-* backup)
    wm.createFile('src/server.ts', 'console.log("v1");', true, proj.path, undefined, ownerA);
    wm.saveFile('src/server.ts', 'console.log("v2");', true, proj.path, undefined, ownerA);
    wm.createFile('src/deleted.ts', 'export const rescued = true;', true, proj.path, undefined, ownerA);
    wm.deleteEntry('src/deleted.ts', true, proj.path, undefined, ownerA);

    // Wipe both local folder AND versions dir so ONLY backup bucket remains
    fs.rmSync(proj.path, { recursive: true, force: true });
    rmSafe(path.join(VERSIONS_ROOT, safeOwnerSlugLocal(ownerA), proj.projectId));

    const rec = wm.recoverOrHydrateProject(
      { projectId: proj.projectId, name: proj.name, projectType: 'backend' },
      ownerA
    );

    expect(rec.recoveryReport.sourceKind).toBe('file_backups');
    expect(rec.recoveryReport.outcome).toBe('partial');
    expect(rec.recoveryReport.backupsPreserved).toBe(true);
    expect(fs.readFileSync(path.join(rec.project.path, 'src/server.ts'), 'utf-8')).toBe(
      'console.log("v1");'
    );
    expect(fs.readFileSync(path.join(rec.project.path, 'src/deleted.ts'), 'utf-8')).toBe(
      'export const rescued = true;'
    );
    // Original backup bucket must still contain the before-delete file
    expect(wm.listBackups(rec.project.path, false, ownerA, 'deleted').length).toBeGreaterThan(0);
  });

  it('honestly marks metadata-only projects as pending_source_import (never full) even after reload', () => {
    const wm = new WorkspaceManager();
    const remoteOnlyId = `proj-meta-only-${runTag}`;
    const rec = wm.recoverOrHydrateProject(
      {
        projectId: remoteOnlyId,
        name: 'Solo Metadatos Test',
        description: 'Sin backups locales ni ZIP',
        projectType: 'web',
      },
      ownerA
    );

    expect(rec.recoveryReport.outcome).toBe('pending_source_import');
    expect(rec.recoveryReport.sourceKind).toBe('metadata_only');
    expect(rec.recoveryReport.sourcesChecked.length).toBeGreaterThanOrEqual(4);
    expect(rec.project.recoveryOutcome).toBe('pending_source_import');
    expect(rec.project.recoveryState).toBe('needs_local_recovery');
    expect(rec.recoveryReport.message.toLowerCase()).toContain('metadatos');

    const readmeContent = fs.readFileSync(path.join(rec.project.path, 'README.md'), 'utf-8');
    expect(readmeContent).toContain('Solo metadatos');

    // Verify listProjectRecords NEVER promotes a metadata stub folder to 'healthy'/'full'
    const listed = wm.listProjectRecords(ownerA).find((p) => p.projectId === remoteOnlyId);
    expect(listed?.recoveryOutcome).toBe('pending_source_import');
    expect(listed?.recoveryState).toBe('needs_local_recovery');
  });

  it('recovers original code from ZIP into exact projectId, blocks zip-slip, opens in Live Studio, edits, persists', async () => {
    const wm = new WorkspaceManager();
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-src-rec-store-'));
    extraCleanupDirs.push(storeDir);
    const store = new StudioStore(storeDir);

    const exactProjectId = `proj-zip-target-${runTag}`;
    // First create metadata-only stub
    const stub = wm.recoverOrHydrateProject(
      {
        projectId: exactProjectId,
        name: 'Zip Recovery App',
        description: 'Esperando ZIP original',
        projectType: 'web',
      },
      ownerA
    );
    expect(stub.project.recoveryOutcome).toBe('pending_source_import');
    extraCleanupDirs.push(path.join(BACKUPS_ROOT, backupBucketLocal(ownerA, stub.project.path)));

    // Build malicious + valid ZIP with single root folder wrapper
    const zip = new JSZip();
    zip.file('zip-recovery-app/package.json', JSON.stringify({ name: 'zip-recovery-app', version: '1.0.0' }, null, 2));
    zip.file('zip-recovery-app/src/index.ts', 'export const hello = "from-original-zip";\n');
    zip.file('zip-recovery-app/src/components/Banner.tsx', 'export const Banner = () => "Banner";\n');
    zip.file('../evil.txt', 'should-be-blocked');
    const zipBuf = await zip.generateAsync({ type: 'nodebuffer' });

    const recovered = await wm.recoverProjectFromZipBuffer(
      exactProjectId,
      { name: 'Zip Recovery App', zipFilename: 'original-backup.zip' },
      zipBuf,
      ownerA
    );

    // Zero duplicates, exact projectId preserved
    const matchingRecords = wm.listProjectRecords(ownerA).filter((p) => p.projectId === exactProjectId);
    expect(matchingRecords.length).toBe(1);
    expect(recovered.recoveryReport.sourceKind).toBe('zip_archive');
    expect(recovered.recoveryReport.recoveredFilesCount).toBe(3);
    expect(recovered.recoveryReport.outcome).toBe('partial'); // because ../evil.txt was blocked & reported
    expect(recovered.recoveryReport.conflictsDetected.some((c) => c.reason === 'unsafe_path')).toBe(true);
    expect(fs.existsSync(path.join(recovered.project.path, '..', 'evil.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(recovered.project.path, 'src/index.ts'), 'utf-8')).toContain(
      'from-original-zip'
    );

    // Clean ZIP yields 'full' outcome
    const cleanZip = new JSZip();
    cleanZip.file('zip-recovery-app/package.json', JSON.stringify({ name: 'zip-recovery-app', version: '1.0.0' }, null, 2));
    cleanZip.file('zip-recovery-app/src/index.ts', 'export const hello = "from-original-zip";\n');
    cleanZip.file('zip-recovery-app/src/components/Banner.tsx', 'export const Banner = () => "Banner";\n');
    const cleanBuf = await cleanZip.generateAsync({ type: 'nodebuffer' });

    const cleanRes = await wm.recoverProjectFromZipBuffer(
      exactProjectId,
      { name: 'Zip Recovery App', zipFilename: 'clean-backup.zip' },
      cleanBuf,
      ownerA
    );
    expect(cleanRes.recoveryReport.outcome).toBe('full');
    expect(cleanRes.recoveryReport.skippedExistingCount).toBe(3);

    // Verify Live Studio & Global Chat share the EXACT SAME activePath, and edits persist
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { minatoSession?: { uid: string; role: string } }).minatoSession = {
        uid: ownerA,
        role: 'workspace',
      };
      next();
    });
    app.use('/api', createWorkspaceRouter(wm, store));
    app.use('/api/live-studio', createLiveStudioRouter(wm, store));

    const server = await new Promise<import('node:http').Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const port = (server.address() as import('node:net').AddressInfo).port;
      const base = `http://127.0.0.1:${port}`;

      // Open in Live Studio
      const studioRes = await fetch(
        `${base}/api/live-studio/state?projectId=${encodeURIComponent(exactProjectId)}`
      );
      expect(studioRes.status).toBe(200);
      const studioJson = (await studioRes.json()) as {
        activePath: string;
        recoveryNeeded: boolean;
        recoveryOutcome: string;
        files: Array<{ path: string }>;
      };
      expect(studioJson.recoveryNeeded).toBe(false);
      expect(studioJson.recoveryOutcome).toBe('full');
      expect(studioJson.activePath).toBe(recovered.project.path);
      expect(studioJson.files.map((f) => f.path)).toContain('src/index.ts');

      // Verify Global Chat activePath matches Live Studio activePath 100%
      expect(wm.getActivePath(ownerA)).toBe(studioJson.activePath);

      // Edit & save file via authenticated approval token
      const editedContent = 'export const hello = "edited-and-persisted";\n';
      const savePayload = { path: 'src/index.ts', content: editedContent };
      const approvalToken = issueApprovalToken('workspace_file_save', hashPayload(savePayload));
      const saveRes = await fetch(`${base}/api/workspace/file/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...savePayload, approvalToken }),
      });
      expect(saveRes.status).toBe(200);

      // Verify persisted content on disk even from a fresh WorkspaceManager view
      const persisted = wm.readFile('src/index.ts', studioJson.activePath, ownerA);
      expect(persisted).toBe(editedContent);

      // Verify recovery-sources endpoint works and returns structured audit
      const sourcesRes = await fetch(`${base}/api/workspace/projects/recovery-sources`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: exactProjectId, name: 'Zip Recovery App' }),
      });
      expect(sourcesRes.status).toBe(200);
      const sourcesJson = (await sourcesRes.json()) as {
        recommendedSource: string;
        sourcesChecked: Array<{ source: string; found: boolean }>;
      };
      expect(sourcesJson.recommendedSource).toBe('local_dir');
      expect(sourcesJson.sourcesChecked.length).toBeGreaterThanOrEqual(4);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('enforces cross-UID owner isolation on discovery and ZIP recovery', async () => {
    const wm = new WorkspaceManager();
    const owned = wm.createStructuredProject({ name: 'Private Owner A', projectType: 'web' }, ownerA);
    extraCleanupDirs.push(path.join(BACKUPS_ROOT, backupBucketLocal(ownerA, owned.path)));

    expect(() =>
      wm.discoverRecoverySources({ projectId: owned.projectId, name: owned.name }, ownerB)
    ).toThrowError(WorkspaceProjectError);

    expect(() =>
      wm.recoverOrHydrateProject({ projectId: owned.projectId, name: owned.name }, ownerB)
    ).toThrowError(WorkspaceProjectError);

    const zip = new JSZip();
    zip.file('index.html', '<h1>Hijack</h1>');
    const buf = await zip.generateAsync({ type: 'nodebuffer' });

    await expect(
      wm.recoverProjectFromZipBuffer(owned.projectId, { name: owned.name }, buf, ownerB)
    ).rejects.toThrowError(/otro usuario/i);
  });
});
