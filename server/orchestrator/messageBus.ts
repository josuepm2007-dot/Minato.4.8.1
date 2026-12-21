import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '../cryptoVault.ts';
import type { AgentProfile } from '../types.ts';

export type BusMessageType =
  | 'plan'
  | 'proposal'
  | 'critique'
  | 'evidence'
  | 'decision'
  | 'warning';

export interface AgentBusMessage {
  id: string;
  runId: string;
  taskId?: string;
  round: number;
  fromAgentId: string;
  fromAgentName: string;
  toAgentId: string | 'broadcast';
  type: BusMessageType;
  summary: string;
  contentHash?: string;
  objective?: string;
  dependsOn?: string[];
  referencedFiles: string[];
  contradictionDetected?: boolean;
  conflictResolution?: string;
  timestamp: string;
}

export interface AgentDagStep {
  agentId: string;
  dependsOnAgentIds: string[];
  layer: number;
}

interface PersistedBusFile {
  schemaVersion: number;
  storeName: string;
  updatedAt: string;
  checksumSha256: string;
  data: AgentBusMessage[];
}

export class MultiAgentMessageBus {
  private messagesByRun = new Map<string, AgentBusMessage[]>();
  private duplicatesByRun = new Map<string, number>();
  private emptyRejectedByRun = new Map<string, number>();
  private storageFile?: string;
  private static readonly MAX_MESSAGES_PER_RUN = 200;
  private static readonly MAX_PERSISTED_TOTAL = 600;

  constructor(options?: { storageFile?: string }) {
    if (options?.storageFile) {
      this.attachStorageFile(options.storageFile);
    }
  }

  /**
   * Attaches a JSON persistence file (e.g. `engineering/bus-messages.v1.json`)
   * without erasing existing entries on disk.
   */
  attachStorageFile(filePath: string): void {
    this.storageFile = filePath;
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!this.storageFile) return;
    try {
      if (!fs.existsSync(this.storageFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.storageFile, 'utf-8')) as Partial<PersistedBusFile> & {
        items?: AgentBusMessage[];
      };
      const arr = Array.isArray(raw.data)
        ? raw.data
        : Array.isArray(raw.items)
          ? raw.items
          : [];
      for (const msg of arr) {
        if (!msg || typeof msg.runId !== 'string' || typeof msg.id !== 'string') continue;
        const list = this.messagesByRun.get(msg.runId) || [];
        if (!list.some((m) => m.id === msg.id)) {
          list.push(msg);
          if (list.length > MultiAgentMessageBus.MAX_MESSAGES_PER_RUN) list.shift();
          this.messagesByRun.set(msg.runId, list);
        }
      }
    } catch {
      // Keep running in-memory if persisted file is temporarily unreadable
    }
  }

  private persistToDisk(): void {
    if (!this.storageFile) return;
    try {
      const all: AgentBusMessage[] = [];
      for (const list of this.messagesByRun.values()) {
        all.push(...list);
      }
      all.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
      const bounded = all.slice(-MultiAgentMessageBus.MAX_PERSISTED_TOTAL);
      const serializedData = JSON.stringify(bounded);
      const payload: PersistedBusFile = {
        schemaVersion: 1,
        storeName: 'bus-messages',
        updatedAt: new Date().toISOString(),
        checksumSha256: crypto.createHash('sha256').update(serializedData).digest('hex'),
        data: bounded,
      };
      const dir = path.dirname(this.storageFile);
      fs.mkdirSync(dir, { recursive: true });
      const tmpPath = `${this.storageFile}.tmp-${crypto.randomUUID().slice(0, 8)}`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf-8');
      fs.renameSync(tmpPath, this.storageFile);
    } catch {
      // Non-fatal: keep messages in memory
    }
  }

  publish(input: Omit<AgentBusMessage, 'id' | 'timestamp'>): AgentBusMessage {
    const safeSummary = redactSecrets(String(input.summary || '')).trim().slice(0, 1000);
    if (!safeSummary) {
      this.emptyRejectedByRun.set(
        input.runId,
        (this.emptyRejectedByRun.get(input.runId) || 0) + 1
      );
      return {
        ...input,
        summary: '',
        contentHash: 'empty-rejected',
        id: `bus-rejected-${crypto.randomUUID().slice(0, 8)}`,
        timestamp: new Date().toISOString(),
      };
    }
    const contentHash =
      input.contentHash ||
      crypto.createHash('sha256').update(`${input.fromAgentId}:${input.type}:${safeSummary}`).digest('hex').slice(0, 24);
    const list = this.messagesByRun.get(input.runId) || [];
    const existingDup = list.find(
      (m) =>
        m.fromAgentId === input.fromAgentId &&
        m.toAgentId === input.toAgentId &&
        m.type === input.type &&
        m.contentHash === contentHash
    );
    if (existingDup) {
      this.duplicatesByRun.set(
        input.runId,
        (this.duplicatesByRun.get(input.runId) || 0) + 1
      );
      return existingDup;
    }
    const msg: AgentBusMessage = {
      ...input,
      summary: safeSummary,
      objective: input.objective ? redactSecrets(input.objective).slice(0, 300) : undefined,
      conflictResolution: input.conflictResolution
        ? redactSecrets(input.conflictResolution).slice(0, 300)
        : undefined,
      contentHash,
      id: `bus-${crypto.randomUUID().slice(0, 8)}`,
      timestamp: new Date().toISOString(),
    };
    list.push(msg);
    if (list.length > MultiAgentMessageBus.MAX_MESSAGES_PER_RUN) list.shift();
    this.messagesByRun.set(input.runId, list);
    this.persistToDisk();
    return msg;
  }

  getRunDiagnostics(runId: string): {
    messagesCount: number;
    duplicatesDetected: number;
    emptyRejectedCount: number;
    contradictionsCount: number;
  } {
    const list = this.messagesByRun.get(runId) || [];
    return {
      messagesCount: list.length,
      duplicatesDetected: this.duplicatesByRun.get(runId) || 0,
      emptyRejectedCount: this.emptyRejectedByRun.get(runId) || 0,
      contradictionsCount: list.filter((m) => m.contradictionDetected).length,
    };
  }

  listForRun(runId: string): AgentBusMessage[] {
    return [...(this.messagesByRun.get(runId) || [])];
  }

  listRecent(limit = 60): AgentBusMessage[] {
    const all: AgentBusMessage[] = [];
    for (const list of this.messagesByRun.values()) {
      all.push(...list);
    }
    return all
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
      .slice(0, Math.max(1, Math.min(300, limit)));
  }

  buildContextForAgent(runId: string, agentId: string, maxItems = 12): string {
    const relevant = (this.messagesByRun.get(runId) || [])
      .filter((m) => m.toAgentId === 'broadcast' || m.toAgentId === agentId || m.fromAgentId === agentId)
      .slice(-maxItems);
    if (relevant.length === 0) return '';
    return relevant
      .map(
        (m) =>
          `[Ronda ${m.round} · ${m.type.toUpperCase()} · ${m.fromAgentName} → ${m.toAgentId}]: ${m.summary}`
      )
      .join('\n');
  }
}

export function buildAgentExecutionDag(agents: AgentProfile[]): AgentDagStep[] {
  const byRole = new Map<string, string[]>();
  for (const a of agents) {
    const arr = byRole.get(a.role) || [];
    arr.push(a.id);
    byRole.set(a.role, arr);
  }
  const architects = [...(byRole.get('architect') || []), ...(byRole.get('researcher') || []), ...(byRole.get('analyst') || [])];
  const builders = [...(byRole.get('developer') || []), ...(byRole.get('designer') || [])];

  return agents.map((a) => {
    if (a.role === 'architect' || a.role === 'researcher' || a.role === 'analyst' || a.role === 'creative') {
      return { agentId: a.id, dependsOnAgentIds: [], layer: 0 };
    }
    if (a.role === 'developer' || a.role === 'designer') {
      const deps = architects.filter((id) => id !== a.id);
      return { agentId: a.id, dependsOnAgentIds: deps, layer: deps.length > 0 ? 1 : 0 };
    }
    if (a.role === 'auditor' || a.role === 'documenter') {
      const deps = [...architects, ...builders].filter((id) => id !== a.id);
      return { agentId: a.id, dependsOnAgentIds: deps, layer: deps.length > 0 ? 2 : 0 };
    }
    return { agentId: a.id, dependsOnAgentIds: [], layer: 0 };
  });
}
