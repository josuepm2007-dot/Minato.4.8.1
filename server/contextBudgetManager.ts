import { summarizeConversationHistory } from './memoryEngine.ts';
import type { ChatMessageInput, ProviderType } from './types.ts';

export type ContextCompactionLevel = 'normal' | 'compact' | 'minimal';

export interface ModelContextSpec {
  providerName: string;
  modelId: string;
  contextWindow: number;
  effectiveRequestWindow: number;
  defaultMaxOutputTokens: number;
  minOutputTokens: number;
  source: 'catalog' | 'pattern' | 'conservative_default';
}

export interface ContextComponentBreakdown {
  systemTokens: number;
  customInstructionTokens: number;
  historySummaryTokens: number;
  historyTokens: number;
  memoryTokens: number;
  workspaceFilesTokens: number;
  uploadsTokens: number;
  documentsTokens: number;
  ragTokens: number;
  researchTokens: number;
  currentQueryTokens: number;
  reservedOutputTokens: number;
}

export interface ContextBudgetReport {
  optimized: boolean;
  level: ContextCompactionLevel;
  providerName: string;
  modelId: string;
  modelContextLimit: number;
  effectiveRequestWindow: number;
  maxInputTokens: number;
  estimatedInputTokensBefore: number;
  estimatedInputTokensAfter: number;
  reservedOutputTokens: number;
  recommendedMaxTokens: number;
  compactedComponents: string[];
  droppedItemsCount: number;
  deduplicatedItemsCount: number;
  progressiveSummaryUsed: boolean;
  dominantComponent?: string;
  breakdown: ContextComponentBreakdown;
}

export interface StructuredChatContextInput {
  providerName: string;
  modelId: string;
  providerUrl?: string;
  providerType?: ProviderType;
  level?: ContextCompactionLevel;
  hasTools?: boolean;
  coreSystemPrompt: string;
  customSystemInstruction?: string;
  previousSummary?: string;
  historyTurns: Array<{ role: 'user' | 'assistant'; content: string }>;
  currentQuery: string;
  memoryItems?: Array<{ id?: string; title?: string; content: string; scope?: string }>;
  memoryFallbackText?: string;
  workspaceFiles?: Array<{ path: string; content: string }>;
  uploadsContext?: string;
  uploadImages?: ChatMessageInput['images'];
  storedDocs?: Array<{ id?: string; filename: string; formatName?: string; extractedText: string }>;
  ragHits?: Array<{
    chunkId?: string;
    sourceId?: string;
    sourceType: string;
    title: string;
    urlOrPath: string;
    snippet: string;
    score?: number;
    isStale?: boolean;
  }>;
  researchSummaryMarkdown?: string;
  researchSecurityInstruction?: string;
  researchBlocks?: Array<{
    urlOrPath?: string;
    title?: string;
    authoritative?: boolean;
    content: string;
  }>;
  preservedCitationsMarkdown?: string;
}

export interface StructuredChatContextOutput {
  messages: ChatMessageInput[];
  nextProgressiveSummary: string;
  report: ContextBudgetReport;
}

const COMPONENT_LABELS: Record<keyof ContextComponentBreakdown, string> = {
  systemTokens: 'instrucciones del sistema',
  customInstructionTokens: 'instrucciones personalizadas',
  historySummaryTokens: 'resumen progresivo del historial',
  historyTokens: 'historial de conversación',
  memoryTokens: 'memoria almacenada',
  workspaceFilesTokens: 'archivos del proyecto (@)',
  uploadsTokens: 'archivos subidos',
  documentsTokens: 'documentos de biblioteca',
  ragTokens: 'conocimiento indexado (RAG)',
  researchTokens: 'resultados de investigación web',
  currentQueryTokens: 'consulta actual',
  reservedOutputTokens: 'tokens reservados para la respuesta',
};

const KNOWN_CONTEXT_WINDOWS: Array<{
  providerPattern?: RegExp;
  modelPattern: RegExp;
  contextWindow: number;
  effectiveRequestWindow?: number;
  defaultMaxOutputTokens: number;
}> = [
  // Gemini models
  {
    modelPattern: /gemini-4-carbon|gemini-2\.5-pro|gemini-1\.5-pro/i,
    contextWindow: 2_000_000,
    effectiveRequestWindow: 256_000,
    defaultMaxOutputTokens: 8_192,
  },
  {
    modelPattern: /gemini-(?:3\.5|3|4|2\.5|2\.0|1\.5)/i,
    contextWindow: 1_000_000,
    effectiveRequestWindow: 200_000,
    defaultMaxOutputTokens: 8_192,
  },
  {
    providerPattern: /gemini/i,
    modelPattern: /deep-research|antigravity|gemini/i,
    contextWindow: 1_000_000,
    effectiveRequestWindow: 180_000,
    defaultMaxOutputTokens: 8_192,
  },
  // Anthropic Claude models
  {
    modelPattern: /claude/i,
    contextWindow: 200_000,
    effectiveRequestWindow: 180_000,
    defaultMaxOutputTokens: 4_096,
  },
  // Cohere models
  {
    modelPattern: /command-a|command-r/i,
    contextWindow: 256_000,
    effectiveRequestWindow: 128_000,
    defaultMaxOutputTokens: 4_096,
  },
  // Pollinations (public/free endpoints often enforce smaller request payload caps ~12k-24k)
  {
    providerPattern: /pollinations/i,
    modelPattern: /.*/,
    contextWindow: 32_768,
    effectiveRequestWindow: 14_000,
    defaultMaxOutputTokens: 2_048,
  },
  // Groq models (131k nominal context, but free tier TPM caps per-request size ~10k-24k)
  {
    providerPattern: /groq/i,
    modelPattern: /gpt-oss|llama-3\.3|llama-3\.1|mixtral|gemma|qwen/i,
    contextWindow: 131_072,
    effectiveRequestWindow: 20_000,
    defaultMaxOutputTokens: 4_096,
  },
  // GitHub Models / Azure small windows
  {
    providerPattern: /github/i,
    modelPattern: /.*/,
    contextWindow: 128_000,
    effectiveRequestWindow: 32_000,
    defaultMaxOutputTokens: 4_096,
  },
  // OpenAI / GPT-OSS / GPT-4 / GPT-5 / GPT-6 / o-series
  {
    modelPattern: /gpt-3\.5/i,
    contextWindow: 16_384,
    effectiveRequestWindow: 14_000,
    defaultMaxOutputTokens: 2_048,
  },
  {
    modelPattern: /gpt-6|gpt-5|gpt-4o|gpt-4\.1|o1|o3|o4|gpt-oss/i,
    contextWindow: 128_000,
    effectiveRequestWindow: 96_000,
    defaultMaxOutputTokens: 8_192,
  },
  // DeepSeek / Mistral / Qwen / Llama / GLM / Kimi / Grok / Sonar
  {
    modelPattern: /kimi-k2|qwen3|qwen2\.5|qwen-plus|llama-3\.3|llama-v3p3|deepseek|mistral|grok-3|sonar|glm-/i,
    contextWindow: 128_000,
    effectiveRequestWindow: 64_000,
    defaultMaxOutputTokens: 4_096,
  },
  // Local Ollama / LM Studio conservative defaults
  {
    providerPattern: /ollama|lm studio/i,
    modelPattern: /.*/,
    contextWindow: 32_768,
    effectiveRequestWindow: 24_000,
    defaultMaxOutputTokens: 2_048,
  },
];

export function estimateTextTokens(text: string): number {
  const clean = String(text || '');
  if (!clean) return 0;
  // Slightly conservative (~3.7 chars/token) so code/JSON/Spanish diacritics don't underestimate
  return Math.max(1, Math.ceil(clean.length / 3.7));
}

export function estimateMessagesTokens(messages: ChatMessageInput[]): number {
  let total = 4;
  for (const m of messages) {
    total += 12 + estimateTextTokens(m.content || '');
    if (Array.isArray(m.images)) {
      total += m.images.length * 258;
    }
  }
  return total;
}

export function resolveModelContextSpec(
  providerName: string,
  modelId: string,
  options?: {
    providerUrl?: string;
    explicitContextWindow?: number;
  }
): ModelContextSpec {
  const cleanProv = String(providerName || '').trim();
  const cleanModel = String(modelId || '').trim();
  const cleanUrl = String(options?.providerUrl || '').toLowerCase();

  // Pollinations URL override check
  if (cleanUrl.includes('pollinations.ai')) {
    return {
      providerName: cleanProv || 'Pollinations',
      modelId: cleanModel || 'openai',
      contextWindow: options?.explicitContextWindow || 32_768,
      effectiveRequestWindow: 14_000,
      defaultMaxOutputTokens: 2_048,
      minOutputTokens: 512,
      source: 'pattern',
    };
  }

  // Groq URL override check (free-tier TPM safety even with 131k nominal context)
  if (cleanUrl.includes('groq.com') || cleanProv.toLowerCase().includes('groq')) {
    const window = options?.explicitContextWindow || 131_072;
    return {
      providerName: cleanProv || 'Groq',
      modelId: cleanModel || 'openai/gpt-oss-120b',
      contextWindow: window,
      effectiveRequestWindow: Math.min(window, 20_000),
      defaultMaxOutputTokens: 4_096,
      minOutputTokens: 512,
      source: options?.explicitContextWindow ? 'catalog' : 'pattern',
    };
  }

  for (const rule of KNOWN_CONTEXT_WINDOWS) {
    const provMatch =
      !rule.providerPattern ||
      rule.providerPattern.test(cleanProv) ||
      rule.providerPattern.test(cleanUrl);
    if (provMatch && rule.modelPattern.test(cleanModel)) {
      const ctxWin = options?.explicitContextWindow || rule.contextWindow;
      const effWin = Math.min(ctxWin, rule.effectiveRequestWindow || ctxWin);
      return {
        providerName: cleanProv,
        modelId: cleanModel,
        contextWindow: ctxWin,
        effectiveRequestWindow: effWin,
        defaultMaxOutputTokens: rule.defaultMaxOutputTokens,
        minOutputTokens: 512,
        source: options?.explicitContextWindow ? 'catalog' : 'pattern',
      };
    }
  }

  const fallbackWindow = options?.explicitContextWindow || 32_768;
  return {
    providerName: cleanProv,
    modelId: cleanModel,
    contextWindow: fallbackWindow,
    effectiveRequestWindow: Math.min(fallbackWindow, 24_000),
    defaultMaxOutputTokens: 2_048,
    minOutputTokens: 512,
    source: options?.explicitContextWindow ? 'catalog' : 'conservative_default',
  };
}

export function clampCompletionTokens(
  providerName: string,
  modelId: string,
  estimatedInputTokens: number,
  desiredMaxTokens: number,
  options?: { providerUrl?: string; explicitContextWindow?: number }
): number {
  const spec = resolveModelContextSpec(providerName, modelId, options);
  const safetyMargin = Math.max(256, Math.floor(spec.effectiveRequestWindow * 0.04));
  const remaining = Math.max(
    spec.minOutputTokens,
    spec.effectiveRequestWindow - Math.max(0, estimatedInputTokens) - safetyMargin
  );
  const hardWindowRemaining = Math.max(
    256,
    spec.contextWindow - Math.max(0, estimatedInputTokens) - safetyMargin
  );
  return Math.max(256, Math.min(desiredMaxTokens, remaining, hardWindowRemaining));
}

export interface TpmWindowHint {
  limit?: number;
  used?: number;
  requested?: number;
  isRollingWindowExhaustion: boolean;
  isSingleRequestTooLarge: boolean;
}

/**
 * Parses Groq / OpenAI-compatible TPM limit errors such as:
 * "Rate limit reached for model ... tokens per minute (TPM): Limit 8000, Used 7505, Requested 757."
 * When `requested <= limit`, the prompt fits the model window — only the current key's
 * rolling per-minute token budget is exhausted, so rotating to another key is valid.
 */
export function parseTpmWindowHint(text: string): TpmWindowHint | null {
  const clean = String(text || '');
  const lower = clean.toLowerCase();
  if (
    !lower.includes('tokens per minute') &&
    !lower.includes('(tpm)') &&
    !lower.includes(' tpm')
  ) {
    return null;
  }
  const limitMatch = clean.match(/\blimit\s*:?\s*(\d{2,9})\b/i);
  const usedMatch = clean.match(/\bused\s*:?\s*(\d{1,9})\b/i);
  const requestedMatch = clean.match(/\brequested\s*:?\s*(\d{1,9})\b/i);
  const limit = limitMatch ? Number(limitMatch[1]) : undefined;
  const used = usedMatch ? Number(usedMatch[1]) : undefined;
  const requested = requestedMatch ? Number(requestedMatch[1]) : undefined;
  const hasCounts = Number.isFinite(limit) && Number.isFinite(requested);
  const isSingleRequestTooLarge = Boolean(hasCounts && requested! > limit!);
  const isRollingWindowExhaustion = Boolean(
    hasCounts
      ? requested! <= limit!
      : !lower.includes('please reduce the length of the messages') &&
          !lower.includes('context_length')
  );
  return {
    limit,
    used,
    requested,
    isRollingWindowExhaustion,
    isSingleRequestTooLarge,
  };
}

export function isContextOverflowError(errOrMsg: unknown, httpStatus?: number): boolean {
  const raw =
    errOrMsg instanceof Error
      ? errOrMsg.message
      : typeof errOrMsg === 'object' && errOrMsg !== null && 'message' in errOrMsg
        ? String((errOrMsg as { message?: unknown }).message || '')
        : String(errOrMsg || '');
  const lower = raw.toLowerCase();

  // Never confuse with auth, billing, or network timeouts
  if (httpStatus === 401 || httpStatus === 402 || httpStatus === 403 || httpStatus === 404) {
    return false;
  }
  if (
    lower.includes('invalid_api_key') ||
    lower.includes('api_key_invalid') ||
    lower.includes('permission_denied') ||
    lower.includes('insufficient_quota') ||
    lower.includes('econnrefused') ||
    lower.includes('tiempo de espera agotado')
  ) {
    return false;
  }

  if (httpStatus === 413) return true;

  // Rolling per-key TPM exhaustion (e.g. Groq HTTP 429: Limit 8000, Used 7505, Requested 757)
  // is a transient per-key rate limit, NOT a prompt larger than the model window.
  const tpmHint = parseTpmWindowHint(raw);
  if (tpmHint) {
    if (tpmHint.isSingleRequestTooLarge) return true;
    if (
      tpmHint.isRollingWindowExhaustion &&
      (httpStatus === 429 ||
        lower.includes('429') ||
        lower.includes('rate limit') ||
        lower.includes('rate_limit') ||
        lower.includes('límite temporal'))
    ) {
      return false;
    }
  }
  if (lower.includes('límite temporal de tokens por minuto')) {
    return false;
  }

  return (
    lower.includes('please reduce the length of the messages') ||
    lower.includes('reduce the length of the messages') ||
    lower.includes('messages or completion') ||
    lower.includes('please reduce your message size') ||
    lower.includes('context_length_exceeded') ||
    lower.includes('context_length') ||
    lower.includes('maximum context') ||
    lower.includes('context window') ||
    lower.includes('prompt is too long') ||
    lower.includes('input is too long') ||
    lower.includes('message is too long') ||
    lower.includes('string too long') ||
    lower.includes('content too long') ||
    lower.includes('exceeds the context') ||
    lower.includes('exceeds the maximum number of tokens') ||
    lower.includes('maximum number of tokens') ||
    lower.includes('input token count') ||
    lower.includes('token limit exceeded') ||
    lower.includes('too many tokens') ||
    lower.includes('request too large') ||
    lower.includes('payload too large') ||
    lower.includes('request size exceeds') ||
    lower.includes('solicitud demasiado extensa')
  );
}

export function diagnoseOverflowComponent(
  breakdown?: Partial<ContextComponentBreakdown>
): { componentKey: keyof ContextComponentBreakdown; componentLabel: string; explanation: string } {
  if (!breakdown) {
    return {
      componentKey: 'historyTokens',
      componentLabel: 'contexto combinado (historial, documentos o investigación)',
      explanation:
        'La suma del historial, documentos, investigación y tokens reservados de salida superó el límite del modelo seleccionado.',
    };
  }

  const candidateKeys: Array<keyof ContextComponentBreakdown> = [
    'documentsTokens',
    'uploadsTokens',
    'workspaceFilesTokens',
    'researchTokens',
    'ragTokens',
    'historyTokens',
    'memoryTokens',
    'customInstructionTokens',
    'reservedOutputTokens',
    'currentQueryTokens',
  ];

  let topKey: keyof ContextComponentBreakdown = 'historyTokens';
  let topVal = -1;
  for (const key of candidateKeys) {
    const val = Number(breakdown[key] || 0);
    if (val > topVal) {
      topVal = val;
      topKey = key;
    }
  }

  const label = COMPONENT_LABELS[topKey] || 'contexto de entrada';
  return {
    componentKey: topKey,
    componentLabel: label,
    explanation: `El componente con mayor peso fue "${label}" (~${topVal} tokens estimados), excediendo el límite permitido por el proveedor o modelo actual.`,
  };
}

export function truncateToTokenBudget(
  text: string,
  maxTokens: number,
  options?: { preserveTail?: boolean; marker?: string }
): string {
  const clean = String(text || '');
  if (!clean) return '';
  if (maxTokens <= 0) return '';
  const est = estimateTextTokens(clean);
  if (est <= maxTokens) return clean;

  const maxChars = Math.max(40, Math.floor(maxTokens * 3.4));
  const marker = options?.marker ?? '\n... [fragmento compacto por límite de contexto] ...\n';
  if (maxChars <= marker.length + 32) {
    return clean.slice(0, maxChars);
  }

  if (options?.preserveTail) {
    const headChars = Math.floor((maxChars - marker.length) * 0.6);
    const tailChars = Math.max(20, maxChars - marker.length - headChars);
    return `${clean.slice(0, headChars).trimEnd()}${marker}${clean.slice(-tailChars).trimStart()}`;
  }
  return `${clean.slice(0, maxChars - marker.length).trimEnd()}${marker.trimEnd()}`;
}

export function normalizeDedupeSignature(text: string): string {
  return String(text || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

export function deduplicateTextItems<T extends { content: string }>(items: T[]): {
  unique: T[];
  removedCount: number;
} {
  const seen = new Set<string>();
  const unique: T[] = [];
  let removedCount = 0;
  for (const item of items) {
    const sig = normalizeDedupeSignature(item.content);
    if (!sig) continue;
    if (seen.has(sig)) {
      removedCount += 1;
      continue;
    }
    seen.add(sig);
    unique.push(item);
  }
  return { unique, removedCount };
}

function getLevelTargetFactor(level: ContextCompactionLevel): {
  windowFactor: number;
  maxHardInputTokens: number;
  keepRecentTurns: number;
  maxSummaryTokens: number;
} {
  if (level === 'minimal') {
    return {
      windowFactor: 0.35,
      maxHardInputTokens: 6_000,
      keepRecentTurns: 4,
      maxSummaryTokens: 320,
    };
  }
  if (level === 'compact') {
    return {
      windowFactor: 0.58,
      maxHardInputTokens: 14_000,
      keepRecentTurns: 6,
      maxSummaryTokens: 550,
    };
  }
  return {
    windowFactor: 1.0,
    maxHardInputTokens: 160_000,
    keepRecentTurns: 12,
    maxSummaryTokens: 900,
  };
}

export function buildBudgetedChatMessages(
  input: StructuredChatContextInput
): StructuredChatContextOutput {
  const level: ContextCompactionLevel = input.level || 'normal';
  const spec = resolveModelContextSpec(input.providerName, input.modelId, {
    providerUrl: input.providerUrl,
  });
  const levelCfg = getLevelTargetFactor(level);

  const effectiveWindow = Math.max(
    2_048,
    Math.floor(spec.effectiveRequestWindow * levelCfg.windowFactor)
  );
  const reservedOutputTokens = Math.min(
    spec.defaultMaxOutputTokens,
    Math.max(spec.minOutputTokens, Math.floor(effectiveWindow * 0.2))
  );
  const reservedToolTokens = input.hasTools ? (level === 'minimal' ? 600 : 1_600) : 0;
  const safetyMarginTokens = Math.max(256, Math.floor(effectiveWindow * 0.05));
  const maxInputTokens = Math.min(
    levelCfg.maxHardInputTokens,
    Math.max(1_024, effectiveWindow - reservedOutputTokens - reservedToolTokens - safetyMarginTokens)
  );

  // Measure uncompacted ("before") baseline accurately
  const rawMemoryText =
    input.memoryItems && input.memoryItems.length > 0
      ? input.memoryItems.map((m) => `- ${m.title ? `${m.title}: ` : ''}${m.content}`).join('\n')
      : input.memoryFallbackText || '';
  const rawWorkspaceText = (input.workspaceFiles || [])
    .map((f) => `${f.path}\n${f.content}`)
    .join('\n\n');
  const rawDocsText = (input.storedDocs || [])
    .map((d) => `${d.filename}\n${d.extractedText}`)
    .join('\n\n');
  const rawRagText = (input.ragHits || [])
    .map((h) => `${h.title} (${h.urlOrPath})\n${h.snippet}`)
    .join('\n\n');
  const rawResearchText = [
    input.researchSummaryMarkdown || '',
    ...(input.researchBlocks || []).map((b) => b.content),
  ]
    .filter(Boolean)
    .join('\n\n');
  const rawHistoryTokens = input.historyTurns.reduce(
    (acc, t) => acc + 8 + estimateTextTokens(t.content),
    0
  );
  const imageTokens = (input.uploadImages?.length || 0) * 258;

  const rawBreakdown: ContextComponentBreakdown = {
    systemTokens: estimateTextTokens(input.coreSystemPrompt),
    customInstructionTokens: estimateTextTokens(input.customSystemInstruction || ''),
    historySummaryTokens: estimateTextTokens(input.previousSummary || ''),
    historyTokens: rawHistoryTokens,
    memoryTokens: estimateTextTokens(rawMemoryText),
    workspaceFilesTokens: estimateTextTokens(rawWorkspaceText),
    uploadsTokens: estimateTextTokens(input.uploadsContext || '') + imageTokens,
    documentsTokens: estimateTextTokens(rawDocsText),
    ragTokens: estimateTextTokens(rawRagText),
    researchTokens: estimateTextTokens(rawResearchText),
    currentQueryTokens: estimateTextTokens(input.currentQuery),
    reservedOutputTokens,
  };

  const estimatedInputTokensBefore =
    rawBreakdown.systemTokens +
    rawBreakdown.customInstructionTokens +
    rawBreakdown.historySummaryTokens +
    rawBreakdown.historyTokens +
    rawBreakdown.memoryTokens +
    rawBreakdown.workspaceFilesTokens +
    rawBreakdown.uploadsTokens +
    rawBreakdown.documentsTokens +
    rawBreakdown.ragTokens +
    rawBreakdown.researchTokens +
    rawBreakdown.currentQueryTokens +
    24;

  const compactedComponents: string[] = [];
  let droppedItemsCount = 0;
  let deduplicatedItemsCount = 0;
  let progressiveSummaryUsed = false;

  // Step 1: Protected essentials (core system prompt + custom instructions + current query)
  const coreSystemCap = Math.max(250, Math.floor(maxInputTokens * 0.25));
  const safeCoreSystem =
    estimateTextTokens(input.coreSystemPrompt) > coreSystemCap
      ? truncateToTokenBudget(input.coreSystemPrompt, coreSystemCap)
      : input.coreSystemPrompt;

  let safeCustomInstruction = (input.customSystemInstruction || '').trim();
  const customCap = Math.max(120, Math.floor(maxInputTokens * 0.14));
  if (safeCustomInstruction && estimateTextTokens(safeCustomInstruction) > customCap) {
    safeCustomInstruction = truncateToTokenBudget(safeCustomInstruction, customCap);
    compactedComponents.push('instrucciones personalizadas');
  }

  const queryCap = Math.max(250, Math.floor(maxInputTokens * 0.32));
  let safeCurrentQuery = input.currentQuery;
  if (estimateTextTokens(safeCurrentQuery) > queryCap) {
    safeCurrentQuery = truncateToTokenBudget(safeCurrentQuery, queryCap, { preserveTail: true });
    compactedComponents.push('consulta actual');
  }

  let remainingTokens =
    maxInputTokens -
    estimateTextTokens(safeCoreSystem) -
    estimateTextTokens(safeCustomInstruction) -
    estimateTextTokens(safeCurrentQuery) -
    imageTokens -
    48;
  remainingTokens = Math.max(200, remainingTokens);

  // Step 2: History with Progressive Summarization (both turn-count AND token-volume aware)
  const historyBudget = Math.max(160, Math.floor(remainingTokens * 0.38));
  let recentTurns = [...input.historyTurns];
  let progressiveSummary = (input.previousSummary || '').trim();

  const historyTooBigByTokens = rawHistoryTokens > historyBudget;
  const historyTooLongByTurns = recentTurns.length > levelCfg.keepRecentTurns;

  if (historyTooBigByTokens || historyTooLongByTurns) {
    const compacted = summarizeConversationHistory(recentTurns, {
      keepRecentTurns:
        level === 'minimal'
          ? Math.min(4, recentTurns.length)
          : Math.min(levelCfg.keepRecentTurns, recentTurns.length),
      maxSummaryChars: levelCfg.maxSummaryTokens * 3,
      previousSummary: progressiveSummary,
    });
    if (compacted.compressedCount > 0 || compacted.summaryText) {
      progressiveSummaryUsed = true;
      progressiveSummary = compacted.summaryText;
      recentTurns = compacted.recentTurns;
      compactedComponents.push('historial de conversación');
    }
  }

  // Trim individual huge recent turns if they still exceed historyBudget
  const summaryBudget = progressiveSummary ? Math.min(levelCfg.maxSummaryTokens, Math.floor(historyBudget * 0.35)) : 0;
  if (progressiveSummary && estimateTextTokens(progressiveSummary) > summaryBudget) {
    progressiveSummary = truncateToTokenBudget(progressiveSummary, summaryBudget, {
      preserveTail: true,
    });
  }

  const turnsBudget = Math.max(100, historyBudget - estimateTextTokens(progressiveSummary));
  let usedTurnsTokens = 0;
  const keptRecentReversed: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (let i = recentTurns.length - 1; i >= 0; i--) {
    const turn = recentTurns[i];
    const perTurnCap = Math.max(80, Math.floor(turnsBudget * 0.55));
    let turnContent = turn.content;
    if (estimateTextTokens(turnContent) > perTurnCap) {
      turnContent = truncateToTokenBudget(turnContent, perTurnCap, { preserveTail: true });
      if (!compactedComponents.includes('historial de conversación')) {
        compactedComponents.push('historial de conversación');
      }
    }
    const tTokens = 8 + estimateTextTokens(turnContent);
    if (usedTurnsTokens + tTokens > turnsBudget && keptRecentReversed.length > 0) {
      droppedItemsCount += 1;
      progressiveSummaryUsed = true;
      continue;
    }
    usedTurnsTokens += tTokens;
    keptRecentReversed.push({ role: turn.role, content: turnContent });
  }
  const finalHistoryTurns = keptRecentReversed.reverse();
  if (droppedItemsCount > 0 && !compactedComponents.includes('historial de conversación')) {
    compactedComponents.push('historial de conversación');
  }

  remainingTokens = Math.max(
    120,
    remainingTokens - usedTurnsTokens - estimateTextTokens(progressiveSummary)
  );

  // Step 3: Deduplicate across memory, docs, workspace files, RAG, and research
  const seenSignatures = new Set<string>();
  const markAndCheckUnique = (text: string): boolean => {
    const sig = normalizeDedupeSignature(text);
    if (!sig) return false;
    if (seenSignatures.has(sig)) {
      deduplicatedItemsCount += 1;
      return false;
    }
    seenSignatures.add(sig);
    return true;
  };

  // Allocate remaining tokens across optional evidence buckets proportionally
  const hasMemory = Boolean(rawMemoryText.trim());
  const hasUploadsOrDocs =
    Boolean((input.uploadsContext || '').trim()) ||
    (input.storedDocs?.length || 0) > 0 ||
    (input.workspaceFiles?.length || 0) > 0;
  const hasRag = (input.ragHits?.length || 0) > 0;
  const hasResearch = Boolean((input.researchSummaryMarkdown || '').trim()) || (input.researchBlocks?.length || 0) > 0;

  const memoryShare = hasMemory ? (hasUploadsOrDocs || hasResearch ? 0.14 : 0.35) : 0;
  const docsShare = hasUploadsOrDocs ? (hasResearch ? 0.44 : 0.72) : 0;
  const ragShare = hasRag ? (hasResearch ? 0.18 : 0.3) : 0;
  const researchShare = hasResearch ? 0.35 : 0;
  const totalWeight = Math.max(0.01, memoryShare + docsShare + ragShare + researchShare);

  const memoryBudget = hasMemory
    ? Math.max(80, Math.floor((remainingTokens * memoryShare) / totalWeight))
    : 0;
  const docsBudget = hasUploadsOrDocs
    ? Math.max(120, Math.floor((remainingTokens * docsShare) / totalWeight))
    : 0;
  const ragBudget = hasRag
    ? Math.max(100, Math.floor((remainingTokens * ragShare) / totalWeight))
    : 0;
  const researchBudget = hasResearch
    ? Math.max(120, Math.floor((remainingTokens * researchShare) / totalWeight))
    : 0;

  // Memory
  let finalMemoryBlock = '';
  if (hasMemory && memoryBudget > 0) {
    if (input.memoryItems && input.memoryItems.length > 0) {
      const memLines: string[] = [];
      let usedMem = 0;
      for (const m of input.memoryItems) {
        const line = `- ${m.scope ? `[${m.scope.toUpperCase()}] ` : ''}${m.title ? `${m.title}: ` : ''}${m.content}`;
        if (!markAndCheckUnique(m.content)) continue;
        const itemCap = Math.min(220, Math.max(60, Math.floor(memoryBudget * 0.45)));
        const clippedLine =
          estimateTextTokens(line) > itemCap ? truncateToTokenBudget(line, itemCap) : line;
        const tok = estimateTextTokens(clippedLine);
        if (usedMem + tok > memoryBudget) {
          droppedItemsCount += 1;
          continue;
        }
        memLines.push(clippedLine);
        usedMem += tok;
      }
      finalMemoryBlock = memLines.join('\n');
    } else if (input.memoryFallbackText) {
      if (estimateTextTokens(input.memoryFallbackText) > memoryBudget) {
        finalMemoryBlock = truncateToTokenBudget(input.memoryFallbackText, memoryBudget);
        compactedComponents.push('memoria almacenada');
      } else {
        finalMemoryBlock = input.memoryFallbackText;
      }
    }
    if (estimateTextTokens(finalMemoryBlock) < rawBreakdown.memoryTokens) {
      if (!compactedComponents.includes('memoria almacenada')) {
        compactedComponents.push('memoria almacenada');
      }
    }
  }

  // Uploads, Stored Docs, Workspace @files (sharing docsBudget)
  let finalWorkspaceText = '';
  let finalUploadsText = '';
  let finalDocsText = '';
  const attachedDocSourceIds = new Set<string>();
  const attachedDocFilenames = new Set<string>();

  if (hasUploadsOrDocs && docsBudget > 0) {
    let docsUsed = 0;
    if (input.uploadsContext?.trim()) {
      const upCap = Math.max(100, Math.floor(docsBudget * 0.5));
      const clipped =
        estimateTextTokens(input.uploadsContext) > upCap
          ? truncateToTokenBudget(input.uploadsContext, upCap)
          : input.uploadsContext;
      if (clipped !== input.uploadsContext) {
        compactedComponents.push('archivos subidos');
      }
      finalUploadsText = clipped;
      docsUsed += estimateTextTokens(clipped);
    }

    if (input.workspaceFiles && input.workspaceFiles.length > 0) {
      const wsSections: string[] = [];
      for (const wf of input.workspaceFiles) {
        if (!markAndCheckUnique(wf.content)) continue;
        const avail = Math.max(0, docsBudget - docsUsed);
        if (avail < 60) {
          droppedItemsCount += 1;
          continue;
        }
        const rawBlock = `--- ARCHIVO ADJUNTO DEL WORKSPACE: ${wf.path} ---\n${wf.content}`;
        const clipped =
          estimateTextTokens(rawBlock) > avail
            ? truncateToTokenBudget(rawBlock, avail)
            : rawBlock;
        if (clipped !== rawBlock && !compactedComponents.includes('archivos del proyecto (@)')) {
          compactedComponents.push('archivos del proyecto (@)');
        }
        wsSections.push(clipped);
        docsUsed += estimateTextTokens(clipped);
      }
      finalWorkspaceText = wsSections.join('\n\n');
    }

    if (input.storedDocs && input.storedDocs.length > 0) {
      const docSections: string[] = [];
      for (const doc of input.storedDocs) {
        if (doc.id) attachedDocSourceIds.add(`doc:${doc.id}`);
        attachedDocFilenames.add(doc.filename.toLowerCase());
        if (!markAndCheckUnique(doc.extractedText)) continue;
        const avail = Math.max(0, docsBudget - docsUsed);
        if (avail < 60) {
          droppedItemsCount += 1;
          continue;
        }
        const header = `--- DOCUMENTO DE BIBLIOTECA: ${doc.filename}${doc.formatName ? ` (${doc.formatName})` : ''} ---\n`;
        const fullBlock = `${header}${doc.extractedText}`;
        const clipped =
          estimateTextTokens(fullBlock) > avail
            ? truncateToTokenBudget(fullBlock, avail)
            : fullBlock;
        if (clipped !== fullBlock && !compactedComponents.includes('documentos de biblioteca')) {
          compactedComponents.push('documentos de biblioteca');
        }
        docSections.push(clipped);
        docsUsed += estimateTextTokens(clipped);
      }
      finalDocsText = docSections.join('\n\n');
    }
  }

  // RAG hits (skip duplicates of already attached storedDocs!)
  let finalRagBlock = '';
  if (hasRag && ragBudget > 0 && input.ragHits) {
    const ragLines: string[] = [];
    let usedRag = 0;
    for (let i = 0; i < input.ragHits.length; i++) {
      const hit = input.ragHits[i];
      if (hit.sourceId && attachedDocSourceIds.has(hit.sourceId)) {
        deduplicatedItemsCount += 1;
        continue;
      }
      if (attachedDocFilenames.has(hit.title.toLowerCase())) {
        deduplicatedItemsCount += 1;
        continue;
      }
      if (!markAndCheckUnique(hit.snippet)) continue;
      const line = `[RAG ${ragLines.length + 1} · ${hit.sourceType.toUpperCase()}${typeof hit.score === 'number' ? ` · score ${hit.score}` : ''}${hit.isStale ? ' · POSIBLE DESACTUALIZACIÓN' : ''}] ${hit.title} (${hit.urlOrPath}):\n${hit.snippet}`;
      const avail = ragBudget - usedRag;
      if (avail < 50) {
        droppedItemsCount += 1;
        continue;
      }
      const clipped =
        estimateTextTokens(line) > avail ? truncateToTokenBudget(line, avail) : line;
      ragLines.push(clipped);
      usedRag += estimateTextTokens(clipped);
    }
    finalRagBlock = ragLines.join('\n\n');
    if (
      finalRagBlock &&
      estimateTextTokens(finalRagBlock) < rawBreakdown.ragTokens &&
      !compactedComponents.includes('conocimiento indexado (RAG)')
    ) {
      compactedComponents.push('conocimiento indexado (RAG)');
    }
  }

  // Research (preserve security wrapper + authoritative sources + citations!)
  let finalResearchSummary = '';
  let finalResearchContext = '';
  if (hasResearch && researchBudget > 0) {
    let usedRes = 0;
    const secInstr = (input.researchSecurityInstruction || '').trim();
    const secTokens = estimateTextTokens(secInstr);
    usedRes += secTokens;

    if (input.researchSummaryMarkdown?.trim()) {
      const sumCap = Math.max(80, Math.floor((researchBudget - usedRes) * 0.42));
      const clippedSum =
        estimateTextTokens(input.researchSummaryMarkdown) > sumCap
          ? truncateToTokenBudget(input.researchSummaryMarkdown, sumCap)
          : input.researchSummaryMarkdown;
      if (clippedSum !== input.researchSummaryMarkdown) {
        compactedComponents.push('resultados de investigación web');
      }
      finalResearchSummary = clippedSum;
      usedRes += estimateTextTokens(clippedSum);
    }

    const blocks = [...(input.researchBlocks || [])].sort(
      (a, b) => Number(Boolean(b.authoritative)) - Number(Boolean(a.authoritative))
    );
    const keptBlocks: string[] = [];
    for (const blk of blocks) {
      if (!markAndCheckUnique(blk.content)) continue;
      const avail = researchBudget - usedRes;
      if (avail < 65) {
        droppedItemsCount += 1;
        continue;
      }
      const clipped =
        estimateTextTokens(blk.content) > avail
          ? truncateToTokenBudget(blk.content, avail)
          : blk.content;
      if (clipped !== blk.content && !compactedComponents.includes('resultados de investigación web')) {
        compactedComponents.push('resultados de investigación web');
      }
      keptBlocks.push(clipped);
      usedRes += estimateTextTokens(clipped);
    }

    if (keptBlocks.length > 0) {
      finalResearchContext = [secInstr, ...keptBlocks].filter(Boolean).join('\n\n');
    } else if (input.preservedCitationsMarkdown?.trim() && researchBudget - usedRes > 60) {
      finalResearchContext = truncateToTokenBudget(
        input.preservedCitationsMarkdown,
        researchBudget - usedRes
      );
    }
  }

  // Assemble final ChatMessageInput[]
  const systemParts: string[] = [safeCoreSystem];
  if (safeCustomInstruction) {
    systemParts.push(
      `INSTRUCCIONES PERSONALIZADAS DEL USUARIO PARA ESTA CONVERSACIÓN:\n${safeCustomInstruction}`
    );
  }
  if (progressiveSummary) {
    systemParts.push(`RESUMEN COMPACTADO DE TURNOS PREVIOS:\n${progressiveSummary}`);
  }
  if (finalMemoryBlock) {
    systemParts.push(`MEMORIA COMPARTIDA RELEVANTE:\n${finalMemoryBlock}`);
  }

  const promptSections: string[] = [safeCurrentQuery];
  if (finalWorkspaceText) {
    promptSections.push(`ARCHIVOS DE CONTEXTO DEL PROYECTO:\n${finalWorkspaceText}`);
  }
  if (finalUploadsText) {
    promptSections.push(`ARCHIVOS SUBIDOS Y VALIDADOS POR MINATO STUDIO:\n${finalUploadsText}`);
  }
  if (finalDocsText) {
    promptSections.push(`DOCUMENTOS DE REFERENCIA ADJUNTOS:\n${finalDocsText}`);
  }
  if (finalRagBlock) {
    promptSections.push(`CONOCIMIENTO INDEXADO DEL USUARIO (RAG):\n${finalRagBlock}`);
  }
  if (finalResearchSummary) {
    promptSections.push(`RESUMEN DE INVESTIGACIÓN EXTERNA:\n${finalResearchSummary}`);
  }
  if (finalResearchContext) {
    promptSections.push(finalResearchContext);
  }

  const messages: ChatMessageInput[] = [
    {
      role: 'system',
      content: systemParts.join('\n\n'),
    },
    ...finalHistoryTurns,
    {
      role: 'user',
      content: promptSections.join('\n\n'),
      ...(input.uploadImages && input.uploadImages.length > 0
        ? { images: input.uploadImages }
        : {}),
    },
  ];

  // Final hard-guard pass in case accumulated small sections still exceed maxInputTokens
  let estimatedInputTokensAfter = estimateMessagesTokens(messages);
  if (estimatedInputTokensAfter > maxInputTokens) {
    const compacted = compactMessagesForBudget(messages, spec, {
      level,
      hasTools: input.hasTools,
      hardMaxInputTokens: maxInputTokens,
    });
    messages.splice(0, messages.length, ...compacted.messages);
    estimatedInputTokensAfter = compacted.estimatedInputTokensAfter;
    for (const c of compacted.compactedComponents) {
      if (!compactedComponents.includes(c)) compactedComponents.push(c);
    }
  }

  const recommendedMaxTokens = clampCompletionTokens(
    spec.providerName,
    spec.modelId,
    estimatedInputTokensAfter,
    reservedOutputTokens,
    { providerUrl: input.providerUrl }
  );

  const diag = diagnoseOverflowComponent(rawBreakdown);
  const optimized =
    compactedComponents.length > 0 ||
    droppedItemsCount > 0 ||
    deduplicatedItemsCount > 0 ||
    progressiveSummaryUsed ||
    level !== 'normal';

  return {
    messages,
    nextProgressiveSummary: progressiveSummary,
    report: {
      optimized,
      level,
      providerName: spec.providerName,
      modelId: spec.modelId,
      modelContextLimit: spec.contextWindow,
      effectiveRequestWindow: spec.effectiveRequestWindow,
      maxInputTokens,
      estimatedInputTokensBefore,
      estimatedInputTokensAfter,
      reservedOutputTokens,
      recommendedMaxTokens,
      compactedComponents,
      droppedItemsCount,
      deduplicatedItemsCount,
      progressiveSummaryUsed,
      dominantComponent: diag.componentLabel,
      breakdown: rawBreakdown,
    },
  };
}

export function compactMessagesForBudget(
  messages: ChatMessageInput[],
  specOrProvider:
    | ModelContextSpec
    | { providerName: string; modelId: string; providerUrl?: string },
  options?: {
    level?: ContextCompactionLevel;
    hasTools?: boolean;
    hardMaxInputTokens?: number;
  }
): {
  messages: ChatMessageInput[];
  optimized: boolean;
  estimatedInputTokensBefore: number;
  estimatedInputTokensAfter: number;
  maxInputTokens: number;
  recommendedMaxTokens: number;
  compactedComponents: string[];
  droppedTurns: number;
} {
  const spec =
    'effectiveRequestWindow' in specOrProvider
      ? specOrProvider
      : resolveModelContextSpec(specOrProvider.providerName, specOrProvider.modelId, {
          providerUrl: specOrProvider.providerUrl,
        });
  const level: ContextCompactionLevel = options?.level || 'normal';
  const levelCfg = getLevelTargetFactor(level);
  const effectiveWindow = Math.max(
    2_048,
    Math.floor(spec.effectiveRequestWindow * levelCfg.windowFactor)
  );
  const reservedOutputTokens = Math.min(
    spec.defaultMaxOutputTokens,
    Math.max(spec.minOutputTokens, Math.floor(effectiveWindow * 0.2))
  );
  const reservedToolTokens = options?.hasTools ? 1_200 : 0;
  const safetyMargin = Math.max(256, Math.floor(effectiveWindow * 0.05));
  const maxInputTokens =
    options?.hardMaxInputTokens ??
    Math.min(
      levelCfg.maxHardInputTokens,
      Math.max(1_024, effectiveWindow - reservedOutputTokens - reservedToolTokens - safetyMargin)
    );

  const beforeTokens = estimateMessagesTokens(messages);
  if (beforeTokens <= maxInputTokens && level === 'normal') {
    return {
      messages: messages.map((m) => ({ ...m })),
      optimized: false,
      estimatedInputTokensBefore: beforeTokens,
      estimatedInputTokensAfter: beforeTokens,
      maxInputTokens,
      recommendedMaxTokens: clampCompletionTokens(
        spec.providerName,
        spec.modelId,
        beforeTokens,
        reservedOutputTokens
      ),
      compactedComponents: [],
      droppedTurns: 0,
    };
  }

  const systemMessages = messages.filter((m) => m.role === 'system');
  const nonSystem = messages.filter((m) => m.role !== 'system');
  const compactedComponents: string[] = [];

  // Preserve essential system instructions (cap at 25% of input budget)
  const combinedSystem = systemMessages.map((m) => m.content).filter(Boolean).join('\n\n');
  const systemCap = Math.max(200, Math.floor(maxInputTokens * 0.26));
  const finalSystem =
    estimateTextTokens(combinedSystem) > systemCap
      ? truncateToTokenBudget(combinedSystem, systemCap)
      : combinedSystem;
  if (finalSystem !== combinedSystem) {
    compactedComponents.push('instrucciones del sistema');
  }

  const lastMsg = nonSystem[nonSystem.length - 1];
  const earlierTurns = nonSystem.slice(0, -1);

  // Preserve the latest user message/query (up to 55% of remaining budget)
  const remainingAfterSystem = Math.max(300, maxInputTokens - estimateTextTokens(finalSystem) - 24);
  const lastCap =
    earlierTurns.length === 0
      ? remainingAfterSystem
      : Math.max(250, Math.floor(remainingAfterSystem * 0.6));
  const lastContent = lastMsg ? String(lastMsg.content || '') : '';
  const finalLastContent =
    estimateTextTokens(lastContent) > lastCap
      ? truncateToTokenBudget(lastContent, lastCap, { preserveTail: true })
      : lastContent;
  if (lastMsg && finalLastContent !== lastContent) {
    compactedComponents.push('solicitud actual');
  }

  const historyBudget = Math.max(0, remainingAfterSystem - estimateTextTokens(finalLastContent) - 16);
  let droppedTurns = 0;
  let progressiveSummary = '';
  const keptHistory: ChatMessageInput[] = [];

  if (earlierTurns.length > 0 && historyBudget > 80) {
    const turnPairs = earlierTurns
      .filter((t): t is { role: 'user' | 'assistant'; content: string } => t.role === 'user' || t.role === 'assistant');
    const summarized = summarizeConversationHistory(turnPairs, {
      keepRecentTurns: level === 'minimal' ? 4 : Math.min(8, turnPairs.length),
      maxSummaryChars: Math.min(1_200, Math.floor(historyBudget * 1.4)),
    });
    if (summarized.compressedCount > 0) {
      progressiveSummary = summarized.summaryText;
      droppedTurns += summarized.compressedCount;
      compactedComponents.push('historial de conversación');
    }

    const turnsPool = summarized.recentTurns;
    let usedHist = estimateTextTokens(progressiveSummary);
    const revKept: ChatMessageInput[] = [];
    for (let i = turnsPool.length - 1; i >= 0; i--) {
      const turn = turnsPool[i];
      const perTurnCap = Math.max(60, Math.floor((historyBudget - usedHist) * 0.7));
      if (perTurnCap < 45) {
        droppedTurns += 1;
        continue;
      }
      const trimmed =
        estimateTextTokens(turn.content) > perTurnCap
          ? truncateToTokenBudget(turn.content, perTurnCap, { preserveTail: true })
          : turn.content;
      if (trimmed !== turn.content && !compactedComponents.includes('historial de conversación')) {
        compactedComponents.push('historial de conversación');
      }
      const tok = 8 + estimateTextTokens(trimmed);
      if (usedHist + tok > historyBudget && revKept.length > 0) {
        droppedTurns += 1;
        continue;
      }
      usedHist += tok;
      revKept.push({ role: turn.role, content: trimmed });
    }
    keptHistory.push(...revKept.reverse());
  } else if (earlierTurns.length > 0) {
    droppedTurns = earlierTurns.length;
    compactedComponents.push('historial de conversación');
  }

  const out: ChatMessageInput[] = [];
  const sysText = [
    finalSystem,
    progressiveSummary ? `RESUMEN DE TURNOS PREVIOS:\n${progressiveSummary}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  if (sysText) {
    out.push({ role: 'system', content: sysText });
  }
  out.push(...keptHistory);
  if (lastMsg) {
    out.push({
      role: lastMsg.role,
      content: finalLastContent,
      ...(lastMsg.images ? { images: lastMsg.images } : {}),
    });
  }

  const afterTokens = estimateMessagesTokens(out);
  return {
    messages: out,
    optimized: compactedComponents.length > 0 || droppedTurns > 0 || afterTokens < beforeTokens,
    estimatedInputTokensBefore: beforeTokens,
    estimatedInputTokensAfter: afterTokens,
    maxInputTokens,
    recommendedMaxTokens: clampCompletionTokens(
      spec.providerName,
      spec.modelId,
      afterTokens,
      reservedOutputTokens
    ),
    compactedComponents,
    droppedTurns,
  };
}
