import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isContextOverflowError, parseTpmWindowHint } from '../contextBudgetManager.ts';
import { redactSecrets } from '../cryptoVault.ts';
import { resolveStudioDataRoot } from '../studioStore.ts';
import type {
  AiErrorCategory,
  BackupKeyEntry,
  KeyHealthRecord,
  KeyStatus,
  ProviderConfig,
  ProviderResilienceSnapshot,
  ResilienceBudgetConfig,
  ResilienceErrorCategory,
  ResilienceEventRecord,
  ResilienceEventType,
  ResilienceOverviewSnapshot,
} from '../types.ts';

function atomicWriteJson(targetPath: string, data: unknown): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp-${crypto.randomUUID()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmpPath, targetPath);
}

function readJsonFile<T>(targetPath: string, fallback: T): T {
  try {
    if (!fs.existsSync(targetPath)) return fallback;
    return JSON.parse(fs.readFileSync(targetPath, 'utf-8')) as T;
  } catch {
    return fallback;
  }
}

export function computeKeyId(rawKey: string, fallbackSlot = 'keyless'): string {
  const clean = String(rawKey || '').trim();
  if (!clean) return `key-${fallbackSlot}`;
  const hash = crypto.createHash('sha256').update(clean).digest('hex').slice(0, 12);
  return `key-${hash}`;
}

export function maskSecretPreview(rawKey: string): string {
  const clean = String(rawKey || '').trim();
  if (!clean) return 'keyless';
  if (clean.length <= 8) return `••••${clean.slice(-2)}`;
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
}

export function parseDurationStringMs(raw: string | null | undefined): number | null {
  const text = String(raw || '').trim();
  if (!text) return null;

  // Pure numeric seconds (e.g. "30" or "12.5")
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const secs = Number(text);
    if (Number.isFinite(secs) && secs >= 0) {
      // Heuristic: if >= 1_700_000_000 it might be epoch seconds
      if (secs > 1_000_000_000) {
        const diff = secs * 1000 - Date.now();
        return diff > 0 ? diff : 1000;
      }
      return Math.round(secs * 1000);
    }
  }

  // Compound durations like "1m30s", "2h5m", "45s", "250ms", "1h"
  const tokenRe = /(\d+(?:\.\d+)?)\s*(ms|seconds|secs|sec|s|minutes|mins|min|m|hours|hrs|hr|h|days|d)(?=\d|\s|$|[^a-zA-Z])/gi;
  let totalMs = 0;
  let matched = false;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(text)) !== null) {
    matched = true;
    const val = Number(match[1]);
    const unit = match[2].toLowerCase();
    if (!Number.isFinite(val) || val < 0) continue;
    if (unit === 'ms') totalMs += val;
    else if (unit.startsWith('s')) totalMs += val * 1000;
    else if (unit.startsWith('m')) totalMs += val * 60_000;
    else if (unit.startsWith('h')) totalMs += val * 3_600_000;
    else if (unit.startsWith('d')) totalMs += val * 86_400_000;
  }
  if (matched && totalMs > 0) {
    return Math.round(totalMs);
  }

  // HTTP-Date or ISO timestamp
  const parsedDate = Date.parse(text);
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - Date.now();
    return delta > 0 ? delta : 1000;
  }

  return null;
}

export function normalizeHeadersRecord(
  headers?: Headers | Record<string, string> | null
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (typeof (headers as Headers).forEach === 'function') {
    (headers as Headers).forEach((val, key) => {
      out[key.toLowerCase()] = String(val);
    });
    return out;
  }
  for (const [k, v] of Object.entries(headers as Record<string, string>)) {
    if (v !== undefined && v !== null) {
      out[k.toLowerCase()] = String(v);
    }
  }
  return out;
}

export function parseRetryAfterMs(
  headersOrMap?: Headers | Record<string, string> | null,
  errorMessage?: string
): number | null {
  const hdrs = normalizeHeadersRecord(headersOrMap);
  const headerKeys = [
    'retry-after',
    'x-ratelimit-reset-requests',
    'x-ratelimit-reset-tokens',
    'anthropic-ratelimit-requests-reset',
    'anthropic-ratelimit-tokens-reset',
    'x-retry-after',
  ];
  for (const key of headerKeys) {
    if (hdrs[key]) {
      const ms = parseDurationStringMs(hdrs[key]);
      if (ms !== null && ms > 0) {
        return Math.min(24 * 3_600_000, Math.max(500, ms));
      }
    }
  }

  const msg = String(errorMessage || '');
  const patterns = [
    /retry[\s_-]*(?:after|in)\s*:?\s*(\d+(?:\.\d+)?\s*(?:ms|s|sec|secs|seconds|m|min|mins|minutes|h|hours)?)/i,
    /try\s+again\s+in\s+(\d+(?:\.\d+)?\s*(?:ms|s|sec|secs|seconds|m|min|mins|minutes|h|hours)?)/i,
    /espera(?:r)?\s+(?:unos?\s+)?(\d+(?:\.\d+)?\s*(?:ms|s|seg|segundos?|m|min|minutos?|h|horas?))/i,
    /reset(?:s)?\s+(?:in|after)\s+(\d+(?:\.\d+)?\s*(?:ms|s|m|h))/i,
  ];
  for (const re of patterns) {
    const m = msg.match(re);
    if (m && m[1]) {
      const normalized = m[1]
        .replace(/segundos?|seg/gi, 's')
        .replace(/minutos?/gi, 'm')
        .replace(/horas?/gi, 'h');
      const ms = parseDurationStringMs(normalized);
      if (ms !== null && ms > 0) {
        return Math.min(24 * 3_600_000, Math.max(500, ms));
      }
    }
  }
  return null;
}

export interface DetailedErrorClassification {
  category: AiErrorCategory;
  detailedCode: ResilienceErrorCategory;
  keyAction:
    | 'none'
    | 'rate_limited'
    | 'quota_exhausted'
    | 'invalid_key'
    | 'insufficient_permissions'
    | 'service_unavailable'
    | 'model_only';
  httpStatus?: number;
  retryAfterMs?: number;
  isPermanentGone?: boolean;
  reason: string;
}

export interface ErrorRecoveryPolicy {
  code: string;
  httpStatus?: number;
  retryable: boolean;
  rotateKey: boolean;
  switchModel: boolean;
  retireModel: boolean;
  compactContext: boolean;
  stopRun: boolean;
  targetedRepair: boolean;
  backoffStrategy: 'none' | 'immediate_rotate' | 'exponential' | 'circuit_breaker' | 'checkpoint_resume';
  recommendedAction: string;
}

export function getErrorRecoveryPolicy(
  input: DetailedErrorClassification | string | unknown,
  explicitStatus?: number,
  headers?: Headers | Record<string, string> | null
): ErrorRecoveryPolicy {
  const cls: DetailedErrorClassification =
    input &&
    typeof input === 'object' &&
    'detailedCode' in input &&
    'keyAction' in input
      ? (input as DetailedErrorClassification)
      : classifyDetailedAiError(input, explicitStatus, headers);

  const lower = String(cls.reason || '').toLowerCase();

  if (cls.detailedCode === 'user_cancelled') {
    return {
      code: 'user_cancelled',
      httpStatus: cls.httpStatus,
      retryable: false,
      rotateKey: false,
      switchModel: false,
      retireModel: false,
      compactContext: false,
      stopRun: true,
      targetedRepair: false,
      backoffStrategy: 'none',
      recommendedAction: 'Detener ejecución inmediatamente; no reiniciar de forma automática.',
    };
  }

  if (cls.isPermanentGone || cls.httpStatus === 410) {
    return {
      code: 'http_410_gone',
      httpStatus: 410,
      retryable: true,
      rotateKey: false,
      switchModel: true,
      retireModel: true,
      compactContext: false,
      stopRun: false,
      targetedRepair: false,
      backoffStrategy: 'immediate_rotate',
      recommendedAction:
        'Retirar el modelo/endpoint obsoleto (410) y seleccionar una alternativa activa compatible; no rotar claves indefinidamente.',
    };
  }

  if (cls.detailedCode === 'context_too_large' || cls.httpStatus === 413) {
    return {
      code: 'http_413_context_too_large',
      httpStatus: cls.httpStatus ?? 413,
      retryable: true,
      rotateKey: false,
      switchModel: false,
      retireModel: false,
      compactContext: true,
      stopRun: false,
      targetedRepair: false,
      backoffStrategy: 'none',
      recommendedAction:
        'Compactar y reducir el contexto/payload preservando evidencia crítica y reintentar; no penalizar la clave.',
    };
  }

  if (cls.detailedCode === 'invalid_key' || cls.httpStatus === 401) {
    return {
      code: 'http_401_invalid_key',
      httpStatus: cls.httpStatus ?? 401,
      retryable: true,
      rotateKey: true,
      switchModel: true,
      retireModel: false,
      compactContext: false,
      stopRun: false,
      targetedRepair: false,
      backoffStrategy: 'immediate_rotate',
      recommendedAction:
        'Verificar validez de la credencial (401), rotar a otra clave sana del pool o cambiar de proveedor.',
    };
  }

  if (cls.detailedCode === 'insufficient_permissions' || cls.httpStatus === 403) {
    return {
      code: 'http_403_permissions',
      httpStatus: cls.httpStatus ?? 403,
      retryable: true,
      rotateKey: false,
      switchModel: true,
      retireModel: false,
      compactContext: false,
      stopRun: false,
      targetedRepair: false,
      backoffStrategy: 'immediate_rotate',
      recommendedAction:
        'Revisar permisos o acceso del modelo/recurso (403); no asumir automáticamente clave inválida ni destruir el pool.',
    };
  }

  if (cls.detailedCode === 'quota_exhausted') {
    return {
      code: 'quota_exhausted',
      httpStatus: cls.httpStatus,
      retryable: true,
      rotateKey: true,
      switchModel: true,
      retireModel: false,
      compactContext: false,
      stopRun: false,
      targetedRepair: false,
      backoffStrategy: 'immediate_rotate',
      recommendedAction:
        'Marcar cuota agotada en la clave afectada y conmutar a clave de respaldo o proveedor alternativo respetando modo gratuito.',
    };
  }

  if (cls.detailedCode === 'rate_limit' || cls.httpStatus === 429) {
    return {
      code: 'http_429_rate_limit',
      httpStatus: cls.httpStatus ?? 429,
      retryable: true,
      rotateKey: true,
      switchModel: true,
      retireModel: false,
      compactContext: false,
      stopRun: false,
      targetedRepair: false,
      backoffStrategy: 'exponential',
      recommendedAction:
        'Aplicar backoff exponencial respetando Retry-After, rotar clave disponible o cambiar de modelo/proveedor.',
    };
  }

  if (cls.detailedCode === 'service_unavailable' || cls.httpStatus === 503 || cls.httpStatus === 502 || cls.httpStatus === 504) {
    return {
      code: 'http_503_unavailable',
      httpStatus: cls.httpStatus ?? 503,
      retryable: true,
      rotateKey: false,
      switchModel: true,
      retireModel: false,
      compactContext: false,
      stopRun: false,
      targetedRepair: false,
      backoffStrategy: 'circuit_breaker',
      recommendedAction:
        'Activar circuit breaker temporal, esperar antes de reintentar y conmutar a proveedor saludable.',
    };
  }

  if (cls.detailedCode === 'timeout' || cls.httpStatus === 408) {
    return {
      code: 'timeout',
      httpStatus: cls.httpStatus ?? 408,
      retryable: true,
      rotateKey: false,
      switchModel: true,
      retireModel: false,
      compactContext: true,
      stopRun: false,
      targetedRepair: false,
      backoffStrategy: 'checkpoint_resume',
      recommendedAction:
        'Guardar/recuperar checkpoint, acortar prompt si procede y reintentar con fallback acotado.',
    };
  }

  if (cls.detailedCode === 'model_unavailable' || cls.httpStatus === 404) {
    return {
      code: 'model_unavailable',
      httpStatus: cls.httpStatus ?? 404,
      retryable: true,
      rotateKey: false,
      switchModel: true,
      retireModel: true,
      compactContext: false,
      stopRun: false,
      targetedRepair: false,
      backoffStrategy: 'immediate_rotate',
      recommendedAction:
        'Cambiar a otro modelo activo compatible; no penalizar la clave por un modelo inexistente.',
    };
  }

  if (/(syntaxerror|syntax error|unexpected token|error de sintaxis|ts\d{4}|typecheck|compilaci)/i.test(lower)) {
    return {
      code: 'syntax_error',
      httpStatus: cls.httpStatus,
      retryable: true,
      rotateKey: false,
      switchModel: false,
      retireModel: false,
      compactContext: false,
      stopRun: false,
      targetedRepair: true,
      backoffStrategy: 'none',
      recommendedAction:
        'Ejecutar ciclo acotado de reparación técnica (Build Fixer) sobre el archivo y línea afectados.',
    };
  }

  if (/(cannot find module|module not found|no matching export|missing import|importaci[oó]n|referencia rota)/i.test(lower)) {
    return {
      code: 'missing_import',
      httpStatus: cls.httpStatus,
      retryable: true,
      rotateKey: false,
      switchModel: false,
      retireModel: false,
      compactContext: false,
      stopRun: false,
      targetedRepair: true,
      backoffStrategy: 'none',
      recommendedAction:
        'Verificar ruta relativa, capitalización exacta, extensión y exportaciones del módulo antes de reparar.',
    };
  }

  if (cls.detailedCode === 'incompatible_tools' || /(tool_error|herramienta no permitida|permiso denegado|unavailable tool)/i.test(lower)) {
    return {
      code: 'tool_error',
      httpStatus: cls.httpStatus,
      retryable: true,
      rotateKey: false,
      switchModel: cls.detailedCode === 'incompatible_tools',
      retireModel: false,
      compactContext: false,
      stopRun: false,
      targetedRepair: false,
      backoffStrategy: 'none',
      recommendedAction:
        'Comprobar disponibilidad, permisos y entradas de la herramienta; no repetir a ciegas la misma llamada.',
    };
  }

  if (cls.detailedCode === 'connection_error') {
    return {
      code: 'connection_error',
      httpStatus: cls.httpStatus,
      retryable: true,
      rotateKey: false,
      switchModel: true,
      retireModel: false,
      compactContext: false,
      stopRun: false,
      targetedRepair: false,
      backoffStrategy: 'exponential',
      recommendedAction:
        'Aplicar backoff breve y verificar conectividad o alternar a proveedor disponible.',
    };
  }

  return {
    code: cls.detailedCode || 'unknown',
    httpStatus: cls.httpStatus,
    retryable: true,
    rotateKey: false,
    switchModel: false,
    retireModel: false,
    compactContext: false,
    stopRun: false,
    targetedRepair: false,
    backoffStrategy: 'exponential',
    recommendedAction:
      'Registrar evidencia sanitizada en Error Intelligence Vault y diagnosticar causa antes de escalar.',
  };
}

export function classifyDetailedAiError(
  errOrMsg: unknown,
  explicitStatus?: number,
  headers?: Headers | Record<string, string> | null
): DetailedErrorClassification {
  const errObj =
    errOrMsg && typeof errOrMsg === 'object'
      ? (errOrMsg as { message?: string; status?: number; statusCode?: number; headers?: Headers | Record<string, string> })
      : null;
  const rawMsg =
    errOrMsg instanceof Error
      ? errOrMsg.message
      : typeof errObj?.message === 'string'
        ? errObj.message
        : String(errOrMsg || '');
  const cleanMsg = redactSecrets(rawMsg).trim();
  const lower = cleanMsg.toLowerCase();

  let httpStatus =
    explicitStatus ??
    (typeof errObj?.status === 'number'
      ? errObj.status
      : typeof errObj?.statusCode === 'number'
        ? errObj.statusCode
        : undefined);
  if (!httpStatus) {
    const statusMatch = cleanMsg.match(/\bHTTP\s+(\d{3})\b|\((\d{3})\)|\bstatus\s*:?\s*(\d{3})\b/i);
    const codeStr = statusMatch?.[1] || statusMatch?.[2] || statusMatch?.[3];
    if (codeStr) {
      const parsed = Number(codeStr);
      if (parsed >= 400 && parsed <= 599) httpStatus = parsed;
    }
  }

  const effectiveHeaders = headers ?? errObj?.headers ?? null;
  const retryAfterMs = parseRetryAfterMs(effectiveHeaders, cleanMsg) ?? undefined;

  // User / internal cancellation first — never penalizes keys
  if (
    lower.includes('cancelada por el usuario') ||
    lower.includes('cancelado por el usuario') ||
    lower.includes('ejecución global cancelada') ||
    lower.includes('user_cancelled') ||
    lower.includes('user cancelled')
  ) {
    return {
      category: 'user_cancelled',
      detailedCode: 'user_cancelled',
      keyAction: 'none',
      httpStatus,
      reason: cleanMsg,
    };
  }

  // 1. Model or endpoint not found / gone / unavailable (404 / 410 / MODEL_NOT_FOUND / 7003) — NEVER poison key!
  const isPermanentGone =
    httpStatus === 410 ||
    /\b410\s+gone\b/i.test(cleanMsg) ||
    lower.includes('retirado oficialmente') ||
    lower.includes('endpoint retired');
  if (
    httpStatus === 404 ||
    httpStatus === 410 ||
    lower.includes('model_not_found') ||
    lower.includes('model not found') ||
    lower.includes('is not found') ||
    lower.includes('model does not exist') ||
    lower.includes('modelo seleccionado no existe') ||
    lower.includes('modelo no disponible') ||
    lower.includes('requested model is not available') ||
    lower.includes('no está disponible para chat') ||
    lower.includes('is not compatible with this api') ||
    lower.includes('no es compatible con chat') ||
    lower.includes('invalid_model') ||
    lower.includes('invalid model') ||
    lower.includes('20012') ||
    lower.includes('interactions api') ||
    lower.includes('model_terms_required') ||
    lower.includes('could not route to') ||
    lower.includes('código 7003') ||
    lower.includes('recurso no encontrado') ||
    lower.includes('ruta o recurso no encontrado') ||
    lower.includes('endpoint no encontrado') ||
    lower.includes('retirado oficialmente') ||
    lower.includes('endpoint retired') ||
    lower.includes('deprecated endpoint') ||
    lower.includes('no longer supported') ||
    /\bgone\b/i.test(cleanMsg)
  ) {
    return {
      category: 'model_unavailable',
      detailedCode: 'model_unavailable',
      keyAction: 'model_only',
      httpStatus,
      isPermanentGone,
      reason: cleanMsg,
    };
  }

  // 2. Context / payload too large (400/413 CONTEXT_LENGTH_EXCEEDED / reduce messages) — NEVER poison key!
  if (isContextOverflowError(cleanMsg, httpStatus)) {
    return {
      category: 'context_too_large',
      detailedCode: 'context_too_large',
      keyAction: 'none',
      httpStatus,
      reason: cleanMsg,
    };
  }

  // 3. Incompatible tools — NEVER poison key!
  if (
    lower.includes('tool') &&
    (lower.includes('not supported') ||
      lower.includes('unsupported') ||
      lower.includes('incompatible'))
  ) {
    return {
      category: 'incompatible_tools',
      detailedCode: 'incompatible_tools',
      keyAction: 'none',
      httpStatus,
      reason: cleanMsg,
    };
  }

  // 3b. Local decryption / missing header / incomplete config errors — NEVER poison pool keys!
  if (
    lower.includes('error de descifrado') ||
    lower.includes('configuración incompleta') ||
    lower.includes('credencial permanece cifrada') ||
    lower.includes('formato de secreto cifrado') ||
    lower.includes('sin api key utilizable') ||
    lower.includes('cabecera authorization bearer') ||
    lower.includes('missing authentication header')
  ) {
    return {
      category: 'unknown',
      detailedCode: 'config_error',
      keyAction: 'none',
      httpStatus,
      reason: cleanMsg,
    };
  }

  // 4. 401 Invalid / expired API Key (never mark quota_exhausted)
  if (
    httpStatus === 401 ||
    lower.includes('invalid_api_key') ||
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('invalid api key') ||
    lower.includes('expired api key') ||
    lower.includes('api key expired') ||
    lower.includes('incorrect api key') ||
    lower.includes('unauthorized') ||
    (lower.includes('autenticación') && lower.includes('401'))
  ) {
    return {
      category: 'invalid_key',
      detailedCode: 'invalid_key',
      keyAction: 'invalid_key',
      httpStatus: httpStatus ?? 401,
      reason: cleanMsg,
    };
  }

  const hasBillingOrBalancePhrase =
    lower.includes('billing_no_api_budget') ||
    lower.includes('payment_method_required') ||
    lower.includes('verified payment card') ||
    lower.includes('payment card') ||
    lower.includes('add one on the billing') ||
    lower.includes('billing page') ||
    lower.includes('topping up credits') ||
    lower.includes('verificación de facturación') ||
    lower.includes('tarjeta de pago verificada') ||
    lower.includes('recargar créditos') ||
    lower.includes('balance_units') ||
    lower.includes('balance is insufficient') ||
    lower.includes('insufficient balance') ||
    lower.includes('no resource package') ||
    lower.includes('please recharge') ||
    /"code"\s*:\s*"?1113"?/i.test(cleanMsg) ||
    lower.includes('paquete de recursos agotado') ||
    lower.includes('account balance') ||
    lower.includes('saldo insuficiente') ||
    lower.includes('saldo de pollinations insuficiente') ||
    lower.includes('insufficient_quota') ||
    lower.includes('quota_exceeded') ||
    lower.includes('cuota agotada');

  // 4b. Billing / payment-card verification gates (even when returned as HTTP 403 permission_error or wrapped in 403)
  if (hasBillingOrBalancePhrase && httpStatus === 403) {
    return {
      category: 'quota_exhausted',
      detailedCode: 'quota_exhausted',
      keyAction: 'quota_exhausted',
      httpStatus,
      retryAfterMs,
      reason: cleanMsg,
    };
  }

  // 5. 403 Insufficient Permissions / Forbidden (never mark quota_exhausted)
  if (
    httpStatus === 403 ||
    lower.includes('permission_denied') ||
    lower.includes('insufficient_permissions') ||
    lower.includes('insufficient permissions') ||
    lower.includes('forbidden') ||
    lower.includes('permiso denegado') ||
    lower.includes('access denied') ||
    (lower.includes('autenticación') && lower.includes('403'))
  ) {
    return {
      category: 'invalid_key',
      detailedCode: 'insufficient_permissions',
      keyAction: 'insufficient_permissions',
      httpStatus: httpStatus ?? 403,
      reason: cleanMsg,
    };
  }

  // Check generic auth message without explicit 401/403 status
  if (lower.includes('autenticación') || lower.includes('authentication')) {
    return {
      category: 'invalid_key',
      detailedCode: 'invalid_key',
      keyAction: 'invalid_key',
      httpStatus,
      reason: cleanMsg,
    };
  }

  // 6. Rate limit vs Quota exhausted (429 / 402 / RESOURCE_EXHAUSTED / QUOTA_EXCEEDED / RATE_LIMIT_EXCEEDED)
  // Pollinations temporary public free limit may arrive with HTTP 402 + FREE_LIMIT/límite público temporal; treat as rate_limit, not permanent quota exhaustion.
  const isPollinationsTempFreeLimit =
    lower.includes('límite público temporal') ||
    lower.includes('free_limit') ||
    lower.includes('free limit reached') ||
    lower.includes('previous request is still running');

  if (isPollinationsTempFreeLimit) {
    return {
      category: 'rate_limit',
      detailedCode: 'rate_limit',
      keyAction: 'rate_limited',
      httpStatus: httpStatus ?? 429,
      retryAfterMs,
      reason: cleanMsg,
    };
  }

  const hasHardQuotaSignal =
    httpStatus === 402 ||
    httpStatus === 423 ||
    hasBillingOrBalancePhrase ||
    lower.includes('limit: 0') ||
    lower.includes('límite 0') ||
    lower.includes('método de pago') ||
    lower.includes('model_locked') ||
    lower.includes('modelo bloqueado') ||
    lower.includes('more than your balance') ||
    lower.includes('need a subscription') ||
    lower.includes('saldo o suscripción requerida') ||
    lower.includes('plan o suscripción requerida') ||
    lower.includes('saldo, cuota o suscripción requerida') ||
    lower.includes('saldo, recarga o suscripción requerida');

  if (hasHardQuotaSignal) {
    return {
      category: 'quota_exhausted',
      detailedCode: 'quota_exhausted',
      keyAction: 'quota_exhausted',
      httpStatus,
      retryAfterMs,
      reason: cleanMsg,
    };
  }

  // 6a. Daily quota limits (TPD / RPD) — longer exhaustion, rotate to backup key
  const hasDailyLimitSignal =
    lower.includes('tokens per day') ||
    lower.includes('(tpd)') ||
    lower.includes('requests per day') ||
    lower.includes('(rpd)') ||
    lower.includes('daily limit') ||
    lower.includes('daily quota') ||
    lower.includes('límite diario');

  if (hasDailyLimitSignal && !hasHardQuotaSignal) {
    return {
      category: 'quota_exhausted',
      detailedCode: 'quota_exhausted',
      keyAction: 'quota_exhausted',
      httpStatus: httpStatus ?? 429,
      retryAfterMs,
      reason: `${cleanMsg} [scope=daily_limit]`,
    };
  }

  // 6b. Rolling per-key TPM/RPM rate limits — rotate to another healthy key with cooldown
  const headerMap = normalizeHeadersRecord(effectiveHeaders);
  const remTokensHeader = Number(headerMap['x-ratelimit-remaining-tokens']);
  const remRequestsHeader = Number(headerMap['x-ratelimit-remaining-requests']);
  const tpmHint = parseTpmWindowHint(cleanMsg);
  const isRollingTpm = Boolean(
    (tpmHint && tpmHint.isRollingWindowExhaustion) ||
      (httpStatus === 429 && Number.isFinite(remTokensHeader) && remTokensHeader <= 1000)
  );
  const isRpm = Boolean(
    lower.includes('requests per minute') ||
      lower.includes('(rpm)') ||
      (httpStatus === 429 && Number.isFinite(remRequestsHeader) && remRequestsHeader === 0)
  );

  const hasRateLimitSignal =
    httpStatus === 429 ||
    lower.includes('429') ||
    lower.includes('rate_limit_exceeded') ||
    lower.includes('rate_limit') ||
    lower.includes('rate limit') ||
    lower.includes('too many requests') ||
    lower.includes('tokens per minute') ||
    lower.includes('requests per minute') ||
    lower.includes('rpm') ||
    lower.includes('tpm') ||
    isRollingTpm ||
    isRpm;

  if (hasRateLimitSignal) {
    const scopeTag = isRollingTpm ? ' [scope=key_tpm]' : isRpm ? ' [scope=key_rpm]' : '';
    const resetHeaderMs =
      parseDurationStringMs(headerMap['x-ratelimit-reset-tokens']) ??
      parseDurationStringMs(headerMap['x-ratelimit-reset-requests']) ??
      undefined;
    return {
      category: 'rate_limit',
      detailedCode: 'rate_limit',
      keyAction: 'rate_limited',
      httpStatus: httpStatus ?? 429,
      retryAfterMs: retryAfterMs ?? resetHeaderMs,
      reason: `${cleanMsg}${scopeTag}`,
    };
  }

  if (
    lower.includes('credit') ||
    lower.includes('créditos') ||
    lower.includes('billing')
  ) {
    return {
      category: 'quota_exhausted',
      detailedCode: 'quota_exhausted',
      keyAction: 'quota_exhausted',
      httpStatus,
      retryAfterMs,
      reason: cleanMsg,
    };
  }

  // RESOURCE_EXHAUSTED: treat as quota_exhausted if no retry hint and mentions quota/exhausted permanently, otherwise rate_limited if RPM/TPM/retry
  if (lower.includes('resource_exhausted') || lower.includes('quota')) {
    const looksTransientRate = Boolean(retryAfterMs) || lower.includes('per minute') || lower.includes('temporar');
    if (looksTransientRate) {
      return {
        category: 'rate_limit',
        detailedCode: 'rate_limit',
        keyAction: 'rate_limited',
        httpStatus,
        retryAfterMs,
        reason: cleanMsg,
      };
    }
    return {
      category: 'quota_exhausted',
      detailedCode: 'quota_exhausted',
      keyAction: 'quota_exhausted',
      httpStatus,
      retryAfterMs,
      reason: cleanMsg,
    };
  }

  // 7. Timeouts (408 / ETIMEDOUT)
  if (
    httpStatus === 408 ||
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('tiempo de espera') ||
    lower.includes('dejó de responder') ||
    lower.includes('dejo de responder') ||
    lower.includes('sin respuesta durante') ||
    lower.includes('etimedout')
  ) {
    return {
      category: 'timeout',
      detailedCode: 'timeout',
      keyAction: 'service_unavailable',
      httpStatus: httpStatus ?? 408,
      retryAfterMs,
      reason: cleanMsg,
    };
  }

  // 8. 500 / 502 / 503 / 504 Service Unavailable / Overloaded
  if (
    httpStatus === 500 ||
    httpStatus === 502 ||
    httpStatus === 503 ||
    httpStatus === 504 ||
    lower.includes('service_unavailable') ||
    lower.includes('service unavailable') ||
    lower.includes('high demand') ||
    lower.includes('overloaded') ||
    lower.includes('saturación temporal') ||
    lower.includes('bad gateway') ||
    lower.includes('gateway timeout') ||
    lower.includes('internal server error')
  ) {
    return {
      category: 'rate_limit', // legacy compatible transient category
      detailedCode: 'service_unavailable',
      keyAction: 'service_unavailable',
      httpStatus,
      retryAfterMs,
      reason: cleanMsg,
    };
  }

  // 9. Network / connection errors
  if (
    lower.includes('econnrefused') ||
    lower.includes('econnreset') ||
    lower.includes('enotfound') ||
    lower.includes('fetch failed') ||
    lower.includes('network') ||
    lower.includes('conexión') ||
    lower.includes('no se pudo resolver el host')
  ) {
    return {
      category: 'connection_error',
      detailedCode: 'connection_error',
      keyAction: 'service_unavailable',
      httpStatus,
      reason: cleanMsg,
    };
  }

  // 10. 400 Bad Request
  if (httpStatus === 400 || lower.includes('bad request') || lower.includes('invalid_argument')) {
    return {
      category: 'unknown',
      detailedCode: 'bad_request',
      keyAction: 'none',
      httpStatus: 400,
      reason: cleanMsg,
    };
  }

  if (lower.includes('internal_abort') || lower.includes('abort')) {
    return {
      category: 'internal_abort',
      detailedCode: 'internal_abort',
      keyAction: 'none',
      httpStatus,
      reason: cleanMsg,
    };
  }

  if (
    lower.includes('respuesta vacía') ||
    lower.includes('stream vacío') ||
    lower.includes('empty') ||
    lower.includes('json inválido') ||
    lower.includes('unexpected token')
  ) {
    return {
      category: 'empty_or_malformed',
      detailedCode: 'empty_or_malformed',
      keyAction: 'service_unavailable',
      httpStatus,
      reason: cleanMsg,
    };
  }

  return {
    category: 'unknown',
    detailedCode: 'unknown',
    keyAction: 'none',
    httpStatus,
    reason: cleanMsg,
  };
}

export function computeBackoffWithJitterMs(
  attempt: number,
  baseMs = 300,
  maxMs = 8_000
): number {
  const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, attempt)));
  const jitter = Math.floor(Math.random() * Math.min(250, Math.max(40, exp * 0.25)));
  return Math.min(maxMs, exp + jitter);
}

export interface KeyPoolCandidate {
  keyId: string;
  key: string;
  slot: 'primary' | 'backup';
  backupIndex: number;
  label: string;
  enabled: boolean;
  priority: number;
  weight: number;
  exhausted: boolean;
}

export interface AcquiredKeyLease {
  keyId: string;
  leaseId: string;
  candidate: KeyPoolCandidate;
}

export const DEFAULT_RESILIENCE_BUDGET: ResilienceBudgetConfig = {
  maxDailyRequests: 5000,
  maxDailyEstimatedUsd: 25,
  perKeyMaxRequestsPerMinute: 60,
  perProviderTimeoutMs: 90_000,
  circuitBreakerThreshold: 3,
  circuitBreakerCooldownMs: 60_000,
};

interface PersistedKeyPoolState {
  records: Record<string, KeyHealthRecord>;
  rrCursors: Record<string, number>;
}

export class KeyPoolManager {
  private readonly statePath: string;
  private readonly eventsPath: string;
  private readonly budgetPath: string;
  private records = new Map<string, KeyHealthRecord>();
  private rrCursors = new Map<string, number>();
  private events: ResilienceEventRecord[] = [];
  private budget: ResilienceBudgetConfig;
  private minuteUsage = new Map<string, number[]>(); // keyComposite -> timestamps within last 60s
  private dailyUsageDate = new Date().toISOString().slice(0, 10);
  private dailyRequests = 0;
  private dailyEstimatedUsd = 0;

  constructor(dataRoot = resolveStudioDataRoot()) {
    this.statePath = path.join(dataRoot, 'key-pool-state.json');
    this.eventsPath = path.join(dataRoot, 'resilience-events.json');
    this.budgetPath = path.join(dataRoot, 'resilience-budget.json');

    const persisted = readJsonFile<PersistedKeyPoolState>(this.statePath, {
      records: {},
      rrCursors: {},
    });
    if (persisted?.records && typeof persisted.records === 'object') {
      for (const [k, rec] of Object.entries(persisted.records)) {
        if (rec && typeof rec === 'object') {
          this.records.set(k, {
            ...rec,
            activeLeases: 0, // leases cannot survive a process restart
            status: rec.status === 'in_use' ? 'available' : rec.status,
          });
        }
      }
    }
    if (persisted?.rrCursors && typeof persisted.rrCursors === 'object') {
      for (const [p, cur] of Object.entries(persisted.rrCursors)) {
        if (typeof cur === 'number' && Number.isFinite(cur)) {
          this.rrCursors.set(p, cur);
        }
      }
    }

    const loadedEvents = readJsonFile<ResilienceEventRecord[]>(this.eventsPath, []);
    this.events = Array.isArray(loadedEvents) ? loadedEvents : [];

    const loadedBudget = readJsonFile<Partial<ResilienceBudgetConfig>>(this.budgetPath, {});
    this.budget = {
      ...DEFAULT_RESILIENCE_BUDGET,
      ...(loadedBudget || {}),
    };
  }

  private persistState(): void {
    const obj: PersistedKeyPoolState = {
      records: Object.fromEntries(this.records.entries()),
      rrCursors: Object.fromEntries(this.rrCursors.entries()),
    };
    atomicWriteJson(this.statePath, obj);
  }

  private persistEvents(): void {
    if (this.events.length > 400) {
      this.events.length = 400;
    }
    atomicWriteJson(this.eventsPath, this.events);
  }

  private compositeKey(providerName: string, keyId: string): string {
    return `${providerName}::${keyId}`;
  }

  getBudget(): ResilienceBudgetConfig {
    return { ...this.budget };
  }

  updateBudget(patch: Partial<ResilienceBudgetConfig>): ResilienceBudgetConfig {
    this.budget = {
      maxDailyRequests: Math.max(10, Math.min(1_000_000, Number(patch.maxDailyRequests ?? this.budget.maxDailyRequests))),
      maxDailyEstimatedUsd: Math.max(0, Math.min(10_000, Number(patch.maxDailyEstimatedUsd ?? this.budget.maxDailyEstimatedUsd))),
      perKeyMaxRequestsPerMinute: Math.max(1, Math.min(5000, Number(patch.perKeyMaxRequestsPerMinute ?? this.budget.perKeyMaxRequestsPerMinute))),
      perProviderTimeoutMs: Math.max(5_000, Math.min(300_000, Number(patch.perProviderTimeoutMs ?? this.budget.perProviderTimeoutMs))),
      circuitBreakerThreshold: Math.max(1, Math.min(20, Number(patch.circuitBreakerThreshold ?? this.budget.circuitBreakerThreshold))),
      circuitBreakerCooldownMs: Math.max(5_000, Math.min(3_600_000, Number(patch.circuitBreakerCooldownMs ?? this.budget.circuitBreakerCooldownMs))),
    };
    atomicWriteJson(this.budgetPath, this.budget);
    return this.getBudget();
  }

  private extractOwnerFromPoolName(providerName: string): string | undefined {
    const match = String(providerName || '').match(/::u:([^\s:]+)$/);
    return match?.[1];
  }

  recordEvent(input: {
    type: ResilienceEventType;
    providerName: string;
    ownerUid?: string;
    keyId?: string;
    keyLabel?: string;
    keyPreview?: string;
    targetProvider?: string;
    targetKeyPreview?: string;
    httpStatus?: number;
    errorCategory?: ResilienceErrorCategory;
    recoverAt?: number | null;
    message: string;
    runId?: string;
    agentId?: string;
  }): ResilienceEventRecord {
    const inferredOwner =
      input.ownerUid?.trim() || this.extractOwnerFromPoolName(input.providerName);
    const record: ResilienceEventRecord = {
      id: `res-${crypto.randomUUID().slice(0, 10)}`,
      timestamp: new Date().toISOString(),
      type: input.type,
      providerName: input.providerName,
      ...(inferredOwner ? { ownerUid: inferredOwner } : {}),
      keyId: input.keyId,
      keyLabel: input.keyLabel,
      keyPreview: input.keyPreview,
      targetProvider: input.targetProvider,
      targetKeyPreview: input.targetKeyPreview,
      httpStatus: input.httpStatus,
      errorCategory: input.errorCategory,
      recoverAt: input.recoverAt ?? null,
      message: redactSecrets(input.message).slice(0, 400),
      runId: input.runId,
      agentId: input.agentId,
    };
    this.events.unshift(record);
    this.persistEvents();
    return record;
  }

  getEvents(limit = 100, ownerUid?: string): ResilienceEventRecord[] {
    if (!ownerUid) {
      return this.events.slice(0, Math.max(1, limit));
    }
    const cleanUid = ownerUid.trim() || 'local';
    const suffix = `::u:${cleanUid}`;
    const filtered = this.events.filter((ev) => {
      if (cleanUid === 'local') {
        return (
          (!ev.ownerUid || ev.ownerUid === 'local') &&
          !ev.providerName.includes('::u:')
        );
      }
      if (ev.ownerUid) {
        return ev.ownerUid === cleanUid;
      }
      return (
        ev.providerName.endsWith(suffix) || !ev.providerName.includes('::u:')
      );
    });
    return filtered.slice(0, Math.max(1, limit));
  }

  reconcileRecoveredKeys(now = Date.now()): ResilienceEventRecord[] {
    const recoveredEvents: ResilienceEventRecord[] = [];
    let changed = false;

    for (const rec of this.records.values()) {
      if (
        rec.enabled &&
        rec.recoverAt &&
        rec.recoverAt <= now &&
        (rec.status === 'rate_limited' ||
          rec.status === 'quota_exhausted' ||
          rec.status === 'service_unavailable' ||
          rec.status === 'insufficient_permissions')
      ) {
        const prevStatus = rec.status;
        rec.status = rec.activeLeases > 0 ? 'in_use' : 'available';
        rec.recoverAt = null;
        if (rec.circuitState === 'open') {
          rec.circuitState = 'half_open';
        }
        changed = true;
        const evt = this.recordEvent({
          type: 'key_recovered',
          providerName: rec.providerName,
          keyId: rec.keyId,
          keyLabel: rec.label,
          keyPreview: rec.keyPreview,
          message: `Clave ${rec.label} (${rec.keyPreview}) recuperada automáticamente tras ${prevStatus}.`,
        });
        recoveredEvents.push(evt);
      }
    }

    if (changed) {
      this.persistState();
    }
    return recoveredEvents;
  }

  syncProviderKeys(
    providerName: string,
    cfg: ProviderConfig,
    options?: { isKeyless?: boolean }
  ): KeyPoolCandidate[] {
    const candidates: KeyPoolCandidate[] = [];
    let changed = false;
    const activeIds = new Set<string>();

    const registerCandidate = (
      rawKey: string,
      slot: 'primary' | 'backup',
      backupIndex: number,
      meta?: Partial<BackupKeyEntry>
    ) => {
      const cleanKey = String(rawKey || '').trim();
      if (!cleanKey && !options?.isKeyless) return;
      const keyId =
        meta?.id?.trim() ||
        computeKeyId(cleanKey, slot === 'primary' ? `${providerName}-keyless` : `bkp-${backupIndex}`);
      if (activeIds.has(keyId)) return;
      activeIds.add(keyId);

      const label =
        meta?.label?.trim() ||
        (slot === 'primary' ? 'Principal' : `Respaldo ${backupIndex + 1}`);
      const enabled = meta?.enabled !== false;
      const priority = Math.max(
        1,
        Math.min(999, Number(meta?.priority ?? (slot === 'primary' ? 1 : backupIndex + 2)))
      );
      const weight = Math.max(1, Math.min(100, Number(meta?.weight ?? 1)));
      const exhausted = Boolean(meta?.exhausted);

      const comp = this.compositeKey(providerName, keyId);
      const existing = this.records.get(comp);
      let nextStatus: KeyStatus = existing?.status || 'available';
      if (!enabled) {
        nextStatus = 'disabled';
      } else if (existing?.status === 'disabled') {
        nextStatus = 'available';
      } else if (exhausted && existing?.status !== 'invalid_key' && existing?.status !== 'insufficient_permissions') {
        nextStatus = 'quota_exhausted';
      } else if (!exhausted && existing?.status === 'quota_exhausted' && !existing.recoverAt) {
        nextStatus = 'available';
      }

      const nextRecoverAt = nextStatus === 'available' ? null : (existing?.recoverAt ?? null);
      const nextPreview = maskSecretPreview(cleanKey);

      if (
        !existing ||
        existing.label !== label ||
        existing.enabled !== enabled ||
        existing.priority !== priority ||
        existing.weight !== weight ||
        existing.status !== nextStatus ||
        existing.keyPreview !== nextPreview ||
        existing.recoverAt !== nextRecoverAt
      ) {
        changed = true;
      }

      const record: KeyHealthRecord = {
        keyId,
        providerName,
        slot,
        backupIndex,
        label,
        keyPreview: nextPreview,
        enabled,
        priority,
        weight,
        status: nextStatus,
        circuitState: existing?.circuitState || 'closed',
        activeLeases: existing?.activeLeases || 0,
        requests: existing?.requests || 0,
        successes: existing?.successes || 0,
        errors: existing?.errors || 0,
        consecutiveFailures: existing?.consecutiveFailures || 0,
        avgLatencyMs: existing?.avgLatencyMs || 0,
        lastLatencyMs: existing?.lastLatencyMs,
        lastUsedAt: existing?.lastUsedAt,
        lastSuccessAt: existing?.lastSuccessAt,
        lastErrorAt: existing?.lastErrorAt,
        lastErrorCategory: existing?.lastErrorCategory,
        lastErrorMessage: existing?.lastErrorMessage,
        lastHttpStatus: existing?.lastHttpStatus,
        recoverAt: nextRecoverAt,
        remainingRequests: existing?.remainingRequests ?? null,
        remainingTokens: existing?.remainingTokens ?? null,
        resetRequests: existing?.resetRequests ?? null,
        resetTokens: existing?.resetTokens ?? null,
      };
      this.records.set(comp, record);

      candidates.push({
        keyId,
        key: cleanKey,
        slot,
        backupIndex,
        label,
        enabled,
        priority,
        weight,
        exhausted,
      });
    };

    if (cfg.key || options?.isKeyless) {
      registerCandidate(cfg.key || '', 'primary', -1, {
        label: 'Principal',
        enabled: true,
        priority: 1,
        weight: 1,
        exhausted: false,
      });
    }

    (cfg.backupKeys || []).forEach((b, idx) => {
      registerCandidate(b.key, 'backup', idx, b);
    });

    // Clean up orphaned records for removed keys of this provider
    for (const [comp, rec] of this.records.entries()) {
      if (rec.providerName === providerName && !activeIds.has(rec.keyId)) {
        this.records.delete(comp);
        changed = true;
      }
    }

    const recovered = this.reconcileRecoveredKeys();
    if (changed && recovered.length === 0) {
      this.persistState();
    }
    return candidates;
  }

  resetProviderKeysHealth(providerName: string): void {
    let changed = false;
    for (const rec of this.records.values()) {
      if (rec.providerName === providerName) {
        rec.status = rec.enabled ? (rec.activeLeases > 0 ? 'in_use' : 'available') : 'disabled';
        rec.recoverAt = null;
        rec.consecutiveFailures = 0;
        rec.circuitState = 'closed';
        changed = true;
      }
    }
    if (changed) {
      this.persistState();
    }
  }

  getKeyHealth(providerName: string, keyId: string): KeyHealthRecord | undefined {
    return this.records.get(this.compositeKey(providerName, keyId));
  }

  getProviderKeyRecords(providerName: string): KeyHealthRecord[] {
    this.reconcileRecoveredKeys();
    return Array.from(this.records.values())
      .filter((r) => r.providerName === providerName)
      .sort((a, b) => a.priority - b.priority || a.backupIndex - b.backupIndex);
  }

  hasHealthyKey(
    providerName: string,
    cfg: ProviderConfig,
    options?: { isKeyless?: boolean }
  ): boolean {
    const candidates = this.syncProviderKeys(providerName, cfg, options);
    if (candidates.length === 0) return Boolean(options?.isKeyless);
    return candidates.some((c) => {
      if (!c.enabled) return false;
      const rec = this.getKeyHealth(providerName, c.keyId);
      if (!rec) return !c.exhausted;
      return (
        rec.status === 'available' ||
        rec.status === 'in_use' ||
        rec.status === 'pending_verification'
      );
    });
  }

  areAllKeysInvalid(providerName: string, cfg: ProviderConfig): boolean {
    const candidates = this.syncProviderKeys(providerName, cfg);
    const enabled = candidates.filter((c) => c.enabled);
    if (enabled.length === 0) return false;
    return enabled.every((c) => {
      const st = this.getKeyHealth(providerName, c.keyId)?.status;
      return st === 'invalid_key' || st === 'insufficient_permissions';
    });
  }

  getProviderCooldownHint(
    providerName: string,
    cfg: ProviderConfig
  ): { category: AiErrorCategory; reason: string; recoverAt: number } | null {
    if (this.hasHealthyKey(providerName, cfg)) return null;
    const recs = this.getProviderKeyRecords(providerName).filter((r) => r.enabled);
    if (recs.length === 0) return null;
    const soonest = recs
      .map((r) => r.recoverAt)
      .filter((t): t is number => typeof t === 'number' && t > Date.now())
      .sort((a, b) => a - b)[0];
    const sample = recs[0];
    const cat: AiErrorCategory =
      sample.status === 'quota_exhausted'
        ? 'quota_exhausted'
        : sample.status === 'invalid_key' || sample.status === 'insufficient_permissions'
          ? 'invalid_key'
          : 'rate_limit';
    return {
      category: cat,
      reason: sample.lastErrorMessage || `Todas las claves de ${providerName} están temporalmente no disponibles.`,
      recoverAt: soonest || Date.now() + 30_000,
    };
  }

  private getRequestsInLastMinute(comp: string, now = Date.now()): number {
    const arr = this.minuteUsage.get(comp);
    if (!arr) return 0;
    const cutoff = now - 60_000;
    const filtered = arr.filter((t) => t > cutoff);
    this.minuteUsage.set(comp, filtered);
    return filtered.length;
  }

  private trackMinuteRequest(comp: string, now = Date.now()): void {
    const cutoff = now - 60_000;
    const arr = (this.minuteUsage.get(comp) || []).filter((t) => t > cutoff);
    arr.push(now);
    this.minuteUsage.set(comp, arr);
  }

  checkBudgetAllowance(estimatedExtraUsd = 0): { allowed: boolean; reason?: string } {
    const today = new Date().toISOString().slice(0, 10);
    if (this.dailyUsageDate !== today) {
      this.dailyUsageDate = today;
      this.dailyRequests = 0;
      this.dailyEstimatedUsd = 0;
    }
    if (this.dailyRequests >= this.budget.maxDailyRequests) {
      return {
        allowed: false,
        reason: `Presupuesto diario de peticiones alcanzado (${this.dailyRequests}/${this.budget.maxDailyRequests}).`,
      };
    }
    if (
      this.budget.maxDailyEstimatedUsd > 0 &&
      this.dailyEstimatedUsd + estimatedExtraUsd > this.budget.maxDailyEstimatedUsd
    ) {
      return {
        allowed: false,
        reason: `Presupuesto diario estimado alcanzado ($${this.dailyEstimatedUsd.toFixed(2)}/$${this.budget.maxDailyEstimatedUsd.toFixed(2)}).`,
      };
    }
    return { allowed: true };
  }

  recordBudgetConsumption(estimatedCostUsd = 0): void {
    const today = new Date().toISOString().slice(0, 10);
    if (this.dailyUsageDate !== today) {
      this.dailyUsageDate = today;
      this.dailyRequests = 0;
      this.dailyEstimatedUsd = 0;
    }
    this.dailyRequests += 1;
    this.dailyEstimatedUsd = Number((this.dailyEstimatedUsd + Math.max(0, estimatedCostUsd)).toFixed(6));
  }

  selectAndAcquireKey(
    providerName: string,
    cfg: ProviderConfig,
    options?: {
      isKeyless?: boolean;
      excludeKeyIds?: Set<string>;
      preferKeyId?: string;
    }
  ): AcquiredKeyLease | null {
    const candidates = this.syncProviderKeys(providerName, cfg, options);
    const now = Date.now();
    const exclude = options?.excludeKeyIds;

    const eligible = candidates.filter((c) => {
      if (!c.enabled) return false;
      if (exclude?.has(c.keyId)) return false;
      const rec = this.getKeyHealth(providerName, c.keyId);
      if (!rec) return !c.exhausted;
      if (
        rec.status === 'invalid_key' ||
        rec.status === 'disabled'
      ) {
        return false;
      }
      if (
        (rec.status === 'rate_limited' ||
          rec.status === 'quota_exhausted' ||
          rec.status === 'service_unavailable' ||
          rec.status === 'insufficient_permissions') &&
        (!rec.recoverAt || rec.recoverAt > now)
      ) {
        return false;
      }
      return true;
    });

    if (eligible.length === 0) return null;

    let chosen: KeyPoolCandidate | undefined;

    if (options?.preferKeyId) {
      chosen = eligible.find((c) => c.keyId === options.preferKeyId);
    }

    if (!chosen) {
      // Build weighted Round Robin ring expanded by weight, then score combining:
      // 1) lowest activeLeases (parallel agent load balancing)
      // 2) priority tier (lower priority value is better)
      // 3) local RPM budget headroom
      // 4) quota headroom if provider reports remainingRequests/Tokens
      // 5) lowest failure rate & latency
      // 6) Weighted Round Robin cursor tiebreaker / fair distribution
      const cursor = this.rrCursors.get(providerName) || 0;

      // Expand weighted RR order so weight=2 gets twice as many slots as weight=1
      const wrrOrder: string[] = [];
      const sortedBase = [...eligible].sort(
        (a, b) => a.priority - b.priority || a.backupIndex - b.backupIndex
      );
      const rawMaxW = Math.max(1, ...sortedBase.map((c) => c.weight));
      const scaleWeight = (w: number) =>
        rawMaxW <= 10 ? Math.max(1, w) : Math.max(1, Math.round((Math.max(1, w) / rawMaxW) * 10));
      const maxW = Math.max(1, ...sortedBase.map((c) => scaleWeight(c.weight)));
      for (let round = 0; round < maxW; round++) {
        for (const c of sortedBase) {
          if (scaleWeight(c.weight) > round) {
            wrrOrder.push(c.keyId);
          }
        }
      }
      const wrrTargetId = wrrOrder[cursor % Math.max(1, wrrOrder.length)];

      const scored = sortedBase.map((c, idx) => {
        const rec = this.getKeyHealth(providerName, c.keyId);
        const comp = this.compositeKey(providerName, c.keyId);
        const rpmUsed = this.getRequestsInLastMinute(comp, now);
        const rpmHeadroom = Math.max(0, this.budget.perKeyMaxRequestsPerMinute - rpmUsed);

        let score = 0;
        // Concurrency fairness (strongest signal when parallel agents contend for pool)
        score -= (rec?.activeLeases || 0) * 120;
        // Local RPM throttling avoidance
        if (rpmUsed >= this.budget.perKeyMaxRequestsPerMinute) {
          score -= 200;
        } else {
          score += Math.min(20, rpmHeadroom * 0.2);
        }
        // Priority tier preference (stronger than WRR tiebreaker across tiers, while WRR rotates equally within the same tier)
        score -= (c.priority - 1) * 50;
        // WRR turn bonus
        if (c.keyId === wrrTargetId) {
          score += 35;
        }
        // Weight bonus
        score += Math.min(20, (c.weight - 1) * 4);
        // Provider-reported quota headroom
        if (typeof rec?.remainingRequests === 'number' && rec.remainingRequests <= 2) {
          score -= 40;
        }
        // Recent errors / half-open penalty
        if (rec?.circuitState === 'half_open') {
          score -= 15;
        }
        score -= (rec?.consecutiveFailures || 0) * 18;
        // Latency tiebreaker (0..15 penalty)
        if (rec && rec.avgLatencyMs > 0) {
          score -= Math.min(15, rec.avgLatencyMs / 600);
        }
        // Explicit Least Recently Used (LRU) fairness bonus (0..12): never-used or idle keys get priority on ties
        if (!rec?.lastUsedAt) {
          score += 12;
        } else {
          const idleMs = Math.max(0, now - Date.parse(rec.lastUsedAt));
          if (Number.isFinite(idleMs)) {
            score += Math.min(12, idleMs / 5_000);
          }
        }
        return { candidate: c, score, idx };
      });

      scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
      chosen = scored[0]?.candidate;
      this.rrCursors.set(providerName, (cursor + 1) % Math.max(1, wrrOrder.length));
    }

    if (!chosen) return null;

    const comp = this.compositeKey(providerName, chosen.keyId);
    const rec = this.records.get(comp)!;
    rec.activeLeases += 1;
    rec.status = 'in_use';
    rec.lastUsedAt = new Date(now).toISOString();
    this.trackMinuteRequest(comp, now);
    this.persistState();

    return {
      keyId: chosen.keyId,
      leaseId: `lease-${crypto.randomUUID().slice(0, 8)}`,
      candidate: chosen,
    };
  }

  releaseLease(
    providerName: string,
    keyId: string,
    outcome: {
      ok: boolean;
      latencyMs: number;
      error?: unknown;
      httpStatus?: number;
      headers?: Headers | Record<string, string> | null;
      runId?: string;
      agentId?: string;
      skipPersist?: boolean;
    }
  ): DetailedErrorClassification | null {
    const comp = this.compositeKey(providerName, keyId);
    const rec = this.records.get(comp);
    const now = Date.now();

    if (rec) {
      rec.activeLeases = Math.max(0, rec.activeLeases - 1);
      rec.requests += 1;
      rec.lastLatencyMs = Math.max(0, Math.round(outcome.latencyMs));
      const prevSamples = Math.max(0, rec.requests - 1);
      rec.avgLatencyMs =
        prevSamples > 0
          ? Math.round((rec.avgLatencyMs * prevSamples + rec.lastLatencyMs) / rec.requests)
          : rec.lastLatencyMs;

      // Update rate-limit headers if provided
      if (outcome.headers) {
        const hdrs = normalizeHeadersRecord(outcome.headers);
        const remReq = Number(hdrs['x-ratelimit-remaining-requests'] ?? hdrs['anthropic-ratelimit-requests-remaining']);
        const remTok = Number(hdrs['x-ratelimit-remaining-tokens'] ?? hdrs['anthropic-ratelimit-tokens-remaining']);
        if (Number.isFinite(remReq)) rec.remainingRequests = remReq;
        if (Number.isFinite(remTok)) rec.remainingTokens = remTok;
        if (hdrs['x-ratelimit-reset-requests'] || hdrs['anthropic-ratelimit-requests-reset']) {
          rec.resetRequests = hdrs['x-ratelimit-reset-requests'] || hdrs['anthropic-ratelimit-requests-reset'];
        }
        if (hdrs['x-ratelimit-reset-tokens'] || hdrs['anthropic-ratelimit-tokens-reset']) {
          rec.resetTokens = hdrs['x-ratelimit-reset-tokens'] || hdrs['anthropic-ratelimit-tokens-reset'];
        }
      }
    }

    if (outcome.ok) {
      if (rec) {
        const wasHalfOpen = rec.circuitState === 'half_open' || rec.circuitState === 'open';
        rec.successes += 1;
        rec.consecutiveFailures = 0;
        rec.circuitState = 'closed';
        rec.lastSuccessAt = new Date(now).toISOString();
        rec.recoverAt = null;
        if (rec.enabled) {
          rec.status = rec.activeLeases > 0 ? 'in_use' : 'available';
        }
        if (wasHalfOpen) {
          this.recordEvent({
            type: 'circuit_closed',
            providerName,
            keyId: rec.keyId,
            keyLabel: rec.label,
            keyPreview: rec.keyPreview,
            message: `Circuit breaker cerrado para ${rec.label} (${rec.keyPreview}) en ${providerName}.`,
            runId: outcome.runId,
            agentId: outcome.agentId,
          });
        }
        if (!outcome.skipPersist) this.persistState();
      }
      return null;
    }

    const classified = classifyDetailedAiError(
      outcome.error,
      outcome.httpStatus,
      outcome.headers
    );

    if (rec) {
      rec.errors += 1;
      rec.lastErrorAt = new Date(now).toISOString();
      rec.lastErrorCategory = classified.detailedCode;
      rec.lastErrorMessage = classified.reason.slice(0, 300);
      rec.lastHttpStatus = classified.httpStatus;

      if (classified.keyAction === 'none' || classified.keyAction === 'model_only') {
        // Model-not-found (404), context-too-large (413), or user_cancelled NEVER poisons the key
        if (rec.enabled) {
          rec.status = rec.activeLeases > 0 ? 'in_use' : 'available';
        }
      } else if (classified.keyAction === 'invalid_key') {
        rec.consecutiveFailures += 1;
        rec.status = 'invalid_key';
        rec.recoverAt = null;
        this.recordEvent({
          type: 'key_invalid',
          providerName,
          keyId: rec.keyId,
          keyLabel: rec.label,
          keyPreview: rec.keyPreview,
          httpStatus: classified.httpStatus,
          errorCategory: classified.detailedCode,
          message: `Clave inválida detectada en ${providerName} (${rec.label} · ${rec.keyPreview}). Aislada sin afectar otras claves.`,
          runId: outcome.runId,
          agentId: outcome.agentId,
        });
      } else if (classified.keyAction === 'insufficient_permissions') {
        rec.consecutiveFailures += 1;
        rec.status = 'insufficient_permissions';
        const permCooldownMs = classified.retryAfterMs ?? 5 * 60_000;
        rec.recoverAt = now + permCooldownMs;
        this.recordEvent({
          type: 'key_permission_denied',
          providerName,
          keyId: rec.keyId,
          keyLabel: rec.label,
          keyPreview: rec.keyPreview,
          httpStatus: classified.httpStatus,
          errorCategory: classified.detailedCode,
          recoverAt: rec.recoverAt,
          message: `Permisos insuficientes (HTTP 403) en ${providerName} (${rec.label} · ${rec.keyPreview}). Aislada temporalmente (${Math.round(permCooldownMs / 1000)}s); no marcada como cuota agotada ni eliminada.`,
          runId: outcome.runId,
          agentId: outcome.agentId,
        });
      } else if (classified.keyAction === 'quota_exhausted') {
        rec.consecutiveFailures += 1;
        rec.status = 'quota_exhausted';
        const ttl = classified.retryAfterMs ?? 10 * 60_000;
        rec.recoverAt = now + ttl;
        this.recordEvent({
          type: 'key_quota_exhausted',
          providerName,
          keyId: rec.keyId,
          keyLabel: rec.label,
          keyPreview: rec.keyPreview,
          httpStatus: classified.httpStatus,
          errorCategory: classified.detailedCode,
          recoverAt: rec.recoverAt,
          message: `Cuota agotada en ${providerName} (${rec.label} · ${rec.keyPreview}). Reintento programado en ${Math.round(ttl / 1000)}s.`,
          runId: outcome.runId,
          agentId: outcome.agentId,
        });
      } else if (classified.keyAction === 'rate_limited') {
        rec.consecutiveFailures += 1;
        rec.status = 'rate_limited';
        const ttl = classified.retryAfterMs ?? 30_000;
        rec.recoverAt = now + ttl;
        this.recordEvent({
          type: 'key_rate_limited',
          providerName,
          keyId: rec.keyId,
          keyLabel: rec.label,
          keyPreview: rec.keyPreview,
          httpStatus: classified.httpStatus,
          errorCategory: classified.detailedCode,
          recoverAt: rec.recoverAt,
          message: `Rate limit temporal en ${providerName} (${rec.label} · ${rec.keyPreview}). Cooldown de ${Math.round(ttl / 1000)}s.`,
          runId: outcome.runId,
          agentId: outcome.agentId,
        });
      } else if (classified.keyAction === 'service_unavailable') {
        rec.consecutiveFailures += 1;
        if (rec.consecutiveFailures >= this.budget.circuitBreakerThreshold) {
          rec.circuitState = 'open';
          rec.status = 'service_unavailable';
          rec.recoverAt = now + (classified.retryAfterMs ?? this.budget.circuitBreakerCooldownMs);
          this.recordEvent({
            type: 'circuit_opened',
            providerName,
            keyId: rec.keyId,
            keyLabel: rec.label,
            keyPreview: rec.keyPreview,
            httpStatus: classified.httpStatus,
            errorCategory: classified.detailedCode,
            recoverAt: rec.recoverAt,
            message: `Circuit breaker abierto en ${providerName} (${rec.label}) tras ${rec.consecutiveFailures} fallos transitorios.`,
            runId: outcome.runId,
            agentId: outcome.agentId,
          });
        } else {
          rec.status = 'service_unavailable';
          rec.recoverAt = now + (classified.retryAfterMs ?? 15_000);
          this.recordEvent({
            type: 'key_service_unavailable',
            providerName,
            keyId: rec.keyId,
            keyLabel: rec.label,
            keyPreview: rec.keyPreview,
            httpStatus: classified.httpStatus,
            errorCategory: classified.detailedCode,
            recoverAt: rec.recoverAt,
            message: `Servicio no disponible temporalmente en ${providerName} (${rec.label}).`,
            runId: outcome.runId,
            agentId: outcome.agentId,
          });
        }
      }

      if (!outcome.skipPersist) this.persistState();
    }

    return classified;
  }

  markKeyRecoveredManually(providerName: string, keyId: string): void {
    const rec = this.records.get(this.compositeKey(providerName, keyId));
    if (!rec) return;
    rec.status = rec.enabled ? (rec.activeLeases > 0 ? 'in_use' : 'available') : 'disabled';
    rec.recoverAt = null;
    rec.consecutiveFailures = 0;
    rec.circuitState = 'closed';
    this.persistState();
    this.recordEvent({
      type: 'key_recovered',
      providerName,
      keyId: rec.keyId,
      keyLabel: rec.label,
      keyPreview: rec.keyPreview,
      message: `Clave ${rec.label} (${rec.keyPreview}) reactivada manualmente en ${providerName}.`,
    });
  }

  markKeyTestOutcome(
    providerName: string,
    keyId: string,
    ok: boolean,
    latencyMs: number,
    error?: unknown
  ): DetailedErrorClassification | null {
    const res = this.releaseLease(providerName, keyId, {
      ok,
      latencyMs,
      error,
      skipPersist: false,
    });
    const rec = this.getKeyHealth(providerName, keyId);
    this.recordEvent({
      type: 'key_tested',
      providerName,
      keyId,
      keyLabel: rec?.label,
      keyPreview: rec?.keyPreview,
      httpStatus: res?.httpStatus,
      errorCategory: res?.detailedCode,
      message: ok
        ? `Prueba de clave exitosa para ${providerName} (${rec?.label || keyId}) en ${Math.round(latencyMs)}ms.`
        : `Prueba de clave fallida para ${providerName} (${rec?.label || keyId}): ${res?.reason || 'error'}.`,
    });
    return res;
  }

  buildOverviewSnapshot(
    providers: Array<{ name: string; cfg: ProviderConfig; isKeyless?: boolean }>,
    ownerUid?: string
  ): ResilienceOverviewSnapshot {
    this.reconcileRecoveredKeys();
    const providerSnapshots: ProviderResilienceSnapshot[] = [];

    let activeProviders = 0;
    let providersWithHealthyKeys = 0;
    let totalKeys = 0;
    let availableKeys = 0;
    let inUseKeys = 0;
    let rateLimitedKeys = 0;
    let quotaExhaustedKeys = 0;
    let invalidKeys = 0;
    let disabledKeys = 0;
    let totalRequests = 0;
    let totalErrors = 0;
    let weightedLatencySum = 0;
    let nextRecoveryAt: number | null = null;

    for (const { name, cfg, isKeyless } of providers) {
      this.syncProviderKeys(name, cfg, { isKeyless });
      const keys = this.getProviderKeyRecords(name);
      if (cfg.enabled) activeProviders += 1;

      const snap: ProviderResilienceSnapshot = {
        providerName: name,
        enabled: cfg.enabled,
        priority: cfg.priority,
        totalKeys: keys.length,
        availableKeys: 0,
        inUseKeys: 0,
        rateLimitedKeys: 0,
        quotaExhaustedKeys: 0,
        invalidKeys: 0,
        permissionDeniedKeys: 0,
        unavailableKeys: 0,
        disabledKeys: 0,
        pendingKeys: 0,
        avgLatencyMs: 0,
        totalRequests: 0,
        totalErrors: 0,
        nextRecoveryAt: null,
        keys,
      };

      let provWeightedLatency = 0;
      for (const k of keys) {
        totalKeys += 1;
        snap.totalRequests += k.requests;
        snap.totalErrors += k.errors;
        totalRequests += k.requests;
        totalErrors += k.errors;
        if (k.requests > 0 && k.avgLatencyMs > 0) {
          provWeightedLatency += k.avgLatencyMs * k.requests;
          weightedLatencySum += k.avgLatencyMs * k.requests;
        }
        if (k.recoverAt && k.recoverAt > Date.now()) {
          snap.nextRecoveryAt =
            snap.nextRecoveryAt === null
              ? k.recoverAt
              : Math.min(snap.nextRecoveryAt, k.recoverAt);
          nextRecoveryAt =
            nextRecoveryAt === null
              ? k.recoverAt
              : Math.min(nextRecoveryAt, k.recoverAt);
        }
        switch (k.status) {
          case 'available':
            snap.availableKeys += 1;
            availableKeys += 1;
            break;
          case 'in_use':
            snap.inUseKeys += 1;
            inUseKeys += 1;
            break;
          case 'rate_limited':
            snap.rateLimitedKeys += 1;
            rateLimitedKeys += 1;
            break;
          case 'quota_exhausted':
            snap.quotaExhaustedKeys += 1;
            quotaExhaustedKeys += 1;
            break;
          case 'invalid_key':
            snap.invalidKeys += 1;
            invalidKeys += 1;
            break;
          case 'insufficient_permissions':
            snap.permissionDeniedKeys += 1;
            break;
          case 'service_unavailable':
            snap.unavailableKeys += 1;
            rateLimitedKeys += 1;
            break;
          case 'disabled':
            snap.disabledKeys += 1;
            disabledKeys += 1;
            break;
          case 'pending_verification':
            snap.pendingKeys += 1;
            availableKeys += 1;
            break;
        }
      }

      if (snap.totalRequests > 0) {
        snap.avgLatencyMs = Math.round(provWeightedLatency / snap.totalRequests);
      }
      if (cfg.enabled && (snap.availableKeys + snap.inUseKeys > 0 || isKeyless)) {
        providersWithHealthyKeys += 1;
      }
      providerSnapshots.push(snap);
    }

    providerSnapshots.sort(
      (a, b) => a.priority - b.priority || a.providerName.localeCompare(b.providerName)
    );

    return {
      generatedAt: new Date().toISOString(),
      fleetSummary: {
        totalProviders: providers.length,
        activeProviders,
        providersWithHealthyKeys,
        totalKeys,
        availableKeys,
        inUseKeys,
        rateLimitedKeys,
        quotaExhaustedKeys,
        invalidKeys,
        disabledKeys,
        avgLatencyMs: totalRequests > 0 ? Math.round(weightedLatencySum / totalRequests) : 0,
        totalRequests,
        totalErrors,
        nextRecoveryAt,
      },
      providers: providerSnapshots,
      events: this.getEvents(120, ownerUid),
      budget: this.getBudget(),
      budgetUsage: {
        dailyRequests: this.dailyRequests,
        dailyEstimatedUsd: this.dailyEstimatedUsd,
      },
    };
  }
}
