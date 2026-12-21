import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  encryptSecretForUser,
  resetVaultCacheForTest,
} from '../server/credentialService.ts';
import { ErrorRecoveryEngine } from '../server/autonomous/errorRecovery.ts';
import { TaskMemoryStore } from '../server/autonomous/taskMemory.ts';
import { ExecutionHistoryStore } from '../server/executionHistory.ts';
import {
  PROVIDER_PRESETS,
  ProviderRegistry,
} from '../server/providers.ts';
import { KeyPoolManager } from '../server/resilience/keyEngine.ts';
import {
  confirmZkVaultCreation,
  initiateZkVaultCreation,
  lockZkVault,
  resetZkVaultStateForTests,
} from '../server/zeroKnowledgeVault.ts';

const TEST_KDF = { N: 4096, r: 8, p: 1, keyLen: 32 };

function makeTempRoot(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('MINATO 4.8.0 — Master Audit Repairs (Errors, Vault, Rotation, Models, Recovery)', () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    resetZkVaultStateForTests();
    resetVaultCacheForTest();
  });

  afterEach(() => {
    resetZkVaultStateForTests();
    resetVaultCacheForTest();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup
      }
    }
  });

  it('classifies provider telemetry errors granularly instead of dumping into ERR_PROVIDER_EXECUTION', () => {
    const dir = makeTempRoot('minato-hist-audit-');
    tempDirs.push(dir);
    const history = new ExecutionHistoryStore(dir);
    const registry = new ProviderRegistry();
    registry.setExecutionHistory(history);

    const emit = (overrides: Record<string, unknown>) => {
      (
        registry as unknown as {
          recordCredentialTelemetry: (p: Record<string, unknown>) => void;
        }
      ).recordCredentialTelemetry({
        ownerUid: 'audit-u1',
        operation: 'provider_chat',
        providerName: 'TestProvider',
        modelId: 'test-model',
        status: 'failed',
        authStage: 'provider_inference',
        decryptOutcome: 'ok',
        authOutcome: 'blocked',
        ...overrides,
      });
    };

    emit({ httpStatus: 429, originalError: 'HTTP 429 Too many requests (TPM)' });
    emit({ httpStatus: 402, originalError: 'HTTP 402 créditos Pollen insuficientes' });
    emit({ httpStatus: 410, originalError: 'HTTP 410 Gone retirado oficialmente' });
    emit({ httpStatus: 404, originalError: 'HTTP 404 model_not_found' });
    emit({ httpStatus: 401, originalError: 'HTTP 401 invalid_api_key' });
    emit({ httpStatus: 403, originalError: 'HTTP 403 permission_denied' });
    emit({ httpStatus: 503, originalError: 'HTTP 503 overloaded high demand' });
    emit({ originalError: 'connect ECONNREFUSED 127.0.0.1:11434' });
    emit({ httpStatus: 408, originalError: 'HTTP 408 timeout' });
    emit({ httpStatus: 413, originalError: 'HTTP 413 context_length_exceeded' });
    emit({ decryptOutcome: 'vault_locked', originalError: 'Bóveda Zero-Knowledge bloqueada (requiere zktest123)' });

    const entries = history.list({ ownerUid: 'audit-u1', limit: 50 });
    const codes = entries.map((e) => e.diagnosis?.errorCode);

    expect(codes).toContain('ERR_PROVIDER_RATE_LIMIT');
    expect(codes).toContain('ERR_PROVIDER_QUOTA_EXHAUSTED');
    expect(codes).toContain('ERR_MODEL_RETIRED');
    expect(codes).toContain('ERR_MODEL_UNAVAILABLE');
    expect(codes).toContain('ERR_PROVIDER_AUTH_INVALID');
    expect(codes).toContain('ERR_PROVIDER_FORBIDDEN');
    expect(codes).toContain('ERR_PROVIDER_OVERLOADED');
    expect(codes).toContain('ERR_PROVIDER_OFFLINE');
    expect(codes).toContain('ERR_STREAM_TIMEOUT');
    expect(codes).toContain('ERR_CONTEXT_OVERFLOW');
    expect(codes).toContain('ERR_VAULT_LOCKED');
    expect(codes).not.toContain('ERR_PROVIDER_EXECUTION');

    const vaultEntry = entries.find((e) => e.diagnosis?.errorCode === 'ERR_VAULT_LOCKED');
    expect(vaultEntry?.severity).toBe('warning');
    expect(vaultEntry?.diagnosis?.canRetryAutomatically).toBe(false);
  });

  it('deduplicates ERR_VAULT_LOCKED once per locked vault keyId across 7 providers without touching ciphertext', async () => {
    const dir = makeTempRoot('minato-zk-dedup-');
    tempDirs.push(dir);
    const history = new ExecutionHistoryStore(dir);
    const registry = new ProviderRegistry();
    registry.setExecutionHistory(history);

    const uid = 'zk-dedup-user';
    const staged = await initiateZkVaultCreation({
      uid,
      passphrase: 'Synthetic-Audit-Passphrase-2026!',
      kdfParams: TEST_KDF,
    });
    const confirmed = await confirmZkVaultCreation({
      uid,
      pendingToken: staged.pendingToken,
      savedConfirmation: true,
      recoveryCodeCheck: staged.recoveryCode,
    });
    const keyId = confirmed.envelope.keyId;

    const providersToSeed = [
      'Groq',
      'Gemini',
      'Gemini AI Studio',
      'OpenRouter',
      'NVIDIA NIM',
      'Cohere',
      'Pollinations',
    ];
    const sealedMap = new Map<string, string>();
    for (const pName of providersToSeed) {
      const sealed = encryptSecretForUser(`sk-synthetic-${pName.toLowerCase().replace(/\s+/g, '-')}-99999`, uid);
      registry.upsert(
        pName,
        {
          type: 'openai_compatible',
          url: `https://example.invalid/${pName.toLowerCase().replace(/\s+/g, '-')}/v1/chat/completions`,
          model: 'test-model',
          sealedKey: sealed,
          enabled: true,
          priority: 1,
          preserveUnreadableSealedKey: true,
        },
        uid
      );
      const storedBeforeLock = (
        registry as unknown as {
          userProviders: Map<string, Map<string, { key: string }>>;
        }
      ).userProviders
        .get(uid)
        ?.get(pName)?.key;
      expect(storedBeforeLock).toBeTruthy();
      sealedMap.set(pName, storedBeforeLock!);
    }

    // Lock vault (keeps envelope intact, wipes RAM DEK — simulates backend restart)
    expect(lockZkVault(uid)).toBe(true);

    // Attempt to resolve all 7 locked providers
    for (const pName of providersToSeed) {
      expect(() =>
        (
          registry as unknown as {
            resolveTargetProviders: (p?: string, allowFallback?: boolean, uid?: string) => string[];
          }
        ).resolveTargetProviders(pName, false, uid)
      ).toThrow(/b[oó]veda|Zero-Knowledge|bloqueada|vault/i);
    }

    const vaultEntries = history
      .list({ ownerUid: uid, limit: 50 })
      .filter((e) => e.diagnosis?.errorCode === 'ERR_VAULT_LOCKED');

    // Deduplicated per locked vault keyId instead of spamming 7-14 duplicate critical errors!
    expect(vaultEntries.length).toBe(1);
    expect(vaultEntries[0].originalError).toContain(keyId);
    expect(vaultEntries[0].originalError).not.toContain('sk-synthetic-');

    // Verify all sealed keys remain 100% intact
    for (const pName of providersToSeed) {
      const raw = (
        registry as unknown as {
          userProviders: Map<string, Map<string, { key: string }>>;
        }
      ).userProviders
        .get(uid)
        ?.get(pName)?.key;
      expect(raw).toBe(sealedMap.get(pName));
    }
  });

  it('replaces retired NVIDIA NIM meta/llama-3.3-70b-instruct default with active model and clarifies Pollinations credits', () => {
    const registry = new ProviderRegistry();
    const catalog = registry.listModelCatalog(false);
    expect(PROVIDER_PRESETS['NVIDIA NIM'].model).toBe('nvidia/llama-3.1-nemotron-70b-instruct');
    expect(PROVIDER_PRESETS['NVIDIA NIM'].billingNote).toContain('410');
    expect(PROVIDER_PRESETS['Pollinations'].billingNote).toContain('Pollen');
    expect(
      catalog.some(
        (m) => m.providerName === 'NVIDIA NIM' && m.id === 'nvidia/llama-3.1-nemotron-70b-instruct'
      )
    ).toBe(true);
    expect(
      catalog.some(
        (m) => m.providerName === 'NVIDIA NIM' && m.id === 'meta/llama-3.3-70b-instruct'
      )
    ).toBe(false);
  });

  it('rotates cleanly across healthy backup keys on 429 and resolves scoped pool cooldown hints', () => {
    const dir = makeTempRoot('minato-pool-audit-');
    tempDirs.push(dir);
    const pool = new KeyPoolManager(dir);
    const poolName = 'Groq::u:user-scoped-123';
    const cfg = {
      type: 'openai_compatible' as const,
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'openai/gpt-oss-120b',
      key: 'gsk_primary_synthetic_0001',
      backupKeys: [
        { id: 'bkp-1', label: 'Respaldo 1', key: 'gsk_backup_synthetic_0002', enabled: true, priority: 2 },
      ],
      enabled: true,
      priority: 1,
    };

    const lease1 = pool.selectAndAcquireKey(poolName, cfg);
    expect(lease1).toBeTruthy();

    // First key hits 429 rate limit
    pool.releaseLease(poolName, lease1!.keyId, {
      ok: false,
      latencyMs: 120,
      httpStatus: 429,
      error: new Error('HTTP 429 Rate limit exceeded (TPM)'),
    });

    // Pool MUST STILL report healthy because backup key is intact!
    expect(pool.hasHealthyKey(poolName, cfg)).toBe(true);

    // Second acquire MUST rotate to backup key (different keyId)
    const lease2 = pool.selectAndAcquireKey(poolName, cfg);
    expect(lease2).toBeTruthy();
    expect(lease2!.keyId).not.toBe(lease1!.keyId);

    // Now backup key also hits 429 -> cooldown hint MUST resolve for scoped poolName
    pool.releaseLease(poolName, lease2!.keyId, {
      ok: false,
      latencyMs: 120,
      httpStatus: 429,
      error: new Error('HTTP 429 Rate limit exceeded'),
    });
    expect(pool.hasHealthyKey(poolName, cfg)).toBe(false);
    const hint = pool.getProviderCooldownHint(poolName, cfg);
    expect(hint).toBeTruthy();
    expect(hint?.category).toBe('rate_limit');
  });

  it('classifies all 14 error classes in ErrorRecoveryEngine and stops blind retries on non-retryable failures', () => {
    const dir = makeTempRoot('minato-recovery-audit-');
    tempDirs.push(dir);
    const memory = new TaskMemoryStore(dir);
    const engine = new ErrorRecoveryEngine({ taskMemory: memory });

    const cases: Array<[string, string, boolean]> = [
      ['ERR_VAULT_LOCKED Bóveda Zero-Knowledge bloqueada', 'vault_locked', false],
      ['HTTP 401 invalid_api_key', 'auth_invalid', false],
      ['HTTP 410 retirado oficialmente', 'model_retired', false],
      ['HTTP 404 model_not_found', 'model_unavailable', false],
      ['HTTP 402 créditos Pollen insuficientes', 'quota_exhausted', false],
      ['connect ECONNREFUSED 127.0.0.1:11434', 'service_offline', false],
      ['HTTP 413 context_length_exceeded', 'context_overflow', false],
      ['JSON inválido respuesta vacía', 'parsing_error', false],
      ['ERR_TOOL unavailable tool', 'tool_error', false],
      ['ENOSPC disk full write failed', 'persistence_error', false],
      ['HTTP 429 rate limit exceeded', 'rate_limit', true],
    ];

    for (const [msg, expectedClass, expectedRetry] of cases) {
      const diag = engine.diagnoseAndRecord({
        ownerUid: 'u-rec',
        engine: 'provider',
        agentName: 'AuditBot',
        error: new Error(msg),
        attempt: 0,
        maxRetries: 2,
      });
      expect(diag.errorClass).toBe(expectedClass);
      expect(diag.shouldRetry).toBe(expectedRetry);
    }

    // Repeated 429 signature >= 3 times MUST trigger loop detection and stop retries
    engine.diagnoseAndRecord({
      ownerUid: 'u-loop',
      engine: 'provider',
      agentName: 'AuditBot',
      error: new Error('HTTP 429 identical loop error'),
      attempt: 0,
      maxRetries: 2,
    });
    engine.diagnoseAndRecord({
      ownerUid: 'u-loop',
      engine: 'provider',
      agentName: 'AuditBot',
      error: new Error('HTTP 429 identical loop error'),
      attempt: 0,
      maxRetries: 2,
    });
    const third = engine.diagnoseAndRecord({
      ownerUid: 'u-loop',
      engine: 'provider',
      agentName: 'AuditBot',
      error: new Error('HTTP 429 identical loop error'),
      attempt: 0,
      maxRetries: 2,
    });
    expect(third.repeatedLoopDetected).toBe(true);
    expect(third.shouldRetry).toBe(false);
  });

  it('deduplicates ERR_VAULT_LOCKED across both unseal_sealedKey and resolveTargetProviders, isolates users, and resets only on clearVaultLockDedup(uid)', async () => {
    const dir = makeTempRoot('minato-zk-cross-');
    tempDirs.push(dir);
    const history = new ExecutionHistoryStore(dir);
    const registry = new ProviderRegistry();
    registry.setExecutionHistory(history);

    const uidA = 'zk-iso-user-a';
    const uidB = 'zk-iso-user-b';

    const stagedA = await initiateZkVaultCreation({ uid: uidA, passphrase: 'Synthetic-Audit-UserA-2026!', kdfParams: TEST_KDF });
    const confirmedA = await confirmZkVaultCreation({
      uid: uidA,
      pendingToken: stagedA.pendingToken,
      savedConfirmation: true,
      recoveryCodeCheck: stagedA.recoveryCode,
    });
    const stagedB = await initiateZkVaultCreation({ uid: uidB, passphrase: 'Synthetic-Audit-UserB-2026!', kdfParams: TEST_KDF });
    const confirmedB = await confirmZkVaultCreation({
      uid: uidB,
      pendingToken: stagedB.pendingToken,
      savedConfirmation: true,
      recoveryCodeCheck: stagedB.recoveryCode,
    });

    expect(confirmedA.envelope.keyId).not.toBe(confirmedB.envelope.keyId);

    const sealedA = encryptSecretForUser('sk-synthetic-user-a-00001', uidA);
    const sealedB = encryptSecretForUser('sk-synthetic-user-b-00002', uidB);

    registry.upsert(
      'Groq',
      {
        type: 'openai_compatible',
        url: 'https://example.invalid/groq/v1/chat/completions',
        model: 'test-model',
        sealedKey: sealedA,
        enabled: true,
        priority: 1,
        preserveUnreadableSealedKey: true,
      },
      uidA
    );
    registry.upsert(
      'OpenRouter',
      {
        type: 'openai_compatible',
        url: 'https://example.invalid/or/v1/chat/completions',
        model: 'test-model',
        sealedKey: sealedB,
        enabled: true,
        priority: 1,
        preserveUnreadableSealedKey: true,
      },
      uidB
    );

    expect(lockZkVault(uidA)).toBe(true);
    expect(lockZkVault(uidB)).toBe(true);

    // Hit BOTH unseal_sealedKey (via upsert) AND decrypt_stored_credential (via resolveTargetProviders) for User A
    registry.upsert(
      'Groq',
      {
        type: 'openai_compatible',
        url: 'https://example.invalid/groq/v1/chat/completions',
        model: 'test-model',
        sealedKey: sealedA,
        enabled: true,
        priority: 1,
        preserveUnreadableSealedKey: true,
      },
      uidA
    );
    expect(() =>
      (registry as unknown as { resolveTargetProviders: (p?: string, f?: boolean, u?: string) => string[] })
        .resolveTargetProviders('Groq', false, uidA)
    ).toThrow(/b[oó]veda|Zero-Knowledge|bloqueada|vault/i);

    // Hit User B too
    expect(() =>
      (registry as unknown as { resolveTargetProviders: (p?: string, f?: boolean, u?: string) => string[] })
        .resolveTargetProviders('OpenRouter', false, uidB)
    ).toThrow(/b[oó]veda|Zero-Knowledge|bloqueada|vault/i);

    const vaultEventsA1 = history.list({ ownerUid: uidA, limit: 50 }).filter((e) => e.diagnosis?.errorCode === 'ERR_VAULT_LOCKED');
    const vaultEventsB1 = history.list({ ownerUid: uidB, limit: 50 }).filter((e) => e.diagnosis?.errorCode === 'ERR_VAULT_LOCKED');
    expect(vaultEventsA1.length).toBe(1);
    expect(vaultEventsB1.length).toBe(1);
    expect((vaultEventsA1[0].metadata as Record<string, unknown>)?.vaultKeyId).toBe(confirmedA.envelope.keyId);
    expect((vaultEventsB1[0].metadata as Record<string, unknown>)?.vaultKeyId).toBe(confirmedB.envelope.keyId);

    // Unlock reset ONLY clears User A — User B stays deduplicated
    registry.clearVaultLockDedup(uidA);
    expect(() =>
      (registry as unknown as { resolveTargetProviders: (p?: string, f?: boolean, u?: string) => string[] })
        .resolveTargetProviders('Groq', false, uidA)
    ).toThrow(/b[oó]veda|Zero-Knowledge|bloqueada|vault/i);
    expect(() =>
      (registry as unknown as { resolveTargetProviders: (p?: string, f?: boolean, u?: string) => string[] })
        .resolveTargetProviders('OpenRouter', false, uidB)
    ).toThrow(/b[oó]veda|Zero-Knowledge|bloqueada|vault/i);

    const vaultEventsA2 = history.list({ ownerUid: uidA, limit: 50 }).filter((e) => e.diagnosis?.errorCode === 'ERR_VAULT_LOCKED');
    const vaultEventsB2 = history.list({ ownerUid: uidB, limit: 50 }).filter((e) => e.diagnosis?.errorCode === 'ERR_VAULT_LOCKED');
    expect(vaultEventsA2.length).toBe(2);
    expect(vaultEventsB2.length).toBe(1);
  });

  it('classifies local offline connection refused variants as ERR_PROVIDER_OFFLINE', () => {
    const dir = makeTempRoot('minato-offline-audit-');
    tempDirs.push(dir);
    const history = new ExecutionHistoryStore(dir);
    const registry = new ProviderRegistry();
    registry.setExecutionHistory(history);

    const emit = (originalError: string) => {
      (
        registry as unknown as {
          recordCredentialTelemetry: (p: Record<string, unknown>) => void;
        }
      ).recordCredentialTelemetry({
        ownerUid: 'offline-u1',
        operation: 'provider_chat',
        providerName: 'Ollama',
        modelId: 'qwen3:8b',
        status: 'failed',
        authStage: 'provider_inference',
        decryptOutcome: 'not_applicable',
        authOutcome: 'blocked',
        originalError,
      });
    };

    emit('connect ECONNREFUSED 127.0.0.1:11434');
    emit('fetch failed: connection refused on localhost');

    const entries = history.list({ ownerUid: 'offline-u1', limit: 20 });
    expect(entries.length).toBe(2);
    expect(entries.every((e) => e.diagnosis?.errorCode === 'ERR_PROVIDER_OFFLINE')).toBe(true);
    expect(entries.every((e) => e.severity === 'recoverable_error')).toBe(true);
  });

  it('handles circular JSON inputs safely in MinatoNativeEngine.jsonStructuralDiff fallback', async () => {
    const { MinatoNativeEngine } = await import('../server/nativeEngine.ts');
    const engine = new MinatoNativeEngine({ binaryPath: '/nonexistent/minato-native-engine-test' });
    const a: Record<string, unknown> = { x: 1 };
    const b: Record<string, unknown> = { x: 2 };
    a.self = a;
    b.self = b;
    const diff = await engine.jsonStructuralDiff({ before: a, after: b });
    expect(diff.backend).toBe('typescript_fallback');
    expect(diff.equal).toBe(false);
    expect(diff.changeCount).toBeGreaterThanOrEqual(1);
  });
});
