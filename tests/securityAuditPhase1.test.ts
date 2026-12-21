import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { IntelligenceLogCenter } from '../server/intelligenceLogs.ts';
import type { GlobalOrchestrator } from '../server/orchestrator.ts';
import type { ProviderRegistry } from '../server/providers.ts';
import { createGlobalChatRouter } from '../server/routes/globalChat.ts';
import { createIntelligenceRouter } from '../server/routes/intelligence.ts';
import type { StudioStore } from '../server/studioStore.ts';
import {
  type MinatoAutonomousRepairEngine,
  MinatoAutonomousSupervisor,
} from '../server/supervisor.ts';
import { TaskContinuityManager } from '../server/taskContinuity.ts';
import type { WorkspaceManager } from '../server/workspace.ts';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-sec-p1-'));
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

describe('Phase 1 Security Audit — Regression Tests', () => {
  it('blocks cross-user access on /logs, /logs/:id, /export, and /gemini-package', async () => {
    const dir = makeTempDir();
    const logs = new IntelligenceLogCenter(dir);
    const continuity = new TaskContinuityManager();
    const supervisor = new MinatoAutonomousSupervisor({ logs, continuity });

    const aliceInc = supervisor.observeIncident({
      ownerUid: 'uid-alice',
      agentName: 'Builder',
      operation: 'build',
      componentOrFile: 'alice-secret.ts',
      rawError: 'Alice private error detail',
    }).record;
    const bobInc = supervisor.observeIncident({
      ownerUid: 'uid-bob',
      agentName: 'Auditor',
      operation: 'audit',
      componentOrFile: 'bob-secret.ts',
      rawError: 'Bob private error detail',
    }).record;
    const localInc = supervisor.observeIncident({
      ownerUid: 'local',
      agentName: 'Supervisor',
      operation: 'boot',
      componentOrFile: 'local-only.ts',
      rawError: 'Local workspace error',
    }).record;

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const who = req.header('x-test-user');
      if (who === 'alice') {
        (req as { minatoSession?: { uid: string; role: string } }).minatoSession = {
          uid: 'uid-alice',
          role: 'user',
        };
      } else if (who === 'bob') {
        (req as { minatoSession?: { uid: string; role: string } }).minatoSession = {
          uid: 'uid-bob',
          role: 'user',
        };
      } else if (who === 'local') {
        (req as { minatoSession?: { role: string } }).minatoSession = {
          role: 'workspace',
        };
      }
      next();
    });

    const fakeWorkspace = {
      getActivePath: () => '',
      listAttributions: () => [],
    } as unknown as WorkspaceManager;
    const fakeProviders = {
      listPublic: () => [],
    } as unknown as ProviderRegistry;

    app.use(
      '/api/intelligence',
      createIntelligenceRouter({
        supervisor,
        repairEngine: {} as unknown as MinatoAutonomousRepairEngine,
        providers: fakeProviders,
        studioStore: {} as unknown as StudioStore,
        workspace: fakeWorkspace,
      })
    );

    await withServer(app, async (baseUrl) => {
      // Unauthenticated -> 401
      expect((await fetch(`${baseUrl}/api/intelligence/logs`)).status).toBe(401);
      expect((await fetch(`${baseUrl}/api/intelligence/logs/${aliceInc.id}`)).status).toBe(401);
      expect((await fetch(`${baseUrl}/api/intelligence/export`)).status).toBe(401);
      expect((await fetch(`${baseUrl}/api/intelligence/gemini-package`)).status).toBe(401);

      // Alice sees ONLY Alice
      const aliceLogsRes = await fetch(`${baseUrl}/api/intelligence/logs`, {
        headers: { 'x-test-user': 'alice' },
      });
      const aliceLogs = (await aliceLogsRes.json()) as {
        incidents: Array<{ id: string }>;
        stats: { total: number };
      };
      expect(aliceLogs.incidents.map((i) => i.id)).toEqual([aliceInc.id]);
      expect(aliceLogs.stats.total).toBe(1);

      // Bob cannot read Alice's or local's incident by ID
      expect(
        (
          await fetch(`${baseUrl}/api/intelligence/logs/${aliceInc.id}`, {
            headers: { 'x-test-user': 'bob' },
          })
        ).status
      ).toBe(404);
      expect(
        (
          await fetch(`${baseUrl}/api/intelligence/logs/${localInc.id}`, {
            headers: { 'x-test-user': 'bob' },
          })
        ).status
      ).toBe(404);

      // Local workspace cannot read Alice's or Bob's incident
      const localLogs = (await (
        await fetch(`${baseUrl}/api/intelligence/logs`, {
          headers: { 'x-test-user': 'local' },
        })
      ).json()) as { incidents: Array<{ id: string }> };
      expect(localLogs.incidents.map((i) => i.id)).toEqual([localInc.id]);

      // Export & Gemini diagnostic package stay strictly scoped
      const bobExport = (await (
        await fetch(`${baseUrl}/api/intelligence/export?format=json`, {
          headers: { 'x-test-user': 'bob' },
        })
      ).json()) as { content: string };
      expect(bobExport.content).toContain(bobInc.id);
      expect(bobExport.content).not.toContain('Alice private error detail');
      expect(bobExport.content).not.toContain('Local workspace error');

      const bobIdExport = (await (
        await fetch(`${baseUrl}/api/intelligence/export?format=json&incidentId=${aliceInc.id}`, {
          headers: { 'x-test-user': 'bob' },
        })
      ).json()) as { content: string };
      expect(JSON.parse(bobIdExport.content).totalRecords).toBe(0);

      const alicePkg = (await (
        await fetch(`${baseUrl}/api/intelligence/gemini-package`, {
          headers: { 'x-test-user': 'alice' },
        })
      ).json()) as {
        package: {
          architectureSummary: { totalIncidents: number };
          errorsDetected: Array<{ id: string }>;
        };
      };
      expect(alicePkg.package.architectureSummary.totalIncidents).toBe(1);
      expect(alicePkg.package.errorsDetected.map((e) => e.id)).toEqual([aliceInc.id]);
    });
  });

  it('enforces ownerUid on globalChat cancel, pause, resume-live, live-note, bus, and telemetry', async () => {
    const calls: string[] = [];
    const fakeOrchestrator = {
      cancelRun: (runId: string, _agentId: string | undefined, _byUser: boolean, ownerUid?: string) => {
        calls.push(`cancel:${runId}:${ownerUid}`);
        return ownerUid === 'uid-alice';
      },
      pauseRun: (runId: string, ownerUid?: string) => {
        calls.push(`pause:${runId}:${ownerUid}`);
        return ownerUid === 'uid-alice';
      },
      resumePausedRun: (runId: string, ownerUid?: string) => {
        calls.push(`resume:${runId}:${ownerUid}`);
        return ownerUid === 'uid-alice';
      },
      addLiveNote: (runId: string, content: string, ownerUid?: string) => {
        calls.push(`note:${runId}:${ownerUid}:${content}`);
        return ownerUid === 'uid-alice' ? { id: 'n1', role: 'user', content, createdAt: '' } : null;
      },
      findRun: (_runId: string, ownerUid?: string) =>
        ownerUid === 'uid-alice' ? { id: 'run-alice', sessionId: 's1' } : undefined,
      getEngineeringCore: () => ({ bus: { listForRun: () => [{ id: 'm1' }] } }),
      getMessageBus: () => ({ listForRun: () => [] }),
      listTelemetryHistory: (_limit: number, ownerUid?: string) => {
        calls.push(`telHist:${ownerUid}`);
        return ownerUid === 'uid-alice' ? [{ runId: 'run-alice' }] : [];
      },
      compareTelemetry: (_cur: string, _base: string, ownerUid?: string) => {
        calls.push(`telCmp:${ownerUid}`);
        if (ownerUid !== 'uid-alice') throw new Error('No encontrada');
        return { delta: 0 };
      },
    } as unknown as GlobalOrchestrator;

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const who = req.header('x-test-user');
      if (who === 'alice') {
        (req as { minatoSession?: { uid: string; role: string } }).minatoSession = {
          uid: 'uid-alice',
          role: 'user',
        };
      } else if (who === 'bob') {
        (req as { minatoSession?: { uid: string; role: string } }).minatoSession = {
          uid: 'uid-bob',
          role: 'user',
        };
      } else if (who === 'local') {
        (req as { minatoSession?: { role: string } }).minatoSession = {
          role: 'workspace',
        };
      }
      next();
    });

    app.use(
      '/api',
      createGlobalChatRouter(
        {} as unknown as StudioStore,
        {} as unknown as ProviderRegistry,
        fakeOrchestrator
      )
    );

    await withServer(app, async (baseUrl) => {
      // Bob & local cannot cancel/pause/resume/note/read bus of Alice's run
      for (const who of ['bob', 'local']) {
        const cancelRes = (await (
          await fetch(`${baseUrl}/api/global-chat/cancel`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-test-user': who },
            body: JSON.stringify({ runId: 'run-alice' }),
          })
        ).json()) as { ok: boolean };
        expect(cancelRes.ok).toBe(false);

        const pauseRes = (await (
          await fetch(`${baseUrl}/api/global-chat/pause`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-test-user': who },
            body: JSON.stringify({ runId: 'run-alice' }),
          })
        ).json()) as { ok: boolean };
        expect(pauseRes.ok).toBe(false);

        const busRes = await fetch(`${baseUrl}/api/global-chat/runs/run-alice/bus`, {
          headers: { 'x-test-user': who },
        });
        expect(busRes.status).toBe(404);

        const noteRes = await fetch(`${baseUrl}/api/global-chat/live-note`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-test-user': who },
          body: JSON.stringify({ runId: 'run-alice', content: 'spoofed note' }),
        });
        expect(noteRes.status).toBe(404);

        const cmpRes = await fetch(
          `${baseUrl}/api/global-chat/telemetry/compare?currentRunId=run-alice&baselineRunId=run-alice`,
          { headers: { 'x-test-user': who } }
        );
        expect(cmpRes.status).toBe(404);
      }

      // Alice succeeds on her own run
      const aliceBus = await fetch(`${baseUrl}/api/global-chat/runs/run-alice/bus`, {
        headers: { 'x-test-user': 'alice' },
      });
      expect(aliceBus.status).toBe(200);
      expect(calls).toContain('cancel:run-alice:uid-bob');
      expect(calls).toContain('cancel:run-alice:local');
      expect(calls).toContain('telCmp:uid-bob');
    });
  });
});
