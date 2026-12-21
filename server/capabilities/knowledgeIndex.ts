import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ProviderRegistry } from '../providers.ts';
import { tokenizeResearchQuery } from './webResearch.ts';

export type KnowledgeSourceType = 'document' | 'web' | 'repo';

export interface KnowledgeChunkRecord {
  id: string;
  ownerUid: string;
  sourceId: string;
  sourceType: KnowledgeSourceType;
  title: string;
  urlOrPath: string;
  chunkIndex: number;
  text: string;
  tokens: string[];
  embedding?: number[];
  fetchedAt: string;
  publishedAt?: string;
  staleAfter?: string;
}

export interface KnowledgeSourceSummary {
  sourceId: string;
  ownerUid: string;
  sourceType: KnowledgeSourceType;
  title: string;
  urlOrPath: string;
  chunkCount: number;
  fetchedAt: string;
  publishedAt?: string;
  staleAfter?: string;
  isStale: boolean;
}

export interface KnowledgeSearchHit {
  chunkId: string;
  sourceId: string;
  sourceType: KnowledgeSourceType;
  title: string;
  urlOrPath: string;
  snippet: string;
  score: number;
  lexicalScore: number;
  semanticScore: number;
  fetchedAt: string;
  publishedAt?: string;
  isStale: boolean;
}

export function chunkTextForKnowledge(
  text: string,
  options?: { chunkChars?: number; overlapChars?: number; maxChunks?: number }
): string[] {
  const clean = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return [];
  const chunkChars = Math.max(250, Math.min(2400, options?.chunkChars ?? 900));
  const overlapChars = Math.max(0, Math.min(400, options?.overlapChars ?? 160));
  const maxChunks = Math.max(1, Math.min(60, options?.maxChunks ?? 30));

  if (clean.length <= chunkChars) return [clean];

  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < clean.length && chunks.length < maxChunks) {
    let end = Math.min(clean.length, cursor + chunkChars);
    if (end < clean.length) {
      const nl = clean.lastIndexOf('\n', end);
      const sp = clean.lastIndexOf(' ', end);
      if (nl > cursor + Math.floor(chunkChars * 0.55)) {
        end = nl;
      } else if (sp > cursor + Math.floor(chunkChars * 0.55)) {
        end = sp;
      }
    }
    const piece = clean.slice(cursor, end).trim();
    if (piece) chunks.push(piece);
    if (end >= clean.length) break;
    cursor = Math.max(cursor + 1, end - overlapChars);
  }
  return chunks;
}

function buildCharTrigramVector(text: string): Map<string, number> {
  const norm = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const vec = new Map<string, number>();
  if (norm.length < 3) return vec;
  for (let i = 0; i <= norm.length - 3; i += 1) {
    const tri = norm.slice(i, i + 3);
    vec.set(tri, (vec.get(tri) || 0) + 1);
  }
  return vec;
}

function trigramCosineSimilarity(a: Map<string, number>, b: Map<string, number>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (const [k, va] of a.entries()) {
    magA += va * va;
    const vb = b.get(k);
    if (vb) dot += va * vb;
  }
  for (const vb of b.values()) {
    magB += vb * vb;
  }
  if (magA === 0 || magB === 0) return 0;
  return dot / (Math.sqrt(magA) * Math.sqrt(magB));
}

function denseCosineSimilarity(a?: number[], b?: number[]): number {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  if (magA === 0 || magB === 0) return 0;
  return Math.max(0, dot / (Math.sqrt(magA) * Math.sqrt(magB)));
}

export class KnowledgeIndex {
  private chunks = new Map<string, KnowledgeChunkRecord>();
  private persistPath?: string;

  constructor(dataDir?: string) {
    if (dataDir) {
      this.persistPath = path.join(dataDir, 'knowledge-index.json');
      this.loadFromDisk();
    }
  }

  private loadFromDisk(): void {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.persistPath, 'utf-8')) as {
        chunks?: KnowledgeChunkRecord[];
      };
      for (const c of raw.chunks || []) {
        if (c?.id && c?.sourceId) {
          this.chunks.set(c.id, {
            ...c,
            ownerUid: c.ownerUid || 'local',
          });
        }
      }
    } catch {
      // ignore corrupted index
    }
  }

  private saveToDisk(): void {
    if (!this.persistPath) return;
    try {
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      const payload = {
        chunks: Array.from(this.chunks.values()).slice(-2500),
      };
      const tmp = `${this.persistPath}.${crypto.randomUUID().slice(0, 6)}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload), 'utf-8');
      fs.renameSync(tmp, this.persistPath);
    } catch {
      // non-fatal persist error
    }
  }

  async indexSource(params: {
    ownerUid?: string;
    sourceId: string;
    sourceType: KnowledgeSourceType;
    title: string;
    urlOrPath: string;
    text: string;
    fetchedAt?: string;
    publishedAt?: string;
    staleAfter?: string;
    providers?: ProviderRegistry;
  }): Promise<{ indexedChunks: number; usedGeminiEmbeddings: boolean }> {
    const ownerUid = params.ownerUid?.trim() || 'local';
    // Remove previous chunks for the same (ownerUid, sourceId) for clean incremental upsert
    this.removeSource(params.sourceId, ownerUid, false);

    const pieces = chunkTextForKnowledge(params.text);
    if (pieces.length === 0) {
      this.saveToDisk();
      return { indexedChunks: 0, usedGeminiEmbeddings: false };
    }

    const fetchedAt = params.fetchedAt || new Date().toISOString();
    const staleAfter =
      params.staleAfter || new Date(Date.now() + 7 * 86_400_000).toISOString();

    let embeddings: number[][] | null = null;
    if (params.providers) {
      embeddings = await params.providers.embedTexts(pieces.slice(0, 20));
    }

    for (let i = 0; i < pieces.length; i += 1) {
      const piece = pieces[i];
      const chunkId = `${ownerUid}:${params.sourceId}:${i}`;
      this.chunks.set(chunkId, {
        id: chunkId,
        ownerUid,
        sourceId: params.sourceId,
        sourceType: params.sourceType,
        title: params.title,
        urlOrPath: params.urlOrPath,
        chunkIndex: i,
        text: piece,
        tokens: tokenizeResearchQuery(`${params.title} ${piece}`),
        embedding: embeddings?.[i],
        fetchedAt,
        publishedAt: params.publishedAt,
        staleAfter,
      });
    }

    this.saveToDisk();
    return {
      indexedChunks: pieces.length,
      usedGeminiEmbeddings: Boolean(embeddings),
    };
  }

  removeSource(sourceId: string, ownerUid = 'local', persist = true): number {
    let removed = 0;
    for (const [id, chunk] of this.chunks.entries()) {
      if (chunk.sourceId === sourceId && chunk.ownerUid === ownerUid) {
        this.chunks.delete(id);
        removed += 1;
      }
    }
    if (persist && removed > 0) this.saveToDisk();
    return removed;
  }

  listSources(ownerUid = 'local'): KnowledgeSourceSummary[] {
    const grouped = new Map<string, KnowledgeSourceSummary>();
    const now = Date.now();
    for (const chunk of this.chunks.values()) {
      if (chunk.ownerUid !== ownerUid) continue;
      const existing = grouped.get(chunk.sourceId);
      const isStale = Boolean(chunk.staleAfter && Date.parse(chunk.staleAfter) < now);
      if (!existing) {
        grouped.set(chunk.sourceId, {
          sourceId: chunk.sourceId,
          ownerUid: chunk.ownerUid,
          sourceType: chunk.sourceType,
          title: chunk.title,
          urlOrPath: chunk.urlOrPath,
          chunkCount: 1,
          fetchedAt: chunk.fetchedAt,
          publishedAt: chunk.publishedAt,
          staleAfter: chunk.staleAfter,
          isStale,
        });
      } else {
        existing.chunkCount += 1;
      }
    }
    return Array.from(grouped.values()).sort((a, b) =>
      b.fetchedAt.localeCompare(a.fetchedAt)
    );
  }

  async search(
    query: string,
    options?: {
      ownerUid?: string;
      sourceTypes?: KnowledgeSourceType[];
      excludeSourceIds?: string[];
      limit?: number;
      maxTotalChars?: number;
      providers?: ProviderRegistry;
    }
  ): Promise<KnowledgeSearchHit[]> {
    const ownerUid = options?.ownerUid?.trim() || 'local';
    const limit = Math.max(1, Math.min(20, options?.limit ?? 6));
    const maxTotalChars = Math.max(400, options?.maxTotalChars ?? 4_000);
    const excluded = new Set(options?.excludeSourceIds || []);
    const qTokens = tokenizeResearchQuery(query);
    const qTrigrams = buildCharTrigramVector(query);

    const candidates = Array.from(this.chunks.values()).filter(
      (c) =>
        c.ownerUid === ownerUid &&
        !excluded.has(c.sourceId) &&
        (!options?.sourceTypes?.length || options.sourceTypes.includes(c.sourceType))
    );
    if (candidates.length === 0) return [];

    let queryEmbedding: number[] | undefined;
    const hasDenseChunks = candidates.some((c) => Array.isArray(c.embedding) && c.embedding.length > 0);
    if (hasDenseChunks && options?.providers) {
      const embRes = await options.providers.embedTexts([query]);
      queryEmbedding = embRes?.[0];
    }

    const now = Date.now();
    const scored: KnowledgeSearchHit[] = [];
    for (const chunk of candidates) {
      let overlap = 0;
      const chunkTokenSet = new Set(chunk.tokens);
      for (const t of qTokens) {
        if (chunkTokenSet.has(t)) overlap += 1;
        else if (chunk.text.toLowerCase().includes(t)) overlap += 0.6;
      }
      const lexicalScore =
        qTokens.length > 0 ? Math.min(1, overlap / Math.max(1, qTokens.length)) : 0;

      const denseSim =
        queryEmbedding && chunk.embedding
          ? denseCosineSimilarity(queryEmbedding, chunk.embedding)
          : 0;
      const trigramSim = trigramCosineSimilarity(
        qTrigrams,
        buildCharTrigramVector(`${chunk.title} ${chunk.text}`)
      );
      const semanticScore = Math.max(denseSim, trigramSim);
      const combined = Number((lexicalScore * 0.62 + semanticScore * 0.38).toFixed(4));
      if (combined <= 0.04) continue;

      scored.push({
        chunkId: chunk.id,
        sourceId: chunk.sourceId,
        sourceType: chunk.sourceType,
        title: chunk.title,
        urlOrPath: chunk.urlOrPath,
        snippet: chunk.text.slice(0, 800),
        score: combined,
        lexicalScore: Number(lexicalScore.toFixed(4)),
        semanticScore: Number(semanticScore.toFixed(4)),
        fetchedAt: chunk.fetchedAt,
        publishedAt: chunk.publishedAt,
        isStale: Boolean(chunk.staleAfter && Date.parse(chunk.staleAfter) < now),
      });
    }

    scored.sort((a, b) => b.score - a.score);

    const seenSnippets = new Set<string>();
    const perSourceCount = new Map<string, number>();
    const selected: KnowledgeSearchHit[] = [];
    let usedChars = 0;

    for (const hit of scored) {
      const normSig = hit.snippet.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 180);
      if (seenSnippets.has(normSig)) continue;
      const srcCount = perSourceCount.get(hit.sourceId) || 0;
      if (srcCount >= 2 && selected.length >= 2) continue;
      if (usedChars + hit.snippet.length > maxTotalChars && selected.length > 0) continue;

      seenSnippets.add(normSig);
      perSourceCount.set(hit.sourceId, srcCount + 1);
      selected.push(hit);
      usedChars += hit.snippet.length;
      if (selected.length >= limit) break;
    }

    return selected;
  }
}
