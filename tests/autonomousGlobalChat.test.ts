import dns from 'node:dns/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MinatoEngineeringCore } from '../server/engineering/core.ts';
import { UploadAnalyzerStore } from '../server/fileAnalyzer.ts';
import { GlobalOrchestrator, type GlobalChatEvent } from '../server/orchestrator.ts';
import { ProviderRegistry } from '../server/providers.ts';
import { StudioStore } from '../server/studioStore.ts';
import { UsageTracker } from '../server/usageTracker.ts';
import { WorkspaceManager } from '../server/workspace.ts';

function createHarness() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-auto-data-'));
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-auto-ws-'));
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

describe('Autonomous Multi-Agent Chat Global (32+ Agents, Multi-Wave DAG & Mid-Run Adaptation)', () => {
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

  it('activates all 32 specialized catalog agents by default and unlocks untouched legacy defaults', () => {
    const h = createHarness();
    try {
      const agents = h.studioStore.listAgents();
      expect(agents.length).toBeGreaterThanOrEqual(32);
      const enabledCount = agents.filter((a) => a.enabled).length;
      expect(enabledCount).toBe(agents.length);
    } finally {
      h.cleanup();
    }
  });

  it('Scenario A: simple question autonomously selects only 1 optimal agent without multi-agent bloat', async () => {
    const h = createHarness();
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const bodyStr = String(init?.body || '');
      let reply = 'HTTP 401 indica falta o invalidez de autenticación; HTTP 403 indica que el cliente está autenticado pero carece de permisos.';
      if (bodyStr.includes('Devuelve SOLO JSON válido')) {
        reply = JSON.stringify({
          plan: 'Responder consulta directa con un único especialista.',
          tasks: {},
          dependencies: {},
        });
      } else if (bodyStr.includes('MINATO ORQUESTADOR CENTRAL')) {
        reply = 'Síntesis final: HTTP 401 es autenticación requerida/inválida y HTTP 403 es autorización denegada.';
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: reply } }],
          usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      const events: GlobalChatEvent[] = [];
      for await (const ev of h.orchestrator.runStream({
        instruction: '¿Qué diferencia existe entre HTTP 401 y HTTP 403?',
        agentIds: [],
        selectionScope: 'catalog',
        mode: 'rounds',
        coordinationMode: 'auto',
        allowWorkspaceWrite: false,
        maxRounds: 1,
        orchestratorProvider: 'Pollinations',
      })) {
        events.push(ev);
      }
      const done = events.find((e) => e.event === 'run_done');
      expect(done?.event).toBe('run_done');
      if (done?.event === 'run_done') {
        expect(done.run.status).toBe('completed');
        expect(done.run.totalCatalogAgents).toBeGreaterThanOrEqual(32);
        expect(done.run.rounds[0].executions).toHaveLength(1);
        expect(done.run.structuredPlan?.waves).toHaveLength(1);
        expect(done.run.finalSynthesis).toContain('401');
      }
    } finally {
      h.cleanup();
    }
  }, 15_000);

  it('Scenario B: modern 3D web page autonomously selects a focused multi-wave design/frontend/QA team (5–12 agents)', async () => {
    const h = createHarness();
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const bodyStr = String(init?.body || '');
      let reply = 'Propuesta técnica de interfaz web 3D moderna y responsive completada.';
      if (bodyStr.includes('Devuelve SOLO JSON válido')) {
        reply = JSON.stringify({
          plan: 'Coordinar arquitectura, diseño UI/UX, frontend, experiencia creativa y QA.',
          tasks: {},
          dependencies: {},
        });
      } else if (bodyStr.includes('MINATO ORQUESTADOR CENTRAL')) {
        reply = 'Síntesis unificada para landing page 3D moderna.';
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: reply } }],
          usage: { prompt_tokens: 25, completion_tokens: 30, total_tokens: 55 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      const events: GlobalChatEvent[] = [];
      for await (const ev of h.orchestrator.runStream({
        instruction:
          'Diseña y construye una landing page moderna 3D interactiva para un estudio creativo con animaciones, paleta oscura y responsive móvil',
        agentIds: [],
        selectionScope: 'catalog',
        mode: 'rounds',
        coordinationMode: 'auto',
        allowWorkspaceWrite: false,
        maxRounds: 1,
        orchestratorProvider: 'Pollinations',
      })) {
        events.push(ev);
      }
      const done = events.find((e) => e.event === 'run_done');
      expect(done?.event).toBe('run_done');
      if (done?.event === 'run_done') {
        expect(done.run.status).toBe('completed');
        const count = done.run.rounds[0].executions.length;
        expect(count).toBeGreaterThanOrEqual(5);
        expect(count).toBeLessThanOrEqual(12);
        expect(done.run.structuredPlan?.waves.length).toBeGreaterThanOrEqual(2);
        expect(done.run.structuredPlan?.detectedDomains).toContain('frontend');
      }
    } finally {
      h.cleanup();
    }
  }, 15_000);

  it('Scenario C: full-stack app recruits 10+ multi-domain specialists, writes files, and triggers real tools', async () => {
    const h = createHarness();
    fs.writeFileSync(
      path.join(h.wsDir, 'package.json'),
      JSON.stringify({ name: 'fullstack-demo', scripts: { test: 'echo ok' } }, null, 2),
      'utf-8'
    );
    fs.mkdirSync(path.join(h.wsDir, 'server'), { recursive: true });
    fs.writeFileSync(
      path.join(h.wsDir, 'server/db.ts'),
      'export const dbUrl = process.env.DATABASE_URL || "";\n',
      'utf-8'
    );

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const bodyStr = String(init?.body || '');
      let reply = 'Análisis especializado completado sobre módulos y arquitectura.';
      if (bodyStr.includes('Devuelve SOLO JSON válido')) {
        reply = JSON.stringify({
          plan: 'Ejecución full-stack en olas: arquitectura -> DB/backend/API -> frontend -> QA/testing -> AppSec -> docs.',
          tasks: {},
          dependencies: {},
        });
      } else if (bodyStr.includes('Backend Developer') || bodyStr.includes('Full-Stack Developer')) {
        reply = `Endpoint REST implementado.\n\`\`\`minato-actions\n${JSON.stringify({
          folders: ['server'],
          files: [
            {
              path: 'server/api.ts',
              action: 'create',
              content: 'export function healthRoute() { return { ok: true }; }\n',
            },
          ],
        })}\n\`\`\``;
      } else if (bodyStr.includes('MINATO ORQUESTADOR CENTRAL')) {
        reply = 'Síntesis full-stack completada con server/api.ts creado y auditado.';
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: reply } }],
          usage: { prompt_tokens: 30, completion_tokens: 35, total_tokens: 65 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      const events: GlobalChatEvent[] = [];
      for await (const ev of h.orchestrator.runStream({
        instruction:
          'Construye una aplicación full-stack con React, Express REST API, PostgreSQL, autenticación segura y pruebas automatizadas',
        agentIds: [],
        selectionScope: 'catalog',
        mode: 'rounds',
        coordinationMode: 'auto',
        allowWorkspaceWrite: true,
        maxRounds: 1,
        orchestratorProvider: 'Pollinations',
        projectPath: h.wsDir,
      })) {
        events.push(ev);
      }
      const done = events.find((e) => e.event === 'run_done');
      expect(done?.event).toBe('run_done');
      if (done?.event === 'run_done') {
        expect(done.run.status).toBe('completed');
        expect(done.run.rounds[0].executions.length).toBeGreaterThanOrEqual(10);
        expect(done.run.structuredPlan?.waves.length).toBeGreaterThanOrEqual(4);
        expect(done.run.touchedFiles).toContain('server/api.ts');
        expect(h.ws.readFile('server/api.ts', h.wsDir)).toContain('healthRoute');
        expect(events.some((e) => e.event === 'agent_tool')).toBe(true);
        const toolNames = done.run.rounds[0].executions
          .flatMap((ex) => ex.toolLogs || [])
          .map((t) => t.tool);
        expect(toolNames).toContain('workspace_read');
        expect(toolNames).toContain('code_diagnostics');
        expect(toolNames).toContain('security_scan');
      }
    } finally {
      h.cleanup();
    }
  }, 20_000);

  it('Scenario D: mid-run dynamic team adaptation recruits specialists on detected build/security errors and detects stack contradictions', async () => {
    const h = createHarness();
    // Seed a broken file + exposed secret pattern in workspace so real tools detect errors
    fs.mkdirSync(path.join(h.wsDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(h.wsDir, 'src/broken.ts'), 'export const bad = (\n', 'utf-8');
    fs.writeFileSync(
      path.join(h.wsDir, 'src/config.ts'),
      'export const apiSecret = "sk-live-1234567890abcdef1234567890abcdef";\n',
      'utf-8'
    );
    // Start with narrow initial auto-candidates by using a focused prompt that initially omits build_fixer/secrets_auditor,
    // then peer outputs + real diagnostics trigger mid-run adaptation & contradictions
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const bodyStr = String(init?.body || '');
      let reply = 'Revisión técnica completada.';
      if (bodyStr.includes('Devuelve SOLO JSON válido')) {
        reply = JSON.stringify({
          plan: 'Auditar y corregir arquitectura web.',
          tasks: {},
          dependencies: {},
        });
      } else if (bodyStr.includes('Frontend Developer')) {
        reply = 'Propongo implementar la SPA usando React y autenticación JWT stateless.';
      } else if (bodyStr.includes('UI/UX') || bodyStr.includes('Diseñador')) {
        reply = 'Propongo implementar con Vue y cookies de sesión para el panel.';
      } else if (bodyStr.includes('Auditor') || bodyStr.includes('Reviewer')) {
        reply =
          'Detectado syntax error en src/broken.ts (no compila) y posible fuga de api key / secreto hardcodeado en src/config.ts.';
      } else if (bodyStr.includes('MINATO ORQUESTADOR CENTRAL')) {
        reply =
          'Síntesis final arbitrando conflicto React vs Vue y JWT vs cookies, con reparación y auditoría de secretos activadas.';
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: reply } }],
          usage: { prompt_tokens: 25, completion_tokens: 30, total_tokens: 55 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      const events: GlobalChatEvent[] = [];
      for await (const ev of h.orchestrator.runStream({
        instruction:
          'Diseña y construye una landing page interactiva en React con panel visual y revisa su código en el workspace',
        agentIds: [],
        selectionScope: 'catalog',
        mode: 'rounds',
        coordinationMode: 'auto',
        allowWorkspaceWrite: false,
        maxRounds: 1,
        orchestratorProvider: 'Pollinations',
        projectPath: h.wsDir,
      })) {
        events.push(ev);
      }

      const adaptedEvents = events.filter((e) => e.event === 'team_adapted');
      expect(adaptedEvents.length).toBeGreaterThanOrEqual(1);

      const done = events.find((e) => e.event === 'run_done');
      expect(done?.event).toBe('run_done');
      if (done?.event === 'run_done') {
        expect(done.run.status).toBe('completed');
        expect((done.run.teamAdaptations || []).length).toBeGreaterThanOrEqual(1);
        const recruitedIds = (done.run.teamAdaptations || [])
          .filter((a) => a.action === 'recruited')
          .map((a) => a.agentId);
        expect(
          recruitedIds.some((id) =>
            ['agent-build-fixer', 'agent-secrets-auditor', 'agent-appsec-auditor'].includes(id)
          )
        ).toBe(true);
        const busMsgs = h.engineering.bus.listForRun(done.run.id);
        expect(busMsgs.length).toBeGreaterThanOrEqual(3);
      }
    } finally {
      h.cleanup();
    }
  }, 20_000);

  it('Scenario E: dynamically created 33rd custom agent is automatically discovered, selected, and executed without code edits', async () => {
    const h = createHarness();
    const customAgent = h.studioStore.upsertAgent({
      id: 'agent-webgl-shader-33',
      name: 'WebGL Shader & Three.js Optimizer',
      description:
        'Especialista avanzado en shaders GLSL, WebGL2, postprocesado Three.js y optimización de geometría 3D.',
      role: 'developer',
      domain: 'development',
      specialty: 'Three.js, WebGL, shaders GLSL, raymarching y optimización GPU 3D',
      providerName: '',
      modelId: '',
      systemInstructions:
        'Optimiza shaders GLSL, buffers WebGL y escenas Three.js manteniendo 60fps.',
      allowedTools: ['workspace_read', 'code_diagnostics'],
      canWriteFiles: true,
      color: '#f472b6',
      enabled: true,
    });
    expect(h.studioStore.listAgents().length).toBeGreaterThanOrEqual(33);

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const bodyStr = String(init?.body || '');
      let reply = 'Pipeline WebGL / GLSL shader analizado y optimizado.';
      if (bodyStr.includes('Devuelve SOLO JSON válido')) {
        reply = JSON.stringify({
          plan: 'Ejecutar especialista WebGL/Three.js descubierto dinámicamente junto al equipo visual.',
          tasks: {},
          dependencies: {},
        });
      } else if (bodyStr.includes('MINATO ORQUESTADOR CENTRAL')) {
        reply = 'Síntesis final con recomendaciones de shaders GLSL y Three.js.';
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: reply } }],
          usage: { prompt_tokens: 20, completion_tokens: 25, total_tokens: 45 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      const events: GlobalChatEvent[] = [];
      for await (const ev of h.orchestrator.runStream({
        instruction:
          'Optimiza los shaders GLSL, raymarching en WebGL y el renderizado GPU de nuestra escena 3D en Three.js',
        agentIds: [],
        selectionScope: 'catalog',
        mode: 'rounds',
        coordinationMode: 'auto',
        allowWorkspaceWrite: false,
        maxRounds: 1,
        orchestratorProvider: 'Pollinations',
      })) {
        events.push(ev);
      }

      const done = events.find((e) => e.event === 'run_done');
      expect(done?.event).toBe('run_done');
      if (done?.event === 'run_done') {
        expect(done.run.status).toBe('completed');
        const execIds = done.run.rounds[0].executions.map((e) => e.agentId);
        expect(execIds).toContain(customAgent.id);
        const customExec = done.run.rounds[0].executions.find(
          (e) => e.agentId === customAgent.id
        );
        expect(customExec?.status).toBe('completed');
        expect(customExec?.selectionReason).toContain('personalizado');
      }
    } finally {
      h.cleanup();
    }
  }, 15_000);

  it('Scenario F: preserves multi-turn session history across provider switches in the same Global Chat sessionId', async () => {
    const h = createHarness();
    h.providers.upsert('Groq', {
      type: 'openai_compatible',
      url: 'https://api.groq.com/openai/v1',
      enabled: true,
      key: 'gsk_test_continuity_key_1234567890',
      model: 'llama-3.3-70b-versatile',
    });

    const seenSecondTurnUrls: string[] = [];
    const seenSecondTurnPrompts: string[] = [];
    let currentTurn = 1;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const bodyStr = String(init?.body || '');
      let reply = 'OK';

      if (currentTurn === 1) {
        if (bodyStr.includes('Devuelve SOLO JSON válido')) {
          reply = JSON.stringify({
            plan: 'Registrar identificador de prueba en turno 1.',
            tasks: {},
            dependencies: {},
          });
        } else if (bodyStr.includes('MINATO ORQUESTADOR CENTRAL')) {
          reply = 'Identificador registrado correctamente para la sesión: MINATO-CONT-TEST-9421.';
        } else {
          reply = 'Código de continuidad confirmado: MINATO-CONT-TEST-9421.';
        }
      } else {
        seenSecondTurnUrls.push(url);
        seenSecondTurnPrompts.push(bodyStr);
        const hasRecoveredToken = bodyStr.includes('MINATO-CONT-TEST-9421');
        if (bodyStr.includes('Devuelve SOLO JSON válido')) {
          reply = JSON.stringify({
            plan: 'Recuperar identificador previo en turno 2.',
            tasks: {},
            dependencies: {},
          });
        } else if (bodyStr.includes('MINATO ORQUESTADOR CENTRAL')) {
          reply = hasRecoveredToken
            ? 'Síntesis turno 2 (Groq): el identificador previo de la sesión es MINATO-CONT-TEST-9421.'
            : 'No se encontró el identificador previo.';
        } else {
          reply = hasRecoveredToken
            ? 'Recuperado del historial previo: MINATO-CONT-TEST-9421.'
            : 'Sin historial previo.';
        }
      }

      return new Response(
        JSON.stringify({
          choices: [{ message: { content: reply } }],
          usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      const sharedSessionId = 'gsess-continuity-cross-provider';
      const targetAgentId = h.studioStore.listAgents()[0].id;

      let turn1Status = '';
      for await (const ev of h.orchestrator.runStream({
        sessionId: sharedSessionId,
        instruction:
          'Guarda este código de prueba para esta conversación: MINATO-CONT-TEST-9421 y confírmalo.',
        agentIds: [targetAgentId],
        selectionScope: 'selected',
        mode: 'rounds',
        coordinationMode: 'manual',
        allowWorkspaceWrite: false,
        maxRounds: 1,
        orchestratorProvider: 'Pollinations',
        manualOverrides: [{ agentId: targetAgentId, providerName: 'Pollinations' }],
      })) {
        if (ev.event === 'run_done') turn1Status = ev.run.status;
      }
      expect(turn1Status).toBe('completed');

      currentTurn = 2;
      let turn2Synthesis = '';
      let turn2Orchestrator = '';
      for await (const ev of h.orchestrator.runStream({
        sessionId: sharedSessionId,
        instruction:
          '¿Cuál fue exactamente el código de prueba que te pedí recordar en el mensaje anterior?',
        agentIds: [targetAgentId],
        selectionScope: 'selected',
        mode: 'rounds',
        coordinationMode: 'manual',
        allowWorkspaceWrite: false,
        maxRounds: 1,
        orchestratorProvider: 'Groq',
        manualOverrides: [{ agentId: targetAgentId, providerName: 'Groq' }],
      })) {
        if (ev.event === 'run_done') {
          turn2Synthesis = ev.run.finalSynthesis;
          turn2Orchestrator = ev.run.orchestratorProvider;
        }
      }

      expect(turn2Orchestrator).toBe('Groq');
      expect(seenSecondTurnUrls.every((u) => u.includes('api.groq.com'))).toBe(true);
      expect(
        seenSecondTurnPrompts.some((p) => p.includes('HISTORIAL PREVIO DE ESTA SESIÓN DE CHAT GLOBAL'))
      ).toBe(true);
      expect(turn2Synthesis).toContain('MINATO-CONT-TEST-9421');
    } finally {
      h.cleanup();
    }
  }, 15_000);
});
