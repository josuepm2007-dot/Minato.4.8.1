import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';
import type {
  ComputerUseLinuxWorkerStatus,
  ComputerUseWorkerStage,
} from './types.ts';

const execFileAsync = promisify(execFile);

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Real stdio JSON-RPC 2.0 MCP worker adapter for `computer-use-linux`.
 *
 * Readiness lifecycle (strictly honest, zero simulation):
 *  - NOT_DETECTED: binary not found on PATH or MINATO_COMPUTER_USE_LINUX_BIN.
 *  - DETECTED:     binary exists on disk / PATH.
 *  - AVAILABLE:    binary responds to `--version` (and optional `doctor` JSON).
 *  - CONNECTED:    stdio child process spawned and MCP `initialize` handshake succeeded.
 *  - EXECUTABLE:   MCP `tools/list` succeeded with >= 1 discovered tool.
 *  - VERIFIED:     at least one real MCP `tools/call` roundtrip completed without error.
 */
export class ComputerUseLinuxWorker {
  private readonly explicitBinaryPath?: string;
  private readonly explicitArgs: string[];
  private child?: ChildProcessWithoutNullStreams;
  private rl?: readline.Interface;
  private pending = new Map<number, PendingRpc>();
  private nextId = 1;
  private stage: ComputerUseWorkerStage = 'NOT_DETECTED';
  private binaryPath?: string;
  private version?: string;
  private doctorSummary?: Record<string, unknown>;
  private discoveredTools: Array<{ name: string; description?: string; inputSchema?: unknown }> = [];
  private lastVerifiedAt?: string;
  private lastError?: string;
  private connectedAt?: string;
  private stderrTail: string[] = [];

  constructor(options?: { binaryPath?: string; args?: string[] }) {
    this.explicitBinaryPath = options?.binaryPath?.trim() || undefined;
    this.explicitArgs = Array.isArray(options?.args) ? options!.args! : [];
  }

  private async resolveBinary(): Promise<{ found: boolean; path?: string }> {
    const candidate = this.explicitBinaryPath || process.env.MINATO_COMPUTER_USE_LINUX_BIN?.trim();
    if (candidate) {
      // Allow absolute path or command name resolved via which
      if (candidate.includes('/')) {
        try {
          const fs = await import('node:fs');
          if (fs.existsSync(candidate)) {
            return { found: true, path: candidate };
          }
          return { found: false };
        } catch {
          return { found: false };
        }
      }
      try {
        const { stdout } = await execFileAsync('which', [candidate], { timeout: 2500 });
        const found = stdout.trim().split('\n')[0]?.trim();
        return found ? { found: true, path: found } : { found: false };
      } catch {
        return { found: false };
      }
    }

    try {
      const { stdout } = await execFileAsync('which', ['computer-use-linux'], { timeout: 2500 });
      const found = stdout.trim().split('\n')[0]?.trim();
      return found ? { found: true, path: found } : { found: false };
    } catch {
      return { found: false };
    }
  }

  private isRealBinaryName(binPath?: string): boolean {
    if (!binPath) return false;
    const base = path.basename(binPath).toLowerCase();
    return base === 'computer-use-linux' || base === 'computer-use-linux.exe';
  }

  getStatus(): ComputerUseLinuxWorkerStatus {
    const isRealBin = this.isRealBinaryName(this.binaryPath);
    const protocolTestOnly = Boolean(this.binaryPath && !isRealBin);
    return {
      stage: this.stage,
      detected: this.stage !== 'NOT_DETECTED',
      available:
        this.stage === 'AVAILABLE' ||
        this.stage === 'CONNECTED' ||
        this.stage === 'EXECUTABLE' ||
        this.stage === 'VERIFIED',
      connected:
        Boolean(this.child && !this.child.killed && this.child.exitCode === null) &&
        (this.stage === 'CONNECTED' || this.stage === 'EXECUTABLE' || this.stage === 'VERIFIED'),
      executable: this.stage === 'EXECUTABLE' || this.stage === 'VERIFIED',
      verified: this.stage === 'VERIFIED',
      isRealBinaryVerified: this.stage === 'VERIFIED' && isRealBin,
      protocolTestOnly,
      binaryPath: this.binaryPath,
      version: this.version,
      toolsCount: this.discoveredTools.length,
      tools: this.discoveredTools.map((t) => ({ name: t.name, description: t.description })),
      doctorSummary: this.doctorSummary,
      connectedAt: this.connectedAt,
      lastVerifiedAt: this.lastVerifiedAt,
      lastError: this.lastError,
      checkedAt: new Date().toISOString(),
    };
  }

  /**
   * Ensures an active MCP stdio connection with one bounded reconnect attempt if the child exited.
   */
  async ensureConnected(options?: { timeoutMs?: number; mcpArgs?: string[] }): Promise<ComputerUseLinuxWorkerStatus> {
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.getStatus();
    }
    return this.connect(options);
  }

  /**
   * Probes binary existence, `--version`, and optional `doctor --json` without launching GUI actions.
   */
  async probe(): Promise<ComputerUseLinuxWorkerStatus> {
    this.lastError = undefined;
    const resolved = await this.resolveBinary();
    if (!resolved.found || !resolved.path) {
      if (!this.child || this.child.killed || this.child.exitCode !== null) {
        this.stage = 'NOT_DETECTED';
        this.binaryPath = undefined;
        this.version = undefined;
        this.doctorSummary = undefined;
        this.discoveredTools = [];
      }
      return this.getStatus();
    }

    this.binaryPath = resolved.path;
    if (this.stage === 'NOT_DETECTED') {
      this.stage = 'DETECTED';
    }

    // If we already have an active MCP session, preserve CONNECTED/EXECUTABLE/VERIFIED
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.getStatus();
    }

    try {
      const { stdout } = await execFileAsync(resolved.path, [...this.explicitArgs, '--version'], {
        timeout: 3000,
      });
      this.version = stdout.trim().slice(0, 120) || 'unknown';
      this.stage = 'AVAILABLE';
    } catch (err) {
      this.lastError = `Binary detected at ${resolved.path} but --version failed: ${err instanceof Error ? err.message : String(err)}`;
      this.stage = 'DETECTED';
      return this.getStatus();
    }

    try {
      const { stdout } = await execFileAsync(resolved.path, [...this.explicitArgs, 'doctor', '--json'], {
        timeout: 4000,
      });
      const parsed = JSON.parse(stdout) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') {
        this.doctorSummary = parsed;
      }
    } catch {
      // Optional diagnostic subcommand; do not downgrade AVAILABLE status
    }

    return this.getStatus();
  }

  /**
   * Spawns the stdio MCP worker (`shell: false`), performs JSON-RPC 2.0 `initialize`,
   * sends `notifications/initialized`, and calls `tools/list`.
   */
  async connect(options?: { timeoutMs?: number; mcpArgs?: string[] }): Promise<ComputerUseLinuxWorkerStatus> {
    const timeoutMs = Math.max(1000, Math.min(30_000, options?.timeoutMs ?? 8000));
    const current = await this.probe();
    if (!current.detected || !current.binaryPath) {
      this.lastError = 'No se encontró el binario computer-use-linux en PATH ni en MINATO_COMPUTER_USE_LINUX_BIN.';
      return this.getStatus();
    }

    if (this.child && !this.child.killed && this.child.exitCode === null && current.connected) {
      return this.getStatus();
    }

    this.disconnect();
    this.stderrTail = [];
    const args = [...this.explicitArgs, ...(options?.mcpArgs ?? ['mcp'])];

    try {
      const proc = spawn(current.binaryPath, args, {
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.child = proc;

      proc.stderr.on('data', (chunk: Buffer) => {
        const line = chunk.toString('utf-8').trim();
        if (line) {
          this.stderrTail.push(line.slice(0, 300));
          if (this.stderrTail.length > 20) this.stderrTail.shift();
        }
      });

      proc.on('exit', (code, signal) => {
        const reason = `computer-use-linux exited (code=${code}, signal=${signal})${this.stderrTail.length ? `: ${this.stderrTail.slice(-1)[0]}` : ''}`;
        this.rejectAllPending(new Error(reason));
        this.child = undefined;
        this.rl?.close();
        this.rl = undefined;
        if (this.stage === 'CONNECTED' || this.stage === 'EXECUTABLE' || this.stage === 'VERIFIED') {
          this.stage = this.version ? 'AVAILABLE' : 'DETECTED';
        }
      });

      proc.on('error', (err) => {
        this.lastError = err.message;
        this.rejectAllPending(err);
      });

      this.rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
      this.rl.on('line', (line) => this.handleLine(line));

      await this.sendRequest(
        'initialize',
        {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'minato-ai-studio', version: '4.8.0' },
        },
        timeoutMs
      );
      this.sendNotification('notifications/initialized', {});
      this.connectedAt = new Date().toISOString();
      this.stage = 'CONNECTED';
      this.lastError = undefined;

      const listRes = (await this.sendRequest('tools/list', {}, timeoutMs)) as {
        tools?: Array<{ name?: string; description?: string; inputSchema?: unknown }>;
      };
      this.discoveredTools = Array.isArray(listRes?.tools)
        ? listRes.tools
            .filter((t): t is { name: string; description?: string; inputSchema?: unknown } =>
              Boolean(t && typeof t.name === 'string' && t.name.trim())
            )
            .map((t) => ({ name: t.name.trim(), description: t.description, inputSchema: t.inputSchema }))
        : [];
      if (this.discoveredTools.length > 0) {
        this.stage = 'EXECUTABLE';
      }
      return this.getStatus();
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.disconnect();
      return this.getStatus();
    }
  }

  /**
   * Executes a real MCP `tools/call` roundtrip on the connected stdio worker.
   * Only transitions to `VERIFIED` when a real tool call succeeds.
   */
  async callTool(
    toolName: string,
    args: Record<string, unknown> = {},
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<{ ok: boolean; isError?: boolean; content: unknown; raw?: unknown; error?: string; durationMs: number }> {
    const t0 = Date.now();
    if (!this.child || this.child.killed || this.child.exitCode !== null) {
      return {
        ok: false,
        content: null,
        error: 'Worker computer-use-linux no está conectado.',
        durationMs: Date.now() - t0,
      };
    }
    const timeoutMs = Math.max(1000, Math.min(60_000, options?.timeoutMs ?? 15_000));
    try {
      const result = (await this.sendRequest(
        'tools/call',
        { name: toolName, arguments: args },
        timeoutMs,
        options?.signal
      )) as { isError?: boolean; content?: unknown };
      const isError = Boolean(result?.isError);
      if (!isError) {
        this.stage = 'VERIFIED';
        this.lastVerifiedAt = new Date().toISOString();
      }
      return {
        ok: !isError,
        isError,
        content: result?.content ?? result,
        raw: result,
        error: isError ? 'El worker reportó isError=true.' : undefined,
        durationMs: Date.now() - t0,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      return {
        ok: false,
        content: null,
        error: msg,
        durationMs: Date.now() - t0,
      };
    }
  }

  disconnect(): void {
    this.rejectAllPending(new Error('Worker disconnected.'));
    if (this.rl) {
      this.rl.close();
      this.rl = undefined;
    }
    if (this.child) {
      try {
        this.child.stdin.end();
      } catch {
        // Ignore
      }
      try {
        if (!this.child.killed) this.child.kill('SIGTERM');
      } catch {
        // Ignore
      }
      this.child = undefined;
    }
    if (this.stage === 'CONNECTED' || this.stage === 'EXECUTABLE' || this.stage === 'VERIFIED') {
      this.stage = this.version ? 'AVAILABLE' : this.binaryPath ? 'DETECTED' : 'NOT_DETECTED';
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: JsonRpcResponse;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcResponse;
    } catch {
      return;
    }
    if (parsed.id === undefined || parsed.id === null) return;
    const numericId = Number(parsed.id);
    const pending = this.pending.get(numericId);
    if (!pending) return;
    this.pending.delete(numericId);
    clearTimeout(pending.timer);
    if (parsed.error) {
      pending.reject(new Error(parsed.error.message || `JSON-RPC error ${parsed.error.code ?? 'unknown'}`));
    } else {
      pending.resolve(parsed.result);
    }
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    if (!this.child || this.child.killed) return;
    const msg = JSON.stringify({ jsonrpc: '2.0', method, params });
    this.child.stdin.write(`${msg}\n`);
  }

  private sendRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<unknown> {
    if (!this.child || this.child.killed || this.child.exitCode !== null) {
      return Promise.reject(new Error('computer-use-linux stdio pipe is not open.'));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error('Operación cancelada.'));
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });

    return new Promise((resolve, reject) => {
      const cleanupAbort = () => {
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        reject(new Error('Operación cancelada por AbortSignal.'));
      };
      const timer = setTimeout(() => {
        cleanupAbort();
        this.pending.delete(id);
        reject(new Error(`Timeout (${timeoutMs}ms) esperando respuesta JSON-RPC de "${method}".`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, {
        resolve: (val) => {
          cleanupAbort();
          resolve(val);
        },
        reject: (err) => {
          cleanupAbort();
          reject(err);
        },
        timer,
      });

      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        this.child!.stdin.write(`${payload}\n`);
      } catch (err) {
        cleanupAbort();
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
}
