import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { redactSecrets } from '../cryptoVault.ts';
import type { MinatoEngineeringCore } from '../engineering/core.ts';
import { ALL_SKILL_CATEGORIES } from '../engineering/skills/registry.ts';
import type { WorkflowId } from '../engineering/types.ts';
import { WORKFLOW_CATALOG } from '../engineering/workflows/engine.ts';
import type { ExecutionHistoryStore } from '../executionHistory.ts';
import type { IntelligenceLogCenter } from '../intelligenceLogs.ts';
import type { GlobalOrchestrator } from '../orchestrator.ts';
import type { ProviderRegistry } from '../providers.ts';
import { hashPayload, resolveOwnerUid, verifyApprovalToken } from '../security.ts';
import type { StudioStore } from '../studioStore.ts';
import type { UsageTracker } from '../usageTracker.ts';
import { parseWithSchema } from '../validation.ts';
import type { WorkspaceManager } from '../workspace.ts';

const workflowRunSchema = z.object({
  workflowId: z.enum([
    'plan',
    'research',
    'tdd',
    'implementation',
    'code_review',
    'security_review',
    'build_fix',
    'verify',
    'refactor',
    'documentation',
    'checkpoint',
    'learning',
    'evaluation',
    'dependency_audit',
    'harness_audit',
  ]),
  objective: z.string().max(4000).optional(),
  projectPath: z.string().max(500).optional(),
  runSubprocessChecks: z.boolean().optional(),
  allowWorkspaceWrite: z.boolean().optional(),
  approvalToken: z.string().min(10).optional(),
  useWorktree: z.boolean().optional(),
  proposedChanges: z
    .array(
      z.object({
        path: z.string().trim().min(1).max(400),
        action: z.enum(['modify', 'create']).default('modify'),
        reason: z.string().max(400).optional(),
        content: z.string().max(1_000_000),
      })
    )
    .max(30)
    .optional(),
});

const skillUpsertSchema = z.object({
  id: z.string().max(100).optional(),
  name: z.string().trim().min(2).max(120),
  category: z.enum(ALL_SKILL_CATEGORIES as [typeof ALL_SKILL_CATEGORIES[number], ...typeof ALL_SKILL_CATEGORIES]),
  version: z.string().regex(/^\d+\.\d+\.\d+$/).default('1.0.0'),
  description: z.string().trim().min(2).max(400),
  instructions: z.string().trim().min(10).max(8000),
  triggers: z.array(z.string().trim().min(1).max(60)).min(1).max(20),
  dependencies: z.array(z.string().max(100)).max(15).default([]),
  recommendedTools: z
    .array(
      z.enum([
        'workspace_read',
        'diff_propose',
        'doc_search',
        'image_gen',
        'memory_rw',
        'code_diagnostics',
      ])
    )
    .max(6)
    .default(['workspace_read']),
  languages: z.array(z.string().max(40)).max(15).default(['TypeScript']),
  restrictions: z.array(z.string().max(240)).max(15).default([]),
  examples: z.array(z.string().max(400)).max(10).default([]),
  status: z.enum(['active', 'inactive', 'deprecated']).default('active'),
});

const learningRecordSchema = z.object({
  title: z.string().trim().min(2).max(140),
  pattern: z.string().trim().min(5).max(1000),
  trigger: z.string().trim().min(2).max(200),
  context: z.string().trim().min(2).max(500),
  recommendedAction: z.string().trim().min(5).max(800),
  evidence: z.array(z.string().trim().min(1).max(300)).min(1).max(12),
  confidence: z.coerce.number().min(0).max(1).default(0.65),
  projectPath: z.string().max(500).optional(),
});

export function createEngineeringRouter(params: {
  core: MinatoEngineeringCore;
  studioStore: StudioStore;
  workspace: WorkspaceManager;
  usageTracker: UsageTracker;
  orchestrator: GlobalOrchestrator;
  providers?: ProviderRegistry;
  logs?: IntelligenceLogCenter;
  executionHistory?: ExecutionHistoryStore;
}): Router {
  const router = Router();
  const {
    core,
    studioStore,
    workspace,
    usageTracker,
    orchestrator,
    providers,
    logs,
    executionHistory,
  } = params;

  /**
   * Derives owner identity strictly from the verified server session.
   * Never trusts ownerUid supplied via req.body, req.query, or client headers.
   */
  const resolveStrictEngineeringOwnerUid = (req: import('express').Request): string | null => {
    const session = (req as { minatoSession?: { uid?: string; role?: string } }).minatoSession;
    if (!session) return null;
    if (typeof session.uid === 'string' && session.uid.trim()) {
      const cleaned = session.uid.trim().replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 128);
      return cleaned || null;
    }
    return 'local';
  };

  router.get('/overview', (req, res) => {
    try {
      const ownerUid = resolveStrictEngineeringOwnerUid(req);
      if (!ownerUid) {
        res.status(401).json({ error: 'Sesión autenticada requerida.' });
        return;
      }
      const overview = core.buildDashboardOverview({
        studioStore,
        usageTracker,
        workspace,
        providers,
        logs,
        activeRunIds: orchestrator.listActiveRunIds(ownerUid),
        pausedRunIds: orchestrator.listPausedRunIds(ownerUid),
        ownerUid,
      });
      res.json({ overview });
    } catch (err: unknown) {
      res.status(500).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  // --- Workflows (15 specialized engineering flows) ---
  router.get('/workflows', (_req, res) => {
    res.json({
      workflows: core.workflows.listDefinitions(),
      runs: core.workflows.listRuns(40),
    });
  });

  router.post('/workflows/run', async (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const execId = `exec-wf-${crypto.randomUUID()}`;
    const startedAt = Date.now();
    try {
      const parsed = parseWithSchema(workflowRunSchema, req.body || {});
      const projectPath =
        parsed.projectPath?.trim() || workspace.getActivePath(ownerUid) || process.cwd();
      const validatedRoot = parsed.projectPath?.trim()
        ? workspace.authorizeProject(projectPath, ownerUid)
        : workspace.getActivePath(ownerUid) || projectPath;

      const def = WORKFLOW_CATALOG.find((w) => w.id === parsed.workflowId);
      const wantsWrite = Boolean(parsed.allowWorkspaceWrite && def?.mutatesFiles);

      if (wantsWrite) {
        const expectedDigest = hashPayload({
          workflowId: parsed.workflowId,
          projectPath: validatedRoot,
          objective: parsed.objective || '',
        });
        if (
          !parsed.approvalToken ||
          !verifyApprovalToken(
            parsed.approvalToken,
            'engineering_workflow_exec',
            expectedDigest
          )
        ) {
          executionHistory?.record({
            id: execId,
            ownerUid,
            source: 'workflow',
            agentId: `workflow:${parsed.workflowId}`,
            agentName: `Workflow · ${def?.name || parsed.workflowId}`,
            operation: `workflow_${parsed.workflowId}`,
            stage: 'approval_gate',
            projectPath: validatedRoot,
            componentOrFile: validatedRoot,
            providerName: 'engineering-core',
            modelId: parsed.workflowId,
            status: 'blocked',
            durationMs: Date.now() - startedAt,
            originalError: 'Falta approvalToken válido para modificar archivos en el workflow.',
            finalError: 'Falta approvalToken válido para modificar archivos en el workflow.',
          });
          res.status(403).json({
            error:
              'Se requiere approvalToken válido (engineering_workflow_exec) para que el workflow modifique archivos.',
          });
          return;
        }
      }

      executionHistory?.record({
        id: execId,
        ownerUid,
        source: 'workflow',
        agentId: `workflow:${parsed.workflowId}`,
        agentName: `Workflow · ${def?.name || parsed.workflowId}`,
        operation: `workflow_${parsed.workflowId}`,
        stage: 'running',
        projectPath: validatedRoot,
        componentOrFile: validatedRoot,
        providerName: 'engineering-core',
        modelId: parsed.workflowId,
        status: 'running',
        durationMs: 0,
      });

      const run = await core.workflows.execute({
        workflowId: parsed.workflowId as WorkflowId,
        objective: parsed.objective,
        projectPath: validatedRoot,
        workspace,
        studioStore,
        skills: core.skills,
        learning: core.learning,
        evaluation: core.evaluation,
        providers,
        bus: core.bus,
        runSubprocessChecks: parsed.runSubprocessChecks ?? false,
        allowWorkspaceWrite: wantsWrite,
        approved: wantsWrite,
        useWorktree: Boolean(parsed.useWorktree),
        proposedChanges: parsed.proposedChanges,
      });
      executionHistory?.record({
        id: execId,
        ownerUid,
        source: 'workflow',
        runId: run.id,
        agentId: `workflow:${run.workflowId}`,
        agentName: `Workflow · ${run.workflowName}`,
        operation: `workflow_${run.workflowId}`,
        stage: run.currentPhase,
        projectPath: run.projectPath,
        componentOrFile: run.touchedFiles?.[0] || run.projectPath,
        providerName: 'engineering-core',
        modelId: run.workflowId,
        status:
          run.status === 'failed'
            ? 'failed'
            : run.status === 'cancelled'
              ? 'cancelled'
              : 'completed',
        durationMs: run.durationMs ?? Date.now() - startedAt,
        originalError: run.error,
        finalError: run.error,
      });
      res.json({ ok: true, run });
    } catch (err: unknown) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      executionHistory?.record({
        id: execId,
        ownerUid,
        source: 'workflow',
        agentName: 'Engineering Workflow',
        operation: 'workflow_run',
        stage: 'failed',
        projectPath: workspace.getActivePath(ownerUid) || undefined,
        providerName: 'engineering-core',
        modelId: 'workflow',
        status: 'failed',
        durationMs: Date.now() - startedAt,
        originalError: msg,
        finalError: msg,
      });
      res.status(400).json({ error: msg });
    }
  });

  router.post('/workflows/runs/:runId/pause', (req, res) => {
    const run = core.workflows.pauseRun(req.params.runId);
    if (!run) {
      res.status(404).json({ error: 'Ejecución de workflow activa no encontrada.' });
      return;
    }
    res.json({ ok: true, run });
  });

  router.post('/workflows/runs/:runId/resume', (req, res) => {
    const run = core.workflows.resumeRun(req.params.runId);
    if (!run) {
      res.status(404).json({ error: 'Ejecución pausada de workflow no encontrada.' });
      return;
    }
    res.json({ ok: true, run });
  });

  router.post('/workflows/runs/:runId/cancel', (req, res) => {
    const run = core.workflows.cancelRun(req.params.runId);
    if (!run) {
      res.status(404).json({ error: 'Ejecución de workflow no encontrada.' });
      return;
    }
    res.json({ ok: true, run });
  });

  // --- Skills ---
  router.get('/skills', (_req, res) => {
    res.json({
      categories: ALL_SKILL_CATEGORIES,
      skills: core.skills.list(),
    });
  });

  router.post('/skills', (req, res) => {
    try {
      const parsed = parseWithSchema(skillUpsertSchema, req.body || {});
      const skill = core.skills.upsert(parsed);
      res.json({ ok: true, skill, skills: core.skills.list() });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.post('/skills/:id/status', (req, res) => {
    const status = String((req.body as { status?: unknown })?.status || '');
    if (status !== 'active' && status !== 'inactive' && status !== 'deprecated') {
      res.status(400).json({ error: 'Estado de skill inválido.' });
      return;
    }
    const updated = core.skills.setStatus(req.params.id, status);
    if (!updated) {
      res.status(404).json({ error: 'Skill no encontrada.' });
      return;
    }
    res.json({ ok: true, skill: updated, skills: core.skills.list() });
  });

  router.post('/skills/:id/test', (req, res) => {
    const result = core.skills.runSelfTest(req.params.id);
    if (!result) {
      res.status(404).json({ error: 'Skill no encontrada.' });
      return;
    }
    res.json({ ok: true, result, skill: core.skills.get(req.params.id) });
  });

  router.get('/skills/export', (_req, res) => {
    res.json(core.skills.exportJson());
  });

  router.post('/skills/import', (req, res) => {
    const body = (req.body || {}) as { skills?: unknown };
    if (!Array.isArray(body.skills)) {
      res.status(400).json({ error: 'Se espera un arreglo { skills: [...] }.' });
      return;
    }
    const summary = core.skills.importJson(body.skills as never);
    res.json({ ok: true, ...summary, skills: core.skills.list() });
  });

  // --- Continuous Learning ---
  router.get('/learnings', (_req, res) => {
    res.json({ learnings: core.learning.list() });
  });

  router.post('/learnings/record', (req, res) => {
    try {
      const parsed = parseWithSchema(learningRecordSchema, req.body || {});
      const entry = core.learning.recordCandidate({
        ...parsed,
        origin: 'manual',
      });
      res.json({ ok: true, entry, learnings: core.learning.list() });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.post('/learnings/:id/evaluate', (req, res) => {
    try {
      const result = core.learning.evaluateCandidate(req.params.id);
      res.json({ ok: true, ...result, learnings: core.learning.list() });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.post('/learnings/:id/approve', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const scopeRaw = String((req.body as { scope?: unknown })?.scope || 'project');
      const scope = scopeRaw === 'global' ? 'global' : 'project';
      const entry = core.learning.approveAndPromote(req.params.id, {
        studioStore,
        scope,
        ownerUid,
      });
      res.json({ ok: true, entry, learnings: core.learning.list() });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.post('/learnings/:id/reject', (req, res) => {
    try {
      const reason = String((req.body as { reason?: unknown })?.reason || 'Rechazado por operador');
      const entry = core.learning.reject(req.params.id, reason);
      res.json({ ok: true, entry, learnings: core.learning.list() });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.post('/learnings/:id/revert', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const entry = core.learning.revert(req.params.id, studioStore, ownerUid);
      res.json({ ok: true, entry, learnings: core.learning.list() });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  // --- Evaluation & Benchmarks ---
  router.get('/evaluations', (_req, res) => {
    res.json({
      benchmarks: core.evaluation.listBenchmarks(),
      runs: core.evaluation.listRuns(60),
      comparison: core.evaluation.compareSubjects(),
    });
  });

  router.post('/evaluations/run-suite', (_req, res) => {
    const executed = core.evaluation.runBuiltinSuite();
    res.json({
      ok: true,
      executed,
      runs: core.evaluation.listRuns(60),
      comparison: core.evaluation.compareSubjects(),
    });
  });

  // --- Quality Gates & Security Audit ---
  router.get('/quality-gates', (_req, res) => {
    res.json({ reports: core.qualityGates.listReports(30) });
  });

  router.post('/quality-gates', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const body = (req.body || {}) as {
        projectPath?: string;
        runSubprocessChecks?: boolean;
      };
      const targetPath = body.projectPath?.trim()
        ? workspace.authorizeProject(body.projectPath.trim(), ownerUid)
        : workspace.getActivePath(ownerUid);
      if (!targetPath) {
        res.status(400).json({ error: 'No hay ningún proyecto activo para ejecutar Quality Gates.' });
        return;
      }
      const report = await core.qualityGates.runAll({
        workspace,
        projectPath: targetPath,
        agents: studioStore.listAgents(ownerUid),
        runSubprocessChecks: Boolean(body.runSubprocessChecks),
      });
      res.json({ ok: true, report });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.post('/security-audit', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const body = (req.body || {}) as { projectPath?: string };
      const targetPath = body.projectPath?.trim()
        ? workspace.authorizeProject(body.projectPath.trim(), ownerUid)
        : workspace.getActivePath(ownerUid);
      if (!targetPath) {
        res.status(400).json({ error: 'No hay ningún proyecto activo para auditar seguridad.' });
        return;
      }
      const report = core.securityAudit.runAudit({
        workspace,
        projectPath: targetPath,
        agents: studioStore.listAgents(ownerUid),
      });
      res.json({ ok: true, report });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  // --- Git Worktree Isolation ---
  router.get('/worktrees', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const rawPath = String(req.query.projectPath || '').trim();
      const targetPath = rawPath
        ? workspace.authorizeProject(rawPath, ownerUid)
        : workspace.getActivePath(ownerUid);
      if (!targetPath) {
        res.json({
          availability: {
            available: false,
            mode: 'unavailable_no_git',
            reason: 'No hay proyecto activo seleccionado.',
          },
          worktrees: [],
        });
        return;
      }
      const data = await core.isolation.listWorktrees(targetPath);
      res.json(data);
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.post('/worktrees/create', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const body = (req.body || {}) as {
        projectPath?: string;
        taskLabel?: string;
      };
      const targetPath = body.projectPath?.trim()
        ? workspace.authorizeProject(body.projectPath.trim(), ownerUid)
        : workspace.getActivePath(ownerUid);
      if (!targetPath) {
        res.status(400).json({ error: 'No hay proyecto activo.' });
        return;
      }
      const session = await core.isolation.createIsolatedWorktree(
        targetPath,
        body.taskLabel || 'task'
      );
      res.json({ ok: session.mode === 'git_worktree', session });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.post('/worktrees/diff', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const body = (req.body || {}) as {
        projectPath?: string;
        worktreePath?: string;
      };
      if (!body.worktreePath?.trim()) {
        res.status(400).json({ error: 'worktreePath es obligatorio.' });
        return;
      }
      const targetPath = body.projectPath?.trim()
        ? workspace.authorizeProject(body.projectPath.trim(), ownerUid)
        : workspace.getActivePath(ownerUid);
      if (!targetPath) {
        res.status(400).json({ error: 'No hay proyecto activo.' });
        return;
      }
      const diffRes = await core.isolation.diffWorktree(targetPath, body.worktreePath);
      res.json({ ok: true, ...diffRes });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.post('/worktrees/merge', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const body = (req.body || {}) as {
        projectPath?: string;
        worktreePath?: string;
        commitMessage?: string;
        approvalToken?: string;
      };
      if (!body.worktreePath?.trim()) {
        res.status(400).json({ error: 'worktreePath es obligatorio.' });
        return;
      }
      const targetPath = body.projectPath?.trim()
        ? workspace.authorizeProject(body.projectPath.trim(), ownerUid)
        : workspace.getActivePath(ownerUid);
      if (!targetPath) {
        res.status(400).json({ error: 'No hay proyecto activo.' });
        return;
      }
      if (
        !body.approvalToken ||
        !verifyApprovalToken(
          body.approvalToken,
          'engineering_worktree_merge',
          hashPayload({ projectPath: targetPath, worktreePath: body.worktreePath })
        )
      ) {
        res.status(403).json({
          error: 'Se requiere aprobación explícita válida (engineering_worktree_merge) para fusionar un worktree.',
        });
        return;
      }
      const result = await core.isolation.mergeWorktree(
        targetPath,
        body.worktreePath,
        true,
        body.commitMessage?.trim() || 'Minato isolated worktree merge'
      );
      res.json({ ok: result.merged, ...result });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.post('/worktrees/cleanup', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const body = (req.body || {}) as {
        projectPath?: string;
        worktreePath?: string;
      };
      if (!body.worktreePath?.trim()) {
        res.status(400).json({ error: 'worktreePath es obligatorio.' });
        return;
      }
      const targetPath = body.projectPath?.trim()
        ? workspace.authorizeProject(body.projectPath.trim(), ownerUid)
        : workspace.getActivePath(ownerUid);
      if (!targetPath) {
        res.status(400).json({ error: 'No hay proyecto activo.' });
        return;
      }
      const result = await core.isolation.cleanupWorktree(targetPath, body.worktreePath);
      res.json(result);
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  // --- Versioned Persistence & Rollbacks ---
  router.get('/persistence/health', (_req, res) => {
    res.json({
      health: core.persistence.inspectHealth([
        'skills',
        'learnings',
        'evaluations',
        'workflows',
        'bus-messages',
        'quality-gates',
        'extensions',
      ]),
    });
  });

  router.post('/persistence/backup', (req, res) => {
    const storeName = String((req.body as { storeName?: unknown })?.storeName || 'skills').trim();
    const backup = core.persistence.createStoreBackup(storeName, 'manual-checkpoint');
    res.json({
      ok: Boolean(backup),
      backup,
      health: core.persistence.inspectHealth([
        'skills',
        'learnings',
        'evaluations',
        'workflows',
        'bus-messages',
        'quality-gates',
        'extensions',
      ]),
    });
  });

  router.post('/persistence/rollback', (req, res) => {
    try {
      const body = (req.body || {}) as { backupId?: string; approvalToken?: string };
      const backupId = String(body.backupId || '').trim();
      if (!backupId) {
        res.status(400).json({ error: 'backupId es obligatorio.' });
        return;
      }
      if (
        !body.approvalToken ||
        !verifyApprovalToken(
          body.approvalToken,
          'engineering_migration',
          hashPayload({ backupId })
        )
      ) {
        res.status(403).json({
          error: 'Se requiere aprobación explícita válida para restaurar un respaldo versionado.',
        });
        return;
      }
      const result = core.persistence.rollbackFromBackup(backupId);
      res.json({ ...result });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  // --- Structured Bus Inspector ---
  router.get('/bus', (req, res) => {
    const ownerUid = resolveStrictEngineeringOwnerUid(req);
    if (!ownerUid) {
      res.status(401).json({ error: 'Sesión autenticada requerida.' });
      return;
    }
    const runId = String(req.query.runId || '').trim();
    const rawLimit = Number(req.query.limit ?? 80);
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(200, Math.floor(rawLimit)))
      : 80;
    const messages = runId
      ? core.bus.listForRun(runId, ownerUid)
      : core.bus.listRecent(limit, ownerUid);
    res.json({ messages });
  });

  // --- Extensible Tool Capabilities & Preflight Checks ---
  router.get('/capabilities', (_req, res) => {
    res.json({ capabilities: core.capabilities.list() });
  });

  router.post('/capabilities/resolve', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const body = (req.body || {}) as { gap?: string; projectPath?: string };
      const gap = String(body.gap || '').trim();
      if (!gap) {
        res.status(400).json({ error: 'Se requiere describir la capacidad faltante (gap).' });
        return;
      }
      const targetPath = body.projectPath?.trim()
        ? workspace.authorizeProject(body.projectPath.trim(), ownerUid)
        : workspace.getActivePath(ownerUid) || process.cwd();
      const plan = core.capabilities.resolveMissingCapability(gap, targetPath);
      res.json({ ok: true, plan, capabilities: core.capabilities.list() });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.post('/capabilities/:id/self-test', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const body = (req.body || {}) as { projectPath?: string };
      const targetPath = body.projectPath?.trim()
        ? workspace.authorizeProject(body.projectPath.trim(), ownerUid)
        : workspace.getActivePath(ownerUid) || process.cwd();
      const result = core.capabilities.runSelfTest(req.params.id, targetPath);
      res.json({ ...result, capabilities: core.capabilities.list() });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.post('/preflight', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const body = (req.body || {}) as {
        projectPath?: string;
        expectedPackages?: string[];
      };
      const targetPath = body.projectPath?.trim()
        ? workspace.authorizeProject(body.projectPath.trim(), ownerUid)
        : workspace.getActivePath(ownerUid) || process.cwd();
      const { inspectProjectDependencies } = await import('../capabilities/dependencyInspector.ts');
      const { validateThreeJsProjectStatic } = await import('../capabilities/toolRegistry.ts');
      const deps = inspectProjectDependencies(
        targetPath,
        Array.isArray(body.expectedPackages) ? body.expectedPackages : []
      );
      const webgl = validateThreeJsProjectStatic(targetPath);
      res.json({ ok: !deps.requiresInstallApproval && webgl.ok, dependencies: deps, webgl });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  // --- Formal Extension & Plugin Architecture ---
  router.get('/extensions', (_req, res) => {
    res.json({
      extensions: core.extensions.list(),
    });
  });

  router.post('/extensions', (req, res) => {
    try {
      const body = (req.body || {}) as { manifest?: unknown };
      const raw = body.manifest !== undefined ? body.manifest : body;
      const extension = core.extensions.register(raw);
      res.json({
        ok: true,
        extension,
        extensions: core.extensions.list(),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.post('/extensions/:id/toggle', (req, res) => {
    try {
      const enabled = Boolean((req.body as { enabled?: unknown })?.enabled);
      const updated = core.extensions.setEnabled(req.params.id, enabled);
      if (!updated) {
        res.status(404).json({ error: 'Extensión no encontrada.' });
        return;
      }
      res.json({
        ok: true,
        extension: updated,
        extensions: core.extensions.list(),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.delete('/extensions/:id', (req, res) => {
    try {
      const removed = core.extensions.remove(req.params.id);
      if (!removed) {
        res.status(404).json({ error: 'Extensión no encontrada.' });
        return;
      }
      res.json({
        ok: true,
        extensions: core.extensions.list(),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  return router;
}


