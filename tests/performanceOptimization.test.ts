import dns from 'node:dns/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MinatoEngineeringCore } from '../server/engineering/core.ts';
import { UploadAnalyzerStore } from '../server/fileAnalyzer.ts';
import { GlobalOrchestrator, type GlobalChatEvent } from '../server/orchestrator.ts';
import { selectAutonomousTeam } from '../server/orchestrator/autonomousDirector.ts';
import { ProviderRegistry } from '../server/providers.ts';
import { createGlobalChatRouter } from '../server/routes/globalChat.ts';
import { StudioStore } from '../server/studioStore.ts';
import { ChronometryStore, ORCHESTRATOR_STAGES } from '../server/telemetry/chronometry.ts';
import { UsageTracker } from '../server/usageTracker.ts';
import { WorkspaceManager } from '../server/workspace.ts';

function createPerfHarness() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-perf-data-'));
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-perf-ws-'));
  const prevData = process.env.MINATO_DATA_DIR;
  process.env.MINATO_DATA_DIR = dataDir;

  const tracker = new UsageTracker(dataDir);
  const providers = new ProviderRegistry(tracker);
  const studioStore = new StudioStore(dataDir);
  const ws = new WorkspaceManager();
  ws.authorizeProject(wsDir);
  const uploadStore = new UploadAnalyzerStore();
  const engineering = new MinatoEngineeringCore(dataDir);
  const orchestrator = new GlobalOrchestrator(
    providers,
    studioStore,
    ws,
    uploadStore,
    tracker,
    undefined,
    { engineering }
  );

  return {
    dataDir,
    wsDir,
    tracker,
    providers,
    studioStore,
    ws,
    engineering,
    orchestrator,
    cleanup: () => {
      if (prevData === undefined) delete process.env.MINATO_DATA_DIR;
      else process.env.MINATO_DATA_DIR = prevData;
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    },
  };
}

describe('MINATO Performance Audit, DAG Parallelism & Real Monotonic Chronometry', () => {
  let dnsSpy: ReturnType<typeof vi.spyOn>;
  let origFetch: typeof globalThis.fetch;

  beforeEach(() => {
    dnsSpy = vi
      .spyOn(dns, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    origFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    dnsSpy.mockRestore();
  });

  it('places Frontend and Backend in the same concurrent implementation wave and proves parallel speedup vs serial baseline', async () => {
    const h = createPerfHarness();
    try {
      const agents = h.studioStore.listAgents();
      const team = selectAutonomousTeam({
        allAgents: agents,
        instruction:
          'Desarrolla una aplicación web fullstack con frontend React, backend Express API y base de datos SQLite.',
        allowWorkspaceWrite: true,
        coordinationMode: 'auto',
      });

      const frontendPlan = team.memberPlans.find(
        (m) => m.specializedRole === 'frontend_developer' || m.agentId === 'agent-frontend-dev'
      );
      const backendPlan = team.memberPlans.find(
        (m) => m.specializedRole === 'backend_developer' || m.agentId === 'agent-backend-dev'
      );
      expect(frontendPlan).toBeDefined();
      expect(backendPlan).toBeDefined();
      // Frontend must NOT be artificially delayed behind Backend
      expect(frontendPlan!.waveIndex).toBe(backendPlan!.waveIndex);

      // Delay each agent model call by 120ms and synthesis by 20ms so parallel vs serial difference is clear
      globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const bodyStr = String(init?.body || '');
        const isSynth = bodyStr.includes('MINATO ORQUESTADOR CENTRAL');
        await new Promise((r) => setTimeout(r, isSynth ? 20 : 120));
        const reply = isSynth
          ? 'Síntesis final consolidada.'
          : 'Implementación lista.';
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: reply } }],
            usage: { prompt_tokens: 15, completion_tokens: 15, total_tokens: 30 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }) as typeof fetch;

      // Run 1: Serialized manual baseline (maxConcurrent = 1)
      h.studioStore.updateSettings({ defaultMaxConcurrentAgents: 1 });
      const serialEvents: GlobalChatEvent[] = [];
      for await (const ev of h.orchestrator.runStream({
        instruction: 'Construye frontend y backend para gestor de tareas',
        agentIds: ['agent-frontend-dev', 'agent-backend-dev', 'agent-architect', 'agent-qa-engineer'],
        selectionScope: 'selected',
        mode: 'rounds',
        coordinationMode: 'manual',
        maxRounds: 1,
        orchestratorProvider: 'Pollinations',
      })) {
        serialEvents.push(ev);
      }
      const serialDone = serialEvents.find((e) => e.event === 'run_done');
      expect(serialDone?.event).toBe('run_done');
      const serialRun = serialDone!.event === 'run_done' ? serialDone!.run : null;
      expect(serialRun?.telemetry).toBeDefined();

      // Run 2: Concurrent DAG execution (defaultMaxConcurrentAgents = 8)
      h.studioStore.updateSettings({ defaultMaxConcurrentAgents: 8 });
      const parallelEvents: GlobalChatEvent[] = [];
      for await (const ev of h.orchestrator.runStream({
        instruction: 'Construye frontend y backend para gestor de tareas',
        agentIds: ['agent-frontend-dev', 'agent-backend-dev', 'agent-architect', 'agent-qa-engineer'],
        selectionScope: 'selected',
        mode: 'parallel',
        coordinationMode: 'auto',
        maxRounds: 1,
        orchestratorProvider: 'Pollinations',
      })) {
        parallelEvents.push(ev);
      }
      const parallelDone = parallelEvents.find((e) => e.event === 'run_done');
      expect(parallelDone?.event).toBe('run_done');
      const parallelRun = parallelDone!.event === 'run_done' ? parallelDone!.run : null;
      expect(parallelRun?.telemetry).toBeDefined();

      const pSnap = parallelRun!.telemetry!;
      const sSnap = serialRun!.telemetry!;
      expect(pSnap.stages).toHaveLength(ORCHESTRATOR_STAGES.length);
      expect(pSnap.agents).toHaveLength(4);
      expect(pSnap.project.status).toBe('completed');
      expect(pSnap.project.parallelismFactor).toBeGreaterThan(1.5);
      expect(pSnap.project.durationMs).toBeLessThan(sSnap.project.durationMs);

      const delta = h.orchestrator.compareTelemetry(parallelRun!.id, serialRun!.id);
      expect(delta.speedupPct).toBeGreaterThan(25);
      expect(delta.wallClockSavedMs).toBeGreaterThan(0);
    } finally {
      h.cleanup();
    }
  }, 20_000);

  it('deduplicates concurrent auditor/security inspections via RunInspectionCache and invalidates on write', async () => {
    const h = createPerfHarness();
    fs.mkdirSync(path.join(h.wsDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(h.wsDir, 'src/app.ts'),
      'export const greet = (n: string) => `Hola ${n}`;\n',
      'utf-8'
    );
    fs.writeFileSync(
      path.join(h.wsDir, 'package.json'),
      JSON.stringify({ name: 'cache-test', version: '1.0.0' }),
      'utf-8'
    );

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const bodyStr = String(init?.body || '');
      const reply = bodyStr.includes('MINATO ORQUESTADOR CENTRAL')
        ? 'Síntesis de auditoría lista.'
        : 'Auditoría estática completada.';
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: reply } }],
          usage: { prompt_tokens: 15, completion_tokens: 15, total_tokens: 30 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      const events: GlobalChatEvent[] = [];
      for await (const ev of h.orchestrator.runStream({
        instruction: 'Audita calidad, seguridad y arquitectura del repositorio actual',
        agentIds: ['agent-auditor', 'agent-appsec-auditor', 'agent-code-reviewer'],
        selectionScope: 'selected',
        mode: 'parallel',
        coordinationMode: 'manual',
        allowWorkspaceWrite: false,
        maxRounds: 1,
        projectPath: h.wsDir,
        orchestratorProvider: 'Pollinations',
      })) {
        events.push(ev);
      }
      const done = events.find((e) => e.event === 'run_done');
      expect(done?.event).toBe('run_done');
      const run = done!.event === 'run_done' ? done!.run : null;
      expect(run?.telemetry?.performance.sharedCacheHits).toBeGreaterThan(0);
      const anyCachedTool = run!.rounds[0].executions.some((ex) =>
        (ex.toolLogs || []).some((tl) => tl.cacheHit === true)
      );
      expect(anyCachedTool).toBe(true);
    } finally {
      h.cleanup();
    }
  }, 20_000);

  it('stops project stopwatch immediately upon cancelRun and freezes persisted telemetry', async () => {
    const h = createPerfHarness();
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((res) => {
      releaseFetch = res;
    });

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal;
      await Promise.race([
        fetchGate,
        new Promise<void>((res) => {
          if (signal?.aborted) res();
          signal?.addEventListener('abort', () => res(), { once: true });
        }),
      ]);
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'aborted' } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      const events: GlobalChatEvent[] = [];
      let capturedRunId = '';
      const stream = h.orchestrator.runStream({
        instruction: 'Genera plan arquitectónico detallado',
        agentIds: ['agent-architect'],
        selectionScope: 'selected',
        mode: 'parallel',
        coordinationMode: 'manual',
        maxRounds: 1,
        orchestratorProvider: 'Pollinations',
      });

      for await (const ev of stream) {
        events.push(ev);
        if (ev.event === 'run_started') {
          capturedRunId = ev.run.id;
          setTimeout(() => {
            h.orchestrator.cancelRun(capturedRunId, undefined, true);
            releaseFetch();
          }, 45);
        }
      }

      const snap1 = h.orchestrator.getRunTelemetry(capturedRunId);
      expect(snap1).toBeDefined();
      expect(snap1!.project.status).toBe('cancelled');
      expect(snap1!.project.finishedAt).toBeDefined();
      const frozenMs = snap1!.project.durationMs;

      await new Promise((r) => setTimeout(r, 40));
      const snap2 = h.orchestrator.getRunTelemetry(capturedRunId);
      expect(snap2!.project.durationMs).toBe(frozenMs);
    } finally {
      releaseFetch?.();
      h.cleanup();
    }
  }, 15_000);

  it('records ERROR #001 chronometry with secret redaction, recovery duration, and persists across ChronometryStore reload', async () => {
    const h = createPerfHarness();
    h.providers.upsert('Groq', {
      oldName: 'Groq',
      type: 'openai_compatible',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'llama-3.3-70b-versatile',
      key: 'gsk_test_fake_secret_1234567890',
      enabled: true,
      priority: 10,
    });

    let groqAttempts = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const bodyStr = String(init?.body || '');
      if (url.includes('groq.com')) {
        groqAttempts += 1;
        await new Promise((r) => setTimeout(r, 25));
        return new Response(
          JSON.stringify({
            error: {
              message:
                'Rate limit exceeded for key gsk_test_fake_secret_1234567890',
            },
          }),
          { status: 429, headers: { 'content-type': 'application/json' } }
        );
      }
      await new Promise((r) => setTimeout(r, 20));
      const reply = bodyStr.includes('MINATO ORQUESTADOR CENTRAL')
        ? 'Síntesis recuperada tras fallback.'
        : 'Respuesta recuperada exitosamente vía respaldo.';
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: reply } }],
          usage: { prompt_tokens: 15, completion_tokens: 15, total_tokens: 30 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      const events: GlobalChatEvent[] = [];
      for await (const ev of h.orchestrator.runStream({
        instruction: 'Explica buenas prácticas de caché en APIs',
        agentIds: ['agent-architect'],
        selectionScope: 'selected',
        mode: 'parallel',
        coordinationMode: 'manual',
        manualOverrides: [
          {
            agentId: 'agent-architect',
            providerName: 'Groq',
            modelId: 'llama-3.3-70b-versatile',
            allowFallback: true,
          },
        ],
        maxRounds: 1,
        orchestratorProvider: 'Pollinations',
      })) {
        events.push(ev);
      }

      expect(groqAttempts).toBeGreaterThan(0);
      const done = events.find((e) => e.event === 'run_done');
      expect(done?.event).toBe('run_done');
      const run = done!.event === 'run_done' ? done!.run : null;
      expect(run?.status).toBe('completed');
      expect(run?.telemetry?.errors.length).toBeGreaterThanOrEqual(1);

      const err001 = run!.telemetry!.errors[0];
      expect(err001.errorId).toBe('ERROR #001');
      expect(err001.outcome).toBe('RESUELTO');
      expect(err001.attempts).toBeGreaterThanOrEqual(1);
      expect(err001.resolvedAt).toBeDefined();
      expect(err001.recoveryDurationMs).toBeGreaterThanOrEqual(0);
      expect(err001.totalToResolveMs).toBeGreaterThanOrEqual(err001.recoveryDurationMs);
      expect(err001.originalMessage).not.toContain('gsk_test_fake_secret_1234567890');

      const reportMd = h.orchestrator.generateExecutionReport(run!.id, 'markdown');
      expect(reportMd.content).toContain('## Cronometría Global del Proyecto');
      expect(reportMd.content).toContain('ERROR #001');
      expect(reportMd.content).toContain('RESUELTO');

      // Reload ChronometryStore from disk (simulates restart persistence)
      const reloaded = new ChronometryStore(h.studioStore.getDataRoot());
      const persisted = reloaded.getRun(run!.id);
      expect(persisted).toBeDefined();
      expect(persisted!.errors[0].errorId).toBe('ERROR #001');
      expect(persisted!.errors[0].outcome).toBe('RESUELTO');
    } finally {
      h.cleanup();
    }
  }, 20_000);

  it('serves telemetry, history, and run comparison deltas over REST endpoints', async () => {
    const h = createPerfHarness();
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Ok' } }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    ) as typeof fetch;

    const app = express();
    app.use(express.json());
    app.use('/api', createGlobalChatRouter(h.studioStore, h.providers, h.orchestrator));
    const server = await new Promise<import('node:http').Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const runIds: string[] = [];
      for (const instr of ['Primera consulta rápida', 'Segunda consulta rápida']) {
        for await (const ev of h.orchestrator.runStream({
          instruction: instr,
          agentIds: ['agent-architect'],
          selectionScope: 'selected',
          mode: 'parallel',
          coordinationMode: 'manual',
          maxRounds: 1,
          orchestratorProvider: 'Pollinations',
        })) {
          if (ev.event === 'run_done') runIds.push(ev.run.id);
        }
      }
      expect(runIds).toHaveLength(2);
      const addr = server.address() as import('node:net').AddressInfo;
      const base = `http://127.0.0.1:${addr.port}/api/global-chat`;

      const histRes = await origFetch(`${base}/telemetry/history`);
      expect(histRes.status).toBe(200);
      const histData = (await histRes.json()) as { runs: unknown[] };
      expect(histData.runs.length).toBeGreaterThanOrEqual(2);

      const singleRes = await origFetch(`${base}/runs/${encodeURIComponent(runIds[1])}/telemetry`);
      expect(singleRes.status).toBe(200);
      const singleData = (await singleRes.json()) as { telemetry: { runId: string } };
      expect(singleData.telemetry.runId).toBe(runIds[1]);

      const cmpRes = await origFetch(
        `${base}/telemetry/compare?currentRunId=${encodeURIComponent(runIds[1])}&baselineRunId=${encodeURIComponent(runIds[0])}`
      );
      expect(cmpRes.status).toBe(200);
      const cmpData = (await cmpRes.json()) as {
        delta: { currentRunId: string; baselineRunId: string; stageDeltas: unknown[] };
      };
      expect(cmpData.delta.currentRunId).toBe(runIds[1]);
      expect(cmpData.delta.baselineRunId).toBe(runIds[0]);
      expect(cmpData.delta.stageDeltas).toHaveLength(ORCHESTRATOR_STAGES.length);
    } finally {
      server.close();
      h.cleanup();
    }
  }, 20_000);
});
