import type { MemoryItem, MemoryScope, MemoryTier } from './types.ts';

export function resolveMemoryTier(scope: MemoryScope, explicitTier?: MemoryTier): MemoryTier {
  if (explicitTier) return explicitTier;
  if (scope === 'short_term' || scope === 'conversation' || scope === 'task_history') {
    return 'short_term';
  }
  if (scope === 'project') {
    return 'project';
  }
  return 'long_term';
}

const STOPWORDS = new Set([
  'de', 'la', 'el', 'en', 'y', 'o', 'a', 'los', 'las', 'un', 'una', 'unos',
  'para', 'por', 'con', 'sin', 'sobre', 'del', 'al', 'es', 'son', 'se', 'que',
  'the', 'and', 'or', 'for', 'with', 'from', 'that', 'this', 'into', 'are', 'was',
]);

export function tokenizeMemoryText(text: string): string[] {
  const raw = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  const tokens = raw.match(/[a-z0-9_.-]{2,}/g) || [];
  return tokens.filter((t) => !STOPWORDS.has(t));
}

export interface RankedMemoryResult {
  item: MemoryItem;
  score: number;
  matchedTerms: string[];
  tier: MemoryTier;
}

/**
 * Ranks memory entries with BM25 lexical relevance + tag boost + pinned weight + recency decay.
 */
export function rankMemoryItems(
  items: MemoryItem[],
  queryText = '',
  limit = 20
): RankedMemoryResult[] {
  const queryTerms = Array.from(new Set(tokenizeMemoryText(queryText)));
  const docs = items.map((item) => {
    const bodyTokens = tokenizeMemoryText(
      `${item.title} ${item.title} ${item.tags.join(' ')} ${item.content}`
    );
    const tf = new Map<string, number>();
    for (const tok of bodyTokens) {
      tf.set(tok, (tf.get(tok) || 0) + 1);
    }
    return { item, bodyTokens, tf };
  });

  const N = Math.max(1, docs.length);
  const avgLen =
    docs.reduce((acc, d) => acc + d.bodyTokens.length, 0) / N || 1;
  const df = new Map<string, number>();
  for (const term of queryTerms) {
    let count = 0;
    for (const d of docs) {
      if (d.tf.has(term)) count += 1;
    }
    df.set(term, count);
  }

  const k1 = 1.4;
  const b = 0.75;
  const nowMs = Date.now();

  const scored: RankedMemoryResult[] = docs.map((d) => {
    let bm25 = 0;
    const matchedTerms: string[] = [];
    const docLen = Math.max(1, d.bodyTokens.length);

    for (const term of queryTerms) {
      const freq = d.tf.get(term) || 0;
      if (freq === 0) continue;
      matchedTerms.push(term);
      const docFreq = df.get(term) || 0;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      const tfNorm = (freq * (k1 + 1)) / (freq + k1 * (1 - b + b * (docLen / avgLen)));
      bm25 += idf * tfNorm;
    }

    const tagSet = new Set(d.item.tags.map((t) => t.toLowerCase()));
    let tagBonus = 0;
    for (const term of queryTerms) {
      if (tagSet.has(term)) tagBonus += 1.25;
    }

    const ageHours = Math.max(
      0,
      (nowMs - Date.parse(d.item.updatedAt || d.item.createdAt || '')) / 3_600_000
    );
    const recencyBoost = Number.isFinite(ageHours) ? 1 / (1 + ageHours / 72) : 0.2;
    const pinBoost = d.item.pinned ? 2.5 : 0;
    const tier = resolveMemoryTier(d.item.scope, d.item.tier);
    const tierBonus = tier === 'project' ? 0.35 : tier === 'long_term' ? 0.25 : 0.15;

    const totalScore = bm25 * 3 + tagBonus + pinBoost + recencyBoost + tierBonus;
    return {
      item: d.item,
      score: Number(totalScore.toFixed(4)),
      matchedTerms,
      tier,
    };
  });

  scored.sort((a, b) => b.score - a.score || b.item.updatedAt.localeCompare(a.item.updatedAt));
  return scored.slice(0, Math.max(1, limit));
}

export function summarizeConversationHistory(
  turns: Array<{ role: 'user' | 'assistant'; content: string }>,
  options?: {
    keepRecentTurns?: number;
    maxSummaryChars?: number;
    maxRecentChars?: number;
    previousSummary?: string;
  }
): {
  summaryText: string;
  recentTurns: Array<{ role: 'user' | 'assistant'; content: string }>;
  compressedCount: number;
} {
  const keepRecent = Math.max(2, Math.min(24, options?.keepRecentTurns ?? 12));
  const maxSummaryChars = Math.max(400, Math.min(4800, options?.maxSummaryChars ?? 1800));
  const maxRecentChars = Math.max(2_000, options?.maxRecentChars ?? 24_000);
  const prevSummary = String(options?.previousSummary || '').trim();

  if (turns.length === 0) {
    return {
      summaryText: prevSummary.slice(0, maxSummaryChars),
      recentTurns: [],
      compressedCount: 0,
    };
  }

  // Determine how many recent turns fit within BOTH keepRecent AND maxRecentChars
  let recentChars = 0;
  let splitIdx = turns.length;
  for (let i = turns.length - 1; i >= 0; i--) {
    const countFromEnd = turns.length - i;
    if (countFromEnd > keepRecent) break;
    const len = String(turns[i].content || '').length;
    if (countFromEnd > 2 && recentChars + len > maxRecentChars) break;
    recentChars += len;
    splitIdx = i;
  }

  const older = turns.slice(0, splitIdx);
  const recentTurns = turns.slice(splitIdx);

  if (older.length === 0) {
    return {
      summaryText: prevSummary.slice(0, maxSummaryChars),
      recentTurns,
      compressedCount: 0,
    };
  }

  const bullets: string[] = [];
  const seenBullets = new Set<string>();
  if (prevSummary) {
    for (const rawLine of prevSummary.split(/\r?\n/)) {
      const cleanLine = rawLine.trim();
      if (!cleanLine) continue;
      const key = cleanLine.toLowerCase().slice(0, 120);
      if (!seenBullets.has(key)) {
        seenBullets.add(key);
        bullets.push(cleanLine);
      }
    }
  }

  for (const t of older) {
    const singleLine = String(t.content || '').replace(/\s+/g, ' ').trim();
    if (!singleLine) continue;
    const prefix = t.role === 'user' ? 'Usuario' : 'Asistente';
    const snippet = `- ${prefix}: ${singleLine.slice(0, 180)}${singleLine.length > 180 ? '…' : ''}`;
    const key = snippet.toLowerCase().slice(0, 120);
    if (!seenBullets.has(key)) {
      seenBullets.add(key);
      bullets.push(snippet);
    }
  }

  // Keep the most recent progressive summary bullets while preserving initial context line
  let joined = bullets.join('\n');
  if (joined.length > maxSummaryChars) {
    const first = bullets[0] || '';
    const keptTail: string[] = [];
    let used = first ? first.length + 2 : 0;
    for (let i = bullets.length - 1; i >= 1; i--) {
      if (used + bullets[i].length + 1 > maxSummaryChars) break;
      keptTail.unshift(bullets[i]);
      used += bullets[i].length + 1;
    }
    joined = (first ? [first, ...keptTail] : keptTail).join('\n').slice(0, maxSummaryChars);
  }

  return {
    summaryText: joined,
    recentTurns,
    compressedCount: older.length,
  };
}

