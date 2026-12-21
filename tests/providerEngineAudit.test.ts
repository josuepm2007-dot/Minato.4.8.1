import dns from 'node:dns/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConversationStore } from '../server/conversations.ts';
import {
  encryptSecretForUser,
  isAnyEncryptedSecret,
  tryDecryptSecretForUser,
} from '../server/credentialService.ts';
import { UploadAnalyzerStore } from '../server/fileAnalyzer.ts';
import { GlobalOrchestrator } from '../server/orchestrator.ts';
import { ProviderRegistry } from '../server/providers.ts';
import { computeKeyId } from '../server/resilience/keyEngine.ts';
import { createChatAndFilesRouter } from '../server/routes/chat.ts';
import { createProvidersRouter } from '../server/routes/providers.ts';
import { StudioStore } from '../server/studioStore.ts';
import { UsageTracker } from '../server/usageTracker.ts';
import { MAX_KEYS_PER_PROVIDER, providerRotateKeySchema } from '../server/validation.ts';
import { WorkspaceManager } from '../server/workspace.ts';
import {
  confirmZkVaultCreation,
  initiateZkVaultCreation,
  lockZkVault,
  resetZkVaultStateForTests,
  unlockZkVaultWithPassphrase,
} from '../server/zeroKnowledgeVault.ts';

function fakeKey(prefix: string, idx: number): string {
  return `FAKE_MINATO_${prefix}_${String(idx).padStart(4, '0')}`;
}

function makeJsonResponse(
  status: number,
  body: unknown,
  headers?: Record<string, string>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...(headers || {}),
    },
  });
}

function getAuthToken(init?: RequestInit): string {
  const hdrs = init?.headers;
  if (!hdrs) return '';
  if (typeof (hdrs as Headers).get === 'function') {
    return (hdrs as Headers).get('authorization') || '';
  }
  const rec = hdrs as Record<string, string>;
  return rec.authorization || rec.Authorization || '';
}

function createAuditHarness() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-prov-audit-'));
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-prov-audit-ws-'));
  const prevData = process.env.MINATO_DATA_DIR;
  process.env.MINATO_DATA_DIR = dataDir;

  const tracker = new UsageTracker(dataDir);
  const providers = new ProviderRegistry(tracker, dataDir);
  const studioStore = new StudioStore(dataDir);
  const ws = new WorkspaceManager();
  ws.authorizeProject(wsDir);

  return {
    dataDir,
    wsDir,
    tracker,
    providers,
    studioStore,
    ws,
    cleanup: () => {
      if (prevData === undefined) delete process.env.MINATO_DATA_DIR;
      else process.env.MINATO_DATA_DIR = prevData;
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    },
  };
}

function seedProviderWithNKeys(
  providers: ProviderRegistry,
  name: string,
  url: string,
  model: string,
  count: number,
  prefix: string,
  priority = 10,
  ownerUid?: string
) {
  providers.upsert(
    name,
    {
      type: 'openai_compatible',
      url,
      model,
      key: fakeKey(prefix, 1),
      backupKeys: Array.from({ length: Math.max(0, count - 1) }, (_, i) => ({
        label: `${prefix} Key ${i + 2}`,
        key: fakeKey(prefix, i + 2),
        exhausted: false,
        enabled: true,
        priority: 1,
        weight: 1,
      })),
      enabled: true,
      priority,
    },
    ownerUid
  );
}

describe('MINATO Provider Engine Audit — Scenarios A–N, Vault Round-Trip & Global Integration', () => {
  let dnsSpy: ReturnType<typeof vi.spyOn>;
  let origFetch: typeof globalThis.fetch;

  beforeEach(() => {
    resetZkVaultStateForTests();
    dnsSpy = vi
      .spyOn(dns, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    origFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    dnsSpy.mockRestore();
    resetZkVaultStateForTests();
  });

  it('Scenarios A–E: supports pools of 1, 5, 20, and 100 fake keys, and rejects the 101st key via service and HTTP without altering the first 100', async () => {
    expect(MAX_KEYS_PER_PROVIDER).toBe(100);
    const h = createAuditHarness();
    const app = express();
    app.use(express.json());
    app.use('/api/providers', createProvidersRouter(h.providers, h.studioStore));
    const server = app.listen(0);

    try {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const base = `http://127.0.0.1:${port}/api/providers`;

      // A. 1 key
      seedProviderWithNKeys(h.providers, 'Groq', 'https://api.groq.com/openai/v1', 'openai/gpt-oss-120b', 1, 'A1');
      let pub = h.providers.listPublic().find((p) => p.name === 'Groq')!;
      expect((pub.hasKey ? 1 : 0) + (pub.backupKeys?.length || 0)).toBe(1);

      // B. 5 keys
      seedProviderWithNKeys(h.providers, 'Groq', 'https://api.groq.com/openai/v1', 'openai/gpt-oss-120b', 5, 'B5');
      pub = h.providers.listPublic().find((p) => p.name === 'Groq')!;
      expect((pub.hasKey ? 1 : 0) + (pub.backupKeys?.length || 0)).toBe(5);

      // C. 20 keys
      seedProviderWithNKeys(h.providers, 'Groq', 'https://api.groq.com/openai/v1', 'openai/gpt-oss-120b', 20, 'C20');
      pub = h.providers.listPublic().find((p) => p.name === 'Groq')!;
      expect((pub.hasKey ? 1 : 0) + (pub.backupKeys?.length || 0)).toBe(20);

      // D. 100 keys (1 primary + 99 backups)
      seedProviderWithNKeys(h.providers, 'Groq', 'https://api.groq.com/openai/v1', 'openai/gpt-oss-120b', 100, 'D100');
      pub = h.providers.listPublic().find((p) => p.name === 'Groq')!;
      expect(pub.hasKey).toBe(true);
      expect(pub.backupKeys?.length).toBe(99);
      const snapshotBeforeIds = [pub.primaryKeyId, ...(pub.backupKeys || []).map((b) => b.id)];
      expect(snapshotBeforeIds).toHaveLength(100);

      // Duplicate key should NOT be rejected as #101 (it is ignored as already present)
      const dupAdd = h.providers.addProviderKeys('Groq', [{ label: 'Dup', key: fakeKey('D100', 50) }]);
      expect((dupAdd.hasKey ? 1 : 0) + (dupAdd.backupKeys?.length || 0)).toBe(100);

      // E. Reject 101st distinct key cleanly via direct service call
      expect(() =>
        h.providers.addProviderKeys('Groq', [{ label: 'Overflow 101', key: fakeKey('OVER', 101) }])
      ).toThrow(/100/);

      // E. Reject 101st distinct key cleanly via HTTP POST /api/providers/Groq/keys
      const overRes = await origFetch(`${base}/Groq/keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          keys: [{ label: 'Overflow HTTP 101', key: fakeKey('OVER_HTTP', 101) }],
        }),
      });
      expect(overRes.status).toBe(400);
      const overText = await overRes.text();
      expect(overText).toContain('100');
      expect(overText).not.toContain(fakeKey('OVER_HTTP', 101));

      // Verify first 100 keys remained completely intact and unmodified
      const pubAfter = h.providers.listPublic().find((p) => p.name === 'Groq')!;
      const snapshotAfterIds = [pubAfter.primaryKeyId, ...(pubAfter.backupKeys || []).map((b) => b.id)];
      expect(snapshotAfterIds).toEqual(snapshotBeforeIds);

      // Verify rotateKey with archiveOldKey=true does NOT silently drop key #100
      expect(() =>
        h.providers.rotateKey('Groq', {
          newKey: fakeKey('ROTATE', 999),
          archiveOldKey: true,
        })
      ).toThrow(/100/);

      // Verify backupIndex off-by-one validation (99 valid, 100 rejected)
      expect(() =>
        providerRotateKeySchema.parse({ name: 'Groq', backupIndex: 99 })
      ).not.toThrow();
      expect(() =>
        providerRotateKeySchema.parse({ name: 'Groq', backupIndex: 100 })
      ).toThrow();
    } finally {
      server.close();
      h.cleanup();
    }
  });

  it('Scenarios F–I: differentiates HTTP 429, 401, 403 (non-invalidKeys fleet count + temp isolation), 500 and timeout without losing keys', async () => {
    const h = createAuditHarness();
    try {
      h.providers.updateResilienceBudget({
        circuitBreakerThreshold: 2,
        circuitBreakerCooldownMs: 10_000,
      });
      h.providers.upsert('Groq', {
        type: 'openai_compatible',
        url: 'https://api.groq.com/openai/v1',
        model: 'openai/gpt-oss-120b',
        key: fakeKey('ERR', 1),
        backupKeys: [
          { label: 'ERR K2', key: fakeKey('ERR', 2), exhausted: false, enabled: true, priority: 2, weight: 1 },
          { label: 'ERR K3', key: fakeKey('ERR', 3), exhausted: false, enabled: true, priority: 3, weight: 1 },
          { label: 'ERR K4', key: fakeKey('ERR', 4), exhausted: false, enabled: true, priority: 4, weight: 1 },
          { label: 'ERR K5', key: fakeKey('ERR', 5), exhausted: false, enabled: true, priority: 5, weight: 1 },
        ],
        enabled: true,
        priority: 10,
      });
      const k1 = fakeKey('ERR', 1); // 429
      const k2 = fakeKey('ERR', 2); // 401
      const k3 = fakeKey('ERR', 3); // 403
      const k4 = fakeKey('ERR', 4); // 500
      const k5 = fakeKey('ERR', 5); // OK

      const attempts: string[] = [];
      globalThis.fetch = vi.fn(async (_input, init) => {
        const auth = getAuthToken(init);
        attempts.push(auth);
        if (auth.includes(k1)) return makeJsonResponse(429, { error: 'rate limit' }, { 'retry-after': '12' });
        if (auth.includes(k2)) return makeJsonResponse(401, { error: 'invalid_api_key' });
        if (auth.includes(k3)) return makeJsonResponse(403, { error: 'permission_denied for model' });
        if (auth.includes(k4)) return makeJsonResponse(500, { error: 'internal server error' });
        return makeJsonResponse(200, {
          choices: [{ message: { content: 'OK desde K5' } }],
        });
      });

      const res = await h.providers.ask(
        [{ role: 'user', content: 'Prueba F-I' }],
        'Groq',
        { allowProviderFallback: false, freeModeOnly: false }
      );
      expect(res.provider).toBe('Groq');
      expect(res.response).toContain('K5');
      expect(attempts.length).toBe(5);
      expect(new Set(attempts).size).toBe(5);

      const overview = h.providers.getResilienceOverview();
      const groqSnap = overview.providers.find((p) => p.providerName === 'Groq')!;
      expect(groqSnap.totalKeys).toBe(5);
      expect(groqSnap.rateLimitedKeys).toBe(1);
      expect(groqSnap.invalidKeys).toBe(1); // ONLY HTTP 401
      expect(groqSnap.permissionDeniedKeys).toBe(1); // ONLY HTTP 403
      expect(groqSnap.unavailableKeys).toBe(1); // HTTP 500
      expect(groqSnap.availableKeys).toBe(1); // K5
      // Fleet-wide invalidKeys MUST NOT conflate HTTP 403 permission errors with HTTP 401 invalid keys
      expect(overview.fleetSummary.invalidKeys).toBe(1);

      // Timeout error on K5 -> classified as service_unavailable/timeout, NOT invalid_key
      const k5Id = computeKeyId(k5);
      const timeoutErr = new Error('Request timed out after 30000ms');
      timeoutErr.name = 'AbortError';
      const timeoutClass = h.providers.keyPool.releaseLease('Groq', k5Id, {
        ok: false,
        latencyMs: 30_000,
        error: timeoutErr,
      });
      expect(timeoutClass?.keyAction).toBe('service_unavailable');
      expect(h.providers.keyPool.getKeyHealth('Groq', k5Id)?.status).toBe('service_unavailable');

      // Second consecutive transient failure opens circuit breaker
      h.providers.keyPool.releaseLease('Groq', k5Id, {
        ok: false,
        latencyMs: 1_200,
        httpStatus: 503,
        error: new Error('Service unavailable'),
      });
      expect(h.providers.keyPool.getKeyHealth('Groq', k5Id)?.circuitState).toBe('open');
    } finally {
      h.cleanup();
    }
  }, 15_000);

  it('Scenarios J, K, L & N: handles total provider failure, falls back to 2nd provider, auto-recovers 429/403/503 after cooldown, and never loops infinitely', async () => {
    const h = createAuditHarness();
    try {
      seedProviderWithNKeys(h.providers, 'Groq', 'https://api.groq.com/openai/v1', 'openai/gpt-oss-120b', 4, 'ALLFAIL', 10);
      seedProviderWithNKeys(h.providers, 'Cerebras', 'https://api.cerebras.ai/v1', 'gpt-oss-120b', 2, 'FBK', 20);

      // Scenario J + N: all 4 Groq keys fail -> exact 4 unique attempts, NO infinite loop, clean error
      const groqCalls: string[] = [];
      globalThis.fetch = vi.fn(async (_input, init) => {
        groqCalls.push(getAuthToken(init));
        return makeJsonResponse(429, { error: 'rate limit all keys' }, { 'retry-after': '5' });
      });

      await expect(
        h.providers.ask([{ role: 'user', content: 'Solo Groq' }], 'Groq', {
          allowProviderFallback: false,
          freeModeOnly: false,
        })
      ).rejects.toThrow();
      expect(groqCalls.length).toBe(4);
      expect(new Set(groqCalls).size).toBe(4);

      // Mark one Groq key 403 and confirm automatic recovery after cooldown expires (Scenario L)
      const k1Id = computeKeyId(fakeKey('ALLFAIL', 1));
      h.providers.keyPool.releaseLease('Groq', k1Id, {
        ok: false,
        latencyMs: 30,
        httpStatus: 403,
        error: new Error('permission_denied'),
      });
      expect(h.providers.keyPool.getKeyHealth('Groq', k1Id)?.status).toBe('insufficient_permissions');

      // Scenario K: while all Groq keys are cooling down, fallback switches cleanly to Cerebras
      let cerebrasPayload = '';
      globalThis.fetch = vi.fn(async (input, init) => {
        const url = String(input);
        if (url.includes('groq.com')) {
          return makeJsonResponse(429, { error: 'should skip cooling pool' });
        }
        cerebrasPayload = String(init?.body || '');
        return makeJsonResponse(200, {
          choices: [{ message: { content: 'Resuelto por Cerebras' } }],
        });
      });

      const fbRes = await h.providers.ask(
        [{ role: 'user', content: 'FALLBACK_CTX_TOKEN' }],
        'Groq',
        { allowProviderFallback: true, freeModeOnly: false }
      );
      expect(fbRes.provider).toBe('Cerebras');
      expect(fbRes.response).toContain('Cerebras');
      expect(cerebrasPayload).toContain('FALLBACK_CTX_TOKEN');

      // Scenario L: advance clock past 429 & 403 cooldowns -> ALL 4 Groq keys recover automatically!
      const recovered = h.providers.keyPool.reconcileRecoveredKeys(Date.now() + 15 * 60_000);
      expect(recovered.length).toBeGreaterThanOrEqual(4);
      expect(h.providers.hasHealthyKey('Groq')).toBe(true);
    } finally {
      h.cleanup();
    }
  }, 15_000);

  it('Scenario M: 20 concurrent requests across a 100-key pool keep consistent states, distribute load, and leak zero activeLeases', async () => {
    const h = createAuditHarness();
    try {
      seedProviderWithNKeys(h.providers, 'Groq', 'https://api.groq.com/openai/v1', 'openai/gpt-oss-120b', 100, 'CONC');
      const hitKeys = new Set<string>();

      globalThis.fetch = vi.fn(async (_input, init) => {
        hitKeys.add(getAuthToken(init));
        await new Promise((r) => setTimeout(r, 15));
        return makeJsonResponse(200, {
          choices: [{ message: { content: 'Concurrent OK' } }],
        });
      });

      const responses = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          h.providers.ask([{ role: 'user', content: `Concurrent #${i}` }], 'Groq', {
            allowProviderFallback: false,
            freeModeOnly: false,
          })
        )
      );

      expect(responses).toHaveLength(20);
      expect(hitKeys.size).toBeGreaterThanOrEqual(15); // Distributed across unlocked healthy keys!

      const snap = h.providers.getResilienceOverview().providers.find((p) => p.providerName === 'Groq')!;
      expect(snap.totalKeys).toBe(100);
      expect(snap.inUseKeys).toBe(0);
      expect(snap.totalRequests).toBe(20);
      expect(snap.totalErrors).toBe(0);
    } finally {
      h.cleanup();
    }
  }, 20_000);

  it('Zero-Knowledge Vault & Firestore envelope round-trip: encrypts fake key, verifies zero plaintext in persisted doc, decrypts after re-unlock, and enforces UID isolation', async () => {
    const uidA = 'uid-audit-zk-alpha';
    const uidB = 'uid-audit-zk-beta';
    const passphraseA = 'MinatoTestPass!2026#Alpha';
    const rawFakeSecret = 'FAKE_MINATO_ZK_SECRET_KEY_987654';

    // 1. Create & confirm ZK Vault for User A (in memory, ZERO real Firestore writes)
    const initiated = await initiateZkVaultCreation({ uid: uidA, passphrase: passphraseA });
    const confirmed = await confirmZkVaultCreation({
      uid: uidA,
      pendingToken: initiated.pendingToken,
      savedConfirmation: true,
      recoveryCodeCheck: initiated.recoveryCode,
    });
    const storedEnvelope = confirmed.envelope;

    // 2. Encrypt fake API Key under User A's unlocked UMK
    const sealed = encryptSecretForUser(rawFakeSecret, uidA);
    expect(isAnyEncryptedSecret(sealed)).toBe(true);
    expect(sealed.startsWith('enc:v3:')).toBe(true);

    // 3. Simulated Firestore provider document payload
    const simulatedFirestoreDoc = {
      name: 'Groq',
      ownerId: uidA,
      url: 'https://api.groq.com/openai/v1',
      model: 'openai/gpt-oss-120b',
      sealedKey: sealed,
      backupKeys: [],
      enabled: true,
      priority: 10,
    };
    const serializedDoc = JSON.stringify(simulatedFirestoreDoc);
    expect(serializedDoc).not.toContain(rawFakeSecret);
    expect(serializedDoc).toContain('enc:v3:');

    // 4. Lock vault -> decryption must fail while locked
    lockZkVault(uidA);
    const lockedRes = tryDecryptSecretForUser(sealed, uidA);
    expect(lockedRes.ok).toBe(false);

    // 5. Wrong UID cannot decrypt even when User A unlocks
    await unlockZkVaultWithPassphrase({
      uid: uidA,
      passphrase: passphraseA,
      envelope: storedEnvelope,
    });
    const crossUidRes = tryDecryptSecretForUser(sealed, uidB);
    expect(crossUidRes.ok).toBe(false);

    // 6. Authorized User A decrypts and matches original fake secret
    const okRes = tryDecryptSecretForUser(sealed, uidA);
    expect(okRes.ok).toBe(true);
    expect(okRes.value).toBe(rawFakeSecret);
  });

  it('Global Integration: Chat IA route and GlobalOrchestrator both execute via central ProviderRegistry key rotation engine', async () => {
    const h = createAuditHarness();
    const app = express();
    app.use(express.json());
    const conversations = new ConversationStore();
    const uploadStore = new UploadAnalyzerStore();
    app.use('/api', createChatAndFilesRouter(conversations, h.providers, h.ws, uploadStore, h.studioStore));
    const server = app.listen(0);

    try {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      seedProviderWithNKeys(h.providers, 'Groq', 'https://api.groq.com/openai/v1', 'openai/gpt-oss-120b', 2, 'GLOBAL');
      const k1 = fakeKey('GLOBAL', 1);
      const k2 = fakeKey('GLOBAL', 2);

      // Chat IA route: K1 returns 429 -> rotates to K2 and streams response
      const chatAuths: string[] = [];
      globalThis.fetch = vi.fn(async (_input, init) => {
        const auth = getAuthToken(init);
        chatAuths.push(auth);
        if (auth.includes(k1)) {
          return makeJsonResponse(429, { error: 'rate limit chat' }, { 'retry-after': '1' });
        }
        return makeJsonResponse(200, {
          choices: [{ message: { content: 'Chat IA rotado con K2' } }],
        });
      });

      const chatRes = await origFetch(`http://127.0.0.1:${port}/api/chat/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'Groq',
          message: 'Hola rotación',
          allowProviderFallback: false,
          clientManaged: true,
          history: [],
        }),
      });
      expect(chatRes.status).toBe(200);
      const sseBody = await chatRes.text();
      expect(sseBody).toContain('K2');
      expect(chatAuths.some((a) => a.includes(k1))).toBe(true);
      expect(chatAuths.some((a) => a.includes(k2))).toBe(true);

      // Reset health & verify GlobalOrchestrator also routes through the same KeyPoolManager
      h.providers.resetProviderHealth('Groq');
      const orch = new GlobalOrchestrator(h.providers, h.studioStore, h.ws, uploadStore, h.tracker);
      const orchAuths: string[] = [];
      globalThis.fetch = vi.fn(async (_input, init) => {
        const auth = getAuthToken(init);
        orchAuths.push(auth);
        if (auth.includes(k1)) {
          return makeJsonResponse(429, { error: 'rate limit orchestrator' }, { 'retry-after': '1' });
        }
        return makeJsonResponse(200, {
          choices: [{ message: { content: 'Orquestador completado con K2' } }],
        });
      });

      const firstAgent = h.studioStore.listAgents()[0];
      const events: Array<{ event: string }> = [];
      for await (const ev of orch.runStream({
        instruction: 'Planifica un saludo breve',
        agentIds: firstAgent ? [firstAgent.id] : [],
        mode: 'parallel',
        maxRounds: 1,
        orchestratorProvider: 'Groq',
        allowWorkspaceWrite: false,
        freeModeOnly: false,
      })) {
        events.push({ event: ev.event });
      }
      expect(orchAuths.some((a) => a.includes(k2))).toBe(true);
      expect(events.length).toBeGreaterThan(0);

      // Verify zero raw fake keys leaked in resilience overview or persisted state file
      const overviewText = JSON.stringify(h.providers.getResilienceOverview());
      const stateFile = fs.readFileSync(path.join(h.dataDir, 'key-pool-state.json'), 'utf-8');
      expect(overviewText).not.toContain(k1);
      expect(overviewText).not.toContain(k2);
      expect(stateFile).not.toContain(k1);
      expect(stateFile).not.toContain(k2);
    } finally {
      server.close();
      h.cleanup();
    }
  }, 20_000);
});
