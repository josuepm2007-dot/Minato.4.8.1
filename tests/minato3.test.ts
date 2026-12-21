import dns from 'node:dns/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AgentTools } from '../server/agent.ts';
import { UploadAnalyzerStore } from '../server/fileAnalyzer.ts';
import { GlobalOrchestrator } from '../server/orchestrator.ts';
import { ProviderRegistry } from '../server/providers.ts';
import { SmartModelRouter } from '../server/router.ts';
import { StudioStore } from '../server/studioStore.ts';
import type { AgentProfile } from '../server/types.ts';
import { classifyAiError, UsageTracker } from '../server/usageTracker.ts';
import { WorkspaceManager } from '../server/workspace.ts';

function makeAgent(
  id: string,
  name: string,
  role: AgentProfile['role'],
  overrides: Partial<AgentProfile> = {}
): AgentProfile {
  const now = new Date().toISOString();
  return {
    id,
    name,
    role,
    specialty: `${role} specialty`,
    providerName: '',
    modelId: '',
    systemInstructions: `Act as ${role}`,
    allowedTools: ['workspace_read', 'code_diagnostics'],
    canWriteFiles: role === 'developer',
    color: '#38bdf8',
    enabled: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('MINATO 3.0 — Smart Model Router, UsageTracker, Auto-Recovery & Live Studio', () => {
  let tempDataDir: string;
  let tempProjectDir: string;

  beforeAll(() => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato3-data-'));
    tempProjectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato3-proj-'));
    process.env.MINATO_DATA_DIR = tempDataDir;
  });

  afterAll(() => {
    delete process.env.MINATO_DATA_DIR;
    fs.rmSync(tempDataDir, { recursive: true, force: true });
    fs.rmSync(tempProjectDir, { recursive: true, force: true });
  });

  it('classifies AI error categories and distinguishes real vs estimated usage without fabricating quotas', () => {
    expect(classifyAiError('HTTP 401 invalid_api_key', 401)).toBe('invalid_key');
    expect(classifyAiError('RESOURCE_EXHAUSTED quota limit: 0', 429)).toBe('quota_exhausted');
    expect(classifyAiError('HTTP 429 rate_limit_exceeded TPM', 429)).toBe('rate_limit');
    expect(classifyAiError('Request too large payload too large', 413)).toBe('context_too_large');
    expect(classifyAiError('ECONNREFUSED network failure')).toBe('connection_error');
    expect(classifyAiError('Request timed out after 30s')).toBe('timeout');
    expect(
      classifyAiError('El stream del proveedor dejó de responder durante 22s.')
    ).toBe('timeout');
    expect(classifyAiError('Model is not found', 404)).toBe('model_unavailable');
    expect(classifyAiError('tool use is not supported by this model')).toBe('incompatible_tools');
    expect(classifyAiError('Respuesta vacía del proveedor')).toBe('empty_or_malformed');

    const tracker = new UsageTracker(tempDataDir);

    // Record real reported usage
    tracker.recordUsage({
      runId: 'run-1',
      agentId: 'ag-dev',
      agentName: 'Programador',
      taskType: 'global_chat_agent',
      providerName: 'Groq',
      modelId: 'openai/gpt-oss-120b',
      reportedUsage: { inputTokens: 120, outputTokens: 80, totalTokens: 200 },
      estimatedInputTokens: 100,
      estimatedOutputTokens: 70,
      latencyMs: 420,
      ok: true,
    });

    // Record estimated usage when provider did not return usage metadata
    tracker.recordUsage({
      runId: 'run-1',
      agentId: 'ag-aud',
      agentName: 'Auditor',
      taskType: 'global_chat_agent',
      providerName: 'Pollinations',
      modelId: 'openai-fast',
      estimatedInputTokens: 90,
      estimatedOutputTokens: 60,
      latencyMs: 510,
      ok: true,
    });

    // Confirmed headers vs absent headers
    tracker.recordRateLimitHeaders(
      'Groq',
      new Headers({
        'x-ratelimit-limit-requests': '100',
        'x-ratelimit-remaining-requests': '98',
        'x-ratelimit-limit-tokens': '8000',
        'x-ratelimit-remaining-tokens': '7800',
      })
    );
    tracker.recordRateLimitHeaders('Pollinations', new Headers());

    const summary = tracker.getSummarySnapshot([
      {
        name: 'Groq',
        type: 'openai_compatible',
        url: 'https://api.groq.com/openai/v1/chat/completions',
        model: 'openai/gpt-oss-120b',
        hasKey: true,
        keyPreview: 'gsk_...1234',
        backupKeys: [],
        enabled: true,
        priority: 10,
      },
      {
        name: 'Pollinations',
        type: 'openai_compatible',
        url: 'https://gen.pollinations.ai/v1/chat/completions',
        model: 'openai-fast',
        hasKey: false,
        keyPreview: '',
        backupKeys: [],
        enabled: true,
        priority: 20,
      },
    ]);

    expect(summary.totals.providerReportedTokens).toBe(200);
    expect(summary.totals.estimatedTokens).toBe(150);
    expect(summary.totals.totalTokens).toBe(350);

    const groqRow = summary.byProvider.find((p) => p.providerName === 'Groq');
    expect(groqRow?.quota?.quotaStatus).toBe('confirmed');
    expect(groqRow?.quota?.remainingTokens).toBe(7800);

    const polliRow = summary.byProvider.find((p) => p.providerName === 'Pollinations');
    expect(polliRow?.quota?.quotaStatus).toBe('unavailable');
    expect(polliRow?.quota?.remainingTokens).toBeNull();
  });

  it('SmartModelRouter diversifies providers/models in Auto mode and preserves user overrides in Manual mode', () => {
    const tracker = new UsageTracker(tempDataDir);
    const registry = new ProviderRegistry(tracker);
    registry.upsert('Groq', {
      type: 'openai_compatible',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'openai/gpt-oss-120b',
      key: 'gsk_test_1',
      enabled: true,
      priority: 10,
    });
    registry.upsert('Gemini', {
      type: 'gemini',
      url: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-3.5-flash-lite',
      key: 'AIza_test_1',
      enabled: true,
      priority: 20,
    });

    const router = new SmartModelRouter(registry, tracker);

    const simple = router.analyzeRequestComplexity('Hola, ¿cómo estás?');
    expect(simple.level).toBe('simple');
    expect(simple.recommendedRoles.length).toBeLessThanOrEqual(3);

    const complex = router.analyzeRequestComplexity(
      'Crea e implementa una aplicación web completa con interfaz UI visual, arquitectura modular, pruebas y auditoría de seguridad.',
      { allowWorkspaceWrite: true }
    );
    expect(complex.level).toBe('complex');
    expect(complex.recommendedRoles).toContain('auditor');
    expect(complex.recommendedRoles).toContain('designer');

    const agents = [
      makeAgent('ag-dev', 'Programador', 'developer'),
      makeAgent('ag-des', 'Diseñador', 'designer'),
      makeAgent('ag-aud', 'Auditor', 'auditor'),
    ];

    const autoAssignments = router.assignModelsForRun({
      agents,
      coordinationMode: 'auto',
      instruction: 'Diseña la interfaz UI visual y revisa el código TypeScript',
      estimatedContextChars: 1200,
      hasImages: true,
      freeModeOnly: true,
      allowPaid: false,
      fallbackProvider: 'Groq',
    });

    const distinctProviders = new Set(autoAssignments.map((a) => a.providerName));
    expect(distinctProviders.size).toBeGreaterThanOrEqual(2);
    expect(autoAssignments.some((a) => a.diversityApplied)).toBe(true);

    // Manual mode strictly preserves user selection
    const manualAssignments = router.assignModelsForRun({
      agents,
      coordinationMode: 'manual',
      instruction: 'Usa exactamente mi selección',
      estimatedContextChars: 400,
      freeModeOnly: true,
      allowPaid: false,
      fallbackProvider: 'Pollinations',
      manualOverrides: [
        {
          agentId: 'ag-dev',
          providerName: 'Pollinations',
          modelId: 'openai-fast',
          allowFallback: false,
        },
      ],
    });
    const devManual = manualAssignments.find((a) => a.agentId === 'ag-dev');
    expect(devManual?.mode).toBe('manual');
    expect(devManual?.providerName).toBe('Pollinations');
    expect(devManual?.modelId).toBe('openai-fast');
  });

  it('auto-recovers across candidate providers on rate_limit/invalid_key without infinite loops', async () => {
    const tracker = new UsageTracker(tempDataDir);
    const registry = new ProviderRegistry(tracker);
    registry.upsert('Groq', {
      type: 'openai_compatible',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'openai/gpt-oss-120b',
      key: 'gsk_bad_or_limited',
      enabled: true,
      priority: 10,
    });
    registry.upsert('Pollinations', {
      type: 'openai_compatible',
      url: 'https://gen.pollinations.ai/v1/chat/completions',
      model: 'openai-fast',
      key: '',
      enabled: true,
      priority: 20,
    });

    const dnsSpy = vi
      .spyOn(dns, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('api.groq.com')) {
        return new Response(
          JSON.stringify({ error: { message: 'rate_limit exceeded' } }),
          { status: 429, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Recuperado exitosamente en Pollinations.' } }],
          usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      const result = await registry.ask(
        [{ role: 'user', content: 'Di hola' }],
        'Groq',
        undefined,
        {
          freeModeOnly: true,
          allowProviderFallback: true,
          candidateOrder: [
            { providerName: 'Groq', modelId: 'openai/gpt-oss-120b' },
            { providerName: 'Pollinations', modelId: 'openai-fast' },
          ],
          telemetry: { agentId: 'ag-1', agentName: 'Tester', taskType: 'test' },
        }
      );

      expect(result.provider).toBe('Pollinations');
      expect(result.response).toContain('Recuperado exitosamente');
      expect(result.usage?.totalTokens).toBe(55);
      expect(result.usage?.source).toBe('provider_reported');
      const snap = tracker.getSummarySnapshot(registry.listPublic());
      const groqStat = snap.byProvider.find((p) => p.providerName === 'Groq');
      expect(groqStat?.errors).toBeGreaterThanOrEqual(1);
      expect(groqStat?.recentErrors.some((e) => e.category === 'rate_limit')).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
      dnsSpy.mockRestore();
    }
  }, 15_000);

  it('WorkspaceManager folder/rename/delete/search and AgentTools static diagnostics work cleanly', async () => {
    const ws = new WorkspaceManager();
    ws.authorizeProject(tempProjectDir);

    ws.createFolder('src/components', true, tempProjectDir);
    ws.createFile(
      'src/components/Broken.ts',
      'export const x: number = ; // syntax error\n',
      true,
      tempProjectDir,
      { agentId: 'ag-dev', agentName: 'Programador' }
    );
    ws.createFile(
      'src/app.ts',
      'export const apiKey = "gsk_1234567890123456789012345";\n',
      true,
      tempProjectDir,
      { agentId: 'ag-dev', agentName: 'Programador' }
    );

    const matches = ws.searchInProject('apiKey', tempProjectDir);
    expect(matches.length).toBe(1);
    expect(matches[0].path).toBe('src/app.ts');

    const tools = new AgentTools(tempProjectDir);
    const diag = await tools.analyzeCode(ws);
    expect(diag.issues.length).toBeGreaterThanOrEqual(2);
    expect(diag.issues.some((i) => i.file.includes('Broken.ts'))).toBe(true);
    expect(diag.issues.some((i) => i.message.toLowerCase().includes('api key'))).toBe(true);

    // Rename & delete with pre-delete backup
    ws.renameEntry('src/components/Broken.ts', 'src/components/Old.ts', true, undefined, tempProjectDir);
    expect(ws.listFiles('', tempProjectDir).some((f) => f.path === 'src/components/Old.ts')).toBe(true);

    const delRes = ws.deleteEntry('src/components/Old.ts', true, undefined, tempProjectDir);
    expect(delRes.backup).toBeTruthy();
    expect(ws.listFiles('', tempProjectDir).some((f) => f.path === 'src/components/Old.ts')).toBe(false);
  });

  it('GlobalOrchestrator runs real Auditor diagnostics and authorized minato-actions file writes', async () => {
    const studioData = fs.mkdtempSync(path.join(os.tmpdir(), 'minato3-studio-'));
    const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato3-orch-ws-'));
    const prevData = process.env.MINATO_DATA_DIR;
    process.env.MINATO_DATA_DIR = studioData;

    const dnsSpy = vi
      .spyOn(dns, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const bodyStr = String(init?.body || '');
      let reply = 'Análisis completado.';
      if (bodyStr.includes('Devuelve SOLO JSON válido')) {
        reply = JSON.stringify({
          plan: 'Plan coordinado en oleadas',
          tasks: {
            'agent-developer': 'Crear web/index.html',
            'agent-auditor': 'Auditar proyecto',
          },
          dependencies: {
            'agent-auditor': ['agent-developer'],
          },
        });
      } else if (bodyStr.includes('rol: developer')) {
        reply = `He creado el archivo principal.\n\`\`\`minato-actions\n${JSON.stringify({
          folders: ['web'],
          files: [
            {
              path: 'web/index.html',
              action: 'create',
              content: '<!doctype html><html><body><h1>Hola Minato</h1></body></html>',
            },
          ],
        })}\n\`\`\``;
      } else if (bodyStr.includes('rol: auditor')) {
        reply = 'Auditoría real completada sobre los archivos verificados.';
      } else if (bodyStr.includes('MINATO ORQUESTADOR CENTRAL')) {
        reply = 'Síntesis final: web/index.html creado y verificado por el Auditor.';
      }

      return new Response(
        JSON.stringify({
          choices: [{ message: { content: reply } }],
          usage: { prompt_tokens: 30, completion_tokens: 25, total_tokens: 55 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      const tracker = new UsageTracker(studioData);
      const providers = new ProviderRegistry(tracker);
      const studioStore = new StudioStore(studioData);
      const ws = new WorkspaceManager();
      ws.authorizeProject(wsDir);
      const uploadStore = new UploadAnalyzerStore();
      const orchestrator = new GlobalOrchestrator(
        providers,
        studioStore,
        ws,
        uploadStore,
        tracker
      );

      const events: string[] = [];
      let finalRun: Awaited<ReturnType<GlobalOrchestrator['getActiveRun']>> | undefined;

      for await (const ev of orchestrator.runStream({
        instruction: 'Construye una página HTML en web/index.html y audítala.',
        agentIds: ['agent-developer', 'agent-auditor'],
        mode: 'parallel',
        coordinationMode: 'auto',
        allowWorkspaceWrite: true,
        maxRounds: 1,
        orchestratorProvider: 'Pollinations',
        projectPath: wsDir,
      })) {
        events.push(ev.event);
        if (ev.event === 'run_done') {
          finalRun = ev.run;
        }
      }

      expect(events).toContain('routing_assignments');
      expect(events).toContain('agent_tool');
      expect(events).toContain('run_done');
      expect(finalRun?.status).toBe('completed');
      expect(finalRun?.touchedFiles).toContain('web/index.html');
      expect(ws.readFile('web/index.html', wsDir)).toContain('Hola Minato');
      // Auditor should have executed real code_diagnostics tool log
      const audExec = finalRun?.rounds[0]?.executions.find(
        (e) => e.agentId === 'agent-auditor'
      );
      expect(
        audExec?.toolLogs?.some((tl) => tl.tool === 'code_diagnostics')
      ).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
      dnsSpy.mockRestore();
      if (prevData === undefined) delete process.env.MINATO_DATA_DIR;
      else process.env.MINATO_DATA_DIR = prevData;
      fs.rmSync(studioData, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  }, 15_000);

  it('rejects Pollinations HTTP-200 insufficient-balance text as quota_exhausted and filters non-chat Pollinations models', async () => {
    expect(
      classifyAiError(
        'Saldo de Pollinations insuficiente para este modelo (that is more than your balance)'
      )
    ).toBe('quota_exhausted');
    expect(
      classifyAiError('400 Bad Request: The requested model is not available', 400)
    ).toBe('model_unavailable');

    const tracker = new UsageTracker(tempDataDir);
    const registry = new ProviderRegistry(tracker);
    registry.upsert('Pollinations', {
      type: 'openai_compatible',
      url: 'https://gen.pollinations.ai/v1/chat/completions',
      model: 'premium-pollen-model',
      key: '',
      enabled: true,
      priority: 10,
    });
    registry.upsert('Groq', {
      type: 'openai_compatible',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'openai/gpt-oss-120b',
      key: 'gsk_backup_test',
      enabled: true,
      priority: 20,
    });

    const dnsSpy = vi
      .spyOn(dns, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('gen.pollinations.ai/v1/models')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'openai', output_modalities: ['text'] },
              { id: 'openai-fast', output_modalities: ['text'] },
              { id: 'flux', output_modalities: ['image'] },
              { id: 'gratisfy-broken', output_modalities: ['text'] },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('gen.pollinations.ai')) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    'This request needs about $0.3688 available. That is more than your balance. [Complete a Quest](https://enter.pollinations.ai/quests) or [top up](https://enter.pollinations.ai/top-up).',
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Fallback correcto en Groq.' } }],
          usage: { prompt_tokens: 15, completion_tokens: 10, total_tokens: 25 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      const models = await registry.listAvailableModels('Pollinations', {
        type: 'openai_compatible',
        url: 'https://gen.pollinations.ai/v1/chat/completions',
      });
      expect(models).toEqual(['openai', 'openai-fast']);

      await expect(
        registry.testConnection('Pollinations', {
          type: 'openai_compatible',
          url: 'https://gen.pollinations.ai/v1/chat/completions',
          model: 'premium-pollen-model',
        })
      ).rejects.toThrow(/Saldo de Pollinations insuficiente/i);

      const res = await registry.ask(
        [{ role: 'user', content: 'Prueba fallback' }],
        'Pollinations',
        undefined,
        {
          freeModeOnly: true,
          allowProviderFallback: true,
          candidateOrder: [
            { providerName: 'Pollinations', modelId: 'premium-pollen-model' },
            { providerName: 'Groq', modelId: 'openai/gpt-oss-120b' },
          ],
        }
      );
      expect(res.provider).toBe('Groq');
      expect(res.response).toContain('Fallback correcto en Groq');
    } finally {
      globalThis.fetch = origFetch;
      dnsSpy.mockRestore();
    }
  }, 15_000);

  it('extracts multi-block minato-actions and markdown codeblocks, and exposes nested HTML in Live Studio preview', async () => {
    const { extractMinatoActions } = await import('../server/orchestrator.ts');
    const { createLivePreviewMiddleware, createLiveStudioRouter } = await import(
      '../server/routes/liveStudio.ts'
    );

    const mdOutput = `Aquí tienes la página web:

### \`cafe-aurora/index.html\`
\`\`\`html
<!doctype html><html><head><link rel="stylesheet" href="./styles.css"></head><body><h1>Café Aurora</h1></body></html>
\`\`\`

\`\`\`css cafe-aurora/styles.css
body { color: #222; }
\`\`\`

\`\`\`js
// cafe-aurora/app.js
console.log('ready');
\`\`\`
`;
    const extracted = extractMinatoActions(mdOutput, true);
    expect(extracted?.files.map((f) => f.path)).toEqual([
      'cafe-aurora/index.html',
      'cafe-aurora/styles.css',
      'cafe-aurora/app.js',
    ]);

    const multiJson = `
\`\`\`minato-actions
{ "folders": ["cafe-aurora"], "files": [{ "path": "cafe-aurora/index.html", "action": "create", "content": "<h1>1</h1>" }], }
\`\`\`
\`\`\`minato-actions
{ "files": [{ "path": "cafe-aurora/app.js", "action": "create", "content": "console.log(1);" }] }
\`\`\`
`;
    const merged = extractMinatoActions(multiJson, true);
    expect(merged?.folders).toEqual(['cafe-aurora']);
    expect(merged?.files.map((f) => f.path)).toEqual([
      'cafe-aurora/index.html',
      'cafe-aurora/app.js',
    ]);

    const express = (await import('express')).default;
    const http = await import('node:http');
    const ws = new WorkspaceManager();
    const previewDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato3-live-prev-'));
    ws.authorizeProject(previewDir);
    ws.createFile(
      'cafe-aurora/index.html',
      '<html><head><title>Aurora</title></head><body><h1>Aurora</h1></body></html>',
      true,
      previewDir
    );
    ws.createFile('cafe-aurora/styles.css', 'body { background: #fff; }', true, previewDir);

    const app = express();
    app.use('/api/live-studio', createLiveStudioRouter(ws));
    app.use('/live-preview', createLivePreviewMiddleware(ws));
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const stateRes = await fetch(`http://127.0.0.1:${port}/api/live-studio/state`);
      const state = (await stateRes.json()) as {
        hasIndexHtml: boolean;
        previewEntry: string;
        htmlEntries: string[];
      };
      expect(state.hasIndexHtml).toBe(true);
      expect(state.previewEntry).toBe('cafe-aurora/index.html');
      expect(state.htmlEntries).toContain('cafe-aurora/index.html');

      const blockedRes = await fetch(`http://127.0.0.1:${port}/live-preview/`);
      expect(blockedRes.status).toBe(401);

      const tokenRes = await fetch(
        `http://127.0.0.1:${port}/api/live-studio/preview-token`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        }
      );
      expect(tokenRes.status).toBe(200);
      const tokenPayload = (await tokenRes.json()) as {
        previewToken: string;
        previewUrl: string;
      };
      expect(tokenPayload.previewToken).toBeTruthy();

      const htmlRes = await fetch(`http://127.0.0.1:${port}${tokenPayload.previewUrl}`);
      expect(htmlRes.status).toBe(200);
      const htmlText = await htmlRes.text();
      expect(htmlText).toContain(
        `<base href="/live-preview/p/${encodeURIComponent(tokenPayload.previewToken)}/cafe-aurora/" />`
      );
      expect(htmlText).toContain('<h1>Aurora</h1>');

      const cssRes = await fetch(
        `http://127.0.0.1:${port}/live-preview/p/${encodeURIComponent(tokenPayload.previewToken)}/cafe-aurora/styles.css`
      );
      expect(cssRes.status).toBe(200);
      expect(await cssRes.text()).toContain('background: #fff');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(previewDir, { recursive: true, force: true });
    }
  });

  it('rotates Groq model_not_found automatically and deprioritizes keyless Pollinations when keyed providers exist', async () => {
    const tracker = new UsageTracker(tempDataDir);
    const registry = new ProviderRegistry(tracker);
    registry.upsert('Groq', {
      type: 'openai_compatible',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'llama-3.3-70b-versatile',
      key: 'gsk_test_rotate',
      enabled: true,
      priority: 10,
    });
    registry.upsert('Pollinations', {
      type: 'openai_compatible',
      url: 'https://gen.pollinations.ai/v1/chat/completions',
      model: 'openai',
      key: '',
      enabled: true,
      priority: 20,
    });

    const router = new SmartModelRouter(registry, tracker);
    const agents = [
      makeAgent('ag-doc', 'Documentador', 'documenter'),
      makeAgent('ag-cre', 'Creativo', 'creative'),
    ];
    const assignments = router.assignModelsForRun({
      agents,
      coordinationMode: 'auto',
      instruction: 'Documenta la arquitectura del proyecto',
      estimatedContextChars: 800,
      freeModeOnly: true,
      allowPaid: false,
      fallbackProvider: 'Groq',
    });
    expect(assignments.every((a) => a.providerName === 'Groq')).toBe(true);
    expect(assignments.every((a) => a.modelId !== 'llama-3.3-70b-versatile')).toBe(
      true
    );

    const dnsSpy = vi
      .spyOn(dns, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || '{}')) as { model?: string };
      if (body.model === 'llama-3.3-70b-versatile') {
        return new Response(
          JSON.stringify({
            error: {
              message:
                'The model `llama-3.3-70b-versatile` does not exist or you do not have access to it.',
              type: 'invalid_request_error',
              code: 'model_not_found',
            },
          }),
          { status: 404, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Respuesta recuperada en gpt-oss-120b.' } }],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      const res = await registry.ask(
        [{ role: 'user', content: 'Hola' }],
        'Groq',
        undefined,
        {
          freeModeOnly: true,
          allowProviderFallback: false,
        }
      );
      expect(res.provider).toBe('Groq');
      expect(res.model).toBe('openai/gpt-oss-120b');
      expect(res.response).toContain('Respuesta recuperada');
    } finally {
      globalThis.fetch = origFetch;
      dnsSpy.mockRestore();
    }
  }, 15_000);

  it('extracts unnamed web blocks, applies read-only Global Chat runs to workspace, and scopes Live Preview CSP to request origin', async () => {
    const { extractMinatoActions } = await import('../server/orchestrator.ts');

    const unnamedWeb = `Aquí tienes la aplicación:\n\n\`\`\`html\n<!DOCTYPE html><html><head><link rel="stylesheet" href="app.css"></head><body><h1>Hola</h1><script src="main.js"></script></body></html>\n\`\`\`\n\n\`\`\`css\nbody { margin: 0; background: #0f172a; }\n\`\`\`\n\n\`\`\`javascript\nconsole.log('app ready');\n\`\`\`\n`;
    const extracted = extractMinatoActions(unnamedWeb, true);
    expect(extracted?.files.map((f) => f.path)).toEqual([
      'index.html',
      'app.css',
      'main.js',
    ]);

    const studioData = fs.mkdtempSync(path.join(os.tmpdir(), 'minato3-apply-studio-'));
    const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato3-apply-ws-'));
    const prevData = process.env.MINATO_DATA_DIR;
    process.env.MINATO_DATA_DIR = studioData;

    try {
      const tracker = new UsageTracker(studioData);
      const providers = new ProviderRegistry(tracker);
      const studioStore = new StudioStore(studioData);
      const ws = new WorkspaceManager();
      ws.authorizeProject(wsDir);
      const orchestrator = new GlobalOrchestrator(
        providers,
        studioStore,
        ws,
        new UploadAnalyzerStore(),
        tracker
      );

      studioStore.upsertGlobalSession({
        id: 'sess-apply-test',
        title: 'Test Apply',
        projectPath: wsDir,
        runs: [
          {
            id: 'run-readonly-1',
            sessionId: 'sess-apply-test',
            instruction: 'Crea web app',
            mode: 'parallel',
            coordinationMode: 'auto',
            allowWorkspaceWrite: false,
            maxRounds: 1,
            freeModeOnly: true,
            orchestratorProvider: 'Groq',
            orchestratorModel: 'openai/gpt-oss-120b',
            status: 'completed',
            createdAt: new Date().toISOString(),
            finalSynthesis: 'Propuesta lista.',
            liveNotes: [],
            touchedFiles: [],
            rounds: [
              {
                roundNumber: 1,
                orchestratorPlan: 'Plan',
                contradictions: [],
                synthesis: '',
                executions: [
                  {
                    agentId: 'agent-developer',
                    agentName: 'Programador',
                    role: 'developer',
                    specialty: 'Frontend',
                    providerName: 'Groq',
                    modelId: 'openai/gpt-oss-120b',
                    status: 'completed',
                    task: 'Implementar',
                    round: 1,
                    progress: 100,
                    output: `### 📄 \`index.html\`\n\`\`\`html\n<!DOCTYPE html><html><head><link rel="stylesheet" href="styles.css"></head><body><h1>ROI Calc</h1><script src="app.js"></script></body></html>\n\`\`\`\n---\n### 📄 \`styles.css\`\n\`\`\`css\nbody { color: #fff; }\n\`\`\`\n---\n### 📄 \`app.js\`\n\`\`\`js\nconsole.log('calc');\n\`\`\`\n`,
                  },
                ],
              },
            ],
          },
        ],
      });

      const applied = orchestrator.applyRunCodeToWorkspace({
        sessionId: 'sess-apply-test',
        runId: 'run-readonly-1',
        projectPath: wsDir,
      });
      expect(applied.appliedFiles).toEqual(['index.html', 'styles.css', 'app.js']);
      expect(ws.readFile('index.html', wsDir)).toContain('ROI Calc');
      expect(ws.readFile('app.js', wsDir)).toContain("console.log('calc')");

      const express = (await import('express')).default;
      const http = await import('node:http');
      const { createLivePreviewMiddleware, createLiveStudioRouter } = await import(
        '../server/routes/liveStudio.ts'
      );
      const app = express();
      app.use('/api/live-studio', createLiveStudioRouter(ws));
      app.use('/live-preview', createLivePreviewMiddleware(ws));
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;

      try {
        const tokenRes = await fetch(
          `http://127.0.0.1:${port}/api/live-studio/preview-token`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          }
        );
        const tokenData = (await tokenRes.json()) as { previewUrl: string };
        const htmlRes = await fetch(`http://127.0.0.1:${port}${tokenData.previewUrl}`);
        const csp = htmlRes.headers.get('content-security-policy') || '';
        expect(csp).toContain(`http://127.0.0.1:${port}/live-preview/`);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      if (prevData === undefined) delete process.env.MINATO_DATA_DIR;
      else process.env.MINATO_DATA_DIR = prevData;
      fs.rmSync(studioData, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('classifies Pollinations 402 FREE_LIMIT as rate_limit and parses retry-after cooldown TTL', () => {
    const reason =
      'Límite público temporal de Pollinations alcanzado (1 respuesta cada 45s sin API Key). Retry after 45s.';
    expect(classifyAiError(reason, 402)).toBe('rate_limit');

    const trackerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-polli-tracker-'));
    try {
      const tracker = new UsageTracker(trackerDir);
      tracker.markCooldown(
        'Pollinations',
        'openai-fast',
        'rate_limit',
        '{"code":"FREE_LIMIT","message":"Free limit reached. Retry after 42s"}'
      );
      const entry = tracker.getCooldown('Pollinations', 'openai-fast');
      expect(entry).toBeDefined();
      const remaining = (entry?.until ?? 0) - Date.now();
      expect(remaining).toBeGreaterThanOrEqual(40_000);
      expect(remaining).toBeLessThanOrEqual(50_000);
    } finally {
      fs.rmSync(trackerDir, { recursive: true, force: true });
    }
  });

  it('falls back from gen.pollinations.ai to text.pollinations.ai/openai without stream_options when keyless returns 401/400', async () => {
    const trackerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-polli-reg-'));
    const origFetch = globalThis.fetch;
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      calls.push({ url, body });

      if (url.includes('gen.pollinations.ai')) {
        return new Response(
          JSON.stringify({
            success: false,
            error: { message: 'A valid API key is required' },
          }),
          { status: 401, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('text.pollinations.ai/openai')) {
        return new Response(
          'data: {"choices":[{"delta":{"content":"POLLINATIONS_OK"}}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } }
        );
      }

      return origFetch(input, init);
    }) as typeof fetch;

    try {
      const tracker = new UsageTracker(trackerDir);
      const registry = new ProviderRegistry(tracker);
      let fullResponse = '';
      for await (const ev of registry.askStream(
        [{ role: 'user', content: 'Responde solo POLLINATIONS_OK' }],
        'Pollinations'
      )) {
        if (ev.event === 'done' && ev.response) fullResponse = ev.response;
      }

      expect(fullResponse).toBe('POLLINATIONS_OK');
      expect(calls.length).toBe(2);
      expect(calls[0].url).toContain('gen.pollinations.ai');
      expect(calls[1].url).toBe('https://text.pollinations.ai/openai');
      expect(calls[1].body.model).toBe('openai');
      expect(calls[1].body.stream_options).toBeUndefined();
    } finally {
      globalThis.fetch = origFetch;
      fs.rmSync(trackerDir, { recursive: true, force: true });
    }
  });
});

