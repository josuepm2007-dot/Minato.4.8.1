import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentTools,
  type CommandAuditEntry,
  filterCommandAuditEntries,
  getCommandAuditLog,
} from '../server/agent.ts';
import type { ProviderRegistry } from '../server/providers.ts';
import { createAgentRouter } from '../server/routes/agent.ts';
import {
  hashPayload,
  issueApprovalToken,
  issueSessionToken,
  requireApiSession,
} from '../server/security.ts';
import type { WorkspaceManager } from '../server/workspace.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'minato-audit-iso-'): string {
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

describe('/api/agent/audit — strict multi-user ownerUid isolation', () => {
  it('enforces 401 without session, isolates Alice/Bob/local/system entries, and blocks owner spoofing', async () => {
    const aliceDir = makeTempDir('minato-audit-alice-');
    const bobDir = makeTempDir('minato-audit-bob-');
    const localDir = makeTempDir('minato-audit-local-');
    const sysDir = makeTempDir('minato-audit-sys-');

    fs.writeFileSync(path.join(aliceDir, 'alice-only.txt'), 'alice\n', 'utf-8');
    fs.writeFileSync(path.join(bobDir, 'bob-only.txt'), 'bob\n', 'utf-8');
    fs.writeFileSync(path.join(localDir, 'local-only.txt'), 'local\n', 'utf-8');

    // Internal AgentTools call without explicit owner must be tagged as 'system'
    const sysTools = new AgentTools(sysDir);
    await expect(sysTools.runCommand('git branch -D sys-internal-secret', true)).rejects.toThrow();

    const workspaceByOwner: Record<string, string> = {
      'uid-alice-iso': aliceDir,
      'uid-bob-iso': bobDir,
      local: localDir,
    };

    const fakeWorkspace = {
      activeRoot: (_override?: string, ownerUid?: string) =>
        workspaceByOwner[ownerUid || 'local'] || localDir,
      getActivePath: (ownerUid?: string) =>
        workspaceByOwner[ownerUid || 'local'] || localDir,
    } as unknown as WorkspaceManager;

    const fakeProviders = {} as unknown as ProviderRegistry;

    // 1. Standalone router (without requireApiSession) must still return 401 when req.minatoSession is absent
    const standaloneApp = express();
    standaloneApp.use(express.json());
    standaloneApp.use('/api/agent', createAgentRouter(fakeWorkspace, fakeProviders));

    await withServer(standaloneApp, async (baseUrl) => {
      expect((await fetch(`${baseUrl}/api/agent/audit`)).status).toBe(401);
      expect(
        (
          await fetch(`${baseUrl}/api/agent/command`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ command: 'ls', approvalToken: 'invalid' }),
          })
        ).status
      ).toBe(401);
      expect(
        (
          await fetch(`${baseUrl}/api/agent/tests`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ approvalToken: 'invalid' }),
          })
        ).status
      ).toBe(401);
      expect(
        (
          await fetch(`${baseUrl}/api/agent/analyze-syntax`, {
            method: 'POST',
          })
        ).status
      ).toBe(401);
    });

    // 2. Full auth middleware stack with real signed server sessions
    const app = express();
    app.use(express.json());
    app.use('/api', requireApiSession);
    app.use('/api/agent', createAgentRouter(fakeWorkspace, fakeProviders));

    const aliceSession = issueSessionToken('workspace', {
      uid: 'uid-alice-iso',
      email: 'alice@example.com',
      emailVerified: true,
    });
    const bobSession = issueSessionToken('workspace', {
      uid: 'uid-bob-iso',
      email: 'bob@example.com',
      emailVerified: true,
    });
    const localSession = issueSessionToken('workspace');
    const adminSession = issueSessionToken('admin');

    const runCmd = async (
      baseUrl: string,
      sessionToken: string,
      command: string,
      extraHeaders: Record<string, string> = {}
    ) => {
      const approvalToken = issueApprovalToken(
        'agent_command',
        hashPayload({ command })
      );
      return fetch(`${baseUrl}/api/agent/command`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-minato-session': sessionToken,
          ...extraHeaders,
        },
        body: JSON.stringify({ command, approvalToken }),
      });
    };

    await withServer(app, async (baseUrl) => {
      // Unauthenticated -> 401
      expect((await fetch(`${baseUrl}/api/agent/audit`)).status).toBe(401);

      // Each user executes a real command in their own isolated workspace
      const aliceRes = await runCmd(baseUrl, aliceSession.token, 'ls -1 alice-only.txt');
      expect(aliceRes.status).toBe(200);
      const bobRes = await runCmd(baseUrl, bobSession.token, 'ls -1 bob-only.txt');
      expect(bobRes.status).toBe(200);
      const localRes = await runCmd(baseUrl, localSession.token, 'ls -1 local-only.txt');
      expect(localRes.status).toBe(200);

      // Blocked command containing a secret pattern must be redacted in audit log
      const secretCmd = 'git branch -D sk-1234567890abcdefghijklmnop';
      const secretRes = await runCmd(baseUrl, aliceSession.token, secretCmd);
      expect(secretRes.status).toBe(400);

      // Alice sees ONLY Alice's entries (never Bob's, local's, or system's)
      const aliceAudit = (await (
        await fetch(`${baseUrl}/api/agent/audit`, {
          headers: { 'x-minato-session': aliceSession.token },
        })
      ).json()) as { entries: CommandAuditEntry[] };

      expect(aliceAudit.entries.length).toBeGreaterThanOrEqual(2);
      expect(aliceAudit.entries.every((e) => e.ownerUid === 'uid-alice-iso')).toBe(true);
      expect(aliceAudit.entries.some((e) => e.command === 'ls -1 alice-only.txt')).toBe(true);
      expect(aliceAudit.entries.some((e) => e.command.includes('bob-only.txt'))).toBe(false);
      expect(aliceAudit.entries.some((e) => e.command.includes('local-only.txt'))).toBe(false);
      expect(aliceAudit.entries.some((e) => e.command.includes('sys-internal-secret'))).toBe(false);
      expect(
        aliceAudit.entries.some((e) => e.command.includes('sk-1234567890abcdefghijklmnop'))
      ).toBe(false);

      // Bob sees ONLY Bob's entries
      const bobAudit = (await (
        await fetch(`${baseUrl}/api/agent/audit`, {
          headers: { 'x-minato-session': bobSession.token },
        })
      ).json()) as { entries: CommandAuditEntry[] };

      expect(bobAudit.entries.length).toBe(1);
      expect(bobAudit.entries[0].ownerUid).toBe('uid-bob-iso');
      expect(bobAudit.entries[0].command).toBe('ls -1 bob-only.txt');

      // Local workspace sees ONLY local's entries
      const localAudit = (await (
        await fetch(`${baseUrl}/api/agent/audit`, {
          headers: { 'x-minato-session': localSession.token },
        })
      ).json()) as { entries: CommandAuditEntry[] };

      expect(localAudit.entries.length).toBe(1);
      expect(localAudit.entries[0].ownerUid).toBe('local');
      expect(localAudit.entries[0].command).toBe('ls -1 local-only.txt');

      // Forged ownerUid in query/header by Alice -> 403 via requireApiSession
      expect(
        (
          await fetch(`${baseUrl}/api/agent/audit?ownerUid=uid-bob-iso`, {
            headers: { 'x-minato-session': aliceSession.token },
          })
        ).status
      ).toBe(403);
      expect(
        (
          await fetch(`${baseUrl}/api/agent/audit`, {
            headers: {
              'x-minato-session': aliceSession.token,
              'x-minato-uid': 'uid-bob-iso',
            },
          })
        ).status
      ).toBe(403);

      // Even an admin session passing forged query/header ownerUid only gets 'local' entries from /audit
      const adminSpoofAudit = (await (
        await fetch(`${baseUrl}/api/agent/audit?ownerUid=uid-alice-iso`, {
          headers: {
            'x-minato-session': adminSession.token,
            'x-minato-uid': 'uid-alice-iso',
          },
        })
      ).json()) as { entries: CommandAuditEntry[] };

      expect(adminSpoofAudit.entries.every((e) => e.ownerUid === 'local')).toBe(true);
      expect(adminSpoofAudit.entries.some((e) => e.command.includes('alice-only.txt'))).toBe(false);

      // Internal 'system' records are visible ONLY when querying ownerUid='system'
      const sysAudit = getCommandAuditLog(50, 'system');
      expect(sysAudit.some((e) => e.command.includes('sys-internal-secret'))).toBe(true);
      expect(sysAudit.every((e) => e.ownerUid === 'system')).toBe(true);

      // Missing/blank ownerUid fails closed
      expect(getCommandAuditLog(50)).toEqual([]);
      expect(getCommandAuditLog(50, '')).toEqual([]);
      expect(getCommandAuditLog(50, '   ')).toEqual([]);
    });
  });

  it('preserves historical entries without ownerUid without exposing them to normal users', () => {
    const historical: Array<Partial<CommandAuditEntry>> = [
      {
        id: 'cmd-legacy-1',
        timestamp: '2026-01-01T00:00:00.000Z',
        command: 'ls -la legacy-no-owner',
        executable: 'ls',
        risk: 'low',
        allowed: true,
        sandboxed: false,
      },
      {
        id: 'cmd-sys-1',
        timestamp: '2026-01-02T00:00:00.000Z',
        ownerUid: 'system',
        command: 'git status internal',
        executable: 'git',
        risk: 'low',
        allowed: true,
        sandboxed: false,
      },
      {
        id: 'cmd-alice-1',
        timestamp: '2026-01-03T00:00:00.000Z',
        ownerUid: 'uid-alice-hist',
        command: 'ls -1 alice-hist',
        executable: 'ls',
        risk: 'low',
        allowed: true,
        sandboxed: false,
      },
    ];

    const aliceEntries = filterCommandAuditEntries(historical, 'uid-alice-hist', 50);
    expect(aliceEntries.map((e) => e.id)).toEqual(['cmd-alice-1']);

    const localEntries = filterCommandAuditEntries(historical, 'local', 50);
    expect(localEntries).toEqual([]);

    const systemEntries = filterCommandAuditEntries(historical, 'system', 50);
    expect(systemEntries.map((e) => e.id)).toEqual(['cmd-sys-1']);

    const blankEntries = filterCommandAuditEntries(historical, '', 50);
    expect(blankEntries).toEqual([]);

    // Verify historical entry without ownerUid was NOT deleted or mutated
    expect(historical.length).toBe(3);
    expect(historical[0].id).toBe('cmd-legacy-1');
    expect(historical[0].ownerUid).toBeUndefined();
  });
});
