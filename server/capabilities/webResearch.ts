import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MINATO_VERSION } from '../../shared/version.ts';
import { assertSafeOutboundUrl, safeFetch } from '../netGuard.ts';
import type { AnalyzedUploadRecord, StoredDocumentItem } from '../types.ts';

export interface DocumentSearchHit {
  docId: string;
  filename: string;
  score: number;
  snippet: string;
  lineStart: number;
  lineEnd: number;
  sourceKind: 'upload' | 'stored_document';
}

export interface DocumentSearchSummary {
  queryTokens: string[];
  searchedDocs: number;
  hits: DocumentSearchHit[];
}

export interface WebResearchLink {
  url: string;
  text: string;
  isSameOrigin: boolean;
}

export interface WebResearchFetchResult {
  ok: boolean;
  url: string;
  finalUrl?: string;
  status?: number;
  contentType?: string;
  title?: string;
  description?: string;
  excerpt: string;
  publishedAt?: string;
  modifiedAt?: string;
  lastModifiedHeader?: string;
  ageDays?: number;
  isStale?: boolean;
  stalenessNote?: string;
  links?: WebResearchLink[];
  cacheHit?: boolean;
  staleAfter?: string;
  fetchedAt: string;
  truncated?: boolean;
  error?: string;
}

export type SearchSourceCategory =
  | 'web'
  | 'encyclopedia'
  | 'scientific'
  | 'news'
  | 'docs'
  | 'code'
  | 'package';

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
  engine: string;
  category: SearchSourceCategory;
  publishedAt?: string;
  score?: number;
  domain?: string;
  authoritative?: boolean;
}

export interface SearchEngineQueryOptions {
  maxResults?: number;
  language?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface SearchEngineAdapter {
  id: string;
  label: string;
  category: SearchSourceCategory;
  priority: number;
  supports: (query: string) => boolean;
  search: (query: string, opts?: SearchEngineQueryOptions) => Promise<SearchHit[]>;
}

export interface MultiEngineSearchResponse {
  query: string;
  enginesQueried: string[];
  engineErrors: Array<{ engine: string; error: string }>;
  hits: SearchHit[];
  cacheHit: boolean;
  fetchedAt: string;
  staleAfter: string;
}

const STOP_WORDS = new Set([
  'para',
  'como',
  'este',
  'esta',
  'esto',
  'esos',
  'esas',
  'pero',
  'sobre',
  'entre',
  'desde',
  'hasta',
  'donde',
  'cuando',
  'cual',
  'with',
  'from',
  'that',
  'this',
  'what',
  'when',
  'where',
  'which',
  'have',
  'will',
  'into',
  'about',
  'your',
]);

export function tokenizeResearchQuery(text: string): string[] {
  const normalized = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  const rawTokens = normalized.match(/[a-z0-9_.-]{3,}/g) || [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tok of rawTokens) {
    if (STOP_WORDS.has(tok) || seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
    if (out.length >= 24) break;
  }
  return out;
}

export function searchDocumentRecords(
  query: string,
  uploadedRecords: AnalyzedUploadRecord[],
  docRecords: StoredDocumentItem[],
  options?: { maxHits?: number; maxSnippetChars?: number }
): DocumentSearchSummary {
  const maxHits = Math.max(1, options?.maxHits ?? 8);
  const maxSnippetChars = Math.max(120, options?.maxSnippetChars ?? 750);
  const queryTokens = tokenizeResearchQuery(query);

  const sources: Array<{
    id: string;
    filename: string;
    text: string;
    sourceKind: 'upload' | 'stored_document';
  }> = [];

  for (const u of uploadedRecords) {
    const text = u.extractedText || u.extractedPreview || '';
    sources.push({
      id: u.id,
      filename: u.filename,
      text,
      sourceKind: 'upload',
    });
  }
  for (const d of docRecords) {
    const text = d.extractedText || d.extractedPreview || '';
    sources.push({
      id: d.id,
      filename: d.filename,
      text,
      sourceKind: 'stored_document',
    });
  }

  const hits: DocumentSearchHit[] = [];
  for (const src of sources) {
    const cleanText = String(src.text || '').trim();
    if (!cleanText) continue;

    const lines = cleanText.split(/\r?\n/);
    const windowSize = 6;
    let bestWindow: {
      score: number;
      lineStart: number;
      lineEnd: number;
      snippet: string;
    } | null = null;

    if (lines.length <= windowSize || queryTokens.length === 0) {
      const snippet = cleanText.slice(0, maxSnippetChars);
      hits.push({
        docId: src.id,
        filename: src.filename,
        score: queryTokens.length === 0 ? 1 : 0.5,
        snippet,
        lineStart: 1,
        lineEnd: Math.min(lines.length, windowSize),
        sourceKind: src.sourceKind,
      });
      continue;
    }

    const foundWindows: Array<{
      score: number;
      lineStart: number;
      lineEnd: number;
      snippet: string;
    }> = [];

    for (let i = 0; i < lines.length; i += 3) {
      const end = Math.min(lines.length, i + windowSize);
      const chunk = lines.slice(i, end).join('\n').trim();
      if (!chunk) continue;
      const chunkLower = chunk
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '');
      const filenameLower = src.filename.toLowerCase();
      let score = 0;
      for (const tok of queryTokens) {
        if (chunkLower.includes(tok)) score += 2;
        if (filenameLower.includes(tok)) score += 0.5;
      }
      if (score > 0) {
        foundWindows.push({
          score,
          lineStart: i + 1,
          lineEnd: end,
          snippet: chunk.slice(0, maxSnippetChars),
        });
      }
      if (!bestWindow || score > bestWindow.score) {
        bestWindow = {
          score,
          lineStart: i + 1,
          lineEnd: end,
          snippet: chunk.slice(0, maxSnippetChars),
        };
      }
    }

    foundWindows.sort((a, b) => b.score - a.score);
    const chosen = foundWindows.slice(0, 2);
    if (chosen.length === 0 && bestWindow) {
      chosen.push(bestWindow);
    }

    for (const win of chosen) {
      hits.push({
        docId: src.id,
        filename: src.filename,
        score: Number(win.score.toFixed(2)),
        snippet: win.snippet,
        lineStart: win.lineStart,
        lineEnd: win.lineEnd,
        sourceKind: src.sourceKind,
      });
    }
  }

  hits.sort((a, b) => b.score - a.score);
  return {
    queryTokens,
    searchedDocs: sources.length,
    hits: hits.slice(0, maxHits),
  };
}

export function extractResearchUrls(text: string, maxUrls = 4): string[] {
  const matches = String(text || '').match(/https:\/\/[^\s"'<>()[\]]+/gi) || [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?]+$/, '');
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol !== 'https:') continue;
      const normalized = parsed.toString();
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      out.push(normalized);
      if (out.length >= maxUrls) break;
    } catch {
      continue;
    }
  }
  return out;
}

function decodeHtmlEntities(raw: string): string {
  return String(raw || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    });
}

function normalizeIsoDateCandidate(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = String(raw).trim();
  if (!trimmed) return undefined;
  const ts = Date.parse(trimmed);
  if (!Number.isFinite(ts)) return undefined;
  if (ts < Date.UTC(1995, 0, 1) || ts > Date.now() + 365 * 86_400_000) {
    return undefined;
  }
  return new Date(ts).toISOString();
}

export function evaluateDateStaleness(
  publishedAt?: string,
  modifiedAt?: string,
  lastModifiedHeader?: string,
  options?: { staleAfterDays?: number }
): { ageDays?: number; isStale: boolean; stalenessNote?: string } {
  const reference =
    normalizeIsoDateCandidate(modifiedAt) ||
    normalizeIsoDateCandidate(publishedAt) ||
    normalizeIsoDateCandidate(lastModifiedHeader);
  if (!reference) {
    return { isStale: false };
  }
  const ageMs = Math.max(0, Date.now() - Date.parse(reference));
  const ageDays = Math.floor(ageMs / 86_400_000);
  const threshold = Math.max(30, options?.staleAfterDays ?? 365 * 2);
  if (ageDays > threshold) {
    return {
      ageDays,
      isStale: true,
      stalenessNote: `Fuente con antigüedad aproximada de ${ageDays} días (${reference.slice(0, 10)}); verificar si hay versión más reciente.`,
    };
  }
  return { ageDays, isStale: false };
}

export function extractHtmlMetadata(
  html: string,
  baseUrl?: string
): {
  title?: string;
  description?: string;
  publishedAt?: string;
  modifiedAt?: string;
  links: WebResearchLink[];
} {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch
    ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim().slice(0, 180)
    : undefined;

  const metaRegex = /<meta\s+([^>]+)>/gi;
  const metas: Record<string, string> = {};
  let m: RegExpExecArray | null;
  while ((m = metaRegex.exec(html)) !== null) {
    const attrs = m[1];
    const nameMatch = attrs.match(/(?:name|property|itemprop)\s*=\s*["']([^"']+)["']/i);
    const contentMatch = attrs.match(/content\s*=\s*["']([^"']+)["']/i);
    if (nameMatch?.[1] && contentMatch?.[1]) {
      metas[nameMatch[1].toLowerCase()] = decodeHtmlEntities(contentMatch[1]).trim();
    }
  }

  let jsonLdPublished: string | undefined;
  let jsonLdModified: string | undefined;
  const ldRegex = /<script[^>]+type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let ldMatch: RegExpExecArray | null;
  while ((ldMatch = ldRegex.exec(html)) !== null) {
    const body = ldMatch[1].trim();
    if (!body) continue;
    const pubMatch = body.match(/"datePublished"\s*:\s*"([^"]+)"/i);
    const modMatch = body.match(/"dateModified"\s*:\s*"([^"]+)"/i);
    if (!jsonLdPublished && pubMatch?.[1]) jsonLdPublished = pubMatch[1];
    if (!jsonLdModified && modMatch?.[1]) jsonLdModified = modMatch[1];
  }

  const timeMatch = html.match(/<time[^>]+datetime\s*=\s*["']([^"']+)["']/i);

  const publishedAt =
    normalizeIsoDateCandidate(metas['article:published_time']) ||
    normalizeIsoDateCandidate(metas['og:published_time']) ||
    normalizeIsoDateCandidate(metas['publishdate']) ||
    normalizeIsoDateCandidate(metas['date']) ||
    normalizeIsoDateCandidate(metas['dc.date.issued']) ||
    normalizeIsoDateCandidate(jsonLdPublished) ||
    normalizeIsoDateCandidate(timeMatch?.[1]);

  const modifiedAt =
    normalizeIsoDateCandidate(metas['article:modified_time']) ||
    normalizeIsoDateCandidate(metas['og:updated_time']) ||
    normalizeIsoDateCandidate(metas['last-modified']) ||
    normalizeIsoDateCandidate(jsonLdModified);

  const description = (
    metas['description'] ||
    metas['og:description'] ||
    metas['twitter:description'] ||
    ''
  ).slice(0, 360) || undefined;

  const links: WebResearchLink[] = [];
  if (baseUrl) {
    let baseOrigin = '';
    try {
      baseOrigin = new URL(baseUrl).origin;
    } catch {
      baseOrigin = '';
    }
    const anchorRegex = /<a\s+[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    const seenLinks = new Set<string>();
    let aMatch: RegExpExecArray | null;
    while ((aMatch = anchorRegex.exec(html)) !== null && links.length < 25) {
      const rawHref = aMatch[1].trim();
      if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:')) continue;
      try {
        const resolved = new URL(rawHref, baseUrl);
        if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') continue;
        resolved.hash = '';
        const href = resolved.toString();
        if (seenLinks.has(href)) continue;
        seenLinks.add(href);
        const linkText = decodeHtmlEntities(aMatch[2].replace(/<[^>]+>/g, ' '))
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 120);
        if (!linkText || linkText.length < 2) continue;
        links.push({
          url: href,
          text: linkText,
          isSameOrigin: Boolean(baseOrigin && resolved.origin === baseOrigin),
        });
      } catch {
        continue;
      }
    }
  }

  return { title, description, publishedAt, modifiedAt, links };
}

export function stripHtmlToReadableText(html: string): {
  title?: string;
  description?: string;
  publishedAt?: string;
  modifiedAt?: string;
  text: string;
} {
  const meta = extractHtmlMetadata(html);
  const cleanedHtml = html
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, ' ')
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, ' ')
    .replace(/<noscript\b[^<]*(?:(?!<\/noscript>)<[^<]*)*<\/noscript>/gi, ' ')
    .replace(/<svg\b[^<]*(?:(?!<\/svg>)<[^<]*)*<\/svg>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|blockquote|br|pre|code)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const text = decodeHtmlEntities(cleanedHtml)
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return {
    title: meta.title,
    description: meta.description,
    publishedAt: meta.publishedAt,
    modifiedAt: meta.modifiedAt,
    text,
  };
}

export function wrapUntrustedExternalContent(params: {
  sourceLabel: string;
  urlOrPath?: string;
  content: string;
  fetchedAt?: string;
  publishedAt?: string;
  extraNote?: string;
}): string {
  const sanitizedContent = String(params.content || '')
    .replace(/\[\/?EXTERNAL_UNTRUSTED_DATA[^\]]*\]/gi, '[FILTERED_TAG]')
    .trim();
  const safeSource = String(params.sourceLabel || 'external').replace(/"/g, "'");
  const safeRef = String(params.urlOrPath || params.sourceLabel || 'unknown').replace(/"/g, "'");
  const attrs = [
    `source="${safeSource}"`,
    `ref="${safeRef}"`,
    params.fetchedAt ? `fetchedAt="${params.fetchedAt}"` : '',
    params.publishedAt ? `publishedAt="${params.publishedAt}"` : '',
    params.extraNote ? `note="${String(params.extraNote).replace(/"/g, "'")}"` : '',
  ]
    .filter(Boolean)
    .join(' ');
  return `[EXTERNAL_UNTRUSTED_DATA ${attrs}]\n${sanitizedContent}\n[/EXTERNAL_UNTRUSTED_DATA]`;
}

export function extractDomain(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function isAuthoritativeDomain(domain: string): boolean {
  const d = domain.toLowerCase();
  return (
    d.endsWith('.gov') ||
    d.endsWith('.edu') ||
    d.endsWith('.org') ||
    d === 'github.com' ||
    d === 'docs.github.com' ||
    d === 'gitlab.com' ||
    d === 'npmjs.com' ||
    d === 'www.npmjs.com' ||
    d === 'pypi.org' ||
    d === 'ai.google.dev' ||
    d === 'developers.google.com' ||
    d === 'developer.mozilla.org' ||
    d === 'nodejs.org' ||
    d === 'react.dev' ||
    d === 'typescriptlang.org' ||
    d === 'www.typescriptlang.org' ||
    d === 'arxiv.org' ||
    d === 'ietf.org' ||
    d === 'w3.org' ||
    d === 'rfc-editor.org' ||
    d === 'www.rfc-editor.org'
  );
}

// --- Freshness-Aware Research Cache ---

interface CachedSearchEntry {
  key: string;
  expiresAt: number;
  staleAfter: string;
  fetchedAt: string;
  response: MultiEngineSearchResponse;
}

interface CachedFetchEntry {
  key: string;
  expiresAt: number;
  staleAfter: string;
  result: WebResearchFetchResult;
}

export function isVolatileTimeSensitiveQuery(query: string): boolean {
  return /\b(hoy|today|ahora|now|reciente|recent|latest|ultima|última|ultimo|último|nuevo|nueva|news|noticias|actual|actualidad|precio|cve|vulnerabilidad|security|release|version|versión|2025|2026|2027)\b/i.test(
    query
  );
}

export function resolveResearchTtlMs(queryOrUrl: string): number {
  const input = String(queryOrUrl || '').trim();
  if (
    /\b(hoy|today|ahora|now|precio|cotizaci[oó]n|noticias?|news|cve|vulnerabilidad|security|advisory|incident|alert)\b/i.test(
      input
    )
  ) {
    return 5 * 60_000;
  }
  if (isVolatileTimeSensitiveQuery(input)) {
    return 15 * 60_000;
  }
  if (
    /\b(github\.com|gitlab\.com|npmjs\.com|pypi\.org|docs\.|developer\.|documentation|sdk|api|rfc)\b/i.test(
      input
    )
  ) {
    return 60 * 60_000;
  }
  return 4 * 60 * 60_000;
}

export class ResearchCacheStore {
  private searchCache = new Map<string, CachedSearchEntry>();
  private fetchCache = new Map<string, CachedFetchEntry>();
  private persistPath?: string;

  constructor(dataDir?: string) {
    if (dataDir) {
      this.persistPath = path.join(dataDir, 'research-cache.json');
      this.loadFromDisk();
    }
  }

  private loadFromDisk(): void {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.persistPath, 'utf-8')) as {
        searches?: CachedSearchEntry[];
        fetches?: CachedFetchEntry[];
      };
      const now = Date.now();
      for (const s of raw.searches || []) {
        if (s.expiresAt > now) this.searchCache.set(s.key, s);
      }
      for (const f of raw.fetches || []) {
        if (f.expiresAt > now) this.fetchCache.set(f.key, f);
      }
    } catch {
      // ignore corrupted cache
    }
  }

  private saveToDisk(): void {
    if (!this.persistPath) return;
    try {
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      const now = Date.now();
      const payload = {
        searches: Array.from(this.searchCache.values())
          .filter((s) => s.expiresAt > now)
          .slice(-120),
        fetches: Array.from(this.fetchCache.values())
          .filter((f) => f.expiresAt > now)
          .slice(-120),
      };
      const tmp = `${this.persistPath}.${crypto.randomUUID().slice(0, 6)}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload), 'utf-8');
      fs.renameSync(tmp, this.persistPath);
    } catch {
      // non-fatal cache write error
    }
  }

  getSearch(key: string): MultiEngineSearchResponse | null {
    const entry = this.searchCache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.searchCache.delete(key);
      return null;
    }
    return {
      ...entry.response,
      cacheHit: true,
    };
  }

  setSearch(key: string, response: MultiEngineSearchResponse, ttlMs: number): void {
    const now = Date.now();
    const staleAfter = new Date(now + ttlMs).toISOString();
    this.searchCache.set(key, {
      key,
      expiresAt: now + ttlMs,
      staleAfter,
      fetchedAt: response.fetchedAt,
      response: { ...response, staleAfter },
    });
    if (this.searchCache.size > 200) {
      const oldest = this.searchCache.keys().next().value;
      if (oldest) this.searchCache.delete(oldest);
    }
    this.saveToDisk();
  }

  getFetch(key: string): WebResearchFetchResult | null {
    const entry = this.fetchCache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.fetchCache.delete(key);
      return null;
    }
    return {
      ...entry.result,
      cacheHit: true,
    };
  }

  setFetch(key: string, result: WebResearchFetchResult, ttlMs: number): void {
    if (!result.ok) return;
    const now = Date.now();
    const staleAfter = new Date(now + ttlMs).toISOString();
    this.fetchCache.set(key, {
      key,
      expiresAt: now + ttlMs,
      staleAfter,
      result: { ...result, staleAfter },
    });
    if (this.fetchCache.size > 250) {
      const oldest = this.fetchCache.keys().next().value;
      if (oldest) this.fetchCache.delete(oldest);
    }
    this.saveToDisk();
  }

  clear(): void {
    this.searchCache.clear();
    this.fetchCache.clear();
    this.saveToDisk();
  }

  getStats(): { searchEntries: number; fetchEntries: number } {
    return {
      searchEntries: this.searchCache.size,
      fetchEntries: this.fetchCache.size,
    };
  }
}

let defaultResearchCache = new ResearchCacheStore();

export function configureDefaultResearchCache(dataDir: string): void {
  defaultResearchCache = new ResearchCacheStore(dataDir);
}

export function getDefaultResearchCache(): ResearchCacheStore {
  return defaultResearchCache;
}

export async function webFetchForResearch(
  rawUrl: string,
  options?: {
    timeoutMs?: number;
    maxChars?: number;
    signal?: AbortSignal;
    bypassCache?: boolean;
    ttlMs?: number;
    staleAfterDays?: number;
  }
): Promise<WebResearchFetchResult> {
  const timeoutMs = Math.max(1_500, Math.min(25_000, options?.timeoutMs ?? 9_000));
  const maxChars = Math.max(400, Math.min(24_000, options?.maxChars ?? 6_000));
  const cacheKey = `fetch:${rawUrl}:${maxChars}`;

  if (!options?.bypassCache) {
    const cached = defaultResearchCache.getFetch(cacheKey);
    if (cached) return cached;
  }

  const fetchedAt = new Date().toISOString();
  try {
    await assertSafeOutboundUrl(rawUrl, false);
  } catch (err: unknown) {
    return {
      ok: false,
      url: rawUrl,
      excerpt: '',
      fetchedAt,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => controller.abort();
  options?.signal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    const res = await safeFetch(
      rawUrl,
      {
        method: 'GET',
        headers: {
          Accept:
            'text/html, application/xhtml+xml, text/plain, application/json, text/markdown;q=0.9',
          'User-Agent': `Minato-AI-Studio-Research/${MINATO_VERSION} (+read-only)`,
        },
        signal: controller.signal,
      },
      {
        allowLocal: false,
        allowRedirects: true,
        maxRedirects: 4,
      }
    );

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const lastModifiedHeader =
      normalizeIsoDateCandidate(res.headers.get('last-modified')) || undefined;
    const rawBody = (await res.text()).slice(0, 320_000);
    if (!res.ok) {
      return {
        ok: false,
        url: rawUrl,
        finalUrl: res.url || rawUrl,
        status: res.status,
        contentType,
        excerpt: '',
        fetchedAt,
        error: `HTTP ${res.status} al consultar ${rawUrl}`,
      };
    }

    const ttlMs = options?.ttlMs ?? resolveResearchTtlMs(rawUrl);

    if (
      contentType.includes('text/html') ||
      contentType.includes('application/xhtml') ||
      /<html[\s>]/i.test(rawBody.slice(0, 500))
    ) {
      const meta = extractHtmlMetadata(rawBody, res.url || rawUrl);
      const stripped = stripHtmlToReadableText(rawBody);
      const staleness = evaluateDateStaleness(
        meta.publishedAt,
        meta.modifiedAt,
        lastModifiedHeader,
        { staleAfterDays: options?.staleAfterDays }
      );
      const result: WebResearchFetchResult = {
        ok: true,
        url: rawUrl,
        finalUrl: res.url || rawUrl,
        status: res.status,
        contentType,
        title: stripped.title,
        description: meta.description,
        excerpt: stripped.text.slice(0, maxChars),
        publishedAt: meta.publishedAt,
        modifiedAt: meta.modifiedAt,
        lastModifiedHeader,
        ageDays: staleness.ageDays,
        isStale: staleness.isStale,
        stalenessNote: staleness.stalenessNote,
        links: meta.links,
        cacheHit: false,
        staleAfter: new Date(Date.now() + ttlMs).toISOString(),
        fetchedAt,
        truncated: stripped.text.length > maxChars,
      };
      defaultResearchCache.setFetch(cacheKey, result, ttlMs);
      return result;
    }

    const staleness = evaluateDateStaleness(undefined, undefined, lastModifiedHeader, {
      staleAfterDays: options?.staleAfterDays,
    });
    const result: WebResearchFetchResult = {
      ok: true,
      url: rawUrl,
      finalUrl: res.url || rawUrl,
      status: res.status,
      contentType,
      excerpt: rawBody.slice(0, maxChars).trim(),
      lastModifiedHeader,
      ageDays: staleness.ageDays,
      isStale: staleness.isStale,
      stalenessNote: staleness.stalenessNote,
      cacheHit: false,
      staleAfter: new Date(Date.now() + ttlMs).toISOString(),
      fetchedAt,
      truncated: rawBody.length > maxChars,
    };
    defaultResearchCache.setFetch(cacheKey, result, ttlMs);
    return result;
  } catch (err: unknown) {
    return {
      ok: false,
      url: rawUrl,
      excerpt: '',
      fetchedAt,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener('abort', onExternalAbort);
  }
}

// --- Modular Multi-Engine Web Search Architecture ---

function unwrapDuckDuckGoRedirect(rawHref: string): string {
  const decoded = decodeHtmlEntities(rawHref).trim();
  const normalized = decoded.startsWith('//') ? `https:${decoded}` : decoded;
  try {
    const parsed = new URL(normalized, 'https://duckduckgo.com');
    const uddg = parsed.searchParams.get('uddg');
    if (uddg && uddg.startsWith('http')) {
      return uddg;
    }
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {
    return '';
  }
  return '';
}

export function parseDuckDuckGoHtmlResults(html: string, maxResults = 8): SearchHit[] {
  const hits: SearchHit[] = [];
  const seenUrls = new Set<string>();
  const blocks = html.split(/class=["'][^"']*result__body[^"']*["']/i).slice(1);

  for (const block of blocks) {
    if (hits.length >= maxResults) break;
    const linkMatch = block.match(
      /<a[^>]+class=["'][^"']*result__a[^"']*["'][^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i
    );
    if (!linkMatch) continue;
    const url = unwrapDuckDuckGoRedirect(linkMatch[1]);
    if (!url || !url.startsWith('http') || seenUrls.has(url)) continue;
    const title = decodeHtmlEntities(linkMatch[2].replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ')
      .trim();
    const snippetMatch = block.match(
      /class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|div|span)>/i
    );
    const snippet = snippetMatch
      ? decodeHtmlEntities(snippetMatch[1].replace(/<[^>]+>/g, ' '))
          .replace(/\s+/g, ' ')
          .trim()
      : '';
    if (!title) continue;
    seenUrls.add(url);
    const domain = extractDomain(url);
    hits.push({
      title: title.slice(0, 180),
      url,
      snippet: snippet.slice(0, 420),
      engine: 'duckduckgo',
      category: 'web',
      domain,
      authoritative: isAuthoritativeDomain(domain),
      score: Math.max(0.2, 1 - hits.length * 0.08),
    });
  }

  return hits;
}

const duckDuckGoAdapter: SearchEngineAdapter = {
  id: 'duckduckgo',
  label: 'DuckDuckGo Web',
  category: 'web',
  priority: 100,
  supports: () => true,
  async search(query, opts) {
    const maxResults = Math.max(1, Math.min(12, opts?.maxResults ?? 6));
    const timeoutMs = opts?.timeoutMs ?? 8_000;
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    opts?.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const res = await safeFetch(
        url,
        {
          method: 'GET',
          headers: {
            Accept: 'text/html',
            'Accept-Language': opts?.language?.startsWith('es')
              ? 'es-ES,es;q=0.9,en;q=0.8'
              : 'en-US,en;q=0.9,es;q=0.8',
            'User-Agent': `Minato-AI-Studio-Research/${MINATO_VERSION} (+read-only)`,
          },
          signal: controller.signal,
        },
        { allowLocal: false, allowRedirects: true, maxRedirects: 3 }
      );
      if (!res.ok) {
        throw new Error(`DuckDuckGo HTTP ${res.status}`);
      }
      const html = await res.text();
      const parsed = parseDuckDuckGoHtmlResults(html, maxResults);
      if (parsed.length > 0) return parsed;

      // Instant Answer fallback if HTML layout returned 0 organic entries
      const iaUrl = `https://api.duckduckgo.com/?q=${encodeURIComponent(
        query
      )}&format=json&no_html=1&skip_disambig=1`;
      const iaRes = await safeFetch(
        iaUrl,
        {
          headers: { Accept: 'application/json', 'User-Agent': `Minato-AI-Studio-Research/${MINATO_VERSION}` },
          signal: controller.signal,
        },
        { allowLocal: false, allowRedirects: true, maxRedirects: 2 }
      );
      if (!iaRes.ok) return [];
      const iaJson = (await iaRes.json()) as {
        Heading?: string;
        AbstractText?: string;
        AbstractURL?: string;
        RelatedTopics?: Array<{ Text?: string; FirstURL?: string }>;
      };
      const fallbackHits: SearchHit[] = [];
      if (iaJson.AbstractURL && iaJson.AbstractText) {
        const domain = extractDomain(iaJson.AbstractURL);
        fallbackHits.push({
          title: iaJson.Heading || query,
          url: iaJson.AbstractURL,
          snippet: iaJson.AbstractText.slice(0, 420),
          engine: 'duckduckgo_ia',
          category: 'encyclopedia',
          domain,
          authoritative: isAuthoritativeDomain(domain),
          score: 0.75,
        });
      }
      for (const topic of iaJson.RelatedTopics || []) {
        if (fallbackHits.length >= maxResults) break;
        if (topic.FirstURL && topic.Text) {
          const domain = extractDomain(topic.FirstURL);
          fallbackHits.push({
            title: topic.Text.split(' - ')[0].slice(0, 140),
            url: topic.FirstURL,
            snippet: topic.Text.slice(0, 360),
            engine: 'duckduckgo_ia',
            category: 'web',
            domain,
            authoritative: isAuthoritativeDomain(domain),
            score: 0.55,
          });
        }
      }
      return fallbackHits;
    } finally {
      clearTimeout(timer);
      opts?.signal?.removeEventListener('abort', onAbort);
    }
  },
};

const wikipediaAdapter: SearchEngineAdapter = {
  id: 'wikipedia',
  label: 'Wikipedia / Wikimedia',
  category: 'encyclopedia',
  priority: 75,
  supports: () => true,
  async search(query, opts) {
    const maxResults = Math.max(1, Math.min(8, opts?.maxResults ?? 4));
    const timeoutMs = opts?.timeoutMs ?? 6_500;
    const isSpanish =
      opts?.language?.startsWith('es') ||
      /[áéíóúñ¿¡]|\b(que|como|cual|para|sobre|historia|empresa|quien)\b/i.test(query);
    const host = isSpanish ? 'es.wikipedia.org' : 'en.wikipedia.org';
    const url = `https://${host}/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
      query
    )}&srlimit=${maxResults}&utf8=1&format=json`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    opts?.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const res = await safeFetch(
        url,
        {
          headers: { Accept: 'application/json', 'User-Agent': `Minato-AI-Studio-Research/${MINATO_VERSION}` },
          signal: controller.signal,
        },
        { allowLocal: false, allowRedirects: true, maxRedirects: 2 }
      );
      if (!res.ok) throw new Error(`Wikipedia HTTP ${res.status}`);
      const data = (await res.json()) as {
        query?: {
          search?: Array<{
            title: string;
            pageid: number;
            snippet?: string;
            timestamp?: string;
          }>;
        };
      };
      return (data.query?.search || []).slice(0, maxResults).map((item, idx) => ({
        title: item.title,
        url: `https://${host}/wiki/${encodeURIComponent(item.title.replace(/ /g, '_'))}`,
        snippet: decodeHtmlEntities((item.snippet || '').replace(/<[^>]+>/g, ' '))
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 380),
        engine: 'wikipedia',
        category: 'encyclopedia' as const,
        publishedAt: normalizeIsoDateCandidate(item.timestamp),
        domain: host,
        authoritative: true,
        score: Number((0.75 - idx * 0.08).toFixed(2)),
      }));
    } finally {
      clearTimeout(timer);
      opts?.signal?.removeEventListener('abort', onAbort);
    }
  },
};

const hnAlgoliaAdapter: SearchEngineAdapter = {
  id: 'hackernews',
  label: 'Hacker News / Tech Discussions',
  category: 'news',
  priority: 70,
  supports: (query) =>
    /\b(ai|ia|llm|gemini|openai|anthropic|react|node|typescript|rust|python|github|release|framework|benchmark|startup|tech|software|api|sdk|mcp)\b/i.test(
      query
    ),
  async search(query, opts) {
    const maxResults = Math.max(1, Math.min(8, opts?.maxResults ?? 4));
    const timeoutMs = opts?.timeoutMs ?? 6_500;
    const url = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(
      query
    )}&tags=story&hitsPerPage=${maxResults}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    opts?.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const res = await safeFetch(
        url,
        {
          headers: { Accept: 'application/json', 'User-Agent': `Minato-AI-Studio-Research/${MINATO_VERSION}` },
          signal: controller.signal,
        },
        { allowLocal: false, allowRedirects: true, maxRedirects: 2 }
      );
      if (!res.ok) throw new Error(`HN Algolia HTTP ${res.status}`);
      const data = (await res.json()) as {
        hits?: Array<{
          objectID: string;
          title?: string;
          url?: string;
          story_text?: string;
          created_at?: string;
          points?: number;
        }>;
      };
      return (data.hits || [])
        .filter((h) => h.title && (h.url || h.objectID))
        .slice(0, maxResults)
        .map((h, idx) => {
          const targetUrl =
            h.url && h.url.startsWith('http')
              ? h.url
              : `https://news.ycombinator.com/item?id=${h.objectID}`;
          const domain = extractDomain(targetUrl);
          return {
            title: String(h.title).slice(0, 180),
            url: targetUrl,
            snippet: decodeHtmlEntities((h.story_text || '').replace(/<[^>]+>/g, ' '))
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 320) || `Discusión técnica en Hacker News (${h.points ?? 0} puntos).`,
            engine: 'hackernews',
            category: 'news' as const,
            publishedAt: normalizeIsoDateCandidate(h.created_at),
            domain,
            authoritative: isAuthoritativeDomain(domain),
            score: Number((0.72 - idx * 0.08).toFixed(2)),
          };
        });
    } finally {
      clearTimeout(timer);
      opts?.signal?.removeEventListener('abort', onAbort);
    }
  },
};

const openAlexAdapter: SearchEngineAdapter = {
  id: 'openalex',
  label: 'OpenAlex Scientific Literature',
  category: 'scientific',
  priority: 65,
  supports: (query) =>
    /\b(paper|papers|estudio|estudios|cientific|scientific|research|journal|arxiv|benchmark|medicina|física|biologia|biology|algorithm|algoritmo|neural|transformer|cita|citation)\b/i.test(
      query
    ),
  async search(query, opts) {
    const maxResults = Math.max(1, Math.min(6, opts?.maxResults ?? 4));
    const timeoutMs = opts?.timeoutMs ?? 7_000;
    const url = `https://api.openalex.org/works?search=${encodeURIComponent(
      query
    )}&per-page=${maxResults}&sort=relevance_score:desc`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    opts?.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const res = await safeFetch(
        url,
        {
          headers: { Accept: 'application/json', 'User-Agent': `Minato-AI-Studio-Research/${MINATO_VERSION}` },
          signal: controller.signal,
        },
        { allowLocal: false, allowRedirects: true, maxRedirects: 2 }
      );
      if (!res.ok) throw new Error(`OpenAlex HTTP ${res.status}`);
      const data = (await res.json()) as {
        results?: Array<{
          id?: string;
          doi?: string;
          title?: string;
          publication_date?: string;
          cited_by_count?: number;
          primary_location?: {
            landing_page_url?: string;
            source?: { display_name?: string };
          };
        }>;
      };
      return (data.results || [])
        .filter((w) => w.title)
        .slice(0, maxResults)
        .map((w, idx) => {
          const targetUrl =
            w.primary_location?.landing_page_url ||
            w.doi ||
            w.id ||
            'https://openalex.org';
          const sourceName = w.primary_location?.source?.display_name || 'OpenAlex';
          return {
            title: String(w.title).slice(0, 180),
            url: targetUrl,
            snippet: `Publicación científica (${sourceName}${
              typeof w.cited_by_count === 'number' ? ` · ${w.cited_by_count} citas` : ''
            }).`,
            engine: 'openalex',
            category: 'scientific' as const,
            publishedAt: normalizeIsoDateCandidate(w.publication_date),
            domain: extractDomain(targetUrl),
            authoritative: true,
            score: Number((0.78 - idx * 0.08).toFixed(2)),
          };
        });
    } finally {
      clearTimeout(timer);
      opts?.signal?.removeEventListener('abort', onAbort);
    }
  },
};

export function parseArxivAtomXml(xml: string, maxResults = 4): SearchHit[] {
  const hits: SearchHit[] = [];
  const entries = xml.split('<entry>').slice(1);
  for (const entry of entries) {
    if (hits.length >= maxResults) break;
    const idMatch = entry.match(/<id>([\s\S]*?)<\/id>/i);
    const titleMatch = entry.match(/<title>([\s\S]*?)<\/title>/i);
    const summaryMatch = entry.match(/<summary>([\s\S]*?)<\/summary>/i);
    const publishedMatch = entry.match(/<published>([\s\S]*?)<\/published>/i);
    const url = idMatch?.[1]?.trim() || '';
    const title = titleMatch?.[1]?.replace(/\s+/g, ' ').trim() || '';
    if (!url || !title) continue;
    hits.push({
      title: decodeHtmlEntities(title).slice(0, 180),
      url,
      snippet: decodeHtmlEntities((summaryMatch?.[1] || '').replace(/\s+/g, ' ').trim()).slice(
        0,
        360
      ),
      engine: 'arxiv',
      category: 'scientific',
      publishedAt: normalizeIsoDateCandidate(publishedMatch?.[1]),
      domain: extractDomain(url),
      authoritative: true,
      score: Number((0.82 - hits.length * 0.08).toFixed(2)),
    });
  }
  return hits;
}

const arxivAdapter: SearchEngineAdapter = {
  id: 'arxiv',
  label: 'arXiv Preprints',
  category: 'scientific',
  priority: 68,
  supports: (query) =>
    /\b(arxiv|paper|preprint|transformer|diffusion|llm|reasoning|benchmark|algoritmo|algorithm|quantum|neural|ml|ai)\b/i.test(
      query
    ),
  async search(query, opts) {
    const maxResults = Math.max(1, Math.min(6, opts?.maxResults ?? 4));
    const timeoutMs = opts?.timeoutMs ?? 7_500;
    const url = `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(
      query
    )}&start=0&max_results=${maxResults}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    opts?.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const res = await safeFetch(
        url,
        {
          headers: { Accept: 'application/atom+xml, text/xml', 'User-Agent': `Minato-AI-Studio-Research/${MINATO_VERSION}` },
          signal: controller.signal,
        },
        { allowLocal: false, allowRedirects: true, maxRedirects: 2 }
      );
      if (!res.ok) throw new Error(`arXiv HTTP ${res.status}`);
      const xml = await res.text();
      return parseArxivAtomXml(xml, maxResults);
    } finally {
      clearTimeout(timer);
      opts?.signal?.removeEventListener('abort', onAbort);
    }
  },
};

export class SearchEngineRegistry {
  private adapters = new Map<string, SearchEngineAdapter>();

  constructor(initialAdapters?: SearchEngineAdapter[]) {
    for (const adapter of initialAdapters || [
      duckDuckGoAdapter,
      wikipediaAdapter,
      hnAlgoliaAdapter,
      arxivAdapter,
      openAlexAdapter,
    ]) {
      this.register(adapter);
    }
  }

  register(adapter: SearchEngineAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  listAdapters(): Array<{ id: string; label: string; category: SearchSourceCategory; priority: number }> {
    return Array.from(this.adapters.values())
      .sort((a, b) => b.priority - a.priority)
      .map((a) => ({
        id: a.id,
        label: a.label,
        category: a.category,
        priority: a.priority,
      }));
  }

  async searchMultiEngine(
    query: string,
    options?: {
      engines?: string[];
      maxResultsPerEngine?: number;
      maxTotalHits?: number;
      language?: string;
      signal?: AbortSignal;
      bypassCache?: boolean;
    }
  ): Promise<MultiEngineSearchResponse> {
    const cleanQuery = String(query || '').trim();
    const maxPerEngine = Math.max(1, Math.min(10, options?.maxResultsPerEngine ?? 5));
    const maxTotalHits = Math.max(2, Math.min(25, options?.maxTotalHits ?? 12));
    const requestedIds = options?.engines?.filter(Boolean) || [];

    const selectedAdapters = Array.from(this.adapters.values())
      .filter((a) =>
        requestedIds.length > 0 ? requestedIds.includes(a.id) : a.supports(cleanQuery)
      )
      .sort((a, b) => b.priority - a.priority);

    const activeAdapters =
      selectedAdapters.length > 0
        ? selectedAdapters
        : Array.from(this.adapters.values()).slice(0, 2);

    const engineKey = activeAdapters.map((a) => a.id).join(',');
    const cacheKey = `search:${cleanQuery.toLowerCase()}:${engineKey}:${maxTotalHits}`;
    if (!options?.bypassCache) {
      const cached = defaultResearchCache.getSearch(cacheKey);
      if (cached) return cached;
    }

    const fetchedAt = new Date().toISOString();
    const ttlMs = resolveResearchTtlMs(cleanQuery);
    const staleAfter = new Date(Date.now() + ttlMs).toISOString();

    const engineErrors: Array<{ engine: string; error: string }> = [];
    const settled = await Promise.all(
      activeAdapters.map(async (adapter) => {
        try {
          const hits = await adapter.search(cleanQuery, {
            maxResults: maxPerEngine,
            language: options?.language,
            signal: options?.signal,
          });
          return { engine: adapter.id, hits };
        } catch (err: unknown) {
          engineErrors.push({
            engine: adapter.id,
            error: err instanceof Error ? err.message : String(err),
          });
          return { engine: adapter.id, hits: [] as SearchHit[] };
        }
      })
    );

    const deduped = new Map<string, SearchHit>();
    for (const group of settled) {
      for (const hit of group.hits) {
        const canonical = hit.url.replace(/#.*$/, '').replace(/\/$/, '').toLowerCase();
        const existing = deduped.get(canonical);
        const authoritativeBoost = hit.authoritative ? 0.15 : 0;
        const computedScore = Number(((hit.score ?? 0.5) + authoritativeBoost).toFixed(3));
        if (!existing || computedScore > (existing.score ?? 0)) {
          deduped.set(canonical, {
            ...hit,
            score: computedScore,
          });
        }
      }
    }

    const sortedHits = Array.from(deduped.values())
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
      .slice(0, maxTotalHits);

    const response: MultiEngineSearchResponse = {
      query: cleanQuery,
      enginesQueried: activeAdapters.map((a) => a.id),
      engineErrors,
      hits: sortedHits,
      cacheHit: false,
      fetchedAt,
      staleAfter,
    };

    if (sortedHits.length > 0) {
      defaultResearchCache.setSearch(cacheKey, response, ttlMs);
    }

    return response;
  }
}

export const defaultSearchRegistry = new SearchEngineRegistry();
