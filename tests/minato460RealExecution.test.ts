import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { AutonomousControlHub } from '../server/autonomous/autonomousControlHub.ts';
import { ComputerUseLinuxWorker } from '../server/autonomous/computerUseLinuxWorker.ts';
import { ToolCapabilityRegistry } from '../server/capabilities/toolRegistry.ts';
import { SPECIALIZED_AGENT_CATALOG } from '../server/engineering/agents/catalog.ts';
import { SkillRegistry } from '../server/engineering/skills/registry.ts';
import { McpClientManager } from '../server/mcp/client.ts';
import { MultiAgentMessageBus } from '../server/orchestrator/messageBus.ts';
import { ProviderRegistry } from '../server/providers.ts';
import { createAutonomousRouter } from '../server/routes/autonomous.ts';
import { WorkspaceManager } from '../server/workspace.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTestHub(options?: { providers?: ProviderRegistry }) {
  const dataDir = makeTempDir('minato-460-data-');
  const wsRoot = makeTempDir('minato-460-ws-');
  const workspace = new WorkspaceManager(dataDir, wsRoot);
  const mcpManager = new McpClientManager(dataDir);
  const toolRegistry = new ToolCapabilityRegistry();
  const skillRegistry = new SkillRegistry();
  const messageBus = new MultiAgentMessageBus();
  const hub = new AutonomousControlHub({
    dataDir,
    workspace,
    mcpManager,
    messageBus,
    toolRegistry,
    skillRegistry,
    providers: options?.providers,
    autoRestoreSchedules: false,
  });
  return { hub, workspace, dataDir, wsRoot };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup issues on temp dirs
    }
  }
});

describe('MINATO 4.6.0 — Real Autonomous Execution & Zero False Positives', () => {
  // ---------------------------------------------------------------------------
  // CATEGORY A — Multi-Agent Engine 3.0
  // ---------------------------------------------------------------------------
  it('[SIMULATED] A1. Failed upstream blocks downstream subtask, detects cycles, flags simulated_test, and records full phaseTrace', async () => {
    const { hub } = createTestHub();
    const agents = SPECIALIZED_AGENT_CATALOG.slice(0, 3);

    // 1. Failed upstream MUST block downstream (never treated as satisfied contribution!)
    const failReport = await hub.coordinator.executeDag({
      ownerUid: 'u-ma460',
      runId: 'run-fail-prop',
      subtasks: [
        {
          subtaskId: 'sub-root',
          agentId: agents[0].id,
          agentName: agents[0].name,
          role: agents[0].specializedRole,
          goal: 'Failing upstream task',
          dependsOn: [],
          authorizedTools: [],
          loadedSkillIds: [],
        },
        {
          subtaskId: 'sub-child',
          agentId: agents[1].id,
          agentName: agents[1].name,
          role: agents[1].specializedRole,
          goal: 'Dependent task must be blocked',
          dependsOn: ['sub-root'],
          authorizedTools: [],
          loadedSkillIds: [],
        },
      ],
      customExecutor: async (spec) => {
        if (spec.subtaskId === 'sub-root') return { ok: false, error: 'root failed intentionally' };
        return { ok: true, output: 'SHOULD_NOT_RUN' };
      },
    });

    expect(failReport.simulated).toBe(true);
    expect(failReport.executionMode).toBe('simulated_test');
    const child = failReport.subtaskResults.find((r) => r.subtaskId === 'sub-child');
    expect(child?.status).toBe('FAILED');
    expect(child?.blockedReason).toContain('sub-root');
    expect(child?.output).toBeUndefined();
    expect((failReport.blockedSubtasks ?? 0) >= 1).toBe(true);
    expect(child?.phaseTrace?.some((p) => p.phase === 'BLOCKED')).toBe(true);

    // 2. Explicit Kahn cycle detection
    const cycleReport = await hub.coordinator.executeDag({
      ownerUid: 'u-ma460',
      runId: 'run-cycle',
      subtasks: [
        {
          subtaskId: 'cyc-a',
          agentId: agents[0].id,
          agentName: agents[0].name,
          role: agents[0].specializedRole,
          goal: 'Cycle A',
          dependsOn: ['cyc-b'],
          authorizedTools: [],
          loadedSkillIds: [],
        },
        {
          subtaskId: 'cyc-b',
          agentId: agents[1].id,
          agentName: agents[1].name,
          role: agents[1].specializedRole,
          goal: 'Cycle B',
          dependsOn: ['cyc-a'],
          authorizedTools: [],
          loadedSkillIds: [],
        },
      ],
      customExecutor: async () => ({ ok: true, output: 'must not execute' }),
    });
    expect(cycleReport.cycleDetected).toBe(true);
    expect(cycleReport.completedSubtasks).toBe(0);
    expect(cycleReport.failedSubtasks).toBe(2);
    hub.shutdown();
  });

  it('[REAL] A2. No fake textual COMPLETED when no provider and no tool exist; ProviderRegistry wiring works honestly', async () => {
    const { hub } = createTestHub();
    const agent = SPECIALIZED_AGENT_CATALOG[0];

    const noProvReport = await hub.coordinator.executeDag({
      ownerUid: 'u-noprov',
      runId: 'run-noprov',
      subtasks: [
        {
          subtaskId: 'sub-empty',
          agentId: agent.id,
          agentName: agent.name,
          role: agent.specializedRole,
          goal: 'Analyze architecture without provider or tool',
          dependsOn: [],
          authorizedTools: [],
          loadedSkillIds: [],
        },
      ],
    });
    expect(noProvReport.simulated).toBe(false);
    expect(noProvReport.executionMode).toBe('unavailable_no_provider');
    expect(noProvReport.completedSubtasks).toBe(0);
    const res = noProvReport.subtaskResults[0];
    expect(res.status).toBe('VERIFICATION_REQUIRED');
    expect(res.blockedReason).toBeTruthy();
    expect(res.phaseTrace?.some((p) => p.phase === 'BLOCKED')).toBe(true);

    // Stubbed ProviderRegistry check (verifies wiring path uses existing ask() contract)
    let providerCalled = false;
    const mockProvider = {
      ask: async () => {
        providerCalled = true;
        return { provider: 'mock-test-provider', model: 'mock-model', response: 'Verified AI reasoning output.' };
      },
    } as unknown as ProviderRegistry;
    const { hub: aiHub } = createTestHub({ providers: mockProvider });
    const aiReport = await aiHub.coordinator.executeDag({
      ownerUid: 'u-ai',
      runId: 'run-ai-wire',
      subtasks: [
        {
          subtaskId: 'sub-ai',
          agentId: agent.id,
          agentName: agent.name,
          role: agent.specializedRole,
          goal: 'Verify ProviderRegistry integration',
          dependsOn: [],
          authorizedTools: [],
          loadedSkillIds: [],
        },
      ],
    });
    expect(providerCalled).toBe(true);
    expect(aiReport.executionMode).toBe('provider_ai');
    expect(aiReport.subtaskResults[0].providerUsed).toBe('mock-test-provider');
    expect(aiReport.subtaskResults[0].modelUsed).toBe('mock-model');
    expect(aiReport.subtaskResults[0].status).toBe('COMPLETED');
    hub.shutdown();
    aiHub.shutdown();
  });

  // ---------------------------------------------------------------------------
  // CATEGORY B — Skill Engine 3.0
  // ---------------------------------------------------------------------------
  it('[REAL] B. Skill Engine 3.0 strictly distinguishes INJECTED/SKIPPED from VERIFIED/COMPLETED with individual evidences', () => {
    const { hub } = createTestHub();
    const tools = hub.dispatcher.listTools('u-sk460');
    const records = hub.skillEngine.prepareSkillsForExecution({
      ownerUid: 'u-sk460',
      instruction: 'Revisa errores de TypeScript en React y genera pruebas vitest',
      availableTools: tools,
    });
    expect(records.length).toBeGreaterThanOrEqual(2);

    // Injection ONLY transitions to INJECTED (NOT EXECUTING or COMPLETED)
    hub.skillEngine.buildInjectedContext(records, ['agent-a']);
    expect(records.every((r) => r.state === 'INJECTED')).toBe(true);

    // Finalizing after injection WITHOUT per-Skill evidence -> SKIPPED (verifiedUsed=false)
    const copySkipped = records.map((r) => ({ ...r, evidences: [], relatedOperations: [] }));
    const skipped = hub.skillEngine.finalizeSkills('u-sk460', copySkipped, { executed: true });
    expect(skipped.every((r) => r.state === 'SKIPPED' && r.verifiedUsed === false)).toBe(true);

    // Concrete verified evidence on ONLY the FIRST skill promotes ONLY that skill!
    const targetSkillId = records[0].skillId;
    const specializedTool = records[0].specializedToolsAllowed?.[0] || 'cap:cross_module_verifier';
    const ev = hub.verifier.createEvidence({
      type: 'report',
      label: 'Real check',
      verified: true,
      detail: 'Checked TS file',
    });
    hub.skillEngine.recordSkillEvidence(records, {
      skillId: targetSkillId,
      agentId: 'agent-a',
      toolId: specializedTool,
      operation: `agent-a:${specializedTool}`,
      evidence: ev,
      verified: true,
    });
    const finalized = hub.skillEngine.finalizeSkills('u-sk460', records, { executed: true });
    const first = finalized.find((r) => r.skillId === targetSkillId);
    const others = finalized.filter((r) => r.skillId !== targetSkillId);
    expect(first?.state).toBe('COMPLETED');
    expect(first?.verifiedUsed).toBe(true);
    expect(first?.evidences?.length).toBe(1);
    expect(first?.relatedOperations).toContain(`agent-a:${specializedTool}`);
    expect(others.every((r) => r.state === 'SKIPPED' && r.verifiedUsed === false)).toBe(true);
    hub.shutdown();
  });

  // ---------------------------------------------------------------------------
  // CATEGORY C & E — Dispatcher 3.0 Readiness, Contextual Selection & Workspace 3.0
  // ---------------------------------------------------------------------------
  it('[REAL] C & E. Dispatcher 3.0 checks real readiness (git/pkg), selects contextually, and executes Workspace mkdir, approval-gated delete, and allowlisted test_runner', async () => {
    const { hub, workspace } = createTestHub();
    const owner = `u-ws460-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const sandboxRoot = workspace.getSandboxRoot(owner);
    tempDirs.push(sandboxRoot);
    fs.mkdirSync(sandboxRoot, { recursive: true });

    // Without .git repo -> git_status MUST be UNAVAILABLE
    const probeNoGit = await hub.dispatcher.checkToolReadiness(owner, 'native:workspace.git_status');
    expect(probeNoGit.tools[0].readinessState).toBe('UNAVAILABLE');
    const gitFail = await hub.dispatcher.dispatchTool({ toolId: 'native:workspace.git_status' }, owner);
    expect(gitFail.ok).toBe(false);
    expect(gitFail.status).toBe('UNAVAILABLE');

    // Initialize real temp git repo -> git_status becomes READY
    execFileSync('git', ['init'], { cwd: sandboxRoot });
    const probeGit = await hub.dispatcher.checkToolReadiness(owner, 'native:workspace.git_status');
    expect(probeGit.tools[0].readinessState).toBe('READY');

    // Contextual selection excludes UNAVAILABLE tools and scores READY tools
    const selected = hub.dispatcher.selectToolsContextual({
      intent: 'workspace git status audit',
      ownerUid: owner,
      engines: ['workspace'],
      agentRole: 'devops_engineer',
      maxTools: 5,
    });
    expect(selected.length).toBeGreaterThan(0);
    expect(selected.every((s) => s.tool.readinessState !== 'UNAVAILABLE')).toBe(true);
    expect(selected.some((s) => s.tool.id === 'native:workspace.git_status')).toBe(true);

    // Workspace 3.0 mkdir
    const mk = await hub.dispatcher.dispatchTool(
      { toolId: 'native:workspace.mkdir', args: { relPath: 'deep/folder' } },
      owner
    );
    expect(mk.ok).toBe(true);
    expect(fs.existsSync(path.join(sandboxRoot, 'deep/folder'))).toBe(true);

    // Write file
    const wr = await hub.dispatcher.dispatchTool(
      { toolId: 'native:workspace.write', args: { relPath: 'deep/folder/tmp.txt', content: 'data-460' } },
      owner
    );
    expect(wr.ok).toBe(true);

    // Delete without approval -> WAITING_APPROVAL (file untouched!)
    const delPending = await hub.dispatcher.dispatchTool(
      { toolId: 'native:workspace.delete', args: { relPath: 'deep/folder/tmp.txt' } },
      owner
    );
    expect(delPending.ok).toBe(false);
    expect(delPending.status).toBe('WAITING_APPROVAL');
    expect(delPending.pendingApprovalId).toBeTruthy();
    expect(fs.existsSync(path.join(sandboxRoot, 'deep/folder/tmp.txt'))).toBe(true);

    // Approve & execute delete (single-use approval)
    hub.permissions.resolveApproval(delPending.pendingApprovalId!, owner, 'approved', owner);
    const delOk = await hub.dispatcher.dispatchTool(
      {
        toolId: 'native:workspace.delete',
        args: { relPath: 'deep/folder/tmp.txt' },
        approvalId: delPending.pendingApprovalId,
      },
      owner
    );
    expect(delOk.ok).toBe(true);
    expect(fs.existsSync(path.join(sandboxRoot, 'deep/folder/tmp.txt'))).toBe(false);

    // test_runner strictly rejects non-allowlisted script
    const badScript = await hub.dispatcher.dispatchTool(
      { toolId: 'native:workspace.test_runner', args: { script: 'rm -rf /' } },
      owner
    );
    expect(badScript.ok).toBe(false);
    expect(badScript.error).toContain('Allowlist');

    // test_runner executes real safe allowlisted script inside temp sandbox
    fs.writeFileSync(
      path.join(sandboxRoot, 'package.json'),
      JSON.stringify({ name: 'tmp-runner', scripts: { test: 'node -e "console.log(\'OK_460\')"' } })
    );
    const runOk = await hub.dispatcher.dispatchTool(
      { toolId: 'native:workspace.test_runner', args: { script: 'test' } },
      owner
    );
    expect(runOk.ok).toBe(true);
    expect((runOk.output as { stdout: string }).stdout).toContain('OK_460');
    hub.shutdown();
  });

  // ---------------------------------------------------------------------------
  // CATEGORY D — Computer Use Linux Worker Honesty
  // ---------------------------------------------------------------------------
  it('[SIMULATED] D. ComputerUseLinuxWorker distinguishes protocol helper script (isRealBinaryVerified=false, protocolTestOnly=true) from real Rust binary', async () => {
    const tmp = makeTempDir('minato-cu460-');
    const helperPath = path.join(tmp, 'fake-cu-mcp.mjs');
    fs.writeFileSync(
      helperPath,
      [
        'import readline from "node:readline";',
        'const args = process.argv.slice(2);',
        'if (args.includes("--version")) { console.log("fake-proto 0.1.0"); process.exit(0); }',
        'const rl = readline.createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  const m = JSON.parse(line);',
        '  if (m.method === "initialize") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2024-11-05", capabilities: {} } }));',
        '  if (m.method === "tools/list") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "ping" }] } }));',
        '  if (m.method === "tools/call") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "pong" }] } }));',
        '});',
      ].join('\n')
    );

    const worker = new ComputerUseLinuxWorker({ binaryPath: process.execPath, args: [helperPath] });
    const stConn = await worker.ensureConnected({ timeoutMs: 4000 });
    expect(stConn.connected).toBe(true);
    expect(stConn.protocolTestOnly).toBe(true);
    expect(stConn.isRealBinaryVerified).toBe(false);

    const callRes = await worker.callTool('ping', {});
    expect(callRes.ok).toBe(true);
    const stAfter = worker.getStatus();
    expect(stAfter.verified).toBe(true);
    expect(stAfter.protocolTestOnly).toBe(true);
    expect(stAfter.isRealBinaryVerified).toBe(false); // MUST NOT pretend helper is Rust binary!
    worker.disconnect();
  });

  // ---------------------------------------------------------------------------
  // CATEGORY F & G — Chat Global Receipt 3.0 & New HTTP Routes
  // ---------------------------------------------------------------------------
  it('[REAL] F & G. Chat Global emits Receipt 3.0 and new /tools/readiness & /tools/select HTTP routes respond accurately', async () => {
    const { hub } = createTestHub();
    const res = await hub.executeUniversalInstruction(
      'Inspecciona la estructura del workspace y guarda un reporte de estado',
      'u-e2e460',
      { writeReportToWorkspace: true }
    );
    expect(res.ok).toBe(true);
    expect(res.receipt?.receiptVersion).toBe('3.0');
    expect(res.receipt?.executionMode).toBeTruthy();
    expect(Array.isArray(res.receipt?.agentExecutionSummaries)).toBe(true);
    expect(Array.isArray(res.receipt?.skillVerifications)).toBe(true);
    expect(Array.isArray(res.receipt?.toolReadinessSnapshot)).toBe(true);
    expect(Array.isArray(res.receipt?.repairAttempts)).toBe(true);
    expect(res.receipt?.receiptHash).toMatch(/^[a-f0-9]{64}$/);

    const app = express();
    app.use(express.json());
    app.use('/api/autonomous', createAutonomousRouter(hub));
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));

    try {
      const addr = server.address() as { port: number };
      const base = `http://127.0.0.1:${addr.port}/api/autonomous`;

      const readyRes = await fetch(`${base}/tools/readiness`);
      expect(readyRes.status).toBe(200);
      const readyJson = (await readyRes.json()) as { ok: boolean; tools: Array<{ id: string; readinessState: string }> };
      expect(readyJson.ok).toBe(true);
      expect(readyJson.tools.length).toBeGreaterThan(5);
      const cuWorker = readyJson.tools.find((t) => t.id === 'native:computer_use.linux_worker');
      expect(cuWorker?.readinessState).toBe('UNAVAILABLE');

      const selRes = await fetch(`${base}/tools/select`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ intent: 'inspect workspace files', engines: ['workspace'], maxTools: 4 }),
      });
      expect(selRes.status).toBe(200);
      const selJson = (await selRes.json()) as { ok: boolean; selected: Array<{ tool: { id: string }; score: number }> };
      expect(selJson.ok).toBe(true);
      expect(selJson.selected.length).toBeGreaterThan(0);
    } finally {
      server.close();
      hub.shutdown();
    }
  });
});
