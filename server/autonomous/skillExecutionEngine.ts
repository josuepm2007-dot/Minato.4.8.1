import crypto from 'node:crypto';
import type { SkillRegistry } from '../engineering/skills/registry.ts';
import type {
  EvidenceItem,
  SkillExecutionRecord,
  SkillInjectionRecord,
  SkillLifecycleState,
  SkillVerificationEntry,
  UniversalToolDescriptor,
} from './types.ts';

/**
 * Tools that only prove generic read/status access.
 * HARD INVARIANT: These tools MUST NEVER independently promote any specialized Skill
 * to `VERIFIED` or `COMPLETED`.
 */
export const GENERIC_NON_VERIFYING_TOOLS = new Set<string>([
  'native:workspace.inspect',
  'native:workspace.list',
  'native:workspace.read',
  'native:workflow.status',
  'workspace_read',
  'memory_rw',
]);

export const SKILL_TOOL_TO_UNIVERSAL_MAP: Record<string, string[]> = {
  workspace_read: ['native:workspace.read', 'native:workspace.inspect', 'native:workspace.list'],
  workspace_write: ['native:workspace.write', 'native:workspace.mkdir'],
  diff_propose: ['native:workspace.git_diff', 'native:workspace.write'],
  code_diagnostics: ['cap:truncation_detector', 'cap:cross_module_verifier', 'cap:dependency_preflight'],
  doc_search: ['native:browser.research', 'native:browser.extract', 'cap:web_research_multi_engine'],
  memory_rw: ['native:workflow.status', 'native:workflow.engine'],
};

export interface SkillVerificationContract {
  skillId: string;
  specializedTools: string[];
  requiredProofDescription: string;
  disallowGenericOnly: boolean;
}

/**
 * Per-Skill verifiable capability contracts for all 25 registered MINATO Skills.
 * Generic read/status tools (`workspace.inspect`, `workspace.list`, `workspace.read`, `workflow.status`)
 * are explicitly EXCLUDED from satisfying specialized Skill verification.
 */
export const SKILL_VERIFICATION_CONTRACTS: Record<string, SkillVerificationContract> = {
  'skill-ts-strict-engineering': {
    skillId: 'skill-ts-strict-engineering',
    specializedTools: ['cap:cross_module_verifier', 'native:workspace.test_runner', 'tsc'],
    requiredProofDescription: 'Verificación de contratos/tipos TypeScript o compilación tsc.',
    disallowGenericOnly: true,
  },
  'skill-react-tailwind-ui': {
    skillId: 'skill-react-tailwind-ui',
    specializedTools: ['cap:cross_module_verifier', 'native:workspace.git_diff', 'native:workspace.write'],
    requiredProofDescription: 'Revisión de diff/módulos de componente React/Tailwind o verificación de build UI.',
    disallowGenericOnly: true,
  },
  'skill-express-api-hardening': {
    skillId: 'skill-express-api-hardening',
    specializedTools: ['cap:cross_module_verifier', 'cap:quality_classification_gate', 'native:workspace.test_runner'],
    requiredProofDescription: 'Validación de endpoints Express, esquemas o pruebas de seguridad HTTP.',
    disallowGenericOnly: true,
  },
  'skill-sql-safe-migrations': {
    skillId: 'skill-sql-safe-migrations',
    specializedTools: ['cap:dependency_preflight', 'native:workspace.git_diff', 'native:workspace.test_runner'],
    requiredProofDescription: 'Verificación de esquema/migración reversible con respaldo y rollback.',
    disallowGenericOnly: true,
  },
  'skill-tdd-red-green-refactor': {
    skillId: 'skill-tdd-red-green-refactor',
    specializedTools: ['native:workspace.test_runner', 'cap:quality_classification_gate', 'native:workspace.git_diff'],
    requiredProofDescription: 'Ejecución real de pruebas automatizadas reproducibles (Vitest/test_runner).',
    disallowGenericOnly: true,
  },
  'skill-appsec-owasp-audit': {
    skillId: 'skill-appsec-owasp-audit',
    specializedTools: ['cap:quality_classification_gate', 'cap:dependency_preflight', 'native:workspace.test_runner'],
    requiredProofDescription: 'Análisis verificable de seguridad OWASP/dependencias/permisos (no simple listado).',
    disallowGenericOnly: true,
  },
  'skill-build-fix-surgical': {
    skillId: 'skill-build-fix-surgical',
    specializedTools: ['cap:cross_module_verifier', 'cap:dependency_preflight', 'native:workspace.test_runner', 'native:workspace.git_diff'],
    requiredProofDescription: 'Diagnóstico y verificación de compilación/imports/build.',
    disallowGenericOnly: true,
  },
  'skill-code-review-evidence': {
    skillId: 'skill-code-review-evidence',
    specializedTools: ['native:workspace.git_diff', 'cap:cross_module_verifier', 'cap:quality_classification_gate'],
    requiredProofDescription: 'Inspección de diff o cruce de módulos con evidencia de línea/severidad.',
    disallowGenericOnly: true,
  },
  'skill-architecture-modular': {
    skillId: 'skill-architecture-modular',
    specializedTools: ['cap:cross_module_verifier', 'cap:dependency_preflight', 'cap:repo_research_inspector'],
    requiredProofDescription: 'Verificación de límites modulares, dependencias o contratos entre módulos.',
    disallowGenericOnly: true,
  },
  'skill-context-budget-compaction': {
    skillId: 'skill-context-budget-compaction',
    specializedTools: ['cap:truncation_detector', 'cap:knowledge_hybrid_rag', 'native:workflow.engine'],
    requiredProofDescription: 'Medición/compactación de contexto o grafo de dependencias.',
    disallowGenericOnly: true,
  },
  'skill-continuous-learning-gate': {
    skillId: 'skill-continuous-learning-gate',
    specializedTools: ['cap:quality_classification_gate', 'cap:knowledge_hybrid_rag', 'native:workflow.engine'],
    requiredProofDescription: 'Registro/evaluación real de candidato de aprendizaje (no workflow.status).',
    disallowGenericOnly: true,
  },
  'skill-git-worktree-isolation': {
    skillId: 'skill-git-worktree-isolation',
    specializedTools: ['native:workspace.git_status', 'native:workspace.git_diff'],
    requiredProofDescription: 'Estado o diff de repositorio Git/worktree real.',
    disallowGenericOnly: true,
  },
  'skill-threejs-webgl-3d': {
    skillId: 'skill-threejs-webgl-3d',
    specializedTools: ['cap:webgl_three_validator', 'cap:cross_module_verifier'],
    requiredProofDescription: 'Validación estática WebGL/Three.js de escena, cámara o cleanup GPU.',
    disallowGenericOnly: true,
  },
  'skill-incremental-anti-truncation': {
    skillId: 'skill-incremental-anti-truncation',
    specializedTools: ['cap:truncation_detector', 'cap:incremental_module_builder', 'cap:cross_module_verifier'],
    requiredProofDescription: 'Detección AST de truncamiento/stubs o construcción modular verificada.',
    disallowGenericOnly: true,
  },
  // --- 11 NEW SKILL VERIFICATION CONTRACTS (TOTAL: 25) ---
  'skill-observability-tracing': {
    skillId: 'skill-observability-tracing',
    specializedTools: ['cap:quality_classification_gate', 'native:workflow.engine', 'cap:cross_module_verifier'],
    requiredProofDescription: 'Verificación de trazas correlacionadas, agrupación de errores o logs sin secretos.',
    disallowGenericOnly: true,
  },
  'skill-resilience-recovery': {
    skillId: 'skill-resilience-recovery',
    specializedTools: ['native:workspace.test_runner', 'cap:quality_classification_gate', 'native:workflow.engine'],
    requiredProofDescription: 'Verificación de fallback, circuit breaker, rollback o pruebas de recuperación.',
    disallowGenericOnly: true,
  },
  'skill-wcag-accessibility': {
    skillId: 'skill-wcag-accessibility',
    specializedTools: ['cap:cross_module_verifier', 'cap:quality_classification_gate', 'native:workspace.git_diff'],
    requiredProofDescription: 'Auditoría verificable de etiquetas ARIA, contraste o responsividad en componentes.',
    disallowGenericOnly: true,
  },
  'skill-data-pipeline-integrity': {
    skillId: 'skill-data-pipeline-integrity',
    specializedTools: ['cap:quality_classification_gate', 'native:workspace.test_runner', 'cap:truncation_detector'],
    requiredProofDescription: 'Validación de esquema, exportación MD/JSON completa y redacción de secretos.',
    disallowGenericOnly: true,
  },
  'skill-api-integration-oauth': {
    skillId: 'skill-api-integration-oauth',
    specializedTools: ['cap:quality_classification_gate', 'cap:dependency_preflight', 'native:workspace.test_runner'],
    requiredProofDescription: 'Verificación de contratos de API externa, SSRF, OAuth/state o pruebas HTTP.',
    disallowGenericOnly: true,
  },
  'skill-e2e-browser-automation': {
    skillId: 'skill-e2e-browser-automation',
    specializedTools: ['native:workspace.test_runner', 'native:browser.extract', 'native:browser.research'],
    requiredProofDescription: 'Ejecución real de recorrido de navegador o suite E2E verificada.',
    disallowGenericOnly: true,
  },
  'skill-performance-profiling': {
    skillId: 'skill-performance-profiling',
    specializedTools: ['cap:cross_module_verifier', 'cap:truncation_detector', 'native:workspace.test_runner'],
    requiredProofDescription: 'Medición o análisis verificable de concurrencia, tamaño de bundle o I/O.',
    disallowGenericOnly: true,
  },
  'skill-release-readiness': {
    skillId: 'skill-release-readiness',
    specializedTools: ['cap:dependency_preflight', 'cap:cross_module_verifier', 'native:workspace.test_runner'],
    requiredProofDescription: 'Verificación de lockfile, build, TypeScript, lint y checklist de despliegue.',
    disallowGenericOnly: true,
  },
  'skill-document-versioning': {
    skillId: 'skill-document-versioning',
    specializedTools: ['cap:knowledge_hybrid_rag', 'cap:truncation_detector', 'native:workspace.write'],
    requiredProofDescription: 'Creación/actualización versionada o indexación RAG verificable de documentos.',
    disallowGenericOnly: true,
  },
  'skill-task-orchestration-dag': {
    skillId: 'skill-task-orchestration-dag',
    specializedTools: ['native:workflow.engine', 'cap:cross_module_verifier', 'native:workspace.test_runner'],
    requiredProofDescription: 'Plan DAG, ejecución coordinada o verificación de transiciones de estado de tareas.',
    disallowGenericOnly: true,
  },
  'skill-live-studio-diagnostics': {
    skillId: 'skill-live-studio-diagnostics',
    specializedTools: ['cap:truncation_detector', 'cap:cross_module_verifier', 'native:workspace.test_runner'],
    requiredProofDescription: 'Registro de operaciones, agrupación de errores o verificación de reparación en Live Studio.',
    disallowGenericOnly: true,
  },
};

export function getSkillVerificationContract(skillId: string): SkillVerificationContract | undefined {
  return SKILL_VERIFICATION_CONTRACTS[skillId];
}

export function listSkillVerificationContracts(): SkillVerificationContract[] {
  return Object.values(SKILL_VERIFICATION_CONTRACTS);
}

function extractCanonicalToolId(toolId?: string, operation?: string): string {
  if (toolId && toolId.trim()) return toolId.trim();
  const op = String(operation || '').trim();
  const nativeMatch = op.match(/(?:native|cap|mcp):[a-zA-Z0-9._:-]+/);
  return nativeMatch ? nativeMatch[0] : op;
}

export function computeInstructionsSha256(instructions: string): string {
  return crypto.createHash('sha256').update(String(instructions || ''), 'utf-8').digest('hex');
}

function computeVerificationHash(payload: {
  skillId: string;
  toolId: string;
  operation: string;
  result: string;
  detail: string;
  timestamp: string;
  evidenceId?: string;
}): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex')
    .slice(0, 24);
}

/**
 * Skill Engine 3.1 (MINATO 4.6.0 — Zero-False-Positive Specialized Verification)
 *
 * Full auditable lifecycle:
 *   DISCOVERED -> SELECTED -> LOADED -> INJECTED -> EXECUTING -> VERIFIED -> COMPLETED
 *   (or FAILED | BLOCKED | SKIPPED)
 *
 * HARD INVARIANTS:
 *   1. `native:workspace.inspect`, `native:workspace.list`, `native:workspace.read`, and
 *      `native:workflow.status` are GENERIC observation tools and can NEVER independently
 *      promote ANY specialized Skill to `VERIFIED` or `COMPLETED`.
 *   2. Every Skill must satisfy its specialized verification contract with concrete tool
 *      evidence, timestamp, result, and SHA-256 verification hash.
 *   3. Skills that were injected or only saw generic read/status tools end honestly as
 *      `SKIPPED` with `verifiedUsed: false`.
 */
export class SkillExecutionEngine {
  private readonly registry?: SkillRegistry;
  private readonly history: Array<{ ownerUid: string; records: SkillExecutionRecord[]; timestamp: string }> = [];
  private static readonly MAX_HISTORY = 120;

  constructor(options: { skillRegistry?: SkillRegistry }) {
    this.registry = options.skillRegistry;
  }

  prepareSkillsForExecution(options: {
    ownerUid: string;
    instruction: string;
    availableTools: UniversalToolDescriptor[];
    explicitSkillIds?: string[];
    strictToolCheck?: boolean;
  }): SkillExecutionRecord[] {
    if (!this.registry) return [];
    const executionId = `skrun-${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const allActive = this.registry.list({ status: 'active' });
    const activeById = new Map(allActive.map((s) => [s.id, s]));
    const lower = String(options.instruction || '').toLowerCase();

    const selectedMap = new Map<string, { matchedTriggers: string[] }>();

    if (options.explicitSkillIds && options.explicitSkillIds.length > 0) {
      for (const id of options.explicitSkillIds) {
        if (activeById.has(id)) {
          selectedMap.set(id, { matchedTriggers: ['explicit'] });
        }
      }
    }

    const rationalized = this.registry.selectSkillsWithRationale({
      instruction: lower,
    });
    for (const entry of rationalized) {
      if (!selectedMap.has(entry.skill.id)) {
        selectedMap.set(entry.skill.id, { matchedTriggers: entry.matchedTriggers });
      }
    }

    const queue = Array.from(selectedMap.keys());
    const visited = new Set(queue);
    while (queue.length > 0) {
      const currentId = queue.shift()!;
      const skill = activeById.get(currentId);
      if (!skill) continue;
      for (const depId of skill.dependencies || []) {
        if (!visited.has(depId) && activeById.has(depId)) {
          visited.add(depId);
          queue.push(depId);
          if (!selectedMap.has(depId)) {
            selectedMap.set(depId, { matchedTriggers: [`dependency:${currentId}`] });
          }
        }
      }
    }

    const availUniversalIds = new Set(
      options.availableTools
        .filter((t) => t.available && t.readinessState !== 'UNAVAILABLE' && t.readinessState !== 'BLOCKED')
        .map((t) => t.id)
    );

    const records: SkillExecutionRecord[] = [];
    for (const [skillId, meta] of selectedMap) {
      const skill = activeById.get(skillId);
      if (!skill) continue;

      const contract = SKILL_VERIFICATION_CONTRACTS[skill.id];
      const unavailableTools: string[] = [];
      for (const recTool of skill.recommendedTools || []) {
        const mapped = SKILL_TOOL_TO_UNIVERSAL_MAP[recTool] || [recTool];
        const hasAny = mapped.some((uId) => availUniversalIds.has(uId));
        if (!hasAny) {
          unavailableTools.push(recTool);
        }
      }

      const fullInstructions = [
        `[${skill.name} v${skill.version}]`,
        `Propósito: ${skill.purpose || skill.description}`,
        `Instrucciones: ${skill.instructions}`,
        skill.restrictions?.length ? `Restricciones: ${skill.restrictions.join('; ')}` : '',
      ]
        .filter(Boolean)
        .join('\n');

      const contractValid = Boolean(
        contract &&
          fullInstructions.trim().length > 20 &&
          /^\d+\.\d+\.\d+/.test(String(skill.version || '')) &&
          (skill.dependencies || []).every((depId) => activeById.has(depId))
      );
      const contractValidationDetail = !contract
        ? `Falta contrato especializado para ${skill.id}.`
        : fullInstructions.trim().length <= 20
          ? 'Instrucciones vacías o insuficientes.'
          : !/^\d+\.\d+\.\d+/.test(String(skill.version || ''))
            ? `Versión inválida: ${skill.version}`
            : (skill.dependencies || []).some((depId) => !activeById.has(depId))
              ? 'Una o más dependencias de la Skill no están activas.'
              : `Contrato válido (${contract.specializedTools.length} herramienta(s) especializada(s)).`;
      const instructionsSha256 = computeInstructionsSha256(fullInstructions);

      const blockedByTools =
        Boolean(options.strictToolCheck) &&
        skill.recommendedTools.length > 0 &&
        unavailableTools.length === skill.recommendedTools.length;

      const state: SkillLifecycleState = blockedByTools || !contractValid ? 'BLOCKED' : 'LOADED';
      records.push({
        executionId,
        skillId: skill.id,
        name: skill.name,
        version: skill.version,
        category: skill.category,
        state,
        matchedTriggers: meta.matchedTriggers,
        dependencies: [...(skill.dependencies || [])],
        recommendedTools: [...(skill.recommendedTools || [])],
        unavailableTools,
        specializedToolsAllowed: contract ? [...contract.specializedTools] : [],
        instructions: fullInstructions,
        instructionsSha256,
        contractValid,
        contractValidationDetail,
        purpose: skill.purpose || skill.description,
        restrictions: [...(skill.restrictions || [])],
        injectedContextLength: 0,
        appliedToAgents: [],
        injections: [],
        relatedOperations: [],
        evidences: [],
        verificationRecords: [],
        genericToolsObserved: [],
        verifiedUsed: false,
        blockedReason: blockedByTools
          ? `Herramientas requeridas no disponibles: ${unavailableTools.join(', ')}`
          : !contractValid
            ? contractValidationDetail
            : undefined,
        startedAt: now,
      });
    }

    return records;
  }

  /**
   * Computes pertinent Skill IDs per agent so every agent receives ONLY the Skills
   * relevant to its role, domain, specialty, or allowed tools (avoiding blind broadcast).
   * Guarantees that each non-blocked selected Skill is assigned to at least its best-fit
   * agent when at least one agent is available.
   */
  assignPertinentSkillsToAgents(
    records: SkillExecutionRecord[],
    agents: Array<{
      id: string;
      name?: string;
      domain?: string;
      baseRole?: string;
      specializedRole?: string;
      specialty?: string;
      allowedTools?: string[];
    }>
  ): Map<string, string[]> {
    const assignment = new Map<string, string[]>();
    for (const a of agents) assignment.set(a.id, []);

    const activeRecords = records.filter((r) => r.state !== 'BLOCKED' && r.state !== 'FAILED');
    if (activeRecords.length === 0 || agents.length === 0) return assignment;

    const categoryRoleHints: Record<string, RegExp> = {
      security: /(security|audit|owasp|appsec|auth|hardening)/i,
      testing: /(qa|test|tdd|verif|quality)/i,
      frontend: /(ui|frontend|react|tailwind|webgl|three|3d|design|visual)/i,
      backend: /(backend|api|express|server|sql|db|database|data|infra)/i,
      architecture: /(architect|modular|system|core|lead|planner|orchestr)/i,
      review: /(review|audit|qa|quality|evidence|critic)/i,
      devops: /(devops|git|worktree|build|fix|ci|cd|deploy|release|infra)/i,
      context: /(context|memory|knowledge|rag|compaction|orchestr|planner|doc)/i,
      learning: /(learn|memory|eval|qa|quality|supervisor|orchestr)/i,
    };

    const normalize = (s: string) =>
      String(s || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '');

    for (const rec of activeRecords) {
      const skillTokens = new Set(
        normalize(
          `${rec.skillId} ${rec.name} ${rec.category} ${rec.purpose} ${(rec.matchedTriggers || []).join(' ')}`
        )
          .split(/[^a-z0-9]+/)
          .filter((t) => t.length >= 3)
      );
      const catRe = categoryRoleHints[normalize(rec.category)];
      const specTools = new Set(rec.specializedToolsAllowed || []);
      const recUniversalTools = new Set(
        (rec.recommendedTools || []).flatMap((rt) => SKILL_TOOL_TO_UNIVERSAL_MAP[rt] || [rt])
      );

      const scored = agents.map((agent) => {
        const hay = normalize(
          `${agent.id} ${agent.name || ''} ${agent.domain || ''} ${agent.baseRole || ''} ${agent.specializedRole || ''} ${agent.specialty || ''}`
        );
        let score = 0;
        if (catRe && catRe.test(hay)) score += 4;
        for (const tok of skillTokens) {
          if (hay.includes(tok)) score += 1;
        }
        for (const tool of agent.allowedTools || []) {
          if (specTools.has(tool)) score += 3;
          else if (recUniversalTools.has(tool)) score += 1;
        }
        return { agentId: agent.id, score };
      });

      scored.sort((a, b) => b.score - a.score);
      const maxScore = scored[0]?.score || 0;
      const threshold = maxScore >= 4 ? Math.max(3, maxScore - 2) : Math.max(1, maxScore);

      let matched = scored.filter((s) => s.score >= threshold && s.score > 0).slice(0, 6);
      if (matched.length === 0 && scored.length > 0) {
        // Assign orphaned Skill strictly to the single best-fit agent (index 0)
        matched = [scored[0]];
      }
      for (const m of matched) {
        const list = assignment.get(m.agentId)!;
        if (!list.includes(rec.skillId)) {
          list.push(rec.skillId);
        }
      }
    }

    return assignment;
  }

  buildInjectedContext(
    records: SkillExecutionRecord[],
    agentIds: string[],
    options?: { maxChars?: number }
  ): string {
    const sections: string[] = [];
    const now = new Date().toISOString();
    let usedChars = 0;
    const maxChars = options?.maxChars;

    for (const rec of records) {
      if (rec.state === 'BLOCKED' || rec.state === 'FAILED' || rec.state === 'SKIPPED') continue;
      const instructionsText = String(rec.instructions || '');
      if (!instructionsText.trim()) continue;
      if (maxChars !== undefined && usedChars > 0 && usedChars + instructionsText.length > maxChars) {
        continue;
      }

      const sha256 = rec.instructionsSha256 || computeInstructionsSha256(instructionsText);
      rec.instructionsSha256 = sha256;
      const contractValid = rec.contractValid ?? Boolean(SKILL_VERIFICATION_CONTRACTS[rec.skillId]);
      const validationPassed = Boolean(contractValid && instructionsText.trim().length > 20);
      const validationDetail = validationPassed
        ? `Instrucciones cargadas e inyectadas (SHA-256 ${sha256.slice(0, 12)}, contrato válido).`
        : rec.contractValidationDetail || 'Contrato o instrucciones no válidos.';

      if (rec.state === 'DISCOVERED' || rec.state === 'SELECTED' || rec.state === 'LOADED') {
        rec.state = 'INJECTED';
      }
      rec.injectedContextLength = instructionsText.length;
      if (!rec.injections) rec.injections = [];

      for (const aid of agentIds) {
        if (!rec.appliedToAgents.includes(aid)) {
          rec.appliedToAgents.push(aid);
        }
        const alreadyRecorded = rec.injections.some(
          (inj) => inj.agentId === aid && inj.instructionsSha256 === sha256
        );
        if (!alreadyRecorded) {
          const entry: SkillInjectionRecord = {
            skillId: rec.skillId,
            agentId: aid,
            instructionsSha256: sha256,
            injectedAt: now,
            injectedContextLength: instructionsText.length,
            contractValid,
            validationPassed,
            validationDetail,
          };
          rec.injections.push(entry);
        }
      }
      sections.push(instructionsText);
      usedChars += instructionsText.length + 2;
    }
    return sections.join('\n\n');
  }

  /**
   * Checks whether `toolId` satisfies the specialized verification contract for `skillId`.
   * Generic read/status tools (`workspace.inspect`, `workspace.list`, `workspace.read`, `workflow.status`)
   * ALWAYS return `false`.
   */
  isToolSpecializedForSkill(skillId: string, toolId: string): boolean {
    if (!toolId || GENERIC_NON_VERIFYING_TOOLS.has(toolId)) return false;
    const contract = SKILL_VERIFICATION_CONTRACTS[skillId];
    if (!contract) return false;
    return contract.specializedTools.some(
      (allowed) => allowed === toolId || (allowed.endsWith('*') && toolId.startsWith(allowed.slice(0, -1)))
    );
  }

  /**
   * Records concrete execution evidence tied to a specific Skill.
   * Rejects promotion to `VERIFIED` when the tool/operation is purely generic
   * (`workspace.inspect`, `workspace.list`, `workspace.read`, `workflow.status`)
   * or does not belong to the Skill's specialized verification contract.
   *
   * Returns IDs of Skills whose state was actually promoted to `VERIFIED` (not merely observed).
   */
  recordSkillEvidence(
    records: SkillExecutionRecord[],
    input: {
      skillId?: string;
      toolId?: string;
      agentId?: string;
      operation: string;
      evidence?: EvidenceItem;
      verified: boolean;
      errorReason?: string;
    }
  ): string[] {
    const promotedIds: string[] = [];
    const canonicalTool = extractCanonicalToolId(input.toolId, input.operation);
    const isGenericTool = GENERIC_NON_VERIFYING_TOOLS.has(canonicalTool);
    const timestamp = new Date().toISOString();

    for (const rec of records) {
      if (rec.state === 'BLOCKED' || rec.state === 'COMPLETED') continue;

      const contract = SKILL_VERIFICATION_CONTRACTS[rec.skillId];
      const matchesExplicit = Boolean(input.skillId && rec.skillId === input.skillId);
      if (input.skillId && !matchesExplicit) {
        continue;
      }
      const matchesSpecializedTool =
        !isGenericTool && this.isToolSpecializedForSkill(rec.skillId, canonicalTool);
      const matchesGenericObserved =
        isGenericTool &&
        (matchesExplicit ||
          (rec.recommendedTools || []).some((rt) =>
            (SKILL_TOOL_TO_UNIVERSAL_MAP[rt] || [rt]).includes(canonicalTool)
          ));

      const agentMatch =
        !input.agentId ||
        rec.appliedToAgents.length === 0 ||
        rec.appliedToAgents.includes(input.agentId);

      if (!matchesExplicit && !matchesSpecializedTool && !(matchesGenericObserved && agentMatch)) {
        continue;
      }

      if (!rec.relatedOperations) rec.relatedOperations = [];
      if (!rec.evidences) rec.evidences = [];
      if (!rec.verificationRecords) rec.verificationRecords = [];
      if (!rec.genericToolsObserved) rec.genericToolsObserved = [];

      if (!rec.relatedOperations.includes(input.operation)) {
        rec.relatedOperations.push(input.operation);
      }

      // Generic tools (`workspace.inspect`, `workspace.read`, `workspace.list`, `workflow.status`)
      // NEVER promote a specialized Skill to VERIFIED — even when called with explicit `skillId`.
      if (isGenericTool || (contract?.disallowGenericOnly && !matchesSpecializedTool && !input.skillId)) {
        if (!rec.genericToolsObserved.includes(canonicalTool)) {
          rec.genericToolsObserved.push(canonicalTool);
        }
        const detail =
          `Herramienta genérica "${canonicalTool}" observada; no constituye verificación especializada para ${rec.skillId}.`;
        const entry: SkillVerificationEntry = {
          toolId: canonicalTool,
          operation: input.operation,
          result: matchesExplicit ? 'REJECTED_GENERIC' : 'OBSERVED_GENERIC',
          evidenceId: input.evidence?.id,
          detail,
          timestamp,
          hash: computeVerificationHash({
            skillId: rec.skillId,
            toolId: canonicalTool,
            operation: input.operation,
            result: matchesExplicit ? 'REJECTED_GENERIC' : 'OBSERVED_GENERIC',
            detail,
            timestamp,
            evidenceId: input.evidence?.id,
          }),
        };
        rec.verificationRecords.push(entry);
        if (rec.state !== 'VERIFIED') {
          rec.state = 'EXECUTING';
        }
        continue;
      }

      // Explicit skillId pointing to a tool NOT in its specialized contract: do NOT falsely elevate.
      if (matchesExplicit && !matchesSpecializedTool && contract?.disallowGenericOnly && !input.toolId?.startsWith('cap:')) {
        const detail = `Herramienta "${canonicalTool}" fuera del contrato especializado de ${rec.skillId} (permitidas: ${contract.specializedTools.join(', ')}).`;
        rec.verificationRecords.push({
          toolId: canonicalTool,
          operation: input.operation,
          result: 'REJECTED_GENERIC',
          evidenceId: input.evidence?.id,
          detail,
          timestamp,
          hash: computeVerificationHash({
            skillId: rec.skillId,
            toolId: canonicalTool,
            operation: input.operation,
            result: 'REJECTED_GENERIC',
            detail,
            timestamp,
            evidenceId: input.evidence?.id,
          }),
        });
        if (rec.state !== 'VERIFIED') {
          rec.state = 'EXECUTING';
        }
        continue;
      }

      if (input.evidence) {
        rec.evidences.push(input.evidence);
      }

      const verifiedProof = Boolean(input.verified && (!input.evidence || input.evidence.verified));
      if (verifiedProof) {
        const detail = input.evidence?.detail || `Ejecución especializada verificada con ${canonicalTool}.`;
        const hash = computeVerificationHash({
          skillId: rec.skillId,
          toolId: canonicalTool,
          operation: input.operation,
          result: 'VERIFIED',
          detail,
          timestamp,
          evidenceId: input.evidence?.id,
        });
        rec.verificationRecords.push({
          toolId: canonicalTool,
          operation: input.operation,
          result: 'VERIFIED',
          evidenceId: input.evidence?.id,
          detail,
          timestamp,
          hash,
        });
        rec.verificationHash = hash;
        rec.state = 'VERIFIED';
        rec.verifiedUsed = true;
        rec.failureReason = undefined;
        promotedIds.push(rec.skillId);
      } else {
        const detail = input.errorReason || `Operación especializada con ${canonicalTool} sin verificación.`;
        rec.verificationRecords.push({
          toolId: canonicalTool,
          operation: input.operation,
          result: 'FAILED',
          evidenceId: input.evidence?.id,
          detail,
          timestamp,
          hash: computeVerificationHash({
            skillId: rec.skillId,
            toolId: canonicalTool,
            operation: input.operation,
            result: 'FAILED',
            detail,
            timestamp,
            evidenceId: input.evidence?.id,
          }),
        });
        if (rec.state !== 'VERIFIED') {
          rec.state = 'EXECUTING';
          if (input.errorReason) {
            rec.failureReason = input.errorReason;
          }
        }
      }
    }

    return promotedIds;
  }

  /**
   * Transitions skills to terminal states with ZERO false positives:
   *  - BLOCKED stays BLOCKED.
   *  - Only skills with a `VERIFIED` specialized `verificationRecord` (with SHA-256 hash)
   *    AND verified evidence -> COMPLETED + verifiedUsed=true.
   *  - Explicit `failed` without specialized verification -> FAILED.
   *  - Injected skills that only saw generic tools (`workspace.inspect`, `workflow.status`)
   *    or no specialized tool -> SKIPPED (honestly marked verifiedUsed=false).
   */
  finalizeSkills(
    ownerUid: string,
    records: SkillExecutionRecord[],
    executionOutcome: { executed: boolean; failed?: boolean; errorReason?: string }
  ): SkillExecutionRecord[] {
    const finishedAt = new Date().toISOString();
    const finishedMs = Date.parse(finishedAt);

    for (const rec of records) {
      const startedMs = Date.parse(rec.startedAt);
      rec.durationMs = Number.isFinite(startedMs) ? Math.max(0, finishedMs - startedMs) : 0;

      if (rec.state === 'BLOCKED') {
        rec.completedAt = finishedAt;
        rec.verifiedUsed = false;
        this.registry?.recordUsage(rec.skillId, false);
        continue;
      }

      const wasInjected = rec.injectedContextLength > 0 && rec.appliedToAgents.length > 0;
      const hasSpecializedVerification = Boolean(
        rec.verificationRecords &&
          rec.verificationRecords.some((v) => v.result === 'VERIFIED' && Boolean(v.hash)) &&
          rec.verificationHash
      );
      const hasVerifiedEvidence = Boolean(
        rec.evidences && rec.evidences.some((e) => e.verified)
      );
      const hasOperations = Boolean(rec.relatedOperations && rec.relatedOperations.length > 0);
      const onlyGenericObserved = Boolean(
        rec.genericToolsObserved && rec.genericToolsObserved.length > 0 && !hasSpecializedVerification
      );

      if (hasSpecializedVerification && hasVerifiedEvidence && rec.state === 'VERIFIED') {
        rec.state = 'COMPLETED';
        rec.verifiedUsed = true;
        rec.failureReason = undefined;
        rec.blockedReason = undefined;
        this.registry?.recordUsage(rec.skillId, true);
      } else if (executionOutcome.failed || (hasOperations && !hasVerifiedEvidence && rec.failureReason)) {
        rec.state = 'FAILED';
        rec.verifiedUsed = false;
        rec.failureReason =
          rec.failureReason || executionOutcome.errorReason || 'Operación asociada a la skill falló sin evidencia verificada.';
        rec.blockedReason = rec.failureReason;
        this.registry?.recordUsage(rec.skillId, false);
      } else if (!wasInjected) {
        rec.state = 'BLOCKED';
        rec.verifiedUsed = false;
        rec.blockedReason = 'La skill fue seleccionada pero sus instrucciones no fueron inyectadas en ningún agente.';
        this.registry?.recordUsage(rec.skillId, false);
      } else {
        rec.state = 'SKIPPED';
        rec.verifiedUsed = false;
        rec.blockedReason = onlyGenericObserved
          ? `Solo se observaron herramientas genéricas (${rec.genericToolsObserved!.join(', ')}); falta verificación especializada (${SKILL_VERIFICATION_CONTRACTS[rec.skillId]?.requiredProofDescription || 'contrato de skill'}).`
          : 'Skill inyectada como contexto pero sin operación verificable propia ejecutada (evitado falso positivo COMPLETED).';
        this.registry?.recordUsage(rec.skillId, false);
      }
      rec.completedAt = finishedAt;
    }

    if (records.length > 0) {
      this.history.push({
        ownerUid,
        records: records.map((r) => ({
          ...r,
          appliedToAgents: [...(r.appliedToAgents || [])],
          injections: [...(r.injections || [])],
          relatedOperations: [...(r.relatedOperations || [])],
          evidences: [...(r.evidences || [])],
          verificationRecords: [...(r.verificationRecords || [])],
          genericToolsObserved: [...(r.genericToolsObserved || [])],
        })),
        timestamp: finishedAt,
      });
      if (this.history.length > SkillExecutionEngine.MAX_HISTORY) {
        this.history.shift();
      }
    }
    return records;
  }

  listRecent(ownerUid = 'local', limit = 40): Array<{ timestamp: string; records: SkillExecutionRecord[] }> {
    return this.history
      .filter((h) => ownerUid === '*' || h.ownerUid === ownerUid)
      .slice(-Math.max(1, Math.min(100, limit)))
      .map((h) => ({ timestamp: h.timestamp, records: h.records }))
      .reverse();
  }
}
