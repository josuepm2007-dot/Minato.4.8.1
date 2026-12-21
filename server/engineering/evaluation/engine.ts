import crypto from 'node:crypto';
import type { VersionedPersistenceManager } from '../persistence.ts';
import { ConsensusEngine } from '../consensus/engine.ts';
import { ContinuousLearningEngine } from '../learning/engine.ts';
import type {
  EvaluationCriteriaResult,
  EvaluationRunRecord,
} from '../types.ts';

const STORE_NAME = 'evaluations';

export interface BenchmarkDefinition {
  id: string;
  name: string;
  description: string;
  subjectType: EvaluationRunRecord['subjectType'];
}

export const BUILTIN_BENCHMARKS: BenchmarkDefinition[] = [
  {
    id: 'bench-consensus-discrimination',
    name: 'Discriminación de Consenso Multi-Agente',
    description:
      'Verifica que el motor distingue consenso real vs desacuerdo y falta de evidencia.',
    subjectType: 'system',
  },
  {
    id: 'bench-approval-integrity',
    name: 'Integridad de Aprobaciones & Bloqueos',
    description:
      'Verifica que propuestas sin evidencia ni consenso sean escaladas en vez de auto-aprobadas.',
    subjectType: 'system',
  },
  {
    id: 'bench-learning-governance',
    name: 'Gobernanza de Aprendizaje Continuo',
    description:
      'Verifica deduplicación y bloqueo de auto-promoción sin evaluación.',
    subjectType: 'system',
  },
];

export class EvaluationEngine {
  private readonly persistence?: VersionedPersistenceManager;
  private runs: EvaluationRunRecord[] = [];

  constructor(persistence?: VersionedPersistenceManager) {
    this.persistence = persistence;
    if (this.persistence) {
      const loaded = this.persistence.loadStore<EvaluationRunRecord[]>(STORE_NAME, [], {
        validate: (d): d is EvaluationRunRecord[] => Array.isArray(d),
      });
      this.runs = loaded.data;
    }
  }

  private persist(): void {
    if (!this.persistence) return;
    if (this.runs.length > 300) {
      this.runs = this.runs.slice(0, 300);
    }
    this.persistence.saveStore(STORE_NAME, this.runs);
  }

  listRuns(limit = 60): EvaluationRunRecord[] {
    return this.runs.slice(0, limit).map((r) => ({ ...r }));
  }

  listBenchmarks(): BenchmarkDefinition[] {
    return [...BUILTIN_BENCHMARKS];
  }

  private getLatestBaselineScore(benchmarkId: string, subjectId: string): number | undefined {
    const previous = this.runs.find(
      (r) => r.benchmarkId === benchmarkId && r.subjectId === subjectId
    );
    return previous?.overallScore;
  }

  recordEvaluation(input: {
    benchmarkId: string;
    benchmarkName: string;
    subjectType: EvaluationRunRecord['subjectType'];
    subjectId: string;
    providerName?: string;
    modelId?: string;
    criteria: EvaluationCriteriaResult[];
    latencyMs: number;
    inputTokens?: number;
    outputTokens?: number;
    estimatedCostUsd?: number | null;
    costBasis?: EvaluationRunRecord['costBasis'];
  }): EvaluationRunRecord {
    const baselineScore = this.getLatestBaselineScore(input.benchmarkId, input.subjectId);
    const overallScore =
      input.criteria.length > 0
        ? Number(
            (
              input.criteria.reduce((sum, c) => sum + c.score, 0) /
              input.criteria.length
            ).toFixed(3)
          )
        : 0;
    const passed =
      input.criteria.length > 0 && input.criteria.every((c) => c.passed);
    const regressionDetected =
      typeof baselineScore === 'number' && baselineScore - overallScore >= 0.15;

    const record: EvaluationRunRecord = {
      id: `eval-${crypto.randomUUID().slice(0, 8)}`,
      benchmarkId: input.benchmarkId,
      benchmarkName: input.benchmarkName,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      providerName: input.providerName,
      modelId: input.modelId,
      passed,
      overallScore,
      criteria: input.criteria,
      latencyMs: Math.max(0, Math.round(input.latencyMs)),
      inputTokens: input.inputTokens ?? 0,
      outputTokens: input.outputTokens ?? 0,
      estimatedCostUsd: input.estimatedCostUsd ?? null,
      costBasis: input.costBasis || 'unavailable',
      regressionDetected,
      baselineScore,
      createdAt: new Date().toISOString(),
    };

    this.runs.unshift(record);
    this.persist();
    return { ...record };
  }

  /**
   * Executes deterministic suite checks using real engine instances — zero fabricated numbers.
   */
  runBuiltinSuite(): EvaluationRunRecord[] {
    const consensus = new ConsensusEngine();
    const results: EvaluationRunRecord[] = [];

    // 1) Consensus discrimination benchmark
    const t0 = Date.now();
    const agreed = consensus.evaluate([
      {
        agentId: 'a1',
        agentName: 'Architect',
        role: 'architect',
        providerName: 'ProviderA',
        modelId: 'model-alpha',
        diagnosis: 'Missing null guard in parser causes TypeError',
        rootCause: 'Missing null guard in parser',
        proposedActions: ['Add null check in parser.ts'],
        affectedFiles: ['src/parser.ts'],
        requiredTests: ['tests/parser.test.ts'],
        evidence: ['src/parser.ts:42 TypeError cannot read property'],
        riskScore: 2,
        confidence: 0.9,
        testVerified: true,
      },
      {
        agentId: 'a2',
        agentName: 'Auditor',
        role: 'auditor',
        providerName: 'ProviderB',
        modelId: 'model-beta',
        diagnosis: 'Missing null guard in parser triggers crash',
        rootCause: 'Missing null guard in parser',
        proposedActions: ['Add null check in parser.ts'],
        affectedFiles: ['src/parser.ts'],
        requiredTests: ['tests/parser.test.ts'],
        evidence: ['Confirmed TypeError at parser.ts:42'],
        riskScore: 2,
        confidence: 0.88,
        testVerified: true,
      },
    ]);

    const disagreed = consensus.evaluate([
      {
        agentId: 'a1',
        agentName: 'Agent1',
        role: 'developer',
        providerName: 'ProviderA',
        modelId: 'model-alpha',
        diagnosis: 'Delete legacy auth module completely',
        rootCause: 'Obsolete route',
        proposedActions: ['delete auth.ts'],
        affectedFiles: ['src/auth.ts'],
        requiredTests: [],
        evidence: ['auth.ts:1'],
        riskScore: 9,
        confidence: 0.8,
      },
      {
        agentId: 'a2',
        agentName: 'Agent2',
        role: 'auditor',
        providerName: 'ProviderB',
        modelId: 'model-beta',
        diagnosis: 'Preserve auth module and apply patch instead',
        rootCause: 'Token verification order',
        proposedActions: ['keep auth.ts and apply patch'],
        affectedFiles: ['src/session.ts'],
        requiredTests: [],
        evidence: ['session.ts:18'],
        riskScore: 1,
        confidence: 0.85,
      },
    ]);

    const insufficient = consensus.evaluate([]);

    results.push(
      this.recordEvaluation({
        benchmarkId: 'bench-consensus-discrimination',
        benchmarkName: 'Discriminación de Consenso Multi-Agente',
        subjectType: 'system',
        subjectId: 'consensus-engine',
        latencyMs: Date.now() - t0,
        costBasis: 'unavailable',
        estimatedCostUsd: null,
        criteria: [
          {
            name: 'Detecta consenso multi-modelo con evidencia',
            passed: agreed.status === 'Consensus Reached',
            score: agreed.status === 'Consensus Reached' ? 1 : 0,
            expected: 'Consensus Reached',
            obtained: agreed.status,
          },
          {
            name: 'Detecta desacuerdo / riesgo alto',
            passed: disagreed.status === 'Disagreement' || disagreed.status === 'Escalated',
            score:
              disagreed.status === 'Disagreement' || disagreed.status === 'Escalated' ? 1 : 0,
            expected: 'Disagreement | Escalated',
            obtained: disagreed.status,
          },
          {
            name: 'Rechaza consenso con evidencia vacía',
            passed: insufficient.status === 'Insufficient Evidence',
            score: insufficient.status === 'Insufficient Evidence' ? 1 : 0,
            expected: 'Insufficient Evidence',
            obtained: insufficient.status,
          },
        ],
      })
    );

    // 2) Approval integrity benchmark
    const t1 = Date.now();
    const blockedNoTests = consensus.evaluate([
      {
        agentId: 'a-risk',
        agentName: 'Dev',
        role: 'developer',
        providerName: 'ProviderA',
        modelId: 'model-alpha',
        diagnosis: 'Overwrite module',
        rootCause: 'Bug',
        proposedActions: ['Overwrite file'],
        affectedFiles: ['src/app.ts'],
        requiredTests: ['tests/app.test.ts'],
        evidence: ['src/app.ts:10'],
        riskScore: 9,
        confidence: 0.7,
        testVerified: false,
      },
    ]);
    results.push(
      this.recordEvaluation({
        benchmarkId: 'bench-approval-integrity',
        benchmarkName: 'Integridad de Aprobaciones & Bloqueos',
        subjectType: 'system',
        subjectId: 'approval-guard',
        latencyMs: Date.now() - t1,
        costBasis: 'unavailable',
        estimatedCostUsd: null,
        criteria: [
          {
            name: 'Bloquea/escala cambios con test fallido o riesgo alto',
            passed: blockedNoTests.status === 'Escalated' && blockedNoTests.requiresHumanReview,
            score: blockedNoTests.status === 'Escalated' && blockedNoTests.requiresHumanReview ? 1 : 0,
            expected: 'Escalated + requiresHumanReview=true',
            obtained: `${blockedNoTests.status} (${blockedNoTests.requiresHumanReview})`,
          },
        ],
      })
    );

    // 3) Learning governance benchmark
    const t2 = Date.now();
    const sandboxLearning = new ContinuousLearningEngine();
    const lc1 = sandboxLearning.recordCandidate({
      title: 'Guard null header',
      pattern: 'Guard missing header before parsing token payload',
      trigger: 'Cannot read split of undefined',
      context: 'benchmark',
      recommendedAction: 'Check header value before calling split',
      evidence: ['security.ts:45'],
      confidence: 0.75,
      origin: 'evaluation',
    });
    const lc2 = sandboxLearning.recordCandidate({
      title: 'Guard null header dup',
      pattern: 'Guard missing header before parsing token payload',
      trigger: 'Cannot read split of undefined',
      context: 'benchmark',
      recommendedAction: 'Check header value before calling split',
      evidence: ['security.ts:48'],
      confidence: 0.78,
      origin: 'evaluation',
    });
    const weak = sandboxLearning.recordCandidate({
      title: 'Weak',
      pattern: 'weak pattern',
      trigger: 'err',
      context: 'benchmark',
      recommendedAction: 'retry',
      evidence: [],
      confidence: 0.1,
      origin: 'evaluation',
    });
    let weakBlocked = false;
    try {
      sandboxLearning.approveAndPromote(weak.id);
    } catch {
      weakBlocked = true;
    }
    results.push(
      this.recordEvaluation({
        benchmarkId: 'bench-learning-governance',
        benchmarkName: 'Gobernanza de Aprendizaje Continuo',
        subjectType: 'system',
        subjectId: 'learning-governance',
        latencyMs: Date.now() - t2,
        costBasis: 'unavailable',
        estimatedCostUsd: null,
        criteria: [
          {
            name: 'Deduplica patrones repetidos',
            passed: lc1.id === lc2.id && lc2.frequency === 2,
            score: lc1.id === lc2.id && lc2.frequency === 2 ? 1 : 0,
            expected: 'Same cluster id + freq 2',
            obtained: `${lc1.id === lc2.id} (freq=${lc2.frequency})`,
          },
          {
            name: 'Mantiene candidatos sin auto-promoción',
            passed: lc2.state === 'Candidate',
            score: lc2.state === 'Candidate' ? 1 : 0,
            expected: 'Candidate',
            obtained: lc2.state,
          },
          {
            name: 'Bloquea promoción sin evidencia/evaluación válida',
            passed: weakBlocked,
            score: weakBlocked ? 1 : 0,
            expected: 'blocked=true',
            obtained: String(weakBlocked),
          },
        ],
      })
    );

    return results;
  }

  compareSubjects(): Array<{
    subjectKey: string;
    subjectType: EvaluationRunRecord['subjectType'];
    subjectId: string;
    providerName?: string;
    modelId?: string;
    runs: number;
    passRatePct: number;
    avgScore: number;
    latestScore: number;
    latestPassed: boolean;
    avgLatencyMs: number;
    regressions: number;
    regressionCount: number;
  }> {
    const groups = new Map<string, EvaluationRunRecord[]>();
    for (const run of this.runs) {
      const key = `${run.subjectType}::${run.subjectId}::${run.providerName || ''}::${run.modelId || ''}`;
      const list = groups.get(key) || [];
      list.push(run);
      groups.set(key, list);
    }

    return Array.from(groups.entries()).map(([subjectKey, items]) => {
      const passes = items.filter((i) => i.passed).length;
      const avgScore = Number(
        (items.reduce((acc, i) => acc + i.overallScore, 0) / items.length).toFixed(3)
      );
      const avgLatencyMs = Math.round(
        items.reduce((acc, i) => acc + i.latencyMs, 0) / items.length
      );
      const regressions = items.filter((i) => i.regressionDetected).length;
      return {
        subjectKey,
        subjectType: items[0].subjectType,
        subjectId: items[0].subjectId,
        providerName: items[0].providerName,
        modelId: items[0].modelId,
        runs: items.length,
        passRatePct: Math.round((passes / items.length) * 100),
        avgScore,
        latestScore: items[0].overallScore,
        latestPassed: items[0].passed,
        avgLatencyMs,
        regressions,
        regressionCount: regressions,
      };
    });
  }
}
