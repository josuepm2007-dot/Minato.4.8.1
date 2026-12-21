import crypto from 'node:crypto';
import { GoogleGenAI } from '@google/genai';
import {
  clampCompletionTokens,
  compactMessagesForBudget,
  estimateMessagesTokens,
  isContextOverflowError,
} from './contextBudgetManager.ts';
import {
  encryptSecret,
  encryptSecretForUser,
  getCredentialSystemStatus,
  inspectEncryptedSecret,
  isAnyEncryptedSecret,
  redactSecrets,
  tryDecryptSecretForUser,
  type CredentialFormat,
} from './credentialService.ts';
import type { ExecutionHistoryStore } from './executionHistory.ts';
import {
  buildCloudRunBridgeGuidance,
  canProviderUseLoopback,
  detectRuntimeEnvironment,
  isAuthorizedLocalProvider,
  isExplicitRemoteProviderName,
  isLmStudioProvider,
  normalizeLmStudioEndpoint,
  resolveAuthorizedLocalKind,
  validateLocalProviderUrl,
} from './localProviderPolicy.ts';
import type { LocalLmBridgeManager } from './localBridge.ts';
import {
  assertSafeOutboundUrl,
  isLocalLoopbackUrl,
  isPrivateOrReservedIp,
  normalizeProviderOrigin,
  safeFetch,
  validateEndpointUrl,
} from './netGuard.ts';
import {
  classifyDetailedAiError,
  computeBackoffWithJitterMs,
  computeKeyId,
  getErrorRecoveryPolicy,
  KeyPoolManager,
  normalizeHeadersRecord,
} from './resilience/keyEngine.ts';
import { resolveStudioDataRoot } from './studioStore.ts';
import type {
  AgentRole,
  AiErrorCategory,
  BackupKeyEntry,
  ChatMessageInput,
  CredentialState,
  KeyStatus,
  ModelCapability,
  ModelCatalogEntry,
  ProviderAccessTier,
  ProviderConfig,
  ProviderType,
  PublicProviderConfig,
  ResilienceBudgetConfig,
  ResilienceOverviewSnapshot,
  TokenUsageBreakdown,
} from './types.ts';
import {
  classifyAiError,
  estimateInputTokens,
  estimateModelCostUsd,
  estimateTokensFromText,
  type UsageTracker,
} from './usageTracker.ts';

import {
  getAdapterDescriptor,
  inferAdapterId,
  listProviderAdapters,
} from './providers/adapters.ts';

export {
  assertSafeOutboundUrl,
  getAdapterDescriptor,
  inferAdapterId,
  isLocalLoopbackUrl,
  isPrivateOrReservedIp,
  listProviderAdapters,
  normalizeProviderOrigin,
  validateEndpointUrl,
};

export interface ProviderPresetInfo {
  type: ProviderType;
  url: string;
  model: string;
  envVar?: string;
  tier: 'free' | 'paid';
  accessTier: ProviderAccessTier;
  capabilities: ModelCapability[];
  billingNote: string;
  keyUrl: string;
  keyLabel: string;
  deprecated?: boolean;
}

export const PROVIDER_PRESETS: Record<string, ProviderPresetInfo> = {
  Groq: {
    type: 'openai_compatible',
    url: 'https://api.groq.com/openai/v1/chat/completions',
    model: 'openai/gpt-oss-120b',
    envVar: 'GROQ_API_KEY',
    tier: 'free',
    accessTier: 'free',
    capabilities: ['chat', 'code', 'reasoning'],
    billingNote: 'Gratis sin tarjeta · límites gratuitos (~10 RPM, 100 req/día y 200K tokens/día)',
    keyUrl: 'https://console.groq.com/keys',
    keyLabel: 'Obtener key gratis en Groq',
  },
  Gemini: {
    type: 'gemini',
    url: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-3.5-flash-lite',
    envVar: 'GEMINI_API_KEY',
    tier: 'free',
    accessTier: 'free',
    capabilities: ['chat', 'code', 'reasoning', 'vision', 'image_generation'],
    billingNote: 'Gratis sin tarjeta en Google AI Studio (soporta gemini-3.5-flash-lite y gemini-4-hydrogen; modelos Pro/Imagen requieren clave de pago)',
    keyUrl: 'https://aistudio.google.com/apikey',
    keyLabel: 'Obtener key gratis en AI Studio',
  },
  'Gemini AI Studio': {
    type: 'gemini',
    url: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-3.5-flash-lite',
    envVar: 'GEMINI_AI_STUDIO_API_KEY',
    tier: 'free',
    accessTier: 'free',
    capabilities: ['chat', 'code', 'reasoning', 'vision', 'image_generation'],
    billingNote: 'Perfil independiente de Google AI Studio en MINATO (aislado de Gemini para separar cuotas y credenciales)',
    keyUrl: 'https://aistudio.google.com/apikey',
    keyLabel: 'Obtener key gratis en AI Studio',
  },
  OpenRouter: {
    type: 'openai_compatible',
    url: 'https://openrouter.ai/api/v1/chat/completions',
    model: 'openrouter/free',
    envVar: 'OPENROUTER_API_KEY',
    tier: 'free',
    accessTier: 'free',
    capabilities: ['chat', 'code', 'reasoning', 'vision'],
    billingNote: 'Gratis sin tarjeta usando modelos ":free" o "openrouter/free" (~50 req/día sin saldo)',
    keyUrl: 'https://openrouter.ai/keys',
    keyLabel: 'Obtener key gratis en OpenRouter',
  },
  'NVIDIA NIM': {
    type: 'openai_compatible',
    url: 'https://integrate.api.nvidia.com/v1/chat/completions',
    model: 'nvidia/llama-3.1-nemotron-70b-instruct',
    envVar: 'NVIDIA_API_KEY',
    tier: 'free',
    accessTier: 'free',
    capabilities: ['chat', 'code', 'reasoning'],
    billingNote: 'Gratis sin tarjeta para prototipado (~40 RPM) en build.nvidia.com. Nota: meta/llama-3.3-70b-instruct devolvió HTTP 410 (retirado); se prioriza nvidia/llama-3.1-nemotron-70b-instruct.',
    keyUrl: 'https://build.nvidia.com/explore/discover',
    keyLabel: 'Obtener key gratis en NVIDIA',
  },
  Cohere: {
    type: 'openai_compatible',
    url: 'https://api.cohere.ai/compatibility/v1/chat/completions',
    model: 'command-a-03-2025',
    envVar: 'COHERE_API_KEY',
    tier: 'free',
    accessTier: 'trial',
    capabilities: ['chat', 'code', 'reasoning'],
    billingNote: 'Clave Trial gratis sin tarjeta (~1,000 llamadas/mes) · Command A (256K contexto)',
    keyUrl: 'https://dashboard.cohere.com/api-keys',
    keyLabel: 'Obtener key Trial en Cohere',
  },
  SambaNova: {
    type: 'openai_compatible',
    url: 'https://api.sambanova.ai/v1/chat/completions',
    model: 'GLM-5.3',
    envVar: 'SAMBANOVA_API_KEY',
    tier: 'paid',
    accessTier: 'paid',
    capabilities: ['chat', 'code', 'reasoning'],
    billingNote: 'De pago · requiere método de pago o créditos activos en cloud.sambanova.ai/plans/billing (cuentas sin saldo devuelven HTTP 402 PAYMENT_METHOD_REQUIRED)',
    keyUrl: 'https://cloud.sambanova.ai/apis',
    keyLabel: 'Ir a SambaNova Cloud',
  },
  SiliconFlow: {
    type: 'openai_compatible',
    url: 'https://api.siliconflow.com/v1/chat/completions',
    model: 'Qwen/Qwen3-8B',
    envVar: 'SILICONFLOW_API_KEY',
    tier: 'paid',
    accessTier: 'paid',
    capabilities: ['chat', 'code', 'reasoning'],
    billingNote: 'De pago · requiere saldo o créditos activos en cloud.siliconflow.com (cuentas sin saldo devuelven HTTP 402 código 30001)',
    keyUrl: 'https://cloud.siliconflow.com/account/ak',
    keyLabel: 'Ir a SiliconFlow Cloud',
  },
  Scaleway: {
    type: 'openai_compatible',
    url: 'https://api.scaleway.ai/v1/chat/completions',
    model: 'llama-3.3-70b-instruct',
    envVar: 'SCALEWAY_API_KEY',
    tier: 'paid',
    accessTier: 'paid',
    capabilities: ['chat', 'code', 'reasoning'],
    billingNote: 'De pago · requiere facturación o créditos activos en console.scaleway.com (sin saldo devuelve HTTP 423 model_locked)',
    keyUrl: 'https://console.scaleway.com/iam/api-keys',
    keyLabel: 'Ir a Scaleway Console',
  },
  Pollinations: {
    type: 'openai_compatible',
    url: 'https://gen.pollinations.ai/v1/chat/completions',
    model: 'openai',
    envVar: 'POLLINATIONS_API_KEY',
    tier: 'free',
    accessTier: 'free_keyless',
    capabilities: ['chat', 'code', 'image_generation'],
    billingNote: 'Endpoint principal (gen.pollinations.ai/v1/chat/completions) requiere API Key de enter.pollinations.ai/keys (sin key devuelve HTTP 401; algunos modelos comunitarios exigen créditos Pollen y devuelven HTTP 402). El endpoint legacy text.pollinations.ai/openai es independiente y tiene límites públicos estrictos.',
    keyUrl: 'https://enter.pollinations.ai/keys',
    keyLabel: 'Obtener key gratis en Pollinations',
  },
  Ollama: {
    type: 'ollama',
    url: 'http://127.0.0.1:11434/api/chat',
    model: 'qwen3:8b',
    tier: 'free',
    accessTier: 'free_keyless',
    capabilities: ['chat', 'code', 'reasoning', 'vision'],
    billingNote: '100% gratis y local en tu PC · sin API Key ni límites de red',
    keyUrl: 'https://ollama.com/download',
    keyLabel: 'Descargar Ollama gratis',
  },
  'LM Studio': {
    type: 'lm_studio',
    url: 'http://127.0.0.1:1234/v1/chat/completions',
    model: 'local-model',
    tier: 'free',
    accessTier: 'free_keyless',
    capabilities: ['chat', 'code', 'reasoning'],
    billingNote: 'LOCAL · 100% gratis en tu PC (servidor OpenAI-compatible en puerto 1234) · API Key opcional. En Cloud Run requiere puente local autenticado.',
    keyUrl: 'https://lmstudio.ai/',
    keyLabel: 'Descargar LM Studio gratis',
  },
  Mistral: {
    type: 'openai_compatible',
    url: 'https://api.mistral.ai/v1/chat/completions',
    model: 'mistral-small-latest',
    envVar: 'MISTRAL_API_KEY',
    tier: 'paid',
    accessTier: 'paid',
    capabilities: ['chat', 'code', 'reasoning', 'vision'],
    billingNote: 'Requiere activar plan o créditos en admin.mistral.ai (modo Free puede devolver HTTP 402 en API)',
    keyUrl: 'https://console.mistral.ai/api-keys',
    keyLabel: 'Ir a Mistral Studio',
  },
  OpenAI: {
    type: 'openai_compatible',
    url: 'https://api.openai.com/v1/chat/completions',
    model: 'gpt-6.2-sol',
    envVar: 'OPENAI_API_KEY',
    tier: 'paid',
    accessTier: 'paid',
    capabilities: ['chat', 'code', 'reasoning', 'vision', 'image_generation'],
    billingNote: 'De pago · requiere añadir saldo o tarjeta en OpenAI (familia GPT-6)',
    keyUrl: 'https://platform.openai.com/api-keys',
    keyLabel: 'Ir a OpenAI API Keys',
  },
  DeepSeek: {
    type: 'openai_compatible',
    url: 'https://api.deepseek.com/chat/completions',
    model: 'deepseek-flash',
    envVar: 'DEEPSEEK_API_KEY',
    tier: 'paid',
    accessTier: 'paid',
    capabilities: ['chat', 'code', 'reasoning'],
    billingNote: 'De pago · requiere recarga de saldo en DeepSeek (V4.1 Flash / V4 Pro)',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    keyLabel: 'Ir a DeepSeek Platform',
  },
  Anthropic: {
    type: 'anthropic',
    url: 'https://api.anthropic.com/v1/messages',
    model: 'claude-sonnet-5-5',
    envVar: 'ANTHROPIC_API_KEY',
    tier: 'paid',
    accessTier: 'paid',
    capabilities: ['chat', 'code', 'reasoning', 'vision'],
    billingNote: 'De pago · requiere créditos prepago en Anthropic (Claude 5.5)',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    keyLabel: 'Ir a Anthropic Console',
  },
  Cerebras: {
    type: 'openai_compatible',
    url: 'https://api.cerebras.ai/v1/chat/completions',
    model: 'gpt-oss-120b',
    envVar: 'CEREBRAS_API_KEY',
    tier: 'paid',
    accessTier: 'paid',
    capabilities: ['chat', 'code', 'reasoning'],
    billingNote: 'Prueba de $5 por 30 días al verificar método de pago (~3,000 tok/s)',
    keyUrl: 'https://cloud.cerebras.ai/',
    keyLabel: 'Ir a Cerebras Cloud',
  },
  'Hugging Face': {
    type: 'openai_compatible',
    url: 'https://router.huggingface.co/v1/chat/completions',
    model: 'Qwen/Qwen3-8B:fastest',
    envVar: 'HF_TOKEN',
    tier: 'paid',
    accessTier: 'paid',
    capabilities: ['chat', 'code', 'reasoning'],
    billingNote: 'Router oficial de Hugging Face Inference Providers · requiere créditos prepago o plan PRO (o clave BYOK en cuenta HF; cuentas gratuitas sin saldo devuelven HTTP 402)',
    keyUrl: 'https://huggingface.co/settings/tokens',
    keyLabel: 'Token de Hugging Face',
  },
  'GitHub Models': {
    type: 'openai_compatible',
    url: 'https://models.github.ai/inference/chat/completions',
    model: 'openai/gpt-4o-mini',
    envVar: 'GITHUB_MODELS_TOKEN',
    tier: 'free',
    accessTier: 'free',
    capabilities: ['chat', 'code', 'reasoning', 'vision'],
    billingNote:
      'Servicio retirado por GitHub el 30 de julio de 2026 (models.inference.ai.azure.com y models.github.ai ya no operan inferencia). Usa Groq, Google Gemini, OpenRouter o Azure AI Foundry.',
    keyUrl: 'https://ai.azure.com/',
    keyLabel: 'Migrar a Azure AI Foundry',
    deprecated: true,
  },
  'Together AI': {
    type: 'openai_compatible',
    url: 'https://api.together.xyz/v1/chat/completions',
    model: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    envVar: 'TOGETHER_API_KEY',
    tier: 'paid',
    accessTier: 'trial',
    capabilities: ['chat', 'code', 'reasoning', 'vision'],
    billingNote: 'Créditos de prueba iniciales o saldo prepago en Together AI (sin saldo activo devuelve HTTP 402/429)',
    keyUrl: 'https://api.together.xyz/settings/api-keys',
    keyLabel: 'Ir a Together AI Keys',
  },
  'Fireworks AI': {
    type: 'openai_compatible',
    url: 'https://api.fireworks.ai/inference/v1/chat/completions',
    model: 'accounts/fireworks/models/llama-v3p3-70b-instruct',
    envVar: 'FIREWORKS_API_KEY',
    tier: 'paid',
    accessTier: 'trial',
    capabilities: ['chat', 'code', 'reasoning'],
    billingNote: 'Inferencia rápida en Fireworks AI con créditos de prueba o facturación activa',
    keyUrl: 'https://fireworks.ai/account/api-keys',
    keyLabel: 'Ir a Fireworks AI',
  },
  DeepInfra: {
    type: 'openai_compatible',
    url: 'https://api.deepinfra.com/v1/openai/chat/completions',
    model: 'meta-llama/Llama-3.3-70B-Instruct',
    envVar: 'DEEPINFRA_API_KEY',
    tier: 'paid',
    accessTier: 'paid',
    capabilities: ['chat', 'code', 'reasoning'],
    billingNote: 'De pago por uso · requiere saldo o método de pago activo en DeepInfra',
    keyUrl: 'https://deepinfra.com/dash/api_keys',
    keyLabel: 'Ir a DeepInfra Dashboard',
  },
  Hyperbolic: {
    type: 'openai_compatible',
    url: 'https://api.hyperbolic.xyz/v1/chat/completions',
    model: 'Qwen/Qwen2.5-72B-Instruct',
    envVar: 'HYPERBOLIC_API_KEY',
    tier: 'paid',
    accessTier: 'trial',
    capabilities: ['chat', 'code', 'reasoning'],
    billingNote: 'Inferencia OpenAI-compatible en Hyperbolic (créditos promocionales iniciales o saldo prepago)',
    keyUrl: 'https://app.hyperbolic.xyz/settings',
    keyLabel: 'Ir a Hyperbolic',
  },
  'Novita AI': {
    type: 'openai_compatible',
    url: 'https://api.novita.ai/v3/openai/chat/completions',
    model: 'meta-llama/llama-3.3-70b-instruct',
    envVar: 'NOVITA_API_KEY',
    tier: 'paid',
    accessTier: 'paid',
    capabilities: ['chat', 'code', 'reasoning'],
    billingNote: 'De pago por uso · requiere créditos activos en Novita AI',
    keyUrl: 'https://novita.ai/settings/key-management',
    keyLabel: 'Ir a Novita AI',
  },
  'Nebius AI': {
    type: 'openai_compatible',
    url: 'https://api.studio.nebius.com/v1/chat/completions',
    model: 'meta-llama/Llama-3.3-70B-Instruct',
    envVar: 'NEBIUS_API_KEY',
    tier: 'paid',
    accessTier: 'trial',
    capabilities: ['chat', 'code', 'reasoning'],
    billingNote: 'Nebius AI Studio · requiere créditos de prueba o facturación activa',
    keyUrl: 'https://studio.nebius.com/settings/api-keys',
    keyLabel: 'Ir a Nebius AI Studio',
  },
  xAI: {
    type: 'openai_compatible',
    url: 'https://api.x.ai/v1/chat/completions',
    model: 'grok-3-mini',
    envVar: 'XAI_API_KEY',
    tier: 'paid',
    accessTier: 'paid',
    capabilities: ['chat', 'code', 'reasoning', 'vision'],
    billingNote: 'De pago · requiere créditos API activos en console.x.ai (familia Grok)',
    keyUrl: 'https://console.x.ai/',
    keyLabel: 'Ir a xAI Console',
  },
  Perplexity: {
    type: 'openai_compatible',
    url: 'https://api.perplexity.ai/chat/completions',
    model: 'sonar',
    envVar: 'PERPLEXITY_API_KEY',
    tier: 'paid',
    accessTier: 'paid',
    capabilities: ['chat', 'reasoning'],
    billingNote: 'De pago · API Sonar con búsqueda integrada (requiere saldo/créditos API en Perplexity)',
    keyUrl: 'https://www.perplexity.ai/settings/api',
    keyLabel: 'Ir a Perplexity API',
  },
  'Alibaba Qwen': {
    type: 'openai_compatible',
    url: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions',
    model: 'qwen-plus',
    envVar: 'DASHSCOPE_API_KEY',
    tier: 'paid',
    accessTier: 'paid',
    capabilities: ['chat', 'code', 'reasoning', 'vision'],
    billingNote: 'Alibaba Cloud Model Studio (DashScope compatible OpenAI; requiere cuota gratuita inicial o saldo activo)',
    keyUrl: 'https://modelstudio.console.alibabacloud.com/',
    keyLabel: 'Ir a Alibaba Model Studio',
  },
  'Moonshot Kimi': {
    type: 'openai_compatible',
    url: 'https://api.moonshot.ai/v1/chat/completions',
    model: 'kimi-k2-0711-preview',
    envVar: 'MOONSHOT_API_KEY',
    tier: 'paid',
    accessTier: 'paid',
    capabilities: ['chat', 'code', 'reasoning'],
    billingNote: 'Moonshot AI Platform · requiere saldo o créditos API activos',
    keyUrl: 'https://platform.moonshot.ai/console/api-keys',
    keyLabel: 'Ir a Moonshot Platform',
  },
};

export function isKeyOptionalRemoteUrl(url: string): boolean {
  try {
    const parsed = new URL(String(url || '').trim());
    const host = parsed.hostname.toLowerCase();
    return host === 'gen.pollinations.ai' || host === 'text.pollinations.ai';
  } catch {
    return false;
  }
}

export function resolveProviderType(
  name: string,
  config: Pick<ProviderConfig, 'type' | 'url'>
): Exclude<ProviderType, 'auto'> {
  const explicit = String(config.type || '').trim().toLowerCase();
  if (
    explicit === 'openai_compatible' ||
    explicit === 'gemini' ||
    explicit === 'anthropic' ||
    explicit === 'ollama' ||
    explicit === 'lm_studio'
  ) {
    // Prevent remote provider presets from spoofing local adapter types
    if ((explicit === 'lm_studio' || explicit === 'ollama') && isExplicitRemoteProviderName(name)) {
      return 'openai_compatible';
    }
    return explicit;
  }
  const lowered = String(name || '').trim().toLowerCase();
  const urlLower = String(config.url || '').trim().toLowerCase();
  if (
    lowered.includes('gemini') ||
    urlLower.includes('generativelanguage.googleapis.com')
  ) {
    return 'gemini';
  }
  if (
    lowered.includes('anthropic') ||
    lowered.includes('claude') ||
    urlLower.includes('api.anthropic.com')
  ) {
    return 'anthropic';
  }
  if (
    !isExplicitRemoteProviderName(name) &&
    (lowered.includes('ollama') ||
      (urlLower.includes('/api/chat') && isLocalLoopbackUrl(urlLower)))
  ) {
    return 'ollama';
  }
  if (isLmStudioProvider(name, explicit, config.url)) {
    return 'lm_studio';
  }
  return 'openai_compatible';
}

export function sanitizeApiKey(raw: unknown): string {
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

export class HttpProviderError extends Error {
  status?: number;
  headers?: Record<string, string>;

  constructor(
    message: string,
    status?: number,
    headers?: Headers | Record<string, string> | null
  ) {
    super(redactSecrets(message));
    this.name = 'HttpProviderError';
    this.status = status;
    this.headers = headers ? normalizeHeadersRecord(headers) : undefined;
  }
}

export function maskApiKey(raw: unknown): string {
  const clean = sanitizeApiKey(raw);
  if (!clean) return '';
  if (clean.length <= 8) {
    return `••••${clean.slice(-2)}`;
  }
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
}

export function isSharedUpstreamFreePoolError(message: string): boolean {
  const lower = String(message || '').toLowerCase();
  if (!lower) return false;
  return (
    lower.includes('upstream_provider_shared_pool') ||
    lower.includes('temporarily rate-limited upstream') ||
    lower.includes('pool gratuito compartido en openrouter') ||
    (lower.includes(':free') && lower.includes('rate-limited upstream'))
  );
}

export function isQuotaOrKeyError(message: string): boolean {
  const lower = String(message || '').toLowerCase();
  if (!lower) return false;
  if (
    isSharedUpstreamFreePoolError(lower) ||
    isContextOverflowError(message) ||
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
    lower.includes('balance is insufficient') ||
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
    lower.includes('model_locked') ||
    lower.includes('more than your balance') ||
    lower.includes('saldo de pollinations insuficiente') ||
    lower.includes('402') ||
    lower.includes('423') ||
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

function isBillingOrBalanceDetail(cleanDetail: string): boolean {
  const lower = cleanDetail.toLowerCase();
  return (
    lower.includes('billing_no_api_budget_configured') ||
    lower.includes('payment_method_required') ||
    lower.includes('verified payment card') ||
    lower.includes('payment card') ||
    lower.includes('add one on the billing') ||
    lower.includes('billing page') ||
    lower.includes('topping up credits') ||
    lower.includes('balance is insufficient') ||
    lower.includes('insufficient balance') ||
    lower.includes('no resource package') ||
    lower.includes('please recharge') ||
    /"code"\s*:\s*"?1113"?/i.test(cleanDetail) ||
    lower.includes('insufficient_quota') ||
    lower.includes('quota_exceeded') ||
    lower.includes('model_locked') ||
    lower.includes('need a subscription') ||
    lower.includes('more than your balance') ||
    lower.includes('saldo insuficiente') ||
    lower.includes('credito') ||
    lower.includes('créditos')
  );
}

export function formatAuthError(
  code: number,
  detail: string,
  providerName?: string,
  url?: string
): string {
  const { text: cleanDetail } = sanitizeUpstreamErrorDetail(detail);
  const lowerDetail = cleanDetail.toLowerCase();
  const lowerUrl = (url || '').toLowerCase();
  const lowerName = (providerName || '').toLowerCase();

  if (isBillingOrBalanceDetail(cleanDetail)) {
    if (lowerUrl.includes('aionlabs.ai') || lowerDetail.includes('aionlabs.ai')) {
      return `Acceso restringido por verificación de facturación en AionLabs (HTTP ${code}): el nivel gratuito exige registrar una tarjeta de pago verificada o recargar créditos en https://api.aionlabs.ai/app/billing/ (tu API Key es válida, pero la cuenta aún no está verificada). (${cleanDetail})`;
    }
    if (
      lowerDetail.includes('verified payment card') ||
      lowerDetail.includes('payment card') ||
      lowerDetail.includes('billing page') ||
      lowerDetail.includes('topping up credits') ||
      lowerDetail.includes('payment_method_required')
    ) {
      return `Acceso restringido por facturación o verificación de tarjeta (HTTP ${code}): el proveedor exige registrar una tarjeta de pago verificada o recargar créditos en su panel de facturación (tu API Key puede ser válida, pero la cuenta requiere verificación). (${cleanDetail})`;
    }
    return `Saldo, cuota o suscripción requerida (HTTP ${code}): esta cuenta no tiene créditos o plan activo suficiente en el proveedor. (${cleanDetail})`;
  }

  let hint = '';
  if (lowerUrl.includes('groq.com') || lowerName.includes('groq')) {
    hint =
      ' En Groq la clave debe empezar por "gsk_" (creada en console.groq.com/keys), sin comillas ni el texto "Bearer".';
  } else if (lowerUrl.includes('openrouter.ai') || lowerName.includes('openrouter')) {
    if (
      lowerDetail.includes('missing authentication header') ||
      lowerDetail.includes('no auth credentials')
    ) {
      return `Error de configuración/autenticación en OpenRouter (HTTP ${code}): falta la cabecera Authorization Bearer o la credencial no pudo descifrarse antes del envío. (${cleanDetail})`;
    }
    hint = ' En OpenRouter la clave suele empezar por "sk-or-".';
  } else if (lowerUrl.includes('mistral.ai') || lowerName.includes('mistral')) {
    hint = ' Verifica que hayas copiado una API Key válida de console.mistral.ai.';
  } else if (lowerUrl.includes('nvidia.com') || lowerName.includes('nvidia')) {
    if (
      lowerDetail.includes('jwt') ||
      lowerDetail.includes('dot delimiter')
    ) {
      return `Error de autenticación en NVIDIA NIM (HTTP ${code}): el gateway rechazó el token por serialización JWT inválida (${cleanDetail}). Esto ocurre si la credencial está cifrada, corrupta o no corresponde a una API Key válida de NVIDIA NIM ("nvapi-...").`;
    }
    hint = ' En NVIDIA NIM la clave suele empezar por "nvapi-".';
  } else if (lowerUrl.includes('anthropic.com') || lowerName.includes('anthropic')) {
    hint = ' En Anthropic la clave debe empezar por "sk-ant-".';
  } else if (lowerUrl.includes('sambanova.ai') || lowerName.includes('sambanova')) {
    hint = ' Verifica tu API Key y método de pago en cloud.sambanova.ai/plans/billing.';
  } else if (lowerUrl.includes('siliconflow.') || lowerName.includes('siliconflow')) {
    hint = ' Verifica tu API Key y saldo disponible en cloud.siliconflow.com/account/ak.';
  } else if (lowerUrl.includes('scaleway.ai') || lowerName.includes('scaleway')) {
    hint = ' Verifica tu Secret Key IAM y estado de facturación en console.scaleway.com/iam/api-keys.';
  } else if (lowerUrl.includes('cohere.ai') || lowerName.includes('cohere')) {
    hint = ' En Cohere el endpoint /compatibility/v1/chat/completions exige Authorization: Bearer <COHERE_API_KEY> descifrada e íntegra (dashboard.cohere.com/api-keys).';
  } else if (lowerUrl.includes('pollinations.ai') || lowerName.includes('pollinations')) {
    hint = ' En gen.pollinations.ai se requiere una API Key válida (enter.pollinations.ai/keys); sin clave devuelve HTTP 401. Solo el endpoint legacy text.pollinations.ai/openai acepta peticiones públicas con límites estrictos.';
  } else if (lowerUrl.includes('huggingface.co') || lowerName.includes('hugging')) {
    hint = ' En Hugging Face crea un token con permisos de Inference Providers y saldo/plan PRO en huggingface.co/settings/tokens.';
  }
  return `Error de autenticación (${code})${providerName ? ` en ${providerName}` : ''}: verifica tu API Key y permisos.${hint} ${cleanDetail}`.trim();
}

function isTransientHighDemandError(message: string): boolean {
  const lower = String(message || '').toLowerCase();
  return (
    lower.includes('503') ||
    lower.includes('unavailable') ||
    lower.includes('high demand') ||
    lower.includes('overloaded') ||
    lower.includes('temporarily') ||
    lower.includes('try again later') ||
    lower.includes('502') ||
    lower.includes('504')
  );
}

function resolveAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error && reason.message.trim()) {
    return reason;
  }
  if (typeof reason === 'string' && reason.trim()) {
    return new Error(reason.trim());
  }
  return new Error('Solicitud cancelada por el usuario.');
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw resolveAbortError(signal);
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  if (signal.aborted) {
    return Promise.reject(resolveAbortError(signal));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(resolveAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function createLinkedController(
  timeoutMs: number,
  externalSignal?: AbortSignal
): { controller: AbortController; timedOut: () => boolean; cleanup: () => void } {
  const controller = new AbortController();
  let isTimedOut = false;
  const timer = setTimeout(() => {
    isTimedOut = true;
    controller.abort(
      new Error(`Tiempo de espera agotado (${Math.round(timeoutMs / 1000)}s). El proveedor tardó demasiado en responder.`)
    );
  }, timeoutMs);
  const onExternalAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  return {
    controller,
    timedOut: () => isTimedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

export function sanitizeUpstreamErrorDetail(rawDetail: string): {
  text: string;
  isHtml: boolean;
} {
  const raw = String(rawDetail || '').trim();
  if (!raw) return { text: '', isHtml: false };
  const isHtml =
    /^\s*<(?:!doctype\s+html|html|head|body|title|h1|p|div|pre)\b/i.test(raw) ||
    /<\/(?:html|head|body|title|h1|p)>/i.test(raw);
  if (!isHtml) {
    return { text: raw.replace(/\s+/g, ' ').trim(), isHtml: false };
  }
  const withoutScripts = raw
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ');
  const textWithBreaks = withoutScripts
    .replace(/<\/(?:title|h1|h2|h3|p|div|li|br|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ');
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const line of textWithBreaks.split(/\r?\n/)) {
    const cleanLine = line.replace(/\s+/g, ' ').trim();
    if (!cleanLine) continue;
    const key = cleanLine.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(cleanLine);
  }
  const summarized = (parts.join(' — ') || 'Not Found').slice(0, 280).trim();
  return { text: summarized, isHtml: true };
}

function extractNotFoundRoutePath(cleanDetail: string): string | null {
  if (!cleanDetail.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(cleanDetail) as { path?: unknown; error?: unknown };
    if (typeof parsed.path === 'string' && parsed.path.trim()) {
      return parsed.path.trim();
    }
  } catch {
    // fallback regex if truncated JSON
    const m = cleanDetail.match(/"path"\s*:\s*"([^"]{1,160})"/i);
    if (m?.[1]) return m[1].trim();
  }
  return null;
}

function findPresetPathForOrigin(parsed: URL): string | null {
  const origin = parsed.origin.toLowerCase();
  for (const preset of Object.values(PROVIDER_PRESETS)) {
    try {
      const pUrl = new URL(preset.url);
      if (pUrl.origin.toLowerCase() === origin && preset.type === 'openai_compatible') {
        return pUrl.pathname;
      }
    } catch {
      continue;
    }
  }
  return null;
}

export function resolveOpenAICompatibleChatUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return trimmed;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return trimmed;
  }
  const host = parsed.hostname.toLowerCase();
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (host === 'text.pollinations.ai' && cleanPath === '/openai') {
    return trimmed;
  }
  if (!cleanPath) {
    const presetPath = findPresetPathForOrigin(parsed);
    if (presetPath) {
      parsed.pathname = presetPath;
      return parsed.toString();
    }
  }
  if (/(?:\/chat\/completions|\/completions|\/responses|\/messages)$/i.test(cleanPath)) {
    return trimmed;
  }
  if (/^\/client\/v4\/accounts\/[^/]+\/ai$/i.test(cleanPath)) {
    parsed.pathname = `${cleanPath}/v1/chat/completions`;
    return parsed.toString();
  }
  if (
    /(?:\/v\d+(?:beta)?(?:\/openai)?|\/openai\/v\d+|\/v\d+\/openai|\/compatible-mode\/v\d+|\/inference(?:\/v\d+)?|\/ai\/v\d+)$/i.test(
      cleanPath
    )
  ) {
    parsed.pathname = `${cleanPath}/chat/completions`;
    return parsed.toString();
  }
  return trimmed;
}

export function resolveOpenAICompatibleModelsUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return trimmed;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return trimmed.replace(/\/chat\/completions$|\/completions$/, '/models');
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (!cleanPath) {
    const presetPath = findPresetPathForOrigin(parsed);
    if (presetPath) {
      parsed.pathname = presetPath.replace(
        /\/(?:chat\/completions|completions|responses)$/i,
        '/models'
      );
      return parsed.toString();
    }
  }
  if (/\/models$/i.test(cleanPath)) {
    return parsed.toString();
  }
  if (/(?:\/chat\/completions|\/completions|\/responses)$/i.test(cleanPath)) {
    parsed.pathname = cleanPath.replace(
      /\/(?:chat\/completions|completions|responses)$/i,
      '/models'
    );
    return parsed.toString();
  }
  if (/^\/client\/v4\/accounts\/[^/]+\/ai$/i.test(cleanPath)) {
    parsed.pathname = `${cleanPath}/v1/models`;
    return parsed.toString();
  }
  if (
    /(?:\/v\d+(?:beta)?(?:\/openai)?|\/openai\/v\d+|\/v\d+\/openai|\/compatible-mode\/v\d+|\/inference(?:\/v\d+)?|\/ai\/v\d+)$/i.test(
      cleanPath
    )
  ) {
    parsed.pathname = `${cleanPath}/models`;
    return parsed.toString();
  }
  return trimmed.replace(/\/chat\/completions$|\/completions$/, '/models');
}

function formatGenericProviderHttpError(
  status: number,
  rawDetail: string,
  url: string,
  providerLabel?: string
): string {
  const { text: cleanDetail, isHtml } = sanitizeUpstreamErrorDetail(rawDetail);
  const lowerDetail = cleanDetail.toLowerCase();
  const lowerUrl = String(url || '').toLowerCase();
  if (
    (status === 404 || lowerDetail.includes('7003')) &&
    (lowerDetail.includes('could not route to') ||
      lowerDetail.includes('/client/v4/accounts/') ||
      lowerDetail.includes('%7baccount_id%7d') ||
      lowerDetail.includes('{account_id}') ||
      lowerUrl.includes('api.cloudflare.com/client/v4/accounts/'))
  ) {
    return `Endpoint de Cloudflare Workers AI inválido (HTTP ${status}, código 7003): verifica que hayas reemplazado "{ACCOUNT_ID}" por tu Account ID real y que el Endpoint termine en "/ai/v1/chat/completions". (${cleanDetail})`;
  }
  if (isBillingOrBalanceDetail(cleanDetail)) {
    const isZhipuOrZai =
      lowerUrl.includes('api.z.ai') ||
      lowerUrl.includes('bigmodel.cn') ||
      lowerUrl.includes('zhipu') ||
      /"code"\s*:\s*"?1113"?/i.test(cleanDetail) ||
      lowerDetail.includes('no resource package');
    if (isZhipuOrZai) {
      return `Saldo o paquete de recursos agotado en Z.AI / BigModel (HTTP ${status}): esta cuenta no tiene saldo o paquete activo (código 1113). Recarga créditos en el panel del proveedor o cambia a otro proveedor. (${cleanDetail})`;
    }
    if (lowerUrl.includes('aionlabs.ai') || lowerDetail.includes('aionlabs.ai')) {
      return `Acceso restringido por verificación de facturación en AionLabs (HTTP ${status}): el nivel gratuito exige registrar una tarjeta de pago verificada o recargar créditos en https://api.aionlabs.ai/app/billing/. (${cleanDetail})`;
    }
  }
  if (status === 410) {
    const prefix = providerLabel ? `en ${providerLabel} ` : '';
    return `El endpoint o modelo configurado ${prefix}fue retirado oficialmente (HTTP 410 Gone). Actualiza la URL del proveedor o selecciona otro modelo/proveedor activo. (${cleanDetail || 'Gone'})`;
  }
  if (status === 404) {
    const prefix = providerLabel ? `en ${providerLabel} ` : '';
    const notFoundPath = !isHtml ? extractNotFoundRoutePath(cleanDetail) : null;
    const hint = isHtml
      ? `El servidor ${prefix}devolvió una página HTML (HTTP 404, recurso no encontrado).`
      : notFoundPath
        ? `El servidor ${prefix}devolvió HTTP 404 para la ruta "${notFoundPath}" (recurso no encontrado).`
        : `Endpoint o recurso no encontrado ${prefix}(HTTP 404).`;
    return `${hint} Verifica que la URL del proveedor incluya la ruta base correcta y el sufijo completo (por ejemplo "/chat/completions"). (${cleanDetail || 'Not Found'})`;
  }
  const labelPart = providerLabel ? ` en ${providerLabel}` : '';
  return `Error HTTP ${status}${labelPart}: ${cleanDetail || 'Sin detalle del proveedor'}`;
}

export function formatOpenAICompatibleHttpError(
  status: number,
  detail: string,
  url = ''
): string {
  const { text: cleanDetail, isHtml } = sanitizeUpstreamErrorDetail(detail);
  const lowerDetail = cleanDetail.toLowerCase();
  const lowerUrl = String(url || '').toLowerCase();
  if (isSharedUpstreamFreePoolError(cleanDetail)) {
    return `Saturación temporal del pool gratuito compartido en OpenRouter (HTTP ${status}): este modelo gratuito está limitado momentáneamente por el proveedor upstream (tu API Key está bien). Intenta de nuevo en unos segundos, usa "openrouter/free" o cambia a otro proveedor. (${cleanDetail})`;
  }
  if (
    status === 429 &&
    (lowerDetail.includes('tokens per minute') || lowerDetail.includes('(tpm)')) &&
    !isContextOverflowError(cleanDetail, status)
  ) {
    return `Límite temporal de tokens por minuto (TPM) alcanzado en la clave actual (HTTP ${status}). Rotando a otra clave disponible o proveedor alternativo. (${cleanDetail})`;
  }
  if (isContextOverflowError(cleanDetail, status)) {
    return `Solicitud demasiado extensa para el límite de contexto, salida o tokens por petición del modelo actual (HTTP ${status}). Reduce la longitud del contexto, historial o salida, o usa un modelo con mayor ventana. (${cleanDetail})`;
  }
  if (
    lowerUrl.includes('pollinations.ai') &&
    (lowerDetail.includes('free_limit') ||
      lowerDetail.includes('free limit reached') ||
      lowerDetail.includes('rate_limited') ||
      lowerDetail.includes('previous request is still running'))
  ) {
    return `Límite público temporal de Pollinations alcanzado (1 petición simultánea / cada 45s sin API Key). Espera unos segundos o configura una clave gratuita en enter.pollinations.ai. (${cleanDetail})`;
  }
  if (
    status === 402 ||
    status === 423 ||
    lowerDetail.includes('billing_no_api_budget_configured') ||
    lowerDetail.includes('payment_method_required') ||
    lowerDetail.includes('verified payment card') ||
    lowerDetail.includes('payment card') ||
    lowerDetail.includes('billing page') ||
    lowerDetail.includes('topping up credits') ||
    lowerDetail.includes('balance is insufficient') ||
    lowerDetail.includes('insufficient balance') ||
    lowerDetail.includes('no resource package') ||
    lowerDetail.includes('please recharge') ||
    /"code"\s*:\s*"?1113"?/i.test(cleanDetail) ||
    lowerDetail.includes('model_locked') ||
    lowerDetail.includes('need a subscription')
  ) {
    if (
      lowerUrl.includes('api.z.ai') ||
      lowerUrl.includes('bigmodel.cn') ||
      lowerUrl.includes('zhipu') ||
      /"code"\s*:\s*"?1113"?/i.test(cleanDetail) ||
      lowerDetail.includes('no resource package')
    ) {
      return `Saldo o paquete de recursos agotado en Z.AI / BigModel (HTTP ${status}): esta cuenta no tiene saldo suficiente ni paquete de recursos activo (código 1113). Recarga saldo en el panel del proveedor o cambia a Groq, Gemini u OpenRouter. (${cleanDetail})`;
    }
    if (lowerUrl.includes('aionlabs.ai') || lowerDetail.includes('aionlabs.ai')) {
      return `Acceso restringido por verificación de facturación en AionLabs (HTTP ${status}): el nivel gratuito exige registrar una tarjeta de pago verificada o recargar créditos en https://api.aionlabs.ai/app/billing/. (${cleanDetail})`;
    }
    if (lowerUrl.includes('mistral.ai')) {
      return `Plan o suscripción requerida en Mistral (HTTP ${status}): esta cuenta aún no tiene activado un plan o presupuesto de API. Entra en admin.mistral.ai (Billing / Subscriptions) para activar un plan o añadir presupuesto, o usa otro proveedor como Groq o Gemini. (${cleanDetail})`;
    }
    if (lowerUrl.includes('sambanova.ai')) {
      return `Método de pago o créditos requeridos en SambaNova (HTTP ${status}): SambaNova Cloud requiere añadir un método de pago o saldo activo en cloud.sambanova.ai/plans/billing. Si buscas uso gratuito, cambia a Groq, Gemini o Pollinations. (${cleanDetail})`;
    }
    if (lowerUrl.includes('siliconflow.')) {
      return `Saldo insuficiente en SiliconFlow (HTTP ${status}): esta cuenta no tiene créditos activos para este modelo. Recarga saldo en cloud.siliconflow.com o usa proveedores gratuitos como Groq, Gemini o Pollinations. (${cleanDetail})`;
    }
    if (lowerUrl.includes('scaleway.ai')) {
      return `Modelo bloqueado o saldo requerido en Scaleway (HTTP ${status}): Scaleway Generative APIs deshabilitó este modelo por límite o falta de facturación activa. Revisa console.scaleway.com o cambia a Groq, Gemini, OpenRouter o Cohere. (${cleanDetail})`;
    }
    if (lowerUrl.includes('pollinations.ai')) {
      return `Saldo de Pollinations insuficiente para este modelo (HTTP ${status}, requiere créditos Pollen en enter.pollinations.ai). Cambia a otro proveedor como Groq, Gemini u OpenRouter. (${cleanDetail})`;
    }
    return `Saldo, recarga o suscripción requerida (HTTP ${status}): esta cuenta no tiene créditos, método de pago verificado o plan activo para usar la API. Activa un plan/saldo en el proveedor o cambia a otra API Key. (${cleanDetail})`;
  }
  if (
    lowerDetail.includes('insufficient_quota') ||
    lowerDetail.includes('quota_exceeded') ||
    lowerDetail.includes('credit')
  ) {
    return `Cuota o créditos agotados (HTTP ${status}): esta API Key alcanzó su límite de saldo o créditos. Cambia a otra API Key para continuar. (${cleanDetail})`;
  }
  if (
    status === 429 ||
    lowerDetail.includes('rate_limit') ||
    lowerDetail.includes('quota')
  ) {
    return `Límite de velocidad temporal alcanzado (HTTP ${status}): demasiado tráfico en esta API Key. Rotando o esperando recuperación automática. (${cleanDetail})`;
  }
  if (status === 503 || status === 502 || status === 504) {
    return `Saturación temporal en los servidores del proveedor (HTTP ${status}). Es un pico momentáneo de demanda; inténtalo de nuevo en unos segundos. (${cleanDetail})`;
  }
  if (
    (status === 404 || lowerDetail.includes('7003')) &&
    (lowerDetail.includes('could not route to') ||
      lowerDetail.includes('/client/v4/accounts/') ||
      lowerDetail.includes('%7baccount_id%7d') ||
      lowerDetail.includes('{account_id}') ||
      (lowerUrl.includes('api.cloudflare.com/client/v4/accounts/') &&
        !lowerDetail.includes('model')))
  ) {
    if (
      lowerDetail.includes('%7baccount_id%7d') ||
      lowerDetail.includes('{account_id}') ||
      lowerDetail.includes('object identifier is invalid')
    ) {
      return `Endpoint de Cloudflare Workers AI inválido (HTTP ${status}, código 7003): no se reemplazó "{ACCOUNT_ID}" o el Account ID es incorrecto, o falta "/chat/completions" al final de la URL. Usa https://api.cloudflare.com/client/v4/accounts/TU_ACCOUNT_ID/ai/v1/chat/completions con tu ID real. (${cleanDetail})`;
    }
    return `Ruta de Cloudflare Workers AI no encontrada (HTTP ${status}, código 7003). Verifica tu Account ID y asegúrate de que el Endpoint termine en "/ai/v1/chat/completions". (${cleanDetail})`;
  }
  if (lowerDetail.includes('model_terms_required')) {
    return `Este modelo requiere aceptar términos adicionales en la consola del proveedor (o no es un modelo de chat estándar).${lowerUrl.includes('groq.com') ? ' Para chat en Groq te recomendamos usar "openai/gpt-oss-120b" o "openai/gpt-oss-20b".' : ''} (${cleanDetail})`;
  }
  if (
    lowerDetail.includes('model_not_found') ||
    lowerDetail.includes('invalid_model') ||
    lowerDetail.includes('invalid model') ||
    lowerDetail.includes('model does not exist') ||
    lowerDetail.includes('requested model is not available') ||
    lowerDetail.includes('is not compatible with this api') ||
    (status === 404 && !isHtml && lowerDetail.includes('model'))
  ) {
    if (lowerUrl.includes('groq.com')) {
      return `El modelo seleccionado no existe o fue retirado en Groq. Pulsa "Ver modelos" o usa "openai/gpt-oss-120b". (${cleanDetail})`;
    }
    if (lowerUrl.includes('mistral.ai')) {
      return `El modelo seleccionado no sirve para chat o no es válido en Mistral (ej. modelos OCR o de audio). Pulsa "Ver modelos" o usa "mistral-small-latest". (${cleanDetail})`;
    }
    if (lowerUrl.includes('cohere.ai')) {
      return `El modelo seleccionado no es compatible con chat en Cohere (ej. modelos parse, embed o rerank). Pulsa "Ver modelos" o usa "command-a-03-2025". (${cleanDetail})`;
    }
    if (lowerUrl.includes('deepseek.com')) {
      return `El modelo seleccionado no existe o fue retirado en DeepSeek. Usa "deepseek-flash" o "deepseek-v4-pro". (${cleanDetail})`;
    }
    if (lowerUrl.includes('cerebras.ai')) {
      return `El modelo seleccionado no existe o fue retirado en Cerebras. Pulsa "Ver modelos" o usa "gpt-oss-120b". (${cleanDetail})`;
    }
    if (lowerUrl.includes('siliconflow.')) {
      return `El modelo seleccionado no existe o no está activo en SiliconFlow. Pulsa "Ver modelos" para elegir uno disponible o usa "Qwen/Qwen3-8B". (${cleanDetail})`;
    }
    if (lowerUrl.includes('pollinations.ai')) {
      if (lowerDetail.includes(':classic')) {
        return `El endpoint público gratuito de Pollinations rechazó el alias clásico ("openai/gpt-6-luna:classic"). Configura una API Key gratuita en enter.pollinations.ai (o usa Groq, Gemini u OpenRouter) en Proveedores para ejecutar solicitudes sin caché. (${cleanDetail})`;
      }
      return `El modelo seleccionado no está disponible para chat en Pollinations. Pulsa "Ver modelos" o usa "openai". (${cleanDetail})`;
    }
    return `Modelo inválido o no compatible con chat (HTTP ${status}). Pulsa "Ver modelos" para elegir uno activo. (${cleanDetail})`;
  }
  if (status === 410) {
    return `Este endpoint o modelo fue retirado oficialmente por el proveedor (HTTP 410 Gone). Cambia a un modelo/proveedor activo o actualiza la URL configurada. (${cleanDetail || 'Gone'})`;
  }
  if (status === 404) {
    const notFoundPath = !isHtml ? extractNotFoundRoutePath(cleanDetail) : null;
    const baseHint = isHtml
      ? 'El servidor remoto devolvió una página HTML (HTTP 404, recurso no encontrado).'
      : notFoundPath
        ? `El servidor remoto devolvió HTTP 404 para la ruta "${notFoundPath}" (recurso no encontrado).`
        : 'El endpoint configurado devolvió HTTP 404 (ruta o recurso no encontrado).';
    return `${baseHint} Verifica que la URL del proveedor esté completa (por ejemplo terminando en "/v1/chat/completions") y que el modelo o servicio exista. (${cleanDetail || 'Not Found'})`;
  }
  return `Error HTTP ${status}: ${cleanDetail}`;
}

function detectPollinationsBalanceError(url: string, text: string): string | null {
  if (!url.toLowerCase().includes('pollinations.ai')) return null;
  if (
    /(that is more than your balance|enter\.pollinations\.ai\/top-up|this request needs about \$|insufficient pollen|pollen balance|requires? pollen|need .* pollen)/i.test(
      text
    )
  ) {
    return 'Saldo de Pollinations insuficiente para este modelo (requiere créditos Pollen en enter.pollinations.ai). Cambia a otro proveedor como Groq, Gemini u OpenRouter.';
  }
  return null;
}

export function migrateDeprecatedProviderUrl(rawUrl: string): string {
  const clean = String(rawUrl || '').trim();
  if (/^https:\/\/models\.inference\.ai\.azure\.com(?:\/|$)/i.test(clean)) {
    return 'https://models.github.ai/inference/chat/completions';
  }
  return clean;
}

export function isRetiredGitHubModelsUrl(rawUrl: string): boolean {
  try {
    const host = new URL(String(rawUrl || '').trim()).hostname.toLowerCase();
    return host === 'models.inference.ai.azure.com' || host === 'models.github.ai';
  } catch {
    return false;
  }
}

export function assertProviderEndpointActive(rawUrl: string): void {
  if (isRetiredGitHubModelsUrl(rawUrl)) {
    throw new Error(
      'GitHub Models (models.inference.ai.azure.com / models.github.ai) fue retirado oficialmente el 30 de julio de 2026 y ya no procesa inferencia ni listado de modelos. Configura un proveedor vigente como Groq, Google Gemini, OpenRouter o Azure AI Foundry.'
    );
  }
}

export function findProviderUrlPlaceholderIssue(rawUrl: string): string | null {
  const clean = String(rawUrl || '').trim();
  if (!clean) return 'Falta la URL del endpoint.';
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
    return `Proveedor no configurado: reemplaza "${token || 'ACCOUNT_ID'}" por tu Account ID real de Cloudflare Workers AI.`;
  }
  if (token) {
    return `Configuración incompleta: la URL contiene el marcador "${token}" sin reemplazar.`;
  }
  return null;
}

function assertUsableApiKey(
  providerName: string,
  cleanKey: string,
  validatedUrl: string,
  ptype: Exclude<ProviderType, 'auto'>
): void {
  if (cleanKey && isAnyEncryptedSecret(cleanKey)) {
    throw new Error(
      `Error de descifrado/configuración en ${providerName}: la credencial permanece cifrada y no puede enviarse en cabeceras HTTP.`
    );
  }
  if (
    ptype !== 'ollama' &&
    ptype !== 'lm_studio' &&
    !isLocalLoopbackUrl(validatedUrl) &&
    !isKeyOptionalRemoteUrl(validatedUrl) &&
    !cleanKey
  ) {
    throw new Error(`Configuración incompleta: ${providerName}`);
  }
}

export function detectProviderConfigIssue(
  name: string,
  cfg: Pick<ProviderConfig, 'type' | 'url' | 'model' | 'key' | 'backupKeys'> & {
    decryptionIssue?: string;
  }
): { issue: string; incomplete: boolean } | null {
  const url = String(cfg.url || '').trim();
  const model = String(cfg.model || '').trim();
  if (!url || !model) {
    return {
      issue: !url ? 'Falta configurar la URL del endpoint.' : 'Falta configurar el modelo.',
      incomplete: true,
    };
  }
  if (isRetiredGitHubModelsUrl(url)) {
    return {
      issue: 'Endpoint retirado oficialmente (GitHub Models descontinuado en julio de 2026).',
      incomplete: true,
    };
  }
  const placeholderIssue = findProviderUrlPlaceholderIssue(url);
  if (placeholderIssue) {
    return { issue: placeholderIssue, incomplete: true };
  }
  const ptype = resolveProviderType(name, cfg);
  const localKind = resolveAuthorizedLocalKind(name, ptype, url);
  if (localKind) {
    try {
      validateLocalProviderUrl(url, localKind);
    } catch (err: unknown) {
      return {
        issue: err instanceof Error ? err.message : 'Endpoint local inválido.',
        incomplete: true,
      };
    }
  } else {
    try {
      validateEndpointUrl(url);
      if (isLocalLoopbackUrl(url)) {
        return {
          issue: 'Dirección loopback restringida para proveedores remotos.',
          incomplete: true,
        };
      }
    } catch (err: unknown) {
      return {
        issue: err instanceof Error ? err.message : 'Endpoint URL inválido.',
        incomplete: true,
      };
    }
  }
  if (cfg.decryptionIssue) {
    return {
      issue: cfg.decryptionIssue,
      incomplete: false,
    };
  }
  if (cfg.key && isAnyEncryptedSecret(cfg.key)) {
    return {
      issue: 'Error de descifrado AES-GCM: la API Key está cifrada y no se pudo descifrar.',
      incomplete: false,
    };
  }
  const hasAnyBackup = (cfg.backupKeys || []).some(
    (b) => b.enabled !== false && !b.exhausted && Boolean(b.key) && !isAnyEncryptedSecret(b.key)
  );
  if (
    !cfg.key &&
    !hasAnyBackup &&
    ptype !== 'ollama' &&
    ptype !== 'lm_studio' &&
    !isLocalLoopbackUrl(url) &&
    !isKeyOptionalRemoteUrl(url)
  ) {
    return {
      issue: 'Sin API Key configurada para este proveedor remoto.',
      incomplete: false,
    };
  }
  return null;
}

async function readUpstreamJson<T>(res: Response, providerName: string): Promise<T> {
  const raw = await res.text();
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`${providerName} devolvió una respuesta vacía (HTTP ${res.status}).`);
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    if (trimmed === 'OK' && providerName.toLowerCase().includes('github')) {
      throw new Error(
        'GitHub Models fue retirado oficialmente el 30 de julio de 2026 (su endpoint ahora responde texto plano "OK" sin inferencia). Cambia a Groq, Google Gemini, OpenRouter o Azure AI Foundry.'
      );
    }
    if (trimmed.startsWith('<')) {
      throw new Error(
        `${providerName} devolvió HTML en lugar de JSON (HTTP ${res.status}). Verifica que el Endpoint sea correcto.`
      );
    }
    throw new Error(
      `${providerName} devolvió una respuesta que no es JSON válido: ${trimmed.slice(0, 180)}`
    );
  }
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 45_000,
  externalSignal?: AbortSignal,
  allowLocal = false
): Promise<Response> {
  throwIfAborted(externalSignal);
  const { controller, timedOut, cleanup } = createLinkedController(
    timeoutMs,
    externalSignal
  );
  try {
    return await safeFetch(
      url,
      { ...init, signal: controller.signal },
      { allowLocal: allowLocal === true, allowRedirects: false }
    );
  } catch (err: unknown) {
    if (externalSignal?.aborted) {
      throw resolveAbortError(externalSignal);
    }
    if (timedOut() || (err instanceof Error && err.name === 'AbortError')) {
      throw new Error(
        `Tiempo de espera agotado (${Math.round(timeoutMs / 1000)}s). El proveedor tardó demasiado en responder.`
      );
    }
    throw new Error(
      `Error de conexión: ${redactSecrets(err instanceof Error ? err.message : String(err))}`
    );
  } finally {
    cleanup();
  }
}

async function readWithIdleTimeout<T>(
  promise: Promise<T>,
  idleTimeoutMs: number,
  externalSignal?: AbortSignal
): Promise<T> {
  throwIfAborted(externalSignal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(
              `El stream del proveedor dejó de responder durante ${Math.round(idleTimeoutMs / 1000)}s.`
            )
          );
        }, idleTimeoutMs);
        if (externalSignal) {
          onAbort = () => {
            if (timer) clearTimeout(timer);
            reject(resolveAbortError(externalSignal));
          };
          externalSignal.addEventListener('abort', onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (externalSignal && onAbort) {
      externalSignal.removeEventListener('abort', onAbort);
    }
  }
}

async function* iterateLines(
  body: ReadableStream<Uint8Array> | null,
  idleTimeoutMs = 60_000,
  externalSignal?: AbortSignal
): AsyncGenerator<string> {
  if (!body) return;
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await readWithIdleTimeout(
        reader.read(),
        idleTimeoutMs,
        externalSignal
      );
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        yield line.trim();
      }
    }
    const tail = buffer.trim();
    if (tail) yield tail;
  } finally {
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// --- Provider Clients ---

function createGeminiClient(apiKey: string, validatedUrl: string) {
  const cleanUrl = validatedUrl.trim().replace(/\/+$/, '');
  const versionMatch = cleanUrl.match(/\/(v1alpha|v1beta|v1)$/i);
  const apiVersion = versionMatch ? versionMatch[1].toLowerCase() : 'v1beta';
  const baseWithoutVersion = versionMatch
    ? cleanUrl.slice(0, -versionMatch[0].length)
    : cleanUrl;
  const isGoogleDefaultHost =
    !baseWithoutVersion ||
    baseWithoutVersion === 'https://generativelanguage.googleapis.com';

  return new GoogleGenAI({
    apiKey,
    apiVersion,
    httpOptions: {
      ...(isGoogleDefaultHost ? {} : { baseUrl: baseWithoutVersion }),
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function normalizeConversationMessages(
  messages: ChatMessageInput[]
): ChatMessageInput[] {
  const systemParts: string[] = [];
  const chatTurns: ChatMessageInput[] = [];

  for (const msg of messages) {
    const content = String(msg.content || '').trim();
    const images = msg.images && msg.images.length > 0 ? msg.images : undefined;
    if (!content && !images) continue;

    if (msg.role === 'system') {
      if (content) systemParts.push(content);
      continue;
    }

    const last = chatTurns[chatTurns.length - 1];
    if (last && last.role === msg.role) {
      last.content = [last.content, content].filter(Boolean).join('\n\n');
      if (images) {
        last.images = [...(last.images || []), ...images];
      }
    } else {
      chatTurns.push({
        role: msg.role,
        content,
        ...(images ? { images: [...images] } : {}),
      });
    }
  }

  if (chatTurns.length > 0 && chatTurns[0].role === 'assistant') {
    chatTurns.unshift({
      role: 'user',
      content: '[Contexto previo de la conversación activa]',
    });
  }

  const normalized: ChatMessageInput[] = [];
  if (systemParts.length > 0) {
    normalized.push({ role: 'system', content: systemParts.join('\n\n') });
  }
  normalized.push(...chatTurns);
  return normalized;
}

function buildGeminiSdkArgs(
  model: string,
  messages: ChatMessageInput[],
  abortSignal?: AbortSignal
) {
  const systemTexts: string[] = [];
  const contents: Array<{
    role: 'user' | 'model';
    parts: Array<
      | { text: string }
      | { inlineData: { mimeType: string; data: string } }
    >;
  }> = [];
  for (const msg of normalizeConversationMessages(messages)) {
    const text = String(msg.content || '');
    const images = msg.images || [];
    if (!text && images.length === 0) continue;
    if (msg.role === 'system') {
      if (text) systemTexts.push(text);
    } else {
      const parts: Array<
        | { text: string }
        | { inlineData: { mimeType: string; data: string } }
      > = [];
      for (const img of images) {
        parts.push({
          inlineData: { mimeType: img.mimeType, data: img.base64 },
        });
      }
      if (text) parts.push({ text });
      contents.push({
        role: msg.role === 'assistant' ? 'model' : 'user',
        parts,
      });
    }
  }
  if (contents.length === 0) {
    contents.push({ role: 'user', parts: [{ text: '' }] });
  }
  const config: { systemInstruction?: string; abortSignal?: AbortSignal } = {};
  if (systemTexts.length > 0) {
    config.systemInstruction = systemTexts.join('\n\n');
  }
  if (abortSignal) {
    config.abortSignal = abortSignal;
  }
  return {
    model: model.replace(/^models\//, ''),
    contents,
    config: Object.keys(config).length > 0 ? config : undefined,
  };
}

export interface GeminiFunctionToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<unknown>;
}

export interface GeminiInteractionsCitation {
  url: string;
  title?: string;
  source: 'url_citation' | 'google_search_result' | 'url_context_result';
}

export interface GeminiInteractionsOptions {
  previousInteractionId?: string;
  store?: boolean;
  background?: boolean;
  useGoogleSearch?: boolean;
  useUrlContext?: boolean;
  useCodeExecution?: boolean;
  functionTools?: GeminiFunctionToolSpec[];
  maxToolRounds?: number;
  onInteractionId?: (id: string) => void;
  onCitations?: (citations: GeminiInteractionsCitation[]) => void;
  onToolEvent?: (ev: { name: string; phase: 'call' | 'result'; detail?: string }) => void;
}

function isInteractionsOnlyError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.toLowerCase().includes('interactions api');
}

function isInteractionsModelName(model: string): boolean {
  const clean = model.replace(/^models\//, '').trim().toLowerCase();
  return (
    clean.startsWith('deep-research') ||
    clean.startsWith('antigravity') ||
    clean.includes('gemini-omni')
  );
}

function shouldUseGeminiInteractions(
  model: string,
  geminiOptions?: GeminiInteractionsOptions
): boolean {
  if (isInteractionsModelName(model)) return true;
  if (!geminiOptions) return false;
  return Boolean(
    geminiOptions.previousInteractionId ||
      geminiOptions.useGoogleSearch ||
      geminiOptions.useUrlContext ||
      geminiOptions.useCodeExecution ||
      geminiOptions.background ||
      (geminiOptions.functionTools && geminiOptions.functionTools.length > 0)
  );
}

export function buildGeminiInteractionTools(
  geminiOptions?: GeminiInteractionsOptions
): Array<Record<string, unknown>> {
  if (!geminiOptions) return [];
  const tools: Array<Record<string, unknown>> = [];
  if (geminiOptions.useGoogleSearch) {
    tools.push({ type: 'google_search' });
  }
  if (geminiOptions.useUrlContext) {
    tools.push({ type: 'url_context' });
  }
  if (geminiOptions.useCodeExecution) {
    tools.push({ type: 'code_execution' });
  }
  for (const fn of geminiOptions.functionTools || []) {
    tools.push({
      type: 'function',
      name: fn.name,
      description: fn.description,
      parameters: fn.parameters,
    });
  }
  return tools;
}

export function buildGeminiInteractionPayload(
  model: string,
  messages: ChatMessageInput[],
  options?: {
    geminiOptions?: GeminiInteractionsOptions;
    overrideInput?: unknown;
    previousInteractionIdOverride?: string;
    stream?: boolean;
  }
): Record<string, unknown> {
  const cleanModel = model.replace(/^models\//, '').trim();
  const systemTexts: string[] = [];
  const turns: string[] = [];
  const nonSystemMessages = messages.filter((m) => {
    if (m.role === 'system') {
      const txt = String(m.content || '').trim();
      if (txt) systemTexts.push(txt);
      return false;
    }
    return Boolean(String(m.content || '').trim() || (m.images && m.images.length > 0));
  });
  const lastMsg = nonSystemMessages[nonSystemMessages.length - 1];
  const prevId =
    options?.previousInteractionIdOverride ||
    options?.geminiOptions?.previousInteractionId;

  let input: unknown = options?.overrideInput;
  if (input === undefined) {
    if (prevId && lastMsg) {
      const images = lastMsg.images || [];
      const text = String(lastMsg.content || '');
      input =
        images.length > 0
          ? [
              ...images.map((img) => ({
                type: 'image' as const,
                data: img.base64,
                mime_type: img.mimeType,
              })),
              ...(text ? [{ type: 'text' as const, text }] : []),
            ]
          : text;
    } else {
      for (let i = 0; i < nonSystemMessages.length; i++) {
        const msg = nonSystemMessages[i];
        const text = String(msg.content || '').trim();
        if (!text) continue;
        if (nonSystemMessages.length > 1) {
          const label = msg.role === 'assistant' ? 'Asistente' : 'Usuario';
          turns.push(`${label}: ${text}`);
        } else {
          turns.push(text);
        }
      }
      const promptText = turns.join('\n\n') || String(lastMsg?.content || '');
      const images = lastMsg?.images || [];
      input =
        images.length > 0
          ? [
              ...images.map((img) => ({
                type: 'image' as const,
                data: img.base64,
                mime_type: img.mimeType,
              })),
              ...(promptText ? [{ type: 'text' as const, text: promptText }] : []),
            ]
          : promptText;
    }
  }

  const lower = cleanModel.toLowerCase();
  const isAgent =
    lower.startsWith('deep-research') || lower.startsWith('antigravity');
  const tools = isAgent ? [] : buildGeminiInteractionTools(options?.geminiOptions);

  const payload: Record<string, unknown> = isAgent
    ? {
        agent: cleanModel,
        input,
        ...(lower.startsWith('antigravity') ? { environment: 'remote' } : {}),
      }
    : {
        model: cleanModel,
        input,
      };

  if (systemTexts.length > 0) {
    payload.system_instruction = systemTexts.join('\n\n');
  }
  if (prevId) {
    payload.previous_interaction_id = prevId;
  }
  if (typeof options?.geminiOptions?.store === 'boolean' && !prevId) {
    payload.store = options.geminiOptions.store;
  }
  if (options?.geminiOptions?.background && isAgent) {
    payload.background = true;
  }
  if (tools.length > 0) {
    payload.tools = tools;
  }
  if (options?.stream) {
    payload.stream = true;
  }

  return payload;
}

interface RawInteractionStep {
  type?: string;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  url?: string;
  title?: string;
  content?: Array<{
    type?: string;
    text?: string;
    annotations?: Array<{
      type?: string;
      url?: string;
      title?: string;
    }>;
  }>;
  results?: Array<{ url?: string; title?: string }>;
}

interface RawInteractionObject {
  id?: string;
  status?: string;
  output_text?: string | null;
  steps?: RawInteractionStep[];
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
  };
}

export function extractGeminiInteractionOutcome(interaction: RawInteractionObject): {
  interactionId?: string;
  text: string;
  functionCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  citations: GeminiInteractionsCitation[];
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
} {
  let fullOutput = '';
  const functionCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> =
    [];
  const citations: GeminiInteractionsCitation[] = [];
  const seenCitations = new Set<string>();

  const pushCitation = (
    url: string | undefined,
    title: string | undefined,
    source: GeminiInteractionsCitation['source']
  ) => {
    if (!url || !url.startsWith('http')) return;
    if (seenCitations.has(url)) return;
    seenCitations.add(url);
    citations.push({ url, title, source });
  };

  if (Array.isArray(interaction.steps)) {
    for (const step of interaction.steps) {
      if (step.type === 'function_call' && step.id && step.name) {
        functionCalls.push({
          id: step.id,
          name: step.name,
          arguments:
            step.arguments && typeof step.arguments === 'object' ? step.arguments : {},
        });
      }
      if (step.type === 'google_search_result' && Array.isArray(step.results)) {
        for (const r of step.results) {
          pushCitation(r.url, r.title, 'google_search_result');
        }
      }
      if (step.type === 'url_context_result' && step.url) {
        pushCitation(step.url, step.title, 'url_context_result');
      }
      if (step.type === 'model_output' && Array.isArray(step.content)) {
        for (const c of step.content) {
          if (c.type === 'text' && c.text) {
            fullOutput += c.text;
          }
          if (Array.isArray(c.annotations)) {
            for (const ann of c.annotations) {
              if (ann.type === 'url_citation' && ann.url) {
                pushCitation(ann.url, ann.title, 'url_citation');
              }
            }
          }
        }
      }
    }
  }

  const text = fullOutput || String(interaction.output_text || '');
  const usage = interaction.usage
    ? {
        inputTokens: interaction.usage.input_tokens,
        outputTokens: interaction.usage.output_tokens,
        totalTokens: interaction.usage.total_tokens,
      }
    : undefined;

  return {
    interactionId: interaction.id,
    text,
    functionCalls,
    citations,
    usage,
  };
}

async function executeGeminiFunctionCalls(
  calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>,
  geminiOptions?: GeminiInteractionsOptions
): Promise<Array<{ type: 'function_result'; call_id: string; name: string; result: string }>> {
  const fnMap = new Map((geminiOptions?.functionTools || []).map((f) => [f.name, f]));
  const results: Array<{
    type: 'function_result';
    call_id: string;
    name: string;
    result: string;
  }> = [];

  for (const call of calls) {
    geminiOptions?.onToolEvent?.({
      name: call.name,
      phase: 'call',
      detail: JSON.stringify(call.arguments).slice(0, 140),
    });
    const handler = fnMap.get(call.name);
    if (!handler) {
      results.push({
        type: 'function_result',
        call_id: call.id,
        name: call.name,
        result: JSON.stringify({ error: `Herramienta desconocida: ${call.name}` }),
      });
      continue;
    }
    try {
      const output = await handler.execute(call.arguments);
      const serialized =
        typeof output === 'string' ? output : JSON.stringify(output);
      geminiOptions?.onToolEvent?.({
        name: call.name,
        phase: 'result',
        detail: serialized.slice(0, 140),
      });
      results.push({
        type: 'function_result',
        call_id: call.id,
        name: call.name,
        result: serialized.slice(0, 7_500),
      });
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      geminiOptions?.onToolEvent?.({
        name: call.name,
        phase: 'result',
        detail: `Error: ${errMsg}`,
      });
      results.push({
        type: 'function_result',
        call_id: call.id,
        name: call.name,
        result: JSON.stringify({ error: errMsg }),
      });
    }
  }
  return results;
}

async function callGeminiInteractionsChat(
  ai: GoogleGenAI,
  model: string,
  messages: ChatMessageInput[],
  geminiOptions?: GeminiInteractionsOptions,
  telemetryRef?: CallTelemetryCapture
): Promise<string> {
  const maxRounds = Math.max(1, Math.min(6, geminiOptions?.maxToolRounds ?? 4));
  let previousId = geminiOptions?.previousInteractionId;
  let overrideInput: unknown;
  const allCitations: GeminiInteractionsCitation[] = [];

  for (let round = 0; round < maxRounds; round += 1) {
    const payload = buildGeminiInteractionPayload(model, messages, {
      geminiOptions,
      overrideInput,
      previousInteractionIdOverride: previousId,
    });
    const interaction = (await ai.interactions.create(
      payload as Parameters<typeof ai.interactions.create>[0]
    )) as RawInteractionObject;

    const outcome = extractGeminiInteractionOutcome(interaction);
    if (outcome.interactionId) {
      previousId = outcome.interactionId;
      geminiOptions?.onInteractionId?.(outcome.interactionId);
    }
    if (outcome.citations.length > 0) {
      allCitations.push(...outcome.citations);
      geminiOptions?.onCitations?.(allCitations);
    }
    if (telemetryRef && outcome.usage) {
      telemetryRef.usage = outcome.usage;
    }

    if (
      outcome.functionCalls.length > 0 &&
      (geminiOptions?.functionTools?.length || 0) > 0 &&
      outcome.interactionId &&
      round < maxRounds - 1
    ) {
      overrideInput = await executeGeminiFunctionCalls(
        outcome.functionCalls,
        geminiOptions
      );
      continue;
    }

    if (!outcome.text.trim()) {
      throw new Error('Gemini Interactions devolvió una respuesta vacía.');
    }
    return outcome.text;
  }

  throw new Error('Gemini Interactions excedió el máximo de rondas de herramientas.');
}

async function* streamGeminiInteractions(
  ai: GoogleGenAI,
  model: string,
  messages: ChatMessageInput[],
  geminiOptions?: GeminiInteractionsOptions,
  telemetryRef?: CallTelemetryCapture,
  signal?: AbortSignal
): AsyncGenerator<string> {
  const maxRounds = Math.max(1, Math.min(6, geminiOptions?.maxToolRounds ?? 4));
  let previousId = geminiOptions?.previousInteractionId;
  let overrideInput: unknown;
  const allCitations: GeminiInteractionsCitation[] = [];
  let totalEmitted = false;

  for (let round = 0; round < maxRounds; round += 1) {
    throwIfAborted(signal);
    const payload = buildGeminiInteractionPayload(model, messages, {
      geminiOptions,
      overrideInput,
      previousInteractionIdOverride: previousId,
      stream: true,
    });
    const stream = await ai.interactions.create(
      payload as Parameters<typeof ai.interactions.create>[0]
    );

    let roundInteractionId = previousId;
    let finalOutcome: ReturnType<typeof extractGeminiInteractionOutcome> | null = null;
    const streamedCalls: Array<{
      id: string;
      name: string;
      arguments: Record<string, unknown>;
    }> = [];

    for await (const event of stream as AsyncIterable<{
      event_type?: string;
      interaction?: RawInteractionObject;
      step?: RawInteractionStep;
      delta?: { type?: string; text?: string };
    }>) {
      throwIfAborted(signal);
      if (event.interaction?.id) {
        roundInteractionId = event.interaction.id;
        geminiOptions?.onInteractionId?.(event.interaction.id);
      }
      if (
        event.event_type === 'step.delta' &&
        event.delta?.type === 'text' &&
        event.delta.text
      ) {
        totalEmitted = true;
        yield event.delta.text;
      }
      if (event.event_type === 'step.stop' && event.step) {
        if (event.step.type === 'function_call' && event.step.id && event.step.name) {
          streamedCalls.push({
            id: event.step.id,
            name: event.step.name,
            arguments:
              event.step.arguments && typeof event.step.arguments === 'object'
                ? event.step.arguments
                : {},
          });
        }
        const partial = extractGeminiInteractionOutcome({ steps: [event.step] });
        if (partial.citations.length > 0) {
          allCitations.push(...partial.citations);
          geminiOptions?.onCitations?.(allCitations);
        }
      }
      if (event.event_type === 'interaction.completed' && event.interaction) {
        finalOutcome = extractGeminiInteractionOutcome(event.interaction);
        if (finalOutcome.citations.length > 0) {
          allCitations.push(...finalOutcome.citations);
          geminiOptions?.onCitations?.(allCitations);
        }
        if (telemetryRef && finalOutcome.usage) {
          telemetryRef.usage = finalOutcome.usage;
        }
      }
    }

    const calls =
      streamedCalls.length > 0 ? streamedCalls : finalOutcome?.functionCalls || [];
    if (
      calls.length > 0 &&
      (geminiOptions?.functionTools?.length || 0) > 0 &&
      roundInteractionId &&
      round < maxRounds - 1
    ) {
      previousId = roundInteractionId;
      overrideInput = await executeGeminiFunctionCalls(calls, geminiOptions);
      continue;
    }

    if (!totalEmitted && finalOutcome?.text.trim()) {
      totalEmitted = true;
      yield finalOutcome.text;
    }
    break;
  }

  if (!totalEmitted) {
    throw new Error('Gemini Interactions devolvió un stream vacío.');
  }
}

function toAnthropicMessages(messages: ChatMessageInput[]) {
  const systemTexts: string[] = [];
  const filtered: Array<{
    role: 'user' | 'assistant';
    content:
      | string
      | Array<
          | { type: 'text'; text: string }
          | {
              type: 'image';
              source: { type: 'base64'; media_type: string; data: string };
            }
        >;
  }> = [];
  for (const m of normalizeConversationMessages(messages)) {
    if (m.role === 'system') {
      if (m.content.trim()) systemTexts.push(m.content);
    } else if (m.images && m.images.length > 0) {
      const blocks: Array<
        | { type: 'text'; text: string }
        | {
            type: 'image';
            source: { type: 'base64'; media_type: string; data: string };
          }
      > = m.images.map((img) => ({
        type: 'image',
        source: {
          type: 'base64',
          media_type: img.mimeType,
          data: img.base64,
        },
      }));
      if (m.content) blocks.push({ type: 'text', text: m.content });
      filtered.push({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: blocks,
      });
    } else {
      filtered.push({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: m.content,
      });
    }
  }
  return { systemTexts, filtered };
}

function toOpenAIMessages(messages: ChatMessageInput[]) {
  return normalizeConversationMessages(messages).map((m) => {
    if (m.images && m.images.length > 0 && m.role === 'user') {
      return {
        role: m.role,
        content: [
          { type: 'text', text: m.content },
          ...m.images.map((img) => ({
            type: 'image_url',
            image_url: { url: `data:${img.mimeType};base64,${img.base64}` },
          })),
        ],
      };
    }
    return { role: m.role, content: m.content };
  });
}

function toOllamaMessages(messages: ChatMessageInput[]) {
  return normalizeConversationMessages(messages).map((m) => ({
    role: m.role,
    content: m.content,
    ...(m.images && m.images.length > 0
      ? { images: m.images.map((img) => img.base64) }
      : {}),
  }));
}

function isZeroLimitFreeTierMessage(msg: string): boolean {
  return (
    /limit:\s*0\b/i.test(msg) &&
    (/free_tier|freetier|free tier/i.test(msg) || msg.includes('429'))
  );
}

function isGeminiModelUnavailableError(msg: string): boolean {
  const lower = String(msg || '').toLowerCase();
  return (
    lower.includes('not_found') ||
    lower.includes('is not found') ||
    lower.includes('no longer available') ||
    lower.includes('is not supported for generatecontent') ||
    (lower.includes('404') && lower.includes('models/'))
  );
}

function extractSuggestedGeminiReplacement(msg: string): string | null {
  const match = String(msg || '').match(
    /use\s+(?:models\/)?(gemini-[a-z0-9.-]+)/i
  );
  return match ? match[1].trim() : null;
}

function buildGeminiFallbackModels(
  cleanModel: string,
  errMsg: string
): string[] {
  const candidates: string[] = [];
  const pushUnique = (candidate: string | null | undefined) => {
    const clean = String(candidate || '').replace(/^models\//, '').trim();
    if (!clean || clean === cleanModel || candidates.includes(clean)) return;
    candidates.push(clean);
  };

  if (cleanModel === 'gemini-4-hydrogen') {
    pushUnique('gemini-3.5-flash-lite');
  } else {
    pushUnique('gemini-3.5-flash-lite');
    pushUnique('gemini-4-hydrogen');
  }

  const suggested = extractSuggestedGeminiReplacement(errMsg);
  if (suggested && !suggested.toLowerCase().includes('nano-banana')) {
    pushUnique(suggested);
  }
  return candidates;
}

function formatGeminiError(
  err: unknown,
  modelName?: string,
  providerName?: string
): Error {
  const msg = redactSecrets(err instanceof Error ? err.message : String(err));
  const cleanModel = (modelName || '').replace(/^models\//, '').trim();
  const label = (providerName || 'Gemini').trim() || 'Gemini';
  if (isContextOverflowError(msg)) {
    return new Error(
      `Solicitud demasiado extensa para el límite de contexto o tokens del modelo "${cleanModel || label}" (HTTP 400). (${msg})`
    );
  }
  if (isZeroLimitFreeTierMessage(msg)) {
    return new Error(
      `El modelo "${cleanModel || 'seleccionado'}" tiene límite 0 en el plan gratuito de ${label} (requiere plan de pago / facturación habilitada). Para usar ${label} GRATIS sin pagar, cambia el modelo a "gemini-3.5-flash-lite" o "gemini-4-hydrogen" en Proveedores. (${msg})`
    );
  }
  if (
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('429') ||
    msg.toLowerCase().includes('quota')
  ) {
    return new Error(
      `Cuota agotada en ${label} (429): esta API Key alcanzó su límite gratuito por minuto o día. Cambia a otra API Key o espera a que se reinicie el límite. (${msg})`
    );
  }
  if (isTransientHighDemandError(msg)) {
    return new Error(
      `Saturación temporal en ${label} (503): el modelo "${cleanModel || 'seleccionado'}" tiene alta demanda en este momento. Tu API Key está bien; vuelve a intentar en unos segundos o prueba con "gemini-4-hydrogen". (${msg})`
    );
  }
  if (msg.includes('API_KEY_INVALID') || msg.includes('API key not valid')) {
    return new Error(
      `Error de autenticación en ${label} (401/400): Google rechazó la API Key recuperada (API_KEY_INVALID). Verifica la credencial almacenada para ${label} en Proveedores / Firebase. (${msg})`
    );
  }
  if (msg.includes('PERMISSION_DENIED') || msg.includes('403')) {
    return new Error(
      `Permiso denegado en ${label} (403): la API Key de ${label} no tiene autorización para este modelo o endpoint. (${msg})`
    );
  }
  if (msg.toLowerCase().includes('interactions api')) {
    return new Error(
      `Este modelo solo soporta la Interactions API de ${label} y no chat estándar. Selecciona un modelo de chat como "gemini-3.5-flash-lite" o "gemini-4-hydrogen" en Proveedores. (${msg})`
    );
  }
  if (msg.includes('NOT_FOUND') || msg.includes('is not found') || msg.includes('no longer available')) {
    return new Error(
      `Modelo no disponible en ${label} (404). Pulsa "Ver modelos" o usa un modelo activo como "gemini-3.5-flash-lite" o "gemini-4-hydrogen". (${msg})`
    );
  }
  return err instanceof Error ? err : new Error(msg);
}

export function getSameProviderFallbackModel(
  url: string,
  currentModel: string,
  triedModels: Set<string>,
  freeModeOnly = false
): string | null {
  const lowerUrl = String(url || '').toLowerCase();
  let pool: string[] = [];
  if (lowerUrl.includes('groq.com')) {
    pool = [
      'openai/gpt-oss-120b',
      'openai/gpt-oss-20b',
      'llama-3.1-8b-instant',
    ];
  } else if (lowerUrl.includes('openrouter.ai')) {
    pool = ['openrouter/free'];
  } else if (lowerUrl.includes('nvidia.com')) {
    pool = [
      'nvidia/llama-3.1-nemotron-70b-instruct',
    ];
  } else if (lowerUrl.includes('sambanova.ai') && !freeModeOnly) {
    pool = ['GLM-5.3', 'Meta-Llama-3.3-70B-Instruct'];
  } else if (
    (lowerUrl.includes('siliconflow.com') || lowerUrl.includes('siliconflow.cn')) &&
    !freeModeOnly
  ) {
    pool = ['Qwen/Qwen3-8B', 'Qwen/Qwen2.5-7B-Instruct'];
  } else if (lowerUrl.includes('mistral.ai') && !freeModeOnly) {
    pool = ['mistral-small-latest', 'mistral-medium-latest'];
  } else if (lowerUrl.includes('cerebras.ai') && !freeModeOnly) {
    pool = ['gpt-oss-120b', 'llama3.1-8b'];
  } else if (lowerUrl.includes('gen.pollinations.ai')) {
    pool = ['openai', 'openai-fast', 'mistral'];
  }

  for (const candidate of pool) {
    if (candidate !== currentModel && !triedModels.has(candidate)) {
      return candidate;
    }
  }
  return null;
}

function isModelCapacityOrRateError(status: number, detail: string): boolean {
  if (isContextOverflowError(detail, status) && status !== 429) {
    return false;
  }
  if (isBillingOrBalanceDetail(detail)) {
    return false;
  }
  const lower = String(detail || '').toLowerCase();
  return (
    status === 429 ||
    lower.includes('rate_limit') ||
    lower.includes('rate limit') ||
    lower.includes('tokens per minute')
  );
}

function isVitestOrTestEnv(): boolean {
  return process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
}

function isPollinationsFreeLimitResponse(
  status: number,
  url: string,
  detail: string
): boolean {
  if (!url.toLowerCase().includes('pollinations.ai')) return false;
  const lower = String(detail || '').toLowerCase();
  return (
    (status === 402 || status === 429) &&
    (lower.includes('free_limit') || lower.includes('free limit reached'))
  );
}

function parsePollinationsRetryAfterMs(detail: string): number {
  const match = String(detail || '').match(/retry after\s+(\d+)\s*s/i);
  const seconds = match ? Number(match[1]) : 45;
  return Math.max(3_000, Math.min(50_000, (seconds + 2) * 1000));
}

let pollinationsKeylessQueue: Promise<void> = Promise.resolve();
let pollinationsKeylessCooldownUntil = 0;

function notePollinationsKeylessRateLimit(waitMs: number): void {
  const nextAt = Date.now() + Math.max(1_000, waitMs);
  if (nextAt > pollinationsKeylessCooldownUntil) {
    pollinationsKeylessCooldownUntil = nextAt;
  }
}

async function acquirePollinationsKeylessSlot(
  signal?: AbortSignal
): Promise<() => void> {
  if (isVitestOrTestEnv()) {
    return () => {};
  }
  let releaseCurrent!: () => void;
  const nextTail = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const prevTail = pollinationsKeylessQueue;
  pollinationsKeylessQueue = prevTail.then(() => nextTail, () => nextTail);

  try {
    await prevTail;
    throwIfAborted(signal);
    const waitRemaining = pollinationsKeylessCooldownUntil - Date.now();
    if (waitRemaining > 0) {
      await sleep(Math.min(50_000, waitRemaining), signal);
    }
    return () => releaseCurrent();
  } catch (err) {
    releaseCurrent();
    throw err;
  }
}

interface CallTelemetryCapture {
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
  };
  headers?: Record<string, string>;
  onHeaders?: (headers: Headers) => void;
}

async function callProviderChat(
  name: string,
  config: ProviderConfig,
  messages: ChatMessageInput[],
  externalSignal?: AbortSignal,
  resolvedModelRef?: { model: string },
  freeModeOnly = false,
  telemetryRef?: CallTelemetryCapture,
  geminiOptions?: GeminiInteractionsOptions,
  preferKeyRotationOn429 = false,
  bridgeCtx?: { localBridge?: LocalLmBridgeManager | null; ownerUid?: string }
): Promise<string> {
  if (resolvedModelRef) resolvedModelRef.model = config.model;
  throwIfAborted(externalSignal);
  const ptype = resolveProviderType(name, config);
  const effectiveConfigUrl = migrateDeprecatedProviderUrl(config.url);
  assertProviderEndpointActive(effectiveConfigUrl);
  const allowLocalLoopback = canProviderUseLoopback(name, ptype, effectiveConfigUrl);
  const localKind = resolveAuthorizedLocalKind(name, ptype, effectiveConfigUrl);
  if (localKind) {
    validateLocalProviderUrl(effectiveConfigUrl, localKind);
  }
  const cleanKey = sanitizeApiKey(config.key);

  // Cloud Run / remote runtime handling for LM Studio via authenticated local bridge
  const runtimeEnv = detectRuntimeEnvironment();
  if (ptype === 'lm_studio' && runtimeEnv.isRemoteCloud) {
    const uid = bridgeCtx?.ownerUid || 'local';
    if (bridgeCtx?.localBridge?.isConnectedForUser(uid)) {
      const bridgeRes = await bridgeCtx.localBridge.requestChat(
        uid,
        {
          model: config.model,
          messages: toOpenAIMessages(messages),
          stream: false,
        },
        cleanKey || undefined,
        60_000,
        externalSignal
      );
      if (bridgeRes.status < 200 || bridgeRes.status >= 300) {
        throw new HttpProviderError(
          `LM Studio (vía puente local) devolvió HTTP ${bridgeRes.status}: ${JSON.stringify(bridgeRes.body).slice(0, 240)}`,
          bridgeRes.status
        );
      }
      const data = bridgeRes.body as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const text = data?.choices?.[0]?.message?.content || '';
      if (!text.trim()) {
        throw new Error('LM Studio (vía puente local) devolvió una respuesta vacía.');
      }
      return text;
    }
    throw new Error(buildCloudRunBridgeGuidance(name));
  }

  let validatedUrl = await assertSafeOutboundUrl(
    ptype === 'lm_studio' ? normalizeLmStudioEndpoint(effectiveConfigUrl, 'chat') : effectiveConfigUrl,
    allowLocalLoopback
  );

  assertUsableApiKey(name, cleanKey, validatedUrl, ptype);

  if (ptype === 'gemini') {
    const ai = createGeminiClient(cleanKey, validatedUrl);
    if (shouldUseGeminiInteractions(config.model, geminiOptions)) {
      try {
        return await readWithIdleTimeout(
          callGeminiInteractionsChat(
            ai,
            config.model,
            messages,
            geminiOptions,
            telemetryRef
          ),
          45_000,
          externalSignal
        );
      } catch (err: unknown) {
        if (isInteractionsModelName(config.model)) {
          throw formatGeminiError(err, config.model, name);
        }
        // If Interactions API is unavailable/rejected for a standard model, fall back to generateContent cleanly
      }
    }
    const { controller, cleanup } = createLinkedController(28_000, externalSignal);
    try {
      const response = await ai.models.generateContent(
        buildGeminiSdkArgs(config.model, messages, controller.signal)
      );
      if (telemetryRef && response.usageMetadata) {
        telemetryRef.usage = {
          inputTokens: response.usageMetadata.promptTokenCount,
          outputTokens: response.usageMetadata.candidatesTokenCount,
          totalTokens: response.usageMetadata.totalTokenCount,
        };
      }
      const text = response.text || '';
      if (!text.trim()) throw new Error('Gemini devolvió una respuesta vacía.');
      return text;
    } catch (err: unknown) {
      throwIfAborted(externalSignal);
      const errMsg = err instanceof Error ? err.message : String(err);
      const cleanModel = config.model.replace(/^models\//, '');
      const shouldFallback =
        isGeminiModelUnavailableError(errMsg) ||
        isTransientHighDemandError(errMsg) ||
        isZeroLimitFreeTierMessage(errMsg) ||
        errMsg.includes('429') ||
        errMsg.includes('RESOURCE_EXHAUSTED') ||
        cleanModel.toLowerCase().includes('nano-banana');
      if (shouldFallback) {
        const fallbackCandidates = buildGeminiFallbackModels(cleanModel, errMsg);
        let lastFallbackErr: unknown = err;
        let lastFallbackModel = cleanModel;
        for (const fbModel of fallbackCandidates) {
          throwIfAborted(externalSignal);
          if (isTransientHighDemandError(errMsg)) {
            await sleep(500, externalSignal);
          }
          const { controller: fbCtrl, cleanup: fbClean } = createLinkedController(
            24_000,
            externalSignal
          );
          try {
            const fallbackRes = await ai.models.generateContent(
              buildGeminiSdkArgs(fbModel, messages, fbCtrl.signal)
            );
            const fallbackText = fallbackRes.text || '';
            if (fallbackText.trim()) {
              if (resolvedModelRef) resolvedModelRef.model = fbModel;
              if (telemetryRef && fallbackRes.usageMetadata) {
                telemetryRef.usage = {
                  inputTokens: fallbackRes.usageMetadata.promptTokenCount,
                  outputTokens: fallbackRes.usageMetadata.candidatesTokenCount,
                  totalTokens: fallbackRes.usageMetadata.totalTokenCount,
                };
              }
              return fallbackText;
            }
          } catch (fallbackErr: unknown) {
            throwIfAborted(externalSignal);
            lastFallbackErr = fallbackErr;
            lastFallbackModel = fbModel;
            const fbMsg =
              fallbackErr instanceof Error
                ? fallbackErr.message
                : String(fallbackErr);
            if (
              isGeminiModelUnavailableError(fbMsg) ||
              isTransientHighDemandError(fbMsg) ||
              isZeroLimitFreeTierMessage(fbMsg) ||
              fbMsg.includes('429') ||
              fbMsg.includes('RESOURCE_EXHAUSTED')
            ) {
              continue;
            }
            throw formatGeminiError(fallbackErr, fbModel, name);
          } finally {
            fbClean();
          }
        }
        if (lastFallbackErr !== err) {
          throw formatGeminiError(lastFallbackErr, lastFallbackModel, name);
        }
      }
      if (isInteractionsOnlyError(err)) {
        try {
          return await readWithIdleTimeout(
            callGeminiInteractionsChat(ai, config.model, messages),
            30_000,
            externalSignal
          );
        } catch (interErr: unknown) {
          throw formatGeminiError(interErr, config.model, name);
        }
      }
      throw formatGeminiError(err, config.model, name);
    } finally {
      cleanup();
    }
  }

  if (ptype === 'anthropic') {
    const { systemTexts, filtered } = toAnthropicMessages(messages);
    const estAntInput = estimateMessagesTokens(messages);
    const payload: Record<string, unknown> = {
      model: config.model,
      max_tokens: clampCompletionTokens(name, config.model, estAntInput, 4096, {
        providerUrl: validatedUrl,
      }),
      messages: filtered.length ? filtered : [{ role: 'user', content: '' }],
    };
    if (systemTexts.length > 0) {
      payload.system = systemTexts.join('\n\n');
    }
    const maxAttempts = 2;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const res = await fetchWithTimeout(
        validatedUrl,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'x-api-key': cleanKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify(payload),
        },
        28_000,
        externalSignal
      );
      telemetryRef?.onHeaders?.(res.headers);
      if (!res.ok) {
        const detail = (await res.text()).slice(0, 500);
        if (res.status === 401 || res.status === 403) {
          throw new HttpProviderError(
            formatAuthError(res.status, detail, name, validatedUrl),
            res.status,
            res.headers
          );
        }
        if (
          (res.status === 502 || res.status === 503 || res.status === 504 || res.status === 529) &&
          attempt + 1 < maxAttempts
        ) {
          await sleep(750, externalSignal);
          continue;
        }
        throw new HttpProviderError(
          formatGenericProviderHttpError(res.status, detail, validatedUrl, name || 'Anthropic'),
          res.status,
          res.headers
        );
      }
      const json = await readUpstreamJson<{
        content?: Array<{ type?: string; text?: string }>;
        usage?: { input_tokens?: number; output_tokens?: number };
      }>(res, name);
      if (telemetryRef && json.usage) {
        const inp = json.usage.input_tokens ?? 0;
        const out = json.usage.output_tokens ?? 0;
        if (inp > 0 || out > 0) {
          telemetryRef.usage = { inputTokens: inp, outputTokens: out, totalTokens: inp + out };
        }
      }
      const text = (json.content || [])
        .filter((b) => b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('');
      if (!text.trim()) throw new Error('Anthropic devolvió una respuesta vacía.');
      return text;
    }
  }

  if (ptype === 'ollama') {
    const res = await fetchWithTimeout(
      validatedUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          model: config.model,
          messages: toOllamaMessages(messages),
          stream: false,
        }),
      },
      90_000,
      externalSignal,
      allowLocalLoopback
    );
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 500);
      throw new HttpProviderError(
        formatGenericProviderHttpError(res.status, detail, validatedUrl, 'Ollama'),
        res.status,
        res.headers
      );
    }
    const json = await readUpstreamJson<{
      message?: { content?: string };
      prompt_eval_count?: number;
      eval_count?: number;
    }>(
      res,
      name
    );
    if (telemetryRef && (json.prompt_eval_count || json.eval_count)) {
      const inp = json.prompt_eval_count ?? 0;
      const out = json.eval_count ?? 0;
      telemetryRef.usage = { inputTokens: inp, outputTokens: out, totalTokens: inp + out };
    }
    const text = json.message?.content || '';
    if (!text.trim()) throw new Error('Ollama devolvió una respuesta vacía.');
    return text;
  }

  // openai_compatible (with automatic retry/fallback on transient 502/503/504, OpenRouter :free 429, and NVIDIA/reasoning params)
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (cleanKey) {
    headers.Authorization = `Bearer ${cleanKey}`;
  } else if (!isLocalLoopbackUrl(validatedUrl) && !isKeyOptionalRemoteUrl(validatedUrl)) {
    throw new Error(`Configuración incompleta: ${name} requiere cabecera Authorization Bearer.`);
  }
  const lowerUrl = validatedUrl.toLowerCase();
  const isGroq = lowerUrl.includes('groq.com');
  const isOpenRouter = lowerUrl.includes('openrouter.ai');
  const isMistral = lowerUrl.includes('mistral.ai');
  const isCohere = lowerUrl.includes('cohere.ai');
  const isPollinations = lowerUrl.includes('pollinations.ai');
  const isNvidia = lowerUrl.includes('nvidia.com');
  let activeModel = config.model;
  const triedModels = new Set<string>([activeModel]);
  let omitReasoningBudget = false;
  const maxAttempts = 4;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    throwIfAborted(externalSignal);
    if (resolvedModelRef) resolvedModelRef.model = activeModel;
    const isReasoning = /reasoning|deepseek-r1|qwq|gpt-oss/i.test(activeModel);
    const bodyObj: Record<string, unknown> = {
      model: activeModel,
      messages: toOpenAIMessages(messages),
    };
    const estReqInputTokens = estimateMessagesTokens(messages);
    if (isNvidia || isReasoning) {
      bodyObj.max_tokens = clampCompletionTokens(
        name,
        activeModel,
        estReqInputTokens,
        16384,
        { providerUrl: validatedUrl }
      );
    }
    if (isNvidia && /reasoning/i.test(activeModel)) {
      bodyObj.temperature = 0.6;
      bodyObj.top_p = 0.95;
      if (!omitReasoningBudget) {
        const clampedOut = Number(bodyObj.max_tokens || 4096);
        bodyObj.reasoning_budget = Math.min(4096, Math.max(512, Math.floor(clampedOut * 0.5)));
      }
    }
    const timeoutMs = isNvidia || isReasoning || isPollinations ? 60_000 : 28_000;
    const requestUrl = resolveOpenAICompatibleChatUrl(validatedUrl);
    const releasePolliSlot =
      isPollinations && !cleanKey
        ? await acquirePollinationsKeylessSlot(externalSignal)
        : () => {};
    let res: Response;
    try {
      res = await fetchWithTimeout(
        requestUrl,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(bodyObj),
        },
        timeoutMs,
        externalSignal,
        allowLocalLoopback
      );
    } finally {
      releasePolliSlot();
    }
    telemetryRef?.onHeaders?.(res.headers);
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 500);
      const lowerDetail = detail.toLowerCase();
      if (
        !cleanKey &&
        isPollinations &&
        requestUrl.toLowerCase().includes('gen.pollinations.ai') &&
        !isContextOverflowError(detail, res.status) &&
        (res.status === 400 ||
          res.status === 401 ||
          res.status === 403 ||
          res.status === 404) &&
        attempt + 1 < maxAttempts
      ) {
        validatedUrl = await assertSafeOutboundUrl(
          'https://text.pollinations.ai/openai',
          false
        );
        if (activeModel !== 'openai' && activeModel !== 'openai-fast') {
          activeModel = 'openai';
          triedModels.add(activeModel);
        }
        if (resolvedModelRef) resolvedModelRef.model = activeModel;
        continue;
      }
      if (
        !cleanKey &&
        isPollinationsFreeLimitResponse(res.status, requestUrl, detail)
      ) {
        const waitMs = parsePollinationsRetryAfterMs(detail);
        notePollinationsKeylessRateLimit(waitMs);
        if (!isVitestOrTestEnv() && attempt + 1 < maxAttempts) {
          validatedUrl = await assertSafeOutboundUrl(
            'https://text.pollinations.ai/openai',
            false
          );
          if (activeModel !== 'openai-fast' && activeModel !== 'openai') {
            activeModel = 'openai-fast';
          }
          if (resolvedModelRef) resolvedModelRef.model = activeModel;
          await sleep(waitMs, externalSignal);
          continue;
        }
      }
      if (res.status === 401 || res.status === 403) {
        throw new HttpProviderError(
          formatAuthError(res.status, detail, name, requestUrl),
          res.status,
          res.headers
        );
      }
      if (
        res.status === 400 &&
        !omitReasoningBudget &&
        lowerDetail.includes('reasoning_budget') &&
        attempt + 1 < maxAttempts
      ) {
        omitReasoningBudget = true;
        continue;
      }
      const isTransientStatus =
        res.status === 502 || res.status === 503 || res.status === 504;
      const isSharedFree429 =
        isOpenRouter &&
        res.status === 429 &&
        isSharedUpstreamFreePoolError(detail);
      const isMistralInvalidModel =
        isMistral &&
        res.status === 400 &&
        activeModel !== 'mistral-small-latest' &&
        (lowerDetail.includes('invalid_model') ||
          lowerDetail.includes('invalid model'));

      if (isMistralInvalidModel && attempt + 1 < maxAttempts) {
        activeModel = 'mistral-small-latest';
        triedModels.add(activeModel);
        continue;
      }
      const isCohereInvalidModel =
        isCohere &&
        res.status === 400 &&
        activeModel !== 'command-a-03-2025' &&
        (lowerDetail.includes('is not compatible with this api') ||
          lowerDetail.includes('invalid_model') ||
          lowerDetail.includes('invalid model') ||
          lowerDetail.includes('model_not_found'));

      if (isCohereInvalidModel && attempt + 1 < maxAttempts) {
        activeModel = 'command-a-03-2025';
        triedModels.add(activeModel);
        continue;
      }
      const isPollinationsInvalidModel =
        isPollinations &&
        res.status === 400 &&
        (lowerDetail.includes('invalid_model') ||
          lowerDetail.includes('invalid model') ||
          lowerDetail.includes('requested model is not available'));

      if (
        isPollinationsInvalidModel &&
        !lowerDetail.includes(':classic') &&
        !triedModels.has('openai') &&
        attempt + 1 < maxAttempts
      ) {
        activeModel = 'openai';
        triedModels.add(activeModel);
        if (resolvedModelRef) resolvedModelRef.model = activeModel;
        if (!isVitestOrTestEnv()) {
          await sleep(650, externalSignal);
        }
        continue;
      }
      const isGroqInvalidModel =
        isGroq &&
        (res.status === 400 || res.status === 404) &&
        (lowerDetail.includes('model_not_found') ||
          lowerDetail.includes('model_decommissioned') ||
          lowerDetail.includes('does not exist') ||
          lowerDetail.includes('not_found'));
      if (isGroqInvalidModel && attempt + 1 < maxAttempts) {
        const nextGroqModel = getSameProviderFallbackModel(
          validatedUrl,
          activeModel,
          triedModels,
          freeModeOnly
        );
        if (nextGroqModel) {
          activeModel = nextGroqModel;
          triedModels.add(activeModel);
          if (resolvedModelRef) resolvedModelRef.model = activeModel;
          continue;
        }
      }
      const isCapacityOrRate = isModelCapacityOrRateError(res.status, detail);
      const shouldRetryCapacityOnSameKey =
        isCapacityOrRate && !(preferKeyRotationOn429 && res.status === 429);
      if (
        attempt + 1 < maxAttempts &&
        (isTransientStatus || (isSharedFree429 && !preferKeyRotationOn429) || shouldRetryCapacityOnSameKey)
      ) {
        const nextModel = getSameProviderFallbackModel(
          validatedUrl,
          activeModel,
          triedModels,
          freeModeOnly
        );
        if (isSharedFree429 && activeModel !== 'openrouter/free') {
          activeModel = 'openrouter/free';
          triedModels.add(activeModel);
        } else if (nextModel) {
          activeModel = nextModel;
          triedModels.add(activeModel);
        } else if (!isTransientStatus && !isSharedFree429) {
          throw new HttpProviderError(
            formatOpenAICompatibleHttpError(res.status, detail, validatedUrl),
            res.status,
            res.headers
          );
        }
        if (resolvedModelRef) resolvedModelRef.model = activeModel;
        if (res.status !== 413) {
          await sleep(attempt === 0 ? 450 : 900, externalSignal);
        }
        continue;
      }
      throw new HttpProviderError(
        formatOpenAICompatibleHttpError(res.status, detail, validatedUrl),
        res.status,
        res.headers
      );
    }
    const json = await readUpstreamJson<{
      choices?: Array<{
        message?: {
          content?: string | null;
          reasoning_content?: string | null;
          reasoning?: string | null;
        };
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
      };
      error?: { message?: string; code?: number };
    }>(res, name);
    if (json.error) {
      const errDetail = JSON.stringify(json.error).slice(0, 500);
      const errStatus = Number(json.error.code || 502);
      const isSharedFree429 =
        isOpenRouter && isSharedUpstreamFreePoolError(errDetail);
      if (attempt + 1 < maxAttempts && (errStatus >= 500 || isSharedFree429)) {
        if (isSharedFree429 && activeModel !== 'openrouter/free') {
          activeModel = 'openrouter/free';
        }
        await sleep(attempt === 0 ? 750 : 1300, externalSignal);
        continue;
      }
      throw new Error(
        formatOpenAICompatibleHttpError(errStatus, errDetail, validatedUrl)
      );
    }
    if (telemetryRef && json.usage) {
      const inp = json.usage.prompt_tokens ?? 0;
      const out = json.usage.completion_tokens ?? 0;
      const tot = json.usage.total_tokens ?? inp + out;
      if (inp > 0 || out > 0 || tot > 0) {
        telemetryRef.usage = { inputTokens: inp, outputTokens: out, totalTokens: tot };
      }
    }
    const msg = json.choices?.[0]?.message;
    const rawContent =
      typeof msg?.content === 'string' && msg.content.trim()
        ? msg.content
        : typeof msg?.reasoning_content === 'string' && msg.reasoning_content.trim()
          ? msg.reasoning_content
          : typeof msg?.reasoning === 'string' && msg.reasoning.trim()
            ? msg.reasoning
            : '';
    if (!rawContent.trim()) {
      throw new Error('El proveedor devolvió una respuesta vacía.');
    }
    const polliBalanceErr = detectPollinationsBalanceError(validatedUrl, rawContent);
    if (polliBalanceErr) {
      throw new Error(polliBalanceErr);
    }
    if (resolvedModelRef) resolvedModelRef.model = activeModel;
    return rawContent;
  }
  throw new Error('El proveedor no pudo completar la solicitud.');
}

async function* iterateGeminiWithIdleTimeout(
  stream: AsyncIterable<{
    text?: string;
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
      totalTokenCount?: number;
    };
  }>,
  idleTimeoutMs = 40_000,
  externalSignal?: AbortSignal,
  telemetryRef?: CallTelemetryCapture
): AsyncGenerator<string> {
  const iterator = stream[Symbol.asyncIterator]();
  try {
    while (true) {
      const next = await readWithIdleTimeout(
        iterator.next(),
        idleTimeoutMs,
        externalSignal
      );
      if (next.done) break;
      if (telemetryRef && next.value?.usageMetadata) {
        telemetryRef.usage = {
          inputTokens: next.value.usageMetadata.promptTokenCount,
          outputTokens: next.value.usageMetadata.candidatesTokenCount,
          totalTokens: next.value.usageMetadata.totalTokenCount,
        };
      }
      const text = next.value?.text;
      if (text) yield text;
    }
  } finally {
    await iterator.return?.().catch(() => {});
  }
}

async function* callProviderStream(
  name: string,
  config: ProviderConfig,
  messages: ChatMessageInput[],
  externalSignal?: AbortSignal,
  resolvedModelRef?: { model: string },
  freeModeOnly = false,
  telemetryRef?: CallTelemetryCapture,
  geminiOptions?: GeminiInteractionsOptions,
  preferKeyRotationOn429 = false,
  bridgeCtx?: { localBridge?: LocalLmBridgeManager | null; ownerUid?: string }
): AsyncGenerator<string> {
  if (resolvedModelRef) resolvedModelRef.model = config.model;
  throwIfAborted(externalSignal);
  const ptype = resolveProviderType(name, config);
  const effectiveConfigUrl = migrateDeprecatedProviderUrl(config.url);
  assertProviderEndpointActive(effectiveConfigUrl);
  const allowLocalLoopback = canProviderUseLoopback(name, ptype, effectiveConfigUrl);
  const localKind = resolveAuthorizedLocalKind(name, ptype, effectiveConfigUrl);
  if (localKind) {
    validateLocalProviderUrl(effectiveConfigUrl, localKind);
  }
  const cleanKey = sanitizeApiKey(config.key);

  // Cloud Run / remote runtime SSE streaming for LM Studio via authenticated local bridge
  const runtimeEnv = detectRuntimeEnvironment();
  if (ptype === 'lm_studio' && runtimeEnv.isRemoteCloud) {
    const uid = bridgeCtx?.ownerUid || 'local';
    if (bridgeCtx?.localBridge?.isConnectedForUser(uid)) {
      let buffer = '';
      for await (const chunk of bridgeCtx.localBridge.requestChatStream(
        uid,
        {
          model: config.model,
          messages: toOpenAIMessages(messages),
          stream: true,
        },
        cleanKey || undefined,
        90_000,
        externalSignal
      )) {
        buffer += chunk;
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try {
            const parsed = JSON.parse(payload) as {
              choices?: Array<{ delta?: { content?: string } }>;
            };
            const delta = parsed?.choices?.[0]?.delta?.content;
            if (delta) yield delta;
          } catch {
            // ignore partial SSE JSON
          }
        }
      }
      return;
    }
    throw new Error(buildCloudRunBridgeGuidance(name));
  }

  let validatedUrl = await assertSafeOutboundUrl(
    ptype === 'lm_studio' ? normalizeLmStudioEndpoint(effectiveConfigUrl, 'chat') : effectiveConfigUrl,
    allowLocalLoopback
  );

  assertUsableApiKey(name, cleanKey, validatedUrl, ptype);

  if (ptype === 'gemini') {
    const ai = createGeminiClient(cleanKey, validatedUrl);
    if (shouldUseGeminiInteractions(config.model, geminiOptions)) {
      let emittedInteractions = false;
      try {
        for await (const chunk of streamGeminiInteractions(
          ai,
          config.model,
          messages,
          geminiOptions,
          telemetryRef,
          externalSignal
        )) {
          emittedInteractions = true;
          yield chunk;
        }
        return;
      } catch (err: unknown) {
        if (emittedInteractions || isInteractionsModelName(config.model)) {
          throw formatGeminiError(err, config.model, name);
        }
        // Non-interactions model rejected Interactions API before streaming: fall back to generateContentStream
      }
    }
    let emitted = false;
    const { controller, timedOut, cleanup } = createLinkedController(
      50_000,
      externalSignal
    );
    try {
      const stream = await readWithIdleTimeout(
        ai.models.generateContentStream(
          buildGeminiSdkArgs(config.model, messages, controller.signal)
        ),
        40_000,
        externalSignal
      );
      for await (const text of iterateGeminiWithIdleTimeout(
        stream,
        40_000,
        externalSignal,
        telemetryRef
      )) {
        emitted = true;
        yield text;
      }
      if (!emitted) throw new Error('Gemini devolvió un stream vacío.');
      return;
    } catch (err: unknown) {
      throwIfAborted(externalSignal);
      const errMsg = timedOut()
        ? 'Tiempo de espera agotado en Gemini (50s).'
        : err instanceof Error
          ? err.message
          : String(err);
      const cleanModel = config.model.replace(/^models\//, '');
      const shouldFallback =
        !emitted &&
        (isGeminiModelUnavailableError(errMsg) ||
          isTransientHighDemandError(errMsg) ||
          isZeroLimitFreeTierMessage(errMsg) ||
          errMsg.includes('429') ||
          errMsg.includes('RESOURCE_EXHAUSTED') ||
          cleanModel.toLowerCase().includes('nano-banana'));
      if (shouldFallback) {
        const fallbackCandidates = buildGeminiFallbackModels(cleanModel, errMsg);
        let lastFallbackErr: unknown = err;
        let lastFallbackModel = cleanModel;
        for (const fbModel of fallbackCandidates) {
          throwIfAborted(externalSignal);
          if (isTransientHighDemandError(errMsg)) {
            await sleep(500, externalSignal);
          }
          const { controller: fbCtrl, timedOut: fbTimedOut, cleanup: fbClean } = createLinkedController(
            45_000,
            externalSignal
          );
          try {
            const fallbackStream = await readWithIdleTimeout(
              ai.models.generateContentStream(
                buildGeminiSdkArgs(fbModel, messages, fbCtrl.signal)
              ),
              35_000,
              externalSignal
            );
            for await (const text of iterateGeminiWithIdleTimeout(
              fallbackStream,
              40_000,
              externalSignal,
              telemetryRef
            )) {
              if (!emitted && resolvedModelRef) {
                resolvedModelRef.model = fbModel;
              }
              emitted = true;
              yield text;
            }
            if (emitted) return;
          } catch (fallbackErr: unknown) {
            throwIfAborted(externalSignal);
            if (emitted) throw fallbackErr;
            const normalizedFallbackErr = fbTimedOut()
              ? new Error('Tiempo de espera agotado en Gemini (45s).')
              : fallbackErr;
            lastFallbackErr = normalizedFallbackErr;
            lastFallbackModel = fbModel;
            const fbMsg =
              normalizedFallbackErr instanceof Error
                ? normalizedFallbackErr.message
                : String(normalizedFallbackErr);
            if (fbTimedOut()) {
              continue;
            }
            if (
              isGeminiModelUnavailableError(fbMsg) ||
              isTransientHighDemandError(fbMsg) ||
              isZeroLimitFreeTierMessage(fbMsg) ||
              fbMsg.includes('429') ||
              fbMsg.includes('RESOURCE_EXHAUSTED')
            ) {
              continue;
            }
            throw formatGeminiError(normalizedFallbackErr, fbModel, name);
          } finally {
            fbClean();
          }
        }
        if (lastFallbackErr !== err) {
          throw formatGeminiError(lastFallbackErr, lastFallbackModel, name);
        }
      }
      if (!emitted && isInteractionsOnlyError(err)) {
        try {
          yield* streamGeminiInteractions(ai, config.model, messages);
          return;
        } catch (interErr: unknown) {
          throw formatGeminiError(interErr, config.model, name);
        }
      }
      if (timedOut()) {
        throw new Error(errMsg);
      }
      throw formatGeminiError(err, config.model, name);
    } finally {
      cleanup();
    }
  }

  if (ptype === 'anthropic') {
    const { systemTexts, filtered } = toAnthropicMessages(messages);
    const estAntInput = estimateMessagesTokens(messages);
    const payload: Record<string, unknown> = {
      model: config.model,
      max_tokens: clampCompletionTokens(name, config.model, estAntInput, 4096, {
        providerUrl: validatedUrl,
      }),
      stream: true,
      messages: filtered.length ? filtered : [{ role: 'user', content: '' }],
    };
    if (systemTexts.length > 0) payload.system = systemTexts.join('\n\n');
    const maxAttempts = 2;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const res = await fetchWithTimeout(
        validatedUrl,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'x-api-key': cleanKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify(payload),
        },
        45_000,
        externalSignal
      );
      telemetryRef?.onHeaders?.(res.headers);
      if (!res.ok) {
        const detail = (await res.text()).slice(0, 500);
        if (res.status === 401 || res.status === 403) {
          throw new HttpProviderError(
            formatAuthError(res.status, detail, name, validatedUrl),
            res.status,
            res.headers
          );
        }
        if (
          (res.status === 502 || res.status === 503 || res.status === 504 || res.status === 529) &&
          attempt + 1 < maxAttempts
        ) {
          await sleep(750, externalSignal);
          continue;
        }
        throw new HttpProviderError(
          formatGenericProviderHttpError(res.status, detail, validatedUrl, name || 'Anthropic'),
          res.status,
          res.headers
        );
      }
      let emitted = false;
      let anthropicInTokens = 0;
      let anthropicOutTokens = 0;
      for await (const line of iterateLines(res.body, 60_000, externalSignal)) {
        if (!line.startsWith('data:')) continue;
        const dataStr = line.slice(5).trim();
        if (!dataStr || dataStr === '[DONE]') continue;
        try {
          const event = JSON.parse(dataStr) as {
            type?: string;
            delta?: { text?: string };
            message?: { usage?: { input_tokens?: number } };
            usage?: { output_tokens?: number };
            error?: { message?: string };
          };
          if (event.error?.message) {
            throw new Error(event.error.message);
          }
          if (event.type === 'message_start' && event.message?.usage?.input_tokens) {
            anthropicInTokens = event.message.usage.input_tokens;
          }
          if (event.type === 'message_delta' && event.usage?.output_tokens) {
            anthropicOutTokens = event.usage.output_tokens;
          }
          if (event.type === 'content_block_delta') {
            const chunk = event.delta?.text || '';
            if (chunk) {
              emitted = true;
              yield chunk;
            }
          }
        } catch (parseErr) {
          if (parseErr instanceof SyntaxError) continue;
          throw parseErr;
        }
      }
      if (telemetryRef && (anthropicInTokens > 0 || anthropicOutTokens > 0)) {
        telemetryRef.usage = {
          inputTokens: anthropicInTokens,
          outputTokens: anthropicOutTokens,
          totalTokens: anthropicInTokens + anthropicOutTokens,
        };
      }
      if (!emitted) throw new Error('Anthropic devolvió un stream vacío.');
      return;
    }
    return;
  }

  if (ptype === 'ollama') {
    const res = await fetchWithTimeout(
      validatedUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          model: config.model,
          messages: toOllamaMessages(messages),
          stream: true,
        }),
      },
      90_000,
      externalSignal,
      allowLocalLoopback
    );
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 500);
      throw new HttpProviderError(
        formatGenericProviderHttpError(res.status, detail, validatedUrl, 'Ollama'),
        res.status,
        res.headers
      );
    }
    let emitted = false;
    for await (const line of iterateLines(res.body, 45_000, externalSignal)) {
      if (!line) continue;
      try {
        const event = JSON.parse(line) as {
          message?: { content?: string };
          done?: boolean;
          prompt_eval_count?: number;
          eval_count?: number;
        };
        const chunk = event.message?.content || '';
        if (chunk) {
          emitted = true;
          yield chunk;
        }
        if (event.done) {
          if (telemetryRef && (event.prompt_eval_count || event.eval_count)) {
            const inp = event.prompt_eval_count ?? 0;
            const out = event.eval_count ?? 0;
            telemetryRef.usage = { inputTokens: inp, outputTokens: out, totalTokens: inp + out };
          }
          break;
        }
      } catch {
        continue;
      }
    }
    if (!emitted) throw new Error('Ollama devolvió un stream vacío.');
    return;
  }

  // openai_compatible (with automatic retry/fallback on transient 502/503/504, OpenRouter :free 429, and NVIDIA/reasoning params)
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  };
  if (cleanKey) {
    headers.Authorization = `Bearer ${cleanKey}`;
  } else if (!isLocalLoopbackUrl(validatedUrl) && !isKeyOptionalRemoteUrl(validatedUrl)) {
    throw new Error(`Configuración incompleta: ${name} requiere cabecera Authorization Bearer.`);
  }
  const lowerUrl = validatedUrl.toLowerCase();
  const isGroq = lowerUrl.includes('groq.com');
  const isOpenRouter = lowerUrl.includes('openrouter.ai');
  const isMistral = lowerUrl.includes('mistral.ai');
  const isCohere = lowerUrl.includes('cohere.ai');
  const isPollinations = lowerUrl.includes('pollinations.ai');
  const isNvidia = lowerUrl.includes('nvidia.com');
  let activeModel = config.model;
  const triedModels = new Set<string>([activeModel]);
  let omitReasoningBudget = false;
  let omitStreamOptions = isPollinations;
  const maxAttempts = 4;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    throwIfAborted(externalSignal);
    if (resolvedModelRef) resolvedModelRef.model = activeModel;
    const isReasoning = /reasoning|deepseek-r1|qwq|gpt-oss/i.test(activeModel);
    const bodyObj: Record<string, unknown> = {
      model: activeModel,
      messages: toOpenAIMessages(messages),
      stream: true,
    };
    if (!omitStreamOptions) {
      bodyObj.stream_options = { include_usage: true };
    }
    const estStreamInputTokens = estimateMessagesTokens(messages);
    if (isNvidia || isReasoning) {
      bodyObj.max_tokens = clampCompletionTokens(
        name,
        activeModel,
        estStreamInputTokens,
        16384,
        { providerUrl: validatedUrl }
      );
    }
    if (isNvidia && /reasoning/i.test(activeModel)) {
      bodyObj.temperature = 0.6;
      bodyObj.top_p = 0.95;
      if (!omitReasoningBudget) {
        const clampedOut = Number(bodyObj.max_tokens || 4096);
        bodyObj.reasoning_budget = Math.min(4096, Math.max(512, Math.floor(clampedOut * 0.5)));
      }
    }
    const timeoutMs = isNvidia || isReasoning || isPollinations ? 75_000 : 45_000;
    const idleTimeoutMs = isNvidia || isReasoning || isPollinations ? 60_000 : 50_000;
    const releasePolliSlot =
      isPollinations && !cleanKey
        ? await acquirePollinationsKeylessSlot(externalSignal)
        : () => {};
    let releasedEarly = false;
    const safeRelease = () => {
      if (!releasedEarly) {
        releasedEarly = true;
        releasePolliSlot();
      }
    };
    let res: Response;
    const streamRequestUrl = resolveOpenAICompatibleChatUrl(validatedUrl);
    try {
      res = await fetchWithTimeout(
        streamRequestUrl,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(bodyObj),
        },
        timeoutMs,
        externalSignal,
        allowLocalLoopback
      );
    } catch (err) {
      safeRelease();
      throw err;
    }
    telemetryRef?.onHeaders?.(res.headers);
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 500);
      safeRelease();
      const lowerDetail = detail.toLowerCase();
      if (
        !cleanKey &&
        isPollinations &&
        validatedUrl.toLowerCase().includes('gen.pollinations.ai') &&
        !isContextOverflowError(detail, res.status) &&
        (res.status === 400 ||
          res.status === 401 ||
          res.status === 403 ||
          res.status === 404) &&
        attempt + 1 < maxAttempts
      ) {
        validatedUrl = await assertSafeOutboundUrl(
          'https://text.pollinations.ai/openai',
          false
        );
        omitStreamOptions = true;
        if (activeModel !== 'openai' && activeModel !== 'openai-fast') {
          activeModel = 'openai';
          triedModels.add(activeModel);
        }
        if (resolvedModelRef) resolvedModelRef.model = activeModel;
        continue;
      }
      if (
        !cleanKey &&
        isPollinationsFreeLimitResponse(res.status, validatedUrl, detail)
      ) {
        const waitMs = parsePollinationsRetryAfterMs(detail);
        notePollinationsKeylessRateLimit(waitMs);
        if (!isVitestOrTestEnv() && attempt + 1 < maxAttempts) {
          validatedUrl = await assertSafeOutboundUrl(
            'https://text.pollinations.ai/openai',
            false
          );
          omitStreamOptions = true;
          if (activeModel !== 'openai-fast' && activeModel !== 'openai') {
            activeModel = 'openai-fast';
          }
          if (resolvedModelRef) resolvedModelRef.model = activeModel;
          await sleep(waitMs, externalSignal);
          continue;
        }
      }
      if (res.status === 401 || res.status === 403) {
        throw new HttpProviderError(
          formatAuthError(res.status, detail, name, validatedUrl),
          res.status,
          res.headers
        );
      }
      if (
        res.status === 400 &&
        !omitStreamOptions &&
        !isContextOverflowError(detail, res.status) &&
        (lowerDetail.includes('stream_options') || isPollinations) &&
        attempt + 1 < maxAttempts
      ) {
        omitStreamOptions = true;
        continue;
      }
      if (
        res.status === 400 &&
        !omitReasoningBudget &&
        lowerDetail.includes('reasoning_budget') &&
        attempt + 1 < maxAttempts
      ) {
        omitReasoningBudget = true;
        continue;
      }
      const isTransientStatus =
        res.status === 502 || res.status === 503 || res.status === 504;
      const isSharedFree429 =
        isOpenRouter &&
        res.status === 429 &&
        isSharedUpstreamFreePoolError(detail);
      const isMistralInvalidModel =
        isMistral &&
        res.status === 400 &&
        activeModel !== 'mistral-small-latest' &&
        (lowerDetail.includes('invalid_model') ||
          lowerDetail.includes('invalid model'));

      if (isMistralInvalidModel && attempt + 1 < maxAttempts) {
        activeModel = 'mistral-small-latest';
        triedModels.add(activeModel);
        continue;
      }
      const isCohereInvalidModel =
        isCohere &&
        res.status === 400 &&
        activeModel !== 'command-a-03-2025' &&
        (lowerDetail.includes('is not compatible with this api') ||
          lowerDetail.includes('invalid_model') ||
          lowerDetail.includes('invalid model') ||
          lowerDetail.includes('model_not_found'));

      if (isCohereInvalidModel && attempt + 1 < maxAttempts) {
        activeModel = 'command-a-03-2025';
        triedModels.add(activeModel);
        continue;
      }
      const isPollinationsInvalidModel =
        isPollinations &&
        res.status === 400 &&
        (lowerDetail.includes('invalid_model') ||
          lowerDetail.includes('invalid model') ||
          lowerDetail.includes('requested model is not available'));

      if (
        isPollinationsInvalidModel &&
        !lowerDetail.includes(':classic') &&
        !triedModels.has('openai') &&
        attempt + 1 < maxAttempts
      ) {
        activeModel = 'openai';
        triedModels.add(activeModel);
        if (resolvedModelRef) resolvedModelRef.model = activeModel;
        if (!isVitestOrTestEnv()) {
          await sleep(650, externalSignal);
        }
        continue;
      }
      const isGroqInvalidModel =
        isGroq &&
        (res.status === 400 || res.status === 404) &&
        (lowerDetail.includes('model_not_found') ||
          lowerDetail.includes('model_decommissioned') ||
          lowerDetail.includes('does not exist') ||
          lowerDetail.includes('not_found'));
      if (isGroqInvalidModel && attempt + 1 < maxAttempts) {
        const nextGroqModel = getSameProviderFallbackModel(
          validatedUrl,
          activeModel,
          triedModels,
          freeModeOnly
        );
        if (nextGroqModel) {
          activeModel = nextGroqModel;
          triedModels.add(activeModel);
          if (resolvedModelRef) resolvedModelRef.model = activeModel;
          continue;
        }
      }
      const isCapacityOrRate = isModelCapacityOrRateError(res.status, detail);
      const shouldRetryCapacityOnSameKey =
        isCapacityOrRate && !(preferKeyRotationOn429 && res.status === 429);
      if (
        attempt + 1 < maxAttempts &&
        (isTransientStatus || (isSharedFree429 && !preferKeyRotationOn429) || shouldRetryCapacityOnSameKey)
      ) {
        const nextModel = getSameProviderFallbackModel(
          validatedUrl,
          activeModel,
          triedModels,
          freeModeOnly
        );
        if (isSharedFree429 && activeModel !== 'openrouter/free') {
          activeModel = 'openrouter/free';
          triedModels.add(activeModel);
        } else if (nextModel) {
          activeModel = nextModel;
          triedModels.add(activeModel);
        } else if (!isTransientStatus && !isSharedFree429) {
          throw new HttpProviderError(
            formatOpenAICompatibleHttpError(res.status, detail, validatedUrl),
            res.status,
            res.headers
          );
        }
        if (resolvedModelRef) resolvedModelRef.model = activeModel;
        if (res.status !== 413) {
          await sleep(attempt === 0 ? 450 : 900, externalSignal);
        }
        continue;
      }
      throw new HttpProviderError(
        formatOpenAICompatibleHttpError(res.status, detail, validatedUrl),
        res.status,
        res.headers
      );
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (
      contentType.includes('application/json') &&
      !contentType.includes('text/event-stream')
    ) {
      let json: {
        choices?: Array<{
          message?: {
            content?: string | null;
            reasoning_content?: string | null;
            reasoning?: string | null;
          };
        }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
        };
        error?: { message?: string; code?: number };
      };
      try {
        json = await readUpstreamJson(res, name);
      } finally {
        safeRelease();
      }
      if (json.error) {
        const errDetail = JSON.stringify(json.error).slice(0, 500);
        const errStatus = Number(json.error.code || 502);
        const isSharedFree429 =
          isOpenRouter && isSharedUpstreamFreePoolError(errDetail);
        if (attempt + 1 < maxAttempts && (errStatus >= 500 || isSharedFree429)) {
          if (isSharedFree429 && activeModel !== 'openrouter/free') {
            activeModel = 'openrouter/free';
          }
          await sleep(attempt === 0 ? 750 : 1300, externalSignal);
          continue;
        }
        throw new Error(
          formatOpenAICompatibleHttpError(errStatus, errDetail, validatedUrl)
        );
      }
      if (telemetryRef && json.usage) {
        const inp = json.usage.prompt_tokens ?? 0;
        const out = json.usage.completion_tokens ?? 0;
        const tot = json.usage.total_tokens ?? inp + out;
        if (inp > 0 || out > 0 || tot > 0) {
          telemetryRef.usage = { inputTokens: inp, outputTokens: out, totalTokens: tot };
        }
      }
      const msg = json.choices?.[0]?.message;
      const text =
        typeof msg?.content === 'string' && msg.content.trim()
          ? msg.content
          : typeof msg?.reasoning_content === 'string' && msg.reasoning_content.trim()
            ? msg.reasoning_content
            : typeof msg?.reasoning === 'string' && msg.reasoning.trim()
              ? msg.reasoning
              : '';
      if (!text.trim()) {
        throw new Error('El proveedor devolvió una respuesta vacía.');
      }
      const polliBalanceErr = detectPollinationsBalanceError(validatedUrl, text);
      if (polliBalanceErr) {
        throw new Error(polliBalanceErr);
      }
      if (resolvedModelRef) resolvedModelRef.model = activeModel;
      yield text;
      return;
    }

    let emitted = false;
    let reasoningBuffer = '';
    let polliBuffer = '';
    let streamRetryError: Error | null = null;
    try {
      for await (const line of iterateLines(res.body, idleTimeoutMs, externalSignal)) {
        if (!line) continue;
        if (line.startsWith('data:')) {
          const dataStr = line.slice(5).trim();
          if (dataStr === '[DONE]') break;
          try {
            const event = JSON.parse(dataStr) as {
              choices?: Array<{
                delta?: {
                  content?: string | null;
                  reasoning_content?: string | null;
                  reasoning?: string | null;
                };
                message?: {
                  content?: string | null;
                  reasoning_content?: string | null;
                  reasoning?: string | null;
                };
              }>;
              usage?: {
                prompt_tokens?: number;
                completion_tokens?: number;
                total_tokens?: number;
              };
              x_groq?: {
                usage?: {
                  prompt_tokens?: number;
                  completion_tokens?: number;
                  total_tokens?: number;
                };
              };
              error?: { message?: string; code?: number };
            };
            if (event.error) {
              const errDetail = JSON.stringify(event.error).slice(0, 500);
              const errStatus = Number(event.error.code || 502);
              const formatted = formatOpenAICompatibleHttpError(
                errStatus,
                errDetail,
                validatedUrl
              );
              const isSharedFree429 =
                isOpenRouter && isSharedUpstreamFreePoolError(errDetail);
              if (
                !emitted &&
                attempt + 1 < maxAttempts &&
                (errStatus === 502 ||
                  errStatus === 503 ||
                  errStatus === 504 ||
                  isSharedFree429)
              ) {
                if (isSharedFree429 && activeModel !== 'openrouter/free') {
                  activeModel = 'openrouter/free';
                }
                streamRetryError = new Error(formatted);
                break;
              }
              throw new Error(formatted);
            }
            const evUsage = event.usage || event.x_groq?.usage;
            if (telemetryRef && evUsage) {
              const inp = evUsage.prompt_tokens ?? 0;
              const out = evUsage.completion_tokens ?? 0;
              const tot = evUsage.total_tokens ?? inp + out;
              if (inp > 0 || out > 0 || tot > 0) {
                telemetryRef.usage = { inputTokens: inp, outputTokens: out, totalTokens: tot };
              }
            }
            const choice = event.choices?.[0];
            const chunk = choice?.delta?.content ?? choice?.message?.content;
            if (typeof chunk === 'string' && chunk) {
              if (isPollinations && !emitted) {
                polliBuffer += chunk;
                const polliErr = detectPollinationsBalanceError(validatedUrl, polliBuffer);
                if (polliErr) {
                  throw new Error(polliErr);
                }
                if (polliBuffer.length >= 140) {
                  if (resolvedModelRef) resolvedModelRef.model = activeModel;
                  emitted = true;
                  yield polliBuffer;
                  polliBuffer = '';
                }
              } else {
                if (!emitted && resolvedModelRef) resolvedModelRef.model = activeModel;
                emitted = true;
                yield chunk;
              }
            } else {
              const rChunk =
                choice?.delta?.reasoning_content ??
                choice?.delta?.reasoning ??
                choice?.message?.reasoning_content ??
                choice?.message?.reasoning;
              if (typeof rChunk === 'string' && rChunk) {
                reasoningBuffer += rChunk;
              }
            }
          } catch (parseErr) {
            if (parseErr instanceof SyntaxError) continue;
            throw parseErr;
          }
        } else if (line.startsWith('{') && !emitted) {
          try {
            const event = JSON.parse(line) as {
              choices?: Array<{
                message?: {
                  content?: string | null;
                  reasoning_content?: string | null;
                  reasoning?: string | null;
                };
              }>;
              error?: { message?: string; code?: number };
            };
            if (event.error) {
              const errDetail = JSON.stringify(event.error).slice(0, 500);
              const errStatus = Number(event.error.code || 502);
              throw new Error(
                formatOpenAICompatibleHttpError(errStatus, errDetail, validatedUrl)
              );
            }
            const msg = event.choices?.[0]?.message;
            const chunk =
              msg?.content || msg?.reasoning_content || msg?.reasoning || '';
            if (chunk) {
              const polliErr = detectPollinationsBalanceError(validatedUrl, chunk);
              if (polliErr) throw new Error(polliErr);
              if (resolvedModelRef) resolvedModelRef.model = activeModel;
              emitted = true;
              yield chunk;
            }
          } catch (parseErr) {
            if (parseErr instanceof SyntaxError) continue;
            throw parseErr;
          }
        }
      }
    } finally {
      safeRelease();
    }
    if (polliBuffer) {
      const polliErr = detectPollinationsBalanceError(validatedUrl, polliBuffer);
      if (polliErr) throw new Error(polliErr);
      if (resolvedModelRef) resolvedModelRef.model = activeModel;
      emitted = true;
      yield polliBuffer;
      polliBuffer = '';
    }
    if (streamRetryError && !emitted && attempt + 1 < maxAttempts) {
      await sleep(attempt === 0 ? 750 : 1300, externalSignal);
      continue;
    }
    if (!emitted && reasoningBuffer.trim()) {
      const polliReasonErr = detectPollinationsBalanceError(
        validatedUrl,
        reasoningBuffer
      );
      if (polliReasonErr) throw new Error(polliReasonErr);
      if (resolvedModelRef) resolvedModelRef.model = activeModel;
      emitted = true;
      yield reasoningBuffer;
    }
    if (!emitted) throw new Error('El proveedor devolvió un stream vacío.');
    return;
  }
}

// --- MINATO 3.0 Model Catalog & Free-Mode Guard ---

const CURATED_CATALOG_MODELS: Array<{
  id: string;
  providerName: string;
  displayName: string;
  capabilities: ModelCapability[];
  tier: ProviderAccessTier;
  contextWindow?: number;
  description: string;
}> = [
  {
    id: 'openai/gpt-oss-120b',
    providerName: 'Groq',
    displayName: 'GPT-OSS 120B (Groq)',
    capabilities: ['chat', 'code', 'reasoning'],
    tier: 'free',
    contextWindow: 131072,
    description: 'Modelo abierto de alta capacidad y razonamiento veloz gratuito en Groq.',
  },
  {
    id: 'openai/gpt-oss-20b',
    providerName: 'Groq',
    displayName: 'GPT-OSS 20B (Groq)',
    capabilities: ['chat', 'code', 'reasoning'],
    tier: 'free',
    contextWindow: 131072,
    description: 'Modelo ultra rápido gratuito en Groq para tareas ágiles.',
  },
  {
    id: 'llama-3.1-8b-instant',
    providerName: 'Groq',
    displayName: 'Llama 3.1 8B Instant',
    capabilities: ['chat', 'code'],
    tier: 'free',
    contextWindow: 131072,
    description: 'Respuestas instantáneas y bajo consumo de cuota en Groq.',
  },
  {
    id: 'gemini-3.5-flash-lite',
    providerName: 'Gemini',
    displayName: 'Gemini 3.5 Flash Lite',
    capabilities: ['chat', 'code', 'reasoning', 'vision'],
    tier: 'free',
    contextWindow: 1000000,
    description: 'Modelo multimodal gratuito y rápido de Google AI Studio.',
  },
  {
    id: 'gemini-4-hydrogen',
    providerName: 'Gemini',
    displayName: 'Gemini 4 Hydrogen',
    capabilities: ['chat', 'code', 'reasoning', 'vision'],
    tier: 'free',
    contextWindow: 1000000,
    description: 'Modelo ligero de nueva generación apto para nivel gratuito.',
  },
  {
    id: 'gemini-4-carbon',
    providerName: 'Gemini',
    displayName: 'Gemini 4 Carbon (Pro)',
    capabilities: ['chat', 'code', 'reasoning', 'vision'],
    tier: 'paid',
    contextWindow: 2000000,
    description: 'Modelo avanzado de pago para análisis profundo y código complejo.',
  },
  {
    id: 'gemini-3.1-flash-lite-image',
    providerName: 'Gemini',
    displayName: 'Gemini 3.1 Flash Lite Image',
    capabilities: ['image_generation'],
    tier: 'paid',
    description: 'Generación y edición de imágenes con Gemini (requiere facturación activa).',
  },
  {
    id: 'gemini-nano-banana-3',
    providerName: 'Gemini',
    displayName: 'Gemini Nano Banana 3',
    capabilities: ['image_generation'],
    tier: 'paid',
    description: 'Modelo de generación visual Nano Banana de alta fidelidad (de pago).',
  },
  {
    id: 'openrouter/free',
    providerName: 'OpenRouter',
    displayName: 'OpenRouter Free Router',
    capabilities: ['chat', 'code', 'reasoning'],
    tier: 'free',
    contextWindow: 128000,
    description: 'Enrutador automático entre modelos :free sin coste.',
  },
  {
    id: 'nvidia/llama-3.1-nemotron-70b-instruct',
    providerName: 'NVIDIA NIM',
    displayName: 'Llama 3.1 Nemotron 70B Instruct (NVIDIA)',
    capabilities: ['chat', 'code', 'reasoning'],
    tier: 'free',
    contextWindow: 128000,
    description: 'Inferencia gratuita de prototipado en NVIDIA Build (sustituto activo tras retiro HTTP 410 de meta/llama-3.3-70b-instruct).',
  },
  {
    id: 'command-a-03-2025',
    providerName: 'Cohere',
    displayName: 'Command A (03-2025)',
    capabilities: ['chat', 'code', 'reasoning'],
    tier: 'trial',
    contextWindow: 256000,
    description: 'Modelo empresarial de 256K contexto con clave Trial gratuita.',
  },
  {
    id: 'GLM-5.3',
    providerName: 'SambaNova',
    displayName: 'GLM-5.3 (SambaNova)',
    capabilities: ['chat', 'code', 'reasoning'],
    tier: 'paid',
    contextWindow: 128000,
    description: 'Modelo rápido en SambaNova Cloud (requiere método de pago o saldo activo).',
  },
  {
    id: 'Qwen/Qwen3-8B',
    providerName: 'SiliconFlow',
    displayName: 'Qwen3 8B (SiliconFlow)',
    capabilities: ['chat', 'code', 'reasoning'],
    tier: 'paid',
    contextWindow: 128000,
    description: 'Modelo Qwen3 en SiliconFlow (requiere saldo o créditos activos).',
  },
  {
    id: 'llama-3.3-70b-instruct',
    providerName: 'Scaleway',
    displayName: 'Llama 3.3 70B (Scaleway)',
    capabilities: ['chat', 'code', 'reasoning'],
    tier: 'paid',
    contextWindow: 128000,
    description: 'Inferencia en Europa en Scaleway Generative APIs (requiere facturación o saldo activo).',
  },
  {
    id: 'openai',
    providerName: 'Pollinations',
    displayName: 'Pollinations Chat (Público)',
    capabilities: ['chat', 'code'],
    tier: 'free_keyless',
    description: 'Chat gratuito sin necesidad obligatoria de API Key.',
  },
  {
    id: 'flux',
    providerName: 'Pollinations',
    displayName: 'Pollinations FLUX (Imagen)',
    capabilities: ['image_generation'],
    tier: 'free_keyless',
    description: 'Generación gratuita de imágenes con modelo FLUX.',
  },
  {
    id: 'kontext',
    providerName: 'Pollinations',
    displayName: 'Pollinations Kontext (Edición/Imagen)',
    capabilities: ['image_generation'],
    tier: 'free_keyless',
    description: 'Generación y variación visual gratuita.',
  },
  {
    id: 'qwen3:8b',
    providerName: 'Ollama',
    displayName: 'Qwen 3 8B (Local)',
    capabilities: ['chat', 'code', 'reasoning'],
    tier: 'free_keyless',
    description: 'Ejecución 100% local en tu equipo sin costes ni límites.',
  },
  {
    id: 'local-model',
    providerName: 'LM Studio',
    displayName: 'LM Studio Local Server',
    capabilities: ['chat', 'code', 'reasoning'],
    tier: 'free_keyless',
    description: 'Servidor local OpenAI-compatible en puerto 1234.',
  },
  {
    id: 'gpt-6.2-sol',
    providerName: 'OpenAI',
    displayName: 'GPT-6.2 Sol',
    capabilities: ['chat', 'code', 'reasoning', 'vision'],
    tier: 'paid',
    description: 'Modelo insignia de pago en OpenAI.',
  },
  {
    id: 'gpt-image-1',
    providerName: 'OpenAI',
    displayName: 'GPT Image 1',
    capabilities: ['image_generation'],
    tier: 'paid',
    description: 'Generación de imágenes de alta precisión en OpenAI (de pago).',
  },
  {
    id: 'claude-sonnet-5-5',
    providerName: 'Anthropic',
    displayName: 'Claude Sonnet 5.5',
    capabilities: ['chat', 'code', 'reasoning', 'vision'],
    tier: 'paid',
    description: 'Modelo avanzado de programación y revisión en Anthropic (de pago).',
  },
  {
    id: 'deepseek-flash',
    providerName: 'DeepSeek',
    displayName: 'DeepSeek V4.1 Flash',
    capabilities: ['chat', 'code', 'reasoning'],
    tier: 'paid',
    description: 'Modelo veloz y económico de razonamiento (requiere saldo).',
  },
  {
    id: 'mistral-small-latest',
    providerName: 'Mistral',
    displayName: 'Mistral Small Latest',
    capabilities: ['chat', 'code', 'vision'],
    tier: 'paid',
    description: 'Modelo compacto europeo en Mistral AI (requiere presupuesto API).',
  },
  {
    id: 'gpt-oss-120b',
    providerName: 'Cerebras',
    displayName: 'GPT-OSS 120B (Cerebras)',
    capabilities: ['chat', 'code', 'reasoning'],
    tier: 'paid',
    description: 'Inferencia ultrarrápida (~3,000 tok/s, prueba con método de pago).',
  },
  {
    id: 'Qwen/Qwen3-8B:fastest',
    providerName: 'Hugging Face',
    displayName: 'Qwen3 8B (HF Inference Router)',
    capabilities: ['chat', 'code', 'reasoning'],
    tier: 'paid',
    description: 'Router de Hugging Face (requiere créditos o suscripción PRO).',
  },
  {
    id: 'openai/gpt-4o-mini',
    providerName: 'GitHub Models',
    displayName: 'GPT-4o Mini (GitHub Models · Retirado)',
    capabilities: ['chat', 'code', 'vision'],
    tier: 'free',
    contextWindow: 128000,
    description: 'Servicio retirado por GitHub el 30 de julio de 2026. Migra a Azure AI Foundry, Groq u OpenRouter.',
  },
  {
    id: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    providerName: 'Together AI',
    displayName: 'Llama 3.3 70B Turbo (Together AI)',
    capabilities: ['chat', 'code', 'reasoning'],
    tier: 'trial',
    contextWindow: 131072,
    description: 'Inferencia rápida en Together AI (créditos de prueba o pago).',
  },
  {
    id: 'accounts/fireworks/models/llama-v3p3-70b-instruct',
    providerName: 'Fireworks AI',
    displayName: 'Llama 3.3 70B (Fireworks AI)',
    capabilities: ['chat', 'code', 'reasoning'],
    tier: 'trial',
    contextWindow: 131072,
    description: 'Inferencia de baja latencia en Fireworks AI.',
  },
  {
    id: 'meta-llama/Llama-3.3-70B-Instruct',
    providerName: 'DeepInfra',
    displayName: 'Llama 3.3 70B (DeepInfra)',
    capabilities: ['chat', 'code', 'reasoning'],
    tier: 'paid',
    contextWindow: 131072,
    description: 'Endpoint OpenAI-compatible de pago por uso en DeepInfra.',
  },
  {
    id: 'Qwen/Qwen2.5-72B-Instruct',
    providerName: 'Hyperbolic',
    displayName: 'Qwen 2.5 72B (Hyperbolic)',
    capabilities: ['chat', 'code', 'reasoning'],
    tier: 'trial',
    contextWindow: 131072,
    description: 'Inferencia abierta en Hyperbolic Cloud.',
  },
  {
    id: 'meta-llama/llama-3.3-70b-instruct',
    providerName: 'Novita AI',
    displayName: 'Llama 3.3 70B (Novita AI)',
    capabilities: ['chat', 'code', 'reasoning'],
    tier: 'paid',
    contextWindow: 131072,
    description: 'Inferencia serverless en Novita AI.',
  },
  {
    id: 'meta-llama/Llama-3.3-70B-Instruct',
    providerName: 'Nebius AI',
    displayName: 'Llama 3.3 70B (Nebius AI Studio)',
    capabilities: ['chat', 'code', 'reasoning'],
    tier: 'trial',
    contextWindow: 131072,
    description: 'Inferencia europea en Nebius AI Studio.',
  },
  {
    id: 'grok-3-mini',
    providerName: 'xAI',
    displayName: 'Grok 3 Mini (xAI)',
    capabilities: ['chat', 'code', 'reasoning'],
    tier: 'paid',
    contextWindow: 131072,
    description: 'Modelo rápido de razonamiento de xAI (de pago).',
  },
  {
    id: 'sonar',
    providerName: 'Perplexity',
    displayName: 'Sonar (Perplexity)',
    capabilities: ['chat', 'reasoning'],
    tier: 'paid',
    contextWindow: 128000,
    description: 'Modelo Sonar con búsqueda web integrada (de pago).',
  },
  {
    id: 'qwen-plus',
    providerName: 'Alibaba Qwen',
    displayName: 'Qwen Plus (DashScope)',
    capabilities: ['chat', 'code', 'reasoning'],
    tier: 'paid',
    contextWindow: 131072,
    description: 'Alibaba Model Studio compatible OpenAI (de pago).',
  },
  {
    id: 'kimi-k2-0711-preview',
    providerName: 'Moonshot Kimi',
    displayName: 'Kimi K2 (Moonshot)',
    capabilities: ['chat', 'code', 'reasoning'],
    tier: 'paid',
    contextWindow: 131072,
    description: 'Modelo Kimi K2 de Moonshot AI (de pago).',
  },
];

export function isGeminiPaidModel(modelId: string): boolean {
  const lower = String(modelId || '').replace(/^models\//, '').trim().toLowerCase();
  if (!lower) return false;
  if (lower === 'gemini-3.5-flash-lite' || lower === 'gemini-4-hydrogen' || lower.startsWith('gemma-')) {
    return false;
  }
  return (
    lower.includes('-pro') ||
    lower.includes('neon') ||
    lower.includes('carbon') ||
    lower.includes('argon') ||
    lower.includes('nano-banana') ||
    lower.includes('-image') ||
    lower.includes('imagen') ||
    lower.includes('veo') ||
    lower.includes('deep-research') ||
    lower.includes('antigravity') ||
    lower.includes('omni')
  );
}

export function isModelFreeModeAllowed(
  providerName: string,
  modelId: string,
  cfg?: Pick<ProviderConfig, 'type' | 'url'>
): boolean {
  const url = String(cfg?.url || PROVIDER_PRESETS[providerName]?.url || '').trim();
  const ptype = resolveProviderType(providerName, {
    type: cfg?.type || PROVIDER_PRESETS[providerName]?.type || 'auto',
    url,
  });
  if (ptype === 'ollama' || ptype === 'lm_studio' || isAuthorizedLocalProvider(providerName, ptype, url)) {
    return true;
  }
  const preset = PROVIDER_PRESETS[providerName];
  if (preset && preset.tier === 'paid') {
    return false;
  }
  const lowerProvider = providerName.toLowerCase();
  const lowerUrl = url.toLowerCase();
  const lowerModel = String(modelId || '').trim().toLowerCase();

  if (lowerProvider.includes('openrouter') || lowerUrl.includes('openrouter.ai')) {
    return lowerModel === 'openrouter/free' || lowerModel.endsWith(':free');
  }
  if (ptype === 'gemini' || lowerProvider.includes('gemini')) {
    return !isGeminiPaidModel(lowerModel);
  }
  if (preset && preset.tier === 'free') {
    return true;
  }
  // Custom providers without preset: allow only if explicitly local or keyless, or treat unknown HTTPS custom as user-configured
  return (
    !lowerUrl.includes('api.openai.com') &&
    !lowerUrl.includes('api.anthropic.com') &&
    !lowerUrl.includes('router.huggingface.co') &&
    !lowerUrl.includes('api.sambanova.ai') &&
    !lowerUrl.includes('api.siliconflow.') &&
    !lowerUrl.includes('api.scaleway.ai') &&
    !lowerUrl.includes('api.together.xyz') &&
    !lowerUrl.includes('api.fireworks.ai') &&
    !lowerUrl.includes('api.deepinfra.com') &&
    !lowerUrl.includes('api.hyperbolic.xyz') &&
    !lowerUrl.includes('api.novita.ai') &&
    !lowerUrl.includes('api.studio.nebius.com') &&
    !lowerUrl.includes('api.x.ai') &&
    !lowerUrl.includes('api.perplexity.ai') &&
    !lowerUrl.includes('dashscope-intl.aliyuncs.com') &&
    !lowerUrl.includes('api.moonshot.ai')
  );
}

export function inferModelMetadata(
  providerName: string,
  modelId: string,
  cfg?: Pick<ProviderConfig, 'type' | 'url'>,
  source: 'preset' | 'discovered' | 'custom' = 'discovered'
): ModelCatalogEntry {
  const curated = CURATED_CATALOG_MODELS.find(
    (m) => m.providerName === providerName && m.id === modelId
  );
  if (curated) {
    return {
      ...curated,
      freeModeAllowed: isModelFreeModeAllowed(providerName, modelId, cfg),
      source,
    };
  }
  const lower = modelId.toLowerCase();
  const capabilities: ModelCapability[] = [];
  const isImageGen =
    lower.includes('flux') ||
    lower.includes('kontext') ||
    lower.includes('dall-e') ||
    lower.includes('gpt-image') ||
    lower.includes('imagen') ||
    lower.includes('nano-banana') ||
    lower.endsWith('-image');
  const isNonChatUtility =
    /(^|[-_/])(parse|rerank|embed|embedding|whisper|tts|ocr|transcribe|moderation|guard)([-_/.0-9]|$)/i.test(
      lower
    );
  if (isImageGen) {
    capabilities.push('image_generation');
  } else if (!isNonChatUtility) {
    capabilities.push('chat');
    if (/coder|code|devstral|codestral|sonnet|gpt-6|gpt-oss|qwen|llama/i.test(lower)) {
      capabilities.push('code');
    }
    if (/reason|r1|qwq|thinking|gpt-oss|pro|opus|sonnet|command-a/i.test(lower)) {
      capabilities.push('reasoning');
    }
    if (/vision|vl|gemini|gpt-6|claude|mistral/i.test(lower)) {
      capabilities.push('vision');
    }
  }
  const freeAllowed = isModelFreeModeAllowed(providerName, modelId, cfg);
  const preset = PROVIDER_PRESETS[providerName];
  const tier: ProviderAccessTier = freeAllowed
    ? preset?.accessTier || 'free'
    : 'paid';

  return {
    id: modelId,
    providerName,
    displayName: modelId,
    capabilities,
    tier,
    freeModeAllowed: freeAllowed,
    source,
  };
}

export class ProviderRegistry {
  private providers = new Map<string, ProviderConfig>();
  private discoveredModels = new Map<string, string[]>();
  private userProviders = new Map<string, Map<string, ProviderConfig>>();
  private userDeletedDefaults = new Map<string, Set<string>>();
  private userDiscoveredModels = new Map<string, Map<string, string[]>>();
  private usageTracker: UsageTracker | null = null;
  private executionHistory: ExecutionHistoryStore | null = null;
  private localBridge: LocalLmBridgeManager | null = null;
  private lastRecordedDecryptIssue = new Map<string, string>();
  public readonly keyPool: KeyPoolManager;

  constructor(
    usageTracker?: UsageTracker,
    dataRoot?: string,
    executionHistory?: ExecutionHistoryStore
  ) {
    this.usageTracker = usageTracker || null;
    this.executionHistory = executionHistory || null;
    const effectiveDataRoot = dataRoot || usageTracker?.dataRoot || resolveStudioDataRoot();
    this.keyPool = new KeyPoolManager(effectiveDataRoot);
    if (this.usageTracker) {
      this.usageTracker.setHealthyKeyChecker((p, uid) => this.hasHealthyKey(p, uid));
    }
    this.seedDefaults();
  }

  setExecutionHistory(history: ExecutionHistoryStore): void {
    this.executionHistory = history;
  }

  private extractEncV3KeyId(raw?: string): string | undefined {
    const clean = String(raw || '').trim();
    if (!clean.startsWith('enc:v3:')) return undefined;
    const body = clean.slice('enc:v3:'.length);
    const keyId = body.split('.')[0]?.trim();
    return keyId && /^[A-Za-z0-9_-]{3,40}$/.test(keyId) ? keyId : undefined;
  }

  clearVaultLockDedup(ownerUid?: string): void {
    const uid = this.normalizeOwnerUid(ownerUid);
    const prefix = `${uid}::vault_locked::`;
    for (const k of this.lastRecordedDecryptIssue.keys()) {
      if (k.startsWith(prefix)) this.lastRecordedDecryptIssue.delete(k);
    }
  }

  private recordCredentialTelemetry(params: {
    ownerUid?: string;
    operation: string;
    providerName: string;
    modelId?: string;
    status: 'failed' | 'recovered' | 'success';
    authStage: string;
    credentialFormat?: CredentialFormat | 'empty' | 'env' | 'encrypted_unreadable' | 'unknown';
    decryptOutcome?: 'ok' | 'failed' | 'legacy_pending_recovery' | 'vault_locked' | 'not_applicable';
    authOutcome?: 'ok' | 'failed' | 'blocked';
    httpStatus?: number;
    rootCause?: string;
    fixApplied?: string;
    recovered?: boolean;
    originalError?: string;
    finalError?: string;
    category?: AiErrorCategory;
    latencyMs?: number;
    retries?: number;
    keyRotations?: number;
    vaultKeyId?: string;
  }): void {
    if (!this.executionHistory) return;
    try {
      const safeOriginal = params.originalError
        ? redactSecrets(params.originalError).slice(0, 320)
        : undefined;
      const safeFinal = params.finalError
        ? redactSecrets(params.finalError).slice(0, 320)
        : undefined;
      const safeRoot = params.rootCause ? redactSecrets(params.rootCause).slice(0, 240) : undefined;
      const safeFix = params.fixApplied ? redactSecrets(params.fixApplied).slice(0, 240) : undefined;

      const detailed =
        params.status === 'failed' || params.status === 'recovered'
          ? classifyDetailedAiError(
              params.originalError || params.finalError || params.rootCause || '',
              params.httpStatus
            )
          : null;
      const policy = detailed ? getErrorRecoveryPolicy(detailed) : null;
      const isVaultLocked = params.decryptOutcome === 'vault_locked';
      const isDecryptFailed = params.decryptOutcome === 'failed';
      const isOfflineLocal =
        detailed?.detailedCode === 'connection_error' &&
        /econnrefused|connection refused|servicio local.*no disponible|ollama.*no responde/i.test(
          params.originalError || params.rootCause || ''
        );

      const resolvedErrorCode = isVaultLocked
        ? 'ERR_VAULT_LOCKED'
        : isDecryptFailed
          ? 'ERR_CREDENTIAL_DECRYPT'
          : detailed?.detailedCode === 'user_cancelled'
            ? 'ERR_USER_CANCELLED'
            : detailed?.isPermanentGone || params.httpStatus === 410
              ? 'ERR_MODEL_RETIRED'
              : detailed?.detailedCode === 'model_unavailable' || params.httpStatus === 404
                ? 'ERR_MODEL_UNAVAILABLE'
                : detailed?.detailedCode === 'context_too_large' || params.httpStatus === 413
                  ? 'ERR_CONTEXT_OVERFLOW'
                  : detailed?.detailedCode === 'invalid_key' || params.httpStatus === 401
                    ? 'ERR_PROVIDER_AUTH_INVALID'
                    : detailed?.detailedCode === 'insufficient_permissions' || params.httpStatus === 403
                      ? 'ERR_PROVIDER_FORBIDDEN'
                      : detailed?.detailedCode === 'quota_exhausted' || params.httpStatus === 402
                        ? 'ERR_PROVIDER_QUOTA_EXHAUSTED'
                        : detailed?.detailedCode === 'rate_limit' || params.httpStatus === 429
                          ? 'ERR_PROVIDER_RATE_LIMIT'
                          : detailed?.detailedCode === 'timeout' || params.httpStatus === 408
                            ? 'ERR_STREAM_TIMEOUT'
                            : isOfflineLocal
                              ? 'ERR_PROVIDER_OFFLINE'
                              : detailed?.detailedCode === 'service_unavailable' ||
                                  params.httpStatus === 502 ||
                                  params.httpStatus === 503 ||
                                  params.httpStatus === 504
                                ? 'ERR_PROVIDER_OVERLOADED'
                                : detailed?.detailedCode === 'connection_error'
                                  ? 'ERR_NETWORK_STREAM'
                                  : detailed?.detailedCode === 'empty_or_malformed'
                                    ? 'ERR_EMPTY_OR_MALFORMED'
                                    : detailed?.detailedCode === 'bad_request' || params.httpStatus === 400
                                      ? 'ERR_BAD_REQUEST'
                                      : 'ERR_PROVIDER_EXECUTION';

      const computedSeverity =
        params.status === 'recovered'
          ? 'recoverable_error'
          : params.status !== 'failed'
            ? 'info'
            : isVaultLocked
              ? 'warning'
              : isDecryptFailed ||
                  resolvedErrorCode === 'ERR_PROVIDER_AUTH_INVALID' ||
                  resolvedErrorCode === 'ERR_PROVIDER_FORBIDDEN'
                ? 'critical_error'
                : resolvedErrorCode === 'ERR_PROVIDER_RATE_LIMIT' ||
                    resolvedErrorCode === 'ERR_PROVIDER_OVERLOADED' ||
                    resolvedErrorCode === 'ERR_MODEL_UNAVAILABLE' ||
                    resolvedErrorCode === 'ERR_MODEL_RETIRED' ||
                    resolvedErrorCode === 'ERR_STREAM_TIMEOUT' ||
                    resolvedErrorCode === 'ERR_NETWORK_STREAM' ||
                    resolvedErrorCode === 'ERR_PROVIDER_OFFLINE' ||
                    resolvedErrorCode === 'ERR_CONTEXT_OVERFLOW'
                  ? 'recoverable_error'
                  : 'critical_error';

      this.executionHistory.record({
        id: `cred-${crypto.randomUUID()}`,
        ownerUid: params.ownerUid,
        source: 'chat',
        agentName: 'MINATO ProviderRegistry',
        operation: params.operation,
        stage: params.authStage,
        providerName: params.providerName,
        modelId: params.modelId || 'unknown',
        status: params.status,
        severity: computedSeverity,
        durationMs: params.latencyMs,
        retries: params.retries,
        keyRotations: params.keyRotations,
        recovered: Boolean(params.recovered),
        originalError: safeOriginal,
        originalErrorCategory: params.category || detailed?.category,
        finalError: safeFinal,
        recoverySummary: safeFix,
        diagnosis:
          params.status === 'failed' || params.status === 'recovered'
            ? {
                errorCode: resolvedErrorCode,
                humanSummary:
                  safeRoot ||
                  safeFinal ||
                  safeOriginal ||
                  `Evento de credenciales en ${params.providerName}`,
                technicalCause: safeRoot || safeOriginal || params.authStage,
                suggestedAction:
                  safeFix ||
                  (isVaultLocked
                    ? 'Desbloquea tu bóveda Zero-Knowledge desde el panel de seguridad normal de MINATO.'
                    : policy?.recommendedAction ||
                      'Revisa la configuración y las credenciales en Proveedores.'),
                canRetryAutomatically:
                  !isVaultLocked && !isDecryptFailed && Boolean(policy?.retryable ?? params.status === 'recovered'),
              }
            : undefined,
        timelineMessage:
          safeFix || safeFinal || safeOriginal || `${params.providerName}: ${params.authStage}`,
        metadata: {
          authStage: params.authStage,
          credentialFormat: params.credentialFormat || 'unknown',
          decryptOutcome: params.decryptOutcome || 'ok',
          authOutcome: params.authOutcome || 'unknown',
          recovered: Boolean(params.recovered),
          ...(params.httpStatus !== undefined ? { httpStatus: params.httpStatus } : {}),
          ...(isVaultLocked && params.vaultKeyId ? { vaultKeyId: params.vaultKeyId } : {}),
          ...(safeRoot ? { rootCause: safeRoot } : {}),
          ...(safeFix ? { fixApplied: safeFix } : {}),
        },
      });
    } catch {
      // Telemetry must never break provider requests
    }
  }

  private normalizeOwnerUid(ownerUid?: string): string {
    const clean = ownerUid?.trim();
    return clean && clean !== 'local' ? clean : 'local';
  }

  private isScopedUser(ownerUid?: string): boolean {
    const uid = this.normalizeOwnerUid(ownerUid);
    return uid !== 'local';
  }

  private getOrCreateUserMap(ownerUid: string): Map<string, ProviderConfig> {
    let map = this.userProviders.get(ownerUid);
    if (!map) {
      map = new Map<string, ProviderConfig>();
      this.userProviders.set(ownerUid, map);
    }
    return map;
  }

  private getOrCreateUserDeleted(ownerUid: string): Set<string> {
    let set = this.userDeletedDefaults.get(ownerUid);
    if (!set) {
      set = new Set<string>();
      this.userDeletedDefaults.set(ownerUid, set);
    }
    return set;
  }

  private getOrCreateUserDiscovered(ownerUid: string): Map<string, string[]> {
    let map = this.userDiscoveredModels.get(ownerUid);
    if (!map) {
      map = new Map<string, string[]>();
      this.userDiscoveredModels.set(ownerUid, map);
    }
    return map;
  }

  private getEffectiveEntries(ownerUid?: string): Array<[string, ProviderConfig, boolean]> {
    if (!this.isScopedUser(ownerUid)) {
      return Array.from(this.providers.entries()).map(([name, cfg]) => [name, cfg, false]);
    }
    const uid = this.normalizeOwnerUid(ownerUid);
    const overrides = this.userProviders.get(uid);
    const deleted = this.userDeletedDefaults.get(uid);
    const result = new Map<string, [ProviderConfig, boolean]>();
    for (const [name, cfg] of this.providers.entries()) {
      if (deleted?.has(name)) continue;
      result.set(name, [cfg, false]);
    }
    if (overrides) {
      for (const [name, cfg] of overrides.entries()) {
        result.set(name, [cfg, true]);
      }
    }
    return Array.from(result.entries()).map(([name, [cfg, isOverride]]) => [
      name,
      cfg,
      isOverride,
    ]);
  }

  private resolvePoolProviderName(name: string, ownerUid?: string): string {
    if (!this.isScopedUser(ownerUid)) return name;
    const uid = this.normalizeOwnerUid(ownerUid);
    if (this.userProviders.get(uid)?.has(name)) {
      return `${name}::u:${uid}`;
    }
    return name;
  }

  setUsageTracker(tracker: UsageTracker): void {
    this.usageTracker = tracker;
    this.usageTracker.setHealthyKeyChecker((p, uid) => this.hasHealthyKey(p, uid));
  }

  getUsageTracker(): UsageTracker | null {
    return this.usageTracker;
  }

  setLocalBridge(bridge: LocalLmBridgeManager): void {
    this.localBridge = bridge;
  }

  getLocalBridge(): LocalLmBridgeManager | null {
    return this.localBridge;
  }

  private isKeylessProvider(name: string, cfg: ProviderConfig): boolean {
    const ptype = resolveProviderType(name, cfg);
    return (
      ptype === 'ollama' ||
      ptype === 'lm_studio' ||
      isAuthorizedLocalProvider(name, ptype, cfg.url) ||
      (isKeyOptionalRemoteUrl(cfg.url) && !cfg.key)
    );
  }

  hasHealthyKey(name: string, ownerUid?: string): boolean {
    const cfg = this.get(name, ownerUid);
    if (!cfg || !cfg.enabled) return false;
    const poolName = this.resolvePoolProviderName(name, ownerUid);
    return this.keyPool.hasHealthyKey(poolName, cfg, {
      isKeyless: this.isKeylessProvider(name, cfg),
    });
  }

  private seedDefaults() {
    const defaults: Array<[string, number]> = [
      ['Groq', 10],
      ['Gemini', 20],
      ['Gemini AI Studio', 25],
      ['OpenRouter', 30],
      ['NVIDIA NIM', 40],
      ['Cohere', 50],
      ['Pollinations', 60],
      ['GitHub Models', 65],
      ['Mistral', 70],
      ['OpenAI', 80],
      ['DeepSeek', 90],
      ['Anthropic', 100],
      ['SambaNova', 105],
      ['SiliconFlow', 108],
      ['Scaleway', 110],
      ['Cerebras', 115],
      ['Hugging Face', 120],
      ['Together AI', 125],
      ['Fireworks AI', 130],
      ['DeepInfra', 135],
      ['Hyperbolic', 140],
      ['Novita AI', 145],
      ['Nebius AI', 150],
      ['xAI', 155],
      ['Perplexity', 160],
      ['Alibaba Qwen', 165],
      ['Moonshot Kimi', 170],
    ];
    for (const [name, priority] of defaults) {
      const preset = PROVIDER_PRESETS[name];
      if (!preset) continue;
      const envKey = preset.envVar ? sanitizeApiKey(process.env[preset.envVar] || '') : '';
      const sealedEnvKey =
        envKey && getCredentialSystemStatus().canSealNewCredentials
          ? encryptSecret(envKey)
          : envKey;
      this.providers.set(name, {
        type: preset.type,
        url: preset.url,
        model: preset.model,
        key: sealedEnvKey,
        enabled: !preset.deprecated,
        priority,
        compatible: true,
      });
    }
  }

  sealEnvDefaults(): void {
    if (!getCredentialSystemStatus().canSealNewCredentials) return;
    for (const [name, cfg] of this.providers.entries()) {
      if (cfg.key && inspectEncryptedSecret(cfg.key) === 'plaintext') {
        this.providers.set(name, {
          ...cfg,
          key: encryptSecret(cfg.key),
        });
      }
    }
  }

  resetProviderHealth(name: string, ownerUid?: string): void {
    const poolName = this.resolvePoolProviderName(name, ownerUid);
    this.keyPool.resetProviderKeysHealth(poolName);
    this.usageTracker?.clearInvalidKey(name, ownerUid);
    const cfg = this.get(name, ownerUid);
    if (cfg) {
      this.keyPool.syncProviderKeys(poolName, cfg, {
        isKeyless: this.isKeylessProvider(name, cfg),
      });
    }
  }

  private sealForScope(plaintext: string, ownerUid?: string): string {
    const clean = sanitizeApiKey(plaintext);
    if (!clean) return '';
    if (this.isScopedUser(ownerUid)) {
      return encryptSecretForUser(clean, this.normalizeOwnerUid(ownerUid));
    }
    return encryptSecret(clean);
  }

  private decryptConfigWithDiagnostics(
    cfg: ProviderConfig,
    ownerUid?: string
  ): {
    config: ProviderConfig;
    decryptionIssue?: string;
    primaryPreservedRaw?: string;
    keyFormat: CredentialFormat | 'empty';
    legacyPendingRecovery: boolean;
    vaultLocked: boolean;
    vaultRequiredKeyId?: string;
    decryptionErrorCode?: string;
  } {
    let decryptionIssue: string | undefined;
    let primaryPreservedRaw: string | undefined;
    let key = '';
    const scopedUid = this.isScopedUser(ownerUid)
      ? this.normalizeOwnerUid(ownerUid)
      : undefined;
    const keyFormat: CredentialFormat | 'empty' = cfg.key
      ? inspectEncryptedSecret(cfg.key)
      : 'empty';
    let legacyPendingRecovery = false;
    let vaultLocked = false;
    let vaultRequiredKeyId: string | undefined;
    let decryptionErrorCode: string | undefined;

    if (cfg.key) {
      const res = tryDecryptSecretForUser(cfg.key, scopedUid);
      if (res.ok) {
        key = sanitizeApiKey(res.value);
      } else {
        decryptionIssue =
          res.error || 'Error de descifrado en la API Key cifrada almacenada.';
        primaryPreservedRaw = cfg.key;
        legacyPendingRecovery = Boolean(res.legacyPendingRecovery);
        if (res.vaultLocked) {
          vaultLocked = true;
          vaultRequiredKeyId = res.keyId || this.extractEncV3KeyId(cfg.key);
        }
        if (res.errorCode) {
          decryptionErrorCode = res.errorCode;
        }
      }
    }

    const backupKeys: BackupKeyEntry[] = [];
    for (const b of cfg.backupKeys || []) {
      if (!b.key) {
        backupKeys.push({ ...b, key: '' });
        continue;
      }
      const bRes = tryDecryptSecretForUser(b.key, scopedUid);
      if (bRes.ok) {
        backupKeys.push({ ...b, key: sanitizeApiKey(bRes.value), sealedKey: undefined });
      } else {
        if (!decryptionIssue) {
          decryptionIssue =
            bRes.error || 'Error de descifrado en una clave de respaldo almacenada.';
        }
        if (bRes.legacyPendingRecovery) legacyPendingRecovery = true;
        if (bRes.vaultLocked) {
          vaultLocked = true;
          if (!vaultRequiredKeyId) {
            vaultRequiredKeyId = bRes.keyId || this.extractEncV3KeyId(b.key);
          }
        }
        if (!decryptionErrorCode && bRes.errorCode) {
          decryptionErrorCode = bRes.errorCode;
        }
        backupKeys.push({ ...b, key: '', sealedKey: b.key });
      }
    }
    return {
      config: { ...cfg, key, backupKeys },
      keyFormat,
      legacyPendingRecovery,
      vaultLocked,
      ...(vaultRequiredKeyId ? { vaultRequiredKeyId } : {}),
      ...(decryptionErrorCode ? { decryptionErrorCode } : {}),
      ...(decryptionIssue ? { decryptionIssue } : {}),
      ...(primaryPreservedRaw ? { primaryPreservedRaw } : {}),
    };
  }

  private decryptConfig(cfg: ProviderConfig, ownerUid?: string): ProviderConfig {
    return this.decryptConfigWithDiagnostics(cfg, ownerUid).config;
  }

  private encryptBackupKeys(raw: BackupKeyEntry[], ownerUid?: string): BackupKeyEntry[] {
    const canSeal = getCredentialSystemStatus().canSealNewCredentials;
    return raw.map((b) => ({
      ...b,
      key:
        !canSeal && b.sealedKey && isAnyEncryptedSecret(b.sealedKey)
          ? b.sealedKey
          : b.key
            ? this.sealForScope(sanitizeApiKey(b.key), ownerUid)
            : b.sealedKey && isAnyEncryptedSecret(b.sealedKey)
              ? b.sealedKey
              : '',
      sealedKey: undefined,
    }));
  }

  private sanitizeBackupKeys(
    raw: BackupKeyEntry[] | undefined,
    activeKey: string,
    ownerUid?: string,
    options?: { preserveUnreadable?: boolean }
  ): BackupKeyEntry[] {
    if (!Array.isArray(raw)) return [];
    const scopedUid = this.isScopedUser(ownerUid)
      ? this.normalizeOwnerUid(ownerUid)
      : undefined;
    const activeDec = activeKey
      ? tryDecryptSecretForUser(activeKey, scopedUid)
      : { ok: true, value: '' };
    const cleanActive = activeDec.ok ? sanitizeApiKey(activeDec.value) : '';
    const seen = new Set<string>();
    if (cleanActive) seen.add(cleanActive);
    const cleaned: BackupKeyEntry[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const sealedCand = sanitizeApiKey(item.sealedKey);
      const rawCand = sealedCand || sanitizeApiKey(item.key);
      if (!rawCand) continue;
      const itemDec = tryDecryptSecretForUser(rawCand, scopedUid);
      if (!itemDec.ok) {
        if (options?.preserveUnreadable && isAnyEncryptedSecret(rawCand)) {
          if (seen.has(rawCand)) continue;
          seen.add(rawCand);
          cleaned.push({
            id:
              typeof item.id === 'string' && item.id.trim()
                ? item.id.trim().slice(0, 80)
                : `bkp-enc-${cleaned.length + 1}`,
            label: String(item.label || `Respaldo ${cleaned.length + 1}`)
              .trim()
              .slice(0, 60),
            key: '',
            sealedKey: rawCand,
            exhausted: Boolean(item.exhausted),
            enabled: item.enabled !== false,
            priority: Math.max(
              1,
              Math.min(999, Number(item.priority ?? cleaned.length + 2) || cleaned.length + 2)
            ),
            weight: Math.max(1, Math.min(100, Number(item.weight ?? 1) || 1)),
          });
          if (cleaned.length >= 100) break;
          continue;
        }
        if (sealedCand) {
          throw new Error(
            itemDec.error ||
              'Error de descifrado: clave de respaldo cifrada incompatible o Vault bloqueado.'
          );
        }
        continue;
      }
      const k = sanitizeApiKey(itemDec.value);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      cleaned.push({
        id:
          typeof item.id === 'string' && item.id.trim()
            ? item.id.trim().slice(0, 80)
            : computeKeyId(k),
        label: String(item.label || `Respaldo ${cleaned.length + 1}`)
          .trim()
          .slice(0, 60),
        key: k,
        ...(sealedCand && isAnyEncryptedSecret(sealedCand) ? { sealedKey: sealedCand } : {}),
        exhausted: Boolean(item.exhausted),
        enabled: item.enabled !== false,
        priority: Math.max(
          1,
          Math.min(999, Number(item.priority ?? cleaned.length + 2) || cleaned.length + 2)
        ),
        weight: Math.max(1, Math.min(100, Number(item.weight ?? 1) || 1)),
      });
      if (cleaned.length >= 100) break;
    }
    return cleaned;
  }

  clearUserSessionCredentials(ownerUid?: string): void {
    if (this.isScopedUser(ownerUid)) {
      const uid = this.normalizeOwnerUid(ownerUid);
      this.userProviders.delete(uid);
      this.userDeletedDefaults.delete(uid);
      this.userDiscoveredModels.delete(uid);
      for (const k of this.lastRecordedDecryptIssue.keys()) {
        if (k.startsWith(`${uid}::`)) this.lastRecordedDecryptIssue.delete(k);
      }
      return;
    }
    this.providers.clear();
    this.discoveredModels.clear();
    this.lastRecordedDecryptIssue.clear();
    this.seedDefaults();
    for (const [name, rawCfg] of this.providers.entries()) {
      const dec = this.decryptConfig(rawCfg);
      this.keyPool.resetProviderKeysHealth(name);
      this.keyPool.syncProviderKeys(name, dec, {
        isKeyless: this.isKeylessProvider(name, dec),
      });
    }
  }

  listPublic(ownerUid?: string): PublicProviderConfig[] {
    const items: PublicProviderConfig[] = [];
    for (const [name, rawCfg] of this.getEffectiveEntries(ownerUid)) {
      const diag = this.decryptConfigWithDiagnostics(rawCfg, ownerUid);
      const {
        config: cfg,
        decryptionIssue,
        keyFormat,
        legacyPendingRecovery,
        vaultLocked,
        vaultRequiredKeyId,
        decryptionErrorCode,
      } = diag;
      const preset = PROVIDER_PRESETS[name];
      const envKey = preset?.envVar
        ? sanitizeApiKey(process.env[preset.envVar] || '')
        : '';
      const isEnvBacked = Boolean(envKey && cfg.key === envKey);
      const ptypeResolved = resolveProviderType(name, cfg);
      const isLocal = isAuthorizedLocalProvider(name, ptypeResolved, cfg.url);
      const runtimeInfo = detectRuntimeEnvironment();
      const bridgeConnected =
        isLocal && ptypeResolved === 'lm_studio'
          ? Boolean(this.localBridge?.isConnectedForUser(ownerUid || 'local'))
          : false;
      const localConnectionMode = isLocal
        ? runtimeInfo.isRemoteCloud
          ? bridgeConnected
            ? 'authenticated_bridge'
            : 'bridge_required'
          : 'direct_loopback'
        : undefined;
      const isKeyless = this.isKeylessProvider(name, cfg);
      const poolName = this.resolvePoolProviderName(name, ownerUid);
      this.keyPool.syncProviderKeys(poolName, cfg, { isKeyless });
      const primaryKeyId = cfg.key ? computeKeyId(cfg.key) : undefined;
      const primaryHealth = primaryKeyId
        ? this.keyPool.getKeyHealth(poolName, primaryKeyId)
        : undefined;

      const configDiagnostic = detectProviderConfigIssue(name, {
        ...cfg,
        decryptionIssue,
      });

      const hasEncryptedBackup = (rawCfg.backupKeys || []).some((b) =>
        Boolean(b.key && isAnyEncryptedSecret(b.key))
      );
      const hasAnyStoredKey =
        Boolean(cfg.key) || Boolean(decryptionIssue && (rawCfg.key || hasEncryptedBackup));
      const isAuthPermError =
        (!vaultLocked && Boolean(decryptionIssue)) ||
        (!this.keyPool.hasHealthyKey(poolName, cfg, { isKeyless }) &&
          primaryHealth?.status === 'insufficient_permissions');
      const isInvalidKey =
        Boolean(this.usageTracker?.isProviderKeyInvalid(name, ownerUid)) ||
        (!this.keyPool.hasHealthyKey(poolName, cfg, { isKeyless }) &&
          primaryHealth?.status === 'invalid_key');
      const hasCooldown = Boolean(this.usageTracker?.getCooldown(name, cfg.model, ownerUid));
      const isTempUnavailable =
        !isInvalidKey &&
        !isAuthPermError &&
        !legacyPendingRecovery &&
        !vaultLocked &&
        (hasCooldown ||
          (Boolean(cfg.key) &&
            !this.keyPool.hasHealthyKey(poolName, cfg, { isKeyless }) &&
            (primaryHealth?.status === 'rate_limited' ||
              primaryHealth?.status === 'quota_exhausted' ||
              primaryHealth?.status === 'service_unavailable')));

      let credentialState: CredentialState = 'no_credentials';
      if (vaultLocked) {
        credentialState = 'zk_vault_locked';
      } else if (legacyPendingRecovery) {
        credentialState = 'legacy_pending_recovery';
      } else if (isAuthPermError) {
        credentialState = 'auth_error';
      } else if (isInvalidKey) {
        credentialState = 'invalid';
      } else if (isTempUnavailable) {
        credentialState = 'temporarily_unavailable';
      } else if (cfg.key || (cfg.backupKeys || []).some((b) => Boolean(b.key))) {
        credentialState = 'active';
      } else {
        credentialState = 'no_credentials';
      }

      items.push({
        name,
        type: cfg.type,
        url: cfg.url,
        model: cfg.model,
        hasKey: hasAnyStoredKey,
        keyPreview: isEnvBacked ? 'MINATO Cloud (Env)' : maskApiKey(cfg.key),
        keyFormat: isEnvBacked
          ? 'env'
          : vaultLocked
            ? keyFormat
            : decryptionIssue
              ? 'encrypted_unreadable'
              : keyFormat,
        ...(keyFormat !== 'empty' ? { rawKeyFormat: keyFormat } : {}),
        credentialState,
        ...(legacyPendingRecovery && !vaultLocked ? { legacyPendingRecovery: true } : {}),
        ...(decryptionIssue && !vaultLocked ? { decryptionError: true } : {}),
        ...(decryptionErrorCode ? { decryptionErrorCode } : {}),
        vaultLocked,
        ...(vaultRequiredKeyId ? { vaultRequiredKeyId } : {}),
        primaryKeyId,
        primaryKeyStatus: primaryHealth?.status || (cfg.key ? 'available' : undefined),
        backupKeys: isEnvBacked
          ? []
          : (cfg.backupKeys || []).map((b, idx) => {
              const bId = b.id || computeKeyId(b.key, `bkp-${idx}`);
              const bHealth = this.keyPool.getKeyHealth(poolName, bId);
              return {
                id: bId,
                label: b.label,
                keyPreview: maskApiKey(b.key),
                exhausted:
                  Boolean(b.exhausted) || bHealth?.status === 'quota_exhausted',
                enabled: b.enabled !== false,
                priority: b.priority ?? idx + 2,
                weight: b.weight ?? 1,
                status:
                  bHealth?.status ||
                  (b.enabled === false
                    ? 'disabled'
                    : b.exhausted
                      ? 'quota_exhausted'
                      : 'available'),
                recoverAt: bHealth?.recoverAt ?? null,
                requests: bHealth?.requests ?? 0,
                errors: bHealth?.errors ?? 0,
                avgLatencyMs: bHealth?.avgLatencyMs ?? 0,
                lastErrorMessage: bHealth?.lastErrorMessage,
              };
            }),
        enabled: cfg.enabled,
        priority: cfg.priority,
        source: isEnvBacked ? 'env' : 'session',
        tier: isLocal ? 'free' : preset?.tier || 'free',
        accessTier: isLocal ? 'free_keyless' : preset?.accessTier || 'free',
        capabilities: preset?.capabilities || ['chat', 'code'],
        configured: configDiagnostic === null && (!isLocal || !runtimeInfo.isRemoteCloud || bridgeConnected),
        incompleteConfig: Boolean(configDiagnostic?.incomplete),
        ...(configDiagnostic
          ? { configurationIssue: configDiagnostic.issue }
          : isLocal && ptypeResolved === 'lm_studio' && runtimeInfo.isRemoteCloud && !bridgeConnected
            ? { configurationIssue: buildCloudRunBridgeGuidance(name) }
            : {}),
        isLocal,
        runtimeEnvironment: runtimeInfo.mode,
        ...(localConnectionMode ? { localConnectionMode } : {}),
        ...(isLocal && ptypeResolved === 'lm_studio' ? { bridgeConnected } : {}),
      });
    }
    return items.sort(
      (a, b) => a.priority - b.priority || a.name.localeCompare(b.name)
    );
  }

  checkFreeModeCompliance(
    providerName: string,
    modelId: string,
    freeModeOnly: boolean,
    allowPaid = false,
    ownerUid?: string
  ): void {
    if (!freeModeOnly || allowPaid) return;
    const cfg = this.getRawStored(providerName, ownerUid);
    if (!isModelFreeModeAllowed(providerName, modelId, cfg)) {
      const preset = PROVIDER_PRESETS[providerName];
      if (preset?.tier === 'paid') {
        throw new Error(
          `Modo Gratis activo: "${providerName}" requiere saldo o suscripción de pago. Activa "Permitir de pago" o desactiva el Modo Gratis en Configuración/Proveedores para usarlo.`
        );
      }
      throw new Error(
        `Modo Gratis activo: el modelo "${modelId}" en "${providerName}" es de pago o requiere créditos. Elige un modelo gratuito o autoriza modelos de pago.`
      );
    }
  }

  listModelCatalog(freeModeOnly = true, ownerUid?: string): ModelCatalogEntry[] {
    const byKey = new Map<string, ModelCatalogEntry>();

    for (const entry of CURATED_CATALOG_MODELS) {
      const cfg = this.getRawStored(entry.providerName, ownerUid);
      const item: ModelCatalogEntry = {
        ...entry,
        freeModeAllowed: isModelFreeModeAllowed(entry.providerName, entry.id, cfg),
        source: 'preset',
      };
      byKey.set(`${item.providerName}::${item.id}`, item);
    }

    const userDiscMap = this.isScopedUser(ownerUid)
      ? this.userDiscoveredModels.get(this.normalizeOwnerUid(ownerUid))
      : undefined;

    for (const [providerName, cfg] of this.getEffectiveEntries(ownerUid)) {
      if (cfg.model) {
        const key = `${providerName}::${cfg.model}`;
        if (!byKey.has(key)) {
          byKey.set(key, inferModelMetadata(providerName, cfg.model, cfg, 'custom'));
        }
      }
      const discovered =
        userDiscMap?.get(providerName) || this.discoveredModels.get(providerName) || [];
      for (const modelId of discovered) {
        const key = `${providerName}::${modelId}`;
        if (!byKey.has(key)) {
          byKey.set(key, inferModelMetadata(providerName, modelId, cfg, 'discovered'));
        }
      }
    }

    const items = Array.from(byKey.values());
    return freeModeOnly ? items.filter((m) => m.freeModeAllowed) : items;
  }

  async discoverModelsForProvider(name: string, ownerUid?: string): Promise<string[]> {
    const cfg = this.get(name, ownerUid);
    if (!cfg) {
      throw new Error(`Proveedor "${name}" no encontrado.`);
    }
    const models = await this.listAvailableModels(name, {
      type: cfg.type,
      url: cfg.url,
      useStoredKey: true,
      ownerUid,
    });
    if (this.isScopedUser(ownerUid)) {
      this.getOrCreateUserDiscovered(this.normalizeOwnerUid(ownerUid)).set(name, models);
    } else {
      this.discoveredModels.set(name, models);
    }
    return models;
  }

  get(name: string, ownerUid?: string): ProviderConfig | undefined {
    const stored = this.getRawStored(name, ownerUid);
    return stored ? this.decryptConfig(stored, ownerUid) : undefined;
  }

  getRawStored(name: string, ownerUid?: string): ProviderConfig | undefined {
    if (this.isScopedUser(ownerUid)) {
      const uid = this.normalizeOwnerUid(ownerUid);
      const userOverride = this.userProviders.get(uid)?.get(name);
      if (userOverride) return userOverride;
      if (this.userDeletedDefaults.get(uid)?.has(name)) return undefined;
    }
    return this.providers.get(name);
  }

  private ensureMutableTargetForUser(name: string, ownerUid?: string): {
    targetMap: Map<string, ProviderConfig>;
    rawCfg?: ProviderConfig;
    poolName: string;
  } {
    if (!this.isScopedUser(ownerUid)) {
      return {
        targetMap: this.providers,
        rawCfg: this.providers.get(name),
        poolName: name,
      };
    }
    const uid = this.normalizeOwnerUid(ownerUid);
    const targetMap = this.getOrCreateUserMap(uid);
    let rawCfg = targetMap.get(name);
    if (!rawCfg && !this.userDeletedDefaults.get(uid)?.has(name)) {
      const base = this.providers.get(name);
      if (base) {
        rawCfg = {
          ...base,
          backupKeys: base.backupKeys ? base.backupKeys.map((b) => ({ ...b })) : undefined,
        };
        targetMap.set(name, rawCfg);
      }
    }
    return {
      targetMap,
      rawCfg,
      poolName: `${name}::u:${uid}`,
    };
  }

  upsert(
    name: string,
    input: {
      oldName?: string;
      type: ProviderType;
      url: string;
      model: string;
      key?: string;
      sealedKey?: string;
      preserveUnreadableSealedKey?: boolean;
      backupKeys?: BackupKeyEntry[];
      keepExistingKey?: boolean;
      enabled: boolean;
      priority: number;
    },
    ownerUid?: string
  ) {
    const cleanName = String(name || '').trim();
    const migratedUrl = migrateDeprecatedProviderUrl(input.url);
    const resolvedInputType = resolveProviderType(cleanName, {
      type: input.type,
      url: migratedUrl,
    });
    const localKind = resolveAuthorizedLocalKind(cleanName, resolvedInputType, migratedUrl);
    const cleanUrl = localKind
      ? validateLocalProviderUrl(migratedUrl, localKind)
      : validateEndpointUrl(migratedUrl);
    if (!localKind && isLocalLoopbackUrl(cleanUrl)) {
      throw new Error('Dirección loopback restringida para proveedores remotos.');
    }
    const cleanModel = String(input.model || '').trim();
    if (!cleanName || !cleanUrl || !cleanModel) {
      throw new Error('Nombre, endpoint y modelo son obligatorios.');
    }

    const oldName = input.oldName?.trim();
    const existingNew = this.getRawStored(cleanName, ownerUid);
    if (oldName && oldName !== cleanName && existingNew) {
      throw new Error('Ya existe un proveedor con ese nombre.');
    }
    if (
      !oldName &&
      existingNew &&
      !input.keepExistingKey &&
      input.key === undefined &&
      input.sealedKey === undefined
    ) {
      throw new Error('Ya existe un proveedor con ese nombre.');
    }

    const prevRaw = oldName
      ? this.getRawStored(oldName, ownerUid)
      : this.getRawStored(cleanName, ownerUid);
    const prevDiag = prevRaw
      ? this.decryptConfigWithDiagnostics(prevRaw, ownerUid)
      : undefined;
    const prev = prevDiag?.config;
    const domainChanged = Boolean(
      prev && normalizeProviderOrigin(cleanUrl) !== normalizeProviderOrigin(prev.url)
    );
    const rawSuppliedKey = sanitizeApiKey(input.key);
    if (rawSuppliedKey && isAnyEncryptedSecret(rawSuppliedKey)) {
      throw new Error(
        `Error de descifrado en ${cleanName}: la API Key recibida está cifrada y no debe enviarse en texto cifrado sin canal Vault.`
      );
    }

    const scoped = this.isScopedUser(ownerUid);
    const uid = this.normalizeOwnerUid(ownerUid);
    const scopedUid = scoped ? uid : undefined;

    let sanitizedInputKey = rawSuppliedKey;
    let unreadableSealedPrimary = '';
    const rawSealedKey = sanitizeApiKey(input.sealedKey);
    if (!sanitizedInputKey && rawSealedKey) {
      const unsealedRes = tryDecryptSecretForUser(rawSealedKey, scopedUid);
      if (!unsealedRes.ok) {
        const format = inspectEncryptedSecret(rawSealedKey);
        const vaultKeyId = unsealedRes.vaultLocked
          ? unsealedRes.keyId || this.extractEncV3KeyId(rawSealedKey) || 'locked'
          : undefined;
        const dedupKey = unsealedRes.vaultLocked
          ? `${uid}::vault_locked::${vaultKeyId}`
          : `${uid}::${cleanName}::sealed`;
        const reason =
          unsealedRes.error || 'Error descifrando sealedKey en el Vault.';
        const sentinel = unsealedRes.vaultLocked ? 'VAULT_LOCKED' : reason;
        if (this.lastRecordedDecryptIssue.get(dedupKey) !== sentinel) {
          this.lastRecordedDecryptIssue.set(dedupKey, sentinel);
          this.recordCredentialTelemetry({
            ownerUid: scopedUid,
            operation: 'credential_unseal',
            providerName: cleanName,
            modelId: cleanModel,
            status: 'failed',
            authStage: 'unseal_sealedKey',
            credentialFormat: format,
            decryptOutcome: unsealedRes.vaultLocked
              ? 'vault_locked'
              : unsealedRes.legacyPendingRecovery
                ? 'legacy_pending_recovery'
                : 'failed',
            authOutcome: 'blocked',
            rootCause: reason,
            originalError: unsealedRes.error,
            vaultKeyId: unsealedRes.vaultLocked && vaultKeyId !== 'locked' ? vaultKeyId : undefined,
          });
        }
        if (!input.preserveUnreadableSealedKey || !isAnyEncryptedSecret(rawSealedKey)) {
          throw new Error(
            unsealedRes.error ||
              `Error de descifrado en ${cleanName}: no se pudo abrir la credencial cifrada del usuario.`
          );
        }
        unreadableSealedPrimary = rawSealedKey;
      } else {
        sanitizedInputKey = sanitizeApiKey(unsealedRes.value);
      }
    }

    if (domainChanged && input.keepExistingKey && !sanitizedInputKey) {
      throw new Error(
        'El dominio del endpoint cambió. Por seguridad no se reutilizan API Keys entre dominios; ingresa nuevamente la API Key para el nuevo dominio.'
      );
    }

    const targetMap = scoped ? this.getOrCreateUserMap(uid) : this.providers;

    if (oldName && oldName !== cleanName) {
      if (scoped) {
        targetMap.delete(oldName);
        if (this.providers.has(oldName)) {
          this.getOrCreateUserDeleted(uid).add(oldName);
        }
      } else {
        this.providers.delete(oldName);
      }
    }
    if (scoped) {
      this.getOrCreateUserDeleted(uid).delete(cleanName);
    }

    const preserveUnreadableRawKey = Boolean(
      !domainChanged &&
        !sanitizedInputKey &&
        !unreadableSealedPrimary &&
        prevDiag?.primaryPreservedRaw &&
        (input.keepExistingKey || (input.key === undefined && input.sealedKey === undefined))
    );

    const nextKey = domainChanged
      ? sanitizedInputKey
      : input.keepExistingKey && !sanitizedInputKey
        ? sanitizeApiKey(prev?.key || '')
        : sanitizedInputKey;

    const rawBackups = domainChanged
      ? input.backupKeys
      : input.backupKeys !== undefined
        ? input.backupKeys
        : prev?.backupKeys;
    const nextBackupKeys = this.sanitizeBackupKeys(rawBackups, nextKey, ownerUid, {
      preserveUnreadable: Boolean(
        input.preserveUnreadableSealedKey || input.keepExistingKey
      ),
    });

    const prevKeyClean = sanitizeApiKey(prev?.key || '');
    const prevBackupDigest = (prev?.backupKeys || [])
      .map((b) => sanitizeApiKey(b.key))
      .filter(Boolean)
      .join('|');
    const nextBackupDigest = nextBackupKeys.map((b) => b.key).join('|');
    const credentialsChanged =
      !prev ||
      domainChanged ||
      nextKey !== prevKeyClean ||
      nextBackupDigest !== prevBackupDigest;

    const canSealNew = getCredentialSystemStatus().canSealNewCredentials;
    const preserveExistingReadableSealed = Boolean(
      !canSealNew &&
        !rawSuppliedKey &&
        rawSealedKey &&
        isAnyEncryptedSecret(rawSealedKey)
    );

    targetMap.set(cleanName, {
      type: input.type || 'auto',
      url: cleanUrl,
      model: cleanModel,
      key: unreadableSealedPrimary
        ? unreadableSealedPrimary
        : preserveUnreadableRawKey
          ? prevDiag!.primaryPreservedRaw!
          : preserveExistingReadableSealed
            ? rawSealedKey
            : nextKey
              ? this.sealForScope(nextKey, ownerUid)
              : '',
      backupKeys: this.encryptBackupKeys(nextBackupKeys, ownerUid),
      enabled: Boolean(input.enabled),
      priority: Math.max(1, Math.min(999, Number(input.priority) || 100)),
      compatible: true,
    });
    const poolName = this.resolvePoolProviderName(cleanName, ownerUid);
    this.usageTracker?.clearInvalidKey(cleanName, ownerUid);
    if (
      !input.keepExistingKey &&
      credentialsChanged &&
      (input.key !== undefined || input.sealedKey !== undefined || input.backupKeys !== undefined)
    ) {
      this.keyPool.resetProviderKeysHealth(poolName);
    }
    const decryptedDiag = this.decryptConfigWithDiagnostics(
      targetMap.get(cleanName)!,
      ownerUid
    );
    this.keyPool.syncProviderKeys(poolName, decryptedDiag.config, {
      isKeyless: this.isKeylessProvider(cleanName, decryptedDiag.config),
    });
  }

  rotateKey(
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
    ownerUid?: string
  ): { provider: string; keyPreview: string } {
    const { rawCfg, poolName } = this.ensureMutableTargetForUser(name, ownerUid);
    if (!rawCfg) {
      throw new Error(`Proveedor "${name}" no encontrado.`);
    }
    const cfg = this.decryptConfig(rawCfg, ownerUid);
    const backups = [...(cfg.backupKeys || [])];

    if (typeof options.deleteBackupIndex === 'number') {
      if (options.deleteBackupIndex >= 0 && options.deleteBackupIndex < backups.length) {
        backups.splice(options.deleteBackupIndex, 1);
      }
      rawCfg.backupKeys = this.encryptBackupKeys(backups, ownerUid);
      const updatedCfg = this.decryptConfig(rawCfg, ownerUid);
      this.keyPool.syncProviderKeys(poolName, updatedCfg, {
        isKeyless: this.isKeylessProvider(name, updatedCfg),
      });
      return { provider: name, keyPreview: maskApiKey(cfg.key) };
    }

    if (typeof options.reactivateBackupIndex === 'number') {
      const target = backups[options.reactivateBackupIndex];
      if (target) {
        target.exhausted = false;
      }
      rawCfg.backupKeys = this.encryptBackupKeys(backups, ownerUid);
      this.usageTracker?.clearInvalidKey(name, ownerUid);
      const updatedCfg = this.decryptConfig(rawCfg, ownerUid);
      this.keyPool.syncProviderKeys(poolName, updatedCfg, {
        isKeyless: this.isKeylessProvider(name, updatedCfg),
      });
      return { provider: name, keyPreview: maskApiKey(cfg.key) };
    }

    if (typeof options.backupIndex === 'number') {
      const idx = options.backupIndex;
      const chosen = backups[idx];
      if (!chosen) {
        throw new Error('La clave de respaldo seleccionada no existe.');
      }
      backups.splice(idx, 1);
      const oldKey = sanitizeApiKey(cfg.key);
      if (oldKey && options.archiveOldKey !== false) {
        if (1 + backups.length >= 100) {
          throw new Error(
            `Límite máximo alcanzado: "${name}" ya tiene 100 claves en el pool. Elimina una clave de respaldo o desactiva "Archivar clave anterior" antes de rotar.`
          );
        }
        backups.unshift({
          label: options.markOldExhausted ? 'Anterior (agotada)' : 'Anterior',
          key: oldKey,
          exhausted: Boolean(options.markOldExhausted),
        });
      }
      const nextActiveKey = sanitizeApiKey(chosen.key);
      const nextBackups = this.sanitizeBackupKeys(backups, nextActiveKey, ownerUid);
      rawCfg.key = nextActiveKey ? this.sealForScope(nextActiveKey, ownerUid) : '';
      rawCfg.backupKeys = this.encryptBackupKeys(nextBackups, ownerUid);
      rawCfg.enabled = true;
      this.usageTracker?.clearInvalidKey(name, ownerUid);
      const updatedCfg = this.decryptConfig(rawCfg, ownerUid);
      this.keyPool.syncProviderKeys(poolName, updatedCfg, {
        isKeyless: this.isKeylessProvider(name, updatedCfg),
      });
      return { provider: name, keyPreview: maskApiKey(nextActiveKey) };
    }

    const cleanNewKey = sanitizeApiKey(options.newKey);
    if (!cleanNewKey || isAnyEncryptedSecret(cleanNewKey)) {
      throw new Error('Ingresa una nueva API Key válida.');
    }
    const oldKey = sanitizeApiKey(cfg.key);
    if (oldKey && oldKey !== cleanNewKey && options.archiveOldKey !== false) {
      if (1 + backups.length >= 100) {
        throw new Error(
          `Límite máximo alcanzado: "${name}" ya tiene 100 claves en el pool. Elimina una clave de respaldo o desactiva "Archivar clave anterior" antes de rotar.`
        );
      }
      backups.unshift({
        label:
          options.label?.trim() ||
          (options.markOldExhausted ? 'Anterior (agotada)' : 'Respaldo'),
        key: oldKey,
        exhausted: Boolean(options.markOldExhausted),
      });
    }
    const nextBackups = this.sanitizeBackupKeys(backups, cleanNewKey, ownerUid);
    rawCfg.key = this.sealForScope(cleanNewKey, ownerUid);
    rawCfg.backupKeys = this.encryptBackupKeys(nextBackups, ownerUid);
    rawCfg.enabled = true;
    this.usageTracker?.clearInvalidKey(name, ownerUid);
    const updatedCfg = this.decryptConfig(rawCfg, ownerUid);
    this.keyPool.syncProviderKeys(poolName, updatedCfg, {
      isKeyless: this.isKeylessProvider(name, updatedCfg),
    });
    return { provider: name, keyPreview: maskApiKey(cleanNewKey) };
  }

  delete(name: string, ownerUid?: string): boolean {
    if (this.isScopedUser(ownerUid)) {
      const uid = this.normalizeOwnerUid(ownerUid);
      const hadOverride = this.userProviders.get(uid)?.delete(name) ?? false;
      const hadDefault =
        this.providers.has(name) && !this.userDeletedDefaults.get(uid)?.has(name);
      if (hadDefault) {
        this.getOrCreateUserDeleted(uid).add(name);
      }
      return hadOverride || hadDefault;
    }
    return this.providers.delete(name);
  }

  addProviderKeys(
    name: string,
    keys: Array<{
      label?: string;
      key: string;
      enabled?: boolean;
      priority?: number;
      weight?: number;
    }>,
    ownerUid?: string
  ): PublicProviderConfig {
    const { rawCfg, poolName } = this.ensureMutableTargetForUser(name, ownerUid);
    if (!rawCfg) {
      throw new Error(`Proveedor "${name}" no encontrado.`);
    }
    const cfg = this.decryptConfig(rawCfg, ownerUid);
    let primaryKey = sanitizeApiKey(cfg.key);
    const backups = [...(cfg.backupKeys || [])];

    const currentTotal = (primaryKey ? 1 : 0) + backups.length;
    const seenKeys = new Set<string>();
    if (primaryKey) seenKeys.add(primaryKey);
    for (const b of backups) {
      const k = sanitizeApiKey(b.key);
      if (k) seenKeys.add(k);
    }

    const pendingToAdd: Array<{
      cleanK: string;
      label?: string;
      enabled?: boolean;
      priority?: number;
      weight?: number;
    }> = [];
    for (const item of keys) {
      const cleanK = sanitizeApiKey(item.key);
      if (!cleanK || seenKeys.has(cleanK)) continue;
      seenKeys.add(cleanK);
      pendingToAdd.push({
        cleanK,
        label: item.label,
        enabled: item.enabled,
        priority: item.priority,
        weight: item.weight,
      });
    }

    if (currentTotal + pendingToAdd.length > 100) {
      const remaining = Math.max(0, 100 - currentTotal);
      throw new Error(
        `Límite máximo de 100 claves por proveedor excedido en "${name}" (actual: ${currentTotal}, nuevas: ${pendingToAdd.length}, espacios disponibles: ${remaining}). No se modificaron las claves existentes.`
      );
    }

    for (const item of pendingToAdd) {
      const cleanK = item.cleanK;
      if (!primaryKey) {
        primaryKey = cleanK;
        this.keyPool.recordEvent({
          type: 'key_added',
          providerName: poolName,
          ownerUid,
          keyId: computeKeyId(cleanK),
          keyLabel: item.label?.trim() || 'Principal',
          keyPreview: maskApiKey(cleanK),
          message: `Clave principal agregada en ${name} (${maskApiKey(cleanK)}).`,
        });
        continue;
      }
      const keyId = computeKeyId(cleanK);
      const label = item.label?.trim().slice(0, 60) || `Key ${backups.length + 2}`;
      backups.push({
        id: keyId,
        label,
        key: cleanK,
        exhausted: false,
        enabled: item.enabled !== false,
        priority: item.priority ?? backups.length + 2,
        weight: item.weight ?? 1,
      });
      this.keyPool.recordEvent({
        type: 'key_added',
        providerName: poolName,
        ownerUid,
        keyId,
        keyLabel: label,
        keyPreview: maskApiKey(cleanK),
        message: `Clave "${label}" (${maskApiKey(cleanK)}) agregada al pool de ${name}.`,
      });
    }

    const sanitizedBackups = this.sanitizeBackupKeys(backups, primaryKey, ownerUid);
    rawCfg.key = primaryKey ? this.sealForScope(primaryKey, ownerUid) : '';
    rawCfg.backupKeys = this.encryptBackupKeys(sanitizedBackups, ownerUid);
    this.usageTracker?.clearInvalidKey(name, ownerUid);
    this.keyPool.syncProviderKeys(poolName, { ...cfg, key: primaryKey, backupKeys: sanitizedBackups }, {
      isKeyless: this.isKeylessProvider(name, { ...cfg, key: primaryKey }),
    });
    return this.listPublic(ownerUid).find((p) => p.name === name)!;
  }

  updateProviderKey(
    name: string,
    keyId: string,
    patch: {
      label?: string;
      key?: string;
      enabled?: boolean;
      exhausted?: boolean;
      priority?: number;
      weight?: number;
      reactivate?: boolean;
    },
    ownerUid?: string
  ): PublicProviderConfig {
    const { rawCfg, poolName } = this.ensureMutableTargetForUser(name, ownerUid);
    if (!rawCfg) {
      throw new Error(`Proveedor "${name}" no encontrado.`);
    }
    const cfg = this.decryptConfig(rawCfg, ownerUid);
    const primaryId = cfg.key ? computeKeyId(cfg.key) : '';
    const backups = [...(cfg.backupKeys || [])];

    if (primaryId && keyId === primaryId) {
      let nextPrimary = cfg.key;
      if (patch.key !== undefined) {
        const clean = sanitizeApiKey(patch.key);
        if (!clean || isAnyEncryptedSecret(clean)) {
          throw new Error('La API Key no puede quedar vacía ni cifrada al editarla.');
        }
        if (backups.some((b) => sanitizeApiKey(b.key) === clean)) {
          throw new Error('Esa API Key ya existe en el pool de respaldo de este proveedor.');
        }
        nextPrimary = clean;
      }
      rawCfg.key = nextPrimary ? this.sealForScope(nextPrimary, ownerUid) : '';
      if (patch.reactivate || patch.exhausted === false) {
        this.keyPool.markKeyRecoveredManually(poolName, keyId);
        this.usageTracker?.clearInvalidKey(name, ownerUid);
      }
      const updatedCfg = this.decryptConfig(rawCfg, ownerUid);
      this.keyPool.syncProviderKeys(poolName, updatedCfg, {
        isKeyless: this.isKeylessProvider(name, updatedCfg),
      });
      this.keyPool.recordEvent({
        type: 'key_updated',
        providerName: poolName,
        ownerUid,
        keyId: computeKeyId(nextPrimary),
        keyLabel: 'Principal',
        keyPreview: maskApiKey(nextPrimary),
        message: `Clave principal de ${name} actualizada (${maskApiKey(nextPrimary)}).`,
      });
      return this.listPublic(ownerUid).find((p) => p.name === name)!;
    }

    const idx = backups.findIndex(
      (b, i) => (b.id || computeKeyId(b.key, `bkp-${i}`)) === keyId
    );
    if (idx < 0) {
      throw new Error(`Clave "${keyId}" no encontrada en "${name}".`);
    }
    const existing = backups[idx];
    const nextKey =
      patch.key !== undefined ? sanitizeApiKey(patch.key) : sanitizeApiKey(existing.key);
    if (!nextKey || isAnyEncryptedSecret(nextKey)) {
      throw new Error('La API Key ingresada es inválida.');
    }
    const primaryClean = sanitizeApiKey(cfg.key);
    if (
      patch.key !== undefined &&
      (nextKey === primaryClean ||
        backups.some((b, i) => i !== idx && sanitizeApiKey(b.key) === nextKey))
    ) {
      throw new Error('Esa API Key ya está registrada en el pool de este proveedor.');
    }
    const nextId = computeKeyId(nextKey);
    const updatedLabel =
      patch.label !== undefined ? patch.label.trim().slice(0, 60) : existing.label;
    backups[idx] = {
      ...existing,
      id: nextId,
      label: updatedLabel,
      key: nextKey,
      enabled: patch.enabled !== undefined ? patch.enabled : existing.enabled !== false,
      exhausted:
        patch.reactivate || patch.exhausted === false
          ? false
          : patch.exhausted !== undefined
            ? patch.exhausted
            : Boolean(existing.exhausted),
      priority:
        patch.priority !== undefined
          ? Math.max(1, Math.min(999, Number(patch.priority)))
          : existing.priority,
      weight:
        patch.weight !== undefined
          ? Math.max(1, Math.min(100, Number(patch.weight)))
          : existing.weight,
    };

    const nextBackups = this.sanitizeBackupKeys(backups, cfg.key, ownerUid);
    rawCfg.backupKeys = this.encryptBackupKeys(nextBackups, ownerUid);
    if (patch.reactivate || patch.exhausted === false) {
      this.keyPool.markKeyRecoveredManually(poolName, nextId);
      this.usageTracker?.clearInvalidKey(name, ownerUid);
    }
    this.keyPool.syncProviderKeys(poolName, { ...cfg, backupKeys: nextBackups }, {
      isKeyless: this.isKeylessProvider(name, cfg),
    });
    this.keyPool.recordEvent({
      type: 'key_updated',
      providerName: poolName,
      ownerUid,
      keyId: nextId,
      keyLabel: updatedLabel,
      keyPreview: maskApiKey(nextKey),
      message: `Clave "${updatedLabel}" (${maskApiKey(nextKey)}) actualizada en ${name}.`,
    });
    return this.listPublic(ownerUid).find((p) => p.name === name)!;
  }

  deleteProviderKey(name: string, keyId: string, ownerUid?: string): PublicProviderConfig {
    const { rawCfg, poolName } = this.ensureMutableTargetForUser(name, ownerUid);
    if (!rawCfg) {
      throw new Error(`Proveedor "${name}" no encontrado.`);
    }
    const cfg = this.decryptConfig(rawCfg, ownerUid);
    const primaryId = cfg.key ? computeKeyId(cfg.key) : '';
    const backups = [...(cfg.backupKeys || [])];

    if (primaryId && keyId === primaryId) {
      const removedPreview = maskApiKey(cfg.key);
      const promoted = backups.shift();
      rawCfg.key = promoted ? this.sealForScope(sanitizeApiKey(promoted.key), ownerUid) : '';
      rawCfg.backupKeys = this.encryptBackupKeys(backups, ownerUid);
      const updatedCfg = this.decryptConfig(rawCfg, ownerUid);
      this.keyPool.syncProviderKeys(poolName, updatedCfg, {
        isKeyless: this.isKeylessProvider(name, updatedCfg),
      });
      this.keyPool.recordEvent({
        type: 'key_deleted',
        providerName: poolName,
        ownerUid,
        keyId,
        keyLabel: 'Principal',
        keyPreview: removedPreview,
        message: `Clave principal (${removedPreview}) eliminada de ${name}${promoted ? `; promovida ${promoted.label}` : ''}.`,
      });
      return this.listPublic(ownerUid).find((p) => p.name === name)!;
    }

    const idx = backups.findIndex(
      (b, i) => (b.id || computeKeyId(b.key, `bkp-${i}`)) === keyId
    );
    if (idx < 0) {
      throw new Error(`Clave "${keyId}" no encontrada en "${name}".`);
    }
    const [removed] = backups.splice(idx, 1);
    rawCfg.backupKeys = this.encryptBackupKeys(backups, ownerUid);
    const updatedCfg = this.decryptConfig(rawCfg, ownerUid);
    this.keyPool.syncProviderKeys(poolName, updatedCfg, {
      isKeyless: this.isKeylessProvider(name, updatedCfg),
    });
    this.keyPool.recordEvent({
      type: 'key_deleted',
      providerName: poolName,
      ownerUid,
      keyId,
      keyLabel: removed.label,
      keyPreview: maskApiKey(removed.key),
      message: `Clave "${removed.label}" (${maskApiKey(removed.key)}) eliminada de ${name}.`,
    });
    return this.listPublic(ownerUid).find((p) => p.name === name)!;
  }

  async testProviderKey(
    name: string,
    keyId: string,
    ownerUid?: string
  ): Promise<{
    ok: boolean;
    latencyMs: number;
    keyId: string;
    status: KeyStatus;
    message: string;
    resolvedModel?: string;
  }> {
    const rawCfg = this.getRawStored(name, ownerUid);
    const cfg = this.get(name, ownerUid);
    if (!cfg) {
      throw new Error(`Proveedor "${name}" no encontrado.`);
    }
    const credFormat: CredentialFormat | 'empty' = rawCfg?.key
      ? inspectEncryptedSecret(rawCfg.key)
      : 'empty';
    const poolName = this.resolvePoolProviderName(name, ownerUid);
    const candidates = this.keyPool.syncProviderKeys(poolName, cfg, {
      isKeyless: this.isKeylessProvider(name, cfg),
    });
    const target = candidates.find((c) => c.keyId === keyId);
    if (!target) {
      throw new Error(`Clave "${keyId}" no encontrada en "${name}".`);
    }
    const startedAt = Date.now();
    const modelRef = { model: cfg.model };
    try {
      const response = await callProviderChat(
        name,
        { ...cfg, key: target.key },
        [{ role: 'user', content: 'Responde solamente: OK' }],
        undefined,
        modelRef,
        false,
        undefined,
        undefined,
        false,
        { localBridge: this.localBridge, ownerUid }
      );
      const latencyMs = Date.now() - startedAt;
      this.keyPool.markKeyTestOutcome(poolName, keyId, true, latencyMs);
      this.usageTracker?.clearInvalidKey(name, ownerUid);
      this.recordCredentialTelemetry({
        ownerUid,
        operation: 'test_provider_key',
        providerName: name,
        modelId: modelRef.model,
        status: 'success',
        authStage: 'provider_key_probe',
        credentialFormat: credFormat,
        decryptOutcome: 'ok',
        authOutcome: 'ok',
        httpStatus: 200,
        latencyMs,
      });
      return {
        ok: true,
        latencyMs,
        keyId,
        status: this.keyPool.getKeyHealth(poolName, keyId)?.status || 'available',
        resolvedModel: modelRef.model,
        message: `Clave ${target.label} (${maskApiKey(target.key)}) operativa en ${latencyMs}ms: ${response.slice(0, 120)}`,
      };
    } catch (err: unknown) {
      const latencyMs = Date.now() - startedAt;
      const httpErr = err instanceof HttpProviderError ? err : null;
      const classified = this.keyPool.markKeyTestOutcome(poolName, keyId, false, latencyMs, err);
      const status = this.keyPool.getKeyHealth(poolName, keyId)?.status || 'invalid_key';
      const errMsg = err instanceof Error ? err.message : String(err);
      this.recordCredentialTelemetry({
        ownerUid,
        operation: 'test_provider_key',
        providerName: name,
        modelId: modelRef.model,
        status: 'failed',
        authStage: 'provider_key_probe',
        credentialFormat: credFormat,
        decryptOutcome: 'ok',
        authOutcome: 'failed',
        httpStatus: httpErr?.status,
        rootCause: classified?.reason || errMsg,
        originalError: errMsg,
        finalError: classified?.reason || errMsg,
        category: classified?.category || 'invalid_key',
        latencyMs,
      });
      return {
        ok: false,
        latencyMs,
        keyId,
        status,
        message: classified?.reason || errMsg,
      };
    }
  }

  acquireKeyForProvider(name: string, ownerUid?: string): {
    key: string;
    keyId: string;
    release: (
      ok: boolean,
      latencyMs: number,
      error?: unknown,
      httpStatus?: number,
      headers?: Headers | Record<string, string> | null
    ) => void;
  } {
    const cfg = this.get(name, ownerUid);
    if (!cfg) {
      return {
        key: '',
        keyId: 'key-missing',
        release: () => {},
      };
    }
    const poolName = this.resolvePoolProviderName(name, ownerUid);
    const isKeyless = this.isKeylessProvider(name, cfg);
    const lease = this.keyPool.selectAndAcquireKey(poolName, cfg, { isKeyless });
    if (!lease) {
      return {
        key: sanitizeApiKey(cfg.key),
        keyId: computeKeyId(cfg.key || '', `${name}-fallback`),
        release: () => {},
      };
    }
    return {
      key: lease.candidate.key,
      keyId: lease.keyId,
      release: (ok, latencyMs, error, httpStatus, headers) => {
        this.keyPool.releaseLease(poolName, lease.keyId, {
          ok,
          latencyMs,
          error,
          httpStatus,
          headers,
        });
      },
    };
  }

  getResilienceOverview(ownerUid?: string): ResilienceOverviewSnapshot {
    const list: Array<{ name: string; cfg: ProviderConfig; isKeyless?: boolean }> = [];
    for (const [name, rawCfg] of this.getEffectiveEntries(ownerUid)) {
      const cfg = this.decryptConfig(rawCfg, ownerUid);
      const poolName = this.resolvePoolProviderName(name, ownerUid);
      list.push({
        name: poolName,
        cfg,
        isKeyless: this.isKeylessProvider(name, cfg),
      });
    }
    const snapshot = this.keyPool.buildOverviewSnapshot(list, ownerUid);
    if (!this.isScopedUser(ownerUid)) {
      return snapshot;
    }
    const uid = this.normalizeOwnerUid(ownerUid);
    const userSuffix = `::u:${uid}`;
    const userOverriddenBaseNames = new Set(
      list
        .filter((item) => item.name.endsWith(userSuffix))
        .map((item) => item.name.slice(0, -userSuffix.length))
    );
    const providers = snapshot.providers
      .filter((p) => {
        if (!p.providerName.includes('::u:')) {
          return !userOverriddenBaseNames.has(p.providerName);
        }
        return p.providerName.endsWith(userSuffix);
      })
      .map((p) =>
        p.providerName.endsWith(userSuffix)
          ? { ...p, providerName: p.providerName.slice(0, -userSuffix.length) }
          : p
      );
    const events = snapshot.events
      .filter(
        (ev) =>
          (!ev.ownerUid || ev.ownerUid === uid) &&
          (!ev.providerName.includes('::u:') ||
            ev.providerName.endsWith(userSuffix))
      )
      .map((ev) =>
        ev.providerName.endsWith(userSuffix)
          ? { ...ev, providerName: ev.providerName.slice(0, -userSuffix.length) }
          : ev
      );
    return {
      ...snapshot,
      providers,
      events,
    };
  }

  updateResilienceBudget(patch: Partial<ResilienceBudgetConfig>): ResilienceBudgetConfig {
    return this.keyPool.updateBudget(patch);
  }

  availableProviders(ownerUid?: string): string[] {
    const runtimeInfo = detectRuntimeEnvironment();
    const list: Array<[string, ProviderConfig]> = [];
    for (const [name, rawCfg] of this.getEffectiveEntries(ownerUid)) {
      const { config: cfg, decryptionIssue } = this.decryptConfigWithDiagnostics(rawCfg, ownerUid);
      if (!cfg.enabled) continue;
      if (detectProviderConfigIssue(name, { ...cfg, decryptionIssue }) !== null) continue;
      const ptypeResolved = resolveProviderType(name, cfg);
      if (
        runtimeInfo.isRemoteCloud &&
        ptypeResolved === 'lm_studio' &&
        !this.localBridge?.isConnectedForUser(ownerUid || 'local')
      ) {
        continue;
      }
      list.push([name, cfg]);
    }
    list.sort((a, b) => (a[1].priority ?? 100) - (b[1].priority ?? 100));
    return list.map(([n]) => n);
  }

  async listAvailableModels(
    name: string,
    config: {
      type: ProviderType;
      url: string;
      key?: string;
      useStoredKey?: boolean;
      ownerUid?: string;
    }
  ): Promise<string[]> {
    const preliminaryUrl = validateEndpointUrl(migrateDeprecatedProviderUrl(config.url));
    assertProviderEndpointActive(preliminaryUrl);
    const stored = this.get(name, config.ownerUid);
    const sanitizedInputKey = sanitizeApiKey(config.key);
    if (
      config.useStoredKey &&
      !sanitizedInputKey &&
      stored &&
      normalizeProviderOrigin(preliminaryUrl) !== normalizeProviderOrigin(stored.url)
    ) {
      throw new Error(
        'El dominio del endpoint cambió. Ingresa una nueva API Key para consultar modelos en este dominio.'
      );
    }
    const resolvedKey =
      sanitizedInputKey ||
      (config.useStoredKey ? sanitizeApiKey(stored?.key || '') : '');
    const ptype = resolveProviderType(name || 'custom', {
      type: config.type,
      url: preliminaryUrl,
    });
    const allowLocalLoopback = canProviderUseLoopback(name || 'custom', ptype, preliminaryUrl);
    const localKind = resolveAuthorizedLocalKind(name || 'custom', ptype, preliminaryUrl);
    if (localKind) {
      validateLocalProviderUrl(preliminaryUrl, localKind);
    }
    // Cloud Run / remote runtime model discovery for LM Studio via authenticated local bridge
    const runtimeEnv = detectRuntimeEnvironment();
    if (ptype === 'lm_studio' && runtimeEnv.isRemoteCloud) {
      const uid = config.ownerUid || 'local';
      if (this.localBridge?.isConnectedForUser(uid)) {
        return await this.localBridge.requestModels(uid, resolvedKey || undefined, 20_000);
      }
      throw new Error(buildCloudRunBridgeGuidance(name || 'LM Studio'));
    }
    const validatedUrl = await assertSafeOutboundUrl(
      ptype === 'lm_studio' ? normalizeLmStudioEndpoint(preliminaryUrl, 'models') : preliminaryUrl,
      allowLocalLoopback
    );
    if (resolvedKey && isAnyEncryptedSecret(resolvedKey)) {
      throw new Error(
        `Error de descifrado en ${name || 'el proveedor'}: la credencial permanece cifrada y no puede enviarse.`
      );
    }
    if (
      ptype !== 'ollama' &&
      ptype !== 'lm_studio' &&
      !isLocalLoopbackUrl(validatedUrl) &&
      !isKeyOptionalRemoteUrl(validatedUrl) &&
      !resolvedKey
    ) {
      throw new Error('Completa la API Key para consultar los modelos disponibles.');
    }

    const cleanUrl = validatedUrl.trim().replace(/\/+$/, '');
    if (ptype === 'gemini') {
      const modelsUrl = `${cleanUrl}/models`;
      const res = await fetchWithTimeout(
        modelsUrl,
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'x-goog-api-key': resolvedKey,
          },
        },
        20_000
      );
      if (!res.ok) {
        const detail = (await res.text()).slice(0, 400);
        if (res.status === 401 || res.status === 403) {
          throw new Error(formatAuthError(res.status, detail, name, validatedUrl));
        }
        throw new Error(
          formatGenericProviderHttpError(res.status, detail, modelsUrl, name || 'Gemini')
        );
      }
      const json = await readUpstreamJson<{
        models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
      }>(res, name || 'Gemini');
      const excludedPatterns = [
        'embedding',
        'aqa',
        'imagen',
        'veo',
        'lyria',
        '-tts',
        'transcribe',
        '-live',
        'genie',
        'decision',
        'robotics',
        'computer-use',
        'deep-research',
        'antigravity',
        'omni',
        '-image',
        'nano-banana',
        'gemini-1.',
        'gemini-2.0-',
        'gemini-2.5-flash',
        'gemini-2.5-pro',
        'gemini-4-argon',
      ];
      const rankGeminiModel = (id: string): number => {
        const lower = id.toLowerCase();
        if (lower === 'gemini-3.5-flash-lite') return 0;
        if (lower === 'gemini-4-hydrogen') return 1;
        if (lower.includes('flash-lite')) return 2;
        if (lower.includes('flash') && !lower.includes('pro')) return 3;
        if (lower.startsWith('gemini-3.5-')) return 4;
        if (lower.includes('-pro') || lower.includes('neon') || lower.includes('carbon') || lower.includes('argon')) return 18;
        if (lower.startsWith('gemini-')) return 8;
        return 20;
      };
      return (json.models || [])
        .filter(
          (m) =>
            Array.isArray(m.supportedGenerationMethods) &&
            m.supportedGenerationMethods.includes('generateContent')
        )
        .map((m) => String(m.name || '').replace(/^models\//, ''))
        .filter((id) => {
          if (!id) return false;
          const lower = id.toLowerCase();
          return !excludedPatterns.some((pat) => lower.includes(pat));
        })
        .sort(
          (a, b) => rankGeminiModel(a) - rankGeminiModel(b) || a.localeCompare(b)
        );
    }

    if (ptype === 'ollama') {
      const tagsUrl = cleanUrl.replace(/\/api\/chat$/, '/api/tags');
      const res = await fetchWithTimeout(
        tagsUrl,
        { method: 'GET', headers: { Accept: 'application/json' } },
        15_000,
        undefined,
        allowLocalLoopback
      );
      if (!res.ok) {
        const detail = (await res.text()).slice(0, 400);
        throw new Error(
          formatGenericProviderHttpError(res.status, detail, tagsUrl, 'Ollama')
        );
      }
      const json = await readUpstreamJson<{ models?: Array<{ name?: string }> }>(
        res,
        'Ollama'
      );
      return (json.models || [])
        .map((m) => String(m.name || ''))
        .filter(Boolean)
        .sort();
    }

    if (ptype === 'anthropic') {
      const modelsUrl = cleanUrl.replace(/\/messages$/, '/models');
      const res = await fetchWithTimeout(
        modelsUrl,
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'x-api-key': resolvedKey,
            'anthropic-version': '2023-06-01',
          },
        },
        20_000
      );
      if (!res.ok) {
        const detail = (await res.text()).slice(0, 400);
        if (res.status === 401 || res.status === 403) {
          throw new Error(formatAuthError(res.status, detail, name, validatedUrl));
        }
        throw new Error(
          formatGenericProviderHttpError(res.status, detail, modelsUrl, name || 'Anthropic')
        );
      }
      const json = await readUpstreamJson<{ data?: Array<{ id?: string }> }>(
        res,
        name || 'Anthropic'
      );
      const rankAnthropicModel = (id: string): number => {
        const l = id.toLowerCase();
        if (l === 'claude-sonnet-5-5') return 0;
        if (l === 'claude-haiku-5-5') return 1;
        if (l === 'claude-opus-5-5') return 2;
        if (l === 'claude-fable-5-2') return 3;
        if (l.includes('-5-5') || l.includes('-5-2')) return 4;
        if (l.includes('sonnet')) return 6;
        return 10;
      };
      return (json.data || [])
        .map((m) => String(m.id || ''))
        .filter(Boolean)
        .sort(
          (a, b) =>
            rankAnthropicModel(a) - rankAnthropicModel(b) || a.localeCompare(b)
        );
    }

    // openai_compatible
    const lowerUrl = cleanUrl.toLowerCase();
    const modelsUrl = resolveOpenAICompatibleModelsUrl(cleanUrl);
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (resolvedKey) {
      headers.Authorization = `Bearer ${resolvedKey}`;
    } else if (!isLocalLoopbackUrl(validatedUrl) && !isKeyOptionalRemoteUrl(validatedUrl)) {
      throw new Error(`Configuración incompleta: ${name || 'el proveedor'} requiere cabecera Authorization Bearer.`);
    }
    const res = await fetchWithTimeout(
      modelsUrl,
      { method: 'GET', headers },
      20_000,
      undefined,
      allowLocalLoopback
    );
    if (!res.ok) {
      if (lowerUrl.includes('pollinations.ai') && !resolvedKey) {
        return ['openai-fast', 'openai'];
      }
      const detail = (await res.text()).slice(0, 400);
      if (res.status === 401 || res.status === 403) {
        throw new Error(formatAuthError(res.status, detail, name, validatedUrl));
      }
      throw new Error(
        formatGenericProviderHttpError(res.status, detail, modelsUrl, name)
      );
    }
    const json = await readUpstreamJson<{
      data?: Array<{ id?: string; output_modalities?: string[]; paid_only?: boolean }>;
    }>(res, name || 'Proveedor');
    const nonChatPatterns = [
      'whisper',
      'orpheus',
      'playai',
      '-tts',
      'tts-',
      '-ocr',
      'ocr-',
      'voxtral',
      '-realtime',
      'realtime-',
      'embedding',
      'embed-',
      '-embed',
      'moderation',
      'llama-guard',
      'prompt-guard',
      'safeguard',
      'dall-e',
      'sora',
      'transcribe',
      'rerank',
      'parse-',
      '-parse',
    ];
    const rankOpenAICompatModel = (id: string): number => {
      const l = id.toLowerCase();
      if (lowerUrl.includes('groq.com')) {
        if (l === 'openai/gpt-oss-120b') return 0;
        if (l === 'openai/gpt-oss-20b') return 1;
        if (l.startsWith('qwen/')) return 2;
        if (l.startsWith('meta-llama/llama-4-')) return 3;
        if (l === 'llama-3.1-8b-instant') return 4;
        if (l.startsWith('moonshotai/')) return 5;
        if (l.startsWith('groq/compound')) return 6;
        return 10;
      }
      if (lowerUrl.includes('openrouter.ai')) {
        if (l === 'openrouter/free') return 0;
        if (l.endsWith(':free')) return 1;
        return 10;
      }
      if (lowerUrl.includes('openai.com')) {
        if (l === 'gpt-6.2-sol') return 0;
        if (l === 'gpt-6-luna') return 1;
        if (l === 'gpt-6.3-astra') return 2;
        if (l === 'gpt-6.1-terra') return 3;
        if (l.startsWith('gpt-6')) return 4;
        if (l.startsWith('gpt-5')) return 6;
        return 10;
      }
      if (lowerUrl.includes('mistral.ai')) {
        if (l === 'mistral-small-latest') return 0;
        if (l === 'mistral-medium-latest') return 1;
        if (l === 'mistral-large-latest') return 2;
        if (l.startsWith('devstral')) return 3;
        if (l.startsWith('mistral-')) return 4;
        if (l.startsWith('codestral')) return 5;
        return 10;
      }
      if (lowerUrl.includes('nvidia.com')) {
        if (l === 'nvidia/llama-3.1-nemotron-70b-instruct') return 0;
        if (l.startsWith('nvidia/nemotron')) return 1;
        if (l.startsWith('qwen/')) return 2;
        if (l.startsWith('deepseek-ai/')) return 3;
        if (l.includes('coder')) return 4;
        if (l === 'meta/llama-3.3-70b-instruct') return 99;
        return 10;
      }
      if (lowerUrl.includes('cohere.ai')) {
        if (l === 'command-a-03-2025') return 0;
        if (l.startsWith('command-a-')) return 1;
        if (l === 'command-r-08-2024') return 2;
        if (l === 'command-r-plus-08-2024') return 3;
        return 10;
      }
      if (lowerUrl.includes('sambanova.ai')) {
        if (l === 'glm-5.3') return 0;
        if (l === 'gpt-oss-120b') return 1;
        if (l === 'gemma-4-31b-it') return 2;
        if (l === 'minimax-m3.1-flash') return 3;
        return 10;
      }
      if (lowerUrl.includes('siliconflow.')) {
        if (l === 'qwen/qwen3-8b') return 0;
        if (l === 'qwen/qwen2.5-7b-instruct') return 1;
        if (l.startsWith('deepseek-ai/deepseek-r1-distill')) return 2;
        if (l.startsWith('qwen/')) return 3;
        return 10;
      }
      if (lowerUrl.includes('scaleway.ai')) {
        if (l === 'llama-3.3-70b-instruct') return 0;
        if (l.startsWith('qwen3')) return 1;
        if (l.startsWith('gemma-4')) return 2;
        if (l.startsWith('mistral-small')) return 3;
        if (l.includes('deepseek')) return 4;
        return 10;
      }
      if (lowerUrl.includes('pollinations.ai')) {
        if (l === 'openai') return 0;
        if (l === 'openai-fast') return 1;
        if (l === 'openai/gpt-5.4-nano') return 2;
        if (l === 'openai/gpt-6-luna') return 3;
        if (l === 'mistral') return 4;
        if (l.includes('qwen') || l.includes('deepseek')) return 5;
        return 10;
      }
      if (lowerUrl.includes('deepseek.com')) {
        if (l === 'deepseek-flash') return 0;
        if (l === 'deepseek-v4-pro') return 1;
        return 10;
      }
      if (lowerUrl.includes('cerebras.ai')) {
        if (l === 'gpt-oss-120b') return 0;
        if (l === 'qwen-3.8-27b') return 1;
        if (l === 'inkling-2-small') return 2;
        return 10;
      }
      return 10;
    };
    const pollinationsNonChatPatterns = [
      'flux',
      'kontext',
      'gptimage',
      'seedream',
      'nanobanana',
      'zimage',
      'klein',
      'turbo',
      'imagen',
      'veo',
      'wan',
      'ltx',
      'suno',
      'eleven',
      'music',
      'audio',
      'video',
      'gratisfy',
    ];
    const modelsList = (json.data || [])
      .filter((m) => {
        if (lowerUrl.includes('pollinations.ai') && !resolvedKey && m.paid_only === true) {
          return false;
        }
        if (
          lowerUrl.includes('pollinations.ai') &&
          Array.isArray(m.output_modalities) &&
          m.output_modalities.length > 0 &&
          !m.output_modalities.includes('text')
        ) {
          return false;
        }
        return true;
      })
      .map((m) => String(m.id || ''))
      .filter((id) => {
        if (!id) return false;
        const lower = id.toLowerCase();
        if (nonChatPatterns.some((pat) => lower.includes(pat))) return false;
        if (lowerUrl.includes('pollinations.ai') && !resolvedKey && lower.endsWith(':paid')) {
          return false;
        }
        if (
          lowerUrl.includes('pollinations.ai') &&
          pollinationsNonChatPatterns.some((pat) => lower.includes(pat))
        ) {
          return false;
        }
        return true;
      })
      .sort(
        (a, b) =>
          rankOpenAICompatModel(a) - rankOpenAICompatModel(b) ||
          a.localeCompare(b)
      );
    if (name && name !== 'custom') {
      if (this.isScopedUser(config.ownerUid)) {
        this.getOrCreateUserDiscovered(this.normalizeOwnerUid(config.ownerUid)).set(
          name,
          modelsList
        );
      } else {
        this.discoveredModels.set(name, modelsList);
      }
    }
    return modelsList;
  }

  async testConnection(
    name: string,
    config: {
      type: ProviderType;
      url: string;
      model: string;
      key?: string;
      useStoredKey?: boolean;
      ownerUid?: string;
    }
  ): Promise<{ response: string; resolvedModel: string }> {
    const preliminaryUrl = validateEndpointUrl(migrateDeprecatedProviderUrl(config.url));
    assertProviderEndpointActive(preliminaryUrl);
    const stored = this.get(name, config.ownerUid);
    const sanitizedInputKey = sanitizeApiKey(config.key);
    if (
      config.useStoredKey &&
      !sanitizedInputKey &&
      stored &&
      normalizeProviderOrigin(preliminaryUrl) !== normalizeProviderOrigin(stored.url)
    ) {
      throw new Error(
        'El dominio del endpoint cambió. Ingresa nuevamente la API Key para probar la conexión.'
      );
    }
    const resolvedKey =
      sanitizedInputKey ||
      (config.useStoredKey ? sanitizeApiKey(stored?.key || '') : '');
    const ptype = resolveProviderType(name || 'custom', {
      type: config.type,
      url: preliminaryUrl,
    });
    const allowLocalLoopback = canProviderUseLoopback(name || 'custom', ptype, preliminaryUrl);
    const localKind = resolveAuthorizedLocalKind(name || 'custom', ptype, preliminaryUrl);
    if (localKind) {
      validateLocalProviderUrl(preliminaryUrl, localKind);
    }
    const runtimeEnv = detectRuntimeEnvironment();
    if (ptype === 'lm_studio' && runtimeEnv.isRemoteCloud && !this.localBridge?.isConnectedForUser(config.ownerUid || 'local')) {
      throw new Error(buildCloudRunBridgeGuidance(name || 'LM Studio'));
    }
    const validatedUrl =
      ptype === 'lm_studio' && runtimeEnv.isRemoteCloud
        ? normalizeLmStudioEndpoint(preliminaryUrl, 'chat')
        : await assertSafeOutboundUrl(
            ptype === 'lm_studio' ? normalizeLmStudioEndpoint(preliminaryUrl, 'chat') : preliminaryUrl,
            allowLocalLoopback
          );
    if (resolvedKey && isAnyEncryptedSecret(resolvedKey)) {
      throw new Error(
        `Error de descifrado en ${name || 'el proveedor'}: la credencial permanece cifrada y no puede enviarse.`
      );
    }
    if (
      ptype !== 'ollama' &&
      ptype !== 'lm_studio' &&
      !isLocalLoopbackUrl(validatedUrl) &&
      !isKeyOptionalRemoteUrl(validatedUrl) &&
      !resolvedKey
    ) {
      throw new Error('Completa la API Key para proveedores remotos.');
    }
    const modelRef = { model: config.model.trim() };
    const startedAt = Date.now();
    try {
      const response = await callProviderChat(
        name || 'custom',
        {
          type: config.type || 'auto',
          url: validatedUrl,
          model: config.model.trim(),
          key: resolvedKey,
          enabled: true,
          priority: 100,
        },
        [{ role: 'user', content: 'Responde solamente: OK' }],
        undefined,
        modelRef,
        false,
        undefined,
        undefined,
        false,
        { localBridge: this.localBridge, ownerUid: config.ownerUid }
      );
      this.recordCredentialTelemetry({
        ownerUid: config.ownerUid,
        operation: 'test_connection',
        providerName: name || 'custom',
        modelId: modelRef.model,
        status: 'success',
        authStage: 'test_connection',
        credentialFormat: resolvedKey ? 'plaintext' : 'empty',
        decryptOutcome: 'ok',
        authOutcome: 'ok',
        httpStatus: 200,
        latencyMs: Date.now() - startedAt,
      });
      return { response, resolvedModel: modelRef.model };
    } catch (err: unknown) {
      const httpErr = err instanceof HttpProviderError ? err : null;
      const errMsg = err instanceof Error ? err.message : String(err);
      const classified = classifyDetailedAiError(errMsg, httpErr?.status);
      this.recordCredentialTelemetry({
        ownerUid: config.ownerUid,
        operation: 'test_connection',
        providerName: name || 'custom',
        modelId: modelRef.model,
        status: 'failed',
        authStage: 'test_connection',
        credentialFormat: resolvedKey ? 'plaintext' : 'empty',
        decryptOutcome: 'ok',
        authOutcome: 'failed',
        httpStatus: httpErr?.status,
        rootCause: classified.reason || errMsg,
        originalError: errMsg,
        finalError: errMsg,
        category: classified.category,
        latencyMs: Date.now() - startedAt,
      });
      throw err;
    }
  }

  private getKeyCandidates(
    name: string,
    cfg: ProviderConfig
  ): Array<{ key: string; backupIndex: number }> {
    const ptype = resolveProviderType(name, cfg);
    if (
      ptype === 'ollama' ||
      isLocalLoopbackUrl(cfg.url) ||
      (isKeyOptionalRemoteUrl(cfg.url) && !cfg.key)
    ) {
      return [{ key: cfg.key || '', backupIndex: -1 }];
    }
    const candidates: Array<{ key: string; backupIndex: number }> = [];
    if (cfg.key) {
      candidates.push({ key: cfg.key, backupIndex: -1 });
    }
    (cfg.backupKeys || []).forEach((b, idx) => {
      if (!b.exhausted && b.key && b.key !== cfg.key) {
        candidates.push({ key: b.key, backupIndex: idx });
      }
    });
    return candidates;
  }

  private resolveTargetProviders(
    preferred?: string,
    allowProviderFallback = false,
    ownerUid?: string
  ): string[] {
    const cleanPreferred = preferred ? preferred.trim() : '';
    const available = this.availableProviders(ownerUid);

    if (cleanPreferred) {
      if (!available.includes(cleanPreferred)) {
        const rawCfg = this.getRawStored(cleanPreferred, ownerUid);
        if (!rawCfg) {
          throw new Error(
            `El proveedor seleccionado "${cleanPreferred}" no está configurado en el servidor. Guarda su configuración en Proveedores o elige otro.`
          );
        }
        if (!rawCfg.enabled) {
          throw new Error(
            `El proveedor "${cleanPreferred}" está desactivado. Actívalo en la pestaña Proveedores o selecciona otro proveedor.`
          );
        }
        const diag = this.decryptConfigWithDiagnostics(rawCfg, ownerUid);
        if (diag.decryptionIssue) {
          const vaultKeyId = diag.vaultLocked
            ? diag.vaultRequiredKeyId ||
              this.extractEncV3KeyId(rawCfg.key) ||
              'locked'
            : undefined;
          const dedupKey = diag.vaultLocked
            ? `${this.normalizeOwnerUid(ownerUid)}::vault_locked::${vaultKeyId}`
            : `${this.normalizeOwnerUid(ownerUid)}::${cleanPreferred}`;
          const sentinel = diag.vaultLocked ? 'VAULT_LOCKED' : diag.decryptionIssue;
          if (this.lastRecordedDecryptIssue.get(dedupKey) !== sentinel) {
            this.lastRecordedDecryptIssue.set(dedupKey, sentinel);
            this.recordCredentialTelemetry({
              ownerUid,
              operation: 'resolve_provider',
              providerName: cleanPreferred,
              modelId: rawCfg.model,
              status: 'failed',
              authStage: 'decrypt_stored_credential',
              credentialFormat: diag.keyFormat,
              decryptOutcome: diag.vaultLocked
                ? 'vault_locked'
                : diag.legacyPendingRecovery
                  ? 'legacy_pending_recovery'
                  : 'failed',
              authOutcome: 'blocked',
              rootCause: diag.decryptionIssue,
              originalError: diag.decryptionIssue,
              finalError: diag.decryptionIssue,
              vaultKeyId: diag.vaultLocked && vaultKeyId !== 'locked' ? vaultKeyId : undefined,
            });
          }
          throw new Error(
            `Error de descifrado en "${cleanPreferred}": ${diag.decryptionIssue}`
          );
        }
        throw new Error(
          `El proveedor "${cleanPreferred}" no tiene una API Key activa o le falta el modelo/endpoint. Verifica su configuración en Proveedores.`
        );
      }
      if (allowProviderFallback) {
        return [
          cleanPreferred,
          ...available.filter((p) => p !== cleanPreferred),
        ];
      }
      return [cleanPreferred];
    }

    if (available.length === 0) {
      throw new Error(
        'No hay proveedores configurados disponibles en este momento.'
      );
    }
    return available;
  }

  private pickBestFallbackModel(
    providerName: string,
    freeModeOnly: boolean,
    allowPaid: boolean,
    ownerUid?: string
  ): string | undefined {
    const cfg = this.get(providerName, ownerUid);
    if (!cfg) return undefined;
    const uid = this.normalizeOwnerUid(ownerUid);
    const userDisc = this.isScopedUser(ownerUid)
      ? this.userDiscoveredModels.get(uid)?.get(providerName) || []
      : [];
    const globalDisc = this.discoveredModels.get(providerName) || [];
    const catalogIds = CURATED_CATALOG_MODELS
      .filter((m) => m.providerName === providerName && m.capabilities.includes('chat'))
      .map((m) => m.id);
    const candidates = Array.from(
      new Set([cfg.model, ...userDisc, ...globalDisc, ...catalogIds].map((s) => String(s || '').trim()).filter(Boolean))
    );
    for (const modelId of candidates) {
      if (this.usageTracker?.getPermanentGone(providerName, modelId, ownerUid)) continue;
      if (this.usageTracker?.getCooldown(providerName, modelId, ownerUid)) continue;
      try {
        this.checkFreeModeCompliance(providerName, modelId, freeModeOnly, allowPaid, ownerUid);
        return modelId;
      } catch {
        // try next compatible model
      }
    }
    return cfg.model;
  }

  private buildExecutionTargets(
    preferred: string | undefined,
    modelOverride: string | undefined,
    allowProviderFallback: boolean,
    candidateOrder?: Array<{ providerName: string; modelId?: string }>,
    ownerUid?: string,
    freeModeOnly = true,
    allowPaid = false
  ): Array<{ provider: string; modelOverride?: string }> {
    const baseProviders = this.resolveTargetProviders(preferred, allowProviderFallback, ownerUid);
    const list: Array<{ provider: string; modelOverride?: string }> = [];
    const seen = new Set<string>();

    const primaryProv = baseProviders[0];
    if (primaryProv) {
      const primaryModel = modelOverride?.trim() || undefined;
      list.push({ provider: primaryProv, modelOverride: primaryModel });
      seen.add(`${primaryProv}::${primaryModel || ''}`);
    }

    if (allowProviderFallback && Array.isArray(candidateOrder)) {
      for (const c of candidateOrder) {
        if (!baseProviders.includes(c.providerName)) continue;
        const k = `${c.providerName}::${c.modelId || ''}`;
        if (seen.has(k)) continue;
        seen.add(k);
        list.push({ provider: c.providerName, modelOverride: c.modelId });
      }
    }

    for (const p of baseProviders.slice(1)) {
      if (!list.some((item) => item.provider === p)) {
        const bestModel = this.pickBestFallbackModel(p, freeModeOnly, allowPaid, ownerUid);
        list.push({ provider: p, modelOverride: bestModel });
      }
    }
    return list;
  }

  async embedTexts(
    texts: string[],
    preferredProvider = 'Gemini',
    ownerUid?: string
  ): Promise<number[][] | null> {
    const cleanTexts = texts.map((t) => String(t || '').trim()).filter(Boolean);
    if (cleanTexts.length === 0) return null;
    const cfg = this.get(preferredProvider, ownerUid);
    if (!cfg || !cfg.enabled || resolveProviderType(preferredProvider, cfg) !== 'gemini') {
      return null;
    }
    const cleanKey = sanitizeApiKey(cfg.key);
    if (!cleanKey || isAnyEncryptedSecret(cleanKey)) return null;
    try {
      const validatedUrl = await assertSafeOutboundUrl(cfg.url, false);
      const ai = createGeminiClient(cleanKey, validatedUrl);
      const res = await ai.models.embedContent({
        model: 'gemini-embedding-2',
        contents: cleanTexts,
      });
      const embeddings = (res as { embeddings?: Array<{ values?: number[] }> }).embeddings;
      if (!Array.isArray(embeddings) || embeddings.length !== cleanTexts.length) {
        return null;
      }
      return embeddings.map((e) => (Array.isArray(e.values) ? e.values : []));
    } catch {
      return null;
    }
  }

  async ask(
    messages: ChatMessageInput[],
    preferred?: string,
    signalOrOptions?:
      | AbortSignal
      | {
          signal?: AbortSignal;
          ownerUid?: string;
          modelOverride?: string;
          freeModeOnly?: boolean;
          allowPaid?: boolean;
          allowProviderFallback?: boolean;
          candidateOrder?: Array<{ providerName: string; modelId?: string }>;
          geminiOptions?: GeminiInteractionsOptions;
          telemetry?: {
            runId?: string;
            agentId?: string;
            agentName?: string;
            taskType?: string;
            role?: AgentRole;
          };
        },
    maybeOptions?: {
      ownerUid?: string;
      modelOverride?: string;
      freeModeOnly?: boolean;
      allowPaid?: boolean;
      allowProviderFallback?: boolean;
      candidateOrder?: Array<{ providerName: string; modelId?: string }>;
      geminiOptions?: GeminiInteractionsOptions;
      telemetry?: {
        runId?: string;
        agentId?: string;
        agentName?: string;
        taskType?: string;
        role?: AgentRole;
      };
    }
  ): Promise<{
    provider: string;
    model: string;
    response: string;
    usage?: TokenUsageBreakdown;
  }> {
    const isSignal =
      Boolean(signalOrOptions) &&
      typeof (signalOrOptions as AbortSignal).aborted === 'boolean' &&
      typeof (signalOrOptions as AbortSignal).addEventListener === 'function';
    const options = isSignal
      ? maybeOptions
      : maybeOptions || (signalOrOptions as Exclude<typeof signalOrOptions, AbortSignal>);
    const signal = isSignal
      ? (signalOrOptions as AbortSignal)
      : (signalOrOptions as { signal?: AbortSignal } | undefined)?.signal;
    const ownerUid = options?.ownerUid;

    const budgetCheck = this.keyPool.checkBudgetAllowance(0);
    if (!budgetCheck.allowed) {
      throw new Error(budgetCheck.reason || 'Presupuesto de resiliencia agotado.');
    }

    const freeModeOnly = Boolean(options?.freeModeOnly);
    const allowPaid = Boolean(options?.allowPaid);
    const executionTargets = this.buildExecutionTargets(
      preferred,
      options?.modelOverride,
      Boolean(options?.allowProviderFallback),
      options?.candidateOrder,
      ownerUid,
      freeModeOnly,
      allowPaid
    );
    const estInput = estimateInputTokens(messages);
    const errors: string[] = [];
    let lastSingleError = '';
    let firstFailureDetail: {
      provider: string;
      model: string;
      category: AiErrorCategory;
      reason: string;
    } | null = null;
    let attemptIndex = 0;

    for (let targetIdx = 0; targetIdx < executionTargets.length; targetIdx++) {
      const target = executionTargets[targetIdx];
      throwIfAborted(signal);
      const provider = target.provider;
      const cfg = this.get(provider, ownerUid);
      if (!cfg) continue;
      const effectiveModel = target.modelOverride?.trim() || cfg.model;

      const permGone = this.usageTracker?.getPermanentGone(provider, effectiveModel, ownerUid);
      if (permGone) {
        lastSingleError = permGone.reason;
        errors.push(`${provider}: ${permGone.reason}`);
        if (preferred && !options?.allowProviderFallback && executionTargets.length === 1) {
          throw new Error(permGone.reason);
        }
        continue;
      }

      try {
        this.checkFreeModeCompliance(provider, effectiveModel, freeModeOnly, allowPaid, ownerUid);
      } catch (guardErr: unknown) {
        const gMsg = guardErr instanceof Error ? guardErr.message : String(guardErr);
        lastSingleError = gMsg;
        errors.push(`${provider}: ${gMsg}`);
        if (preferred && !options?.allowProviderFallback) throw new Error(gMsg);
        continue;
      }

      const poolName = this.resolvePoolProviderName(provider, ownerUid);
      const isKeyless = this.isKeylessProvider(provider, cfg);
      if (options?.allowProviderFallback && this.usageTracker) {
        const poolHealthy = this.keyPool.hasHealthyKey(poolName, cfg, { isKeyless });
        const modelCooldown = this.usageTracker.getCooldown(provider, effectiveModel, ownerUid);
        if (!poolHealthy || Boolean(modelCooldown)) {
          const hasHealthyAlternative = executionTargets.slice(targetIdx + 1).some((alt) => {
            const altCfg = this.get(alt.provider, ownerUid);
            if (!altCfg) return false;
            const altModel = alt.modelOverride?.trim() || altCfg.model;
            if (this.usageTracker!.getPermanentGone(alt.provider, altModel, ownerUid)) {
              return false;
            }
            try {
              this.checkFreeModeCompliance(alt.provider, altModel, freeModeOnly, allowPaid, ownerUid);
            } catch {
              return false;
            }
            const altPoolName = this.resolvePoolProviderName(alt.provider, ownerUid);
            const altHealthy = this.keyPool.hasHealthyKey(altPoolName, altCfg, {
              isKeyless: this.isKeylessProvider(alt.provider, altCfg),
            });
            return altHealthy && !this.usageTracker!.getCooldown(alt.provider, altModel, ownerUid);
          });
          if (hasHealthyAlternative) {
            continue;
          }
        }
      }

      const triedKeyIds = new Set<string>();
      const maxKeysToTry = Math.max(1, (cfg.key ? 1 : 0) + (cfg.backupKeys?.length || 0));
      let sameProviderAttempts = 0;
      let prevKeyLabel = '';

      while (sameProviderAttempts < maxKeysToTry) {
        const lease = this.keyPool.selectAndAcquireKey(poolName, cfg, {
          isKeyless,
          excludeKeyIds: triedKeyIds,
        });
        if (!lease) {
          if (sameProviderAttempts === 0) {
            const hint = this.keyPool.getProviderCooldownHint(poolName, cfg);
            const reason =
              hint?.reason ||
              `No hay claves disponibles en este momento para ${provider}.`;
            lastSingleError = reason;
            errors.push(`${provider}: ${reason}`);
          }
          break;
        }
        triedKeyIds.add(lease.keyId);
        sameProviderAttempts += 1;

        if (sameProviderAttempts > 1) {
          this.keyPool.recordEvent({
            type: 'key_rotated',
            providerName: provider,
            ownerUid,
            keyId: lease.keyId,
            keyLabel: lease.candidate.label,
            keyPreview: maskApiKey(lease.candidate.key),
            targetKeyPreview: maskApiKey(lease.candidate.key),
            message: `Rotación inteligente en ${provider}: ${prevKeyLabel || 'clave anterior'} -> ${lease.candidate.label} (${maskApiKey(lease.candidate.key)}).`,
            runId: options?.telemetry?.runId,
            agentId: options?.telemetry?.agentId,
          });
        }
        prevKeyLabel = lease.candidate.label;

        let activeMessages = messages;
        const preflight = compactMessagesForBudget(
          messages,
          { providerName: provider, modelId: effectiveModel, providerUrl: cfg.url },
          {
            level: 'normal',
            hasTools: Boolean(options?.geminiOptions?.functionTools?.length),
          }
        );
        if (preflight.optimized) {
          activeMessages = preflight.messages;
        }
        let activeEstInput = estimateMessagesTokens(activeMessages);
        let contextRetryUsed = false;
        let breakProviderKeyLoop = false;

        for (let ctxAttempt = 0; ctxAttempt < 2; ctxAttempt++) {
          const modelRef = { model: effectiveModel };
          const telemetryRef: CallTelemetryCapture = {
            onHeaders: (hdrs) => {
              telemetryRef.headers = normalizeHeadersRecord(hdrs);
              this.usageTracker?.recordRateLimitHeaders(provider, hdrs, ownerUid);
            },
          };
          const startedAt = Date.now();
          try {
            if (attemptIndex > 0 && ctxAttempt === 0) {
              await sleep(computeBackoffWithJitterMs(Math.min(4, attemptIndex - 1), 220, 2_000), signal);
            }
            attemptIndex += 1;
            const response = await callProviderChat(
              provider,
              { ...cfg, model: effectiveModel, key: lease.candidate.key },
              activeMessages,
              signal,
              modelRef,
              freeModeOnly,
              telemetryRef,
              options?.geminiOptions,
              maxKeysToTry > 1,
              { localBridge: this.localBridge, ownerUid }
            );
            const latencyMs = Date.now() - startedAt;
            const estOutput = estimateTokensFromText(response);

            this.keyPool.releaseLease(poolName, lease.keyId, {
              ok: true,
              latencyMs,
              headers: telemetryRef.headers,
              runId: options?.telemetry?.runId,
              agentId: options?.telemetry?.agentId,
            });

            const metric = this.usageTracker?.recordUsage({
              ownerUid,
              runId: options?.telemetry?.runId,
              agentId: options?.telemetry?.agentId,
              agentName: options?.telemetry?.agentName,
              taskType: options?.telemetry?.taskType || 'chat',
              providerName: provider,
              modelId: modelRef.model,
              reportedUsage: telemetryRef.usage,
              estimatedInputTokens: activeEstInput,
              estimatedOutputTokens: estOutput,
              latencyMs,
              ok: true,
            });
            const costEst = estimateModelCostUsd(
              provider,
              modelRef.model,
              metric?.inputTokens ?? activeEstInput,
              metric?.outputTokens ?? estOutput
            );
            this.keyPool.recordBudgetConsumption(costEst.usd);

            if (options?.telemetry?.role) {
              this.usageTracker?.recordOperationalOutcome(
                options.telemetry.role,
                provider,
                modelRef.model,
                true,
                latencyMs
              );
            }
            if (sameProviderAttempts > 1 || targetIdx > 0 || firstFailureDetail) {
              const fixDesc =
                sameProviderAttempts > 1
                  ? `Rotación de clave en ${provider} (${lease.candidate.label})`
                  : `Fallback de proveedor (${firstFailureDetail?.provider || 'previo'} -> ${provider}/${modelRef.model})`;
              this.recordCredentialTelemetry({
                ownerUid,
                operation: 'provider_chat',
                providerName: provider,
                modelId: modelRef.model,
                status: 'recovered',
                authStage: 'provider_inference',
                decryptOutcome: 'ok',
                authOutcome: 'ok',
                httpStatus: 200,
                recovered: true,
                originalError: firstFailureDetail?.reason,
                category: firstFailureDetail?.category,
                fixApplied: fixDesc,
                latencyMs,
                retries: Math.max(0, attemptIndex - 1),
                keyRotations: Math.max(0, sameProviderAttempts - 1),
              });
            }
            const usage: TokenUsageBreakdown = metric
              ? {
                  inputTokens: metric.inputTokens,
                  outputTokens: metric.outputTokens,
                  totalTokens: metric.totalTokens,
                  source: metric.source,
                }
              : {
                  inputTokens: activeEstInput,
                  outputTokens: estOutput,
                  totalTokens: activeEstInput + estOutput,
                  source: 'minato_estimated',
                };
            return { provider, model: modelRef.model, response, usage };
          } catch (err: unknown) {
            const latencyMs = Date.now() - startedAt;
            const httpErr = err instanceof HttpProviderError ? err : null;
            const msg = err instanceof Error ? err.message : String(err);
            const isCtxOverflow = isContextOverflowError(err, httpErr?.status);

            // Controlled single retry with minimal compacted context before failing or penalizing
            if (isCtxOverflow && !contextRetryUsed && ctxAttempt === 0) {
              contextRetryUsed = true;
              const recompacted = compactMessagesForBudget(
                activeMessages,
                { providerName: provider, modelId: modelRef.model, providerUrl: cfg.url },
                {
                  level: 'minimal',
                  hasTools: Boolean(options?.geminiOptions?.functionTools?.length),
                  hardMaxInputTokens: Math.max(
                    800,
                    Math.floor(activeEstInput * 0.45)
                  ),
                }
              );
              if (
                recompacted.estimatedInputTokensAfter < activeEstInput ||
                recompacted.compactedComponents.length > 0
              ) {
                activeMessages = recompacted.messages;
                activeEstInput = recompacted.estimatedInputTokensAfter;
                continue;
              }
            }

            const classified = this.keyPool.releaseLease(poolName, lease.keyId, {
              ok: false,
              latencyMs,
              error: err,
              httpStatus: httpErr?.status,
              headers: httpErr?.headers ?? telemetryRef.headers,
              runId: options?.telemetry?.runId,
              agentId: options?.telemetry?.agentId,
            });
            if (signal?.aborted) throw err;
            const category = classified?.category || classifyAiError(msg, httpErr?.status);
            const hasOtherHealthyKey =
              (classified?.keyAction === 'rate_limited' ||
                classified?.keyAction === 'quota_exhausted' ||
                classified?.keyAction === 'invalid_key') &&
              this.keyPool.hasHealthyKey(poolName, cfg, { isKeyless });
            if (classified?.isPermanentGone) {
              this.usageTracker?.markPermanentGone(
                provider,
                modelRef.model,
                msg,
                classified.httpStatus || 410,
                ownerUid
              );
            } else if (!hasOtherHealthyKey) {
              this.usageTracker?.markCooldown(provider, modelRef.model, category, msg, ownerUid);
            }
            this.usageTracker?.recordUsage({
              ownerUid,
              runId: options?.telemetry?.runId,
              agentId: options?.telemetry?.agentId,
              agentName: options?.telemetry?.agentName,
              taskType: options?.telemetry?.taskType || 'chat',
              providerName: provider,
              modelId: modelRef.model,
              estimatedInputTokens: activeEstInput,
              estimatedOutputTokens: 0,
              latencyMs,
              ok: false,
              errorCategory: category,
              errorMessage: msg,
            });
            if (options?.telemetry?.role) {
              this.usageTracker?.recordOperationalOutcome(
                options.telemetry.role,
                provider,
                modelRef.model,
                false,
                latencyMs,
                category
              );
            }
            this.recordCredentialTelemetry({
              ownerUid,
              operation: 'provider_chat',
              providerName: provider,
              modelId: modelRef.model,
              status: 'failed',
              authStage: 'provider_inference',
              decryptOutcome: 'ok',
              authOutcome:
                httpErr?.status === 401 || httpErr?.status === 403 || category === 'invalid_key'
                  ? 'failed'
                  : 'blocked',
              httpStatus: httpErr?.status,
              rootCause: msg,
              originalError: msg,
              finalError: msg,
              category,
              latencyMs,
              retries: Math.max(0, attemptIndex - 1),
              keyRotations: Math.max(0, sameProviderAttempts - 1),
            });
            if (!firstFailureDetail) {
              firstFailureDetail = {
                provider,
                model: modelRef.model,
                category,
                reason: msg.slice(0, 220),
              };
            }
            lastSingleError = msg;
            errors.push(`${provider} (${category}): ${msg}`);
            const shouldBreakProviderKeys =
              Boolean(classified?.isPermanentGone) ||
              classified?.keyAction === 'none' ||
              classified?.keyAction === 'model_only' ||
              classified?.detailedCode === 'connection_error';
            if (shouldBreakProviderKeys) {
              breakProviderKeyLoop = true;
            } else if (classified?.keyAction === 'rate_limited' || classified?.keyAction === 'quota_exhausted') {
              // Per-key TPM/RPM/quota limit: DO NOT break the provider key loop so backup keys
              // in the same provider pool are tried BEFORE falling back to another provider.
              this.keyPool.recordEvent({
                type: 'key_rotated',
                providerName: provider,
                ownerUid,
                keyId: lease.keyId,
                message: `Rotación de clave en ${provider} por ${classified.detailedCode} (HTTP ${classified.httpStatus ?? httpErr?.status ?? 'n/a'}).`,
                runId: options?.telemetry?.runId,
                agentId: options?.telemetry?.agentId,
              });
            }
            break;
          }
        }
        if (breakProviderKeyLoop) {
          break;
        }
      }

      if (options?.allowProviderFallback && targetIdx + 1 < executionTargets.length) {
        const nextTarget = executionTargets[targetIdx + 1];
        this.keyPool.recordEvent({
          type: 'provider_fallback',
          providerName: provider,
          ownerUid,
          targetProvider: nextTarget.provider,
          message: `Fallback de proveedor: ${provider} -> ${nextTarget.provider} tras fallo o agotamiento del pool.`,
          runId: options?.telemetry?.runId,
          agentId: options?.telemetry?.agentId,
        });
      }
    }
    if (executionTargets.length === 1 && lastSingleError) {
      throw new Error(lastSingleError);
    }
    throw new Error(`Todos los proveedores fallaron:\n${errors.join('\n')}`);
  }

  async *askStream(
    messages: ChatMessageInput[],
    preferred?: string,
    signalOrOptions?:
      | AbortSignal
      | {
          signal?: AbortSignal;
          ownerUid?: string;
          modelOverride?: string;
          freeModeOnly?: boolean;
          allowPaid?: boolean;
          allowProviderFallback?: boolean;
          candidateOrder?: Array<{ providerName: string; modelId?: string }>;
          geminiOptions?: GeminiInteractionsOptions;
          telemetry?: {
            runId?: string;
            agentId?: string;
            agentName?: string;
            taskType?: string;
            role?: AgentRole;
          };
        },
    maybeOptions?: {
      ownerUid?: string;
      modelOverride?: string;
      freeModeOnly?: boolean;
      allowPaid?: boolean;
      allowProviderFallback?: boolean;
      candidateOrder?: Array<{ providerName: string; modelId?: string }>;
      geminiOptions?: GeminiInteractionsOptions;
      telemetry?: {
        runId?: string;
        agentId?: string;
        agentName?: string;
        taskType?: string;
        role?: AgentRole;
      };
    }
  ): AsyncGenerator<
    | { event: 'start'; provider: string; model: string }
    | {
        event: 'context_optimized';
        provider: string;
        model: string;
        estimatedTokensBefore: number;
        estimatedTokensAfter: number;
        maxInputTokens: number;
        compactedComponents: string[];
        retryPass?: boolean;
      }
    | {
        event: 'key_rotated';
        provider: string;
        model: string;
        keyId?: string;
        backupIndex: number;
        newKeyPreview: string;
        nonDestructive?: boolean;
      }
    | {
        event: 'provider_fallback';
        fromProvider: string;
        fromModel: string;
        toProvider: string;
        toModel: string;
        errorCategory: AiErrorCategory;
        reason: string;
        attempt: number;
      }
    | { event: 'chunk'; provider: string; model: string; delta: string }
    | {
        event: 'done';
        provider: string;
        model: string;
        response: string;
        usage?: TokenUsageBreakdown;
      }
  > {
    const isSignal =
      Boolean(signalOrOptions) &&
      typeof (signalOrOptions as AbortSignal).aborted === 'boolean' &&
      typeof (signalOrOptions as AbortSignal).addEventListener === 'function';
    const options = isSignal
      ? maybeOptions
      : maybeOptions || (signalOrOptions as Exclude<typeof signalOrOptions, AbortSignal>);
    const signal = isSignal
      ? (signalOrOptions as AbortSignal)
      : (signalOrOptions as { signal?: AbortSignal } | undefined)?.signal;
    const ownerUid = options?.ownerUid;

    const budgetCheck = this.keyPool.checkBudgetAllowance(0);
    if (!budgetCheck.allowed) {
      throw new Error(budgetCheck.reason || 'Presupuesto de resiliencia agotado.');
    }

    const freeModeOnly = Boolean(options?.freeModeOnly);
    const allowPaid = Boolean(options?.allowPaid);
    const executionTargets = this.buildExecutionTargets(
      preferred,
      options?.modelOverride,
      Boolean(options?.allowProviderFallback),
      options?.candidateOrder,
      ownerUid,
      freeModeOnly,
      allowPaid
    );
    const estInput = estimateInputTokens(messages);
    const errors: string[] = [];
    let lastSingleError = '';
    let lastFailedInfo: {
      provider: string;
      model: string;
      category: AiErrorCategory;
      reason: string;
    } | null = null;
    let attemptIndex = 0;

    for (let targetIdx = 0; targetIdx < executionTargets.length; targetIdx++) {
      const target = executionTargets[targetIdx];
      throwIfAborted(signal);
      const provider = target.provider;
      const cfg = this.get(provider, ownerUid);
      if (!cfg) continue;
      const effectiveModel = target.modelOverride?.trim() || cfg.model;

      const permGone = this.usageTracker?.getPermanentGone(provider, effectiveModel, ownerUid);
      if (permGone) {
        lastSingleError = permGone.reason;
        lastFailedInfo = {
          provider,
          model: effectiveModel,
          category: 'model_unavailable',
          reason: permGone.reason.slice(0, 180),
        };
        errors.push(`${provider}: ${permGone.reason}`);
        if (preferred && !options?.allowProviderFallback && executionTargets.length === 1) {
          throw new Error(permGone.reason);
        }
        continue;
      }

      try {
        this.checkFreeModeCompliance(provider, effectiveModel, freeModeOnly, allowPaid, ownerUid);
      } catch (guardErr: unknown) {
        const gMsg = guardErr instanceof Error ? guardErr.message : String(guardErr);
        lastSingleError = gMsg;
        errors.push(`${provider}: ${gMsg}`);
        if (preferred && !options?.allowProviderFallback) throw new Error(gMsg);
        continue;
      }

      const poolName = this.resolvePoolProviderName(provider, ownerUid);
      const isKeyless = this.isKeylessProvider(provider, cfg);
      if (options?.allowProviderFallback && this.usageTracker) {
        const poolHealthy = this.keyPool.hasHealthyKey(poolName, cfg, { isKeyless });
        const modelCooldown = this.usageTracker.getCooldown(provider, effectiveModel, ownerUid);
        if (!poolHealthy || Boolean(modelCooldown)) {
          const hasHealthyAlternative = executionTargets.slice(targetIdx + 1).some((alt) => {
            const altCfg = this.get(alt.provider, ownerUid);
            if (!altCfg) return false;
            const altModel = alt.modelOverride?.trim() || altCfg.model;
            if (this.usageTracker!.getPermanentGone(alt.provider, altModel, ownerUid)) {
              return false;
            }
            try {
              this.checkFreeModeCompliance(alt.provider, altModel, freeModeOnly, allowPaid, ownerUid);
            } catch {
              return false;
            }
            const altPoolName = this.resolvePoolProviderName(alt.provider, ownerUid);
            const altHealthy = this.keyPool.hasHealthyKey(altPoolName, altCfg, {
              isKeyless: this.isKeylessProvider(alt.provider, altCfg),
            });
            return altHealthy && !this.usageTracker!.getCooldown(alt.provider, altModel, ownerUid);
          });
          if (hasHealthyAlternative) {
            continue;
          }
        }
      }

      const triedKeyIds = new Set<string>();
      const maxKeysToTry = Math.max(1, (cfg.key ? 1 : 0) + (cfg.backupKeys?.length || 0));
      let sameProviderAttempts = 0;
      let prevKeyLabel = '';

      while (sameProviderAttempts < maxKeysToTry) {
        const lease = this.keyPool.selectAndAcquireKey(poolName, cfg, {
          isKeyless,
          excludeKeyIds: triedKeyIds,
        });
        if (!lease) {
          if (sameProviderAttempts === 0) {
            const hint = this.keyPool.getProviderCooldownHint(poolName, cfg);
            const reason =
              hint?.reason ||
              `No hay claves disponibles en este momento para ${provider}.`;
            lastSingleError = reason;
            errors.push(`${provider}: ${reason}`);
          }
          break;
        }
        triedKeyIds.add(lease.keyId);
        sameProviderAttempts += 1;

        let activeMessages = messages;
        const preflight = compactMessagesForBudget(
          messages,
          { providerName: provider, modelId: effectiveModel, providerUrl: cfg.url },
          {
            level: 'normal',
            hasTools: Boolean(options?.geminiOptions?.functionTools?.length),
          }
        );
        if (preflight.optimized) {
          activeMessages = preflight.messages;
          yield {
            event: 'context_optimized',
            provider,
            model: effectiveModel,
            estimatedTokensBefore: preflight.estimatedInputTokensBefore,
            estimatedTokensAfter: preflight.estimatedInputTokensAfter,
            maxInputTokens: preflight.maxInputTokens,
            compactedComponents: preflight.compactedComponents,
          };
        }
        let activeEstInput = estimateMessagesTokens(activeMessages);
        let contextRetryUsed = false;
        let breakProviderKeyLoop = false;

        for (let ctxAttempt = 0; ctxAttempt < 2; ctxAttempt++) {
          const chunks: string[] = [];
          const modelRef = { model: effectiveModel };
          const telemetryRef: CallTelemetryCapture = {
            onHeaders: (hdrs) => {
              telemetryRef.headers = normalizeHeadersRecord(hdrs);
              this.usageTracker?.recordRateLimitHeaders(provider, hdrs, ownerUid);
            },
          };
          const startedAt = Date.now();
          try {
            if (ctxAttempt === 0) {
              if (sameProviderAttempts > 1) {
                const preview = maskApiKey(lease.candidate.key);
                this.keyPool.recordEvent({
                  type: 'key_rotated',
                  providerName: provider,
                  ownerUid,
                  keyId: lease.keyId,
                  keyLabel: lease.candidate.label,
                  keyPreview: preview,
                  targetKeyPreview: preview,
                  message: `Rotación en stream (${provider}): ${prevKeyLabel || 'clave anterior'} -> ${lease.candidate.label} (${preview}).`,
                  runId: options?.telemetry?.runId,
                  agentId: options?.telemetry?.agentId,
                });
                yield {
                  event: 'key_rotated',
                  provider,
                  model: modelRef.model,
                  keyId: lease.keyId,
                  backupIndex: lease.candidate.backupIndex,
                  newKeyPreview: preview,
                  nonDestructive: true,
                };
              } else if (lastFailedInfo) {
                this.keyPool.recordEvent({
                  type: 'provider_fallback',
                  providerName: lastFailedInfo.provider,
                  ownerUid,
                  targetProvider: provider,
                  errorCategory: lastFailedInfo.category,
                  message: `Fallback stream: ${lastFailedInfo.provider} -> ${provider} (${lastFailedInfo.category}).`,
                  runId: options?.telemetry?.runId,
                  agentId: options?.telemetry?.agentId,
                });
                yield {
                  event: 'provider_fallback',
                  fromProvider: lastFailedInfo.provider,
                  fromModel: lastFailedInfo.model,
                  toProvider: provider,
                  toModel: modelRef.model,
                  errorCategory: lastFailedInfo.category,
                  reason: lastFailedInfo.reason,
                  attempt: attemptIndex,
                };
              }
              prevKeyLabel = lease.candidate.label;

              if (attemptIndex > 0) {
                await sleep(computeBackoffWithJitterMs(Math.min(4, attemptIndex - 1), 220, 2_000), signal);
              }
              attemptIndex += 1;
              yield { event: 'start', provider, model: modelRef.model };
            }

            for await (const delta of callProviderStream(
              provider,
              { ...cfg, model: effectiveModel, key: lease.candidate.key },
              activeMessages,
              signal,
              modelRef,
              freeModeOnly,
              telemetryRef,
              options?.geminiOptions,
              maxKeysToTry > 1,
              { localBridge: this.localBridge, ownerUid }
            )) {
              if (delta) {
                chunks.push(delta);
                yield { event: 'chunk', provider, model: modelRef.model, delta };
              }
            }
            const fullText = chunks.join('');
            if (!fullText.trim()) {
              throw new Error('El proveedor devolvió una respuesta vacía.');
            }
            const latencyMs = Date.now() - startedAt;
            const estOutput = estimateTokensFromText(fullText);

            this.keyPool.releaseLease(poolName, lease.keyId, {
              ok: true,
              latencyMs,
              headers: telemetryRef.headers,
              runId: options?.telemetry?.runId,
              agentId: options?.telemetry?.agentId,
            });

            const metric = this.usageTracker?.recordUsage({
              ownerUid,
              runId: options?.telemetry?.runId,
              agentId: options?.telemetry?.agentId,
              agentName: options?.telemetry?.agentName,
              taskType: options?.telemetry?.taskType || 'chat',
              providerName: provider,
              modelId: modelRef.model,
              reportedUsage: telemetryRef.usage,
              estimatedInputTokens: activeEstInput,
              estimatedOutputTokens: estOutput,
              latencyMs,
              ok: true,
            });
            const costEst = estimateModelCostUsd(
              provider,
              modelRef.model,
              metric?.inputTokens ?? activeEstInput,
              metric?.outputTokens ?? estOutput
            );
            this.keyPool.recordBudgetConsumption(costEst.usd);

            if (options?.telemetry?.role) {
              this.usageTracker?.recordOperationalOutcome(
                options.telemetry.role,
                provider,
                modelRef.model,
                true,
                latencyMs
              );
            }
            if (sameProviderAttempts > 1 || targetIdx > 0 || lastFailedInfo) {
              const fixDesc =
                sameProviderAttempts > 1
                  ? `Rotación de clave en stream de ${provider} (${lease.candidate.label})`
                  : `Fallback de stream (${lastFailedInfo?.provider || 'previo'} -> ${provider}/${modelRef.model})`;
              this.recordCredentialTelemetry({
                ownerUid,
                operation: 'provider_stream',
                providerName: provider,
                modelId: modelRef.model,
                status: 'recovered',
                authStage: 'provider_stream_inference',
                decryptOutcome: 'ok',
                authOutcome: 'ok',
                httpStatus: 200,
                recovered: true,
                originalError: lastFailedInfo?.reason,
                category: lastFailedInfo?.category,
                fixApplied: fixDesc,
                latencyMs,
                retries: Math.max(0, attemptIndex - 1),
                keyRotations: Math.max(0, sameProviderAttempts - 1),
              });
            }
            const usage: TokenUsageBreakdown = metric
              ? {
                  inputTokens: metric.inputTokens,
                  outputTokens: metric.outputTokens,
                  totalTokens: metric.totalTokens,
                  source: metric.source,
                }
              : {
                  inputTokens: activeEstInput,
                  outputTokens: estOutput,
                  totalTokens: activeEstInput + estOutput,
                  source: 'minato_estimated',
                };
            yield {
              event: 'done',
              provider,
              model: modelRef.model,
              response: fullText,
              usage,
            };
            return;
          } catch (err: unknown) {
            const latencyMs = Date.now() - startedAt;
            const httpErr = err instanceof HttpProviderError ? err : null;
            const msg = err instanceof Error ? err.message : String(err);
            const isCtxOverflow = isContextOverflowError(err, httpErr?.status);

            if (
              isCtxOverflow &&
              !contextRetryUsed &&
              ctxAttempt === 0 &&
              chunks.length === 0
            ) {
              contextRetryUsed = true;
              const recompacted = compactMessagesForBudget(
                activeMessages,
                { providerName: provider, modelId: modelRef.model, providerUrl: cfg.url },
                {
                  level: 'minimal',
                  hasTools: Boolean(options?.geminiOptions?.functionTools?.length),
                  hardMaxInputTokens: Math.max(
                    800,
                    Math.floor(activeEstInput * 0.45)
                  ),
                }
              );
              if (
                recompacted.estimatedInputTokensAfter < activeEstInput ||
                recompacted.compactedComponents.length > 0
              ) {
                activeMessages = recompacted.messages;
                activeEstInput = recompacted.estimatedInputTokensAfter;
                yield {
                  event: 'context_optimized',
                  provider,
                  model: modelRef.model,
                  estimatedTokensBefore: recompacted.estimatedInputTokensBefore,
                  estimatedTokensAfter: recompacted.estimatedInputTokensAfter,
                  maxInputTokens: recompacted.maxInputTokens,
                  compactedComponents: recompacted.compactedComponents,
                  retryPass: true,
                };
                continue;
              }
            }

            const classified = this.keyPool.releaseLease(poolName, lease.keyId, {
              ok: false,
              latencyMs,
              error: err,
              httpStatus: httpErr?.status,
              headers: httpErr?.headers ?? telemetryRef.headers,
              runId: options?.telemetry?.runId,
              agentId: options?.telemetry?.agentId,
            });
            if (signal?.aborted) throw err;
            const category = classified?.category || classifyAiError(msg, httpErr?.status);
            const hasOtherHealthyKey =
              (classified?.keyAction === 'rate_limited' ||
                classified?.keyAction === 'quota_exhausted' ||
                classified?.keyAction === 'invalid_key') &&
              this.keyPool.hasHealthyKey(poolName, cfg, { isKeyless });
            if (classified?.isPermanentGone) {
              this.usageTracker?.markPermanentGone(
                provider,
                modelRef.model,
                msg,
                classified.httpStatus || 410,
                ownerUid
              );
            } else if (!hasOtherHealthyKey) {
              this.usageTracker?.markCooldown(provider, modelRef.model, category, msg, ownerUid);
            }
            this.usageTracker?.recordUsage({
              ownerUid,
              runId: options?.telemetry?.runId,
              agentId: options?.telemetry?.agentId,
              agentName: options?.telemetry?.agentName,
              taskType: options?.telemetry?.taskType || 'chat',
              providerName: provider,
              modelId: modelRef.model,
              estimatedInputTokens: activeEstInput,
              estimatedOutputTokens: estimateTokensFromText(chunks.join('')),
              latencyMs,
              ok: false,
              errorCategory: category,
              errorMessage: msg,
            });
            if (options?.telemetry?.role) {
              this.usageTracker?.recordOperationalOutcome(
                options.telemetry.role,
                provider,
                modelRef.model,
                false,
                latencyMs,
                category
              );
            }
            this.recordCredentialTelemetry({
              ownerUid,
              operation: 'provider_stream',
              providerName: provider,
              modelId: modelRef.model,
              status: 'failed',
              authStage: 'provider_stream_inference',
              decryptOutcome: 'ok',
              authOutcome:
                httpErr?.status === 401 || httpErr?.status === 403 || category === 'invalid_key'
                  ? 'failed'
                  : 'blocked',
              httpStatus: httpErr?.status,
              rootCause: msg,
              originalError: msg,
              finalError: msg,
              category,
              latencyMs,
              retries: Math.max(0, attemptIndex - 1),
              keyRotations: Math.max(0, sameProviderAttempts - 1),
            });
            lastSingleError = msg;
            lastFailedInfo = {
              provider,
              model: modelRef.model,
              category,
              reason: msg.slice(0, 180),
            };
            errors.push(`${provider} (${category}): ${msg}`);
            const shouldBreakProviderKeys =
              Boolean(classified?.isPermanentGone) ||
              chunks.length > 0 ||
              classified?.keyAction === 'none' ||
              classified?.keyAction === 'model_only' ||
              classified?.detailedCode === 'connection_error';
            if (shouldBreakProviderKeys) {
              breakProviderKeyLoop = true;
            }
            break;
          }
        }
        if (breakProviderKeyLoop) {
          break;
        }
      }
    }
    if (executionTargets.length === 1 && lastSingleError) {
      throw new Error(lastSingleError);
    }
    throw new Error(`Todos los proveedores fallaron:\n${errors.join('\n')}`);
  }
}
