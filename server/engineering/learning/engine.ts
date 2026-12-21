import crypto from 'node:crypto';
import type { StudioStore } from '../../studioStore.ts';
import type { VersionedPersistenceManager } from '../persistence.ts';
import type { LearningEntry, LearningState } from '../types.ts';

const STORE_NAME = 'learnings';

function tokenize(text: string): Set<string> {
  return new Set(
    String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9_/-]+/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 3)
  );
}

function similarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let hits = 0;
  for (const item of a) {
    if (b.has(item)) hits += 1;
  }
  return hits / (a.size + b.size - hits);
}

export class ContinuousLearningEngine {
  private readonly persistence?: VersionedPersistenceManager;
  private entries: LearningEntry[] = [];

  constructor(persistence?: VersionedPersistenceManager) {
    this.persistence = persistence;
    if (this.persistence) {
      const loaded = this.persistence.loadStore<LearningEntry[]>(STORE_NAME, [], {
        validate: (d): d is LearningEntry[] => Array.isArray(d),
      });
      this.entries = loaded.data;
    }
  }

  private persist(): void {
    if (!this.persistence) return;
    this.persistence.saveStore(STORE_NAME, this.entries);
  }

  list(filter?: { state?: LearningState; projectPath?: string }): LearningEntry[] {
    return this.entries
      .filter((e) => {
        if (filter?.state && e.state !== filter.state) return false;
        if (filter?.projectPath && e.projectPath !== filter.projectPath) return false;
        return true;
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((e) => ({ ...e }));
  }

  get(id: string): LearningEntry | undefined {
    const found = this.entries.find((e) => e.id === id);
    return found ? { ...found } : undefined;
  }

  /**
   * Registers a new observation strictly as a `Candidate` (never auto-promoted to Approved).
   * Automatically clusters/deduplicates against similar existing patterns.
   */
  recordCandidate(input: {
    title: string;
    pattern: string;
    trigger: string;
    context: string;
    recommendedAction: string;
    evidence: string[];
    confidence: number;
    origin: LearningEntry['origin'];
    projectPath?: string;
    agentId?: string;
  }): LearningEntry {
    const now = new Date().toISOString();
    const candidateTokens = tokenize(`${input.pattern} ${input.trigger} ${input.recommendedAction}`);

    // Duplicate & cluster detection
    let bestMatch: { entry: LearningEntry; sim: number } | null = null;
    for (const existing of this.entries) {
      if (existing.state === 'Rejected' || existing.state === 'Deprecated') continue;
      const existingTokens = tokenize(
        `${existing.pattern} ${existing.trigger} ${existing.recommendedAction}`
      );
      const sim = similarity(candidateTokens, existingTokens);
      if (sim >= 0.72 && (!bestMatch || sim > bestMatch.sim)) {
        bestMatch = { entry: existing, sim };
      }
    }

    if (bestMatch) {
      const target = bestMatch.entry;
      target.frequency += 1;
      target.confidence = Number(
        Math.min(0.99, Math.max(target.confidence, input.confidence) + 0.03).toFixed(3)
      );
      target.evidence = Array.from(
        new Set([...target.evidence, ...input.evidence.filter(Boolean)])
      ).slice(0, 12);
      target.updatedAt = now;
      this.persist();
      return { ...target };
    }

    // Cluster with moderately similar topics (>= 0.4)
    const relatedCluster = this.entries.find(
      (e) =>
        similarity(
          candidateTokens,
          tokenize(`${e.pattern} ${e.trigger} ${e.recommendedAction}`)
        ) >= 0.4
    );

    const entry: LearningEntry = {
      id: `learn-${crypto.randomUUID().slice(0, 8)}`,
      title: input.title.trim(),
      pattern: input.pattern.trim(),
      trigger: input.trigger.trim(),
      context: input.context.trim(),
      recommendedAction: input.recommendedAction.trim(),
      evidence: Array.from(new Set(input.evidence.map((s) => s.trim()).filter(Boolean))),
      confidence: Math.max(0, Math.min(1, Number(input.confidence || 0.5))),
      frequency: 1,
      origin: input.origin,
      projectPath: input.projectPath,
      agentId: input.agentId,
      clusterId: relatedCluster?.clusterId || `cluster-${crypto.randomUUID().slice(0, 6)}`,
      state: 'Candidate',
      version: 1,
      createdAt: now,
      updatedAt: now,
    };

    this.entries.unshift(entry);
    if (this.entries.length > 400) {
      this.entries.length = 400;
    }
    this.persist();
    return { ...entry };
  }

  evaluateCandidate(id: string): {
    entry: LearningEntry;
    passedEvaluation: boolean;
    notes: string;
  } {
    const entry = this.entries.find((e) => e.id === id);
    if (!entry) {
      throw new Error(`Aprendizaje no encontrado: ${id}`);
    }
    const failures: string[] = [];
    if (entry.evidence.length === 0) failures.push('Falta evidencia concreta.');
    if (!entry.trigger.trim()) failures.push('Trigger vacío.');
    if (!entry.recommendedAction.trim() || entry.recommendedAction.length < 10) {
      failures.push('Acción recomendada insuficiente.');
    }
    if (entry.confidence < 0.45) {
      failures.push(`Confianza insuficiente (${entry.confidence} < 0.45).`);
    }

    const passed = failures.length === 0;
    entry.state = passed ? 'Evaluating' : 'Rejected';
    entry.evaluationNotes = passed
      ? `Evaluación técnica superada (evidencias: ${entry.evidence.length}, confianza: ${Math.round(entry.confidence * 100)}%, frecuencia: ${entry.frequency}). Listo para aprobación explícita.`
      : `Rechazado en evaluación: ${failures.join(' ')}`;
    entry.updatedAt = new Date().toISOString();
    this.persist();
    return {
      entry: { ...entry },
      passedEvaluation: passed,
      notes: entry.evaluationNotes,
    };
  }

  approveAndPromote(
    id: string,
    options?: {
      studioStore?: StudioStore;
      scope?: 'project' | 'global';
      ownerUid?: string;
    }
  ): LearningEntry {
    const entry = this.entries.find((e) => e.id === id);
    if (!entry) {
      throw new Error(`Aprendizaje no encontrado: ${id}`);
    }
    if (entry.state === 'Candidate') {
      const check = this.evaluateCandidate(id);
      if (!check.passedEvaluation) {
        throw new Error(check.notes);
      }
    }
    if (entry.state === 'Rejected') {
      throw new Error('No se puede promover un aprendizaje rechazado sin re-evaluación.');
    }

    const now = new Date().toISOString();
    entry.state = 'Approved';
    entry.version += 1;
    entry.promotedAt = now;
    entry.updatedAt = now;

    if (options?.studioStore) {
      const targetScope = options.scope === 'global' ? 'global' : 'project';
      const scopeId =
        targetScope === 'global'
          ? 'global'
          : entry.projectPath || 'default-project';
      const mem = options.studioStore.addMemory({
        scope: targetScope,
        scopeId,
        tier: targetScope === 'global' ? 'long_term' : 'project',
        title: `[Aprendizaje v${entry.version}] ${entry.title}`,
        content: `Trigger: ${entry.trigger}\nPatrón: ${entry.pattern}\nAcción recomendada: ${entry.recommendedAction}\nEvidencia: ${entry.evidence.join(' | ')}`,
        tags: ['continuous-learning', entry.origin, entry.clusterId],
        sourceAgentId: entry.agentId,
        pinned: true,
        ownerUid: options.ownerUid || 'local',
      });
      entry.promotedMemoryId = mem.id;
    }

    this.persist();
    return { ...entry };
  }

  reject(id: string, reason = 'Rechazado por operador'): LearningEntry {
    const entry = this.entries.find((e) => e.id === id);
    if (!entry) {
      throw new Error(`Aprendizaje no encontrado: ${id}`);
    }
    entry.state = 'Rejected';
    entry.evaluationNotes = reason;
    entry.updatedAt = new Date().toISOString();
    this.persist();
    return { ...entry };
  }

  revert(id: string, studioStore?: StudioStore, ownerUid = 'local'): LearningEntry {
    const entry = this.entries.find((e) => e.id === id);
    if (!entry) {
      throw new Error(`Aprendizaje no encontrado: ${id}`);
    }
    if (entry.promotedMemoryId && studioStore) {
      studioStore.deleteMemory(entry.promotedMemoryId, ownerUid);
      entry.promotedMemoryId = undefined;
    }
    const now = new Date().toISOString();
    entry.state = 'Deprecated';
    entry.revertedAt = now;
    entry.updatedAt = now;
    this.persist();
    return { ...entry };
  }
}
