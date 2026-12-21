import type { RoutingProfile } from './engineering/types.ts';
import type { ProviderRegistry } from './providers.ts';
import type {
  AgentProfile,
  AgentRole,
  CoordinationMode,
  ManualAgentOverride,
  ModelCapability,
  ModelCatalogEntry,
  RoutingAssignment,
} from './types.ts';
import type { UsageTracker } from './usageTracker.ts';

export interface ComplexityAnalysis {
  level: 'simple' | 'moderate' | 'complex';
  recommendedRoles: AgentRole[];
  rationale: string;
}

interface CandidateScore {
  providerName: string;
  modelId: string;
  capabilities: ModelCapability[];
  contextWindow: number;
  score: number;
  matchedCapabilities: ModelCapability[];
  reasons: string[];
}

export class SmartModelRouter {
  private providers: ProviderRegistry;
  private usageTracker: UsageTracker;

  constructor(providers: ProviderRegistry, usageTracker: UsageTracker) {
    this.providers = providers;
    this.usageTracker = usageTracker;
  }

  analyzeRequestComplexity(
    instruction: string,
    options: {
      hasWorkspace?: boolean;
      allowWorkspaceWrite?: boolean;
      hasAttachments?: boolean;
    } = {}
  ): ComplexityAnalysis {
    const clean = String(instruction || '').trim();
    const lower = clean.toLowerCase();
    const wordCount = clean.split(/\s+/).filter(Boolean).length;

    const buildKeywords =
      /(crea|construye|desarrolla|diseña|implementa|refactor|actualiza|genera|aplicación|app|web|dashboard|api|proyecto|landing|estudio|componente|backend|frontend|base de datos|full-?stack|audita|corrige|arregla)/i;
    const codeFileKeywords =
      /(archivo|código|codigo|carpeta|html|css|js|ts|tsx|jsx|json|py|bug|error|test|prueba|vista previa|live studio)/i;
    const visualKeywords =
      /(ui|ux|interfaz|diseño|visual|imagen|ilustración|logo|banner|css|tailwind|estética|layout)/i;
    const researchKeywords =
      /(investiga|compara|documenta|analiza|resumen|arquitectura|seguridad|revisión)/i;

    const hasBuildIntent =
      buildKeywords.test(lower) || codeFileKeywords.test(lower);

    const isGreetingOrSimple =
      wordCount <= 14 &&
      !hasBuildIntent &&
      !options.hasAttachments;

    if (isGreetingOrSimple) {
      return {
        level: 'simple',
        recommendedRoles: ['analyst'],
        rationale:
          'Consulta breve o directa: se asigna únicamente el especialista óptimo sin saturar cuotas.',
      };
    }

    const isComplexBuild =
      (Boolean(options.allowWorkspaceWrite) && hasBuildIntent) ||
      wordCount >= 35 ||
      (buildKeywords.test(lower) && (visualKeywords.test(lower) || researchKeywords.test(lower)));

    if (isComplexBuild) {
      return {
        level: 'complex',
        recommendedRoles: [
          'architect',
          'developer',
          'designer',
          'analyst',
          'auditor',
          'documenter',
          'creative',
          'researcher',
        ],
        rationale:
          'Tarea compleja o de construcción/modificación de proyecto: se coordina el equipo especializado por capacidades, olas y dependencias.',
      };
    }

    const roles: AgentRole[] = ['architect', 'developer', 'auditor'];
    if (visualKeywords.test(lower)) roles.push('designer');
    if (researchKeywords.test(lower) || options.hasAttachments) {
      roles.push('analyst', 'researcher');
    }
    return {
      level: 'moderate',
      recommendedRoles: Array.from(new Set(roles)),
      rationale:
        'Tarea de complejidad media: se seleccionan los especialistas necesarios para análisis, implementación y verificación.',
    };
  }

  getRequiredCapabilitiesForRole(
    role: AgentRole,
    instruction: string,
    hasImages = false
  ): ModelCapability[] {
    const lower = String(instruction || '').toLowerCase();
    const needsVision =
      hasImages ||
      /(captura|imagen|screenshot|visual|ui|ux|diseño|interfaz|layout)/i.test(
        lower
      );

    switch (role) {
      case 'architect':
        return ['reasoning', 'code', 'chat'];
      case 'developer':
        return ['code', 'reasoning', 'chat'];
      case 'designer':
        return needsVision ? ['vision', 'chat', 'code'] : ['chat', 'code'];
      case 'auditor':
        return ['code', 'reasoning', 'chat'];
      case 'analyst':
        return ['reasoning', 'chat'];
      case 'researcher':
        return hasImages ? ['vision', 'reasoning', 'chat'] : ['reasoning', 'chat'];
      case 'documenter':
        return ['chat', 'code'];
      case 'creative':
        return ['chat'];
      default:
        return ['chat', 'code'];
    }
  }

  getRequiredCapabilitiesForAgent(
    agent: AgentProfile,
    instruction: string,
    hasImages = false
  ): ModelCapability[] {
    const base = this.getRequiredCapabilitiesForRole(agent.role, instruction, hasImages);
    const spec = String(agent.specializedRole || '').toLowerCase();
    const corpus = `${agent.specialty} ${agent.description || ''}`.toLowerCase();
    const caps = new Set<ModelCapability>(base);
    if (
      /(backend|frontend|api|database|devops|mobile|build|refactor|security|appsec|code|shader|webgl)/i.test(
        `${spec} ${corpus}`
      )
    ) {
      caps.add('code');
    }
    if (
      /(architect|principal|planner|performance|evaluation|security|appsec|auditor|supervisor)/i.test(
        `${spec} ${corpus}`
      )
    ) {
      caps.add('reasoning');
    }
    if (hasImages && (agent.role === 'designer' || agent.role === 'researcher' || /ui|ux|visual|3d/i.test(corpus))) {
      caps.add('vision');
    }
    return Array.from(caps);
  }

  private buildCandidatePool(
    freeModeOnly: boolean,
    allowPaid: boolean,
    ownerUid = 'local'
  ): ModelCatalogEntry[] {
    const available = new Set(this.providers.availableProviders(ownerUid));
    const catalog = this.providers.listModelCatalog(freeModeOnly && !allowPaid, ownerUid);
    const candidates: ModelCatalogEntry[] = [];
    const seen = new Set<string>();

    for (const entry of catalog) {
      if (!available.has(entry.providerName)) continue;
      // Do not route chat agents to image-generation-only endpoints
      if (
        entry.capabilities.length === 1 &&
        entry.capabilities[0] === 'image_generation'
      ) {
        continue;
      }
      if (!entry.capabilities.includes('chat')) continue;
      if (this.usageTracker.getPermanentGone(entry.providerName, entry.id, ownerUid)) continue;
      const key = `${entry.providerName}::${entry.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push(entry);
    }

    // Ensure every available provider's active model is present as a candidate if compliant
    for (const provName of available) {
      const cfg = this.providers.get(provName, ownerUid);
      if (!cfg) continue;
      try {
        this.providers.checkFreeModeCompliance(
          provName,
          cfg.model,
          freeModeOnly,
          allowPaid,
          ownerUid
        );
      } catch {
        continue;
      }
      if (this.usageTracker.getPermanentGone(provName, cfg.model, ownerUid)) {
        continue;
      }
      const key = `${provName}::${cfg.model}`;
      if (!seen.has(key)) {
        seen.add(key);
        const fallbackEntry = catalog.find(
          (m) => m.providerName === provName && m.id === cfg.model
        );
        if (fallbackEntry) {
          candidates.push(fallbackEntry);
        } else {
          candidates.push({
            id: cfg.model,
            providerName: provName,
            displayName: cfg.model,
            capabilities: ['chat', 'code'],
            tier: 'free',
            freeModeAllowed: true,
            contextWindow: 64_000,
            source: 'custom',
          });
        }
      }
    }

    return candidates;
  }

  private scoreCandidate(
    candidate: ModelCatalogEntry,
    role: AgentRole,
    requiredCaps: ModelCapability[],
    estimatedContextChars: number,
    usedPairs: Map<string, number>,
    usedProviders: Map<string, number>,
    routingProfile: RoutingProfile = 'balanced',
    agentProfile?: AgentProfile,
    ownerUid = 'local'
  ): CandidateScore {
    let score = 50;
    const reasons: string[] = [];
    const matchedCapabilities: ModelCapability[] = [];

    for (const cap of requiredCaps) {
      if (candidate.capabilities.includes(cap)) {
        matchedCapabilities.push(cap);
        score += cap === 'vision' || cap === 'code' || cap === 'reasoning' ? 25 : 10;
      } else if (cap === 'vision') {
        score -= 110;
        reasons.push('sin capacidad vision');
      } else if (cap === 'code' || cap === 'reasoning') {
        score -= 35;
      }
    }

    // Penalize generic router meta-models slightly vs concrete capable models if concrete models exist
    const lowerId = candidate.id.toLowerCase();
    if (lowerId === 'openrouter/free' || lowerId === 'openai') {
      score -= 6;
    }
    const specRole = String(agentProfile?.specializedRole || role).toLowerCase();
    if (
      (role === 'developer' ||
        /(backend|frontend|api|database|devops|mobile|build_fixer|refactoring)/.test(specRole)) &&
      /(coder|codestral|devstral|gpt-oss-120b|sonnet|gpt-6|llama-3\.3-70b-instruct|gemini|qwen)/i.test(
        lowerId
      )
    ) {
      score += 12;
      reasons.push(`fuerte en código (${specRole})`);
    }
    if (
      (role === 'architect' ||
        role === 'analyst' ||
        role === 'auditor' ||
        /(principal|system_architect|appsec|security|evaluation)/.test(specRole)) &&
      /(120b|70b|reason|r1|sonnet|command-a|gemini|gpt-6|glm-5)/i.test(lowerId)
    ) {
      score += 12;
      reasons.push(`alto razonamiento (${specRole})`);
    }
    if (role === 'designer' && candidate.capabilities.includes('vision')) {
      score += 18;
      reasons.push('soporte multimodal/visión');
    }

    const ctxWin = candidate.contextWindow || 64_000;
    const approxTokens = Math.ceil(estimatedContextChars / 4);
    if (approxTokens > ctxWin * 0.75) {
      score -= 80;
      reasons.push('contexto ajustado');
    } else if (ctxWin >= 256_000) {
      score += 10;
      reasons.push(`contexto amplio (${Math.round(ctxWin / 1000)}K)`);
    }

    // Operational memory bonus/penalty
    const opStat = this.usageTracker.getOperationalStat(
      role,
      candidate.providerName,
      candidate.id
    );
    if (opStat && opStat.successes + opStat.failures > 0) {
      const rate = opStat.successes / (opStat.successes + opStat.failures);
      if (rate >= 0.8 && opStat.successes >= 2) {
        score += 12;
        reasons.push(`historial sólido (${Math.round(rate * 100)}%)`);
      } else if (rate < 0.5) {
        score -= 25;
        reasons.push('fallos previos en este rol');
      }
    }

    // Active cooldown / permanent 410 gone / invalid key / quota guard
    const permGone = this.usageTracker.getPermanentGone(
      candidate.providerName,
      candidate.id,
      ownerUid
    );
    const cooldown = this.usageTracker.getCooldown(
      candidate.providerName,
      candidate.id,
      ownerUid
    );
    const hasHealthyPoolKey = this.providers.hasHealthyKey(candidate.providerName, ownerUid);
    if (permGone) {
      score -= 1000;
      reasons.push(`retirado permanentemente (HTTP ${permGone.status})`);
    } else if (
      !hasHealthyPoolKey &&
      this.usageTracker.isProviderKeyInvalid(candidate.providerName, ownerUid)
    ) {
      score -= 500;
      reasons.push('API key inválida');
    } else if (!hasHealthyPoolKey) {
      score -= 450;
      reasons.push('sin claves saludables en el pool');
    } else if (cooldown) {
      score -= 400;
      reasons.push(`en pausa por ${cooldown.category}`);
    }

    // Provider & model diversity across simultaneous agents
    const pairKey = `${candidate.providerName}::${candidate.id}`;
    const pairCount = usedPairs.get(pairKey) || 0;
    const provCount = usedProviders.get(candidate.providerName) || 0;
    if (pairCount > 0) {
      score -= pairCount * 28;
    }
    if (provCount > 0) {
      score -= provCount * 16;
    }

    // Apply explicit routing profile preference
    if (routingProfile === 'fast') {
      if (/(flash|mini|8b|instant|haiku|small|nano)/i.test(lowerId)) {
        score += 18;
        reasons.push('perfil fast');
      }
      if (opStat && opStat.avgLatencyMs > 0 && opStat.avgLatencyMs < 2_500) {
        score += 10;
      }
    } else if (routingProfile === 'deep_reasoning' || routingProfile === 'security') {
      if (/(reason|r1|120b|70b|opus|sonnet|pro|gpt-6|command-a)/i.test(lowerId)) {
        score += 20;
        reasons.push(`perfil ${routingProfile}`);
      }
    } else if (routingProfile === 'coding') {
      if (/(coder|codestral|devstral|sonnet|gpt-6|gpt-oss|qwen|llama)/i.test(lowerId)) {
        score += 20;
        reasons.push('perfil coding');
      }
    } else if (routingProfile === 'research') {
      if (ctxWin >= 128_000) {
        score += 16;
        reasons.push('perfil research (ventana amplia)');
      }
    } else if (routingProfile === 'budget' || routingProfile === 'free_only') {
      if (candidate.freeModeAllowed || candidate.tier === 'free' || candidate.tier === 'free_keyless') {
        score += 22;
        reasons.push(`perfil ${routingProfile}`);
      } else {
        score -= 40;
      }
    }

    return {
      providerName: candidate.providerName,
      modelId: candidate.id,
      capabilities: candidate.capabilities,
      contextWindow: ctxWin,
      score,
      matchedCapabilities,
      reasons,
    };
  }

  assignModelsForRun(options: {
    agents: AgentProfile[];
    coordinationMode: CoordinationMode;
    instruction: string;
    estimatedContextChars: number;
    hasImages?: boolean;
    freeModeOnly: boolean;
    allowPaid: boolean;
    fallbackProvider: string;
    manualOverrides?: ManualAgentOverride[];
    routingProfile?: RoutingProfile;
    ownerUid?: string;
  }): RoutingAssignment[] {
    const ownerUid = options.ownerUid?.trim() || 'local';
    const routingProfile: RoutingProfile =
      options.routingProfile || (options.freeModeOnly ? 'free_only' : 'balanced');
    const effectiveFreeOnly =
      routingProfile === 'free_only' ? true : options.freeModeOnly;
    const candidates = this.buildCandidatePool(
      effectiveFreeOnly,
      routingProfile === 'free_only' ? false : options.allowPaid,
      ownerUid
    );
    const overrideMap = new Map(
      (options.manualOverrides || []).map((o) => [o.agentId, o])
    );

    const hasActiveKey = (pCfg: ReturnType<ProviderRegistry['get']>): boolean =>
      Boolean(pCfg?.key) ||
      Boolean(
        (pCfg?.backupKeys || []).some(
          (b) => b.enabled !== false && !b.exhausted && Boolean(b.key)
        )
      );

    const hasKeyedOrLocalProvider = candidates.some((c) => {
      const pCfg = this.providers.get(c.providerName, ownerUid);
      if (!pCfg) return false;
      return hasActiveKey(pCfg) || pCfg.type === 'ollama';
    });
    const isKeylessRemoteWithoutKey = (providerName: string): boolean => {
      const pCfg = this.providers.get(providerName, ownerUid);
      if (!pCfg || hasActiveKey(pCfg) || pCfg.type === 'ollama') return false;
      return (
        providerName.toLowerCase() === 'pollinations' ||
        pCfg.url.toLowerCase().includes('pollinations.ai')
      );
    };

    const usedPairs = new Map<string, number>();
    const usedProviders = new Map<string, number>();
    const assignments: RoutingAssignment[] = [];

    for (const agent of options.agents) {
      const override = overrideMap.get(agent.id);
      const requiredCapabilities = this.getRequiredCapabilitiesForAgent(
        agent,
        options.instruction,
        options.hasImages
      );

      // Respect explicit manual configuration when in manual mode OR when agent profile pins provider/model explicitly in manual mode
      const manualProvider =
        options.coordinationMode === 'manual'
          ? override?.providerName?.trim() || agent.providerName.trim()
          : '';
      const manualModel =
        options.coordinationMode === 'manual'
          ? override?.modelId?.trim() || agent.modelId.trim()
          : '';

      if (options.coordinationMode === 'manual' && manualProvider) {
        const cfg = this.providers.get(manualProvider, ownerUid);
        const resolvedModel = manualModel || cfg?.model || '';
        const matched = candidates.find(
          (c) => c.providerName === manualProvider && c.id === resolvedModel
        );
        const fallbacks = candidates
          .filter(
            (c) => !(c.providerName === manualProvider && c.id === resolvedModel)
          )
          .map((c) =>
            this.scoreCandidate(
              c,
              agent.role,
              requiredCapabilities,
              options.estimatedContextChars,
              usedPairs,
              usedProviders,
              routingProfile,
              agent,
              ownerUid
            )
          )
          .sort((a, b) => b.score - a.score)
          .slice(0, 4)
          .map((f) => ({
            providerName: f.providerName,
            modelId: f.modelId,
            score: f.score,
          }));

        assignments.push({
          agentId: agent.id,
          agentName: agent.name,
          role: agent.role,
          providerName: manualProvider,
          modelId: resolvedModel,
          mode: 'manual',
          score: 100,
          reason: `Asignación manual fijada por el usuario (${manualProvider} · ${resolvedModel || 'modelo activo'}).`,
          requiredCapabilities,
          matchedCapabilities: matched?.capabilities || requiredCapabilities,
          diversityApplied: false,
          fallbackCandidates: fallbacks,
        });
        const pKey = `${manualProvider}::${resolvedModel}`;
        usedPairs.set(pKey, (usedPairs.get(pKey) || 0) + 1);
        usedProviders.set(
          manualProvider,
          (usedProviders.get(manualProvider) || 0) + 1
        );
        continue;
      }

      // If agent profile explicitly specifies a provider/model AND user isn't in pure auto reset, score it with bonus, otherwise score full pool
      const scored = candidates
        .map((c) => {
          const res = this.scoreCandidate(
            c,
            agent.role,
            requiredCapabilities,
            options.estimatedContextChars,
            usedPairs,
            usedProviders,
            routingProfile,
            agent,
            ownerUid
          );
          if (
            hasKeyedOrLocalProvider &&
            isKeylessRemoteWithoutKey(c.providerName)
          ) {
            res.score -= 65;
            res.reasons.push('respaldo público sin API key');
          }
          if (
            agent.providerName &&
            c.providerName === agent.providerName &&
            (!agent.modelId || c.id === agent.modelId)
          ) {
            res.score += 14;
            res.reasons.push('preferencia de perfil');
          }
          return res;
        })
        .sort((a, b) => b.score - a.score);

      const best = scored[0];
      if (!best) {
        const fbCfg = this.providers.get(options.fallbackProvider, ownerUid);
        assignments.push({
          agentId: agent.id,
          agentName: agent.name,
          role: agent.role,
          providerName: options.fallbackProvider,
          modelId: fbCfg?.model || '',
          mode: options.coordinationMode,
          score: 0,
          reason: 'Respaldo directo al proveedor orquestador disponible.',
          requiredCapabilities,
          matchedCapabilities: [],
          diversityApplied: false,
          fallbackCandidates: [],
        });
        continue;
      }

      const pKey = `${best.providerName}::${best.modelId}`;
      const hadOtherSame = (usedProviders.get(best.providerName) || 0) === 0 && usedProviders.size > 0;
      usedPairs.set(pKey, (usedPairs.get(pKey) || 0) + 1);
      usedProviders.set(
        best.providerName,
        (usedProviders.get(best.providerName) || 0) + 1
      );

      const capLabel =
        best.matchedCapabilities.length > 0
          ? best.matchedCapabilities.join(', ')
          : 'chat';
      const reasonParts = [
        `Capacidades: ${capLabel}`,
        ...best.reasons,
        hadOtherSame ? 'diversidad entre proveedores aplicada' : '',
      ].filter(Boolean);

      assignments.push({
        agentId: agent.id,
        agentName: agent.name,
        role: agent.role,
        providerName: best.providerName,
        modelId: best.modelId,
        mode: options.coordinationMode,
        score: best.score,
        reason: reasonParts.join(' · '),
        requiredCapabilities,
        matchedCapabilities: best.matchedCapabilities,
        diversityApplied: hadOtherSame,
        fallbackCandidates: scored.slice(1, 5).map((s) => ({
          providerName: s.providerName,
          modelId: s.modelId,
          score: s.score,
        })),
      });
    }

    return assignments;
  }
}
