import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ToolCapabilityRegistry } from '../capabilities/toolRegistry.ts';
import type { McpClientManager } from '../mcp/client.ts';
import type { WorkspaceManager } from '../workspace.ts';
import type { BrowserAutomationEngine } from './browserAutomationEngine.ts';
import type { ComputerUseEngine } from './computerUseEngine.ts';
import type { ComputerUseLinuxWorker } from './computerUseLinuxWorker.ts';
import type { ErrorRecoveryEngine } from './errorRecovery.ts';
import { computeFileSha256Safe, type ExecutionVerifier } from './executionVerifier.ts';
import type { AutonomousPermissionManager } from './permissionManager.ts';
import type {
  BlockedToolSummary,
  BrowserInteractiveActionRequest,
  DesktopActionRequest,
  EvidenceItem,
  PermissionCategory,
  ToolDispatchRequest,
  ToolDispatchResult,
  ToolDispatchStatus,
  ToolReadinessState,
  UniversalToolDescriptor,
} from './types.ts';
import {
  getReadOnlyBlockReason,
  isSensitiveSecretPath,
  isToolReadOnlySafe,
  READ_ONLY_ALLOWED_PERMISSIONS,
  READ_ONLY_ALLOWED_TOOL_IDS,
  READ_ONLY_BLOCKED_TOOL_IDS,
} from './executionPolicy.ts';
import type { WorkflowEngine } from './workflowEngine.ts';

export {
  getReadOnlyBlockReason,
  isToolReadOnlySafe,
  READ_ONLY_ALLOWED_PERMISSIONS,
  READ_ONLY_ALLOWED_TOOL_IDS,
  READ_ONLY_BLOCKED_TOOL_IDS,
};

const execFileAsync = promisify(execFile);

const ALLOWED_TEST_RUNNER_SCRIPTS = new Set(['test', 'build', 'typecheck', 'lint']);

interface ToolExecutionStats {
  count: number;
  successCount: number;
  lastStatus: ToolDispatchStatus;
  lastExecutedAt: string;
}

const TOOL_CAPABILITY_TAGS: Record<string, string[]> = {
  'native:computer_use.probe': ['desktop', 'probe', 'wayland', 'kde', 'diagnostics'],
  'native:computer_use.interact': ['desktop', 'click', 'type', 'screenshot', 'windows', 'control'],
  'native:computer_use.linux_worker': ['desktop', 'mcp', 'stdio', 'rust', 'linux', 'worker'],
  'native:browser.extract': ['browser', 'web', 'dom', 'extract', 'url', 'read'],
  'native:browser.research': ['browser', 'web', 'research', 'compare', 'search'],
  'native:browser.interact': ['browser', 'click', 'type', 'form', 'firefox', 'chromium', 'cdp'],
  'native:workflow.status': ['workflow', 'automation', 'schedule', 'list', 'status', 'audit', 'read'],
  'native:workflow.engine': ['workflow', 'automation', 'schedule', 'list', 'replay'],
  'native:workflow.run': ['workflow', 'execute', 'run', 'automation'],
  'native:workflow.organize_propose': ['workflow', 'files', 'organize', 'propose'],
  'native:workspace.inspect': ['workspace', 'inspect', 'structure', 'project', 'audit'],
  'native:workspace.list': ['workspace', 'list', 'files', 'directory'],
  'native:workspace.read': ['workspace', 'read', 'file', 'content'],
  'native:workspace.write': ['workspace', 'write', 'file', 'create', 'edit', 'report'],
  'native:workspace.mkdir': ['workspace', 'mkdir', 'directory', 'folder', 'create'],
  'native:workspace.delete': ['workspace', 'delete', 'remove', 'file'],
  'native:workspace.test_runner': ['workspace', 'test', 'build', 'lint', 'typecheck', 'qa', 'verify'],
  'native:workspace.git_status': ['workspace', 'git', 'status', 'repo'],
  'native:workspace.git_diff': ['workspace', 'git', 'diff', 'changes'],
};

const TOOL_COST_TIER: Record<string, 'low' | 'medium' | 'high'> = {
  'native:workspace.inspect': 'low',
  'native:workspace.list': 'low',
  'native:workspace.read': 'low',
  'native:workspace.git_status': 'low',
  'native:workspace.git_diff': 'low',
  'native:computer_use.probe': 'low',
  'native:workflow.status': 'low',
  'native:workflow.engine': 'low',
  'native:workspace.mkdir': 'medium',
  'native:workspace.write': 'medium',
  'native:workspace.delete': 'medium',
  'native:browser.extract': 'medium',
  'native:workflow.organize_propose': 'medium',
  'native:workspace.test_runner': 'high',
  'native:browser.research': 'high',
  'native:browser.interact': 'high',
  'native:computer_use.interact': 'high',
  'native:computer_use.linux_worker': 'high',
  'native:workflow.run': 'high',
};

/**
 * Universal Execution Dispatcher 3.0 (MINATO 4.6.0)
 *
 * Connects ToolCapabilityRegistry -> Real Readiness Check -> Contextual Selection ->
 * Argument Validation -> Permission Validation -> Real Tool Adapter -> Bounded Retry ->
 * Result Verification -> Audit & Execution Record.
 * Never claims READY purely from catalog registration and never fabricates execution results.
 */
export class UniversalExecutionDispatcher {
  private readonly toolRegistry?: ToolCapabilityRegistry;
  private readonly computerUse: ComputerUseEngine;
  private readonly linuxWorker: ComputerUseLinuxWorker;
  private readonly browser: BrowserAutomationEngine;
  private readonly workflows: WorkflowEngine;
  private readonly workspace: WorkspaceManager;
  private readonly mcpManager: McpClientManager;
  private readonly permissions: AutonomousPermissionManager;
  private readonly verifier: ExecutionVerifier;
  private readonly recovery: ErrorRecoveryEngine;
  private readonly stats = new Map<string, ToolExecutionStats>();
  private readonly history: Array<{ ownerUid: string; result: ToolDispatchResult }> = [];
  private cachedGitAvailable: { checkedAt: number; available: boolean } | null = null;
  private static readonly MAX_HISTORY = 250;

  constructor(options: {
    toolRegistry?: ToolCapabilityRegistry;
    computerUse: ComputerUseEngine;
    linuxWorker: ComputerUseLinuxWorker;
    browser: BrowserAutomationEngine;
    workflows: WorkflowEngine;
    workspace: WorkspaceManager;
    mcpManager: McpClientManager;
    permissions: AutonomousPermissionManager;
    verifier: ExecutionVerifier;
    recovery: ErrorRecoveryEngine;
  }) {
    this.toolRegistry = options.toolRegistry;
    this.computerUse = options.computerUse;
    this.linuxWorker = options.linuxWorker;
    this.browser = options.browser;
    this.workflows = options.workflows;
    this.workspace = options.workspace;
    this.mcpManager = options.mcpManager;
    this.permissions = options.permissions;
    this.verifier = options.verifier;
    this.recovery = options.recovery;
  }

  /**
   * Lists every discoverable tool enriched with live availability, adapter tags,
   * and real execution counters.
   */
  listTools(ownerUid = 'local'): UniversalToolDescriptor[] {
    const cuStatus = this.computerUse.getSummaryStatus();
    const browserStatus = {
      httpDomAvailable: true,
      ...this.browser.getCachedSummary(),
    };
    const workflowsCount = this.workflows.listWorkflows(ownerUid).length;
    const mcpServers = this.mcpManager.listServers(ownerUid);
    const workerStatus = this.linuxWorker.getStatus();

    const baseTools = this.toolRegistry
      ? this.toolRegistry.listUniversalTools({
          mcpServers,
          computerUseStatus: cuStatus,
          browserStatus,
          workflowsCount,
        })
      : [];

    const extraNativeTools: UniversalToolDescriptor[] = [
      {
        id: 'native:computer_use.linux_worker',
        name: 'computer-use-linux MCP Worker',
        description: `Worker stdio JSON-RPC 2.0 (${workerStatus.stage}) para backend nativo Rust Linux.`,
        category: 'desktop_worker',
        capabilities: TOOL_CAPABILITY_TAGS['native:computer_use.linux_worker'],
        requirements: ['binario computer-use-linux en PATH o MINATO_COMPUTER_USE_LINUX_BIN'],
        engine: 'computer_use',
        source: 'native',
        inputSchemaSummary: '{ toolName?: string, args?: object, connect?: boolean }',
        outputSchemaSummary: 'ComputerUseLinuxWorkerStatus | ToolCallResult',
        permissions: ['desktop_input', 'screen_capture'],
        riskLevel: 'CONTROLLED',
        status:
          workerStatus.executable || workerStatus.verified
            ? 'ready'
            : workerStatus.detected
              ? 'partial'
              : 'unavailable',
        available: workerStatus.detected,
        executable: workerStatus.executable,
        timeoutMs: 15_000,
        cancellable: true,
      },
      {
        id: 'native:browser.research',
        name: 'Browser Multi-Source Research',
        description: 'Investigación y comparación multi-fuente segura con políticas por sitio y protección anti-inyección.',
        category: 'browser_research',
        capabilities: TOOL_CAPABILITY_TAGS['native:browser.research'],
        requirements: ['conectividad HTTP/HTTPS saliente'],
        engine: 'browser',
        source: 'native',
        inputSchemaSummary: '{ query: string, maxSources?: number }',
        outputSchemaSummary: 'BrowserResearchComparison',
        permissions: ['web_read', 'browser_navigate'],
        riskLevel: 'LOW',
        status: 'ready',
        available: true,
        executable: true,
        timeoutMs: 45_000,
        cancellable: true,
      },
      {
        id: 'native:workflow.status',
        name: 'Workflow Status & Scheduler Inspector (Read-Only)',
        description: 'Consulta de solo lectura de flujos guardados y estado del programador sin ejecutar ni modificar archivos.',
        category: 'workflow_read',
        capabilities: TOOL_CAPABILITY_TAGS['native:workflow.status'],
        requirements: ['registro de workflows'],
        engine: 'workflow',
        source: 'native',
        inputSchemaSummary: '{}',
        outputSchemaSummary: '{ workflows, scheduler }',
        permissions: ['file_read'],
        riskLevel: 'LOW',
        status: 'ready',
        available: true,
        executable: true,
        timeoutMs: 10_000,
        cancellable: true,
      },
      {
        id: 'native:workflow.run',
        name: 'Workflow Runner',
        description: 'Ejecución real de un flujo guardado con checkpoints, variables e idempotencia.',
        category: 'workflow_execution',
        capabilities: TOOL_CAPABILITY_TAGS['native:workflow.run'],
        requirements: ['workflowId existente'],
        engine: 'workflow',
        source: 'native',
        inputSchemaSummary: '{ workflowId: string, approvalId?: string }',
        outputSchemaSummary: 'WorkflowRunRecord',
        permissions: ['workflow_run'],
        riskLevel: 'CONTROLLED',
        status: 'ready',
        available: true,
        executable: true,
        timeoutMs: 60_000,
        cancellable: true,
      },
      {
        id: 'native:workflow.organize_propose',
        name: 'File Organization Proposal',
        description: 'Escaneo seguro (solo lectura) y solicitud de aprobación para organizar archivos del workspace.',
        category: 'workflow_files',
        capabilities: TOOL_CAPABILITY_TAGS['native:workflow.organize_propose'],
        requirements: ['workspace accesible'],
        engine: 'workflow',
        source: 'native',
        inputSchemaSummary: '{ projectPath?: string }',
        outputSchemaSummary: 'FileOrganizationProposal + ApprovalRequestRecord',
        permissions: ['file_read', 'file_move'],
        riskLevel: 'CONTROLLED',
        status: 'ready',
        available: true,
        executable: true,
        timeoutMs: 30_000,
        cancellable: true,
      },
      {
        id: 'native:workspace.inspect',
        name: 'Workspace Structure Inspector',
        description: 'Inspección real de solo lectura de la raíz y archivos clave del sandbox del usuario.',
        category: 'workspace_read',
        capabilities: TOOL_CAPABILITY_TAGS['native:workspace.inspect'],
        requirements: ['sandbox root'],
        engine: 'workspace',
        source: 'native',
        inputSchemaSummary: '{ relPath?: string }',
        outputSchemaSummary: '{ root, entries, keyFiles }',
        permissions: ['file_read'],
        riskLevel: 'LOW',
        status: 'ready',
        available: true,
        executable: true,
        timeoutMs: 15_000,
        cancellable: true,
      },
      {
        id: 'native:workspace.list',
        name: 'Workspace Directory List',
        description: 'Listado confinado por UID dentro del sandbox con verificación realpath.',
        category: 'workspace_read',
        capabilities: TOOL_CAPABILITY_TAGS['native:workspace.list'],
        requirements: ['sandbox root'],
        engine: 'workspace',
        source: 'native',
        inputSchemaSummary: '{ relPath?: string }',
        outputSchemaSummary: '{ entries: string[] }',
        permissions: ['file_read'],
        riskLevel: 'LOW',
        status: 'ready',
        available: true,
        executable: true,
        timeoutMs: 10_000,
        cancellable: true,
      },
      {
        id: 'native:workspace.read',
        name: 'Workspace Safe Read',
        description: 'Lectura segura de archivo dentro del sandbox con cálculo SHA-256.',
        category: 'workspace_read',
        capabilities: TOOL_CAPABILITY_TAGS['native:workspace.read'],
        requirements: ['relPath dentro del sandbox'],
        engine: 'workspace',
        source: 'native',
        inputSchemaSummary: '{ relPath: string, maxBytes?: number }',
        outputSchemaSummary: '{ relPath, content, sha256, sizeBytes }',
        permissions: ['file_read'],
        riskLevel: 'LOW',
        status: 'ready',
        available: true,
        executable: true,
        timeoutMs: 10_000,
        cancellable: true,
      },
      {
        id: 'native:workspace.write',
        name: 'Workspace Safe Write (Conflict Guard)',
        description: 'Escritura confinada por UID con detección optimista de conflicto (expectedSha256) y verificación posterior.',
        category: 'workspace_write',
        capabilities: TOOL_CAPABILITY_TAGS['native:workspace.write'],
        requirements: ['relPath dentro del sandbox', 'content string'],
        engine: 'workspace',
        source: 'native',
        inputSchemaSummary: '{ relPath: string, content: string, expectedSha256?: string, overwrite?: boolean }',
        outputSchemaSummary: '{ relPath, sha256, sizeBytes, verified }',
        permissions: ['file_write'],
        riskLevel: 'CONTROLLED',
        status: 'ready',
        available: true,
        executable: true,
        timeoutMs: 15_000,
        cancellable: true,
      },
      {
        id: 'native:workspace.git_status',
        name: 'Workspace Git Status (Read-Only)',
        description: 'Ejecuta `git status --short --branch` vía execFile con allowlist estricta de solo lectura.',
        category: 'workspace_git',
        capabilities: TOOL_CAPABILITY_TAGS['native:workspace.git_status'],
        requirements: ['git CLI', 'repositorio Git en sandbox'],
        engine: 'workspace',
        source: 'native',
        inputSchemaSummary: '{ relPath?: string }',
        outputSchemaSummary: '{ branch, output, clean }',
        permissions: ['file_read'],
        riskLevel: 'LOW',
        status: 'ready',
        available: true,
        executable: true,
        timeoutMs: 10_000,
        cancellable: true,
      },
      {
        id: 'native:workspace.git_diff',
        name: 'Workspace Git Diff (Read-Only)',
        description: 'Ejecuta `git diff --stat` vía execFile con allowlist estricta de solo lectura.',
        category: 'workspace_git',
        capabilities: TOOL_CAPABILITY_TAGS['native:workspace.git_diff'],
        requirements: ['git CLI', 'repositorio Git en sandbox'],
        engine: 'workspace',
        source: 'native',
        inputSchemaSummary: '{ relPath?: string, statOnly?: boolean }',
        outputSchemaSummary: '{ diff }',
        permissions: ['file_read'],
        riskLevel: 'LOW',
        status: 'ready',
        available: true,
        executable: true,
        timeoutMs: 10_000,
        cancellable: true,
      },
      {
        id: 'native:workspace.mkdir',
        name: 'Workspace Create Directory',
        description: 'Crea directorios de forma segura y confinada por UID dentro del sandbox.',
        category: 'workspace_write',
        capabilities: TOOL_CAPABILITY_TAGS['native:workspace.mkdir'],
        requirements: ['relPath dentro del sandbox'],
        engine: 'workspace',
        source: 'native',
        inputSchemaSummary: '{ relPath: string }',
        outputSchemaSummary: '{ relPath, absPath, created }',
        permissions: ['file_write'],
        riskLevel: 'CONTROLLED',
        status: 'ready',
        available: true,
        executable: true,
        timeoutMs: 10_000,
        cancellable: true,
      },
      {
        id: 'native:workspace.delete',
        name: 'Workspace Safe Delete (Approval-Gated)',
        description: 'Eliminación confinada por UID con aprobación obligatoria de un solo uso y verificación posterior.',
        category: 'workspace_write',
        capabilities: TOOL_CAPABILITY_TAGS['native:workspace.delete'],
        requirements: ['relPath dentro del sandbox', 'approvalId válido'],
        engine: 'workspace',
        source: 'native',
        inputSchemaSummary: '{ relPath: string, approvalId: string }',
        outputSchemaSummary: '{ relPath, deleted, verified }',
        permissions: ['file_delete'],
        riskLevel: 'SENSITIVE',
        status: 'ready',
        available: true,
        executable: true,
        timeoutMs: 10_000,
        cancellable: true,
      },
      {
        id: 'native:workspace.test_runner',
        name: 'Workspace Safe Script Runner (Allowlist)',
        description: 'Ejecuta únicamente scripts permitidos (test, build, typecheck, lint) vía execFile con shell=false.',
        category: 'workspace_verify',
        capabilities: TOOL_CAPABILITY_TAGS['native:workspace.test_runner'],
        requirements: ['package.json con el script permitido', 'npm CLI'],
        engine: 'workspace',
        source: 'native',
        inputSchemaSummary: '{ script: "test" | "build" | "typecheck" | "lint", relPath?: string }',
        outputSchemaSummary: '{ script, exitOk, stdout, stderr }',
        permissions: ['command_exec'],
        riskLevel: 'CONTROLLED',
        status: 'ready',
        available: true,
        executable: true,
        timeoutMs: 90_000,
        cancellable: true,
      },
    ];

    const hasGitRepoInSandbox = this.detectGitRepoSync(ownerUid);
    const gitBinKnown = this.cachedGitAvailable?.available;
    const nowIso = new Date().toISOString();

    const merged = new Map<string, UniversalToolDescriptor>();
    for (const t of [...baseTools, ...extraNativeTools]) {
      const st = this.stats.get(t.id);
      let readinessState: ToolReadinessState;
      let readinessReason: string | undefined;
      let status = t.status;
      let available = t.available;
      let executable = t.executable ?? t.available;

      if (t.id === 'native:workspace.git_status' || t.id === 'native:workspace.git_diff') {
        if (gitBinKnown === false) {
          readinessState = 'UNAVAILABLE';
          readinessReason = 'Binario git no encontrado en PATH.';
          status = 'unavailable';
          available = false;
          executable = false;
        } else if (!hasGitRepoInSandbox) {
          readinessState = 'UNAVAILABLE';
          readinessReason = 'El sandbox actual no contiene un repositorio Git (.git).';
          status = 'unavailable';
          available = false;
          executable = false;
        } else {
          readinessState = 'READY';
          readinessReason = 'Repositorio Git detectado en sandbox.';
        }
      } else if (t.id === 'native:computer_use.linux_worker') {
        if (workerStatus.verified && workerStatus.isRealBinaryVerified) {
          readinessState = 'READY';
          readinessReason = 'Worker real computer-use-linux verificado.';
        } else if (workerStatus.executable) {
          readinessState = 'READY';
          readinessReason = workerStatus.protocolTestOnly
            ? 'Worker MCP stdio de prueba conectado (no binario real Rust).'
            : 'Worker MCP stdio ejecutable.';
        } else if (workerStatus.detected) {
          readinessState = 'AVAILABLE';
          readinessReason = `Binario detectado en etapa ${workerStatus.stage}; falta conectar MCP.`;
        } else {
          readinessState = 'UNAVAILABLE';
          readinessReason = 'Binario computer-use-linux no detectado en PATH ni MINATO_COMPUTER_USE_LINUX_BIN.';
        }
      } else if (t.id === 'native:computer_use.interact') {
        if (cuStatus.status === 'ready') {
          readinessState = 'READY';
          readinessReason = cuStatus.summary;
        } else if (cuStatus.status === 'partial') {
          readinessState = 'AVAILABLE';
          readinessReason = cuStatus.summary;
        } else {
          readinessState = 'UNAVAILABLE';
          readinessReason = cuStatus.summary || 'Sin sesión gráfica o herramientas de control de escritorio.';
          executable = false;
        }
      } else if (t.id === 'native:browser.interact') {
        if (browserStatus.cdpConnected || browserStatus.firefoxWebDriverConnected) {
          readinessState = 'READY';
          readinessReason = browserStatus.firefoxWebDriverConnected
            ? 'Firefox WebDriver/BiDi conectado.'
            : 'Chromium CDP conectado.';
        } else {
          readinessState = 'AVAILABLE';
          readinessReason = 'Sin sesión CDP/WebDriver activa; solo HTTP/DOM básico disponible.';
        }
      } else if (t.id === 'native:workspace.test_runner') {
        const hasPkg = this.detectSandboxPackageJson(ownerUid);
        if (!hasPkg) {
          readinessState = 'UNAVAILABLE';
          readinessReason = 'No existe package.json en la raíz del sandbox del usuario.';
          status = 'partial';
          executable = false;
        } else {
          readinessState = 'READY';
          readinessReason = 'package.json detectado; allowlist: test, build, typecheck, lint.';
        }
      } else if (!available) {
        readinessState = 'UNAVAILABLE';
        readinessReason = 'Adaptador o servicio subyacente no disponible.';
      } else if (status === 'ready' && executable) {
        readinessState = 'READY';
      } else if (status === 'partial') {
        readinessState = 'AVAILABLE';
      } else {
        readinessState = 'DISCOVERED';
      }

      const successRate =
        st && st.count > 0 ? Number((st.successCount / st.count).toFixed(2)) : undefined;

      merged.set(t.id, {
        ...t,
        status,
        available,
        executable,
        readinessState,
        readinessReason,
        costTier: TOOL_COST_TIER[t.id] || (t.source === 'mcp' ? 'medium' : 'low'),
        successRate,
        checkedAt: nowIso,
        category: t.category || t.engine,
        capabilities: t.capabilities || TOOL_CAPABILITY_TAGS[t.id] || [t.engine, t.source],
        executionCount: st?.count ?? 0,
        lastExecutionStatus: st?.lastStatus,
        lastExecutedAt: st?.lastExecutedAt,
      });
    }
    return Array.from(merged.values());
  }

  private detectGitRepoSync(ownerUid: string, relPath = '.'): boolean {
    try {
      const root = this.workspace.getSandboxRoot(ownerUid);
      let dir = path.resolve(root, relPath);
      const rootResolved = path.resolve(root);
      for (let i = 0; i < 6; i += 1) {
        if (fs.existsSync(path.join(dir, '.git'))) return true;
        if (dir === rootResolved || path.dirname(dir) === dir) break;
        dir = path.dirname(dir);
      }
      return false;
    } catch {
      return false;
    }
  }

  private detectSandboxPackageJson(ownerUid: string, relPath = '.'): boolean {
    try {
      const root = this.workspace.getSandboxRoot(ownerUid);
      const dir = path.resolve(root, relPath);
      return fs.existsSync(path.join(dir, 'package.json'));
    } catch {
      return false;
    }
  }

  private async isGitBinaryAvailable(): Promise<boolean> {
    if (this.cachedGitAvailable && Date.now() - this.cachedGitAvailable.checkedAt < 60_000) {
      return this.cachedGitAvailable.available;
    }
    try {
      await execFileAsync('which', ['git'], { timeout: 2500 });
      this.cachedGitAvailable = { checkedAt: Date.now(), available: true };
      return true;
    } catch {
      this.cachedGitAvailable = { checkedAt: Date.now(), available: false };
      return false;
    }
  }

  /**
   * Actively probes REAL runtime readiness for a single tool (or all tools if omitted).
   */
  async checkToolReadiness(
    ownerUid = 'local',
    toolId?: string
  ): Promise<{
    toolId?: string;
    tools: Array<{
      id: string;
      readinessState: ToolReadinessState;
      available: boolean;
      executable: boolean;
      reason?: string;
      costTier?: 'low' | 'medium' | 'high';
      successRate?: number;
      checkedAt: string;
    }>;
  }> {
    await this.isGitBinaryAvailable();
    await this.linuxWorker.probe();
    const list = this.listTools(ownerUid).filter((t) => !toolId || t.id === toolId);
    return {
      toolId,
      tools: list.map((t) => ({
        id: t.id,
        readinessState: t.readinessState || (t.available ? 'AVAILABLE' : 'UNAVAILABLE'),
        available: t.available,
        executable: Boolean(t.executable),
        reason: t.readinessReason,
        costTier: t.costTier,
        successRate: t.successRate,
        checkedAt: t.checkedAt || new Date().toISOString(),
      })),
    };
  }

  /**
   * Contextual tool selection with explicit read-only policy enforcement.
   * Returns both selected tools (with reasons) and blocked tools (with block reasons).
   */
  selectToolsWithPolicy(options: {
    intent: string;
    ownerUid?: string;
    engines?: string[];
    agentRole?: string;
    agentSpecialty?: string;
    allowedTools?: string[];
    maxTools?: number;
    includeUnavailable?: boolean;
    readOnly?: boolean;
  }): {
    selected: Array<{ tool: UniversalToolDescriptor; score: number; reasons: string[] }>;
    blockedTools: BlockedToolSummary[];
  } {
    const ownerUid = options.ownerUid || 'local';
    const tools = this.listTools(ownerUid);
    const intentTokens = Array.from(
      new Set(
        String(options.intent || '')
          .toLowerCase()
          .split(/[^a-z0-9áéíóúñ._-]+/i)
          .filter((t) => t.length >= 3)
      )
    );
    const roleText = `${options.agentRole || ''} ${options.agentSpecialty || ''}`.toLowerCase();
    const roleTokens = Array.from(
      new Set(roleText.split(/[^a-z0-9áéíóúñ_-]+/i).filter((t) => t.length >= 3))
    );
    const engineSet = new Set(options.engines || []);
    const allowedSet = new Set((options.allowedTools || []).map((a) => a.toLowerCase()));

    const scored: Array<{ tool: UniversalToolDescriptor; score: number; reasons: string[] }> = [];
    const blockedTools: BlockedToolSummary[] = [];

    for (const tool of tools) {
      const readiness = tool.readinessState || (tool.available ? 'AVAILABLE' : 'UNAVAILABLE');
      if (!options.includeUnavailable && (readiness === 'UNAVAILABLE' || readiness === 'BLOCKED')) {
        continue;
      }

      if (options.readOnly) {
        const blockReason = getReadOnlyBlockReason(tool);
        if (blockReason) {
          blockedTools.push({
            id: tool.id,
            name: tool.name,
            riskLevel: tool.riskLevel,
            permissions: [...tool.permissions],
            reason: blockReason,
          });
          continue;
        }
      }

      let score = 0;
      const reasons: string[] = [];
      const hay = `${tool.id} ${tool.name} ${tool.description} ${(tool.capabilities || []).join(' ')}`.toLowerCase();

      // 1. Objective alignment
      let intentHits = 0;
      for (const tok of intentTokens) {
        if (hay.includes(tok)) intentHits += 1;
      }
      if (intentHits > 0) {
        score += Math.min(8, intentHits * 2);
        reasons.push(`coincidencia con intención (${intentHits})`);
      }

      // 2. Engine affinity
      if (engineSet.has(tool.engine)) {
        score += 3;
        reasons.push(`motor:${tool.engine}`);
      }

      // 3. Agent role/specialty & allowedTools compatibility
      let roleHits = 0;
      for (const tok of roleTokens) {
        if (hay.includes(tok)) roleHits += 1;
      }
      if (roleHits > 0) {
        score += Math.min(6, roleHits * 1.5);
        reasons.push(`afinidad con rol (${roleHits})`);
      }
      if (
        allowedSet.size > 0 &&
        (allowedSet.has(tool.id.toLowerCase()) ||
          Array.from(allowedSet).some((a) => tool.id.toLowerCase().includes(a) || (tool.capabilities || []).some((c) => a.includes(c))))
      ) {
        score += 2.5;
        reasons.push('autorizada por agente');
      }

      // 4. Real readiness boost / penalty
      if (readiness === 'READY') {
        score += 3;
        reasons.push('estado:READY');
      } else if (readiness === 'AVAILABLE') {
        score += 1;
        reasons.push('estado:AVAILABLE');
      } else {
        score -= 5;
        reasons.push(`estado:${readiness}`);
      }

      // 5. Risk & cost preference (prefer low-risk, low-cost when tied)
      if (tool.riskLevel === 'LOW') {
        score += 1;
        if (options.readOnly) reasons.push('solo lectura verificable');
      } else if (tool.riskLevel === 'SENSITIVE') {
        score -= 1.5;
      }

      if (tool.costTier === 'low') score += 0.8;
      else if (tool.costTier === 'high') score -= 0.5;

      // 6. Historical reliability
      if (typeof tool.successRate === 'number') {
        score += (tool.successRate - 0.5) * 2;
        reasons.push(`éxito histórico:${Math.round(tool.successRate * 100)}%`);
      }

      if (score > 0.5) {
        scored.push({ tool, score: Number(score.toFixed(2)), reasons });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    const maxTools = Math.max(1, Math.min(20, options.maxTools ?? 6));
    return {
      selected: scored.slice(0, maxTools),
      blockedTools,
    };
  }

  /**
   * Contextual tool selection (Dispatcher 3.0): evaluates objective tokens, engine affinity,
   * agent specialty/allowedTools, real readinessState, risk level, historical success rate, and cost tier.
   */
  selectToolsContextual(options: {
    intent: string;
    ownerUid?: string;
    engines?: string[];
    agentRole?: string;
    agentSpecialty?: string;
    allowedTools?: string[];
    maxTools?: number;
    includeUnavailable?: boolean;
    readOnly?: boolean;
  }): Array<{ tool: UniversalToolDescriptor; score: number; reasons: string[] }> {
    return this.selectToolsWithPolicy(options).selected;
  }

  /**
   * Matches tools dynamically against an intent string using contextual scoring (backward compatible).
   */
  matchToolsForIntent(intent: string, ownerUid = 'local', readOnly?: boolean): UniversalToolDescriptor[] {
    return this.selectToolsContextual({ intent, ownerUid, maxTools: 12, readOnly }).map((x) => x.tool);
  }

  listExecutions(ownerUid = 'local', limit = 60): ToolDispatchResult[] {
    return this.history
      .filter((h) => ownerUid === '*' || h.ownerUid === ownerUid)
      .slice(-Math.max(1, Math.min(200, limit)))
      .map((h) => h.result)
      .reverse();
  }

  private recordResult(
    ownerUid: string,
    result: ToolDispatchResult,
    descriptor?: UniversalToolDescriptor
  ): ToolDispatchResult {
    const prev = this.stats.get(result.toolId);
    this.stats.set(result.toolId, {
      count: (prev?.count ?? 0) + 1,
      successCount: (prev?.successCount ?? 0) + (result.ok ? 1 : 0),
      lastStatus: result.status,
      lastExecutedAt: result.executedAt,
    });
    this.history.push({ ownerUid, result });
    if (this.history.length > UniversalExecutionDispatcher.MAX_HISTORY) {
      this.history.shift();
    }
    this.verifier.recordAuditEvent({
      ownerUid,
      actor: result.agentId || 'universal-dispatcher',
      taskId: result.taskId,
      capability: `dispatch:${result.toolId}`,
      decision:
        result.status === 'WAITING_APPROVAL'
          ? 'requires_approval'
          : result.status === 'BLOCKED'
            ? 'denied'
            : result.status === 'EXECUTED'
              ? 'executed'
              : 'failed',
      riskLevel: descriptor?.riskLevel || 'CONTROLLED',
      payload: {
        dispatchId: result.dispatchId,
        status: result.status,
        engine: result.engine,
        durationMs: result.durationMs,
        evidenceCount: result.evidences.length,
        error: result.error,
      },
    });
    return result;
  }

  private makeResult(
    req: ToolDispatchRequest,
    dispatchId: string,
    t0: number,
    partial: Omit<ToolDispatchResult, 'dispatchId' | 'toolId' | 'durationMs' | 'executedAt' | 'taskId' | 'agentId'>
  ): ToolDispatchResult {
    return {
      dispatchId,
      toolId: req.toolId,
      taskId: req.taskId,
      agentId: req.agentId,
      durationMs: Date.now() - t0,
      executedAt: new Date().toISOString(),
      ...partial,
    };
  }

  private checkPermission(
    ownerUid: string,
    req: ToolDispatchRequest,
    category: PermissionCategory,
    title: string,
    target: string
  ): { ok: true } | { ok: false; approvalId: string } {
    if (req.approvalId) {
      const consumed = this.permissions.consumeApprovedRequest(req.approvalId, ownerUid, category);
      if (consumed) return { ok: true };
    }
    const apr = this.permissions.requestApproval({
      ownerUid,
      taskId: req.taskId,
      category,
      title,
      description: `Tool dispatcher solicitó ${req.toolId} sobre ${target}.`,
      target,
      payloadSummary: { toolId: req.toolId, argsKeys: Object.keys(req.args || {}) },
    });
    return { ok: false, approvalId: apr.id };
  }

  /**
   * Executes a single registered tool through its REAL adapter with timeout,
   * AbortSignal cancellation, permission checks, and verifiable EvidenceItems.
   */
  async dispatchTool(
    req: ToolDispatchRequest,
    ownerUid = 'local',
    outerSignal?: AbortSignal
  ): Promise<ToolDispatchResult> {
    const t0 = Date.now();
    const dispatchId = `disp-${crypto.randomUUID().slice(0, 8)}`;
    const args = (req.args || {}) as Record<string, unknown>;
    const tools = this.listTools(ownerUid);
    const descriptor = tools.find((t) => t.id === req.toolId);

    if (!descriptor) {
      return this.recordResult(
        ownerUid,
        this.makeResult(req, dispatchId, t0, {
          ok: false,
          status: 'UNAVAILABLE',
          engine: 'orchestrator',
          evidences: [],
          error: `Herramienta "${req.toolId}" no está registrada en Universal Tool Registry.`,
        })
      );
    }

    // HARD BACKEND IMMUTABLE READ-ONLY ISOLATION:
    // Enforce whether the caller explicitly requested readOnly OR the linked task OR ANY ancestor task
    // has an immutable READ policy. Passing readOnly: false can NEVER weaken a parent or task policy.
    const taskPolicy = req.taskId ? this.verifier.getEffectivePolicy(req.taskId, ownerUid) : undefined;
    const parentPolicy = req.parentTaskId ? this.verifier.getEffectivePolicy(req.parentTaskId, ownerUid) : undefined;
    const effectiveReadOnly =
      req.readOnly === true || taskPolicy?.isReadOnly === true || parentPolicy?.isReadOnly === true;
    if (effectiveReadOnly) {
      const blockReason = getReadOnlyBlockReason(descriptor);
      if (blockReason) {
        return this.recordResult(
          ownerUid,
          this.makeResult(req, dispatchId, t0, {
            ok: false,
            status: 'BLOCKED',
            engine: descriptor.engine,
            evidences: [],
            error: `Bloqueado por política inmutable READ: ${blockReason}`,
          }),
          descriptor
        );
      }
      if (req.toolId.startsWith('mcp:')) {
        const parts = req.toolId.split(':');
        const serverId = parts[1] || '';
        const toolName = parts.slice(2).join(':');
        if (this.mcpManager.isToolMutating(serverId, toolName, ownerUid)) {
          return this.recordResult(
            ownerUid,
            this.makeResult(req, dispatchId, t0, {
              ok: false,
              status: 'BLOCKED',
              engine: 'mcp',
              evidences: [],
              error: `Bloqueado por aislamiento de solo lectura: la herramienta MCP "${toolName}" es mutante o no está verificada como solo lectura.`,
            }),
            descriptor
          );
        }
      }
    }

    if (outerSignal?.aborted) {
      return this.recordResult(
        ownerUid,
        this.makeResult(req, dispatchId, t0, {
          ok: false,
          status: 'CANCELLED',
          engine: descriptor.engine,
          evidences: [],
          error: 'Despacho cancelado antes de iniciar.',
        }),
        descriptor
      );
    }

    const timeoutMs = Math.max(500, Math.min(120_000, req.timeoutMs ?? descriptor.timeoutMs ?? 30_000));
    const localController = new AbortController();
    const onOuterAbort = () => localController.abort(outerSignal?.reason);
    outerSignal?.addEventListener('abort', onOuterAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      localController.abort(new Error(`Timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    const finish = (
      partial: Omit<ToolDispatchResult, 'dispatchId' | 'toolId' | 'durationMs' | 'executedAt' | 'taskId' | 'agentId'>
    ) => this.recordResult(ownerUid, this.makeResult(req, dispatchId, t0, partial), descriptor);

    try {
      const evidences: EvidenceItem[] = [];

      // 1. Real read-only specialized capability analyzers (`cap:<id>`)
      if (req.toolId.startsWith('cap:')) {
        if (!this.toolRegistry) {
          return finish({
            ok: false,
            status: 'UNAVAILABLE',
            engine: 'capability',
            evidences: [],
            error: 'ToolCapabilityRegistry no está inicializado.',
          });
        }
        const capId = req.toolId.slice(4);
        const sandboxRoot = this.workspace.getSandboxRoot(ownerUid);
        const rel = typeof args.relPath === 'string' && args.relPath.trim() ? args.relPath.trim() : '.';
        const targetDir = this.permissions.assertPathWithinRoot(rel, sandboxRoot);
        const execArgs: Record<string, unknown> = {};
        if (typeof args.focus === 'string') execArgs.focus = args.focus;
        if (typeof args.query === 'string') execArgs.query = args.query;
        if (typeof args.maxFiles === 'number') execArgs.maxFiles = args.maxFiles;

        const run = this.toolRegistry.executeCapability(capId, targetDir, execArgs);
        const detail = `${run.summary}${run.findings.length > 0 ? ` [hallazgos=${run.findings.length}${run.ok ? '' : ', gate=FAIL'}]` : ''}`;
        const ev = this.verifier.createEvidence({
          type: 'tool_response',
          label: `Capability ${capId}${run.domain ? ` (${run.domain})` : ''}`,
          verified: run.ok,
          detail,
          sha256: run.sha256,
          path: targetDir,
        });
        evidences.push(ev);
        return finish({
          ok: run.ok,
          status: run.ok ? 'EXECUTED' : 'FAILED',
          engine: 'capability',
          output: run,
          evidences,
          error: run.ok ? undefined : run.summary,
        });
      }

      // 2. MCP remote tool (`mcp:<serverId>:<toolName>`)
      if (req.toolId.startsWith('mcp:')) {
        const parts = req.toolId.split(':');
        const serverId = parts[1];
        const toolName = parts.slice(2).join(':');
        if (!serverId || !toolName) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'mcp',
            evidences: [],
            error: `Identificador MCP inválido: ${req.toolId}`,
          });
        }
        if (!descriptor.available) {
          return finish({
            ok: false,
            status: 'UNAVAILABLE',
            engine: 'mcp',
            evidences: [],
            error: `Servidor MCP "${serverId}" no está conectado.`,
          });
        }
        const isMutatingMcp = this.mcpManager.isToolMutating(serverId, toolName, ownerUid);
        let approvedMutating = false;
        if (isMutatingMcp) {
          if (effectiveReadOnly) {
            return finish({
              ok: false,
              status: 'BLOCKED',
              engine: 'mcp',
              evidences: [],
              error: `Bloqueado por aislamiento de solo lectura: MCP "${toolName}" es mutante.`,
            });
          }
          const perm = this.checkPermission(
            ownerUid,
            req,
            'mcp_tool_mutate',
            `Ejecutar herramienta MCP mutante ${toolName}`,
            `mcp:${serverId}:${toolName}`
          );
          if (!perm.ok) {
            return finish({
              ok: false,
              status: 'WAITING_APPROVAL',
              engine: 'mcp',
              evidences: [],
              pendingApprovalId: perm.approvalId,
              error: `Herramienta MCP "${toolName}" requiere aprobación explícita de un solo uso.`,
            });
          }
          approvedMutating = true;
        }
        const mcpRes = await this.mcpManager.callTool(serverId, toolName, args, {
          ownerUid,
          approvedMutating,
          signal: localController.signal,
        });
        const ev = this.verifier.createEvidence({
          type: 'tool_response',
          label: `MCP ${serverId}/${toolName}`,
          verified: !mcpRes.isError,
          detail: JSON.stringify(mcpRes.content).slice(0, 400),
        });
        evidences.push(ev);
        return finish({
          ok: !mcpRes.isError,
          status: mcpRes.isError ? 'FAILED' : 'EXECUTED',
          engine: 'mcp',
          output: mcpRes,
          evidences,
          error: mcpRes.isError ? 'La herramienta MCP devolvió isError=true.' : undefined,
        });
      }

      // 3. Computer Use tools
      if (req.toolId === 'native:computer_use.probe') {
        const probeRes = await this.computerUse.executeAction({ action: 'probe' }, ownerUid, localController.signal);
        if (probeRes.evidence) evidences.push(probeRes.evidence);
        return finish({
          ok: probeRes.ok,
          status: probeRes.ok ? 'EXECUTED' : 'FAILED',
          engine: 'computer_use',
          output: probeRes.data,
          evidences,
          error: probeRes.error,
        });
      }

      if (req.toolId === 'native:computer_use.interact') {
        const cuReq = {
          ...(args as unknown as DesktopActionRequest),
          approvalId: req.approvalId || (typeof args.approvalId === 'string' ? args.approvalId : undefined),
        };
        if (!cuReq.action) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'computer_use',
            evidences: [],
            error: 'Se requiere args.action para native:computer_use.interact.',
          });
        }
        const res = await this.computerUse.executeAction(cuReq, ownerUid, localController.signal);
        if (res.evidence) evidences.push(res.evidence);
        return finish({
          ok: res.ok,
          status: res.requiresApproval
            ? 'WAITING_APPROVAL'
            : res.unavailableReason
              ? 'UNAVAILABLE'
              : res.ok
                ? 'EXECUTED'
                : 'FAILED',
          engine: 'computer_use',
          output: res,
          evidences,
          pendingApprovalId: res.approvalRequest?.id,
          error: res.error,
        });
      }

      if (req.toolId === 'native:computer_use.linux_worker') {
        const shouldConnect = Boolean(args.connect);
        const toolName = typeof args.toolName === 'string' ? args.toolName.trim() : '';
        if (toolName) {
          const workerSt = this.linuxWorker.getStatus();
          if (!workerSt.connected) {
            return finish({
              ok: false,
              status: 'UNAVAILABLE',
              engine: 'computer_use',
              output: workerSt,
              evidences: [],
              error: `computer-use-linux worker no está conectado (etapa actual: ${workerSt.stage}).`,
            });
          }
          const callRes = await this.linuxWorker.callTool(
            toolName,
            (args.args as Record<string, unknown>) || {},
            { timeoutMs, signal: localController.signal }
          );
          const ev = this.verifier.createEvidence({
            type: 'desktop_action',
            label: `computer-use-linux:${toolName}`,
            verified: callRes.ok,
            detail: callRes.ok
              ? `Roundtrip stdio MCP completado (${callRes.durationMs}ms).`
              : callRes.error || 'Error en worker stdio MCP.',
          });
          evidences.push(ev);
          return finish({
            ok: callRes.ok,
            status: callRes.ok ? 'EXECUTED' : 'FAILED',
            engine: 'computer_use',
            output: { ...callRes, workerStatus: this.linuxWorker.getStatus() },
            evidences,
            error: callRes.error,
          });
        }

        const status = shouldConnect
          ? await this.linuxWorker.connect({ timeoutMs })
          : await this.linuxWorker.probe();
        const ev = this.verifier.createEvidence({
          type: 'desktop_probe',
          label: `computer-use-linux worker (${status.stage})`,
          verified: true,
          detail: `stage=${status.stage}, detected=${status.detected}, available=${status.available}, connected=${status.connected}, tools=${status.toolsCount}`,
        });
        evidences.push(ev);
        return finish({
          ok: shouldConnect ? status.connected : true,
          status: status.detected || !shouldConnect ? 'EXECUTED' : 'UNAVAILABLE',
          engine: 'computer_use',
          output: status,
          evidences,
          error: shouldConnect && !status.connected ? status.lastError || 'No se pudo conectar el worker.' : undefined,
        });
      }

      // 4. Browser tools
      if (req.toolId === 'native:browser.extract') {
        const url = typeof args.url === 'string' ? args.url.trim() : '';
        if (!url) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'browser',
            evidences: [],
            error: 'Se requiere args.url para native:browser.extract.',
          });
        }
        const tab = await this.browser.openAndExtract({
          url,
          ownerUid,
          preferEngine:
            (args.preferEngine as 'auto' | 'http_dom' | 'cdp_remote' | 'firefox_webdriver') || 'auto',
          signal: localController.signal,
        });
        const ev = this.verifier.createEvidence({
          type: 'dom_extract',
          label: `URL extraída: ${tab.title}`,
          verified: tab.status === 'ready',
          url: tab.url,
          detail: `${tab.linksCount} enlaces, ${tab.headings.length} encabezados, motor=${tab.engine}.`,
        });
        evidences.push(ev);
        return finish({
          ok: tab.status === 'ready',
          status: tab.status === 'ready' ? 'EXECUTED' : 'FAILED',
          engine: 'browser',
          output: tab,
          evidences,
          error: tab.lastError,
        });
      }

      if (req.toolId === 'native:browser.research') {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        if (!query) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'browser',
            evidences: [],
            error: 'Se requiere args.query para native:browser.research.',
          });
        }
        const maxSources = typeof args.maxSources === 'number' ? Math.max(1, Math.min(5, args.maxSources)) : 3;
        const report = await this.browser.researchAndCompare({
          query: query.slice(0, 200),
          maxSources,
          ownerUid,
          signal: localController.signal,
        });
        const ev = this.verifier.createEvidence({
          type: 'report',
          label: `Investigación web (${report.totalSourcesOpened}/${report.sources.length} fuentes)`,
          verified: report.totalSourcesOpened > 0,
          detail: report.query,
        });
        evidences.push(ev);
        return finish({
          ok: report.totalSourcesOpened > 0,
          status: report.totalSourcesOpened > 0 ? 'EXECUTED' : 'FAILED',
          engine: 'browser',
          output: report,
          evidences,
          error: report.totalSourcesOpened === 0 ? 'No se pudo abrir ninguna fuente web.' : undefined,
        });
      }

      if (req.toolId === 'native:browser.interact') {
        const brReq: BrowserInteractiveActionRequest = {
          ...(args as unknown as BrowserInteractiveActionRequest),
          approvalId: req.approvalId || (typeof args.approvalId === 'string' ? args.approvalId : undefined),
        };
        if (!brReq.action) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'browser',
            evidences: [],
            error: 'Se requiere args.action para native:browser.interact.',
          });
        }
        const res = await this.browser.performAction(brReq, ownerUid);
        if (res.evidence) evidences.push(res.evidence);
        return finish({
          ok: res.ok,
          status: res.requiresApproval ? 'WAITING_APPROVAL' : res.ok ? 'EXECUTED' : 'FAILED',
          engine: 'browser',
          output: res,
          evidences,
          pendingApprovalId: res.approvalRequest?.id,
          error: res.error,
        });
      }

      // 5. Workflow tools
      if (req.toolId === 'native:workflow.status' || req.toolId === 'native:workflow.engine') {
        const wfs = this.workflows.listWorkflows(ownerUid);
        const sched = this.workflows.getSchedulerStatus(ownerUid);
        const ev = this.verifier.createEvidence({
          type: 'report',
          label: 'Estado de Workflows y Programador',
          verified: true,
          detail: `${wfs.length} flujo(s) guardado(s), ${sched.scheduledActive} programado(s), ${sched.recoveredOverdueCount} vencido(s).`,
        });
        evidences.push(ev);
        return finish({
          ok: true,
          status: 'EXECUTED',
          engine: 'workflow',
          output: { workflows: wfs, scheduler: sched },
          evidences,
        });
      }

      if (req.toolId === 'native:workflow.run') {
        const workflowId = typeof args.workflowId === 'string' ? args.workflowId.trim() : '';
        if (!workflowId) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workflow',
            evidences: [],
            error: 'Se requiere args.workflowId para native:workflow.run.',
          });
        }
        const run = await this.workflows.runWorkflow(workflowId, ownerUid, {
          approvalId: req.approvalId,
        });
        const ev = this.verifier.createEvidence({
          type: 'report',
          label: `Workflow run ${run.id}`,
          verified: run.status === 'COMPLETED',
          detail: `${run.workflowName}: ${run.status} (${run.stepResults.length} pasos).`,
        });
        evidences.push(ev);
        return finish({
          ok: run.status !== 'FAILED',
          status:
            run.status === 'WAITING_APPROVAL'
              ? 'WAITING_APPROVAL'
              : run.status === 'FAILED'
                ? 'FAILED'
                : 'EXECUTED',
          engine: 'workflow',
          output: run,
          evidences,
          pendingApprovalId: run.pendingApprovalId,
        });
      }

      if (req.toolId === 'native:workflow.organize_propose') {
        const projectPath = typeof args.projectPath === 'string' && args.projectPath.trim() ? args.projectPath.trim() : '.';
        const prop = this.workflows.proposeFileOrganization(projectPath, ownerUid);
        const apr = this.workflows.requestOrganizationApproval(prop.id, ownerUid);
        const ev = this.verifier.createEvidence({
          type: 'report',
          label: `Propuesta de organización (${prop.id})`,
          verified: true,
          detail: `${prop.totalFilesScanned} archivo(s) escaneado(s) sin mover disco. Esperando aprobación ${apr.id}.`,
        });
        evidences.push(ev);
        return finish({
          ok: true,
          status: 'WAITING_APPROVAL',
          engine: 'workflow',
          output: { proposal: prop, approval: apr },
          evidences,
          pendingApprovalId: apr.id,
        });
      }

      // 6. Workspace 3.0 sandbox tools
      if (
        req.toolId === 'native:workspace.inspect' ||
        req.toolId === 'native:workspace.sandbox' ||
        req.toolId === 'native:workspace.list'
      ) {
        const sandboxRoot = this.workspace.getSandboxRoot(ownerUid);
        const rel = typeof args.relPath === 'string' && args.relPath.trim() ? args.relPath.trim() : '.';
        const absDir = this.permissions.assertPathWithinRoot(rel, sandboxRoot);
        const entries = fs.existsSync(absDir)
          ? fs.readdirSync(absDir, { withFileTypes: true }).slice(0, 80)
          : [];
        const names = entries.map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
        const keyFiles = ['package.json', 'tsconfig.json', 'index.html', 'src', 'tests'].filter((k) =>
          fs.existsSync(path.join(absDir, k))
        );
        const detail = `Inspeccionado workspace (solo lectura): ${names.length} entrada(s). Clave: ${keyFiles.join(', ') || 'ninguno'}.`;
        const ev = this.verifier.createEvidence({
          type: 'report',
          label: 'Inspección de solo lectura del workspace',
          verified: true,
          path: absDir,
          detail,
        });
        evidences.push(ev);
        return finish({
          ok: true,
          status: 'EXECUTED',
          engine: 'workspace',
          output: { root: absDir, relPath: rel, entries: names, keyFiles },
          evidences,
        });
      }

      if (req.toolId === 'native:workspace.read') {
        const rel = typeof args.relPath === 'string' ? args.relPath.trim() : '';
        if (!rel) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: 'Se requiere args.relPath para native:workspace.read.',
          });
        }
        const sandboxRoot = this.workspace.getSandboxRoot(ownerUid);
        const absPath = this.permissions.assertPathWithinRoot(rel, sandboxRoot);
        const relFromSandbox = path.relative(sandboxRoot, absPath);
        if (isSensitiveSecretPath(rel) || isSensitiveSecretPath(relFromSandbox)) {
          const hasSecretApproval = req.approvalId
            ? this.permissions.consumeApprovedRequest(req.approvalId, ownerUid, 'security_config', {
                requestedTools: [req.toolId],
              })
            : false;
          if (!hasSecretApproval) {
            this.verifier.recordAuditEvent({
              ownerUid,
              actor: req.agentId || 'universal-dispatcher',
              taskId: req.taskId,
              capability: `dispatch:${req.toolId}`,
              decision: 'denied',
              riskLevel: 'SENSITIVE',
              payload: { relPath: rel, reason: 'secret_file_protection' },
            });
            return finish({
              ok: false,
              status: 'BLOCKED',
              engine: 'workspace',
              evidences: [],
              error: `Acceso bloqueado por protección de secretos: "${rel}" contiene credenciales o claves sensibles.`,
            });
          }
        }
        if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: `Archivo no encontrado en sandbox: ${rel}`,
          });
        }
        const maxBytes = typeof args.maxBytes === 'number' ? Math.max(128, Math.min(200_000, args.maxBytes)) : 65_536;
        const stat = fs.statSync(absPath);
        const raw = fs.readFileSync(absPath);
        const truncated = raw.byteLength > maxBytes;
        const content = raw.subarray(0, maxBytes).toString('utf-8');
        const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
        const ev = this.verifier.createEvidence({
          type: 'file_verified',
          label: `Lectura: ${rel}`,
          verified: true,
          path: absPath,
          sha256,
          detail: `Leídos ${Math.min(raw.byteLength, maxBytes)}/${stat.size} bytes.`,
        });
        evidences.push(ev);
        return finish({
          ok: true,
          status: 'EXECUTED',
          engine: 'workspace',
          output: { relPath: rel, content, sha256, sizeBytes: stat.size, truncated },
          evidences,
        });
      }

      if (req.toolId === 'native:workspace.write') {
        const rel = typeof args.relPath === 'string' ? args.relPath.trim() : '';
        const content = typeof args.content === 'string' ? args.content : null;
        if (!rel || content === null) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: 'Se requieren args.relPath y args.content (string) para native:workspace.write.',
          });
        }
        const sandboxRoot = this.workspace.getSandboxRoot(ownerUid);
        const absPath = this.permissions.assertPathWithinRoot(rel, sandboxRoot);
        const relFromSandbox = path.relative(sandboxRoot, absPath);
        if (isSensitiveSecretPath(rel) || isSensitiveSecretPath(relFromSandbox)) {
          const perm = this.checkPermission(ownerUid, req, 'security_config', `Escribir archivo sensible ${rel}`, rel);
          if (!perm.ok) {
            return finish({
              ok: false,
              status: 'WAITING_APPROVAL',
              engine: 'workspace',
              evidences: [],
              pendingApprovalId: perm.approvalId,
              error: `Escritura bloqueada por protección de secretos: "${rel}" requiere aprobación security_config.`,
            });
          }
        } else if (args.requireApproval === true) {
          const perm = this.checkPermission(ownerUid, req, 'file_write', `Escribir archivo ${rel}`, rel);
          if (!perm.ok) {
            return finish({
              ok: false,
              status: 'WAITING_APPROVAL',
              engine: 'workspace',
              evidences: [],
              pendingApprovalId: perm.approvalId,
              error: 'Escritura en espera de aprobación explícita del usuario.',
            });
          }
        }
        const resolvedTarget = path.resolve(absPath);
        const ownerProjects = this.workspace.listProjectRecords(ownerUid, {
          includeArchived: true,
          includeTrashed: true,
        });
        const containingProject = ownerProjects.find((p) => {
          if (!p.path) return false;
          const pRoot = path.resolve(p.path);
          return resolvedTarget === pRoot || resolvedTarget.startsWith(`${pRoot}${path.sep}`);
        });
        if (containingProject?.deletedAt) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: `Operación bloqueada: "${containingProject.name}" está en la papelera. Restáuralo antes de modificar sus archivos.`,
          });
        }
        if (containingProject?.archived) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: `Operación bloqueada: "${containingProject.name}" está archivado. Desarchívalo antes de modificar sus archivos.`,
          });
        }
        if (fs.existsSync(absPath)) {
          const expectedSha = typeof args.expectedSha256 === 'string' ? args.expectedSha256.trim() : '';
          const overwrite = args.overwrite !== false;
          const currentSha = computeFileSha256Safe(absPath);
          if (expectedSha && currentSha && expectedSha !== currentSha) {
            return finish({
              ok: false,
              status: 'FAILED',
              engine: 'workspace',
              evidences: [],
              error: `Conflicto optimista detectado en "${rel}": SHA-256 actual (${currentSha.slice(0, 12)}) no coincide con expectedSha256 (${expectedSha.slice(0, 12)}).`,
            });
          }
          if (!overwrite) {
            return finish({
              ok: false,
              status: 'FAILED',
              engine: 'workspace',
              evidences: [],
              error: `El archivo "${rel}" ya existe y overwrite=false.`,
            });
          }
          if (containingProject?.path) {
            const relFile = path.relative(containingProject.path, absPath).split(path.sep).join('/');
            if (relFile && !relFile.startsWith('..')) {
              try {
                this.workspace.createBackupRecord(
                  relFile,
                  absPath,
                  containingProject.path,
                  '',
                  ownerUid
                );
              } catch {
                return finish({
                  ok: false,
                  status: 'FAILED',
                  engine: 'workspace',
                  evidences: [],
                  error: `No se pudo crear respaldo previo antes de sobrescribir "${rel}". Se conservó el archivo original.`,
                });
              }
            }
          }
        }
        fs.mkdirSync(path.dirname(absPath), { recursive: true });
        fs.writeFileSync(absPath, content, 'utf-8');
        const verified = this.verifier.verifyFileExists(absPath, `Archivo guardado: ${rel}`);
        evidences.push(verified.evidence);
        return finish({
          ok: verified.check.passed,
          status: verified.check.passed ? 'EXECUTED' : 'FAILED',
          engine: 'workspace',
          output: {
            relPath: rel,
            absPath,
            sha256: verified.evidence.sha256,
            sizeBytes: Buffer.byteLength(content, 'utf-8'),
            verified: verified.check.passed,
          },
          evidences,
          error: verified.check.passed ? undefined : verified.check.detail,
        });
      }

      if (req.toolId === 'native:workspace.mkdir') {
        const rel = typeof args.relPath === 'string' ? args.relPath.trim() : '';
        if (!rel) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: 'Se requiere args.relPath para native:workspace.mkdir.',
          });
        }
        const sandboxRoot = this.workspace.getSandboxRoot(ownerUid);
        const absDir = this.permissions.assertPathWithinRoot(rel, sandboxRoot);
        const resolvedDir = path.resolve(absDir);
        const ownerProjects = this.workspace.listProjectRecords(ownerUid, {
          includeArchived: true,
          includeTrashed: true,
        });
        const containingProject = ownerProjects.find((p) => {
          if (!p.path) return false;
          const pRoot = path.resolve(p.path);
          return resolvedDir === pRoot || resolvedDir.startsWith(`${pRoot}${path.sep}`);
        });
        if (containingProject?.deletedAt) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: `Operación bloqueada: "${containingProject.name}" está en la papelera. Restáuralo antes de modificar sus carpetas.`,
          });
        }
        if (containingProject?.archived) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: `Operación bloqueada: "${containingProject.name}" está archivado. Desarchívalo antes de modificar sus carpetas.`,
          });
        }
        const existed = fs.existsSync(absDir);
        fs.mkdirSync(absDir, { recursive: true });
        const existsNow = fs.existsSync(absDir) && fs.statSync(absDir).isDirectory();
        const ev = this.verifier.createEvidence({
          type: 'file_verified',
          label: `Directorio creado: ${rel}`,
          verified: existsNow,
          path: absDir,
          detail: existed ? `Directorio ya existía: ${rel}` : `Directorio creado y verificado: ${rel}`,
        });
        evidences.push(ev);
        return finish({
          ok: existsNow,
          status: existsNow ? 'EXECUTED' : 'FAILED',
          engine: 'workspace',
          output: { relPath: rel, absPath: absDir, created: !existed && existsNow, verified: existsNow },
          evidences,
        });
      }

      if (req.toolId === 'native:workspace.delete') {
        const rel = typeof args.relPath === 'string' ? args.relPath.trim() : '';
        if (!rel) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: 'Se requiere args.relPath para native:workspace.delete.',
          });
        }
        const sandboxRoot = this.workspace.getSandboxRoot(ownerUid);
        const absPath = this.permissions.assertPathWithinRoot(rel, sandboxRoot);
        const perm = this.checkPermission(ownerUid, req, 'file_delete', `Eliminar archivo ${rel}`, rel);
        if (!perm.ok) {
          return finish({
            ok: false,
            status: 'WAITING_APPROVAL',
            engine: 'workspace',
            evidences: [],
            pendingApprovalId: perm.approvalId,
            error: 'Eliminación detenida en espera de aprobación explícita de un solo uso.',
          });
        }
        if (!fs.existsSync(absPath)) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: `La ruta no existe en el sandbox: ${rel}`,
          });
        }
        if (path.resolve(absPath) === path.resolve(sandboxRoot)) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: 'Prohibido eliminar la raíz completa del sandbox.',
          });
        }
        const resolvedTarget = path.resolve(absPath);
        const ownerProjects = this.workspace.listProjectRecords(ownerUid, {
          includeArchived: true,
          includeTrashed: true,
        });
        const containingProject = ownerProjects.find((p) => {
          if (!p.path) return false;
          const pRoot = path.resolve(p.path);
          return resolvedTarget === pRoot || resolvedTarget.startsWith(`${pRoot}${path.sep}`);
        });
        if (containingProject?.deletedAt) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: `Operación bloqueada: "${containingProject.name}" está en la papelera. Restáuralo antes de modificar sus archivos.`,
          });
        }
        if (containingProject?.archived) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: `Operación bloqueada: "${containingProject.name}" está archivado. Desarchívalo antes de modificar sus archivos.`,
          });
        }
        // Prevent silent deletion: back up affected files before removing from disk
        const backupRoot = containingProject?.path || sandboxRoot;
        const backupTargets = (cur: string) => {
          const st = fs.lstatSync(cur);
          if (st.isSymbolicLink()) return;
          if (st.isFile()) {
            const relFile = path.relative(backupRoot, cur).split(path.sep).join('/');
            if (relFile && !relFile.startsWith('..')) {
              this.workspace.createBackupRecord(relFile, cur, backupRoot, 'before-delete-', ownerUid);
            }
          } else if (st.isDirectory()) {
            for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
              backupTargets(path.join(cur, entry.name));
            }
          }
        };
        try {
          backupTargets(absPath);
        } catch {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: `No se pudo crear respaldo previo antes de eliminar ${rel}. Se conservó el archivo original.`,
          });
        }
        fs.rmSync(absPath, { recursive: true, force: false });
        const verified = this.verifier.verifyFileDeleted(absPath, `Eliminado (con respaldo): ${rel}`);
        evidences.push(verified.evidence);
        return finish({
          ok: verified.check.passed,
          status: verified.check.passed ? 'EXECUTED' : 'FAILED',
          engine: 'workspace',
          output: { relPath: rel, deleted: verified.check.passed, verified: verified.check.passed },
          evidences,
          error: verified.check.passed ? undefined : verified.check.detail,
        });
      }

      if (req.toolId === 'native:workspace.test_runner') {
        const script = typeof args.script === 'string' ? args.script.trim() : '';
        if (!script || !ALLOWED_TEST_RUNNER_SCRIPTS.has(script)) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: `Script "${script}" no permitido. Allowlist estricta: ${Array.from(ALLOWED_TEST_RUNNER_SCRIPTS).join(', ')}.`,
          });
        }
        const sandboxRoot = this.workspace.getSandboxRoot(ownerUid);
        const rel = typeof args.relPath === 'string' && args.relPath.trim() ? args.relPath.trim() : '.';
        const cwd = this.permissions.assertPathWithinRoot(rel, sandboxRoot);
        const pkgPath = path.join(cwd, 'package.json');
        if (!fs.existsSync(pkgPath)) {
          return finish({
            ok: false,
            status: 'UNAVAILABLE',
            engine: 'workspace',
            evidences: [],
            error: `No se encontró package.json en ${rel}.`,
          });
        }
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as { scripts?: Record<string, string> };
        if (!pkg.scripts || !pkg.scripts[script]) {
          return finish({
            ok: false,
            status: 'UNAVAILABLE',
            engine: 'workspace',
            evidences: [],
            error: `El script "${script}" no está definido en package.json.`,
          });
        }
        try {
          const { stdout, stderr } = await execFileAsync('npm', ['run', script], {
            cwd,
            timeout: timeoutMs,
            signal: localController.signal,
            shell: false,
          });
          const ev = this.verifier.createEvidence({
            type: 'command_output',
            label: `npm run ${script} (exit 0)`,
            verified: true,
            path: cwd,
            detail: (stdout || stderr || 'OK').trim().slice(0, 400),
          });
          evidences.push(ev);
          return finish({
            ok: true,
            status: 'EXECUTED',
            engine: 'workspace',
            output: {
              script,
              exitOk: true,
              stdout: stdout.slice(0, 8000),
              stderr: stderr.slice(0, 4000),
            },
            evidences,
          });
        } catch (runErr) {
          const e = runErr as { message?: string; stdout?: string; stderr?: string; code?: number | string };
          const ev = this.verifier.createEvidence({
            type: 'command_output',
            label: `npm run ${script} (falló)`,
            verified: false,
            path: cwd,
            detail: String(e.stderr || e.stdout || e.message || 'Error').trim().slice(0, 400),
          });
          evidences.push(ev);
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            output: {
              script,
              exitOk: false,
              code: e.code,
              stdout: String(e.stdout || '').slice(0, 4000),
              stderr: String(e.stderr || '').slice(0, 4000),
            },
            evidences,
            error: e.message || `npm run ${script} falló.`,
          });
        }
      }

      if (req.toolId === 'native:workspace.git_status' || req.toolId === 'native:workspace.git_diff') {
        const gitAvail = await this.isGitBinaryAvailable();
        if (!gitAvail) {
          return finish({
            ok: false,
            status: 'UNAVAILABLE',
            engine: 'workspace',
            evidences: [],
            error: 'Binario git no disponible en PATH.',
          });
        }
        const sandboxRoot = this.workspace.getSandboxRoot(ownerUid);
        const rel = typeof args.relPath === 'string' && args.relPath.trim() ? args.relPath.trim() : '.';
        const cwd = this.permissions.assertPathWithinRoot(rel, sandboxRoot);
        if (!this.detectGitRepoSync(ownerUid, rel)) {
          return finish({
            ok: false,
            status: 'UNAVAILABLE',
            engine: 'workspace',
            evidences: [],
            error: `El directorio "${rel}" no pertenece a un repositorio Git (.git no encontrado).`,
          });
        }
        const gitArgs =
          req.toolId === 'native:workspace.git_status'
            ? ['status', '--short', '--branch']
            : args.statOnly === false
              ? ['diff']
              : ['diff', '--stat'];
        const allowed = this.permissions.isCommandAllowed('git', gitArgs);
        if (!allowed.allowed) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: allowed.reason || 'Comando git rechazado por política de seguridad.',
          });
        }
        const { stdout } = await execFileAsync('git', gitArgs, {
          cwd,
          timeout: timeoutMs,
          signal: localController.signal,
        });
        const ev = this.verifier.createEvidence({
          type: 'command_output',
          label: `git ${gitArgs[0]} (solo lectura)`,
          verified: true,
          path: cwd,
          detail: stdout.trim().slice(0, 400) || '(sin cambios / limpio)',
        });
        evidences.push(ev);
        return finish({
          ok: true,
          status: 'EXECUTED',
          engine: 'workspace',
          output: {
            command: `git ${gitArgs.join(' ')}`,
            output: stdout.slice(0, 12_000),
            clean: stdout.trim().length === 0,
          },
          evidences,
        });
      }

      return finish({
        ok: false,
        status: 'UNAVAILABLE',
        engine: descriptor.engine,
        evidences: [],
        error: `No existe adaptador ejecutable registrado para "${req.toolId}".`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isCancelled = localController.signal.aborted && !timedOut;
      this.recovery.diagnoseAndRecord({
        ownerUid,
        engine: descriptor.engine === 'capability' || descriptor.engine === 'orchestrator' ? 'workspace' : descriptor.engine,
        agentName: req.agentId || 'Universal Dispatcher',
        toolName: req.toolId,
        error: err,
        isIdempotent: descriptor.riskLevel === 'LOW',
      });
      return finish({
        ok: false,
        status: timedOut ? 'TIMEOUT' : isCancelled ? 'CANCELLED' : 'FAILED',
        engine: descriptor.engine,
        evidences: [],
        error: timedOut ? `Timeout ejecutando ${req.toolId} (${timeoutMs}ms).` : msg,
      });
    } finally {
      clearTimeout(timer);
      outerSignal?.removeEventListener('abort', onOuterAbort);
    }
  }
}
