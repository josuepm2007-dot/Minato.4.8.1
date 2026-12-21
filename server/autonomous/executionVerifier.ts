import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '../cryptoVault.ts';
import { createExecutionPolicy, resolveChildExecutionPolicy } from './executionPolicy.ts';
import type {
  AuditEventRecord,
  AutonomousActivityEntry,
  AutonomousTaskRecord,
  AutonomousTaskStatus,
  EvidenceItem,
  ExecutionPolicy,
  ExecutionReceipt,
  IntentClassification,
  PermissionCategory,
  PermissionRiskLevel,
  VerificationCheckResult,
} from './types.ts';

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID().slice(0, 6)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmp, filePath);
}

export function computeFileSha256Safe(filePath: string): string | undefined {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return undefined;
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return undefined;
  }
}

export class ExecutionVerifier {
  private readonly persistPath?: string;
  private tasks = new Map<string, AutonomousTaskRecord>();
  private receipts = new Map<string, ExecutionReceipt>();
  private activity: AutonomousActivityEntry[] = [];
  private auditEvents: AuditEventRecord[] = [];

  constructor(options?: { dataDir?: string }) {
    if (options?.dataDir) {
      this.persistPath = path.join(options.dataDir, 'autonomous-execution-history.json');
      this.loadFromDisk();
    }
  }

  private loadFromDisk(): void {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.persistPath, 'utf-8')) as {
        tasks?: AutonomousTaskRecord[];
        receipts?: ExecutionReceipt[];
        activity?: AutonomousActivityEntry[];
        auditEvents?: AuditEventRecord[];
      };
      if (Array.isArray(raw.tasks)) {
        for (const t of raw.tasks) {
          if (!t?.id) continue;
          // Any task left RUNNING across a backend restart is honestly marked PARTIALLY_COMPLETED or FAILED
          const recoveredStatus: AutonomousTaskStatus =
            t.status === 'RUNNING' ? 'PARTIALLY_COMPLETED' : t.status;
          this.tasks.set(t.id, {
            ...t,
            status: recoveredStatus,
            errors:
              t.status === 'RUNNING'
                ? [...(t.errors || []), 'Interrumpida por reinicio del backend.']
                : t.errors || [],
          });
        }
      }
      if (Array.isArray(raw.receipts)) {
        for (const r of raw.receipts) {
          if (r?.taskId && r?.receiptHash) this.receipts.set(r.taskId, r);
        }
      }
      if (Array.isArray(raw.activity)) {
        this.activity = raw.activity.slice(-300);
      }
      if (Array.isArray(raw.auditEvents)) {
        this.auditEvents = raw.auditEvents.slice(-400);
      }
    } catch {
      // Ignore corrupted persistence file
    }
  }

  private saveToDisk(): void {
    if (!this.persistPath) return;
    try {
      const tasksArr = Array.from(this.tasks.values())
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, 300);
      const receiptsArr = Array.from(this.receipts.values())
        .sort((a, b) => b.issuedAt.localeCompare(a.issuedAt))
        .slice(0, 300);
      writeJsonAtomic(this.persistPath, {
        tasks: tasksArr,
        receipts: receiptsArr,
        activity: this.activity.slice(-300),
        auditEvents: this.auditEvents.slice(-400),
      });
    } catch {
      // Non-fatal
    }
  }

  computeReceipt(
    rec: AutonomousTaskRecord,
    meta?: {
      executionId?: string;
      receiptVersion?: ExecutionReceipt['receiptVersion'];
      executionMode?: ExecutionReceipt['executionMode'];
      simulated?: boolean;
      agentIds?: string[];
      skillIds?: string[];
      toolIds?: string[];
      recoveryAttempts?: number;
      skillExecutionsSummary?: ExecutionReceipt['skillExecutionsSummary'];
      skillVerifications?: ExecutionReceipt['skillVerifications'];
      multiAgentSummary?: ExecutionReceipt['multiAgentSummary'];
      agentExecutionSummaries?: ExecutionReceipt['agentExecutionSummaries'];
      toolDispatchesSummary?: ExecutionReceipt['toolDispatchesSummary'];
      toolReadinessSnapshot?: ExecutionReceipt['toolReadinessSnapshot'];
      repairAttempts?: ExecutionReceipt['repairAttempts'];
      approvalsUsed?: string[];
      redactedArgs?: Array<{ toolId: string; args: Record<string, unknown> }>;
      lifecycleEvents?: ExecutionReceipt['lifecycleEvents'];
      runId?: string;
      riskLevel?: ExecutionReceipt['riskLevel'];
      effectLevel?: ExecutionReceipt['effectLevel'];
      intentClassification?: ExecutionReceipt['intentClassification'];
      selectedTools?: string[];
      invokedTools?: string[];
      subtasks?: ExecutionReceipt['subtasks'];
      skillsSelected?: string[];
      skillsInjected?: string[];
      skillsExecuted?: string[];
      skillsVerified?: string[];
      summary?: string;
      startedAt?: string;
      finishedAt?: string;
    }
  ): ExecutionReceipt {
    const evidenceHashes = rec.evidences.map((e) =>
      e.sha256 || crypto.createHash('sha256').update(`${e.id}:${e.type}:${e.verified}:${e.detail}`).digest('hex')
    );
    const passedChecks = rec.verificationChecks.filter((c) => c.passed).length;
    const failedChecks = rec.verificationChecks.filter((c) => !c.passed).length;
    const issuedAt = rec.completedAt || rec.updatedAt || new Date().toISOString();
    const isV3 = Boolean(
      meta &&
        (meta.receiptVersion === '3.0' ||
          meta.executionMode !== undefined ||
          meta.skillVerifications !== undefined ||
          meta.toolReadinessSnapshot !== undefined ||
          meta.agentExecutionSummaries !== undefined)
    );
    const receiptVersion: ExecutionReceipt['receiptVersion'] = isV3 ? '3.0' : meta ? '2.0' : '1.0';
    const agentIds = meta?.agentIds;
    const skillIds = meta?.skillIds;
    const toolIds = meta?.toolIds ?? rec.toolsUsed;
    const evidencesCount = rec.evidences.length;
    const errorsCount = rec.errors.length;
    const recoveryAttempts = meta?.recoveryAttempts ?? (meta?.repairAttempts?.length || 0);

    const safeRedactedArgs = meta?.redactedArgs?.map((item) => {
      try {
        return {
          toolId: item.toolId,
          args: JSON.parse(redactSecrets(JSON.stringify(item.args || {}))) as Record<string, unknown>,
        };
      } catch {
        return { toolId: item.toolId, args: { note: 'redacted' } };
      }
    });

    const canonical = JSON.stringify({
      receiptVersion,
      taskId: rec.id,
      ...(meta?.executionId ? { executionId: meta.executionId } : {}),
      ownerUid: rec.ownerUid,
      engine: rec.engine,
      status: rec.status,
      verified: rec.verified,
      ...(meta?.executionMode ? { executionMode: meta.executionMode } : {}),
      ...(meta?.simulated !== undefined ? { simulated: meta.simulated } : {}),
      evidenceHashes,
      passedChecks,
      failedChecks,
      ...(meta
        ? {
            evidencesCount,
            errorsCount,
            recoveryAttempts,
            agentIds: agentIds || [],
            skillIds: skillIds || [],
            toolIds: toolIds || [],
            repairAttemptsCount: meta.repairAttempts?.length || 0,
          }
        : {}),
      issuedAt,
    });
    const receiptHash = crypto.createHash('sha256').update(canonical).digest('hex');
    const receipt: ExecutionReceipt = {
      receiptVersion,
      taskId: rec.id,
      ...(meta?.executionId ? { executionId: meta.executionId } : {}),
      ownerUid: rec.ownerUid,
      engine: rec.engine,
      status: rec.status,
      verified: rec.verified,
      ...(meta?.executionMode ? { executionMode: meta.executionMode } : {}),
      ...(meta?.simulated !== undefined ? { simulated: meta.simulated } : {}),
      evidenceHashes,
      evidencesCount,
      passedChecks,
      failedChecks,
      errorsCount,
      recoveryAttempts,
      ...(agentIds ? { agentIds } : {}),
      ...(skillIds ? { skillIds } : {}),
      toolIds,
      ...(meta?.skillExecutionsSummary ? { skillExecutionsSummary: meta.skillExecutionsSummary } : {}),
      ...(meta?.skillVerifications ? { skillVerifications: meta.skillVerifications } : {}),
      ...(meta?.multiAgentSummary ? { multiAgentSummary: meta.multiAgentSummary } : {}),
      ...(meta?.agentExecutionSummaries ? { agentExecutionSummaries: meta.agentExecutionSummaries } : {}),
      ...(meta?.toolDispatchesSummary ? { toolDispatchesSummary: meta.toolDispatchesSummary } : {}),
      ...(meta?.toolReadinessSnapshot ? { toolReadinessSnapshot: meta.toolReadinessSnapshot } : {}),
      ...(meta?.repairAttempts ? { repairAttempts: meta.repairAttempts } : {}),
      ...(meta?.approvalsUsed ? { approvalsUsed: meta.approvalsUsed } : {}),
      ...(safeRedactedArgs ? { redactedArgs: safeRedactedArgs } : {}),
      ...(meta?.lifecycleEvents ? { lifecycleEvents: meta.lifecycleEvents } : {}),
      ...(meta?.runId ? { runId: meta.runId } : {}),
      ...(isV3 ? { receiptId: `rcpt-${receiptHash.slice(0, 12)}` } : {}),
      ...(meta?.riskLevel ? { riskLevel: meta.riskLevel } : {}),
      ...(meta?.effectLevel ? { effectLevel: meta.effectLevel } : {}),
      ...(meta?.intentClassification ? { intentClassification: meta.intentClassification } : {}),
      ...(meta?.selectedTools ? { selectedTools: meta.selectedTools } : {}),
      ...(meta?.invokedTools ? { invokedTools: meta.invokedTools } : {}),
      ...(meta?.subtasks ? { subtasks: meta.subtasks } : {}),
      ...(meta?.skillsSelected ? { skillsSelected: meta.skillsSelected } : {}),
      ...(meta?.skillsInjected ? { skillsInjected: meta.skillsInjected } : {}),
      ...(meta?.skillsExecuted ? { skillsExecuted: meta.skillsExecuted } : {}),
      ...(meta?.skillsVerified ? { skillsVerified: meta.skillsVerified } : {}),
      ...(meta?.summary ? { summary: meta.summary } : {}),
      ...(meta?.startedAt ? { startedAt: meta.startedAt } : {}),
      ...(meta?.finishedAt ? { finishedAt: meta.finishedAt } : {}),
      issuedAt,
      receiptHash,
    };
    if (meta) {
      rec.receiptHash = receiptHash;
      this.receipts.set(rec.id, receipt);
      this.saveToDisk();
    }
    return receipt;
  }

  getReceipt(taskId: string, ownerUid = 'local'): ExecutionReceipt | null {
    const rec = this.getTask(taskId, ownerUid);
    if (!rec) return null;
    const stored = this.receipts.get(taskId);
    if (stored && (ownerUid === '*' || stored.ownerUid === ownerUid)) {
      return stored;
    }
    return this.computeReceipt(rec);
  }

  recordAuditEvent(input: {
    ownerUid?: string;
    actor: string;
    taskId?: string;
    capability: string;
    decision: AuditEventRecord['decision'];
    riskLevel: PermissionRiskLevel;
    payload?: Record<string, unknown>;
  }): AuditEventRecord {
    let redactedPayload: Record<string, unknown> = {};
    try {
      redactedPayload = JSON.parse(redactSecrets(JSON.stringify(input.payload || {}))) as Record<string, unknown>;
    } catch {
      redactedPayload = { note: 'payload_redacted' };
    }
    const ev: AuditEventRecord = {
      id: `aud-${crypto.randomUUID().slice(0, 10)}`,
      ownerUid: input.ownerUid?.trim() || 'local',
      actor: String(input.actor || 'system').slice(0, 80),
      taskId: input.taskId,
      capability: String(input.capability || 'unknown').slice(0, 120),
      decision: input.decision,
      riskLevel: input.riskLevel,
      redactedPayload,
      timestamp: new Date().toISOString(),
    };
    this.auditEvents.push(ev);
    if (this.auditEvents.length > 400) {
      this.auditEvents = this.auditEvents.slice(-400);
    }
    this.saveToDisk();
    return ev;
  }

  listAuditEvents(ownerUid = 'local', limit = 100): AuditEventRecord[] {
    return this.auditEvents
      .filter((e) => ownerUid === '*' || e.ownerUid === ownerUid)
      .slice(-Math.max(1, Math.min(200, limit)))
      .reverse();
  }

  getEffectivePolicy(taskId: string | undefined, ownerUid = 'local'): Readonly<ExecutionPolicy> | undefined {
    if (!taskId) return undefined;
    const visited = new Set<string>();
    let currentId: string | undefined = taskId;
    let firstPolicy: Readonly<ExecutionPolicy> | undefined;
    while (currentId && !visited.has(currentId)) {
      visited.add(currentId);
      const rec = this.tasks.get(currentId);
      if (!rec || (ownerUid !== '*' && rec.ownerUid !== ownerUid)) break;
      const recPolicy =
        rec.policy ||
        (rec.isReadOnly !== undefined || rec.intentClassification || rec.riskLevel
          ? createExecutionPolicy({
              mode:
                rec.isReadOnly === true || rec.intentClassification === 'READ'
                  ? 'READ'
                  : rec.riskLevel === 'SENSITIVE'
                    ? 'SENSITIVE'
                    : rec.intentClassification === 'MUTATION'
                      ? 'MUTATION'
                      : 'CONVERSATIONAL',
              isReadOnly: rec.isReadOnly,
              riskLevel: rec.riskLevel,
              permissionCategory: rec.permissionCategory,
              explicitWriteForbidden: rec.isReadOnly === true,
            })
          : undefined);
      if (!firstPolicy && recPolicy) firstPolicy = recPolicy;
      if (recPolicy?.isReadOnly === true || recPolicy?.mode === 'READ') {
        return resolveChildExecutionPolicy(recPolicy, rec.id, {});
      }
      currentId = rec.parentTaskId;
    }
    return firstPolicy;
  }

  createTask(input: {
    ownerUid?: string;
    goal: string;
    engine: AutonomousTaskRecord['engine'];
    agentName: string;
    status?: AutonomousTaskStatus;
    isReadOnly?: boolean;
    intentClassification?: IntentClassification;
    riskLevel?: PermissionRiskLevel;
    permissionCategory?: PermissionCategory;
    parentTaskId?: string;
    policy?: Readonly<ExecutionPolicy>;
  }): AutonomousTaskRecord {
    const ownerUid = input.ownerUid?.trim() || 'local';
    const parentPolicy = input.parentTaskId ? this.getEffectivePolicy(input.parentTaskId, ownerUid) : undefined;
    const requestedPolicy = input.policy || {
      mode:
        input.isReadOnly === true || input.intentClassification === 'READ'
          ? ('READ' as const)
          : input.riskLevel === 'SENSITIVE'
            ? ('SENSITIVE' as const)
            : input.intentClassification === 'MUTATION'
              ? ('MUTATION' as const)
              : ('CONVERSATIONAL' as const),
      isReadOnly: input.isReadOnly,
      riskLevel: input.riskLevel,
      permissionCategory: input.permissionCategory,
      explicitWriteForbidden: input.isReadOnly === true,
    };
    const effectivePolicy = resolveChildExecutionPolicy(
      parentPolicy,
      input.parentTaskId,
      requestedPolicy
    );
    const now = new Date().toISOString();
    const record: AutonomousTaskRecord = {
      id: `task-${crypto.randomUUID().slice(0, 10)}`,
      ownerUid,
      goal: redactSecrets(input.goal).slice(0, 500),
      engine: input.engine,
      agentName: input.agentName,
      status: input.status || 'PENDING',
      actionsExecuted: [],
      toolsUsed: [],
      errors: [],
      evidences: [],
      verificationChecks: [],
      verified: false,
      isReadOnly: effectivePolicy.isReadOnly,
      intentClassification: effectivePolicy.isReadOnly
        ? 'READ'
        : input.intentClassification || (effectivePolicy.mode as IntentClassification),
      riskLevel: effectivePolicy.riskLevel,
      permissionCategory: effectivePolicy.permissionCategory,
      parentTaskId: input.parentTaskId,
      policy: effectivePolicy,
      durationMs: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.tasks.set(record.id, record);
    this.saveToDisk();
    return record;
  }

  createEvidence(input: Omit<EvidenceItem, 'id' | 'timestamp'>): EvidenceItem {
    return {
      ...input,
      id: `evd-${crypto.randomUUID().slice(0, 8)}`,
      detail: redactSecrets(input.detail).slice(0, 800),
      timestamp: new Date().toISOString(),
    };
  }

  verifyFileExists(filePath: string, label: string, expectedSubstring?: string): {
    check: VerificationCheckResult;
    evidence: EvidenceItem;
  } {
    const exists = fs.existsSync(filePath);
    let passed = exists;
    let detail = exists ? `Archivo verificado en ${filePath}` : `Archivo no encontrado en ${filePath}`;
    let sha256: string | undefined;

    if (exists) {
      try {
        const stat = fs.statSync(filePath);
        if (stat.isFile()) {
          sha256 = computeFileSha256Safe(filePath);
          detail = `Archivo verificado (${stat.size} bytes)`;
          if (expectedSubstring) {
            const content = fs.readFileSync(filePath, 'utf-8');
            if (!content.includes(expectedSubstring)) {
              passed = false;
              detail = `El archivo existe pero no contiene la marca esperada.`;
            }
          }
        } else {
          passed = false;
          detail = `La ruta existe pero no es un archivo regular.`;
        }
      } catch (err) {
        passed = false;
        detail = err instanceof Error ? err.message : String(err);
      }
    }

    const evidence = this.createEvidence({
      type: 'file_verified',
      label,
      verified: passed,
      detail,
      sha256,
      path: filePath,
    });
    return {
      check: { check: label, passed, detail, evidenceId: evidence.id },
      evidence,
    };
  }

  verifyFileDeleted(filePath: string, label: string): {
    check: VerificationCheckResult;
    evidence: EvidenceItem;
  } {
    const stillExists = fs.existsSync(filePath);
    const passed = !stillExists;
    const detail = passed
      ? `Eliminación verificada: la ruta ya no existe.`
      : `La ruta todavía existe tras la operación.`;
    const evidence = this.createEvidence({
      type: 'file_deleted',
      label,
      verified: passed,
      detail,
      path: filePath,
    });
    return {
      check: { check: label, passed, detail, evidenceId: evidence.id },
      evidence,
    };
  }

  updateTask(
    taskId: string,
    patch: {
      status?: AutonomousTaskStatus;
      addAction?: string;
      addTool?: string;
      addError?: string;
      addEvidence?: EvidenceItem;
      addCheck?: VerificationCheckResult;
      resultSummary?: string;
      durationMs?: number;
    }
  ): AutonomousTaskRecord | null {
    const rec = this.tasks.get(taskId);
    if (!rec) return null;

    if (patch.addAction) rec.actionsExecuted.push(redactSecrets(patch.addAction).slice(0, 300));
    if (patch.addTool && !rec.toolsUsed.includes(patch.addTool)) rec.toolsUsed.push(patch.addTool);
    if (patch.addError) rec.errors.push(redactSecrets(patch.addError).slice(0, 400));
    if (patch.addEvidence) rec.evidences.push(patch.addEvidence);
    if (patch.addCheck) rec.verificationChecks.push(patch.addCheck);
    if (patch.resultSummary !== undefined) {
      rec.resultSummary = redactSecrets(patch.resultSummary).slice(0, 1200);
    }
    if (typeof patch.durationMs === 'number') {
      rec.durationMs = Math.max(0, Math.round(patch.durationMs));
    }

    if (patch.status) {
      // HARD INVARIANT: Never allow COMPLETED without at least one verified evidence item
      if (patch.status === 'COMPLETED') {
        const hasVerifiedEvidence = rec.evidences.some((e) => e.verified);
        const hasFailedCheck = rec.verificationChecks.some((c) => !c.passed);
        if (!hasVerifiedEvidence || hasFailedCheck) {
          rec.status = hasVerifiedEvidence ? 'PARTIALLY_COMPLETED' : 'FAILED';
          rec.verified = false;
          rec.errors.push(
            !hasVerifiedEvidence
              ? 'Verificación rechazada: no existen evidencias suficientes para declarar COMPLETED.'
              : 'Verificación rechazada: una o más comprobaciones posteriores fallaron.'
          );
        } else {
          rec.status = 'COMPLETED';
          rec.verified = true;
          rec.completedAt = new Date().toISOString();
        }
      } else {
        rec.status = patch.status;
        if (
          patch.status === 'FAILED' ||
          patch.status === 'CANCELLED' ||
          patch.status === 'PARTIALLY_COMPLETED'
        ) {
          rec.verified = false;
          rec.completedAt = new Date().toISOString();
        }
      }
    }

    rec.updatedAt = new Date().toISOString();
    if (
      rec.status === 'COMPLETED' ||
      rec.status === 'FAILED' ||
      rec.status === 'CANCELLED' ||
      rec.status === 'PARTIALLY_COMPLETED'
    ) {
      rec.receiptHash = this.computeReceipt(rec).receiptHash;
    }
    this.saveToDisk();
    return rec;
  }

  recordActivity(entry: Omit<AutonomousActivityEntry, 'id' | 'timestamp'>): AutonomousActivityEntry {
    const rec: AutonomousActivityEntry = {
      ...entry,
      id: `act-${crypto.randomUUID().slice(0, 8)}`,
      detail: redactSecrets(entry.detail).slice(0, 500),
      timestamp: new Date().toISOString(),
    };
    this.activity.push(rec);
    if (this.activity.length > 300) {
      this.activity = this.activity.slice(-300);
    }
    this.saveToDisk();
    return rec;
  }

  getTask(taskId: string, ownerUid = 'local'): AutonomousTaskRecord | null {
    const rec = this.tasks.get(taskId);
    if (!rec || (ownerUid !== '*' && rec.ownerUid !== ownerUid)) return null;
    return rec;
  }

  listTasks(ownerUid = 'local', limit = 60): AutonomousTaskRecord[] {
    return Array.from(this.tasks.values())
      .filter((t) => ownerUid === '*' || t.ownerUid === ownerUid)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, Math.max(1, Math.min(200, limit)));
  }

  listActivity(ownerUid = 'local', limit = 80): AutonomousActivityEntry[] {
    return this.activity
      .filter((a) => ownerUid === '*' || a.ownerUid === ownerUid)
      .slice(-Math.max(1, Math.min(200, limit)))
      .reverse();
  }

  getCounts(ownerUid = 'local') {
    const mine = Array.from(this.tasks.values()).filter(
      (t) => ownerUid === '*' || t.ownerUid === ownerUid
    );
    return {
      active: mine.filter((t) => t.status === 'RUNNING' || t.status === 'PENDING').length,
      completed: mine.filter((t) => t.status === 'COMPLETED').length,
      failed: mine.filter((t) => t.status === 'FAILED').length,
      waitingApproval: mine.filter((t) => t.status === 'WAITING_APPROVAL').length,
      partiallyCompleted: mine.filter((t) => t.status === 'PARTIALLY_COMPLETED').length,
      cancelled: mine.filter((t) => t.status === 'CANCELLED').length,
      total: mine.length,
    };
  }
}
