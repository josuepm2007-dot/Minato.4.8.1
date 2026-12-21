import { Router } from 'express';
import type { AutonomousControlHub } from '../autonomous/autonomousControlHub.ts';
import type { CommunityQuotaManager } from '../community/quotaManager.ts';
import type { SpecializedAgentRole } from '../engineering/types.ts';
import {
  buildStructuredExecutionPlan,
  selectAutonomousTeam,
} from '../orchestrator/autonomousDirector.ts';
import type { GlobalOrchestrator } from '../orchestrator.ts';
import type { ProviderRegistry } from '../providers.ts';
import { hashPayload, resolveOwnerUid, verifyApprovalToken } from '../security.ts';
import type { StudioStore } from '../studioStore.ts';
import {
  agentProfileUpsertSchema,
  globalChatApplyRunSchema,
  globalChatCancelSchema,
  globalChatLiveNoteSchema,
  globalChatResumeSchema,
  globalChatRunSchema,
  globalSessionUpsertSchema,
  parseWithSchema,
} from '../validation.ts';
import { applyClientProviderConfigsSafe } from './providers.ts';

export interface BufferedRunStreamEntry {
  id: number;
  data: Record<string, unknown>;
}

interface BufferedRunStreamSession {
  runId: string;
  ownerUid: string;
  events: BufferedRunStreamEntry[];
  nextSeq: number;
  done: boolean;
  abortController: AbortController;
  listeners: Set<(entry: BufferedRunStreamEntry) => void>;
  doneListeners: Set<() => void>;
  createdAt: number;
  finishedAt?: number;
}

export function createGlobalChatRouter(
  studioStore: StudioStore,
  providers: ProviderRegistry,
  orchestrator: GlobalOrchestrator,
  communityQuota?: CommunityQuotaManager,
  autonomousHub?: AutonomousControlHub
): Router {
  const router = Router();
  const bufferedStreams = new Map<string, BufferedRunStreamSession>();

  const MAX_FINISHED_BUFFERED_STREAMS = 40;
  const MAX_PENDING_STREAM_AGE_MS = 2 * 60 * 60_000;

  const pruneOldBufferedStreams = () => {
    const now = Date.now();
    const finished: Array<[string, BufferedRunStreamSession]> = [];
    for (const [id, sess] of bufferedStreams.entries()) {
      if (sess.done && sess.finishedAt) {
        if (now - sess.finishedAt > 30 * 60_000) {
          bufferedStreams.delete(id);
        } else {
          finished.push([id, sess]);
        }
      } else if (!sess.done && sess.listeners.size === 0 && now - sess.createdAt > MAX_PENDING_STREAM_AGE_MS) {
        sess.abortController.abort();
        bufferedStreams.delete(id);
      }
    }
    if (finished.length > MAX_FINISHED_BUFFERED_STREAMS) {
      finished.sort((a, b) => (a[1].finishedAt || 0) - (b[1].finishedAt || 0));
      const dropCount = finished.length - MAX_FINISHED_BUFFERED_STREAMS;
      for (let i = 0; i < dropCount; i++) {
        bufferedStreams.delete(finished[i][0]);
      }
    }
  };

  const pumpStreamToResponse = (
    session: BufferedRunStreamSession,
    afterId: number,
    res: import('express').Response,
    req: import('express').Request
  ) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    let closed = false;
    let lastDeliveredId = afterId;

    const writeEntry = (entry: BufferedRunStreamEntry) => {
      if (closed || res.writableEnded || entry.id <= lastDeliveredId) return;
      lastDeliveredId = entry.id;
      try {
        res.write(`id: ${entry.id}\ndata: ${JSON.stringify(entry.data)}\n\n`);
      } catch {
        cleanup();
      }
    };

    let sseKeepalive: ReturnType<typeof setInterval> | null = null;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (sseKeepalive) {
        clearInterval(sseKeepalive);
        sseKeepalive = null;
      }
      session.listeners.delete(onEntry);
      session.doneListeners.delete(onDone);
    };
    const onEntry = (entry: BufferedRunStreamEntry) => {
      writeEntry(entry);
    };
    const onDone = () => {
      cleanup();
      if (!res.writableEnded) {
        res.end();
      }
    };

    for (const existing of session.events) {
      if (existing.id > lastDeliveredId) {
        writeEntry(existing);
      }
    }

    if (session.done || closed) {
      if (!res.writableEnded) res.end();
      return;
    }

    sseKeepalive = setInterval(() => {
      if (closed || res.writableEnded) {
        cleanup();
        return;
      }
      try {
        res.write(': keepalive\n\n');
      } catch {
        cleanup();
      }
    }, 15_000);
    if (typeof sseKeepalive.unref === 'function') {
      sseKeepalive.unref();
    }

    session.listeners.add(onEntry);
    session.doneListeners.add(onDone);
    res.on('close', cleanup);
    res.on('error', cleanup);
    req.on('aborted', cleanup);
  };

  const launchBufferedOrchestratorStream = (
    ownerUid: string,
    generatorFactory: (signal: AbortSignal) => AsyncGenerator<unknown>,
    res: import('express').Response,
    req: import('express').Request
  ) => {
    pruneOldBufferedStreams();
    const abortController = new AbortController();
    const tempKey = `pending-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const session: BufferedRunStreamSession = {
      runId: tempKey,
      ownerUid,
      events: [],
      nextSeq: 1,
      done: false,
      abortController,
      listeners: new Set(),
      doneListeners: new Set(),
      createdAt: Date.now(),
    };

    const pushBufferedEvent = (raw: Record<string, unknown>) => {
      const evRunId =
        typeof raw.runId === 'string' && raw.runId.trim()
          ? raw.runId.trim()
          : typeof (raw.run as { id?: unknown } | undefined)?.id === 'string'
            ? String((raw.run as { id: string }).id).trim()
            : '';
      if (evRunId && session.runId !== evRunId) {
        bufferedStreams.delete(session.runId);
        session.runId = evRunId;
        bufferedStreams.set(evRunId, session);
      } else if (!bufferedStreams.has(session.runId)) {
        bufferedStreams.set(session.runId, session);
      }

      const entry: BufferedRunStreamEntry = {
        id: session.nextSeq++,
        data: raw,
      };
      session.events.push(entry);
      if (session.events.length > 5000) {
        // Retain earliest run_started/orchestrator_plan + most recent tail
        session.events.splice(10, session.events.length - 4990);
      }
      for (const listener of Array.from(session.listeners)) {
        listener(entry);
      }
    };

    (async () => {
      try {
        for await (const ev of generatorFactory(abortController.signal)) {
          pushBufferedEvent((ev || {}) as Record<string, unknown>);
        }
      } catch (err: unknown) {
        if (!abortController.signal.aborted) {
          const msg = err instanceof Error ? err.message : String(err);
          const { isContextOverflowError, diagnoseOverflowComponent } = await import(
            '../contextBudgetManager.ts'
          );
          const overflow = isContextOverflowError(err);
          const diag = overflow ? diagnoseOverflowComponent() : null;
          pushBufferedEvent({
            event: 'error',
            runId: session.runId.startsWith('pending-') ? undefined : session.runId,
            error: overflow
              ? `El contexto enviado superó el límite del modelo seleccionado (${diag?.componentLabel}). Puedes continuar con una versión reducida del contexto.`
              : msg,
            contextOverflow: overflow,
            overflowComponent: diag?.componentLabel,
            canRetryReduced: overflow,
          });
        }
      } finally {
        session.done = true;
        session.finishedAt = Date.now();
        for (const doneFn of Array.from(session.doneListeners)) {
          doneFn();
        }
      }
    })();

    pumpStreamToResponse(session, 0, res, req);
  };

  // --- Agents CRUD ---
  router.get('/agents', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    res.json({ agents: studioStore.listAgents(ownerUid) });
  });

  router.post('/agents', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(agentProfileUpsertSchema, req.body || {});
      const agent = studioStore.upsertAgent(
        {
          ...parsed,
          specializedRole: parsed.specializedRole as SpecializedAgentRole | undefined,
        },
        ownerUid
      );
      res.json({ agent, agents: studioStore.listAgents(ownerUid) });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.delete('/agents/:id', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const ok = studioStore.deleteAgent(req.params.id, ownerUid);
    if (!ok) {
      res.status(404).json({ error: 'Agente no encontrado.' });
      return;
    }
    res.json({ ok: true, agents: studioStore.listAgents(ownerUid) });
  });

  // --- Global Sessions CRUD ---
  router.get('/global-sessions', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    res.json({ sessions: studioStore.listGlobalSessions(ownerUid) });
  });

  router.post('/global-sessions', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(globalSessionUpsertSchema, req.body || {});
      const session = studioStore.upsertGlobalSession({ ...parsed, ownerUid });
      res.json({ session, sessions: studioStore.listGlobalSessions(ownerUid) });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.delete('/global-sessions/:id', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const ok = studioStore.deleteGlobalSession(req.params.id, ownerUid);
    if (!ok) {
      res.status(404).json({ error: 'Sesión global no encontrada.' });
      return;
    }
    res.json({ ok: true, sessions: studioStore.listGlobalSessions(ownerUid) });
  });

  // --- Global Chat Live Execution ---
  router.post('/global-chat/stream', async (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    let parsed: ReturnType<
      typeof parseWithSchema<
        typeof globalChatRunSchema extends import('zod').ZodType<infer T> ? T : never
      >
    >;
    try {
      parsed = parseWithSchema(globalChatRunSchema, req.body || {});
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    if (
      parsed.coordinationMode === 'manual' &&
      parsed.agentIds.length === 0
    ) {
      res.status(400).json({
        error: 'En modo manual selecciona al menos un agente.',
      });
      return;
    }

    if (Array.isArray(parsed.providerConfigs)) {
      applyClientProviderConfigsSafe(providers, parsed.providerConfigs, ownerUid);
    }

    if (communityQuota) {
      const actorKey = communityQuota.resolveActorKey(req);
      const quotaRes = communityQuota.checkAndConsume(
        actorKey,
        parsed.orchestratorProvider || providers.availableProviders(ownerUid)[0],
        providers,
        1
      );
      if (!quotaRes.allowed) {
        res.status(429).json({
          error: quotaRes.reason || 'Cuota comunitaria temporal alcanzada.',
          communityQuota: quotaRes,
        });
        return;
      }
    }

    launchBufferedOrchestratorStream(
      ownerUid,
      (signal) =>
        orchestrator.runStream(
          {
            sessionId: parsed.sessionId,
            instruction: parsed.instruction,
            agentIds: parsed.agentIds,
            mode: parsed.mode,
            coordinationMode: parsed.coordinationMode,
            selectionScope: parsed.selectionScope,
            routingProfile: parsed.routingProfile,
            allowWorkspaceWrite: parsed.allowWorkspaceWrite,
            autoSelectAgents: parsed.autoSelectAgents,
            manualOverrides: parsed.manualOverrides,
            maxRounds: parsed.maxRounds,
            orchestratorProvider: parsed.orchestratorProvider,
            orchestratorModel: parsed.orchestratorModel,
            allowPaid: parsed.allowPaid,
            attachmentIds: parsed.attachmentIds,
            documentIds: parsed.documentIds,
            projectPath: parsed.projectPath,
            memoryScopes: parsed.memoryScopes,
            reducedContext: parsed.reducedContext,
            ownerUid,
          },
          signal
        ),
      res,
      req
    );
  });

  router.get('/global-chat/active-runs', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    pruneOldBufferedStreams();
    const runs = Array.from(bufferedStreams.values())
      .filter(
        (s) =>
          !s.runId.startsWith('pending-') &&
          !s.done &&
          (s.ownerUid === ownerUid || ownerUid === '*')
      )
      .map((s) => ({
        runId: s.runId,
        lastEventId: s.nextSeq - 1,
        createdAt: s.createdAt,
      }));
    res.json({ runs });
  });

  router.get('/global-chat/runs/:runId/events', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const runId = String(req.params.runId || '').trim();
    const afterRaw = Number(req.query.afterId ?? req.headers['last-event-id'] ?? 0);
    const afterId = Number.isFinite(afterRaw) && afterRaw > 0 ? Math.floor(afterRaw) : 0;
    const asJson = String(req.query.format || '').toLowerCase() === 'json';

    const session = bufferedStreams.get(runId);
    if (session) {
      if (ownerUid !== '*' && session.ownerUid !== ownerUid) {
        res.status(404).json({ error: 'Ejecución no encontrada.' });
        return;
      }
      if (asJson) {
        res.json({
          runId,
          done: session.done,
          lastEventId: session.nextSeq - 1,
          events: session.events.filter((e) => e.id > afterId),
        });
        return;
      }
      pumpStreamToResponse(session, afterId, res, req);
      return;
    }

    const savedRun = orchestrator.findRun(runId, ownerUid);
    if (!savedRun) {
      res.status(404).json({ error: 'Ejecución no encontrada.' });
      return;
    }
    if (asJson) {
      res.json({
        runId,
        done: true,
        lastEventId: afterId + 1,
        events: [{ id: afterId + 1, data: { event: 'run_done', run: savedRun } }],
      });
      return;
    }
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }
    res.write(
      `id: ${afterId + 1}\ndata: ${JSON.stringify({ event: 'run_done', run: savedRun })}\n\n`
    );
    res.end();
  });

  router.post('/global-chat/routing-preview', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const body = (req.body || {}) as Record<string, unknown>;
      if (Array.isArray(body.providerConfigs)) {
        applyClientProviderConfigsSafe(providers, body.providerConfigs, ownerUid);
      }
      const parsed = parseWithSchema(globalChatRunSchema, {
        ...body,
        instruction:
          typeof body.instruction === 'string' && body.instruction.trim()
            ? body.instruction
            : 'Previsualización de asignación multiagente',
      });
      const allAgents = studioStore.listAgents(ownerUid);
      const requestedAgents = parsed.agentIds
        .map((id) => allAgents.find((a) => a.id === id))
        .filter((a): a is NonNullable<typeof a> => Boolean(a));
      const selectionScope: 'catalog' | 'selected' =
        parsed.selectionScope ||
        (parsed.agentIds.length === 0 ||
        (parsed.coordinationMode === 'auto' && parsed.agentIds.length >= 4)
          ? 'catalog'
          : 'selected');

      const selection = selectAutonomousTeam({
        allAgents,
        instruction: parsed.instruction,
        allowWorkspaceWrite: Boolean(parsed.allowWorkspaceWrite),
        hasAttachments: (parsed.attachmentIds?.length || 0) > 0,
        hasDocuments: (parsed.documentIds?.length || 0) > 0,
        explicitPool: requestedAgents.length > 0 ? requestedAgents : undefined,
        selectionScope,
        coordinationMode:
          parsed.autoSelectAgents === false ? 'manual' : parsed.coordinationMode,
      });

      const routerInstance = orchestrator.getSmartRouter();
      const complexity = {
        level: selection.analysis.complexityLevel,
        recommendedRoles: Array.from(
          new Set(selection.selectedAgents.map((a) => a.role))
        ),
        rationale: selection.analysis.rationale,
      };
      const freeModeOnly = studioStore.getSettings(ownerUid).freeModeOnly;
      const assignments = routerInstance.assignModelsForRun({
        agents: selection.selectedAgents,
        instruction: parsed.instruction,
        coordinationMode: parsed.coordinationMode,
        routingProfile: parsed.routingProfile,
        estimatedContextChars: parsed.instruction.length,
        freeModeOnly,
        allowPaid: Boolean(parsed.allowPaid),
        fallbackProvider:
          parsed.orchestratorProvider ||
          providers.availableProviders(ownerUid)[0] ||
          'Pollinations',
        manualOverrides: parsed.manualOverrides,
        ownerUid,
      });
      const structuredPlan = buildStructuredExecutionPlan({
        instruction: parsed.instruction,
        selection,
      });
      res.json({
        complexity,
        assignments,
        structuredPlan,
        totalCatalogAgents: allAgents.length,
        selectionScope,
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/global-chat/cancel', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(globalChatCancelSchema, req.body || {});
      const cancelled = orchestrator.cancelRun(parsed.runId, parsed.agentId, true, ownerUid);
      if (!parsed.agentId && cancelled) {
        const session = bufferedStreams.get(parsed.runId);
        if (session && !session.done && (ownerUid === '*' || session.ownerUid === ownerUid)) {
          session.abortController.abort();
        }
      }
      res.json({ ok: cancelled });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/global-chat/pause', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(globalChatCancelSchema, req.body || {});
      const ok = orchestrator.pauseRun(parsed.runId, ownerUid);
      res.json({ ok, paused: ok });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/global-chat/resume-live', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(globalChatCancelSchema, req.body || {});
      const ok = orchestrator.resumePausedRun(parsed.runId, ownerUid);
      res.json({ ok, paused: false });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.get('/global-chat/runs/:runId/bus', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const runId = String(req.params.runId || '').trim();
    const session = bufferedStreams.get(runId);
    const ownedActive = session && (ownerUid === '*' || session.ownerUid === ownerUid);
    const ownedSaved = orchestrator.findRun(runId, ownerUid);
    if (!ownedActive && !ownedSaved) {
      res.status(404).json({ error: 'Ejecución no encontrada.' });
      return;
    }
    const core = orchestrator.getEngineeringCore();
    const structured = core ? core.bus.listForRun(runId) : [];
    const legacy = orchestrator.getMessageBus().listForRun(runId);
    res.json({ runId, messages: structured, legacyMessages: legacy });
  });

  router.get('/global-chat/runs/:runId/report', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const runId = String(req.params.runId || '').trim();
      const formatRaw = String(req.query.format || 'markdown').toLowerCase();
      const format =
        formatRaw === 'json' || formatRaw === 'html' ? formatRaw : 'markdown';
      const report = orchestrator.generateExecutionReport(runId, format, ownerUid);
      res.json({ ok: true, ...report });
    } catch (err: unknown) {
      res.status(404).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.get('/global-chat/runs/:runId/telemetry', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const runId = String(req.params.runId || '').trim();
    const telemetry = orchestrator.getRunTelemetry(runId, ownerUid);
    if (!telemetry) {
      res.status(404).json({ error: `No existe telemetría para la ejecución ${runId}.` });
      return;
    }
    res.json({ ok: true, telemetry });
  });

  router.get('/global-chat/telemetry/history', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const limitRaw = Number(req.query.limit);
    const limit =
      Number.isFinite(limitRaw) && limitRaw > 0
        ? Math.min(60, Math.floor(limitRaw))
        : 30;
    res.json({ ok: true, runs: orchestrator.listTelemetryHistory(limit, ownerUid) });
  });

  router.get('/global-chat/telemetry/compare', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const currentRunId = String(req.query.currentRunId || '').trim();
    const baselineRunId = String(req.query.baselineRunId || '').trim();
    if (!currentRunId || !baselineRunId) {
      res.status(400).json({
        error: 'Se requieren los parámetros currentRunId y baselineRunId.',
      });
      return;
    }
    try {
      const delta = orchestrator.compareTelemetry(currentRunId, baselineRunId, ownerUid);
      res.json({ ok: true, delta });
    } catch (err: unknown) {
      res.status(404).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/global-chat/runs/:runId/decision', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const runId = String(req.params.runId || '').trim();
      const decision = String((req.body as { decision?: unknown })?.decision || '').trim();
      if (decision !== 'approved' && decision !== 'rejected') {
        res.status(400).json({ error: 'Decisión inválida: usa approved o rejected.' });
        return;
      }
      const run = orchestrator.findRun(runId, ownerUid);
      if (!run) {
        res.status(404).json({ error: 'Ejecución no encontrada.' });
        return;
      }
      const typedDecision: 'approved' | 'rejected' = decision;
      const updated = {
        ...run,
        engineering: {
          phasesCompleted: run.engineering?.phasesCompleted || ['PLAN'],
          currentPhase: run.engineering?.currentPhase || 'VERIFY',
          ...run.engineering,
          approvalState: typedDecision,
        },
      };
      studioStore.saveGlobalSessionRun(run.sessionId, updated, ownerUid);
      res.json({ ok: true, run: updated });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/global-chat/resume', async (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    let parsed: ReturnType<
      typeof parseWithSchema<
        typeof globalChatResumeSchema extends import('zod').ZodType<infer T> ? T : never
      >
    >;
    try {
      parsed = parseWithSchema(globalChatResumeSchema, req.body || {});
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    if (Array.isArray(parsed.providerConfigs)) {
      applyClientProviderConfigsSafe(providers, parsed.providerConfigs, ownerUid);
    }

    launchBufferedOrchestratorStream(
      ownerUid,
      (signal) =>
        orchestrator.resumeFromCheckpoint(
          parsed.runId,
          {
            forceManualResume: parsed.forceManualResume,
            allowPaid: parsed.allowPaid,
            ownerUid,
          },
          signal
        ),
      res,
      req
    );
  });

  router.post('/global-chat/live-note', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(globalChatLiveNoteSchema, req.body || {});
      const note = orchestrator.addLiveNote(parsed.runId, parsed.content, ownerUid);
      if (!note) {
        res.status(404).json({
          error: 'No hay una ejecución activa con ese identificador.',
        });
        return;
      }
      res.json({ ok: true, note });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/global-chat/apply-run', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(globalChatApplyRunSchema, req.body || {});
      const expectedDigest = hashPayload({
        runId: parsed.runId,
        sessionId: parsed.sessionId || '',
        projectPath: parsed.projectPath || '',
      });
      if (
        !verifyApprovalToken(
          parsed.approvalToken,
          'agent_apply_all',
          expectedDigest
        )
      ) {
        res.status(403).json({
          error: 'Aprobación de servidor inválida o expirada para aplicar el código.',
        });
        return;
      }
      const result = orchestrator.applyRunCodeToWorkspace({
        runId: parsed.runId,
        sessionId: parsed.sessionId,
        projectPath: parsed.projectPath,
        ownerUid,
      });
      res.json({ ok: true, ...result });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/global-chat/autonomous-plan', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const instruction = String((req.body as { instruction?: unknown })?.instruction || '').trim();
    if (!instruction) {
      res.status(400).json({ error: 'La instrucción es obligatoria.' });
      return;
    }
    if (!autonomousHub) {
      res.json({
        ok: true,
        autonomousEnabled: false,
        analysis: {
          requiresAutonomousControl: false,
          engines: [],
          riskLevel: 'LOW',
          requiresApproval: false,
          recommendedRoles: [],
          rationale: 'Autonomous Control no está adjunto a este router.',
        },
        memories: [],
      });
      return;
    }
    const analysis = autonomousHub.analyzeAutonomousIntent(instruction, ownerUid);
    const memories = autonomousHub.taskMemory.list(ownerUid, { query: instruction.slice(0, 60) }).slice(0, 5);
    res.json({
      ok: true,
      autonomousEnabled: true,
      analysis,
      memories,
      resourceProfile: autonomousHub.permissions.getResourceProfile(ownerUid),
    });
  });

  router.post('/global-chat/autonomous-execute', async (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const body = (req.body || {}) as {
      instruction?: unknown;
      approvalId?: unknown;
      maxSources?: unknown;
      writeReportToWorkspace?: unknown;
    };
    const instruction = String(body.instruction || '').trim();
    if (!instruction) {
      res.status(400).json({ error: 'La instrucción es obligatoria.' });
      return;
    }
    if (!autonomousHub) {
      res.status(501).json({ error: 'Autonomous Control no está habilitado en este servidor.' });
      return;
    }
    try {
      const result = await autonomousHub.executeUniversalInstruction(instruction, ownerUid, {
        approvalId: body.approvalId ? String(body.approvalId).trim() : undefined,
        maxSources:
          typeof body.maxSources === 'number'
            ? Math.max(1, Math.min(5, Math.round(body.maxSources)))
            : undefined,
        writeReportToWorkspace: Boolean(body.writeReportToWorkspace),
      });
      res.status(result.status === 'WAITING_APPROVAL' ? 202 : result.ok ? 200 : 400).json(result);
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  return router;
}
