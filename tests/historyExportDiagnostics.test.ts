import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { redactSecrets, sanitizeForExport } from '../server/cryptoVault.ts';
import { ExecutionHistoryStore } from '../server/executionHistory.ts';
import { createIntelligenceRouter } from '../server/routes/intelligence.ts';
import { StudioStore } from '../server/studioStore.ts';
import { WorkspaceManager } from '../server/workspace.ts';
import { getStructuredDiagnosisView, type ExecutionEntryLike } from '../shared/executionDiagnostics.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

const VAULT_LOCKED_MSG =
  'Bóveda Zero-Knowledge bloqueada (requiere zk4a10c2). Desbloquéala con tu passphrase o Recovery Code para recuperar esta credencial intacta. No reemplaces la API Key.';

function recordVaultLockedError(history: ExecutionHistoryStore, overrides?: { ownerUid?: string; id?: string; timestamp?: string }) {
  return history.record({
    id: overrides?.id || 'exec-vault-locked-1',
    ownerUid: overrides?.ownerUid || 'owner-1',
    timestamp: overrides?.timestamp || '2026-12-19T22:32:54.123Z',
    source: 'chat',
    runId: 'run-vault-001',
    sessionId: 'sess-vault-001',
    taskId: 'task-vault-001',
    agentId: 'agent-provider-registry',
    agentName: 'MINATO ProviderRegistry',
    operation: 'credential_unseal',
    stage: 'unseal_sealedKey',
    projectPath: '/workspace/minato-app',
    componentOrFile: 'server/providers.ts',
    providerName: 'Pollinations',
    modelId: 'community/sharktide/3D-agent',
    status: 'failed',
    severity: 'critical_error',
    durationMs: 42,
    retries: 0,
    keyRotations: 0,
    recovered: false,
    originalError: VAULT_LOCKED_MSG,
    originalErrorCategory: 'unknown',
    finalError: VAULT_LOCKED_MSG,
    diagnosis: {
      errorCode: 'ERR_VAULT_LOCKED',
      errorCategory: 'unknown',
      originModule: 'chat:credential_unseal',
      affectedStage: 'unseal_sealedKey',
      originProvider: 'Pollinations',
      originModel: 'community/sharktide/3D-agent',
      canRetryAutomatically: false,
      recoveryAttempted: false,
      humanSummary: VAULT_LOCKED_MSG,
      technicalCause: VAULT_LOCKED_MSG,
      impact: 'Resultado parcial o fallido.',
      recoveryResult: 'No se ejecutó recuperación adicional.',
      suggestedAction: 'Revisa la configuración y las credenciales en Proveedores.',
      rawOriginalError: VAULT_LOCKED_MSG,
      // Extra/future unknown field preserved end-to-end
      nestedEvidence: {
        vaultKeyId: 'zk4a10c2',
        attempts: [{ stage: 'unseal_sealedKey', ok: false }],
      },
    } as Record<string, unknown>,
    timelineMessage: VAULT_LOCKED_MSG,
    metadata: {
      authStage: 'unseal_sealedKey',
      credentialFormat: 'enc:v3',
      decryptOutcome: 'vault_locked',
      authOutcome: 'blocked',
      recovered: false,
    },
  });
}

describe('MINATO 4.6.0 — Complete Structural History Exports (MD & JSON)', () => {
  it('1-8. exports ERR_VAULT_LOCKED completely with all 14 canonical fields and full chronological timeline in MD and JSON', () => {
    const dir = makeTempDir('minato-export-vault-');
    const history = new ExecutionHistoryStore(dir);
    const original = recordVaultLockedError(history);

    // Append a second timeline step so chronology is tested
    history.record({
      id: original.id,
      ownerUid: 'owner-1',
      source: 'chat',
      agentName: 'MINATO ProviderRegistry',
      operation: 'credential_unseal',
      stage: 'post_check',
      providerName: 'Pollinations',
      modelId: 'community/sharktide/3D-agent',
      status: 'failed',
      severity: 'critical_error',
      originalError: VAULT_LOCKED_MSG,
      timelineMessage: `Verificación posterior: ${VAULT_LOCKED_MSG}`,
      diagnosis: original.diagnosis,
    });

    const latest = history.list({ ownerUid: 'owner-1' })[0];
    const md = history.exportMarkdown({ ownerUid: 'owner-1' });
    const json = history.exportJson({ ownerUid: 'owner-1' });
    const parsed = JSON.parse(json.content);

    // Markdown checks
    expect(md.eventCount).toBe(1);
    expect(md.content).toContain('# INFORME DE HISTORIAL MINATO');
    expect(md.content).toContain('### Evento 000001 — ERR_VAULT_LOCKED');
    expect(md.content).toContain('MINATO ProviderRegistry');
    expect(md.content).toContain('Pollinations/community/sharktide/3D-agent');
    expect(md.content).toContain('credential_unseal');
    expect(md.content).toContain('unseal_sealedKey');
    expect(md.content).toContain('#### Error original completo');
    expect(md.content).toContain('#### Diagnóstico estructural completo');
    expect(md.content).toContain('**errorCode:** ERR_VAULT_LOCKED');
    expect(md.content).toContain('**errorCategory:** unknown');
    expect(md.content).toContain('**originModule:** chat:credential_unseal');
    expect(md.content).toContain('**affectedStage:** unseal_sealedKey');
    expect(md.content).toContain('**originProvider:** Pollinations');
    expect(md.content).toContain('**originModel:** community/sharktide/3D-agent');
    expect(md.content).toContain('**canRetryAutomatically:** No (intentado: No)');
    expect(md.content).toContain(`**humanSummary:** ${VAULT_LOCKED_MSG}`);
    expect(md.content).toContain(`**technicalCause:** ${VAULT_LOCKED_MSG}`);
    expect(md.content).toContain('**impact:** Resultado parcial o fallido.');
    expect(md.content).toContain('**recoveryResult:** No se ejecutó recuperación adicional.');
    expect(md.content).toContain(
      '**suggestedAction:** Revisa la configuración y las credenciales en Proveedores.'
    );
    expect(md.content).toContain(`**rawOriginalError:** ${VAULT_LOCKED_MSG}`);
    expect(md.content).toContain('#### Línea de tiempo');
    expect(md.content).toContain(`[unseal_sealedKey]`);
    expect(md.content).toContain(VAULT_LOCKED_MSG);
    expect(md.content).toContain('Verificación posterior:');
    expect(md.content).toContain('#### Evidencias adicionales');
    expect(md.content).toContain('nestedEvidence');
    expect(md.content).toContain('zk4a10c2');
    expect(md.content).toContain('#### Resultado');

    // Automated field-by-field comparison between original entry and exported JSON
    expect(parsed.metadata.truncated).toBe(false);
    expect(parsed.metadata.redacted).toBe(true);
    expect(parsed.metadata.diagnosticSource).toBe('shared/executionDiagnostics');
    expect(parsed.events).toHaveLength(1);
    expect(parsed.diagnostics).toHaveLength(1);
    expect(parsed.errors).toHaveLength(1);

    const exportedEvent = parsed.events[0];
    const exportedError = parsed.errors[0];
    const exportedDiag = parsed.diagnostics[0];
    const sanitizedOriginal = sanitizeForExport(latest);

    expect(exportedEvent).toEqual(sanitizedOriginal);
    expect(exportedDiag.diagnosis).toEqual(sanitizedOriginal.diagnosis);
    expect(exportedDiag.timeline).toEqual(sanitizedOriginal.timeline);
    expect(exportedError.errorCode).toBe('ERR_VAULT_LOCKED');
    expect(exportedError.rawOriginalError).toBe(VAULT_LOCKED_MSG);
    expect(exportedError.technicalCause).toBe(VAULT_LOCKED_MSG);
    expect(exportedError.humanSummary).toBe(VAULT_LOCKED_MSG);
    expect(exportedError.impact).toBe('Resultado parcial o fallido.');
    expect(exportedError.recoveryResult).toBe('No se ejecutó recuperación adicional.');
    expect(exportedError.suggestedAction).toBe(
      'Revisa la configuración y las credenciales en Proveedores.'
    );
    expect(exportedError.timeline.length).toBe(2);
    expect(exportedError.timeline[0].timestamp <= exportedError.timeline[1].timestamp).toBe(true);
  });

  it('9-10. preserves unknown future fields and nested object hierarchy without stringifying objects', () => {
    const dir = makeTempDir('minato-export-nested-');
    const futureEntry = {
      id: 'exec-future-1',
      ownerUid: 'owner-1',
      timestamp: '2026-12-19T22:40:00.000Z',
      source: 'engineering',
      agentName: 'Future Agent',
      operation: 'future_op',
      stage: 'verify',
      providerName: 'OpenRouter',
      modelId: 'future/model-v9',
      outcome: 'bad',
      status: 'failed',
      severity: 'critical_error',
      durationMs: 320,
      retries: 2,
      keyRotations: 1,
      providerSwitches: [],
      recovered: false,
      originalError: 'Future nested diagnostic error',
      futureRootField: { schema: 'v9', flags: { strict: true, retriesLeft: 0 } },
      diagnosis: {
        errorCode: 'ERR_FUTURE_SCHEMA',
        errorCategory: 'unknown',
        originModule: 'engineering:future_op',
        affectedStage: 'verify',
        originProvider: 'OpenRouter',
        originModel: 'future/model-v9',
        canRetryAutomatically: false,
        recoveryAttempted: true,
        humanSummary: 'Error de esquema futuro',
        technicalCause: 'Estructura desconocida',
        impact: 'Falló verificación',
        recoveryResult: 'Escalado',
        suggestedAction: 'Actualizar adaptador',
        rawOriginalError: 'Future nested diagnostic error',
        futureDiagnostics: { traceId: 'tr-999', hops: ['a', 'b', 'c'] },
      },
      timeline: [
        {
          timestamp: '2026-12-19T22:40:01.000Z',
          status: 'failed',
          stage: 'verify',
          message: 'b'.repeat(420), // Longer than old 320-char cap
          customTimelineObj: { step: 2, code: 'X9' },
        },
        {
          timestamp: '2026-12-19T22:39:59.000Z',
          status: 'running',
          stage: 'init',
          message: 'Inicio',
        },
      ],
      metadata: {
        deepMeta: { layer: 2, tags: ['obs', 'export'] },
      },
    };

    fs.writeFileSync(path.join(dir, 'execution-history.json'), JSON.stringify([futureEntry]), 'utf8');
    const history = new ExecutionHistoryStore(dir);

    const json = JSON.parse(history.exportJson({ ownerUid: 'owner-1' }).content);
    const ev = json.events[0];
    expect(typeof ev.futureRootField).toBe('object');
    expect(ev.futureRootField).toEqual({ schema: 'v9', flags: { strict: true, retriesLeft: 0 } });
    expect(typeof ev.diagnosis.futureDiagnostics).toBe('object');
    expect(ev.diagnosis.futureDiagnostics).toEqual({ traceId: 'tr-999', hops: ['a', 'b', 'c'] });
    expect(typeof ev.metadata.deepMeta).toBe('object');
    expect(ev.metadata.deepMeta).toEqual({ layer: 2, tags: ['obs', 'export'] });

    // Chronological timeline order & full >320 char message preserved
    expect(json.diagnostics[0].timeline[0].stage).toBe('init');
    expect(json.diagnostics[0].timeline[1].stage).toBe('verify');
    expect(json.diagnostics[0].timeline[1].message.length).toBe(420);
    expect(json.diagnostics[0].timeline[1].customTimelineObj).toEqual({ step: 2, code: 'X9' });

    const md = history.exportMarkdown({ ownerUid: 'owner-1' }).content;
    expect(md).toContain('futureRootField');
    expect(md).toContain('futureDiagnostics');
    expect(md).toContain('tr-999');
    expect(md).toContain('deepMeta');
    expect(md).toContain('b'.repeat(420));
    expect(md).toContain('customTimelineObj');

    // UI shared view extracts the exact same extra fields
    const view = getStructuredDiagnosisView(ev as ExecutionEntryLike);
    expect(view.extraDiagnosisFields.map(([k]) => k)).toContain('futureDiagnostics');
    expect(view.extraEntryFields).toHaveProperty('futureRootField');
  });

  it('11. exports all 43 matching errors AND exceeds the old 500-record silent truncation cap', () => {
    const dir = makeTempDir('minato-export-43-');
    const history = new ExecutionHistoryStore(dir);

    for (let i = 0; i < 43; i++) {
      history.record({
        id: `exec-err-${i + 1}`,
        ownerUid: 'owner-43',
        timestamp: new Date(Date.UTC(2026, 11, 19, 22, 0, i)).toISOString(),
        source: 'chat',
        agentName: 'MINATO ProviderRegistry',
        operation: 'credential_unseal',
        stage: 'unseal_sealedKey',
        providerName: 'Pollinations',
        modelId: 'community/sharktide/3D-agent',
        status: 'failed',
        severity: 'critical_error',
        originalError: `${VAULT_LOCKED_MSG} [idx=${i + 1}]`,
        diagnosis: {
          errorCode: 'ERR_VAULT_LOCKED',
          humanSummary: `${VAULT_LOCKED_MSG} [idx=${i + 1}]`,
          technicalCause: `Cause ${i + 1}`,
          rawOriginalError: `${VAULT_LOCKED_MSG} [idx=${i + 1}]`,
        },
      });
    }
    // Add unrelated ok events that must not leak into bad export
    for (let i = 0; i < 5; i++) {
      history.record({
        id: `exec-ok-${i + 1}`,
        ownerUid: 'owner-43',
        source: 'documents',
        agentName: 'Docs',
        operation: 'read_doc',
        providerName: 'local',
        modelId: 'local',
        status: 'completed',
        severity: 'info',
      });
    }

    const md43 = history.exportMarkdown({ ownerUid: 'owner-43', outcome: 'bad' });
    const json43 = history.exportJson({ ownerUid: 'owner-43', outcome: 'bad' });
    const parsed43 = JSON.parse(json43.content);

    expect(md43.eventCount).toBe(43);
    expect(parsed43.events).toHaveLength(43);
    expect(parsed43.errors).toHaveLength(43);
    expect(parsed43.diagnostics).toHaveLength(43);
    for (let i = 1; i <= 43; i++) {
      expect(md43.content).toContain(`[idx=${i}]`);
      expect(parsed43.errors.some((e: { rawOriginalError: string }) => e.rawOriginalError.includes(`[idx=${i}]`))).toBe(true);
    }

    // Prove > 500 records are NOT truncated by list()'s 500 limit
    const bigDir = makeTempDir('minato-export-520-');
    const bigEntries = Array.from({ length: 520 }, (_, i) => ({
      id: `exec-big-${i + 1}`,
      ownerUid: 'owner-big',
      timestamp: new Date(Date.UTC(2026, 11, 19, 10, 0, i)).toISOString(),
      source: 'chat',
      agentName: 'Agent',
      operation: 'op',
      providerName: 'local',
      modelId: 'm',
      outcome: 'bad',
      status: 'failed',
      severity: 'critical_error',
      durationMs: 10,
      retries: 0,
      keyRotations: 0,
      providerSwitches: [],
      recovered: false,
      originalError: `err-${i + 1}`,
    }));
    fs.writeFileSync(path.join(bigDir, 'execution-history.json'), JSON.stringify(bigEntries), 'utf8');
    const bigHistory = new ExecutionHistoryStore(bigDir);
    expect(bigHistory.exportJson({ ownerUid: 'owner-big' }).eventCount).toBe(520);
    expect(bigHistory.exportMarkdown({ ownerUid: 'owner-big' }).eventCount).toBe(520);
  });

  it('12. filters (all, bad, failed, recovered, active/pending, warning, search, ownerUid) never mix diagnostics', () => {
    const dir = makeTempDir('minato-export-filters-');
    const history = new ExecutionHistoryStore(dir);

    history.record({
      id: 'f-ok',
      ownerUid: 'u1',
      source: 'documents',
      agentName: 'Docs',
      operation: 'save_doc',
      providerName: 'local',
      modelId: 'local',
      status: 'completed',
      severity: 'info',
    });
    history.record({
      id: 'f-err',
      ownerUid: 'u1',
      source: 'chat',
      agentName: 'ProviderRegistry',
      operation: 'credential_unseal',
      providerName: 'Pollinations',
      modelId: 'community/sharktide/3D-agent',
      status: 'failed',
      severity: 'critical_error',
      originalError: VAULT_LOCKED_MSG,
      diagnosis: { errorCode: 'ERR_VAULT_LOCKED', technicalCause: 'UNIQUE_CAUSE_VAULT' },
    });
    history.record({
      id: 'f-rec',
      ownerUid: 'u1',
      source: 'global_chat',
      agentName: 'Architect',
      operation: 'build_plan',
      providerName: 'Cerebras',
      modelId: 'gpt-oss-120b',
      status: 'recovered',
      recovered: true,
      originalError: 'HTTP 429 rate limit',
      recoverySummary: 'Recuperado via fallback Cerebras',
    });
    history.record({
      id: 'f-pend',
      ownerUid: 'u1',
      source: 'tasks',
      agentName: 'Worker',
      operation: 'run_task',
      providerName: 'Groq',
      modelId: 'llama',
      status: 'pending',
      severity: 'info',
    });
    history.record({
      id: 'f-warn',
      ownerUid: 'u1',
      source: 'live_studio',
      agentName: 'LiveStudio',
      operation: 'validate_preview',
      providerName: 'local',
      modelId: 'validator',
      status: 'completed_with_warnings',
      severity: 'warning',
      originalError: 'Minor warning in CSS',
    });
    history.record({
      id: 'f-other-user',
      ownerUid: 'u2',
      source: 'chat',
      agentName: 'OtherUser',
      operation: 'secret_op',
      providerName: 'local',
      modelId: 'm',
      status: 'failed',
      severity: 'critical_error',
      originalError: 'OTHER_USER_PRIVATE_ERR',
    });

    expect(history.exportJson({ ownerUid: 'u1' }).eventCount).toBe(5);
    expect(JSON.parse(history.exportJson({ ownerUid: 'u1', outcome: 'bad' }).content).events.map((e: { id: string }) => e.id)).toEqual(['f-err']);
    expect(JSON.parse(history.exportJson({ ownerUid: 'u1', status: 'failed' }).content).events.map((e: { id: string }) => e.id)).toEqual(['f-err']);
    expect(JSON.parse(history.exportJson({ ownerUid: 'u1', status: 'recovered' }).content).events.map((e: { id: string }) => e.id)).toEqual(['f-rec']);
    expect(JSON.parse(history.exportJson({ ownerUid: 'u1', outcome: 'active' }).content).events.map((e: { id: string }) => e.id)).toEqual(['f-pend']);
    expect(JSON.parse(history.exportJson({ ownerUid: 'u1', severity: 'warning' }).content).events.map((e: { id: string }) => e.id)).toEqual(['f-warn']);
    // Search matches deep diagnosis.technicalCause
    expect(JSON.parse(history.exportJson({ ownerUid: 'u1', search: 'UNIQUE_CAUSE_VAULT' }).content).events.map((e: { id: string }) => e.id)).toEqual(['f-err']);
    // Owner isolation
    expect(history.exportMarkdown({ ownerUid: 'u1' }).content).not.toContain('OTHER_USER_PRIVATE_ERR');
    expect(history.exportJson({ ownerUid: 'u1' }).content).not.toContain('OTHER_USER_PRIVATE_ERR');
  });

  it('13. redacts API keys, tokens, passphrases, recovery codes, private keys, and JWTs while preserving diagnostic context', () => {
    const fakeJwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF1234567890sig';
    const fakePem = '-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEF\n-----END PRIVATE KEY-----';
    const leaky = [
      VAULT_LOCKED_MSG,
      'apiKey=sk-proj-RealSecretValue1234567890',
      'groq=gsk_SuperSecretGroqKey999999',
      'firebase=AIzaSySecretFirebaseKey123456789012345',
      'recovery=MNTR-ABCD-1234-EF56-7890',
      'passphrase="MySuperVaultPassphrase!"',
      'recovery_code=9988-7766-5544',
      `Authorization: Bearer ${fakeJwt}`,
      fakePem,
    ].join(' | ');

    const redacted = redactSecrets(leaky);
    // Diagnostic context preserved verbatim
    expect(redacted).toContain(VAULT_LOCKED_MSG);
    expect(redacted).toContain('zk4a10c2');
    expect(redacted).toContain('passphrase o Recovery Code');
    // Secrets redacted
    expect(redacted).not.toContain('sk-proj-RealSecretValue1234567890');
    expect(redacted).not.toContain('gsk_SuperSecretGroqKey999999');
    expect(redacted).not.toContain('AIzaSySecretFirebaseKey123456789012345');
    expect(redacted).not.toContain('MNTR-ABCD-1234-EF56-7890');
    expect(redacted).not.toContain('MySuperVaultPassphrase!');
    expect(redacted).not.toContain('9988-7766-5544');
    expect(redacted).not.toContain(fakeJwt);
    expect(redacted).not.toContain('MIIEvgIBADANBgkqhkiG9w0BAQEF');

    const obj = sanitizeForExport({
      passphrase: 'secret-passphrase',
      recoveryCode: 'MNTR-1111-2222-3333-4444',
      privateKey: 'pem-body',
      firebaseApiKey: 'AIzaSyFakeKey12345678901234567890',
      safeContext: VAULT_LOCKED_MSG,
    });
    expect(obj.passphrase).toBe('[REDACTED]');
    expect(obj.recoveryCode).toBe('[REDACTED]');
    expect(obj.privateKey).toBe('[REDACTED]');
    expect(obj.firebaseApiKey).toBe('[REDACTED]');
    expect(obj.safeContext).toBe(VAULT_LOCKED_MSG);
  });

  it('14. exports legacy entries without diagnosis or timeline honestly with clear unavailability notices', () => {
    const dir = makeTempDir('minato-export-legacy-');
    const legacy = {
      id: 'exec-legacy-1',
      ownerUid: 'u1',
      timestamp: '2025-01-10T12:00:00.000Z',
      source: 'system',
      agentName: 'Legacy Worker',
      operation: 'old_backup',
      providerName: 'local',
      modelId: 'legacy-v1',
      outcome: 'bad',
      status: 'failed',
      durationMs: 123,
      retries: 0,
      keyRotations: 0,
      providerSwitches: [],
      recovered: false,
      originalError: 'Legacy failure message',
    };
    fs.writeFileSync(path.join(dir, 'execution-history.json'), JSON.stringify([legacy]), 'utf8');
    const history = new ExecutionHistoryStore(dir);

    const md = history.exportMarkdown({ ownerUid: 'u1' }).content;
    expect(md).toContain('exec-legacy-1');
    expect(md).toContain('Legacy failure message');
    expect(md).toContain('Diagnóstico estructural no disponible en este registro antiguo/informativo.');
    expect(md).toContain('Línea de tiempo no disponible para este registro.');

    const json = JSON.parse(history.exportJson({ ownerUid: 'u1' }).content);
    expect(json.statistics.withoutStructuredDiagnosis).toBe(1);
    expect(json.diagnostics[0].hasStructuredDiagnosis).toBe(false);
    expect(json.diagnostics[0].diagnosis).toBeNull();
    expect(json.diagnostics[0].hasTimeline).toBe(false);
    expect(json.errors[0].originalError).toBe('Legacy failure message');
    expect(json.errors[0].hasStructuredDiagnosis).toBe(false);
  });

  it('15. HTTP /api/intelligence/executions/export serves full MD, markdown alias, JSON, and all=1 preserving owner isolation', async () => {
    const dir = makeTempDir('minato-export-http-');
    const studioStore = new StudioStore(dir);
    const history = new ExecutionHistoryStore(dir);
    recordVaultLockedError(history, { ownerUid: 'owner-http' });
    recordVaultLockedError(history, { ownerUid: 'other-http', id: 'exec-other-http' });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as { minatoSession?: { uid: string; role: string } }).minatoSession = {
        uid: 'owner-http',
        role: 'owner',
      };
      next();
    });
    app.use(
      '/api/intelligence',
      createIntelligenceRouter({
        supervisor: {} as never,
        repairEngine: {} as never,
        providers: {} as never,
        studioStore,
        workspace: new WorkspaceManager(dir, makeTempDir('ws-exp-')),
        executionHistory: history,
      })
    );

    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const mdRes = await fetch(`${base}/api/intelligence/executions/export?format=md&outcome=bad`);
      expect(mdRes.status).toBe(200);
      const mdJson = (await mdRes.json()) as { eventCount: number; content: string };
      expect(mdJson.eventCount).toBe(1);
      expect(mdJson.content).toContain('ERR_VAULT_LOCKED');
      expect(mdJson.content).toContain(VAULT_LOCKED_MSG);
      expect(mdJson.content).not.toContain('exec-other-http');

      const mdAliasRes = await fetch(`${base}/api/intelligence/executions/export?format=markdown&all=1`);
      expect(mdAliasRes.status).toBe(200);
      const mdAlias = (await mdAliasRes.json()) as { eventCount: number; content: string };
      expect(mdAlias.eventCount).toBe(1);
      expect(mdAlias.content).toContain('Diagnóstico estructural completo');

      const jsonRes = await fetch(`${base}/api/intelligence/executions/export?format=json&all=1`);
      expect(jsonRes.status).toBe(200);
      const jsonEnvelope = (await jsonRes.json()) as { eventCount: number; content: string };
      expect(jsonEnvelope.eventCount).toBe(1);
      const payload = JSON.parse(jsonEnvelope.content);
      expect(payload.errors[0].errorCode).toBe('ERR_VAULT_LOCKED');
      expect(payload.errors[0].diagnosis.rawOriginalError).toBe(VAULT_LOCKED_MSG);
      expect(payload.events.some((e: { id: string }) => e.id === 'exec-other-http')).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
