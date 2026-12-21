import type {
  AgentRole,
  AgentToolId,
  AiErrorCategory,
  CoordinationMode,
  GlobalChatMode,
  IncidentResolutionStatus,
  ModelCapability,
} from '../types.ts';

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
  // Architecture & Design
  | 'principal_engineer'
  | 'software_architect'
  | 'system_architect'
  | 'technical_planner'
  | 'requirements_analyst'
  | 'research_agent'
  // Development
  | 'backend_developer'
  | 'frontend_developer'
  | 'fullstack_developer'
  | 'api_developer'
  | 'database_engineer'
  | 'devops_engineer'
  | 'mobile_developer'
  // Quality & Verification
  | 'code_reviewer'
  | 'qa_engineer'
  | 'testing_specialist'
  | 'build_fixer'
  | 'refactoring_specialist'
  | 'performance_analyst'
  // Security & Hardening
  | 'security_engineer'
  | 'appsec_auditor'
  | 'dependency_auditor'
  | 'secrets_auditor'
  | 'permission_auditor'
  // Intelligence & Learning
  | 'learning_agent'
  | 'evaluation_agent'
  | 'context_manager'
  | 'documentation_agent'
  | 'model_routing_specialist'
  | 'agent_supervisor'
  // Operations, Observability, Accessibility, Data & Release (MINATO 40-Agent Expansion)
  | 'observability_engineer'
  | 'reliability_engineer'
  | 'accessibility_auditor'
  | 'data_engineer'
  | 'integration_specialist'
  | 'e2e_automation_engineer'
  | 'performance_optimizer'
  | 'release_manager'
  // Legacy / Base aliases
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

export interface AgentEvaluationRecord {
  id: string;
  timestamp: string;
  score: number;
  passed: boolean;
  taskSummary: string;
  notes: string;
}

export interface AgentMetricsRecord {
  totalRuns: number;
  completedRuns: number;
  failedRuns: number;
  avgDurationMs: number;
  totalTokens: number;
  lastRunAt?: string;
}

export interface SpecializedAgentDefinition {
  id: string;
  name: string;
  description: string;
  baseRole: AgentRole;
  specializedRole: SpecializedAgentRole;
  domain: EngineeringDomain;
  specialty: string;
  systemInstructions: string;
  allowedTools: AgentToolId[];
  permissions: AgentPermissions;
  restrictions: string[];
  deliverable?: string;
  doNotDo?: string[];
  whenToIntervene?: string;
  escalateTo?: string;
  budget: AgentBudgetLimits;
  color: string;
  enabledByDefault: boolean;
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

export type BusMessageStatus = 'sent' | 'delivered' | 'acknowledged' | 'resolved';

export interface StructuredBusReference {
  kind: 'file' | 'test' | 'diagnostic' | 'log' | 'url' | 'commit';
  target: string;
  line?: number;
  detail?: string;
}

export interface StructuredBusMessage {
  id: string;
  runId: string;
  ownerUid?: string;
  taskId?: string;
  round: number;
  phase?: EngineeringPhase;
  fromAgentId: string;
  fromAgentName: string;
  fromRole?: string;
  toAgentId: string | 'all';
  type: BusMessageType;
  content: string;
  summary: string;
  references: StructuredBusReference[];
  evidence: string[];
  dependencies: string[];
  status: BusMessageStatus;
  timestamp: string;
}

export type ConsensusStatus =
  | 'Consensus Reached'
  | 'Partial Consensus'
  | 'Disagreement'
  | 'Insufficient Evidence'
  | 'Escalated';

export interface ConsensusProposalInput {
  agentId: string;
  agentName: string;
  role: string;
  providerName: string;
  modelId: string;
  diagnosis: string;
  rootCause: string;
  proposedActions: string[];
  affectedFiles: string[];
  requiredTests: string[];
  evidence: string[];
  riskScore: number;
  confidence: number;
  historicalPrecision?: number;
  testVerified?: boolean | null;
}

export interface ConsensusEvaluation {
  id: string;
  runId?: string;
  timestamp: string;
  status: ConsensusStatus;
  agreementScore: number; // 0..1
  evidenceScore: number; // 0..1
  independenceScore: number; // 0..1
  weightedConfidence: number; // 0..1
  riskScore: number; // 0..1 normalized average risk
  winningSummary: string;
  agreedFiles: string[];
  agreedActions: string[];
  contradictions: string[];
  missingEvidence: string[];
  requiresHumanReview: boolean;
  reason: string;
  participantCount: number;
  independentModelCount: number;
  independentProviders?: number;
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
  description: string;
  requiredRole?: AgentRole;
  requiresApproval?: boolean;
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
  | 'evaluation'
  | 'observability'
  | 'reliability'
  | 'accessibility'
  | 'data_engineering'
  | 'integrations'
  | 'release';

export type SkillStatus = 'active' | 'inactive' | 'deprecated';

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
  purpose?: string;
  activationCondition?: string;
  expectedInputs?: string[];
  expectedOutputs?: string[];
  compatibleRoles?: AgentRole[];
  procedure?: string[];
  validationCriteria?: string[];
  errorHandling?: string;
  status: SkillStatus;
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

export interface EvaluationCriteriaResult {
  name: string;
  passed: boolean;
  score: number; // 0..1
  expected: string;
  obtained: string;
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
  overallScore: number; // 0..1
  criteria: EvaluationCriteriaResult[];
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number | null;
  costBasis: 'unavailable' | 'free_tier' | 'estimated_usd';
  regressionDetected: boolean;
  baselineScore?: number;
  createdAt: string;
}

export type QualityGateStatus =
  | 'PASS'
  | 'FAIL'
  | 'WARNING'
  | 'SKIPPED'
  | 'NOT_AVAILABLE';

export type QualityGateKey =
  | 'formatting'
  | 'lint'
  | 'typecheck'
  | 'unit_tests'
  | 'integration_tests'
  | 'security_checks'
  | 'build'
  | 'dependency_audit'
  | 'code_review'
  | 'final_verify';

export interface QualityGateCheckResult {
  key: QualityGateKey;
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

export type SecuritySeverity = 'low' | 'medium' | 'high' | 'critical';

export type SecurityAuditCategory =
  | 'agent_instructions'
  | 'permissions'
  | 'hooks_and_commands'
  | 'tools_and_scripts'
  | 'mcp_and_integrations'
  | 'secrets_and_env'
  | 'insecure_config'
  | 'code_vulnerability';

export interface SecurityFinding {
  id: string;
  file: string;
  line: number;
  category: SecurityAuditCategory;
  severity: SecuritySeverity;
  title: string;
  evidence: string;
  impact: string;
  confidence: 'high' | 'medium' | 'low';
  recommendation: string;
}

export interface SecurityAuditReport {
  id: string;
  projectPath: string;
  timestamp: string;
  scannedFiles: number;
  scannedAgents: number;
  findings: SecurityFinding[];
  countsBySeverity: Record<SecuritySeverity, number>;
  riskScore: number; // 0..100
  limitations: string[];
  ok: boolean;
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

export type WorktreeMode = 'git_worktree' | 'unavailable_no_git';

export interface WorktreeSession {
  id: string;
  projectPath: string;
  worktreePath: string;
  branchName: string;
  baseBranch: string;
  status: 'active' | 'merged' | 'cleaned' | 'unavailable';
  mode: WorktreeMode;
  createdAt: string;
  note: string;
  head?: string;
  isMain?: boolean;
  dirty?: boolean;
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

export interface ContextBudgetSnapshot {
  projectPath: string;
  totalEstimatedTokens: number;
  maxTokenBudget: number;
  includedFiles: Array<{ path: string; reason: string; estimatedTokens: number }>;
  omittedFilesCount: number;
  dependencyEdgesUsed: number;
  memoryItemsUsed: number;
  compacted: boolean;
  preservedEvidence: string[];
}

export interface EngineeringRunExtension {
  phasesCompleted: EngineeringPhase[];
  currentPhase: EngineeringPhase;
  paused?: boolean;
  pausedAt?: string;
  routingProfile?: RoutingProfile;
  appliedSkillIds?: string[];
  consensus?: ConsensusEvaluation;
  qualityGateReportId?: string;
  securityAuditReportId?: string;
  extractedLearningIds?: string[];
  learningCandidatesExtracted?: number;
  contextSnapshot?: ContextBudgetSnapshot;
  contextBudget?: ContextBudgetSnapshot;
  approvalState?: 'not_required' | 'pending' | 'approved' | 'rejected';
  activeMode?: GlobalChatMode;
  coordination?: CoordinationMode;
  lastErrorCategory?: AiErrorCategory;
  lastIncidentStatus?: IncidentResolutionStatus;
  requiredCapabilities?: ModelCapability[];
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

