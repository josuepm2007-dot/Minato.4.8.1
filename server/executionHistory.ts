import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets, sanitizeForExport } from './cryptoVault.ts';
import {
  CANONICAL_DIAGNOSIS_KEYS,
  EXECUTION_SOURCE_LABELS,
  EXECUTION_STATUS_LABELS,
  extractExportAdditionalEvidence,
  formatDiagnosticValueForDisplay,
  getDiagnosisSearchableText,
  getStructuredDiagnosisView,
  type ExecutionEntryLike,
} from '../shared/executionDiagnostics.ts';
import type {
  AiErrorCategory,
  ExecutionHistoryEntry,
  ExecutionHistorySummary,
  ExecutionOutcome,
  ExecutionProviderSwitch,
  ExecutionSeverity,
  ExecutionSource,
  ExecutionStatus,
  ExecutionTimelineEvent,
  StructuredErrorDiagnosis,
} from './types.ts';

const MAX_HISTORY_ENTRIES = 1500;
const MAX_TIMELINE_EVENTS = 25;

export const ALL_EXECUTION_STATUSES: ExecutionStatus[] = [
  'pending',
  'queued',
  'analyzing',
  'running',
  'waiting_response',
  'completed',
  'completed_with_warnings',
  'recovering',
  'retrying',
  'failed',
  'blocked',
  'cancelled',
  'success',
  'recovered',
];

export const ALL_EXECUTION_SEVERITIES: ExecutionSeverity[] = [
  'info',
  'warning',
  'recoverable_error',
  'critical_error',
  'blocking_error',
];

export const ALL_EXECUTION_SOURCES: ExecutionSource[] = [
  'chat',
  'global_chat',
  'live_studio',
  'repair',
  'workflow',
  'agent',
  'research',
  'projects',
  'tasks',
  'documents',
  'engineering',
  'providers',
  'system',
];

const ACTIVE_STATUSES = new Set<ExecutionStatus>([
  'pending',
  'queued',
  'analyzing',
  'running',
  'waiting_response',
  'recovering',
  'retrying',
]);

const GOOD_STATUSES = new Set<ExecutionStatus>([
  'success',
  'recovered',
  'completed',
  'completed_with_warnings',
]);

export interface RecordExecutionHistoryInput {
  id?: string;
  ownerUid?: string;
  timestamp?: string;
  finishedAt?: string;
  source: ExecutionSource;
  runId?: string;
  sessionId?: string;
  taskId?: string;
  agentId?: string;
  agentName: string;
  operation: string;
  stage?: string;
  projectPath?: string;
  componentOrFile?: string;
  providerName: string;
  modelId: string;
  initialProviderName?: string;
  initialModelId?: string;
  status: ExecutionStatus;
  severity?: ExecutionSeverity;
  durationMs?: number;
  retries?: number;
  keyRotations?: number;
  providerSwitches?: ExecutionProviderSwitch[];
  recovered?: boolean;
  originalError?: string;
  originalErrorCategory?: AiErrorCategory;
  finalError?: string;
  recoverySummary?: string;
  diagnosis?: Partial<StructuredErrorDiagnosis>;
  timelineMessage?: string;
  metadata?: Record<string, string | number | boolean>;
}

export interface ExecutionHistoryFilter {
  ownerUid?: string;
  outcome?: ExecutionOutcome;
  status?: ExecutionStatus;
  severity?: ExecutionSeverity;
  source?: ExecutionSource;
  agentName?: string;
  providerName?: string;
  modelId?: string;
  projectPath?: string;
  runId?: string;
  dateFrom?: string;
  dateTo?: string;
  search?: string;
  limit?: number;
  page?: number;
  pageSize?: number;
}

export interface ExecutionHistoryPagedResult {
  entries: ExecutionHistoryEntry[];
  totalCount: number;
  page: number;
  pageSize: number;
}

function deriveOutcome(status: ExecutionStatus): ExecutionOutcome {
  if (GOOD_STATUSES.has(status)) return 'good';
  if (ACTIVE_STATUSES.has(status)) return 'active';
  return 'bad';
}

function deriveSeverity(params: {
  explicit?: ExecutionSeverity;
  status: ExecutionStatus;
  hasRecoverySignals: boolean;
  errorCategory?: AiErrorCategory;
  hasError: boolean;
}): ExecutionSeverity {
  if (params.explicit) return params.explicit;
  if (params.status === 'blocked') return 'blocking_error';
  if (params.status === 'failed') return 'critical_error';
  if (params.status === 'cancelled') return 'warning';
  if (params.status === 'recovering' || params.status === 'retrying') return 'recoverable_error';
  if (params.status === 'completed_with_warnings') return 'warning';
  if (params.status === 'recovered' || (params.hasRecoverySignals && params.hasError)) {
    return 'recoverable_error';
  }
  if (params.hasError) {
    return params.errorCategory === 'rate_limit' ||
      params.errorCategory === 'timeout' ||
      params.errorCategory === 'connection_error'
      ? 'recoverable_error'
      : 'warning';
  }
  return 'info';
}

function inferDiagnosisCopy(
  category: string,
  providerName: string,
  modelId: string,
  status: ExecutionStatus
): {
  errorCode: string;
  humanSummary: string;
  technicalCause: string;
  impact: string;
  suggestedAction: string;
  canRetryAutomatically: boolean;
} {
  switch (category) {
    case 'rate_limit':
      return {
        errorCode: 'ERR_PROVIDER_RATE_LIMIT',
        humanSummary: `El proveedor ${providerName} alcanzó su límite temporal de solicitudes.`,
        technicalCause: `HTTP 429 / saturación de cuota por minuto en ${providerName}/${modelId}.`,
        impact: status === 'recovered' ? 'Degradación temporal; resuelto con rotación o fallback.' : 'Retraso o interrupción de respuesta.',
        suggestedAction: 'Agregar claves de respaldo en KeyPoolManager o habilitar fallback automático.',
        canRetryAutomatically: true,
      };
    case 'quota_exhausted':
      return {
        errorCode: 'ERR_PROVIDER_QUOTA_EXHAUSTED',
        humanSummary: `Se agotó el saldo o cuota disponible en ${providerName}.`,
        technicalCause: `Respuesta de cuota/créditos insuficientes en ${providerName}/${modelId}.`,
        impact: status === 'recovered' ? 'Desviado hacia proveedor alternativo.' : 'No se pudo completar con el proveedor elegido.',
        suggestedAction: 'Revisar facturación/cuota del proveedor o usar otro proveedor activo.',
        canRetryAutomatically: true,
      };
    case 'invalid_key':
      return {
        errorCode: 'ERR_PROVIDER_AUTH_INVALID',
        humanSummary: `La credencial configurada para ${providerName} es inválida o fue revocada.`,
        technicalCause: `HTTP 401/403 o clave rechazada al autenticar contra ${providerName}.`,
        impact: 'La clave quedó aislada para evitar fallos repetidos.',
        suggestedAction: 'Actualizar o reemplazar la API Key afectada en Proveedores.',
        canRetryAutomatically: false,
      };
    case 'model_unavailable':
      return {
        errorCode: 'ERR_MODEL_UNAVAILABLE',
        humanSummary: `El modelo ${modelId} no está disponible o fue retirado en ${providerName}.`,
        technicalCause: `HTTP 404/410 o identificador de modelo inexistente en el endpoint de ${providerName}.`,
        impact: 'Destino marcado en enfriamiento o bloqueo permanente según código HTTP.',
        suggestedAction: 'Seleccionar un modelo vigente para este proveedor o usar selección automática.',
        canRetryAutomatically: true,
      };
    case 'context_too_large':
      return {
        errorCode: 'ERR_CONTEXT_OVERFLOW',
        humanSummary: `El contexto enviado excedió la ventana máxima de tokens de ${modelId}.`,
        technicalCause: `Payload excede el límite de contexto soportado por ${providerName}/${modelId}.`,
        impact: status === 'recovered' ? 'Compactado o redirigido a un modelo con mayor contexto.' : 'Solicitud rechazada antes de generar salida.',
        suggestedAction: 'Reducir archivos adjuntos o priorizar un modelo con mayor ventana de contexto.',
        canRetryAutomatically: true,
      };
    case 'timeout':
      return {
        errorCode: 'ERR_STREAM_TIMEOUT',
        humanSummary: `Se agotó el tiempo de espera sin recibir respuesta completa de ${providerName}.`,
        technicalCause: `Timeout de primer token (TTFB) o inactividad de stream en ${providerName}/${modelId}.`,
        impact: status === 'recovered' ? 'Continuado o recuperado mediante reintento.' : 'Ejecución abortada por latencia excesiva.',
        suggestedAction: 'Reintentar o delegar a un proveedor más rápido para esta carga.',
        canRetryAutomatically: true,
      };
    case 'connection_error':
      return {
        errorCode: 'ERR_NETWORK_STREAM',
        humanSummary: `Error de conexión o corte de stream con ${providerName}.`,
        technicalCause: `Interrupción de transporte HTTP/SSE o rechazo de red hacia ${providerName}.`,
        impact: status === 'recovered' ? 'Stream retomado con avance parcial preservado.' : 'Canal interrumpido antes de completar.',
        suggestedAction: 'Verificar conectividad de red o endpoint personalizado del proveedor.',
        canRetryAutomatically: true,
      };
    case 'user_cancelled':
      return {
        errorCode: 'ERR_USER_CANCELLED',
        humanSummary: 'La ejecución fue detenida manualmente por el usuario.',
        technicalCause: 'AbortSignal activado mediante cancelación explícita del operador.',
        impact: 'Tarea detenida de forma controlada; checkpoints previos conservados.',
        suggestedAction: 'Reanudar desde checkpoint si deseas continuar la tarea.',
        canRetryAutomatically: false,
      };
    case 'internal_abort':
      return {
        errorCode: 'ERR_DEPENDENCY_OR_ABORT',
        humanSummary:
          status === 'blocked'
            ? 'Paso bloqueado porque una dependencia previa no se completó.'
            : 'Ejecución abortada internamente durante la coordinación.',
        technicalCause:
          status === 'blocked'
            ? 'Fallo o cancelación en nodo upstream dentro del grafo DAG.'
            : 'Cancelación interna propagada por el orquestador.',
        impact: status === 'blocked' ? 'Nodo omitido para evitar trabajo inconsistente.' : 'Interrupción interna.',
        suggestedAction: 'Corregir o reintentar primero el agente/paso dependiente que falló.',
        canRetryAutomatically: false,
      };
    default:
      return {
        errorCode: status === 'blocked' ? 'ERR_EXECUTION_BLOCKED' : 'ERR_EXECUTION_FAILURE',
        humanSummary:
          status === 'completed_with_warnings'
            ? 'Ejecución completada con advertencias técnicas.'
            : status === 'blocked'
              ? 'Ejecución bloqueada por una precondición o dependencia incumplida.'
              : 'Se produjo un error técnico durante la ejecución.',
        technicalCause: `Incidencia reportada por ${providerName}/${modelId} en etapa de ejecución.`,
        impact: status === 'recovered' ? 'Resuelto mediante estrategia de recuperación.' : 'Resultado parcial o fallido.',
        suggestedAction: 'Revisar el error técnico original y validar la configuración del módulo.',
        canRetryAutomatically: status !== 'blocked' && status !== 'cancelled',
      };
  }
}

export function buildStructuredDiagnosis(params: {
  source: ExecutionSource;
  stage: string;
  operation: string;
  status: ExecutionStatus;
  initialProviderName?: string;
  initialModelId?: string;
  providerName: string;
  modelId: string;
  originalError?: string;
  originalErrorCategory?: AiErrorCategory;
  finalError?: string;
  retries: number;
  keyRotations: number;
  providerSwitches: ExecutionProviderSwitch[];
  recovered: boolean;
  recoverySummary?: string;
  explicit?: Partial<StructuredErrorDiagnosis>;
}): StructuredErrorDiagnosis | undefined {
  const rawErr =
    params.explicit?.rawOriginalError?.trim() ||
    params.originalError?.trim() ||
    params.finalError?.trim() ||
    '';

  const shouldBuild =
    Boolean(rawErr) ||
    Boolean(params.explicit) ||
    params.status === 'failed' ||
    params.status === 'blocked' ||
    params.status === 'cancelled' ||
    params.status === 'recovering' ||
    params.status === 'retrying' ||
    params.status === 'completed_with_warnings' ||
    params.recovered;

  if (!shouldBuild) {
    return undefined;
  }

  const category =
    params.explicit?.errorCategory ||
    params.originalErrorCategory ||
    (params.status === 'blocked'
      ? 'blocked_dependency'
      : params.status === 'cancelled'
        ? 'user_cancelled'
        : 'unknown');

  const originProvider =
    params.explicit?.originProvider || params.initialProviderName || params.providerName || '-';
  const originModel =
    params.explicit?.originModel || params.initialModelId || params.modelId || '-';

  const inferred = inferDiagnosisCopy(category, originProvider, originModel, params.status);
  const recoveryAttempted =
    params.explicit?.recoveryAttempted ??
    (params.retries > 0 ||
      params.keyRotations > 0 ||
      params.providerSwitches.length > 0 ||
      params.recovered ||
      params.status === 'recovering' ||
      params.status === 'retrying');

  const recoveryResult =
    params.explicit?.recoveryResult ||
    (params.status === 'recovered' || params.recovered
      ? params.recoverySummary ||
        (params.providerSwitches.length > 0
          ? `Recuperado cambiando a ${params.providerName}/${params.modelId}.`
          : 'Recuperado exitosamente.')
      : params.status === 'recovering' || params.status === 'retrying'
        ? 'Recuperación automática en curso.'
        : recoveryAttempted
          ? `Falló tras ${params.retries} reintento(s), ${params.keyRotations} rotación(es) y ${params.providerSwitches.length} cambio(s) de proveedor.`
          : 'No se ejecutó recuperación adicional.');

  const safeRaw = redactSecrets(rawErr || params.operation || params.status).slice(0, 2000);

  // Preserve any extra/unknown fields provided in explicit diagnosis without dropping them
  const explicitObj =
    params.explicit && typeof params.explicit === 'object'
      ? (params.explicit as Record<string, unknown>)
      : null;
  const extraExplicit: Record<string, unknown> = {};
  if (explicitObj) {
    const canonicalSet = new Set<string>(CANONICAL_DIAGNOSIS_KEYS);
    for (const [k, v] of Object.entries(explicitObj)) {
      if (!canonicalSet.has(k) && v !== undefined) {
        extraExplicit[k] = sanitizeForExport(v);
      }
    }
  }

  return {
    ...extraExplicit,
    errorCode: params.explicit?.errorCode || inferred.errorCode,
    errorCategory: String(category),
    humanSummary: redactSecrets(params.explicit?.humanSummary || inferred.humanSummary),
    technicalCause: redactSecrets(
      params.explicit?.technicalCause ||
        (rawErr ? `${inferred.technicalCause} Detalle: ${rawErr.slice(0, 1200)}` : inferred.technicalCause)
    ),
    originModule: params.explicit?.originModule || `${params.source}:${params.operation}`,
    affectedStage: params.explicit?.affectedStage || params.stage || params.operation,
    originProvider,
    originModel,
    impact: redactSecrets(params.explicit?.impact || inferred.impact),
    recoveryAttempted,
    recoveryResult: redactSecrets(recoveryResult),
    suggestedAction: redactSecrets(params.explicit?.suggestedAction || inferred.suggestedAction),
    canRetryAutomatically:
      params.explicit?.canRetryAutomatically ?? inferred.canRetryAutomatically,
    rawOriginalError: safeRaw,
  } as StructuredErrorDiagnosis;
}

export interface ExecutionHistoryTelemetryHook {
  recordExternalTelemetry(
    op: 'history_deep_search' | 'history_export_md' | 'history_export_json',
    backend: 'rust_native' | 'typescript_fallback' | 'node_openssl',
    durationMs: number,
    failed?: boolean
  ): void;
}

export class ExecutionHistoryStore {
  private readonly filePath: string;
  private entries: ExecutionHistoryEntry[] = [];
  private listeners = new Set<(entry: ExecutionHistoryEntry) => void>();
  private searchIndex = new WeakMap<ExecutionHistoryEntry, string>();
  private nativeEngine?: ExecutionHistoryTelemetryHook;

  constructor(dataRoot: string) {
    this.filePath = path.join(dataRoot, 'execution-history.json');
    this.loadFromDisk();
  }

  setNativeEngine(engine: ExecutionHistoryTelemetryHook | undefined): void {
    this.nativeEngine = engine;
  }

  private getSearchableText(entry: ExecutionHistoryEntry): string {
    const cached = this.searchIndex.get(entry);
    if (cached !== undefined) return cached;
    const computed = getDiagnosisSearchableText(entry as ExecutionEntryLike);
    this.searchIndex.set(entry, computed);
    return computed;
  }

  subscribe(listener: (entry: ExecutionHistoryEntry) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyListeners(entry: ExecutionHistoryEntry): void {
    for (const listener of this.listeners) {
      try {
        listener(entry);
      } catch {
        // isolate subscriber failures
      }
    }
  }

  private loadFromDisk(): void {
    try {
      this.searchIndex = new WeakMap();
      if (!fs.existsSync(this.filePath)) {
        this.entries = [];
        return;
      }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.entries = parsed.slice(0, MAX_HISTORY_ENTRIES) as ExecutionHistoryEntry[];
      } else {
        this.entries = [];
      }
    } catch {
      this.entries = [];
    }
  }

  private saveToDisk(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(
        tmp,
        JSON.stringify(this.entries.slice(0, MAX_HISTORY_ENTRIES), null, 2),
        'utf8'
      );
      fs.renameSync(tmp, this.filePath);
    } catch {
      // non-fatal disk persistence fallback
    }
  }

  record(input: RecordExecutionHistoryInput): ExecutionHistoryEntry {
    const id = input.id?.trim() || `exec-${crypto.randomUUID()}`;
    const existingIdx = this.entries.findIndex((e) => e.id === id);
    const existing = existingIdx >= 0 ? this.entries[existingIdx] : undefined;
    const nowIso = new Date().toISOString();

    const cleanOrigErr = input.originalError?.trim()
      ? redactSecrets(input.originalError.trim()).slice(0, 2000)
      : existing?.originalError;
    const cleanFinalErr = input.finalError?.trim()
      ? redactSecrets(input.finalError.trim()).slice(0, 2000)
      : existing?.finalError;
    const cleanRecoverySummary = input.recoverySummary?.trim()
      ? redactSecrets(input.recoverySummary.trim()).slice(0, 1200)
      : undefined;

    const incomingSwitches: ExecutionProviderSwitch[] = (input.providerSwitches || []).map(
      (sw) => ({
        timestamp: sw.timestamp || nowIso,
        fromProvider: String(sw.fromProvider || '-'),
        fromModel: String(sw.fromModel || '-'),
        toProvider: String(sw.toProvider || '-'),
        toModel: String(sw.toModel || '-'),
        reason: redactSecrets(String(sw.reason || 'Fallback automático')).slice(0, 400),
        errorCategory: sw.errorCategory,
      })
    );
    const cleanSwitches =
      incomingSwitches.length > 0 ? incomingSwitches : existing?.providerSwitches || [];

    const retries = Math.max(0, Math.round(input.retries ?? existing?.retries ?? 0));
    const keyRotations = Math.max(
      0,
      Math.round(input.keyRotations ?? existing?.keyRotations ?? 0)
    );

    let status: ExecutionStatus = input.status;
    const hadRecoverySignals =
      Boolean(input.recovered) ||
      Boolean(cleanOrigErr) ||
      retries > 0 ||
      keyRotations > 0 ||
      cleanSwitches.length > 0;

    if (
      (status === 'success' || status === 'completed') &&
      (Boolean(cleanOrigErr) || Boolean(input.recovered) || cleanSwitches.length > 0)
    ) {
      status = 'recovered';
    }

    const recovered =
      status === 'recovered' ||
      (hadRecoverySignals &&
        status !== 'failed' &&
        status !== 'blocked' &&
        status !== 'cancelled' &&
        !ACTIVE_STATUSES.has(status));

    const outcome = deriveOutcome(status);
    const origErrorCat = input.originalErrorCategory || existing?.originalErrorCategory;
    const severity = deriveSeverity({
      explicit: input.severity,
      status,
      hasRecoverySignals: hadRecoverySignals,
      errorCategory: origErrorCat,
      hasError: Boolean(cleanOrigErr || cleanFinalErr),
    });

    const stage = input.stage || existing?.stage || input.operation;
    const initialProviderName =
      input.initialProviderName || existing?.initialProviderName || input.providerName;
    const initialModelId = input.initialModelId || existing?.initialModelId || input.modelId;

    const computedRecoverySummary =
      cleanRecoverySummary ||
      (recovered
        ? cleanSwitches.length > 0
          ? `Recuperado mediante cambio de proveedor (${cleanSwitches[0].fromProvider} → ${input.providerName})`
          : retries > 0
            ? `Recuperado tras ${retries} reintento(s)`
            : keyRotations > 0
              ? `Recuperado tras ${keyRotations} rotación(es) de API Key`
              : existing?.recoverySummary
        : existing?.recoverySummary);

    const diagnosis = buildStructuredDiagnosis({
      source: input.source,
      stage,
      operation: input.operation,
      status,
      initialProviderName,
      initialModelId,
      providerName: String(input.providerName || '-'),
      modelId: String(input.modelId || '-'),
      originalError: cleanOrigErr,
      originalErrorCategory: origErrorCat,
      finalError: cleanFinalErr,
      retries,
      keyRotations,
      providerSwitches: cleanSwitches,
      recovered,
      recoverySummary: computedRecoverySummary,
      explicit: input.diagnosis,
    });

    const prevTimeline = Array.isArray(existing?.timeline) ? existing.timeline : [];
    const timelineMsg = redactSecrets(
      input.timelineMessage?.trim() ||
        (status === 'recovering' || status === 'retrying'
          ? cleanOrigErr || `Intentando recuperación (${input.providerName}/${input.modelId})`
          : status === 'failed' || status === 'blocked' || status === 'cancelled'
            ? cleanFinalErr || cleanOrigErr || `Estado: ${status}`
            : recovered && computedRecoverySummary
              ? computedRecoverySummary
              : `Estado: ${status} (${input.providerName}/${input.modelId})`)
    ).slice(0, 2000);
    const lastEv = prevTimeline[prevTimeline.length - 1];
    const shouldAppendTimeline =
      !lastEv ||
      lastEv.status !== status ||
      lastEv.message !== timelineMsg ||
      lastEv.providerName !== String(input.providerName || '-');
    const timeline: ExecutionTimelineEvent[] = shouldAppendTimeline
      ? [
          ...prevTimeline,
          {
            timestamp: nowIso,
            status,
            stage,
            severity,
            message: timelineMsg,
            providerName: String(input.providerName || '-'),
            modelId: String(input.modelId || '-'),
          },
        ].slice(-MAX_TIMELINE_EVENTS)
      : prevTimeline;

    const sanitizedMeta = input.metadata
      ? (sanitizeForExport(input.metadata) as Record<string, string | number | boolean>)
      : existing?.metadata;

    const isTerminal = !ACTIVE_STATUSES.has(status);
    const entry: ExecutionHistoryEntry = {
      id,
      ownerUid: input.ownerUid?.trim() || existing?.ownerUid || 'local',
      timestamp: existing?.timestamp || input.timestamp || nowIso,
      finishedAt: isTerminal ? input.finishedAt || nowIso : input.finishedAt,
      source: input.source,
      runId: input.runId ?? existing?.runId,
      sessionId: input.sessionId ?? existing?.sessionId,
      taskId: input.taskId ?? existing?.taskId,
      agentId: input.agentId ?? existing?.agentId,
      agentName: String(input.agentName || existing?.agentName || 'Sistema'),
      operation: redactSecrets(String(input.operation || 'execution')).slice(0, 200),
      stage,
      projectPath: input.projectPath ?? existing?.projectPath,
      componentOrFile: input.componentOrFile
        ? redactSecrets(input.componentOrFile).slice(0, 260)
        : existing?.componentOrFile,
      providerName: String(input.providerName || '-'),
      modelId: String(input.modelId || '-'),
      initialProviderName,
      initialModelId,
      outcome,
      status,
      severity,
      durationMs: Math.max(0, Math.round(input.durationMs ?? 0)),
      retries,
      keyRotations,
      providerSwitches: cleanSwitches,
      recovered,
      originalError: cleanOrigErr,
      originalErrorCategory: origErrorCat,
      finalError: cleanFinalErr,
      recoverySummary: computedRecoverySummary,
      diagnosis,
      timeline,
      metadata: sanitizedMeta,
    };

    if (existingIdx >= 0) {
      this.entries[existingIdx] = entry;
    } else {
      this.entries.unshift(entry);
    }
    if (this.entries.length > MAX_HISTORY_ENTRIES) {
      this.entries = this.entries.slice(0, MAX_HISTORY_ENTRIES);
    }
    this.searchIndex.set(entry, getDiagnosisSearchableText(entry as ExecutionEntryLike));
    this.saveToDisk();
    this.notifyListeners(entry);
    return entry;
  }

  private scopeEntries(ownerUid?: string): ExecutionHistoryEntry[] {
    const uid = ownerUid?.trim();
    if (!uid || uid === '*') {
      return this.entries;
    }
    return this.entries.filter((e) => (e.ownerUid || 'local') === uid);
  }

  private applyFilters(filter: ExecutionHistoryFilter = {}): ExecutionHistoryEntry[] {
    let items = this.scopeEntries(filter.ownerUid);

    if (filter.outcome) {
      items = items.filter((e) => e.outcome === filter.outcome);
    }
    if (filter.status) {
      items = items.filter((e) => e.status === filter.status);
    }
    if (filter.severity) {
      items = items.filter((e) => (e.severity || 'info') === filter.severity);
    }
    if (filter.source) {
      items = items.filter((e) => e.source === filter.source);
    }
    if (filter.agentName) {
      const target = filter.agentName.toLowerCase();
      items = items.filter((e) => e.agentName.toLowerCase() === target);
    }
    if (filter.providerName) {
      const target = filter.providerName.toLowerCase();
      items = items.filter(
        (e) =>
          e.providerName.toLowerCase() === target ||
          e.initialProviderName?.toLowerCase() === target
      );
    }
    if (filter.modelId) {
      const target = filter.modelId.toLowerCase();
      items = items.filter(
        (e) =>
          e.modelId.toLowerCase() === target || e.initialModelId?.toLowerCase() === target
      );
    }
    if (filter.projectPath) {
      const target = filter.projectPath.trim().toLowerCase();
      items = items.filter((e) => (e.projectPath || '').toLowerCase() === target);
    }
    if (filter.runId) {
      const target = filter.runId.trim();
      items = items.filter((e) => e.runId === target);
    }
    if (filter.dateFrom) {
      const fromMs = Date.parse(filter.dateFrom);
      if (Number.isFinite(fromMs)) {
        items = items.filter((e) => Date.parse(e.timestamp) >= fromMs);
      }
    }
    if (filter.dateTo) {
      const rawTo = filter.dateTo.trim();
      const normalizedTo = /^\d{4}-\d{2}-\d{2}$/.test(rawTo)
        ? `${rawTo}T23:59:59.999Z`
        : rawTo;
      const toMs = Date.parse(normalizedTo);
      if (Number.isFinite(toMs)) {
        items = items.filter((e) => Date.parse(e.timestamp) <= toMs);
      }
    }
    if (filter.search) {
      const q = filter.search.trim().toLowerCase();
      if (q) {
        const searchStart = performance.now();
        items = items.filter((e) => this.getSearchableText(e).includes(q));
        this.nativeEngine?.recordExternalTelemetry(
          'history_deep_search',
          'typescript_fallback',
          performance.now() - searchStart
        );
      }
    }

    return items;
  }

  list(filter: ExecutionHistoryFilter = {}): ExecutionHistoryEntry[] {
    const items = this.applyFilters(filter);
    const limit = Math.max(1, Math.min(500, filter.limit ?? 200));
    return items.slice(0, limit);
  }

  listPaged(filter: ExecutionHistoryFilter = {}): ExecutionHistoryPagedResult {
    const items = this.applyFilters(filter);
    const totalCount = items.length;
    const pageSize = Math.max(1, Math.min(200, filter.pageSize ?? filter.limit ?? 50));
    const maxPage = Math.max(1, Math.ceil(totalCount / pageSize));
    const page = Math.max(1, Math.min(maxPage, filter.page ?? 1));
    const start = (page - 1) * pageSize;
    return {
      entries: items.slice(start, start + pageSize),
      totalCount,
      page,
      pageSize,
    };
  }

  getSummary(ownerUid?: string): ExecutionHistorySummary {
    const items = this.scopeEntries(ownerUid);
    const total = items.length;
    const good = items.filter((e) => e.outcome === 'good').length;
    const bad = items.filter((e) => e.outcome === 'bad').length;
    const active = items.filter((e) => e.outcome === 'active').length;
    const success = items.filter(
      (e) => e.status === 'success' || e.status === 'completed'
    ).length;
    const recovered = items.filter((e) => e.status === 'recovered').length;
    const completedWithWarnings = items.filter(
      (e) => e.status === 'completed_with_warnings'
    ).length;
    const failed = items.filter((e) => e.status === 'failed').length;
    const blocked = items.filter((e) => e.status === 'blocked').length;
    const cancelled = items.filter((e) => e.status === 'cancelled').length;
    const totalRetries = items.reduce((acc, e) => acc + (e.retries || 0), 0);
    const totalProviderSwitches = items.reduce(
      (acc, e) => acc + (e.providerSwitches?.length || 0),
      0
    );
    const avgDurationMs =
      total > 0
        ? Math.round(items.reduce((acc, e) => acc + (e.durationMs || 0), 0) / total)
        : 0;

    const bySeverity: Record<ExecutionSeverity, number> = {
      info: 0,
      warning: 0,
      recoverable_error: 0,
      critical_error: 0,
      blocking_error: 0,
    };
    for (const item of items) {
      const sev = item.severity || 'info';
      bySeverity[sev] = (bySeverity[sev] || 0) + 1;
    }

    return {
      total,
      good,
      bad,
      active,
      success,
      recovered,
      completedWithWarnings,
      failed,
      blocked,
      cancelled,
      totalRetries,
      totalProviderSwitches,
      avgDurationMs,
      bySeverity,
      distinct: {
        agents: Array.from(new Set(items.map((e) => e.agentName).filter(Boolean))).sort(),
        providers: Array.from(new Set(items.map((e) => e.providerName).filter(Boolean))).sort(),
        models: Array.from(new Set(items.map((e) => e.modelId).filter(Boolean))).sort(),
        projects: Array.from(
          new Set(items.map((e) => e.projectPath || '').filter(Boolean))
        ).sort(),
        severities: Array.from(
          new Set(items.map((e) => e.severity || 'info'))
        ) as ExecutionSeverity[],
      },
    };
  }

  private formatMarkdownValue(value: unknown, indent = ''): string[] {
    if (value === null) return [`${indent}null`];
    if (value === undefined) return [`${indent}N/D`];
    if (typeof value === 'boolean') return [`${indent}${value ? 'Sí' : 'No'}`];
    if (typeof value === 'number') return [`${indent}${String(value)}`];
    if (typeof value === 'string') return [`${indent}${value}`];
    try {
      const json = JSON.stringify(value, null, 2);
      return [`${indent}\`\`\`json`, ...json.split('\n').map((l) => `${indent}${l}`), `${indent}\`\`\``];
    } catch {
      return [`${indent}${String(value)}`];
    }
  }

  private renderMarkdownField(key: string, value: unknown): string[] {
    if (value && typeof value === 'object') {
      return [`- **${key}:**`, ...this.formatMarkdownValue(value, '  ')];
    }
    const formatted = formatDiagnosticValueForDisplay(value);
    if (formatted.includes('\n')) {
      return [`- **${key}:**`, '', '```text', formatted, '```', ''];
    }
    return [`- **${key}:** ${formatted}`];
  }

  /**
   * Generates a complete, chronological, secret-redacted Markdown report honoring active filters
   * (zero silent truncation) using the exact same structured diagnosis view as the UI.
   */
  exportMarkdown(filter: ExecutionHistoryFilter = {}): {
    filename: string;
    mimeType: string;
    content: string;
    eventCount: number;
  } {
    const exportStart = performance.now();
    const generatedAt = new Date().toISOString();
    // Use applyFilters directly so exports NEVER hit list()'s 500-record UI cap
    const matched = this.applyFilters(filter)
      .slice()
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp));

    // Single-pass sanitization & structural diagnosis view computation per record
    const prepared = matched.map((rawEv) => {
      const ev = sanitizeForExport(rawEv) as ExecutionHistoryEntry & Record<string, unknown>;
      const view = getStructuredDiagnosisView(ev as ExecutionEntryLike);
      return { ev, view };
    });

    let successes = 0;
    let errors = 0;
    let cancelled = 0;
    let warnings = 0;
    let recoveries = 0;
    let pending = 0;
    let withDiagnosis = 0;
    for (let i = 0; i < prepared.length; i++) {
      const { ev, view } = prepared[i];
      if (GOOD_STATUSES.has(ev.status) && !ev.recovered) successes++;
      if (ev.status === 'failed' || ev.status === 'blocked') errors++;
      if (ev.status === 'cancelled') cancelled++;
      if (ev.severity === 'warning' || ev.status === 'completed_with_warnings') warnings++;
      if (ev.recovered || ev.status === 'recovered') recoveries++;
      if (ACTIVE_STATUSES.has(ev.status)) pending++;
      if (view.hasStructuredDiagnosis) withDiagnosis++;
    }
    const withoutDiagnosis = prepared.length - withDiagnosis;
    const range =
      prepared.length > 0
        ? `${prepared[0].ev.timestamp} → ${prepared[prepared.length - 1].ev.timestamp}`
        : 'Sin eventos en el rango';

    const activeFilters = Object.entries(filter)
      .filter(
        ([k, v]) =>
          k !== 'ownerUid' &&
          k !== 'limit' &&
          k !== 'page' &&
          k !== 'pageSize' &&
          v !== undefined &&
          v !== ''
      )
      .map(([k, v]) => `${k}=${redactSecrets(String(v))}`);

    const lines: string[] = [
      '# INFORME DE HISTORIAL MINATO',
      '',
      '## Información general',
      '',
      `- Fecha de generación: ${generatedAt}`,
      `- Rango temporal: ${range}`,
      `- Filtros aplicados: ${activeFilters.length > 0 ? activeFilters.join(', ') : 'Ninguno (historial completo)'}`,
      `- Total de eventos: ${prepared.length}`,
      `- Operaciones exitosas: ${successes}`,
      `- Errores (fallidos/bloqueados): ${errors}`,
      `- Cancelados: ${cancelled}`,
      `- Advertencias: ${warnings}`,
      `- Recuperaciones: ${recoveries}`,
      `- Pendientes/activos: ${pending}`,
      `- Con diagnóstico estructural: ${withDiagnosis}`,
      `- Sin diagnóstico estructural (legado/informativo): ${withoutDiagnosis}`,
      `- Truncamiento: No (0 registros omitidos)`,
      `- Redacción de secretos: Activa`,
      '',
      '## Eventos',
      '',
    ];

    if (prepared.length === 0) {
      lines.push('No se encontraron eventos para los filtros seleccionados.', '');
    } else {
      prepared.forEach(({ ev, view }, idx) => {
        const seq = String(idx + 1).padStart(6, '0');
        const headingSuffix = view.errorCode || ev.status || 'evento';
        const datePart = typeof ev.timestamp === 'string' ? ev.timestamp.slice(0, 10) : 'N/A';
        const timePart =
          typeof ev.timestamp === 'string' && ev.timestamp.length >= 23
            ? `${ev.timestamp.slice(11, 23)}Z`
            : typeof ev.timestamp === 'string'
              ? ev.timestamp
              : 'N/A';
        const sourceLabel = EXECUTION_SOURCE_LABELS[ev.source] || ev.source || 'N/A';
        const statusLabel = EXECUTION_STATUS_LABELS[ev.status] || ev.status || 'N/A';
        const providerModel = `${ev.providerName || 'local'}${ev.modelId ? `/${ev.modelId}` : ''}`;
        const initialProviderModel =
          ev.initialProviderName || ev.initialModelId
            ? `${ev.initialProviderName || ev.providerName || '-'}/${ev.initialModelId || ev.modelId || '-'}`
            : null;
        const additionalEvidence = extractExportAdditionalEvidence(view);
        const hasAdditional = Object.keys(additionalEvidence).length > 0;
        const isNegativeOrIncident =
          ev.status === 'failed' ||
          ev.status === 'blocked' ||
          ev.status === 'cancelled' ||
          Boolean(ev.originalError) ||
          Boolean(ev.finalError) ||
          Boolean(view.hasStructuredDiagnosis);

        lines.push(
          `### Evento ${seq} — ${headingSuffix}`,
          '',
          '#### Información general',
          '',
          `- Estado: ${statusLabel} (${ev.status})`,
          `- Outcome: ${ev.outcome || deriveOutcome(ev.status)}`,
          `- Severidad: ${ev.severity || 'info'}`,
          `- ID: ${ev.id}`,
          `- Fecha: ${datePart}`,
          `- Hora: ${timePart}`,
          `- Fecha y hora ISO: ${ev.timestamp}`,
          ...(ev.finishedAt ? [`- Finalizado en: ${ev.finishedAt}`] : []),
          `- Origen: ${sourceLabel} (${ev.source})`,
          `- Módulo / Agente: ${ev.agentName || 'Sistema'}${ev.agentId ? ` (agentId: ${ev.agentId})` : ''}`,
          `- Proyecto: ${ev.projectPath || 'N/A'}`,
          `- Proveedor/modelo: ${providerModel}`,
          ...(initialProviderModel && initialProviderModel !== providerModel
            ? [`- Proveedor/modelo inicial: ${initialProviderModel}`]
            : []),
          `- Operación: ${sourceLabel} · ${ev.operation || 'N/A'}`,
          `- Etapa: ${ev.stage || 'N/A'}`,
          `- Componente/archivo: ${ev.componentOrFile || 'N/A'}`,
          `- Duración: ${typeof ev.durationMs === 'number' ? `${ev.durationMs} ms` : 'N/A'}`,
          `- Reintentos: ${ev.retries ?? 0}`,
          `- Rotaciones de API Key: ${ev.keyRotations ?? 0}`,
          ...(ev.runId ? [`- runId: ${ev.runId}`] : []),
          ...(ev.sessionId ? [`- sessionId: ${ev.sessionId}`] : []),
          ...(ev.taskId ? [`- taskId: ${ev.taskId}`] : []),
          ''
        );

        if (view.providerSwitches.length > 0) {
          lines.push('#### Cambios de proveedor (fallbacks)', '');
          for (const sw of view.providerSwitches) {
            lines.push(
              `- ${sw.timestamp || 'N/A'} — ${sw.fromProvider}/${sw.fromModel} → ${sw.toProvider}/${sw.toModel}` +
                `${sw.errorCategory ? ` (${sw.errorCategory})` : ''} — Motivo: ${sw.reason || 'N/A'}`
            );
          }
          lines.push('');
        }

        if (ev.originalError || ev.finalError || ev.originalErrorCategory) {
          lines.push('#### Error original completo', '');
          if (ev.originalErrorCategory) {
            lines.push(`- **Categoría original:** ${ev.originalErrorCategory}`);
          }
          if (ev.originalError) {
            lines.push(ev.originalError);
          } else {
            lines.push('No se registró `originalError` en este evento.');
          }
          if (ev.finalError && ev.finalError !== ev.originalError) {
            lines.push('', '- **Error final:**', ev.finalError);
          }
          lines.push('');
        } else if (isNegativeOrIncident) {
          lines.push(
            '#### Error original completo',
            '',
            'No disponible (este registro no almacena `originalError` ni `finalError`).',
            ''
          );
        }

        lines.push('#### Diagnóstico estructural completo', '');
        if (view.hasStructuredDiagnosis) {
          for (const field of view.canonicalFields) {
            if (field.key === 'canRetryAutomatically') {
              const retryVal = field.present ? (field.value ? 'Sí' : 'No') : 'No disponible';
              const attemptedField = view.canonicalFields.find((f) => f.key === 'recoveryAttempted');
              const attemptedVal = attemptedField?.present
                ? attemptedField.value
                  ? 'Sí'
                  : 'No'
                : 'No disponible';
              lines.push(`- **canRetryAutomatically:** ${retryVal} (intentado: ${attemptedVal})`);
              continue;
            }
            if (field.key === 'recoveryAttempted') {
              lines.push(
                `- **recoveryAttempted:** ${field.present ? (field.value ? 'Sí' : 'No') : 'No disponible'}`
              );
              continue;
            }
            if (!field.present) {
              lines.push(`- **${field.key}:** No disponible`);
              continue;
            }
            lines.push(...this.renderMarkdownField(field.key, field.value));
          }
          if (view.extraDiagnosisFields.length > 0) {
            lines.push('', '**Campos adicionales del diagnóstico:**', '');
            for (const [extraKey, extraVal] of view.extraDiagnosisFields) {
              lines.push(...this.renderMarkdownField(extraKey, extraVal));
            }
          }
        } else {
          lines.push(
            'Diagnóstico estructural no disponible en este registro antiguo/informativo. Se exportan todos los campos que realmente existen en el evento.'
          );
        }
        lines.push('');

        lines.push('#### Línea de tiempo', '');
        if (view.hasTimeline) {
          for (const tl of view.timeline) {
            const tlTime =
              typeof tl.timestamp === 'string' && tl.timestamp.length >= 19
                ? `${tl.timestamp.slice(11, 19)} (${tl.timestamp})`
                : tl.timestamp || 'N/A';
            const stageTag = tl.stage ? ` [${tl.stage}]` : '';
            const sevTag = tl.severity ? ` {${tl.severity}}` : '';
            const provTag =
              tl.providerName || tl.modelId
                ? ` (${tl.providerName || '-'}/${tl.modelId || '-'})`
                : '';
            lines.push(`- ${tlTime} — ${tl.status}${stageTag}${sevTag}${provTag} — ${tl.message || ''}`);
            // Preserve any extra/unknown fields stored on timeline entries
            const tlKnown = new Set([
              'timestamp',
              'status',
              'stage',
              'severity',
              'message',
              'providerName',
              'modelId',
            ]);
            for (const [tk, tv] of Object.entries(tl)) {
              if (!tlKnown.has(tk) && tv !== undefined) {
                lines.push(...this.renderMarkdownField(tk, tv).map((l) => `  ${l}`));
              }
            }
          }
        } else {
          lines.push('Línea de tiempo no disponible para este registro.');
        }
        lines.push('');

        lines.push('#### Evidencias adicionales', '');
        if (hasAdditional) {
          for (const [ek, evVal] of Object.entries(additionalEvidence)) {
            lines.push(...this.renderMarkdownField(ek, evVal));
          }
        } else {
          lines.push('Sin evidencias adicionales registradas.');
        }
        lines.push('');

        const outcomeSummary = ev.recoverySummary
          ? ev.recoverySummary
          : view.recoveryResult
            ? view.recoveryResult
            : ev.finalError
              ? ev.finalError
              : statusLabel;
        lines.push(
          '#### Resultado',
          '',
          `- Estado final real: ${statusLabel} (${ev.status})`,
          `- Recuperación ejecutada/lograda: ${ev.recovered ? 'Sí' : 'No'}`,
          `- Resumen de resultado: ${outcomeSummary}`,
          ...(view.suggestedAction ? [`- Acción sugerida: ${view.suggestedAction}`] : []),
          ''
        );
      });
    }

    // Group recurring errors reusing already-sanitized single-pass diagnosis views
    const errorCounts = new Map<string, number>();
    for (let i = 0; i < prepared.length; i++) {
      const { ev, view } = prepared[i];
      const errText = view.errorCode || ev.finalError || ev.originalError;
      if (errText) {
        const key = errText.slice(0, 140);
        errorCounts.set(key, (errorCounts.get(key) || 0) + 1);
      }
    }
    const recurring = Array.from(errorCounts.entries())
      .filter(([, count]) => count >= 2)
      .sort((a, b) => b[1] - a[1]);

    lines.push('## Resumen', '');
    lines.push(
      `- Problemas recurrentes: ${
        recurring.length > 0
          ? recurring.map(([msg, c]) => `${msg} (${c}x)`).join(' | ')
          : 'Ninguno detectado en este filtro'
      }`
    );
    lines.push(`- Errores pendientes: ${errors}`);
    lines.push(`- Cancelados: ${cancelled}`);
    lines.push(`- Advertencias: ${warnings}`);
    lines.push(`- Errores solucionados: ${recoveries}`);
    lines.push(`- Recuperaciones: ${recoveries}`);
    lines.push(`- Con diagnóstico estructural: ${withDiagnosis}`);
    lines.push(`- Sin diagnóstico estructural: ${withoutDiagnosis}`);
    lines.push(
      `- Observaciones: Exportación generada con diagnóstico estructural completo, sin secretos ni truncamiento silencioso (${prepared.length} registros).`
    );
    lines.push('');

    const content = lines.join('\n');
    this.nativeEngine?.recordExternalTelemetry(
      'history_export_md',
      'typescript_fallback',
      performance.now() - exportStart
    );
    const stamp = generatedAt.slice(0, 19).replace(/[:T]/g, '-');
    return {
      filename: `minato-historial-${stamp}.md`,
      mimeType: 'text/markdown; charset=utf-8',
      content,
      eventCount: prepared.length,
    };
  }

  /**
   * Generates a complete, valid, secret-redacted JSON export honoring active filters
   * (zero silent truncation) and preserving the full nested diagnostic hierarchy.
   */
  exportJson(filter: ExecutionHistoryFilter = {}): {
    filename: string;
    mimeType: string;
    content: string;
    eventCount: number;
  } {
    const exportStart = performance.now();
    const generatedAt = new Date().toISOString();
    // Use applyFilters directly so exports NEVER hit list()'s 500-record UI cap
    const matched = this.applyFilters(filter)
      .slice()
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp));

    // Single-pass sanitization, view computation, stats, incidents, recoveries, relations & results
    const sanitizedEvents: Array<ExecutionHistoryEntry & Record<string, unknown>> = [];
    const diagnostics: Array<Record<string, unknown>> = [];
    const incidents: Array<ExecutionHistoryEntry & Record<string, unknown>> = [];
    const recoveries: Array<ExecutionHistoryEntry & Record<string, unknown>> = [];
    const relations: Array<Record<string, unknown>> = [];
    const errors: Array<Record<string, unknown>> = [];
    const results: Array<Record<string, unknown>> = [];

    let successes = 0;
    let errorCount = 0;
    let failed = 0;
    let blocked = 0;
    let warnings = 0;
    let recoveryCount = 0;
    let active = 0;
    let cancelled = 0;
    let withStructuredDiagnosis = 0;
    let withTimeline = 0;

    for (let i = 0; i < matched.length; i++) {
      const ev = sanitizeForExport(matched[i]) as ExecutionHistoryEntry & Record<string, unknown>;
      const view = getStructuredDiagnosisView(ev as ExecutionEntryLike);
      const rawAdditional = extractExportAdditionalEvidence(view);
      const additionalEvidence =
        Object.keys(rawAdditional).length > 0 ? rawAdditional : null;

      sanitizedEvents.push(ev);

      if (view.hasStructuredDiagnosis) withStructuredDiagnosis++;
      if (view.hasTimeline) withTimeline++;
      if (GOOD_STATUSES.has(ev.status) && !ev.recovered) successes++;
      if (ev.status === 'failed' || ev.status === 'blocked') errorCount++;
      if (ev.status === 'failed') failed++;
      if (ev.status === 'blocked') blocked++;
      if (ev.severity === 'warning' || ev.status === 'completed_with_warnings') warnings++;
      if (ev.recovered || ev.status === 'recovered') {
        recoveryCount++;
        recoveries.push(ev);
      }
      if (ACTIVE_STATUSES.has(ev.status)) active++;
      if (ev.status === 'cancelled') cancelled++;

      diagnostics.push({
        eventId: ev.id,
        timestamp: ev.timestamp,
        status: ev.status,
        outcome: ev.outcome,
        severity: ev.severity || 'info',
        hasStructuredDiagnosis: view.hasStructuredDiagnosis,
        diagnosis: view.diagnosis,
        hasTimeline: view.hasTimeline,
        timeline: view.timeline,
        providerSwitches: view.providerSwitches,
        additionalEvidence,
      });

      if (ev.runId || ev.taskId || ev.sessionId || ev.agentId) {
        relations.push({
          eventId: ev.id,
          runId: ev.runId || null,
          taskId: ev.taskId || null,
          sessionId: ev.sessionId || null,
          agentId: ev.agentId || null,
          source: ev.source,
        });
      }

      results.push({
        id: ev.id,
        status: ev.status,
        outcome: ev.outcome,
        severity: ev.severity || 'info',
        durationMs: ev.durationMs ?? null,
        recovered: Boolean(ev.recovered),
        recoverySummary: ev.recoverySummary || null,
        errorCode: view.errorCode,
        suggestedAction: view.suggestedAction,
        hasStructuredDiagnosis: view.hasStructuredDiagnosis,
      });

      if (
        ev.status === 'failed' ||
        ev.status === 'blocked' ||
        ev.status === 'cancelled' ||
        Boolean(ev.originalError) ||
        Boolean(ev.finalError)
      ) {
        incidents.push(ev);
        errors.push({
          ...ev,
          hasStructuredDiagnosis: view.hasStructuredDiagnosis,
          errorCode: view.errorCode,
          originalError: ev.originalError || null,
          finalError: ev.finalError || null,
          technicalCause: view.diagnosis?.technicalCause ?? null,
          humanSummary: view.diagnosis?.humanSummary ?? null,
          impact: view.diagnosis?.impact ?? null,
          recoveryResult: view.diagnosis?.recoveryResult ?? ev.recoverySummary ?? null,
          suggestedAction: view.diagnosis?.suggestedAction ?? null,
          rawOriginalError: view.diagnosis?.rawOriginalError ?? ev.originalError ?? null,
          diagnosis: view.diagnosis,
          timeline: view.timeline,
          evidences: additionalEvidence,
        });
      }
    }

    const stats = {
      total: matched.length,
      successes,
      errors: errorCount,
      failed,
      blocked,
      warnings,
      recoveries: recoveryCount,
      active,
      cancelled,
      withStructuredDiagnosis,
      withoutStructuredDiagnosis: matched.length - withStructuredDiagnosis,
      withTimeline,
    };

    const sanitizedFilters: Record<string, string> = {};
    for (const [k, v] of Object.entries(filter)) {
      if (
        k !== 'ownerUid' &&
        k !== 'limit' &&
        k !== 'page' &&
        k !== 'pageSize' &&
        v !== undefined &&
        v !== ''
      ) {
        sanitizedFilters[k] = redactSecrets(String(v));
      }
    }

    const payload = {
      metadata: {
        product: 'MINATO AI STUDIO',
        schemaVersion: '2.0',
        exportedAt: generatedAt,
        redacted: true,
        truncated: false,
        totalMatched: matched.length,
        diagnosticSource: 'shared/executionDiagnostics',
      },
      filters: sanitizedFilters,
      statistics: stats,
      events: sanitizedEvents,
      diagnostics,
      incidents,
      relations,
      results,
      errors,
      recoveries,
    };

    const content = JSON.stringify(payload, null, 2);
    this.nativeEngine?.recordExternalTelemetry(
      'history_export_json',
      'typescript_fallback',
      performance.now() - exportStart
    );
    const stamp = generatedAt.slice(0, 19).replace(/[:T]/g, '-');
    return {
      filename: `minato-historial-${stamp}.json`,
      mimeType: 'application/json; charset=utf-8',
      content,
      eventCount: matched.length,
    };
  }
}
