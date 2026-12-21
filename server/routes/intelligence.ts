import fs from 'node:fs';
import { Router } from 'express';
import { z } from 'zod';
import { redactSecrets } from '../cryptoVault.ts';
import { analyzeAndDesignDatabase } from '../dbArchitect.ts';
import type { ErrorIntelligenceVault } from '../errorIntelligenceVault.ts';
import {
  ALL_EXECUTION_SEVERITIES,
  ALL_EXECUTION_SOURCES,
  ALL_EXECUTION_STATUSES,
  type ExecutionHistoryStore,
} from '../executionHistory.ts';
import {
  getAllToolchainStatuses,
  runMultiLanguageAudit,
  SUPPORTED_LANGUAGES,
} from '../languageDiagnostics.ts';
import type { MinatoNativeEngine } from '../nativeEngine.ts';
import type { ProviderRegistry } from '../providers.ts';
import { hashPayload, resolveOwnerUid, verifyApprovalToken } from '../security.ts';
import type { StudioStore } from '../studioStore.ts';
import type {
  MinatoAutonomousRepairEngine,
  MinatoAutonomousSupervisor,
} from '../supervisor.ts';
import type {
  ErrorVaultExportFormat,
  ErrorVaultFilterQuery,
  ErrorVaultSeverity,
  ErrorVaultStatus,
  ErrorVaultValidationSnapshot,
  ExecutionOutcome,
  ExecutionSeverity,
  ExecutionSource,
  ExecutionStatus,
  IncidentResolutionStatus,
  IntelligenceFilterQuery,
  IntelligenceSeverity,
} from '../types.ts';
import {
  intelligenceClientErrorSchema,
  intelligenceDbDesignSchema,
  intelligenceRepairSchema,
  parseWithSchema,
} from '../validation.ts';
import type { WorkspaceManager } from '../workspace.ts';
import { applyClientProviderConfigsSafe } from './providers.ts';

export function createIntelligenceRouter(params: {
  supervisor: MinatoAutonomousSupervisor;
  repairEngine: MinatoAutonomousRepairEngine;
  providers: ProviderRegistry;
  studioStore: StudioStore;
  workspace: WorkspaceManager;
  executionHistory?: ExecutionHistoryStore;
  errorVault?: ErrorIntelligenceVault;
  nativeEngine?: MinatoNativeEngine;
}): Router {
  const router = Router();
  const {
    supervisor,
    repairEngine,
    providers,
    studioStore,
    workspace,
    executionHistory,
    errorVault,
    nativeEngine,
  } = params;

  /**
   * Derives owner strictly from the verified server session attached by requireApiSession.
   * Never trusts ownerUid values supplied in req.body, req.query, or client headers.
   */
  const resolveStrictVaultOwnerUid = (req: import('express').Request): string | null => {
    const session = (req as { minatoSession?: { uid?: string; role?: string } }).minatoSession;
    if (!session) return null;
    if (typeof session.uid === 'string' && session.uid.trim()) {
      return session.uid.trim().replace(/[\r\n\0]/g, '').slice(0, 128);
    }
    return 'local';
  };

  router.get('/logs', (req, res) => {
    const ownerUid = resolveStrictVaultOwnerUid(req);
    if (!ownerUid) {
      res.status(401).json({ error: 'Sesión autenticada requerida.' });
      return;
    }
    const query: IntelligenceFilterQuery = {
      ownerUid,
      agentName: typeof req.query.agentName === 'string' ? req.query.agentName : undefined,
      providerName:
        typeof req.query.providerName === 'string' ? req.query.providerName : undefined,
      modelId: typeof req.query.modelId === 'string' ? req.query.modelId : undefined,
      errorType: typeof req.query.errorType === 'string' ? req.query.errorType : undefined,
      severity:
        typeof req.query.severity === 'string' &&
        ['info', 'warning', 'error', 'critical'].includes(req.query.severity)
          ? (req.query.severity as IntelligenceSeverity)
          : undefined,
      finalStatus:
        typeof req.query.finalStatus === 'string' &&
        ['pending', 'diagnosing', 'repairing', 'verifying', 'resolved', 'escalated'].includes(
          req.query.finalStatus
        )
          ? (req.query.finalStatus as IncidentResolutionStatus)
          : undefined,
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
      limit: req.query.limit ? Number(req.query.limit) : 200,
    };

    const incidents = supervisor.logs.listIncidents(query);
    const all = supervisor.logs.listIncidents({ ownerUid, limit: 500 });
    const distinct = {
      agentNames: Array.from(new Set(all.map((r) => r.agentName))).sort(),
      providerNames: Array.from(new Set(all.map((r) => r.providerName))).sort(),
      modelIds: Array.from(new Set(all.map((r) => r.modelId))).sort(),
      errorTypes: Array.from(new Set(all.map((r) => r.errorType))).sort(),
    };

    res.json({
      incidents,
      stats: supervisor.logs.getStatsSummary(ownerUid),
      distinct,
    });
  });

  router.get('/executions', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const rawOutcome = typeof req.query.outcome === 'string' ? req.query.outcome : '';
    const rawStatus = typeof req.query.status === 'string' ? req.query.status : '';
    const rawSeverity = typeof req.query.severity === 'string' ? req.query.severity : '';
    const rawSource = typeof req.query.source === 'string' ? req.query.source : '';
    const outcome: ExecutionOutcome | undefined =
      rawOutcome === 'good' || rawOutcome === 'bad' || rawOutcome === 'active'
        ? rawOutcome
        : undefined;
    const status: ExecutionStatus | undefined = ALL_EXECUTION_STATUSES.includes(
      rawStatus as ExecutionStatus
    )
      ? (rawStatus as ExecutionStatus)
      : undefined;
    const severity: ExecutionSeverity | undefined = ALL_EXECUTION_SEVERITIES.includes(
      rawSeverity as ExecutionSeverity
    )
      ? (rawSeverity as ExecutionSeverity)
      : undefined;
    const source: ExecutionSource | undefined = ALL_EXECUTION_SOURCES.includes(
      rawSource as ExecutionSource
    )
      ? (rawSource as ExecutionSource)
      : undefined;

    if (!executionHistory) {
      res.json({
        entries: [],
        totalCount: 0,
        page: 1,
        pageSize: 50,
        summary: {
          total: 0,
          good: 0,
          bad: 0,
          active: 0,
          success: 0,
          recovered: 0,
          completedWithWarnings: 0,
          failed: 0,
          blocked: 0,
          cancelled: 0,
          totalRetries: 0,
          totalProviderSwitches: 0,
          avgDurationMs: 0,
          distinct: { agents: [], providers: [], models: [], projects: [], severities: [] },
        },
      });
      return;
    }

    const pageNum = req.query.page ? Number(req.query.page) : 1;
    const pageSizeNum = req.query.pageSize
      ? Number(req.query.pageSize)
      : req.query.limit
        ? Number(req.query.limit)
        : 60;

    const paged = executionHistory.listPaged({
      ownerUid,
      outcome,
      status,
      severity,
      source,
      agentName:
        typeof req.query.agentName === 'string' ? req.query.agentName : undefined,
      providerName:
        typeof req.query.providerName === 'string' ? req.query.providerName : undefined,
      modelId: typeof req.query.modelId === 'string' ? req.query.modelId : undefined,
      projectPath:
        typeof req.query.projectPath === 'string' ? req.query.projectPath : undefined,
      runId: typeof req.query.runId === 'string' ? req.query.runId : undefined,
      dateFrom: typeof req.query.dateFrom === 'string' ? req.query.dateFrom : undefined,
      dateTo: typeof req.query.dateTo === 'string' ? req.query.dateTo : undefined,
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
      page: Number.isFinite(pageNum) ? pageNum : 1,
      pageSize: Number.isFinite(pageSizeNum) ? pageSizeNum : 60,
    });
    const summary = executionHistory.getSummary(ownerUid);
    res.json({
      entries: paged.entries,
      totalCount: paged.totalCount,
      page: paged.page,
      pageSize: paged.pageSize,
      summary,
    });
  });

  router.get('/executions/export', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    if (!executionHistory) {
      res.status(503).json({ error: 'Historial de ejecuciones no disponible.' });
      return;
    }
    const rawFormat = String(req.query.format || 'md').toLowerCase();
    const exportAll = req.query.all === '1' || req.query.all === 'true';
    const rawOutcome = !exportAll && typeof req.query.outcome === 'string' ? req.query.outcome : '';
    const rawStatus = !exportAll && typeof req.query.status === 'string' ? req.query.status : '';
    const rawSeverity = !exportAll && typeof req.query.severity === 'string' ? req.query.severity : '';
    const rawSource = !exportAll && typeof req.query.source === 'string' ? req.query.source : '';

    const filter = {
      ownerUid,
      outcome:
        rawOutcome === 'good' || rawOutcome === 'bad' || rawOutcome === 'active'
          ? (rawOutcome as ExecutionOutcome)
          : undefined,
      status: ALL_EXECUTION_STATUSES.includes(rawStatus as ExecutionStatus)
        ? (rawStatus as ExecutionStatus)
        : undefined,
      severity: ALL_EXECUTION_SEVERITIES.includes(rawSeverity as ExecutionSeverity)
        ? (rawSeverity as ExecutionSeverity)
        : undefined,
      source: ALL_EXECUTION_SOURCES.includes(rawSource as ExecutionSource)
        ? (rawSource as ExecutionSource)
        : undefined,
      agentName:
        !exportAll && typeof req.query.agentName === 'string' ? req.query.agentName : undefined,
      providerName:
        !exportAll && typeof req.query.providerName === 'string' ? req.query.providerName : undefined,
      modelId:
        !exportAll && typeof req.query.modelId === 'string' ? req.query.modelId : undefined,
      projectPath:
        !exportAll && typeof req.query.projectPath === 'string' ? req.query.projectPath : undefined,
      runId: !exportAll && typeof req.query.runId === 'string' ? req.query.runId : undefined,
      dateFrom:
        !exportAll && typeof req.query.dateFrom === 'string' ? req.query.dateFrom : undefined,
      dateTo: !exportAll && typeof req.query.dateTo === 'string' ? req.query.dateTo : undefined,
      search: !exportAll && typeof req.query.search === 'string' ? req.query.search : undefined,
    };

    const result =
      rawFormat === 'json'
        ? executionHistory.exportJson(filter)
        : rawFormat === 'md' || rawFormat === 'markdown' || !rawFormat
          ? executionHistory.exportMarkdown(filter)
          : executionHistory.exportMarkdown(filter);

    if (req.query.download === '1' || req.query.download === 'true') {
      res.setHeader('Content-Type', result.mimeType);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${result.filename.replace(/["\r\n]/g, '')}"`
      );
      res.send(result.content);
      return;
    }
    res.json({
      ok: true,
      filename: result.filename,
      mimeType: result.mimeType,
      eventCount: result.eventCount,
      content: result.content,
    });
  });

  router.post('/executions/event', (req, res) => {
    if (!executionHistory) {
      res.status(503).json({ error: 'Historial no disponible.' });
      return;
    }
    const ownerUid = resolveOwnerUid(req);
    const body = (req.body || {}) as Record<string, unknown>;
    const rawSource = String(body.source || 'system');
    const source: ExecutionSource = ALL_EXECUTION_SOURCES.includes(rawSource as ExecutionSource)
      ? (rawSource as ExecutionSource)
      : 'system';
    const rawStatus = String(body.status || 'completed');
    const status: ExecutionStatus = ALL_EXECUTION_STATUSES.includes(rawStatus as ExecutionStatus)
      ? (rawStatus as ExecutionStatus)
      : 'completed';
    const rawSeverity = String(body.severity || 'info');
    const severity: ExecutionSeverity = ALL_EXECUTION_SEVERITIES.includes(rawSeverity as ExecutionSeverity)
      ? (rawSeverity as ExecutionSeverity)
      : 'info';
    const operation = typeof body.operation === 'string' ? body.operation.trim().slice(0, 300) : '';
    if (!operation) {
      res.status(400).json({ error: 'El campo operation es obligatorio.' });
      return;
    }
    const entry = executionHistory.record({
      ownerUid,
      source,
      status,
      severity,
      operation: redactSecrets(operation),
      agentName:
        typeof body.agentName === 'string' && body.agentName.trim()
          ? redactSecrets(body.agentName.trim().slice(0, 120))
          : 'Sistema',
      providerName:
        typeof body.providerName === 'string' && body.providerName.trim()
          ? body.providerName.trim().slice(0, 80)
          : 'local',
      modelId:
        typeof body.modelId === 'string' && body.modelId.trim()
          ? body.modelId.trim().slice(0, 120)
          : 'platform-event',
      projectPath:
        typeof body.projectPath === 'string' ? body.projectPath.trim().slice(0, 400) : undefined,
      componentOrFile:
        typeof body.componentOrFile === 'string'
          ? redactSecrets(body.componentOrFile.trim().slice(0, 300))
          : undefined,
      runId: typeof body.runId === 'string' ? body.runId.trim().slice(0, 128) : undefined,
      taskId: typeof body.taskId === 'string' ? body.taskId.trim().slice(0, 128) : undefined,
      originalError:
        typeof body.originalError === 'string'
          ? redactSecrets(body.originalError.slice(0, 1200))
          : undefined,
      recoverySummary:
        typeof body.recoverySummary === 'string'
          ? redactSecrets(body.recoverySummary.slice(0, 600))
          : undefined,
    });
    res.status(201).json({ ok: true, entry });
  });

  router.get('/executions/stream', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    if (executionHistory) {
      const initialEntries = executionHistory.list({ ownerUid, limit: 60 });
      const summary = executionHistory.getSummary(ownerUid);
      if (!res.writableEnded) {
        res.write(
          `data: ${JSON.stringify({ event: 'executions_snapshot', entries: initialEntries, summary })}\n\n`
        );
      }
    }

    const unsubscribe = executionHistory
      ? executionHistory.subscribe((entry) => {
          if (res.writableEnded) return;
          if ((entry.ownerUid || 'local') !== ownerUid) return;
          const summary = executionHistory.getSummary(ownerUid);
          res.write(
            `data: ${JSON.stringify({ event: 'execution_upsert', entry, summary })}\n\n`
          );
        })
      : () => {};

    const keepalive = setInterval(() => {
      if (!res.writableEnded) {
        res.write(`: keepalive\n\n`);
      }
    }, 15_000);

    const cleanup = () => {
      clearInterval(keepalive);
      unsubscribe();
      if (!res.writableEnded) res.end();
    };

    req.on('close', cleanup);
    req.on('aborted', cleanup);
  });

  router.get('/logs/stream', (req, res) => {
    const ownerUid = resolveStrictVaultOwnerUid(req);
    if (!ownerUid) {
      res.status(401).json({ error: 'Sesión autenticada requerida.' });
      return;
    }
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    const unsubscribe = supervisor.logs.subscribe((record) => {
      if (res.writableEnded) return;
      const recOwner = (record.ownerUid || '').trim();
      const allowed =
        ownerUid === 'local' ? !recOwner || recOwner === 'local' : recOwner === ownerUid;
      if (!allowed) return;
      res.write(`data: ${JSON.stringify({ event: 'incident', record })}\n\n`);
    });

    const keepalive = setInterval(() => {
      if (!res.writableEnded) {
        res.write(`: keepalive\n\n`);
      }
    }, 15_000);

    const cleanup = () => {
      clearInterval(keepalive);
      unsubscribe();
      if (!res.writableEnded) res.end();
    };

    req.on('close', cleanup);
    req.on('aborted', cleanup);
  });

  router.get('/logs/:id', (req, res) => {
    const ownerUid = resolveStrictVaultOwnerUid(req);
    if (!ownerUid) {
      res.status(401).json({ error: 'Sesión autenticada requerida.' });
      return;
    }
    const incident = supervisor.logs.getIncidentForOwner(req.params.id, ownerUid);
    if (!incident) {
      res.status(404).json({ error: 'Incidente no encontrado.' });
      return;
    }
    res.json({ incident });
  });

  router.post('/client-error', (req, res) => {
    try {
      const ownerUid = resolveStrictVaultOwnerUid(req);
      if (!ownerUid) {
        res.status(401).json({ error: 'Sesión autenticada requerida.' });
        return;
      }
      const parsed = parseWithSchema(intelligenceClientErrorSchema, req.body || {});
      const detail = parsed.stack
        ? `${parsed.message}\n${parsed.stack.slice(0, 2000)}`
        : parsed.message;
      const obs = supervisor.observeIncident({
        ownerUid,
        agentName: 'Frontend UI',
        operation: parsed.operation || 'client_runtime',
        componentOrFile: parsed.component.startsWith('ui:')
          ? parsed.component
          : `ui:${parsed.component}`,
        rawError: detail,
      });
      if (errorVault && obs.record.severity !== 'info') {
        errorVault.recordError({
          ownerUid,
          sourceIncidentId: obs.record.id,
          project: workspace.getActivePath(ownerUid)?.split('/').pop() || 'general',
          runId: obs.record.runId || '-',
          agent: 'Frontend UI',
          provider: '-',
          model: '-',
          errorType: obs.record.errorType,
          severity:
            obs.record.severity === 'critical'
              ? 'critical'
              : obs.record.severity === 'warning'
                ? 'warning'
                : 'error',
          affectedFileOrComponent: obs.record.componentOrFile,
          technicalMessage: obs.record.originalTechnicalMessage,
          probableCause: obs.diagnosis.probableCause,
          diagnosis: obs.diagnosis.diagnosis,
          solutionAppliedOrProposed: obs.diagnosis.proposedSolution,
          status: 'pending',
        });
      }
      res.json({ ok: true, incident: obs.record, diagnosis: obs.diagnosis });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  // --- MINATO ERROR INTELLIGENCE VAULT (Persistent Real-Error Archive) ---
  const VALID_VAULT_STATUSES: ErrorVaultStatus[] = [
    'pending',
    'diagnosing',
    'repairing',
    'verifying',
    'resolved',
    'escalated',
  ];
  const VALID_VAULT_SEVERITIES: ErrorVaultSeverity[] = ['warning', 'error', 'critical'];

  const buildVaultQueryFromReq = (
    req: import('express').Request,
    ownerUid: string
  ): ErrorVaultFilterQuery => {
    const rawView = typeof req.query.view === 'string' ? req.query.view : '';
    const rawStatus = typeof req.query.status === 'string' ? req.query.status : '';
    const rawSeverity = typeof req.query.severity === 'string' ? req.query.severity : '';
    return {
      ownerUid,
      view: rawView === 'pending' ? 'pending' : rawView === 'archive' ? 'archive' : undefined,
      status: VALID_VAULT_STATUSES.includes(rawStatus as ErrorVaultStatus)
        ? (rawStatus as ErrorVaultStatus)
        : undefined,
      severity: VALID_VAULT_SEVERITIES.includes(rawSeverity as ErrorVaultSeverity)
        ? (rawSeverity as ErrorVaultSeverity)
        : undefined,
      agent: typeof req.query.agent === 'string' && req.query.agent.trim() ? req.query.agent.trim() : undefined,
      provider: typeof req.query.provider === 'string' && req.query.provider.trim() ? req.query.provider.trim() : undefined,
      model: typeof req.query.model === 'string' && req.query.model.trim() ? req.query.model.trim() : undefined,
      project: typeof req.query.project === 'string' && req.query.project.trim() ? req.query.project.trim() : undefined,
      runId: typeof req.query.runId === 'string' && req.query.runId.trim() ? req.query.runId.trim() : undefined,
      dateFrom: typeof req.query.dateFrom === 'string' && req.query.dateFrom.trim() ? req.query.dateFrom.trim() : undefined,
      dateTo: typeof req.query.dateTo === 'string' && req.query.dateTo.trim() ? req.query.dateTo.trim() : undefined,
      search: typeof req.query.search === 'string' && req.query.search.trim() ? req.query.search.trim() : undefined,
      page: req.query.page ? Number(req.query.page) : 1,
      pageSize: req.query.pageSize ? Number(req.query.pageSize) : 25,
    };
  };

  router.get('/error-vault', (req, res) => {
    const ownerUid = resolveStrictVaultOwnerUid(req);
    if (!ownerUid) {
      res.status(401).json({ error: 'Sesión autenticada requerida.' });
      return;
    }
    if (!errorVault) {
      res.json({
        entries: [],
        totalCount: 0,
        page: 1,
        pageSize: 25,
        summary: {
          total: 0,
          resolved: 0,
          pendingTotal: 0,
          nonReproducible: 0,
          bySeverity: { warning: 0, error: 0, critical: 0 },
          byStatus: {
            pending: 0,
            diagnosing: 0,
            repairing: 0,
            verifying: 0,
            resolved: 0,
            escalated: 0,
          },
          distinct: { agents: [], providers: [], models: [], projects: [], runIds: [] },
        },
      });
      return;
    }
    const query = buildVaultQueryFromReq(req, ownerUid);
    const paged = errorVault.listPaged(query);
    const summary = errorVault.getSummary(ownerUid);
    res.json({
      entries: paged.entries,
      totalCount: paged.totalCount,
      page: paged.page,
      pageSize: paged.pageSize,
      summary,
    });
  });

  router.get('/error-vault/export', (req, res) => {
    const ownerUid = resolveStrictVaultOwnerUid(req);
    if (!ownerUid) {
      res.status(401).json({ error: 'Sesión autenticada requerida.' });
      return;
    }
    if (!errorVault) {
      res.status(503).json({ error: 'Error Intelligence Vault no está disponible.' });
      return;
    }
    const rawFormat = String(req.query.format || 'txt').toLowerCase();
    const format: ErrorVaultExportFormat =
      rawFormat === 'json' || rawFormat === 'markdown' || rawFormat === 'md'
        ? rawFormat === 'md'
          ? 'markdown'
          : rawFormat
        : 'txt';
    const errorId =
      typeof req.query.errorId === 'string' && req.query.errorId.trim()
        ? req.query.errorId.trim()
        : undefined;
    const query = buildVaultQueryFromReq(req, ownerUid);
    const exported = errorVault.exportReport(format, { ...query, errorId });

    if (req.query.download === '1' || req.query.download === 'true') {
      res.setHeader('Content-Type', exported.mimeType);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${exported.filename.replace(/["\r\n]/g, '')}"`
      );
      res.send(exported.content);
      return;
    }
    res.json(exported);
  });

  router.get('/error-vault/:id', (req, res) => {
    const ownerUid = resolveStrictVaultOwnerUid(req);
    if (!ownerUid) {
      res.status(401).json({ error: 'Sesión autenticada requerida.' });
      return;
    }
    if (!errorVault) {
      res.status(404).json({ error: 'Registro no encontrado.' });
      return;
    }
    const entry = errorVault.getById(req.params.id, ownerUid);
    if (!entry) {
      res.status(404).json({ error: 'Registro no encontrado.' });
      return;
    }
    res.json({ entry });
  });

  router.patch('/error-vault/:id', (req, res) => {
    const ownerUid = resolveStrictVaultOwnerUid(req);
    if (!ownerUid) {
      res.status(401).json({ error: 'Sesión autenticada requerida.' });
      return;
    }
    if (!errorVault) {
      res.status(503).json({ error: 'Error Intelligence Vault no está disponible.' });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const updated = errorVault.update(req.params.id, ownerUid, {
      status:
        typeof body.status === 'string' &&
        VALID_VAULT_STATUSES.includes(body.status as ErrorVaultStatus)
          ? (body.status as ErrorVaultStatus)
          : undefined,
      severity:
        typeof body.severity === 'string' &&
        VALID_VAULT_SEVERITIES.includes(body.severity as ErrorVaultSeverity)
          ? (body.severity as ErrorVaultSeverity)
          : undefined,
      probableCause: typeof body.probableCause === 'string' ? body.probableCause.slice(0, 1200) : undefined,
      diagnosis: typeof body.diagnosis === 'string' ? body.diagnosis.slice(0, 2000) : undefined,
      solutionAppliedOrProposed:
        typeof body.solutionAppliedOrProposed === 'string'
          ? body.solutionAppliedOrProposed.slice(0, 2000)
          : undefined,
      retryCount: typeof body.retryCount === 'number' ? body.retryCount : undefined,
      validationResults:
        body.validationResults && typeof body.validationResults === 'object'
          ? (body.validationResults as ErrorVaultValidationSnapshot)
          : undefined,
      nonReproducible: typeof body.nonReproducible === 'boolean' ? body.nonReproducible : undefined,
      unresolvedDetails:
        typeof body.unresolvedDetails === 'string' ? body.unresolvedDetails.slice(0, 1200) : undefined,
      contextSummary:
        typeof body.contextSummary === 'string' ? body.contextSummary.slice(0, 1200) : undefined,
    });
    if (!updated) {
      res.status(404).json({ error: 'Registro no encontrado.' });
      return;
    }
    res.json({ ok: true, entry: updated });
  });

  router.post('/error-vault', (req, res) => {
    const ownerUid = resolveStrictVaultOwnerUid(req);
    if (!ownerUid) {
      res.status(401).json({ error: 'Sesión autenticada requerida.' });
      return;
    }
    if (!errorVault) {
      res.status(503).json({ error: 'Error Intelligence Vault no está disponible.' });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const technicalMessage = typeof body.technicalMessage === 'string' ? body.technicalMessage.trim() : '';
    if (!technicalMessage) {
      res.status(400).json({ error: 'technicalMessage es obligatorio.' });
      return;
    }
    const entry = errorVault.recordError({
      ownerUid,
      project: typeof body.project === 'string' ? body.project : undefined,
      runId: typeof body.runId === 'string' ? body.runId : undefined,
      agent: typeof body.agent === 'string' && body.agent.trim() ? body.agent.trim() : 'Supervisor',
      provider: typeof body.provider === 'string' ? body.provider : undefined,
      model: typeof body.model === 'string' ? body.model : undefined,
      errorType: typeof body.errorType === 'string' && body.errorType.trim() ? body.errorType.trim() : 'runtime_error',
      severity:
        typeof body.severity === 'string' &&
        VALID_VAULT_SEVERITIES.includes(body.severity as ErrorVaultSeverity)
          ? (body.severity as ErrorVaultSeverity)
          : 'error',
      affectedFileOrComponent:
        typeof body.affectedFileOrComponent === 'string' ? body.affectedFileOrComponent : undefined,
      technicalMessage,
      probableCause: typeof body.probableCause === 'string' ? body.probableCause : undefined,
      diagnosis: typeof body.diagnosis === 'string' ? body.diagnosis : undefined,
      solutionAppliedOrProposed:
        typeof body.solutionAppliedOrProposed === 'string' ? body.solutionAppliedOrProposed : undefined,
      retryCount: typeof body.retryCount === 'number' ? body.retryCount : 0,
      status:
        typeof body.status === 'string' &&
        VALID_VAULT_STATUSES.includes(body.status as ErrorVaultStatus)
          ? (body.status as ErrorVaultStatus)
          : 'pending',
      nonReproducible: Boolean(body.nonReproducible),
      unresolvedDetails: typeof body.unresolvedDetails === 'string' ? body.unresolvedDetails : undefined,
      contextSummary: typeof body.contextSummary === 'string' ? body.contextSummary : undefined,
    });
    if (!entry) {
      res.status(400).json({ error: 'Solo se permiten errores técnicos reales en el Error Intelligence Vault.' });
      return;
    }
    res.status(201).json({ ok: true, entry });
  });

  router.post('/repair/preview', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(intelligenceRepairSchema, req.body || {});
      if (Array.isArray(parsed.providerConfigs)) {
        applyClientProviderConfigsSafe(providers, parsed.providerConfigs, ownerUid);
      }
      const settings = studioStore.getSettings(ownerUid);
      const preview = await repairEngine.stageRepairPreview({
        incidentId: parsed.incidentId,
        taskDescription: parsed.taskDescription,
        projectPath: parsed.projectPath,
        ownerUid,
        freeModeOnly: settings.freeModeOnly,
        allowPaid: Boolean(parsed.allowPaid),
        maxConsultedModels: parsed.maxConsultedModels ?? 3,
      });
      res.json({ ok: true, ...preview });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.post('/repair', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(intelligenceRepairSchema, req.body || {});
      if (Array.isArray(parsed.providerConfigs)) {
        applyClientProviderConfigsSafe(providers, parsed.providerConfigs, ownerUid);
      }

      const wantsMutation = Boolean(parsed.approvedWrite || parsed.approvedExec);
      if (wantsMutation) {
        if (!parsed.approvalToken) {
          res.status(403).json({
            error: 'Se requiere aprobación explícita (approvalToken) para aplicar reparaciones al proyecto.',
          });
          return;
        }
        const expectedDigest = hashPayload({
          incidentId: parsed.incidentId || '',
          projectPath: parsed.projectPath || '',
          approvedWrite: Boolean(parsed.approvedWrite),
          approvedExec: Boolean(parsed.approvedExec),
        });
        if (
          !verifyApprovalToken(
            parsed.approvalToken,
            'intelligence_repair',
            expectedDigest
          )
        ) {
          res.status(403).json({
            error: 'Token de aprobación inválido o expirado para autorreparación.',
          });
          return;
        }
      }

      const settings = studioStore.getSettings(ownerUid);
      const result = await repairEngine.runRepairCycle({
        incidentId: parsed.incidentId,
        taskDescription: parsed.taskDescription,
        projectPath: parsed.projectPath,
        ownerUid,
        freeModeOnly: settings.freeModeOnly,
        allowPaid: Boolean(parsed.allowPaid),
        approvedWrite: Boolean(parsed.approvedWrite),
        approvedExec: Boolean(parsed.approvedExec),
        expectedPatchHash: parsed.expectedPatchHash,
        maxConsultedModels: parsed.maxConsultedModels ?? 3,
      });

      res.json({ ok: true, ...result });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.get('/export', (req, res) => {
    const ownerUid = resolveStrictVaultOwnerUid(req);
    if (!ownerUid) {
      res.status(401).json({ error: 'Sesión autenticada requerida.' });
      return;
    }
    const rawFormat = String(req.query.format || 'json').toLowerCase();
    const format: 'json' | 'jsonl' | 'markdown' | 'html' =
      rawFormat === 'jsonl' || rawFormat === 'markdown' || rawFormat === 'html'
        ? rawFormat
        : 'json';

    const query: IntelligenceFilterQuery = {
      ownerUid,
      agentName: typeof req.query.agentName === 'string' ? req.query.agentName : undefined,
      providerName:
        typeof req.query.providerName === 'string' ? req.query.providerName : undefined,
      modelId: typeof req.query.modelId === 'string' ? req.query.modelId : undefined,
      errorType: typeof req.query.errorType === 'string' ? req.query.errorType : undefined,
      severity:
        typeof req.query.severity === 'string' &&
        ['info', 'warning', 'error', 'critical'].includes(req.query.severity)
          ? (req.query.severity as IntelligenceSeverity)
          : undefined,
      finalStatus:
        typeof req.query.finalStatus === 'string' &&
        ['pending', 'diagnosing', 'repairing', 'verifying', 'resolved', 'escalated'].includes(
          req.query.finalStatus
        )
          ? (req.query.finalStatus as IncidentResolutionStatus)
          : undefined,
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
      limit: req.query.limit ? Number(req.query.limit) : 200,
    };

    const incidentId =
      typeof req.query.incidentId === 'string' ? req.query.incidentId.trim() : undefined;
    const exported = supervisor.logs.exportReport(format, { ...query, incidentId });

    if (req.query.download === '1' || req.query.download === 'true') {
      res.setHeader('Content-Type', exported.mimeType);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${exported.filename.replace(/["\r\n]/g, '')}"`
      );
      res.send(exported.content);
      return;
    }

    res.json(exported);
  });

  router.get('/gemini-package', async (req, res) => {
    try {
      const ownerUid = resolveStrictVaultOwnerUid(req);
      if (!ownerUid) {
        res.status(401).json({ error: 'Sesión autenticada requerida.' });
        return;
      }
      const incidentId =
        typeof req.query.incidentId === 'string' ? req.query.incidentId.trim() : undefined;
      const activeProject = workspace.getActivePath(ownerUid) || '';
      const attributions = activeProject
        ? workspace.listAttributions(activeProject, ownerUid).map((a) => ({
            path: a.path,
            status: a.status,
            summary: a.summary,
          }))
        : [];
      const availableProviders = providers
        .listPublic(ownerUid)
        .filter((p) => p.enabled)
        .map((p) => `${p.name}:${p.model} (${p.accessTier || p.tier || 'std'})`);
      const toolchains = await getAllToolchainStatuses();
      const pkg = supervisor.logs.buildGeminiDiagnosticPackage({
        ownerUid,
        incidentId,
        activeProjectPath: activeProject,
        availableProviders,
        attributions,
        checkpoints: supervisor.continuity.listCheckpoints(15, ownerUid).map((cp) => ({
          id: cp.id,
          runId: cp.runId,
          status: cp.status,
          currentRound: cp.currentRound,
          maxRounds: cp.maxRounds,
          cancelledByUser: cp.cancelledByUser,
        })),
        toolchains,
      });

      if (req.query.download === '1' || req.query.download === 'true') {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="minato-gemini-diagnostic-package.json"`
        );
        res.send(JSON.stringify(pkg, null, 2));
        return;
      }

      res.json({ package: pkg });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.get('/checkpoints', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const limit = req.query.limit ? Number(req.query.limit) : 50;
    res.json({ checkpoints: supervisor.continuity.listCheckpoints(limit, ownerUid) });
  });

  router.post('/languages/audit', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const body = (req.body || {}) as { projectPath?: string };
      const toolchains = await getAllToolchainStatuses();
      const targetRoot = body.projectPath?.trim()
        ? workspace.authorizeProject(body.projectPath, ownerUid)
        : workspace.getActivePath(ownerUid);

      if (!targetRoot || !fs.existsSync(targetRoot)) {
        res.json({
          supportedLanguages: SUPPORTED_LANGUAGES.map((l) => l.language),
          toolchains,
          audit: null,
          note: 'No hay un proyecto activo seleccionado; se muestran los estados reales de herramientas del entorno.',
        });
        return;
      }

      const audit = await runMultiLanguageAudit(workspace, targetRoot, 250);
      res.json({
        supportedLanguages: SUPPORTED_LANGUAGES.map((l) => l.language),
        toolchains,
        audit,
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.post('/db/design', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(intelligenceDbDesignSchema, req.body || {});
      const result = analyzeAndDesignDatabase({
        dialect: parsed.dialect,
        tables: parsed.tables,
        orm: parsed.orm,
        isProductionTarget: parsed.isProductionTarget,
      });

      let savedFile: string | null = null;
      if (parsed.applyToWorkspace) {
        const activeRoot = workspace.getActivePath(ownerUid);
        if (!activeRoot) {
          res.status(400).json({
            error: 'Selecciona o crea un proyecto antes de guardar migraciones en el workspace.',
          });
          return;
        }
        const relPath =
          parsed.targetRelativePath?.trim() ||
          (parsed.dialect === 'mongodb' ? 'schema/schema.mongodb.js' : `schema/migration.${parsed.dialect}.sql`);
        if (!parsed.approvalToken) {
          res.status(403).json({
            error: 'Se requiere token de aprobación (db_migration_apply) para escribir migraciones en el proyecto.',
          });
          return;
        }
        const expectedDigest = hashPayload({
          dialect: parsed.dialect,
          targetRelativePath: relPath,
        });
        if (
          !verifyApprovalToken(
            parsed.approvalToken,
            'db_migration_apply',
            expectedDigest
          )
        ) {
          res.status(403).json({
            error: 'Token de aprobación inválido o expirado para guardar esquema/migración.',
          });
          return;
        }

        const content = `${result.ddlSql}\n\n${result.migrationSql}\n`;
        const full = workspace.safePath(relPath, activeRoot, false, ownerUid);
        if (fs.existsSync(full)) {
          workspace.saveFile(
            relPath,
            content,
            true,
            activeRoot,
            {
              agentId: 'db-architect',
              agentName: 'MINATO DB Architect',
              summary: `Actualizada migración ${relPath} (${parsed.dialect})`,
            },
            ownerUid
          );
        } else {
          workspace.createFile(
            relPath,
            content,
            true,
            activeRoot,
            {
              agentId: 'db-architect',
              agentName: 'MINATO DB Architect',
              summary: `Creada migración ${relPath} (${parsed.dialect})`,
            },
            ownerUid
          );
        }
        savedFile = relPath;
      }

      supervisor.logInfo({
        ownerUid,
        agentName: 'DB Architect',
        operation: `db_design_${parsed.dialect}`,
        componentOrFile: savedFile || 'schema-designer',
        message: `Diseño generado para ${parsed.dialect} (${parsed.tables.length} tabla(s), ${result.integrityWarnings.length} advertencia(s)).`,
      });

      res.json({ ok: true, result, savedFile });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  const nativeBatchHashSchema = z.object({
    projectPath: z.string().min(1).max(512).optional(),
    paths: z.array(z.string().min(1).max(512)).min(1).max(200),
    maxWorkers: z.number().int().min(1).max(8).optional(),
  });

  const nativeJsonDiffSchema = z.object({
    before: z.unknown(),
    after: z.unknown(),
  });

  router.get('/native-engine', (_req, res) => {
    if (!nativeEngine) {
      res.status(503).json({ error: 'Motor nativo no inicializado en este servidor.' });
      return;
    }
    res.json({ ok: true, nativeEngine: nativeEngine.getStatus() });
  });

  router.post('/native-engine/probe', async (_req, res) => {
    if (!nativeEngine) {
      res.status(503).json({ error: 'Motor nativo no inicializado en este servidor.' });
      return;
    }
    try {
      const snapshot = await nativeEngine.probe();
      res.json({ ok: true, nativeEngine: snapshot });
    } catch (err: unknown) {
      res.status(500).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.post('/native-engine/batch-hash', async (req, res) => {
    if (!nativeEngine) {
      res.status(503).json({ error: 'Motor nativo no inicializado en este servidor.' });
      return;
    }
    const ownerUid = resolveStrictVaultOwnerUid(req);
    if (!ownerUid) {
      res.status(401).json({ error: 'Sesión autenticada requerida.' });
      return;
    }
    const parsedCheck = nativeBatchHashSchema.safeParse(req.body);
    if (!parsedCheck.success) {
      res.status(400).json({ error: 'Solicitud inválida para batch-hash.' });
      return;
    }
    try {
      const activeRoot = parsedCheck.data.projectPath
        ? workspace.authorizeProject(parsedCheck.data.projectPath, ownerUid)
        : workspace.getActivePath(ownerUid);
      if (!activeRoot) {
        res.status(400).json({ error: 'No hay un proyecto activo para inspeccionar archivos.' });
        return;
      }
      // Enforce workspace confinement for every requested path before invoking engine
      const validatedPaths: string[] = [];
      for (const rel of parsedCheck.data.paths) {
        workspace.safePath(rel, activeRoot, false, ownerUid);
        validatedPaths.push(rel);
      }
      const result = await nativeEngine.batchHashAndInspectFiles({
        root: activeRoot,
        paths: validatedPaths,
        maxWorkers: parsedCheck.data.maxWorkers,
      });
      res.json({ ok: true, ...result });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.post('/native-engine/json-diff', async (req, res) => {
    if (!nativeEngine) {
      res.status(503).json({ error: 'Motor nativo no inicializado en este servidor.' });
      return;
    }
    const parsedCheck = nativeJsonDiffSchema.safeParse(req.body);
    if (!parsedCheck.success) {
      res.status(400).json({ error: 'Solicitud inválida para json-diff.' });
      return;
    }
    try {
      const result = await nativeEngine.jsonStructuralDiff({
        before: parsedCheck.data.before,
        after: parsedCheck.data.after,
      });
      res.json({ ok: true, ...result });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  return router;
}
