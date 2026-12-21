import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { AutonomousControlHub } from '../server/autonomous/autonomousControlHub.ts';
import { ToolCapabilityRegistry } from '../server/capabilities/toolRegistry.ts';
import { SkillRegistry } from '../server/engineering/skills/registry.ts';
import { McpClientManager } from '../server/mcp/client.ts';
import { MultiAgentMessageBus } from '../server/orchestrator/messageBus.ts';
import { createAutonomousRouter } from '../server/routes/autonomous.ts';
import { WorkspaceManager } from '../server/workspace.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTestHub(dataDir: string, wsRoot: string) {
  const workspace = new WorkspaceManager(dataDir, wsRoot);
  const uid = `u-apr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const sandboxRoot = workspace.getSandboxRoot(uid);
  tempDirs.push(sandboxRoot);
  const hub = new AutonomousControlHub({
    dataDir,
    workspace,
    mcpManager: new McpClientManager(dataDir),
    messageBus: new MultiAgentMessageBus(),
    toolRegistry: new ToolCapabilityRegistry(),
    skillRegistry: new SkillRegistry(),
    autoRestoreSchedules: false,
  });
  return { hub, workspace };
}

async function startTestServer(hub: AutonomousControlHub) {
  const app = express();
  app.use(express.json());
  app.use('/api/autonomous', createAutonomousRouter(hub));
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    server,
    base: `http://127.0.0.1:${port}/api/autonomous`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
});

describe('Aprobaciones pendientes — Flujo completo UI, Backend, SSE y Seguridad', () => {
  it('verifica que la UI hace clicable el apartado Aprobaciones pendientes y muestra errores reales', () => {
    const tabSrc = fs.readFileSync(path.resolve('src/components/AutonomousControlTab.tsx'), 'utf8');
    const panelSrc = fs.readFileSync(path.resolve('src/components/AutonomousApprovalPanel.tsx'), 'utf8');
    const chatSrc = fs.readFileSync(path.resolve('src/components/GlobalChatTab.tsx'), 'utf8');

    // KPI card must be an interactive <button>, not a dead <div>
    expect(tabSrc).toContain('data-testid="approvals-kpi-button"');
    expect(tabSrc).toMatch(/<button[\s\S]{0,400}data-testid="approvals-kpi-button"[\s\S]{0,300}handleOpenApprovalsSection/);

    // Dedicated approvals sub-tab & detail handler
    expect(tabSrc).toContain("'approvals'");
    expect(tabSrc).toContain('handleOpenApprovalDetail');
    expect(tabSrc).toContain('handleOpenApprovalsSection');
    expect(tabSrc).toContain('AutonomousApprovalPanel');
    expect(tabSrc).toContain('/api/autonomous/approvals/${encodeURIComponent(id)}');

    // Must NOT swallow HTTP errors on resolve or approvals fetch
    expect(tabSrc).toMatch(/approvals\/.*\/resolve[\s\S]{0,220}readJsonResponse/);
    expect(chatSrc).toMatch(/decision:\s*'rejected'[\s\S]{0,220}readJsonResponse/);
    expect(chatSrc).toMatch(/decision:\s*'approved'[\s\S]{0,220}readJsonResponse/);
    expect(tabSrc).toContain('setApprovalError');

    // Detail panel exposes agent, tools, risk, action, resources, explicit approve/reject, and no auto-execution
    expect(panelSrc).toContain('Agente(s) responsable(s)');
    expect(panelSrc).toContain('Herramientas involucradas');
    expect(panelSrc).toContain('Recursos afectados');
    expect(panelSrc).toContain('Aprobar explícitamente');
    expect(panelSrc).toContain('Rechazar');
    expect(panelSrc).toContain('Ejecutar con esta aprobación');
    expect(panelSrc).toContain('ninguna operación sensible se ejecuta automáticamente');
  });

  it('[REAL] deduplica aprobaciones pendientes idénticas y persiste/recupera tras reinicio', () => {
    const dataDir = makeTempDir('minato-apr-dedup-data-');
    const wsRoot = makeTempDir('minato-apr-dedup-ws-');
    const { hub } = createTestHub(dataDir, wsRoot);

    const first = hub.permissions.requestApproval({
      ownerUid: 'owner-a',
      taskId: 'task-1',
      category: 'security_config',
      title: 'Aprobación requerida para operación sensible',
      description: 'Modificar reglas de seguridad',
      target: 'chat-global-autonomous',
      payloadSummary: { riskLevel: 'SENSITIVE' },
    });

    const duplicate = hub.permissions.requestApproval({
      ownerUid: 'owner-a',
      taskId: 'task-1',
      category: 'security_config',
      title: 'Aprobación requerida para operación sensible',
      description: 'Modificar reglas de seguridad',
      target: 'chat-global-autonomous',
      payloadSummary: { riskLevel: 'SENSITIVE' },
    });

    expect(duplicate.id).toBe(first.id);
    expect(hub.permissions.listApprovals('owner-a', 'pending')).toHaveLength(1);

    // Owner isolation check
    expect(hub.permissions.getApproval(first.id, 'owner-b')).toBeNull();
    expect(() => hub.permissions.resolveApproval(first.id, 'owner-b', 'approved')).toThrow(/no encontrada/i);

    // Recovery after re-instantiating hub on the same dataDir
    const { hub: recoveredHub } = createTestHub(dataDir, wsRoot);
    const recovered = recoveredHub.permissions.getApproval(first.id, 'owner-a');
    expect(recovered).not.toBeNull();
    expect(recovered?.id).toBe(first.id);
    expect(recovered?.status).toBe('pending');
  });

  it('[REAL] flujo completo de rechazo, sincronización de tarea, SSE y bloqueo de ejecución sensible', async () => {
    const dataDir = makeTempDir('minato-apr-reject-data-');
    const wsRoot = makeTempDir('minato-apr-reject-ws-');
    const { hub } = createTestHub(dataDir, wsRoot);
    const { base, close } = await startTestServer(hub);

    const sseAbort = new AbortController();
    const sseEvents: string[] = [];

    try {
      // Connect SSE stream
      const sseRes = await fetch(`${base}/events`, { signal: sseAbort.signal });
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      const pumpSse = (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            sseEvents.push(decoder.decode(value, { stream: true }));
          }
        } catch {
          // aborted intentionally in finally
        }
      })();

      // 1. Trigger a real sensitive execution -> WAITING_APPROVAL
      const execRes = await fetch(`${base}/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          instruction: 'modifica la configuración de seguridad y revisa credenciales del workspace',
        }),
      });
      const execJson = (await execRes.json()) as {
        ok: boolean;
        status: string;
        taskId: string;
        pendingApprovalId?: string;
      };
      expect(execJson.ok).toBe(false);
      expect(execJson.status).toBe('WAITING_APPROVAL');
      expect(execJson.pendingApprovalId).toBeTruthy();
      const approvalId = execJson.pendingApprovalId!;

      // 2. List approvals returns linkedTask
      const listRes = await fetch(`${base}/approvals?status=pending`);
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        ok: boolean;
        approvals: Array<{
          id: string;
          status: string;
          payloadSummary: Record<string, unknown>;
          linkedTask?: { id: string; status: string } | null;
        }>;
      };
      expect(listJson.ok).toBe(true);
      const found = listJson.approvals.find((a) => a.id === approvalId);
      expect(found).toBeDefined();
      expect(found?.linkedTask?.id).toBe(execJson.taskId);
      expect(found?.linkedTask?.status).toBe('WAITING_APPROVAL');

      // 3. Detail endpoint returns full metadata (agentNames, selectedTools, engines, instruction)
      const detailRes = await fetch(`${base}/approvals/${encodeURIComponent(approvalId)}`);
      expect(detailRes.status).toBe(200);
      const detailJson = (await detailRes.json()) as {
        ok: boolean;
        approval: { id: string; riskLevel: string; payloadSummary: Record<string, unknown> };
        linkedTask: { id: string; status: string } | null;
      };
      expect(detailJson.ok).toBe(true);
      expect(detailJson.approval.id).toBe(approvalId);
      expect(detailJson.approval.riskLevel).toBe('SENSITIVE');
      expect(detailJson.approval.payloadSummary.instruction).toBeTruthy();
      expect(Array.isArray(detailJson.approval.payloadSummary.agentNames)).toBe(true);
      expect(Array.isArray(detailJson.approval.payloadSummary.selectedTools)).toBe(true);
      expect(Array.isArray(detailJson.approval.payloadSummary.engines)).toBe(true);
      expect(detailJson.linkedTask?.status).toBe('WAITING_APPROVAL');

      // 4. Missing approval returns 404; invalid decision returns 400
      const missingRes = await fetch(`${base}/approvals/apr-does-not-exist`);
      expect(missingRes.status).toBe(404);
      const missingResolveRes = await fetch(`${base}/approvals/apr-does-not-exist/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'rejected' }),
      });
      expect(missingResolveRes.status).toBe(404);
      const invalidRes = await fetch(`${base}/approvals/${encodeURIComponent(approvalId)}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'maybe' }),
      });
      expect(invalidRes.status).toBe(400);

      // 5. Reject explicitly -> approval rejected & linked task CANCELLED
      const rejectRes = await fetch(`${base}/approvals/${encodeURIComponent(approvalId)}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'rejected' }),
      });
      expect(rejectRes.status).toBe(200);
      const rejectJson = (await rejectRes.json()) as {
        ok: boolean;
        approval: { id: string; status: string };
        linkedTask: { id: string; status: string } | null;
      };
      expect(rejectJson.ok).toBe(true);
      expect(rejectJson.approval.status).toBe('rejected');
      expect(rejectJson.linkedTask?.status).toBe('CANCELLED');

      // 6. Double-resolve returns 409 Conflict
      const doubleRejectRes = await fetch(`${base}/approvals/${encodeURIComponent(approvalId)}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' }),
      });
      expect(doubleRejectRes.status).toBe(409);

      // 7. Re-executing with a rejected approvalId MUST stay blocked
      const retryBlockedRes = await fetch(`${base}/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          instruction: 'modifica la configuración de seguridad y revisa credenciales del workspace',
          approvalId,
        }),
      });
      const retryBlockedJson = (await retryBlockedRes.json()) as { ok: boolean; status: string };
      expect(retryBlockedJson.ok).toBe(false);
      expect(retryBlockedJson.status).toBe('WAITING_APPROVAL');

      // 8. Verify SSE received approval & task_update events and audit event recorded
      await new Promise((r) => setTimeout(r, 80));
      const ssePayload = sseEvents.join('');
      expect(ssePayload).toContain('event: approval');
      expect(ssePayload).toContain('event: task_update');

      const audits = hub.verifier.listAuditEvents('local', 20);
      expect(audits.some((e) => e.decision === 'denied' && e.redactedPayload?.approvalId === approvalId)).toBe(true);

      sseAbort.abort();
      await pumpSse;
    } finally {
      sseAbort.abort();
      await close();
    }
  });

  it('[REAL] flujo de aprobación explícita NO auto-ejecuta y aplica compuerta de un solo uso', async () => {
    const dataDir = makeTempDir('minato-apr-approve-data-');
    const wsRoot = makeTempDir('minato-apr-approve-ws-');
    const { hub } = createTestHub(dataDir, wsRoot);
    const { base, close } = await startTestServer(hub);

    try {
      const execRes = await fetch(`${base}/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          instruction: 'elimina archivos temporales de seguridad del workspace',
        }),
      });
      const execJson = (await execRes.json()) as {
        ok: boolean;
        status: string;
        taskId: string;
        pendingApprovalId?: string;
      };
      expect(execJson.status).toBe('WAITING_APPROVAL');
      const approvalId = execJson.pendingApprovalId!;

      // Explicit approve via HTTP
      const approveRes = await fetch(`${base}/approvals/${encodeURIComponent(approvalId)}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' }),
      });
      expect(approveRes.status).toBe(200);
      const approveJson = (await approveRes.json()) as {
        ok: boolean;
        approval: { id: string; status: string };
        linkedTask: { id: string; status: string; resultSummary?: string } | null;
      };
      expect(approveJson.ok).toBe(true);
      expect(approveJson.approval.status).toBe('approved');
      // MUST NOT auto-execute: task stays WAITING_APPROVAL until user triggers execution
      expect(approveJson.linkedTask?.status).toBe('WAITING_APPROVAL');
      expect(approveJson.linkedTask?.resultSummary || '').toContain('pendiente de ejecución explícita');

      // Re-resolving returns 409
      const reResolveRes = await fetch(`${base}/approvals/${encodeURIComponent(approvalId)}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'rejected' }),
      });
      expect(reResolveRes.status).toBe(409);

      // Single-use gate: wrong owner or wrong category rejected
      expect(hub.permissions.consumeApprovedRequest(approvalId, 'other-owner', 'security_config')).toBe(false);
      expect(hub.permissions.consumeApprovedRequest(approvalId, 'local', 'desktop_input')).toBe(false);

      // First valid consume succeeds; second replay fails closed
      expect(hub.permissions.consumeApprovedRequest(approvalId, 'local', 'security_config')).toBe(true);
      expect(hub.permissions.consumeApprovedRequest(approvalId, 'local', 'security_config')).toBe(false);

      // Audit event recorded as allowed
      const audits = hub.verifier.listAuditEvents('local', 20);
      expect(audits.some((e) => e.decision === 'allowed' && e.redactedPayload?.approvalId === approvalId)).toBe(true);
    } finally {
      await close();
    }
  });
});
