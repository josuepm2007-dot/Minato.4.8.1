import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { AgentTools, CodingAgent } from './agent.ts';
import { inspectProjectDependencies } from './capabilities/dependencyInspector.ts';
import type { KnowledgeIndex } from './capabilities/knowledgeIndex.ts';
import { validatePreviewBundleInWorkspace } from './capabilities/livePreviewValidator.ts';
import {
  classifyResearchNeed,
  type ResearchHub,
} from './capabilities/researchHub.ts';
import { validateThreeJsProjectStatic } from './capabilities/toolRegistry.ts';
import {
  extractResearchUrls,
  searchDocumentRecords,
  webFetchForResearch,
  type WebResearchFetchResult,
} from './capabilities/webResearch.ts';
import type { McpClientManager } from './mcp/client.ts';
import {
  compactMessagesForBudget,
  isContextOverflowError,
  resolveModelContextSpec,
} from './contextBudgetManager.ts';
import { redactSecrets } from './cryptoVault.ts';
import type { ExecutionHistoryStore } from './executionHistory.ts';
import { checkAgentBudgetExceeded, validateAgentActionPermission } from './engineering/agents/catalog.ts';
import type { MinatoEngineeringCore } from './engineering/core.ts';
import {
  buildContinuationPrompt,
  type FileCompletenessReport,
  inspectFileCompleteness,
  mergeContinuedContent,
  type ProjectBuildManifest,
  verifyCrossModuleCompatibility,
} from './engineering/incrementalBuilder.ts';
import { SecurityAuditEngine } from './engineering/security/audit.ts';
import type {
  ConsensusProposalInput,
  EngineeringPhase,
  RoutingProfile,
} from './engineering/types.ts';
import {
  formatAttachmentsForPrompt,
  type UploadAnalyzerStore,
} from './fileAnalyzer.ts';
import { generateMediaImage } from './media.ts';
import {
  buildMultiWaveExecutionDag,
  buildStructuredExecutionPlan,
  evaluateMidRunAdaptation,
  formatStructuredPlanSummary,
  selectAutonomousTeam,
} from './orchestrator/autonomousDirector.ts';
import { MultiAgentMessageBus } from './orchestrator/messageBus.ts';
import { detectRoundContradictions as detectStackContradictions } from './orchestrator/contradictions.ts';
import type { ProviderRegistry } from './providers.ts';
import { SmartModelRouter } from './router.ts';
import type { StudioStore } from './studioStore.ts';
import type { MinatoAutonomousSupervisor } from './supervisor.ts';
import type { TaskContinuityManager } from './taskContinuity.ts';
import {
  ChronometryStore,
  compareTelemetryRuns,
  ORCHESTRATOR_STAGES,
  RunChronometer,
  stageLabelFor,
} from './telemetry/chronometry.ts';
import type {
  AgentProfile,
  AgentRunStatus,
  AgentToolExecutionLog,
  AiErrorCategory,
  AnalyzedUploadRecord,
  CoordinationMode,
  ErrorChronometryRecord,
  ExecutionProviderSwitch,
  GlobalAgentExecution,
  GlobalChatMode,
  GlobalChatRound,
  GlobalChatRun,
  GlobalLiveNote,
  IntelligenceIncidentRecord,
  ManualAgentOverride,
  MemoryScope,
  OrchestratorStageId,
  RecoveryEvent,
  RoutingAssignment,
  RunComparisonDelta,
  RunTelemetrySnapshot,
  StoredDocumentItem,
  StructuredExecutionPlan,
  TaskCheckpointRecord,
  TaskRecord,
  TaskTimingRecord,
  TeamAdaptationEvent,
  TokenUsageBreakdown,
} from './types.ts';
import { classifyAiError, UsageTracker } from './usageTracker.ts';
import type { WorkspaceManager } from './workspace.ts';

export interface GlobalChatRunInput {
  sessionId?: string;
  instruction: string;
  agentIds: string[];
  mode: GlobalChatMode;
  coordinationMode?: CoordinationMode;
  selectionScope?: 'catalog' | 'selected';
  routingProfile?: RoutingProfile;
  allowWorkspaceWrite?: boolean;
  autoSelectAgents?: boolean;
  manualOverrides?: ManualAgentOverride[];
  maxRounds: number;
  orchestratorProvider?: string;
  orchestratorModel?: string;
  allowPaid?: boolean;
  attachmentIds?: string[];
  documentIds?: string[];
  projectPath?: string;
  memoryScopes?: MemoryScope[];
  allowDuplicate?: boolean;
  reducedContext?: boolean;
  ownerUid?: string;
}

export type GlobalChatEvent =
  | { event: 'workspace_ready'; runId: string; projectPath: string; projectName: string }
  | { event: 'run_started'; run: GlobalChatRun; taskId: string }
  | {
      event: 'routing_assignments';
      runId: string;
      assignments: RoutingAssignment[];
      complexityLevel: 'simple' | 'moderate' | 'complex';
      rationale: string;
      totalCatalogAgents?: number;
      selectionScope?: 'catalog' | 'selected';
    }
  | {
      event: 'orchestrator_plan';
      runId: string;
      plan: string;
      tasks: Record<string, string>;
      structuredPlan?: StructuredExecutionPlan;
      assignments?: Array<{
        agentId: string;
        task: string;
        waveIndex: number;
        dependsOnAgentIds: string[];
        selectionReason?: string;
      }>;
    }
  | {
      event: 'team_adapted';
      runId: string;
      roundNumber: number;
      adaptation: TeamAdaptationEvent;
      totalSelected: number;
    }
  | { event: 'round_start'; runId: string; roundNumber: number }
  | {
      event: 'agent_status';
      runId: string;
      roundNumber: number;
      agentId: string;
      agentName?: string;
      role?: AgentProfile['role'];
      specializedRole?: string;
      specialty?: string;
      waveIndex?: number;
      dependsOnAgentIds?: string[];
      dependsOnNames?: string[];
      blockedByAgentIds?: string[];
      blockedByNames?: string[];
      blockerReason?: string;
      dynamicallyAdded?: boolean;
      retired?: boolean;
      selectionReason?: string;
      status: AgentRunStatus;
      progress: number;
      providerName: string;
      modelId: string;
      task?: string;
      error?: string;
      routingReason?: string;
      diversityApplied?: boolean;
    }
  | {
      event: 'agent_tool';
      runId: string;
      roundNumber: number;
      agentId: string;
      log: AgentToolExecutionLog;
    }
  | {
      event: 'recovery_event';
      runId: string;
      roundNumber: number;
      agentId: string;
      recovery: RecoveryEvent;
    }
  | {
      event: 'supervisor_event';
      runId: string;
      incident: IntelligenceIncidentRecord;
      message: string;
    }
  | {
      event: 'checkpoint_saved';
      runId: string;
      checkpointId: string;
      currentRound: number;
      status: TaskCheckpointRecord['status'];
    }
  | {
      event: 'agent_delta';
      runId: string;
      roundNumber: number;
      agentId: string;
      delta: string;
    }
  | {
      event: 'agent_done';
      runId: string;
      roundNumber: number;
      execution: GlobalAgentExecution;
    }
  | { event: 'live_note'; runId: string; note: GlobalLiveNote }
  | { event: 'contradictions'; runId: string; roundNumber: number; items: string[] }
  | { event: 'usage_update'; runId: string; usageTotals: TokenUsageBreakdown }
  | { event: 'synthesis_start'; runId: string; provider: string; model: string }
  | { event: 'synthesis_delta'; runId: string; delta: string }
  | { event: 'phase_change'; runId: string; phase: EngineeringPhase; paused?: boolean }
  | { event: 'stage_change'; runId: string; stageId: OrchestratorStageId; label: string }
  | { event: 'telemetry_update'; runId: string; telemetry: RunTelemetrySnapshot }
  | { event: 'task_timing'; runId: string; task: TaskTimingRecord }
  | { event: 'error_recorded'; runId: string; errorRecord: ErrorChronometryRecord }
  | { event: 'error_resolved'; runId: string; errorRecord: ErrorChronometryRecord }
  | {
      event: 'context_optimized';
      runId: string;
      agentId?: string;
      estimatedTokensBefore: number;
      estimatedTokensAfter: number;
      maxInputTokens: number;
      compactedComponents: string[];
      retryPass?: boolean;
    }
  | { event: 'run_done'; run: GlobalChatRun };

/**
 * Single-flight run-scoped cache keyed by workspace mutation epoch.
 * Coalesces redundant code_diagnostics, security_scan, code_graph, tests and build subprocesses
 * across concurrent agents while automatically invalidating whenever any agent writes files.
 */
class RunInspectionCache {
  private epoch = 0;
  private filesCache = new Map<string, ReturnType<WorkspaceManager['listFiles']>>();
  private diagCache = new Map<string, Promise<Awaited<ReturnType<AgentTools['analyzeCode']>>>>();
  private testsCache = new Map<string, Promise<Awaited<ReturnType<AgentTools['runControlledAction']>>>>();
  private buildCache = new Map<string, Promise<Awaited<ReturnType<AgentTools['runControlledAction']>>>>();
  private securityCache = new Map<string, ReturnType<SecurityAuditEngine['runAudit']>>();
  private depGraphCache = new Map<string, ReturnType<CodingAgent['getDependencyGraph']>>();
  private webFetchCache = new Map<string, Promise<WebResearchFetchResult>>();

  invalidate(): void {
    this.epoch += 1;
  }

  getEpoch(): number {
    return this.epoch;
  }

  async fetchResearchUrl(url: string): Promise<{ data: WebResearchFetchResult; cacheHit: boolean }> {
    const existing = this.webFetchCache.get(url);
    if (existing) {
      return { data: await existing, cacheHit: true };
    }
    const promise = webFetchForResearch(url);
    this.webFetchCache.set(url, promise);
    return { data: await promise, cacheHit: false };
  }

  listFiles(workspace: WorkspaceManager, projectPath: string, limit = 160, ownerUid = 'local') {
    const key = `${this.epoch}::${ownerUid}::${projectPath}::${limit}`;
    const hit = this.filesCache.get(key);
    if (hit) return { data: hit, cacheHit: true };
    const data = workspace.listFiles('', projectPath, limit, ownerUid);
    this.filesCache.set(key, data);
    return { data, cacheHit: false };
  }

  async analyzeCode(tools: AgentTools, workspace: WorkspaceManager, projectPath: string, ownerUid = 'local') {
    const key = `${this.epoch}::${ownerUid}::${projectPath}`;
    const existing = this.diagCache.get(key);
    if (existing) {
      return { data: await existing, cacheHit: true };
    }
    const promise = tools.analyzeCode(workspace, ownerUid);
    this.diagCache.set(key, promise);
    return { data: await promise, cacheHit: false };
  }

  async runTests(tools: AgentTools, projectPath: string) {
    const key = `${this.epoch}::${projectPath}`;
    const existing = this.testsCache.get(key);
    if (existing) {
      return { data: await existing, cacheHit: true };
    }
    const promise = tools.runControlledAction('tests', true);
    this.testsCache.set(key, promise);
    return { data: await promise, cacheHit: false };
  }

  async runBuild(tools: AgentTools, projectPath: string) {
    const key = `${this.epoch}::${projectPath}`;
    const existing = this.buildCache.get(key);
    if (existing) {
      return { data: await existing, cacheHit: true };
    }
    const promise = tools.runControlledAction('build', true);
    this.buildCache.set(key, promise);
    return { data: await promise, cacheHit: false };
  }

  runSecurityAudit(
    secEngine: SecurityAuditEngine,
    workspace: WorkspaceManager,
    projectPath: string,
    agents: AgentProfile[]
  ) {
    const key = `${this.epoch}::${projectPath}`;
    const hit = this.securityCache.get(key);
    if (hit) return { data: hit, cacheHit: true };
    const data = secEngine.runAudit({
      workspace,
      projectPath,
      agents,
      maxFiles: 120,
    });
    this.securityCache.set(key, data);
    return { data, cacheHit: false };
  }

  getDependencyGraph(codingAgent: CodingAgent, projectPath: string, limit = 90) {
    const key = `${this.epoch}::${projectPath}::${limit}`;
    const hit = this.depGraphCache.get(key);
    if (hit) return { data: hit, cacheHit: true };
    const data = codingAgent.getDependencyGraph(limit);
    this.depGraphCache.set(key, data);
    return { data, cacheHit: false };
  }
}

interface ActiveRunControl {
  run: GlobalChatRun;
  ownerUid: string;
  taskId: string;
  masterAbort: AbortController;
  agentAborts: Map<string, AbortController>;
  userCancelledRun: boolean;
  userCancelledAgents: Set<string>;
  timedOutAgents: Set<string>;
  paused: boolean;
  resumeWaiters: Array<() => void>;
  callCount: number;
  maxCalls: number;
  chronometer?: RunChronometer;
  inspectionCache?: RunInspectionCache;
}

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  const limit = Math.max(1, concurrency);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      await worker(items[idx]);
    }
  });
  await Promise.all(runners);
}

function stripThinkAndExtractJson(raw: string): Record<string, unknown> | null {
  const cleaned = String(raw || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();
  if (!cleaned) return null;
  const fenceMatches = cleaned.matchAll(/```(?:json)?\s*([\s\S]*?)\s*```/g);
  for (const m of fenceMatches) {
    try {
      return JSON.parse(m[1].trim()) as Record<string, unknown>;
    } catch {
      // continue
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

function tryParseRelaxedJson(rawText: string): Record<string, unknown> | null {
  const cleaned = String(rawText || '')
    .trim()
    .replace(/,\s*([}\]])/g, '$1');
  if (!cleaned) return null;
  try {
    const parsed = JSON.parse(cleaned);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function isLikelyRelativeFilePath(candidate: string): string | null {
  let clean = String(candidate || '')
    .trim()
    .replace(/^['"`(<[]+|[`'")>:\]]+$/g, '')
    .replace(/^\.\//, '');
  if (!clean || clean.includes('..') || clean.startsWith('/') || clean.includes('://')) {
    return null;
  }
  if (!/^[A-Za-z0-9_.\-/]+$/.test(clean)) return null;
  if (!/\.[A-Za-z0-9]{1,8}$/.test(clean)) return null;
  return clean;
}

function inferPathFromCodeBlockContext(
  beforeText: string,
  fenceMeta: string,
  codeBody: string
): string | null {
  const metaParts = fenceMeta.split(/[\s:]+/).filter(Boolean);
  for (const part of metaParts.slice(1)) {
    const valid = isLikelyRelativeFilePath(part);
    if (valid) return valid;
  }
  if (fenceMeta.includes(':')) {
    const afterColon = fenceMeta.slice(fenceMeta.indexOf(':') + 1);
    const valid = isLikelyRelativeFilePath(afterColon);
    if (valid) return valid;
  }

  const firstLines = codeBody
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 2);
  for (const fl of firstLines) {
    const commentMatch = fl.match(
      /^(?:<!--|\/\*|\/\/|#)\s*([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.[A-Za-z0-9]{1,8})\s*(?:-->|\*\/)?$/
    );
    if (commentMatch) {
      const valid = isLikelyRelativeFilePath(commentMatch[1]);
      if (valid) return valid;
    }
  }

  const lines = beforeText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^[-*_]{3,}$/.test(l) && !l.startsWith('```'))
    .slice(-4);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const backtickMatches = Array.from(line.matchAll(/`([^`]+)`/g));
    for (const bm of backtickMatches.reverse()) {
      const valid = isLikelyRelativeFilePath(bm[1]);
      if (valid) return valid;
    }
    const plainMatch = line.match(
      /(?:^|\s|[*#:-])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.[A-Za-z0-9]{1,8})(?=$|[\s*:)`])/
    );
    if (plainMatch) {
      const valid = isLikelyRelativeFilePath(plainMatch[1]);
      if (valid) return valid;
    }
  }

  return null;
}

export function extractMinatoActions(
  raw: string,
  allowMarkdownFallback = false
): {
  folders: string[];
  files: Array<{ path: string; action: 'create' | 'modify'; content: string }>;
  memory?: { title: string; content: string; tags?: string[] };
} | null {
  const folderSet = new Set<string>();
  const fileMap = new Map<
    string,
    { path: string; action: 'create' | 'modify'; content: string }
  >();
  let memory: { title: string; content: string; tags?: string[] } | undefined;

  const consumeActionObject = (obj: Record<string, unknown>) => {
    if (Array.isArray(obj.folders)) {
      for (const f of obj.folders) {
        const cleanFolder = String(f || '').trim().replace(/^\/+/, '');
        if (cleanFolder) folderSet.add(cleanFolder);
      }
    }
    if (Array.isArray(obj.files)) {
      for (const item of obj.files) {
        if (!item || typeof item !== 'object') continue;
        const fObj = item as Record<string, unknown>;
        const rel = String(fObj.path || '').trim().replace(/^\.\//, '');
        const content = typeof fObj.content === 'string' ? fObj.content : '';
        const action =
          String(fObj.action || 'modify').toLowerCase() === 'create'
            ? 'create'
            : 'modify';
        if (rel) {
          fileMap.set(rel, { path: rel, action, content });
        }
      }
    }
    const memRaw =
      obj.memory && typeof obj.memory === 'object'
        ? (obj.memory as Record<string, unknown>)
        : null;
    if (
      memRaw &&
      typeof memRaw.title === 'string' &&
      typeof memRaw.content === 'string'
    ) {
      memory = {
        title: memRaw.title.trim(),
        content: memRaw.content.trim(),
        tags: Array.isArray(memRaw.tags) ? memRaw.tags.map(String) : undefined,
      };
    }
  };

  // 1. Parse all ```minato-actions blocks
  const actionRegex = /```minato-actions\s*([\s\S]*?)\s*```/gi;
  for (const match of raw.matchAll(actionRegex)) {
    const parsed = tryParseRelaxedJson(match[1]);
    if (parsed) consumeActionObject(parsed);
  }

  // 2. Also inspect ```json blocks that explicitly look like minato action payloads
  if (fileMap.size === 0) {
    const jsonRegex = /```json\s*([\s\S]*?)\s*```/gi;
    for (const match of raw.matchAll(jsonRegex)) {
      const parsed = tryParseRelaxedJson(match[1]);
      if (parsed && (Array.isArray(parsed.files) || Array.isArray(parsed.folders))) {
        consumeActionObject(parsed);
      }
    }
  }

  // 3. Fallback: extract named fenced code blocks when LLM omitted minato-actions wrapper
  if (allowMarkdownFallback && fileMap.size === 0) {
    const fenceRegex = /(?:^|\r?\n)```([^\r\n`]*)\r?\n([\s\S]*?)\r?\n```(?=\r?\n|$)/g;
    const unnamedCandidates: Array<{ lang: string; body: string }> = [];
    let lastFenceEnd = 0;
    for (const match of raw.matchAll(fenceRegex)) {
      const matchStart = match.index || 0;
      const beforeStart = Math.max(lastFenceEnd, matchStart - 450);
      const beforeText = raw.slice(beforeStart, matchStart);
      lastFenceEnd = matchStart + match[0].length;

      const fenceMeta = (match[1] || '').trim();
      const lang = fenceMeta.split(/[\s:]/)[0]?.toLowerCase() || '';
      if (
        lang === 'minato-actions' ||
        lang === 'bash' ||
        lang === 'sh' ||
        lang === 'shell' ||
        lang === 'console' ||
        lang === 'diff'
      ) {
        continue;
      }
      const codeBody = match[2] || '';
      if (!codeBody.trim()) continue;
      const inferredPath = inferPathFromCodeBlockContext(
        beforeText,
        fenceMeta,
        codeBody
      );
      if (inferredPath) {
        fileMap.set(inferredPath, {
          path: inferredPath,
          action: 'create',
          content: codeBody,
        });
      } else {
        unnamedCandidates.push({ lang, body: codeBody });
      }
    }

    // Secondary inference for unnamed html/css/js fences when generating a web app
    const hasHtmlAlready = Array.from(fileMap.keys()).some((p) =>
      /\.html?$/i.test(p)
    );
    if (!hasHtmlAlready) {
      const htmlCand = unnamedCandidates.find(
        (c) =>
          (c.lang === 'html' || c.lang === 'htm') &&
          (/<!doctype\s+html/i.test(c.body) || /<html[\s>]/i.test(c.body))
      );
      if (htmlCand) {
        fileMap.set('index.html', {
          path: 'index.html',
          action: 'create',
          content: htmlCand.body,
        });
      }
    }

    const htmlEntry = Array.from(fileMap.values()).find((f) =>
      /\.html?$/i.test(f.path)
    );
    let expectedCssPath = 'styles.css';
    let expectedJsPath = 'app.js';
    if (htmlEntry) {
      const htmlDir = path.posix.dirname(htmlEntry.path);
      const prefixDir = htmlDir && htmlDir !== '.' ? `${htmlDir}/` : '';
      const cssRef = htmlEntry.content.match(
        /<link[^>]+href=["'](?:\.\/)?([^"'?#>]+\.css)["']/i
      );
      if (cssRef?.[1]) {
        const cleanCss = isLikelyRelativeFilePath(
          cssRef[1].startsWith('/') ? cssRef[1].slice(1) : `${prefixDir}${cssRef[1]}`
        );
        if (cleanCss) expectedCssPath = cleanCss;
      } else if (prefixDir) {
        expectedCssPath = `${prefixDir}styles.css`;
      }

      const jsRef = htmlEntry.content.match(
        /<script[^>]+src=["'](?:\.\/)?([^"'?#>]+\.js)["']/i
      );
      if (jsRef?.[1]) {
        const cleanJs = isLikelyRelativeFilePath(
          jsRef[1].startsWith('/') ? jsRef[1].slice(1) : `${prefixDir}${jsRef[1]}`
        );
        if (cleanJs) expectedJsPath = cleanJs;
      } else if (prefixDir) {
        expectedJsPath = `${prefixDir}app.js`;
      }
    }

    if (!Array.from(fileMap.keys()).some((p) => /\.css$/i.test(p))) {
      const cssCand = unnamedCandidates.find(
        (c) => c.lang === 'css' && c.body.includes('{') && c.body.includes('}')
      );
      if (cssCand) {
        fileMap.set(expectedCssPath, {
          path: expectedCssPath,
          action: 'create',
          content: cssCand.body,
        });
      }
    }

    if (!Array.from(fileMap.keys()).some((p) => /\.(m?js|ts)$/i.test(p))) {
      const jsCand = unnamedCandidates.find(
        (c) =>
          (c.lang === 'js' || c.lang === 'javascript') &&
          c.body.trim().length > 20
      );
      if (jsCand) {
        fileMap.set(expectedJsPath, {
          path: expectedJsPath,
          action: 'create',
          content: jsCand.body,
        });
      }
    }
  }

  if (folderSet.size === 0 && fileMap.size === 0 && !memory) {
    return null;
  }
  return {
    folders: Array.from(folderSet),
    files: Array.from(fileMap.values()),
    memory,
  };
}

function compactTextForBudget(text: string, maxChars: number): string {
  const clean = String(text || '').trim();
  if (!clean || clean.length <= maxChars) return clean;
  if (maxChars <= 200) return clean.slice(0, Math.max(0, maxChars));
  const headLen = Math.floor(maxChars * 0.68);
  const tailLen = Math.max(80, maxChars - headLen - 64);
  return `${clean.slice(0, headLen)}\n\n... [resumido por límite de tokens] ...\n\n${clean.slice(-tailLen)}`;
}

function isPayloadOrRateLimitError(msg: string): boolean {
  if (isContextOverflowError(msg)) return true;
  const lower = String(msg || '').toLowerCase();
  return (
    lower.includes('429') ||
    lower.includes('tpm') ||
    lower.includes('tokens per minute') ||
    lower.includes('rate_limit')
  );
}

export class GlobalOrchestrator {
  private providers: ProviderRegistry;
  private studioStore: StudioStore;
  private workspace: WorkspaceManager;
  private uploadStore: UploadAnalyzerStore;
  private usageTracker: UsageTracker;
  private smartRouter: SmartModelRouter;
  private supervisor?: MinatoAutonomousSupervisor;
  private continuity?: TaskContinuityManager;
  private engineering?: MinatoEngineeringCore;
  private researchHub?: ResearchHub;
  private knowledgeIndex?: KnowledgeIndex;
  private mcpManager?: McpClientManager;
  private executionHistory?: ExecutionHistoryStore;
  private messageBus = new MultiAgentMessageBus();
  private activeRuns = new Map<string, ActiveRunControl>();
  private chronometryStore: ChronometryStore;
  private fileWriteLocks = new Map<string, Promise<void>>();

  constructor(
    providers: ProviderRegistry,
    studioStore: StudioStore,
    workspace: WorkspaceManager,
    uploadStore: UploadAnalyzerStore,
    usageTracker?: UsageTracker,
    smartRouter?: SmartModelRouter,
    options?: {
      supervisor?: MinatoAutonomousSupervisor;
      continuity?: TaskContinuityManager;
      engineering?: MinatoEngineeringCore;
      researchHub?: ResearchHub;
      knowledgeIndex?: KnowledgeIndex;
      mcpManager?: McpClientManager;
      executionHistory?: ExecutionHistoryStore;
    }
  ) {
    this.providers = providers;
    this.studioStore = studioStore;
    this.workspace = workspace;
    this.uploadStore = uploadStore;
    this.usageTracker =
      usageTracker || providers.getUsageTracker() || new UsageTracker();
    if (!providers.getUsageTracker()) {
      providers.setUsageTracker(this.usageTracker);
    }
    this.smartRouter =
      smartRouter || new SmartModelRouter(providers, this.usageTracker);
    this.supervisor = options?.supervisor;
    this.continuity = options?.continuity;
    this.engineering = options?.engineering;
    this.researchHub = options?.researchHub;
    this.knowledgeIndex = options?.knowledgeIndex;
    this.mcpManager = options?.mcpManager;
    this.executionHistory = options?.executionHistory;
    this.chronometryStore = new ChronometryStore(studioStore.getDataRoot());
  }

  setResearchServices(services: {
    researchHub?: ResearchHub;
    knowledgeIndex?: KnowledgeIndex;
    mcpManager?: McpClientManager;
  }): void {
    this.researchHub = services.researchHub;
    this.knowledgeIndex = services.knowledgeIndex;
    this.mcpManager = services.mcpManager;
  }

  getUsageTracker(): UsageTracker {
    return this.usageTracker;
  }

  getSmartRouter(): SmartModelRouter {
    return this.smartRouter;
  }

  getMessageBus(): MultiAgentMessageBus {
    return this.messageBus;
  }

  getEngineeringCore(): MinatoEngineeringCore | undefined {
    return this.engineering;
  }

  getSupervisor(): MinatoAutonomousSupervisor | undefined {
    return this.supervisor;
  }

  getContinuity(): TaskContinuityManager | undefined {
    return this.continuity;
  }

  getRunTelemetry(runId: string, ownerUid?: string): RunTelemetrySnapshot | undefined {
    const active = this.activeRuns.get(runId);
    if (active?.chronometer) {
      if (ownerUid && ownerUid !== '*' && active.ownerUid !== ownerUid) {
        return undefined;
      }
      return active.chronometer.snapshot();
    }
    const scopedRun = this.findRun(runId, ownerUid);
    if (ownerUid && ownerUid !== '*' && !scopedRun) {
      return undefined;
    }
    const stored = this.chronometryStore.getRun(runId);
    if (stored) return stored;
    return scopedRun?.telemetry;
  }

  listTelemetryHistory(limit = 30, ownerUid?: string): RunTelemetrySnapshot[] {
    const activeSnapshots = Array.from(this.activeRuns.values())
      .filter((c) => !ownerUid || ownerUid === '*' || c.ownerUid === ownerUid)
      .map((c) => c.chronometer?.snapshot())
      .filter((s): s is RunTelemetrySnapshot => Boolean(s));
    const persisted = this.chronometryStore.listRuns(limit).filter((snap) => {
      if (!ownerUid || ownerUid === '*') return true;
      return Boolean(this.findRun(snap.runId, ownerUid));
    });
    const seen = new Set<string>();
    const combined: RunTelemetrySnapshot[] = [];
    for (const snap of [...activeSnapshots, ...persisted]) {
      if (!seen.has(snap.runId)) {
        seen.add(snap.runId);
        combined.push(snap);
      }
    }
    return combined.slice(0, limit);
  }

  compareTelemetry(
    currentRunId: string,
    baselineRunId: string,
    ownerUid?: string
  ): RunComparisonDelta {
    const cur = this.getRunTelemetry(currentRunId, ownerUid);
    const base = this.getRunTelemetry(baselineRunId, ownerUid);
    if (!cur) throw new Error(`No existe telemetría para la ejecución ${currentRunId}.`);
    if (!base) throw new Error(`No existe telemetría para la ejecución base ${baselineRunId}.`);
    return compareTelemetryRuns(cur, base);
  }

  getActiveRun(runId: string): GlobalChatRun | undefined {
    return this.activeRuns.get(runId)?.run;
  }

  listActiveRunIds(ownerUid?: string): string[] {
    if (ownerUid !== undefined) {
      if (typeof ownerUid !== 'string') return [];
      const safeOwner = ownerUid.trim().replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 128);
      if (!safeOwner) return [];
      return Array.from(this.activeRuns.entries())
        .filter(([, ctrl]) => ctrl.ownerUid === safeOwner)
        .map(([id]) => id);
    }
    return Array.from(this.activeRuns.keys());
  }

  listPausedRunIds(ownerUid?: string): string[] {
    if (ownerUid !== undefined) {
      if (typeof ownerUid !== 'string') return [];
      const safeOwner = ownerUid.trim().replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 128);
      if (!safeOwner) return [];
      return Array.from(this.activeRuns.entries())
        .filter(([, ctrl]) => ctrl.paused && ctrl.ownerUid === safeOwner)
        .map(([id]) => id);
    }
    return Array.from(this.activeRuns.entries())
      .filter(([, ctrl]) => ctrl.paused)
      .map(([id]) => id);
  }

  pauseRun(runId: string, ownerUid?: string): boolean {
    const ctrl = this.activeRuns.get(runId);
    if (!ctrl || ctrl.masterAbort.signal.aborted) return false;
    if (ownerUid && ownerUid !== '*' && ctrl.ownerUid !== ownerUid) return false;
    ctrl.paused = true;
    if (ctrl.run.engineering) {
      ctrl.run.engineering.paused = true;
      ctrl.run.engineering.pausedAt = new Date().toISOString();
    }
    return true;
  }

  resumePausedRun(runId: string, ownerUid?: string): boolean {
    const ctrl = this.activeRuns.get(runId);
    if (!ctrl || !ctrl.paused) return false;
    if (ownerUid && ownerUid !== '*' && ctrl.ownerUid !== ownerUid) return false;
    ctrl.paused = false;
    if (ctrl.run.engineering) {
      ctrl.run.engineering.paused = false;
      ctrl.run.engineering.pausedAt = undefined;
    }
    const waiters = ctrl.resumeWaiters.splice(0);
    waiters.forEach((fn) => fn());
    return true;
  }

  private async waitIfPaused(ctrl: ActiveRunControl): Promise<void> {
    if (!ctrl.paused || ctrl.masterAbort.signal.aborted) return;
    await new Promise<void>((resolve) => {
      ctrl.resumeWaiters.push(resolve);
    });
  }

  cancelRun(runId: string, agentId?: string, byUser = true, ownerUid?: string): boolean {
    const ctrl = this.activeRuns.get(runId);
    if (!ctrl) return false;
    if (ownerUid && ownerUid !== '*' && ctrl.ownerUid !== ownerUid) return false;
    if (agentId) {
      if (byUser) ctrl.userCancelledAgents.add(agentId);
      const agentCtrl = ctrl.agentAborts.get(agentId);
      if (agentCtrl) {
        agentCtrl.abort();
        return true;
      }
      return false;
    }
    if (byUser) ctrl.userCancelledRun = true;
    ctrl.paused = false;
    const waiters = ctrl.resumeWaiters.splice(0);
    waiters.forEach((fn) => fn());
    ctrl.masterAbort.abort();
    ctrl.run.status = 'cancelled';
    ctrl.run.finishedAt = new Date().toISOString();
    if (ctrl.chronometer) {
      const snap = ctrl.chronometer.finishRun('cancelled');
      ctrl.run.telemetry = snap;
      ctrl.run.durationMs = snap.project.durationMs;
      this.chronometryStore.saveSnapshot(snap);
    }
    const task = this.studioStore.getTask(ctrl.taskId, ctrl.ownerUid);
    if (task && task.status === 'running') {
      this.studioStore.upsertTask({
        ...task,
        status: 'cancelled',
        finishedAt: ctrl.run.finishedAt,
        durationMs: ctrl.run.durationMs ?? (Date.now() - Date.parse(task.startedAt)),
        error: byUser
          ? 'Cancelado manualmente por el usuario.'
          : 'Ejecución interrumpida internamente.',
      });
    }
    if (this.continuity) {
      this.continuity.saveCheckpoint({
        ownerUid: ctrl.ownerUid,
        taskId: ctrl.taskId,
        run: ctrl.run,
        currentRound: Math.max(1, ctrl.run.rounds.length),
        status: byUser ? 'user_cancelled' : 'interrupted',
        completedAgentIds: [],
        failedAgentIds: [],
        cancelledByUser: byUser,
      });
    }
    return true;
  }

  addLiveNote(runId: string, content: string, ownerUid?: string): GlobalLiveNote | null {
    const ctrl = this.activeRuns.get(runId);
    if (!ctrl) return null;
    if (ownerUid && ownerUid !== '*' && ctrl.ownerUid !== ownerUid) return null;
    const note: GlobalLiveNote = {
      id: `note-${crypto.randomUUID().slice(0, 8)}`,
      role: 'user',
      content: content.trim(),
      createdAt: new Date().toISOString(),
    };
    ctrl.run.liveNotes.push(note);
    return note;
  }

  private resolveOrchestratorTarget(
    preferredProvider: string | undefined,
    preferredModel: string | undefined,
    freeModeOnly: boolean,
    allowPaid: boolean,
    ownerUid = 'local'
  ): { provider: string; model: string } {
    const available = this.providers.availableProviders(ownerUid);
    if (available.length === 0) {
      throw new Error(
        'No hay proveedores disponibles para ejecutar el Orquestador de Chat Global.'
      );
    }
    const orderedCandidates = preferredProvider
      ? [preferredProvider, ...available]
      : available;
    const healthyFirst = orderedCandidates.filter((c) => this.providers.hasHealthyKey(c, ownerUid));
    const candidates =
      healthyFirst.length > 0
        ? [
            ...healthyFirst,
            ...orderedCandidates.filter((c) => !healthyFirst.includes(c)),
          ]
        : orderedCandidates;
    for (const candidate of candidates) {
      if (!available.includes(candidate)) continue;
      if (
        !this.providers.hasHealthyKey(candidate, ownerUid) &&
        this.usageTracker.isProviderKeyInvalid(candidate, ownerUid)
      ) {
        continue;
      }
      const cfg = this.providers.get(candidate, ownerUid);
      if (!cfg) continue;
      const model =
        candidate === preferredProvider && preferredModel?.trim()
          ? preferredModel.trim()
          : cfg.model;
      try {
        this.providers.checkFreeModeCompliance(candidate, model, freeModeOnly, allowPaid, ownerUid);
        return { provider: candidate, model };
      } catch {
        if (candidate === preferredProvider && preferredProvider) {
          throw new Error(
            `El proveedor orquestador "${candidate}" (${model}) no cumple con el Modo Gratis activo.`
          );
        }
      }
    }
    throw new Error(
      'Ningún proveedor activo cumple con el Modo Gratis actual. Configura un proveedor gratuito (Groq, Gemini, OpenRouter :free, Pollinations, Ollama) o desactiva el Modo Gratis.'
    );
  }

  private buildWorkspaceContext(instruction: string, projectPath: string, ownerUid = 'local'): string {
    const targetRoot = projectPath || this.workspace.getActivePath(ownerUid);
    if (!targetRoot) return '';
    try {
      const entries = this.workspace.listFiles('', targetRoot, 120, ownerUid);
      if (entries.length === 0) return '';
      const codingAgent = new CodingAgent(this.workspace, this.providers, ownerUid);
      const relevant = codingAgent.selectRelevantFiles(instruction, 10);
      return JSON.stringify(
        {
          project: targetRoot,
          tree: entries.map((e) => e.path),
          files: relevant.map((f) => ({
            path: f.path,
            content: f.content.slice(0, 6000),
          })),
        },
        null,
        2
      );
    } catch {
      return '';
    }
  }

  private async runAuditorToolchain(
    projectPath: string,
    agent: AgentProfile,
    allowExecTests: boolean,
    inspectionCache?: RunInspectionCache,
    ownerUid = 'local'
  ): Promise<{ contextReport: string; logs: AgentToolExecutionLog[]; hasErrors: boolean }> {
    const logs: AgentToolExecutionLog[] = [];
    if (!projectPath || !fs.existsSync(projectPath)) {
      return {
        contextReport:
          'No hay un proyecto activo en el workspace para inspección directa; audita únicamente la coherencia lógica, seguridad y requisitos del plan.',
        logs,
        hasErrors: false,
      };
    }

    const tools = new AgentTools(projectPath, ownerUid || 'system');
    let hasErrors = false;
    const sections: string[] = [];

    if (agent.allowedTools.includes('code_diagnostics')) {
      const tStartIso = new Date().toISOString();
      const tStartMono = performance.now();
      const diagRes = inspectionCache
        ? await inspectionCache.analyzeCode(tools, this.workspace, projectPath, ownerUid)
        : { data: await tools.analyzeCode(this.workspace, ownerUid), cacheHit: false };
      const diag = diagRes.data;
      const tDur = Math.round(performance.now() - tStartMono);
      const errCount = diag.issues.filter((i) => i.severity !== 'warning').length;
      if (errCount > 0) hasErrors = true;
      const log: AgentToolExecutionLog = {
        id: `tool-${crypto.randomUUID().slice(0, 8)}`,
        timestamp: new Date().toISOString(),
        startedAt: tStartIso,
        finishedAt: new Date().toISOString(),
        durationMs: tDur,
        cacheHit: diagRes.cacheHit,
        agentId: agent.id,
        agentName: agent.name,
        tool: 'code_diagnostics',
        target: path.basename(projectPath),
        status: errCount > 0 ? 'error' : 'ok',
        summary: `Analizados ${diag.checked_files} archivo(s): ${errCount} error(es), ${diag.issues.length - errCount} advertencia(s)${diagRes.cacheHit ? ' [caché]' : ''}.`,
      };
      logs.push(log);
      if (!diagRes.cacheHit) {
        this.workspace.emitActivity({
          type: 'diagnostics',
          agentId: agent.id,
          agentName: agent.name,
          status: errCount > 0 ? 'error' : 'ok',
          message: log.summary,
        }, ownerUid);
      }
      sections.push(
        `DIAGNÓSTICO ESTÁTICO REAL (${diag.checked_files} archivos revisados):\n${
          diag.issues.length === 0
            ? 'Sin errores de sintaxis ni patrones críticos detectados.'
            : diag.issues
                .slice(0, 30)
                .map(
                  (i) =>
                    `- [${(i.severity || 'error').toUpperCase()}] ${i.file}:${i.line} — ${i.message}`
                )
                .join('\n')
        }`
      );
    }

    if (allowExecTests) {
      const hasPkg = fs.existsSync(path.join(projectPath, 'package.json'));
      const hasTestsDir = fs.existsSync(path.join(projectPath, 'tests'));
      const tasks: Promise<void>[] = [];

      if (hasTestsDir || hasPkg) {
        tasks.push((async () => {
          const tStartIso = new Date().toISOString();
          const tStartMono = performance.now();
          try {
            const wrapped = inspectionCache
              ? await inspectionCache.runTests(tools, projectPath)
              : { data: await tools.runControlledAction('tests', true), cacheHit: false };
            const testRes = wrapped.data;
            const tDur = Math.round(performance.now() - tStartMono);
            if (!testRes.ok) hasErrors = true;
            const tLog: AgentToolExecutionLog = {
              id: `tool-${crypto.randomUUID().slice(0, 8)}`,
              timestamp: new Date().toISOString(),
              startedAt: tStartIso,
              finishedAt: new Date().toISOString(),
              durationMs: wrapped.cacheHit ? tDur : testRes.duration_ms || tDur,
              cacheHit: wrapped.cacheHit,
              agentId: agent.id,
              agentName: agent.name,
              tool: 'run_tests',
              target: testRes.command,
              status: testRes.ok ? 'ok' : 'error',
              summary: `${testRes.command} -> código ${testRes.returncode} (${testRes.duration_ms}ms${wrapped.cacheHit ? ' · caché' : ''})`,
            };
            logs.push(tLog);
            if (!wrapped.cacheHit) {
              this.workspace.emitActivity(
                {
                  type: 'tests',
                  agentId: agent.id,
                  agentName: agent.name,
                  status: testRes.ok ? 'ok' : 'error',
                  message: tLog.summary,
                },
                ownerUid
              );
            }
            sections.push(
              `EJECUCIÓN REAL DE PRUEBAS (${testRes.command}, exit=${testRes.returncode}):\n${compactTextForBudget(
                `${testRes.stdout}\n${testRes.stderr}`,
                2400
              )}`
            );
          } catch (err: unknown) {
            logs.push({
              id: `tool-${crypto.randomUUID().slice(0, 8)}`,
              timestamp: new Date().toISOString(),
              startedAt: tStartIso,
              finishedAt: new Date().toISOString(),
              durationMs: Math.round(performance.now() - tStartMono),
              agentId: agent.id,
              agentName: agent.name,
              tool: 'run_tests',
              status: 'error',
              summary: err instanceof Error ? err.message : String(err),
            });
          }
        })());
      }

      if (hasPkg) {
        tasks.push((async () => {
          const tStartIso = new Date().toISOString();
          const tStartMono = performance.now();
          try {
            const wrapped = inspectionCache
              ? await inspectionCache.runBuild(tools, projectPath)
              : { data: await tools.runControlledAction('build', true), cacheHit: false };
            const buildRes = wrapped.data;
            const tDur = Math.round(performance.now() - tStartMono);
            if (!buildRes.ok) hasErrors = true;
            const bLog: AgentToolExecutionLog = {
              id: `tool-${crypto.randomUUID().slice(0, 8)}`,
              timestamp: new Date().toISOString(),
              startedAt: tStartIso,
              finishedAt: new Date().toISOString(),
              durationMs: wrapped.cacheHit ? tDur : buildRes.duration_ms || tDur,
              cacheHit: wrapped.cacheHit,
              agentId: agent.id,
              agentName: agent.name,
              tool: 'build_check',
              target: buildRes.command,
              status: buildRes.ok ? 'ok' : 'error',
              summary: `${buildRes.command} -> código ${buildRes.returncode} (${buildRes.duration_ms}ms${wrapped.cacheHit ? ' · caché' : ''})`,
            };
            logs.push(bLog);
            if (!wrapped.cacheHit) {
              this.workspace.emitActivity(
                {
                  type: 'build',
                  agentId: agent.id,
                  agentName: agent.name,
                  status: buildRes.ok ? 'ok' : 'error',
                  message: bLog.summary,
                },
                ownerUid
              );
            }
            sections.push(
              `VERIFICACIÓN DE BUILD (${buildRes.command}, exit=${buildRes.returncode}):\n${compactTextForBudget(
                `${buildRes.stdout}\n${buildRes.stderr}`,
                1800
              )}`
            );
          } catch {
            // ignore if no build script
          }
        })());
      }

      if (tasks.length > 0) {
        await Promise.all(tasks);
      }
    }

    return {
      contextReport: sections.join('\n\n'),
      logs,
      hasErrors,
    };
  }

  private async runDesignerToolchain(
    instruction: string,
    projectPath: string,
    agent: AgentProfile,
    freeModeOnly: boolean,
    allowPaid: boolean,
    inspectionCache?: RunInspectionCache,
    ownerUid = 'local'
  ): Promise<{ contextReport: string; logs: AgentToolExecutionLog[]; assetUrls: string[] }> {
    const logs: AgentToolExecutionLog[] = [];
    const assetUrls: string[] = [];
    const lower = instruction.toLowerCase();
    const wantsVisualAsset =
      agent.allowedTools.includes('image_gen') &&
      /(imagen|ilustración|ilustracion|logo|banner|mockup|concepto visual|hero|portada|icono|asset visual)/i.test(
        lower
      );

    if (wantsVisualAsset) {
      const imgStartIso = new Date().toISOString();
      const imgStartMono = performance.now();
      try {
        const imageProvider = freeModeOnly ? 'Pollinations' : 'Pollinations';
        const imageModel = 'flux';
        const { asset } = await generateMediaImage(
          {
            prompt: `Modern UI design visual asset, clean composition: ${instruction.slice(0, 320)}`,
            providerName: imageProvider,
            modelId: imageModel,
            aspectRatio: '16:9',
            width: 1024,
            height: 576,
            allowPaid,
            projectPath,
            ownerUid,
          },
          this.providers,
          this.studioStore
        );
        assetUrls.push(asset.fileUrl);
        const log: AgentToolExecutionLog = {
          id: `tool-${crypto.randomUUID().slice(0, 8)}`,
          timestamp: new Date().toISOString(),
          startedAt: imgStartIso,
          finishedAt: new Date().toISOString(),
          durationMs: Math.round(performance.now() - imgStartMono),
          agentId: agent.id,
          agentName: agent.name,
          tool: 'image_gen',
          target: asset.filename,
          status: 'ok',
          summary: `Recurso visual generado: ${asset.fileUrl} (${asset.providerName}/${asset.modelId})`,
        };
        logs.push(log);
      } catch (err: unknown) {
        logs.push({
          id: `tool-${crypto.randomUUID().slice(0, 8)}`,
          timestamp: new Date().toISOString(),
          startedAt: imgStartIso,
          finishedAt: new Date().toISOString(),
          durationMs: Math.round(performance.now() - imgStartMono),
          agentId: agent.id,
          agentName: agent.name,
          tool: 'image_gen',
          status: 'error',
          summary: `No se pudo generar recurso visual externo: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    let uiFilesSummary = '';
    if (projectPath && fs.existsSync(projectPath)) {
      const readStartIso = new Date().toISOString();
      const readStartMono = performance.now();
      const filesRes = inspectionCache
        ? inspectionCache.listFiles(this.workspace, projectPath, 200, ownerUid)
        : { data: this.workspace.listFiles('', projectPath, 200, ownerUid), cacheHit: false };
      const uiFiles = filesRes.data
        .filter((f) => /\.(html|css|scss|tsx|jsx|svg)$/i.test(f.path))
        .slice(0, 6);
      if (uiFiles.length > 0) {
        uiFilesSummary = compactTextForBudget(
          uiFiles
            .map((f) => {
              try {
                const content = this.workspace.readFile(f.path, projectPath, ownerUid);
                return `--- UI FILE ${f.path} ---\n${content.slice(0, 1400)}`;
              } catch {
                return '';
              }
            })
            .filter(Boolean)
            .join('\n\n'),
          6000
        );
        logs.push({
          id: `tool-${crypto.randomUUID().slice(0, 8)}`,
          timestamp: new Date().toISOString(),
          startedAt: readStartIso,
          finishedAt: new Date().toISOString(),
          durationMs: Math.round(performance.now() - readStartMono),
          cacheHit: filesRes.cacheHit,
          agentId: agent.id,
          agentName: agent.name,
          tool: 'workspace_read',
          target: `${uiFiles.length} archivo(s) UI`,
          status: 'ok',
          summary: `Inspeccionados archivos visuales: ${uiFiles.map((f) => f.path).join(', ')}`,
        });
      }
    }

    const parts: string[] = [];
    if (assetUrls.length > 0) {
      parts.push(`RECURSOS VISUALES GENERADOS POR HERRAMIENTA:\n${assetUrls.join('\n')}`);
    }
    if (uiFilesSummary) {
      parts.push(`ARCHIVOS DE INTERFAZ EN EL PROYECTO:\n${uiFilesSummary}`);
    }
    return { contextReport: parts.join('\n\n'), logs, assetUrls };
  }

  private async runSpecializedToolchainForAgent(options: {
    agent: AgentProfile;
    instruction: string;
    projectPath: string;
    allowExecTests: boolean;
    freeModeOnly: boolean;
    allowPaid: boolean;
    uploadedRecords: AnalyzedUploadRecord[];
    docRecords: StoredDocumentItem[];
    inspectionCache?: RunInspectionCache;
    ownerUid?: string;
  }): Promise<{
    contextReport: string;
    logs: AgentToolExecutionLog[];
    assetUrls: string[];
    hasErrors: boolean;
  }> {
    const { agent, projectPath, inspectionCache } = options;
    const ownerUid = options.ownerUid || 'local';
    const specRole = String(agent.specializedRole || agent.role || '').toLowerCase();
    const logs: AgentToolExecutionLog[] = [];
    const assetUrls: string[] = [];
    const sections: string[] = [];
    let hasErrors = false;

    const isQualityOrSecurityRole =
      agent.role === 'auditor' ||
      /(code_reviewer|qa_engineer|testing_specialist|build_fixer|security_engineer|appsec_auditor|secrets_auditor|dependency_auditor|permission_auditor|evaluation_agent)/.test(
        specRole
      );

    if (isQualityOrSecurityRole) {
      const shouldRunExec =
        options.allowExecTests &&
        (agent.role === 'auditor' ||
          /(qa_engineer|testing_specialist|build_fixer)/.test(specRole));
      const auditRes = await this.runAuditorToolchain(
        projectPath,
        agent,
        shouldRunExec,
        inspectionCache,
        ownerUid
      );
      if (auditRes.hasErrors) hasErrors = true;
      logs.push(...auditRes.logs);
      if (auditRes.contextReport) sections.push(auditRes.contextReport);

      if (
        projectPath &&
        fs.existsSync(projectPath) &&
        /(security_engineer|appsec_auditor|secrets_auditor|dependency_auditor|permission_auditor)/.test(
          specRole
        )
      ) {
        const secStartIso = new Date().toISOString();
        const secStartMono = performance.now();
        try {
          const secEngine = this.engineering?.securityAudit || new SecurityAuditEngine();
          const secWrapped = inspectionCache
            ? inspectionCache.runSecurityAudit(
                secEngine,
                this.workspace,
                projectPath,
                this.studioStore.listAgents(ownerUid)
              )
            : {
                data: secEngine.runAudit({
                  workspace: this.workspace,
                  projectPath,
                  agents: this.studioStore.listAgents(ownerUid),
                  maxFiles: 120,
                }),
                cacheHit: false,
              };
          const secReport = secWrapped.data;
          const relevantFindings =
            specRole === 'secrets_auditor'
              ? secReport.findings.filter((f) => f.category === 'secrets_and_env')
              : specRole === 'dependency_auditor'
                ? secReport.findings.filter(
                    (f) =>
                      f.category === 'tools_and_scripts' ||
                      f.category === 'insecure_config' ||
                      f.category === 'mcp_and_integrations'
                  )
                : specRole === 'permission_auditor'
                  ? secReport.findings.filter((f) => f.category === 'permissions')
                  : secReport.findings;
          if (relevantFindings.some((f) => f.severity === 'critical' || f.severity === 'high')) {
            hasErrors = true;
          }
          logs.push({
            id: `tool-${crypto.randomUUID().slice(0, 8)}`,
            timestamp: new Date().toISOString(),
            startedAt: secStartIso,
            finishedAt: new Date().toISOString(),
            durationMs: Math.round(performance.now() - secStartMono),
            cacheHit: secWrapped.cacheHit,
            agentId: agent.id,
            agentName: agent.name,
            tool: 'security_scan',
            target: path.basename(projectPath),
            status: relevantFindings.some((f) => f.severity === 'critical' || f.severity === 'high')
              ? 'error'
              : 'ok',
            summary: `Escaneo de seguridad (${specRole}): ${relevantFindings.length} hallazgo(s) en ${secReport.scannedFiles} archivo(s) (riesgo ${secReport.riskScore}/100)${secWrapped.cacheHit ? ' [caché]' : ''}.`,
          });
          if (relevantFindings.length > 0) {
            sections.push(
              `AUDITORÍA DE SEGURIDAD ESPECIALIZADA (${specRole}):\n${relevantFindings
                .slice(0, 12)
                .map((f) => `- [${f.severity.toUpperCase()}] ${f.file || 'policy'}:${f.line || 0} ${f.title} -> ${f.recommendation}`)
                .join('\n')}`
            );
          }
        } catch {
          // non-blocking security scan fallback
        }
      }
    } else if (agent.role === 'designer' || (agent.role === 'creative' && agent.allowedTools.includes('image_gen'))) {
      const designRes = await this.runDesignerToolchain(
        options.instruction,
        projectPath,
        agent,
        options.freeModeOnly,
        options.allowPaid,
        inspectionCache,
        ownerUid
      );
      logs.push(...designRes.logs);
      assetUrls.push(...designRes.assetUrls);
      if (designRes.contextReport) sections.push(designRes.contextReport);
    }

    // Domain-targeted workspace_read + dependency graph for non-auditor/non-designer specialists
    if (
      projectPath &&
      fs.existsSync(projectPath) &&
      agent.allowedTools.includes('workspace_read') &&
      agent.role !== 'designer'
    ) {
      try {
        const filesRes = inspectionCache
          ? inspectionCache.listFiles(this.workspace, projectPath, 160, ownerUid)
          : { data: this.workspace.listFiles('', projectPath, 160, ownerUid), cacheHit: false };
        const allWsFiles = filesRes.data;
        if (allWsFiles.length > 0) {
          let pattern: RegExp = /\.(ts|tsx|js|jsx|html|css|json|py|sql)$/i;
          if (specRole === 'database_engineer') {
            pattern = /(schema|drizzle|prisma|migration|seed|db|sql)/i;
          } else if (specRole === 'backend_developer' || specRole === 'api_developer') {
            pattern = /(server|routes|api|controller|service|middleware|validation|auth)/i;
          } else if (specRole === 'frontend_developer' || specRole === 'mobile_developer') {
            pattern = /\.(tsx|jsx|html|css|scss|svg)$/i;
          } else if (specRole === 'devops_engineer' || specRole === 'dependency_auditor') {
            pattern = /(package\.json|tsconfig|vite\.config|docker|\.env\.example|eslint|vitest)/i;
          } else if (specRole === 'testing_specialist' || specRole === 'qa_engineer') {
            pattern = /(test|spec|vitest|pytest)/i;
          }
          const targeted = allWsFiles.filter((f) => pattern.test(f.path)).slice(0, 5);
          if (targeted.length > 0 && agent.role !== 'auditor') {
            const readStartIso = new Date().toISOString();
            const readStartMono = performance.now();
            const snippets = targeted
              .map((f) => {
                try {
                  return `--- ${f.path} ---\n${this.workspace.readFile(f.path, projectPath, ownerUid).slice(0, 1200)}`;
                } catch {
                  return '';
                }
              })
              .filter(Boolean)
              .join('\n\n');
            if (snippets) {
              sections.push(`INSPECCIÓN DE ARCHIVOS DE ESPECIALIDAD (${specRole}):\n${snippets}`);
              logs.push({
                id: `tool-${crypto.randomUUID().slice(0, 8)}`,
                timestamp: new Date().toISOString(),
                startedAt: readStartIso,
                finishedAt: new Date().toISOString(),
                durationMs: Math.round(performance.now() - readStartMono),
                cacheHit: filesRes.cacheHit,
                agentId: agent.id,
                agentName: agent.name,
                tool: 'workspace_read',
                target: `${targeted.length} archivo(s)`,
                status: 'ok',
                summary: `Leídos archivos relevantes para ${specRole}: ${targeted.map((t) => t.path).join(', ')}`,
              });
            }
          }

          if (
            /(software_architect|system_architect|principal_engineer|context_manager|refactoring_specialist|performance_analyst)/.test(
              specRole
            )
          ) {
            const graphStartIso = new Date().toISOString();
            const graphStartMono = performance.now();
            try {
              const codingAgent = new CodingAgent(this.workspace, this.providers, ownerUid);
              const depGraphWrapped = inspectionCache
                ? inspectionCache.getDependencyGraph(codingAgent, projectPath, 90)
                : { data: codingAgent.getDependencyGraph(90), cacheHit: false };
              const depGraph = depGraphWrapped.data;
              const nodeNames = Object.keys(depGraph.nodes || {});
              const edgesCount = Array.isArray(depGraph.edges) ? depGraph.edges.length : 0;
              logs.push({
                id: `tool-${crypto.randomUUID().slice(0, 8)}`,
                timestamp: new Date().toISOString(),
                startedAt: graphStartIso,
                finishedAt: new Date().toISOString(),
                durationMs: Math.round(performance.now() - graphStartMono),
                cacheHit: depGraphWrapped.cacheHit,
                agentId: agent.id,
                agentName: agent.name,
                tool: 'code_graph',
                target: `${nodeNames.length} nodo(s)`,
                status: 'ok',
                summary: `Grafo de dependencias: ${nodeNames.length} archivo(s), ${edgesCount} relación(es)${depGraphWrapped.cacheHit ? ' [caché]' : ''}.`,
              });
              sections.push(
                `GRAFO DE DEPENDENCIAS (${nodeNames.length} archivos, ${edgesCount} aristas): ${nodeNames.slice(0, 15).join(', ')}`
              );
            } catch {
              // ignore graph errors on non-code sandboxes
            }
          }
        }
      } catch {
        // non-blocking
      }
    }

    // Real doc_search across uploaded attachments & documents
    if (
      agent.allowedTools.includes('doc_search') &&
      (options.uploadedRecords.length > 0 || options.docRecords.length > 0)
    ) {
      const docStartIso = new Date().toISOString();
      const docStartMono = performance.now();
      const searchResult = searchDocumentRecords(
        options.instruction,
        options.uploadedRecords,
        options.docRecords,
        { maxHits: 6, maxSnippetChars: 650 }
      );
      if (searchResult.hits.length > 0) {
        sections.push(
          `EVIDENCIA DIRECTA EN DOCUMENTOS (${searchResult.hits.length} fragmento(s) relevantes de ${searchResult.searchedDocs} documento(s) — distinguir hecho extraído de inferencia):\n${searchResult.hits
            .map(
              (h) =>
                `- [${h.filename} · líneas ${h.lineStart}-${h.lineEnd} · score=${h.score}]\n${h.snippet}`
            )
            .join('\n\n')}`
        );
      }
      const docTitles = [
        ...options.uploadedRecords.map((u) => u.filename),
        ...options.docRecords.map((d) => d.filename),
      ];
      logs.push({
        id: `tool-${crypto.randomUUID().slice(0, 8)}`,
        timestamp: new Date().toISOString(),
        startedAt: docStartIso,
        finishedAt: new Date().toISOString(),
        durationMs: Math.round(performance.now() - docStartMono),
        agentId: agent.id,
        agentName: agent.name,
        tool: 'doc_search',
        target: `${docTitles.length} documento(s)`,
        status: 'ok',
        summary: `Búsqueda real en ${docTitles.length} documento(s): ${searchResult.hits.length} extracto(s) relevantes (${docTitles.slice(0, 4).join(', ')}).`,
      });
    }

    // Safe read-only web & repo research + Knowledge RAG + MCP read-only context
    const isResearchRole =
      agent.role === 'researcher' ||
      agent.role === 'analyst' ||
      specRole === 'research_agent';
    if (isResearchRole && agent.allowedTools.includes('doc_search')) {
      const explicitUrls = extractResearchUrls(options.instruction, 2);
      const needsHubResearch =
        this.researchHub && classifyResearchNeed(options.instruction, 'auto', explicitUrls) !== 'none';

      if (this.researchHub && needsHubResearch) {
        const rStartIso = new Date().toISOString();
        const rStartMono = performance.now();
        try {
          const bundle = await this.researchHub.runResearch({
            query: options.instruction,
            mode: 'auto',
            urls: explicitUrls,
            projectPath,
          });
          if (bundle.citations.length > 0) {
            logs.push({
              id: `tool-${crypto.randomUUID().slice(0, 8)}`,
              timestamp: new Date().toISOString(),
              startedAt: rStartIso,
              finishedAt: new Date().toISOString(),
              durationMs: Math.round(performance.now() - rStartMono),
              cacheHit: bundle.cacheHits > 0,
              agentId: agent.id,
              agentName: agent.name,
              tool: 'research_hub',
              target: bundle.plan,
              status: 'ok',
              summary: `Investigación (${bundle.plan}): ${bundle.citations.length} fuente(s) en [${bundle.enginesUsed.join(', ')}].`,
            });
            if (bundle.findingsMarkdown) sections.push(bundle.findingsMarkdown);
            if (bundle.untrustedContextBlock) sections.push(bundle.untrustedContextBlock);
          }
        } catch {
          // non-blocking research hub fallback
        }
      } else if (explicitUrls.length > 0) {
        const webResults: Array<{ res: WebResearchFetchResult; cacheHit: boolean }> = [];
        for (const targetUrl of explicitUrls) {
          const wStartIso = new Date().toISOString();
          const wStartMono = performance.now();
          const wrapped = inspectionCache
            ? await inspectionCache.fetchResearchUrl(targetUrl)
            : { data: await webFetchForResearch(targetUrl), cacheHit: false };
          webResults.push({ res: wrapped.data, cacheHit: wrapped.cacheHit });
          logs.push({
            id: `tool-${crypto.randomUUID().slice(0, 8)}`,
            timestamp: new Date().toISOString(),
            startedAt: wStartIso,
            finishedAt: new Date().toISOString(),
            durationMs: Math.round(performance.now() - wStartMono),
            cacheHit: wrapped.cacheHit,
            agentId: agent.id,
            agentName: agent.name,
            tool: 'web_fetch',
            target: targetUrl,
            status: wrapped.data.ok ? 'ok' : 'error',
            summary: wrapped.data.ok
              ? `Consulta web SSRF-safe OK (${wrapped.data.status}) en ${targetUrl}${wrapped.cacheHit ? ' [caché]' : ''}`
              : `No se pudo leer ${targetUrl}: ${wrapped.data.error || 'error de red'}`,
          });
        }
        const okWeb = webResults.filter((w) => w.res.ok && w.res.excerpt);
        if (okWeb.length > 0) {
          sections.push(
            `EVIDENCIA WEB EXTRAÍDA (SSRF-SAFE, SOLO LECTURA — cita URL exacta, no confundas hechos observados con inferencias):\n${okWeb
              .map(
                (w) =>
                  `- URL: ${w.res.url}${w.res.title ? ` (${w.res.title})` : ''} · obtenido ${w.res.fetchedAt}\n${w.res.excerpt}`
              )
              .join('\n\n')}`
          );
        }
      }
    }

    if (this.knowledgeIndex && agent.allowedTools.includes('doc_search')) {
      try {
        const ragHits = await this.knowledgeIndex.search(options.instruction, {
          ownerUid: options.ownerUid || 'local',
          limit: 4,
          providers: this.providers,
        });
        if (ragHits.length > 0) {
          sections.push(
            `BASE DE CONOCIMIENTO INDEXADA (RAG):\n${ragHits
              .map(
                (h) =>
                  `- [${h.sourceType}] ${h.title} (${h.urlOrPath}) · score ${h.score}: ${h.snippet.slice(0, 500)}`
              )
              .join('\n')}`
          );
        }
      } catch {
        // non-blocking RAG lookup
      }
    }

    if (this.mcpManager) {
      const connectedMcp = this.mcpManager
        .listServers(options.ownerUid || 'local')
        .filter((s) => s.status === 'connected');
      if (connectedMcp.length > 0) {
        sections.push(
          `CONECTORES MCP CONECTADOS (SOLO LECTURA):\n${connectedMcp
            .map(
              (s) =>
                `- ${s.name} (${s.endpointUrl}): ${s.tools.length} herramienta(s), ${s.resources.length} recurso(s)`
            )
            .join('\n')}`
        );
      }
    }

    return {
      contextReport: sections.join('\n\n'),
      logs,
      assetUrls,
      hasErrors,
    };
  }

  private applyWorkspaceActionsForAgent(
    agent: AgentProfile,
    outputText: string,
    projectPath: string,
    allowWorkspaceWrite: boolean,
    override?: ManualAgentOverride,
    ownerUid = 'local'
  ): {
    touched: string[];
    logs: AgentToolExecutionLog[];
    incompleteFiles: Array<{ path: string; report: FileCompletenessReport; content: string }>;
  } {
    const touched: string[] = [];
    const logs: AgentToolExecutionLog[] = [];
    const incompleteFiles: Array<{
      path: string;
      report: FileCompletenessReport;
      content: string;
    }> = [];
    const permCheck = validateAgentActionPermission(agent, 'write_workspace');
    const canWrite =
      allowWorkspaceWrite &&
      permCheck.allowed &&
      Boolean(
        override?.canWriteFiles ??
          (agent.canWriteFiles ||
            agent.role === 'developer' ||
            agent.role === 'designer' ||
            agent.role === 'architect')
      );
    const actions = extractMinatoActions(outputText, canWrite);
    if (!actions) return { touched, logs, incompleteFiles };

    if (actions.memory && agent.allowedTools.includes('memory_rw')) {
      this.studioStore.addMemory({
        ownerUid,
        scope: projectPath ? 'project' : 'agent',
        scopeId: projectPath || agent.id,
        title: actions.memory.title,
        content: actions.memory.content,
        tags: actions.memory.tags || [agent.role, 'auto-memory'],
        sourceAgentId: agent.id,
        pinned: false,
      });
      logs.push({
        id: `tool-${crypto.randomUUID().slice(0, 8)}`,
        timestamp: new Date().toISOString(),
        agentId: agent.id,
        agentName: agent.name,
        tool: 'memory_rw',
        target: actions.memory.title,
        status: 'ok',
        summary: `Memoria guardada: ${actions.memory.title}`,
      });
    }

    if ((actions.folders.length > 0 || actions.files.length > 0) && !canWrite) {
      logs.push({
        id: `tool-${crypto.randomUUID().slice(0, 8)}`,
        timestamp: new Date().toISOString(),
        agentId: agent.id,
        agentName: agent.name,
        tool: 'workspace_write',
        status: 'blocked',
        summary:
          'Escritura directa deshabilitada para esta ejecución/agente; los cambios quedaron solo como propuesta.',
      });
      return { touched, logs, incompleteFiles };
    }

    if (!projectPath) return { touched, logs, incompleteFiles };

    for (const folder of actions.folders) {
      try {
        this.workspace.safePath(folder, projectPath, false, ownerUid);
        const full = path.resolve(projectPath, ...folder.split(/[\\/]+/).filter(Boolean));
        if (!fs.existsSync(full)) {
          this.workspace.createFolder(folder, true, projectPath, {
            agentId: agent.id,
            agentName: agent.name,
            summary: `Carpeta creada por ${agent.name}: ${folder}`,
          }, ownerUid);
        }
      } catch (err: unknown) {
        logs.push({
          id: `tool-${crypto.randomUUID().slice(0, 8)}`,
          timestamp: new Date().toISOString(),
          agentId: agent.id,
          agentName: agent.name,
          tool: 'create_folder',
          target: folder,
          status: 'error',
          summary: err instanceof Error ? err.message : String(err),
        });
      }
    }

    for (const fileItem of actions.files) {
      try {
        const completeness = inspectFileCompleteness(fileItem.path, fileItem.content);
        if (!completeness.complete) {
          incompleteFiles.push({
            path: fileItem.path,
            report: completeness,
            content: fileItem.content,
          });
          logs.push({
            id: `tool-${crypto.randomUUID().slice(0, 8)}`,
            timestamp: new Date().toISOString(),
            agentId: agent.id,
            agentName: agent.name,
            tool: 'completeness_guard',
            target: fileItem.path,
            status: 'error',
            summary: `Archivo incompleto/truncado detectado (${completeness.lineCount} líneas): ${completeness.issues.slice(0, 2).join('; ')}`,
          });
        }
        const target = this.workspace.safePath(fileItem.path, projectPath, false, ownerUid);
        const exists = fs.existsSync(target) && fs.statSync(target).isFile();
        if (exists) {
          this.workspace.saveFile(fileItem.path, fileItem.content, true, projectPath, {
            agentId: agent.id,
            agentName: agent.name,
            summary: `${agent.name} actualizó ${fileItem.path}`,
          }, ownerUid);
        } else {
          this.workspace.createFile(fileItem.path, fileItem.content, true, projectPath, {
            agentId: agent.id,
            agentName: agent.name,
            summary: `${agent.name} creó ${fileItem.path}`,
          }, ownerUid);
        }
        touched.push(fileItem.path);
        logs.push({
          id: `tool-${crypto.randomUUID().slice(0, 8)}`,
          timestamp: new Date().toISOString(),
          agentId: agent.id,
          agentName: agent.name,
          tool: exists ? 'save_file' : 'create_file',
          target: fileItem.path,
          status: completeness.complete ? 'ok' : 'error',
          summary: `${exists ? 'Actualizado' : 'Creado'} ${fileItem.path} con respaldo automático${completeness.complete ? '' : ' (requiere continuación)'}.`,
        });
      } catch (err: unknown) {
        logs.push({
          id: `tool-${crypto.randomUUID().slice(0, 8)}`,
          timestamp: new Date().toISOString(),
          agentId: agent.id,
          agentName: agent.name,
          tool: 'workspace_write',
          target: fileItem.path,
          status: 'error',
          summary: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return { touched, logs, incompleteFiles };
  }

  private async withFileWriteLock<T>(
    fileKey: string,
    fn: () => Promise<T> | T
  ): Promise<T> {
    const prev = this.fileWriteLocks.get(fileKey) || Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => gate, () => gate);
    this.fileWriteLocks.set(fileKey, chained);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.fileWriteLocks.get(fileKey) === chained) {
        this.fileWriteLocks.delete(fileKey);
      }
    }
  }

  private async applyWorkspaceActionsForAgentLocked(
    agent: AgentProfile,
    outputText: string,
    projectPath: string,
    allowWorkspaceWrite: boolean,
    override?: ManualAgentOverride,
    ownerUid = 'local'
  ): Promise<{
    touched: string[];
    logs: AgentToolExecutionLog[];
    incompleteFiles: Array<{ path: string; report: FileCompletenessReport; content: string }>;
  }> {
    const permCheck = validateAgentActionPermission(agent, 'write_workspace');
    const canWrite =
      allowWorkspaceWrite &&
      permCheck.allowed &&
      Boolean(
        override?.canWriteFiles ??
          (agent.canWriteFiles ||
            agent.role === 'developer' ||
            agent.role === 'designer' ||
            agent.role === 'architect')
      );
    const previewActions = extractMinatoActions(outputText, canWrite);
    const rawFileKeys = previewActions?.files?.map((f) =>
      `${projectPath || 'default'}::${path.normalize(f.path).replace(/\\/g, '/')}`
    ) || [];
    const sortedKeys = Array.from(new Set(rawFileKeys)).sort();

    const run = () =>
      this.applyWorkspaceActionsForAgent(
        agent,
        outputText,
        projectPath,
        allowWorkspaceWrite,
        override,
        ownerUid
      );

    if (sortedKeys.length === 0) {
      return run();
    }
    const acquireAll = async (idx: number): Promise<ReturnType<typeof run>> => {
      if (idx >= sortedKeys.length) return run();
      return this.withFileWriteLock(sortedKeys[idx], () => acquireAll(idx + 1));
    };
    return acquireAll(0);
  }

  private detectRoundContradictions(
    executions: GlobalAgentExecution[],
    auditorHasErrors: boolean
  ): string[] {
    const contradictions: string[] = [...detectStackContradictions(executions)];
    const failed = executions.filter(
      (e) => e.status === 'error' || e.status === 'blocked'
    );
    if (failed.length > 0) {
      contradictions.push(
        `${failed.length} agente(s) no completaron su parte (${failed.map((f) => f.agentName).join(', ')}).`
      );
    }
    const auditorExec = executions.find((e) => e.role === 'auditor');
    const devExec = executions.find((e) => e.role === 'developer');
    if (auditorHasErrors && devExec && devExec.status === 'completed') {
      contradictions.push(
        'El Auditor detectó errores técnicos o fallos en pruebas/compilación tras los cambios del Programador; requiere corrección.'
      );
    }
    if (
      auditorExec &&
      auditorExec.status === 'completed' &&
      /(vulnerabilidad|error crítico|bloqueante|falla|rechaz|incompleto|no compila)/i.test(
        auditorExec.output
      )
    ) {
      contradictions.push(
        'El Auditor reportó hallazgos críticos o bloqueantes pendientes de resolución antes de dar el resultado por cerrado.'
      );
    }
    return Array.from(new Set(contradictions));
  }

  async *runStream(
    input: GlobalChatRunInput,
    externalSignal?: AbortSignal
  ): AsyncGenerator<GlobalChatEvent> {
    const ownerUid = input.ownerUid?.trim() || 'local';
    const settings = this.studioStore.getSettings(ownerUid);
    const freeModeOnly = settings.freeModeOnly;
    const allowPaid = Boolean(input.allowPaid);
    const coordinationMode: CoordinationMode = input.coordinationMode || 'auto';
    const isBuildInstruction =
      /\b(crea|construye|desarrolla|implementa|genera|dise[ñn]a\s+e\s+implementa|programa|escribe\s+(?:un|una|el|la|c[oó]digo)|build|create|develop|implement|cli|backend|frontend|full[\s-]?stack|api|three\.?js|webgl|3d|simulador|videojuego|aplicaci[oó]n|app|dashboard|panel\s+administrativo)\b/i.test(
        input.instruction
      );
    const isNewStandaloneCreation =
      /\b(crea|construye|desarrolla|genera|build|create|develop)\s+(?:un|una|el|la|nuevo|nueva|a|an)\s+(?:aplicaci[oó]n|app|sistema|plataforma|proyecto|web|sitio|videojuego|juego|simulador|herramienta|cli|backend|api|servicio|dashboard|experiencia)\b/i.test(
        input.instruction
      ) &&
      !/\b(proyecto\s+activo|este\s+proyecto|current\s+project|en\s+el\s+workspace\s+actual)\b/i.test(
        input.instruction
      );
    const allowWorkspaceWrite =
      input.allowWorkspaceWrite !== undefined
        ? Boolean(input.allowWorkspaceWrite)
        : isBuildInstruction;
    const sessionId = input.sessionId?.trim() || `gsess-${crypto.randomUUID().slice(0, 8)}`;
    const runId = `grun-${crypto.randomUUID().slice(0, 10)}`;
    const taskId = `task-${crypto.randomUUID().slice(0, 8)}`;

    const allCatalogAgents = this.studioStore.listAgents(ownerUid);
    const requestedAgents = input.agentIds
      .map((id) => this.studioStore.getAgent(id, ownerUid))
      .filter((a): a is AgentProfile => Boolean(a));

    const selectionScope: 'catalog' | 'selected' =
      input.selectionScope ||
      (input.agentIds.length === 0 || (coordinationMode === 'auto' && input.agentIds.length >= 4)
        ? 'catalog'
        : 'selected');

    if (selectionScope === 'selected' && coordinationMode === 'manual' && requestedAgents.length === 0) {
      throw new Error('En modo manual selecciona al menos un agente válido.');
    }

    const explicitProjectInput = input.projectPath?.trim() || '';
    let projectPath = explicitProjectInput || this.workspace.getActivePath(ownerUid) || '';
    if (projectPath) {
      try {
        this.workspace.authorizeProject(projectPath, ownerUid);
        projectPath = this.workspace.getActivePath(ownerUid) || projectPath;
      } catch {
        projectPath = this.workspace.getActivePath(ownerUid) || '';
      }
    }
    const activeBase = projectPath ? path.basename(projectPath) : '';
    const shouldCreateIsolatedSandbox =
      allowWorkspaceWrite &&
      (!projectPath ||
        (!explicitProjectInput &&
          isNewStandaloneCreation &&
          (activeBase === 'minato-demo-api' || activeBase.startsWith('minato-'))));
    if (shouldCreateIsolatedSandbox) {
      const slugBase = input.instruction
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .split('-')
        .filter((w) => w.length > 2 && !['crea', 'una', 'con', 'para', 'que', 'the', 'and', 'with'].includes(w))
        .slice(0, 4)
        .join('-');
      const suffix = runId.slice(-4);
      const sandboxSlug = `minato-${slugBase || 'project'}-${suffix}`;
      projectPath = this.workspace.createSandboxProject(sandboxSlug, ownerUid);
    }
    const uploadedRecords = this.uploadStore.getMany(input.attachmentIds || []);
    const { contextText: uploadsContext, images: inlineImages } =
      formatAttachmentsForPrompt(uploadedRecords);

    const workspaceFilesList =
      projectPath && fs.existsSync(projectPath)
        ? this.workspace.listFiles('', projectPath, 160, ownerUid).map((f) => f.path)
        : [];

    const autonomousSelection = selectAutonomousTeam({
      allAgents: allCatalogAgents,
      instruction: input.instruction,
      workspaceFiles: workspaceFilesList,
      allowWorkspaceWrite,
      hasAttachments: uploadedRecords.length > 0,
      hasDocuments: (input.documentIds?.length || 0) > 0,
      explicitPool: requestedAgents.length > 0 ? requestedAgents : undefined,
      selectionScope,
      coordinationMode: input.autoSelectAgents === false ? 'manual' : coordinationMode,
    });

    const availableProvidersList = this.providers.availableProviders(ownerUid);
    const isTestRuntime =
      process.env.NODE_ENV === 'test' ||
      process.env.VITEST === 'true' ||
      Boolean(process.env.VITEST_WORKER_ID);
    const pollinationsCfg = this.providers.get('Pollinations', ownerUid);
    const isKeylessPollinationsOnly =
      !isTestRuntime &&
      availableProvidersList.length === 1 &&
      availableProvidersList[0] === 'Pollinations' &&
      !pollinationsCfg?.key &&
      !(pollinationsCfg?.backupKeys || []).some(
        (b) => b.enabled !== false && !b.exhausted && Boolean(b.key)
      );

    if (
      isKeylessPollinationsOnly &&
      coordinationMode === 'auto' &&
      autonomousSelection.selectedAgents.length > 3
    ) {
      const pool = autonomousSelection.selectedAgents;
      const picked: AgentProfile[] = [];
      const addPick = (candidate: AgentProfile | undefined) => {
        if (candidate && !picked.some((p) => p.id === candidate.id)) {
          picked.push(candidate);
        }
      };
      addPick(
        pool.find(
          (a) =>
            a.canWriteFiles &&
            (a.specializedRole === 'fullstack_developer' ||
              a.specializedRole === 'backend_developer' ||
              a.specializedRole === 'frontend_developer' ||
              a.role === 'developer')
        ) || pool.find((a) => a.role === 'developer')
      );
      addPick(
        pool.find(
          (a) =>
            !picked.some((p) => p.id === a.id) &&
            (a.specializedRole === 'frontend_developer' ||
              a.role === 'designer' ||
              a.role === 'architect' ||
              a.canWriteFiles)
        )
      );
      addPick(
        pool.find(
          (a) =>
            !picked.some((p) => p.id === a.id) &&
            (a.role === 'auditor' ||
              a.specializedRole === 'testing_specialist' ||
              a.specializedRole === 'qa_engineer' ||
              a.specializedRole === 'code_reviewer')
        )
      );
      for (const a of pool) {
        if (picked.length >= 3) break;
        addPick(a);
      }
      const keptIds = new Set(picked.map((a) => a.id));
      autonomousSelection.selectedAgents = picked;
      autonomousSelection.memberPlans = autonomousSelection.memberPlans
        .filter((m) => keptIds.has(m.agentId))
        .map((m) => ({
          ...m,
          dependsOnAgentIds: m.dependsOnAgentIds.filter((d) => keptIds.has(d)),
        }));
    }

    const selectedAgents = [...autonomousSelection.selectedAgents];
    if (selectedAgents.length === 0) {
      throw new Error('No se encontraron agentes válidos para la sesión.');
    }

    const complexity = {
      level: autonomousSelection.analysis.complexityLevel,
      recommendedRoles: Array.from(new Set(selectedAgents.map((a) => a.role))),
      rationale: autonomousSelection.analysis.rationale,
    };

    const orchestratorTarget = this.resolveOrchestratorTarget(
      input.orchestratorProvider,
      input.orchestratorModel,
      freeModeOnly,
      allowPaid,
      ownerUid
    );

    const rawEffectiveRounds =
      input.mode === 'parallel'
        ? 1
        : input.mode === 'review'
          ? Math.max(1, Math.min(input.maxRounds ?? 2, 5))
          : Math.max(1, Math.min(input.maxRounds ?? settings.defaultMaxRounds, 5));
    const effectiveRounds = isKeylessPollinationsOnly
      ? Math.min(rawEffectiveRounds, input.mode === 'review' ? 2 : 1)
      : rawEffectiveRounds;

    const masterAbort = new AbortController();
    if (externalSignal) {
      if (externalSignal.aborted) {
        masterAbort.abort();
      } else {
        externalSignal.addEventListener('abort', () => masterAbort.abort(), {
          once: true,
        });
      }
    }

    const inspectionCache = new RunInspectionCache();
    const workspaceContext = this.buildWorkspaceContext(input.instruction, projectPath, ownerUid);
    const docRecords = this.studioStore.getDocumentsByIds(input.documentIds || [], ownerUid);
    const docsContext =
      docRecords.length > 0
        ? docRecords
            .map(
              (d) =>
                `--- DOCUMENTO ${d.filename} (${d.formatName}) ---\n${d.extractedText.slice(0, 12_000)}`
            )
            .join('\n\n')
        : '';
    const sharedMemory = this.studioStore.buildScopedMemoryContext({
      scopes: input.memoryScopes || ['global', 'project'],
      projectPath,
      query: input.instruction,
      ownerUid,
    });

    const existingSession = this.studioStore.getGlobalSession(sessionId, ownerUid);
    const priorSessionRuns = (existingSession?.runs || [])
      .filter(
        (r) =>
          r.status !== 'cancelled' &&
          (Boolean(r.instruction?.trim()) || Boolean(r.finalSynthesis?.trim()))
      )
      .slice(0, 6)
      .reverse();

    const formatPriorRunsHistory = (maxChars: number, replyBudget: number): string => {
      if (priorSessionRuns.length === 0) return '';
      const turnBlocks = priorSessionRuns.map((prev, idx) => {
        const prevSynth = prev.finalSynthesis?.trim();
        const fallbackExecs =
          !prevSynth && prev.rounds?.length
            ? prev.rounds[prev.rounds.length - 1].executions
                .filter((e) => e.status === 'completed' && e.output?.trim())
                .map(
                  (e) =>
                    `${e.agentName} (${e.providerName}): ${compactTextForBudget(e.output, 350)}`
                )
                .join('\n')
            : '';
        const responseBody = prevSynth || fallbackExecs || '(sin respuesta final)';
        const touchedNote =
          prev.touchedFiles && prev.touchedFiles.length > 0
            ? `\nArchivos modificados en ese turno: ${prev.touchedFiles.slice(0, 8).join(', ')}`
            : '';
        return [
          `[Turno previo ${idx + 1} · Proveedor orquestador: ${prev.orchestratorProvider || 'auto'}]`,
          `Usuario: ${compactTextForBudget(prev.instruction || '', 600)}`,
          `Respuesta consolidada: ${compactTextForBudget(responseBody, replyBudget)}${touchedNote}`,
        ].join('\n');
      });
      return redactSecrets(compactTextForBudget(turnBlocks.join('\n\n'), maxChars));
    };

    const sessionHistoryContext = formatPriorRunsHistory(4_500, 900);
    const compactSessionHistoryContext = formatPriorRunsHistory(1_800, 420);

    const usedCapabilityIds = new Set<string>();
    let depPreflightNote = '';
    if (projectPath && fs.existsSync(projectPath)) {
      const depT0 = performance.now();
      try {
        const depPreflight = inspectProjectDependencies(projectPath);
        const depDur = Math.round(performance.now() - depT0);
        if (this.engineering) {
          this.engineering.capabilities.recordUsage(
            'dependency_preflight',
            !depPreflight.requiresInstallApproval,
            depDur
          );
          usedCapabilityIds.add('dependency_preflight');
        }
        const installedNames = depPreflight.items
          .filter((i) => i.status === 'installed')
          .map((i) => i.name);
        const esmNames = depPreflight.esmFallbackPackages;
        const missingNames = depPreflight.missingPackages;
        const depParts = [depPreflight.summary];
        if (installedNames.length > 0) {
          depParts.push(`Paquetes instalados en node_modules: ${installedNames.slice(0, 20).join(', ')}`);
        }
        if (esmNames.length > 0) {
          depParts.push(`Disponibles vía ESM Import Map en Live Studio: ${esmNames.join(', ')}`);
        }
        if (missingNames.length > 0) {
          depParts.push(`Paquetes faltantes: ${missingNames.join(', ')}`);
          if (this.engineering) {
            const capPlan = this.engineering.capabilities.resolveMissingCapability(
              `Paquetes faltantes en proyecto: ${missingNames.join(', ')}`,
              projectPath
            );
            if (capPlan.resolvedCapabilityId) {
              usedCapabilityIds.add(capPlan.resolvedCapabilityId);
            }
            depParts.push(`Estrategia de resolución (${capPlan.selectedStrategy}): ${capPlan.steps.join(' | ')}`);
          }
        }
        depPreflightNote = depParts.join('\n');
      } catch {
        // non-blocking dependency preflight
      }
    }

    let buildManifest: ProjectBuildManifest | null =
      this.engineering && (allowWorkspaceWrite || Boolean(projectPath))
        ? this.engineering.incrementalBuilder.createManifest({
            runId,
            projectPath: projectPath || process.cwd(),
            modules: [],
          })
        : null;

    const baseContextBlocks: string[] = [];
    if (sharedMemory) baseContextBlocks.push(`MEMORIA COMPARTIDA:\n${sharedMemory}`);
    if (depPreflightNote) baseContextBlocks.push(`PREFLIGHT DE DEPENDENCIAS DEL PROYECTO:\n${depPreflightNote}`);
    if (workspaceContext) baseContextBlocks.push(`PROYECTO ACTIVO:\n${workspaceContext}`);
    if (uploadsContext) baseContextBlocks.push(`ARCHIVOS SUBIDOS:\n${uploadsContext}`);
    if (docsContext) baseContextBlocks.push(`DOCUMENTOS:\n${docsContext}`);
    const sharedContextBudgetChars = input.reducedContext ? 6_500 : 13_500;
    const sharedContextText = compactTextForBudget(baseContextBlocks.join('\n\n'), sharedContextBudgetChars);

    const routingProfile: RoutingProfile =
      input.routingProfile || (freeModeOnly ? 'free_only' : 'balanced');

    const contextResult =
      this.engineering && projectPath
        ? this.engineering.context.buildProjectContext({
            workspace: this.workspace,
            studioStore: this.studioStore,
            projectPath,
            instruction: input.instruction,
            maxTokenBudget: 4_500,
          })
        : null;

    // Smart Model Router assignments
    const routingAssignments = this.smartRouter.assignModelsForRun({
      agents: selectedAgents,
      coordinationMode,
      instruction: input.instruction,
      estimatedContextChars:
        sharedContextText.length +
        sessionHistoryContext.length +
        input.instruction.length +
        2500,
      hasImages: inlineImages.length > 0,
      freeModeOnly,
      allowPaid,
      fallbackProvider: orchestratorTarget.provider,
      manualOverrides: input.manualOverrides,
      routingProfile,
      ownerUid,
    });
    const assignmentByAgent = new Map(routingAssignments.map((r) => [r.agentId, r]));
    const overrideByAgent = new Map(
      (input.manualOverrides || []).map((o) => [o.agentId, o])
    );

    const chronometer = new RunChronometer({
      runId,
      sessionId,
      projectName: projectPath ? path.basename(projectPath) : 'Proyecto Global',
      instruction: input.instruction,
      mode: input.mode,
      complexityLevel: complexity.level,
    });

    const run: GlobalChatRun = {
      id: runId,
      sessionId,
      instruction: input.instruction,
      mode: input.mode,
      coordinationMode,
      selectionScope,
      totalCatalogAgents: allCatalogAgents.length,
      allowWorkspaceWrite,
      maxRounds: effectiveRounds,
      freeModeOnly,
      orchestratorProvider: orchestratorTarget.provider,
      orchestratorModel: orchestratorTarget.model,
      status: 'running',
      createdAt: new Date().toISOString(),
      rounds: [],
      finalSynthesis: '',
      liveNotes: [],
      attachmentIds: input.attachmentIds,
      memoryScopesUsed: input.memoryScopes || ['global', 'project'],
      routingAssignments,
      teamAdaptations: [],
      complexityLevel: complexity.level,
      recoveryLog: [],
      touchedFiles: [],
      projectPath: projectPath || undefined,
      engineering: {
        phasesCompleted: ['PLAN'],
        currentPhase: 'PLAN',
        paused: false,
        routingProfile,
        appliedSkillIds: [],
        usedCapabilityIds: Array.from(usedCapabilityIds),
        contextSnapshot: contextResult?.snapshot,
        contextBudget: contextResult?.snapshot,
        approvalState: allowWorkspaceWrite ? 'approved' : 'not_required',
        activeMode: input.mode,
        coordination: coordinationMode,
      },
      telemetry: chronometer.snapshot(),
    };

    const ctrl: ActiveRunControl = {
      run,
      ownerUid,
      taskId,
      masterAbort,
      agentAborts: new Map(),
      userCancelledRun: false,
      userCancelledAgents: new Set<string>(),
      timedOutAgents: new Set<string>(),
      paused: false,
      resumeWaiters: [],
      callCount: 0,
      maxCalls: Math.max(settings.maxCallsPerRun, selectedAgents.length * effectiveRounds + 16),
      chronometer,
      inspectionCache,
    };
    this.activeRuns.set(runId, ctrl);
    const orchExecId = `exec-${runId}-orchestrator`;
    this.executionHistory?.record({
      id: orchExecId,
      ownerUid,
      source: 'global_chat',
      runId,
      sessionId,
      taskId,
      agentId: 'orchestrator',
      agentName: 'Orquestador Central',
      operation: 'global_chat_run',
      stage: 'orchestration_init',
      projectPath: projectPath || undefined,
      componentOrFile: `session:${sessionId}`,
      providerName: run.orchestratorProvider,
      modelId: run.orchestratorModel,
      status: 'running',
      durationMs: 0,
    });

    const taskRecord: TaskRecord = {
      id: taskId,
      ownerUid,
      type: 'global_chat',
      title: `Chat Global (${coordinationMode === 'manual' ? 'Manual' : 'Auto'} · ${selectedAgents.length}/${allCatalogAgents.length} agentes): ${input.instruction.slice(0, 50)}`,
      status: 'running',
      progress: 5,
      agentIds: selectedAgents.map((a) => a.id),
      dependsOn: [],
      startedAt: run.createdAt,
      meta: {
        sessionId,
        runId,
        mode: input.mode,
        coordinationMode,
        selectionScope,
        rounds: effectiveRounds,
      },
    };
    this.studioStore.upsertTask(taskRecord);

    if (this.continuity && !input.allowDuplicate) {
      const dup = this.continuity.findDuplicateActiveTask(
        sessionId,
        input.instruction,
        projectPath,
        ownerUid
      );
      if (dup && dup.runId !== runId && this.supervisor) {
        const dupObs = this.supervisor.observeIncident({
          ownerUid: input.ownerUid?.trim() || 'system',
          agentName: 'Orquestador Central',
          operation: 'duplicate_task_check',
          componentOrFile: 'GlobalOrchestrator',
          rawError: `Tarea duplicada detectada mientras checkpoint ${dup.id} (${dup.runId}) sigue activo.`,
          runId,
          taskId,
          sessionId,
          resolved: true,
        });
        yield {
          event: 'supervisor_event',
          runId,
          incident: dupObs.record,
          message: `Advertencia: ya existe una ejecución activa equivalente (${dup.runId}).`,
        };
      }
    }

    if (this.continuity) {
      const initialCp = this.continuity.saveCheckpoint({
        ownerUid,
        taskId,
        run,
        currentRound: 1,
        projectPath,
        status: 'active',
        completedAgentIds: [],
        failedAgentIds: [],
        cancelledByUser: false,
      });
      yield {
        event: 'checkpoint_saved',
        runId,
        checkpointId: initialCp.id,
        currentRound: 1,
        status: initialCp.status,
      };
    }

    if (projectPath) {
      yield {
        event: 'workspace_ready',
        runId,
        projectPath,
        projectName: path.basename(projectPath) || projectPath,
      };
    }
    yield { event: 'run_started', run, taskId };
    yield {
      event: 'stage_change',
      runId,
      stageId: 'analysis',
      label: stageLabelFor('analysis'),
    };
    yield {
      event: 'telemetry_update',
      runId,
      telemetry: chronometer.snapshot(),
    };
    yield {
      event: 'routing_assignments',
      runId,
      assignments: routingAssignments,
      complexityLevel: complexity.level,
      rationale: complexity.rationale,
      totalCatalogAgents: allCatalogAgents.length,
      selectionScope,
    };

    const runUsageList: TokenUsageBreakdown[] = [];

    try {
      // Stage 2: Planificación y arquitectura
      chronometer.enterStage('planning', 'Diseñando arquitectura, responsabilidades y grafo DAG.');
      yield {
        event: 'stage_change',
        runId,
        stageId: 'planning',
        label: stageLabelFor('planning'),
      };

      const taskAssignments: Record<string, string> = {};
      const dependencyMap: Record<string, string[]> = {};
      const criticalDependencyMap: Record<string, string[]> = {};
      const optionalDependencyMap: Record<string, string[]> = {};
      const memberPlanById = new Map(
        autonomousSelection.memberPlans.map((m) => [m.agentId, m])
      );
      let planSummary = `${complexity.rationale} Coordinando ${selectedAgents.length} de ${allCatalogAgents.length} agentes en modo ${input.mode.toUpperCase()} (${coordinationMode === 'manual' ? 'MODO MANUAL' : 'MODO AUTOMÁTICO'}).`;

      for (const a of selectedAgents) {
        const override = overrideByAgent.get(a.id);
        if (override?.assignedTask?.trim()) {
          taskAssignments[a.id] = override.assignedTask.trim();
        }
      }

      const shouldInvokeLlmPlanner =
        routingProfile === 'deep_reasoning' &&
        selectedAgents.length >= 2 &&
        input.mode !== 'parallel';

      if (shouldInvokeLlmPlanner && ctrl.callCount < ctrl.maxCalls && !masterAbort.signal.aborted) {
        ctrl.callCount += 1;
        try {
          const agentListDesc = selectedAgents
            .map((a) => {
              const override = overrideByAgent.get(a.id);
              const spec = override?.specialty?.trim() || a.specialty;
              return `- id: "${a.id}", nombre: "${a.name}", rol: "${a.role}", especialidad_especifica: "${a.specializedRole || a.role}", dominio: "${a.domain || 'general'}", especialidad: "${spec}"`;
            })
            .join('\n');
          const planRes = await this.providers.ask(
            [
              {
                role: 'system',
                content:
                  'Eres MINATO ORQUESTADOR CENTRAL. Tu función es distribuir una instrucción global entre los agentes disponibles según su especialidad real y dependencias técnicas. ' +
                  'Cuando haya Programador/Diseñador y Auditor/Revisor/QA/AppSec y se cree/modifique código, haz que revisión, QA y auditorías dependan de la implementación para verificar cambios reales. ' +
                  'Devuelve SOLO JSON válido con esta estructura: {"plan":"resumen de estrategia","tasks":{"agentId":"subtarea concreta y accionable"},"dependencies":{"agentId":["id_previo_opcional"]}}.',
              },
              {
                role: 'user',
                content: `INSTRUCCIÓN GLOBAL:\n${input.instruction}${
                  compactSessionHistoryContext
                    ? `\n\nHISTORIAL PREVIO DE ESTA SESIÓN DE CHAT GLOBAL:\n${compactSessionHistoryContext}`
                    : ''
                }\n\nESCRITURA EN PROYECTO: ${allowWorkspaceWrite ? 'HABILITADA' : 'SOLO LECTURA'}\nDOMINIOS DETECTADOS: ${autonomousSelection.analysis.detectedDomains.join(', ') || 'consulta general'}\n\nAGENTES PARTICIPANTES (${selectedAgents.length}/${allCatalogAgents.length}):\n${agentListDesc}`,
              },
            ],
            orchestratorTarget.provider,
            masterAbort.signal,
            {
              modelOverride: orchestratorTarget.model,
              freeModeOnly,
              allowPaid,
              allowProviderFallback: true,
              ownerUid,
              telemetry: {
                runId,
                agentId: 'orchestrator',
                agentName: 'Orquestador Central',
                taskType: 'global_plan',
              },
            }
          );
          if (planRes.usage) runUsageList.push(planRes.usage);
          const parsedPlan = stripThinkAndExtractJson(planRes.response);
          if (parsedPlan) {
            if (typeof parsedPlan.plan === 'string' && parsedPlan.plan.trim()) {
              planSummary = parsedPlan.plan.trim();
            }
            if (parsedPlan.tasks && typeof parsedPlan.tasks === 'object') {
              for (const [aid, t] of Object.entries(
                parsedPlan.tasks as Record<string, unknown>
              )) {
                if (typeof t === 'string' && t.trim() && !taskAssignments[aid]) {
                  taskAssignments[aid] = t.trim();
                }
              }
            }
            if (
              parsedPlan.dependencies &&
              typeof parsedPlan.dependencies === 'object'
            ) {
              for (const [aid, deps] of Object.entries(
                parsedPlan.dependencies as Record<string, unknown>
              )) {
                if (Array.isArray(deps)) {
                  dependencyMap[aid] = deps.map(String).filter(Boolean);
                }
              }
            }
          }
        } catch {
          // Fallback cleanly to autonomous director tailored responsibilities
        }
      }

      for (const agent of selectedAgents) {
        const override = overrideByAgent.get(agent.id);
        const effSpec = override?.specialty?.trim() || agent.specialty;
        const mPlan = memberPlanById.get(agent.id);
        if (!taskAssignments[agent.id]) {
          taskAssignments[agent.id] =
            mPlan?.responsibility ||
            `Desde tu especialidad (${effSpec}), aborda: ${input.instruction}`;
        }
        if (
          (!dependencyMap[agent.id] || dependencyMap[agent.id].length === 0) &&
          mPlan &&
          mPlan.dependsOnAgentIds.length > 0 &&
          input.mode !== 'parallel'
        ) {
          dependencyMap[agent.id] = [...mPlan.dependsOnAgentIds];
        }
      }

      const finalDag = buildMultiWaveExecutionDag(selectedAgents, dependencyMap, {
        parallelMode: input.mode === 'parallel',
        allowWorkspaceWrite,
      });
      for (const agent of selectedAgents) {
        dependencyMap[agent.id] = finalDag.dependencies[agent.id] || [];
        criticalDependencyMap[agent.id] = finalDag.criticalDependencies[agent.id] || [];
        optionalDependencyMap[agent.id] = finalDag.optionalDependencies[agent.id] || [];
      }

      const structuredPlan = buildStructuredExecutionPlan({
        instruction: input.instruction,
        selection: autonomousSelection,
        planSummary,
        taskOverrides: taskAssignments,
        dependencyOverrides: dependencyMap,
      });
      structuredPlan.waves = finalDag.waves;
      structuredPlan.dependencies = finalDag.dependencies;
      structuredPlan.criticalDependencies = finalDag.criticalDependencies;
      structuredPlan.optionalDependencies = finalDag.optionalDependencies;
      structuredPlan.dagValidated = finalDag.dagValidated;
      structuredPlan.dagCycleWarnings = finalDag.dagCycleWarnings;
      structuredPlan.participatingAgents = structuredPlan.participatingAgents.map((m) => {
        const updatedWave = finalDag.waveByAgentId.get(m.agentId) ?? m.waveIndex;
        const updated = {
          ...m,
          waveIndex: updatedWave,
          dependsOnAgentIds: finalDag.dependencies[m.agentId] || m.dependsOnAgentIds,
          criticalDependencies: finalDag.criticalDependencies[m.agentId] || m.criticalDependencies || [],
          optionalDependencies: finalDag.optionalDependencies[m.agentId] || m.optionalDependencies || [],
          responsibility: taskAssignments[m.agentId] || m.responsibility,
        };
        memberPlanById.set(m.agentId, updated);
        return updated;
      });
      run.structuredPlan = structuredPlan;

      const structuredSummaryText = formatStructuredPlanSummary(structuredPlan);
      this.messageBus.publish({
        runId,
        round: 0,
        fromAgentId: 'orchestrator',
        fromAgentName: 'Orquestador Central',
        toAgentId: 'broadcast',
        type: 'plan',
        summary: compactTextForBudget(structuredSummaryText, 500),
        referencedFiles: [],
      });
      if (this.engineering) {
        this.engineering.bus.publish({
          runId,
          ownerUid,
          taskId,
          round: 0,
          phase: 'PLAN',
          fromAgentId: 'orchestrator',
          fromAgentName: 'Orquestador Central',
          fromRole: 'orchestrator',
          toAgentId: 'all',
          type: 'plan',
          content: structuredSummaryText,
          summary: compactTextForBudget(planSummary, 300),
        });
        run.engineering!.currentPhase = 'RESEARCH';
        if (!run.engineering!.phasesCompleted.includes('RESEARCH')) {
          run.engineering!.phasesCompleted.push('RESEARCH');
        }
        yield { event: 'phase_change', runId, phase: 'RESEARCH' };
      }

      yield {
        event: 'orchestrator_plan',
        runId,
        plan: planSummary,
        tasks: taskAssignments,
        structuredPlan,
        assignments: structuredPlan.participatingAgents.map((m) => ({
          agentId: m.agentId,
          task: m.responsibility,
          waveIndex: m.waveIndex,
          dependsOnAgentIds: m.dependsOnAgentIds,
          selectionReason: m.reason,
        })),
      };

      // Stage 3: Distribución de tareas
      chronometer.enterStage('distribution', `Distribuyendo ${selectedAgents.length} tareas en ${finalDag.waves.length} ola(s) DAG.`);
      yield {
        event: 'stage_change',
        runId,
        stageId: 'distribution',
        label: stageLabelFor('distribution'),
      };
      yield {
        event: 'telemetry_update',
        runId,
        telemetry: chronometer.snapshot(),
      };

      // Step 2: Execute rounds across true dependency-aware multi-wave DAGs + shared tool cache + real chronometry
      let previousRoundExecutions: GlobalAgentExecution[] = [];
      let lastRoundAuditorErrors = false;

      for (let roundNum = 1; roundNum <= effectiveRounds; roundNum++) {
        await this.waitIfPaused(ctrl);
        if (masterAbort.signal.aborted) break;

        // Smart early-convergence in multi-round mode: skip redundant Round 2+ when Round 1 converged with 0 errors/contradictions
        if (
          roundNum > 1 &&
          input.mode === 'rounds' &&
          previousRoundExecutions.length > 0 &&
          !lastRoundAuditorErrors &&
          !previousRoundExecutions.some((e) => e.status === 'error') &&
          (run.rounds[run.rounds.length - 1]?.contradictions.length || 0) === 0
        ) {
          break;
        }

        const roundPhase: EngineeringPhase =
          roundNum === 1 ? (allowWorkspaceWrite ? 'IMPLEMENT' : 'DESIGN') : 'REVIEW';
        if (run.engineering) {
          run.engineering.currentPhase = roundPhase;
          if (!run.engineering.phasesCompleted.includes(roundPhase)) {
            run.engineering.phasesCompleted.push(roundPhase);
          }
          yield { event: 'phase_change', runId, phase: roundPhase, paused: ctrl.paused };
        }
        yield { event: 'round_start', runId, roundNumber: roundNum };

        const executions = new Map<string, GlobalAgentExecution>();
        const queue: GlobalChatEvent[] = [];
        const queueWaiter: { resolve: (() => void) | null } = { resolve: null };
        const wakeQueue = () => {
          const fn = queueWaiter.resolve;
          if (fn) {
            queueWaiter.resolve = null;
            fn();
          }
        };
        const pushEvent = (ev: GlobalChatEvent) => {
          queue.push(ev);
          wakeQueue();
        };

        let lastTrackedStage: OrchestratorStageId = chronometer.snapshot().currentStageId;
        const transitionStage = (stageId: OrchestratorStageId, note?: string) => {
          if (lastTrackedStage === stageId) return;
          lastTrackedStage = stageId;
          chronometer.enterStage(stageId, note);
          pushEvent({
            event: 'stage_change',
            runId,
            stageId,
            label: stageLabelFor(stageId),
          });
        };

        const completedPeers = previousRoundExecutions.filter(
          (e) => e.status === 'completed' && e.output.trim()
        );
        const perPeerBudget = Math.max(
          700,
          Math.floor(7500 / Math.max(1, completedPeers.length))
        );
        const peerSummary =
          completedPeers.length > 0
            ? completedPeers
                .map(
                  (e) =>
                    `### ${e.agentName} (${e.specializedRole || e.role} · ${e.providerName}/${e.modelId}):\n${compactTextForBudget(e.output, perPeerBudget)}`
                )
                .join('\n\n')
            : '';

        const liveNotesText =
          run.liveNotes.length > 0
            ? run.liveNotes
                .map((n) => `- [${n.role.toUpperCase()}]: ${n.content}`)
                .join('\n')
            : '';

        const waveQueue = finalDag.waves.map((w) => ({
          waveIndex: w.waveIndex,
          focus: w.focus,
          agentIds: [...w.agentIds],
        }));

        let roundAuditorErrors = false;
        const activeWaitByAgent = new Map<string, string>();
        const wantsExecForProject =
          allowWorkspaceWrite ||
          /bugfix_build|fullstack_app|enterprise_platform/.test(
            autonomousSelection.analysis.requestKind
          ) ||
          /\b(test|vitest|jest|pytest|build|compila|tsc)\b/i.test(input.instruction);

        const executeAgent = async (agent: AgentProfile, waveIndex: number) => {
          const waitId = activeWaitByAgent.get(agent.id);
          if (waitId) {
            chronometer.releaseWait(waitId);
            activeWaitByAgent.delete(agent.id);
          }

          if (roundNum > 1) {
            transitionStage('integration', `Integración y revisión cruzada (Ronda ${roundNum}).`);
          } else if (
            agent.role === 'auditor' ||
            /(qa_engineer|testing_specialist|code_reviewer)/.test(String(agent.specializedRole || ''))
          ) {
            transitionStage('testing', 'Ejecutando pruebas, revisión estática y auditoría.');
          } else if (String(agent.specializedRole || '') === 'build_fixer') {
            transitionStage('fixing', 'Corrigiendo errores detectados en build/diagnóstico.');
          } else if (
            agent.role === 'developer' ||
            agent.role === 'designer' ||
            agent.role === 'custom' ||
            waveIndex >= 1
          ) {
            transitionStage('development', 'Implementación paralela por especialistas.');
          }

          const assignment = assignmentByAgent.get(agent.id);
          const override = overrideByAgent.get(agent.id);
          const memberPlan = memberPlanById.get(agent.id);
          const effSpecialty = override?.specialty?.trim() || agent.specialty;
          const assignedProvider = assignment?.providerName || orchestratorTarget.provider;
          const assignedModel = assignment?.modelId || orchestratorTarget.model;

          const assignedTask =
            roundNum === 1
              ? taskAssignments[agent.id]
              : input.mode === 'review'
                ? `Revisa críticamente las propuestas y cambios de tus compañeros (ronda ${roundNum - 1}), detecta errores/omisiones/contradicciones y entrega tu versión verificada.`
                : `Ronda de colaboración ${roundNum}: integra los aportes útiles del equipo, corrige fallos señalados por Auditor/Diseñador y refina la solución.`;

          const cfg = this.providers.get(assignedProvider, ownerUid);
          const available = this.providers.availableProviders(ownerUid);
          if (!cfg || !available.includes(assignedProvider)) {
            const failedExec: GlobalAgentExecution = {
              agentId: agent.id,
              agentName: agent.name,
              role: agent.role,
              specializedRole: agent.specializedRole,
              domain: agent.domain,
              specialty: effSpecialty,
              providerName: assignedProvider,
              modelId: assignedModel || '-',
              status: 'disconnected',
              task: assignedTask,
              round: roundNum,
              waveIndex,
              progress: 0,
              output: '',
              error: !cfg
                ? `Proveedor "${assignedProvider}" no configurado.`
                : `Proveedor "${assignedProvider}" sin API Key activa o deshabilitado.`,
              errorCategory: 'invalid_key',
              dependsOnAgentIds: dependencyMap[agent.id] || [],
              routingReason: assignment?.reason,
              selectionReason: memberPlan?.reason,
              dynamicallyAdded: memberPlan?.dynamicallyAdded,
            };
            executions.set(agent.id, failedExec);
            if (this.supervisor) {
              const discObs = this.supervisor.observeIncident({
                ownerUid: input.ownerUid?.trim() || 'system',
                agentName: agent.name,
                providerName: assignedProvider,
                modelId: assignedModel || '-',
                operation: `global_chat_round_${roundNum}`,
                componentOrFile: `agent:${agent.id}`,
                rawError: failedExec.error || 'Proveedor desconectado',
                runId,
                taskId,
                sessionId,
              });
              pushEvent({
                event: 'supervisor_event',
                runId,
                incident: discObs.record,
                message: `${agent.name}: ${discObs.diagnosis.probableCause}`,
              });
            }
            pushEvent({
              event: 'agent_status',
              runId,
              roundNumber: roundNum,
              agentId: agent.id,
              agentName: agent.name,
              role: agent.role,
              specializedRole: agent.specializedRole,
              specialty: effSpecialty,
              waveIndex,
              dependsOnAgentIds: dependencyMap[agent.id] || [],
              selectionReason: memberPlan?.reason,
              dynamicallyAdded: memberPlan?.dynamicallyAdded,
              status: 'disconnected',
              progress: 0,
              providerName: failedExec.providerName,
              modelId: failedExec.modelId,
              task: assignedTask,
              error: failedExec.error,
              routingReason: assignment?.reason,
            });
            pushEvent({
              event: 'agent_done',
              runId,
              roundNumber: roundNum,
              execution: failedExec,
            });
            return;
          }

          if (ctrl.callCount >= ctrl.maxCalls) {
            const limitExec: GlobalAgentExecution = {
              agentId: agent.id,
              agentName: agent.name,
              role: agent.role,
              specializedRole: agent.specializedRole,
              domain: agent.domain,
              specialty: effSpecialty,
              providerName: assignedProvider,
              modelId: assignedModel,
              status: 'cancelled',
              task: assignedTask,
              round: roundNum,
              waveIndex,
              progress: 0,
              output: '',
              error: `Límite máximo de llamadas por ejecución (${ctrl.maxCalls}) alcanzado.`,
            };
            executions.set(agent.id, limitExec);
            pushEvent({
              event: 'agent_done',
              runId,
              roundNumber: roundNum,
              execution: limitExec,
            });
            return;
          }
          ctrl.callCount += 1;

          const agentAbort = new AbortController();
          ctrl.agentAborts.set(agent.id, agentAbort);
          const onMasterAbort = () => agentAbort.abort();
          masterAbort.signal.addEventListener('abort', onMasterAbort, { once: true });
          const attemptTimeoutMs = isKeylessPollinationsOnly
            ? Math.max(settings.defaultAgentTimeoutSec * 1000, 180_000)
            : settings.defaultAgentTimeoutSec * 1000;
          let activeTimeoutTimer: ReturnType<typeof setTimeout> | undefined;

          const startedTiming = chronometer.startAgentExecution({
            agentId: agent.id,
            agentName: agent.name,
            role: agent.role,
            specializedRole: agent.specializedRole,
            round: roundNum,
            waveIndex,
          });
          const startedAt = startedTiming.startedAt || new Date().toISOString();
          const execObj: GlobalAgentExecution = {
            executionId: startedTiming.executionId,
            agentId: agent.id,
            agentName: agent.name,
            role: agent.role,
            specializedRole: agent.specializedRole,
            domain: agent.domain,
            specialty: effSpecialty,
            providerName: assignedProvider,
            modelId: assignedModel,
            status: 'connecting',
            task: assignedTask,
            round: roundNum,
            waveIndex,
            progress: 10,
            startedAt,
            waitMs: startedTiming.waitMs,
            output: '',
            dependsOnAgentIds: dependencyMap[agent.id] || [],
            dependsOnNames: (dependencyMap[agent.id] || []).map(
              (depId) =>
                selectedAgents.find((a) => a.id === depId)?.name || depId
            ),
            routingReason: assignment?.reason,
            selectionReason: memberPlan?.reason,
            dynamicallyAdded: memberPlan?.dynamicallyAdded,
            diversityApplied: assignment?.diversityApplied,
            toolLogs: [],
            recoveryEvents: [],
            touchedFiles: [],
            generatedAssetUrls: [],
          };
          executions.set(agent.id, execObj);
          pushEvent({
            event: 'agent_status',
            runId,
            roundNumber: roundNum,
            agentId: agent.id,
            agentName: agent.name,
            role: agent.role,
            specializedRole: agent.specializedRole,
            specialty: effSpecialty,
            waveIndex,
            dependsOnAgentIds: dependencyMap[agent.id] || [],
            selectionReason: memberPlan?.reason,
            dynamicallyAdded: memberPlan?.dynamicallyAdded,
            status: 'connecting',
            progress: 10,
            providerName: assignedProvider,
            modelId: assignedModel,
            task: assignedTask,
            routingReason: assignment?.reason,
            diversityApplied: assignment?.diversityApplied,
          });

          let activeErrorId: string | null = null;
          let agentRetries = 0;
          let agentKeyRotations = 0;
          const agentSwitches: ExecutionProviderSwitch[] = [];
          let agentOriginalError: string | undefined;
          let agentOriginalErrorCategory: AiErrorCategory | undefined;
          const agentExecId = `exec-${runId}-${agent.id}-r${roundNum}`;
          try {
            const toolTask = chronometer.startTask({
              agentId: agent.id,
              agentName: agent.name,
              round: roundNum,
              name: 'Inspección técnica y herramientas',
              category: 'toolchain',
            });
            // Execute real specialized toolchains before LLM reasoning across all 32+ roles (coalesced via RunInspectionCache)
            const toolRes = await this.runSpecializedToolchainForAgent({
              agent,
              instruction: input.instruction,
              projectPath,
              allowExecTests: wantsExecForProject && (allowWorkspaceWrite || roundNum > 1 || Boolean(projectPath)),
              freeModeOnly,
              allowPaid,
              uploadedRecords,
              docRecords,
              inspectionCache,
              ownerUid,
            });
            chronometer.finishTask(toolTask.id, 'completed', {
              cacheHit: toolRes.logs.some((l) => Boolean(l.cacheHit)),
              detail: `${toolRes.logs.length} herramienta(s)`,
            });
            pushEvent({ event: 'task_timing', runId, task: { ...toolTask } });

            if (toolRes.hasErrors) roundAuditorErrors = true;
            for (const log of toolRes.logs) {
              execObj.toolLogs!.push(log);
              if (typeof log.durationMs === 'number') {
                chronometer.recordInstantTask({
                  agentId: agent.id,
                  agentName: agent.name,
                  round: roundNum,
                  name: `Tool: ${log.tool}`,
                  category: 'toolchain',
                  durationMs: log.durationMs,
                  status: log.status === 'error' ? 'failed' : 'completed',
                  cacheHit: log.cacheHit,
                  detail: log.target,
                });
              }
              pushEvent({
                event: 'agent_tool',
                runId,
                roundNumber: roundNum,
                agentId: agent.id,
                log,
              });
            }
            if (toolRes.assetUrls.length > 0) {
              execObj.generatedAssetUrls = toolRes.assetUrls;
            }
            const toolContext = toolRes.contextReport;

            const agentMemory = this.studioStore.buildScopedMemoryContext({
              scopes: ['agent'],
              agentId: agent.id,
              maxChars: 2000,
              ownerUid,
            });

            const rawWaveDeps = (dependencyMap[agent.id] || [])
              .map((depId) => executions.get(depId))
              .filter((d): d is GlobalAgentExecution => Boolean(d && d.output.trim()));
            const perDepBudget = Math.max(
              700,
              Math.floor(5500 / Math.max(1, rawWaveDeps.length))
            );
            const waveDeps = rawWaveDeps
              .map(
                (d) =>
                  `--- RESULTADO DE DEPENDENCIA (${d.agentName}) ---\n${compactTextForBudget(d.output, perDepBudget)}`
              )
              .join('\n\n');

            const canAgentWrite =
              allowWorkspaceWrite &&
              validateAgentActionPermission(agent, 'write_workspace').allowed &&
              Boolean(
                override?.canWriteFiles ??
                  (agent.canWriteFiles ||
                    agent.role === 'developer' ||
                    agent.role === 'designer' ||
                    agent.role === 'architect')
              );

            const writeProtocol = canAgentWrite
              ? `\n\nPROTOCOLO DE ESCRITURA EN PROYECTO Y LIVE STUDIO (OBLIGATORIO CUANDO CREES O MODIFIQUES CÓDIGO):
Para que tus archivos aparezcan automáticamente en el explorador, editor y vista previa de Live Studio (proyecto "${path.basename(projectPath) || 'workspace'}"), incluye AL FINAL de tu respuesta un bloque JSON exacto:
\`\`\`minato-actions
{
  "folders": ["cafe-aurora"],
  "files": [
    { "path": "cafe-aurora/index.html", "action": "create", "content": "<!DOCTYPE html>..." }
  ]
}
\`\`\`
REGLAS: Usa rutas relativas válidas (sin '..'), entrega el código completo y funcional sin TODOs, sin "..." ni truncamientos. Si generas un proyecto extenso (>1500 líneas), divídelo en módulos pequeños cohesivos y entrega archivos completos.`
              : `\n\nMODO SOLO LECTURA ACTIVO:
NO tienes permiso para escribir archivos en disco en esta ejecución.
REGLA DE HONESTIDAD: NUNCA afirmes que "los archivos fueron creados" o "guardados en el proyecto". Presenta el código completo como propuesta dentro de bloques markdown claramente etiquetados con el nombre de cada archivo (ejemplo: ### \`index.html\` seguido de \`\`\`html) para que el usuario pueda revisarlo o aplicarlo a Live Studio con un clic.`;

            const roleStrictRules =
              agent.role === 'auditor'
                ? '\nREGLA CRÍTICA DE AUDITORÍA: Basa tus hallazgos EXCLUSIVAMENTE en archivos reales del proyecto y en las salidas reales de diagnóstico/pruebas/build ejecutadas arriba. Nunca apruebes a ciegas ni afirmes que un test pasó si no hay evidencia en la salida real.'
                : agent.role === 'designer'
                  ? '\nREGLA DE DISEÑO UI/UX: Define sistema visual coherente (paleta, tipografía, espaciado, jerarquía, estados vacío/error/carga, responsive) y revisa la coherencia visual real de los archivos del proyecto.'
                  : '';

            const legacyBusContext = this.messageBus.buildContextForAgent(runId, agent.id, 8);
            const engBusContext = this.engineering
              ? this.engineering.bus.selectContextForAgent(runId, agent.id, agent.role, 6)
              : '';
            const busContext = [legacyBusContext, engBusContext].filter(Boolean).join('\n\n');

            const buildUserPrompt = (compactMode: boolean) => {
              const effectiveCompact = compactMode || Boolean(input.reducedContext);
              const targetSpec = resolveModelContextSpec(assignedProvider, assignedModel);
              const modelCharCap = Math.min(
                effectiveCompact ? 7_500 : 18_500,
                Math.max(4_000, Math.floor(targetSpec.effectiveRequestWindow * (effectiveCompact ? 1.4 : 2.6)))
              );
              const parts = [
                `INSTRUCCIÓN GLOBAL DEL USUARIO:\n${effectiveCompact ? compactTextForBudget(input.instruction, 1200) : compactTextForBudget(input.instruction, 3500)}`,
                `TU SUBTAREA ASIGNADA (Ronda ${roundNum}):\n${assignedTask}`,
              ];
              if (sessionHistoryContext) {
                parts.push(
                  `HISTORIAL PREVIO DE ESTA SESIÓN DE CHAT GLOBAL (conserva el contexto aunque haya cambiado el proveedor o modelo):\n${
                    effectiveCompact ? compactSessionHistoryContext : sessionHistoryContext
                  }`
                );
              }
              if (busContext) {
                parts.push(
                  `BUS INTER-AGENTE (mensajes recientes):\n${effectiveCompact ? compactTextForBudget(busContext, 800) : compactTextForBudget(busContext, 2000)}`
                );
              }
              if (toolContext) {
                parts.push(
                  effectiveCompact
                    ? compactTextForBudget(toolContext, 1600)
                    : compactTextForBudget(toolContext, 5500)
                );
              }
              if (sharedContextText) {
                parts.push(
                  effectiveCompact
                    ? compactTextForBudget(sharedContextText, 2000)
                    : compactTextForBudget(sharedContextText, 8500)
                );
              }
              if (waveDeps) {
                parts.push(
                  effectiveCompact
                    ? compactTextForBudget(waveDeps, 1200)
                    : compactTextForBudget(waveDeps, 4500)
                );
              }
              if (peerSummary) {
                parts.push(
                  `RESULTADOS DE OTROS AGENTES DE LA RONDA ANTERIOR:\n${
                    effectiveCompact ? compactTextForBudget(peerSummary, 1500) : compactTextForBudget(peerSummary, 4500)
                  }`
                );
              }
              if (liveNotesText) {
                parts.push(`INTERVENCIONES EN VIVO DEL USUARIO:\n${liveNotesText}`);
              }
              return compactTextForBudget(parts.join('\n\n'), modelCharCap);
            };

            const selectedSkills = this.engineering
              ? this.engineering.skills.selectSkillsForTask({
                  instruction: `${input.instruction}\n${assignedTask}`,
                  role: agent.role,
                })
              : [];
            if (run.engineering && selectedSkills.length > 0) {
              const set = new Set(run.engineering.appliedSkillIds || []);
              for (const sk of selectedSkills) set.add(sk.id);
              run.engineering.appliedSkillIds = Array.from(set);
            }
            const skillsGuidance =
              selectedSkills.length > 0
                ? compactTextForBudget(
                    `SKILLS APLICABLES (${selectedSkills.map((s) => s.name).join(', ')}):\n${selectedSkills
                      .map((s) => `- ${s.name}: ${s.instructions}`)
                      .join('\n')}`,
                    3600
                  )
                : '';

            const sysPrompt = [
              `Eres el agente "${agent.name}" (rol: ${agent.role}) en MINATO ENGINEERING CORE.`,
              `Especialidad: ${effSpecialty}.`,
              agent.systemInstructions,
              roleStrictRules,
              skillsGuidance,
              writeProtocol,
              agentMemory ? `Tu memoria persistente:\n${agentMemory}` : '',
              'Responde en español con claridad técnica, estructura directa y sin relleno innecesario.',
            ]
              .filter(Boolean)
              .join('\n\n');

            execObj.status = 'working';
            execObj.progress = 25;
            this.executionHistory?.record({
              id: agentExecId,
              ownerUid,
              source: 'global_chat',
              runId,
              sessionId,
              taskId,
              agentId: agent.id,
              agentName: agent.name,
              operation: `global_chat_round_${roundNum}`,
              stage: 'agent_execution',
              projectPath: projectPath || undefined,
              componentOrFile: `agent:${agent.id}`,
              providerName: assignedProvider,
              modelId: assignedModel,
              initialProviderName: assignedProvider,
              initialModelId: assignedModel,
              status: 'running',
              durationMs: 0,
            });
            pushEvent({
              event: 'agent_status',
              runId,
              roundNumber: roundNum,
              agentId: agent.id,
              status: 'working',
              progress: 25,
              providerName: assignedProvider,
              modelId: assignedModel,
            });

            const allowFallback =
              coordinationMode === 'manual' ? Boolean(override?.allowFallback) : true;
            const chunks: string[] = [];
            const failedTargets = new Set<string>();

            const runAgentAttempt = async (
              compactMode: boolean,
              forceFallback = false,
              continuationPrefix = '',
              preferLargerContext = false
            ) => {
              let userContent = buildUserPrompt(compactMode);
              if (continuationPrefix.trim()) {
                userContent += `\n\nCONTINUACIÓN OBLIGATORIA (el intento anterior se interrumpió tras generar una respuesta parcial; NO repitas el bloque ya generado, continúa exactamente desde el corte hasta completar):\n--- AVANCE PARCIAL YA GENERADO ---\n${compactTextForBudget(continuationPrefix, 3500)}\n--- FIN DE AVANCE PARCIAL ---`;
              }
              const useVisionImages =
                inlineImages.length > 0 &&
                (assignment?.matchedCapabilities.includes('vision') ||
                  agent.role === 'designer' ||
                  agent.role === 'researcher');

              const attemptAbort = new AbortController();
              const onParentAbort = () => attemptAbort.abort(agentAbort.signal.reason);
              if (agentAbort.signal.aborted) {
                attemptAbort.abort(agentAbort.signal.reason);
              } else {
                agentAbort.signal.addEventListener('abort', onParentAbort, { once: true });
              }
              const attemptStartedAt = Date.now();
              const hardCapMs = Math.min(Math.max(attemptTimeoutMs * 2, 120_000), 210_000);
              const timeoutSecLabel = Math.round(attemptTimeoutMs / 1000);
              const scheduleTimeout = (budgetMs: number) => {
                if (activeTimeoutTimer) clearTimeout(activeTimeoutTimer);
                const remaining = hardCapMs - (Date.now() - attemptStartedAt);
                if (remaining <= 0) {
                  ctrl.timedOutAgents.add(agent.id);
                  attemptAbort.abort(
                    new Error(
                      `Tiempo de espera agotado (${Math.round(hardCapMs / 1000)}s límite total) sin respuesta completa del proveedor.`
                    )
                  );
                  return;
                }
                const delay = Math.min(budgetMs, remaining);
                activeTimeoutTimer = setTimeout(() => {
                  ctrl.timedOutAgents.add(agent.id);
                  attemptAbort.abort(
                    new Error(
                      `Tiempo de espera agotado (${timeoutSecLabel}s) sin respuesta completa del proveedor.`
                    )
                  );
                }, delay);
              };
              scheduleTimeout(attemptTimeoutMs);

              const budgetedAgentMsgs = compactMessagesForBudget(
                [
                  { role: 'system', content: sysPrompt },
                  {
                    role: 'user',
                    content: userContent,
                    ...(useVisionImages ? { images: inlineImages.slice(0, 3) } : {}),
                  },
                ],
                { providerName: assignedProvider, modelId: assignedModel },
                { level: compactMode || input.reducedContext ? 'compact' : 'normal' }
              );
              if (budgetedAgentMsgs.optimized) {
                pushEvent({
                  event: 'context_optimized',
                  runId,
                  agentId: agent.id,
                  estimatedTokensBefore: budgetedAgentMsgs.estimatedInputTokensBefore,
                  estimatedTokensAfter: budgetedAgentMsgs.estimatedInputTokensAfter,
                  maxInputTokens: budgetedAgentMsgs.maxInputTokens,
                  compactedComponents: budgetedAgentMsgs.compactedComponents,
                });
              }

              let orderedFallbacks = assignment?.fallbackCandidates
                ? [...assignment.fallbackCandidates]
                : undefined;
              if (orderedFallbacks && failedTargets.size > 0) {
                const healthyCandidates = orderedFallbacks.filter(
                  (c) => !failedTargets.has(`${c.providerName}::${c.modelId}`.toLowerCase())
                );
                if (healthyCandidates.length > 0) {
                  orderedFallbacks = healthyCandidates;
                }
              }
              if (preferLargerContext && orderedFallbacks && orderedFallbacks.length > 1) {
                orderedFallbacks.sort((a, b) => {
                  const ctxA = resolveModelContextSpec(a.providerName, a.modelId).effectiveRequestWindow;
                  const ctxB = resolveModelContextSpec(b.providerName, b.modelId).effectiveRequestWindow;
                  return ctxB - ctxA;
                });
              }
              const attemptProvider =
                forceFallback && orderedFallbacks && orderedFallbacks.length > 0
                  ? orderedFallbacks[0].providerName
                  : assignedProvider;
              const attemptModel =
                forceFallback && orderedFallbacks && orderedFallbacks.length > 0
                  ? orderedFallbacks[0].modelId
                  : assignedModel;

              const baseOutputBeforeAttempt = execObj.output;
              const needSep =
                Boolean(continuationPrefix.trim()) &&
                baseOutputBeforeAttempt.length > 0 &&
                !baseOutputBeforeAttempt.endsWith('\n');
              let attemptOutput = '';
              let checkedPrefixOverlap = !continuationPrefix.trim();

              try {
                for await (const ev of this.providers.askStream(
                  budgetedAgentMsgs.messages,
                  attemptProvider,
                  attemptAbort.signal,
                  {
                    modelOverride: attemptModel,
                    freeModeOnly,
                    allowPaid,
                    allowProviderFallback: allowFallback || forceFallback,
                    candidateOrder: orderedFallbacks,
                    ownerUid,
                    telemetry: {
                      runId,
                      agentId: agent.id,
                      agentName: agent.name,
                      taskType: `global_${agent.role}`,
                      role: agent.role,
                    },
                  }
                )) {
                  if (ev.event === 'start') {
                    execObj.providerName = ev.provider || execObj.providerName;
                    execObj.modelId = ev.model || execObj.modelId;
                  } else if (ev.event === 'context_optimized') {
                    pushEvent({
                      event: 'context_optimized',
                      runId,
                      agentId: agent.id,
                      estimatedTokensBefore: ev.estimatedTokensBefore,
                      estimatedTokensAfter: ev.estimatedTokensAfter,
                      maxInputTokens: ev.maxInputTokens,
                      compactedComponents: ev.compactedComponents,
                      retryPass: ev.retryPass,
                    });
                  } else if (ev.event === 'key_rotated') {
                    scheduleTimeout(attemptTimeoutMs);
                    agentKeyRotations += 1;
                    agentRetries += 1;
                    if (!agentOriginalError) {
                      agentOriginalError = `Rotación automática de API Key en ${ev.provider || execObj.providerName} (respaldo #${ev.backupIndex})`;
                      agentOriginalErrorCategory = 'rate_limit';
                    }
                    pushEvent({
                      event: 'agent_status',
                      runId,
                      roundNumber: roundNum,
                      agentId: agent.id,
                      status: execObj.status,
                      progress: execObj.progress,
                      providerName: ev.provider || execObj.providerName,
                      modelId: ev.model || execObj.modelId,
                      error: `Rotación de clave en ${ev.provider || execObj.providerName} → ${ev.newKeyPreview || 'respaldo'}`,
                    });
                  } else if (ev.event === 'provider_fallback') {
                    scheduleTimeout(attemptTimeoutMs);
                    agentRetries += 1;
                    if (!agentOriginalError) {
                      agentOriginalError = ev.reason;
                      agentOriginalErrorCategory = ev.errorCategory;
                    }
                    agentSwitches.push({
                      timestamp: new Date().toISOString(),
                      fromProvider: ev.fromProvider,
                      fromModel: ev.fromModel,
                      toProvider: ev.toProvider,
                      toModel: ev.toModel,
                      reason: ev.reason,
                      errorCategory: ev.errorCategory,
                    });
                    const rec: RecoveryEvent = {
                      id: `rec-${crypto.randomUUID().slice(0, 8)}`,
                      timestamp: new Date().toISOString(),
                      agentId: agent.id,
                      agentName: agent.name,
                      fromProvider: ev.fromProvider,
                      fromModel: ev.fromModel,
                      toProvider: ev.toProvider,
                      toModel: ev.toModel,
                      errorCategory: ev.errorCategory,
                      reason: redactSecrets(ev.reason),
                      attempt: ev.attempt,
                    };
                    execObj.recoveryEvents!.push(rec);
                    run.recoveryLog!.push(rec);
                    const errRec = chronometer.recordError({
                      agentId: agent.id,
                      agentName: agent.name,
                      relatedTask: assignedTask.slice(0, 100),
                      errorType: ev.errorCategory,
                      originalMessage: ev.reason,
                      attempts: ev.attempt,
                    });
                    activeErrorId = errRec.errorId;
                    pushEvent({
                      event: 'error_recorded',
                      runId,
                      errorRecord: errRec,
                    });
                    pushEvent({
                      event: 'recovery_event',
                      runId,
                      roundNumber: roundNum,
                      agentId: agent.id,
                      recovery: rec,
                    });
                    this.executionHistory?.record({
                      id: agentExecId,
                      ownerUid,
                      source: 'global_chat',
                      runId,
                      sessionId,
                      taskId,
                      agentId: agent.id,
                      agentName: agent.name,
                      operation: `global_chat_round_${roundNum}`,
                      stage: 'provider_fallback',
                      projectPath: projectPath || undefined,
                      componentOrFile: `agent:${agent.id}`,
                      providerName: ev.toProvider || execObj.providerName,
                      modelId: ev.toModel || execObj.modelId,
                      initialProviderName: assignedProvider,
                      initialModelId: assignedModel,
                      status: 'recovering',
                      durationMs: Math.max(0, Date.now() - attemptStartedAt),
                      retries: agentRetries,
                      keyRotations: agentKeyRotations,
                      providerSwitches: agentSwitches,
                      originalError: agentOriginalError,
                      originalErrorCategory: agentOriginalErrorCategory,
                    });
                  } else if (ev.event === 'chunk' && ev.delta) {
                    scheduleTimeout(Math.min(attemptTimeoutMs, 75_000));
                    let chunkDelta = ev.delta;
                    if (!checkedPrefixOverlap && attemptOutput.length + chunkDelta.length >= 24) {
                      checkedPrefixOverlap = true;
                      const tail = baseOutputBeforeAttempt.slice(-120).trim();
                      const combinedStart = `${attemptOutput}${chunkDelta}`;
                      if (tail.length >= 24 && combinedStart.startsWith(tail)) {
                        const trimmed = combinedStart.slice(tail.length);
                        attemptOutput = '';
                        chunkDelta = trimmed;
                      }
                    }
                    if (chunkDelta) {
                      const emitDelta =
                        chunks.length > 0 && attemptChunksIsFirstOfAttempt(attemptOutput, needSep)
                          ? `\n${chunkDelta}`
                          : chunkDelta;
                      chunks.push(emitDelta);
                      attemptOutput += chunkDelta;
                      execObj.output = baseOutputBeforeAttempt
                        ? `${baseOutputBeforeAttempt}${needSep && !attemptOutput.startsWith('\n') ? '\n' : ''}${attemptOutput}`
                        : attemptOutput;
                      execObj.providerName = ev.provider || execObj.providerName;
                      execObj.modelId = ev.model || assignedModel;
                      execObj.progress = Math.min(92, 25 + Math.floor(chunks.length / 2));
                      pushEvent({
                        event: 'agent_delta',
                        runId,
                        roundNumber: roundNum,
                        agentId: agent.id,
                        delta: emitDelta,
                      });
                    }
                  } else if (ev.event === 'done') {
                    const resolvedAttempt = ev.response || attemptOutput;
                    if (baseOutputBeforeAttempt && resolvedAttempt) {
                      const tail = baseOutputBeforeAttempt.slice(-120).trim();
                      const deduped =
                        tail.length >= 24 && resolvedAttempt.startsWith(tail)
                          ? resolvedAttempt.slice(tail.length)
                          : resolvedAttempt;
                      const joiner =
                        !baseOutputBeforeAttempt.endsWith('\n') && !deduped.startsWith('\n')
                          ? '\n'
                          : '';
                      execObj.output = `${baseOutputBeforeAttempt}${joiner}${deduped}`;
                    } else {
                      execObj.output = resolvedAttempt || baseOutputBeforeAttempt || execObj.output;
                    }
                    execObj.providerName = ev.provider || execObj.providerName;
                    execObj.modelId = ev.model || execObj.modelId;
                    if (ev.usage) {
                      execObj.usage = ev.usage;
                      runUsageList.push(ev.usage);
                    }
                  }
                }
              } finally {
                if (activeTimeoutTimer) clearTimeout(activeTimeoutTimer);
                agentAbort.signal.removeEventListener('abort', onParentAbort);
              }
            };

            const attemptChunksIsFirstOfAttempt = (currentAttemptOut: string, needsJoiner: boolean) =>
              needsJoiner && currentAttemptOut.length === 0;

            const modelTask = chronometer.startTask({
              agentId: agent.id,
              agentName: agent.name,
              round: roundNum,
              name: `Llamada a modelo (${assignedProvider}/${assignedModel})`,
              category: 'model',
            });
            try {
              await runAgentAttempt(false, false);
              chronometer.finishTask(modelTask.id, 'completed');
              pushEvent({ event: 'task_timing', runId, task: { ...modelTask } });
              if (activeErrorId) {
                const resolvedErr = chronometer.updateErrorResolution(
                  activeErrorId,
                  'RESUELTO',
                  execObj.recoveryEvents?.length || 1
                );
                if (resolvedErr) {
                  pushEvent({ event: 'error_resolved', runId, errorRecord: resolvedErr });
                }
                activeErrorId = null;
              }
            } catch (firstErr: unknown) {
              chronometer.finishTask(modelTask.id, 'failed');
              pushEvent({ event: 'task_timing', runId, task: { ...modelTask } });
              const firstMsg =
                firstErr instanceof Error ? firstErr.message : String(firstErr);
              const firstCategory = classifyAiError(firstMsg);
              const userStopped =
                ctrl.userCancelledRun ||
                ctrl.userCancelledAgents.has(agent.id) ||
                agentAbort.signal.aborted;
              const wasTimeout = ctrl.timedOutAgents.has(agent.id) || firstCategory === 'timeout';
              const normalizedFirstMsg =
                wasTimeout && /cancelada por el usuario/i.test(firstMsg)
                  ? `Tiempo de espera agotado (${settings.defaultAgentTimeoutSec}s) sin respuesta completa del proveedor.`
                  : firstMsg;
              if (
                wasTimeout ||
                firstCategory === 'rate_limit' ||
                firstCategory === 'model_unavailable' ||
                firstCategory === 'connection_error' ||
                firstCategory === 'empty_or_malformed'
              ) {
                failedTargets.add(`${execObj.providerName}::${execObj.modelId}`.toLowerCase());
              }
              const hasPartialOutput = chunks.length > 0 && execObj.output.trim().length > 0;
              const shouldRetryCompactOrSwitch =
                !userStopped &&
                (hasPartialOutput ||
                  isPayloadOrRateLimitError(normalizedFirstMsg) ||
                  firstCategory === 'context_too_large' ||
                  firstCategory === 'connection_error' ||
                  firstCategory === 'rate_limit' ||
                  firstCategory === 'model_unavailable' ||
                  firstCategory === 'quota_exhausted' ||
                  wasTimeout ||
                  firstCategory === 'empty_or_malformed') &&
                (allowFallback ||
                  firstCategory === 'context_too_large' ||
                  isPayloadOrRateLimitError(normalizedFirstMsg));

              if (shouldRetryCompactOrSwitch) {
                agentRetries += 1;
                if (!agentOriginalError) {
                  agentOriginalError = normalizedFirstMsg;
                  agentOriginalErrorCategory = wasTimeout ? 'timeout' : firstCategory;
                }
                transitionStage(
                  'fixing',
                  hasPartialOutput
                    ? `Continuando respuesta parcial en ${agent.name} (${wasTimeout ? 'timeout' : firstCategory}).`
                    : `Recuperando error en ${agent.name} (${wasTimeout ? 'timeout' : firstCategory}).`
                );
                if (!activeErrorId) {
                  const errRec = chronometer.recordError({
                    agentId: agent.id,
                    agentName: agent.name,
                    relatedTask: assignedTask.slice(0, 100),
                    errorType: wasTimeout ? 'timeout' : firstCategory,
                    originalMessage: normalizedFirstMsg,
                    attempts: 1,
                  });
                  activeErrorId = errRec.errorId;
                  pushEvent({ event: 'error_recorded', runId, errorRecord: errRec });
                }

                execObj.status = 'repairing';
                execObj.progress = Math.max(42, execObj.progress);
                pushEvent({
                  event: 'agent_status',
                  runId,
                  roundNumber: roundNum,
                  agentId: agent.id,
                  status: 'repairing',
                  progress: execObj.progress,
                  providerName: execObj.providerName,
                  modelId: execObj.modelId,
                  error: hasPartialOutput
                    ? `Stream interrumpido (${wasTimeout ? 'timeout' : firstCategory}); continuando desde avance parcial...`
                    : `Reintentando automáticamente (${wasTimeout ? 'timeout' : firstCategory})...`,
                });
                if (this.supervisor) {
                  const retryObs = this.supervisor.observeIncident({
                    ownerUid: input.ownerUid?.trim() || 'system',
                    agentName: agent.name,
                    providerName: execObj.providerName,
                    modelId: execObj.modelId,
                    operation: `global_chat_round_${roundNum}_attempt_1`,
                    componentOrFile: `agent:${agent.id}`,
                    rawError: normalizedFirstMsg,
                    timeoutTriggered: wasTimeout,
                    runId,
                    taskId,
                    sessionId,
                    retryCount: 1,
                    resolved: false,
                  });
                  pushEvent({
                    event: 'supervisor_event',
                    runId,
                    incident: retryObs.record,
                    message: `${agent.name}: recuperando ante ${retryObs.diagnosis.errorType} (${hasPartialOutput ? 'continuación parcial' : 'compactación/fallback'}).`,
                  });
                }
                const retryTask = chronometer.startTask({
                  agentId: agent.id,
                  agentName: agent.name,
                  round: roundNum,
                  stageId: 'fixing',
                  name: hasPartialOutput
                    ? `Continuación tras corte (${wasTimeout ? 'timeout' : firstCategory})`
                    : `Reintento y recuperación (${wasTimeout ? 'timeout' : firstCategory})`,
                  category: 'retry',
                });
                const delayMs = process.env.NODE_ENV === 'test' ? 20 : 450;
                await new Promise((r) => setTimeout(r, delayMs));
                ctrl.timedOutAgents.delete(agent.id);
                try {
                  await runAgentAttempt(
                    true,
                    allowFallback,
                    hasPartialOutput ? execObj.output : '',
                    firstCategory === 'context_too_large'
                  );
                  chronometer.finishTask(retryTask.id, 'completed');
                  pushEvent({ event: 'task_timing', runId, task: { ...retryTask } });
                  if (activeErrorId) {
                    const resolvedErr = chronometer.updateErrorResolution(activeErrorId, 'RESUELTO', 2);
                    if (resolvedErr) {
                      pushEvent({ event: 'error_resolved', runId, errorRecord: resolvedErr });
                    }
                    activeErrorId = null;
                  }
                } catch (retryErr: unknown) {
                  chronometer.finishTask(retryTask.id, 'failed');
                  pushEvent({ event: 'task_timing', runId, task: { ...retryTask } });
                  if (activeErrorId) {
                    const failedErr = chronometer.updateErrorResolution(activeErrorId, 'FALLIDO', 2);
                    if (failedErr) {
                      pushEvent({ event: 'error_resolved', runId, errorRecord: failedErr });
                    }
                    activeErrorId = null;
                  }
                  throw retryErr;
                }
              } else {
                throw firstErr;
              }
            }

            // Apply authorized workspace file/memory actions if emitted
            const writeTask = chronometer.startTask({
              agentId: agent.id,
              agentName: agent.name,
              round: roundNum,
              name: 'Aplicación de cambios en workspace',
              category: 'write',
            });
            let applied = await this.applyWorkspaceActionsForAgentLocked(
              agent,
              execObj.output,
              projectPath,
              allowWorkspaceWrite,
              override,
              ownerUid
            );

            // Automatic anti-truncation continuation when generated files are incomplete
            if (
              allowWorkspaceWrite &&
              applied.incompleteFiles.length > 0 &&
              !ctrl.userCancelledRun &&
              !masterAbort.signal.aborted
            ) {
              for (const targetInc of applied.incompleteFiles.slice(0, 4)) {
                if (ctrl.userCancelledRun || masterAbort.signal.aborted) break;
                const contPrompt = buildContinuationPrompt(targetInc.report);
                let contOutput = '';
                try {
                  for await (const cev of this.providers.askStream(
                    [
                      { role: 'system', content: sysPrompt },
                      { role: 'user', content: contPrompt },
                    ],
                    execObj.providerName || assignedProvider,
                    agentAbort.signal,
                    {
                      modelOverride: execObj.modelId || assignedModel,
                      freeModeOnly,
                      allowPaid,
                      allowProviderFallback: allowFallback,
                      ownerUid,
                      telemetry: {
                        runId,
                        agentId: agent.id,
                        agentName: agent.name,
                        taskType: 'anti_truncation_continuation',
                        role: agent.role,
                      },
                    }
                  )) {
                    if (cev.event === 'chunk' && cev.delta) contOutput += cev.delta;
                    else if (cev.event === 'done' && cev.response) contOutput = cev.response;
                  }
                  const extractedCont = extractMinatoActions(contOutput, true);
                  const matchedFile = extractedCont?.files.find(
                    (f) => f.path === targetInc.path
                  );
                  if (matchedFile) {
                    const merged = mergeContinuedContent(
                      targetInc.content,
                      matchedFile.content
                    );
                    const mergedBlock = `\`\`\`minato-actions\n${JSON.stringify({
                      files: [{ path: targetInc.path, action: 'modify', content: merged }],
                    })}\n\`\`\``;
                    const reApplied = await this.applyWorkspaceActionsForAgentLocked(
                      agent,
                      mergedBlock,
                      projectPath,
                      allowWorkspaceWrite,
                      override,
                      ownerUid
                    );
                    applied = {
                      touched: Array.from(new Set([...applied.touched, ...reApplied.touched])),
                      logs: [...applied.logs, ...reApplied.logs],
                      incompleteFiles: applied.incompleteFiles.filter(
                        (item) =>
                          item.path !== targetInc.path ||
                          reApplied.incompleteFiles.some((ri) => ri.path === item.path)
                      ),
                    };
                    execObj.output += `\n\n[Continuación anti-truncamiento aplicada a ${targetInc.path}]`;
                  }
                } catch {
                  // Keep initial incomplete log if continuation call fails
                }
              }
            }

            chronometer.finishTask(
              writeTask.id,
              applied.logs.some((l) => l.status === 'error') ? 'failed' : 'completed',
              { detail: `${applied.touched.length} archivo(s)` }
            );
            for (const log of applied.logs) {
              execObj.toolLogs!.push(log);
              pushEvent({
                event: 'agent_tool',
                runId,
                roundNumber: roundNum,
                agentId: agent.id,
                log,
              });
            }
            if (applied.touched.length > 0) {
              inspectionCache.invalidate();
              execObj.touchedFiles!.push(...applied.touched);
              for (const f of applied.touched) {
                if (!run.touchedFiles!.includes(f)) run.touchedFiles!.push(f);
                if (this.engineering && buildManifest && projectPath) {
                  try {
                    const tMod = performance.now();
                    const fileContent = this.workspace.readFile(f, projectPath, ownerUid);
                    const tracked = this.engineering.incrementalBuilder.recordModuleResult(
                      buildManifest,
                      f,
                      fileContent
                    );
                    buildManifest = tracked.manifest;
                    const modDur = Math.round(performance.now() - tMod);
                    this.engineering.capabilities.recordUsage(
                      'incremental_module_builder',
                      tracked.report.complete,
                      modDur
                    );
                    this.engineering.capabilities.recordUsage(
                      'truncation_detector',
                      tracked.report.complete,
                      modDur
                    );
                    usedCapabilityIds.add('incremental_module_builder');
                    usedCapabilityIds.add('truncation_detector');
                  } catch {
                    // ignore non-readable touched file
                  }
                }
              }
            }

            execObj.status = 'completed';
            execObj.progress = 100;
            const agentDoneTiming = chronometer.finishAgentExecution({
              agentId: agent.id,
              round: roundNum,
              status: 'completed',
            });
            execObj.finishedAt = agentDoneTiming?.finishedAt || new Date().toISOString();
            execObj.durationMs = agentDoneTiming?.durationMs ?? 0;
            execObj.waitMs = agentDoneTiming?.waitMs ?? execObj.waitMs ?? 0;
            execObj.processingMs = agentDoneTiming?.processingMs ?? execObj.durationMs;
            execObj.modelCallMs = agentDoneTiming?.modelCallMs ?? 0;
            execObj.retryMs = agentDoneTiming?.retryMs ?? 0;
            execObj.toolchainMs = agentDoneTiming?.toolchainMs ?? 0;

            const budgetStatus = checkAgentBudgetExceeded(
              agent,
              execObj.usage?.totalTokens || 0,
              execObj.durationMs
            );
            if (budgetStatus.exceeded && budgetStatus.reason) {
              execObj.toolLogs?.push({
                id: `tool-${crypto.randomUUID().slice(0, 8)}`,
                timestamp: new Date().toISOString(),
                agentId: agent.id,
                agentName: agent.name,
                tool: 'budget_guard',
                status: 'blocked',
                summary: budgetStatus.reason,
              });
            }
            this.studioStore.recordAgentExecutionMetric(agent.id, {
              ok: true,
              durationMs: execObj.durationMs,
              tokensUsed: execObj.usage?.totalTokens || 0,
              taskSummary: assignedTask,
            });
            this.messageBus.publish({
              runId,
              round: roundNum,
              fromAgentId: agent.id,
              fromAgentName: agent.name,
              toAgentId: 'broadcast',
              type: agent.role === 'auditor' ? 'critique' : 'proposal',
              summary: compactTextForBudget(execObj.output, 350),
              referencedFiles: [...(execObj.touchedFiles || [])],
            });
            if (this.engineering) {
              this.engineering.bus.publish({
                runId,
                ownerUid,
                taskId,
                round: roundNum,
                phase: run.engineering?.currentPhase,
                fromAgentId: agent.id,
                fromAgentName: agent.name,
                fromRole: agent.role,
                toAgentId: 'all',
                type: agent.role === 'auditor' ? 'critique' : 'proposal',
                content: execObj.output,
                summary: compactTextForBudget(execObj.output, 320),
                references: (execObj.touchedFiles || []).map((f) => ({
                  kind: 'file',
                  target: f,
                })),
                evidence: (execObj.toolLogs || []).map((t) => `${t.tool}: ${t.summary}`).slice(0, 4),
              });
            }
            if (this.supervisor && (execObj.recoveryEvents?.length || 0) > 0) {
              this.supervisor.logInfo({
                agentName: agent.name,
                providerName: execObj.providerName,
                modelId: execObj.modelId,
                operation: `global_chat_round_${roundNum}_recovered`,
                componentOrFile: `agent:${agent.id}`,
                message: `${agent.name} completó tras recuperación automática (${execObj.recoveryEvents!.length} salto(s)).`,
                durationMs: execObj.durationMs,
                runId,
                taskId,
                sessionId,
              });
            }
            pushEvent({
              event: 'agent_status',
              runId,
              roundNumber: roundNum,
              agentId: agent.id,
              agentName: agent.name,
              role: agent.role,
              specializedRole: agent.specializedRole,
              specialty: effSpecialty,
              waveIndex,
              dependsOnAgentIds: dependencyMap[agent.id] || [],
              selectionReason: memberPlan?.reason,
              dynamicallyAdded: memberPlan?.dynamicallyAdded,
              status: 'completed',
              progress: 100,
              providerName: execObj.providerName,
              modelId: execObj.modelId,
            });
            pushEvent({
              event: 'agent_done',
              runId,
              roundNumber: roundNum,
              execution: { ...execObj },
            });
            const hadRecovery =
              Boolean(agentOriginalError) ||
              agentRetries > 0 ||
              agentKeyRotations > 0 ||
              agentSwitches.length > 0 ||
              (execObj.recoveryEvents?.length || 0) > 0;
            this.executionHistory?.record({
              id: agentExecId,
              ownerUid,
              source: 'global_chat',
              runId,
              sessionId,
              taskId,
              agentId: agent.id,
              agentName: agent.name,
              operation: `global_chat_round_${roundNum}`,
              stage: 'agent_completed',
              projectPath: projectPath || undefined,
              componentOrFile: execObj.touchedFiles?.[0] || `agent:${agent.id}`,
              providerName: execObj.providerName,
              modelId: execObj.modelId,
              initialProviderName: assignedProvider,
              initialModelId: assignedModel,
              status: hadRecovery ? 'recovered' : 'success',
              recovered: hadRecovery,
              durationMs: execObj.durationMs ?? 0,
              retries: agentRetries,
              keyRotations: agentKeyRotations,
              providerSwitches: agentSwitches,
              originalError: agentOriginalError,
              originalErrorCategory: agentOriginalErrorCategory,
            });
          } catch (err: unknown) {
            const isUserCancelled =
              ctrl.userCancelledRun || ctrl.userCancelledAgents.has(agent.id);
            const isTimedOut = ctrl.timedOutAgents.has(agent.id);
            const isInternalAbort =
              !isUserCancelled &&
              !isTimedOut &&
              (agentAbort.signal.aborted || masterAbort.signal.aborted);
            const errMsg = err instanceof Error ? err.message : String(err);
            const category: AiErrorCategory = isUserCancelled
              ? 'user_cancelled'
              : isTimedOut
                ? 'timeout'
                : isInternalAbort
                  ? 'internal_abort'
                  : classifyAiError(errMsg);
            execObj.status = isUserCancelled || isInternalAbort ? 'cancelled' : 'error';
            execObj.progress = 100;
            const errAgentTiming = chronometer.finishAgentExecution({
              agentId: agent.id,
              round: roundNum,
              status: execObj.status,
            });
            execObj.finishedAt = errAgentTiming?.finishedAt || new Date().toISOString();
            execObj.durationMs = errAgentTiming?.durationMs ?? 0;
            execObj.waitMs = errAgentTiming?.waitMs ?? execObj.waitMs ?? 0;
            execObj.processingMs = errAgentTiming?.processingMs ?? execObj.durationMs;
            execObj.modelCallMs = errAgentTiming?.modelCallMs ?? 0;
            execObj.retryMs = errAgentTiming?.retryMs ?? 0;
            execObj.toolchainMs = errAgentTiming?.toolchainMs ?? 0;
            execObj.errorCategory = category;
            execObj.error = isUserCancelled
              ? 'Cancelado manualmente por el usuario.'
              : isTimedOut
                ? `Tiempo de espera agotado (${settings.defaultAgentTimeoutSec}s) sin respuesta completa del proveedor.`
                : isInternalAbort
                  ? 'Canal interrumpido internamente antes de completar.'
                  : coordinationMode === 'manual' && !override?.allowFallback
                    ? `[Modo Manual · ${category}] ${redactSecrets(errMsg)}`
                    : redactSecrets(errMsg);

            if (!activeErrorId) {
              const recErr = chronometer.recordError({
                agentId: agent.id,
                agentName: agent.name,
                relatedTask: assignedTask.slice(0, 100),
                errorType: category,
                originalMessage: execObj.error,
                attempts: 1,
              });
              const resolvedFail = chronometer.updateErrorResolution(recErr.errorId, 'FALLIDO', 1);
              pushEvent({
                event: 'error_recorded',
                runId,
                errorRecord: resolvedFail || recErr,
              });
            } else {
              const resolvedFail = chronometer.updateErrorResolution(activeErrorId, 'FALLIDO');
              if (resolvedFail) {
                pushEvent({ event: 'error_resolved', runId, errorRecord: resolvedFail });
              }
            }

            if (this.supervisor) {
              const obs = this.supervisor.observeIncident({
                ownerUid: input.ownerUid?.trim() || 'system',
                agentName: agent.name,
                providerName: execObj.providerName,
                modelId: execObj.modelId,
                operation: `global_chat_round_${roundNum}`,
                componentOrFile: `agent:${agent.id}`,
                rawError: execObj.error,
                durationMs: execObj.durationMs,
                runId,
                taskId,
                sessionId,
                cancelledByUser: isUserCancelled,
                timeoutTriggered: isTimedOut,
                internalAbort: isInternalAbort,
              });
              pushEvent({
                event: 'supervisor_event',
                runId,
                incident: obs.record,
                message: `${agent.name}: ${obs.diagnosis.probableCause}`,
              });
            }

            pushEvent({
              event: 'agent_status',
              runId,
              roundNumber: roundNum,
              agentId: agent.id,
              agentName: agent.name,
              role: agent.role,
              specializedRole: agent.specializedRole,
              specialty: effSpecialty,
              waveIndex,
              dependsOnAgentIds: dependencyMap[agent.id] || [],
              status: execObj.status,
              progress: 100,
              providerName: execObj.providerName,
              modelId: execObj.modelId,
              error: execObj.error,
            });
            pushEvent({
              event: 'agent_done',
              runId,
              roundNumber: roundNum,
              execution: { ...execObj },
            });
            this.executionHistory?.record({
              id: agentExecId,
              ownerUid,
              source: 'global_chat',
              runId,
              sessionId,
              taskId,
              agentId: agent.id,
              agentName: agent.name,
              operation: `global_chat_round_${roundNum}`,
              stage: 'agent_execution',
              projectPath: projectPath || undefined,
              componentOrFile: execObj.touchedFiles?.[0] || `agent:${agent.id}`,
              providerName: execObj.providerName,
              modelId: execObj.modelId,
              initialProviderName: assignedProvider,
              initialModelId: assignedModel,
              status: execObj.status === 'cancelled' ? 'cancelled' : 'failed',
              durationMs: execObj.durationMs ?? 0,
              retries: agentRetries,
              keyRotations: agentKeyRotations,
              providerSwitches: agentSwitches,
              originalError: agentOriginalError || execObj.error,
              originalErrorCategory: agentOriginalErrorCategory || category,
              finalError: execObj.error,
            });
          } finally {
            if (activeTimeoutTimer) clearTimeout(activeTimeoutTimer);
            masterAbort.signal.removeEventListener('abort', onMasterAbort);
            ctrl.agentAborts.delete(agent.id);
          }
        };

        for (const w of waveQueue) {
          for (const agId of w.agentIds) {
            const wAgent = selectedAgents.find((a) => a.id === agId);
            if (!wAgent) continue;
            const deps = dependencyMap[wAgent.id] || [];
            if (w.waveIndex > 0 || deps.length > 0) {
              const waitId = chronometer.startWait({
                agentId: wAgent.id,
                agentName: wAgent.name,
                round: roundNum,
                waitingOnAgentIds: deps,
                reason: deps.length > 0
                  ? `Esperando resultados previos (${deps.length} dependencia(s))`
                  : `Cola en ola #${w.waveIndex + 1}`,
                necessary: deps.length > 0,
              });
              activeWaitByAgent.set(wAgent.id, waitId);
            }
            if (w.waveIndex === 0) continue;
            const assignment = assignmentByAgent.get(wAgent.id);
            const mPlan = memberPlanById.get(wAgent.id);
            yield {
              event: 'agent_status',
              runId,
              roundNumber: roundNum,
              agentId: wAgent.id,
              agentName: wAgent.name,
              role: wAgent.role,
              specializedRole: wAgent.specializedRole,
              specialty: wAgent.specialty,
              waveIndex: w.waveIndex,
              dependsOnAgentIds: deps,
              selectionReason: mPlan?.reason,
              status: 'waiting',
              progress: 5,
              providerName: assignment?.providerName || orchestratorTarget.provider,
              modelId: assignment?.modelId || '-',
              task: taskAssignments[wAgent.id],
              routingReason: assignment?.reason,
            };
          }
        }

        let finished = false;
        const activeAgentIds = new Set(selectedAgents.map((a) => a.id));
        const retiredIds = new Set<string>();

        const runnerPromise = (async () => {
          try {
            // True dependency-aware DAG scheduler: dispatches any agent the exact millisecond its dependsOnAgentIds finish
            // (eliminates artificial wave-barrier stalls while preserving wave-level mid-run adaptation checkpoints).
            const nodeMap = new Map<string, { agent: AgentProfile; waveIndex: number }>();
            for (const w of waveQueue) {
              for (const agId of w.agentIds) {
                const ag = selectedAgents.find((a) => a.id === agId);
                if (!ag) continue;
                if (
                  roundNum > 1 &&
                  input.mode === 'rounds' &&
                  ['learning_agent', 'evaluation_agent', 'model_routing_specialist'].includes(
                    String(ag.specializedRole || '')
                  )
                ) {
                  continue;
                }
                nodeMap.set(ag.id, { agent: ag, waveIndex: w.waveIndex });
              }
            }

            const dispatchedIds = new Set<string>();
            const terminalIds = new Set<string>();
            const adaptedWaves = new Set<number>();
            const inFlight = new Set<Promise<void>>();
            const concurrencyLimit = isKeylessPollinationsOnly
              ? 1
              : Math.max(1, settings.defaultMaxConcurrentAgents);

            const evaluateAdaptationForCompletedWaves = () => {
              if (
                roundNum !== 1 ||
                coordinationMode !== 'auto' ||
                selectionScope !== 'catalog' ||
                masterAbort.signal.aborted
              ) {
                return;
              }
              for (const w of waveQueue) {
                if (adaptedWaves.has(w.waveIndex)) continue;
                const activeInWave = w.agentIds.filter(
                  (id) => !retiredIds.has(id) && nodeMap.has(id)
                );
                if (activeInWave.length === 0 || !activeInWave.every((id) => terminalIds.has(id))) {
                  continue;
                }
                adaptedWaves.add(w.waveIndex);

                const pendingAgents = Array.from(nodeMap.values())
                  .filter((n) => !dispatchedIds.has(n.agent.id) && !retiredIds.has(n.agent.id))
                  .map((n) => n.agent);
                const completedNow = Array.from(executions.values()).filter(
                  (e) => e.status === 'completed' || e.status === 'error'
                );
                const interimContradictions = this.detectRoundContradictions(
                  completedNow,
                  roundAuditorErrors
                );
                const adaptation = evaluateMidRunAdaptation({
                  allAgents: this.studioStore.listAgents(ownerUid),
                  activeAgentIds,
                  completedExecutions: completedNow,
                  pendingAgents,
                  liveNotes: run.liveNotes,
                  roundNumber: roundNum,
                  currentWaveIndex: w.waveIndex,
                  hadAuditorErrors: roundAuditorErrors,
                  contradictions: interimContradictions,
                  allowWorkspaceWrite,
                });

                for (const ret of adaptation.retireAgentIds) {
                  if (dispatchedIds.has(ret.agentId) || retiredIds.has(ret.agentId)) continue;
                  retiredIds.add(ret.agentId);
                  terminalIds.add(ret.agentId);
                  const wId = activeWaitByAgent.get(ret.agentId);
                  if (wId) {
                    chronometer.releaseWait(wId);
                    activeWaitByAgent.delete(ret.agentId);
                  }
                  const ag = nodeMap.get(ret.agentId)?.agent;
                  if (ag) {
                    const retiredExec: GlobalAgentExecution = {
                      agentId: ag.id,
                      agentName: ag.name,
                      role: ag.role,
                      specializedRole: ag.specializedRole,
                      domain: ag.domain,
                      specialty: ag.specialty,
                      providerName:
                        assignmentByAgent.get(ag.id)?.providerName ||
                        orchestratorTarget.provider,
                      modelId: assignmentByAgent.get(ag.id)?.modelId || '-',
                      status: 'cancelled',
                      task: taskAssignments[ag.id] || '',
                      round: roundNum,
                      waveIndex: w.waveIndex + 1,
                      progress: 100,
                      output: '',
                      error: ret.reason,
                      retired: true,
                      selectionReason: ret.reason,
                    };
                    executions.set(ag.id, retiredExec);
                    pushEvent({
                      event: 'agent_done',
                      runId,
                      roundNumber: roundNum,
                      execution: retiredExec,
                    });
                  }
                }

                if (adaptation.recruit.length > 0 && !isKeylessPollinationsOnly) {
                  transitionStage('fixing', 'Adaptación dinámica: reclutando especialistas para validación/reparación.');
                  const newlyRecruitedAgents = adaptation.recruit.map((r) => r.agent);
                  const newAssignments = this.smartRouter.assignModelsForRun({
                    agents: newlyRecruitedAgents,
                    coordinationMode,
                    instruction: input.instruction,
                    estimatedContextChars:
                      sharedContextText.length + input.instruction.length + 2500,
                    hasImages: inlineImages.length > 0,
                    freeModeOnly,
                    allowPaid,
                    fallbackProvider: orchestratorTarget.provider,
                    manualOverrides: input.manualOverrides,
                    routingProfile,
                    ownerUid,
                  });
                  for (const na of newAssignments) {
                    assignmentByAgent.set(na.agentId, na);
                    routingAssignments.push(na);
                  }
                  const targetWaveIdx = w.waveIndex + 1;
                  let targetWave = waveQueue.find((wq) => wq.waveIndex === targetWaveIdx);
                  if (!targetWave) {
                    targetWave = {
                      waveIndex: targetWaveIdx,
                      focus:
                        'Adaptación dinámica en vivo (reparación / seguridad / especialistas emergentes)',
                      agentIds: [],
                    };
                    waveQueue.push(targetWave);
                  }
                  const priorCompletedIds = completedNow
                    .filter((e) => e.status === 'completed')
                    .map((e) => e.agentId)
                    .slice(0, 6);

                  for (const item of adaptation.recruit) {
                    const newAg = item.agent;
                    activeAgentIds.add(newAg.id);
                    selectedAgents.push(newAg);
                    ctrl.maxCalls += 2;
                    taskAssignments[newAg.id] =
                      `[Reclutamiento dinámico en ejecución] ${item.reason} Enfócate en diagnosticar, validar o aportar desde tu especialidad (${newAg.specialty}) para: ${input.instruction}`;
                    dependencyMap[newAg.id] = priorCompletedIds;
                    memberPlanById.set(newAg.id, {
                      agentId: newAg.id,
                      agentName: newAg.name,
                      role: newAg.role,
                      specializedRole: newAg.specializedRole,
                      domain: newAg.domain,
                      specialty: newAg.specialty,
                      score: 95,
                      matchedCapabilities: [String(newAg.specializedRole || newAg.role)],
                      reason: item.reason,
                      waveIndex: targetWaveIdx,
                      dependsOnAgentIds: priorCompletedIds,
                      responsibility: taskAssignments[newAg.id],
                      dynamicallyAdded: true,
                    });
                    targetWave.agentIds.push(newAg.id);
                    nodeMap.set(newAg.id, { agent: newAg, waveIndex: targetWaveIdx });
                    const na = assignmentByAgent.get(newAg.id);
                    pushEvent({
                      event: 'agent_status',
                      runId,
                      roundNumber: roundNum,
                      agentId: newAg.id,
                      agentName: newAg.name,
                      role: newAg.role,
                      specializedRole: newAg.specializedRole,
                      specialty: newAg.specialty,
                      waveIndex: targetWaveIdx,
                      dependsOnAgentIds: priorCompletedIds,
                      dynamicallyAdded: true,
                      selectionReason: item.reason,
                      status: 'waiting',
                      progress: 5,
                      providerName: na?.providerName || orchestratorTarget.provider,
                      modelId: na?.modelId || '-',
                      task: taskAssignments[newAg.id],
                      routingReason: na?.reason,
                    });
                  }
                }

                for (const adaptEv of adaptation.events) {
                  run.teamAdaptations = run.teamAdaptations || [];
                  if (run.teamAdaptations.some((existing) => existing.id === adaptEv.id)) {
                    continue;
                  }
                  run.teamAdaptations.push(adaptEv);
                  pushEvent({
                    event: 'team_adapted',
                    runId,
                    roundNumber: roundNum,
                    adaptation: adaptEv,
                    totalSelected: selectedAgents.filter((a) => !retiredIds.has(a.id)).length,
                  });
                }
              }
            };

            const failedDepIds = new Set<string>();
            const markBlockedNode = (
              node: { agent: AgentProfile; waveIndex: number },
              failedDeps: string[]
            ) => {
              const bAgent = node.agent;
              dispatchedIds.add(bAgent.id);
              terminalIds.add(bAgent.id);
              failedDepIds.add(bAgent.id);
              const waitId = activeWaitByAgent.get(bAgent.id);
              if (waitId) {
                chronometer.releaseWait(waitId);
                activeWaitByAgent.delete(bAgent.id);
              }
              const allDeps = dependencyMap[bAgent.id] || [];
              const blockedByNames = failedDeps.map(
                (depId) =>
                  executions.get(depId)?.agentName ||
                  selectedAgents.find((a) => a.id === depId)?.name ||
                  depId
              );
              const dependsOnNames = allDeps.map(
                (depId) =>
                  executions.get(depId)?.agentName ||
                  selectedAgents.find((a) => a.id === depId)?.name ||
                  depId
              );
              const blockerReason = `Bloqueado porque fallaron o no completaron dependencias previas: ${blockedByNames.join(', ')}`;
              const assignment = assignmentByAgent.get(bAgent.id);
              const mPlan = memberPlanById.get(bAgent.id);
              const blockedExec: GlobalAgentExecution = {
                agentId: bAgent.id,
                agentName: bAgent.name,
                role: bAgent.role,
                specializedRole: bAgent.specializedRole,
                domain: bAgent.domain,
                specialty: bAgent.specialty,
                providerName: assignment?.providerName || orchestratorTarget.provider,
                modelId: assignment?.modelId || '-',
                status: 'blocked',
                task: taskAssignments[bAgent.id] || 'Bloqueado por dependencia fallida',
                round: roundNum,
                waveIndex: node.waveIndex,
                progress: 0,
                output: '',
                error: blockerReason,
                errorCategory: 'internal_abort',
                dependsOnAgentIds: allDeps,
                dependsOnNames,
                blockedByAgentIds: failedDeps,
                blockedByNames,
                blockerReason,
                routingReason: assignment?.reason,
                selectionReason: mPlan?.reason,
                dynamicallyAdded: mPlan?.dynamicallyAdded,
                toolLogs: [],
                recoveryEvents: [],
              };
              executions.set(bAgent.id, blockedExec);
              pushEvent({
                event: 'agent_status',
                runId,
                roundNumber: roundNum,
                agentId: bAgent.id,
                agentName: bAgent.name,
                role: bAgent.role,
                specializedRole: bAgent.specializedRole,
                specialty: bAgent.specialty,
                waveIndex: node.waveIndex,
                dependsOnAgentIds: allDeps,
                dependsOnNames,
                blockedByAgentIds: failedDeps,
                blockedByNames,
                blockerReason,
                selectionReason: mPlan?.reason,
                dynamicallyAdded: mPlan?.dynamicallyAdded,
                status: 'blocked',
                progress: 0,
                providerName: blockedExec.providerName,
                modelId: blockedExec.modelId,
                task: blockedExec.task,
                error: blockerReason,
                routingReason: assignment?.reason,
              });
              pushEvent({
                event: 'agent_done',
                runId,
                roundNumber: roundNum,
                execution: blockedExec,
              });
              this.executionHistory?.record({
                id: `exec-${runId}-${bAgent.id}-r${roundNum}`,
                ownerUid,
                source: 'global_chat',
                runId,
                sessionId,
                taskId,
                agentId: bAgent.id,
                agentName: bAgent.name,
                operation: `global_chat_round_${roundNum}`,
                stage: 'dag_dependency_gate',
                projectPath: projectPath || undefined,
                componentOrFile: `agent:${bAgent.id}`,
                providerName: blockedExec.providerName,
                modelId: blockedExec.modelId,
                status: 'blocked',
                durationMs: 0,
                originalError: blockerReason,
                originalErrorCategory: 'internal_abort',
                finalError: blockerReason,
              });
            };

            while (!masterAbort.signal.aborted) {
              await this.waitIfPaused(ctrl);
              if (masterAbort.signal.aborted) break;

              evaluateAdaptationForCompletedWaves();

              // Cascade blocked status cleanly ONLY when a CRITICAL upstream dependency failed/cancelled/blocked
              // Optional/informative dependencies (e.g. Performance Analyst, Evaluation, Learning) allow independent tasks to continue
              let blockedChanged = true;
              while (blockedChanged) {
                blockedChanged = false;
                for (const node of nodeMap.values()) {
                  if (dispatchedIds.has(node.agent.id) || retiredIds.has(node.agent.id)) {
                    continue;
                  }
                  const deps = dependencyMap[node.agent.id] || [];
                  const critDeps = criticalDependencyMap[node.agent.id] ?? deps;
                  const failedCritDeps = critDeps.filter((depId) => failedDepIds.has(depId));
                  if (failedCritDeps.length > 0 && deps.every((d) => !nodeMap.has(d) || terminalIds.has(d))) {
                    markBlockedNode(node, failedCritDeps);
                    blockedChanged = true;
                  }
                }
              }

              const readyNodes = Array.from(nodeMap.values())
                .filter((node) => {
                  if (dispatchedIds.has(node.agent.id) || retiredIds.has(node.agent.id)) {
                    return false;
                  }
                  const deps = dependencyMap[node.agent.id] || [];
                  return deps.every(
                    (depId) => !nodeMap.has(depId) || terminalIds.has(depId)
                  );
                })
                .sort((a, b) => a.waveIndex - b.waveIndex);

              while (readyNodes.length > 0 && inFlight.size < concurrencyLimit) {
                const nextNode = readyNodes.shift()!;
                dispatchedIds.add(nextNode.agent.id);
                const p = executeAgent(nextNode.agent, nextNode.waveIndex)
                  .finally(() => {
                    const doneExec = executions.get(nextNode.agent.id);
                    if (!doneExec || doneExec.status !== 'completed') {
                      failedDepIds.add(nextNode.agent.id);
                    }
                    terminalIds.add(nextNode.agent.id);
                    inFlight.delete(p);
                  });
                inFlight.add(p);
              }

              const pendingCount = Array.from(nodeMap.keys()).filter(
                (id) => !retiredIds.has(id) && !terminalIds.has(id)
              ).length;
              if (pendingCount === 0 && inFlight.size === 0) {
                break;
              }

              if (inFlight.size > 0) {
                await Promise.race(inFlight);
              } else {
                // Deadlock safety break: release any remaining nodes whose dependencies were skipped/missing
                const remaining = Array.from(nodeMap.values()).filter(
                  (n) => !dispatchedIds.has(n.agent.id) && !retiredIds.has(n.agent.id)
                );
                if (remaining.length === 0) break;
                const fallbackNode = remaining[0];
                const fbCritDeps = criticalDependencyMap[fallbackNode.agent.id] ?? (dependencyMap[fallbackNode.agent.id] || []);
                const fbFailedDeps = fbCritDeps.filter((depId) => failedDepIds.has(depId));
                if (fbFailedDeps.length > 0) {
                  markBlockedNode(fallbackNode, fbFailedDeps);
                  continue;
                }
                dispatchedIds.add(fallbackNode.agent.id);
                const p = executeAgent(fallbackNode.agent, fallbackNode.waveIndex).finally(() => {
                  const doneExec = executions.get(fallbackNode.agent.id);
                  if (!doneExec || doneExec.status !== 'completed') {
                    failedDepIds.add(fallbackNode.agent.id);
                  }
                  terminalIds.add(fallbackNode.agent.id);
                  inFlight.delete(p);
                });
                inFlight.add(p);
              }
            }

            if (inFlight.size > 0) {
              await Promise.allSettled(inFlight);
            }
          } finally {
            finished = true;
            wakeQueue();
          }
        })();

        let lastTelemetryMono = performance.now();
        while (!finished || queue.length > 0) {
          if (queue.length > 0) {
            yield queue.shift()!;
            const nowMono = performance.now();
            if (nowMono - lastTelemetryMono >= 450) {
              lastTelemetryMono = nowMono;
              yield {
                event: 'telemetry_update',
                runId,
                telemetry: chronometer.snapshot(),
              };
            }
          } else if (!finished) {
            let wokeByTimer = false;
            await new Promise<void>((resolve) => {
              const hb = setTimeout(() => {
                wokeByTimer = true;
                queueWaiter.resolve = null;
                resolve();
              }, 10_000);
              queueWaiter.resolve = () => {
                clearTimeout(hb);
                resolve();
              };
            });
            if (wokeByTimer && !finished && queue.length === 0) {
              lastTelemetryMono = performance.now();
              yield {
                event: 'telemetry_update',
                runId,
                telemetry: chronometer.snapshot(),
              };
            }
          }
        }
        await runnerPromise;
        lastRoundAuditorErrors = roundAuditorErrors;

        const roundExecutions = selectedAgents
          .map((a) => executions.get(a.id))
          .filter((e): e is GlobalAgentExecution => Boolean(e));

        previousRoundExecutions = roundExecutions;
        const contradictions = this.detectRoundContradictions(
          roundExecutions,
          roundAuditorErrors
        );
        if (contradictions.length > 0) {
          yield {
            event: 'contradictions',
            runId,
            roundNumber: roundNum,
            items: contradictions,
          };
        }

        const roundRecord: GlobalChatRound = {
          roundNumber: roundNum,
          orchestratorPlan: roundNum === 1 ? planSummary : `Ronda de colaboración #${roundNum}`,
          executions: roundExecutions,
          contradictions,
          synthesis: '',
        };
        run.rounds.push(roundRecord);

        const taskProg = Math.min(85, 20 + Math.round((roundNum / effectiveRounds) * 60));
        this.studioStore.upsertTask({
          ...taskRecord,
          agentIds: selectedAgents.map((a) => a.id),
          progress: taskProg,
        });

        if (this.continuity) {
          const completedIds = roundExecutions
            .filter((e) => e.status === 'completed')
            .map((e) => e.agentId);
          const failedIds = roundExecutions
            .filter((e) => e.status !== 'completed')
            .map((e) => e.agentId);
          const cp = this.continuity.saveCheckpoint({
            ownerUid,
            taskId,
            run,
            currentRound: roundNum,
            projectPath,
            status: ctrl.userCancelledRun ? 'user_cancelled' : 'active',
            completedAgentIds: completedIds,
            failedAgentIds: failedIds,
            cancelledByUser: ctrl.userCancelledRun,
          });
          yield {
            event: 'checkpoint_saved',
            runId,
            checkpointId: cp.id,
            currentRound: roundNum,
            status: cp.status,
          };
        }
      }

      // Step 2.5: Post-wave validation & autonomous repair loop on real workspace files
      let validationSummary: NonNullable<NonNullable<GlobalChatRun['engineering']>['validationSummary']> | undefined;
      let repairAttempts = 0;

      const runWorkspaceValidationPass = async (): Promise<{
        ok: boolean;
        errorLines: string[];
        failingFiles: string[];
        summary: NonNullable<NonNullable<GlobalChatRun['engineering']>['validationSummary']>;
      }> => {
        const wsFiles =
          projectPath && fs.existsSync(projectPath)
            ? this.workspace.listFiles('', projectPath, 240, ownerUid).map((f) => f.path)
            : [];
        const codeFiles = wsFiles.filter((f) =>
          /\.(ts|tsx|js|jsx|mjs|cjs|json|html|css)$/i.test(f)
        );
        const filesToCheck = Array.from(
          new Set([...(run.touchedFiles || []), ...codeFiles])
        );

        const errorLines: string[] = [];
        const failingFiles = new Set<string>();

        // 1. Completeness & IncrementalBuildTracker update
        const tComp = performance.now();
        let completenessOk = true;
        for (const rel of filesToCheck.slice(0, 60)) {
          try {
            const content = this.workspace.readFile(rel, projectPath, ownerUid);
            if (this.engineering && buildManifest && (run.touchedFiles || []).includes(rel)) {
              const tracked = this.engineering.incrementalBuilder.recordModuleResult(
                buildManifest,
                rel,
                content
              );
              buildManifest = tracked.manifest;
              if (!tracked.report.complete) {
                completenessOk = false;
                failingFiles.add(rel);
                errorLines.push(
                  `[Completitud] ${rel}: ${tracked.report.issues.slice(0, 3).join('; ')}`
                );
              }
            } else {
              const rep = inspectFileCompleteness(rel, content);
              if (!rep.complete) {
                completenessOk = false;
                failingFiles.add(rel);
                errorLines.push(`[Completitud] ${rel}: ${rep.issues.slice(0, 3).join('; ')}`);
              }
            }
          } catch {
            // ignore unreadable
          }
        }
        if (this.engineering) {
          this.engineering.capabilities.recordUsage(
            'truncation_detector',
            completenessOk,
            Math.round(performance.now() - tComp)
          );
          usedCapabilityIds.add('truncation_detector');
          if (buildManifest && buildManifest.modules.length > 0) {
            usedCapabilityIds.add('incremental_module_builder');
          }
        }

        // 2. Cross-module imports/exports
        const tCross = performance.now();
        const crossCheck = verifyCrossModuleCompatibility(projectPath, filesToCheck);
        if (this.engineering) {
          this.engineering.capabilities.recordUsage(
            'cross_module_verifier',
            crossCheck.ok,
            Math.round(performance.now() - tCross)
          );
          usedCapabilityIds.add('cross_module_verifier');
        }
        if (!crossCheck.ok) {
          for (const issue of crossCheck.issues.slice(0, 8)) {
            failingFiles.add(issue.fromFile);
            errorLines.push(`[Import cruzado] ${issue.fromFile}: ${issue.reason}`);
          }
        }

        // 3. Three.js / WebGL static validation
        const tWebgl = performance.now();
        const webglCheck = validateThreeJsProjectStatic(projectPath);
        if (this.engineering && webglCheck.checkedFiles > 0) {
          this.engineering.capabilities.recordUsage(
            'webgl_three_validator',
            webglCheck.ok,
            Math.round(performance.now() - tWebgl)
          );
          usedCapabilityIds.add('webgl_three_validator');
        }
        if (!webglCheck.ok) {
          for (const f of webglCheck.findings.filter((x) => x.severity === 'error')) {
            failingFiles.add(f.file);
            errorLines.push(`[WebGL/Three.js] ${f.file}: ${f.message}`);
          }
        }

        // 4. Dependency preflight
        const depPreflight = inspectProjectDependencies(projectPath);
        const dependencyStatus: 'ok' | 'esm_ready' | 'missing_packages' =
          depPreflight.requiresInstallApproval
            ? 'missing_packages'
            : depPreflight.esmFallbackPackages.length > 0
              ? 'esm_ready'
              : 'ok';

        // 5. Controlled tests, typecheck, build & AST/static code analysis
        let testsExecuted = false;
        let testsPassed: boolean | null = null;
        let typecheckExecuted = false;
        let typecheckPassed: boolean | null = null;
        let buildExecuted = false;
        let buildPassed: boolean | null = null;
        const hasPkg = fs.existsSync(path.join(projectPath, 'package.json'));
        const hasTsConfig = fs.existsSync(path.join(projectPath, 'tsconfig.json'));
        const hasTestsDir = fs.existsSync(path.join(projectPath, 'tests'));
        let hasBuildScript = false;
        let hasTestScript = false;
        let hasTypecheckScript = false;
        if (hasPkg) {
          try {
            const pkg = JSON.parse(
              fs.readFileSync(path.join(projectPath, 'package.json'), 'utf-8')
            ) as { scripts?: Record<string, string> };
            hasBuildScript = Boolean(pkg.scripts?.build);
            hasTypecheckScript = Boolean(pkg.scripts?.typecheck);
            hasTestScript = Boolean(pkg.scripts?.test);
          } catch {
            // ignore malformed package.json
          }
        }

        const tools = new AgentTools(projectPath, ownerUid || 'system');
        try {
          const analysis = await tools.analyzeCode(this.workspace, ownerUid);
          for (const iss of analysis.issues.filter((i) => i.severity === 'error').slice(0, 8)) {
            failingFiles.add(iss.file);
            errorLines.push(`[Análisis estático] ${iss.file}:${iss.line} ${iss.message}`);
          }
        } catch {
          // non-blocking code analysis
        }

        if (hasTestsDir || hasTestScript) {
          try {
            const testRes = await tools.runControlledAction('tests', true);
            testsExecuted = true;
            testsPassed = testRes.ok;
            if (!testRes.ok) {
              errorLines.push(
                `[Tests exit=${testRes.returncode}] ${compactTextForBudget(`${testRes.stdout}\n${testRes.stderr}`, 900)}`
              );
            }
          } catch {
            // ignore unsupported test runner
          }
        }

        if (hasTypecheckScript || (hasTsConfig && fs.existsSync(path.join(projectPath, 'node_modules')))) {
          try {
            const tcRes = await tools.runControlledAction('typecheck', true);
            typecheckExecuted = true;
            typecheckPassed = tcRes.ok;
            if (!tcRes.ok) {
              errorLines.push(
                `[Typecheck exit=${tcRes.returncode}] ${compactTextForBudget(`${tcRes.stdout}\n${tcRes.stderr}`, 900)}`
              );
            }
          } catch {
            // ignore unsupported typecheck
          }
        }

        if (hasBuildScript) {
          try {
            const buildRes = await tools.runControlledAction('build', true);
            buildExecuted = true;
            buildPassed = buildRes.ok;
            if (!buildRes.ok) {
              errorLines.push(
                `[Build exit=${buildRes.returncode}] ${compactTextForBudget(`${buildRes.stdout}\n${buildRes.stderr}`, 900)}`
              );
            }
          } catch {
            // ignore unsupported build runner
          }
        }

        // 6. Live Studio preview bundle validation (esbuild dry-run for browser projects)
        const previewVal = await validatePreviewBundleInWorkspace(this.workspace, projectPath);
        if (previewVal.esbuildBundleOk === false && previewVal.esbuildBundleError) {
          if (previewVal.scriptEntryRel) failingFiles.add(previewVal.scriptEntryRel);
          errorLines.push(`[Live Studio esbuild] ${previewVal.esbuildBundleError}`);
        }

        const hasHtmlEntry = previewVal.runtime.hasIndexHtml || wsFiles.some((p) => /\.html?$/i.test(p));
        const ok =
          completenessOk &&
          crossCheck.ok &&
          webglCheck.ok &&
          previewVal.esbuildBundleOk !== false &&
          (testsPassed === null || testsPassed) &&
          (typecheckPassed === null || typecheckPassed) &&
          (buildPassed === null || buildPassed) &&
          errorLines.length === 0;

        return {
          ok,
          errorLines,
          failingFiles: Array.from(failingFiles),
          summary: {
            ok,
            dependencyStatus,
            missingPackages: depPreflight.missingPackages,
            crossModuleOk: crossCheck.ok,
            crossModuleIssues: crossCheck.issues.length,
            webglOk: webglCheck.ok,
            webglCheckedFiles: webglCheck.checkedFiles,
            testsExecuted,
            testsPassed,
            typecheckExecuted,
            typecheckPassed,
            buildExecuted,
            buildPassed,
            esbuildOk: previewVal.esbuildBundleOk,
            esbuildError: previewVal.esbuildBundleError,
            previewEntry: previewVal.runtime.previewEntry || undefined,
            projectPath,
            repairAttempts,
            liveStudioReady: ok && (hasHtmlEntry || hasPkg || wsFiles.length > 0),
          },
        };
      };

      if (
        allowWorkspaceWrite &&
        projectPath &&
        fs.existsSync(projectPath) &&
        (run.touchedFiles?.length || 0) > 0 &&
        !masterAbort.signal.aborted
      ) {
        chronometer.enterStage('testing', 'Validando integridad modular, WebGL, tests y build en workspace.');
        yield {
          event: 'stage_change',
          runId,
          stageId: 'testing',
          label: stageLabelFor('testing'),
        };

        let validation = await runWorkspaceValidationPass();
        const maxValidationRepairs = 2;

        while (
          !validation.ok &&
          repairAttempts < maxValidationRepairs &&
          !masterAbort.signal.aborted &&
          ctrl.callCount < ctrl.maxCalls
        ) {
          repairAttempts += 1;
          ctrl.callCount += 1;
          chronometer.enterStage(
            'fixing',
            `Reparación autónoma post-validación (intento ${repairAttempts}/${maxValidationRepairs}).`
          );
          yield {
            event: 'stage_change',
            runId,
            stageId: 'fixing',
            label: stageLabelFor('fixing'),
          };

          const fixerAgent =
            allCatalogAgents.find((a) => a.id === 'agent-build-fixer' && a.enabled) ||
            selectedAgents.find((a) => a.role === 'developer' && a.canWriteFiles) ||
            selectedAgents[0];

          const fixerProvider =
            assignmentByAgent.get(fixerAgent.id)?.providerName || orchestratorTarget.provider;
          const fixerModel =
            assignmentByAgent.get(fixerAgent.id)?.modelId || orchestratorTarget.model;

          const fileSnippets = (
            validation.failingFiles.length > 0
              ? validation.failingFiles
              : (run.touchedFiles || []).slice(0, 5)
          )
            .slice(0, 5)
            .map((rel) => {
              try {
                return `--- ${rel} ---\n${this.workspace.readFile(rel, projectPath, ownerUid).slice(0, 4000)}`;
              } catch {
                return '';
              }
            })
            .filter(Boolean)
            .join('\n\n');

          const repairPrompt = [
            `REPARACIÓN AUTÓNOMA OBLIGATORIA (Intento ${repairAttempts}/${maxValidationRepairs})`,
            `Objetivo original: ${compactTextForBudget(input.instruction, 800)}`,
            `Errores detectados durante la validación real:\n${validation.errorLines.join('\n')}`,
            fileSnippets ? `Archivos afectados:\n${fileSnippets}` : '',
            'Devuelve un bloque ```minato-actions con los archivos corregidos completos y sintácticamente cerrados para que pasen todas las validaciones y pruebas.',
          ]
            .filter(Boolean)
            .join('\n\n');

          const repairTask = chronometer.startTask({
            agentId: fixerAgent.id,
            agentName: fixerAgent.name,
            round: Math.max(1, run.rounds.length),
            stageId: 'fixing',
            name: `Reparación post-validación #${repairAttempts}`,
            category: 'retry',
          });

          let repairOutput = '';
          try {
            for await (const ev of this.providers.askStream(
              [
                {
                  role: 'system',
                  content:
                    `Eres ${fixerAgent.name} (${fixerAgent.role}). Corrige de raíz los errores de compilación, imports cruzados, WebGL o tests sin placeholders ni truncamientos.`,
                },
                { role: 'user', content: repairPrompt },
              ],
              fixerProvider,
              masterAbort.signal,
              {
                modelOverride: fixerModel,
                freeModeOnly,
                allowPaid,
                allowProviderFallback: true,
                ownerUid,
                telemetry: {
                  runId,
                  agentId: fixerAgent.id,
                  agentName: fixerAgent.name,
                  taskType: 'post_validation_repair',
                  role: fixerAgent.role,
                },
              }
            )) {
              if (ev.event === 'chunk' && ev.delta) repairOutput += ev.delta;
              else if (ev.event === 'done') {
                if (ev.response) repairOutput = ev.response;
                if (ev.usage) runUsageList.push(ev.usage);
              }
            }

            const repairApplied = await this.applyWorkspaceActionsForAgentLocked(
              fixerAgent,
              repairOutput,
              projectPath,
              true,
              { agentId: fixerAgent.id, canWriteFiles: true },
              ownerUid
            );
            for (const f of repairApplied.touched) {
              if (!run.touchedFiles!.includes(f)) run.touchedFiles!.push(f);
              if (this.engineering && buildManifest) {
                try {
                  const content = this.workspace.readFile(f, projectPath, ownerUid);
                  buildManifest = this.engineering.incrementalBuilder.recordModuleResult(
                    buildManifest,
                    f,
                    content
                  ).manifest;
                } catch {
                  // ignore
                }
              }
            }
            chronometer.finishTask(repairTask.id, repairApplied.touched.length > 0 ? 'completed' : 'failed', {
              detail: `${repairApplied.touched.length} archivo(s) reparados`,
            });
          } catch {
            chronometer.finishTask(repairTask.id, 'failed');
            break;
          }

          validation = await runWorkspaceValidationPass();
          if (validation.ok) break;
        }

        validationSummary = validation.summary;
      }

      // Step 3: Final Orchestrator Synthesis (Etapa 8: Entrega final)
      await this.waitIfPaused(ctrl);
      chronometer.enterStage('delivery', 'Sintetizando resultados, consenso, gates y entrega final.');
      yield {
        event: 'stage_change',
        runId,
        stageId: 'delivery',
        label: stageLabelFor('delivery'),
      };
      const completedOutputs = previousRoundExecutions.filter(
        (e) => e.status === 'completed' && e.output.trim()
      );
      if (!masterAbort.signal.aborted && completedOutputs.length > 0) {
        const buildSynthesisPrompt = (totalReportBudgetChars: number, instructionLimit: number) => {
          const perAgentBudget = Math.max(
            420,
            Math.floor(totalReportBudgetChars / Math.max(1, completedOutputs.length))
          );
          const blocks = previousRoundExecutions.map((e) => {
            if (e.status !== 'completed') {
              return `### ${e.agentName} (${e.specializedRole || e.role}) — ESTADO: ${e.status.toUpperCase()}\nError/Motivo: ${compactTextForBudget(e.error || 'Sin respuesta', 220)}`;
            }
            const toolSummary =
              e.toolLogs && e.toolLogs.length > 0
                ? `\n[Herramientas ejecutadas: ${e.toolLogs.map((t) => `${t.tool}=${t.status}`).join(', ')}]`
                : '';
            return `### ${e.agentName} (${e.specializedRole || e.role} · ${e.providerName}/${e.modelId})${toolSummary}\n${compactTextForBudget(e.output, perAgentBudget)}`;
          });
          const liveNotesSummary =
            run.liveNotes.length > 0
              ? `\n\nNOTAS EN VIVO DEL USUARIO:\n${compactTextForBudget(
                  run.liveNotes.map((n) => `- ${n.content}`).join('\n'),
                  900
                )}`
              : '';
          const adaptationsSummary =
            run.teamAdaptations && run.teamAdaptations.length > 0
              ? `\n\nADAPTACIONES DINÁMICAS DEL EQUIPO DURANTE LA EJECUCIÓN:\n${run.teamAdaptations
                  .map((a) => `- [${a.action.toUpperCase()}] ${a.agentName}: ${a.reason}`)
                  .join('\n')}`
              : '';
          const lastRoundContradictions =
            run.rounds[run.rounds.length - 1]?.contradictions || [];
          const contradictionsSummary =
            lastRoundContradictions.length > 0
              ? `\n\nCONTRADICCIONES O CONFLICTOS DETECTADOS PARA ARBITRAJE:\n${lastRoundContradictions.join('\n')}`
              : '';
          const touchedSummary =
            run.touchedFiles && run.touchedFiles.length > 0
              ? `\n\nARCHIVOS MODIFICADOS/CREADOS EN WORKSPACE:\n${run.touchedFiles.join(', ')}`
              : '';
          const priorHistorySummary = sessionHistoryContext
            ? `\n\nHISTORIAL PREVIO DE ESTA SESIÓN DE CHAT GLOBAL (conserva contexto continuo aunque haya cambiado el proveedor):\n${compactTextForBudget(
                sessionHistoryContext,
                Math.min(3_200, Math.max(1_200, Math.floor(totalReportBudgetChars * 0.35)))
              )}`
            : '';
          return `INSTRUCCIÓN ORIGINAL:\n${compactTextForBudget(input.instruction, instructionLimit)}${priorHistorySummary}${liveNotesSummary}${adaptationsSummary}${contradictionsSummary}${touchedSummary}\n\nRESULTADOS POR AGENTE (${completedOutputs.length}/${previousRoundExecutions.length} completados · catálogo total: ${allCatalogAgents.length}):\n${blocks.join('\n\n')}`;
        };

        const synthesisSystemPrompt =
          'Eres MINATO ORQUESTADOR CENTRAL en MINATO Beta. ' +
          (sessionHistoryContext
            ? 'REGLA DE CONTINUIDAD ENTRE PROVEEDORES: Considera el HISTORIAL PREVIO DE ESTA SESIÓN DE CHAT GLOBAL como contexto vivo y válido de la conversación aunque haya cambiado el proveedor o modelo entre turnos. '
            : '') +
          'Sintetiza los resultados reales producidos por todos los agentes participantes. ' +
          'Incluye obligatoriamente: 1) Síntesis ejecutiva unificada y solución final accionable; 2) Contradicciones, errores detectados por Auditor/herramientas o riesgos pendientes; 3) Transparencia total sobre qué agentes completaron, qué falló (si hubo fallos o recuperaciones) y qué archivos reales se crearon o modificaron. ' +
          (allowWorkspaceWrite
            ? 'Si ARCHIVOS MODIFICADOS/CREADOS EN WORKSPACE está vacío y hay código completo, incluye los bloques de código completos o un bloque ```minato-actions al final.'
            : 'IMPORTANTE: La escritura directa en workspace estuvo DESACTIVADA (solo lectura). NUNCA afirmes que los archivos fueron creados o escritos en el proyecto; indica claramente que el código quedó como propuesta lista para aplicar a Live Studio.');

        const synthesisPasses = [
          { reportBudget: 12_000, instructionLimit: 1_800 },
          { reportBudget: 5_200, instructionLimit: 900 },
        ];

        let lastSynthError = '';
        let synthesisSucceeded = false;
        const synthTask = chronometer.startTask({
          agentId: 'orchestrator',
          agentName: 'Orquestador Central',
          round: Math.max(1, run.rounds.length),
          stageId: 'delivery',
          name: 'Síntesis ejecutiva central',
          category: 'model',
        });
        let synthErrorRecId: string | undefined;

        for (let passIdx = 0; passIdx < synthesisPasses.length; passIdx++) {
          if (masterAbort.signal.aborted) break;
          const pass = synthesisPasses[passIdx];
          run.finalSynthesis = '';
          yield {
            event: 'synthesis_start',
            runId,
            provider: orchestratorTarget.provider,
            model: orchestratorTarget.model,
          };

          let streamedChunks = 0;
          try {
            const synthBudgeted = compactMessagesForBudget(
              [
                { role: 'system', content: synthesisSystemPrompt },
                {
                  role: 'user',
                  content: buildSynthesisPrompt(pass.reportBudget, pass.instructionLimit),
                },
              ],
              { providerName: orchestratorTarget.provider, modelId: orchestratorTarget.model },
              { level: passIdx > 0 || input.reducedContext ? 'compact' : 'normal' }
            );
            for await (const ev of this.providers.askStream(
              synthBudgeted.messages,
              orchestratorTarget.provider,
              masterAbort.signal,
              {
                modelOverride: orchestratorTarget.model,
                freeModeOnly,
                allowPaid,
                allowProviderFallback: true,
                ownerUid,
                telemetry: {
                  runId,
                  agentId: 'orchestrator',
                  agentName: 'Orquestador Central',
                  taskType: 'global_synthesis',
                },
              }
            )) {
              if (ev.event === 'start') {
                run.orchestratorProvider = ev.provider || run.orchestratorProvider;
                run.orchestratorModel = ev.model || run.orchestratorModel;
              } else if (ev.event === 'context_optimized') {
                yield {
                  event: 'context_optimized',
                  runId,
                  estimatedTokensBefore: ev.estimatedTokensBefore,
                  estimatedTokensAfter: ev.estimatedTokensAfter,
                  maxInputTokens: ev.maxInputTokens,
                  compactedComponents: ev.compactedComponents,
                  retryPass: ev.retryPass,
                };
              } else if (ev.event === 'chunk' && ev.delta) {
                streamedChunks += 1;
                run.finalSynthesis += ev.delta;
                run.orchestratorProvider = ev.provider || run.orchestratorProvider;
                run.orchestratorModel = ev.model || run.orchestratorModel;
                yield { event: 'synthesis_delta', runId, delta: ev.delta };
              } else if (ev.event === 'done') {
                if (ev.response) run.finalSynthesis = ev.response;
                run.orchestratorProvider = ev.provider || run.orchestratorProvider;
                run.orchestratorModel = ev.model || run.orchestratorModel;
                if (ev.usage) runUsageList.push(ev.usage);
              }
            }
            if (run.finalSynthesis.trim()) {
              synthesisSucceeded = true;
              if (synthErrorRecId) {
                const resolvedErr = chronometer.updateErrorResolution(
                  synthErrorRecId,
                  'RESUELTO',
                  passIdx + 1
                );
                if (resolvedErr) {
                  yield { event: 'error_resolved', runId, errorRecord: resolvedErr };
                }
              }
              if (run.rounds.length > 0) {
                run.rounds[run.rounds.length - 1].synthesis = run.finalSynthesis;
              }
              break;
            }
          } catch (synthErr: unknown) {
            lastSynthError =
              synthErr instanceof Error ? synthErr.message : String(synthErr);
            if (!synthErrorRecId && !masterAbort.signal.aborted) {
              const recErr = chronometer.recordError({
                agentId: 'orchestrator',
                agentName: 'Orquestador Central',
                relatedTask: 'Síntesis ejecutiva central',
                errorType: 'synthesis_error',
                originalMessage: lastSynthError,
                stageId: 'delivery',
                attempts: passIdx + 1,
              });
              synthErrorRecId = recErr.errorId;
              yield { event: 'error_recorded', runId, errorRecord: recErr };
            }
            if (
              streamedChunks > 0 ||
              masterAbort.signal.aborted ||
              !isPayloadOrRateLimitError(lastSynthError)
            ) {
              break;
            }
          }
        }

        if (synthErrorRecId && !synthesisSucceeded) {
          const failedErr = chronometer.updateErrorResolution(
            synthErrorRecId,
            'FALLIDO',
            synthesisPasses.length
          );
          if (failedErr) {
            yield { event: 'error_resolved', runId, errorRecord: failedErr };
          }
        }
        chronometer.finishTask(
          synthTask.id,
          synthesisSucceeded ? 'completed' : 'failed',
          { detail: synthesisSucceeded ? 'Síntesis generada' : lastSynthError }
        );

        if (!synthesisSucceeded && !run.finalSynthesis.trim()) {
          run.finalSynthesis = `No se pudo generar la síntesis central automática (${lastSynthError || 'sin respuesta del sintetizador'}). Revisa las respuestas individuales de cada agente.`;
        }
      } else if (masterAbort.signal.aborted) {
        run.finalSynthesis = 'Ejecución cancelada por el usuario.';
      } else {
        run.finalSynthesis =
          'Ningún agente pudo completar la tarea en esta ejecución. Revisa el estado de conexión/API Key, las cuotas o el Modo Gratis en cada tarjeta.';
      }

      if (
        allowWorkspaceWrite &&
        !masterAbort.signal.aborted &&
        (run.touchedFiles?.length || 0) === 0 &&
        projectPath &&
        run.finalSynthesis.trim()
      ) {
        const synthActions = extractMinatoActions(run.finalSynthesis, true);
        if (synthActions && (synthActions.files.length > 0 || synthActions.folders.length > 0)) {
          const appliedSynth = await this.applyWorkspaceActionsForAgentLocked(
            {
              id: 'agent-developer',
              name: 'Orquestador Central',
              role: 'developer',
              specialty: 'Síntesis e implementación',
              providerName: run.orchestratorProvider,
              modelId: run.orchestratorModel,
              systemInstructions: '',
              allowedTools: ['workspace_read', 'diff_propose'],
              canWriteFiles: true,
              color: '#38bdf8',
              enabled: true,
              createdAt: run.createdAt,
              updatedAt: run.createdAt,
            },
            run.finalSynthesis,
            projectPath,
            true,
            { agentId: 'orchestrator', canWriteFiles: true },
            ownerUid
          );
          if (appliedSynth.touched.length > 0) {
            for (const f of appliedSynth.touched) {
              if (!run.touchedFiles!.includes(f)) run.touchedFiles!.push(f);
              if (this.engineering && buildManifest) {
                try {
                  const content = this.workspace.readFile(f, projectPath, ownerUid);
                  buildManifest = this.engineering.incrementalBuilder.recordModuleResult(
                    buildManifest,
                    f,
                    content
                  ).manifest;
                } catch {
                  // ignore
                }
              }
            }
            if (!validationSummary && fs.existsSync(projectPath)) {
              const postSynthVal = await runWorkspaceValidationPass();
              validationSummary = postSynthVal.summary;
            }
          }
        }
      }

      if (runUsageList.length > 0) {
        run.usageTotals = UsageTracker.mergeBreakdowns(runUsageList);
        yield { event: 'usage_update', runId, usageTotals: run.usageTotals };
      }

      const anyFailed = previousRoundExecutions.some((e) => e.status === 'error');
      run.status = masterAbort.signal.aborted
        ? 'cancelled'
        : completedOutputs.length > 0
          ? 'completed'
          : 'error';
      run.finishedAt = new Date().toISOString();

      // Engineering Core: Consensus evaluation, Quality Gates VERIFY & Learning Candidate extraction
      if (this.engineering && previousRoundExecutions.length > 0) {
        const proposals: ConsensusProposalInput[] = previousRoundExecutions
          .filter((e) => e.status === 'completed' && e.output.trim())
          .map((e) => ({
            agentId: e.agentId,
            agentName: e.agentName,
            role: e.role,
            providerName: e.providerName,
            modelId: e.modelId,
            diagnosis: compactTextForBudget(e.output, 260),
            rootCause: compactTextForBudget(e.output, 160),
            proposedActions: (e.touchedFiles || []).map((f) => `Editar ${f}`),
            affectedFiles: e.touchedFiles || [],
            requiredTests: [],
            evidence: (e.toolLogs || []).map((t) => `${t.tool}: ${t.summary}`),
            riskScore: e.role === 'auditor' && roundContradictionsCount(run) > 0 ? 6 : 2,
            confidence: 0.78,
          }));
        const consensus = this.engineering.consensus.evaluate(proposals, { runId });
        this.engineering.bus.publish({
          runId,
          ownerUid,
          taskId,
          round: Math.max(1, run.rounds.length),
          phase: 'REVIEW',
          fromAgentId: 'consensus-engine',
          fromAgentName: 'Consensus Engine',
          fromRole: 'orchestrator',
          toAgentId: 'all',
          type: 'decision',
          content: `${consensus.status}: ${consensus.winningSummary}`,
          summary: `Consenso=${consensus.status} (${Math.round(consensus.agreementScore * 100)}%)`,
          evidence: consensus.contradictions,
        });

        if (run.engineering) {
          run.engineering.consensus = consensus;
          for (const ph of ['TEST', 'REVIEW', 'VERIFY', 'DOCUMENT'] as EngineeringPhase[]) {
            if (!run.engineering.phasesCompleted.includes(ph)) {
              run.engineering.phasesCompleted.push(ph);
            }
          }
          run.engineering.currentPhase = 'VERIFY';
          yield {
            event: 'phase_change',
            runId,
            phase: 'VERIFY',
          };

          if (projectPath && !masterAbort.signal.aborted) {
            const qgTask = chronometer.startTask({
              agentId: 'orchestrator',
              agentName: 'Orquestador Central',
              round: Math.max(1, run.rounds.length),
              stageId: 'delivery',
              name: 'Quality Gates finales',
              category: 'validation',
            });
            try {
              const tQg = performance.now();
              const qg = await this.engineering.qualityGates.runAll({
                workspace: this.workspace,
                projectPath,
                agents: selectedAgents,
                runSubprocessChecks: false,
                codeReviewNotes: previousRoundExecutions
                  .filter((e) => e.role === 'auditor' && e.output.trim())
                  .map((e) => compactTextForBudget(e.output, 200)),
              });
              run.engineering.qualityGateReportId = qg.id;
              this.engineering.capabilities.recordUsage(
                'quality_classification_gate',
                qg.overallStatus !== 'FAIL',
                Math.round(performance.now() - tQg)
              );
              usedCapabilityIds.add('quality_classification_gate');

              const depPreflight = inspectProjectDependencies(projectPath);
              const webglCheck = validateThreeJsProjectStatic(projectPath);
              const crossCheck =
                run.touchedFiles && run.touchedFiles.length > 0
                  ? verifyCrossModuleCompatibility(projectPath, run.touchedFiles)
                  : { ok: true, checkedLinks: 0, issues: [] };

              if (webglCheck.checkedFiles > 0) {
                usedCapabilityIds.add('webgl_three_validator');
              }
              if (run.touchedFiles && run.touchedFiles.length > 0) {
                usedCapabilityIds.add('cross_module_verifier');
              }

              if (!validationSummary) {
                const wsFiles = this.workspace.listFiles('', projectPath, 160, ownerUid).map((f) => f.path);
                const previewCheck = await validatePreviewBundleInWorkspace(this.workspace, projectPath);
                validationSummary = {
                  ok:
                    crossCheck.ok &&
                    webglCheck.ok &&
                    !depPreflight.requiresInstallApproval &&
                    previewCheck.esbuildBundleOk !== false,
                  dependencyStatus: depPreflight.requiresInstallApproval
                    ? 'missing_packages'
                    : depPreflight.esmFallbackPackages.length > 0
                      ? 'esm_ready'
                      : 'ok',
                  missingPackages: depPreflight.missingPackages,
                  crossModuleOk: crossCheck.ok,
                  crossModuleIssues: crossCheck.issues.length,
                  webglOk: webglCheck.ok,
                  webglCheckedFiles: webglCheck.checkedFiles,
                  testsExecuted: false,
                  testsPassed: null,
                  typecheckExecuted: false,
                  typecheckPassed: null,
                  buildExecuted: false,
                  buildPassed: null,
                  esbuildOk: previewCheck.esbuildBundleOk,
                  esbuildError: previewCheck.esbuildBundleError,
                  previewEntry: previewCheck.runtime.previewEntry || undefined,
                  projectPath,
                  repairAttempts,
                  liveStudioReady:
                    crossCheck.ok &&
                    webglCheck.ok &&
                    previewCheck.esbuildBundleOk !== false &&
                    (previewCheck.runtime.hasIndexHtml ||
                      wsFiles.some((p) => /\.html?$/i.test(p) || p === 'package.json')),
                };
              }

              if (!crossCheck.ok || !webglCheck.ok || depPreflight.requiresInstallApproval) {
                const extraWarnings = [
                  ...crossCheck.issues.slice(0, 4).map((i) => `- [Import cruzado] ${i.fromFile}: ${i.reason}`),
                  ...webglCheck.findings.filter((f) => f.severity === 'error').map((f) => `- [WebGL] ${f.file}: ${f.message}`),
                  ...(depPreflight.requiresInstallApproval
                    ? [`- [Dependencias] Faltan paquetes: ${depPreflight.missingPackages.join(', ')}`]
                    : []),
                ];
                if (extraWarnings.length > 0 && run.finalSynthesis) {
                  run.finalSynthesis += `\n\n### Verificación técnica cruzada\n${extraWarnings.join('\n')}`;
                }
              }

              if ((run.touchedFiles?.length || 0) > 0) {
                this.workspace.emitActivity({
                  type: 'preview',
                  agentId: 'orchestrator',
                  agentName: 'Chat Global',
                  status: validationSummary.ok ? 'ok' : 'warning',
                  message: `Validación final (${run.touchedFiles!.length} archivo(s)): cross-module=${validationSummary.crossModuleOk ? 'OK' : 'ERR'}, WebGL=${validationSummary.webglOk ? 'OK' : 'ERR'}, reparaciones=${repairAttempts}.`,
                }, ownerUid);
              }

              chronometer.finishTask(qgTask.id, 'completed');
            } catch {
              chronometer.finishTask(qgTask.id, 'failed');
              // non-blocking verification failure
            }
          }

          run.engineering.usedCapabilityIds = Array.from(usedCapabilityIds);
          if (buildManifest && buildManifest.modules.length > 0) {
            run.engineering.buildManifestSummary = {
              id: buildManifest.id,
              status: buildManifest.status,
              totalModules: buildManifest.modules.length,
              verifiedCount: buildManifest.verifiedCount,
              incompleteCount: buildManifest.incompleteCount,
              failedCount: buildManifest.failedCount,
              totalLines: buildManifest.totalLines,
              modules: buildManifest.modules.map((m) => ({
                path: m.path,
                status: m.status,
                lineCount: m.lineCount,
                issues: m.issues,
              })),
            };
          }
          if (validationSummary) {
            run.engineering.validationSummary = validationSummary;
          }

          if (run.status === 'completed' && completedOutputs.length > 0) {
            for (const ph of ['LEARN', 'IMPROVE'] as EngineeringPhase[]) {
              if (!run.engineering.phasesCompleted.includes(ph)) {
                run.engineering.phasesCompleted.push(ph);
              }
            }
            const candidate = this.engineering.learning.recordCandidate({
              title: `Patrón de ejecución: ${input.instruction.slice(0, 60)}`,
              pattern: compactTextForBudget(run.finalSynthesis || input.instruction, 240),
              trigger: input.instruction.split(/\s+/).slice(0, 5).join(' '),
              context: `Proyecto ${projectPath || 'global'} · Consenso: ${consensus.status}`,
              recommendedAction:
                consensus.agreedActions[0] ||
                'Validar cambios multi-agente con Quality Gates antes de aprobar.',
              evidence: [
                `run:${runId}`,
                `consensus:${consensus.status}`,
                ...(run.touchedFiles || []).slice(0, 4),
              ],
              confidence: consensus.agreementScore || 0.6,
              origin: 'orchestrator',
              projectPath,
            });
            run.engineering.extractedLearningIds = [candidate.id];
            run.engineering.learningCandidatesExtracted = 1;
          }
        }
      }

      const finalTelemetry = chronometer.finishRun(run.status);
      run.telemetry = finalTelemetry;
      run.durationMs = finalTelemetry.project.durationMs;
      this.chronometryStore.saveSnapshot(finalTelemetry);
      yield { event: 'telemetry_update', runId, telemetry: finalTelemetry };

      this.studioStore.saveGlobalSessionRun(sessionId, run, ownerUid);
      this.studioStore.upsertTask({
        ...taskRecord,
        status:
          run.status === 'cancelled'
            ? 'cancelled'
            : run.status === 'error'
              ? 'failed'
              : 'completed',
        progress: 100,
        finishedAt: run.finishedAt,
        durationMs: finalTelemetry.project.durationMs,
        resultSummary: `${anyFailed ? '[Parcial] ' : ''}${run.finalSynthesis.slice(0, 220)}`,
      });

      if (run.status === 'completed' && run.finalSynthesis.trim()) {
        this.studioStore.addMemory({
          ownerUid,
          scope: 'task_history',
          scopeId: projectPath || 'global',
          title: `Chat Global (${coordinationMode}): ${input.instruction.slice(0, 65)}`,
          content: run.finalSynthesis.slice(0, 1200),
          tags: ['chat-global', input.mode, coordinationMode],
          pinned: false,
        });
      }

      if (this.continuity) {
        const lastRoundExecs = run.rounds[run.rounds.length - 1]?.executions || [];
        const completedIds = lastRoundExecs
          .filter((e) => e.status === 'completed')
          .map((e) => e.agentId);
        const failedIds = lastRoundExecs
          .filter((e) => e.status !== 'completed')
          .map((e) => e.agentId);
        const cpStatus: TaskCheckpointRecord['status'] = ctrl.userCancelledRun
          ? 'user_cancelled'
          : run.status === 'cancelled'
            ? 'interrupted'
            : run.status === 'error'
              ? 'failed'
              : 'completed';
        const finalCp = this.continuity.saveCheckpoint({
          ownerUid,
          taskId,
          run,
          currentRound: Math.max(1, run.rounds.length),
          projectPath,
          status: cpStatus,
          completedAgentIds: completedIds,
          failedAgentIds: failedIds,
          cancelledByUser: ctrl.userCancelledRun,
        });
        yield {
          event: 'checkpoint_saved',
          runId,
          checkpointId: finalCp.id,
          currentRound: finalCp.currentRound,
          status: finalCp.status,
        };
      }

      if (this.supervisor) {
        this.supervisor.logInfo({
          agentName: 'Orquestador Central',
          providerName: run.orchestratorProvider,
          modelId: run.orchestratorModel,
          operation: 'global_chat_run_finished',
          componentOrFile: `session:${sessionId}`,
          message: `Ejecución ${runId} finalizada con estado "${run.status}". ${completedOutputs.length} agente(s) completado(s). Duración real: ${finalTelemetry.project.durationMs} ms (paralelismo ${finalTelemetry.project.parallelismFactor}x).`,
          durationMs: finalTelemetry.project.durationMs,
          runId,
          taskId,
          sessionId,
        });
      }

      const runRecoveryCount = run.recoveryLog?.length || 0;
      const runFirstRec = run.recoveryLog?.[0];
      this.executionHistory?.record({
        id: orchExecId,
        ownerUid,
        source: 'global_chat',
        runId,
        sessionId,
        taskId,
        agentId: 'orchestrator',
        agentName: 'Orquestador Central',
        operation: 'global_chat_run',
        stage: 'synthesis_completed',
        projectPath: projectPath || undefined,
        componentOrFile: run.touchedFiles?.[0] || `session:${sessionId}`,
        providerName: run.orchestratorProvider,
        modelId: run.orchestratorModel,
        status:
          run.status === 'cancelled'
            ? 'cancelled'
            : run.status === 'error'
              ? 'failed'
              : runRecoveryCount > 0 || anyFailed
                ? 'recovered'
                : 'success',
        recovered: run.status === 'completed' && (runRecoveryCount > 0 || anyFailed),
        durationMs: finalTelemetry.project.durationMs,
        retries: runRecoveryCount,
        providerSwitches: (run.recoveryLog || []).map((r) => ({
          timestamp: r.timestamp,
          fromProvider: r.fromProvider,
          fromModel: r.fromModel,
          toProvider: r.toProvider,
          toModel: r.toModel,
          reason: r.reason,
          errorCategory: r.errorCategory,
        })),
        originalError: runFirstRec?.reason,
        originalErrorCategory: runFirstRec?.errorCategory,
        finalError:
          run.status === 'error' || run.status === 'cancelled'
            ? run.finalSynthesis?.slice(0, 500)
            : undefined,
      });

      yield { event: 'run_done', run };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      run.status = masterAbort.signal.aborted ? 'cancelled' : 'error';
      run.finishedAt = new Date().toISOString();
      run.finalSynthesis = msg;
      if (!ctrl.userCancelledRun && !masterAbort.signal.aborted) {
        const crashErr = chronometer.recordError({
          agentId: 'orchestrator',
          agentName: 'Orquestador Central',
          relatedTask: 'global_orchestration',
          errorType: 'orchestrator_crash',
          originalMessage: msg,
        });
        chronometer.updateErrorResolution(crashErr.errorId, 'FALLIDO', 1);
      }
      const errTelemetry = chronometer.finishRun(
        run.status === 'cancelled' ? 'cancelled' : 'error'
      );
      run.telemetry = errTelemetry;
      run.durationMs = errTelemetry.project.durationMs;
      this.chronometryStore.saveSnapshot(errTelemetry);
      this.studioStore.saveGlobalSessionRun(sessionId, run, ownerUid);
      this.studioStore.upsertTask({
        ...taskRecord,
        status: run.status === 'cancelled' ? 'cancelled' : 'failed',
        progress: 100,
        finishedAt: run.finishedAt,
        durationMs: errTelemetry.project.durationMs,
        error: msg,
      });
      if (this.continuity) {
        this.continuity.saveCheckpoint({
          ownerUid,
          taskId,
          run,
          currentRound: Math.max(1, run.rounds.length),
          projectPath,
          status: ctrl.userCancelledRun ? 'user_cancelled' : 'failed',
          completedAgentIds: [],
          failedAgentIds: selectedAgents.map((a) => a.id),
          cancelledByUser: ctrl.userCancelledRun,
        });
      }
      if (this.supervisor) {
        this.supervisor.observeIncident({
          ownerUid: input.ownerUid?.trim() || 'system',
          agentName: 'Orquestador Central',
          providerName: run.orchestratorProvider,
          modelId: run.orchestratorModel,
          operation: 'global_chat_run_crash',
          componentOrFile: 'GlobalOrchestrator',
          rawError: msg,
          durationMs: errTelemetry.project.durationMs,
          runId,
          taskId,
          sessionId,
          cancelledByUser: ctrl.userCancelledRun,
          internalAbort: !ctrl.userCancelledRun && masterAbort.signal.aborted,
        });
      }
      this.executionHistory?.record({
        id: orchExecId,
        ownerUid,
        source: 'global_chat',
        runId,
        sessionId,
        taskId,
        agentId: 'orchestrator',
        agentName: 'Orquestador Central',
        operation: 'global_chat_run',
        stage: 'orchestration_crash',
        projectPath: projectPath || undefined,
        componentOrFile: `session:${sessionId}`,
        providerName: run.orchestratorProvider,
        modelId: run.orchestratorModel,
        status: ctrl.userCancelledRun ? 'cancelled' : 'failed',
        durationMs: errTelemetry.project.durationMs,
        originalError: msg,
        originalErrorCategory: ctrl.userCancelledRun
          ? 'user_cancelled'
          : (classifyAiError(msg) as AiErrorCategory),
        finalError: msg,
      });
      throw err;
    } finally {
      this.activeRuns.delete(runId);
    }
  }

  async *resumeFromCheckpoint(
    runId: string,
    options: { forceManualResume?: boolean; allowPaid?: boolean; ownerUid?: string } = {},
    externalSignal?: AbortSignal
  ): AsyncGenerator<GlobalChatEvent> {
    if (!this.continuity) {
      throw new Error('Gestor de checkpoints no disponible en el servidor.');
    }
    const cp = this.continuity.getCheckpointByRunId(runId);
    if (!cp) {
      throw new Error(`No existe un checkpoint guardado para la ejecución ${runId}.`);
    }
    const requestedOwner = options.ownerUid?.trim();
    const sessionRec = cp.sessionId
      ? this.studioStore.getGlobalSession(cp.sessionId, '*')
      : undefined;
    const targetOwnerUid = cp.ownerUid || sessionRec?.ownerUid || 'local';
    if (
      requestedOwner &&
      requestedOwner !== '*' &&
      requestedOwner !== 'local' &&
      targetOwnerUid !== requestedOwner
    ) {
      throw new Error('Acceso denegado: el checkpoint pertenece a otro usuario.');
    }
    if (cp.cancelledByUser && !options.forceManualResume) {
      throw new Error(
        'La ejecución fue cancelada manualmente por el usuario y está protegida contra reinicio automático.'
      );
    }
    if (cp.repairAttemptCount >= cp.maxRepairAttempts && !options.forceManualResume) {
      throw new Error(
        `Presupuesto máximo de reanudación/reparación alcanzado (${cp.repairAttemptCount}/${cp.maxRepairAttempts}).`
      );
    }

    if (cp.cancelledByUser && options.forceManualResume) {
      cp.cancelledByUser = false;
      cp.status = 'interrupted';
    }
    this.continuity.incrementRepairAttempt(runId);
    const ctx = this.continuity.buildResumeContext(runId);
    const snapshot = ctx.checkpoint.snapshotRun;
    const completedSummary = Object.entries(ctx.completedOutputs)
      .map(([aid, out]) => `### Avance preservado de ${aid}:\n${compactTextForBudget(out, 1200)}`)
      .join('\n\n');

    const targetAgentIds =
      ctx.pendingAgentIds.length > 0
        ? ctx.pendingAgentIds
        : (snapshot.routingAssignments || []).map((r) => r.agentId);

    const resumedInstruction = completedSummary
      ? `${snapshot.instruction}\n\n[REANUDACIÓN DESDE CHECKPOINT ${ctx.checkpoint.id} · RONDA ${ctx.nextRound}]\nNO repitas el trabajo ya completado; continúa únicamente con los pasos pendientes usando estos avances preservados:\n${completedSummary}`
      : snapshot.instruction;

    const effectiveOwner = requestedOwner && requestedOwner !== '*' ? requestedOwner : targetOwnerUid;

    for await (const ev of this.runStream(
      {
        sessionId: snapshot.sessionId,
        instruction: resumedInstruction,
        agentIds: targetAgentIds.length > 0 ? targetAgentIds : ['agent-developer'],
        mode: snapshot.mode,
        coordinationMode: snapshot.coordinationMode,
        allowWorkspaceWrite: snapshot.allowWorkspaceWrite,
        maxRounds: Math.max(1, snapshot.maxRounds - ctx.nextRound + 1),
        orchestratorProvider: snapshot.orchestratorProvider,
        orchestratorModel: snapshot.orchestratorModel,
        projectPath: cp.projectPath || this.workspace.getActivePath(effectiveOwner) || undefined,
        allowPaid: options.allowPaid,
        allowDuplicate: true,
        ownerUid: effectiveOwner,
      },
      externalSignal
    )) {
      yield ev;
    }
  }

  applyRunCodeToWorkspace(options: {
    runId: string;
    sessionId?: string;
    projectPath?: string;
    ownerUid?: string;
  }): {
    appliedFiles: string[];
    projectPath: string;
    run: GlobalChatRun;
  } {
    const requestedOwner = options.ownerUid?.trim();
    const listScope = requestedOwner && requestedOwner !== '*' ? requestedOwner : '*';
    const sessions = this.studioStore.listGlobalSessions(listScope);
    let targetSessionId = options.sessionId?.trim() || '';
    let targetRun: GlobalChatRun | undefined;
    let targetOwnerUid = requestedOwner && requestedOwner !== '*' ? requestedOwner : 'local';

    if (targetSessionId) {
      const sess = this.studioStore.getGlobalSession(targetSessionId, listScope);
      if (sess) {
        targetOwnerUid = sess.ownerUid || targetOwnerUid;
        targetRun = sess.runs.find((r) => r.id === options.runId);
      }
    }
    if (!targetRun) {
      for (const s of sessions) {
        const found = s.runs.find((r) => r.id === options.runId);
        if (found) {
          targetSessionId = s.id;
          targetOwnerUid = s.ownerUid || targetOwnerUid;
          targetRun = found;
          break;
        }
      }
    }
    if (!targetRun) {
      const activeCtrl = this.activeRuns.get(options.runId);
      if (
        activeCtrl &&
        (!requestedOwner ||
          requestedOwner === '*' ||
          requestedOwner === 'local' ||
          activeCtrl.ownerUid === requestedOwner)
      ) {
        targetRun = activeCtrl.run;
        targetSessionId = activeCtrl.run.sessionId;
        targetOwnerUid = activeCtrl.ownerUid;
      }
    }
    if (!targetRun) {
      throw new Error('No se encontró la ejecución de Chat Global solicitada.');
    }

    const effOwnerUid =
      requestedOwner && requestedOwner !== '*' ? requestedOwner : targetOwnerUid;

    let resolvedProject =
      options.projectPath?.trim() ||
      this.workspace.getActivePath(effOwnerUid) ||
      '';
    if (resolvedProject) {
      resolvedProject = this.workspace.authorizeProject(resolvedProject, effOwnerUid);
    } else {
      resolvedProject = this.workspace.createSandboxProject(
        `minato-app-${Date.now().toString().slice(-4)}`,
        effOwnerUid
      );
    }

    const folderSet = new Set<string>();
    const fileMap = new Map<
      string,
      { path: string; action: 'create' | 'modify'; content: string }
    >();

    const roleOrder: Record<string, number> = {
      analyst: 1,
      documenter: 2,
      researcher: 3,
      auditor: 4,
      custom: 5,
      creative: 6,
      architect: 7,
      designer: 8,
      developer: 9,
    };

    const roundsToScan = [...(targetRun.rounds || [])].reverse();
    for (const round of roundsToScan) {
      const completed = (round.executions || [])
        .filter((e) => e.status === 'completed' && e.output.trim())
        .sort((a, b) => (roleOrder[a.role] || 0) - (roleOrder[b.role] || 0));
      for (const ex of completed) {
        const parsed = extractMinatoActions(ex.output, true);
        if (!parsed) continue;
        for (const f of parsed.folders) folderSet.add(f);
        for (const file of parsed.files) {
          fileMap.set(file.path, file);
        }
      }
      if (fileMap.size > 0) break;
    }

    if (targetRun.finalSynthesis?.trim()) {
      const synthParsed = extractMinatoActions(targetRun.finalSynthesis, true);
      if (synthParsed) {
        for (const f of synthParsed.folders) folderSet.add(f);
        for (const file of synthParsed.files) {
          if (!fileMap.has(file.path)) {
            fileMap.set(file.path, file);
          }
        }
      }
    }

    if (fileMap.size === 0) {
      throw new Error(
        'No se detectaron bloques de código con archivos aplicables en esta ejecución. Pide a los agentes que incluyan el código completo de index.html / archivos o activa "Escribir en Live Studio" antes de ejecutar.'
      );
    }

    for (const folder of folderSet) {
      try {
        this.workspace.safePath(folder, resolvedProject, false, effOwnerUid);
        const full = path.resolve(
          resolvedProject,
          ...folder.split(/[\\/]+/).filter(Boolean)
        );
        if (!fs.existsSync(full)) {
          this.workspace.createFolder(folder, true, resolvedProject, {
            agentId: 'orchestrator',
            agentName: 'Chat Global',
            summary: `Carpeta creada desde Chat Global: ${folder}`,
          }, effOwnerUid);
        }
      } catch {
        // skip invalid folder paths safely
      }
    }

    const appliedFiles: string[] = [];
    for (const fileItem of fileMap.values()) {
      const target = this.workspace.safePath(fileItem.path, resolvedProject, false, effOwnerUid);
      const exists = fs.existsSync(target) && fs.statSync(target).isFile();
      if (exists) {
        this.workspace.saveFile(
          fileItem.path,
          fileItem.content,
          true,
          resolvedProject,
          {
            agentId: 'orchestrator',
            agentName: 'Chat Global',
            summary: `Aplicado desde Chat Global: ${fileItem.path}`,
          },
          effOwnerUid
        );
      } else {
        this.workspace.createFile(
          fileItem.path,
          fileItem.content,
          true,
          resolvedProject,
          {
            agentId: 'orchestrator',
            agentName: 'Chat Global',
            summary: `Creado desde Chat Global: ${fileItem.path}`,
          },
          effOwnerUid
        );
      }
      appliedFiles.push(fileItem.path);
      this.workspace.emitActivity(
        {
          type: 'file_modified',
          agentId: 'orchestrator',
          agentName: 'Chat Global',
          path: fileItem.path,
          status: 'ok',
          message: `Archivo sincronizado desde Chat Global (${fileItem.path})`,
        },
        effOwnerUid
      );
    }

    if (appliedFiles.length > 0) {
      this.workspace.emitActivity(
        {
          type: 'preview',
          agentId: 'orchestrator',
          agentName: 'Chat Global',
          status: 'ok',
          message: `Vista previa actualizada tras aplicar ${appliedFiles.length} archivo(s) desde Chat Global.`,
        },
        effOwnerUid
      );
    }

    const mergedTouched = Array.from(
      new Set([...(targetRun.touchedFiles || []), ...appliedFiles])
    );
    const updatedRun: GlobalChatRun = {
      ...targetRun,
      touchedFiles: mergedTouched,
    };
    if (targetSessionId) {
      this.studioStore.saveGlobalSessionRun(targetSessionId, updatedRun, targetOwnerUid);
    }

    return {
      appliedFiles,
      projectPath: resolvedProject,
      run: updatedRun,
    };
  }

  findRun(runId: string, ownerUid?: string): GlobalChatRun | undefined {
    const active = this.activeRuns.get(runId);
    if (active) {
      if (!ownerUid || ownerUid === '*' || active.ownerUid === ownerUid) {
        return active.run;
      }
      return undefined;
    }
    const listScope = ownerUid && ownerUid !== '*' ? ownerUid : '*';
    for (const s of this.studioStore.listGlobalSessions(listScope)) {
      const found = (s.runs || []).find((r) => r.id === runId);
      if (found) return found;
    }
    return undefined;
  }

  generateExecutionReport(
    runId: string,
    format: 'json' | 'markdown' | 'html' = 'markdown',
    ownerUid?: string
  ): { filename: string; mimeType: string; content: string } {
    const run = this.findRun(runId, ownerUid);
    if (!run) {
      throw new Error(`No se encontró la ejecución ${runId}.`);
    }
    const busMessages = this.engineering
      ? this.engineering.bus.listForRun(runId)
      : this.messageBus.listForRun(runId);
    const telemetry = run.telemetry || this.getRunTelemetry(runId, ownerUid) || null;

    const reportPayload = {
      generatedAt: new Date().toISOString(),
      runId: run.id,
      sessionId: run.sessionId,
      status: run.status,
      mode: run.mode,
      coordinationMode: run.coordinationMode,
      routingProfile: run.engineering?.routingProfile || 'balanced',
      instruction: run.instruction,
      durationMs: telemetry?.project.durationMs ?? run.durationMs ?? null,
      orchestrator: {
        provider: run.orchestratorProvider,
        model: run.orchestratorModel,
      },
      phasesCompleted: run.engineering?.phasesCompleted || [],
      consensus: run.engineering?.consensus || null,
      touchedFiles: run.touchedFiles || [],
      usageTotals: run.usageTotals || null,
      telemetry,
      rounds: (run.rounds || []).map((r) => ({
        roundNumber: r.roundNumber,
        contradictions: r.contradictions,
        executions: r.executions.map((e) => ({
          executionId: e.executionId,
          agentId: e.agentId,
          agentName: e.agentName,
          role: e.role,
          providerName: e.providerName,
          modelId: e.modelId,
          status: e.status,
          durationMs: e.durationMs,
          waitMs: e.waitMs,
          processingMs: e.processingMs,
          modelCallMs: e.modelCallMs,
          retryMs: e.retryMs,
          toolchainMs: e.toolchainMs,
          error: e.error,
          touchedFiles: e.touchedFiles || [],
          usage: e.usage || null,
        })),
      })),
      busMessagesCount: busMessages.length,
      finalSynthesis: run.finalSynthesis,
    };

    if (format === 'json') {
      return {
        filename: `minato-run-${runId}.json`,
        mimeType: 'application/json; charset=utf-8',
        content: JSON.stringify(reportPayload, null, 2),
      };
    }

    const telemetrySections: string[] = [];
    if (telemetry) {
      telemetrySections.push(
        ``,
        `## Cronometría Global del Proyecto`,
        `- **Proyecto:** ${telemetry.project.projectName}`,
        `- **Inicio:** ${telemetry.project.startedAt}`,
        `- **Finalización:** ${telemetry.project.finishedAt || 'En curso'}`,
        `- **Duración total real:** ${telemetry.project.durationMs} ms`,
        `- **Trabajo acumulado de agentes:** ${telemetry.project.summedAgentWorkMs} ms (factor de paralelismo: ${telemetry.project.parallelismFactor}x)`,
        ``,
        `## Etapas de Orquestación (1–8)`,
        `| Etapa | Estado | Inicio | Finalización | Duración |`,
        `|---|---|---|---|---|`,
        ...telemetry.stages.map(
          (st) =>
            `| ${st.label} | ${st.status} | ${st.startedAt || '-'} | ${st.finishedAt || '-'} | ${st.durationMs} ms |`
        ),
        ``,
        `## Cronometraje por Agente`,
        `| Agente | Execution ID | Inicio | Finalización | Duración | Proceso | Espera | Modelo | Reintentos | Estado |`,
        `|---|---|---|---|---|---|---|---|---|---|`,
        ...telemetry.agents.map(
          (a) =>
            `| ${a.agentName} | ${a.executionId} | ${a.startedAt || '-'} | ${a.finishedAt || '-'} | ${a.durationMs} ms | ${a.processingMs} ms | ${a.waitMs} ms | ${a.modelCallMs} ms | ${a.retryMs} ms | ${a.finalStatus} |`
        ),
        ``,
        `## Cronometraje de Tareas`,
        ...(telemetry.tasks.length > 0
          ? [
              `| Agente | Tarea | Categoría | Etapa | Duración | Estado | Caché |`,
              `|---|---|---|---|---|---|---|`,
              ...telemetry.tasks.map(
                (t) =>
                  `| ${t.agentName} | ${t.name} | ${t.category} | ${t.stageId} | ${t.durationMs} ms | ${t.status} | ${t.cacheHit ? 'HIT' : '-'} |`
              ),
            ]
          : ['- Sin subtareas registradas.']),
        ``,
        `## Esperas y Bloqueos`,
        ...(telemetry.waits.length > 0
          ? [
              `| Agente en espera | Bloqueado por | Tipo | Motivo | Duración |`,
              `|---|---|---|---|---|`,
              ...telemetry.waits.map(
                (w) =>
                  `| ${w.agentName} | ${w.blockingAgentId || w.waitingOnAgentIds.join(', ') || '-'} | ${w.necessary ? 'Necesaria' : 'Evitable'} | ${w.reason} | ${w.durationMs} ms |`
              ),
            ]
          : ['- Sin bloqueos ni esperas registradas.']),
        ``,
        `## Cronometraje de Errores y Recuperación`,
        ...(telemetry.errors.length > 0
          ? [
              `| Error ID | Ocurrido | Agente | Tarea | Tipo | Etapa | Intentos | Recuperación | Total resolución | Estado |`,
              `|---|---|---|---|---|---|---|---|---|---|`,
              ...telemetry.errors.map(
                (er) =>
                  `| ${er.errorId} | ${er.occurredAt} | ${er.agentName} | ${er.relatedTask} | ${er.errorType} | ${er.stageLabel} | ${er.attempts} | ${er.recoveryDurationMs} ms | ${er.totalToResolveMs} ms | ${er.outcome} |`
              ),
            ]
          : ['- 0 errores registrados durante la ejecución.']),
        ``,
        `## Cuellos de Botella y Rendimiento`,
        `- **Agente más rápido:** ${telemetry.performance.fastestAgent ? `${telemetry.performance.fastestAgent.agentName} (${telemetry.performance.fastestAgent.durationMs} ms)` : 'N/D'}`,
        `- **Agente más lento:** ${telemetry.performance.slowestAgent ? `${telemetry.performance.slowestAgent.agentName} (${telemetry.performance.slowestAgent.durationMs} ms)` : 'N/D'}`,
        `- **Etapa más lenta:** ${telemetry.performance.slowestStage ? `${telemetry.performance.slowestStage.label} (${telemetry.performance.slowestStage.durationMs} ms)` : 'N/D'}`,
        `- **Agente con mayor espera:** ${telemetry.performance.mostBlockedAgent ? `${telemetry.performance.mostBlockedAgent.agentName} (${telemetry.performance.mostBlockedAgent.waitMs} ms)` : 'Ninguno'}`,
        `- **Aciertos de caché compartida:** ${telemetry.performance.sharedCacheHits}`,
        ...(telemetry.performance.bottlenecks.length > 0
          ? telemetry.performance.bottlenecks.map((b) => `- ${b}`)
          : ['- Sin cuellos de botella críticos detectados.'])
      );
    }

    const mdLines: string[] = [
      `# Informe de Ejecución — MINATO ENGINEERING CORE`,
      ``,
      `- **Run ID:** \`${run.id}\``,
      `- **Estado:** ${run.status}`,
      `- **Modo:** ${run.mode} (${run.coordinationMode || 'auto'} · perfil ${run.engineering?.routingProfile || 'balanced'})`,
      `- **Orquestador:** ${run.orchestratorProvider} / ${run.orchestratorModel}`,
      `- **Fases completadas:** ${(run.engineering?.phasesCompleted || []).join(' → ') || 'N/D'}`,
      `- **Consenso:** ${run.engineering?.consensus ? `${run.engineering.consensus.status} (${Math.round(run.engineering.consensus.agreementScore * 100)}%)` : 'No evaluado'}`,
      ...telemetrySections,
      ``,
      `## Objetivo`,
      run.instruction,
      ``,
      `## Participación de Agentes`,
      ...reportPayload.rounds.flatMap((r) => [
        `### Ronda ${r.roundNumber}`,
        ...r.executions.map(
          (e) =>
            `- **${e.agentName}** (${e.role}) — \`${e.providerName}/${e.modelId}\` · **${e.status}** · ${e.durationMs ?? 0}ms${e.error ? ` · Error: ${e.error}` : ''}`
        ),
        ...(r.contradictions.length > 0
          ? [`- Contradicciones: ${r.contradictions.join(' | ')}`]
          : []),
      ]),
      ``,
      `## Archivos Tocados`,
      ...(reportPayload.touchedFiles.length > 0
        ? reportPayload.touchedFiles.map((f) => `- \`${f}\``)
        : ['- Ningún archivo modificado directamente.']),
      ``,
      `## Síntesis Final`,
      run.finalSynthesis || '_Sin síntesis generada._',
    ];

    if (format === 'markdown') {
      return {
        filename: `minato-run-${runId}.md`,
        mimeType: 'text/markdown; charset=utf-8',
        content: mdLines.join('\n'),
      };
    }

    const escapeHtml = (s: string) =>
      String(s || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

    const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Informe ${escapeHtml(run.id)}</title><style>body{font-family:system-ui,sans-serif;background:#09090b;color:#f4f4f5;max-width:920px;margin:32px auto;padding:0 20px;line-height:1.5}pre{background:#18181b;padding:12px;border-radius:8px;overflow:auto}</style></head><body><h1>MINATO ENGINEERING CORE — ${escapeHtml(run.id)}</h1><p><strong>Estado:</strong> ${escapeHtml(run.status)} | <strong>Consenso:</strong> ${escapeHtml(run.engineering?.consensus?.status || 'N/D')}</p><pre>${escapeHtml(mdLines.join('\n'))}</pre></body></html>`;
    return {
      filename: `minato-run-${runId}.html`,
      mimeType: 'text/html; charset=utf-8',
      content: html,
    };
  }
}

function roundContradictionsCount(run: GlobalChatRun): number {
  return (run.rounds || []).reduce((acc, r) => acc + (r.contradictions?.length || 0), 0);
}
