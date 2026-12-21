import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AutonomousControlHub } from '../server/autonomous/autonomousControlHub.ts';
import { AGENT_SPECIALIZATION_ROUTING } from '../server/autonomous/multiAgentCoordinator.ts';
import { runReadOnlyWorkspaceInspection } from '../server/autonomous/workspaceInspector.ts';
import { ToolCapabilityRegistry } from '../server/capabilities/toolRegistry.ts';
import { SPECIALIZED_AGENT_CATALOG } from '../server/engineering/agents/catalog.ts';
import { SkillRegistry } from '../server/engineering/skills/registry.ts';
import { McpClientManager } from '../server/mcp/client.ts';
import { MultiAgentMessageBus } from '../server/orchestrator/messageBus.ts';
import { WorkspaceManager } from '../server/workspace.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createIsolatedStack() {
  const dataDir = makeTempDir('minato-full460-data-');
  const wsRoot = makeTempDir('minato-full460-ws-');
  const workspace = new WorkspaceManager(wsRoot);
  const mcpManager = new McpClientManager({ dataDir });
  const skillRegistry = new SkillRegistry();
  const toolRegistry = new ToolCapabilityRegistry();
  const messageBus = new MultiAgentMessageBus();
  const hub = new AutonomousControlHub({
    dataDir,
    workspace,
    mcpManager,
    skillRegistry,
    toolRegistry,
    messageBus,
  });
  return { hub, dataDir, wsRoot, workspace, skillRegistry, toolRegistry, messageBus };
}

function seedRichWorkspace(root: string, outsideDir?: string) {
  fs.mkdirSync(path.join(root, 'server', 'routes'), { recursive: true });
  fs.mkdirSync(path.join(root, 'server', 'autonomous'), { recursive: true });
  fs.mkdirSync(path.join(root, 'src', 'components'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'public', 'assets', 'aistudio'), { recursive: true });

  // Simulate 260 noisy assets inside public/assets/aistudio to verify zero alphabetical starvation
  for (let i = 0; i < 260; i += 1) {
    fs.writeFileSync(
      path.join(root, 'public', 'assets', 'aistudio', `asset_${String(i).padStart(3, '0')}.txt`),
      `asset ${i}`,
      'utf-8'
    );
  }

  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify(
      {
        name: 'minato-full-repair-fixture',
        version: '4.6.0',
        scripts: { build: 'vite build', test: 'vitest run' },
        dependencies: { react: '^19.0.0', express: '^5.0.0', floating: '*' },
      },
      null,
      2
    ),
    'utf-8'
  );
  fs.writeFileSync(path.join(root, 'README.md'), '# Fixture\nArquitectura de agentes y skills.\n', 'utf-8');
  fs.writeFileSync(
    path.join(root, 'server', 'routes', 'health.ts'),
    'export function ok() { return { ok: true }; }\n',
    'utf-8'
  );
  fs.writeFileSync(
    path.join(root, 'server', 'autonomous', 'sample.ts'),
    'import { ok } from "../routes/health.ts";\nexport function run() { return ok(); }\n',
    'utf-8'
  );
  fs.writeFileSync(
    path.join(root, 'server', 'routes', 'risky.ts'),
    'export function bad(x: string) { return eval(x); }\n',
    'utf-8'
  );
  fs.writeFileSync(
    path.join(root, 'server', 'routes', 'truncated.ts'),
    'export function broken() {\n  const x = 1;\n',
    'utf-8'
  );
  fs.writeFileSync(
    path.join(root, 'src', 'components', 'BadBoundary.tsx'),
    'import { ok } from "../../server/routes/health.ts";\nexport const C = () => String(ok());\n',
    'utf-8'
  );
  fs.writeFileSync(
    path.join(root, 'tests', 'sample.test.ts'),
    'export const t = true;\n',
    'utf-8'
  );
  fs.writeFileSync(
    path.join(root, 'server', 'binary.dat.ts'),
    Buffer.from([0x00, 0x01, 0x02, 0x03, 0x41, 0x42])
  );
  fs.writeFileSync(path.join(root, '.env'), 'GROQ_API_KEY=gsk_do_not_expose_value\n', 'utf-8');

  // External symlink escape attempt
  if (outsideDir) {
    fs.writeFileSync(path.join(outsideDir, 'outside-secret.txt'), 'OUTSIDE_DATA', 'utf-8');
    try {
      fs.symlinkSync(
        path.join(outsideDir, 'outside-secret.txt'),
        path.join(root, 'escape-link.txt')
      );
    } catch {
      // ignore if filesystem disallows symlinks
    }
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

describe('MINATO 4.6.0 — Integral Repair Suite (Full Verification)', () => {
  it('covers all 40 agents in AGENT_SPECIALIZATION_ROUTING with non-generic read-only capabilities', () => {
    expect(SPECIALIZED_AGENT_CATALOG).toHaveLength(40);
    for (const agent of SPECIALIZED_AGENT_CATALOG) {
      const route = AGENT_SPECIALIZATION_ROUTING[agent.id];
      expect(route, `Missing specialization route for ${agent.id}`).toBeDefined();
      expect(route.toolId).toMatch(/^cap:/);
      expect(route.toolId).not.toBe('native:workspace.inspect');
      expect(['producer', 'verifier', 'reviewer']).toContain(route.tier);
    }
  });

  it('prevents alphabetical starvation in Workspace Inspector and enforces symlink/binary/secret guards', () => {
    const { hub } = createIsolatedStack();
    const owner = 'ws-priority';
    const outside = makeTempDir('minato-outside-');
    const sandbox = hub.workspace.getSandboxRoot(owner);
    seedRichWorkspace(sandbox, outside);

    try {
      const report = runReadOnlyWorkspaceInspection({
        sandboxRoot: sandbox,
        permissions: hub.permissions,
        verifier: hub.verifier,
        maxDepth: 4,
        maxEntries: 120,
        maxFilesToRead: 20,
      });

      // Code directories MUST appear even with 260 files in public/assets/aistudio
      expect(report.structure.some((s) => s.startsWith('server/'))).toBe(true);
      expect(report.structure.some((s) => s.startsWith('src/'))).toBe(true);
      expect(report.structure.some((s) => s.startsWith('tests/'))).toBe(true);
      expect(report.coverage.skippedDirs).toContain('public/assets/aistudio');
      expect(report.coverage.coveragePercent).toBeGreaterThan(0);
      expect(report.secretsBlocked).toContain('.env');
      expect(report.reportMarkdown).not.toContain('gsk_do_not_expose_value');
      expect(report.reportMarkdown).not.toContain('OUTSIDE_DATA');
      expect(report.coverage.binariesSkipped).toBeGreaterThanOrEqual(1);
      expect(report.architecture.hasServerDir).toBe(true);
      expect(report.architecture.hasSrcDir).toBe(true);
      expect(report.architecture.hasTestsDir).toBe(true);
      expect(report.architecture.hasApiRoutes).toBe(true);

      // Pagination check via offset (maxEntries minimum clamp is 10)
      const page1 = runReadOnlyWorkspaceInspection({
        sandboxRoot: sandbox,
        permissions: hub.permissions,
        verifier: hub.verifier,
        maxEntries: 10,
        offset: 0,
      });
      const page2 = runReadOnlyWorkspaceInspection({
        sandboxRoot: sandbox,
        permissions: hub.permissions,
        verifier: hub.verifier,
        maxEntries: 10,
        offset: 5,
      });
      expect(page2.coverage.offset).toBe(5);
      expect(page2.structure.length).toBeLessThanOrEqual(10);
      expect(page2.structure[0]).toBe(page1.structure[5]);
    } finally {
      hub.shutdown();
    }
  });

  it('executes all 7 specialized read-only capabilities and detects real findings with SHA-256', () => {
    const { toolRegistry } = createIsolatedStack();
    const fixture = makeTempDir('minato-caps-fixture-');
    seedRichWorkspace(fixture);

    const cm = toolRegistry.executeCapability('cross_module_verifier', fixture);
    expect(cm.findings.some((f) => f.category === 'architecture_boundary')).toBe(true);
    expect(cm.sha256).toMatch(/^[a-f0-9]{64}$/);

    const dep = toolRegistry.executeCapability('dependency_preflight', fixture);
    expect(dep.ok).toBe(true);
    expect(dep.findings.some((f) => f.category === 'unpinned_dependency')).toBe(true);

    const owasp = toolRegistry.executeCapability('quality_classification_gate', fixture, { focus: 'owasp' });
    expect(owasp.ok).toBe(false);
    expect(owasp.findings.some((f) => f.category === 'dynamic_code_exec')).toBe(true);

    const trunc = toolRegistry.executeCapability('truncation_detector', fixture);
    expect(trunc.ok).toBe(false);
    expect(trunc.findings.some((f) => f.category === 'truncated_file')).toBe(true);

    const mod = toolRegistry.executeCapability('incremental_module_builder', fixture);
    expect(mod.ok).toBe(true);
    expect(mod.filesScanned).toBeGreaterThan(0);

    const repo = toolRegistry.executeCapability('repo_research_inspector', fixture);
    expect(repo.ok).toBe(true);
    expect(Number(repo.metrics.backend)).toBeGreaterThan(0);
    expect(Number(repo.metrics.frontend)).toBeGreaterThan(0);

    const rag = toolRegistry.executeCapability('knowledge_hybrid_rag', fixture, {
      query: 'arquitectura agentes skills',
    });
    expect(rag.ok).toBe(true);
    expect(rag.findings.length).toBeGreaterThan(0);
  });

  it('selects pertinent agents (not 31), runs parallel read-only DAG waves, verifies priority Skills, and emits complete Receipt v3.0', async () => {
    const { hub, messageBus } = createIsolatedStack();
    const owner = 'full-e2e';
    const sandbox = hub.workspace.getSandboxRoot(owner);
    // Clean fixture without eval/truncated errors so capability checks pass cleanly
    fs.mkdirSync(path.join(sandbox, 'server', 'routes'), { recursive: true });
    fs.mkdirSync(path.join(sandbox, 'src', 'components'), { recursive: true });
    fs.mkdirSync(path.join(sandbox, 'tests'), { recursive: true });
    fs.writeFileSync(
      path.join(sandbox, 'package.json'),
      JSON.stringify({ name: 'clean-fixture', scripts: { test: 'vitest run' }, dependencies: { react: '^19.0.0' } }),
      'utf-8'
    );
    fs.writeFileSync(path.join(sandbox, 'README.md'), '# Clean\nArquitectura modular con agentes y seguridad.\n', 'utf-8');
    fs.writeFileSync(path.join(sandbox, 'server', 'routes', 'ok.ts'), 'export const ok = () => true;\n', 'utf-8');
    fs.writeFileSync(path.join(sandbox, 'src', 'components', 'App.tsx'), 'export const App = () => null;\n', 'utf-8');
    fs.writeFileSync(path.join(sandbox, 'tests', 'ok.test.ts'), 'export const passed = true;\n', 'utf-8');

    try {
      const prompt = 'Audita la arquitectura modular, seguridad OWASP, dependencias y calidad de código en modo solo lectura';
      const analysis = hub.analyzeAutonomousIntent(prompt, owner);
      expect(analysis.intentClassification).toBe('READ');
      expect(analysis.effectLevel).toBe('READ');
      expect(analysis.requiresApproval).toBe(false);
      // Must NOT blindly pull in 31 agents
      expect(analysis.selectedAgentIds.length).toBeGreaterThanOrEqual(4);
      expect(analysis.selectedAgentIds.length).toBeLessThanOrEqual(16);

      // Explicit request for all 40 agents still returns all 40
      const allAnalysis = hub.analyzeAutonomousIntent('Ejecuta una auditoría con todos los agentes del sistema', owner);
      expect(allAnalysis.selectedAgentIds).toHaveLength(40);

      const res = await hub.executeUniversalInstruction(prompt, owner);
      expect(res.status).toBe('COMPLETED');
      expect(res.verified).toBe(true);
      expect(res.multiAgentReport).toBeDefined();
      expect(res.multiAgentReport!.wavesCount).toBeLessThan(res.multiAgentReport!.totalSubtasks);
      expect(res.multiAgentReport!.parallelWavesCount).toBeGreaterThan(0);

      // Differentiated specialized tools (NOT all generic workspace.inspect)
      const uniqueToolsUsed = new Set(res.multiAgentReport!.subtaskResults.map((r) => r.toolUsed));
      expect(uniqueToolsUsed.size).toBeGreaterThan(1);
      expect(uniqueToolsUsed.has('native:workspace.inspect')).toBe(false);
      expect(res.multiAgentReport!.subtaskResults.every((r) => r.semanticValid === true)).toBe(true);

      // Skills MUST be finalized (never stale [LOADED] in reportMarkdown)
      expect(res.reportMarkdown).not.toContain('[LOADED]');
      const verifiedSkills = (res.skillExecutions || []).filter((s) => s.verifiedUsed && s.state === 'COMPLETED');
      expect(verifiedSkills.length).toBeGreaterThan(0);

      // Complete Execution Receipt v3.0
      const rcpt = res.receipt!;
      expect(rcpt.receiptVersion).toBe('3.0');
      expect(rcpt.receiptId).toMatch(/^rcpt-[a-f0-9]{12}$/);
      expect(rcpt.runId).toBe(res.runId);
      expect(rcpt.riskLevel).toBe('LOW');
      expect(rcpt.effectLevel).toBe('READ');
      expect(rcpt.intentClassification).toBe('READ');
      expect(rcpt.selectedTools?.length).toBeGreaterThan(0);
      expect(rcpt.invokedTools?.length).toBeGreaterThan(0);
      expect(rcpt.subtasks?.length).toBe(res.multiAgentReport!.totalSubtasks);
      expect(rcpt.skillsSelected?.length).toBeGreaterThan(0);
      expect(rcpt.skillsInjected?.length).toBeGreaterThan(0);
      expect(rcpt.skillsVerified?.length).toBeGreaterThan(0);
      expect(rcpt.summary).toBeTruthy();
      expect(rcpt.receiptHash).toMatch(/^[a-f0-9]{64}$/);
      expect(rcpt.lifecycleEvents?.some((e) => Boolean(e.subtaskId))).toBe(true);

      // Message bus deduplication and empty rejection check
      messageBus.publish({
        runId: 'bus-test',
        round: 1,
        fromAgentId: 'a1',
        fromAgentName: 'A1',
        toAgentId: 'broadcast',
        type: 'evidence',
        summary: '   ',
        referencedFiles: [],
      });
      messageBus.publish({
        runId: 'bus-test',
        round: 1,
        fromAgentId: 'a1',
        fromAgentName: 'A1',
        toAgentId: 'broadcast',
        type: 'evidence',
        summary: 'hallazgo-unico',
        referencedFiles: [],
      });
      messageBus.publish({
        runId: 'bus-test',
        round: 1,
        fromAgentId: 'a1',
        fromAgentName: 'A1',
        toAgentId: 'broadcast',
        type: 'evidence',
        summary: 'hallazgo-unico',
        referencedFiles: [],
      });
      const diag = messageBus.getRunDiagnostics('bus-test');
      expect(diag.emptyRejectedCount).toBe(1);
      expect(diag.duplicatesDetected).toBe(1);
      expect(diag.messagesCount).toBe(1);
    } finally {
      hub.shutdown();
    }
  });

  it('rejects negative security cases: write during READ, path traversal, and secret reads', async () => {
    const { hub } = createIsolatedStack();
    const owner = 'neg-sec';
    const sandbox = hub.workspace.getSandboxRoot(owner);
    fs.mkdirSync(sandbox, { recursive: true });
    fs.writeFileSync(path.join(sandbox, '.env'), 'SECRET=123\n', 'utf-8');

    try {
      const writeBlocked = await hub.dispatcher.dispatchTool(
        { toolId: 'native:workspace.write', args: { relPath: 'bad.txt', content: 'x' }, readOnly: true },
        owner
      );
      expect(writeBlocked.ok).toBe(false);
      expect(writeBlocked.status).toBe('BLOCKED');

      const traversal = await hub.dispatcher.dispatchTool(
        { toolId: 'native:workspace.read', args: { relPath: '../../../etc/passwd' }, readOnly: true },
        owner
      );
      expect(traversal.ok).toBe(false);

      const secretRead = await hub.dispatcher.dispatchTool(
        { toolId: 'native:workspace.read', args: { relPath: '.env' }, readOnly: true },
        owner
      );
      expect(secretRead.ok).toBe(false);
      expect(secretRead.status).toBe('BLOCKED');
    } finally {
      hub.shutdown();
    }
  });
});
