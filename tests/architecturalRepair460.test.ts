import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AutonomousControlHub } from '../server/autonomous/autonomousControlHub.ts';
import {
  listSkillVerificationContracts,
  SKILL_VERIFICATION_CONTRACTS,
  SkillExecutionEngine,
} from '../server/autonomous/skillExecutionEngine.ts';
import { ToolCapabilityRegistry } from '../server/capabilities/toolRegistry.ts';
import { isContextOverflowError, parseTpmWindowHint } from '../server/contextBudgetManager.ts';
import { SkillRegistry } from '../server/engineering/skills/registry.ts';
import { McpClientManager } from '../server/mcp/client.ts';
import { MultiAgentMessageBus } from '../server/orchestrator/messageBus.ts';
import {
  formatOpenAICompatibleHttpError,
  PROVIDER_PRESETS,
} from '../server/providers.ts';
import {
  classifyDetailedAiError,
  KeyPoolManager,
} from '../server/resilience/keyEngine.ts';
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
      // ignore cleanup failures
    }
  }
});

describe('MINATO 4.6.0 — Architectural Repair Regression Suite', () => {
  it('Skills: todas las 25 Skills tienen contrato especializado y rechazan workspace.inspect / workflow.status', () => {
    const registry = new SkillRegistry();
    const allSkills = registry.list({ status: 'active' });
    expect(allSkills).toHaveLength(25);
    expect(listSkillVerificationContracts()).toHaveLength(25);

    const engine = new SkillExecutionEngine({ skillRegistry: registry });
    const records = engine.prepareSkillsForExecution({
      ownerUid: 'audit-repair',
      instruction: 'Audita las 25 Skills',
      explicitSkillIds: allSkills.map((s) => s.id),
      availableTools: [],
    });
    expect(records).toHaveLength(25);
    engine.buildInjectedContext(records, ['agent-architect', 'agent-auditor']);

    // Generic tools MUST NEVER promote ANY of the 25 Skills — even with explicit skillId
    const genericTools = [
      'native:workspace.inspect',
      'native:workspace.list',
      'native:workspace.read',
      'native:workflow.status',
    ];
    for (const toolId of genericTools) {
      const promoted = engine.recordSkillEvidence(records, {
        toolId,
        agentId: 'agent-architect',
        operation: `agent-architect:${toolId}`,
        evidence: {
          id: `ev-${toolId}`,
          type: 'report',
          label: 'Generic tool',
          verified: true,
          detail: 'Read/status only',
          timestamp: new Date().toISOString(),
        },
        verified: true,
      });
      expect(promoted, `Herramienta genérica ${toolId} no debe verificar Skills`).toHaveLength(0);
    }

    // Explicit skillId with workflow.status must also be REJECTED_GENERIC
    const explicitLearning = engine.recordSkillEvidence(records, {
      skillId: 'skill-continuous-learning-gate',
      toolId: 'native:workflow.status',
      agentId: 'agent-auditor',
      operation: 'agent-auditor:native:workflow.status',
      verified: true,
    });
    expect(explicitLearning).toHaveLength(0);

    const finalizedGeneric = engine.finalizeSkills('audit-repair', records, { executed: true });
    expect(finalizedGeneric.every((r) => r.state === 'SKIPPED')).toBe(true);
    expect(finalizedGeneric.every((r) => r.verifiedUsed === false)).toBe(true);
    expect(finalizedGeneric.every((r) => (r.verificationRecords?.length || 0) > 0)).toBe(true);

    // Now test specialized proof on ONLY `skill-threejs-webgl-3d` and `skill-git-worktree-isolation`
    const freshRecords = engine.prepareSkillsForExecution({
      ownerUid: 'audit-repair-2',
      instruction: 'Valida Three.js y Git',
      explicitSkillIds: allSkills.map((s) => s.id),
      availableTools: [],
    });
    engine.buildInjectedContext(freshRecords, ['agent-developer']);

    const promotedWebgl = engine.recordSkillEvidence(freshRecords, {
      skillId: 'skill-threejs-webgl-3d',
      toolId: 'cap:webgl_three_validator',
      agentId: 'agent-developer',
      operation: 'agent-developer:cap:webgl_three_validator',
      evidence: {
        id: 'ev-webgl-1',
        type: 'report',
        label: 'WebGL validator',
        verified: true,
        detail: 'Validated Three.js scene and dispose cleanup',
        timestamp: new Date().toISOString(),
      },
      verified: true,
    });
    const promotedGit = engine.recordSkillEvidence(freshRecords, {
      skillId: 'skill-git-worktree-isolation',
      toolId: 'native:workspace.git_status',
      agentId: 'agent-developer',
      operation: 'agent-developer:native:workspace.git_status',
      evidence: {
        id: 'ev-git-1',
        type: 'report',
        label: 'Git status check',
        verified: true,
        detail: 'Checked git status cleanly',
        timestamp: new Date().toISOString(),
      },
      verified: true,
    });
    expect(promotedWebgl).toEqual(['skill-threejs-webgl-3d']);
    expect(promotedGit).toEqual(['skill-git-worktree-isolation']);

    const finalizedMixed = engine.finalizeSkills('audit-repair-2', freshRecords, { executed: true });
    for (const r of finalizedMixed) {
      expect(SKILL_VERIFICATION_CONTRACTS[r.skillId]).toBeDefined();
      if (r.skillId === 'skill-threejs-webgl-3d' || r.skillId === 'skill-git-worktree-isolation') {
        expect(r.state).toBe('COMPLETED');
        expect(r.verifiedUsed).toBe(true);
        expect(r.verificationHash).toBeTruthy();
      } else {
        expect(r.state).toBe('SKIPPED');
        expect(r.verifiedUsed).toBe(false);
      }
    }
  });

  it('Groq TPM/RPM/Daily/Overflow: distingue ventana TPM por clave de prompt demasiado grande y rota claves disponibles', () => {
    const groqRollingTpm =
      'Rate limit reached for model `openai/gpt-oss-120b` in organization `org_x` on tokens per minute (TPM): Limit 8000, Used 7505, Requested 757. Please try again in 1.965s.';
    const hintRolling = parseTpmWindowHint(groqRollingTpm);
    expect(hintRolling?.limit).toBe(8000);
    expect(hintRolling?.requested).toBe(757);
    expect(hintRolling?.isRollingWindowExhaustion).toBe(true);
    expect(hintRolling?.isSingleRequestTooLarge).toBe(false);
    expect(isContextOverflowError(groqRollingTpm, 429)).toBe(false);

    const formattedRolling = formatOpenAICompatibleHttpError(429, groqRollingTpm, 'https://api.groq.com/openai/v1/chat/completions');
    expect(formattedRolling).toMatch(/límite temporal de tokens por minuto/i);
    expect(formattedRolling).not.toMatch(/solicitud demasiado extensa/i);

    const clsRolling = classifyDetailedAiError(groqRollingTpm, 429, {
      'x-ratelimit-remaining-tokens': '495',
      'x-ratelimit-reset-tokens': '2s',
    });
    expect(clsRolling.category).toBe('rate_limit');
    expect(clsRolling.keyAction).toBe('rate_limited');
    expect(clsRolling.reason).toContain('[scope=key_tpm]');
    expect(clsRolling.retryAfterMs).toBeGreaterThanOrEqual(1500);

    // Genuinely oversized single request MUST still be context_too_large with keyAction='none'
    const groqTooBig =
      'Rate limit reached for model `openai/gpt-oss-120b` on tokens per minute (TPM): Limit 8000, Used 0, Requested 12500. Please reduce the length of the messages.';
    expect(isContextOverflowError(groqTooBig, 429)).toBe(true);
    const clsBig = classifyDetailedAiError(groqTooBig, 429);
    expect(clsBig.category).toBe('context_too_large');
    expect(clsBig.keyAction).toBe('none');

    // Daily limit (TPD) -> quota_exhausted with [scope=daily_limit]
    const dailyErr = 'Rate limit reached on tokens per day (TPD): Limit 200000, Used 199900, Requested 500.';
    const clsDaily = classifyDetailedAiError(dailyErr, 429);
    expect(clsDaily.category).toBe('quota_exhausted');
    expect(clsDaily.keyAction).toBe('quota_exhausted');
    expect(clsDaily.reason).toContain('[scope=daily_limit]');

    // RPM -> rate_limited with [scope=key_rpm]
    const rpmErr = 'Rate limit reached on requests per minute (RPM): Limit 30, Used 30.';
    const clsRpm = classifyDetailedAiError(rpmErr, 429, { 'x-ratelimit-remaining-requests': '0' });
    expect(clsRpm.category).toBe('rate_limit');
    expect(clsRpm.keyAction).toBe('rate_limited');
    expect(clsRpm.reason).toContain('[scope=key_rpm]');

    // Pool rotation: key-1 hits TPM 429 -> key-2 is leased next (NOT skipped to fallback!)
    const poolDir = makeTempDir('minato-tpm-pool-');
    const pool = new KeyPoolManager(poolDir);
    const cfg = {
      name: 'GroqTest',
      type: 'openai_compatible' as const,
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'openai/gpt-oss-120b',
      key: 'gsk_fake_key_primary_0001',
      backupKeys: [
        { id: 'bkp-1', label: 'b1', key: 'gsk_fake_key_backup_0002', enabled: true },
        { id: 'bkp-2', label: 'b2', key: 'gsk_fake_key_backup_0003', enabled: true },
      ],
      enabled: true,
    };
    const lease1 = pool.selectAndAcquireKey('GroqTest', cfg);
    expect(lease1).toBeTruthy();
    const firstKeyId = lease1!.keyId;
    pool.releaseLease('GroqTest', firstKeyId, {
      ok: false,
      latencyMs: 55,
      httpStatus: 429,
      error: new Error(groqRollingTpm),
      headers: { 'x-ratelimit-remaining-tokens': '495', 'x-ratelimit-reset-tokens': '5s' },
    });
    const lease2 = pool.selectAndAcquireKey('GroqTest', cfg);
    expect(lease2).toBeTruthy();
    expect(lease2!.keyId).not.toBe(firstKeyId);
    pool.releaseLease('GroqTest', lease2!.keyId, { ok: true, latencyMs: 420 });
  });

  it('Pollinations: billingNote refleja con precisión HTTP 401 sin clave en gen.pollinations.ai y distingue endpoint legacy', () => {
    const preset = PROVIDER_PRESETS.Pollinations;
    expect(preset.url).toBe('https://gen.pollinations.ai/v1/chat/completions');
    expect(preset.billingNote).toMatch(/401/);
    expect(preset.billingNote).toMatch(/gen\.pollinations\.ai/i);
    expect(preset.billingNote).toMatch(/text\.pollinations\.ai\/openai/i);
    expect(preset.keyUrl).toBe('https://enter.pollinations.ai/keys');
  });

  it('Multi-Agent Bus: persiste mensajes auditables en engineering/bus-messages.v1.json, detecta contradicciones y redacta secretos', async () => {
    const dataDir = makeTempDir('minato-bus-data-');
    const wsRoot = makeTempDir('minato-bus-ws-');
    const bus = new MultiAgentMessageBus();
    const hub = new AutonomousControlHub({
      dataDir,
      workspace: new WorkspaceManager(dataDir, wsRoot),
      mcpManager: new McpClientManager({ dataDir }),
      messageBus: bus,
      toolRegistry: new ToolCapabilityRegistry(),
      skillRegistry: new SkillRegistry(),
      autoRestoreSchedules: false,
    });

    try {
      const subtasks = hub.coordinator.planSubtasks({
        ownerUid: 'local',
        instruction: 'Colaboración multiagente con detección de contradicciones',
        selectedAgentIds: [
          'agent-researcher',
          'agent-architect',
          'agent-developer',
          'agent-qa-engineer',
          'agent-auditor',
        ],
        engines: ['workspace'],
        skillRecords: [],
        readOnly: true,
      });

      const runId = 'run-bus-audit-01';
      const report = await hub.coordinator.executeDag({
        ownerUid: 'local',
        runId,
        taskId: 'task-bus-audit-01',
        subtasks,
        readOnly: true,
        customExecutor: async (sub) => {
          if (sub.agentId === 'agent-auditor') {
            return {
              ok: true,
              output: 'Alerta: vulnerabilidad crítica detectada en token sk-1234567890abcdef1234567890 — bloqueado.',
            };
          }
          if (sub.agentId === 'agent-developer') {
            return {
              ok: true,
              output: 'Aprobado sin errores y listo para producción.',
            };
          }
          return {
            ok: true,
            output: `Conclusión independiente de ${sub.agentName}.`,
          };
        },
      });

      expect(report.totalAgentsSelected).toBe(5);
      expect(report.contradictionsDetected?.length).toBeGreaterThanOrEqual(1);
      expect(report.conflictResolutions?.length).toBeGreaterThanOrEqual(1);
      expect(report.busMessagesCount).toBeGreaterThanOrEqual(7);
      expect(report.supervisorSummary).toContain('contradicciones=1');

      // Verify persistence on disk and secret redaction
      const busFile = path.join(dataDir, 'engineering', 'bus-messages.v1.json');
      expect(fs.existsSync(busFile)).toBe(true);
      const rawDisk = fs.readFileSync(busFile, 'utf-8');
      expect(rawDisk).not.toContain('sk-1234567890abcdef1234567890');
      const parsed = JSON.parse(rawDisk) as { storeName: string; checksumSha256: string; data: unknown[] };
      expect(parsed.storeName).toBe('bus-messages');
      expect(parsed.checksumSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(parsed.data.length).toBeGreaterThanOrEqual(7);

      // Verify reload preserves persisted messages
      const reloadedBus = new MultiAgentMessageBus({ storageFile: busFile });
      const loadedMsgs = reloadedBus.listForRun(runId);
      expect(loadedMsgs.length).toBe(report.busMessagesCount);
      expect(loadedMsgs.some((m) => m.type === 'critique' && m.contradictionDetected === true)).toBe(true);
      expect(loadedMsgs.some((m) => m.type === 'decision' && m.fromAgentId === 'agent-supervisor')).toBe(true);
      expect(loadedMsgs.every((m) => Boolean(m.contentHash && m.timestamp))).toBe(true);
    } finally {
      hub.shutdown();
    }
  });
});
