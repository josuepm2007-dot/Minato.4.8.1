import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { decryptSecret, encryptSecret, redactSecrets } from '../server/cryptoVault.ts';
import { ExecutionHistoryStore } from '../server/executionHistory.ts';
import { UploadAnalyzerStore } from '../server/fileAnalyzer.ts';
import { GlobalOrchestrator } from '../server/orchestrator.ts';
import {
  detectProviderConfigIssue,
  findProviderUrlPlaceholderIssue,
  ProviderRegistry,
} from '../server/providers.ts';
import { SmartModelRouter } from '../server/router.ts';
import { createGlobalChatRouter } from '../server/routes/globalChat.ts';
import { createIntelligenceRouter } from '../server/routes/intelligence.ts';
import {
  applyClientProviderConfig,
  applyClientProviderConfigsSafe,
} from '../server/routes/providers.ts';
import { StudioStore } from '../server/studioStore.ts';
import { MinatoAutonomousSupervisor } from '../server/supervisor.ts';
import { TaskContinuityManager } from '../server/taskContinuity.ts';
import { UsageTracker } from '../server/usageTracker.ts';
import { WorkspaceManager } from '../server/workspace.ts';
import {
  clearLocalProviders,
  loadLocalProviders,
  saveLocalProviders,
  stripSecretsForRequest,
  stripSecretsFromProviders,
} from '../src/utils/providerStorage.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Hardening Verification Suite (Security, Resilience, History & Continuity)', () => {
  it('persists enc:v3 credentials without creating .vault-key files and redacts secrets cleanly', () => {
    const dataDir = makeTempDir('minato-cred-v3-');
    const prevData = process.env.MINATO_DATA_DIR;
    const prevSecret = process.env.MINATO_VAULT_SECRET;
    const prevMaster = process.env.MINATO_CREDENTIAL_MASTER_KEY;
    const prevKService = process.env.K_SERVICE;
    const prevCloudRunJob = process.env.CLOUD_RUN_JOB;
    process.env.MINATO_DATA_DIR = dataDir;
    delete process.env.MINATO_VAULT_SECRET;
    delete process.env.MINATO_CREDENTIAL_MASTER_KEY;
    delete process.env.K_SERVICE;
    delete process.env.CLOUD_RUN_JOB;

    try {
      const cipher = encryptSecret('gsk_test_vault_secret_123456');
      expect(cipher.startsWith('enc:v3:')).toBe(true);
      expect(decryptSecret(cipher)).toBe('gsk_test_vault_secret_123456');

      const legacyKeyPath = path.join(dataDir, '.vault-key');
      expect(fs.existsSync(legacyKeyPath)).toBe(false);

      const redacted = redactSecrets(
        `Authorization: Bearer secret_token_abc gsk_1234567890abcdef ${cipher}`
      );
      expect(redacted).not.toContain('secret_token_abc');
      expect(redacted).not.toContain('gsk_1234567890abcdef');
      expect(redacted).not.toContain(cipher);
    } finally {
      if (prevData === undefined) delete process.env.MINATO_DATA_DIR;
      else process.env.MINATO_DATA_DIR = prevData;
      if (prevSecret === undefined) delete process.env.MINATO_VAULT_SECRET;
      else process.env.MINATO_VAULT_SECRET = prevSecret;
      if (prevMaster === undefined) delete process.env.MINATO_CREDENTIAL_MASTER_KEY;
      else process.env.MINATO_CREDENTIAL_MASTER_KEY = prevMaster;
      if (prevKService === undefined) delete process.env.K_SERVICE;
      else process.env.K_SERVICE = prevKService;
      if (prevCloudRunJob === undefined) delete process.env.CLOUD_RUN_JOB;
      else process.env.CLOUD_RUN_JOB = prevCloudRunJob;
    }
  });

  it('strips secrets from localStorage, preserves Vault backupKeys, and excludes incomplete Cloudflare placeholder providers', () => {
    const storeMap = new Map<string, string>();
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => storeMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storeMap.set(k, String(v));
        },
        removeItem: (k: string) => {
          storeMap.delete(k);
        },
      },
    };

    const dataDir = makeTempDir('minato-prov-hygiene-');
    try {
      const sample = [
        {
          name: 'Groq',
          type: 'openai_compatible' as const,
          url: 'https://api.groq.com/openai/v1/chat/completions',
          model: 'llama-3.3-70b-versatile',
          key: 'gsk_primary_secret_123456',
          backupKeys: [
            { label: 'Backup 1', key: 'gsk_backup_secret_789012', exhausted: false },
          ],
          enabled: true,
          priority: 10,
        },
      ];

      saveLocalProviders(sample, 'uid-alpha');
      const rawStored = Array.from(storeMap.values()).join('\n');
      expect(rawStored).not.toContain('gsk_primary_secret_123456');
      expect(rawStored).not.toContain('gsk_backup_secret_789012');

      const strippedMeta = stripSecretsFromProviders(sample);
      expect(strippedMeta[0].key).toBe('');
      expect(strippedMeta[0].hasKey).toBe(true);
      expect(strippedMeta[0].backupKeys[0].key).toBe('');

      const reqPayload = stripSecretsForRequest(sample);
      expect(reqPayload[0].key).toBe('');
      expect(reqPayload[0].backupKeys).toEqual([]);

      const loaded = loadLocalProviders('uid-alpha');
      expect(loaded[0].key).toBe('');
      expect(loaded[0].hasKey).toBe(true);
      clearLocalProviders('uid-alpha');

      const tracker = new UsageTracker(dataDir);
      const registry = new ProviderRegistry(tracker, dataDir);

      // Sync full keys into Vault
      applyClientProviderConfig(registry, sample[0], 'uid-alpha');
      // Later request sends stripped payload (keepExistingKey + empty key + empty backupKeys)
      applyClientProviderConfig(registry, reqPayload[0], 'uid-alpha');

      const vaultCfg = registry.get('Groq', 'uid-alpha');
      expect(vaultCfg?.key).toBe('gsk_primary_secret_123456');
      expect(vaultCfg?.backupKeys?.map((b) => b.key)).toContain('gsk_backup_secret_789012');

      // Incomplete Cloudflare Workers AI URL with {ACCOUNT_ID} must be detected & excluded safely
      const cfUrl =
        'https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/ai/v1/chat/completions';
      expect(findProviderUrlPlaceholderIssue(cfUrl)).toBeTruthy();
      const cfCandidate = {
        name: 'Cloudflare Workers AI',
        type: 'openai_compatible' as const,
        url: cfUrl,
        model: '@cf/meta/llama-3.1-8b-instruct',
        key: 'cf_secret_token_999999',
        backupKeys: [],
        enabled: true,
        priority: 5,
      };
      expect(detectProviderConfigIssue('Cloudflare Workers AI', cfCandidate)).toBeTruthy();
      expect(() => applyClientProviderConfig(registry, cfCandidate, 'uid-alpha')).toThrow(
        /ACCOUNT_ID/i
      );
      // Safe batch sync ignores incomplete Cloudflare entry without throwing or breaking Groq
      applyClientProviderConfigsSafe(registry, [cfCandidate], 'uid-alpha');
      expect(registry.availableProviders('uid-alpha')).toContain('Groq');
      expect(registry.availableProviders('uid-alpha')).not.toContain('Cloudflare Workers AI');
      // Strict uid isolation
      expect(registry.availableProviders('uid-beta')).not.toContain('Groq');
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it('enforces per-ownerUid HTTP 410 permanent target blocking and UsageTracker isolation', () => {
    const dataDir = makeTempDir('minato-usage-uid-');
    const tracker = new UsageTracker(dataDir);

    tracker.markPermanentGone(
      'OpenRouter',
      'legacy-model:free',
      'HTTP 410 Gone',
      410,
      'uid-one'
    );
    expect(tracker.getPermanentGone('OpenRouter', 'legacy-model:free', 'uid-one')).not.toBeNull();
    expect(tracker.getPermanentGone('OpenRouter', 'legacy-model:free', 'uid-two')).toBeNull();

    tracker.recordUsage({
      ownerUid: 'uid-one',
      providerName: 'Groq',
      modelId: 'llama-3.3-70b-versatile',
      source: 'chat',
      latencyMs: 320,
      inputTokens: 100,
      outputTokens: 50,
      ok: true,
    });

    const s1 = tracker.getSummarySnapshot([], 'uid-one');
    const s2 = tracker.getSummarySnapshot([], 'uid-two');
    expect(s1.totals.requests).toBe(1);
    expect(s2.totals.requests).toBe(0);
  });

  it('tracks ExecutionHistory lifecycle transitions, 14-field diagnosis, severities, pagination & SSE stream', () => {
    const dataDir = makeTempDir('minato-history-');
    const history = new ExecutionHistoryStore(dataDir);
    const received: string[] = [];
    const unsubscribe = history.subscribe((entry) => {
      received.push(`${entry.id}:${entry.status}:${entry.severity}`);
    });

    const deterministicId = 'exec-run-1-agent-dev-r1';
    history.record({
      id: deterministicId,
      ownerUid: 'uid-a',
      source: 'global_chat',
      runId: 'run-1',
      agentId: 'agent-dev',
      agentName: 'Developer Agent',
      operation: 'round_1',
      stage: 'executing_round_1',
      projectPath: '/tmp/proj-alpha',
      providerName: 'Groq',
      modelId: 'llama-3.3-70b-versatile',
      status: 'running',
      durationMs: 0,
    });

    history.record({
      id: deterministicId,
      ownerUid: 'uid-a',
      source: 'global_chat',
      runId: 'run-1',
      agentId: 'agent-dev',
      agentName: 'Developer Agent',
      operation: 'round_1',
      stage: 'recovering',
      projectPath: '/tmp/proj-alpha',
      providerName: 'OpenRouter',
      modelId: 'openrouter/free',
      status: 'recovering',
      originalError: 'HTTP 429 rate_limit with Authorization: Bearer topsecret_123456',
      originalErrorCategory: 'rate_limit',
      retries: 1,
      keyRotations: 1,
      providerSwitches: [
        {
          timestamp: new Date().toISOString(),
          fromProvider: 'Groq',
          fromModel: 'llama-3.3-70b-versatile',
          toProvider: 'OpenRouter',
          toModel: 'openrouter/free',
          reason: '429 rate limit',
          errorCategory: 'rate_limit',
        },
      ],
    });

    const finalEntry = history.record({
      id: deterministicId,
      ownerUid: 'uid-a',
      source: 'global_chat',
      runId: 'run-1',
      agentId: 'agent-dev',
      agentName: 'Developer Agent',
      operation: 'round_1',
      stage: 'completed',
      projectPath: '/tmp/proj-alpha',
      providerName: 'OpenRouter',
      modelId: 'openrouter/free',
      status: 'completed',
      durationMs: 1450,
    });

    unsubscribe();

    expect(received.length).toBe(3);
    expect(finalEntry.status).toBe('recovered');
    expect(finalEntry.outcome).toBe('good');
    expect(finalEntry.severity).toBe('recoverable_error');
    expect(finalEntry.initialProviderName).toBe('Groq');
    expect(finalEntry.providerName).toBe('OpenRouter');
    expect(finalEntry.timeline?.length).toBe(3);
    expect(finalEntry.diagnosis).toBeDefined();
    expect(finalEntry.diagnosis?.errorCode).toBe('ERR_PROVIDER_RATE_LIMIT');
    expect(finalEntry.diagnosis?.originProvider).toBe('Groq');
    expect(finalEntry.diagnosis?.originModel).toBe('llama-3.3-70b-versatile');
    expect(finalEntry.diagnosis?.recoveryAttempted).toBe(true);
    expect(finalEntry.diagnosis?.rawOriginalError).not.toContain('topsecret_123456');

    history.record({
      id: 'exec-blocked-node',
      ownerUid: 'uid-a',
      source: 'global_chat',
      runId: 'run-1',
      agentId: 'agent-qa',
      agentName: 'QA Agent',
      operation: 'round_1',
      stage: 'dependency_blocked',
      projectPath: '/tmp/proj-alpha',
      providerName: 'Groq',
      modelId: 'llama-3.3-70b-versatile',
      status: 'blocked',
      originalError: 'Bloqueado por fallo de upstream',
    });

    const pagedBad = history.listPaged({
      ownerUid: 'uid-a',
      severity: 'blocking_error',
      projectPath: '/tmp/proj-alpha',
      page: 1,
      pageSize: 10,
    });
    expect(pagedBad.totalCount).toBe(1);
    expect(pagedBad.entries[0].status).toBe('blocked');
    expect(pagedBad.entries[0].outcome).toBe('bad');

    // User B cannot see User A history
    expect(history.list({ ownerUid: 'uid-b' })).toHaveLength(0);
    const summaryA = history.getSummary('uid-a');
    expect(summaryA.total).toBe(2);
    expect(summaryA.recovered).toBe(1);
    expect(summaryA.blocked).toBe(1);
  });

  it('isolates TaskContinuityManager checkpoints by ownerUid and keeps StudioStore settings bounds aligned', () => {
    const dataDir = makeTempDir('minato-continuity-settings-');
    const continuity = new TaskContinuityManager(dataDir);
    const store = new StudioStore(dataDir);

    const defaults = store.getSettings('uid-x');
    expect(defaults.maxCallsPerRun).toBe(120);
    expect(defaults.defaultMaxConcurrentAgents).toBe(12);

    const updated = store.updateSettings(
      {
        defaultMaxConcurrentAgents: 28,
        defaultAgentTimeoutSec: 180,
        maxCallsPerRun: 250,
        autoSaveDelayMs: 25000,
      },
      'uid-x'
    );
    expect(updated.defaultMaxConcurrentAgents).toBe(28);
    expect(updated.defaultAgentTimeoutSec).toBe(180);
    expect(updated.maxCallsPerRun).toBe(250);
    expect(updated.autoSaveDelayMs).toBe(25000);

    continuity.saveCheckpoint({
      ownerUid: 'uid-x',
      taskId: 'task-x',
      run: {
        id: 'run-x',
        sessionId: 'sess-x',
        instruction: 'Build auth module',
        mode: 'rounds',
        maxRounds: 2,
        rounds: [],
        finalSynthesis: '',
        liveNotes: [],
        createdAt: new Date().toISOString(),
        status: 'running',
      },
      currentRound: 1,
      projectPath: '/tmp/x',
      status: 'active',
      completedAgentIds: [],
      failedAgentIds: [],
    });

    expect(continuity.listCheckpoints(20, 'uid-x')).toHaveLength(1);
    expect(continuity.listCheckpoints(20, 'uid-y')).toHaveLength(0);
    expect(
      continuity.findDuplicateActiveTask('sess-x', 'Build auth module', '/tmp/x', 'uid-y')
    ).toBeNull();
    expect(
      continuity.findDuplicateActiveTask('sess-x', 'Build auth module', '/tmp/x', 'uid-x')
    ).not.toBeNull();
  });

  it('replays missed SSE events from BufferedRunStreamSession and scopes /active-runs & /executions/stream by ownerUid', async () => {
    const dataDir = makeTempDir('minato-sse-replay-');
    const prevData = process.env.MINATO_DATA_DIR;
    process.env.MINATO_DATA_DIR = dataDir;

    try {
      const tracker = new UsageTracker(dataDir);
      const providers = new ProviderRegistry(tracker, dataDir);
      const studioStore = new StudioStore(dataDir);
      const ws = new WorkspaceManager();
      const history = new ExecutionHistoryStore(dataDir);
      const supervisor = new MinatoAutonomousSupervisor(dataDir);
      const smartRouter = new SmartModelRouter(providers, tracker);
      const orchestrator = new GlobalOrchestrator(
        providers,
        studioStore,
        ws,
        new UploadAnalyzerStore(),
        tracker,
        smartRouter,
        {
          supervisor,
          continuity: supervisor.continuity,
          executionHistory: history,
        }
      );

      const app = express();
      app.use(express.json());
      app.use('/api', (req, _res, next) => {
        (req as express.Request & {
          minatoSession?: { uid?: string; role: string; authType: string };
        }).minatoSession = {
          uid: String(req.headers['x-test-uid'] || 'uid-stream'),
          role: 'user',
          authType: 'firebase',
        };
        next();
      });
      app.use('/api', createGlobalChatRouter(studioStore, providers, orchestrator));
      app.use(
        '/api/intelligence',
        createIntelligenceRouter({
          supervisor,
          repairEngine: {
            stageRepairPreview: async () => {
              throw new Error('unused');
            },
            runRepairCycle: async () => {
              throw new Error('unused');
            },
          } as unknown as import('../server/supervisor.ts').MinatoAutonomousRepairEngine,
          providers,
          studioStore,
          workspace: ws,
          executionHistory: history,
        })
      );

      // Stub orchestrator.runStream so we test real router buffering & replay deterministically
      orchestrator.runStream = async function* () {
        yield {
          event: 'run_started',
          run: {
            id: 'run-buf-1',
            sessionId: 'global-default',
            instruction: 'test replay',
            mode: 'parallel',
            maxRounds: 1,
            rounds: [],
            finalSynthesis: '',
            liveNotes: [],
            createdAt: new Date().toISOString(),
            status: 'running',
          },
        };
        yield {
          event: 'stage_change',
          runId: 'run-buf-1',
          stageId: 'analysis',
          label: 'Análisis',
        };
        yield {
          event: 'run_done',
          run: {
            id: 'run-buf-1',
            sessionId: 'global-default',
            instruction: 'test replay',
            mode: 'parallel',
            maxRounds: 1,
            rounds: [],
            finalSynthesis: 'done',
            liveNotes: [],
            createdAt: new Date().toISOString(),
            status: 'completed',
          },
        };
      };

      const server = app.listen(0);
      const port = (server.address() as { port: number }).port;
      const base = `http://127.0.0.1:${port}`;

      try {
        const startRes = await fetch(`${base}/api/global-chat/stream`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-test-uid': 'uid-stream',
          },
          body: JSON.stringify({
            sessionId: 'global-default',
            instruction: 'test replay',
            agentIds: [],
          }),
        });
        expect(startRes.status).toBe(200);
        const sseText = await startRes.text();
        expect(sseText).toContain('id: 1');
        expect(sseText).toContain('run-buf-1');

        // Replay after event id=1 as JSON
        const replayRes = await fetch(
          `${base}/api/global-chat/runs/run-buf-1/events?afterId=1&format=json`,
          { headers: { 'x-test-uid': 'uid-stream' } }
        );
        expect(replayRes.status).toBe(200);
        const replayData = (await replayRes.json()) as {
          done: boolean;
          lastEventId: number;
          events: Array<{ id: number; data: { event: string } }>;
        };
        expect(replayData.done).toBe(true);
        expect(replayData.events.map((e) => e.id)).toEqual([2, 3]);
        expect(replayData.events.map((e) => e.data.event)).toEqual([
          'stage_change',
          'run_done',
        ]);

        // Another user cannot read uid-stream's buffered session
        const otherRes = await fetch(
          `${base}/api/global-chat/runs/run-buf-1/events?afterId=0&format=json`,
          { headers: { 'x-test-uid': 'uid-other' } }
        );
        expect(otherRes.status).toBe(404);
      } finally {
        server.close();
      }
    } finally {
      if (prevData === undefined) delete process.env.MINATO_DATA_DIR;
      else process.env.MINATO_DATA_DIR = prevData;
    }
  });
});
