import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import { AgentTools, CodingAgent } from './agent.ts';
import { compactMessagesForBudget } from './contextBudgetManager.ts';
import { redactSecrets } from './cryptoVault.ts';
import { ConsensusEngine } from './engineering/consensus/engine.ts';
import type { ContinuousLearningEngine } from './engineering/learning/engine.ts';
import type {
  ConsensusEvaluation,
  ConsensusProposalInput,
  RepairOutcomeStatus,
  StagedRepairPatch,
} from './engineering/types.ts';
import type { ExecutionHistoryStore } from './executionHistory.ts';
import type { IntelligenceLogCenter } from './intelligenceLogs.ts';
import { runMultiLanguageAudit } from './languageDiagnostics.ts';
import type { ProviderRegistry } from './providers.ts';
import type { TaskContinuityManager } from './taskContinuity.ts';
import type {
  AiErrorCategory,
  ConsultedModelOpinion,
  ExecutedRepairChange,
  IncidentOrigin,
  IntelligenceIncidentRecord,
  IntelligenceSeverity,
  VerificationResultSummary,
} from './types.ts';
import { classifyAiError, type UsageTracker } from './usageTracker.ts';
import type { WorkspaceManager } from './workspace.ts';

export interface SupervisorDiagnosis {
  errorType: AiErrorCategory | string;
  origin: IncidentOrigin;
  severity: IntelligenceSeverity;
  cancellationKind: 'user' | 'timeout' | 'internal' | 'none';
  probableCause: string;
  diagnosis: string;
  proposedSolution: string;
  shouldAutoRetry: boolean;
  recommendedDelayMs: number;
  recommendedAction:
    | 'none_user_cancelled'
    | 'retry_with_backoff_and_switch'
    | 'compact_context_and_resume'
    | 'switch_provider_or_model'
    | 'rotate_key_or_switch_provider'
    | 'repair_code_consensus'
    | 'escalate_to_user';
}

export interface RepairExecutionOptions {
  incidentId?: string;
  taskDescription?: string;
  projectPath?: string;
  ownerUid?: string;
  freeModeOnly?: boolean;
  allowPaid?: boolean;
  approvedWrite?: boolean;
  approvedExec?: boolean;
  maxConsultedModels?: number;
  expectedPatchHash?: string;
}

function safeJsonExtract(raw: string): Record<string, unknown> | null {
  const cleaned = String(raw || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();
  if (!cleaned) return null;
  for (const match of cleaned.matchAll(/```(?:json)?\s*([\s\S]*?)\s*```/g)) {
    try {
      return JSON.parse(match[1].trim()) as Record<string, unknown>;
    } catch {
      // try next block
    }
  }
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try {
      return JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  return null;
}

export class MinatoAutonomousSupervisor {
  readonly logs: IntelligenceLogCenter;
  readonly continuity: TaskContinuityManager;
  private readonly providers: ProviderRegistry;
  private readonly workspace: WorkspaceManager;
  private readonly usageTracker?: UsageTracker;

  constructor(params: {
    logs: IntelligenceLogCenter;
    continuity: TaskContinuityManager;
    providers: ProviderRegistry;
    workspace: WorkspaceManager;
    usageTracker?: UsageTracker;
  }) {
    this.logs = params.logs;
    this.continuity = params.continuity;
    this.providers = params.providers;
    this.workspace = params.workspace;
    this.usageTracker = params.usageTracker;
  }

  diagnoseFailure(
    rawError: string,
    context?: {
      providerName?: string;
      modelId?: string;
      operation?: string;
      componentOrFile?: string;
      cancelledByUser?: boolean;
      internalAbort?: boolean;
      timeoutTriggered?: boolean;
    }
  ): SupervisorDiagnosis {
    const cleanErr = redactSecrets(rawError || 'Error sin detalle técnico.');
    const lower = cleanErr.toLowerCase();

    if (context?.cancelledByUser) {
      return {
        errorType: 'user_cancelled',
        origin: 'user',
        severity: 'info',
        cancellationKind: 'user',
        probableCause: 'El usuario detuvo o canceló manualmente la operación activa.',
        diagnosis:
          'Cancelación explícita iniciada por el usuario. La integridad de los datos parciales y checkpoints fue preservada.',
        proposedSolution:
          'No reiniciar automáticamente. Esperar instrucción manual o reanudación explícita si el usuario decide continuar.',
        shouldAutoRetry: false,
        recommendedDelayMs: 0,
        recommendedAction: 'none_user_cancelled',
      };
    }

    if (context?.timeoutTriggered) {
      return {
        errorType: 'timeout',
        origin: 'provider',
        severity: 'warning',
        cancellationKind: 'timeout',
        probableCause: `El proveedor "${context.providerName || '-'}" o modelo "${context.modelId || '-'}" superó el tiempo límite sin completar la respuesta.`,
        diagnosis:
          'Timeout operativo detectado durante inferencia o streaming. Puede deberse a congestión temporal o modelo bloqueado.',
        proposedSolution:
          'Aplicar reintento con espera progresiva y cambiar a un modelo o proveedor saludable si persiste.',
        shouldAutoRetry: true,
        recommendedDelayMs: 1200,
        recommendedAction: 'retry_with_backoff_and_switch',
      };
    }

    if (context?.internalAbort) {
      return {
        errorType: 'internal_abort',
        origin: 'system',
        severity: 'warning',
        cancellationKind: 'internal',
        probableCause: 'Aborto interno del coordinador o cierre de canal antes de completar.',
        diagnosis:
          'El stream o proceso se interrumpió internamente sin cancelación directa del usuario.',
        proposedSolution:
          'Reanudar desde el último checkpoint válido verificando el presupuesto de reintentos.',
        shouldAutoRetry: true,
        recommendedDelayMs: 800,
        recommendedAction: 'retry_with_backoff_and_switch',
      };
    }

    if (
      context?.componentOrFile?.startsWith('ui:') ||
      /\b(errorboundary|unhandledrejection|dynamically imported module|chunkloaderror)\b/i.test(lower)
    ) {
      return {
        errorType: 'ui_runtime_error',
        origin: 'ui',
        severity: 'error',
        cancellationKind: 'none',
        probableCause: 'Excepción de renderizado React, carga de módulo o estado inconsistente en UI.',
        diagnosis: `Error capturado en la interfaz (${context?.componentOrFile || 'React UI'}).`,
        proposedSolution:
          'Inspeccionar componente afectado, validar estado y generar paquete diagnóstico si persiste.',
        shouldAutoRetry: false,
        recommendedDelayMs: 0,
        recommendedAction: 'repair_code_consensus',
      };
    }

    // Syntax / Runtime / Database / Project error heuristics
    if (
      /\b(syntaxerror|referenceerror|typeerror|ts\d{4}|cannot find module|unexpected token|indentationerror|py_compile)\b/i.test(
        lower
      )
    ) {
      return {
        errorType: 'code_syntax_or_runtime',
        origin: 'project',
        severity: 'error',
        cancellationKind: 'none',
        probableCause:
          'Error de sintaxis, tipado o referencia en código fuente del proyecto o componente.',
        diagnosis: `El supervisor identificó un fallo estructural/runtime en ${context?.componentOrFile || 'el proyecto'}: ${cleanErr.slice(0, 220)}`,
        proposedSolution:
          'Ejecutar el Motor de Autorreparación Multiagente (análisis estático + consulta multimodelo + consenso + parche con rollback).',
        shouldAutoRetry: false,
        recommendedDelayMs: 0,
        recommendedAction: 'repair_code_consensus',
      };
    }

    if (/\b(sqlite|postgres|mysql|foreign key|constraint|migration|database|sql)\b/i.test(lower)) {
      return {
        errorType: 'database_error',
        origin: 'database',
        severity: 'critical',
        cancellationKind: 'none',
        probableCause: 'Fallo de integridad referencial, migración o consulta de base de datos.',
        diagnosis: `Incidencia de base de datos detectada en ${context?.componentOrFile || 'módulo DB'}.`,
        proposedSolution:
          'Validar esquema, claves foráneas y respaldo previo mediante DbArchitect antes de aplicar cambios.',
        shouldAutoRetry: false,
        recommendedDelayMs: 0,
        recommendedAction: 'escalate_to_user',
      };
    }

    const aiCat = classifyAiError(cleanErr);
    switch (aiCat) {
      case 'invalid_key':
        return {
          errorType: aiCat,
          origin: 'provider',
          severity: 'critical',
          cancellationKind: 'none',
          probableCause: `La API Key del proveedor "${context?.providerName || '-'}" es inválida, expiró o carece de permisos.`,
          diagnosis:
            'El error proviene del proveedor por credenciales inválidas o no autorizadas (401/403).',
          proposedSolution:
            'Rotar a una clave de respaldo configurada o cambiar automáticamente a otro proveedor compatible habilitado.',
          shouldAutoRetry: true,
          recommendedDelayMs: 400,
          recommendedAction: 'rotate_key_or_switch_provider',
        };
      case 'quota_exhausted':
        return {
          errorType: aiCat,
          origin: 'provider',
          severity: 'warning',
          cancellationKind: 'none',
          probableCause: `Cuota o saldo agotado en el proveedor "${context?.providerName || '-'}" para el modelo "${context?.modelId || '-'}".`,
          diagnosis:
            'Límite de cuenta/créditos alcanzado en el proveedor upstream (no es un bug del proyecto local).',
          proposedSolution:
            'Cambiar a un modelo o proveedor gratuito alternativo disponible sin perder el progreso de la tarea.',
          shouldAutoRetry: true,
          recommendedDelayMs: 500,
          recommendedAction: 'switch_provider_or_model',
        };
      case 'rate_limit':
        return {
          errorType: aiCat,
          origin: 'provider',
          severity: 'warning',
          cancellationKind: 'none',
          probableCause: `Límite de velocidad (RPM/TPM) o saturación temporal en "${context?.providerName || '-'}".`,
          diagnosis: 'Peticiones demasiado rápidas o saturación momentánea upstream (HTTP 429/503).',
          proposedSolution:
            'Esperar con backoff progresivo o enrutar temporalmente hacia otro proveedor con capacidad libre.',
          shouldAutoRetry: true,
          recommendedDelayMs: 1500,
          recommendedAction: 'retry_with_backoff_and_switch',
        };
      case 'context_too_large':
        return {
          errorType: aiCat,
          origin: 'model',
          severity: 'warning',
          cancellationKind: 'none',
          probableCause: `El tamaño del prompt/contexto excedió la ventana o TPM del modelo "${context?.modelId || '-'}".`,
          diagnosis:
            'Exceso de tokens en el mensaje o archivos adjuntos para el límite del modelo actual.',
          proposedSolution:
            'Resumir/compactar el contexto en modo compacto y reintentar o cambiar a un modelo de mayor ventana.',
          shouldAutoRetry: true,
          recommendedDelayMs: 300,
          recommendedAction: 'compact_context_and_resume',
        };
      case 'model_unavailable':
        return {
          errorType: aiCat,
          origin: 'model',
          severity: 'error',
          cancellationKind: 'none',
          probableCause: `El modelo "${context?.modelId || '-'}" no existe, fue retirado o no es compatible con chat en "${context?.providerName || '-'}".`,
          diagnosis:
            'Desfase entre el ID de modelo configurado y los modelos activos del proveedor.',
          proposedSolution:
            'Reemplazar por un modelo activo del mismo proveedor o realizar fallback hacia otro proveedor compatible.',
          shouldAutoRetry: true,
          recommendedDelayMs: 300,
          recommendedAction: 'switch_provider_or_model',
        };
      case 'connection_error':
        return {
          errorType: aiCat,
          origin: 'provider',
          severity: 'error',
          cancellationKind: 'none',
          probableCause: `No se pudo establecer conexión con "${context?.providerName || '-'}" (servicio local apagado o red bloqueada).`,
          diagnosis: 'Fallo de conectividad o resolución de red hacia el endpoint del proveedor.',
          proposedSolution:
            'Verificar si Ollama/LM Studio está activo o conmutar a un proveedor remoto disponible.',
          shouldAutoRetry: true,
          recommendedDelayMs: 1000,
          recommendedAction: 'switch_provider_or_model',
        };
      case 'timeout':
        return {
          errorType: 'timeout',
          origin: 'provider',
          severity: 'warning',
          cancellationKind: 'timeout',
          probableCause: `Tiempo de espera agotado comunicando con ${context?.providerName || 'proveedor'}/${context?.modelId || 'modelo'}.`,
          diagnosis: 'El proveedor o stream dejó de responder dentro del umbral configurado.',
          proposedSolution: 'Reintentar con backoff progresivo y cambiar de modelo si vuelve a expirar.',
          shouldAutoRetry: true,
          recommendedDelayMs: 1200,
          recommendedAction: 'retry_with_backoff_and_switch',
        };
      case 'empty_or_malformed':
        return {
          errorType: aiCat,
          origin: 'model',
          severity: 'warning',
          cancellationKind: 'none',
          probableCause: `El modelo "${context?.modelId || '-'}" devolvió una respuesta vacía o formato inválido.`,
          diagnosis: 'Respuesta incompleta o JSON/stream malformado del modelo.',
          proposedSolution: 'Reintentar con otro modelo o proveedor compatible.',
          shouldAutoRetry: true,
          recommendedDelayMs: 500,
          recommendedAction: 'switch_provider_or_model',
        };
      case 'incompatible_tools':
        return {
          errorType: aiCat,
          origin: 'tool',
          severity: 'error',
          cancellationKind: 'none',
          probableCause: 'El modelo o entorno no soporta la herramienta invocada.',
          diagnosis: 'Incompatibilidad entre las herramientas solicitadas por el agente y la capacidad del modelo.',
          proposedSolution: 'Reasignar la subtarea a un modelo con capacidades compatibles.',
          shouldAutoRetry: true,
          recommendedDelayMs: 300,
          recommendedAction: 'switch_provider_or_model',
        };
      case 'user_cancelled':
        return {
          errorType: 'user_cancelled',
          origin: 'user',
          severity: 'info',
          cancellationKind: 'user',
          probableCause: 'Cancelación solicitada por el usuario.',
          diagnosis: 'Ejecución detenida voluntariamente por el usuario.',
          proposedSolution: 'Mantener estado actual y no reintentar automáticamente.',
          shouldAutoRetry: false,
          recommendedDelayMs: 0,
          recommendedAction: 'none_user_cancelled',
        };
      default:
        return {
          errorType: aiCat || 'unknown',
          origin: 'agent',
          severity: 'error',
          cancellationKind: 'none',
          probableCause: `Error operativo no clasificado en ${context?.componentOrFile || 'operación'}.`,
          diagnosis: cleanErr.slice(0, 300),
          proposedSolution:
            'Analizar el contexto técnico completo y consultar modelos disponibles para diagnóstico.',
          shouldAutoRetry: false,
          recommendedDelayMs: 0,
          recommendedAction: 'escalate_to_user',
        };
    }
  }

  observeIncident(params: {
    agentName: string;
    providerName?: string;
    modelId?: string;
    operation: string;
    componentOrFile: string;
    rawError: string;
    durationMs?: number;
    runId?: string;
    taskId?: string;
    sessionId?: string;
    cancelledByUser?: boolean;
    internalAbort?: boolean;
    timeoutTriggered?: boolean;
    executedChanges?: ExecutedRepairChange[];
    resolved?: boolean;
    retryCount?: number;
    maxRetries?: number;
    ownerUid?: string;
  }): { record: IntelligenceIncidentRecord; diagnosis: SupervisorDiagnosis } {
    const diag = this.diagnoseFailure(params.rawError, {
      providerName: params.providerName,
      modelId: params.modelId,
      operation: params.operation,
      componentOrFile: params.componentOrFile,
      cancelledByUser: params.cancelledByUser,
      internalAbort: params.internalAbort,
      timeoutTriggered: params.timeoutTriggered,
    });

    const isFinalResolved =
      Boolean(params.resolved) || diag.errorType === 'user_cancelled';

    const record = this.logs.recordIncident({
      ownerUid: params.ownerUid?.trim() || 'system',
      agentName: params.agentName,
      providerName: params.providerName || '-',
      modelId: params.modelId || '-',
      operation: params.operation,
      componentOrFile: params.componentOrFile,
      errorType: diag.errorType,
      originalTechnicalMessage: redactSecrets(params.rawError),
      probableCause: diag.probableCause,
      diagnosis: diag.diagnosis,
      proposedSolution: diag.proposedSolution,
      executedChanges: params.executedChanges || [],
      finalStatus: isFinalResolved ? 'resolved' : 'pending',
      durationMs: params.durationMs || 0,
      severity: diag.severity,
      origin: diag.origin,
      runId: params.runId,
      taskId: params.taskId,
      sessionId: params.sessionId,
      retryCount: params.retryCount ?? 0,
      maxRetries: params.maxRetries ?? 3,
      cancellationKind: diag.cancellationKind,
    });

    return { record, diagnosis: diag };
  }

  logInfo(params: {
    agentName: string;
    providerName?: string;
    modelId?: string;
    operation: string;
    componentOrFile?: string;
    message: string;
    durationMs?: number;
    runId?: string;
    taskId?: string;
    sessionId?: string;
    ownerUid?: string;
  }): IntelligenceIncidentRecord {
    return this.logs.recordIncident({
      ownerUid: params.ownerUid?.trim() || 'system',
      agentName: params.agentName,
      providerName: params.providerName || '-',
      modelId: params.modelId || '-',
      operation: params.operation,
      componentOrFile: params.componentOrFile || 'system',
      errorType: 'info_event',
      originalTechnicalMessage: redactSecrets(params.message),
      probableCause: 'Operación normal registrada por MINATO AUTONOMOUS SUPERVISOR.',
      diagnosis: 'Sin anomalías.',
      proposedSolution: 'Ninguna acción requerida.',
      finalStatus: 'resolved',
      durationMs: params.durationMs || 0,
      severity: 'info',
      origin: 'system',
      runId: params.runId,
      taskId: params.taskId,
      sessionId: params.sessionId,
    });
  }
}

const STAGED_PATCH_CACHE_TTL_MS = 30 * 60 * 1000;
const STAGED_PATCH_CACHE_MAX = 100;

interface CachedStagedRepair {
  patchHash: string;
  ownerUid: string;
  projectRoot: string;
  createdAt: number;
  summary: string;
  providerName: string;
  modelId: string;
  diagnosis: string;
  consultedModels: ConsultedModelOpinion[];
  consensus: ReturnType<ConsensusEngine['evaluate']>;
  proposals: Array<{
    path: string;
    action: 'modify' | 'create';
    content: string;
    existed: boolean;
    originalHash: string | null;
  }>;
}

export class MinatoAutonomousRepairEngine {
  private readonly supervisor: MinatoAutonomousSupervisor;
  private readonly providers: ProviderRegistry;
  private readonly workspace: WorkspaceManager;
  private readonly usageTracker?: UsageTracker;
  private readonly learning?: ContinuousLearningEngine;
  private readonly executionHistory?: ExecutionHistoryStore;
  private readonly stagedPatchCache = new Map<string, CachedStagedRepair>();

  constructor(params: {
    supervisor: MinatoAutonomousSupervisor;
    providers: ProviderRegistry;
    workspace: WorkspaceManager;
    usageTracker?: UsageTracker;
    learning?: ContinuousLearningEngine;
    executionHistory?: ExecutionHistoryStore;
  }) {
    this.supervisor = params.supervisor;
    this.providers = params.providers;
    this.workspace = params.workspace;
    this.usageTracker = params.usageTracker;
    this.learning = params.learning;
    this.executionHistory = params.executionHistory;
  }

  /**
   * Lists distinct (providerName, modelId) candidates available right now,
   * prioritizing free / healthy tiers without confusing provider vs model.
   */
  selectConsultationTargets(
    freeModeOnly: boolean,
    allowPaid: boolean,
    maxTargets = 3,
    ownerUid?: string
  ): Array<{ providerName: string; modelId: string; isFree: boolean }> {
    const publicProviders = this.providers.listPublic(ownerUid);
    const candidates: Array<{
      providerName: string;
      modelId: string;
      isFree: boolean;
      score: number;
    }> = [];

    for (const p of publicProviders) {
      if (!p.enabled) continue;
      const isLocal =
        p.type === 'ollama' ||
        p.url.includes('127.0.0.1') ||
        p.url.includes('localhost') ||
        p.url.includes('gen.pollinations.ai');
      const hasUsableBackup = (p.backupKeys || []).some(
        (b) => b.enabled !== false && !b.exhausted && b.status !== 'invalid_key' && b.status !== 'disabled'
      );
      if (!p.hasKey && !hasUsableBackup && !isLocal) continue;
      const poolHealthy = this.providers.hasHealthyKey(p.name, ownerUid);
      if (!poolHealthy) continue;
      if (!poolHealthy && this.usageTracker?.isProviderKeyInvalid(p.name)) continue;

      const isFree =
        p.accessTier === 'free' ||
        p.accessTier === 'free_keyless' ||
        p.accessTier === 'trial' ||
        p.tier === 'free';
      if (freeModeOnly && !allowPaid && !isFree) continue;

      const cooldown = this.usageTracker?.getCooldown(p.name, p.model);
      if (cooldown && !hasUsableBackup) continue;

      candidates.push({
        providerName: p.name,
        modelId: p.model,
        isFree,
        score: (isFree ? 200 : 100) + Math.max(0, 50 - p.priority),
      });
    }

    candidates.sort((a, b) => b.score - a.score);
    return candidates.slice(0, maxTargets).map(({ providerName, modelId, isFree }) => ({
      providerName,
      modelId,
      isFree,
    }));
  }

  async stageRepairPreview(options: RepairExecutionOptions = {}): Promise<{
    incidentId?: string;
    staged: StagedRepairPatch | null;
    diagnosis: string;
    consultedModels: ConsultedModelOpinion[];
    consensus: ConsensusEvaluation;
  }> {
    const ownerUid = options.ownerUid || 'local';
    const projectRoot = options.projectPath?.trim()
      ? this.workspace.authorizeProject(options.projectPath, ownerUid)
      : this.workspace.getActivePath(ownerUid);

    const incident = options.incidentId
      ? this.supervisor.logs.getIncident(options.incidentId)
      : undefined;

    const beforeAudit = projectRoot
      ? await runMultiLanguageAudit(this.workspace, projectRoot)
      : null;

    const targets = this.selectConsultationTargets(
      options.freeModeOnly ?? true,
      options.allowPaid ?? false,
      options.maxConsultedModels ?? 3,
      ownerUid
    );

    const consultedModels: ConsultedModelOpinion[] = [];
    const candidateFixSets: Array<{
      providerName: string;
      modelId: string;
      riskScore: number;
      summary: string;
      changes: Array<{
        path: string;
        action: 'modify' | 'create';
        reason: string;
        edits?: Array<{ search: string; replace: string }>;
        content?: string;
      }>;
    }> = [];

    let projectSnippet = '';
    if (projectRoot) {
      try {
        const codingAgent = new CodingAgent(this.workspace, this.providers, ownerUid);
        const relFiles = codingAgent.selectRelevantFiles(
          `${incident?.componentOrFile || ''}\n${incident?.originalTechnicalMessage || ''}\n${options.taskDescription || ''}`,
          8
        );
        projectSnippet = JSON.stringify(
          {
            errorsBefore: beforeAudit?.fileReports
              .filter((f) => f.issues.length > 0)
              .slice(0, 12),
            files: relFiles.map((f) => ({
              path: f.path,
              content: f.content.slice(0, 6000),
            })),
          },
          null,
          2
        );
      } catch {
        projectSnippet = '';
      }
    }

    const roles: Array<'root_cause' | 'solution_proposal' | 'risk_audit'> = [
      'root_cause',
      'solution_proposal',
      'risk_audit',
    ];

    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      const consultRole = roles[i % roles.length];
      const tStart = Date.now();
      try {
        const compactedStage = compactMessagesForBudget(
          [
            {
              role: 'system',
              content: `Eres un ingeniero consultor (${consultRole}) del Motor de Autorreparación de MINATO Beta.
Analiza el incidente y el contexto del proyecto. Responde ÚNICAMENTE con JSON válido:
{
  "summary": "diagnóstico breve y causa raíz",
  "riskScore": 2,
  "confidence": 0.85,
  "proposedActions": ["acción concreta 1"],
  "changes": [
    {
      "path": "ruta/relativa.ext",
      "action": "modify",
      "reason": "por qué",
      "edits": [{"search": "fragmento exacto", "replace": "fragmento corregido"}]
    }
  ]
}
Solo propone cambios reales en formato staging sin aplicarlos.`,
            },
            {
              role: 'user',
              content: `INCIDENTE:\n${JSON.stringify({
                id: incident?.id || 'preview',
                errorType: incident?.errorType || 'manual_repair',
                componentOrFile: incident?.componentOrFile || projectRoot || 'workspace',
                message: (incident?.originalTechnicalMessage || options.taskDescription || '').slice(0, 2000),
                task: (options.taskDescription || '').slice(0, 2000),
              })}\n\nCONTEXTO PROYECTO:\n${projectSnippet.slice(0, 12_000)}`,
            },
          ],
          { providerName: target.providerName, modelId: target.modelId }
        );
        const res = await this.providers.ask(
          compactedStage.messages,
          target.providerName,
          undefined,
          {
            modelOverride: target.modelId,
            freeModeOnly: options.freeModeOnly ?? true,
            allowPaid: options.allowPaid ?? false,
            allowProviderFallback: false,
            ownerUid,
          }
        );

        const parsed = safeJsonExtract(res.response);
        const summary = String(parsed?.summary || res.response.slice(0, 260)).trim();
        const riskScore = Math.min(10, Math.max(0, Number(parsed?.riskScore ?? 3)));
        const confidence = Math.min(1, Math.max(0, Number(parsed?.confidence ?? 0.7)));
        const proposedActions = Array.isArray(parsed?.proposedActions)
          ? parsed.proposedActions.map(String).slice(0, 6)
          : [summary];

        consultedModels.push({
          providerName: res.provider,
          modelId: res.model,
          role: consultRole,
          summary: redactSecrets(summary),
          proposedActions: proposedActions.map(redactSecrets),
          riskScore,
          confidence,
          ok: true,
          durationMs: Date.now() - tStart,
        });

        if (Array.isArray(parsed?.changes) && parsed.changes.length > 0) {
          candidateFixSets.push({
            providerName: res.provider,
            modelId: res.model,
            riskScore,
            summary,
            changes: parsed.changes as Array<{
              path: string;
              action: 'modify' | 'create';
              reason: string;
              edits?: Array<{ search: string; replace: string }>;
              content?: string;
            }>,
          });
        }
      } catch (err: unknown) {
        consultedModels.push({
          providerName: target.providerName,
          modelId: target.modelId,
          role: consultRole,
          summary: '',
          proposedActions: [],
          riskScore: 10,
          confidence: 0,
          ok: false,
          durationMs: Date.now() - tStart,
          error: redactSecrets(err instanceof Error ? err.message : String(err)),
        });
      }
    }

    const validOpinions = consultedModels.filter((m) => m.ok);
    const consensusEngine = new ConsensusEngine();
    const consensus = consensusEngine.evaluate(
      validOpinions.map((op) => {
        const fix = candidateFixSets.find(
          (c) => c.providerName === op.providerName && c.modelId === op.modelId
        );
        return {
          agentId: `${op.providerName}::${op.modelId}`,
          agentName: `${op.providerName}/${op.modelId}`,
          role: op.role,
          providerName: op.providerName,
          modelId: op.modelId,
          diagnosis: op.summary,
          rootCause: op.summary,
          proposedActions: op.proposedActions,
          affectedFiles: fix ? fix.changes.map((c) => c.path) : [],
          requiredTests: [],
          evidence: op.summary ? [op.summary] : [],
          riskScore: op.riskScore,
          confidence: op.confidence,
        };
      }),
      { runId: incident?.runId }
    );

    const localNotes = beforeAudit
      ? beforeAudit.fileReports
          .filter((f) => !f.ok)
          .map(
            (f) =>
              `${f.file} (${f.language}): ${f.issues
                .filter((i) => i.severity === 'error')
                .map((i) => `L${i.line}: ${i.message}`)
                .join(' | ')}`
          )
      : [];

    const diagnosis =
      validOpinions.length > 0
        ? validOpinions.map((o) => `[${o.providerName}/${o.modelId}] ${o.summary}`).join('\n')
        : localNotes.length > 0
          ? `Diagnóstico estático local: ${localNotes.join('; ')}`
          : incident?.diagnosis || 'Sin diagnósticos ni modelos activos disponibles.';

    candidateFixSets.sort((a, b) => a.riskScore - b.riskScore);
    const chosenFix = candidateFixSets.find((c) => c.riskScore <= 7);

    if (!chosenFix || !projectRoot) {
      return {
        incidentId: incident?.id,
        staged: null,
        diagnosis,
        consultedModels,
        consensus,
      };
    }

    const resolvedProposals: Array<{
      path: string;
      action: 'modify' | 'create';
      content: string;
      originalContent: string;
      existed: boolean;
    }> = [];

    for (const ch of chosenFix.changes) {
      try {
        const abs = this.workspace.safePath(ch.path, projectRoot, false, ownerUid);
        const existed = fs.existsSync(abs) && fs.statSync(abs).isFile();
        const orig = existed ? fs.readFileSync(abs, 'utf-8') : '';
        let newContent: string | null = null;
        if (existed && Array.isArray(ch.edits) && ch.edits.length > 0) {
          newContent = CodingAgent.applyEditsToText(orig, ch.edits);
        } else if (typeof ch.content === 'string') {
          newContent = ch.content;
        }
        if (newContent === null) continue;
        resolvedProposals.push({
          path: ch.path,
          action: existed ? 'modify' : 'create',
          content: newContent,
          originalContent: orig,
          existed,
        });
      } catch {
        // skip unsafe paths
      }
    }

    if (resolvedProposals.length === 0) {
      return {
        incidentId: incident?.id,
        staged: null,
        diagnosis,
        consultedModels,
        consensus,
      };
    }

    const patchHash = crypto
      .createHash('sha256')
      .update(
        JSON.stringify(
          resolvedProposals.map((p) => ({
            path: p.path,
            action: p.action,
            content: p.content,
          }))
        )
      )
      .digest('hex');

    const files = resolvedProposals.map((p) => {
      const baseName = path.basename(p.path);
      return {
        path: p.path,
        action: p.action,
        diff: createTwoFilesPatch(
          `original/${baseName}`,
          `modificado/${baseName}`,
          p.existed ? p.originalContent : '',
          p.content,
          '',
          ''
        ),
        originalHash: p.existed
          ? crypto.createHash('sha256').update(p.originalContent, 'utf-8').digest('hex')
          : null,
        newHash: crypto.createHash('sha256').update(p.content, 'utf-8').digest('hex'),
      };
    });

    const now = Date.now();
    for (const [k, entry] of this.stagedPatchCache.entries()) {
      if (now - entry.createdAt > STAGED_PATCH_CACHE_TTL_MS) {
        this.stagedPatchCache.delete(k);
      }
    }
    if (this.stagedPatchCache.size >= STAGED_PATCH_CACHE_MAX) {
      const oldestKey = this.stagedPatchCache.keys().next().value;
      if (oldestKey) this.stagedPatchCache.delete(oldestKey);
    }
    this.stagedPatchCache.set(patchHash, {
      patchHash,
      ownerUid,
      projectRoot: path.resolve(projectRoot),
      createdAt: now,
      summary: chosenFix.summary,
      providerName: chosenFix.providerName,
      modelId: chosenFix.modelId,
      diagnosis,
      consultedModels,
      consensus,
      proposals: resolvedProposals.map((p, idx) => ({
        path: p.path,
        action: p.action,
        content: p.content,
        existed: p.existed,
        originalHash: files[idx]?.originalHash ?? null,
      })),
    });

    return {
      incidentId: incident?.id,
      staged: {
        patchHash,
        incidentId: incident?.id,
        projectPath: projectRoot,
        summary: chosenFix.summary,
        files,
        consensusStatus: consensus.status,
        createdAt: new Date(now).toISOString(),
      },
      diagnosis,
      consultedModels,
      consensus,
    };
  }

  async runRepairCycle(
    options: RepairExecutionOptions = {}
  ): Promise<{
    incident: IntelligenceIncidentRecord;
    rolledBack: boolean;
    appliedFiles: string[];
  }> {
    const startedAt = Date.now();
    const ownerUid = options.ownerUid || 'local';
    const projectRoot = options.projectPath?.trim()
      ? this.workspace.authorizeProject(options.projectPath, ownerUid)
      : this.workspace.getActivePath(ownerUid);

    // Phase 1: Detection
    let incident = options.incidentId
      ? this.supervisor.logs.getIncident(options.incidentId)
      : null;

    if (!incident) {
      const created = this.supervisor.observeIncident({
        ownerUid: options.ownerUid?.trim() || 'system',
        agentName: 'RepairEngine',
        operation: 'autonomous_repair_cycle',
        componentOrFile: projectRoot || 'workspace',
        rawError:
          options.taskDescription ||
          'Solicitud de diagnóstico y autorreparación autónoma sobre el proyecto activo.',
      });
      incident = created.record;
    }

    if (incident.cancellationKind === 'user' || incident.errorType === 'user_cancelled') {
      const preserved = this.supervisor.logs.updateIncident(incident.id, {
        finalStatus: 'resolved',
        diagnosis:
          'Incidente marcado como cancelado por el usuario. El motor no reinicia tareas canceladas manualmente.',
        durationMs: Date.now() - startedAt,
      })!;
      return { incident: preserved, rolledBack: false, appliedFiles: [] };
    }

    if (incident.retryCount >= incident.maxRetries) {
      const escalated = this.supervisor.logs.updateIncident(incident.id, {
        finalStatus: 'escalated',
        proposedSolution:
          'Presupuesto máximo de autorreparación alcanzado. Se requiere revisión manual o descarga del paquete para Gemini AI Studio.',
        durationMs: Date.now() - startedAt,
      })!;
      return { incident: escalated, rolledBack: false, appliedFiles: [] };
    }

    // Phase 2: Diagnosis & Multi-language baseline
    this.supervisor.logs.updateIncident(incident.id, {
      finalStatus: 'diagnosing',
      retryCount: incident.retryCount + 1,
    });

    const beforeAudit = projectRoot
      ? await runMultiLanguageAudit(this.workspace, projectRoot)
      : null;
    const baselineErrors = beforeAudit?.totalErrors ?? 0;

    // Phase 3: Reuse exact approved staged patch when expectedPatchHash matches cache; otherwise consult models
    const cachedStaged =
      options.expectedPatchHash && projectRoot
        ? this.stagedPatchCache.get(options.expectedPatchHash)
        : undefined;
    const matchedCachedStaged =
      cachedStaged &&
      Date.now() - cachedStaged.createdAt <= STAGED_PATCH_CACHE_TTL_MS &&
      cachedStaged.ownerUid === ownerUid &&
      path.resolve(cachedStaged.projectRoot) === path.resolve(projectRoot)
        ? cachedStaged
        : undefined;

    let consultedModels: ConsultedModelOpinion[] = [];
    const candidateFixSets: Array<{
      providerName: string;
      modelId: string;
      riskScore: number;
      summary: string;
      changes: Array<{
        path: string;
        action: 'modify' | 'create';
        reason: string;
        edits?: Array<{ search: string; replace: string }>;
        content?: string;
      }>;
    }> = [];
    let consensusDiagnosis = '';
    let consensusEval: ReturnType<ConsensusEngine['evaluate']>;
    let chosenFix:
      | {
          providerName: string;
          modelId: string;
          riskScore: number;
          summary: string;
          changes: Array<{
            path: string;
            action: 'modify' | 'create';
            reason: string;
            edits?: Array<{ search: string; replace: string }>;
            content?: string;
          }>;
        }
      | undefined;

    if (matchedCachedStaged && projectRoot) {
      // Ensure disk files still match the exact hashes shown during approval preview
      for (const prop of matchedCachedStaged.proposals) {
        const abs = this.workspace.safePath(prop.path, projectRoot, false, ownerUid);
        const existsNow = fs.existsSync(abs) && fs.statSync(abs).isFile();
        const currentHash = existsNow
          ? crypto.createHash('sha256').update(fs.readFileSync(abs, 'utf-8'), 'utf-8').digest('hex')
          : null;
        if (currentHash !== prop.originalHash) {
          this.stagedPatchCache.delete(matchedCachedStaged.patchHash);
          throw new Error(
            `El archivo "${prop.path}" cambió en disco desde la vista previa. Genera una nueva aprobación vinculada al estado actual.`
          );
        }
      }
      this.stagedPatchCache.delete(matchedCachedStaged.patchHash);
      consultedModels = matchedCachedStaged.consultedModels;
      consensusDiagnosis = matchedCachedStaged.diagnosis;
      consensusEval = matchedCachedStaged.consensus;
      chosenFix = {
        providerName: matchedCachedStaged.providerName,
        modelId: matchedCachedStaged.modelId,
        riskScore: 0,
        summary: matchedCachedStaged.summary,
        changes: matchedCachedStaged.proposals.map((p) => ({
          path: p.path,
          action: p.action,
          reason: matchedCachedStaged.summary,
          content: p.content,
        })),
      };
    } else {
      const targets = this.selectConsultationTargets(
        options.freeModeOnly ?? true,
        options.allowPaid ?? false,
        options.maxConsultedModels ?? 3,
        ownerUid
      );

      let projectSnippet = '';
      if (projectRoot) {
        try {
          const codingAgent = new CodingAgent(this.workspace, this.providers, ownerUid);
          const relFiles = codingAgent.selectRelevantFiles(
            `${incident.componentOrFile}\n${incident.originalTechnicalMessage}\n${options.taskDescription || ''}`,
            8
          );
          projectSnippet = JSON.stringify(
            {
              errorsBefore: beforeAudit?.fileReports
                .filter((f) => f.issues.length > 0)
                .slice(0, 12),
              files: relFiles.map((f) => ({
                path: f.path,
                content: f.content.slice(0, 6000),
              })),
            },
            null,
            2
          );
        } catch {
          projectSnippet = '';
        }
      }

      const roles: Array<'root_cause' | 'solution_proposal' | 'risk_audit'> = [
        'root_cause',
        'solution_proposal',
        'risk_audit',
      ];

      for (let i = 0; i < targets.length; i++) {
        const target = targets[i];
        const consultRole = roles[i % roles.length];
        const tStart = Date.now();
        try {
          const compactedRepair = compactMessagesForBudget(
            [
              {
                role: 'system',
                content: `Eres un ingeniero consultor (${consultRole}) del Motor de Autorreparación de MINATO Beta.
Analiza el incidente y el contexto del proyecto. Responde ÚNICAMENTE con JSON válido:
{
  "summary": "diagnóstico breve y causa raíz",
  "riskScore": 2,
  "confidence": 0.85,
  "proposedActions": ["acción concreta 1"],
  "changes": [
    {
      "path": "ruta/relativa.ext",
      "action": "modify",
      "reason": "por qué",
      "edits": [{"search": "fragmento exacto", "replace": "fragmento corregido"}]
    }
  ]
}
Si el error es externo (API Key, cuota, red) y no requiere editar código del proyecto, deja "changes": [].`,
              },
              {
                role: 'user',
                content: `INCIDENTE:\n${JSON.stringify({
                  id: incident.id,
                  errorType: incident.errorType,
                  origin: incident.origin,
                  componentOrFile: incident.componentOrFile,
                  message: (incident.originalTechnicalMessage || '').slice(0, 2000),
                  task: (options.taskDescription || '').slice(0, 2000),
                })}\n\nCONTEXTO PROYECTO:\n${projectSnippet.slice(0, 12_000)}`,
              },
            ],
            { providerName: target.providerName, modelId: target.modelId }
          );
          const res = await this.providers.ask(
            compactedRepair.messages,
            target.providerName,
            undefined,
            {
              modelOverride: target.modelId,
              freeModeOnly: options.freeModeOnly ?? true,
              allowPaid: options.allowPaid ?? false,
              allowProviderFallback: false,
              ownerUid,
            }
          );

          const parsed = safeJsonExtract(res.response);
          const summary = String(parsed?.summary || res.response.slice(0, 260)).trim();
          const riskScore = Math.min(10, Math.max(0, Number(parsed?.riskScore ?? 3)));
          const confidence = Math.min(1, Math.max(0, Number(parsed?.confidence ?? 0.7)));
          const proposedActions = Array.isArray(parsed?.proposedActions)
            ? parsed.proposedActions.map(String).slice(0, 6)
            : [summary];

          consultedModels.push({
            providerName: res.provider,
            modelId: res.model,
            role: consultRole,
            summary: redactSecrets(summary),
            proposedActions: proposedActions.map(redactSecrets),
            riskScore,
            confidence,
            ok: true,
            durationMs: Date.now() - tStart,
          });

          if (Array.isArray(parsed?.changes) && parsed.changes.length > 0) {
            candidateFixSets.push({
              providerName: res.provider,
              modelId: res.model,
              riskScore,
              summary,
              changes: parsed.changes as Array<{
                path: string;
                action: 'modify' | 'create';
                reason: string;
                edits?: Array<{ search: string; replace: string }>;
                content?: string;
              }>,
            });
          }
        } catch (err: unknown) {
          consultedModels.push({
            providerName: target.providerName,
            modelId: target.modelId,
            role: consultRole,
            summary: '',
            proposedActions: [],
            riskScore: 10,
            confidence: 0,
            ok: false,
            durationMs: Date.now() - tStart,
            error: redactSecrets(err instanceof Error ? err.message : String(err)),
          });
        }
      }

      // Phase 4: Technical Consensus
      const validOpinions = consultedModels.filter((m) => m.ok);
      const localDiagnosticNotes = beforeAudit
        ? beforeAudit.fileReports
            .filter((f) => !f.ok)
            .map(
              (f) =>
                `${f.file} (${f.language}): ${f.issues
                  .filter((i) => i.severity === 'error')
                  .map((i) => `L${i.line}: ${i.message}`)
                  .join(' | ')}`
            )
        : [];

      consensusDiagnosis =
        validOpinions.length > 0
          ? validOpinions.map((o) => `[${o.providerName}/${o.modelId} (${o.role})] ${o.summary}`).join('\n')
          : `Análisis local determinista (sin modelos externos consultados): ${
              localDiagnosticNotes.length > 0
                ? localDiagnosticNotes.join('; ')
                : incident.diagnosis
            }`;

      const consensusEngine = new ConsensusEngine();
      const consensusProposals: ConsensusProposalInput[] = validOpinions.map((op) => {
        const fix = candidateFixSets.find(
          (c) => c.providerName === op.providerName && c.modelId === op.modelId
        );
        return {
          agentId: `${op.providerName}::${op.modelId}`,
          agentName: `${op.providerName}/${op.modelId}`,
          role: op.role,
          providerName: op.providerName,
          modelId: op.modelId,
          diagnosis: op.summary,
          rootCause: op.summary,
          proposedActions: op.proposedActions,
          affectedFiles: fix ? fix.changes.map((c) => c.path) : [],
          requiredTests: [],
          evidence: op.summary ? [op.summary] : [],
          riskScore: op.riskScore,
          confidence: op.confidence,
        };
      });
      consensusEval = consensusEngine.evaluate(consensusProposals, {
        runId: incident.runId,
      });

      // Pick lowest-risk candidate fix set weighted by consensus confidence
      candidateFixSets.sort((a, b) => a.riskScore - b.riskScore);
      chosenFix = candidateFixSets.find((c) => c.riskScore <= 7);
    }
    let computedPatchHash: string | undefined;

    const executedChanges: ExecutedRepairChange[] = [];
    const appliedFiles: string[] = [];
    let rolledBack = false;
    let verification: VerificationResultSummary = {
      passed: beforeAudit ? beforeAudit.ok : true,
      staticChecksOk: beforeAudit ? beforeAudit.ok : true,
      testsExecuted: false,
      testsOk: null,
      details: beforeAudit
        ? `Revisión estática inicial: ${beforeAudit.checkedFiles} archivo(s), ${beforeAudit.totalErrors} error(es).`
        : 'Sin proyecto activo para verificación de archivos.',
      regressionsDetected: false,
      rolledBack: false,
    };

    // Phase 5 & 6: Checkpointed Repair + Verification + Auto-Rollback on Regression
    if (chosenFix && projectRoot && options.approvedWrite) {
      this.supervisor.logs.updateIncident(incident.id, {
        finalStatus: 'repairing',
        diagnosis: consensusDiagnosis,
        proposedSolution: chosenFix.summary,
        consultedModels,
      });

      // Snapshot original files BEFORE any edit for guaranteed rollback
      const rollbackSnapshots: Array<{
        relPath: string;
        existed: boolean;
        originalContent: string;
      }> = [];

      const resolvedProposals: Array<{
        path: string;
        action: 'modify' | 'create';
        content: string;
      }> = [];

      for (const ch of chosenFix.changes) {
        try {
          const abs = this.workspace.safePath(ch.path, projectRoot, false, ownerUid);
          const existed = fs.existsSync(abs) && fs.statSync(abs).isFile();
          const orig = existed ? fs.readFileSync(abs, 'utf-8') : '';
          let newContent: string | null = null;
          if (existed && Array.isArray(ch.edits) && ch.edits.length > 0) {
            newContent = CodingAgent.applyEditsToText(orig, ch.edits);
          } else if (typeof ch.content === 'string') {
            newContent = ch.content;
          }
          if (newContent === null) continue;

          rollbackSnapshots.push({
            relPath: ch.path,
            existed,
            originalContent: orig,
          });
          resolvedProposals.push({
            path: ch.path,
            action: existed ? 'modify' : 'create',
            content: newContent,
          });
        } catch {
          // skip invalid proposal safely
        }
      }

      if (resolvedProposals.length > 0) {
        computedPatchHash = crypto
          .createHash('sha256')
          .update(
            JSON.stringify(
              resolvedProposals.map((p) => ({
                path: p.path,
                action: p.action,
                content: p.content,
              }))
            )
          )
          .digest('hex');

        if (
          options.expectedPatchHash &&
          options.expectedPatchHash !== computedPatchHash
        ) {
          throw new Error(
            `El parche calculado cambió (${computedPatchHash.slice(0, 12)} != ${options.expectedPatchHash.slice(0, 12)}). Solicita una nueva aprobación vinculada al parche actual.`
          );
        }

        for (const prop of resolvedProposals) {
          if (prop.action === 'create') {
            this.workspace.createFile(
              prop.path,
              prop.content,
              true,
              projectRoot,
              {
                agentId: 'repair-engine',
                agentName: 'MINATO Repair Engine',
                summary: `Reparación autónoma (${incident.id})`,
              },
              ownerUid
            );
            executedChanges.push({
              path: prop.path,
              action: 'create',
              summary: `Creado por consenso (${chosenFix.providerName}/${chosenFix.modelId})`,
            });
          } else {
            const saved = this.workspace.saveFile(
              prop.path,
              prop.content,
              true,
              projectRoot,
              {
                agentId: 'repair-engine',
                agentName: 'MINATO Repair Engine',
                summary: `Reparación autónoma (${incident.id})`,
              },
              ownerUid
            );
            executedChanges.push({
              path: prop.path,
              action: 'modify',
              summary: `Modificado por consenso (${chosenFix.providerName}/${chosenFix.modelId})`,
              backupId: path.basename(saved.backup),
            });
          }
          appliedFiles.push(prop.path);
        }

        // Phase 6: Verification
        this.supervisor.logs.updateIncident(incident.id, {
          finalStatus: 'verifying',
          executedChanges,
        });

        const afterAudit = await runMultiLanguageAudit(this.workspace, projectRoot);
        let testsExecuted = false;
        let testsOk: boolean | null = null;
        let testOutputNote = '';

        if (options.approvedExec) {
          const hasTestsDir = fs.existsSync(path.join(projectRoot, 'tests'));
          const hasPkg = fs.existsSync(path.join(projectRoot, 'package.json'));
          if (hasTestsDir || hasPkg) {
            try {
              const tools = new AgentTools(projectRoot, ownerUid || 'system');
              const tRes = await tools.runTests(true);
              testsExecuted = true;
              testsOk = tRes.ok;
              testOutputNote = tRes.ok
                ? `Pruebas superadas (${tRes.command}).`
                : `Pruebas fallidas (${tRes.command}, rc=${tRes.returncode}): ${(tRes.stderr || tRes.stdout).slice(0, 260)}`;
            } catch (err: unknown) {
              testsExecuted = false;
              testOutputNote = `No se pudieron ejecutar pruebas: ${err instanceof Error ? err.message : String(err)}`;
            }
          }
        }

        const regressionsDetected =
          afterAudit.totalErrors > baselineErrors ||
          (testsExecuted && testsOk === false);

        if (regressionsDetected) {
          // Auto-rollback every modified/created file and verify restored byte checksum
          for (const snap of rollbackSnapshots) {
            try {
              const abs = this.workspace.safePath(snap.relPath, projectRoot, false, ownerUid);
              if (!snap.existed) {
                if (fs.existsSync(abs)) {
                  this.workspace.deleteEntry(
                    snap.relPath,
                    true,
                    projectRoot,
                    {
                      agentId: 'repair-engine',
                      agentName: 'MINATO Repair Engine',
                      summary: `Rollback de archivo creado tras regresión (${incident.id})`,
                    },
                    ownerUid
                  );
                }
                const removedVerified = !fs.existsSync(abs);
                executedChanges.push({
                  path: snap.relPath,
                  action: 'rollback',
                  summary: removedVerified
                    ? 'Archivo creado eliminado tras regresión (verificado).'
                    : 'Advertencia: el archivo creado aún existe tras intento de rollback.',
                });
              } else {
                const expectedSha = crypto
                  .createHash('sha256')
                  .update(snap.originalContent, 'utf-8')
                  .digest('hex');
                this.workspace.saveFile(
                  snap.relPath,
                  snap.originalContent,
                  true,
                  projectRoot,
                  {
                    agentId: 'repair-engine',
                    agentName: 'MINATO Repair Engine',
                    summary: `Rollback automático tras regresión (${incident.id})`,
                  },
                  ownerUid
                );
                const restoredSha = crypto
                  .createHash('sha256')
                  .update(fs.readFileSync(abs, 'utf-8'), 'utf-8')
                  .digest('hex');
                executedChanges.push({
                  path: snap.relPath,
                  action: 'rollback',
                  summary:
                    restoredSha === expectedSha
                      ? 'Revertido y verificado por SHA-256 tras detectar regresión.'
                      : 'Revertido con discrepancia de verificación SHA-256.',
                });
              }
            } catch {
              // continue rollback loop
            }
          }
          rolledBack = true;
          appliedFiles.length = 0;
        }

        verification = {
          passed: !regressionsDetected && afterAudit.ok,
          staticChecksOk: afterAudit.ok,
          testsExecuted,
          testsOk,
          details: `Estático: ${baselineErrors} → ${afterAudit.totalErrors} error(es). ${testOutputNote}`.trim(),
          regressionsDetected,
          rolledBack,
        };
      }
    }

    // Phase 7: Documentation
    const finalStatus = rolledBack
      ? 'escalated'
      : verification.passed &&
          (executedChanges.length > 0 ||
            incident.origin === 'provider' ||
            incident.origin === 'model' ||
            baselineErrors === 0)
        ? 'resolved'
        : 'pending';

    const validOpinions = consultedModels.filter((m) => m.ok);
    const repairOutcome: RepairOutcomeStatus = rolledBack
      ? 'rolled_back'
      : finalStatus === 'resolved'
        ? 'resolved'
        : executedChanges.length > 0
          ? 'verification_pending'
          : validOpinions.length > 0
            ? 'partially_resolved'
            : 'escalated';

    const updated = this.supervisor.logs.updateIncident(incident.id, {
      diagnosis: consensusDiagnosis,
      proposedSolution:
        chosenFix?.summary ||
        (validOpinions[0]?.proposedActions.join('; ') || incident.proposedSolution),
      consultedModels,
      executedChanges,
      testResults: verification,
      finalStatus,
      repairOutcome,
      patchHash: computedPatchHash,
      consensus: consensusEval,
      durationMs: Date.now() - startedAt,
    })!;

    if (!rolledBack && appliedFiles.length > 0) {
      for (const f of appliedFiles) {
        this.workspace.emitActivity(
          {
            type: 'file_modified',
            agentId: 'repair-engine',
            agentName: 'MINATO Repair Engine',
            path: f,
            status: 'ok',
            message: `Archivo reparado automáticamente (${f})`,
          },
          ownerUid
        );
      }
      this.workspace.emitActivity(
        {
          type: 'preview',
          agentId: 'repair-engine',
          agentName: 'MINATO Repair Engine',
          status: 'ok',
          message: `Vista previa lista para recarga tras reparar ${appliedFiles.length} archivo(s).`,
        },
        ownerUid
      );
    }

    if (this.learning && !rolledBack && appliedFiles.length > 0 && verification.passed) {
      this.learning.recordCandidate({
        title: `Reparación verificada: ${incident.errorType} (${appliedFiles[0]})`,
        pattern: chosenFix?.summary || consensusDiagnosis.slice(0, 240),
        trigger: incident.errorType,
        context: `Incidente ${incident.id} en ${projectRoot || 'workspace'} · Consenso: ${consensusEval.status}`,
        recommendedAction: `Aplicar patrón validado y confirmar mediante Quality Gates (${appliedFiles.join(', ')}).`,
        evidence: [`incident:${incident.id}`, ...appliedFiles],
        confidence: consensusEval.weightedConfidence || 0.72,
        origin: 'repair_engine',
        projectPath: projectRoot,
      });
    }

    const repairSucceeded = !rolledBack && (finalStatus === 'resolved' || appliedFiles.length > 0);
    this.executionHistory?.record({
      ownerUid,
      source: 'repair',
      runId: incident.runId,
      sessionId: incident.sessionId,
      taskId: incident.taskId,
      agentId: 'repair-engine',
      agentName: 'MINATO Repair Engine',
      operation: 'autonomous_repair_cycle',
      componentOrFile: appliedFiles[0] || incident.componentOrFile || projectRoot || 'workspace',
      providerName:
        validOpinions[0]?.providerName || consultedModels[0]?.providerName || 'local-diagnostics',
      modelId:
        validOpinions[0]?.modelId || consultedModels[0]?.modelId || 'deterministic',
      status: repairSucceeded ? 'recovered' : 'failed',
      recovered: repairSucceeded,
      durationMs: Date.now() - startedAt,
      retries: updated.retryCount,
      originalError: incident.originalTechnicalMessage,
      originalErrorCategory: (incident.errorType as AiErrorCategory) || undefined,
      finalError: repairSucceeded ? undefined : verification.details,
      recoverySummary:
        !rolledBack && appliedFiles.length > 0
          ? `Reparados ${appliedFiles.length} archivo(s): ${appliedFiles.join(', ')}`
          : verification.details,
    });

    return {
      incident: updated,
      rolledBack,
      appliedFiles,
    };
  }
}
