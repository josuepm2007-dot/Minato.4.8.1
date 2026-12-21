import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  KeyRound,
  Lock,
  RefreshCw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Unlock,
} from 'lucide-react';
import {
  cancelZkVaultCreate,
  changeZkVaultPassphrase,
  confirmZkVaultCreate,
  fetchUserRawProviderCipherSnapshots,
  fetchUserZkVaultEnvelope,
  fetchZkVaultStatus,
  initiateZkVaultCreate,
  lockZkVaultSession,
  migrateCredentialsViaZkVault,
  patchProviderMigratedCiphertexts,
  recoverZkVault,
  saveUserZkVaultEnvelope,
  unlockZkVault,
  updateUserZkVaultEnvelope,
  type ServerVaultStatus,
  type ZkVaultEnvelope,
  type ZkVaultMigrationResponse,
  type ZkVaultSessionState,
} from '../services/firestoreStore';
import {
  subscribeBootIdChange,
  subscribeZkVaultRefresh,
} from '../utils/http';

interface ZkVaultSectionProps {
  cloudUserUid: string | null;
  cloudUserEmail?: string | null;
  onVaultStatusChange?: (status: ServerVaultStatus) => void;
  onProvidersMigrated?: () => Promise<void> | void;
  compact?: boolean;
  requiredKeyId?: string | null;
}

type ActivePanel = 'overview' | 'create' | 'unlock' | 'recover' | 'change-passphrase';

function getClientStrengthHint(pw: string): { label: string; tone: string } {
  if (!pw) return { label: 'Mínimo 12 caracteres con 3 tipos (mayús, minús, números, símbolos) o frase de 20+.', tone: 'text-slate-400' };
  let classes = 0;
  if (/[a-z]/.test(pw)) classes += 1;
  if (/[A-Z]/.test(pw)) classes += 1;
  if (/[0-9]/.test(pw)) classes += 1;
  if (/[^a-zA-Z0-9]/.test(pw)) classes += 1;
  if (pw.length >= 20 && classes >= 3) return { label: 'Fortaleza excelente', tone: 'text-emerald-400' };
  if (pw.length >= 16 && classes >= 3) return { label: 'Fortaleza alta', tone: 'text-cyan-300' };
  if (pw.length >= 12 && (classes >= 3 || pw.length >= 20)) return { label: 'Fortaleza válida', tone: 'text-indigo-300' };
  return { label: 'Demasiado débil — añade longitud o mezcla de caracteres', tone: 'text-amber-400' };
}

export function ZkVaultSection({
  cloudUserUid,
  cloudUserEmail,
  onVaultStatusChange,
  onProvidersMigrated,
  compact = false,
  requiredKeyId = null,
}: ZkVaultSectionProps) {
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [envelope, setEnvelope] = useState<ZkVaultEnvelope | null>(null);
  const [session, setSession] = useState<ZkVaultSessionState | null>(null);
  const [panel, setPanel] = useState<ActivePanel>('overview');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const wasUnlockedRef = useRef(false);
  const lastSyncAtRef = useRef(0);

  // Creation wizard state (never persisted to storage)
  const [createPassphrase, setCreatePassphrase] = useState('');
  const [createConfirm, setCreateConfirm] = useState('');
  const [pendingToken, setPendingToken] = useState<string | null>(null);
  const pendingTokenRef = useRef<string | null>(null);
  useEffect(() => {
    pendingTokenRef.current = pendingToken;
  }, [pendingToken]);
  const [pendingRecoveryCode, setPendingRecoveryCode] = useState<string | null>(null);
  const [pendingKeyId, setPendingKeyId] = useState<string | null>(null);
  const [savedConfirmed, setSavedConfirmed] = useState(false);
  const [recoveryCodeCheck, setRecoveryCodeCheck] = useState('');
  const [copiedCode, setCopiedCode] = useState(false);

  // Unlock state
  const [unlockPassphrase, setUnlockPassphrase] = useState('');

  // Recover state
  const [recoverCode, setRecoverCode] = useState('');
  const [recoverNewPassphrase, setRecoverNewPassphrase] = useState('');
  const [recoverConfirmPassphrase, setRecoverConfirmPassphrase] = useState('');

  // Change passphrase state
  const [currentPassphrase, setCurrentPassphrase] = useState('');
  const [newPassphrase, setNewPassphrase] = useState('');
  const [newPassphraseConfirm, setNewPassphraseConfirm] = useState('');

  // Migration state
  const [migrating, setMigrating] = useState(false);
  const [migrationReport, setMigrationReport] = useState<ZkVaultMigrationResponse | null>(null);
  const [migrationWritesOk, setMigrationWritesOk] = useState(0);
  const [migrationWriteFailures, setMigrationWriteFailures] = useState(0);

  const clearSecretInputs = useCallback(() => {
    setCreatePassphrase('');
    setCreateConfirm('');
    setRecoveryCodeCheck('');
    setUnlockPassphrase('');
    setRecoverCode('');
    setRecoverNewPassphrase('');
    setRecoverConfirmPassphrase('');
    setCurrentPassphrase('');
    setNewPassphrase('');
    setNewPassphraseConfirm('');
  }, []);

  const refreshState = useCallback(async (options?: { silent?: boolean; reason?: string }) => {
    if (!cloudUserUid) {
      wasUnlockedRef.current = false;
      setEnvelope(null);
      setSession(null);
      return;
    }
    lastSyncAtRef.current = Date.now();
    if (!options?.silent) {
      setLoading(true);
    }
    setError(null);
    try {
      const [remoteEnv, statusRes] = await Promise.all([
        fetchUserZkVaultEnvelope(cloudUserUid),
        fetchZkVaultStatus(),
      ]);
      const transitionedToLocked = Boolean(
        wasUnlockedRef.current && remoteEnv && !statusRes.session.unlocked
      );
      wasUnlockedRef.current = Boolean(statusRes.session.unlocked);
      setEnvelope(remoteEnv);
      setSession(statusRes.session);
      if (statusRes.credentialStatus) {
        onVaultStatusChange?.(statusRes.credentialStatus);
      }
      if (transitionedToLocked) {
        setNotice(
          options?.reason === 'boot_changed'
            ? `El servidor se reinició y la bóveda (${remoteEnv?.keyId || requiredKeyId || 'zk'}) se bloqueó en memoria. Desbloquéala con tu passphrase o Recovery Code para recuperar tus credenciales intactas.`
            : `Tu sesión de bóveda (${remoteEnv?.keyId || requiredKeyId || 'zk'}) expiró o se bloqueó en memoria. Desbloquéala para recuperar el acceso a tus credenciales originales.`
        );
      }
      setPanel((prev) => {
        if (pendingTokenRef.current && prev === 'create') return prev;
        if (!remoteEnv) return 'overview';
        if (statusRes.session.unlocked) return 'overview';
        return prev === 'recover' ? 'recover' : 'unlock';
      });
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'No se pudo cargar el estado de la bóveda Zero-Knowledge.'
      );
    } finally {
      if (!options?.silent) {
        setLoading(false);
      }
    }
  }, [cloudUserUid, onVaultStatusChange, requiredKeyId]);

  useEffect(() => {
    void refreshState();
  }, [refreshState]);

  useEffect(() => {
    if (!cloudUserUid) return;
    const unsubBoot = subscribeBootIdChange(() => {
      void refreshState({ silent: true, reason: 'boot_changed' });
    });
    const unsubRefresh = subscribeZkVaultRefresh((reason) => {
      const now = Date.now();
      if (now - lastSyncAtRef.current < 2000) return;
      void refreshState({ silent: true, reason });
    });
    const onFocusOrVisible = () => {
      if (document.visibilityState && document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastSyncAtRef.current < 5000) return;
      void refreshState({ silent: true, reason: 'window_focus' });
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    return () => {
      unsubBoot();
      unsubRefresh();
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, [cloudUserUid, refreshState]);

  const handleInitiateCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    if (createPassphrase !== createConfirm) {
      setError('Las passphrases no coinciden.');
      return;
    }
    setBusy(true);
    try {
      const res = await initiateZkVaultCreate(createPassphrase);
      setPendingToken(res.pendingToken);
      setPendingRecoveryCode(res.recoveryCode);
      setPendingKeyId(res.keyId);
      setSavedConfirmed(false);
      setRecoveryCodeCheck('');
      setCreatePassphrase('');
      setCreateConfirm('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo iniciar la bóveda.');
    } finally {
      setBusy(false);
    }
  };

  const handleCancelCreate = async () => {
    const tok = pendingToken;
    setPendingToken(null);
    setPendingRecoveryCode(null);
    setPendingKeyId(null);
    setSavedConfirmed(false);
    setRecoveryCodeCheck('');
    setPanel('overview');
    if (tok) {
      await cancelZkVaultCreate(tok);
    }
  };

  const handleConfirmCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cloudUserUid || !pendingToken) return;
    setError(null);
    setNotice(null);
    if (!savedConfirmed) {
      setError('Confirma que guardaste el Recovery Code en un lugar seguro.');
      return;
    }
    setBusy(true);
    try {
      const res = await confirmZkVaultCreate({
        pendingToken,
        savedConfirmation: true,
        recoveryCodeCheck: recoveryCodeCheck.trim(),
      });

      // Persist ONLY encrypted UMK envelopes to Firestore.
      // If Firestore write fails, lock the backend session and do NOT declare vault created.
      try {
        await saveUserZkVaultEnvelope(cloudUserUid, res.envelope);
      } catch (fsErr) {
        await lockZkVaultSession().catch(() => {});
        throw new Error(
          `No se pudo guardar la bóveda en Firestore (${fsErr instanceof Error ? fsErr.message : String(fsErr)}). La bóveda NO fue declarada creada y se purgó de memoria.`
        );
      }

      setEnvelope(res.envelope);
      setSession(res.session);
      onVaultStatusChange?.(res.credentialStatus);
      setPendingToken(null);
      setPendingRecoveryCode(null);
      setPendingKeyId(null);
      setSavedConfirmed(false);
      clearSecretInputs();
      setPanel('overview');
      setNotice(
        `Bóveda Zero-Knowledge creada, verificada y desbloqueada (${res.envelope.keyId}). El Recovery Code no volverá a mostrarse.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo confirmar la bóveda.');
    } finally {
      setBusy(false);
    }
  };

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cloudUserUid || !envelope) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const res = await unlockZkVault({
        passphrase: unlockPassphrase,
        envelope,
      });
      wasUnlockedRef.current = Boolean(res.session.unlocked);
      setSession(res.session);
      onVaultStatusChange?.(res.credentialStatus);
      setUnlockPassphrase('');
      setPanel('overview');
      setNotice(`Bóveda desbloqueada en memoria (${res.session.keyId}). Actualizando credenciales originales...`);
      await onProvidersMigrated?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Passphrase incorrecta.');
    } finally {
      setBusy(false);
    }
  };

  const handleRecover = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cloudUserUid || !envelope) return;
    setError(null);
    setNotice(null);
    if (recoverNewPassphrase && recoverNewPassphrase !== recoverConfirmPassphrase) {
      setError('La nueva passphrase y su confirmación no coinciden.');
      return;
    }
    setBusy(true);
    try {
      const res = await recoverZkVault({
        recoveryCode: recoverCode.trim(),
        envelope,
        ...(recoverNewPassphrase ? { newPassphrase: recoverNewPassphrase } : {}),
      });
      if (res.updatedEnvelope) {
        await updateUserZkVaultEnvelope(cloudUserUid, res.updatedEnvelope, false);
        setEnvelope(res.updatedEnvelope);
      }
      setSession(res.session);
      onVaultStatusChange?.(res.credentialStatus);
      clearSecretInputs();
      setPanel('overview');
      setNotice(
        res.updatedEnvelope
          ? `Acceso recuperado con Recovery Code y passphrase actualizada (${res.session.keyId}).`
          : `Acceso recuperado y bóveda desbloqueada (${res.session.keyId}).`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Recovery Code incorrecto.');
    } finally {
      setBusy(false);
    }
  };

  const handleChangePassphrase = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cloudUserUid || !envelope) return;
    setError(null);
    setNotice(null);
    if (newPassphrase !== newPassphraseConfirm) {
      setError('La nueva passphrase y su confirmación no coinciden.');
      return;
    }
    setBusy(true);
    try {
      const res = await changeZkVaultPassphrase({
        currentPassphrase,
        newPassphrase,
        envelope,
      });
      await updateUserZkVaultEnvelope(cloudUserUid, res.updatedEnvelope, false);
      setEnvelope(res.updatedEnvelope);
      setSession(res.session);
      clearSecretInputs();
      setPanel('overview');
      setNotice(
        `Passphrase maestra actualizada sin cambiar la UMK ni tus credenciales (${res.session.keyId}).`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo cambiar la passphrase.');
    } finally {
      setBusy(false);
    }
  };

  const handleLock = async () => {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const res = await lockZkVaultSession();
      setSession(res.session);
      onVaultStatusChange?.(res.credentialStatus);
      clearSecretInputs();
      setPanel(envelope ? 'unlock' : 'overview');
      setNotice('Bóveda bloqueada. La UMK fue eliminada de la memoria del backend.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo bloquear la bóveda.');
    } finally {
      setBusy(false);
    }
  };

  const handleMigrateRecoverables = async () => {
    if (!cloudUserUid || !session?.unlocked) return;
    setMigrating(true);
    setError(null);
    setNotice(null);
    setMigrationReport(null);
    setMigrationWritesOk(0);
    setMigrationWriteFailures(0);

    try {
      const snapshots = await fetchUserRawProviderCipherSnapshots(cloudUserUid);
      const payloadItems = snapshots.map((s) => ({
        docId: s.docId,
        providerName: s.providerName,
        primaryCiphertext: s.primaryCiphertext,
        backupCiphertexts: s.backupKeys.map((b, index) => ({
          index,
          ciphertext: b.key,
        })),
      }));

      const report = await migrateCredentialsViaZkVault(payloadItems);
      let writesOk = 0;
      let writeFailures = 0;

      // Persist ONLY verified migrated ciphertexts. Never overwrite unrecoverable docs.
      for (const itemRes of report.results) {
        const snap = snapshots.find((s) => s.docId === itemRes.docId);
        if (!snap) continue;
        const primaryMigrated =
          itemRes.primary.status === 'migrated' &&
          itemRes.primary.verified &&
          itemRes.primary.newCiphertext;
        const migratedBackups = itemRes.backups.filter(
          (b) => b.result.status === 'migrated' && b.result.verified && b.result.newCiphertext
        );
        if (!primaryMigrated && migratedBackups.length === 0) continue;

        const patch: {
          key?: string;
          backupKeys?: typeof snap.backupKeys;
        } = {};
        if (primaryMigrated && itemRes.primary.newCiphertext) {
          patch.key = itemRes.primary.newCiphertext;
        }
        if (migratedBackups.length > 0) {
          const nextBackups = snap.backupKeys.map((b) => ({ ...b }));
          for (const mb of migratedBackups) {
            if (nextBackups[mb.index] && mb.result.newCiphertext) {
              nextBackups[mb.index].key = mb.result.newCiphertext;
            }
          }
          patch.backupKeys = nextBackups;
        }

        try {
          await patchProviderMigratedCiphertexts(cloudUserUid, snap.docId, patch);
          writesOk += 1;
        } catch {
          writeFailures += 1;
        }
      }

      setMigrationReport(report);
      setMigrationWritesOk(writesOk);
      setMigrationWriteFailures(writeFailures);

      if (writesOk > 0) {
        await onProvidersMigrated?.();
      }
      setNotice(
        `Análisis completado: ${report.summary.migratedCount} migradas, ${report.summary.alreadyMigratedCount} ya en bóveda ZK, ${report.summary.pendingRecoveryCount} pendientes históricas sin tocar.`
      );
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'No se pudo completar el análisis/migración.'
      );
    } finally {
      setMigrating(false);
    }
  };

  const handleCopyRecoveryCode = async () => {
    if (!pendingRecoveryCode) return;
    try {
      await navigator.clipboard.writeText(pendingRecoveryCode);
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 2500);
    } catch {
      setError('No se pudo copiar automáticamente. Cópialo manualmente antes de continuar.');
    }
  };

  const strengthHint = getClientStrengthHint(createPassphrase);
  const recoverStrengthHint = getClientStrengthHint(recoverNewPassphrase);
  const changeStrengthHint = getClientStrengthHint(newPassphrase);

  const hasRecoveryEnvelope = Boolean(envelope?.recoveryEnvelope?.wrappedMasterKey);
  const badge = !cloudUserUid ? (
    <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-400">
      <Shield size={12} className="text-slate-500" />
      Requiere sesión Google
    </span>
  ) : error ? (
    <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-rose-300">
      <ShieldAlert size={12} className="text-rose-400" />
      Error en bóveda
    </span>
  ) : !envelope ? (
    <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-amber-300">
      <AlertTriangle size={12} />
      No configurada
    </span>
  ) : session?.unlocked && requiredKeyId && session.keyId !== requiredKeyId ? (
    <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-medium text-amber-300">
      <AlertTriangle size={12} />
      Desbloqueada · {session.keyId} (se requiere {requiredKeyId})
    </span>
  ) : session?.unlocked ? (
    <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-medium text-emerald-300">
      <ShieldCheck size={12} />
      Desbloqueada · {session.keyId}
    </span>
  ) : (
    <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-medium text-indigo-300">
      <Lock size={12} />
      Bloqueada · {envelope.keyId}
      {hasRecoveryEnvelope ? ' · Recuperación disponible' : ''}
    </span>
  );

  return (
    <section
      className={`surface-panel space-y-4 rounded-xl border border-indigo-500/25 ${
        compact ? 'p-4' : 'p-5'
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--border-hairline)] pb-3">
        <div className="flex items-start gap-2.5">
          <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-indigo-500/35 bg-indigo-500/10 text-cyan-300">
            <KeyRound size={16} />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2.5">
              <h3 className="text-[13.5px] font-semibold text-slate-100">
                Bóveda de credenciales ($0)
              </h3>
              {badge}
            </div>
            <p className="mt-0.5 text-[12px] text-slate-400">
              Conocimiento cero en reposo en Firestore: UMK de 256 bits envuelta con scrypt + AES-256-GCM y Recovery Code. El backend mantiene la UMK en RAM solo mientras está desbloqueada.
            </p>
          </div>
        </div>
        {cloudUserUid && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void refreshState()}
              disabled={loading || busy}
              className="btn-base py-1 text-[11.5px]"
              title="Actualizar estado de la bóveda"
            >
              <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
              Actualizar
            </button>
            {session?.unlocked && (
              <button
                type="button"
                onClick={() => void handleLock()}
                disabled={busy}
                className="btn-base border-rose-500/40 py-1 text-[11.5px] text-rose-300 hover:bg-rose-500/10"
              >
                <Lock size={12} />
                Bloquear bóveda
              </button>
            )}
          </div>
        )}
      </div>

      {error && (
        <div className="flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-200">
          <ShieldAlert size={14} className="mt-0.5 shrink-0 text-rose-400" />
          <span>{error}</span>
        </div>
      )}

      {notice && (
        <div className="flex items-start gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-[12px] text-emerald-200">
          <CheckCircle2 size={14} className="mt-0.5 shrink-0 text-emerald-400" />
          <span>{notice}</span>
        </div>
      )}

      {!cloudUserUid ? (
        <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] px-4 py-3 text-[12px] text-slate-300">
          Inicia sesión con tu cuenta de Google para crear o desbloquear tu bóveda Zero-Knowledge privada. Tu passphrase y Recovery Code nunca se guardan en el navegador ni en Firestore.
        </div>
      ) : (
        <>
          {/* Metadata strip */}
          <div className="grid grid-cols-1 gap-2 rounded-lg border border-[var(--border-hairline)] bg-slate-950/60 p-3 text-[11.5px] sm:grid-cols-3">
            <div>
              <div className="text-slate-500">Cuenta vinculada</div>
              <div className="truncate font-mono text-slate-200">
                {cloudUserEmail || cloudUserUid}
              </div>
            </div>
            <div>
              <div className="text-slate-500">Cifrado de envoltorio</div>
              <div className="font-mono text-cyan-300">
                scrypt + AES-256-GCM + AAD
              </div>
            </div>
            <div>
              <div className="text-slate-500">Bloqueo automático</div>
              <div className="text-slate-200">
                {session?.unlocked && session.idleLockAt
                  ? `Inactividad: ${new Date(session.idleLockAt).toLocaleTimeString('es-ES')}`
                  : '30 min inactividad · 4 h TTL'}
              </div>
            </div>
          </div>

          {/* No vault created yet */}
          {!envelope && !pendingToken && panel !== 'create' && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-indigo-500/30 bg-indigo-950/30 px-4 py-3">
              <div className="text-[12px] text-slate-200">
                Aún no tienes una bóveda Zero-Knowledge configurada. Crearla no borra ni modifica tus proveedores existentes.
              </div>
              <button
                type="button"
                onClick={() => {
                  setError(null);
                  setNotice(null);
                  setPanel('create');
                }}
                className="btn-base btn-primary py-1.5 text-[12px]"
              >
                <KeyRound size={13} />
                Crear bóveda Zero-Knowledge
              </button>
            </div>
          )}

          {/* Create Wizard — Step 1 */}
          {panel === 'create' && !pendingToken && (
            <form
              onSubmit={handleInitiateCreate}
              className="space-y-3 rounded-lg border border-indigo-500/30 bg-slate-950/70 p-4"
            >
              <div className="flex items-center justify-between">
                <h4 className="text-[13px] font-semibold text-slate-100">
                  Paso 1 de 2 · Define tu passphrase maestra
                </h4>
                <button
                  type="button"
                  onClick={() => setPanel('overview')}
                  className="text-[11.5px] text-slate-400 hover:text-slate-200"
                >
                  Cancelar
                </button>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="space-y-1 text-[12px]">
                  <span className="text-slate-300">Passphrase maestra</span>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={createPassphrase}
                    onChange={(e) => setCreatePassphrase(e.target.value)}
                    placeholder="Mín. 12 caracteres robustos"
                    className="field-input w-full text-[12.5px]"
                    required
                  />
                </label>
                <label className="space-y-1 text-[12px]">
                  <span className="text-slate-300">Confirmar passphrase</span>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={createConfirm}
                    onChange={(e) => setCreateConfirm(e.target.value)}
                    placeholder="Repite la passphrase"
                    className="field-input w-full text-[12.5px]"
                    required
                  />
                </label>
              </div>
              <div className={`text-[11.5px] ${strengthHint.tone}`}>
                {strengthHint.label}
              </div>
              <div className="flex items-center justify-end gap-2">
                <button
                  type="submit"
                  disabled={busy}
                  className="btn-base btn-primary py-1.5 text-[12px]"
                >
                  {busy ? 'Generando UMK...' : 'Generar bóveda y Recovery Code'}
                </button>
              </div>
            </form>
          )}

          {/* Create Wizard — Step 2 (one-time Recovery Code display & verification) */}
          {pendingToken && pendingRecoveryCode && (
            <form
              onSubmit={handleConfirmCreate}
              className="space-y-3 rounded-lg border border-amber-500/40 bg-amber-950/20 p-4"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle size={16} className="mt-0.5 shrink-0 text-amber-400" />
                <div>
                  <h4 className="text-[13px] font-semibold text-amber-200">
                    Paso 2 de 2 · Guarda tu Recovery Code (se muestra una sola vez)
                  </h4>
                  <p className="text-[11.5px] text-amber-200/80">
                    Clave generada <code className="font-mono">{pendingKeyId}</code>. Si pierdes tu passphrase y este código, nadie podrá descifrar la bóveda.
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/35 bg-slate-950 p-3">
                <code className="min-w-0 flex-1 break-all font-mono text-[12.5px] text-cyan-300">
                  {pendingRecoveryCode}
                </code>
                <button
                  type="button"
                  onClick={() => void handleCopyRecoveryCode()}
                  className="btn-base py-1 text-[11.5px]"
                >
                  {copiedCode ? <Check size={12} className="text-emerald-400" /> : <Copy size={12} />}
                  {copiedCode ? 'Copiado' : 'Copiar'}
                </button>
              </div>

              <label className="flex cursor-pointer items-start gap-2 text-[12px] text-slate-200">
                <input
                  type="checkbox"
                  checked={savedConfirmed}
                  onChange={(e) => setSavedConfirmed(e.target.checked)}
                  className="mt-0.5 h-4 w-4 accent-emerald-400"
                />
                <span>
                  Confirmo que guardé mi Recovery Code en un lugar seguro fuera de este navegador.
                </span>
              </label>

              <label className="block space-y-1 text-[12px]">
                <span className="text-slate-300">
                  Verificación obligatoria: pega o escribe el Recovery Code para comprobar que funciona antes de activar la bóveda
                </span>
                <input
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  value={recoveryCodeCheck}
                  onChange={(e) => setRecoveryCodeCheck(e.target.value)}
                  placeholder="MNTR-..."
                  className="field-input w-full font-mono text-[12px]"
                  required
                />
              </label>

              <div className="flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => void handleCancelCreate()}
                  disabled={busy}
                  className="btn-base py-1.5 text-[12px]"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={busy || !savedConfirmed}
                  className="btn-base btn-primary py-1.5 text-[12px]"
                >
                  {busy ? 'Verificando y guardando...' : 'Verificar y activar bóveda'}
                </button>
              </div>
            </form>
          )}

          {/* Existing Vault: Locked actions */}
          {envelope && !session?.unlocked && (
            <div className="space-y-3">
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    setPanel('unlock');
                  }}
                  className={`btn-base py-1 text-[12px] ${
                    panel === 'unlock' ? 'border-cyan-500/60 bg-cyan-500/10 text-cyan-200' : ''
                  }`}
                >
                  <Unlock size={12} />
                  Desbloquear con passphrase
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    setPanel('recover');
                  }}
                  className={`btn-base py-1 text-[12px] ${
                    panel === 'recover' ? 'border-amber-500/60 bg-amber-500/10 text-amber-200' : ''
                  }`}
                >
                  <KeyRound size={12} />
                  Recuperar con Recovery Code
                </button>
              </div>

              {panel === 'recover' ? (
                <form
                  onSubmit={handleRecover}
                  className="space-y-3 rounded-lg border border-amber-500/30 bg-slate-950/70 p-4"
                >
                  <label className="block space-y-1 text-[12px]">
                    <span className="text-slate-300">Recovery Code</span>
                    <input
                      type="text"
                      autoComplete="off"
                      spellCheck={false}
                      value={recoverCode}
                      onChange={(e) => setRecoverCode(e.target.value)}
                      placeholder="MNTR-XXXXXXXX-..."
                      className="field-input w-full font-mono text-[12px]"
                      required
                    />
                  </label>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <label className="space-y-1 text-[12px]">
                      <span className="text-slate-300">Nueva passphrase (opcional)</span>
                      <input
                        type="password"
                        autoComplete="new-password"
                        value={recoverNewPassphrase}
                        onChange={(e) => setRecoverNewPassphrase(e.target.value)}
                        placeholder="Déjalo vacío para solo desbloquear"
                        className="field-input w-full text-[12.5px]"
                      />
                    </label>
                    <label className="space-y-1 text-[12px]">
                      <span className="text-slate-300">Confirmar nueva passphrase</span>
                      <input
                        type="password"
                        autoComplete="new-password"
                        value={recoverConfirmPassphrase}
                        onChange={(e) => setRecoverConfirmPassphrase(e.target.value)}
                        placeholder="Repite la nueva passphrase"
                        className="field-input w-full text-[12.5px]"
                      />
                    </label>
                  </div>
                  {recoverNewPassphrase && (
                    <div className={`text-[11.5px] ${recoverStrengthHint.tone}`}>
                      {recoverStrengthHint.label}
                    </div>
                  )}
                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={busy}
                      className="btn-base btn-primary py-1.5 text-[12px]"
                    >
                      {busy ? 'Recuperando...' : 'Recuperar y desbloquear'}
                    </button>
                  </div>
                </form>
              ) : (
                <form
                  onSubmit={handleUnlock}
                  className="flex flex-wrap items-end gap-2 rounded-lg border border-indigo-500/30 bg-slate-950/70 p-4"
                >
                  <label className="min-w-[220px] flex-1 space-y-1 text-[12px]">
                    <span className="text-slate-300">Passphrase maestra</span>
                    <input
                      type="password"
                      autoComplete="current-password"
                      value={unlockPassphrase}
                      onChange={(e) => setUnlockPassphrase(e.target.value)}
                      placeholder="Ingresa tu passphrase para desbloquear en memoria"
                      className="field-input w-full text-[12.5px]"
                      required
                    />
                  </label>
                  <button
                    type="submit"
                    disabled={busy}
                    className="btn-base btn-primary py-2 text-[12px]"
                  >
                    <Unlock size={13} />
                    {busy ? 'Desbloqueando...' : 'Desbloquear'}
                  </button>
                </form>
              )}
            </div>
          )}

          {/* Existing Vault: Unlocked actions */}
          {envelope && session?.unlocked && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleMigrateRecoverables()}
                  disabled={migrating || busy}
                  className="btn-base btn-primary py-1.5 text-[12px]"
                >
                  <RefreshCw size={12} className={migrating ? 'animate-spin' : ''} />
                  {migrating
                    ? 'Analizando y verificando...'
                    : 'Analizar y migrar credenciales recuperables'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    setPanel(panel === 'change-passphrase' ? 'overview' : 'change-passphrase');
                  }}
                  className="btn-base py-1.5 text-[12px]"
                >
                  <KeyRound size={12} />
                  Cambiar passphrase
                </button>
              </div>

              {panel === 'change-passphrase' && (
                <form
                  onSubmit={handleChangePassphrase}
                  className="space-y-3 rounded-lg border border-indigo-500/30 bg-slate-950/70 p-4"
                >
                  <div className="text-[12px] text-slate-300">
                    Re-envuelve la misma UMK con una nueva passphrase sin alterar tus API Keys cifradas en <code className="font-mono">enc:v3</code>.
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <label className="space-y-1 text-[12px]">
                      <span className="text-slate-300">Passphrase actual</span>
                      <input
                        type="password"
                        autoComplete="current-password"
                        value={currentPassphrase}
                        onChange={(e) => setCurrentPassphrase(e.target.value)}
                        className="field-input w-full text-[12.5px]"
                        required
                      />
                    </label>
                    <label className="space-y-1 text-[12px]">
                      <span className="text-slate-300">Nueva passphrase</span>
                      <input
                        type="password"
                        autoComplete="new-password"
                        value={newPassphrase}
                        onChange={(e) => setNewPassphrase(e.target.value)}
                        className="field-input w-full text-[12.5px]"
                        required
                      />
                    </label>
                    <label className="space-y-1 text-[12px]">
                      <span className="text-slate-300">Confirmar nueva</span>
                      <input
                        type="password"
                        autoComplete="new-password"
                        value={newPassphraseConfirm}
                        onChange={(e) => setNewPassphraseConfirm(e.target.value)}
                        className="field-input w-full text-[12.5px]"
                        required
                      />
                    </label>
                  </div>
                  <div className={`text-[11.5px] ${changeStrengthHint.tone}`}>
                    {changeStrengthHint.label}
                  </div>
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setPanel('overview')}
                      className="btn-base py-1.5 text-[12px]"
                    >
                      Cancelar
                    </button>
                    <button
                      type="submit"
                      disabled={busy}
                      className="btn-base btn-primary py-1.5 text-[12px]"
                    >
                      {busy ? 'Actualizando...' : 'Guardar nueva passphrase'}
                    </button>
                  </div>
                </form>
              )}

              {migrationReport && (
                <div className="space-y-2 rounded-lg border border-[var(--border-hairline)] bg-slate-950/70 p-3 text-[12px]">
                  <div className="font-semibold text-slate-100">
                    Resultado de auditoría y migración ({migrationReport.activeKeyId})
                  </div>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    <div className="rounded border border-slate-800 bg-slate-900/70 px-2.5 py-1.5">
                      <div className="text-[11px] text-slate-400">Detectadas</div>
                      <div className="tabular-nums font-semibold text-slate-100">
                        {migrationReport.summary.totalSecrets}
                      </div>
                    </div>
                    <div className="rounded border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5">
                      <div className="text-[11px] text-emerald-300">Migradas/ZK</div>
                      <div className="tabular-nums font-semibold text-emerald-200">
                        {migrationReport.summary.migratedCount +
                          migrationReport.summary.alreadyMigratedCount}
                      </div>
                    </div>
                    <div className="rounded border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5">
                      <div className="text-[11px] text-amber-300">Pendientes históricas</div>
                      <div className="tabular-nums font-semibold text-amber-200">
                        {migrationReport.summary.pendingRecoveryCount}
                      </div>
                    </div>
                    <div className="rounded border border-slate-800 bg-slate-900/70 px-2.5 py-1.5">
                      <div className="text-[11px] text-slate-400">Docs guardados</div>
                      <div className="tabular-nums font-semibold text-cyan-300">
                        {migrationWritesOk}
                        {migrationWriteFailures > 0 ? ` (${migrationWriteFailures} error)` : ''}
                      </div>
                    </div>
                  </div>
                  {migrationReport.summary.pendingRecoveryCount > 0 && (
                    <p className="text-[11.5px] text-amber-200/90">
                      Las credenciales históricas pendientes (por ejemplo <code className="font-mono">cr48ce28</code>, <code className="font-mono">enc:v2</code> o <code className="font-mono">enc:v1</code> sin su clave original) no fueron sobrescritas ni marcadas como recuperadas.
                    </p>
                  )}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
