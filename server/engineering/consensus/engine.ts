import crypto from 'node:crypto';
import type {
  ConsensusEvaluation,
  ConsensusProposalInput,
  ConsensusStatus,
} from '../types.ts';

function tokenize(text: string): Set<string> {
  return new Set(
    String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9_./-]+/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 3)
  );
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let overlap = 0;
  for (const item of a) {
    if (b.has(item)) overlap += 1;
  }
  const union = a.size + b.size - overlap;
  return union > 0 ? overlap / union : 0;
}

const OPPOSING_ACTION_PAIRS: Array<[RegExp, RegExp, string]> = [
  [/\b(?:delete|remove|drop|eliminar)\b/i, /\b(?:create|add|keep|preserve|crear|mantener)\b/i, 'eliminar vs crear/mantener'],
  [/\b(?:rollback|revert|revertir)\b/i, /\b(?:apply|deploy|merge|aplicar|desplegar)\b/i, 'revertir vs aplicar/desplegar'],
  [/\b(?:enable|allow|habilitar)\b/i, /\b(?:disable|block|deny|deshabilitar|bloquear)\b/i, 'habilitar vs bloquear'],
];

export class ConsensusEngine {
  evaluate(
    proposals: ConsensusProposalInput[],
    options?: { runId?: string }
  ): ConsensusEvaluation {
    const id = `cons-${crypto.randomUUID().slice(0, 8)}`;
    const timestamp = new Date().toISOString();

    if (!Array.isArray(proposals) || proposals.length === 0) {
      return {
        id,
        runId: options?.runId,
        timestamp,
        status: 'Insufficient Evidence',
        agreementScore: 0,
        evidenceScore: 0,
        independenceScore: 0,
        weightedConfidence: 0,
        riskScore: 0,
        winningSummary: 'No se recibieron propuestas para evaluar consenso.',
        agreedFiles: [],
        agreedActions: [],
        contradictions: [],
        missingEvidence: ['Se requiere al menos una propuesta con diagnóstico y evidencia verificable.'],
        requiresHumanReview: true,
        reason: 'Cero propuestas disponibles; imposible emitir consenso.',
        participantCount: 0,
        independentModelCount: 0,
        independentProviders: 0,
      };
    }

    const independentModels = new Set(
      proposals.map(
        (p) => `${p.providerName || 'unknown'}::${p.modelId || 'unknown'}`
      )
    );
    const independentModelCount = independentModels.size;
    const independenceScore =
      proposals.length === 1
        ? 0.35
        : Math.min(1, independentModelCount / Math.max(2, proposals.length));

    // Evidence quality score per proposal
    const missingEvidence: string[] = [];
    const proposalEvidenceScores = proposals.map((p) => {
      let score = 0;
      if (p.evidence.length > 0) score += 0.35;
      if (p.evidence.length >= 2) score += 0.15;
      if (p.affectedFiles.length > 0) score += 0.15;
      if (p.requiredTests.length > 0) score += 0.15;
      if (p.testVerified === true) score += 0.2;
      if (p.testVerified === false) score -= 0.25;
      if (p.evidence.length === 0) {
        missingEvidence.push(`${p.agentName} (${p.modelId || 'modelo'}): sin citas ni evidencia concreta.`);
      }
      return Math.max(0, Math.min(1, score));
    });
    const evidenceScore = Number(
      (
        proposalEvidenceScores.reduce((acc, s) => acc + s, 0) /
        proposalEvidenceScores.length
      ).toFixed(3)
    );

    // Pairwise similarity & contradiction checks
    const contradictions: string[] = [];
    let pairCount = 0;
    let totalPairSimilarity = 0;

    for (let i = 0; i < proposals.length; i++) {
      for (let j = i + 1; j < proposals.length; j++) {
        const a = proposals[i];
        const b = proposals[j];
        pairCount += 1;

        const causeSim = jaccardSimilarity(
          tokenize(`${a.rootCause} ${a.diagnosis}`),
          tokenize(`${b.rootCause} ${b.diagnosis}`)
        );
        const filesSim = jaccardSimilarity(
          new Set(a.affectedFiles.map((f) => f.trim())),
          new Set(b.affectedFiles.map((f) => f.trim()))
        );
        const actionsSim = jaccardSimilarity(
          tokenize(a.proposedActions.join(' ')),
          tokenize(b.proposedActions.join(' '))
        );
        const pairSim = causeSim * 0.45 + filesSim * 0.3 + actionsSim * 0.25;
        totalPairSimilarity += pairSim;

        const textA = `${a.diagnosis} ${a.proposedActions.join(' ')}`;
        const textB = `${b.diagnosis} ${b.proposedActions.join(' ')}`;
        for (const [reA, reB, label] of OPPOSING_ACTION_PAIRS) {
          if ((reA.test(textA) && reB.test(textB)) || (reB.test(textA) && reA.test(textB))) {
            contradictions.push(
              `Contradicción entre ${a.agentName} y ${b.agentName}: postura opuesta (${label}).`
            );
          }
        }
        if (Math.abs(a.riskScore - b.riskScore) >= 5) {
          contradictions.push(
            `Divergencia severa de riesgo entre ${a.agentName} (${a.riskScore}/10) y ${b.agentName} (${b.riskScore}/10).`
          );
        }
      }
    }

    const avgPairSimilarity = pairCount > 0 ? totalPairSimilarity / pairCount : 1;
    const agreementScore = Number(
      Math.max(
        0,
        Math.min(1, avgPairSimilarity - contradictions.length * 0.15)
      ).toFixed(3)
    );

    // Count agreed files & actions across proposals (threshold >= ceil(n/2))
    const quorum = Math.max(1, Math.ceil(proposals.length / 2));
    const fileVotes = new Map<string, number>();
    const actionVotes = new Map<string, number>();
    for (const p of proposals) {
      for (const f of new Set(p.affectedFiles.map((x) => x.trim()).filter(Boolean))) {
        fileVotes.set(f, (fileVotes.get(f) || 0) + 1);
      }
      for (const act of new Set(p.proposedActions.map((x) => x.trim()).filter(Boolean))) {
        actionVotes.set(act, (actionVotes.get(act) || 0) + 1);
      }
    }
    const agreedFiles = Array.from(fileVotes.entries())
      .filter(([, count]) => count >= quorum)
      .map(([file]) => file);
    const agreedActions = Array.from(actionVotes.entries())
      .filter(([, count]) => count >= quorum)
      .map(([act]) => act);

    // Rank proposals with historical precision + evidence + test verification - risk
    const ranked = [...proposals].sort((a, b) => {
      const scoreProposal = (p: ConsensusProposalInput, idx: number) => {
        const hist = p.historicalPrecision ?? 0.65;
        const ev = proposalEvidenceScores[idx] ?? 0.3;
        const testBonus = p.testVerified === true ? 0.25 : p.testVerified === false ? -0.35 : 0;
        const riskPenalty = p.riskScore * 0.04;
        return p.confidence * 0.35 + hist * 0.25 + ev * 0.4 + testBonus - riskPenalty;
      };
      return (
        scoreProposal(b, proposals.indexOf(b)) -
        scoreProposal(a, proposals.indexOf(a))
      );
    });

    const winner = ranked[0];
    const avgRisk =
      proposals.reduce((acc, p) => acc + p.riskScore, 0) / proposals.length;
    const anyFailedTest = proposals.some((p) => p.testVerified === false);

    let status: ConsensusStatus;
    let reason: string;
    let requiresHumanReview = false;

    if (evidenceScore < 0.35 && !winner.testVerified) {
      status = 'Insufficient Evidence';
      reason = `Evidencia insuficiente (${Math.round(evidenceScore * 100)}%) para validar la solución propuesta sin pruebas ni referencias verificables.`;
      requiresHumanReview = true;
    } else if (avgRisk >= 7 || anyFailedTest) {
      status = 'Escalated';
      reason = anyFailedTest
        ? 'Al menos una verificación o prueba falló; se escala para revisión humana antes de aplicar.'
        : `Nivel de riesgo promedio elevado (${avgRisk.toFixed(1)}/10); requiere aprobación explícita.`;
      requiresHumanReview = true;
    } else if (contradictions.length > 0 && agreementScore < 0.45) {
      status = 'Disagreement';
      reason = `Desacuerdo sustancial entre participantes (${contradictions.length} contradicción(es), acuerdo ${Math.round(agreementScore * 100)}%).`;
      requiresHumanReview = true;
    } else if (
      proposals.length >= 2 &&
      independentModelCount >= 2 &&
      agreementScore >= 0.65 &&
      evidenceScore >= 0.5 &&
      contradictions.length === 0
    ) {
      status = 'Consensus Reached';
      reason = `Consenso alcanzado entre ${independentModelCount} modelos independientes con acuerdo ${Math.round(agreementScore * 100)}% y evidencia ${Math.round(evidenceScore * 100)}%.`;
    } else if (
      proposals.length === 1 &&
      (winner.testVerified === true || evidenceScore >= 0.65)
    ) {
      status = 'Partial Consensus';
      reason =
        'Únicamente participó 1 modelo/agente: propuesta respaldada por evidencia local, pero sin contraste independiente multi-modelo.';
      requiresHumanReview = avgRisk >= 4;
    } else {
      status = 'Partial Consensus';
      reason = `Consenso parcial (acuerdo ${Math.round(agreementScore * 100)}%, modelos independientes ${independentModelCount}, contradicciones ${contradictions.length}).`;
      requiresHumanReview = contradictions.length > 0 || avgRisk >= 5;
    }

    const independentProviders = new Set(
      proposals.map((p) => p.providerName || 'unknown')
    ).size;
    const weightedConfidence = Number(
      (
        proposals.reduce((acc, p) => acc + p.confidence, 0) / proposals.length
      ).toFixed(3)
    );

    return {
      id,
      runId: options?.runId,
      timestamp,
      status,
      agreementScore,
      evidenceScore,
      independenceScore: Number(independenceScore.toFixed(3)),
      weightedConfidence,
      riskScore: Number(Math.min(1, Math.max(0, avgRisk / 10)).toFixed(3)),
      winningSummary: winner.diagnosis || winner.rootCause || 'Sin resumen',
      agreedFiles: agreedFiles.length > 0 ? agreedFiles : winner.affectedFiles,
      agreedActions: agreedActions.length > 0 ? agreedActions : winner.proposedActions,
      contradictions,
      missingEvidence,
      requiresHumanReview,
      reason,
      participantCount: proposals.length,
      independentModelCount,
      independentProviders,
    };
  }
}
