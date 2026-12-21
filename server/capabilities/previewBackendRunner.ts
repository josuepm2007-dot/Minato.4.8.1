import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { hashPayload } from '../security.ts';
import { detectProjectArchitecture } from './previewArchitectureDetector.ts';
import { resolveCompatibleModuleRoot } from './livePreviewValidator.ts';

export type PreviewBackendState =
  | 'stopped'
  | 'starting'
  | 'running'
  | 'error'
  | 'blocked';

export interface PreviewBackendStatus {
  state: PreviewBackendState;
  projectPath: string;
  entryFile?: string;
  runtime?: 'node' | 'tsx';
  port?: number;
  pid?: number;
  startedAt?: string;
  uptimeMs?: number;
  exitCode?: number | null;
  error?: string;
  isolationMode: 'sandboxed-loopback';
  usesWebSocket: boolean;
  requiresSecrets: boolean;
  missingSecretHints: string[];
  logCount: number;
}

interface BackendLogEntry {
  stream: 'stdout' | 'stderr' | 'system';
  text: string;
  timestamp: string;
}

interface ManagedBackendInstance {
  key: string;
  ownerUid: string;
  projectPath: string;
  projectHash: string;
  entryFile: string;
  runtime: 'node' | 'tsx';
  port: number;
  proc: ChildProcess | null;
  sandboxHome: string;
  state: PreviewBackendState;
  startedAt: number;
  lastAccessAt: number;
  exitCode: number | null;
  error?: string;
  usesWebSocket: boolean;
  requiresSecrets: boolean;
  missingSecretHints: string[];
  logs: BackendLogEntry[];
}

const RESERVED_PORTS = new Set([3000, 3001, 5173, 8080, 9229]);
const MAX_CONCURRENT_BACKENDS = 2;
const MAX_LOG_LINES = 200;
const IDLE_EVICT_MS = 10 * 60 * 1000;
const STARTUP_TIMEOUT_MS = 12_000;

const SECRET_VALUE_REDACT_RE =
  /(?:AIza[0-9A-Za-z\-_]{20,}|sk-[A-Za-z0-9\-_]{16,}|ghp_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+)/g;

function sanitizeLogLine(line: string): string {
  return String(line || '')
    .replace(SECRET_VALUE_REDACT_RE, '[REDACTED]')
    .slice(0, 600);
}

function makeInstanceKey(ownerUid: string, projectPath: string): string {
  return `${ownerUid || 'local'}::${hashPayload(path.resolve(projectPath))}`;
}

export function isPortAllowedForPreview(port: number): boolean {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return false;
  if (RESERVED_PORTS.has(port)) return false;
  return true;
}

async function allocateEphemeralLoopbackPort(): Promise<number> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const port = await new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.unref();
      srv.on('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        const allocated = typeof addr === 'object' && addr ? addr.port : 0;
        srv.close((err) => (err ? reject(err) : resolve(allocated)));
      });
    });
    if (isPortAllowedForPreview(port)) return port;
  }
  throw new Error('No se pudo asignar un puerto libre seguro en 127.0.0.1.');
}

function checkTcpPortOpen(port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => finish(true));
    socket.on('timeout', () => finish(false));
    socket.on('error', () => finish(false));
  });
}

export function buildSafeBackendEnv(
  port: number,
  sandboxHome: string,
  extraNodePath?: string
): NodeJS.ProcessEnv {
  // Strict allowlist: NEVER forward engine secrets, API keys, vault secrets, or Cloud Run metadata
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    LANG: process.env.LANG || 'C.UTF-8',
    TERM: 'dumb',
    HOME: sandboxHome,
    TMPDIR: sandboxHome,
    TEMP: sandboxHome,
    TMP: sandboxHome,
    MINATO_HOME: sandboxHome,
    MINATO_DATA_DIR: path.join(sandboxHome, 'data'),
    MINATO_PREVIEW_SANDBOX: '1',
    NODE_ENV: 'development',
    HOST: '127.0.0.1',
    BIND_HOST: '127.0.0.1',
    PORT: String(port),
  };
  if (extraNodePath) {
    env.NODE_PATH = extraNodePath;
  }
  return env;
}

class PreviewBackendRunner {
  private readonly instances = new Map<string, ManagedBackendInstance>();
  private cleanupRegistered = false;
  private idleTimer: NodeJS.Timeout | null = null;

  private ensureLifecycleHooks() {
    if (!this.cleanupRegistered) {
      this.cleanupRegistered = true;
      process.on('exit', () => {
        for (const inst of this.instances.values()) {
          try {
            if (inst.proc && inst.proc.exitCode === null) {
              inst.proc.kill('SIGKILL');
            }
          } catch {
            // best effort on exit
          }
        }
      });
    }
    if (!this.idleTimer) {
      this.idleTimer = setInterval(() => {
        const now = Date.now();
        for (const [k, inst] of this.instances.entries()) {
          if (inst.state === 'running' && now - inst.lastAccessAt > IDLE_EVICT_MS) {
            void this.stopByKey(k);
          }
        }
      }, 60_000);
      this.idleTimer.unref();
    }
  }

  private pushLog(inst: ManagedBackendInstance, stream: BackendLogEntry['stream'], chunk: string) {
    const lines = String(chunk || '').split(/\r?\n/);
    for (const raw of lines) {
      if (!raw.trim()) continue;
      inst.logs.push({
        stream,
        text: sanitizeLogLine(raw),
        timestamp: new Date().toISOString(),
      });
      if (inst.logs.length > MAX_LOG_LINES) {
        inst.logs.splice(0, inst.logs.length - MAX_LOG_LINES);
      }
    }
  }

  private toStatus(inst: ManagedBackendInstance | undefined, projectPath: string): PreviewBackendStatus {
    if (!inst) {
      return {
        state: 'stopped',
        projectPath,
        isolationMode: 'sandboxed-loopback',
        usesWebSocket: false,
        requiresSecrets: false,
        missingSecretHints: [],
        logCount: 0,
      };
    }
    return {
      state: inst.state,
      projectPath: inst.projectPath,
      entryFile: inst.entryFile,
      runtime: inst.runtime,
      port: inst.state === 'running' ? inst.port : undefined,
      pid: inst.proc?.pid,
      startedAt: new Date(inst.startedAt).toISOString(),
      uptimeMs: inst.state === 'running' ? Math.max(0, Date.now() - inst.startedAt) : undefined,
      exitCode: inst.exitCode,
      error: inst.error,
      isolationMode: 'sandboxed-loopback',
      usesWebSocket: inst.usesWebSocket,
      requiresSecrets: inst.requiresSecrets,
      missingSecretHints: inst.missingSecretHints,
      logCount: inst.logs.length,
    };
  }

  getStatus(ownerUid: string, projectPath: string): PreviewBackendStatus {
    const key = makeInstanceKey(ownerUid, projectPath);
    const inst = this.instances.get(key);
    if (inst) inst.lastAccessAt = Date.now();
    return this.toStatus(inst, projectPath);
  }

  getRunningPort(ownerUid: string, projectPath: string): number | null {
    const key = makeInstanceKey(ownerUid, projectPath);
    const inst = this.instances.get(key);
    if (!inst || inst.state !== 'running') return null;
    inst.lastAccessAt = Date.now();
    return inst.port;
  }

  getLogs(ownerUid: string, projectPath: string, limit = 80): BackendLogEntry[] {
    const key = makeInstanceKey(ownerUid, projectPath);
    const inst = this.instances.get(key);
    if (!inst) return [];
    const safeLimit = Math.max(1, Math.min(MAX_LOG_LINES, Number(limit) || 80));
    return inst.logs.slice(-safeLimit);
  }

  private async stopByKey(key: string): Promise<void> {
    const inst = this.instances.get(key);
    if (!inst) return;
    const proc = inst.proc;
    inst.state = 'stopped';
    if (proc && proc.exitCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            proc.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve();
        }, 2500);
        timer.unref();
        proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          proc.kill('SIGTERM');
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
    inst.proc = null;
    try {
      fs.rmSync(inst.sandboxHome, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure
    }
  }

  async stop(ownerUid: string, projectPath: string): Promise<PreviewBackendStatus> {
    const key = makeInstanceKey(ownerUid, projectPath);
    await this.stopByKey(key);
    return this.toStatus(this.instances.get(key), projectPath);
  }

  async stopAllForOwner(ownerUid: string): Promise<void> {
    const prefix = `${ownerUid || 'local'}::`;
    const keys = Array.from(this.instances.keys()).filter((k) => k.startsWith(prefix));
    await Promise.all(keys.map((k) => this.stopByKey(k)));
  }

  async start(ownerUid: string, projectPath: string): Promise<PreviewBackendStatus> {
    this.ensureLifecycleHooks();
    const resolvedRoot = path.resolve(projectPath);
    const hostRoot = path.resolve(process.cwd());

    if (resolvedRoot === hostRoot) {
      return {
        state: 'blocked',
        projectPath: resolvedRoot,
        error: 'Por seguridad no se permite iniciar el directorio raíz del propio motor como backend de vista previa.',
        isolationMode: 'sandboxed-loopback',
        usesWebSocket: false,
        requiresSecrets: false,
        missingSecretHints: [],
        logCount: 0,
      };
    }

    const arch = detectProjectArchitecture(resolvedRoot);
    if (!arch.backendCandidate) {
      return {
        state: 'blocked',
        projectPath: resolvedRoot,
        error: 'El proyecto no contiene un punto de entrada de servidor Node.js/Express compatible.',
        isolationMode: 'sandboxed-loopback',
        usesWebSocket: false,
        requiresSecrets: false,
        missingSecretHints: [],
        logCount: 0,
      };
    }

    if (!arch.backendCandidate.safeToSpawn) {
      return {
        state: 'blocked',
        projectPath: resolvedRoot,
        entryFile: arch.backendCandidate.entryFile,
        error: arch.backendCandidate.reason || 'Backend bloqueado por política de aislamiento.',
        isolationMode: 'sandboxed-loopback',
        usesWebSocket: arch.backendCandidate.usesWebSocket,
        requiresSecrets: arch.backendCandidate.requiresSecrets,
        missingSecretHints: arch.backendCandidate.missingSecretHints,
        logCount: 0,
      };
    }

    const key = makeInstanceKey(ownerUid, resolvedRoot);
    const existing = this.instances.get(key);
    if (existing && existing.state === 'running' && (await checkTcpPortOpen(existing.port, 250))) {
      existing.lastAccessAt = Date.now();
      return this.toStatus(existing, resolvedRoot);
    }
    if (existing) {
      await this.stopByKey(key);
    }

    // Enforce one active backend per owner & global cap to protect 7.5 GiB RAM targets
    await this.stopAllForOwner(ownerUid);
    const activeEntries = Array.from(this.instances.entries()).filter(
      ([, i]) => i.state === 'running' || i.state === 'starting'
    );
    if (activeEntries.length >= MAX_CONCURRENT_BACKENDS) {
      activeEntries.sort((a, b) => a[1].lastAccessAt - b[1].lastAccessAt);
      const oldestKey = activeEntries[0][0];
      await this.stopByKey(oldestKey);
    }

    const entryAbs = path.resolve(resolvedRoot, arch.backendCandidate.entryFile);
    if (!entryAbs.startsWith(`${resolvedRoot}${path.sep}`) || !fs.existsSync(entryAbs)) {
      return {
        state: 'error',
        projectPath: resolvedRoot,
        entryFile: arch.backendCandidate.entryFile,
        error: 'El archivo de entrada del backend no existe dentro del proyecto.',
        isolationMode: 'sandboxed-loopback',
        usesWebSocket: arch.backendCandidate.usesWebSocket,
        requiresSecrets: arch.backendCandidate.requiresSecrets,
        missingSecretHints: arch.backendCandidate.missingSecretHints,
        logCount: 0,
      };
    }

    const compat = resolveCompatibleModuleRoot(resolvedRoot, entryAbs);
    const extraNodePath =
      compat.mode === 'shared-compatible' && compat.moduleRoot
        ? path.join(compat.moduleRoot, 'node_modules')
        : undefined;

    const port = await allocateEphemeralLoopbackPort();
    const sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-prev-be-'));
    fs.mkdirSync(path.join(sandboxHome, 'data'), { recursive: true });

    let command = process.execPath;
    let args = [entryAbs];
    if (arch.backendCandidate.runtime === 'tsx') {
      const projTsx = path.join(resolvedRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
      const hostTsx = path.join(hostRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
      const tsxCli = fs.existsSync(projTsx)
        ? projTsx
        : extraNodePath && fs.existsSync(hostTsx)
          ? hostTsx
          : '';
      if (!tsxCli) {
        fs.rmSync(sandboxHome, { recursive: true, force: true });
        return {
          state: 'blocked',
          projectPath: resolvedRoot,
          entryFile: arch.backendCandidate.entryFile,
          error: 'El proyecto TypeScript requiere `tsx` compatible para ejecutarse en el backend aislado.',
          isolationMode: 'sandboxed-loopback',
          usesWebSocket: arch.backendCandidate.usesWebSocket,
          requiresSecrets: arch.backendCandidate.requiresSecrets,
          missingSecretHints: arch.backendCandidate.missingSecretHints,
          logCount: 0,
        };
      }
      command = process.execPath;
      args = [tsxCli, entryAbs];
    }

    const inst: ManagedBackendInstance = {
      key,
      ownerUid,
      projectPath: resolvedRoot,
      projectHash: hashPayload(resolvedRoot),
      entryFile: arch.backendCandidate.entryFile,
      runtime: arch.backendCandidate.runtime,
      port,
      proc: null,
      sandboxHome,
      state: 'starting',
      startedAt: Date.now(),
      lastAccessAt: Date.now(),
      exitCode: null,
      usesWebSocket: arch.backendCandidate.usesWebSocket,
      requiresSecrets: arch.backendCandidate.requiresSecrets,
      missingSecretHints: arch.backendCandidate.missingSecretHints,
      logs: [],
    };
    this.instances.set(key, inst);
    this.pushLog(
      inst,
      'system',
      `Iniciando backend aislado (${arch.backendCandidate.entryFile}) en 127.0.0.1:${port}`
    );

    const safeEnv = buildSafeBackendEnv(port, sandboxHome, extraNodePath);
    const proc = spawn(command, args, {
      cwd: resolvedRoot,
      env: safeEnv,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
    });
    inst.proc = proc;

    proc.stdout?.on('data', (buf: Buffer) => this.pushLog(inst, 'stdout', buf.toString('utf-8')));
    proc.stderr?.on('data', (buf: Buffer) => this.pushLog(inst, 'stderr', buf.toString('utf-8')));

    let earlyExit = false;
    proc.once('exit', (code) => {
      earlyExit = true;
      inst.exitCode = code;
      if (inst.state === 'starting' || inst.state === 'running') {
        inst.state = code === 0 ? 'stopped' : 'error';
        if (code !== 0) {
          const lastErr = inst.logs
            .filter((l) => l.stream === 'stderr')
            .slice(-3)
            .map((l) => l.text)
            .join(' | ');
          inst.error = lastErr || `El backend terminó con código ${code}.`;
        }
      }
      inst.proc = null;
    });
    proc.once('error', (err) => {
      earlyExit = true;
      inst.state = 'error';
      inst.error = sanitizeLogLine(err.message);
      inst.proc = null;
    });

    // Wait for real TCP readiness on 127.0.0.1:<port>
    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    while (Date.now() < deadline && !earlyExit) {
      if (await checkTcpPortOpen(port, 250)) {
        inst.state = 'running';
        this.pushLog(inst, 'system', `Backend listo y escuchando en 127.0.0.1:${port}`);
        return this.toStatus(inst, resolvedRoot);
      }
      await new Promise((r) => setTimeout(r, 180));
    }

    if (inst.state === 'starting') {
      inst.state = 'error';
      const lastErr = inst.logs
        .filter((l) => l.stream === 'stderr' || l.stream === 'stdout')
        .slice(-3)
        .map((l) => l.text)
        .join(' | ');
      inst.error =
        lastErr ||
        `Tiempo de espera agotado (${Math.round(STARTUP_TIMEOUT_MS / 1000)}s) esperando al backend en puerto ${port}.`;
      await this.stopByKey(key);
      inst.state = 'error';
    }
    return this.toStatus(inst, resolvedRoot);
  }

  async restart(ownerUid: string, projectPath: string): Promise<PreviewBackendStatus> {
    await this.stop(ownerUid, projectPath);
    return this.start(ownerUid, projectPath);
  }
}

export const previewBackendRunner = new PreviewBackendRunner();
