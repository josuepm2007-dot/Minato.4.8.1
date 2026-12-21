import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExecutionHistoryStore } from '../server/executionHistory.ts';
import {
  formatOpenAICompatibleHttpError,
  ProviderRegistry,
} from '../server/providers.ts';
import {
  classifyDetailedAiError,
  computeKeyId,
  KeyPoolManager,
} from '../server/resilience/keyEngine.ts';
import { applyClientProviderConfigsSafe } from '../server/routes/providers.ts';
import { TaskContinuityManager } from '../server/taskContinuity.ts';
import { UsageTracker } from '../server/usageTracker.ts';
import { PersistenceSyncManager } from '../src/services/persistenceSyncManager.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('MINATO Beta — Phase 6 Verification Suite', () => {
  const tempDirs: string[] = [];
  const origDataDir = process.env.MINATO_DATA_DIR;
  const origVaultSecret = process.env.MINATO_VAULT_SECRET;
  const origKService = process.env.K_SERVICE;
  const origCloudRunJob = process.env.CLOUD_RUN_JOB;

  afterEach(() => {
    vi.unstubAllGlobals();
    if (origDataDir === undefined) delete process.env.MINATO_DATA_DIR;
    else process.env.MINATO_DATA_DIR = origDataDir;

    if (origVaultSecret === undefined) delete process.env.MINATO_VAULT_SECRET;
    else process.env.MINATO_VAULT_SECRET = origVaultSecret;

    if (origKService === undefined) delete process.env.K_SERVICE;
    else process.env.K_SERVICE = origKService;

    if (origCloudRunJob === undefined) delete process.env.CLOUD_RUN_JOB;
    else process.env.CLOUD_RUN_JOB = origCloudRunJob;

    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('1. handles HTTP 410 as model_unavailable without poisoning keys and formats omitted url safely', () => {
    const dir = makeTempDir('minato-p6-410-');
    tempDirs.push(dir);

    const classified = classifyDetailedAiError('Endpoint gone / retirado oficialmente', 410);
    expect(classified.category).toBe('model_unavailable');
    expect(classified.keyAction).toBe('model_only');

    const formatted = formatOpenAICompatibleHttpError(410, 'Endpoint deprecated');
    expect(formatted).toContain('410');
    expect(formatted.toLowerCase()).toContain('retirado');

    const pool = new KeyPoolManager(dir);
    const keySecret = 'gsk_Phase6HealthyKey_410Test';
    const keyId = computeKeyId(keySecret);
    pool.syncProviderKeys('Groq', {
      type: 'openai_compatible',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'openai/gpt-oss-120b',
      key: keySecret,
      enabled: true,
      priority: 10,
    });

    pool.releaseLease('Groq', keyId, {
      ok: false,
      latencyMs: 35,
      httpStatus: 410,
      error: new Error('HTTP 410 Gone'),
    });

    const health = pool.getKeyHealth('Groq', keyId);
    expect(health).toBeDefined();
    expect(health?.status).toBe('available');
  });

  it('2. excludes retired GitHub Models & {ACCOUNT_ID} placeholders and isolates providers by ownerUid', () => {
    const dir = makeTempDir('minato-p6-prov-');
    tempDirs.push(dir);

    const tracker = new UsageTracker(dir);
    const registry = new ProviderRegistry(tracker, dir);

    registry.upsert(
      'RetiredGitHub',
      {
        type: 'openai_compatible',
        url: 'https://models.inference.ai.azure.com/chat/completions',
        model: 'gpt-4o',
        key: 'ghp_TestRetiredGitHubSecret12345',
        enabled: true,
        priority: 5,
      },
      'uid-alpha'
    );

    expect(() =>
      registry.upsert(
        'CloudflarePlaceholder',
        {
          type: 'openai_compatible',
          url: 'https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/ai/v1/chat/completions',
          model: '@cf/meta/llama-3.1-8b-instruct',
          key: 'cf_TestPlaceholderSecret12345',
          enabled: true,
          priority: 6,
        },
        'uid-alpha'
      )
    ).toThrow(/ACCOUNT_ID/i);

    const warnings = applyClientProviderConfigsSafe(
      registry,
      [
        {
          name: 'CloudflarePlaceholder',
          type: 'openai_compatible',
          url: 'https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/ai/v1/chat/completions',
          model: '@cf/meta/llama-3.1-8b-instruct',
          key: 'cf_TestPlaceholderSecret12345',
          enabled: true,
          priority: 6,
        },
        {
          name: 'GroqAlphaPrivate',
          type: 'openai_compatible',
          url: 'https://api.groq.com/openai/v1/chat/completions',
          model: 'openai/gpt-oss-120b',
          key: 'gsk_AlphaOnlySecret_987654',
          enabled: true,
          priority: 10,
        },
      ],
      'uid-alpha'
    );
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain('CloudflarePlaceholder');

    const alphaAvailable = registry.availableProviders('uid-alpha');
    expect(alphaAvailable).not.toContain('RetiredGitHub');
    expect(alphaAvailable).not.toContain('CloudflarePlaceholder');
    expect(alphaAvailable).toContain('GroqAlphaPrivate');

    const betaAvailable = registry.availableProviders('uid-beta');
    expect(betaAvailable).not.toContain('GroqAlphaPrivate');
    expect(registry.get('GroqAlphaPrivate', 'uid-beta')).toBeUndefined();
  });

  it('3. records Good/Bad execution history, promotes recovered runs preserving originalError, redacts secrets, isolates UIDs, and persists across restart', () => {
    const dir = makeTempDir('minato-p6-hist-');
    tempDirs.push(dir);

    const store = new ExecutionHistoryStore(dir);

    const recoveredEntry = store.record({
      ownerUid: 'uid-user-1',
      source: 'global_chat',
      agentId: 'agent-dev',
      agentName: 'Developer',
      operation: 'Generar módulo auth',
      providerName: 'Cerebras',
      modelId: 'gpt-oss-120b',
      initialProviderName: 'Groq',
      initialModelId: 'openai/gpt-oss-120b',
      status: 'success',
      durationMs: 1420,
      retries: 1,
      keyRotations: 1,
      providerSwitches: [
        {
          timestamp: new Date().toISOString(),
          fromProvider: 'Groq',
          fromModel: 'openai/gpt-oss-120b',
          toProvider: 'Cerebras',
          toModel: 'gpt-oss-120b',
          reason: 'Fallback por Bearer gsk_LeakedToken123456789',
          errorCategory: 'rate_limit',
        },
      ],
      originalError: 'HTTP 429 con AIzaFakeSecretKey0123456789ABCDEF',
      originalErrorCategory: 'rate_limit',
    });

    expect(recoveredEntry.status).toBe('recovered');
    expect(recoveredEntry.outcome).toBe('good');
    expect(recoveredEntry.recovered).toBe(true);
    expect(recoveredEntry.originalError).toContain('AIza[REDACTED]');
    expect(recoveredEntry.originalError).not.toContain('AIzaFakeSecretKey0123456789ABCDEF');
    expect(recoveredEntry.providerSwitches[0].reason).not.toContain('gsk_LeakedToken123456789');

    const failedEntry = store.record({
      ownerUid: 'uid-user-1',
      source: 'chat',
      agentName: 'Chat Directo',
      operation: 'Responder consulta',
      providerName: 'SambaNova',
      modelId: 'GLM-5.3',
      status: 'failed',
      durationMs: 800,
      originalError: 'HTTP 410 Gone',
      finalError: 'Modelo retirado',
    });
    expect(failedEntry.outcome).toBe('bad');

    store.record({
      ownerUid: 'uid-user-2',
      source: 'live_studio',
      agentName: 'Live Studio',
      operation: 'Validar preview',
      providerName: 'Gemini',
      modelId: 'gemini-3.5-flash-lite',
      status: 'success',
      durationMs: 120,
    });

    const user1Summary = store.getSummary('uid-user-1');
    expect(user1Summary.total).toBe(2);
    expect(user1Summary.good).toBe(1);
    expect(user1Summary.recovered).toBe(1);
    expect(user1Summary.bad).toBe(1);

    // Simulate server restart with new instance on same data directory
    const reloaded = new ExecutionHistoryStore(dir);
    const reloadedUser1 = reloaded.list({ ownerUid: 'uid-user-1' });
    expect(reloadedUser1).toHaveLength(2);
    expect(reloadedUser1.find((e) => e.id === recoveredEntry.id)?.originalError).toContain(
      'AIza[REDACTED]'
    );
    expect(reloaded.list({ ownerUid: 'uid-user-2' })).toHaveLength(1);
  });

  it('4. persists enc:v3 credential encryption across module reloads without creating .vault-key files', async () => {
    const dir = makeTempDir('minato-p6-cred-');
    tempDirs.push(dir);

    delete process.env.MINATO_VAULT_SECRET;
    delete process.env.MINATO_CREDENTIAL_MASTER_KEY;
    delete process.env.K_SERVICE;
    delete process.env.CLOUD_RUN_JOB;
    process.env.MINATO_DATA_DIR = dir;

    vi.resetModules();
    const credA = await import('../server/credentialService.ts');
    const secret = 'sk-proj-Phase6VaultPersistenceSecret999';
    const ciphertext = credA.encryptSecret(secret);
    expect(ciphertext.startsWith('enc:v3:')).toBe(true);
    expect(fs.existsSync(path.join(dir, '.vault-key'))).toBe(false);

    vi.resetModules();
    const credB = await import('../server/credentialService.ts');
    expect(credB.decryptSecret(ciphertext)).toBe(secret);
  });

  it('5. isolates offline sync queues per UID and coalesces concurrent flushOfflineQueue calls via single-flight mutex', async () => {
    const storageMap = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, v);
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
    });
    vi.stubGlobal('navigator', { onLine: true });

    const sync = new PersistenceSyncManager();
    sync.setOwnerUid('uid-alpha');
    sync.enqueueOfflineOperation({
      key: 'proj-alpha-1',
      label: 'Guardar proyecto Alpha',
      payload: { id: 'p1' },
    });

    sync.setOwnerUid('uid-beta');
    expect(sync.getSnapshot().pendingCount).toBe(0);
    sync.enqueueOfflineOperation({
      key: 'proj-beta-1',
      label: 'Guardar proyecto Beta',
      payload: { id: 'p2' },
    });

    sync.setOwnerUid('uid-alpha');
    expect(sync.getSnapshot().pendingCount).toBe(1);

    const executedKeys: string[] = [];
    sync.setQueueExecutor(async (op) => {
      await new Promise((r) => setTimeout(r, 25));
      executedKeys.push(op.key);
    });

    await Promise.all([sync.flushOfflineQueue(), sync.flushOfflineQueue()]);
    expect(executedKeys).toEqual(['proj-alpha-1']);
    expect(sync.getSnapshot().pendingCount).toBe(0);
  });

  it('6. saves and restores TaskContinuityManager checkpoints across restarts', () => {
    const dir = makeTempDir('minato-p6-cont-');
    tempDirs.push(dir);

    const mgr1 = new TaskContinuityManager(dir);
    mgr1.saveCheckpoint({
      taskId: 'task-p6-1',
      run: {
        id: 'run-p6-1',
        sessionId: 'sess-p6-1',
        instruction: 'Validar persistencia tras reinicio',
        mode: 'parallel',
        coordinationMode: 'auto',
        routingProfile: 'balanced',
        maxRounds: 2,
        status: 'interrupted',
        allowWorkspaceWrite: false,
        rounds: [
          {
            roundNumber: 1,
            startedAt: new Date().toISOString(),
            executions: [
              {
                agentId: 'agent-1',
                agentName: 'Arquitecto',
                role: 'architect',
                providerName: 'Groq',
                modelId: 'openai/gpt-oss-120b',
                status: 'completed',
                progress: 100,
                output: 'Plan técnico completado.',
                startedAt: new Date().toISOString(),
              },
              {
                agentId: 'agent-2',
                agentName: 'Developer',
                role: 'developer',
                providerName: 'Cerebras',
                modelId: 'gpt-oss-120b',
                status: 'error',
                progress: 30,
                output: '',
                error: 'Conexión interrumpida',
                startedAt: new Date().toISOString(),
              },
            ],
          },
        ],
        liveNotes: [],
        createdAt: new Date().toISOString(),
      },
      currentRound: 1,
      status: 'interrupted',
      completedAgentIds: ['agent-1'],
      failedAgentIds: ['agent-2'],
      cancelledByUser: false,
    });

    const mgr2 = new TaskContinuityManager(dir);
    const cp = mgr2.getCheckpointByRunId('run-p6-1');
    expect(cp).not.toBeNull();
    expect(mgr2.canAutoRecover('run-p6-1').allowed).toBe(true);

    const resumeCtx = mgr2.buildResumeContext('run-p6-1');
    expect(resumeCtx.completedOutputs['agent-1']).toContain('Plan técnico');
    expect(resumeCtx.pendingAgentIds).toEqual(['agent-2']);
  });
});
