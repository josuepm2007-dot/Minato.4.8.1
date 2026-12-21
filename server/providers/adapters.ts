import type { ModelCapability, ProviderAccessTier, ProviderType } from '../types.ts';

export interface ProviderAdapterDescriptor {
  id: Exclude<ProviderType, 'auto'>;
  displayName: string;
  protocol: 'openai_rest' | 'google_genai_rest' | 'anthropic_messages' | 'ollama_native';
  supportsStreaming: boolean;
  supportsVision: boolean;
  supportsModelListing: boolean;
  defaultAuthHeader: 'authorization_bearer' | 'x-goog-api-key' | 'x-api-key' | 'none';
  allowLocalHttp: boolean;
}

const ADAPTER_REGISTRY: Record<Exclude<ProviderType, 'auto'>, ProviderAdapterDescriptor> = {
  openai_compatible: {
    id: 'openai_compatible',
    displayName: 'OpenAI-Compatible REST',
    protocol: 'openai_rest',
    supportsStreaming: true,
    supportsVision: true,
    supportsModelListing: true,
    defaultAuthHeader: 'authorization_bearer',
    allowLocalHttp: true,
  },
  gemini: {
    id: 'gemini',
    displayName: 'Google Gemini REST',
    protocol: 'google_genai_rest',
    supportsStreaming: true,
    supportsVision: true,
    supportsModelListing: true,
    defaultAuthHeader: 'x-goog-api-key',
    allowLocalHttp: false,
  },
  anthropic: {
    id: 'anthropic',
    displayName: 'Anthropic Messages API',
    protocol: 'anthropic_messages',
    supportsStreaming: true,
    supportsVision: true,
    supportsModelListing: true,
    defaultAuthHeader: 'x-api-key',
    allowLocalHttp: false,
  },
  ollama: {
    id: 'ollama',
    displayName: 'Ollama Local',
    protocol: 'ollama_native',
    supportsStreaming: true,
    supportsVision: true,
    supportsModelListing: true,
    defaultAuthHeader: 'none',
    allowLocalHttp: true,
  },
  lm_studio: {
    id: 'lm_studio',
    displayName: 'LM Studio Local (OpenAI-compatible)',
    protocol: 'openai_rest',
    supportsStreaming: true,
    supportsVision: true,
    supportsModelListing: true,
    defaultAuthHeader: 'authorization_bearer',
    allowLocalHttp: true,
  },
};

export function inferAdapterId(ptype: ProviderType, endpointUrl: string): Exclude<ProviderType, 'auto'> {
  if (ptype && ptype !== 'auto') return ptype;
  const lower = String(endpointUrl || '').toLowerCase();
  if (lower.includes('generativelanguage.googleapis.com')) return 'gemini';
  if (lower.includes('anthropic.com')) return 'anthropic';
  if (
    lower.includes(':11434') ||
    lower.includes('/api/chat') ||
    lower.includes('ollama')
  ) {
    return 'ollama';
  }
  if (
    (lower.includes('127.0.0.1:1234') ||
      lower.includes('localhost:1234') ||
      lower.includes('[::1]:1234')) &&
    (lower.includes('/v1') || lower.endsWith(':1234') || lower.endsWith(':1234/'))
  ) {
    return 'lm_studio';
  }
  return 'openai_compatible';
}

export function getAdapterDescriptor(
  ptype: ProviderType,
  endpointUrl = ''
): ProviderAdapterDescriptor {
  const id = inferAdapterId(ptype, endpointUrl);
  return ADAPTER_REGISTRY[id];
}

export function listProviderAdapters(): ProviderAdapterDescriptor[] {
  return Object.values(ADAPTER_REGISTRY);
}

export interface ProviderScorecardSummary {
  providerName: string;
  tier: ProviderAccessTier;
  capabilities: ModelCapability[];
  availabilityPct: number;
  avgLatencyMs: number;
  requests: number;
  errors: number;
  score: number;
}
