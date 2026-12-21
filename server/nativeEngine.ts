import crypto from 'node:crypto';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';
import { z } from 'zod';
import { redactSecrets, sanitizeForExport } from './cryptoVault.ts';
import {
  getStructuredDiagnosisView,
  type ExecutionEntryLike,
} from '../shared/executionDiagnostics.ts';

const execFileAsync = promisify(execFile);

export const NATIVE_ENGINE_CONTRACT_VERSION = '1.0.0';
export const NATIVE_ENGINE_EXPECTED_VERSION = '4.8.0';

export type NativeEngineState =
  | 'not_built'
  | 'unavailable'
  | 'available'
  | 'ready'
  | 'degraded';

export type NativeEngineBackend = 'rust_native' | 'typescript_fallback' | 'node_openssl';

export type NativeOperation =
  | 'ping'
  | 'status'
  | 'version'
  | 'batch_hash_and_inspect_files'
  | 'diagnose_and_sort_timeline'
  | 'history_deep_search'
  | 'history_export_md'
  | 'history_export_json'
  | 'redact_and_validate'
  | 'json_structural_diff';

export interface NativeOperationTelemetry {
  rustCalls: number;
  tsFallbackCalls: number;
  failures: number;
  totalDurationMs: number;
  lastDurationMs: number;
  lastBackend: NativeEngineBackend;
}

export interface NativeEngineStatusSnapshot {
  state: NativeEngineState;
  rustBinaryFound: boolean;
  binaryPath: string | null;
  version: string | null;
  contractVersion: string;
  compatible: boolean;
  maxWorkers: number;
  circuitOpen: boolean;
  circuitOpenUntil: string | null;
  activeComponents: string[];
  telemetry: {
    rustCalls: number;
    tsFallbackCalls: number;
    failures: number;
    avgDurationMs: number;
    lastDurationMs: number;
    lastBackend: NativeEngineBackend | null;
    lastError: string | null;
    lastCheckedAt: string | null;
    byOperation: Record<string, NativeOperationTelemetry>;
  };
  notes: string;
}

export interface FileInspectionResult {
  path: string;
  exists: boolean;
  sizeBytes: number;
  sha256: string | null;
  modifiedMs: number | null;
  error: string | null;
}

export interface JsonDiffChange {
  path: string;
  kind: 'added' | 'removed' | 'changed';
  before: unknown;
  after: unknown;
}

export interface JsonDiffResult {
  equal: boolean;
  changeCount: number;
  changes: JsonDiffChange[];
  backend: NativeEngineBackend;
  durationMs: number;
}

export interface BatchHashResult {
  files: FileInspectionResult[];
  workersUsed: number;
  backend: NativeEngineBackend;
  durationMs: number;
}

const ipcResponseSchema = z.object({
  id: z.union([z.number(), z.string(), z.null()]).optional(),
  ok: z.boolean(),
  contractVersion: z.string().optional(),
  result: z.unknown().optional(),
  error: z
    .object({
      code: z.string().optional(),
      message: z.string().optional(),
      retryable: z.boolean().optional(),
    })
    .optional(),
  durationMs: z.number().optional(),
});

const statusResultSchema = z.object({
  engine: z.string().optional(),
  version: z.string(),
  contractVersion: z.string(),
  workers: z.number().optional(),
  unsafeCode: z.boolean().optional(),
  externalCrates: z.number().optional(),
  capabilities: z.array(z.string()).optional(),
});

const batchHashResultSchema = z.object({
  files: z.array(
    z.object({
      path: z.string(),
      exists: z.boolean(),
      sizeBytes: z.number(),
      sha256: z.string().nullable(),
      modifiedMs: z.number().nullable(),
      error: z.string().nullable(),
    })
  ),
  workersUsed: z.number(),
});

const jsonDiffResultSchema = z.object({
  equal: z.boolean(),
  changeCount: z.number(),
  changes: z.array(
    z.object({
      path: z.string(),
      kind: z.enum(['added', 'removed', 'changed']),
      before: z.unknown(),
      after: z.unknown(),
    })
  ),
});

interface PendingRequest {
  resolve: (value: z.infer<typeof ipcResponseSchema>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

export function resolveAdaptiveMaxWorkers(requested?: number): number {
  const envRaw = process.env.MINATO_NATIVE_MAX_THREADS?.trim();
  const envParsed = envRaw ? Number.parseInt(envRaw, 10) : NaN;
  const envCap = Number.isFinite(envParsed) && envParsed >= 1 ? envParsed : undefined;
  const cores = Math.max(1, os.cpus()?.length || 2);
  // Conservative default for modest laptops (e.g., i3-1215U / 7.5 GiB RAM)
  const adaptiveDefault = Math.max(1, Math.min(2, Math.floor(cores / 2) || 1));
  const chosen = requested ?? envCap ?? adaptiveDefault;
  return Math.max(1, Math.min(8, Math.min(cores, Math.round(chosen))));
}

function confineInsideRoot(rootDir: string, relPath: string): string | null {
  if (!relPath || relPath.includes('\0')) return null;
  if (path.isAbsolute(relPath)) return null;
  const resolvedRoot = path.resolve(rootDir);
  const candidate = path.resolve(resolvedRoot, relPath);
  if (candidate === resolvedRoot || candidate.startsWith(resolvedRoot + path.sep)) {
    return candidate;
  }
  return null;
}

function computeJsonDiffFallback(
  currentPath: string,
  before: unknown,
  after: unknown,
  changes: JsonDiffChange[],
  depth = 0
): void {
  if (depth > 32 || changes.length >= 1000) return;
  if (Object.is(before, after)) return;

  const isPlainObj = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);

  if (isPlainObj(before) && isPlainObj(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const key of keys) {
      if (changes.length >= 1000) break;
      const childPath = currentPath ? `${currentPath}.${key}` : key;
      const hasBefore = Object.prototype.hasOwnProperty.call(before, key);
      const hasAfter = Object.prototype.hasOwnProperty.call(after, key);
      if (hasBefore && !hasAfter) {
        changes.push({ path: childPath, kind: 'removed', before: before[key], after: null });
      } else if (!hasBefore && hasAfter) {
        changes.push({ path: childPath, kind: 'added', before: null, after: after[key] });
      } else {
        computeJsonDiffFallback(childPath, before[key], after[key], changes, depth + 1);
      }
    }
    return;
  }

  if (Array.isArray(before) && Array.isArray(after)) {
    if (
      before.length === after.length &&
      JSON.stringify(before) === JSON.stringify(after)
    ) {
      return;
    }
  }

  changes.push({
    path: currentPath || '$',
    kind: 'changed',
    before,
    after,
  });
}

async function hashFileStreamingNode(absPath: string): Promise<{
  sizeBytes: number;
  sha256: string;
  modifiedMs: number;
}> {
  const stat = await fs.promises.stat(absPath);
  if (!stat.isFile()) {
    throw new Error('Target path is not a regular file.');
  }
  const sha256 = await new Promise<string>((resolve, reject) => {
    const hasher = crypto.createHash('sha256');
    const stream = fs.createReadStream(absPath, { highWaterMark: 64 * 1024 });
    stream.on('data', (chunk) => hasher.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hasher.digest('hex')));
  });
  return {
    sizeBytes: stat.size,
    sha256,
    modifiedMs: Math.round(stat.mtimeMs),
  };
}

export interface MinatoNativeEngineOptions {
  binaryPath?: string;
  binaryArgs?: string[];
  defaultTimeoutMs?: number;
  circuitBreakerThreshold?: number;
  circuitBreakerCooldownMs?: number;
  maxWorkers?: number;
}

export class MinatoNativeEngine {
  private readonly explicitBinaryPath?: string;
  private readonly explicitArgs: string[];
  private readonly defaultTimeoutMs: number;
  private readonly circuitBreakerThreshold: number;
  private readonly circuitBreakerCooldownMs: number;
  private readonly maxWorkers: number;

  private state: NativeEngineState = 'not_built';
  private binaryPath: string | null = null;
  private version: string | null = null;
  private contractVersion: string = NATIVE_ENGINE_CONTRACT_VERSION;
  private compatible = false;
  private capabilities: string[] = [];

  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private pending = new Map<number, PendingRequest>();
  private nextId = 1;

  private consecutiveFailures = 0;
  private circuitOpenUntilMs = 0;

  private rustCalls = 0;
  private tsFallbackCalls = 0;
  private failures = 0;
  private totalDurationMs = 0;
  private lastDurationMs = 0;
  private lastBackend: NativeEngineBackend | null = null;
  private lastError: string | null = null;
  private lastCheckedAt: string | null = null;
  private byOperation = new Map<string, NativeOperationTelemetry>();

  constructor(options: MinatoNativeEngineOptions = {}) {
    this.explicitBinaryPath = options.binaryPath?.trim() || undefined;
    this.explicitArgs = Array.isArray(options.binaryArgs) ? options.binaryArgs : [];
    this.defaultTimeoutMs = Math.max(500, options.defaultTimeoutMs ?? 5000);
    this.circuitBreakerThreshold = Math.max(1, options.circuitBreakerThreshold ?? 3);
    this.circuitBreakerCooldownMs = Math.max(1000, options.circuitBreakerCooldownMs ?? 30_000);
    this.maxWorkers = resolveAdaptiveMaxWorkers(options.maxWorkers);
  }

  private async resolveBinaryPath(): Promise<string | null> {
    const candidates: string[] = [];
    if (this.explicitBinaryPath) {
      candidates.push(this.explicitBinaryPath);
    } else if (process.env.MINATO_NATIVE_BIN?.trim()) {
      candidates.push(process.env.MINATO_NATIVE_BIN.trim());
    } else {
      const cwd = process.cwd();
      candidates.push(
        path.join(cwd, 'native', 'target', 'release', 'minato-native-engine'),
        path.join(cwd, 'native', 'target', 'debug', 'minato-native-engine')
      );
    }

    for (const cand of candidates) {
      if (cand.includes(path.sep) || cand.includes('/')) {
        try {
          if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
            return cand;
          }
        } catch {
          // ignore
        }
      } else {
        try {
          const { stdout } = await execFileAsync('which', [cand], { timeout: 2000 });
          const found = stdout.trim().split('\n')[0]?.trim();
          if (found) return found;
        } catch {
          // ignore
        }
      }
    }

    if (!this.explicitBinaryPath && !process.env.MINATO_NATIVE_BIN?.trim()) {
      try {
        const { stdout } = await execFileAsync('which', ['minato-native-engine'], {
          timeout: 2000,
        });
        const found = stdout.trim().split('\n')[0]?.trim();
        if (found) return found;
      } catch {
        // not on PATH
      }
    }

    return null;
  }

  private isCircuitOpen(): boolean {
    if (this.circuitOpenUntilMs <= 0) return false;
    if (Date.now() >= this.circuitOpenUntilMs) {
      this.circuitOpenUntilMs = 0;
      this.consecutiveFailures = 0;
      return false;
    }
    return true;
  }

  recordExternalTelemetry(
    op: NativeOperation,
    backend: NativeEngineBackend,
    durationMs: number,
    failed = false
  ): void {
    const safeMs = Math.max(0, Number.isFinite(durationMs) ? durationMs : 0);
    if (backend === 'rust_native') {
      this.rustCalls += 1;
    } else {
      this.tsFallbackCalls += 1;
    }
    if (failed) {
      this.failures += 1;
    }
    this.totalDurationMs += safeMs;
    this.lastDurationMs = safeMs;
    this.lastBackend = backend;

    const current = this.byOperation.get(op) || {
      rustCalls: 0,
      tsFallbackCalls: 0,
      failures: 0,
      totalDurationMs: 0,
      lastDurationMs: 0,
      lastBackend: backend,
    };
    if (backend === 'rust_native') current.rustCalls += 1;
    else current.tsFallbackCalls += 1;
    if (failed) current.failures += 1;
    current.totalDurationMs += safeMs;
    current.lastDurationMs = safeMs;
    current.lastBackend = backend;
    this.byOperation.set(op, current);
  }

  /**
   * Adaptive routing policy based on real baseline benchmarks:
   * - Single SHA-256 buffers stay on Node/OpenSSL (`node:crypto`) because IPC would add overhead.
   * - Batch file hashing (>= 4 files), large history exports (>= 150 items), deep search (>= 200 items),
   *   and large JSON diffs route to Rust when `ready` and circuit breaker is closed.
   */
  shouldUseNativeEngine(
    op: NativeOperation,
    hint?: { itemCount?: number; byteSize?: number }
  ): boolean {
    if (this.state !== 'ready' || !this.compatible || this.isCircuitOpen()) {
      return false;
    }
    const count = hint?.itemCount ?? 0;
    const bytes = hint?.byteSize ?? 0;
    switch (op) {
      case 'ping':
      case 'status':
      case 'version':
        return true;
      case 'batch_hash_and_inspect_files':
        return count >= 4 || bytes >= 512 * 1024;
      case 'history_export_md':
      case 'history_export_json':
        return count >= 150;
      case 'history_deep_search':
        return count >= 200;
      case 'redact_and_validate':
        return bytes >= 16 * 1024;
      case 'json_structural_diff':
        return bytes >= 8 * 1024 || count >= 50;
      case 'diagnose_and_sort_timeline':
        return count >= 10;
      default:
        return false;
    }
  }

  private ensureWorker(): ChildProcessWithoutNullStreams {
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child;
    }
    if (!this.binaryPath) {
      throw new Error('Rust native engine binary not resolved.');
    }

    const child = spawn(this.binaryPath, this.explicitArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        MINATO_NATIVE_MAX_THREADS: String(this.maxWorkers),
      },
    });
    this.child = child;

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl = rl;

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(trimmed);
      } catch {
        this.lastError = 'Invalid JSON received from native engine stdout.';
        return;
      }
      const checked = ipcResponseSchema.safeParse(parsedJson);
      if (!checked.success) {
        this.lastError = 'Native engine response failed contract validation.';
        return;
      }
      const idNum = typeof checked.data.id === 'number' ? checked.data.id : NaN;
      const pending = this.pending.get(idNum);
      if (!pending) return;
      this.pending.delete(idNum);
      clearTimeout(pending.timer);
      pending.cleanupAbort?.();
      pending.resolve(checked.data);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const msg = redactSecrets(chunk.toString('utf8').trim()).slice(0, 300);
      if (msg) this.lastError = msg;
    });

    const handleTermination = (reason: string) => {
      if (this.child === child) {
        this.child = null;
        this.rl?.close();
        this.rl = null;
      }
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.cleanupAbort?.();
        p.reject(new Error(reason));
      }
      this.pending.clear();
    };

    child.on('error', (err) => {
      this.lastError = redactSecrets(err.message).slice(0, 300);
      handleTermination(`Native worker error: ${this.lastError}`);
    });
    child.on('exit', (code, signal) => {
      handleTermination(`Native worker exited (code=${code}, signal=${signal})`);
    });

    return child;
  }

  private async invokeRpc(
    op: NativeOperation,
    payload: Record<string, unknown>,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<unknown> {
    if (this.isCircuitOpen()) {
      throw new Error('Native engine circuit breaker is open.');
    }
    if (options?.signal?.aborted) {
      throw new Error('Operation cancelled by caller.');
    }

    const child = this.ensureWorker();
    const id = this.nextId++;
    const timeoutMs = Math.max(100, options?.timeoutMs ?? this.defaultTimeoutMs);
    const frame = JSON.stringify({ id, op, payload }) + '\n';

    try {
      const response = await new Promise<z.infer<typeof ipcResponseSchema>>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          cleanupAbort();
          reject(new Error(`Native engine timeout after ${timeoutMs}ms on op=${op}.`));
        }, timeoutMs);

        const onAbort = () => {
          this.pending.delete(id);
          clearTimeout(timer);
          cleanupAbort();
          reject(new Error(`Native engine operation cancelled: ${op}.`));
        };
        const cleanupAbort = () => {
          options?.signal?.removeEventListener('abort', onAbort);
        };
        if (options?.signal) {
          options.signal.addEventListener('abort', onAbort, { once: true });
        }

        this.pending.set(id, { resolve, reject, timer, cleanupAbort });
        child.stdin.write(frame, 'utf8', (err) => {
          if (err) {
            this.pending.delete(id);
            clearTimeout(timer);
            cleanupAbort();
            reject(err);
          }
        });
      });

      if (
        response.contractVersion &&
        response.contractVersion !== NATIVE_ENGINE_CONTRACT_VERSION
      ) {
        this.compatible = false;
        this.state = 'degraded';
        throw new Error(
          `Incompatible native contract version: got ${response.contractVersion}, expected ${NATIVE_ENGINE_CONTRACT_VERSION}.`
        );
      }

      if (!response.ok) {
        const msg = redactSecrets(response.error?.message || `Native op '${op}' failed.`);
        throw new Error(msg);
      }

      this.consecutiveFailures = 0;
      return response.result;
    } catch (err) {
      const message = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
      this.lastError = message;
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= this.circuitBreakerThreshold) {
        this.circuitOpenUntilMs = Date.now() + this.circuitBreakerCooldownMs;
        this.state = 'degraded';
      }
      throw new Error(message);
    }
  }

  /**
   * Probes binary presence, contract compatibility, and readiness honestly.
   * Never reports `ready` unless a real IPC `status` handshake succeeds.
   */
  async probe(): Promise<NativeEngineStatusSnapshot> {
    this.lastCheckedAt = new Date().toISOString();
    const found = await this.resolveBinaryPath();
    if (!found) {
      this.binaryPath = null;
      this.version = null;
      this.compatible = false;
      this.capabilities = [];
      this.state = 'not_built';
      this.lastError =
        'Binario Rust minato-native-engine no encontrado (compila con cd native && cargo build --release).';
      return this.getStatus();
    }

    this.binaryPath = found;
    this.state = 'available';

    try {
      const started = performance.now();
      const raw = await this.invokeRpc('status', {}, { timeoutMs: 2500 });
      const parsed = statusResultSchema.safeParse(raw);
      if (!parsed.success) {
        this.compatible = false;
        this.state = 'degraded';
        this.lastError = 'Native engine status payload failed schema validation.';
        this.recordExternalTelemetry('status', 'rust_native', performance.now() - started, true);
        return this.getStatus();
      }
      this.version = parsed.data.version;
      this.contractVersion = parsed.data.contractVersion;
      this.capabilities = parsed.data.capabilities || [];
      this.compatible = parsed.data.contractVersion === NATIVE_ENGINE_CONTRACT_VERSION;
      this.state = this.compatible ? 'ready' : 'degraded';
      this.lastError = this.compatible
        ? null
        : `Versión de contrato incompatible: ${parsed.data.contractVersion}`;
      this.recordExternalTelemetry('status', 'rust_native', performance.now() - started, !this.compatible);
      return this.getStatus();
    } catch (err) {
      this.compatible = false;
      if (this.state !== 'degraded') {
        this.state = 'unavailable';
      }
      this.lastError = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
      return this.getStatus();
    }
  }

  async batchHashAndInspectFiles(params: {
    root: string;
    paths: string[];
    maxWorkers?: number;
    signal?: AbortSignal;
  }): Promise<BatchHashResult> {
    const started = performance.now();
    const cleanRoot = path.resolve(params.root);
    const workers = resolveAdaptiveMaxWorkers(params.maxWorkers ?? this.maxWorkers);

    // Pre-validate every path in TS so traversal never crosses the IPC boundary
    const safeInputs: string[] = [];
    const preRejected = new Map<string, FileInspectionResult>();
    for (const rel of params.paths) {
      if (!confineInsideRoot(cleanRoot, rel)) {
        preRejected.set(rel, {
          path: rel,
          exists: false,
          sizeBytes: 0,
          sha256: null,
          modifiedMs: null,
          error: 'Path traversal blocked.',
        });
      } else {
        safeInputs.push(rel);
      }
    }

    if (
      safeInputs.length > 0 &&
      this.shouldUseNativeEngine('batch_hash_and_inspect_files', {
        itemCount: safeInputs.length,
      })
    ) {
      try {
        const raw = await this.invokeRpc(
          'batch_hash_and_inspect_files',
          { root: cleanRoot, paths: safeInputs, maxWorkers: workers },
          { signal: params.signal }
        );
        const parsed = batchHashResultSchema.safeParse(raw);
        if (parsed.success) {
          const byPath = new Map(parsed.data.files.map((f) => [f.path, f]));
          const files = params.paths.map(
            (p) =>
              preRejected.get(p) ||
              byPath.get(p) || {
                path: p,
                exists: false,
                sizeBytes: 0,
                sha256: null,
                modifiedMs: null,
                error: 'Missing native result.',
              }
          );
          const durationMs = performance.now() - started;
          this.recordExternalTelemetry('batch_hash_and_inspect_files', 'rust_native', durationMs);
          return {
            files,
            workersUsed: parsed.data.workersUsed,
            backend: 'rust_native',
            durationMs,
          };
        }
      } catch {
        // Automatic fallback to TypeScript / Node OpenSSL below
      }
    }

    // TypeScript + Node OpenSSL streaming fallback (bounded concurrency)
    const results: FileInspectionResult[] = new Array(params.paths.length);
    const pendingIdx: number[] = [];
    params.paths.forEach((p, idx) => {
      const rejected = preRejected.get(p);
      if (rejected) results[idx] = rejected;
      else pendingIdx.push(idx);
    });

    let cursor = 0;
    const workerCount = Math.min(workers, Math.max(1, pendingIdx.length));
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < pendingIdx.length) {
          if (params.signal?.aborted) break;
          const idx = pendingIdx[cursor++];
          const rel = params.paths[idx];
          const abs = confineInsideRoot(cleanRoot, rel);
          if (!abs) {
            results[idx] = {
              path: rel,
              exists: false,
              sizeBytes: 0,
              sha256: null,
              modifiedMs: null,
              error: 'Path traversal blocked.',
            };
            continue;
          }
          try {
            const info = await hashFileStreamingNode(abs);
            results[idx] = {
              path: rel,
              exists: true,
              sizeBytes: info.sizeBytes,
              sha256: info.sha256,
              modifiedMs: info.modifiedMs,
              error: null,
            };
          } catch (err) {
            results[idx] = {
              path: rel,
              exists: fs.existsSync(abs),
              sizeBytes: 0,
              sha256: null,
              modifiedMs: null,
              error: redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 200),
            };
          }
        }
      })
    );

    const durationMs = performance.now() - started;
    this.recordExternalTelemetry('batch_hash_and_inspect_files', 'typescript_fallback', durationMs);
    return {
      files: results,
      workersUsed: workerCount,
      backend: 'typescript_fallback',
      durationMs,
    };
  }

  async jsonStructuralDiff(params: {
    before: unknown;
    after: unknown;
    signal?: AbortSignal;
  }): Promise<JsonDiffResult> {
    const started = performance.now();
    let estBytes = 0;
    try {
      estBytes =
        JSON.stringify(params.before ?? null).length +
        JSON.stringify(params.after ?? null).length;
    } catch {
      estBytes = 0;
    }

    if (this.shouldUseNativeEngine('json_structural_diff', { byteSize: estBytes })) {
      try {
        const raw = await this.invokeRpc(
          'json_structural_diff',
          { before: params.before, after: params.after },
          { signal: params.signal }
        );
        const parsed = jsonDiffResultSchema.safeParse(raw);
        if (parsed.success) {
          const durationMs = performance.now() - started;
          this.recordExternalTelemetry('json_structural_diff', 'rust_native', durationMs);
          return {
            ...parsed.data,
            backend: 'rust_native',
            durationMs,
          };
        }
      } catch {
        // Fallback to TypeScript
      }
    }

    const changes: JsonDiffChange[] = [];
    computeJsonDiffFallback('', params.before, params.after, changes);
    const durationMs = performance.now() - started;
    this.recordExternalTelemetry('json_structural_diff', 'typescript_fallback', durationMs);
    return {
      equal: changes.length === 0,
      changeCount: changes.length,
      changes,
      backend: 'typescript_fallback',
      durationMs,
    };
  }

  async redactAndValidate(input: { text?: string; value?: unknown }): Promise<{
    result: unknown;
    backend: NativeEngineBackend;
    durationMs: number;
  }> {
    const started = performance.now();
    const estBytes =
      typeof input.text === 'string'
        ? input.text.length
        : JSON.stringify(input.value ?? null).length;

    if (this.shouldUseNativeEngine('redact_and_validate', { byteSize: estBytes })) {
      try {
        const raw = (await this.invokeRpc('redact_and_validate', input)) as Record<string, unknown>;
        const durationMs = performance.now() - started;
        this.recordExternalTelemetry('redact_and_validate', 'rust_native', durationMs);
        return {
          result: input.text !== undefined ? raw.redacted : raw.sanitized,
          backend: 'rust_native',
          durationMs,
        };
      } catch {
        // Fallback
      }
    }

    const result =
      input.text !== undefined ? redactSecrets(input.text) : sanitizeForExport(input.value);
    const durationMs = performance.now() - started;
    this.recordExternalTelemetry('redact_and_validate', 'typescript_fallback', durationMs);
    return { result, backend: 'typescript_fallback', durationMs };
  }

  diagnoseAndSortTimelineSync(entry: ExecutionEntryLike) {
    const started = performance.now();
    const view = getStructuredDiagnosisView(entry);
    this.recordExternalTelemetry(
      'diagnose_and_sort_timeline',
      'typescript_fallback',
      performance.now() - started
    );
    return view;
  }

  getStatus(): NativeEngineStatusSnapshot {
    const totalOps = this.rustCalls + this.tsFallbackCalls;
    const byOpObj: Record<string, NativeOperationTelemetry> = {};
    for (const [k, v] of this.byOperation.entries()) {
      byOpObj[k] = { ...v };
    }

    const activeComponents =
      this.state === 'ready'
        ? [
            'rust:minato-native-engine (stdio JSON-lines)',
            'node:crypto (OpenSSL single-buffer SHA-256)',
            'ts:fallback-safety-layer',
          ]
        : [
            'ts:native-engine-bridge (fallback activo)',
            'node:crypto (OpenSSL SHA-256)',
            'ts:execution-history-indexed-cache',
          ];

    return {
      state: this.state,
      rustBinaryFound: Boolean(this.binaryPath),
      binaryPath: this.binaryPath,
      version: this.version,
      contractVersion: this.contractVersion,
      compatible: this.compatible,
      maxWorkers: this.maxWorkers,
      circuitOpen: this.isCircuitOpen(),
      circuitOpenUntil:
        this.isCircuitOpen() && this.circuitOpenUntilMs > 0
          ? new Date(this.circuitOpenUntilMs).toISOString()
          : null,
      activeComponents,
      telemetry: {
        rustCalls: this.rustCalls,
        tsFallbackCalls: this.tsFallbackCalls,
        failures: this.failures,
        avgDurationMs: totalOps > 0 ? Number((this.totalDurationMs / totalOps).toFixed(3)) : 0,
        lastDurationMs: Number(this.lastDurationMs.toFixed(3)),
        lastBackend: this.lastBackend,
        lastError: this.lastError,
        lastCheckedAt: this.lastCheckedAt,
        byOperation: byOpObj,
      },
      notes:
        this.state === 'not_built'
          ? 'Motor Rust fuente disponible en native/. Ejecuta `cd native && cargo build --release` en tu entorno Linux con Rust instalado para activarlo; mientras tanto, el motor TypeScript optimizado mantiene el 100% de la funcionalidad.'
          : this.state === 'ready'
            ? 'Motor nativo Rust operativo con fallback automático a TypeScript.'
            : 'Motor nativo Rust degradado o no disponible; fallback automático a TypeScript activo.',
    };
  }

  async shutdown(): Promise<void> {
    const child = this.child;
    this.child = null;
    this.rl?.close();
    this.rl = null;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.cleanupAbort?.();
      p.reject(new Error('Native engine shutting down.'));
    }
    this.pending.clear();
    if (!child) return;
    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 1500);
      child.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
      try {
        child.stdin.end();
        child.kill('SIGTERM');
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
  }
}
