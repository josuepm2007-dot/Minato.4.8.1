let memorySessionToken: string | null = null;
let memoryCsrfToken: string | null = null;
let currentBootId: string | null = null;
let syncedBootId: string | null = null;
let sessionPromise: Promise<{ token: string; csrfToken: string; bootId: string | null }> | null = null;
let recoveryPromise: Promise<void> | null = null;
let consumedInitialMeta = false;
let activeOwnerUid: string | null = null;
let sessionBoundUid: string | null = null;
let firebaseTokenProvider: ((forceRefresh?: boolean) => Promise<string | null>) | null = null;

type BootIdChangeListener = (ctx: { prevBootId: string | null; nextBootId: string }) => void;
type ZkVaultRefreshListener = (reason: string) => void;

const bootIdChangeListeners = new Set<BootIdChangeListener>();
const zkVaultRefreshListeners = new Set<ZkVaultRefreshListener>();

export function subscribeBootIdChange(listener: BootIdChangeListener): () => void {
  bootIdChangeListeners.add(listener);
  return () => {
    bootIdChangeListeners.delete(listener);
  };
}

function emitBootIdChanged(prevBootId: string | null, nextBootId: string): void {
  for (const listener of bootIdChangeListeners) {
    try {
      listener({ prevBootId, nextBootId });
    } catch {
      // ignore listener errors
    }
  }
}

export function subscribeZkVaultRefresh(listener: ZkVaultRefreshListener): () => void {
  zkVaultRefreshListeners.add(listener);
  return () => {
    zkVaultRefreshListeners.delete(listener);
  };
}

export function notifyZkVaultRefresh(reason: string): void {
  for (const listener of zkVaultRefreshListeners) {
    try {
      listener(reason);
    } catch {
      // ignore listener errors
    }
  }
}

export function setClientOwnerUid(uid: string | null): void {
  const next = uid && uid.trim() ? uid.trim() : null;
  if (next !== activeOwnerUid) {
    activeOwnerUid = next;
    if (next !== sessionBoundUid) {
      memorySessionToken = null;
      memoryCsrfToken = null;
    }
  }
}

export function registerFirebaseTokenProvider(
  provider: ((forceRefresh?: boolean) => Promise<string | null>) | null
): void {
  firebaseTokenProvider = provider;
}

export async function exchangeFirebaseIdToken(
  idToken: string
): Promise<{ token: string; csrfToken: string; uid: string; bootId: string | null }> {
  const res = await fetch('/api/auth/firebase', {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'MinatoStudio',
    },
    body: JSON.stringify({ idToken }),
  });
  const data = await readJsonResponse<{
    token?: string;
    csrfToken?: string;
    uid?: string;
    bootId?: string;
  }>(res, 'No se pudo autenticar la sesión de Firebase.');
  if (!data.token) {
    throw new Error('El servidor no devolvió token de sesión autenticado.');
  }
  const prevBootId = currentBootId;
  const nextBootId =
    data.bootId?.trim() || res.headers.get('X-Minato-Boot-Id')?.trim() || currentBootId;
  const bootChanged = Boolean(nextBootId && prevBootId && nextBootId !== prevBootId);
  if (bootChanged) {
    syncedBootId = null;
  }
  if (nextBootId) currentBootId = nextBootId;
  if (bootChanged && nextBootId) {
    emitBootIdChanged(prevBootId, nextBootId);
  }
  memorySessionToken = data.token;
  memoryCsrfToken = data.csrfToken || '';
  sessionBoundUid = data.uid || activeOwnerUid;
  if (data.uid) {
    activeOwnerUid = data.uid;
  }
  return {
    token: memorySessionToken,
    csrfToken: memoryCsrfToken,
    uid: sessionBoundUid || '',
    bootId: currentBootId,
  };
}

export async function clearFirebaseSession(): Promise<void> {
  try {
    await fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        ...(memorySessionToken ? { 'X-Minato-Session': memorySessionToken } : {}),
        ...(memoryCsrfToken ? { 'X-Minato-CSRF': memoryCsrfToken } : {}),
      },
    });
  } catch {
    // ignore offline logout cleanup errors
  }
  firebaseTokenProvider = null;
  activeOwnerUid = null;
  sessionBoundUid = null;
  clearClientSession();
}

export type ProviderRecoveryReason =
  | 'initial'
  | 'boot_changed'
  | 'session_401'
  | 'pre_task';

type ProviderRecoveryHandler = (ctx: {
  bootId: string | null;
  reason: ProviderRecoveryReason;
}) => Promise<void>;

let providerRecoveryHandler: ProviderRecoveryHandler | null = null;

const NEEDS_PROVIDER_GATE_RE =
  /^\/api\/(?:chat\/stream|global-chat\/stream|global-chat\/routing-preview|agent\/|media\/generate|intelligence\/repair|providers\/(?:test|models|discover|rotate-key)|providers\/[^/]+\/keys)/;

export function registerProviderRecoveryHandler(
  handler: ProviderRecoveryHandler | null
): void {
  providerRecoveryHandler = handler;
}

export function markBootSynced(bootId?: string | null): void {
  const effective = bootId ?? currentBootId;
  if (effective) {
    syncedBootId = effective;
  }
}

export function resetBootSyncState(): void {
  syncedBootId = null;
}

export function getCurrentBootId(): string | null {
  return currentBootId;
}

export async function ensureProvidersRecovered(
  reason: ProviderRecoveryReason = 'pre_task'
): Promise<void> {
  if (!providerRecoveryHandler) return;
  if (currentBootId && syncedBootId === currentBootId && reason !== 'initial') {
    return;
  }
  if (!recoveryPromise) {
    recoveryPromise = (async () => {
      try {
        await providerRecoveryHandler?.({
          bootId: currentBootId,
          reason,
        });
      } finally {
        recoveryPromise = null;
      }
    })();
  }
  return recoveryPromise;
}

function readBootChallengeFromDom(): string {
  if (typeof document === 'undefined' || consumedInitialMeta) return '';
  const el = document.querySelector('meta[name="minato-boot-challenge"]');
  const content = el?.getAttribute('content')?.trim() || '';
  if (content) {
    consumedInitialMeta = true;
  }
  return content;
}

async function fetchFreshBootChallenge(skipDom = false): Promise<string> {
  if (!skipDom) {
    const fromDom = readBootChallengeFromDom();
    if (fromDom) return fromDom;
  }

  const pageRes = await fetch('/', {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: {
      Accept: 'text/html',
      'Cache-Control': 'no-store',
    },
  });
  if (!pageRes.ok) {
    throw new Error(`No se pudo obtener desafío de sesión (HTTP ${pageRes.status}).`);
  }
  const html = await pageRes.text();
  const match = html.match(
    /<meta\s+name=["']minato-boot-challenge["']\s+content=["']([^"']+)["']/i
  );
  if (!match?.[1]) {
    throw new Error('Desafío de sesión no encontrado en el servidor.');
  }
  return match[1].trim();
}

async function postBootSession(challenge: string): Promise<Response> {
  return fetch('/api/auth/session', {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'MinatoStudio',
    },
    body: JSON.stringify({ challenge }),
  });
}

async function fetchSessionToken(
  forceRefresh = false
): Promise<{ token: string; csrfToken: string; bootId: string | null }> {
  const uidMismatch = Boolean(activeOwnerUid && sessionBoundUid !== activeOwnerUid);
  if (memorySessionToken && memoryCsrfToken && !forceRefresh && !uidMismatch) {
    return {
      token: memorySessionToken,
      csrfToken: memoryCsrfToken,
      bootId: currentBootId,
    };
  }
  if (!sessionPromise || forceRefresh || uidMismatch) {
    sessionPromise = (async () => {
      if (firebaseTokenProvider) {
        let lastFirebaseErr: unknown;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const idToken = await firebaseTokenProvider(
              attempt > 0 || forceRefresh || uidMismatch
            );
            if (idToken) {
              const exchanged = await exchangeFirebaseIdToken(idToken);
              return {
                token: exchanged.token,
                csrfToken: exchanged.csrfToken,
                bootId: exchanged.bootId,
              };
            }
          } catch (err) {
            lastFirebaseErr = err;
            if (attempt === 0) {
              await new Promise((r) => setTimeout(r, 350));
            }
          }
        }
        // CRITICAL: Never silently downgrade a signed-in Firebase user to an anonymous 'local'
        // boot session — doing so exposes the wrong workspace and marks every real project remote_only.
        if (activeOwnerUid && activeOwnerUid !== 'local') {
          throw lastFirebaseErr instanceof Error
            ? lastFirebaseErr
            : new Error(
                'La sesión autenticada está renovándose. Reintenta en unos segundos.'
              );
        }
      }

      let lastErr: unknown;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const challenge = await fetchFreshBootChallenge(attempt > 0 || forceRefresh);
          let res = await postBootSession(challenge);
          if (res.status === 403 && attempt === 0) {
            const freshChallenge = await fetchFreshBootChallenge(true);
            res = await postBootSession(freshChallenge);
          }
          if (!res.ok) {
            throw new Error(`No se pudo inicializar sesión segura (HTTP ${res.status}).`);
          }
          const data = (await res.json()) as {
            token?: string;
            csrfToken?: string;
            bootId?: string;
          };
          if (!data.token) {
            throw new Error('El servidor no devolvió token de sesión.');
          }
          const prevBootId = currentBootId;
          const nextBootId =
            data.bootId?.trim() ||
            res.headers.get('X-Minato-Boot-Id')?.trim() ||
            currentBootId;
          const bootChanged = Boolean(nextBootId && prevBootId && nextBootId !== prevBootId);
          if (bootChanged) {
            syncedBootId = null;
          }
          if (nextBootId) {
            currentBootId = nextBootId;
          }
          if (bootChanged && nextBootId) {
            emitBootIdChanged(prevBootId, nextBootId);
          }
          memorySessionToken = data.token;
          memoryCsrfToken = data.csrfToken || '';
          sessionBoundUid = null;
          return {
            token: data.token,
            csrfToken: memoryCsrfToken,
            bootId: currentBootId,
          };
        } catch (err) {
          lastErr = err;
          if (attempt === 0) {
            await new Promise((r) => setTimeout(r, 400));
          }
        }
      }
      throw lastErr instanceof Error
        ? lastErr
        : new Error('No se pudo inicializar sesión segura.');
    })().finally(() => {
      sessionPromise = null;
    });
  }
  return sessionPromise;
}

export function clearClientSession(): void {
  memorySessionToken = null;
  memoryCsrfToken = null;
  sessionBoundUid = null;
  syncedBootId = null;
}

export async function apiFetch(
  input: string,
  init: RequestInit = {}
): Promise<Response> {
  const needsGate = NEEDS_PROVIDER_GATE_RE.test(input);
  const { token, csrfToken } = await fetchSessionToken(false);

  if (needsGate) {
    await ensureProvidersRecovered('pre_task');
  }

  const buildHeaders = (sessToken: string, sessCsrf: string) => {
    const headers = new Headers(init.headers);
    headers.set('X-Minato-Session', sessToken);
    if (sessCsrf) headers.set('X-Minato-CSRF', sessCsrf);
    if (activeOwnerUid && !headers.has('X-Minato-Uid')) {
      headers.set('X-Minato-Uid', activeOwnerUid);
    }
    return headers;
  };

  let res = await fetch(input, {
    ...init,
    credentials: 'same-origin',
    headers: buildHeaders(token, csrfToken),
  });

  const prevBootId = currentBootId;
  const respBootId = res.headers.get('X-Minato-Boot-Id')?.trim();
  const bootChanged = Boolean(respBootId && prevBootId && respBootId !== prevBootId);
  if (respBootId) {
    currentBootId = respBootId;
    if (bootChanged) {
      syncedBootId = null;
      emitBootIdChanged(prevBootId, respBootId);
    }
  }

  if (
    res.status === 401 ||
    (res.status === 403 && activeOwnerUid && firebaseTokenProvider && !input.startsWith('/api/auth/'))
  ) {
    const refreshed = await fetchSessionToken(true);
    if (
      !input.startsWith('/api/providers/sync') &&
      !input.startsWith('/api/auth/')
    ) {
      await ensureProvidersRecovered('session_401');
    }
    res = await fetch(input, {
      ...init,
      credentials: 'same-origin',
      headers: buildHeaders(refreshed.token, refreshed.csrfToken),
    });
    const retryBootId = res.headers.get('X-Minato-Boot-Id')?.trim();
    if (retryBootId) currentBootId = retryBootId;
  } else if (
    bootChanged &&
    !input.startsWith('/api/providers/sync') &&
    !input.startsWith('/api/auth/')
  ) {
    await ensureProvidersRecovered('boot_changed');
    if (needsGate && res.status === 400) {
      res = await fetch(input, {
        ...init,
        credentials: 'same-origin',
        headers: buildHeaders(token, csrfToken),
      });
    }
  }

  return res;
}

export type ClientApprovalScope =
  | 'agent_apply'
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

export async function fetchAuthenticatedBlobUrl(url: string): Promise<string> {
  const res = await apiFetch(url);
  if (!res.ok) {
    throw new Error(`No se pudo cargar recurso (${res.status}).`);
  }
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}

export async function requestServerApproval(
  scope: ClientApprovalScope,
  payload: unknown
): Promise<string> {
  const res = await apiFetch('/api/approvals/confirm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope, payload }),
  });
  const data = await readJsonResponse<{ approvalToken?: string }>(
    res,
    'No se pudo obtener aprobación del servidor.'
  );
  if (!data.approvalToken) {
    throw new Error('Token de aprobación faltante.');
  }
  return data.approvalToken;
}

export async function readJsonResponse<T = Record<string, unknown>>(
  res: Response,
  fallbackMessage = 'Error en la comunicación con el servidor.'
): Promise<T> {
  const raw = await res.text();
  const trimmed = raw.trim();

  if (!trimmed) {
    if (!res.ok) {
      throw new Error(`${fallbackMessage} (HTTP ${res.status})`);
    }
    return {} as T;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const looksLikeHtml =
      trimmed.startsWith('<') || trimmed.toLowerCase().includes('<!doctype');
    if (looksLikeHtml) {
      throw new Error(
        `El servidor devolvió una respuesta HTML inesperada (HTTP ${res.status}). Si el servidor se estaba reiniciando, intenta nuevamente en unos segundos.`
      );
    }
    throw new Error(
      `Respuesta no válida del servidor (HTTP ${res.status}): ${trimmed.slice(0, 180)}`
    );
  }

  if (!res.ok) {
    const errMsg =
      parsed &&
      typeof parsed === 'object' &&
      'error' in parsed &&
      typeof (parsed as { error?: unknown }).error === 'string'
        ? (parsed as { error: string }).error
        : `${fallbackMessage} (HTTP ${res.status})`;
    throw new Error(errMsg);
  }

  return parsed as T;
}
