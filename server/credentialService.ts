import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getUnlockedZkActiveKey,
  getUnlockedZkDecryptionCandidates,
  getZkVaultSessionState,
  safeTimingCompareText,
} from './zeroKnowledgeVault.ts';

export class VaultLockedError extends Error {
  readonly code: string;
  readonly vaultLocked = true;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'VaultLockedError';
    this.code = code;
  }
}

export class MasterKeyConfigurationError extends Error {
  readonly code = 'MASTER_KEY_NOT_CONFIGURED';
  readonly configurationRequired = true;
  readonly vaultLocked = false;

  constructor(message: string) {
    super(message);
    this.name = 'MasterKeyConfigurationError';
  }
}

export type CredentialFormat =
  | 'empty'
  | 'plaintext'
  | 'enc_v3'
  | 'enc_v2'
  | 'enc_v1'
  | 'enc_w1'
  | 'legacy_base64_blob'
  | 'legacy_json'
  | 'enc_other';

export type VaultSecretFormat = CredentialFormat;

export type CredentialKeySource =
  | 'zk_vault'
  | 'cloud_kms'
  | 'secret_manager'
  | 'env_master'
  | 'local_managed'
  | 'unconfigured';

export interface CredentialSystemStatus {
  operational: boolean;
  locked: false;
  canSealNewCredentials: boolean;
  configurationRequired: boolean;
  configurationError?: string;
  ephemeralEnvironment: boolean;
  persistent: boolean;
  durableAcrossRestarts: boolean;
  keySource: CredentialKeySource;
  activeKeyId: string;
  keyIdPrefix: string;
  format: 'enc_v3';
  externalKmsOrSecretManager: boolean;
  kmsConfigured: boolean;
  secretManagerConfigured: boolean;
  legacyRecoveryKeysLoaded: number;
  historicalReadOnlyKeysLoaded: number;
  previousKeysLoaded: number;
  zkVaultUnlocked?: boolean;
  zkVaultKeyId?: string;
  initialized: boolean;
  recommendation?: string;
}

export type VaultStatus = CredentialSystemStatus & {
  dataDir: string;
  keyPath?: string;
  reason?: string;
  errorCode?: string;
  warning?: string;
};

export interface CredentialAuditEvent {
  id: string;
  timestamp: string;
  action:
    | 'initialize'
    | 'seal'
    | 'unseal'
    | 'migrate_v2_to_v3'
    | 'migrate_v1_to_v3'
    | 'rotate_key_reencrypt'
    | 'legacy_pending_recovery'
    | 'access_denied'
    | 'key_rotation_config'
    | 'configuration_required'
    | 'zk_vault_create'
    | 'zk_vault_unlock'
    | 'zk_vault_lock'
    | 'zk_vault_recover'
    | 'zk_vault_passphrase_change'
    | 'zk_vault_migrate'
    | 'zk_vault_rotate';
  ownerUidHash: string;
  providerName?: string;
  keyId?: string;
  sourceFormat?: CredentialFormat;
  targetFormat?: CredentialFormat;
  outcome: 'success' | 'pending_recovery' | 'denied' | 'error';
  detail: string;
}

interface ActiveKeyEntry {
  keyId: string;
  keyBytes: Buffer;
  source: CredentialKeySource;
  externalManaged: boolean;
  durableAcrossRestarts: boolean;
  canSeal: boolean;
}

interface MetadataProbeResult {
  projectId?: string;
  numericProjectId?: string;
  serviceAccountEmail?: string;
  accessToken?: string;
  tokenExpiresAt?: number;
}

const ENC_V3_PREFIX = 'enc:v3:';
const ENC_V2_PREFIX = 'enc:v2:';
const ENC_V1_PREFIX = 'enc:v1:';
const ENC_W1_PREFIX = 'enc:w1:';
const MAX_FIRESTORE_SECRET_CHARS = 500;
const KEYRING_CACHE_TTL_MS = 5 * 60 * 1000;

let cachedActiveKey: ActiveKeyEntry | null = null;
const cachedDecryptionKeys = new Map<string, Buffer>();
const historicalReadOnlyKeyIds = new Set<string>();
let cachedLegacyKeys: Buffer[] | null = null;
let cachedMetadata: MetadataProbeResult = {};
let lastConfigurationError: string | undefined;
let initializationPromise: Promise<void> | null = null;
let lastInitializedAt = 0;
const auditEvents: CredentialAuditEvent[] = [];

function isCloudRunRuntime(): boolean {
  return Boolean(process.env.K_SERVICE?.trim() || process.env.CLOUD_RUN_JOB?.trim());
}

function isProductionOrCloudRun(): boolean {
  return isCloudRunRuntime() || process.env.NODE_ENV === 'production';
}

function getBaseDataDir(): string {
  const custom = process.env.MINATO_DATA_DIR?.trim();
  if (custom) return path.resolve(custom);
  const home = os.homedir();
  const base = home && !home.startsWith('/tmp') ? path.join(home, '.minato') : os.tmpdir();
  return path.join(base, 'minato-ai-studio');
}

function hashOwnerForAudit(ownerUid?: string): string {
  const clean = ownerUid?.trim() || 'local';
  return crypto.createHash('sha256').update(`audit-uid:${clean}`).digest('hex').slice(0, 12);
}

function recordAudit(event: Omit<CredentialAuditEvent, 'id' | 'timestamp'>): void {
  auditEvents.unshift({
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    ...event,
  });
  if (auditEvents.length > 200) {
    auditEvents.length = 200;
  }
}

export function recordCredentialAuditEvent(
  event: Omit<CredentialAuditEvent, 'id' | 'timestamp'>,
  ownerUid?: string
): void {
  recordAudit({
    ...event,
    ownerUidHash: event.ownerUidHash || hashOwnerForAudit(ownerUid),
  });
}

export function hashOwnerUidForAudit(ownerUid?: string): string {
  return hashOwnerForAudit(ownerUid);
}

export function getCredentialAuditLog(limit = 50): CredentialAuditEvent[] {
  return auditEvents.slice(0, Math.max(1, Math.min(200, limit)));
}

function computeUidHash8(ownerUid?: string): string {
  const clean = ownerUid?.trim() || 'local';
  return crypto
    .createHash('sha256')
    .update(`minato-cred-uid:${clean}`)
    .digest('hex')
    .slice(0, 8);
}

function computeLegacyV2UidTag(ownerUid: string): string {
  const clean = ownerUid.trim() || 'local';
  return crypto
    .createHash('sha256')
    .update(`minato-uid:${clean}`)
    .digest('hex')
    .slice(0, 8);
}

function computeKeyId(prefix: string, keyBytes: Buffer, explicitId?: string): string {
  if (explicitId) {
    const normalized = explicitId.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 10);
    if (normalized.length >= 2) return normalized;
  }
  const fp = crypto
    .createHash('sha256')
    .update('minato-cred-kid:')
    .update(keyBytes)
    .digest('hex')
    .slice(0, 6);
  return `${prefix}${fp}`;
}

function deriveSecretMaterial(rawSecret: string, domain: string): Buffer {
  return crypto.scryptSync(rawSecret, domain, 32);
}

function deriveHkdfKey(ikm: Buffer | string, salt: Buffer | string, info: string): Buffer {
  const raw = crypto.hkdfSync(
    'sha256',
    typeof ikm === 'string' ? Buffer.from(ikm, 'utf8') : ikm,
    typeof salt === 'string' ? Buffer.from(salt, 'utf8') : salt,
    Buffer.from(info, 'utf8'),
    32
  );
  return Buffer.from(raw);
}

function hasStrongMasterSecretEntropy(rawSecret: string): boolean {
  const clean = rawSecret.trim();
  if (!clean) return false;
  if (/^(changeme|secret|password|test|placeholder|default|minato-test|minato-default)/i.test(clean) && clean.length < 40) {
    return false;
  }
  const uniqueChars = new Set(clean).size;
  if (uniqueChars < 8) return false;
  if (clean.length >= 32) return true;
  if (/^[A-Za-z0-9+/=_-]{43,44}$/.test(clean)) {
    try {
      const normalized = clean.replace(/-/g, '+').replace(/_/g, '/');
      if (Buffer.from(normalized, 'base64').length >= 32) return true;
    } catch {
      return false;
    }
  }
  return false;
}

function decodeBase64UrlStrict(input: string): Buffer | null {
  if (!input || !/^[A-Za-z0-9_-]+$/.test(input)) return null;
  try {
    return Buffer.from(input, 'base64url');
  } catch {
    return null;
  }
}

async function fetchGcpMetadataText(subpath: string, timeoutMs = 1200): Promise<string | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://metadata.google.internal/computeMetadata/v1/${subpath}`, {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: controller.signal,
    });
    if (!res.ok) return undefined;
    const text = (await res.text()).trim();
    return text || undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function getGcpAccessToken(): Promise<string | undefined> {
  if (
    cachedMetadata.accessToken &&
    cachedMetadata.tokenExpiresAt &&
    Date.now() < cachedMetadata.tokenExpiresAt - 30_000
  ) {
    return cachedMetadata.accessToken;
  }
  const envTok = process.env.GOOGLE_OAUTH_ACCESS_TOKEN?.trim();
  if (envTok) return envTok;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1200);
  try {
    const res = await fetch(
      'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
      {
        headers: { 'Metadata-Flavor': 'Google' },
        signal: controller.signal,
      }
    );
    if (!res.ok) return undefined;
    const data = (await res.json()) as { access_token?: string; expires_in?: number };
    if (data.access_token) {
      cachedMetadata.accessToken = data.access_token;
      cachedMetadata.tokenExpiresAt =
        Date.now() + Math.max(60, Number(data.expires_in || 300)) * 1000;
      return data.access_token;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function resolveCloudRunMetadataAnchors(): Promise<MetadataProbeResult> {
  const shouldProbeMeta =
    isCloudRunRuntime() || Boolean(process.env.MINATO_HISTORICAL_CLOUD_RUN_SERVICES?.trim());
  if (!shouldProbeMeta) return {};
  if (!cachedMetadata.projectId || !cachedMetadata.numericProjectId) {
    const [projectId, numericProjectId, serviceAccountEmail] = await Promise.all([
      cachedMetadata.projectId ? Promise.resolve(cachedMetadata.projectId) : fetchGcpMetadataText('project/project-id'),
      cachedMetadata.numericProjectId
        ? Promise.resolve(cachedMetadata.numericProjectId)
        : fetchGcpMetadataText('project/numeric-project-id'),
      cachedMetadata.serviceAccountEmail
        ? Promise.resolve(cachedMetadata.serviceAccountEmail)
        : fetchGcpMetadataText('instance/service-accounts/default/email'),
    ]);
    cachedMetadata = {
      ...cachedMetadata,
      ...(projectId ? { projectId } : {}),
      ...(numericProjectId ? { numericProjectId } : {}),
      ...(serviceAccountEmail ? { serviceAccountEmail } : {}),
    };
  }
  return cachedMetadata;
}

/**
 * Registers historical `cloud_run_managed` (`cr*` / `cs*`) keys STRICTLY as read-only
 * decryption keys in memory so previously sealed `enc:v3:cr48ce28...` credentials can
 * be decrypted and safely migrated to a real Secret Manager / Cloud KMS key.
 *
 * SECURITY INVARIANT: These keys are NEVER selected as `cachedActiveKey` and can NEVER
 * be used to encrypt new credentials.
 */
function registerHistoricalCloudRunReadOnlyKeys(): void {
  const historicalServiceNames = new Set<string>();
  const currentSvc = process.env.K_SERVICE?.trim() || process.env.CLOUD_RUN_JOB?.trim();
  const currentCfg = process.env.K_CONFIGURATION?.trim();
  if (currentSvc) historicalServiceNames.add(currentSvc);
  if (currentCfg) historicalServiceNames.add(currentCfg);

  const extraSvcs = process.env.MINATO_HISTORICAL_CLOUD_RUN_SERVICES?.trim();
  if (extraSvcs) {
    for (const token of extraSvcs.split(',')) {
      const clean = token.trim();
      if (clean) historicalServiceNames.add(clean);
    }
  }

  if (historicalServiceNames.size === 0) return;

  const gcpProject =
    process.env.MINATO_HISTORICAL_GCP_PROJECT?.trim() ||
    cachedMetadata.projectId ||
    process.env.GOOGLE_CLOUD_PROJECT?.trim() ||
    process.env.GCLOUD_PROJECT?.trim() ||
    process.env.FIREBASE_PROJECT_ID?.trim() ||
    '';
  const numericProject =
    process.env.MINATO_HISTORICAL_NUMERIC_PROJECT?.trim() ||
    cachedMetadata.numericProjectId ||
    '';
  const saEmail =
    process.env.MINATO_HISTORICAL_SA_EMAIL?.trim() ||
    cachedMetadata.serviceAccountEmail ||
    '';

  const registerReadOnly = (keyId: string, keyBytes: Buffer) => {
    cachedDecryptionKeys.set(keyId, keyBytes);
    historicalReadOnlyKeyIds.add(keyId);
  };

  for (const svcName of historicalServiceNames) {
    const cfgName =
      svcName === currentSvc && currentCfg ? currentCfg : svcName;

    if (gcpProject && numericProject) {
      const anchorMaterial = `cr-meta|p:${gcpProject}|n:${numericProject}|sa:${saEmail}|svc:${svcName}|cfg:${cfgName}`;
      const crKeyBytes = deriveHkdfKey(
        anchorMaterial,
        `minato-cr-salt:${gcpProject}:${svcName}`,
        'minato-credential-v3-cloudrun-managed'
      );
      registerReadOnly(computeKeyId('cr', crKeyBytes), crKeyBytes);
    }

    const hostAnchor = `cr-env|svc:${svcName}|cfg:${cfgName}|p:${gcpProject}|home:${os.homedir()}`;
    const csKeyBytes = deriveHkdfKey(
      hostAnchor,
      `minato-cr-env-salt:${svcName}`,
      'minato-credential-v3-cloudrun-fallback'
    );
    registerReadOnly(computeKeyId('cs', csKeyBytes), csKeyBytes);
  }
}

function resolveLocalManagedKey(): ActiveKeyEntry {
  const dataDir = getBaseDataDir();
  const keyFile = path.join(dataDir, '.credential-master.key');
  const legacyVaultKeyFile = path.join(dataDir, '.vault-key');

  try {
    if (fs.existsSync(keyFile)) {
      const raw = fs.readFileSync(keyFile, 'utf8').trim();
      const buf = Buffer.from(raw, 'base64url');
      if (buf.length === 32) {
        return {
          keyId: computeKeyId('lc', buf),
          keyBytes: buf,
          source: 'local_managed',
          externalManaged: false,
          durableAcrossRestarts: !dataDir.startsWith(os.tmpdir()),
          canSeal: true,
        };
      }
    }

    if (!dataDir.startsWith(os.tmpdir())) {
      fs.mkdirSync(dataDir, { recursive: true });
      const generated = crypto.randomBytes(32);
      fs.writeFileSync(keyFile, generated.toString('base64url'), {
        encoding: 'utf8',
        mode: 0o600,
      });
      return {
        keyId: computeKeyId('lc', generated),
        keyBytes: generated,
        source: 'local_managed',
        externalManaged: false,
        durableAcrossRestarts: true,
        canSeal: true,
      };
    }
  } catch {
    // Fall through to deterministic host-scoped local key if filesystem is read-only
  }

  if (fs.existsSync(legacyVaultKeyFile)) {
    try {
      const raw = fs.readFileSync(legacyVaultKeyFile, 'utf8').trim();
      const buf = Buffer.from(raw, 'base64url');
      if (buf.length === 32) {
        const derived = deriveHkdfKey(buf, 'minato-local-upgrade', 'minato-credential-v3-local');
        return {
          keyId: computeKeyId('lc', derived),
          keyBytes: derived,
          source: 'local_managed',
          externalManaged: false,
          durableAcrossRestarts: true,
          canSeal: true,
        };
      }
    } catch {
      // ignore
    }
  }

  const hostDerived = deriveHkdfKey(
    `local:${dataDir}:${os.homedir()}:${os.hostname()}`,
    'minato-local-managed-salt',
    'minato-credential-v3-local-fallback'
  );
  return {
    keyId: computeKeyId('lh', hostDerived),
    keyBytes: hostDerived,
    source: 'local_managed',
    externalManaged: false,
    durableAcrossRestarts: !dataDir.startsWith(os.tmpdir()),
    canSeal: true,
  };
}

function registerPreviousMasterKeysIntoKeyring(): void {
  const rawPrev = process.env.MINATO_CREDENTIAL_PREVIOUS_KEYS?.trim();
  if (!rawPrev) return;

  const entries: Array<{ keyId?: string; secret: string }> = [];
  if (rawPrev.startsWith('[') || rawPrev.startsWith('{')) {
    try {
      const parsed = JSON.parse(rawPrev) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string' && item.trim()) {
            entries.push({ secret: item.trim() });
          } else if (item && typeof item === 'object') {
            const obj = item as { keyId?: unknown; secret?: unknown };
            if (typeof obj.secret === 'string' && obj.secret.trim()) {
              entries.push({
                keyId: typeof obj.keyId === 'string' ? obj.keyId.trim() : undefined,
                secret: obj.secret.trim(),
              });
            }
          }
        }
      } else if (parsed && typeof parsed === 'object') {
        for (const [kid, sec] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof sec === 'string' && sec.trim()) {
            entries.push({ keyId: kid.trim(), secret: sec.trim() });
          }
        }
      }
    } catch {
      // Fallback to comma-separated parser
    }
  }

  if (entries.length === 0) {
    for (const token of rawPrev.split(',')) {
      const trimmed = token.trim();
      if (!trimmed) continue;
      const eqIdx = trimmed.indexOf(':');
      const colonAlt = eqIdx > 0 && eqIdx <= 12 ? eqIdx : trimmed.indexOf('=');
      if (colonAlt > 0 && colonAlt <= 12) {
        entries.push({
          keyId: trimmed.slice(0, colonAlt).trim(),
          secret: trimmed.slice(colonAlt + 1).trim(),
        });
      } else {
        entries.push({ secret: trimmed });
      }
    }
  }

  for (const item of entries) {
    const derivedEnv = deriveSecretMaterial(item.secret, 'minato-cred-env-v3');
    const derivedSm = deriveSecretMaterial(item.secret, 'minato-cred-sm-v3');
    const kEnvId = computeKeyId('ev', derivedEnv, item.keyId);
    const kSmId = computeKeyId('sm', derivedSm, item.keyId);
    if (!cachedDecryptionKeys.has(kEnvId)) cachedDecryptionKeys.set(kEnvId, derivedEnv);
    if (!cachedDecryptionKeys.has(kSmId)) cachedDecryptionKeys.set(kSmId, derivedSm);
    if (item.keyId) {
      cachedDecryptionKeys.set(item.keyId, derivedSm);
      cachedDecryptionKeys.set(`${item.keyId}:env`, derivedEnv);
    }
  }
}

function buildUnconfiguredEntry(): ActiveKeyEntry {
  return {
    keyId: 'unconfigured',
    keyBytes: Buffer.alloc(0),
    source: 'unconfigured',
    externalManaged: false,
    durableAcrossRestarts: false,
    canSeal: false,
  };
}

function buildSyncMasterKey(): ActiveKeyEntry {
  const explicitKeyId = process.env.MINATO_CREDENTIAL_KEY_ID?.trim();
  const explicitMaster = process.env.MINATO_CREDENTIAL_MASTER_KEY?.trim();
  if (explicitMaster && hasStrongMasterSecretEntropy(explicitMaster)) {
    const keyBytes = deriveSecretMaterial(explicitMaster, 'minato-cred-env-v3');
    const entry: ActiveKeyEntry = {
      keyId: computeKeyId('ev', keyBytes, explicitKeyId),
      keyBytes,
      source: 'env_master',
      externalManaged: true,
      durableAcrossRestarts: true,
      canSeal: true,
    };
    cachedDecryptionKeys.set(entry.keyId, entry.keyBytes);
    return entry;
  }

  if (isProductionOrCloudRun()) {
    // SECURITY: Never derive an active encryption key from public/predictable Cloud Run metadata.
    return buildUnconfiguredEntry();
  }

  const localEntry = resolveLocalManagedKey();
  cachedDecryptionKeys.set(localEntry.keyId, localEntry.keyBytes);
  return localEntry;
}

function resolveActiveKeySync(): ActiveKeyEntry {
  if (cachedActiveKey) {
    return cachedActiveKey;
  }
  registerPreviousMasterKeysIntoKeyring();
  registerHistoricalCloudRunReadOnlyKeys();
  cachedActiveKey = buildSyncMasterKey();
  if (cachedActiveKey.canSeal && cachedActiveKey.keyBytes.length === 32) {
    cachedDecryptionKeys.set(cachedActiveKey.keyId, cachedActiveKey.keyBytes);
  }
  return cachedActiveKey;
}

function resolveActiveKeyForUserSync(ownerUid?: string): ActiveKeyEntry {
  const zkActive = getUnlockedZkActiveKey(ownerUid);
  if (zkActive && zkActive.keyBytes.length === 32) {
    return {
      keyId: zkActive.keyId,
      keyBytes: zkActive.keyBytes,
      source: 'zk_vault',
      externalManaged: true,
      durableAcrossRestarts: true,
      canSeal: true,
    };
  }
  return resolveActiveKeySync();
}

async function fetchSecretManagerPayload(
  secretRef: string,
  accessToken: string,
  defaultProject?: string
): Promise<{ ok: true; value: string } | { ok: false; error: string }> {
  const clean = secretRef.trim();
  if (!clean) return { ok: false, error: 'MINATO_SECRET_MANAGER_SECRET está vacío.' };
  let resourcePath = clean.replace(/^\/+/, '');
  if (!resourcePath.startsWith('projects/')) {
    if (!defaultProject) {
      return {
        ok: false,
        error:
          'MINATO_SECRET_MANAGER_SECRET debe usar la ruta completa projects/<PROJECT_ID>/secrets/<SECRET_NAME>/versions/latest.',
      };
    }
    resourcePath = `projects/${encodeURIComponent(defaultProject)}/secrets/${encodeURIComponent(resourcePath)}/versions/latest`;
  } else if (!resourcePath.includes('/versions/')) {
    resourcePath = `${resourcePath.replace(/\/+$/, '')}/versions/latest`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(`https://secretmanager.googleapis.com/v1/${resourcePath}:access`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: controller.signal,
    });
    if (!res.ok) {
      return {
        ok: false,
        error: `Secret Manager respondió HTTP ${res.status} al leer ${resourcePath}. Verifica que la API esté habilitada y la Service Account tenga roles/secretmanager.secretAccessor.`,
      };
    }
    const json = (await res.json()) as { payload?: { data?: string } };
    if (!json.payload?.data) {
      return { ok: false, error: `La versión del secreto ${resourcePath} no contiene payload.` };
    }
    const decoded = Buffer.from(json.payload.data, 'base64').toString('utf8').trim();
    if (!hasStrongMasterSecretEntropy(decoded)) {
      return {
        ok: false,
        error:
          'El secreto recuperado de Secret Manager no cumple la entropía mínima (256 bits / >= 32 caracteres aleatorios).',
      };
    }
    return { ok: true, value: decoded };
  } catch (err: unknown) {
    return {
      ok: false,
      error: `Error conectando con Secret Manager: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function unwrapCloudKmsKey(
  kmsKeyResource: string,
  wrappedKeyB64: string,
  accessToken: string
): Promise<{ ok: true; keyBytes: Buffer } | { ok: false; error: string }> {
  const cleanResource = kmsKeyResource.trim().replace(/^\/+/, '');
  const cleanWrapped = wrappedKeyB64.trim();
  if (!cleanResource || !cleanWrapped) {
    return { ok: false, error: 'Faltan MINATO_KMS_KEY_RESOURCE o MINATO_KMS_WRAPPED_KEY.' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(`https://cloudkms.googleapis.com/v1/${cleanResource}:decrypt`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ciphertext: cleanWrapped }),
      signal: controller.signal,
    });
    if (!res.ok) {
      return {
        ok: false,
        error: `Cloud KMS respondió HTTP ${res.status} al descifrar la clave envuelta. Verifica roles/cloudkms.cryptoKeyDecrypter.`,
      };
    }
    const json = (await res.json()) as { plaintext?: string };
    if (!json.plaintext) {
      return { ok: false, error: 'Cloud KMS no devolvió plaintext en :decrypt.' };
    }
    const keyBuf = Buffer.from(json.plaintext, 'base64');
    if (keyBuf.length === 32) return { ok: true, keyBytes: keyBuf };
    return {
      ok: true,
      keyBytes: deriveSecretMaterial(keyBuf.toString('base64'), 'minato-cred-kms-v3'),
    };
  } catch (err: unknown) {
    return {
      ok: false,
      error: `Error conectando con Cloud KMS: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function initializeCredentialService(forceRefresh = false): Promise<CredentialSystemStatus> {
  if (
    !forceRefresh &&
    cachedActiveKey &&
    lastInitializedAt > 0 &&
    Date.now() - lastInitializedAt < KEYRING_CACHE_TTL_MS
  ) {
    return getCredentialSystemStatus();
  }

  if (!forceRefresh && initializationPromise) {
    await initializationPromise;
    return getCredentialSystemStatus();
  }

  initializationPromise = (async () => {
    lastConfigurationError = undefined;
    registerPreviousMasterKeysIntoKeyring();

    await resolveCloudRunMetadataAnchors();
    registerHistoricalCloudRunReadOnlyKeys();

    const explicitKeyId = process.env.MINATO_CREDENTIAL_KEY_ID?.trim();
    const kmsResource = process.env.MINATO_KMS_KEY_RESOURCE?.trim();
    const kmsWrappedKey = process.env.MINATO_KMS_WRAPPED_KEY?.trim();
    const smSecretRef = process.env.MINATO_SECRET_MANAGER_SECRET?.trim();

    let resolvedExternal: ActiveKeyEntry | null = null;
    const configErrors: string[] = [];

    if (kmsResource && kmsWrappedKey) {
      const token = await getGcpAccessToken();
      if (!token) {
        configErrors.push(
          'No se pudo obtener token ADC desde el Metadata Server para acceder a Cloud KMS.'
        );
      } else {
        const unwrapped = await unwrapCloudKmsKey(kmsResource, kmsWrappedKey, token);
        if (unwrapped.ok) {
          resolvedExternal = {
            keyId: computeKeyId('km', unwrapped.keyBytes, explicitKeyId),
            keyBytes: unwrapped.keyBytes,
            source: 'cloud_kms',
            externalManaged: true,
            durableAcrossRestarts: true,
            canSeal: true,
          };
        } else {
          configErrors.push(unwrapped.error);
        }
      }
    }

    if (!resolvedExternal && smSecretRef) {
      const token = await getGcpAccessToken();
      if (!token) {
        configErrors.push(
          'No se pudo obtener token ADC desde el Metadata Server para acceder a Google Secret Manager.'
        );
      } else {
        const defaultProj =
          cachedMetadata.projectId ||
          process.env.GOOGLE_CLOUD_PROJECT?.trim() ||
          process.env.GCLOUD_PROJECT?.trim();
        const smResult = await fetchSecretManagerPayload(smSecretRef, token, defaultProj);
        if (smResult.ok) {
          const keyBytes = deriveSecretMaterial(smResult.value, 'minato-cred-sm-v3');
          resolvedExternal = {
            keyId: computeKeyId('sm', keyBytes, explicitKeyId),
            keyBytes,
            source: 'secret_manager',
            externalManaged: true,
            durableAcrossRestarts: true,
            canSeal: true,
          };
        } else {
          configErrors.push(smResult.error);
        }
      }
    }

    if (resolvedExternal) {
      cachedActiveKey = resolvedExternal;
      cachedDecryptionKeys.set(resolvedExternal.keyId, resolvedExternal.keyBytes);
      lastConfigurationError = undefined;
    } else {
      const fallbackEntry = buildSyncMasterKey();
      cachedActiveKey = fallbackEntry;
      if (fallbackEntry.canSeal && fallbackEntry.keyBytes.length === 32) {
        cachedDecryptionKeys.set(fallbackEntry.keyId, fallbackEntry.keyBytes);
      } else {
        const explicitMaster = process.env.MINATO_CREDENTIAL_MASTER_KEY?.trim();
        if (explicitMaster && !hasStrongMasterSecretEntropy(explicitMaster)) {
          configErrors.push(
            'MINATO_CREDENTIAL_MASTER_KEY no cumple la entropía mínima (se requieren 256 bits / >= 32 caracteres aleatorios).'
          );
        } else if (configErrors.length === 0) {
          configErrors.push(
            'Falta configurar una clave maestra criptográfica persistente de 256 bits en Google Secret Manager (MINATO_SECRET_MANAGER_SECRET) o Cloud KMS (MINATO_KMS_KEY_RESOURCE + MINATO_KMS_WRAPPED_KEY).'
          );
        }
        lastConfigurationError = configErrors.join(' ');
      }
    }

    lastInitializedAt = Date.now();
    recordAudit({
      action: cachedActiveKey.canSeal ? 'initialize' : 'configuration_required',
      ownerUidHash: 'system',
      keyId: cachedActiveKey.keyId,
      outcome: cachedActiveKey.canSeal ? 'success' : 'error',
      detail: cachedActiveKey.canSeal
        ? `Servicio de credenciales inicializado (${cachedActiveKey.source}).`
        : redactSecrets(
            lastConfigurationError ||
              'Producción sin clave maestra persistente configurada (sellado de nuevas credenciales bloqueado, plataforma operativa).'
          ),
    });
  })();

  try {
    await initializationPromise;
  } finally {
    initializationPromise = null;
  }

  return getCredentialSystemStatus();
}

export type CredentialInitState = 'pending' | 'ok' | 'degraded' | 'failed' | 'recovered';

export interface CredentialInitSnapshot {
  state: CredentialInitState;
  available: boolean;
  canSeal: boolean;
  source: string;
  initializedAt: string | null;
  lastCheckedAt: string | null;
  attemptCount: number;
  sanitizedError: string | null;
}

export function createCredentialInitMonitor() {
  let state: CredentialInitState = 'pending';
  let available = false;
  let canSeal = false;
  let source = 'uninitialized';
  let initializedAt: string | null = null;
  let lastCheckedAt: string | null = null;
  let attemptCount = 0;
  let sanitizedError: string | null = null;
  let everDegradedOrFailed = false;

  const recordSuccess = (status: Pick<CredentialSystemStatus, 'canSealNewCredentials' | 'keySource' | 'configurationError'>): CredentialInitSnapshot => {
    const nowIso = new Date().toISOString();
    attemptCount += 1;
    lastCheckedAt = nowIso;
    if (!initializedAt) initializedAt = nowIso;
    available = true;
    canSeal = Boolean(status.canSealNewCredentials);
    source = status.keySource || 'unknown';
    if (canSeal) {
      state = everDegradedOrFailed ? 'recovered' : 'ok';
      sanitizedError = null;
    } else {
      everDegradedOrFailed = true;
      state = 'degraded';
      sanitizedError = status.configurationError ? redactSecrets(status.configurationError) : null;
    }
    return getSnapshot();
  };

  const recordFailure = (err: unknown): CredentialInitSnapshot => {
    const nowIso = new Date().toISOString();
    attemptCount += 1;
    lastCheckedAt = nowIso;
    available = false;
    canSeal = false;
    source = 'error';
    everDegradedOrFailed = true;
    state = 'failed';
    sanitizedError = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 400);
    return getSnapshot();
  };

  const getSnapshot = (): CredentialInitSnapshot => ({
    state,
    available,
    canSeal,
    source,
    initializedAt,
    lastCheckedAt,
    attemptCount,
    sanitizedError,
  });

  return { recordSuccess, recordFailure, getSnapshot };
}

export const credentialInitMonitor = createCredentialInitMonitor();

export function resetVaultCacheForTest(): void {
  cachedActiveKey = null;
  cachedDecryptionKeys.clear();
  historicalReadOnlyKeyIds.clear();
  cachedLegacyKeys = null;
  cachedMetadata = {};
  lastConfigurationError = undefined;
  initializationPromise = null;
  lastInitializedAt = 0;
}

/**
 * Legacy read-only key discovery for Case A recovery of old `enc:v2` / `enc:v1` secrets.
 * NEVER creates `.vault-key` files and NEVER blocks or locks the server when missing.
 */
function loadLegacyRecoveryKeysReadOnly(): Buffer[] {
  if (cachedLegacyKeys) return cachedLegacyKeys;
  const candidates: Buffer[] = [];
  const seenHex = new Set<string>();

  const pushKey = (buf: Buffer | null | undefined) => {
    if (!buf || buf.length !== 32) return;
    const hex = buf.toString('hex');
    if (!seenHex.has(hex)) {
      seenHex.add(hex);
      candidates.push(buf);
    }
  };

  const legacySecrets = [
    process.env.MINATO_LEGACY_VAULT_SECRET?.trim(),
    process.env.MINATO_VAULT_SECRET?.trim(),
    ...(process.env.MINATO_VAULT_PREVIOUS_SECRETS?.split(',') || []).map((s) => s.trim()),
  ].filter((s): s is string => Boolean(s && s.length >= 8));

  for (const secret of legacySecrets) {
    pushKey(crypto.scryptSync(secret, 'minato-ai-studio-vault-v1', 32));
  }

  const fileCandidates: string[] = [];
  if (process.env.MINATO_DATA_DIR?.trim()) {
    fileCandidates.push(path.join(path.resolve(process.env.MINATO_DATA_DIR.trim()), '.vault-key'));
  }
  const home = os.homedir();
  if (home && !home.startsWith('/tmp')) {
    fileCandidates.push(path.join(home, '.minato', 'minato-ai-studio', '.vault-key'));
    fileCandidates.push(path.join(home, '.minato', '.vault-key'));
  }
  fileCandidates.push(path.join(os.tmpdir(), 'minato-ai-studio', '.vault-key'));

  for (const f of fileCandidates) {
    try {
      if (!fs.existsSync(f)) continue;
      const raw = fs.readFileSync(f, 'utf8').trim();
      const buf = Buffer.from(raw, 'base64url');
      pushKey(buf);
    } catch {
      // Non-fatal read-only probe
    }
  }

  cachedLegacyKeys = candidates;
  return candidates;
}

export function getCredentialSystemStatus(ownerUid?: string): CredentialSystemStatus {
  const active = resolveActiveKeyForUserSync(ownerUid);
  const systemActive = resolveActiveKeySync();
  const zkSession = getZkVaultSessionState(ownerUid);
  const legacyKeys = loadLegacyRecoveryKeysReadOnly();
  const configurationRequired = !active.canSeal;
  const configurationError = configurationRequired
    ? lastConfigurationError ||
      'Desbloquea tu bóveda Zero-Knowledge o configura una clave maestra en el backend para sellar nuevas credenciales. Las credenciales existentes permanecen intactas.'
    : undefined;
  const recommendation = configurationRequired
    ? configurationError
    : active.source === 'zk_vault'
      ? undefined
      : !active.externalManaged
        ? 'Entorno local activo. Crea o desbloquea tu bóveda Zero-Knowledge ($0) para cifrado personal portable en Firestore.'
        : undefined;

  const nonHistoricalDecryptionKeys = Array.from(cachedDecryptionKeys.keys()).filter(
    (kid) => kid !== systemActive.keyId && !historicalReadOnlyKeyIds.has(kid)
  ).length;

  return {
    operational: true,
    locked: false,
    canSealNewCredentials: active.canSeal,
    configurationRequired,
    ...(configurationError ? { configurationError } : {}),
    ephemeralEnvironment: isCloudRunRuntime(),
    persistent: active.durableAcrossRestarts,
    durableAcrossRestarts: active.durableAcrossRestarts,
    keySource: active.source,
    activeKeyId: active.keyId,
    keyIdPrefix: active.keyId,
    format: 'enc_v3',
    externalKmsOrSecretManager:
      active.source === 'zk_vault' ||
      active.source === 'cloud_kms' ||
      active.source === 'secret_manager',
    kmsConfigured: Boolean(process.env.MINATO_KMS_KEY_RESOURCE?.trim()),
    secretManagerConfigured: Boolean(process.env.MINATO_SECRET_MANAGER_SECRET?.trim()),
    legacyRecoveryKeysLoaded: legacyKeys.length,
    historicalReadOnlyKeysLoaded: historicalReadOnlyKeyIds.size,
    previousKeysLoaded: nonHistoricalDecryptionKeys,
    zkVaultUnlocked: zkSession.unlocked,
    ...(zkSession.unlocked && zkSession.keyId ? { zkVaultKeyId: zkSession.keyId } : {}),
    initialized: lastInitializedAt > 0 || zkSession.unlocked,
    ...(recommendation ? { recommendation } : {}),
  };
}

export function getVaultStatus(ownerUid?: string): VaultStatus {
  const status = getCredentialSystemStatus(ownerUid);
  return {
    ...status,
    dataDir: getBaseDataDir(),
    ...(status.configurationError
      ? {
          errorCode: 'MASTER_KEY_NOT_CONFIGURED',
          reason: status.configurationError,
          warning: status.configurationError,
        }
      : status.recommendation
        ? { warning: status.recommendation }
        : {}),
  };
}

export function isZkKeyId(keyId?: string): boolean {
  return /^zk[0-9a-f]{6}$/i.test(String(keyId || '').trim());
}

export function inspectEncryptedSecret(rawValue?: string): CredentialFormat {
  const raw = typeof rawValue === 'string' ? rawValue.trim() : '';
  if (!raw) return 'empty';
  if (raw.startsWith(ENC_V3_PREFIX)) return 'enc_v3';
  if (raw.startsWith(ENC_V2_PREFIX)) return 'enc_v2';
  if (raw.startsWith(ENC_V1_PREFIX)) return 'enc_v1';
  if (raw.startsWith(ENC_W1_PREFIX)) return 'enc_w1';
  if (raw.startsWith('{') && raw.includes('"iv"') && raw.includes('"ct"')) {
    return 'legacy_json';
  }
  if (/^[A-Za-z0-9+/]{64,}={0,2}$/.test(raw) && !raw.startsWith('sk-') && !raw.startsWith('AIza')) {
    return 'legacy_base64_blob';
  }
  return 'plaintext';
}

export function isEncryptedSecret(value?: string): boolean {
  const fmt = inspectEncryptedSecret(value);
  return fmt === 'enc_v3' || fmt === 'enc_v2' || fmt === 'enc_v1';
}

export function isAnyEncryptedSecret(value?: string): boolean {
  const fmt = inspectEncryptedSecret(value);
  return fmt !== 'empty' && fmt !== 'plaintext';
}

function assertCanSealWithActiveKey(active: ActiveKeyEntry): void {
  if (
    !active.canSeal ||
    active.source === 'unconfigured' ||
    active.keyBytes.length !== 32 ||
    historicalReadOnlyKeyIds.has(active.keyId)
  ) {
    const status = getCredentialSystemStatus();
    throw new MasterKeyConfigurationError(
      status.configurationError ||
        'No se pueden cifrar nuevas credenciales porque no hay una clave maestra persistente configurada (Secret Manager / Cloud KMS).'
    );
  }
}

export function encryptSecretForUser(plaintext: string, ownerUid?: string): string {
  const clean = typeof plaintext === 'string' ? plaintext.trim() : '';
  if (!clean) return '';

  const active = resolveActiveKeyForUserSync(ownerUid);
  const fmt = inspectEncryptedSecret(clean);
  if (fmt !== 'plaintext') {
    if (fmt === 'enc_v3') {
      const check = tryDecryptSecretForUser(clean, ownerUid);
      if (check.ok && check.keyId === active.keyId && !check.isHistoricalKey) {
        return clean;
      }
    }
    throw new Error(
      'No se puede volver a cifrar una credencial ya cifrada sin descifrarla primero.'
    );
  }

  assertCanSealWithActiveKey(active);

  const cleanUid = ownerUid?.trim() || 'local';
  const uidTag = computeUidHash8(cleanUid);
  const salt = crypto.randomBytes(12);
  const iv = crypto.randomBytes(12);
  const dek = deriveHkdfKey(
    active.keyBytes,
    salt,
    `minato-cred-v3|kid:${active.keyId}|uid:${cleanUid}`
  );
  const aad = Buffer.from(`minato-cred-v3:${active.keyId}:${cleanUid}`, 'utf8');

  const cipher = crypto.createCipheriv('aes-256-gcm', dek, iv);
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  const sealed = `${ENC_V3_PREFIX}${active.keyId}.${uidTag}.${salt.toString('base64url')}.${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
  if (sealed.length > MAX_FIRESTORE_SECRET_CHARS) {
    throw new Error(
      `La credencial cifrada excede el límite permitido de almacenamiento (${MAX_FIRESTORE_SECRET_CHARS} caracteres).`
    );
  }
  return sealed;
}

export function encryptSecret(plaintext: string, ownerUid?: string): string {
  return encryptSecretForUser(plaintext, ownerUid || 'local');
}

function tryDecryptLegacyV2WithKey(
  rawCipher: string,
  ownerUid: string,
  masterKey: Buffer
): { matchedUid: boolean; value?: string } {
  const payload = rawCipher.slice(ENC_V2_PREFIX.length);
  const parts = payload.split('.');
  if (parts.length !== 5) return { matchedUid: true };
  const [uidTag, saltB64, ivB64, tagB64, dataB64] = parts;
  const expectedTag = computeLegacyV2UidTag(ownerUid);
  if (uidTag !== expectedTag) {
    return { matchedUid: false };
  }
  const salt = decodeBase64UrlStrict(saltB64);
  const iv = decodeBase64UrlStrict(ivB64);
  const tag = decodeBase64UrlStrict(tagB64);
  const data = decodeBase64UrlStrict(dataB64);
  if (!salt || !iv || !tag || !data || salt.length < 12 || iv.length !== 12 || tag.length !== 16) {
    return { matchedUid: true };
  }

  try {
    const dek = deriveHkdfKey(masterKey, salt, `minato-vault-v2|uid:${ownerUid}`);
    const aad = Buffer.from(`minato-vault-v2:${ownerUid}`, 'utf8');
    const decipher = crypto.createDecipheriv('aes-256-gcm', dek, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    return { matchedUid: true, value: plain };
  } catch {
    return { matchedUid: true };
  }
}

function tryDecryptLegacyV1WithKey(rawCipher: string, masterKey: Buffer): string | undefined {
  const parts = rawCipher.slice(ENC_V1_PREFIX.length).split('.');
  if (parts.length !== 3) return undefined;
  const iv = decodeBase64UrlStrict(parts[0]);
  const tag = decodeBase64UrlStrict(parts[1]);
  const data = decodeBase64UrlStrict(parts[2]);
  if (!iv || !tag || !data || iv.length !== 12 || tag.length !== 16) return undefined;

  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return undefined;
  }
}

export function tryDecryptSecretForUser(
  value: string,
  ownerUid?: string
): {
  ok: boolean;
  value: string;
  format: CredentialFormat;
  vaultLocked?: boolean;
  legacyPendingRecovery?: boolean;
  isHistoricalKey?: boolean;
  keyId?: string;
  errorCode?: string;
  error?: string;
} {
  const raw = typeof value === 'string' ? value.trim() : '';
  const format = inspectEncryptedSecret(raw);
  if (format === 'empty') {
    return { ok: true, value: '', format };
  }
  if (format === 'plaintext') {
    return { ok: true, value: raw, format };
  }

  const cleanUid = ownerUid?.trim() || 'local';

  if (format === 'enc_v3') {
    resolveActiveKeySync();
    const parts = raw.slice(ENC_V3_PREFIX.length).split('.');
    if (parts.length !== 6) {
      return {
        ok: false,
        value: '',
        format,
        vaultLocked: false,
        errorCode: 'CREDENTIAL_CORRUPT',
        error: 'Formato enc:v3 inválido o corrupto.',
      };
    }
    const [keyId, uidTag, saltB64, ivB64, tagB64, dataB64] = parts;
    if (uidTag !== computeUidHash8(cleanUid)) {
      recordAudit({
        action: 'access_denied',
        ownerUidHash: hashOwnerForAudit(cleanUid),
        keyId,
        sourceFormat: 'enc_v3',
        outcome: 'denied',
        detail: 'Intento de descifrado rechazado por aislamiento de UID (AAD).',
      });
      return {
        ok: false,
        value: '',
        format,
        vaultLocked: false,
        keyId,
        errorCode: 'UID_ISOLATION_MISMATCH',
        error: 'Aislamiento criptográfico: esta credencial pertenece a otro usuario.',
      };
    }

    const salt = decodeBase64UrlStrict(saltB64);
    const iv = decodeBase64UrlStrict(ivB64);
    const tag = decodeBase64UrlStrict(tagB64);
    const data = decodeBase64UrlStrict(dataB64);
    if (!salt || !iv || !tag || !data || salt.length < 12 || iv.length !== 12 || tag.length !== 16) {
      return {
        ok: false,
        value: '',
        format,
        vaultLocked: false,
        keyId,
        errorCode: 'CREDENTIAL_CORRUPT',
        error: 'Parámetros criptográficos enc:v3 inválidos o truncados.',
      };
    }

    const isZkCredential = isZkKeyId(keyId);
    const candidateKeys: Array<{ id: string; key: Buffer }> = [];
    // Prioritize this exact user's unlocked Zero-Knowledge UMK candidates (strict UID isolation)
    const zkCandidates = getUnlockedZkDecryptionCandidates(cleanUid, keyId);
    for (const zkc of zkCandidates) {
      if (zkc.keyBytes.length === 32) {
        candidateKeys.push({ id: zkc.keyId, key: zkc.keyBytes });
      }
    }

    // Security & isolation rule: NEVER try MINATO_CREDENTIAL_PREVIOUS_KEYS or system keys for zk* credentials.
    if (!isZkCredential) {
      const exactKey = cachedDecryptionKeys.get(keyId);
      if (exactKey) {
        candidateKeys.push({ id: keyId, key: exactKey });
      }
      const exactEnvAlias = cachedDecryptionKeys.get(`${keyId}:env`);
      if (exactEnvAlias) {
        candidateKeys.push({ id: keyId, key: exactEnvAlias });
      }
      for (const [kId, kBuf] of cachedDecryptionKeys.entries()) {
        if (kId !== keyId && kId !== `${keyId}:env` && kBuf.length === 32) {
          candidateKeys.push({ id: kId, key: kBuf });
        }
      }
    }

    for (const cand of candidateKeys) {
      try {
        const dek = deriveHkdfKey(
          cand.key,
          salt,
          `minato-cred-v3|kid:${keyId}|uid:${cleanUid}`
        );
        const aad = Buffer.from(`minato-cred-v3:${keyId}:${cleanUid}`, 'utf8');
        const decipher = crypto.createDecipheriv('aes-256-gcm', dek, iv);
        decipher.setAAD(aad);
        decipher.setAuthTag(tag);
        const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
        return {
          ok: true,
          value: plain,
          format,
          keyId,
          isHistoricalKey: isZkCredential ? false : historicalReadOnlyKeyIds.has(keyId),
        };
      } catch {
        // Try next candidate key if rotated
      }
    }

    if (isZkCredential) {
      const zkState = getZkVaultSessionState(cleanUid);
      if (!zkState.unlocked) {
        return {
          ok: false,
          value: '',
          format,
          vaultLocked: true,
          keyId,
          errorCode: 'ZK_VAULT_LOCKED',
          error: `Bóveda Zero-Knowledge bloqueada (requiere ${keyId}). Desbloquéala con tu passphrase o Recovery Code para recuperar esta credencial intacta. No reemplaces la API Key.`,
        };
      }
      const hasMatchingCandidate = zkCandidates.some((c) => c.keyId === keyId);
      if (zkState.keyId !== keyId && !hasMatchingCandidate) {
        return {
          ok: false,
          value: '',
          format,
          vaultLocked: true,
          keyId,
          errorCode: 'ZK_VAULT_KEY_MISMATCH',
          error: `La bóveda Zero-Knowledge desbloqueada (${zkState.keyId}) no coincide con la clave ${keyId} usada para cifrar esta credencial. Desbloquea la bóveda original ${keyId} sin regenerarla ni sobrescribir la credencial.`,
        };
      }
      return {
        ok: false,
        value: '',
        format,
        vaultLocked: false,
        keyId,
        errorCode: 'ZK_CREDENTIAL_AUTH_FAILED',
        error: `La bóveda Zero-Knowledge (${keyId}) está desbloqueada, pero no pudo autenticar esta credencial enc:v3. Se conserva intacta sin sobrescribirla.`,
      };
    }

    return {
      ok: false,
      value: '',
      format,
      vaultLocked: false,
      keyId,
      errorCode: 'CREDENTIAL_KEY_MISMATCH',
      error: `No se pudo descifrar la credencial enc:v3 (clave ${keyId} no disponible o modificada). Puedes reemplazar la API Key o configurar la clave maestra correspondiente en MINATO_CREDENTIAL_PREVIOUS_KEYS.`,
    };
  }

  if (format === 'enc_v2') {
    const legacyKeys = loadLegacyRecoveryKeysReadOnly();
    let uidMismatch = false;
    for (const lk of legacyKeys) {
      const attempt = tryDecryptLegacyV2WithKey(raw, cleanUid, lk);
      if (!attempt.matchedUid) {
        uidMismatch = true;
        continue;
      }
      if (attempt.value !== undefined) {
        return {
          ok: true,
          value: attempt.value,
          format,
          legacyPendingRecovery: false,
        };
      }
    }

    if (uidMismatch && legacyKeys.length > 0) {
      return {
        ok: false,
        value: '',
        format,
        vaultLocked: false,
        legacyPendingRecovery: true,
        errorCode: 'UID_ISOLATION_MISMATCH',
        error: 'Aislamiento criptográfico: esta credencial legada (enc:v2) pertenece a otro usuario.',
      };
    }

    return {
      ok: false,
      value: '',
      format,
      vaultLocked: false,
      legacyPendingRecovery: true,
      errorCode: 'LEGACY_CREDENTIAL_UNRECOVERABLE',
      error:
        'Credencial legada (enc:v2) pendiente de recuperación: falta la clave maestra original (MINATO_LEGACY_VAULT_SECRET). La credencial permanece intacta y no bloquea el sistema.',
    };
  }

  if (format === 'enc_v1') {
    const legacyKeys = loadLegacyRecoveryKeysReadOnly();
    for (const lk of legacyKeys) {
      const plain = tryDecryptLegacyV1WithKey(raw, lk);
      if (plain !== undefined) {
        return {
          ok: true,
          value: plain,
          format,
          legacyPendingRecovery: false,
        };
      }
    }
    return {
      ok: false,
      value: '',
      format,
      vaultLocked: false,
      legacyPendingRecovery: true,
      errorCode: 'LEGACY_CREDENTIAL_UNRECOVERABLE',
      error:
        'Credencial legada (enc:v1) pendiente de recuperación: falta la clave maestra original o reemplazar la API Key manualmente.',
    };
  }

  return {
    ok: false,
    value: '',
    format,
    vaultLocked: false,
    legacyPendingRecovery: true,
    errorCode: 'LEGACY_CREDENTIAL_UNRECOVERABLE',
    error:
      'La credencial usa un formato cifrado legado pendiente de recuperación; vuelve a guardar la API Key para activarla.',
  };
}

export function decryptSecretForUser(value: string, ownerUid?: string): string {
  const res = tryDecryptSecretForUser(value, ownerUid);
  if (!res.ok) {
    throw new Error(res.error || 'No se pudo descifrar la credencial del usuario.');
  }
  return res.value;
}

export function decryptSecret(value: string, ownerUid?: string): string {
  const res = tryDecryptSecretForUser(value, ownerUid || 'local');
  if (!res.ok) {
    throw new Error(res.error || 'No se pudo descifrar el secreto.');
  }
  return res.value;
}

export function tryDecryptSecret(value: string, ownerUid?: string): {
  ok: boolean;
  value: string;
  vaultLocked?: boolean;
  legacyPendingRecovery?: boolean;
  keyId?: string;
  errorCode?: string;
  error?: string;
} {
  const res = tryDecryptSecretForUser(value, ownerUid || 'local');
  return {
    ok: res.ok,
    value: res.value,
    ...(res.vaultLocked !== undefined ? { vaultLocked: res.vaultLocked } : {}),
    ...(res.legacyPendingRecovery !== undefined
      ? { legacyPendingRecovery: res.legacyPendingRecovery }
      : {}),
    ...(res.keyId ? { keyId: res.keyId } : {}),
    ...(res.errorCode ? { errorCode: res.errorCode } : {}),
    ...(res.error ? { error: res.error } : {}),
  };
}

export function resealSecretForUser(
  rawInput: string,
  ownerUid?: string,
  options?: { providerName?: string }
): {
  ok: boolean;
  sealed: string;
  sourceFormat: CredentialFormat;
  targetFormat?: 'enc_v3';
  keyId?: string;
  migrated: boolean;
  verified: boolean;
  vaultLocked?: boolean;
  configurationRequired?: boolean;
  legacyPendingRecovery?: boolean;
  errorCode?: string;
  error?: string;
} {
  const raw = typeof rawInput === 'string' ? rawInput.trim() : '';
  const sourceFormat = inspectEncryptedSecret(raw);
  const active = resolveActiveKeyForUserSync(ownerUid);

  if (sourceFormat === 'empty') {
    return {
      ok: true,
      sealed: '',
      sourceFormat,
      targetFormat: 'enc_v3',
      keyId: active.keyId,
      migrated: false,
      verified: true,
    };
  }

  if (sourceFormat === 'enc_v3') {
    const check = tryDecryptSecretForUser(raw, ownerUid);
    if (!check.ok) {
      return {
        ok: false,
        sealed: '',
        sourceFormat,
        migrated: false,
        verified: false,
        vaultLocked: Boolean(check.vaultLocked),
        ...(check.keyId ? { keyId: check.keyId } : {}),
        errorCode: check.errorCode,
        error: check.error || 'No se pudo verificar la credencial enc:v3.',
      };
    }
    if (check.keyId === active.keyId && !check.isHistoricalKey && active.canSeal) {
      return {
        ok: true,
        sealed: raw,
        sourceFormat,
        targetFormat: 'enc_v3',
        keyId: active.keyId,
        migrated: false,
        verified: true,
      };
    }

    if (!active.canSeal) {
      const status = getCredentialSystemStatus(ownerUid);
      return {
        ok: false,
        sealed: '',
        sourceFormat,
        migrated: false,
        verified: false,
        vaultLocked: false,
        configurationRequired: true,
        errorCode: 'MASTER_KEY_NOT_CONFIGURED',
        error:
          status.configurationError ||
          'Desbloquea tu bóveda Zero-Knowledge o configura Secret Manager/Cloud KMS para re-cifrar credenciales históricas.',
      };
    }

    // Rotated or historical key upgrade: decrypt in memory and re-encrypt with current active keyId
    const rotated = encryptSecretForUser(check.value, ownerUid);
    const roundTrip = tryDecryptSecretForUser(rotated, ownerUid);
    if (!roundTrip.ok || !safeTimingCompareText(roundTrip.value, check.value)) {
      return {
        ok: false,
        sealed: '',
        sourceFormat,
        migrated: false,
        verified: false,
        error: 'Falló la verificación round-trip al rotar la credencial a la clave activa.',
      };
    }
    recordAudit({
      action: 'rotate_key_reencrypt',
      ownerUidHash: hashOwnerForAudit(ownerUid),
      providerName: options?.providerName,
      keyId: active.keyId,
      sourceFormat: 'enc_v3',
      targetFormat: 'enc_v3',
      outcome: 'success',
      detail: check.isHistoricalKey
        ? `Credencial histórica (${check.keyId || 'anterior'}) recuperada en memoria y re-cifrada con clave activa ${active.keyId}.`
        : `Credencial re-cifrada de clave ${check.keyId || 'anterior'} a ${active.keyId}.`,
    });
    return {
      ok: true,
      sealed: rotated,
      sourceFormat,
      targetFormat: 'enc_v3',
      keyId: active.keyId,
      migrated: true,
      verified: true,
    };
  }

  if (sourceFormat === 'enc_v2' || sourceFormat === 'enc_v1') {
    const dec = tryDecryptSecretForUser(raw, ownerUid);
    if (!dec.ok || !dec.value) {
      recordAudit({
        action: 'legacy_pending_recovery',
        ownerUidHash: hashOwnerForAudit(ownerUid),
        providerName: options?.providerName,
        sourceFormat,
        outcome: 'pending_recovery',
        detail: `Credencial legada (${sourceFormat}) preservada intacta en espera de recuperación o reemplazo manual.`,
      });
      return {
        ok: false,
        sealed: '',
        sourceFormat,
        migrated: false,
        verified: false,
        vaultLocked: false,
        legacyPendingRecovery: true,
        errorCode: dec.errorCode || 'LEGACY_CREDENTIAL_UNRECOVERABLE',
        error:
          dec.error ||
          `No se pudo descifrar la credencial legada (${sourceFormat}) sin su clave original.`,
      };
    }

    if (inspectEncryptedSecret(dec.value) !== 'plaintext') {
      return {
        ok: false,
        sealed: '',
        sourceFormat,
        migrated: false,
        verified: false,
        error: 'El contenido descifrado no tiene integridad de texto plano válida.',
      };
    }

    if (!active.canSeal) {
      const status = getCredentialSystemStatus(ownerUid);
      return {
        ok: false,
        sealed: '',
        sourceFormat,
        migrated: false,
        verified: false,
        vaultLocked: false,
        configurationRequired: true,
        errorCode: 'MASTER_KEY_NOT_CONFIGURED',
        error:
          status.configurationError ||
          'La credencial legada es descifrable, pero falta desbloquear la bóveda Zero-Knowledge o configurar clave maestra para migrarla a enc:v3.',
      };
    }

    const sealed = encryptSecretForUser(dec.value, ownerUid);
    const roundTrip = tryDecryptSecretForUser(sealed, ownerUid);
    if (!roundTrip.ok || !safeTimingCompareText(roundTrip.value, dec.value)) {
      return {
        ok: false,
        sealed: '',
        sourceFormat,
        migrated: false,
        verified: false,
        error: `Falló la verificación round-trip al migrar de ${sourceFormat} a enc:v3.`,
      };
    }

    recordAudit({
      action: sourceFormat === 'enc_v2' ? 'migrate_v2_to_v3' : 'migrate_v1_to_v3',
      ownerUidHash: hashOwnerForAudit(ownerUid),
      providerName: options?.providerName,
      keyId: active.keyId,
      sourceFormat,
      targetFormat: 'enc_v3',
      outcome: 'success',
      detail: `Credencial legada (${sourceFormat}) recuperada, verificada y migrada a enc:v3 (${active.keyId}).`,
    });

    return {
      ok: true,
      sealed,
      sourceFormat,
      targetFormat: 'enc_v3',
      keyId: active.keyId,
      migrated: true,
      verified: true,
    };
  }

  if (sourceFormat !== 'plaintext') {
    return {
      ok: false,
      sealed: '',
      sourceFormat,
      migrated: false,
      verified: false,
      vaultLocked: false,
      legacyPendingRecovery: true,
      errorCode: 'LEGACY_CREDENTIAL_UNRECOVERABLE',
      error:
        'El secreto recibido ya está en un formato cifrado legado no descifrable en el backend.',
    };
  }

  if (!active.canSeal) {
    const status = getCredentialSystemStatus(ownerUid);
    return {
      ok: false,
      sealed: '',
      sourceFormat,
      migrated: false,
      verified: false,
      vaultLocked: false,
      configurationRequired: true,
      errorCode: 'MASTER_KEY_NOT_CONFIGURED',
      error:
        status.configurationError ||
        'No se puede sellar una nueva credencial sin bóveda Zero-Knowledge desbloqueada o clave maestra configurada.',
    };
  }

  const sealed = encryptSecretForUser(raw, ownerUid);
  const roundTrip = tryDecryptSecretForUser(sealed, ownerUid);
  if (!roundTrip.ok || !safeTimingCompareText(roundTrip.value, raw)) {
    return {
      ok: false,
      sealed: '',
      sourceFormat,
      migrated: false,
      verified: false,
      error: 'Falló la verificación round-trip al cifrar la credencial en enc:v3.',
    };
  }

  recordAudit({
    action: 'seal',
    ownerUidHash: hashOwnerForAudit(ownerUid),
    providerName: options?.providerName,
    keyId: active.keyId,
    sourceFormat: 'plaintext',
    targetFormat: 'enc_v3',
    outcome: 'success',
    detail: `Credencial sellada y verificada en formato enc:v3 (${active.keyId}).`,
  });

  return {
    ok: true,
    sealed,
    sourceFormat,
    targetFormat: 'enc_v3',
    keyId: active.keyId,
    migrated: false,
    verified: true,
  };
}

export function redactSecrets(input: string): string {
  if (!input) return input;
  return input
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/MNTR-(?:[A-Fa-f0-9]{4,8}-){3,}[A-Fa-f0-9]{4,8}/g, 'MNTR-[REDACTED]')
    .replace(/enc:v[123]:[A-Za-z0-9_.-]+/g, 'enc:[REDACTED]')
    .replace(/enc:w1:[A-Za-z0-9+/=.-]+/g, 'enc:[REDACTED]')
    .replace(/sk-(?:or-v1-|proj-|ant-|live-|test-)?[A-Za-z0-9_-]{14,}/g, 'sk-[REDACTED]')
    .replace(/gsk_[A-Za-z0-9_-]{12,}/g, 'gsk_[REDACTED]')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, 'AIza[REDACTED]')
    .replace(/nvapi-[A-Za-z0-9_-]{14,}/g, 'nvapi-[REDACTED]')
    .replace(/hf_[A-Za-z0-9]{14,}/g, 'hf_[REDACTED]')
    .replace(/gh[pousr]_[A-Za-z0-9_]{16,}/g, 'ghp_[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_JWT]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{12,}/gi, '$1[REDACTED]')
    .replace(/([?&](?:key|api_key|token|access_token|id_token)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(
      /\b((?:passphrase|currentPassphrase|newPassphrase|password|recovery[ _-]?code|api[ _-]?key|x-api-key|access[ _-]?token|refresh[ _-]?token|id[ _-]?token|client[ _-]?secret|private[ _-]?key|firebase[ _-]?api[ _-]?key|service[ _-]?account[ _-]?key)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;\])}'"]+)/gi,
      '$1[REDACTED]'
    );
}

export function sanitizeForExport<T>(value: T): T {
  if (typeof value === 'string') {
    return redactSecrets(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeForExport(item)) as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (
        /^(key|apiKey|api_key|x-api-key|secret|clientSecret|client_secret|token|accessToken|access_token|refreshToken|refresh_token|idToken|id_token|authorization|password|passphrase|currentPassphrase|newPassphrase|recoveryCode|recoveryCodeCheck|recovery_code|umk|kek|sealedKey|masterKey|wrappedKey|wrappedMasterKey|privateKey|private_key|firebaseApiKey|firebase_api_key|serviceAccount|service_account|serviceAccountKey)$/i.test(
          k
        )
      ) {
        out[k] = v ? '[REDACTED]' : '';
      } else {
        out[k] = sanitizeForExport(v);
      }
    }
    return out as T;
  }
  return value;
}
