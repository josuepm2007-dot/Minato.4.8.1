import net from 'node:net';
import { isLocalLoopbackUrl } from './netGuard.ts';
import type { ProviderType } from './types.ts';

export type RuntimeEnvironmentMode = 'local_machine' | 'cloud_run' | 'remote_container';
export type LocalProviderKind = 'lm_studio' | 'ollama';
export type LocalConnectionMode = 'direct_loopback' | 'authenticated_bridge' | 'bridge_required';

export interface RuntimeEnvironmentInfo {
  mode: RuntimeEnvironmentMode;
  isRemoteCloud: boolean;
  reason: string;
}

/**
 * Ports that local AI provider allowlisting MUST NEVER target (internal databases,
 * service control planes, metadata proxies, and MINATO's own backend/dev ports).
 */
const BLOCKED_LOCAL_SERVICE_PORTS = new Set([
  2375, // Docker API unencrypted
  2376, // Docker API TLS
  2379, // etcd client
  2380, // etcd peer
  3000, // MINATO default server
  3306, // MySQL / MariaDB
  5173, // Vite dev server
  5432, // PostgreSQL
  6379, // Redis
  8200, // Vault
  8500, // Consul
  9200, // Elasticsearch
  11211, // Memcached
  27017, // MongoDB
]);

/**
 * Detects whether MINATO is executing on the user's own machine or inside a
 * remote cloud container (such as Google Cloud Run) where 127.0.0.1 does NOT
 * refer to the user's computer.
 */
export function detectRuntimeEnvironment(env: NodeJS.ProcessEnv = process.env): RuntimeEnvironmentInfo {
  const override = String(env.MINATO_RUNTIME_ENV || '').trim().toLowerCase();
  if (override === 'local' || override === 'local_machine') {
    return {
      mode: 'local_machine',
      isRemoteCloud: false,
      reason: 'Configurado explícitamente como entorno local (MINATO_RUNTIME_ENV=local).',
    };
  }
  if (override === 'cloud_run') {
    return {
      mode: 'cloud_run',
      isRemoteCloud: true,
      reason: 'Configurado explícitamente como Cloud Run (MINATO_RUNTIME_ENV=cloud_run).',
    };
  }
  if (override === 'remote' || override === 'remote_container') {
    return {
      mode: 'remote_container',
      isRemoteCloud: true,
      reason: 'Configurado explícitamente como servidor remoto (MINATO_RUNTIME_ENV=remote).',
    };
  }

  if (env.K_SERVICE || env.K_REVISION || env.CLOUD_RUN_JOB) {
    return {
      mode: 'cloud_run',
      isRemoteCloud: true,
      reason: 'Ejecución detectada en Google Cloud Run: 127.0.0.1 apunta al contenedor remoto, no a tu equipo.',
    };
  }

  if (env.DYNO || env.RENDER || env.FLY_APP_NAME || env.RAILWAY_ENVIRONMENT || env.VERCEL) {
    return {
      mode: 'remote_container',
      isRemoteCloud: true,
      reason: 'Ejecución detectada en servidor remoto en la nube: 127.0.0.1 no apunta a tu equipo.',
    };
  }

  if (env.APP_URL) {
    try {
      const host = new URL(env.APP_URL).hostname.toLowerCase();
      if (host.endsWith('.run.app')) {
        return {
          mode: 'cloud_run',
          isRemoteCloud: true,
          reason: 'URL pública en Cloud Run detectada: 127.0.0.1 apunta al contenedor remoto, no a tu equipo.',
        };
      }
      if (host && host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') {
        return {
          mode: 'remote_container',
          isRemoteCloud: true,
          reason: `MINATO se sirve desde host remoto (${host}): 127.0.0.1 no apunta a tu equipo.`,
        };
      }
    } catch {
      // ignore malformed APP_URL
    }
  }

  return {
    mode: 'local_machine',
    isRemoteCloud: false,
    reason: 'Ejecución local detectada: MINATO puede conectarse de forma controlada a LM Studio / Ollama en loopback.',
  };
}

/**
 * Known remote provider names/domains that MUST NEVER benefit from any local loopback exception.
 */
const REMOTE_PROVIDER_NAMES = new Set([
  'groq',
  'gemini',
  'gemini ai studio',
  'openrouter',
  'nvidia nim',
  'cohere',
  'sambanova',
  'siliconflow',
  'scaleway',
  'pollinations',
  'mistral',
  'openai',
  'deepseek',
  'anthropic',
  'cerebras',
  'hugging face',
  'github models',
  'together ai',
  'fireworks ai',
  'deepinfra',
  'hyperbolic',
  'novita ai',
  'nebius ai',
  'xai',
  'perplexity',
  'qwen',
  'moonshot',
  'cloudflare',
  'azure',
]);

export function isExplicitRemoteProviderName(name: string): boolean {
  const lower = String(name || '').trim().toLowerCase();
  if (!lower) return false;
  if (REMOTE_PROVIDER_NAMES.has(lower)) return true;
  return /^(groq|gemini|openrouter|nvidia|cohere|openai|anthropic|mistral|deepseek|sambanova|siliconflow|scaleway|pollinations|cerebras|together|fireworks|deepinfra|hyperbolic|novita|nebius|perplexity|xai)\b/i.test(
    lower
  );
}

export function isLmStudioProvider(
  name: string,
  providerType?: ProviderType | string,
  rawUrl?: string
): boolean {
  if (isExplicitRemoteProviderName(name)) return false;
  const t = String(providerType || '').trim().toLowerCase();
  const n = String(name || '').trim().toLowerCase();
  const u = String(rawUrl || '').trim().toLowerCase();
  if (t === 'lm_studio') return true;
  if (t && t !== 'auto' && t !== 'openai_compatible') return false;
  if (n === 'lm studio' || n === 'lmstudio' || n === 'lm-studio' || n.includes('lm studio') || n.includes('lmstudio')) {
    return true;
  }
  if (u && isLocalLoopbackUrl(u)) {
    try {
      const parsed = new URL(u);
      if (parsed.port === '1234') return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function isOllamaProvider(
  name: string,
  providerType?: ProviderType | string,
  rawUrl?: string
): boolean {
  if (isExplicitRemoteProviderName(name)) return false;
  const t = String(providerType || '').trim().toLowerCase();
  const n = String(name || '').trim().toLowerCase();
  const u = String(rawUrl || '').trim().toLowerCase();
  if (t === 'ollama') return true;
  if (t && t !== 'auto') return false;
  if (n === 'ollama' || n.startsWith('ollama ')) return true;
  if (u && isLocalLoopbackUrl(u)) {
    try {
      const parsed = new URL(u);
      if (parsed.port === '11434' || parsed.pathname.includes('/api/chat')) return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function resolveAuthorizedLocalKind(
  name: string,
  providerType?: ProviderType | string,
  rawUrl?: string
): LocalProviderKind | null {
  if (isExplicitRemoteProviderName(name)) return null;
  if (isOllamaProvider(name, providerType, rawUrl)) return 'ollama';
  if (isLmStudioProvider(name, providerType, rawUrl)) return 'lm_studio';
  return null;
}

export function isAuthorizedLocalProvider(
  name: string,
  providerType?: ProviderType | string,
  rawUrl?: string
): boolean {
  return resolveAuthorizedLocalKind(name, providerType, rawUrl) !== null;
}

function getBlockedSelfPorts(): Set<number> {
  const blocked = new Set<number>(BLOCKED_LOCAL_SERVICE_PORTS);
  const selfPort = Number(process.env.PORT);
  if (Number.isInteger(selfPort) && selfPort > 0 && selfPort <= 65535) {
    blocked.add(selfPort);
  }
  const devPort = Number(process.env.MINATO_PORT);
  if (Number.isInteger(devPort) && devPort > 0 && devPort <= 65535) {
    blocked.add(devPort);
  }
  return blocked;
}

/**
 * Validates that a local AI provider URL strictly obeys the narrow loopback policy:
 * - Only HTTP protocol (no arbitrary schemes or HTTPS to private IPs).
 * - Only exact loopback host (`127.0.0.1`, `localhost`, or `[::1]`).
 * - No embedded credentials, no query parameters, no path traversal.
 * - Port must be explicit/default (1234 for LM Studio, 11434 for Ollama), >= 1024, and NOT a blocked internal/service/self port.
 * - Path must strictly match the provider's allowed API surface.
 */
export function validateLocalProviderUrl(
  rawUrl: string,
  kind: LocalProviderKind
): string {
  const clean = String(rawUrl || '').trim();
  if (!clean) {
    throw new Error('La URL del proveedor local es obligatoria.');
  }
  if (/[\r\n\t]/.test(clean) || clean.includes('..') || /%2e/i.test(clean)) {
    throw new Error('URL local inválida: contiene caracteres o segmentos no permitidos.');
  }

  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    throw new Error('La URL del proveedor local no es válida.');
  }

  if (parsed.protocol !== 'http:') {
    throw new Error(
      `La política para ${kind === 'lm_studio' ? 'LM Studio' : 'Ollama'} local requiere protocolo http:// en loopback.`
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error('No se permiten credenciales incrustadas en la URL del proveedor local.');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('No se permiten parámetros query ni fragmentos en la URL del proveedor local.');
  }

  const rawHost = parsed.hostname.toLowerCase();
  const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    if (net.isIP(host)) {
      throw new Error(
        `Host IP no autorizado (${host}) para proveedor local. Solo se permiten 127.0.0.1, localhost o [::1].`
      );
    }
    throw new Error(
      `Host no autorizado (${host}) para proveedor local. Solo se permiten 127.0.0.1, localhost o [::1].`
    );
  }

  const defaultPort = kind === 'lm_studio' ? 1234 : 11434;
  const port = parsed.port ? Number(parsed.port) : defaultPort;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(
      `Puerto local no permitido (${parsed.port || defaultPort}). Usa un puerto de usuario entre 1024 y 65535 (ej. ${defaultPort}).`
    );
  }
  if (getBlockedSelfPorts().has(port)) {
    throw new Error(
      `El puerto local ${port} está reservado para servicios internos o para el propio servidor MINATO y no puede usarse como proveedor local.`
    );
  }

  const pathname = (parsed.pathname || '/').replace(/\/+$/, '') || '/';
  if (kind === 'lm_studio') {
    const allowedLmPaths = new Set([
      '/',
      '/v1',
      '/v1/models',
      '/v1/chat/completions',
      '/v1/completions',
    ]);
    if (!allowedLmPaths.has(pathname.toLowerCase())) {
      throw new Error(
        `Ruta no autorizada para LM Studio local (${pathname}). Rutas permitidas: /v1, /v1/models o /v1/chat/completions.`
      );
    }
  } else {
    const allowedOllamaPaths = new Set([
      '/',
      '/api',
      '/api/chat',
      '/api/tags',
      '/api/generate',
      '/v1',
      '/v1/models',
      '/v1/chat/completions',
    ]);
    if (!allowedOllamaPaths.has(pathname.toLowerCase())) {
      throw new Error(
        `Ruta no autorizada para Ollama local (${pathname}). Rutas permitidas: /api/chat, /api/tags o /v1/chat/completions.`
      );
    }
  }

  const formattedHost = host === '::1' ? '[::1]' : host;
  const normalizedPath = pathname === '/' ? '' : pathname;
  return `http://${formattedHost}:${port}${normalizedPath}`;
}

/**
 * Normalizes any valid LM Studio local URL into its exact `/v1/models` or `/v1/chat/completions` URL.
 */
export function normalizeLmStudioEndpoint(
  rawUrl: string,
  target: 'chat' | 'models'
): string {
  const validated = validateLocalProviderUrl(rawUrl, 'lm_studio');
  const parsed = new URL(validated);
  const path = target === 'models' ? '/v1/models' : '/v1/chat/completions';
  parsed.pathname = path;
  return parsed.toString();
}

/**
 * Strict gate deciding whether an outbound provider call is allowed to use loopback HTTP.
 * Remote providers ALWAYS return false — even if pointed at 127.0.0.1.
 */
export function canProviderUseLoopback(
  name: string,
  providerType: ProviderType | string,
  rawUrl: string
): boolean {
  const kind = resolveAuthorizedLocalKind(name, providerType, rawUrl);
  if (!kind) return false;
  try {
    validateLocalProviderUrl(rawUrl, kind);
    return true;
  } catch {
    return false;
  }
}

export function buildCloudRunBridgeGuidance(providerName = 'LM Studio'): string {
  return (
    `MINATO se está ejecutando en Cloud Run / servidor remoto, por lo que 127.0.0.1 apunta al contenedor remoto y NO a tu equipo. ` +
    `Para usar ${providerName} sin exponerlo a Internet ni desactivar controles de seguridad: ` +
    `(1) ejecuta MINATO localmente en tu PC, o (2) inicia el puente local autenticado ("scripts/minato-lm-bridge.mjs") con un token temporal generado en Proveedores.`
  );
}
