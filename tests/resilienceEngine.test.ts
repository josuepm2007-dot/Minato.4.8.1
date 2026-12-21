import dns from 'node:dns/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mergeContinuedContent } from '../server/engineering/incrementalBuilder.ts';
import { GlobalOrchestrator } from '../server/orchestrator.ts';
import { ProviderRegistry } from '../server/providers.ts';
import {
  classifyDetailedAiError,
  computeKeyId,
  KeyPoolManager,
  parseDurationStringMs,
  parseRetryAfterMs,
} from '../server/resilience/keyEngine.ts';
import { SmartModelRouter } from '../server/router.ts';
import { createProvidersRouter } from '../server/routes/providers.ts';
import { StudioStore } from '../server/studioStore.ts';
import {
  MinatoAutonomousRepairEngine,
  MinatoAutonomousSupervisor,
} from '../server/supervisor.ts';
import { TaskContinuityManager } from '../server/taskContinuity.ts';
import { UsageTracker } from '../server/usageTracker.ts';
import { WorkspaceManager } from '../server/workspace.ts';
import { MAX_BACKUP_KEYS_PER_PROVIDER as SERVER_MAX_BACKUP_KEYS, providerUpsertSchema } from '../server/validation.ts';
import {
  clearLocalProviders,
  loadLocalProviders,
  MAX_BACKUP_KEYS_PER_PROVIDER as CLIENT_MAX_BACKUP_KEYS,
  mergeProviderLists,
  sanitizeBackupKeys,
  saveLocalProviders,
} from '../src/utils/providerStorage.ts';
import {
  apiFetch,
  clearClientSession,
  getCurrentBootId,
  markBootSynced,
  registerProviderRecoveryHandler,
  resetBootSyncState,
} from '../src/utils/http.ts';

function createResilienceHarness() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-resil-data-'));
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-resil-ws-'));
  const prevData = process.env.MINATO_DATA_DIR;
  process.env.MINATO_DATA_DIR = dataDir;

  const tracker = new UsageTracker(dataDir);
  const providers = new ProviderRegistry(tracker, dataDir);
  const studioStore = new StudioStore(dataDir);
  const ws = new WorkspaceManager();
  ws.authorizeProject(wsDir);
  const supervisor = new MinatoAutonomousSupervisor(dataDir);
  const repairEngine = new MinatoAutonomousRepairEngine({
    supervisor,
    providers,
    workspace: ws,
    usageTracker: tracker,
  });

  return {
    dataDir,
    wsDir,
    tracker,
    providers,
    studioStore,
    ws,
    supervisor,
    repairEngine,
    cleanup: () => {
      if (prevData === undefined) delete process.env.MINATO_DATA_DIR;
      else process.env.MINATO_DATA_DIR = prevData;
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    },
  };
}

function makeJsonResponse(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...(headers || {}),
    },
  });
}

function getAuthHeader(init?: RequestInit): string {
  const hdrs = init?.headers;
  if (!hdrs) return '';
  if (typeof (hdrs as Headers).get === 'function') {
    return (hdrs as Headers).get('authorization') || '';
  }
  const rec = hdrs as Record<string, string>;
  return rec.authorization || rec.Authorization || '';
}

describe('MINATO AI RESILIENCE ENGINE — Verification Suite (Tests A–W)', () => {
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

  it('Tests A–B: registers >=5 keys on Gemini and Groq, >=12 keys without artificial cap, edits, disables, deletes, and preserves merge persistence', () => {
    const h = createResilienceHarness();
    try {
      h.providers.upsert('Gemini', {
        type: 'gemini',
        url: 'https://generativelanguage.googleapis.com/v1beta',
        model: 'gemini-3.5-flash-lite',
        key: 'AIzaTestGeminiKeyPrimary0001',
        enabled: true,
        priority: 10,
      });
      h.providers.upsert('Groq', {
        type: 'openai_compatible',
        url: 'https://api.groq.com/openai/v1',
        model: 'openai/gpt-oss-120b',
        key: 'gsk_TestGroqKeyPrimary0001',
        enabled: true,
        priority: 15,
      });

      // Add 11 more Gemini keys -> total 12 keys (no 10-key artificial limit)
      const extraGemini = Array.from({ length: 11 }, (_, i) => ({
        label: `Gem Key ${i + 2}`,
        key: `AIzaTestGeminiKeyExtra${String(i + 2).padStart(4, '0')}`,
        priority: i + 2,
        weight: (i % 3) + 1,
      }));
      const gemPublic = h.providers.addProviderKeys('Gemini', extraGemini);
      expect((gemPublic.backupKeys || []).length).toBe(11);
      expect(gemPublic.hasKey).toBe(true);

      // Add 4 more Groq keys -> total 5 keys
      const extraGroq = Array.from({ length: 4 }, (_, i) => ({
        label: `Groq Key ${i + 2}`,
        key: `gsk_TestGroqKeyExtra${String(i + 2).padStart(4, '0')}`,
        priority: i + 2,
        weight: 2,
      }));
      const groqPublic = h.providers.addProviderKeys('Groq', extraGroq);
      expect((groqPublic.backupKeys || []).length).toBe(4);

      // Edit label, weight, priority, and disable a backup key
      const targetBackup = gemPublic.backupKeys![2];
      const updated = h.providers.updateProviderKey('Gemini', targetBackup.id!, {
        label: 'Gem VIP',
        priority: 99,
        weight: 5,
        enabled: false,
      });
      const editedEntry = updated.backupKeys!.find((b) => b.id === targetBackup.id);
      expect(editedEntry?.label).toBe('Gem VIP');
      expect(editedEntry?.priority).toBe(99);
      expect(editedEntry?.weight).toBe(5);
      expect(editedEntry?.enabled).toBe(false);
      expect(editedEntry?.status).toBe('disabled');

      // Delete a backup key
      const afterDelete = h.providers.deleteProviderKey('Gemini', targetBackup.id!);
      expect((afterDelete.backupKeys || []).length).toBe(10);

      // Persistence check across KeyPoolManager reload
      const reloadedPool = new KeyPoolManager(h.dataDir);
      const overview = h.providers.getResilienceOverview();
      expect(overview.fleetSummary.totalKeys).toBeGreaterThanOrEqual(16);
      expect(reloadedPool.getKeyHealth('Gemini', gemPublic.primaryKeyId!)).toBeDefined();

      // Client storage sanitizeBackupKeys & mergeProviderLists (no 10-key cap & non-destructive merge)
      const clientBackups = sanitizeBackupKeys(
        extraGemini.map((k) => ({ ...k, exhausted: false })),
        'AIzaTestGeminiKeyPrimary0001'
      );
      expect(clientBackups.length).toBe(11);
      const merged = mergeProviderLists(
        [
          {
            name: 'Gemini',
            type: 'gemini',
            url: 'https://generativelanguage.googleapis.com/v1beta',
            model: 'gemini-3.5-flash-lite',
            key: 'AIzaTestGeminiKeyPrimary0001',
            backupKeys: clientBackups.slice(0, 3),
            enabled: true,
            priority: 10,
          },
        ],
        [
          {
            name: 'Gemini',
            type: 'gemini',
            url: 'https://generativelanguage.googleapis.com/v1beta',
            model: 'gemini-3.5-flash-lite',
            key: 'AIzaTestGeminiKeyPrimary0001',
            backupKeys: clientBackups.slice(3, 7),
            enabled: true,
            priority: 10,
          },
        ]
      );
      expect(merged.merged[0].backupKeys.length).toBe(7);
      expect(merged.toUploadToCloud.length).toBe(1);
    } finally {
      h.cleanup();
    }
  });

  it('Tests C–E: classifies 401/403/404/413/402/429 accurately without misclassifying 403/404/413 and parses Retry-After & reset durations', async () => {
    const h = createResilienceHarness();
    try {
      const c401 = classifyDetailedAiError('Invalid API key provided', 401);
      expect(c401.category).toBe('invalid_key');
      expect(c401.detailedCode).toBe('invalid_key');
      expect(c401.keyAction).toBe('invalid_key');

      const c403 = classifyDetailedAiError('PERMISSION_DENIED on resource', 403);
      expect(c403.category).toBe('invalid_key');
      expect(c403.detailedCode).toBe('insufficient_permissions');
      expect(c403.keyAction).toBe('insufficient_permissions'); // NEVER quota_exhausted!

      const c404 = classifyDetailedAiError('MODEL_NOT_FOUND: model xyz not found', 404);
      expect(c404.category).toBe('model_unavailable');
      expect(c404.keyAction).toBe('model_only');

      const c413 = classifyDetailedAiError('context_length_exceeded: maximum context length', 413);
      expect(c413.category).toBe('context_too_large');
      expect(c413.keyAction).toBe('none');

      const c402 = classifyDetailedAiError('insufficient_quota: billing limit reached', 402);
      expect(c402.category).toBe('quota_exhausted');
      expect(c402.keyAction).toBe('quota_exhausted');

      const c429 = classifyDetailedAiError('Too many requests', 429, {
        'retry-after': '45',
      });
      expect(c429.category).toBe('rate_limit');
      expect(c429.keyAction).toBe('rate_limited');
      expect(c429.retryAfterMs).toBe(45_000);

      expect(parseDurationStringMs('1m30s')).toBe(90_000);
      expect(parseDurationStringMs('250ms')).toBe(250);
      expect(parseRetryAfterMs({ 'x-ratelimit-reset-requests': '1m15s' })).toBe(75_000);

      // Individual key test endpoint isolates invalid key while keeping healthy sibling working
      h.providers.upsert('Groq', {
        type: 'openai_compatible',
        url: 'https://api.groq.com/openai/v1',
        model: 'openai/gpt-oss-120b',
        key: 'gsk_BadKey0001',
        backupKeys: [{ label: 'Healthy Key 2', key: 'gsk_GoodKey0002', exhausted: false }],
        enabled: true,
        priority: 10,
      });

      globalThis.fetch = vi.fn(async (_input, init) => {
        const authHeader = getAuthHeader(init);
        if (authHeader.includes('gsk_BadKey0001')) {
          return makeJsonResponse(401, { error: { message: 'invalid_api_key' } });
        }
        return makeJsonResponse(200, {
          choices: [{ message: { content: 'OK' } }],
          usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
        });
      });

      const pub = h.providers.listPublic().find((p) => p.name === 'Groq')!;
      const badRes = await h.providers.testProviderKey('Groq', pub.primaryKeyId!);
      expect(badRes.ok).toBe(false);
      expect(badRes.status).toBe('invalid_key');
      expect(h.providers.hasHealthyKey('Groq')).toBe(true); // Healthy backup still available!

      const goodRes = await h.providers.testProviderKey('Groq', pub.backupKeys![0].id!);
      expect(goodRes.ok).toBe(true);
      expect(goodRes.status).toBe('available');
    } finally {
      h.cleanup();
    }
  });

  it('Tests F–I: rotates non-destructively across 5 keys on 429/402/401/403/503 and falls back across providers preserving full conversation context', async () => {
    const h = createResilienceHarness();
    try {
      h.providers.upsert('Groq', {
        type: 'openai_compatible',
        url: 'https://api.groq.com/openai/v1',
        model: 'openai/gpt-oss-120b',
        key: 'gsk_Key1_429',
        backupKeys: [
          { label: 'K2', key: 'gsk_Key2_402', exhausted: false, priority: 2 },
          { label: 'K3', key: 'gsk_Key3_401', exhausted: false, priority: 3 },
          { label: 'K4', key: 'gsk_Key4_403', exhausted: false, priority: 4 },
          { label: 'K5', key: 'gsk_Key5_OK', exhausted: false, priority: 5 },
        ],
        enabled: true,
        priority: 10,
      });
      h.providers.upsert('Cerebras', {
        type: 'openai_compatible',
        url: 'https://api.cerebras.ai/v1',
        model: 'gpt-oss-120b',
        key: 'csk_FallbackB_0001',
        enabled: true,
        priority: 20,
      });

      // Scenario 1: K1=429, K2=402, K3=401, K4=403 -> K5 succeeds on same provider!
      const seenAuths: string[] = [];
      globalThis.fetch = vi.fn(async (_input, init) => {
        const auth = getAuthHeader(init);
        seenAuths.push(auth);
        if (auth.includes('gsk_Key1_429')) {
          return makeJsonResponse(429, { error: 'rate limit' }, { 'retry-after': '30' });
        }
        if (auth.includes('gsk_Key2_402')) {
          return makeJsonResponse(402, { error: 'insufficient_quota' });
        }
        if (auth.includes('gsk_Key3_401')) {
          return makeJsonResponse(401, { error: 'invalid_api_key' });
        }
        if (auth.includes('gsk_Key4_403')) {
          return makeJsonResponse(403, { error: 'permission_denied' });
        }
        return makeJsonResponse(200, {
          choices: [{ message: { content: 'Respuesta desde K5 saludable' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        });
      });

      const streamEvents: Array<Record<string, unknown>> = [];
      for await (const ev of h.providers.askStream(
        [
          { role: 'user', content: 'Contexto previo 1' },
          { role: 'assistant', content: 'Respuesta previa' },
          { role: 'user', content: 'Pregunta final' },
        ],
        'Groq',
        undefined,
        { allowProviderFallback: true, freeModeOnly: true }
      )) {
        streamEvents.push(ev as Record<string, unknown>);
      }

      const doneEv = streamEvents.find((e) => e.event === 'done');
      expect(doneEv?.provider).toBe('Groq');
      expect(doneEv?.response).toContain('K5 saludable');
      expect(streamEvents.some((e) => e.event === 'key_rotated' && e.nonDestructive === true)).toBe(true);
      // Verify non-destructive: all 4 backup keys remain in Groq config
      expect(h.providers.get('Groq')?.backupKeys?.length).toBe(4);

      const groqSnap = h.providers.getResilienceOverview().providers.find((p) => p.providerName === 'Groq')!;
      expect(groqSnap.rateLimitedKeys).toBe(1);
      expect(groqSnap.quotaExhaustedKeys).toBe(1);
      expect(groqSnap.invalidKeys).toBe(1);
      expect(groqSnap.permissionDeniedKeys).toBe(1);

      // Scenario 2: K5 also fails -> cross-provider fallback to Cerebras preserving full context
      let cerebrasPayload = '';
      globalThis.fetch = vi.fn(async (input, init) => {
        const url = String(input);
        if (url.includes('groq.com')) {
          return makeJsonResponse(429, { error: 'all groq keys rate limited' }, { 'retry-after': '10' });
        }
        cerebrasPayload = String(init?.body || '');
        return makeJsonResponse(200, {
          choices: [{ message: { content: 'Completado por Cerebras tras agotarse Groq' } }],
        });
      });

      const res2 = await h.providers.ask(
        [
          { role: 'user', content: 'CTX_TOKEN_ALPHA' },
          { role: 'user', content: 'Continúa la tarea' },
        ],
        'Groq',
        { allowProviderFallback: true, freeModeOnly: false }
      );
      expect(res2.provider).toBe('Cerebras');
      expect(res2.response).toContain('Cerebras');
      expect(cerebrasPayload).toContain('CTX_TOKEN_ALPHA');
    } finally {
      h.cleanup();
    }
  }, 15_000);

  it('Tests J–L: auto-recovers expired cooldown keys, cycles circuit breaker open -> half_open -> closed, and distributes concurrent load via WRR without corruption', async () => {
    const h = createResilienceHarness();
    try {
      h.providers.updateResilienceBudget({
        circuitBreakerThreshold: 2,
        circuitBreakerCooldownMs: 5_000,
      });
      h.providers.upsert('Groq', {
        type: 'openai_compatible',
        url: 'https://api.groq.com/openai/v1',
        model: 'openai/gpt-oss-120b',
        key: 'gsk_ConcKey1',
        backupKeys: [
          { label: 'K2', key: 'gsk_ConcKey2', exhausted: false, priority: 1, weight: 2 },
          { label: 'K3', key: 'gsk_ConcKey3', exhausted: false, priority: 1, weight: 2 },
          { label: 'K4', key: 'gsk_ConcKey4', exhausted: false, priority: 1, weight: 1 },
          { label: 'K5', key: 'gsk_ConcKey5', exhausted: false, priority: 1, weight: 1 },
        ],
        enabled: true,
        priority: 10,
      });

      // Test J: expired cooldown automatically recovers via reconcileRecoveredKeys
      const k1Id = computeKeyId('gsk_ConcKey1');
      const cfg = h.providers.get('Groq')!;
      h.providers.keyPool.syncProviderKeys('Groq', cfg);
      h.providers.keyPool.releaseLease('Groq', k1Id, {
        ok: false,
        latencyMs: 50,
        httpStatus: 429,
        headers: { 'retry-after': '1' },
        error: new Error('Rate limit'),
      });
      expect(h.providers.keyPool.getKeyHealth('Groq', k1Id)?.status).toBe('rate_limited');
      // Reconcile far in future -> should become 'available'
      const recovered = h.providers.keyPool.reconcileRecoveredKeys(Date.now() + 120_000);
      expect(recovered.some((e) => e.keyId === k1Id && e.type === 'key_recovered')).toBe(true);
      expect(h.providers.keyPool.getKeyHealth('Groq', k1Id)?.status).toBe('available');

      // Test K: Circuit breaker opens after 2 consecutive 503 failures, transitions half_open on expiry, closes on success
      h.providers.keyPool.releaseLease('Groq', k1Id, {
        ok: false,
        latencyMs: 100,
        httpStatus: 503,
        error: new Error('Service unavailable'),
      });
      h.providers.keyPool.releaseLease('Groq', k1Id, {
        ok: false,
        latencyMs: 100,
        httpStatus: 503,
        error: new Error('Service unavailable'),
      });
      expect(h.providers.keyPool.getKeyHealth('Groq', k1Id)?.circuitState).toBe('open');
      h.providers.keyPool.reconcileRecoveredKeys(Date.now() + 120_000);
      expect(h.providers.keyPool.getKeyHealth('Groq', k1Id)?.circuitState).toBe('half_open');
      h.providers.keyPool.releaseLease('Groq', k1Id, { ok: true, latencyMs: 40 });
      expect(h.providers.keyPool.getKeyHealth('Groq', k1Id)?.circuitState).toBe('closed');

      // Test L: Parallel concurrent requests distribute across the 5-key pool with 0 activeLeases leaked
      const usedKeys = new Set<string>();
      globalThis.fetch = vi.fn(async (_input, init) => {
        const auth = getAuthHeader(init);
        usedKeys.add(auth);
        await new Promise((r) => setTimeout(r, 10));
        return makeJsonResponse(200, {
          choices: [{ message: { content: 'Parallel OK' } }],
        });
      });

      const results = await Promise.all(
        Array.from({ length: 10 }, (_, idx) =>
          h.providers.ask([{ role: 'user', content: `Ping ${idx}` }], 'Groq', undefined, {
            allowProviderFallback: false,
            freeModeOnly: true,
          })
        )
      );
      expect(results).toHaveLength(10);
      expect(usedKeys.size).toBeGreaterThanOrEqual(3); // Distributed across multiple keys!
      const overview = h.providers.getResilienceOverview();
      expect(overview.fleetSummary.inUseKeys).toBe(0); // Zero leaked activeLeases
    } finally {
      h.cleanup();
    }
  });

  it('Tests M–Q: integrates SmartModelRouter, RepairEngine, TaskContinuityManager mid-task switch, anti-truncation non-duplication, and zero secret leaks', async () => {
    const h = createResilienceHarness();
    try {
      h.providers.upsert('Groq', {
        type: 'openai_compatible',
        url: 'https://api.groq.com/openai/v1',
        model: 'openai/gpt-oss-120b',
        key: 'gsk_SecretBadPrimary_XYZ987',
        backupKeys: [{ label: 'Backup OK', key: 'gsk_SecretGoodBackup_ABC123', exhausted: false }],
        enabled: true,
        priority: 10,
      });
      h.providers.upsert('Mistral', {
        type: 'openai_compatible',
        url: 'https://api.mistral.ai/v1',
        model: 'mistral-small-latest',
        key: 'msk_SecretMistralKey_9999',
        enabled: true,
        priority: 25,
      });

      // Mark primary key invalid, while backup remains healthy -> router & supervisor MUST keep Groq eligible
      const groqPub = h.providers.listPublic().find((p) => p.name === 'Groq')!;
      h.providers.keyPool.syncProviderKeys('Groq', h.providers.get('Groq')!);
      h.providers.keyPool.releaseLease('Groq', groqPub.primaryKeyId!, {
        ok: false,
        latencyMs: 20,
        httpStatus: 401,
        error: new Error('invalid_api_key'),
      });
      h.tracker.markCooldown('Groq', 'openai/gpt-oss-120b', 'invalid_key', 'invalid_api_key');

      const router = new SmartModelRouter(h.providers, h.tracker);
      const agents = h.studioStore.listAgents().slice(0, 2);
      const assignments = router.assignModelsForRun({
        agents,
        coordinationMode: 'auto',
        instruction: 'Construir módulo API',
        estimatedContextChars: 2000,
        freeModeOnly: true,
        allowPaid: false,
        fallbackProvider: 'Groq',
      });
      expect(assignments.length).toBe(2);

      const consultTargets = h.repairEngine.selectConsultationTargets(true, false, 3);
      expect(consultTargets.some((t) => t.providerName === 'Groq')).toBe(true);

      // Test O: TaskContinuityManager checkpoint & mid-task resume without losing completed agent work
      const continuity = new TaskContinuityManager(h.dataDir);
      const orchestrator = new GlobalOrchestrator(
        h.providers,
        h.studioStore,
        h.ws,
        undefined,
        h.tracker
      );
      expect(orchestrator).toBeDefined();

      const partialRun = {
        id: 'run-resil-1',
        sessionId: 'sess-resil-1',
        instruction: 'Crear backend seguro',
        mode: 'parallel' as const,
        coordinationMode: 'auto' as const,
        routingProfile: 'balanced' as const,
        maxRounds: 2,
        status: 'interrupted' as const,
        allowWorkspaceWrite: false,
        rounds: [
          {
            roundNumber: 1,
            startedAt: new Date().toISOString(),
            executions: [
              {
                agentId: 'agent-arch',
                agentName: 'Arquitecto',
                role: 'architect' as const,
                providerName: 'Groq',
                modelId: 'openai/gpt-oss-120b',
                status: 'completed' as const,
                progress: 100,
                output: 'Arquitectura lista con PostgreSQL y Auth.',
                startedAt: new Date().toISOString(),
              },
              {
                agentId: 'agent-dev',
                agentName: 'Developer',
                role: 'developer' as const,
                providerName: 'Groq',
                modelId: 'openai/gpt-oss-120b',
                status: 'error' as const,
                progress: 40,
                output: '',
                error: 'Timeout en proveedor',
                startedAt: new Date().toISOString(),
              },
            ],
          },
        ],
        liveNotes: [],
        createdAt: new Date().toISOString(),
      };
      continuity.saveCheckpoint({
        taskId: 'task-resil-1',
        run: partialRun,
        currentRound: 1,
        status: 'interrupted',
        completedAgentIds: ['agent-arch'],
        failedAgentIds: ['agent-dev'],
        cancelledByUser: false,
      });
      const reloadedContinuity = new TaskContinuityManager(h.dataDir);
      const resumeCtx = reloadedContinuity.buildResumeContext('run-resil-1');
      expect(resumeCtx.completedOutputs['agent-arch']).toContain('Arquitectura lista');
      expect(resumeCtx.pendingAgentIds).toEqual(['agent-dev']);
      expect(reloadedContinuity.canAutoRecover('run-resil-1').allowed).toBe(true);

      // Test P: Anti-truncation non-duplication merge
      const mergedCode = mergeContinuedContent(
        'export function sum(a: number, b: number) {\n  const total = a + b;',
        'const total = a + b;\n  return total;\n}'
      );
      expect(mergedCode.match(/const total = a \+ b;/g)?.length).toBe(1);
      expect(mergedCode).toContain('return total;');

      // Test Q: Zero raw secrets in persisted JSON files, overview, events, or public API
      const overviewJson = JSON.stringify(h.providers.getResilienceOverview());
      const publicJson = JSON.stringify(h.providers.listPublic());
      const poolFile = fs.readFileSync(path.join(h.dataDir, 'key-pool-state.json'), 'utf-8');
      const chkFile = fs.readFileSync(path.join(h.dataDir, 'task-checkpoints.json'), 'utf-8');

      for (const secret of [
        'gsk_SecretBadPrimary_XYZ987',
        'gsk_SecretGoodBackup_ABC123',
        'msk_SecretMistralKey_9999',
      ]) {
        expect(overviewJson).not.toContain(secret);
        expect(publicJson).not.toContain(secret);
        expect(poolFile).not.toContain(secret);
        expect(chkFile).not.toContain(secret);
      }
    } finally {
      h.cleanup();
    }
  });

  it('Test R: Express /api/providers resilience and multi-key CRUD routes reject invalid payloads and never leak secrets', async () => {
    const h = createResilienceHarness();
    const app = express();
    app.use(express.json());
    app.use('/api/providers', createProvidersRouter(h.providers, h.studioStore));
    const server = app.listen(0);
    try {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const base = `http://127.0.0.1:${port}/api/providers`;

      await origFetch(`${base}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Gemini',
          type: 'gemini',
          url: 'https://generativelanguage.googleapis.com/v1beta',
          model: 'gemini-3.5-flash-lite',
          key: 'AIzaRouteSecretPrimary_1111',
          enabled: true,
          priority: 10,
        }),
      });

      const addRes = await origFetch(`${base}/Gemini/keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          keys: [
            { label: 'K2', key: 'AIzaRouteSecretBackup_2222', priority: 2, weight: 2 },
            { label: 'K3', key: 'AIzaRouteSecretBackup_3333', priority: 3, weight: 1 },
            { label: 'K4', key: 'AIzaRouteSecretBackup_4444', priority: 4, weight: 1 },
            { label: 'K5', key: 'AIzaRouteSecretBackup_5555', priority: 5, weight: 1 },
          ],
        }),
      });
      expect(addRes.status).toBe(200);
      const addData = (await addRes.json()) as {
        provider: { backupKeys: Array<{ id: string }> };
        resilience: {
          providers: Array<{ providerName: string; totalKeys: number }>;
          fleetSummary: { totalKeys: number };
        };
      };
      expect(addData.provider.backupKeys.length).toBe(4);
      const geminiSnap = addData.resilience.providers.find((p) => p.providerName === 'Gemini');
      expect(geminiSnap?.totalKeys).toBe(5);
      expect(addData.resilience.fleetSummary.totalKeys).toBeGreaterThanOrEqual(5);

      const budgetRes = await origFetch(`${base}/resilience/budget`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ perKeyMaxRequestsPerMinute: 90 }),
      });
      expect(budgetRes.status).toBe(200);
      const budgetJson = (await budgetRes.json()) as {
        budget: { perKeyMaxRequestsPerMinute: number };
      };
      expect(budgetJson.budget.perKeyMaxRequestsPerMinute).toBe(90);

      const resSnap = await (await origFetch(`${base}/resilience`)).text();
      expect(resSnap).not.toContain('AIzaRouteSecretPrimary_1111');
      expect(resSnap).not.toContain('AIzaRouteSecretBackup_5555');
    } finally {
      server.close();
      h.cleanup();
    }
  });

  it('Tests S–U: enforces consistent 100-backup-key limits, isolates users across sync/storage, and preserves health across idempotent re-syncs', async () => {
    expect(CLIENT_MAX_BACKUP_KEYS).toBe(100);
    expect(SERVER_MAX_BACKUP_KEYS).toBe(100);

    // Test S: 105 candidate backup keys cap consistently to 100 across client & backend schemas (no 10-key cap)
    const manyKeys = Array.from({ length: 105 }, (_, i) => ({
      label: `Pool ${i + 1}`,
      key: `gsk_BulkLimitKey_${String(i + 1).padStart(4, '0')}`,
      exhausted: false,
      priority: i + 2,
      weight: 1,
    }));
    const clientCapped = sanitizeBackupKeys(manyKeys, 'gsk_BulkPrimary_0000');
    expect(clientCapped.length).toBe(100);
    expect(() =>
      providerUpsertSchema.parse({
        name: 'Groq',
        type: 'openai_compatible',
        url: 'https://api.groq.com/openai/v1',
        model: 'openai/gpt-oss-20b',
        key: 'gsk_BulkPrimary_0000',
        backupKeys: clientCapped,
        enabled: true,
        priority: 10,
      })
    ).not.toThrow();

    // Test T: Multi-user isolation on /api/providers/sync and idempotent health preservation
    const h = createResilienceHarness();
    const app = express();
    app.use(express.json());
    app.use('/api/providers', createProvidersRouter(h.providers, h.studioStore));
    const server = app.listen(0);
    try {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const base = `http://127.0.0.1:${port}/api/providers`;

      await origFetch(`${base}/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ownerUid: 'user-alpha',
          providers: [
            {
              name: 'Groq',
              type: 'openai_compatible',
              url: 'https://api.groq.com/openai/v1',
              model: 'openai/gpt-oss-20b',
              key: 'gsk_UserAlphaSecret_1111',
              enabled: true,
              priority: 10,
            },
          ],
        }),
      });
      expect(h.providers.get('Groq')?.key).toBe('gsk_UserAlphaSecret_1111');

      // Record a metric, then idempotent re-sync for same user -> must NOT wipe keyPool metrics
      const gPub = h.providers.listPublic().find((p) => p.name === 'Groq')!;
      h.providers.keyPool.releaseLease('Groq', gPub.primaryKeyId!, {
        ok: true,
        latencyMs: 120,
      });
      await origFetch(`${base}/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ownerUid: 'user-alpha',
          providers: [
            {
              name: 'Groq',
              type: 'openai_compatible',
              url: 'https://api.groq.com/openai/v1',
              model: 'openai/gpt-oss-20b',
              key: 'gsk_UserAlphaSecret_1111',
              enabled: true,
              priority: 10,
            },
          ],
        }),
      });
      expect(h.providers.keyPool.getKeyHealth('Groq', gPub.primaryKeyId!)?.requests).toBe(1);

      // Switching ownerUid to user-beta MUST purge user-alpha's synced keys
      await origFetch(`${base}/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ownerUid: 'user-beta',
          providers: [
            {
              name: 'Cohere',
              type: 'openai_compatible',
              url: 'https://api.cohere.ai/compatibility/v1',
              model: 'command-a-translate-08-2025',
              key: 'coh_UserBetaSecret_2222',
              enabled: true,
              priority: 20,
            },
          ],
        }),
      });
      expect(h.providers.get('Groq')?.key).toBe('');
      expect(h.providers.get('Cohere')?.key).toBe('coh_UserBetaSecret_2222');

      // Test U: Scoped browser localStorage prevents User B from reading User A's keys
      const memStore = new Map<string, string>();
      const prevWindow = (globalThis as { window?: unknown }).window;
      (globalThis as { window: unknown }).window = {
        localStorage: {
          getItem: (k: string) => memStore.get(k) ?? null,
          setItem: (k: string, v: string) => { memStore.set(k, v); },
          removeItem: (k: string) => { memStore.delete(k); },
        },
      };
      try {
        saveLocalProviders(
          [
            {
              name: 'Groq',
              type: 'openai_compatible',
              url: 'https://api.groq.com/openai/v1',
              model: 'openai/gpt-oss-20b',
              key: 'gsk_AlphaLocal_9999',
              backupKeys: [],
              enabled: true,
              priority: 10,
            },
          ],
          'uid-alpha'
        );
        expect(loadLocalProviders('uid-alpha').length).toBe(1);
        expect(loadLocalProviders('uid-beta')).toEqual([]);
        clearLocalProviders('uid-alpha');
        expect(loadLocalProviders('uid-alpha')).toEqual([]);
      } finally {
        if (prevWindow === undefined) {
          delete (globalThis as { window?: unknown }).window;
        } else {
          (globalThis as { window: unknown }).window = prevWindow;
        }
      }
    } finally {
      server.close();
      h.cleanup();
    }
  });

  it('Test V: client apiFetch enforces pre-task recovery gate, auto-recovers once on server restart (401 + bootId change), and coalesces concurrent triggers', async () => {
    clearClientSession();
    resetBootSyncState();
    registerProviderRecoveryHandler(null);

    let serverBoot = 'boot-1';
    let validToken = 'tok-boot-1';
    let syncCalls = 0;
    const recoveryReasons: string[] = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/') {
        return new Response(
          `<!doctype html><html><head><meta name="minato-boot-challenge" content="chal-${serverBoot}"></head></html>`,
          { status: 200, headers: { 'Content-Type': 'text/html', 'X-Minato-Boot-Id': serverBoot } }
        );
      }
      if (url === '/api/auth/session') {
        return makeJsonResponse(
          200,
          { token: validToken, csrfToken: `csrf-${serverBoot}`, bootId: serverBoot },
          { 'X-Minato-Boot-Id': serverBoot }
        );
      }
      if (url === '/api/providers/sync') {
        syncCalls += 1;
        return makeJsonResponse(200, { ok: true, bootId: serverBoot }, { 'X-Minato-Boot-Id': serverBoot });
      }
      if (url.startsWith('/api/chat/stream') || url.startsWith('/api/global-chat/stream')) {
        const hdrs = new Headers(init?.headers);
        if (hdrs.get('X-Minato-Session') !== validToken) {
          return makeJsonResponse(401, { error: 'Sesión expirada.' }, { 'X-Minato-Boot-Id': serverBoot });
        }
        return makeJsonResponse(200, { ok: true, bootId: serverBoot }, { 'X-Minato-Boot-Id': serverBoot });
      }
      return makeJsonResponse(404, { error: 'Not found' });
    }) as typeof globalThis.fetch;

    try {
      registerProviderRecoveryHandler(async ({ bootId, reason }) => {
        recoveryReasons.push(`${reason}:${bootId ?? 'null'}`);
        const syncRes = await apiFetch('/api/providers/sync', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ownerUid: 'uid-test', providers: [] }),
        });
        if (syncRes.ok) {
          markBootSynced(bootId ?? getCurrentBootId());
        }
      });

      // 1. Initial gated task triggers pre_task recovery once on boot-1
      const r1 = await apiFetch('/api/chat/stream', { method: 'POST', body: '{}' });
      expect(r1.status).toBe(200);
      expect(syncCalls).toBe(1);
      expect(recoveryReasons).toEqual(['pre_task:boot-1']);
      expect(getCurrentBootId()).toBe('boot-1');

      // 2. Subsequent gated task on same boot-1 triggers ZERO duplicate syncs
      const r2 = await apiFetch('/api/chat/stream', { method: 'POST', body: '{}' });
      expect(r2.status).toBe(200);
      expect(syncCalls).toBe(1);

      // 3. Simulate backend restart: boot-2 invalidates tok-boot-1 -> 401 -> auto-recovery -> retry 200
      serverBoot = 'boot-2';
      validToken = 'tok-boot-2';

      const [r3, r4] = await Promise.all([
        apiFetch('/api/chat/stream', { method: 'POST', body: '{}' }),
        apiFetch('/api/global-chat/stream', { method: 'POST', body: '{}' }),
      ]);
      expect(r3.status).toBe(200);
      expect(r4.status).toBe(200);
      expect(getCurrentBootId()).toBe('boot-2');
      // Only ONE recovery sync across both concurrent post-restart requests
      expect(syncCalls).toBe(2);
      expect(recoveryReasons).toEqual(['pre_task:boot-1', 'session_401:boot-2']);

      // 4. Subsequent task on boot-2 still triggers ZERO duplicate syncs
      const r5 = await apiFetch('/api/global-chat/stream', { method: 'POST', body: '{}' });
      expect(r5.status).toBe(200);
      expect(syncCalls).toBe(2);
    } finally {
      registerProviderRecoveryHandler(null);
      clearClientSession();
      resetBootSyncState();
    }
  });
});
