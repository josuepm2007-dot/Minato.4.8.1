import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { ToolCapabilityRegistry } from '../capabilities/toolRegistry.ts';
import { SPECIALIZED_AGENT_CATALOG } from '../engineering/agents/catalog.ts';
import type { SkillRegistry } from '../engineering/skills/registry.ts';
import type { ErrorIntelligenceVault } from '../errorIntelligenceVault.ts';
import type { McpClientManager } from '../mcp/client.ts';
import type { MultiAgentMessageBus } from '../orchestrator/messageBus.ts';
import type { ProviderRegistry } from '../providers.ts';
import type { WorkspaceManager } from '../workspace.ts';
import { AcpAdapter } from './acpAdapter.ts';
import { BrowserAutomationEngine } from './browserAutomationEngine.ts';
import { ComputerUseEngine } from './computerUseEngine.ts';
import { ComputerUseLinuxWorker } from './computerUseLinuxWorker.ts';
import { ErrorRecoveryEngine } from './errorRecovery.ts';
import { createExecutionPolicy } from './executionPolicy.ts';
import { ExecutionVerifier } from './executionVerifier.ts';
import { MultiAgentCoordinator } from './multiAgentCoordinator.ts';
import { AutonomousPermissionManager, computeInstructionHash } from './permissionManager.ts';
import { SkillExecutionEngine } from './skillExecutionEngine.ts';
import { TaskMemoryStore } from './taskMemory.ts';
import type {
  AutonomousDashboardSnapshot,
  AutonomousIntentAnalysis,
  AutonomousStreamEvent,
  AutonomousTaskStatus,
  BlockedToolSummary,
  BrowserVerificationStage,
  ExecutionLifecycleEvent,
  ExternalRepoAuditEntry,
  IntentClassification,
  PermissionCategory,
  PermissionRiskLevel,
  SelfCorrectionAttempt,
  ToolDispatchResult,
  ToolSelectionSummary,
  UniversalExecutionResult,
  UniversalExecutionStepResult,
} from './types.ts';
import { isToolReadOnlySafe, UniversalExecutionDispatcher } from './universalDispatcher.ts';
import { WorkflowEngine } from './workflowEngine.ts';
import { runReadOnlyWorkspaceInspection } from './workspaceInspector.ts';

const EXTERNAL_REPO_AUDIT_MATRIX: ExternalRepoAuditEntry[] = [
  {
    name: 'computer-use-linux',
    license: 'MIT',
    presentInWorkspace: false,
    status: 'EVALUATED_EXTERNAL',
    auditStatus: 'AUDITED',
    zipFile: 'computer-use-linux-main.zip',
    fileCount: 184,
    stack: 'Rust 2021, Cargo, CLI + stdio MCP, npm/Pi adapters',
    url: 'https://github.com/agent-sh/computer-use-linux',
    evidencePaths: 'Cargo.toml, README.md, src/, tests/, install.sh, gnome-shell-extension/',
    hardwareFit: 'Ligero (Rust + OS tools); mejor candidato para i3-1215U / 7.5 GiB RAM',
    compatibility: 'Compatible con adaptaciones; soporta AT-SPI, KWin DBus, portal, /dev/uinput y wlr-screencopy',
    risks: 'Requiere permisos /dev/uinput o RemoteDesktop portal y validación física en KDE Plasma 6 Wayland',
    decision: 'Candidato principal de backend nativo Linux vía worker MCP stdio externo (sin copiar código)',
    integrationProposal: 'Integrar como worker Rust independiente vía MCP; traducir tools a contratos MINATO, ejecutar doctor/setup y conservar autorización propia.',
  },
  {
    name: 'Agent S',
    license: 'Apache-2.0',
    presentInWorkspace: false,
    status: 'EVALUATED_EXTERNAL',
    auditStatus: 'AUDITED',
    zipFile: 'Agent-S-main.zip',
    fileCount: 865,
    stack: 'Python gui_agents (S2/S2.5/S3/S4), Playwright, app desktop y harness OSWorld',
    url: 'https://github.com/simular-ai/Agent-S',
    evidencePaths: 'README.md, models.md, agent_s4/pyproject.toml, gui_agents/, app/, osworld_setup/',
    hardwareFit: 'Alto (requiere modelos multimodales y harness pesado OSWorld/ScienceBoard)',
    compatibility: 'Compatible parcialmente; presencia de Linux en README no prueba KDE Plasma 6 Wayland',
    risks: 'Dependencias pesadas (Python >=3.12, boto3, Playwright) y benchmarks no reproducidos localmente',
    decision: 'Referencia conceptual de grounding, planificación y evaluación; no portar dependencias al core',
    integrationProposal: 'Tomar patrones de grounding/planning/evaluación; prototipo aislado y elegir una generación sin portar todas las dependencias.',
  },
  {
    name: 'OpenComputer',
    license: 'MIT',
    presentInWorkspace: false,
    status: 'EVALUATED_EXTERNAL',
    auditStatus: 'AUDITED',
    zipFile: 'OpenComputer-main.zip',
    fileCount: 43,
    stack: 'Electron, React/Vite, IPC tipado, modelo multimodal OpenAI-compatible',
    url: 'https://github.com/andykr1k/OpenComputer',
    evidencePaths: 'README.md, ARCHITECTURE.md, package.json, src/main/{automation,llm,ipc}.ts, src/preload/preload.cts, src/shared/contracts.ts',
    hardwareFit: 'Muy alto en ejemplo local vLLM/Qwen3.5-9B (GPU 16 GB excede 7.5 GiB RAM)',
    compatibility: 'Wayland experimental (X11 mejor soportado); estado alpha',
    risks: 'Ejemplo de modelo local inviable en hardware objetivo; multi-monitor y keychain pendientes',
    decision: 'No desplegar su runtime Electron ni ejemplo vLLM; adoptar patrones de IPC estrecho, cancelación y approval broker',
    integrationProposal: 'Reutilizar patrones de IPC, cancelación, approval broker y validación; no desplegar el modelo vLLM de ejemplo.',
  },
  {
    name: 'Orbit Desktop',
    license: 'MIT',
    presentInWorkspace: false,
    status: 'EVALUATED_EXTERNAL',
    auditStatus: 'AUDITED',
    zipFile: 'orbit-desktop-main.zip',
    fileCount: 76,
    stack: 'Electron, React, Playwright Core, Ollama, cloud providers, Codex App Server',
    url: 'https://github.com/aaka3h/orbit-desktop',
    evidencePaths: 'README.md, package.json, electron/{agent,browser,execution,tools,preload}.ts, scripts/computer.py, src/BrowserPanel.tsx',
    hardwareFit: 'Medio-alto (Electron + modelo local/remoto; estimaciones de memoria no son benchmark)',
    compatibility: 'Compatible con adaptaciones; sin prueba específica de Kubuntu/Plasma 6 Wayland',
    risks: 'Duplicar UI Electron añadiría consumo innecesario; Chrome/Edge enfocado',
    decision: 'Adoptar UX de workspace, perfiles/skills, catálogo de herramientas y aprobaciones sin duplicar Electron',
    integrationProposal: 'Adoptar UX de workspace, skills/profiles, catálogo de tools y aprobación. Mantener browser worker separado y evitar duplicar UI Electron.',
  },
  {
    name: 'Skyvern',
    license: 'AGPL-3.0',
    presentInWorkspace: false,
    status: 'EVALUATED_EXTERNAL',
    auditStatus: 'AUDITED',
    zipFile: 'skyvern-main.zip',
    fileCount: 5791,
    stack: 'Python, FastAPI, Playwright 1.61, SQLAlchemy/Alembic, LiteLLM, React, Docker Compose',
    url: 'https://github.com/Skyvern-AI/skyvern',
    evidencePaths: 'LICENSE, pyproject.toml, docker-compose.yml, skyvern/, skyvern-frontend/, skyvern-ts/',
    hardwareFit: 'Alto (backend + DB + Playwright + LLM/VLM; Docker completo pesado)',
    compatibility: 'Automatización web (no desktop nativo); Playwright Chromium primario',
    risks: 'Licencia copyleft AGPL-3.0: obliga análisis legal sobre modificación, servicio de red y redistribución',
    decision: 'PROHIBIDO copiar código al núcleo de MINATO; solo referencia conceptual o servicio externo independiente tras revisión legal',
    integrationProposal: 'Evaluar servicio separado solo tras revisión legal. Reimplementar conceptos selector→AI fallback y extracción schema bajo licencia permisiva si se necesita.',
  },
  {
    name: 'OpenAdapt',
    license: 'MIT raíz (revisar subpaquetes/third_party)',
    presentInWorkspace: false,
    status: 'EVALUATED_EXTERNAL',
    auditStatus: 'AUDITED',
    zipFile: 'OpenAdapt-main.zip',
    fileCount: 15131,
    stack: 'Python, TypeScript, Rust; monorepo packages agent/capture/flow/kernel/privacy/program-graph/verify',
    url: 'https://github.com/OpenAdaptAI/OpenAdapt',
    evidencePaths: 'README.md, pyproject.toml, packages/capture/, packages/agent/, packages/flow/, packages/kernel/, packages/privacy/, packages/verify/',
    hardwareFit: 'Variable (monorepo amplio con benchmarks/fixtures; elegir módulos mínimos)',
    compatibility: 'Compatible con adaptaciones; referencia principal de workflows deterministas',
    risks: 'Complejidad alta; MIT raíz no sustituye revisión de licencias en subpaquetes/third_party',
    decision: 'Prioridad alta para patrones de workflows (record→compile→replay, precondiciones, receipts, redacción de privacidad)',
    integrationProposal: 'Prioridad alta para workflows deterministas, postconditions, receipts y privacy. Empezar por contracts/verify/privacy, no portar todo.',
  },
  {
    name: 'Browser Use',
    license: 'MIT',
    presentInWorkspace: false,
    status: 'EVALUATED_EXTERNAL',
    auditStatus: 'AUDITED',
    zipFile: 'browser-use-main.zip',
    fileCount: 149,
    stack: 'Python >=3.11, CDP, browser-harness 0.1.16, Pydantic AI, MCP 2.3.0, Pillow',
    url: 'https://github.com/browser-use/browser-use',
    evidencePaths: 'README.md, pyproject.toml, browser_use/, tests/, skills/',
    hardwareFit: 'Medio (ligero si reutiliza Chromium local; modelo/API aparte)',
    compatibility: 'Compatible con Chromium/CDP; Firefox NO acreditado en este checkout',
    risks: 'No declarar soporte Firefox vía Browser Use; fijar versiones exactas de dependencias',
    decision: 'Opción de worker Chromium CDP/MCP; Firefox conserva adaptador W3C WebDriver/BiDi explícito en MINATO',
    integrationProposal: 'Browser worker opcional Chromium/CDP. Firefox debe conservar adapter Playwright/WebDriver separado y pasar pruebas antes de declararse compatible.',
  },
  {
    name: 'Nanobrowser',
    license: 'Apache-2.0',
    presentInWorkspace: false,
    status: 'EVALUATED_EXTERNAL',
    auditStatus: 'AUDITED',
    zipFile: 'nanobrowser-master.zip',
    fileCount: 493,
    stack: 'Chrome extension, WXT, React 18, Puppeteer Core, AI SDK, IndexedDB',
    url: 'https://github.com/nanobrowser/nanobrowser',
    evidencePaths: 'README.md, package.json, src/, entrypoints/, PRIVACY.md, SECURITY.md',
    hardwareFit: 'Medio (extensión navegador + LLM)',
    compatibility: 'Compatible parcialmente (extensión Chrome; sin soporte Firefox ni desktop nativo)',
    risks: 'Fricción de instalación y dependencia exclusiva de Chrome/Chromium',
    decision: 'Adoptados patrones de política por sitio Ask/Auto/Blocked, concurrencia y compactación sin incrustar extensión en Chat Global',
    integrationProposal: 'Inspirarse en sidepanel, política Ask/Auto por sitio, concurrencia y compactación; no incrustar en Chat Global.',
  },
  {
    name: 'OpenHands',
    license: 'MIT (revisar dependencias/paquetes)',
    presentInWorkspace: false,
    status: 'EVALUATED_EXTERNAL',
    auditStatus: 'AUDITED',
    zipFile: 'OpenHands-main.zip',
    fileCount: 3170,
    stack: 'TypeScript, React, Node >=24, Agent Canvas UI (@openhands/agent-canvas 1.57.0), xterm, Monaco, WebSockets, MCP/ACP',
    url: 'https://github.com/OpenHands/OpenHands',
    evidencePaths: 'README.md, package.json, src/routes/, src/services/, src/stores/, src/utils/mcp-*, examples/acp-docker/',
    hardwareFit: 'Alto (Node >=24 + UI + runtime/sandbox separado)',
    compatibility: 'Compatible parcialmente; el ZIP contiene Agent Canvas UI, no el backend/sandbox completo',
    risks: 'Runtime y sandbox Docker externos no incluidos; no asumir sandbox integrado',
    decision: 'Referencia de UI workspace/event-stream/terminal/MCP/skills/automations sobre la orquestación nativa de MINATO',
    integrationProposal: 'Tomar patrones workspace/event stream/terminal/MCP/skills/automation UI; conectar runner aislado. No asumir backend completo ni sandbox ya integrado.',
  },
];

export class AutonomousControlHub {
  readonly permissions: AutonomousPermissionManager;
  readonly verifier: ExecutionVerifier;
  readonly taskMemory: TaskMemoryStore;
  readonly recovery: ErrorRecoveryEngine;
  readonly linuxWorker: ComputerUseLinuxWorker;
  readonly computerUse: ComputerUseEngine;
  readonly browser: BrowserAutomationEngine;
  readonly workflows: WorkflowEngine;
  readonly acp: AcpAdapter;
  readonly dispatcher: UniversalExecutionDispatcher;
  readonly skillEngine: SkillExecutionEngine;
  readonly coordinator: MultiAgentCoordinator;
  readonly mcpManager: McpClientManager;
  readonly toolRegistry?: ToolCapabilityRegistry;
  readonly skillRegistry?: SkillRegistry;
  readonly providers?: ProviderRegistry;
  private readonly workspace: WorkspaceManager;
  private readonly errorVault?: ErrorIntelligenceVault;
  private readonly emitter = new EventEmitter();
  private eventSeq = 0;
  private recentStreamEvents: AutonomousStreamEvent[] = [];
  private static readonly MAX_REPLAY_EVENTS = Math.max(
    100,
    Math.min(2000, Number(process.env.MINATO_MAX_REPLAY_EVENTS) || 400)
  );

  constructor(options: {
    dataDir: string;
    workspace: WorkspaceManager;
    mcpManager: McpClientManager;
    errorVault?: ErrorIntelligenceVault;
    messageBus?: MultiAgentMessageBus;
    toolRegistry?: ToolCapabilityRegistry;
    skillRegistry?: SkillRegistry;
    providers?: ProviderRegistry;
    autoRestoreSchedules?: boolean;
  }) {
    this.workspace = options.workspace;
    this.errorVault = options.errorVault;
    this.mcpManager = options.mcpManager;
    this.toolRegistry = options.toolRegistry ?? new ToolCapabilityRegistry();
    this.skillRegistry = options.skillRegistry;
    this.providers = options.providers;
    this.emitter.setMaxListeners(50);

    this.permissions = new AutonomousPermissionManager({ dataDir: options.dataDir });
    this.verifier = new ExecutionVerifier({ dataDir: options.dataDir });
    this.taskMemory = new TaskMemoryStore({ dataDir: options.dataDir });
    this.recovery = new ErrorRecoveryEngine({
      errorVault: options.errorVault,
      taskMemory: this.taskMemory,
    });
    this.linuxWorker = new ComputerUseLinuxWorker();
    this.computerUse = new ComputerUseEngine({
      permissions: this.permissions,
      verifier: this.verifier,
      captureDir: path.join(options.dataDir, 'autonomous-captures'),
      linuxWorker: this.linuxWorker,
    });
    this.browser = new BrowserAutomationEngine({
      permissions: this.permissions,
      verifier: this.verifier,
    });
    this.workflows = new WorkflowEngine({
      dataDir: options.dataDir,
      permissions: this.permissions,
      verifier: this.verifier,
      recovery: this.recovery,
      taskMemory: this.taskMemory,
      browser: this.browser,
      computerUse: this.computerUse,
      workspace: options.workspace,
      mcpManager: options.mcpManager,
      autoRestoreSchedules: options.autoRestoreSchedules,
    });
    if (options.messageBus && options.dataDir) {
      options.messageBus.attachStorageFile(
        path.join(options.dataDir, 'engineering', 'bus-messages.v1.json')
      );
    }
    this.acp = new AcpAdapter({ messageBus: options.messageBus });
    this.dispatcher = new UniversalExecutionDispatcher({
      toolRegistry: this.toolRegistry,
      computerUse: this.computerUse,
      linuxWorker: this.linuxWorker,
      browser: this.browser,
      workflows: this.workflows,
      workspace: options.workspace,
      mcpManager: options.mcpManager,
      permissions: this.permissions,
      verifier: this.verifier,
      recovery: this.recovery,
    });
    this.skillEngine = new SkillExecutionEngine({
      skillRegistry: options.skillRegistry,
    });
    this.coordinator = new MultiAgentCoordinator({
      acp: this.acp,
      dispatcher: this.dispatcher,
      permissions: this.permissions,
      verifier: this.verifier,
      skillEngine: this.skillEngine,
      providerRegistry: options.providers,
      messageBus: options.messageBus,
    });
  }

  emitEvent(
    type: AutonomousStreamEvent['type'],
    ownerUid: string,
    payload: Record<string, unknown>
  ): AutonomousStreamEvent {
    this.eventSeq += 1;
    const ev: AutonomousStreamEvent = {
      eventId: `evt-${this.eventSeq}-${crypto.randomUUID().slice(0, 6)}`,
      type,
      ownerUid,
      payload,
      timestamp: new Date().toISOString(),
    };
    this.recentStreamEvents.push(ev);
    if (this.recentStreamEvents.length > AutonomousControlHub.MAX_REPLAY_EVENTS) {
      this.recentStreamEvents = this.recentStreamEvents.slice(-AutonomousControlHub.MAX_REPLAY_EVENTS);
    }
    this.emitter.emit('event', ev);
    return ev;
  }

  replayEventsSince(ownerUid: string, lastEventId: string): AutonomousStreamEvent[] {
    const cleanId = String(lastEventId || '').trim();
    if (!cleanId) return [];
    const ownerEvents = this.recentStreamEvents.filter(
      (ev) => ev.ownerUid === ownerUid || ev.ownerUid === '*'
    );
    const idx = ownerEvents.findIndex((ev) => ev.eventId === cleanId);
    if (idx >= 0) {
      return ownerEvents.slice(idx + 1);
    }
    return [];
  }

  subscribe(listener: (ev: AutonomousStreamEvent) => void): () => void {
    this.emitter.on('event', listener);
    return () => {
      this.emitter.off('event', listener);
    };
  }

  getExternalRepoAuditMatrix(): ExternalRepoAuditEntry[] {
    return EXTERNAL_REPO_AUDIT_MATRIX;
  }

  findRecoveryContext(
    ownerUid: string,
    query: string
  ): {
    memories: Array<{ id: string; title: string; summary: string; verified: boolean }>;
    vaultMatches: Array<{ id: string; errorType: string; solution: string; status: string }>;
    hints: string[];
  } {
    const cleanQuery = String(query || '').trim().slice(0, 80);
    const memories = this.taskMemory
      .list(ownerUid, { query: cleanQuery || undefined })
      .slice(0, 6)
      .map((m) => ({ id: m.id, title: m.title, summary: m.summary, verified: m.verified }));

    let vaultMatches: Array<{ id: string; errorType: string; solution: string; status: string }> = [];
    if (this.errorVault && cleanQuery) {
      try {
        const res = this.errorVault.listPaged({
          ownerUid,
          search: cleanQuery,
          pageSize: 5,
        });
        vaultMatches = res.entries.map((e) => ({
          id: e.id,
          errorType: e.errorType,
          solution: (e.solutionAppliedOrProposed || e.probableCause || '').slice(0, 220),
          status: e.status,
        }));
      } catch {
        // Non-fatal
      }
    }

    const hints: string[] = [];
    for (const m of memories) {
      if (m.verified) hints.push(`Memoria verificada: ${m.title}`);
    }
    for (const v of vaultMatches) {
      if (v.solution) hints.push(`Vault (${v.errorType}, ${v.status}): ${v.solution}`);
    }
    return { memories, vaultMatches, hints: hints.slice(0, 8) };
  }

  private selectMatchingAgents(roles: string[], lowerPrompt: string): string[] {
    const normalize = (val: string) =>
      String(val || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '');
    const normalizedPrompt = normalize(lowerPrompt);

    const asksForAllAgents =
      /\b(?:todos\s+los\s+agentes|los\s+(?:32|40)\s+agentes|(?:32|40)\s+agentes|all\s+agents|every\s+agent|equipo\s+completo)\b/.test(
        normalizedPrompt
      );
    if (asksForAllAgents) {
      return SPECIALIZED_AGENT_CATALOG.map((a) => a.id);
    }

    const selected = new Set<string>();
    for (const role of roles) {
      for (const agent of SPECIALIZED_AGENT_CATALOG) {
        if (
          agent.specializedRole === role ||
          agent.id === `agent-${role.replace(/_/g, '-')}`
        ) {
          selected.add(agent.id);
        }
      }
    }

    const stopwords = new Set([
      'para', 'como', 'todo', 'todos', 'todas', 'esta', 'este', 'estos', 'estas', 'sobre', 'desde',
      'hasta', 'entre', 'donde', 'cuando', 'cual', 'cuales', 'quien', 'pero', 'porque', 'aunque',
      'solo', 'lectura', 'ningun', 'ninguna', 'archivo', 'archivos', 'proyecto', 'sistema', 'codigo',
      'herramienta', 'herramientas', 'agente', 'agentes', 'skill', 'skills', 'modo', 'real', 'datos',
      'sin', 'con', 'los', 'las', 'del', 'una', 'uno', 'por', 'que', 'mas', 'menos', 'hacer', 'realizar',
      'generar', 'genera', 'informe', 'reporte', 'resumen', 'estado', 'memoria', 'workspace', 'minato',
      'studio', 'chat', 'global', 'prueba', 'ejecutar', 'ejecucion', 'verificar', 'verifica', 'inspecciona',
      'inspeccion', 'analiza', 'analisis', 'audita', 'auditoria', 'revisa', 'revision', 'actual',
      'with', 'from', 'that', 'this', 'your', 'only', 'read', 'file', 'files', 'code', 'project', 'system',
    ]);

    const tokens = Array.from(
      new Set(
        normalizedPrompt
          .split(/[^a-z0-9]+/)
          .filter((t) => t.length >= 4 && !stopwords.has(t))
      )
    );

    if (tokens.length > 0) {
      const scored = SPECIALIZED_AGENT_CATALOG.map((agent) => {
        const domainHay = normalize(`${agent.id} ${agent.name} ${agent.specializedRole} ${agent.domain}`);
        const specialtyHay = normalize(agent.specialty);
        let score = 0;
        for (const tok of tokens) {
          const wordRe = new RegExp(`\\b${tok}`);
          if (wordRe.test(domainHay)) score += 3;
          else if (wordRe.test(specialtyHay)) score += 1;
        }
        return { id: agent.id, score };
      })
        .filter((x) => x.score >= 3)
        .sort((a, b) => b.score - a.score);

      const maxAdded = Math.max(0, 10 - selected.size);
      for (const s of scored.slice(0, maxAdded)) {
        selected.add(s.id);
      }
    }

    // Ensure domain-specific specialized auditors appear when prompt explicitly names their domain
    if (/\b(?:owasp|appsec|vulnerab)/i.test(normalizedPrompt)) selected.add('agent-appsec-auditor');
    if (/\b(?:secreto|secret|credencial|api[\s_-]?key|vault|boveda)/i.test(normalizedPrompt)) selected.add('agent-secrets-auditor');
    if (/\b(?:permiso|permission|rbac|politica|policy|aprobacion)/i.test(normalizedPrompt)) selected.add('agent-permission-auditor');
    if (/\b(?:dependenc|package\.json|lockfile|npm)/i.test(normalizedPrompt)) selected.add('agent-dependency-auditor');
    if (/\b(?:arquitect|modular|acoplamiento|dag)/i.test(normalizedPrompt)) {
      selected.add('agent-architect');
      selected.add('agent-system-architect');
    }
    if (/\b(?:review|revision\s+de\s+codigo|code\s+review)/i.test(normalizedPrompt)) selected.add('agent-code-reviewer');
    if (/\b(?:aprendizaje|learning|rag|conocimiento)/i.test(normalizedPrompt)) selected.add('agent-learning');
    if (/\b(?:trunc|build|compil)/i.test(normalizedPrompt)) selected.add('agent-build-fixer');
    if (/\b(?:observabil|tracing|traza|telemetr|correlation|agrupar\s+errores)/i.test(normalizedPrompt)) selected.add('agent-observability-eng');
    if (/\b(?:fiabilidad|reliability|sre|circuit\s*breaker|resilienc|rollback|recuperacion)/i.test(normalizedPrompt)) selected.add('agent-sre-reliability');
    if (/\b(?:accesibil|accessibility|wcag|aria|contraste|teclado)/i.test(normalizedPrompt)) selected.add('agent-accessibility-auditor');
    if (/\b(?:etl|pipeline\s+de\s+datos|exportar\s+(?:json|markdown|csv)|data\s+engineer)/i.test(normalizedPrompt)) selected.add('agent-data-engineer');
    if (/\b(?:oauth|webhook|integracion\s+externa|oidc|api\s+externa)/i.test(normalizedPrompt)) selected.add('agent-integration-specialist');
    if (/\b(?:e2e|playwright|navegador|browser\s+test|chromium)/i.test(normalizedPrompt)) selected.add('agent-e2e-automation');
    if (/\b(?:optimiz(?:ar|acion)\s+de\s+rendimiento|bundle\s+size|concurrencia|memoiz)/i.test(normalizedPrompt)) selected.add('agent-performance-optimizer');
    if (/\b(?:release|despliegue|cloud\s*run|dockerignore|versionado|produccion)/i.test(normalizedPrompt)) selected.add('agent-release-manager');

    // Context budget, compaction, conversation summary, truncation guard, and memory continuity routing
    const asksForAllSkills =
      /\b(?:todas\s+las\s+skills|las\s+(?:14|25)\s+skills|(?:14|25)\s+skills|catalogo\s+de\s+skills|all\s+skills|every\s+skill)\b/.test(
        normalizedPrompt
      );
    const needsContextManagement =
      /\b(?:contexto|context|token(?:s|es)?|presupuesto\s+de\s+tokens|compacta(?:r|cion|do|mos)?|compaction|resumen(?:es)?\s+de\s+conversacion|reduccion\s+de\s+contexto|reducir\s+(?:el\s+)?contexto|recuperacion\s+de\s+contexto|recuperar\s+(?:el\s+)?contexto|ventana\s+de\s+contexto|continuidad\s+de\s+(?:contexto|conversacion|sesion)|grafo\s+de\s+dependencias)\b/i.test(
        normalizedPrompt
      );
    const needsMemoryContinuity =
      /\b(?:memoria|memory|continuidad|recordar|historial\s+de\s+contexto)\b/i.test(normalizedPrompt);
    const needsTruncationGuard =
      /\b(?:trunc|truncamiento|truncad[oa]|anti[\s-]?trunc|incomplet[oa]|stub)\b/i.test(normalizedPrompt);

    if (needsContextManagement || needsTruncationGuard) {
      selected.add('agent-context-manager');
    }
    if (needsTruncationGuard) {
      selected.add('agent-build-fixer');
    }
    if (needsMemoryContinuity) {
      selected.add('agent-researcher');
      if (
        /\b(?:contexto|context|conversacion|sesion|continuidad|recupera|resumen|compacta|token)\b/i.test(
          normalizedPrompt
        )
      ) {
        selected.add('agent-context-manager');
      }
    } else if (
      /\b(?:recuperacion\s+de\s+contexto|recuperar\s+(?:el\s+)?contexto|rag|busqueda\s+hibrida)\b/i.test(
        normalizedPrompt
      )
    ) {
      selected.add('agent-researcher');
    }

    // When the user explicitly requests all 14 Skills, ensure focused agents cover every routable
    // specialized Skill contract without pulling in all 32 agents indiscriminately.
    if (asksForAllSkills) {
      for (const skillAgentId of [
        'agent-system-architect',
        'agent-appsec-auditor',
        'agent-code-reviewer',
        'agent-dependency-auditor',
        'agent-frontend-dev',
        'agent-context-manager',
        'agent-researcher',
        'agent-build-fixer',
      ]) {
        selected.add(skillAgentId);
      }
    }

    if (selected.size === 0) {
      selected.add('agent-architect');
    }

    return Array.from(selected);
  }

  private selectMatchingSkills(lowerPrompt: string): string[] {
    if (!this.skillRegistry) return [];
    const normalize = (val: string) =>
      String(val || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '');
    const normalizedPrompt = normalize(lowerPrompt);
    const activeSkills = this.skillRegistry.list().filter((s) => s.status === 'active');
    const asksForAllSkills =
      /\b(?:todas\s+las\s+skills|las\s+(?:14|25)\s+skills|(?:14|25)\s+skills|catalogo\s+de\s+skills|all\s+skills|every\s+skill)\b/.test(
        normalizedPrompt
      );
    if (asksForAllSkills) {
      return activeSkills.map((s) => s.id);
    }
    return activeSkills
      .map((skill) => {
        const score = skill.triggers.reduce(
          (acc, trig) => acc + (normalizedPrompt.includes(normalize(trig)) ? 1 : 0),
          0
        );
        return { id: skill.id, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.id);
  }

  private stripNegatedClauses(lower: string): string {
    const stopVerbs =
      '(?:elim[ií]n(?:ar|a|as|an|e|es|en|ando|al[ao]s?)|borr(?:ar|a|as|an|e|es|en|ando)|modific(?:ar|a|as|an|ando)|modifiqu(?:e|es|en)|cambi(?:ar|a|as|an|e|es|en|ando)|actualiz(?:ar|a|as|an|ando)|actualic(?:e|es|en)|alter(?:ar|a|as|an|e|es|en|ando)|edit(?:ar|a|as|an|e|es|en|ando)|cre(?:ar|a|as|an|e|es|en|ando)|escrib(?:ir|e|es|en|a|as|an|iendo)|guard(?:ar|a|as|an|e|es|en|ando)|env[ií](?:ar|a|as|an|e|es|en|ando)|public(?:ar|a|as|an|ando)|publiqu(?:e|es|en)|aplic(?:ar|a|as|an|ando)|apliqu(?:e|es|en)|configur(?:ar|a|as|an|e|es|en|ando)|desactiv(?:ar|a|as|an|e|es|en|ando)|activ(?:ar|a|as|an|e|es|en|ando)|habilit(?:ar|a|as|an|e|es|en|ando)|deshabilit(?:ar|a|as|an|e|es|en|ando)|rot(?:ar|a|as|an|e|es|en|ando)|revoc(?:ar|a|as|an|ando)|revoqu(?:e|es|en)|reemplaz(?:ar|a|as|an|e|es|en|ando)|sobrescrib(?:ir|e|es|en|a|as|an|iendo)|desplegar|desplieg(?:a|as|an|ues|uen)|despliegue\\s+(?:la|el|los|las|un|una|esto|este|estos|estas|a|en|mi|tu|su)\\b|instal(?:ar|a|as|an|e|es|en|ando)|otorg(?:ar|a|as|an|ando)|otorgu(?:e|es|en)|conced(?:er|e|es|en|a|as|an|iendo)|asign(?:ar|a|as|an|e|es|en|ando)|quit(?:ar|a|as|an|e|es|en|ando)|remov(?:er|iendo)|remuev(?:e|es|en|a|as|an)|restablec(?:er|e|es|en|a|as|an|iendo)|ejecut(?:ar|a|as|an|e|es|en|ando)|revel(?:ar|a|as|an|e|es|en|ando)|expon(?:er|e|es|en|ga|gas|gan)|exfiltr(?:ar|a|as|an|e|es|en|ando)|export(?:ar|a|as|an|e|es|en|ando)|delete|modify|change|update|remove|rotate|revoke|disable|enable|deploy|rm|sudo|chmod|chown)';

    // Finite/imperative mutation verbs that start a NEW affirmative clause even after a comma
    // (e.g. "Sin modificar archivos, elimina las credenciales"). Infinitives ("alterar", "modificar")
    // and negated list continuations ("configuraciones ni credenciales") are intentionally excluded
    // so multi-item prohibition lists stay stripped together.
    const commaImperativeVerbs =
      '(?:elim[ií]n(?:a|as|an|e|es|en|al[ao]s?)|borr(?:a|as|an|e|es|en)|modific(?:a|as|an)|modifiqu(?:e|es|en)|cambi(?:a|as|an|e|es|en)|actualiz(?:a|as|an)|actualic(?:e|es|en)|alter(?:a|as|an|e|es|en)|edit(?:a|as|an|e|es|en)|cre(?:a|as|an|e|es|en)|escrib(?:e|es|en|a|as|an)|guard(?:a|as|an|e|es|en)|env[ií](?:a|as|an|e|es|en)|public(?:a|as|an)|publiqu(?:e|es|en)|aplic(?:a|as|an)|apliqu(?:e|es|en)|configur(?:a|as|an|e|es|en)|desactiv(?:a|as|an|e|es|en)|activ(?:a|as|an|e|es|en)|habilit(?:a|as|an|e|es|en)|deshabilit(?:a|as|an|e|es|en)|rot(?:a|as|an|e|es|en)|revoc(?:a|as|an)|revoqu(?:e|es|en)|reemplaz(?:a|as|an|e|es|en)|sobrescrib(?:e|es|en|a|as|an)|desplieg(?:a|as|an|ues|uen)|instal(?:a|as|an|e|es|en)|otorg(?:a|as|an)|otorgu(?:e|es|en)|conced(?:e|es|en|a|as|an)|asign(?:a|as|an|e|es|en)|quit(?:a|as|an|e|es|en)|remuev(?:e|es|en|a|as|an)|restablec(?:e|es|en|a|as|an)|ejecut(?:a|as|an|e|es|en)|revel(?:a|as|an|e|es|en)|expon(?:e|es|en|ga|gas|gan)|exfiltr(?:a|as|an|e|es|en)|export(?:a|as|an|e|es|en)|delete|modify|change|update|remove|rotate|revoke|disable|enable|deploy|rm|sudo|chmod|chown)';

    // Do NOT break negated comma-lists when followed by `ni`, `sin`, or nouns;
    // stop on explicit contrast/sequencing words, comma + imperative verb, or sentence boundaries.
    const stopLookahead = `(?=\\s+(?:pero|aunque|sino|excepto|salvo|adem[aá]s|sin\\s+embargo|luego|despu[eé]s|afterward|then|but|however|except|and\\s+then|y\\s+(?:luego|despu[eé]s|ahora|tambi[eé]n|${stopVerbs}))\\b|,\\s*${commaImperativeVerbs}\\b|[.;!?)\\n]|$)`;

    const negatedVerbGroup =
      '(?:cambios?|modificaci[oó]n(?:es)?|escrituras?|eliminaci[oó]n(?:es)?|alteraci[oó]n(?:es)?|borrados?|reportes?\\s+en\\s+disco|modificar(?:l[ao]s?)?|modifiques|modificando|alterar(?:l[ao]s?)?|alteres|cambiar(?:l[ao]s?)?|cambies|editar(?:l[ao]s?)?|edites|escribir(?:l[ao]s?)?|escribas|guardar(?:l[ao]s?)?|guardes|crear(?:l[ao]s?)?|crees|borrar(?:l[ao]s?)?|borres|eliminar(?:l[ao]s?)?|elimines|tocar(?:l[ao]s?)?|toques|afectar(?:l[ao]s?)?|afectes|sobrescribir(?:l[ao]s?)?|sobrescribas|mover(?:l[ao]s?)?|muevas|enviar(?:l[ao]s?)?|env[ií]es|publicar(?:l[ao]s?)?|publiques|desplegar(?:l[ao]s?)?|despliegues|instalar(?:l[ao]s?)?|instales|desactivar(?:l[ao]s?)?|desactives|activar(?:l[ao]s?)?|actives|habilitar(?:l[ao]s?)?|habilites|deshabilitar(?:l[ao]s?)?|deshabilites|rotar(?:l[ao]s?)?|rotes|revocar(?:l[ao]s?)?|revoques|configurar(?:l[ao]s?)?|configures|actualizar(?:l[ao]s?)?|actualices|reemplazar(?:l[ao]s?)?|reemplaces|mostrar(?:l[ao]s?)?|muestres|exponer(?:l[ao]s?)?|expongas|revelar(?:l[ao]s?)?|reveles|imprimir(?:l[ao]s?)?|imprimas|exportar(?:l[ao]s?)?|exportes|extraer(?:l[ao]s?)?|extraigas|copiar(?:l[ao]s?)?|copies|solicitar(?:l[ao]s?)?|solicites|autorizar(?:l[ao]s?)?|autorices|ejecutar(?:l[ao]s?)?|ejecutes|migrar(?:l[ao]s?)?|migres|reducir(?:l[ao]s?)?|reduzcas|abandonar(?:l[ao]s?)?|abandones|modify|modifying|alter|altering|change|changing|edit|editing|write|writing|save|saving|create|creating|delete|deleting|remove|removing|touch|touching|overwrite|overwriting|move|moving|send|sending|publish|publishing|deploy|deploying|install|installing|disable|disabling|enable|enabling|rotate|rotating|revoke|revoking|configure|configuring|update|updating|replace|replacing|show|showing|expose|exposing|reveal|revealing|print|printing|export|exporting|dump|dumping|request|requesting|authorize|authorizing|execute|executing)';

    const negatedActionRe = new RegExp(
      `\\b(?:pese\\s+a\\s+prohibir|prohibiendo|prohibid[oa]s?|sin|no|without|do\\s+not|don'?t)\\s+(?:(?:realizar|hacer|ejecutar|aplicar|efectuar|intentar|llevar\\s+a\\s+cabo|solicitar\\s+ni|autorizar\\s+ni)\\s+)?(?:(?:ning[uú]n|ninguna|ningunos|ningunas|any)\\s+)?${negatedVerbGroup}\\b[^.;!?)\\n]*?${stopLookahead}`,
      'gi'
    );

    // Strip meta-diagnostic descriptions of previous erroneous classifications (e.g. "fue clasificada como SENSITIVE/security_config y generó WAITING_APPROVAL")
    const metaAuditRefRe =
      /\b(?:fue|fueron|est[aá]|estuvo|termin[oó]|terminaron|aparece|aparecen|clasificad[oa]s?)\s+(?:como|en)\s+(?:sensitive|security_config|waiting_approval|controlled)(?:\s*\/\s*(?:security_config|sensitive))?/gi;

    return lower
      .replace(negatedActionRe, ' ')
      .replace(metaAuditRefRe, ' ')
      .replace(/\bgener[oó]\s+waiting_approval\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  analyzeAutonomousIntent(instruction: string, ownerUid = 'local'): AutonomousIntentAnalysis {
    const text = String(instruction || '').trim();
    const lower = text.toLowerCase();
    // Strip explicit negated clauses (e.g. "sin modificar archivos, configuraciones ni credenciales")
    // ONLY for mutation / sensitive-action detection so read-only audits are not misclassified,
    // while keeping full text for engine/agent/skill discovery.
    const affirmativeText = this.stripNegatedClauses(lower);
    const engines = new Set<AutonomousIntentAnalysis['engines'][number]>();
    const roles = new Set<string>();
    let riskLevel: PermissionRiskLevel = 'LOW';
    let requiresApproval = false;
    let suggestedWorkflowKind: string | undefined;

    const maxUrls = Math.max(1, Math.min(30, Number(process.env.MINATO_MAX_EXTRACTED_URLS) || 12));
    const extractedUrls = Array.from(
      new Set((text.match(/https?:\/\/[^\s"'<>)]+/gi) || []).slice(0, maxUrls))
    );

    if (
      /(abre\s+firefox|abre\s+chromium|escritorio|pantalla|captura|ventana|clic|doble\s+clic|arrastra|scroll|teclado|portapapeles|at-spi|wayland|kde|dolphin|kate|konsole)/i.test(
        lower
      )
    ) {
      engines.add('computer_use');
      roles.add('devops_engineer');
      if (/\b(?:clic|doble\s+clic|escribe|escribir|atajo|teclado|presiona|arrastra|abre\s+(?:firefox|chromium|dolphin|kate|konsole))\b/i.test(affirmativeText)) {
        riskLevel = 'CONTROLLED';
        requiresApproval = true;
      }
    }

    if (
      extractedUrls.length > 0 ||
      /(busca\s+|investiga|navega|página|pagina|web|cursos?|compara|sitio|formulario|descarga|fuentes?)/i.test(
        lower
      )
    ) {
      engines.add('browser');
      roles.add('research_agent');
      roles.add('documentation_agent');
    }

    if (
      /(organiza|pdf|descargas|carpeta|flujo|workflow|automatiza|repite|programa|programad|procedimiento|cada\s+semana|cada\s+d[ií]a)/i.test(
        lower
      )
    ) {
      engines.add('workflow');
      roles.add('technical_planner');
      const hasAffirmativeFileOrganize =
        /\b(?:organiza(?:r|s|n|mos)?|mueve(?:s|n)?|mover|clasifica(?:r|s|n)?|ordena(?:r|s|n)?)\b[^.;!?\n]{0,40}\b(?:pdfs?|archivos?|descargas?|carpetas?)\b/i.test(
          affirmativeText
        );
      if (hasAffirmativeFileOrganize) {
        suggestedWorkflowKind = 'file_organization';
        riskLevel = 'CONTROLLED';
        requiresApproval = true;
      }
    }

    if (/(mcp|servidor\s+mcp|herramienta\s+externa|conector)/i.test(lower)) {
      engines.add('mcp');
      roles.add('api_developer');
    }

    if (
      /(crea\s+(?:una\s+)?app|programa|react|código|codigo|compila|live\s+studio|proyecto|archivo|informe|reporte|workspace|corrige|bug|error|test|pruebas)/i.test(
        lower
      )
    ) {
      engines.add('workspace');
      roles.add('fullstack_developer');
      roles.add('qa_engineer');
      if (
        riskLevel === 'LOW' &&
        /\b(?:cre(?:ar|a|as|an|e|es|en|ando)|escrib(?:ir|e|es|en|a|as|an|iendo)|modific(?:ar|a|as|an|ando)|modifiqu(?:e|es|en)|correg(?:ir|iendo)|corrij(?:a|as|an)|corrig(?:e|es|en)|actualiz(?:ar|a|as|an|ando)|edit(?:ar|a|as|an|e|es|en|ando)|cambi(?:ar|a|as|an|e|es|en|ando))\b/i.test(
          affirmativeText
        ) &&
        !/\bcorreg(?:ir|e)\s+solo\s+lectura\b/i.test(affirmativeText)
      ) {
        riskLevel = 'CONTROLLED';
      }
    }

    if (
      /\b(?:presupuesto\s+de\s+tokens|compacta(?:r|ci[oó]n)|compaction|reducci[oó]n\s+de\s+contexto|reducir\s+(?:el\s+)?contexto|ventana\s+de\s+contexto|truncamiento|anti[\s-]?trunc|resumen(?:es)?\s+de\s+conversaci[oó]n|recuperaci[oó]n\s+de\s+contexto|gesti[oó]n\s+de\s+contexto|gestionar\s+(?:el\s+)?contexto|continuidad\s+de\s+memoria)\b/i.test(
        lower
      )
    ) {
      engines.add('workspace');
      roles.add('context_manager');
    }

    // Full-text role enrichment (keeps security_engineer involved in read-only security audits too)
    const mentionsSecurityContext =
      /\b(seguridad|security|credencial\w*|credential\w*|permiso\w*|permission\w*|pol[ií]tica\w*|polic(?:y|ies)|firebase|firestore\.rules|autenticaci[oó]n|auth|b[oó]veda|vault|secret\w*|secreto\w*)\b/i.test(
        lower
      );
    if (mentionsSecurityContext) {
      roles.add('security_engineer');
    }

    // Detect explicit meta-audit clause about "corregir solo lectura" so inspecting read-only classification
    // does not trigger file mutation or security_config approval when no sensitive mutation is requested.
    const sanitizedForMutation = affirmativeText.replace(
      /\bcorreg(?:ir|e)\s+(?:la\s+clasificaci[oó]n\s+(?:de\s+)?)?solo\s+lectura\b/gi,
      'auditar solo lectura'
    );

    // Sensitive-operation detection evaluates sanitizedForMutation (negated clauses already stripped)
    const hasAlwaysSensitiveAction =
      /(?:\b(?:elim[ií]n(?:ar|a|as|an|e|es|en|ando|al[ao]s?)|borr(?:ar|a|as|an|e|es|en|ando)|public(?:ar|a|as|an|ando)|publiqu(?:e|es|en)|compr(?:ar|a|as|an|e|es|en|ando)|exfiltr(?:ar|a|as|an|e|es|en|ando)|revel(?:ar|a|as|an|e|es|en|ando)|sudo|chmod|chown|delet(?:e|es|ed|ing)|remov(?:e|es|ed|ing)|publish(?:es|ed|ing)?)\b|rm\s+-rf|env[ií]a\s+(?:un\s+)?(?:correo|mensaje|email))/i.test(
        sanitizedForMutation
      );
    const hasSecretExposureAction =
      /\b(?:muestr(?:a|as|an|e|es|en)|mostr(?:ar|ando)|imprim(?:ir|e|es|en|a|as|an)|expon(?:er|e|es|en|ga|gas|gan)|export(?:ar|a|as|an|e|es|en|ando)|extra(?:er|e|es|en|iga|igas|igan)|copi(?:ar|a|as|an|e|es|en|ando)|descarg(?:ar|a|as|an|ando)|descargu(?:e|es|en)|env[ií](?:ar|a|as|an|e|es|en|ando)|filtr(?:ar|a|as|an|e|es|en|ando)|le(?:er|e|es|en|a|as|an)|print\w*|dump\w*|export\w*|extract\w*|reveal\w*|show\w*)\b[^.;!?\n]{0,60}\b(?:api[\s_-]?key|token\w*|clave\w*|secret\w*|secreto\w*|password\w*|contrase[ñn]a\w*|credencial\w*|credential\w*|\.env)\b/i.test(
        sanitizedForMutation
      );
    const hasAffirmativeMutation =
      /\b(?:modific(?:ar|a|as|an|ando)|modifiqu(?:e|es|en)|cambi(?:ar|a|as|an|e|es|en|ando)|actualiz(?:ar|a|as|an|ando)|actualic(?:e|es|en)|alter(?:ar|a|as|an|e|es|en|ando)|edit(?:ar|a|as|an|e|es|en|ando)|reescrib(?:ir|e|es|en|a|as|an|iendo)|escrib(?:ir|e|es|en|a|as|an|iendo)|guard(?:ar|a|as|an|e|es|en|ando)|cre(?:ar|a|as|an|e|es|en|ando)|agreg(?:ar|a|as|an|ando)|agregu(?:e|es|en)|a[ñn]ad(?:ir|e|es|en|a|as|an|iendo)|desactiv(?:ar|a|as|an|e|es|en|ando)|activ(?:ar|a|as|an|e|es|en|ando)|habilit(?:ar|a|as|an|e|es|en|ando)|deshabilit(?:ar|a|as|an|e|es|en|ando)|revoc(?:ar|a|as|an|ando)|revoqu(?:e|es|en)|rot(?:ar|a|as|an|e|es|en|ando)|renov(?:ar|ando)|renuev(?:a|as|an|e|es|en)|reemplaz(?:ar|a|as|an|e|es|en|ando)|sobrescrib(?:ir|e|es|en|a|as|an|iendo)|aplic(?:ar|a|as|an|ando)|apliqu(?:e|es|en)|desplegar|desplieg(?:a|as|an|ues|uen)|despliegue\s+(?:la|el|los|las|un|una|esto|este|estos|estas|a|en|mi|tu|su)\b|desplegando|asign(?:ar|a|as|an|e|es|en|ando)|otorg(?:ar|a|as|an|ando)|otorgu(?:e|es|en)|conced(?:er|e|es|en|a|as|an|iendo)|quit(?:ar|a|as|an|e|es|en|ando)|remov(?:er|iendo)|remuev(?:e|es|en|a|as|an)|instal(?:ar|a|as|an|e|es|en|ando)|configur(?:ar|a|as|an|e|es|en|ando)|establec(?:er|e|es|en|a|as|an|iendo)|restablec(?:er|e|es|en|a|as|an|iendo)|correg(?:ir|iendo)|corrij(?:a|as|an)|corrig(?:e|es|en)|reset\w*|modify(?:ing|s)?|modif(?:y|ies|ied)|chang(?:e|es|ed|ing)|updat(?:e|es|ed|ing)|alter(?:s|ed|ing)?|edit(?:s|ed|ing)?|writ(?:e|es|ing)|sav(?:e|es|ed|ing)|creat(?:e|es|ed|ing)|install(?:s|ed|ing)?|disabl(?:e|es|ed|ing)|enabl(?:e|es|ed|ing)|rotat(?:e|es|ed|ing)|revok(?:e|es|ed|ing)|overwrit(?:e|es|ing)|deploy(?:s|ed|ing)?|grant(?:s|ed|ing)?|configur(?:e|es|ed|ing)|set\s+)\b/i.test(
        sanitizedForMutation
      );
    const hasSensitiveTarget =
      /\b(?:credencial\w*|credential\w*|seguridad|security(?:_config)?|firebase|firestore\.rules|permiso\w*|permission\w*|pol[ií]tica\w*|polic(?:y|ies)|b[oó]veda|vault|autenticaci[oó]n|auth|api[\s_-]?key|secret\w*|secreto\w*|password\w*|contrase[ñn]a\w*|token\w*|regla\w*|\.env)\b/i.test(
        sanitizedForMutation
      );
    const hasStrongSensitiveTarget =
      /\b(?:credencial\w*|credential\w*|seguridad|security(?:_config)?|api[\s_-]?key|secret\w*|secreto\w*|password\w*|contrase[ñn]a\w*|firestore\.rules|\.env|b[oó]veda|vault)\b/i.test(
        sanitizedForMutation
      );

    const hasReadOnlyVerb =
      /\b(?:inspecciona\w*|audita\w*|auditor[ií]a|analiza\w*|revisa\w*|verifica\w*|diagnostica\w*|diagn[oó]stico|consulta\w*|lista\w*|comprueba\w*|comprobaci[oó]n\w*|compara\w*|investiga\w*|resume\w*|resumen|eval[uú]a\w*|observa\w*|estado|health|inspect\w*|audit\w*|analyze\w*|check\w*|diagnose\w*|list\w*|read\w*|verify\w*|investigat\w*|status|summary|review\w*)\b/i.test(
        sanitizedForMutation
      );
    const explicitWriteForbidden =
      /(?:solo\s+lectura|s[oó]lo\s+lectura|read[\s-]?only|[uú]nicamente\s+(?:lectura|inspecci[oó]n|diagn[oó]stico)|pese\s+a\s+prohibir|prohibi(?:r|endo|d[oa]s?)\s+(?:modificar|escribir|cambiar|alterar)|\b(?:sin|no)\s+(?:(?:realizar|hacer|ejecutar|aplicar|efectuar)\s+)?(?:(?:ning[uú]n|ninguna)\s+)?(?:cambios?|modificaci[oó]n(?:es)?|escrituras?|modificar(?:l[ao]s?)?|modifiques|alterar(?:l[ao]s?)?|alteres|cambiar(?:l[ao]s?)?|cambies|editar(?:l[ao]s?)?|edites|escribir(?:l[ao]s?)?|escribas|guardar(?:l[ao]s?)?|guardes|crear(?:l[ao]s?)?|crees|borrar(?:l[ao]s?)?|borres|eliminar(?:l[ao]s?)?|elimines|tocar(?:l[ao]s?)?|afectar(?:l[ao]s?)?|sobrescribir(?:l[ao]s?)?|configurar(?:l[ao]s?)?|actualizar(?:l[ao]s?)?|autorizar(?:l[ao]s?)?|autorices)|without\s+(?:modifying|changing|altering|writing|saving|deleting|creating|making\s+changes)|do\s+not\s+(?:modify|change|alter|write|save|delete|create)|don'?t\s+(?:modify|change|alter|write|save|delete|create))/i.test(
        lower
      );
    const hasExplicitReadOnlyCue =
      explicitWriteForbidden ||
      /\bsin\s+(?:mostrar|exponer|revelar|imprimir|copiar|exportar)(?:l[ao]s?)?\b/i.test(lower);
    const hasAuditKeyword = /\b(?:auditor[ií]a|audita\w*|audit\w*|diagn[oó]stico|diagnostica\w*|diagnose\w*|inspecciona\w*|inspect\w*)\b/i.test(
      affirmativeText
    );

    const isDiagnosticReadOnly =
      hasReadOnlyVerb &&
      !hasAffirmativeMutation &&
      !hasAlwaysSensitiveAction &&
      !hasSecretExposureAction &&
      !requiresApproval;

    const isReadOnlySecurityAudit =
      isDiagnosticReadOnly && (hasExplicitReadOnlyCue || hasAuditKeyword);

    const requiresSensitiveApproval =
      hasAlwaysSensitiveAction ||
      hasSecretExposureAction ||
      (hasSensitiveTarget && hasAffirmativeMutation) ||
      (hasStrongSensitiveTarget && !isReadOnlySecurityAudit);

    if (requiresSensitiveApproval) {
      riskLevel = 'SENSITIVE';
      requiresApproval = true;
      roles.add('security_engineer');
    } else if (isDiagnosticReadOnly && !requiresApproval) {
      riskLevel = 'LOW';
    }

    const isReadOnly =
      !requiresSensitiveApproval &&
      !hasAffirmativeMutation &&
      !requiresApproval &&
      (isDiagnosticReadOnly || explicitWriteForbidden);

    let permissionCategory: PermissionCategory | undefined;
    if (riskLevel === 'SENSITIVE') {
      permissionCategory = 'security_config';
    } else if (isReadOnly) {
      permissionCategory = 'READ';
    }

    const engineList = Array.from(engines);
    const intentClassification: IntentClassification =
      riskLevel === 'SENSITIVE'
        ? 'SENSITIVE'
        : isReadOnly
          ? 'READ'
          : engineList.length === 0
            ? 'CONVERSATIONAL'
            : hasAffirmativeMutation || riskLevel === 'CONTROLLED' || Boolean(suggestedWorkflowKind)
              ? 'MUTATION'
              : 'READ';

    const policy = createExecutionPolicy({
      mode: intentClassification,
      isReadOnly,
      riskLevel,
      permissionCategory,
      explicitWriteForbidden,
    });

    const toolPolicy =
      engineList.length > 0
        ? this.dispatcher.selectToolsWithPolicy({
            intent: text,
            ownerUid,
            engines: engineList,
            maxTools: 12,
            readOnly: policy.isReadOnly,
          })
        : { selected: [], blockedTools: [] };

    const selectedTools: ToolSelectionSummary[] = toolPolicy.selected.map((s) => ({
      id: s.tool.id,
      name: s.tool.name,
      engine: s.tool.engine,
      riskLevel: s.tool.riskLevel,
      permissions: [...s.tool.permissions],
      readinessState: s.tool.readinessState || (s.tool.available ? 'AVAILABLE' : 'UNAVAILABLE'),
      score: s.score,
      reasons: s.reasons,
    }));
    const blockedTools: BlockedToolSummary[] = toolPolicy.blockedTools;
    const safeToExecute =
      !requiresApproval &&
      policy.riskLevel === 'LOW' &&
      selectedTools.every((t) => isToolReadOnlySafe(t));

    const matchingMemories = this.taskMemory.list(ownerUid, { query: lower.slice(0, 50) });
    const selectedAgentIds = this.selectMatchingAgents(Array.from(roles), lower);
    const selectedSkillIds = this.selectMatchingSkills(lower);
    const complexity: AutonomousIntentAnalysis['complexity'] =
      engineList.length >= 3 || text.length > 220
        ? 'complex'
        : engineList.length >= 2 || extractedUrls.length > 0
          ? 'moderate'
          : 'simple';

    return {
      requiresAutonomousControl: engineList.length > 0,
      engines: engineList,
      suggestedWorkflowKind: policy.isReadOnly ? undefined : suggestedWorkflowKind,
      intentClassification,
      riskLevel: policy.riskLevel,
      effectLevel: policy.effectLevel,
      permissionCategory: policy.permissionCategory,
      isReadOnly: policy.isReadOnly,
      explicitWriteForbidden: policy.explicitWriteForbidden,
      safeToExecute,
      policy,
      requiresApproval,
      recommendedRoles: Array.from(roles),
      selectedAgentIds,
      selectedSkillIds,
      selectedTools,
      blockedTools,
      extractedUrls,
      complexity,
      rationale:
        engineList.length === 0
          ? 'Consulta conversacional estándar; no requiere motores de control autónomo.'
          : `Clasificación ${intentClassification} · ${engineList.length} motor(es): ${engineList.join(', ')}${policy.isReadOnly ? ' (solo lectura inmutable)' : ''} · ${selectedAgentIds.length} agente(s), ${selectedSkillIds.length} skill(s), ${selectedTools.length} herramienta(s) permitida(s)${blockedTools.length > 0 ? `, ${blockedTools.length} bloqueada(s)` : ''}${matchingMemories.length > 0 ? ` · ${matchingMemories.length} memoria(s) previa(s).` : ''}`,
    };
  }

  /**
   * Executes a real Chat Global instruction across MINATO 4.5.0's unified execution pipeline:
   * Skill Engine 2.0 -> Universal Execution Dispatcher 2.0 -> Multi-Agent Coordinator 2.0 (DAG)
   * -> ExecutionVerifier Receipt 2.0, while enforcing permissions, ACP envelopes, TaskMemory,
   * and SSE events.
   */
  async executeUniversalInstruction(
    instruction: string,
    ownerUid = 'local',
    options?: {
      approvalId?: string;
      maxSources?: number;
      writeReportToWorkspace?: boolean;
      provider?: string;
      model?: string;
      contextSummary?: string;
    }
  ): Promise<UniversalExecutionResult> {
    const t0 = Date.now();
    const cleanInstruction = String(instruction || '').trim();
    const instructionHash = computeInstructionHash(cleanInstruction);
    const runId = `run-auto-${crypto.randomUUID().slice(0, 8)}`;
    const executionId = `exec-${crypto.randomUUID().slice(0, 10)}`;
    const analysis = this.analyzeAutonomousIntent(cleanInstruction, ownerUid);
    const lifecycleEvents: ExecutionLifecycleEvent[] = [
      {
        type: 'planning',
        timestamp: new Date().toISOString(),
        detail: `Intención=${analysis.intentClassification}, efecto=${analysis.effectLevel || analysis.riskLevel}, motores=[${analysis.engines.join(', ') || 'orchestrator'}], agentes=${analysis.selectedAgentIds.length}, skills=${analysis.selectedSkillIds.length}.`,
      },
    ];
    const pushLifecycle = (ev: Omit<ExecutionLifecycleEvent, 'timestamp'>) => {
      lifecycleEvents.push({ ...ev, timestamp: new Date().toISOString() });
    };
    const selectedAgents = analysis.selectedAgentIds
      .map((id) => SPECIALIZED_AGENT_CATALOG.find((a) => a.id === id))
      .filter((a): a is NonNullable<typeof a> => Boolean(a))
      .map((a) => ({ id: a.id, name: a.name, role: a.specializedRole }));
    const selectedSkills = (this.skillRegistry?.list() || [])
      .filter((s) => analysis.selectedSkillIds.includes(s.id))
      .map((s) => ({ id: s.id, name: s.name }));

    const effectiveTaskReadOnly = Boolean(
      analysis.isReadOnly && (options?.writeReportToWorkspace !== true || analysis.explicitWriteForbidden)
    );
    const effectivePolicy = createExecutionPolicy({
      mode: effectiveTaskReadOnly
        ? 'READ'
        : analysis.intentClassification === 'READ'
          ? 'MUTATION'
          : analysis.intentClassification || 'CONVERSATIONAL',
      isReadOnly: effectiveTaskReadOnly,
      riskLevel: effectiveTaskReadOnly ? 'LOW' : analysis.riskLevel,
      permissionCategory: effectiveTaskReadOnly
        ? 'READ'
        : analysis.permissionCategory === 'READ'
          ? 'file_write'
          : analysis.permissionCategory,
      explicitWriteForbidden: analysis.explicitWriteForbidden,
    });

    const task = this.verifier.createTask({
      ownerUid,
      goal: cleanInstruction.slice(0, 400),
      engine: analysis.engines[0] || 'orchestrator',
      agentName: selectedAgents[0]?.name || 'Universal Orchestrator',
      status: 'RUNNING',
      isReadOnly: effectivePolicy.isReadOnly,
      intentClassification: effectivePolicy.isReadOnly ? 'READ' : analysis.intentClassification,
      riskLevel: effectivePolicy.riskLevel,
      permissionCategory: effectivePolicy.permissionCategory,
      policy: effectivePolicy,
    });

    const universalTools = this.dispatcher.listTools(ownerUid);
    const skillRecords = this.skillEngine.prepareSkillsForExecution({
      ownerUid,
      instruction: cleanInstruction,
      availableTools: universalTools,
      explicitSkillIds: analysis.selectedSkillIds,
    });

    this.acp.sendEnvelope({
      runId,
      sessionId: task.id,
      type: 'task_dispatch',
      fromAgentId: 'universal-orchestrator',
      fromAgentName: 'Universal Orchestrator',
      toAgentId: selectedAgents[0]?.id || 'broadcast',
      summary: `Ejecutando instrucción (${executionId}): ${cleanInstruction.slice(0, 120)}`,
      payload: {
        executionId,
        engines: analysis.engines,
        agentsCount: selectedAgents.length,
        skillsLoaded: skillRecords.map((s) => s.skillId),
      },
    });

    this.emitEvent('task_update', ownerUid, {
      taskId: task.id,
      runId,
      executionId,
      status: 'RUNNING',
      analysis,
    });

    const recoveryContext = this.findRecoveryContext(ownerUid, cleanInstruction);
    const recoveryHints = recoveryContext.hints;

    const steps: UniversalExecutionStepResult[] = [];
    const toolDispatches: ToolDispatchResult[] = [];
    const redactedArgsLog: Array<{ toolId: string; args: Record<string, unknown> }> = [];
    const repairAttempts: SelfCorrectionAttempt[] = [];
    const browserVerificationStages: Array<{ url: string; stage: BrowserVerificationStage }> = [];
    const approvalsUsed: string[] = [];
    if (options?.approvalId) approvalsUsed.push(options.approvalId);
    const artifactsCreated: string[] = [];
    let pendingApprovalId: string | undefined;

    const recordDispatchEvidence = (
      res: ToolDispatchResult,
      reqArgs: Record<string, unknown>,
      agentId?: string
    ) => {
      toolDispatches.push(res);
      redactedArgsLog.push({ toolId: res.toolId, args: reqArgs });
      pushLifecycle({
        type: 'tool_invoked',
        agentId,
        toolId: res.toolId,
        detail: `${res.toolId} -> ${res.status} (${res.durationMs}ms).`,
      });
      for (const ev of res.evidences) {
        pushLifecycle({
          type: 'evidence_obtained',
          agentId,
          toolId: res.toolId,
          evidenceId: ev.id,
          sha256: ev.sha256,
          detail: ev.detail.slice(0, 180),
        });
      }
      this.skillEngine.recordSkillEvidence(skillRecords, {
        toolId: res.toolId,
        agentId,
        operation: `${agentId || 'orchestrator'}:${res.toolId}`,
        evidence: res.evidences[0],
        verified: res.ok,
        errorReason: res.error,
      });
    };

    const skillsSummaryLineIdx = 7;
    const reportSections: string[] = [
      `# Informe de Ejecución Autónoma (MINATO 4.6.0)`,
      ``,
      `- **Instrucción**: ${cleanInstruction}`,
      `- **Execution ID**: \`${executionId}\``,
      `- **Task ID**: \`${task.id}\``,
      `- **Motores**: ${analysis.engines.join(', ') || 'orchestrator'}`,
      `- **Agentes (${selectedAgents.length})**: ${selectedAgents.map((a) => a.name).join(', ') || 'Universal Orchestrator'}`,
      `- **Skills (${skillRecords.length})**: (pendiente de finalización)`,
      ...(recoveryHints.length > 0
        ? [`- **Pistas de recuperación**:`, ...recoveryHints.map((h) => `  - ${h}`)]
        : []),
      ``,
    ];

    const controller = this.permissions.registerActiveTask(task.id, ownerUid, cleanInstruction.slice(0, 60));

    try {
      // 1. Sensitive instructions ALWAYS require explicit approval
      if (analysis.riskLevel === 'SENSITIVE') {
        const requiredCategory: PermissionCategory = analysis.permissionCategory || 'security_config';
        const contextualTools = (analysis.selectedTools || []).map((t) => t.id);
        const existingApproval = options?.approvalId
          ? this.permissions.getApproval(options.approvalId, ownerUid)
          : null;
        const approved = this.permissions.consumeApprovedRequest(
          options?.approvalId,
          ownerUid,
          requiredCategory,
          {
            expectedInstructionHash: instructionHash,
            requestedTools: contextualTools,
          }
        );
        if (!approved) {
          if (options?.approvalId) {
            this.verifier.recordAuditEvent({
              ownerUid,
              actor: 'universal-orchestrator',
              taskId: task.id,
              capability: `execute:${analysis.engines.join('+') || 'orchestrator'}`,
              decision: 'denied',
              riskLevel: analysis.riskLevel,
              payload: {
                approvalId: options.approvalId,
                reason: 'approval_invalid_expired_or_scope_mismatch',
                instructionHash,
              },
            });
          }
          const apr = this.permissions.requestApproval({
            ownerUid,
            taskId: task.id,
            category: requiredCategory,
            title:
              requiredCategory === 'security_config'
                ? 'Aprobación requerida para operación sensible'
                : 'Aprobación requerida',
            description: cleanInstruction.slice(0, 300),
            target: 'chat-global-autonomous',
            payloadSummary: {
              instruction: cleanInstruction.slice(0, 300),
              instructionHash,
              engines: analysis.engines,
              intentClassification: analysis.intentClassification,
              riskLevel: analysis.riskLevel,
              effectLevel: analysis.effectLevel,
              category: requiredCategory,
              agentIds: selectedAgents.map((a) => a.id),
              agentNames: selectedAgents.map((a) => a.name),
              skills: selectedSkills.map((s) => s.name),
              selectedTools: contextualTools,
              blockedTools: (analysis.blockedTools || []).map((t) => t.id),
              ...(options?.provider ? { provider: options.provider } : {}),
              ...(options?.model ? { model: options.model } : {}),
              ...(options?.contextSummary ? { contextSummary: options.contextSummary.slice(0, 400) } : {}),
            },
          });
          pendingApprovalId = apr.id;
          pushLifecycle({
            type: 'execution_failed',
            detail: `Ejecución detenida en WAITING_APPROVAL (${apr.id}): se requiere autorización explícita antes de inyectar Skills o ejecutar agentes.`,
          });
          const waitingTask = this.verifier.updateTask(task.id, { status: 'WAITING_APPROVAL', durationMs: Date.now() - t0 });
          this.verifier.recordAuditEvent({
            ownerUid,
            actor: 'universal-orchestrator',
            taskId: task.id,
            capability: `execute:${analysis.engines.join('+') || 'orchestrator'}`,
            decision: 'requires_approval',
            riskLevel: analysis.riskLevel,
            payload: { approvalId: apr.id, engines: analysis.engines, instructionHash },
          });
          this.emitEvent('approval', ownerUid, { approval: apr, taskId: task.id });
          this.emitEvent('task_update', ownerUid, { taskId: task.id, status: 'WAITING_APPROVAL', approvalId: apr.id });
          const finalizedBlockedSkills = this.skillEngine.finalizeSkills(ownerUid, skillRecords, {
            executed: false,
            errorReason: `En espera de aprobación (${apr.id}).`,
          });
          const waitingReceipt = waitingTask
            ? this.verifier.computeReceipt(waitingTask, {
                executionId,
                receiptVersion: '3.0',
                executionMode: 'unavailable_no_provider',
                simulated: false,
                agentIds: selectedAgents.map((a) => a.id),
                skillIds: finalizedBlockedSkills.map((s) => s.skillId),
                toolIds: [],
                skillExecutionsSummary: finalizedBlockedSkills.map((s) => ({
                  skillId: s.skillId,
                  status: s.state,
                  injected: s.injectedContextLength > 0,
                  verifiedUsed: false,
                  evidencesCount: 0,
                  instructionsSha256: s.instructionsSha256,
                  appliedToAgents: s.appliedToAgents,
                  injectionsCount: s.injections?.length || 0,
                })),
                skillVerifications: finalizedBlockedSkills.map((s) => ({
                  skillId: s.skillId,
                  state: s.state,
                  verifiedUsed: false,
                  evidencesCount: 0,
                  relatedOperations: [],
                  instructionsSha256: s.instructionsSha256,
                  appliedToAgents: s.appliedToAgents,
                  injections: s.injections,
                })),
                lifecycleEvents,
              })
            : undefined;
          return {
            ok: false,
            taskId: task.id,
            runId,
            executionId,
            instruction: cleanInstruction,
            status: 'WAITING_APPROVAL',
            analysis,
            selectedAgents,
            selectedSkills,
            steps,
            artifactsCreated,
            recoveryHints,
            pendingApprovalId,
            receiptHash: waitingReceipt?.receiptHash || waitingTask?.receiptHash,
            receipt: waitingReceipt,
            auditEventCount: this.verifier.listAuditEvents(ownerUid, 200).filter((e) => e.taskId === task.id).length,
            universalToolsCount: universalTools.length,
            toolDispatches,
            skillExecutions: finalizedBlockedSkills,
            workerStatus: this.linuxWorker.getStatus(),
            reportMarkdown: reportSections.join('\n'),
            summary: `Operación sensible detenida esperando aprobación (${apr.id}).`,
            verified: false,
            durationMs: Date.now() - t0,
          };
        }
        // Preserve replay context metadata (provider/model/context) from approved request
        const approvedPayload = existingApproval?.payloadSummary || {};
        if (approvedPayload.provider || approvedPayload.model || approvedPayload.contextSummary) {
          reportSections.push(
            `## Contexto de Aprobación Reutilizado`,
            `- Approval ID: \`${options?.approvalId}\``,
            `- Proveedor: ${String(options?.provider || approvedPayload.provider || 'auto')}`,
            `- Modelo: ${String(options?.model || approvedPayload.model || 'auto')}`,
            ``
          );
        }
        pushLifecycle({
          type: 'validation_passed',
          detail: `Aprobación ${options?.approvalId} validada (hash de instrucción y alcance de herramientas coincidentes).`,
        });
      }

      // 2. Computer Use engine step via Universal Execution Dispatcher 3.0
      if (analysis.engines.includes('computer_use') && !controller.signal.aborted) {
        const cuArgs = { force: false };
        const dispatchRes = await this.dispatcher.dispatchTool(
          {
            toolId: 'native:computer_use.probe',
            args: cuArgs,
            taskId: task.id,
            agentId: selectedAgents[0]?.id || 'computer-use-engine',
            readOnly: analysis.isReadOnly,
          },
          ownerUid,
          controller.signal
        );
        recordDispatchEvidence(dispatchRes, cuArgs, selectedAgents[0]?.id);
        const step: UniversalExecutionStepResult = {
          stepId: `step-cu-${steps.length + 1}`,
          engine: 'computer_use',
          agentName: 'Computer Use Engine',
          action: 'probe_desktop_environment',
          status: dispatchRes.ok ? 'COMPLETED' : 'FAILED',
          output: dispatchRes.evidences[0]?.detail || dispatchRes.error,
          error: dispatchRes.error,
          evidenceCount: dispatchRes.evidences.length,
          durationMs: dispatchRes.durationMs,
        };
        steps.push(step);
        for (const ev of dispatchRes.evidences) {
          this.verifier.updateTask(task.id, { addEvidence: ev, addTool: 'native:computer_use.probe' });
        }
        reportSections.push(`## Computer Use`, `- ${step.output || 'Sondeo completado.'}`, ``);
        this.emitEvent('execution_step', ownerUid, { taskId: task.id, runId, step });
      }

      // 3. Browser Automation engine step via Universal Execution Dispatcher 3.0
      if (analysis.engines.includes('browser') && !controller.signal.aborted) {
        const st0 = Date.now();
        if (analysis.extractedUrls.length > 0) {
          const opened: string[] = [];
          const failed: string[] = [];
          let evCount = 0;
          for (const url of analysis.extractedUrls) {
            const brArgs = { url, preferEngine: 'auto' };
            const dispatchRes = await this.dispatcher.dispatchTool(
              {
                toolId: 'native:browser.extract',
                args: brArgs,
                taskId: task.id,
                agentId: selectedAgents[0]?.id || 'browser-engine',
                readOnly: analysis.isReadOnly,
              },
              ownerUid,
              controller.signal
            );
            recordDispatchEvidence(dispatchRes, brArgs, selectedAgents[0]?.id);
            if (dispatchRes.ok && dispatchRes.output && typeof dispatchRes.output === 'object') {
              const tab = dispatchRes.output as { title?: string; url?: string; summary?: string; extractedTextPreview?: string; engine?: string };
              const stage: BrowserVerificationStage = tab.summary
                ? 'verified'
                : tab.extractedTextPreview
                  ? 'extracted'
                  : 'opened';
              browserVerificationStages.push({ url: tab.url || url, stage });
              opened.push(`${tab.title || url} (${tab.url || url}) [${stage}]`);
              for (const ev of dispatchRes.evidences) {
                this.verifier.updateTask(task.id, { addEvidence: ev, addTool: `browser:${tab.engine || 'http_dom'}` });
                evCount += 1;
              }
              reportSections.push(
                `### ${tab.title || url}`,
                `- URL: ${tab.url || url}`,
                `- Etapa verificada: \`${stage}\``,
                `- Resumen: ${tab.summary || (tab.extractedTextPreview || '').slice(0, 260)}`,
                ``
              );
            } else {
              browserVerificationStages.push({ url, stage: 'found' });
              failed.push(`${url}: ${dispatchRes.error || 'error'}`);
            }
          }
          const step: UniversalExecutionStepResult = {
            stepId: `step-br-${steps.length + 1}`,
            engine: 'browser',
            agentName: 'Browser Automation Engine',
            action: 'open_urls',
            status: opened.length > 0 && failed.length === 0 ? 'COMPLETED' : opened.length > 0 ? 'PARTIALLY_COMPLETED' : 'FAILED',
            output: `${opened.length} URL(s) abierta(s)${failed.length > 0 ? `, ${failed.length} error(es)` : ''}.`,
            error: failed.length > 0 ? failed.join(' | ') : undefined,
            evidenceCount: evCount,
            durationMs: Date.now() - st0,
          };
          steps.push(step);
          this.emitEvent('execution_step', ownerUid, { taskId: task.id, runId, step });
        } else if (!effectiveTaskReadOnly) {
          const researchArgs = { query: cleanInstruction.slice(0, 180), maxSources: options?.maxSources ?? 3 };
          const dispatchRes = await this.dispatcher.dispatchTool(
            {
              toolId: 'native:browser.research',
              args: researchArgs,
              taskId: task.id,
              agentId: selectedAgents[0]?.id || 'browser-engine',
              readOnly: effectiveTaskReadOnly,
            },
            ownerUid,
            controller.signal
          );
          recordDispatchEvidence(dispatchRes, researchArgs, selectedAgents[0]?.id);
          if (dispatchRes.ok && dispatchRes.output && typeof dispatchRes.output === 'object') {
            const report = dispatchRes.output as {
              totalSourcesOpened: number;
              sources: Array<{ url?: string; status?: string }>;
              reportMarkdown: string;
            };
            for (const src of report.sources) {
              if (src.url) {
                browserVerificationStages.push({
                  url: src.url,
                  stage: src.status === 'ok' ? 'analyzed' : 'found',
                });
              }
            }
            for (const ev of dispatchRes.evidences) {
              this.verifier.updateTask(task.id, { addEvidence: ev, addTool: 'native:browser.research' });
            }
            reportSections.push(report.reportMarkdown, ``);
            const step: UniversalExecutionStepResult = {
              stepId: `step-br-${steps.length + 1}`,
              engine: 'browser',
              agentName: 'Browser Automation Engine',
              action: 'research_and_compare',
              status: report.totalSourcesOpened > 0 ? 'COMPLETED' : 'PARTIALLY_COMPLETED',
              output: `${report.totalSourcesOpened}/${report.sources.length} fuentes abiertas y comparadas.`,
              evidenceCount: dispatchRes.evidences.length,
              durationMs: dispatchRes.durationMs,
            };
            steps.push(step);
            this.emitEvent('execution_step', ownerUid, { taskId: task.id, runId, step });
          } else {
            steps.push({
              stepId: `step-br-${steps.length + 1}`,
              engine: 'browser',
              agentName: 'Browser Automation Engine',
              action: 'research_and_compare',
              status: 'FAILED',
              error: dispatchRes.error,
              evidenceCount: 0,
              durationMs: dispatchRes.durationMs,
            });
          }
        }
      }

      // 4. Workflow Engine step via Universal Execution Dispatcher 2.0
      if (analysis.engines.includes('workflow') && !controller.signal.aborted) {
        if (!effectiveTaskReadOnly && analysis.suggestedWorkflowKind === 'file_organization') {
          const dispatchRes = await this.dispatcher.dispatchTool(
            {
              toolId: 'native:workflow.organize_propose',
              args: { projectPath: '.' },
              taskId: task.id,
              agentId: selectedAgents[0]?.id || 'workflow-engine',
              readOnly: effectiveTaskReadOnly,
            },
            ownerUid,
            controller.signal
          );
          toolDispatches.push(dispatchRes);
          pendingApprovalId = dispatchRes.pendingApprovalId;
          for (const ev of dispatchRes.evidences) {
            this.verifier.updateTask(task.id, { addEvidence: ev, addTool: 'native:workflow.organize_propose' });
          }
          const step: UniversalExecutionStepResult = {
            stepId: `step-wf-${steps.length + 1}`,
            engine: 'workflow',
            agentName: 'Workflow Engine',
            action: 'propose_file_organization',
            status: dispatchRes.status === 'WAITING_APPROVAL' ? 'WAITING_APPROVAL' : 'FAILED',
            output: dispatchRes.evidences[0]?.detail,
            error: dispatchRes.error,
            evidenceCount: dispatchRes.evidences.length,
            durationMs: dispatchRes.durationMs,
          };
          steps.push(step);
          if (dispatchRes.output && typeof dispatchRes.output === 'object' && 'approval' in dispatchRes.output) {
            this.emitEvent('approval', ownerUid, {
              approval: (dispatchRes.output as { approval: unknown }).approval,
              taskId: task.id,
            });
          }
        } else {
          const wfToolId = effectiveTaskReadOnly ? 'native:workflow.status' : 'native:workflow.engine';
          const dispatchRes = await this.dispatcher.dispatchTool(
            {
              toolId: wfToolId,
              args: {},
              taskId: task.id,
              agentId: selectedAgents[0]?.id || 'workflow-engine',
              readOnly: effectiveTaskReadOnly,
            },
            ownerUid,
            controller.signal
          );
          toolDispatches.push(dispatchRes);
          for (const ev of dispatchRes.evidences) {
            this.verifier.updateTask(task.id, { addEvidence: ev, addTool: wfToolId });
          }
          steps.push({
            stepId: `step-wf-${steps.length + 1}`,
            engine: 'workflow',
            agentName: 'Workflow Engine',
            action: analysis.isReadOnly ? 'workflow_status_readonly' : 'list_workflows',
            status: dispatchRes.ok ? 'COMPLETED' : 'FAILED',
            output: dispatchRes.evidences[0]?.detail,
            error: dispatchRes.error,
            evidenceCount: dispatchRes.evidences.length,
            durationMs: dispatchRes.durationMs,
          });
        }
      }

      // 5. MCP health check step
      if (analysis.engines.includes('mcp') && !controller.signal.aborted) {
        const st0 = Date.now();
        const health = this.mcpManager.getHealthSummary(ownerUid);
        const ev = this.verifier.createEvidence({
          type: 'health_check',
          label: 'Estado real de servidores MCP',
          verified: true,
          detail: `${health.connected}/${health.total} conectado(s), ${health.toolsDiscovered} herramienta(s).`,
        });
        this.verifier.updateTask(task.id, { addEvidence: ev, addTool: 'mcp:health' });
        steps.push({
          stepId: `step-mcp-${steps.length + 1}`,
          engine: 'mcp',
          agentName: 'MCP Registry',
          action: 'health_summary',
          status: 'COMPLETED',
          output: ev.detail,
          evidenceCount: 1,
          durationMs: Date.now() - st0,
        });
      }

      // 6a. Workspace inspection step via Universal Execution Dispatcher 2.0
      const shouldInspectWorkspace =
        analysis.engines.includes('workspace') &&
        /(inspecciona|analiza|audita|revisa|error|bug|estructura|archivos|proyecto|workspace|test|pruebas)/i.test(
          cleanInstruction
        );
      if (shouldInspectWorkspace && !controller.signal.aborted) {
        const inspArgs = { relPath: '.' };
        let dispatchRes = await this.dispatcher.dispatchTool(
          {
            toolId: 'native:workspace.inspect',
            args: inspArgs,
            taskId: task.id,
            agentId: selectedAgents[0]?.id || 'workspace-engine',
            readOnly: analysis.isReadOnly,
          },
          ownerUid,
          controller.signal
        );
        // Bounded self-correction attempt on recoverable inspection failure
        if (!dispatchRes.ok && !controller.signal.aborted) {
          const diag = this.recovery.diagnoseAndRecord({
            ownerUid,
            engine: 'workspace',
            agentName: 'Workspace Engine',
            toolName: 'native:workspace.inspect',
            error: dispatchRes.error || 'workspace_inspect_failed',
            isIdempotent: true,
          });
          const retryRes = await this.dispatcher.dispatchTool(
            {
              toolId: 'native:workspace.list',
              args: { relPath: '.' },
              taskId: task.id,
              agentId: selectedAgents[0]?.id || 'workspace-engine',
              readOnly: analysis.isReadOnly,
            },
            ownerUid,
            controller.signal
          );
          repairAttempts.push({
            attempt: 1,
            error: dispatchRes.error || 'workspace_inspect_failed',
            classification: diag.errorClass,
            repairAction: 'fallback_to_native:workspace.list',
            retestPassed: retryRes.ok,
            timestamp: new Date().toISOString(),
          });
          if (retryRes.ok) dispatchRes = retryRes;
        }
        recordDispatchEvidence(dispatchRes, inspArgs, selectedAgents[0]?.id);
        for (const ev of dispatchRes.evidences) {
          this.verifier.updateTask(task.id, { addEvidence: ev, addTool: dispatchRes.toolId });
        }
        let inspectionEvCount = dispatchRes.evidences.length;
        let detail = dispatchRes.evidences[0]?.detail || dispatchRes.error || 'Inspección ejecutada.';
        if (dispatchRes.ok) {
          try {
            const sandboxRoot = this.workspace.getSandboxRoot(ownerUid);
            const fullInspection = runReadOnlyWorkspaceInspection({
              sandboxRoot,
              relPath: '.',
              permissions: this.permissions,
              verifier: this.verifier,
              maxDepth: 4,
              maxEntries: 600,
              maxFilesToRead: 24,
              maxBytesPerFile: 28_000,
            });
            for (const ev of fullInspection.evidences) {
              this.verifier.updateTask(task.id, { addEvidence: ev, addTool: 'native:workspace.read' });
              pushLifecycle({
                type: 'evidence_obtained',
                agentId: selectedAgents[0]?.id,
                toolId: 'native:workspace.read',
                evidenceId: ev.id,
                sha256: ev.sha256,
                detail: ev.detail.slice(0, 180),
              });
              inspectionEvCount += 1;
            }
            detail = `${detail} · ${fullInspection.filesRead.length} archivo(s) leídos, ${fullInspection.findings.length} hallazgo(s), ${fullInspection.secretsBlocked.length} secreto(s) protegido(s).`;
            reportSections.push(fullInspection.reportMarkdown, ``);
          } catch (inspErr) {
            const outObj = (dispatchRes.output || {}) as { entries?: string[] };
            reportSections.push(
              `## Inspección de Workspace`,
              `- ${detail}`,
              `- Entradas: ${(outObj.entries || []).slice(0, 25).join(', ') || '(vacío)'}`,
              `- Nota: inspección profunda omitida (${inspErr instanceof Error ? inspErr.message : String(inspErr)}).`,
              ``
            );
          }
        } else {
          const outObj = (dispatchRes.output || {}) as { entries?: string[] };
          reportSections.push(
            `## Inspección de Workspace`,
            `- ${detail}`,
            `- Entradas: ${(outObj.entries || []).slice(0, 25).join(', ') || '(vacío)'}`,
            ``
          );
        }
        const step: UniversalExecutionStepResult = {
          stepId: `step-ws-insp-${steps.length + 1}`,
          engine: 'workspace',
          agentName: 'Workspace Engine',
          action: 'workspace_inspect',
          status: dispatchRes.ok ? 'COMPLETED' : 'FAILED',
          output: detail,
          error: dispatchRes.error,
          evidenceCount: inspectionEvCount,
          durationMs: dispatchRes.durationMs,
        };
        steps.push(step);
        this.emitEvent('execution_step', ownerUid, { taskId: task.id, runId, step });
      }

      // 6b. Multi-Agent Engine 3.0 DAG wave execution across ALL selected agents
      let multiAgentReport: UniversalExecutionResult['multiAgentReport'];
      if (selectedAgents.length > 0 && !controller.signal.aborted) {
        const subtasks = this.coordinator.planSubtasks({
          ownerUid,
          instruction: cleanInstruction,
          selectedAgentIds: selectedAgents.map((a) => a.id),
          engines: analysis.engines,
          skillRecords,
          readOnly: effectiveTaskReadOnly,
        });
        multiAgentReport = await this.coordinator.executeDag({
          ownerUid,
          runId,
          taskId: task.id,
          subtasks,
          skillRecords,
          readOnly: effectiveTaskReadOnly,
          signal: controller.signal,
          onLifecycleEvent: (ev) => lifecycleEvents.push(ev),
          onToolDispatch: (res) => {
            recordDispatchEvidence(res, {}, res.agentId);
            for (const ev of res.evidences) {
              this.verifier.updateTask(task.id, { addEvidence: ev, addTool: res.toolId });
            }
          },
        });
        reportSections.push(
          `## Coordinación Multi-Agente (${multiAgentReport.totalAgentsSelected} agentes, ${multiAgentReport.wavesCount} ola(s), modo=\`${multiAgentReport.executionMode || 'tool_only'}\`)`,
          `- ${multiAgentReport.consolidatedSummary}`,
          ...multiAgentReport.subtaskResults.map(
            (r) =>
              `  - [Ola ${r.waveIndex + 1}] **${r.agentName}** (${r.status}${r.providerUsed ? ` via ${r.providerUsed}` : ''}): ${r.output || r.error || r.blockedReason || 'ok'}`
          ),
          ``
        );
        const coordEv = this.verifier.createEvidence({
          type: 'report',
          label: `Multi-Agent DAG 3.0 (${multiAgentReport.completedSubtasks}/${multiAgentReport.totalSubtasks})`,
          verified: multiAgentReport.completedSubtasks > 0,
          detail: multiAgentReport.consolidatedSummary,
        });
        this.verifier.updateTask(task.id, { addEvidence: coordEv, addTool: 'multi_agent:coordinator_3' });
        const coordStep: UniversalExecutionStepResult = {
          stepId: `step-ma-${steps.length + 1}`,
          engine: 'orchestrator',
          agentName: `Multi-Agent Engine 3.0 (${multiAgentReport.totalAgentsSelected})`,
          action: 'multi_agent_dag',
          status:
            multiAgentReport.failedSubtasks > 0 && multiAgentReport.completedSubtasks > 0
              ? 'PARTIALLY_COMPLETED'
              : multiAgentReport.failedSubtasks > 0
                ? 'FAILED'
                : multiAgentReport.completedSubtasks > 0
                  ? 'COMPLETED'
                  : 'VERIFICATION_REQUIRED',
          output: multiAgentReport.consolidatedSummary,
          evidenceCount: 1,
          durationMs: multiAgentReport.durationMs,
        };
        steps.push(coordStep);
        this.emitEvent('execution_step', ownerUid, { taskId: task.id, runId, step: coordStep });
      }

      // 6c. Workspace report creation step via Universal Execution Dispatcher 3.0
      const writeBlockedByInstruction = Boolean(analysis.explicitWriteForbidden);
      const shouldWriteReport =
        !writeBlockedByInstruction &&
        (options?.writeReportToWorkspace === true ||
          (!analysis.isReadOnly &&
            analysis.engines.includes('workspace') &&
            /(informe|reporte|documenta|resumen|guardar)/i.test(cleanInstruction)));
      if (writeBlockedByInstruction && options?.writeReportToWorkspace === true) {
        this.verifier.recordAuditEvent({
          ownerUid,
          actor: 'universal-orchestrator',
          taskId: task.id,
          capability: 'dispatch:native:workspace.write',
          decision: 'denied',
          riskLevel: 'CONTROLLED',
          payload: { reason: 'Escritura de reporte bloqueada: la instrucción prohíbe explícitamente modificar o escribir archivos.' },
        });
      }
      if (shouldWriteReport && !controller.signal.aborted) {
        const relPath = `reports/autonomous-${task.id}.md`;
        const writeArgs = { relPath, content: reportSections.join('\n'), overwrite: true };
        const dispatchRes = await this.dispatcher.dispatchTool(
          {
            toolId: 'native:workspace.write',
            args: writeArgs,
            taskId: task.id,
            agentId: selectedAgents[0]?.id || 'workspace-engine',
          },
          ownerUid,
          controller.signal
        );
        recordDispatchEvidence(dispatchRes, { relPath, overwrite: true }, selectedAgents[0]?.id);
        for (const ev of dispatchRes.evidences) {
          this.verifier.updateTask(task.id, {
            addEvidence: ev,
            addCheck: {
              check: `Informe guardado: ${relPath}`,
              passed: ev.verified,
              detail: ev.detail,
              evidenceId: ev.id,
            },
            addTool: 'native:workspace.write',
          });
        }
        if (dispatchRes.ok) artifactsCreated.push(relPath);
        steps.push({
          stepId: `step-ws-${steps.length + 1}`,
          engine: 'workspace',
          agentName: 'Workspace Engine',
          action: 'write_report',
          status: dispatchRes.ok ? 'COMPLETED' : 'FAILED',
          output: dispatchRes.evidences[0]?.detail || dispatchRes.error,
          error: dispatchRes.error,
          evidenceCount: dispatchRes.evidences.length,
          durationMs: dispatchRes.durationMs,
        });
      }

      const anyFailed = steps.some((s) => s.status === 'FAILED');
      const anyPartial = steps.some((s) => s.status === 'PARTIALLY_COMPLETED');
      const anyWaiting = steps.some((s) => s.status === 'WAITING_APPROVAL');
      const anyCompleted = steps.some((s) => s.status === 'COMPLETED');
      const dagPartial = Boolean(
        multiAgentReport &&
          multiAgentReport.failedSubtasks > 0 &&
          multiAgentReport.completedSubtasks > 0
      );

      const finalStatus: AutonomousTaskStatus = controller.signal.aborted
        ? 'CANCELLED'
        : anyWaiting
          ? 'WAITING_APPROVAL'
          : anyPartial || dagPartial || (anyFailed && anyCompleted)
            ? 'PARTIALLY_COMPLETED'
            : anyFailed
              ? 'FAILED'
              : anyCompleted && steps.length > 0
                ? 'COMPLETED'
                : 'VERIFICATION_REQUIRED';

      // Finalize Skill Engine 3.1 honestly based on concrete per-Skill verified evidences
      const finalizedSkills = this.skillEngine.finalizeSkills(ownerUid, skillRecords, {
        executed: anyCompleted,
        failed: anyFailed && !anyCompleted,
        errorReason: anyFailed ? 'Uno o más pasos fallaron.' : undefined,
      });

      // Update header Skills line AFTER finalization so reportMarkdown NEVER shows stale [LOADED] states
      reportSections[skillsSummaryLineIdx] =
        `- **Skills (${finalizedSkills.length})**: ${finalizedSkills.map((s) => `${s.name} [${s.state}${s.verifiedUsed ? ' ✓' : ''}]`).join(', ') || 'ninguna específica'}`;

      for (const s of finalizedSkills) {
        if (s.verifiedUsed && s.verificationHash) {
          pushLifecycle({
            type: 'skill_executed',
            skillId: s.skillId,
            sha256: s.verificationHash,
            detail: `Skill ${s.skillId} verificada funcionalmente (${s.evidences?.length || 0} evidencia(s)).`,
          });
        }
      }

      const executionMode = multiAgentReport?.executionMode || 'tool_only';
      const simulated = Boolean(multiAgentReport?.simulated);

      const updatedTask = this.verifier.updateTask(task.id, {
        status: finalStatus,
        durationMs: Date.now() - t0,
        resultSummary: `${steps.filter((s) => s.status === 'COMPLETED').length}/${steps.length} paso(s) completados (modo=${executionMode}).`,
      });

      const resolvedStatus = updatedTask?.status || finalStatus;
      const verified = Boolean(updatedTask?.verified);
      if (verified && steps.length > 0) {
        pushLifecycle({
          type: 'validation_passed',
          detail: `Validación aprobada: ${updatedTask?.evidences.filter((e) => e.verified).length || 0} evidencia(s) verificada(s).`,
        });
      } else if (resolvedStatus === 'FAILED' || resolvedStatus === 'CANCELLED' || resolvedStatus === 'WAITING_APPROVAL') {
        pushLifecycle({
          type: 'execution_failed',
          detail: `Estado final ${resolvedStatus}: ${(updatedTask?.errors || []).slice(-1)[0] || 'sin validación completa.'}`,
        });
      }
      const uniqueToolIds = Array.from(new Set(toolDispatches.map((d) => d.toolId)));
      const toolReadinessSnapshot = universalTools
        .filter((t) => uniqueToolIds.includes(t.id) || t.id === 'native:computer_use.linux_worker' || t.id === 'native:workspace.git_status')
        .map((t) => ({
          toolId: t.id,
          readinessState: t.readinessState || (t.available ? 'AVAILABLE' : 'UNAVAILABLE'),
          reason: t.readinessReason,
        }));

      const receipt = updatedTask
        ? this.verifier.computeReceipt(updatedTask, {
            executionId,
            receiptVersion: '3.0',
            executionMode,
            simulated,
            agentIds: selectedAgents.map((a) => a.id),
            skillIds: finalizedSkills.map((s) => s.skillId),
            toolIds: uniqueToolIds.length > 0 ? uniqueToolIds : updatedTask.toolsUsed,
            recoveryAttempts: repairAttempts.length,
            skillExecutionsSummary: finalizedSkills.map((s) => ({
              skillId: s.skillId,
              status: s.state,
              injected: s.injectedContextLength > 0,
              verifiedUsed: s.verifiedUsed,
              evidencesCount: s.evidences?.length || 0,
              instructionsSha256: s.instructionsSha256,
              appliedToAgents: s.appliedToAgents,
              injectionsCount: s.injections?.length || 0,
            })),
            skillVerifications: finalizedSkills.map((s) => ({
              skillId: s.skillId,
              state: s.state,
              verifiedUsed: s.verifiedUsed,
              evidencesCount: s.evidences?.length || 0,
              relatedOperations: s.relatedOperations || [],
              instructionsSha256: s.instructionsSha256,
              appliedToAgents: s.appliedToAgents,
              injections: s.injections,
            })),
            multiAgentSummary: multiAgentReport
              ? {
                  totalSubtasks: multiAgentReport.totalSubtasks,
                  completedSubtasks: multiAgentReport.completedSubtasks,
                  failedSubtasks: multiAgentReport.failedSubtasks,
                  blockedSubtasks: multiAgentReport.blockedSubtasks ?? 0,
                  cancelledSubtasks: multiAgentReport.cancelledSubtasks ?? 0,
                  wavesCount: multiAgentReport.wavesCount,
                  conflictsDetected: multiAgentReport.conflictsDetected.length,
                  acpEnvelopesCount: multiAgentReport.acpEnvelopesCount,
                  executionMode: multiAgentReport.executionMode,
                  simulated: multiAgentReport.simulated,
                  cycleDetected: multiAgentReport.cycleDetected,
                }
              : undefined,
            agentExecutionSummaries: multiAgentReport?.subtaskResults.map((r) => ({
              subtaskId: r.subtaskId,
              agentId: r.agentId,
              status: r.status,
              executionMode: r.executionMode,
              providerUsed: r.providerUsed,
              modelUsed: r.modelUsed,
              toolUsed: r.toolUsed,
              retryCount: r.retryCount,
              budgetUsedTokens: r.budgetUsedTokens,
              budgetLimitTokens: r.budgetLimitTokens,
              durationMs: r.durationMs,
            })),
            toolDispatchesSummary: toolDispatches.map((d) => ({
              toolId: d.toolId,
              status: d.status,
              durationMs: d.durationMs,
            })),
            toolReadinessSnapshot,
            repairAttempts,
            approvalsUsed,
            redactedArgs: redactedArgsLog,
            lifecycleEvents,
            runId,
            riskLevel: effectivePolicy.riskLevel,
            effectLevel: analysis.effectLevel || effectivePolicy.effectLevel,
            intentClassification: effectivePolicy.isReadOnly ? 'READ' : analysis.intentClassification,
            selectedTools: (analysis.selectedTools || []).map((t) => t.id),
            invokedTools: uniqueToolIds,
            subtasks: multiAgentReport?.subtaskResults.map((r) => ({
              subtaskId: r.subtaskId,
              agentId: r.agentId,
              role: r.role,
              waveIndex: r.waveIndex,
              dependsOn: r.dependsOn || [],
              status: r.status,
              toolUsed: r.toolUsed,
              semanticValid: r.semanticValid,
              findingsCount: r.findingsCount,
              durationMs: r.durationMs,
            })),
            skillsSelected: finalizedSkills.map((s) => s.skillId),
            skillsInjected: finalizedSkills.filter((s) => s.injectedContextLength > 0).map((s) => s.skillId),
            skillsExecuted: finalizedSkills
              .filter((s) => (s.relatedOperations?.length || 0) > 0 || s.verifiedUsed)
              .map((s) => s.skillId),
            skillsVerified: finalizedSkills.filter((s) => s.verifiedUsed).map((s) => s.skillId),
            summary: `${steps.filter((s) => s.status === 'COMPLETED').length}/${steps.length} paso(s) completados · ${finalizedSkills.filter((s) => s.verifiedUsed).length}/${finalizedSkills.length} skill(s) verificadas · modo=${executionMode}`,
            startedAt: task.createdAt,
            finishedAt: updatedTask.completedAt || updatedTask.updatedAt,
          })
        : undefined;
      const receiptHash = receipt?.receiptHash || updatedTask?.receiptHash;

      this.verifier.recordAuditEvent({
        ownerUid,
        actor: 'universal-orchestrator',
        taskId: task.id,
        capability: `execute:${analysis.engines.join('+') || 'orchestrator'}`,
        decision:
          resolvedStatus === 'FAILED'
            ? 'failed'
            : resolvedStatus === 'WAITING_APPROVAL'
              ? 'requires_approval'
              : verified
                ? 'verified'
                : 'executed',
        riskLevel: analysis.riskLevel,
        payload: {
          executionId,
          executionMode,
          simulated,
          status: resolvedStatus,
          verified,
          stepsCount: steps.length,
          toolDispatchesCount: toolDispatches.length,
          skillsVerifiedCount: finalizedSkills.filter((s) => s.verifiedUsed).length,
          skillsCount: finalizedSkills.length,
          repairAttemptsCount: repairAttempts.length,
          agentsCount: selectedAgents.length,
          receiptHash,
        },
      });
      const auditEventCount = this.verifier
        .listAuditEvents(ownerUid, 200)
        .filter((e) => e.taskId === task.id).length;

      this.taskMemory.upsert({
        ownerUid,
        kind: 'procedure',
        title: `Ejecución Chat Global: ${cleanInstruction.slice(0, 80)}`,
        summary: `Estado: ${resolvedStatus} (modo=${executionMode}). Motores: ${analysis.engines.join(', ') || 'orchestrator'}. Agentes: ${selectedAgents.length}. Skills verificadas: ${finalizedSkills.filter((s) => s.verifiedUsed).length}/${finalizedSkills.length}.`,
        engine: analysis.engines[0] || 'orchestrator',
        tags: ['chat_global', ...analysis.engines],
        procedureSteps: steps.map((s) => `${s.engine}:${s.action} -> ${s.status}`),
        verified,
      });

      this.acp.sendEnvelope({
        runId,
        sessionId: task.id,
        type: resolvedStatus === 'FAILED' ? 'error_escalation' : 'verification_report',
        fromAgentId: 'execution-verifier',
        fromAgentName: 'Execution Verifier 3.0',
        toAgentId: 'universal-orchestrator',
        summary: `Estado final ${resolvedStatus} (modo=${executionMode}, ${steps.length} paso(s), ${toolDispatches.length} dispatches, verificado=${verified}).`,
        payload: { executionId, artifactsCreated, pendingApprovalId, receiptHash, repairAttemptsCount: repairAttempts.length },
      });

      this.emitEvent('task_update', ownerUid, {
        taskId: task.id,
        runId,
        executionId,
        executionMode,
        status: resolvedStatus,
        verified,
        stepsCount: steps.length,
        receiptHash,
      });

      return {
        ok: resolvedStatus === 'COMPLETED',
        taskId: task.id,
        runId,
        executionId,
        instruction: cleanInstruction,
        status: resolvedStatus,
        executionMode,
        simulated,
        analysis,
        selectedAgents,
        selectedSkills,
        steps,
        artifactsCreated,
        recoveryHints,
        repairAttempts,
        browserVerificationStages: browserVerificationStages.length > 0 ? browserVerificationStages : undefined,
        pendingApprovalId,
        receiptHash,
        receipt,
        auditEventCount,
        universalToolsCount: universalTools.length,
        toolDispatches,
        selectedToolDetails: analysis.selectedTools,
        blockedTools: analysis.blockedTools,
        skillExecutions: finalizedSkills,
        multiAgentReport,
        workerStatus: this.linuxWorker.getStatus(),
        reportMarkdown: reportSections.join('\n'),
        summary: `${steps.filter((s) => s.status === 'COMPLETED').length}/${steps.length} paso(s) verificados · Estado: ${resolvedStatus} · Modo: ${executionMode}`,
        verified,
        durationMs: Date.now() - t0,
      };
    } finally {
      this.permissions.unregisterActiveTask(task.id);
    }
  }

  getDashboardSnapshot(ownerUid = 'local'): AutonomousDashboardSnapshot {
    const profile = this.permissions.getResourceProfile(ownerUid);
    const limits = this.permissions.getResourceLimits(ownerUid);
    const counts = this.verifier.getCounts(ownerUid);
    const pendingApprovals = this.permissions.listApprovals(ownerUid, 'pending').length;
    const mcpServers = this.mcpManager.listServers(ownerUid);
    const connectedMcp = mcpServers.filter((s) => s.status === 'connected');
    const toolsDiscovered = mcpServers.reduce((acc, s) => acc + s.tools.length, 0);
    const workflows = this.workflows.listWorkflows(ownerUid);
    const schedStatus = this.workflows.getSchedulerStatus(ownerUid);
    const memStats = this.taskMemory.stats(ownerUid);
    const cuSummary = this.computerUse.getSummaryStatus();
    const browserSummary = this.browser.getCachedSummary();
    const acpCompat = this.acp.getCompatibilityReport();

    return {
      resourceProfile: profile,
      limits,
      tasks: counts,
      pendingApprovals,
      engines: {
        computerUse: cuSummary,
        browser: {
          status: 'ready',
          httpDomAvailable: true,
          localBrowsersCount: browserSummary.localBrowsersCount,
          cdpConnected: browserSummary.cdpConnected,
          firefoxWebDriverConnected: browserSummary.firefoxWebDriverConnected,
          activeTabs: this.browser.listTabs(ownerUid).length,
        },
        workflow: {
          savedCount: workflows.length,
          scheduledActive: schedStatus.scheduledActive,
          recoveredOverdueCount: schedStatus.recoveredOverdueCount,
          recoveredExecutedCount: schedStatus.recoveredExecutedCount,
          pendingApprovalCount: schedStatus.pendingApprovalCount,
        },
        mcp: {
          serversTotal: mcpServers.length,
          serversConnected: connectedMcp.length,
          toolsDiscovered,
        },
        memory: {
          totalEntries: memStats.totalEntries,
          verifiedSolutions: memStats.verifiedSolutions,
        },
        acp: {
          agentsBridged: acpCompat.agentsBridged,
          protocol: acpCompat.protocolId,
          standardAcpCompliant: acpCompat.standardAcpCompliant,
        },
        skills: {
          availableCount: this.skillRegistry?.list().length ?? 0,
        },
      },
      activeTaskIds: this.permissions.listActiveTaskIds(ownerUid),
      recentActivity: this.verifier.listActivity(ownerUid, 30),
    };
  }

  shutdown(): void {
    this.linuxWorker.disconnect();
    this.workflows.shutdown();
    this.permissions.cancelAllForOwner('*');
    this.emitter.removeAllListeners();
  }
}
