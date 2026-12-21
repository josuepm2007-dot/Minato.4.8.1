export type TabId =
  | 'dashboard'
  | 'live-studio'
  | 'global-chat'
  | 'chat'
  | 'agents'
  | 'providers'
  | 'models'
  | 'media'
  | 'documents'
  | 'repos'
  | 'tasks'
  | 'intelligence'
  | 'engineering'
  | 'autonomous-control'
  | 'workspace'
  | 'history'
  | 'settings';

export type ProviderType =
  | 'auto'
  | 'openai_compatible'
  | 'gemini'
  | 'anthropic'
  | 'ollama'
  | 'lm_studio';

export type ProviderAccessTier = 'free_keyless' | 'free' | 'trial' | 'paid';

export type ModelCapability =
  | 'chat'
  | 'reasoning'
  | 'code'
  | 'vision'
  | 'image_generation';

export type KeyStatus =
  | 'available'
  | 'in_use'
  | 'rate_limited'
  | 'quota_exhausted'
  | 'invalid_key'
  | 'insufficient_permissions'
  | 'service_unavailable'
  | 'disabled'
  | 'pending_verification';

export interface BackupKeyEntry {
  id?: string;
  label: string;
  key: string;
  sealedKey?: string;
  keyPreview?: string;
  exhausted?: boolean;
  enabled?: boolean;
  priority?: number;
  weight?: number;
}

export interface PublicBackupKey {
  id?: string;
  label: string;
  keyPreview: string;
  exhausted: boolean;
  enabled?: boolean;
  priority?: number;
  weight?: number;
  status?: KeyStatus;
  recoverAt?: number | null;
  requests?: number;
  errors?: number;
  avgLatencyMs?: number;
  lastErrorMessage?: string;
}

export type CredentialState =
  | 'no_credentials'
  | 'zk_vault_locked'
  | 'legacy_pending_recovery'
  | 'active'
  | 'invalid'
  | 'temporarily_unavailable'
  | 'auth_error';

export interface PublicProvider {
  name: string;
  type: ProviderType;
  url: string;
  model: string;
  hasKey: boolean;
  keyPreview?: string;
  keyFormat?: string;
  rawKeyFormat?: string;
  credentialState?: CredentialState;
  legacyPendingRecovery?: boolean;
  decryptionError?: boolean;
  decryptionErrorCode?: string;
  vaultLocked?: boolean;
  vaultRequiredKeyId?: string;
  recoveredFromFirestore?: boolean;
  firestoreIssue?: 'permission_denied' | 'offline' | 'none';
  primaryKeyId?: string;
  primaryKeyStatus?: KeyStatus;
  backupKeys?: PublicBackupKey[];
  enabled: boolean;
  priority: number;
  source: 'env' | 'session';
  tier?: 'free' | 'paid';
  accessTier?: ProviderAccessTier;
  capabilities?: ModelCapability[];
  configured?: boolean;
  incompleteConfig?: boolean;
  configurationIssue?: string;
  isLocal?: boolean;
  runtimeEnvironment?: 'local_machine' | 'cloud_run' | 'remote_container';
  localConnectionMode?: 'direct_loopback' | 'authenticated_bridge' | 'bridge_required';
  bridgeConnected?: boolean;
}

export interface ProviderPreset {
  type: ProviderType;
  url: string;
  model: string;
  tier: 'free' | 'paid';
  accessTier?: ProviderAccessTier;
  capabilities?: ModelCapability[];
  billingNote: string;
  keyUrl: string;
  keyLabel: string;
  deprecated?: boolean;
}

export interface ModelCatalogEntry {
  id: string;
  providerName: string;
  displayName: string;
  capabilities: ModelCapability[];
  tier: ProviderAccessTier;
  freeModeAllowed: boolean;
  contextWindow?: number;
  source: 'preset' | 'discovered' | 'custom';
  description?: string;
}

export interface Conversation {
  id: string;
  title: string;
  projectId?: string;
  customInstructions?: string;
  summary?: string;
  archived?: boolean;
  deletedAt?: string | null;
  created_at: string;
  updated_at: string;
  message_count: number;
}

export type ValidationStatus =
  | 'valid'
  | 'warning'
  | 'spoofed'
  | 'corrupted'
  | 'encrypted'
  | 'unsupported';

export interface UploadedAttachment {
  id: string;
  filename: string;
  size: number;
  sha256: string;
  formatId: string;
  formatName: string;
  category: string;
  categoryName: string;
  mimeType: string;
  detectionMethod: 'signature' | 'extension' | 'content-heuristic' | 'unknown';
  supportedLevel: 'full' | 'metadata' | 'container' | 'header';
  validationStatus: ValidationStatus;
  warnings: string[];
  errors: string[];
  metadata: Record<string, string | number | boolean>;
  extractedPreview: string;
  extractedLength: number;
  hasInlineImage: boolean;
}

export interface DocumentVersionRecord {
  version: number;
  savedAt: string;
  author: string;
  authorType: 'user' | 'agent' | 'system';
  summary: string;
  contentHash: string;
  text: string;
}

export interface StoredDocumentItem extends UploadedAttachment {
  createdAt: string;
  updatedAt?: string;
  projectPath?: string;
  extractedText: string;
  truncated: boolean;
  editableFormat?: 'md' | 'txt' | 'json';
  author?: string;
  authorType?: 'user' | 'agent' | 'system';
  version?: number;
  versions?: DocumentVersionRecord[];
}

export interface FormatCategoryInfo {
  id: string;
  key: string;
  name: string;
  description: string;
}

export interface FormatDefinitionInfo {
  id: string;
  name: string;
  category: string;
  extensions: string[];
  mime_types: string[];
  signatures: Array<{ offset: number; hex: string }>;
  description: string;
  parser: string;
  text_extraction: boolean;
  metadata_extraction: boolean;
  ai_analysis: boolean;
  encrypted_possible: boolean;
  supported_level: 'full' | 'metadata' | 'container' | 'header';
}

export interface FormatRegistrySnapshot {
  categories: FormatCategoryInfo[];
  formats: FormatDefinitionInfo[];
  stats: {
    totalCategories: number;
    totalFormatSpecs: number;
    totalExtensions: number;
  };
}

export type ResearchUserMode = 'auto' | 'off' | 'web' | 'deep' | 'repos';

export interface ResearchCitation {
  id: string;
  title: string;
  url: string;
  engine: string;
  publishedAt?: string;
  modifiedAt?: string;
  fetchedAt: string;
  snippet: string;
  domain?: string;
  authoritative?: boolean;
  isStale?: boolean;
  stalenessNote?: string;
  reliabilityNote?: string;
}

export interface ResearchContradiction {
  topic: string;
  details: string;
  sourceA: string;
  sourceB: string;
}

export interface ChatMessage {
  id: string;
  conversation_id: string;
  role: 'user' | 'assistant';
  content: string;
  provider: string;
  model: string;
  created_at: string;
  attachments?: UploadedAttachment[];
  citations?: ResearchCitation[];
  researchPlan?: string;
  contradictions?: ResearchContradiction[];
  staleWarnings?: string[];
  interactionId?: string;
  researchMode?: ResearchUserMode;
}

export type ProjectStatus =
  | 'Nuevo'
  | 'En desarrollo'
  | 'En ejecución'
  | 'Pendiente'
  | 'Completado'
  | 'Con errores'
  | 'Archivado';

export type ProjectType =
  | 'web'
  | 'api'
  | 'backend'
  | 'fullstack'
  | 'script'
  | 'agent'
  | 'library'
  | 'other';

export interface ProjectVersionFileEntry {
  path: string;
  size: number;
  sha256: string;
}

export interface ProjectVersionSnapshot {
  versionId: string;
  projectId: string;
  versionNumber: number;
  label: string;
  summary: string;
  actorName: string;
  trigger: 'initial' | 'manual' | 'file_edit' | 'pre_rollback' | 'agent';
  createdAt: string;
  fileCount: number;
  files: ProjectVersionFileEntry[];
}

export type ProjectRecoveryOutcome =
  | 'full'
  | 'partial'
  | 'metadata_only'
  | 'pending_source_import';

export type ProjectRecoverySourceKind =
  | 'local_dir'
  | 'version_snapshot'
  | 'file_backups'
  | 'zip_archive'
  | 'metadata_only';

export interface ProjectRecoveryConflict {
  path: string;
  reason: 'local_file_newer' | 'local_file_differs' | 'unsafe_path' | 'corrupted_entry';
  localUpdatedAt?: string;
  sourceTimestamp?: string;
}

export interface ProjectRecoverySourceCheck {
  source: ProjectRecoverySourceKind;
  found: boolean;
  itemCount: number;
  detail: string;
  pathOrId?: string;
  latestTimestamp?: string;
}

export interface ProjectRecoveryVersionSummary {
  versionId: string;
  versionNumber: number;
  label: string;
  fileCount: number;
  createdAt: string;
}

export interface ProjectRecoveryReport {
  projectId: string;
  outcome: ProjectRecoveryOutcome;
  sourceKind: ProjectRecoverySourceKind;
  recoveredFilesCount: number;
  skippedExistingCount: number;
  conflictsDetected: ProjectRecoveryConflict[];
  availableVersions: ProjectRecoveryVersionSummary[];
  selectedVersionId?: string;
  zipCandidates: Array<{ filename: string; size: number; modifiedAt: string }>;
  sourcesChecked: ProjectRecoverySourceCheck[];
  message: string;
  backupsPreserved: true;
  checkedAt: string;
}

export interface ProjectRecord {
  projectId: string;
  ownerUid: string;
  name: string;
  path: string;
  description: string;
  goal: string;
  projectType: ProjectType;
  techStack: string[];
  customInstructions: string;
  status: ProjectStatus;
  archived: boolean;
  deletedAt?: string | null;
  deletedBy?: string;
  archivedAt?: string;
  previousStatusBeforeArchive?: ProjectStatus;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
  lastSavedAt: string;
  versionCount: number;
  errorCount: number;
  lastError?: string;
  lastAgentAction?: string;
  /** Origen real de persistencia del registro (solo UI/sincronización, no se escribe en Firestore). */
  syncSource?: 'local' | 'firestore' | 'synced';
  syncStatus?: 'synced' | 'local_only' | 'remote_only' | 'pending' | 'error' | 'conflict';
  localExists?: boolean;
  remoteExists?: boolean;
  pendingSyncAction?: 'upsert' | 'delete' | null;
  lastSyncError?: string;
  fileCount?: number;
  folderCount?: number;
  deletedBackupCount?: number;
  lastBackupAt?: string;
  integrityStatus?: 'verified' | 'partial' | 'metadata_only' | 'missing_files' | 'conflict';
  recoveryState?: 'healthy' | 'needs_local_recovery' | 'missing_files' | 'conflict' | 'pending_sync' | 'error';
  recoveryOutcome?: ProjectRecoveryOutcome;
  recoverySourceKind?: ProjectRecoverySourceKind;
  recoveryReport?: ProjectRecoveryReport;
  remoteUpdatedAt?: string;
  storageLocation?: 'local' | 'firebase' | 'local_and_firebase';
  lastSyncedAt?: string;
}

export type ProjectErrorCode =
  | 'PROJECT_NOT_FOUND'
  | 'LOCAL_NOT_FOUND'
  | 'PROJECT_OWNER_MISMATCH'
  | 'PROJECT_PATH_UNSAFE'
  | 'PROJECT_CONFLICT'
  | 'PROJECT_INVALID'
  | 'LOCAL_FILES_MISSING'
  | 'PERMISSION_DENIED'
  | 'OFFLINE'
  | 'PARTIAL_FAILURE';

export interface ProjectSyncActionResult {
  ok: boolean;
  queued?: boolean;
  offline?: boolean;
  permissionDenied?: boolean;
  conflict?: boolean;
  error?: string;
  code?: ProjectErrorCode;
}

export interface ProjectDeleteApiResult {
  deleted: boolean;
  existedLocally: boolean;
  deletedLocal: boolean;
  projectId: string;
  code?: ProjectErrorCode;
  nextActivePath: string;
  nextActiveProjectId?: string;
  cleanedVersions?: number;
  cleanedBackups?: number;
  cleanedResearch?: number;
  error?: string;
}

export interface ProjectActivitySummary {
  projectId: string;
  name: string;
  path: string;
  status: ProjectStatus;
  fileCount: number;
  versionCount: number;
  errorCount: number;
  lastSavedAt: string;
  lastActivityAt: string;
  lastAgentAction?: string;
  lastError?: string;
  recentOperations: OperationLog[];
}

export interface ProjectResearchItem {
  id: string;
  ownerUid: string;
  projectId: string;
  query: string;
  plan: string;
  enginesUsed: string[];
  findingsMarkdown: string;
  citations: ResearchCitation[];
  contradictions: ResearchContradiction[];
  staleWarnings: string[];
  createdAt: string;
  updatedAt: string;
}

export type SyncStateStatus =
  | 'saved'
  | 'saving'
  | 'offline'
  | 'pending'
  | 'error';

export interface SyncStatusSnapshot {
  status: SyncStateStatus;
  lastSyncedAt: string | null;
  pendingCount: number;
  lastError: string | null;
  conflictDetected: boolean;
}

export interface WorkspaceProject {
  projectId?: string;
  name: string;
  path: string;
  description?: string;
  projectType?: ProjectType;
  status?: ProjectStatus;
  archived?: boolean;
  deletedAt?: string | null;
  updatedAt?: string;
}

export interface WorkspaceFile {
  path: string;
  size: number;
}

export interface OperationLog {
  timestamp: string;
  action: string;
  project: string;
  target: string;
  detail: string;
  status: string;
  projectId?: string;
  actorType?: 'user' | 'agent' | 'system' | 'auto';
}

export interface BackupEntry {
  id: string;
  path: string;
  relative_path: string;
  timestamp: string;
  size: number;
  project_path: string;
  projectId?: string;
  projectName?: string;
  kind?: 'deleted' | 'edit' | 'safety';
  isDeleted?: boolean;
}

export interface ProposalItem {
  path: string;
  action: 'modify' | 'create';
  reason: string;
  content: string;
  mode: string;
}

export interface PreparedChange {
  path: string;
  action: 'modify' | 'create';
  original_hash: string | null;
  new_content: string;
}

export interface ToolRunResult {
  command: string;
  returncode: number;
  stdout: string;
  stderr: string;
  duration_ms: number;
  ok: boolean;
}

export interface StudioSettings {
  freeModeOnly: boolean;
  defaultMaxRounds: number;
  defaultMaxConcurrentAgents: number;
  defaultAgentTimeoutSec: number;
  maxCallsPerRun: number;
  favoriteModels?: string[];
  researchModeDefault?: ResearchUserMode;
  autoSaveEnabled?: boolean;
  autoSaveDelayMs?: number;
  lastActiveProjectId?: string;
  lastActiveProjectPath?: string;
}

export interface NativeEngineStatusSnapshot {
  state: 'not_built' | 'unavailable' | 'available' | 'ready' | 'degraded';
  rustBinaryFound: boolean;
  binaryPath: string | null;
  version: string | null;
  contractVersion: string;
  compatible: boolean;
  maxWorkers: number;
  circuitOpen: boolean;
  circuitOpenUntil: string | null;
  activeComponents: string[];
  telemetry: {
    rustCalls: number;
    tsFallbackCalls: number;
    failures: number;
    avgDurationMs: number;
    lastDurationMs: number;
    lastBackend: 'rust_native' | 'typescript_fallback' | 'node_openssl' | null;
    lastError: string | null;
    lastCheckedAt: string | null;
  };
  notes: string;
}

export interface SystemStatus {
  brandName?: string;
  version?: string;
  availableProviders: string[];
  activeProject: { name: string; path: string; projectId?: string } | null;
  projects?: WorkspaceProject[];
  freeModeOnly?: boolean;
  settings?: StudioSettings;
  communityQuota?: CommunityQuotaSnapshot;
  nativeEngine?: NativeEngineStatusSnapshot;
  paths: {
    sandboxRoot: string;
    backupsRoot: string;
    storageMode: string;
  };
}

export type AgentRole =
  | 'architect'
  | 'developer'
  | 'designer'
  | 'analyst'
  | 'auditor'
  | 'documenter'
  | 'creative'
  | 'researcher'
  | 'custom';

export type AgentToolId =
  | 'workspace_read'
  | 'diff_propose'
  | 'doc_search'
  | 'image_gen'
  | 'memory_rw'
  | 'code_diagnostics';

export interface AgentProfile {
  id: string;
  name: string;
  description?: string;
  role: AgentRole;
  specializedRole?: SpecializedAgentRole;
  domain?: EngineeringDomain;
  specialty: string;
  providerName: string;
  modelId: string;
  systemInstructions: string;
  allowedTools: AgentToolId[];
  canWriteFiles: boolean;
  permissions?: AgentPermissions;
  restrictions?: string[];
  deliverable?: string;
  doNotDo?: string[];
  whenToIntervene?: string;
  escalateTo?: string;
  budget?: AgentBudgetLimits;
  metrics?: {
    totalRuns: number;
    completedRuns: number;
    failedRuns: number;
    totalTokens: number;
    avgDurationMs: number;
    lastRunAt?: string;
  };
  color: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export type AgentRunStatus =
  | 'disconnected'
  | 'connecting'
  | 'available'
  | 'working'
  | 'waiting'
  | 'blocked'
  | 'warning'
  | 'repairing'
  | 'verifying'
  | 'completed'
  | 'error'
  | 'cancelled';

export type GlobalChatMode = 'parallel' | 'rounds' | 'review';

export type CoordinationMode = 'auto' | 'manual';

export type AiErrorCategory =
  | 'invalid_key'
  | 'quota_exhausted'
  | 'rate_limit'
  | 'connection_error'
  | 'timeout'
  | 'model_unavailable'
  | 'context_too_large'
  | 'incompatible_tools'
  | 'empty_or_malformed'
  | 'user_cancelled'
  | 'internal_abort'
  | 'unknown';

export type UsageSource = 'provider_reported' | 'minato_estimated';

export interface TokenUsageBreakdown {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  source: UsageSource;
}

export interface ProviderQuotaInfo {
  providerName: string;
  limitRequests: number | null;
  remainingRequests: number | null;
  limitTokens: number | null;
  remainingTokens: number | null;
  resetRequests?: string | null;
  resetTokens?: string | null;
  quotaStatus: 'confirmed' | 'partial' | 'unavailable';
  note: string;
  updatedAt: string;
}

export interface UsageMetricRecord {
  id: string;
  timestamp: string;
  runId?: string;
  agentId?: string;
  agentName?: string;
  taskType: string;
  providerName: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  source: UsageSource;
  latencyMs: number;
  ok: boolean;
  errorCategory?: AiErrorCategory;
  errorMessage?: string;
}

export interface UsageSummarySnapshot {
  totals: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    providerReportedTokens: number;
    estimatedTokens: number;
    estimatedCostUsd?: number;
    avgLatencyMs?: number;
    requests: number;
    successfulRequests: number;
    failedRequests: number;
  };
  byAgent: Array<{
    agentId: string;
    agentName: string;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    requests: number;
    errors: number;
    providerReportedTokens: number;
    estimatedTokens: number;
  }>;
  byModel: Array<{
    providerName: string;
    modelId: string;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    requests: number;
    errors: number;
    avgLatencyMs: number;
    estimatedCostUsd?: number;
    costBasis?: 'free_tier' | 'estimated_usd';
    providerReportedTokens: number;
    estimatedTokens: number;
  }>;
  byProvider: Array<{
    providerName: string;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    requests: number;
    errors: number;
    avgLatencyMs?: number;
    availabilityPct?: number;
    estimatedCostUsd?: number;
    keyStatus: 'ok' | 'invalid' | 'exhausted' | 'missing' | 'keyless';
    quota: ProviderQuotaInfo | null;
    recentErrors: Array<{
      timestamp: string;
      category: AiErrorCategory;
      message: string;
      modelId: string;
    }>;
    providerReportedTokens: number;
    estimatedTokens: number;
  }>;
  byRole?: Array<{
    role: AgentRole;
    successes: number;
    failures: number;
    availabilityPct: number;
    avgLatencyMs: number;
  }>;
  recentHistory: UsageMetricRecord[];
}

export interface RoutingAssignment {
  agentId: string;
  agentName: string;
  role: AgentRole;
  providerName: string;
  modelId: string;
  mode: CoordinationMode;
  score: number;
  reason: string;
  requiredCapabilities: ModelCapability[];
  matchedCapabilities: ModelCapability[];
  diversityApplied: boolean;
  fallbackCandidates: Array<{ providerName: string; modelId: string; score: number }>;
}

export interface ManualAgentOverride {
  agentId: string;
  providerName?: string;
  modelId?: string;
  specialty?: string;
  assignedTask?: string;
  canWriteFiles?: boolean;
  allowFallback?: boolean;
}

export interface AgentToolExecutionLog {
  id: string;
  timestamp: string;
  agentId: string;
  agentName: string;
  tool: string;
  target?: string;
  status: 'ok' | 'error' | 'blocked';
  summary: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  cacheHit?: boolean;
}

export interface RecoveryEvent {
  id: string;
  timestamp: string;
  agentId?: string;
  agentName?: string;
  fromProvider: string;
  fromModel: string;
  toProvider: string;
  toModel: string;
  errorCategory: AiErrorCategory;
  reason: string;
  attempt: number;
}

export interface FileChangeAttribution {
  path: string;
  status: 'created' | 'modified' | 'deleted' | 'restored';
  agentId: string;
  agentName: string;
  timestamp: string;
  summary: string;
}

export interface LiveStudioActivityEvent {
  id: string;
  timestamp: string;
  type:
    | 'file_created'
    | 'file_modified'
    | 'folder_created'
    | 'path_renamed'
    | 'path_deleted'
    | 'backup_restored'
    | 'build'
    | 'tests'
    | 'diagnostics'
    | 'preview'
    | 'agent_action';
  agentId?: string;
  agentName?: string;
  path?: string;
  status: 'ok' | 'error' | 'warning' | 'running';
  message: string;
}

export interface WorkspaceSearchMatch {
  path: string;
  line: number;
  column: number;
  preview: string;
}

export type LiveStudioProjectType =
  | 'web-dist'
  | 'web-vite-ts'
  | 'web-static'
  | 'python'
  | 'node'
  | 'empty';

export interface LiveStudioStateSnapshot {
  activePath: string;
  projectName: string;
  projectType: LiveStudioProjectType;
  hasIndexHtml: boolean;
  hasDistIndex: boolean;
  previewEntry: string;
  htmlEntries?: string[];
  projects: WorkspaceProject[];
  files: WorkspaceFile[];
  attributions: FileChangeAttribution[];
  backups: BackupEntry[];
  operations: OperationLog[];
  activityLog: LiveStudioActivityEvent[];
}

export interface AutonomousTeamMemberPlan {
  agentId: string;
  agentName: string;
  role: AgentRole;
  specializedRole?: string;
  domain?: EngineeringDomain;
  specialty: string;
  score: number;
  matchedCapabilities: string[];
  reason: string;
  waveIndex: number;
  dependsOnAgentIds: string[];
  criticalDependencies?: string[];
  optionalDependencies?: string[];
  assignedSkillIds?: string[];
  deliverable?: string;
  responsibility: string;
  dynamicallyAdded?: boolean;
  retired?: boolean;
}

export interface ExecutionWavePlan {
  waveIndex: number;
  focus: string;
  agentIds: string[];
}

export interface StructuredExecutionPlan {
  objective: string;
  functionalRequirements: string[];
  technicalRequirements: string[];
  architecture: string;
  participatingAgents: AutonomousTeamMemberPlan[];
  responsibilities: Record<string, string>;
  dependencies: Record<string, string[]>;
  criticalDependencies?: Record<string, string[]>;
  optionalDependencies?: Record<string, string[]>;
  dagValidated?: boolean;
  dagCycleWarnings?: string[];
  fileConflictZones?: string[];
  waves: ExecutionWavePlan[];
  validations: string[];
  expectedOutcome: string;
  requestKind?: string;
  complexityLevel: 'simple' | 'moderate' | 'complex';
  detectedDomains: string[];
  totalCatalogAgents: number;
  selectionRationale: string;
}

export interface TeamAdaptationEvent {
  id: string;
  timestamp: string;
  action: 'recruited' | 'retired';
  agentId: string;
  agentName: string;
  role: AgentRole;
  specializedRole?: string;
  reason: string;
  waveIndex: number;
  roundNumber: number;
}

export interface GlobalAgentExecution {
  executionId?: string;
  agentId: string;
  agentName: string;
  role: AgentRole;
  specializedRole?: string;
  domain?: EngineeringDomain;
  specialty: string;
  providerName: string;
  modelId: string;
  status: AgentRunStatus;
  task: string;
  round: number;
  waveIndex?: number;
  progress: number;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  waitMs?: number;
  processingMs?: number;
  modelCallMs?: number;
  retryMs?: number;
  toolchainMs?: number;
  output: string;
  error?: string;
  errorCategory?: AiErrorCategory;
  dependsOnAgentIds?: string[];
  criticalDependencies?: string[];
  optionalDependencies?: string[];
  optionalDepWarnings?: string[];
  dependsOnNames?: string[];
  blockedByAgentIds?: string[];
  blockedByNames?: string[];
  blockerReason?: string;
  partialValidResult?: boolean;
  routingReason?: string;
  selectionReason?: string;
  diversityApplied?: boolean;
  dynamicallyAdded?: boolean;
  retired?: boolean;
  toolLogs?: AgentToolExecutionLog[];
  recoveryEvents?: RecoveryEvent[];
  usage?: TokenUsageBreakdown;
  touchedFiles?: string[];
  generatedAssetUrls?: string[];
}

export interface GlobalChatRound {
  roundNumber: number;
  orchestratorPlan: string;
  executions: GlobalAgentExecution[];
  contradictions: string[];
  synthesis: string;
}

export interface GlobalLiveNote {
  id: string;
  role: 'user' | 'orchestrator';
  content: string;
  createdAt: string;
}

export interface GlobalChatRun {
  id: string;
  sessionId: string;
  instruction: string;
  mode: GlobalChatMode;
  coordinationMode?: CoordinationMode;
  selectionScope?: 'catalog' | 'selected';
  totalCatalogAgents?: number;
  routingProfile?: RoutingProfile;
  allowWorkspaceWrite?: boolean;
  maxRounds: number;
  freeModeOnly: boolean;
  orchestratorProvider: string;
  orchestratorModel: string;
  status: 'running' | 'paused' | 'completed' | 'error' | 'cancelled';
  createdAt: string;
  finishedAt?: string;
  durationMs?: number;
  rounds: GlobalChatRound[];
  finalSynthesis: string;
  liveNotes: GlobalLiveNote[];
  attachmentIds?: string[];
  memoryScopesUsed?: MemoryScope[];
  routingAssignments?: RoutingAssignment[];
  structuredPlan?: StructuredExecutionPlan;
  teamAdaptations?: TeamAdaptationEvent[];
  complexityLevel?: 'simple' | 'moderate' | 'complex';
  recoveryLog?: RecoveryEvent[];
  touchedFiles?: string[];
  projectPath?: string;
  usageTotals?: TokenUsageBreakdown;
  engineering?: EngineeringRunExtension;
  telemetry?: RunTelemetrySnapshot;
}

export interface GlobalSession {
  id: string;
  title: string;
  projectPath: string;
  mode: GlobalChatMode;
  maxRounds: number;
  freeModeOnly: boolean;
  selectedAgentIds: string[];
  runs: GlobalChatRun[];
  createdAt: string;
  updatedAt: string;
}

export type MemoryScope =
  | 'global'
  | 'project'
  | 'conversation'
  | 'agent'
  | 'task_history'
  | 'short_term'
  | 'long_term';

export type MemoryTier = 'short_term' | 'project' | 'long_term';

export interface MemoryItem {
  id: string;
  scope: MemoryScope;
  scopeId: string;
  tier?: MemoryTier;
  title: string;
  content: string;
  tags: string[];
  sourceAgentId?: string;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
}

export type TaskType =
  | 'global_chat'
  | 'image_gen'
  | 'repo_import'
  | 'doc_analysis'
  | 'agent_task';

export type TaskStatus =
  | 'queued'
  | 'pending'
  | 'planned'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'needs_intervention';

export interface TaskSubtaskRecord {
  id: string;
  title: string;
  status: TaskStatus;
  agentId?: string;
  dependsOn?: string[];
  error?: string;
}

export interface TaskRecord {
  id: string;
  type: TaskType;
  title: string;
  description?: string;
  projectId?: string;
  projectPath?: string;
  source?: string;
  priority?: 'low' | 'normal' | 'high' | 'critical';
  status: TaskStatus;
  progress: number;
  agentIds: string[];
  skills?: string[];
  providers?: string[];
  subtasks?: TaskSubtaskRecord[];
  dependsOn: string[];
  createdAt?: string;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  error?: string;
  resultSummary?: string;
  meta?: Record<string, string | number | boolean>;
}

export interface MediaAsset {
  id: string;
  prompt: string;
  revisedPrompt?: string;
  providerName: string;
  modelId: string;
  width: number;
  height: number;
  aspectRatio: string;
  mimeType: string;
  filename: string;
  fileUrl: string;
  projectPath?: string;
  savedToWorkspacePath?: string;
  createdAt: string;
}

export interface RepoSource {
  id: string;
  name: string;
  sourceType: 'local' | 'github_https';
  remoteUrl?: string;
  branch?: string;
  localPath: string;
  lastSyncedAt: string;
  fileCount: number;
  summary?: string;
}

export type IntelligenceSeverity = 'info' | 'warning' | 'error' | 'critical';

export type IncidentResolutionStatus =
  | 'pending'
  | 'diagnosing'
  | 'repairing'
  | 'verifying'
  | 'resolved'
  | 'escalated';

export type IncidentOrigin =
  | 'provider'
  | 'model'
  | 'agent'
  | 'tool'
  | 'project'
  | 'database'
  | 'ui'
  | 'user'
  | 'system';

export interface ConsultedModelOpinion {
  providerName: string;
  modelId: string;
  role: 'root_cause' | 'solution_proposal' | 'code_review' | 'risk_audit' | 'verification';
  summary: string;
  proposedActions: string[];
  riskScore: number;
  confidence: number;
  ok: boolean;
  durationMs: number;
  error?: string;
}

export interface ExecutedRepairChange {
  path: string;
  action: 'modify' | 'create' | 'rollback' | 'model_switch' | 'context_compact' | 'config';
  summary: string;
  backupId?: string;
}

export interface VerificationResultSummary {
  passed: boolean;
  staticChecksOk: boolean;
  testsExecuted: boolean;
  testsOk: boolean | null;
  details: string;
  regressionsDetected: boolean;
  rolledBack: boolean;
}

export interface IntelligenceIncidentRecord {
  id: string;
  timestamp: string;
  agentName: string;
  providerName: string;
  modelId: string;
  operation: string;
  componentOrFile: string;
  errorType: string;
  originalTechnicalMessage: string;
  probableCause: string;
  diagnosis: string;
  proposedSolution: string;
  consultedModels: ConsultedModelOpinion[];
  executedChanges: ExecutedRepairChange[];
  testResults: VerificationResultSummary | null;
  finalStatus: IncidentResolutionStatus;
  durationMs: number;
  severity: IntelligenceSeverity;
  origin: IncidentOrigin;
  runId?: string;
  taskId?: string;
  sessionId?: string;
  retryCount: number;
  maxRetries: number;
  relatedIncidentIds?: string[];
  cancellationKind?: 'user' | 'timeout' | 'internal' | 'none';
  consensus?: ConsensusEvaluation;
  patchHash?: string;
  repairOutcome?: RepairOutcomeStatus;
  updatedAt: string;
}

export interface TaskCheckpointRecord {
  id: string;
  ownerUid?: string;
  taskId: string;
  runId: string;
  sessionId: string;
  projectPath?: string;
  instruction: string;
  instructionFingerprint: string;
  status: 'active' | 'interrupted' | 'completed' | 'failed' | 'user_cancelled';
  currentRound: number;
  maxRounds: number;
  completedAgentIds: string[];
  failedAgentIds: string[];
  cancelledByUser: boolean;
  repairAttemptCount: number;
  maxRepairAttempts: number;
  snapshotRun: GlobalChatRun;
  createdAt: string;
  updatedAt: string;
}

export interface LanguageToolchainStatus {
  language: string;
  extensions: string[];
  toolName: string;
  installed: boolean;
  version?: string;
  note: string;
}

export interface LanguageFileDiagnostic {
  file: string;
  language: string;
  toolUsed: string;
  toolInstalled: boolean;
  checkedWithExternalTool: boolean;
  issues: Array<{
    line: number;
    severity: 'error' | 'warning' | 'info';
    message: string;
    rule?: string;
  }>;
  ok: boolean;
}

export interface MultiLanguageAuditReport {
  projectPath: string;
  timestamp: string;
  checkedFiles: number;
  languagesDetected: string[];
  toolchains: LanguageToolchainStatus[];
  fileReports: LanguageFileDiagnostic[];
  totalErrors: number;
  totalWarnings: number;
  ok: boolean;
}

export type DbDialect =
  | 'sqlite'
  | 'postgresql'
  | 'mysql'
  | 'mariadb'
  | 'sqlserver'
  | 'mongodb';

export interface DbColumnSpec {
  name: string;
  type: string;
  nullable?: boolean;
  primaryKey?: boolean;
  unique?: boolean;
  defaultValue?: string;
  references?: { table: string; column: string; onDelete?: string };
}

export interface DbTableSpec {
  name: string;
  columns: DbColumnSpec[];
  indexes?: Array<{ name?: string; columns: string[]; unique?: boolean }>;
}

export interface DbDesignResult {
  dialect: DbDialect;
  erMermaid: string;
  ddlSql: string;
  migrationSql: string;
  ormSnippet: string;
  indexRecommendations: string[];
  integrityWarnings: string[];
  productionSafe: boolean;
  requiresExplicitApproval: boolean;
}

export interface GeminiDiagnosticPackage {
  generatedAt: string;
  studioVersion: string;
  sanitized: true;
  redactedSecretCount: number;
  architectureSummary: {
    activeProjectPath: string;
    availableProviders: string[];
    totalIncidents: number;
    unresolvedIncidents: number;
  };
  affectedComponents: string[];
  modifiedFilesSummary: Array<{ path: string; status: string; summary: string }>;
  errorsDetected: Array<{
    id: string;
    timestamp: string;
    agentName: string;
    providerName: string;
    modelId: string;
    errorType: string;
    severity: IntelligenceSeverity;
    origin: IncidentOrigin;
    message: string;
    diagnosis: string;
    finalStatus: IncidentResolutionStatus;
  }>;
  testsExecuted: Array<{
    incidentId: string;
    passed: boolean;
    testsExecuted: boolean;
    details: string;
  }>;
  pendingIssues: string[];
  checkpointsSummary?: Array<{
    id: string;
    runId: string;
    status: string;
    currentRound: number;
    maxRounds: number;
    cancelledByUser: boolean;
  }>;
  toolchainsSummary?: Array<{
    language: string;
    toolName: string;
    installed: boolean;
    version?: string;
  }>;
  continuationInstructions: string;
}

// --- MINATO ENGINEERING CORE Client Types ---

export type EngineeringPhase =
  | 'PLAN'
  | 'RESEARCH'
  | 'DESIGN'
  | 'TEST'
  | 'IMPLEMENT'
  | 'REVIEW'
  | 'VERIFY'
  | 'DOCUMENT'
  | 'LEARN'
  | 'IMPROVE';

export const ENGINEERING_PHASE_ORDER: EngineeringPhase[] = [
  'PLAN',
  'RESEARCH',
  'DESIGN',
  'TEST',
  'IMPLEMENT',
  'REVIEW',
  'VERIFY',
  'DOCUMENT',
  'LEARN',
  'IMPROVE',
];

export type EngineeringDomain =
  | 'architecture'
  | 'development'
  | 'quality'
  | 'security'
  | 'intelligence';

export type SpecializedAgentRole =
  | 'principal_engineer'
  | 'software_architect'
  | 'system_architect'
  | 'technical_planner'
  | 'requirements_analyst'
  | 'research_agent'
  | 'backend_developer'
  | 'frontend_developer'
  | 'fullstack_developer'
  | 'api_developer'
  | 'database_engineer'
  | 'devops_engineer'
  | 'mobile_developer'
  | 'code_reviewer'
  | 'qa_engineer'
  | 'testing_specialist'
  | 'build_fixer'
  | 'refactoring_specialist'
  | 'performance_analyst'
  | 'security_engineer'
  | 'appsec_auditor'
  | 'dependency_auditor'
  | 'secrets_auditor'
  | 'permission_auditor'
  | 'learning_agent'
  | 'evaluation_agent'
  | 'context_manager'
  | 'documentation_agent'
  | 'model_routing_specialist'
  | 'agent_supervisor'
  | AgentRole;

export interface AgentPermissions {
  canReadWorkspace: boolean;
  canWriteWorkspace: boolean;
  canProposeDiffs: boolean;
  canRunDiagnostics: boolean;
  canRunTests: boolean;
  canApproveCriticalChanges: boolean;
  canModifySecurityRules: boolean;
  canBypassQualityGates: boolean;
  canMutateMemory: boolean;
}

export interface AgentBudgetLimits {
  maxTokensPerRun: number;
  maxDurationSec: number;
  maxToolCalls: number;
}

export type RoutingProfile =
  | 'fast'
  | 'balanced'
  | 'deep_reasoning'
  | 'coding'
  | 'research'
  | 'security'
  | 'budget'
  | 'free_only';

export type ConsensusStatus =
  | 'Consensus Reached'
  | 'Partial Consensus'
  | 'Disagreement'
  | 'Insufficient Evidence'
  | 'Escalated';

export interface ConsensusEvaluation {
  id?: string;
  runId?: string;
  timestamp: string;
  status: ConsensusStatus;
  agreementScore: number;
  evidenceScore: number;
  independenceScore: number;
  weightedConfidence: number;
  riskScore: number;
  winningSummary?: string;
  participantCount: number;
  independentModelCount: number;
  independentProviders?: number;
  agreedFiles: string[];
  agreedActions?: string[];
  contradictions: string[];
  missingEvidence: string[];
  requiresHumanReview?: boolean;
  reason?: string;
}

export type BusMessageType =
  | 'plan'
  | 'proposal'
  | 'evidence'
  | 'critique'
  | 'result'
  | 'warning'
  | 'contradiction'
  | 'decision'
  | 'error'
  | 'checkpoint';

export interface StructuredBusMessage {
  id: string;
  runId: string;
  taskId?: string;
  round: number;
  phase?: EngineeringPhase;
  fromAgentId: string;
  fromAgentName: string;
  fromRole?: string;
  toAgentId: string;
  type: BusMessageType;
  summary: string;
  content: string;
  references: Array<{ kind: string; target: string; line?: number; detail?: string }>;
  evidence: string[];
  dependencies: string[];
  status: 'sent' | 'delivered' | 'acknowledged' | 'resolved';
  timestamp: string;
}

export type WorkflowId =
  | 'plan'
  | 'research'
  | 'tdd'
  | 'implementation'
  | 'code_review'
  | 'security_review'
  | 'build_fix'
  | 'verify'
  | 'refactor'
  | 'documentation'
  | 'checkpoint'
  | 'learning'
  | 'evaluation'
  | 'dependency_audit'
  | 'harness_audit';

export interface WorkflowStepSpec {
  id: string;
  title: string;
  phase: EngineeringPhase;
  requiredRole?: AgentRole;
  requiresApproval?: boolean;
  description: string;
}

export interface WorkflowPreparedChange {
  path: string;
  action: 'modify' | 'create';
  reason: string;
  diff: string;
  applied: boolean;
  patchHash?: string;
  backupPath?: string | null;
}

export interface WorkflowDefinition {
  id: WorkflowId;
  name: string;
  description: string;
  category: EngineeringDomain;
  defaultMode: GlobalChatMode;
  recommendedRoutingProfile: RoutingProfile;
  phases: EngineeringPhase[];
  steps: WorkflowStepSpec[];
  requiresWorkspace: boolean;
  mutatesFiles: boolean;
  requiresApprovalForWrite: boolean;
  participatingRoles: AgentRole[];
  authorizedTools: AgentToolId[];
  successCriteria: string[];
}

export interface WorkflowStepExecution {
  stepId: string;
  title: string;
  phase: EngineeringPhase;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'skipped' | 'paused';
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  summary: string;
  evidence: string[];
}

export interface WorkflowRunRecord {
  id: string;
  workflowId: WorkflowId;
  workflowName: string;
  projectPath: string;
  objective: string;
  status: 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
  currentPhase: EngineeringPhase;
  steps: WorkflowStepExecution[];
  logs: string[];
  artifactSummary: string;
  artifacts: Record<string, unknown>;
  touchedFiles?: string[];
  preparedChanges?: WorkflowPreparedChange[];
  approvalState?: 'not_required' | 'proposal_only' | 'approved' | 'rejected';
  qualityGateReportId?: string;
  worktreeSession?: WorktreeSession;
  error?: string;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
}

export type SkillCategory =
  | 'languages'
  | 'frameworks'
  | 'backend'
  | 'frontend'
  | 'apis'
  | 'databases'
  | 'migrations'
  | 'architecture'
  | 'testing'
  | 'tdd'
  | 'security'
  | 'appsec'
  | 'debugging'
  | 'refactoring'
  | 'performance'
  | 'documentation'
  | 'devops'
  | 'containers'
  | 'git_workflows'
  | 'code_review'
  | 'model_routing'
  | 'context_management'
  | 'continuous_learning'
  | 'evaluation';

export interface SkillTestResult {
  passed: boolean;
  checkedAt: string;
  details: string;
}

export interface EngineeringSkill {
  id: string;
  name: string;
  category: SkillCategory;
  version: string;
  description: string;
  instructions: string;
  triggers: string[];
  dependencies: string[];
  recommendedTools: AgentToolId[];
  languages: string[];
  restrictions: string[];
  examples: string[];
  status: 'active' | 'inactive' | 'deprecated';
  usageCount: number;
  successRate: number;
  lastTestResult?: SkillTestResult;
  createdAt: string;
  updatedAt: string;
}

export type LearningState =
  | 'Candidate'
  | 'Evaluating'
  | 'Approved'
  | 'Rejected'
  | 'Deprecated';

export interface LearningEntry {
  id: string;
  title: string;
  pattern: string;
  trigger: string;
  context: string;
  recommendedAction: string;
  evidence: string[];
  confidence: number;
  frequency: number;
  origin: 'orchestrator' | 'repair_engine' | 'workflow' | 'manual' | 'evaluation';
  projectPath?: string;
  agentId?: string;
  clusterId: string;
  duplicateOf?: string;
  state: LearningState;
  version: number;
  promotedMemoryId?: string;
  promotedAt?: string;
  revertedAt?: string;
  evaluationNotes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface EvaluationRunRecord {
  id: string;
  benchmarkId: string;
  benchmarkName: string;
  subjectType: 'system' | 'agent' | 'model' | 'skill' | 'routing_profile';
  subjectId: string;
  providerName?: string;
  modelId?: string;
  passed: boolean;
  overallScore: number;
  criteria: Array<{
    name: string;
    score: number;
    passed: boolean;
    expected: string;
    obtained: string;
  }>;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number | null;
  costBasis: 'unavailable' | 'free_tier' | 'estimated_usd';
  regressionDetected: boolean;
  baselineScore?: number;
  createdAt: string;
}

export interface EvaluationSubjectComparison {
  subjectKey: string;
  subjectType: EvaluationRunRecord['subjectType'];
  subjectId: string;
  providerName?: string;
  modelId?: string;
  runs: number;
  passRatePct: number;
  avgScore: number;
  latestScore: number;
  latestPassed: boolean;
  avgLatencyMs: number;
  regressions: number;
  regressionCount: number;
}

export type QualityGateStatus =
  | 'PASS'
  | 'FAIL'
  | 'WARNING'
  | 'SKIPPED'
  | 'NOT_AVAILABLE';

export interface QualityGateCheckResult {
  key: string;
  label: string;
  status: QualityGateStatus;
  executed: boolean;
  toolUsed: string;
  command?: string;
  executedAt: string;
  durationMs: number;
  summary: string;
  details?: string;
}

export interface QualityGateReport {
  id: string;
  projectPath: string;
  timestamp: string;
  generatedAt?: string;
  ecosystemsDetected: string[];
  overallStatus: 'PASS' | 'FAIL' | 'WARNING';
  checks: QualityGateCheckResult[];
  passCount: number;
  failCount: number;
  warningCount: number;
  skippedCount: number;
  notAvailableCount: number;
}

export interface SecurityFinding {
  id: string;
  file: string;
  line: number;
  category:
    | 'agent_instructions'
    | 'permissions'
    | 'hooks_and_commands'
    | 'tools_and_scripts'
    | 'mcp_and_integrations'
    | 'secrets_and_env'
    | 'insecure_config'
    | 'code_vulnerability';
  severity: 'low' | 'medium' | 'high' | 'critical';
  title: string;
  evidence: string;
  impact: string;
  confidence: 'low' | 'medium' | 'high';
  recommendation: string;
}

export interface SecurityAuditReport {
  id: string;
  projectPath: string;
  timestamp: string;
  scannedFiles: number;
  scannedAgents: number;
  findings: SecurityFinding[];
  countsBySeverity: Record<'low' | 'medium' | 'high' | 'critical', number>;
  riskScore: number;
  limitations: string[];
  ok: boolean;
}

export interface WorktreeSession {
  id: string;
  projectPath: string;
  worktreePath: string;
  branchName: string;
  baseBranch: string;
  status: 'active' | 'merged' | 'cleaned' | 'unavailable';
  mode: 'git_worktree' | 'unavailable_no_git';
  createdAt: string;
  note: string;
  head?: string;
  isMain?: boolean;
  dirty?: boolean;
}

export interface PersistenceHealthReport {
  dataRoot: string;
  healthy: boolean;
  stores: Array<{
    storeName: string;
    filePath: string;
    exists: boolean;
    schemaVersion: number;
    expectedVersion: number;
    checksumValid: boolean;
    migratedFrom?: number;
    error?: string;
  }>;
  backups: Array<{
    id: string;
    storeName: string;
    filePath: string;
    schemaVersion: number;
    createdAt: string;
    sizeBytes: number;
  }>;
  corruptedStores: string[];
}

export interface ContextBudgetSnapshot {
  projectPath: string;
  totalEstimatedTokens: number;
  maxTokenBudget: number;
  includedFiles: Array<{ path: string; reason: string; estimatedTokens: number }>;
  omittedFilesCount: number;
  memoryItemsUsed: number;
  dependencyEdgesUsed: number;
  compacted: boolean;
  preservedEvidence: string[];
}

export type RepairOutcomeStatus =
  | 'resolved'
  | 'partially_resolved'
  | 'verification_pending'
  | 'failed'
  | 'rolled_back'
  | 'escalated';

export interface StagedRepairPatch {
  patchHash: string;
  incidentId?: string;
  projectPath: string;
  summary: string;
  files: Array<{
    path: string;
    action: 'modify' | 'create';
    diff: string;
    originalHash: string | null;
    newHash: string;
  }>;
  consensusStatus: ConsensusStatus;
  createdAt: string;
}

export interface EngineeringRunExtension {
  phasesCompleted: EngineeringPhase[];
  currentPhase: EngineeringPhase;
  routingProfile?: RoutingProfile;
  appliedSkillIds?: string[];
  consensus?: ConsensusEvaluation;
  contextSnapshot?: ContextBudgetSnapshot;
  contextBudget?: ContextBudgetSnapshot;
  qualityGateReportId?: string;
  securityAuditReportId?: string;
  extractedLearningIds?: string[];
  learningCandidatesExtracted?: number;
  approvalState?: 'not_required' | 'pending' | 'approved' | 'rejected';
  paused?: boolean;
  pausedAt?: string;
  worktreeId?: string;
  usedCapabilityIds?: string[];
  buildManifestSummary?: {
    id: string;
    status: 'in_progress' | 'completed' | 'incomplete';
    totalModules: number;
    verifiedCount: number;
    incompleteCount: number;
    failedCount: number;
    totalLines: number;
    modules: Array<{ path: string; status: string; lineCount: number; issues: string[] }>;
  };
  validationSummary?: {
    ok: boolean;
    dependencyStatus: 'ok' | 'esm_ready' | 'missing_packages';
    missingPackages: string[];
    crossModuleOk: boolean;
    crossModuleIssues: number;
    webglOk: boolean;
    webglCheckedFiles: number;
    testsExecuted: boolean;
    testsPassed: boolean | null;
    typecheckExecuted?: boolean;
    typecheckPassed?: boolean | null;
    buildExecuted: boolean;
    buildPassed: boolean | null;
    esbuildOk?: boolean | null;
    esbuildError?: string;
    previewEntry?: string;
    projectPath?: string;
    repairAttempts: number;
    liveStudioReady: boolean;
  };
}

export interface EngineeringDashboardOverview {
  generatedAt: string;
  persistence: {
    healthy: boolean;
    schemaVersions: Record<string, number>;
    backupCount: number;
    corruptedStores: string[];
  };
  agents: {
    total: number;
    enabled: number;
    byDomain: Record<EngineeringDomain | 'other', number>;
  };
  runs: {
    totalSessions: number;
    totalRuns: number;
    activeRuns: number;
    pausedRuns: number;
    completedRuns: number;
    failedRuns: number;
    cancelledRuns: number;
    successRatePct: number | null;
    avgDurationMs: number | null;
  };
  usage: {
    totalTokens: number;
    providerReportedTokens: number;
    estimatedTokens: number;
    estimatedCostUsd: number | null;
    costNotice: string;
    requests: number;
    failedRequests: number;
  };
  skills: {
    total: number;
    active: number;
    inactive: number;
    deprecated: number;
  };
  learnings: {
    total: number;
    candidate: number;
    evaluating: number;
    approved: number;
    rejected: number;
    deprecated: number;
  };
  workflows: {
    catalogCount: number;
    totalExecutions: number;
    completedExecutions: number;
    failedExecutions: number;
  };
  evaluations: {
    totalRuns: number;
    passedRuns: number;
    avgScore: number | null;
    regressionsDetected: number;
  };
  incidents: {
    total: number;
    resolved: number;
    escalated: number;
    rolledBack: number;
  };
  latestQualityGate?: {
    id: string;
    timestamp: string;
    overallStatus: 'PASS' | 'FAIL' | 'WARNING';
    passCount: number;
    failCount: number;
    warningCount: number;
  } | null;
  latestWorkflowRun?: {
    id: string;
    workflowId: WorkflowId;
    status: string;
    startedAt: string;
    touchedFilesCount: number;
  } | null;
  activeProjectPath: string;
}

export type OrchestratorStageId =
  | 'analysis'
  | 'planning'
  | 'distribution'
  | 'development'
  | 'integration'
  | 'testing'
  | 'fixing'
  | 'delivery';

export type TaskTimingCategory =
  | 'wait'
  | 'context'
  | 'toolchain'
  | 'model'
  | 'retry'
  | 'write'
  | 'validation';

export interface StageTimingRecord {
  id: OrchestratorStageId;
  order: number;
  label: string;
  status: 'pending' | 'running' | 'completed' | 'skipped' | 'failed';
  startedAt?: string;
  finishedAt?: string;
  durationMs: number;
  note?: string;
}

export interface AgentTimingRecord {
  executionId: string;
  agentId: string;
  agentName: string;
  role: AgentRole;
  specializedRole?: string;
  round: number;
  waveIndex: number;
  startedAt?: string;
  finishedAt?: string;
  durationMs: number;
  processingMs: number;
  waitMs: number;
  modelCallMs: number;
  retryMs: number;
  toolchainMs: number;
  finalStatus: AgentRunStatus;
  cacheHits: number;
}

export interface TaskTimingRecord {
  id: string;
  runId: string;
  executionId?: string;
  agentId: string;
  agentName: string;
  round: number;
  stageId: OrchestratorStageId;
  name: string;
  category: TaskTimingCategory;
  startedAt: string;
  finishedAt?: string;
  durationMs: number;
  status: 'running' | 'completed' | 'failed' | 'skipped';
  cacheHit?: boolean;
  detail?: string;
}

export interface WaitBlockageRecord {
  id: string;
  agentId: string;
  agentName: string;
  taskId?: string;
  stageId: OrchestratorStageId;
  waitingOnAgentIds: string[];
  blockingAgentId?: string;
  reason: string;
  necessary: boolean;
  startedAt: string;
  releasedAt?: string;
  durationMs: number;
}

export type ErrorRecoveryOutcome = 'RESUELTO' | 'PENDIENTE' | 'FALLIDO';

export interface ErrorChronometryRecord {
  errorId: string;
  occurredAt: string;
  resolvedAt?: string;
  agentId: string;
  agentName: string;
  relatedTask: string;
  errorType: string;
  originalMessage: string;
  stageId: OrchestratorStageId;
  stageLabel: string;
  attempts: number;
  recoveryDurationMs: number;
  totalToResolveMs: number;
  outcome: ErrorRecoveryOutcome;
}

export interface PerformanceBottleneckReport {
  fastestAgent?: { agentId: string; agentName: string; durationMs: number } | null;
  slowestAgent?: { agentId: string; agentName: string; durationMs: number } | null;
  slowestStage?: { stageId: OrchestratorStageId; label: string; durationMs: number } | null;
  mostBlockedAgent?: { agentId: string; agentName: string; waitMs: number } | null;
  totalModelCallMs: number;
  totalToolchainMs: number;
  totalRetryMs: number;
  totalWaitMs: number;
  avoidableWaitMs: number;
  sharedCacheHits: number;
  bottlenecks: string[];
}

export interface ProjectStopwatchRecord {
  projectName: string;
  status: 'running' | 'completed' | 'error' | 'cancelled';
  startedAt: string;
  finishedAt?: string;
  durationMs: number;
  summedAgentWorkMs: number;
  parallelismFactor: number;
  serverTimestamp: string;
}

export interface RunTelemetrySnapshot {
  runId: string;
  sessionId: string;
  instructionSummary: string;
  mode: GlobalChatMode;
  complexityLevel: 'simple' | 'moderate' | 'complex';
  currentStageId: OrchestratorStageId;
  project: ProjectStopwatchRecord;
  stages: StageTimingRecord[];
  agents: AgentTimingRecord[];
  tasks: TaskTimingRecord[];
  waits: WaitBlockageRecord[];
  errors: ErrorChronometryRecord[];
  performance: PerformanceBottleneckReport;
}

export interface RunComparisonDelta {
  currentRunId: string;
  baselineRunId: string;
  currentDurationMs: number;
  baselineDurationMs: number;
  durationDeltaMs: number;
  speedupPct: number;
  wallClockSavedMs: number;
  waitDeltaMs: number;
  errorsCurrent: number;
  errorsBaseline: number;
  cacheHitsCurrent: number;
  cacheHitsBaseline: number;
  stageDeltas: Array<{
    stageId: OrchestratorStageId;
    label: string;
    currentMs: number;
    baselineMs: number;
    deltaMs: number;
  }>;
}

// --- MINATO AI RESILIENCE ENGINE TYPES ---

export type ResilienceErrorCategory =
  | AiErrorCategory
  | 'insufficient_permissions'
  | 'service_unavailable'
  | 'bad_request'
  | 'config_error';

export interface KeyHealthRecord {
  keyId: string;
  providerName: string;
  slot: 'primary' | 'backup';
  backupIndex: number;
  label: string;
  keyPreview: string;
  enabled: boolean;
  priority: number;
  weight: number;
  status: KeyStatus;
  circuitState: 'closed' | 'open' | 'half_open';
  activeLeases: number;
  requests: number;
  successes: number;
  errors: number;
  consecutiveFailures: number;
  avgLatencyMs: number;
  lastLatencyMs?: number;
  lastUsedAt?: string;
  lastSuccessAt?: string;
  lastErrorAt?: string;
  lastErrorCategory?: ResilienceErrorCategory;
  lastErrorMessage?: string;
  lastHttpStatus?: number;
  recoverAt?: number | null;
  remainingRequests?: number | null;
  remainingTokens?: number | null;
  resetRequests?: string | null;
  resetTokens?: string | null;
}

export type ResilienceEventType =
  | 'key_rotated'
  | 'key_rate_limited'
  | 'key_quota_exhausted'
  | 'key_invalid'
  | 'key_permission_denied'
  | 'key_service_unavailable'
  | 'key_recovered'
  | 'key_tested'
  | 'key_added'
  | 'key_updated'
  | 'key_deleted'
  | 'provider_fallback'
  | 'circuit_opened'
  | 'circuit_closed'
  | 'budget_warning';

export interface ResilienceEventRecord {
  id: string;
  timestamp: string;
  ownerUid?: string;
  type: ResilienceEventType;
  providerName: string;
  keyId?: string;
  keyLabel?: string;
  keyPreview?: string;
  targetProvider?: string;
  targetKeyPreview?: string;
  httpStatus?: number;
  errorCategory?: ResilienceErrorCategory;
  recoverAt?: number | null;
  message: string;
  runId?: string;
  agentId?: string;
}

export interface ResilienceBudgetConfig {
  maxDailyRequests: number;
  maxDailyEstimatedUsd: number;
  perKeyMaxRequestsPerMinute: number;
  perProviderTimeoutMs: number;
  circuitBreakerThreshold: number;
  circuitBreakerCooldownMs: number;
}

export interface ProviderResilienceSnapshot {
  providerName: string;
  enabled: boolean;
  priority: number;
  totalKeys: number;
  availableKeys: number;
  inUseKeys: number;
  rateLimitedKeys: number;
  quotaExhaustedKeys: number;
  invalidKeys: number;
  permissionDeniedKeys: number;
  unavailableKeys: number;
  disabledKeys: number;
  pendingKeys: number;
  avgLatencyMs: number;
  totalRequests: number;
  totalErrors: number;
  nextRecoveryAt: number | null;
  keys: KeyHealthRecord[];
}

export interface ResilienceOverviewSnapshot {
  generatedAt: string;
  fleetSummary: {
    totalProviders: number;
    activeProviders: number;
    providersWithHealthyKeys: number;
    totalKeys: number;
    availableKeys: number;
    inUseKeys: number;
    rateLimitedKeys: number;
    quotaExhaustedKeys: number;
    invalidKeys: number;
    disabledKeys: number;
    avgLatencyMs: number;
    totalRequests: number;
    totalErrors: number;
    nextRecoveryAt: number | null;
  };
  providers: ProviderResilienceSnapshot[];
  events: ResilienceEventRecord[];
  budget: ResilienceBudgetConfig;
  budgetUsage: {
    dailyRequests: number;
    dailyEstimatedUsd: number;
  };
}

export interface CommunityQuotaSnapshot {
  generatedAt: string;
  actorTier: 'byok' | 'community_shared';
  limits: {
    dailySharedRequestsLimit: number;
    minuteSharedRequestsLimit: number;
  };
  actorUsage: {
    usedToday: number;
    remainingDaily: number;
    usedLastMinute: number;
    remainingMinute: number;
  };
  sharedProviders: string[];
  ownerConfiguredProviders?: string[];
  byokProviders: string[];
  localProviders: string[];
  paidCreditProviders?: string[];
  guidance: string;
}

export type RepoPlatform = 'github' | 'gitlab' | 'sourcegraph' | 'npm' | 'pypi';

export interface RepoSearchResult {
  platform: RepoPlatform;
  fullName: string;
  description: string;
  url: string;
  stars?: number;
  language?: string;
  license?: string;
  updatedAt?: string;
  latestVersion?: string;
  archived?: boolean;
}

export interface RepoReleaseInfo {
  tag: string;
  name: string;
  publishedAt?: string;
  prerelease?: boolean;
  url?: string;
  notesExcerpt?: string;
}

export interface RepoCommitInfo {
  sha: string;
  message: string;
  author?: string;
  date?: string;
  url?: string;
}

export interface RepoIssueOrPrInfo {
  number: number;
  title: string;
  state: string;
  isPullRequest: boolean;
  updatedAt?: string;
  url?: string;
}

export interface RepoVulnerabilityInfo {
  id: string;
  summary: string;
  severity?: string;
  aliases?: string[];
  fixedIn?: string;
}

export interface RepoInspectionReport {
  platform: RepoPlatform;
  fullName: string;
  url: string;
  defaultBranch?: string;
  description?: string;
  stars?: number;
  forks?: number;
  openIssuesCount?: number;
  language?: string;
  license?: string;
  topics?: string[];
  archived?: boolean;
  updatedAt?: string;
  pushedAt?: string;
  readmeExcerpt?: string;
  changelogExcerpt?: string;
  configFilesFound?: string[];
  treeEntries?: Array<{ path: string; type: 'blob' | 'tree' }>;
  releases?: RepoReleaseInfo[];
  tags?: string[];
  commits?: RepoCommitInfo[];
  issues?: RepoIssueOrPrInfo[];
  pullRequests?: RepoIssueOrPrInfo[];
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  vulnerabilities?: RepoVulnerabilityInfo[];
  fetchedAt: string;
}

export interface PackageRegistryReport {
  registry: 'npm' | 'pypi';
  name: string;
  latestVersion: string;
  description?: string;
  license?: string;
  homepage?: string;
  repositoryUrl?: string;
  publishedAt?: string;
  dependencies?: Record<string, string>;
  vulnerabilities?: RepoVulnerabilityInfo[];
  fetchedAt: string;
}

export interface OpenSourceEvaluationReport {
  target: string;
  platform: RepoPlatform;
  latestVersion?: string;
  license?: string;
  maintenanceStatus: 'active' | 'moderate' | 'stale' | 'archived' | 'unknown';
  securityStatus: 'clean' | 'vulnerabilities_found' | 'unchecked';
  vulnerabilities: RepoVulnerabilityInfo[];
  projectCompatibility?: {
    hasActivePackageJson: boolean;
    alreadyInstalledVersion?: string;
    notes: string[];
  };
  summaryMarkdown: string;
  fetchedAt: string;
}

export interface KnowledgeSourceSummary {
  sourceId: string;
  ownerUid: string;
  sourceType: 'document' | 'web' | 'repo';
  title: string;
  urlOrPath: string;
  chunkCount: number;
  fetchedAt: string;
  publishedAt?: string;
  staleAfter?: string;
  isStale: boolean;
}

export interface KnowledgeSearchHit {
  chunkId: string;
  sourceId: string;
  sourceType: 'document' | 'web' | 'repo';
  title: string;
  urlOrPath: string;
  snippet: string;
  score: number;
  lexicalScore: number;
  semanticScore: number;
  fetchedAt: string;
  publishedAt?: string;
  isStale: boolean;
}

export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
  };
  readOnly: boolean;
}

export interface McpResourceDescriptor {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpServerPublic {
  id: string;
  ownerUid: string;
  name: string;
  endpointUrl: string;
  transport: 'streamable_http' | 'sse_http';
  hasAuth: boolean;
  enabled: boolean;
  status: 'disconnected' | 'connected' | 'error';
  lastError?: string;
  protocolVersion?: string;
  serverInfo?: { name?: string; version?: string };
  tools: McpToolDescriptor[];
  resources: McpResourceDescriptor[];
  lastConnectedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface McpActivityLogEntry {
  id: string;
  ownerUid: string;
  serverId: string;
  serverName: string;
  action:
    | 'connect'
    | 'disconnect'
    | 'tools_list'
    | 'resources_list'
    | 'resource_read'
    | 'tool_call';
  detail: string;
  ok: boolean;
  durationMs: number;
  timestamp: string;
}

export type ExtensionCategory =
  | 'provider_preset'
  | 'agent_tool'
  | 'agent_profile'
  | 'skill_pack'
  | 'mcp_connector'
  | 'workflow_hook';

export type ExtensionPermission =
  | 'provider_network'
  | 'workspace_read'
  | 'workspace_write_approved'
  | 'memory_read'
  | 'document_read'
  | 'telemetry_read'
  | 'agent_hook';

export interface ExtensionManifest {
  id: string;
  name: string;
  version: string;
  category: ExtensionCategory;
  description: string;
  author?: string;
  entryType: 'builtin_module' | 'declarative_preset' | 'mcp_manifest' | 'workflow_hook';
  permissions: ExtensionPermission[];
  capabilities: string[];
  minStudioVersion: string;
  homepage?: string;
  configSchemaKeys?: string[];
}

export interface ExtensionRecord {
  manifest: ExtensionManifest;
  builtin: boolean;
  enabled: boolean;
  compatible: boolean;
  compatibilityNote: string;
  registeredAt: string;
  updatedAt: string;
}

export interface ContextOptimizationNotice {
  provider?: string;
  model?: string;
  estimatedTokensBefore: number;
  estimatedTokensAfter: number;
  maxInputTokens: number;
  compactedComponents: string[];
  retryPass?: boolean;
}

export interface ContextOverflowAlert {
  message: string;
  overflowComponent?: string;
  canRetryReduced: boolean;
  provider?: string;
}

export type ExecutionSource =
  | 'chat'
  | 'global_chat'
  | 'live_studio'
  | 'repair'
  | 'workflow'
  | 'agent'
  | 'research'
  | 'projects'
  | 'tasks'
  | 'documents'
  | 'engineering'
  | 'providers'
  | 'system';

export type ExecutionStatus =
  | 'pending'
  | 'queued'
  | 'analyzing'
  | 'running'
  | 'waiting_response'
  | 'completed'
  | 'completed_with_warnings'
  | 'recovering'
  | 'retrying'
  | 'failed'
  | 'blocked'
  | 'cancelled'
  | 'success'
  | 'recovered';

export type ExecutionOutcome = 'good' | 'bad' | 'active';

export type ExecutionSeverity =
  | 'info'
  | 'warning'
  | 'recoverable_error'
  | 'critical_error'
  | 'blocking_error';

export interface StructuredErrorDiagnosis {
  errorCode: string;
  errorCategory: string;
  humanSummary: string;
  technicalCause: string;
  originModule: string;
  affectedStage: string;
  originProvider: string;
  originModel: string;
  impact: string;
  recoveryAttempted: boolean;
  recoveryResult: string;
  suggestedAction: string;
  canRetryAutomatically: boolean;
  rawOriginalError: string;
}

export interface ExecutionTimelineEvent {
  timestamp: string;
  status: ExecutionStatus;
  stage?: string;
  severity?: ExecutionSeverity;
  message: string;
  providerName?: string;
  modelId?: string;
}

export interface ExecutionProviderSwitch {
  timestamp: string;
  fromProvider: string;
  fromModel: string;
  toProvider: string;
  toModel: string;
  reason: string;
  errorCategory?: string;
}

export interface ExecutionHistoryEntry {
  id: string;
  ownerUid: string;
  timestamp: string;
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
  outcome: ExecutionOutcome;
  status: ExecutionStatus;
  severity?: ExecutionSeverity;
  durationMs: number;
  retries: number;
  keyRotations: number;
  providerSwitches: ExecutionProviderSwitch[];
  recovered: boolean;
  originalError?: string;
  originalErrorCategory?: string;
  finalError?: string;
  recoverySummary?: string;
  diagnosis?: StructuredErrorDiagnosis;
  timeline?: ExecutionTimelineEvent[];
  metadata?: Record<string, string | number | boolean>;
}

export interface ExecutionHistorySummary {
  total: number;
  good: number;
  bad: number;
  active?: number;
  success: number;
  recovered: number;
  completedWithWarnings?: number;
  failed: number;
  blocked?: number;
  cancelled: number;
  totalRetries: number;
  totalProviderSwitches: number;
  avgDurationMs: number;
  bySeverity?: Record<ExecutionSeverity, number>;
  distinct: {
    agents: string[];
    providers: string[];
    models: string[];
    projects?: string[];
    severities?: ExecutionSeverity[];
  };
}

export type ErrorVaultStatus =
  | 'pending'
  | 'diagnosing'
  | 'repairing'
  | 'verifying'
  | 'resolved'
  | 'escalated';

export type ErrorVaultSeverity = 'warning' | 'error' | 'critical';

export type ErrorVaultExportFormat = 'json' | 'markdown' | 'txt';

export interface ErrorVaultValidationSnapshot {
  typecheck?: 'PASS' | 'FAIL' | 'SKIPPED' | 'N/A';
  lint?: 'PASS' | 'FAIL' | 'SKIPPED' | 'N/A';
  tests?: 'PASS' | 'FAIL' | 'SKIPPED' | 'N/A';
  build?: 'PASS' | 'FAIL' | 'SKIPPED' | 'N/A';
  liveStudio?: 'PASS' | 'FAIL' | 'SKIPPED' | 'N/A';
  notes?: string;
}

export interface ErrorVaultRecord {
  id: string;
  ownerUid: string;
  timestamp: string;
  updatedAt: string;
  project: string;
  runId: string;
  agent: string;
  provider: string;
  model: string;
  errorType: string;
  severity: ErrorVaultSeverity;
  affectedFileOrComponent: string;
  technicalMessage: string;
  probableCause: string;
  diagnosis: string;
  solutionAppliedOrProposed: string;
  retryCount: number;
  validationResults: ErrorVaultValidationSnapshot;
  status: ErrorVaultStatus;
  nonReproducible: boolean;
  unresolvedDetails: string;
  contextSummary: string;
}

export interface ErrorVaultSummary {
  total: number;
  resolved: number;
  pendingTotal: number;
  nonReproducible: number;
  bySeverity: Record<ErrorVaultSeverity, number>;
  byStatus: Record<ErrorVaultStatus, number>;
  distinct: {
    agents: string[];
    providers: string[];
    models: string[];
    projects: string[];
    runIds: string[];
  };
}

