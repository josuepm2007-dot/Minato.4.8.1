import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { STUDIO_DATA_ROOT } from './studioStore.ts';
import type { GlobalChatRun, TaskCheckpointRecord } from './types.ts';

function atomicWriteJson(targetPath: string, data: unknown): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp-${crypto.randomUUID()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmpPath, targetPath);
}

function readJsonFile<T>(targetPath: string, fallback: T): T {
  try {
    if (!fs.existsSync(targetPath)) return fallback;
    return JSON.parse(fs.readFileSync(targetPath, 'utf-8')) as T;
  } catch {
    return fallback;
  }
}

export function computeInstructionFingerprint(
  sessionId: string,
  instruction: string,
  projectPath = ''
): string {
  const normalized = `${sessionId.trim()}::${projectPath.trim()}::${instruction
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')}`;
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 20);
}

export class TaskContinuityManager {
  private readonly filePath: string;
  private checkpoints: TaskCheckpointRecord[];

  constructor(dataRoot = STUDIO_DATA_ROOT) {
    this.filePath = path.join(dataRoot, 'task-checkpoints.json');
    this.checkpoints = readJsonFile<TaskCheckpointRecord[]>(this.filePath, []);
    if (!Array.isArray(this.checkpoints)) {
      this.checkpoints = [];
    }
  }

  private persist(): void {
    if (this.checkpoints.length > 200) {
      this.checkpoints.length = 200;
    }
    atomicWriteJson(this.filePath, this.checkpoints);
  }

  findDuplicateActiveTask(
    sessionId: string,
    instruction: string,
    projectPath = '',
    ownerUid?: string
  ): TaskCheckpointRecord | null {
    const fp = computeInstructionFingerprint(sessionId, instruction, projectPath);
    const recentWindow = Date.now() - 10 * 60 * 1000;
    const cleanUid = ownerUid?.trim();
    return (
      this.checkpoints.find(
        (cp) =>
          cp.instructionFingerprint === fp &&
          cp.status === 'active' &&
          Date.parse(cp.updatedAt) >= recentWindow &&
          (!cleanUid || cleanUid === '*' || (cp.ownerUid || 'local') === cleanUid)
      ) || null
    );
  }

  saveCheckpoint(params: {
    ownerUid?: string;
    taskId: string;
    run: GlobalChatRun;
    currentRound: number;
    projectPath?: string;
    status: TaskCheckpointRecord['status'];
    completedAgentIds: string[];
    failedAgentIds: string[];
    cancelledByUser?: boolean;
    repairAttemptCount?: number;
    maxRepairAttempts?: number;
  }): TaskCheckpointRecord {
    const now = new Date().toISOString();
    const fp = computeInstructionFingerprint(
      params.run.sessionId,
      params.run.instruction,
      params.projectPath || ''
    );
    const existingIdx = this.checkpoints.findIndex((c) => c.runId === params.run.id);
    const prev = existingIdx >= 0 ? this.checkpoints[existingIdx] : undefined;

    const record: TaskCheckpointRecord = {
      id: prev?.id || `chk-${crypto.randomUUID().slice(0, 10)}`,
      ownerUid: params.ownerUid?.trim() || prev?.ownerUid || 'local',
      taskId: params.taskId,
      runId: params.run.id,
      sessionId: params.run.sessionId,
      projectPath: params.projectPath || prev?.projectPath,
      instruction: params.run.instruction,
      instructionFingerprint: fp,
      status: params.status,
      currentRound: params.currentRound,
      maxRounds: params.run.maxRounds,
      completedAgentIds: Array.from(new Set(params.completedAgentIds)),
      failedAgentIds: Array.from(new Set(params.failedAgentIds)),
      cancelledByUser: Boolean(params.cancelledByUser ?? prev?.cancelledByUser),
      repairAttemptCount: params.repairAttemptCount ?? prev?.repairAttemptCount ?? 0,
      maxRepairAttempts: params.maxRepairAttempts ?? prev?.maxRepairAttempts ?? 3,
      snapshotRun: JSON.parse(JSON.stringify(params.run)) as GlobalChatRun,
      createdAt: prev?.createdAt || now,
      updatedAt: now,
    };

    if (existingIdx >= 0) {
      this.checkpoints[existingIdx] = record;
    } else {
      this.checkpoints.unshift(record);
    }
    this.persist();
    return record;
  }

  getCheckpointByRunId(runId: string): TaskCheckpointRecord | null {
    return this.checkpoints.find((c) => c.runId === runId) || null;
  }

  listCheckpoints(limit = 50, ownerUid?: string): TaskCheckpointRecord[] {
    const cleanUid = ownerUid?.trim();
    const scoped =
      cleanUid && cleanUid !== '*'
        ? this.checkpoints.filter((cp) => (cp.ownerUid || 'local') === cleanUid)
        : this.checkpoints;
    return scoped.slice(0, Math.max(1, Math.min(200, limit)));
  }

  canAutoRecover(runId: string): { allowed: boolean; reason: string } {
    const cp = this.getCheckpointByRunId(runId);
    if (!cp) return { allowed: true, reason: 'Sin checkpoint previo' };
    if (cp.cancelledByUser || cp.status === 'user_cancelled') {
      return {
        allowed: false,
        reason: 'La tarea fue cancelada explícitamente por el usuario; nunca se reinicia automáticamente.',
      };
    }
    if (cp.repairAttemptCount >= cp.maxRepairAttempts) {
      return {
        allowed: false,
        reason: `Presupuesto máximo de autorreparación alcanzado (${cp.repairAttemptCount}/${cp.maxRepairAttempts}). Requiere escalación al usuario.`,
      };
    }
    return { allowed: true, reason: 'Dentro de presupuesto y no cancelada por el usuario.' };
  }

  incrementRepairAttempt(runId: string): TaskCheckpointRecord | null {
    const cp = this.getCheckpointByRunId(runId);
    if (!cp) return null;
    cp.repairAttemptCount += 1;
    cp.updatedAt = new Date().toISOString();
    this.persist();
    return cp;
  }

  buildResumeContext(runId: string): {
    checkpoint: TaskCheckpointRecord;
    nextRound: number;
    completedOutputs: Record<string, string>;
    pendingAgentIds: string[];
  } {
    const cp = this.getCheckpointByRunId(runId);
    if (!cp) {
      throw new Error(`No existe un checkpoint guardado para la ejecución ${runId}.`);
    }
    if (cp.cancelledByUser) {
      throw new Error(
        'Esta ejecución fue cancelada por el usuario. Si deseas reintentarla, inicia una reanudación manual explícita.'
      );
    }
    const completedOutputs: Record<string, string> = {};
    for (const round of cp.snapshotRun.rounds || []) {
      for (const ex of round.executions || []) {
        if (ex.status === 'completed' && ex.output.trim()) {
          completedOutputs[ex.agentId] = ex.output;
        }
      }
    }
    const lastRound = cp.snapshotRun.rounds?.[cp.snapshotRun.rounds.length - 1];
    const allAgentIds = lastRound
      ? lastRound.executions.map((e) => e.agentId)
      : [...cp.completedAgentIds, ...cp.failedAgentIds];
    const pendingAgentIds = allAgentIds.filter(
      (id) => !cp.completedAgentIds.includes(id) || cp.failedAgentIds.includes(id)
    );
    return {
      checkpoint: cp,
      nextRound: Math.max(1, cp.currentRound),
      completedOutputs,
      pendingAgentIds,
    };
  }
}
