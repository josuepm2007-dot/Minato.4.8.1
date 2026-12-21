import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import { CodingAgent } from '../../agent.ts';
import { buildDependencyGraph } from '../../codeGraph.ts';
import { runMultiLanguageAudit } from '../../languageDiagnostics.ts';
import type { ProviderRegistry } from '../../providers.ts';
import type { StudioStore } from '../../studioStore.ts';
import type { WorkspaceManager } from '../../workspace.ts';
import type { EngineeringMessageBus } from '../communication/bus.ts';
import { ContextEngine } from '../context/engine.ts';
import type { EvaluationEngine } from '../evaluation/engine.ts';
import { WorkspaceIsolationManager } from '../isolation/worktree.ts';
import type { ContinuousLearningEngine } from '../learning/engine.ts';
import type { VersionedPersistenceManager } from '../persistence.ts';
import { QualityGateRunner } from '../quality/gates.ts';
import { SecurityAuditEngine } from '../security/audit.ts';
import type { SkillRegistry } from '../skills/registry.ts';
import type {
  EngineeringPhase,
  WorkflowDefinition,
  WorkflowId,
  WorkflowPreparedChange,
  WorkflowRunRecord,
  WorkflowStepExecution,
} from '../types.ts';

const STORE_NAME = 'workflows';

export interface ProposedWorkflowFileChange {
  path: string;
  action: 'modify' | 'create';
  reason?: string;
  content: string;
}

export const WORKFLOW_CATALOG: WorkflowDefinition[] = [
  {
    id: 'plan',
    name: 'Planificación Técnica (/plan)',
    description:
      'Analiza contexto, grafo de dependencias y divide el objetivo en fases y contratos.',
    category: 'architecture',
    defaultMode: 'rounds',
    recommendedRoutingProfile: 'deep_reasoning',
    phases: ['PLAN', 'DESIGN'],
    requiresWorkspace: true,
    mutatesFiles: false,
    requiresApprovalForWrite: false,
    participatingRoles: ['architect', 'analyst'],
    authorizedTools: ['workspace_read', 'doc_search', 'code_diagnostics'],
    successCriteria: [
      'Mapa de contexto presupuestado dentro de límite de tokens.',
      'Skills aplicables seleccionadas por coincidencia técnica.',
      'Fases y archivos clave identificados sin modificar código.',
    ],
    steps: [
      {
        id: 'ctx',
        title: 'Construir mapa de contexto',
        phase: 'PLAN',
        description: 'Analizar archivos e imports relevantes.',
        requiredRole: 'architect',
      },
      {
        id: 'skills',
        title: 'Seleccionar skills aplicables',
        phase: 'DESIGN',
        description: 'Cargar skills activas por coincidencia.',
        requiredRole: 'architect',
      },
    ],
  },
  {
    id: 'research',
    name: 'Investigación con Evidencia (/research)',
    description:
      'Reúne archivos, dependencias, memoria y señales reales sin modificar el código.',
    category: 'architecture',
    defaultMode: 'parallel',
    recommendedRoutingProfile: 'research',
    phases: ['RESEARCH'],
    requiresWorkspace: true,
    mutatesFiles: false,
    requiresApprovalForWrite: false,
    participatingRoles: ['researcher', 'analyst'],
    authorizedTools: ['workspace_read', 'doc_search'],
    successCriteria: [
      'Evidencias indexadas con rutas reales y grafo de dependencias.',
      'Cero modificaciones en disco.',
    ],
    steps: [
      {
        id: 'search',
        title: 'Explorar workspace y memoria',
        phase: 'RESEARCH',
        description: 'Indexar evidencias existentes.',
        requiredRole: 'researcher',
      },
    ],
  },
  {
    id: 'tdd',
    name: 'Flujo TDD (/tdd)',
    description:
      'Diseña y aplica pruebas/implementación controlada bajo ciclo TEST → IMPLEMENT → VERIFY con rollback si regresa.',
    category: 'quality',
    defaultMode: 'rounds',
    recommendedRoutingProfile: 'coding',
    phases: ['TEST', 'IMPLEMENT', 'VERIFY'],
    requiresWorkspace: true,
    mutatesFiles: true,
    requiresApprovalForWrite: true,
    participatingRoles: ['developer', 'auditor'],
    authorizedTools: ['workspace_read', 'diff_propose', 'code_diagnostics'],
    successCriteria: [
      'Contrato de prueba y cambios preparados con diff y hash SHA-256.',
      'Aplicación controlada autorizada o propuesta sin escritura.',
      'Verificación de Quality Gates sin regresión.',
    ],
    steps: [
      {
        id: 'check-tests',
        title: 'Analizar pruebas y preparar cambios TDD',
        phase: 'TEST',
        description: 'Inspeccionar cobertura actual y preparar parche/prueba.',
        requiredRole: 'auditor',
      },
      {
        id: 'implement-tdd',
        title: 'Aplicar cambios TDD controlados',
        phase: 'IMPLEMENT',
        description: 'Escribir pruebas/código con respaldo previo si está aprobado.',
        requiredRole: 'developer',
        requiresApproval: true,
      },
      {
        id: 'run-verify',
        title: 'Ejecutar Quality Gate y verificar regresión',
        phase: 'VERIFY',
        description: 'Validar pruebas y diagnósticos con rollback automático ante fallo.',
        requiredRole: 'auditor',
      },
    ],
  },
  {
    id: 'implementation',
    name: 'Implementación Controlada (/implementation)',
    description:
      'Analiza contexto, verifica aislamiento Git/worktree, prepara diffs, aplica cambios reales aprobados, verifica Quality Gates y revierte ante regresión.',
    category: 'development',
    defaultMode: 'rounds',
    recommendedRoutingProfile: 'coding',
    phases: ['PLAN', 'RESEARCH', 'DESIGN', 'IMPLEMENT', 'VERIFY', 'DOCUMENT'],
    requiresWorkspace: true,
    mutatesFiles: true,
    requiresApprovalForWrite: true,
    participatingRoles: ['architect', 'developer', 'auditor', 'documenter'],
    authorizedTools: ['workspace_read', 'diff_propose', 'code_diagnostics', 'memory_rw'],
    successCriteria: [
      'Aislamiento Git/worktree evaluado (o activado si se solicita).',
      'Cambios preparados con diff unificado y checksum SHA-256.',
      'Escritura controlada con respaldo y verificación Quality Gate sin regresión.',
    ],
    steps: [
      {
        id: 'isolation',
        title: 'Verificar estado Git/Worktree',
        phase: 'PLAN',
        description: 'Comprobar aislamiento real disponible y preparar worktree si aplica.',
        requiredRole: 'developer',
      },
      {
        id: 'context',
        title: 'Preparar contexto presupuestado y skills',
        phase: 'RESEARCH',
        description: 'Recopilar archivos prioritarios, dependencias y skills activas.',
        requiredRole: 'architect',
      },
      {
        id: 'prepare',
        title: 'Diseñar solución y preparar cambios',
        phase: 'DESIGN',
        description: 'Generar parches candidatos con diff unificado y patchHash.',
        requiredRole: 'developer',
      },
      {
        id: 'implement',
        title: 'Implementar cambios reales en workspace',
        phase: 'IMPLEMENT',
        description: 'Aplicar modificaciones aprobadas con snapshot para rollback.',
        requiredRole: 'developer',
        requiresApproval: true,
      },
      {
        id: 'gate',
        title: 'Validar Quality Gates y revertir si regresa',
        phase: 'VERIFY',
        description: 'Comprobar sintaxis, seguridad, build/pruebas y ejecutar rollback ante fallo.',
        requiredRole: 'auditor',
      },
      {
        id: 'document',
        title: 'Documentar resultados y aprendizaje',
        phase: 'DOCUMENT',
        description: 'Registrar resumen de artefactos, archivos modificados y candidato de aprendizaje.',
        requiredRole: 'documenter',
      },
    ],
  },
  {
    id: 'code_review',
    name: 'Revisión de Código (/code-review)',
    description:
      'Revisa diagnósticos multi-lenguaje, complejidad, dependencias y riesgos.',
    category: 'quality',
    defaultMode: 'review',
    recommendedRoutingProfile: 'deep_reasoning',
    phases: ['REVIEW'],
    requiresWorkspace: true,
    mutatesFiles: false,
    requiresApprovalForWrite: false,
    participatingRoles: ['auditor', 'architect'],
    authorizedTools: ['workspace_read', 'code_diagnostics'],
    successCriteria: [
      'Ejecución real de Quality Gates de diagnóstico y revisión estática.',
      'Hallazgos trazables por archivo y línea.',
    ],
    steps: [
      {
        id: 'review-gates',
        title: 'Ejecutar diagnóstico y auditoría',
        phase: 'REVIEW',
        description: 'Evaluar calidad sintáctica y seguridad.',
        requiredRole: 'auditor',
      },
    ],
  },
  {
    id: 'security_review',
    name: 'Auditoría de Seguridad (/security-review)',
    description:
      'Ejecuta SecurityAuditEngine sobre código, configuraciones, scripts y permisos de agentes.',
    category: 'security',
    defaultMode: 'review',
    recommendedRoutingProfile: 'security',
    phases: ['REVIEW', 'VERIFY'],
    requiresWorkspace: true,
    mutatesFiles: false,
    requiresApprovalForWrite: false,
    participatingRoles: ['auditor'],
    authorizedTools: ['workspace_read', 'code_diagnostics'],
    successCriteria: [
      'Escaneo completo con redacción de secretos en reportes.',
      'Score de riesgo y limitaciones documentadas honestamente.',
    ],
    steps: [
      {
        id: 'sec-scan',
        title: 'Escaneo estático AgentShield',
        phase: 'REVIEW',
        description: 'Inspeccionar secretos, XSS, traversal, permisos.',
        requiredRole: 'auditor',
      },
    ],
  },
  {
    id: 'build_fix',
    name: 'Diagnóstico & Build Fix (/build-fix)',
    description:
      'Ejecuta diagnósticos de compilación/tipos, prepara correcciones reales y verifica que el build mejore con rollback si regresa.',
    category: 'quality',
    defaultMode: 'rounds',
    recommendedRoutingProfile: 'coding',
    phases: ['TEST', 'IMPLEMENT', 'VERIFY'],
    requiresWorkspace: true,
    mutatesFiles: true,
    requiresApprovalForWrite: true,
    participatingRoles: ['developer', 'auditor'],
    authorizedTools: ['workspace_read', 'diff_propose', 'code_diagnostics'],
    successCriteria: [
      'Diagnóstico inicial de errores reales antes de editar.',
      'Aplicación controlada de corrección con respaldo previo.',
      'Verificación posterior confirmando reducción de errores sin regresión.',
    ],
    steps: [
      {
        id: 'diagnose-build',
        title: 'Diagnosticar errores base y preparar fix',
        phase: 'TEST',
        description: 'Detectar errores de sintaxis/tipos y preparar parche corrector.',
        requiredRole: 'developer',
      },
      {
        id: 'apply-fix',
        title: 'Aplicar corrección controlada',
        phase: 'IMPLEMENT',
        description: 'Escribir parches en archivos afectados si está autorizado.',
        requiredRole: 'developer',
        requiresApproval: true,
      },
      {
        id: 'diag',
        title: 'Verificar Quality Gates tras corrección',
        phase: 'VERIFY',
        description: 'Confirmar estado de compilación/build y revertir si empeora.',
        requiredRole: 'auditor',
      },
    ],
  },
  {
    id: 'verify',
    name: 'Verificación Completa (/verify)',
    description:
      'Corre las 10 Quality Gates y genera reporte verificable PASS/FAIL/WARNING/NOT_AVAILABLE.',
    category: 'quality',
    defaultMode: 'review',
    recommendedRoutingProfile: 'balanced',
    phases: ['VERIFY'],
    requiresWorkspace: true,
    mutatesFiles: false,
    requiresApprovalForWrite: false,
    participatingRoles: ['auditor'],
    authorizedTools: ['workspace_read', 'code_diagnostics'],
    successCriteria: [
      '10 checks reales generados con comando y timestamp.',
      'Reporte persistido en el almacén quality-gates.',
    ],
    steps: [
      {
        id: 'gates',
        title: 'Ejecutar 10 Quality Gates',
        phase: 'VERIFY',
        description: 'Verificación integral sin inventar checks.',
        requiredRole: 'auditor',
      },
    ],
  },
  {
    id: 'refactor',
    name: 'Refactorización Controlada (/refactor)',
    description:
      'Analiza dependencias y acoplamiento, prepara simplificación incremental y la aplica de forma controlada y verificable.',
    category: 'development',
    defaultMode: 'rounds',
    recommendedRoutingProfile: 'coding',
    phases: ['DESIGN', 'IMPLEMENT', 'VERIFY'],
    requiresWorkspace: true,
    mutatesFiles: true,
    requiresApprovalForWrite: true,
    participatingRoles: ['architect', 'developer', 'auditor'],
    authorizedTools: ['workspace_read', 'diff_propose', 'code_diagnostics'],
    successCriteria: [
      'Análisis del grafo de dependencias y archivos acoplados.',
      'Refactorización aplicada con respaldo o propuesta revisable.',
      'Cero errores nuevos tras verificación estática/gates.',
    ],
    steps: [
      {
        id: 'graph',
        title: 'Analizar dependencias y preparar refactor',
        phase: 'DESIGN',
        description: 'Detectar acoplamiento y preparar cambios incrementales.',
        requiredRole: 'architect',
      },
      {
        id: 'apply-refactor',
        title: 'Aplicar refactorización autorizada',
        phase: 'IMPLEMENT',
        description: 'Ejecutar edición controlada con snapshot de respaldo.',
        requiredRole: 'developer',
        requiresApproval: true,
      },
      {
        id: 'verify-refactor',
        title: 'Verificar refactor con Quality Gates',
        phase: 'VERIFY',
        description: 'Validar que no existan regresiones tras refactorizar.',
        requiredRole: 'auditor',
      },
    ],
  },
  {
    id: 'documentation',
    name: 'Documentación Técnica (/documentation)',
    description:
      'Recopila arquitectura verificada y contratos reales para generar/actualizar documentación técnica exacta en el proyecto.',
    category: 'intelligence',
    defaultMode: 'rounds',
    recommendedRoutingProfile: 'balanced',
    phases: ['PLAN', 'DOCUMENT'],
    requiresWorkspace: true,
    mutatesFiles: true,
    requiresApprovalForWrite: true,
    participatingRoles: ['architect', 'documenter'],
    authorizedTools: ['workspace_read', 'diff_propose', 'doc_search'],
    successCriteria: [
      'Inventario verificado de módulos, dependencias y herramientas reales.',
      'Documento técnico generado con diff verificable.',
    ],
    steps: [
      {
        id: 'doc-ctx',
        title: 'Inventariar arquitectura verificada',
        phase: 'PLAN',
        description: 'Analizar archivos, grafo de dependencias y preparación de documento.',
        requiredRole: 'architect',
      },
      {
        id: 'doc-write',
        title: 'Generar/escribir documentación técnica',
        phase: 'DOCUMENT',
        description: 'Crear o actualizar documentación en el workspace si está autorizado.',
        requiredRole: 'documenter',
        requiresApproval: true,
      },
    ],
  },
  {
    id: 'checkpoint',
    name: 'Checkpoint & Backup (/checkpoint)',
    description: 'Crea respaldo versionado verificable del estado de ingeniería.',
    category: 'intelligence',
    defaultMode: 'parallel',
    recommendedRoutingProfile: 'fast',
    phases: ['VERIFY'],
    requiresWorkspace: false,
    mutatesFiles: false,
    requiresApprovalForWrite: false,
    participatingRoles: ['analyst'],
    authorizedTools: ['memory_rw'],
    successCriteria: [
      'Respaldos creados con manifiesto y checksum SHA-256.',
    ],
    steps: [
      {
        id: 'backup',
        title: 'Respaldar stores versionados',
        phase: 'VERIFY',
        description: 'Snapshot SHA-256 en almacenamiento versionado.',
        requiredRole: 'analyst',
      },
    ],
  },
  {
    id: 'learning',
    name: 'Extracción de Aprendizaje (/learning)',
    description:
      'Registra hallazgos verificables como Candidate en el motor de aprendizaje continuo.',
    category: 'intelligence',
    defaultMode: 'parallel',
    recommendedRoutingProfile: 'research',
    phases: ['LEARN'],
    requiresWorkspace: true,
    mutatesFiles: false,
    requiresApprovalForWrite: false,
    participatingRoles: ['researcher', 'analyst'],
    authorizedTools: ['memory_rw', 'workspace_read'],
    successCriteria: [
      'Candidato registrado en estado Candidate sin auto-promoción.',
    ],
    steps: [
      {
        id: 'extract',
        title: 'Registrar candidato verificable',
        phase: 'LEARN',
        description: 'Extraer patrón con evidencia y deduplicación.',
        requiredRole: 'researcher',
      },
    ],
  },
  {
    id: 'evaluation',
    name: 'Evaluación & Benchmarks (/evaluation)',
    description:
      'Corre benchmarks reproducibles del sistema y detecta regresiones respecto a baselines.',
    category: 'intelligence',
    defaultMode: 'parallel',
    recommendedRoutingProfile: 'balanced',
    phases: ['IMPROVE'],
    requiresWorkspace: false,
    mutatesFiles: false,
    requiresApprovalForWrite: false,
    participatingRoles: ['analyst'],
    authorizedTools: ['code_diagnostics'],
    successCriteria: [
      'Suite determinista ejecutada y comparación contra baseline registrada.',
    ],
    steps: [
      {
        id: 'bench',
        title: 'Ejecutar suite de evaluación',
        phase: 'IMPROVE',
        description: 'Medir precisión de consenso, aprobaciones y gobernanza.',
        requiredRole: 'analyst',
      },
    ],
  },
  {
    id: 'dependency_audit',
    name: 'Auditoría de Dependencias (/dependency-audit)',
    description:
      'Inspecciona package.json, scripts y versiones riesgosas en el proyecto.',
    category: 'security',
    defaultMode: 'review',
    recommendedRoutingProfile: 'security',
    phases: ['REVIEW'],
    requiresWorkspace: true,
    mutatesFiles: false,
    requiresApprovalForWrite: false,
    participatingRoles: ['auditor'],
    authorizedTools: ['workspace_read', 'code_diagnostics'],
    successCriteria: [
      'Auditoría estática de manifiestos y scripts completada.',
    ],
    steps: [
      {
        id: 'deps',
        title: 'Auditar manifiestos y scripts',
        phase: 'REVIEW',
        description: 'Revisar dependencias y scripts peligrosos.',
        requiredRole: 'auditor',
      },
    ],
  },
  {
    id: 'harness_audit',
    name: 'Auditoría del Harness (/harness-audit)',
    description:
      'Audita integridad de persistencia, permisos de agentes, skills y seguridad de MINATO.',
    category: 'security',
    defaultMode: 'review',
    recommendedRoutingProfile: 'security',
    phases: ['REVIEW', 'IMPROVE'],
    requiresWorkspace: true,
    mutatesFiles: false,
    requiresApprovalForWrite: false,
    participatingRoles: ['auditor', 'analyst'],
    authorizedTools: ['workspace_read', 'code_diagnostics'],
    successCriteria: [
      'Integridad SHA-256 de stores verificada.',
      'Permisos de agentes y seguridad del workspace auditados.',
    ],
    steps: [
      {
        id: 'agents-sec',
        title: 'Auditar agentes, skills y persistencia',
        phase: 'REVIEW',
        description: 'Verificar privilegio mínimo y checksums.',
        requiredRole: 'auditor',
      },
    ],
  },
];

interface ResolvedPreparedProposal {
  path: string;
  action: 'modify' | 'create';
  reason: string;
  content: string;
  diff: string;
  patchHash: string;
}

interface RollbackSnapshot {
  relPath: string;
  existed: boolean;
  originalContent: string;
}

export class WorkflowEngine {
  private readonly persistence?: VersionedPersistenceManager;
  private readonly qualityGates: QualityGateRunner;
  private runs: WorkflowRunRecord[] = [];
  private activeControls = new Map<
    string,
    { paused: boolean; cancelled: boolean; resumeWaiters: Array<() => void> }
  >();

  private readonly contextEngine = new ContextEngine();
  private readonly securityAudit = new SecurityAuditEngine();
  private readonly isolation = new WorkspaceIsolationManager();

  constructor(
    persistence?: VersionedPersistenceManager,
    qualityGates?: QualityGateRunner
  ) {
    this.persistence = persistence;
    this.qualityGates = qualityGates || new QualityGateRunner(persistence);
    if (this.persistence) {
      const loaded = this.persistence.loadStore<WorkflowRunRecord[]>(STORE_NAME, [], {
        validate: (d): d is WorkflowRunRecord[] => Array.isArray(d),
      });
      this.runs = loaded.data.map((r) =>
        r.status === 'running' || r.status === 'paused'
          ? {
              ...r,
              status: 'failed',
              error: 'Interrumpido al reiniciar el servidor.',
              finishedAt: new Date().toISOString(),
            }
          : r
      );
    }
  }

  private persist(): void {
    if (!this.persistence) return;
    if (this.runs.length > 200) {
      this.runs = this.runs.slice(0, 200);
    }
    this.persistence.saveStore(STORE_NAME, this.runs);
  }

  listDefinitions(): WorkflowDefinition[] {
    return WORKFLOW_CATALOG.map((w) => ({ ...w }));
  }

  listRuns(limit = 50): WorkflowRunRecord[] {
    return this.runs.slice(0, limit).map((r) => ({ ...r }));
  }

  getRun(runId: string): WorkflowRunRecord | undefined {
    const found = this.runs.find((r) => r.id === runId);
    return found ? { ...found } : undefined;
  }

  pauseRun(runId: string): WorkflowRunRecord | null {
    const run = this.runs.find((r) => r.id === runId);
    const ctrl = this.activeControls.get(runId);
    if (!run || !ctrl || run.status !== 'running') return null;
    ctrl.paused = true;
    run.status = 'paused';
    run.logs.push(`[${new Date().toISOString()}] Workflow pausado por el usuario.`);
    this.persist();
    return { ...run };
  }

  resumeRun(runId: string): WorkflowRunRecord | null {
    const run = this.runs.find((r) => r.id === runId);
    const ctrl = this.activeControls.get(runId);
    if (!run || !ctrl || run.status !== 'paused') return null;
    ctrl.paused = false;
    run.status = 'running';
    run.logs.push(`[${new Date().toISOString()}] Workflow reanudado.`);
    const waiters = ctrl.resumeWaiters.splice(0);
    waiters.forEach((fn) => fn());
    this.persist();
    return { ...run };
  }

  cancelRun(runId: string): WorkflowRunRecord | null {
    const run = this.runs.find((r) => r.id === runId);
    const ctrl = this.activeControls.get(runId);
    if (!run) return null;
    if (ctrl) {
      ctrl.cancelled = true;
      ctrl.paused = false;
      const waiters = ctrl.resumeWaiters.splice(0);
      waiters.forEach((fn) => fn());
    }
    if (run.status === 'running' || run.status === 'paused') {
      run.status = 'cancelled';
      run.finishedAt = new Date().toISOString();
      run.logs.push(`[${new Date().toISOString()}] Workflow cancelado.`);
      this.persist();
    }
    return { ...run };
  }

  private async waitIfPaused(runId: string): Promise<'continue' | 'cancelled'> {
    const ctrl = this.activeControls.get(runId);
    if (!ctrl) return 'continue';
    if (ctrl.cancelled) return 'cancelled';
    if (!ctrl.paused) return 'continue';
    await new Promise<void>((resolve) => {
      ctrl.resumeWaiters.push(resolve);
    });
    return ctrl.cancelled ? 'cancelled' : 'continue';
  }

  private stagePreparedProposals(
    workspace: WorkspaceManager,
    effectiveRoot: string,
    rawItems: ProposedWorkflowFileChange[]
  ): ResolvedPreparedProposal[] {
    const staged: ResolvedPreparedProposal[] = [];
    for (const item of rawItems) {
      if (!item || !item.path?.trim()) continue;
      const rel = item.path.trim();
      const target = workspace.safePath(rel, effectiveRoot, false);
      const exists = fs.existsSync(target) && fs.statSync(target).isFile();
      const original = exists ? fs.readFileSync(target, 'utf-8') : '';
      const action: 'modify' | 'create' = exists ? 'modify' : 'create';
      if (exists && original === item.content) continue;
      const baseName = path.basename(rel);
      const diff = createTwoFilesPatch(
        `original/${baseName}`,
        `modificado/${baseName}`,
        original,
        item.content,
        '',
        ''
      );
      const patchHash = crypto
        .createHash('sha256')
        .update(JSON.stringify({ path: rel, action, content: item.content }))
        .digest('hex');
      staged.push({
        path: rel,
        action,
        reason: item.reason?.trim() || 'Cambio preparado por workflow',
        content: item.content,
        diff,
        patchHash,
      });
    }
    return staged;
  }

  private buildVerifiedArchitectureDoc(
    workspace: WorkspaceManager,
    effectiveRoot: string,
    objective: string
  ): string {
    const files = workspace.listFiles('', effectiveRoot, 120);
    const graph = buildDependencyGraph(workspace, effectiveRoot, 120);
    const totalEdges = Object.values(graph.nodes).reduce(
      (sum, node) => sum + node.imports.length,
      0
    );
    const topFiles = files
      .slice(0, 20)
      .map((f) => `- \`${f.path}\` (${f.size} bytes)`)
      .join('\n');
    return [
      `# Documentación Técnica Verificada`,
      ``,
      `- **Proyecto**: \`${path.basename(effectiveRoot)}\``,
      `- **Objetivo**: ${objective}`,
      `- **Fecha de generación**: ${new Date().toISOString()}`,
      `- **Archivos indexados**: ${files.length}`,
      `- **Nodos en grafo de dependencias**: ${Object.keys(graph.nodes).length} (${totalEdges} enlaces)`,
      ``,
      `## Inventario principal`,
      topFiles || '- Sin archivos indexados.',
      ``,
    ].join('\n');
  }

  private rollbackSnapshots(
    workspace: WorkspaceManager,
    effectiveRoot: string,
    snapshots: RollbackSnapshot[],
    workflowName: string
  ): string[] {
    const notes: string[] = [];
    for (const snap of snapshots) {
      try {
        const abs = workspace.safePath(snap.relPath, effectiveRoot, false);
        if (!snap.existed) {
          if (fs.existsSync(abs)) {
            workspace.deleteEntry(snap.relPath, true, effectiveRoot, {
              agentId: 'workflow-rollback',
              agentName: workflowName,
              summary: 'Rollback automático de archivo creado tras fallo/regresión',
            });
          }
          notes.push(`${snap.relPath}: eliminado tras regresión`);
        } else {
          const expectedSha = crypto
            .createHash('sha256')
            .update(snap.originalContent, 'utf-8')
            .digest('hex');
          workspace.saveFile(snap.relPath, snap.originalContent, true, effectiveRoot, {
            agentId: 'workflow-rollback',
            agentName: workflowName,
            summary: 'Rollback automático tras regresión en Quality Gate',
          });
          const actualSha = crypto
            .createHash('sha256')
            .update(fs.readFileSync(abs, 'utf-8'), 'utf-8')
            .digest('hex');
          notes.push(
            actualSha === expectedSha
              ? `${snap.relPath}: restaurado y verificado por SHA-256`
              : `${snap.relPath}: restaurado (discrepancia SHA-256)`
          );
        }
      } catch (err: unknown) {
        notes.push(
          `${snap.relPath}: error en rollback (${err instanceof Error ? err.message : String(err)})`
        );
      }
    }
    return notes;
  }

  async execute(options: {
    workflowId: WorkflowId;
    objective?: string;
    projectPath: string;
    workspace: WorkspaceManager;
    studioStore: StudioStore;
    skills: SkillRegistry;
    learning: ContinuousLearningEngine;
    evaluation: EvaluationEngine;
    providers?: ProviderRegistry;
    bus?: EngineeringMessageBus;
    runSubprocessChecks?: boolean;
    allowWorkspaceWrite?: boolean;
    approved?: boolean;
    useWorktree?: boolean;
    proposedChanges?: ProposedWorkflowFileChange[];
  }): Promise<WorkflowRunRecord> {
    const def = WORKFLOW_CATALOG.find((w) => w.id === options.workflowId);
    if (!def) {
      throw new Error(`Workflow desconocido: ${options.workflowId}`);
    }

    const allowWrite = Boolean(options.allowWorkspaceWrite);
    const approved = Boolean(options.approved);

    if (def.mutatesFiles && allowWrite && !approved) {
      throw new Error(
        `El workflow "${def.name}" requiere aprobación explícita (approvalToken) para modificar archivos.`
      );
    }

    const startedMs = Date.now();
    const runId = `wf-${crypto.randomUUID().slice(0, 8)}`;
    const steps: WorkflowStepExecution[] = def.steps.map((s) => ({
      stepId: s.id,
      title: s.title,
      phase: s.phase,
      status: 'pending',
      summary: s.description,
      evidence: [],
    }));

    const approvalState: WorkflowRunRecord['approvalState'] = !def.mutatesFiles
      ? 'not_required'
      : allowWrite && approved
        ? 'approved'
        : 'proposal_only';

    const run: WorkflowRunRecord = {
      id: runId,
      workflowId: def.id,
      workflowName: def.name,
      projectPath: options.projectPath,
      objective: options.objective?.trim() || def.description,
      status: 'running',
      currentPhase: def.phases[0] || ('PLAN' as EngineeringPhase),
      steps,
      logs: [`[${new Date().toISOString()}] Iniciando workflow "${def.name}" (modo=${approvalState})`],
      artifactSummary: '',
      artifacts: {},
      touchedFiles: [],
      preparedChanges: [],
      approvalState,
      startedAt: new Date().toISOString(),
    };

    this.runs.unshift(run);
    this.activeControls.set(runId, {
      paused: false,
      cancelled: false,
      resumeWaiters: [],
    });
    this.persist();

    let effectiveRoot = options.projectPath;
    let stagedProposals: ResolvedPreparedProposal[] = [];
    const rollbackSnapshots: RollbackSnapshot[] = [];
    let baselineErrors = 0;
    let mutationsApplied = false;

    const publishBus = (
      type: 'plan' | 'proposal' | 'result' | 'warning' | 'error' | 'checkpoint',
      phase: EngineeringPhase,
      summary: string,
      refs: string[] = []
    ) => {
      if (!options.bus) return;
      options.bus.publish({
        runId,
        round: 1,
        phase,
        fromAgentId: `workflow:${def.id}`,
        fromAgentName: def.name,
        fromRole: 'workflow',
        toAgentId: 'all',
        type,
        content: summary,
        summary: summary.slice(0, 260),
        references: refs.map((target) => ({ kind: 'file', target })),
        evidence: [summary],
      });
    };

    const prepareProposalsForWorkflow = async (
      isDiagnosisFix: boolean,
      isDocFallback: boolean
    ): Promise<{ items: ResolvedPreparedProposal[]; note?: string }> => {
      if (Array.isArray(options.proposedChanges) && options.proposedChanges.length > 0) {
        const items = this.stagePreparedProposals(
          options.workspace,
          effectiveRoot,
          options.proposedChanges
        );
        return { items };
      }

      if (options.providers && options.providers.availableProviders().length > 0) {
        try {
          options.workspace.authorizeProject(effectiveRoot);
          const agent = new CodingAgent(options.workspace, options.providers);
          const res = isDiagnosisFix
            ? await agent.diagnoseAndFix(
                `Objetivo: ${run.objective}`,
                run.objective
              )
            : await agent.proposeChanges(run.objective);
          const items = this.stagePreparedProposals(
            options.workspace,
            effectiveRoot,
            res.changes.map((c) => ({
              path: c.path,
              action: c.action,
              reason: c.reason,
              content: c.content,
            }))
          );
          return {
            items,
            note: res.summary || `Propuesta generada vía ${res.provider}/${res.model}.`,
          };
        } catch (err: unknown) {
          return {
            items: [],
            note: `No se pudieron generar cambios automáticos con IA (${err instanceof Error ? err.message : String(err)}).`,
          };
        }
      }

      if (isDocFallback) {
        const docContent = this.buildVerifiedArchitectureDoc(
          options.workspace,
          effectiveRoot,
          run.objective
        );
        const items = this.stagePreparedProposals(options.workspace, effectiveRoot, [
          {
            path: 'ARCHITECTURE_MINATO.md',
            action: 'create',
            reason: 'Documentación técnica verificada generada desde contexto e inventario real.',
            content: docContent,
          },
        ]);
        return { items };
      }

      return {
        items: [],
        note: 'Sin parches explícitos (proposedChanges) ni proveedor IA activo para generar modificaciones.',
      };
    };

    try {
      for (const step of run.steps) {
        const gate = await this.waitIfPaused(runId);
        if (gate === 'cancelled') {
          step.status = 'skipped';
          run.status = 'cancelled';
          run.finishedAt = new Date().toISOString();
          run.durationMs = Date.now() - startedMs;
          this.persist();
          return { ...run };
        }

        const stepT0 = Date.now();
        step.status = 'running';
        step.startedAt = new Date().toISOString();
        run.currentPhase = step.phase;
        run.logs.push(`[${step.phase}] Ejecutando: ${step.title}`);

        if (
          def.id === 'plan' ||
          def.id === 'research' ||
          (def.id === 'implementation' && step.stepId === 'context')
        ) {
          const ctx = this.contextEngine.buildProjectContext({
            workspace: options.workspace,
            studioStore: options.studioStore,
            projectPath: effectiveRoot,
            instruction: run.objective,
          });
          const selectedSkills = options.skills.selectSkillsForTask({
            instruction: run.objective,
          });
          run.artifacts.contextSnapshot = ctx.snapshot;
          run.artifacts.selectedSkills = selectedSkills.map((s) => ({
            id: s.id,
            name: s.name,
            category: s.category,
          }));
          step.summary = `Analizados ${ctx.snapshot.includedFiles.length} archivos prioritarios (~${ctx.snapshot.totalEstimatedTokens} tokens estimados), ${ctx.snapshot.dependencyEdgesUsed} enlaces de dependencias y ${selectedSkills.length} skills activas.`;
          step.evidence = ctx.snapshot.includedFiles.map((f) => `${f.path} (${f.reason})`);
          publishBus('plan', step.phase, step.summary, ctx.snapshot.includedFiles.map((f) => f.path));
        } else if (def.id === 'implementation' && step.stepId === 'isolation') {
          const gitInfo = await this.isolation.inspectGitAvailability(options.projectPath);
          run.artifacts.gitAvailability = gitInfo;
          if (options.useWorktree && gitInfo.available && allowWrite && approved) {
            const wt = await this.isolation.createIsolatedWorktree(options.projectPath, def.id);
            run.worktreeSession = wt;
            if (wt.mode === 'git_worktree' && wt.worktreePath) {
              effectiveRoot = wt.worktreePath;
            }
            step.summary = wt.note;
            step.evidence = [wt.mode, wt.branchName || 'none', wt.worktreePath || 'main'];
          } else {
            step.summary = gitInfo.reason;
            step.evidence = [gitInfo.mode, gitInfo.branch || 'no-git'];
          }
        } else if (
          (def.id === 'implementation' && step.stepId === 'prepare') ||
          (def.id === 'tdd' && step.stepId === 'check-tests') ||
          (def.id === 'build_fix' && step.stepId === 'diagnose-build') ||
          (def.id === 'refactor' && step.stepId === 'graph') ||
          (def.id === 'documentation' && step.stepId === 'doc-ctx')
        ) {
          const ctx = this.contextEngine.buildProjectContext({
            workspace: options.workspace,
            studioStore: options.studioStore,
            projectPath: effectiveRoot,
            instruction: run.objective,
          });
          run.artifacts.contextSnapshot = ctx.snapshot;
          const baseAudit = await runMultiLanguageAudit(options.workspace, effectiveRoot, 200);
          baselineErrors = baseAudit.totalErrors;
          run.artifacts.baselineDiagnostics = {
            checkedFiles: baseAudit.checkedFiles,
            totalErrors: baseAudit.totalErrors,
          };

          const prep = await prepareProposalsForWorkflow(
            def.id === 'build_fix',
            def.id === 'documentation'
          );
          stagedProposals = prep.items;
          run.preparedChanges = stagedProposals.map((p) => ({
            path: p.path,
            action: p.action,
            reason: p.reason,
            diff: p.diff,
            applied: false,
            patchHash: p.patchHash,
          }));

          step.summary =
            stagedProposals.length > 0
              ? `Preparados ${stagedProposals.length} cambio(s) verificables (errores base: ${baselineErrors}).`
              : `${prep.note || 'Contexto preparado sin parches pendientes'} (errores base: ${baselineErrors}).`;
          step.evidence =
            stagedProposals.length > 0
              ? stagedProposals.map((p) => `${p.action}:${p.path} (${p.patchHash.slice(0, 8)})`)
              : ctx.snapshot.includedFiles.slice(0, 6).map((f) => f.path);
          publishBus('proposal', step.phase, step.summary, stagedProposals.map((p) => p.path));
        } else if (
          (def.id === 'implementation' && step.stepId === 'implement') ||
          (def.id === 'tdd' && step.stepId === 'implement-tdd') ||
          (def.id === 'build_fix' && step.stepId === 'apply-fix') ||
          (def.id === 'refactor' && step.stepId === 'apply-refactor') ||
          (def.id === 'documentation' && step.stepId === 'doc-write')
        ) {
          if (allowWrite && approved && stagedProposals.length > 0) {
            const actor = {
              agentId: `workflow:${def.id}`,
              agentName: def.name,
              summary: run.objective,
            };
            for (const prop of stagedProposals) {
              const abs = options.workspace.safePath(prop.path, effectiveRoot, false);
              const existed = fs.existsSync(abs) && fs.statSync(abs).isFile();
              const originalContent = existed ? fs.readFileSync(abs, 'utf-8') : '';
              rollbackSnapshots.push({
                relPath: prop.path,
                existed,
                originalContent,
              });

              let backupPath: string | null = null;
              if (prop.action === 'create' && !existed) {
                options.workspace.createFile(
                  prop.path,
                  prop.content,
                  true,
                  effectiveRoot,
                  actor
                );
              } else {
                const saved = options.workspace.saveFile(
                  prop.path,
                  prop.content,
                  true,
                  effectiveRoot,
                  actor
                );
                backupPath = saved.backup;
              }

              mutationsApplied = true;
              if (!run.touchedFiles!.includes(prop.path)) {
                run.touchedFiles!.push(prop.path);
              }
              const targetPrepared = run.preparedChanges?.find((c) => c.path === prop.path);
              if (targetPrepared) {
                targetPrepared.applied = true;
                targetPrepared.backupPath = backupPath;
              }
            }

            step.summary = `Aplicados ${run.touchedFiles!.length} cambio(s) reales en ${effectiveRoot} con respaldo previo.`;
            step.evidence = [...run.touchedFiles!];
            publishBus('checkpoint', step.phase, step.summary, run.touchedFiles);
          } else if (stagedProposals.length > 0) {
            step.summary = `Modo propuesta: ${stagedProposals.length} cambio(s) preparados con diff y patchHash sin modificar archivos en disco.`;
            step.evidence = stagedProposals.map((p) => `proposal:${p.path}`);
          } else {
            step.summary = allowWrite
              ? 'Sin modificaciones pendientes para aplicar.'
              : 'Ejecución de solo análisis/propuesta sin modificaciones en disco.';
            step.evidence = ['no-mutations'];
          }
        } else if (def.id === 'implementation' && step.stepId === 'document') {
          const summaryLines = [
            `Workflow: ${def.name}`,
            `Proyecto: ${effectiveRoot}`,
            `Aprobación: ${approvalState}`,
            `Archivos modificados: ${run.touchedFiles!.length}`,
            `Calidad: ${run.qualityGateReportId || 'N/A'}`,
          ];
          if (mutationsApplied && run.touchedFiles!.length > 0) {
            const candidate = options.learning.recordCandidate({
              title: `Implementación verificada: ${run.objective.slice(0, 60)}`,
              pattern: `Cambios en ${run.touchedFiles!.join(', ')} verificados tras Quality Gates.`,
              trigger: run.objective.split(/\s+/).slice(0, 4).join(' '),
              context: `Proyecto: ${effectiveRoot}`,
              recommendedAction: `Reutilizar verificación con Quality Gates sobre cambios similares.`,
              evidence: [`workflow:${run.id}`, ...run.touchedFiles!.slice(0, 5)],
              confidence: 0.72,
              origin: 'workflow',
              projectPath: effectiveRoot,
            });
            run.artifacts.learningCandidate = candidate;
          }
          step.summary = summaryLines.join(' · ');
          step.evidence = [...(run.touchedFiles || []), run.qualityGateReportId || 'no-qg'];
        } else if (
          def.id === 'security_review' ||
          def.id === 'dependency_audit' ||
          def.id === 'harness_audit'
        ) {
          const audit = this.securityAudit.runAudit({
            workspace: options.workspace,
            projectPath: effectiveRoot,
            agents: options.studioStore.listAgents(),
          });
          run.artifacts.securityAudit = audit;
          if (def.id === 'harness_audit' && this.persistence) {
            run.artifacts.persistenceHealth = this.persistence.inspectHealth([
              'skills',
              'learnings',
              'evaluations',
              'workflows',
              'bus-messages',
              'quality-gates',
            ]);
          }
          step.summary = `Escaneados ${audit.scannedFiles} archivos · Riesgo ${audit.riskScore}/100 · Hallazgos: ${audit.findings.length}.`;
          step.evidence = audit.findings
            .slice(0, 6)
            .map((f) => `[${f.severity.toUpperCase()}] ${f.file}:${f.line} ${f.title}`);
        } else if (
          def.id === 'verify' ||
          def.id === 'code_review' ||
          (def.id === 'implementation' && step.stepId === 'gate') ||
          (def.id === 'tdd' && step.stepId === 'run-verify') ||
          (def.id === 'build_fix' && step.stepId === 'diag') ||
          (def.id === 'refactor' && step.stepId === 'verify-refactor')
        ) {
          const qg = await this.qualityGates.runAll({
            workspace: options.workspace,
            projectPath: effectiveRoot,
            agents: options.studioStore.listAgents(),
            runSubprocessChecks:
              options.runSubprocessChecks ?? (def.id === 'verify' || def.id === 'build_fix'),
          });
          run.artifacts.qualityGates = qg;
          run.qualityGateReportId = qg.id;

          if (mutationsApplied) {
            const afterAudit = await runMultiLanguageAudit(options.workspace, effectiveRoot, 200);
            const failedCriticalGate = Boolean(
              options.runSubprocessChecks &&
                qg.checks.some(
                  (c) =>
                    (c.key === 'unit_tests' ||
                      c.key === 'build' ||
                      c.key === 'typecheck' ||
                      c.key === 'lint') &&
                    c.status === 'FAIL'
                )
            );
            const regressionDetected =
              afterAudit.totalErrors > baselineErrors || failedCriticalGate;

            if (regressionDetected) {
              const rbNotes = this.rollbackSnapshots(
                options.workspace,
                effectiveRoot,
                rollbackSnapshots,
                def.name
              );
              run.preparedChanges?.forEach((c) => {
                c.applied = false;
              });
              run.touchedFiles = [];
              step.status = 'failed';
              step.finishedAt = new Date().toISOString();
              step.durationMs = Date.now() - stepT0;
              step.summary = `Regresión detectada (errores ${baselineErrors} → ${afterAudit.totalErrors}, gate=${qg.overallStatus}). Rollback automático ejecutado.`;
              step.evidence = rbNotes;

              run.status = 'failed';
              run.error = step.summary;
              run.artifactSummary = step.summary;
              run.finishedAt = new Date().toISOString();
              run.durationMs = Date.now() - startedMs;
              run.logs.push(`[${step.phase}] ROLLBACK: ${step.summary}`);
              publishBus('warning', step.phase, step.summary, rbNotes);
              this.persist();
              return { ...run };
            }
          }

          step.summary = `Quality Gates: ${qg.overallStatus} (PASS=${qg.passCount}, FAIL=${qg.failCount}, WARNING=${qg.warningCount}, SKIPPED=${qg.skippedCount}, N/A=${qg.notAvailableCount}).`;
          step.evidence = qg.checks.map((c) => `${c.label}: ${c.status}`);
          publishBus('result', step.phase, step.summary);
        } else if (def.id === 'checkpoint') {
          const createdBackups = this.persistence
            ? ['skills', 'learnings', 'evaluations', 'workflows', 'bus-messages', 'quality-gates']
                .map((s) => this.persistence!.createStoreBackup(s, 'workflow-checkpoint'))
                .filter(Boolean)
            : [];
          run.artifacts.backups = createdBackups;
          step.summary = `Respaldados ${createdBackups.length} almacenes versionados con SHA-256.`;
          step.evidence = createdBackups.map((b) => b!.id);
        } else if (def.id === 'learning') {
          const candidate = options.learning.recordCandidate({
            title: `Observación de workflow: ${run.objective.slice(0, 60)}`,
            pattern: run.objective,
            trigger: run.objective.split(/\s+/).slice(0, 4).join(' '),
            context: `Proyecto: ${effectiveRoot}`,
            recommendedAction: `Verificar con Quality Gates antes de promover cambios en ${effectiveRoot}.`,
            evidence: [`workflow:${run.id}`],
            confidence: 0.65,
            origin: 'workflow',
            projectPath: effectiveRoot,
          });
          run.artifacts.learningCandidate = candidate;
          step.summary = `Registrado candidato "${candidate.title}" (estado: ${candidate.state}, sin auto-promoción).`;
          step.evidence = [candidate.id];
        } else if (def.id === 'evaluation') {
          const evalRuns = options.evaluation.runBuiltinSuite();
          run.artifacts.evaluations = evalRuns;
          step.summary = `Ejecutados ${evalRuns.length} benchmark(s) deterministas.`;
          step.evidence = evalRuns.map(
            (e) => `${e.benchmarkName}: ${e.passed ? 'PASS' : 'FAIL'} (${e.overallScore})`
          );
        }

        step.status = 'completed';
        step.finishedAt = new Date().toISOString();
        step.durationMs = Date.now() - stepT0;
        run.logs.push(`[${step.phase}] Completado: ${step.summary}`);
      }

      run.status = 'completed';
      run.finishedAt = new Date().toISOString();
      run.durationMs = Date.now() - startedMs;
      run.artifactSummary =
        run.touchedFiles && run.touchedFiles.length > 0
          ? `${def.name}: ${run.touchedFiles.length} archivo(s) modificado(s) (${run.touchedFiles.join(', ')}).`
          : run.preparedChanges && run.preparedChanges.length > 0
            ? `${def.name}: ${run.preparedChanges.length} cambio(s) propuestos (${approvalState}).`
            : run.steps.map((s) => s.summary).slice(-1)[0] || 'Completado';
      run.logs.push(`Workflow finalizado en ${run.durationMs} ms.`);
      this.persist();
      return { ...run };
    } catch (err: unknown) {
      if (rollbackSnapshots.length > 0 && mutationsApplied) {
        this.rollbackSnapshots(options.workspace, effectiveRoot, rollbackSnapshots, def.name);
        run.touchedFiles = [];
      }
      run.status = 'failed';
      run.error = err instanceof Error ? err.message : String(err);
      run.artifactSummary = `Error en workflow: ${run.error}`;
      run.finishedAt = new Date().toISOString();
      run.durationMs = Date.now() - startedMs;
      run.logs.push(`ERROR: ${run.error}`);
      this.persist();
      return { ...run };
    } finally {
      this.activeControls.delete(runId);
    }
  }
}
