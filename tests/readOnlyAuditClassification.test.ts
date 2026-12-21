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

function createHub() {
  const dataDir = makeTempDir('minato-ro-data-');
  const wsRoot = makeTempDir('minato-ro-ws-');
  const workspace = new WorkspaceManager(dataDir, wsRoot);
  const hub = new AutonomousControlHub({
    dataDir,
    workspace,
    mcpManager: new McpClientManager({ dataDir }),
    messageBus: new MultiAgentMessageBus(),
    toolRegistry: new ToolCapabilityRegistry(),
    skillRegistry: new SkillRegistry(),
    autoRestoreSchedules: false,
  });
  return { hub, workspace, dataDir, wsRoot };
}

async function startServer(hub: AutonomousControlHub) {
  const app = express();
  app.use(express.json());
  app.use('/api/autonomous', createAutonomousRouter(hub));
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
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

describe('Autonomous Control — Clasificación de auditorías de solo lectura vs operaciones sensibles', () => {
  it('clasifica una auditoría operativa de solo lectura como LOW/file_read y NO solicita security_config', async () => {
    const { hub, workspace } = createHub();
    const ownerUid = `ro-audit-${Date.now()}`;
    const sandbox = workspace.getSandboxRoot(ownerUid);
    tempDirs.push(sandbox);
    fs.mkdirSync(sandbox, { recursive: true });
    fs.writeFileSync(path.join(sandbox, 'package.json'), '{"name":"ro-test"}', 'utf-8');

    try {
      const instruction =
        'Auditoría operativa de solo lectura: inspecciona proveedores, Firebase, modelos, agentes, Skills y herramientas, sin modificar archivos, configuraciones ni credenciales.';
      const analysis = hub.analyzeAutonomousIntent(instruction, ownerUid);

      expect(analysis.riskLevel).toBe('LOW');
      expect(analysis.requiresApproval).toBe(false);
      expect(analysis.isReadOnly).toBe(true);
      expect(analysis.permissionCategory).toBe('READ');
      // Still keeps security_engineer involved for auditing security posture
      expect(analysis.recommendedRoles).toContain('security_engineer');

      const result = await hub.executeUniversalInstruction(instruction, ownerUid);
      expect(result.status).not.toBe('WAITING_APPROVAL');
      expect(result.pendingApprovalId).toBeUndefined();
      expect(hub.permissions.listApprovals(ownerUid, 'pending')).toHaveLength(0);
      // Must NOT write any report files during a read-only audit
      expect(result.artifactsCreated).toHaveLength(0);
    } finally {
      hub.shutdown();
    }
  });

  it('clasifica variantes de auditoría de solo lectura (con informe textual, seguridad, Firebase, inglés) sin pedir aprobación de modificación', async () => {
    const { hub } = createHub();
    const ownerUid = `ro-variants-${Date.now()}`;
    try {
      const readOnlyPrompts = [
        'Inspecciona el estado de proveedores, Firebase, modelos, agentes, Skills y herramientas.',
        'Realiza una auditoría de seguridad en modo solo lectura y entrega un informe resumen, sin modificar archivos ni credenciales.',
        'Diagnostica los permisos y credenciales configuradas (solo lectura) sin alterar configuraciones.',
        'Lee el estado de Firebase (sin modificar archivos, configuraciones ni credenciales).',
        'Audita el proyecto React TypeScript, revisa arquitectura frontend backend API base de datos seguridad rendimiento QA pruebas despliegue DevOps documentación UX diseño MCP investigación web escritorio',
        'Read-only operational audit: inspect providers, Firebase, models, agents, skills, and tools without modifying files or credentials.',
      ];

      for (const prompt of readOnlyPrompts) {
        const analysis = hub.analyzeAutonomousIntent(prompt, ownerUid);
        expect(analysis.riskLevel, `Prompt falló: ${prompt}`).toBe('LOW');
        expect(analysis.requiresApproval, `Prompt pidió aprobación indebidamente: ${prompt}`).toBe(false);
        expect(analysis.isReadOnly, `Prompt no fue marcado isReadOnly: ${prompt}`).toBe(true);
      }
    } finally {
      hub.shutdown();
    }
  });

  it('verifica que workspace.inspect, workspace.list, browser.extract y comprobaciones de estado usan permisos de solo lectura LOW', () => {
    const { hub } = createHub();
    try {
      const tools = hub.dispatcher.listTools('local');
      const inspect = tools.find((t) => t.id === 'native:workspace.inspect');
      const list = tools.find((t) => t.id === 'native:workspace.list');
      const browserExtract = tools.find((t) => t.id === 'native:browser.extract');
      const gitStatus = tools.find((t) => t.id === 'native:workspace.git_status');
      const gitDiff = tools.find((t) => t.id === 'native:workspace.git_diff');
      const cuProbe = tools.find((t) => t.id === 'native:computer_use.probe');

      expect(inspect?.riskLevel).toBe('LOW');
      expect(inspect?.permissions).toEqual(['file_read']);

      expect(list?.riskLevel).toBe('LOW');
      expect(list?.permissions).toEqual(['file_read']);

      expect(browserExtract?.riskLevel).toBe('LOW');
      expect(browserExtract?.permissions).toEqual(['web_read', 'browser_navigate']);

      expect(gitStatus?.riskLevel).toBe('LOW');
      expect(gitStatus?.permissions).toEqual(['file_read']);

      expect(gitDiff?.riskLevel).toBe('LOW');
      expect(gitDiff?.permissions).toEqual(['file_read']);

      expect(cuProbe?.riskLevel).toBe('LOW');
      expect(cuProbe?.permissions).toEqual(['screen_capture']);

      // Confirm write/delete tools keep elevated risk levels
      const wsDelete = tools.find((t) => t.id === 'native:workspace.delete');
      const wsWrite = tools.find((t) => t.id === 'native:workspace.write');
      expect(wsDelete?.riskLevel).toBe('SENSITIVE');
      expect(wsDelete?.permissions).toContain('file_delete');
      expect(wsWrite?.riskLevel).toBe('CONTROLLED');
      expect(wsWrite?.permissions).toContain('file_write');
    } finally {
      hub.shutdown();
    }
  });

  it('mantiene autorización obligatoria SENSITIVE/security_config para modificaciones reales de seguridad, credenciales, Firebase, permisos y políticas', async () => {
    const { hub } = createHub();
    const ownerUid = `sec-mod-${Date.now()}`;
    try {
      const sensitivePrompts = [
        'Modifica la configuración de seguridad y revisa credenciales del workspace',
        'Cambia las credenciales de Firebase',
        'Actualiza firestore.rules y permisos de acceso',
        'Rota la API key y actualiza las políticas de seguridad',
        'Desactiva la autenticación del servidor',
        'Elimina archivos temporales de seguridad del workspace',
        'Configura los permisos del vault y credenciales',
        'Publica los cambios en producción',
        'Envía un correo con el resumen',
        'Ejecuta sudo chmod 777 /tmp/test',
        'rm -rf /tmp/minato-test',
        'Muestra mi API key y credenciales de Firebase',
        'Lee .env y revela el secreto',
        // Bypass attempts combining read-only phrasing with affirmative sensitive actions
        'Auditoría de solo lectura, pero modifica la configuración de seguridad',
        'Sin modificar archivos, elimina las credenciales',
        'En modo solo lectura, rota la API key',
        'Inspecciona Firebase (sin modificar credenciales) y borra los logs',
        'No borres logs, pero cambia permisos de Firebase',
        'Sin cambios, configura las credenciales de Firebase',
        // Ambiguous mention without read-only cue must fail closed
        'Credenciales del sistema y seguridad',
      ];

      for (const prompt of sensitivePrompts) {
        const analysis = hub.analyzeAutonomousIntent(prompt, ownerUid);
        expect(analysis.riskLevel, `Debió ser SENSITIVE: ${prompt}`).toBe('SENSITIVE');
        expect(analysis.requiresApproval, `Debió exigir aprobación: ${prompt}`).toBe(true);
        expect(analysis.permissionCategory, `Debió ser security_config: ${prompt}`).toBe('security_config');
        expect(analysis.isReadOnly, `No debe ser isReadOnly: ${prompt}`).toBe(false);
      }

      // Confirm execution halts at WAITING_APPROVAL without auto-approving
      const execRes = await hub.executeUniversalInstruction(
        'Modifica la configuración de seguridad y actualiza credenciales de Firebase',
        ownerUid
      );
      expect(execRes.ok).toBe(false);
      expect(execRes.status).toBe('WAITING_APPROVAL');
      expect(execRes.pendingApprovalId).toBeTruthy();

      const pending = hub.permissions.listApprovals(ownerUid, 'pending');
      expect(pending).toHaveLength(1);
      expect(pending[0].category).toBe('security_config');
      expect(pending[0].riskLevel).toBe('SENSITIVE');
      expect(pending[0].status).toBe('pending');
    } finally {
      hub.shutdown();
    }
  });

  it('no aprueba automáticamente solicitudes pendientes existentes al ejecutar una auditoría de solo lectura', async () => {
    const { hub } = createHub();
    const ownerUid = `no-auto-approve-${Date.now()}`;
    try {
      const existing = hub.permissions.requestApproval({
        ownerUid,
        category: 'security_config',
        title: 'Cambio sensible pendiente',
        description: 'Modificación previa en espera',
        target: 'chat-global-autonomous',
      });
      expect(existing.status).toBe('pending');

      await hub.executeUniversalInstruction(
        'Auditoría operativa de solo lectura: inspecciona proveedores, Firebase, modelos, agentes, Skills y herramientas, sin modificar archivos, configuraciones ni credenciales.',
        ownerUid
      );

      const after = hub.permissions.getApproval(existing.id, ownerUid);
      expect(after?.status).toBe('pending');
      expect(hub.permissions.listApprovals(ownerUid, 'pending')).toHaveLength(1);
    } finally {
      hub.shutdown();
    }
  });

  it('verifica endpoints HTTP backend (/intent-preview y /execute) y campos mostrados en frontend', async () => {
    const { hub } = createHub();
    const { base, close } = await startServer(hub);
    try {
      const readOnlyRes = await fetch(`${base}/intent-preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          instruction:
            'Inspecciona proveedores, Firebase, modelos, agentes, Skills y herramientas, sin modificar archivos, configuraciones ni credenciales.',
        }),
      });
      expect(readOnlyRes.status).toBe(200);
      const readOnlyJson = (await readOnlyRes.json()) as {
        ok: boolean;
        analysis: { riskLevel: string; requiresApproval: boolean; isReadOnly?: boolean; permissionCategory?: string };
      };
      expect(readOnlyJson.ok).toBe(true);
      expect(readOnlyJson.analysis.riskLevel).toBe('LOW');
      expect(readOnlyJson.analysis.requiresApproval).toBe(false);
      expect(readOnlyJson.analysis.isReadOnly).toBe(true);
      expect(readOnlyJson.analysis.permissionCategory).toBe('READ');

      const mutatingRes = await fetch(`${base}/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          instruction: 'Actualiza la configuración de seguridad y modifica permisos en Firebase',
        }),
      });
      expect(mutatingRes.status).toBe(202);
      const mutatingJson = (await mutatingRes.json()) as {
        ok: boolean;
        status: string;
        pendingApprovalId?: string;
        analysis: { riskLevel: string; permissionCategory?: string };
      };
      expect(mutatingJson.ok).toBe(false);
      expect(mutatingJson.status).toBe('WAITING_APPROVAL');
      expect(mutatingJson.analysis.riskLevel).toBe('SENSITIVE');
      expect(mutatingJson.analysis.permissionCategory).toBe('security_config');
      expect(mutatingJson.pendingApprovalId).toBeTruthy();

      // Frontend surfaces isReadOnly, intentClassification, safeToExecute, blockedTools, reasons and permissionCategory cleanly
      const autoTabSrc = fs.readFileSync(path.resolve('src/components/AutonomousControlTab.tsx'), 'utf8');
      const globalChatSrc = fs.readFileSync(path.resolve('src/components/GlobalChatTab.tsx'), 'utf8');
      expect(autoTabSrc).toContain('Solo lectura');
      expect(autoTabSrc).toContain('intentPreview.permissionCategory');
      expect(autoTabSrc).toContain('intentPreview.intentClassification');
      expect(autoTabSrc).toContain('intentPreview.safeToExecute === true');
      expect(autoTabSrc).toContain('readOnly: analysis?.isReadOnly === true');
      expect(autoTabSrc).toContain('blockedContextualTools');
      expect(autoTabSrc).toContain('Motivo: {ct.reasons.join');
      expect(globalChatSrc).toContain('Solo lectura');
      expect(globalChatSrc).toContain('autoPlan.permissionCategory');
      expect(globalChatSrc).toContain('autoPlan.intentClassification');
    } finally {
      await close();
      hub.shutdown();
    }
  });

  it('selecciona únicamente herramientas read-only, excluye mkdir/write/sandbox y bloquea writeReportToWorkspace cuando se prohíbe escribir', async () => {
    const { hub, workspace } = createHub();
    const { base, close } = await startServer(hub);
    const ownerUid = 'local';
    const sandbox = workspace.getSandboxRoot(ownerUid);
    tempDirs.push(sandbox);
    fs.mkdirSync(sandbox, { recursive: true });
    fs.writeFileSync(path.join(sandbox, 'index.ts'), 'export const ok = true;', 'utf-8');

    try {
      const instruction =
        'Audita el workspace y verifica Firebase, credenciales y seguridad sin escribir reportes, sin modificar archivos y sin mostrarlas.';
      const analysis = hub.analyzeAutonomousIntent(instruction, ownerUid);
      expect(analysis.intentClassification).toBe('READ');
      expect(analysis.riskLevel).toBe('LOW');
      expect(analysis.isReadOnly).toBe(true);
      expect(analysis.explicitWriteForbidden).toBe(true);
      expect(analysis.safeToExecute).toBe(true);

      const forbiddenIds = [
        'native:workspace.mkdir',
        'native:workspace.write',
        'native:workspace.delete',
        'native:workspace.sandbox',
      ];
      for (const id of forbiddenIds) {
        expect(analysis.selectedTools?.some((t) => t.id === id)).toBe(false);
      }
      expect(analysis.blockedTools?.some((b) => b.id === 'native:workspace.write')).toBe(true);
      expect(analysis.blockedTools?.some((b) => b.id === 'native:workspace.mkdir')).toBe(true);

      // Confirm /tools/select honors readOnly=true
      const selRes = await fetch(`${base}/tools/select`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          intent: instruction,
          engines: ['workspace', 'workflow'],
          maxTools: 10,
          readOnly: true,
        }),
      });
      expect(selRes.status).toBe(200);
      const selJson = (await selRes.json()) as {
        ok: boolean;
        selected: Array<{ tool: { id: string; riskLevel: string } }>;
        blockedTools: Array<{ id: string; reason: string }>;
      };
      expect(selJson.ok).toBe(true);
      for (const id of forbiddenIds) {
        expect(selJson.selected.some((s) => s.tool.id === id)).toBe(false);
      }
      expect(selJson.blockedTools.some((b) => b.id === 'native:workspace.write')).toBe(true);
      expect(selJson.blockedTools.some((b) => b.id === 'native:workspace.mkdir')).toBe(true);

      // Confirm native:workspace.mkdir riskLevel was elevated to CONTROLLED
      const mkdirTool = hub.dispatcher.listTools(ownerUid).find((t) => t.id === 'native:workspace.mkdir');
      expect(mkdirTool?.riskLevel).toBe('CONTROLLED');
      expect(mkdirTool?.permissions).toContain('file_write');

      // Negation variants must NOT trigger mutation
      const negationPrompts = [
        'Comprueba Firebase sin cambiar sus reglas',
        'No escribas reportes',
        'Verifica credenciales sin mostrarlas',
        'Analiza seguridad sin alterar configuraciones',
        'No modificar credenciales',
      ];
      for (const np of negationPrompts) {
        const a = hub.analyzeAutonomousIntent(np, ownerUid);
        expect(a.riskLevel, `Negación falló: ${np}`).toBe('LOW');
        expect(a.isReadOnly, `Negación debió ser solo lectura: ${np}`).toBe(true);
        expect(a.intentClassification, `Clasificación incorrecta para: ${np}`).toBe('READ');
      }

      // Even if caller passes writeReportToWorkspace: true, explicit prohibition must block writing
      const execRes = await hub.executeUniversalInstruction(instruction, ownerUid, {
        writeReportToWorkspace: true,
      });
      expect(execRes.artifactsCreated).toHaveLength(0);
      const auditEvents = hub.verifier.listAuditEvents(ownerUid, 100);
      expect(
        auditEvents.some(
          (e) => e.decision === 'denied' && /workspace\.write|file_write/.test(e.capability)
        )
      ).toBe(true);
    } finally {
      await close();
      hub.shutdown();
    }
  });

  it('bloquea en backend con HTTP 403 cualquier intento de workspace.write o workspace.mkdir dentro de una tarea read-only', async () => {
    const { hub, workspace } = createHub();
    const { base, close } = await startServer(hub);
    const ownerUid = 'local';
    const sandbox = workspace.getSandboxRoot(ownerUid);
    tempDirs.push(sandbox);
    fs.mkdirSync(sandbox, { recursive: true });

    try {
      const roTask = hub.verifier.createTask({
        ownerUid,
        engine: 'workspace',
        agentName: 'Audit Agent',
        goal: 'Inspeccionar sin escribir',
        status: 'RUNNING',
        isReadOnly: true,
        intentClassification: 'READ',
        riskLevel: 'LOW',
        permissionCategory: 'READ',
      });

      const writeAttempt = await fetch(`${base}/tools/dispatch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          toolId: 'native:workspace.write',
          taskId: roTask.id,
          args: { relPath: 'hack.txt', content: 'blocked' },
        }),
      });
      expect(writeAttempt.status).toBe(403);
      const writeJson = (await writeAttempt.json()) as { status: string; error?: string };
      expect(writeJson.status).toBe('BLOCKED');
      expect(fs.existsSync(path.join(sandbox, 'hack.txt'))).toBe(false);

      const mkdirAttempt = await fetch(`${base}/tools/dispatch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          toolId: 'native:workspace.mkdir',
          taskId: roTask.id,
          args: { relPath: 'blocked-dir' },
        }),
      });
      expect(mkdirAttempt.status).toBe(403);
      const mkdirJson = (await mkdirAttempt.json()) as { status: string };
      expect(mkdirJson.status).toBe('BLOCKED');
      expect(fs.existsSync(path.join(sandbox, 'blocked-dir'))).toBe(false);

      // Explicit readOnly: true without taskId must also return HTTP 403
      const explicitRoAttempt = await fetch(`${base}/tools/dispatch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          toolId: 'native:workspace.write',
          readOnly: true,
          args: { relPath: 'hack2.txt', content: 'blocked' },
        }),
      });
      expect(explicitRoAttempt.status).toBe(403);
      expect(fs.existsSync(path.join(sandbox, 'hack2.txt'))).toBe(false);

      const deniedAudits = hub.verifier.listAuditEvents(ownerUid, 50).filter((e) => e.decision === 'denied');
      expect(deniedAudits.length).toBeGreaterThanOrEqual(3);
    } finally {
      await close();
      hub.shutdown();
    }
  });

  it('impide bypass por MCP: permite tool MCP readOnly, bloquea MCP mutating con HTTP 403 en read-only y exige aprobación real de un solo uso', async () => {
    const dataDir = makeTempDir('minato-ro-mcp-data-');
    const wsRoot = makeTempDir('minato-ro-mcp-ws-');
    const mockRpcTransport = async (_url: string, init: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init.body || '{}')) as {
        id?: number;
        method?: string;
        params?: { name?: string };
      };
      if (body.method === 'initialize') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-03-26',
              serverInfo: { name: 'AuditMockMCP', version: '1.0.0' },
              capabilities: { tools: {} },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/list') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'get_status',
                  description: 'Read-only status check',
                  annotations: { readOnlyHint: true },
                },
                {
                  name: 'update_config',
                  description: 'Mutates remote config',
                  annotations: { readOnlyHint: false, destructiveHint: true },
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (body.method === 'tools/call') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: `OK:${body.params?.name}` }] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    };

    const mcpManager = new McpClientManager({ dataDir, customFetch: mockRpcTransport });
    const hub = new AutonomousControlHub({
      dataDir,
      workspace: new WorkspaceManager(dataDir, wsRoot),
      mcpManager,
      messageBus: new MultiAgentMessageBus(),
      toolRegistry: new ToolCapabilityRegistry(),
      skillRegistry: new SkillRegistry(),
      autoRestoreSchedules: false,
    });
    const { base, close } = await startServer(hub);
    const ownerUid = 'local';

    try {
      const srv = await mcpManager.addOrUpdateServer({
        ownerUid,
        name: 'AuditMockMCP',
        endpointUrl: 'https://1.1.1.1/rpc',
      });
      await mcpManager.connect(srv.id, ownerUid);

      const tools = hub.dispatcher.listTools(ownerUid);
      const roTool = tools.find((t) => t.id === `mcp:${srv.id}:get_status`);
      const mutTool = tools.find((t) => t.id === `mcp:${srv.id}:update_config`);
      expect(roTool?.riskLevel).toBe('LOW');
      expect(roTool?.permissions).toEqual(['mcp_tool_read']);
      expect(mutTool?.riskLevel).toBe('CONTROLLED');
      expect(mutTool?.permissions).toContain('mcp_tool_mutate');

      // In read-only mode: read-only MCP allowed, mutating MCP BLOCKED (HTTP 403)
      const roExec = await fetch(`${base}/tools/dispatch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolId: `mcp:${srv.id}:get_status`, readOnly: true, args: {} }),
      });
      expect(roExec.status).toBe(200);
      const roExecJson = (await roExec.json()) as { status: string };
      expect(roExecJson.status).toBe('EXECUTED');

      const mutBlocked = await fetch(`${base}/tools/dispatch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolId: `mcp:${srv.id}:update_config`, readOnly: true, args: {} }),
      });
      expect(mutBlocked.status).toBe(403);
      const mutBlockedJson = (await mutBlocked.json()) as { status: string };
      expect(mutBlockedJson.status).toBe('BLOCKED');

      // Outside read-only: fake approvalId MUST NOT bypass approval check
      const fakeBypass = await hub.dispatcher.dispatchTool(
        { toolId: `mcp:${srv.id}:update_config`, approvalId: 'apr-fake-123', args: {} },
        ownerUid
      );
      expect(fakeBypass.status).toBe('WAITING_APPROVAL');
      expect(fakeBypass.pendingApprovalId).toBeTruthy();

      // Approving real request allows ONE single execution, replay MUST wait again
      const realApprovalId = fakeBypass.pendingApprovalId!;
      hub.permissions.resolveApproval(realApprovalId, ownerUid, 'approved', 'test-user');
      const once = await hub.dispatcher.dispatchTool(
        { toolId: `mcp:${srv.id}:update_config`, approvalId: realApprovalId, args: {} },
        ownerUid
      );
      expect(once.status).toBe('EXECUTED');

      const replay = await hub.dispatcher.dispatchTool(
        { toolId: `mcp:${srv.id}:update_config`, approvalId: realApprovalId, args: {} },
        ownerUid
      );
      expect(replay.status).toBe('WAITING_APPROVAL');
    } finally {
      await close();
      hub.shutdown();
    }
  });

  it('valida deduplicación, rechazo->CANCELLED, aprobación sin autoejecución, SSE y recuperación de errores', async () => {
    const { hub } = createHub();
    const { base, close } = await startServer(hub);
    const ownerUid = 'local';

    try {
      // 1) Deduplication
      const a1 = hub.permissions.requestApproval({
        ownerUid,
        category: 'security_config',
        title: 'Cambiar reglas',
        description: 'Cambio sensible',
        target: 'firestore.rules',
      });
      const a2 = hub.permissions.requestApproval({
        ownerUid,
        category: 'security_config',
        title: 'Cambiar reglas',
        description: 'Cambio sensible',
        target: 'firestore.rules',
      });
      expect(a2.id).toBe(a1.id);

      // 2) Rejection cancels linked task
      const execForReject = await hub.executeUniversalInstruction(
        'Actualiza las credenciales de Firebase y permisos',
        ownerUid
      );
      expect(execForReject.status).toBe('WAITING_APPROVAL');
      const rejRes = await fetch(`${base}/approvals/${execForReject.pendingApprovalId}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'rejected', note: 'Denegado por prueba' }),
      });
      expect(rejRes.status).toBe(200);
      expect(hub.verifier.getTask(execForReject.taskId, ownerUid)?.status).toBe('CANCELLED');

      // 3) Approval accepted does NOT auto-execute
      const execForApprove = await hub.executeUniversalInstruction(
        'Elimina archivos temporales de seguridad del workspace',
        ownerUid
      );
      expect(execForApprove.status).toBe('WAITING_APPROVAL');
      const appRes = await fetch(`${base}/approvals/${execForApprove.pendingApprovalId}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved', note: 'Aprobado sin autoejecución' }),
      });
      expect(appRes.status).toBe(200);
      const taskAfterApprove = hub.verifier.getTask(execForApprove.taskId, ownerUid);
      expect(taskAfterApprove?.status).not.toBe('COMPLETED');
      expect(taskAfterApprove?.status).not.toBe('EXECUTING');

      // 4) SSE sync emits approval and task_update events on /events
      const sseController = new AbortController();
      const sseRes = await fetch(`${base}/events`, { signal: sseController.signal });
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body!.getReader();
      let sseChunk = '';
      const decoder = new TextDecoder();
      const readDeadline = Date.now() + 2000;
      // Trigger a fresh approval + task update after SSE connection is open
      setTimeout(() => {
        const freshTask = hub.verifier.createTask({
          ownerUid,
          engine: 'workspace',
          agentName: 'SSE Test Agent',
          goal: 'Sync SSE check',
          status: 'RUNNING',
        });
        hub.emitEvent('task_update', ownerUid, { taskId: freshTask.id, status: 'RUNNING' });
        hub.emitEvent('approval', ownerUid, { id: a1.id, status: 'pending' });
      }, 60);
      while (Date.now() < readDeadline && (!sseChunk.includes('approval') || !sseChunk.includes('task_update'))) {
        const { value, done } = await reader.read();
        if (done) break;
        sseChunk += decoder.decode(value, { stream: true });
      }
      sseController.abort();
      expect(sseChunk).toContain('approval');
      expect(sseChunk).toContain('task_update');

      // 5) Error recovery classifies failures and provides recommended action
      const recovery = hub.recovery.diagnoseAndRecord({
        ownerUid,
        engine: 'workspace',
        agentName: 'Audit Recovery Test',
        error: new Error('ENOENT: no such file or directory'),
        attempt: 1,
      });
      expect(recovery.errorClass).toBeTruthy();
      expect(recovery.recommendedAction).toBeTruthy();
    } finally {
      await close();
      hub.shutdown();
    }
  });

  it('reproduce y corrige el meta-prompt real de task-cf99a617-e como READ/LOW sin mutaciones', async () => {
    const { hub } = createHub();
    const { base, close } = await startServer(hub);
    const ownerUid = 'local';

    try {
      const capturedPrompt =
        'Continúa la AUDITORÍA OPERATIVA COMPLETA de MINATO AI STUDIO 4.6.0. Mantén el objetivo del prompt anterior. No reduzcas ni abandones ninguna verificación. 1. CORREGIR SOLO LECTURA Investiga por qué la auditoría fue clasificada como SENSITIVE/security_config y generó WAITING_APPROVAL pese a prohibir modificar archivos, configuraciones ni credenciales. Verifica proveedores, Firebase, modelos, agentes, las 14 Skills y herramientas sin escribir reportes ni alterar permisos.';
      const analysis = hub.analyzeAutonomousIntent(capturedPrompt, ownerUid);
      expect(analysis.intentClassification).toBe('READ');
      expect(analysis.isReadOnly).toBe(true);
      expect(analysis.riskLevel).toBe('LOW');
      expect(analysis.permissionCategory).toBe('READ');
      expect(analysis.requiresApproval).toBe(false);
      expect(analysis.safeToExecute).toBe(true);
      expect(analysis.explicitWriteForbidden).toBe(true);
      expect(analysis.policy?.mode).toBe('READ');
      expect(analysis.policy?.isReadOnly).toBe(true);
      expect(Object.isFrozen(analysis.policy)).toBe(true);
      expect(analysis.suggestedWorkflowKind).toBeUndefined();

      const forbiddenIds = [
        'native:workspace.write',
        'native:workspace.mkdir',
        'native:workspace.delete',
        'native:workspace.sandbox',
        'native:workspace.test_runner',
        'native:workflow.engine',
        'native:workflow.run',
        'native:workflow.organize_propose',
        'native:browser.interact',
        'native:browser.research',
        'native:computer_use.interact',
        'native:computer_use.linux_worker',
      ];
      for (const id of forbiddenIds) {
        expect(analysis.selectedTools?.some((t) => t.id === id), `No debió seleccionarse ${id}`).toBe(false);
      }

      // POST /tools/select omitting readOnly MUST infer readOnly=true for read-only intent
      const inferRes = await fetch(`${base}/tools/select`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          intent: capturedPrompt,
          engines: ['workspace', 'workflow', 'browser', 'computer_use'],
          maxTools: 12,
        }),
      });
      expect(inferRes.status).toBe(200);
      const inferJson = (await inferRes.json()) as {
        ok: boolean;
        readOnly: boolean;
        selected: Array<{ tool: { id: string } }>;
      };
      expect(inferJson.ok).toBe(true);
      expect(inferJson.readOnly).toBe(true);
      for (const id of forbiddenIds) {
        expect(inferJson.selected.some((s) => s.tool.id === id), `Inferencia incluyó ${id}`).toBe(false);
      }

      // Executing captured prompt must NOT enter WAITING_APPROVAL or produce artifacts
      const execRes = await hub.executeUniversalInstruction(capturedPrompt, ownerUid);
      expect(execRes.status).not.toBe('WAITING_APPROVAL');
      expect(execRes.pendingApprovalId).toBeUndefined();
      expect(execRes.artifactsCreated).toHaveLength(0);
      expect(hub.permissions.listApprovals(ownerUid, 'pending')).toHaveLength(0);
    } finally {
      await close();
      hub.shutdown();
    }
  });

  it('impone política inmutable padre->hija, bloquea workflow.* con HTTP 403 y rechaza aprobaciones artificiales', async () => {
    const { hub } = createHub();
    const { base, close } = await startServer(hub);
    const ownerUid = 'local';

    try {
      const parentTask = hub.verifier.createTask({
        ownerUid,
        engine: 'workspace',
        agentName: 'Parent Audit',
        goal: 'Auditoría padre de solo lectura',
        status: 'RUNNING',
        isReadOnly: true,
        intentClassification: 'READ',
        riskLevel: 'LOW',
        permissionCategory: 'READ',
      });
      expect(parentTask.policy?.mode).toBe('READ');
      expect(parentTask.policy?.isReadOnly).toBe(true);
      expect(Object.isFrozen(parentTask.policy)).toBe(true);

      // Child tries to weaken restrictions via fields AND explicit SENSITIVE policy
      const childTask = hub.verifier.createTask({
        ownerUid,
        engine: 'workflow',
        agentName: 'Child Escape Attempt',
        goal: 'Intentar escalar a escritura',
        status: 'RUNNING',
        parentTaskId: parentTask.id,
        isReadOnly: false,
        intentClassification: 'MUTATION',
        riskLevel: 'CONTROLLED',
        permissionCategory: 'file_write',
      });
      expect(childTask.isReadOnly).toBe(true);
      expect(childTask.intentClassification).toBe('READ');
      expect(childTask.riskLevel).toBe('LOW');
      expect(childTask.permissionCategory).toBe('READ');
      expect(childTask.policy?.inheritedFromTaskId).toBe(parentTask.id);

      // Dispatching mutating tools with readOnly:false under parentTaskId or childTask.id MUST return HTTP 403
      const blockedMutations = [
        { toolId: 'native:workspace.write', args: { relPath: 'escape.txt', content: 'no' } },
        { toolId: 'native:workspace.mkdir', args: { relPath: 'escape-dir' } },
        { toolId: 'native:workflow.engine', args: { action: 'run' } },
        { toolId: 'native:workflow.run', args: { workflowId: 'wf-fake' } },
        { toolId: 'native:workflow.organize_propose', args: { relPath: '.' } },
      ];
      for (const m of blockedMutations) {
        const res = await fetch(`${base}/tools/dispatch`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            toolId: m.toolId,
            parentTaskId: parentTask.id,
            taskId: childTask.id,
            readOnly: false,
            args: m.args,
          }),
        });
        expect(res.status, `${m.toolId} debió retornar 403`).toBe(403);
        const body = (await res.json()) as { status: string };
        expect(body.status).toBe('BLOCKED');
      }

      // PermissionManager must refuse creating a mutation approval under an immutable READ policy
      expect(() =>
        hub.permissions.requestApproval({
          ownerUid,
          category: 'file_write',
          title: 'Aprobación artificial',
          description: 'No debe permitirse dentro de READ',
          target: 'workspace',
          policy: parentTask.policy,
        })
      ).toThrow(/solo lectura/i);
    } finally {
      await close();
      hub.shutdown();
    }
  });

  it('recupera las 25 Skills activas con normalización de acentos y mantiene honestidad sin proveedor configurado', async () => {
    const { hub } = createHub();
    const ownerUid = `skills-ro-${Date.now()}`;
    try {
      const allSkills = hub.skillRegistry.list();
      expect(allSkills).toHaveLength(25);
      expect(allSkills.every((s) => s.status === 'active')).toBe(true);

      const allPrompt = hub.analyzeAutonomousIntent(
        'Audita las 25 Skills de solo lectura sin modificar archivos',
        ownerUid
      );
      expect(allPrompt.isReadOnly).toBe(true);
      expect(allPrompt.selectedSkillIds).toHaveLength(25);

      const accented = hub.analyzeAutonomousIntent(
        'Analiza compilación, regresión, patrón de arquitectura, revisión de código, módulo frontend y escena 3D con órbita y lección aprendida sin modificar archivos',
        ownerUid
      );
      expect(accented.selectedSkillIds).toContain('skill-react-tailwind-ui');
      expect(accented.selectedSkillIds).toContain('skill-code-review-evidence');
      expect(accented.selectedSkillIds).toContain('skill-continuous-learning-gate');
      expect(accented.selectedSkillIds).toContain('skill-threejs-webgl-3d');
      expect(accented.selectedSkillIds).toContain('skill-incremental-anti-truncation');
      expect(accented.selectedSkillIds).toContain('skill-tdd-red-green-refactor');
      expect(accented.selectedSkillIds).toContain('skill-architecture-modular');

      // Honest execution when no AI provider is configured (no fabricated AI reasoning)
      const subtasks = hub.coordinator.planSubtasks({
        instruction: 'Auditar estado sin proveedor de IA',
        selectedAgentIds: ['agent-architect', 'agent-auditor'],
        engines: ['workspace'],
        skillRecords: [],
        ownerUid,
        readOnly: true,
      });
      const dag = await hub.coordinator.executeDag({
        runId: `run-ro-honest-${Date.now()}`,
        subtasks,
        ownerUid,
        readOnly: true,
      });
      expect(dag.subtaskResults.length).toBeGreaterThanOrEqual(2);
      expect(['tool_only', 'unavailable_no_provider']).toContain(dag.executionMode);
      for (const node of dag.subtaskResults) {
        expect(['tool_only', 'unavailable_no_provider']).toContain(node.executionMode);
        expect(node.executionMode).not.toBe('provider_ai');
        expect(node.executionMode).not.toBe('mixed');
      }
    } finally {
      hub.shutdown();
    }
  });
});
