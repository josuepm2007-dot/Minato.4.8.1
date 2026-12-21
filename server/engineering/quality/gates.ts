import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AgentProfile } from '../../types.ts';
import { runMultiLanguageAudit } from '../../languageDiagnostics.ts';
import type { WorkspaceManager } from '../../workspace.ts';
import type { VersionedPersistenceManager } from '../persistence.ts';
import { SecurityAuditEngine } from '../security/audit.ts';
import type {
  QualityGateCheckResult,
  QualityGateReport,
  QualityGateStatus,
} from '../types.ts';

const execFileAsync = promisify(execFile);

interface PackageJsonScripts {
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const STORE_NAME = 'quality-gates';

export class QualityGateRunner {
  private readonly securityAudit = new SecurityAuditEngine();
  private readonly persistence?: VersionedPersistenceManager;
  private reports: QualityGateReport[] = [];

  constructor(persistence?: VersionedPersistenceManager) {
    this.persistence = persistence;
    if (this.persistence) {
      const loaded = this.persistence.loadStore<QualityGateReport[]>(STORE_NAME, [], {
        validate: (d): d is QualityGateReport[] => Array.isArray(d),
      });
      this.reports = loaded.data;
    }
  }

  private persist(): void {
    if (!this.persistence) return;
    if (this.reports.length > 60) {
      this.reports = this.reports.slice(0, 60);
    }
    this.persistence.saveStore(STORE_NAME, this.reports);
  }

  listReports(limit = 20): QualityGateReport[] {
    return this.reports.slice(0, limit).map((r) => ({ ...r }));
  }

  getReport(id: string): QualityGateReport | undefined {
    const found = this.reports.find((r) => r.id === id);
    return found ? { ...found } : undefined;
  }

  private detectPackageJson(projectPath: string): PackageJsonScripts | null {
    const pkgPath = path.join(projectPath, 'package.json');
    if (!fs.existsSync(pkgPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as PackageJsonScripts;
    } catch {
      return null;
    }
  }

  private async runNpmScript(
    projectPath: string,
    scriptName: string,
    timeoutMs = 35_000
  ): Promise<{ ok: boolean; durationMs: number; output: string }> {
    const t0 = Date.now();
    try {
      const { stdout, stderr } = await execFileAsync('npm', ['run', scriptName], {
        cwd: projectPath,
        timeout: timeoutMs,
        env: { ...process.env, CI: '1' },
      });
      return {
        ok: true,
        durationMs: Date.now() - t0,
        output: `${stdout || ''}\n${stderr || ''}`.trim().slice(-1_200),
      };
    } catch (err: unknown) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      return {
        ok: false,
        durationMs: Date.now() - t0,
        output: `${e.stdout || ''}\n${e.stderr || ''}\n${e.message || ''}`
          .trim()
          .slice(-1_200),
      };
    }
  }

  async runAll(options: {
    workspace: WorkspaceManager;
    projectPath: string;
    agents?: AgentProfile[];
    runSubprocessChecks?: boolean;
    codeReviewNotes?: string[];
  }): Promise<QualityGateReport> {
    const root = options.workspace.activeRoot(options.projectPath);
    const pkg = this.detectPackageJson(root);
    const scripts = pkg?.scripts || {};
    const runSubprocess = options.runSubprocessChecks ?? false;

    const ecosystems: string[] = [];
    if (pkg) ecosystems.push('Node/npm');
    if (fs.existsSync(path.join(root, 'tsconfig.json'))) ecosystems.push('TypeScript');
    if (
      fs.existsSync(path.join(root, 'pyproject.toml')) ||
      fs.existsSync(path.join(root, 'requirements.txt')) ||
      options.workspace.listFiles('.py', root, 5).length > 0
    ) {
      ecosystems.push('Python');
    }

    const checks: QualityGateCheckResult[] = [];
    const nowIso = () => new Date().toISOString();

    // Execute real multi-language audit and static security audit once
    const langT0 = Date.now();
    const langAudit = await runMultiLanguageAudit(options.workspace, root, 160);
    const langDuration = Date.now() - langT0;

    const secT0 = Date.now();
    const secReport = this.securityAudit.runAudit({
      workspace: options.workspace,
      projectPath: root,
      agents: options.agents,
    });
    const secDuration = Date.now() - secT0;

    // 1. Formatting
    if (scripts.format || scripts['format:check']) {
      const fmtScript = scripts['format:check'] ? 'format:check' : 'format';
      if (!runSubprocess) {
        checks.push({
          key: 'formatting',
          label: 'Formatting',
          status: 'SKIPPED',
          executed: false,
          toolUsed: `npm run ${fmtScript}`,
          command: `npm run ${fmtScript}`,
          executedAt: nowIso(),
          durationMs: 0,
          summary: 'Script de formato disponible pero omitido en modo ligero.',
        });
      } else {
        const res = await this.runNpmScript(root, fmtScript);
        checks.push({
          key: 'formatting',
          label: 'Formatting',
          status: res.ok ? 'PASS' : 'WARNING',
          executed: true,
          toolUsed: 'npm format',
          command: `npm run ${fmtScript}`,
          executedAt: nowIso(),
          durationMs: res.durationMs,
          summary: res.ok ? 'Formato verificado.' : 'Diferencias de formato detectadas.',
          details: res.output,
        });
      }
    } else {
      checks.push({
        key: 'formatting',
        label: 'Formatting',
        status: 'NOT_AVAILABLE',
        executed: false,
        toolUsed: 'none',
        command: 'none',
        executedAt: nowIso(),
        durationMs: 0,
        summary: 'No existe script de formateo configurado en este proyecto.',
      });
    }

    // 2. Lint
    const lintScript = scripts['lint:eslint'] ? 'lint:eslint' : scripts.lint ? 'lint' : null;
    if (lintScript && runSubprocess) {
      const res = await this.runNpmScript(root, lintScript);
      checks.push({
        key: 'lint',
        label: 'Lint',
        status: res.ok ? 'PASS' : 'FAIL',
        executed: true,
        toolUsed: `npm run ${lintScript}`,
        command: `npm run ${lintScript}`,
        executedAt: nowIso(),
        durationMs: res.durationMs,
        summary: res.ok ? 'Lint aprobado sin errores.' : 'Lint reportó errores.',
        details: res.output,
      });
    } else if (lintScript) {
      checks.push({
        key: 'lint',
        label: 'Lint',
        status: 'SKIPPED',
        executed: false,
        toolUsed: `npm run ${lintScript}`,
        command: `npm run ${lintScript}`,
        executedAt: nowIso(),
        durationMs: 0,
        summary: `Script "${lintScript}" presente; omitido en verificación rápida.`,
      });
    } else {
      checks.push({
        key: 'lint',
        label: 'Lint',
        status: 'NOT_AVAILABLE',
        executed: false,
        toolUsed: 'none',
        command: 'none',
        executedAt: nowIso(),
        durationMs: 0,
        summary: 'No hay linter configurado en el proyecto.',
      });
    }

    // 3. Typecheck
    if (scripts.typecheck && runSubprocess) {
      const res = await this.runNpmScript(root, 'typecheck');
      checks.push({
        key: 'typecheck',
        label: 'Typecheck',
        status: res.ok ? 'PASS' : 'FAIL',
        executed: true,
        toolUsed: 'npm run typecheck',
        command: 'npm run typecheck',
        executedAt: nowIso(),
        durationMs: res.durationMs,
        summary: res.ok ? 'TypeScript tsc --noEmit sin errores.' : 'Errores de tipos detectados.',
        details: res.output,
      });
    } else {
      checks.push({
        key: 'typecheck',
        label: 'Typecheck',
        status: langAudit.ok ? 'PASS' : 'FAIL',
        executed: true,
        toolUsed: 'minato-multi-language-diagnostics',
        command: 'runMultiLanguageAudit(workspace, root)',
        executedAt: nowIso(),
        durationMs: langDuration,
        summary: langAudit.ok
          ? `Diagnóstico sintáctico limpio (${langAudit.checkedFiles} archivos revisados).`
          : `${langAudit.totalErrors} error(es) sintácticos/tipos detectados.`,
        details: langAudit.fileReports
          .filter((f) => !f.ok)
          .slice(0, 5)
          .map((f) => `${f.file}: ${f.issues.map((i) => i.message).join('; ')}`)
          .join('\n'),
      });
    }

    // 4. Unit tests
    if (scripts.test && runSubprocess) {
      const res = await this.runNpmScript(root, 'test', 60_000);
      checks.push({
        key: 'unit_tests',
        label: 'Unit Tests',
        status: res.ok ? 'PASS' : 'FAIL',
        executed: true,
        toolUsed: 'npm run test',
        command: 'npm run test',
        executedAt: nowIso(),
        durationMs: res.durationMs,
        summary: res.ok ? 'Suite de pruebas aprobada.' : 'Pruebas unitarias fallaron.',
        details: res.output,
      });
    } else if (scripts.test) {
      checks.push({
        key: 'unit_tests',
        label: 'Unit Tests',
        status: 'SKIPPED',
        executed: false,
        toolUsed: 'npm run test',
        command: 'npm run test',
        executedAt: nowIso(),
        durationMs: 0,
        summary: 'Suite de pruebas disponible; requiere ejecución explícita de pruebas.',
      });
    } else {
      checks.push({
        key: 'unit_tests',
        label: 'Unit Tests',
        status: 'NOT_AVAILABLE',
        executed: false,
        toolUsed: 'none',
        command: 'none',
        executedAt: nowIso(),
        durationMs: 0,
        summary: 'No se detectó runner de pruebas unitarias configurado.',
      });
    }

    // 5. Integration tests
    const intScript = scripts['test:integration'] || scripts['test:e2e'];
    if (intScript && runSubprocess) {
      const name = scripts['test:integration'] ? 'test:integration' : 'test:e2e';
      const res = await this.runNpmScript(root, name, 60_000);
      checks.push({
        key: 'integration_tests',
        label: 'Integration Tests',
        status: res.ok ? 'PASS' : 'FAIL',
        executed: true,
        toolUsed: `npm run ${name}`,
        command: `npm run ${name}`,
        executedAt: nowIso(),
        durationMs: res.durationMs,
        summary: res.ok ? 'Pruebas de integración aprobadas.' : 'Fallaron pruebas de integración.',
        details: res.output,
      });
    } else {
      checks.push({
        key: 'integration_tests',
        label: 'Integration Tests',
        status: intScript ? 'SKIPPED' : 'NOT_AVAILABLE',
        executed: false,
        toolUsed: intScript ? 'npm script' : 'none',
        command: intScript ? `npm run ${scripts['test:integration'] ? 'test:integration' : 'test:e2e'}` : 'none',
        executedAt: nowIso(),
        durationMs: 0,
        summary: intScript
          ? 'Script de integración omitido en ejecución rápida.'
          : 'Sin suite separada de pruebas de integración configurada.',
      });
    }

    // 6. Security checks
    const secStatus: QualityGateStatus =
      secReport.countsBySeverity.critical > 0 || secReport.countsBySeverity.high > 0
        ? 'FAIL'
        : secReport.countsBySeverity.medium > 0 || secReport.countsBySeverity.low > 0
          ? 'WARNING'
          : 'PASS';
    checks.push({
      key: 'security_checks',
      label: 'Security Checks',
      status: secStatus,
      executed: true,
      toolUsed: 'minato-security-audit-engine',
      command: 'SecurityAuditEngine.runAudit()',
      executedAt: nowIso(),
      durationMs: secDuration,
      summary:
        secStatus === 'PASS'
          ? `Sin hallazgos de seguridad (${secReport.scannedFiles} archivos escaneados).`
          : `${secReport.findings.length} hallazgo(s) (críticos=${secReport.countsBySeverity.critical}, altos=${secReport.countsBySeverity.high}, medios=${secReport.countsBySeverity.medium}).`,
      details: secReport.findings
        .slice(0, 6)
        .map((f) => `[${f.severity.toUpperCase()}] ${f.file}:${f.line} ${f.title}`)
        .join('\n'),
    });

    // 7. Build
    if (scripts.build && runSubprocess) {
      const res = await this.runNpmScript(root, 'build', 60_000);
      checks.push({
        key: 'build',
        label: 'Build',
        status: res.ok ? 'PASS' : 'FAIL',
        executed: true,
        toolUsed: 'npm run build',
        command: 'npm run build',
        executedAt: nowIso(),
        durationMs: res.durationMs,
        summary: res.ok ? 'Build de producción completado.' : 'El build de producción falló.',
        details: res.output,
      });
    } else {
      checks.push({
        key: 'build',
        label: 'Build',
        status: scripts.build ? 'SKIPPED' : 'NOT_AVAILABLE',
        executed: false,
        toolUsed: scripts.build ? 'npm run build' : 'none',
        command: scripts.build ? 'npm run build' : 'none',
        executedAt: nowIso(),
        durationMs: 0,
        summary: scripts.build
          ? 'Build omitido en modo ligero.'
          : 'No hay script de build definido en el proyecto.',
      });
    }

    // 8. Dependency audit (local static manifest audit; never assumes remote network audit)
    const depFindings = secReport.findings.filter(
      (f) => f.category === 'tools_and_scripts' || f.category === 'insecure_config'
    );
    checks.push({
      key: 'dependency_audit',
      label: 'Dependency Audit',
      status: !pkg
        ? 'NOT_AVAILABLE'
        : depFindings.some((f) => f.severity === 'critical' || f.severity === 'high')
          ? 'FAIL'
          : depFindings.length > 0
            ? 'WARNING'
            : 'PASS',
      executed: Boolean(pkg),
      toolUsed: pkg ? 'package-manifest-audit' : 'none',
      command: pkg ? 'inspectPackageManifest(package.json)' : 'none',
      executedAt: nowIso(),
      durationMs: 1,
      summary: !pkg
        ? 'No se detectó package.json para auditar dependencias.'
        : depFindings.length === 0
          ? `Manifiesto revisado (${Object.keys(pkg.dependencies || {}).length} runtime deps, sin patrones inseguros locales).`
          : `${depFindings.length} observación(es) en dependencias/scripts.`,
    });

    // 9. Code review
    const reviewNotes = options.codeReviewNotes || [];
    checks.push({
      key: 'code_review',
      label: 'Code Review',
      status: reviewNotes.length > 0 ? 'PASS' : 'WARNING',
      executed: true,
      toolUsed: 'minato-review-gate',
      command: 'evaluateCodeReviewNotes()',
      executedAt: nowIso(),
      durationMs: 1,
      summary:
        reviewNotes.length > 0
          ? `Revisión registrada (${reviewNotes.length} observación/es).`
          : 'Sin revisión multi-agente adjunta en esta ejecución aislada.',
      details: reviewNotes.slice(0, 6).join('\n') || undefined,
    });

    // 10. Final verify
    const failCount = checks.filter((c) => c.status === 'FAIL').length;
    const warningCount = checks.filter((c) => c.status === 'WARNING').length;
    const finalStatus: QualityGateStatus =
      failCount > 0 ? 'FAIL' : warningCount > 0 ? 'WARNING' : 'PASS';
    checks.push({
      key: 'final_verify',
      label: 'Final Verify',
      status: finalStatus,
      executed: true,
      toolUsed: 'quality-gate-aggregator',
      command: 'aggregateQualityGates()',
      executedAt: nowIso(),
      durationMs: 1,
      summary:
        failCount > 0
          ? `Verificación bloqueada: ${failCount} gate(s) en FAIL.`
          : warningCount > 0
            ? `Verificación con advertencias: ${warningCount} WARNING(s).`
            : 'Todas las Quality Gates ejecutadas aprobaron sin fallos.',
    });

    const passCount = checks.filter((c) => c.status === 'PASS').length;
    const skippedCount = checks.filter((c) => c.status === 'SKIPPED').length;
    const notAvailableCount = checks.filter((c) => c.status === 'NOT_AVAILABLE').length;
    const ts = nowIso();

    const report: QualityGateReport = {
      id: `qg-${crypto.randomUUID().slice(0, 8)}`,
      projectPath: root,
      timestamp: ts,
      generatedAt: ts,
      ecosystemsDetected: ecosystems,
      overallStatus: finalStatus === 'FAIL' ? 'FAIL' : finalStatus === 'WARNING' ? 'WARNING' : 'PASS',
      checks,
      passCount,
      failCount,
      warningCount,
      skippedCount,
      notAvailableCount,
    };

    this.reports.unshift(report);
    this.persist();
    return report;
  }
}

export interface VerificationEvidenceClassification {
  A_automatedPassed: string[];
  A_automatedFailed: string[];
  B_blockedOrSkippedByEnvironment: string[];
  C_liveStudioOrRuntimeVerified: string[];
  D_manualVerificationRequired: string[];
}

export function classifyQualityReportEvidence(
  report: QualityGateReport,
  options: { hasWebGLOr3D?: boolean; liveStudioCompiled?: boolean } = {}
): VerificationEvidenceClassification {
  const A_automatedPassed: string[] = [];
  const A_automatedFailed: string[] = [];
  const B_blockedOrSkippedByEnvironment: string[] = [];
  const C_liveStudioOrRuntimeVerified: string[] = [];
  const D_manualVerificationRequired: string[] = [];

  for (const chk of report.checks) {
    if (chk.executed && chk.status === 'PASS') {
      A_automatedPassed.push(`${chk.label}: ${chk.summary}`);
    } else if (chk.executed && chk.status === 'FAIL') {
      A_automatedFailed.push(`${chk.label}: ${chk.summary}`);
    } else if (chk.status === 'SKIPPED' || chk.status === 'NOT_AVAILABLE') {
      B_blockedOrSkippedByEnvironment.push(`${chk.label}: ${chk.summary}`);
    }
  }

  if (options.liveStudioCompiled) {
    C_liveStudioOrRuntimeVerified.push(
      'Compilación ESM/TypeScript de Live Studio ejecutada sin errores de transpilación.'
    );
  }
  if (options.hasWebGLOr3D) {
    D_manualVerificationRequired.push(
      'Verificación visual interactiva del canvas WebGL 3D (fps reales, shaders, cámara y texturas en navegador).'
    );
  }

  return {
    A_automatedPassed,
    A_automatedFailed,
    B_blockedOrSkippedByEnvironment,
    C_liveStudioOrRuntimeVerified,
    D_manualVerificationRequired,
  };
}

