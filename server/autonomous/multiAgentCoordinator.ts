import crypto from 'node:crypto';
import { SPECIALIZED_AGENT_CATALOG } from '../engineering/agents/catalog.ts';
import type { MultiAgentMessageBus } from '../orchestrator/messageBus.ts';
import type { ProviderRegistry } from '../providers.ts';
import type { AcpAdapter } from './acpAdapter.ts';
import type { ExecutionVerifier } from './executionVerifier.ts';
import type { AutonomousPermissionManager } from './permissionManager.ts';
import type { SkillExecutionEngine } from './skillExecutionEngine.ts';
import type {
  AgentExecutionMode,
  AgentPhaseTrace,
  AgentSubtaskResult,
  AgentSubtaskSpec,
  ExecutionLifecycleEvent,
  MultiAgentExecutionReport,
  SkillExecutionRecord,
  ToolDispatchResult,
} from './types.ts';
import { isToolReadOnlySafe, type UniversalExecutionDispatcher } from './universalDispatcher.ts';

function estimateTokens(text: string): number {
  return Math.ceil(String(text || '').length / 4);
}

function pushPhase(
  trace: AgentPhaseTrace[],
  phase: AgentPhaseTrace['phase'],
  detail: string
): void {
  trace.push({
    phase,
    detail: detail.slice(0, 260),
    timestamp: new Date().toISOString(),
  });
}

interface AgentSpecializationRoute {
  toolId: string;
  args?: Record<string, unknown>;
  focus: string;
  tier: 'producer' | 'verifier' | 'reviewer';
  expectedKeywords: RegExp;
}

/**
 * Role-specific read-only routing for ALL 40 specialized MINATO agents.
 * Prevents all agents from collapsing onto generic `native:workspace.inspect`.
 */
export const AGENT_SPECIALIZATION_ROUTING: Record<string, AgentSpecializationRoute> = {
  'agent-principal-engineer': {
    toolId: 'cap:cross_module_verifier',
    args: { focus: 'architecture', maxFiles: 90 },
    focus: 'architecture_cross_module',
    tier: 'reviewer',
    expectedKeywords: /cruzad|arquitect|import|m[oó]dulo|boundary/i,
  },
  'agent-architect': {
    toolId: 'cap:repo_research_inspector',
    args: { maxFiles: 120 },
    focus: 'architecture_layers',
    tier: 'producer',
    expectedKeywords: /arquitect|backend|frontend|capas|inventario/i,
  },
  'agent-system-architect': {
    toolId: 'cap:cross_module_verifier',
    args: { focus: 'system_boundaries', maxFiles: 90 },
    focus: 'system_boundaries',
    tier: 'producer',
    expectedKeywords: /cruzad|l[ií]mite|cruce|ciclo|import/i,
  },
  'agent-technical-planner': {
    toolId: 'cap:incremental_module_builder',
    args: { maxFiles: 80 },
    focus: 'modular_planning',
    tier: 'producer',
    expectedKeywords: /modular|incremental|m[oó]dulo|l[ií]neas/i,
  },
  'agent-analyst': {
    toolId: 'cap:repo_research_inspector',
    args: { maxFiles: 100 },
    focus: 'requirements_inventory',
    tier: 'producer',
    expectedKeywords: /inventario|archivo|apiRoutes|tests|configs/i,
  },
  'agent-researcher': {
    toolId: 'cap:knowledge_hybrid_rag',
    args: { query: 'arquitectura agentes skills seguridad workspace' },
    focus: 'research_rag',
    tier: 'producer',
    expectedKeywords: /l[eé]xico|fuente|coincidencia|candidat/i,
  },
  'agent-developer': {
    toolId: 'cap:cross_module_verifier',
    args: { focus: 'fullstack_contracts', maxFiles: 80 },
    focus: 'fullstack_contracts',
    tier: 'producer',
    expectedKeywords: /import|cruzad|archivo|m[oó]dulo/i,
  },
  'agent-backend-dev': {
    toolId: 'cap:dependency_preflight',
    args: {},
    focus: 'backend_runtime_deps',
    tier: 'producer',
    expectedKeywords: /package\.json|deps|scripts|lockfile/i,
  },
  'agent-frontend-dev': {
    toolId: 'cap:webgl_three_validator',
    args: {},
    focus: 'frontend_ui_webgl',
    tier: 'producer',
    expectedKeywords: /three|webgl|canvas|validaci[oó]n/i,
  },
  'agent-api-dev': {
    toolId: 'cap:cross_module_verifier',
    args: { focus: 'api_routes', maxFiles: 80 },
    focus: 'api_contracts',
    tier: 'producer',
    expectedKeywords: /import|cruzad|api|m[oó]dulo/i,
  },
  'agent-database-eng': {
    toolId: 'cap:dependency_preflight',
    args: {},
    focus: 'db_schema_preflight',
    tier: 'producer',
    expectedKeywords: /preflight|package\.json|depend|hallazgo/i,
  },
  'agent-devops-eng': {
    toolId: 'cap:dependency_preflight',
    args: {},
    focus: 'devops_lockfile_scripts',
    tier: 'producer',
    expectedKeywords: /lockfile|scripts|package\.json|preflight/i,
  },
  'agent-mobile-dev': {
    toolId: 'cap:incremental_module_builder',
    args: { maxFiles: 60 },
    focus: 'mobile_bundle_modularity',
    tier: 'producer',
    expectedKeywords: /modular|m[oó]dulo|archivo|l[ií]neas/i,
  },
  'agent-designer': {
    toolId: 'cap:webgl_three_validator',
    args: {},
    focus: 'ui_visual_webgl',
    tier: 'producer',
    expectedKeywords: /three|webgl|validaci[oó]n|archivo/i,
  },
  'agent-code-reviewer': {
    toolId: 'cap:quality_classification_gate',
    args: { focus: 'review', maxFiles: 80 },
    focus: 'code_review_evidence',
    tier: 'verifier',
    expectedKeywords: /review|calidad|compuerta|advertencia|info|archivo/i,
  },
  'agent-qa-engineer': {
    toolId: 'cap:quality_classification_gate',
    args: { focus: 'general', maxFiles: 80 },
    focus: 'qa_quality_gate',
    tier: 'verifier',
    expectedKeywords: /calidad|compuerta|tier|alto|advertencia/i,
  },
  'agent-testing-specialist': {
    toolId: 'cap:quality_classification_gate',
    args: { focus: 'review', maxFiles: 80 },
    focus: 'testing_static_gate',
    tier: 'verifier',
    expectedKeywords: /calidad|compuerta|review|archivo/i,
  },
  'agent-build-fixer': {
    toolId: 'cap:truncation_detector',
    args: { maxFiles: 80 },
    focus: 'build_completeness',
    tier: 'verifier',
    expectedKeywords: /trunc|stub|archivo|detector/i,
  },
  'agent-refactoring-specialist': {
    toolId: 'cap:incremental_module_builder',
    args: { maxFiles: 80 },
    focus: 'refactor_oversized',
    tier: 'producer',
    expectedKeywords: /modular|extenso|l[ií]neas|m[oó]dulo/i,
  },
  'agent-performance-analyst': {
    toolId: 'cap:incremental_module_builder',
    args: { maxFiles: 80 },
    focus: 'perf_module_weight',
    tier: 'producer',
    expectedKeywords: /modular|l[ií]neas|m[oó]dulo|archivo/i,
  },
  'agent-auditor': {
    toolId: 'cap:quality_classification_gate',
    args: { focus: 'owasp', maxFiles: 90 },
    focus: 'security_owasp',
    tier: 'verifier',
    expectedKeywords: /owasp|seguridad|compuerta|alto|cr[ií]tico/i,
  },
  'agent-appsec-auditor': {
    toolId: 'cap:quality_classification_gate',
    args: { focus: 'owasp', maxFiles: 90 },
    focus: 'appsec_owasp_audit',
    tier: 'verifier',
    expectedKeywords: /owasp|seguridad|compuerta|alto|cr[ií]tico/i,
  },
  'agent-dependency-auditor': {
    toolId: 'cap:dependency_preflight',
    args: {},
    focus: 'supply_chain_deps',
    tier: 'verifier',
    expectedKeywords: /package\.json|deps|lockfile|preflight/i,
  },
  'agent-secrets-auditor': {
    toolId: 'cap:quality_classification_gate',
    args: { focus: 'secrets', maxFiles: 90 },
    focus: 'secrets_scan',
    tier: 'verifier',
    expectedKeywords: /secrets|seguridad|compuerta|cr[ií]tico|archivo/i,
  },
  'agent-permission-auditor': {
    toolId: 'cap:quality_classification_gate',
    args: { focus: 'permissions', maxFiles: 90 },
    focus: 'permissions_cors_audit',
    tier: 'verifier',
    expectedKeywords: /permissions|seguridad|compuerta|archivo/i,
  },
  'agent-learning': {
    toolId: 'cap:knowledge_hybrid_rag',
    args: { query: 'lecciones patrones errores seguridad arquitectura' },
    focus: 'learning_candidates',
    tier: 'reviewer',
    expectedKeywords: /l[eé]xico|candidat|fuente|coincidencia/i,
  },
  'agent-evaluation': {
    toolId: 'cap:quality_classification_gate',
    args: { focus: 'general', maxFiles: 60 },
    focus: 'honest_eval_gate',
    tier: 'reviewer',
    expectedKeywords: /tier|calidad|compuerta|archivo/i,
  },
  'agent-context-manager': {
    toolId: 'cap:truncation_detector',
    args: { maxFiles: 80 },
    focus: 'context_truncation',
    tier: 'producer',
    expectedKeywords: /trunc|stub|detector|archivo/i,
  },
  'agent-documenter': {
    toolId: 'cap:repo_research_inspector',
    args: { maxFiles: 100 },
    focus: 'documentation_inventory',
    tier: 'reviewer',
    expectedKeywords: /inventario|docs|arquitect|archivo/i,
  },
  'agent-model-routing': {
    toolId: 'cap:knowledge_hybrid_rag',
    args: { query: 'provider router groq gemini openrouter cohere nvidia' },
    focus: 'routing_inventory',
    tier: 'producer',
    expectedKeywords: /l[eé]xico|fuente|archivo|índice|indice/i,
  },
  'agent-supervisor': {
    toolId: 'cap:cross_module_verifier',
    args: { focus: 'supervision_integrity', maxFiles: 80 },
    focus: 'supervision_consolidation',
    tier: 'reviewer',
    expectedKeywords: /cruzad|import|archivo|m[oó]dulo/i,
  },
  'agent-creative': {
    toolId: 'cap:knowledge_hybrid_rag',
    args: { query: 'diseño arquitectura interfaz experiencia usuario' },
    focus: 'creative_concept_rag',
    tier: 'producer',
    expectedKeywords: /l[eé]xico|fuente|archivo|índice|indice/i,
  },
  'agent-observability-eng': {
    toolId: 'cap:repo_research_inspector',
    args: { maxFiles: 100 },
    focus: 'observability_telemetry_audit',
    tier: 'verifier',
    expectedKeywords: /inventario|archivo|log|metric|traz|error|apiRoutes/i,
  },
  'agent-sre-reliability': {
    toolId: 'cap:quality_classification_gate',
    args: { focus: 'general', maxFiles: 90 },
    focus: 'sre_resilience_gate',
    tier: 'verifier',
    expectedKeywords: /calidad|compuerta|tier|resilien|recupera|archivo|advertencia/i,
  },
  'agent-accessibility-auditor': {
    toolId: 'cap:webgl_three_validator',
    args: {},
    focus: 'wcag_ui_accessibility',
    tier: 'verifier',
    expectedKeywords: /ui|validaci[oó]n|archivo|aria|canvas|three|webgl/i,
  },
  'agent-data-engineer': {
    toolId: 'cap:cross_module_verifier',
    args: { focus: 'data_pipelines', maxFiles: 90 },
    focus: 'data_pipeline_contracts',
    tier: 'producer',
    expectedKeywords: /cruzad|import|m[oó]dulo|schema|data|archivo/i,
  },
  'agent-integration-specialist': {
    toolId: 'cap:cross_module_verifier',
    args: { focus: 'external_integrations', maxFiles: 90 },
    focus: 'api_oauth_integrations',
    tier: 'producer',
    expectedKeywords: /cruzad|import|api|m[oó]dulo|integraci|archivo/i,
  },
  'agent-e2e-automation': {
    toolId: 'cap:quality_classification_gate',
    args: { focus: 'review', maxFiles: 80 },
    focus: 'e2e_automation_readiness',
    tier: 'verifier',
    expectedKeywords: /calidad|compuerta|review|test|e2e|archivo/i,
  },
  'agent-performance-optimizer': {
    toolId: 'cap:incremental_module_builder',
    args: { maxFiles: 90 },
    focus: 'performance_bundle_budget',
    tier: 'producer',
    expectedKeywords: /modular|extenso|l[ií]neas|m[oó]dulo|archivo/i,
  },
  'agent-release-manager': {
    toolId: 'cap:dependency_preflight',
    args: {},
    focus: 'release_readiness_preflight',
    tier: 'reviewer',
    expectedKeywords: /package\.json|deps|scripts|lockfile|preflight/i,
  },
};

function validateSemanticResult(
  agentId: string,
  status: AgentSubtaskResult['status'],
  output: string | undefined,
  evidencesCount: number
): { semanticValid: boolean; semanticNote: string } {
  if (status !== 'COMPLETED') {
    return { semanticValid: false, semanticNote: `Estado ${status} (no completado).` };
  }
  const route = AGENT_SPECIALIZATION_ROUTING[agentId];
  const text = String(output || '').trim();
  if (!text && evidencesCount === 0) {
    return { semanticValid: false, semanticNote: 'Salida vacía sin evidencias verificables.' };
  }
  if (!route) {
    return { semanticValid: evidencesCount > 0, semanticNote: evidencesCount > 0 ? 'Con evidencia verificada.' : 'Sin evidencia.' };
  }
  if (route.expectedKeywords.test(text) || evidencesCount > 0) {
    return {
      semanticValid: true,
      semanticNote: route.expectedKeywords.test(text)
        ? `Alineado con especialidad (${route.focus}).`
        : `Ejecutado con evidencia verificada (${route.focus}).`,
    };
  }
  return { semanticValid: false, semanticNote: `La salida no refleja el dominio esperado (${route.focus}).` };
}

function defaultArgsForTool(toolId: string): Record<string, unknown> {
  if (toolId === 'native:computer_use.probe') return { force: false };
  if (
    toolId === 'native:workspace.inspect' ||
    toolId === 'native:workspace.list' ||
    toolId === 'native:workspace.git_status' ||
    toolId === 'native:workspace.git_diff' ||
    toolId.startsWith('cap:')
  ) {
    return { relPath: '.' };
  }
  return {};
}

/**
 * Performs explicit cycle detection using Kahn's topological algorithm.
 * Returns IDs of subtasks involved in or blocked by a cycle.
 */
function detectDagCycles(subtasks: AgentSubtaskSpec[]): string[] {
  const byId = new Map(subtasks.map((s) => [s.subtaskId, s]));
  const inDegree = new Map<string, number>();
  const adjacency = new Map<string, string[]>();

  for (const s of subtasks) {
    inDegree.set(s.subtaskId, 0);
    adjacency.set(s.subtaskId, []);
  }
  for (const s of subtasks) {
    for (const dep of s.dependsOn || []) {
      if (byId.has(dep)) {
        adjacency.get(dep)!.push(s.subtaskId);
        inDegree.set(s.subtaskId, (inDegree.get(s.subtaskId) || 0) + 1);
      }
    }
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id);
  }

  let visited = 0;
  while (queue.length > 0) {
    const curr = queue.shift()!;
    visited += 1;
    for (const nxt of adjacency.get(curr) || []) {
      const nextDeg = (inDegree.get(nxt) || 1) - 1;
      inDegree.set(nxt, nextDeg);
      if (nextDeg === 0) queue.push(nxt);
    }
  }

  if (visited === subtasks.length) return [];
  return subtasks
    .filter((s) => (inDegree.get(s.subtaskId) || 0) > 0)
    .map((s) => s.subtaskId);
}

/**
 * Multi-Agent Engine 3.0 (MINATO 4.6.0 — All 32 Specialized Agents)
 *
 * Key guarantees:
 *  - Contextual tool selection via UniversalExecutionDispatcher 3.0 (no naive keyword regex fallback).
 *  - Real AI provider execution via MINATO's EXISTING ProviderRegistry when configured (no new keys/providers).
 *  - Strict DAG cycle detection (Kahn's algorithm).
 *  - Failed/blocked/cancelled upstream dependencies ALWAYS block downstream subtasks unless explicitly overridden.
 *  - Exclusive path locks are NEVER bypassed or forced.
 *  - Explicit phaseTrace per agent:
 *      DISCOVER -> RECEIVE_TASK -> ANALYZE -> PLAN -> SELECT_TOOLS -> EXECUTE -> OBSERVE -> VERIFY -> COMPLETE/BLOCKED/FAILED -> REPORT
 *  - Test `customExecutor` runs are explicitly tagged `executionMode: 'simulated_test'`, `simulated: true`.
 *  - ZERO fake textual COMPLETED responses when neither a real AI provider nor an executable tool ran.
 */
export class MultiAgentCoordinator {
  private readonly acp: AcpAdapter;
  private readonly dispatcher: UniversalExecutionDispatcher;
  private readonly permissions: AutonomousPermissionManager;
  private readonly verifier: ExecutionVerifier;
  private readonly skillEngine?: SkillExecutionEngine;
  private readonly providerRegistry?: ProviderRegistry;
  private readonly messageBus?: MultiAgentMessageBus;
  private readonly recentRuns: Array<{ ownerUid: string; report: MultiAgentExecutionReport }> = [];
  private static readonly MAX_RUNS = 80;

  constructor(options: {
    acp: AcpAdapter;
    dispatcher: UniversalExecutionDispatcher;
    permissions: AutonomousPermissionManager;
    verifier: ExecutionVerifier;
    skillEngine?: SkillExecutionEngine;
    providerRegistry?: ProviderRegistry;
    messageBus?: MultiAgentMessageBus;
  }) {
    this.acp = options.acp;
    this.dispatcher = options.dispatcher;
    this.permissions = options.permissions;
    this.verifier = options.verifier;
    this.skillEngine = options.skillEngine;
    this.providerRegistry = options.providerRegistry;
    this.messageBus = options.messageBus;
  }

  /**
   * Builds a DAG of subtasks across ALL selected agents using contextual tool scoring.
   */
  planSubtasks(options: {
    instruction: string;
    selectedAgentIds: string[];
    engines: string[];
    skillRecords: SkillExecutionRecord[];
    ownerUid?: string;
    readOnly?: boolean;
  }): AgentSubtaskSpec[] {
    const ownerUid = options.ownerUid || 'local';
    const resolvedAgents = options.selectedAgentIds
      .map((id) => SPECIALIZED_AGENT_CATALOG.find((a) => a.id === id))
      .filter((a): a is NonNullable<typeof a> => Boolean(a));

    if (resolvedAgents.length === 0) {
      const fallback = SPECIALIZED_AGENT_CATALOG[0];
      if (fallback) resolvedAgents.push(fallback);
    }

    const pertinentSkillMap = this.skillEngine
      ? this.skillEngine.assignPertinentSkillsToAgents(options.skillRecords, resolvedAgents)
      : new Map<string, string[]>(
          resolvedAgents.map((a) => [
            a.id,
            options.skillRecords
              .filter((s) => s.state !== 'BLOCKED' && s.state !== 'FAILED')
              .map((s) => s.skillId),
          ])
        );

    const specs: AgentSubtaskSpec[] = [];
    const producerIds: string[] = [];
    const verifierIds: string[] = [];
    const reviewerIds: string[] = [];
    const availableToolsMap = new Map(
      this.dispatcher.listTools(ownerUid).map((t) => [t.id, t])
    );

    for (let i = 0; i < resolvedAgents.length; i += 1) {
      const agent = resolvedAgents[i];
      const subtaskId = `sub-${i + 1}-${agent.id.slice(0, 18)}`;
      const route = AGENT_SPECIALIZATION_ROUTING[agent.id];
      const isVerifier = route
        ? route.tier === 'verifier'
        : /(qa|audit|review|security|test)/i.test(`${agent.baseRole} ${agent.specializedRole}`);
      const isReviewer = route
        ? route.tier === 'reviewer'
        : /(supervisor|documenter|principal|evaluation|learning)/i.test(`${agent.id} ${agent.specializedRole}`);

      let selectedTool = route ? availableToolsMap.get(route.toolId) : undefined;
      if (selectedTool && (!selectedTool.available || (options.readOnly && !isToolReadOnlySafe(selectedTool)))) {
        selectedTool = undefined;
      }

      // Fallback to contextual dispatcher scoring when specialized capability is unavailable
      if (!selectedTool) {
        const candidates = this.dispatcher.selectToolsContextual({
          intent: options.instruction,
          ownerUid,
          engines: options.engines,
          agentRole: agent.specializedRole,
          agentSpecialty: agent.specialty,
          allowedTools: agent.allowedTools,
          maxTools: 4,
          readOnly: options.readOnly,
        });
        selectedTool = candidates.find(
          (c) =>
            isToolReadOnlySafe(c.tool) &&
            c.tool.id !== 'native:browser.research' &&
            c.tool.id !== 'native:browser.extract' &&
            c.tool.id !== 'native:workflow.organize_propose'
        )?.tool;
      }

      const dispatchArgs = selectedTool
        ? {
            ...defaultArgsForTool(selectedTool.id),
            ...(route && selectedTool.id === route.toolId ? route.args || {} : {}),
          }
        : undefined;

      const agentSkillIds = pertinentSkillMap.get(agent.id) || [];

      const spec: AgentSubtaskSpec = {
        subtaskId,
        agentId: agent.id,
        agentName: agent.name,
        role: agent.specializedRole,
        goal: `${agent.specialty}${route ? ` [enfoque: ${route.focus}]` : ''} — Objetivo: ${options.instruction.slice(0, 160)}`,
        dependsOn: [],
        onDependencyFailure: options.readOnly && (isVerifier || isReviewer) ? 'continue_with_warning' : 'block',
        exclusivePaths: [],
        authorizedTools: [...agent.allowedTools],
        loadedSkillIds: [...agentSkillIds],
        dispatchToolId: selectedTool?.id,
        dispatchArgs,
        maxRetries: selectedTool?.riskLevel === 'LOW' ? 1 : 0,
      };
      specs.push(spec);
      if (isReviewer) reviewerIds.push(subtaskId);
      else if (isVerifier) verifierIds.push(subtaskId);
      else producerIds.push(subtaskId);
    }

    // 3-tier DAG: producers (layer 0) -> verifiers/auditors (layer 1) -> reviewers/consolidation (layer 2)
    if (producerIds.length > 0 && verifierIds.length > 0) {
      for (const spec of specs) {
        if (verifierIds.includes(spec.subtaskId)) {
          spec.dependsOn = [...producerIds];
        }
      }
    }
    const reviewerDeps = verifierIds.length > 0 ? verifierIds : producerIds;
    if (reviewerDeps.length > 0 && reviewerIds.length > 0) {
      for (const spec of specs) {
        if (reviewerIds.includes(spec.subtaskId)) {
          spec.dependsOn = [...reviewerDeps];
        }
      }
    }

    return specs;
  }

  /**
   * Executes a DAG of subtasks in topological waves, enforcing cycle detection,
   * strict upstream failure propagation, non-bypassable exclusive path locks,
   * bounded retries, and honest execution modes.
   */
  async executeDag(options: {
    ownerUid: string;
    runId: string;
    taskId?: string;
    subtasks: AgentSubtaskSpec[];
    skillRecords?: SkillExecutionRecord[];
    signal?: AbortSignal;
    onToolDispatch?: (result: ToolDispatchResult) => void;
    onLifecycleEvent?: (event: ExecutionLifecycleEvent) => void;
    maxRunTokens?: number;
    useProviderReasoning?: boolean;
    readOnly?: boolean;
    customExecutor?: (
      subtask: AgentSubtaskSpec,
      upstreamOutputs: AgentSubtaskResult[],
      injectedSkillContext: string
    ) => Promise<{ ok: boolean; output?: string; artifacts?: string[]; error?: string }>;
  }): Promise<MultiAgentExecutionReport> {
    const t0 = Date.now();
    const executionId = `ma-${crypto.randomUUID().slice(0, 8)}`;
    const limits = this.permissions.getResourceLimits(options.ownerUid);
    const hasMutatingPaths = options.subtasks.some((s) => (s.exclusivePaths || []).length > 0);
    const envMax = Number(process.env.MINATO_MAX_CONCURRENT_AGENTS);
    const maxConcurrency =
      Number.isFinite(envMax) && envMax > 0
        ? Math.max(1, Math.min(8, Math.floor(envMax)))
        : options.readOnly && !hasMutatingPaths
          ? Math.min(4, Math.max(2, limits.maxConcurrentTasks || 2))
          : Math.max(1, Math.min(4, limits.maxConcurrentTasks || 1));
    const maxRunTokens = Math.max(
      1000,
      Number(options.maxRunTokens) || Number(process.env.MINATO_MAX_RUN_TOKENS) || 48_000
    );
    let runTokensUsed = 0;
    const skillRecords = options.skillRecords || [];
    const resultsMap = new Map<string, AgentSubtaskResult>();
    const remaining = new Map(options.subtasks.map((s) => [s.subtaskId, s]));
    const activeLocks = new Map<string, string>(); // path -> subtaskId
    const conflictsDetected: string[] = [];
    let acpEnvelopesCount = 0;
    let waveIndex = 0;
    let parallelWavesCount = 0;
    let retriesTotal = 0;
    const emitLifecycle = (ev: Omit<ExecutionLifecycleEvent, 'timestamp'>) => {
      options.onLifecycleEvent?.({ ...ev, timestamp: new Date().toISOString() });
    };

    // 1. Explicit cycle detection BEFORE running any waves
    const cycleIds = detectDagCycles(options.subtasks);
    const cycleDetected = cycleIds.length > 0;
    if (cycleDetected) {
      for (const id of cycleIds) {
        const spec = remaining.get(id);
        if (!spec) continue;
        conflictsDetected.push(`Ciclo DAG detectado involucrando subtarea "${spec.subtaskId}".`);
        const trace: AgentPhaseTrace[] = [];
        pushPhase(trace, 'DISCOVER', `Agente ${spec.agentName} (${spec.role})`);
        pushPhase(trace, 'BLOCKED', `Ciclo DAG detectado en dependencias: ${spec.dependsOn.join(', ')}`);
        resultsMap.set(id, {
          subtaskId: id,
          waveIndex: 0,
          agentId: spec.agentId,
          agentName: spec.agentName,
          role: spec.role,
          status: 'FAILED',
          executionMode: options.customExecutor ? 'simulated_test' : 'tool_only',
          phaseTrace: trace,
          blockedReason: 'Ciclo detectado en dependencias del DAG multi-agente.',
          upstreamContextCount: 0,
          injectedSkills: [],
          artifacts: [],
          evidences: [],
          acpEnvelopeIds: [],
          error: 'Ciclo detectado en el DAG multi-agente.',
          durationMs: 0,
        });
        remaining.delete(id);
      }
    }

    const isSimulatedRun = Boolean(options.customExecutor);

    while (remaining.size > 0) {
      if (options.signal?.aborted) {
        for (const [id, spec] of remaining) {
          const cancelTrace: AgentPhaseTrace[] = [];
          pushPhase(cancelTrace, 'DISCOVER', `Agente ${spec.agentName} (${spec.role})`);
          pushPhase(cancelTrace, 'BLOCKED', 'Cancelado antes de iniciar por señal AbortSignal.');
          resultsMap.set(id, {
            subtaskId: id,
            waveIndex,
            agentId: spec.agentId,
            agentName: spec.agentName,
            role: spec.role,
            status: 'CANCELLED',
            executionMode: isSimulatedRun ? 'simulated_test' : 'tool_only',
            phaseTrace: cancelTrace,
            blockedReason: 'Cancelado por AbortSignal.',
            upstreamContextCount: 0,
            injectedSkills: [],
            artifacts: [],
            evidences: [],
            acpEnvelopeIds: [],
            error: 'Ejecución cancelada antes de iniciar esta subtarea.',
            durationMs: 0,
          });
          emitLifecycle({
            type: 'execution_failed',
            agentId: spec.agentId,
            detail: `Subtarea ${spec.subtaskId} cancelada antes de iniciar.`,
          });
          remaining.delete(id);
        }
        break;
      }

      const ready: AgentSubtaskSpec[] = [];
      for (const [, spec] of remaining) {
        const depsResolved = (spec.dependsOn || []).every((depId) => resultsMap.has(depId));
        if (depsResolved) ready.push(spec);
      }

      if (ready.length === 0) {
        for (const [id, spec] of remaining) {
          conflictsDetected.push(`Dependencia no resuelta en subtarea "${spec.subtaskId}".`);
          const trace: AgentPhaseTrace[] = [];
          pushPhase(trace, 'BLOCKED', `Dependencias no resueltas: ${(spec.dependsOn || []).join(', ')}`);
          resultsMap.set(id, {
            subtaskId: id,
            waveIndex,
            agentId: spec.agentId,
            agentName: spec.agentName,
            role: spec.role,
            status: 'FAILED',
            executionMode: isSimulatedRun ? 'simulated_test' : 'tool_only',
            phaseTrace: trace,
            blockedReason: 'Dependencia no resuelta en el DAG multi-agente.',
            upstreamContextCount: 0,
            injectedSkills: [],
            artifacts: [],
            evidences: [],
            acpEnvelopeIds: [],
            error: 'Dependencia no resuelta en el DAG multi-agente.',
            durationMs: 0,
          });
          remaining.delete(id);
        }
        break;
      }

      // Check exclusive path conflicts BEFORE scheduling wave (NEVER force ignoring active lock!)
      const batch: AgentSubtaskSpec[] = [];
      const claimedInWave = new Map<string, string>();
      for (const spec of ready) {
        if (batch.length >= maxConcurrency) break;
        const paths = (spec.exclusivePaths || []).map((p) => p.trim()).filter(Boolean);
        const conflictPath = paths.find((p) => claimedInWave.has(p) || activeLocks.has(p));
        if (conflictPath) {
          const holder = claimedInWave.get(conflictPath) || activeLocks.get(conflictPath);
          conflictsDetected.push(
            `Conflicto de escritura exclusiva en "${conflictPath}" entre "${holder}" y "${spec.subtaskId}" — diferido respetando el lock.`
          );
          continue;
        }
        for (const p of paths) {
          claimedInWave.set(p, spec.subtaskId);
          activeLocks.set(p, spec.subtaskId);
        }
        batch.push(spec);
      }

      if (batch.length === 0) {
        // Hard safety invariant: NEVER force execution ignoring an active lock!
        for (const spec of ready) {
          const paths = (spec.exclusivePaths || []).map((p) => p.trim()).filter(Boolean);
          const lockedPath = paths.find((p) => activeLocks.has(p)) || paths[0] || 'unknown';
          const reason = `Bloqueada por lock exclusivo activo en "${lockedPath}" (sin omitir protección).`;
          conflictsDetected.push(`${spec.subtaskId}: ${reason}`);
          const trace: AgentPhaseTrace[] = [];
          pushPhase(trace, 'BLOCKED', reason);
          resultsMap.set(spec.subtaskId, {
            subtaskId: spec.subtaskId,
            waveIndex,
            agentId: spec.agentId,
            agentName: spec.agentName,
            role: spec.role,
            status: 'FAILED',
            executionMode: isSimulatedRun ? 'simulated_test' : 'tool_only',
            phaseTrace: trace,
            blockedReason: reason,
            upstreamContextCount: 0,
            injectedSkills: [],
            artifacts: [],
            evidences: [],
            acpEnvelopeIds: [],
            error: reason,
            durationMs: 0,
          });
          remaining.delete(spec.subtaskId);
        }
        break;
      }

      for (const spec of batch) {
        remaining.delete(spec.subtaskId);
      }

      const currentWave = waveIndex;
      if (batch.length > 1) parallelWavesCount += 1;
      const waveResults = await Promise.all(
        batch.map(async (spec): Promise<AgentSubtaskResult> => {
          const st0 = Date.now();
          const envelopeIds: string[] = [];
          const phaseTrace: AgentPhaseTrace[] = [];
          const upstream = (spec.dependsOn || [])
            .map((depId) => resultsMap.get(depId))
            .filter((r): r is AgentSubtaskResult => Boolean(r));

          pushPhase(phaseTrace, 'DISCOVER', `Agente ${spec.agentName} (${spec.role})`);
          pushPhase(phaseTrace, 'RECEIVE_TASK', spec.goal);
          emitLifecycle({
            type: 'agent_started',
            subtaskId: spec.subtaskId,
            agentId: spec.agentId,
            detail: `[Ola ${currentWave + 1}, paralelo=${batch.length}] ${spec.agentName} iniciado (${spec.subtaskId}).`,
          });

          // Strict upstream failure/blocked check
          const failedUpstream = upstream.filter(
            (u) => u.status === 'FAILED' || u.status === 'CANCELLED' || u.status === 'WAITING_APPROVAL' || Boolean(u.blockedReason)
          );
          if (failedUpstream.length > 0 && spec.onDependencyFailure !== 'continue_with_warning') {
            const blockedReason = `Dependencia bloqueada/fallida: ${failedUpstream
              .map((u) => `${u.subtaskId}(${u.status})`)
              .join(', ')}`;
            pushPhase(phaseTrace, 'BLOCKED', blockedReason);
            // Release locks held by this blocked subtask immediately
            for (const p of spec.exclusivePaths || []) {
              if (activeLocks.get(p) === spec.subtaskId) activeLocks.delete(p);
            }
            const blkEnv = this.acp.sendEnvelope({
              runId: options.runId,
              sessionId: options.taskId,
              type: 'error_escalation',
              state: 'failed',
              fromAgentId: spec.agentId,
              fromAgentName: spec.agentName,
              toAgentId: 'multi-agent-coordinator',
              summary: `[Ola ${currentWave + 1}] ${spec.agentName} BLOQUEADA: ${blockedReason}`,
              error: blockedReason,
              payload: { subtaskId: spec.subtaskId, blockedBy: failedUpstream.map((u) => u.subtaskId) },
            });
            envelopeIds.push(blkEnv.id);
            acpEnvelopesCount += 1;
            emitLifecycle({
              type: 'execution_failed',
              agentId: spec.agentId,
              detail: blockedReason,
            });
            return {
              subtaskId: spec.subtaskId,
              waveIndex: currentWave,
              agentId: spec.agentId,
              agentName: spec.agentName,
              role: spec.role,
              status: 'FAILED',
              executionMode: isSimulatedRun ? 'simulated_test' : 'tool_only',
              phaseTrace,
              blockedReason,
              upstreamContextCount: upstream.length,
              injectedSkills: [],
              artifacts: [],
              evidences: [],
              acpEnvelopeIds: envelopeIds,
              error: blockedReason,
              durationMs: Date.now() - st0,
            };
          }

          // Context isolation: compute per-agent token budget and filter strictly to pertinent Skills
          const catalogEntryForBudget = SPECIALIZED_AGENT_CATALOG.find((a) => a.id === spec.agentId);
          const budgetLimitTokens = Math.max(
            256,
            Math.min(
              catalogEntryForBudget?.budget?.maxTokensPerRun || 4096,
              Math.max(256, maxRunTokens - runTokensUsed)
            )
          );
          const pertinentRecords =
            spec.loadedSkillIds.length > 0
              ? skillRecords.filter((s) => spec.loadedSkillIds.includes(s.skillId))
              : [];
          const maxSkillChars = Math.min(2800, Math.max(400, Math.floor(budgetLimitTokens * 2.2)));

          pushPhase(
            phaseTrace,
            'ANALYZE',
            `Entradas previas válidas: ${upstream.length}. Skills pertinentes: ${pertinentRecords.length}/${skillRecords.length}. Presupuesto: ${budgetLimitTokens} tok.`
          );

          const injectedContext =
            pertinentRecords.length === 0
              ? ''
              : this.skillEngine
                ? this.skillEngine.buildInjectedContext(pertinentRecords, [spec.agentId], {
                    maxChars: maxSkillChars,
                  })
                : pertinentRecords
                    .filter((s) => s.state !== 'BLOCKED' && s.state !== 'FAILED')
                    .map((s) => {
                      if (s.state === 'DISCOVERED' || s.state === 'SELECTED' || s.state === 'LOADED') {
                        s.state = 'INJECTED';
                      }
                      s.injectedContextLength = s.instructions.length;
                      if (!s.appliedToAgents.includes(spec.agentId)) s.appliedToAgents.push(spec.agentId);
                      return s.instructions;
                    })
                    .join('\n\n')
                    .slice(0, maxSkillChars);

          const appliedSkillIds = pertinentRecords
            .filter((s) => s.appliedToAgents.includes(spec.agentId))
            .map((s) => s.skillId);
          const contextCompacted =
            pertinentRecords.reduce((acc, s) => acc + (s.instructions?.length || 0), 0) > maxSkillChars;

          for (const rec of pertinentRecords) {
            if (rec.appliedToAgents.includes(spec.agentId)) {
              emitLifecycle({
                type: 'skill_injected',
                agentId: spec.agentId,
                skillId: rec.skillId,
                sha256: rec.instructionsSha256,
                detail: `Skill ${rec.skillId} inyectada en ${spec.agentName} (${rec.injectedContextLength} chars).`,
              });
            }
          }

          let budgetUsedTokens = estimateTokens(spec.goal) + estimateTokens(injectedContext);
          runTokensUsed += budgetUsedTokens;

          pushPhase(
            phaseTrace,
            'PLAN',
            `Skills inyectadas (${appliedSkillIds.length}): ${appliedSkillIds.join(', ') || 'ninguna'}`
          );
          pushPhase(
            phaseTrace,
            'SELECT_TOOLS',
            spec.dispatchToolId ? `Tool contextual seleccionada: ${spec.dispatchToolId}` : 'Sin tool directa asignada'
          );

          const dispatchEnv = this.acp.sendEnvelope({
            runId: options.runId,
            sessionId: options.taskId,
            type: 'task_dispatch',
            state: 'running',
            fromAgentId: 'multi-agent-coordinator',
            fromAgentName: 'Multi-Agent Coordinator 3.0',
            toAgentId: spec.agentId,
            summary: `[Ola ${currentWave + 1}] ${spec.agentName}: ${spec.goal.slice(0, 110)}`,
            payload: {
              subtaskId: spec.subtaskId,
              waveIndex: currentWave,
              dependsOn: spec.dependsOn,
              upstreamCount: upstream.length,
              skillsInjected: appliedSkillIds,
              tool: spec.dispatchToolId,
            },
          });
          envelopeIds.push(dispatchEnv.id);
          acpEnvelopesCount += 1;

          let status: AgentSubtaskResult['status'] = 'COMPLETED';
          let executionMode: AgentExecutionMode = isSimulatedRun ? 'simulated_test' : 'unavailable_no_provider';
          let providerUsed: string | undefined;
          let modelUsed: string | undefined;
          let retryCount = 0;
          let output: string | undefined;
          let error: string | undefined;
          let blockedReason: string | undefined;
          const artifacts: string[] = [];
          const evidences: AgentSubtaskResult['evidences'] = [];
          let toolUsed: string | undefined;

          try {
            if (options.customExecutor) {
              pushPhase(phaseTrace, 'EXECUTE', 'Ejecutando customExecutor (modo simulated_test)');
              executionMode = 'simulated_test';
              // Pass isolated cloned upstream snapshots so agents cannot mutate sibling state
              const isolatedUpstream = upstream.map((u) => ({
                ...u,
                injectedSkills: [...u.injectedSkills],
                artifacts: [...u.artifacts],
                evidences: u.evidences.map((e) => ({ ...e })),
              }));
              const customRes = await options.customExecutor(spec, isolatedUpstream, injectedContext);
              status = customRes.ok ? 'COMPLETED' : 'FAILED';
              output = customRes.output;
              error = customRes.error;
              if (customRes.artifacts) artifacts.push(...customRes.artifacts);
              const ev = this.verifier.createEvidence({
                type: 'report',
                label: `[SIMULATED] Subtarea ${spec.agentName}`,
                verified: customRes.ok,
                detail: (customRes.output || customRes.error || 'Completado (simulado)').slice(0, 400),
              });
              evidences.push(ev);
              emitLifecycle({
                type: 'evidence_obtained',
                agentId: spec.agentId,
                evidenceId: ev.id,
                detail: ev.detail.slice(0, 180),
              });
              pushPhase(phaseTrace, 'OBSERVE', `customExecutor ok=${customRes.ok}`);
            } else {
              // Real tool execution (with bounded retry for transient failures on idempotent/LOW-risk ops)
              let toolOk = false;
              if (spec.dispatchToolId) {
                toolUsed = spec.dispatchToolId;
                const maxRetries = Math.max(0, Math.min(2, spec.maxRetries ?? 0));
                let dispatchRes: ToolDispatchResult | undefined;

                for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
                  if (options.signal?.aborted) {
                    status = 'CANCELLED';
                    error = 'Cancelado durante ejecución de herramienta.';
                    break;
                  }
                  if (attempt > 0) {
                    retryCount += 1;
                    retriesTotal += 1;
                    pushPhase(phaseTrace, 'EXECUTE', `Reintento ${attempt}/${maxRetries} para ${spec.dispatchToolId}`);
                  } else {
                    pushPhase(phaseTrace, 'EXECUTE', `Despachando tool real: ${spec.dispatchToolId}`);
                  }

                  emitLifecycle({
                    type: 'tool_invoked',
                    agentId: spec.agentId,
                    toolId: spec.dispatchToolId,
                    detail: `${spec.agentName} invocó ${spec.dispatchToolId} (intento ${attempt + 1}).`,
                  });
                  dispatchRes = await this.dispatcher.dispatchTool(
                    {
                      toolId: spec.dispatchToolId,
                      args: spec.dispatchArgs || {},
                      taskId: options.taskId,
                      agentId: spec.agentId,
                      readOnly: options.readOnly,
                    },
                    options.ownerUid,
                    options.signal
                  );
                  if (dispatchRes.ok || dispatchRes.status === 'WAITING_APPROVAL' || dispatchRes.status === 'CANCELLED' || dispatchRes.status === 'UNAVAILABLE') {
                    break;
                  }
                }

                if (dispatchRes) {
                  options.onToolDispatch?.(dispatchRes);
                  evidences.push(...dispatchRes.evidences);
                  for (const ev of dispatchRes.evidences) {
                    emitLifecycle({
                      type: 'evidence_obtained',
                      agentId: spec.agentId,
                      toolId: dispatchRes.toolId,
                      evidenceId: ev.id,
                      sha256: ev.sha256,
                      detail: ev.detail.slice(0, 180),
                    });
                  }
                  const capOut =
                    spec.dispatchToolId.startsWith('cap:') &&
                    dispatchRes.output &&
                    typeof dispatchRes.output === 'object'
                      ? (dispatchRes.output as { capabilityId?: string; sha256?: string; filesScanned?: number })
                      : undefined;
                  // For read-only static analyzers, discovering real findings (gate=FAIL) with a valid SHA-256
                  // report is a COMPLETED audit execution — not an analyzer crash.
                  const isCapScanWithFindings =
                    dispatchRes.status === 'FAILED' &&
                    Boolean(capOut?.capabilityId && capOut?.sha256 && Number(capOut?.filesScanned ?? 0) > 0);
                  toolOk = dispatchRes.status === 'EXECUTED' || isCapScanWithFindings;
                  executionMode = 'tool_only';
                  status =
                    dispatchRes.status === 'EXECUTED' || isCapScanWithFindings
                      ? 'COMPLETED'
                      : dispatchRes.status === 'WAITING_APPROVAL'
                        ? 'WAITING_APPROVAL'
                        : dispatchRes.status === 'CANCELLED'
                          ? 'CANCELLED'
                          : 'FAILED';
                  const baseDetail =
                    dispatchRes.evidences[0]?.detail ||
                    (dispatchRes.output ? JSON.stringify(dispatchRes.output).slice(0, 260) : undefined);
                  output = isCapScanWithFindings && baseDetail
                    ? `${baseDetail} [audit_status=FINDINGS_DETECTED]`
                    : baseDetail;
                  error = isCapScanWithFindings ? undefined : dispatchRes.error;
                  if (dispatchRes.status === 'UNAVAILABLE') {
                    blockedReason = dispatchRes.error || `Tool ${spec.dispatchToolId} no disponible.`;
                  }
                  if (
                    dispatchRes.output &&
                    typeof dispatchRes.output === 'object' &&
                    'relPath' in dispatchRes.output &&
                    typeof (dispatchRes.output as { relPath?: unknown }).relPath === 'string' &&
                    spec.dispatchToolId === 'native:workspace.write'
                  ) {
                    artifacts.push((dispatchRes.output as { relPath: string }).relPath);
                  }
                  pushPhase(
                    phaseTrace,
                    'OBSERVE',
                    isCapScanWithFindings
                      ? `Tool ${spec.dispatchToolId} -> EXECUTED (gate=FINDINGS_DETECTED)`
                      : `Tool ${spec.dispatchToolId} -> ${dispatchRes.status}`
                  );

                  // Link concrete verified tool evidence directly to injected Skills
                  if (this.skillEngine) {
                    const baseEv = dispatchRes.evidences[0];
                    const skillEv =
                      isCapScanWithFindings && baseEv
                        ? { ...baseEv, verified: true, detail: `${baseEv.detail} [audit_status=FINDINGS_DETECTED]` }
                        : baseEv;
                    this.skillEngine.recordSkillEvidence(skillRecords, {
                      toolId: spec.dispatchToolId,
                      agentId: spec.agentId,
                      operation: `${spec.agentId}:${spec.dispatchToolId}`,
                      evidence: skillEv,
                      verified: dispatchRes.ok || isCapScanWithFindings,
                      errorReason: isCapScanWithFindings ? undefined : dispatchRes.error,
                    });
                  }
                }
              }

              // Real AI Provider reasoning via MINATO's EXISTING ProviderRegistry (never invents keys/providers)
              const shouldInvokeProvider =
                options.useProviderReasoning !== false &&
                Boolean(this.providerRegistry) &&
                !options.signal?.aborted &&
                (status !== 'WAITING_APPROVAL' && status !== 'CANCELLED');

              if (shouldInvokeProvider && this.providerRegistry) {
                const catalogEntry = SPECIALIZED_AGENT_CATALOG.find((a) => a.id === spec.agentId);
                const upstreamSummary = upstream
                  .filter((u) => u.status === 'COMPLETED' && u.output)
                  .map((u) => `[${u.agentName}]: ${u.output!.slice(0, 280)}`)
                  .join('\n');
                const sysPrompt = [
                  catalogEntry?.systemInstructions || `Eres ${spec.agentName} (${spec.role}).`,
                  injectedContext ? `\nSkills cargadas:\n${injectedContext.slice(0, 2400)}` : '',
                  `\nResponde de forma concisa, técnica y honesta. No inventes acciones no ejecutadas.`,
                ]
                  .filter(Boolean)
                  .join('\n');
                const userPrompt = [
                  `Objetivo asignado: ${spec.goal}`,
                  upstreamSummary ? `Contexto validado previo:\n${upstreamSummary}` : '',
                  output ? `Evidencia real de herramienta (${toolUsed}): ${output.slice(0, 500)}` : 'Sin herramienta directa ejecutada todavía.',
                  `Resume tu análisis técnico, hallazgos verificables y siguiente acción recomendada en 3-5 líneas.`,
                ]
                  .filter(Boolean)
                  .join('\n\n');

                try {
                  pushPhase(phaseTrace, 'EXECUTE', 'Invocando ProviderRegistry existente para razonamiento real.');
                  const aiRes = await this.providerRegistry.ask(
                    [
                      { role: 'system', content: sysPrompt },
                      { role: 'user', content: userPrompt },
                    ],
                    undefined,
                    {
                      ownerUid: options.ownerUid,
                      allowProviderFallback: true,
                      signal: options.signal,
                      telemetry: {
                        runId: options.runId,
                        agentId: spec.agentId,
                        agentName: spec.agentName,
                        taskType: 'multi_agent_subtask',
                      },
                    }
                  );
                  if (aiRes?.response?.trim()) {
                    providerUsed = aiRes.provider;
                    modelUsed = aiRes.model;
                    executionMode = toolOk ? 'mixed' : 'provider_ai';
                    output = toolOk
                      ? `${output}\n[Análisis ${aiRes.provider}/${aiRes.model}]: ${aiRes.response.trim().slice(0, 600)}`
                      : aiRes.response.trim().slice(0, 800);
                    const aiEv = this.verifier.createEvidence({
                      type: 'report',
                      label: `Razonamiento AI (${aiRes.provider}/${aiRes.model})`,
                      verified: true,
                      detail: aiRes.response.trim().slice(0, 400),
                    });
                    evidences.push(aiEv);
                    if (!spec.dispatchToolId || !toolOk) {
                      status = 'COMPLETED';
                    }
                    pushPhase(phaseTrace, 'OBSERVE', `Respuesta real de ${aiRes.provider}/${aiRes.model}`);
                  }
                } catch (providerErr) {
                  // Honest fallback: DO NOT fake AI reasoning!
                  const pMsg = providerErr instanceof Error ? providerErr.message : String(providerErr);
                  pushPhase(phaseTrace, 'OBSERVE', `ProviderRegistry no disponible para este entorno: ${pMsg.slice(0, 120)}`);
                  if (!toolOk && !spec.dispatchToolId) {
                    status = 'VERIFICATION_REQUIRED';
                    executionMode = 'unavailable_no_provider';
                    blockedReason = `Sin proveedor IA operativo y sin herramienta ejecutable asignada (${pMsg.slice(0, 120)}).`;
                    error = blockedReason;
                  }
                }
              } else if (!spec.dispatchToolId) {
                // HARD ZERO-FALSE-POSITIVE RULE: Never invent boilerplate COMPLETED text!
                status = 'VERIFICATION_REQUIRED';
                executionMode = 'unavailable_no_provider';
                blockedReason = 'No existe proveedor IA conectado ni herramienta ejecutable asignada para esta subtarea.';
                error = blockedReason;
                pushPhase(phaseTrace, 'BLOCKED', blockedReason);
              }
            }

            if (status === 'COMPLETED') {
              pushPhase(phaseTrace, 'VERIFY', `Verificado con ${evidences.filter((e) => e.verified).length} evidencia(s).`);
              pushPhase(phaseTrace, 'COMPLETE', `Finalizada (${executionMode}).`);
            } else if (status === 'FAILED' || status === 'CANCELLED') {
              pushPhase(phaseTrace, 'FAILED', error || status);
            } else {
              pushPhase(phaseTrace, 'BLOCKED', blockedReason || status);
            }
          } catch (err) {
            status = 'FAILED';
            error = err instanceof Error ? err.message : String(err);
            pushPhase(phaseTrace, 'FAILED', error);
          } finally {
            for (const p of spec.exclusivePaths || []) {
              if (activeLocks.get(p) === spec.subtaskId) {
                activeLocks.delete(p);
              }
            }
          }

          const doneEnv = this.acp.sendEnvelope({
            runId: options.runId,
            sessionId: options.taskId,
            correlationId: dispatchEnv.correlationId,
            type: status === 'FAILED' ? 'error_escalation' : 'verification_report',
            state: status === 'COMPLETED' ? 'completed' : status === 'CANCELLED' ? 'cancelled' : 'failed',
            fromAgentId: spec.agentId,
            fromAgentName: spec.agentName,
            toAgentId: 'multi-agent-coordinator',
            summary: `[Ola ${currentWave + 1}] ${spec.agentName} -> ${status} (${executionMode})${output ? `: ${output.slice(0, 80)}` : ''}`,
            error,
            payload: {
              subtaskId: spec.subtaskId,
              executionMode,
              providerUsed,
              modelUsed,
              toolUsed,
              retryCount,
              evidencesCount: evidences.length,
              upstreamContextCount: upstream.length,
            },
          });
          envelopeIds.push(doneEnv.id);
          acpEnvelopesCount += 1;
          pushPhase(phaseTrace, 'REPORT', `Sobre ACP emitido: ${doneEnv.id}`);

          let findingsCount: number | undefined;
          const semantic = validateSemanticResult(spec.agentId, status, output, evidences.length);
          const lastDispatchEv = evidences.find((e) => e.detail.includes('hallazgos='));
          if (lastDispatchEv) {
            const hm = lastDispatchEv.detail.match(/hallazgos=(\d+)/);
            if (hm) findingsCount = Number(hm[1]);
          }
          const routeInfo = AGENT_SPECIALIZATION_ROUTING[spec.agentId];

          if (status === 'COMPLETED') {
            emitLifecycle({
              type: 'agent_completed',
              subtaskId: spec.subtaskId,
              agentId: spec.agentId,
              toolId: toolUsed,
              detail: `${spec.agentName} completada (${executionMode}, semanticValid=${semantic.semanticValid}, ${evidences.length} evidencia(s)).`,
            });
          } else {
            emitLifecycle({
              type: 'execution_failed',
              subtaskId: spec.subtaskId,
              agentId: spec.agentId,
              toolId: toolUsed,
              detail: `${spec.agentName} -> ${status}: ${(error || blockedReason || status).slice(0, 180)}`,
            });
          }
          budgetUsedTokens += estimateTokens(output || '');
          runTokensUsed += estimateTokens(output || '');

          return {
            subtaskId: spec.subtaskId,
            waveIndex: currentWave,
            agentId: spec.agentId,
            agentName: spec.agentName,
            role: spec.role,
            status,
            executionMode,
            providerUsed,
            modelUsed,
            phaseTrace,
            retryCount,
            blockedReason,
            upstreamContextCount: upstream.length,
            injectedSkills: appliedSkillIds,
            toolUsed,
            dependsOn: [...(spec.dependsOn || [])],
            semanticValid: semantic.semanticValid,
            semanticNote: semantic.semanticNote,
            analysisFocus: routeInfo?.focus,
            findingsCount,
            output,
            artifacts,
            evidences,
            acpEnvelopeIds: envelopeIds,
            budgetUsedTokens,
            budgetLimitTokens,
            contextCompacted,
            error,
            durationMs: Date.now() - st0,
          };
        })
      );

      for (const r of waveResults) {
        resultsMap.set(r.subtaskId, r);
      }
      waveIndex += 1;
    }

    const subtaskResults = Array.from(resultsMap.values());
    const completedSubtasks = subtaskResults.filter((r) => r.status === 'COMPLETED').length;
    const failedSubtasks = subtaskResults.filter((r) => r.status === 'FAILED').length;
    const cancelledSubtasks = subtaskResults.filter((r) => r.status === 'CANCELLED').length;
    const blockedSubtasks = subtaskResults.filter(
      (r) => Boolean(r.blockedReason) || r.status === 'VERIFICATION_REQUIRED'
    ).length;
    const uniqueAgents = new Set(subtaskResults.map((r) => r.agentId));

    let overallMode: AgentExecutionMode;
    if (isSimulatedRun) {
      overallMode = 'simulated_test';
    } else if (subtaskResults.some((r) => r.executionMode === 'mixed')) {
      overallMode = 'mixed';
    } else if (
      subtaskResults.some((r) => r.executionMode === 'provider_ai') &&
      subtaskResults.some((r) => r.executionMode === 'tool_only')
    ) {
      overallMode = 'mixed';
    } else if (subtaskResults.some((r) => r.executionMode === 'provider_ai')) {
      overallMode = 'provider_ai';
    } else if (subtaskResults.some((r) => r.executionMode === 'tool_only')) {
      overallMode = 'tool_only';
    } else {
      overallMode = 'unavailable_no_provider';
    }

    // Cross-review, contradiction detection, conflict resolution & supervisor synthesis
    const contradictionsDetected: string[] = [];
    const conflictResolutions: string[] = [];
    const positiveVerdictRe = /\b(?:aprobado|sin\s+errores|sin\s+vulnerabilidades|seguro|listo\s+para\s+producci[oó]n|passed|all\s+clear)\b/i;
    const negativeVerdictRe = /\b(?:fallo\s+cr[ií]tico|error\s+cr[ií]tico|vulnerabilidad|inseguro|rechazado|bloqueado|failed|critical\s+error|blocked)\b/i;
    const specBySubtask = new Map(options.subtasks.map((s) => [s.subtaskId, s]));

    const positiveAgents: AgentSubtaskResult[] = [];
    const negativeAgents: AgentSubtaskResult[] = [];
    for (const r of subtaskResults) {
      const text = `${r.output || ''} ${r.error || ''} ${r.blockedReason || ''}`.trim();
      const spec = specBySubtask.get(r.subtaskId);
      const safeOut = (r.output || r.error || r.blockedReason || r.status).slice(0, 320);
      if (this.messageBus) {
        this.messageBus.publish({
          runId: options.runId,
          taskId: options.taskId,
          round: r.waveIndex + 1,
          fromAgentId: r.agentId,
          fromAgentName: r.agentName,
          toAgentId: 'broadcast',
          type: r.status === 'FAILED' ? 'warning' : 'evidence',
          summary: `[${r.status}${r.providerUsed ? ` · ${r.providerUsed}/${r.modelUsed || 'auto'}` : ''}] ${safeOut}`,
          objective: spec?.goal,
          dependsOn: spec?.dependsOn,
          referencedFiles: r.artifacts || [],
        });
      }
      if (r.status === 'COMPLETED' && positiveVerdictRe.test(text) && !negativeVerdictRe.test(text)) {
        positiveAgents.push(r);
      } else if (r.status === 'FAILED' || negativeVerdictRe.test(text)) {
        negativeAgents.push(r);
      }
    }

    if (positiveAgents.length > 0 && negativeAgents.length > 0) {
      const posNames = positiveAgents.map((a) => a.agentName).join(', ');
      const negNames = negativeAgents.map((a) => a.agentName).join(', ');
      const desc = `Contradicción detectada entre verdictos positivos (${posNames}) y alertas/fallos (${negNames}).`;
      const resolution = `Priorizar evidencia más restrictiva/verificada (fail-closed): revisar hallazgos de ${negNames} antes de declarar listo.`;
      contradictionsDetected.push(desc);
      conflictResolutions.push(resolution);
      if (this.messageBus) {
        this.messageBus.publish({
          runId: options.runId,
          taskId: options.taskId,
          round: waveIndex + 1,
          fromAgentId: 'agent-supervisor',
          fromAgentName: 'Agent Supervisor',
          toAgentId: 'broadcast',
          type: 'critique',
          summary: `${desc} Resolución: ${resolution}`,
          referencedFiles: [],
          contradictionDetected: true,
          conflictResolution: resolution,
        });
      }
    }

    const supervisorSummary =
      `Supervisor consolidó ${completedSubtasks}/${subtaskResults.length} subtareas (${uniqueAgents.size} agente(s), modo=${overallMode}, ` +
      `contradicciones=${contradictionsDetected.length}, conflictos_ruta=${conflictsDetected.length}, bloqueadas=${blockedSubtasks}, fallidas=${failedSubtasks}).`;

    let busMessagesCount = 0;
    let duplicateMessagesCount = 0;
    if (this.messageBus) {
      this.messageBus.publish({
        runId: options.runId,
        taskId: options.taskId,
        round: waveIndex + 2,
        fromAgentId: 'agent-supervisor',
        fromAgentName: 'Agent Supervisor',
        toAgentId: 'broadcast',
        type: 'decision',
        summary: supervisorSummary,
        referencedFiles: [],
        contradictionDetected: contradictionsDetected.length > 0,
        conflictResolution: conflictResolutions[0],
      });
      const diag = this.messageBus.getRunDiagnostics(options.runId);
      busMessagesCount = diag.messagesCount;
      duplicateMessagesCount = diag.duplicatesDetected;
    }

    const dagLayersCount = new Set(
      options.subtasks.map((s) => (s.dependsOn.length === 0 ? 0 : s.dependsOn.some((d) => (specBySubtask.get(d)?.dependsOn.length || 0) > 0) ? 2 : 1))
    ).size;

    const report: MultiAgentExecutionReport = {
      runId: options.runId,
      executionId,
      executionMode: overallMode,
      simulated: isSimulatedRun,
      totalAgentsSelected: uniqueAgents.size,
      totalSubtasks: subtaskResults.length,
      completedSubtasks,
      failedSubtasks,
      blockedSubtasks,
      cancelledSubtasks,
      retriesTotal,
      cycleDetected,
      wavesCount: waveIndex,
      parallelWavesCount,
      dagLayersCount,
      duplicateMessagesCount,
      conflictsDetected,
      contradictionsDetected,
      conflictResolutions,
      busMessagesCount,
      supervisorSummary,
      acpEnvelopesCount,
      subtaskResults,
      consolidatedSummary: `${completedSubtasks}/${subtaskResults.length} subtarea(s) completadas (modo=${overallMode}, simulated=${isSimulatedRun}) en ${waveIndex} ola(s) (${parallelWavesCount} paralela(s), ${dagLayersCount} capa(s) DAG) por ${uniqueAgents.size} agente(s) (${acpEnvelopesCount} sobres ACP, ${busMessagesCount} mensaje(s) bus, ${duplicateMessagesCount} dup. filtrados, ${contradictionsDetected.length} contradicción(es), ${conflictsDetected.length} conflicto(s), ${blockedSubtasks} bloqueada(s)${cancelledSubtasks > 0 ? `, ${cancelledSubtasks} cancelada(s)` : ''}).`,
      durationMs: Date.now() - t0,
    };

    this.recentRuns.push({ ownerUid: options.ownerUid, report });
    if (this.recentRuns.length > MultiAgentCoordinator.MAX_RUNS) {
      this.recentRuns.shift();
    }
    return report;
  }

  listRecentRuns(ownerUid = 'local', limit = 30): MultiAgentExecutionReport[] {
    return this.recentRuns
      .filter((r) => ownerUid === '*' || r.ownerUid === ownerUid)
      .slice(-Math.max(1, Math.min(80, limit)))
      .map((r) => r.report)
      .reverse();
  }
}
