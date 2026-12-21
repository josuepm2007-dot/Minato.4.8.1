import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  encryptSecretForUser,
  getCredentialAuditLog,
  getCredentialSystemStatus,
  inspectEncryptedSecret,
  redactSecrets,
  sanitizeForExport,
  tryDecryptSecretForUser,
} from '../server/credentialService.ts';
import { createZkVaultRouter } from '../server/routes/zkVault.ts';
import type { AuthenticatedRequest } from '../server/security.ts';
import {
  changeZkVaultPassphrase,
  confirmZkVaultCreation,
  getZkVaultSessionState,
  initiateZkVaultCreation,
  lockZkVault,
  recoverZkVaultWithCode,
  resetZkVaultStateForTests,
  rotateZkVaultUmk,
  unlockZkVaultWithPassphrase,
} from '../server/zeroKnowledgeVault.ts';

const TEST_KDF = { N: 4096, r: 8, p: 1, keyLen: 32 }; // Fast bounded scrypt for unit tests
const UID_A = 'zkUserAlpha_001';
const UID_B = 'zkUserBeta_002';
const PASS_A = 'Minato-Alpha-Passphrase-2026!';
const PASS_A_NEW = 'Minato-Alpha-Rotated-2027#';
const PASS_B = 'Minato-Beta-Passphrase-2026!';
const SYNTHETIC_KEY = 'sk-proj-synthetic-zk-test-key-0123456789ABCDEF';

function flipFirstBase64UrlByte(value: string): string {
  const buf = Buffer.from(value, 'base64url');
  buf[0] ^= 0xff;
  return buf.toString('base64url');
}

function buildTestApp(injectedUid?: string) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (injectedUid) {
      (req as AuthenticatedRequest).minatoSession = {
        role: 'workspace',
        uid: injectedUid,
        email: `${injectedUid}@example.test`,
        emailVerified: true,
        csrfToken: 'test-csrf',
        exp: Date.now() + 60_000,
      };
    }
    next();
  });
  app.use('/api/vault/zk', createZkVaultRouter());
  return app;
}

async function postJson(
  app: express.Express,
  route: string,
  body: unknown
): Promise<{ status: number; body: Record<string, any> }> {
  const server = await new Promise<ReturnType<express.Express['listen']>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as Record<string, any>;
    return { status: res.status, body: json };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('Zero-Knowledge Vault ($0)', () => {
  beforeEach(() => {
    resetZkVaultStateForTests();
  });

  afterEach(() => {
    resetZkVaultStateForTests();
  });

  it('1. creates vault in 2 steps requiring explicit recovery confirmation and matching code', async () => {
    const staged = await initiateZkVaultCreation({
      uid: UID_A,
      passphrase: PASS_A,
      kdfParams: TEST_KDF,
    });
    expect(staged.passphraseVerified).toBe(true);
    expect(staged.recoveryVerified).toBe(true);
    expect(staged.keyId).toMatch(/^zk[0-9a-f]{6}$/);
    expect(staged.recoveryCode).toMatch(/^MNTR-([0-9A-F]{8}-){7}[0-9A-F]{8}$/);
    expect(getZkVaultSessionState(UID_A).unlocked).toBe(false);

    // Ensure no plaintext secrets exist inside Firestore envelope
    const rawEnvelopeJson = JSON.stringify(staged.envelope);
    expect(rawEnvelopeJson).not.toContain(PASS_A);
    expect(rawEnvelopeJson).not.toContain(staged.recoveryCode);

    // Reject missing confirmation
    await expect(
      confirmZkVaultCreation({
        uid: UID_A,
        pendingToken: staged.pendingToken,
        savedConfirmation: false,
        recoveryCodeCheck: staged.recoveryCode,
      })
    ).rejects.toThrow();

    // Reject wrong recovery code
    await expect(
      confirmZkVaultCreation({
        uid: UID_A,
        pendingToken: staged.pendingToken,
        savedConfirmation: true,
        recoveryCodeCheck: 'MNTR-00000000-00000000-00000000-00000000-00000000-00000000-00000000-00000000',
      })
    ).rejects.toThrow();

    // Accept valid confirmation and unlock session
    const confirmed = await confirmZkVaultCreation({
      uid: UID_A,
      pendingToken: staged.pendingToken,
      savedConfirmation: true,
      recoveryCodeCheck: staged.recoveryCode,
    });
    expect(confirmed.recoveryVerified).toBe(true);
    expect(confirmed.session.unlocked).toBe(true);
    expect(confirmed.session.keyId).toBe(staged.keyId);
    expect(getCredentialSystemStatus(UID_A).keySource).toBe('zk_vault');
  });

  it('2. unlocks vault with correct passphrase', async () => {
    const staged = await initiateZkVaultCreation({ uid: UID_A, passphrase: PASS_A, kdfParams: TEST_KDF });
    await confirmZkVaultCreation({
      uid: UID_A,
      pendingToken: staged.pendingToken,
      savedConfirmation: true,
      recoveryCodeCheck: staged.recoveryCode,
    });
    lockZkVault(UID_A);
    expect(getZkVaultSessionState(UID_A).unlocked).toBe(false);

    const session = await unlockZkVaultWithPassphrase({
      uid: UID_A,
      passphrase: PASS_A,
      envelope: staged.envelope,
    });
    expect(session.unlocked).toBe(true);
    expect(session.keyId).toBe(staged.keyId);
  });

  it('3. rejects wrong passphrase and locks out after repeated failures', async () => {
    const staged = await initiateZkVaultCreation({ uid: UID_A, passphrase: PASS_A, kdfParams: TEST_KDF });
    for (let i = 0; i < 5; i += 1) {
      await expect(
        unlockZkVaultWithPassphrase({
          uid: UID_A,
          passphrase: `Wrong-Passphrase-${i}!`,
          envelope: staged.envelope,
        })
      ).rejects.toThrow();
    }
    await expect(
      unlockZkVaultWithPassphrase({
        uid: UID_A,
        passphrase: PASS_A,
        envelope: staged.envelope,
      })
    ).rejects.toThrow(/demasiados intentos/i);
  });

  it('4 & 5. recovers with valid Recovery Code and rejects wrong Recovery Code', async () => {
    const staged = await initiateZkVaultCreation({ uid: UID_A, passphrase: PASS_A, kdfParams: TEST_KDF });
    await expect(
      recoverZkVaultWithCode({
        uid: UID_A,
        recoveryCode: 'MNTR-FFFFFFFF-FFFFFFFF-FFFFFFFF-FFFFFFFF-FFFFFFFF-FFFFFFFF-FFFFFFFF-FFFFFFFF',
        envelope: staged.envelope,
      })
    ).rejects.toThrow();

    const recovered = await recoverZkVaultWithCode({
      uid: UID_A,
      recoveryCode: staged.recoveryCode,
      envelope: staged.envelope,
      newPassphrase: PASS_A_NEW,
    });
    expect(recovered.session.unlocked).toBe(true);
    expect(recovered.updatedEnvelope).toBeDefined();

    // Old passphrase no longer works, new passphrase unlocks the same keyId
    lockZkVault(UID_A);
    await expect(
      unlockZkVaultWithPassphrase({
        uid: UID_A,
        passphrase: PASS_A,
        envelope: recovered.updatedEnvelope!,
      })
    ).rejects.toThrow();
    const reopened = await unlockZkVaultWithPassphrase({
      uid: UID_A,
      passphrase: PASS_A_NEW,
      envelope: recovered.updatedEnvelope!,
    });
    expect(reopened.keyId).toBe(staged.keyId);
  });

  it('6. changes passphrase without changing UMK or breaking existing enc:v3 credentials', async () => {
    const staged = await initiateZkVaultCreation({ uid: UID_A, passphrase: PASS_A, kdfParams: TEST_KDF });
    await confirmZkVaultCreation({
      uid: UID_A,
      pendingToken: staged.pendingToken,
      savedConfirmation: true,
      recoveryCodeCheck: staged.recoveryCode,
    });

    const sealed = encryptSecretForUser(SYNTHETIC_KEY, UID_A);
    expect(sealed.startsWith(`enc:v3:${staged.keyId}.`)).toBe(true);
    expect(sealed.length).toBeLessThanOrEqual(500);

    const changed = await changeZkVaultPassphrase({
      uid: UID_A,
      currentPassphrase: PASS_A,
      newPassphrase: PASS_A_NEW,
      envelope: staged.envelope,
    });
    expect(changed.updatedEnvelope.keyId).toBe(staged.keyId);

    resetZkVaultStateForTests();
    await unlockZkVaultWithPassphrase({
      uid: UID_A,
      passphrase: PASS_A_NEW,
      envelope: changed.updatedEnvelope,
    });
    const decrypted = tryDecryptSecretForUser(sealed, UID_A);
    expect(decrypted.ok).toBe(true);
    expect(decrypted.value).toBe(SYNTHETIC_KEY);
  });

  it('7. recovers seamlessly after simulated server restart', async () => {
    const staged = await initiateZkVaultCreation({ uid: UID_A, passphrase: PASS_A, kdfParams: TEST_KDF });
    await confirmZkVaultCreation({
      uid: UID_A,
      pendingToken: staged.pendingToken,
      savedConfirmation: true,
      recoveryCodeCheck: staged.recoveryCode,
    });
    const sealed = encryptSecretForUser(SYNTHETIC_KEY, UID_A);
    const savedEnvelopeJson = JSON.stringify(staged.envelope);

    // Simulate full backend restart wiping in-memory UMK
    resetZkVaultStateForTests();
    expect(getZkVaultSessionState(UID_A).unlocked).toBe(false);

    // Restore from saved envelope and verify decryption
    const reloadedEnvelope = JSON.parse(savedEnvelopeJson);
    await unlockZkVaultWithPassphrase({
      uid: UID_A,
      passphrase: PASS_A,
      envelope: reloadedEnvelope,
    });
    const dec = tryDecryptSecretForUser(sealed, UID_A);
    expect(dec.ok).toBe(true);
    expect(dec.value).toBe(SYNTHETIC_KEY);
  });

  it('8. enforces strict multi-user isolation across envelopes and enc:v3 secrets', async () => {
    const a = await initiateZkVaultCreation({ uid: UID_A, passphrase: PASS_A, kdfParams: TEST_KDF });
    await confirmZkVaultCreation({
      uid: UID_A,
      pendingToken: a.pendingToken,
      savedConfirmation: true,
      recoveryCodeCheck: a.recoveryCode,
    });
    const b = await initiateZkVaultCreation({ uid: UID_B, passphrase: PASS_B, kdfParams: TEST_KDF });
    await confirmZkVaultCreation({
      uid: UID_B,
      pendingToken: b.pendingToken,
      savedConfirmation: true,
      recoveryCodeCheck: b.recoveryCode,
    });

    // User A cannot unlock User B's envelope even knowing passphrase
    await expect(
      unlockZkVaultWithPassphrase({
        uid: UID_A,
        passphrase: PASS_B,
        envelope: b.envelope,
      })
    ).rejects.toThrow();

    // User A's ciphertext cannot be decrypted as User B
    const sealedA = encryptSecretForUser(SYNTHETIC_KEY, UID_A);
    const decAsB = tryDecryptSecretForUser(sealedA, UID_B);
    expect(decAsB.ok).toBe(false);
  });

  it('9, 10 & 11. rejects altered AAD, tampered ciphertext/tag, and altered IV', async () => {
    const staged = await initiateZkVaultCreation({ uid: UID_A, passphrase: PASS_A, kdfParams: TEST_KDF });

    // Altered AAD via UID mismatch
    await expect(
      unlockZkVaultWithPassphrase({
        uid: UID_B,
        passphrase: PASS_A,
        envelope: staged.envelope,
      })
    ).rejects.toThrow();

    // Tampered wrappedMasterKey ciphertext
    await expect(
      unlockZkVaultWithPassphrase({
        uid: UID_A,
        passphrase: PASS_A,
        envelope: {
          ...staged.envelope,
          wrappedMasterKey: flipFirstBase64UrlByte(staged.envelope.wrappedMasterKey),
        },
      })
    ).rejects.toThrow();

    // Tampered authTag
    await expect(
      unlockZkVaultWithPassphrase({
        uid: UID_A,
        passphrase: PASS_A,
        envelope: {
          ...staged.envelope,
          authTag: flipFirstBase64UrlByte(staged.envelope.authTag),
        },
      })
    ).rejects.toThrow();

    // Wrong IV
    await expect(
      unlockZkVaultWithPassphrase({
        uid: UID_A,
        passphrase: PASS_A,
        envelope: {
          ...staged.envelope,
          iv: flipFirstBase64UrlByte(staged.envelope.iv),
        },
      })
    ).rejects.toThrow();
  });

  it('12. rotates UMK keyId while retaining previous UMK in memory for re-encryption', async () => {
    const staged = await initiateZkVaultCreation({ uid: UID_A, passphrase: PASS_A, kdfParams: TEST_KDF });
    await confirmZkVaultCreation({
      uid: UID_A,
      pendingToken: staged.pendingToken,
      savedConfirmation: true,
      recoveryCodeCheck: staged.recoveryCode,
    });
    const oldCipher = encryptSecretForUser(SYNTHETIC_KEY, UID_A);

    const rotated = await rotateZkVaultUmk({
      uid: UID_A,
      passphrase: PASS_A,
      envelope: staged.envelope,
      kdfParams: TEST_KDF,
    });
    expect(rotated.newKeyId).not.toBe(rotated.previousKeyId);

    // Can still decrypt oldCipher in-session and re-encrypt under newKeyId
    const decOld = tryDecryptSecretForUser(oldCipher, UID_A);
    expect(decOld.ok).toBe(true);
    expect(decOld.value).toBe(SYNTHETIC_KEY);

    const newCipher = encryptSecretForUser(decOld.value, UID_A);
    expect(newCipher.startsWith(`enc:v3:${rotated.newKeyId}.`)).toBe(true);
    expect(tryDecryptSecretForUser(newCipher, UID_A).value).toBe(SYNTHETIC_KEY);
  });

  it('13 & 14. migrates recoverable credentials without touching unrecoverable historical docs', async () => {
    const staged = await initiateZkVaultCreation({ uid: UID_A, passphrase: PASS_A, kdfParams: TEST_KDF });
    await confirmZkVaultCreation({
      uid: UID_A,
      pendingToken: staged.pendingToken,
      savedConfirmation: true,
      recoveryCodeCheck: staged.recoveryCode,
    });

    // Simulate an unreadable historical cr48ce28 enc:v3 ciphertext
    const historicalCr48 =
      'enc:v3:cr48ce28.deadbeef.AAAAAAAAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBB.CCCCCCCCCCCCCCCCCCCCCC.DDDDDDDDDDDDDDDD';
    expect(inspectEncryptedSecret(historicalCr48)).toBe('enc_v3');

    // Simulate an already-valid enc:v3 ZK ciphertext
    const validZkCipher = encryptSecretForUser(SYNTHETIC_KEY, UID_A);

    const app = buildTestApp(UID_A);
    const res = await postJson(app, '/api/vault/zk/migrate', {
      items: [
        {
          docId: 'hist-provider',
          providerName: 'Historical Provider',
          primaryCiphertext: historicalCr48,
        },
        {
          docId: 'active-provider',
          providerName: 'Active Provider',
          primaryCiphertext: validZkCipher,
        },
      ],
    });

    expect(res.status).toBe(200);
    expect(res.body.summary.pendingRecoveryCount).toBe(1);
    expect(res.body.summary.alreadyMigratedCount).toBe(1);
    expect(res.body.results[0].primary.status).toBe('pending_recovery');
    expect(res.body.results[0].primary.newCiphertext).toBeUndefined();
    expect(res.body.results[1].primary.status).toBe('already_migrated');
    // Confirm plaintext API key never leaked in migration response
    expect(JSON.stringify(res.body)).not.toContain(SYNTHETIC_KEY);
  });

  it('15 & 16. enforces session TTL expiration and idle auto-lock', async () => {
    const staged = await initiateZkVaultCreation({ uid: UID_A, passphrase: PASS_A, kdfParams: TEST_KDF });
    await unlockZkVaultWithPassphrase({
      uid: UID_A,
      passphrase: PASS_A,
      envelope: staged.envelope,
      ttlMs: 40,
      idleTimeoutMs: 10_000,
    });
    expect(getZkVaultSessionState(UID_A).unlocked).toBe(true);
    await new Promise((r) => setTimeout(r, 60));
    expect(getZkVaultSessionState(UID_A).unlocked).toBe(false);

    await unlockZkVaultWithPassphrase({
      uid: UID_A,
      passphrase: PASS_A,
      envelope: staged.envelope,
      ttlMs: 10_000,
      idleTimeoutMs: 40,
    });
    expect(getZkVaultSessionState(UID_A).unlocked).toBe(true);
    await new Promise((r) => setTimeout(r, 60));
    expect(getZkVaultSessionState(UID_A).unlocked).toBe(false);
  });

  it('17. never exposes passphrase, recoveryCode, UMK, or plaintext keys in audit/redaction', async () => {
    const staged = await initiateZkVaultCreation({ uid: UID_A, passphrase: PASS_A, kdfParams: TEST_KDF });
    const app = buildTestApp(UID_A);
    await postJson(app, '/api/vault/zk/unlock', {
      passphrase: PASS_A,
      envelope: staged.envelope,
    });

    const redacted = redactSecrets(
      `pass=${staged.recoveryCode} api=${SYNTHETIC_KEY} raw=${crypto.randomBytes(8).toString('hex')}`
    );
    expect(redacted).not.toContain(staged.recoveryCode);
    expect(redacted).not.toContain(SYNTHETIC_KEY);
    expect(redacted).toContain('MNTR-[REDACTED]');

    const sanitized = sanitizeForExport({
      passphrase: PASS_A,
      recoveryCode: staged.recoveryCode,
      umk: 'secret-umk',
      wrappedMasterKey: 'secret-wrap',
      nested: { key: SYNTHETIC_KEY },
    });
    expect(sanitized.passphrase).toBe('[REDACTED]');
    expect(sanitized.recoveryCode).toBe('[REDACTED]');
    expect(sanitized.umk).toBe('[REDACTED]');
    expect(sanitized.wrappedMasterKey).toBe('[REDACTED]');
    expect(sanitized.nested.key).toBe('[REDACTED]');

    const auditJson = JSON.stringify(getCredentialAuditLog(50));
    expect(auditJson).not.toContain(PASS_A);
    expect(auditJson).not.toContain(staged.recoveryCode);
    expect(auditJson).not.toContain(SYNTHETIC_KEY);
  });

  it('18. enforces Firebase authentication on /api/vault/zk endpoints and rejects local sessions', async () => {
    const unauthApp = buildTestApp(undefined);
    const resUnauth = await postJson(unauthApp, '/api/vault/zk/create', {
      passphrase: PASS_A,
    });
    expect(resUnauth.status).toBe(403);

    const localApp = buildTestApp('local');
    const resLocal = await postJson(localApp, '/api/vault/zk/create', {
      passphrase: PASS_A,
    });
    expect(resLocal.status).toBe(403);
  });
});
