import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { createTwoFilesPatch } from 'diff';
import { buildDependencyGraph, type DependencyGraph } from './codeGraph.ts';
import {
  compactMessagesForBudget,
  resolveModelContextSpec,
  truncateToTokenBudget,
} from './contextBudgetManager.ts';
import { runMultiLanguageAudit } from './languageDiagnostics.ts';
import { redactSecrets } from './cryptoVault.ts';
import type { ProviderRegistry } from './providers.ts';
import type {
  AgentProposalItem,
  PreparedChange,
  ToolRunResult,
} from './types.ts';
import { isSensitiveFilename, type WorkspaceManager } from './workspace.ts';

const execFileAsync = promisify(execFile);

const SHELL_METACHARS = [';', '&&', '||', '|', '`', '$(', '>', '<', '\n', '\r'];
const ALLOWED_COMMANDS = new Set([
  'python',
  'python3',
  'pytest',
  'git',
  'ls',
  'wc',
  'ruff',
  'flake8',
  'mypy',
]);
const ALLOWED_GIT_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'branch',
  'show',
]);
const BLOCKED_GIT_FLAGS = new Set([
  '-c',
  '-C',
  '--git-dir',
  '--work-tree',
  '--exec-path',
  '--namespace',
  '--super-prefix',
  '--output',
  '--ext-diff',
  '--exec',
  '--textconv',
  '--upload-pack',
  '--receive-pack',
  '--config',
]);
const ALLOWED_GIT_BRANCH_FLAGS = new Set([
  '-a',
  '--all',
  '-r',
  '--remotes',
  '-v',
  '-vv',
  '--verbose',
  '--list',
  '--show-current',
  '--color',
  '--no-color',
]);
const ALLOWED_GIT_READ_FLAGS = new Set([
  '-s',
  '--short',
  '--porcelain',
  '--branch',
  '-b',
  '--stat',
  '--numstat',
  '--shortstat',
  '--name-only',
  '--name-status',
  '--summary',
  '--cached',
  '--staged',
  '--oneline',
  '--graph',
  '--decorate',
  '--no-patch',
  '--patch',
  '-p',
  '--unified',
  '--color',
  '--no-color',
  '--check',
  '--reverse',
  '--abbrev-commit',
]);
const ALLOWED_LS_FLAGS = new Set([
  '-l',
  '-a',
  '-la',
  '-al',
  '-lh',
  '-hl',
  '-1',
  '-R',
  '-F',
  '-d',
  '-h',
  '--all',
  '--almost-all',
  '-A',
]);
const ALLOWED_WC_FLAGS = new Set(['-l', '-w', '-c', '-m', '-L']);
const BLOCKED_PYTHON_FLAGS = new Set(['-c', '-m', '--command']);
const ALLOWED_PYTHON_MODULES = new Set(['unittest', 'pytest', 'py_compile']);

export type CommandRiskTier = 'low' | 'medium' | 'high';

export interface CommandAuditEntry {
  id: string;
  timestamp: string;
  ownerUid: string;
  command: string;
  executable: string;
  risk: CommandRiskTier;
  allowed: boolean;
  sandboxed: boolean;
  reason?: string;
  duration_ms?: number;
  ok?: boolean;
}

const COMMAND_AUDIT_LOG: CommandAuditEntry[] = [];

export function normalizeAuditOwnerUid(ownerUid?: string): string {
  if (typeof ownerUid !== 'string') return 'system';
  const cleaned = ownerUid.trim().replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 128);
  return cleaned || 'system';
}

export function filterCommandAuditEntries(
  entries: ReadonlyArray<Partial<CommandAuditEntry>>,
  ownerUid: string,
  limit = 100
): CommandAuditEntry[] {
  if (typeof ownerUid !== 'string') return [];
  const safeOwner = ownerUid.trim().replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 128);
  if (!safeOwner) return [];
  const cappedLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 100)));
  const out: CommandAuditEntry[] = [];
  for (const entry of entries) {
    if (out.length >= cappedLimit) break;
    if (!entry || typeof entry.ownerUid !== 'string') continue;
    const entryOwner = entry.ownerUid.trim();
    if (!entryOwner || entryOwner !== safeOwner) continue;
    out.push(entry as CommandAuditEntry);
  }
  return out;
}

export function getCommandAuditLog(limit = 100, ownerUid?: string): CommandAuditEntry[] {
  if (typeof ownerUid !== 'string' || !ownerUid.trim()) {
    return [];
  }
  return filterCommandAuditEntries(COMMAND_AUDIT_LOG, ownerUid, limit);
}

function recordCommandAudit(
  entry: Omit<CommandAuditEntry, 'id' | 'timestamp' | 'ownerUid'> & { ownerUid?: string }
): void {
  COMMAND_AUDIT_LOG.unshift({
    id: `cmd-${crypto.randomUUID().slice(0, 8)}`,
    timestamp: new Date().toISOString(),
    ...entry,
    ownerUid: normalizeAuditOwnerUid(entry.ownerUid),
    command: redactSecrets(String(entry.command || '')),
    ...(entry.reason !== undefined ? { reason: redactSecrets(String(entry.reason)) } : {}),
  });
  if (COMMAND_AUDIT_LOG.length > 250) {
    COMMAND_AUDIT_LOG.length = 250;
  }
}

export function classifyCommandRisk(exe: string, tokens: string[]): CommandRiskTier {
  if (exe === 'ls' || exe === 'wc') return 'low';
  if (exe === 'git') {
    const sub = tokens[1] || '';
    if (sub === 'status' || sub === 'branch' || sub === 'log') return 'low';
    return 'medium';
  }
  if (exe === 'ruff' || exe === 'flake8' || exe === 'mypy' || exe === 'pytest') {
    return 'medium';
  }
  return 'high';
}

let cachedDockerAvailable: boolean | null = null;
export async function detectDockerSandboxAvailable(): Promise<boolean> {
  if (cachedDockerAvailable !== null) return cachedDockerAvailable;
  if (process.env.MINATO_DOCKER_SANDBOX !== 'true') {
    cachedDockerAvailable = false;
    return false;
  }
  try {
    await execFileAsync('docker', ['--version'], { timeout: 2_000 });
    cachedDockerAvailable = true;
  } catch {
    cachedDockerAvailable = false;
  }
  return cachedDockerAvailable;
}

export function buildSafeChildEnv(): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    LANG: process.env.LANG || 'C.UTF-8',
    LC_ALL: process.env.LC_ALL || 'C.UTF-8',
    TERM: 'dumb',
    PYTHONDONTWRITEBYTECODE: '1',
  };
  if (process.env.HOME) env.HOME = process.env.HOME;
  return env;
}

function assertSafeCommandPathArg(arg: string, workspaceRoot: string): void {
  const candidate = arg.includes(':') ? arg.split(':').pop() || arg : arg;
  if (!candidate) return;
  if (path.isAbsolute(candidate)) {
    throw new Error(`Ruta absoluta no permitida en terminal controlada: ${arg}`);
  }
  const normalized = candidate.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  if (segments.includes('..') || segments.includes('.git')) {
    throw new Error(`Ruta restringida en argumento: ${arg}`);
  }
  const base = path.basename(normalized);
  if (isSensitiveFilename(base)) {
    throw new Error(`Acceso a archivo sensible bloqueado: ${base}`);
  }
  // Check every existing path prefix inside workspaceRoot for symlinks escaping workspaceRoot
  let current = workspaceRoot;
  for (const seg of segments) {
    if (seg === '.') continue;
    current = path.join(current, seg);
    if (fs.existsSync(current)) {
      if (fs.lstatSync(current).isSymbolicLink()) {
        throw new Error(`Enlace simbólico no permitido en argumento: ${arg}`);
      }
      const canonical = fs.realpathSync(current);
      const relReal = path.relative(workspaceRoot, canonical);
      if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
        throw new Error(`La ruta real escapa del workspace autorizado: ${arg}`);
      }
    }
  }
  const resolved = path.resolve(workspaceRoot, normalized);
  const rel = path.relative(workspaceRoot, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Ruta fuera del workspace autorizado: ${arg}`);
  }
}

function tokenizeCommand(raw: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (const ch of raw) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (quote) {
    throw new Error('Comillas sin cerrar en el comando.');
  }
  if (current) {
    tokens.push(current);
  }
  return tokens;
}

function validateFlagValueIfAttached(flagToken: string, workspaceRoot: string): void {
  const eqIdx = flagToken.indexOf('=');
  if (eqIdx === -1) return;
  const flagName = flagToken.slice(0, eqIdx);
  const flagVal = flagToken.slice(eqIdx + 1);
  if (BLOCKED_GIT_FLAGS.has(flagName)) {
    throw new Error(`Bandera bloqueada en terminal controlada: ${flagName}`);
  }
  if (
    flagVal &&
    (flagVal.includes('/') ||
      flagVal.includes('\\') ||
      flagVal.includes('..') ||
      flagVal.includes(':') ||
      flagVal.startsWith('.') ||
      isSensitiveFilename(path.basename(flagVal)))
  ) {
    assertSafeCommandPathArg(flagVal, workspaceRoot);
  }
}

export class AgentTools {
  private workspaceRoot: string;
  private ownerUid: string;

  constructor(workspaceRoot: string, ownerUid = 'system') {
    const resolved = path.resolve(workspaceRoot);
    if (
      !fs.existsSync(resolved) ||
      !fs.statSync(resolved).isDirectory()
    ) {
      throw new Error('El proyecto no existe.');
    }
    this.workspaceRoot = fs.realpathSync(resolved);
    this.ownerUid = normalizeAuditOwnerUid(ownerUid);
  }

  validateCommand(command: string): string[] {
    const raw = String(command || '').trim();
    if (!raw) {
      throw new Error('El comando está vacío.');
    }
    for (const meta of SHELL_METACHARS) {
      if (raw.includes(meta)) {
        throw new Error(`Operador de shell no permitido: ${meta}`);
      }
    }
    const tokens = tokenizeCommand(raw);
    if (tokens.length === 0) {
      throw new Error('El comando está vacío.');
    }

    const exe = path.basename(tokens[0]);
    if (!ALLOWED_COMMANDS.has(exe)) {
      throw new Error(`Comando no permitido: ${exe}`);
    }

    if (exe === 'git') {
      const sub = tokens[1] || '';
      if (!sub || sub.startsWith('-') || !ALLOWED_GIT_SUBCOMMANDS.has(sub)) {
        throw new Error(`Subcomando o bandera global git no permitido: ${sub || '(vacío)'}`);
      }
      for (let i = 2; i < tokens.length; i++) {
        const tok = tokens[i];
        if (!tok.startsWith('-')) continue;
        validateFlagValueIfAttached(tok, this.workspaceRoot);
        const flagName = tok.split('=')[0];
        if (BLOCKED_GIT_FLAGS.has(flagName)) {
          throw new Error(`Bandera git restringida: ${flagName}`);
        }
        if (sub === 'branch') {
          if (!ALLOWED_GIT_BRANCH_FLAGS.has(flagName)) {
            throw new Error(`Bandera git branch no permitida (solo lectura): ${tok}`);
          }
        } else if (sub === 'log') {
          const isNumericLimit = /^-\d+$/.test(tok) || /^-n\d*$/.test(tok) || tok === '--max-count';
          if (!isNumericLimit && !ALLOWED_GIT_READ_FLAGS.has(flagName)) {
            throw new Error(`Bandera git ${sub} no permitida: ${tok}`);
          }
        } else {
          const isUnifiedFlag = /^-U\d+$/.test(tok);
          if (!isUnifiedFlag && !ALLOWED_GIT_READ_FLAGS.has(flagName)) {
            throw new Error(`Bandera git ${sub} no permitida: ${tok}`);
          }
        }
      }
    }

    if (exe === 'ls') {
      for (let i = 1; i < tokens.length; i++) {
        const tok = tokens[i];
        if (!tok.startsWith('-')) continue;
        validateFlagValueIfAttached(tok, this.workspaceRoot);
        if (!ALLOWED_LS_FLAGS.has(tok)) {
          throw new Error(`Bandera ls no permitida: ${tok}`);
        }
      }
    }

    if (exe === 'wc') {
      for (let i = 1; i < tokens.length; i++) {
        const tok = tokens[i];
        if (!tok.startsWith('-')) continue;
        validateFlagValueIfAttached(tok, this.workspaceRoot);
        if (!ALLOWED_WC_FLAGS.has(tok)) {
          throw new Error(`Bandera wc no permitida: ${tok}`);
        }
      }
    }

    if (exe === 'python' || exe === 'python3') {
      const args = tokens.slice(1);
      for (let i = 0; i < args.length; i++) {
        const flag = args[i];
        if (flag.startsWith('-')) {
          validateFlagValueIfAttached(flag, this.workspaceRoot);
        }
        if (flag === '-c' || flag === '--command' || flag.startsWith('-c')) {
          throw new Error(
            'La bandera -c no está permitida en terminal controlada.'
          );
        }
        if (flag === '-m') {
          const modName = args[i + 1] || '';
          if (!ALLOWED_PYTHON_MODULES.has(modName)) {
            throw new Error(
              `Módulo python -m no permitido: ${modName || '(vacío)'}`
            );
          }
        }
      }
      tokens[0] = 'python3';
    } else {
      void BLOCKED_PYTHON_FLAGS;
      for (let i = 1; i < tokens.length; i++) {
        if (tokens[i].startsWith('-')) {
          validateFlagValueIfAttached(tokens[i], this.workspaceRoot);
        }
      }
    }

    // Validate path-like or file arguments across all allowed commands
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok || tok.startsWith('-')) continue;
      if (exe === 'git' && i === 1) continue;
      if (
        (exe === 'python3' || exe === 'python') &&
        tokens[i - 1] === '-m'
      ) {
        continue;
      }
      if (
        tok.includes('/') ||
        tok.includes('\\') ||
        tok.includes('..') ||
        tok.includes(':') ||
        tok.startsWith('.') ||
        isSensitiveFilename(path.basename(tok))
      ) {
        assertSafeCommandPathArg(tok, this.workspaceRoot);
      } else {
        // Even plain relative filenames like "foo" inside workspace: check symlink containment if it exists
        const probe = path.join(this.workspaceRoot, tok);
        if (fs.existsSync(probe)) {
          assertSafeCommandPathArg(tok, this.workspaceRoot);
        }
      }
    }

    return tokens;
  }

  private async execTool(
    displayCommand: string,
    exe: string,
    args: string[],
    timeoutMs: number
  ): Promise<ToolRunResult> {
    const started = Date.now();
    const dockerAvailable = await detectDockerSandboxAvailable();
    const useDocker = dockerAvailable && process.env.MINATO_DOCKER_SANDBOX === 'true';
    const risk = classifyCommandRisk(path.basename(exe), [exe, ...args]);

    try {
      const execBinary = useDocker ? 'docker' : exe;
      const execArgs = useDocker
        ? [
            'run',
            '--rm',
            '--network=none',
            '--read-only',
            '--pids-limit=64',
            '--memory=256m',
            '-v',
            `${this.workspaceRoot}:/workspace:ro`,
            '-w',
            '/workspace',
            process.env.MINATO_DOCKER_IMAGE || 'python:3.12-slim',
            exe,
            ...args,
          ]
        : args;
      const { stdout, stderr } = await execFileAsync(execBinary, execArgs, {
        cwd: this.workspaceRoot,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        env: buildSafeChildEnv(),
      });
      const duration_ms = Date.now() - started;
      recordCommandAudit({
        ownerUid: this.ownerUid,
        command: displayCommand,
        executable: exe,
        risk,
        allowed: true,
        sandboxed: useDocker,
        duration_ms,
        ok: true,
      });
      return {
        command: displayCommand,
        returncode: 0,
        stdout: stdout || '',
        stderr: stderr || '',
        duration_ms,
        ok: true,
      };
    } catch (err: unknown) {
      const e = err as {
        code?: number | string;
        stdout?: string;
        stderr?: string;
        message?: string;
      };
      const rc = typeof e.code === 'number' ? e.code : 1;
      const duration_ms = Date.now() - started;
      recordCommandAudit({
        ownerUid: this.ownerUid,
        command: displayCommand,
        executable: exe,
        risk,
        allowed: true,
        sandboxed: useDocker,
        duration_ms,
        ok: false,
      });
      return {
        command: displayCommand,
        returncode: rc,
        stdout: e.stdout || '',
        stderr: e.stderr || e.message || 'Error al ejecutar comando.',
        duration_ms,
        ok: false,
      };
    }
  }

  async runCommand(
    command: string,
    approved = false,
    timeoutMs = 60_000
  ): Promise<ToolRunResult> {
    if (!approved) {
      recordCommandAudit({
        ownerUid: this.ownerUid,
        command: String(command || ''),
        executable: '',
        risk: 'high',
        allowed: false,
        sandboxed: false,
        reason: 'Sin aprobación explícita',
      });
      throw new Error(
        'La ejecución de comandos requiere aprobación explícita.'
      );
    }
    let tokens: string[];
    try {
      tokens = this.validateCommand(command);
    } catch (err: unknown) {
      recordCommandAudit({
        ownerUid: this.ownerUid,
        command: String(command || ''),
        executable: String(command || '').trim().split(/\s+/)[0] || '',
        risk: 'high',
        allowed: false,
        sandboxed: false,
        reason: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
    return this.execTool(command, tokens[0], tokens.slice(1), timeoutMs);
  }

  async runTests(approved = false, target?: string): Promise<ToolRunResult> {
    if (!approved) {
      throw new Error('Ejecutar pruebas requiere aprobación explícita.');
    }
    if (target) {
      if (path.isAbsolute(target) || target.includes('..')) {
        throw new Error('Ruta de pruebas no permitida.');
      }
      assertSafeCommandPathArg(target, this.workspaceRoot);
      if (/\.(mjs|cjs|js)$/i.test(target)) {
        return this.execTool(`node --test ${target}`, 'node', ['--test', target], 120_000);
      }
      return this.runCommand(`python3 -m unittest ${target} -v`, true, 120_000);
    }
    const testsDir = path.join(this.workspaceRoot, 'tests');
    if (fs.existsSync(testsDir) && fs.statSync(testsDir).isDirectory()) {
      const entries = fs.readdirSync(testsDir);
      const hasPy = entries.some((f) => f.endsWith('.py'));
      if (hasPy) {
        return this.runCommand(
          'python3 -m unittest discover -s tests -v',
          true,
          120_000
        );
      }
      const nodeTestFiles = entries
        .filter((f) => /\.(?:test|spec)\.(?:mjs|cjs|js)$/i.test(f) || /\.(?:mjs|cjs)$/i.test(f))
        .map((f) => `tests/${f}`);
      if (nodeTestFiles.length > 0) {
        return this.execTool(
          `node --test ${nodeTestFiles.join(' ')}`,
          'node',
          ['--test', ...nodeTestFiles],
          120_000
        );
      }
    }
    if (fs.existsSync(path.join(this.workspaceRoot, 'package.json'))) {
      return this.execTool('npm test', 'npm', ['test'], 120_000);
    }
    return this.runCommand(
      'python3 -m unittest discover -s tests -v',
      true,
      120_000
    );
  }

  async runControlledAction(
    action: 'build' | 'tests' | 'diagnostics' | 'typecheck' | 'lint',
    approved = false,
    target?: string
  ): Promise<ToolRunResult> {
    if (!approved) {
      throw new Error('La acción controlada de proyecto requiere aprobación explícita.');
    }
    if (action === 'tests') {
      return this.runTests(true, target);
    }
    const hasPkg = fs.existsSync(path.join(this.workspaceRoot, 'package.json'));
    let pkgScripts: Record<string, string> = {};
    if (hasPkg) {
      try {
        const pkg = JSON.parse(
          fs.readFileSync(path.join(this.workspaceRoot, 'package.json'), 'utf-8')
        ) as { scripts?: Record<string, string> };
        pkgScripts = pkg.scripts || {};
      } catch {
        pkgScripts = {};
      }
    }

    if (action === 'build') {
      if (hasPkg && pkgScripts.build) {
        return this.execTool('npm run build', 'npm', ['run', 'build'], 120_000);
      }
      const hasHtml = fs.existsSync(path.join(this.workspaceRoot, 'index.html'));
      if (hasHtml) {
        return {
          command: 'static-web-check',
          returncode: 0,
          stdout: 'Proyecto web estático listo (index.html detectado, sin paso de build externo requerido).',
          stderr: '',
          duration_ms: 5,
          ok: true,
        };
      }
      return this.execTool(
        'python3 -m compileall -q .',
        'python3',
        ['-m', 'compileall', '-q', '.'],
        60_000
      );
    }

    if (action === 'typecheck') {
      if (hasPkg && pkgScripts.typecheck) {
        return this.execTool('npm run typecheck', 'npm', ['run', 'typecheck'], 120_000);
      }
      if (fs.existsSync(path.join(this.workspaceRoot, 'tsconfig.json'))) {
        return this.execTool('npx tsc --noEmit', 'npx', ['tsc', '--noEmit'], 120_000);
      }
      return {
        command: 'typecheck',
        returncode: 0,
        stdout: 'No hay tsconfig.json en el proyecto; se omite tsc.',
        stderr: '',
        duration_ms: 2,
        ok: true,
      };
    }

    if (action === 'lint') {
      if (hasPkg && pkgScripts.lint) {
        return this.execTool('npm run lint', 'npm', ['run', 'lint'], 120_000);
      }
      return {
        command: 'lint',
        returncode: 0,
        stdout: 'No hay script "lint" configurado en package.json.',
        stderr: '',
        duration_ms: 2,
        ok: true,
      };
    }

    // diagnostics fallback
    return this.execTool('git status', 'git', ['status'], 15_000);
  }

  async analyzeCode(
    workspaceManager: WorkspaceManager,
    ownerUid?: string
  ): Promise<{
    checked_files: number;
    issues: Array<{ file: string; line: number; message: string; severity?: 'error' | 'warning' }>;
    ok: boolean;
  }> {
    const entries = workspaceManager.listFiles('', this.workspaceRoot, 300, ownerUid);
    const issues: Array<{
      file: string;
      line: number;
      message: string;
      severity?: 'error' | 'warning';
    }> = [];
    let checked = 0;

    let tsCompiler: typeof import('typescript') | null = null;
    try {
      tsCompiler = await import('typescript');
    } catch {
      tsCompiler = null;
    }

    const secretPatterns = [
      { re: /\bsk-[A-Za-z0-9]{20,}\b/, label: 'Posible API Key hardcodeada (sk-...)' },
      { re: /\bAIza[0-9A-Za-z_-]{25,}\b/, label: 'Posible API Key de Google/Gemini hardcodeada' },
      { re: /\bgsk_[A-Za-z0-9]{20,}\b/, label: 'Posible API Key de Groq hardcodeada' },
    ];

    for (const entry of entries) {
      const lower = entry.path.toLowerCase();
      if (lower.endsWith('.json')) {
        checked += 1;
        try {
          const content = workspaceManager.readFile(entry.path, this.workspaceRoot, ownerUid);
          const parsed = JSON.parse(content) as Record<string, unknown>;
          if (lower === 'package.json') {
            if (!parsed.name && !parsed.scripts && !parsed.dependencies) {
              issues.push({
                file: entry.path,
                line: 1,
                severity: 'warning',
                message: 'package.json sin name, scripts ni dependencies.',
              });
            }
          }
        } catch (err: unknown) {
          issues.push({
            file: entry.path,
            line: 0,
            severity: 'error',
            message: err instanceof Error ? err.message : String(err),
          });
        }
      } else if (lower.endsWith('.py')) {
        checked += 1;
        try {
          const full = workspaceManager.safePath(
            entry.path,
            this.workspaceRoot,
            false,
            ownerUid
          );
          await execFileAsync(
            'python3',
            ['-m', 'py_compile', full],
            {
              cwd: this.workspaceRoot,
              timeout: 10_000,
              env: buildSafeChildEnv(),
            }
          );
        } catch (err: unknown) {
          const e = err as { stderr?: string; message?: string };
          const msg = (e.stderr || e.message || 'SyntaxError').trim();
          const lineMatch = msg.match(/line (\d+)/i);
          issues.push({
            file: entry.path,
            line: lineMatch ? Number(lineMatch[1]) : 0,
            severity: 'error',
            message: msg,
          });
        }
      } else if (lower.endsWith('.js') || lower.endsWith('.mjs')) {
        checked += 1;
        try {
          const full = workspaceManager.safePath(
            entry.path,
            this.workspaceRoot,
            false,
            ownerUid
          );
          await execFileAsync('node', ['--check', full], {
            cwd: this.workspaceRoot,
            timeout: 10_000,
            env: buildSafeChildEnv(),
          });
        } catch (err: unknown) {
          const e = err as { stderr?: string; message?: string };
          issues.push({
            file: entry.path,
            line: 0,
            severity: 'error',
            message: (e.stderr || e.message || 'SyntaxError').trim(),
          });
        }
      } else if (
        lower.endsWith('.ts') ||
        lower.endsWith('.tsx') ||
        lower.endsWith('.jsx')
      ) {
        checked += 1;
        try {
          const content = workspaceManager.readFile(entry.path, this.workspaceRoot, ownerUid);
          if (tsCompiler) {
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
                file: entry.path,
                line: pos.line + 1,
                severity: 'error',
                message: tsCompiler.flattenDiagnosticMessageText(
                  diag.messageText,
                  '\n'
                ),
              });
            }
          }
          const lines = content.split('\n');
          lines.forEach((lineText, idx) => {
            if (/\beval\s*\(/.test(lineText)) {
              issues.push({
                file: entry.path,
                line: idx + 1,
                severity: 'warning',
                message: 'Uso potencialmente inseguro de eval().',
              });
            }
            if (/dangerouslySetInnerHTML|\.innerHTML\s*=/.test(lineText)) {
              issues.push({
                file: entry.path,
                line: idx + 1,
                severity: 'warning',
                message: 'Asignación HTML directa (revisar sanitización XSS).',
              });
            }
            for (const sp of secretPatterns) {
              if (sp.re.test(lineText)) {
                issues.push({
                  file: entry.path,
                  line: idx + 1,
                  severity: 'error',
                  message: sp.label,
                });
              }
            }
          });
        } catch (err: unknown) {
          issues.push({
            file: entry.path,
            line: 0,
            severity: 'error',
            message: err instanceof Error ? err.message : String(err),
          });
        }
      } else if (lower.endsWith('.html')) {
        checked += 1;
        try {
          const content = workspaceManager.readFile(entry.path, this.workspaceRoot, ownerUid);
          const openScripts = (content.match(/<script\b/gi) || []).length;
          const closeScripts = (content.match(/<\/script>/gi) || []).length;
          if (openScripts !== closeScripts) {
            issues.push({
              file: entry.path,
              line: 1,
              severity: 'error',
              message: `Etiquetas <script> desbalanceadas (${openScripts} abiertas vs ${closeScripts} cerradas).`,
            });
          }
          if (/\.innerHTML\s*=|document\.write\s*\(/i.test(content)) {
            issues.push({
              file: entry.path,
              line: 1,
              severity: 'warning',
              message: 'Uso de innerHTML o document.write detectado en HTML.',
            });
          }
        } catch {
          // ignore
        }
      } else if (lower.endsWith('.css')) {
        checked += 1;
        try {
          const content = workspaceManager.readFile(entry.path, this.workspaceRoot, ownerUid);
          const opens = (content.match(/\{/g) || []).length;
          const closes = (content.match(/\}/g) || []).length;
          if (opens !== closes) {
            issues.push({
              file: entry.path,
              line: 1,
              severity: 'error',
              message: `Llaves CSS desbalanceadas (${opens} '{' vs ${closes} '}').`,
            });
          }
        } catch {
          // ignore
        }
      }
    }

    const coreCheckedExts = ['.json', '.py', '.js', '.mjs', '.ts', '.tsx', '.jsx', '.html', '.css'];
    const hasExtraLanguageFiles = entries.some((e) => {
      const l = e.path.toLowerCase();
      return !coreCheckedExts.some((ext) => l.endsWith(ext));
    });
    if (hasExtraLanguageFiles) {
      try {
        const multiReport = await runMultiLanguageAudit(workspaceManager, this.workspaceRoot, 250);
        for (const fr of multiReport.fileReports) {
          const l = fr.file.toLowerCase();
          if (coreCheckedExts.some((ext) => l.endsWith(ext))) continue;
          checked += 1;
          for (const iss of fr.issues) {
            if (iss.severity === 'error' || iss.severity === 'warning') {
              issues.push({
                file: fr.file,
                line: iss.line,
                severity: iss.severity,
                message: `[${fr.language}] ${iss.message}`,
              });
            }
          }
        }
      } catch {
        // non-blocking multi-language enrichment
      }
    }

    return {
      checked_files: checked,
      issues,
      ok: issues.filter((i) => i.severity !== 'warning').length === 0,
    };
  }
}

export class CodingAgent {
  private workspaceManager: WorkspaceManager;
  private router: ProviderRegistry;
  private workspaceRoot: string;
  private ownerUid?: string;

  constructor(
    workspaceManager: WorkspaceManager,
    router: ProviderRegistry,
    ownerUid?: string
  ) {
    this.workspaceManager = workspaceManager;
    this.router = router;
    this.ownerUid = ownerUid;
    this.workspaceRoot = workspaceManager.activeRoot(undefined, ownerUid);
  }

  getDependencyGraph(maxFiles = 200): DependencyGraph {
    return buildDependencyGraph(this.workspaceManager, this.workspaceRoot, maxFiles);
  }

  selectRelevantFiles(task: string, maxFiles = 20) {
    const entries = this.workspaceManager.listFiles(
      '',
      this.workspaceRoot,
      300,
      this.ownerUid
    );
    const graph = buildDependencyGraph(this.workspaceManager, this.workspaceRoot, 150);
    const tokens = new Set(
      (task || '').toLowerCase().match(/[a-z0-9_.-]{3,}/g) || []
    );

    const directScore = (entry: { path: string; size: number }) => {
      const lower = entry.path.toLowerCase();
      let pts = 0;
      for (const tok of tokens) {
        if (lower.includes(tok)) pts += 10;
      }
      if (lower.endsWith('.py') || lower.endsWith('.ts') || lower.endsWith('.tsx') || lower.endsWith('.js'))
        pts += 3;
      if (lower.startsWith('src/') || lower.startsWith('app/') || lower.startsWith('server/')) pts += 2;
      if (lower.startsWith('tests/')) pts += 1;
      return pts;
    };

    const neighborBoost = new Map<string, number>();
    for (const entry of entries) {
      const ds = directScore(entry);
      if (ds >= 10) {
        const node = graph.nodes[entry.path];
        if (node) {
          for (const dep of [...node.imports, ...node.importedBy]) {
            neighborBoost.set(dep, (neighborBoost.get(dep) || 0) + 6);
          }
        }
      }
    }

    const score = (entry: { path: string; size: number }) =>
      directScore(entry) + (neighborBoost.get(entry.path) || 0);

    const ranked = [...entries].sort((a, b) => {
      const diff = score(b) - score(a);
      return diff !== 0 ? diff : a.path.localeCompare(b.path);
    });

    const files: Array<{ path: string; content: string }> = [];
    for (const entry of ranked) {
      if (files.length >= maxFiles) break;
      if (entry.size > 100_000) continue;
      try {
        const content = this.workspaceManager.readFile(
          entry.path,
          this.workspaceRoot,
          this.ownerUid
        );
        files.push({ path: entry.path, content });
      } catch {
        continue;
      }
    }
    return files;
  }

  async analyze(
    task: string,
    provider?: string,
    options?: { modelOverride?: string; freeModeOnly?: boolean; allowPaid?: boolean; ownerUid?: string }
  ) {
    const uid = options?.ownerUid ?? this.ownerUid;
    const spec = resolveModelContextSpec(
      provider || 'Pollinations',
      options?.modelOverride || ''
    );
    const maxBudgetTokens = Math.max(2_400, Math.floor(spec.effectiveRequestWindow * 0.65));
    const files = this.selectRelevantFiles(task, 20);
    const tree = this.workspaceManager
      .listFiles('', this.workspaceRoot, 120, uid)
      .map((e) => e.path);

    const rawContext = JSON.stringify({ tree, files }, null, 2);
    const context = truncateToTokenBudget(rawContext, Math.floor(maxBudgetTokens * 0.72));
    const sysMsg = `Eres el agente programador de MINATO Beta.

Analiza proyectos y propone soluciones técnicas.
No afirmes que ejecutaste pruebas si no las ejecutaste.
No inventes archivos ni funciones.

Devuelve:
1. Diagnóstico.
2. Archivos afectados.
3. Solución propuesta.
4. Riesgos.
5. Código o modificaciones recomendadas.

No realices cambios directamente.`;
    const compacted = compactMessagesForBudget(
      [
        { role: 'system', content: sysMsg },
        { role: 'user', content: `TAREA:\n${task}\n\nPROYECTO:\n${context}` },
      ],
      spec
    );
    const result = await this.router.ask(
      compacted.messages,
      provider,
      undefined,
      { ...options, ownerUid: uid }
    );
    return result;
  }

  private extractJsonBlock(text: string): Record<string, unknown> {
    const raw = (text || '')
      .replace(/<think>[\s\S]*?<\/think>/gi, '')
      .trim();
    if (!raw) {
      throw new Error('El proveedor devolvió una respuesta vacía.');
    }
    const fenceMatches = raw.matchAll(/```(?:json)?\s*([\s\S]*?)\s*```/g);
    for (const match of fenceMatches) {
      const block = match[1]?.trim();
      if (!block) continue;
      try {
        return JSON.parse(block) as Record<string, unknown>;
      } catch {
        // try next fence or outer brace fallback
      }
    }
    let candidate = raw;
    if (!candidate.startsWith('{')) {
      const start = candidate.indexOf('{');
      const end = candidate.lastIndexOf('}');
      if (start !== -1 && end > start) {
        candidate = candidate.slice(start, end + 1);
      }
    }
    return JSON.parse(candidate) as Record<string, unknown>;
  }

  static applyEditsToText(
    originalText: string,
    edits: Array<{ search?: string; replace?: string }>
  ): string {
    if (!Array.isArray(edits) || edits.length === 0) {
      throw new Error("La lista de bloques 'edits' está vacía.");
    }
    let updated = originalText;
    for (let i = 0; i < edits.length; i++) {
      const edit = edits[i];
      if (
        !edit ||
        typeof edit.search !== 'string' ||
        !edit.search ||
        typeof edit.replace !== 'string'
      ) {
        throw new Error(`Bloque edit #${i + 1} requiere 'search' y 'replace'.`);
      }
      const parts = updated.split(edit.search);
      const count = parts.length - 1;
      if (count === 0) {
        throw new Error(
          `Bloque search #${i + 1} no encontrado en el archivo.`
        );
      }
      if (count > 1) {
        throw new Error(
          `Bloque search #${i + 1} es ambiguo (${count} coincidencias).`
        );
      }
      updated = parts[0] + edit.replace + parts[1];
    }
    return updated;
  }

  private validateProposedItems(rawChanges: unknown[]): {
    items: AgentProposalItem[];
    skipped: string[];
  } {
    const validated: AgentProposalItem[] = [];
    const skipped: string[] = [];
    for (const raw of rawChanges) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Record<string, unknown>;
      const relPath = String(item.path || '').trim();
      const action = String(item.action || 'modify').trim().toLowerCase();
      const reason = String(item.reason || '').trim();
      const edits = item.edits as
        | Array<{ search?: string; replace?: string }>
        | undefined;
      const content = item.content;

      if (!relPath) continue;
      let target: string;
      try {
        target = this.workspaceManager.safePath(
          relPath,
          this.workspaceRoot,
          false,
          this.ownerUid
        );
      } catch (err: unknown) {
        skipped.push(
          `${relPath}: ${err instanceof Error ? err.message : 'ruta restringida'}`
        );
        continue;
      }

      if (action === 'create' && !fs.existsSync(target)) {
        if (typeof content !== 'string') {
          skipped.push(`${relPath}: falta contenido para crear archivo.`);
          continue;
        }
        validated.push({
          path: relPath,
          action: 'create',
          reason,
          content,
          mode: 'full',
        });
        continue;
      }

      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        skipped.push(`${relPath}: archivo inexistente.`);
        continue;
      }

      let resolvedContent: string | null = null;
      let mode = 'full';
      let patchError = '';

      if (Array.isArray(edits) && edits.length > 0) {
        try {
          const orig = fs.readFileSync(target, 'utf-8');
          resolvedContent = CodingAgent.applyEditsToText(orig, edits);
          mode = `patch (${edits.length} bloque(s))`;
        } catch (err: unknown) {
          patchError = err instanceof Error ? err.message : String(err);
          resolvedContent = null;
        }
      }

      if (resolvedContent === null && typeof content === 'string') {
        resolvedContent = content;
        mode = 'full';
      }

      if (resolvedContent === null) {
        skipped.push(`${relPath}: ${patchError || 'sin contenido válido'}`);
        continue;
      }
      validated.push({
        path: relPath,
        action: 'modify',
        reason,
        content: resolvedContent,
        mode,
      });
    }
    return { items: validated, skipped };
  }

  async proposeChanges(
    task: string,
    provider?: string,
    options?: { modelOverride?: string; freeModeOnly?: boolean; allowPaid?: boolean; ownerUid?: string }
  ) {
    const uid = options?.ownerUid ?? this.ownerUid;
    const spec = resolveModelContextSpec(
      provider || 'Pollinations',
      options?.modelOverride || ''
    );
    const maxBudgetTokens = Math.max(2_400, Math.floor(spec.effectiveRequestWindow * 0.65));
    const files = this.selectRelevantFiles(task, 16);
    const tree = this.workspaceManager
      .listFiles('', this.workspaceRoot, 120, uid)
      .map((e) => e.path);

    const rawContext = JSON.stringify({ tree, files }, null, 2);
    const context = truncateToTokenBudget(rawContext, Math.floor(maxBudgetTokens * 0.72));
    const compacted = compactMessagesForBudget(
      [
        {
          role: 'system',
          content: `Eres el agente programador autónomo de MINATO Beta.
Tu tarea es proponer modificaciones concretas y seguras sobre el proyecto.
Responde ÚNICAMENTE con un objeto JSON válido con esta estructura exacta:
{
  "summary": "Resumen breve de los cambios",
  "changes": [
    {
      "path": "ruta/relativa/del/archivo.py",
      "action": "modify",
      "reason": "Por qué se cambia",
      "edits": [
        {
          "search": "fragmento exacto existente y único en el archivo",
          "replace": "fragmento de reemplazo"
        }
      ]
    }
  ]
}
Reglas:
- Para modificar archivos existentes prefiere "edits" (bloques exactos "search"/"replace") en vez de reescribir archivos grandes; también puedes usar "content" completo para archivos nuevos ("action": "create") o pequeños.
- Usa únicamente rutas relativas dentro del proyecto (sin '..' ni rutas absolutas).
- No afirmes haber ejecutado pruebas ni modificado archivos.`,
        },
        {
          role: 'user',
          content: `INSTRUCCIÓN:\n${task}\n\nPROYECTO:\n${context}`,
        },
      ],
      spec
    );
    const result = await this.router.ask(
      compacted.messages,
      provider,
      undefined,
      { ...options, ownerUid: uid }
    );

    const parsed = this.extractJsonBlock(result.response);
    const rawChanges = parsed.changes;
    if (!Array.isArray(rawChanges)) {
      throw new Error(
        'La propuesta del agente no contiene una lista válida de cambios.'
      );
    }

    const { items: validated, skipped } = this.validateProposedItems(rawChanges);
    const baseSummary = String(parsed.summary || '').trim();
    const summaryWithNotes =
      skipped.length > 0
        ? `${baseSummary}${baseSummary ? '\n' : ''}(Omitido(s) ${skipped.length}: ${skipped.join('; ')})`
        : baseSummary;
    return {
      summary: summaryWithNotes,
      provider: result.provider,
      model: result.model,
      raw_response: result.response,
      changes: validated,
    };
  }

  async diagnoseAndFix(
    errorOutput: string,
    task = '',
    provider?: string,
    options?: { modelOverride?: string; freeModeOnly?: boolean; allowPaid?: boolean; ownerUid?: string }
  ) {
    const uid = options?.ownerUid ?? this.ownerUid;
    const spec = resolveModelContextSpec(
      provider || 'Pollinations',
      options?.modelOverride || ''
    );
    const maxBudgetTokens = Math.max(2_400, Math.floor(spec.effectiveRequestWindow * 0.65));
    const tools = new AgentTools(this.workspaceRoot, uid || this.ownerUid || 'system');
    const staticReport = await tools.analyzeCode(this.workspaceManager, uid);
    const files = this.selectRelevantFiles(`${task}\n${errorOutput}`, 15);
    const tree = this.workspaceManager
      .listFiles('', this.workspaceRoot, 120, uid)
      .map((e) => e.path);

    const rawContext = JSON.stringify(
      { tree, static_analysis: staticReport, files },
      null,
      2
    );
    const context = truncateToTokenBudget(rawContext, Math.floor(maxBudgetTokens * 0.62));
    const boundedError = truncateToTokenBudget(errorOutput, Math.floor(maxBudgetTokens * 0.22), {
      preserveTail: true,
    });

    const compacted = compactMessagesForBudget(
      [
        {
          role: 'system',
          content: `Eres el agente de diagnóstico y corrección de MINATO Beta.
Analiza el error reportado, el análisis estático y el código fuente del proyecto.
Responde ÚNICAMENTE con un objeto JSON válido con esta estructura exacta:
{
  "summary": "Diagnóstico de la causa raíz y corrección propuesta",
  "changes": [
    {
      "path": "ruta/relativa.py",
      "action": "modify",
      "reason": "Qué corrige este cambio",
      "edits": [
        {
          "search": "fragmento exacto existente",
          "replace": "fragmento corregido"
        }
      ]
    }
  ]
}
Reglas:
- No inventes archivos ni funciones.
- Usa únicamente rutas relativas dentro del proyecto.
- Prefiere "edits" precisos o "content" completo si es archivo nuevo o pequeño.`,
        },
        {
          role: 'user',
          content: `ERROR / SALIDA DE PRUEBAS:\n${boundedError}\n\nOBJETIVO ADICIONAL:\n${task}\n\nPROYECTO:\n${context}`,
        },
      ],
      spec
    );

    const result = await this.router.ask(
      compacted.messages,
      provider,
      undefined,
      { ...options, ownerUid: uid }
    );

    const parsed = this.extractJsonBlock(result.response);
    const rawChanges = Array.isArray(parsed.changes) ? parsed.changes : [];
    const { items: validated, skipped } = this.validateProposedItems(rawChanges);
    const baseSummary = String(parsed.summary || '').trim();
    const summaryWithNotes =
      skipped.length > 0
        ? `${baseSummary}${baseSummary ? '\n' : ''}(Omitido(s) ${skipped.length}: ${skipped.join('; ')})`
        : baseSummary;

    return {
      summary: summaryWithNotes,
      provider: result.provider,
      model: result.model,
      static_analysis: staticReport,
      changes: validated,
    };
  }

  prepareChange(relativePath: string, newContent: string): PreparedChange {
    const target = this.workspaceManager.safePath(
      relativePath,
      this.workspaceRoot,
      false,
      this.ownerUid
    );
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      throw new Error('El archivo no existe.');
    }
    if (fs.statSync(target).size > 2_000_000) {
      throw new Error('Archivo demasiado grande.');
    }
    const bytes = fs.readFileSync(target);
    return {
      path: relativePath,
      action: 'modify',
      original_hash: crypto.createHash('sha256').update(bytes).digest('hex'),
      new_content: newContent,
    };
  }

  prepareCreation(relativePath: string, newContent: string): PreparedChange {
    const target = this.workspaceManager.safePath(
      relativePath,
      this.workspaceRoot,
      false,
      this.ownerUid
    );
    if (fs.existsSync(target)) {
      throw new Error('El archivo ya existe.');
    }
    return {
      path: relativePath,
      action: 'create',
      original_hash: null,
      new_content: newContent,
    };
  }

  previewChange(change: PreparedChange): string {
    const target = this.workspaceManager.safePath(
      change.path,
      this.workspaceRoot,
      false,
      this.ownerUid
    );
    const baseName = path.basename(target);
    if (change.action === 'create') {
      if (fs.existsSync(target)) {
        throw new Error('El archivo ya existe.');
      }
      const patch = createTwoFilesPatch(
        `original/${baseName}`,
        `modificado/${baseName}`,
        '',
        change.new_content,
        '',
        ''
      );
      return change.new_content === '' ? '' : patch;
    }

    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      throw new Error('Archivo inexistente.');
    }
    const bytes = fs.readFileSync(target);
    const currentHash = crypto.createHash('sha256').update(bytes).digest('hex');
    if (currentHash !== change.original_hash) {
      throw new Error('El archivo cambió desde que se preparó.');
    }
    const originalText = bytes.toString('utf-8');
    if (originalText === change.new_content) {
      return '';
    }
    return createTwoFilesPatch(
      `original/${baseName}`,
      `modificado/${baseName}`,
      originalText,
      change.new_content,
      '',
      ''
    );
  }

  applyChange(
    change: PreparedChange,
    approved = false
  ): { modified: string; backup: string | null; action: 'create' | 'modify' } {
    if (!approved) {
      throw new Error('Se necesita autorización explícita.');
    }
    const target = this.workspaceManager.safePath(
      change.path,
      this.workspaceRoot,
      false,
      this.ownerUid
    );
    if (change.action === 'create') {
      const created = this.workspaceManager.createFile(
        change.path,
        change.new_content,
        true,
        this.workspaceRoot,
        undefined,
        this.ownerUid
      );
      return { modified: created, backup: null, action: 'create' };
    }

    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      throw new Error('Archivo inexistente.');
    }
    const currentHash = crypto
      .createHash('sha256')
      .update(fs.readFileSync(target))
      .digest('hex');
    if (currentHash !== change.original_hash) {
      throw new Error(
        'El archivo cambió desde que se preparó la modificación.'
      );
    }

    const saved = this.workspaceManager.saveFile(
      change.path,
      change.new_content,
      true,
      this.workspaceRoot,
      undefined,
      this.ownerUid
    );
    return { modified: saved.saved, backup: saved.backup, action: 'modify' };
  }

  applyAllChanges(
    proposals: Array<{ path: string; action: 'modify' | 'create'; content: string }>,
    approved = false
  ) {
    if (!approved) {
      throw new Error(
        'Se necesita autorización explícita para aplicar múltiples cambios.'
      );
    }
    if (!Array.isArray(proposals) || proposals.length === 0) {
      throw new Error('No hay cambios propuestos para aplicar.');
    }

    const prepared: PreparedChange[] = [];
    for (const item of proposals) {
      const change =
        item.action === 'create'
          ? this.prepareCreation(item.path, item.content)
          : this.prepareChange(item.path, item.content);
      const diff = this.previewChange(change);
      if (diff) {
        prepared.push(change);
      }
    }

    return prepared.map((c) => this.applyChange(c, true));
  }

  async runAutonomousCycle(
    task = '',
    provider?: string,
    maxIterations = 2,
    approvedWrite = false,
    approvedExec = false,
    options?: { modelOverride?: string; freeModeOnly?: boolean; allowPaid?: boolean }
  ) {
    if (!(approvedWrite && approvedExec)) {
      throw new Error(
        'El ciclo autónomo requiere aprobación explícita de ejecución y escritura.'
      );
    }

    const tools = new AgentTools(this.workspaceRoot, this.ownerUid || 'system');
    const steps: Array<Record<string, unknown>> = [];
    const applied: Array<{
      modified: string;
      backup: string | null;
      action: string;
    }> = [];

    if (task.trim()) {
      const proposal = await this.proposeChanges(task, provider, options);
      steps.push({
        stage: 'propose',
        summary: proposal.summary,
        changes_count: proposal.changes.length,
      });
      if (proposal.changes.length > 0) {
        const batch = this.applyAllChanges(proposal.changes, true);
        applied.push(...batch);
        steps.push({ stage: 'apply_proposal', applied: batch.length });
      }
    }

    let testResult = await tools.runTests(true);
    steps.push({
      stage: 'tests',
      iteration: 0,
      ok: testResult.ok,
      returncode: testResult.returncode,
    });

    let iteration = 0;
    while (!testResult.ok && iteration < maxIterations) {
      iteration += 1;
      const errorBlob = `${testResult.stdout}\n${testResult.stderr}`.trim();
      const diagnosis = await this.diagnoseAndFix(errorBlob, task, provider, options);
      steps.push({
        stage: 'diagnose',
        iteration,
        summary: diagnosis.summary,
        changes_count: diagnosis.changes.length,
      });
      if (diagnosis.changes.length === 0) break;

      const batch = this.applyAllChanges(diagnosis.changes, true);
      applied.push(...batch);
      steps.push({ stage: 'apply_fix', iteration, applied: batch.length });

      testResult = await tools.runTests(true);
      steps.push({
        stage: 'tests',
        iteration,
        ok: testResult.ok,
        returncode: testResult.returncode,
      });
    }

    const depGraph = this.getDependencyGraph(120);
    steps.unshift({
      stage: 'dependency_graph',
      files: depGraph.totalFiles,
      edges: depGraph.edges.length,
    });

    return {
      ok: testResult.ok,
      steps,
      applied,
      final_tests: testResult,
      dependencyGraphSummary: {
        totalFiles: depGraph.totalFiles,
        totalEdges: depGraph.edges.length,
      },
    };
  }
}
