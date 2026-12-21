import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  LanguageFileDiagnostic,
  LanguageToolchainStatus,
  MultiLanguageAuditReport,
} from './types.ts';
import type { WorkspaceManager } from './workspace.ts';

const execFileAsync = promisify(execFile);

export interface LanguageSpec {
  language: string;
  extensions: string[];
  toolName: string;
  probeArgs: string[];
  checkStrategy: 'builtin' | 'cli' | 'hybrid';
}

export const SUPPORTED_LANGUAGES: LanguageSpec[] = [
  { language: 'Python', extensions: ['.py'], toolName: 'python3', probeArgs: ['--version'], checkStrategy: 'hybrid' },
  { language: 'JavaScript', extensions: ['.js', '.mjs', '.cjs'], toolName: 'node', probeArgs: ['--version'], checkStrategy: 'cli' },
  { language: 'TypeScript', extensions: ['.ts', '.tsx', '.jsx'], toolName: 'typescript', probeArgs: [], checkStrategy: 'builtin' },
  { language: 'HTML', extensions: ['.html', '.htm'], toolName: 'minato-html-validator', probeArgs: [], checkStrategy: 'builtin' },
  { language: 'CSS', extensions: ['.css', '.scss'], toolName: 'minato-css-validator', probeArgs: [], checkStrategy: 'builtin' },
  { language: 'Java', extensions: ['.java'], toolName: 'javac', probeArgs: ['-version'], checkStrategy: 'hybrid' },
  { language: 'C', extensions: ['.c', '.h'], toolName: 'gcc', probeArgs: ['--version'], checkStrategy: 'hybrid' },
  { language: 'C++', extensions: ['.cpp', '.cc', '.cxx', '.hpp'], toolName: 'g++', probeArgs: ['--version'], checkStrategy: 'hybrid' },
  { language: 'C#', extensions: ['.cs'], toolName: 'dotnet', probeArgs: ['--version'], checkStrategy: 'hybrid' },
  { language: 'PHP', extensions: ['.php'], toolName: 'php', probeArgs: ['--version'], checkStrategy: 'hybrid' },
  { language: 'Go', extensions: ['.go'], toolName: 'gofmt', probeArgs: ['-h'], checkStrategy: 'hybrid' },
  { language: 'Rust', extensions: ['.rs'], toolName: 'rustc', probeArgs: ['--version'], checkStrategy: 'hybrid' },
  { language: 'Ruby', extensions: ['.rb'], toolName: 'ruby', probeArgs: ['--version'], checkStrategy: 'hybrid' },
  { language: 'Kotlin', extensions: ['.kt', '.kts'], toolName: 'kotlinc', probeArgs: ['-version'], checkStrategy: 'hybrid' },
  { language: 'Swift', extensions: ['.swift'], toolName: 'swiftc', probeArgs: ['--version'], checkStrategy: 'hybrid' },
  { language: 'SQL', extensions: ['.sql'], toolName: 'minato-sql-validator', probeArgs: [], checkStrategy: 'builtin' },
  { language: 'Bash', extensions: ['.sh', '.bash'], toolName: 'bash', probeArgs: ['--version'], checkStrategy: 'cli' },
  { language: 'PowerShell', extensions: ['.ps1', '.psm1'], toolName: 'pwsh', probeArgs: ['--version'], checkStrategy: 'hybrid' },
  { language: 'JSON', extensions: ['.json'], toolName: 'minato-json-parser', probeArgs: [], checkStrategy: 'builtin' },
  { language: 'YAML', extensions: ['.yml', '.yaml'], toolName: 'minato-yaml-validator', probeArgs: [], checkStrategy: 'builtin' },
  { language: 'XML', extensions: ['.xml', '.svg'], toolName: 'minato-xml-validator', probeArgs: [], checkStrategy: 'builtin' },
  { language: 'Markdown', extensions: ['.md', '.mdx'], toolName: 'minato-markdown-validator', probeArgs: [], checkStrategy: 'builtin' },
];

const probeCache = new Map<string, LanguageToolchainStatus>();

export async function probeLanguageToolchain(
  spec: LanguageSpec
): Promise<LanguageToolchainStatus> {
  const cached = probeCache.get(spec.language);
  if (cached) return cached;

  if (spec.checkStrategy === 'builtin') {
    const status: LanguageToolchainStatus = {
      language: spec.language,
      extensions: spec.extensions,
      toolName: spec.toolName,
      installed: true,
      version: 'integrado',
      note: 'Validador estático integrado disponible sin dependencias externas.',
    };
    probeCache.set(spec.language, status);
    return status;
  }

  try {
    const { stdout, stderr } = await execFileAsync(spec.toolName, spec.probeArgs, {
      timeout: 2_500,
    });
    const rawVer = (stdout || stderr || '').trim().split(/\r?\n/)[0]?.slice(0, 80) || 'instalado';
    const status: LanguageToolchainStatus = {
      language: spec.language,
      extensions: spec.extensions,
      toolName: spec.toolName,
      installed: true,
      version: rawVer,
      note: `Herramienta externa "${spec.toolName}" disponible.`,
    };
    probeCache.set(spec.language, status);
    return status;
  } catch {
    const status: LanguageToolchainStatus = {
      language: spec.language,
      extensions: spec.extensions,
      toolName: spec.toolName,
      installed: false,
      note: `Herramienta externa "${spec.toolName}" no instalada en el entorno; se usa análisis estructural estático de respaldo sin simular compilación.`,
    };
    probeCache.set(spec.language, status);
    return status;
  }
}

export async function getAllToolchainStatuses(): Promise<LanguageToolchainStatus[]> {
  return Promise.all(SUPPORTED_LANGUAGES.map((s) => probeLanguageToolchain(s)));
}

export function detectLanguageForFile(filePath: string): LanguageSpec | null {
  const ext = path.extname(filePath).toLowerCase();
  return SUPPORTED_LANGUAGES.find((s) => s.extensions.includes(ext)) || null;
}

function checkBalancedBraces(
  content: string
): Array<{ line: number; severity: 'error' | 'warning' | 'info'; message: string; rule: string }> {
  const issues: Array<{
    line: number;
    severity: 'error' | 'warning' | 'info';
    message: string;
    rule: string;
  }> = [];
  let curly = 0;
  let paren = 0;
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const ch of line) {
      if (ch === '{') curly += 1;
      else if (ch === '}') curly -= 1;
      else if (ch === '(') paren += 1;
      else if (ch === ')') paren -= 1;
    }
    if (curly < 0) {
      issues.push({
        line: i + 1,
        severity: 'error',
        message: "Llave de cierre '}' inesperada sin apertura previa.",
        rule: 'balanced-braces',
      });
      curly = 0;
    }
    if (paren < 0) {
      issues.push({
        line: i + 1,
        severity: 'error',
        message: "Paréntesis de cierre ')' inesperado sin apertura previa.",
        rule: 'balanced-parens',
      });
      paren = 0;
    }
  }
  if (curly > 0) {
    issues.push({
      line: lines.length,
      severity: 'error',
      message: `Quedaron ${curly} llave(s) '{' sin cerrar al final del archivo.`,
      rule: 'balanced-braces',
    });
  }
  if (paren > 0) {
    issues.push({
      line: lines.length,
      severity: 'error',
      message: `Quedaron ${paren} paréntesis '(' sin cerrar al final del archivo.`,
      rule: 'balanced-parens',
    });
  }
  return issues;
}

function checkSecretLeaks(
  content: string
): Array<{ line: number; severity: 'error' | 'warning' | 'info'; message: string; rule: string }> {
  const patterns = [
    { re: /\bsk-[A-Za-z0-9]{20,}\b/, msg: 'Posible API Key hardcodeada (sk-...).' },
    { re: /\bAIza[0-9A-Za-z_-]{25,}\b/, msg: 'Posible API Key de Google/Gemini hardcodeada.' },
    { re: /\bgsk_[A-Za-z0-9]{20,}\b/, msg: 'Posible API Key de Groq hardcodeada.' },
  ];
  const issues: Array<{
    line: number;
    severity: 'error' | 'warning' | 'info';
    message: string;
    rule: string;
  }> = [];
  content.split(/\r?\n/).forEach((line, idx) => {
    for (const p of patterns) {
      if (p.re.test(line)) {
        issues.push({
          line: idx + 1,
          severity: 'error',
          message: p.msg,
          rule: 'no-hardcoded-secrets',
        });
      }
    }
  });
  return issues;
}

export async function runMultiLanguageAudit(
  workspaceManager: WorkspaceManager,
  workspaceRoot: string,
  maxFiles = 250
): Promise<MultiLanguageAuditReport> {
  const entries = workspaceManager.listFiles('', workspaceRoot, maxFiles);
  const detectedLangs = new Set<string>();
  const fileReports: LanguageFileDiagnostic[] = [];
  let totalErrors = 0;
  let totalWarnings = 0;

  let tsCompiler: typeof import('typescript') | null = null;
  try {
    tsCompiler = await import('typescript');
  } catch {
    tsCompiler = null;
  }

  for (const entry of entries) {
    const spec = detectLanguageForFile(entry.path);
    if (!spec) continue;
    detectedLangs.add(spec.language);

    const toolStatus = await probeLanguageToolchain(spec);
    const issues: LanguageFileDiagnostic['issues'] = [];
    let checkedWithExternalTool = false;

    let content = '';
    try {
      content = workspaceManager.readFile(entry.path, workspaceRoot);
    } catch {
      continue;
    }

    issues.push(...checkSecretLeaks(content));

    if (spec.language === 'JSON') {
      try {
        JSON.parse(content);
      } catch (err: unknown) {
        issues.push({
          line: 1,
          severity: 'error',
          message: err instanceof Error ? err.message : String(err),
          rule: 'json-syntax',
        });
      }
    } else if (spec.language === 'TypeScript' && tsCompiler) {
      const res = tsCompiler.transpileModule(content, {
        fileName: entry.path,
        reportDiagnostics: true,
        compilerOptions: {
          jsx: tsCompiler.JsxEmit.ReactJSX,
          target: tsCompiler.ScriptTarget.ES2022,
          module: tsCompiler.ModuleKind.ESNext,
        },
      });
      for (const diag of res.diagnostics || []) {
        const pos =
          diag.file && typeof diag.start === 'number'
            ? diag.file.getLineAndCharacterOfPosition(diag.start)
            : { line: 0 };
        issues.push({
          line: pos.line + 1,
          severity: 'error',
          message: tsCompiler.flattenDiagnosticMessageText(diag.messageText, '\n'),
          rule: 'tsc-syntax',
        });
      }
      checkedWithExternalTool = true;
    } else if (spec.language === 'Python' && toolStatus.installed) {
      try {
        const full = workspaceManager.safePath(entry.path, workspaceRoot, false);
        await execFileAsync('python3', ['-m', 'py_compile', full], {
          cwd: workspaceRoot,
          timeout: 8_000,
        });
        checkedWithExternalTool = true;
      } catch (err: unknown) {
        const e = err as { stderr?: string; message?: string };
        const msg = (e.stderr || e.message || 'SyntaxError').trim();
        const m = msg.match(/line (\d+)/i);
        issues.push({
          line: m ? Number(m[1]) : 1,
          severity: 'error',
          message: msg,
          rule: 'py_compile',
        });
        checkedWithExternalTool = true;
      }
    } else if (spec.language === 'JavaScript' && toolStatus.installed) {
      try {
        const full = workspaceManager.safePath(entry.path, workspaceRoot, false);
        await execFileAsync('node', ['--check', full], {
          cwd: workspaceRoot,
          timeout: 8_000,
        });
        checkedWithExternalTool = true;
      } catch (err: unknown) {
        const e = err as { stderr?: string; message?: string };
        issues.push({
          line: 1,
          severity: 'error',
          message: (e.stderr || e.message || 'SyntaxError').trim(),
          rule: 'node-check',
        });
        checkedWithExternalTool = true;
      }
    } else if (spec.language === 'Bash' && toolStatus.installed) {
      try {
        const full = workspaceManager.safePath(entry.path, workspaceRoot, false);
        await execFileAsync('bash', ['-n', full], {
          cwd: workspaceRoot,
          timeout: 5_000,
        });
        checkedWithExternalTool = true;
      } catch (err: unknown) {
        const e = err as { stderr?: string; message?: string };
        issues.push({
          line: 1,
          severity: 'error',
          message: (e.stderr || e.message || 'Bash syntax error').trim(),
          rule: 'bash-n',
        });
        checkedWithExternalTool = true;
      }
    } else if (spec.language === 'PHP' && toolStatus.installed) {
      try {
        const full = workspaceManager.safePath(entry.path, workspaceRoot, false);
        await execFileAsync('php', ['-l', full], { cwd: workspaceRoot, timeout: 5_000 });
        checkedWithExternalTool = true;
      } catch (err: unknown) {
        const e = err as { stderr?: string; stdout?: string; message?: string };
        issues.push({
          line: 1,
          severity: 'error',
          message: (e.stderr || e.stdout || e.message || 'PHP lint error').trim(),
          rule: 'php-lint',
        });
        checkedWithExternalTool = true;
      }
    } else if (spec.language === 'Ruby' && toolStatus.installed) {
      try {
        const full = workspaceManager.safePath(entry.path, workspaceRoot, false);
        await execFileAsync('ruby', ['-c', full], { cwd: workspaceRoot, timeout: 5_000 });
        checkedWithExternalTool = true;
      } catch (err: unknown) {
        const e = err as { stderr?: string; message?: string };
        issues.push({
          line: 1,
          severity: 'error',
          message: (e.stderr || e.message || 'Ruby syntax error').trim(),
          rule: 'ruby-c',
        });
        checkedWithExternalTool = true;
      }
    } else if (spec.language === 'HTML') {
      const openScripts = (content.match(/<script\b/gi) || []).length;
      const closeScripts = (content.match(/<\/script>/gi) || []).length;
      if (openScripts !== closeScripts) {
        issues.push({
          line: 1,
          severity: 'error',
          message: `Etiquetas <script> desbalanceadas (${openScripts} vs ${closeScripts}).`,
          rule: 'html-scripts',
        });
      }
      if (/\.innerHTML\s*=|document\.write\s*\(/i.test(content)) {
        issues.push({
          line: 1,
          severity: 'warning',
          message: 'Uso directo de innerHTML/document.write en HTML.',
          rule: 'html-xss',
        });
      }
    } else if (spec.language === 'CSS') {
      issues.push(...checkBalancedBraces(content));
    } else if (spec.language === 'SQL') {
      if (/\b(DROP\s+TABLE|DROP\s+DATABASE|TRUNCATE\s+TABLE)\b/i.test(content)) {
        issues.push({
          line: 1,
          severity: 'warning',
          message: 'Sentencia SQL destructiva detectada (DROP/TRUNCATE): requiere backup y aprobación.',
          rule: 'sql-destructive-guard',
        });
      }
      if (/\bDELETE\s+FROM\s+[A-Za-z0-9_]+\s*(?:;|$)/i.test(content)) {
        issues.push({
          line: 1,
          severity: 'warning',
          message: 'DELETE FROM sin cláusula WHERE detectado.',
          rule: 'sql-unbounded-delete',
        });
      }
    } else if (spec.language === 'YAML') {
      const lines = content.split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (/^\t+/.test(line)) {
          issues.push({
            line: idx + 1,
            severity: 'error',
            message: 'YAML no permite tabulaciones para indentación (usa espacios).',
            rule: 'yaml-tabs',
          });
        }
      });
    } else if (spec.language === 'XML') {
      const opens = (content.match(/<[A-Za-z_][^/>]*?>/g) || []).length;
      const closes = (content.match(/<\/[A-Za-z_][^>]*?>/g) || []).length;
      if (opens === 0 && !content.trim().startsWith('<')) {
        issues.push({
          line: 1,
          severity: 'error',
          message: 'Archivo XML sin etiqueta raíz válida.',
          rule: 'xml-root',
        });
      } else if (Math.abs(opens - closes) > 4) {
        issues.push({
          line: 1,
          severity: 'warning',
          message: `Posible desbalance de etiquetas XML (${opens} aperturas vs ${closes} cierres).`,
          rule: 'xml-balance',
        });
      }
    } else if (
      ['Java', 'C', 'C++', 'C#', 'Go', 'Rust', 'Kotlin', 'Swift', 'PowerShell'].includes(
        spec.language
      )
    ) {
      issues.push(...checkBalancedBraces(content));
      if (!toolStatus.installed) {
        issues.push({
          line: 1,
          severity: 'info',
          message: `Compilador/CLI "${spec.toolName}" no instalado en el sistema; se aplicó verificación estructural local.`,
          rule: 'toolchain-not-installed',
        });
      }
    }

    for (const issue of issues) {
      if (issue.severity === 'error') totalErrors += 1;
      else if (issue.severity === 'warning') totalWarnings += 1;
    }

    fileReports.push({
      file: entry.path,
      language: spec.language,
      toolUsed: checkedWithExternalTool ? toolStatus.toolName : 'minato-static-analyzer',
      toolInstalled: toolStatus.installed,
      checkedWithExternalTool,
      issues,
      ok: issues.every((i) => i.severity !== 'error'),
    });
  }

  const allToolchains = await getAllToolchainStatuses();
  return {
    projectPath: workspaceRoot,
    timestamp: new Date().toISOString(),
    checkedFiles: fileReports.length,
    languagesDetected: Array.from(detectedLangs).sort(),
    toolchains: allToolchains,
    fileReports,
    totalErrors,
    totalWarnings,
    ok: totalErrors === 0,
  };
}
