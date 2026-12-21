import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  encryptSecretForUser,
  getCredentialSystemStatus,
  inspectEncryptedSecret,
  isZkKeyId,
  resealSecretForUser,
  resetVaultCacheForTest,
  tryDecryptSecret,
  tryDecryptSecretForUser,
} from '../server/credentialService.ts';
import { ProviderRegistry } from '../server/providers.ts';
import { createCredentialsRouter } from '../server/routes/providers.ts';
import type { AuthenticatedRequest } from '../server/security.ts';
import {
  confirmZkVaultCreation,
  getZkVaultSessionState,
  initiateZkVaultCreation,
  lockZkVault,
  resetZkVaultStateForTests,
  unlockZkVaultWithPassphrase,
} from '../server/zeroKnowledgeVault.ts';
import {
  apiFetch,
  clearClientSession,
  exchangeFirebaseIdToken,
  notifyZkVaultRefresh,
  subscribeBootIdChange,
  subscribeZkVaultRefresh,
} from '../src/utils/http.ts';

const TEST_KDF = { N: 4096, r: 8, p: 1, keyLen: 32 };
const UID_A = 'zkRecoveryUser_001';
const PASS_A = 'Minato-Recovery-Passphrase-2026!';
const PASS_OTHER = 'Minato-Other-Vault-Pass-2026#';
const SYNTHETIC_KEY = 'sk-proj-zk-recovery-synthetic-key-9876543210';

async function createAndUnlockVault(uid: string, passphrase: string) {
  const staged = await initiateZkVaultCreation({
    uid,
    passphrase,
    kdfParams: TEST_KDF,
  });
  const confirmed = await confirmZkVaultCreation({
    uid,
    pendingToken: staged.pendingToken,
    savedConfirmation: true,
    recoveryCodeCheck: staged.recoveryCode,
  });
  return {
    envelope: confirmed.envelope,
    recoveryCode: staged.recoveryCode,
    keyId: confirmed.envelope.keyId,
  };
}

describe('Zero-Knowledge Vault lock detection, recovery & sync', () => {
  const origPrevKeys = process.env.MINATO_CREDENTIAL_PREVIOUS_KEYS;

  beforeEach(() => {
    resetZkVaultStateForTests();
    resetVaultCacheForTest();
    delete process.env.MINATO_CREDENTIAL_PREVIOUS_KEYS;
  });

  afterEach(() => {
    resetZkVaultStateForTests();
    resetVaultCacheForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    clearClientSession();
    if (origPrevKeys === undefined) {
      delete process.env.MINATO_CREDENTIAL_PREVIOUS_KEYS;
    } else {
      process.env.MINATO_CREDENTIAL_PREVIOUS_KEYS = origPrevKeys;
    }
  });

  it('detects ZK_VAULT_LOCKED after simulated backend restart, protects ciphertext, and recovers intact upon re-unlock', async () => {
    const vault = await createAndUnlockVault(UID_A, PASS_A);
    expect(isZkKeyId(vault.keyId)).toBe(true);

    // Seal a credential while vault is unlocked
    const sealed = encryptSecretForUser(SYNTHETIC_KEY, UID_A);
    expect(sealed.startsWith(`enc:v3:${vault.keyId}.`)).toBe(true);

    // Register provider with the sealed credential in ProviderRegistry
    const registry = new ProviderRegistry();
    registry.upsert(
      'Groq',
      {
        type: 'openai',
        url: 'https://api.groq.com/openai/v1',
        model: 'llama-3.3-70b-versatile',
        sealedKey: sealed,
        enabled: true,
        priority: 1,
        preserveUnreadableSealedKey: true,
      },
      UID_A
    );

    const getRawStored = (name: string) =>
      (
        registry as unknown as {
          userProviders: Map<string, Map<string, { key: string }>>;
        }
      ).userProviders
        .get(UID_A)
        ?.get(name)?.key;

    const rawBeforeRestart = getRawStored('Groq');
    expect(rawBeforeRestart?.startsWith(`enc:v3:${vault.keyId}.`)).toBe(true);

    // Verify active state while unlocked
    const unlockedPub = registry.listPublic(UID_A).find((p) => p.name === 'Groq');
    expect(unlockedPub?.credentialState).toBe('active');
    expect(unlockedPub?.vaultLocked).toBe(false);
    expect(getCredentialSystemStatus(UID_A).zkVaultUnlocked).toBe(true);
    expect(getCredentialSystemStatus(UID_A).zkVaultKeyId).toBe(vault.keyId);

    // Simulate backend restart (all in-memory unlockedSessions wiped)
    resetZkVaultStateForTests();
    expect(getZkVaultSessionState(UID_A).unlocked).toBe(false);

    // Direct decrypt reports ZK_VAULT_LOCKED (NOT CREDENTIAL_KEY_MISMATCH or MINATO_CREDENTIAL_PREVIOUS_KEYS)
    const lockedRes = tryDecryptSecretForUser(sealed, UID_A);
    expect(lockedRes.ok).toBe(false);
    expect(lockedRes.vaultLocked).toBe(true);
    expect(lockedRes.keyId).toBe(vault.keyId);
    expect(lockedRes.errorCode).toBe('ZK_VAULT_LOCKED');
    expect(lockedRes.error).toContain(vault.keyId);
    expect(lockedRes.error).not.toContain('MINATO_CREDENTIAL_PREVIOUS_KEYS');

    const compatRes = tryDecryptSecret(sealed, UID_A);
    expect(compatRes.ok).toBe(false);
    expect(compatRes.vaultLocked).toBe(true);
    expect(compatRes.errorCode).toBe('ZK_VAULT_LOCKED');
    expect(compatRes.keyId).toBe(vault.keyId);

    // Reseal refuses to mutate/overwrite and reports vaultLocked=true
    const resealRes = resealSecretForUser(sealed, UID_A, { providerName: 'Groq' });
    expect(resealRes.ok).toBe(false);
    expect(resealRes.vaultLocked).toBe(true);
    expect(resealRes.errorCode).toBe('ZK_VAULT_LOCKED');

    // Sync/upsert while locked with preserveUnreadableSealedKey MUST keep ciphertext byte-for-byte intact
    registry.upsert(
      'GroqLocked',
      {
        type: 'openai',
        url: 'https://api.groq.com/openai/v1',
        model: 'llama-3.3-70b-versatile',
        sealedKey: sealed,
        enabled: true,
        priority: 2,
        preserveUnreadableSealedKey: true,
      },
      UID_A
    );
    expect(getRawStored('GroqLocked')).toBe(sealed);

    // ProviderRegistry.listPublic exposes zk_vault_locked (NOT legacy_pending_recovery, NOT decryptionError)
    const lockedPub = registry.listPublic(UID_A).find((p) => p.name === 'Groq');
    expect(lockedPub?.credentialState).toBe('zk_vault_locked');
    expect(lockedPub?.vaultLocked).toBe(true);
    expect(lockedPub?.vaultRequiredKeyId).toBe(vault.keyId);
    expect(lockedPub?.decryptionErrorCode).toBe('ZK_VAULT_LOCKED');
    expect(lockedPub?.keyFormat).toBe('enc_v3');
    expect(lockedPub?.decryptionError).toBeUndefined();
    expect(lockedPub?.legacyPendingRecovery).toBeUndefined();
    expect(getCredentialSystemStatus(UID_A).zkVaultUnlocked).toBe(false);

    // Re-unlock the SAME vault with original passphrase
    const unlockedAgain = await unlockZkVaultWithPassphrase({
      uid: UID_A,
      passphrase: PASS_A,
      envelope: vault.envelope,
    });
    expect(unlockedAgain.unlocked).toBe(true);
    expect(unlockedAgain.keyId).toBe(vault.keyId);

    // Original ciphertext decrypts verbatim without re-encrypting or modifying it
    const recovered = tryDecryptSecretForUser(sealed, UID_A);
    expect(recovered.ok).toBe(true);
    expect(recovered.value).toBe(SYNTHETIC_KEY);
    expect(recovered.keyId).toBe(vault.keyId);

    const recoveredPub = registry.listPublic(UID_A).find((p) => p.name === 'Groq');
    expect(recoveredPub?.credentialState).toBe('active');
    expect(recoveredPub?.vaultLocked).toBe(false);
    expect(recoveredPub?.hasKey).toBe(true);

    // Confirm raw stored ciphertexts remained completely unchanged across restart and re-unlock
    expect(getRawStored('Groq')).toBe(rawBeforeRestart);
    expect(getRawStored('GroqLocked')).toBe(sealed);
  });

  it('returns HTTP 423 and vaultLocked=true from POST /api/credentials/seal when sealing a locked zk* credential', async () => {
    const vault = await createAndUnlockVault(UID_A, PASS_A);
    const sealed = encryptSecretForUser(SYNTHETIC_KEY, UID_A);
    lockZkVault(UID_A);

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as AuthenticatedRequest).minatoSession = {
        role: 'workspace',
        uid: UID_A,
        email: `${UID_A}@example.test`,
        emailVerified: true,
        csrfToken: 'csrf-test',
        exp: Date.now() + 60_000,
      };
      next();
    });
    app.use('/api/credentials', createCredentialsRouter());

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const addr = server.address() as AddressInfo;
      const statusRes = await fetch(`http://127.0.0.1:${addr.port}/api/credentials/status`);
      const statusJson = (await statusRes.json()) as {
        locked: boolean;
        zkVaultUnlocked: boolean;
      };
      expect(statusJson.locked).toBe(false);
      expect(statusJson.zkVaultUnlocked).toBe(false);

      const sealRes = await fetch(`http://127.0.0.1:${addr.port}/api/credentials/seal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerName: 'Groq', secret: sealed }),
      });
      expect(sealRes.status).toBe(423);
      const sealJson = (await sealRes.json()) as {
        vaultLocked: boolean;
        errorCode: string;
        error: string;
      };
      expect(sealJson.vaultLocked).toBe(true);
      expect(sealJson.errorCode).toBe('ZK_VAULT_LOCKED');
      expect(sealJson.error).toContain(vault.keyId);
      expect(sealJson.error).not.toContain('MINATO_CREDENTIAL_PREVIOUS_KEYS');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('NEVER uses MINATO_CREDENTIAL_PREVIOUS_KEYS to decrypt zk* credentials', async () => {
    const vault = await createAndUnlockVault(UID_A, PASS_A);
    const sealed = encryptSecretForUser(SYNTHETIC_KEY, UID_A);
    lockZkVault(UID_A);

    // Even with a populated MINATO_CREDENTIAL_PREVIOUS_KEYS env var, zk* credentials must stay isolated
    const dummyPrevKey = crypto.randomBytes(32).toString('base64url');
    process.env.MINATO_CREDENTIAL_PREVIOUS_KEYS = `${vault.keyId}:${dummyPrevKey}`;
    resetVaultCacheForTest();

    const res = tryDecryptSecretForUser(sealed, UID_A);
    expect(res.ok).toBe(false);
    expect(res.vaultLocked).toBe(true);
    expect(res.errorCode).toBe('ZK_VAULT_LOCKED');
    expect(res.error).not.toContain('MINATO_CREDENTIAL_PREVIOUS_KEYS');
  });

  it('detects session expiration due to idleTimeoutMs and ttlMs', async () => {
    vi.useFakeTimers();
    const baseTime = new Date('2026-12-18T12:00:00Z').getTime();
    vi.setSystemTime(baseTime);

    const vault = await createAndUnlockVault(UID_A, PASS_A);
    const sealed = encryptSecretForUser(SYNTHETIC_KEY, UID_A);
    lockZkVault(UID_A);

    // Unlock with short idleTimeoutMs (10s) and verify expiry after inactivity
    await unlockZkVaultWithPassphrase({
      uid: UID_A,
      passphrase: PASS_A,
      envelope: vault.envelope,
      idleTimeoutMs: 10_000,
      ttlMs: 60_000,
    });
    expect(tryDecryptSecretForUser(sealed, UID_A).ok).toBe(true);

    vi.setSystemTime(baseTime + 15_000);
    expect(getZkVaultSessionState(UID_A).unlocked).toBe(false);
    const idleExpired = tryDecryptSecretForUser(sealed, UID_A);
    expect(idleExpired.ok).toBe(false);
    expect(idleExpired.vaultLocked).toBe(true);
    expect(idleExpired.errorCode).toBe('ZK_VAULT_LOCKED');

    // Unlock again with short ttlMs (20s) and verify absolute TTL expiry
    await unlockZkVaultWithPassphrase({
      uid: UID_A,
      passphrase: PASS_A,
      envelope: vault.envelope,
      idleTimeoutMs: 60_000,
      ttlMs: 20_000,
    });
    expect(tryDecryptSecretForUser(sealed, UID_A).ok).toBe(true);

    vi.setSystemTime(baseTime + 40_000);
    expect(getZkVaultSessionState(UID_A).unlocked).toBe(false);
    const ttlExpired = tryDecryptSecretForUser(sealed, UID_A);
    expect(ttlExpired.ok).toBe(false);
    expect(ttlExpired.vaultLocked).toBe(true);
    expect(ttlExpired.errorCode).toBe('ZK_VAULT_LOCKED');
  });

  it('reports ZK_VAULT_KEY_MISMATCH when a different ZK vault keyId is unlocked for the same UID', async () => {
    const vaultOriginal = await createAndUnlockVault(UID_A, PASS_A);
    const sealed = encryptSecretForUser(SYNTHETIC_KEY, UID_A);
    resetZkVaultStateForTests();

    const vaultOther = await createAndUnlockVault(UID_A, PASS_OTHER);
    expect(vaultOther.keyId).not.toBe(vaultOriginal.keyId);

    const mismatch = tryDecryptSecretForUser(sealed, UID_A);
    expect(mismatch.ok).toBe(false);
    expect(mismatch.vaultLocked).toBe(true);
    expect(mismatch.keyId).toBe(vaultOriginal.keyId);
    expect(mismatch.errorCode).toBe('ZK_VAULT_KEY_MISMATCH');
    expect(mismatch.error).toContain(vaultOther.keyId);
    expect(mismatch.error).toContain(vaultOriginal.keyId);
    expect(mismatch.error).not.toContain('MINATO_CREDENTIAL_PREVIOUS_KEYS');
  });

  it('preserves non-ZK enc:v3, enc:v2, and enc:v1 classification compatibility', () => {
    expect(isZkKeyId('cr48ce28')).toBe(false);
    expect(isZkKeyId('ab12cd34')).toBe(false);
    expect(isZkKeyId('zk4a10c2')).toBe(true);

    const fakeSalt = crypto.randomBytes(12).toString('base64url');
    const fakeIv = crypto.randomBytes(12).toString('base64url');
    const fakeTag = crypto.randomBytes(16).toString('base64url');
    const fakeCt = crypto.randomBytes(16).toString('base64url');
    const uidTag = crypto
      .createHash('sha256')
      .update(`minato-cred-uid:${UID_A}`)
      .digest('hex')
      .slice(0, 8);
    const nonZkV3 = `enc:v3:ab12cd34.${uidTag}.${fakeSalt}.${fakeIv}.${fakeTag}.${fakeCt}`;
    const nonZkRes = tryDecryptSecretForUser(nonZkV3, UID_A);
    expect(nonZkRes.ok).toBe(false);
    expect(nonZkRes.vaultLocked).toBe(false);
    expect(nonZkRes.errorCode).toBe('CREDENTIAL_KEY_MISMATCH');

    expect(inspectEncryptedSecret(`enc:v2:${fakeIv}.${fakeTag}.${fakeCt}`)).toBe('enc_v2');
    expect(inspectEncryptedSecret(`enc:v1:${fakeIv}.${fakeTag}.${fakeCt}`)).toBe('enc_v1');
  });

  it('emits frontend bootId change and ZK vault refresh events cleanly', async () => {
    const bootEvents: Array<{ prevBootId: string | null; nextBootId: string }> = [];
    const refreshEvents: string[] = [];
    const unsubBoot = subscribeBootIdChange((ctx) => bootEvents.push(ctx));
    const unsubRefresh = subscribeZkVaultRefresh((reason) => refreshEvents.push(reason));

    try {
      const mockFetch = vi
        .fn()
        // First call: exchangeFirebaseIdToken sets boot-1
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              token: 'sess-1',
              csrfToken: 'csrf-1',
              uid: UID_A,
              bootId: 'boot-1',
            }),
            {
              status: 200,
              headers: {
                'Content-Type': 'application/json',
                'X-Minato-Boot-Id': 'boot-1',
              },
            }
          )
        )
        // Second call: apiFetch receives boot-2 -> must emit bootId change!
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'X-Minato-Boot-Id': 'boot-2',
            },
          })
        );
      vi.stubGlobal('fetch', mockFetch);

      await exchangeFirebaseIdToken('fake-id-token');
      await apiFetch('/api/health');

      expect(bootEvents).toEqual([{ prevBootId: 'boot-1', nextBootId: 'boot-2' }]);

      notifyZkVaultRefresh('provider_vault_locked');
      expect(refreshEvents).toEqual(['provider_vault_locked']);
    } finally {
      unsubBoot();
      unsubRefresh();
    }
  });

  it('enforces frontend auto-migration guard and unlock panel visibility rules', () => {
    const appSource = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');
    const providersTabSource = fs.readFileSync(
      path.resolve('src/components/ProvidersTab.tsx'),
      'utf8'
    );
    const zkSectionSource = fs.readFileSync(
      path.resolve('src/components/ZkVaultSection.tsx'),
      'utf8'
    );

    // App.tsx excludes zk* enc:v3 credentials from login auto-migration
    expect(appSource).toContain('if (!kid || isZkEncV3(raw)) return false;');
    expect(appSource).toContain("notifyZkVaultRefresh('provider_vault_locked')");

    // ProvidersTab.tsx keeps ZkVaultSection visible even with local fallback keys
    expect(providersTabSource).toContain('zkLockedWithFallbackKey');
    expect(providersTabSource).toContain("case 'zk_vault_locked':");
    expect(providersTabSource).toContain('INTACTA · BLOQUEADA');

    // ZkVaultSection.tsx listens to bootId changes, focus, visibilitychange, and refresh events
    expect(zkSectionSource).toContain('subscribeBootIdChange');
    expect(zkSectionSource).toContain('subscribeZkVaultRefresh');
    expect(zkSectionSource).toContain("window.addEventListener('focus'");
    expect(zkSectionSource).toContain("document.addEventListener('visibilitychange'");
  });
});
