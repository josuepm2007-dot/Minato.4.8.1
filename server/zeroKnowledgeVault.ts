/**
 * MINATO Vault ($0, scrypt + AES-256-GCM + AAD).
 * Threat model: zero-knowledge AT REST in Firestore — neither passphrase, KEK,
 * UMK, nor plaintext Recovery Code is ever stored in Firestore or logs.
 * During an unlocked session the backend server transiently holds the unwrapped
 * UMK in RAM (with idle auto-lock + TTL + buffer zeroization) to invoke providers.
 * It is NOT strict client-only zero-knowledge against a compromised backend host.
 */
import crypto from 'node:crypto';

export interface ZkKdfParams {
  N: number;
  r: number;
  p: number;
  keyLen: number;
}

export interface ZkRecoveryEnvelope {
  kdf: 'scrypt';
  kdfParams: ZkKdfParams;
  salt: string;
  wrappedMasterKey: string;
  iv: string;
  authTag: string;
}

export interface ZkVaultEnvelope {
  version: 1;
  keyId: string;
  uid: string;
  kdf: 'scrypt';
  kdfParams: ZkKdfParams;
  salt: string;
  wrappedMasterKey: string;
  iv: string;
  authTag: string;
  recoveryEnvelope: ZkRecoveryEnvelope;
  createdAt?: string | unknown;
  updatedAt?: string | unknown;
}

export interface ZkVaultSessionState {
  uid: string;
  keyId: string;
  unlocked: boolean;
  unlockedAt?: string;
  lastActivityAt?: string;
  expiresAt?: string;
  idleLockAt?: string;
  idleTimeoutMs: number;
  ttlMs: number;
}

interface InternalUnlockedSession {
  uid: string;
  keyId: string;
  umk: Buffer;
  previousUmks: Map<string, Buffer>;
  unlockedAt: number;
  lastActivityAt: number;
  expiresAt: number;
  idleTimeoutMs: number;
  ttlMs: number;
}

interface PendingVaultCreation {
  token: string;
  uid: string;
  envelope: ZkVaultEnvelope;
  umk: Buffer;
  recoveryCodeHash: Buffer;
  createdAt: number;
  expiresAt: number;
}

interface FailedAttemptRecord {
  count: number;
  lockedUntil: number;
  lastAttemptAt: number;
}

export const ZK_VAULT_VERSION = 1 as const;
export const DEFAULT_ZK_KDF_PARAMS: Readonly<ZkKdfParams> = Object.freeze({
  N: 16384,
  r: 8,
  p: 1,
  keyLen: 32,
});
export const MIN_PASSPHRASE_LENGTH = 12;
export const MAX_PASSPHRASE_LENGTH = 256;
export const DEFAULT_UNLOCK_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours
export const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
export const PENDING_SETUP_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const RECOVERY_CODE_PREFIX = 'MNTR';

const MAX_SCRYPT_N = 131072;
const MIN_SCRYPT_N = 4096;
const MAX_SCRYPT_MEM_BYTES = 128 * 1024 * 1024; // 128 MiB guard
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_BASE_MS = 30_000;
const LOCKOUT_MAX_MS = 15 * 60 * 1000;

const unlockedSessions = new Map<string, InternalUnlockedSession>();
const pendingCreations = new Map<string, PendingVaultCreation>();
const failedUnlockAttempts = new Map<string, FailedAttemptRecord>();

function normalizeUid(uid: string): string {
  const clean = String(uid || '').trim();
  if (!clean || clean === 'local') {
    throw new Error('La bóveda Zero-Knowledge requiere un usuario autenticado con Firebase.');
  }
  if (!/^[a-zA-Z0-9_\-]+$/.test(clean) || clean.length > 128) {
    throw new Error('UID de usuario inválido para la bóveda Zero-Knowledge.');
  }
  return clean;
}

function zeroizeBuffer(buf: Buffer | undefined): void {
  if (buf && buf.length > 0) {
    buf.fill(0);
  }
}

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

function validateKdfParams(params: ZkKdfParams): ZkKdfParams {
  if (!params || typeof params !== 'object') {
    throw new Error('Parámetros KDF inválidos.');
  }
  const { N, r, p, keyLen } = params;
  if (!isPowerOfTwo(N) || N < MIN_SCRYPT_N || N > MAX_SCRYPT_N) {
    throw new Error(`Parámetro scrypt N fuera de rango permitido (${MIN_SCRYPT_N}-${MAX_SCRYPT_N}).`);
  }
  if (!Number.isInteger(r) || r < 1 || r > 32) {
    throw new Error('Parámetro scrypt r inválido.');
  }
  if (!Number.isInteger(p) || p < 1 || p > 8) {
    throw new Error('Parámetro scrypt p inválido.');
  }
  if (keyLen !== 32) {
    throw new Error('La longitud de clave derivada (keyLen) debe ser 32 bytes (256 bits).');
  }
  const estimatedMem = 128 * N * r * p;
  if (estimatedMem > MAX_SCRYPT_MEM_BYTES) {
    throw new Error('Los parámetros scrypt exceden el límite de memoria seguro.');
  }
  return { N, r, p, keyLen };
}

function resolveConfiguredKdfParams(override?: Partial<ZkKdfParams>): ZkKdfParams {
  const envN = Number(process.env.MINATO_ZK_SCRYPT_N || 0);
  const envR = Number(process.env.MINATO_ZK_SCRYPT_R || 0);
  const envP = Number(process.env.MINATO_ZK_SCRYPT_P || 0);
  return validateKdfParams({
    N: override?.N ?? (envN || DEFAULT_ZK_KDF_PARAMS.N),
    r: override?.r ?? (envR || DEFAULT_ZK_KDF_PARAMS.r),
    p: override?.p ?? (envP || DEFAULT_ZK_KDF_PARAMS.p),
    keyLen: 32,
  });
}

function buildWrapAad(
  uid: string,
  version: number,
  keyId: string,
  purpose: 'umk-wrap-passphrase' | 'umk-wrap-recovery'
): Buffer {
  return Buffer.from(
    `minato-zk-vault|v:${version}|uid:${uid}|kid:${keyId}|purpose:${purpose}`,
    'utf8'
  );
}

export function computeZkKeyId(umk: Buffer): string {
  if (!Buffer.isBuffer(umk) || umk.length !== 32) {
    throw new Error('UMK inválida: se esperan 32 bytes (256 bits).');
  }
  const digest = crypto
    .createHash('sha256')
    .update('minato-zk-kid:')
    .update(umk)
    .digest('hex')
    .slice(0, 6);
  return `zk${digest}`;
}

export function validatePassphraseStrength(passphrase: string): {
  ok: boolean;
  error?: string;
  score: number;
} {
  if (typeof passphrase !== 'string') {
    return { ok: false, error: 'La passphrase debe ser texto válido.', score: 0 };
  }
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    return {
      ok: false,
      error: `La passphrase debe tener al menos ${MIN_PASSPHRASE_LENGTH} caracteres.`,
      score: 1,
    };
  }
  if (passphrase.length > MAX_PASSPHRASE_LENGTH) {
    return {
      ok: false,
      error: `La passphrase no puede superar ${MAX_PASSPHRASE_LENGTH} caracteres.`,
      score: 1,
    };
  }
  const trimmedLower = passphrase.trim().toLowerCase();
  if (
    /^(password|passphrase|contraseña|minato|qwerty|123456|letmein|admin|changeme|secret)/i.test(
      trimmedLower
    ) &&
    passphrase.length < 24
  ) {
    return {
      ok: false,
      error: 'La passphrase es demasiado predecible. Usa una frase única más robusta.',
      score: 1,
    };
  }
  const uniqueChars = new Set(passphrase).size;
  if (uniqueChars < 6) {
    return {
      ok: false,
      error: 'La passphrase tiene muy poca variedad de caracteres.',
      score: 1,
    };
  }
  let classes = 0;
  if (/[a-z]/.test(passphrase)) classes += 1;
  if (/[A-Z]/.test(passphrase)) classes += 1;
  if (/[0-9]/.test(passphrase)) classes += 1;
  if (/[^a-zA-Z0-9]/.test(passphrase)) classes += 1;

  if (classes < 3 && !(passphrase.length >= 20 && uniqueChars >= 8)) {
    return {
      ok: false,
      error:
        'Usa al menos 3 tipos de caracteres (mayúsculas, minúsculas, números, símbolos) o una frase de 20+ caracteres.',
      score: 2,
    };
  }
  const score =
    passphrase.length >= 20 && classes >= 3
      ? 4
      : passphrase.length >= 16 && classes >= 3
        ? 3
        : 2;
  return { ok: true, score };
}

export function generateRecoveryCode(): string {
  // Independent 256-bit (32-byte) entropy encoded as 8 groups of 8 uppercase hex chars
  const hex = crypto.randomBytes(32).toString('hex').toUpperCase();
  const groups = hex.match(/.{1,8}/g) || [];
  return `${RECOVERY_CODE_PREFIX}-${groups.join('-')}`;
}

export function normalizeRecoveryCode(raw: string): string {
  const clean = String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '');
  if (!clean) return '';
  const body = clean.startsWith(RECOVERY_CODE_PREFIX)
    ? clean.slice(RECOVERY_CODE_PREFIX.length)
    : clean;
  if (!/^[0-9A-F]{64}$/.test(body)) {
    return '';
  }
  return body;
}

export function formatCanonicalRecoveryCode(raw: string): string | null {
  const normalizedHex = normalizeRecoveryCode(raw);
  if (!normalizedHex) return null;
  const groups = normalizedHex.match(/.{1,8}/g) || [];
  return `${RECOVERY_CODE_PREFIX}-${groups.join('-')}`;
}

function hashRecoveryCodeForCheck(raw: string): Buffer {
  const hex = normalizeRecoveryCode(raw);
  return crypto
    .createHash('sha256')
    .update('minato-zk-rc-confirm:')
    .update(hex)
    .digest();
}

function deriveKekScrypt(
  secret: string,
  salt: Buffer,
  params: ZkKdfParams
): Promise<Buffer> {
  const safe = validateKdfParams(params);
  const maxmem = Math.min(MAX_SCRYPT_MEM_BYTES * 2, Math.max(32 * 1024 * 1024, 128 * safe.N * safe.r * 2));
  return new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(
      secret,
      salt,
      safe.keyLen,
      { N: safe.N, r: safe.r, p: safe.p, maxmem },
      (err, derived) => {
        if (err) reject(err);
        else resolve(Buffer.from(derived));
      }
    );
  });
}

function decodeB64UrlExact(input: string, expectedLength?: number): Buffer {
  if (typeof input !== 'string' || !input || !/^[A-Za-z0-9_-]+$/.test(input)) {
    throw new Error('Codificación base64url inválida en sobre de bóveda.');
  }
  const buf = Buffer.from(input, 'base64url');
  if (expectedLength !== undefined && buf.length !== expectedLength) {
    throw new Error('Longitud de parámetro criptográfico inválida en sobre de bóveda.');
  }
  return buf;
}

async function wrapUmkWithSecret(
  umk: Buffer,
  secret: string,
  uid: string,
  version: number,
  keyId: string,
  purpose: 'umk-wrap-passphrase' | 'umk-wrap-recovery',
  kdfParams: ZkKdfParams
): Promise<ZkRecoveryEnvelope> {
  const salt = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const kek = await deriveKekScrypt(secret, salt, kdfParams);
  try {
    const aad = buildWrapAad(uid, version, keyId, purpose);
    const cipher = crypto.createCipheriv('aes-256-gcm', kek, iv);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(umk), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return {
      kdf: 'scrypt',
      kdfParams: { ...kdfParams },
      salt: salt.toString('base64url'),
      wrappedMasterKey: ciphertext.toString('base64url'),
      iv: iv.toString('base64url'),
      authTag: authTag.toString('base64url'),
    };
  } finally {
    zeroizeBuffer(kek);
  }
}

async function unwrapUmkWithSecret(
  envelopePart: ZkRecoveryEnvelope,
  secret: string,
  uid: string,
  version: number,
  keyId: string,
  purpose: 'umk-wrap-passphrase' | 'umk-wrap-recovery'
): Promise<Buffer> {
  if (!envelopePart || envelopePart.kdf !== 'scrypt') {
    throw new Error('Algoritmo KDF no soportado en el sobre de la bóveda.');
  }
  const params = validateKdfParams(envelopePart.kdfParams);
  const salt = decodeB64UrlExact(envelopePart.salt);
  if (salt.length < 16 || salt.length > 64) {
    throw new Error('Salt inválido en el sobre de la bóveda.');
  }
  const iv = decodeB64UrlExact(envelopePart.iv, 12);
  const authTag = decodeB64UrlExact(envelopePart.authTag, 16);
  const wrapped = decodeB64UrlExact(envelopePart.wrappedMasterKey, 32);

  const kek = await deriveKekScrypt(secret, salt, params);
  try {
    const aad = buildWrapAad(uid, version, keyId, purpose);
    const decipher = crypto.createDecipheriv('aes-256-gcm', kek, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);
    const plain = Buffer.concat([decipher.update(wrapped), decipher.final()]);
    if (plain.length !== 32) {
      zeroizeBuffer(plain);
      throw new Error('UMK descifrada con longitud inválida.');
    }
    return plain;
  } finally {
    zeroizeBuffer(kek);
  }
}

export function validateZkVaultEnvelopeShape(raw: unknown, expectedUid?: string): ZkVaultEnvelope {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Sobre de bóveda Zero-Knowledge inválido.');
  }
  const env = raw as Partial<ZkVaultEnvelope>;
  if (env.version !== ZK_VAULT_VERSION) {
    throw new Error('Versión de bóveda Zero-Knowledge no soportada.');
  }
  if (typeof env.uid !== 'string' || !env.uid.trim()) {
    throw new Error('El sobre de bóveda no incluye UID.');
  }
  const safeUid = normalizeUid(env.uid);
  if (expectedUid && safeUid !== normalizeUid(expectedUid)) {
    throw new Error('Aislamiento de bóveda: el sobre pertenece a otro usuario.');
  }
  if (typeof env.keyId !== 'string' || !/^zk[0-9a-f]{6}$/.test(env.keyId)) {
    throw new Error('Identificador keyId inválido en el sobre de la bóveda.');
  }
  if (env.kdf !== 'scrypt') {
    throw new Error('KDF no soportado en el sobre de la bóveda.');
  }
  const kdfParams = validateKdfParams(env.kdfParams as ZkKdfParams);
  if (
    typeof env.salt !== 'string' ||
    typeof env.wrappedMasterKey !== 'string' ||
    typeof env.iv !== 'string' ||
    typeof env.authTag !== 'string'
  ) {
    throw new Error('Campos criptográficos principales faltantes en el sobre de la bóveda.');
  }
  if (!env.recoveryEnvelope || typeof env.recoveryEnvelope !== 'object') {
    throw new Error('Falta recoveryEnvelope en el sobre de la bóveda.');
  }
  const rec = env.recoveryEnvelope;
  const recParams = validateKdfParams(rec.kdfParams as ZkKdfParams);
  if (
    rec.kdf !== 'scrypt' ||
    typeof rec.salt !== 'string' ||
    typeof rec.wrappedMasterKey !== 'string' ||
    typeof rec.iv !== 'string' ||
    typeof rec.authTag !== 'string'
  ) {
    throw new Error('recoveryEnvelope incompleto o inválido.');
  }

  return {
    version: ZK_VAULT_VERSION,
    keyId: env.keyId,
    uid: safeUid,
    kdf: 'scrypt',
    kdfParams,
    salt: env.salt,
    wrappedMasterKey: env.wrappedMasterKey,
    iv: env.iv,
    authTag: env.authTag,
    recoveryEnvelope: {
      kdf: 'scrypt',
      kdfParams: recParams,
      salt: rec.salt,
      wrappedMasterKey: rec.wrappedMasterKey,
      iv: rec.iv,
      authTag: rec.authTag,
    },
    ...(env.createdAt !== undefined ? { createdAt: env.createdAt } : {}),
    ...(env.updatedAt !== undefined ? { updatedAt: env.updatedAt } : {}),
  };
}

function checkRateLimitLockout(uid: string): void {
  const rec = failedUnlockAttempts.get(uid);
  if (!rec) return;
  const now = Date.now();
  if (rec.lockedUntil > now) {
    const waitSec = Math.ceil((rec.lockedUntil - now) / 1000);
    throw new Error(
      `Demasiados intentos fallidos. Bóveda temporalmente protegida; reintenta en ${waitSec}s.`
    );
  }
  if (now - rec.lastAttemptAt > LOCKOUT_MAX_MS) {
    failedUnlockAttempts.delete(uid);
  }
}

function recordFailedUnlock(uid: string): void {
  const now = Date.now();
  const prev = failedUnlockAttempts.get(uid);
  const count = (prev?.count || 0) + 1;
  let lockedUntil = 0;
  if (count >= MAX_FAILED_ATTEMPTS) {
    const exponent = Math.min(6, count - MAX_FAILED_ATTEMPTS);
    lockedUntil = now + Math.min(LOCKOUT_MAX_MS, LOCKOUT_BASE_MS * Math.pow(2, exponent));
  }
  failedUnlockAttempts.set(uid, { count, lockedUntil, lastAttemptAt: now });
}

function clearFailedUnlock(uid: string): void {
  failedUnlockAttempts.delete(uid);
}

function pruneExpiredSessions(now = Date.now()): void {
  for (const [uid, sess] of unlockedSessions.entries()) {
    const idleExceeded = now - sess.lastActivityAt > sess.idleTimeoutMs;
    const ttlExceeded = now >= sess.expiresAt;
    if (idleExceeded || ttlExceeded) {
      zeroizeBuffer(sess.umk);
      for (const prev of sess.previousUmks.values()) {
        zeroizeBuffer(prev);
      }
      sess.previousUmks.clear();
      unlockedSessions.delete(uid);
    }
  }
  for (const [token, pending] of pendingCreations.entries()) {
    if (now >= pending.expiresAt) {
      zeroizeBuffer(pending.umk);
      zeroizeBuffer(pending.recoveryCodeHash);
      pendingCreations.delete(token);
    }
  }
}

function storeUnlockedSession(
  uid: string,
  keyId: string,
  umk: Buffer,
  options?: { ttlMs?: number; idleTimeoutMs?: number }
): ZkVaultSessionState {
  pruneExpiredSessions();
  const existing = unlockedSessions.get(uid);
  const prevMap = new Map<string, Buffer>();
  if (existing) {
    if (existing.keyId !== keyId) {
      prevMap.set(existing.keyId, Buffer.from(existing.umk));
    }
    for (const [pKid, pBuf] of existing.previousUmks.entries()) {
      if (pKid !== keyId) prevMap.set(pKid, Buffer.from(pBuf));
      zeroizeBuffer(pBuf);
    }
    zeroizeBuffer(existing.umk);
  }
  const now = Date.now();
  const ttlMs = options?.ttlMs ?? DEFAULT_UNLOCK_TTL_MS;
  const idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const session: InternalUnlockedSession = {
    uid,
    keyId,
    umk: Buffer.from(umk),
    previousUmks: prevMap,
    unlockedAt: now,
    lastActivityAt: now,
    expiresAt: now + ttlMs,
    idleTimeoutMs,
    ttlMs,
  };
  unlockedSessions.set(uid, session);
  return toPublicSessionState(session);
}

function toPublicSessionState(session: InternalUnlockedSession): ZkVaultSessionState {
  return {
    uid: session.uid,
    keyId: session.keyId,
    unlocked: true,
    unlockedAt: new Date(session.unlockedAt).toISOString(),
    lastActivityAt: new Date(session.lastActivityAt).toISOString(),
    expiresAt: new Date(session.expiresAt).toISOString(),
    idleLockAt: new Date(session.lastActivityAt + session.idleTimeoutMs).toISOString(),
    idleTimeoutMs: session.idleTimeoutMs,
    ttlMs: session.ttlMs,
  };
}

/**
 * Step 1 of Zero-Knowledge Vault creation:
 * Generates an independent 256-bit UMK, wraps it with passphrase (scrypt + AES-256-GCM + AAD),
 * generates an independent 256-bit Recovery Code, wraps the SAME UMK with the Recovery Code,
 * verifies BOTH envelopes unwrap back to the exact UMK, and stages creation until user confirms
 * they saved the Recovery Code.
 */
export async function initiateZkVaultCreation(input: {
  uid: string;
  passphrase: string;
  kdfParams?: Partial<ZkKdfParams>;
}): Promise<{
  pendingToken: string;
  envelope: ZkVaultEnvelope;
  recoveryCode: string;
  keyId: string;
  expiresAt: string;
  passphraseVerified: true;
  recoveryVerified: true;
}> {
  pruneExpiredSessions();
  const uid = normalizeUid(input.uid);
  const strength = validatePassphraseStrength(input.passphrase);
  if (!strength.ok) {
    throw new Error(strength.error || 'Passphrase demasiado débil.');
  }

  const kdfParams = resolveConfiguredKdfParams(input.kdfParams);
  const umk = crypto.randomBytes(32);
  const recoveryCode = generateRecoveryCode();
  const normalizedRecovery = normalizeRecoveryCode(recoveryCode);
  const keyId = computeZkKeyId(umk);

  try {
    const [passWrap, recoveryWrap] = await Promise.all([
      wrapUmkWithSecret(
        umk,
        input.passphrase,
        uid,
        ZK_VAULT_VERSION,
        keyId,
        'umk-wrap-passphrase',
        kdfParams
      ),
      wrapUmkWithSecret(
        umk,
        normalizedRecovery,
        uid,
        ZK_VAULT_VERSION,
        keyId,
        'umk-wrap-recovery',
        kdfParams
      ),
    ]);

    // Mandatory round-trip self-verification BEFORE staging
    const checkPassUmk = await unwrapUmkWithSecret(
      passWrap,
      input.passphrase,
      uid,
      ZK_VAULT_VERSION,
      keyId,
      'umk-wrap-passphrase'
    );
    const checkRecUmk = await unwrapUmkWithSecret(
      recoveryWrap,
      normalizedRecovery,
      uid,
      ZK_VAULT_VERSION,
      keyId,
      'umk-wrap-recovery'
    );

    try {
      if (!crypto.timingSafeEqual(umk, checkPassUmk)) {
        throw new Error('Verificación round-trip de la envoltura con passphrase fallida.');
      }
      if (!crypto.timingSafeEqual(umk, checkRecUmk)) {
        throw new Error('Verificación round-trip de la envoltura con Recovery Code fallida.');
      }
      if (computeZkKeyId(checkRecUmk) !== keyId) {
        throw new Error('Inconsistencia de keyId tras verificación de Recovery Code.');
      }
    } finally {
      zeroizeBuffer(checkPassUmk);
      zeroizeBuffer(checkRecUmk);
    }

    const envelope: ZkVaultEnvelope = {
      version: ZK_VAULT_VERSION,
      keyId,
      uid,
      kdf: passWrap.kdf,
      kdfParams: passWrap.kdfParams,
      salt: passWrap.salt,
      wrappedMasterKey: passWrap.wrappedMasterKey,
      iv: passWrap.iv,
      authTag: passWrap.authTag,
      recoveryEnvelope: recoveryWrap,
    };

    // Cancel any previous pending setup for the same uid to keep memory clean
    for (const [tok, p] of pendingCreations.entries()) {
      if (p.uid === uid) {
        zeroizeBuffer(p.umk);
        zeroizeBuffer(p.recoveryCodeHash);
        pendingCreations.delete(tok);
      }
    }

    const pendingToken = crypto.randomBytes(24).toString('base64url');
    const now = Date.now();
    const expiresAt = now + PENDING_SETUP_TTL_MS;
    pendingCreations.set(pendingToken, {
      token: pendingToken,
      uid,
      envelope,
      umk: Buffer.from(umk),
      recoveryCodeHash: hashRecoveryCodeForCheck(recoveryCode),
      createdAt: now,
      expiresAt,
    });

    return {
      pendingToken,
      envelope,
      recoveryCode,
      keyId,
      expiresAt: new Date(expiresAt).toISOString(),
      passphraseVerified: true,
      recoveryVerified: true,
    };
  } finally {
    zeroizeBuffer(umk);
  }
}

/**
 * Step 2 of Zero-Knowledge Vault creation:
 * Verifies user explicitly confirmed saving the Recovery Code and validates the Recovery Code
 * against the recovery envelope before returning the finalized Firestore envelope and unlocking.
 */
export async function confirmZkVaultCreation(input: {
  uid: string;
  pendingToken: string;
  savedConfirmation: boolean;
  recoveryCodeCheck: string;
  ttlMs?: number;
  idleTimeoutMs?: number;
}): Promise<{
  envelope: ZkVaultEnvelope;
  session: ZkVaultSessionState;
  recoveryVerified: true;
}> {
  pruneExpiredSessions();
  const uid = normalizeUid(input.uid);
  if (!input.savedConfirmation) {
    throw new Error('Debes confirmar que guardaste el Recovery Code en un lugar seguro.');
  }
  const pending = pendingCreations.get(String(input.pendingToken || '').trim());
  if (!pending || pending.uid !== uid) {
    throw new Error(
      'La sesión de creación de bóveda expiró o no pertenece a este usuario. Inicia el proceso nuevamente.'
    );
  }
  const normalizedCheck = normalizeRecoveryCode(input.recoveryCodeCheck);
  if (!normalizedCheck) {
    throw new Error('Formato de Recovery Code inválido.');
  }
  const providedHash = hashRecoveryCodeForCheck(normalizedCheck);
  if (
    providedHash.length !== pending.recoveryCodeHash.length ||
    !crypto.timingSafeEqual(providedHash, pending.recoveryCodeHash)
  ) {
    throw new Error('El Recovery Code de confirmación no coincide con el generado.');
  }

  // Final cryptographic verification that the recovery envelope actually unwraps to UMK
  const unwrapped = await unwrapUmkWithSecret(
    pending.envelope.recoveryEnvelope,
    normalizedCheck,
    uid,
    pending.envelope.version,
    pending.envelope.keyId,
    'umk-wrap-recovery'
  );
  try {
    if (!crypto.timingSafeEqual(unwrapped, pending.umk)) {
      throw new Error('Verificación final del Recovery Code fallida.');
    }
    const session = storeUnlockedSession(uid, pending.envelope.keyId, unwrapped, {
      ttlMs: input.ttlMs,
      idleTimeoutMs: input.idleTimeoutMs,
    });
    const finalizedEnvelope = pending.envelope;
    pendingCreations.delete(pending.token);
    zeroizeBuffer(pending.umk);
    zeroizeBuffer(pending.recoveryCodeHash);
    return {
      envelope: finalizedEnvelope,
      session,
      recoveryVerified: true,
    };
  } finally {
    zeroizeBuffer(unwrapped);
  }
}

export function cancelPendingZkVaultCreation(uid: string, pendingToken?: string): void {
  const safeUid = normalizeUid(uid);
  for (const [tok, p] of pendingCreations.entries()) {
    if (p.uid === safeUid && (!pendingToken || tok === pendingToken)) {
      zeroizeBuffer(p.umk);
      zeroizeBuffer(p.recoveryCodeHash);
      pendingCreations.delete(tok);
    }
  }
}

export async function unlockZkVaultWithPassphrase(input: {
  uid: string;
  passphrase: string;
  envelope: unknown;
  ttlMs?: number;
  idleTimeoutMs?: number;
}): Promise<ZkVaultSessionState> {
  const uid = normalizeUid(input.uid);
  checkRateLimitLockout(uid);
  const env = validateZkVaultEnvelopeShape(input.envelope, uid);

  let umk: Buffer;
  try {
    umk = await unwrapUmkWithSecret(
      {
        kdf: env.kdf,
        kdfParams: env.kdfParams,
        salt: env.salt,
        wrappedMasterKey: env.wrappedMasterKey,
        iv: env.iv,
        authTag: env.authTag,
      },
      input.passphrase,
      uid,
      env.version,
      env.keyId,
      'umk-wrap-passphrase'
    );
  } catch {
    recordFailedUnlock(uid);
    throw new Error('Passphrase incorrecta o sobre de bóveda alterado.');
  }

  try {
    if (computeZkKeyId(umk) !== env.keyId) {
      recordFailedUnlock(uid);
      throw new Error('Integridad de keyId comprometida en el sobre de la bóveda.');
    }
    clearFailedUnlock(uid);
    return storeUnlockedSession(uid, env.keyId, umk, {
      ttlMs: input.ttlMs,
      idleTimeoutMs: input.idleTimeoutMs,
    });
  } finally {
    zeroizeBuffer(umk);
  }
}

export async function recoverZkVaultWithCode(input: {
  uid: string;
  recoveryCode: string;
  envelope: unknown;
  newPassphrase?: string;
  ttlMs?: number;
  idleTimeoutMs?: number;
}): Promise<{
  session: ZkVaultSessionState;
  updatedEnvelope?: ZkVaultEnvelope;
}> {
  const uid = normalizeUid(input.uid);
  checkRateLimitLockout(uid);
  const env = validateZkVaultEnvelopeShape(input.envelope, uid);
  const normalizedCode = normalizeRecoveryCode(input.recoveryCode);
  if (!normalizedCode) {
    recordFailedUnlock(uid);
    throw new Error('Formato de Recovery Code inválido.');
  }

  let umk: Buffer;
  try {
    umk = await unwrapUmkWithSecret(
      env.recoveryEnvelope,
      normalizedCode,
      uid,
      env.version,
      env.keyId,
      'umk-wrap-recovery'
    );
  } catch {
    recordFailedUnlock(uid);
    throw new Error('Recovery Code incorrecto o sobre de recuperación alterado.');
  }

  try {
    if (computeZkKeyId(umk) !== env.keyId) {
      recordFailedUnlock(uid);
      throw new Error('Integridad de keyId comprometida en el sobre de recuperación.');
    }

    let updatedEnvelope: ZkVaultEnvelope | undefined;
    if (input.newPassphrase !== undefined && input.newPassphrase !== '') {
      const strength = validatePassphraseStrength(input.newPassphrase);
      if (!strength.ok) {
        throw new Error(strength.error || 'Nueva passphrase demasiado débil.');
      }
      const newWrap = await wrapUmkWithSecret(
        umk,
        input.newPassphrase,
        uid,
        env.version,
        env.keyId,
        'umk-wrap-passphrase',
        env.kdfParams
      );
      const checkNew = await unwrapUmkWithSecret(
        newWrap,
        input.newPassphrase,
        uid,
        env.version,
        env.keyId,
        'umk-wrap-passphrase'
      );
      try {
        if (!crypto.timingSafeEqual(checkNew, umk)) {
          throw new Error('Verificación round-trip de la nueva passphrase fallida.');
        }
      } finally {
        zeroizeBuffer(checkNew);
      }
      updatedEnvelope = {
        ...env,
        kdf: newWrap.kdf,
        kdfParams: newWrap.kdfParams,
        salt: newWrap.salt,
        wrappedMasterKey: newWrap.wrappedMasterKey,
        iv: newWrap.iv,
        authTag: newWrap.authTag,
      };
    }

    clearFailedUnlock(uid);
    const session = storeUnlockedSession(uid, env.keyId, umk, {
      ttlMs: input.ttlMs,
      idleTimeoutMs: input.idleTimeoutMs,
    });
    return {
      session,
      ...(updatedEnvelope ? { updatedEnvelope } : {}),
    };
  } finally {
    zeroizeBuffer(umk);
  }
}

export async function changeZkVaultPassphrase(input: {
  uid: string;
  currentPassphrase: string;
  newPassphrase: string;
  envelope: unknown;
  ttlMs?: number;
  idleTimeoutMs?: number;
}): Promise<{
  updatedEnvelope: ZkVaultEnvelope;
  session: ZkVaultSessionState;
}> {
  const uid = normalizeUid(input.uid);
  checkRateLimitLockout(uid);
  const env = validateZkVaultEnvelopeShape(input.envelope, uid);

  const strength = validatePassphraseStrength(input.newPassphrase);
  if (!strength.ok) {
    throw new Error(strength.error || 'Nueva passphrase demasiado débil.');
  }
  if (input.currentPassphrase === input.newPassphrase) {
    throw new Error('La nueva passphrase debe ser distinta de la actual.');
  }

  let umk: Buffer;
  try {
    umk = await unwrapUmkWithSecret(
      {
        kdf: env.kdf,
        kdfParams: env.kdfParams,
        salt: env.salt,
        wrappedMasterKey: env.wrappedMasterKey,
        iv: env.iv,
        authTag: env.authTag,
      },
      input.currentPassphrase,
      uid,
      env.version,
      env.keyId,
      'umk-wrap-passphrase'
    );
  } catch {
    recordFailedUnlock(uid);
    throw new Error('La passphrase actual es incorrecta.');
  }

  try {
    if (computeZkKeyId(umk) !== env.keyId) {
      throw new Error('Integridad de keyId comprometida.');
    }
    const newWrap = await wrapUmkWithSecret(
      umk,
      input.newPassphrase,
      uid,
      env.version,
      env.keyId,
      'umk-wrap-passphrase',
      env.kdfParams
    );
    const verify = await unwrapUmkWithSecret(
      newWrap,
      input.newPassphrase,
      uid,
      env.version,
      env.keyId,
      'umk-wrap-passphrase'
    );
    try {
      if (!crypto.timingSafeEqual(verify, umk)) {
        throw new Error('Falló la verificación round-trip al cambiar la passphrase.');
      }
    } finally {
      zeroizeBuffer(verify);
    }

    clearFailedUnlock(uid);
    const updatedEnvelope: ZkVaultEnvelope = {
      ...env,
      kdf: newWrap.kdf,
      kdfParams: newWrap.kdfParams,
      salt: newWrap.salt,
      wrappedMasterKey: newWrap.wrappedMasterKey,
      iv: newWrap.iv,
      authTag: newWrap.authTag,
    };
    const session = storeUnlockedSession(uid, env.keyId, umk, {
      ttlMs: input.ttlMs,
      idleTimeoutMs: input.idleTimeoutMs,
    });
    return { updatedEnvelope, session };
  } finally {
    zeroizeBuffer(umk);
  }
}

export function lockZkVault(uid: string): boolean {
  const clean = String(uid || '').trim();
  if (!clean) return false;
  let removed = false;
  const session = unlockedSessions.get(clean);
  if (session) {
    zeroizeBuffer(session.umk);
    for (const prev of session.previousUmks.values()) {
      zeroizeBuffer(prev);
    }
    session.previousUmks.clear();
    unlockedSessions.delete(clean);
    removed = true;
  }
  for (const [tok, p] of pendingCreations.entries()) {
    if (p.uid === clean) {
      zeroizeBuffer(p.umk);
      zeroizeBuffer(p.recoveryCodeHash);
      pendingCreations.delete(tok);
    }
  }
  return removed;
}

export function getZkVaultSessionState(uid?: string): ZkVaultSessionState {
  pruneExpiredSessions();
  const clean = String(uid || '').trim();
  if (!clean || clean === 'local') {
    return {
      uid: clean || 'local',
      keyId: '',
      unlocked: false,
      idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
      ttlMs: DEFAULT_UNLOCK_TTL_MS,
    };
  }
  const session = unlockedSessions.get(clean);
  if (!session) {
    return {
      uid: clean,
      keyId: '',
      unlocked: false,
      idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
      ttlMs: DEFAULT_UNLOCK_TTL_MS,
    };
  }
  return toPublicSessionState(session);
}

/**
 * Returns the active UMK key entry for an unlocked user (touching lastActivityAt).
 * Returns null if locked, expired, idle-timed-out, or local user.
 * SECURITY: Returned Buffer is a live in-memory view used strictly inside backend crypto operations.
 */
export function getUnlockedZkActiveKey(
  uid?: string
): { keyId: string; keyBytes: Buffer } | null {
  pruneExpiredSessions();
  const clean = String(uid || '').trim();
  if (!clean || clean === 'local') return null;
  const session = unlockedSessions.get(clean);
  if (!session) return null;
  session.lastActivityAt = Date.now();
  return { keyId: session.keyId, keyBytes: session.umk };
}

/**
 * Returns all unlocked ZK UMK candidate keys for a specific UID (active + any rotated in-session).
 * Enforces strict per-UID isolation: NEVER returns another user's keys.
 */
export function getUnlockedZkDecryptionCandidates(
  uid?: string,
  targetKeyId?: string
): Array<{ keyId: string; keyBytes: Buffer }> {
  pruneExpiredSessions();
  const clean = String(uid || '').trim();
  if (!clean || clean === 'local') return [];
  const session = unlockedSessions.get(clean);
  if (!session) return [];
  session.lastActivityAt = Date.now();

  const out: Array<{ keyId: string; keyBytes: Buffer }> = [];
  if (targetKeyId && session.keyId === targetKeyId) {
    out.push({ keyId: session.keyId, keyBytes: session.umk });
  }
  if (targetKeyId && session.previousUmks.has(targetKeyId)) {
    const prev = session.previousUmks.get(targetKeyId);
    if (prev) out.push({ keyId: targetKeyId, keyBytes: prev });
  }
  if (!targetKeyId || session.keyId !== targetKeyId) {
    out.push({ keyId: session.keyId, keyBytes: session.umk });
  }
  for (const [kId, kBuf] of session.previousUmks.entries()) {
    if (kId !== targetKeyId) {
      out.push({ keyId: kId, keyBytes: kBuf });
    }
  }
  return out;
}

/**
 * Rotate a user's UMK inside an already-unlocked session while preserving the previous UMK
 * in memory for re-encryption of existing credentials.
 */
export async function rotateZkVaultUmk(input: {
  uid: string;
  passphrase: string;
  envelope: unknown;
  kdfParams?: Partial<ZkKdfParams>;
}): Promise<{
  newEnvelope: ZkVaultEnvelope;
  newRecoveryCode: string;
  previousKeyId: string;
  newKeyId: string;
  session: ZkVaultSessionState;
}> {
  const uid = normalizeUid(input.uid);
  const env = validateZkVaultEnvelopeShape(input.envelope, uid);
  const oldUmk = await unwrapUmkWithSecret(
    {
      kdf: env.kdf,
      kdfParams: env.kdfParams,
      salt: env.salt,
      wrappedMasterKey: env.wrappedMasterKey,
      iv: env.iv,
      authTag: env.authTag,
    },
    input.passphrase,
    uid,
    env.version,
    env.keyId,
    'umk-wrap-passphrase'
  );
  const newUmk = crypto.randomBytes(32);
  const newRecoveryCode = generateRecoveryCode();
  const normalizedRecovery = normalizeRecoveryCode(newRecoveryCode);
  const newKeyId = computeZkKeyId(newUmk);
  const kdfParams = resolveConfiguredKdfParams(input.kdfParams || env.kdfParams);

  try {
    const [passWrap, recWrap] = await Promise.all([
      wrapUmkWithSecret(
        newUmk,
        input.passphrase,
        uid,
        ZK_VAULT_VERSION,
        newKeyId,
        'umk-wrap-passphrase',
        kdfParams
      ),
      wrapUmkWithSecret(
        newUmk,
        normalizedRecovery,
        uid,
        ZK_VAULT_VERSION,
        newKeyId,
        'umk-wrap-recovery',
        kdfParams
      ),
    ]);
    const checkPass = await unwrapUmkWithSecret(
      passWrap,
      input.passphrase,
      uid,
      ZK_VAULT_VERSION,
      newKeyId,
      'umk-wrap-passphrase'
    );
    const checkRec = await unwrapUmkWithSecret(
      recWrap,
      normalizedRecovery,
      uid,
      ZK_VAULT_VERSION,
      newKeyId,
      'umk-wrap-recovery'
    );
    try {
      if (!crypto.timingSafeEqual(checkPass, newUmk) || !crypto.timingSafeEqual(checkRec, newUmk)) {
        throw new Error('Verificación round-trip de rotación de UMK fallida.');
      }
    } finally {
      zeroizeBuffer(checkPass);
      zeroizeBuffer(checkRec);
    }

    // Store old UMK as previousKeyId in active session before swapping
    storeUnlockedSession(uid, env.keyId, oldUmk);
    const session = storeUnlockedSession(uid, newKeyId, newUmk);
    return {
      newEnvelope: {
        version: ZK_VAULT_VERSION,
        keyId: newKeyId,
        uid,
        kdf: passWrap.kdf,
        kdfParams: passWrap.kdfParams,
        salt: passWrap.salt,
        wrappedMasterKey: passWrap.wrappedMasterKey,
        iv: passWrap.iv,
        authTag: passWrap.authTag,
        recoveryEnvelope: recWrap,
      },
      newRecoveryCode,
      previousKeyId: env.keyId,
      newKeyId,
      session,
    };
  } finally {
    zeroizeBuffer(oldUmk);
    zeroizeBuffer(newUmk);
  }
}

export function resetZkVaultStateForTests(): void {
  for (const sess of unlockedSessions.values()) {
    zeroizeBuffer(sess.umk);
    for (const prev of sess.previousUmks.values()) zeroizeBuffer(prev);
    sess.previousUmks.clear();
  }
  unlockedSessions.clear();
  for (const p of pendingCreations.values()) {
    zeroizeBuffer(p.umk);
    zeroizeBuffer(p.recoveryCodeHash);
  }
  pendingCreations.clear();
  failedUnlockAttempts.clear();
}

export function safeTimingCompareText(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}
