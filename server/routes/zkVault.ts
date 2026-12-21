import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import {
  encryptSecretForUser,
  getCredentialSystemStatus,
  hashOwnerUidForAudit,
  inspectEncryptedSecret,
  recordCredentialAuditEvent,
  redactSecrets,
  tryDecryptSecretForUser,
} from '../credentialService.ts';
import type { ExecutionHistoryStore } from '../executionHistory.ts';
import { type AuthenticatedRequest } from '../security.ts';
import {
  parseWithSchema,
  zkVaultCancelSchema,
  zkVaultChangePassphraseSchema,
  zkVaultConfirmSchema,
  zkVaultCreateSchema,
  zkVaultMigrateSchema,
  zkVaultRecoverSchema,
  zkVaultRotateSchema,
  zkVaultUnlockSchema,
} from '../validation.ts';
import {
  cancelPendingZkVaultCreation,
  changeZkVaultPassphrase,
  confirmZkVaultCreation,
  getUnlockedZkActiveKey,
  getZkVaultSessionState,
  initiateZkVaultCreation,
  lockZkVault,
  recoverZkVaultWithCode,
  rotateZkVaultUmk,
  safeTimingCompareText,
  unlockZkVaultWithPassphrase,
} from '../zeroKnowledgeVault.ts';

function requireVerifiedFirebaseUid(
  req: AuthenticatedRequest,
  res: { status: (code: number) => { json: (body: unknown) => void } }
): string | null {
  const uid = req.minatoSession?.uid?.trim();
  if (!uid || uid === 'local') {
    res.status(403).json({
      error:
        'La bóveda Zero-Knowledge requiere iniciar sesión con tu cuenta de Google/Firebase.',
      errorCode: 'ZK_AUTH_REQUIRED',
    });
    return null;
  }
  return uid;
}

export interface ZkVaultMigrationSecretResult {
  status: 'empty' | 'already_migrated' | 'migrated' | 'pending_recovery' | 'error';
  sourceFormat: string;
  targetFormat?: 'enc_v3';
  newCiphertext?: string;
  keyId?: string;
  verified?: boolean;
  errorCode?: string;
  error?: string;
}

export function createZkVaultRouter(
  executionHistory?: ExecutionHistoryStore,
  onVaultUnlocked?: (uid: string) => void
): Router {
  const router = Router();

  const sensitiveLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 15,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    validate: { keyGeneratorIpFallback: false },
    keyGenerator: (req) => {
      const uid = (req as AuthenticatedRequest).minatoSession?.uid?.trim();
      const ip = req.ip || req.socket?.remoteAddress || 'unknown';
      return uid && uid !== 'local' ? `zk:${uid}:${ip}` : `zk-ip:${ip}`;
    },
    message: {
      error: 'Demasiados intentos en la bóveda Zero-Knowledge. Espera unos minutos e inténtalo de nuevo.',
    },
  });

  // Per-UID async mutex to prevent overlapping create/unlock/rotate/change-passphrase/migrate races
  const uidInFlight = new Map<string, Promise<unknown>>();
  const withUidLock = async <T>(uid: string, fn: () => Promise<T>): Promise<T> => {
    const existing = uidInFlight.get(uid);
    if (existing) {
      throw new Error('CONFLICT: Ya hay una operación de bóveda en curso para esta cuenta. Espera un momento.');
    }
    const p = fn();
    uidInFlight.set(uid, p);
    try {
      return await p;
    } finally {
      if (uidInFlight.get(uid) === p) {
        uidInFlight.delete(uid);
      }
    }
  };

  // Never leak secrets in error payloads
  const sendError = (
    res: { status: (code: number) => { json: (body: unknown) => void } },
    err: unknown,
    fallbackStatus = 400
  ) => {
    const raw = err instanceof Error ? err.message : String(err);
    const safe = redactSecrets(raw);
    const status = /requiere iniciar sesión|pertenece a otro usuario|expiró/i.test(safe)
      ? 403
      : /ya hay una operación de bóveda en curso/i.test(safe)
        ? 409
      : /demasiados intentos|protegida/i.test(safe)
        ? 429
        : /no está desbloqueada/i.test(safe)
          ? 423
          : fallbackStatus;
    res.status(status).json({ error: safe });
  };

  router.get('/status', (req, res) => {
    const authReq = req as AuthenticatedRequest;
    const uid = authReq.minatoSession?.uid?.trim();
    const firebaseAuthenticated = Boolean(uid && uid !== 'local');
    const session = getZkVaultSessionState(uid);
    const credentialStatus = getCredentialSystemStatus(uid);
    res.json({
      ok: true,
      firebaseAuthenticated,
      session,
      credentialStatus,
    });
  });

  router.post('/create', sensitiveLimiter, async (req, res) => {
    const uid = requireVerifiedFirebaseUid(req as AuthenticatedRequest, res);
    if (!uid) return;
    try {
      const parsed = parseWithSchema(zkVaultCreateSchema, req.body || {});
      const staged = await withUidLock(uid, () =>
        initiateZkVaultCreation({
          uid,
          passphrase: parsed.passphrase,
        })
      );

      recordCredentialAuditEvent({
        action: 'zk_vault_create',
        ownerUidHash: hashOwnerUidForAudit(uid),
        keyId: staged.keyId,
        outcome: 'success',
        detail: `Inicio de creación de bóveda Zero-Knowledge (${staged.keyId}); pendiente de confirmación de Recovery Code.`,
      });

      res.json({
        ok: true,
        pendingToken: staged.pendingToken,
        envelope: staged.envelope,
        recoveryCode: staged.recoveryCode,
        keyId: staged.keyId,
        expiresAt: staged.expiresAt,
        passphraseVerified: staged.passphraseVerified,
        recoveryVerified: staged.recoveryVerified,
      });
    } catch (err) {
      recordCredentialAuditEvent({
        action: 'zk_vault_create',
        ownerUidHash: hashOwnerUidForAudit(uid),
        outcome: 'error',
        detail: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
      sendError(res, err);
    }
  });

  router.post('/confirm', sensitiveLimiter, async (req, res) => {
    const uid = requireVerifiedFirebaseUid(req as AuthenticatedRequest, res);
    if (!uid) return;
    try {
      const parsed = parseWithSchema(zkVaultConfirmSchema, req.body || {});
      const result = await withUidLock(uid, () =>
        confirmZkVaultCreation({
          uid,
          pendingToken: parsed.pendingToken,
          savedConfirmation: parsed.savedConfirmation,
          recoveryCodeCheck: parsed.recoveryCodeCheck,
        })
      );

      recordCredentialAuditEvent({
        action: 'zk_vault_create',
        ownerUidHash: hashOwnerUidForAudit(uid),
        keyId: result.envelope.keyId,
        outcome: 'success',
        detail: `Bóveda Zero-Knowledge confirmada y desbloqueada (${result.envelope.keyId}). Recovery Code verificado.`,
      });

      res.json({
        ok: true,
        envelope: result.envelope,
        session: result.session,
        recoveryVerified: result.recoveryVerified,
        credentialStatus: getCredentialSystemStatus(uid),
      });
    } catch (err) {
      recordCredentialAuditEvent({
        action: 'zk_vault_create',
        ownerUidHash: hashOwnerUidForAudit(uid),
        outcome: 'error',
        detail: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
      sendError(res, err);
    }
  });

  router.post('/cancel', (req, res) => {
    const uid = requireVerifiedFirebaseUid(req as AuthenticatedRequest, res);
    if (!uid) return;
    try {
      const parsed = parseWithSchema(zkVaultCancelSchema, req.body || {});
      cancelPendingZkVaultCreation(uid, parsed.pendingToken);
      res.json({ ok: true });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.post('/unlock', sensitiveLimiter, async (req, res) => {
    const uid = requireVerifiedFirebaseUid(req as AuthenticatedRequest, res);
    if (!uid) return;
    try {
      const parsed = parseWithSchema(zkVaultUnlockSchema, req.body || {});
      const session = await withUidLock(uid, () =>
        unlockZkVaultWithPassphrase({
          uid,
          passphrase: parsed.passphrase,
          envelope: parsed.envelope,
        })
      );

      onVaultUnlocked?.(uid);
      recordCredentialAuditEvent({
        action: 'zk_vault_unlock',
        ownerUidHash: hashOwnerUidForAudit(uid),
        keyId: session.keyId,
        outcome: 'success',
        detail: `Bóveda Zero-Knowledge desbloqueada con passphrase (${session.keyId}).`,
      });

      res.json({
        ok: true,
        session,
        credentialStatus: getCredentialSystemStatus(uid),
      });
    } catch (err) {
      recordCredentialAuditEvent({
        action: 'zk_vault_unlock',
        ownerUidHash: hashOwnerUidForAudit(uid),
        outcome: 'error',
        detail: 'Intento fallido de desbloqueo de bóveda Zero-Knowledge.',
      });
      sendError(res, err, 401);
    }
  });

  router.post('/recover', sensitiveLimiter, async (req, res) => {
    const uid = requireVerifiedFirebaseUid(req as AuthenticatedRequest, res);
    if (!uid) return;
    try {
      const parsed = parseWithSchema(zkVaultRecoverSchema, req.body || {});
      const result = await withUidLock(uid, () =>
        recoverZkVaultWithCode({
          uid,
          recoveryCode: parsed.recoveryCode,
          envelope: parsed.envelope,
          newPassphrase: parsed.newPassphrase,
        })
      );

      onVaultUnlocked?.(uid);
      recordCredentialAuditEvent({
        action: 'zk_vault_recover',
        ownerUidHash: hashOwnerUidForAudit(uid),
        keyId: result.session.keyId,
        outcome: 'success',
        detail: result.updatedEnvelope
          ? `Bóveda recuperada con Recovery Code y passphrase re-envuelta (${result.session.keyId}).`
          : `Bóveda recuperada y desbloqueada con Recovery Code (${result.session.keyId}).`,
      });

      res.json({
        ok: true,
        session: result.session,
        ...(result.updatedEnvelope ? { updatedEnvelope: result.updatedEnvelope } : {}),
        credentialStatus: getCredentialSystemStatus(uid),
      });
    } catch (err) {
      recordCredentialAuditEvent({
        action: 'zk_vault_recover',
        ownerUidHash: hashOwnerUidForAudit(uid),
        outcome: 'error',
        detail: 'Intento fallido de recuperación con Recovery Code.',
      });
      sendError(res, err, 401);
    }
  });

  router.post('/change-passphrase', sensitiveLimiter, async (req, res) => {
    const uid = requireVerifiedFirebaseUid(req as AuthenticatedRequest, res);
    if (!uid) return;
    try {
      const parsed = parseWithSchema(zkVaultChangePassphraseSchema, req.body || {});
      const result = await withUidLock(uid, () =>
        changeZkVaultPassphrase({
          uid,
          currentPassphrase: parsed.currentPassphrase,
          newPassphrase: parsed.newPassphrase,
          envelope: parsed.envelope,
        })
      );

      recordCredentialAuditEvent({
        action: 'zk_vault_passphrase_change',
        ownerUidHash: hashOwnerUidForAudit(uid),
        keyId: result.session.keyId,
        outcome: 'success',
        detail: `Passphrase maestra actualizada sin modificar UMK (${result.session.keyId}).`,
      });

      res.json({
        ok: true,
        updatedEnvelope: result.updatedEnvelope,
        session: result.session,
      });
    } catch (err) {
      recordCredentialAuditEvent({
        action: 'zk_vault_passphrase_change',
        ownerUidHash: hashOwnerUidForAudit(uid),
        outcome: 'error',
        detail: 'Intento fallido de cambio de passphrase en bóveda Zero-Knowledge.',
      });
      sendError(res, err, 401);
    }
  });

  router.post('/lock', (req, res) => {
    const uid = requireVerifiedFirebaseUid(req as AuthenticatedRequest, res);
    if (!uid) return;
    lockZkVault(uid);
    recordCredentialAuditEvent({
      action: 'zk_vault_lock',
      ownerUidHash: hashOwnerUidForAudit(uid),
      outcome: 'success',
      detail: 'Bóveda Zero-Knowledge bloqueada; UMK purgada de memoria.',
    });
    res.json({
      ok: true,
      session: getZkVaultSessionState(uid),
      credentialStatus: getCredentialSystemStatus(uid),
    });
  });

  router.post('/rotate', sensitiveLimiter, async (req, res) => {
    const uid = requireVerifiedFirebaseUid(req as AuthenticatedRequest, res);
    if (!uid) return;
    try {
      const parsed = parseWithSchema(zkVaultRotateSchema, req.body || {});
      const result = await withUidLock(uid, () =>
        rotateZkVaultUmk({
          uid,
          passphrase: parsed.passphrase,
          envelope: parsed.envelope,
        })
      );

      recordCredentialAuditEvent({
        action: 'zk_vault_rotate',
        ownerUidHash: hashOwnerUidForAudit(uid),
        keyId: result.newKeyId,
        outcome: 'success',
        detail: `UMK rotada de ${result.previousKeyId} a ${result.newKeyId}; clave previa mantenida en memoria para re-cifrado.`,
      });

      res.json({
        ok: true,
        newEnvelope: result.newEnvelope,
        newRecoveryCode: result.newRecoveryCode,
        previousKeyId: result.previousKeyId,
        newKeyId: result.newKeyId,
        session: result.session,
        credentialStatus: getCredentialSystemStatus(uid),
      });
    } catch (err) {
      recordCredentialAuditEvent({
        action: 'zk_vault_rotate',
        ownerUidHash: hashOwnerUidForAudit(uid),
        outcome: 'error',
        detail: 'Intento fallido de rotación de UMK.',
      });
      sendError(res, err, 401);
    }
  });

  router.post('/migrate', (req, res) => {
    const uid = requireVerifiedFirebaseUid(req as AuthenticatedRequest, res);
    if (!uid) return;
    const activeZk = getUnlockedZkActiveKey(uid);
    if (!activeZk) {
      res.status(423).json({
        error: 'La bóveda Zero-Knowledge no está desbloqueada. Desbloquéala antes de migrar credenciales.',
        errorCode: 'ZK_VAULT_LOCKED',
      });
      return;
    }

    try {
      const parsed = parseWithSchema(zkVaultMigrateSchema, req.body || {});

      const migrateSingleCiphertext = (raw?: string): ZkVaultMigrationSecretResult => {
        const clean = String(raw || '').trim();
        if (!clean) {
          return { status: 'empty', sourceFormat: 'empty' };
        }
        const sourceFormat = inspectEncryptedSecret(clean);
        if (sourceFormat === 'empty') {
          return { status: 'empty', sourceFormat: 'empty' };
        }

        const dec = tryDecryptSecretForUser(clean, uid);
        if (!dec.ok || !dec.value) {
          return {
            status: 'pending_recovery',
            sourceFormat,
            errorCode: dec.errorCode || 'LEGACY_CREDENTIAL_UNRECOVERABLE',
            error: dec.vaultLocked && dec.error
              ? dec.error
              : 'No se pudo descifrar con las claves disponibles; el documento original se conserva intacto.',
          };
        }

        if (
          sourceFormat === 'enc_v3' &&
          dec.keyId === activeZk.keyId &&
          !dec.isHistoricalKey
        ) {
          return {
            status: 'already_migrated',
            sourceFormat,
            targetFormat: 'enc_v3',
            keyId: activeZk.keyId,
            verified: true,
          };
        }

        // Re-encrypt strictly with the unlocked user's ZK UMK in enc:v3 format
        const newCiphertext = encryptSecretForUser(dec.value, uid);
        if (newCiphertext.length > 500) {
          return {
            status: 'error',
            sourceFormat,
            errorCode: 'CIPHERTEXT_EXCEEDS_FIRESTORE_LIMIT',
            error: 'El sobre enc:v3 supera el límite de 500 caracteres permitido por Firestore.',
          };
        }
        const rt = tryDecryptSecretForUser(newCiphertext, uid);
        if (
          !rt.ok ||
          !safeTimingCompareText(rt.value, dec.value) ||
          rt.keyId !== activeZk.keyId
        ) {
          return {
            status: 'error',
            sourceFormat,
            errorCode: 'ROUND_TRIP_FAILED',
            error: 'Falló la verificación round-trip tras re-cifrar en enc:v3.',
          };
        }

        return {
          status: 'migrated',
          sourceFormat,
          targetFormat: 'enc_v3',
          newCiphertext,
          keyId: activeZk.keyId,
          verified: true,
        };
      };

      const results: Array<{
        docId: string;
        providerName: string;
        primary: ZkVaultMigrationSecretResult;
        backups: Array<{ index: number; result: ZkVaultMigrationSecretResult }>;
      }> = [];

      let totalSecrets = 0;
      let migratedCount = 0;
      let alreadyMigratedCount = 0;
      let pendingRecoveryCount = 0;
      let errorCount = 0;

      const countResult = (r: ZkVaultMigrationSecretResult) => {
        if (r.status === 'empty') return;
        totalSecrets += 1;
        if (r.status === 'migrated') migratedCount += 1;
        else if (r.status === 'already_migrated') alreadyMigratedCount += 1;
        else if (r.status === 'pending_recovery') pendingRecoveryCount += 1;
        else errorCount += 1;
      };

      for (const item of parsed.items) {
        const primary = migrateSingleCiphertext(item.primaryCiphertext);
        countResult(primary);
        const backups: Array<{ index: number; result: ZkVaultMigrationSecretResult }> = [];
        for (const bk of item.backupCiphertexts || []) {
          const bkRes = migrateSingleCiphertext(bk.ciphertext);
          countResult(bkRes);
          backups.push({ index: bk.index, result: bkRes });
        }
        results.push({
          docId: item.docId,
          providerName: item.providerName,
          primary,
          backups,
        });
      }

      recordCredentialAuditEvent({
        action: 'zk_vault_migrate',
        ownerUidHash: hashOwnerUidForAudit(uid),
        keyId: activeZk.keyId,
        targetFormat: 'enc_v3',
        outcome: errorCount > 0 ? 'error' : pendingRecoveryCount > 0 ? 'pending_recovery' : 'success',
        detail: `Análisis/migración ZK (${activeZk.keyId}): total=${totalSecrets}, migradas=${migratedCount}, ya_en_zk=${alreadyMigratedCount}, pendientes=${pendingRecoveryCount}, errores=${errorCount}.`,
      });

      if (executionHistory) {
        executionHistory.record({
          id: `zk-mig-${uid.slice(0, 8)}-${Date.now()}`,
          ownerUid: uid,
          source: 'chat',
          agentName: 'ZeroKnowledgeVault',
          operation: 'zk_vault_migrate',
          stage: 'migration_audit',
          providerName: 'Bóveda Zero-Knowledge',
          modelId: '-',
          status: errorCount > 0 ? 'failed' : 'recovered',
          recovered: migratedCount > 0,
          recoverySummary: `Migración verificada: ${migratedCount} migradas, ${alreadyMigratedCount} ya protegidas, ${pendingRecoveryCount} pendientes históricas sin modificar.`,
          metadata: {
            keyId: activeZk.keyId,
            totalSecrets,
            migratedCount,
            alreadyMigratedCount,
            pendingRecoveryCount,
            errorCount,
          },
        });
      }

      res.json({
        ok: true,
        activeKeyId: activeZk.keyId,
        summary: {
          totalSecrets,
          migratedCount,
          alreadyMigratedCount,
          pendingRecoveryCount,
          errorCount,
        },
        results,
      });
    } catch (err) {
      sendError(res, err);
    }
  });

  return router;
}
