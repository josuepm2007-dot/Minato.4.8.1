import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable } from 'node:stream';

const NATIVE_FETCH = globalThis.fetch;

export function isPrivateOrReservedIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, '').split('%')[0];
  const version = net.isIP(clean);
  if (version === 4) {
    const parts = clean.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (version === 6) {
    const lower = clean.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('::ffff:')) {
      return isPrivateOrReservedIp(lower.slice(7));
    }
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
    if (
      lower.startsWith('fe8') ||
      lower.startsWith('fe9') ||
      lower.startsWith('fea') ||
      lower.startsWith('feb')
    ) {
      return true;
    }
    return false;
  }
  return true;
}

export function isBlockedHostname(host: string): boolean {
  const clean = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    clean === 'localhost' ||
    clean === '127.0.0.1' ||
    clean === '::1' ||
    clean === '0.0.0.0' ||
    clean.endsWith('.local') ||
    clean.endsWith('.internal') ||
    clean.endsWith('.localhost')
  ) {
    return true;
  }
  if (net.isIP(clean)) {
    return isPrivateOrReservedIp(clean);
  }
  return false;
}

export function isLocalLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '127.0.0.1' || host === '::1';
  } catch {
    return false;
  }
}

export function normalizeProviderOrigin(rawUrl: string): string {
  const clean = String(rawUrl || '').trim();
  if (!clean) {
    throw new Error('La URL del proveedor es obligatoria.');
  }
  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    throw new Error('La URL del proveedor no es válida.');
  }
  const port = parsed.port ? `:${parsed.port}` : '';
  return `${parsed.protocol.toLowerCase()}//${parsed.hostname.toLowerCase()}${port}`;
}

export function detectUnreplacedEndpointPlaceholder(rawUrl: string): string | null {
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
    return `La URL de Cloudflare Workers AI todavía contiene el marcador "${token || 'ACCOUNT_ID'}" sin reemplazar. Sustitúyelo por tu Account ID real de Cloudflare y usa el endpoint completo .../ai/v1/chat/completions.`;
  }
  if (token) {
    return `La URL del endpoint contiene un marcador de plantilla sin reemplazar ("${token}"). Reemplázalo por el valor real antes de continuar.`;
  }
  return null;
}

export function validateEndpointUrl(rawUrl: string, _allowLocal = false): string {
  const clean = String(rawUrl || '').trim();
  if (!clean) {
    throw new Error('La URL del proveedor es obligatoria.');
  }
  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    throw new Error('El endpoint debe utilizar HTTPS.');
  }
  if (!parsed.host || parsed.username || parsed.password) {
    throw new Error('Endpoint inválido o con credenciales incrustadas.');
  }

  const host = parsed.hostname.toLowerCase();
  const unwrapped = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (host === '0.0.0.0' || host === '169.254.169.254' || host.startsWith('169.254.')) {
    throw new Error('Host de endpoint restringido.');
  }

  const isLocalHost = isLocalLoopbackUrl(clean);
  if (parsed.protocol === 'http:' && isLocalHost) {
    const placeholderErr = detectUnreplacedEndpointPlaceholder(clean);
    if (placeholderErr) throw new Error(placeholderErr);
    return clean;
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('El endpoint debe utilizar HTTPS.');
  }
  if (
    isLocalHost ||
    isBlockedHostname(host) ||
    (net.isIP(unwrapped) !== 0 && isPrivateOrReservedIp(unwrapped))
  ) {
    throw new Error('No se permiten direcciones privadas o locales en endpoints HTTPS.');
  }
  const placeholderErr = detectUnreplacedEndpointPlaceholder(clean);
  if (placeholderErr) {
    throw new Error(placeholderErr);
  }
  return clean;
}

export interface SafeResolvedTarget {
  url: string;
  parsed: URL;
  pinnedAddress?: string;
  pinnedFamily?: 4 | 6;
}

export async function resolveAndValidateOutboundTarget(
  rawUrl: string,
  allowLocal = false
): Promise<SafeResolvedTarget> {
  const validated = validateEndpointUrl(rawUrl, allowLocal);
  const parsed = new URL(validated);
  const host = parsed.hostname.toLowerCase();
  const unwrapped = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;

  if (isLocalLoopbackUrl(validated)) {
    if (allowLocal && parsed.protocol === 'http:') {
      const family: 4 | 6 = unwrapped === '::1' ? 6 : 4;
      const pinnedAddress = unwrapped === 'localhost' ? '127.0.0.1' : unwrapped;
      return { url: validated, parsed, pinnedAddress, pinnedFamily: family };
    }
    throw new Error('Dirección loopback restringida para proveedores remotos.');
  }

  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error('Dirección IP privada o reservada bloqueada.');
    }
    return {
      url: validated,
      parsed,
      pinnedAddress: host,
      pinnedFamily: net.isIP(host) === 6 ? 6 : 4,
    };
  }

  const records = await dns.promises.lookup(host, { all: true }).catch(() => []);
  if (!records || records.length === 0) {
    if (host === 'models.inference.ai.azure.com') {
      throw new Error(
        `No se pudo resolver el host remoto: ${host}. Este endpoint heredado de GitHub Models fue dado de baja (GitHub Models fue retirado el 30 de julio de 2026). Usa otro proveedor vigente como Groq, Google Gemini, OpenRouter o Azure AI Foundry.`
      );
    }
    throw new Error(`No se pudo resolver el host remoto: ${host}`);
  }
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new Error(`El dominio ${host} resolvió a una IP privada bloqueada.`);
    }
  }
  const preferred = records.find((r) => r.family === 4) || records[0];
  return {
    url: validated,
    parsed,
    pinnedAddress: preferred.address,
    pinnedFamily: preferred.family === 6 ? 6 : 4,
  };
}

export async function assertSafeOutboundUrl(
  rawUrl: string,
  allowLocal = false
): Promise<string> {
  const resolved = await resolveAndValidateOutboundTarget(rawUrl, allowLocal);
  return resolved.url;
}

const SENSITIVE_OUTBOUND_HEADERS = new Set([
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'cookie',
  'proxy-authorization',
]);

function normalizeHeadersToRecord(initHeaders?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!initHeaders) return out;
  const h = new Headers(initHeaders);
  h.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

function stripSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!SENSITIVE_OUTBOUND_HEADERS.has(k.toLowerCase())) {
      clean[k] = v;
    }
  }
  return clean;
}

function executePinnedHttpRequest(
  target: SafeResolvedTarget,
  method: string,
  headers: Record<string, string>,
  body: Buffer | string | null,
  signal?: AbortSignal
): Promise<Response> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const abortErr = new Error('The operation was aborted.');
      abortErr.name = 'AbortError';
      reject(abortErr);
      return;
    }

    const isHttps = target.parsed.protocol === 'https:';
    const transport = isHttps ? https : http;
    const pinnedIp = target.pinnedAddress;
    const pinnedFamily = target.pinnedFamily || 4;
    const hostname = target.parsed.hostname.replace(/^\[|\]$/g, '');

    const options: https.RequestOptions = {
      protocol: target.parsed.protocol,
      hostname,
      port: target.parsed.port
        ? Number(target.parsed.port)
        : isHttps
          ? 443
          : 80,
      path: `${target.parsed.pathname}${target.parsed.search}`,
      method,
      headers,
      rejectUnauthorized: true,
      servername: hostname,
      lookup: pinnedIp
        ? ((_reqHost, optsOrCb, maybeCb) => {
            const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
            const opts = typeof optsOrCb === 'object' && optsOrCb ? optsOrCb : {};
            if (!cb) return;
            if ((opts as { all?: boolean }).all) {
              (cb as (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void)(
                null,
                [{ address: pinnedIp, family: pinnedFamily }]
              );
            } else {
              (cb as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
                null,
                pinnedIp,
                pinnedFamily
              );
            }
          }) as NonNullable<https.RequestOptions['lookup']>
        : undefined,
    };

    const req = transport.request(options, (res) => {
      const status = res.statusCode || 500;
      const responseHeaders = new Headers();
      for (const [k, val] of Object.entries(res.headers)) {
        if (Array.isArray(val)) {
          for (const item of val) responseHeaders.append(k, item);
        } else if (typeof val === 'string') {
          responseHeaders.set(k, val);
        }
      }

      // Convert Node stream to Web ReadableStream cleanly
      const webBody =
        method === 'HEAD' || status === 204 || status === 304
          ? null
          : (Readable.toWeb(res) as ReadableStream<Uint8Array>);

      resolve(
        new Response(webBody, {
          status,
          statusText: res.statusMessage || '',
          headers: responseHeaders,
        })
      );
    });

    const onAbort = () => {
      req.destroy();
      const abortErr = new Error('The operation was aborted.');
      abortErr.name = 'AbortError';
      reject(abortErr);
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(err);
    });

    req.on('close', () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    });

    if (body !== null && body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

export interface SafeFetchOptions {
  allowLocal?: boolean;
  allowRedirects?: boolean;
  maxRedirects?: number;
}

export async function safeFetch(
  rawUrl: string,
  init: RequestInit = {},
  options: SafeFetchOptions = {}
): Promise<Response> {
  const allowLocal = options.allowLocal === true;
  const allowRedirects = options.allowRedirects ?? false;
  const maxRedirects = Math.max(0, options.maxRedirects ?? 3);

  let currentUrl = rawUrl;
  let currentMethod = (init.method || 'GET').toUpperCase();
  let currentHeaders = normalizeHeadersToRecord(init.headers);
  let currentBody: Buffer | string | null = null;
  if (typeof init.body === 'string') {
    currentBody = init.body;
  } else if (init.body instanceof Uint8Array || Buffer.isBuffer(init.body)) {
    currentBody = Buffer.from(init.body);
  } else if (init.body != null) {
    currentBody = String(init.body);
  }

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const target = await resolveAndValidateOutboundTarget(currentUrl, allowLocal);
    const isMockedGlobalFetch =
      typeof globalThis.fetch === 'function' && globalThis.fetch !== NATIVE_FETCH;
    const res = isMockedGlobalFetch
      ? await globalThis.fetch(target.url, {
          ...init,
          method: currentMethod,
          headers: currentHeaders,
          body:
            typeof currentBody === 'string'
              ? currentBody
              : currentBody
                ? new Uint8Array(currentBody)
                : null,
          redirect: 'manual',
        })
      : await executePinnedHttpRequest(
          target,
          currentMethod,
          currentHeaders,
          currentBody,
          init.signal ?? undefined
        );

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!allowRedirects || !location || hop >= maxRedirects) {
        if (!allowRedirects && location) {
          await res.body?.cancel().catch(() => {});
          throw new Error(
            `Redirección HTTP bloqueada por seguridad (${res.status}) hacia ${location}`
          );
        }
        return res;
      }

      await res.body?.cancel().catch(() => {});
      const nextUrl = new URL(location, target.url).toString();
      const prevOrigin = target.parsed.origin;
      const nextParsed = new URL(nextUrl);

      if (nextParsed.origin !== prevOrigin) {
        currentHeaders = stripSensitiveHeaders(currentHeaders);
      }
      if (res.status === 301 || res.status === 302 || res.status === 303) {
        if (currentMethod !== 'GET' && currentMethod !== 'HEAD') {
          currentMethod = 'GET';
          currentBody = null;
        }
      }
      currentUrl = nextUrl;
      continue;
    }

    return res;
  }

  throw new Error('Demasiadas redirecciones HTTP salientes.');
}
