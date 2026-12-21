import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowUp,
  Bot,
  CheckCircle2,
  CircleSlash,
  Cpu,
  ExternalLink,
  FileCheck2,
  FolderKanban,
  Globe,
  History,
  LayoutDashboard,
  Loader2,
  Monitor,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  Workflow,
  Wrench,
  XCircle,
} from 'lucide-react';
import { apiFetch, readJsonResponse } from '../utils/http';
import {
  AutonomousReceiptPanel,
  type ExecutionReceiptView,
} from './AutonomousReceiptPanel';
import {
  AutonomousApprovalPanel,
  type ApprovalDetailRecord,
} from './AutonomousApprovalPanel';

type SubTab =
  | 'dashboard'
  | 'approvals'
  | 'computer-use'
  | 'browser'
  | 'workflows'
  | 'tools'
  | 'logs';

type ResourceProfile = 'LIGHT' | 'BALANCED' | 'ADVANCED';

interface DashboardSnapshot {
  resourceProfile: ResourceProfile;
  limits: {
    profile: ResourceProfile;
    maxConcurrentTasks: number;
    maxConcurrentBrowserTabs: number;
    defaultTimeoutMs: number;
    maxStepRetries: number;
    allowParallelSubtasks: boolean;
    description: string;
  };
  tasks: {
    active: number;
    completed: number;
    failed: number;
    waitingApproval: number;
    partiallyCompleted: number;
    cancelled: number;
    total: number;
  };
  pendingApprovals: number;
  engines: {
    computerUse: {
      status: 'ready' | 'partial' | 'unavailable';
      sessionType: string;
      isWayland: boolean;
      summary: string;
    };
    browser: {
      status: 'ready';
      httpDomAvailable: boolean;
      localBrowsersCount: number;
      cdpConnected: boolean;
      firefoxWebDriverConnected: boolean;
      activeTabs: number;
    };
    workflow: {
      savedCount: number;
      scheduledActive: number;
      recoveredOverdueCount: number;
    };
    mcp: {
      serversTotal: number;
      serversConnected: number;
      toolsDiscovered: number;
    };
    memory: {
      totalEntries: number;
      verifiedSolutions: number;
    };
    acp: {
      agentsBridged: number;
      protocol: string;
      standardAcpCompliant: boolean;
    };
    skills: {
      availableCount: number;
    };
  };
  activeTaskIds: string[];
  recentActivity: Array<{
    id: string;
    engine: string;
    agentName: string;
    action: string;
    toolName?: string;
    status: string;
    durationMs: number;
    detail: string;
    evidenceCount: number;
    timestamp: string;
  }>;
}

type ApprovalItem = ApprovalDetailRecord;

interface DesktopProbe {
  platform: string;
  sessionType: string;
  desktop: string;
  isKdePlasma: boolean;
  isWayland: boolean;
  hasDisplaySession: boolean;
  displayGeometry?: {
    monitors: Array<{
      id: string;
      primary: boolean;
      width: number;
      height: number;
      x: number;
      y: number;
      scale: number;
    }>;
    logicalWidth: number;
    logicalHeight: number;
    physicalWidth: number;
    physicalHeight: number;
    scaleFactor: number;
    source: string;
  };
  capabilities: Record<string, boolean>;
  tools: Array<{
    name: string;
    available: boolean;
    path?: string;
    purpose: string;
    waylandCompatible: boolean;
    note?: string;
  }>;
  detectedBrowsers: Array<{ name: string; path: string; primary: boolean }>;
  requirements: string[];
  fallbackGuidance: string[];
}

interface LinuxWorkerStatus {
  stage: string;
  detected: boolean;
  available: boolean;
  connected: boolean;
  executable: boolean;
  verified: boolean;
  isRealBinaryVerified?: boolean;
  protocolTestOnly?: boolean;
  binaryPath?: string;
  version?: string;
  toolsCount: number;
  lastError?: string;
  checkedAt?: string;
}

interface BrowserTab {
  id: string;
  title: string;
  url: string;
  engine: string;
  status: string;
  scrollOffset?: number;
  summary?: string;
  headings: string[];
  linksCount: number;
  formsCount: number;
  tablesCount: number;
  extractedTextPreview: string;
  lastError?: string;
}

interface BrowserStatus {
  httpDomEngine: { available: boolean; description: string };
  localBrowsers: Array<{
    name: string;
    binary: string;
    available: boolean;
    path?: string;
    recommended: boolean;
    note: string;
  }>;
  cdpEndpoint: {
    configured: boolean;
    connected: boolean;
    url?: string;
    browserVersion?: string;
    remoteTabsCount?: number;
    error?: string;
  };
  firefoxWebDriver: {
    configured: boolean;
    connected: boolean;
    url?: string;
    sessionId?: string;
    ready?: boolean;
    error?: string;
  };
  interactiveCapabilities: {
    realBrowserSession: boolean;
    click: boolean;
    type: boolean;
    scroll: boolean;
    forms: boolean;
    tabs: boolean;
    screenshot: boolean;
    waitForElement: boolean;
  };
  activeTabCount: number;
  maxTabs: number;
}

interface WorkflowDef {
  id: string;
  name: string;
  description: string;
  category: string;
  steps: Array<{
    id: string;
    label: string;
    kind: string;
    params: Record<string, unknown>;
  }>;
  scheduleEnabled?: boolean;
  scheduleIntervalMinutes?: number | null;
  nextRunAt?: string | null;
  runCount: number;
  lastStatus?: string;
  lastRunAt?: string;
}

interface WorkflowRun {
  id: string;
  workflowName: string;
  status: string;
  durationMs: number;
  startedAt: string;
  pendingApprovalId?: string;
  checkpoint?: {
    nextStepIndex: number;
    completedStepIds: string[];
    savedAt: string;
  };
  stepResults: Array<{
    stepId: string;
    label: string;
    status: string;
    output?: string;
    error?: string;
    durationMs: number;
  }>;
}

interface SchedulerStatus {
  scheduledActive: number;
  recoveredOverdueCount: number;
  overdueWorkflowIds: string[];
  schedules: Array<{
    id: string;
    name: string;
    intervalMinutes: number;
    nextRunAt: string | null;
    overdue: boolean;
  }>;
}

interface OrganizeProposal {
  id: string;
  projectPath: string;
  totalFilesScanned: number;
  categories: Record<string, number>;
  moves: Array<{
    sourceRelPath: string;
    targetRelPath: string;
    category: string;
    reason: string;
  }>;
}

interface TaskRecord {
  id: string;
  goal: string;
  engine: string;
  agentName: string;
  status: string;
  verified: boolean;
  durationMs: number;
  resultSummary?: string;
  errors: string[];
  evidences: Array<{
    id: string;
    type: string;
    label: string;
    verified: boolean;
    detail: string;
  }>;
  createdAt: string;
}

interface ActivityEntry {
  id: string;
  engine: string;
  agentName: string;
  action: string;
  toolName?: string;
  status: string;
  durationMs: number;
  detail: string;
  evidenceCount: number;
  timestamp: string;
}

interface ToolReadinessEntry {
  id: string;
  readinessState: string;
  available: boolean;
  executable: boolean;
  reason?: string;
  costTier?: 'low' | 'medium' | 'high';
  successRate?: number;
  checkedAt: string;
}

interface SelectedToolResult {
  tool: {
    id: string;
    name: string;
    engine: string;
    riskLevel: string;
    readinessState?: string;
    costTier?: string;
    description: string;
  };
  score: number;
  reasons: string[];
}

interface BlockedToolView {
  id: string;
  name: string;
  riskLevel: string;
  permissions: string[];
  reason: string;
}

interface IntentPreviewAnalysis {
  requiresAutonomousControl: boolean;
  engines: string[];
  suggestedWorkflowKind?: string;
  intentClassification?: 'READ' | 'MUTATION' | 'SENSITIVE' | 'CONVERSATIONAL';
  riskLevel: 'LOW' | 'CONTROLLED' | 'SENSITIVE';
  permissionCategory?: string;
  isReadOnly?: boolean;
  explicitWriteForbidden?: boolean;
  safeToExecute?: boolean;
  requiresApproval: boolean;
  recommendedRoles: string[];
  selectedAgentIds: string[];
  selectedSkillIds: string[];
  selectedTools?: Array<{
    id: string;
    name: string;
    engine: string;
    riskLevel: string;
    permissions: string[];
    readinessState: string;
    score: number;
    reasons: string[];
  }>;
  blockedTools?: BlockedToolView[];
  extractedUrls: string[];
  complexity: 'simple' | 'moderate' | 'complex';
  rationale: string;
}

interface SkillExecutionView {
  executionId: string;
  skillId: string;
  name: string;
  state: string;
  verifiedUsed: boolean;
  evidences?: Array<{ id: string; label: string; detail: string }>;
  relatedOperations?: string[];
  unavailableTools?: string[];
  blockedReason?: string;
  failureReason?: string;
}

interface SkillLifecycleRun {
  runId?: string;
  timestamp?: string;
  records?: SkillExecutionView[];
}

interface MultiAgentSubtaskView {
  subtaskId: string;
  waveIndex: number;
  agentId: string;
  agentName: string;
  role: string;
  status: string;
  executionMode?: string;
  providerUsed?: string;
  modelUsed?: string;
  toolUsed?: string;
  retryCount?: number;
  blockedReason?: string;
  error?: string;
  durationMs: number;
  phaseTrace?: Array<{ phase: string; detail: string; timestamp: string }>;
}

interface UniversalExecutionResult {
  ok: boolean;
  taskId: string;
  runId: string;
  status: string;
  executionMode?: string;
  simulated?: boolean;
  summary: string;
  verified: boolean;
  durationMs: number;
  pendingApprovalId?: string;
  artifactsCreated: string[];
  recoveryHints?: string[];
  repairAttempts?: Array<{
    attempt: number;
    error: string;
    classification: string;
    repairAction: string;
    retestPassed: boolean;
    timestamp: string;
  }>;
  browserVerificationStages?: Array<{ url: string; stage: string }>;
  selectedAgents: Array<{ id: string; name: string; role: string }>;
  selectedSkills: Array<{ id: string; name: string }>;
  selectedToolDetails?: Array<{
    id: string;
    name: string;
    engine: string;
    riskLevel: string;
    permissions: string[];
    readinessState: string;
    score: number;
    reasons: string[];
  }>;
  blockedTools?: BlockedToolView[];
  toolDispatches?: Array<{
    dispatchId: string;
    toolId: string;
    status: string;
    durationMs: number;
    error?: string;
    evidences: Array<{ id: string; label: string; detail: string }>;
  }>;
  skillExecutions?: SkillExecutionView[];
  multiAgentReport?: {
    runId: string;
    executionMode?: string;
    simulated?: boolean;
    totalAgentsSelected: number;
    totalSubtasks: number;
    completedSubtasks: number;
    failedSubtasks: number;
    blockedSubtasks?: number;
    wavesCount: number;
    cycleDetected?: boolean;
    conflictsDetected: string[];
    acpEnvelopesCount: number;
    consolidatedSummary: string;
    subtaskResults: MultiAgentSubtaskView[];
  };
  receipt?: ExecutionReceiptView;
  receiptHash?: string;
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
}

interface LiveSseEventItem {
  eventId: string;
  type: string;
  timestamp: string;
  summary: string;
}

interface ProviderStatusInfo {
  availableProviders: string[];
  freeModeOnly: boolean;
}

interface ExternalRepoAuditEntry {
  name: string;
  license: string;
  presentInWorkspace: boolean;
  status: string;
  auditStatus?: 'NOT_AVAILABLE' | 'AUDITED';
  zipFile?: string;
  fileCount?: number;
  stack?: string;
  url?: string;
  hardwareFit: string;
  compatibility: string;
  risks: string;
  decision: string;
  integrationProposal?: string;
}

interface AcpCompatibilityReport {
  protocolId: string;
  standardAcpCompliant: boolean;
  externalWireDaemon: boolean;
  transport: string;
  note: string;
  capabilities: string[];
  agentsBridged: number;
}

interface AutonomousControlTabProps {
  activeProjectPath?: string;
  onStatusMessage?: (msg: string) => void;
}

function statusPillClasses(status: string): string {
  const s = status.toUpperCase();
  if (
    s === 'COMPLETED' ||
    s === 'READY' ||
    s === 'CONNECTED' ||
    s === 'APPROVED' ||
    s === 'VERIFIED' ||
    s === 'EXECUTED'
  ) {
    return 'bg-emerald-500/15 text-emerald-200 border-emerald-400/35';
  }
  if (
    s === 'WAITING_APPROVAL' ||
    s === 'PARTIAL' ||
    s === 'PARTIALLY_COMPLETED' ||
    s === 'RUNNING' ||
    s === 'PENDING' ||
    s === 'AVAILABLE' ||
    s === 'INJECTED' ||
    s === 'SKIPPED'
  ) {
    return 'bg-amber-500/15 text-amber-200 border-amber-400/35';
  }
  if (
    s === 'FAILED' ||
    s === 'ERROR' ||
    s === 'REJECTED' ||
    s === 'BLOCKED' ||
    s === 'UNAVAILABLE'
  ) {
    return 'bg-rose-500/15 text-rose-200 border-rose-400/35';
  }
  return 'bg-slate-500/15 text-slate-300 border-slate-400/30';
}

function summarizeSsePayload(type: string, payload: Record<string, unknown> | undefined): string {
  if (!payload) return type;
  const parts: string[] = [];
  if (typeof payload.engine === 'string') parts.push(payload.engine);
  if (typeof payload.action === 'string') parts.push(payload.action);
  if (typeof payload.status === 'string') parts.push(payload.status);
  if (typeof payload.detail === 'string') parts.push(payload.detail);
  if (typeof payload.goal === 'string') parts.push(payload.goal);
  if (typeof payload.title === 'string') parts.push(payload.title);
  return parts.length > 0 ? parts.join(' · ').slice(0, 140) : type;
}

export function AutonomousControlTab({
  activeProjectPath,
  onStatusMessage,
}: AutonomousControlTabProps) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const receiptSectionRef = useRef<HTMLDivElement | null>(null);
  const approvalSectionRef = useRef<HTMLDivElement | null>(null);
  const taskHistorySectionRef = useRef<HTMLDivElement | null>(null);
  const sseRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [subTab, setSubTab] = useState<SubTab>('dashboard');
  const [showScrollTop, setShowScrollTop] = useState(false);
  const [loading, setLoading] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [approvals, setApprovals] = useState<ApprovalItem[]>([]);
  const [selectedApproval, setSelectedApproval] = useState<ApprovalDetailRecord | null>(null);
  const [approvalLoadingId, setApprovalLoadingId] = useState<string | null>(null);
  const [resolvingApprovalId, setResolvingApprovalId] = useState<string | null>(null);
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const [approvalFilter, setApprovalFilter] = useState<'pending' | 'approved' | 'rejected' | 'expired' | 'all'>('pending');
  const [repoAudit, setRepoAudit] = useState<ExternalRepoAuditEntry[]>([]);
  const [providerStatus, setProviderStatus] = useState<ProviderStatusInfo | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [sseEventsCount, setSseEventsCount] = useState(0);
  const [liveEvents, setLiveEvents] = useState<LiveSseEventItem[]>([]);

  const [universalInstruction, setUniversalInstruction] = useState('');
  const [universalWriteReport, setUniversalWriteReport] = useState(false);
  const [universalResult, setUniversalResult] = useState<UniversalExecutionResult | null>(null);

  // Automatic backend plan preview (intent-preview + contextual tool select)
  const [previewLoading, setPreviewLoading] = useState(false);
  const [intentPreview, setIntentPreview] = useState<IntentPreviewAnalysis | null>(null);
  const [contextualTools, setContextualTools] = useState<SelectedToolResult[]>([]);
  const [blockedContextualTools, setBlockedContextualTools] = useState<BlockedToolView[]>([]);

  // Real Execution Receipt 3.0 inspector
  const [activeReceipt, setActiveReceipt] = useState<ExecutionReceiptView | null>(null);
  const [receiptLoadingId, setReceiptLoadingId] = useState<string | null>(null);

  // Tool Readiness Matrix (Dispatcher 3.0)
  const [toolReadiness, setToolReadiness] = useState<ToolReadinessEntry[]>([]);
  const [skillLifecycleRuns, setSkillLifecycleRuns] = useState<SkillLifecycleRun[]>([]);
  const [toolSelectQuery, setToolSelectQuery] = useState('');
  const [toolSelectResults, setToolSelectResults] = useState<SelectedToolResult[]>([]);
  const [toolSelectLoading, setToolSelectLoading] = useState(false);

  // Computer Use & Linux Worker
  const [desktopProbe, setDesktopProbe] = useState<DesktopProbe | null>(null);
  const [linuxWorker, setLinuxWorker] = useState<LinuxWorkerStatus | null>(null);
  const [desktopResult, setDesktopResult] = useState<string | null>(null);
  const [ptrX, setPtrX] = useState('400');
  const [ptrY, setPtrY] = useState('300');
  const [dragToX, setDragToX] = useState('650');
  const [dragToY, setDragToY] = useState('300');
  const [coordSpace, setCoordSpace] = useState<'logical' | 'physical'>('logical');
  const [verifyVisual, setVerifyVisual] = useState(false);
  const [scrollDir, setScrollDir] = useState<'up' | 'down' | 'left' | 'right'>('down');
  const [scrollAmount, setScrollAmount] = useState('3');

  // Browser Automation
  const [browserStatus, setBrowserStatus] = useState<BrowserStatus | null>(null);
  const [browserTabs, setBrowserTabs] = useState<BrowserTab[]>([]);
  const [browserUrl, setBrowserUrl] = useState('https://example.com');
  const [cdpEndpointInput, setCdpEndpointInput] = useState('http://127.0.0.1:9222');
  const [wdEndpointInput, setWdEndpointInput] = useState('http://127.0.0.1:4444');
  const [selectedTabId, setSelectedTabId] = useState<string>('');
  const [actionSelector, setActionSelector] = useState('');
  const [actionText, setActionText] = useState('');
  const [browserActionResult, setBrowserActionResult] = useState<string | null>(null);
  const [researchQuery, setResearchQuery] = useState('');
  const [researchReport, setResearchReport] = useState<string | null>(null);

  // Workflows
  const [workflows, setWorkflows] = useState<WorkflowDef[]>([]);
  const [workflowRuns, setWorkflowRuns] = useState<WorkflowRun[]>([]);
  const [schedulerStatus, setSchedulerStatus] = useState<SchedulerStatus | null>(null);
  const [recording, setRecording] = useState<{
    recording: boolean;
    name?: string;
    stepCount: number;
  }>({ recording: false, stepCount: 0 });
  const [newWfName, setNewWfName] = useState('');
  const [newWfUrl, setNewWfUrl] = useState('https://example.com');
  const [orgPath, setOrgPath] = useState(activeProjectPath || '.');
  const [orgProposal, setOrgProposal] = useState<{
    proposal: OrganizeProposal;
    approvalId: string;
  } | null>(null);

  // Tool Registry
  const [toolsData, setToolsData] = useState<{
    mcpServers: Array<{
      id: string;
      name: string;
      endpointUrl: string;
      status: string;
      tools: Array<{ name: string; description?: string; readOnly: boolean }>;
    }>;
    capabilities: Array<{
      id: string;
      name: string;
      category: string;
      origin: string;
      verified: boolean;
      description: string;
    }>;
    acpAgents: Array<{
      id: string;
      name: string;
      role: string;
      domain: string;
      autonomousEngines: string[];
    }>;
    acpCompatibility?: AcpCompatibilityReport;
    skills?: Array<{ id: string; name: string; category?: string; description: string }>;
  } | null>(null);
  const [customToolName, setCustomToolName] = useState('');
  const [customToolDesc, setCustomToolDesc] = useState('');

  // Activity Logs & Task History
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [taskStatusFilter, setTaskStatusFilter] = useState<
    'all' | 'active' | 'completed' | 'partial' | 'failed' | 'cancelled'
  >('all');
  const [activityLogs, setActivityLogs] = useState<ActivityEntry[]>([]);
  const [logEngineFilter, setLogEngineFilter] = useState('');
  const [logStatusFilter, setLogStatusFilter] = useState('');
  const [logQueryFilter, setLogQueryFilter] = useState('');

  // Aggregated MINATO 4.6.0 real execution stats
  const [v46Stats, setV46Stats] = useState<{
    dispatchesCount: number;
    toolsReadyCount: number;
    toolsUnavailableCount: number;
    multiAgentRunsCount: number;
    simulatedRunsCount: number;
    skillRunsCount: number;
    skillsVerifiedCount: number;
    workerStage: string;
    workerDetected: boolean;
    workerRealBinaryVerified: boolean;
  } | null>(null);

  const loadDashboard = useCallback(async () => {
    const [
      dRes,
      aRes,
      rRes,
      exRes,
      maRes,
      skRes,
      wkRes,
      trRes,
      tRes,
      stRes,
    ] = await Promise.allSettled([
      apiFetch('/api/autonomous/dashboard'),
      apiFetch('/api/autonomous/approvals'),
      apiFetch('/api/autonomous/audit/repos'),
      apiFetch('/api/autonomous/tools/executions?limit=100'),
      apiFetch('/api/autonomous/multiagent/runs?limit=50'),
      apiFetch('/api/autonomous/skills/lifecycle?limit=50'),
      apiFetch('/api/autonomous/computer-use/worker-status'),
      apiFetch('/api/autonomous/tools/readiness'),
      apiFetch('/api/autonomous/tasks?limit=30'),
      apiFetch('/api/status'),
    ]);

    if (dRes.status === 'fulfilled') {
      const dJson = await readJsonResponse<{ snapshot: DashboardSnapshot }>(dRes.value);
      setSnapshot(dJson.snapshot);
    } else {
      throw dRes.reason;
    }

    if (aRes.status === 'fulfilled') {
      try {
        const aJson = await readJsonResponse<{ approvals: ApprovalItem[] }>(aRes.value);
        const list = aJson.approvals || [];
        setApprovals(list);
        setSelectedApproval((prev) => {
          if (!prev) return null;
          const updated = list.find((a) => a.id === prev.id);
          return updated ? { ...prev, ...updated } : prev;
        });
      } catch (err) {
        setApprovalError(
          err instanceof Error
            ? `No se pudieron cargar aprobaciones: ${err.message}`
            : 'No se pudieron cargar las aprobaciones pendientes.'
        );
      }
    } else {
      setApprovalError('No se pudo conectar con /api/autonomous/approvals.');
    }

    if (rRes.status === 'fulfilled') {
      try {
        const rJson = await readJsonResponse<{ repos: ExternalRepoAuditEntry[] }>(rRes.value);
        setRepoAudit(rJson.repos || []);
      } catch {
        // keep prior repos
      }
    }

    if (tRes.status === 'fulfilled') {
      try {
        const tJson = await readJsonResponse<{ tasks: TaskRecord[] }>(tRes.value);
        setTasks(tJson.tasks || []);
      } catch {
        // optional
      }
    }

    if (stRes.status === 'fulfilled') {
      try {
        const stJson = await readJsonResponse<{
          availableProviders?: string[];
          freeModeOnly?: boolean;
        }>(stRes.value);
        setProviderStatus({
          availableProviders: Array.isArray(stJson.availableProviders)
            ? stJson.availableProviders
            : [],
          freeModeOnly: Boolean(stJson.freeModeOnly),
        });
      } catch {
        // optional
      }
    }

    // Real 4.6.0 engine telemetry (no mock fallbacks)
    let dispatchesCount = 0;
    let multiAgentRunsCount = 0;
    let simulatedRunsCount = 0;
    let skillRuns: SkillLifecycleRun[] = [];
    let readinessList: ToolReadinessEntry[] = [];
    let workerInfo: LinuxWorkerStatus | null = null;

    if (exRes.status === 'fulfilled') {
      try {
        const exJson = await readJsonResponse<{ executions?: unknown[] }>(exRes.value);
        dispatchesCount = Array.isArray(exJson.executions) ? exJson.executions.length : 0;
      } catch {
        // ignore
      }
    }
    if (maRes.status === 'fulfilled') {
      try {
        const maJson = await readJsonResponse<{
          runs?: Array<{ simulated?: boolean }>;
        }>(maRes.value);
        const maRuns = Array.isArray(maJson.runs) ? maJson.runs : [];
        multiAgentRunsCount = maRuns.length;
        simulatedRunsCount = maRuns.filter((r) => r.simulated).length;
      } catch {
        // ignore
      }
    }
    if (skRes.status === 'fulfilled') {
      try {
        const skJson = await readJsonResponse<{ runs?: SkillLifecycleRun[] }>(skRes.value);
        skillRuns = Array.isArray(skJson.runs) ? skJson.runs : [];
        setSkillLifecycleRuns(skillRuns);
      } catch {
        // ignore
      }
    }
    if (trRes.status === 'fulfilled') {
      try {
        const trJson = await readJsonResponse<{ tools?: ToolReadinessEntry[] }>(trRes.value);
        readinessList = Array.isArray(trJson.tools) ? trJson.tools : [];
        setToolReadiness(readinessList);
      } catch {
        // ignore
      }
    }
    if (wkRes.status === 'fulfilled') {
      try {
        const wkJson = await readJsonResponse<{ worker?: LinuxWorkerStatus }>(wkRes.value);
        workerInfo = wkJson.worker || null;
        if (workerInfo) setLinuxWorker(workerInfo);
      } catch {
        // ignore
      }
    }

    const readyTools = readinessList.filter((t) => t.readinessState === 'READY').length;
    const unavailableTools = readinessList.filter(
      (t) => t.readinessState === 'UNAVAILABLE' || t.readinessState === 'BLOCKED'
    ).length;
    const skillsVerifiedCount = skillRuns.reduce(
      (acc, run) =>
        acc + (Array.isArray(run.records) ? run.records.filter((r) => r.verifiedUsed).length : 0),
      0
    );

    setV46Stats({
      dispatchesCount,
      toolsReadyCount: readyTools,
      toolsUnavailableCount: unavailableTools,
      multiAgentRunsCount,
      simulatedRunsCount,
      skillRunsCount: skillRuns.length,
      skillsVerifiedCount,
      workerStage: workerInfo?.stage || 'NOT_DETECTED',
      workerDetected: Boolean(workerInfo?.detected),
      workerRealBinaryVerified: Boolean(workerInfo?.isRealBinaryVerified),
    });
  }, []);

  const loadComputerUse = useCallback(async (force = false) => {
    const [res, wkRes] = await Promise.allSettled([
      apiFetch(`/api/autonomous/computer-use/probe${force ? '?force=1' : ''}`),
      apiFetch('/api/autonomous/computer-use/worker-status'),
    ]);
    if (res.status === 'fulfilled') {
      const json = await readJsonResponse<{ report: DesktopProbe }>(res.value);
      setDesktopProbe(json.report);
    } else {
      throw res.reason;
    }
    if (wkRes.status === 'fulfilled') {
      try {
        const wkJson = await readJsonResponse<{ worker?: LinuxWorkerStatus }>(wkRes.value);
        if (wkJson.worker) setLinuxWorker(wkJson.worker);
      } catch {
        // optional
      }
    }
  }, []);

  const loadBrowser = useCallback(async () => {
    const res = await apiFetch('/api/autonomous/browser/status');
    const json = await readJsonResponse<{ status: BrowserStatus; tabs: BrowserTab[] }>(res);
    setBrowserStatus(json.status);
    const nextTabs = json.tabs || [];
    setBrowserTabs(nextTabs);
    if (json.status.cdpEndpoint.url) setCdpEndpointInput(json.status.cdpEndpoint.url);
    if (json.status.firefoxWebDriver.url) setWdEndpointInput(json.status.firefoxWebDriver.url);
    setSelectedTabId((prev) =>
      prev && nextTabs.some((t) => t.id === prev) ? prev : nextTabs[0]?.id || ''
    );
  }, []);

  const loadWorkflows = useCallback(async () => {
    const [res, sRes] = await Promise.all([
      apiFetch('/api/autonomous/workflows'),
      apiFetch('/api/autonomous/workflows/scheduler'),
    ]);
    const json = await readJsonResponse<{
      workflows: WorkflowDef[];
      runs: WorkflowRun[];
      recording: { recording: boolean; name?: string; stepCount: number };
    }>(res);
    const sJson = await readJsonResponse<{ scheduler: SchedulerStatus }>(sRes);
    setWorkflows(json.workflows || []);
    setWorkflowRuns(json.runs || []);
    setRecording(json.recording || { recording: false, stepCount: 0 });
    setSchedulerStatus(sJson.scheduler || null);
  }, []);

  const loadTools = useCallback(async () => {
    const [res, trRes, skRes] = await Promise.allSettled([
      apiFetch('/api/autonomous/tools'),
      apiFetch('/api/autonomous/tools/readiness'),
      apiFetch('/api/autonomous/skills/lifecycle?limit=25'),
    ]);
    if (res.status === 'fulfilled') {
      const json = await readJsonResponse<{
        mcpServers: Array<{
          id: string;
          name: string;
          endpointUrl: string;
          status: string;
          tools: Array<{ name: string; description?: string; readOnly: boolean }>;
        }>;
        capabilities: Array<{
          id: string;
          name: string;
          category: string;
          origin: string;
          verified: boolean;
          description: string;
        }>;
        acpAgents: Array<{
          id: string;
          name: string;
          role: string;
          domain: string;
          autonomousEngines: string[];
        }>;
        acpCompatibility?: AcpCompatibilityReport;
        skills?: Array<{ id: string; name: string; category?: string; description: string }>;
      }>(res.value);
      setToolsData(json);
    } else {
      throw res.reason;
    }
    if (trRes.status === 'fulfilled') {
      try {
        const trJson = await readJsonResponse<{ tools?: ToolReadinessEntry[] }>(trRes.value);
        setToolReadiness(Array.isArray(trJson.tools) ? trJson.tools : []);
      } catch {
        // optional
      }
    }
    if (skRes.status === 'fulfilled') {
      try {
        const skJson = await readJsonResponse<{ runs?: SkillLifecycleRun[] }>(skRes.value);
        setSkillLifecycleRuns(Array.isArray(skJson.runs) ? skJson.runs : []);
      } catch {
        // optional
      }
    }
  }, []);

  const loadTasks = useCallback(
    async (opts?: { engine?: string; status?: string; q?: string }) => {
      const params = new URLSearchParams({ limit: '80' });
      const eng = opts?.engine ?? logEngineFilter;
      const st = opts?.status ?? logStatusFilter;
      const q = opts?.q ?? logQueryFilter;
      if (eng) params.set('engine', eng);
      if (st) params.set('status', st);
      if (q.trim()) params.set('q', q.trim());
      const [tRes, aRes] = await Promise.all([
        apiFetch('/api/autonomous/tasks?limit=200'),
        apiFetch(`/api/autonomous/activity?${params.toString()}`),
      ]);
      const tJson = await readJsonResponse<{ tasks: TaskRecord[] }>(tRes);
      const aJson = await readJsonResponse<{ activity: ActivityEntry[] }>(aRes);
      setTasks(tJson.tasks || []);
      setActivityLogs(aJson.activity || []);
    },
    [logEngineFilter, logStatusFilter, logQueryFilter]
  );

  const refreshActiveTab = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      await loadDashboard();
      if (subTab === 'computer-use') await loadComputerUse(false);
      else if (subTab === 'browser') await loadBrowser();
      else if (subTab === 'workflows') await loadWorkflows();
      else if (subTab === 'tools') await loadTools();
      else if (subTab === 'logs') await loadTasks();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [subTab, loadDashboard, loadComputerUse, loadBrowser, loadWorkflows, loadTools, loadTasks]);

  useEffect(() => {
    void refreshActiveTab();
  }, [refreshActiveTab]);

  useEffect(() => {
    if (activeProjectPath) setOrgPath(activeProjectPath);
  }, [activeProjectPath]);

  // Reset scroll to top smoothly when switching sub-tabs
  useEffect(() => {
    scrollContainerRef.current?.scrollTo({ top: 0, behavior: 'auto' });
    setShowScrollTop(false);
  }, [subTab]);

  // Debounced auto-preview of backend plan (agents + skills + contextual READY tools)
  useEffect(() => {
    const trimmed = universalInstruction.trim();
    if (trimmed.length < 3) {
      setIntentPreview(null);
      setContextualTools([]);
      setBlockedContextualTools([]);
      setPreviewLoading(false);
      return;
    }

    let cancelled = false;
    const timer = setTimeout(async () => {
      setPreviewLoading(true);
      try {
        const intentRes = await apiFetch('/api/autonomous/intent-preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ instruction: trimmed }),
        });
        const intentJson = await readJsonResponse<{ analysis?: IntentPreviewAnalysis }>(intentRes);
        if (cancelled) return;
        const analysis = intentJson.analysis || null;
        setIntentPreview(analysis);

        const selRes = await apiFetch('/api/autonomous/tools/select', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            intent: trimmed,
            engines: analysis?.engines,
            maxTools: 6,
            includeUnavailable: false,
            readOnly: analysis?.isReadOnly === true,
          }),
        });
        const selJson = await readJsonResponse<{
          selected?: SelectedToolResult[];
          blockedTools?: BlockedToolView[];
        }>(selRes);
        if (cancelled) return;
        setContextualTools(Array.isArray(selJson.selected) ? selJson.selected : []);
        const blocked = Array.isArray(selJson.blockedTools)
          ? selJson.blockedTools
          : Array.isArray(analysis?.blockedTools)
            ? analysis.blockedTools
            : [];
        setBlockedContextualTools(blocked);
      } catch {
        // Leave preview silent if user is typing rapidly or offline
      } finally {
        if (!cancelled) setPreviewLoading(false);
      }
    }, 350);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [universalInstruction]);

  // Authenticated SSE stream using apiFetch with coalesced refresh & live event buffer
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const seenIds = new Set<string>();
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const scheduleRefresh = () => {
      if (sseRefreshTimerRef.current) return;
      sseRefreshTimerRef.current = setTimeout(() => {
        sseRefreshTimerRef.current = null;
        if (active) {
          void loadDashboard().catch(() => {});
        }
      }, 350);
    };

    const connect = async () => {
      try {
        const res = await apiFetch('/api/autonomous/events', {
          signal: controller.signal,
          headers: { Accept: 'text/event-stream' },
        });
        if (!res.ok || !res.body || !active) {
          setSseConnected(false);
          return;
        }
        setSseConnected(true);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (active) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const blocks = buffer.split('\n\n');
          buffer = blocks.pop() || '';
          for (const block of blocks) {
            const dataLine = block.split('\n').find((l) => l.startsWith('data:'));
            if (!dataLine) continue;
            try {
              const ev = JSON.parse(dataLine.slice(5).trim()) as {
                eventId?: string;
                type?: string;
                timestamp?: string;
                payload?: Record<string, unknown>;
              };
              if (ev.eventId && seenIds.has(ev.eventId)) continue;
              if (ev.eventId) {
                seenIds.add(ev.eventId);
                if (seenIds.size > 250) {
                  const first = seenIds.values().next().value;
                  if (first) seenIds.delete(first);
                }
              }
              if (ev.type && ev.type !== 'heartbeat') {
                setSseEventsCount((c) => c + 1);
                setLiveEvents((prev) => [
                  {
                    eventId: ev.eventId || `${ev.type}-${Date.now()}`,
                    type: ev.type || 'event',
                    timestamp: ev.timestamp || new Date().toISOString(),
                    summary: summarizeSsePayload(ev.type || 'event', ev.payload),
                  },
                  ...prev,
                ].slice(0, 15));
                scheduleRefresh();
              }
            } catch {
              // ignore malformed SSE chunk
            }
          }
        }
      } catch {
        // aborted or disconnected
      } finally {
        if (active) {
          setSseConnected(false);
          reconnectTimer = setTimeout(() => {
            if (active) void connect();
          }, 4000);
        }
      }
    };

    void connect();
    return () => {
      active = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (sseRefreshTimerRef.current) {
        clearTimeout(sseRefreshTimerRef.current);
        sseRefreshTimerRef.current = null;
      }
      controller.abort();
    };
  }, [loadDashboard]);

  // Gentle fallback polling ONLY while SSE stream is disconnected
  useEffect(() => {
    if (sseConnected) return;
    const interval = setInterval(() => {
      void loadDashboard().catch(() => {});
    }, 15_000);
    return () => clearInterval(interval);
  }, [sseConnected, loadDashboard]);

  const latestSkillStateMap = useMemo(() => {
    const map = new Map<string, SkillExecutionView>();
    for (const run of skillLifecycleRuns) {
      for (const rec of run.records || []) {
        if (!map.has(rec.skillId)) {
          map.set(rec.skillId, rec);
        }
      }
    }
    return map;
  }, [skillLifecycleRuns]);

  const handleOpenReceipt = async (taskId: string) => {
    setReceiptLoadingId(taskId);
    setError(null);
    try {
      const res = await apiFetch(`/api/autonomous/tasks/${encodeURIComponent(taskId)}/receipt`);
      const json = await readJsonResponse<{ receipt: ExecutionReceiptView }>(res);
      setActiveReceipt(json.receipt);
      setTimeout(() => {
        receiptSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }, 60);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setReceiptLoadingId(null);
    }
  };

  const handleContextualToolSelect = async () => {
    const query = (toolSelectQuery || universalInstruction).trim();
    if (!query) return;
    setToolSelectLoading(true);
    setError(null);
    try {
      const res = await apiFetch('/api/autonomous/tools/select', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          intent: query,
          maxTools: 10,
          includeUnavailable: true,
          ...(intentPreview?.isReadOnly ? { readOnly: true } : {}),
        }),
      });
      const json = await readJsonResponse<{ selected?: SelectedToolResult[] }>(res);
      setToolSelectResults(Array.isArray(json.selected) ? json.selected : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setToolSelectLoading(false);
    }
  };

  const handleConnectLinuxWorker = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch('/api/autonomous/computer-use/worker-connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ timeoutMs: 8000 }),
      });
      const text = await res.text();
      const json = JSON.parse(text) as { ok?: boolean; worker?: LinuxWorkerStatus; error?: string };
      if (json.worker) setLinuxWorker(json.worker);
      setDesktopResult(
        json.ok
          ? `Worker conectado (${json.worker?.stage || 'CONNECTED'}): ${json.worker?.toolsCount || 0} herramienta(s).`
          : `Worker no disponible (${json.worker?.stage || 'NOT_DETECTED'}): ${json.worker?.lastError || json.error || 'binario ausente'}`
      );
      await loadDashboard();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleSetProfile = async (profile: ResourceProfile) => {
    try {
      setError(null);
      await apiFetch('/api/autonomous/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profile }),
      });
      onStatusMessage?.(`Perfil Autonomous Control cambiado a ${profile}.`);
      await loadDashboard();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleStopAll = async () => {
    try {
      const res = await apiFetch('/api/autonomous/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const json = await readJsonResponse<{ stoppedCount: number }>(res);
      onStatusMessage?.(`Detención ejecutada (${json.stoppedCount} tarea(s) cancelada(s)).`);
      await loadDashboard();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleOpenApprovalDetail = async (id: string, switchToTab = false) => {
    setApprovalLoadingId(id);
    setApprovalError(null);
    if (switchToTab) setSubTab('approvals');
    try {
      const res = await apiFetch(`/api/autonomous/approvals/${encodeURIComponent(id)}`);
      const json = await readJsonResponse<{
        approval: ApprovalDetailRecord;
        linkedTask?: ApprovalDetailRecord['linkedTask'];
      }>(res, 'No se pudo cargar el detalle de la aprobación.');
      setSelectedApproval({
        ...json.approval,
        linkedTask: json.linkedTask ?? null,
      });
      setTimeout(() => {
        approvalSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }, 60);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setApprovalError(msg);
      setError(msg);
    } finally {
      setApprovalLoadingId(null);
    }
  };

  const handleOpenApprovalsSection = async () => {
    setSubTab('approvals');
    setApprovalFilter('pending');
    setApprovalError(null);
    const firstPending = approvals.find((a) => a.status === 'pending');
    if (firstPending) {
      await handleOpenApprovalDetail(firstPending.id, false);
    } else {
      setSelectedApproval(null);
    }
  };

  const handleOpenTasksSection = async (
    filter: 'all' | 'active' | 'completed' | 'partial' | 'failed' | 'cancelled'
  ) => {
    const activityStatus =
      filter === 'completed'
        ? 'COMPLETED'
        : filter === 'partial'
          ? 'PARTIALLY_COMPLETED'
          : filter === 'failed'
            ? 'FAILED'
            : '';
    setTaskStatusFilter(filter);
    setLogStatusFilter(activityStatus);
    setSubTab('logs');
    try {
      await loadTasks({ status: activityStatus });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    setTimeout(() => {
      taskHistorySectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 80);
  };

  const handleResolveApproval = async (id: string, decision: 'approved' | 'rejected') => {
    if (resolvingApprovalId) return;
    setResolvingApprovalId(id);
    setApprovalError(null);
    setError(null);
    try {
      const res = await apiFetch(`/api/autonomous/approvals/${encodeURIComponent(id)}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision }),
      });
      const json = await readJsonResponse<{
        approval: ApprovalDetailRecord;
        linkedTask?: ApprovalDetailRecord['linkedTask'];
      }>(res, `No se pudo ${decision === 'approved' ? 'aprobar' : 'rechazar'} la solicitud.`);
      const enriched: ApprovalDetailRecord = {
        ...json.approval,
        linkedTask: json.linkedTask ?? null,
      };
      setSelectedApproval((prev) => (prev?.id === id ? enriched : prev));
      setApprovals((prev) => prev.map((a) => (a.id === id ? enriched : a)));
      onStatusMessage?.(
        decision === 'approved'
          ? `Solicitud ${id} aprobada explícitamente (autorización de un solo uso).`
          : `Solicitud ${id} rechazada y tarea vinculada cancelada.`
      );
      await loadDashboard();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setApprovalError(msg);
      setError(msg);
    } finally {
      setResolvingApprovalId(null);
    }
  };

  const handleExecuteWithApproval = async (apr: ApprovalDetailRecord) => {
    const instruction =
      typeof apr.payloadSummary?.instruction === 'string'
        ? apr.payloadSummary.instruction.trim()
        : '';
    if (!instruction) return;
    setExecuting(true);
    setApprovalError(null);
    setError(null);
    try {
      const res = await apiFetch('/api/autonomous/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          instruction,
          approvalId: apr.id,
          writeReportToWorkspace: intentPreview?.explicitWriteForbidden ? false : universalWriteReport,
        }),
      });
      const raw = await res.text();
      const parsed = raw ? (JSON.parse(raw) as Partial<UniversalExecutionResult> & { error?: string }) : {};
      if (parsed.taskId && parsed.status) {
        const execResult = parsed as UniversalExecutionResult;
        setUniversalResult(execResult);
        if (execResult.receipt) setActiveReceipt(execResult.receipt);
        setSubTab('dashboard');
        onStatusMessage?.(`Ejecución autorizada finalizada con estado ${execResult.status}.`);
      } else if (!res.ok) {
        throw new Error(parsed.error || `Error al ejecutar con aprobación (HTTP ${res.status}).`);
      }
      await loadDashboard();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setApprovalError(msg);
      setError(msg);
    } finally {
      setExecuting(false);
    }
  };

  const handleUniversalExecute = async () => {
    const instruction = universalInstruction.trim();
    if (!instruction) return;
    setExecuting(true);
    setError(null);
    setUniversalResult(null);
    try {
      const res = await apiFetch('/api/autonomous/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          instruction,
          writeReportToWorkspace: intentPreview?.explicitWriteForbidden ? false : universalWriteReport,
        }),
      });
      // Parse structured UniversalExecutionResult even on HTTP 202/400/503 so receipt & errors render honestly
      const raw = await res.text();
      let parsed: Partial<UniversalExecutionResult> & { error?: string } = {};
      try {
        parsed = raw ? JSON.parse(raw) : {};
      } catch {
        throw new Error(`Respuesta inválida del servidor (HTTP ${res.status}).`);
      }

      if (parsed.taskId && parsed.status) {
        const execResult = parsed as UniversalExecutionResult;
        setUniversalResult(execResult);
        if (execResult.receipt) {
          setActiveReceipt(execResult.receipt);
        }
        onStatusMessage?.(`Ejecución autónoma finalizada con estado ${execResult.status}.`);
      } else if (!res.ok) {
        throw new Error(parsed.error || `Error al ejecutar instrucción (HTTP ${res.status}).`);
      }
      await loadDashboard();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setExecuting(false);
    }
  };

  const handleDesktopAction = async (action: string, extra: Record<string, unknown> = {}) => {
    setLoading(true);
    setError(null);
    setDesktopResult(null);
    try {
      const res = await apiFetch('/api/autonomous/computer-use/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, coordinateSpace: coordSpace, verifyVisual, ...extra }),
      });
      const json = await readJsonResponse<{
        ok: boolean;
        error?: string;
        unavailableReason?: string;
        methodUsed?: string;
        requiresApproval?: boolean;
        verification?: { verified: boolean; detail: string };
        data?: unknown;
      }>(res);
      if (!json.ok) {
        setDesktopResult(
          json.unavailableReason ||
            json.error ||
            (json.requiresApproval ? 'Requiere aprobación explícita.' : 'No ejecutada.')
        );
      } else {
        const verSuffix = json.verification
          ? `\nVerificación: ${json.verification.verified ? 'OK' : 'NO'} — ${json.verification.detail}`
          : '';
        setDesktopResult(
          `OK (${json.methodUsed || action}): ${JSON.stringify(json.data || {}, null, 2).slice(0, 700)}${verSuffix}`
        );
      }
      await loadComputerUse(false);
      await loadDashboard();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleOpenUrl = async () => {
    if (!browserUrl.trim()) return;
    setLoading(true);
    setError(null);
    try {
      await apiFetch('/api/autonomous/browser/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: browserUrl.trim() }),
      });
      await loadBrowser();
      await loadDashboard();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleConfigureBrowserEndpoints = async () => {
    setLoading(true);
    setError(null);
    setBrowserActionResult(null);
    try {
      const res = await apiFetch('/api/autonomous/browser/endpoints', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cdpEndpointUrl: cdpEndpointInput.trim(),
          firefoxWebDriverUrl: wdEndpointInput.trim(),
        }),
      });
      const json = await readJsonResponse<{ status: BrowserStatus }>(res);
      setBrowserStatus(json.status);
      setBrowserActionResult(
        `Endpoints sondeados — CDP: ${json.status.cdpEndpoint.connected ? 'Conectado' : 'Sin conexión'}, Firefox WebDriver: ${json.status.firefoxWebDriver.connected ? 'Conectado' : 'Sin conexión'}.`
      );
      await loadDashboard();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleBrowserAction = async (action: string, extra: Record<string, unknown> = {}) => {
    setLoading(true);
    setError(null);
    setBrowserActionResult(null);
    try {
      const res = await apiFetch('/api/autonomous/browser/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tabId: selectedTabId || undefined,
          action,
          ...extra,
        }),
      });
      const json = await readJsonResponse<{
        ok: boolean;
        error?: string;
        engine?: string;
        data?: unknown;
        requiresApproval?: boolean;
      }>(res);
      setBrowserActionResult(
        json.ok
          ? `OK [${json.engine || 'browser'} · ${action}]: ${JSON.stringify(json.data || {}).slice(0, 400)}`
          : json.requiresApproval
            ? `Aprobación requerida: ${json.error || action}`
            : `No ejecutada [${json.engine || 'browser'}]: ${json.error || 'acción no soportada'}`
      );
      await loadBrowser();
      await loadDashboard();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleCloseTab = async (tabId: string) => {
    await apiFetch(`/api/autonomous/browser/tabs/${encodeURIComponent(tabId)}`, {
      method: 'DELETE',
    });
    await loadBrowser();
  };

  const handleResearch = async () => {
    if (!researchQuery.trim()) return;
    setLoading(true);
    setError(null);
    setResearchReport(null);
    try {
      const res = await apiFetch('/api/autonomous/browser/research', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: researchQuery.trim(), maxSources: 3 }),
      });
      const json = await readJsonResponse<{ report: { reportMarkdown: string } }>(res);
      setResearchReport(json.report.reportMarkdown);
      await loadBrowser();
      await loadDashboard();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleCreateWorkflow = async () => {
    if (!newWfName.trim()) return;
    setLoading(true);
    setError(null);
    try {
      await apiFetch('/api/autonomous/workflows', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: newWfName.trim(),
          description: 'Flujo reutilizable creado desde Autonomous Control.',
          category: 'research',
          steps: [
            {
              label: 'Abrir página objetivo',
              kind: 'browser_open',
              params: { url: newWfUrl.trim() },
              retryable: true,
            },
            { label: 'Sondear entorno', kind: 'computer_probe', params: {} },
          ],
        }),
      });
      setNewWfName('');
      await loadWorkflows();
      await loadDashboard();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleRunWorkflow = async (id: string) => {
    setLoading(true);
    setError(null);
    try {
      await apiFetch(`/api/autonomous/workflows/${encodeURIComponent(id)}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      await loadWorkflows();
      await loadDashboard();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleResumeRun = async (runId: string, approvalId?: string) => {
    setLoading(true);
    setError(null);
    try {
      await apiFetch(`/api/autonomous/workflows/runs/${encodeURIComponent(runId)}/resume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approvalId }),
      });
      onStatusMessage?.(`Flujo reanudado desde checkpoint (${runId}).`);
      await loadWorkflows();
      await loadDashboard();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleProposeOrganize = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch('/api/autonomous/workflows/organize/propose', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectPath: orgPath.trim() || '.' }),
      });
      const json = await readJsonResponse<{
        proposal: OrganizeProposal;
        approval: { id: string };
      }>(res);
      setOrgProposal({ proposal: json.proposal, approvalId: json.approval.id });
      await loadDashboard();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleExecuteOrganize = async () => {
    if (!orgProposal) return;
    setLoading(true);
    setError(null);
    try {
      const aprRes = await apiFetch(
        `/api/autonomous/approvals/${encodeURIComponent(orgProposal.approvalId)}/resolve`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision: 'approved' }),
        }
      );
      await readJsonResponse(aprRes, 'No se pudo aprobar la organización de archivos.');
      const res = await apiFetch('/api/autonomous/workflows/organize/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          proposalId: orgProposal.proposal.id,
          approvalId: orgProposal.approvalId,
        }),
      });
      const json = await readJsonResponse<{
        moved: number;
        failed: number;
        status: string;
      }>(res);
      onStatusMessage?.(
        `Organización: ${json.moved} movido(s), ${json.failed} fallo(s) (${json.status}).`
      );
      setOrgProposal(null);
      await loadDashboard();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleAddCustomTool = async () => {
    if (!customToolName.trim() || !customToolDesc.trim()) return;
    setLoading(true);
    setError(null);
    try {
      await apiFetch('/api/autonomous/tools/custom', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: customToolName.trim(),
          description: customToolDesc.trim(),
          category: 'custom',
        }),
      });
      setCustomToolName('');
      setCustomToolDesc('');
      await loadTools();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const top = e.currentTarget.scrollTop;
    if (top > 420 && !showScrollTop) setShowScrollTop(true);
    else if (top <= 420 && showScrollTop) setShowScrollTop(false);
  };

  const subTabs: Array<{
    id: SubTab;
    label: string;
    icon: React.ComponentType<{ size?: number; className?: string }>;
  }> = [
    { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
    { id: 'approvals', label: 'Aprobaciones', icon: ShieldAlert },
    { id: 'computer-use', label: 'Computer Use', icon: Monitor },
    { id: 'browser', label: 'Browser Automation', icon: Globe },
    { id: 'workflows', label: 'Workflows', icon: Workflow },
    { id: 'tools', label: 'Tool Registry', icon: Wrench },
    { id: 'logs', label: 'Activity Logs', icon: History },
  ];

  const pendingApprovals = approvals.filter((a) => a.status === 'pending');
  const pendingApprovalsCount = Math.max(pendingApprovals.length, snapshot?.pendingApprovals ?? 0);
  const filteredApprovals = approvals.filter(
    (a) => approvalFilter === 'all' || a.status === approvalFilter
  );
  const taskCounts = {
    all: tasks.length,
    active: tasks.filter((t) => t.status === 'RUNNING' || t.status === 'PENDING').length,
    completed: tasks.filter((t) => t.status === 'COMPLETED').length,
    partial: tasks.filter((t) => t.status === 'PARTIALLY_COMPLETED').length,
    failed: tasks.filter((t) => t.status === 'FAILED').length,
    cancelled: tasks.filter((t) => t.status === 'CANCELLED').length,
  };
  const filteredTasks = tasks.filter((t) => {
    if (taskStatusFilter === 'all') return true;
    if (taskStatusFilter === 'active') return t.status === 'RUNNING' || t.status === 'PENDING';
    if (taskStatusFilter === 'completed') return t.status === 'COMPLETED';
    if (taskStatusFilter === 'partial') return t.status === 'PARTIALLY_COMPLETED';
    if (taskStatusFilter === 'failed') return t.status === 'FAILED';
    if (taskStatusFilter === 'cancelled') return t.status === 'CANCELLED';
    return true;
  });

  return (
    <div
      ref={scrollContainerRef}
      tabIndex={0}
      role="region"
      aria-label="Autonomous Control"
      onScroll={handleScroll}
      data-testid="autonomous-control-scroll-root"
      className="autonomous-scroll h-full min-h-0 w-full scroll-smooth focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-cyan-400/40"
    >
      <div className="mx-auto flex w-full max-w-[1600px] flex-col space-y-7 px-5 py-6 pb-20 sm:px-7 sm:py-7 lg:px-8">
        {/* Hero Banner — Dark Neon Glass */}
        <div className="tahoe-hero rounded-2xl p-5 sm:p-6">
          <div className="flex flex-col gap-5 lg:flex-row lg:items-center lg:justify-between">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2.5 text-xs font-medium uppercase tracking-wider text-cyan-300/90">
                <Cpu size={14} className="shrink-0" />
                <span>Infraestructura Autónoma · MINATO 4.6.0</span>
                <span
                  className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[10px] font-semibold normal-case ${
                    sseConnected
                      ? 'border-emerald-400/35 bg-emerald-500/15 text-emerald-200'
                      : 'border-slate-500/35 bg-slate-500/10 text-slate-300'
                  }`}
                >
                  <Radio size={11} className={sseConnected ? 'animate-pulse' : ''} />
                  {sseConnected
                    ? `SSE en vivo (${sseEventsCount})`
                    : 'SSE reconectando (sync 15s)'}
                </span>
                {providerStatus && (
                  <span
                    className={`rounded-md border px-2 py-0.5 text-[10px] font-semibold normal-case ${
                      providerStatus.availableProviders.length > 0
                        ? 'border-violet-400/35 bg-violet-500/15 text-violet-200'
                        : 'border-amber-400/35 bg-amber-500/10 text-amber-200'
                    }`}
                  >
                    Providers: {providerStatus.availableProviders.length}
                    {providerStatus.freeModeOnly ? ' · Free Mode' : ''}
                  </span>
                )}
              </div>
              <h1 className="mt-2 font-display text-2xl font-semibold tracking-tight text-white">
                AUTONOMOUS CONTROL
              </h1>
              <p className="mt-2 max-w-3xl text-sm leading-relaxed text-slate-300/90">
                Orquestación automática conectada a Multi-Agent Engine 3.0 (40 agentes), Skill Engine 3.1 (25 Skills verificables), Universal Dispatcher 3.0, ProviderRegistry y Receipts 3.0 con control verificable Wayland/KDE Plasma y automatización web.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2.5">
              {(['LIGHT', 'BALANCED', 'ADVANCED'] as ResourceProfile[]).map((prof) => {
                const active = snapshot?.resourceProfile === prof;
                return (
                  <button
                    key={prof}
                    type="button"
                    onClick={() => handleSetProfile(prof)}
                    className={`rounded-xl border px-3.5 py-2 text-xs font-semibold transition ${
                      active
                        ? 'border-cyan-400/60 bg-cyan-500/20 text-cyan-200 shadow-[0_0_20px_rgba(0,191,255,0.2)]'
                        : 'border-white/10 bg-white/5 text-slate-300 hover:border-violet-400/40 hover:bg-white/10'
                    }`}
                  >
                    {prof}
                  </button>
                );
              })}
              <button
                type="button"
                onClick={handleStopAll}
                className="flex items-center gap-1.5 rounded-xl border border-rose-400/40 bg-rose-500/15 px-3.5 py-2 text-xs font-semibold text-rose-200 transition hover:bg-rose-500/25"
              >
                <Square size={12} />
                Detener
              </button>
              <button
                type="button"
                onClick={() => refreshActiveTab()}
                className="flex items-center gap-1.5 rounded-xl border border-violet-400/35 bg-violet-500/15 px-3.5 py-2 text-xs font-semibold text-violet-200 transition hover:bg-violet-500/25"
              >
                <RefreshCw size={12} className={loading || executing ? 'animate-spin' : ''} />
                Actualizar
              </button>
            </div>
          </div>
        </div>

        {/* Sticky Sub-Tab Navigation Bar — always reachable while scrolling */}
        <div
          className="sticky top-0 z-20 -mx-5 flex flex-wrap items-center justify-between gap-3 border-y border-white/10 bg-[#080b16]/88 px-5 py-3 backdrop-blur-xl sm:-mx-7 sm:px-7 lg:-mx-8 lg:px-8"
          data-testid="autonomous-sticky-nav"
        >
          <div className="flex flex-wrap gap-2">
            {subTabs.map((t) => {
              const Icon = t.icon;
              const active = subTab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setSubTab(t.id)}
                  className={`flex items-center gap-2 rounded-xl border px-3.5 py-2 text-xs font-medium transition ${
                    active
                      ? 'border-violet-400/55 bg-gradient-to-r from-violet-500/28 to-cyan-500/22 text-white shadow-[0_0_18px_rgba(139,92,246,0.24)]'
                      : 'border-white/5 bg-white/[0.04] text-slate-300 hover:border-white/20 hover:text-white'
                  }`}
                >
                  <Icon size={14} />
                  <span>{t.label}</span>
                  {t.id === 'approvals' && pendingApprovalsCount > 0 && (
                    <span className="rounded bg-amber-500/25 px-1.5 py-0.5 text-[10px] font-semibold text-amber-200">
                      {pendingApprovalsCount}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-2.5">
            {snapshot && snapshot.tasks.active > 0 && (
              <span className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-400/35 bg-cyan-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-cyan-200">
                <Loader2 size={12} className="animate-spin" />
                {snapshot.tasks.active} activa(s)
              </span>
            )}
            {showScrollTop && (
              <button
                type="button"
                onClick={() => scrollContainerRef.current?.scrollTo({ top: 0, behavior: 'smooth' })}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-2.5 py-1.5 text-[11px] font-medium text-slate-200 transition hover:border-cyan-400/40 hover:text-white"
              >
                <ArrowUp size={12} />
                Arriba
              </button>
            )}
          </div>
        </div>

        {error && (
          <div className="flex items-start gap-2.5 rounded-xl border border-rose-400/35 bg-rose-500/10 px-5 py-3.5 text-xs text-rose-200">
            <AlertTriangle size={16} className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">{error}</span>
          </div>
        )}

        {/* Loading skeleton before first snapshot */}
        {subTab === 'dashboard' && !snapshot && !error && (
          <div className="space-y-6">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4 sm:gap-5">
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="tahoe-kpi h-24 rounded-2xl p-5" />
              ))}
            </div>
            <div className="glass-card flex h-40 items-center justify-center rounded-2xl text-xs text-slate-400">
              <Loader2 size={16} className="mr-2 animate-spin text-cyan-300" />
              Cargando estado real de Autonomous Control 4.6.0...
            </div>
          </div>
        )}

        {/* DASHBOARD */}
        {subTab === 'dashboard' && snapshot && (
          <div className="space-y-7">
            {/* KPI Row */}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4 sm:gap-5">
              <button
                type="button"
                data-testid="active-tasks-kpi-button"
                onClick={() => void handleOpenTasksSection('active')}
                className={`tahoe-kpi flex h-full cursor-pointer flex-col justify-between rounded-2xl p-5 text-left transition sm:p-6 ${
                  snapshot.tasks.active > 0
                    ? 'border border-cyan-400/40 hover:border-cyan-300/70 hover:bg-cyan-500/10'
                    : 'hover:border-cyan-400/40 hover:bg-cyan-500/[0.06]'
                }`}
              >
                <div className="text-[11px] uppercase tracking-wider text-slate-400">Tareas activas</div>
                <div className="mt-3 font-display text-3xl font-semibold tabular-nums text-cyan-300">
                  {snapshot.tasks.active}
                </div>
                <div className="mt-2 text-[11px] font-medium text-cyan-200/85">
                  Total registradas: {snapshot.tasks.total} · Ver →
                </div>
              </button>
              <button
                type="button"
                data-testid="completed-tasks-kpi-button"
                onClick={() => void handleOpenTasksSection('completed')}
                className="tahoe-kpi flex h-full cursor-pointer flex-col justify-between rounded-2xl p-5 text-left transition hover:border-emerald-400/45 hover:bg-emerald-500/[0.08] sm:p-6"
              >
                <div className="text-[11px] uppercase tracking-wider text-slate-400">Completadas (verif.)</div>
                <div className="mt-3 font-display text-3xl font-semibold tabular-nums text-emerald-300">
                  {snapshot.tasks.completed}
                </div>
                <div className="mt-2 text-[11px] font-medium text-emerald-200/85">
                  Parciales: {snapshot.tasks.partiallyCompleted} · Ver →
                </div>
              </button>
              <button
                type="button"
                data-testid="failed-tasks-kpi-button"
                onClick={() => void handleOpenTasksSection('failed')}
                className={`tahoe-kpi flex h-full cursor-pointer flex-col justify-between rounded-2xl p-5 text-left transition sm:p-6 ${
                  snapshot.tasks.failed > 0
                    ? 'border border-rose-400/40 hover:border-rose-300/70 hover:bg-rose-500/10'
                    : 'hover:border-rose-400/40 hover:bg-rose-500/[0.06]'
                }`}
              >
                <div className="text-[11px] uppercase tracking-wider text-slate-400">Fallidas</div>
                <div className="mt-3 font-display text-3xl font-semibold tabular-nums text-rose-300">
                  {snapshot.tasks.failed}
                </div>
                <div className="mt-2 text-[11px] font-medium text-rose-200/85">
                  Canceladas: {snapshot.tasks.cancelled} · Ver →
                </div>
              </button>
              <button
                type="button"
                data-testid="approvals-kpi-button"
                onClick={() => void handleOpenApprovalsSection()}
                className={`tahoe-kpi flex h-full flex-col justify-between rounded-2xl p-5 text-left transition sm:p-6 ${
                  pendingApprovalsCount > 0
                    ? 'cursor-pointer border border-amber-400/45 hover:border-amber-300/70 hover:bg-amber-500/10'
                    : 'cursor-pointer hover:border-violet-400/40'
                }`}
              >
                <div className="flex items-center justify-between gap-2 text-[11px] uppercase tracking-wider text-slate-400">
                  <span>Aprobaciones pend.</span>
                  <ShieldAlert
                    size={14}
                    className={pendingApprovalsCount > 0 ? 'text-amber-300' : 'text-slate-500'}
                  />
                </div>
                <div className="mt-3 font-display text-3xl font-semibold tabular-nums text-amber-300">
                  {pendingApprovalsCount}
                </div>
                <div className="mt-2 text-[11px] font-medium text-amber-200/90">
                  {pendingApprovalsCount > 0
                    ? 'Clic para inspeccionar y decidir →'
                    : 'Ver historial de aprobaciones →'}
                </div>
              </button>
            </div>

            {/* Prominent Pending Approvals Banner right under KPIs */}
            {pendingApprovals.length > 0 && (
              <div className="glass-card rounded-2xl border border-amber-400/40 p-5 sm:p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-sm font-semibold text-amber-200">
                    <ShieldAlert size={16} /> Aprobaciones pendientes ({pendingApprovals.length})
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleOpenApprovalsSection()}
                    className="text-xs font-medium text-amber-200 underline decoration-amber-400/40 transition hover:text-amber-100"
                  >
                    Abrir panel completo →
                  </button>
                </div>
                {approvalError && (
                  <div className="rounded-xl border border-rose-400/40 bg-rose-500/15 px-4 py-2.5 text-xs text-rose-100">
                    {approvalError}
                  </div>
                )}
                <div className="space-y-3">
                  {pendingApprovals.map((apr) => (
                    <div
                      key={apr.id}
                      onClick={() => void handleOpenApprovalDetail(apr.id)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          void handleOpenApprovalDetail(apr.id);
                        }
                      }}
                      className="flex cursor-pointer flex-col gap-3 rounded-xl border border-white/10 bg-black/25 p-4 transition hover:border-amber-400/45 hover:bg-amber-500/[0.06] sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-semibold text-white">{apr.title}</span>
                          <span className="rounded border border-rose-400/35 bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-rose-200">
                            {apr.riskLevel}
                          </span>
                          <span className="font-mono text-[10px] text-slate-400">{apr.id}</span>
                        </div>
                        <div className="mt-1 break-words text-[11px] text-slate-400">
                          {apr.description} · Objetivo: {apr.target}
                        </div>
                      </div>
                      <div
                        className="flex shrink-0 flex-wrap gap-2"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={() => void handleOpenApprovalDetail(apr.id)}
                          className="rounded-lg border border-cyan-400/40 bg-cyan-500/15 px-3 py-1.5 text-xs font-semibold text-cyan-200 transition hover:bg-cyan-500/25"
                        >
                          {approvalLoadingId === apr.id ? 'Abriendo...' : 'Ver detalle'}
                        </button>
                        <button
                          type="button"
                          disabled={resolvingApprovalId === apr.id}
                          onClick={() => void handleResolveApproval(apr.id, 'approved')}
                          className="rounded-lg border border-emerald-400/40 bg-emerald-500/20 px-3 py-1.5 text-xs font-semibold text-emerald-200 transition hover:bg-emerald-500/30 disabled:opacity-50"
                        >
                          {resolvingApprovalId === apr.id ? '...' : 'Aprobar'}
                        </button>
                        <button
                          type="button"
                          disabled={resolvingApprovalId === apr.id}
                          onClick={() => void handleResolveApproval(apr.id, 'rejected')}
                          className="rounded-lg border border-rose-400/40 bg-rose-500/20 px-3 py-1.5 text-xs font-semibold text-rose-200 transition hover:bg-rose-500/30 disabled:opacity-50"
                        >
                          Rechazar
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
                {selectedApproval && (
                  <div ref={approvalSectionRef} className="pt-2">
                    <AutonomousApprovalPanel
                      approval={selectedApproval}
                      busy={resolvingApprovalId === selectedApproval.id}
                      error={approvalError}
                      executing={executing}
                      onClose={() => setSelectedApproval(null)}
                      onApprove={(id) => void handleResolveApproval(id, 'approved')}
                      onReject={(id) => void handleResolveApproval(id, 'rejected')}
                      onOpenReceipt={(taskId) => void handleOpenReceipt(taskId)}
                      onExecuteApproved={(apr) => void handleExecuteWithApproval(apr)}
                    />
                  </div>
                )}
              </div>
            )}

            {/* Engine Status Cards */}
            <div className="grid grid-cols-1 gap-4 md:grid-cols-3 sm:gap-5">
              <div className="glass-card flex h-full flex-col rounded-2xl p-5 sm:p-6">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-2 text-sm font-semibold text-white">
                    <Monitor size={16} className="shrink-0 text-violet-300" /> Computer Use
                  </span>
                  <span
                    className={`rounded-lg border px-2 py-0.5 text-[10px] font-semibold uppercase ${statusPillClasses(snapshot.engines.computerUse.status)}`}
                  >
                    {snapshot.engines.computerUse.status}
                  </span>
                </div>
                <p className="mt-3 flex-1 text-xs leading-relaxed text-slate-300">
                  {snapshot.engines.computerUse.summary}
                </p>
                <div className="mt-3 text-[11px] text-slate-400">
                  Sesión: {snapshot.engines.computerUse.sessionType} · Wayland:{' '}
                  {snapshot.engines.computerUse.isWayland ? 'Sí' : 'No'}
                </div>
              </div>

              <div className="glass-card flex h-full flex-col rounded-2xl p-5 sm:p-6">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-2 text-sm font-semibold text-white">
                    <Globe size={16} className="shrink-0 text-cyan-300" /> Browser Automation
                  </span>
                  <span className={`rounded-lg border px-2 py-0.5 text-[10px] font-semibold uppercase ${statusPillClasses('ready')}`}>
                    {snapshot.engines.browser.cdpConnected || snapshot.engines.browser.firefoxWebDriverConnected
                      ? 'live'
                      : 'http-dom'}
                  </span>
                </div>
                <p className="mt-3 flex-1 text-xs leading-relaxed text-slate-300">
                  {snapshot.engines.browser.localBrowsersCount} navegador(es) local(es) ·{' '}
                  {snapshot.engines.browser.activeTabs} pestaña(s) activa(s).
                </p>
                <div className="mt-3 text-[11px] text-slate-400">
                  CDP: {snapshot.engines.browser.cdpConnected ? 'ON' : 'OFF'} · WebDriver:{' '}
                  {snapshot.engines.browser.firefoxWebDriverConnected ? 'ON' : 'OFF'}
                </div>
              </div>

              <div className="glass-card flex h-full flex-col rounded-2xl p-5 sm:p-6">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-2 text-sm font-semibold text-white">
                    <Wrench size={16} className="shrink-0 text-violet-300" /> MCP + ACP + Skills
                  </span>
                  <span className="rounded-lg border border-violet-400/35 bg-violet-500/15 px-2 py-0.5 text-[10px] font-semibold text-violet-200">
                    {snapshot.engines.acp.agentsBridged} ag · {snapshot.engines.skills.availableCount} sk
                  </span>
                </div>
                <p className="mt-3 flex-1 text-xs leading-relaxed text-slate-300">
                  {snapshot.engines.mcp.serversConnected}/{snapshot.engines.mcp.serversTotal} servidores MCP ({snapshot.engines.mcp.toolsDiscovered} tools) · Memoria verificada: {snapshot.engines.memory.verifiedSolutions}.
                </p>
                <div className="mt-3 text-[11px] text-slate-400">
                  ACP: {snapshot.engines.acp.standardAcpCompliant ? 'estándar' : 'puente interno'}
                </div>
              </div>
            </div>

            {/* Automated Task Execution Composer */}
            <div className="glass-card rounded-2xl p-5 sm:p-6 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <h2 className="flex items-center gap-2 text-sm font-semibold text-white">
                    <Sparkles size={16} className="shrink-0 text-cyan-300" />
                    Ejecutar instrucción autónoma (Planificación y selección automática)
                  </h2>
                  <p className="mt-1.5 text-xs text-slate-400">
                    Escribe el objetivo: el backend selecciona automáticamente agentes (32), Skills (14) y herramientas READY con aprobación automática para operaciones sensibles.
                  </p>
                </div>
                {snapshot.engines.workflow.recoveredOverdueCount > 0 && (
                  <span className="rounded-lg border border-amber-400/35 bg-amber-500/15 px-3 py-1 text-[11px] font-semibold text-amber-200">
                    {snapshot.engines.workflow.recoveredOverdueCount} flujo(s) atrasado(s) recuperado(s)
                  </span>
                )}
              </div>

              <div className="flex flex-col gap-3 sm:flex-row">
                <input
                  type="text"
                  value={universalInstruction}
                  onChange={(e) => setUniversalInstruction(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !executing && universalInstruction.trim()) {
                      void handleUniversalExecute();
                    }
                  }}
                  placeholder="Ej: Inspecciona el workspace, verifica estado git, abre https://example.com y genera resumen"
                  className="field-input flex-1 rounded-xl px-4 py-2.5 text-xs text-white placeholder:text-slate-500"
                />
                <button
                  type="button"
                  onClick={handleUniversalExecute}
                  disabled={executing || !universalInstruction.trim()}
                  className="flex shrink-0 items-center justify-center gap-2 rounded-xl border border-cyan-400/45 bg-gradient-to-r from-violet-500/25 to-cyan-500/25 px-5 py-2.5 text-xs font-semibold text-white transition hover:from-violet-500/35 hover:to-cyan-500/35 disabled:opacity-50"
                >
                  {executing ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
                  {executing ? 'Ejecutando...' : 'Ejecutar automáticamente'}
                </button>
              </div>

              <label
                className={`inline-flex items-center gap-2.5 text-xs ${
                  intentPreview?.explicitWriteForbidden
                    ? 'cursor-not-allowed text-slate-500'
                    : 'cursor-pointer text-slate-300'
                }`}
              >
                <input
                  type="checkbox"
                  checked={intentPreview?.explicitWriteForbidden ? false : universalWriteReport}
                  disabled={Boolean(intentPreview?.explicitWriteForbidden)}
                  onChange={(e) => setUniversalWriteReport(e.target.checked)}
                  className="accent-cyan-400"
                />
                <span>
                  Guardar reporte Markdown verificado en workspace
                  {intentPreview?.explicitWriteForbidden && (
                    <span className="ml-2 text-[11px] text-cyan-300/80">
                      (deshabilitado: la instrucción prohíbe escribir archivos)
                    </span>
                  )}
                </span>
              </label>

              {/* Automatic Plan Preview from real backend engines */}
              {(previewLoading || intentPreview) && (
                <div className="rounded-xl border border-violet-400/25 bg-black/30 p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="flex items-center gap-2 text-xs font-semibold text-violet-200">
                      {previewLoading ? (
                        <Loader2 size={13} className="animate-spin text-cyan-300" />
                      ) : (
                        <Cpu size={13} className="text-cyan-300" />
                      )}
                      Plan automático detectado por el backend
                    </span>
                    {intentPreview && (
                      <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-semibold">
                        <span className="rounded border border-white/15 bg-white/5 px-2 py-0.5 uppercase text-slate-200">
                          {intentPreview.complexity}
                        </span>
                        {intentPreview.intentClassification && (
                          <span className="rounded border border-sky-400/35 bg-sky-500/15 px-2 py-0.5 uppercase text-sky-200">
                            Intención: {intentPreview.intentClassification}
                          </span>
                        )}
                        <span
                          className={`rounded border px-2 py-0.5 uppercase ${
                            intentPreview.riskLevel === 'SENSITIVE'
                              ? 'border-rose-400/40 bg-rose-500/15 text-rose-200'
                              : intentPreview.riskLevel === 'CONTROLLED'
                                ? 'border-amber-400/40 bg-amber-500/15 text-amber-200'
                                : 'border-emerald-400/40 bg-emerald-500/15 text-emerald-200'
                          }`}
                        >
                          Riesgo: {intentPreview.riskLevel}
                        </span>
                        {intentPreview.isReadOnly && (
                          <span className="rounded border border-cyan-400/40 bg-cyan-500/15 px-2 py-0.5 text-cyan-200">
                            Solo lectura
                          </span>
                        )}
                        {intentPreview.safeToExecute === true && (
                          <span className="rounded border border-emerald-400/40 bg-emerald-500/15 px-2 py-0.5 text-emerald-200">
                            Plan solo lectura seguro
                          </span>
                        )}
                        {intentPreview.permissionCategory && (
                          <span className="rounded border border-violet-400/35 bg-violet-500/15 px-2 py-0.5 font-mono text-violet-200">
                            {intentPreview.permissionCategory}
                          </span>
                        )}
                        {intentPreview.requiresApproval && (
                          <span className="rounded border border-amber-400/45 bg-amber-500/20 px-2 py-0.5 text-amber-100">
                            Requiere aprobación
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  {intentPreview && (
                    <>
                      <p className="text-[11px] leading-relaxed text-slate-300">
                        {intentPreview.rationale}
                      </p>
                      <div className="grid gap-3 md:grid-cols-3 text-[11px]">
                        <div className="rounded-lg border border-white/10 bg-white/[0.03] p-3">
                          <div className="text-[10px] uppercase tracking-wider text-slate-400">
                            Motores ({intentPreview.engines.length})
                          </div>
                          <div className="mt-1.5 break-words font-mono text-cyan-200">
                            {intentPreview.engines.join(', ') || 'ninguno'}
                          </div>
                        </div>
                        <div className="rounded-lg border border-white/10 bg-white/[0.03] p-3">
                          <div className="text-[10px] uppercase tracking-wider text-slate-400">
                            Agentes ({intentPreview.selectedAgentIds.length})
                          </div>
                          <div className="mt-1.5 break-words font-mono text-violet-200">
                            {intentPreview.selectedAgentIds.slice(0, 5).join(', ') || 'auto'}
                            {intentPreview.selectedAgentIds.length > 5
                              ? ` +${intentPreview.selectedAgentIds.length - 5}`
                              : ''}
                          </div>
                        </div>
                        <div className="rounded-lg border border-white/10 bg-white/[0.03] p-3">
                          <div className="text-[10px] uppercase tracking-wider text-slate-400">
                            Skills ({intentPreview.selectedSkillIds.length}
                            {snapshot?.engines?.skills?.availableCount
                              ? ` de ${snapshot.engines.skills.availableCount} registradas`
                              : ''}
                            )
                          </div>
                          <div className="mt-1.5 break-words font-mono text-emerald-200">
                            {intentPreview.selectedSkillIds.join(', ') || 'ninguna'}
                          </div>
                        </div>
                      </div>
                    </>
                  )}

                  {contextualTools.length > 0 && (
                    <div className="space-y-2 pt-1">
                      <div className="text-[10px] uppercase tracking-wider text-slate-400">
                        Herramientas contextuales seleccionadas por Dispatcher 3.0 ({contextualTools.length})
                      </div>
                      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                        {contextualTools.map((ct) => (
                          <div
                            key={ct.tool.id}
                            className="flex flex-col gap-1 rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-[11px]"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="min-w-0 truncate font-mono text-slate-200">
                                {ct.tool.id}
                              </span>
                              <div className="flex shrink-0 items-center gap-1.5">
                                <span className="rounded border border-white/10 bg-white/5 px-1.5 py-0.5 text-[9px] font-semibold uppercase text-slate-300">
                                  {ct.tool.riskLevel}
                                </span>
                                <span className="tabular-nums text-[10px] text-slate-400">
                                  {ct.score}
                                </span>
                                <span
                                  className={`rounded border px-1.5 py-0.5 text-[9px] font-semibold ${statusPillClasses(ct.tool.readinessState || 'AVAILABLE')}`}
                                >
                                  {ct.tool.readinessState || 'AVAILABLE'}
                                </span>
                              </div>
                            </div>
                            {ct.reasons && ct.reasons.length > 0 && (
                              <div className="text-[10px] leading-snug text-slate-400">
                                Motivo: {ct.reasons.join(' · ')}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {blockedContextualTools.length > 0 && (
                    <div className="space-y-2 pt-1">
                      <div className="text-[10px] uppercase tracking-wider text-amber-300/90">
                        Herramientas bloqueadas por aislamiento de solo lectura ({blockedContextualTools.length})
                      </div>
                      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                        {blockedContextualTools.map((bt) => (
                          <div
                            key={bt.id}
                            className="flex flex-col gap-1 rounded-lg border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-[11px]"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="min-w-0 truncate font-mono text-rose-100">
                                {bt.id}
                              </span>
                              <span className="shrink-0 rounded border border-rose-400/35 bg-rose-500/20 px-1.5 py-0.5 text-[9px] font-semibold uppercase text-rose-200">
                                BLOQUEADA · {bt.riskLevel}
                              </span>
                            </div>
                            <div className="text-[10px] leading-snug text-rose-200/80">
                              {bt.reason}
                              {bt.permissions.length > 0 ? ` (${bt.permissions.join(', ')})` : ''}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Real Execution Trace Result */}
              {universalResult && (
                <div className="rounded-xl border border-cyan-400/25 bg-black/35 p-5 space-y-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-white">
                          {universalResult.summary}
                        </span>
                        {universalResult.executionMode && (
                          <span className="rounded-md border border-violet-400/35 bg-violet-500/15 px-2 py-0.5 text-[10px] font-semibold text-violet-200">
                            {universalResult.executionMode}
                          </span>
                        )}
                        {universalResult.simulated && (
                          <span className="inline-flex items-center gap-1 rounded-md border border-amber-400/45 bg-amber-500/20 px-2 py-0.5 text-[10px] font-semibold text-amber-100">
                            <ShieldAlert size={11} /> SIMULADO
                          </span>
                        )}
                      </div>
                      <div className="mt-2 text-xs text-slate-400">
                        Agentes: {universalResult.selectedAgents.map((a) => a.name).join(', ') || 'ninguno'} · Skills:{' '}
                        {universalResult.selectedSkills.map((s) => s.name).join(', ') || 'ninguna'}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`rounded-md border px-2.5 py-1 text-[10px] font-semibold ${statusPillClasses(universalResult.status)}`}
                      >
                        {universalResult.status} · {universalResult.durationMs} ms
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          universalResult.receipt
                            ? setActiveReceipt(universalResult.receipt)
                            : void handleOpenReceipt(universalResult.taskId)
                        }
                        className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-400/40 bg-cyan-500/15 px-3 py-1 text-[11px] font-semibold text-cyan-200 transition hover:bg-cyan-500/25"
                      >
                        <FileCheck2 size={12} />
                        Ver Receipt 3.0
                      </button>
                    </div>
                  </div>

                  {universalResult.pendingApprovalId && (
                    <div className="rounded-lg border border-amber-400/35 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-100">
                      Pausada esperando aprobación humana:{' '}
                      <span className="font-mono">{universalResult.pendingApprovalId}</span>. Revisa el bloque de aprobaciones pendientes abajo.
                    </div>
                  )}

                  {universalResult.artifactsCreated.length > 0 && (
                    <div className="rounded-lg border border-emerald-400/25 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-200 break-words">
                      Artefactos creados: {universalResult.artifactsCreated.join(', ')}
                    </div>
                  )}

                  {universalResult.blockedTools && universalResult.blockedTools.length > 0 && (
                    <div className="rounded-lg border border-rose-400/25 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-200 space-y-1">
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-rose-300">
                        Herramientas bloqueadas en ejecución ({universalResult.blockedTools.length})
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {universalResult.blockedTools.map((bt) => (
                          <span
                            key={bt.id}
                            title={bt.reason}
                            className="rounded border border-rose-400/30 bg-rose-500/15 px-2 py-0.5 font-mono text-[10px] text-rose-100"
                          >
                            {bt.id} ({bt.riskLevel})
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  {universalResult.browserVerificationStages &&
                    universalResult.browserVerificationStages.length > 0 && (
                      <div className="space-y-1.5 text-xs">
                        <div className="text-[10px] uppercase tracking-wider text-slate-400">
                          Etapas de verificación web
                        </div>
                        <div className="flex flex-wrap gap-2">
                          {universalResult.browserVerificationStages.map((bv, idx) => (
                            <span
                              key={`${bv.url}-${idx}`}
                              className="rounded-md border border-cyan-400/30 bg-cyan-500/10 px-2.5 py-1 text-[11px] text-cyan-200"
                            >
                              {bv.stage}: {bv.url}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}

                  <div className="space-y-2">
                    {universalResult.steps.map((st) => (
                      <div
                        key={st.stepId}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-white/[0.03] px-3.5 py-2.5 text-xs"
                      >
                        <div className="min-w-0 flex-1 break-words text-slate-200">
                          <span className="font-semibold text-violet-200">{st.engine}</span>
                          <span className="mx-1.5 text-slate-500">·</span>
                          <span>{st.action}</span>
                          {(st.output || st.error) && (
                            <div className="mt-1 text-[11px] text-slate-400">
                              {st.output || st.error}
                            </div>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <span className="tabular-nums text-[10px] text-slate-400">
                            {st.evidenceCount} ev · {st.durationMs} ms
                          </span>
                          <span
                            className={`rounded border px-2 py-0.5 text-[10px] font-semibold ${statusPillClasses(st.status)}`}
                          >
                            {st.status}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* Skill Engine 3.0 evidence */}
                  {universalResult.skillExecutions && universalResult.skillExecutions.length > 0 && (
                    <div className="space-y-2 border-t border-white/10 pt-3">
                      <div className="text-[10px] uppercase tracking-wider text-emerald-200">
                        Ciclo de vida real de Skills ({universalResult.skillExecutions.length})
                      </div>
                      <div className="grid gap-2.5 sm:grid-cols-2">
                        {universalResult.skillExecutions.map((sk) => (
                          <div
                            key={sk.executionId}
                            className="rounded-xl border border-white/10 bg-white/[0.03] p-3 text-[11px]"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-semibold text-white">{sk.name}</span>
                              <span
                                className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${statusPillClasses(sk.state)}`}
                              >
                                {sk.state}
                              </span>
                            </div>
                            <div className="mt-1.5 text-slate-400">
                              Verificada: {sk.verifiedUsed ? 'Sí' : 'No'} · Evidencias:{' '}
                              {sk.evidences?.length || 0}
                            </div>
                            {sk.blockedReason && (
                              <div className="mt-1 text-rose-300">{sk.blockedReason}</div>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Multi-Agent DAG 3.0 summary */}
                  {universalResult.multiAgentReport && (
                    <div className="space-y-2 border-t border-white/10 pt-3">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                        <span className="uppercase tracking-wider text-violet-200">
                          Multi-Agent DAG 3.0 · {universalResult.multiAgentReport.wavesCount} ola(s) ·{' '}
                          {universalResult.multiAgentReport.completedSubtasks}/
                          {universalResult.multiAgentReport.totalSubtasks} OK
                        </span>
                        {universalResult.multiAgentReport.blockedSubtasks ? (
                          <span className="text-amber-200">
                            {universalResult.multiAgentReport.blockedSubtasks} bloqueada(s)
                          </span>
                        ) : null}
                      </div>
                      <div className="grid gap-2.5 sm:grid-cols-2">
                        {universalResult.multiAgentReport.subtaskResults.map((sr) => (
                          <div
                            key={sr.subtaskId}
                            className="rounded-xl border border-white/10 bg-white/[0.03] p-3 text-[11px]"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="min-w-0 truncate font-semibold text-white">
                                {sr.agentName}
                              </span>
                              <span
                                className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-semibold ${statusPillClasses(sr.status)}`}
                              >
                                {sr.status}
                              </span>
                            </div>
                            <div className="mt-1.5 text-slate-400">
                              ola {sr.waveIndex} · {sr.executionMode || 'n/a'} · {sr.durationMs} ms
                              {sr.providerUsed ? ` · ${sr.providerUsed}` : ''}
                            </div>
                            {sr.toolUsed && (
                              <div className="mt-1 font-mono text-[10px] text-cyan-200/85">
                                Tool: {sr.toolUsed}
                              </div>
                            )}
                            {sr.phaseTrace && sr.phaseTrace.length > 0 && (
                              <div className="mt-1.5 break-words text-[10px] text-slate-400">
                                Fases: {sr.phaseTrace.map((p) => p.phase).join(' → ')}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Active Receipt 3.0 Inspector */}
            {activeReceipt && (
              <div ref={receiptSectionRef}>
                <AutonomousReceiptPanel
                  receipt={activeReceipt}
                  onClose={() => setActiveReceipt(null)}
                />
              </div>
            )}

            {/* Approvals are rendered prominently right beneath KPIs and inside the dedicated Aprobaciones tab */}

            {/* MINATO 4.6.0 Real Execution Telemetry */}
            {v46Stats && (
              <div className="glass-card rounded-2xl p-5 sm:p-6">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-white">
                    Ejecución Real & Telemetría (MINATO 4.6.0)
                  </span>
                  <span className="text-xs text-slate-400">
                    Readiness y evidencias verificables directamente del backend
                  </span>
                </div>
                <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-5 sm:gap-5">
                  <div className="flex h-full flex-col justify-between rounded-xl border border-white/10 bg-black/25 p-4">
                    <div className="text-[10px] uppercase tracking-wider text-slate-400">
                      Dispatcher 3.0
                    </div>
                    <div className="mt-2 font-display text-xl font-semibold text-cyan-300">
                      {v46Stats.toolsReadyCount} READY
                    </div>
                    <div className="mt-1.5 text-[11px] text-slate-400">
                      {v46Stats.toolsUnavailableCount} no disp. · {v46Stats.dispatchesCount} ejecuciones
                    </div>
                  </div>
                  <div className="flex h-full flex-col justify-between rounded-xl border border-white/10 bg-black/25 p-4">
                    <div className="text-[10px] uppercase tracking-wider text-slate-400">
                      Multi-Agent 3.0
                    </div>
                    <div className="mt-2 font-display text-xl font-semibold text-violet-300">
                      {v46Stats.multiAgentRunsCount}
                    </div>
                    <div className="mt-1.5 text-[11px] text-slate-400">
                      {v46Stats.simulatedRunsCount > 0
                        ? `${v46Stats.simulatedRunsCount} simulada(s)`
                        : 'ejecuciones DAG auditadas'}
                    </div>
                  </div>
                  <div className="flex h-full flex-col justify-between rounded-xl border border-white/10 bg-black/25 p-4">
                    <div className="text-[10px] uppercase tracking-wider text-slate-400">
                      Skill Engine 3.0
                    </div>
                    <div className="mt-2 font-display text-xl font-semibold text-emerald-300">
                      {v46Stats.skillsVerifiedCount} verif.
                    </div>
                    <div className="mt-1.5 text-[11px] text-slate-400">
                      {v46Stats.skillRunsCount} ciclos de vida auditados
                    </div>
                  </div>
                  <div className="flex h-full flex-col justify-between rounded-xl border border-white/10 bg-black/25 p-4">
                    <div className="text-[10px] uppercase tracking-wider text-slate-400">
                      ProviderRegistry
                    </div>
                    <div className="mt-2 font-display text-xl font-semibold text-slate-100">
                      {providerStatus ? providerStatus.availableProviders.length : '—'} activos
                    </div>
                    <div className="mt-1.5 truncate text-[11px] text-slate-400">
                      {providerStatus
                        ? providerStatus.availableProviders.length > 0
                          ? providerStatus.availableProviders.join(', ')
                          : 'solo herramientas locales'
                        : 'consultando /api/status'}
                    </div>
                  </div>
                  <div className="flex h-full flex-col justify-between rounded-xl border border-white/10 bg-black/25 p-4">
                    <div className="text-[10px] uppercase tracking-wider text-slate-400">
                      computer-use-linux
                    </div>
                    <div className="mt-2 text-sm font-semibold text-slate-100">
                      {v46Stats.workerStage}
                    </div>
                    <div className="mt-1.5 text-[11px] text-slate-400">
                      {v46Stats.workerRealBinaryVerified
                        ? 'binario Rust verificado'
                        : v46Stats.workerDetected
                          ? 'binario detectado (no verificado)'
                          : 'worker externo ausente'}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Two-column layout: Live Activity / SSE + Execution History with Receipt 3.0 */}
            <div className="grid grid-cols-1 gap-5 xl:grid-cols-2">
              <div className="glass-card flex h-full flex-col rounded-2xl p-5 sm:p-6">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="flex items-center gap-2 text-sm font-semibold text-white">
                    <Activity size={16} className="text-cyan-300" /> Actividad reciente & Stream
                  </span>
                  <span className="text-[11px] text-slate-400">
                    Perfil: {snapshot.limits.description}
                  </span>
                </div>

                {liveEvents.length > 0 && (
                  <div className="mt-4 rounded-xl border border-emerald-400/20 bg-emerald-500/5 p-3 space-y-1.5">
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-emerald-200">
                      Últimos eventos SSE en tiempo real
                    </div>
                    {liveEvents.slice(0, 4).map((ev) => (
                      <div
                        key={ev.eventId}
                        className="flex items-center justify-between gap-2 text-[11px] text-emerald-100/90"
                      >
                        <span className="min-w-0 truncate">{ev.summary}</span>
                        <span className="shrink-0 font-mono text-[10px] text-emerald-300/75">
                          {new Date(ev.timestamp).toLocaleTimeString()}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                <div className="mt-4 flex-1 space-y-2.5">
                  {snapshot.recentActivity.length === 0 ? (
                    <div className="py-8 text-center text-xs text-slate-400">
                      Sin actividad autónoma registrada aún.
                    </div>
                  ) : (
                    snapshot.recentActivity.slice(0, 7).map((a) => (
                      <div
                        key={a.id}
                        className="flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-white/[0.03] px-3.5 py-3 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <div>
                            <span className="font-semibold text-violet-200">{a.engine}</span>
                            <span className="mx-1.5 text-slate-500">·</span>
                            <span className="text-slate-200">{a.action}</span>
                          </div>
                          <div className="mt-1 truncate text-[11px] text-slate-400">{a.detail}</div>
                        </div>
                        <span
                          className={`shrink-0 rounded-md border px-2 py-0.5 text-[10px] font-semibold ${statusPillClasses(a.status)}`}
                        >
                          {a.status}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div className="glass-card flex h-full flex-col rounded-2xl p-5 sm:p-6">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="flex items-center gap-2 text-sm font-semibold text-white">
                    <FileCheck2 size={16} className="text-violet-300" /> Historial & Evidencias ({tasks.length})
                  </span>
                  <button
                    type="button"
                    onClick={() => setSubTab('logs')}
                    className="text-[11px] font-medium text-cyan-300 transition hover:text-cyan-200"
                  >
                    Ver todo →
                  </button>
                </div>

                <div className="mt-4 flex-1 space-y-2.5">
                  {tasks.length === 0 ? (
                    <div className="py-8 text-center text-xs text-slate-400">
                      No hay ejecuciones verificables registradas todavía.
                    </div>
                  ) : (
                    tasks.slice(0, 6).map((t) => (
                      <div
                        key={t.id}
                        className="flex flex-col gap-2.5 rounded-xl border border-white/10 bg-black/25 p-3.5 text-xs"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="break-words font-semibold text-white">{t.goal}</div>
                            <div className="mt-1 text-[11px] text-slate-400">
                              {t.agentName} · {t.engine} · {t.durationMs} ms · {t.evidences.length} ev
                            </div>
                          </div>
                          <span
                            className={`shrink-0 rounded-md border px-2 py-0.5 text-[10px] font-semibold ${statusPillClasses(t.status)}`}
                          >
                            {t.status}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1 text-[11px] text-slate-400">
                            {t.verified ? (
                              <CheckCircle2 size={12} className="text-emerald-400" />
                            ) : (
                              <XCircle size={12} className="text-amber-400" />
                            )}
                            {t.verified ? 'Verificado' : 'Sin verificación completa'}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleOpenReceipt(t.id)}
                            disabled={receiptLoadingId === t.id}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-400/35 bg-cyan-500/15 px-2.5 py-1 text-[11px] font-medium text-cyan-200 transition hover:bg-cyan-500/25 disabled:opacity-50"
                          >
                            {receiptLoadingId === t.id ? (
                              <Loader2 size={11} className="animate-spin" />
                            ) : (
                              <FileCheck2 size={11} />
                            )}
                            Receipt 3.0
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>

            {/* External Repository Audit Matrix */}
            {repoAudit.length > 0 && (
              <div className="glass-card rounded-2xl p-5 sm:p-6">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-white">
                    Auditoría de repositorios externos ({repoAudit.length})
                  </span>
                  <span className="text-xs text-slate-400">Estado real en workspace</span>
                </div>
                <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3 sm:gap-5">
                  {repoAudit.map((repo) => (
                    <div
                      key={repo.name}
                      className="flex h-full flex-col space-y-2 rounded-xl border border-white/10 bg-black/25 p-4 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-white">{repo.name}</span>
                        <span
                          className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-semibold ${statusPillClasses(repo.auditStatus === 'AUDITED' ? 'COMPLETED' : repo.status === 'NOT_PRESENT' ? 'PENDING' : 'COMPLETED')}`}
                        >
                          {repo.auditStatus === 'AUDITED' ? 'AUDITED' : repo.status}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-400">
                        Licencia: {repo.license}
                        {typeof repo.fileCount === 'number'
                          ? ` · ${repo.fileCount.toLocaleString()} archivos`
                          : ''}
                        {` · ${repo.hardwareFit}`}
                      </div>
                      {repo.stack && (
                        <div className="text-[11px] text-cyan-200/85">{repo.stack}</div>
                      )}
                      <div className="flex-1 text-[11px] leading-relaxed text-slate-300">
                        {repo.decision}
                      </div>
                      {repo.integrationProposal && (
                        <div className="text-[10px] text-slate-400">{repo.integrationProposal}</div>
                      )}
                      {repo.url && /^https?:\/\//i.test(repo.url) && (
                        <a
                          href={repo.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-block break-all text-[10px] text-cyan-300 underline decoration-cyan-500/40 hover:text-cyan-200"
                        >
                          {repo.url}
                        </a>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* DEDICATED APPROVALS TAB */}
        {subTab === 'approvals' && (
          <div className="space-y-7">
            <div className="glass-card rounded-2xl p-5 sm:p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="flex items-center gap-2 text-sm font-semibold text-white">
                    <ShieldAlert size={16} className="text-amber-300" />
                    Centro de Aprobaciones ({pendingApprovalsCount} pendiente(s))
                  </h2>
                  <p className="mt-1 text-xs text-slate-400">
                    Inspecciona agente, herramientas, riesgo, recursos afectados y tarea vinculada antes de autorizar o rechazar. Ninguna operación sensible se ejecuta automáticamente.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void loadDashboard()}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-amber-400/35 bg-amber-500/15 px-3.5 py-2 text-xs font-semibold text-amber-200 transition hover:bg-amber-500/25"
                >
                  <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
                  Actualizar solicitudes
                </button>
              </div>

              <div className="flex flex-wrap gap-2">
                {(
                  [
                    { id: 'pending', label: `Pendientes (${pendingApprovals.length})` },
                    { id: 'approved', label: 'Aprobadas' },
                    { id: 'rejected', label: 'Rechazadas' },
                    { id: 'expired', label: 'Expiradas' },
                    { id: 'all', label: `Todas (${approvals.length})` },
                  ] as const
                ).map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setApprovalFilter(f.id)}
                    className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
                      approvalFilter === f.id
                        ? 'border-amber-400/50 bg-amber-500/20 text-amber-100'
                        : 'border-white/10 bg-white/[0.04] text-slate-300 hover:border-white/25 hover:text-white'
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>

              {approvalError && (
                <div className="rounded-xl border border-rose-400/40 bg-rose-500/15 px-4 py-3 text-xs text-rose-100">
                  {approvalError}
                </div>
              )}

              {filteredApprovals.length === 0 ? (
                <div className="py-10 text-center text-xs text-slate-400">
                  No hay solicitudes en el filtro seleccionado ({approvalFilter}).
                </div>
              ) : (
                <div className="space-y-3">
                  {filteredApprovals.map((apr) => {
                    const isSelected = selectedApproval?.id === apr.id;
                    return (
                      <div
                        key={apr.id}
                        role="button"
                        tabIndex={0}
                        onClick={() => void handleOpenApprovalDetail(apr.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            void handleOpenApprovalDetail(apr.id);
                          }
                        }}
                        className={`flex cursor-pointer flex-col gap-3 rounded-xl border p-4 transition sm:flex-row sm:items-center sm:justify-between ${
                          isSelected
                            ? 'border-amber-400/60 bg-amber-500/10'
                            : 'border-white/10 bg-black/25 hover:border-amber-400/35 hover:bg-white/[0.04]'
                        }`}
                      >
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-xs font-semibold text-white">{apr.title}</span>
                            <span className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase ${statusPillClasses(apr.status)}`}>
                              {apr.status}
                            </span>
                            <span className="rounded border border-white/15 bg-white/5 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-slate-200">
                              {apr.riskLevel}
                            </span>
                            <span className="font-mono text-[10px] text-slate-400">{apr.id}</span>
                          </div>
                          <div className="break-words text-[11px] text-slate-300">
                            {apr.description}
                          </div>
                          <div className="text-[11px] text-slate-400">
                            Categoría: <span className="font-mono text-violet-200">{apr.category}</span> · Recurso:{' '}
                            <span className="font-mono text-cyan-200">{apr.target}</span> ·{' '}
                            {new Date(apr.createdAt).toLocaleString()}
                          </div>
                        </div>
                        <div
                          className="flex shrink-0 flex-wrap gap-2"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            onClick={() => void handleOpenApprovalDetail(apr.id)}
                            className="rounded-lg border border-cyan-400/40 bg-cyan-500/15 px-3 py-1.5 text-xs font-semibold text-cyan-200 transition hover:bg-cyan-500/25"
                          >
                            {approvalLoadingId === apr.id ? 'Cargando...' : 'Ver detalle'}
                          </button>
                          {apr.status === 'pending' && (
                            <>
                              <button
                                type="button"
                                disabled={resolvingApprovalId === apr.id}
                                onClick={() => void handleResolveApproval(apr.id, 'approved')}
                                className="rounded-lg border border-emerald-400/40 bg-emerald-500/20 px-3 py-1.5 text-xs font-semibold text-emerald-200 transition hover:bg-emerald-500/30 disabled:opacity-50"
                              >
                                Aprobar
                              </button>
                              <button
                                type="button"
                                disabled={resolvingApprovalId === apr.id}
                                onClick={() => void handleResolveApproval(apr.id, 'rejected')}
                                className="rounded-lg border border-rose-400/40 bg-rose-500/20 px-3 py-1.5 text-xs font-semibold text-rose-200 transition hover:bg-rose-500/30 disabled:opacity-50"
                              >
                                Rechazar
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {selectedApproval && (
              <div ref={approvalSectionRef}>
                <AutonomousApprovalPanel
                  approval={selectedApproval}
                  busy={resolvingApprovalId === selectedApproval.id}
                  error={approvalError}
                  executing={executing}
                  onClose={() => setSelectedApproval(null)}
                  onApprove={(id) => void handleResolveApproval(id, 'approved')}
                  onReject={(id) => void handleResolveApproval(id, 'rejected')}
                  onOpenReceipt={(taskId) => void handleOpenReceipt(taskId)}
                  onExecuteApproved={(apr) => void handleExecuteWithApproval(apr)}
                />
              </div>
            )}

            {activeReceipt && (
              <div ref={receiptSectionRef}>
                <AutonomousReceiptPanel
                  receipt={activeReceipt}
                  onClose={() => setActiveReceipt(null)}
                />
              </div>
            )}
          </div>
        )}

        {/* COMPUTER USE */}
        {subTab === 'computer-use' && (
          <div className="space-y-7">
            <div className="glass-card rounded-2xl p-5 sm:p-6 space-y-5">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="min-w-0">
                  <h2 className="text-sm font-semibold text-white">
                    Entorno Linux / Kubuntu KDE Plasma 6 Wayland
                  </h2>
                  <p className="mt-1.5 text-xs text-slate-400">
                    Sondeo real del host — nunca simula clics ni utiliza xdotool como solución universal en Wayland.
                  </p>
                </div>
                <div className="flex flex-wrap gap-2.5">
                  <button
                    type="button"
                    onClick={() => handleDesktopAction('probe')}
                    className="rounded-xl border border-cyan-400/40 bg-cyan-500/15 px-3.5 py-2 text-xs font-medium text-cyan-200 transition hover:bg-cyan-500/25"
                  >
                    Resondear entorno
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDesktopAction('list_windows')}
                    className="rounded-xl border border-violet-400/40 bg-violet-500/15 px-3.5 py-2 text-xs font-medium text-violet-200 transition hover:bg-violet-500/25"
                  >
                    Listar ventanas
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDesktopAction('atspi_tree')}
                    className="rounded-xl border border-violet-400/30 bg-violet-500/10 px-3.5 py-2 text-xs font-medium text-violet-200 transition hover:bg-violet-500/20"
                  >
                    Árbol AT-SPI
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDesktopAction('screenshot')}
                    className="rounded-xl border border-white/15 bg-white/5 px-3.5 py-2 text-xs font-medium text-slate-200 transition hover:bg-white/10"
                  >
                    Capturar pantalla
                  </button>
                </div>
              </div>

              {/* Real computer-use-linux MCP Worker Status */}
              {linuxWorker && (
                <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-white/10 bg-black/25 p-4 text-xs">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-white">Worker MCP computer-use-linux</span>
                      <span
                        className={`rounded border px-2 py-0.5 text-[10px] font-semibold ${statusPillClasses(linuxWorker.verified ? 'VERIFIED' : linuxWorker.detected ? 'PARTIAL' : 'UNAVAILABLE')}`}
                      >
                        {linuxWorker.stage}
                      </span>
                      {linuxWorker.protocolTestOnly && (
                        <span className="rounded border border-amber-400/35 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-200">
                          Protocol test only
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-slate-400">
                      {linuxWorker.isRealBinaryVerified
                        ? `Binario real verificado (${linuxWorker.binaryPath || 'PATH'}) · ${linuxWorker.toolsCount} tool(s)`
                        : linuxWorker.lastError || 'Binario Rust externo no instalado en este host.'}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={handleConnectLinuxWorker}
                    disabled={loading}
                    className="shrink-0 rounded-xl border border-cyan-400/40 bg-cyan-500/15 px-3.5 py-2 text-xs font-semibold text-cyan-200 transition hover:bg-cyan-500/25 disabled:opacity-50"
                  >
                    Probar conexión worker
                  </button>
                </div>
              )}

              <div className="rounded-xl border border-white/10 bg-black/25 p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-white">
                    Control de puntero (Wayland / ydotool — requiere aprobación)
                  </span>
                  <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-300">
                    <select
                      value={coordSpace}
                      onChange={(e) => setCoordSpace(e.target.value as 'logical' | 'physical')}
                      className="rounded-lg border border-white/15 bg-black/40 px-2.5 py-1.5 text-[11px] text-white"
                    >
                      <option value="logical">Coordenadas lógicas</option>
                      <option value="physical">Coordenadas físicas</option>
                    </select>
                    <label className="flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={verifyVisual}
                        onChange={(e) => setVerifyVisual(e.target.checked)}
                        className="accent-cyan-400"
                      />
                      Verificar diff visual
                    </label>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-6">
                  <input
                    type="number"
                    value={ptrX}
                    onChange={(e) => setPtrX(e.target.value)}
                    placeholder="X"
                    className="rounded-lg border border-white/15 bg-black/40 px-3 py-2 text-xs text-white"
                  />
                  <input
                    type="number"
                    value={ptrY}
                    onChange={(e) => setPtrY(e.target.value)}
                    placeholder="Y"
                    className="rounded-lg border border-white/15 bg-black/40 px-3 py-2 text-xs text-white"
                  />
                  <input
                    type="number"
                    value={dragToX}
                    onChange={(e) => setDragToX(e.target.value)}
                    placeholder="Destino X"
                    className="rounded-lg border border-white/15 bg-black/40 px-3 py-2 text-xs text-white"
                  />
                  <input
                    type="number"
                    value={dragToY}
                    onChange={(e) => setDragToY(e.target.value)}
                    placeholder="Destino Y"
                    className="rounded-lg border border-white/15 bg-black/40 px-3 py-2 text-xs text-white"
                  />
                  <select
                    value={scrollDir}
                    onChange={(e) =>
                      setScrollDir(e.target.value as 'up' | 'down' | 'left' | 'right')
                    }
                    className="rounded-lg border border-white/15 bg-black/40 px-3 py-2 text-xs text-white"
                  >
                    <option value="down">Scroll abajo</option>
                    <option value="up">Scroll arriba</option>
                    <option value="left">Scroll izq.</option>
                    <option value="right">Scroll der.</option>
                  </select>
                  <input
                    type="number"
                    value={scrollAmount}
                    onChange={(e) => setScrollAmount(e.target.value)}
                    min={1}
                    max={20}
                    placeholder="Pasos"
                    className="rounded-lg border border-white/15 bg-black/40 px-3 py-2 text-xs text-white"
                  />
                </div>
                <div className="flex flex-wrap gap-2">
                  {[
                    {
                      label: 'Mover',
                      fn: () => handleDesktopAction('mouse_move', { x: Number(ptrX), y: Number(ptrY) }),
                    },
                    {
                      label: 'Clic izq.',
                      fn: () => handleDesktopAction('click', { x: Number(ptrX), y: Number(ptrY) }),
                    },
                    {
                      label: 'Doble clic',
                      fn: () =>
                        handleDesktopAction('double_click', { x: Number(ptrX), y: Number(ptrY) }),
                    },
                    {
                      label: 'Clic der.',
                      fn: () =>
                        handleDesktopAction('right_click', { x: Number(ptrX), y: Number(ptrY) }),
                    },
                    {
                      label: 'Scroll',
                      fn: () =>
                        handleDesktopAction('scroll', {
                          direction: scrollDir,
                          amount: Number(scrollAmount) || 3,
                        }),
                    },
                    {
                      label: 'Arrastrar',
                      fn: () =>
                        handleDesktopAction('drag', {
                          from: { x: Number(ptrX), y: Number(ptrY) },
                          to: { x: Number(dragToX), y: Number(dragToY) },
                        }),
                    },
                  ].map((btn) => (
                    <button
                      key={btn.label}
                      type="button"
                      onClick={btn.fn}
                      className="rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-[11px] font-medium text-slate-200 transition hover:border-cyan-400/40 hover:bg-cyan-500/10"
                    >
                      {btn.label}
                    </button>
                  ))}
                </div>
              </div>

              {desktopProbe?.displayGeometry && (
                <div className="rounded-xl border border-cyan-400/20 bg-cyan-500/5 px-4 py-3 text-xs text-cyan-100">
                  Geometría ({desktopProbe.displayGeometry.source}):{' '}
                  {desktopProbe.displayGeometry.logicalWidth}×
                  {desktopProbe.displayGeometry.logicalHeight} lógico ·{' '}
                  {desktopProbe.displayGeometry.physicalWidth}×
                  {desktopProbe.displayGeometry.physicalHeight} físico · escala{' '}
                  {desktopProbe.displayGeometry.scaleFactor}x ·{' '}
                  {desktopProbe.displayGeometry.monitors.length} monitor(es).
                </div>
              )}

              {desktopResult && (
                <pre className="max-h-56 overflow-auto rounded-xl border border-white/10 bg-black/40 p-4 font-mono text-[11px] text-cyan-200">
                  {desktopResult}
                </pre>
              )}

              {desktopProbe && (
                <div className="space-y-5">
                  <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                    <div className="rounded-xl border border-white/10 bg-black/25 p-4">
                      <div className="text-[10px] uppercase tracking-wider text-slate-400">Sesión</div>
                      <div className="mt-1.5 text-sm font-semibold text-white">
                        {desktopProbe.sessionType}
                      </div>
                    </div>
                    <div className="rounded-xl border border-white/10 bg-black/25 p-4">
                      <div className="text-[10px] uppercase tracking-wider text-slate-400">Escritorio</div>
                      <div className="mt-1.5 text-sm font-semibold text-white">
                        {desktopProbe.desktop}
                      </div>
                    </div>
                    <div className="rounded-xl border border-white/10 bg-black/25 p-4">
                      <div className="text-[10px] uppercase tracking-wider text-slate-400">Wayland</div>
                      <div className="mt-1.5 text-sm font-semibold text-white">
                        {desktopProbe.isWayland ? 'Sí' : 'No'}
                      </div>
                    </div>
                    <div className="rounded-xl border border-white/10 bg-black/25 p-4">
                      <div className="text-[10px] uppercase tracking-wider text-slate-400">
                        Display gráfico
                      </div>
                      <div className="mt-1.5 text-sm font-semibold text-white">
                        {desktopProbe.hasDisplaySession ? 'Disponible' : 'Headless'}
                      </div>
                    </div>
                  </div>

                  {desktopProbe.requirements.length > 0 && (
                    <div className="rounded-xl border border-amber-400/30 bg-amber-500/10 p-4 text-xs text-amber-100">
                      <div className="font-semibold">Requisitos reales detectados:</div>
                      <ul className="mt-2 list-disc space-y-1.5 pl-5 text-[11px] text-amber-200/90">
                        {desktopProbe.requirements.map((r, i) => (
                          <li key={i}>{r}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                    {desktopProbe.tools.map((t) => (
                      <div
                        key={t.name}
                        className="flex items-start justify-between gap-3 rounded-xl border border-white/10 bg-white/[0.03] p-4 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="font-mono font-semibold text-white">{t.name}</div>
                          <div className="mt-1 text-[11px] text-slate-400">{t.purpose}</div>
                        </div>
                        {t.available ? (
                          <CheckCircle2 size={16} className="shrink-0 text-emerald-400" />
                        ) : (
                          <CircleSlash size={16} className="shrink-0 text-slate-500" />
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* BROWSER AUTOMATION */}
        {subTab === 'browser' && (
          <div className="space-y-7">
            <div className="glass-card rounded-2xl p-5 sm:p-6 space-y-5">
              <div className="flex flex-col gap-3 sm:flex-row">
                <input
                  type="url"
                  value={browserUrl}
                  onChange={(e) => setBrowserUrl(e.target.value)}
                  placeholder="https://..."
                  className="field-input flex-1 rounded-xl px-4 py-2.5 text-xs text-white placeholder:text-slate-500"
                />
                <button
                  type="button"
                  onClick={handleOpenUrl}
                  disabled={loading}
                  className="flex shrink-0 items-center justify-center gap-2 rounded-xl border border-cyan-400/40 bg-cyan-500/20 px-4 py-2.5 text-xs font-semibold text-cyan-200 transition hover:bg-cyan-500/30 disabled:opacity-50"
                >
                  {loading ? <Loader2 size={13} className="animate-spin" /> : <ExternalLink size={13} />}
                  Abrir y extraer
                </button>
              </div>

              <div className="flex flex-col gap-3 sm:flex-row">
                <input
                  type="text"
                  value={researchQuery}
                  onChange={(e) => setResearchQuery(e.target.value)}
                  placeholder="Ej: 5 cursos gratuitos de Python para principiantes"
                  className="field-input flex-1 rounded-xl px-4 py-2.5 text-xs text-white placeholder:text-slate-500"
                />
                <button
                  type="button"
                  onClick={handleResearch}
                  disabled={loading}
                  className="flex shrink-0 items-center justify-center gap-2 rounded-xl border border-violet-400/40 bg-violet-500/20 px-4 py-2.5 text-xs font-semibold text-violet-200 transition hover:bg-violet-500/30 disabled:opacity-50"
                >
                  <Search size={13} />
                  Investigar y comparar
                </button>
              </div>

              <div className="rounded-xl border border-white/10 bg-black/25 p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-white">
                    Endpoints locales loopback (CDP / Firefox WebDriver)
                  </span>
                  {browserStatus && (
                    <div className="flex flex-wrap gap-1.5 text-[10px]">
                      <span
                        className={`rounded border px-2 py-0.5 font-semibold ${browserStatus.cdpEndpoint.connected ? 'border-emerald-400/35 bg-emerald-500/15 text-emerald-200' : 'border-white/10 text-slate-400'}`}
                      >
                        CDP {browserStatus.cdpEndpoint.connected ? 'ON' : 'OFF'}
                      </span>
                      <span
                        className={`rounded border px-2 py-0.5 font-semibold ${browserStatus.firefoxWebDriver.connected ? 'border-emerald-400/35 bg-emerald-500/15 text-emerald-200' : 'border-white/10 text-slate-400'}`}
                      >
                        WebDriver {browserStatus.firefoxWebDriver.connected ? 'ON' : 'OFF'}
                      </span>
                      <span className="rounded border border-white/10 px-2 py-0.5 text-slate-300">
                        Sesión real:{' '}
                        {browserStatus.interactiveCapabilities.realBrowserSession ? 'Sí' : 'No (HTTP/DOM)'}
                      </span>
                    </div>
                  )}
                </div>
                <div className="grid gap-3 sm:grid-cols-3">
                  <input
                    type="url"
                    value={cdpEndpointInput}
                    onChange={(e) => setCdpEndpointInput(e.target.value)}
                    placeholder="http://127.0.0.1:9222"
                    className="rounded-lg border border-white/15 bg-black/40 px-3 py-2 text-xs text-white"
                  />
                  <input
                    type="url"
                    value={wdEndpointInput}
                    onChange={(e) => setWdEndpointInput(e.target.value)}
                    placeholder="http://127.0.0.1:4444"
                    className="rounded-lg border border-white/15 bg-black/40 px-3 py-2 text-xs text-white"
                  />
                  <button
                    type="button"
                    onClick={handleConfigureBrowserEndpoints}
                    disabled={loading}
                    className="rounded-lg border border-cyan-400/40 bg-cyan-500/15 px-3 py-2 text-xs font-semibold text-cyan-200 transition hover:bg-cyan-500/25 disabled:opacity-50"
                  >
                    Guardar y sondear
                  </button>
                </div>
              </div>

              {browserStatus && (
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                  {browserStatus.localBrowsers.map((b) => (
                    <div
                      key={b.binary}
                      className="rounded-xl border border-white/10 bg-black/25 p-4 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-white">{b.name}</span>
                        <span
                          className={`text-[10px] font-semibold ${b.available ? 'text-emerald-300' : 'text-slate-500'}`}
                        >
                          {b.available ? 'Instalado' : 'No detectado'}
                        </span>
                      </div>
                      <div className="mt-2 text-[11px] leading-relaxed text-slate-400">{b.note}</div>
                    </div>
                  ))}
                </div>
              )}

              <div className="rounded-xl border border-white/10 bg-black/25 p-4 space-y-3">
                <div className="text-xs font-semibold text-white">
                  Acciones interactivas sobre pestaña seleccionada
                </div>
                <div className="grid gap-3 sm:grid-cols-3">
                  <select
                    value={selectedTabId}
                    onChange={(e) => setSelectedTabId(e.target.value)}
                    className="rounded-lg border border-white/15 bg-black/40 px-3 py-2 text-xs text-white"
                  >
                    <option value="">(Auto / sin pestaña)</option>
                    {browserTabs.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.title || t.url}
                      </option>
                    ))}
                  </select>
                  <input
                    type="text"
                    value={actionSelector}
                    onChange={(e) => setActionSelector(e.target.value)}
                    placeholder="Selector CSS o texto de enlace"
                    className="rounded-lg border border-white/15 bg-black/40 px-3 py-2 text-xs text-white"
                  />
                  <input
                    type="text"
                    value={actionText}
                    onChange={(e) => setActionText(e.target.value)}
                    placeholder="Texto para escribir (type)"
                    className="rounded-lg border border-white/15 bg-black/40 px-3 py-2 text-xs text-white"
                  />
                </div>
                <div className="flex flex-wrap gap-2">
                  {[
                    { label: 'Atrás', action: 'back', extra: {} },
                    { label: 'Adelante', action: 'forward', extra: {} },
                    { label: 'Recargar', action: 'reload', extra: {} },
                    { label: 'Scroll ↓', action: 'scroll', extra: { direction: 'down', amount: 400 } },
                    { label: 'Scroll ↑', action: 'scroll', extra: { direction: 'up', amount: 400 } },
                    { label: 'Clic', action: 'click', extra: { selector: actionSelector.trim() } },
                    {
                      label: 'Escribir',
                      action: 'type',
                      extra: { selector: actionSelector.trim(), text: actionText },
                    },
                    {
                      label: 'Esperar',
                      action: 'wait',
                      extra: { selector: actionSelector.trim(), timeoutMs: 2500 },
                    },
                    { label: 'DOM', action: 'get_dom', extra: {} },
                    { label: 'Captura', action: 'screenshot', extra: {} },
                    {
                      label: 'Enviar form',
                      action: 'submit_form',
                      extra: { selector: actionSelector.trim() },
                    },
                  ].map((btn) => (
                    <button
                      key={btn.action + btn.label}
                      type="button"
                      onClick={() => handleBrowserAction(btn.action, btn.extra)}
                      disabled={loading}
                      className="rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-[11px] font-medium text-slate-200 transition hover:border-cyan-400/40 hover:bg-cyan-500/10 disabled:opacity-50"
                    >
                      {btn.label}
                    </button>
                  ))}
                </div>
                {browserActionResult && (
                  <pre className="max-h-40 overflow-auto rounded-lg border border-white/10 bg-black/40 p-3 font-mono text-[11px] text-cyan-200">
                    {browserActionResult}
                  </pre>
                )}
              </div>

              {researchReport && (
                <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded-xl border border-violet-400/30 bg-black/45 p-4 font-mono text-[11px] text-slate-200">
                  {researchReport}
                </pre>
              )}
            </div>

            <div className="glass-card rounded-2xl p-5 sm:p-6">
              <h3 className="text-sm font-semibold text-white">
                Pestañas activas ({browserTabs.length})
              </h3>
              <div className="mt-4">
                {browserTabs.length === 0 ? (
                  <div className="py-6 text-center text-xs text-slate-400">
                    Sin pestañas abiertas. Abre una URL arriba para inspeccionar su DOM.
                  </div>
                ) : (
                  <div className="space-y-3">
                    {browserTabs.map((tab) => (
                      <div
                        key={tab.id}
                        onClick={() => setSelectedTabId(tab.id)}
                        className={`cursor-pointer rounded-xl border p-4 transition ${selectedTabId === tab.id ? 'border-cyan-400/50 bg-cyan-500/10' : 'border-white/10 bg-black/25 hover:border-white/25'}`}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="truncate text-xs font-semibold text-white">
                              {tab.title}
                            </div>
                            <div className="mt-0.5 truncate text-[11px] text-cyan-300/80">
                              {tab.url}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleCloseTab(tab.id);
                            }}
                            aria-label="Cerrar pestaña"
                            className="rounded-lg border border-white/10 p-1.5 text-slate-400 transition hover:text-rose-300"
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                        <div className="mt-2.5 text-[11px] text-slate-300">
                          [{tab.engine}] · {tab.linksCount} enlaces · {tab.formsCount} formularios ·{' '}
                          {tab.tablesCount} tablas · {tab.headings.length} encabezados
                          {typeof tab.scrollOffset === 'number'
                            ? ` · scroll ${tab.scrollOffset}px`
                            : ''}
                        </div>
                        {tab.summary && (
                          <p className="mt-1.5 text-[11px] text-slate-400">{tab.summary}</p>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* WORKFLOWS */}
        {subTab === 'workflows' && (
          <div className="space-y-7">
            <div className="grid gap-5 lg:grid-cols-2">
              <div className="glass-card flex h-full flex-col rounded-2xl p-5 sm:p-6 space-y-3.5">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-white">Crear flujo reutilizable</h3>
                  {recording.recording && (
                    <span className="text-[11px] text-rose-300">
                      Grabando ({recording.stepCount})
                    </span>
                  )}
                </div>
                <input
                  type="text"
                  value={newWfName}
                  onChange={(e) => setNewWfName(e.target.value)}
                  placeholder="Nombre del procedimiento..."
                  className="field-input w-full rounded-xl px-4 py-2.5 text-xs text-white placeholder:text-slate-500"
                />
                <input
                  type="url"
                  value={newWfUrl}
                  onChange={(e) => setNewWfUrl(e.target.value)}
                  placeholder="URL inicial del paso browser_open"
                  className="field-input w-full rounded-xl px-4 py-2.5 text-xs text-white placeholder:text-slate-500"
                />
                <button
                  type="button"
                  onClick={handleCreateWorkflow}
                  className="mt-auto inline-flex w-fit items-center gap-2 rounded-xl border border-violet-400/40 bg-violet-500/20 px-4 py-2.5 text-xs font-semibold text-violet-200 transition hover:bg-violet-500/30"
                >
                  <Plus size={13} /> Guardar flujo
                </button>
              </div>

              <div className="glass-card flex h-full flex-col rounded-2xl p-5 sm:p-6 space-y-3.5">
                <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
                  <FolderKanban size={15} className="text-cyan-300" /> Organizar archivos por categoría (Sandbox)
                </h3>
                <p className="text-xs leading-relaxed text-slate-400">
                  Analiza nombres y extensiones sin mover nada hasta recibir aprobación explícita y verifica SHA-256 tras cada movimiento.
                </p>
                <div className="flex gap-2.5">
                  <input
                    type="text"
                    value={orgPath}
                    onChange={(e) => setOrgPath(e.target.value)}
                    placeholder="Ruta relativa en workspace (ej: .)"
                    className="field-input flex-1 rounded-xl px-4 py-2.5 text-xs text-white"
                  />
                  <button
                    type="button"
                    onClick={handleProposeOrganize}
                    className="shrink-0 rounded-xl border border-cyan-400/40 bg-cyan-500/20 px-4 py-2.5 text-xs font-semibold text-cyan-200 transition hover:bg-cyan-500/30"
                  >
                    Analizar
                  </button>
                </div>
                {orgProposal && (
                  <div className="rounded-xl border border-amber-400/30 bg-amber-500/10 p-4 text-xs space-y-2.5">
                    <div className="font-semibold text-amber-200">
                      Propuesta: {orgProposal.proposal.totalFilesScanned} archivo(s) en{' '}
                      {Object.keys(orgProposal.proposal.categories).length} categoría(s)
                    </div>
                    <div className="flex flex-wrap gap-1.5 text-[11px] text-slate-200">
                      {Object.entries(orgProposal.proposal.categories).map(([cat, count]) => (
                        <span
                          key={cat}
                          className="rounded-md border border-white/15 bg-black/30 px-2.5 py-0.5"
                        >
                          {cat}: {count}
                        </span>
                      ))}
                    </div>
                    <button
                      type="button"
                      onClick={handleExecuteOrganize}
                      className="rounded-lg border border-emerald-400/40 bg-emerald-500/20 px-3.5 py-1.5 text-xs font-semibold text-emerald-200 transition hover:bg-emerald-500/30"
                    >
                      Aprobar y ejecutar
                    </button>
                  </div>
                )}
              </div>
            </div>

            {schedulerStatus && (
              <div className="glass-card flex flex-wrap items-center justify-between gap-4 rounded-2xl p-5 sm:p-6 text-xs">
                <div>
                  <div className="font-semibold text-white">
                    Planificador persistente (recuperación tras reinicio)
                  </div>
                  <div className="mt-1 text-[11px] text-slate-400">
                    {schedulerStatus.scheduledActive} flujo(s) programado(s) activo(s) ·{' '}
                    {schedulerStatus.recoveredOverdueCount} atrasado(s) recuperado(s)
                  </div>
                </div>
                {schedulerStatus.schedules.length > 0 && (
                  <div className="flex flex-wrap gap-2 text-[10px]">
                    {schedulerStatus.schedules.map((s) => (
                      <span
                        key={s.id}
                        className={`rounded-md border px-2.5 py-1 ${
                          s.overdue
                            ? 'border-amber-400/35 bg-amber-500/15 text-amber-200'
                            : 'border-cyan-400/30 bg-cyan-500/10 text-cyan-200'
                        }`}
                      >
                        {s.name}: {s.nextRunAt ? new Date(s.nextRunAt).toLocaleTimeString() : 'sin fecha'}
                        {s.overdue ? ' (atrasado)' : ''}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="glass-card rounded-2xl p-5 sm:p-6">
              <h3 className="text-sm font-semibold text-white">
                Flujos guardados ({workflows.length})
              </h3>
              <div className="mt-4">
                {workflows.length === 0 ? (
                  <div className="py-6 text-center text-xs text-slate-400">
                    No hay flujos guardados todavía.
                  </div>
                ) : (
                  <div className="space-y-3">
                    {workflows.map((wf) => (
                      <div
                        key={wf.id}
                        className="flex flex-col gap-3 rounded-xl border border-white/10 bg-black/25 p-4 sm:flex-row sm:items-center sm:justify-between"
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-white">{wf.name}</div>
                          <div className="mt-1 text-[11px] text-slate-400">
                            {wf.steps.length} paso(s) · {wf.runCount} ejecución(es) · Último estado:{' '}
                            {wf.lastStatus || 'N/A'}
                            {wf.nextRunAt ? ` · Próx: ${new Date(wf.nextRunAt).toLocaleString()}` : ''}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleRunWorkflow(wf.id)}
                          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-cyan-400/40 bg-cyan-500/20 px-3.5 py-1.5 text-xs font-semibold text-cyan-200 transition hover:bg-cyan-500/30"
                        >
                          <Play size={12} /> Ejecutar
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {workflowRuns.length > 0 && (
              <div className="glass-card rounded-2xl p-5 sm:p-6">
                <h3 className="text-sm font-semibold text-white">Ejecuciones recientes</h3>
                <div className="mt-4 space-y-3">
                  {workflowRuns.slice(0, 8).map((r) => (
                    <div
                      key={r.id}
                      className="rounded-xl border border-white/10 bg-white/[0.03] px-4 py-3 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-semibold text-white">{r.workflowName}</span>
                        <div className="flex items-center gap-2">
                          {(r.status === 'WAITING_APPROVAL' ||
                            r.status === 'PARTIALLY_COMPLETED' ||
                            r.status === 'FAILED') &&
                            r.checkpoint && (
                              <button
                                type="button"
                                onClick={() => handleResumeRun(r.id, r.pendingApprovalId)}
                                className="rounded-md border border-cyan-400/35 bg-cyan-500/15 px-2.5 py-1 text-[10px] font-semibold text-cyan-200 transition hover:bg-cyan-500/25"
                              >
                                Reanudar desde checkpoint
                              </button>
                            )}
                          <span
                            className={`rounded-md border px-2 py-0.5 text-[10px] font-semibold ${statusPillClasses(r.status)}`}
                          >
                            {r.status}
                          </span>
                        </div>
                      </div>
                      <div className="mt-1.5 text-[11px] text-slate-400">
                        {r.stepResults.length} paso(s) · {r.durationMs} ms
                        {r.checkpoint ? ` · checkpoint paso ${r.checkpoint.nextStepIndex + 1}` : ''}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* TOOL REGISTRY */}
        {subTab === 'tools' && (
          <div className="space-y-7">
            {/* Real Dispatcher 3.0 Tool Readiness */}
            <div className="glass-card rounded-2xl p-5 sm:p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-sm font-semibold text-white">
                    Readiness en vivo — Universal Dispatcher 3.0 ({toolReadiness.length})
                  </h3>
                  <p className="mt-1 text-xs text-slate-400">
                    Sondeo real desde <span className="font-mono text-cyan-200">/api/autonomous/tools/readiness</span>. No reporta READY solo por estar registrada en catálogo.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => loadTools()}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-cyan-400/35 bg-cyan-500/15 px-3.5 py-2 text-xs font-semibold text-cyan-200 transition hover:bg-cyan-500/25"
                >
                  <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
                  Re-sondear readiness
                </button>
              </div>
              {toolReadiness.length === 0 ? (
                <div className="py-5 text-center text-xs text-slate-400">
                  Cargando matriz real de disponibilidad de herramientas...
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  {toolReadiness.map((tr) => (
                    <div
                      key={tr.id}
                      className="flex h-full flex-col rounded-xl border border-white/10 bg-black/25 p-4 text-xs"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className="min-w-0 break-all font-mono font-semibold text-white">
                          {tr.id}
                        </span>
                        <span
                          className={`shrink-0 rounded border px-2 py-0.5 text-[10px] font-semibold ${statusPillClasses(tr.readinessState)}`}
                        >
                          {tr.readinessState}
                        </span>
                      </div>
                      <div className="mt-2 flex flex-wrap gap-2 text-[10px] text-slate-400">
                        {tr.costTier && <span>costo: {tr.costTier}</span>}
                        {typeof tr.successRate === 'number' && (
                          <span>éxito: {Math.round(tr.successRate * 100)}%</span>
                        )}
                      </div>
                      {tr.reason && (
                        <p className="mt-2 text-[11px] leading-relaxed text-slate-300">
                          {tr.reason}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Contextual Tool Selector */}
            <div className="glass-card rounded-2xl p-5 sm:p-6 space-y-4">
              <div>
                <h3 className="text-sm font-semibold text-white">
                  Probar selección contextual (Dispatcher 3.0)
                </h3>
                <p className="mt-1 text-xs text-slate-400">
                  Consulta <span className="font-mono text-cyan-200">/api/autonomous/tools/select</span> para comprobar qué herramientas elige el backend según tu objetivo.
                </p>
              </div>
              <div className="flex flex-col gap-3 sm:flex-row">
                <input
                  type="text"
                  value={toolSelectQuery}
                  onChange={(e) => setToolSelectQuery(e.target.value)}
                  placeholder="Ej: inspeccionar archivos git y ejecutar pruebas"
                  className="field-input flex-1 rounded-xl px-4 py-2.5 text-xs text-white"
                />
                <button
                  type="button"
                  onClick={handleContextualToolSelect}
                  disabled={toolSelectLoading}
                  className="inline-flex shrink-0 items-center justify-center gap-2 rounded-xl border border-violet-400/40 bg-violet-500/20 px-4 py-2.5 text-xs font-semibold text-violet-200 transition hover:bg-violet-500/30 disabled:opacity-50"
                >
                  {toolSelectLoading ? <Loader2 size={13} className="animate-spin" /> : <Search size={13} />}
                  Evaluar selección
                </button>
              </div>
              {toolSelectResults.length > 0 && (
                <div className="space-y-2">
                  {toolSelectResults.map((res) => (
                    <div
                      key={res.tool.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-black/25 px-4 py-3 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="break-all font-mono font-semibold text-white">
                          {res.tool.id}
                        </div>
                        <div className="mt-1 break-words text-[11px] text-slate-400">
                          {res.reasons.join(' · ')}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <span className="font-mono text-[11px] text-cyan-200">
                          score {res.score}
                        </span>
                        <span
                          className={`rounded border px-2 py-0.5 text-[10px] font-semibold ${statusPillClasses(res.tool.readinessState || 'AVAILABLE')}`}
                        >
                          {res.tool.readinessState || 'AVAILABLE'}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {toolsData && (
              <>
                <div className="glass-card rounded-2xl p-5 sm:p-6 space-y-4">
                  <h3 className="text-sm font-semibold text-white">
                    Registrar herramienta personalizada
                  </h3>
                  <div className="grid gap-3 sm:grid-cols-3">
                    <input
                      type="text"
                      value={customToolName}
                      onChange={(e) => setCustomToolName(e.target.value)}
                      placeholder="Nombre de la herramienta"
                      className="field-input rounded-xl px-4 py-2.5 text-xs text-white"
                    />
                    <input
                      type="text"
                      value={customToolDesc}
                      onChange={(e) => setCustomToolDesc(e.target.value)}
                      placeholder="Descripción de la capacidad"
                      className="field-input rounded-xl px-4 py-2.5 text-xs text-white"
                    />
                    <button
                      type="button"
                      onClick={handleAddCustomTool}
                      className="rounded-xl border border-violet-400/40 bg-violet-500/20 px-4 py-2.5 text-xs font-semibold text-violet-200 transition hover:bg-violet-500/30"
                    >
                      Registrar en catálogo
                    </button>
                  </div>
                </div>

                <div className="grid gap-5 lg:grid-cols-2">
                  <div className="glass-card flex h-full flex-col rounded-2xl p-5 sm:p-6">
                    <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
                      <Terminal size={15} className="text-cyan-300" /> Servidores MCP (
                      {toolsData.mcpServers.length})
                    </h3>
                    <div className="mt-4 flex-1">
                      {toolsData.mcpServers.length === 0 ? (
                        <div className="py-4 text-xs text-slate-400">
                          Sin servidores MCP registrados todavía.
                        </div>
                      ) : (
                        <div className="space-y-3">
                          {toolsData.mcpServers.map((s) => (
                            <div
                              key={s.id}
                              className="rounded-xl border border-white/10 bg-black/25 p-4 text-xs"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-semibold text-white">{s.name}</span>
                                <span
                                  className={`rounded-md border px-2 py-0.5 text-[10px] font-semibold ${statusPillClasses(s.status)}`}
                                >
                                  {s.status}
                                </span>
                              </div>
                              <div className="mt-1.5 truncate text-[11px] text-slate-400">
                                {s.endpointUrl} · {s.tools.length} tool(s)
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="glass-card flex h-full flex-col rounded-2xl p-5 sm:p-6">
                    <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
                      <Bot size={15} className="text-violet-300" /> Puente ACP ·{' '}
                      {toolsData.acpAgents.length} agentes
                    </h3>
                    {toolsData.acpCompatibility && (
                      <div className="mt-3 rounded-xl border border-amber-400/30 bg-amber-500/10 p-3.5 text-[11px] text-amber-100">
                        <div className="font-semibold">
                          {toolsData.acpCompatibility.protocolId} ·{' '}
                          {toolsData.acpCompatibility.standardAcpCompliant
                            ? 'ACP estándar'
                            : 'Puente interno (no daemon ACP externo)'}
                        </div>
                        <div className="mt-1 text-amber-200/85">
                          {toolsData.acpCompatibility.note}
                        </div>
                      </div>
                    )}
                    <div className="mt-4 max-h-72 space-y-2 overflow-y-auto pr-1">
                      {toolsData.acpAgents.map((a) => (
                        <div
                          key={a.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-xs"
                        >
                          <span className="font-medium text-slate-200">{a.name}</span>
                          <span className="text-[10px] text-cyan-300/80">
                            {a.autonomousEngines.join(', ')}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>

                {toolsData.skills && toolsData.skills.length > 0 && (
                  <div className="glass-card rounded-2xl p-5 sm:p-6">
                    <h3 className="text-sm font-semibold text-white">
                      Skills integradas — Estado Skill Engine 3.0 ({toolsData.skills.length})
                    </h3>
                    <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                      {toolsData.skills.map((sk) => {
                        const lastRun = latestSkillStateMap.get(sk.id);
                        return (
                          <div
                            key={sk.id}
                            className="flex h-full flex-col rounded-xl border border-violet-400/20 bg-violet-500/[0.06] p-4 text-xs"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <span className="font-semibold text-white">{sk.name}</span>
                              {lastRun && (
                                <span
                                  className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-semibold ${statusPillClasses(lastRun.state)}`}
                                >
                                  {lastRun.state}
                                </span>
                              )}
                            </div>
                            <p className="mt-2 flex-1 text-[11px] leading-relaxed text-slate-400">
                              {sk.description}
                            </p>
                            {lastRun && (
                              <div className="mt-2.5 text-[10px] text-slate-400">
                                Última verificación: {lastRun.verifiedUsed ? 'Sí' : 'No'} ·{' '}
                                {lastRun.evidences?.length || 0} ev
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="glass-card rounded-2xl p-5 sm:p-6">
                  <h3 className="text-sm font-semibold text-white">
                    Capacidades registradas ({toolsData.capabilities.length})
                  </h3>
                  <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                    {toolsData.capabilities.map((c) => (
                      <div
                        key={c.id}
                        className="flex h-full flex-col rounded-xl border border-white/10 bg-black/25 p-4 text-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-white">{c.name}</span>
                          <ShieldCheck
                            size={15}
                            className={c.verified ? 'shrink-0 text-emerald-400' : 'shrink-0 text-slate-500'}
                          />
                        </div>
                        <p className="mt-2 flex-1 text-[11px] leading-relaxed text-slate-400">
                          {c.description}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              </>
            )}
          </div>
        )}

        {/* ACTIVITY LOGS */}
        {subTab === 'logs' && (
          <div className="space-y-7">
            <div className="glass-card rounded-2xl p-5 sm:p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h3 className="text-sm font-semibold text-white">
                  Eventos de actividad ({activityLogs.length})
                </h3>
                <div className="flex flex-wrap gap-2">
                  <select
                    value={logEngineFilter}
                    onChange={(e) => setLogEngineFilter(e.target.value)}
                    className="rounded-lg border border-white/15 bg-black/40 px-3 py-1.5 text-xs text-white"
                  >
                    <option value="">Todos los motores</option>
                    <option value="computer_use">computer_use</option>
                    <option value="browser">browser</option>
                    <option value="workflow">workflow</option>
                    <option value="mcp">mcp</option>
                    <option value="acp">acp</option>
                    <option value="permission">permission</option>
                    <option value="recovery">recovery</option>
                  </select>
                  <select
                    value={logStatusFilter}
                    onChange={(e) => setLogStatusFilter(e.target.value)}
                    className="rounded-lg border border-white/15 bg-black/40 px-3 py-1.5 text-xs text-white"
                  >
                    <option value="">Todos los estados</option>
                    <option value="COMPLETED">COMPLETED</option>
                    <option value="WAITING_APPROVAL">WAITING_APPROVAL</option>
                    <option value="PARTIALLY_COMPLETED">PARTIALLY_COMPLETED</option>
                    <option value="FAILED">FAILED</option>
                  </select>
                  <input
                    type="text"
                    value={logQueryFilter}
                    onChange={(e) => setLogQueryFilter(e.target.value)}
                    placeholder="Filtrar texto..."
                    className="rounded-lg border border-white/15 bg-black/40 px-3 py-1.5 text-xs text-white"
                  />
                  <button
                    type="button"
                    onClick={() => loadTasks()}
                    className="rounded-lg border border-cyan-400/35 bg-cyan-500/15 px-3.5 py-1.5 text-xs font-semibold text-cyan-200 transition hover:bg-cyan-500/25"
                  >
                    Aplicar
                  </button>
                </div>
              </div>
              {activityLogs.length === 0 ? (
                <div className="py-6 text-center text-xs text-slate-400">
                  Sin eventos que coincidan con el filtro.
                </div>
              ) : (
                <div className="max-h-80 space-y-2 overflow-y-auto pr-1">
                  {activityLogs.map((a) => (
                    <div
                      key={a.id}
                      className="flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-white/[0.03] px-4 py-3 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <div>
                          <span className="font-semibold text-violet-200">{a.engine}</span>
                          <span className="mx-1.5 text-slate-500">·</span>
                          <span className="text-slate-200">{a.action}</span>
                        </div>
                        <div className="mt-1 truncate text-[11px] text-slate-400">
                          {a.agentName} — {a.detail}
                        </div>
                      </div>
                      <span
                        className={`shrink-0 rounded-md border px-2 py-0.5 text-[10px] font-semibold ${statusPillClasses(a.status)}`}
                      >
                        {a.status}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {activeReceipt && (
              <div ref={receiptSectionRef}>
                <AutonomousReceiptPanel
                  receipt={activeReceipt}
                  onClose={() => setActiveReceipt(null)}
                />
              </div>
            )}

            <div ref={taskHistorySectionRef} className="glass-card rounded-2xl p-5 sm:p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h3 className="text-sm font-semibold text-white">
                  Historial verificable de tareas ({filteredTasks.length}
                  {taskStatusFilter !== 'all' ? ` de ${tasks.length}` : ''})
                </h3>
                <div className="flex flex-wrap gap-2">
                  {(
                    [
                      { id: 'all', label: `Todas (${taskCounts.all})` },
                      { id: 'active', label: `Activas (${taskCounts.active})` },
                      { id: 'completed', label: `Completadas (${taskCounts.completed})` },
                      { id: 'partial', label: `Parciales (${taskCounts.partial})` },
                      { id: 'failed', label: `Fallidas (${taskCounts.failed})` },
                      { id: 'cancelled', label: `Canceladas (${taskCounts.cancelled})` },
                    ] as const
                  ).map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setTaskStatusFilter(f.id)}
                      className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
                        taskStatusFilter === f.id
                          ? f.id === 'completed'
                            ? 'border-emerald-400/50 bg-emerald-500/20 text-emerald-100'
                            : f.id === 'failed'
                              ? 'border-rose-400/50 bg-rose-500/20 text-rose-100'
                              : f.id === 'active'
                                ? 'border-cyan-400/50 bg-cyan-500/20 text-cyan-100'
                                : 'border-violet-400/50 bg-violet-500/20 text-violet-100'
                          : 'border-white/10 bg-white/[0.04] text-slate-300 hover:border-white/25 hover:text-white'
                      }`}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
              </div>
              <div>
                {filteredTasks.length === 0 ? (
                  <div className="py-8 text-center text-xs text-slate-400 space-y-2">
                    <div>
                      {tasks.length === 0
                        ? 'No hay ejecuciones verificables registradas todavía.'
                        : 'No hay tareas en el filtro seleccionado.'}
                    </div>
                    {taskStatusFilter !== 'all' && tasks.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setTaskStatusFilter('all')}
                        className="rounded-lg border border-cyan-400/35 bg-cyan-500/15 px-3 py-1 text-[11px] font-medium text-cyan-200 transition hover:bg-cyan-500/25"
                      >
                        Ver todas ({tasks.length})
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="space-y-3">
                    {filteredTasks.map((t) => (
                      <div
                        key={t.id}
                        className="rounded-xl border border-white/10 bg-black/25 p-4 text-xs"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            <div className="break-words font-semibold text-white">{t.goal}</div>
                            <div className="mt-1 text-[11px] text-slate-400">
                              {t.agentName} · {t.engine} · {t.durationMs} ms · {t.evidences.length}{' '}
                              evidencia(s)
                            </div>
                          </div>
                          <div className="flex shrink-0 flex-wrap items-center gap-2">
                            {t.verified ? (
                              <CheckCircle2 size={14} className="text-emerald-400" />
                            ) : (
                              <XCircle size={14} className="text-amber-400" />
                            )}
                            <span
                              className={`rounded-md border px-2 py-0.5 text-[10px] font-semibold ${statusPillClasses(t.status)}`}
                            >
                              {t.status}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleOpenReceipt(t.id)}
                              disabled={receiptLoadingId === t.id}
                              className="inline-flex items-center gap-1 rounded-lg border border-cyan-400/35 bg-cyan-500/15 px-2.5 py-1 text-[11px] font-medium text-cyan-200 transition hover:bg-cyan-500/25 disabled:opacity-50"
                            >
                              {receiptLoadingId === t.id ? (
                                <Loader2 size={11} className="animate-spin" />
                              ) : (
                                <FileCheck2 size={11} />
                              )}
                              Receipt 3.0
                            </button>
                          </div>
                        </div>
                        {t.resultSummary && (
                          <div className="mt-2 break-words text-[11px] leading-relaxed text-slate-300">
                            {t.resultSummary}
                          </div>
                        )}
                        {t.errors.length > 0 && (
                          <div className="mt-1.5 break-words text-[11px] text-rose-300">
                            {t.errors.join(' | ')}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
