import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sanitizeVaultText } from '../errorIntelligenceVault.ts';
import type { TaskMemoryEntry } from './types.ts';

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID().slice(0, 6)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmp, filePath);
}

export class TaskMemoryStore {
  private readonly persistPath?: string;
  private readonly maxEntries: number;
  private entries = new Map<string, TaskMemoryEntry>();

  constructor(options?: { dataDir?: string; maxEntries?: number }) {
    const envMax = Number(process.env.MINATO_TASK_MEMORY_MAX_ENTRIES || 0);
    this.maxEntries = Math.max(
      100,
      Math.min(5000, options?.maxEntries ?? (Number.isFinite(envMax) && envMax > 0 ? envMax : 1000))
    );
    if (options?.dataDir) {
      this.persistPath = path.join(options.dataDir, 'autonomous-task-memory.json');
      this.loadFromDisk();
    }
  }

  private isExpired(entry: TaskMemoryEntry, nowMs = Date.now()): boolean {
    if (!entry.expiresAt) return false;
    const exp = Date.parse(entry.expiresAt);
    return Number.isFinite(exp) && exp <= nowMs;
  }

  pruneExpired(): number {
    const nowMs = Date.now();
    let removed = 0;
    for (const [id, entry] of this.entries.entries()) {
      if (this.isExpired(entry, nowMs)) {
        this.entries.delete(id);
        removed += 1;
      }
    }
    if (removed > 0) this.saveToDisk();
    return removed;
  }

  private loadFromDisk(): void {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.persistPath, 'utf-8')) as {
        entries?: TaskMemoryEntry[];
      };
      if (Array.isArray(raw.entries)) {
        const nowMs = Date.now();
        for (const e of raw.entries) {
          if (e?.id && !this.isExpired(e, nowMs)) {
            this.entries.set(e.id, { ...e, isAuthority: false });
          }
        }
      }
    } catch {
      // Ignore corrupt memory store
    }
  }

  private saveToDisk(): void {
    if (!this.persistPath) return;
    try {
      const nowMs = Date.now();
      const arr = Array.from(this.entries.values())
        .filter((e) => !this.isExpired(e, nowMs))
        .sort((a, b) => Number(b.verified) - Number(a.verified) || b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, this.maxEntries);
      writeJsonAtomic(this.persistPath, { entries: arr });
    } catch {
      // Non-fatal
    }
  }

  upsert(input: {
    id?: string;
    ownerUid?: string;
    projectId?: string;
    kind: TaskMemoryEntry['kind'];
    title: string;
    summary: string;
    tags?: string[];
    engine?: string;
    toolName?: string;
    procedureSteps?: string[];
    verified?: boolean;
    ttlMs?: number;
  }): TaskMemoryEntry {
    const ownerUid = input.ownerUid?.trim() || 'local';
    const existing = input.id ? this.entries.get(input.id) : undefined;
    if (existing && existing.ownerUid !== ownerUid) {
      throw new Error('No autorizado para modificar esta entrada de memoria.');
    }
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const id = existing?.id || input.id?.trim() || `mem-${crypto.randomUUID().slice(0, 10)}`;
    const expiresAt =
      typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs) && input.ttlMs > 0
        ? new Date(nowMs + input.ttlMs).toISOString()
        : existing?.expiresAt;
    const entry: TaskMemoryEntry = {
      id,
      ownerUid,
      projectId: input.projectId?.trim() || existing?.projectId,
      kind: input.kind,
      title: sanitizeVaultText(input.title).slice(0, 180),
      summary: sanitizeVaultText(input.summary).slice(0, 1200),
      tags: Array.from(
        new Set((input.tags || []).map((t) => sanitizeVaultText(t).toLowerCase().trim()).filter(Boolean))
      ).slice(0, 24),
      engine: input.engine,
      toolName: input.toolName,
      procedureSteps: input.procedureSteps?.map((s) => sanitizeVaultText(s).slice(0, 260)).slice(0, 30),
      verified: Boolean(input.verified ?? existing?.verified ?? false),
      isAuthority: false,
      expiresAt,
      usageCount: existing?.usageCount ?? 0,
      successCount: existing?.successCount ?? 0,
      lastUsedAt: existing?.lastUsedAt,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    this.entries.set(id, entry);
    this.saveToDisk();
    return entry;
  }

  recordOutcome(id: string, ownerUid: string, succeeded: boolean): void {
    const rec = this.entries.get(id);
    if (!rec || rec.ownerUid !== ownerUid) return;
    rec.usageCount += 1;
    if (succeeded) rec.successCount += 1;
    rec.lastUsedAt = new Date().toISOString();
    rec.updatedAt = rec.lastUsedAt;
    this.saveToDisk();
  }

  recordErrorSolution(input: {
    ownerUid: string;
    errorSignature: string;
    solution: string;
    engine?: string;
    toolName?: string;
    verified?: boolean;
  }): TaskMemoryEntry {
    const normSig = sanitizeVaultText(input.errorSignature).slice(0, 140);
    const existing = Array.from(this.entries.values()).find(
      (e) =>
        e.ownerUid === input.ownerUid &&
        e.kind === 'error_solution' &&
        e.title.toLowerCase() === normSig.toLowerCase()
    );
    return this.upsert({
      id: existing?.id,
      ownerUid: input.ownerUid,
      kind: 'error_solution',
      title: normSig,
      summary: input.solution,
      engine: input.engine,
      toolName: input.toolName,
      tags: ['error_solution', input.engine || 'general', ...(input.toolName ? [input.toolName] : [])],
      verified: input.verified ?? true,
    });
  }

  list(
    ownerUid = 'local',
    filter?: { kind?: TaskMemoryEntry['kind']; query?: string; projectId?: string; verifiedOnly?: boolean }
  ): TaskMemoryEntry[] {
    const nowMs = Date.now();
    const q = String(filter?.query || '').trim().toLowerCase();
    const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
    const mine = Array.from(this.entries.values()).filter((e) => {
      if (e.ownerUid !== ownerUid) return false;
      if (this.isExpired(e, nowMs)) return false;
      if (filter?.kind && e.kind !== filter.kind) return false;
      if (filter?.verifiedOnly && !e.verified) return false;
      if (filter?.projectId && e.projectId && e.projectId !== filter.projectId) return false;
      return true;
    });
    if (tokens.length === 0) {
      return mine.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    }
    return mine
      .map((entry) => {
        const hay = `${entry.title} ${entry.summary} ${entry.tags.join(' ')} ${entry.engine || ''} ${entry.toolName || ''}`.toLowerCase();
        const score = tokens.reduce((acc, tok) => acc + (hay.includes(tok) ? 1 : 0), 0);
        return { entry, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || b.entry.updatedAt.localeCompare(a.entry.updatedAt))
      .map((x) => x.entry);
  }

  delete(id: string, ownerUid = 'local'): boolean {
    const rec = this.entries.get(id);
    if (!rec || rec.ownerUid !== ownerUid) return false;
    this.entries.delete(id);
    this.saveToDisk();
    return true;
  }

  stats(ownerUid = 'local'): { totalEntries: number; verifiedSolutions: number; procedures: number; maxEntries: number } {
    const nowMs = Date.now();
    const mine = Array.from(this.entries.values()).filter((e) => e.ownerUid === ownerUid && !this.isExpired(e, nowMs));
    return {
      totalEntries: mine.length,
      verifiedSolutions: mine.filter((e) => e.kind === 'error_solution' && e.verified).length,
      procedures: mine.filter((e) => e.kind === 'procedure').length,
      maxEntries: this.maxEntries,
    };
  }
}
