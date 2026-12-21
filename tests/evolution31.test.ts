import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CodingAgent } from '../server/agent.ts';
import { buildDependencyGraph } from '../server/codeGraph.ts';
import { resolveMemoryTier } from '../server/memoryEngine.ts';
import { detectRoundContradictions } from '../server/orchestrator/contradictions.ts';
import {
  buildAgentExecutionDag,
  MultiAgentMessageBus,
} from '../server/orchestrator/messageBus.ts';
import {
  getAdapterDescriptor,
  listProviderAdapters,
  ProviderRegistry,
} from '../server/providers.ts';
import { StudioStore } from '../server/studioStore.ts';
import { estimateModelCostUsd, UsageTracker } from '../server/usageTracker.ts';
import { WorkspaceManager } from '../server/workspace.ts';

describe('MINATO 3.1 Evolution: Memory BM25, Cost/Scorecards, CodeGraph & Multi-Agent Bus', () => {
  it('supports 3-tier memory resolution, BM25 semantic search, and favorite model toggling', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-31-mem-'));
    try {
      const store = new StudioStore(tmpDir);
      expect(resolveMemoryTier('conversation')).toBe('short_term');
      expect(resolveMemoryTier('project')).toBe('project');
      expect(resolveMemoryTier('global')).toBe('long_term');

      store.addMemory({
        scope: 'short_term',
        scopeId: 'global',
        title: 'Nota temporal CSS',
        content: 'Usar paleta azul en el header del panel',
        tags: ['css', 'ui'],
        pinned: false,
      });
      store.addMemory({
        scope: 'project',
        scopeId: '/proj/api',
        title: 'Autenticación HMAC',
        content: 'Todas las sesiones deben validar token X-Minato-Session y X-Minato-CSRF contra origin allowlist',
        tags: ['security', 'auth', 'csrf'],
        pinned: true,
      });
      store.addMemory({
        scope: 'long_term',
        scopeId: 'global',
        title: 'Política de backups',
        content: 'Cada respaldo genera manifiesto sha256 antes de restaurar',
        tags: ['backup', 'sha256'],
        pinned: false,
      });

      const ranked = store.searchMemory('token session csrf auth');
      expect(ranked.length).toBe(3);
      expect(ranked[0].item.title).toBe('Autenticación HMAC');
      expect(ranked[0].tier).toBe('project');
      expect(ranked[0].matchedTerms).toContain('csrf');

      const ctx = store.buildScopedMemoryContext({
        scopes: ['project', 'long_term', 'short_term'],
        projectPath: '/proj/api',
        query: 'sha256 respaldo',
      });
      expect(ctx).toContain('Política de backups');
      expect(ctx).toContain('Autenticación HMAC');

      const s1 = store.toggleFavoriteModel('Groq::openai/gpt-oss-120b');
      expect(s1.favoriteModels).toContain('Groq::openai/gpt-oss-120b');
      const s2 = store.toggleFavoriteModel('Groq::openai/gpt-oss-120b');
      expect(s2.favoriteModels).not.toContain('Groq::openai/gpt-oss-120b');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('tracks estimated USD cost, availability %, latency, and per-role benchmarks', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-31-usage-'));
    try {
      const freeCost = estimateModelCostUsd('Groq', 'openai/gpt-oss-120b', 5000, 1500);
      expect(freeCost.costBasis).toBe('free_tier');
      expect(freeCost.usd).toBe(0);

      const paidCost = estimateModelCostUsd('OpenAI', 'gpt-6.2-sol', 1_000_000, 500_000);
      expect(paidCost.costBasis).toBe('estimated_usd');
      expect(paidCost.usd).toBeGreaterThan(0);

      const tracker = new UsageTracker(tmpDir);
      tracker.recordUsage({
        agentId: 'agent-developer',
        agentName: 'Programador',
        taskType: 'global_developer',
        providerName: 'OpenAI',
        modelId: 'gpt-6.2-sol',
        estimatedInputTokens: 2000,
        estimatedOutputTokens: 1000,
        latencyMs: 640,
        ok: true,
      });
      tracker.recordUsage({
        agentId: 'agent-auditor',
        agentName: 'Auditor',
        taskType: 'global_auditor',
        providerName: 'OpenAI',
        modelId: 'gpt-6.2-sol',
        estimatedInputTokens: 1000,
        estimatedOutputTokens: 0,
        latencyMs: 320,
        ok: false,
        errorCategory: 'rate_limit',
      });
      tracker.recordOperationalOutcome('developer', 'OpenAI', 'gpt-6.2-sol', true, 640);
      tracker.recordOperationalOutcome('auditor', 'OpenAI', 'gpt-6.2-sol', false, 320, 'rate_limit');

      const registry = new ProviderRegistry();
      const summary = tracker.getSummarySnapshot(registry.listPublic());
      expect(summary.totals.requests).toBe(2);
      expect(summary.totals.estimatedCostUsd).toBeGreaterThan(0);
      expect(summary.totals.avgLatencyMs).toBe(480);
      expect(summary.byRole?.find((r) => r.role === 'developer')?.availabilityPct).toBe(100);
      expect(summary.byRole?.find((r) => r.role === 'auditor')?.availabilityPct).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('builds workspace dependency graph and expands CodingAgent context along import edges', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-31-graph-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'src/authService.ts'),
        "import { signPayload } from './cryptoHelper';\nexport function login() { return signPayload('ok'); }\n"
      );
      fs.writeFileSync(
        path.join(tmpDir, 'src/cryptoHelper.ts'),
        'export function signPayload(v: string) { return v; }\n'
      );
      fs.writeFileSync(
        path.join(tmpDir, 'src/unrelated.ts'),
        'export const unused = 123;\n'
      );

      const wm = new WorkspaceManager(tmpDir);
      wm.authorizeProject(tmpDir);
      const graph = buildDependencyGraph(wm, tmpDir, 50);
      expect(graph.edges).toEqual([
        { from: 'src/authService.ts', to: 'src/cryptoHelper.ts' },
      ]);
      expect(graph.nodes['src/cryptoHelper.ts'].importedBy).toContain('src/authService.ts');

      const agent = new CodingAgent(wm, new ProviderRegistry());
      const relevant = agent.selectRelevantFiles('Revisar authService', 2);
      const selectedPaths = relevant.map((f) => f.path);
      expect(selectedPaths).toContain('src/authService.ts');
      expect(selectedPaths).toContain('src/cryptoHelper.ts');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('coordinates agents via DAG, message bus, stack contradiction detection, and formal adapters', () => {
    const bus = new MultiAgentMessageBus();
    bus.publish({
      runId: 'run-1',
      round: 1,
      fromAgentId: 'agent-architect',
      fromAgentName: 'Arquitecto',
      toAgentId: 'broadcast',
      type: 'plan',
      summary: 'Usar TypeScript estricto y módulos separados.',
      referencedFiles: ['src/App.tsx'],
    });
    const busCtx = bus.buildContextForAgent('run-1', 'agent-developer');
    expect(busCtx).toContain('Arquitecto');
    expect(busCtx).toContain('PLAN');

    const store = new StudioStore(fs.mkdtempSync(path.join(os.tmpdir(), 'minato-31-dag-')));
    const dag = buildAgentExecutionDag(store.listAgents());
    const devStep = dag.find((d) => d.agentId === 'agent-developer');
    const audStep = dag.find((d) => d.agentId === 'agent-auditor');
    expect(devStep?.layer).toBe(1);
    expect(audStep?.layer).toBe(2);
    expect(audStep?.dependsOnAgentIds).toContain('agent-developer');

    const contradictions = detectRoundContradictions([
      {
        agentId: 'a1',
        agentName: 'Arquitecto',
        role: 'architect',
        specialty: 'Arch',
        providerName: 'Groq',
        modelId: 'm1',
        status: 'completed',
        task: 't',
        round: 1,
        progress: 100,
        output: 'Propongo almacenar los datos en SQLite local.',
      },
      {
        agentId: 'a2',
        agentName: 'Programador',
        role: 'developer',
        specialty: 'Dev',
        providerName: 'Groq',
        modelId: 'm1',
        status: 'completed',
        task: 't',
        round: 1,
        progress: 100,
        output: 'Implementaremos la base de datos usando PostgreSQL.',
      },
    ]);
    expect(contradictions.some((c) => c.includes('SQLite vs PostgreSQL'))).toBe(true);

    const adapters = listProviderAdapters();
    expect(adapters.length).toBeGreaterThanOrEqual(4);
    expect(getAdapterDescriptor('auto', 'https://api.anthropic.com/v1/messages').protocol).toBe(
      'anthropic_messages'
    );
  });
});
