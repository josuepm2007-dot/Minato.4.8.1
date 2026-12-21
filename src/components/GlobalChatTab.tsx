import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Brain,
  CheckCircle2,
  ClipboardCopy,
  Clock,
  Code2,
  Cpu,
  Download,
  ExternalLink,
  Eye,
  FileText,
  Gauge,
  Layers,
  Loader2,
  MessageSquarePlus,
  Network,
  Paperclip,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Sparkles,
  Square,
  Trash2,
  Wrench,
} from 'lucide-react';
import type {
  AgentProfile,
  AgentRunStatus,
  AgentToolExecutionLog,
  ContextOptimizationNotice,
  ContextOverflowAlert,
  CoordinationMode,
  EngineeringPhase,
  EngineeringRunExtension,
  ErrorChronometryRecord,
  GlobalAgentExecution,
  GlobalChatMode,
  GlobalChatRun,
  GlobalLiveNote,
  GlobalSession,
  IntelligenceIncidentRecord,
  ManualAgentOverride,
  MemoryScope,
  ModelCatalogEntry,
  OrchestratorStageId,
  QualityGateReport,
  RecoveryEvent,
  RoutingAssignment,
  RoutingProfile,
  RunTelemetrySnapshot,
  SecurityAuditReport,
  StoredDocumentItem,
  StructuredBusMessage,
  StructuredExecutionPlan,
  StudioSettings,
  TeamAdaptationEvent,
  UploadedAttachment,
  UsageSummarySnapshot,
  WorkflowDefinition,
  WorkflowId,
  WorkflowRunRecord,
} from '../types';
import { ENGINEERING_PHASE_ORDER } from '../types';
import { apiFetch, readJsonResponse, requestServerApproval } from '../utils/http';
import type { SavedProviderRecord } from '../utils/providerStorage';
import { AgentExecutionCard } from './global-chat/AgentExecutionCard';
import {
  formatExactClock,
  formatMsReadable,
  PerformancePanel,
} from './global-chat/PerformancePanel';
import { FileTypeIcon } from './file-explorer/fileVisuals';
import { MarkdownView } from './MarkdownView';
import { UsageResourcesPanel } from './UsageResourcesPanel';

interface GlobalChatTabProps {
  sessions: GlobalSession[];
  agents: AgentProfile[];
  availableProviders: string[];
  modelCatalog?: ModelCatalogEntry[];
  documents: StoredDocumentItem[];
  activeProjectPath: string;
  settings: StudioSettings;
  getSavedProvidersForSync: () => SavedProviderRecord[];
  onRefreshSessions: () => Promise<void>;
  onRefreshTasks: () => Promise<void>;
  onRefreshWorkspace?: () => Promise<void>;
  onOpenMemoryManager: () => void;
  onOpenLiveStudio?: (projectPath?: string) => void | Promise<void>;
  onOpenIntelligence?: () => void;
  onSendSynthesisToCodingAgent: (synthesisPrompt: string) => void;
  onAlert: (title: string, message: string) => Promise<void>;
  onConfirm: (
    title: string,
    message: string,
    variant?: 'info' | 'warning' | 'danger'
  ) => Promise<boolean>;
  onPrompt: (
    title: string,
    message: string,
    defaultValue?: string
  ) => Promise<string | null>;
  onStatusMessage: (msg: string) => void;
  onBusyChange: (busy: boolean) => void;
}

const STATUS_BADGE: Record<
  AgentRunStatus,
  { label: string; colorClass: string }
> = {
  disconnected: { label: 'Desconectado', colorClass: 'text-slate-500' },
  connecting: { label: 'Conectando...', colorClass: 'text-sky-400' },
  available: { label: 'Disponible', colorClass: 'text-slate-300' },
  working: { label: 'Trabajando...', colorClass: 'text-indigo-300' },
  waiting: { label: 'Esperando', colorClass: 'text-amber-300' },
  blocked: { label: 'Bloqueado', colorClass: 'text-rose-300' },
  warning: { label: 'Advertencia', colorClass: 'text-amber-300' },
  repairing: { label: 'Reparando...', colorClass: 'text-amber-300' },
  verifying: { label: 'Verificando...', colorClass: 'text-cyan-300' },
  completed: { label: 'Completado', colorClass: 'text-emerald-400' },
  error: { label: 'Error', colorClass: 'text-rose-400' },
  cancelled: { label: 'Cancelado', colorClass: 'text-amber-400' },
};

function dedupeTeamAdaptations(items: TeamAdaptationEvent[]): TeamAdaptationEvent[] {
  const seen = new Set<string>();
  const out: TeamAdaptationEvent[] = [];
  for (const item of items) {
    if (!item) continue;
    const dedupeKey =
      item.id && item.id.trim()
        ? item.id.trim()
        : `${item.agentId}:${item.action}:${item.waveIndex}:${item.roundNumber ?? 0}:${item.timestamp ?? ''}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(item);
  }
  return out;
}

export function GlobalChatTab({
  sessions,
  agents,
  availableProviders,
  modelCatalog = [],
  documents,
  activeProjectPath,
  settings,
  getSavedProvidersForSync,
  onRefreshSessions,
  onRefreshTasks,
  onRefreshWorkspace,
  onOpenMemoryManager,
  onOpenLiveStudio,
  onOpenIntelligence,
  onSendSynthesisToCodingAgent,
  onAlert,
  onConfirm,
  onPrompt,
  onStatusMessage,
  onBusyChange,
}: GlobalChatTabProps) {
  const [activeSessionId, setActiveSessionId] = useState<string>('');
  const [selectedAgentIds, setSelectedAgentIds] = useState<string[]>([]);
  const [mode, setMode] = useState<GlobalChatMode>('rounds');
  const [coordinationMode, setCoordinationMode] = useState<CoordinationMode>('auto');
  const [selectionScope, setSelectionScope] = useState<'catalog' | 'selected'>('catalog');
  const [agentSearchFilter, setAgentSearchFilter] = useState<string>('');
  const [routingProfile, setRoutingProfile] = useState<RoutingProfile>('balanced');
  const [allowWorkspaceWrite, setAllowWorkspaceWrite] = useState<boolean>(true);
  const [manualReadOnlyLock, setManualReadOnlyLock] = useState<boolean>(false);
  const [manualOverrides, setManualOverrides] = useState<
    Record<string, ManualAgentOverride>
  >({});
  const [editingManualAgentId, setEditingManualAgentId] = useState<string>('');
  const [maxRounds, setMaxRounds] = useState<number>(settings.defaultMaxRounds || 2);
  const [orchestratorProvider, setOrchestratorProvider] = useState<string>('');
  const [allowPaid, setAllowPaid] = useState<boolean>(!settings.freeModeOnly);
  const [memoryScopes, setMemoryScopes] = useState<MemoryScope[]>([
    'global',
    'project',
    'agent',
  ]);
  const [selectedDocumentIds, setSelectedDocumentIds] = useState<string[]>([]);
  const [uploadedAttachments, setUploadedAttachments] = useState<
    UploadedAttachment[]
  >([]);
  const [instruction, setInstruction] = useState('');
  const [uploading, setUploading] = useState(false);
  const [contextNotice, setContextNotice] =
    useState<ContextOptimizationNotice | null>(null);
  const [contextOverflow, setContextOverflow] =
    useState<ContextOverflowAlert | null>(null);

  // Live run & smart router state
  const [running, setRunning] = useState(false);
  const [paused, setPaused] = useState(false);
  const [liveElapsedMs, setLiveElapsedMs] = useState(0);
  const [liveTelemetry, setLiveTelemetry] = useState<RunTelemetrySnapshot | null>(null);
  const [fetchedHistoryTelemetry, setFetchedHistoryTelemetry] =
    useState<RunTelemetrySnapshot | null>(null);
  const [liveStageId, setLiveStageId] = useState<OrchestratorStageId>('analysis');
  const [liveStageLabel, setLiveStageLabel] = useState<string>(
    '1. Análisis y comprensión'
  );
  const telemetryAnchorRef = useRef<{ backendMs: number; clientMono: number } | null>(
    null
  );
  const [currentPhase, setCurrentPhase] = useState<EngineeringPhase>('PLAN');
  const [completedPhases, setCompletedPhases] = useState<EngineeringPhase[]>([]);
  const [liveEngineering, setLiveEngineering] =
    useState<EngineeringRunExtension | null>(null);
  const [busMessages, setBusMessages] = useState<StructuredBusMessage[]>([]);
  const [inspectionTab, setInspectionTab] = useState<
    'agents' | 'performance' | 'consensus' | 'context' | 'intelligence'
  >('agents');
  const [workflowCatalog, setWorkflowCatalog] = useState<WorkflowDefinition[]>([]);
  const [selectedWorkflowId, setSelectedWorkflowId] = useState<WorkflowId | ''>('');
  const [opsBusy, setOpsBusy] = useState(false);
  const [inlineOpsResult, setInlineOpsResult] = useState<{
    title: string;
    summary: string;
    ok: boolean;
  } | null>(null);
  // Autonomous Control 3.0 inline state
  const [autoBusy, setAutoBusy] = useState<'plan' | 'execute' | 'approve' | null>(null);
  const [autoError, setAutoError] = useState<string>('');
  const [autoPlan, setAutoPlan] = useState<{
    requiresAutonomousControl: boolean;
    engines: string[];
    intentClassification?: string;
    riskLevel: string;
    permissionCategory?: string;
    isReadOnly?: boolean;
    safeToExecute?: boolean;
    requiresApproval: boolean;
    selectedAgentIds: string[];
    selectedSkillIds: string[];
    extractedUrls: string[];
    complexity: string;
    rationale: string;
  } | null>(null);
  const [autoResult, setAutoResult] = useState<{
    ok: boolean;
    taskId: string;
    runId: string;
    instruction: string;
    status: string;
    selectedAgents: Array<{ id: string; name: string; role: string }>;
    selectedSkills: Array<{ id: string; name: string }>;
    steps: Array<{
      stepId: string;
      engine: string;
      agentName: string;
      action: string;
      status: string;
      output?: string;
      error?: string;
      evidenceCount: number;
      durationMs: number;
    }>;
    artifactsCreated: string[];
    recoveryHints?: string[];
    pendingApprovalId?: string;
    summary: string;
    verified: boolean;
    durationMs: number;
  } | null>(null);
  const [activeRunId, setActiveRunId] = useState<string>('');
  const [livePlan, setLivePlan] = useState<string>('');
  const [liveStructuredPlan, setLiveStructuredPlan] =
    useState<StructuredExecutionPlan | null>(null);
  const [liveTeamAdaptations, setLiveTeamAdaptations] = useState<
    TeamAdaptationEvent[]
  >([]);
  const [liveTotalCatalog, setLiveTotalCatalog] = useState<number>(0);
  const [showStructuredPlanDetails, setShowStructuredPlanDetails] =
    useState<boolean>(false);
  const [liveRoutingAssignments, setLiveRoutingAssignments] = useState<
    RoutingAssignment[]
  >([]);
  const [liveComplexity, setLiveComplexity] = useState<
    'simple' | 'moderate' | 'complex' | ''
  >('');
  const [previewingRouting, setPreviewingRouting] = useState(false);
  const [currentRoundNum, setCurrentRoundNum] = useState<number>(1);
  const [liveExecutions, setLiveExecutions] = useState<
    Record<string, GlobalAgentExecution>
  >({});
  const [liveRecoveryLog, setLiveRecoveryLog] = useState<RecoveryEvent[]>([]);
  const [liveSupervisorEvents, setLiveSupervisorEvents] = useState<
    Array<{ incident: IntelligenceIncidentRecord; message: string }>
  >([]);
  const [lastCheckpointInfo, setLastCheckpointInfo] = useState<{
    checkpointId: string;
    currentRound: number;
    status: string;
  } | null>(null);
  const [repairingIncident, setRepairingIncident] = useState(false);
  const [liveTouchedFiles, setLiveTouchedFiles] = useState<string[]>([]);
  const [liveSynthesis, setLiveSynthesis] = useState<string>('');
  const [liveContradictions, setLiveContradictions] = useState<string[]>([]);
  const [liveNotes, setLiveNotes] = useState<GlobalLiveNote[]>([]);
  const [liveNoteDraft, setLiveNoteDraft] = useState('');
  const [selectedHistoryRunId, setSelectedHistoryRunId] = useState<string>('');
  const [showDocsDrawer, setShowDocsDrawer] = useState(false);
  const [applyingToLiveStudio, setApplyingToLiveStudio] = useState(false);
  const [liveRunProjectPath, setLiveRunProjectPath] = useState<string>('');
  const [inlinePreviewOpen, setInlinePreviewOpen] = useState<boolean>(false);
  const [inlinePreviewLoading, setInlinePreviewLoading] = useState<boolean>(false);
  const [inlinePreviewUrl, setInlinePreviewUrl] = useState<string>('');
  const [inlinePreviewError, setInlinePreviewError] = useState<string>('');
  const [inlinePreviewRuntimeErrors, setInlinePreviewRuntimeErrors] = useState<
    Array<{ id: string; kind: 'error' | 'warn'; message: string; detail?: string }>
  >([]);
  const inlinePreviewNonceRef = useRef<string>('');

  // AI Usage & Quotas telemetry
  const [usageSnapshot, setUsageSnapshot] = useState<UsageSummarySnapshot | null>(
    null
  );
  const [loadingUsage, setLoadingUsage] = useState(false);
  const [runtimeCapabilities, setRuntimeCapabilities] = useState<
    Array<{
      id: string;
      name: string;
      category: string;
      verified: boolean;
      origin: string;
      usageCount: number;
      selfTestSummary?: string;
    }>
  >([]);
  const [capabilityTestNote, setCapabilityTestNote] = useState<string>('');

  const loadRuntimeCapabilities = useCallback(async () => {
    try {
      const res = await apiFetch('/api/engineering/capabilities');
      if (!res.ok) return;
      const data = (await res.json()) as {
        capabilities?: Array<{
          id: string;
          name: string;
          category: string;
          verified: boolean;
          origin: string;
          usageCount: number;
          selfTestSummary?: string;
        }>;
      };
      setRuntimeCapabilities(data.capabilities || []);
    } catch {
      // ignore non-blocking fetch
    }
  }, []);

  useEffect(() => {
    if (inspectionTab === 'intelligence') {
      loadRuntimeCapabilities();
    }
  }, [inspectionTab, loadRuntimeCapabilities]);

  const abortRef = useRef<AbortController | null>(null);
  const userCancelledRef = useRef<boolean>(false);
  const activeRunIdRef = useRef<string>('');
  const lastEventIdRef = useRef<number>(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const refreshUsageSnapshot = useCallback(async () => {
    setLoadingUsage(true);
    try {
      const res = await apiFetch('/api/studio/usage');
      if (res.ok) {
        const data = await readJsonResponse<UsageSummarySnapshot>(
          res,
          'Error cargando consumo de IA.'
        );
        setUsageSnapshot(data);
      }
    } catch {
      // ignore non-blocking usage fetch errors
    } finally {
      setLoadingUsage(false);
    }
  }, []);

  useEffect(() => {
    refreshUsageSnapshot();
    apiFetch('/api/engineering/workflows')
      .then(async (res) => {
        if (!res.ok) return;
        const data = await readJsonResponse<{ workflows?: WorkflowDefinition[] }>(
          res,
          ''
        );
        if (data.workflows) setWorkflowCatalog(data.workflows);
      })
      .catch(() => {});
  }, [refreshUsageSnapshot]);

  useEffect(() => {
    if (!running || paused) return;
    if (!telemetryAnchorRef.current) {
      telemetryAnchorRef.current = {
        backendMs: liveTelemetry?.project.durationMs || 0,
        clientMono: performance.now(),
      };
    }
    const timer = window.setInterval(() => {
      const anchor = telemetryAnchorRef.current;
      if (!anchor) return;
      setLiveElapsedMs(
        Math.round(anchor.backendMs + Math.max(0, performance.now() - anchor.clientMono))
      );
    }, 250);
    return () => window.clearInterval(timer);
  }, [running, paused, liveTelemetry?.project.durationMs]);

  const enabledAgents = useMemo(
    () => agents.filter((a) => a.enabled),
    [agents]
  );

  const filteredRosterAgents = useMemo(() => {
    const q = agentSearchFilter.trim().toLowerCase();
    if (!q) return agents;
    return agents.filter(
      (a) =>
        a.name.toLowerCase().includes(q) ||
        a.specialty.toLowerCase().includes(q) ||
        String(a.specializedRole || a.role).toLowerCase().includes(q) ||
        String(a.domain || '').toLowerCase().includes(q)
    );
  }, [agents, agentSearchFilter]);

  // Sync default active session
  useEffect(() => {
    if (sessions.length > 0 && !sessions.some((s) => s.id === activeSessionId)) {
      const first = sessions[0];
      setActiveSessionId(first.id);
      setMode(first.mode || 'parallel');
      setMaxRounds(first.maxRounds || 2);
      if (first.selectedAgentIds.length > 0) {
        setSelectedAgentIds(first.selectedAgentIds);
      }
    }
  }, [sessions, activeSessionId]);

  // Default selected agents when none chosen yet
  useEffect(() => {
    if (selectedAgentIds.length === 0 && enabledAgents.length > 0) {
      setSelectedAgentIds(enabledAgents.map((a) => a.id));
    }
  }, [enabledAgents, selectedAgentIds.length]);

  useEffect(() => {
    if (
      availableProviders.length > 0 &&
      !availableProviders.includes(orchestratorProvider)
    ) {
      setOrchestratorProvider(availableProviders[0]);
    }
  }, [availableProviders, orchestratorProvider]);

  useEffect(() => {
    setAllowPaid(!settings.freeModeOnly);
  }, [settings.freeModeOnly]);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) || null,
    [sessions, activeSessionId]
  );

  const displayedHistoryRun: GlobalChatRun | null = useMemo(() => {
    if (!activeSession || activeSession.runs.length === 0) return null;
    if (selectedHistoryRunId) {
      const found = activeSession.runs.find((r) => r.id === selectedHistoryRunId);
      if (found) return found;
    }
    return activeSession.runs[0];
  }, [activeSession, selectedHistoryRunId]);

  const handleSelectSession = (session: GlobalSession) => {
    if (running) return;
    setActiveSessionId(session.id);
    setMode(session.mode);
    setMaxRounds(session.maxRounds);
    if (session.selectedAgentIds.length > 0) {
      setSelectedAgentIds(session.selectedAgentIds);
    }
    setSelectedHistoryRunId(session.runs[0]?.id || '');
    setLivePlan('');
    setLiveStructuredPlan(null);
    setLiveTeamAdaptations([]);
    setLiveTotalCatalog(0);
    setLiveExecutions({});
    setLiveTelemetry(null);
    setFetchedHistoryTelemetry(null);
    setLiveElapsedMs(0);
    setLiveSynthesis('');
    setLiveContradictions([]);
    setLiveNotes([]);
  };

  const handleCreateSession = async () => {
    const title = await onPrompt(
      'Nueva sesión de Chat Global',
      'Nombre de la sala operativa multiagente:',
      `Operación ${sessions.length + 1}`
    );
    if (!title || !title.trim()) return;
    try {
      const res = await apiFetch('/api/global-sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: title.trim(),
          projectPath: activeProjectPath,
          mode,
          maxRounds,
          freeModeOnly: !allowPaid,
          selectedAgentIds,
        }),
      });
      const data = await readJsonResponse<{ session: GlobalSession }>(
        res,
        'No se pudo crear la sesión global.'
      );
      await onRefreshSessions();
      setActiveSessionId(data.session.id);
      setSelectedHistoryRunId('');
      setLiveExecutions({});
      setLiveSynthesis('');
      setLivePlan('');
    } catch (err: unknown) {
      await onAlert('Chat Global', err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteSession = async () => {
    if (!activeSession || sessions.length <= 1) {
      await onAlert(
        'Chat Global',
        'Debe quedar al menos una sesión global activa.'
      );
      return;
    }
    const ok = await onConfirm(
      'Eliminar sesión global',
      `¿Eliminar la sesión "${activeSession.title}" y sus ejecuciones?`,
      'danger'
    );
    if (!ok) return;
    try {
      const res = await apiFetch(
        `/api/global-sessions/${encodeURIComponent(activeSession.id)}`,
        { method: 'DELETE' }
      );
      await readJsonResponse(res, 'Error eliminando sesión.');
      await onRefreshSessions();
    } catch (err: unknown) {
      await onAlert('Chat Global', err instanceof Error ? err.message : String(err));
    }
  };

  const toggleAgentSelection = (id: string) => {
    setSelectedAgentIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const toggleMemoryScope = (scope: MemoryScope) => {
    setMemoryScopes((prev) =>
      prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope]
    );
  };

  const handleUploadFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;
    setUploading(true);
    try {
      const formData = new FormData();
      for (const file of files.slice(0, 10)) {
        formData.append('files', file);
      }
      const res = await apiFetch('/api/files/analyze', {
        method: 'POST',
        body: formData,
      });
      const data = await readJsonResponse<{ files?: UploadedAttachment[] }>(
        res,
        'Error analizando archivos.'
      );
      setUploadedAttachments((prev) => [...prev, ...(data.files || [])]);
      onStatusMessage(
        `${data.files?.length || 0} archivo(s) listos para Chat Global`
      );
    } catch (err: unknown) {
      await onAlert('Archivos', err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const buildManualOverridesArray = useCallback((): ManualAgentOverride[] => {
    if (coordinationMode !== 'manual') return [];
    return selectedAgentIds
      .map((id) => manualOverrides[id])
      .filter((o): o is ManualAgentOverride => Boolean(o));
  }, [coordinationMode, manualOverrides, selectedAgentIds]);

  const effectiveSelectionScope: 'catalog' | 'selected' =
    coordinationMode === 'manual' ? 'selected' : selectionScope;

  const handlePreviewRouting = async () => {
    if (effectiveSelectionScope === 'selected' && selectedAgentIds.length === 0) return;
    setPreviewingRouting(true);
    try {
      const res = await apiFetch('/api/global-chat/routing-preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          instruction: instruction.trim() || 'Previsualización de asignación multiagente',
          agentIds:
            effectiveSelectionScope === 'catalog' ? [] : selectedAgentIds,
          mode,
          coordinationMode,
          selectionScope: effectiveSelectionScope,
          routingProfile,
          allowWorkspaceWrite,
          autoSelectAgents: coordinationMode === 'auto',
          manualOverrides: buildManualOverridesArray(),
          maxRounds,
          allowPaid,
          providerConfigs: getSavedProvidersForSync(),
        }),
      });
      const data = await readJsonResponse<{
        complexity?: { level?: 'simple' | 'moderate' | 'complex' };
        assignments?: RoutingAssignment[];
        structuredPlan?: StructuredExecutionPlan;
        totalCatalogAgents?: number;
      }>(res, 'Error calculando asignación inteligente.');
      setLiveRoutingAssignments(data.assignments || []);
      if (data.structuredPlan) {
        setLiveStructuredPlan(data.structuredPlan);
      }
      if (typeof data.totalCatalogAgents === 'number') {
        setLiveTotalCatalog(data.totalCatalogAgents);
      }
      if (data.complexity?.level) {
        setLiveComplexity(data.complexity.level);
      }
      onStatusMessage(
        `Smart Router: ${(data.assignments || []).length} agente(s) seleccionados de ${data.totalCatalogAgents || agents.length}`
      );
    } catch (err: unknown) {
      await onAlert('Smart Router', err instanceof Error ? err.message : String(err));
    } finally {
      setPreviewingRouting(false);
    }
  };

  const handleRunGlobalChat = async (options?: { reducedContext?: boolean }) => {
    const cleanInstruction = instruction.trim();
    if (!cleanInstruction) {
      await onAlert(
        'Chat Global',
        'Escribe la instrucción principal para distribuir entre los agentes.'
      );
      return;
    }
    if (effectiveSelectionScope === 'selected' && selectedAgentIds.length === 0) {
      await onAlert(
        'Chat Global',
        'Selecciona al menos un agente o activa "Catálogo autónomo".'
      );
      return;
    }
    if (availableProviders.length === 0) {
      await onAlert(
        'Chat Global',
        'No hay proveedores de IA configurados y activos. Configura al menos uno en Proveedores.'
      );
      return;
    }

    let effectiveAllowWrite = allowWorkspaceWrite;
    const isBuildLikeInstruction =
      /\b(crea|construye|desarrolla|implementa|genera|corrige|arregla|refactoriza|programa|dise[ñn]a\s+e\s+implementa|web\s*app|p[aá]gina\s*web|sitio\s*web|landing|html|index\.html|cli|backend|frontend|full[\s-]?stack|api|three\.?js|webgl|3d|simulador|videojuego|aplicaci[oó]n|app|dashboard|panel\s+administrativo|build|create|develop|implement)\b/i.test(
        cleanInstruction
      );
    if (!effectiveAllowWrite && !manualReadOnlyLock && isBuildLikeInstruction) {
      effectiveAllowWrite = true;
      setAllowWorkspaceWrite(true);
    }

    if (abortRef.current) abortRef.current.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setRunning(true);
    setPaused(false);
    setContextNotice(null);
    setContextOverflow(null);
    setLiveElapsedMs(0);
    setLiveTelemetry(null);
    setFetchedHistoryTelemetry(null);
    setLiveStageId('analysis');
    setLiveStageLabel('1. Análisis y comprensión');
    telemetryAnchorRef.current = { backendMs: 0, clientMono: performance.now() };
    setCurrentPhase('PLAN');
    setCompletedPhases([]);
    setLiveEngineering(null);
    setBusMessages([]);
    onBusyChange(true);
    setLivePlan('');
    setLiveStructuredPlan(null);
    setLiveTeamAdaptations([]);
    setLiveTotalCatalog(agents.length);
    setLiveRoutingAssignments([]);
    setLiveComplexity('');
    setLiveRecoveryLog([]);
    setLiveSupervisorEvents([]);
    setLastCheckpointInfo(null);
    setLiveTouchedFiles([]);
    setLiveRunProjectPath('');
    setInlinePreviewOpen(false);
    setInlinePreviewUrl('');
    setInlinePreviewError('');
    setInlinePreviewRuntimeErrors([]);
    setLiveSynthesis('');
    setLiveContradictions([]);
    setLiveNotes([]);
    setCurrentRoundNum(1);
    setActiveRunId('');
    onStatusMessage(
      effectiveSelectionScope === 'catalog'
        ? `Analizando capacidades de ${enabledAgents.length} agentes para organizar el equipo...`
        : `Coordinando ${selectedAgentIds.length} agentes (${coordinationMode === 'auto' ? 'Modo Automático' : 'Modo Manual'})...`
    );

    // Pre-seed cards ONLY for explicit selection/manual mode; in autonomous catalog mode let routing_assignments/orchestrator_plan populate exact selected team
    const initialMap: Record<string, GlobalAgentExecution> = {};
    if (effectiveSelectionScope === 'selected') {
      for (const id of selectedAgentIds) {
        const ag = agents.find((a) => a.id === id);
        if (!ag) continue;
        const ov = coordinationMode === 'manual' ? manualOverrides[id] : undefined;
        initialMap[id] = {
          agentId: ag.id,
          agentName: ag.name,
          role: ag.role,
          specializedRole: ag.specializedRole,
          domain: ag.domain,
          specialty: ov?.specialty || ag.specialty,
          providerName: ov?.providerName || ag.providerName || availableProviders[0] || '',
          modelId: ov?.modelId || ag.modelId || '',
          status: 'connecting',
          task: ov?.assignedTask || 'Esperando distribución del orquestador...',
          round: 1,
          progress: 5,
          output: '',
          toolLogs: [],
          recoveryEvents: [],
        };
      }
    }
    setLiveExecutions(initialMap);

    try {
      const sessionId = activeSession?.id || sessions[0]?.id || 'global-default';
      const res = await apiFetch('/api/global-chat/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          sessionId,
          instruction: cleanInstruction,
          agentIds:
            effectiveSelectionScope === 'catalog' ? [] : selectedAgentIds,
          mode,
          coordinationMode,
          selectionScope: effectiveSelectionScope,
          routingProfile,
          allowWorkspaceWrite: effectiveAllowWrite,
          autoSelectAgents: coordinationMode === 'auto',
          manualOverrides: buildManualOverridesArray(),
          maxRounds: mode === 'parallel' ? 1 : maxRounds,
          orchestratorProvider: orchestratorProvider || availableProviders[0],
          allowPaid,
          attachmentIds: uploadedAttachments.map((a) => a.id),
          documentIds: selectedDocumentIds,
          projectPath: activeProjectPath,
          memoryScopes,
          reducedContext: Boolean(options?.reducedContext),
          providerConfigs: getSavedProvidersForSync(),
        }),
      });

      if (!res.ok) {
        await readJsonResponse(res, 'No se pudo iniciar la ejecución global.');
      }

      const { contextOverflowTriggered } = await consumeGlobalRunStream(res, controller);
      if (contextOverflowTriggered) return;

      await onRefreshSessions();
      await onRefreshTasks();
      await refreshUsageSnapshot();
    } catch (err: unknown) {
      if (
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === 'AbortError')
      ) {
        onStatusMessage('Ejecución global detenida');
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        onStatusMessage('Error en Chat Global');
        await onAlert('Chat Global - Error', msg);
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setRunning(false);
      onBusyChange(false);
      onRefreshTasks().catch(() => {});
    }
  };

  const handleCancelAll = async () => {
    userCancelledRef.current = true;
    const targetId = activeRunId || activeRunIdRef.current;
    if (targetId) {
      try {
        await apiFetch('/api/global-chat/cancel', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ runId: targetId }),
        });
      } catch {
        // ignore
      }
    }
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    setRunning(false);
    onBusyChange(false);
    onStatusMessage('Ejecución multiagente cancelada');
  };

  const handleCancelAgent = async (agentId: string) => {
    if (!activeRunId) return;
    try {
      await apiFetch('/api/global-chat/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: activeRunId, agentId }),
      });
    } catch {
      // ignore
    }
  };

  const handleSendLiveNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeRunId || !liveNoteDraft.trim()) return;
    const text = liveNoteDraft.trim();
    setLiveNoteDraft('');
    try {
      await apiFetch('/api/global-chat/live-note', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: activeRunId, content: text }),
      });
    } catch (err: unknown) {
      await onAlert(
        'Nota en vivo',
        err instanceof Error ? err.message : String(err)
      );
    }
  };

  // Decide which executions/synthesis to render: live run OR selected historical run
  const executionCards: GlobalAgentExecution[] = useMemo(() => {
    const liveList = Object.values(liveExecutions);
    const rawList =
      running || liveList.length > 0
        ? liveList
        : displayedHistoryRun && displayedHistoryRun.rounds.length > 0
          ? displayedHistoryRun.rounds[displayedHistoryRun.rounds.length - 1]
              .executions
          : [];
    const seen = new Set<string>();
    return rawList.filter((item) => {
      if (!item?.agentId || seen.has(item.agentId)) return false;
      seen.add(item.agentId);
      return true;
    });
  }, [liveExecutions, running, displayedHistoryRun]);

  const displayedSynthesis =
    liveSynthesis || displayedHistoryRun?.finalSynthesis || '';
  const displayedPlan =
    livePlan ||
    displayedHistoryRun?.rounds[displayedHistoryRun.rounds.length - 1]
      ?.orchestratorPlan ||
    '';

  const displayedRunId = activeRunId || displayedHistoryRun?.id || '';
  const effectiveEngineering: EngineeringRunExtension | null =
    liveEngineering || displayedHistoryRun?.engineering || null;
  const effectiveRoutingAssignments: RoutingAssignment[] =
    liveRoutingAssignments.length > 0
      ? liveRoutingAssignments
      : displayedHistoryRun?.routingAssignments || [];
  const effectiveStructuredPlan: StructuredExecutionPlan | null =
    liveStructuredPlan || displayedHistoryRun?.structuredPlan || null;
  const effectiveTeamAdaptations: TeamAdaptationEvent[] = useMemo(
    () =>
      dedupeTeamAdaptations(
        liveTeamAdaptations.length > 0
          ? liveTeamAdaptations
          : displayedHistoryRun?.teamAdaptations || []
      ),
    [liveTeamAdaptations, displayedHistoryRun?.teamAdaptations]
  );
  const effectiveTotalCatalog =
    liveTotalCatalog || displayedHistoryRun?.totalCatalogAgents || agents.length;
  const overallProgressPct = useMemo(() => {
    if (executionCards.length === 0) return 0;
    const sum = executionCards.reduce(
      (acc, c) =>
        acc +
        (c.status === 'completed' || c.status === 'error' || c.status === 'cancelled'
          ? 100
          : c.progress || 0),
      0
    );
    return Math.round(sum / executionCards.length);
  }, [executionCards]);
  const effectiveTouchedFiles = useMemo(
    () =>
      Array.from(
        new Set(
          liveTouchedFiles.length > 0
            ? liveTouchedFiles
            : displayedHistoryRun?.touchedFiles || []
        )
      ),
    [liveTouchedFiles, displayedHistoryRun?.touchedFiles]
  );
  const hasExtractableCode = useMemo(() => {
    if (displayedSynthesis.includes('```')) return true;
    return executionCards.some((ex) => (ex.output || '').includes('```'));
  }, [displayedSynthesis, executionCards]);

  const effectiveTelemetry: RunTelemetrySnapshot | null =
    liveTelemetry || displayedHistoryRun?.telemetry || fetchedHistoryTelemetry || null;

  const resolvedRunProjectPath =
    liveRunProjectPath ||
    displayedHistoryRun?.projectPath ||
    effectiveEngineering?.validationSummary?.projectPath ||
    activeProjectPath;

  const loadInlineLivePreview = useCallback(
    async (
      explicitProjectPath?: string,
      explicitEntry?: string,
      openDrawer = true
    ) => {
      const targetProj = explicitProjectPath || resolvedRunProjectPath;
      if (!targetProj) return;
      if (openDrawer) setInlinePreviewOpen(true);
      setInlinePreviewLoading(true);
      setInlinePreviewError('');
      setInlinePreviewRuntimeErrors([]);
      try {
        const valRes = await apiFetch('/api/live-studio/validate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projectPath: targetProj }),
        });
        const valData = await readJsonResponse<{
          ok?: boolean;
          runtime?: { hasIndexHtml?: boolean; previewEntry?: string; projectType?: string };
          esbuildBundleOk?: boolean | null;
          esbuildBundleError?: string;
        }>(valRes, 'No se pudo validar el proyecto para vista previa.');
        const entryToUse =
          explicitEntry ||
          valData.runtime?.previewEntry ||
          effectiveEngineering?.validationSummary?.previewEntry ||
          '';
        if (!entryToUse) {
          setInlinePreviewUrl('');
          if (openDrawer) {
            setInlinePreviewError(
              valData.runtime?.projectType === 'node' || valData.runtime?.projectType === 'python'
                ? 'Proyecto backend/CLI validado sin entrypoint HTML visual.'
                : 'No se encontró index.html en el proyecto generado.'
            );
          }
          return;
        }
        if (valData.esbuildBundleOk === false && valData.esbuildBundleError) {
          setInlinePreviewError(valData.esbuildBundleError);
        }
        const tokRes = await apiFetch('/api/live-studio/preview-token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projectPath: targetProj, entry: entryToUse }),
        });
        const tokData = await readJsonResponse<{
          previewUrl?: string;
          bridgeNonce?: string;
        }>(tokRes, 'No se pudo generar token de vista previa.');
        if (tokData.previewUrl) {
          inlinePreviewNonceRef.current = tokData.bridgeNonce || '';
          const sep = tokData.previewUrl.includes('?') ? '&' : '?';
          setInlinePreviewUrl(`${tokData.previewUrl}${sep}v=${Date.now()}`);
          setInlinePreviewOpen(true);
        }
      } catch (err: unknown) {
        setInlinePreviewError(err instanceof Error ? err.message : String(err));
      } finally {
        setInlinePreviewLoading(false);
      }
    },
    [
      effectiveEngineering?.validationSummary?.previewEntry,
      resolvedRunProjectPath,
    ]
  );

  const consumeGlobalRunStream = async (
    initialRes: Response,
    controller: AbortController
  ): Promise<{ contextOverflowTriggered: boolean }> => {
    userCancelledRef.current = false;
    let sawTerminalEvent = false;
    let contextOverflowTriggered = false;

    const handleStreamEvent = (ev: Record<string, unknown>) => {
      if (typeof ev.runId === 'string' && ev.runId.trim()) {
        activeRunIdRef.current = ev.runId.trim();
      }
      if (ev.event === 'workspace_ready') {
        const readyPath = String(ev.projectPath || '');
        if (readyPath) {
          setLiveRunProjectPath(readyPath);
          if (onRefreshWorkspace) {
            onRefreshWorkspace().catch(() => {});
          }
        }
      } else if (ev.event === 'run_started') {
        const runObj = ev.run as GlobalChatRun | undefined;
        const resolvedId = String(runObj?.id || ev.runId || '');
        if (resolvedId) activeRunIdRef.current = resolvedId;
        setActiveRunId(resolvedId);
        if (runObj?.projectPath) {
          setLiveRunProjectPath(runObj.projectPath);
        }
        if (runObj?.telemetry) {
          setLiveTelemetry(runObj.telemetry);
          telemetryAnchorRef.current = {
            backendMs: runObj.telemetry.project.durationMs,
            clientMono: performance.now(),
          };
          setLiveElapsedMs(runObj.telemetry.project.durationMs);
        }
      } else if (ev.event === 'stage_change') {
        const sId = String(ev.stageId || 'analysis') as OrchestratorStageId;
        setLiveStageId(sId);
        if (typeof ev.label === 'string') setLiveStageLabel(ev.label);
      } else if (ev.event === 'telemetry_update') {
        const snap = ev.telemetry as RunTelemetrySnapshot | undefined;
        if (snap) {
          setLiveTelemetry(snap);
          telemetryAnchorRef.current = {
            backendMs: snap.project.durationMs,
            clientMono: performance.now(),
          };
          setLiveElapsedMs(snap.project.durationMs);
          setLiveStageId(snap.currentStageId);
        }
      } else if (ev.event === 'error_recorded' || ev.event === 'error_resolved') {
        const errRec = ev.errorRecord as ErrorChronometryRecord | undefined;
        if (errRec) {
          setLiveTelemetry((prev) => {
            if (!prev) return prev;
            const existsIdx = prev.errors.findIndex(
              (e) => e.errorId === errRec.errorId
            );
            const nextErrors =
              existsIdx >= 0
                ? prev.errors.map((e, i) => (i === existsIdx ? errRec : e))
                : [...prev.errors, errRec];
            return { ...prev, errors: nextErrors };
          });
        }
      } else if (ev.event === 'phase_change') {
        const nextPhase = String(ev.phase || 'PLAN') as EngineeringPhase;
        setCurrentPhase(nextPhase);
        if (Array.isArray(ev.completed)) {
          setCompletedPhases(ev.completed as EngineeringPhase[]);
        }
      } else if (ev.event === 'run_paused') {
        setPaused(true);
        onStatusMessage('Ejecución pausada en espera de reanudación');
      } else if (ev.event === 'run_resumed') {
        setPaused(false);
        telemetryAnchorRef.current = {
          backendMs: telemetryAnchorRef.current?.backendMs ?? 0,
          clientMono: performance.now(),
        };
        onStatusMessage('Ejecución reanudada');
      } else if (ev.event === 'routing_assignments') {
        const assigns = Array.isArray(ev.assignments)
          ? (ev.assignments as RoutingAssignment[])
          : [];
        setLiveRoutingAssignments(assigns);
        if (typeof ev.totalCatalogAgents === 'number') {
          setLiveTotalCatalog(ev.totalCatalogAgents);
        }
        if (typeof ev.complexityLevel === 'string') {
          setLiveComplexity(
            ev.complexityLevel as 'simple' | 'moderate' | 'complex'
          );
        }
        setLiveExecutions((prev) => {
          const next = { ...prev };
          for (const item of assigns) {
            if (next[item.agentId]) {
              next[item.agentId] = {
                ...next[item.agentId],
                providerName: item.providerName,
                modelId: item.modelId,
                routingReason: item.reason,
                diversityApplied: item.diversityApplied,
              };
            } else {
              const ag = agents.find((a) => a.id === item.agentId);
              next[item.agentId] = {
                agentId: item.agentId,
                agentName: item.agentName || ag?.name || item.agentId,
                role: item.role || ag?.role || 'custom',
                specializedRole: ag?.specializedRole,
                domain: ag?.domain,
                specialty: ag?.specialty || '',
                providerName: item.providerName,
                modelId: item.modelId,
                status: 'connecting',
                task: 'Preparando plan de ejecución...',
                round: 1,
                progress: 5,
                output: '',
                routingReason: item.reason,
                diversityApplied: item.diversityApplied,
                toolLogs: [],
                recoveryEvents: [],
              };
            }
          }
          return next;
        });
      } else if (ev.event === 'round_start') {
        setCurrentRoundNum(Number(ev.roundNumber ?? ev.round ?? 1));
      } else if (ev.event === 'orchestrator_plan') {
        setLivePlan(String(ev.plan || ''));
        if (ev.structuredPlan && typeof ev.structuredPlan === 'object') {
          setLiveStructuredPlan(ev.structuredPlan as StructuredExecutionPlan);
        }
        const tasksMap =
          ev.tasks && typeof ev.tasks === 'object'
            ? (ev.tasks as Record<string, string>)
            : null;
        const assignments = Array.isArray(ev.assignments)
          ? (ev.assignments as Array<{
              agentId: string;
              task: string;
              waveIndex?: number;
              dependsOnAgentIds?: string[];
              selectionReason?: string;
            }>)
          : [];
        if (tasksMap || assignments.length > 0) {
          setLiveExecutions((prev) => {
            const next = { ...prev };
            if (tasksMap) {
              for (const [aid, taskText] of Object.entries(tasksMap)) {
                if (next[aid] && typeof taskText === 'string') {
                  next[aid] = { ...next[aid], task: taskText };
                }
              }
            }
            for (const item of assignments) {
              if (next[item.agentId]) {
                next[item.agentId] = {
                  ...next[item.agentId],
                  task: item.task,
                  waveIndex: item.waveIndex,
                  dependsOnAgentIds: item.dependsOnAgentIds,
                  selectionReason: item.selectionReason,
                };
              }
            }
            return next;
          });
        }
      } else if (ev.event === 'team_adapted') {
        const adapt = ev.adaptation as TeamAdaptationEvent | undefined;
        if (adapt) {
          setLiveTeamAdaptations((prev) => dedupeTeamAdaptations([...prev, adapt]));
          onStatusMessage(
            adapt.action === 'recruited'
              ? `Equipo adaptado: +${adapt.agentName} (${adapt.reason})`
              : `Equipo optimizado: ${adapt.agentName} retirado`
          );
        }
      } else if (ev.event === 'agent_status') {
        const ex = ev.execution as GlobalAgentExecution | undefined;
        const flatAgentId = String(ex?.agentId || ev.agentId || '');
        if (flatAgentId) {
          setLiveExecutions((prev) => {
            const cur = prev[flatAgentId];
            const ag = agents.find((a) => a.id === flatAgentId);
            const merged: GlobalAgentExecution = {
              agentId: flatAgentId,
              agentName:
                ex?.agentName ||
                (typeof ev.agentName === 'string' ? ev.agentName : undefined) ||
                cur?.agentName ||
                ag?.name ||
                flatAgentId,
              role: (ex?.role || ev.role || cur?.role || ag?.role || 'custom') as GlobalAgentExecution['role'],
              specializedRole:
                ex?.specializedRole ||
                (typeof ev.specializedRole === 'string' ? ev.specializedRole : undefined) ||
                cur?.specializedRole ||
                ag?.specializedRole,
              domain: ex?.domain || cur?.domain || ag?.domain,
              specialty:
                ex?.specialty ||
                (typeof ev.specialty === 'string' ? ev.specialty : undefined) ||
                cur?.specialty ||
                ag?.specialty ||
                '',
              providerName:
                ex?.providerName ||
                String(ev.providerName || cur?.providerName || ''),
              modelId: ex?.modelId || String(ev.modelId || cur?.modelId || ''),
              status: (ex?.status || ev.status || cur?.status || 'working') as GlobalAgentExecution['status'],
              task: ex?.task || String(ev.task || cur?.task || ''),
              round: Number(ex?.round || ev.roundNumber || cur?.round || 1),
              waveIndex:
                typeof ex?.waveIndex === 'number'
                  ? ex.waveIndex
                  : typeof ev.waveIndex === 'number'
                    ? ev.waveIndex
                    : cur?.waveIndex,
              progress: Number(ex?.progress ?? ev.progress ?? cur?.progress ?? 25),
              output: ex?.output || cur?.output || '',
              error: ex?.error || (typeof ev.error === 'string' ? ev.error : cur?.error),
              dependsOnAgentIds:
                ex?.dependsOnAgentIds ||
                (Array.isArray(ev.dependsOnAgentIds)
                  ? (ev.dependsOnAgentIds as string[])
                  : cur?.dependsOnAgentIds),
              dependsOnNames:
                ex?.dependsOnNames ||
                (Array.isArray(ev.dependsOnNames)
                  ? (ev.dependsOnNames as string[])
                  : cur?.dependsOnNames),
              blockedByAgentIds:
                ex?.blockedByAgentIds ||
                (Array.isArray(ev.blockedByAgentIds)
                  ? (ev.blockedByAgentIds as string[])
                  : cur?.blockedByAgentIds),
              blockedByNames:
                ex?.blockedByNames ||
                (Array.isArray(ev.blockedByNames)
                  ? (ev.blockedByNames as string[])
                  : cur?.blockedByNames),
              blockerReason:
                ex?.blockerReason ||
                (typeof ev.blockerReason === 'string'
                  ? ev.blockerReason
                  : cur?.blockerReason),
              routingReason:
                ex?.routingReason ||
                (typeof ev.routingReason === 'string' ? ev.routingReason : cur?.routingReason),
              selectionReason:
                ex?.selectionReason ||
                (typeof ev.selectionReason === 'string' ? ev.selectionReason : cur?.selectionReason),
              diversityApplied:
                ex?.diversityApplied ??
                (typeof ev.diversityApplied === 'boolean' ? ev.diversityApplied : cur?.diversityApplied),
              dynamicallyAdded:
                ex?.dynamicallyAdded ??
                (typeof ev.dynamicallyAdded === 'boolean' ? ev.dynamicallyAdded : cur?.dynamicallyAdded),
              retired:
                ex?.retired ??
                (typeof ev.retired === 'boolean' ? ev.retired : cur?.retired),
              toolLogs: ex?.toolLogs || cur?.toolLogs || [],
              recoveryEvents: ex?.recoveryEvents || cur?.recoveryEvents || [],
              usage: ex?.usage || cur?.usage,
              touchedFiles: ex?.touchedFiles || cur?.touchedFiles,
              generatedAssetUrls: ex?.generatedAssetUrls || cur?.generatedAssetUrls,
            };
            return { ...prev, [flatAgentId]: merged };
          });
        }
      } else if (ev.event === 'agent_tool') {
        const agentId = String(ev.agentId || '');
        const log = ev.log as AgentToolExecutionLog | undefined;
        if (agentId && log) {
          setLiveExecutions((prev) => {
            const cur = prev[agentId];
            if (!cur) return prev;
            return {
              ...prev,
              [agentId]: {
                ...cur,
                toolLogs: [...(cur.toolLogs || []), log],
              },
            };
          });
        }
      } else if (ev.event === 'recovery_event') {
        const agentId = String(ev.agentId || '');
        const rec = ev.recovery as RecoveryEvent | undefined;
        if (rec) {
          setLiveRecoveryLog((prev) => [...prev, rec]);
          if (agentId) {
            setLiveExecutions((prev) => {
              const cur = prev[agentId];
              if (!cur) return prev;
              return {
                ...prev,
                [agentId]: {
                  ...cur,
                  providerName: rec.toProvider,
                  modelId: rec.toModel,
                  recoveryEvents: [...(cur.recoveryEvents || []), rec],
                },
              };
            });
          }
        }
      } else if (ev.event === 'agent_delta') {
        const agentId = String(ev.agentId || '');
        const delta = String(ev.delta || '');
        if (agentId) {
          setLiveExecutions((prev) => {
            const cur = prev[agentId];
            if (!cur) return prev;
            return {
              ...prev,
              [agentId]: {
                ...cur,
                status: 'working',
                progress: Math.min(95, Math.max(cur.progress, cur.progress + 2)),
                output: `${cur.output}${delta}`,
              },
            };
          });
        }
      } else if (ev.event === 'agent_done') {
        const ex = ev.execution as GlobalAgentExecution | undefined;
        if (ex?.agentId) {
          setLiveExecutions((prev) => ({
            ...prev,
            [ex.agentId]: ex,
          }));
          if (ex.touchedFiles && ex.touchedFiles.length > 0) {
            setLiveTouchedFiles((prev) =>
              Array.from(new Set([...prev, ...ex.touchedFiles!]))
            );
            if (onRefreshWorkspace) {
              onRefreshWorkspace().catch(() => {});
            }
          }
        }
      } else if (ev.event === 'supervisor_event') {
        const inc = ev.incident as IntelligenceIncidentRecord | undefined;
        const message = String(ev.message || '');
        if (inc) {
          setLiveSupervisorEvents((prev) => [
            { incident: inc, message },
            ...prev.slice(0, 14),
          ]);
        }
      } else if (ev.event === 'checkpoint_saved') {
        setLastCheckpointInfo({
          checkpointId: String(ev.checkpointId || ''),
          currentRound: Number(ev.currentRound || 1),
          status: String(ev.status || 'active'),
        });
      } else if (ev.event === 'contradictions') {
        const items = Array.isArray(ev.items) ? ev.items.map(String) : [];
        setLiveContradictions(items);
      } else if (ev.event === 'usage_update') {
        refreshUsageSnapshot().catch(() => {});
      } else if (ev.event === 'live_note') {
        const note = ev.note as GlobalLiveNote | undefined;
        if (note) {
          setLiveNotes((prev) => [...prev, note]);
        }
      } else if (ev.event === 'synthesis_start') {
        setLiveSynthesis('');
        onStatusMessage('Orquestador consolidando resultados...');
      } else if (ev.event === 'synthesis_delta') {
        const delta = String(ev.delta || '');
        setLiveSynthesis((prev) => `${prev}${delta}`);
      } else if (ev.event === 'context_optimized') {
        setContextNotice({
          estimatedTokensBefore: Number(ev.estimatedTokensBefore || 0),
          estimatedTokensAfter: Number(ev.estimatedTokensAfter || 0),
          maxInputTokens: Number(ev.maxInputTokens || 0),
          compactedComponents: Array.isArray(ev.compactedComponents)
            ? ev.compactedComponents.map(String)
            : [],
          retryPass: Boolean(ev.retryPass),
        });
      } else if (ev.event === 'run_done') {
        sawTerminalEvent = true;
        const run = ev.run as GlobalChatRun | undefined;
        if (run) {
          setLiveSynthesis(run.finalSynthesis || '');
          const lastRound = run.rounds[run.rounds.length - 1];
          if (lastRound?.contradictions) {
            setLiveContradictions(lastRound.contradictions);
          }
          if (run.touchedFiles) {
            setLiveTouchedFiles(run.touchedFiles);
          }
          if (run.recoveryLog) {
            setLiveRecoveryLog(run.recoveryLog);
          }
          if (run.routingAssignments) {
            setLiveRoutingAssignments(run.routingAssignments);
          }
          if (run.structuredPlan) {
            setLiveStructuredPlan(run.structuredPlan);
          }
          if (run.teamAdaptations) {
            setLiveTeamAdaptations(dedupeTeamAdaptations(run.teamAdaptations));
          }
          if (typeof run.totalCatalogAgents === 'number') {
            setLiveTotalCatalog(run.totalCatalogAgents);
          }
          if (run.engineering) {
            setLiveEngineering(run.engineering);
            setCurrentPhase(run.engineering.currentPhase);
            setCompletedPhases(run.engineering.phasesCompleted);
          }
          if (run.projectPath) {
            setLiveRunProjectPath(run.projectPath);
          }
          if (run.telemetry) {
            setLiveTelemetry(run.telemetry);
            setLiveElapsedMs(run.telemetry.project.durationMs);
            setLiveStageId(run.telemetry.currentStageId);
            telemetryAnchorRef.current = null;
          }
          apiFetch(`/api/global-chat/runs/${encodeURIComponent(run.id)}/bus`)
            .then(async (bRes) => {
              if (!bRes.ok) return;
              const bData = await readJsonResponse<{
                messages?: StructuredBusMessage[];
              }>(bRes, '');
              setBusMessages(bData.messages || []);
            })
            .catch(() => {});
          setSelectedHistoryRunId(run.id);
          const valSummary = run.engineering?.validationSummary;
          if (valSummary?.previewEntry) {
            const previewProj =
              run.projectPath || valSummary.projectPath || activeProjectPath;
            loadInlineLivePreview(previewProj, valSummary.previewEntry, false).catch(
              () => {}
            );
          }
        }
        refreshUsageSnapshot().catch(() => {});
        if (onRefreshWorkspace) {
          onRefreshWorkspace().catch(() => {});
        }
        onStatusMessage(
          run?.status === 'error'
            ? 'Ejecución multiagente finalizada con errores'
            : 'Ejecución multiagente completada'
        );
      } else if (ev.event === 'error') {
        sawTerminalEvent = true;
        if (ev.contextOverflow) {
          contextOverflowTriggered = true;
          setContextOverflow({
            message: String(
              ev.error ||
                'El contexto enviado superó el límite del modelo seleccionado.'
            ),
            overflowComponent:
              typeof ev.overflowComponent === 'string'
                ? ev.overflowComponent
                : undefined,
            canRetryReduced: Boolean(ev.canRetryReduced ?? true),
          });
          onStatusMessage('Contexto excedido en Chat Global');
          return;
        }
        throw new Error(String(ev.error || 'Error en Chat Global'));
      }
    };

    const consumeSseResponse = async (streamRes: Response) => {
      const reader = streamRes.body?.getReader();
      if (!reader) throw new Error('Stream de Chat Global no disponible.');
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const chunks = buffer.split(/\r?\n\r?\n/);
        buffer = chunks.pop() ?? '';
        for (const rawBlock of chunks) {
          let blockEventId = 0;
          for (const rawLine of rawBlock.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (line.startsWith('id:')) {
              const parsedId = Number(line.slice(3).trim());
              if (Number.isFinite(parsedId) && parsedId > 0) {
                blockEventId = parsedId;
              }
              continue;
            }
            if (!line.startsWith('data:')) continue;
            const jsonText = line.slice(5).trim();
            if (!jsonText || jsonText === '[DONE]') continue;
            let ev: Record<string, unknown>;
            try {
              ev = JSON.parse(jsonText);
            } catch {
              continue;
            }
            if (blockEventId > 0) {
              lastEventIdRef.current = Math.max(
                lastEventIdRef.current,
                blockEventId
              );
            }
            handleStreamEvent(ev);
            if (contextOverflowTriggered) return;
          }
        }
      }
    };

    await consumeSseResponse(initialRes);

    let reconnectAttempt = 0;
    while (
      !sawTerminalEvent &&
      !contextOverflowTriggered &&
      !userCancelledRef.current &&
      !controller.signal.aborted &&
      activeRunIdRef.current &&
      reconnectAttempt < 5
    ) {
      reconnectAttempt += 1;
      onStatusMessage(
        `Reconectando stream de Chat Global (intento ${reconnectAttempt}/5)...`
      );
      await new Promise((r) =>
        window.setTimeout(r, Math.min(4000, reconnectAttempt * 900))
      );
      if (userCancelledRef.current || controller.signal.aborted) break;
      const reconRes = await apiFetch(
        `/api/global-chat/runs/${encodeURIComponent(activeRunIdRef.current)}/events?afterId=${lastEventIdRef.current}`,
        { signal: controller.signal }
      );
      if (!reconRes.ok) break;
      await consumeSseResponse(reconRes);
    }

    return { contextOverflowTriggered };
  };

  useEffect(() => {
    let cancelled = false;
    let attachedController: AbortController | null = null;

    const attachActiveRun = async () => {
      if (abortRef.current) return;
      try {
        const res = await apiFetch('/api/global-chat/active-runs');
        if (!res.ok || cancelled || abortRef.current) return;
        const data = (await res.json()) as {
          runs?: Array<{ runId: string; lastEventId: number; createdAt: number }>;
        };
        const latest = (data.runs || []).sort(
          (a, b) => b.createdAt - a.createdAt
        )[0];
        if (!latest?.runId || cancelled || abortRef.current) return;

        attachedController = new AbortController();
        abortRef.current = attachedController;
        userCancelledRef.current = false;
        activeRunIdRef.current = latest.runId;
        lastEventIdRef.current = 0;
        setActiveRunId(latest.runId);
        setRunning(true);
        setPaused(false);
        onBusyChange(true);
        onStatusMessage(`Reconectado a ejecución activa (${latest.runId})...`);

        const evRes = await apiFetch(
          `/api/global-chat/runs/${encodeURIComponent(latest.runId)}/events?afterId=0`,
          { signal: attachedController.signal }
        );
        if (!evRes.ok) return;
        await consumeGlobalRunStream(evRes, attachedController);
        await Promise.all([
          onRefreshSessions(),
          onRefreshTasks(),
          refreshUsageSnapshot(),
        ]);
      } catch {
        // ignore non-blocking reconnect failure
      } finally {
        if (attachedController && abortRef.current === attachedController) {
          abortRef.current = null;
          if (!cancelled) {
            setRunning(false);
            onBusyChange(false);
          }
        }
      }
    };

    attachActiveRun();

    return () => {
      cancelled = true;
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
    };
    // Reattach automatically only when GlobalChatTab mounts
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      if (ev.origin !== 'null' && ev.origin !== window.location.origin) return;
      const data = ev.data as {
        type?: string;
        nonce?: string;
        kind?: 'error' | 'warn';
        message?: string;
        detail?: string;
      };
      if (!data || data.type !== 'minato-preview-event') return;
      if (
        !inlinePreviewNonceRef.current ||
        data.nonce !== inlinePreviewNonceRef.current
      ) {
        return;
      }
      setInlinePreviewRuntimeErrors((prev) => [
        {
          id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          kind: data.kind === 'warn' ? 'warn' : 'error',
          message: String(data.message || 'Error en vista previa'),
          detail: data.detail,
        },
        ...prev.slice(0, 20),
      ]);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  useEffect(() => {
    if (!displayedRunId || running) return;
    apiFetch(`/api/global-chat/runs/${encodeURIComponent(displayedRunId)}/bus`)
      .then(async (res) => {
        if (!res.ok) return;
        const data = await readJsonResponse<{ messages?: StructuredBusMessage[] }>(
          res,
          ''
        );
        setBusMessages(data.messages || []);
      })
      .catch(() => {});
    if (!liveTelemetry && !displayedHistoryRun?.telemetry) {
      apiFetch(
        `/api/global-chat/runs/${encodeURIComponent(displayedRunId)}/telemetry`
      )
        .then(async (res) => {
          if (!res.ok) {
            setFetchedHistoryTelemetry(null);
            return;
          }
          const data = await readJsonResponse<{ telemetry?: RunTelemetrySnapshot }>(
            res,
            ''
          );
          setFetchedHistoryTelemetry(data.telemetry || null);
        })
        .catch(() => {
          setFetchedHistoryTelemetry(null);
        });
    } else {
      setFetchedHistoryTelemetry(null);
    }
  }, [displayedRunId, running, liveTelemetry, displayedHistoryRun?.telemetry]);

  const handleTogglePause = async () => {
    if (!activeRunId || !running) return;
    const endpoint = paused
      ? '/api/global-chat/resume-live'
      : '/api/global-chat/pause';
    try {
      const res = await apiFetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: activeRunId }),
      });
      await readJsonResponse(res, 'No se pudo cambiar estado de pausa.');
      setPaused(!paused);
    } catch (err: unknown) {
      await onAlert('Control en vivo', err instanceof Error ? err.message : String(err));
    }
  };

  const handleRunDecision = async (decision: 'approved' | 'rejected') => {
    if (!displayedRunId) return;
    try {
      const res = await apiFetch(
        `/api/global-chat/runs/${encodeURIComponent(displayedRunId)}/decision`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision }),
        }
      );
      const data = await readJsonResponse<{ run: GlobalChatRun }>(
        res,
        'No se pudo registrar decisión.'
      );
      if (data.run?.engineering) {
        setLiveEngineering(data.run.engineering);
      }
      await onRefreshSessions();
      onStatusMessage(
        decision === 'approved'
          ? 'Ejecución aprobada por operador'
          : 'Ejecución rechazada por operador'
      );
    } catch (err: unknown) {
      await onAlert('Decisión', err instanceof Error ? err.message : String(err));
    }
  };

  const handleDownloadReport = async (format: 'markdown' | 'json' | 'html') => {
    if (!displayedRunId) return;
    try {
      const res = await apiFetch(
        `/api/global-chat/runs/${encodeURIComponent(displayedRunId)}/report?format=${format}`
      );
      const data = await readJsonResponse<{
        filename: string;
        content: string;
        mimeType: string;
      }>(res, 'No se pudo generar el informe.');
      const blob = new Blob([data.content], {
        type: data.mimeType || 'text/plain;charset=utf-8',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = data.filename;
      a.click();
      URL.revokeObjectURL(url);
      onStatusMessage(`Informe descargado: ${data.filename}`);
    } catch (err: unknown) {
      await onAlert('Informe', err instanceof Error ? err.message : String(err));
    }
  };

  const handleRunInlineWorkflow = async () => {
    if (!selectedWorkflowId || opsBusy || running) return;
    const wf = workflowCatalog.find((w) => w.id === selectedWorkflowId);
    const wantsWrite = Boolean(allowWorkspaceWrite && wf?.mutatesFiles);
    const effectiveObjective =
      instruction.trim() || `Ejecución de workflow /${selectedWorkflowId}`;
    let targetProj = liveRunProjectPath || activeProjectPath;
    if (wantsWrite && !targetProj) {
      try {
        const sbRes = await apiFetch('/api/workspace/projects/authorize', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sandboxName: `minato-wf-${selectedWorkflowId}-${Date.now().toString(36)}`,
          }),
        });
        const sbData = await readJsonResponse<{ activePath?: string }>(sbRes, '');
        if (sbData.activePath) {
          targetProj = sbData.activePath;
          setLiveRunProjectPath(sbData.activePath);
          if (onRefreshWorkspace) await onRefreshWorkspace();
        }
      } catch {
        // fallback below
      }
    }
    setOpsBusy(true);
    try {
      let approvalToken: string | undefined;
      if (wantsWrite) {
        approvalToken = await requestServerApproval('engineering_workflow_exec', {
          workflowId: selectedWorkflowId,
          projectPath: targetProj,
          objective: effectiveObjective,
        });
      }
      const res = await apiFetch('/api/engineering/workflows/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workflowId: selectedWorkflowId,
          objective: effectiveObjective,
          projectPath: targetProj || undefined,
          runSubprocessChecks: false,
          allowWorkspaceWrite: wantsWrite,
          approvalToken,
        }),
      });
      const data = await readJsonResponse<{ run: WorkflowRunRecord }>(
        res,
        'No se pudo ejecutar el workflow.'
      );
      setInlineOpsResult({
        title: `Workflow /${data.run.workflowId} (${data.run.status})`,
        summary:
          data.run.artifactSummary ||
          `Fase: ${data.run.currentPhase} · Tocados: ${data.run.touchedFiles?.length || 0}`,
        ok: data.run.status === 'completed',
      });
      if (onRefreshWorkspace && data.run.touchedFiles?.length) {
        await onRefreshWorkspace();
      }
      onStatusMessage(`Workflow /${data.run.workflowId}: ${data.run.status}`);
    } catch (err: unknown) {
      await onAlert('Workflow', err instanceof Error ? err.message : String(err));
    } finally {
      setOpsBusy(false);
    }
  };

  const handleQuickQualityGates = async () => {
    if (opsBusy) return;
    setOpsBusy(true);
    try {
      const res = await apiFetch('/api/engineering/quality-gates', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectPath: activeProjectPath || undefined,
          runSubprocessChecks: false,
        }),
      });
      const data = await readJsonResponse<{ report: QualityGateReport }>(
        res,
        'Error ejecutando Quality Gates.'
      );
      setInlineOpsResult({
        title: `Quality Gates: ${data.report.overallStatus}`,
        summary: `PASS ${data.report.passCount} · FAIL ${data.report.failCount} · WARN ${data.report.warningCount} · N/A ${data.report.notAvailableCount}`,
        ok: data.report.overallStatus !== 'FAIL',
      });
      onStatusMessage(`Quality Gates: ${data.report.overallStatus}`);
    } catch (err: unknown) {
      await onAlert('Quality Gates', err instanceof Error ? err.message : String(err));
    } finally {
      setOpsBusy(false);
    }
  };

  const handleQuickSecurityAudit = async () => {
    if (opsBusy) return;
    setOpsBusy(true);
    try {
      const res = await apiFetch('/api/engineering/security-audit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectPath: activeProjectPath || undefined,
        }),
      });
      const data = await readJsonResponse<{ report: SecurityAuditReport }>(
        res,
        'Error ejecutando Security Audit.'
      );
      setInlineOpsResult({
        title: `Security Audit: risk ${data.report.riskScore}/100`,
        summary: `${data.report.scannedFiles} archivos · ${data.report.scannedAgents} agentes · ${data.report.findings.length} hallazgo(s)`,
        ok: data.report.ok,
      });
      onStatusMessage(`Auditoría de seguridad completada (${data.report.findings.length} hallazgos)`);
    } catch (err: unknown) {
      await onAlert('Security Audit', err instanceof Error ? err.message : String(err));
    } finally {
      setOpsBusy(false);
    }
  };

  const handleApplyRunToLiveStudio = async (openAfter = true) => {
    const runId = displayedRunId;
    if (!runId || running || applyingToLiveStudio) return;
    setApplyingToLiveStudio(true);
    try {
      const sessionId = activeSession?.id || '';
      const approvalToken = await requestServerApproval('agent_apply_all', {
        runId,
        sessionId,
        projectPath: activeProjectPath,
      });
      const res = await apiFetch('/api/global-chat/apply-run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          runId,
          sessionId: sessionId || undefined,
          projectPath: activeProjectPath || undefined,
          approvalToken,
        }),
      });
      const data = await readJsonResponse<{
        appliedFiles?: string[];
        projectPath?: string;
      }>(res, 'No se pudo aplicar el código a Live Studio.');
      const applied = data.appliedFiles || [];
      setLiveTouchedFiles(applied);
      await Promise.all([
        onRefreshSessions(),
        onRefreshWorkspace ? onRefreshWorkspace() : Promise.resolve(),
      ]);
      onStatusMessage(
        `${applied.length} archivo(s) aplicados al proyecto para Live Studio`
      );
      if (openAfter && onOpenLiveStudio) {
        await onOpenLiveStudio(data.projectPath || resolvedRunProjectPath);
      }
    } catch (err: unknown) {
      await onAlert(
        'Aplicar a Live Studio',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setApplyingToLiveStudio(false);
    }
  };

  const handleResumeCheckpoint = async (runId: string, wasCancelledByUser: boolean) => {
    if (!runId || running) return;
    if (wasCancelledByUser) {
      const ok = await onConfirm(
        'Reanudar ejecución cancelada',
        'Esta ejecución fue cancelada manualmente por ti. MINATO nunca la reinicia sola. ¿Deseas reanudarla ahora desde su último checkpoint?',
        'warning'
      );
      if (!ok) return;
    }

    if (abortRef.current) abortRef.current.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    onBusyChange(true);
    onStatusMessage(`Reanudando ejecución ${runId} desde checkpoint...`);

    try {
      const res = await apiFetch('/api/global-chat/resume', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          runId,
          forceManualResume: wasCancelledByUser,
          allowPaid,
          providerConfigs: getSavedProvidersForSync(),
        }),
      });
      if (!res.ok) {
        await readJsonResponse(res, 'No se pudo reanudar la ejecución.');
      }
      userCancelledRef.current = false;
      activeRunIdRef.current = runId;
      lastEventIdRef.current = 0;
      await consumeGlobalRunStream(res, controller);
      await onRefreshSessions();
      await onRefreshTasks();
      onStatusMessage('Ejecución reanudada desde checkpoint');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      await onAlert('Reanudación desde Checkpoint', msg);
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setRunning(false);
      onBusyChange(false);
    }
  };

  const handleRunSupervisorDiagnosis = async (incidentId?: string) => {
    if (repairingIncident) return;
    setRepairingIncident(true);
    onStatusMessage('Supervisor diagnosticando incidente con múltiples modelos...');
    try {
      const res = await apiFetch('/api/intelligence/repair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          incidentId,
          projectPath: activeProjectPath || undefined,
          taskDescription:
            displayedHistoryRun?.instruction || instruction || 'Diagnóstico de Chat Global',
          allowPaid,
          approvedWrite: false,
          approvedExec: false,
          providerConfigs: getSavedProvidersForSync(),
        }),
      });
      const data = await readJsonResponse<{
        incident?: IntelligenceIncidentRecord;
      }>(res, 'No se pudo diagnosticar el incidente.');
      if (data.incident) {
        setLiveSupervisorEvents((prev) => [
          {
            incident: data.incident!,
            message: `Consenso (${data.incident!.consultedModels.length} modelo(s)): ${data.incident!.proposedSolution}`,
          },
          ...prev.slice(0, 14),
        ]);
        await onAlert(
          `Diagnóstico del Supervisor (${data.incident.id})`,
          `${data.incident.diagnosis}\n\nSolución propuesta:\n${data.incident.proposedSolution}`
        );
      }
    } catch (err: unknown) {
      await onAlert(
        'Supervisor Autónomo',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setRepairingIncident(false);
    }
  };

  const handleSaveSynthesisToMemory = async () => {
    if (!displayedSynthesis.trim()) return;
    const title = await onPrompt(
      'Guardar en Memoria Compartida',
      'Título para este resumen:',
      `Síntesis: ${(instruction || displayedHistoryRun?.instruction || 'Chat Global').slice(0, 50)}`
    );
    if (!title || !title.trim()) return;
    try {
      const res = await apiFetch('/api/memory', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: activeProjectPath ? 'project' : 'global',
          scopeId: activeProjectPath || 'global',
          title: title.trim(),
          content: displayedSynthesis.slice(0, 8000),
          tags: ['chat-global', 'sintesis'],
          pinned: false,
        }),
      });
      await readJsonResponse(res, 'No se pudo guardar en memoria.');
      onStatusMessage('Síntesis guardada en memoria compartida');
    } catch (err: unknown) {
      await onAlert('Memoria', err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="surface-canvas flex h-full min-h-0 flex-col">
      {/* Top Bar: Session & Coordination Controls */}
      <div className="surface-panel flex flex-wrap items-center justify-between gap-3 border-b px-5 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <Network size={16} className="text-sky-400" />
          <select
            value={activeSession?.id || ''}
            disabled={running}
            onChange={(e) => {
              const found = sessions.find((s) => s.id === e.target.value);
              if (found) handleSelectSession(found);
            }}
            aria-label="Sesión global"
            className="field-input py-1 text-[12.5px]"
          >
            {sessions.map((s) => (
              <option key={s.id} value={s.id}>
                {s.title} ({s.runs.length} ejecuciones)
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={running}
            onClick={handleCreateSession}
            className="btn-base py-1 text-[12px] text-sky-300"
          >
            <Plus size={13} />
            Nueva sesión
          </button>
          <button
            type="button"
            disabled={running || sessions.length <= 1}
            onClick={handleDeleteSession}
            title="Eliminar sesión global"
            className="btn-base btn-danger py-1 text-[12px]"
          >
            <Trash2 size={12} />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[12px]">
          {/* MODO AUTOMÁTICO vs MODO MANUAL */}
          <div
            className="flex items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-0.5 text-[11.5px]"
            role="group"
            aria-label="Modo de asignación de modelos"
          >
            <button
              type="button"
              disabled={running}
              onClick={() => setCoordinationMode('auto')}
              className={`rounded-md px-2.5 py-1 font-semibold transition-colors ${
                coordinationMode === 'auto'
                  ? 'bg-indigo-500/25 text-sky-200 border border-sky-400/30'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
              title="Smart Model Router elige modelos y proveedores óptimos según especialidad, cuotas y diversidad"
            >
              Modo Automático
            </button>
            <button
              type="button"
              disabled={running}
              onClick={() => setCoordinationMode('manual')}
              className={`rounded-md px-2.5 py-1 font-semibold transition-colors ${
                coordinationMode === 'manual'
                  ? 'bg-amber-500/20 text-amber-200 border border-amber-400/35'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
              title="Respetar exactamente los proveedores, modelos, tareas y permisos definidos por ti"
            >
              Modo Manual
            </button>
          </div>

          <select
            value={mode}
            disabled={running}
            onChange={(e) => setMode(e.target.value as GlobalChatMode)}
            aria-label="Modo de coordinación"
            className="field-input py-1 text-[12px]"
          >
            <option value="parallel">Paralelo puro (1 ronda)</option>
            <option value="rounds">Debate / Rondas iterativas</option>
            <option value="review">Revisión cruzada entre IAs</option>
          </select>

          {mode !== 'parallel' && (
            <select
              value={Math.max(1, Math.min(5, maxRounds || 1))}
              disabled={running}
              onChange={(e) => setMaxRounds(Math.max(1, Math.min(5, Number(e.target.value) || 1)))}
              aria-label="Número máximo de rondas"
              className="field-input tabular-nums py-1 text-[12px]"
            >
              <option value={1}>1 ronda</option>
              <option value={2}>2 rondas</option>
              <option value={3}>3 rondas</option>
              <option value={4}>4 rondas</option>
              <option value={5}>5 rondas</option>
            </select>
          )}

          <select
            value={routingProfile}
            disabled={running}
            onChange={(e) => setRoutingProfile(e.target.value as RoutingProfile)}
            aria-label="Perfil de routing"
            className="field-input py-1 text-[12px]"
            title="Perfil de enrutamiento para Smart Model Router"
          >
            <option value="balanced">Perfil: Balanceado</option>
            <option value="fast">Perfil: Rápido</option>
            <option value="coding">Perfil: Coding</option>
            <option value="deep_reasoning">Perfil: Deep Reasoning</option>
            <option value="research">Perfil: Investigación</option>
            <option value="security">Perfil: Seguridad</option>
            <option value="budget">Perfil: Bajo Costo</option>
            <option value="free_only">Perfil: Solo Gratis</option>
          </select>

          {workflowCatalog.length > 0 && (
            <div className="flex items-center gap-1">
              <select
                value={selectedWorkflowId}
                disabled={running || opsBusy}
                onChange={(e) => {
                  const id = e.target.value as WorkflowId | '';
                  setSelectedWorkflowId(id);
                  const wf = workflowCatalog.find((w) => w.id === id);
                  if (!wf) return;
                  setMode(wf.defaultMode);
                  setRoutingProfile(wf.recommendedRoutingProfile);
                  if (!instruction.trim()) {
                    setInstruction(
                      `[Workflow /${wf.id}] ${wf.name}: ${wf.description}`
                    );
                  }
                  onStatusMessage(`Plantilla de workflow /${wf.id} cargada`);
                }}
                aria-label="Cargar workflow"
                className="field-input py-1 text-[12px]"
              >
                <option value="">Workflows (15)...</option>
                {workflowCatalog.map((wf) => (
                  <option key={wf.id} value={wf.id}>
                    /{wf.id} · {wf.name}
                  </option>
                ))}
              </select>
              {selectedWorkflowId && (
                <button
                  type="button"
                  disabled={running || opsBusy}
                  onClick={handleRunInlineWorkflow}
                  className="btn-base px-2 py-1 text-[11.5px] text-sky-300"
                  title="Ejecutar workflow seleccionado en MINATO ENGINEERING CORE"
                >
                  {opsBusy ? <Loader2 size={12} className="animate-spin" /> : <Play size={12} />}
                  Run
                </button>
              )}
            </div>
          )}

          <select
            value={orchestratorProvider}
            disabled={running}
            onChange={(e) => setOrchestratorProvider(e.target.value)}
            aria-label="Proveedor orquestador"
            className="field-input py-1 text-[12px]"
            title="Proveedor que planifica y sintetiza"
          >
            {availableProviders.length === 0 ? (
              <option value="">Sin orquestador</option>
            ) : (
              availableProviders.map((p) => (
                <option key={p} value={p}>
                  Orquestador: {p}
                </option>
              ))
            )}
          </select>

          <label className="flex cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-input)] px-2.5 py-1 text-[11.5px] text-slate-300">
            <input
              type="checkbox"
              checked={!allowPaid}
              disabled={running}
              onChange={(e) => setAllowPaid(!e.target.checked)}
              className="h-3.5 w-3.5 accent-emerald-400"
            />
            Solo gratis
          </label>

          <label
            className={`flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11.5px] transition-colors ${
              allowWorkspaceWrite
                ? 'border-sky-500/40 bg-sky-500/12 text-sky-200'
                : 'border-[var(--border-hairline)] bg-[var(--bg-input)] text-slate-400'
            }`}
            title="Permite a los agentes escribir archivos directamente en el sandbox del proyecto para validación y vista previa en vivo"
          >
            <input
              type="checkbox"
              checked={allowWorkspaceWrite}
              disabled={running}
              onChange={(e) => {
                const next = e.target.checked;
                setAllowWorkspaceWrite(next);
                setManualReadOnlyLock(!next);
              }}
              className="h-3.5 w-3.5 accent-sky-400"
            />
            Auto-escritura proyecto
          </label>

          <button
            type="button"
            onClick={onOpenMemoryManager}
            className="btn-base py-1 text-[12px] text-sky-300"
          >
            <Brain size={13} />
            Memoria
          </button>

          {onOpenLiveStudio && (
            <button
              type="button"
              onClick={() => onOpenLiveStudio(resolvedRunProjectPath)}
              className="btn-base py-1 text-[12px] text-indigo-300"
            >
              <Code2 size={13} />
              Live Studio
            </button>
          )}
          <button
            type="button"
            disabled={opsBusy}
            onClick={handleQuickQualityGates}
            className="btn-base py-1 text-[11.5px] text-emerald-300"
            title="Ejecutar Quality Gates sobre el proyecto activo"
          >
            <CheckCircle2 size={12} />
            Gates
          </button>
          <button
            type="button"
            disabled={opsBusy}
            onClick={handleQuickSecurityAudit}
            className="btn-base py-1 text-[11.5px] text-amber-300"
            title="Ejecutar Auditoría de Seguridad estática"
          >
            <ShieldCheck size={12} />
            Audit
          </button>
        </div>
      </div>

      {inlineOpsResult && (
        <div
          className={`mx-5 mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-[12px] ${
            inlineOpsResult.ok
              ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200'
              : 'border-rose-500/35 bg-rose-500/10 text-rose-200'
          }`}
        >
          <div>
            <span className="font-mono font-semibold">{inlineOpsResult.title}</span>
            <span className="ml-2 text-slate-300">{inlineOpsResult.summary}</span>
          </div>
          <button
            type="button"
            onClick={() => setInlineOpsResult(null)}
            className="text-[11px] text-slate-400 hover:text-slate-200"
          >
            Ocultar
          </button>
        </div>
      )}

      {/* Main Scrollable Operations Workspace */}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
        <div className="mx-auto max-w-[1550px] space-y-4">
          {/* A. Instruction Center + Agent Selector */}
          <section className="glass-card rounded-2xl p-4 sm:p-5">
            <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
              {/* Left: Instruction Composer */}
              <div className="min-w-0 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <Sparkles size={15} className="shrink-0 text-[#00BFFF]" />
                    <span className="font-display text-[14px] font-semibold text-[#F1F5FF]">
                      Centro de instrucciones
                    </span>
                    <span className="text-[11.5px] text-[#98A8CA]">
                      · Proyecto:{' '}
                      {(liveRunProjectPath || activeProjectPath)
                        ? (liveRunProjectPath || activeProjectPath).split('/').pop()
                        : 'Sandbox automático al ejecutar'}
                    </span>
                    <button
                      type="button"
                      disabled={running}
                      onClick={() => {
                        const next = !allowWorkspaceWrite;
                        setAllowWorkspaceWrite(next);
                        setManualReadOnlyLock(!next);
                      }}
                      className={`rounded border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                        allowWorkspaceWrite
                          ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200'
                          : 'border-amber-500/35 bg-amber-500/10 text-amber-200 hover:bg-amber-500/20'
                      }`}
                      title="Activa o desactiva la escritura automática de archivos generados en el proyecto"
                    >
                      {allowWorkspaceWrite
                        ? 'Escritura Proyecto: ACTIVA'
                        : 'Solo lectura (clic para habilitar escritura)'}
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
                    <span className="text-slate-500">Memoria:</span>
                    {(['global', 'project', 'agent'] as MemoryScope[]).map(
                      (sc) => {
                        const active = memoryScopes.includes(sc);
                        return (
                          <button
                            key={sc}
                            type="button"
                            disabled={running}
                            onClick={() => toggleMemoryScope(sc)}
                            className={`rounded border px-2 py-0.5 transition-colors ${
                              active
                                ? 'border-sky-500/40 bg-sky-500/15 text-sky-200'
                                : 'border-slate-700/70 bg-slate-900 text-slate-500'
                            }`}
                          >
                            {sc === 'global'
                              ? 'Global'
                              : sc === 'project'
                                ? 'Proyecto'
                                : 'Agentes'}
                          </button>
                        );
                      }
                    )}
                  </div>
                </div>

                <textarea
                  rows={3}
                  disabled={running}
                  value={instruction}
                  onChange={(e) => setInstruction(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.ctrlKey && e.key === 'Enter') {
                      e.preventDefault();
                      handleRunGlobalChat();
                    }
                  }}
                  placeholder="Describe el objetivo, proyecto, código o análisis que quieres que todos los agentes seleccionados resuelvan simultáneamente (Ctrl+Enter para ejecutar)..."
                  className="field-input w-full resize-none bg-[#070a11] p-3 text-[13.5px] leading-relaxed"
                />

                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    if (e.target.files) handleUploadFiles(e.target.files);
                  }}
                />

                {(uploadedAttachments.length > 0 ||
                  selectedDocumentIds.length > 0) && (
                  <div className="flex flex-wrap gap-1.5 text-[11.5px]">
                    {uploadedAttachments.map((att) => (
                      <span
                        key={att.id}
                        className="inline-flex items-center gap-1.5 rounded border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-sky-200"
                      >
                        <FileText size={11} />
                        {att.filename}
                        <button
                          type="button"
                          onClick={() =>
                            setUploadedAttachments((prev) =>
                              prev.filter((a) => a.id !== att.id)
                            )
                          }
                          className="text-slate-400 hover:text-rose-300"
                        >
                          ×
                        </button>
                      </span>
                    ))}
                    {selectedDocumentIds.map((docId) => {
                      const found = documents.find((d) => d.id === docId);
                      return (
                        <span
                          key={docId}
                          className="inline-flex items-center gap-1.5 rounded border border-indigo-500/30 bg-indigo-500/10 px-2 py-0.5 text-indigo-200"
                        >
                          <FileText size={11} />
                          {found?.filename || docId}
                          <button
                            type="button"
                            onClick={() =>
                              setSelectedDocumentIds((prev) =>
                                prev.filter((id) => id !== docId)
                              )
                            }
                            className="text-slate-400 hover:text-rose-300"
                          >
                            ×
                          </button>
                        </span>
                      );
                    })}
                  </div>
                )}

                {showDocsDrawer && documents.length > 0 && (
                  <div className="max-h-32 space-y-1 overflow-y-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-2.5 text-[12px]">
                    <div className="text-[11px] font-semibold text-slate-400">
                      Biblioteca de documentos guardados ({documents.length})
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {documents.slice(0, 20).map((doc) => {
                        const checked = selectedDocumentIds.includes(doc.id);
                        return (
                          <button
                            key={doc.id}
                            type="button"
                            onClick={() =>
                              setSelectedDocumentIds((prev) =>
                                checked
                                  ? prev.filter((id) => id !== doc.id)
                                  : [...prev, doc.id]
                              )
                            }
                            className={`rounded border px-2 py-1 text-[11.5px] ${
                              checked
                                ? 'border-indigo-400/60 bg-indigo-500/20 text-indigo-100'
                                : 'border-slate-700 text-slate-300 hover:bg-slate-800'
                            }`}
                          >
                            {doc.filename}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {contextOverflow && (
                  <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-[12px] text-amber-100">
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center gap-1.5 font-semibold text-amber-200">
                        <AlertTriangle size={13} className="shrink-0 text-amber-300" />
                        <span>Contexto demasiado extenso</span>
                      </div>
                      <p className="text-[11.5px] text-amber-100/90">
                        {contextOverflow.message}
                      </p>
                      {contextOverflow.overflowComponent && (
                        <p className="text-[11px] text-amber-300/90">
                          Componente principal: {contextOverflow.overflowComponent}
                        </p>
                      )}
                    </div>
                    {contextOverflow.canRetryReduced && (
                      <button
                        type="button"
                        disabled={running}
                        onClick={() => handleRunGlobalChat({ reducedContext: true })}
                        className="btn-base btn-primary shrink-0 py-1 text-[11.5px]"
                      >
                        <RefreshCw size={12} />
                        Continuar con contexto reducido
                      </button>
                    )}
                  </div>
                )}

                {!contextOverflow && contextNotice && (
                  <div className="rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-1.5 text-[11.5px] text-sky-200">
                    Contexto optimizado automáticamente
                    {contextNotice.estimatedTokensBefore > 0
                      ? ` (~${contextNotice.estimatedTokensBefore.toLocaleString()} → ${contextNotice.estimatedTokensAfter.toLocaleString()} tokens)`
                      : ''}
                    {contextNotice.compactedComponents.length > 0
                      ? ` · Ajustado: ${contextNotice.compactedComponents.join(', ')}`
                      : ''}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={running || uploading}
                      onClick={() => fileInputRef.current?.click()}
                      className="btn-base py-1.5 text-[12px]"
                    >
                      <Paperclip size={13} />
                      <span>{uploading ? 'Analizando...' : 'Subir archivos'}</span>
                    </button>
                    {documents.length > 0 && (
                      <button
                        type="button"
                        disabled={running}
                        onClick={() => setShowDocsDrawer((v) => !v)}
                        className="btn-base py-1.5 text-[12px]"
                      >
                        <FileText size={13} />
                        <span>{`Biblioteca (${documents.length})`}</span>
                      </button>
                    )}
                    {activeSession && activeSession.runs.length > 0 && !running && (
                      <select
                        value={displayedHistoryRun?.id || ''}
                        onChange={(e) => {
                          setSelectedHistoryRunId(e.target.value);
                          setLiveExecutions({});
                          setLiveTelemetry(null);
                          setFetchedHistoryTelemetry(null);
                          setLiveSynthesis('');
                          setLivePlan('');
                        }}
                        aria-label="Ver ejecución anterior"
                        className="field-input max-w-[260px] py-1.5 text-[12px]"
                      >
                        {activeSession.runs.map((r) => (
                          <option key={r.id} value={r.id}>
                            Historial: {r.instruction.slice(0, 38)} ({r.status})
                          </option>
                        ))}
                      </select>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    {running && (
                      <>
                        <button
                          type="button"
                          onClick={handleTogglePause}
                          className="btn-base py-1.5 text-[12px] text-amber-200"
                        >
                          {paused ? <Play size={12} /> : <Pause size={12} />}
                          <span>{paused ? 'Reanudar' : 'Pausar'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={handleCancelAll}
                          className="btn-base btn-danger py-1.5 text-[12.5px]"
                        >
                          <Square size={12} />
                          <span>Cancelar todo</span>
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      disabled={running || autoBusy !== null || !instruction.trim()}
                      onClick={async () => {
                        const text = instruction.trim();
                        if (!text) return;
                        setAutoBusy('plan');
                        setAutoError('');
                        try {
                          const res = await apiFetch('/api/global-chat/autonomous-plan', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ instruction: text }),
                          });
                          const data = await readJsonResponse<{
                            ok?: boolean;
                            analysis?: typeof autoPlan;
                            error?: string;
                          }>(res);
                          if (!res.ok || !data?.analysis) {
                            setAutoError(data?.error || 'No se pudo analizar el plan autónomo.');
                          } else {
                            setAutoPlan(data.analysis);
                          }
                        } catch (err) {
                          setAutoError(err instanceof Error ? err.message : String(err));
                        } finally {
                          setAutoBusy(null);
                        }
                      }}
                      className="btn-base py-1.5 text-[12px] text-cyan-200 border-cyan-500/30 hover:border-cyan-400/60"
                      title="Analizar motores, agentes, skills y nivel de riesgo antes de ejecutar"
                    >
                      {autoBusy === 'plan' ? <Loader2 size={13} className="animate-spin" /> : <Cpu size={13} />}
                      <span>Plan autónomo</span>
                    </button>
                    <button
                      type="button"
                      disabled={running || autoBusy !== null || !instruction.trim()}
                      onClick={async () => {
                        const text = instruction.trim();
                        if (!text) return;
                        setAutoBusy('execute');
                        setAutoError('');
                        try {
                          const res = await apiFetch('/api/global-chat/autonomous-execute', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ instruction: text }),
                          });
                          const data = await readJsonResponse<NonNullable<typeof autoResult> & { error?: string }>(res);
                          if (!data?.taskId) {
                            setAutoError(data?.error || 'La ejecución autónoma no devolvió resultado.');
                          } else {
                            setAutoResult(data);
                          }
                        } catch (err) {
                          setAutoError(err instanceof Error ? err.message : String(err));
                        } finally {
                          setAutoBusy(null);
                        }
                      }}
                      className="btn-base py-1.5 text-[12px] text-emerald-200 border-emerald-500/35 hover:border-emerald-400/60"
                      title="Ejecutar instrucción a través de Autonomous Control 3.0"
                    >
                      {autoBusy === 'execute' ? <Loader2 size={13} className="animate-spin" /> : <Wrench size={13} />}
                      <span>Ejecutar autónomo</span>
                    </button>
                    <button
                      type="button"
                      disabled={
                        running ||
                        (effectiveSelectionScope === 'selected' &&
                          selectedAgentIds.length === 0)
                      }
                      onClick={() => handleRunGlobalChat()}
                      className="btn-base btn-primary py-1.5 text-[12.5px]"
                    >
                      {running ? (
                        <>
                          <Loader2 size={13} className="animate-spin" />
                          <span>{`Ronda ${currentRoundNum} (${overallProgressPct}%)`}</span>
                        </>
                      ) : effectiveSelectionScope === 'catalog' ? (
                        <>
                          <Play size={13} />
                          <span>{`Ejecutar (Autónomo · ${enabledAgents.length} disp.)`}</span>
                        </>
                      ) : (
                        <>
                          <Play size={13} />
                          <span>{`Ejecutar (${selectedAgentIds.length} agentes)`}</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>

                {(autoError || autoPlan || autoResult) && (
                  <div className="mt-2 rounded-lg border border-cyan-500/25 bg-slate-950/70 p-3 text-[12px] text-slate-200 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 font-semibold text-cyan-200">
                        <Cpu size={14} className="text-cyan-400" />
                        <span>Autonomous Control 3.0</span>
                        {autoResult && (
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10px] font-mono ${
                              autoResult.status === 'COMPLETED'
                                ? 'bg-emerald-500/20 text-emerald-300'
                                : autoResult.status === 'WAITING_APPROVAL'
                                  ? 'bg-amber-500/20 text-amber-300'
                                  : 'bg-rose-500/20 text-rose-300'
                            }`}
                          >
                            {autoResult.status}
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setAutoError('');
                          setAutoPlan(null);
                          setAutoResult(null);
                        }}
                        className="text-[11px] text-slate-400 hover:text-slate-200"
                      >
                        Cerrar
                      </button>
                    </div>

                    {autoError && (
                      <div className="flex items-center gap-1.5 rounded border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-rose-200">
                        <AlertTriangle size={13} />
                        <span>{autoError}</span>
                      </div>
                    )}

                    {autoPlan && (
                      <div className="rounded border border-[var(--border-hairline)] bg-slate-900/60 p-2 space-y-1">
                        <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-300">
                          <span className="font-medium text-cyan-300">Plan:</span>
                          <span>Motores: {autoPlan.engines.join(', ') || 'conversacional'}</span>
                          <span>· Riesgo: {autoPlan.riskLevel}</span>
                          {autoPlan.intentClassification && (
                            <span className="text-sky-300">· {autoPlan.intentClassification}</span>
                          )}
                          {autoPlan.isReadOnly && (
                            <span className="text-cyan-300">· Solo lectura</span>
                          )}
                          {autoPlan.permissionCategory && (
                            <span className="font-mono text-violet-300">· {autoPlan.permissionCategory}</span>
                          )}
                          <span>· Agentes: {autoPlan.selectedAgentIds.length}</span>
                          <span>· Skills: {autoPlan.selectedSkillIds.length}</span>
                          {autoPlan.requiresApproval && (
                            <span className="text-amber-300 flex items-center gap-1">
                              <ShieldAlert size={11} /> Requiere aprobación
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] text-slate-400">{autoPlan.rationale}</p>
                      </div>
                    )}

                    {autoResult && (
                      <div className="space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-300">
                          <span>{autoResult.summary}</span>
                          <span className="font-mono text-slate-400">{autoResult.durationMs} ms</span>
                        </div>
                        <div className="flex flex-wrap gap-1.5 text-[10.5px] text-slate-400">
                          <span>Agentes ({autoResult.selectedAgents.length}): {autoResult.selectedAgents.slice(0, 6).map((a) => a.name).join(', ')}{autoResult.selectedAgents.length > 6 ? ` +${autoResult.selectedAgents.length - 6}` : ''}</span>
                          {autoResult.selectedSkills.length > 0 && (
                            <span>· Skills ({autoResult.selectedSkills.length}): {autoResult.selectedSkills.map((s) => s.name).join(', ')}</span>
                          )}
                        </div>

                        {autoResult.steps.length > 0 && (
                          <div className="space-y-1">
                            {autoResult.steps.map((st) => (
                              <div
                                key={st.stepId}
                                className="flex flex-wrap items-center justify-between gap-2 rounded border border-[var(--border-hairline)] bg-slate-900/50 px-2 py-1 text-[11px]"
                              >
                                <div className="flex items-center gap-1.5 min-w-0">
                                  {st.status === 'COMPLETED' ? (
                                    <CheckCircle2 size={12} className="text-emerald-400 shrink-0" />
                                  ) : st.status === 'WAITING_APPROVAL' ? (
                                    <ShieldAlert size={12} className="text-amber-400 shrink-0" />
                                  ) : (
                                    <AlertTriangle size={12} className="text-rose-400 shrink-0" />
                                  )}
                                  <span className="font-mono text-cyan-300">{st.engine}</span>
                                  <span className="text-slate-300 truncate">{st.action}</span>
                                  {st.output && <span className="text-slate-400 truncate">— {st.output}</span>}
                                  {st.error && <span className="text-rose-300 truncate">— {st.error}</span>}
                                </div>
                                <span className="font-mono text-[10px] text-slate-500">{st.durationMs}ms</span>
                              </div>
                            ))}
                          </div>
                        )}

                        {autoResult.recoveryHints && autoResult.recoveryHints.length > 0 && (
                          <div className="rounded border border-indigo-500/25 bg-indigo-500/10 px-2.5 py-1.5 text-[11px] text-indigo-200">
                            <span className="font-medium">Pistas previas: </span>
                            {autoResult.recoveryHints.slice(0, 3).join(' · ')}
                          </div>
                        )}

                        {autoResult.artifactsCreated.length > 0 && (
                          <div className="text-[11px] text-emerald-300">
                            Artefactos creados: {autoResult.artifactsCreated.join(', ')}
                          </div>
                        )}

                        {autoResult.pendingApprovalId && autoResult.status === 'WAITING_APPROVAL' && (
                          <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-amber-500/35 bg-amber-500/10 px-2.5 py-2">
                            <div className="flex items-center gap-1.5 text-[11px] text-amber-200">
                              <ShieldCheck size={13} />
                              <span>Aprobación pendiente: <code className="font-mono">{autoResult.pendingApprovalId}</code></span>
                            </div>
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                disabled={autoBusy !== null}
                                onClick={async () => {
                                  const apprId = autoResult.pendingApprovalId;
                                  if (!apprId) return;
                                  setAutoBusy('approve');
                                  setAutoError('');
                                  try {
                                    const res = await apiFetch(
                                      `/api/autonomous/approvals/${encodeURIComponent(apprId)}/resolve`,
                                      {
                                        method: 'POST',
                                        headers: { 'Content-Type': 'application/json' },
                                        body: JSON.stringify({ decision: 'approved' }),
                                      }
                                    );
                                    await readJsonResponse(res, 'No se pudo aprobar la solicitud.');
                                    const execRes = await apiFetch('/api/global-chat/autonomous-execute', {
                                      method: 'POST',
                                      headers: { 'Content-Type': 'application/json' },
                                      body: JSON.stringify({
                                        instruction: autoResult.instruction,
                                        approvalId: apprId,
                                      }),
                                    });
                                    const execData = await readJsonResponse<NonNullable<typeof autoResult>>(execRes);
                                    if (execData?.taskId) setAutoResult(execData);
                                  } catch (err) {
                                    setAutoError(err instanceof Error ? err.message : String(err));
                                  } finally {
                                    setAutoBusy(null);
                                  }
                                }}
                                className="btn-base py-1 px-2.5 text-[11px] bg-emerald-500/20 border-emerald-400/40 text-emerald-200 hover:bg-emerald-500/30"
                              >
                                {autoBusy === 'approve' ? <Loader2 size={11} className="animate-spin" /> : null}
                                <span>Aprobar y ejecutar</span>
                              </button>
                              <button
                                type="button"
                                disabled={autoBusy !== null}
                                onClick={async () => {
                                  const apprId = autoResult.pendingApprovalId;
                                  if (!apprId) return;
                                  setAutoBusy('approve');
                                  setAutoError('');
                                  try {
                                    const res = await apiFetch(
                                      `/api/autonomous/approvals/${encodeURIComponent(apprId)}/resolve`,
                                      {
                                        method: 'POST',
                                        headers: { 'Content-Type': 'application/json' },
                                        body: JSON.stringify({ decision: 'rejected' }),
                                      }
                                    );
                                    await readJsonResponse(res, 'No se pudo rechazar la solicitud.');
                                    setAutoResult({
                                      ...autoResult,
                                      status: 'CANCELLED',
                                      pendingApprovalId: undefined,
                                      summary: 'Operación rechazada por el usuario.',
                                    });
                                  } catch (err) {
                                    setAutoError(err instanceof Error ? err.message : String(err));
                                  } finally {
                                    setAutoBusy(null);
                                  }
                                }}
                                className="btn-base btn-danger py-1 px-2.5 text-[11px]"
                              >
                                <span>Rechazar</span>
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Right: Unlimited N-Agent Selector */}
              <div className="flex flex-col justify-between rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[12px] font-semibold text-slate-200">
                    <Bot size={14} className="text-indigo-400" />
                    <span>
                      {effectiveSelectionScope === 'catalog'
                        ? `Catálogo completo (${enabledAgents.length}/${agents.length} activos)`
                        : `Agentes seleccionados (${selectedAgentIds.length}/${agents.length})`}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 text-[11px]">
                    <button
                      type="button"
                      disabled={
                        running ||
                        previewingRouting ||
                        (effectiveSelectionScope === 'selected' &&
                          selectedAgentIds.length === 0)
                      }
                      onClick={handlePreviewRouting}
                      className="inline-flex items-center gap-1 rounded border border-sky-500/35 bg-sky-500/10 px-2 py-0.5 text-sky-300 hover:bg-sky-500/20 disabled:opacity-45"
                    >
                      <Cpu size={11} />
                      <span>{previewingRouting ? 'Calculando...' : 'Ver Smart Router'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={running}
                      onClick={() =>
                        setSelectedAgentIds(enabledAgents.map((a) => a.id))
                      }
                      className="text-sky-400 hover:text-sky-300"
                    >
                      Todos
                    </button>
                    <span className="text-slate-600">·</span>
                    <button
                      type="button"
                      disabled={running}
                      onClick={() => setSelectedAgentIds([])}
                      className="text-slate-400 hover:text-slate-200"
                    >
                      Ninguno
                    </button>
                  </div>
                </div>

                {coordinationMode === 'auto' && (
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-1 text-[11px]">
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={running}
                        onClick={() => setSelectionScope('catalog')}
                        className={`rounded px-2 py-0.5 font-medium ${
                          selectionScope === 'catalog'
                            ? 'bg-sky-500/20 text-sky-200 border border-sky-400/35'
                            : 'text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        Catálogo autónomo ({enabledAgents.length})
                      </button>
                      <button
                        type="button"
                        disabled={running}
                        onClick={() => setSelectionScope('selected')}
                        className={`rounded px-2 py-0.5 font-medium ${
                          selectionScope === 'selected'
                            ? 'bg-indigo-500/20 text-indigo-200 border border-indigo-400/35'
                            : 'text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        Solo marcados ({selectedAgentIds.length})
                      </button>
                    </div>
                    <input
                      type="text"
                      value={agentSearchFilter}
                      onChange={(e) => setAgentSearchFilter(e.target.value)}
                      placeholder="Filtrar 32+ agentes..."
                      className="field-input w-full py-1 text-[11.5px] sm:w-48"
                    />
                  </div>
                )}

                <div className="grid max-h-48 grid-cols-1 gap-1.5 overflow-y-auto sm:grid-cols-2">
                  {filteredRosterAgents.map((ag) => {
                    const checked = selectedAgentIds.includes(ag.id);
                    const ov = manualOverrides[ag.id];
                    const routeAssign = liveRoutingAssignments.find(
                      (r) => r.agentId === ag.id
                    );
                    const isRoutedInCatalog =
                      effectiveSelectionScope === 'catalog' && Boolean(routeAssign);
                    const provDisplay =
                      (coordinationMode === 'manual' ? ov?.providerName : routeAssign?.providerName) ||
                      ag.providerName ||
                      availableProviders[0] ||
                      'Auto';
                    const modelDisplay =
                      (coordinationMode === 'manual' ? ov?.modelId : routeAssign?.modelId) ||
                      ag.modelId ||
                      '';

                    return (
                      <div
                        key={ag.id}
                        className={`flex items-center justify-between gap-1.5 rounded-md border px-2.5 py-1.5 transition-colors ${
                          isRoutedInCatalog || checked
                            ? 'border-sky-500/45 bg-indigo-500/15 text-slate-100'
                            : 'border-slate-800 bg-[var(--bg-surface)] text-slate-400 hover:text-slate-200'
                        } ${!ag.enabled ? 'opacity-55' : ''}`}
                      >
                        <button
                          type="button"
                          disabled={running}
                          onClick={() => {
                            if (coordinationMode === 'auto' && selectionScope === 'catalog') {
                              setSelectionScope('selected');
                            }
                            toggleAgentSelection(ag.id);
                          }}
                          className="min-w-0 flex-1 text-left"
                        >
                          <div className="flex items-center gap-1.5">
                            <span
                              className="h-2 w-2 shrink-0 rounded-full"
                              style={{ backgroundColor: ag.color || '#38bdf8' }}
                            />
                            <span className="truncate text-[12px] font-semibold">
                              {ag.name}
                            </span>
                            {!ag.enabled && (
                              <span className="shrink-0 text-[9.5px] text-slate-500">
                                (inactivo)
                              </span>
                            )}
                          </div>
                          <div className="truncate font-mono text-[10.5px] text-slate-400">
                            {provDisplay}
                            {modelDisplay ? ` · ${modelDisplay}` : ''}
                          </div>
                        </button>
                        <div className="flex shrink-0 items-center gap-1">
                          {coordinationMode === 'manual' && checked && (
                            <button
                              type="button"
                              disabled={running}
                              onClick={() =>
                                setEditingManualAgentId((cur) =>
                                  cur === ag.id ? '' : ag.id
                                )
                              }
                              title="Configurar proveedor, modelo y permisos en Modo Manual"
                              className={`rounded p-1 ${
                                editingManualAgentId === ag.id
                                  ? 'bg-amber-500/25 text-amber-200'
                                  : 'text-slate-400 hover:bg-slate-800 hover:text-amber-300'
                              }`}
                            >
                              <Sliders size={12} />
                            </button>
                          )}
                          {(isRoutedInCatalog || checked) && (
                            <CheckCircle2
                              size={13}
                              className="shrink-0 text-sky-400"
                            />
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Manual Mode Inline Configurator for selected agent */}
                {coordinationMode === 'manual' && editingManualAgentId && (() => {
                  const ag = agents.find((a) => a.id === editingManualAgentId);
                  if (!ag) return null;
                  const ov = manualOverrides[ag.id] || { agentId: ag.id };
                  const chosenProv = ov.providerName || ag.providerName || availableProviders[0] || '';
                  const provModels = modelCatalog.filter(
                    (m) => m.providerName === chosenProv && (allowPaid || m.freeModeAllowed)
                  );
                  const updateOv = (patch: Partial<ManualAgentOverride>) => {
                    setManualOverrides((prev) => ({
                      ...prev,
                      [ag.id]: { ...ov, ...patch, agentId: ag.id },
                    }));
                  };
                  return (
                    <div className="mt-2.5 space-y-2 rounded-lg border border-amber-500/35 bg-amber-500/5 p-2.5 text-[11.5px]">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-amber-200">
                          Configuración Manual: {ag.name}
                        </span>
                        <button
                          type="button"
                          onClick={() => setEditingManualAgentId('')}
                          className="text-slate-400 hover:text-slate-200"
                        >
                          Cerrar
                        </button>
                      </div>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <select
                          value={chosenProv}
                          onChange={(e) => updateOv({ providerName: e.target.value })}
                          className="field-input py-1 text-[11.5px]"
                        >
                          {availableProviders.map((p) => (
                            <option key={p} value={p}>
                              Proveedor: {p}
                            </option>
                          ))}
                        </select>
                        <input
                          type="text"
                          list={`manual-models-${ag.id}`}
                          value={ov.modelId ?? ag.modelId ?? ''}
                          onChange={(e) => updateOv({ modelId: e.target.value })}
                          placeholder="ID de modelo exacto..."
                          className="field-input py-1 font-mono text-[11.5px]"
                        />
                        <datalist id={`manual-models-${ag.id}`}>
                          {provModels.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.displayName}
                            </option>
                          ))}
                        </datalist>
                      </div>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <input
                          type="text"
                          value={ov.specialty ?? ag.specialty}
                          onChange={(e) => updateOv({ specialty: e.target.value })}
                          placeholder="Especialidad personalizada..."
                          className="field-input py-1 text-[11.5px]"
                        />
                        <input
                          type="text"
                          value={ov.assignedTask ?? ''}
                          onChange={(e) => updateOv({ assignedTask: e.target.value })}
                          placeholder="Tarea directa (opcional)..."
                          className="field-input py-1 text-[11.5px]"
                        />
                      </div>
                      <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-300">
                        <label className="flex items-center gap-1.5">
                          <input
                            type="checkbox"
                            checked={ov.canWriteFiles ?? ag.canWriteFiles}
                            onChange={(e) => updateOv({ canWriteFiles: e.target.checked })}
                            className="accent-sky-400"
                          />
                          Puede escribir archivos
                        </label>
                        <label className="flex items-center gap-1.5">
                          <input
                            type="checkbox"
                            checked={ov.allowFallback !== false}
                            onChange={(e) => updateOv({ allowFallback: e.target.checked })}
                            className="accent-amber-400"
                          />
                          Permitir respaldo automático si falla
                        </label>
                      </div>
                    </div>
                  );
                })()}

                <div className="mt-2 flex items-center justify-between text-[11px] text-slate-500">
                  <span>
                    {coordinationMode === 'auto'
                      ? 'Smart Router activo (diversidad + cuotas)'
                      : 'Modo Manual estricto activo'}
                  </span>
                  <span>
                    Concurrencia: máx {settings.defaultMaxConcurrentAgents} a la vez
                  </span>
                </div>
              </div>
            </div>
          </section>

          {/* Smart Router Assignment Justification Strip */}
          {liveRoutingAssignments.length > 0 && (
            <section className="surface-panel rounded-xl border border-indigo-500/25 p-3.5">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[12px]">
                <div className="flex items-center gap-2 font-semibold text-indigo-200">
                  <Cpu size={14} className="text-sky-400" />
                  <span>
                    Smart Model Router · {coordinationMode === 'auto' ? 'Automático' : 'Manual'}
                    {liveComplexity ? ` · Complejidad: ${liveComplexity}` : ''}
                  </span>
                </div>
                <span className="text-[11px] text-slate-400">
                  {liveRoutingAssignments.filter((r) => r.diversityApplied).length} con diversidad de proveedor/modelo
                </span>
              </div>
              <div className="grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-4">
                {liveRoutingAssignments.map((r) => (
                  <div
                    key={r.agentId}
                    className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-2.5 text-[11px]"
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="font-semibold text-slate-100">{r.agentName}</span>
                      <span className="font-mono text-[10px] text-sky-300">
                        score {r.score}
                      </span>
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[10.5px] text-indigo-300">
                      {r.providerName} · {r.modelId}
                    </div>
                    <div className="mt-1 text-slate-400">{r.reason}</div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Orchestrator Plan + Structured 10-Point Plan + Live Intervention Bar */}
          {(displayedPlan || effectiveStructuredPlan || running || liveNotes.length > 0) && (
            <section className="surface-panel space-y-3 rounded-xl border p-4">
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1.4fr_1fr]">
                <div>
                  <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-[12px] font-semibold text-sky-300">
                      <Layers size={13} />
                      <span>Plan del Orquestador</span>
                      {effectiveStructuredPlan && (
                        <span className="rounded border border-sky-500/35 bg-sky-500/10 px-2 py-0.5 font-mono text-[10.5px] text-sky-200">
                          {effectiveStructuredPlan.participatingAgents.length}/
                          {effectiveTotalCatalog} agentes · {effectiveStructuredPlan.waves.length} ola(s)
                        </span>
                      )}
                    </div>
                    {effectiveStructuredPlan && (
                      <button
                        type="button"
                        onClick={() => setShowStructuredPlanDetails((v) => !v)}
                        className="text-[11px] text-sky-400 hover:text-sky-300"
                      >
                        {showStructuredPlanDetails
                          ? 'Ocultar plan de 10 puntos'
                          : 'Ver plan de 10 puntos'}
                      </button>
                    )}
                  </div>
                  <p className="whitespace-pre-wrap text-[12.5px] leading-relaxed text-slate-300">
                    {displayedPlan ||
                      'Analizando capacidades de todo el catálogo y organizando equipo y olas...'}
                  </p>
                  {effectiveStructuredPlan && (
                    <div className="mt-2 flex flex-wrap gap-1.5 text-[11px]">
                      {effectiveStructuredPlan.waves.map((w) => (
                        <span
                          key={w.waveIndex}
                          className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-slate-300"
                          title={w.focus}
                        >
                          Ola {w.waveIndex + 1}: {w.agentIds.length} · {w.focus}
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                <div className="flex flex-col justify-between rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3">
                  <div className="mb-1.5 flex items-center gap-1.5 text-[12px] font-semibold text-slate-200">
                    <MessageSquarePlus size={13} className="text-emerald-400" />
                    Intervención en tiempo real
                  </div>
                  {liveNotes.length > 0 && (
                    <div className="mb-2 max-h-20 space-y-1 overflow-y-auto text-[11.5px]">
                      {liveNotes.map((n) => (
                        <div key={n.id} className="text-slate-300">
                          <span className="font-semibold text-sky-400">Tú:</span>{' '}
                          {n.content}
                        </div>
                      ))}
                    </div>
                  )}
                  <form onSubmit={handleSendLiveNote} className="flex gap-2">
                    <input
                      type="text"
                      disabled={!running || !activeRunId}
                      value={liveNoteDraft}
                      onChange={(e) => setLiveNoteDraft(e.target.value)}
                      placeholder={
                        running
                          ? 'Añadir indicación o especialidad para reclutar/ajustar en vivo...'
                          : 'Disponible mientras los agentes están ejecutando'
                      }
                      className="field-input min-w-0 flex-1 py-1 text-[12px]"
                    />
                    <button
                      type="submit"
                      disabled={!running || !activeRunId || !liveNoteDraft.trim()}
                      className="btn-base py-1 text-[12px]"
                    >
                      <Send size={12} />
                    </button>
                  </form>
                </div>
              </div>

              {showStructuredPlanDetails && effectiveStructuredPlan && (
                <div className="grid grid-cols-1 gap-3 border-t border-[var(--border-hairline)] pt-3 text-[11.5px] md:grid-cols-2 xl:grid-cols-3">
                  <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-2.5">
                    <div className="font-semibold text-sky-300">1–3. Objetivo, Requisitos y Dominios</div>
                    <p className="mt-1 text-slate-300">{effectiveStructuredPlan.objective}</p>
                    <div className="mt-1.5 text-slate-400">
                      Dominios: {effectiveStructuredPlan.detectedDomains.join(', ') || 'general'}
                    </div>
                    <ul className="mt-1 list-inside list-disc text-slate-300">
                      {effectiveStructuredPlan.functionalRequirements.map((reqItem, i) => (
                        <li key={i}>{reqItem}</li>
                      ))}
                    </ul>
                  </div>
                  <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-2.5">
                    <div className="font-semibold text-indigo-300">4–7. Arquitectura, Equipo y Dependencias</div>
                    <p className="mt-1 text-slate-300">{effectiveStructuredPlan.architecture}</p>
                    <ul className="mt-1 list-inside list-disc text-slate-400">
                      {effectiveStructuredPlan.technicalRequirements.map((techItem, i) => (
                        <li key={i}>{techItem}</li>
                      ))}
                    </ul>
                  </div>
                  <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-2.5">
                    <div className="font-semibold text-emerald-300">8–10. Olas, Validaciones y Resultado</div>
                    <ul className="mt-1 list-inside list-disc text-slate-300">
                      {effectiveStructuredPlan.validations.map((valItem, i) => (
                        <li key={i}>{valItem}</li>
                      ))}
                    </ul>
                    <div className="mt-1.5 text-emerald-200">
                      Esperado: {effectiveStructuredPlan.expectedOutcome}
                    </div>
                  </div>
                </div>
              )}

              {effectiveTeamAdaptations.length > 0 && (
                <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border-hairline)] pt-2.5 text-[11.5px]">
                  <span className="font-semibold text-emerald-300">Adaptación dinámica en vivo:</span>
                  {effectiveTeamAdaptations.map((ev, idx) => (
                    <span
                      key={ev.id || `${ev.agentId}-${ev.action}-${ev.waveIndex}-${idx}`}
                      className={`rounded border px-2 py-0.5 ${
                        ev.action === 'recruited'
                          ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200'
                          : 'border-amber-500/35 bg-amber-500/10 text-amber-200'
                      }`}
                      title={ev.reason}
                    >
                      {ev.action === 'recruited' ? '+ Reclutado' : '− Retirado'}: {ev.agentName} (Ola {ev.waveIndex + 1})
                    </span>
                  ))}
                </div>
              )}
            </section>
          )}

          {effectiveTouchedFiles.length > 0 ? (
            <section className="surface-panel flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-500/35 bg-emerald-500/5 px-4 py-2.5 text-[12px]">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-emerald-300">
                  Sincronizado con Live Studio ({effectiveTouchedFiles.length}):
                </span>
                {effectiveTouchedFiles.map((filePath) => (
                  <span
                    key={filePath}
                    className="inline-flex items-center gap-1.5 rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] text-emerald-200"
                  >
                    <FileTypeIcon path={filePath} size={12} />
                    <span>{filePath}</span>
                  </span>
                ))}
              </div>
              {onOpenLiveStudio && (
                <button
                  type="button"
                  onClick={() => onOpenLiveStudio(resolvedRunProjectPath)}
                  className="btn-base btn-primary py-1 text-[11.5px]"
                >
                  <Code2 size={13} />
                  Abrir código y vista previa en Live Studio
                </button>
              )}
            </section>
          ) : (
            !running &&
            displayedRunId &&
            hasExtractableCode && (
              <section className="surface-panel flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/35 bg-amber-500/10 px-4 py-2.5 text-[12px]">
                <div className="text-amber-100">
                  <span className="font-semibold">Código listo para Live Studio:</span>{' '}
                  esta ejecución generó bloques de código sin escribir en disco. Aplícalos con un clic al proyecto activo ({activeProjectPath ? activeProjectPath.split('/').pop() : 'workspace'}).
                </div>
                <button
                  type="button"
                  disabled={applyingToLiveStudio}
                  onClick={() => handleApplyRunToLiveStudio(true)}
                  className="btn-base btn-primary py-1 text-[11.5px]"
                >
                  {applyingToLiveStudio ? (
                    <Loader2 size={13} className="animate-spin" />
                  ) : (
                    <Code2 size={13} />
                  )}
                  <span>
                    {applyingToLiveStudio
                      ? 'Aplicando...'
                      : 'Aplicar código y abrir Live Studio'}
                  </span>
                </button>
              </section>
            )
          )}

          {/* MINATO Autonomous Supervisor & Checkpoint Strip */}
          {(liveSupervisorEvents.length > 0 ||
            lastCheckpointInfo ||
            (!running &&
              displayedHistoryRun &&
              (displayedHistoryRun.status === 'error' ||
                displayedHistoryRun.status === 'cancelled'))) && (
            <section className="surface-panel rounded-xl border border-amber-500/30 bg-[#0d121d] p-3.5 text-[12px]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <ShieldAlert size={15} className="text-amber-400" />
                  <span className="font-semibold text-slate-100">
                    MINATO AUTONOMOUS SUPERVISOR
                  </span>
                  {lastCheckpointInfo && (
                    <span className="rounded border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 font-mono text-[11px] text-sky-200">
                      Checkpoint {lastCheckpointInfo.checkpointId} · Ronda{' '}
                      {lastCheckpointInfo.currentRound} ({lastCheckpointInfo.status})
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {!running &&
                    displayedHistoryRun &&
                    (displayedHistoryRun.status === 'error' ||
                      displayedHistoryRun.status === 'cancelled') && (
                      <button
                        type="button"
                        onClick={() =>
                          handleResumeCheckpoint(
                            displayedHistoryRun.id,
                            displayedHistoryRun.status === 'cancelled'
                          )
                        }
                        className="btn-base py-1 text-[11.5px] text-emerald-300"
                      >
                        <RotateCcw size={12} />
                        Reanudar desde checkpoint
                      </button>
                    )}
                  <button
                    type="button"
                    disabled={repairingIncident}
                    onClick={() =>
                      handleRunSupervisorDiagnosis(liveSupervisorEvents[0]?.incident.id)
                    }
                    className="btn-base py-1 text-[11.5px] text-amber-200"
                  >
                    {repairingIncident ? (
                      <Loader2 size={12} className="animate-spin" />
                    ) : (
                      <Wrench size={12} />
                    )}
                    <span>Diagnosticar con Multi-Modelo</span>
                  </button>
                  {onOpenIntelligence && (
                    <button
                      type="button"
                      onClick={onOpenIntelligence}
                      className="btn-base py-1 text-[11.5px] text-sky-300"
                    >
                      Ver System Intelligence
                    </button>
                  )}
                </div>
              </div>
              {liveSupervisorEvents.length > 0 && (
                <div className="mt-2 max-h-28 space-y-1 overflow-y-auto border-t border-[var(--border-hairline)] pt-2 text-[11.5px]">
                  {liveSupervisorEvents.slice(0, 4).map((evItem, idx) => (
                    <div
                      key={`${evItem.incident.id}-${idx}`}
                      className="flex flex-wrap items-center justify-between gap-2 text-slate-300"
                    >
                      <span className="truncate">
                        <span className="font-mono text-amber-300">
                          {`[${evItem.incident.errorType}]`}
                        </span>{' '}
                        <span>{evItem.message || evItem.incident.probableCause}</span>
                      </span>
                      <span className="font-mono text-[10.5px] text-slate-500">
                        {`${evItem.incident.origin} · ${evItem.incident.finalStatus}`}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {/* B0. MINATO ENGINEERING CORE Execution Overview & Phase Stepper */}
          {(running || displayedRunId) && (
            <section className="surface-panel rounded-xl border p-4 text-[12px]">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2.5">
                  <ShieldCheck size={16} className="text-teal-400" />
                  <span className="font-semibold text-slate-100">
                    Ciclo de Ingeniería (10 fases)
                  </span>
                  <span className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[10.5px] text-sky-300">
                    {`Estado: ${
                      running
                        ? paused
                          ? 'paused'
                          : 'running'
                        : displayedHistoryRun?.status || 'idle'
                    }`}
                  </span>
                  <span className="font-mono text-[11px] text-slate-400">
                    {`Completados: ${
                      executionCards.filter((c) => c.status === 'completed').length
                    }/${executionCards.length}`}
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded border border-sky-500/35 bg-sky-500/10 px-2 py-0.5 font-mono text-[11px] tabular-nums text-sky-200">
                    <Clock size={11} />
                    <span>
                      {`${
                        effectiveTelemetry?.project.startedAt
                          ? `Inicio ${formatExactClock(effectiveTelemetry.project.startedAt)} · `
                          : ''
                      }${formatMsReadable(
                        running && (!effectiveTelemetry || effectiveTelemetry.project.status === 'running')
                          ? Math.max(liveElapsedMs, effectiveTelemetry?.project.durationMs || 0)
                          : effectiveTelemetry?.project.durationMs ?? displayedHistoryRun?.durationMs ?? 0
                      )}${
                        effectiveTelemetry
                          ? ` · ${effectiveTelemetry.project.parallelismFactor}x`
                          : ''
                      }`}
                    </span>
                  </span>
                  {running && (
                    <span className="rounded border border-indigo-500/35 bg-indigo-500/10 px-2 py-0.5 text-[10.5px] text-indigo-200">
                      {`Etapa: ${liveStageLabel}`}
                    </span>
                  )}
                  {effectiveEngineering?.qualityGateReportId && (
                    <span className="rounded border border-teal-500/35 bg-teal-500/10 px-2 py-0.5 font-mono text-[10.5px] text-teal-300">
                      Gate: {effectiveEngineering.qualityGateReportId}
                    </span>
                  )}
                  {effectiveEngineering?.approvalState &&
                    effectiveEngineering.approvalState !== 'not_required' && (
                      <span
                        className={`rounded border px-2 py-0.5 font-mono text-[10.5px] ${
                          effectiveEngineering.approvalState === 'approved'
                            ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                            : effectiveEngineering.approvalState === 'rejected'
                              ? 'border-rose-500/35 bg-rose-500/10 text-rose-300'
                              : 'border-amber-500/35 bg-amber-500/10 text-amber-300'
                        }`}
                      >
                        Decisión: {effectiveEngineering.approvalState}
                      </span>
                    )}
                </div>

                {displayedRunId && !running && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => handleRunDecision('approved')}
                      className="btn-base px-2.5 py-1 text-[11px] text-emerald-300"
                    >
                      Aprobar
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRunDecision('rejected')}
                      className="btn-base btn-danger px-2.5 py-1 text-[11px]"
                    >
                      Rechazar
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDownloadReport('markdown')}
                      className="btn-base px-2.5 py-1 text-[11px]"
                    >
                      <Download size={11} />
                      Informe .md
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDownloadReport('json')}
                      className="btn-base px-2.5 py-1 text-[11px]"
                    >
                      .json
                    </button>
                  </div>
                )}
              </div>

              {/* 8-Stage Director Execution Strip */}
              {effectiveTelemetry?.stages && (
                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  {effectiveTelemetry.stages.map((st) => {
                    const isCurrent =
                      running &&
                      (st.id === effectiveTelemetry.currentStageId ||
                        st.id === liveStageId ||
                        st.status === 'running');
                    return (
                      <span
                        key={st.id}
                        title={st.note || st.label}
                        className={`rounded border px-2 py-0.5 font-mono text-[10.5px] ${
                          isCurrent
                            ? 'border-indigo-400 bg-indigo-500/20 font-semibold text-indigo-100'
                            : st.status === 'completed'
                              ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                              : st.status === 'failed'
                                ? 'border-rose-500/35 bg-rose-500/10 text-rose-300'
                                : 'border-slate-800 bg-slate-900/60 text-slate-500'
                        }`}
                      >
                        {`${st.label}${st.durationMs > 0 ? ` (${formatMsReadable(st.durationMs)})` : ''}`}
                      </span>
                    );
                  })}
                </div>
              )}

              <div className="mt-2 flex flex-wrap gap-1.5">
                {ENGINEERING_PHASE_ORDER.map((ph) => {
                  const activePh = effectiveEngineering?.currentPhase || currentPhase;
                  const donePhases =
                    effectiveEngineering?.phasesCompleted || completedPhases;
                  const isDone = donePhases.includes(ph);
                  const isCurrent = ph === activePh;
                  return (
                    <span
                      key={ph}
                      className={`rounded border px-2 py-0.5 font-mono text-[10.5px] ${
                        isCurrent
                          ? 'border-sky-400 bg-sky-500/20 font-semibold text-sky-200'
                          : isDone
                            ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                            : 'border-slate-800 bg-slate-900/60 text-slate-500'
                      }`}
                    >
                      {ph}
                    </span>
                  );
                })}
              </div>

              {/* Structured Sub-views Selector */}
              <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-[var(--border-hairline)] pt-3">
                {(
                  [
                    { id: 'agents', label: `Agentes (${executionCards.length})` },
                    {
                      id: 'performance',
                      label: `Rendimiento & Cronometría${effectiveTelemetry?.errors.length ? ` · ${effectiveTelemetry.errors.length} err` : ''}`,
                    },
                    {
                      id: 'consensus',
                      label: `Bus & Consenso (${busMessages.length})`,
                    },
                    {
                      id: 'context',
                      label: `Contexto & Archivos (${effectiveTouchedFiles.length})`,
                    },
                    {
                      id: 'intelligence',
                      label: 'Inteligencia & Learnings',
                    },
                  ] as const
                ).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setInspectionTab(t.id)}
                    className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11.5px] font-medium ${
                      inspectionTab === t.id
                        ? 'border-sky-500/45 bg-sky-500/15 text-sky-200'
                        : 'border-[var(--border-hairline)] bg-[var(--bg-input)] text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {t.id === 'performance' && <Gauge size={12} />}
                    <span>{t.label}</span>
                  </button>
                ))}
              </div>
            </section>
          )}

          {inspectionTab === 'performance' && (
            <PerformancePanel
              telemetry={effectiveTelemetry}
              running={running}
              liveElapsedMs={liveElapsedMs}
              displayedRunId={displayedRunId}
            />
          )}

          {/* B. Adaptive Multi-Agent Parallel Grid */}
          {inspectionTab === 'agents' && executionCards.length > 0 && (
            <section className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h3 className="text-[13px] font-semibold text-slate-200">
                  Ejecución autónoma multi-ola ({executionCards.length}/{effectiveTotalCatalog} del catálogo)
                </h3>
                <div className="flex items-center gap-3">
                  <div className="h-1.5 w-28 overflow-hidden rounded-full bg-slate-800">
                    <div
                      className="h-full bg-sky-400 transition-all duration-300"
                      style={{ width: `${overallProgressPct}%` }}
                    />
                  </div>
                  <span className="tabular-nums text-[12px] text-slate-400">
                    {overallProgressPct}% · Completados:{' '}
                    {executionCards.filter((c) => c.status === 'completed').length}/
                    {executionCards.length}
                  </span>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
                {executionCards.map((ex) => (
                  <AgentExecutionCard
                    key={ex.agentId}
                    execution={ex}
                    agentProfile={agents.find((a) => a.id === ex.agentId)}
                    executionsById={liveExecutions}
                    badge={STATUS_BADGE[ex.status] || STATUS_BADGE.available}
                    running={running}
                    onCancelAgent={handleCancelAgent}
                  />
                ))}
              </div>
            </section>
          )}

          {inspectionTab === 'consensus' && (
            <section className="surface-panel space-y-3 rounded-xl border p-4 text-[12px]">
              <h3 className="text-[13.5px] font-semibold text-slate-100">
                Consenso Multi-Modelo y Bus Estructurado
              </h3>
              {effectiveEngineering?.consensus ? (
                <div className="rounded-lg border border-sky-500/30 bg-sky-500/5 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-[12.5px] font-semibold text-sky-200">
                      {effectiveEngineering.consensus.status}
                    </span>
                    <div className="flex flex-wrap gap-3 font-mono text-[11px] text-slate-300">
                      <span>
                        Acuerdo:{' '}
                        {(effectiveEngineering.consensus.agreementScore * 100).toFixed(0)}%
                      </span>
                      <span>
                        Evidencia:{' '}
                        {(effectiveEngineering.consensus.evidenceScore * 100).toFixed(0)}%
                      </span>
                      <span>
                        Independencia:{' '}
                        {(effectiveEngineering.consensus.independenceScore * 100).toFixed(0)}%
                      </span>
                      <span>
                        Riesgo:{' '}
                        {(effectiveEngineering.consensus.riskScore * 100).toFixed(0)}%
                      </span>
                    </div>
                  </div>
                  {effectiveEngineering.consensus.agreedFiles.length > 0 && (
                    <div className="mt-2 text-[11px] text-emerald-300">
                      Archivos en acuerdo:{' '}
                      {effectiveEngineering.consensus.agreedFiles.join(', ')}
                    </div>
                  )}
                  {effectiveEngineering.consensus.contradictions.length > 0 && (
                    <div className="mt-1 text-[11px] text-amber-300">
                      Contradicciones:{' '}
                      {effectiveEngineering.consensus.contradictions.join(' | ')}
                    </div>
                  )}
                  {effectiveEngineering.consensus.missingEvidence.length > 0 && (
                    <div className="mt-1 text-[11px] text-slate-400">
                      Faltantes:{' '}
                      {effectiveEngineering.consensus.missingEvidence.join(' | ')}
                    </div>
                  )}
                </div>
              ) : (
                <div className="text-slate-400">
                  El reporte de consenso aparecerá al concluir la ejecución.
                </div>
              )}

              <div className="space-y-2">
                {busMessages.length === 0 ? (
                  <div className="text-slate-500">
                    No hay mensajes estructurados registrados para esta ejecución.
                  </div>
                ) : (
                  busMessages.map((msg) => (
                    <div
                      key={msg.id}
                      className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-2.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                        <span className="font-semibold text-slate-100">
                          {msg.fromAgentName}{' '}
                          <span className="font-mono text-sky-300">[{msg.type}]</span>
                        </span>
                        <span className="font-mono text-slate-500">
                          {msg.phase} · R{msg.round}
                        </span>
                      </div>
                      <div className="mt-1 text-slate-300">{msg.summary}</div>
                      {msg.evidence.length > 0 && (
                        <div className="mt-1 font-mono text-[10.5px] text-emerald-300">
                          Evidencia: {msg.evidence.join(' | ')}
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
            </section>
          )}

          {inspectionTab === 'context' && (
            <section className="surface-panel space-y-3 rounded-xl border p-4 text-[12px]">
              <h3 className="text-[13.5px] font-semibold text-slate-100">
                Presupuesto de Contexto y Archivos Tocado/Analizados
              </h3>
              {effectiveEngineering?.contextBudget ? (
                <div className="space-y-2">
                  <div className="flex flex-wrap gap-4 font-mono text-[11.5px] text-slate-300">
                    <span>
                      Tokens context:{' '}
                      {effectiveEngineering.contextBudget.totalEstimatedTokens} /{' '}
                      {effectiveEngineering.contextBudget.maxTokenBudget}
                    </span>
                    <span>
                      Archivos incluidos:{' '}
                      {effectiveEngineering.contextBudget.includedFiles.length}
                    </span>
                    <span>
                      Omitidos: {effectiveEngineering.contextBudget.omittedFilesCount}
                    </span>
                    <span>
                      Dependencias grafo:{' '}
                      {effectiveEngineering.contextBudget.dependencyEdgesUsed}
                    </span>
                  </div>
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                    {effectiveEngineering.contextBudget.includedFiles.map((f) => (
                      <div
                        key={f.path}
                        className="flex items-center justify-between gap-2 rounded border border-[var(--border-hairline)] bg-[var(--bg-input)] px-2.5 py-1.5 font-mono text-[11px] transition-colors hover:border-sky-400/25"
                      >
                        <span className="flex min-w-0 items-center gap-1.5 truncate text-sky-300">
                          <FileTypeIcon path={f.path} size={13} />
                          <span className="truncate">{f.path}</span>
                        </span>
                        <span className="shrink-0 text-slate-400">
                          {f.reason} · ~{f.estimatedTokens}t
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="text-slate-400">
                  Sin instantánea de contexto para esta ejecución (selecciona un proyecto activo en Workspace).
                </div>
              )}

              {(effectiveEngineering?.buildManifestSummary || effectiveEngineering?.validationSummary) && (
                <div className="grid grid-cols-1 gap-2 pt-2 border-t border-[var(--border-hairline)] sm:grid-cols-2">
                  {effectiveEngineering?.buildManifestSummary && (
                    <div className="rounded border border-[var(--border-hairline)] bg-[var(--bg-input)] p-2.5 font-mono text-[11px]">
                      <div className="text-slate-400">Manifiesto de Construcción Incremental</div>
                      <div className="mt-1 text-slate-200">
                        {effectiveEngineering.buildManifestSummary.verifiedCount}/{effectiveEngineering.buildManifestSummary.totalModules} verificados · {effectiveEngineering.buildManifestSummary.totalLines} líneas ({effectiveEngineering.buildManifestSummary.status})
                      </div>
                    </div>
                  )}
                  {effectiveEngineering?.validationSummary && (
                    <div className="rounded border border-[var(--border-hairline)] bg-[var(--bg-input)] p-2.5 font-mono text-[11px]">
                      <div className="text-slate-400">Validación Técnica y Reparación</div>
                      <div className="mt-1 text-slate-200">
                        {effectiveEngineering.validationSummary.ok ? 'Validado' : 'Con hallazgos'} · Cross-module: {effectiveEngineering.validationSummary.crossModuleOk ? 'OK' : `${effectiveEngineering.validationSummary.crossModuleIssues} err`} · WebGL: {effectiveEngineering.validationSummary.webglOk ? 'OK' : 'ERR'} · Reparaciones: {effectiveEngineering.validationSummary.repairAttempts}
                        {effectiveEngineering.validationSummary.testsExecuted
                          ? ` · Tests: ${effectiveEngineering.validationSummary.testsPassed ? 'PASS' : 'FAIL'}`
                          : ''}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </section>
          )}

          {inspectionTab === 'intelligence' && (
            <section className="surface-panel space-y-3 rounded-xl border p-4 text-[12px]">
              <h3 className="text-[13.5px] font-semibold text-slate-100">
                Skills Aplicadas, Aprendizaje Continuo y Capacidades Autónomas
              </h3>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="rounded border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3">
                  <div className="text-slate-400">Skills inyectadas</div>
                  <div className="mt-1 font-mono text-slate-200">
                    {effectiveEngineering?.appliedSkillIds?.length
                      ? effectiveEngineering.appliedSkillIds.join(', ')
                      : 'Ninguna'}
                  </div>
                </div>
                <div className="rounded border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3">
                  <div className="text-slate-400">Candidatos de Learning</div>
                  <div className="mt-1 font-mono text-emerald-300">
                    {effectiveEngineering?.learningCandidatesExtracted ?? 0} extraídos
                  </div>
                </div>
                <div className="rounded border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3">
                  <div className="text-slate-400">Asignaciones Router</div>
                  <div className="mt-1 font-mono text-sky-300">
                    {effectiveRoutingAssignments.length} agente(s)
                  </div>
                </div>
              </div>

              <div className="border-t border-[var(--border-hairline)] pt-3">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-slate-200">
                    Registro Extensible de Capacidades ({runtimeCapabilities.length})
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={async () => {
                        const gap = await onPrompt(
                          'Investigar y registrar capacidad',
                          'Describe la capacidad técnica o herramienta faltante para que MINATO diseñe y registre una solución compatible:'
                        );
                        if (!gap) return;
                        try {
                          const res = await apiFetch('/api/engineering/capabilities/resolve', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ gap, projectPath: activeProjectPath }),
                          });
                          const data = await readJsonResponse<{
                            plan?: { diagnosedGap: string; selectedStrategy: string };
                            capabilities?: typeof runtimeCapabilities;
                          }>(res, 'Error resolviendo capacidad.');
                          if (data.capabilities) setRuntimeCapabilities(data.capabilities);
                          setCapabilityTestNote(
                            `Resolución (${data.plan?.selectedStrategy}): ${data.plan?.diagnosedGap}`
                          );
                        } catch (err: unknown) {
                          setCapabilityTestNote(err instanceof Error ? err.message : String(err));
                        }
                      }}
                      className="btn-base px-2.5 py-1 text-[11px] text-sky-300"
                    >
                      Resolver brecha
                    </button>
                    <button
                      type="button"
                      onClick={loadRuntimeCapabilities}
                      className="btn-base px-2.5 py-1 text-[11px]"
                    >
                      Actualizar
                    </button>
                  </div>
                </div>
                {capabilityTestNote && (
                  <div className="mb-2 rounded border border-sky-500/30 bg-sky-500/10 px-2.5 py-1.5 text-[11px] text-sky-200">
                    {capabilityTestNote}
                  </div>
                )}
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {runtimeCapabilities.map((cap) => (
                    <div
                      key={cap.id}
                      className="flex items-center justify-between gap-2 rounded border border-[var(--border-hairline)] bg-[var(--bg-input)] px-3 py-2"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-semibold text-slate-100">{cap.name}</div>
                        <div className="truncate text-[10.5px] text-slate-400">
                          {cap.category} · {cap.origin} · usos: {cap.usageCount}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            const res = await apiFetch(
                              `/api/engineering/capabilities/${encodeURIComponent(cap.id)}/self-test`,
                              {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ projectPath: activeProjectPath }),
                              }
                            );
                            const data = await readJsonResponse<{
                              ok: boolean;
                              detail: string;
                              durationMs: number;
                              capabilities?: typeof runtimeCapabilities;
                            }>(res, 'Error ejecutando autoprueba.');
                            if (data.capabilities) setRuntimeCapabilities(data.capabilities);
                            setCapabilityTestNote(
                              `[${cap.name}] ${data.ok ? 'OK' : 'FAIL'} (${data.durationMs}ms): ${data.detail}`
                            );
                          } catch (err: unknown) {
                            setCapabilityTestNote(err instanceof Error ? err.message : String(err));
                          }
                        }}
                        className="btn-base shrink-0 px-2 py-1 text-[10.5px] text-emerald-300"
                      >
                        Probar
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            </section>
          )}

          {/* C. Consolidated Synthesis Dock */}
          {(displayedSynthesis || liveContradictions.length > 0) && (
            <section className="surface-panel rounded-xl border border-sky-500/30 p-5">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-hairline)] pb-3">
                <div className="flex items-center gap-2">
                  <Sparkles size={16} className="text-sky-400" />
                  <div>
                    <h3 className="text-[14px] font-semibold text-slate-100">
                      Síntesis Central del Orquestador
                    </h3>
                    <p className="text-[11.5px] text-slate-400">
                      Conclusión unificada combinando todas las aportaciones paralelas
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard.writeText(displayedSynthesis);
                      onStatusMessage('Síntesis copiada al portapapeles');
                    }}
                    className="btn-base py-1.5 text-[12px]"
                  >
                    <ClipboardCopy size={13} />
                    Copiar síntesis
                  </button>
                  <button
                    type="button"
                    onClick={handleSaveSynthesisToMemory}
                    className="btn-base py-1.5 text-[12px] text-sky-300"
                  >
                    <Brain size={13} />
                    Guardar en Memoria
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      onSendSynthesisToCodingAgent(
                        `Implementa de forma segura en el proyecto los acuerdos de esta síntesis multiagente:\n\n${displayedSynthesis.slice(0, 6000)}`
                      )
                    }
                    className="btn-base btn-primary py-1.5 text-[12px]"
                  >
                    <Wrench size={13} />
                    Enviar al Agente Programador
                  </button>
                  {!running && displayedRunId && hasExtractableCode && (
                    <>
                      <button
                        type="button"
                        disabled={applyingToLiveStudio}
                        onClick={() => handleApplyRunToLiveStudio(false)}
                        className="btn-base py-1.5 text-[12px] text-emerald-300"
                      >
                        <Code2 size={13} />
                        <span>
                          {applyingToLiveStudio
                            ? 'Aplicando...'
                            : 'Aplicar al proyecto'}
                        </span>
                      </button>
                      <button
                        type="button"
                        disabled={applyingToLiveStudio}
                        onClick={() => handleApplyRunToLiveStudio(true)}
                        className="btn-base py-1.5 text-[12px] text-emerald-200"
                      >
                        <ExternalLink size={13} />
                        <span>Aplicar y abrir Live Studio</span>
                      </button>
                    </>
                  )}
                  {!running &&
                    (effectiveEngineering?.validationSummary?.previewEntry ||
                      effectiveTouchedFiles.some((f) => /\.(html?|tsx|jsx|ts|js)$/i.test(f))) && (
                      <button
                        type="button"
                        disabled={inlinePreviewLoading}
                        onClick={() =>
                          inlinePreviewOpen && inlinePreviewUrl
                            ? setInlinePreviewOpen(false)
                            : loadInlineLivePreview()
                        }
                        className="btn-base py-1.5 text-[12px] text-cyan-300"
                      >
                        <Eye size={13} />
                        <span>
                          {inlinePreviewLoading
                            ? 'Cargando vista...'
                            : inlinePreviewOpen && inlinePreviewUrl
                              ? 'Ocultar vista previa'
                              : 'Vista previa en Chat Global'}
                        </span>
                      </button>
                    )}
                  {onOpenLiveStudio && (
                    <button
                      type="button"
                      onClick={() => onOpenLiveStudio(resolvedRunProjectPath)}
                      className="btn-base py-1.5 text-[12px] text-sky-300"
                    >
                      <ExternalLink size={13} />
                      <span>Abrir en Live Studio</span>
                    </button>
                  )}
                </div>
              </div>

              {effectiveEngineering?.validationSummary && (
                <div className="mb-3 flex flex-wrap items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] px-3 py-2 text-[11px]">
                  <span
                    className={`rounded border px-2 py-0.5 font-mono font-semibold ${
                      effectiveEngineering.validationSummary.ok
                        ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                        : 'border-amber-500/40 bg-amber-500/15 text-amber-200'
                    }`}
                  >
                    Validación: {effectiveEngineering.validationSummary.ok ? 'PASS' : 'HALLAZGOS'}
                  </span>
                  <span className="rounded border border-slate-700 px-2 py-0.5 font-mono text-slate-300">
                    Imports cruzados: {effectiveEngineering.validationSummary.crossModuleOk ? 'OK' : `${effectiveEngineering.validationSummary.crossModuleIssues} err`}
                  </span>
                  {effectiveEngineering.validationSummary.webglCheckedFiles > 0 && (
                    <span className="rounded border border-slate-700 px-2 py-0.5 font-mono text-slate-300">
                      WebGL/3D: {effectiveEngineering.validationSummary.webglOk ? 'OK' : 'ERR'} ({effectiveEngineering.validationSummary.webglCheckedFiles} arch.)
                    </span>
                  )}
                  {effectiveEngineering.validationSummary.esbuildOk !== null &&
                    effectiveEngineering.validationSummary.esbuildOk !== undefined && (
                      <span className="rounded border border-slate-700 px-2 py-0.5 font-mono text-slate-300">
                        esbuild: {effectiveEngineering.validationSummary.esbuildOk ? 'OK' : 'ERR'}
                      </span>
                    )}
                  {effectiveEngineering.validationSummary.testsExecuted && (
                    <span
                      className={`rounded border px-2 py-0.5 font-mono ${
                        effectiveEngineering.validationSummary.testsPassed
                          ? 'border-emerald-500/35 text-emerald-300'
                          : 'border-rose-500/35 text-rose-300'
                      }`}
                    >
                      Tests: {effectiveEngineering.validationSummary.testsPassed ? 'PASS' : 'FAIL'}
                    </span>
                  )}
                  {effectiveEngineering.validationSummary.typecheckExecuted && (
                    <span className="rounded border border-slate-700 px-2 py-0.5 font-mono text-slate-300">
                      Typecheck: {effectiveEngineering.validationSummary.typecheckPassed ? 'OK' : 'ERR'}
                    </span>
                  )}
                  {effectiveEngineering.validationSummary.buildExecuted && (
                    <span className="rounded border border-slate-700 px-2 py-0.5 font-mono text-slate-300">
                      Build: {effectiveEngineering.validationSummary.buildPassed ? 'OK' : 'ERR'}
                    </span>
                  )}
                  <span className="rounded border border-slate-700 px-2 py-0.5 font-mono text-slate-400">
                    Reparaciones: {effectiveEngineering.validationSummary.repairAttempts}
                  </span>
                  {(effectiveEngineering.usedCapabilityIds?.length || 0) > 0 && (
                    <span className="rounded border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 font-mono text-sky-200">
                      Capacidades: {effectiveEngineering.usedCapabilityIds!.join(', ')}
                    </span>
                  )}
                </div>
              )}

              {inlinePreviewOpen && (
                <div className="mb-4 overflow-hidden rounded-lg border border-cyan-500/35 bg-[#050811]">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-[#0a1020] px-3 py-2 text-[11.5px]">
                    <div className="flex items-center gap-2 font-mono text-cyan-200">
                      <Eye size={13} className="text-cyan-400" />
                      <span>Vista previa integrada en Chat Global</span>
                      {effectiveEngineering?.validationSummary?.previewEntry && (
                        <span className="text-slate-400">
                          ({effectiveEngineering.validationSummary.previewEntry})
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={inlinePreviewLoading}
                        onClick={() => loadInlineLivePreview()}
                        className="btn-base px-2 py-0.5 text-[11px]"
                      >
                        <RefreshCw size={11} />
                        Recargar
                      </button>
                      <button
                        type="button"
                        onClick={() => setInlinePreviewOpen(false)}
                        className="btn-base px-2 py-0.5 text-[11px] text-slate-400"
                      >
                        Cerrar
                      </button>
                    </div>
                  </div>
                  {inlinePreviewError && (
                    <div className="border-b border-rose-500/30 bg-rose-500/10 px-3 py-2 font-mono text-[11px] text-rose-200">
                      {inlinePreviewError}
                    </div>
                  )}
                  {inlinePreviewRuntimeErrors.length > 0 && (
                    <div className="max-h-24 overflow-y-auto border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 font-mono text-[11px] text-amber-200">
                      {inlinePreviewRuntimeErrors.map((e) => (
                        <div key={e.id}>
                          [{e.kind.toUpperCase()}] {e.message}
                          {e.detail ? ` (${e.detail})` : ''}
                        </div>
                      ))}
                    </div>
                  )}
                  {inlinePreviewUrl ? (
                    <iframe
                      title="Vista previa integrada MINATO"
                      src={inlinePreviewUrl}
                      sandbox="allow-scripts allow-forms allow-modals allow-popups"
                      className="h-[460px] w-full border-0 bg-white"
                    />
                  ) : (
                    <div className="flex h-40 items-center justify-center text-[12px] text-slate-400">
                      {inlinePreviewLoading
                        ? 'Preparando vista previa segura...'
                        : 'Sin documento HTML renderizable.'}
                    </div>
                  )}
                </div>
              )}

              {(liveTouchedFiles.length > 0 ||
                (displayedHistoryRun?.touchedFiles?.length || 0) > 0 ||
                liveRecoveryLog.length > 0 ||
                (displayedHistoryRun?.recoveryLog?.length || 0) > 0) && (
                <div className="mb-3 flex flex-wrap items-center gap-2 text-[11.5px]">
                  {Array.from(
                    new Set(
                      liveTouchedFiles.length > 0
                        ? liveTouchedFiles
                        : displayedHistoryRun?.touchedFiles || []
                    )
                  ).map((file) => (
                    <span
                      key={file}
                      className="rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-mono text-emerald-300"
                    >
                      {`Modificado: ${file}`}
                    </span>
                  ))}
                  {(liveRecoveryLog.length > 0
                    ? liveRecoveryLog
                    : displayedHistoryRun?.recoveryLog || []
                  ).map((rec, idx) => (
                    <span
                      key={`${rec.id}-${idx}`}
                      className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-amber-200"
                    >
                      {`Recuperado: ${rec.fromProvider} → ${rec.toProvider} (${rec.errorCategory})`}
                    </span>
                  ))}
                </div>
              )}

              {liveContradictions.length > 0 && (
                <div className="mb-4 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-[12px] text-amber-200">
                  <div className="mb-1 flex items-center gap-1.5 font-semibold">
                    <AlertTriangle size={13} />
                    Puntos de atención detectados
                  </div>
                  <ul className="list-inside list-disc space-y-0.5">
                    {liveContradictions.map((c, idx) => (
                      <li key={idx}>{c}</li>
                    ))}
                  </ul>
                </div>
              )}

              <MarkdownView content={displayedSynthesis} />
            </section>
          )}

          {/* D. CONSUMO Y RECURSOS DE IA */}
          <UsageResourcesPanel
            usage={usageSnapshot}
            loading={loadingUsage}
            onRefresh={refreshUsageSnapshot}
          />
        </div>
      </div>
    </div>
  );
}
