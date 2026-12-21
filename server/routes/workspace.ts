import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import { hashPayload, resolveOwnerUid, verifyApprovalToken } from '../security.ts';
import type { StudioStore } from '../studioStore.ts';
import type { ProjectRecord, ProjectStatus, ProjectType } from '../types.ts';
import {
  backupRestoreSchema,
  backupsBulkRestoreSchema,
  parseWithSchema,
  projectCreateSchema,
  projectDuplicateSchema,
  projectRecoverSchema,
  projectRecoverySourcesSchema,
  projectRollbackSchema,
  projectsBulkDeleteSchema,
  projectsBulkRestoreSchema,
  projectUpdateSchema,
  workspaceAuthorizeSchema,
  workspaceFileCreateSchema,
  workspaceFileSaveSchema,
} from '../validation.ts';
import {
  WorkspaceProjectError,
  type WorkspaceManager,
  type ZipImportProgress,
  type ZipImportReport,
} from '../workspace.ts';
import { getProjectListMaxFiles, getZipImportLimits } from '../zipImportConfig.ts';

const ZIP_UPLOADS_TMP_ROOT = path.join(os.tmpdir(), 'minato-zip-uploads');
const ZIP_CHUNKS_TMP_ROOT = path.join(os.tmpdir(), 'minato-zip-chunks');
const CHUNK_SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_CHUNKS_PER_UPLOAD = 20_000;

interface ChunkUploadSession {
  uploadId: string;
  ownerUid: string;
  fileName: string;
  totalSize: number;
  chunkSize: number;
  totalChunks: number;
  receivedChunks: Set<number>;
  tempDir: string;
  assembledPath: string;
  status: 'uploading' | 'assembling' | 'extracting' | 'completed' | 'failed' | 'cancelled';
  progress?: ZipImportProgress;
  project?: ProjectRecord;
  report?: ZipImportReport;
  error?: string;
  options: {
    name?: string;
    description?: string;
    projectType?: ProjectType;
    skipUnsafeEntries?: boolean;
    includeIgnoredDirs?: boolean;
    preserveRootFolder?: boolean;
  };
  abortController?: AbortController;
  createdAt: number;
  updatedAt: number;
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

function safeUnlink(filePath?: string): void {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore cleanup error
  }
}

function safeRmDir(dirPath?: string): void {
  if (!dirPath) return;
  try {
    if (fs.existsSync(dirPath)) fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // ignore cleanup error
  }
}

function moveFileSync(src: string, dest: string): void {
  try {
    fs.renameSync(src, dest);
  } catch {
    fs.copyFileSync(src, dest);
    safeUnlink(src);
  }
}

async function appendFileToWriteStream(
  partPath: string,
  outStream: fs.WriteStream,
  signal?: AbortSignal
): Promise<void> {
  if (signal?.aborted) {
    throw new Error('Importación ZIP cancelada por el usuario.');
  }
  if (outStream.destroyed || outStream.writableEnded) {
    throw new Error('El stream de destino para ensamblar el archivo ZIP ya está cerrado.');
  }

  await new Promise<void>((resolve, reject) => {
    const readStream = fs.createReadStream(partPath);
    let settled = false;

    const cleanup = () => {
      readStream.removeListener('data', onData);
      readStream.removeListener('end', onEnd);
      readStream.removeListener('error', onError);
      readStream.removeListener('close', onReadClose);
      outStream.removeListener('drain', onDrain);
      outStream.removeListener('error', onError);
      outStream.removeListener('close', onOutClose);
      signal?.removeEventListener('abort', onAbort);
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      readStream.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const onData = (chunk: string | Buffer) => {
      if (settled) return;
      if (signal?.aborted) {
        fail(new Error('Importación ZIP cancelada por el usuario.'));
        return;
      }
      if (!outStream.write(chunk)) {
        readStream.pause();
        outStream.once('drain', onDrain);
      }
    };

    const onDrain = () => {
      if (!settled) {
        readStream.resume();
      }
    };

    const onEnd = () => {
      succeed();
    };

    const onError = (err: Error) => {
      fail(err);
    };

    const onReadClose = () => {
      if (!settled) {
        fail(
          new Error(
            `El fragmento ${path.basename(partPath)} se cerró antes de finalizar la lectura.`
          )
        );
      }
    };

    const onOutClose = () => {
      if (!settled) {
        fail(
          new Error(
            'El stream de salida se cerró inesperadamente durante el ensamblaje ZIP.'
          )
        );
      }
    };

    const onAbort = () => {
      fail(new Error('Importación ZIP cancelada por el usuario.'));
    };

    readStream.on('data', onData);
    readStream.once('end', onEnd);
    readStream.once('error', onError);
    readStream.once('close', onReadClose);
    outStream.once('error', onError);
    outStream.once('close', onOutClose);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseBoolFlag(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    return v === 'true' || v === '1' || v === 'yes';
  }
  return false;
}

function parseOptionalListLimit(raw: unknown, fallback: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const parsed = Math.floor(Number(raw));
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(100_000, parsed);
}

function isValidUploadId(uploadId: string): boolean {
  return /^zip_[a-f0-9-]{8,48}$/.test(uploadId);
}

function isInsideTempRoot(candidate: string, root: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedCandidate = path.resolve(candidate);
  return (
    resolvedCandidate !== resolvedRoot &&
    resolvedCandidate.startsWith(`${resolvedRoot}${path.sep}`)
  );
}

function serializeChunkSession(session: ChunkUploadSession) {
  const received = Array.from(session.receivedChunks).sort((a, b) => a - b);
  const missing: number[] = [];
  if (session.status === 'uploading') {
    for (let i = 0; i < session.totalChunks; i += 1) {
      if (!session.receivedChunks.has(i)) missing.push(i);
    }
  }
  return {
    uploadId: session.uploadId,
    fileName: session.fileName,
    totalSize: session.totalSize,
    chunkSize: session.chunkSize,
    totalChunks: session.totalChunks,
    receivedChunks: received,
    receivedCount: received.length,
    missingChunks: missing,
    status: session.status,
    progress: session.progress,
    project: session.project,
    report: session.report,
    error: session.error,
  };
}

function sendProjectError(res: { status: (code: number) => { json: (body: unknown) => void } }, err: unknown): void {
  if (err instanceof WorkspaceProjectError) {
    res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
    });
    return;
  }
  res.status(400).json({
    error: err instanceof Error ? err.message : String(err),
  });
}

function syncActiveSettings(
  workspace: WorkspaceManager,
  studioStore: StudioStore | undefined,
  ownerUid: string
): { activePath: string; activeProjectId?: string } {
  const activePath = workspace.getActivePath(ownerUid);
  const activeRec = activePath ? workspace.getProjectRecord(activePath, ownerUid) : undefined;
  studioStore?.updateSettings(
    {
      lastActiveProjectId: activeRec?.projectId || '',
      lastActiveProjectPath: activePath || '',
    },
    ownerUid
  );
  return { activePath, activeProjectId: activeRec?.projectId };
}

export function createWorkspaceRouter(
  workspace: WorkspaceManager,
  studioStore?: StudioStore
): Router {
  const router = Router();
  ensureDir(ZIP_UPLOADS_TMP_ROOT);
  ensureDir(ZIP_CHUNKS_TMP_ROOT);

  const chunkSessions = new Map<string, ChunkUploadSession>();

  const cleanupExpiredSessions = () => {
    const now = Date.now();
    for (const [id, session] of chunkSessions.entries()) {
      if (now - session.updatedAt > CHUNK_SESSION_TTL_MS) {
        if (session.status === 'extracting' || session.status === 'assembling') continue;
        session.abortController?.abort();
        if (isInsideTempRoot(session.tempDir, ZIP_CHUNKS_TMP_ROOT)) {
          safeRmDir(session.tempDir);
        }
        chunkSessions.delete(id);
      }
    }
  };
  const cleanupTimer = setInterval(cleanupExpiredSessions, 5 * 60 * 1000);
  cleanupTimer.unref?.();

  const createZipDiskUpload = (maxFileSizeBytes: number) =>
    multer({
      storage: multer.diskStorage({
        destination: (_req, _file, cb) => {
          ensureDir(ZIP_UPLOADS_TMP_ROOT);
          cb(null, ZIP_UPLOADS_TMP_ROOT);
        },
        filename: (_req, file, cb) => {
          const safeExt = path.extname(file.originalname || '').toLowerCase() === '.zip' ? '.zip' : '.part';
          cb(null, `upload-${Date.now()}-${crypto.randomUUID().slice(0, 10)}${safeExt}`);
        },
      }),
      limits: {
        files: 1,
        ...(maxFileSizeBytes > 0 ? { fileSize: maxFileSizeBytes } : {}),
      },
    });

  router.get('/workspace', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const active = workspace.getActivePath(ownerUid);
    const maxList = getProjectListMaxFiles();
    const files = active ? workspace.listFiles('', active, maxList, ownerUid) : [];
    const activeProject = active
      ? workspace.getProjectRecord(active, ownerUid)
      : undefined;
    res.json({
      ownerUid,
      activePath: active,
      activeProjectId: activeProject?.projectId,
      activeProject,
      projects: workspace.listProjects(ownerUid),
      projectRecords: workspace.listProjectRecords(ownerUid, {
        includeArchived: true,
        includeTrashed: false,
      }),
      files,
      operations: workspace.listOperations(50, ownerUid),
    });
  });

  router.get('/workspace/files', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const q = String(req.query.q || '');
      const projectPath =
        typeof req.query.projectPath === 'string' && req.query.projectPath.trim()
          ? req.query.projectPath.trim()
          : undefined;
      const limit = parseOptionalListLimit(req.query.limit, getProjectListMaxFiles());
      const active = projectPath || workspace.getActivePath(ownerUid);
      const files = active ? workspace.listFiles(q, active, limit, ownerUid) : [];
      res.json({ files });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.get('/workspace/file', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const rel = String(req.query.path || '');
      const projectPath =
        typeof req.query.projectPath === 'string' && req.query.projectPath.trim()
          ? req.query.projectPath.trim()
          : undefined;
      const content = workspace.readFile(rel, projectPath, ownerUid);
      res.json({ path: rel, content });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.get('/workspace/projects', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const includeArchived = req.query.includeArchived !== 'false';
      const includeTrashed = req.query.includeTrashed === 'true';
      const q = typeof req.query.q === 'string' ? req.query.q : undefined;
      const status =
        typeof req.query.status === 'string'
          ? (req.query.status as ProjectStatus | 'all')
          : 'all';
      const projectType =
        typeof req.query.projectType === 'string'
          ? (req.query.projectType as ProjectType | 'all')
          : 'all';
      const records = workspace.listProjectRecords(ownerUid, {
        includeArchived,
        includeTrashed,
        q,
        status,
        projectType,
      });
      res.json({
        ownerUid,
        activePath: workspace.getActivePath(ownerUid),
        projects: records,
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/workspace/projects/create', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(projectCreateSchema, req.body || {});
      const project = workspace.createStructuredProject(parsed, ownerUid);
      studioStore?.updateSettings(
        {
          lastActiveProjectId: project.projectId,
          lastActiveProjectPath: project.path,
        },
        ownerUid
      );
      res.json({
        project,
        activePath: project.path,
        activeProjectId: project.projectId,
        projects: workspace.listProjects(ownerUid),
        projectRecords: workspace.listProjectRecords(ownerUid, { includeArchived: true }),
        files: workspace.listFiles('', project.path, getProjectListMaxFiles(), ownerUid),
        operations: workspace.listOperations(50, ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/workspace/projects/recovery-sources', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(projectRecoverySourcesSchema, req.body || {});
      const discovery = workspace.discoverRecoverySources(parsed, ownerUid);
      res.json({
        projectId: discovery.projectId,
        localDirPath: discovery.localDirPath,
        localFileCount: discovery.localFileCount,
        localHasRealSource: discovery.localHasRealSource,
        localIsStubOnly: discovery.localIsStubOnly,
        recommendedSource: discovery.recommendedSource,
        availableVersions: discovery.availableVersions,
        backupFileCount: discovery.backupFiles.length,
        deletedBackupFileCount: discovery.backupFiles.filter((f) => f.isDeleted).length,
        zipCandidates: discovery.zipCandidates.map(({ filename, size, modifiedAt }) => ({
          filename,
          size,
          modifiedAt,
        })),
        sourcesChecked: discovery.sourcesChecked,
      });
    } catch (err: unknown) {
      sendProjectError(res, err);
    }
  });

  router.post('/workspace/projects/recover', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(projectRecoverSchema, req.body || {});
      const { project, createdNewFiles, existedLocally, recoveryReport } =
        await workspace.recoverOrHydrateProjectAsync(parsed, ownerUid);
      studioStore?.updateSettings(
        {
          lastActiveProjectId: project.projectId,
          lastActiveProjectPath: project.path,
        },
        ownerUid
      );
      res.json({
        project,
        createdNewFiles,
        existedLocally,
        recoveryReport,
        activePath: project.path,
        activeProjectId: project.projectId,
        projects: workspace.listProjects(ownerUid),
        projectRecords: workspace.listProjectRecords(ownerUid, {
          includeArchived: true,
          includeTrashed: true,
        }),
        files: workspace.listFiles('', project.path, getProjectListMaxFiles(), ownerUid),
        operations: workspace.listOperations(50, ownerUid),
      });
    } catch (err: unknown) {
      sendProjectError(res, err);
    }
  });

  router.post('/workspace/projects/restore-bulk', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(projectsBulkRestoreSchema, req.body || {});
      const result = workspace.restoreProjectsBulk(parsed.projectIds, ownerUid);
      const { activePath, activeProjectId } = syncActiveSettings(
        workspace,
        studioStore,
        ownerUid
      );
      res.json({
        ...result,
        activePath,
        activeProjectId,
        projects: workspace.listProjects(ownerUid),
        projectRecords: workspace.listProjectRecords(ownerUid, {
          includeArchived: true,
          includeTrashed: true,
        }),
      });
    } catch (err: unknown) {
      sendProjectError(res, err);
    }
  });

  router.post('/workspace/projects/active', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const projectId =
        typeof req.body?.projectId === 'string' ? req.body.projectId.trim() : '';
      const folderPath =
        typeof req.body?.folderPath === 'string' ? req.body.folderPath.trim() : '';
      const record = projectId
        ? workspace.getProjectRecord(projectId, ownerUid)
        : folderPath
          ? workspace.getProjectRecord(folderPath, ownerUid)
          : undefined;
      if (!record && (projectId || folderPath)) {
        const conflictOwner = workspace.findProjectOwnerConflict(
          projectId || folderPath,
          ownerUid
        );
        if (conflictOwner) {
          res.status(403).json({
            error: 'Acceso denegado: este proyecto pertenece a otro usuario.',
            code: 'PROJECT_OWNER_MISMATCH',
          });
          return;
        }
      }
      const targetPath = record?.path || (!projectId ? folderPath : '');
      if (!targetPath) {
        res.status(404).json({
          error:
            projectId
              ? 'Este proyecto no tiene archivos locales en este backend (puede existir únicamente en Firestore).'
              : 'Proyecto no encontrado.',
          code: projectId ? 'LOCAL_FILES_MISSING' : 'PROJECT_NOT_FOUND',
        });
        return;
      }
      const active = workspace.authorizeProject(targetPath, ownerUid);
      const activeRec = workspace.getProjectRecord(active, ownerUid);
      if (activeRec) {
        studioStore?.updateSettings(
          {
            lastActiveProjectId: activeRec.projectId,
            lastActiveProjectPath: activeRec.path,
          },
          ownerUid
        );
      }
      res.json({
        activePath: active,
        activeProjectId: activeRec?.projectId,
        project: activeRec,
        projects: workspace.listProjects(ownerUid),
        projectRecords: workspace.listProjectRecords(ownerUid, { includeArchived: true }),
        files: workspace.listFiles('', active, getProjectListMaxFiles(), ownerUid),
        operations: workspace.listOperations(50, ownerUid),
      });
    } catch (err: unknown) {
      sendProjectError(res, err);
    }
  });

  router.patch('/workspace/projects/:projectId', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(projectUpdateSchema, req.body || {});
      const project = workspace.updateProjectMetadata(
        req.params.projectId,
        parsed,
        ownerUid
      );
      const { activePath, activeProjectId } = syncActiveSettings(
        workspace,
        studioStore,
        ownerUid
      );
      res.json({
        project,
        activePath,
        activeProjectId,
        projects: workspace.listProjects(ownerUid),
        projectRecords: workspace.listProjectRecords(ownerUid, { includeArchived: true }),
      });
    } catch (err: unknown) {
      sendProjectError(res, err);
    }
  });

  router.post('/workspace/projects/:projectId/duplicate', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(projectDuplicateSchema, req.body || {});
      const project = workspace.duplicateProject(
        req.params.projectId,
        parsed.newName || parsed.name,
        ownerUid
      );
      const { activePath, activeProjectId } = syncActiveSettings(
        workspace,
        studioStore,
        ownerUid
      );
      res.json({
        project,
        activePath,
        activeProjectId,
        projects: workspace.listProjects(ownerUid),
        projectRecords: workspace.listProjectRecords(ownerUid, { includeArchived: true }),
        files: workspace.listFiles('', project.path, getProjectListMaxFiles(), ownerUid),
      });
    } catch (err: unknown) {
      sendProjectError(res, err);
    }
  });

  router.post('/workspace/projects/:projectId/archive', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const project = workspace.archiveProject(req.params.projectId, ownerUid);
      const { activePath, activeProjectId } = syncActiveSettings(
        workspace,
        studioStore,
        ownerUid
      );
      res.json({
        project,
        activePath,
        activeProjectId,
        projects: workspace.listProjects(ownerUid),
        projectRecords: workspace.listProjectRecords(ownerUid, {
          includeArchived: true,
          includeTrashed: true,
        }),
      });
    } catch (err: unknown) {
      sendProjectError(res, err);
    }
  });

  router.post('/workspace/projects/:projectId/unarchive', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const project = workspace.unarchiveProject(req.params.projectId, ownerUid);
      const { activePath, activeProjectId } = syncActiveSettings(
        workspace,
        studioStore,
        ownerUid
      );
      res.json({
        project,
        activePath,
        activeProjectId,
        projects: workspace.listProjects(ownerUid),
        projectRecords: workspace.listProjectRecords(ownerUid, {
          includeArchived: true,
          includeTrashed: true,
        }),
      });
    } catch (err: unknown) {
      sendProjectError(res, err);
    }
  });

  router.post('/workspace/projects/delete-permanent-bulk', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(projectsBulkDeleteSchema, req.body || {});
      const result = workspace.permanentlyDeleteProjectsBulk(parsed.projectIds, ownerUid, {
        requireTrash: true,
        confirmed: parsed.confirmed,
      });
      let cleanedResearch = 0;
      for (const item of result.deleted) {
        cleanedResearch +=
          studioStore?.deleteProjectResearchByProject(item.projectId, ownerUid) || 0;
      }
      const { activePath, activeProjectId } = syncActiveSettings(
        workspace,
        studioStore,
        ownerUid
      );
      res.json({
        ...result,
        cleanedResearch,
        activePath,
        activeProjectId,
        projects: workspace.listProjects(ownerUid),
        projectRecords: workspace.listProjectRecords(ownerUid, {
          includeArchived: true,
          includeTrashed: true,
        }),
      });
    } catch (err: unknown) {
      sendProjectError(res, err);
    }
  });

  router.post('/workspace/projects/:projectId/trash', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const project = workspace.trashProject(req.params.projectId, ownerUid);
      const { activePath, activeProjectId } = syncActiveSettings(
        workspace,
        studioStore,
        ownerUid
      );
      res.json({
        project,
        activePath,
        activeProjectId,
        projects: workspace.listProjects(ownerUid),
        projectRecords: workspace.listProjectRecords(ownerUid, {
          includeArchived: true,
          includeTrashed: true,
        }),
      });
    } catch (err: unknown) {
      sendProjectError(res, err);
    }
  });

  router.post('/workspace/projects/:projectId/restore', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const project = workspace.restoreProject(req.params.projectId, ownerUid);
      const { activePath, activeProjectId } = syncActiveSettings(
        workspace,
        studioStore,
        ownerUid
      );
      res.json({
        project,
        activePath,
        activeProjectId,
        projects: workspace.listProjects(ownerUid),
        projectRecords: workspace.listProjectRecords(ownerUid, {
          includeArchived: true,
          includeTrashed: true,
        }),
      });
    } catch (err: unknown) {
      sendProjectError(res, err);
    }
  });

  router.get('/workspace/projects/:projectId/trash-files', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const rec = workspace.getProjectRecord(req.params.projectId, ownerUid);
      if (!rec) {
        const conflictOwner = workspace.findProjectOwnerConflict(req.params.projectId, ownerUid);
        if (conflictOwner) {
          res.status(403).json({
            error: 'Acceso denegado: este proyecto pertenece a otro usuario.',
            code: 'PROJECT_OWNER_MISMATCH',
          });
          return;
        }
        res.status(404).json({
          error: 'El proyecto no tiene archivos locales en este backend.',
          code: 'LOCAL_FILES_MISSING',
          deletedFiles: [],
          totalCount: 0,
        });
        return;
      }
      const deletedFiles = workspace.listBackups(rec.path, false, ownerUid, 'deleted');
      const allBackups = workspace.listBackups(rec.path, false, ownerUid, 'all');
      res.json({
        projectId: rec.projectId,
        projectName: rec.name,
        deletedFiles,
        totalCount: deletedFiles.length,
        totalBackupsCount: allBackups.length,
      });
    } catch (err: unknown) {
      sendProjectError(res, err);
    }
  });

  router.post('/workspace/projects/:projectId/trash-files/restore', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const rec = workspace.getProjectRecord(req.params.projectId, ownerUid);
      if (!rec) {
        const conflictOwner = workspace.findProjectOwnerConflict(req.params.projectId, ownerUid);
        if (conflictOwner) {
          res.status(403).json({
            error: 'Acceso denegado: este proyecto pertenece a otro usuario.',
            code: 'PROJECT_OWNER_MISMATCH',
          });
          return;
        }
        res.status(404).json({
          error: 'El proyecto no tiene archivos locales en este backend.',
          code: 'LOCAL_FILES_MISSING',
        });
        return;
      }
      const parsed = parseWithSchema(backupsBulkRestoreSchema, req.body || {});
      const expectedDigest = hashPayload({
        backupIds: parsed.backupIds,
        projectId: rec.projectId,
      });
      const fallbackDigest = hashPayload({ backupIds: parsed.backupIds });
      if (
        !verifyApprovalToken(parsed.approvalToken, 'backup_restore', expectedDigest) &&
        !verifyApprovalToken(parsed.approvalToken, 'backup_restore', fallbackDigest)
      ) {
        res.status(403).json({
          error: 'Aprobación de servidor inválida o expirada para restaurar archivos eliminados.',
        });
        return;
      }
      const result = workspace.restoreBackupsBulk(parsed.backupIds, true, rec.path, ownerUid);
      res.json({
        ...result,
        deletedFiles: workspace.listBackups(rec.path, false, ownerUid, 'deleted'),
        files: workspace.listFiles('', rec.path, getProjectListMaxFiles(), ownerUid),
        projectRecords: workspace.listProjectRecords(ownerUid, {
          includeArchived: true,
          includeTrashed: true,
        }),
      });
    } catch (err: unknown) {
      sendProjectError(res, err);
    }
  });

  router.delete('/workspace/projects/:projectId', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const requestedId = String(req.params.projectId || '').trim();
    if (!requestedId) {
      res.status(400).json({
        error: 'Identificador de proyecto inválido.',
        code: 'PROJECT_INVALID',
      });
      return;
    }
    try {
      const result = workspace.permanentlyDeleteProject(requestedId, ownerUid, {
        requireTrash: true,
        confirmed: true,
        actorType: 'user',
      });
      const cleanedResearch =
        studioStore?.deleteProjectResearchByProject(result.projectId, ownerUid) || 0;
      const { activePath, activeProjectId } = syncActiveSettings(
        workspace,
        studioStore,
        ownerUid
      );
      res.json({
        ...result,
        deleted: true,
        cleanedResearch,
        activePath,
        activeProjectId,
        nextActivePath: activePath,
        nextActiveProjectId: activeProjectId,
        projects: workspace.listProjects(ownerUid),
        projectRecords: workspace.listProjectRecords(ownerUid, {
          includeArchived: true,
          includeTrashed: true,
        }),
      });
    } catch (err: unknown) {
      if (err instanceof WorkspaceProjectError && err.code === 'PROJECT_NOT_FOUND') {
        const cleanedResearch =
          studioStore?.deleteProjectResearchByProject(requestedId, ownerUid) || 0;
        res.status(404).json({
          deleted: false,
          existedLocally: false,
          deletedLocal: false,
          projectId: requestedId,
          cleanedResearch,
          code: 'LOCAL_NOT_FOUND',
          error:
            'El proyecto no existe en el Workspace local de este backend (puede existir únicamente en Firestore).',
        });
        return;
      }
      sendProjectError(res, err);
    }
  });

  router.get('/workspace/projects/:projectId/export', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const exported = await workspace.exportProjectZip(req.params.projectId, ownerUid);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${exported.filename}"`
      );
      res.send(exported.buffer);
    } catch (err: unknown) {
      sendProjectError(res, err);
    }
  });

  router.get('/workspace/projects/import-zip/limits', (_req, res) => {
    res.json(getZipImportLimits());
  });

  router.post('/workspace/projects/import-zip/init', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const limits = getZipImportLimits();
    const rawFileName =
      typeof req.body?.fileName === 'string' ? req.body.fileName.trim() : '';
    const fileName = path.basename(rawFileName || 'proyecto.zip').slice(0, 200);
    const totalSize = Number(req.body?.totalSize);
    const requestedChunkSize = Number(req.body?.chunkSize);
    const chunkSize =
      Number.isFinite(requestedChunkSize) && requestedChunkSize >= 64 * 1024
        ? Math.min(Math.floor(requestedChunkSize), limits.chunkSizeBytes)
        : limits.chunkSizeBytes;

    if (!Number.isFinite(totalSize) || totalSize <= 0) {
      res.status(400).json({ error: 'Tamaño total del archivo ZIP inválido.' });
      return;
    }
    if (limits.maxUploadBytes > 0 && totalSize > limits.maxUploadBytes) {
      res.status(413).json({
        error: `El archivo ZIP (${(totalSize / (1024 * 1024)).toFixed(1)} MB) supera el límite configurado de MINATO (${limits.maxUploadMb} MB).`,
        limits,
      });
      return;
    }

    const totalChunks = Math.ceil(totalSize / chunkSize);
    if (totalChunks < 1 || totalChunks > MAX_CHUNKS_PER_UPLOAD) {
      res.status(400).json({
        error: `Número de fragmentos inválido (${totalChunks}). Máximo permitido: ${MAX_CHUNKS_PER_UPLOAD}.`,
      });
      return;
    }

    const uploadId = `zip_${crypto.randomUUID()}`;
    const tempDir = path.join(ZIP_CHUNKS_TMP_ROOT, uploadId);
    ensureDir(tempDir);

    const now = Date.now();
    const session: ChunkUploadSession = {
      uploadId,
      ownerUid,
      fileName,
      totalSize: Math.floor(totalSize),
      chunkSize,
      totalChunks,
      receivedChunks: new Set<number>(),
      tempDir,
      assembledPath: path.join(tempDir, 'assembled.zip'),
      status: 'uploading',
      options: {
        name:
          typeof req.body?.name === 'string' && req.body.name.trim()
            ? req.body.name.trim()
            : fileName.replace(/\.zip$/i, ''),
        description:
          typeof req.body?.description === 'string'
            ? req.body.description
            : undefined,
        projectType:
          typeof req.body?.projectType === 'string'
            ? (req.body.projectType as ProjectType)
            : undefined,
        skipUnsafeEntries: parseBoolFlag(req.body?.skipUnsafeEntries),
        includeIgnoredDirs: parseBoolFlag(req.body?.includeIgnoredDirs),
        preserveRootFolder: parseBoolFlag(req.body?.preserveRootFolder),
      },
      createdAt: now,
      updatedAt: now,
    };

    chunkSessions.set(uploadId, session);
    res.status(201).json({
      ...serializeChunkSession(session),
      limits,
    });
  });

  router.post('/workspace/projects/import-zip/:uploadId/chunk', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const uploadId = String(req.params.uploadId || '').trim();
    if (!isValidUploadId(uploadId)) {
      res.status(400).json({ error: 'Identificador de subida inválido.' });
      return;
    }
    const session = chunkSessions.get(uploadId);
    if (!session) {
      res.status(404).json({ error: 'Sesión de subida no encontrada o expirada.' });
      return;
    }
    if (session.ownerUid !== ownerUid) {
      res.status(403).json({ error: 'Acceso denegado a esta sesión de subida.' });
      return;
    }
    if (session.status !== 'uploading') {
      res.status(409).json({
        error: `La sesión ya no acepta fragmentos (estado actual: ${session.status}).`,
      });
      return;
    }

    const chunkUpload = createZipDiskUpload(session.chunkSize + 1024 * 1024);
    chunkUpload.single('chunk')(req, res, (uploadErr: unknown) => {
      const uploadedPath = req.file?.path;
      if (uploadErr) {
        safeUnlink(uploadedPath);
        res.status(400).json({
          error: uploadErr instanceof Error ? uploadErr.message : String(uploadErr),
        });
        return;
      }
      if (!uploadedPath) {
        res.status(400).json({ error: 'Adjunta el fragmento binario en el campo "chunk".' });
        return;
      }

      const rawIdx = req.body?.chunkIndex ?? req.query?.chunkIndex;
      const chunkIndex = Number(rawIdx);
      if (
        !Number.isInteger(chunkIndex) ||
        chunkIndex < 0 ||
        chunkIndex >= session.totalChunks
      ) {
        safeUnlink(uploadedPath);
        res.status(400).json({
          error: `Índice de fragmento inválido (${String(rawIdx)}). Esperado entre 0 y ${session.totalChunks - 1}.`,
        });
        return;
      }

      try {
        ensureDir(session.tempDir);
        const destPart = path.join(session.tempDir, `chunk-${chunkIndex}.part`);
        if (!isInsideTempRoot(destPart, ZIP_CHUNKS_TMP_ROOT)) {
          safeUnlink(uploadedPath);
          res.status(400).json({ error: 'Ruta de fragmento fuera del directorio temporal.' });
          return;
        }
        moveFileSync(uploadedPath, destPart);
        session.receivedChunks.add(chunkIndex);
        session.updatedAt = Date.now();
        res.json({
          ok: true,
          uploadId: session.uploadId,
          chunkIndex,
          receivedCount: session.receivedChunks.size,
          totalChunks: session.totalChunks,
        });
      } catch (err: unknown) {
        safeUnlink(uploadedPath);
        res.status(500).json({
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
  });

  router.get('/workspace/projects/import-zip/:uploadId/status', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const uploadId = String(req.params.uploadId || '').trim();
    if (!isValidUploadId(uploadId)) {
      res.status(400).json({ error: 'Identificador de subida inválido.' });
      return;
    }
    const session = chunkSessions.get(uploadId);
    if (!session) {
      res.status(404).json({ error: 'Sesión de subida no encontrada o expirada.' });
      return;
    }
    if (session.ownerUid !== ownerUid) {
      res.status(403).json({ error: 'Acceso denegado a esta sesión de subida.' });
      return;
    }
    res.json(serializeChunkSession(session));
  });

  router.post('/workspace/projects/import-zip/:uploadId/complete', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const uploadId = String(req.params.uploadId || '').trim();
    if (!isValidUploadId(uploadId)) {
      res.status(400).json({ error: 'Identificador de subida inválido.' });
      return;
    }
    const session = chunkSessions.get(uploadId);
    if (!session) {
      res.status(404).json({ error: 'Sesión de subida no encontrada o expirada.' });
      return;
    }
    if (session.ownerUid !== ownerUid) {
      res.status(403).json({ error: 'Acceso denegado a esta sesión de subida.' });
      return;
    }

    if (
      session.status === 'assembling' ||
      session.status === 'extracting' ||
      session.status === 'completed'
    ) {
      res.status(session.status === 'completed' ? 200 : 202).json(serializeChunkSession(session));
      return;
    }

    if (session.status !== 'uploading') {
      res.status(409).json({
        error: `No se puede completar una subida en estado "${session.status}".`,
      });
      return;
    }

    const missingChunks: number[] = [];
    for (let i = 0; i < session.totalChunks; i += 1) {
      if (!session.receivedChunks.has(i)) missingChunks.push(i);
    }
    if (missingChunks.length > 0) {
      res.status(400).json({
        error: `Faltan ${missingChunks.length} fragmento(s) antes de completar la importación.`,
        missingChunks,
      });
      return;
    }

    session.status = 'assembling';
    session.updatedAt = Date.now();
    session.abortController = new AbortController();

    void (async () => {
      try {
        if (!isInsideTempRoot(session.assembledPath, ZIP_CHUNKS_TMP_ROOT)) {
          throw new Error('Ruta temporal inválida al ensamblar el archivo ZIP.');
        }

        const outStream = fs.createWriteStream(session.assembledPath);
        let assemblySucceeded = false;
        try {
          for (let i = 0; i < session.totalChunks; i += 1) {
            if (session.abortController?.signal.aborted) {
              throw new Error('Importación ZIP cancelada por el usuario.');
            }
            const partPath = path.join(session.tempDir, `chunk-${i}.part`);
            if (!fs.existsSync(partPath)) {
              throw new Error(`Falta el fragmento ${i} durante el ensamblaje.`);
            }
            await appendFileToWriteStream(partPath, outStream, session.abortController?.signal);
            safeUnlink(partPath);
          }
          assemblySucceeded = true;
        } finally {
          if (assemblySucceeded) {
            await new Promise<void>((resolve, reject) => {
              outStream.end((endErr?: Error | null) => {
                if (endErr) reject(endErr);
                else resolve();
              });
            });
          } else if (!outStream.destroyed) {
            outStream.destroy();
          }
        }

        session.status = 'extracting';
        session.updatedAt = Date.now();

        const { project, report } = await workspace.importProjectZipFromFile(
          session.assembledPath,
          session.options.name,
          {
            description: session.options.description,
            projectType: session.options.projectType,
            skipUnsafeEntries: session.options.skipUnsafeEntries,
            includeIgnoredDirs: session.options.includeIgnoredDirs,
            preserveRootFolder: session.options.preserveRootFolder,
            signal: session.abortController?.signal,
            onProgress: (progress) => {
              session.progress = progress;
              session.updatedAt = Date.now();
            },
          },
          session.ownerUid
        );

        syncActiveSettings(workspace, studioStore, session.ownerUid);
        session.project = project;
        session.report = report;
        session.status = 'completed';
        session.updatedAt = Date.now();
      } catch (err: unknown) {
        if (session.abortController?.signal.aborted) {
          session.status = 'cancelled';
          session.error = 'Importación ZIP cancelada por el usuario.';
        } else {
          session.status = 'failed';
          session.error = err instanceof Error ? err.message : String(err);
        }
        session.updatedAt = Date.now();
      } finally {
        if (isInsideTempRoot(session.tempDir, ZIP_CHUNKS_TMP_ROOT)) {
          safeRmDir(session.tempDir);
        }
      }
    })();

    res.status(202).json(serializeChunkSession(session));
  });

  router.delete('/workspace/projects/import-zip/:uploadId', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const uploadId = String(req.params.uploadId || '').trim();
    if (!isValidUploadId(uploadId)) {
      res.status(400).json({ error: 'Identificador de subida inválido.' });
      return;
    }
    const session = chunkSessions.get(uploadId);
    if (!session) {
      res.status(404).json({ error: 'Sesión de subida no encontrada o expirada.' });
      return;
    }
    if (session.ownerUid !== ownerUid) {
      res.status(403).json({ error: 'Acceso denegado a esta sesión de subida.' });
      return;
    }

    session.status = 'cancelled';
    session.error = 'Importación ZIP cancelada por el usuario.';
    session.updatedAt = Date.now();
    session.abortController?.abort();
    if (isInsideTempRoot(session.tempDir, ZIP_CHUNKS_TMP_ROOT)) {
      safeRmDir(session.tempDir);
    }
    chunkSessions.delete(uploadId);
    res.json({ ok: true, cancelled: true, uploadId });
  });

  router.post('/workspace/projects/import-zip', (req, res) => {
    const limits = getZipImportLimits();
    const zipUpload = createZipDiskUpload(limits.maxUploadBytes);
    zipUpload.single('file')(req, res, async (uploadErr: unknown) => {
      const uploadedPath = req.file?.path;
      if (uploadErr) {
        safeUnlink(uploadedPath);
        res.status(400).json({
          error:
            uploadErr instanceof Error ? uploadErr.message : String(uploadErr),
        });
        return;
      }
      const ownerUid = resolveOwnerUid(req);
      if (!uploadedPath) {
        res.status(400).json({ error: 'Adjunta un archivo ZIP válido.' });
        return;
      }
      try {
        const { project, report } = await workspace.importProjectZipFromFile(
          uploadedPath,
          typeof req.body?.name === 'string' ? req.body.name : undefined,
          {
            description:
              typeof req.body?.description === 'string'
                ? req.body.description
                : undefined,
            projectType:
              typeof req.body?.projectType === 'string'
                ? (req.body.projectType as ProjectType)
                : undefined,
            skipUnsafeEntries: parseBoolFlag(req.body?.skipUnsafeEntries),
            includeIgnoredDirs: parseBoolFlag(req.body?.includeIgnoredDirs),
            preserveRootFolder: parseBoolFlag(req.body?.preserveRootFolder),
          },
          ownerUid
        );
        const { activePath, activeProjectId } = syncActiveSettings(
          workspace,
          studioStore,
          ownerUid
        );
        res.json({
          project,
          report,
          activePath,
          activeProjectId,
          projects: workspace.listProjects(ownerUid),
          projectRecords: workspace.listProjectRecords(ownerUid, {
            includeArchived: true,
          }),
          files: workspace.listFiles('', project.path, getProjectListMaxFiles(), ownerUid),
        });
      } catch (err: unknown) {
        sendProjectError(res, err);
      } finally {
        safeUnlink(uploadedPath);
      }
    });
  });

  router.post('/workspace/projects/:projectId/recover-from-zip', (req, res) => {
    const limits = getZipImportLimits();
    const zipUpload = createZipDiskUpload(limits.maxUploadBytes);
    zipUpload.single('file')(req, res, async (uploadErr: unknown) => {
      const uploadedPath = req.file?.path;
      if (uploadErr) {
        safeUnlink(uploadedPath);
        res.status(400).json({
          error: uploadErr instanceof Error ? uploadErr.message : String(uploadErr),
        });
        return;
      }
      const ownerUid = resolveOwnerUid(req);
      if (!uploadedPath) {
        res.status(400).json({ error: 'Adjunta un archivo ZIP válido.' });
        return;
      }
      try {
        const targetProjectId = String(req.params.projectId || '').trim();
        let techStack: string[] | undefined;
        if (typeof req.body?.techStack === 'string' && req.body.techStack.trim()) {
          try {
            const parsed = JSON.parse(req.body.techStack);
            if (Array.isArray(parsed)) {
              techStack = parsed.map((v) => String(v).trim()).filter(Boolean).slice(0, 20);
            }
          } catch {
            techStack = req.body.techStack
              .split(',')
              .map((v: string) => v.trim())
              .filter(Boolean)
              .slice(0, 20);
          }
        }
        const { project, recoveryReport } = await workspace.recoverProjectFromZipFile(
          targetProjectId,
          uploadedPath,
          {
            name: typeof req.body?.name === 'string' ? req.body.name : undefined,
            description:
              typeof req.body?.description === 'string' ? req.body.description : undefined,
            goal: typeof req.body?.goal === 'string' ? req.body.goal : undefined,
            projectType:
              typeof req.body?.projectType === 'string'
                ? (req.body.projectType as ProjectType)
                : undefined,
            techStack,
            allowOverwriteNewer: parseBoolFlag(req.body?.allowOverwriteNewer),
            skipUnsafeEntries:
              req.body?.skipUnsafeEntries !== undefined
                ? parseBoolFlag(req.body?.skipUnsafeEntries)
                : true,
            includeIgnoredDirs: parseBoolFlag(req.body?.includeIgnoredDirs),
            preserveRootFolder: parseBoolFlag(req.body?.preserveRootFolder),
            zipFilename: req.file?.originalname || 'respaldo.zip',
          },
          ownerUid
        );
        studioStore?.updateSettings(
          {
            lastActiveProjectId: project.projectId,
            lastActiveProjectPath: project.path,
          },
          ownerUid
        );
        res.json({
          project,
          recoveryReport,
          activePath: project.path,
          activeProjectId: project.projectId,
          projects: workspace.listProjects(ownerUid),
          projectRecords: workspace.listProjectRecords(ownerUid, {
            includeArchived: true,
            includeTrashed: true,
          }),
          files: workspace.listFiles('', project.path, getProjectListMaxFiles(), ownerUid),
          operations: workspace.listOperations(50, ownerUid),
        });
      } catch (err: unknown) {
        sendProjectError(res, err);
      } finally {
        safeUnlink(uploadedPath);
      }
    });
  });

  router.get('/workspace/projects/:projectId/versions', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      res.json({
        versions: workspace.listProjectVersions(req.params.projectId, ownerUid),
      });
    } catch (err: unknown) {
      sendProjectError(res, err);
    }
  });

  router.post('/workspace/projects/:projectId/versions', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const snapshot = workspace.createProjectVersionSnapshot(
        req.params.projectId,
        {
          label: typeof req.body?.label === 'string' ? req.body.label : undefined,
          summary: typeof req.body?.summary === 'string' ? req.body.summary : undefined,
          actorName: 'Usuario',
          trigger: 'manual',
        },
        ownerUid
      );
      res.json({
        snapshot,
        versions: workspace.listProjectVersions(req.params.projectId, ownerUid),
      });
    } catch (err: unknown) {
      sendProjectError(res, err);
    }
  });

  router.get('/workspace/projects/:projectId/versions/diff', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const from = String(req.query.from || '').trim();
      const to = String(req.query.to || '').trim();
      if (!from || !to) {
        res.status(400).json({ error: 'Indica las versiones "from" y "to".' });
        return;
      }
      const diffs = workspace.diffProjectVersions(
        req.params.projectId,
        from,
        to,
        ownerUid
      );
      res.json({ diffs });
    } catch (err: unknown) {
      sendProjectError(res, err);
    }
  });

  router.post('/workspace/projects/:projectId/rollback', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(projectRollbackSchema, req.body || {});
      const result = workspace.rollbackToVersion(
        req.params.projectId,
        parsed.versionId,
        ownerUid
      );
      res.json({
        ...result,
        versions: workspace.listProjectVersions(req.params.projectId, ownerUid),
        files: workspace.listFiles('', undefined, getProjectListMaxFiles(), ownerUid),
        operations: workspace.listOperations(50, ownerUid),
      });
    } catch (err: unknown) {
      sendProjectError(res, err);
    }
  });

  router.get('/workspace/projects/:projectId/activity', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      res.json({
        summary: workspace.getProjectActivitySummary(req.params.projectId, ownerUid),
      });
    } catch (err: unknown) {
      sendProjectError(res, err);
    }
  });

  router.post('/workspace/projects/authorize', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const { folderPath, sandboxName } = parseWithSchema(
        workspaceAuthorizeSchema,
        req.body || {}
      );
      const active = sandboxName
        ? workspace.createSandboxProject(sandboxName, ownerUid)
        : workspace.authorizeProject(folderPath || '', ownerUid);
      const activeRec = workspace.getProjectRecord(active, ownerUid);
      if (activeRec) {
        studioStore?.updateSettings(
          {
            lastActiveProjectId: activeRec.projectId,
            lastActiveProjectPath: activeRec.path,
          },
          ownerUid
        );
      }
      res.json({
        activePath: active,
        activeProjectId: activeRec?.projectId,
        projects: workspace.listProjects(ownerUid),
        projectRecords: workspace.listProjectRecords(ownerUid, { includeArchived: true }),
        files: workspace.listFiles('', active, getProjectListMaxFiles(), ownerUid),
        operations: workspace.listOperations(50, ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/workspace/projects/remove', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const idOrPath =
      typeof req.body?.projectId === 'string' && req.body.projectId.trim()
        ? req.body.projectId.trim()
        : String(req.body?.folderPath || '');
    const active = workspace.removeProject(idOrPath, ownerUid);
    const { activeProjectId } = syncActiveSettings(workspace, studioStore, ownerUid);
    res.json({
      activePath: active,
      activeProjectId,
      projects: workspace.listProjects(ownerUid),
      projectRecords: workspace.listProjectRecords(ownerUid, {
        includeArchived: true,
        includeTrashed: true,
      }),
      files: active ? workspace.listFiles('', active, getProjectListMaxFiles(), ownerUid) : [],
      operations: workspace.listOperations(50, ownerUid),
    });
  });

  router.post('/workspace/file/create', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(workspaceFileCreateSchema, req.body || {});
      const expectedDigest = hashPayload({
        path: parsed.path,
        content: parsed.content,
      });
      if (
        !verifyApprovalToken(
          parsed.approvalToken,
          'workspace_file_create',
          expectedDigest
        )
      ) {
        res.status(403).json({
          error: 'Aprobación de servidor inválida o expirada para crear archivo.',
        });
        return;
      }
      workspace.createFile(parsed.path, parsed.content, true, undefined, undefined, ownerUid);
      const activeRec = workspace.getProjectRecord('', ownerUid);
      if (activeRec) {
        workspace.createProjectVersionSnapshot(
          activeRec.projectId,
          {
            label: `Archivo creado: ${parsed.path}`,
            summary: `Archivo creado: ${parsed.path}`,
            actorName: 'Usuario',
            trigger: 'file_edit',
          },
          ownerUid
        );
      }
      res.json({
        ok: true,
        files: workspace.listFiles('', undefined, getProjectListMaxFiles(), ownerUid),
        operations: workspace.listOperations(50, ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/workspace/file/save', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(workspaceFileSaveSchema, req.body || {});
      const expectedDigest = hashPayload({
        path: parsed.path,
        content: parsed.content,
      });
      if (
        !verifyApprovalToken(
          parsed.approvalToken,
          'workspace_file_save',
          expectedDigest
        )
      ) {
        res.status(403).json({
          error: 'Aprobación de servidor inválida o expirada para guardar archivo.',
        });
        return;
      }
      const result = workspace.saveFile(
        parsed.path,
        parsed.content,
        true,
        undefined,
        undefined,
        ownerUid
      );
      const activeRec = workspace.getProjectRecord('', ownerUid);
      if (activeRec) {
        workspace.createProjectVersionSnapshot(
          activeRec.projectId,
          {
            label: `Editado: ${parsed.path}`,
            summary: `Modificación de archivo ${parsed.path}`,
            actorName: 'Usuario',
            trigger: 'file_edit',
          },
          ownerUid
        );
      }
      res.json({
        ...result,
        files: workspace.listFiles('', undefined, getProjectListMaxFiles(), ownerUid),
        operations: workspace.listOperations(50, ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.get('/backups', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const qProjectId = typeof req.query.projectId === 'string' ? req.query.projectId.trim() : '';
      const qProjectPath = typeof req.query.projectPath === 'string' ? req.query.projectPath.trim() : '';
      const rawKind = typeof req.query.kind === 'string' ? req.query.kind.trim() : 'all';
      const kindFilter: 'all' | 'deleted' | 'edit' | 'safety' =
        rawKind === 'deleted' || rawKind === 'edit' || rawKind === 'safety' ? rawKind : 'all';
      let targetPath: string | undefined = undefined;
      if (qProjectId) {
        const rec = workspace.getProjectRecord(qProjectId, ownerUid);
        if (!rec) {
          res.status(404).json({ error: 'Proyecto no encontrado.', backups: [] });
          return;
        }
        targetPath = rec.path;
      } else if (qProjectPath) {
        targetPath = qProjectPath;
      }
      const backups = workspace.listBackups(
        targetPath,
        kindFilter === 'safety' || req.query.includeSafety === 'true',
        ownerUid,
        kindFilter
      );
      res.json({ backups, totalCount: backups.length });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/backups/restore', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(backupRestoreSchema, req.body || {});
      const expectedDigest = hashPayload({ backupId: parsed.backupId });
      if (
        !verifyApprovalToken(
          parsed.approvalToken,
          'backup_restore',
          expectedDigest
        )
      ) {
        res.status(403).json({
          error: 'Aprobación de servidor inválida o expirada para restaurar backup.',
        });
        return;
      }
      let targetPath: string | undefined = undefined;
      if (parsed.projectId) {
        const rec = workspace.getProjectRecord(parsed.projectId, ownerUid);
        if (!rec) {
          res.status(404).json({ error: 'Proyecto no encontrado.' });
          return;
        }
        targetPath = rec.path;
      } else if (parsed.projectPath) {
        targetPath = parsed.projectPath;
      }
      const result = workspace.restoreBackup(parsed.backupId, true, targetPath, ownerUid);
      res.json({
        ...result,
        backups: workspace.listBackups(targetPath, false, ownerUid),
        files: workspace.listFiles('', targetPath, getProjectListMaxFiles(), ownerUid),
        operations: workspace.listOperations(50, ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/backups/restore-bulk', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(backupsBulkRestoreSchema, req.body || {});
      const expectedDigest = hashPayload({ backupIds: parsed.backupIds });
      if (
        !verifyApprovalToken(
          parsed.approvalToken,
          'backup_restore',
          expectedDigest
        )
      ) {
        res.status(403).json({
          error: 'Aprobación de servidor inválida o expirada para restauración masiva.',
        });
        return;
      }
      let targetPath: string | undefined = undefined;
      if (parsed.projectId) {
        const rec = workspace.getProjectRecord(parsed.projectId, ownerUid);
        if (!rec) {
          res.status(404).json({ error: 'Proyecto no encontrado.' });
          return;
        }
        targetPath = rec.path;
      } else if (parsed.projectPath) {
        targetPath = parsed.projectPath;
      }
      const result = workspace.restoreBackupsBulk(parsed.backupIds, true, targetPath, ownerUid);
      res.json({
        ...result,
        backups: workspace.listBackups(targetPath, false, ownerUid),
        files: workspace.listFiles('', targetPath, getProjectListMaxFiles(), ownerUid),
        operations: workspace.listOperations(50, ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  return router;
}
