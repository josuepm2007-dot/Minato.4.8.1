import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { AutonomousControlHub } from '../server/autonomous/autonomousControlHub.ts';
import { McpClientManager } from '../server/mcp/client.ts';
import { AGENT_SPECIALIZATION_ROUTING } from '../server/autonomous/multiAgentCoordinator.ts';
import {
  listSkillVerificationContracts,
  SkillExecutionEngine,
} from '../server/autonomous/skillExecutionEngine.ts';
import { ToolCapabilityRegistry } from '../server/capabilities/toolRegistry.ts';
import {
  buildPermissionsForRole,
  SPECIALIZED_AGENT_CATALOG,
} from '../server/engineering/agents/catalog.ts';
import { MultiAgentMessageBus } from '../server/orchestrator/messageBus.ts';
import { SkillRegistry } from '../server/engineering/skills/registry.ts';
import {
  ALL_EXECUTION_SOURCES,
  ExecutionHistoryStore,
} from '../server/executionHistory.ts';
import { LiveStudioJournalStore } from '../server/liveStudioJournal.ts';
import { createIntelligenceRouter } from '../server/routes/intelligence.ts';
import { createStudioRouter } from '../server/routes/studio.ts';
import { StudioStore } from '../server/studioStore.ts';
import { WorkspaceManager } from '../server/workspace.ts';

const tmpDirs: string[] = [];

function makeTempDir(prefix = 'minato-evo460-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

describe('MINATO 4.6.0 — Master Evolution Suite (40 Agents, 25 Skills, Journal, Docs, History, Tasks)', () => {
  it('registers exactly 40 unique specialized agents with distinct instructions and routing contracts', () => {
    expect(SPECIALIZED_AGENT_CATALOG).toHaveLength(40);
    const ids = new Set(SPECIALIZED_AGENT_CATALOG.map((a) => a.id));
    expect(ids.size).toBe(40);

    const newAgentIds = [
      'agent-observability-eng',
      'agent-sre-reliability',
      'agent-accessibility-auditor',
      'agent-data-engineer',
      'agent-integration-specialist',
      'agent-e2e-automation',
      'agent-performance-optimizer',
      'agent-release-manager',
    ];
    for (const id of newAgentIds) {
      const agent = SPECIALIZED_AGENT_CATALOG.find((a) => a.id === id);
      expect(agent, `Missing new agent ${id}`).toBeDefined();
      expect(agent!.systemInstructions.length).toBeGreaterThan(60);
      expect(AGENT_SPECIALIZATION_ROUTING[id], `Missing routing for ${id}`).toBeDefined();
      expect(AGENT_SPECIALIZATION_ROUTING[id].toolId).toMatch(/^cap:/);
    }

    // Read-only invariant preserved for auditor/accessibility_auditor roles
    const a11yPerms = buildPermissionsForRole('auditor', 'accessibility_auditor');
    expect(a11yPerms.canWriteWorkspace).toBe(false);
    expect(a11yPerms.canApproveCriticalChanges).toBe(false);
    expect(a11yPerms.canModifySecurityRules).toBe(false);
    expect(a11yPerms.canBypassQualityGates).toBe(false);

    // Every agent has unique instructions
    const instructionSet = new Set(SPECIALIZED_AGENT_CATALOG.map((a) => a.systemInstructions.trim()));
    expect(instructionSet.size).toBe(40);
  });

  it('registers exactly 25 active verifiable skills with 25 strict contracts rejecting generic tools', () => {
    const registry = new SkillRegistry();
    const skills = registry.list({ status: 'active' });
    expect(skills).toHaveLength(25);

    const contracts = listSkillVerificationContracts();
    expect(contracts).toHaveLength(25);
    const contractIds = new Set(contracts.map((c) => c.skillId));
    for (const sk of skills) {
      expect(contractIds.has(sk.id), `Missing verification contract for ${sk.id}`).toBe(true);
    }

    const engine = new SkillExecutionEngine({ skillRegistry: registry });
    const records = engine.prepareSkillsForExecution({
      ownerUid: 'evo-skills',
      instruction: 'Audita las 25 skills en modo solo lectura',
      explicitSkillIds: skills.map((s) => s.id),
      availableTools: [],
    });
    expect(records).toHaveLength(25);

    for (const genericTool of [
      'native:workspace.inspect',
      'native:workspace.list',
      'native:workspace.read',
      'native:workflow.status',
    ]) {
      const promoted = engine.recordSkillEvidence(records, {
        toolId: genericTool,
        agentId: 'agent-observability-eng',
        operation: genericTool,
        evidence: {
          id: `ev-${genericTool}`,
          type: 'report',
          label: 'Generic',
          verified: true,
          detail: 'Should not promote',
          timestamp: new Date().toISOString(),
        },
        verified: true,
      });
      expect(promoted).toHaveLength(0);
    }
  });

  it('routes Chat Global prompts smartly to the 8 new specialized agents and supports 40/25 explicit prompts', () => {
    const dataDir = makeTempDir('minato-routing-');
    const hub = new AutonomousControlHub({
      dataDir,
      workspace: new WorkspaceManager(dataDir, makeTempDir('ws-')),
      mcpManager: new McpClientManager({ dataDir }),
      messageBus: new MultiAgentMessageBus(),
      toolRegistry: new ToolCapabilityRegistry(),
      skillRegistry: new SkillRegistry(),
      autoRestoreSchedules: false,
    });
    try {
      const obs = hub.analyzeAutonomousIntent(
        'Revisa observabilidad, trazas, OpenTelemetry y correlación de logs',
        'u1'
      );
      expect(obs.selectedAgentIds).toContain('agent-observability-eng');

      const sre = hub.analyzeAutonomousIntent(
        'Evalúa resiliencia SRE, circuit breaker y recuperación ante fallos',
        'u1'
      );
      expect(sre.selectedAgentIds).toContain('agent-sre-reliability');

      const a11y = hub.analyzeAutonomousIntent(
        'Audita accesibilidad WCAG, contraste y navegación por teclado',
        'u1'
      );
      expect(a11y.selectedAgentIds).toContain('agent-accessibility-auditor');

      const rel = hub.analyzeAutonomousIntent(
        'Verifica checklist de release readiness, changelog y rollback de despliegue',
        'u1'
      );
      expect(rel.selectedAgentIds).toContain('agent-release-manager');

      const all40 = hub.analyzeAutonomousIntent('Audita usando los 40 agentes en solo lectura', 'u1');
      expect(all40.selectedAgentIds).toHaveLength(40);

      const all25 = hub.analyzeAutonomousIntent('Audita las 25 skills en solo lectura', 'u1');
      expect(all25.selectedSkillIds).toHaveLength(25);
    } finally {
      hub.shutdown();
    }
  });

  it('persists LiveStudioJournalStore sequential events with secret redaction and incident grouping', () => {
    const dir = makeTempDir('minato-lsj-');
    const journal = new LiveStudioJournalStore(dir);

    const e1 = journal.record({
      ownerUid: 'u1',
      projectName: 'DemoApp',
      file: 'src/App.tsx',
      type: 'typescript_error',
      operation: 'Type check',
      description: 'Error TS2322 with token gsk_secretShouldNeverPersist123456789',
      originalError: 'Type string is not assignable to number (line 42)',
    });
    const e2 = journal.record({
      ownerUid: 'u1',
      projectName: 'DemoApp',
      file: 'src/App.tsx',
      type: 'typescript_error',
      operation: 'Type check',
      description: 'Repeated error on line 43',
      originalError: 'Type string is not assignable to number (line 43)',
    });
    const e3 = journal.record({
      ownerUid: 'u1',
      projectName: 'DemoApp',
      file: 'src/App.tsx',
      type: 'repair_attempt',
      operation: 'Auto-fix TS2322',
      description: 'Applying numeric coercion',
      originalError: 'Type string is not assignable to number (line 43)',
    });
    const e4 = journal.record({
      ownerUid: 'u1',
      projectName: 'DemoApp',
      file: 'src/App.tsx',
      type: 'repair_success',
      operation: 'Auto-fix TS2322',
      description: 'Fixed cleanly',
      correctiveAction: 'Parsed number explicitly',
      originalError: 'Type string is not assignable to number (line 43)',
    });

    expect(e1.sequence).toBe(1);
    expect(e2.sequence).toBe(2);
    expect(e3.sequence).toBe(3);
    expect(e4.sequence).toBe(4);
    expect(e1.description).not.toContain('gsk_secretShouldNeverPersist');

    // Reload from disk and verify persistence + UID isolation
    const reloaded = new LiveStudioJournalStore(dir);
    expect(reloaded.list({ ownerUid: 'u1' })).toHaveLength(4);
    expect(reloaded.list({ ownerUid: 'u2' })).toHaveLength(0);

    const groups = reloaded.listIncidentGroups('u1');
    const tsGroup = groups.find((g) => g.sampleType === 'typescript_error');
    expect(tsGroup).toBeDefined();
    expect(tsGroup!.count).toBe(2);
    expect(tsGroup!.status).toBe('persistent');

    const fixGroup = groups.find((g) => g.sampleType === 'repair_success');
    expect(fixGroup?.status).toBe('resolved');
    expect(fixGroup?.successfulRepairs).toBe(1);
  });

  it('supports Documents CRUD with immutable version snapshots, restore, and UID isolation', () => {
    const dir = makeTempDir('minato-docs-');
    const store = new StudioStore(dir);

    const created = store.createEditableDocument({
      ownerUid: 'alice',
      filename: 'spec-minato',
      format: 'md',
      content: '# Spec v1\nLinea inicial',
      author: 'Alice',
      summary: 'Creacion inicial',
    });
    expect(created.filename).toBe('spec-minato.md');
    expect(created.version).toBe(1);
    expect(created.versions).toHaveLength(1);

    const updated = store.updateDocumentContent({
      id: created.id,
      ownerUid: 'alice',
      content: '# Spec v2\nCambios importantes',
      author: 'Alice',
      summary: 'Iteracion 2',
    });
    expect(updated?.version).toBe(2);
    expect(updated?.versions).toHaveLength(2);

    // Other user cannot modify or restore Alice's document
    expect(
      store.updateDocumentContent({
        id: created.id,
        ownerUid: 'bob',
        content: 'hacked',
      })
    ).toBeNull();
    expect(
      store.restoreDocumentVersion({
        id: created.id,
        ownerUid: 'bob',
        version: 1,
      })
    ).toBeNull();

    // Restoring v1 creates immutable v3 keeping v1 and v2 intact
    const restored = store.restoreDocumentVersion({
      id: created.id,
      ownerUid: 'alice',
      version: 1,
      author: 'Alice',
    });
    expect(restored?.version).toBe(3);
    expect(restored?.versions).toHaveLength(3);
    expect(restored?.extractedText).toContain('# Spec v1');
  });

  it('exports cross-module execution history as redacted Markdown and valid JSON honoring filters', () => {
    const dir = makeTempDir('minato-hist-');
    const history = new ExecutionHistoryStore(dir);

    for (const src of ['projects', 'tasks', 'documents', 'engineering', 'providers', 'system'] as const) {
      expect(ALL_EXECUTION_SOURCES).toContain(src);
    }

    history.record({
      ownerUid: 'u1',
      source: 'documents',
      agentName: 'Usuario',
      operation: 'Documento editado with key sk-1234567890abcdefghijklmnop',
      providerName: 'local',
      modelId: 'minato-doc-editor',
      status: 'completed',
      severity: 'info',
    });
    history.record({
      ownerUid: 'u1',
      source: 'tasks',
      agentName: 'Agente SRE',
      operation: 'Tarea fallida',
      providerName: 'groq',
      modelId: 'openai/gpt-oss-120b',
      status: 'failed',
      originalError: 'Timeout calling API with AIzaSyDummySecretKey123456789012345',
      severity: 'critical_error',
    });
    history.record({
      ownerUid: 'u2',
      source: 'system',
      agentName: 'Otro usuario',
      operation: 'No debe filtrarse',
      providerName: 'local',
      modelId: 'sys',
      status: 'completed',
      severity: 'info',
    });

    const mdAll = history.exportMarkdown({ ownerUid: 'u1' });
    expect(mdAll.eventCount).toBe(2);
    expect(mdAll.content).toContain('# INFORME DE HISTORIAL MINATO');
    expect(mdAll.content).toContain('## Información general');
    expect(mdAll.content).toContain('## Eventos');
    expect(mdAll.content).toContain('### Evento 000001');
    expect(mdAll.content).toContain('## Resumen');
    expect(mdAll.content).not.toContain('sk-1234567890abcdefghijklmnop');
    expect(mdAll.content).not.toContain('AIzaSyDummySecretKey');
    expect(mdAll.content).not.toContain('Otro usuario');

    const jsonFiltered = history.exportJson({ ownerUid: 'u1', source: 'tasks' });
    expect(jsonFiltered.eventCount).toBe(1);
    const parsed = JSON.parse(jsonFiltered.content);
    expect(parsed.metadata).toBeDefined();
    expect(parsed.filters.source).toBe('tasks');
    expect(parsed.statistics.total).toBe(1);
    expect(parsed.events).toHaveLength(1);
    expect(parsed.incidents).toHaveLength(1);
    expect(jsonFiltered.content).not.toContain('AIzaSyDummySecretKey');
  });

  it('exposes working HTTP routes for Tasks lifecycle (pause/resume/retry/reassign) and History export', async () => {
    const dir = makeTempDir('minato-http-evo-');
    const studioStore = new StudioStore(dir);
    const history = new ExecutionHistoryStore(dir);

    const task = studioStore.upsertTask({
      id: 'task-evo-1',
      type: 'analysis',
      title: 'Auditoría de release',
      description: 'Validar pipeline de tareas',
      ownerUid: 'u1',
      source: 'global_chat',
      status: 'running',
      progress: 40,
      agentIds: ['agent-technical-planner'],
      dependsOn: [],
      startedAt: new Date().toISOString(),
    });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as { minatoSession?: { uid: string; role: string } }).minatoSession = {
        uid: 'u1',
        role: 'owner',
      };
      next();
    });
    app.use(
      '/api',
      createStudioRouter(
        studioStore,
        {} as never,
        undefined,
        undefined,
        undefined,
        history
      )
    );
    app.use(
      '/api/intelligence',
      createIntelligenceRouter({
        supervisor: {} as never,
        repairEngine: {} as never,
        providers: {} as never,
        studioStore,
        workspace: new WorkspaceManager(dir, makeTempDir('ws-intel-')),
        executionHistory: history,
      })
    );

    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const pauseRes = await fetch(`${base}/api/tasks/${task.id}/pause`, { method: 'POST' });
      expect(pauseRes.status).toBe(200);
      expect(((await pauseRes.json()) as { task: { status: string } }).task.status).toBe('paused');

      const resumeRes = await fetch(`${base}/api/tasks/${task.id}/resume`, { method: 'POST' });
      expect(resumeRes.status).toBe(200);
      expect(((await resumeRes.json()) as { task: { status: string } }).task.status).toBe('running');

      const reassignRes = await fetch(`${base}/api/tasks/${task.id}/reassign`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentIds: ['agent-release-manager'] }),
      });
      expect(reassignRes.status).toBe(200);
      expect(((await reassignRes.json()) as { task: { agentIds: string[] } }).task.agentIds).toEqual([
        'agent-release-manager',
      ]);

      const retryRes = await fetch(`${base}/api/tasks/${task.id}/retry`, { method: 'POST' });
      expect(retryRes.status).toBe(200);

      const exportRes = await fetch(`${base}/api/intelligence/executions/export?format=json&source=tasks`);
      expect(exportRes.status).toBe(200);
      const exportPayload = (await exportRes.json()) as { eventCount: number; content: string };
      expect(exportPayload.eventCount).toBeGreaterThanOrEqual(4);
      const parsed = JSON.parse(exportPayload.content);
      expect(parsed.events.length).toBeGreaterThanOrEqual(4);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
