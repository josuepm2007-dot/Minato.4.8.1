import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { MinatoEngineeringCore } from '../server/engineering/core.ts';
import type { StructuredBusMessage } from '../server/engineering/types.ts';
import { IntelligenceLogCenter } from '../server/intelligenceLogs.ts';
import type { GlobalOrchestrator } from '../server/orchestrator.ts';
import { createEngineeringRouter } from '../server/routes/engineering.ts';
import { issueSessionToken, requireApiSession } from '../server/security.ts';
import { StudioStore } from '../server/studioStore.ts';
import { UsageTracker } from '../server/usageTracker.ts';
import type { WorkspaceManager } from '../server/workspace.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'minato-eng-iso-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function withServer<T>(
  app: express.Express,
  fn: (baseUrl: string) => Promise<T>
): Promise<T> {
  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
}

describe('/api/engineering/bus & /api/engineering/overview — multi-user isolation', () => {
  it('enforces 401 without session, isolates bus messages, active/paused runs, incidents, and blocks spoofed owners', async () => {
    const baseDir = makeTempDir();
    const core = new MinatoEngineeringCore(path.join(baseDir, 'eng'));
    const studioStore = new StudioStore(path.join(baseDir, 'studio'));
    const usageTracker = new UsageTracker(path.join(baseDir, 'usage'));
    const logs = new IntelligenceLogCenter(path.join(baseDir, 'logs'));

    // Seed bus messages for Alice, Bob, local, and internal system
    const msgAlice = core.bus.publish({
      runId: 'run-alice-1',
      ownerUid: 'uid-alice-eng',
      round: 1,
      phase: 'IMPLEMENT',
      fromAgentId: 'agent-developer',
      fromAgentName: 'Developer',
      toAgentId: 'all',
      type: 'proposal',
      content: 'Alice private secret plan',
      summary: 'Alice private summary',
      references: [{ kind: 'file', target: 'alice/secret.ts' }],
    });
    const msgBob = core.bus.publish({
      runId: 'run-bob-1',
      ownerUid: 'uid-bob-eng',
      round: 1,
      phase: 'IMPLEMENT',
      fromAgentId: 'agent-auditor',
      fromAgentName: 'Auditor',
      toAgentId: 'all',
      type: 'critique',
      content: 'Bob private secret review',
      summary: 'Bob private summary',
      references: [{ kind: 'file', target: 'bob/secret.ts' }],
    });
    const msgLocal = core.bus.publish({
      runId: 'run-local-1',
      ownerUid: 'local',
      round: 1,
      phase: 'PLAN',
      fromAgentId: 'orchestrator',
      fromAgentName: 'Orquestador Central',
      toAgentId: 'all',
      type: 'plan',
      content: 'Local workspace plan',
      summary: 'Local summary',
    });
    // Internal system message (no ownerUid provided -> defaults to 'system')
    const msgSystem = core.bus.publish({
      runId: 'run-sys-1',
      round: 0,
      phase: 'PLAN',
      fromAgentId: 'system-supervisor',
      fromAgentName: 'System',
      toAgentId: 'all',
      type: 'decision',
      content: 'Internal system coordination',
      summary: 'Internal system summary',
    });
    expect(msgSystem.ownerUid).toBe('system');

    // Also seed a historical ownerless message directly into persisted store to verify preservation without leakage
    const rawBus = core.persistence.loadStore<StructuredBusMessage[]>('bus-messages', []);
    rawBus.data.push({
      id: 'engbus-legacy-ownerless',
      runId: 'run-legacy-1',
      round: 1,
      fromAgentId: 'agent-legacy',
      fromAgentName: 'Legacy',
      toAgentId: 'all',
      type: 'proposal',
      content: 'Legacy historical content without owner',
      summary: 'Legacy summary',
      references: [],
      evidence: [],
      dependencies: [],
      status: 'delivered',
      timestamp: '2026-01-01T00:00:00.000Z',
    });
    core.persistence.saveStore('bus-messages', rawBus.data);
    const reloadedCore = new MinatoEngineeringCore(path.join(baseDir, 'eng'));

    // Seed owner-scoped incidents
    logs.recordIncident({
      ownerUid: 'uid-alice-eng',
      agentName: 'Builder',
      providerName: 'p1',
      modelId: 'm1',
      operation: 'build',
      componentOrFile: 'alice.ts',
      errorType: 'build_error',
      severity: 'error',
      originalTechnicalMessage: 'Alice incident',
      probableCause: 'syntax',
      diagnosis: 'diag',
      proposedSolution: 'fix',
      retryCount: 0,
      finalStatus: 'resolved',
      origin: 'server',
    });
    logs.recordIncident({
      ownerUid: 'uid-bob-eng',
      agentName: 'Auditor',
      providerName: 'p1',
      modelId: 'm1',
      operation: 'audit',
      componentOrFile: 'bob.ts',
      errorType: 'audit_error',
      severity: 'error',
      originalTechnicalMessage: 'Bob incident 1',
      probableCause: 'lint',
      diagnosis: 'diag',
      proposedSolution: 'fix',
      retryCount: 0,
      finalStatus: 'escalated',
      origin: 'server',
    });
    logs.recordIncident({
      ownerUid: 'uid-bob-eng',
      agentName: 'Auditor',
      providerName: 'p1',
      modelId: 'm1',
      operation: 'audit',
      componentOrFile: 'bob2.ts',
      errorType: 'audit_error',
      severity: 'error',
      originalTechnicalMessage: 'Bob incident 2',
      probableCause: 'lint',
      diagnosis: 'diag',
      proposedSolution: 'fix',
      retryCount: 0,
      finalStatus: 'pending',
      origin: 'server',
    });
    logs.recordIncident({
      ownerUid: 'system',
      agentName: 'Supervisor',
      providerName: 'sys',
      modelId: 'sys',
      operation: 'boot',
      componentOrFile: 'sys.ts',
      errorType: 'internal',
      severity: 'warning',
      originalTechnicalMessage: 'System incident',
      probableCause: 'sys',
      diagnosis: 'sys',
      proposedSolution: 'none',
      retryCount: 0,
      finalStatus: 'resolved',
      origin: 'server',
    });

    // Track calls to listActiveRunIds/listPausedRunIds with ownerUid
    const activeByOwner: Record<string, string[]> = {
      'uid-alice-eng': ['run-alice-active-1'],
      'uid-bob-eng': ['run-bob-active-1', 'run-bob-active-2'],
      local: [],
    };
    const pausedByOwner: Record<string, string[]> = {
      'uid-alice-eng': [],
      'uid-bob-eng': ['run-bob-active-2'],
      local: [],
    };
    const fakeOrchestrator = {
      listActiveRunIds: (ownerUid?: string) =>
        ownerUid ? activeByOwner[ownerUid] || [] : ['run-alice-active-1', 'run-bob-active-1', 'run-bob-active-2'],
      listPausedRunIds: (ownerUid?: string) =>
        ownerUid ? pausedByOwner[ownerUid] || [] : ['run-bob-active-2'],
    } as unknown as GlobalOrchestrator;

    const fakeWorkspace = {
      getActivePath: (ownerUid?: string) =>
        ownerUid === 'uid-alice-eng'
          ? '/ws/alice'
          : ownerUid === 'uid-bob-eng'
            ? '/ws/bob'
            : '/ws/local',
    } as unknown as WorkspaceManager;

    // 1. Standalone router (no requireApiSession) must still return 401
    const standalone = express();
    standalone.use(express.json());
    standalone.use(
      '/api/engineering',
      createEngineeringRouter({
        core: reloadedCore,
        studioStore,
        workspace: fakeWorkspace,
        usageTracker,
        orchestrator: fakeOrchestrator,
        logs,
      })
    );

    await withServer(standalone, async (baseUrl) => {
      expect((await fetch(`${baseUrl}/api/engineering/bus`)).status).toBe(401);
      expect((await fetch(`${baseUrl}/api/engineering/bus?runId=run-alice-1`)).status).toBe(401);
      expect((await fetch(`${baseUrl}/api/engineering/overview`)).status).toBe(401);
    });

    // 2. Full middleware stack with signed server sessions
    const app = express();
    app.use(express.json());
    app.use('/api', requireApiSession);
    app.use(
      '/api/engineering',
      createEngineeringRouter({
        core: reloadedCore,
        studioStore,
        workspace: fakeWorkspace,
        usageTracker,
        orchestrator: fakeOrchestrator,
        logs,
      })
    );

    const alice = issueSessionToken('workspace', {
      uid: 'uid-alice-eng',
      email: 'alice@example.com',
      emailVerified: true,
    });
    const bob = issueSessionToken('workspace', {
      uid: 'uid-bob-eng',
      email: 'bob@example.com',
      emailVerified: true,
    });
    const localSess = issueSessionToken('workspace');
    const adminSess = issueSessionToken('admin');

    await withServer(app, async (baseUrl) => {
      // Unauthenticated -> 401
      expect((await fetch(`${baseUrl}/api/engineering/bus`)).status).toBe(401);
      expect((await fetch(`${baseUrl}/api/engineering/overview`)).status).toBe(401);

      // /bus without runId returns ONLY caller's own messages (never system, never legacy ownerless)
      const aliceBus = (await (
        await fetch(`${baseUrl}/api/engineering/bus`, {
          headers: { 'x-minato-session': alice.token },
        })
      ).json()) as { messages: StructuredBusMessage[] };
      expect(aliceBus.messages.map((m) => m.id)).toEqual([msgAlice.id]);

      const bobBus = (await (
        await fetch(`${baseUrl}/api/engineering/bus`, {
          headers: { 'x-minato-session': bob.token },
        })
      ).json()) as { messages: StructuredBusMessage[] };
      expect(bobBus.messages.map((m) => m.id)).toEqual([msgBob.id]);

      const localBus = (await (
        await fetch(`${baseUrl}/api/engineering/bus`, {
          headers: { 'x-minato-session': localSess.token },
        })
      ).json()) as { messages: StructuredBusMessage[] };
      expect(localBus.messages.map((m) => m.id)).toEqual([msgLocal.id]);

      // Cross-user ?runId= queries return empty array (zero disclosure)
      const aliceReadingBob = (await (
        await fetch(`${baseUrl}/api/engineering/bus?runId=run-bob-1`, {
          headers: { 'x-minato-session': alice.token },
        })
      ).json()) as { messages: StructuredBusMessage[] };
      expect(aliceReadingBob.messages).toEqual([]);

      const aliceReadingSys = (await (
        await fetch(`${baseUrl}/api/engineering/bus?runId=run-sys-1`, {
          headers: { 'x-minato-session': alice.token },
        })
      ).json()) as { messages: StructuredBusMessage[] };
      expect(aliceReadingSys.messages).toEqual([]);

      const aliceReadingLegacy = (await (
        await fetch(`${baseUrl}/api/engineering/bus?runId=run-legacy-1`, {
          headers: { 'x-minato-session': alice.token },
        })
      ).json()) as { messages: StructuredBusMessage[] };
      expect(aliceReadingLegacy.messages).toEqual([]);

      // Verify historical ownerless record is preserved intact in persistence
      expect(reloadedCore.bus.listForRun('run-legacy-1').length).toBe(1);
      expect(reloadedCore.bus.listForRun('run-legacy-1', 'uid-alice-eng')).toEqual([]);
      expect(reloadedCore.bus.listForRun('run-sys-1', 'system').map((m) => m.id)).toEqual([msgSystem.id]);
      expect(reloadedCore.bus.listRecent(50, '')).toEqual([]);

      // Spoofed ownerUid via query / header rejected with 403 for workspace sessions
      expect(
        (
          await fetch(`${baseUrl}/api/engineering/bus?ownerUid=uid-bob-eng`, {
            headers: { 'x-minato-session': alice.token },
          })
        ).status
      ).toBe(403);
      expect(
        (
          await fetch(`${baseUrl}/api/engineering/overview`, {
            headers: {
              'x-minato-session': alice.token,
              'x-minato-uid': 'uid-bob-eng',
            },
          })
        ).status
      ).toBe(403);

      // Even admin session sending spoofed query/header gets strictly 'local' scope
      const adminBus = (await (
        await fetch(`${baseUrl}/api/engineering/bus?ownerUid=uid-alice-eng`, {
          headers: {
            'x-minato-session': adminSess.token,
            'x-minato-uid': 'uid-alice-eng',
          },
        })
      ).json()) as { messages: StructuredBusMessage[] };
      expect(adminBus.messages.map((m) => m.id)).toEqual([msgLocal.id]);

      // /overview isolates activeRuns, pausedRuns, incidents, and activeProjectPath strictly per UID
      const aliceOv = (await (
        await fetch(`${baseUrl}/api/engineering/overview`, {
          headers: { 'x-minato-session': alice.token },
        })
      ).json()) as {
        overview: {
          runs: { activeRuns: number; pausedRuns: number };
          incidents: { total: number; resolved: number; escalated: number };
          activeProjectPath: string;
        };
      };
      expect(aliceOv.overview.runs.activeRuns).toBe(1);
      expect(aliceOv.overview.runs.pausedRuns).toBe(0);
      expect(aliceOv.overview.incidents.total).toBe(1);
      expect(aliceOv.overview.incidents.resolved).toBe(1);
      expect(aliceOv.overview.incidents.escalated).toBe(0);
      expect(aliceOv.overview.activeProjectPath).toBe('/ws/alice');

      const bobOv = (await (
        await fetch(`${baseUrl}/api/engineering/overview`, {
          headers: { 'x-minato-session': bob.token },
        })
      ).json()) as {
        overview: {
          runs: { activeRuns: number; pausedRuns: number };
          incidents: { total: number; resolved: number; escalated: number };
          activeProjectPath: string;
        };
      };
      expect(bobOv.overview.runs.activeRuns).toBe(2);
      expect(bobOv.overview.runs.pausedRuns).toBe(1);
      expect(bobOv.overview.incidents.total).toBe(2);
      expect(bobOv.overview.incidents.resolved).toBe(0);
      expect(bobOv.overview.incidents.escalated).toBe(1);
      expect(bobOv.overview.activeProjectPath).toBe('/ws/bob');

      const localOv = (await (
        await fetch(`${baseUrl}/api/engineering/overview`, {
          headers: { 'x-minato-session': localSess.token },
        })
      ).json()) as {
        overview: {
          runs: { activeRuns: number; pausedRuns: number };
          incidents: { total: number };
          activeProjectPath: string;
        };
      };
      expect(localOv.overview.runs.activeRuns).toBe(0);
      expect(localOv.overview.runs.pausedRuns).toBe(0);
      expect(localOv.overview.incidents.total).toBe(0);
      expect(localOv.overview.activeProjectPath).toBe('/ws/local');
    });
  });
});
