import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets, sanitizeForExport } from './cryptoVault.ts';
import { resolveStudioDataRoot } from './studioStore.ts';
import type {
  ErrorVaultExportFormat,
  ErrorVaultFilterQuery,
  ErrorVaultRecord,
  ErrorVaultSeverity,
  ErrorVaultStatus,
  ErrorVaultSummary,
  ErrorVaultValidationSnapshot,
} from './types.ts';

const MAX_VAULT_RECORDS = 1200;

const VALID_STATUSES: ErrorVaultStatus[] = [
  'pending',
  'diagnosing',
  'repairing',
  'verifying',
  'resolved',
  'escalated',
];

const VALID_SEVERITIES: ErrorVaultSeverity[] = ['warning', 'error', 'critical'];

function syncDirectoryBestEffort(dir: string): void {
  try {
    const dirFd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  } catch {
    // Some virtual filesystems do not support fsync on directories
  }
}

function writeFileFsyncAtomic(targetPath: string, payload: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, 'w', 0o600);
    fs.writeFileSync(fd, payload, 'utf-8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, targetPath);
    syncDirectoryBestEffort(dir);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup error
    }
    throw err;
  }
}

function tryReadValidatedRecords(filePath: string): {
  ok: boolean;
  records: ErrorVaultRecord[];
  malformedCount: number;
  error?: string;
} {
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return {
        ok: false,
        records: [],
        malformedCount: 0,
        error: 'El archivo del vault no contiene un arreglo JSON válido.',
      };
    }
    const valid: ErrorVaultRecord[] = [];
    let malformedCount = 0;
    for (const item of parsed) {
      if (!isValidVaultRecord(item)) {
        malformedCount += 1;
        continue;
      }
      valid.push(normalizeLoadedRecord(item));
    }
    return { ok: true, records: valid, malformedCount };
  } catch (err) {
    return {
      ok: false,
      records: [],
      malformedCount: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function isValidVaultRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.id === 'string' &&
    r.id.trim().length > 0 &&
    typeof r.ownerUid === 'string' &&
    r.ownerUid.trim().length > 0 &&
    typeof r.technicalMessage === 'string' &&
    r.technicalMessage.trim().length > 0 &&
    typeof r.timestamp === 'string' &&
    !Number.isNaN(Date.parse(r.timestamp))
  );
}

function normalizeLoadedRecord(raw: Record<string, unknown>): ErrorVaultRecord {
  const status: ErrorVaultStatus = VALID_STATUSES.includes(raw.status as ErrorVaultStatus)
    ? (raw.status as ErrorVaultStatus)
    : 'pending';
  const severity: ErrorVaultSeverity = VALID_SEVERITIES.includes(raw.severity as ErrorVaultSeverity)
    ? (raw.severity as ErrorVaultSeverity)
    : 'error';
  const ts = String(raw.timestamp);
  const updatedAt =
    typeof raw.updatedAt === 'string' && !Number.isNaN(Date.parse(raw.updatedAt))
      ? raw.updatedAt
      : ts;
  const vr =
    raw.validationResults && typeof raw.validationResults === 'object'
      ? (raw.validationResults as ErrorVaultValidationSnapshot)
      : {};
  return {
    id: String(raw.id).trim(),
    ownerUid: String(raw.ownerUid).trim(),
    timestamp: ts,
    updatedAt,
    project: String(raw.project || 'general').trim() || 'general',
    runId: String(raw.runId || '-').trim() || '-',
    agent: String(raw.agent || 'Supervisor').trim() || 'Supervisor',
    provider: String(raw.provider || '-').trim() || '-',
    model: String(raw.model || '-').trim() || '-',
    errorType: String(raw.errorType || 'runtime_error').trim() || 'runtime_error',
    severity,
    affectedFileOrComponent: String(raw.affectedFileOrComponent || 'system').trim() || 'system',
    technicalMessage: String(raw.technicalMessage),
    probableCause: String(raw.probableCause || 'Pendiente de análisis'),
    diagnosis: String(raw.diagnosis || ''),
    solutionAppliedOrProposed: String(raw.solutionAppliedOrProposed || ''),
    retryCount: Math.max(0, Math.floor(Number(raw.retryCount) || 0)),
    validationResults: {
      typecheck: vr.typecheck || 'N/A',
      lint: vr.lint || 'N/A',
      tests: vr.tests || 'N/A',
      build: vr.build || 'N/A',
      liveStudio: vr.liveStudio || 'N/A',
      notes: vr.notes || '',
    },
    status,
    nonReproducible: Boolean(raw.nonReproducible),
    unresolvedDetails: String(raw.unresolvedDetails || ''),
    contextSummary: String(raw.contextSummary || ''),
    ...(typeof raw.sourceIncidentId === 'string' && raw.sourceIncidentId.trim()
      ? { sourceIncidentId: raw.sourceIncidentId.trim() }
      : {}),
  };
}

function atomicWriteJsonWithBackup(targetPath: string, backupPath: string, data: unknown): void {
  const payload = JSON.stringify(data, null, 2);
  // Rotate existing file into .bak ONLY if it is currently valid JSON
  if (fs.existsSync(targetPath)) {
    const existing = tryReadValidatedRecords(targetPath);
    if (existing.ok) {
      try {
        writeFileFsyncAtomic(backupPath, fs.readFileSync(targetPath, 'utf-8'));
      } catch {
        // Never abort the main atomic write if backup refresh fails
      }
    }
  }
  writeFileFsyncAtomic(targetPath, payload);
}

function preserveCorruptFile(targetPath: string): string | null {
  try {
    if (!fs.existsSync(targetPath)) return null;
    const corruptPath = `${targetPath}.corrupt-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
    fs.copyFileSync(targetPath, corruptPath);
    return corruptPath;
  } catch {
    return null;
  }
}

function normalizeStrictOwner(raw: string | undefined | null): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/[\r\n\0]/g, '').slice(0, 128);
}

function mergeRecordSets(
  primary: ErrorVaultRecord[],
  secondary: ErrorVaultRecord[]
): ErrorVaultRecord[] {
  const byId = new Map<string, ErrorVaultRecord>();
  const upsert = (rec: ErrorVaultRecord) => {
    const prev = byId.get(rec.id);
    if (!prev) {
      byId.set(rec.id, rec);
      return;
    }
    const prevMs = Date.parse(prev.updatedAt || prev.timestamp) || 0;
    const nextMs = Date.parse(rec.updatedAt || rec.timestamp) || 0;
    if (nextMs >= prevMs) {
      byId.set(rec.id, rec);
    }
  };
  for (const rec of secondary) upsert(rec);
  for (const rec of primary) upsert(rec);
  return Array.from(byId.values()).sort((a, b) => {
    const diff = b.timestamp.localeCompare(a.timestamp);
    return diff !== 0 ? diff : b.id.localeCompare(a.id);
  });
}

function sortAndRotateRecords(records: ErrorVaultRecord[]): ErrorVaultRecord[] {
  const sorted = [...records].sort((a, b) => {
    const diff = b.timestamp.localeCompare(a.timestamp);
    return diff !== 0 ? diff : b.id.localeCompare(a.id);
  });
  if (sorted.length <= MAX_VAULT_RECORDS) {
    return sorted;
  }
  const unresolved = sorted.filter((r) => r.status !== 'resolved');
  const resolved = sorted.filter((r) => r.status === 'resolved');
  const allowedResolved = Math.max(0, MAX_VAULT_RECORDS - unresolved.length);
  return [...unresolved, ...resolved.slice(0, allowedResolved)].sort((a, b) => {
    const diff = b.timestamp.localeCompare(a.timestamp);
    return diff !== 0 ? diff : b.id.localeCompare(a.id);
  });
}

/**
 * Extended secret sanitization for Error Intelligence Vault records & exported reports.
 * Never allows API keys, bearer tokens, cookies, passphrases, recovery codes, or raw credentials.
 */
export function sanitizeVaultText(raw: string | undefined | null): string {
  const base = redactSecrets(String(raw || ''));
  return base
    .replace(/\b(set-cookie|cookie)\s*:\s*[^\r\n]+/gi, '$1: [REDACTED]')
    .replace(/\b(minato_boot|minato_session|minato_csrf)=[^;\s"']+/gi, '$1=[REDACTED]')
    .replace(/\b(x-csrf-token)\s*:\s*[^\s"'\r\n]+/gi, '$1: [REDACTED]')
    .replace(/\b(authorization)\s*:\s*(?:bearer|basic)\s+[^\s"'\r\n]+/gi, '$1: [REDACTED]')
    .replace(/\b(bearer)\s+[A-Za-z0-9._\-+/=]{12,}/gi, '$1 [REDACTED]')
    .replace(/\b(x-api-key|api[_-]?key|secret|password|passphrase|recovery[_-]?code|private[_-]?key|session[_-]?token|access[_-]?token|refresh[_-]?token)\s*([:=])\s*["']?([^\s"',;\r\n]{4,})["']?/gi, '$1$2[REDACTED]')
    .replace(/\b(?:sk|pk|rk|ghp|gho|glpat|AIza)[A-Za-z0-9_\-]{12,}\b/g, '[REDACTED]')
    .replace(/\b(?:eyJ[A-Za-z0-9_\-]{10,}\.eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,})\b/g, '[REDACTED]');
}

function sanitizeRecord(record: ErrorVaultRecord): ErrorVaultRecord {
  const cleaned = sanitizeForExport(record);
  return {
    ...cleaned,
    project: sanitizeVaultText(cleaned.project),
    runId: sanitizeVaultText(cleaned.runId),
    agent: sanitizeVaultText(cleaned.agent),
    provider: sanitizeVaultText(cleaned.provider),
    model: sanitizeVaultText(cleaned.model),
    errorType: sanitizeVaultText(cleaned.errorType),
    affectedFileOrComponent: sanitizeVaultText(cleaned.affectedFileOrComponent),
    technicalMessage: sanitizeVaultText(cleaned.technicalMessage),
    probableCause: sanitizeVaultText(cleaned.probableCause),
    diagnosis: sanitizeVaultText(cleaned.diagnosis),
    solutionAppliedOrProposed: sanitizeVaultText(cleaned.solutionAppliedOrProposed),
    unresolvedDetails: sanitizeVaultText(cleaned.unresolvedDetails),
    contextSummary: sanitizeVaultText(cleaned.contextSummary),
    validationResults: {
      ...cleaned.validationResults,
      notes: cleaned.validationResults?.notes
        ? sanitizeVaultText(cleaned.validationResults.notes)
        : undefined,
    },
  };
}

export interface RecordVaultErrorInput {
  ownerUid?: string;
  sourceIncidentId?: string;
  project?: string;
  runId?: string;
  agent: string;
  provider?: string;
  model?: string;
  errorType: string;
  severity?: ErrorVaultSeverity;
  affectedFileOrComponent?: string;
  technicalMessage: string;
  probableCause?: string;
  diagnosis?: string;
  solutionAppliedOrProposed?: string;
  retryCount?: number;
  validationResults?: ErrorVaultValidationSnapshot;
  status?: ErrorVaultStatus;
  nonReproducible?: boolean;
  unresolvedDetails?: string;
  contextSummary?: string;
  timestamp?: string;
}

export interface ErrorVaultPersistenceHealth {
  filePath: string;
  backupPath: string;
  exists: boolean;
  backupExists: boolean;
  recordCount: number;
  pendingCount: number;
  resolvedCount: number;
  recoveredFromBackup: boolean;
  corruptBackupPath: string | null;
  malformedEntriesSkipped: number;
  lastWriteAt: string | null;
  lastLoadError: string | null;
}

export class ErrorIntelligenceVault {
  private readonly filePath: string;
  private readonly backupPath: string;
  private records: ErrorVaultRecord[];
  private lastKnownMtimeMs = -1;
  private lastKnownSize = -1;
  private recoveredFromBackup = false;
  private corruptBackupPath: string | null = null;
  private malformedEntriesSkipped = 0;
  private lastWriteAt: string | null = null;
  private lastLoadError: string | null = null;

  constructor(dataRoot = resolveStudioDataRoot()) {
    this.filePath = path.join(dataRoot, 'error-intelligence-vault.json');
    this.backupPath = `${this.filePath}.bak`;
    this.records = this.loadWithRecovery();
    this.captureFileSignature();
  }

  private captureFileSignature(): void {
    try {
      const stat = fs.statSync(this.filePath);
      this.lastKnownMtimeMs = stat.mtimeMs;
      this.lastKnownSize = stat.size;
    } catch {
      this.lastKnownMtimeMs = -1;
      this.lastKnownSize = -1;
    }
  }

  private loadWithRecovery(): ErrorVaultRecord[] {
    const mainExists = fs.existsSync(this.filePath);
    if (mainExists) {
      const loaded = tryReadValidatedRecords(this.filePath);
      if (loaded.ok) {
        this.malformedEntriesSkipped = loaded.malformedCount;
        this.lastLoadError = null;
        return sortAndRotateRecords(loaded.records);
      }
      // Preserve the corrupted file for inspection; never overwrite it silently.
      this.corruptBackupPath = preserveCorruptFile(this.filePath);
      this.lastLoadError = loaded.error || 'Archivo JSON corrupto';
    }

    if (fs.existsSync(this.backupPath)) {
      const fromBak = tryReadValidatedRecords(this.backupPath);
      if (fromBak.ok) {
        this.recoveredFromBackup = true;
        this.malformedEntriesSkipped = fromBak.malformedCount;
        return sortAndRotateRecords(fromBak.records);
      }
      if (!this.lastLoadError) {
        this.lastLoadError = fromBak.error || 'Respaldo .bak ilegible';
      }
    }

    return [];
  }

  /**
   * Synchronizes in-memory records with disk when another instance or process modified the file.
   * Preserves records from both sides using latest updatedAt per record id.
   */
  private syncFromDiskIfChanged(): void {
    let stat: fs.Stats | null = null;
    try {
      stat = fs.statSync(this.filePath);
    } catch {
      return;
    }
    if (stat.mtimeMs === this.lastKnownMtimeMs && stat.size === this.lastKnownSize) {
      return;
    }
    const disk = tryReadValidatedRecords(this.filePath);
    if (disk.ok) {
      this.records = sortAndRotateRecords(mergeRecordSets(disk.records, this.records));
      this.lastKnownMtimeMs = stat.mtimeMs;
      this.lastKnownSize = stat.size;
      this.malformedEntriesSkipped += disk.malformedCount;
    }
  }

  /**
   * Controlled rotation & hardened atomic write:
   * - Merges any concurrent disk updates before overwriting.
   * - Always preserves pending/diagnosing/repairing/verifying/escalated records ahead of resolved ones.
   * - Writes via fsync + .bak backup + atomic rename.
   */
  private persist(): void {
    if (fs.existsSync(this.filePath)) {
      const disk = tryReadValidatedRecords(this.filePath);
      if (disk.ok) {
        this.records = mergeRecordSets(this.records, disk.records);
      } else if (!this.corruptBackupPath) {
        // Guard against erasing a corrupt file before a forensic copy exists.
        this.corruptBackupPath = preserveCorruptFile(this.filePath);
        this.lastLoadError = disk.error || 'Archivo principal corrupto antes de escritura';
      }
    }
    this.records = sortAndRotateRecords(this.records);
    atomicWriteJsonWithBackup(this.filePath, this.backupPath, this.records);
    this.lastWriteAt = new Date().toISOString();
    this.captureFileSignature();
  }

  getPersistenceHealth(): ErrorVaultPersistenceHealth {
    this.syncFromDiskIfChanged();
    const pendingCount = this.records.filter((r) => r.status !== 'resolved').length;
    const resolvedCount = this.records.length - pendingCount;
    return {
      filePath: this.filePath,
      backupPath: this.backupPath,
      exists: fs.existsSync(this.filePath),
      backupExists: fs.existsSync(this.backupPath),
      recordCount: this.records.length,
      pendingCount,
      resolvedCount,
      recoveredFromBackup: this.recoveredFromBackup,
      corruptBackupPath: this.corruptBackupPath,
      malformedEntriesSkipped: this.malformedEntriesSkipped,
      lastWriteAt: this.lastWriteAt,
      lastLoadError: this.lastLoadError,
    };
  }

  /**
   * Records a genuine technical error only. Rejects empty messages or normal progress/info logs.
   * Deduplicates idempotently when sourceIncidentId matches for the same ownerUid.
   */
  recordError(input: RecordVaultErrorInput): ErrorVaultRecord | null {
    const cleanMsg = sanitizeVaultText(input.technicalMessage).trim();
    if (!cleanMsg) return null;

    const lowerType = String(input.errorType || '').trim().toLowerCase();
    if (
      lowerType === 'info' ||
      lowerType === 'progress' ||
      lowerType === 'success' ||
      lowerType === 'heartbeat' ||
      lowerType === 'normal_log'
    ) {
      return null;
    }

    this.syncFromDiskIfChanged();

    const now = new Date().toISOString();
    const ts = input.timestamp && !Number.isNaN(Date.parse(input.timestamp))
      ? input.timestamp
      : now;
    // Never default silently to 'local' for unowned/internal events; keep 'system' separated.
    const ownerUid = normalizeStrictOwner(input.ownerUid) || 'system';
    const sourceIncidentId =
      typeof input.sourceIncidentId === 'string' && input.sourceIncidentId.trim()
        ? input.sourceIncidentId.trim()
        : undefined;

    if (sourceIncidentId) {
      const existingIdx = this.records.findIndex(
        (r) => r.ownerUid === ownerUid && r.sourceIncidentId === sourceIncidentId
      );
      if (existingIdx >= 0) {
        const existing = this.records[existingIdx];
        const nextProject = String(input.project || '').trim();
        const isGenericExistingProject =
          existing.project === 'ui-client' ||
          existing.project === 'workspace' ||
          existing.project === 'general';
        if (
          nextProject &&
          isGenericExistingProject &&
          nextProject !== existing.project &&
          nextProject !== 'ui-client' &&
          nextProject !== 'workspace'
        ) {
          const updated = sanitizeRecord({
            ...existing,
            project: nextProject,
            updatedAt: now,
          });
          this.records[existingIdx] = updated;
          this.persist();
          return updated;
        }
        return sanitizeRecord(existing);
      }
    }

    const status: ErrorVaultStatus = VALID_STATUSES.includes(input.status as ErrorVaultStatus)
      ? (input.status as ErrorVaultStatus)
      : 'pending';
    const severity: ErrorVaultSeverity = VALID_SEVERITIES.includes(input.severity as ErrorVaultSeverity)
      ? (input.severity as ErrorVaultSeverity)
      : 'error';

    const record = sanitizeRecord({
      id: `ev-${ts.slice(0, 10).replace(/-/g, '')}-${crypto.randomUUID().slice(0, 8)}`,
      ownerUid,
      timestamp: ts,
      updatedAt: now,
      project: String(input.project || 'general').trim() || 'general',
      runId: String(input.runId || '-').trim() || '-',
      agent: String(input.agent || 'Supervisor').trim() || 'Supervisor',
      provider: String(input.provider || '-').trim() || '-',
      model: String(input.model || '-').trim() || '-',
      errorType: String(input.errorType || 'runtime_error').trim() || 'runtime_error',
      severity,
      affectedFileOrComponent: String(input.affectedFileOrComponent || 'system').trim() || 'system',
      technicalMessage: cleanMsg.slice(0, 4000),
      probableCause: String(input.probableCause || 'Pendiente de análisis').trim(),
      diagnosis: String(input.diagnosis || '').trim(),
      solutionAppliedOrProposed: String(input.solutionAppliedOrProposed || '').trim(),
      retryCount: Math.max(0, Math.floor(Number(input.retryCount) || 0)),
      validationResults: {
        typecheck: input.validationResults?.typecheck || 'N/A',
        lint: input.validationResults?.lint || 'N/A',
        tests: input.validationResults?.tests || 'N/A',
        build: input.validationResults?.build || 'N/A',
        liveStudio: input.validationResults?.liveStudio || 'N/A',
        notes: input.validationResults?.notes || '',
      },
      status,
      nonReproducible: Boolean(input.nonReproducible),
      unresolvedDetails: String(input.unresolvedDetails || '').trim(),
      contextSummary: String(input.contextSummary || '').trim().slice(0, 1200),
      ...(sourceIncidentId ? { sourceIncidentId } : {}),
    });

    this.records.unshift(record);
    this.persist();
    return record;
  }

  getById(id: string, ownerUid: string): ErrorVaultRecord | null {
    const safeOwner = normalizeStrictOwner(ownerUid);
    if (!safeOwner) return null;
    this.syncFromDiskIfChanged();
    const found = this.records.find((r) => r.id === id && r.ownerUid === safeOwner);
    return found ? sanitizeRecord(found) : null;
  }

  update(
    id: string,
    ownerUid: string,
    patch: Partial<{
      status: ErrorVaultStatus;
      severity: ErrorVaultSeverity;
      probableCause: string;
      diagnosis: string;
      solutionAppliedOrProposed: string;
      retryCount: number;
      validationResults: ErrorVaultValidationSnapshot;
      nonReproducible: boolean;
      unresolvedDetails: string;
      contextSummary: string;
    }>
  ): ErrorVaultRecord | null {
    const safeOwner = normalizeStrictOwner(ownerUid);
    if (!safeOwner) return null;
    this.syncFromDiskIfChanged();
    const idx = this.records.findIndex((r) => r.id === id && r.ownerUid === safeOwner);
    if (idx < 0) return null;
    const prev = this.records[idx];
    const nextStatus =
      patch.status && VALID_STATUSES.includes(patch.status) ? patch.status : prev.status;
    const nextSeverity =
      patch.severity && VALID_SEVERITIES.includes(patch.severity) ? patch.severity : prev.severity;
    const updated = sanitizeRecord({
      ...prev,
      status: nextStatus,
      severity: nextSeverity,
      probableCause: patch.probableCause ?? prev.probableCause,
      diagnosis: patch.diagnosis ?? prev.diagnosis,
      solutionAppliedOrProposed:
        patch.solutionAppliedOrProposed ?? prev.solutionAppliedOrProposed,
      retryCount:
        typeof patch.retryCount === 'number' && Number.isFinite(patch.retryCount)
          ? Math.max(0, Math.floor(patch.retryCount))
          : prev.retryCount,
      validationResults: patch.validationResults
        ? { ...prev.validationResults, ...patch.validationResults }
        : prev.validationResults,
      nonReproducible:
        typeof patch.nonReproducible === 'boolean'
          ? patch.nonReproducible
          : prev.nonReproducible,
      unresolvedDetails: patch.unresolvedDetails ?? prev.unresolvedDetails,
      contextSummary: patch.contextSummary ?? prev.contextSummary,
      updatedAt: new Date().toISOString(),
    });
    this.records[idx] = updated;
    this.persist();
    return updated;
  }

  private applyFilters(query: ErrorVaultFilterQuery): ErrorVaultRecord[] {
    const ownerUid = normalizeStrictOwner(query.ownerUid);
    if (!ownerUid) return [];
    this.syncFromDiskIfChanged();
    const search = String(query.search || '').trim().toLowerCase();
    const fromMs = query.dateFrom ? Date.parse(query.dateFrom) : NaN;
    const toMs = query.dateTo ? Date.parse(query.dateTo) : NaN;

    return this.records.filter((r) => {
      if (r.ownerUid !== ownerUid) return false;
      if (query.view === 'pending' && r.status === 'resolved') return false;
      if (query.status && r.status !== query.status) return false;
      if (query.severity && r.severity !== query.severity) return false;
      if (query.agent && r.agent !== query.agent) return false;
      if (query.provider && r.provider !== query.provider) return false;
      if (query.model && r.model !== query.model) return false;
      if (query.project && r.project !== query.project) return false;
      if (query.runId && r.runId !== query.runId) return false;
      const rMs = Date.parse(r.timestamp);
      if (Number.isFinite(fromMs) && rMs < fromMs) return false;
      if (Number.isFinite(toMs) && rMs > toMs + 86_399_999) return false;
      if (search) {
        const hay = [
          r.id,
          r.project,
          r.runId,
          r.agent,
          r.provider,
          r.model,
          r.errorType,
          r.affectedFileOrComponent,
          r.technicalMessage,
          r.probableCause,
          r.diagnosis,
          r.solutionAppliedOrProposed,
          r.unresolvedDetails,
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });
  }

  listPaged(query: ErrorVaultFilterQuery = {}): {
    entries: ErrorVaultRecord[];
    totalCount: number;
    page: number;
    pageSize: number;
  } {
    const filtered = this.applyFilters(query);
    const pageSize = Math.max(1, Math.min(200, Math.floor(Number(query.pageSize) || 25)));
    const totalCount = filtered.length;
    const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
    const page = Math.max(1, Math.min(totalPages, Math.floor(Number(query.page) || 1)));
    const start = (page - 1) * pageSize;
    return {
      entries: filtered.slice(start, start + pageSize).map((r) => sanitizeRecord(r)),
      totalCount,
      page,
      pageSize,
    };
  }

  getSummary(ownerUid: string): ErrorVaultSummary {
    const safeOwner = normalizeStrictOwner(ownerUid);
    if (!safeOwner) {
      return {
        total: 0,
        resolved: 0,
        pendingTotal: 0,
        nonReproducible: 0,
        bySeverity: { warning: 0, error: 0, critical: 0 },
        byStatus: {
          pending: 0,
          diagnosing: 0,
          repairing: 0,
          verifying: 0,
          resolved: 0,
          escalated: 0,
        },
        distinct: { agents: [], providers: [], models: [], projects: [], runIds: [] },
      };
    }
    this.syncFromDiskIfChanged();
    const mine = this.records.filter((r) => r.ownerUid === safeOwner);
    const bySeverity: Record<ErrorVaultSeverity, number> = {
      warning: 0,
      error: 0,
      critical: 0,
    };
    const byStatus: Record<ErrorVaultStatus, number> = {
      pending: 0,
      diagnosing: 0,
      repairing: 0,
      verifying: 0,
      resolved: 0,
      escalated: 0,
    };
    let resolved = 0;
    let pendingTotal = 0;
    let nonReproducible = 0;
    for (const r of mine) {
      bySeverity[r.severity] = (bySeverity[r.severity] || 0) + 1;
      byStatus[r.status] = (byStatus[r.status] || 0) + 1;
      if (r.status === 'resolved') resolved += 1;
      else pendingTotal += 1;
      if (r.nonReproducible) nonReproducible += 1;
    }
    return {
      total: mine.length,
      resolved,
      pendingTotal,
      nonReproducible,
      bySeverity,
      byStatus,
      distinct: {
        agents: Array.from(new Set(mine.map((r) => r.agent))).sort(),
        providers: Array.from(new Set(mine.map((r) => r.provider))).sort(),
        models: Array.from(new Set(mine.map((r) => r.model))).sort(),
        projects: Array.from(new Set(mine.map((r) => r.project))).sort(),
        runIds: Array.from(new Set(mine.map((r) => r.runId))).filter((id) => id && id !== '-').sort(),
      },
    };
  }

  /**
   * Formats a single error strictly matching the §10.3 sanitized technical template.
   */
  formatRecordText(raw: ErrorVaultRecord): string {
    const r = sanitizeRecord(raw);
    const v = r.validationResults || {};
    const validationLine = `Typecheck=${v.typecheck || 'N/A'} | Lint=${v.lint || 'N/A'} | Tests=${v.tests || 'N/A'} | Build=${v.build || 'N/A'} | LiveStudio=${v.liveStudio || 'N/A'}`;
    return [
      `MINATO ERROR INTELLIGENCE REPORT`,
      `ID: ${r.id}`,
      `Fecha y hora: ${r.timestamp}`,
      `Proyecto: ${r.project}`,
      `Run ID: ${r.runId}`,
      `Agente: ${r.agent}`,
      `Proveedor: ${r.provider}`,
      `Modelo: ${r.model}`,
      `Tipo de error: ${r.errorType}`,
      `Severidad: ${r.severity}`,
      `Estado: ${r.status}${r.nonReproducible ? ' (No reproducible actualmente)' : ''}`,
      `Archivo / Componente: ${r.affectedFileOrComponent}`,
      `Reintentos: ${r.retryCount}`,
      ``,
      `Mensaje técnico sanitizado:`,
      r.technicalMessage,
      ``,
      `Causa probable:`,
      r.probableCause || 'Pendiente de análisis',
      ``,
      `Diagnóstico:`,
      r.diagnosis || 'Sin diagnóstico registrado',
      ``,
      `Intentos y solución aplicada/propuesta:`,
      r.solutionAppliedOrProposed || 'Pendiente',
      ``,
      `Resultados de validación:`,
      `${validationLine}${v.notes ? ` — ${v.notes}` : ''}`,
      ``,
      `Qué sigue sin resolverse:`,
      r.status === 'resolved'
        ? 'Ninguno (error resuelto y conservado como evidencia histórica).'
        : r.unresolvedDetails || 'Requiere diagnóstico o verificación adicional.',
      ...(r.contextSummary ? [``, `Resumen de contexto:`, r.contextSummary] : []),
    ].join('\n');
  }

  exportReport(
    format: ErrorVaultExportFormat,
    options: ErrorVaultFilterQuery & { errorId?: string } = {}
  ): { filename: string; mimeType: string; content: string; count: number } {
    const ownerUid = normalizeStrictOwner(options.ownerUid);
    const targetRecords = !ownerUid
      ? []
      : options.errorId
        ? (() => {
            const single = this.getById(options.errorId, ownerUid);
            return single ? [single] : [];
          })()
        : this.applyFilters({ ...options, ownerUid }).map((r) => sanitizeRecord(r));

    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const scope = options.errorId
      ? options.errorId
      : options.runId
        ? `run-${options.runId}`
        : options.view === 'pending'
          ? `pending-${stamp}`
          : `archive-${stamp}`;

    if (format === 'json') {
      return {
        filename: `minato-error-vault-${scope}.json`,
        mimeType: 'application/json; charset=utf-8',
        count: targetRecords.length,
        content: JSON.stringify(
          {
            report: 'MINATO ERROR INTELLIGENCE VAULT',
            generatedAt: new Date().toISOString(),
            sanitized: true,
            totalRecords: targetRecords.length,
            records: targetRecords,
          },
          null,
          2
        ),
      };
    }

    if (format === 'markdown') {
      const lines: string[] = [
        `# MINATO ERROR INTELLIGENCE REPORT`,
        ``,
        `- **Generado**: ${new Date().toISOString()}`,
        `- **Registros incluidos**: ${targetRecords.length}`,
        `- **Sanitización**: Secretos, API keys, tokens, cookies y contraseñas redactados automáticamente.`,
        ``,
      ];
      for (const r of targetRecords) {
        const v = r.validationResults || {};
        lines.push(
          `## [${r.severity.toUpperCase()}] ${r.id} — ${r.errorType}`,
          `- **Fecha y hora**: ${r.timestamp}`,
          `- **Proyecto**: \`${r.project}\` | **Run ID**: \`${r.runId}\``,
          `- **Agente**: ${r.agent} | **Proveedor / Modelo**: ${r.provider} / ${r.model}`,
          `- **Estado**: \`${r.status}\`${r.nonReproducible ? ' _(No reproducible actualmente)_' : ''} | **Reintentos**: ${r.retryCount}`,
          `- **Archivo / Componente**: \`${r.affectedFileOrComponent}\``,
          ``,
          `### Mensaje técnico sanitizado`,
          `\`\`\`text`,
          r.technicalMessage,
          `\`\`\``,
          ``,
          `- **Causa probable**: ${r.probableCause || '-'}`,
          `- **Diagnóstico**: ${r.diagnosis || '-'}`,
          `- **Solución aplicada / propuesta**: ${r.solutionAppliedOrProposed || '-'}`,
          `- **Validación**: Typecheck=${v.typecheck || 'N/A'} | Lint=${v.lint || 'N/A'} | Tests=${v.tests || 'N/A'} | Build=${v.build || 'N/A'} | LiveStudio=${v.liveStudio || 'N/A'}`,
          `- **Pendiente**: ${r.status === 'resolved' ? 'Ninguno (resuelto).' : r.unresolvedDetails || 'Requiere seguimiento.'}`,
          ...(r.contextSummary ? [`- **Contexto**: ${r.contextSummary}`] : []),
          ``,
          `---`,
          ``
        );
      }
      if (targetRecords.length === 0) {
        lines.push('_No hay registros de error para los filtros seleccionados._');
      }
      return {
        filename: `minato-error-vault-${scope}.md`,
        mimeType: 'text/markdown; charset=utf-8',
        count: targetRecords.length,
        content: lines.join('\n'),
      };
    }

    // Plain TXT structured format
    const content =
      targetRecords.length === 0
        ? `MINATO ERROR INTELLIGENCE REPORT\nGenerado: ${new Date().toISOString()}\nSanitizado: true\nRegistros: 0\n\nNo hay errores registrados para los filtros seleccionados.`
        : targetRecords.map((r) => this.formatRecordText(r)).join('\n\n============================================================\n\n');

    return {
      filename: `minato-error-vault-${scope}.txt`,
      mimeType: 'text/plain; charset=utf-8',
      count: targetRecords.length,
      content,
    };
  }
}
