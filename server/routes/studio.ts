import { Router } from 'express';
import { z } from 'zod';
import type { KnowledgeIndex } from '../capabilities/knowledgeIndex.ts';
import type { CommunityQuotaManager } from '../community/quotaManager.ts';
import { redactSecrets } from '../cryptoVault.ts';
import type { ExecutionHistoryStore } from '../executionHistory.ts';
import type { GlobalOrchestrator } from '../orchestrator.ts';
import type { ProviderRegistry } from '../providers.ts';
import {
  listProviderAdapters,
  type ProviderScorecardSummary,
} from '../providers/adapters.ts';
import { resolveOwnerUid } from '../security.ts';
import type { StudioStore } from '../studioStore.ts';
import type { MemoryScope, MemoryTier } from '../types.ts';
import {
  memoryCreateSchema,
  memoryUpdateSchema,
  parseWithSchema,
  studioSettingsUpdateSchema,
} from '../validation.ts';

const documentCreateSchema = z.object({
  filename: z.string().trim().min(1).max(180),
  format: z.enum(['md', 'txt', 'json']).default('md'),
  content: z.string().max(400_000),
  author: z.string().trim().max(120).optional(),
  authorType: z.enum(['user', 'agent', 'system']).optional(),
  projectPath: z.string().trim().max(500).optional(),
  summary: z.string().trim().max(240).optional(),
});

const documentUpdateSchema = z.object({
  filename: z.string().trim().min(1).max(180).optional(),
  content: z.string().max(400_000),
  author: z.string().trim().max(120).optional(),
  authorType: z.enum(['user', 'agent', 'system']).optional(),
  summary: z.string().trim().max(240).optional(),
});

const documentRestoreSchema = z.object({
  version: z.coerce.number().int().min(1),
  author: z.string().trim().max(120).optional(),
});

const taskReassignSchema = z.object({
  agentIds: z.array(z.string().trim().min(1).max(100)).min(1).max(40),
});

export function createStudioRouter(
  studioStore: StudioStore,
  orchestrator: GlobalOrchestrator,
  providers?: ProviderRegistry,
  communityQuota?: CommunityQuotaManager,
  knowledgeIndex?: KnowledgeIndex,
  executionHistory?: ExecutionHistoryStore
): Router {
  const router = Router();

  // --- Studio Settings ---
  router.get('/settings', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    res.json({ settings: studioStore.getSettings(ownerUid) });
  });

  router.patch('/settings', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(studioSettingsUpdateSchema, req.body || {});
      const settings = studioStore.updateSettings(parsed, ownerUid);
      res.json({ settings });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // --- Documents Library ---
  router.get('/documents', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    res.json({ documents: studioStore.listDocuments(q, ownerUid) });
  });

  router.post('/documents', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(documentCreateSchema, req.body || {});
      if (parsed.format === 'json') {
        JSON.parse(parsed.content || '{}');
      }
      const docItem = studioStore.createEditableDocument({
        ownerUid,
        ...parsed,
      });
      executionHistory?.record({
        ownerUid,
        source: 'documents',
        agentName: docItem.author || 'Usuario',
        operation: `Documento creado: ${docItem.filename} (v1)`,
        componentOrFile: docItem.filename,
        projectPath: docItem.projectPath,
        providerName: 'local',
        modelId: 'minato-doc-editor',
        status: 'completed',
        severity: 'info',
      });
      res.status(201).json({
        ok: true,
        document: docItem,
        documents: studioStore.listDocuments('', ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.patch('/documents/:id', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(documentUpdateSchema, req.body || {});
      const existing = studioStore.getDocument(req.params.id, ownerUid);
      if (!existing) {
        res.status(404).json({ error: 'Documento no encontrado.' });
        return;
      }
      if (existing.editableFormat === 'json' || existing.filename.toLowerCase().endsWith('.json')) {
        JSON.parse(parsed.content || '{}');
      }
      const updated = studioStore.updateDocumentContent({
        id: existing.id,
        ownerUid,
        ...parsed,
      });
      if (!updated) {
        res.status(404).json({ error: 'Documento no encontrado.' });
        return;
      }
      executionHistory?.record({
        ownerUid,
        source: 'documents',
        agentName: updated.author || 'Usuario',
        operation: `Documento editado: ${updated.filename} (v${updated.version || 1})`,
        componentOrFile: updated.filename,
        projectPath: updated.projectPath,
        providerName: 'local',
        modelId: 'minato-doc-editor',
        status: 'completed',
        severity: 'info',
      });
      res.json({
        ok: true,
        document: updated,
        documents: studioStore.listDocuments('', ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.get('/documents/:id/versions', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const docItem = studioStore.getDocument(req.params.id, ownerUid);
    if (!docItem) {
      res.status(404).json({ error: 'Documento no encontrado.' });
      return;
    }
    res.json({
      ok: true,
      id: docItem.id,
      filename: docItem.filename,
      currentVersion: docItem.version || 1,
      versions: docItem.versions || [],
    });
  });

  router.post('/documents/:id/restore', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(documentRestoreSchema, req.body || {});
      const updated = studioStore.restoreDocumentVersion({
        id: req.params.id,
        ownerUid,
        version: parsed.version,
        author: parsed.author,
      });
      if (!updated) {
        res.status(404).json({ error: 'Documento o versión no encontrada.' });
        return;
      }
      executionHistory?.record({
        ownerUid,
        source: 'documents',
        agentName: updated.author || 'Usuario',
        operation: `Versión restaurada: ${updated.filename} -> v${parsed.version} (nueva v${updated.version})`,
        componentOrFile: updated.filename,
        projectPath: updated.projectPath,
        providerName: 'local',
        modelId: 'minato-doc-editor',
        status: 'recovered',
        recovered: true,
        severity: 'info',
      });
      res.json({
        ok: true,
        document: updated,
        documents: studioStore.listDocuments('', ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.get('/documents/:id/download', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const docItem = studioStore.getDocument(req.params.id, ownerUid);
    if (!docItem) {
      res.status(404).json({ error: 'Documento no encontrado.' });
      return;
    }
    const rawFormat = String(req.query.format || docItem.editableFormat || 'txt').toLowerCase();
    const safeBase = docItem.filename.replace(/\.(md|txt|json)$/i, '').replace(/["\r\n]/g, '') || 'documento';
    if (rawFormat === 'json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${safeBase}.json"`);
      res.send(
        docItem.filename.toLowerCase().endsWith('.json')
          ? docItem.extractedText
          : JSON.stringify(
              {
                filename: docItem.filename,
                version: docItem.version || 1,
                updatedAt: docItem.updatedAt || docItem.createdAt,
                author: docItem.author || 'Sistema',
                content: docItem.extractedText,
              },
              null,
              2
            )
      );
      return;
    }
    const ext = rawFormat === 'md' ? 'md' : 'txt';
    res.setHeader('Content-Type', ext === 'md' ? 'text/markdown; charset=utf-8' : 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safeBase}.${ext}"`);
    res.send(docItem.extractedText || '');
  });

  router.delete('/documents/:id', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const existing = studioStore.getDocument(req.params.id, ownerUid);
    const ok = studioStore.deleteDocument(req.params.id, ownerUid);
    if (!ok) {
      res.status(404).json({ error: 'Documento no encontrado.' });
      return;
    }
    knowledgeIndex?.removeSource(`doc:${req.params.id}`, ownerUid);
    executionHistory?.record({
      ownerUid,
      source: 'documents',
      agentName: 'Usuario',
      operation: `Documento eliminado: ${existing?.filename || req.params.id}`,
      componentOrFile: existing?.filename,
      providerName: 'local',
      modelId: 'minato-doc-editor',
      status: 'completed',
      severity: 'warning',
    });
    res.json({ ok: true, documents: studioStore.listDocuments('', ownerUid) });
  });

  // --- Scoped Memory ---
  router.get('/memory', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const scope =
      typeof req.query.scope === 'string' && req.query.scope
        ? (req.query.scope as MemoryScope)
        : undefined;
    const tier =
      typeof req.query.tier === 'string' && req.query.tier
        ? (req.query.tier as MemoryTier)
        : undefined;
    const scopeId =
      typeof req.query.scopeId === 'string' ? req.query.scopeId : undefined;
    const q = typeof req.query.q === 'string' ? req.query.q : undefined;
    res.json({ items: studioStore.listMemory({ scope, scopeId, tier, q, ownerUid }) });
  });

  router.get('/memory/search', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const scope =
      typeof req.query.scope === 'string' && req.query.scope
        ? (req.query.scope as MemoryScope)
        : undefined;
    const tier =
      typeof req.query.tier === 'string' && req.query.tier
        ? (req.query.tier as MemoryTier)
        : undefined;
    const scopeId =
      typeof req.query.scopeId === 'string' ? req.query.scopeId : undefined;
    const results = studioStore.searchMemory(q, {
      scope,
      scopeId,
      tier,
      limit: 25,
      ownerUid,
    });
    res.json({ results });
  });

  router.post('/memory', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(memoryCreateSchema, req.body || {});
      const item = studioStore.addMemory({
        ownerUid,
        scope: parsed.scope,
        scopeId: parsed.scopeId || (parsed.scope === 'global' ? 'global' : ''),
        tier: parsed.tier,
        title: parsed.title,
        content: parsed.content,
        tags: parsed.tags,
        sourceAgentId: parsed.sourceAgentId,
        pinned: parsed.pinned,
      });
      res.json({ item });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.patch('/memory/:id', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(memoryUpdateSchema, req.body || {});
      const item = studioStore.updateMemory(req.params.id, parsed, ownerUid);
      if (!item) {
        res.status(404).json({ error: 'Elemento de memoria no encontrado.' });
        return;
      }
      res.json({ item });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.delete('/memory/:id', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const ok = studioStore.deleteMemory(req.params.id, ownerUid);
    if (!ok) {
      res.status(404).json({ error: 'Elemento de memoria no encontrado.' });
      return;
    }
    res.json({ ok: true });
  });

  // --- Tasks Center ---
  router.get('/tasks', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    res.json({ tasks: studioStore.listTasks(100, ownerUid) });
  });

  router.post('/tasks/:id/cancel', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const task = studioStore.getTask(req.params.id, ownerUid);
    if (!task) {
      res.status(404).json({ error: 'Tarea no encontrada.' });
      return;
    }
    const runId = typeof task.meta?.runId === 'string' ? task.meta.runId : '';
    if (runId) {
      orchestrator.cancelRun(runId);
    }
    const updated = studioStore.upsertTask({
      ...task,
      ownerUid,
      status: 'cancelled',
      finishedAt: new Date().toISOString(),
      durationMs: Math.max(0, Date.now() - Date.parse(task.startedAt)),
      error: 'Cancelada desde el Centro de Tareas.',
    });
    executionHistory?.record({
      ownerUid,
      source: 'tasks',
      taskId: updated.id,
      agentName: 'Centro de Tareas',
      operation: `Tarea cancelada: ${updated.title}`,
      providerName: 'local',
      modelId: 'task-coordinator',
      status: 'cancelled',
      severity: 'warning',
    });
    res.json({ task: updated });
  });

  router.post('/tasks/:id/pause', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const task = studioStore.getTask(req.params.id, ownerUid);
    if (!task) {
      res.status(404).json({ error: 'Tarea no encontrada.' });
      return;
    }
    const updated = studioStore.upsertTask({
      ...task,
      ownerUid,
      status: 'paused',
    });
    executionHistory?.record({
      ownerUid,
      source: 'tasks',
      taskId: updated.id,
      agentName: 'Centro de Tareas',
      operation: `Tarea pausada: ${updated.title}`,
      providerName: 'local',
      modelId: 'task-coordinator',
      status: 'pending',
      severity: 'info',
    });
    res.json({ task: updated });
  });

  router.post('/tasks/:id/resume', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const task = studioStore.getTask(req.params.id, ownerUid);
    if (!task) {
      res.status(404).json({ error: 'Tarea no encontrada.' });
      return;
    }
    const updated = studioStore.upsertTask({
      ...task,
      ownerUid,
      status: 'running',
      error: undefined,
    });
    executionHistory?.record({
      ownerUid,
      source: 'tasks',
      taskId: updated.id,
      agentName: 'Centro de Tareas',
      operation: `Tarea reanudada: ${updated.title}`,
      providerName: 'local',
      modelId: 'task-coordinator',
      status: 'running',
      severity: 'info',
    });
    res.json({ task: updated });
  });

  router.post('/tasks/:id/retry', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const task = studioStore.getTask(req.params.id, ownerUid);
    if (!task) {
      res.status(404).json({ error: 'Tarea no encontrada.' });
      return;
    }
    const nowIso = new Date().toISOString();
    const updated = studioStore.upsertTask({
      ...task,
      ownerUid,
      status: 'queued',
      progress: 0,
      startedAt: nowIso,
      finishedAt: undefined,
      durationMs: undefined,
      error: undefined,
      resultSummary: 'Reencolada manualmente para reintento.',
    });
    executionHistory?.record({
      ownerUid,
      source: 'tasks',
      taskId: updated.id,
      agentName: 'Centro de Tareas',
      operation: `Tarea reintentada: ${updated.title}`,
      providerName: 'local',
      modelId: 'task-coordinator',
      status: 'retrying',
      severity: 'info',
    });
    res.json({ task: updated });
  });

  router.post('/tasks/:id/reassign', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(taskReassignSchema, req.body || {});
      const task = studioStore.getTask(req.params.id, ownerUid);
      if (!task) {
        res.status(404).json({ error: 'Tarea no encontrada.' });
        return;
      }
      const updated = studioStore.upsertTask({
        ...task,
        ownerUid,
        agentIds: Array.from(new Set(parsed.agentIds)),
      });
      executionHistory?.record({
        ownerUid,
        source: 'tasks',
        taskId: updated.id,
        agentName: 'Centro de Tareas',
        operation: `Agentes reasignados en: ${updated.title} (${updated.agentIds.join(', ')})`,
        providerName: 'local',
        modelId: 'task-coordinator',
        status: 'completed',
        severity: 'info',
      });
      res.json({ task: updated });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  // --- AI Consumption, Quotas & Operational Telemetry ---
  router.get('/studio/usage', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const publicProviders = providers ? providers.listPublic(ownerUid) : [];
    const summary = orchestrator.getUsageTracker().getSummarySnapshot(publicProviders, ownerUid);
    res.json(summary);
  });

  router.get('/studio/operational-stats', (_req, res) => {
    res.json({
      stats: orchestrator.getUsageTracker().getOperationalStats(),
    });
  });

  router.post('/studio/favorites', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const modelKey = typeof req.body?.modelKey === 'string' ? req.body.modelKey.trim() : '';
    if (!modelKey) {
      res.status(400).json({ error: 'modelKey es obligatorio.' });
      return;
    }
    const settings = studioStore.toggleFavoriteModel(modelKey, ownerUid);
    res.json({ favoriteModels: settings.favoriteModels || [], settings });
  });

  router.get('/studio/scorecards', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const publicProviders = providers ? providers.listPublic(ownerUid) : [];
    const summary = orchestrator.getUsageTracker().getSummarySnapshot(publicProviders, ownerUid);
    const byProv = new Map(summary.byProvider.map((p) => [p.providerName, p]));
    const scorecards: ProviderScorecardSummary[] = publicProviders.map((p) => {
      const stat = byProv.get(p.name);
      const requests = stat?.requests || 0;
      const errors = stat?.errors || 0;
      const availabilityPct =
        requests > 0 ? Number((((requests - errors) / requests) * 100).toFixed(1)) : 100;
      const avgLatencyMs = stat?.avgLatencyMs || 0;
      const latencyPenalty = avgLatencyMs > 0 ? Math.min(25, avgLatencyMs / 250) : 0;
      const score = Number(Math.max(0, availabilityPct - latencyPenalty).toFixed(1));
      return {
        providerName: p.name,
        tier: p.accessTier || 'free',
        capabilities: p.capabilities || [],
        availabilityPct,
        avgLatencyMs,
        requests,
        errors,
        score,
      };
    });
    res.json({
      scorecards: scorecards.sort((a, b) => b.score - a.score || b.requests - a.requests),
      adapters: listProviderAdapters(),
    });
  });

  router.get('/studio/community-quota', (req, res) => {
    if (!providers || !communityQuota) {
      res.status(503).json({ error: 'Administrador de cuotas no disponible.' });
      return;
    }
    const actorKey = communityQuota.resolveActorKey(req);
    const snapshot = communityQuota.getStatusSnapshot(actorKey, providers);
    res.json({
      quota: snapshot,
      communityQuota: snapshot,
    });
  });

  return router;
}
