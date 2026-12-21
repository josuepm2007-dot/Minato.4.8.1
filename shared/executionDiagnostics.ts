/**
 * Fuente única de verdad para el diagnóstico estructural, campos adicionales
 * y línea de tiempo del Historial de MINATO AI STUDIO.
 *
 * Consumido tanto por la interfaz (HistoryTab.tsx) como por los exportadores
 * Markdown / JSON del backend (server/executionHistory.ts).
 */

export const CANONICAL_DIAGNOSIS_KEYS = [
  'errorCode',
  'errorCategory',
  'originModule',
  'affectedStage',
  'originProvider',
  'originModel',
  'canRetryAutomatically',
  'recoveryAttempted',
  'humanSummary',
  'technicalCause',
  'impact',
  'recoveryResult',
  'suggestedAction',
  'rawOriginalError',
] as const;

export type CanonicalDiagnosisKey = (typeof CANONICAL_DIAGNOSIS_KEYS)[number];

const CANONICAL_DIAGNOSIS_KEY_SET = new Set<string>(CANONICAL_DIAGNOSIS_KEYS);

export const KNOWN_ENTRY_KEYS = new Set<string>([
  'id',
  'ownerUid',
  'timestamp',
  'finishedAt',
  'source',
  'runId',
  'sessionId',
  'taskId',
  'agentId',
  'agentName',
  'operation',
  'stage',
  'projectPath',
  'componentOrFile',
  'providerName',
  'modelId',
  'initialProviderName',
  'initialModelId',
  'outcome',
  'status',
  'severity',
  'durationMs',
  'retries',
  'keyRotations',
  'providerSwitches',
  'recovered',
  'originalError',
  'originalErrorCategory',
  'finalError',
  'recoverySummary',
  'diagnosis',
  'timeline',
  'metadata',
]);

export const EXECUTION_SOURCE_LABELS: Record<string, string> = {
  global_chat: 'Chat Global',
  chat: 'Chat IA',
  agent: 'Agente IA',
  workflow: 'Workflow',
  research: 'Research Hub',
  repair: 'Autorreparación',
  live_studio: 'Live Studio',
  projects: 'Proyectos',
  tasks: 'Centro de tareas',
  documents: 'Documentos',
  engineering: 'Engineering Core',
  providers: 'Proveedores',
  system: 'Sistema',
};

export const EXECUTION_STATUS_LABELS: Record<string, string> = {
  pending: 'Pendiente',
  queued: 'En cola',
  analyzing: 'Analizando',
  running: 'En ejecución',
  waiting_response: 'Esperando respuesta',
  recovering: 'Recuperando',
  retrying: 'Reintentando',
  success: 'Éxito',
  completed: 'Completado',
  recovered: 'Recuperado',
  completed_with_warnings: 'Completado con advertencias',
  failed: 'Fallido',
  blocked: 'Bloqueado',
  cancelled: 'Cancelado',
};

export interface DiagnosisTimelineEntryLike {
  timestamp: string;
  status: string;
  stage?: string;
  severity?: string;
  message: string;
  providerName?: string;
  modelId?: string;
}

export interface DiagnosisProviderSwitchLike {
  timestamp: string;
  fromProvider: string;
  fromModel: string;
  toProvider: string;
  toModel: string;
  reason: string;
  errorCategory?: string;
}

export interface ExecutionEntryLike {
  id?: string;
  timestamp?: string;
  finishedAt?: string;
  source?: string;
  runId?: string;
  sessionId?: string;
  taskId?: string;
  agentId?: string;
  agentName?: string;
  operation?: string;
  stage?: string;
  projectPath?: string;
  componentOrFile?: string;
  providerName?: string;
  modelId?: string;
  initialProviderName?: string;
  initialModelId?: string;
  outcome?: string;
  status?: string;
  severity?: string;
  durationMs?: number;
  retries?: number;
  keyRotations?: number;
  providerSwitches?: DiagnosisProviderSwitchLike[];
  recovered?: boolean;
  originalError?: string;
  originalErrorCategory?: string;
  finalError?: string;
  recoverySummary?: string;
  diagnosis?: object;
  timeline?: DiagnosisTimelineEntryLike[];
  metadata?: object;
}

export interface StructuredDiagnosisFieldItem {
  key: CanonicalDiagnosisKey;
  present: boolean;
  value: unknown;
}

export interface StructuredDiagnosisView {
  hasStructuredDiagnosis: boolean;
  diagnosis: Record<string, unknown> | null;
  canonicalFields: StructuredDiagnosisFieldItem[];
  canonicalFieldCount: number;
  presentCanonicalCount: number;
  extraDiagnosisFields: Array<[string, unknown]>;
  timeline: DiagnosisTimelineEntryLike[];
  hasTimeline: boolean;
  providerSwitches: DiagnosisProviderSwitchLike[];
  metadata: Record<string, unknown> | null;
  extraEntryFields: Record<string, unknown>;
  hasAdditionalEvidence: boolean;
  hasAnyDiagnosticData: boolean;
  errorCode: string | null;
  suggestedAction: string | null;
  recoveryResult: string | null;
}

export function sortTimelineChronologically(
  timeline: DiagnosisTimelineEntryLike[] | undefined
): DiagnosisTimelineEntryLike[] {
  if (!Array.isArray(timeline) || timeline.length === 0) {
    return [];
  }
  return timeline
    .map((ev, index) => ({
      ev,
      index,
      ms: typeof ev?.timestamp === 'string' ? Date.parse(ev.timestamp) : NaN,
    }))
    .sort((a, b) => {
      const aValid = Number.isFinite(a.ms);
      const bValid = Number.isFinite(b.ms);
      if (aValid && bValid && a.ms !== b.ms) return a.ms - b.ms;
      if (typeof a.ev?.timestamp === 'string' && typeof b.ev?.timestamp === 'string') {
        const cmp = a.ev.timestamp.localeCompare(b.ev.timestamp);
        if (cmp !== 0) return cmp;
      }
      return a.index - b.index;
    })
    .map((item) => item.ev);
}

/**
 * Extrae una vista unificada y sin pérdida de información del diagnóstico
 * estructural, línea de tiempo, switches de proveedor, metadata y campos
 * desconocidos/futuros de cualquier registro de historial.
 */
export function getStructuredDiagnosisView(
  entry: ExecutionEntryLike | null | undefined
): StructuredDiagnosisView {
  if (!entry || typeof entry !== 'object') {
    return {
      hasStructuredDiagnosis: false,
      diagnosis: null,
      canonicalFields: CANONICAL_DIAGNOSIS_KEYS.map((key) => ({
        key,
        present: false,
        value: undefined,
      })),
      canonicalFieldCount: CANONICAL_DIAGNOSIS_KEYS.length,
      presentCanonicalCount: 0,
      extraDiagnosisFields: [],
      timeline: [],
      hasTimeline: false,
      providerSwitches: [],
      metadata: null,
      extraEntryFields: {},
      hasAdditionalEvidence: false,
      hasAnyDiagnosticData: false,
      errorCode: null,
      suggestedAction: null,
      recoveryResult: null,
    };
  }

  const rawDiag =
    entry.diagnosis && typeof entry.diagnosis === 'object' && !Array.isArray(entry.diagnosis)
      ? (entry.diagnosis as Record<string, unknown>)
      : null;

  const hasStructuredDiagnosis = Boolean(rawDiag && Object.keys(rawDiag).length > 0);

  const canonicalFields: StructuredDiagnosisFieldItem[] = CANONICAL_DIAGNOSIS_KEYS.map((key) => {
    const present = Boolean(rawDiag && Object.prototype.hasOwnProperty.call(rawDiag, key) && rawDiag[key] !== undefined);
    return {
      key,
      present,
      value: present ? rawDiag![key] : undefined,
    };
  });

  const presentCanonicalCount = canonicalFields.filter((f) => f.present).length;

  const extraDiagnosisFields: Array<[string, unknown]> = rawDiag
    ? Object.entries(rawDiag).filter(
        ([k, v]) => !CANONICAL_DIAGNOSIS_KEY_SET.has(k) && v !== undefined
      )
    : [];

  const timeline = sortTimelineChronologically(entry.timeline);
  const hasTimeline = timeline.length > 0;

  const providerSwitches = Array.isArray(entry.providerSwitches)
    ? entry.providerSwitches
    : [];

  const metadata =
    entry.metadata && typeof entry.metadata === 'object' && !Array.isArray(entry.metadata)
      ? Object.keys(entry.metadata).length > 0
        ? (entry.metadata as Record<string, unknown>)
        : null
      : null;

  const extraEntryFields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(entry)) {
    if (!KNOWN_ENTRY_KEYS.has(k) && v !== undefined) {
      extraEntryFields[k] = v;
    }
  }

  const hasAdditionalEvidence =
    extraDiagnosisFields.length > 0 ||
    metadata !== null ||
    Object.keys(extraEntryFields).length > 0;

  const errorCode =
    rawDiag && typeof rawDiag.errorCode === 'string' && rawDiag.errorCode.trim()
      ? rawDiag.errorCode.trim()
      : null;

  const suggestedAction =
    rawDiag && typeof rawDiag.suggestedAction === 'string' && rawDiag.suggestedAction.trim()
      ? rawDiag.suggestedAction.trim()
      : null;

  const recoveryResult =
    rawDiag && typeof rawDiag.recoveryResult === 'string' && rawDiag.recoveryResult.trim()
      ? rawDiag.recoveryResult.trim()
      : null;

  return {
    hasStructuredDiagnosis,
    diagnosis: rawDiag,
    canonicalFields,
    canonicalFieldCount: CANONICAL_DIAGNOSIS_KEYS.length,
    presentCanonicalCount,
    extraDiagnosisFields,
    timeline,
    hasTimeline,
    providerSwitches,
    metadata,
    extraEntryFields,
    hasAdditionalEvidence,
    hasAnyDiagnosticData:
      hasStructuredDiagnosis || hasTimeline || hasAdditionalEvidence || providerSwitches.length > 0,
    errorCode,
    suggestedAction,
    recoveryResult,
  };
}

/**
 * Consolida evidencias adicionales (campos extra de diagnosis, metadata y
 * campos raíz desconocidos/futuros) preservando objetos anidados sin aplanar.
 */
export function extractExportAdditionalEvidence(
  view: StructuredDiagnosisView
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (view.extraDiagnosisFields.length > 0) {
    out.diagnosisExtraFields = Object.fromEntries(view.extraDiagnosisFields);
  }
  if (view.metadata && Object.keys(view.metadata).length > 0) {
    out.metadata = view.metadata;
  }
  if (Object.keys(view.extraEntryFields).length > 0) {
    out.entryExtraFields = view.extraEntryFields;
  }
  return out;
}

export function formatDiagnosticValueForDisplay(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'N/D';
  if (typeof value === 'boolean') return value ? 'Sí' : 'No';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function getDiagnosisSearchableText(entry: ExecutionEntryLike): string {
  const view = getStructuredDiagnosisView(entry);
  const parts: string[] = [
    entry.id || '',
    entry.agentName || '',
    entry.operation || '',
    entry.stage || '',
    entry.projectPath || '',
    entry.componentOrFile || '',
    entry.providerName || '',
    entry.modelId || '',
    entry.initialProviderName || '',
    entry.initialModelId || '',
    entry.runId || '',
    entry.sessionId || '',
    entry.taskId || '',
    entry.originalError || '',
    entry.originalErrorCategory || '',
    entry.finalError || '',
    entry.recoverySummary || '',
  ];

  if (view.diagnosis) {
    for (const val of Object.values(view.diagnosis)) {
      if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
        parts.push(String(val));
      } else if (val && typeof val === 'object') {
        try {
          parts.push(JSON.stringify(val));
        } catch {
          // ignore unserializable values
        }
      }
    }
  }

  for (const ev of view.timeline) {
    parts.push(ev.message || '', ev.stage || '', ev.status || '');
  }

  return parts.join(' ').toLowerCase();
}
