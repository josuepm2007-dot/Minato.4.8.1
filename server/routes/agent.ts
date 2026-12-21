import crypto from 'node:crypto';
import { Router } from 'express';
import {
  AgentTools,
  CodingAgent,
  detectDockerSandboxAvailable,
  getCommandAuditLog,
} from '../agent.ts';
import { redactSecrets } from '../cryptoVault.ts';
import type { ExecutionHistoryStore } from '../executionHistory.ts';
import type { ProviderRegistry } from '../providers.ts';
import type { StudioStore } from '../studioStore.ts';
import {
  hashPayload,
  issueApprovalToken,
  resolveOwnerUid,
  verifyApprovalToken,
} from '../security.ts';
import { classifyAiError } from '../usageTracker.ts';
import {
  agentApplyAllSchema,
  agentApplySchema,
  agentAutonomousSchema,
  agentCommandSchema,
  agentDiagnoseSchema,
  agentPreviewSchema,
  agentTaskSchema,
  agentTestsSchema,
  parseWithSchema,
} from '../validation.ts';
import type { WorkspaceManager } from '../workspace.ts';
import { applyClientProviderConfig } from './providers.ts';

export function createAgentRouter(
  workspace: WorkspaceManager,
  providers: ProviderRegistry,
  studioStore?: StudioStore,
  executionHistory?: ExecutionHistoryStore
): Router {
  const router = Router();

  /**
   * Derives audit owner strictly from the authenticated server session.
   * Never trusts ownerUid supplied via req.body, req.query, or client headers.
   */
  const resolveStrictAuditOwnerUid = (req: import('express').Request): string | null => {
    const session = (req as { minatoSession?: { uid?: string; role?: string } }).minatoSession;
    if (!session) return null;
    if (typeof session.uid === 'string' && session.uid.trim()) {
      const cleaned = session.uid.trim().replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 128);
      return cleaned || null;
    }
    return 'local';
  };

  const resolveAskOpts = (
    parsed: {
      modelOverride?: string;
      allowPaid?: boolean;
    },
    ownerUid: string
  ) => ({
    modelOverride: parsed.modelOverride,
    freeModeOnly: studioStore?.getSettings(ownerUid).freeModeOnly ?? true,
    allowPaid: parsed.allowPaid,
    ownerUid,
  });

  router.post('/analyze', async (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const execId = `exec-agent-${crypto.randomUUID()}`;
    const startedAt = Date.now();
    const projectPath = workspace.getActivePath(ownerUid) || undefined;
    try {
      const parsed = parseWithSchema(agentTaskSchema, req.body || {});
      applyClientProviderConfig(providers, parsed.providerConfig, ownerUid);
      executionHistory?.record({
        id: execId,
        ownerUid,
        source: 'agent',
        agentId: 'coding-agent',
        agentName: 'Agente IA',
        operation: 'agent_analyze',
        stage: 'analyzing',
        projectPath,
        componentOrFile: projectPath || 'workspace',
        providerName: parsed.provider || 'auto',
        modelId: parsed.modelOverride || 'auto',
        status: 'analyzing',
        durationMs: 0,
      });
      const agent = new CodingAgent(workspace, providers, ownerUid);
      const result = await agent.analyze(
        parsed.task,
        parsed.provider,
        resolveAskOpts(parsed, ownerUid)
      );
      executionHistory?.record({
        id: execId,
        ownerUid,
        source: 'agent',
        agentId: 'coding-agent',
        agentName: 'Agente IA',
        operation: 'agent_analyze',
        stage: 'completed',
        projectPath,
        componentOrFile: projectPath || 'workspace',
        providerName: result.provider || parsed.provider || 'auto',
        modelId: result.model || parsed.modelOverride || 'auto',
        status: 'completed',
        durationMs: Date.now() - startedAt,
      });
      res.json(result);
    } catch (err: unknown) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      executionHistory?.record({
        id: execId,
        ownerUid,
        source: 'agent',
        agentId: 'coding-agent',
        agentName: 'Agente IA',
        operation: 'agent_analyze',
        stage: 'analyzing',
        projectPath,
        componentOrFile: projectPath || 'workspace',
        providerName: 'auto',
        modelId: 'auto',
        status: 'failed',
        durationMs: Date.now() - startedAt,
        originalError: msg,
        originalErrorCategory: classifyAiError(msg),
        finalError: msg,
      });
      res.status(400).json({ error: msg });
    }
  });

  router.post('/propose', async (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const execId = `exec-agent-${crypto.randomUUID()}`;
    const startedAt = Date.now();
    const projectPath = workspace.getActivePath(ownerUid) || undefined;
    try {
      const parsed = parseWithSchema(agentTaskSchema, req.body || {});
      applyClientProviderConfig(providers, parsed.providerConfig, ownerUid);
      executionHistory?.record({
        id: execId,
        ownerUid,
        source: 'agent',
        agentId: 'coding-agent',
        agentName: 'Agente IA',
        operation: 'agent_propose',
        stage: 'proposing_changes',
        projectPath,
        componentOrFile: projectPath || 'workspace',
        providerName: parsed.provider || 'auto',
        modelId: parsed.modelOverride || 'auto',
        status: 'running',
        durationMs: 0,
      });
      const agent = new CodingAgent(workspace, providers, ownerUid);
      const result = await agent.proposeChanges(
        parsed.task,
        parsed.provider,
        resolveAskOpts(parsed, ownerUid)
      );
      const normalized = result.changes.map((c) => ({
        path: c.path,
        action: c.action,
        content: c.content,
      }));
      const proposalToken =
        normalized.length > 0
          ? issueApprovalToken('agent_propose_batch', hashPayload(normalized))
          : '';
      executionHistory?.record({
        id: execId,
        ownerUid,
        source: 'agent',
        agentId: 'coding-agent',
        agentName: 'Agente IA',
        operation: 'agent_propose',
        stage: 'completed',
        projectPath,
        componentOrFile: normalized[0]?.path || projectPath || 'workspace',
        providerName: result.provider || parsed.provider || 'auto',
        modelId: result.model || parsed.modelOverride || 'auto',
        status: 'completed',
        durationMs: Date.now() - startedAt,
      });
      res.json({ ...result, proposalToken });
    } catch (err: unknown) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      executionHistory?.record({
        id: execId,
        ownerUid,
        source: 'agent',
        agentId: 'coding-agent',
        agentName: 'Agente IA',
        operation: 'agent_propose',
        stage: 'proposing_changes',
        projectPath,
        componentOrFile: projectPath || 'workspace',
        providerName: 'auto',
        modelId: 'auto',
        status: 'failed',
        durationMs: Date.now() - startedAt,
        originalError: msg,
        originalErrorCategory: classifyAiError(msg),
        finalError: msg,
      });
      res.status(400).json({ error: msg });
    }
  });

  router.post('/diagnose', async (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const execId = `exec-agent-${crypto.randomUUID()}`;
    const startedAt = Date.now();
    const projectPath = workspace.getActivePath(ownerUid) || undefined;
    try {
      const parsed = parseWithSchema(agentDiagnoseSchema, req.body || {});
      applyClientProviderConfig(providers, parsed.providerConfig, ownerUid);
      executionHistory?.record({
        id: execId,
        ownerUid,
        source: 'agent',
        agentId: 'coding-agent',
        agentName: 'Agente IA',
        operation: 'agent_diagnose',
        stage: 'diagnosing',
        projectPath,
        componentOrFile: projectPath || 'workspace',
        providerName: parsed.provider || 'auto',
        modelId: parsed.modelOverride || 'auto',
        status: 'analyzing',
        durationMs: 0,
      });
      const agent = new CodingAgent(workspace, providers, ownerUid);
      const result = await agent.diagnoseAndFix(
        parsed.errorOutput,
        parsed.task,
        parsed.provider,
        resolveAskOpts(parsed, ownerUid)
      );
      const normalized = result.changes.map((c) => ({
        path: c.path,
        action: c.action,
        content: c.content,
      }));
      const proposalToken =
        normalized.length > 0
          ? issueApprovalToken('agent_propose_batch', hashPayload(normalized))
          : '';
      executionHistory?.record({
        id: execId,
        ownerUid,
        source: 'agent',
        agentId: 'coding-agent',
        agentName: 'Agente IA',
        operation: 'agent_diagnose',
        stage: 'completed',
        projectPath,
        componentOrFile: normalized[0]?.path || projectPath || 'workspace',
        providerName: result.provider || parsed.provider || 'auto',
        modelId: result.model || parsed.modelOverride || 'auto',
        status: 'completed',
        durationMs: Date.now() - startedAt,
      });
      res.json({ ...result, proposalToken });
    } catch (err: unknown) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      executionHistory?.record({
        id: execId,
        ownerUid,
        source: 'agent',
        agentId: 'coding-agent',
        agentName: 'Agente IA',
        operation: 'agent_diagnose',
        stage: 'diagnosing',
        projectPath,
        componentOrFile: projectPath || 'workspace',
        providerName: 'auto',
        modelId: 'auto',
        status: 'failed',
        durationMs: Date.now() - startedAt,
        originalError: msg,
        originalErrorCategory: classifyAiError(msg),
        finalError: msg,
      });
      res.status(400).json({ error: msg });
    }
  });

  router.post('/autonomous', async (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const execId = `exec-agent-${crypto.randomUUID()}`;
    const startedAt = Date.now();
    const projectPath = workspace.getActivePath(ownerUid) || undefined;
    try {
      const parsed = parseWithSchema(agentAutonomousSchema, req.body || {});
      const expectedDigest = hashPayload({
        task: parsed.task,
        maxIterations: parsed.maxIterations,
      });
      if (
        !verifyApprovalToken(
          parsed.approvalToken,
          'agent_autonomous',
          expectedDigest
        )
      ) {
        executionHistory?.record({
          id: execId,
          ownerUid,
          source: 'agent',
          agentId: 'coding-agent',
          agentName: 'Agente IA Autónomo',
          operation: 'agent_autonomous',
          stage: 'approval_gate',
          projectPath,
          componentOrFile: projectPath || 'workspace',
          providerName: parsed.provider || 'auto',
          modelId: parsed.modelOverride || 'auto',
          status: 'blocked',
          durationMs: Date.now() - startedAt,
          originalError: 'Aprobación de servidor inválida o expirada para el ciclo autónomo.',
          originalErrorCategory: 'internal_abort',
          finalError: 'Aprobación de servidor inválida o expirada para el ciclo autónomo.',
        });
        res.status(403).json({
          error:
            'Aprobación de servidor inválida o expirada para el ciclo autónomo.',
        });
        return;
      }
      applyClientProviderConfig(providers, parsed.providerConfig, ownerUid);
      executionHistory?.record({
        id: execId,
        ownerUid,
        source: 'agent',
        agentId: 'coding-agent',
        agentName: 'Agente IA Autónomo',
        operation: 'agent_autonomous',
        stage: 'autonomous_loop',
        projectPath,
        componentOrFile: projectPath || 'workspace',
        providerName: parsed.provider || 'auto',
        modelId: parsed.modelOverride || 'auto',
        status: 'running',
        durationMs: 0,
      });
      const agent = new CodingAgent(workspace, providers, ownerUid);
      const result = await agent.runAutonomousCycle(
        parsed.task,
        parsed.provider,
        parsed.maxIterations,
        true,
        true,
        resolveAskOpts(parsed, ownerUid)
      );
      executionHistory?.record({
        id: execId,
        ownerUid,
        source: 'agent',
        agentId: 'coding-agent',
        agentName: 'Agente IA Autónomo',
        operation: 'agent_autonomous',
        stage: 'completed',
        projectPath,
        componentOrFile: result.applied?.[0]?.modified || projectPath || 'workspace',
        providerName: parsed.provider || 'auto',
        modelId: parsed.modelOverride || 'auto',
        status: result.ok ? 'completed' : 'completed_with_warnings',
        durationMs: Date.now() - startedAt,
        originalError: result.ok ? undefined : 'Ciclo autónomo finalizado con advertencias de compilación.',
      });
      res.json(result);
    } catch (err: unknown) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      executionHistory?.record({
        id: execId,
        ownerUid,
        source: 'agent',
        agentId: 'coding-agent',
        agentName: 'Agente IA Autónomo',
        operation: 'agent_autonomous',
        stage: 'autonomous_loop',
        projectPath,
        componentOrFile: projectPath || 'workspace',
        providerName: 'auto',
        modelId: 'auto',
        status: 'failed',
        durationMs: Date.now() - startedAt,
        originalError: msg,
        originalErrorCategory: classifyAiError(msg),
        finalError: msg,
      });
      res.status(400).json({ error: msg });
    }
  });

  router.post('/preview', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(agentPreviewSchema, req.body || {});
      const agent = new CodingAgent(workspace, providers, ownerUid);
      workspace.safePath(parsed.path, undefined, false, ownerUid);
      const fsExists =
        parsed.action === 'create'
          ? false
          : (() => {
              try {
                workspace.readFile(parsed.path, undefined, ownerUid);
                return true;
              } catch {
                return false;
              }
            })();

      const change =
        parsed.action === 'create' || !fsExists
          ? agent.prepareCreation(parsed.path, parsed.content)
          : agent.prepareChange(parsed.path, parsed.content);
      const diff = agent.previewChange(change);
      const previewToken = diff
        ? issueApprovalToken('agent_preview', hashPayload(change))
        : '';
      res.json({ change, diff, previewToken });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/apply', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(agentApplySchema, req.body || {});
      const previewValid = verifyApprovalToken(
        parsed.previewToken,
        'agent_preview',
        hashPayload(parsed.change)
      );
      const confirmValid = verifyApprovalToken(
        parsed.approvalToken,
        'agent_apply',
        hashPayload({ previewToken: parsed.previewToken })
      );
      if (!previewValid || !confirmValid) {
        res.status(403).json({
          error:
            'Token de vista previa o aprobación de servidor inválido/expirado.',
        });
        return;
      }
      const agent = new CodingAgent(workspace, providers, ownerUid);
      const result = agent.applyChange(parsed.change, true);
      res.json({
        ...result,
        files: workspace.listFiles('', undefined, 400, ownerUid),
        backups: workspace.listBackups(undefined, false, ownerUid),
        operations: workspace.listOperations(50, ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/apply-all', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(agentApplyAllSchema, req.body || {});
      const normalized = parsed.changes.map((c) => ({
        path: c.path,
        action: c.action,
        content: c.content,
      }));
      const proposalValid = verifyApprovalToken(
        parsed.proposalToken,
        'agent_propose_batch',
        hashPayload(normalized)
      );
      const confirmValid = verifyApprovalToken(
        parsed.approvalToken,
        'agent_apply_all',
        hashPayload({ proposalToken: parsed.proposalToken })
      );
      if (!proposalValid || !confirmValid) {
        res.status(403).json({
          error:
            'Token de propuesta o aprobación multi-archivo inválido/expirado.',
        });
        return;
      }
      const agent = new CodingAgent(workspace, providers, ownerUid);
      const results = agent.applyAllChanges(normalized, true);
      res.json({
        results,
        files: workspace.listFiles('', undefined, 400, ownerUid),
        backups: workspace.listBackups(undefined, false, ownerUid),
        operations: workspace.listOperations(50, ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/command', async (req, res) => {
    try {
      const ownerUid = resolveStrictAuditOwnerUid(req);
      if (!ownerUid) {
        res.status(401).json({ error: 'Sesión autenticada requerida.' });
        return;
      }
      const parsed = parseWithSchema(agentCommandSchema, req.body || {});
      const expectedDigest = hashPayload({ command: parsed.command });
      if (
        !verifyApprovalToken(
          parsed.approvalToken,
          'agent_command',
          expectedDigest
        )
      ) {
        res.status(403).json({
          error: 'Aprobación de servidor inválida o expirada para ejecutar comando.',
        });
        return;
      }
      const tools = new AgentTools(workspace.activeRoot(undefined, ownerUid), ownerUid);
      const result = await tools.runCommand(parsed.command, true);
      res.json(result);
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/tests', async (req, res) => {
    try {
      const ownerUid = resolveStrictAuditOwnerUid(req);
      if (!ownerUid) {
        res.status(401).json({ error: 'Sesión autenticada requerida.' });
        return;
      }
      const parsed = parseWithSchema(agentTestsSchema, req.body || {});
      const expectedDigest = hashPayload({ target: parsed.target || '' });
      if (
        !verifyApprovalToken(parsed.approvalToken, 'agent_tests', expectedDigest)
      ) {
        res.status(403).json({
          error: 'Aprobación de servidor inválida o expirada para ejecutar tests.',
        });
        return;
      }
      const tools = new AgentTools(workspace.activeRoot(undefined, ownerUid), ownerUid);
      const result = await tools.runTests(true, parsed.target);
      res.json(result);
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/analyze-syntax', async (req, res) => {
    try {
      const ownerUid = resolveStrictAuditOwnerUid(req);
      if (!ownerUid) {
        res.status(401).json({ error: 'Sesión autenticada requerida.' });
        return;
      }
      const tools = new AgentTools(workspace.activeRoot(undefined, ownerUid), ownerUid);
      const report = await tools.analyzeCode(workspace, ownerUid);
      res.json(report);
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.get('/audit', async (req, res) => {
    const ownerUid = resolveStrictAuditOwnerUid(req);
    if (!ownerUid) {
      res.status(401).json({ error: 'Sesión autenticada requerida.' });
      return;
    }
    const rawLimit = Number(req.query.limit ?? 100);
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(200, Math.floor(rawLimit)))
      : 100;
    const dockerAvailable = await detectDockerSandboxAvailable();
    res.json({
      dockerSandboxEnabled: process.env.MINATO_DOCKER_SANDBOX === 'true',
      dockerAvailable,
      entries: getCommandAuditLog(limit, ownerUid),
    });
  });

  return router;
}
