export type ResourceProfile = 'LIGHT' | 'BALANCED' | 'ADVANCED';

export interface ResourceProfileLimits {
  profile: ResourceProfile;
  maxConcurrentTasks: number;
  maxConcurrentBrowserTabs: number;
  defaultTimeoutMs: number;
  maxStepRetries: number;
  allowParallelSubtasks: boolean;
  description: string;
}

export const RESOURCE_PROFILE_LIMITS: Record<ResourceProfile, ResourceProfileLimits> = {
  LIGHT: {
    profile: 'LIGHT',
    maxConcurrentTasks: 1,
    maxConcurrentBrowserTabs: 3,
    defaultTimeoutMs: 15_000,
    maxStepRetries: 1,
    allowParallelSubtasks: false,
    description: 'Optimizado para i3-1215U / 7.5 GB RAM. Carga bajo demanda y concurrencia mínima.',
  },
  BALANCED: {
    profile: 'BALANCED',
    maxConcurrentTasks: 2,
    maxConcurrentBrowserTabs: 6,
    defaultTimeoutMs: 30_000,
    maxStepRetries: 2,
    allowParallelSubtasks: true,
    description: 'Equilibrio entre respuesta y multitarea controlada (hasta 2 tareas concurrentes).',
  },
  ADVANCED: {
    profile: 'ADVANCED',
    maxConcurrentTasks: 4,
    maxConcurrentBrowserTabs: 12,
    defaultTimeoutMs: 60_000,
    maxStepRetries: 3,
    allowParallelSubtasks: true,
    description: 'Mayor concurrencia y herramientas avanzadas cuando el usuario lo solicita.',
  },
};

export type AutonomousTaskStatus =
  | 'NOT_STARTED'
  | 'PENDING'
  | 'RUNNING'
  | 'WAITING_APPROVAL'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'PARTIALLY_COMPLETED'
  | 'VERIFICATION_REQUIRED';

export type PermissionRiskLevel = 'LOW' | 'CONTROLLED' | 'SENSITIVE';

export type PermissionCategory =
  | 'READ'
  | 'web_read'
  | 'file_read'
  | 'file_write'
  | 'file_delete'
  | 'file_move'
  | 'screen_capture'
  | 'desktop_input'
  | 'app_launch'
  | 'command_exec'
  | 'browser_navigate'
  | 'browser_interact'
  | 'mcp_tool_read'
  | 'mcp_tool_mutate'
  | 'workflow_run'
  | 'external_send'
  | 'security_config';

export type ExecutionPolicyMode = 'READ' | 'MUTATION' | 'SENSITIVE' | 'CONVERSATIONAL';

export type ExecutionEffectLevel = 'READ' | 'CONTROLLED' | 'WRITE' | 'SENSITIVE';

export interface ExecutionPolicy {
  readonly mode: ExecutionPolicyMode;
  readonly isReadOnly: boolean;
  readonly riskLevel: PermissionRiskLevel;
  readonly effectLevel?: ExecutionEffectLevel;
  readonly permissionCategory: PermissionCategory;
  readonly explicitWriteForbidden: boolean;
  readonly inheritedFromTaskId?: string;
}

export interface ApprovalRequestRecord {
  id: string;
  ownerUid: string;
  taskId?: string;
  category: PermissionCategory;
  riskLevel: PermissionRiskLevel;
  title: string;
  description: string;
  target: string;
  payloadSummary: Record<string, unknown>;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  createdAt: string;
  resolvedAt?: string;
  consumedAt?: string;
  expiresAt: string;
  resolvedBy?: string;
}

export interface EvidenceItem {
  id: string;
  type:
    | 'file_verified'
    | 'file_deleted'
    | 'file_moved'
    | 'http_response'
    | 'dom_extract'
    | 'screenshot'
    | 'desktop_probe'
    | 'desktop_action'
    | 'tool_response'
    | 'command_output'
    | 'health_check'
    | 'build_result'
    | 'report';
  label: string;
  verified: boolean;
  detail: string;
  sha256?: string;
  path?: string;
  url?: string;
  timestamp: string;
}

export interface VerificationCheckResult {
  check: string;
  passed: boolean;
  detail: string;
  evidenceId?: string;
}

export interface AutonomousTaskRecord {
  id: string;
  ownerUid: string;
  projectId?: string;
  goal: string;
  engine: 'computer_use' | 'browser' | 'workflow' | 'mcp' | 'orchestrator' | 'workspace';
  agentName: string;
  status: AutonomousTaskStatus;
  actionsExecuted: string[];
  toolsUsed: string[];
  resultSummary?: string;
  errors: string[];
  preconditions?: VerificationCheckResult[];
  evidences: EvidenceItem[];
  verificationChecks: VerificationCheckResult[];
  receiptHash?: string;
  verified: boolean;
  isReadOnly?: boolean;
  intentClassification?: IntentClassification;
  riskLevel?: PermissionRiskLevel;
  permissionCategory?: PermissionCategory;
  parentTaskId?: string;
  policy?: Readonly<ExecutionPolicy>;
  durationMs: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface ExecutionReceipt {
  receiptVersion: '1.0' | '2.0' | '3.0';
  taskId: string;
  executionId?: string;
  ownerUid: string;
  engine: AutonomousTaskRecord['engine'];
  status: AutonomousTaskStatus;
  verified: boolean;
  executionMode?: AgentExecutionMode;
  simulated?: boolean;
  evidenceHashes: string[];
  evidencesCount?: number;
  passedChecks: number;
  failedChecks: number;
  errorsCount?: number;
  recoveryAttempts?: number;
  agentIds?: string[];
  skillIds?: string[];
  toolIds?: string[];
  skillExecutionsSummary?: Array<{
    skillId: string;
    status: SkillLifecycleState;
    injected: boolean;
    verifiedUsed?: boolean;
    evidencesCount?: number;
    instructionsSha256?: string;
    appliedToAgents?: string[];
    injectionsCount?: number;
  }>;
  skillVerifications?: Array<{
    skillId: string;
    state: SkillLifecycleState;
    verifiedUsed: boolean;
    evidencesCount: number;
    relatedOperations: string[];
    instructionsSha256?: string;
    appliedToAgents?: string[];
    injections?: SkillInjectionRecord[];
  }>;
  multiAgentSummary?: {
    totalSubtasks: number;
    completedSubtasks: number;
    failedSubtasks: number;
    blockedSubtasks?: number;
    cancelledSubtasks?: number;
    wavesCount: number;
    conflictsDetected: number;
    acpEnvelopesCount: number;
    executionMode?: AgentExecutionMode;
    simulated?: boolean;
    cycleDetected?: boolean;
  };
  agentExecutionSummaries?: Array<{
    subtaskId: string;
    agentId: string;
    status: AutonomousTaskStatus;
    executionMode?: AgentExecutionMode;
    providerUsed?: string;
    modelUsed?: string;
    toolUsed?: string;
    retryCount?: number;
    budgetUsedTokens?: number;
    budgetLimitTokens?: number;
    durationMs: number;
  }>;
  toolDispatchesSummary?: Array<{ toolId: string; status: ToolDispatchStatus; durationMs: number }>;
  toolReadinessSnapshot?: Array<{ toolId: string; readinessState: ToolReadinessState; reason?: string }>;
  repairAttempts?: SelfCorrectionAttempt[];
  approvalsUsed?: string[];
  redactedArgs?: Array<{ toolId: string; args: Record<string, unknown> }>;
  lifecycleEvents?: ExecutionLifecycleEvent[];
  runId?: string;
  receiptId?: string;
  riskLevel?: PermissionRiskLevel;
  effectLevel?: ExecutionEffectLevel;
  intentClassification?: IntentClassification;
  selectedTools?: string[];
  invokedTools?: string[];
  subtasks?: Array<{
    subtaskId: string;
    agentId: string;
    role: string;
    waveIndex: number;
    dependsOn: string[];
    status: AutonomousTaskStatus;
    toolUsed?: string;
    semanticValid?: boolean;
    findingsCount?: number;
    durationMs: number;
  }>;
  skillsSelected?: string[];
  skillsInjected?: string[];
  skillsExecuted?: string[];
  skillsVerified?: string[];
  summary?: string;
  startedAt?: string;
  finishedAt?: string;
  issuedAt: string;
  receiptHash: string;
}

export type ExecutionLifecycleEventType =
  | 'planning'
  | 'agent_started'
  | 'agent_completed'
  | 'skill_injected'
  | 'skill_executed'
  | 'tool_invoked'
  | 'evidence_obtained'
  | 'validation_passed'
  | 'execution_failed';

export interface ExecutionLifecycleEvent {
  type: ExecutionLifecycleEventType;
  timestamp: string;
  subtaskId?: string;
  agentId?: string;
  skillId?: string;
  toolId?: string;
  evidenceId?: string;
  sha256?: string;
  detail: string;
}

export interface AuditEventRecord {
  id: string;
  ownerUid: string;
  actor: string;
  taskId?: string;
  capability: string;
  decision: 'allowed' | 'denied' | 'requires_approval' | 'executed' | 'verified' | 'failed';
  riskLevel: PermissionRiskLevel;
  redactedPayload: Record<string, unknown>;
  timestamp: string;
}

export type ToolReadinessState =
  | 'DISCOVERED'
  | 'AVAILABLE'
  | 'READY'
  | 'EXECUTING'
  | 'EXECUTED'
  | 'FAILED'
  | 'BLOCKED'
  | 'UNAVAILABLE';

export interface UniversalToolDescriptor {
  id: string;
  name: string;
  description: string;
  category?: string;
  capabilities?: string[];
  requirements?: string[];
  engine: 'computer_use' | 'browser' | 'workflow' | 'mcp' | 'workspace' | 'orchestrator' | 'capability';
  source: 'builtin' | 'dynamic' | 'mcp' | 'native';
  inputSchemaSummary: string;
  outputSchemaSummary: string;
  permissions: PermissionCategory[];
  riskLevel: PermissionRiskLevel;
  status: 'ready' | 'partial' | 'unavailable';
  available: boolean;
  executable?: boolean;
  readinessState?: ToolReadinessState;
  readinessReason?: string;
  costTier?: 'low' | 'medium' | 'high';
  successRate?: number;
  checkedAt?: string;
  timeoutMs: number;
  cancellable: boolean;
  serverId?: string;
  executionCount?: number;
  lastExecutionStatus?: ToolDispatchStatus;
  lastExecutedAt?: string;
}

export interface BrowserSitePolicy {
  domain: string;
  mode: 'ask' | 'auto_read' | 'blocked';
  updatedAt: string;
}

export interface DesktopRouteDiagnostics {
  inputRoute: 'uinput_ydotool' | 'wtype' | 'remote_desktop_portal' | 'none';
  captureRoute: 'spectacle' | 'grim_wlroots' | 'gnome_portal' | 'x11' | 'none';
  uinputPresent: boolean;
  uinputWritable: boolean;
  computerUseLinuxAvailable: boolean;
  computerUseLinuxPath?: string;
  xdgPortalAvailable: boolean;
  failClosedReason?: string;
}

export interface TaskMemoryEntry {
  id: string;
  ownerUid: string;
  projectId?: string;
  kind: 'procedure' | 'error_solution' | 'tool_metric' | 'preference';
  title: string;
  summary: string;
  tags: string[];
  engine?: string;
  toolName?: string;
  procedureSteps?: string[];
  verified: boolean;
  /** Memories are informational context only and never grant execution permissions. */
  isAuthority?: false;
  expiresAt?: string;
  usageCount: number;
  successCount: number;
  lastUsedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ToolProbeResult {
  name: string;
  available: boolean;
  path?: string;
  purpose: string;
  waylandCompatible: boolean;
  note?: string;
}

export interface Point {
  x: number;
  y: number;
}

export interface DisplayMonitorInfo {
  id: string;
  primary: boolean;
  width: number;
  height: number;
  x: number;
  y: number;
  scale: number;
}

export interface DisplayGeometry {
  monitors: DisplayMonitorInfo[];
  logicalWidth: number;
  logicalHeight: number;
  physicalWidth: number;
  physicalHeight: number;
  scaleFactor: number;
  source: 'kscreen-doctor' | 'wlr-randr' | 'xrandr' | 'unknown';
}

export interface AccessibilityNode {
  name: string;
  role: string;
  states: string[];
  bounds?: { x: number; y: number; width: number; height: number };
  childrenCount: number;
  children?: AccessibilityNode[];
}

export interface DesktopActionVerification {
  actionId: string;
  action: DesktopActionRequest['action'];
  verified: boolean;
  visualChanged?: boolean;
  beforeHash?: string;
  afterHash?: string;
  detail: string;
  timestamp: string;
}

export interface DesktopEnvironmentReport {
  platform: string;
  sessionType: string;
  desktop: string;
  isKdePlasma: boolean;
  isWayland: boolean;
  waylandDisplay: string | null;
  x11Display: string | null;
  hasDisplaySession: boolean;
  displayGeometry?: DisplayGeometry;
  capabilities: {
    screenshot: boolean;
    windowList: boolean;
    windowFocus: boolean;
    textInput: boolean;
    pointerControl: boolean;
    keyboardShortcuts: boolean;
    clipboard: boolean;
    appLaunch: boolean;
    atSpiAccessibility: boolean;
  };
  tools: ToolProbeResult[];
  detectedBrowsers: Array<{ name: string; path: string; primary: boolean }>;
  routes?: DesktopRouteDiagnostics;
  requirements: string[];
  fallbackGuidance: string[];
  checkedAt: string;
}

export interface DesktopActionRequest {
  action:
    | 'probe'
    | 'list_windows'
    | 'focus_window'
    | 'screenshot'
    | 'clipboard_read'
    | 'clipboard_write'
    | 'type_text'
    | 'key_shortcut'
    | 'launch_app'
    | 'atspi_probe'
    | 'atspi_tree'
    | 'mouse_move'
    | 'click'
    | 'double_click'
    | 'right_click'
    | 'scroll'
    | 'drag'
    | 'verify_action';
  target?: string;
  text?: string;
  x?: number;
  y?: number;
  from?: Point;
  to?: Point;
  direction?: 'up' | 'down' | 'left' | 'right';
  amount?: number;
  coordinateSpace?: 'logical' | 'physical';
  verifyVisual?: boolean;
  actionId?: string;
  approvalId?: string;
}

export interface DesktopActionResult {
  ok: boolean;
  executed: boolean;
  actionId?: string;
  unavailableReason?: string;
  requiresApproval?: boolean;
  approvalRequest?: ApprovalRequestRecord;
  action: DesktopActionRequest['action'];
  methodUsed?: string;
  coordinatesUsed?: { x: number; y: number; coordinateSpace: 'logical' | 'physical'; scaleFactor: number };
  verification?: DesktopActionVerification;
  recoveryAttempted?: boolean;
  data?: Record<string, unknown>;
  evidence?: EvidenceItem;
  error?: string;
  durationMs: number;
}

export interface BrowserEngineStatus {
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
    bidiSupported?: boolean;
    webSocketUrl?: string;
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

export interface BrowserTabState {
  id: string;
  ownerUid: string;
  title: string;
  url: string;
  engine: 'http_dom' | 'cdp_remote' | 'firefox_webdriver' | 'firefox_local';
  remoteTargetId?: string;
  sessionId?: string;
  status: 'idle' | 'loading' | 'ready' | 'error';
  lastError?: string;
  history: string[];
  historyIndex: number;
  scrollOffset?: number;
  summary?: string;
  headings: string[];
  linksCount: number;
  formsCount: number;
  tablesCount: number;
  extractedTextPreview: string;
  promptInjectionFlagged?: boolean;
  links: Array<{ text: string; href: string }>;
  forms: Array<{ action: string; method: string; fields: string[] }>;
  updatedAt: string;
}

export interface BrowserInteractiveActionRequest {
  tabId?: string;
  action:
    | 'navigate'
    | 'back'
    | 'forward'
    | 'reload'
    | 'click'
    | 'type'
    | 'select'
    | 'scroll'
    | 'wait'
    | 'submit_form'
    | 'screenshot'
    | 'get_dom';
  url?: string;
  selector?: string;
  text?: string;
  value?: string;
  amount?: number;
  direction?: 'up' | 'down';
  timeoutMs?: number;
  approvalId?: string;
}

export interface BrowserInteractiveActionResult {
  ok: boolean;
  executed: boolean;
  engine: BrowserTabState['engine'];
  action: BrowserInteractiveActionRequest['action'];
  requiresApproval?: boolean;
  approvalRequest?: ApprovalRequestRecord;
  tab?: BrowserTabState;
  data?: Record<string, unknown>;
  evidence?: EvidenceItem;
  error?: string;
  durationMs: number;
}

export interface BrowserResearchComparison {
  query: string;
  totalSourcesOpened: number;
  sources: Array<{
    title: string;
    url: string;
    status: 'ok' | 'failed';
    summary: string;
    highlights: string[];
    error?: string;
  }>;
  reportMarkdown: string;
  generatedAt: string;
  durationMs: number;
}

export type WorkflowStepKind =
  | 'browser_open'
  | 'browser_research'
  | 'workspace_list'
  | 'workspace_read'
  | 'workspace_write'
  | 'workspace_organize_scan'
  | 'computer_probe'
  | 'mcp_call'
  | 'approval_gate'
  | 'verify_file_exists'
  | 'note';

export interface WorkflowStep {
  id: string;
  label: string;
  kind: WorkflowStepKind;
  params: Record<string, unknown>;
  expectedPostcondition?: string;
  retryable?: boolean;
  dependsOn?: string[];
  condition?: {
    previousStepId?: string;
    outputContains?: string;
  };
  irreversible?: boolean;
  idempotent?: boolean;
  precondition?: string;
  compensationHint?: string;
}

export interface WorkflowCheckpoint {
  runId: string;
  workflowId: string;
  taskId: string;
  nextStepIndex: number;
  completedStepIds: string[];
  variables?: Record<string, string>;
  lastOutput?: string;
  contextVersion: number;
  savedAt: string;
}

export interface WorkflowDefinition {
  id: string;
  ownerUid: string;
  version?: number;
  name: string;
  description: string;
  category: 'automation' | 'research' | 'workspace' | 'files' | 'desktop' | 'custom';
  variables?: Record<string, string>;
  steps: WorkflowStep[];
  scheduleIntervalMinutes?: number | null;
  scheduleEnabled?: boolean;
  nextRunAt?: string | null;
  lastScheduledSlot?: string | null;
  lastRunAt?: string;
  lastStatus?: AutonomousTaskStatus;
  runCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowRunRecord {
  id: string;
  ownerUid: string;
  workflowId: string;
  workflowName: string;
  taskId: string;
  idempotencyKey?: string;
  status: AutonomousTaskStatus;
  currentStepIndex: number;
  stepResults: Array<{
    stepId: string;
    label: string;
    kind: WorkflowStepKind;
    status: AutonomousTaskStatus;
    output?: string;
    error?: string;
    deviationDetected?: boolean;
    durationMs: number;
    evidence?: EvidenceItem;
  }>;
  checkpoint?: WorkflowCheckpoint;
  pendingApprovalId?: string;
  startedAt: string;
  finishedAt?: string;
  durationMs: number;
}

export interface FileOrganizationProposal {
  id: string;
  ownerUid: string;
  projectPath: string;
  totalFilesScanned: number;
  moves: Array<{
    sourceRelPath: string;
    targetRelPath: string;
    category: string;
    sizeBytes: number;
    reason: string;
  }>;
  categories: Record<string, number>;
  createdAt: string;
}

export interface AcpEnvelope {
  id: string;
  protocol: 'ACP/1.0-minato-internal';
  runId: string;
  sessionId?: string;
  correlationId?: string;
  state: 'queued' | 'dispatched' | 'running' | 'completed' | 'failed' | 'cancelled';
  type:
    | 'task_dispatch'
    | 'task_progress'
    | 'tool_request'
    | 'tool_result'
    | 'verification_report'
    | 'handoff'
    | 'error_escalation'
    | 'cancel';
  fromAgentId: string;
  fromAgentName: string;
  toAgentId: string | 'broadcast';
  summary: string;
  error?: string;
  payload?: Record<string, unknown>;
  timestamp: string;
}

export interface AcpCompatibilityReport {
  protocolId: 'ACP/1.0-minato-internal';
  standardAcpCompliant: false;
  externalWireDaemon: false;
  transport: 'in-process MultiAgentMessageBus bridge';
  note: string;
  capabilities: string[];
  agentsBridged: number;
}

export interface AcpAgentCapability {
  id: string;
  name: string;
  role: string;
  domain: string;
  specialty: string;
  canWriteWorkspace: boolean;
  allowedTools: string[];
  autonomousEngines: Array<'computer_use' | 'browser' | 'workflow' | 'mcp' | 'workspace'>;
}

export interface AutonomousActivityEntry {
  id: string;
  ownerUid: string;
  taskId?: string;
  engine: 'computer_use' | 'browser' | 'workflow' | 'mcp' | 'acp' | 'memory' | 'permission' | 'recovery';
  agentName: string;
  action: string;
  toolName?: string;
  status: AutonomousTaskStatus;
  durationMs: number;
  detail: string;
  evidenceCount: number;
  timestamp: string;
}

export type IntentClassification = 'READ' | 'MUTATION' | 'SENSITIVE' | 'CONVERSATIONAL';

export interface ToolSelectionSummary {
  id: string;
  name: string;
  engine: UniversalToolDescriptor['engine'];
  riskLevel: PermissionRiskLevel;
  permissions: PermissionCategory[];
  readinessState: ToolReadinessState;
  score: number;
  reasons: string[];
}

export interface BlockedToolSummary {
  id: string;
  name: string;
  riskLevel: PermissionRiskLevel;
  permissions: PermissionCategory[];
  reason: string;
}

export interface AutonomousIntentAnalysis {
  requiresAutonomousControl: boolean;
  engines: Array<'computer_use' | 'browser' | 'workflow' | 'mcp' | 'workspace'>;
  suggestedWorkflowKind?: string;
  intentClassification?: IntentClassification;
  riskLevel: PermissionRiskLevel;
  effectLevel?: ExecutionEffectLevel;
  permissionCategory?: PermissionCategory;
  isReadOnly?: boolean;
  explicitWriteForbidden?: boolean;
  safeToExecute?: boolean;
  policy?: Readonly<ExecutionPolicy>;
  requiresApproval: boolean;
  recommendedRoles: string[];
  selectedAgentIds: string[];
  selectedSkillIds: string[];
  selectedTools?: ToolSelectionSummary[];
  blockedTools?: BlockedToolSummary[];
  extractedUrls: string[];
  complexity: 'simple' | 'moderate' | 'complex';
  rationale: string;
}

export interface UniversalExecutionStepResult {
  stepId: string;
  engine: 'computer_use' | 'browser' | 'workflow' | 'mcp' | 'workspace' | 'orchestrator';
  agentName: string;
  action: string;
  status: AutonomousTaskStatus;
  output?: string;
  error?: string;
  evidenceCount: number;
  durationMs: number;
}

export type BrowserVerificationStage = 'found' | 'opened' | 'extracted' | 'analyzed' | 'verified';

export interface SelfCorrectionAttempt {
  attempt: number;
  error: string;
  classification: string;
  repairAction: string;
  retestPassed: boolean;
  timestamp: string;
}

export interface UniversalExecutionResult {
  ok: boolean;
  taskId: string;
  runId: string;
  executionId?: string;
  instruction: string;
  status: AutonomousTaskStatus;
  executionMode?: AgentExecutionMode;
  simulated?: boolean;
  analysis: AutonomousIntentAnalysis;
  selectedAgents: Array<{ id: string; name: string; role: string }>;
  selectedSkills: Array<{ id: string; name: string }>;
  steps: UniversalExecutionStepResult[];
  artifactsCreated: string[];
  recoveryHints?: string[];
  repairAttempts?: SelfCorrectionAttempt[];
  browserVerificationStages?: Array<{ url: string; stage: BrowserVerificationStage }>;
  pendingApprovalId?: string;
  receiptHash?: string;
  receipt?: ExecutionReceipt;
  auditEventCount?: number;
  universalToolsCount?: number;
  toolDispatches?: ToolDispatchResult[];
  selectedToolDetails?: ToolSelectionSummary[];
  blockedTools?: BlockedToolSummary[];
  skillExecutions?: SkillExecutionRecord[];
  multiAgentReport?: MultiAgentExecutionReport;
  workerStatus?: ComputerUseLinuxWorkerStatus;
  reportMarkdown?: string;
  summary: string;
  verified: boolean;
  durationMs: number;
}

export type ToolDispatchStatus =
  | 'EXECUTED'
  | 'FAILED'
  | 'BLOCKED'
  | 'UNAVAILABLE'
  | 'WAITING_APPROVAL'
  | 'TIMEOUT'
  | 'CANCELLED';

export interface ToolDispatchRequest {
  toolId: string;
  args?: Record<string, unknown>;
  taskId?: string;
  parentTaskId?: string;
  agentId?: string;
  approvalId?: string;
  readOnly?: boolean;
  timeoutMs?: number;
}

export interface ToolDispatchResult {
  dispatchId: string;
  toolId: string;
  taskId?: string;
  agentId?: string;
  ok: boolean;
  status: ToolDispatchStatus;
  engine: UniversalToolDescriptor['engine'];
  output?: unknown;
  evidences: EvidenceItem[];
  pendingApprovalId?: string;
  error?: string;
  durationMs: number;
  executedAt: string;
}

export type SkillLifecycleState =
  | 'DISCOVERED'
  | 'SELECTED'
  | 'LOADED'
  | 'INJECTED'
  | 'EXECUTING'
  | 'VERIFIED'
  | 'COMPLETED'
  | 'FAILED'
  | 'BLOCKED'
  | 'SKIPPED';

export interface SkillVerificationEntry {
  toolId: string;
  operation: string;
  result: 'VERIFIED' | 'OBSERVED_GENERIC' | 'REJECTED_GENERIC' | 'FAILED';
  evidenceId?: string;
  detail: string;
  timestamp: string;
  hash: string;
}

export interface SkillInjectionRecord {
  skillId: string;
  agentId: string;
  instructionsSha256: string;
  injectedAt: string;
  injectedContextLength: number;
  contractValid: boolean;
  validationPassed: boolean;
  validationDetail: string;
}

export interface SkillExecutionRecord {
  executionId: string;
  skillId: string;
  name: string;
  version: string;
  category: string;
  state: SkillLifecycleState;
  matchedTriggers: string[];
  dependencies: string[];
  recommendedTools: string[];
  unavailableTools: string[];
  instructions: string;
  instructionsSha256?: string;
  contractValid?: boolean;
  contractValidationDetail?: string;
  purpose: string;
  restrictions: string[];
  injectedContextLength: number;
  appliedToAgents: string[];
  injections?: SkillInjectionRecord[];
  relatedOperations?: string[];
  evidences?: EvidenceItem[];
  verificationRecords?: SkillVerificationEntry[];
  verificationHash?: string;
  genericToolsObserved?: string[];
  specializedToolsAllowed?: string[];
  verifiedUsed: boolean;
  blockedReason?: string;
  failureReason?: string;
  durationMs?: number;
  startedAt: string;
  completedAt?: string;
}

export type AgentExecutionMode =
  | 'provider_ai'
  | 'tool_only'
  | 'simulated_test'
  | 'mixed'
  | 'unavailable_no_provider';

export interface AgentPhaseTrace {
  phase:
    | 'DISCOVER'
    | 'RECEIVE_TASK'
    | 'ANALYZE'
    | 'PLAN'
    | 'SELECT_TOOLS'
    | 'EXECUTE'
    | 'OBSERVE'
    | 'VERIFY'
    | 'COMPLETE'
    | 'BLOCKED'
    | 'FAILED'
    | 'REPORT';
  detail: string;
  timestamp: string;
}

export interface AgentSubtaskSpec {
  subtaskId: string;
  agentId: string;
  agentName: string;
  role: string;
  goal: string;
  dependsOn: string[];
  onDependencyFailure?: 'block' | 'continue_with_warning';
  exclusivePaths?: string[];
  authorizedTools: string[];
  loadedSkillIds: string[];
  dispatchToolId?: string;
  dispatchArgs?: Record<string, unknown>;
  maxRetries?: number;
}

export interface AgentSubtaskResult {
  subtaskId: string;
  waveIndex: number;
  agentId: string;
  agentName: string;
  role: string;
  status: AutonomousTaskStatus;
  executionMode?: AgentExecutionMode;
  providerUsed?: string;
  modelUsed?: string;
  phaseTrace?: AgentPhaseTrace[];
  retryCount?: number;
  blockedReason?: string;
  upstreamContextCount: number;
  injectedSkills: string[];
  toolUsed?: string;
  dependsOn?: string[];
  semanticValid?: boolean;
  semanticNote?: string;
  analysisFocus?: string;
  findingsCount?: number;
  output?: string;
  artifacts: string[];
  evidences: EvidenceItem[];
  acpEnvelopeIds: string[];
  budgetUsedTokens?: number;
  budgetLimitTokens?: number;
  contextCompacted?: boolean;
  error?: string;
  durationMs: number;
}

export interface MultiAgentExecutionReport {
  runId: string;
  executionId: string;
  executionMode?: AgentExecutionMode;
  simulated?: boolean;
  totalAgentsSelected: number;
  totalSubtasks: number;
  completedSubtasks: number;
  failedSubtasks: number;
  blockedSubtasks?: number;
  cancelledSubtasks?: number;
  retriesTotal?: number;
  cycleDetected?: boolean;
  wavesCount: number;
  parallelWavesCount?: number;
  dagLayersCount?: number;
  duplicateMessagesCount?: number;
  conflictsDetected: string[];
  contradictionsDetected?: string[];
  conflictResolutions?: string[];
  busMessagesCount?: number;
  supervisorSummary?: string;
  acpEnvelopesCount: number;
  subtaskResults: AgentSubtaskResult[];
  consolidatedSummary: string;
  durationMs: number;
}

export type ComputerUseWorkerStage =
  | 'NOT_DETECTED'
  | 'DETECTED'
  | 'AVAILABLE'
  | 'CONNECTED'
  | 'EXECUTABLE'
  | 'VERIFIED';

export interface ComputerUseLinuxWorkerStatus {
  stage: ComputerUseWorkerStage;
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
  tools: Array<{ name: string; description?: string }>;
  doctorSummary?: Record<string, unknown>;
  connectedAt?: string;
  lastVerifiedAt?: string;
  lastError?: string;
  checkedAt: string;
}

export interface AutonomousStreamEvent {
  eventId: string;
  type: 'activity' | 'task_update' | 'execution_step' | 'workflow_run' | 'approval' | 'heartbeat';
  ownerUid: string;
  payload: Record<string, unknown>;
  timestamp: string;
}

export interface ExternalRepoAuditEntry {
  name: string;
  license: string;
  presentInWorkspace: boolean;
  status: 'NOT_PRESENT' | 'EVALUATED_EXTERNAL';
  auditStatus?: 'NOT_AVAILABLE' | 'AUDITED';
  zipFile?: string;
  fileCount?: number;
  stack?: string;
  url?: string;
  evidencePaths?: string;
  hardwareFit: string;
  compatibility: string;
  risks: string;
  decision: string;
  integrationProposal?: string;
}

export interface AutonomousDashboardSnapshot {
  resourceProfile: ResourceProfile;
  limits: ResourceProfileLimits;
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
      recoveredExecutedCount?: number;
      pendingApprovalCount?: number;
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
  recentActivity: AutonomousActivityEntry[];
}
