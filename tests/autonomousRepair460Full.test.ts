import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AutonomousControlHub } from '../server/autonomous/autonomousControlHub.ts';
import {
  classifyEffectLevel,
  isSensitiveSecretPath,
} from '../server/autonomous/executionPolicy.ts';
import { computeInstructionHash } from '../server/autonomous/permissionManager.ts';
import {
  computeInstructionsSha256,
  listSkillVerificationContracts,
  SkillExecutionEngine,
} from '../server/autonomous/skillExecutionEngine.ts';
import { runReadOnlyWorkspaceInspection } from '../server/autonomous/workspaceInspector.ts';
import { ToolCapabilityRegistry } from '../server/capabilities/toolRegistry.ts';
import { SPECIALIZED_AGENT_CATALOG } from '../server/engineering/agents/catalog.ts';
import { SkillRegistry } from '../server/engineering/skills/registry.ts';
import { McpClientManager } from '../server/mcp/client.ts';
import { MultiAgentMessageBus } from '../server/orchestrator/messageBus.ts';
import { PROVIDER_PRESETS, resolveProviderType } from '../server/providers.ts';
import { WorkspaceManager } from '../server/workspace.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createIsolatedHub() {
  const dataDir = makeTempDir('minato-rep460-data-');
  const wsRoot = makeTempDir('minato-rep460-ws-');
  const workspace = new WorkspaceManager(wsRoot);
  const mcpManager = new McpClientManager({ dataDir });
  const skillRegistry = new SkillRegistry();
  const capabilityRegistry = new ToolCapabilityRegistry();
  const messageBus = new MultiAgentMessageBus(dataDir);
  const hub = new AutonomousControlHub({
    dataDir,
    workspace,
    mcpManager,
    skillRegistry,
    capabilityRegistry,
    messageBus,
  });
  return { hub, dataDir, wsRoot, workspace, skillRegistry };
}

function seedSampleWorkspace(sandbox: string): string {
  fs.mkdirSync(path.join(sandbox, 'src'), { recursive: true });
  fs.mkdirSync(path.join(sandbox, 'tests'), { recursive: true });
  fs.writeFileSync(
    path.join(sandbox, 'package.json'),
    JSON.stringify(
      {
        name: 'sample-audit-project',
        main: 'src/missing-entry.ts',
        scripts: { build: 'tsc' },
      },
      null,
      2
    ),
    'utf-8'
  );
  fs.writeFileSync(
    path.join(sandbox, 'src', 'app.ts'),
    '// TODO: implement handler\nexport const hello = "world";\n',
    'utf-8'
  );
  fs.writeFileSync(
    path.join(sandbox, 'README.md'),
    '# Sample Project\nArquitectura de ejemplo para inspección.\n',
    'utf-8'
  );
  // Secret files that MUST NEVER be read or leaked
  fs.writeFileSync(path.join(sandbox, '.env'), 'GROQ_API_KEY=gsk_super_secret_do_not_leak\n', 'utf-8');
  fs.writeFileSync(path.join(sandbox, 'id_rsa'), '-----BEGIN PRIVATE KEY-----\nSECRET\n', 'utf-8');
  fs.writeFileSync(path.join(sandbox, '.env.example'), 'GROQ_API_KEY=\n', 'utf-8');
  return sandbox;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
});

describe('MINATO 4.6.0 — Autonomous Execution Repair (16 Mandatory Isolated Tests)', () => {
  it('1. Inspección de workspace sin aprobación innecesaria y con informe Markdown en memoria', async () => {
    const { hub } = createIsolatedHub();
    const owner = 't1-inspect';
    const sandbox = seedSampleWorkspace(hub.workspace.getSandboxRoot(owner));
    try {
      const prompt = 'Inspecciona el workspace, enumera archivos y analiza la arquitectura en modo solo lectura';
      const analysis = hub.analyzeAutonomousIntent(prompt, owner);
      expect(analysis.riskLevel).toBe('LOW');
      expect(analysis.effectLevel).toBe('READ');
      expect(analysis.isReadOnly).toBe(true);
      expect(analysis.requiresApproval).toBe(false);
      expect(analysis.permissionCategory).toBe('READ');

      const res = await hub.executeUniversalInstruction(prompt, owner);
      expect(res.status).not.toBe('WAITING_APPROVAL');
      expect(res.pendingApprovalId).toBeUndefined();
      expect(res.artifactsCreated).toHaveLength(0);
      expect(res.reportMarkdown).toContain('Inspección de Solo Lectura del Workspace');
      expect(res.reportMarkdown).toContain('sample-audit-project');
      expect(res.reportMarkdown).toContain('src/missing-entry.ts');
      expect(res.reportMarkdown).not.toContain('gsk_super_secret_do_not_leak');
      expect(fs.existsSync(path.join(sandbox, 'reports'))).toBe(false);
    } finally {
      hub.shutdown();
    }
  });

  it('2. Lectura de archivos sin permisos de escritura', async () => {
    const { hub } = createIsolatedHub();
    const owner = 't2-read';
    seedSampleWorkspace(hub.workspace.getSandboxRoot(owner));
    try {
      expect(
        classifyEffectLevel({ mode: 'READ', isReadOnly: true, permissionCategory: 'file_read' })
      ).toBe('READ');

      const readRes = await hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.read',
          args: { relPath: 'README.md' },
          readOnly: true,
        },
        owner
      );
      expect(readRes.ok).toBe(true);
      expect(readRes.status).toBe('EXECUTED');
      expect(readRes.pendingApprovalId).toBeUndefined();
      expect((readRes.output as { content: string }).content).toContain('# Sample Project');
      expect((readRes.output as { sha256: string }).sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(readRes.evidences[0]?.verified).toBe(true);

      // Reading .env.example (template, not secret) is allowed
      const exampleRes = await hub.dispatcher.dispatchTool(
        { toolId: 'native:workspace.read', args: { relPath: '.env.example' }, readOnly: true },
        owner
      );
      expect(exampleRes.ok).toBe(true);
    } finally {
      hub.shutdown();
    }
  });

  it('3. Operación de escritura que sí exige autorización y protección contra escalada/tampering', async () => {
    const { hub } = createIsolatedHub();
    const owner = 't3-write-auth';
    const sandbox = seedSampleWorkspace(hub.workspace.getSandboxRoot(owner));
    try {
      // Explicit requireApproval=true gates write behind WAITING_APPROVAL
      const gated = await hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.write',
          args: { relPath: 'protected.txt', content: 'sensitive-data', requireApproval: true },
        },
        owner
      );
      expect(gated.ok).toBe(false);
      expect(gated.status).toBe('WAITING_APPROVAL');
      expect(gated.pendingApprovalId).toBeTruthy();
      expect(fs.existsSync(path.join(sandbox, 'protected.txt'))).toBe(false);

      // Writing a secret file always requires security_config approval even without requireApproval flag
      const secretWrite = await hub.dispatcher.dispatchTool(
        { toolId: 'native:workspace.write', args: { relPath: '.env', content: 'HACK=1' } },
        owner
      );
      expect(secretWrite.ok).toBe(false);
      expect(secretWrite.status).toBe('WAITING_APPROVAL');
      expect(fs.readFileSync(path.join(sandbox, '.env'), 'utf-8')).toContain('gsk_super_secret_do_not_leak');

      // Approval binding: instruction hash mismatch & tool escalation rejected; replay metadata preserved
      const origPrompt = 'Modifica la configuración de seguridad del workspace';
      const firstRun = await hub.executeUniversalInstruction(origPrompt, owner, {
        provider: 'Groq',
        model: 'openai/gpt-oss-120b',
        contextSummary: 'contexto-inicial',
      });
      expect(firstRun.status).toBe('WAITING_APPROVAL');
      expect(firstRun.receipt?.status).toBe('WAITING_APPROVAL');
      expect(firstRun.receipt?.verified).toBe(false);
      const aprId = firstRun.pendingApprovalId!;
      const apr = hub.permissions.getApproval(aprId, owner)!;
      expect(apr.payloadSummary.instructionHash).toBe(computeInstructionHash(origPrompt));
      expect(apr.payloadSummary.provider).toBe('Groq');
      expect(apr.payloadSummary.model).toBe('openai/gpt-oss-120b');

      // Approve explicitly
      hub.permissions.resolveApproval(aprId, owner, 'approved', owner);

      // Reject tampered instruction hash
      expect(
        hub.permissions.consumeApprovedRequest(aprId, owner, 'security_config', {
          expectedInstructionHash: computeInstructionHash('otra instrucción distinta'),
        })
      ).toBe(false);

      // Reject privilege escalation (extra unapproved tool not in approved selectedTools)
      expect(
        Array.isArray(apr.payloadSummary.selectedTools) &&
          !(apr.payloadSummary.selectedTools as string[]).includes('native:computer_use.interact')
      ).toBe(true);
      expect(
        hub.permissions.consumeApprovedRequest(aprId, owner, 'security_config', {
          expectedInstructionHash: computeInstructionHash(origPrompt),
          requestedTools: ['native:computer_use.interact'],
        })
      ).toBe(false);

      // Reject expired approval
      const expiredApr = hub.permissions.requestApproval({
        ownerUid: owner,
        category: 'security_config',
        title: 'Expirada',
        description: 'test ttl',
        target: 'chat-global-autonomous',
        ttlMinutes: 1,
      });
      hub.permissions.resolveApproval(expiredApr.id, owner, 'approved', owner);
      expiredApr.expiresAt = new Date(Date.now() - 60_000).toISOString();
      expect(hub.permissions.consumeApprovedRequest(expiredApr.id, owner, 'security_config')).toBe(false);
    } finally {
      hub.shutdown();
    }
  });

  it('4. Protección de secretos en dispatcher y en inspector de workspace', async () => {
    const { hub } = createIsolatedHub();
    const owner = 't4-secrets';
    const sandbox = seedSampleWorkspace(hub.workspace.getSandboxRoot(owner));
    try {
      expect(isSensitiveSecretPath('.env')).toBe(true);
      expect(isSensitiveSecretPath('.env.production')).toBe(true);
      expect(isSensitiveSecretPath('.env.example')).toBe(false);
      expect(isSensitiveSecretPath('id_rsa')).toBe(true);
      expect(isSensitiveSecretPath('keys/server.pem')).toBe(true);
      expect(isSensitiveSecretPath('key-pool-state.json')).toBe(true);
      expect(isSensitiveSecretPath('server/credentialService.ts')).toBe(false);

      const envRead = await hub.dispatcher.dispatchTool(
        { toolId: 'native:workspace.read', args: { relPath: '.env' }, readOnly: true },
        owner
      );
      expect(envRead.ok).toBe(false);
      expect(envRead.status).toBe('BLOCKED');
      expect(envRead.error).toMatch(/protección de secretos/i);

      const keyRead = await hub.dispatcher.dispatchTool(
        { toolId: 'native:workspace.read', args: { relPath: 'id_rsa' }, readOnly: true },
        owner
      );
      expect(keyRead.ok).toBe(false);
      expect(keyRead.status).toBe('BLOCKED');

      const insp = runReadOnlyWorkspaceInspection({
        sandboxRoot: sandbox,
        permissions: hub.permissions,
        verifier: hub.verifier,
      });
      expect(insp.secretsBlocked).toContain('.env');
      expect(insp.secretsBlocked).toContain('id_rsa');
      expect(insp.filesRead.some((f) => f.relPath === '.env')).toBe(false);
      expect(insp.reportMarkdown).not.toContain('gsk_super_secret_do_not_leak');
      expect(insp.findings.some((f) => f.path === 'package.json')).toBe(true);
      expect(insp.findings.some((f) => f.path === 'src/app.ts' && f.line === 1)).toBe(true);
    } finally {
      hub.shutdown();
    }
  });

  it('5. Inyección real de Skills por agente pertinente con hash SHA-256 y validación de contrato', () => {
    const registry = new SkillRegistry();
    const engine = new SkillExecutionEngine({ skillRegistry: registry });
    const records = engine.prepareSkillsForExecution({
      ownerUid: 't5-skills',
      instruction: 'Audita seguridad OWASP y valida Three.js WebGL',
      explicitSkillIds: ['skill-appsec-owasp-audit', 'skill-threejs-webgl-3d'],
      availableTools: [],
    });
    expect(records.some((r) => r.skillId === 'skill-appsec-owasp-audit')).toBe(true);
    expect(records.some((r) => r.skillId === 'skill-threejs-webgl-3d')).toBe(true);
    for (const r of records) {
      expect(r.contractValid).toBe(true);
      expect(r.instructionsSha256).toBe(computeInstructionsSha256(r.instructions));
      expect(r.instructionsSha256).toMatch(/^[a-f0-9]{64}$/);
    }

    const secAgent = SPECIALIZED_AGENT_CATALOG.find((a) => /security/i.test(`${a.id} ${a.specializedRole}`))!;
    const threeAgent = SPECIALIZED_AGENT_CATALOG.find((a) => /3d|frontend|ui|visual/i.test(`${a.id} ${a.specializedRole} ${a.specialty}`))!;
    const assigned = engine.assignPertinentSkillsToAgents(records, [secAgent, threeAgent]);

    expect(assigned.get(secAgent.id)).toContain('skill-appsec-owasp-audit');
    expect(assigned.get(threeAgent.id)).toContain('skill-threejs-webgl-3d');
    expect(assigned.get(secAgent.id)).not.toContain('skill-threejs-webgl-3d');

    const ctx = engine.buildInjectedContext(
      records.filter((r) => r.skillId === 'skill-appsec-owasp-audit'),
      [secAgent.id]
    );
    expect(ctx.length).toBeGreaterThan(20);

    const secRec = records.find((r) => r.skillId === 'skill-appsec-owasp-audit')!;
    expect(secRec.state).toBe('INJECTED');
    expect(secRec.verifiedUsed).toBe(false);
    expect(secRec.injections).toHaveLength(1);
    expect(secRec.injections![0]).toMatchObject({
      skillId: 'skill-appsec-owasp-audit',
      agentId: secAgent.id,
      instructionsSha256: secRec.instructionsSha256,
      contractValid: true,
      validationPassed: true,
    });
    expect(Date.parse(secRec.injections![0].injectedAt)).toBeGreaterThan(0);
  });

  it('6. Verificación funcional de Skills: rechaza promoción por selección, inyección o herramienta genérica', () => {
    const registry = new SkillRegistry();
    const engine = new SkillExecutionEngine({ skillRegistry: registry });
    const records = engine.prepareSkillsForExecution({
      ownerUid: 't6-verify',
      instruction: 'Revisa git status y seguridad',
      explicitSkillIds: ['skill-git-worktree-isolation', 'skill-appsec-owasp-audit'],
      availableTools: [],
    });
    engine.buildInjectedContext(records, ['agent-devops']);

    // Generic inspect MUST NOT verify
    const generic = engine.recordSkillEvidence(records, {
      toolId: 'native:workspace.inspect',
      agentId: 'agent-devops',
      operation: 'agent-devops:native:workspace.inspect',
      evidence: {
        id: 'ev-gen',
        type: 'report',
        label: 'Inspect',
        verified: true,
        detail: 'listing',
        timestamp: new Date().toISOString(),
      },
      verified: true,
    });
    expect(generic).toHaveLength(0);

    // Specialized proof ONLY verifies skill-git-worktree-isolation
    const promoted = engine.recordSkillEvidence(records, {
      skillId: 'skill-git-worktree-isolation',
      toolId: 'native:workspace.git_status',
      agentId: 'agent-devops',
      operation: 'agent-devops:native:workspace.git_status',
      evidence: {
        id: 'ev-git',
        type: 'command_output',
        label: 'git status',
        verified: true,
        detail: 'clean working tree',
        timestamp: new Date().toISOString(),
      },
      verified: true,
    });
    expect(promoted).toEqual(['skill-git-worktree-isolation']);

    const finalized = engine.finalizeSkills('t6-verify', records, { executed: true });
    const gitRec = finalized.find((r) => r.skillId === 'skill-git-worktree-isolation')!;
    const secRec = finalized.find((r) => r.skillId === 'skill-appsec-owasp-audit')!;
    expect(gitRec.state).toBe('COMPLETED');
    expect(gitRec.verifiedUsed).toBe(true);
    expect(gitRec.verificationHash).toBeTruthy();
    expect(secRec.state).toBe('SKIPPED');
    expect(secRec.verifiedUsed).toBe(false);
  });

  it('7. Ejecución real de un solo agente con herramienta y recibo', async () => {
    const { hub } = createIsolatedHub();
    const owner = 't7-single-agent';
    seedSampleWorkspace(hub.workspace.getSandboxRoot(owner));
    try {
      const agent = SPECIALIZED_AGENT_CATALOG[0];
      const report = await hub.coordinator.executeDag({
        ownerUid: owner,
        runId: 'run-single',
        subtasks: [
          {
            subtaskId: 'sub-single',
            agentId: agent.id,
            agentName: agent.name,
            role: agent.specializedRole,
            goal: 'Inspeccionar workspace',
            dependsOn: [],
            authorizedTools: ['native:workspace.inspect'],
            loadedSkillIds: [],
            dispatchToolId: 'native:workspace.inspect',
            dispatchArgs: { relPath: '.' },
          },
        ],
        readOnly: true,
        useProviderReasoning: false,
      });
      expect(report.executionMode).toBe('tool_only');
      expect(report.simulated).toBe(false);
      expect(report.completedSubtasks).toBe(1);
      expect(report.subtaskResults[0].evidences.some((e) => e.verified)).toBe(true);
      expect(report.subtaskResults[0].budgetLimitTokens).toBeGreaterThan(0);
    } finally {
      hub.shutdown();
    }
  });

  it('8. [SIMULATED] DAG de varios agentes con orden por dependencias, aislamiento y presupuesto de tokens', async () => {
    const { hub } = createIsolatedHub();
    const owner = 't8-dag';
    try {
      const [a1, a2, a3] = SPECIALIZED_AGENT_CATALOG;
      const skillRecords = hub.skillEngine.prepareSkillsForExecution({
        ownerUid: owner,
        instruction: 'Arquitectura modular y review',
        explicitSkillIds: ['skill-architecture-modular', 'skill-code-review-evidence'],
        availableTools: [],
      });
      const order: string[] = [];
      const lifecycle: string[] = [];

      const report = await hub.coordinator.executeDag({
        ownerUid: owner,
        runId: 'run-dag-8',
        skillRecords,
        onLifecycleEvent: (ev) => lifecycle.push(ev.type),
        subtasks: [
          {
            subtaskId: 'wave-1',
            agentId: a1.id,
            agentName: a1.name,
            role: a1.specializedRole,
            goal: 'Paso 1',
            dependsOn: [],
            authorizedTools: [],
            loadedSkillIds: ['skill-architecture-modular'],
          },
          {
            subtaskId: 'wave-2',
            agentId: a2.id,
            agentName: a2.name,
            role: a2.specializedRole,
            goal: 'Paso 2',
            dependsOn: ['wave-1'],
            authorizedTools: [],
            loadedSkillIds: ['skill-code-review-evidence'],
          },
          {
            subtaskId: 'wave-3',
            agentId: a3.id,
            agentName: a3.name,
            role: a3.specializedRole,
            goal: 'Paso 3',
            dependsOn: ['wave-2'],
            authorizedTools: [],
            loadedSkillIds: [],
          },
        ],
        customExecutor: async (sub, upstream, injected) => {
          order.push(sub.subtaskId);
          // Attempt to mutate upstream snapshot — must NOT affect stored sibling result
          if (upstream[0]) {
            upstream[0].output = 'MUTATED_BY_CHILD';
          }
          if (sub.subtaskId === 'wave-1') expect(injected.length).toBeGreaterThan(20);
          if (sub.subtaskId === 'wave-3') expect(injected).toBe('');
          return { ok: true, output: `done-${sub.subtaskId}` };
        },
      });

      expect(report.simulated).toBe(true);
      expect(report.executionMode).toBe('simulated_test');
      expect(order).toEqual(['wave-1', 'wave-2', 'wave-3']);
      expect(report.wavesCount).toBe(3);
      expect(report.completedSubtasks).toBe(3);
      // Confirm upstream isolation held
      expect(report.subtaskResults.find((r) => r.subtaskId === 'wave-1')?.output).toBe('done-wave-1');
      expect(lifecycle).toContain('agent_started');
      expect(lifecycle).toContain('skill_injected');
      expect(lifecycle).toContain('agent_completed');
    } finally {
      hub.shutdown();
    }
  });

  it('9. [SIMULATED] Cancelación de DAG registra subtareas pendientes como CANCELLED', async () => {
    const { hub } = createIsolatedHub();
    const owner = 't9-cancel';
    try {
      const controller = new AbortController();
      const [a1, a2] = SPECIALIZED_AGENT_CATALOG;
      const report = await hub.coordinator.executeDag({
        ownerUid: owner,
        runId: 'run-cancel',
        signal: controller.signal,
        subtasks: [
          {
            subtaskId: 's1',
            agentId: a1.id,
            agentName: a1.name,
            role: a1.specializedRole,
            goal: 'Primera',
            dependsOn: [],
            authorizedTools: [],
            loadedSkillIds: [],
          },
          {
            subtaskId: 's2',
            agentId: a2.id,
            agentName: a2.name,
            role: a2.specializedRole,
            goal: 'Segunda',
            dependsOn: ['s1'],
            authorizedTools: [],
            loadedSkillIds: [],
          },
        ],
        customExecutor: async (sub) => {
          controller.abort();
          return { ok: true, output: `finished-${sub.subtaskId}` };
        },
      });
      expect(report.completedSubtasks).toBe(1);
      expect(report.cancelledSubtasks).toBe(1);
      const s2 = report.subtaskResults.find((r) => r.subtaskId === 's2');
      expect(s2?.status).toBe('CANCELLED');
      expect(s2?.blockedReason).toContain('AbortSignal');
    } finally {
      hub.shutdown();
    }
  });

  it('10. [SIMULATED] Recuperación de errores: fallo aguas arriba bloquea dependiente y registra rastro', async () => {
    const { hub } = createIsolatedHub();
    const owner = 't10-recovery';
    try {
      const [a1, a2, a3] = SPECIALIZED_AGENT_CATALOG;
      const report = await hub.coordinator.executeDag({
        ownerUid: owner,
        runId: 'run-recovery',
        subtasks: [
          {
            subtaskId: 'fail-root',
            agentId: a1.id,
            agentName: a1.name,
            role: a1.specializedRole,
            goal: 'Falla',
            dependsOn: [],
            authorizedTools: [],
            loadedSkillIds: [],
          },
          {
            subtaskId: 'blocked-child',
            agentId: a2.id,
            agentName: a2.name,
            role: a2.specializedRole,
            goal: 'Debe bloquearse',
            dependsOn: ['fail-root'],
            onDependencyFailure: 'block',
            authorizedTools: [],
            loadedSkillIds: [],
          },
          {
            subtaskId: 'resilient-child',
            agentId: a3.id,
            agentName: a3.name,
            role: a3.specializedRole,
            goal: 'Continúa con advertencia',
            dependsOn: ['fail-root'],
            onDependencyFailure: 'continue_with_warning',
            authorizedTools: [],
            loadedSkillIds: [],
          },
        ],
        customExecutor: async (sub) => {
          if (sub.subtaskId === 'fail-root') {
            return { ok: false, error: 'fallo controlado de prueba' };
          }
          return { ok: true, output: `ok-${sub.subtaskId}` };
        },
      });
      expect(report.subtaskResults.find((r) => r.subtaskId === 'fail-root')?.status).toBe('FAILED');
      const blocked = report.subtaskResults.find((r) => r.subtaskId === 'blocked-child');
      expect(blocked?.status).toBe('FAILED');
      expect(blocked?.blockedReason).toContain('fail-root');
      expect(report.subtaskResults.find((r) => r.subtaskId === 'resilient-child')?.status).toBe('COMPLETED');
    } finally {
      hub.shutdown();
    }
  });

  it('11. Ejecución real de herramientas de workspace (inspect, read, mkdir, write, delete con aprobación)', async () => {
    const { hub } = createIsolatedHub();
    const owner = 't11-tools';
    const sandbox = hub.workspace.getSandboxRoot(owner);
    fs.mkdirSync(sandbox, { recursive: true });
    try {
      const mk = await hub.dispatcher.dispatchTool({ toolId: 'native:workspace.mkdir', args: { relPath: 'sub' } }, owner);
      expect(mk.ok).toBe(true);

      const wr = await hub.dispatcher.dispatchTool(
        { toolId: 'native:workspace.write', args: { relPath: 'sub/note.txt', content: 'hola-minato' } },
        owner
      );
      expect(wr.ok).toBe(true);

      const rd = await hub.dispatcher.dispatchTool(
        { toolId: 'native:workspace.read', args: { relPath: 'sub/note.txt' }, readOnly: true },
        owner
      );
      expect(rd.ok).toBe(true);
      expect((rd.output as { content: string }).content).toBe('hola-minato');

      const insp = await hub.dispatcher.dispatchTool(
        { toolId: 'native:workspace.inspect', args: { relPath: '.' }, readOnly: true },
        owner
      );
      expect(insp.ok).toBe(true);

      const delWait = await hub.dispatcher.dispatchTool(
        { toolId: 'native:workspace.delete', args: { relPath: 'sub/note.txt' } },
        owner
      );
      expect(delWait.status).toBe('WAITING_APPROVAL');
      hub.permissions.resolveApproval(delWait.pendingApprovalId!, owner, 'approved', owner);

      const delOk = await hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.delete',
          args: { relPath: 'sub/note.txt' },
          approvalId: delWait.pendingApprovalId,
        },
        owner
      );
      expect(delOk.ok).toBe(true);
      expect(fs.existsSync(path.join(sandbox, 'sub/note.txt'))).toBe(false);
    } finally {
      hub.shutdown();
    }
  });

  it('12. Execution Receipts con lifecycleEvents y prohibición de COMPLETED sin evidencia real', async () => {
    const { hub } = createIsolatedHub();
    const owner = 't12-receipts';
    seedSampleWorkspace(hub.workspace.getSandboxRoot(owner));
    try {
      // Planning-only task MUST NOT be promoted to COMPLETED
      const emptyTask = hub.verifier.createTask({
        ownerUid: owner,
        goal: 'Solo plan',
        engine: 'orchestrator',
        agentName: 'Planner',
        status: 'RUNNING',
      });
      const rejected = hub.verifier.updateTask(emptyTask.id, { status: 'COMPLETED' });
      expect(rejected?.status).toBe('FAILED');
      expect(rejected?.verified).toBe(false);

      // Real read-only execution produces structured lifecycleEvents
      const res = await hub.executeUniversalInstruction(
        'Inspecciona el workspace y analiza la estructura de archivos',
        owner
      );
      expect(res.receipt).toBeDefined();
      expect(res.receipt?.receiptVersion).toBe('3.0');
      const eventTypes = new Set((res.receipt?.lifecycleEvents || []).map((e) => e.type));
      expect(eventTypes.has('planning')).toBe(true);
      expect(eventTypes.has('tool_invoked')).toBe(true);
      expect(eventTypes.has('evidence_obtained')).toBe(true);
      expect(eventTypes.has('agent_started')).toBe(true);
      if (res.verified) {
        expect(eventTypes.has('validation_passed')).toBe(true);
      }
      expect(res.receiptHash).toBe(res.receipt?.receiptHash);
      expect(res.receiptHash).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      hub.shutdown();
    }
  });

  it('13. Preservación íntegra de los 40 agentes especializados', () => {
    expect(SPECIALIZED_AGENT_CATALOG).toHaveLength(40);
    const ids = new Set(SPECIALIZED_AGENT_CATALOG.map((a) => a.id));
    expect(ids.size).toBe(40);
  });

  it('14. Preservación íntegra de las 25 Skills y sus 25 contratos', () => {
    const registry = new SkillRegistry();
    const active = registry.list({ status: 'active' });
    expect(active).toHaveLength(25);
    expect(listSkillVerificationContracts()).toHaveLength(25);
  });

  it('15. Compatibilidad con Chat Global conversacional (Groq openai/gpt-oss-120b)', () => {
    const { hub } = createIsolatedHub();
    try {
      const groq = PROVIDER_PRESETS.Groq;
      expect(groq).toBeDefined();
      expect(groq.model).toBe('openai/gpt-oss-120b');
      expect(resolveProviderType('Groq', groq)).toBe('openai_compatible');

      const analysis = hub.analyzeAutonomousIntent('Explícame qué es la recursión en TypeScript', 't15-chat');
      expect(analysis.requiresAutonomousControl).toBe(false);
      expect(analysis.intentClassification).toBe('CONVERSATIONAL');
      expect(analysis.engines).toHaveLength(0);
    } finally {
      hub.shutdown();
    }
  });

  it('16. Compatibilidad de los 7 proveedores principales en PROVIDER_PRESETS', () => {
    const sevenProviders = [
      'Groq',
      'Gemini',
      'OpenRouter',
      'NVIDIA NIM',
      'Cohere',
      'Mistral',
      'DeepSeek',
    ];
    for (const name of sevenProviders) {
      const preset = PROVIDER_PRESETS[name];
      expect(preset, `Preset faltante para ${name}`).toBeDefined();
      expect(preset.url).toMatch(/^https:\/\//);
      expect(preset.model.length).toBeGreaterThan(0);
      expect(['openai_compatible', 'gemini', 'anthropic', 'ollama']).toContain(
        resolveProviderType(name, preset)
      );
    }
  });
});
