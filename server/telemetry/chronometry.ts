import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { redactSecrets } from '../cryptoVault.ts';
import { STUDIO_DATA_ROOT } from '../studioStore.ts';
import type {
  AgentRole,
  AgentRunStatus,
  AgentTimingRecord,
  ErrorChronometryRecord,
  ErrorRecoveryOutcome,
  GlobalChatMode,
  OrchestratorStageId,
  PerformanceBottleneckReport,
  RunComparisonDelta,
  RunTelemetrySnapshot,
  StageTimingRecord,
  TaskTimingCategory,
  TaskTimingRecord,
  WaitBlockageRecord,
} from '../types.ts';

export const ORCHESTRATOR_STAGES: Array<{
  id: OrchestratorStageId;
  order: number;
  label: string;
}> = [
  { id: 'analysis', order: 1, label: '1. Análisis y comprensión' },
  { id: 'planning', order: 2, label: '2. Planificación y arquitectura' },
  { id: 'distribution', order: 3, label: '3. Distribución de tareas' },
  { id: 'development', order: 4, label: '4. Desarrollo e implementación' },
  { id: 'integration', order: 5, label: '5. Integración de componentes' },
  { id: 'testing', order: 6, label: '6. Pruebas y validación' },
  { id: 'fixing', order: 7, label: '7. Corrección de errores' },
  { id: 'delivery', order: 8, label: '8. Entrega final' },
];

export function stageLabelFor(stageId: OrchestratorStageId): string {
  return ORCHESTRATOR_STAGES.find((s) => s.id === stageId)?.label || stageId;
}

function roundMs(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(value * 1000) / 1000;
}

function roundWholeMs(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(value);
}

interface InternalStageState extends StageTimingRecord {
  startedMono?: number;
  accumulatedMs: number;
}

interface InternalAgentState {
  executionId: string;
  agentId: string;
  agentName: string;
  role: AgentRole;
  specializedRole?: string;
  round: number;
  waveIndex: number;
  startedAt?: string;
  startedMono?: number;
  finishedAt?: string;
  durationMs: number;
  waitMs: number;
  modelCallMs: number;
  retryMs: number;
  toolchainMs: number;
  finalStatus: AgentRunStatus;
  cacheHits: number;
}

interface InternalTaskState extends TaskTimingRecord {
  startedMono: number;
}

interface InternalWaitState extends WaitBlockageRecord {
  startedMono: number;
}

interface InternalErrorState extends ErrorChronometryRecord {
  occurredMono: number;
  recoveryStartedMono: number;
}

/**
 * Real monotonic chronometer anchored to `performance.now()` (never fake counters).
 * Tracks project wall-clock duration, the 8 orchestrator stages, per-agent timers,
 * per-task activity durations, waits/blockages, and full error-recovery lifecycles.
 */
export class RunChronometer {
  readonly runId: string;
  readonly sessionId: string;
  readonly projectName: string;
  readonly instructionSummary: string;
  readonly mode: GlobalChatMode;
  readonly complexityLevel: 'simple' | 'moderate' | 'complex';

  private readonly startedAt: string;
  private readonly startedMono: number;
  private finishedAt?: string;
  private finishedMono?: number;
  private projectStatus: 'running' | 'completed' | 'error' | 'cancelled' = 'running';

  private currentStageId: OrchestratorStageId = 'analysis';
  private stages = new Map<OrchestratorStageId, InternalStageState>();
  private agentStates = new Map<string, InternalAgentState>();
  private tasks: InternalTaskState[] = [];
  private waits: InternalWaitState[] = [];
  private errors: InternalErrorState[] = [];
  private errorSeq = 0;

  constructor(params: {
    runId: string;
    sessionId: string;
    projectName: string;
    instruction: string;
    mode: GlobalChatMode;
    complexityLevel: 'simple' | 'moderate' | 'complex';
  }) {
    this.runId = params.runId;
    this.sessionId = params.sessionId;
    this.projectName = params.projectName || 'Proyecto Global';
    this.instructionSummary = params.instruction.trim().slice(0, 140);
    this.mode = params.mode;
    this.complexityLevel = params.complexityLevel;
    this.startedAt = new Date().toISOString();
    this.startedMono = performance.now();

    for (const def of ORCHESTRATOR_STAGES) {
      this.stages.set(def.id, {
        id: def.id,
        order: def.order,
        label: def.label,
        status: 'pending',
        durationMs: 0,
        accumulatedMs: 0,
      });
    }
    this.enterStage('analysis', 'Analizando solicitud, contexto y requisitos.');
  }

  private agentKey(agentId: string, round: number): string {
    return `${round}::${agentId}`;
  }

  enterStage(stageId: OrchestratorStageId, note?: string): void {
    const nowIso = new Date().toISOString();
    const nowMono = performance.now();
    const prev = this.stages.get(this.currentStageId);
    if (prev && prev.id !== stageId && prev.status === 'running') {
      const elapsed = prev.startedMono !== undefined ? Math.max(0, nowMono - prev.startedMono) : 0;
      prev.accumulatedMs += elapsed;
      prev.durationMs = roundWholeMs(prev.accumulatedMs);
      prev.finishedAt = nowIso;
      prev.startedMono = undefined;
      prev.status = 'completed';
    }

    const next = this.stages.get(stageId);
    if (!next) return;
    if (next.status === 'pending' || next.status === 'skipped') {
      next.startedAt = next.startedAt || nowIso;
      next.startedMono = nowMono;
      next.status = 'running';
    } else if (next.status === 'completed') {
      // Re-entered stage (e.g., testing/fixing across rounds) accumulates real elapsed time
      next.startedMono = nowMono;
      next.status = 'running';
    }
    if (note) next.note = note;
    this.currentStageId = stageId;
  }

  markStageSkipped(stageId: OrchestratorStageId, note?: string): void {
    const st = this.stages.get(stageId);
    if (!st || st.status !== 'pending') return;
    st.status = 'skipped';
    st.durationMs = 0;
    if (note) st.note = note;
  }

  ensureAgentRegistered(params: {
    agentId: string;
    agentName: string;
    role: AgentRole;
    specializedRole?: string;
    round: number;
    waveIndex: number;
    status?: AgentRunStatus;
  }): InternalAgentState {
    const key = this.agentKey(params.agentId, params.round);
    let state = this.agentStates.get(key);
    if (!state) {
      state = {
        executionId: `exec-${params.round}-${params.agentId.slice(0, 16)}-${crypto.randomUUID().slice(0, 6)}`,
        agentId: params.agentId,
        agentName: params.agentName,
        role: params.role,
        specializedRole: params.specializedRole,
        round: params.round,
        waveIndex: params.waveIndex,
        durationMs: 0,
        waitMs: 0,
        modelCallMs: 0,
        retryMs: 0,
        toolchainMs: 0,
        finalStatus: params.status || 'waiting',
        cacheHits: 0,
      };
      this.agentStates.set(key, state);
    }
    return state;
  }

  startAgentExecution(params: {
    agentId: string;
    agentName: string;
    role: AgentRole;
    specializedRole?: string;
    round: number;
    waveIndex: number;
  }): AgentTimingRecord {
    const state = this.ensureAgentRegistered({
      ...params,
      status: 'connecting',
    });
    if (!state.startedAt) {
      state.startedAt = new Date().toISOString();
      state.startedMono = performance.now();
    }
    state.finalStatus = 'working';
    return this.toAgentRecord(state);
  }

  finishAgentExecution(params: {
    agentId: string;
    round: number;
    status: AgentRunStatus;
  }): AgentTimingRecord | undefined {
    const state = this.agentStates.get(this.agentKey(params.agentId, params.round));
    if (!state) return undefined;
    const nowMono = performance.now();
    state.finishedAt = new Date().toISOString();
    if (state.startedMono !== undefined) {
      state.durationMs = roundWholeMs(Math.max(0, nowMono - state.startedMono));
    }
    state.finalStatus = params.status;
    return this.toAgentRecord(state);
  }

  addAgentMetric(params: {
    agentId: string;
    round: number;
    modelCallMs?: number;
    retryMs?: number;
    toolchainMs?: number;
    cacheHits?: number;
  }): void {
    const state = this.agentStates.get(this.agentKey(params.agentId, params.round));
    if (!state) return;
    if (params.modelCallMs) state.modelCallMs += roundWholeMs(params.modelCallMs);
    if (params.retryMs) state.retryMs += roundWholeMs(params.retryMs);
    if (params.toolchainMs) state.toolchainMs += roundWholeMs(params.toolchainMs);
    if (params.cacheHits) state.cacheHits += params.cacheHits;
  }

  startTask(params: {
    agentId: string;
    agentName: string;
    round: number;
    stageId?: OrchestratorStageId;
    name: string;
    category: TaskTimingCategory;
    detail?: string;
    cacheHit?: boolean;
  }): TaskTimingRecord {
    const state = this.agentStates.get(this.agentKey(params.agentId, params.round));
    const task: InternalTaskState = {
      id: `tt-${crypto.randomUUID().slice(0, 8)}`,
      runId: this.runId,
      executionId: state?.executionId,
      agentId: params.agentId,
      agentName: params.agentName,
      round: params.round,
      stageId: params.stageId || this.currentStageId,
      name: params.name,
      category: params.category,
      startedAt: new Date().toISOString(),
      startedMono: performance.now(),
      durationMs: 0,
      status: 'running',
      cacheHit: params.cacheHit,
      detail: params.detail,
    };
    this.tasks.push(task);
    return { ...task };
  }

  finishTask(
    taskId: string,
    status: 'completed' | 'failed' | 'skipped' = 'completed',
    opts?: { detail?: string; cacheHit?: boolean }
  ): TaskTimingRecord | undefined {
    const task = this.tasks.find((t) => t.id === taskId);
    if (!task) return undefined;
    const nowMono = performance.now();
    task.finishedAt = new Date().toISOString();
    task.durationMs = roundWholeMs(Math.max(0, nowMono - task.startedMono));
    task.status = status;
    if (opts?.detail) task.detail = opts.detail;
    if (opts?.cacheHit !== undefined) task.cacheHit = opts.cacheHit;

    const agent = this.agentStates.get(this.agentKey(task.agentId, task.round));
    if (agent) {
      if (task.category === 'model') agent.modelCallMs += task.durationMs;
      else if (task.category === 'retry') agent.retryMs += task.durationMs;
      else if (task.category === 'toolchain') agent.toolchainMs += task.durationMs;
      if (task.cacheHit) agent.cacheHits += 1;
    }
    return { ...task };
  }

  recordInstantTask(params: {
    agentId: string;
    agentName: string;
    round: number;
    stageId?: OrchestratorStageId;
    name: string;
    category: TaskTimingCategory;
    durationMs: number;
    status?: 'completed' | 'failed' | 'skipped';
    cacheHit?: boolean;
    detail?: string;
  }): TaskTimingRecord {
    const now = Date.now();
    const dur = roundWholeMs(Math.max(0, params.durationMs));
    const state = this.agentStates.get(this.agentKey(params.agentId, params.round));
    const task: InternalTaskState = {
      id: `tt-${crypto.randomUUID().slice(0, 8)}`,
      runId: this.runId,
      executionId: state?.executionId,
      agentId: params.agentId,
      agentName: params.agentName,
      round: params.round,
      stageId: params.stageId || this.currentStageId,
      name: params.name,
      category: params.category,
      startedAt: new Date(Math.max(0, now - dur)).toISOString(),
      finishedAt: new Date(now).toISOString(),
      startedMono: performance.now() - dur,
      durationMs: dur,
      status: params.status || 'completed',
      cacheHit: params.cacheHit,
      detail: params.detail,
    };
    this.tasks.push(task);
    if (state) {
      if (params.category === 'toolchain') state.toolchainMs += dur;
      if (params.category === 'model') state.modelCallMs += dur;
      if (params.category === 'retry') state.retryMs += dur;
      if (params.cacheHit) state.cacheHits += 1;
    }
    return { ...task };
  }

  startWait(params: {
    agentId: string;
    agentName: string;
    round: number;
    waitingOnAgentIds: string[];
    reason: string;
    necessary: boolean;
    stageId?: OrchestratorStageId;
  }): string {
    const wait: InternalWaitState = {
      id: `wait-${crypto.randomUUID().slice(0, 8)}`,
      agentId: params.agentId,
      agentName: params.agentName,
      stageId: params.stageId || this.currentStageId,
      waitingOnAgentIds: [...params.waitingOnAgentIds],
      blockingAgentId: params.waitingOnAgentIds[0],
      reason: params.reason,
      necessary: params.necessary,
      startedAt: new Date().toISOString(),
      startedMono: performance.now(),
      durationMs: 0,
    };
    this.waits.push(wait);
    return wait.id;
  }

  releaseWait(waitId: string, blockingAgentId?: string): WaitBlockageRecord | undefined {
    const wait = this.waits.find((w) => w.id === waitId);
    if (!wait || wait.releasedAt) return wait ? { ...wait } : undefined;
    const nowMono = performance.now();
    wait.releasedAt = new Date().toISOString();
    wait.durationMs = roundWholeMs(Math.max(0, nowMono - wait.startedMono));
    if (blockingAgentId) wait.blockingAgentId = blockingAgentId;

    for (const st of this.agentStates.values()) {
      if (st.agentId === wait.agentId && !st.finishedAt) {
        st.waitMs += wait.durationMs;
      }
    }
    return { ...wait };
  }

  recordError(params: {
    agentId: string;
    agentName: string;
    relatedTask: string;
    errorType: string;
    originalMessage: string;
    stageId?: OrchestratorStageId;
    attempts?: number;
  }): ErrorChronometryRecord {
    this.errorSeq += 1;
    const errorId = `ERROR #${String(this.errorSeq).padStart(3, '0')}`;
    const stId = params.stageId || this.currentStageId;
    const nowIso = new Date().toISOString();
    const nowMono = performance.now();
    const rec: InternalErrorState = {
      errorId,
      occurredAt: nowIso,
      occurredMono: nowMono,
      recoveryStartedMono: nowMono,
      agentId: params.agentId,
      agentName: params.agentName,
      relatedTask: params.relatedTask,
      errorType: params.errorType || 'unknown_error',
      originalMessage: redactSecrets(params.originalMessage || ''),
      stageId: stId,
      stageLabel: stageLabelFor(stId),
      attempts: Math.max(1, params.attempts || 1),
      recoveryDurationMs: 0,
      totalToResolveMs: 0,
      outcome: 'PENDIENTE',
    };
    this.errors.push(rec);
    return this.toErrorRecord(rec);
  }

  updateErrorResolution(
    errorId: string,
    outcome: ErrorRecoveryOutcome,
    attempts?: number
  ): ErrorChronometryRecord | undefined {
    const err = this.errors.find((e) => e.errorId === errorId);
    if (!err) return undefined;
    const nowMono = performance.now();
    err.resolvedAt = new Date().toISOString();
    err.recoveryDurationMs = roundWholeMs(Math.max(0, nowMono - err.recoveryStartedMono));
    err.totalToResolveMs = roundWholeMs(Math.max(0, nowMono - err.occurredMono));
    err.outcome = outcome;
    if (attempts !== undefined) err.attempts = Math.max(err.attempts, attempts);
    return this.toErrorRecord(err);
  }

  finishRun(status: 'completed' | 'error' | 'cancelled'): RunTelemetrySnapshot {
    const nowIso = new Date().toISOString();
    const nowMono = performance.now();
    if (!this.finishedAt) {
      this.finishedAt = nowIso;
      this.finishedMono = nowMono;
    }
    this.projectStatus = status;

    // Close open waits cleanly
    for (const w of this.waits) {
      if (!w.releasedAt) {
        w.releasedAt = nowIso;
        w.durationMs = roundWholeMs(Math.max(0, nowMono - w.startedMono));
      }
    }

    // Close running tasks cleanly
    for (const t of this.tasks) {
      if (t.status === 'running') {
        t.finishedAt = nowIso;
        t.durationMs = roundWholeMs(Math.max(0, nowMono - t.startedMono));
        t.status = status === 'completed' ? 'completed' : 'failed';
      }
    }

    // Close open stages
    for (const st of this.stages.values()) {
      if (st.status === 'running') {
        const elapsed = st.startedMono !== undefined ? Math.max(0, nowMono - st.startedMono) : 0;
        st.accumulatedMs += elapsed;
        st.durationMs = roundWholeMs(st.accumulatedMs);
        st.finishedAt = nowIso;
        st.startedMono = undefined;
        st.status = status === 'error' && st.id === this.currentStageId ? 'failed' : 'completed';
      } else if (st.status === 'pending') {
        st.status = 'skipped';
      }
    }

    return this.snapshot();
  }

  private toAgentRecord(st: InternalAgentState): AgentTimingRecord {
    const nowMono = performance.now();
    const durationMs =
      st.finishedAt || st.startedMono === undefined
        ? st.durationMs
        : roundWholeMs(Math.max(0, nowMono - st.startedMono));
    const processingMs = roundWholeMs(Math.max(0, durationMs - st.retryMs));
    return {
      executionId: st.executionId,
      agentId: st.agentId,
      agentName: st.agentName,
      role: st.role,
      specializedRole: st.specializedRole,
      round: st.round,
      waveIndex: st.waveIndex,
      startedAt: st.startedAt,
      finishedAt: st.finishedAt,
      durationMs,
      processingMs,
      waitMs: st.waitMs,
      modelCallMs: st.modelCallMs,
      retryMs: st.retryMs,
      toolchainMs: st.toolchainMs,
      finalStatus: st.finalStatus,
      cacheHits: st.cacheHits,
    };
  }

  private toErrorRecord(e: InternalErrorState): ErrorChronometryRecord {
    return {
      errorId: e.errorId,
      occurredAt: e.occurredAt,
      resolvedAt: e.resolvedAt,
      agentId: e.agentId,
      agentName: e.agentName,
      relatedTask: e.relatedTask,
      errorType: e.errorType,
      originalMessage: e.originalMessage,
      stageId: e.stageId,
      stageLabel: e.stageLabel,
      attempts: e.attempts,
      recoveryDurationMs: e.recoveryDurationMs,
      totalToResolveMs: e.totalToResolveMs,
      outcome: e.outcome,
    };
  }

  snapshot(): RunTelemetrySnapshot {
    const nowMono = performance.now();
    const nowIso = new Date().toISOString();
    const projectDurationMs =
      this.finishedMono !== undefined
        ? roundWholeMs(Math.max(0, this.finishedMono - this.startedMono))
        : roundWholeMs(Math.max(0, nowMono - this.startedMono));

    const stages: StageTimingRecord[] = ORCHESTRATOR_STAGES.map((def) => {
      const st = this.stages.get(def.id)!;
      const liveMs =
        st.status === 'running' && st.startedMono !== undefined
          ? roundWholeMs(st.accumulatedMs + Math.max(0, nowMono - st.startedMono))
          : st.durationMs;
      return {
        id: st.id,
        order: st.order,
        label: st.label,
        status: st.status,
        startedAt: st.startedAt,
        finishedAt: st.finishedAt,
        durationMs: liveMs,
        note: st.note,
      };
    });

    const agents = Array.from(this.agentStates.values()).map((st) => this.toAgentRecord(st));
    const waits: WaitBlockageRecord[] = this.waits.map((w) => ({
      id: w.id,
      agentId: w.agentId,
      agentName: w.agentName,
      taskId: w.taskId,
      stageId: w.stageId,
      waitingOnAgentIds: w.waitingOnAgentIds,
      blockingAgentId: w.blockingAgentId,
      reason: w.reason,
      necessary: w.necessary,
      startedAt: w.startedAt,
      releasedAt: w.releasedAt,
      durationMs: w.releasedAt
        ? w.durationMs
        : roundWholeMs(Math.max(0, nowMono - w.startedMono)),
    }));
    const tasks: TaskTimingRecord[] = this.tasks.map((t) => ({
      id: t.id,
      runId: t.runId,
      executionId: t.executionId,
      agentId: t.agentId,
      agentName: t.agentName,
      round: t.round,
      stageId: t.stageId,
      name: t.name,
      category: t.category,
      startedAt: t.startedAt,
      finishedAt: t.finishedAt,
      durationMs:
        t.status === 'running'
          ? roundWholeMs(Math.max(0, nowMono - t.startedMono))
          : t.durationMs,
      status: t.status,
      cacheHit: t.cacheHit,
      detail: t.detail,
    }));
    const errors = this.errors.map((e) => this.toErrorRecord(e));

    const summedAgentWorkMs = agents.reduce((sum, a) => sum + a.durationMs, 0);
    const parallelismFactor =
      projectDurationMs > 0
        ? Math.round((summedAgentWorkMs / projectDurationMs) * 100) / 100
        : 1;

    const executedAgents = agents.filter(
      (a) => a.durationMs > 0 && (a.finalStatus === 'completed' || a.finalStatus === 'error')
    );
    const sortedBySpeed = [...executedAgents].sort((a, b) => a.durationMs - b.durationMs);
    const fastestAgent =
      sortedBySpeed.length > 0
        ? {
            agentId: sortedBySpeed[0].agentId,
            agentName: sortedBySpeed[0].agentName,
            durationMs: sortedBySpeed[0].durationMs,
          }
        : null;
    const slowestAgent =
      sortedBySpeed.length > 0
        ? {
            agentId: sortedBySpeed[sortedBySpeed.length - 1].agentId,
            agentName: sortedBySpeed[sortedBySpeed.length - 1].agentName,
            durationMs: sortedBySpeed[sortedBySpeed.length - 1].durationMs,
          }
        : null;

    const executedStages = stages
      .filter((s) => s.durationMs > 0 && s.status !== 'skipped')
      .sort((a, b) => b.durationMs - a.durationMs);
    const slowestStage =
      executedStages.length > 0
        ? {
            stageId: executedStages[0].id,
            label: executedStages[0].label,
            durationMs: executedStages[0].durationMs,
          }
        : null;

    const waitByAgent = new Map<string, { agentId: string; agentName: string; waitMs: number }>();
    for (const w of waits) {
      const cur = waitByAgent.get(w.agentId) || {
        agentId: w.agentId,
        agentName: w.agentName,
        waitMs: 0,
      };
      cur.waitMs += w.durationMs;
      waitByAgent.set(w.agentId, cur);
    }
    const mostBlockedList = Array.from(waitByAgent.values()).sort((a, b) => b.waitMs - a.waitMs);
    const mostBlockedAgent = mostBlockedList.length > 0 && mostBlockedList[0].waitMs > 0
      ? mostBlockedList[0]
      : null;

    const totalModelCallMs = agents.reduce((s, a) => s + a.modelCallMs, 0);
    const totalToolchainMs = agents.reduce((s, a) => s + a.toolchainMs, 0);
    const totalRetryMs = agents.reduce((s, a) => s + a.retryMs, 0);
    const totalWaitMs = waits.reduce((s, w) => s + w.durationMs, 0);
    const avoidableWaitMs = waits
      .filter((w) => !w.necessary)
      .reduce((s, w) => s + w.durationMs, 0);
    const sharedCacheHits = agents.reduce((s, a) => s + a.cacheHits, 0);

    const bottlenecks: string[] = [];
    if (slowestAgent && projectDurationMs > 0 && slowestAgent.durationMs > projectDurationMs * 0.65) {
      bottlenecks.push(
        `${slowestAgent.agentName} concentró ${Math.round((slowestAgent.durationMs / projectDurationMs) * 100)}% del tiempo total (${slowestAgent.durationMs} ms).`
      );
    }
    if (avoidableWaitMs > 200) {
      bottlenecks.push(`Se detectaron ${avoidableWaitMs} ms de espera evitable entre dependencias.`);
    }
    if (totalRetryMs > 0) {
      bottlenecks.push(`Reintentos y recuperación consumieron ${totalRetryMs} ms adicionales.`);
    }
    if (slowestStage) {
      bottlenecks.push(`Etapa dominante: ${slowestStage.label} (${slowestStage.durationMs} ms).`);
    }

    const performanceReport: PerformanceBottleneckReport = {
      fastestAgent,
      slowestAgent,
      slowestStage,
      mostBlockedAgent,
      totalModelCallMs,
      totalToolchainMs,
      totalRetryMs,
      totalWaitMs,
      avoidableWaitMs,
      sharedCacheHits,
      bottlenecks,
    };

    return {
      runId: this.runId,
      sessionId: this.sessionId,
      instructionSummary: this.instructionSummary,
      mode: this.mode,
      complexityLevel: this.complexityLevel,
      currentStageId: this.currentStageId,
      project: {
        projectName: this.projectName,
        status: this.projectStatus,
        startedAt: this.startedAt,
        finishedAt: this.finishedAt,
        durationMs: projectDurationMs,
        summedAgentWorkMs,
        parallelismFactor,
        serverTimestamp: nowIso,
      },
      stages,
      agents,
      tasks,
      waits,
      errors,
      performance: performanceReport,
    };
  }
}

export function compareTelemetryRuns(
  current: RunTelemetrySnapshot,
  baseline: RunTelemetrySnapshot
): RunComparisonDelta {
  const baselineMs = Math.max(0, baseline.project.durationMs);
  const currentMs = Math.max(0, current.project.durationMs);
  const deltaMs = currentMs - baselineMs;
  const speedupPct =
    baselineMs > 0
      ? Math.round(((baselineMs - currentMs) / baselineMs) * 1000) / 10
      : 0;
  const stageDeltas = ORCHESTRATOR_STAGES.map((def) => {
    const c = current.stages.find((s) => s.id === def.id)?.durationMs || 0;
    const b = baseline.stages.find((s) => s.id === def.id)?.durationMs || 0;
    return {
      stageId: def.id,
      label: def.label,
      currentMs: c,
      baselineMs: b,
      deltaMs: c - b,
    };
  });
  return {
    currentRunId: current.runId,
    baselineRunId: baseline.runId,
    currentDurationMs: currentMs,
    baselineDurationMs: baselineMs,
    durationDeltaMs: deltaMs,
    speedupPct,
    wallClockSavedMs: Math.max(0, baselineMs - currentMs),
    waitDeltaMs: roundMs(
      current.performance.totalWaitMs - baseline.performance.totalWaitMs
    ),
    errorsCurrent: current.errors.length,
    errorsBaseline: baseline.errors.length,
    cacheHitsCurrent: current.performance.sharedCacheHits,
    cacheHitsBaseline: baseline.performance.sharedCacheHits,
    stageDeltas,
  };
}

export class ChronometryStore {
  private readonly filePath: string;
  private runs: RunTelemetrySnapshot[];

  constructor(dataRoot = STUDIO_DATA_ROOT) {
    this.filePath = path.join(dataRoot, 'global-run-telemetry.json');
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf-8'));
        this.runs = Array.isArray(parsed) ? (parsed as RunTelemetrySnapshot[]) : [];
      } else {
        this.runs = [];
      }
    } catch {
      this.runs = [];
    }
  }

  private persist(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    if (this.runs.length > 60) {
      this.runs.length = 60;
    }
    const tmp = `${this.filePath}.tmp-${crypto.randomUUID()}`;
    fs.writeFileSync(tmp, JSON.stringify(this.runs, null, 2), 'utf-8');
    fs.renameSync(tmp, this.filePath);
  }

  saveSnapshot(snapshot: RunTelemetrySnapshot): void {
    const idx = this.runs.findIndex((r) => r.runId === snapshot.runId);
    if (idx >= 0) {
      this.runs[idx] = snapshot;
    } else {
      this.runs.unshift(snapshot);
    }
    this.persist();
  }

  getRun(runId: string): RunTelemetrySnapshot | undefined {
    return this.runs.find((r) => r.runId === runId);
  }

  listRuns(limit = 30): RunTelemetrySnapshot[] {
    return this.runs.slice(0, Math.max(1, Math.min(60, limit)));
  }
}
