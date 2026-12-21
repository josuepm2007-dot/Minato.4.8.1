import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { ErrorIntelligenceVault } from '../server/errorIntelligenceVault.ts';
import { IntelligenceLogCenter } from '../server/intelligenceLogs.ts';
import type { ProviderRegistry } from '../server/providers.ts';
import { createIntelligenceRouter } from '../server/routes/intelligence.ts';
import type { StudioStore } from '../server/studioStore.ts';
import {
  type MinatoAutonomousRepairEngine,
  MinatoAutonomousSupervisor,
} from '../server/supervisor.ts';
import { TaskContinuityManager } from '../server/taskContinuity.ts';
import type { WorkspaceManager } from '../server/workspace.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'minato-vault-audit-'): string {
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
      // ignore cleanup failures
    }
  }
});

function createSubscribedStack(dir: string) {
  const logs = new IntelligenceLogCenter(dir);
  const vault = new ErrorIntelligenceVault(dir);
  const supervisor = new MinatoAutonomousSupervisor({
    logs,
    continuity: new TaskContinuityManager(),
  });
  const unsub = logs.subscribe((incident) => {
    if (incident.severity === 'info') return;
    const ownerUid =
      typeof incident.ownerUid === 'string' && incident.ownerUid.trim()
        ? incident.ownerUid.trim()
        : 'system';
    vault.recordError({
      ownerUid,
      sourceIncidentId: incident.id,
      project: incident.componentOrFile?.startsWith('ui:') ? 'ui-client' : 'workspace',
      runId: incident.runId || '-',
      agent: incident.agentName,
      provider: incident.providerName,
      model: incident.modelId,
      errorType: incident.errorType,
      severity:
        incident.severity === 'critical'
          ? 'critical'
          : incident.severity === 'warning'
            ? 'warning'
            : 'error',
      affectedFileOrComponent: incident.componentOrFile,
      technicalMessage: incident.originalTechnicalMessage,
      probableCause: incident.probableCause,
      diagnosis: incident.diagnosis,
      solutionAppliedOrProposed: incident.proposedSolution,
      retryCount: incident.retryCount,
      status: incident.finalStatus,
      contextSummary: `Operación: ${incident.operation} | Origen: ${incident.origin}`,
    });
  });
  return { logs, vault, supervisor, unsub };
}

function buildTestServer(dir: string) {
  const stack = createSubscribedStack(dir);
  const app = express();
  app.use(express.json());
  // Simulate requireApiSession via test headers so we can test Alice, Bob, local admin, and unauth
  app.use((req, _res, next) => {
    const mode = req.header('x-test-session');
    if (mode === 'alice') {
      (req as { minatoSession?: { uid: string; role: string } }).minatoSession = {
        uid: 'uid-alice',
        role: 'user',
      };
    } else if (mode === 'bob') {
      (req as { minatoSession?: { uid: string; role: string } }).minatoSession = {
        uid: 'uid-bob',
        role: 'user',
      };
    } else if (mode === 'local-admin') {
      (req as { minatoSession?: { role: string } }).minatoSession = {
        role: 'admin',
      };
    }
    next();
  });

  const fakeWorkspace = {
    getActivePath: (uid?: string) => (uid === 'uid-alice' ? '/tmp/alice-proj' : '/tmp/bob-proj'),
  } as unknown as WorkspaceManager;

  const router = createIntelligenceRouter({
    supervisor: stack.supervisor,
    repairEngine: {} as unknown as MinatoAutonomousRepairEngine,
    providers: {} as unknown as ProviderRegistry,
    studioStore: {} as unknown as StudioStore,
    workspace: fakeWorkspace,
    errorVault: stack.vault,
  });

  app.use('/api/intelligence', router);
  return { app, ...stack };
}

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

describe('Auditoría final de integridad y persistencia del Error Intelligence Vault', () => {
  it('mantiene aislamiento estricto entre dos usuarios diferentes y bloquea UID vacíos', () => {
    const dir = makeTempDir();
    const vault = new ErrorIntelligenceVault(dir);

    const aliceErr = vault.recordError({
      ownerUid: 'uid-alice',
      sourceIncidentId: 'inc-shared-id-1',
      project: 'alpha',
      agent: 'Builder',
      errorType: 'runtime_error',
      technicalMessage: 'Error exclusivo de Alice en /alpha',
    })!;
    const bobErr = vault.recordError({
      ownerUid: 'uid-bob',
      sourceIncidentId: 'inc-shared-id-1',
      project: 'beta',
      agent: 'Auditor',
      errorType: 'syntax_error',
      technicalMessage: 'Error exclusivo de Bob en /beta',
    })!;
    vault.recordError({
      ownerUid: 'local',
      project: 'legacy',
      agent: 'Supervisor',
      errorType: 'runtime_error',
      technicalMessage: 'Incidente histórico legacy local',
    });

    // Alice only sees Alice
    expect(vault.listPaged({ ownerUid: 'uid-alice' }).totalCount).toBe(1);
    expect(vault.getById(aliceErr.id, 'uid-alice')?.technicalMessage).toContain('Alice');
    expect(vault.getById(bobErr.id, 'uid-alice')).toBeNull();
    expect(vault.update(bobErr.id, 'uid-alice', { status: 'resolved' })).toBeNull();
    expect(vault.getSummary('uid-alice').total).toBe(1);
    expect(vault.exportReport('json', { ownerUid: 'uid-alice', errorId: bobErr.id }).count).toBe(0);

    // Bob only sees Bob
    expect(vault.listPaged({ ownerUid: 'uid-bob' }).totalCount).toBe(1);
    expect(vault.getById(aliceErr.id, 'uid-bob')).toBeNull();

    // Historical 'local' preserved and isolated from authenticated users
    expect(vault.listPaged({ ownerUid: 'local' }).totalCount).toBe(1);

    // Empty / whitespace UID matches zero records (never leaks 'local')
    expect(vault.listPaged({ ownerUid: '' }).totalCount).toBe(0);
    expect(vault.listPaged({ ownerUid: '   ' }).totalCount).toBe(0);
    expect(vault.getById(aliceErr.id, '')).toBeNull();
    expect(vault.update(aliceErr.id, '', { status: 'resolved' })).toBeNull();
    expect(vault.getSummary('').total).toBe(0);
    expect(vault.exportReport('txt', { ownerUid: '' }).count).toBe(0);
  });

  it('propaga UID real en incidentes internos y separa procesos sin sesión en "system"', () => {
    const dir = makeTempDir();
    const { vault, supervisor, unsub } = createSubscribedStack(dir);

    const obsAlice = supervisor.observeIncident({
      ownerUid: 'uid-alice',
      agentName: 'Orquestador Central',
      operation: 'global_chat_round_1',
      componentOrFile: 'agent:builder',
      rawError: 'Timeout conectando al proveedor para Alice',
    });
    const obsSystem = supervisor.observeIncident({
      agentName: 'Express API',
      operation: 'GET /api/internal-job',
      componentOrFile: 'api:/internal-job',
      rawError: 'Fallo interno de cron sin sesión de usuario',
    });

    unsub();

    expect(obsAlice.record.ownerUid).toBe('uid-alice');
    expect(obsSystem.record.ownerUid).toBe('system');

    const aliceList = vault.listPaged({ ownerUid: 'uid-alice' });
    const bobList = vault.listPaged({ ownerUid: 'uid-bob' });
    const localList = vault.listPaged({ ownerUid: 'local' });
    const systemList = vault.listPaged({ ownerUid: 'system' });

    expect(aliceList.totalCount).toBe(1);
    expect(aliceList.entries[0].sourceIncidentId).toBe(obsAlice.record.id);
    expect(bobList.totalCount).toBe(0);
    expect(localList.totalCount).toBe(0);
    expect(systemList.totalCount).toBe(1);
    expect(systemList.entries[0].sourceIncidentId).toBe(obsSystem.record.id);
  });

  it('ignora ownerUid falsificado en rutas autenticadas, evita duplicados en /client-error y rechaza sin sesión', async () => {
    const dir = makeTempDir();
    const { app, vault, unsub } = buildTestServer(dir);

    try {
      await withServer(app, async (baseUrl) => {
        // 1. Unauthenticated requests rejected with 401
        const unauthGet = await fetch(`${baseUrl}/api/intelligence/error-vault`);
        expect(unauthGet.status).toBe(401);
        const unauthClient = await fetch(`${baseUrl}/api/intelligence/client-error`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ component: 'TestUI', message: 'boom', ownerUid: 'uid-bob' }),
        });
        expect(unauthClient.status).toBe(401);

        // 2. Alice posts to /client-error while trying to spoof ownerUid: 'uid-bob'
        const clientRes = await fetch(`${baseUrl}/api/intelligence/client-error`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-test-session': 'alice',
            'x-owner-uid': 'uid-bob',
          },
          body: JSON.stringify({
            component: 'WorkspaceTab',
            operation: 'render',
            message: 'ReferenceError en render de WorkspaceTab',
            ownerUid: 'uid-bob',
          }),
        });
        expect(clientRes.status).toBe(200);
        const clientJson = (await clientRes.json()) as { incident: { id: string; ownerUid: string } };
        expect(clientJson.incident.ownerUid).toBe('uid-alice');

        // Must exist ONCE under Alice with upgraded project name, ZERO under Bob or local
        const aliceVault = vault.listPaged({ ownerUid: 'uid-alice' });
        expect(aliceVault.totalCount).toBe(1);
        expect(aliceVault.entries[0].project).toBe('alice-proj');
        expect(aliceVault.entries[0].sourceIncidentId).toBe(clientJson.incident.id);
        expect(vault.listPaged({ ownerUid: 'uid-bob' }).totalCount).toBe(0);
        expect(vault.listPaged({ ownerUid: 'local' }).totalCount).toBe(0);

        // 3. Alice posts directly to /error-vault attempting to spoof ownerUid: 'uid-bob'
        const postRes = await fetch(`${baseUrl}/api/intelligence/error-vault`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-test-session': 'alice',
            'x-owner-uid': 'uid-bob',
          },
          body: JSON.stringify({
            ownerUid: 'uid-bob',
            agent: 'Builder',
            errorType: 'runtime_error',
            technicalMessage: 'Intento de suplantación de ownerUid',
          }),
        });
        expect(postRes.status).toBe(201);
        const postJson = (await postRes.json()) as { entry: { id: string; ownerUid: string } };
        expect(postJson.entry.ownerUid).toBe('uid-alice');

        // 4. Bob cannot read or patch Alice's entry via HTTP even passing ?ownerUid=uid-alice
        const bobRead = await fetch(
          `${baseUrl}/api/intelligence/error-vault/${postJson.entry.id}?ownerUid=uid-alice`,
          { headers: { 'x-test-session': 'bob' } }
        );
        expect(bobRead.status).toBe(404);
        const bobPatch = await fetch(
          `${baseUrl}/api/intelligence/error-vault/${postJson.entry.id}`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', 'x-test-session': 'bob' },
            body: JSON.stringify({ status: 'resolved', ownerUid: 'uid-alice' }),
          }
        );
        expect(bobPatch.status).toBe(404);

        // 5. Local admin without uid records under 'local' and ignores spoofed ownerUid
        const adminPost = await fetch(`${baseUrl}/api/intelligence/error-vault`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-test-session': 'local-admin',
          },
          body: JSON.stringify({
            ownerUid: 'uid-bob',
            agent: 'Supervisor',
            errorType: 'runtime_error',
            technicalMessage: 'Error local de administrador sin Firebase UID',
          }),
        });
        expect(adminPost.status).toBe(201);
        const adminJson = (await adminPost.json()) as { entry: { ownerUid: string } };
        expect(adminJson.entry.ownerUid).toBe('local');
        expect(vault.listPaged({ ownerUid: 'uid-bob' }).totalCount).toBe(0);
      });
    } finally {
      unsub();
    }
  });

  it('persiste errores pendientes, resueltos y actualizaciones tras reiniciar el backend', () => {
    const dir = makeTempDir();
    const vault1 = new ErrorIntelligenceVault(dir);

    const pending = vault1.recordError({
      ownerUid: 'uid-alice',
      agent: 'Tester',
      errorType: 'test_failure',
      severity: 'critical',
      technicalMessage: 'AssertionError pendiente',
      status: 'pending',
    })!;
    const resolved = vault1.recordError({
      ownerUid: 'uid-alice',
      agent: 'Builder',
      errorType: 'build_error',
      severity: 'error',
      technicalMessage: 'TS2322 corregido',
      status: 'pending',
    })!;
    vault1.update(resolved.id, 'uid-alice', {
      status: 'resolved',
      diagnosis: 'Tipo incompatible corregido',
      solutionAppliedOrProposed: 'Actualizada firma de interfaz',
      validationResults: { typecheck: 'OK', lint: 'OK', tests: 'OK', build: 'OK', liveStudio: 'N/A' },
    });

    // Simulate backend restart with a brand new instance
    const vault2 = new ErrorIntelligenceVault(dir);
    const loadedPending = vault2.getById(pending.id, 'uid-alice');
    const loadedResolved = vault2.getById(resolved.id, 'uid-alice');

    expect(loadedPending?.status).toBe('pending');
    expect(loadedPending?.severity).toBe('critical');
    expect(loadedResolved?.status).toBe('resolved');
    expect(loadedResolved?.diagnosis).toBe('Tipo incompatible corregido');
    expect(loadedResolved?.validationResults.typecheck).toBe('OK');
    expect(vault2.getPersistenceHealth().backupExists).toBe(true);
  });

  it('soporta escrituras concurrentes entre dos instancias sin corrupción ni pérdida de registros', async () => {
    const dir = makeTempDir();
    const vaultA = new ErrorIntelligenceVault(dir);
    const vaultB = new ErrorIntelligenceVault(dir);

    const ops: Array<Promise<unknown>> = [];
    for (let i = 0; i < 15; i += 1) {
      ops.push(
        Promise.resolve().then(() =>
          vaultA.recordError({
            ownerUid: 'uid-alice',
            agent: 'AgentA',
            errorType: 'runtime_error',
            technicalMessage: `Concurrente Alice #${i}`,
          })
        )
      );
      ops.push(
        Promise.resolve().then(() =>
          vaultB.recordError({
            ownerUid: 'uid-bob',
            agent: 'AgentB',
            errorType: 'network_error',
            technicalMessage: `Concurrente Bob #${i}`,
          })
        )
      );
    }

    await Promise.all(ops);

    const rawFile = path.join(dir, 'error-intelligence-vault.json');
    const parsed = JSON.parse(fs.readFileSync(rawFile, 'utf-8')) as unknown[];
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.length).toBe(30);

    // No orphaned .tmp-* files
    const entries = fs.readdirSync(dir);
    expect(entries.filter((f) => f.includes('.tmp-'))).toHaveLength(0);

    // Fresh reload sees all 15 for Alice and 15 for Bob
    const reloaded = new ErrorIntelligenceVault(dir);
    expect(reloaded.listPaged({ ownerUid: 'uid-alice' }).totalCount).toBe(15);
    expect(reloaded.listPaged({ ownerUid: 'uid-bob' }).totalCount).toBe(15);
  });

  it('recupera registros desde .bak y preserva archivo corrupto para inspección forense', () => {
    const dir = makeTempDir();
    const vault1 = new ErrorIntelligenceVault(dir);

    const e1 = vault1.recordError({
      ownerUid: 'uid-alice',
      agent: 'Builder',
      errorType: 'build_error',
      technicalMessage: 'Error 1 persistido antes de corrupción',
      status: 'pending',
    })!;
    const e2 = vault1.recordError({
      ownerUid: 'uid-bob',
      agent: 'Auditor',
      errorType: 'runtime_error',
      technicalMessage: 'Error 2 persistido antes de corrupción',
      status: 'resolved',
    })!;
    // Trigger a third write so both e1 and e2 are rotated into .bak
    vault1.recordError({
      ownerUid: 'uid-alice',
      agent: 'Tester',
      errorType: 'test_failure',
      technicalMessage: 'Error 3 en principal',
      status: 'pending',
    });

    const mainFile = path.join(dir, 'error-intelligence-vault.json');
    fs.writeFileSync(mainFile, '{ "corrupted_truncated": [', 'utf-8');

    const recovered = new ErrorIntelligenceVault(dir);
    const health = recovered.getPersistenceHealth();

    expect(health.recoveredFromBackup).toBe(true);
    expect(health.corruptBackupPath).toBeTruthy();
    expect(fs.existsSync(health.corruptBackupPath!)).toBe(true);
    expect(fs.readFileSync(health.corruptBackupPath!, 'utf-8')).toContain('corrupted_truncated');
    expect(recovered.getById(e1.id, 'uid-alice')?.status).toBe('pending');
    expect(recovered.getById(e2.id, 'uid-bob')?.status).toBe('resolved');

    // Also verifies malformed entries are skipped without dropping valid ones
    const badPlusGood = path.join(dir, 'error-intelligence-vault.json');
    fs.writeFileSync(
      badPlusGood,
      JSON.stringify([
        { broken: true },
        null,
        {
          id: 'ev-valid-1',
          ownerUid: 'uid-alice',
          timestamp: new Date().toISOString(),
          technicalMessage: 'Registro válido conservado',
          status: 'pending',
          severity: 'error',
        },
      ]),
      'utf-8'
    );
    const filtered = new ErrorIntelligenceVault(dir);
    expect(filtered.getPersistenceHealth().malformedEntriesSkipped).toBe(2);
    expect(filtered.getById('ev-valid-1', 'uid-alice')?.technicalMessage).toBe(
      'Registro válido conservado'
    );
  });

  it('exporta reportes JSON, Markdown y TXT sanitizados y aislados por propietario', () => {
    const dir = makeTempDir();
    const vault = new ErrorIntelligenceVault(dir);

    vault.recordError({
      ownerUid: 'uid-alice',
      agent: 'Builder',
      errorType: 'auth_error',
      technicalMessage:
        'Authorization: Bearer super_secret_token_123456 | Cookie: minato_session=abc999xyz; minato_csrf=csrf123 | passphrase=mi-frase-secreta | recovery_code=REC-9999-8888 | sk-1234567890abcdefghijklmnop',
      contextSummary: 'x-csrf-token: header-csrf-token-secret',
    });
    vault.recordError({
      ownerUid: 'uid-bob',
      agent: 'Auditor',
      errorType: 'runtime_error',
      technicalMessage: 'Secreto exclusivo de Bob que no debe exportarse a Alice',
    });

    for (const fmt of ['json', 'markdown', 'txt'] as const) {
      const exported = vault.exportReport(fmt, { ownerUid: 'uid-alice' });
      expect(exported.count).toBe(1);
      expect(exported.content).not.toContain('super_secret_token_123456');
      expect(exported.content).not.toContain('abc999xyz');
      expect(exported.content).not.toContain('csrf123');
      expect(exported.content).not.toContain('mi-frase-secreta');
      expect(exported.content).not.toContain('REC-9999-8888');
      expect(exported.content).not.toContain('sk-1234567890abcdefghijklmnop');
      expect(exported.content).not.toContain('header-csrf-token-secret');
      expect(exported.content).not.toContain('exclusivo de Bob');
      expect(exported.content).toContain('[REDACTED]');
    }
  });
});
