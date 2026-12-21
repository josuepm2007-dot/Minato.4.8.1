import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, describe, expect, it } from 'vitest';
import { AutonomousControlHub } from '../server/autonomous/autonomousControlHub.ts';
import { ComputerUseLinuxWorker } from '../server/autonomous/computerUseLinuxWorker.ts';
import { ToolCapabilityRegistry } from '../server/capabilities/toolRegistry.ts';
import { SPECIALIZED_AGENT_CATALOG } from '../server/engineering/agents/catalog.ts';
import { SkillRegistry } from '../server/engineering/skills/registry.ts';
import { McpClientManager } from '../server/mcp/client.ts';
import { MultiAgentMessageBus } from '../server/orchestrator/messageBus.ts';
import { createAutonomousRouter } from '../server/routes/autonomous.ts';
import { WorkspaceManager } from '../server/workspace.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTestHub() {
  const dataDir = makeTempDir('minato-450-data-');
  const wsRoot = makeTempDir('minato-450-ws-');
  const workspace = new WorkspaceManager(dataDir, wsRoot);
  const mcpManager = new McpClientManager(dataDir);
  const messageBus = new MultiAgentMessageBus();
  const toolRegistry = new ToolCapabilityRegistry();
  const skillRegistry = new SkillRegistry();
  const hub = new AutonomousControlHub({
    dataDir,
    workspace,
    mcpManager,
    messageBus,
    toolRegistry,
    skillRegistry,
    autoRestoreSchedules: false,
  });
  return { hub, workspace, dataDir, wsRoot, messageBus, toolRegistry, skillRegistry };
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('MINATO 4.5.0 — Real Autonomous Execution (Categories A–G)', () => {
  it('A. Multi-Agent Coordinator 2.0 runs real DAG waves, dispatches ACP envelopes to ALL agents, shares context, and detects exclusive path conflicts', async () => {
    const { hub } = createTestHub();
    hub.permissions.setResourceProfile('u-ma', 'BALANCED');
    const agents = SPECIALIZED_AGENT_CATALOG.slice(0, 3);
    expect(agents.length).toBe(3);

    const seenUpstreamCounts: Record<string, number> = {};
    const report = await hub.coordinator.executeDag({
      ownerUid: 'u-ma',
      runId: 'run-dag-test',
      taskId: 'task-dag-test',
      subtasks: [
        {
          subtaskId: 'sub-a',
          agentId: agents[0].id,
          agentName: agents[0].name,
          role: agents[0].specializedRole,
          goal: 'Produce initial architecture artifact',
          dependsOn: [],
          exclusivePaths: ['shared/out.md'],
          authorizedTools: ['workspace_read'],
          loadedSkillIds: [],
        },
        {
          subtaskId: 'sub-b',
          agentId: agents[1].id,
          agentName: agents[1].name,
          role: agents[1].specializedRole,
          goal: 'Attempt conflicting concurrent write on same path',
          dependsOn: [],
          exclusivePaths: ['shared/out.md'],
          authorizedTools: ['workspace_read'],
          loadedSkillIds: [],
        },
        {
          subtaskId: 'sub-c',
          agentId: agents[2].id,
          agentName: agents[2].name,
          role: agents[2].specializedRole,
          goal: 'Consolidate and verify upstream outputs',
          dependsOn: ['sub-a', 'sub-b'],
          authorizedTools: ['workspace_read'],
          loadedSkillIds: [],
        },
      ],
      customExecutor: async (subtask, upstream) => {
        seenUpstreamCounts[subtask.subtaskId] = upstream.length;
        return { ok: true, output: `Executed ${subtask.subtaskId} with ${upstream.length} upstream` };
      },
    });

    expect(report.totalAgentsSelected).toBe(3);
    expect(report.completedSubtasks).toBe(3);
    expect(report.failedSubtasks).toBe(0);
    expect(report.wavesCount).toBeGreaterThanOrEqual(2);
    expect(report.conflictsDetected.length).toBeGreaterThanOrEqual(1);
    expect(seenUpstreamCounts['sub-c']).toBe(2);
    expect(report.acpEnvelopesCount).toBe(6); // dispatch + verification_report for EVERY agent

    const envelopes = hub.acp.listEnvelopes('run-dag-test');
    const dispatchedTo = new Set(
      envelopes.filter((e) => e.type === 'task_dispatch').map((e) => e.toAgentId)
    );
    expect(dispatchedTo.has(agents[0].id)).toBe(true);
    expect(dispatchedTo.has(agents[1].id)).toBe(true);
    expect(dispatchedTo.has(agents[2].id)).toBe(true);
    hub.shutdown();
  });

  it('B. Skill Engine 2.0 loads full instructions, resolves dependencies, verifies injection, and blocks honestly when tools are missing', () => {
    const { hub } = createTestHub();
    const allTools = hub.dispatcher.listTools('u-sk');

    // Happy path: full lifecycle LOADED -> EXECUTING -> COMPLETED
    const records = hub.skillEngine.prepareSkillsForExecution({
      ownerUid: 'u-sk',
      instruction: 'Revisa errores de TypeScript en un componente React con pruebas vitest',
      availableTools: allTools,
    });
    expect(records.length).toBeGreaterThanOrEqual(2);
    expect(records.every((r) => r.state === 'LOADED' && r.instructions.length > 40)).toBe(true);

    // Without injection, skill MUST NOT be marked COMPLETED
    const notInjected = hub.skillEngine.finalizeSkills('u-sk', records.map((r) => ({ ...r })), {
      executed: true,
    });
    expect(notInjected.every((r) => r.state === 'BLOCKED' && r.verifiedUsed === false)).toBe(true);

    // With injection ONLY (no verified operation evidence), 4.6.0 MUST NOT fabricate COMPLETED
    const injectedCtx = hub.skillEngine.buildInjectedContext(records, ['agent-1', 'agent-2']);
    expect(injectedCtx.length).toBeGreaterThan(80);
    const injectionOnly = hub.skillEngine.finalizeSkills(
      'u-sk',
      records.map((r) => ({ ...r, evidences: [], relatedOperations: [] })),
      { executed: true }
    );
    expect(injectionOnly.every((r) => r.state === 'SKIPPED' && r.verifiedUsed === false)).toBe(true);

    // Generic workspace.inspect MUST NOT falsely promote specialized skills even with explicit skillId
    const genericAttemptRecords = records.map((r) => ({
      ...r,
      evidences: [],
      relatedOperations: [],
      verificationRecords: [],
      genericToolsObserved: [],
      state: r.state,
    }));
    const genericPromoted = hub.skillEngine.recordSkillEvidence(genericAttemptRecords, {
      skillId: genericAttemptRecords[0].skillId,
      agentId: 'agent-1',
      toolId: 'native:workspace.inspect',
      operation: 'agent-1:native:workspace.inspect',
      evidence: hub.verifier.createEvidence({
        type: 'report',
        label: 'Generic inspect',
        verified: true,
        detail: 'Read-only directory listing',
      }),
      verified: true,
    });
    expect(genericPromoted).toHaveLength(0);
    const genericFinalized = hub.skillEngine.finalizeSkills('u-sk', genericAttemptRecords, { executed: true });
    expect(genericFinalized.every((r) => r.state === 'SKIPPED' && r.verifiedUsed === false)).toBe(true);

    // With injection + concrete SPECIALIZED tool evidence, skill transitions to COMPLETED with SHA-256 hash
    for (const r of records) {
      const specializedTool = r.specializedToolsAllowed?.[0] || 'cap:cross_module_verifier';
      hub.skillEngine.recordSkillEvidence(records, {
        skillId: r.skillId,
        agentId: 'agent-1',
        toolId: specializedTool,
        operation: `agent-1:${specializedTool}`,
        evidence: hub.verifier.createEvidence({
          type: 'report',
          label: `Evidence for ${r.skillId}`,
          verified: true,
          detail: `Verified specialized tool ${specializedTool}`,
        }),
        verified: true,
      });
    }
    const finalized = hub.skillEngine.finalizeSkills('u-sk', records, { executed: true });
    expect(finalized.every((r) => r.state === 'COMPLETED' && r.verifiedUsed === true && Boolean(r.verificationHash))).toBe(true);
    expect(finalized[0].appliedToAgents).toContain('agent-1');

    // Missing required tools under strict mode -> honest BLOCKED state
    const blockedRecords = hub.skillEngine.prepareSkillsForExecution({
      ownerUid: 'u-sk',
      instruction: 'Prueba strict con herramientas ausentes en TypeScript',
      availableTools: [],
      strictToolCheck: true,
    });
    expect(blockedRecords.length).toBeGreaterThan(0);
    expect(blockedRecords.every((r) => r.state === 'BLOCKED')).toBe(true);
    hub.shutdown();
  });

  it('C & F. Universal Execution Dispatcher 2.0 + Workspace 3.0 executes real read/write/conflict-guard/inspect/git_status/cap adapters', async () => {
    const { hub, workspace } = createTestHub();
    const owner = `u-disp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const sandboxRoot = workspace.getSandboxRoot(owner);
    tempDirs.push(sandboxRoot);
    fs.mkdirSync(sandboxRoot, { recursive: true });
    fs.writeFileSync(path.join(sandboxRoot, 'package.json'), JSON.stringify({ name: 'tmp-app', version: '1.0.0' }));

    // 1. Dynamic matching respects real readiness (git_status UNAVAILABLE without .git)
    const matchedNoGit = hub.dispatcher.matchToolsForIntent('workspace git status', owner);
    expect(matchedNoGit.some((t) => t.id === 'native:workspace.git_status')).toBe(false);
    expect(matchedNoGit.some((t) => t.id === 'native:workspace.inspect')).toBe(true);

    // 2. Write real file
    const w1 = await hub.dispatcher.dispatchTool(
      { toolId: 'native:workspace.write', args: { relPath: 'notes/check.txt', content: 'hello-450' } },
      owner
    );
    expect(w1.ok).toBe(true);
    expect(w1.status).toBe('EXECUTED');
    const sha1 = (w1.output as { sha256: string }).sha256;
    expect(sha1).toMatch(/^[a-f0-9]{64}$/);

    // 3. Optimistic conflict guard rejects stale SHA-256
    const wConflict = await hub.dispatcher.dispatchTool(
      {
        toolId: 'native:workspace.write',
        args: { relPath: 'notes/check.txt', content: 'stale-overwrite', expectedSha256: 'deadbeef' },
      },
      owner
    );
    expect(wConflict.ok).toBe(false);
    expect(wConflict.error).toContain('Conflicto optimista');

    // 4. Read verifies intact content
    const r1 = await hub.dispatcher.dispatchTool(
      { toolId: 'native:workspace.read', args: { relPath: 'notes/check.txt' } },
      owner
    );
    expect(r1.ok).toBe(true);
    expect((r1.output as { content: string }).content).toBe('hello-450');

    // 5. Inspect + capability self-test
    const insp = await hub.dispatcher.dispatchTool({ toolId: 'native:workspace.inspect', args: {} }, owner);
    expect(insp.ok).toBe(true);
    const capRes = await hub.dispatcher.dispatchTool({ toolId: 'cap:truncation_detector', args: {} }, owner);
    expect(capRes.ok).toBe(true);

    // 6. Real read-only git_status on a temp git repo
    execFileSync('git', ['init'], { cwd: sandboxRoot });
    const gitSt = await hub.dispatcher.dispatchTool({ toolId: 'native:workspace.git_status', args: {} }, owner);
    expect(gitSt.ok).toBe(true);
    expect((gitSt.output as { output: string }).output).toContain('notes/');

    // 7. Unknown tool fails honestly as UNAVAILABLE
    const unk = await hub.dispatcher.dispatchTool({ toolId: 'native:does_not_exist' }, owner);
    expect(unk.ok).toBe(false);
    expect(unk.status).toBe('UNAVAILABLE');

    // 8. Live execution stats updated
    const tools = hub.dispatcher.listTools(owner);
    const writeTool = tools.find((t) => t.id === 'native:workspace.write');
    expect((writeTool?.executionCount ?? 0) >= 2).toBe(true);
    hub.shutdown();
  });

  it('D. Browser 3.0 dispatch enforces site policies (blocked) honestly', async () => {
    const { hub } = createTestHub();
    hub.browser.setSitePolicy('blocked.example.test', 'blocked');
    const res = await hub.dispatcher.dispatchTool(
      { toolId: 'native:browser.extract', args: { url: 'https://blocked.example.test/page' } },
      'u-br'
    );
    expect(res.ok).toBe(false);
    expect(res.status).toBe('FAILED');
    expect(res.error).toMatch(/bloquead|policy|política/i);
    hub.shutdown();
  });

  it('E. ComputerUseLinuxWorker executes a real stdio JSON-RPC 2.0 MCP roundtrip (NOT_DETECTED -> AVAILABLE -> CONNECTED -> EXECUTABLE -> VERIFIED)', async () => {
    // 1. Missing binary reports NOT_DETECTED honestly
    const missing = new ComputerUseLinuxWorker({ binaryPath: '/nonexistent/computer-use-linux-missing' });
    const missingStatus = await missing.probe();
    expect(missingStatus.stage).toBe('NOT_DETECTED');
    expect(missingStatus.detected).toBe(false);
    expect(missingStatus.verified).toBe(false);

    // 2. Real stdio JSON-RPC 2.0 subprocess roundtrip via a temporary Node worker script
    const dir = makeTempDir('minato-cu-worker-');
    const workerScript = path.join(dir, 'fake-cu-mcp.mjs');
    fs.writeFileSync(
      workerScript,
      `import readline from 'node:readline';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('computer-use-linux-test 0.1.0'); process.exit(0); }
if (args.includes('doctor')) { console.log(JSON.stringify({ ok: true, mode: 'headless-protocol-test' })); process.exit(0); }
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'test-cu-worker' } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'desktop_info', description: 'Returns test geometry' }] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { isError: false, content: [{ type: 'text', text: 'echo:' + (msg.params?.arguments?.tag || '') }] } }) + '\\n');
  }
});
`
    );

    const worker = new ComputerUseLinuxWorker({ binaryPath: process.execPath, args: [workerScript] });
    const probed = await worker.probe();
    expect(probed.stage).toBe('AVAILABLE');
    expect(probed.version).toContain('0.1.0');

    const connected = await worker.connect({ mcpArgs: ['mcp'] });
    expect(connected.stage).toBe('EXECUTABLE');
    expect(connected.connected).toBe(true);
    expect(connected.toolsCount).toBe(1);

    const callRes = await worker.callTool('desktop_info', { tag: 'ping450' });
    expect(callRes.ok).toBe(true);
    expect(JSON.stringify(callRes.content)).toContain('echo:ping450');
    expect(worker.getStatus().stage).toBe('VERIFIED');
    worker.disconnect();
  });

  it('G. executeUniversalInstruction links Skills, Dispatcher 2.0, Multi-Agent DAG, and Receipt 2.0 end-to-end + cancellation', async () => {
    const { hub } = createTestHub();
    const res = await hub.executeUniversalInstruction(
      'Inspecciona el proyecto, revisa errores de TypeScript y guarda un informe',
      'u-e2e'
    );
    expect(res.ok).toBe(true);
    expect(res.verified).toBe(true);
    expect(res.executionId).toMatch(/^exec-/);
    expect((res.toolDispatches?.length ?? 0)).toBeGreaterThanOrEqual(2);
    expect((res.multiAgentReport?.totalAgentsSelected ?? 0)).toBeGreaterThanOrEqual(2);
    expect((res.multiAgentReport?.acpEnvelopesCount ?? 0)).toBeGreaterThanOrEqual(4);
    expect(res.receipt?.receiptVersion).toBe('3.0');
    expect(res.receipt?.executionId).toBe(res.executionId);
    expect((res.receipt?.agentIds?.length ?? 0)).toBeGreaterThanOrEqual(2);
    expect((res.receipt?.toolIds?.length ?? 0)).toBeGreaterThanOrEqual(2);
    expect(res.receipt?.receiptHash).toMatch(/^[a-f0-9]{64}$/);
    expect(Array.isArray(res.receipt?.skillVerifications)).toBe(true);
    expect(Array.isArray(res.receipt?.toolReadinessSnapshot)).toBe(true);

    // AbortSignal cancellation check on dispatcher
    const ac = new AbortController();
    ac.abort();
    const cancelled = await hub.dispatcher.dispatchTool({ toolId: 'native:workspace.inspect' }, 'u-e2e', ac.signal);
    expect(cancelled.ok).toBe(false);
    expect(cancelled.status).toBe('CANCELLED');
    hub.shutdown();
  });

  it('HTTP routes expose all 6 new 4.5.0 endpoints safely', async () => {
    const { hub } = createTestHub();
    const app = express();
    app.use(express.json());
    app.use('/api/autonomous', createAutonomousRouter(hub));
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));

    try {
      const addr = server.address() as { port: number };
      const base = `http://127.0.0.1:${addr.port}/api/autonomous`;

      const dispRes = await fetch(`${base}/tools/dispatch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolId: 'native:workspace.inspect', args: {} }),
      });
      expect(dispRes.status).toBe(200);
      const dispJson = (await dispRes.json()) as { status: string };
      expect(dispJson.status).toBe('EXECUTED');

      const exRes = await fetch(`${base}/tools/executions`);
      expect(exRes.status).toBe(200);
      const exJson = (await exRes.json()) as { executions: unknown[] };
      expect(exJson.executions.length).toBeGreaterThanOrEqual(1);

      const skRes = await fetch(`${base}/skills/lifecycle`);
      expect(skRes.status).toBe(200);

      const maRes = await fetch(`${base}/multiagent/runs`);
      expect(maRes.status).toBe(200);

      const wkRes = await fetch(`${base}/computer-use/worker-status`);
      expect(wkRes.status).toBe(200);
      const wkJson = (await wkRes.json()) as { worker: { stage: string } };
      expect(wkJson.worker.stage).toBe('NOT_DETECTED');

      const wkConn = await fetch(`${base}/computer-use/worker-connect`, { method: 'POST' });
      expect(wkConn.status).toBe(503); // Honest unavailable when binary absent
    } finally {
      server.close();
      hub.shutdown();
    }
  });
});
