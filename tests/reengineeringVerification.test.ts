import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createInitialEngineeringAgents, enrichAgentProfile } from '../server/engineering/agents/catalog.ts';
import { verifyCrossModuleCompatibility } from '../server/engineering/incrementalBuilder.ts';
import { SkillRegistry } from '../server/engineering/skills/registry.ts';
import { ErrorIntelligenceVault, sanitizeVaultText } from '../server/errorIntelligenceVault.ts';
import {
  buildMultiWaveExecutionDag,
  selectAutonomousTeam,
  validateDagAcyclic,
} from '../server/orchestrator/autonomousDirector.ts';
import { classifyDetailedAiError, getErrorRecoveryPolicy } from '../server/resilience/keyEngine.ts';

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
});

describe('Agent catalog contracts & enrichment', () => {
  it('all 32 built-in agents carry distinct explicit contract metadata', () => {
    const agents = createInitialEngineeringAgents();
    expect(agents.length).toBeGreaterThanOrEqual(30);
    const seenIds = new Set<string>();
    for (const ag of agents) {
      expect(seenIds.has(ag.id)).toBe(false);
      seenIds.add(ag.id);
      expect(ag.deliverable && ag.deliverable.length > 10).toBe(true);
      expect(ag.whenToIntervene && ag.whenToIntervene.length > 10).toBe(true);
      expect(Array.isArray(ag.doNotDo) && ag.doNotDo.length > 0).toBe(true);
      expect(ag.escalateTo).toBeTruthy();
    }
  });

  it('preserves custom user agents without overwriting their instructions', () => {
    const custom = enrichAgentProfile({
      id: 'custom-shader-guru',
      name: 'Shader Guru',
      role: 'custom',
      specialty: 'GLSL shaders WebGL raymarching',
      providerName: 'openrouter',
      modelId: 'test-model',
      systemInstructions: 'Especialista custom en shaders volumétricos.',
      allowedTools: ['workspace_read'],
      canWriteFiles: false,
      color: '#00BFFF',
      enabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    expect(custom.systemInstructions).toBe('Especialista custom en shaders volumétricos.');
    expect(custom.id).toBe('custom-shader-guru');
  });
});

describe('Skills selective loading & deduplication', () => {
  it('loads only relevant skills with rationale and never duplicates skill IDs', () => {
    const registry = new SkillRegistry();
    const picked = registry.selectSkillsWithRationale({
      instruction: 'Auditar seguridad OWASP XSS y CSRF en rutas Express',
      detectedLanguages: ['TypeScript'],
      role: 'auditor',
      allowedTools: ['workspace_read', 'code_diagnostics'],
      maxSkills: 4,
    });
    expect(picked.length).toBeGreaterThan(0);
    expect(picked.length).toBeLessThanOrEqual(4);
    const ids = picked.map((p) => p.skill.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const p of picked) {
      expect(p.reasons.length).toBeGreaterThan(0);
      expect(p.skill.purpose).toBeTruthy();
      expect(p.skill.activationCondition).toBeTruthy();
    }
  });
});

describe('Dynamic orchestration & critical vs optional DAG dependencies', () => {
  it('selects lean team for simple question and broader team for full-stack app', () => {
    const agents = createInitialEngineeringAgents();
    const simple = selectAutonomousTeam({
      allAgents: agents,
      instruction: '¿Qué es un índice compuesto en SQL?',
    });
    expect(simple.selectedAgents.length).toBe(1);

    const fullstack = selectAutonomousTeam({
      allAgents: agents,
      instruction: 'Construye una aplicación full-stack con frontend React, backend Express, API REST y base de datos SQL con tests y seguridad',
      allowWorkspaceWrite: true,
    });
    expect(fullstack.selectedAgents.length).toBeGreaterThanOrEqual(6);
    expect(fullstack.dag.dagValidated).toBe(true);
    expect(fullstack.memberPlans.every((m) => Boolean(m.reason))).toBe(true);
  });

  it('marks advisory/optional upstream agents non-blocking so failures do not halt independent work', () => {
    const all = createInitialEngineeringAgents();
    const perf = all.find((a) => a.id === 'agent-performance-analyst')!;
    const doc = all.find((a) => a.id === 'agent-documenter')!;
    const arch = all.find((a) => a.id === 'agent-architect')!;
    const fe = all.find((a) => a.id === 'agent-frontend-dev')!;

    const dag = buildMultiWaveExecutionDag([arch, fe, perf, doc], {}, {
      parallelMode: false,
      allowWorkspaceWrite: false,
    });
    expect(validateDagAcyclic(dag.dependencies).valid).toBe(true);
    // Performance Analyst (wave 2) must be optional for Documentador (wave 3/4), never hard-blocking
    expect(dag.optionalDependencies[doc.id] || []).toContain(perf.id);
    expect(dag.criticalDependencies[doc.id] || []).not.toContain(perf.id);
  });
});

describe('Differentiated error recovery policy table', () => {
  it('maps 401, 403, 410, 413, 429, 503, timeout, syntax, missing import, tool error, and user_cancelled accurately', () => {
    const p401 = getErrorRecoveryPolicy(classifyDetailedAiError('HTTP 401 invalid api key', 401));
    expect(p401.code).toBe('http_401_invalid_key');
    expect(p401.rotateKey).toBe(true);

    const p403 = getErrorRecoveryPolicy(classifyDetailedAiError('HTTP 403 insufficient permissions', 403));
    expect(p403.code).toBe('http_403_permissions');
    expect(p403.rotateKey).toBe(false);
    expect(p403.switchModel).toBe(true);

    const p410 = getErrorRecoveryPolicy(classifyDetailedAiError('HTTP 410 Gone endpoint retired', 410));
    expect(p410.code).toBe('http_410_gone');
    expect(p410.retireModel).toBe(true);
    expect(p410.rotateKey).toBe(false);

    const p413 = getErrorRecoveryPolicy(classifyDetailedAiError('HTTP 413 payload too large context_length_exceeded', 413));
    expect(p413.code).toBe('http_413_context_too_large');
    expect(p413.compactContext).toBe(true);
    expect(p413.rotateKey).toBe(false);

    const p429 = getErrorRecoveryPolicy(classifyDetailedAiError('HTTP 429 rate_limit_exceeded', 429));
    expect(p429.code).toBe('http_429_rate_limit');
    expect(p429.backoffStrategy).toBe('exponential');

    const p503 = getErrorRecoveryPolicy(classifyDetailedAiError('HTTP 503 service unavailable', 503));
    expect(p503.code).toBe('http_503_unavailable');
    expect(p503.backoffStrategy).toBe('circuit_breaker');

    const pTimeout = getErrorRecoveryPolicy(classifyDetailedAiError('ETIMEDOUT tiempo de espera agotado', 408));
    expect(pTimeout.code).toBe('timeout');
    expect(pTimeout.backoffStrategy).toBe('checkpoint_resume');

    const pCancel = getErrorRecoveryPolicy(classifyDetailedAiError('Ejecución global cancelada por el usuario'));
    expect(pCancel.code).toBe('user_cancelled');
    expect(pCancel.stopRun).toBe(true);
    expect(pCancel.retryable).toBe(false);

    const pSyntax = getErrorRecoveryPolicy('SyntaxError: Unexpected token at line 12');
    expect(pSyntax.code).toBe('syntax_error');
    expect(pSyntax.targetedRepair).toBe(true);

    const pImport = getErrorRecoveryPolicy('Cannot find module "./components/Header"');
    expect(pImport.code).toBe('missing_import');
    expect(pImport.targetedRepair).toBe(true);

    const pTool = getErrorRecoveryPolicy('tool_error: herramienta no permitida');
    expect(pTool.code).toBe('tool_error');
  });
});

describe('Live Studio cross-module contract validation', () => {
  it('detects missing imports, missing exports, and undeclared package.json dependencies', () => {
    const dir = makeTmpDir('minato-live-contracts-');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ dependencies: { react: '^19.0.0' } }),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'Header.tsx'),
      'export function Header() { return null; }\n',
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'App.tsx'),
      [
        "import Header from './Header';",
        "import { Missing } from './Nope';",
        "import fakeLib from 'undeclared-fake-pkg';",
        'export const App = () => [Header, Missing, fakeLib];',
      ].join('\n'),
      'utf-8'
    );

    const res = verifyCrossModuleCompatibility(dir, ['src/App.tsx', 'src/Header.tsx']);
    expect(res.ok).toBe(false);
    expect(res.issues.some((i) => i.reason.includes('export default'))).toBe(true);
    expect(res.issues.some((i) => i.reason.includes('Módulo destino no encontrado'))).toBe(true);
    expect(res.missingDependencies.some((d) => d.packageName === 'undeclared-fake-pkg')).toBe(true);
  });

  it('passes cleanly when relative imports, exports, and dependencies match', () => {
    const dir = makeTmpDir('minato-live-ok-');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ dependencies: { react: '^19.0.0' } }),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'Title.tsx'),
      'export function Title() { return null; }\nexport default Title;\n',
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'App.tsx'),
      "import Title, { Title as NamedTitle } from './Title';\nexport const App = () => [Title, NamedTitle];\n",
      'utf-8'
    );

    const res = verifyCrossModuleCompatibility(dir, ['src/App.tsx', 'src/Title.tsx']);
    expect(res.ok).toBe(true);
    expect(res.issues.length).toBe(0);
    expect(res.missingDependencies.length).toBe(0);
  });
});

describe('MINATO ERROR INTELLIGENCE VAULT', () => {
  it('ignores normal/info logs, persists real errors, separates archive vs pending, and strictly redacts secrets', () => {
    const dir = makeTmpDir('minato-vault-');
    const vault = new ErrorIntelligenceVault(dir);

    // Non-error entries must be rejected
    expect(vault.recordError({ ownerUid: 'u1', agent: 'Orq', errorType: 'info', technicalMessage: 'Progreso normal' })).toBeNull();
    expect(vault.recordError({ ownerUid: 'u1', agent: 'Orq', errorType: 'success', technicalMessage: 'Todo OK' })).toBeNull();

    // Real errors with fake secrets embedded (must be redacted everywhere!)
    const fakeKey = 'sk-FAKE_TEST_KEY_1234567890abcdef';
    const fakeCookie = 'minato_boot=fake_cookie_value_999';
    const fakeBearer = 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.sig_fake_123';

    const e1 = vault.recordError({
      ownerUid: 'u1',
      project: 'demo-app',
      runId: 'run-alpha',
      agent: 'Build Fixer',
      provider: 'openrouter',
      model: 'fake-model',
      errorType: 'syntax_error',
      severity: 'error',
      affectedFileOrComponent: 'src/App.tsx',
      technicalMessage: `Failed with api_key=${fakeKey} ${fakeCookie} Authorization: ${fakeBearer}`,
      probableCause: 'Token inesperado',
      status: 'pending',
    })!;
    expect(e1).toBeTruthy();

    const e2 = vault.recordError({
      ownerUid: 'u1',
      project: 'demo-app',
      runId: 'run-beta',
      agent: 'QA Engineer',
      provider: 'groq',
      model: 'fake-model-2',
      errorType: 'missing_import',
      severity: 'critical',
      affectedFileOrComponent: 'src/Main.tsx',
      technicalMessage: 'Cannot find module ./Missing',
      status: 'resolved',
    })!;
    expect(e2).toBeTruthy();

    // Isolation check: another UID cannot see u1 records
    expect(vault.listPaged({ ownerUid: 'u2' }).totalCount).toBe(0);

    // Reload from disk to confirm persistence
    const reloaded = new ErrorIntelligenceVault(dir);
    expect(reloaded.listPaged({ ownerUid: 'u1', view: 'archive' }).totalCount).toBe(2);
    expect(reloaded.listPaged({ ownerUid: 'u1', view: 'pending' }).totalCount).toBe(1);

    // Verify zero secrets survive in TXT, Markdown, and JSON exports
    for (const fmt of ['txt', 'markdown', 'json'] as const) {
      const exp = reloaded.exportReport(fmt, { ownerUid: 'u1', view: 'archive' });
      expect(exp.content).not.toContain(fakeKey);
      expect(exp.content).not.toContain('fake_cookie_value_999');
      expect(exp.content).not.toContain('eyJhbGciOiJIUzI1NiJ9');
      expect(exp.content).toContain('[REDACTED]');
    }

    // Verify §10.3 template headers appear in TXT report
    const txt = reloaded.exportReport('txt', { ownerUid: 'u1', errorId: e1.id });
    expect(txt.content).toContain('MINATO ERROR INTELLIGENCE REPORT');
    expect(txt.content).toContain('Causa probable:');
    expect(txt.content).toContain('Resultados de validación:');
    expect(txt.content).toContain('Qué sigue sin resolverse:');

    // Direct sanitizer helper test
    expect(sanitizeVaultText('passphrase=supersecret123')).not.toContain('supersecret123');
  });
});
