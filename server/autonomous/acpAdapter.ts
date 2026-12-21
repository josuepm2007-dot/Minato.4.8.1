import crypto from 'node:crypto';
import { SPECIALIZED_AGENT_CATALOG } from '../engineering/agents/catalog.ts';
import type { MultiAgentMessageBus } from '../orchestrator/messageBus.ts';
import type { AcpAgentCapability, AcpCompatibilityReport, AcpEnvelope } from './types.ts';

function inferEnginesForAgent(role: string, specialty: string): AcpAgentCapability['autonomousEngines'] {
  const lower = `${role} ${specialty}`.toLowerCase();
  const engines = new Set<AcpAgentCapability['autonomousEngines'][number]>();
  if (/(research|investiga|web|evalua|doc)/.test(lower)) engines.add('browser');
  if (/(dev|build|test|refactor|arch|backend|frontend|api|database|devops|qa)/.test(lower)) {
    engines.add('workspace');
  }
  if (/(plan|supervis|workflow|automat)/.test(lower)) engines.add('workflow');
  if (/(tool|integrat|api|mcp|security|audit|permis)/.test(lower)) engines.add('mcp');
  if (/(desktop|ui|linux|sistema|devops|qa)/.test(lower)) engines.add('computer_use');
  if (engines.size === 0) engines.add('workspace');
  return Array.from(engines);
}

/**
 * Internal ACP/1.0-compatible envelope adapter bridging MINATO's existing 32 specialized
 * agents and MultiAgentMessageBus WITHOUT duplicating or replacing them.
 *
 * Honesty notice: This is an in-process internal protocol (`ACP/1.0-minato-internal`),
 * NOT an external standard Agent Communication Protocol HTTP/wire daemon.
 */
export class AcpAdapter {
  private readonly messageBus?: MultiAgentMessageBus;
  private envelopes = new Map<string, AcpEnvelope[]>();
  private cancelledRuns = new Set<string>();

  constructor(options?: { messageBus?: MultiAgentMessageBus }) {
    this.messageBus = options?.messageBus;
  }

  getCompatibilityReport(): AcpCompatibilityReport {
    return {
      protocolId: 'ACP/1.0-minato-internal',
      standardAcpCompliant: false,
      externalWireDaemon: false,
      transport: 'in-process MultiAgentMessageBus bridge',
      note: 'Adaptador interno sobre MultiAgentMessageBus con sobres tipados, correlación, sesiones, estados y cancelación. No implementa un daemon ACP estándar externo.',
      capabilities: [
        'agent_discovery',
        'typed_envelopes',
        'correlation_id',
        'session_tracking',
        'state_lifecycle',
        'error_escalation',
        'run_cancellation',
      ],
      agentsBridged: SPECIALIZED_AGENT_CATALOG.length,
    };
  }

  listAgentCapabilities(): AcpAgentCapability[] {
    return SPECIALIZED_AGENT_CATALOG.map((agent) => ({
      id: agent.id,
      name: agent.name,
      role: agent.baseRole,
      domain: agent.domain,
      specialty: agent.specialty,
      canWriteWorkspace: agent.permissions.canWriteWorkspace,
      allowedTools: [...agent.allowedTools],
      autonomousEngines: inferEnginesForAgent(agent.specializedRole, agent.specialty),
    }));
  }

  sendEnvelope(
    input: Omit<AcpEnvelope, 'id' | 'protocol' | 'timestamp' | 'state'> & {
      state?: AcpEnvelope['state'];
    }
  ): AcpEnvelope {
    const env: AcpEnvelope = {
      ...input,
      id: `acp-${crypto.randomUUID().slice(0, 8)}`,
      protocol: 'ACP/1.0-minato-internal',
      correlationId: input.correlationId || `corr-${crypto.randomUUID().slice(0, 8)}`,
      state:
        input.state ||
        (input.type === 'error_escalation'
          ? 'failed'
          : input.type === 'cancel'
            ? 'cancelled'
            : input.type === 'verification_report'
              ? 'completed'
              : 'dispatched'),
      timestamp: new Date().toISOString(),
    };
    const list = this.envelopes.get(input.runId) || [];
    list.push(env);
    if (list.length > 200) list.shift();
    this.envelopes.set(input.runId, list);

    // Bridge directly into MINATO's existing MultiAgentMessageBus
    if (this.messageBus) {
      const busType =
        input.type === 'verification_report'
          ? 'evidence'
          : input.type === 'error_escalation' || input.type === 'cancel'
            ? 'warning'
            : input.type === 'task_dispatch'
              ? 'plan'
              : 'proposal';
      this.messageBus.publish({
        runId: input.runId,
        round: 1,
        fromAgentId: input.fromAgentId,
        fromAgentName: input.fromAgentName,
        toAgentId: input.toAgentId,
        type: busType,
        summary: `[ACP:${env.state}] ${input.summary}`,
        referencedFiles: [],
      });
    }

    return env;
  }

  cancelRun(runId: string, reason = 'Cancelado por el usuario.'): AcpEnvelope {
    this.cancelledRuns.add(runId);
    return this.sendEnvelope({
      runId,
      type: 'cancel',
      state: 'cancelled',
      fromAgentId: 'autonomous-hub',
      fromAgentName: 'Autonomous Control Hub',
      toAgentId: 'broadcast',
      summary: reason,
    });
  }

  isRunCancelled(runId: string): boolean {
    return this.cancelledRuns.has(runId);
  }

  listEnvelopes(runId?: string, correlationId?: string): AcpEnvelope[] {
    const base = runId ? [...(this.envelopes.get(runId) || [])] : Array.from(this.envelopes.values()).flat();
    const filtered = correlationId ? base.filter((e) => e.correlationId === correlationId) : base;
    return filtered.sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, 120);
  }
}
