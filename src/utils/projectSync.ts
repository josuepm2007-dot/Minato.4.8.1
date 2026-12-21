import type { ProjectRecord } from '../types.ts';

export interface PendingProjectQueueEntry {
  kind: 'project_upsert' | 'project_delete';
  projectId: string;
  key: string;
  attempts: number;
  lastError?: string;
  updatedAt?: string;
  project?: ProjectRecord;
}

export interface MergeProjectsOptions {
  localRecords: ProjectRecord[];
  remoteRecords: ProjectRecord[];
  remoteAvailable: boolean;
  pendingOps?: PendingProjectQueueEntry[];
  ownerUid?: string | null;
}

function parseMs(iso?: string | null): number {
  if (!iso) return NaN;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : NaN;
}

function pickNewer(
  local: ProjectRecord,
  remote: ProjectRecord,
  hasPendingUpsert: boolean
): ProjectRecord {
  const localMs = parseMs(local.updatedAt || local.lastSavedAt || local.createdAt);
  const remoteMs = parseMs(remote.updatedAt || remote.lastSavedAt || remote.createdAt);

  // Never let a stale remote snapshot overwrite a newer local pending mutation
  if (hasPendingUpsert) {
    return {
      ...remote,
      ...local,
      path: local.path || remote.path || '',
      versionCount: Math.max(local.versionCount || 0, remote.versionCount || 0),
    };
  }

  // If local was explicitly trashed more recently or matches, keep local trash state;
  // otherwise prefer whichever record has a strictly newer timestamp.
  const remoteWins =
    Number.isFinite(remoteMs) && (!Number.isFinite(localMs) || remoteMs > localMs);
  const equalWithRemote =
    Number.isFinite(remoteMs) && Number.isFinite(localMs) && remoteMs === localMs;

  if (remoteWins) {
    return {
      ...local,
      ...remote,
      // Keep local filesystem path when the project lives on this machine
      path: local.path || remote.path || '',
      versionCount: Math.max(local.versionCount || 0, remote.versionCount || 0),
      errorCount: Math.max(local.errorCount || 0, remote.errorCount || 0),
      // Keep local trash state if remote hasn't been updated since deletion
      deletedAt: remote.deletedAt !== undefined ? remote.deletedAt : local.deletedAt,
    };
  }

  if (equalWithRemote) {
    return {
      ...remote,
      ...local,
      path: local.path || remote.path || '',
      customInstructions: local.customInstructions || remote.customInstructions || '',
      versionCount: Math.max(local.versionCount || 0, remote.versionCount || 0),
      errorCount: Math.max(local.errorCount || 0, remote.errorCount || 0),
    };
  }

  return {
    ...remote,
    ...local,
    path: local.path || remote.path || '',
    versionCount: Math.max(local.versionCount || 0, remote.versionCount || 0),
    errorCount: Math.max(local.errorCount || 0, remote.errorCount || 0),
  };
}

/**
 * Combina proyectos del Workspace local y de Firestore usando exclusivamente `projectId`
 * como identificador estable, respetando aislamiento por UID y operaciones pendientes.
 */
export function mergeProjectRecords(options: MergeProjectsOptions): ProjectRecord[] {
  const {
    localRecords,
    remoteRecords,
    remoteAvailable,
    pendingOps = [],
    ownerUid,
  } = options;

  const cleanUid = ownerUid && ownerUid !== 'local' ? ownerUid : null;
  const pendingDeleteMap = new Map<string, PendingProjectQueueEntry>();
  const pendingUpsertMap = new Map<string, PendingProjectQueueEntry>();

  for (const op of pendingOps) {
    if (!op.projectId) continue;
    if (op.kind === 'project_delete') {
      pendingDeleteMap.set(op.projectId, op);
    } else if (op.kind === 'project_upsert') {
      pendingUpsertMap.set(op.projectId, op);
    }
  }

  const localById = new Map<string, ProjectRecord>();
  for (const rec of localRecords) {
    if (!rec?.projectId) continue;
    if (cleanUid && rec.ownerUid && rec.ownerUid !== 'local' && rec.ownerUid !== cleanUid) {
      continue;
    }
    localById.set(rec.projectId, rec);
  }

  const remoteById = new Map<string, ProjectRecord>();
  for (const rec of remoteRecords) {
    if (!rec?.projectId) continue;
    if (cleanUid && rec.ownerUid && rec.ownerUid !== cleanUid) {
      continue;
    }
    remoteById.set(rec.projectId, rec);
  }

  const allIds = new Set<string>([...localById.keys(), ...remoteById.keys()]);
  const merged: ProjectRecord[] = [];

  for (const projectId of allIds) {
    const local = localById.get(projectId);
    const remote = remoteById.get(projectId);
    const pendingDelete = pendingDeleteMap.get(projectId);
    const pendingUpsert = pendingUpsertMap.get(projectId);

    // Tombstone: si hay un borrado pendiente en Firestore, no resucitar el proyecto en la UI
    if (pendingDelete) {
      continue;
    }

    if (local && remote) {
      const base = pickNewer(local, remote, Boolean(pendingUpsert));
      const hasError = Boolean(pendingUpsert?.lastError);
      const isConflict = hasError && String(pendingUpsert?.lastError || '').startsWith('CONFLICT:');
      const localAvailable = local.localExists !== false && Boolean(local.path);
      const localOutcome = local.recoveryOutcome;
      const recoveryState: ProjectRecord['recoveryState'] = isConflict
        ? 'conflict'
        : hasError
          ? 'error'
          : pendingUpsert
            ? 'pending_sync'
            : !localAvailable
              ? 'missing_files'
              : localOutcome === 'pending_source_import' || localOutcome === 'metadata_only'
                ? 'needs_local_recovery'
                : localOutcome === 'partial'
                  ? 'conflict'
                  : local.recoveryState || 'healthy';
      merged.push({
        ...base,
        projectId,
        ownerUid: cleanUid || base.ownerUid || 'local',
        localExists: localAvailable,
        remoteExists: true,
        fileCount: local.fileCount ?? base.fileCount,
        folderCount: local.folderCount ?? base.folderCount,
        deletedBackupCount: local.deletedBackupCount ?? base.deletedBackupCount,
        recoveryOutcome: local.recoveryOutcome ?? base.recoveryOutcome,
        recoverySourceKind: local.recoverySourceKind ?? base.recoverySourceKind,
        recoveryReport: local.recoveryReport ?? base.recoveryReport,
        remoteUpdatedAt: remote.updatedAt || remote.lastSavedAt || remote.createdAt,
        storageLocation: 'local_and_firebase',
        recoveryState,
        syncSource: 'synced',
        syncStatus: isConflict
          ? 'conflict'
          : hasError
            ? 'error'
            : pendingUpsert
              ? 'pending'
              : 'synced',
        pendingSyncAction: pendingUpsert ? 'upsert' : null,
        lastSyncError: pendingUpsert?.lastError,
      });
      continue;
    }

    if (local) {
      const hasError = Boolean(pendingUpsert?.lastError);
      const isConflict = hasError && String(pendingUpsert?.lastError || '').startsWith('CONFLICT:');
      const localAvailable = local.localExists !== false && Boolean(local.path);
      const localOutcome = local.recoveryOutcome;
      const recoveryState: ProjectRecord['recoveryState'] = isConflict
        ? 'conflict'
        : hasError
          ? 'error'
          : pendingUpsert
            ? 'pending_sync'
            : !localAvailable
              ? 'missing_files'
              : localOutcome === 'pending_source_import' || localOutcome === 'metadata_only'
                ? 'needs_local_recovery'
                : localOutcome === 'partial'
                  ? 'conflict'
                  : local.recoveryState || 'healthy';
      merged.push({
        ...local,
        projectId,
        ownerUid: cleanUid || local.ownerUid || 'local',
        localExists: localAvailable,
        remoteExists: false,
        storageLocation: 'local',
        recoveryState,
        syncSource: 'local',
        syncStatus: isConflict
          ? 'conflict'
          : hasError
            ? 'error'
            : pendingUpsert
              ? 'pending'
              : 'local_only',
        pendingSyncAction: pendingUpsert ? 'upsert' : null,
        lastSyncError: pendingUpsert?.lastError,
      });
      continue;
    }

    if (remote && (remoteAvailable || cleanUid)) {
      const hasError = Boolean(pendingUpsert?.lastError);
      merged.push({
        ...remote,
        projectId,
        ownerUid: cleanUid || remote.ownerUid,
        // Remote-only projects do not have verified local files on this backend instance
        localExists: false,
        remoteExists: true,
        fileCount: 0,
        folderCount: 0,
        deletedBackupCount: 0,
        remoteUpdatedAt: remote.updatedAt || remote.lastSavedAt || remote.createdAt,
        storageLocation: 'firebase',
        recoveryState: hasError ? 'error' : 'needs_local_recovery',
        recoveryOutcome: 'pending_source_import',
        recoverySourceKind: 'metadata_only',
        syncSource: 'firestore',
        syncStatus: hasError ? 'error' : pendingUpsert ? 'pending' : 'remote_only',
        pendingSyncAction: pendingUpsert ? 'upsert' : null,
        lastSyncError: pendingUpsert?.lastError,
      });
    }
  }

  return merged.sort((a, b) => {
    const tA = parseMs(a.updatedAt || a.lastActivityAt || a.createdAt);
    const tB = parseMs(b.updatedAt || b.lastActivityAt || b.createdAt);
    if (Number.isFinite(tA) && Number.isFinite(tB) && tA !== tB) return tB - tA;
    return (a.name || '').localeCompare(b.name || '');
  });
}

/**
 * Normaliza la lista de operaciones pendientes del `persistenceSyncManager` para proyectos.
 */
export function extractPendingProjectOps(
  queue: Array<{
    key: string;
    attempts?: number;
    retryCount?: number;
    lastError?: string | null;
    lastAttemptError?: string | null;
    createdAt?: string;
    enqueuedAt?: string;
    payload: Record<string, unknown>;
  }>
): PendingProjectQueueEntry[] {
  const result: PendingProjectQueueEntry[] = [];
  for (const item of queue) {
    const kind = String(item.payload.kind || '');
    const proj = item.payload.project as ProjectRecord | undefined;
    const pid =
      kind === 'project_upsert'
        ? proj?.projectId
        : kind === 'project_delete'
          ? String(item.payload.projectId || '')
          : '';
    if (!pid) continue;
    if (kind === 'project_upsert' && proj) {
      result.push({
        kind: 'project_upsert',
        projectId: pid,
        key: item.key,
        attempts: item.retryCount ?? item.attempts ?? 0,
        lastError: item.lastAttemptError ?? item.lastError ?? undefined,
        updatedAt: item.enqueuedAt ?? item.createdAt,
        project: proj,
      });
    } else if (kind === 'project_delete') {
      result.push({
        kind: 'project_delete',
        projectId: pid,
        key: item.key,
        attempts: item.retryCount ?? item.attempts ?? 0,
        lastError: item.lastAttemptError ?? item.lastError ?? undefined,
        updatedAt: item.enqueuedAt ?? item.createdAt,
      });
    }
  }
  return result;
}
