import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';

import os from 'node:os';

export interface SigningKeyConfig {
  key: string;
  source: 'env' | 'ephemeral_test' | 'local_file' | 'ephemeral_fallback';
  sharedAcrossInstances: boolean;
  keyFingerprint: string;
  warning?: string;
}

export interface SigningKeyStatus {
  source: SigningKeyConfig['source'];
  sharedAcrossInstances: boolean;
  configuredViaEnv: boolean;
  keyFingerprint: string;
  warning?: string;
}

function computeKeyFingerprint(key: string): string {
  return crypto
    .createHash('sha256')
    .update(`minato-signing-key-fp:${key}`, 'utf-8')
    .digest('hex')
    .slice(0, 16);
}

function resolveDefaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const envDir = env.MINATO_DATA_DIR?.trim();
  if (envDir) return path.resolve(envDir);
  const home = os.homedir();
  return home && home !== '/' && fs.existsSync(home)
    ? path.join(home, '.minato')
    : '/tmp';
}

export function resolveSigningKeyConfig(
  env: NodeJS.ProcessEnv = process.env,
  options?: { dataDir?: string }
): SigningKeyConfig {
  const fromEnv = env.MINATO_API_SECRET?.trim();
  if (fromEnv) {
    if (fromEnv.length < 32) {
      throw new Error(
        'MINATO_API_SECRET inválido: debe tener al menos 32 caracteres aleatorios (valor no registrado por seguridad).'
      );
    }
    return {
      key: fromEnv,
      source: 'env',
      sharedAcrossInstances: true,
      keyFingerprint: computeKeyFingerprint(fromEnv),
    };
  }

  const isCloudRun = Boolean(env.K_SERVICE?.trim());
  if (env.MINATO_REQUIRE_SHARED_SIGNING_KEY === 'true') {
    throw new Error(
      'MINATO_REQUIRE_SHARED_SIGNING_KEY=true requiere definir MINATO_API_SECRET (>= 32 caracteres) desde Secret Manager o variables de entorno.'
    );
  }

  if ((env.NODE_ENV === 'test' || env.VITEST) && !options?.dataDir) {
    const ephemeral = crypto.randomBytes(32).toString('hex');
    return {
      key: ephemeral,
      source: 'ephemeral_test',
      sharedAcrossInstances: false,
      keyFingerprint: computeKeyFingerprint(ephemeral),
    };
  }

  const baseDir = options?.dataDir ? path.resolve(options.dataDir) : resolveDefaultDataDir(env);
  const keyFile = path.join(baseDir, '.minato-signing-key');
  const multiInstanceWarning = isCloudRun
    ? 'Cloud Run detectado sin MINATO_API_SECRET: los tokens locales no serán compartidos entre múltiples instancias. Configura MINATO_API_SECRET (>= 32 caracteres) en Secret Manager.'
    : undefined;

  try {
    if (fs.existsSync(keyFile)) {
      const existing = fs.readFileSync(keyFile, 'utf-8').trim();
      if (existing.length >= 32) {
        return {
          key: existing,
          source: 'local_file',
          sharedAcrossInstances: false,
          keyFingerprint: computeKeyFingerprint(existing),
          ...(multiInstanceWarning ? { warning: multiInstanceWarning } : {}),
        };
      }
    }
    fs.mkdirSync(baseDir, { recursive: true });
    const generated = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(keyFile, generated, { encoding: 'utf-8', mode: 0o600 });
    return {
      key: generated,
      source: 'local_file',
      sharedAcrossInstances: false,
      keyFingerprint: computeKeyFingerprint(generated),
      ...(multiInstanceWarning ? { warning: multiInstanceWarning } : {}),
    };
  } catch {
    const fallback = crypto.randomBytes(32).toString('hex');
    return {
      key: fallback,
      source: 'ephemeral_fallback',
      sharedAcrossInstances: false,
      keyFingerprint: computeKeyFingerprint(fallback),
      warning:
        multiInstanceWarning ||
        'No se pudo persistir .minato-signing-key en disco; se usa clave efímera para esta instancia.',
    };
  }
}

const SIGNING_KEY_CONFIG = resolveSigningKeyConfig();
const SIGNING_KEY = SIGNING_KEY_CONFIG.key;

if (SIGNING_KEY_CONFIG.warning && process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
  console.warn(`[MINATO Security] ${SIGNING_KEY_CONFIG.warning}`);
}

export function getSigningKeyStatus(): SigningKeyStatus {
  return {
    source: SIGNING_KEY_CONFIG.source,
    sharedAcrossInstances: SIGNING_KEY_CONFIG.sharedAcrossInstances,
    configuredViaEnv: SIGNING_KEY_CONFIG.source === 'env',
    keyFingerprint: SIGNING_KEY_CONFIG.keyFingerprint,
    ...(SIGNING_KEY_CONFIG.warning ? { warning: SIGNING_KEY_CONFIG.warning } : {}),
  };
}

/**
 * Pure HMAC-SHA256 signer/verifier factory used for isolated cross-instance verification tests
 * without leaking or overriding the process-wide signing key.
 */
export function createScopedTokenSigner(rawKey: string) {
  if (!rawKey || rawKey.trim().length < 32) {
    throw new Error('La clave de firma debe tener al menos 32 caracteres.');
  }
  const key = rawKey.trim();
  return {
    keyFingerprint: computeKeyFingerprint(key),
    sign(payload: SignedTokenPayload): string {
      const body = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
      const sig = crypto.createHmac('sha256', key).update(body).digest('base64url');
      return `${body}.${sig}`;
    },
    verify(token: string): { payload: SignedTokenPayload | null; reason?: 'expired' | 'invalid' } {
      if (!token || typeof token !== 'string') return { payload: null, reason: 'invalid' };
      const dot = token.indexOf('.');
      if (dot <= 0) return { payload: null, reason: 'invalid' };
      const body = token.slice(0, dot);
      const sig = token.slice(dot + 1);
      if (!body || !sig) return { payload: null, reason: 'invalid' };
      const expected = crypto.createHmac('sha256', key).update(body).digest('base64url');
      if (!timingSafeEqualStr(sig, expected)) return { payload: null, reason: 'invalid' };
      try {
        const parsed = JSON.parse(
          Buffer.from(body, 'base64url').toString('utf-8')
        ) as SignedTokenPayload;
        if (!parsed || typeof parsed !== 'object' || typeof parsed.exp !== 'number') {
          return { payload: null, reason: 'invalid' };
        }
        if (Date.now() > parsed.exp) {
          return { payload: parsed, reason: 'expired' };
        }
        return { payload: parsed };
      } catch {
        return { payload: null, reason: 'invalid' };
      }
    },
  };
}

export function resolveTrustProxyConfig(
  env: NodeJS.ProcessEnv = process.env
): boolean | number | string {
  const explicit = env.MINATO_TRUST_PROXY?.trim();
  if (explicit) {
    const lower = explicit.toLowerCase();
    if (lower === 'false' || lower === '0' || lower === 'off') return false;
    if (lower === 'true') return 1; // Safe single-hop default rather than wildcard trust
    if (/^\d+$/.test(explicit)) {
      const hops = Math.max(0, Math.min(5, Number(explicit)));
      return hops === 0 ? false : hops;
    }
    return explicit;
  }
  if (env.K_SERVICE?.trim()) {
    return 1; // Google Cloud Run / managed preview single frontend proxy hop
  }
  return 'loopback'; // Direct local runs trust only 127.0.0.1 / ::1 proxies
}

export function buildCspDirectives(options: {
  isProduction: boolean;
  previewOriginEnv?: string;
  allowUnsafeEval?: boolean;
}): Record<string, string[]> {
  const frameSrcList = ["'self'", 'https://*.firebaseapp.com'];
  if (options.previewOriginEnv?.trim()) {
    frameSrcList.push(options.previewOriginEnv.trim());
  }
  const scriptSrc = ["'self'", 'https://apis.google.com'];
  if (!options.isProduction) {
    // Vite dev middleware injects module transform preamble and dev error helpers
    scriptSrc.push("'unsafe-inline'", "'unsafe-eval'");
  } else if (options.allowUnsafeEval) {
    scriptSrc.push("'unsafe-eval'");
  }
  return {
    defaultSrc: ["'self'"],
    scriptSrc,
    styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
    fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'],
    imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
    connectSrc: [
      "'self'",
      'https://*.googleapis.com',
      'https://*.firebaseio.com',
      'https://identitytoolkit.googleapis.com',
      'https://securetoken.googleapis.com',
    ],
    frameSrc: frameSrcList,
    objectSrc: ["'none'"],
    baseUri: ["'self'"],
    formAction: ["'self'"],
  };
}

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const APPROVAL_TTL_MS = 10 * 60 * 1000;
const BOOT_CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const PREVIEW_TTL_MS = 2 * 60 * 60 * 1000;

export const SESSION_COOKIE_NAME = 'minato_session';
export const CSRF_COOKIE_NAME = 'minato_csrf';
export const BOOT_COOKIE_NAME = 'minato_boot';

export type SessionRole = 'workspace' | 'admin';

export type ApprovalScope =
  | 'agent_preview'
  | 'agent_apply'
  | 'agent_propose_batch'
  | 'agent_apply_all'
  | 'agent_autonomous'
  | 'agent_command'
  | 'agent_tests'
  | 'workspace_file_create'
  | 'workspace_file_save'
  | 'workspace_folder_create'
  | 'workspace_rename'
  | 'workspace_delete'
  | 'live_studio_exec'
  | 'backup_restore'
  | 'media_save_to_project'
  | 'repo_import'
  | 'intelligence_repair'
  | 'intelligence_rollback'
  | 'db_migration_apply'
  | 'engineering_workflow_exec'
  | 'engineering_repair_patch'
  | 'engineering_migration'
  | 'engineering_worktree_merge'
  | 'engineering_learning_promote'
  | 'mcp_tool_exec';

export interface FirebaseIdentity {
  uid: string;
  email?: string;
  emailVerified: boolean;
  name?: string;
}

interface SignedTokenPayload {
  kind: 'session' | 'approval' | 'boot' | 'preview';
  sid?: string;
  uid?: string;
  email?: string;
  emailVerified?: boolean;
  role?: SessionRole;
  csrf?: string;
  scope?: ApprovalScope;
  digest?: string;
  projectHash?: string;
  projectPath?: string;
  ownerUid?: string;
  bridgeNonce?: string;
  bid?: string;
  nonce: string;
  exp: number;
}

export interface SessionRecord {
  sid: string;
  uid?: string;
  email?: string;
  emailVerified?: boolean;
  role: SessionRole;
  csrfToken: string;
  exp: number;
  createdAt: number;
}

export interface IssuedSession {
  token: string;
  csrfToken: string;
  expiresAt: number;
  sid: string;
  role: SessionRole;
  uid?: string;
  email?: string;
  emailVerified?: boolean;
}

export interface IssuedPreviewToken {
  previewToken: string;
  bridgeNonce: string;
  expiresAt: number;
  projectHash: string;
}

export interface SessionRevocationStatus {
  backend: 'file' | 'memory' | 'custom';
  scope: 'shared_filesystem' | 'local_only' | 'unavailable';
  available: boolean;
  entryCount: number;
  lastError?: string;
  cloudRunWarning?: string;
}

export interface SessionRevocationStore {
  isRevoked(sidHash: string, nowMs: number): boolean;
  revoke(sidHash: string, expiresAtMs: number, nowMs: number): void;
  cleanup?(nowMs: number): void;
  getStatus(): SessionRevocationStatus;
}

const MAX_REVOKED_ENTRIES = 10_000;

function hashSessionId(sid: string): string {
  return crypto.createHash('sha256').update(`minato-revoked-sid:${sid}`, 'utf-8').digest('hex');
}

export function createMemoryRevocationStore(): SessionRevocationStore {
  const entries = new Map<string, number>();
  const cleanup = (nowMs = Date.now()) => {
    for (const [k, exp] of entries.entries()) {
      if (exp < nowMs) entries.delete(k);
    }
  };
  return {
    isRevoked(sidHash, nowMs) {
      const exp = entries.get(sidHash);
      if (exp === undefined) return false;
      if (exp < nowMs) {
        entries.delete(sidHash);
        return false;
      }
      return true;
    },
    revoke(sidHash, expiresAtMs, nowMs) {
      if (entries.size >= MAX_REVOKED_ENTRIES) cleanup(nowMs);
      entries.set(sidHash, expiresAtMs);
    },
    cleanup,
    getStatus() {
      return {
        backend: 'memory',
        scope: 'local_only',
        available: true,
        entryCount: entries.size,
      };
    },
  };
}

/**
 * Atomic, cross-process persistent revocation store storing ONLY SHA-256 hashed session IDs
 * and expiry timestamps. Reloads automatically when another process updates the file.
 * Fails closed (throws on read/parse error) so revoked tokens are never silently accepted.
 */
export function createFileRevocationStore(filePath: string): SessionRevocationStore {
  const resolved = path.resolve(filePath);
  let cache = new Map<string, number>();
  let lastMtimeMs = -1;
  let lastSize = -1;
  let lastError: string | undefined;

  const isCloudRun = Boolean(process.env.K_SERVICE?.trim());
  const cloudRunWarning = isCloudRun
    ? 'El almacén de revocación en archivo local solo es compartido entre procesos que comparten volumen; para Cloud Run multiinstancia sin volumen compartido se requiere almacenamiento externo (ej. Memorystore Redis o colección dedicada de Firestore con reglas aprobadas).'
    : undefined;

  const prune = (map: Map<string, number>, nowMs: number) => {
    for (const [k, exp] of map.entries()) {
      if (typeof exp !== 'number' || exp < nowMs) map.delete(k);
    }
    if (map.size > MAX_REVOKED_ENTRIES) {
      const sorted = Array.from(map.entries()).sort((a, b) => a[1] - b[1]);
      for (const [k] of sorted.slice(0, map.size - MAX_REVOKED_ENTRIES)) {
        map.delete(k);
      }
    }
  };

  const syncFromDisk = (nowMs: number): void => {
    if (!fs.existsSync(resolved)) {
      cache = new Map();
      lastMtimeMs = 0;
      lastSize = 0;
      lastError = undefined;
      return;
    }
    try {
      const st = fs.statSync(resolved);
      if (st.mtimeMs === lastMtimeMs && st.size === lastSize && !lastError) {
        return;
      }
      const raw = fs.readFileSync(resolved, 'utf-8');
      const parsed = JSON.parse(raw) as { version?: number; entries?: Record<string, number> };
      if (!parsed || typeof parsed !== 'object' || !parsed.entries || typeof parsed.entries !== 'object') {
        throw new Error('Formato inválido en el almacén de revocación de sesiones.');
      }
      const next = new Map<string, number>();
      for (const [k, v] of Object.entries(parsed.entries)) {
        if (typeof v === 'number' && v >= nowMs) {
          next.set(k, v);
        }
      }
      cache = next;
      lastMtimeMs = st.mtimeMs;
      lastSize = st.size;
      lastError = undefined;
    } catch (err: unknown) {
      lastError = err instanceof Error ? err.message : String(err);
      throw new Error('Almacén de revocación de sesiones no disponible o corrupto.');
    }
  };

  const persistToDisk = (nowMs: number): void => {
    prune(cache, nowMs);
    const dir = path.dirname(resolved);
    fs.mkdirSync(dir, { recursive: true });
    const obj: Record<string, number> = {};
    for (const [k, v] of cache.entries()) {
      obj[k] = v;
    }
    const tmpFile = `${resolved}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    const payload = JSON.stringify({ version: 1, updatedAt: new Date(nowMs).toISOString(), entries: obj });
    fs.writeFileSync(tmpFile, payload, { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(tmpFile, resolved);
    const st = fs.statSync(resolved);
    lastMtimeMs = st.mtimeMs;
    lastSize = st.size;
    lastError = undefined;
  };

  return {
    isRevoked(sidHash, nowMs) {
      syncFromDisk(nowMs);
      const exp = cache.get(sidHash);
      if (exp === undefined) return false;
      if (exp < nowMs) {
        cache.delete(sidHash);
        return false;
      }
      return true;
    },
    revoke(sidHash, expiresAtMs, nowMs) {
      try {
        syncFromDisk(nowMs);
      } catch {
        // Still attempt atomic overwrite of corrupted file only if unreadable JSON? No — fail-closed.
        throw new Error('No se pudo sincronizar el almacén de revocación de sesiones.');
      }
      cache.set(sidHash, expiresAtMs);
      persistToDisk(nowMs);
    },
    cleanup(nowMs = Date.now()) {
      syncFromDisk(nowMs);
      const before = cache.size;
      prune(cache, nowMs);
      if (cache.size !== before) {
        persistToDisk(nowMs);
      }
    },
    getStatus() {
      return {
        backend: 'file',
        scope: lastError ? 'unavailable' : 'shared_filesystem',
        available: !lastError,
        entryCount: cache.size,
        ...(lastError ? { lastError } : {}),
        ...(cloudRunWarning ? { cloudRunWarning } : {}),
      };
    },
  };
}

function createDefaultRevocationStore(): SessionRevocationStore {
  const isTest = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
  if (isTest && !process.env.MINATO_DATA_DIR?.trim()) {
    return createMemoryRevocationStore();
  }
  const baseDir = resolveDefaultDataDir();
  return createFileRevocationStore(path.join(baseDir, 'revoked-sessions.json'));
}

let revocationStore: SessionRevocationStore = createDefaultRevocationStore();

export function setSessionRevocationStoreForTests(store: SessionRevocationStore | null): void {
  revocationStore = store || createDefaultRevocationStore();
}

export function getSessionRevocationStatus(): SessionRevocationStatus {
  return revocationStore.getStatus();
}

const activeSessions = new Map<string, SessionRecord>();
const revokedSessions = new Map<string, number>();
const consumedApprovals = new Map<string, number>();
const issuedBootChallenges = new Map<string, { exp: number; consumed: boolean }>();

function cleanupCaches(now = Date.now()) {
  if (consumedApprovals.size >= 200) {
    for (const [nonce, exp] of consumedApprovals.entries()) {
      if (exp < now) consumedApprovals.delete(nonce);
    }
  }
  if (issuedBootChallenges.size >= 200) {
    for (const [bid, rec] of issuedBootChallenges.entries()) {
      if (rec.exp < now || rec.consumed) issuedBootChallenges.delete(bid);
    }
  }
  if (revokedSessions.size >= 200) {
    for (const [sid, exp] of revokedSessions.entries()) {
      if (exp < now) revokedSessions.delete(sid);
    }
  }
  if (activeSessions.size >= 500) {
    for (const [sid, rec] of activeSessions.entries()) {
      if (rec.exp < now) activeSessions.delete(sid);
    }
  }
  try {
    revocationStore.cleanup?.(now);
  } catch {
    // Cleanup error surfaces fail-closed during inspectSessionToken()
  }
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf-8');
  const bufB = Buffer.from(b, 'utf-8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function signPayload(payload: SignedTokenPayload): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', SIGNING_KEY)
    .update(body)
    .digest('base64url');
  return `${body}.${sig}`;
}

function verifySignedTokenDetailed(
  token: string
): { payload: SignedTokenPayload | null; reason?: 'expired' | 'invalid' } {
  if (!token || typeof token !== 'string') return { payload: null, reason: 'invalid' };
  const dot = token.indexOf('.');
  if (dot <= 0) return { payload: null, reason: 'invalid' };
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!body || !sig) return { payload: null, reason: 'invalid' };

  const expected = crypto
    .createHmac('sha256', SIGNING_KEY)
    .update(body)
    .digest('base64url');

  if (!timingSafeEqualStr(sig, expected)) return { payload: null, reason: 'invalid' };

  try {
    const parsed = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf-8')
    ) as SignedTokenPayload;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.exp !== 'number') {
      return { payload: null, reason: 'invalid' };
    }
    if (Date.now() > parsed.exp) {
      return { payload: parsed, reason: 'expired' };
    }
    return { payload: parsed };
  } catch {
    return { payload: null, reason: 'invalid' };
  }
}

function verifySignedToken(token: string): SignedTokenPayload | null {
  const { payload, reason } = verifySignedTokenDetailed(token);
  if (reason) return null;
  return payload;
}

export function hashPayload(value: unknown): string {
  return crypto
    .createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex');
}

export function parseCookies(req: Request): Record<string, string> {
  const header = String(req.headers.cookie || '');
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

export function isHttpsRequest(req: Request): boolean {
  if (req.secure) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return proto === 'https';
}

export function formatSessionCookieHeader(
  name: string,
  value: string,
  req: Request,
  options: { httpOnly: boolean; maxAgeSec: number }
): string {
  const https = isHttpsRequest(req);
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(options.maxAgeSec))}`,
  ];
  if (options.httpOnly) parts.push('HttpOnly');
  if (https) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  return parts.join('; ');
}

export function issueBootChallenge(): {
  challengeToken: string;
  bootCookieToken: string;
  expiresAt: number;
} {
  cleanupCaches();
  const bid = crypto.randomUUID();
  const expiresAt = Date.now() + BOOT_CHALLENGE_TTL_MS;
  issuedBootChallenges.set(bid, { exp: expiresAt, consumed: false });

  const challengeToken = signPayload({
    kind: 'boot',
    bid,
    scope: undefined,
    nonce: crypto.randomBytes(12).toString('hex'),
    exp: expiresAt,
  });
  const bootCookieToken = signPayload({
    kind: 'boot',
    bid,
    digest: hashPayload(challengeToken),
    nonce: crypto.randomBytes(12).toString('hex'),
    exp: expiresAt,
  });
  return { challengeToken, bootCookieToken, expiresAt };
}

export function verifyAndConsumeBootChallenge(
  challengeToken: string,
  bootCookieToken: string
): boolean {
  const parsedChallenge = verifySignedToken(challengeToken);
  const parsedCookie = verifySignedToken(bootCookieToken);
  if (!parsedChallenge || parsedChallenge.kind !== 'boot' || !parsedChallenge.bid) {
    return false;
  }
  if (!parsedCookie || parsedCookie.kind !== 'boot' || !parsedCookie.bid) {
    return false;
  }
  if (!timingSafeEqualStr(parsedChallenge.bid, parsedCookie.bid)) {
    return false;
  }
  if (
    !parsedCookie.digest ||
    !timingSafeEqualStr(parsedCookie.digest, hashPayload(challengeToken))
  ) {
    return false;
  }
  const record = issuedBootChallenges.get(parsedChallenge.bid);
  if (!record || record.consumed || record.exp < Date.now()) {
    return false;
  }
  record.consumed = true;
  return true;
}

export function issueSessionToken(
  role: SessionRole = 'workspace',
  identity?: Partial<FirebaseIdentity>
): IssuedSession {
  cleanupCaches();
  const sid = crypto.randomUUID();
  const csrfToken = crypto.randomBytes(24).toString('base64url');
  const expiresAt = Date.now() + SESSION_TTL_MS;
  const cleanUid =
    typeof identity?.uid === 'string' && identity.uid.trim()
      ? identity.uid.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 128)
      : undefined;
  const cleanEmail =
    typeof identity?.email === 'string' && identity.email.trim()
      ? identity.email.trim().slice(0, 254)
      : undefined;
  const emailVerified =
    identity?.emailVerified !== undefined ? Boolean(identity.emailVerified) : undefined;

  const record: SessionRecord = {
    sid,
    ...(cleanUid ? { uid: cleanUid } : {}),
    ...(cleanEmail ? { email: cleanEmail } : {}),
    ...(emailVerified !== undefined ? { emailVerified } : {}),
    role,
    csrfToken,
    exp: expiresAt,
    createdAt: Date.now(),
  };
  activeSessions.set(sid, record);

  const token = signPayload({
    kind: 'session',
    sid,
    ...(cleanUid ? { uid: cleanUid } : {}),
    ...(cleanEmail ? { email: cleanEmail } : {}),
    ...(emailVerified !== undefined ? { emailVerified } : {}),
    role,
    csrf: csrfToken,
    nonce: crypto.randomBytes(12).toString('hex'),
    exp: expiresAt,
  });

  return {
    token,
    csrfToken,
    expiresAt,
    sid,
    role,
    ...(cleanUid ? { uid: cleanUid } : {}),
    ...(cleanEmail ? { email: cleanEmail } : {}),
    ...(emailVerified !== undefined ? { emailVerified } : {}),
  };
}

export function inspectSessionToken(token: string): SessionRecord | null {
  const staticSecret = process.env.MINATO_API_TOKEN?.trim();
  if (staticSecret && staticSecret.length >= 16 && token) {
    if (timingSafeEqualStr(token, staticSecret)) {
      return {
        sid: 'static-api-token',
        role: 'admin',
        csrfToken: hashPayload(`csrf:${staticSecret}`).slice(0, 32),
        exp: Date.now() + SESSION_TTL_MS,
        createdAt: Date.now(),
      };
    }
  }
  const parsed = verifySignedToken(token);
  if (!parsed || parsed.kind !== 'session' || !parsed.sid) return null;
  const now = Date.now();
  if (revokedSessions.has(parsed.sid)) return null;
  try {
    if (revocationStore.isRevoked(hashSessionId(parsed.sid), now)) {
      revokedSessions.set(parsed.sid, parsed.exp);
      activeSessions.delete(parsed.sid);
      return null;
    }
  } catch {
    // Fail-closed: if the revocation store is unavailable or corrupted, do NOT accept the session.
    return null;
  }

  const existing = activeSessions.get(parsed.sid);
  if (existing) {
    if (existing.exp < now) {
      activeSessions.delete(parsed.sid);
      return null;
    }
    return existing;
  }
  return {
    sid: parsed.sid,
    ...(parsed.uid ? { uid: parsed.uid } : {}),
    ...(parsed.email ? { email: parsed.email } : {}),
    ...(parsed.emailVerified !== undefined
      ? { emailVerified: parsed.emailVerified }
      : {}),
    role: parsed.role || 'workspace',
    csrfToken: parsed.csrf || '',
    exp: parsed.exp,
    createdAt: parsed.exp - SESSION_TTL_MS,
  };
}

export function verifySessionToken(token: string): boolean {
  return Boolean(inspectSessionToken(token));
}

// --- Zero-IAM RS256 Firebase ID Token Verification ---
const FIREBASE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

let cachedFirebaseCerts: { certs: Record<string, string>; expiresAt: number } | null = null;
let cachedFirebaseProjectId: string | null = null;
type FirebaseVerifierFn = (idToken: string) => Promise<FirebaseIdentity>;
let testFirebaseVerifier: FirebaseVerifierFn | null = null;

export function setFirebaseIdTokenVerifierForTests(
  fn: FirebaseVerifierFn | null
): void {
  testFirebaseVerifier = fn;
}

export function resolveFirebaseProjectId(): string {
  const fromEnv = process.env.FIREBASE_PROJECT_ID?.trim();
  if (fromEnv) return fromEnv;
  if (cachedFirebaseProjectId) return cachedFirebaseProjectId;
  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as {
        projectId?: string;
      };
      if (parsed.projectId?.trim()) {
        cachedFirebaseProjectId = parsed.projectId.trim();
        return cachedFirebaseProjectId;
      }
    }
  } catch {
    // fallback below
  }
  return 'gentle-scout-bc43l';
}

async function fetchFirebasePublicCerts(): Promise<Record<string, string>> {
  const now = Date.now();
  if (cachedFirebaseCerts && cachedFirebaseCerts.expiresAt > now) {
    return cachedFirebaseCerts.certs;
  }
  const res = await fetch(FIREBASE_CERTS_URL, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    throw new Error(`No se pudieron obtener certificados públicos de Firebase (${res.status}).`);
  }
  const certs = (await res.json()) as Record<string, string>;
  const cc = res.headers.get('cache-control') || '';
  const maxAgeMatch = cc.match(/max-age=(\d+)/i);
  const maxAgeSec = maxAgeMatch ? Math.max(60, Math.min(86_400, Number(maxAgeMatch[1]))) : 3600;
  cachedFirebaseCerts = {
    certs,
    expiresAt: now + maxAgeSec * 1000,
  };
  return certs;
}

export async function verifyFirebaseIdToken(
  idToken: string,
  expectedProjectId?: string
): Promise<FirebaseIdentity> {
  if (testFirebaseVerifier) {
    return testFirebaseVerifier(idToken);
  }
  const cleanToken = String(idToken || '').trim();
  const segments = cleanToken.split('.');
  if (segments.length !== 3) {
    throw new Error('Firebase ID Token con formato JWT inválido.');
  }
  const [headerB64, payloadB64, sigB64] = segments;
  let header: { alg?: string; kid?: string };
  let payload: {
    aud?: string;
    iss?: string;
    sub?: string;
    exp?: number;
    iat?: number;
    auth_time?: number;
    email?: string;
    email_verified?: boolean;
    name?: string;
  };
  try {
    header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf-8'));
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf-8'));
  } catch {
    throw new Error('No se pudo decodificar el Firebase ID Token.');
  }

  if (header.alg !== 'RS256' || !header.kid) {
    throw new Error('Algoritmo o kid inválido en Firebase ID Token.');
  }

  const projectId = (expectedProjectId || resolveFirebaseProjectId()).trim();
  const nowSec = Math.floor(Date.now() / 1000);
  if (payload.aud !== projectId) {
    throw new Error('Audiencia (aud) del Firebase ID Token no coincide con el proyecto.');
  }
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
    throw new Error('Emisor (iss) del Firebase ID Token inválido.');
  }
  if (typeof payload.sub !== 'string' || !payload.sub.trim() || payload.sub.length > 128) {
    throw new Error('Sujeto (sub) del Firebase ID Token inválido.');
  }
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    throw new Error('El Firebase ID Token ha expirado.');
  }
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 300) {
    throw new Error('Timestamp iat del Firebase ID Token inválido.');
  }
  if (typeof payload.auth_time !== 'number' || payload.auth_time > nowSec + 300) {
    throw new Error('Timestamp auth_time del Firebase ID Token inválido.');
  }
  if (payload.email_verified !== true) {
    throw new Error('La cuenta de Google debe tener correo verificado.');
  }

  const certs = await fetchFirebasePublicCerts();
  const certPem = certs[header.kid];
  if (!certPem) {
    // Force cache refresh once in case of key rotation
    cachedFirebaseCerts = null;
    const refreshed = await fetchFirebasePublicCerts();
    if (!refreshed[header.kid]) {
      throw new Error('Certificado público para kid del Firebase ID Token no encontrado.');
    }
    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${headerB64}.${payloadB64}`);
    if (!verifier.verify(refreshed[header.kid], Buffer.from(sigB64, 'base64url'))) {
      throw new Error('Firma criptográfica del Firebase ID Token inválida.');
    }
  } else {
    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${headerB64}.${payloadB64}`);
    if (!verifier.verify(certPem, Buffer.from(sigB64, 'base64url'))) {
      throw new Error('Firma criptográfica del Firebase ID Token inválida.');
    }
  }

  const safeUid = payload.sub.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 128);
  if (!safeUid) {
    throw new Error('UID del Firebase ID Token inválido.');
  }
  return {
    uid: safeUid,
    email: typeof payload.email === 'string' ? payload.email.slice(0, 254) : undefined,
    emailVerified: Boolean(payload.email_verified),
    name: typeof payload.name === 'string' ? payload.name.slice(0, 120) : undefined,
  };
}

export function revokeSessionToken(token: string): void {
  const parsed = verifySignedToken(token);
  if (parsed && parsed.kind === 'session' && parsed.sid) {
    activeSessions.delete(parsed.sid);
    revokedSessions.set(parsed.sid, parsed.exp);
    try {
      revocationStore.revoke(hashSessionId(parsed.sid), parsed.exp, Date.now());
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[MINATO Security] Error persistiendo revocación de sesión: ${msg}`);
    }
  }
}

export function verifyAdminCredential(secret: string): boolean {
  const clean = String(secret || '').trim();
  if (!clean) return false;
  const configuredAdmin = process.env.MINATO_ADMIN_SECRET?.trim();
  const configuredToken = process.env.MINATO_API_TOKEN?.trim();
  if (configuredAdmin && configuredAdmin.length >= 12) {
    if (timingSafeEqualStr(clean, configuredAdmin)) return true;
  }
  if (configuredToken && configuredToken.length >= 16) {
    if (timingSafeEqualStr(clean, configuredToken)) return true;
  }
  return false;
}

export function issuePreviewToken(
  projectPath: string,
  sid = 'session',
  ttlOrOptions: number | { ttlMs?: number; ownerUid?: string } = PREVIEW_TTL_MS
): IssuedPreviewToken {
  const ttlMs =
    typeof ttlOrOptions === 'number'
      ? ttlOrOptions
      : ttlOrOptions?.ttlMs ?? PREVIEW_TTL_MS;
  const ownerUid =
    typeof ttlOrOptions === 'object' && ttlOrOptions?.ownerUid
      ? ttlOrOptions.ownerUid
      : undefined;
  const projectHash = hashPayload(projectPath);
  const bridgeNonce = crypto.randomBytes(16).toString('base64url');
  const expiresAt = Date.now() + ttlMs;
  const previewToken = signPayload({
    kind: 'preview',
    projectHash,
    projectPath,
    ...(ownerUid ? { ownerUid } : {}),
    bridgeNonce,
    sid,
    nonce: crypto.randomBytes(12).toString('hex'),
    exp: expiresAt,
  });
  return { previewToken, bridgeNonce, expiresAt, projectHash };
}

export function verifyPreviewToken(
  token: string,
  expectedProjectPath?: string
): {
  valid: boolean;
  reason?: 'expired' | 'invalid' | 'project_mismatch';
  projectHash?: string;
  projectPath?: string;
  ownerUid?: string;
  bridgeNonce?: string;
  sid?: string;
} {
  const detailed = verifySignedTokenDetailed(token);
  if (detailed.reason === 'expired' && detailed.payload?.kind === 'preview') {
    return {
      valid: false,
      reason: 'expired',
      projectPath: detailed.payload.projectPath,
      ownerUid: detailed.payload.ownerUid,
    };
  }
  const parsed = detailed.reason ? null : detailed.payload;
  if (
    !parsed ||
    parsed.kind !== 'preview' ||
    !parsed.projectHash ||
    !parsed.bridgeNonce
  ) {
    return { valid: false, reason: 'invalid' };
  }
  if (expectedProjectPath) {
    const expectedHash = hashPayload(expectedProjectPath);
    if (!timingSafeEqualStr(parsed.projectHash, expectedHash)) {
      return { valid: false, reason: 'project_mismatch' };
    }
  }
  return {
    valid: true,
    projectHash: parsed.projectHash,
    projectPath: parsed.projectPath,
    ownerUid: parsed.ownerUid,
    bridgeNonce: parsed.bridgeNonce,
    sid: parsed.sid,
  };
}

export function issueApprovalToken(
  scope: ApprovalScope,
  digest: string,
  ttlMs = APPROVAL_TTL_MS
): string {
  return signPayload({
    kind: 'approval',
    scope,
    digest,
    nonce: crypto.randomBytes(16).toString('hex'),
    exp: Date.now() + ttlMs,
  });
}

export function verifyApprovalToken(
  token: string,
  expectedScope: ApprovalScope,
  expectedDigest: string,
  options?: { consume?: boolean }
): boolean {
  const parsed = verifySignedToken(token);
  if (!parsed || parsed.kind !== 'approval') return false;
  if (parsed.scope !== expectedScope) return false;
  if (parsed.digest !== expectedDigest) return false;
  if (consumedApprovals.has(parsed.nonce)) return false;

  if (options?.consume !== false) {
    cleanupCaches();
    consumedApprovals.set(parsed.nonce, parsed.exp);
  }
  return true;
}

export function extractValidatedHost(rawHeader: string | string[] | undefined): string | null {
  if (!rawHeader || Array.isArray(rawHeader)) {
    return null;
  }
  const clean = rawHeader.split(',')[0].trim().toLowerCase();
  if (!clean || clean.length > 255) return null;
  if (/\s|@|\\|\/|\r|\n/.test(clean)) return null;
  // Valid host[:port] syntax (hostname, IPv4, or bracketed IPv6)
  if (!/^(\[[a-f0-9:]+\]|[a-z0-9.-]+)(:\d{1,5})?$/.test(clean)) {
    return null;
  }
  return clean;
}

function getHostnameWithoutPort(hostWithPort: string): string {
  if (hostWithPort.startsWith('[')) {
    const end = hostWithPort.indexOf(']');
    return end > 0 ? hostWithPort.slice(0, end + 1) : hostWithPort;
  }
  const colon = hostWithPort.lastIndexOf(':');
  return colon > 0 ? hostWithPort.slice(0, colon) : hostWithPort;
}

export function isAllowedHostHeader(hostHeader: string | string[] | undefined): boolean {
  const host = extractValidatedHost(hostHeader);
  if (!host) return false;
  const hostname = getHostnameWithoutPort(host);

  const explicitList = String(process.env.MINATO_ALLOWED_HOSTS || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);

  if (explicitList.length > 0) {
    return explicitList.some((allowed) => host === allowed || hostname === allowed);
  }

  if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]') {
    return true;
  }

  const appUrl = process.env.APP_URL?.trim();
  if (appUrl) {
    try {
      const appHost = new URL(appUrl).host.toLowerCase();
      const appHostname = new URL(appUrl).hostname.toLowerCase();
      if (host === appHost || hostname === appHostname) return true;
    } catch {
      // ignore invalid APP_URL
    }
  }

  if (process.env.MINATO_STRICT_LOCAL_HOST === 'true') {
    return false;
  }

  // Allow managed preview proxy domains (AI Studio / Cloud Run / Firebase)
  if (
    hostname.endsWith('.run.app') ||
    hostname.endsWith('.usercontent.goog') ||
    hostname.endsWith('.web.app') ||
    hostname.endsWith('.firebaseapp.com')
  ) {
    return true;
  }

  return false;
}

export function createHostAllowlistGuard() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const targetHost = req.headers['x-forwarded-host'] || req.headers.host;
    if (!isAllowedHostHeader(targetHost)) {
      res.status(403).json({
        error: 'Encabezado Host no autorizado.',
      });
      return;
    }
    next();
  };
}

export function isSameOriginBrowserRequest(req: Request): boolean {
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (secFetchSite === 'cross-site') {
    return false;
  }

  const requestHost = extractValidatedHost(
    req.headers['x-forwarded-host'] || req.headers.host
  );
  if (!requestHost) return false;

  const origin = String(req.headers.origin || '').trim();
  if (origin) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      return originHost === requestHost;
    } catch {
      return false;
    }
  }

  const referer = String(req.headers.referer || '').trim();
  if (referer) {
    try {
      const refHost = new URL(referer).host.toLowerCase();
      return refHost === requestHost;
    } catch {
      return false;
    }
  }

  return secFetchSite === 'same-origin';
}

export interface AuthenticatedRequest extends Request {
  minatoSession?: SessionRecord;
}

export function requireApiSession(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  if (
    req.path === '/health' ||
    req.path === '/auth/session' ||
    req.path === '/auth/firebase' ||
    req.path === '/auth/logout'
  ) {
    next();
    return;
  }

  const headerToken = String(req.headers['x-minato-session'] || '').trim();
  const authHeader = String(req.headers.authorization || '').trim();
  const bearerToken = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const cookies = parseCookies(req);
  const cookieToken = cookies[SESSION_COOKIE_NAME] || '';

  const token = headerToken || bearerToken || cookieToken;
  const session = inspectSessionToken(token);
  if (!session) {
    res.status(401).json({
      error:
        'Sesión de API inválida o expirada. Recarga la página o autentica la petición.',
    });
    return;
  }

  const isMutating =
    req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS';

  if (isMutating) {
    const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (secFetchSite === 'cross-site') {
      res.status(403).json({ error: 'Petición cross-site bloqueada.' });
      return;
    }

    const origin = String(req.headers.origin || '').trim();
    const requestHost = extractValidatedHost(
      req.headers['x-forwarded-host'] || req.headers.host
    );
    if (origin) {
      try {
        if (!requestHost || new URL(origin).host.toLowerCase() !== requestHost) {
          res.status(403).json({ error: 'Origen no autorizado.' });
          return;
        }
      } catch {
        res.status(403).json({ error: 'Origen inválido.' });
        return;
      }
    }

    const usedCookieAuth = !headerToken && !bearerToken && Boolean(cookieToken);
    const csrfHeader = String(req.headers['x-minato-csrf'] || '').trim();
    if (usedCookieAuth) {
      if (!csrfHeader || !session.csrfToken || !timingSafeEqualStr(csrfHeader, session.csrfToken)) {
        res.status(403).json({ error: 'Token CSRF inválido o faltante.' });
        return;
      }
    } else if (csrfHeader && session.csrfToken && !timingSafeEqualStr(csrfHeader, session.csrfToken)) {
      res.status(403).json({ error: 'Token CSRF no coincide con la sesión.' });
      return;
    }
  }

  // Enforce verified UID ownership isolation against forged client headers/body/query
  const claimedUid = extractClaimedOwnerUid(req);
  if (session.uid) {
    if (claimedUid && claimedUid !== session.uid) {
      res.status(403).json({
        error: 'Acceso denegado: la identidad UID solicitada no coincide con la sesión verificada.',
      });
      return;
    }
  } else if (session.role !== 'admin' && claimedUid && claimedUid !== 'local') {
    res.status(403).json({
      error: 'Acceso denegado: X-Minato-Uid / ownerUid requiere una sesión Firebase verificada.',
    });
    return;
  }

  (req as AuthenticatedRequest).minatoSession = session;
  next();
}

export function requireAdminAccess(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const session = (req as AuthenticatedRequest).minatoSession;
  if (!session) {
    res.status(401).json({ error: 'Sesión requerida.' });
    return;
  }
  const hasConfiguredAdminSecret = Boolean(
    process.env.MINATO_ADMIN_SECRET?.trim() || process.env.MINATO_API_TOKEN?.trim()
  );
  if (hasConfiguredAdminSecret && session.role !== 'admin') {
    const providedAdminHeader = String(req.headers['x-minato-admin-secret'] || '').trim();
    if (!verifyAdminCredential(providedAdminHeader)) {
      res.status(403).json({
        error: 'Esta operación administrativa requiere credenciales de administrador.',
      });
      return;
    }
  }
  next();
}

function sanitizeOwnerUidValue(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 128);
}

function extractClaimedOwnerUid(req: Request): string {
  const headerUid = req.headers['x-minato-uid'];
  const bodyUid =
    req.body && typeof req.body === 'object'
      ? (req.body as { ownerUid?: unknown }).ownerUid
      : undefined;
  const queryUid =
    req.query && typeof req.query === 'object'
      ? (req.query as { ownerUid?: unknown }).ownerUid
      : undefined;
  const raw =
    (typeof headerUid === 'string' && headerUid.trim()) ||
    (typeof bodyUid === 'string' && bodyUid.trim()) ||
    (typeof queryUid === 'string' && queryUid.trim()) ||
    '';
  return raw ? sanitizeOwnerUidValue(raw) : '';
}

export function resolveOwnerUid(req: Request): string {
  const session = (req as AuthenticatedRequest).minatoSession;
  if (session) {
    if (session.uid) {
      return session.uid;
    }
    if (session.role !== 'admin') {
      return 'local';
    }
  }
  const claimed = extractClaimedOwnerUid(req);
  return claimed || 'local';
}


