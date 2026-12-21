import crypto from 'node:crypto';
import type { AgentRole } from '../../types.ts';
import type { VersionedPersistenceManager } from '../persistence.ts';
import type {
  BusMessageStatus,
  BusMessageType,
  EngineeringPhase,
  StructuredBusMessage,
  StructuredBusReference,
} from '../types.ts';

const STORE_NAME = 'bus-messages';

export function normalizeBusOwnerUid(ownerUid?: string): string {
  if (typeof ownerUid !== 'string') return 'system';
  const cleaned = ownerUid.trim().replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 128);
  return cleaned || 'system';
}

export class EngineeringMessageBus {
  private readonly persistence?: VersionedPersistenceManager;
  private messages: StructuredBusMessage[] = [];
  private readonly maxPersistedMessages = 800;

  constructor(persistence?: VersionedPersistenceManager) {
    this.persistence = persistence;
    if (this.persistence) {
      const loaded = this.persistence.loadStore<StructuredBusMessage[]>(STORE_NAME, [], {
        validate: (d): d is StructuredBusMessage[] => Array.isArray(d),
      });
      this.messages = loaded.data;
    }
  }

  private persist(): void {
    if (!this.persistence) return;
    if (this.messages.length > this.maxPersistedMessages) {
      this.messages = this.messages.slice(-this.maxPersistedMessages);
    }
    this.persistence.saveStore(STORE_NAME, this.messages);
  }

  publish(input: {
    runId: string;
    ownerUid?: string;
    taskId?: string;
    round: number;
    phase?: EngineeringPhase;
    fromAgentId: string;
    fromAgentName: string;
    fromRole?: string;
    toAgentId: string | 'all';
    type: BusMessageType;
    content: string;
    summary?: string;
    references?: StructuredBusReference[];
    evidence?: string[];
    dependencies?: string[];
    status?: BusMessageStatus;
  }): StructuredBusMessage {
    const cleanContent = String(input.content || '').trim();
    const cleanSummary =
      String(input.summary || '').trim() ||
      cleanContent.replace(/\s+/g, ' ').slice(0, 320);

    const msg: StructuredBusMessage = {
      id: `engbus-${crypto.randomUUID().slice(0, 10)}`,
      runId: input.runId,
      ownerUid: normalizeBusOwnerUid(input.ownerUid),
      taskId: input.taskId,
      round: input.round,
      phase: input.phase,
      fromAgentId: input.fromAgentId,
      fromAgentName: input.fromAgentName,
      fromRole: input.fromRole,
      toAgentId: input.toAgentId,
      type: input.type,
      content: cleanContent,
      summary: cleanSummary,
      references: Array.isArray(input.references) ? input.references : [],
      evidence: Array.isArray(input.evidence) ? input.evidence : [],
      dependencies: Array.isArray(input.dependencies) ? input.dependencies : [],
      status: input.status || 'delivered',
      timestamp: new Date().toISOString(),
    };

    this.messages.push(msg);
    this.persist();
    return msg;
  }

  updateStatus(messageId: string, status: BusMessageStatus): StructuredBusMessage | null {
    const msg = this.messages.find((m) => m.id === messageId);
    if (!msg) return null;
    msg.status = status;
    this.persist();
    return { ...msg };
  }

  listForRun(runId: string, ownerUid?: string): StructuredBusMessage[] {
    if (ownerUid !== undefined) {
      if (typeof ownerUid !== 'string') return [];
      const safeOwner = ownerUid.trim().replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 128);
      if (!safeOwner) return [];
      return this.messages
        .filter(
          (m) =>
            m.runId === runId &&
            typeof m.ownerUid === 'string' &&
            m.ownerUid.trim() === safeOwner
        )
        .map((m) => ({ ...m }));
    }
    return this.messages.filter((m) => m.runId === runId).map((m) => ({ ...m }));
  }

  listRecent(limit = 100, ownerUid?: string): StructuredBusMessage[] {
    const capped = Math.max(1, Math.min(200, Math.floor(Number(limit) || 100)));
    if (ownerUid !== undefined) {
      if (typeof ownerUid !== 'string') return [];
      const safeOwner = ownerUid.trim().replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 128);
      if (!safeOwner) return [];
      return this.messages
        .filter((m) => typeof m.ownerUid === 'string' && m.ownerUid.trim() === safeOwner)
        .slice(-capped)
        .reverse()
        .map((m) => ({ ...m }));
    }
    return this.messages.slice(-capped).reverse().map((m) => ({ ...m }));
  }

  /**
   * Selects relevant structured messages for a specific agent/role instead of dumping full raw history.
   */
  selectContextForAgent(
    runId: string,
    agentId: string,
    role: AgentRole | string,
    maxMessages = 10
  ): string {
    const runMessages = this.messages.filter((m) => m.runId === runId);
    if (runMessages.length === 0) return '';

    const preferredTypesByRole: Record<string, BusMessageType[]> = {
      architect: ['plan', 'evidence', 'contradiction', 'decision', 'warning'],
      researcher: ['plan', 'evidence', 'warning'],
      analyst: ['plan', 'evidence', 'proposal', 'contradiction', 'warning'],
      developer: ['plan', 'proposal', 'critique', 'evidence', 'decision', 'error'],
      designer: ['plan', 'proposal', 'critique', 'decision'],
      auditor: ['proposal', 'result', 'evidence', 'contradiction', 'error', 'warning'],
      documenter: ['plan', 'decision', 'result', 'evidence'],
    };
    const preferred = new Set<BusMessageType>(
      preferredTypesByRole[String(role)] || ['plan', 'proposal', 'critique', 'decision', 'warning']
    );

    const scored = runMessages
      .filter(
        (m) =>
          m.toAgentId === 'all' ||
          m.toAgentId === agentId ||
          m.fromAgentId === agentId ||
          preferred.has(m.type)
      )
      .map((m, idx) => {
        let priority = 0;
        if (m.toAgentId === agentId) priority += 4;
        if (preferred.has(m.type)) priority += 3;
        if (m.type === 'contradiction' || m.type === 'decision' || m.type === 'error') priority += 2;
        if (m.evidence.length > 0) priority += 1;
        return { msg: m, score: priority + idx * 0.05 };
      })
      .sort((a, b) => a.score - b.score)
      .slice(-maxMessages)
      .map((entry) => entry.msg);

    if (scored.length === 0) return '';
    return scored
      .map((m) => {
        const refs =
          m.references.length > 0
            ? ` [Refs: ${m.references.slice(0, 3).map((r) => r.target).join(', ')}]`
            : '';
        const ev =
          m.evidence.length > 0
            ? ` [Evidencia: ${m.evidence.slice(0, 2).join('; ')}]`
            : '';
        return `[Ronda ${m.round}${m.phase ? `/${m.phase}` : ''} · ${m.type.toUpperCase()} · ${m.fromAgentName} → ${m.toAgentId}]: ${m.summary}${refs}${ev}`;
      })
      .join('\n');
  }
}
