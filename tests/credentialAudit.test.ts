import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type CredentialState,
  decryptSecret,
  decryptSecretForUser,
  encryptSecret,
  encryptSecretForUser,
  getCredentialAuditLog,
  getCredentialSystemStatus,
  getVaultStatus,
  initializeCredentialService,
  inspectEncryptedSecret,
  isAnyEncryptedSecret,
  MasterKeyConfigurationError,
  redactSecrets,
  resealSecretForUser,
  resetVaultCacheForTest,
  tryDecryptSecret,
  tryDecryptSecretForUser,
} from '../server/credentialService.ts';
import { createCredentialsRouter } from '../server/routes/providers.ts';
import { ExecutionHistoryStore } from '../server/executionHistory.ts';
import {
  detectProviderConfigIssue,
  PROVIDER_PRESETS,
  ProviderRegistry,
} from '../server/providers.ts';
import {
  classifyDetailedAiError,
  computeKeyId,
} from '../server/resilience/keyEngine.ts';
import { SmartModelRouter } from '../server/router.ts';
import {
  applyClientProviderConfig,
  createProvidersRouter,
  createVaultRouter,
} from '../server/routes/providers.ts';
import { StudioStore } from '../server/studioStore.ts';
import { UsageTracker } from '../server/usageTracker.ts';
import { WorkspaceManager } from '../server/workspace.ts';
import {
  detectEncryptedSecretFormat,
  extractEncV3KeyId,
  type FirestoreDocSnapshotLike,
  type FirestoreProviderOps,
  listUserProviders,
  listUserProvidersDetailed,
  saveUserProvider,
  sealFirestoreSecret,
  unsealFirestoreSecret,
  unsealFirestoreSecretWithStatus,
} from '../src/services/firestoreStore.ts';
import {
  mergeProviderLists,
  stripSecretsFromProviders,
} from '../src/utils/providerStorage.ts';

/**
 * Legacy enc:w1 fixture builder used solely in tests to verify backward-compatible
 * unsealing & migration from legacy browser-derived Firestore secrets.
 */
async function buildLegacyEncW1Fixture(
  uid: string,
  plaintext: string,
  projectId: string
): Promise<string> {
  const hash = crypto
    .createHash('sha256')
    .update(`minato-fs-vault-v1:${uid}:${projectId}`)
    .digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', hash, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const combined = Buffer.concat([enc, tag]);
  return `enc:w1:${iv.toString('base64')}.${combined.toString('base64')}`;
}

function createTestHarness() {
  resetVaultCacheForTest();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-cred-audit-'));
  const savedEnv: Record<string, string | undefined> = {
    MINATO_DATA_DIR: process.env.MINATO_DATA_DIR,
    K_SERVICE: process.env.K_SERVICE,
    K_CONFIGURATION: process.env.K_CONFIGURATION,
    K_REVISION: process.env.K_REVISION,
    CLOUD_RUN_JOB: process.env.CLOUD_RUN_JOB,
    GOOGLE_CLOUD_PROJECT: process.env.GOOGLE_CLOUD_PROJECT,
    GCLOUD_PROJECT: process.env.GCLOUD_PROJECT,
    FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID,
    MINATO_VAULT_SECRET: process.env.MINATO_VAULT_SECRET,
    MINATO_VAULT_DURABLE: process.env.MINATO_VAULT_DURABLE,
    MINATO_CREDENTIAL_MASTER_KEY: process.env.MINATO_CREDENTIAL_MASTER_KEY,
    MINATO_CREDENTIAL_KEY_ID: process.env.MINATO_CREDENTIAL_KEY_ID,
    MINATO_CREDENTIAL_PREVIOUS_KEYS: process.env.MINATO_CREDENTIAL_PREVIOUS_KEYS,
    MINATO_LEGACY_VAULT_SECRET: process.env.MINATO_LEGACY_VAULT_SECRET,
    MINATO_SECRET_MANAGER_SECRET: process.env.MINATO_SECRET_MANAGER_SECRET,
    MINATO_KMS_KEY_RESOURCE: process.env.MINATO_KMS_KEY_RESOURCE,
    MINATO_KMS_WRAPPED_KEY: process.env.MINATO_KMS_WRAPPED_KEY,
    MINATO_HISTORICAL_CLOUD_RUN_SERVICES: process.env.MINATO_HISTORICAL_CLOUD_RUN_SERVICES,
    MINATO_HISTORICAL_GCP_PROJECT: process.env.MINATO_HISTORICAL_GCP_PROJECT,
    MINATO_HISTORICAL_NUMERIC_PROJECT: process.env.MINATO_HISTORICAL_NUMERIC_PROJECT,
    MINATO_HISTORICAL_SA_EMAIL: process.env.MINATO_HISTORICAL_SA_EMAIL,
  };
  process.env.MINATO_DATA_DIR = dataDir;
  for (const key of Object.keys(savedEnv)) {
    if (key !== 'MINATO_DATA_DIR') {
      delete process.env[key];
    }
  }

  const tracker = new UsageTracker(dataDir);
  const executionHistory = new ExecutionHistoryStore(dataDir);
  const providers = new ProviderRegistry(tracker, dataDir, executionHistory);
  const studioStore = new StudioStore(dataDir);
  const ws = new WorkspaceManager();
  ws.authorizeProject(dataDir);

  return {
    dataDir,
    tracker,
    executionHistory,
    providers,
    studioStore,
    ws,
    cleanup: () => {
      resetVaultCacheForTest();
      for (const [key, val] of Object.entries(savedEnv)) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function extractHeaders(init?: RequestInit): Record<string, string> {
  const out: Record<string, string> = {};
  const hdrs = init?.headers;
  if (!hdrs) return out;
  if (typeof (hdrs as Headers).forEach === 'function') {
    (hdrs as Headers).forEach((v, k) => {
      out[k.toLowerCase()] = v;
    });
    return out;
  }
  for (const [k, v] of Object.entries(hdrs as Record<string, string>)) {
    out[k.toLowerCase()] = String(v);
  }
  return out;
}

async function withExpressServer<T>(
  app: express.Express,
  fn: (baseUrl: string) => Promise<T>
): Promise<T> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
}

describe('MINATO Credential Pipeline Audit & Remediation', () => {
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

  it('recovers legacy WebCrypto enc:w1 secrets without passthrough and blocks new insecure browser-derived writes', async () => {
    const uid = 'uid-audit-user-1';
    const rawCohereKey = 'aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789abcd'; // 40 chars
    expect(detectEncryptedSecretFormat(rawCohereKey)).toBe('plaintext');
    expect(detectEncryptedSecretFormat('enc:v2:ab12cd34.c2FsdA.aXYxMg.Y3Q')).toBe('enc_v2');

    // Legacy enc:w1 written under minato-studio must unseal cleanly under gentle-scout-bc43l for migration
    const sealedMinatoStudio = await buildLegacyEncW1Fixture(
      uid,
      rawCohereKey,
      'minato-studio'
    );
    expect(sealedMinatoStudio.startsWith('enc:w1:')).toBe(true);

    const crossProject = await unsealFirestoreSecretWithStatus(uid, sealedMinatoStudio, {
      projectIdOverride: 'gentle-scout-bc43l',
    });
    expect(crossProject.decrypted).toBe(true);
    expect(crossProject.key).toBe(rawCohereKey);
    expect(crossProject.migratedFrom).toBe('projectId:minato-studio');

    // Legacy single-token Base64 blob [iv(12) || ct || tag(16)] like Cohere ****...Mt0=
    const rawKeyMaterial = crypto
      .createHash('sha256')
      .update(`minato-fs-vault-v1:${uid}:gentle-scout-bc43l`)
      .digest();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', rawKeyMaterial, iv);
    const ct = Buffer.concat([cipher.update(rawCohereKey, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    const legacyBlob = Buffer.concat([iv, ct, tag]).toString('base64');
    expect(legacyBlob.length).toBeGreaterThanOrEqual(64);
    expect(detectEncryptedSecretFormat(legacyBlob)).toBe('legacy_base64_blob');

    const recoveredBlob = await unsealFirestoreSecretWithStatus(uid, legacyBlob, {
      projectIdOverride: 'gentle-scout-bc43l',
    });
    expect(recoveredBlob.decrypted).toBe(true);
    expect(recoveredBlob.key).toBe(rawCohereKey);
    expect(recoveredBlob.format).toBe('legacy_base64_blob');

    // Legacy JSON format
    const legacyJson = JSON.stringify({
      iv: iv.toString('base64'),
      ct: ct.toString('base64'),
      tag: tag.toString('base64'),
    });
    const recoveredJson = await unsealFirestoreSecretWithStatus(uid, legacyJson, {
      projectIdOverride: 'gentle-scout-bc43l',
    });
    expect(recoveredJson.decrypted).toBe(true);
    expect(recoveredJson.key).toBe(rawCohereKey);

    // JWT token must NOT be misclassified as legacy_dot_cipher
    const fakeJwt = `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from('{"sub":"1"}').toString('base64url')}.sig123`;
    expect(detectEncryptedSecretFormat(fakeJwt)).toBe('plaintext');

    // Undecryptable ciphertext (encrypted by another uid / unknown key) MUST NEVER pass through verbatim!
    const foreignCipher = await buildLegacyEncW1Fixture(
      'other-uid-999',
      'sk-or-v1-secret123456',
      'gentle-scout-bc43l'
    );
    const failedUnseal = await unsealFirestoreSecretWithStatus(uid, foreignCipher, {
      projectIdOverride: 'gentle-scout-bc43l',
    });
    expect(failedUnseal.decrypted).toBe(false);
    expect(failedUnseal.isCiphertext).toBe(true);
    expect(failedUnseal.key).toBe('');
    expect(await unsealFirestoreSecret(uid, foreignCipher)).toBe('');

    // New browser-derived enc:w1 encryption MUST be disabled so secrets never derive from uid/projectId
    await expect(sealFirestoreSecret(uid, rawCohereKey)).rejects.toThrow(/Vault|enc:v2|deshabilitad/i);
  });

  it('enforces per-user HKDF enc:v3 isolation, AAD binding, Firestore <=500 chars limit, and key rotation without .vault-key files', () => {
    const h = createTestHarness();
    try {
      const plain = 'gsk_validGroqKey1234567890abcdef';
      const sealedA1 = encryptSecretForUser(plain, 'uid-alpha');
      const sealedA2 = encryptSecretForUser(plain, 'uid-alpha');
      expect(sealedA1.startsWith('enc:v3:')).toBe(true);
      expect(sealedA2.startsWith('enc:v3:')).toBe(true);
      expect(sealedA1).not.toBe(sealedA2); // unique random salt & 12-byte nonce
      expect(sealedA1.length).toBeLessThanOrEqual(500);
      expect(inspectEncryptedSecret(sealedA1)).toBe('enc_v3');
      expect(decryptSecretForUser(sealedA1, 'uid-alpha')).toBe(plain);

      // Zero .vault-key or .vault-meta.json files created on disk
      expect(fs.existsSync(path.join(h.dataDir, '.vault-key'))).toBe(false);
      expect(fs.existsSync(path.join(h.dataDir, '.vault-meta.json'))).toBe(false);

      // Cross-user decryption MUST fail cleanly
      const crossUser = tryDecryptSecretForUser(sealedA1, 'uid-beta');
      expect(crossUser.ok).toBe(false);
      expect(() => decryptSecretForUser(sealedA1, 'uid-beta')).toThrow();

      // Default system secret uses enc:v3 as well
      const systemSealed = encryptSecret(plain);
      expect(systemSealed.startsWith('enc:v3:')).toBe(true);
      expect(decryptSecret(systemSealed)).toBe(plain);

      // Controlled key rotation using MINATO_CREDENTIAL_KEY_ID + MINATO_CREDENTIAL_PREVIOUS_KEYS
      process.env.MINATO_CREDENTIAL_MASTER_KEY = 'master-secret-k1-for-rotation-test';
      process.env.MINATO_CREDENTIAL_KEY_ID = 'rot-k1';
      resetVaultCacheForTest();
      const sealedK1 = encryptSecretForUser(plain, 'uid-alpha');
      expect(sealedK1.startsWith('enc:v3:rot-k1.')).toBe(true);

      process.env.MINATO_CREDENTIAL_MASTER_KEY = 'master-secret-k2-for-rotation-test';
      process.env.MINATO_CREDENTIAL_KEY_ID = 'rot-k2';
      process.env.MINATO_CREDENTIAL_PREVIOUS_KEYS = 'rot-k1:master-secret-k1-for-rotation-test';
      resetVaultCacheForTest();
      // Previous key still decrypts seamlessly
      expect(decryptSecretForUser(sealedK1, 'uid-alpha')).toBe(plain);
      // Re-sealing upgrades keyId from rot-k1 to rot-k2 cleanly
      const upgraded = resealSecretForUser(sealedK1, 'uid-alpha', { providerName: 'Groq' });
      expect(upgraded.ok).toBe(true);
      expect(upgraded.sealed.startsWith('enc:v3:rot-k2.')).toBe(true);
      expect(decryptSecretForUser(upgraded.sealed, 'uid-alpha')).toBe(plain);

      // Redaction covers enc:v3 ciphertexts
      expect(redactSecrets(`leak=${upgraded.sealed}`)).not.toContain(upgraded.sealed);

      // Foreign browser ciphertexts remain blocked from re-encryption without unseal
      const clientSealed = 'enc:w1:dGVzdGl2MTIzNDU2.dGVzdGNpcGhlcmRhdGExMjM0NTY=';
      expect(inspectEncryptedSecret(clientSealed)).toBe('enc_w1');
      expect(isAnyEncryptedSecret(clientSealed)).toBe(true);
      expect(tryDecryptSecret(clientSealed).ok).toBe(false);
      expect(() => encryptSecret(clientSealed)).toThrow();
    } finally {
      h.cleanup();
    }
  });

  it('serves /api/credentials/status & /api/credentials/seal over HTTP, migrates enc:w1 to enc:v3 without plaintext persistence, and keeps localStorage secret-free', async () => {
    const h = createTestHarness();
    try {
      const uid = 'uid-vault-http-1';
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        (req as unknown as {
          minatoSession?: {
            sid: string;
            uid: string;
            role: 'workspace' | 'admin';
            csrfToken: string;
            exp: number;
            createdAt: number;
          };
        }).minatoSession = {
          sid: 's-http-1',
          uid,
          role: 'workspace',
          csrfToken: 'c-http-1',
          exp: Date.now() + 60_000,
          createdAt: Date.now(),
        };
        next();
      });
      app.use('/api/credentials', createCredentialsRouter(h.executionHistory));
      app.use('/api/vault', createVaultRouter(h.executionHistory));
      app.use('/api/providers', createProvidersRouter(h.providers, h.studioStore));

      const rawGeminiKey = 'AIzaSyVaultHttpAuditGeminiKey000001';
      const rawBackupKey = 'AIzaSyVaultHttpAuditBackupKey000002';
      const legacyDocSecret = await buildLegacyEncW1Fixture(
        uid,
        rawGeminiKey,
        'gentle-scout-bc43l'
      );
      const unsealed = await unsealFirestoreSecretWithStatus(uid, legacyDocSecret, {
        projectIdOverride: 'gentle-scout-bc43l',
      });
      expect(unsealed.decrypted).toBe(true);
      expect(unsealed.key).toBe(rawGeminiKey);

      await withExpressServer(app, async (baseUrl) => {
        const statusRes = await origFetch(`${baseUrl}/api/credentials/status`);
        expect(statusRes.status).toBe(200);
        const statusJson = (await statusRes.json()) as {
          operational: boolean;
          locked: boolean;
          persistent: boolean;
          format: string;
          keyIdPrefix: string;
        };
        expect(statusJson.operational).toBe(true);
        expect(statusJson.locked).toBe(false);
        expect(statusJson.format).toBe('enc_v3');
        expect(statusJson.keyIdPrefix.length).toBeGreaterThanOrEqual(4);

        const sealRes = await origFetch(`${baseUrl}/api/credentials/seal`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerName: 'Gemini AI Studio',
            secret: unsealed.key,
            backupSecrets: [rawBackupKey],
          }),
        });
        expect(sealRes.status).toBe(200);
        const sealJson = (await sealRes.json()) as {
          format: string;
          sealed: string;
          backupSealed: string[];
          verified: boolean;
        };
        expect(sealJson.format).toBe('enc_v3');
        expect(sealJson.verified).toBe(true);
        expect(sealJson.sealed.startsWith('enc:v3:')).toBe(true);
        expect(sealJson.backupSealed[0]?.startsWith('enc:v3:')).toBe(true);
        expect(JSON.stringify(sealJson)).not.toContain(rawGeminiKey);

        // Sync provider using sealed enc:v3 envelope (no plaintext in body)
        const syncRes = await origFetch(`${baseUrl}/api/providers/sync`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ownerUid: uid,
            providers: [
              {
                name: 'Gemini AI Studio',
                type: 'gemini',
                url: 'https://generativelanguage.googleapis.com/v1beta',
                model: 'gemini-2.5-flash',
                key: '',
                sealedKey: sealJson.sealed,
                backupKeys: [
                  {
                    label: 'Backup 1',
                    key: '',
                    sealedKey: sealJson.backupSealed[0],
                    exhausted: false,
                  },
                ],
                enabled: true,
                priority: 2,
              },
            ],
          }),
        });
        expect(syncRes.status).toBe(200);
        const syncJson = (await syncRes.json()) as {
          providers: Array<{
            name: string;
            hasKey: boolean;
            credentialState?: CredentialState;
            backupKeys: unknown[];
          }>;
        };
        const syncedAiStudio = syncJson.providers.find(
          (p) => p.name === 'Gemini AI Studio'
        );
        expect(syncedAiStudio?.hasKey).toBe(true);
        expect(syncedAiStudio?.credentialState).toBe('active');
        expect(syncedAiStudio?.backupKeys?.length).toBe(1);
        expect(JSON.stringify(syncJson)).not.toContain(rawGeminiKey);

        // Server unsealed key matches original plaintext for exact user
        expect(h.providers.get('Gemini AI Studio', uid)?.key).toBe(rawGeminiKey);
        expect(h.providers.get('Gemini AI Studio', uid)?.backupKeys?.[0]?.key).toBe(
          rawBackupKey
        );

        // stripSecretsFromProviders must never leave plaintext or sealedKey in localStorage
        const stripped = stripSecretsFromProviders([
          {
            name: 'Gemini AI Studio',
            type: 'gemini',
            url: 'https://generativelanguage.googleapis.com/v1beta',
            model: 'gemini-2.5-flash',
            key: rawGeminiKey,
            sealedKey: sealJson.sealed,
            hasKey: true,
            backupKeys: [
              { label: 'B1', key: rawBackupKey, sealedKey: sealJson.backupSealed[0], exhausted: false },
            ],
            enabled: true,
            priority: 2,
          },
        ]);
        expect(stripped[0]?.key).toBe('');
        expect(stripped[0]?.sealedKey).toBeUndefined();
        expect(stripped[0]?.hasKey).toBe(true);
        expect(JSON.stringify(stripped)).not.toContain(rawGeminiKey);
      });
    } finally {
      h.cleanup();
    }
  });

  it('keeps all 6 private providers functional and isolated (Gemini vs Gemini AI Studio, OpenRouter, NVIDIA NIM, Cohere, Groq) and avoids Settings>Secrets error', async () => {
    const h = createTestHarness();
    const uid = 'uid-http-audit';
    try {
      expect(PROVIDER_PRESETS['Gemini']).toBeDefined();
      expect(PROVIDER_PRESETS['Gemini AI Studio']).toBeDefined();

      const captured: Array<{ url: string; headers: Record<string, string> }> = [];
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const headers = extractHeaders(init);
        captured.push({ url, headers });
        if (url.includes('generativelanguage.googleapis.com')) {
          return makeJsonResponse(200, {
            candidates: [{ content: { parts: [{ text: 'OK Gemini' }] } }],
          });
        }
        return makeJsonResponse(200, {
          choices: [{ message: { content: 'OK OpenAI-compat' } }],
        });
      }) as typeof globalThis.fetch;

      const geminiKey = 'AIzaSyAuditValidGeminiKey0000000001';
      const geminiStudioKey = 'AIzaSyAuditValidGeminiStudioKey0002';
      const openRouterKey = 'sk-or-v1-auditvalidopenrouterkey0001';
      const nvidiaKey = 'nvapi-AuditValidNvidiaNimKey00000001';
      const cohereKey = 'COHERE_TEST_KEY_PLACEHOLDER';
      const groqKey = 'gsk_AuditValidGroqKey00000000000001';

      h.providers.upsert(
        'Gemini',
        {
          type: 'gemini',
          url: 'https://generativelanguage.googleapis.com/v1beta',
          model: 'gemini-2.5-flash',
          key: geminiKey,
          enabled: true,
          priority: 1,
        },
        uid
      );
      h.providers.upsert(
        'Gemini AI Studio',
        {
          type: 'gemini',
          url: 'https://generativelanguage.googleapis.com/v1beta',
          model: 'gemini-2.5-pro',
          key: geminiStudioKey,
          enabled: true,
          priority: 2,
        },
        uid
      );
      h.providers.upsert(
        'OpenRouter',
        {
          type: 'openai_compatible',
          url: 'https://openrouter.ai/api/v1/chat/completions',
          model: 'openai/gpt-oss-120b:free',
          key: openRouterKey,
          enabled: true,
          priority: 3,
        },
        uid
      );
      h.providers.upsert(
        'NVIDIA NIM',
        {
          type: 'openai_compatible',
          url: 'https://integrate.api.nvidia.com/v1/chat/completions',
          model: 'meta/llama-3.3-70b-instruct',
          key: nvidiaKey,
          enabled: true,
          priority: 4,
        },
        uid
      );
      h.providers.upsert(
        'Cohere',
        {
          type: 'openai_compatible',
          url: 'https://api.cohere.ai/compatibility/v1/chat/completions',
          model: 'command-a-03-2025',
          key: cohereKey,
          enabled: true,
          priority: 5,
        },
        uid
      );
      h.providers.upsert(
        'Groq',
        {
          type: 'openai_compatible',
          url: 'https://api.groq.com/openai/v1',
          model: 'openai/gpt-oss-120b',
          key: groqKey,
          enabled: true,
          priority: 6,
        },
        uid
      );

      for (const name of [
        'Gemini',
        'Gemini AI Studio',
        'OpenRouter',
        'NVIDIA NIM',
        'Cohere',
        'Groq',
      ]) {
        const res = await h.providers.ask(
          [{ role: 'user', content: 'ping' }],
          name,
          { ownerUid: uid }
        );
        expect(res.provider).toBe(name);
        expect(res.response).toContain('OK');
      }

      const geminiCalls = captured.filter((c) =>
        c.url.includes('generativelanguage.googleapis.com')
      );
      const openRouterCall = captured.find((c) => c.url.includes('openrouter.ai'));
      const nvidiaCall = captured.find((c) =>
        c.url.includes('integrate.api.nvidia.com')
      );
      const cohereCall = captured.find((c) => c.url.includes('api.cohere.ai'));
      const groqCall = captured.find((c) => c.url.includes('api.groq.com'));

      // Both Gemini and Gemini AI Studio used their own isolated API keys
      expect(geminiCalls.some((c) => c.headers['x-goog-api-key'] === geminiKey)).toBe(true);
      expect(geminiCalls.some((c) => c.headers['x-goog-api-key'] === geminiStudioKey)).toBe(true);
      expect(openRouterCall?.headers.authorization).toBe(`Bearer ${openRouterKey}`);
      expect(nvidiaCall?.headers.authorization).toBe(`Bearer ${nvidiaKey}`);
      expect(cohereCall?.headers.authorization).toBe(`Bearer ${cohereKey}`);
      expect(groqCall?.headers.authorization).toBe(`Bearer ${groqKey}`);

      // Gemini invalid key message must NEVER mention "Settings > Secrets" or "GEMINI_API_KEY"
      globalThis.fetch = vi.fn(async () =>
        makeJsonResponse(400, {
          error: {
            message: 'API key not valid. Please pass a valid API key.',
          },
        })
      ) as typeof globalThis.fetch;

      let geminiErrMsg = '';
      try {
        await h.providers.ask([{ role: 'user', content: 'test' }], 'Gemini', {
          ownerUid: uid,
          allowProviderFallback: false,
        });
      } catch (err: unknown) {
        geminiErrMsg = err instanceof Error ? err.message : String(err);
      }
      expect(geminiErrMsg).not.toMatch(/Settings\s*>\s*Secrets|GEMINI_API_KEY/i);
      expect(geminiErrMsg).toMatch(/Gemini|API Key/i);

      // NVIDIA NIM dot-delimiter JWT error reports clear provider-specific diagnosis
      globalThis.fetch = vi.fn(async () =>
        makeJsonResponse(401, {
          detail: 'Invalid JWT serialization: Missing dot delimiter(s)',
        })
      ) as typeof globalThis.fetch;
      await expect(
        h.providers.ask([{ role: 'user', content: 'test' }], 'NVIDIA NIM', {
          ownerUid: uid,
          allowProviderFallback: false,
        })
      ).rejects.toThrow(/NVIDIA NIM.*token.*JWT/i);

      // Now verify unreadable Vault ciphertext is blocked BEFORE any outbound HTTP call
      const fetchCallsBefore = captured.length;
      globalThis.fetch = vi.fn(async () => {
        captured.push({ url: 'unexpected', headers: {} });
        return makeJsonResponse(200, {});
      }) as typeof globalThis.fetch;
      await expect(
        h.providers.testConnection('Cohere', {
          type: 'openai_compatible',
          url: 'https://api.cohere.ai/compatibility/v1/chat/completions',
          model: 'command-a-03-2025',
          key: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/ABCDEFGHIJKLMNOPQRSTUVWXyzwMt0=',
        })
      ).rejects.toThrow(/descifrado|cifrad/i);
      expect(captured.length).toBe(fetchCallsBefore);

      // Empty key on remote authenticated provider must also fail pre-flight without omitting Authorization
      await expect(
        h.providers.testConnection('OpenRouter', {
          type: 'openai_compatible',
          url: 'https://openrouter.ai/api/v1/chat/completions',
          model: 'openai/gpt-oss-120b:free',
          key: '',
        })
      ).rejects.toThrow(/API Key|Configuración incompleta/i);
      expect(captured.length).toBe(fetchCallsBefore);

      // detectProviderConfigIssue surfaces decryption errors cleanly
      const issue = detectProviderConfigIssue('Cohere', {
        type: 'openai_compatible',
        url: 'https://api.cohere.ai/compatibility/v1/chat/completions',
        model: 'command-a-03-2025',
        key: 'enc:w1:ZmFrZWl2MTIzNDU2.ZmFrZWNpcGhlcnRleHQxMjM0NTY=',
        backupKeys: [],
      });
      expect(issue?.issue).toMatch(/descifrado/i);
    } finally {
      h.cleanup();
    }
  });

  it('preserves backupKeys during stripped localStorage metadata sync and skips clobbering on decryptionError', () => {
    const h = createTestHarness();
    try {
      const uid = 'uid-sync-1';
      h.providers.upsert(
        'Groq',
        {
          type: 'openai_compatible',
          url: 'https://api.groq.com/openai/v1',
          model: 'openai/gpt-oss-120b',
          key: 'gsk_primaryKey0000111122223333',
          backupKeys: [
            {
              label: 'Backup 1',
              key: 'gsk_backupKey0000111122223333',
              exhausted: false,
            },
          ],
          enabled: true,
          priority: 10,
        },
        uid
      );

      // Simulate client sync sending stripped localStorage metadata (keys are '')
      applyClientProviderConfig(
        h.providers,
        {
          name: 'Groq',
          type: 'openai_compatible',
          url: 'https://api.groq.com/openai/v1',
          model: 'openai/gpt-oss-120b',
          key: '',
          keepExistingKey: true,
          backupKeys: [
            {
              id: 'b1',
              label: 'Backup 1',
              key: '',
              keyPreview: 'gsk_••••3333',
              exhausted: false,
            },
          ],
          enabled: true,
          priority: 10,
        },
        uid
      );

      const stored = h.providers.get('Groq', uid);
      expect(stored?.key).toBe('gsk_primaryKey0000111122223333');
      expect(stored?.backupKeys?.length).toBe(1);
      expect(stored?.backupKeys?.[0]?.key).toBe('gsk_backupKey0000111122223333');

      // mergeProviderLists must NOT schedule cloud overwrite when decryptionError is true
      const mergeRes = mergeProviderLists(
        [
          {
            name: 'Cohere',
            type: 'openai_compatible',
            url: 'https://api.cohere.ai/compatibility/v1/chat/completions',
            model: 'command-a-03-2025',
            key: '',
            hasKey: true,
            backupKeys: [],
            enabled: true,
            priority: 20,
            decryptionError: true,
            configurationIssue: 'Error de descifrado AES-GCM',
          },
        ],
        [
          {
            name: 'Cohere',
            type: 'openai_compatible',
            url: 'https://api.cohere.ai/compatibility/v1/chat/completions',
            model: 'command-a-03-2025',
            key: '',
            backupKeys: [{ label: 'B1', key: '', exhausted: false }],
            enabled: true,
            priority: 20,
          },
        ],
        uid
      );
      expect(mergeRes.toUploadToCloud).toHaveLength(0);
      expect(mergeRes.merged[0]?.decryptionError).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it('isolates keyPool by ownerUid, records redacted Historial Bueno y Malo entries without overwriting failures, and routes Global Chat cleanly', async () => {
    const h = createTestHarness();
    try {
      // Config/decryption errors must classify as keyAction='none', never 'invalid_key'
      const decErrClass = classifyDetailedAiError(
        'Error de descifrado AES-GCM: la credencial permanece cifrada en Cohere',
        401
      );
      expect(decErrClass.detailedCode).toBe('config_error');
      expect(decErrClass.keyAction).toBe('none');

      const missingHeaderClass = classifyDetailedAiError(
        'HTTP 401 Missing Authentication header',
        401
      );
      expect(missingHeaderClass.detailedCode).toBe('config_error');
      expect(missingHeaderClass.keyAction).toBe('none');

      // ownerUid isolation
      h.providers.upsert(
        'Groq',
        {
          type: 'openai_compatible',
          url: 'https://api.groq.com/openai/v1',
          model: 'openai/gpt-oss-120b',
          key: 'gsk_userAKey00000000000000000001',
          enabled: true,
          priority: 1,
        },
        'user-A'
      );
      h.providers.upsert(
        'Groq',
        {
          type: 'openai_compatible',
          url: 'https://api.groq.com/openai/v1',
          model: 'openai/gpt-oss-120b',
          key: 'gsk_userBKey00000000000000000002',
          backupKeys: [
            {
              label: 'B2',
              key: 'gsk_userBBackup00000000000000003',
              exhausted: false,
            },
          ],
          enabled: true,
          priority: 1,
        },
        'user-B'
      );

      expect(h.providers.acquireKeyForProvider('Groq', 'user-A').key).toBe(
        'gsk_userAKey00000000000000000001'
      );
      expect(h.providers.acquireKeyForProvider('Groq', 'user-B').key).not.toBe(
        'gsk_userAKey00000000000000000001'
      );

      // Update primary key and verify keyPool synced
      const primaryBId = computeKeyId('gsk_userBKey00000000000000000002');
      h.providers.updateProviderKey(
        'Groq',
        primaryBId,
        { key: 'gsk_userBKeyRotated0000000000009' },
        'user-B'
      );
      expect(h.providers.get('Groq', 'user-B')?.key).toBe(
        'gsk_userBKeyRotated0000000000009'
      );

      // Rotate single-key provider after invalid_key mark and ensure invalid marker clears for that ownerUid
      const leaseA = h.providers.acquireKeyForProvider('Groq', 'user-A');
      leaseA.release(false, 12, new Error('HTTP 401 Invalid API Key'), 401);
      h.tracker.markCooldown(
        'Groq',
        'openai/gpt-oss-120b',
        'invalid_key',
        'old bad',
        'user-A'
      );
      expect(h.providers.hasHealthyKey('Groq', 'user-A')).toBe(false);
      expect(h.tracker.isProviderKeyInvalid('Groq', 'user-A')).toBe(true);
      h.providers.rotateKey(
        'Groq',
        { newKey: 'gsk_userAKeyRotated0000000000008' },
        'user-A'
      );
      expect(h.tracker.isProviderKeyInvalid('Groq', 'user-A')).toBe(false);
      expect(h.providers.hasHealthyKey('Groq', 'user-A')).toBe(true);

      // Automatic failover across providers & Historial Bueno y Malo persistence
      const badOpenRouterKey = 'sk-or-v1-badKey000000000000000001';
      h.providers.upsert(
        'OpenRouter',
        {
          type: 'openai_compatible',
          url: 'https://openrouter.ai/api/v1/chat/completions',
          model: 'openai/gpt-oss-120b:free',
          key: badOpenRouterKey,
          enabled: true,
          priority: 1,
        },
        'user-C'
      );
      h.providers.upsert(
        'Groq',
        {
          type: 'openai_compatible',
          url: 'https://api.groq.com/openai/v1',
          model: 'openai/gpt-oss-120b',
          key: 'gsk_healthyFallback0000000000001',
          enabled: true,
          priority: 2,
        },
        'user-C'
      );

      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes('openrouter.ai')) {
          return makeJsonResponse(401, {
            error: { message: `Invalid API Key ${badOpenRouterKey}` },
          });
        }
        return makeJsonResponse(200, {
          choices: [{ message: { content: 'Fallback Groq OK' } }],
        });
      }) as typeof globalThis.fetch;

      const failover = await h.providers.ask(
        [{ role: 'user', content: 'Hola MINATO' }],
        'OpenRouter',
        { ownerUid: 'user-C', allowProviderFallback: true }
      );
      expect(failover.provider).toBe('Groq');
      expect(failover.response).toBe('Fallback Groq OK');

      // Historial Bueno y Malo MUST contain separate redacted 'bad' AND 'good' (recovered) entries
      const badEntries = h.executionHistory.list({
        ownerUid: 'user-C',
        outcome: 'bad',
      });
      const goodEntries = h.executionHistory.list({
        ownerUid: 'user-C',
        outcome: 'good',
      });
      expect(badEntries.length).toBeGreaterThanOrEqual(1);
      expect(goodEntries.length).toBeGreaterThanOrEqual(1);
      expect(badEntries[0]?.providerName).toBe('OpenRouter');
      expect(goodEntries[0]?.status).toBe('recovered');
      expect(JSON.stringify(badEntries)).not.toContain(badOpenRouterKey);

      // SmartModelRouter skips invalid OpenRouter and assigns Groq cleanly for Global Chat
      const router = new SmartModelRouter(h.providers, h.tracker);
      const assignments = router.assignModelsForRun({
        agents: [
          {
            id: 'analyst-1',
            name: 'Analyst',
            role: 'architect',
            systemPrompt: 'Analyze',
            preferredCapabilities: ['reasoning'],
            priority: 1,
            enabled: true,
            createdAt: new Date().toISOString(),
          },
        ],
        coordinationMode: 'auto',
        instruction: 'Analyze project status',
        estimatedContextChars: 400,
        freeModeOnly: true,
        allowPaid: false,
        fallbackProvider: 'Groq',
        routingProfile: 'fast',
        ownerUid: 'user-C',
      });
      expect(assignments[0]?.providerName).toBe('Groq');
    } finally {
      h.cleanup();
    }
  });

  it('recovers Firestore providers missing ownerId, via direct doc probing, and deduplicates without deleting originals', async () => {
    const uid = 'uid-firestore-recovery-1';
    const groqKey = 'gsk_FirestoreRecoveredGroq00000001';
    const groqEncW1 = await buildLegacyEncW1Fixture(uid, groqKey, 'minato-studio');
    const geminiBackupKey = 'AIzaSyFirestoreBackupGemini00000002';

    const store = new Map<string, Record<string, unknown>>([
      [
        'groq',
        {
          ownerId: uid,
          name: 'Groq',
          type: 'openai_compatible',
          url: 'https://api.groq.com/openai/v1',
          model: 'openai/gpt-oss-120b',
          key: groqEncW1,
          enabled: true,
          priority: 10,
        },
      ],
      [
        'google',
        {
          // Missing ownerId and missing name -> must recover via alias/unfiltered/probe
          type: 'gemini',
          url: 'https://generativelanguage.googleapis.com/v1beta',
          model: 'gemini-3.5-flash-lite',
          key: '',
          backupKeys: [{ label: 'B1', key: geminiBackupKey, exhausted: false }],
          enabled: true,
          priority: 25,
        },
      ],
      [
        'gemini',
        {
          ownerId: uid,
          name: 'Gemini',
          type: 'gemini',
          url: 'https://generativelanguage.googleapis.com/v1beta',
          model: 'gemini-3.5-flash-lite',
          key: 'AIzaSyFirestorePrimaryGemini000001',
          enabled: true,
          priority: 20,
        },
      ],
      [
        'openrouter',
        {
          // Belongs to another user -> must NEVER leak into uid's recovered list
          ownerId: 'other-user-999',
          name: 'OpenRouter',
          type: 'openai_compatible',
          url: 'https://openrouter.ai/api/v1/chat/completions',
          model: 'openai/gpt-oss-120b:free',
          key: 'sk-or-v1-foreignUserKey000000001',
          enabled: true,
          priority: 30,
        },
      ],
      [
        'cohere',
        {
          // Missing ownerId and query fails -> recovered via direct getDoc probe
          name: 'Cohere',
          type: 'openai_compatible',
          url: 'https://api.cohere.ai/compatibility/v1/chat/completions',
          model: 'command-a-03-2025',
          key: 'enc:v2:salt1234.iv1234.cipher1234',
          enabled: true,
          priority: 50,
        },
      ],
    ]);

    const deletedIds: string[] = [];
    const mockOps: FirestoreProviderOps = {
      queryOwnerDocs: async (targetUid) =>
        Array.from(store.entries())
          .filter(([, d]) => d.ownerId === targetUid)
          .map(([id, data]) => ({ id, exists: true, data })),
      queryAllDocs: async () => {
        throw new Error('permission-denied: Missing or insufficient permissions on list');
      },
      getProviderDoc: async (_targetUid, docId): Promise<FirestoreDocSnapshotLike> => {
        const data = store.get(docId);
        return { id: docId, exists: Boolean(data), data };
      },
      setProviderDoc: async (_targetUid, docId, data) => {
        store.set(docId, data);
      },
      updateProviderDoc: async (_targetUid, docId, data) => {
        store.set(docId, { ...(store.get(docId) || {}), ...data });
      },
      deleteProviderDoc: async (_targetUid, docId) => {
        deletedIds.push(docId);
        store.delete(docId);
      },
      serverTimestampValue: () => 'SERVER_TS',
    };

    const { providers, diagnostics } = await listUserProvidersDetailed(uid, mockOps);
    expect(diagnostics.unfilteredQueryFailed).toBe(true);
    expect(diagnostics.probeRecoveredCount).toBeGreaterThanOrEqual(2);
    expect(diagnostics.permissionDenied).toBe(false);
    expect(deletedIds).toHaveLength(0);

    const groq = providers.find((p) => p.name === 'Groq');
    expect(groq?.key).toBe(groqKey);
    expect(groq?.needsMigrationToV2).toBe(true);

    const gemini = providers.find((p) => p.name === 'Gemini');
    expect(gemini?.key).toBe('AIzaSyFirestorePrimaryGemini000001');
    expect(gemini?.backupKeys.some((b) => b.key === geminiBackupKey)).toBe(true);
    expect(gemini?.duplicateDocIds).toContain('google');

    const cohere = providers.find((p) => p.name === 'Cohere');
    expect(cohere?.sealedKey).toBe('enc:v2:salt1234.iv1234.cipher1234');
    expect(cohere?.hasKey).toBe(true);
    expect(cohere?.recoveredVia).toBe('direct_probe');

    expect(providers.find((p) => p.name === 'OpenRouter')).toBeUndefined();

    // When all Firestore operations deny permissions, surface permissionDenied cleanly
    const deniedOps: FirestoreProviderOps = {
      ...mockOps,
      queryOwnerDocs: async () => {
        throw new Error('FirebaseError: Missing or insufficient permissions');
      },
      queryAllDocs: async () => {
        throw new Error('FirebaseError: Missing or insufficient permissions');
      },
      getProviderDoc: async () => {
        throw new Error('FirebaseError: Missing or insufficient permissions');
      },
    };
    const deniedRes = await listUserProvidersDetailed(uid, deniedOps);
    expect(deniedRes.diagnostics.permissionDenied).toBe(true);
    await expect(listUserProviders(uid, deniedOps)).rejects.toThrow(/permiso|permissions/i);
  });

  it('saveUserProvider preserves existing keys/sealed backups during metadata edits and aborts rename deletion on write failure', async () => {
    const uid = 'uid-save-safety-1';
    const sealedPrimary = 'enc:v2:primarySalt.primaryIv.primaryCipher';
    const sealedBackup = 'enc:v2:bkpSalt.bkpIv.bkpCipher';
    const store = new Map<string, Record<string, unknown>>([
      [
        'nvidia_nim',
        {
          ownerId: uid,
          createdAt: 'TS0',
          name: 'NVIDIA NIM',
          type: 'openai_compatible',
          url: 'https://integrate.api.nvidia.com/v1/chat/completions',
          model: 'meta/llama-3.3-70b-instruct',
          key: sealedPrimary,
          backupKeys: [{ label: 'B1', key: sealedBackup, exhausted: false }],
          enabled: true,
          priority: 40,
        },
      ],
    ]);

    let failNextSet = false;
    const ops: FirestoreProviderOps = {
      queryOwnerDocs: async () => [],
      queryAllDocs: async () => [],
      getProviderDoc: async (_u, docId) => ({
        id: docId,
        exists: store.has(docId),
        data: store.get(docId),
      }),
      setProviderDoc: async (_u, docId, data) => {
        if (failNextSet) throw new Error('Simulated Firestore write failure');
        store.set(docId, data);
      },
      updateProviderDoc: async (_u, docId, data) => {
        store.set(docId, { ...(store.get(docId) || {}), ...data });
      },
      deleteProviderDoc: async (_u, docId) => {
        store.delete(docId);
      },
      serverTimestampValue: () => 'TS_NOW',
      sealSecrets: async (req) => ({
        format: 'enc_v2',
        verified: true,
        sealed: req.secret ? `enc:v2:sealed.${req.secret}` : '',
        sealedBackups: (req.backupSecrets || []).map((s) => `enc:v2:sealed.${s}`),
      }),
    };

    // Editing model/priority with key='' must preserve both encrypted primary AND backupKeys
    await saveUserProvider(
      uid,
      {
        name: 'NVIDIA NIM',
        type: 'openai_compatible',
        url: 'https://integrate.api.nvidia.com/v1/chat/completions',
        model: 'qwen/qwen2.5-coder-32b-instruct',
        key: '',
        keepExistingKey: true,
        enabled: true,
        priority: 15,
      },
      ops
    );
    const updated = store.get('nvidia_nim');
    expect(updated?.key).toBe(sealedPrimary);
    expect((updated?.backupKeys as Array<{ key: string }>)?.[0]?.key).toBe(sealedBackup);
    expect(updated?.model).toBe('qwen/qwen2.5-coder-32b-instruct');

    // Failed rename MUST keep old document intact
    failNextSet = true;
    await expect(
      saveUserProvider(
        uid,
        {
          name: 'NVIDIA NIM 2',
          oldName: 'NVIDIA NIM',
          type: 'openai_compatible',
          url: 'https://integrate.api.nvidia.com/v1/chat/completions',
          model: 'qwen/qwen2.5-coder-32b-instruct',
          key: '',
          keepExistingKey: true,
          enabled: true,
          priority: 15,
        },
        ops
      )
    ).rejects.toThrow(/Simulated Firestore write failure/i);
    expect(store.has('nvidia_nim')).toBe(true);
    expect(store.get('nvidia_nim')?.key).toBe(sealedPrimary);

    // Successful rename moves doc cleanly and deletes old doc only after write succeeds
    failNextSet = false;
    await saveUserProvider(
      uid,
      {
        name: 'NVIDIA NIM 2',
        oldName: 'NVIDIA NIM',
        type: 'openai_compatible',
        url: 'https://integrate.api.nvidia.com/v1/chat/completions',
        model: 'qwen/qwen2.5-coder-32b-instruct',
        key: '',
        keepExistingKey: true,
        enabled: true,
        priority: 15,
      },
      ops
    );
    expect(store.has('nvidia_nim')).toBe(false);
    expect(store.get('nvidia_nim_2')?.key).toBe(sealedPrimary);

    // Explicit clearKey removes key intentionally
    await saveUserProvider(
      uid,
      {
        name: 'NVIDIA NIM 2',
        type: 'openai_compatible',
        url: 'https://integrate.api.nvidia.com/v1/chat/completions',
        model: 'qwen/qwen2.5-coder-32b-instruct',
        key: '',
        clearKey: true,
        enabled: true,
        priority: 15,
      },
      ops
    );
    expect(store.get('nvidia_nim_2')?.key).toBe('');
  });

  it('starts on Cloud Run without MINATO_VAULT_SECRET, never generates .vault-key, transitions Case A/B legacy enc:v2 cleanly, and allows saving & using new providers', async () => {
    // Produce an authentic legacy enc:v2 fixture using an isolated legacy secret
    const legacySecret = 'minato-legacy-v2-secret-for-case-a-b';
    const uid = 'uid-restarted-vault';
    const origSecret = 'gsk_LegacyV2RecoverableSecret001';
    const origBackup = 'gsk_LegacyV2RecoverableBackup002';

    const makeLegacyEncV2 = (plainText: string, targetUid: string, master: string) => {
      const masterKey = crypto.scryptSync(master, 'minato-ai-studio-vault-v1', 32);
      const uidTag = crypto
        .createHash('sha256')
        .update(`minato-uid:${targetUid}`)
        .digest('hex')
        .slice(0, 8);
      const salt = crypto.randomBytes(16);
      const key = Buffer.from(
        crypto.hkdfSync(
          'sha256',
          masterKey,
          salt,
          Buffer.from(`minato-vault-v2|uid:${targetUid}`, 'utf8'),
          32
        )
      );
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(`minato-vault-v2:${targetUid}`, 'utf8'));
      const ct = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `enc:v2:${uidTag}.${salt.toString('base64url')}.${iv.toString('base64url')}.${tag.toString('base64url')}.${ct.toString('base64url')}`;
    };

    const legacyV2Unknown = makeLegacyEncV2(
      origSecret,
      uid,
      'lost-legacy-vault-secret-cannot-recover'
    );
    const legacyV2Recoverable = makeLegacyEncV2(origSecret, uid, legacySecret);
    const legacyV2BackupRecoverable = makeLegacyEncV2(origBackup, uid, legacySecret);

    const h2 = createTestHarness();
    try {
      // Case B: Cloud Run without Secret Manager / Cloud KMS / MINATO_CREDENTIAL_MASTER_KEY
      // MUST start operational (locked=false), never use predictable cloud_run_managed, never create .vault-key,
      // and reject NEW sealing with MASTER_KEY_NOT_CONFIGURED (503) while keeping MINATO and keyless providers active.
      process.env.K_SERVICE = 'minato-cloudrun-service';
      process.env.GOOGLE_CLOUD_PROJECT = 'gentle-scout-bc43l';
      resetVaultCacheForTest();
      const unconfiguredStatus = await initializeCredentialService(true);
      expect(unconfiguredStatus.operational).toBe(true);
      expect(unconfiguredStatus.locked).toBe(false);
      expect(unconfiguredStatus.keySource).toBe('unconfigured');
      expect(unconfiguredStatus.canSealNewCredentials).toBe(false);
      expect(unconfiguredStatus.configurationRequired).toBe(true);
      expect(unconfiguredStatus.durableAcrossRestarts).toBe(false);
      expect(fs.existsSync(path.join(h2.dataDir, '.vault-key'))).toBe(false);
      expect(fs.existsSync(path.join(h2.dataDir, '.vault-meta.json'))).toBe(false);
      expect(() => encryptSecretForUser('AIzaSyShouldFailWithoutSM00001', uid)).toThrow(
        MasterKeyConfigurationError
      );

      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        (req as unknown as {
          minatoSession?: {
            sid: string;
            uid: string;
            role: 'workspace' | 'admin';
            csrfToken: string;
            exp: number;
            createdAt: number;
          };
        }).minatoSession = {
          sid: 's1',
          uid,
          role: 'workspace',
          csrfToken: 'c1',
          exp: Date.now() + 60_000,
          createdAt: Date.now(),
        };
        next();
      });
      app.use('/api/credentials', createCredentialsRouter(h2.executionHistory));
      app.use('/api/vault', createVaultRouter(h2.executionHistory));
      app.use('/api/providers', createProvidersRouter(h2.providers, h2.studioStore, h2.executionHistory));

      let outboundCalls = 0;
      const smRandomKeyB64 = crypto.randomBytes(32).toString('base64');
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (reqUrl.includes('metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token')) {
          return makeJsonResponse(200, { access_token: 'mock-sm-token', expires_in: 3600 });
        }
        if (reqUrl.includes('secretmanager.googleapis.com')) {
          return makeJsonResponse(200, {
            payload: { data: Buffer.from(smRandomKeyB64, 'utf8').toString('base64') },
          });
        }
        outboundCalls += 1;
        if (reqUrl.includes('pollinations')) {
          return makeJsonResponse(200, { choices: [{ message: { content: 'Pollinations OK' } }] });
        }
        return makeJsonResponse(200, { choices: [{ message: { content: 'Groq New Key OK' } }] });
      }) as typeof globalThis.fetch;

      await withExpressServer(app, async (baseUrl) => {
        // Without Secret Manager in Cloud Run, sealing a new credential returns HTTP 503 MASTER_KEY_NOT_CONFIGURED (NOT VAULT_KEY_MISSING)
        const unconfiguredSeal = await origFetch(`${baseUrl}/api/credentials/seal`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerName: 'Groq',
            secret: 'gsk_BlockedWithoutSecretManager01',
          }),
        });
        expect(unconfiguredSeal.status).toBe(503);
        const unconfiguredSealJson = (await unconfiguredSeal.json()) as {
          errorCode?: string;
          configurationRequired?: boolean;
          vaultLocked?: boolean;
        };
        expect(unconfiguredSealJson.errorCode).toBe('MASTER_KEY_NOT_CONFIGURED');
        expect(unconfiguredSealJson.configurationRequired).toBe(true);
        expect(unconfiguredSealJson.vaultLocked).toBe(false);

        // Configure Secret Manager 256-bit master key for active Cloud Run sealing & restart durability
        process.env.MINATO_SECRET_MANAGER_SECRET =
          'projects/gentle-scout-bc43l/secrets/minato-credential-master-key/versions/latest';
        process.env.MINATO_CREDENTIAL_KEY_ID = 'sm-caseb';
        resetVaultCacheForTest();
        const smCloudStatus = await initializeCredentialService(true);
        expect(smCloudStatus.operational).toBe(true);
        expect(smCloudStatus.locked).toBe(false);
        expect(smCloudStatus.keySource).toBe('secret_manager');
        expect(smCloudStatus.canSealNewCredentials).toBe(true);
        expect(smCloudStatus.activeKeyId).toBe('sm-caseb');
        expect(smCloudStatus.durableAcrossRestarts).toBe(true);

        // Case B: attempting to reseal unreadable legacy enc:v2 returns HTTP 422 legacyPendingRecovery (NOT 503 VAULT_KEY_MISSING)
        const legacyResealCaseB = await origFetch(`${baseUrl}/api/credentials/seal`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerName: 'Cohere',
            secret: legacyV2Unknown,
          }),
        });
        expect(legacyResealCaseB.status).toBe(422);
        const legacyCaseBJson = (await legacyResealCaseB.json()) as {
          vaultLocked?: boolean;
          legacyPendingRecovery?: boolean;
          errorCode?: string;
        };
        expect(legacyCaseBJson.vaultLocked).toBe(false);
        expect(legacyCaseBJson.legacyPendingRecovery).toBe(true);
        expect(legacyCaseBJson.errorCode).not.toBe('VAULT_KEY_MISSING');

        // Sealing a new key while another provider has an unreadable enc:v2 succeeds with 200 enc_v3!
        const newKeySeal = await origFetch(`${baseUrl}/api/credentials/seal`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerName: 'Groq',
            secret: 'gsk_CoexistingNewGroqKey00001',
          }),
        });
        expect(newKeySeal.status).toBe(200);
        const newSealJson = (await newKeySeal.json()) as {
          format: string;
          sealed: string;
        };
        expect(newSealJson.format).toBe('enc_v3');
        expect(extractEncV3KeyId(newSealJson.sealed)).toBe('sm-caseb');

        // Sync Cohere (Case B legacy_pending_recovery), Groq (active enc:v3), and Pollinations (keyless active)
        const syncRes = await origFetch(`${baseUrl}/api/providers/sync`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ownerUid: uid,
            providers: [
              {
                name: 'Cohere',
                type: 'openai_compatible',
                url: 'https://api.cohere.ai/compatibility/v1/chat/completions',
                model: 'command-a-03-2025',
                key: '',
                sealedKey: legacyV2Unknown,
                enabled: true,
                priority: 10,
              },
              {
                name: 'Groq',
                type: 'openai_compatible',
                url: 'https://api.groq.com/openai/v1/chat/completions',
                model: 'openai/gpt-oss-120b',
                key: '',
                sealedKey: newSealJson.sealed,
                enabled: true,
                priority: 5,
              },
              {
                name: 'Pollinations',
                type: 'openai_compatible',
                url: 'https://gen.pollinations.ai/v1/chat/completions',
                model: 'openai',
                key: '',
                enabled: true,
                priority: 15,
              },
            ],
          }),
        });
        expect(syncRes.status).toBe(200);
        const syncData = (await syncRes.json()) as {
          providers: Array<{
            name: string;
            hasKey: boolean;
            decryptionError?: boolean;
            legacyPendingRecovery?: boolean;
            credentialState?: CredentialState;
            vaultLocked?: boolean;
            rawKeyFormat?: string;
          }>;
          available: string[];
          credentialStatus?: { locked?: boolean; operational?: boolean };
        };
        expect(syncData.credentialStatus?.locked).toBe(false);
        expect(syncData.credentialStatus?.operational).toBe(true);

        const cohere = syncData.providers.find((p) => p.name === 'Cohere');
        expect(cohere?.hasKey).toBe(true);
        expect(cohere?.vaultLocked).toBe(false);
        expect(cohere?.legacyPendingRecovery).toBe(true);
        expect(cohere?.credentialState).toBe('legacy_pending_recovery');
        expect(cohere?.rawKeyFormat).toBe('enc_v2');
        // Unreadable enc:v2 ciphertext stays intact in backend raw store!
        expect(h2.providers.getRawStored('Cohere', uid)?.key).toBe(legacyV2Unknown);

        // Coexistence: Groq & Pollinations remain active and runnable without interruption!
        const groq = syncData.providers.find((p) => p.name === 'Groq');
        expect(groq?.credentialState).toBe('active');
        expect(syncData.available).toContain('Groq');
        expect(syncData.available).toContain('Pollinations');
        expect(syncData.available).not.toContain('Cohere');

        // Unreadable Cohere fails before any outbound HTTP call
        const callsBeforeCohere = outboundCalls;
        await expect(
          h2.providers.ask([{ role: 'user', content: 'ping' }], 'Cohere', {
            ownerUid: uid,
            allowProviderFallback: false,
          })
        ).rejects.toThrow(/legada|pendiente de recuperación/i);
        expect(outboundCalls).toBe(callsBeforeCohere);

        // Active Groq & keyless Pollinations execute cleanly!
        const groqRes = await h2.providers.ask([{ role: 'user', content: 'ping' }], 'Groq', {
          ownerUid: uid,
          allowProviderFallback: false,
        });
        expect(groqRes.response).toBe('Groq New Key OK');
        const pollRes = await h2.providers.ask([{ role: 'user', content: 'ping' }], 'Pollinations', {
          ownerUid: uid,
          allowProviderFallback: false,
        });
        expect(pollRes.response).toBe('Pollinations OK');
      });

      // Case A: When MINATO_LEGACY_VAULT_SECRET is supplied, recoverable enc:v2 decrypts, verifies & re-seals to enc:v3!
      delete process.env.MINATO_SECRET_MANAGER_SECRET;
      delete process.env.MINATO_CREDENTIAL_KEY_ID;
      process.env.MINATO_LEGACY_VAULT_SECRET = legacySecret;
      process.env.MINATO_CREDENTIAL_MASTER_KEY = 'minato-persistent-master-2026-case-a';
      resetVaultCacheForTest();
      await initializeCredentialService(true);
      const caseARes = resealSecretForUser(legacyV2Recoverable, uid, {
        providerName: 'Cohere',
      });
      expect(caseARes.ok).toBe(true);
      expect(caseARes.migrated).toBe(true);
      expect(caseARes.verified).toBe(true);
      expect(caseARes.sealed.startsWith('enc:v3:')).toBe(true);
      expect(decryptSecretForUser(caseARes.sealed, uid)).toBe(origSecret);

      const caseABackup = resealSecretForUser(legacyV2BackupRecoverable, uid, {
        providerName: 'Cohere',
      });
      expect(caseABackup.ok).toBe(true);
      expect(decryptSecretForUser(caseABackup.sealed, uid)).toBe(origBackup);
    } finally {
      h2.cleanup();
    }
  });

  it('supports all 27+ preset providers, custom providers, multi-key pool CRUD, all 6 credentialStates, Cloud KMS / Secret Manager priority, and sanitized audit logs', async () => {
    const h = createTestHarness();
    const uid = 'uid-full-matrix-1';
    try {
      // 1. Verify >= 27 preset providers exist & custom provider works
      const presetEntries = Object.entries(PROVIDER_PRESETS);
      expect(presetEntries.length).toBeGreaterThanOrEqual(27);

      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        // Mock GCP Metadata + Secret Manager + Cloud KMS endpoints cleanly
        if (reqUrl.includes('metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token')) {
          return makeJsonResponse(200, { access_token: 'mock-gcp-token', expires_in: 3600 });
        }
        if (reqUrl.includes('secretmanager.googleapis.com')) {
          return makeJsonResponse(200, {
            payload: { data: Buffer.from('sm-managed-master-secret-32bytes!', 'utf8').toString('base64') },
          });
        }
        if (reqUrl.includes('cloudkms.googleapis.com') && reqUrl.includes(':decrypt')) {
          return makeJsonResponse(200, {
            plaintext: crypto.randomBytes(32).toString('base64'),
          });
        }
        if (reqUrl.includes('generativelanguage.googleapis.com')) {
          return makeJsonResponse(200, {
            candidates: [{ content: { parts: [{ text: 'Preset OK' }] } }],
          });
        }
        if (reqUrl.includes('api.anthropic.com')) {
          return makeJsonResponse(200, { content: [{ type: 'text', text: 'Anthropic OK' }] });
        }
        return makeJsonResponse(200, {
          choices: [{ message: { content: 'Preset OK' } }],
        });
      }) as typeof globalThis.fetch;

      // Cloud KMS priority check
      process.env.K_SERVICE = 'minato-kms-test';
      process.env.MINATO_KMS_KEY_RESOURCE = 'projects/p1/locations/global/keyRings/r1/cryptoKeys/k1';
      process.env.MINATO_KMS_WRAPPED_KEY = Buffer.from('mock-wrapped-dek').toString('base64');
      resetVaultCacheForTest();
      const kmsStatus = await initializeCredentialService(true);
      expect(kmsStatus.keySource).toBe('cloud_kms');
      expect(kmsStatus.externalKmsOrSecretManager).toBe(true);

      // Secret Manager priority check
      delete process.env.MINATO_KMS_KEY_RESOURCE;
      delete process.env.MINATO_KMS_WRAPPED_KEY;
      process.env.MINATO_SECRET_MANAGER_SECRET = 'projects/p1/secrets/minato-cred/versions/latest';
      resetVaultCacheForTest();
      const smStatus = await initializeCredentialService(true);
      expect(smStatus.keySource).toBe('secret_manager');
      expect(smStatus.externalKmsOrSecretManager).toBe(true);

      // Clear KMS/SM for provider matrix test
      delete process.env.MINATO_SECRET_MANAGER_SECRET;
      delete process.env.K_SERVICE;
      process.env.MINATO_CREDENTIAL_MASTER_KEY = 'matrix-master-key-32bytes-minimum!!';
      resetVaultCacheForTest();
      await initializeCredentialService(true);

      // Register all preset providers with remote keys (or keyless for Ollama/LM Studio/Pollinations) + 1 custom provider
      for (let i = 0; i < presetEntries.length; i += 1) {
        const [pName, preset] = presetEntries[i];
        const isLocalOrKeyless =
          preset.type === 'ollama' ||
          preset.url.includes('127.0.0.1') ||
          preset.url.includes('localhost') ||
          preset.url.includes('pollinations.ai');
        h.providers.upsert(
          pName,
          {
            type: preset.type,
            url: preset.url.includes('{account_id}')
              ? 'https://api.cloudflare.com/client/v4/accounts/acct123/ai/v1/chat/completions'
              : preset.url,
            model: preset.model,
            key: isLocalOrKeyless ? '' : `sk-preset-key-${i}-0000000000000001`,
            enabled: true,
            priority: i + 1,
          },
          uid
        );
      }
      h.providers.upsert(
        'CustomPrivateLLM',
        {
          type: 'openai_compatible',
          url: 'https://custom-llm.example.com/v1/chat/completions',
          model: 'custom-70b',
          key: 'sk-custom-private-key-0000000001',
          enabled: true,
          priority: 99,
        },
        uid
      );

      // Spot check remote/keyless execution across presets & custom provider (including Cloudflare non-local, Ollama skipped in SSRF mock, etc.)
      for (const sampleName of [
        'Groq',
        'Gemini',
        'Gemini AI Studio',
        'OpenRouter',
        'NVIDIA NIM',
        'Cohere',
        'Pollinations',
        'Anthropic',
        'CustomPrivateLLM',
      ]) {
        const res = await h.providers.ask([{ role: 'user', content: 'hi' }], sampleName, {
          ownerUid: uid,
          allowProviderFallback: false,
        });
        expect(res.provider).toBe(sampleName);
      }

      // 2. Multi-key pool CRUD (add 5 keys, update weight/priority, pause/enable, delete)
      const added = h.providers.addProviderKeys(
        'Groq',
        [
          { label: 'K2', key: 'gsk_poolKeyTwo0000000000000002', priority: 2, weight: 3 },
          { label: 'K3', key: 'gsk_poolKeyThree00000000000003', priority: 3, weight: 1 },
          { label: 'K4', key: 'gsk_poolKeyFour000000000000004', priority: 4, weight: 1 },
          { label: 'K5', key: 'gsk_poolKeyFive000000000000005', priority: 5, weight: 1 },
          { label: 'K6', key: 'gsk_poolKeySix0000000000000006', priority: 6, weight: 1 },
        ],
        uid
      );
      expect(added.backupKeys?.length).toBe(5);
      const rawGroq = h.providers.getRawStored('Groq', uid);
      expect(rawGroq?.key.startsWith('enc:v3:')).toBe(true);
      expect(rawGroq?.backupKeys?.every((b) => b.key.startsWith('enc:v3:'))).toBe(true);

      const k2Id = computeKeyId('gsk_poolKeyTwo0000000000000002');
      h.providers.updateProviderKey('Groq', k2Id, { enabled: false, weight: 5 }, uid);
      expect(h.providers.get('Groq', uid)?.backupKeys?.find((b) => b.id === k2Id)?.enabled).toBe(false);
      h.providers.deleteProviderKey('Groq', k2Id, uid);
      expect(h.providers.get('Groq', uid)?.backupKeys?.length).toBe(4);

      // 3. Verify all 6 clear credentialState values in listPublic()
      const stateUid = 'uid-six-states';
      // (a) no_credentials
      h.providers.upsert(
        'OpenRouter',
        {
          type: 'openai_compatible',
          url: 'https://openrouter.ai/api/v1/chat/completions',
          model: 'openai/gpt-oss-120b:free',
          key: '',
          enabled: true,
          priority: 1,
        },
        stateUid
      );
      // (b) legacy_pending_recovery
      h.providers.upsert(
        'Cohere',
        {
          type: 'openai_compatible',
          url: 'https://api.cohere.ai/compatibility/v1/chat/completions',
          model: 'command-a-03-2025',
          sealedKey: 'enc:v2:unknownSalt.unknownIv.unknownTag.unknownCipher',
          preserveUnreadableSealedKey: true,
          enabled: true,
          priority: 2,
        },
        stateUid
      );
      // (c) active
      h.providers.upsert(
        'Groq',
        {
          type: 'openai_compatible',
          url: 'https://api.groq.com/openai/v1/chat/completions',
          model: 'openai/gpt-oss-120b',
          key: 'gsk_ActiveStateKey000000000001',
          enabled: true,
          priority: 3,
        },
        stateUid
      );
      // (d) invalid (401)
      const invalidKey = 'sk-invalid-state-key-0000000001';
      h.providers.upsert(
        'Mistral',
        {
          type: 'openai_compatible',
          url: 'https://api.mistral.ai/v1/chat/completions',
          model: 'mistral-small-latest',
          key: invalidKey,
          enabled: true,
          priority: 4,
        },
        stateUid
      );
      const invalidLease = h.providers.acquireKeyForProvider('Mistral', stateUid);
      invalidLease.release(false, 10, new Error('HTTP 401 Unauthorized'), 401);

      // (e) auth_error (403)
      const authErrKey = 'nvapi-auth-err-state-key-000001';
      h.providers.upsert(
        'NVIDIA NIM',
        {
          type: 'openai_compatible',
          url: 'https://integrate.api.nvidia.com/v1/chat/completions',
          model: 'meta/llama-3.3-70b-instruct',
          key: authErrKey,
          enabled: true,
          priority: 5,
        },
        stateUid
      );
      const authLease = h.providers.acquireKeyForProvider('NVIDIA NIM', stateUid);
      authLease.release(false, 10, new Error('HTTP 403 Forbidden'), 403);

      // (f) temporarily_unavailable (429)
      const tempKey = 'AIzaSyTempRateLimitedStateKey01';
      h.providers.upsert(
        'Gemini',
        {
          type: 'gemini',
          url: 'https://generativelanguage.googleapis.com/v1beta',
          model: 'gemini-3.5-flash-lite',
          key: tempKey,
          enabled: true,
          priority: 6,
        },
        stateUid
      );
      const tempLease = h.providers.acquireKeyForProvider('Gemini', stateUid);
      tempLease.release(false, 10, new Error('HTTP 429 Too Many Requests'), 429);

      const pub = h.providers.listPublic(stateUid);
      expect(pub.find((p) => p.name === 'OpenRouter')?.credentialState).toBe('no_credentials');
      expect(pub.find((p) => p.name === 'Cohere')?.credentialState).toBe('legacy_pending_recovery');
      expect(pub.find((p) => p.name === 'Groq')?.credentialState).toBe('active');
      expect(pub.find((p) => p.name === 'Mistral')?.credentialState).toBe('invalid');
      expect(pub.find((p) => p.name === 'NVIDIA NIM')?.credentialState).toBe('auth_error');
      expect(pub.find((p) => p.name === 'Gemini')?.credentialState).toBe('temporarily_unavailable');

      // Audit log & public list never expose plaintext secrets
      const pubSerialized = JSON.stringify(pub);
      const auditSerialized = JSON.stringify(getCredentialAuditLog(50));
      expect(pubSerialized).not.toContain('gsk_ActiveStateKey000000000001');
      expect(pubSerialized).not.toContain(invalidKey);
      expect(auditSerialized).not.toContain('gsk_ActiveStateKey000000000001');
      expect(auditSerialized).not.toContain('matrix-master-key-32bytes-minimum!!');
    } finally {
      h.cleanup();
    }
  });

  it('prohibits cloud_run_managed active encryption, preserves historical cr48ce28 read-only recovery, and migrates safely to a 256-bit Secret Manager key across K_SERVICE/K_REVISION changes', async () => {
    const h = createTestHarness();
    const uid = 'uid-cr48ce28-migration-user';
    const uidOther = 'uid-cr48ce28-other-user';
    const syntheticApiKey = 'sk-synthetic-historical-cr48ce28-test-0001';

    try {
      const projectId = 'ais-us-east1-7dc64f9ae9424648b';
      const numericProjectId = '570376338122';
      const saEmail = 'ais-sandbox@ais-us-east1-7dc64f9ae9424648b.iam.gserviceaccount.com';
      const serviceName = 'ais-dev-2kldviiwfnhqmzhghuf5kh';
      const configName = 'ais-dev-2kldviiwfnhqmzhghuf5kh';

      // Build an authentic historical enc:v3:cr48ce28... ciphertext using the exact legacy cloud_run_managed formula
      const anchorMaterial = `cr-meta|p:${projectId}|n:${numericProjectId}|sa:${saEmail}|svc:${serviceName}|cfg:${configName}`;
      const crKeyBytes = crypto.hkdfSync(
        'sha256',
        Buffer.from(anchorMaterial, 'utf8'),
        Buffer.from(`minato-cr-salt:${projectId}:${serviceName}`, 'utf8'),
        Buffer.from('minato-credential-v3-cloudrun-managed', 'utf8'),
        32
      );
      const crKeyBuf = Buffer.from(crKeyBytes);
      const crKeyId =
        'cr' +
        crypto
          .createHash('sha256')
          .update('minato-cred-kid:')
          .update(crKeyBuf)
          .digest('hex')
          .slice(0, 6);
      expect(crKeyId).toBe('cr48ce28');

      const recordSalt = crypto.randomBytes(12);
      const recordIv = crypto.randomBytes(12);
      const uidHash8 = crypto
        .createHash('sha256')
        .update(`minato-cred-uid:${uid}`, 'utf8')
        .digest('hex')
        .slice(0, 8);
      const recordKey = Buffer.from(
        crypto.hkdfSync(
          'sha256',
          crKeyBuf,
          recordSalt,
          Buffer.from(`minato-cred-v3|kid:${crKeyId}|uid:${uid}`, 'utf8'),
          32
        )
      );
      const cipher = crypto.createCipheriv('aes-256-gcm', recordKey, recordIv);
      cipher.setAAD(Buffer.from(`minato-cred-v3:${crKeyId}:${uid}`, 'utf8'));
      const ct = Buffer.concat([cipher.update(syntheticApiKey, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      const historicalCipher = `enc:v3:${crKeyId}.${uidHash8}.${recordSalt.toString('base64url')}.${recordIv.toString('base64url')}.${tag.toString('base64url')}.${ct.toString('base64url')}`;

      expect(extractEncV3KeyId(historicalCipher)).toBe('cr48ce28');

      // 1. Mock Cloud Run metadata server without Secret Manager configured
      let secretManagerPayload = '';
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (reqUrl.includes('computeMetadata/v1/project/project-id')) {
          return new Response(projectId, { status: 200 });
        }
        if (reqUrl.includes('computeMetadata/v1/project/numeric-project-id')) {
          return new Response(numericProjectId, { status: 200 });
        }
        if (reqUrl.includes('computeMetadata/v1/instance/service-accounts/default/email')) {
          return new Response(saEmail, { status: 200 });
        }
        if (reqUrl.includes('computeMetadata/v1/instance/service-accounts/default/token')) {
          return makeJsonResponse(200, { access_token: 'mock-sm-token', expires_in: 3600 });
        }
        if (reqUrl.includes('secretmanager.googleapis.com')) {
          return makeJsonResponse(200, {
            payload: { data: Buffer.from(secretManagerPayload, 'utf8').toString('base64') },
          });
        }
        return makeJsonResponse(404, { error: 'not found' });
      }) as typeof globalThis.fetch;

      process.env.K_SERVICE = serviceName;
      process.env.K_CONFIGURATION = configName;
      process.env.K_REVISION = `${serviceName}-00001-aaa`;
      resetVaultCacheForTest();

      const unconfigured = await initializeCredentialService(true);
      expect(unconfigured.operational).toBe(true);
      expect(unconfigured.locked).toBe(false);
      expect(unconfigured.keySource).toBe('unconfigured');
      expect(unconfigured.canSealNewCredentials).toBe(false);
      expect(unconfigured.configurationRequired).toBe(true);
      expect(unconfigured.historicalReadOnlyKeysLoaded).toBeGreaterThanOrEqual(1);

      // Must refuse encrypting NEW credentials or resealing while unconfigured, while allowing read-only decrypt
      expect(() => encryptSecretForUser('sk-new-blocked-001', uid)).toThrow(
        MasterKeyConfigurationError
      );
      const blockedReseal = resealSecretForUser(historicalCipher, uid, { providerName: 'OpenAI' });
      expect(blockedReseal.ok).toBe(false);
      expect(blockedReseal.configurationRequired).toBe(true);
      expect(blockedReseal.errorCode).toBe('MASTER_KEY_NOT_CONFIGURED');

      const readOnlyDecrypt = tryDecryptSecretForUser(historicalCipher, uid);
      expect(readOnlyDecrypt.ok).toBe(true);
      if (readOnlyDecrypt.ok) {
        expect(readOnlyDecrypt.value).toBe(syntheticApiKey);
        expect(readOnlyDecrypt.isHistoricalKey).toBe(true);
      }
      // Cross-UID access on historical key still fails strictly!
      const crossUidReadOnly = tryDecryptSecretForUser(historicalCipher, uidOther);
      expect(crossUidReadOnly.ok).toBe(false);

      // 2. Reject weak/short Secret Manager payload without falling back to cloud_run_managed
      secretManagerPayload = 'too-short-weak-secret';
      process.env.MINATO_SECRET_MANAGER_SECRET =
        'projects/gentle-scout-bc43l/secrets/minato-credential-master-key/versions/latest';
      process.env.MINATO_CREDENTIAL_KEY_ID = 'sm-prod-26';
      resetVaultCacheForTest();
      const weakSmStatus = await initializeCredentialService(true);
      expect(weakSmStatus.keySource).toBe('unconfigured');
      expect(weakSmStatus.canSealNewCredentials).toBe(false);
      expect(weakSmStatus.configurationError).toBeTruthy();

      // 3. Configure cryptographically random 256-bit Secret Manager key -> active sealing + cr48ce28 migration succeeds!
      const random256BitB64 = crypto.randomBytes(32).toString('base64');
      secretManagerPayload = random256BitB64;
      resetVaultCacheForTest();
      const smStatus = await initializeCredentialService(true);
      expect(smStatus.operational).toBe(true);
      expect(smStatus.locked).toBe(false);
      expect(smStatus.keySource).toBe('secret_manager');
      expect(smStatus.canSealNewCredentials).toBe(true);
      expect(smStatus.activeKeyId).toBe('sm-prod-26');
      expect(smStatus.externalKmsOrSecretManager).toBe(true);
      expect(smStatus.durableAcrossRestarts).toBe(true);

      // Migrate historical enc:v3:cr48ce28... -> enc:v3:sm-prod-26...
      const migrated = resealSecretForUser(historicalCipher, uid, { providerName: 'OpenAI' });
      expect(migrated.ok).toBe(true);
      expect(migrated.migrated).toBe(true);
      expect(migrated.verified).toBe(true);
      expect(migrated.keyId).toBe('sm-prod-26');
      expect(extractEncV3KeyId(migrated.sealed)).toBe('sm-prod-26');
      expect(decryptSecretForUser(migrated.sealed, uid)).toBe(syntheticApiKey);

      // 4. Survival across simulated container restart, K_REVISION change, AND K_SERVICE change!
      const freshRestartDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-sm-restart-'));
      try {
        process.env.MINATO_DATA_DIR = freshRestartDir;
        process.env.K_SERVICE = 'ais-pre-new-cloudrun-service';
        process.env.K_CONFIGURATION = 'ais-pre-new-cloudrun-service';
        process.env.K_REVISION = 'ais-pre-new-cloudrun-service-00007-zzz';
        resetVaultCacheForTest();
        const postMoveStatus = await initializeCredentialService(true);
        expect(postMoveStatus.keySource).toBe('secret_manager');
        expect(postMoveStatus.activeKeyId).toBe('sm-prod-26');
        expect(decryptSecretForUser(migrated.sealed, uid)).toBe(syntheticApiKey);
        const crossUidAfterMove = tryDecryptSecretForUser(migrated.sealed, uidOther);
        expect(crossUidAfterMove.ok).toBe(false);
        expect(crossUidAfterMove.errorCode).toBe('UID_ISOLATION_MISMATCH');
        expect(() => decryptSecretForUser(migrated.sealed, uidOther)).toThrow(/Aislamiento criptográfico|otro usuario/i);
      } finally {
        process.env.MINATO_DATA_DIR = h.dataDir;
        fs.rmSync(freshRestartDir, { recursive: true, force: true });
      }

      // 5. Audit logs must NEVER leak synthetic key or Secret Manager raw payload
      const auditSerialized = JSON.stringify(getCredentialAuditLog(50));
      expect(auditSerialized).not.toContain(syntheticApiKey);
      expect(auditSerialized).not.toContain(random256BitB64);
    } finally {
      h.cleanup();
    }
  });
});
