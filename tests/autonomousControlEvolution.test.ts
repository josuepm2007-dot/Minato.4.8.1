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

describe('Autonomous Control Evolution — Scroll, Spacing & Real 4.6.0 Automation', () => {
  it('enforces unbroken vertical scroll chain and Firefox/KDE Plasma 6 scrollbar styles', () => {
    const appSrc = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');
    const cssSrc = fs.readFileSync(path.resolve('src/index.css'), 'utf8');
    const tabSrc = fs.readFileSync(path.resolve('src/components/AutonomousControlTab.tsx'), 'utf8');

    // 1. App.tsx must wrap AutonomousControlTab in h-full min-h-0 matching sibling tabs
    expect(appSrc).toMatch(/activeTab === 'autonomous-control'[\s\S]{0,180}h-full min-h-0[\s\S]{0,120}<AutonomousControlTab/);

    // 2. CSS defines standard Firefox/KDE scrollbar rules and .autonomous-scroll
    expect(cssSrc).toContain('scrollbar-width: thin');
    expect(cssSrc).toContain('.autonomous-scroll');
    expect(cssSrc).toContain('overflow-y: auto');
    expect(cssSrc).toContain('overflow-x: hidden');
    expect(cssSrc).toContain('overscroll-behavior-y: contain');
    expect(cssSrc).toContain('scrollbar-gutter: stable');

    // 3. AutonomousControlTab root scroll container has keyboard & wheel scroll attributes
    expect(tabSrc).toContain('data-testid="autonomous-control-scroll-root"');
    expect(tabSrc).toContain('autonomous-scroll h-full min-h-0 w-full');
    expect(tabSrc).toContain('tabIndex={0}');
    expect(tabSrc).toContain('role="region"');
    expect(tabSrc).toContain('sticky top-0');

    // 4. Coherent spacing system (24-32px sections, 16-20px cards, 18-24px padding)
    expect(tabSrc).toContain('space-y-7');
    expect(tabSrc).toContain('sm:gap-5');
    expect(tabSrc).toContain('p-5 sm:p-6');
  });

  it('connects UI strictly to real MINATO 4.6.0 endpoints with zero fake progress percentages', () => {
    const tabSrc = fs.readFileSync(path.resolve('src/components/AutonomousControlTab.tsx'), 'utf8');
    const receiptSrc = fs.readFileSync(path.resolve('src/components/AutonomousReceiptPanel.tsx'), 'utf8');

    const requiredEndpoints = [
      '/api/autonomous/dashboard',
      '/api/autonomous/approvals',
      '/api/autonomous/intent-preview',
      '/api/autonomous/execute',
      '/api/autonomous/events',
      '/api/autonomous/tools/readiness',
      '/api/autonomous/tools/select',
      '/api/autonomous/tools/executions',
      '/api/autonomous/multiagent/runs',
      '/api/autonomous/skills/lifecycle',
      '/api/autonomous/computer-use/worker-status',
      '/api/autonomous/computer-use/worker-connect',
      '/api/autonomous/tasks',
      '/receipt',
      '/api/status',
    ];
    for (const ep of requiredEndpoints) {
      expect(tabSrc).toContain(ep);
    }

    // Never fabricate random progress or mock percentages
    expect(tabSrc).not.toMatch(/Math\.random\s*\(/);
    expect(receiptSrc).not.toMatch(/Math\.random\s*\(/);
    expect(receiptSrc).toContain('Execution Receipt v{receipt.receiptVersion}');
    expect(receiptSrc).toContain('SIMULADO');
  });

  it('[REAL] serves every Autonomous Control 4.6.0 endpoint wired to the UI with Receipt 3.0 verification', async () => {
    const dataDir = makeTempDir('minato-ac-evo-data-');
    const wsRoot = makeTempDir('minato-ac-evo-ws-');
    const workspace = new WorkspaceManager(dataDir, wsRoot);
    const uid = `u-ac-evo-${Date.now()}`;
    const sandboxRoot = workspace.getSandboxRoot(uid);
    tempDirs.push(sandboxRoot);
    fs.writeFileSync(path.join(sandboxRoot, 'README.md'), '# Test Autonomous Control\n', 'utf8');

    const hub = new AutonomousControlHub({
      dataDir,
      workspace,
      mcpManager: new McpClientManager(dataDir),
      messageBus: new MultiAgentMessageBus(),
      toolRegistry: new ToolCapabilityRegistry(),
      skillRegistry: new SkillRegistry(),
      autoRestoreSchedules: false,
    });

    const app = express();
    app.use(express.json());
    app.use('/api/autonomous', createAutonomousRouter(hub));

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const base = `http://127.0.0.1:${port}/api/autonomous`;

      // 1. Dashboard snapshot
      const dashRes = await fetch(`${base}/dashboard`);
      expect(dashRes.status).toBe(200);
      const dashJson = (await dashRes.json()) as { ok: boolean; snapshot: { engines: unknown } };
      expect(dashJson.ok).toBe(true);
      expect(dashJson.snapshot.engines).toBeDefined();

      // 2. Real tool readiness
      const readRes = await fetch(`${base}/tools/readiness`);
      expect(readRes.status).toBe(200);
      const readJson = (await readRes.json()) as { ok: boolean; tools: Array<{ id: string; readinessState: string }> };
      expect(readJson.ok).toBe(true);
      expect(readJson.tools.length).toBeGreaterThan(0);

      // 3. Intent preview + contextual tool selection
      const intentRes = await fetch(`${base}/intent-preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instruction: 'inspecciona el workspace y revisa archivos' }),
      });
      expect(intentRes.status).toBe(200);
      const intentJson = (await intentRes.json()) as { ok: boolean; analysis: { engines: string[] } };
      expect(intentJson.ok).toBe(true);
      expect(intentJson.analysis.engines).toContain('workspace');

      const selRes = await fetch(`${base}/tools/select`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ intent: 'inspecciona workspace archivos', maxTools: 5 }),
      });
      expect(selRes.status).toBe(200);
      const selJson = (await selRes.json()) as { ok: boolean; selected: Array<{ tool: { id: string }; score: number }> };
      expect(selJson.ok).toBe(true);
      expect(selJson.selected.length).toBeGreaterThan(0);

      // 4. Execute real safe workspace task & retrieve Receipt 3.0
      const execRes = await fetch(`${base}/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instruction: 'inspecciona los archivos del workspace' }),
      });
      expect([200, 202, 400]).toContain(execRes.status);
      const execJson = (await execRes.json()) as { taskId: string; status: string; receipt?: { receiptVersion: string; receiptHash: string } };
      expect(execJson.taskId).toBeTruthy();

      const receiptRes = await fetch(`${base}/tasks/${encodeURIComponent(execJson.taskId)}/receipt`);
      expect(receiptRes.status).toBe(200);
      const receiptJson = (await receiptRes.json()) as {
        ok: boolean;
        receipt: { receiptVersion: string; receiptHash: string; taskId: string };
      };
      expect(receiptJson.ok).toBe(true);
      expect(receiptJson.receipt.receiptVersion).toBe('3.0');
      expect(receiptJson.receipt.taskId).toBe(execJson.taskId);
      expect(receiptJson.receipt.receiptHash.length).toBeGreaterThan(16);

      // 5. Telemetry endpoints
      const [skRes, maRes, wkRes] = await Promise.all([
        fetch(`${base}/skills/lifecycle?limit=10`),
        fetch(`${base}/multiagent/runs?limit=10`),
        fetch(`${base}/computer-use/worker-status`),
      ]);
      expect(skRes.status).toBe(200);
      expect(maRes.status).toBe(200);
      expect(wkRes.status).toBe(200);
    } finally {
      server.close();
    }
  });
});
