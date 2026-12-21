import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildDefaultBudgetForRole,
  buildPermissionsForRole,
  createInitialEngineeringAgents,
  enrichAgentProfile,
  SPECIALIZED_AGENT_CATALOG,
} from './engineering/agents/catalog.ts';
import { rankMemoryItems, resolveMemoryTier, type RankedMemoryResult } from './memoryEngine.ts';
import type {
  AgentProfile,
  GlobalSession,
  MediaAsset,
  MemoryItem,
  MemoryScope,
  MemoryTier,
  ProjectResearchItem,
  RepoSource,
  StoredDocumentItem,
  StudioSettings,
  TaskRecord,
} from './types.ts';

export function resolveStudioDataRoot(customBaseDir?: string): string {
  const envDir = customBaseDir?.trim() || process.env.MINATO_DATA_DIR?.trim();
  const base = envDir
    ? path.resolve(envDir)
    : (() => {
        const home = os.homedir();
        if (home && home !== '/' && fs.existsSync(home)) {
          return path.join(home, '.minato');
        }
        return '/tmp';
      })();
  const studioDir = path.join(base, 'minato-studio-3');
  try {
    fs.mkdirSync(studioDir, { recursive: true });
    return studioDir;
  } catch {
    const fallback = path.join('/tmp', 'minato-studio-3');
    fs.mkdirSync(fallback, { recursive: true });
    return fallback;
  }
}

export const STUDIO_DATA_ROOT = resolveStudioDataRoot();
export const MEDIA_ASSETS_DIR = path.join(STUDIO_DATA_ROOT, 'media-assets');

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
    const raw = fs.readFileSync(targetPath, 'utf-8');
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function createDefaultAgents(): AgentProfile[] {
  return createInitialEngineeringAgents();
}

function normalizeUid(ownerUid?: string): string {
  const clean = ownerUid?.trim();
  return clean || 'local';
}

function matchesOwner(itemUid: string | undefined, ownerUid?: string): boolean {
  if (ownerUid === '*') return true;
  return normalizeUid(itemUid) === normalizeUid(ownerUid);
}

const DEFAULT_SETTINGS: StudioSettings = {
  freeModeOnly: true,
  defaultMaxRounds: 2,
  defaultMaxConcurrentAgents: 12,
  defaultAgentTimeoutSec: 110,
  maxCallsPerRun: 120,
  favoriteModels: [],
  researchModeDefault: 'auto',
  autoSaveEnabled: true,
  autoSaveDelayMs: 1200,
};

export class StudioStore {
  private dataRoot: string;
  private mediaAssetsDir: string;
  private agentsPath: string;
  private userAgentsPath: string;
  private sessionsPath: string;
  private memoryPath: string;
  private tasksPath: string;
  private mediaPath: string;
  private docsPath: string;
  private reposPath: string;
  private settingsPath: string;
  private userSettingsPath: string;
  private projectResearchPath: string;

  private agents: AgentProfile[];
  private userAgents: Record<string, AgentProfile[]>;
  private sessions: GlobalSession[];
  private memory: MemoryItem[];
  private tasks: TaskRecord[];
  private media: MediaAsset[];
  private documents: StoredDocumentItem[];
  private repos: RepoSource[];
  private settings: StudioSettings;
  private userSettings: Record<string, StudioSettings>;
  private projectResearch: ProjectResearchItem[];

  constructor(customBaseDir?: string) {
    this.dataRoot = resolveStudioDataRoot(customBaseDir);
    this.mediaAssetsDir = path.join(this.dataRoot, 'media-assets');
    this.agentsPath = path.join(this.dataRoot, 'agents.json');
    this.userAgentsPath = path.join(this.dataRoot, 'user-agents.json');
    this.sessionsPath = path.join(this.dataRoot, 'global-sessions.json');
    this.memoryPath = path.join(this.dataRoot, 'memory.json');
    this.tasksPath = path.join(this.dataRoot, 'tasks.json');
    this.mediaPath = path.join(this.dataRoot, 'media.json');
    this.docsPath = path.join(this.dataRoot, 'documents.json');
    this.reposPath = path.join(this.dataRoot, 'repos.json');
    this.settingsPath = path.join(this.dataRoot, 'settings.json');
    this.userSettingsPath = path.join(this.dataRoot, 'user-settings.json');
    this.projectResearchPath = path.join(this.dataRoot, 'project-research.json');
    fs.mkdirSync(this.mediaAssetsDir, { recursive: true });
    const loadedAgents = readJsonFile<AgentProfile[]>(this.agentsPath, []);
    if (loadedAgents.length > 0) {
      const existingIds = new Set(loadedAgents.map((a) => a.id));
      const missingCatalog = SPECIALIZED_AGENT_CATALOG
        .filter((def) => !existingIds.has(def.id))
        .map((def) => enrichAgentProfile({
          id: def.id,
          name: def.name,
          description: def.description,
          role: def.baseRole,
          specializedRole: def.specializedRole,
          domain: def.domain,
          specialty: def.specialty,
          providerName: '',
          modelId: '',
          systemInstructions: def.systemInstructions,
          allowedTools: [...def.allowedTools],
          canWriteFiles: def.permissions.canWriteWorkspace,
          permissions: { ...def.permissions },
          restrictions: [...def.restrictions],
          budget: { ...def.budget },
          color: def.color,
          enabled: def.enabledByDefault,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }));
      let migratedCatalog = false;
      const catalogIdSet = new Set(SPECIALIZED_AGENT_CATALOG.map((d) => d.id));
      const normalizedLoaded = loadedAgents.map((rawAgent) => {
        const enriched = enrichAgentProfile(rawAgent);
        // Unlock the 24 built-in specialists that were seeded disabled by default when untouched by user
        if (
          catalogIdSet.has(enriched.id) &&
          !enriched.enabled &&
          enriched.createdAt === enriched.updatedAt
        ) {
          migratedCatalog = true;
          return { ...enriched, enabled: true };
        }
        return enriched;
      });
      this.agents = [...normalizedLoaded, ...missingCatalog];
      if (missingCatalog.length > 0 || migratedCatalog) {
        atomicWriteJson(this.agentsPath, this.agents);
      }
    } else {
      this.agents = createDefaultAgents();
      atomicWriteJson(this.agentsPath, this.agents);
    }

    this.userAgents = readJsonFile<Record<string, AgentProfile[]>>(this.userAgentsPath, {});
    this.sessions = readJsonFile<GlobalSession[]>(this.sessionsPath, []);
    this.memory = readJsonFile<MemoryItem[]>(this.memoryPath, []);
    this.tasks = readJsonFile<TaskRecord[]>(this.tasksPath, []).map((t) =>
      t.status === 'running' || t.status === 'queued'
        ? {
            ...t,
            status: 'cancelled',
            finishedAt: new Date().toISOString(),
            error: 'Interrumpida al reiniciar el servidor.',
          }
        : t
    );
    this.media = readJsonFile<MediaAsset[]>(this.mediaPath, []);
    this.documents = readJsonFile<StoredDocumentItem[]>(this.docsPath, []);
    this.repos = readJsonFile<RepoSource[]>(this.reposPath, []);
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...readJsonFile<Partial<StudioSettings>>(this.settingsPath, {}),
    };
    this.userSettings = readJsonFile<Record<string, StudioSettings>>(this.userSettingsPath, {});
    this.projectResearch = readJsonFile<ProjectResearchItem[]>(this.projectResearchPath, []);
  }

  getDataRoot(): string {
    return this.dataRoot;
  }

  private clampSettings(raw: StudioSettings, uid: string): StudioSettings {
    const num = (val: unknown, fallback: number) => {
      const n = Number(val);
      return Number.isFinite(n) ? n : fallback;
    };
    return {
      ...raw,
      ownerUid: uid,
      defaultMaxRounds: Math.max(
        1,
        Math.min(5, Math.round(num(raw.defaultMaxRounds, DEFAULT_SETTINGS.defaultMaxRounds)))
      ),
      defaultMaxConcurrentAgents: Math.max(
        1,
        Math.min(
          32,
          Math.round(
            num(raw.defaultMaxConcurrentAgents, DEFAULT_SETTINGS.defaultMaxConcurrentAgents)
          )
        )
      ),
      defaultAgentTimeoutSec: Math.max(
        15,
        Math.min(
          180,
          Math.round(num(raw.defaultAgentTimeoutSec, DEFAULT_SETTINGS.defaultAgentTimeoutSec))
        )
      ),
      maxCallsPerRun: Math.max(
        2,
        Math.min(250, Math.round(num(raw.maxCallsPerRun, DEFAULT_SETTINGS.maxCallsPerRun)))
      ),
      autoSaveDelayMs: Math.max(
        1000,
        Math.min(
          30000,
          Math.round(num(raw.autoSaveDelayMs, DEFAULT_SETTINGS.autoSaveDelayMs ?? 1200))
        )
      ),
      favoriteModels: Array.isArray(raw.favoriteModels)
        ? Array.from(new Set(raw.favoriteModels.map((m) => String(m).trim()).filter(Boolean)))
        : [],
    };
  }

  // --- Settings ---
  getSettings(ownerUid?: string): StudioSettings {
    const uid = normalizeUid(ownerUid);
    if (uid === 'local') {
      return this.clampSettings({ ...DEFAULT_SETTINGS, ...this.settings }, 'local');
    }
    const existing = this.userSettings[uid];
    if (!existing) {
      return this.clampSettings({ ...DEFAULT_SETTINGS }, uid);
    }
    return this.clampSettings({ ...DEFAULT_SETTINGS, ...existing }, uid);
  }

  updateSettings(patch: Partial<StudioSettings>, ownerUid?: string): StudioSettings {
    const uid = normalizeUid(ownerUid);
    const current = this.getSettings(uid);
    const next = this.clampSettings(
      {
        ...current,
        ...patch,
      },
      uid
    );
    if (uid === 'local') {
      this.settings = next;
      atomicWriteJson(this.settingsPath, this.settings);
    } else {
      this.userSettings[uid] = next;
      atomicWriteJson(this.userSettingsPath, this.userSettings);
    }
    return this.getSettings(uid);
  }

  toggleFavoriteModel(modelKey: string, ownerUid?: string): StudioSettings {
    const clean = String(modelKey || '').trim();
    if (!clean) return this.getSettings(ownerUid);
    const current = new Set(this.getSettings(ownerUid).favoriteModels || []);
    if (current.has(clean)) {
      current.delete(clean);
    } else {
      current.add(clean);
    }
    return this.updateSettings({ favoriteModels: Array.from(current) }, ownerUid);
  }

  // --- Agents ---
  listAgents(ownerUid?: string): AgentProfile[] {
    const uid = normalizeUid(ownerUid);
    if (uid === 'local') {
      return [...this.agents];
    }
    const overrides = this.userAgents[uid] || [];
    const byId = new Map<string, AgentProfile>();
    for (const a of this.agents) {
      byId.set(a.id, a);
    }
    for (const ua of overrides) {
      byId.set(ua.id, ua);
    }
    return Array.from(byId.values());
  }

  getAgent(id: string, ownerUid?: string): AgentProfile | undefined {
    return this.listAgents(ownerUid).find((a) => a.id === id);
  }

  upsertAgent(
    input: Omit<AgentProfile, 'id' | 'createdAt' | 'updatedAt'> & { id?: string },
    ownerUid?: string
  ): AgentProfile {
    const uid = normalizeUid(ownerUid);
    const now = new Date().toISOString();
    const rolePermissions = buildPermissionsForRole(input.role, input.specializedRole);
    const enforcedCanWrite =
      input.role === 'researcher' || input.role === 'auditor'
        ? false
        : Boolean(input.canWriteFiles);

    if (uid !== 'local') {
      const list = this.userAgents[uid] ? [...this.userAgents[uid]] : [];
      const existingIdx = input.id ? list.findIndex((a) => a.id === input.id) : -1;
      const baseCatalog = input.id ? this.agents.find((a) => a.id === input.id) : undefined;
      if (existingIdx >= 0) {
        const prev = enrichAgentProfile(list[existingIdx]);
        const updated = enrichAgentProfile({
          ...prev,
          ...input,
          id: prev.id,
          canWriteFiles: enforcedCanWrite,
          permissions: {
            ...(input.permissions || prev.permissions || rolePermissions),
            canWriteWorkspace: enforcedCanWrite,
          },
          budget: input.budget || prev.budget || buildDefaultBudgetForRole(input.role),
          updatedAt: now,
        });
        list[existingIdx] = updated;
        this.userAgents[uid] = list;
        atomicWriteJson(this.userAgentsPath, this.userAgents);
        return updated;
      }
      const created = enrichAgentProfile({
        ...(baseCatalog || {}),
        ...input,
        id: input.id?.trim() || `agent-${crypto.randomUUID().slice(0, 8)}`,
        canWriteFiles: enforcedCanWrite,
        permissions: {
          ...(input.permissions || baseCatalog?.permissions || rolePermissions),
          canWriteWorkspace: enforcedCanWrite,
        },
        budget:
          input.budget || baseCatalog?.budget || buildDefaultBudgetForRole(input.role),
        createdAt: baseCatalog?.createdAt || now,
        updatedAt: now,
      });
      list.push(created);
      this.userAgents[uid] = list;
      atomicWriteJson(this.userAgentsPath, this.userAgents);
      return created;
    }

    const existingIdx = input.id
      ? this.agents.findIndex((a) => a.id === input.id)
      : -1;
    if (existingIdx >= 0) {
      const prev = enrichAgentProfile(this.agents[existingIdx]);
      const updated = enrichAgentProfile({
        ...prev,
        ...input,
        id: prev.id,
        canWriteFiles: enforcedCanWrite,
        permissions: {
          ...(input.permissions || prev.permissions || rolePermissions),
          canWriteWorkspace: enforcedCanWrite,
        },
        budget: input.budget || prev.budget || buildDefaultBudgetForRole(input.role),
        updatedAt: now,
      });
      this.agents[existingIdx] = updated;
      atomicWriteJson(this.agentsPath, this.agents);
      return updated;
    }
    const created = enrichAgentProfile({
      ...input,
      id: input.id?.trim() || `agent-${crypto.randomUUID().slice(0, 8)}`,
      canWriteFiles: enforcedCanWrite,
      permissions: {
        ...(input.permissions || rolePermissions),
        canWriteWorkspace: enforcedCanWrite,
      },
      budget: input.budget || buildDefaultBudgetForRole(input.role),
      createdAt: now,
      updatedAt: now,
    });
    this.agents.push(created);
    atomicWriteJson(this.agentsPath, this.agents);
    return created;
  }

  recordAgentExecutionMetric(
    agentId: string,
    stats: { ok: boolean; durationMs: number; tokensUsed: number; taskSummary?: string }
  ): AgentProfile | null {
    const idx = this.agents.findIndex((a) => a.id === agentId);
    if (idx < 0) return null;
    const current = enrichAgentProfile(this.agents[idx]);
    const prev = current.metrics || {
      totalRuns: 0,
      completedRuns: 0,
      failedRuns: 0,
      avgDurationMs: 0,
      totalTokens: 0,
    };
    const nextTotal = prev.totalRuns + 1;
    const nextAvg = Math.round(
      (prev.avgDurationMs * prev.totalRuns + Math.max(0, stats.durationMs)) / nextTotal
    );
    const updated: AgentProfile = {
      ...current,
      metrics: {
        totalRuns: nextTotal,
        completedRuns: prev.completedRuns + (stats.ok ? 1 : 0),
        failedRuns: prev.failedRuns + (stats.ok ? 0 : 1),
        avgDurationMs: nextAvg,
        totalTokens: prev.totalTokens + Math.max(0, stats.tokensUsed),
        lastRunAt: new Date().toISOString(),
      },
      updatedAt: new Date().toISOString(),
    };
    this.agents[idx] = updated;
    atomicWriteJson(this.agentsPath, this.agents);
    return updated;
  }

  deleteAgent(id: string, ownerUid?: string): boolean {
    const uid = normalizeUid(ownerUid);
    if (uid !== 'local') {
      const list = this.userAgents[uid] || [];
      const next = list.filter((a) => a.id !== id);
      if (next.length !== list.length) {
        this.userAgents[uid] = next;
        atomicWriteJson(this.userAgentsPath, this.userAgents);
        return true;
      }
      return false;
    }
    const before = this.agents.length;
    this.agents = this.agents.filter((a) => a.id !== id);
    if (this.agents.length !== before) {
      atomicWriteJson(this.agentsPath, this.agents);
      return true;
    }
    return false;
  }

  // --- Global Sessions ---
  listGlobalSessions(ownerUid?: string): GlobalSession[] {
    return this.sessions
      .filter((s) => matchesOwner(s.ownerUid, ownerUid))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getGlobalSession(id: string, ownerUid?: string): GlobalSession | undefined {
    const found = this.sessions.find((s) => s.id === id);
    if (!found) return undefined;
    if (ownerUid !== undefined && !matchesOwner(found.ownerUid, ownerUid)) {
      return undefined;
    }
    return found;
  }

  upsertGlobalSession(
    input: Partial<GlobalSession> & { id?: string; title?: string }
  ): GlobalSession {
    const now = new Date().toISOString();
    const targetUid = normalizeUid(input.ownerUid);
    const existing = input.id
      ? this.sessions.find(
          (s) => s.id === input.id && matchesOwner(s.ownerUid, targetUid)
        )
      : undefined;
    if (existing) {
      Object.assign(existing, {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.projectPath !== undefined
          ? { projectPath: input.projectPath }
          : {}),
        ...(input.mode !== undefined ? { mode: input.mode } : {}),
        ...(input.maxRounds !== undefined ? { maxRounds: input.maxRounds } : {}),
        ...(input.freeModeOnly !== undefined
          ? { freeModeOnly: input.freeModeOnly }
          : {}),
        ...(input.selectedAgentIds !== undefined
          ? { selectedAgentIds: input.selectedAgentIds }
          : {}),
        ...(input.runs !== undefined ? { runs: input.runs } : {}),
        ownerUid: existing.ownerUid || targetUid,
        updatedAt: now,
      });
      atomicWriteJson(this.sessionsPath, this.sessions.slice(0, 60));
      return existing;
    }

    const created: GlobalSession = {
      id: input.id?.trim() || `gsess-${crypto.randomUUID().slice(0, 8)}`,
      ownerUid: targetUid,
      title: input.title?.trim() || 'Sesión Global',
      projectPath: input.projectPath || '',
      mode: input.mode || 'rounds',
      maxRounds: input.maxRounds || this.settings.defaultMaxRounds,
      freeModeOnly: input.freeModeOnly ?? this.settings.freeModeOnly,
      selectedAgentIds:
        input.selectedAgentIds && input.selectedAgentIds.length > 0
          ? input.selectedAgentIds
          : this.agents.filter((a) => a.enabled).map((a) => a.id),
      runs: input.runs || [],
      createdAt: now,
      updatedAt: now,
    };
    this.sessions.unshift(created);
    this.sessions = this.sessions.slice(0, 60);
    atomicWriteJson(this.sessionsPath, this.sessions);
    return created;
  }

  saveGlobalSessionRun(
    sessionId: string,
    run: GlobalSession['runs'][number],
    ownerUid?: string
  ): void {
    const resolvedUid = normalizeUid(ownerUid);
    let sess = this.getGlobalSession(sessionId, resolvedUid);
    if (!sess) {
      sess = this.upsertGlobalSession({
        id: sessionId,
        ownerUid: resolvedUid,
        title: run.instruction.slice(0, 48),
        projectPath: run.projectPath || '',
        mode: run.mode,
        maxRounds: run.maxRounds,
        freeModeOnly: run.freeModeOnly,
      });
    } else if (!sess.projectPath && run.projectPath) {
      sess.projectPath = run.projectPath;
    }
    const idx = sess.runs.findIndex((r) => r.id === run.id);
    if (idx >= 0) {
      sess.runs[idx] = run;
    } else {
      sess.runs.unshift(run);
      sess.runs = sess.runs.slice(0, 20);
    }
    sess.updatedAt = new Date().toISOString();
    atomicWriteJson(this.sessionsPath, this.sessions.slice(0, 60));
  }

  deleteGlobalSession(id: string, ownerUid?: string): boolean {
    const before = this.sessions.length;
    this.sessions = this.sessions.filter(
      (s) => !(s.id === id && (ownerUid === undefined || matchesOwner(s.ownerUid, ownerUid)))
    );
    if (this.sessions.length !== before) {
      atomicWriteJson(this.sessionsPath, this.sessions);
      return true;
    }
    return false;
  }

  // --- Shared Scoped Memory (3-tier + BM25 semantic ranking) ---
  listMemory(filter?: {
    scope?: MemoryScope;
    scopeId?: string;
    tier?: MemoryTier;
    q?: string;
    ownerUid?: string;
  }): MemoryItem[] {
    let list = this.memory
      .filter((m) => matchesOwner(m.ownerUid, filter?.ownerUid))
      .map((m) => ({
        ...m,
        tier: resolveMemoryTier(m.scope, m.tier),
      }));
    if (filter?.scope) {
      list = list.filter((m) => m.scope === filter.scope);
    }
    if (filter?.tier) {
      list = list.filter((m) => m.tier === filter.tier);
    }
    if (filter?.scopeId !== undefined && filter.scopeId !== '') {
      list = list.filter((m) => m.scopeId === filter.scopeId);
    }
    if (filter?.q) {
      const q = filter.q.toLowerCase();
      list = list.filter(
        (m) =>
          m.title.toLowerCase().includes(q) ||
          m.content.toLowerCase().includes(q) ||
          m.tags.some((t) => t.toLowerCase().includes(q))
      );
    }
    return list.sort(
      (a, b) =>
        Number(b.pinned) - Number(a.pinned) ||
        b.updatedAt.localeCompare(a.updatedAt)
    );
  }

  searchMemory(
    query: string,
    filter?: {
      scope?: MemoryScope;
      scopeId?: string;
      tier?: MemoryTier;
      limit?: number;
      ownerUid?: string;
    }
  ): RankedMemoryResult[] {
    const candidates = this.listMemory({
      scope: filter?.scope,
      scopeId: filter?.scopeId,
      tier: filter?.tier,
      ownerUid: filter?.ownerUid,
    });
    if (candidates.length === 0) return [];
    return rankMemoryItems(candidates, query, filter?.limit ?? 20);
  }

  selectScopedMemoryItems(options: {
    scopes?: MemoryScope[];
    projectPath?: string;
    conversationId?: string;
    agentId?: string;
    query?: string;
    limit?: number;
    ownerUid?: string;
  }): MemoryItem[] {
    const allowedScopes = new Set<MemoryScope>(
      options.scopes && options.scopes.length > 0
        ? options.scopes
        : ['global', 'project']
    );
    const matches = this.memory.filter((m) => {
      if (!matchesOwner(m.ownerUid, options.ownerUid)) return false;
      if (!allowedScopes.has(m.scope)) return false;
      if (m.scope === 'global' || m.scope === 'long_term') return true;
      if (m.scope === 'project') {
        return Boolean(options.projectPath && m.scopeId === options.projectPath);
      }
      if (m.scope === 'conversation' || m.scope === 'short_term') {
        if (options.conversationId) return m.scopeId === options.conversationId;
        return (
          m.scope === 'short_term' &&
          (!options.projectPath || m.scopeId === options.projectPath || m.scopeId === 'global')
        );
      }
      if (m.scope === 'agent') {
        return Boolean(options.agentId && m.scopeId === options.agentId);
      }
      if (m.scope === 'task_history') {
        return !options.projectPath || m.scopeId === options.projectPath || m.scopeId === 'global';
      }
      return false;
    });

    if (matches.length === 0) return [];
    const maxItems = Math.max(1, Math.min(20, options.limit ?? 10));
    const ordered = options.query?.trim()
      ? rankMemoryItems(matches, options.query, maxItems * 2)
          .filter((r) => r.item.pinned || r.matchedTerms.length > 0 || r.score >= 0.75)
          .map((r) => r.item)
      : [...matches].sort(
          (a, b) =>
            Number(b.pinned) - Number(a.pinned) ||
            b.updatedAt.localeCompare(a.updatedAt)
        );

    const seen = new Set<string>();
    const deduped: MemoryItem[] = [];
    for (const item of ordered) {
      const sig = `${item.content || item.title}`
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 180);
      if (!sig || seen.has(sig)) continue;
      seen.add(sig);
      deduped.push(item);
      if (deduped.length >= maxItems) break;
    }
    return deduped;
  }

  buildScopedMemoryContext(options: {
    scopes?: MemoryScope[];
    projectPath?: string;
    conversationId?: string;
    agentId?: string;
    query?: string;
    maxChars?: number;
    limit?: number;
    ownerUid?: string;
  }): string {
    const selected = this.selectScopedMemoryItems(options);
    if (selected.length === 0) return '';
    const maxChars = options.maxChars ?? 3600;
    const chunks: string[] = [];
    let used = 0;
    for (const item of selected) {
      const tier = resolveMemoryTier(item.scope, item.tier);
      const entry = `- [${item.scope.toUpperCase()} · ${tier}] ${item.title}: ${item.content}`;
      if (used + entry.length > maxChars) break;
      chunks.push(entry);
      used += entry.length;
    }
    return chunks.join('\n');
  }

  addMemory(
    input: Omit<MemoryItem, 'id' | 'createdAt' | 'updatedAt'>
  ): MemoryItem {
    const now = new Date().toISOString();
    const item: MemoryItem = {
      ...input,
      ownerUid: normalizeUid(input.ownerUid),
      tier: resolveMemoryTier(input.scope, input.tier),
      id: `mem-${crypto.randomUUID().slice(0, 10)}`,
      createdAt: now,
      updatedAt: now,
    };
    this.memory.unshift(item);
    this.memory = this.memory.slice(0, 400);
    atomicWriteJson(this.memoryPath, this.memory);
    return item;
  }

  updateMemory(
    id: string,
    patch: Partial<Pick<MemoryItem, 'title' | 'content' | 'tags' | 'pinned' | 'tier'>>,
    ownerUid?: string
  ): MemoryItem | null {
    const idx = this.memory.findIndex(
      (m) => m.id === id && (ownerUid === undefined || matchesOwner(m.ownerUid, ownerUid))
    );
    if (idx < 0) return null;
    this.memory[idx] = {
      ...this.memory[idx],
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    atomicWriteJson(this.memoryPath, this.memory);
    return this.memory[idx];
  }

  deleteMemory(id: string, ownerUid?: string): boolean {
    const before = this.memory.length;
    this.memory = this.memory.filter(
      (m) => !(m.id === id && (ownerUid === undefined || matchesOwner(m.ownerUid, ownerUid)))
    );
    if (this.memory.length !== before) {
      atomicWriteJson(this.memoryPath, this.memory);
      return true;
    }
    return false;
  }

  // --- Tasks ---
  listTasks(limit = 100, ownerUid?: string): TaskRecord[] {
    return this.tasks
      .filter((t) => matchesOwner(t.ownerUid, ownerUid))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, limit);
  }

  getTask(id: string, ownerUid?: string): TaskRecord | undefined {
    const found = this.tasks.find((t) => t.id === id);
    if (!found) return undefined;
    if (ownerUid !== undefined && !matchesOwner(found.ownerUid, ownerUid)) {
      return undefined;
    }
    return found;
  }

  upsertTask(task: TaskRecord): TaskRecord {
    const normalized: TaskRecord = {
      ...task,
      ownerUid: normalizeUid(task.ownerUid),
    };
    const idx = this.tasks.findIndex((t) => t.id === normalized.id);
    if (idx >= 0) {
      this.tasks[idx] = normalized;
    } else {
      this.tasks.unshift(normalized);
      this.tasks = this.tasks.slice(0, 200);
    }
    atomicWriteJson(this.tasksPath, this.tasks);
    return normalized;
  }

  // --- Media Assets ---
  listMediaAssets(ownerUid?: string): MediaAsset[] {
    return this.media
      .filter((m) => matchesOwner(m.ownerUid, ownerUid))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  getMediaAsset(id: string, ownerUid?: string): MediaAsset | undefined {
    const found = this.media.find((m) => m.id === id);
    if (!found) return undefined;
    if (ownerUid !== undefined && !matchesOwner(found.ownerUid, ownerUid)) {
      return undefined;
    }
    return found;
  }

  saveMediaAsset(asset: MediaAsset, buffer: Buffer): MediaAsset {
    const normalized: MediaAsset = {
      ...asset,
      ownerUid: normalizeUid(asset.ownerUid),
    };
    const targetFile = path.join(this.mediaAssetsDir, normalized.filename);
    fs.writeFileSync(targetFile, buffer);
    this.media.unshift(normalized);
    this.media = this.media.slice(0, 150);
    atomicWriteJson(this.mediaPath, this.media);
    return normalized;
  }

  updateMediaAsset(id: string, patch: Partial<MediaAsset>, ownerUid?: string): MediaAsset | null {
    const idx = this.media.findIndex(
      (m) => m.id === id && (ownerUid === undefined || matchesOwner(m.ownerUid, ownerUid))
    );
    if (idx < 0) return null;
    this.media[idx] = { ...this.media[idx], ...patch };
    atomicWriteJson(this.mediaPath, this.media);
    return this.media[idx];
  }

  deleteMediaAsset(id: string, ownerUid?: string): boolean {
    const asset = this.getMediaAsset(id, ownerUid);
    if (!asset) return false;
    const targetFile = path.join(this.mediaAssetsDir, path.basename(asset.filename));
    if (fs.existsSync(targetFile)) {
      try {
        fs.unlinkSync(targetFile);
      } catch {
        // ignore unlink errors
      }
    }
    this.media = this.media.filter((m) => m.id !== id);
    atomicWriteJson(this.mediaPath, this.media);
    return true;
  }

  // --- Documents Library ---
  listDocuments(q = '', ownerUid?: string): StoredDocumentItem[] {
    const clean = q.trim().toLowerCase();
    const list = this.documents
      .filter((d) => matchesOwner(d.ownerUid, ownerUid))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    if (!clean) return list;
    return list.filter(
      (d) =>
        d.filename.toLowerCase().includes(clean) ||
        d.formatName.toLowerCase().includes(clean) ||
        d.categoryName.toLowerCase().includes(clean) ||
        d.extractedText.toLowerCase().includes(clean)
    );
  }

  getDocument(id: string, ownerUid?: string): StoredDocumentItem | undefined {
    const found = this.documents.find((d) => d.id === id);
    if (!found) return undefined;
    if (ownerUid !== undefined && !matchesOwner(found.ownerUid, ownerUid)) {
      return undefined;
    }
    return found;
  }

  getDocumentsByIds(ids: string[], ownerUid?: string): StoredDocumentItem[] {
    const map = new Map(
      this.documents
        .filter((d) => ownerUid === undefined || matchesOwner(d.ownerUid, ownerUid))
        .map((d) => [d.id, d])
    );
    return ids.map((id) => map.get(id)).filter((d): d is StoredDocumentItem => Boolean(d));
  }

  saveDocument(docItem: StoredDocumentItem): StoredDocumentItem {
    const normalized: StoredDocumentItem = {
      ...docItem,
      ownerUid: normalizeUid(docItem.ownerUid),
    };
    const idx = this.documents.findIndex(
      (d) =>
        matchesOwner(d.ownerUid, normalized.ownerUid) &&
        (d.id === normalized.id ||
          (d.sha256 === normalized.sha256 && d.filename === normalized.filename))
    );
    if (idx >= 0) {
      const prev = this.documents[idx];
      this.documents[idx] = {
        ...normalized,
        id: prev.id,
        versions: normalized.versions || prev.versions,
        version: normalized.version || prev.version || 1,
      };
    } else {
      this.documents.unshift(normalized);
      this.documents = this.documents.slice(0, 180);
    }
    atomicWriteJson(this.docsPath, this.documents);
    return normalized;
  }

  createEditableDocument(input: {
    ownerUid?: string;
    filename: string;
    format: 'md' | 'txt' | 'json';
    content: string;
    author?: string;
    authorType?: 'user' | 'agent' | 'system';
    projectPath?: string;
    summary?: string;
  }): StoredDocumentItem {
    const now = new Date().toISOString();
    const ownerUid = normalizeUid(input.ownerUid);
    const ext = input.format;
    const baseName = String(input.filename || `documento.${ext}`)
      .replace(/[\\/:*?"<>|]/g, '-')
      .trim();
    const finalName = baseName.toLowerCase().endsWith(`.${ext}`) ? baseName : `${baseName}.${ext}`;
    const text = String(input.content ?? '');
    const contentHash = crypto.createHash('sha256').update(text, 'utf-8').digest('hex');
    const mimeMap = {
      md: 'text/markdown',
      txt: 'text/plain',
      json: 'application/json',
    };
    const formatNameMap = {
      md: 'Markdown',
      txt: 'Texto plano',
      json: 'JSON estructurado',
    };
    const author = (input.author || 'Usuario').trim() || 'Usuario';
    const authorType = input.authorType || 'user';
    const docItem: StoredDocumentItem = {
      id: `doc-${crypto.randomUUID().slice(0, 12)}`,
      ownerUid,
      filename: finalName,
      size: Buffer.byteLength(text, 'utf-8'),
      mimeType: mimeMap[ext],
      formatId: ext === 'md' ? 'markdown' : ext === 'json' ? 'json' : 'txt',
      formatName: formatNameMap[ext],
      category: 'documents',
      categoryName: 'Documentos editables',
      detectionMethod: 'extension',
      supportedLevel: 'full',
      validationStatus: 'valid',
      warnings: [],
      errors: [],
      metadata: { source: 'minato-doc-editor', editableFormat: ext },
      sha256: contentHash,
      extractedPreview: text.slice(0, 320),
      extractedLength: text.length,
      hasInlineImage: false,
      extractedText: text,
      truncated: false,
      editableFormat: ext,
      author,
      authorType,
      version: 1,
      versions: [
        {
          version: 1,
          savedAt: now,
          author,
          authorType,
          summary: input.summary || 'Versión inicial',
          contentHash,
          text,
        },
      ],
      createdAt: now,
      updatedAt: now,
      ...(input.projectPath ? { projectPath: input.projectPath } : {}),
    };
    this.documents.unshift(docItem);
    this.documents = this.documents.slice(0, 180);
    atomicWriteJson(this.docsPath, this.documents);
    return docItem;
  }

  updateDocumentContent(input: {
    id: string;
    ownerUid?: string;
    content: string;
    filename?: string;
    author?: string;
    authorType?: 'user' | 'agent' | 'system';
    summary?: string;
  }): StoredDocumentItem | null {
    const idx = this.documents.findIndex(
      (d) =>
        d.id === input.id &&
        (input.ownerUid === undefined || matchesOwner(d.ownerUid, input.ownerUid))
    );
    if (idx < 0) return null;
    const prev = this.documents[idx];
    const now = new Date().toISOString();
    const prevVersions = Array.isArray(prev.versions) && prev.versions.length > 0
      ? [...prev.versions]
      : [
          {
            version: prev.version || 1,
            savedAt: prev.updatedAt || prev.createdAt,
            author: prev.author || 'Sistema',
            authorType: prev.authorType || 'system',
            summary: 'Snapshot previo automático',
            contentHash: prev.sha256 || crypto.createHash('sha256').update(prev.extractedText || '', 'utf-8').digest('hex'),
            text: prev.extractedText || '',
          },
        ];
    const nextVersion = Math.max(...prevVersions.map((v) => v.version), prev.version || 1) + 1;
    const nextText = String(input.content ?? '');
    const contentHash = crypto.createHash('sha256').update(nextText, 'utf-8').digest('hex');
    const author = (input.author || 'Usuario').trim() || 'Usuario';
    const authorType = input.authorType || 'user';
    const updatedVersions = [
      {
        version: nextVersion,
        savedAt: now,
        author,
        authorType,
        summary: (input.summary || `Actualización v${nextVersion}`).trim(),
        contentHash,
        text: nextText,
      },
      ...prevVersions,
    ].slice(0, 40);

    const updated: StoredDocumentItem = {
      ...prev,
      filename: input.filename?.trim()
        ? input.filename.replace(/[\\/:*?"<>|]/g, '-').trim()
        : prev.filename,
      size: Buffer.byteLength(nextText, 'utf-8'),
      sha256: contentHash,
      extractedText: nextText,
      extractedPreview: nextText.slice(0, 320),
      truncated: false,
      author,
      authorType,
      version: nextVersion,
      versions: updatedVersions,
      updatedAt: now,
    };
    this.documents[idx] = updated;
    atomicWriteJson(this.docsPath, this.documents);
    return updated;
  }

  restoreDocumentVersion(input: {
    id: string;
    ownerUid?: string;
    version: number;
    author?: string;
  }): StoredDocumentItem | null {
    const existing = this.getDocument(input.id, input.ownerUid);
    if (!existing || !Array.isArray(existing.versions)) return null;
    const target = existing.versions.find((v) => v.version === input.version);
    if (!target) return null;
    return this.updateDocumentContent({
      id: existing.id,
      ownerUid: input.ownerUid,
      content: target.text,
      author: input.author || 'Usuario',
      authorType: 'user',
      summary: `Restaurado desde versión v${target.version}`,
    });
  }

  deleteDocument(id: string, ownerUid?: string): boolean {
    const before = this.documents.length;
    this.documents = this.documents.filter(
      (d) => !(d.id === id && (ownerUid === undefined || matchesOwner(d.ownerUid, ownerUid)))
    );
    if (this.documents.length !== before) {
      atomicWriteJson(this.docsPath, this.documents);
      return true;
    }
    return false;
  }

  // --- Repositories ---
  listRepos(ownerUid?: string): RepoSource[] {
    return this.repos
      .filter((r) => matchesOwner(r.ownerUid, ownerUid))
      .sort((a, b) => b.lastSyncedAt.localeCompare(a.lastSyncedAt));
  }

  upsertRepo(repo: RepoSource): RepoSource {
    const normalized: RepoSource = {
      ...repo,
      ownerUid: normalizeUid(repo.ownerUid),
    };
    const idx = this.repos.findIndex(
      (r) =>
        matchesOwner(r.ownerUid, normalized.ownerUid) &&
        (r.id === normalized.id || r.localPath === normalized.localPath)
    );
    if (idx >= 0) {
      this.repos[idx] = normalized;
    } else {
      this.repos.unshift(normalized);
      this.repos = this.repos.slice(0, 60);
    }
    atomicWriteJson(this.reposPath, this.repos);
    return normalized;
  }

  deleteRepo(id: string, ownerUid?: string): boolean {
    const before = this.repos.length;
    this.repos = this.repos.filter(
      (r) => !(r.id === id && (ownerUid === undefined || matchesOwner(r.ownerUid, ownerUid)))
    );
    if (this.repos.length !== before) {
      atomicWriteJson(this.reposPath, this.repos);
      return true;
    }
    return false;
  }

  // --- Project Saved Research (Información Universal) ---
  listProjectResearch(projectId: string, ownerUid?: string): ProjectResearchItem[] {
    return this.projectResearch
      .filter(
        (item) =>
          matchesOwner(item.ownerUid, ownerUid) &&
          (!projectId || item.projectId === projectId)
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  saveProjectResearch(
    input: Omit<ProjectResearchItem, 'id' | 'ownerUid' | 'createdAt'>,
    ownerUid?: string
  ): ProjectResearchItem {
    const item: ProjectResearchItem = {
      ...input,
      id: `res-${crypto.randomUUID().slice(0, 10)}`,
      ownerUid: normalizeUid(ownerUid),
      createdAt: new Date().toISOString(),
    };
    this.projectResearch.unshift(item);
    this.projectResearch = this.projectResearch.slice(0, 300);
    atomicWriteJson(this.projectResearchPath, this.projectResearch);
    return item;
  }

  deleteProjectResearch(id: string, ownerUid?: string, projectId?: string): boolean {
    const before = this.projectResearch.length;
    this.projectResearch = this.projectResearch.filter(
      (item) =>
        !(
          item.id === id &&
          (!projectId || item.projectId === projectId) &&
          (ownerUid === undefined || matchesOwner(item.ownerUid, ownerUid))
        )
    );
    if (this.projectResearch.length !== before) {
      atomicWriteJson(this.projectResearchPath, this.projectResearch);
      return true;
    }
    return false;
  }

  deleteProjectResearchByProject(projectId: string, ownerUid?: string): number {
    const cleanId = String(projectId || '').trim();
    if (!cleanId) return 0;
    const before = this.projectResearch.length;
    this.projectResearch = this.projectResearch.filter(
      (item) =>
        !(
          item.projectId === cleanId &&
          (ownerUid === undefined || matchesOwner(item.ownerUid, ownerUid))
        )
    );
    const removed = before - this.projectResearch.length;
    if (removed > 0) {
      atomicWriteJson(this.projectResearchPath, this.projectResearch);
    }
    return removed;
  }
}
