import type { BackupKeyEntry, ProviderType } from '../types';

export interface SavedProviderRecord {
  name: string;
  type: ProviderType;
  url: string;
  model: string;
  key: string;
  sealedKey?: string;
  hasKey?: boolean;
  keyPreview?: string;
  keepExistingKey?: boolean;
  clearKey?: boolean;
  backupKeys: BackupKeyEntry[];
  enabled: boolean;
  priority: number;
  decryptionError?: boolean;
  configurationIssue?: string;
  needsMigrationToV2?: boolean;
  needsLegacyUpgrade?: boolean;
  legacyPendingRecovery?: boolean;
  recoveredVia?: 'owner_query' | 'unfiltered_query' | 'direct_probe';
  legacyFormat?: string;
  recoveryStatus?: string;
}

export const MAX_BACKUP_KEYS_PER_PROVIDER = 100;
export const MAX_KEYS_PER_PROVIDER = 100;

const STORAGE_KEY = 'minato_saved_providers_v1';
const STORAGE_OWNER_KEY = 'minato_saved_providers_owner_v1';
const LOCAL_ONLY_CLOUD_PREF_KEY = 'minato_local_only_cloud_keys_v1';

function getScopedStorageKey(ownerUid?: string): string {
  const clean = String(ownerUid || '').trim();
  if (!clean || clean === 'local') return STORAGE_KEY;
  return `${STORAGE_KEY}:${clean}`;
}

export function getStoredProviderOwnerUid(): string {
  try {
    return window.localStorage.getItem(STORAGE_OWNER_KEY) || '';
  } catch {
    return '';
  }
}

export function computeProvidersDigest(list: SavedProviderRecord[]): string {
  const canonical = [...list]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((p) => ({
      name: p.name,
      type: p.type,
      url: p.url,
      model: p.model,
      enabled: p.enabled,
      priority: p.priority,
      key: p.key,
      sealedKey: p.sealedKey || '',
      backupKeys: (p.backupKeys || []).map((b) => ({
        id: b.id,
        label: b.label,
        key: b.key,
        sealedKey: b.sealedKey || '',
        exhausted: Boolean(b.exhausted),
        enabled: b.enabled !== false,
        priority: b.priority,
        weight: b.weight,
      })),
    }));
  const str = JSON.stringify(canonical);
  let hash = 2166136261;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${canonical.length}:${(hash >>> 0).toString(16)}`;
}

export function loadLocalOnlyCloudKeysPref(): boolean {
  try {
    const raw = window.localStorage.getItem(LOCAL_ONLY_CLOUD_PREF_KEY);
    if (raw === null) return false;
    return raw === 'true';
  } catch {
    return false;
  }
}

export function saveLocalOnlyCloudKeysPref(localOnly: boolean): void {
  try {
    window.localStorage.setItem(
      LOCAL_ONLY_CLOUD_PREF_KEY,
      localOnly ? 'true' : 'false'
    );
  } catch {
    // ignore storage quota errors
  }
}

export function sanitizeClientApiKey(raw: string): string {
  let k = String(raw || '').trim();
  if (
    (k.startsWith('"') && k.endsWith('"')) ||
    (k.startsWith("'") && k.endsWith("'"))
  ) {
    k = k.slice(1, -1).trim();
  }
  if (/^bearer\s+/i.test(k)) {
    k = k.replace(/^bearer\s+/i, '').trim();
  }
  return k.replace(/[\r\n\t\s]+/g, '').trim();
}

export function maskClientApiKey(raw: string): string {
  const clean = sanitizeClientApiKey(raw);
  if (!clean) return '';
  if (clean.length <= 8) return `••••${clean.slice(-2)}`;
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
}

export function isKeyOptionalProviderUrl(endpointUrl: string): boolean {
  const u = String(endpointUrl || '').trim().toLowerCase();
  return (
    /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(u) ||
    /^https:\/\/(?:gen|text)\.pollinations\.ai(?:\/|$)/i.test(u)
  );
}

export function findEndpointUrlIssue(rawUrl: string): string | null {
  const clean = String(rawUrl || '').trim();
  if (!clean) return null;
  let decoded = clean;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    decoded = clean;
  }
  const match =
    clean.match(
      /(\{[A-Za-z0-9_.-]{2,40}\}|%7B[A-Za-z0-9_.-]{2,40}%7D|<[A-Za-z0-9_.-]{2,40}>|%3C[A-Za-z0-9_.-]{2,40}%3E)/i
    ) ||
    decoded.match(/(\{[A-Za-z0-9_.-]{2,40}\}|<[A-Za-z0-9_.-]{2,40}>)/i);
  const token = match?.[1];
  const lower = decoded.toLowerCase();
  if (
    lower.includes('cloudflare.com/client/v4/accounts/') &&
    (token ||
      /\/accounts\/(?:account_id|your_account_id|tu_account_id)(?:\/|$)/i.test(lower))
  ) {
    return `Reemplaza "${token || 'ACCOUNT_ID'}" por tu Account ID real de Cloudflare y usa la ruta completa .../ai/v1/chat/completions.`;
  }
  if (token) {
    return `La URL todavía contiene el marcador "${token}" sin reemplazar.`;
  }
  return null;
}

export function detectKeyMismatch(
  providerName: string,
  endpointUrl: string,
  rawKey: string
): string | null {
  const clean = sanitizeClientApiKey(rawKey);
  if (!clean) return null;
  const u = endpointUrl.toLowerCase();
  const n = providerName.toLowerCase();

  if (u.includes('groq.com') || n.includes('groq')) {
    if (clean.startsWith('AIza')) {
      return 'Esta clave ("AIza...") parece ser de Google Gemini, no de Groq (las de Groq empiezan por "gsk_").';
    }
    if (clean.startsWith('sk-or-')) {
      return 'Esta clave ("sk-or-...") parece ser de OpenRouter, no de Groq (las de Groq empiezan por "gsk_").';
    }
    if (clean.startsWith('sk-ant-')) {
      return 'Esta clave ("sk-ant-...") parece ser de Anthropic, no de Groq.';
    }
    if (clean.startsWith('nvapi-')) {
      return 'Esta clave ("nvapi-...") parece ser de NVIDIA NIM, no de Groq.';
    }
    if (!clean.startsWith('gsk_')) {
      return 'Las claves oficiales de Groq normalmente empiezan por "gsk_". Verifica que la hayas copiado de console.groq.com/keys.';
    }
  } else if (
    u.includes('generativelanguage.googleapis.com') ||
    n.includes('gemini')
  ) {
    if (clean.startsWith('gsk_')) {
      return 'Esta clave ("gsk_...") es de Groq, no de Google Gemini (las de Gemini empiezan por "AIza").';
    }
    if (clean.startsWith('sk-or-')) {
      return 'Esta clave ("sk-or-...") es de OpenRouter, no de Google Gemini.';
    }
    if (clean.startsWith('nvapi-')) {
      return 'Esta clave ("nvapi-...") es de NVIDIA NIM, no de Google Gemini.';
    }
  } else if (u.includes('openrouter.ai') || n.includes('openrouter')) {
    if (clean.startsWith('gsk_')) {
      return 'Esta clave ("gsk_...") es de Groq, no de OpenRouter (las de OpenRouter empiezan por "sk-or-").';
    }
    if (clean.startsWith('AIza')) {
      return 'Esta clave ("AIza...") es de Google Gemini, no de OpenRouter.';
    }
    if (clean.startsWith('nvapi-')) {
      return 'Esta clave ("nvapi-...") es de NVIDIA NIM, no de OpenRouter.';
    }
  } else if (u.includes('nvidia.com') || n.includes('nvidia')) {
    if (clean.startsWith('AIza')) {
      return 'Esta clave ("AIza...") es de Google Gemini, no de NVIDIA NIM.';
    }
    if (clean.startsWith('gsk_')) {
      return 'Esta clave ("gsk_...") es de Groq, no de NVIDIA NIM.';
    }
    if (!clean.startsWith('nvapi-')) {
      return 'Las claves de NVIDIA NIM normalmente empiezan por "nvapi-".';
    }
  } else if (u.includes('anthropic.com') || n.includes('anthropic')) {
    if (!clean.startsWith('sk-ant-')) {
      return 'Las claves oficiales de Anthropic empiezan por "sk-ant-".';
    }
  } else if (
    u.includes('sambanova.ai') ||
    n.includes('sambanova') ||
    u.includes('siliconflow.') ||
    n.includes('siliconflow') ||
    u.includes('scaleway.ai') ||
    n.includes('scaleway') ||
    u.includes('cohere.ai') ||
    n.includes('cohere') ||
    u.includes('pollinations.ai') ||
    n.includes('pollinations')
  ) {
    if (clean.startsWith('AIza')) {
      return 'Esta clave ("AIza...") parece ser de Google Gemini.';
    }
    if (clean.startsWith('gsk_')) {
      return 'Esta clave ("gsk_...") parece ser de Groq.';
    }
    if (clean.startsWith('sk-or-')) {
      return 'Esta clave ("sk-or-...") parece ser de OpenRouter.';
    }
    if (clean.startsWith('sk-ant-')) {
      return 'Esta clave ("sk-ant-...") parece ser de Anthropic.';
    }
    if (clean.startsWith('nvapi-')) {
      return 'Esta clave ("nvapi-...") parece ser de NVIDIA NIM.';
    }
  } else if (u.includes('huggingface.co') || n.includes('hugging')) {
    if (!clean.startsWith('hf_')) {
      return 'Los tokens de Hugging Face suelen empezar por "hf_".';
    }
  }
  return null;
}

export function isQuotaOrKeyErrorMessage(message: string): boolean {
  const lower = String(message || '').toLowerCase();
  if (!lower) return false;
  if (
    lower.includes('reduce the length of the messages') ||
    lower.includes('context_length_exceeded') ||
    lower.includes('maximum context length') ||
    lower.includes('prompt is too long') ||
    lower.includes('límite de contexto') ||
    lower.includes('exceso de longitud')
  ) {
    return false;
  }
  if (
    lower.includes('upstream_provider_shared_pool') ||
    lower.includes('temporarily rate-limited upstream') ||
    lower.includes('pool gratuito compartido en openrouter') ||
    (lower.includes(':free') && lower.includes('rate-limited upstream')) ||
    lower.includes('model_terms_required') ||
    lower.includes('model_not_found') ||
    lower.includes('solo soporta la interactions api') ||
    lower.includes('requiere plan de pago') ||
    lower.includes('límite 0 en el plan gratuito')
  ) {
    return false;
  }
  return (
    lower.includes('429') ||
    lower.includes('rate_limit') ||
    lower.includes('rate limit') ||
    lower.includes('too many requests') ||
    lower.includes('insufficient_quota') ||
    lower.includes('resource_exhausted') ||
    lower.includes('quota') ||
    lower.includes('cuota') ||
    lower.includes('agotad') ||
    lower.includes('tokens per') ||
    lower.includes('requests per') ||
    lower.includes('credits') ||
    lower.includes('billing') ||
    lower.includes('more than your balance') ||
    lower.includes('saldo de pollinations insuficiente') ||
    lower.includes('saldo insuficiente') ||
    lower.includes('insufficient balance') ||
    lower.includes('no resource package') ||
    lower.includes('please recharge') ||
    lower.includes('verified payment card') ||
    lower.includes('payment card') ||
    lower.includes('topping up credits') ||
    lower.includes('paquete de recursos') ||
    lower.includes('tarjeta de pago') ||
    lower.includes('recargar créditos') ||
    lower.includes('facturación') ||
    lower.includes('402') ||
    lower.includes('423') ||
    lower.includes('model_locked') ||
    lower.includes('suscripción') ||
    lower.includes('subscription') ||
    lower.includes('401') ||
    lower.includes('invalid_api_key') ||
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('invalid api key') ||
    lower.includes('error de autenticación') ||
    lower.includes('expired') ||
    lower.includes('deactivated') ||
    lower.includes('permission_denied') ||
    lower.includes('permiso denegado')
  );
}

export function sanitizeBackupKeys(
  raw: BackupKeyEntry[] | undefined,
  activeKey: string
): BackupKeyEntry[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const cleanActive = sanitizeClientApiKey(activeKey);
  if (cleanActive) seen.add(cleanActive);
  const result: BackupKeyEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const k = sanitizeClientApiKey(item.key);
    const s =
      typeof item.sealedKey === 'string' && item.sealedKey.trim()
        ? item.sealedKey.trim().slice(0, 500)
        : '';
    const dedupToken = k || s;
    if (!dedupToken || seen.has(dedupToken)) continue;
    seen.add(dedupToken);
    const entry: BackupKeyEntry = {
      label: String(item.label || `Respaldo ${result.length + 1}`)
        .trim()
        .slice(0, 60),
      key: k.slice(0, 500),
      ...(s ? { sealedKey: s } : {}),
      exhausted: Boolean(item.exhausted),
    };
    if (typeof item.id === 'string' && item.id.trim()) {
      entry.id = item.id.trim().slice(0, 80);
    }
    if (typeof item.enabled === 'boolean') {
      entry.enabled = item.enabled;
    }
    if (typeof item.priority === 'number' && Number.isFinite(item.priority)) {
      entry.priority = Math.max(1, Math.min(999, Math.round(item.priority)));
    }
    if (typeof item.weight === 'number' && Number.isFinite(item.weight)) {
      entry.weight = Math.max(1, Math.min(100, Math.round(item.weight)));
    }
    result.push(entry);
    if (result.length >= MAX_BACKUP_KEYS_PER_PROVIDER) break;
  }
  return result;
}

export function stripSecretsFromProviders(
  list: SavedProviderRecord[]
): SavedProviderRecord[] {
  return list.map((item) => {
    const cleanKey = sanitizeClientApiKey(item.key || '');
    return {
      name: item.name,
      type: item.type,
      url: item.url,
      model: item.model,
      key: '',
      hasKey: Boolean(cleanKey || item.sealedKey || item.hasKey),
      ...(cleanKey
        ? { keyPreview: maskClientApiKey(cleanKey) }
        : item.keyPreview
          ? { keyPreview: item.keyPreview }
          : {}),
      keepExistingKey: true,
      backupKeys: (item.backupKeys || []).map((b) => {
        const bk = sanitizeClientApiKey(b.key || '');
        return {
          ...(b.id ? { id: b.id } : {}),
          label: b.label,
          key: '',
          ...(bk
            ? { keyPreview: maskClientApiKey(bk) }
            : b.keyPreview
              ? { keyPreview: b.keyPreview }
              : {}),
          exhausted: Boolean(b.exhausted),
          ...(b.enabled !== undefined ? { enabled: b.enabled } : {}),
          ...(b.priority !== undefined ? { priority: b.priority } : {}),
          ...(b.weight !== undefined ? { weight: b.weight } : {}),
        };
      }),
      enabled: Boolean(item.enabled),
      priority: item.priority,
      ...(item.decryptionError ? { decryptionError: true } : {}),
      ...(item.configurationIssue ? { configurationIssue: item.configurationIssue } : {}),
      ...(item.needsMigrationToV2 ? { needsMigrationToV2: true } : {}),
      ...(item.recoveredVia ? { recoveredVia: item.recoveredVia } : {}),
      ...(item.legacyFormat ? { legacyFormat: item.legacyFormat } : {}),
      ...(item.recoveryStatus ? { recoveryStatus: item.recoveryStatus } : {}),
    };
  });
}

export function stripSecretsForRequest(
  list: SavedProviderRecord[]
): SavedProviderRecord[] {
  return list.map((item) => ({
    name: item.name,
    type: item.type,
    url: item.url,
    model: item.model,
    key: '',
    keepExistingKey: true,
    hasKey: Boolean(item.key || item.sealedKey || item.hasKey),
    ...(item.decryptionError ? { decryptionError: true } : {}),
    ...(item.configurationIssue ? { configurationIssue: item.configurationIssue } : {}),
    backupKeys: [],
    enabled: Boolean(item.enabled),
    priority: item.priority,
  }));
}

function parseStoredProviderArray(raw: string | null): SavedProviderRecord[] {
  if (!raw) return [];
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((item) => item && typeof item === 'object' && item.name && item.url && item.model)
    .map((item) => {
      const legacyKey = sanitizeClientApiKey(item.key || '');
      const rawUrl = String(item.url).trim().slice(0, 500);
      const migratedUrl = /^https:\/\/models\.inference\.ai\.azure\.com(?:\/|$)/i.test(rawUrl)
        ? 'https://models.github.ai/inference/chat/completions'
        : rawUrl;
      const rawBackups = Array.isArray(item.backupKeys)
        ? (item.backupKeys as BackupKeyEntry[])
        : [];
      const sanitizedMetaBackups: BackupKeyEntry[] = rawBackups
        .filter((b) => b && typeof b === 'object')
        .slice(0, MAX_BACKUP_KEYS_PER_PROVIDER)
        .map((b, idx) => {
          const legacyBk = sanitizeClientApiKey(b.key || '');
          return {
            ...(typeof b.id === 'string' && b.id.trim()
              ? { id: b.id.trim().slice(0, 80) }
              : {}),
            label: String(b.label || `Respaldo ${idx + 1}`).trim().slice(0, 60),
            key: '',
            ...(legacyBk
              ? { keyPreview: maskClientApiKey(legacyBk) }
              : typeof b.keyPreview === 'string' && b.keyPreview
                ? { keyPreview: b.keyPreview }
                : {}),
            exhausted: Boolean(b.exhausted),
            ...(typeof b.enabled === 'boolean' ? { enabled: b.enabled } : {}),
            ...(typeof b.priority === 'number' ? { priority: b.priority } : {}),
            ...(typeof b.weight === 'number' ? { weight: b.weight } : {}),
          };
        });
      return {
        name: String(item.name).trim().slice(0, 80),
        type: (item.type || 'auto') as ProviderType,
        url: migratedUrl,
        model: String(item.model).trim().slice(0, 160),
        key: '',
        hasKey: Boolean(legacyKey || item.hasKey),
        ...(legacyKey
          ? { keyPreview: maskClientApiKey(legacyKey) }
          : typeof item.keyPreview === 'string' && item.keyPreview
            ? { keyPreview: item.keyPreview }
            : {}),
        keepExistingKey: true,
        backupKeys: sanitizedMetaBackups,
        enabled: item.enabled !== false,
        priority: Math.max(1, Math.min(999, Math.round(Number(item.priority) || 100))),
        ...(item.decryptionError ? { decryptionError: true } : {}),
        ...(typeof item.configurationIssue === 'string' && item.configurationIssue
          ? { configurationIssue: item.configurationIssue }
          : {}),
      };
    });
}

export function loadLocalProviders(ownerUid?: string): SavedProviderRecord[] {
  try {
    const cleanUid = String(ownerUid || '').trim();
    if (cleanUid && cleanUid !== 'local') {
      const scoped = window.localStorage.getItem(getScopedStorageKey(cleanUid));
      if (scoped !== null) {
        return parseStoredProviderArray(scoped);
      }
      // Migrate legacy unscoped cache only if it did not belong to another user
      const lastOwner = getStoredProviderOwnerUid();
      if (!lastOwner || lastOwner === cleanUid || lastOwner === 'local') {
        return parseStoredProviderArray(window.localStorage.getItem(STORAGE_KEY));
      }
      return [];
    }
    return parseStoredProviderArray(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    return [];
  }
}

export function saveLocalProviders(
  list: SavedProviderRecord[],
  ownerUid?: string
): void {
  try {
    const cleanUid = String(ownerUid || '').trim();
    const targetKey = getScopedStorageKey(cleanUid);
    const sanitized = stripSecretsFromProviders(list);
    window.localStorage.setItem(targetKey, JSON.stringify(sanitized));
    if (cleanUid) {
      window.localStorage.setItem(STORAGE_OWNER_KEY, cleanUid);
    }
  } catch {
    // Ignore storage quota/private mode errors
  }
}

export function clearLocalProviders(ownerUid?: string): void {
  try {
    const cleanUid = String(ownerUid || '').trim();
    window.localStorage.removeItem(getScopedStorageKey(cleanUid));
    if (!cleanUid || getStoredProviderOwnerUid() === cleanUid) {
      window.localStorage.removeItem(STORAGE_OWNER_KEY);
    }
  } catch {
    // Ignore storage quota/private mode errors
  }
}

export function upsertLocalProvider(
  currentList: SavedProviderRecord[],
  input: {
    name: string;
    oldName?: string;
    type: ProviderType;
    url: string;
    model: string;
    key?: string;
    sealedKey?: string;
    backupKeys?: BackupKeyEntry[];
    keepExistingKey?: boolean;
    clearKey?: boolean;
    enabled: boolean;
    priority: number;
  },
  ownerUid?: string
): { list: SavedProviderRecord[]; saved: SavedProviderRecord } {
  const cleanName = input.name.trim().slice(0, 80);
  const prev = currentList.find(
    (p) => p.name === (input.oldName?.trim() || cleanName)
  );
  const getOrigin = (raw: string) => {
    try {
      return new URL(raw.trim()).origin.toLowerCase();
    } catch {
      return '';
    }
  };
  const domainChanged = Boolean(
    prev && getOrigin(prev.url) && getOrigin(input.url) !== getOrigin(prev.url)
  );
  const explicitClear = Boolean(input.clearKey);
  const cleanInputKey = sanitizeClientApiKey(input.key || '');
  const cleanInputSealedKey =
    !domainChanged &&
    !explicitClear &&
    typeof input.sealedKey === 'string' &&
    input.sealedKey.trim()
      ? input.sealedKey.trim()
      : undefined;
  const preserveExisting =
    !domainChanged &&
    !explicitClear &&
    !cleanInputKey &&
    !cleanInputSealedKey &&
    (Boolean(input.keepExistingKey) || input.key === undefined);
  const resolvedKey =
    domainChanged || explicitClear
      ? ''
      : cleanInputKey || (preserveExisting ? prev?.key || '' : '');
  const resolvedSealedKey =
    domainChanged || explicitClear || cleanInputKey
      ? undefined
      : cleanInputSealedKey || (preserveExisting ? prev?.sealedKey : undefined);
  const resolvedBackups =
    domainChanged || explicitClear
      ? []
      : sanitizeBackupKeys(
          input.backupKeys !== undefined ? input.backupKeys : prev?.backupKeys,
          resolvedKey
        );
  const preservedDecryptionError =
    preserveExisting && !cleanInputKey && !cleanInputSealedKey
      ? prev?.decryptionError
      : undefined;
  const preservedConfigIssue =
    preservedDecryptionError ? prev?.configurationIssue : undefined;

  const saved: SavedProviderRecord = {
    name: cleanName,
    type: input.type || 'auto',
    url: input.url.trim().slice(0, 500),
    model: input.model.trim().slice(0, 160),
    key: resolvedKey.slice(0, 500),
    ...(resolvedSealedKey ? { sealedKey: resolvedSealedKey } : {}),
    hasKey: Boolean(
      resolvedKey || resolvedSealedKey || (preserveExisting && prev?.hasKey)
    ),
    ...(preservedDecryptionError ? { decryptionError: true } : {}),
    ...(preservedConfigIssue ? { configurationIssue: preservedConfigIssue } : {}),
    backupKeys: resolvedBackups,
    enabled: Boolean(input.enabled),
    priority: Math.max(1, Math.min(999, Math.round(Number(input.priority) || 100))),
  };
  const filtered = currentList.filter(
    (p) => p.name !== cleanName && (!input.oldName || p.name !== input.oldName.trim())
  );
  const next = [...filtered, saved].sort(
    (a, b) => a.priority - b.priority || a.name.localeCompare(b.name)
  );
  saveLocalProviders(next, ownerUid);
  return { list: next, saved };
}

export function rotateLocalProviderKey(
  currentList: SavedProviderRecord[],
  name: string,
  options: {
    newKey?: string;
    backupIndex?: number;
    label?: string;
    archiveOldKey?: boolean;
    markOldExhausted?: boolean;
    reactivateBackupIndex?: number;
    deleteBackupIndex?: number;
  },
  fallbackMeta?: {
    type: ProviderType;
    url: string;
    model: string;
    enabled: boolean;
    priority: number;
  },
  ownerUid?: string
): { list: SavedProviderRecord[]; updated: SavedProviderRecord | null } {
  const existing = currentList.find((p) => p.name === name);
  const base: SavedProviderRecord | null = existing
    ? { ...existing, backupKeys: [...(existing.backupKeys || [])] }
    : fallbackMeta
      ? {
          name,
          type: fallbackMeta.type,
          url: fallbackMeta.url,
          model: fallbackMeta.model,
          key: '',
          backupKeys: [],
          enabled: fallbackMeta.enabled,
          priority: fallbackMeta.priority,
        }
      : null;

  if (!base) {
    return { list: currentList, updated: null };
  }

  const backups = [...base.backupKeys];

  if (typeof options.deleteBackupIndex === 'number') {
    if (
      options.deleteBackupIndex >= 0 &&
      options.deleteBackupIndex < backups.length
    ) {
      backups.splice(options.deleteBackupIndex, 1);
    }
    base.backupKeys = backups;
  } else if (typeof options.reactivateBackupIndex === 'number') {
    const target = backups[options.reactivateBackupIndex];
    if (target) {
      backups[options.reactivateBackupIndex] = { ...target, exhausted: false };
    }
    base.backupKeys = backups;
  } else if (typeof options.backupIndex === 'number') {
    const chosen = backups[options.backupIndex];
    if (!chosen) return { list: currentList, updated: null };
    backups.splice(options.backupIndex, 1);
    const oldKey = sanitizeClientApiKey(base.key);
    const oldSealedKey = base.sealedKey;
    if ((oldKey || oldSealedKey) && options.archiveOldKey !== false) {
      backups.unshift({
        label: options.markOldExhausted ? 'Anterior (agotada)' : 'Anterior',
        key: oldKey,
        ...(oldSealedKey && !oldKey ? { sealedKey: oldSealedKey } : {}),
        exhausted: Boolean(options.markOldExhausted),
      });
    }
    base.key = sanitizeClientApiKey(chosen.key);
    base.sealedKey = !base.key ? chosen.sealedKey : undefined;
    base.hasKey = Boolean(base.key || base.sealedKey);
    base.backupKeys = sanitizeBackupKeys(backups, base.key);
    base.enabled = true;
  } else if (options.newKey) {
    const cleanNew = sanitizeClientApiKey(options.newKey);
    if (!cleanNew) return { list: currentList, updated: null };
    const oldKey = sanitizeClientApiKey(base.key);
    const oldSealedKey = base.sealedKey;
    if ((oldKey || oldSealedKey) && oldKey !== cleanNew && options.archiveOldKey !== false) {
      backups.unshift({
        label:
          options.label?.trim() ||
          (options.markOldExhausted ? 'Anterior (agotada)' : 'Respaldo'),
        key: oldKey,
        ...(oldSealedKey && !oldKey ? { sealedKey: oldSealedKey } : {}),
        exhausted: Boolean(options.markOldExhausted),
      });
    }
    base.key = cleanNew;
    base.sealedKey = undefined;
    base.hasKey = true;
    base.backupKeys = sanitizeBackupKeys(backups, base.key);
    base.enabled = true;
  }

  const next = currentList.filter((p) => p.name !== name);
  next.push(base);
  next.sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
  saveLocalProviders(next, ownerUid);
  return { list: next, updated: base };
}

export function deleteLocalProvider(
  currentList: SavedProviderRecord[],
  name: string,
  ownerUid?: string
): SavedProviderRecord[] {
  const next = currentList.filter((p) => p.name !== name);
  saveLocalProviders(next, ownerUid);
  return next;
}

export function mergeProviderLists(
  cloudList: SavedProviderRecord[],
  localList: SavedProviderRecord[],
  ownerUid?: string
): { merged: SavedProviderRecord[]; toUploadToCloud: SavedProviderRecord[] } {
  const byName = new Map<string, SavedProviderRecord>();
  for (const item of cloudList) {
    byName.set(item.name, item);
  }
  const toUploadToCloud: SavedProviderRecord[] = [];
  for (const localItem of localList) {
    const cloudItem = byName.get(localItem.name);
    if (!cloudItem) {
      const isLocal =
        localItem.type === 'ollama' ||
        isKeyOptionalProviderUrl(localItem.url);
      if (localItem.key || localItem.backupKeys.length > 0 || isLocal) {
        byName.set(localItem.name, localItem);
        toUploadToCloud.push(localItem);
      }
    } else {
      const mergedPrimary = cloudItem.key || localItem.key;
      const mergedSealedPrimary = mergedPrimary
        ? undefined
        : cloudItem.sealedKey || localItem.sealedKey;
      const cloudBackups = cloudItem.backupKeys || [];
      const localBackups = localItem.backupKeys || [];
      const localMap = new Map(
        localBackups.map((b) => [
          sanitizeClientApiKey(b.key) || b.sealedKey || b.id || b.label,
          b,
        ])
      );
      const enrichedCloudBackups = cloudBackups.map((cb) => {
        const lookupKey =
          sanitizeClientApiKey(cb.key) || cb.sealedKey || cb.id || cb.label;
        const lb = localMap.get(lookupKey);
        if (!lb) return cb;
        return {
          ...cb,
          id: cb.id || lb.id,
          enabled: cb.enabled ?? lb.enabled,
          priority: cb.priority ?? lb.priority,
          weight: cb.weight ?? lb.weight,
        };
      });
      const combinedBackups = sanitizeBackupKeys(
        [...enrichedCloudBackups, ...localBackups],
        mergedPrimary
      );
      const cloudHasAnyPrimary = Boolean(cloudItem.key || cloudItem.sealedKey);
      const cloudUnreadable = Boolean(
        cloudItem.decryptionError || cloudItem.legacyPendingRecovery
      );
      const needsCloudUpdate =
        (!cloudUnreadable && !cloudHasAnyPrimary && Boolean(localItem.key)) ||
        (!cloudUnreadable && combinedBackups.length > cloudBackups.length);
      const updated: SavedProviderRecord = {
        ...cloudItem,
        key: mergedPrimary,
        ...(mergedSealedPrimary ? { sealedKey: mergedSealedPrimary } : { sealedKey: undefined }),
        hasKey: Boolean(
          mergedPrimary || mergedSealedPrimary || cloudItem.hasKey || localItem.hasKey
        ),
        backupKeys: combinedBackups,
        ...(cloudItem.decryptionError && !localItem.key
          ? {
              decryptionError: true,
              configurationIssue: cloudItem.configurationIssue,
            }
          : {
              decryptionError: undefined,
              configurationIssue: undefined,
            }),
        ...(localItem.key
          ? {
              legacyPendingRecovery: undefined,
              needsLegacyUpgrade: undefined,
            }
          : {}),
      };
      byName.set(localItem.name, updated);
      if (needsCloudUpdate) {
        toUploadToCloud.push(updated);
      }
    }
  }
  const merged = Array.from(byName.values()).sort(
    (a, b) => a.priority - b.priority || a.name.localeCompare(b.name)
  );
  saveLocalProviders(merged, ownerUid);
  return { merged, toUploadToCloud };
}
