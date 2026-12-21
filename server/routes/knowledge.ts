import { Router } from 'express';
import { z } from 'zod';
import { redactSecrets } from '../cryptoVault.ts';
import type { KnowledgeIndex } from '../capabilities/knowledgeIndex.ts';
import type { ProviderRegistry } from '../providers.ts';
import { resolveOwnerUid } from '../security.ts';
import { parseWithSchema } from '../validation.ts';

const knowledgeIndexSchema = z.object({
  ownerUid: z.string().trim().max(128).optional(),
  sourceId: z.string().trim().min(1).max(160),
  sourceType: z.enum(['document', 'web', 'repo']).default('document'),
  title: z.string().trim().min(1).max(200),
  urlOrPath: z.string().trim().min(1).max(600),
  text: z.string().trim().min(1).max(250_000),
  publishedAt: z.string().max(64).optional(),
  staleAfter: z.string().max(64).optional(),
});

const knowledgeSearchSchema = z.object({
  ownerUid: z.string().trim().max(128).optional(),
  query: z.string().trim().min(1).max(2000),
  sourceTypes: z.array(z.enum(['document', 'web', 'repo'])).max(3).optional(),
  limit: z.coerce.number().int().min(1).max(20).optional(),
});

export function createKnowledgeRouter(
  knowledgeIndex: KnowledgeIndex,
  providers?: ProviderRegistry
): Router {
  const router = Router();

  router.get('/sources', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    res.json({
      ok: true,
      ownerUid,
      sources: knowledgeIndex.listSources(ownerUid),
    });
  });

  router.post('/index', async (req, res) => {
    try {
      const parsed = parseWithSchema(knowledgeIndexSchema, req.body || {});
      const ownerUid = resolveOwnerUid(req);
      const stats = await knowledgeIndex.indexSource({
        ownerUid,
        sourceId: parsed.sourceId,
        sourceType: parsed.sourceType,
        title: parsed.title,
        urlOrPath: parsed.urlOrPath,
        text: parsed.text,
        publishedAt: parsed.publishedAt,
        staleAfter: parsed.staleAfter,
        providers,
      });
      res.json({
        ok: true,
        ...stats,
        sources: knowledgeIndex.listSources(ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.post('/search', async (req, res) => {
    try {
      const parsed = parseWithSchema(knowledgeSearchSchema, req.body || {});
      const ownerUid = resolveOwnerUid(req);
      const hits = await knowledgeIndex.search(parsed.query, {
        ownerUid,
        sourceTypes: parsed.sourceTypes,
        limit: parsed.limit,
        providers,
      });
      res.json({ ok: true, ownerUid, hits });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.delete('/sources/:sourceId', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const removed = knowledgeIndex.removeSource(req.params.sourceId, ownerUid);
    res.json({
      ok: removed > 0,
      removedChunks: removed,
      sources: knowledgeIndex.listSources(ownerUid),
    });
  });

  return router;
}
