import type { IntelligenceLogCenter } from '../intelligenceLogs.ts';
import type { ProviderRegistry } from '../providers.ts';
import type { StudioStore } from '../studioStore.ts';
import type { UsageTracker } from '../usageTracker.ts';
import type { WorkspaceManager } from '../workspace.ts';
import { ToolCapabilityRegistry } from '../capabilities/toolRegistry.ts';
import { EngineeringMessageBus } from './communication/bus.ts';
import { ConsensusEngine } from './consensus/engine.ts';
import { ContextEngine } from './context/engine.ts';
import { EvaluationEngine } from './evaluation/engine.ts';
import { ExtensionRegistry } from './extensions/registry.ts';
import { IncrementalBuildTracker } from './incrementalBuilder.ts';
import { WorkspaceIsolationManager } from './isolation/worktree.ts';
import { ContinuousLearningEngine } from './learning/engine.ts';
import { VersionedPersistenceManager } from './persistence.ts';
import { QualityGateRunner } from './quality/gates.ts';
import { SecurityAuditEngine } from './security/audit.ts';
import { SkillRegistry } from './skills/registry.ts';
import type { EngineeringDashboardOverview, EngineeringDomain } from './types.ts';
import { WORKFLOW_CATALOG, WorkflowEngine } from './workflows/engine.ts';

export class MinatoEngineeringCore {
  readonly persistence: VersionedPersistenceManager;
  readonly bus: EngineeringMessageBus;
  readonly consensus: ConsensusEngine;
  readonly skills: SkillRegistry;
  readonly learning: ContinuousLearningEngine;
  readonly evaluation: EvaluationEngine;
  readonly context: ContextEngine;
  readonly qualityGates: QualityGateRunner;
  readonly securityAudit: SecurityAuditEngine;
  readonly isolation: WorkspaceIsolationManager;
  readonly workflows: WorkflowEngine;
  readonly capabilities: ToolCapabilityRegistry;
  readonly extensions: ExtensionRegistry;
  readonly incrementalBuilder: IncrementalBuildTracker;

  constructor(customBaseDir?: string) {
    this.persistence = new VersionedPersistenceManager(customBaseDir);
    this.bus = new EngineeringMessageBus(this.persistence);
    this.consensus = new ConsensusEngine();
    this.skills = new SkillRegistry(this.persistence);
    this.learning = new ContinuousLearningEngine(this.persistence);
    this.evaluation = new EvaluationEngine(this.persistence);
    this.context = new ContextEngine();
    this.qualityGates = new QualityGateRunner(this.persistence);
    this.securityAudit = new SecurityAuditEngine();
    this.isolation = new WorkspaceIsolationManager();
    this.workflows = new WorkflowEngine(this.persistence, this.qualityGates);
    this.capabilities = new ToolCapabilityRegistry(this.persistence);
    this.extensions = new ExtensionRegistry(this.persistence);
    this.incrementalBuilder = new IncrementalBuildTracker();
  }

  buildDashboardOverview(params: {
    studioStore: StudioStore;
    usageTracker: UsageTracker;
    workspace: WorkspaceManager;
    providers?: ProviderRegistry;
    logs?: IntelligenceLogCenter;
    pausedRunIds?: string[];
    activeRunIds?: string[];
    ownerUid?: string;
  }): EngineeringDashboardOverview {
    const persistenceHealth = this.persistence.inspectHealth([
      'skills',
      'learnings',
      'evaluations',
      'workflows',
      'bus-messages',
      'quality-gates',
      'extensions',
    ]);
    const schemaVersions: Record<string, number> = {};
    for (const s of persistenceHealth.stores) {
      schemaVersions[s.storeName] = s.schemaVersion;
    }

    const ownerUid = params.ownerUid || 'local';
    const agents = params.studioStore.listAgents(ownerUid);
    const byDomain: Record<EngineeringDomain | 'other', number> = {
      architecture: 0,
      development: 0,
      quality: 0,
      security: 0,
      intelligence: 0,
      other: 0,
    };
    for (const a of agents) {
      if (a.domain && a.domain in byDomain) {
        byDomain[a.domain] += 1;
      } else {
        byDomain.other += 1;
      }
    }

    const sessions = params.studioStore.listGlobalSessions(ownerUid);
    const allRuns = sessions.flatMap((s) => s.runs || []);
    const activeSet = new Set(params.activeRunIds || []);
    const pausedSet = new Set(params.pausedRunIds || []);
    let completedRuns = 0;
    let failedRuns = 0;
    let cancelledRuns = 0;
    const durations: number[] = [];

    for (const r of allRuns) {
      if (r.status === 'completed') completedRuns += 1;
      else if (r.status === 'error') failedRuns += 1;
      else if (r.status === 'cancelled') cancelledRuns += 1;

      if (r.finishedAt && r.createdAt) {
        const ms = Date.parse(r.finishedAt) - Date.parse(r.createdAt);
        if (Number.isFinite(ms) && ms >= 0) durations.push(ms);
      }
    }

    const terminalRuns = completedRuns + failedRuns;
    const successRatePct =
      terminalRuns > 0 ? Math.round((completedRuns / terminalRuns) * 100) : null;
    const avgDurationMs =
      durations.length > 0
        ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
        : null;

    const usageSummary = params.usageTracker.getSummarySnapshot(
      params.providers ? params.providers.listPublic(ownerUid) : [],
      ownerUid
    );
    const skillsList = this.skills.list();
    const learningsList = this.learning.list();
    const wfRuns = this.workflows.listRuns(200);
    const evalRuns = this.evaluation.listRuns(200);
    const incidents = params.logs ? params.logs.listIncidents({ ownerUid, limit: 500 }) : [];

    return {
      generatedAt: new Date().toISOString(),
      persistence: {
        healthy: persistenceHealth.healthy,
        schemaVersions,
        backupCount: persistenceHealth.backups.length,
        corruptedStores: persistenceHealth.corruptedStores,
      },
      agents: {
        total: agents.length,
        enabled: agents.filter((a) => a.enabled).length,
        byDomain,
      },
      runs: {
        totalSessions: sessions.length,
        totalRuns: allRuns.length,
        activeRuns: activeSet.size,
        pausedRuns: pausedSet.size,
        completedRuns,
        failedRuns,
        cancelledRuns,
        successRatePct,
        avgDurationMs,
      },
      usage: {
        totalTokens: usageSummary.totals.totalTokens,
        providerReportedTokens: usageSummary.totals.providerReportedTokens,
        estimatedTokens: usageSummary.totals.estimatedTokens,
        estimatedCostUsd: usageSummary.totals.estimatedCostUsd ?? null,
        costNotice:
          usageSummary.totals.providerReportedTokens > 0
            ? 'Tokens reportados por proveedor combinados con estimaciones locales; costo USD aproximado según tarifas de referencia cuando aplica.'
            : 'Sin tokens reportados por proveedor; métricas locales o estimadas.',
        requests: usageSummary.totals.requests,
        failedRequests: usageSummary.totals.failedRequests,
      },
      skills: {
        total: skillsList.length,
        active: skillsList.filter((s) => s.status === 'active').length,
        inactive: skillsList.filter((s) => s.status === 'inactive').length,
        deprecated: skillsList.filter((s) => s.status === 'deprecated').length,
      },
      learnings: {
        total: learningsList.length,
        candidate: learningsList.filter((l) => l.state === 'Candidate').length,
        evaluating: learningsList.filter((l) => l.state === 'Evaluating').length,
        approved: learningsList.filter((l) => l.state === 'Approved').length,
        rejected: learningsList.filter((l) => l.state === 'Rejected').length,
        deprecated: learningsList.filter((l) => l.state === 'Deprecated').length,
      },
      workflows: {
        catalogCount: WORKFLOW_CATALOG.length,
        totalExecutions: wfRuns.length,
        completedExecutions: wfRuns.filter((w) => w.status === 'completed').length,
        failedExecutions: wfRuns.filter((w) => w.status === 'failed').length,
      },
      evaluations: {
        totalRuns: evalRuns.length,
        passedRuns: evalRuns.filter((e) => e.passed).length,
        avgScore:
          evalRuns.length > 0
            ? Number(
                (
                  evalRuns.reduce((sum, e) => sum + e.overallScore, 0) /
                  evalRuns.length
                ).toFixed(3)
              )
            : null,
        regressionsDetected: evalRuns.filter((e) => e.regressionDetected).length,
      },
      incidents: {
        total: incidents.length,
        resolved: incidents.filter((i) => i.finalStatus === 'resolved').length,
        escalated: incidents.filter((i) => i.finalStatus === 'escalated').length,
        rolledBack: incidents.filter(
          (i) => i.repairOutcome === 'rolled_back' || i.testResults?.rolledBack
        ).length,
      },
      latestQualityGate: (() => {
        const latest = this.qualityGates.listReports(1)[0];
        if (!latest) return null;
        return {
          id: latest.id,
          timestamp: latest.timestamp,
          overallStatus: latest.overallStatus,
          passCount: latest.passCount,
          failCount: latest.failCount,
          warningCount: latest.warningCount,
        };
      })(),
      latestWorkflowRun: (() => {
        const latestWf = wfRuns[0];
        if (!latestWf) return null;
        return {
          id: latestWf.id,
          workflowId: latestWf.workflowId,
          status: latestWf.status,
          startedAt: latestWf.startedAt,
          touchedFilesCount: latestWf.touchedFiles?.length || 0,
        };
      })(),
      activeProjectPath: params.workspace.getActivePath(ownerUid) || '',
    };
  }
}
