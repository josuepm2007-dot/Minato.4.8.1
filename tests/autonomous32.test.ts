import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { analyzeAndDesignDatabase } from '../server/dbArchitect.ts';
import { UploadAnalyzerStore } from '../server/fileAnalyzer.ts';
import { IntelligenceLogCenter } from '../server/intelligenceLogs.ts';
import {
  getAllToolchainStatuses,
  runMultiLanguageAudit,
  SUPPORTED_LANGUAGES,
} from '../server/languageDiagnostics.ts';
import { GlobalOrchestrator } from '../server/orchestrator.ts';
import { ProviderRegistry } from '../server/providers.ts';
import { createIntelligenceRouter } from '../server/routes/intelligence.ts';
import {
  hashPayload,
  issueApprovalToken,
  issueSessionToken,
  requireApiSession,
} from '../server/security.ts';
import { StudioStore } from '../server/studioStore.ts';
import {
  MinatoAutonomousRepairEngine,
  MinatoAutonomousSupervisor,
} from '../server/supervisor.ts';
import { TaskContinuityManager } from '../server/taskContinuity.ts';
import type { GlobalChatRun } from '../server/types.ts';
import { UsageTracker } from '../server/usageTracker.ts';
import { WorkspaceManager } from '../server/workspace.ts';

function makeDummyRun(id: string, sessionId = 'sess-1', instruction = 'Auditar API'): GlobalChatRun {
  return {
    id,
    sessionId,
    instruction,
    mode: 'rounds',
    coordinationMode: 'auto',
    allowWorkspaceWrite: true,
    maxRounds: 2,
    freeModeOnly: true,
    orchestratorProvider: 'Groq',
    orchestratorModel: 'openai/gpt-oss-120b',
    status: 'running',
    createdAt: new Date().toISOString(),
    rounds: [
      {
        roundNumber: 1,
        orchestratorPlan: 'Plan inicial',
        contradictions: [],
        synthesis: '',
        executions: [
          {
            agentId: 'agent-analyst',
            agentName: 'Analista',
            role: 'analyst',
            specialty: 'Análisis',
            providerName: 'Groq',
            modelId: 'openai/gpt-oss-120b',
            status: 'completed',
            task: 'Analizar',
            round: 1,
            progress: 100,
            output: 'Análisis completado: estructura modular validada.',
          },
          {
            agentId: 'agent-developer',
            agentName: 'Programador',
            role: 'developer',
            specialty: 'Código',
            providerName: 'Pollinations',
            modelId: 'openai',
            status: 'error',
            task: 'Implementar',
            round: 1,
            progress: 40,
            output: '',
            error: 'Request timed out',
          },
        ],
      },
    ],
    finalSynthesis: '',
    liveNotes: [],
  };
}

describe('MINATO 3.2 — Autonomous Supervisor, Log Center, Repair Engine, Continuity, Diagnostics & DB Architect', () => {
  let tmpRoot: string;

  beforeAll(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'minato32-auto-'));
  });

  afterAll(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('Supervisor classifies cancellations, provider/model errors, code syntax, DB errors, and UI errors accurately', () => {
    const dataDir = path.join(tmpRoot, 'sup-diag');
    const logs = new IntelligenceLogCenter(dataDir);
    const continuity = new TaskContinuityManager(dataDir);
    const tracker = new UsageTracker(dataDir);
    const providers = new ProviderRegistry(tracker);
    const ws = new WorkspaceManager();
    const supervisor = new MinatoAutonomousSupervisor({
      logs,
      continuity,
      providers,
      workspace: ws,
      usageTracker: tracker,
    });

    const userCancel = supervisor.diagnoseFailure('Aborted', { cancelledByUser: true });
    expect(userCancel.errorType).toBe('user_cancelled');
    expect(userCancel.origin).toBe('user');
    expect(userCancel.shouldAutoRetry).toBe(false);
    expect(userCancel.recommendedAction).toBe('none_user_cancelled');

    const timeoutDiag = supervisor.diagnoseFailure('Stream timeout', {
      providerName: 'Groq',
      modelId: 'openai/gpt-oss-120b',
      timeoutTriggered: true,
    });
    expect(timeoutDiag.errorType).toBe('timeout');
    expect(timeoutDiag.cancellationKind).toBe('timeout');
    expect(timeoutDiag.shouldAutoRetry).toBe(true);

    const internalAbort = supervisor.diagnoseFailure('Channel closed', {
      internalAbort: true,
    });
    expect(internalAbort.errorType).toBe('internal_abort');
    expect(internalAbort.cancellationKind).toBe('internal');
    expect(internalAbort.shouldAutoRetry).toBe(true);

    expect(
      supervisor.diagnoseFailure('HTTP 401 invalid_api_key', { providerName: 'OpenAI' })
        .recommendedAction
    ).toBe('rotate_key_or_switch_provider');
    expect(
      supervisor.diagnoseFailure('HTTP 429 RESOURCE_EXHAUSTED quota limit: 0').errorType
    ).toBe('quota_exhausted');
    expect(
      supervisor.diagnoseFailure('HTTP 429 rate_limit_exceeded TPM').errorType
    ).toBe('rate_limit');
    expect(
      supervisor.diagnoseFailure('HTTP 413 payload too large context length exceeded')
        .recommendedAction
    ).toBe('compact_context_and_resume');
    expect(supervisor.diagnoseFailure('ECONNREFUSED 127.0.0.1:11434').errorType).toBe(
      'connection_error'
    );
    expect(supervisor.diagnoseFailure('HTTP 404 model not found').errorType).toBe(
      'model_unavailable'
    );
    expect(
      supervisor.diagnoseFailure('Respuesta vacía del proveedor').errorType
    ).toBe('empty_or_malformed');

    const syntaxDiag = supervisor.diagnoseFailure('SyntaxError: Unexpected token }', {
      componentOrFile: 'src/app.ts',
    });
    expect(syntaxDiag.errorType).toBe('code_syntax_or_runtime');
    expect(syntaxDiag.origin).toBe('project');
    expect(syntaxDiag.recommendedAction).toBe('repair_code_consensus');

    const dbDiag = supervisor.diagnoseFailure('SQLITE_CONSTRAINT: FOREIGN KEY constraint failed', {
      componentOrFile: 'schema/migration.sql',
    });
    expect(dbDiag.errorType).toBe('database_error');
    expect(dbDiag.origin).toBe('database');
    expect(dbDiag.severity).toBe('critical');

    const uiDiag = supervisor.diagnoseFailure('Cannot read properties of undefined', {
      componentOrFile: 'ui:GlobalChatTab',
    });
    expect(uiDiag.errorType).toBe('ui_runtime_error');
    expect(uiDiag.origin).toBe('ui');
  });

  it('IntelligenceLogCenter records 17 fields, persists across restarts, redacts secrets, filters, and builds Gemini package', () => {
    const dataDir = path.join(tmpRoot, 'log-center');
    const logs = new IntelligenceLogCenter(dataDir);

    const leakedKey = 'sk-proj-SECRETVALUE1234567890abcdef';
    const leakedGroq = 'gsk_supersecretgroqtoken9876543210';
    const leakedGoogle = 'AIzaSyDummySecretValue1234567890abcd';

    const inc1 = logs.recordIncident({
      agentName: 'Programador',
      providerName: 'Groq',
      modelId: 'openai/gpt-oss-120b',
      operation: 'generate_patch',
      componentOrFile: 'src/auth.ts',
      errorType: 'invalid_key',
      originalTechnicalMessage: `Failed with key ${leakedKey} and ${leakedGroq} and ${leakedGoogle}`,
      probableCause: `Bad token Bearer ${leakedKey}`,
      diagnosis: 'Key rejection upstream',
      proposedSolution: 'Rotate backup key',
      consultedModels: [
        {
          providerName: 'Pollinations',
          modelId: 'openai-fast',
          role: 'root_cause',
          summary: 'API key invalid',
          proposedActions: ['Rotate key'],
          riskScore: 1,
          confidence: 0.95,
          ok: true,
          durationMs: 120,
        },
      ],
      executedChanges: [
        {
          path: 'Groq',
          action: 'model_switch',
          summary: 'Switched to backup key',
        },
      ],
      testResults: {
        passed: true,
        staticChecksOk: true,
        testsExecuted: true,
        testsOk: true,
        details: 'Verified cleanly',
        regressionsDetected: false,
        rolledBack: false,
      },
      finalStatus: 'resolved',
      durationMs: 420,
      severity: 'critical',
      origin: 'provider',
      runId: 'run-corr-1',
    });

    const inc2 = logs.recordIncident({
      agentName: 'Auditor',
      providerName: 'Gemini',
      modelId: 'gemini-3.5-flash-lite',
      operation: 'audit_code',
      componentOrFile: 'src/auth.ts',
      errorType: 'code_syntax_or_runtime',
      originalTechnicalMessage: 'TS1005: ; expected',
      finalStatus: 'pending',
      severity: 'error',
      origin: 'project',
      runId: 'run-corr-1',
    });

    // Verify all 17 fields
    expect(inc1.id).toMatch(/^inc-/);
    expect(inc1.timestamp).toBeTruthy();
    expect(inc1.agentName).toBe('Programador');
    expect(inc1.providerName).toBe('Groq');
    expect(inc1.modelId).toBe('openai/gpt-oss-120b');
    expect(inc1.operation).toBe('generate_patch');
    expect(inc1.componentOrFile).toBe('src/auth.ts');
    expect(inc1.errorType).toBe('invalid_key');
    expect(inc1.originalTechnicalMessage).not.toContain(leakedKey);
    expect(inc1.originalTechnicalMessage).not.toContain(leakedGroq);
    expect(inc1.originalTechnicalMessage).not.toContain(leakedGoogle);
    expect(inc1.originalTechnicalMessage).toContain('[REDACTED]');
    expect(inc1.probableCause).not.toContain(leakedKey);
    expect(inc1.diagnosis).toBe('Key rejection upstream');
    expect(inc1.proposedSolution).toBe('Rotate backup key');
    expect(inc1.consultedModels).toHaveLength(1);
    expect(inc1.executedChanges).toHaveLength(1);
    expect(inc1.testResults?.passed).toBe(true);
    expect(inc1.finalStatus).toBe('resolved');
    expect(inc1.durationMs).toBe(420);

    // Correlation across same runId
    expect(inc2.relatedIncidentIds).toContain(inc1.id);

    // Persistence across new instance + JSONL mirror
    expect(fs.existsSync(path.join(dataDir, 'intelligence-logs.json'))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'intelligence-logs.jsonl'))).toBe(true);
    const reloaded = new IntelligenceLogCenter(dataDir);
    expect(reloaded.listIncidents({ modelId: 'gemini-3.5-flash-lite' })).toHaveLength(1);
    expect(reloaded.listIncidents({ agentName: 'Programador' })).toHaveLength(1);
    expect(reloaded.listIncidents({ search: 'TS1005' })).toHaveLength(1);

    // Exports & secret sanitization across JSON, JSONL, Markdown, HTML & Gemini Package
    for (const fmt of ['json', 'jsonl', 'markdown', 'html'] as const) {
      const exp = reloaded.exportReport(fmt);
      expect(exp.content.length).toBeGreaterThan(20);
      expect(exp.content).not.toContain(leakedKey);
      expect(exp.content).not.toContain(leakedGroq);
      expect(exp.content).not.toContain(leakedGoogle);
    }

    const pkg = reloaded.buildGeminiDiagnosticPackage({
      activeProjectPath: '/sandbox/demo',
      availableProviders: ['Groq:openai/gpt-oss-120b (free)'],
      attributions: [{ path: 'src/auth.ts', status: 'modified', summary: 'Patched' }],
    });
    const pkgStr = JSON.stringify(pkg);
    expect(pkg.sanitized).toBe(true);
    expect(pkg.affectedComponents).toContain('src/auth.ts');
    expect(pkg.pendingIssues.length).toBe(1);
    expect(pkgStr).not.toContain(leakedKey);
    expect(pkgStr).not.toContain(leakedGroq);
  });

  it('RepairEngine consults free models by priority, applies consensus fixes, and automatically rolls back on regression', async () => {
    const dataDir = path.join(tmpRoot, 'repair-data');
    const projDir = path.join(tmpRoot, 'repair-proj');
    fs.mkdirSync(path.join(projDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(projDir, 'src/math.ts'),
      'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
      'utf-8'
    );

    const logs = new IntelligenceLogCenter(dataDir);
    const continuity = new TaskContinuityManager(dataDir);
    const tracker = new UsageTracker(dataDir);
    const registry = new ProviderRegistry(tracker);
    registry.upsert('Groq', {
      type: 'openai_compatible',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'openai/gpt-oss-120b',
      key: 'gsk_free_consult_1',
      enabled: true,
      priority: 10,
      accessTier: 'free',
    });
    registry.upsert('OpenAI', {
      type: 'openai_compatible',
      url: 'https://api.openai.com/v1/chat/completions',
      model: 'gpt-6.2-sol',
      key: 'sk-paid-consult-1',
      enabled: true,
      priority: 5,
      accessTier: 'paid',
    });

    const ws = new WorkspaceManager();
    ws.authorizeProject(projDir);
    const supervisor = new MinatoAutonomousSupervisor({
      logs,
      continuity,
      providers: registry,
      workspace: ws,
      usageTracker: tracker,
    });
    const engine = new MinatoAutonomousRepairEngine({
      supervisor,
      providers: registry,
      workspace: ws,
      usageTracker: tracker,
    });

    // Free-mode prioritization skips paid OpenAI despite lower priority number
    const freeTargets = engine.selectConsultationTargets(true, false, 3);
    expect(freeTargets.some((t) => t.providerName === 'Groq')).toBe(true);
    expect(freeTargets.some((t) => t.providerName === 'OpenAI')).toBe(false);

    const dnsSpy = vi
      .spyOn(dns, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    const origFetch = globalThis.fetch;

    try {
      // 1) Regression scenario: proposed patch introduces a TypeScript syntax error -> MUST rollback!
      globalThis.fetch = vi.fn(async () => {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: 'Intento de parche con error de sintaxis',
                    riskScore: 2,
                    confidence: 0.9,
                    proposedActions: ['Reemplazar return'],
                    changes: [
                      {
                        path: 'src/math.ts',
                        action: 'modify',
                        reason: 'Test rollback',
                        edits: [
                          {
                            search: 'return a + b;',
                            replace: 'return a + ; // broken syntax',
                          },
                        ],
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }) as typeof fetch;

      const rollbackRes = await engine.runRepairCycle({
        projectPath: projDir,
        taskDescription: 'Optimizar src/math.ts',
        freeModeOnly: true,
        allowPaid: false,
        approvedWrite: true,
        approvedExec: false,
      });

      expect(rollbackRes.rolledBack).toBe(true);
      expect(rollbackRes.appliedFiles).toHaveLength(0);
      expect(rollbackRes.incident.finalStatus).toBe('escalated');
      expect(rollbackRes.incident.testResults?.regressionsDetected).toBe(true);
      expect(rollbackRes.incident.testResults?.rolledBack).toBe(true);
      expect(rollbackRes.incident.executedChanges.some((c) => c.action === 'rollback')).toBe(
        true
      );
      // Original file content must be 100% intact
      expect(fs.readFileSync(path.join(projDir, 'src/math.ts'), 'utf-8')).toContain(
        'return a + b;'
      );

      // 2) Successful fix scenario: start with a broken file, repair fixes it cleanly
      fs.writeFileSync(
        path.join(projDir, 'src/math.ts'),
        'export function add(a: number, b: number): number {\n  return a + ;\n}\n',
        'utf-8'
      );
      globalThis.fetch = vi.fn(async () => {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: 'Restaurado operando faltante en suma',
                    riskScore: 1,
                    confidence: 0.98,
                    proposedActions: ['Corregir expresión return a + b'],
                    changes: [
                      {
                        path: 'src/math.ts',
                        action: 'modify',
                        reason: 'Corregir error de sintaxis TS',
                        edits: [
                          {
                            search: 'return a + ;',
                            replace: 'return a + b;',
                          },
                        ],
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }) as typeof fetch;

      const fixedRes = await engine.runRepairCycle({
        projectPath: projDir,
        taskDescription: 'Reparar src/math.ts',
        freeModeOnly: true,
        allowPaid: false,
        approvedWrite: true,
        approvedExec: false,
      });
      expect(fixedRes.rolledBack).toBe(false);
      expect(fixedRes.appliedFiles).toEqual(['src/math.ts']);
      expect(fixedRes.incident.finalStatus).toBe('resolved');
      expect(fixedRes.incident.testResults?.passed).toBe(true);
      expect(fs.readFileSync(path.join(projDir, 'src/math.ts'), 'utf-8')).toContain(
        'return a + b;'
      );
    } finally {
      globalThis.fetch = origFetch;
      dnsSpy.mockRestore();
    }
  }, 15_000);

  it('TaskContinuityManager deduplicates active tasks, enforces retry budgets, and blocks auto-resume after user cancellation', async () => {
    const dataDir = path.join(tmpRoot, 'continuity-data');
    const wsDir = path.join(tmpRoot, 'continuity-ws');
    fs.mkdirSync(wsDir, { recursive: true });

    const manager = new TaskContinuityManager(dataDir);
    const run1 = makeDummyRun('run-active-1', 'sess-1', 'Construir panel de métricas');
    manager.saveCheckpoint({
      taskId: 'task-1',
      run: run1,
      currentRound: 1,
      projectPath: wsDir,
      status: 'active',
      completedAgentIds: ['agent-analyst'],
      failedAgentIds: ['agent-developer'],
      cancelledByUser: false,
      maxRepairAttempts: 2,
    });

    const dup = manager.findDuplicateActiveTask(
      'sess-1',
      '  construir   panel de métricas ',
      wsDir
    );
    expect(dup?.runId).toBe('run-active-1');

    // Persists across restart including projectPath
    const reloaded = new TaskContinuityManager(dataDir);
    const cp = reloaded.getCheckpointByRunId('run-active-1');
    expect(cp?.projectPath).toBe(wsDir);
    expect(reloaded.canAutoRecover('run-active-1').allowed).toBe(true);

    // Exhaust repair budget
    reloaded.incrementRepairAttempt('run-active-1');
    reloaded.incrementRepairAttempt('run-active-1');
    expect(reloaded.canAutoRecover('run-active-1').allowed).toBe(false);

    // User-cancelled run must never auto-recover
    const runCancelled = makeDummyRun('run-user-cancel', 'sess-1', 'Tarea cancelada');
    reloaded.saveCheckpoint({
      taskId: 'task-2',
      run: runCancelled,
      currentRound: 1,
      projectPath: wsDir,
      status: 'user_cancelled',
      completedAgentIds: [],
      failedAgentIds: ['agent-developer'],
      cancelledByUser: true,
    });
    expect(reloaded.canAutoRecover('run-user-cancel').allowed).toBe(false);
    expect(() => reloaded.buildResumeContext('run-user-cancel')).toThrow(/cancelada por el usuario/i);

    // Orchestrator resumeFromCheckpoint guards user_cancelled unless forceManualResume=true
    const studioData = path.join(tmpRoot, 'continuity-orch');
    const prevDir = process.env.MINATO_DATA_DIR;
    process.env.MINATO_DATA_DIR = studioData;

    const dnsSpy = vi
      .spyOn(dns, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Reanudado manualmente con éxito.' } }],
          usage: { prompt_tokens: 15, completion_tokens: 10, total_tokens: 25 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      const tracker = new UsageTracker(studioData);
      const providers = new ProviderRegistry(tracker);
      const studioStore = new StudioStore(studioData);
      const ws = new WorkspaceManager();
      ws.authorizeProject(wsDir);
      const logs = new IntelligenceLogCenter(studioData);
      const continuity = new TaskContinuityManager(studioData);
      const supervisor = new MinatoAutonomousSupervisor({
        logs,
        continuity,
        providers,
        workspace: ws,
        usageTracker: tracker,
      });
      const orchestrator = new GlobalOrchestrator(
        providers,
        studioStore,
        ws,
        new UploadAnalyzerStore(),
        tracker,
        undefined,
        { supervisor, continuity }
      );

      continuity.saveCheckpoint({
        taskId: 'task-cancel-orch',
        run: runCancelled,
        currentRound: 1,
        projectPath: wsDir,
        status: 'user_cancelled',
        completedAgentIds: ['agent-analyst'],
        failedAgentIds: ['agent-developer'],
        cancelledByUser: true,
      });

      const autoAttempt = async () => {
        for await (const _ev of orchestrator.resumeFromCheckpoint('run-user-cancel', {
          forceManualResume: false,
        })) {
          // should throw before yielding
        }
      };
      await expect(autoAttempt()).rejects.toThrow(/cancelada manualmente/i);

      const resumedEvents: string[] = [];
      for await (const ev of orchestrator.resumeFromCheckpoint('run-user-cancel', {
        forceManualResume: true,
      })) {
        resumedEvents.push(ev.event);
      }
      expect(resumedEvents).toContain('run_started');
      expect(resumedEvents).toContain('run_done');
    } finally {
      globalThis.fetch = origFetch;
      dnsSpy.mockRestore();
      if (prevDir === undefined) delete process.env.MINATO_DATA_DIR;
      else process.env.MINATO_DATA_DIR = prevDir;
    }
  }, 15_000);

  it('Universal Multi-Language Diagnostics supports 22 languages, catches real syntax/security errors, and reports missing compilers honestly', async () => {
    expect(SUPPORTED_LANGUAGES.length).toBeGreaterThanOrEqual(22);
    const toolchains = await getAllToolchainStatuses();
    expect(toolchains.length).toBe(SUPPORTED_LANGUAGES.length);
    expect(toolchains.find((t) => t.language === 'TypeScript')?.installed).toBe(true);
    expect(toolchains.find((t) => t.language === 'JavaScript')?.installed).toBe(true);

    const langWs = path.join(tmpRoot, 'lang-ws');
    fs.mkdirSync(langWs, { recursive: true });
    fs.writeFileSync(path.join(langWs, 'bad.ts'), 'const n: number = ;\n', 'utf-8');
    fs.writeFileSync(path.join(langWs, 'bad.json'), '{ "broken": ', 'utf-8');
    fs.writeFileSync(path.join(langWs, 'bad.yaml'), '\tkey: value\n', 'utf-8');
    fs.writeFileSync(
      path.join(langWs, 'bad.html'),
      '<html><script>document.write("x")</html>',
      'utf-8'
    );
    fs.writeFileSync(path.join(langWs, 'bad.css'), 'body { color: red;\n', 'utf-8');
    fs.writeFileSync(path.join(langWs, 'danger.sql'), 'DROP TABLE users;\nDELETE FROM logs;\n', 'utf-8');
    fs.writeFileSync(path.join(langWs, 'bad.py'), 'def broken(:\n  pass\n', 'utf-8');

    const wm = new WorkspaceManager();
    wm.authorizeProject(langWs);
    const report = await runMultiLanguageAudit(wm, langWs, 100);

    expect(report.ok).toBe(false);
    expect(report.totalErrors).toBeGreaterThanOrEqual(4);
    expect(report.languagesDetected).toEqual(
      expect.arrayContaining(['TypeScript', 'JSON', 'YAML', 'HTML', 'CSS', 'SQL', 'Python'])
    );
    expect(report.fileReports.find((f) => f.file === 'bad.ts')?.ok).toBe(false);
    expect(report.fileReports.find((f) => f.file === 'bad.json')?.ok).toBe(false);
    expect(report.fileReports.find((f) => f.file === 'bad.yaml')?.ok).toBe(false);
    expect(report.fileReports.find((f) => f.file === 'bad.html')?.ok).toBe(false);
    expect(report.fileReports.find((f) => f.file === 'bad.css')?.ok).toBe(false);
    expect(report.fileReports.find((f) => f.file === 'danger.sql')?.issues.length).toBeGreaterThanOrEqual(2);

    const pyReport = report.fileReports.find((f) => f.file === 'bad.py');
    const pyTool = toolchains.find((t) => t.language === 'Python');
    if (pyTool?.installed) {
      expect(pyReport?.checkedWithExternalTool).toBe(true);
      expect(pyReport?.ok).toBe(false);
    } else {
      expect(pyReport?.checkedWithExternalTool).toBe(false);
    }
  });

  it('Dynamic DB Architect generates ER Mermaid, DDL, migrations, ORM snippets, warnings, and production guards', () => {
    const res = analyzeAndDesignDatabase({
      dialect: 'postgresql',
      orm: 'drizzle',
      isProductionTarget: true,
      hasBackupVerified: false,
      tables: [
        {
          name: 'users',
          columns: [
            { name: 'id', type: 'SERIAL', primaryKey: true, nullable: false },
            { name: 'email', type: 'TEXT', nullable: false, unique: true },
          ],
        },
        {
          name: 'orders',
          columns: [
            {
              name: 'user_id',
              type: 'INTEGER',
              nullable: false,
              references: { table: 'users', column: 'id', onDelete: 'CASCADE' },
            },
            {
              name: 'ghost_id',
              type: 'INTEGER',
              references: { table: 'nonexistent', column: 'id' },
            },
          ],
        },
      ],
    });

    expect(res.erMermaid).toContain('erDiagram');
    expect(res.erMermaid).toContain('users ||--o{ orders');
    expect(res.ddlSql).toContain('CREATE TABLE IF NOT EXISTS users');
    expect(res.migrationSql).toContain('BEGIN;');
    expect(res.migrationSql).toContain('COMMIT;');
    expect(res.ormSnippet).toContain('pgTable');
    expect(res.indexRecommendations.some((i) => i.includes('idx_orders_user_id'))).toBe(true);
    expect(res.integrityWarnings.some((w) => w.includes('PRIMARY KEY'))).toBe(true);
    expect(res.integrityWarnings.some((w) => w.includes('nonexistent'))).toBe(true);
    expect(res.integrityWarnings.some((w) => w.includes('PRODUCCIÓN'))).toBe(true);
    expect(res.productionSafe).toBe(false);
    expect(res.requiresExplicitApproval).toBe(true);

    const mongo = analyzeAndDesignDatabase({
      dialect: 'mongodb',
      orm: 'prisma',
      tables: [
        {
          name: 'events',
          columns: [{ name: 'id', type: 'TEXT', primaryKey: true, nullable: false }],
        },
      ],
    });
    expect(mongo.ddlSql).toContain('db.createCollection("events"');
    expect(mongo.ormSnippet).toContain('model events');
  });

  it('Intelligence HTTP routes enforce approval tokens, log client errors, filter by modelId, export reports, and align with App navigation', async () => {
    const dataDir = path.join(tmpRoot, 'http-data');
    const wsDir = path.join(tmpRoot, 'http-ws');
    fs.mkdirSync(wsDir, { recursive: true });

    const logs = new IntelligenceLogCenter(dataDir);
    const continuity = new TaskContinuityManager(dataDir);
    const tracker = new UsageTracker(dataDir);
    const providers = new ProviderRegistry(tracker);
    const studioStore = new StudioStore(dataDir);
    const ws = new WorkspaceManager();
    ws.authorizeProject(wsDir);
    const supervisor = new MinatoAutonomousSupervisor({
      logs,
      continuity,
      providers,
      workspace: ws,
      usageTracker: tracker,
    });
    const repairEngine = new MinatoAutonomousRepairEngine({
      supervisor,
      providers,
      workspace: ws,
      usageTracker: tracker,
    });

    const app = express();
    app.use(express.json());
    app.use('/api', requireApiSession);
    app.use(
      '/api/intelligence',
      createIntelligenceRouter({
        supervisor,
        repairEngine,
        providers,
        studioStore,
        workspace: ws,
      })
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const session = issueSessionToken('workspace');
    const headers = {
      'Content-Type': 'application/json',
      'X-Minato-Session': session.token,
      'X-Minato-CSRF': session.csrfToken,
    };

    try {
      // 1) Report UI runtime error
      const uiRes = await fetch(`http://127.0.0.1:${port}/api/intelligence/client-error`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          component: 'GlobalChatTab',
          operation: 'render_cards',
          message: 'TypeError: Cannot read properties of null',
        }),
      });
      expect(uiRes.status).toBe(200);
      const uiData = (await uiRes.json()) as {
        incident: { origin: string; componentOrFile: string; id: string };
      };
      expect(uiData.incident.origin).toBe('ui');
      expect(uiData.incident.componentOrFile).toBe('ui:GlobalChatTab');

      // Seed second model log to test modelId filtering
      logs.recordIncident({
        ownerUid: 'local',
        agentName: 'Programador',
        providerName: 'Groq',
        modelId: 'model-alpha-test',
        operation: 'unit_test',
        componentOrFile: 'src/index.ts',
        errorType: 'rate_limit',
        originalTechnicalMessage: 'HTTP 429 limit with secret gsk_secret_http_12345678901234567890',
        severity: 'warning',
        origin: 'provider',
      });

      const logsRes = await fetch(
        `http://127.0.0.1:${port}/api/intelligence/logs?modelId=model-alpha-test`,
        { headers }
      );
      expect(logsRes.status).toBe(200);
      const logsBody = (await logsRes.json()) as {
        incidents: Array<{ modelId: string }>;
        distinct: { modelIds: string[] };
      };
      expect(logsBody.incidents).toHaveLength(1);
      expect(logsBody.distinct.modelIds).toContain('model-alpha-test');

      // 2) Export & Gemini package must redact secrets
      const exportRes = await fetch(
        `http://127.0.0.1:${port}/api/intelligence/export?format=markdown`,
        { headers }
      );
      expect(exportRes.status).toBe(200);
      const expBody = (await exportRes.json()) as { content: string };
      expect(expBody.content).not.toContain('gsk_secret_http_');

      const pkgRes = await fetch(`http://127.0.0.1:${port}/api/intelligence/gemini-package`, {
        headers,
      });
      expect(pkgRes.status).toBe(200);
      const pkgText = await pkgRes.text();
      expect(pkgText).not.toContain('gsk_secret_http_');

      // 3) Mutating repair without approvalToken must be rejected (403)
      const unapprovedRepair = await fetch(`http://127.0.0.1:${port}/api/intelligence/repair`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          incidentId: uiData.incident.id,
          projectPath: wsDir,
          approvedWrite: true,
          approvedExec: false,
        }),
      });
      expect(unapprovedRepair.status).toBe(403);

      // 4) DB design save without approvalToken -> 403; with valid approvalToken -> 200 + writes file
      const unapprovedDb = await fetch(`http://127.0.0.1:${port}/api/intelligence/db/design`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          dialect: 'sqlite',
          orm: 'drizzle',
          applyToWorkspace: true,
          targetRelativePath: 'schema/init.sql',
          tables: [{ name: 'items', columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }] }],
        }),
      });
      expect(unapprovedDb.status).toBe(403);

      const dbToken = issueApprovalToken(
        'db_migration_apply',
        hashPayload({ dialect: 'sqlite', targetRelativePath: 'schema/init.sql' })
      );
      const approvedDb = await fetch(`http://127.0.0.1:${port}/api/intelligence/db/design`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          dialect: 'sqlite',
          orm: 'drizzle',
          applyToWorkspace: true,
          targetRelativePath: 'schema/init.sql',
          approvalToken: dbToken,
          tables: [{ name: 'items', columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }] }],
        }),
      });
      expect(approvedDb.status).toBe(200);
      expect(ws.readFile('schema/init.sql', wsDir)).toContain('CREATE TABLE IF NOT EXISTS items');

      // 5) Checkpoints endpoint
      const cpRes = await fetch(`http://127.0.0.1:${port}/api/intelligence/checkpoints`, {
        headers,
      });
      expect(cpRes.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // UI navigation contract check in App.tsx
    const appSrc = fs.readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf-8');
    const navIds = Array.from(appSrc.matchAll(/\{\s*id:\s*'([a-z-]+)'\s*,\s*label:/g)).map(
      (m) => m[1]
    );
    expect(navIds).toContain('intelligence');
    expect(navIds).toContain('global-chat');
    for (const id of navIds) {
      expect(appSrc).toContain(`activeTab === '${id}'`);
    }
    expect(crypto.randomUUID()).toBeTruthy();
  });

  it('GlobalOrchestrator refreshes agent timeout budget across provider_fallback and active streaming chunks', async () => {
    const studioData = path.join(tmpRoot, 'fallback-timeout-orch');
    const prevDir = process.env.MINATO_DATA_DIR;
    process.env.MINATO_DATA_DIR = studioData;

    try {
      const tracker = new UsageTracker(studioData);
      const providers = new ProviderRegistry(tracker);
      providers.upsert('Groq', {
        type: 'openai_compatible',
        url: 'https://api.groq.com/openai/v1/chat/completions',
        key: 'gsk_test_primary_1234567890',
        model: 'openai/gpt-oss-120b',
        priority: 1,
        enabled: true,
      });
      providers.upsert('Cohere', {
        type: 'openai_compatible',
        url: 'https://api.cohere.ai/compatibility/v1/chat/completions',
        key: 'co_test_fallback_1234567890',
        model: 'command-a-03-2025',
        priority: 2,
        enabled: true,
      });

      const studioStore = new StudioStore(studioData);
      const baseSettings = studioStore.getSettings();
      vi.spyOn(studioStore, 'getSettings').mockReturnValue({
        ...baseSettings,
        defaultAgentTimeoutSec: 0.35, // 350ms attempt timeout, 700ms hard cap
      });

      const ws = new WorkspaceManager();
      const orchestrator = new GlobalOrchestrator(
        providers,
        studioStore,
        ws,
        new UploadAnalyzerStore(),
        tracker
      );

      vi.spyOn(providers, 'ask').mockResolvedValue({
        provider: 'Groq',
        model: 'openai/gpt-oss-120b',
        response: '{"plan":"Plan rápido","tasks":{"agent-analyst":"Analizar brevemente"}}',
      });

      vi.spyOn(providers, 'askStream').mockImplementation(async function* (
        _messages,
        _preferred,
        signal,
        opts
      ) {
        if (opts?.telemetry?.taskType === 'global_synthesis') {
          yield { event: 'start', provider: 'Groq', model: 'openai/gpt-oss-120b' };
          yield { event: 'chunk', provider: 'Groq', model: 'openai/gpt-oss-120b', delta: 'Síntesis OK' };
          yield { event: 'done', provider: 'Groq', model: 'openai/gpt-oss-120b', response: 'Síntesis OK' };
          return;
        }
        // Simulate primary provider stalling 220ms before falling back
        await new Promise((r) => setTimeout(r, 220));
        if (signal?.aborted) throw new Error('Aborted before fallback');
        yield {
          event: 'provider_fallback',
          fromProvider: 'Groq',
          fromModel: 'openai/gpt-oss-120b',
          toProvider: 'Cohere',
          toModel: 'command-a-03-2025',
          errorCategory: 'timeout',
          reason: 'Timeout en primario',
          attempt: 1,
        };
        // Simulate fallback provider taking another 230ms (450ms total > 350ms initial window)
        await new Promise((r) => setTimeout(r, 230));
        if (signal?.aborted) throw new Error('Aborted after fallback');
        yield { event: 'start', provider: 'Cohere', model: 'command-a-03-2025' };
        yield { event: 'chunk', provider: 'Cohere', model: 'command-a-03-2025', delta: 'Respuesta recuperada OK' };
        yield { event: 'done', provider: 'Cohere', model: 'command-a-03-2025', response: 'Respuesta recuperada OK' };
      });

      const events: string[] = [];
      let agentFinalStatus = '';
      let agentOutput = '';
      for await (const ev of orchestrator.runStream({
        instruction: 'Validar timeout de fallback',
        mode: 'parallel',
        coordinationMode: 'auto',
        agentIds: ['agent-analyst'],
        allowWorkspaceWrite: false,
      })) {
        events.push(ev.event);
        if (ev.event === 'agent_done') {
          agentFinalStatus = ev.execution.status;
          agentOutput = ev.execution.output;
        }
      }

      expect(events).toContain('recovery_event');
      expect(agentFinalStatus).toBe('completed');
      expect(agentOutput).toContain('Respuesta recuperada OK');
    } finally {
      vi.restoreAllMocks();
      if (prevDir === undefined) delete process.env.MINATO_DATA_DIR;
      else process.env.MINATO_DATA_DIR = prevDir;
    }
  });
});

