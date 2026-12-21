import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { redactSecrets } from '../cryptoVault.ts';
import type { ResearchHub } from '../capabilities/researchHub.ts';
import {
  getDefaultResearchCache,
  webFetchForResearch,
} from '../capabilities/webResearch.ts';
import type { ExecutionHistoryStore } from '../executionHistory.ts';
import { resolveOwnerUid } from '../security.ts';
import type { StudioStore } from '../studioStore.ts';
import { parseWithSchema, projectResearchSaveSchema } from '../validation.ts';
import type { WorkspaceManager } from '../workspace.ts';

const researchSearchSchema = z.object({
  query: z.string().trim().min(1, 'La consulta de búsqueda es obligatoria.').max(2000),
  engines: z.array(z.string().trim().max(40)).max(10).optional(),
  maxResultsPerEngine: z.coerce.number().int().min(1).max(10).optional(),
  maxTotalHits: z.coerce.number().int().min(1).max(25).optional(),
  language: z.string().trim().max(16).optional(),
  bypassCache: z.boolean().optional(),
});

const researchFetchSchema = z.object({
  url: z.string().trim().url('URL inválida.').max(1000),
  maxChars: z.coerce.number().int().min(400).max(24_000).optional(),
  bypassCache: z.boolean().optional(),
});

const researchDeepSchema = z.object({
  query: z.string().trim().min(1, 'La consulta de investigación es obligatoria.').max(8000),
  mode: z.enum(['auto', 'off', 'web', 'deep', 'repos']).default('auto'),
  urls: z.array(z.string().trim().max(1000)).max(6).optional(),
  engines: z.array(z.string().trim().max(40)).max(10).optional(),
  language: z.string().trim().max(16).optional(),
  maxDepth: z.enum(['quick', 'deep']).optional(),
  bypassCache: z.boolean().optional(),
});

export function createResearchRouter(
  researchHub: ResearchHub,
  studioStore?: StudioStore,
  workspace?: WorkspaceManager,
  executionHistory?: ExecutionHistoryStore
): Router {
  const router = Router();

  router.get('/engines', (_req, res) => {
    res.json({
      engines: researchHub.getSearchRegistry().listAdapters(),
      cache: getDefaultResearchCache().getStats(),
    });
  });

  router.post('/search', async (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const execId = `exec-research-${crypto.randomUUID()}`;
    const startedAt = Date.now();
    const projectPath = workspace?.getActivePath(ownerUid) || undefined;
    try {
      const parsed = parseWithSchema(researchSearchSchema, req.body || {});
      executionHistory?.record({
        id: execId,
        ownerUid,
        source: 'research',
        agentId: 'research-hub',
        agentName: 'Research Hub',
        operation: 'web_multi_search',
        stage: 'searching',
        projectPath,
        componentOrFile: parsed.query.slice(0, 120),
        providerName: 'research-engines',
        modelId: parsed.engines?.join(',') || 'multi-engine',
        status: 'running',
        durationMs: 0,
      });
      const result = await researchHub.getSearchRegistry().searchMultiEngine(parsed.query, {
        engines: parsed.engines,
        maxResultsPerEngine: parsed.maxResultsPerEngine,
        maxTotalHits: parsed.maxTotalHits,
        language: parsed.language,
        bypassCache: parsed.bypassCache,
      });
      executionHistory?.record({
        id: execId,
        ownerUid,
        source: 'research',
        agentId: 'research-hub',
        agentName: 'Research Hub',
        operation: 'web_multi_search',
        stage: 'completed',
        projectPath,
        componentOrFile: parsed.query.slice(0, 120),
        providerName: 'research-engines',
        modelId: result.enginesQueried?.join(',') || 'multi-engine',
        status: result.engineErrors?.length ? 'completed_with_warnings' : 'completed',
        durationMs: Date.now() - startedAt,
        originalError: result.engineErrors?.length
          ? result.engineErrors.map((e) => `${e.engine}: ${e.error}`).join(' | ')
          : undefined,
      });
      res.json({ ok: true, ...result });
    } catch (err: unknown) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      executionHistory?.record({
        id: execId,
        ownerUid,
        source: 'research',
        agentId: 'research-hub',
        agentName: 'Research Hub',
        operation: 'web_multi_search',
        stage: 'searching',
        projectPath,
        providerName: 'research-engines',
        modelId: 'multi-engine',
        status: 'failed',
        durationMs: Date.now() - startedAt,
        originalError: msg,
        finalError: msg,
      });
      res.status(400).json({ error: msg });
    }
  });

  router.post('/fetch', async (req, res) => {
    try {
      const parsed = parseWithSchema(researchFetchSchema, req.body || {});
      const result = await webFetchForResearch(parsed.url, {
        maxChars: parsed.maxChars,
        bypassCache: parsed.bypassCache,
      });
      res.status(result.ok ? 200 : 400).json(result);
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.post('/deep', async (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const execId = `exec-research-${crypto.randomUUID()}`;
    const startedAt = Date.now();
    const projectPath = workspace?.getActivePath(ownerUid) || undefined;
    try {
      const parsed = parseWithSchema(researchDeepSchema, req.body || {});
      executionHistory?.record({
        id: execId,
        ownerUid,
        source: 'research',
        agentId: 'research-hub',
        agentName: 'Research Hub',
        operation: `research_${parsed.mode}`,
        stage: 'deep_research',
        projectPath,
        componentOrFile: parsed.query.slice(0, 120),
        providerName: 'research-hub',
        modelId: parsed.maxDepth || parsed.mode,
        status: 'running',
        durationMs: 0,
      });
      const bundle = await researchHub.runResearch({
        query: parsed.query,
        mode: parsed.mode,
        urls: parsed.urls,
        engines: parsed.engines,
        language: parsed.language,
        maxDepth: parsed.maxDepth,
        bypassCache: parsed.bypassCache,
        projectPath,
      });
      executionHistory?.record({
        id: execId,
        ownerUid,
        source: 'research',
        agentId: 'research-hub',
        agentName: 'Research Hub',
        operation: `research_${parsed.mode}`,
        stage: 'completed',
        projectPath,
        componentOrFile: parsed.query.slice(0, 120),
        providerName: 'research-hub',
        modelId: bundle.enginesUsed.join(',') || parsed.mode,
        status: bundle.staleWarnings.length > 0 ? 'completed_with_warnings' : 'completed',
        durationMs: Date.now() - startedAt,
        originalError: bundle.staleWarnings.length > 0 ? bundle.staleWarnings.join(' | ') : undefined,
      });
      res.json({ ok: true, research: bundle });
    } catch (err: unknown) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      executionHistory?.record({
        id: execId,
        ownerUid,
        source: 'research',
        agentId: 'research-hub',
        agentName: 'Research Hub',
        operation: 'research_deep',
        stage: 'deep_research',
        projectPath,
        providerName: 'research-hub',
        modelId: 'deep',
        status: 'failed',
        durationMs: Date.now() - startedAt,
        originalError: msg,
        finalError: msg,
      });
      res.status(400).json({ error: msg });
    }
  });

  router.get('/projects/:projectId/research', (req, res) => {
    if (!studioStore) {
      res.status(503).json({ error: 'Almacén de investigación por proyecto no disponible.' });
      return;
    }
    const ownerUid = resolveOwnerUid(req);
    const projectId = String(req.params.projectId || '').trim();
    res.json({
      items: studioStore.listProjectResearch(projectId, ownerUid),
    });
  });

  router.post('/projects/:projectId/research', (req, res) => {
    if (!studioStore) {
      res.status(503).json({ error: 'Almacén de investigación por proyecto no disponible.' });
      return;
    }
    try {
      const ownerUid = resolveOwnerUid(req);
      const projectId = String(req.params.projectId || '').trim();
      if (workspace) {
        const conflictOwner = workspace.findProjectOwnerConflict(projectId, ownerUid);
        if (conflictOwner) {
          res.status(403).json({
            error: 'Acceso denegado: este proyecto pertenece a otro usuario.',
            code: 'PROJECT_OWNER_MISMATCH',
          });
          return;
        }
        // Permitir guardar investigación también para proyectos existentes únicamente en Firestore
        // siempre que el usuario esté autenticado (el ownership remoto lo valida Firestore Rules).
        const rec = workspace.getProjectRecord(projectId, ownerUid);
        if (!rec && (!ownerUid || ownerUid === 'local')) {
          res.status(404).json({
            error: 'Proyecto no encontrado para este usuario.',
            code: 'PROJECT_NOT_FOUND',
          });
          return;
        }
      }
      const parsed = parseWithSchema(projectResearchSaveSchema, {
        ...(req.body || {}),
        projectId,
      });
      const now = new Date().toISOString();
      const item = studioStore.saveProjectResearch(
        {
          projectId: parsed.projectId,
          query: parsed.query,
          plan: parsed.plan,
          enginesUsed: parsed.enginesUsed,
          findingsMarkdown: parsed.findingsMarkdown,
          citations: parsed.citations.map((c, idx) => ({
            id: typeof c.id === 'string' && c.id ? c.id : `cit-${idx + 1}`,
            title: typeof c.title === 'string' ? c.title : 'Fuente',
            url: typeof c.url === 'string' ? c.url : '',
            engine: typeof c.engine === 'string' ? c.engine : 'web',
            publishedAt: typeof c.publishedAt === 'string' ? c.publishedAt : undefined,
            modifiedAt: typeof c.modifiedAt === 'string' ? c.modifiedAt : undefined,
            fetchedAt: typeof c.fetchedAt === 'string' ? c.fetchedAt : now,
            snippet: typeof c.snippet === 'string' ? c.snippet : undefined,
            domain: typeof c.domain === 'string' ? c.domain : undefined,
            authoritative: typeof c.authoritative === 'boolean' ? c.authoritative : undefined,
            isStale: typeof c.isStale === 'boolean' ? c.isStale : undefined,
            stalenessNote: typeof c.stalenessNote === 'string' ? c.stalenessNote : undefined,
          })),
          contradictions: parsed.contradictions.map((con) => ({
            topic: typeof con.topic === 'string' ? con.topic : 'Discrepancia',
            details: typeof con.details === 'string' ? con.details : '',
            sourceA: typeof con.sourceA === 'string' ? con.sourceA : '',
            sourceB: typeof con.sourceB === 'string' ? con.sourceB : '',
          })),
          staleWarnings: parsed.staleWarnings,
          updatedAt: now,
        },
        ownerUid
      );
      res.json({ ok: true, item });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.delete('/projects/:projectId/research/:researchId', (req, res) => {
    if (!studioStore) {
      res.status(503).json({ error: 'Almacén de investigación por proyecto no disponible.' });
      return;
    }
    const ownerUid = resolveOwnerUid(req);
    const projectId = String(req.params.projectId || '').trim();
    const ok = studioStore.deleteProjectResearch(
      req.params.researchId,
      ownerUid,
      projectId || undefined
    );
    if (!ok) {
      res.status(404).json({ error: 'Investigación no encontrada.' });
      return;
    }
    res.json({ ok: true });
  });

  router.post('/cache/clear', (_req, res) => {
    getDefaultResearchCache().clear();
    res.json({ ok: true, cache: getDefaultResearchCache().getStats() });
  });

  return router;
}
