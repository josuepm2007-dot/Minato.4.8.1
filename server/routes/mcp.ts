import { Router } from 'express';
import { z } from 'zod';
import { redactSecrets } from '../cryptoVault.ts';
import type { McpClientManager } from '../mcp/client.ts';
import { hashPayload, resolveOwnerUid, verifyApprovalToken } from '../security.ts';
import { parseWithSchema } from '../validation.ts';

const mcpServerUpsertSchema = z.object({
  id: z.string().trim().max(100).optional(),
  ownerUid: z.string().trim().max(128).optional(),
  name: z.string().trim().min(1, 'El nombre del servidor MCP es obligatorio.').max(100),
  endpointUrl: z.string().trim().url('URL de servidor MCP inválida.').max(600),
  transport: z.enum(['streamable_http', 'sse_http']).optional(),
  bearerToken: z.string().max(1000).optional(),
  customHeaders: z.record(z.string().max(100), z.string().max(500)).optional(),
  enabled: z.boolean().optional(),
});

const mcpToolCallSchema = z.object({
  ownerUid: z.string().trim().max(128).optional(),
  toolName: z.string().trim().min(1).max(160),
  arguments: z.record(z.string(), z.unknown()).optional(),
  approvalToken: z.string().min(10).optional(),
});

export function createMcpRouter(mcpManager: McpClientManager): Router {
  const router = Router();

  router.get('/servers', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    res.json({
      servers: mcpManager.listServers(ownerUid),
    });
  });

  router.post('/servers', async (req, res) => {
    try {
      const parsed = parseWithSchema(mcpServerUpsertSchema, req.body || {});
      const ownerUid = resolveOwnerUid(req);
      const server = await mcpManager.addOrUpdateServer({
        ...parsed,
        ownerUid,
      });
      res.json({
        ok: true,
        server,
        servers: mcpManager.listServers(ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.delete('/servers/:id', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const removed = mcpManager.deleteServer(req.params.id, ownerUid);
    if (!removed) {
      res.status(404).json({ error: 'Servidor MCP no encontrado.' });
      return;
    }
    res.json({ ok: true, servers: mcpManager.listServers(ownerUid) });
  });

  router.post('/servers/:id/connect', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const server = await mcpManager.connect(req.params.id, ownerUid);
      res.json({ ok: true, server, servers: mcpManager.listServers(ownerUid) });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.post('/servers/:id/disconnect', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const server = mcpManager.disconnect(req.params.id, ownerUid);
      res.json({ ok: true, server, servers: mcpManager.listServers(ownerUid) });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.get('/servers/:id/tools', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const tools = await mcpManager.refreshTools(req.params.id, ownerUid);
      res.json({ ok: true, tools });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.get('/servers/:id/resources', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const resources = await mcpManager.refreshResources(req.params.id, ownerUid);
      res.json({ ok: true, resources });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.post('/servers/:id/resources/read', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const uri = String((req.body as { uri?: unknown })?.uri || '').trim();
      if (!uri) {
        res.status(400).json({ error: 'uri es obligatorio.' });
        return;
      }
      const result = await mcpManager.readResource(req.params.id, uri, ownerUid);
      res.json({ ok: true, ...result });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.post('/servers/:id/tools/call', async (req, res) => {
    try {
      const parsed = parseWithSchema(mcpToolCallSchema, req.body || {});
      const ownerUid = resolveOwnerUid(req);
      const mutating = mcpManager.isToolMutating(
        req.params.id,
        parsed.toolName,
        ownerUid
      );
      let approvedMutating = false;
      if (mutating) {
        const expectedDigest = hashPayload({
          serverId: req.params.id,
          toolName: parsed.toolName,
          arguments: parsed.arguments || {},
        });
        if (
          !parsed.approvalToken ||
          !verifyApprovalToken(
            parsed.approvalToken,
            'mcp_tool_exec',
            expectedDigest
          )
        ) {
          res.status(403).json({
            error: `La herramienta MCP "${parsed.toolName}" modifica estado o realiza acciones externas; se requiere approvalToken (mcp_tool_exec).`,
          });
          return;
        }
        approvedMutating = true;
      }
      const result = await mcpManager.callTool(
        req.params.id,
        parsed.toolName,
        parsed.arguments || {},
        { ownerUid, approvedMutating }
      );
      res.json({ ok: !result.isError, ...result });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.get('/activity', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    res.json({ activity: mcpManager.listActivity(ownerUid) });
  });

  return router;
}
