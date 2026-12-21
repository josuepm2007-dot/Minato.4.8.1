import type { SyncStatusSnapshot } from '../types';

export interface QueuedSyncOperation {
  key: string;
  label: string;
  enqueuedAt: string;
  retryCount?: number;
  lastAttemptError?: string | null;
  payload: Record<string, unknown>;
}

type SyncListener = (snapshot: SyncStatusSnapshot) => void;
type QueueExecutor = (op: QueuedSyncOperation) => Promise<void>;

const MIN_AUTO_SAVE_DELAY_MS = 1000;
const MAX_QUEUE_RETRIES = 5;

function isNavigatorOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

export class PersistenceSyncManager {
  private ownerUid = 'local';
  private snapshot: SyncStatusSnapshot = {
    status: isNavigatorOffline() ? 'offline' : 'saved',
    lastSyncedAt: null,
    pendingCount: 0,
    lastError: null,
    conflictDetected: false,
  };
  private listeners = new Set<SyncListener>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private pendingTasks = new Map<string, () => Promise<void>>();
  private queue: QueuedSyncOperation[] = [];
  private executor: QueueExecutor | null = null;
  private inflightCount = 0;
  private flushInFlight: Promise<void> | null = null;
  private onlineBound = false;

  constructor() {
    if (typeof window !== 'undefined' && !this.onlineBound) {
      this.onlineBound = true;
      window.addEventListener('online', () => {
        void this.flushOfflineQueue();
      });
      window.addEventListener('offline', () => {
        this.updateSnapshot({
          status: 'offline',
          lastError: 'Sin conexión a internet. Los cambios pendientes se sincronizarán al reconectar.',
        });
      });
    }
  }

  private storageKey(): string {
    return `minato_beta_sync_queue_${this.ownerUid}`;
  }

  setOwnerUid(uid: string): void {
    const clean = uid?.trim() || 'local';
    if (clean === this.ownerUid) return;
    this.clearTimers();
    this.ownerUid = clean;
    this.queue = this.loadQueueFromStorage();
    this.updateSnapshot({
      pendingCount: this.queue.length + this.pendingTasks.size,
      status:
        isNavigatorOffline()
          ? 'offline'
          : this.queue.length > 0
            ? 'pending'
            : 'saved',
      lastError: null,
      conflictDetected: false,
    });
  }

  setQueueExecutor(executor: QueueExecutor | null): void {
    this.executor = executor;
    if (executor && this.queue.length > 0 && !isNavigatorOffline()) {
      void this.flushOfflineQueue();
    }
  }

  subscribe(listener: SyncListener): () => void {
    this.listeners.add(listener);
    listener({ ...this.snapshot });
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): SyncStatusSnapshot {
    return { ...this.snapshot };
  }

  getQueuedOperations(): QueuedSyncOperation[] {
    return this.queue.map((op) => ({ ...op }));
  }

  clearConflict(): void {
    if (this.snapshot.conflictDetected) {
      this.updateSnapshot({ conflictDetected: false, lastError: null });
    }
  }

  private updateSnapshot(patch: Partial<SyncStatusSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    const copy = { ...this.snapshot };
    for (const listener of this.listeners) {
      listener(copy);
    }
  }

  private clearTimers(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.pendingTasks.clear();
  }

  private loadQueueFromStorage(): QueuedSyncOperation[] {
    if (typeof localStorage === 'undefined') return [];
    try {
      const raw = localStorage.getItem(this.storageKey());
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as QueuedSyncOperation[]) : [];
    } catch {
      return [];
    }
  }

  private redactSensitiveSyncPayload(value: unknown, depth = 0): unknown {
    if (depth > 6) return value;
    if (typeof value === 'string') {
      if (/^(?:sk-|gsk_|AIza[0-9A-Za-z_-]{16,}|nvapi-|hf_[0-9A-Za-z]{12,})/.test(value.trim())) {
        return '[REDACTED]';
      }
      return value;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.redactSensitiveSyncPayload(item, depth + 1));
    }
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (/^(?:key|apiKey|backupKeys|token|secret|password|authorization)$/i.test(k)) {
          continue;
        }
        out[k] = this.redactSensitiveSyncPayload(v, depth + 1);
      }
      return out;
    }
    return value;
  }

  private persistQueueToStorage(): void {
    if (typeof localStorage === 'undefined') return;
    try {
      if (this.queue.length === 0) {
        localStorage.removeItem(this.storageKey());
      } else {
        const safeQueue = this.queue.slice(0, 50).map((op) => ({
          ...op,
          payload: (this.redactSensitiveSyncPayload(op.payload) || {}) as Record<string, unknown>,
        }));
        localStorage.setItem(this.storageKey(), JSON.stringify(safeQueue));
      }
    } catch {
      // ignore storage quota errors
    }
  }

  enqueueOfflineOperation(op: Omit<QueuedSyncOperation, 'enqueuedAt'>): void {
    // If deleting a project offline, drop any stale pending upsert for the same projectId
    if (op.payload.kind === 'project_delete' && op.payload.projectId) {
      const targetId = String(op.payload.projectId);
      this.queue = this.queue.filter(
        (q) =>
          !(
            q.payload.kind === 'project_upsert' &&
            (q.payload.project as { projectId?: string } | undefined)?.projectId === targetId
          )
      );
    }
    const idx = this.queue.findIndex((q) => q.key === op.key);
    const record: QueuedSyncOperation = {
      ...op,
      enqueuedAt: new Date().toISOString(),
      retryCount: op.retryCount ?? 0,
      lastAttemptError: op.lastAttemptError ?? null,
    };
    if (idx >= 0) {
      this.queue[idx] = record;
    } else {
      this.queue.push(record);
    }
    this.persistQueueToStorage();
    const offline = isNavigatorOffline();
    this.updateSnapshot({
      status: offline ? 'offline' : 'pending',
      pendingCount: this.queue.length + this.pendingTasks.size,
    });
  }

  removeQueuedOperation(key: string): void {
    const before = this.queue.length;
    this.queue = this.queue.filter((q) => q.key !== key);
    if (this.queue.length !== before) {
      this.persistQueueToStorage();
      const offline = isNavigatorOffline();
      this.updateSnapshot({
        status:
          this.queue.length === 0 && this.pendingTasks.size === 0 && this.inflightCount === 0
            ? offline
              ? 'offline'
              : 'saved'
            : offline
              ? 'offline'
              : 'pending',
        pendingCount: this.queue.length + this.pendingTasks.size,
      });
    }
  }

  scheduleSave(
    key: string,
    task: () => Promise<void>,
    delayMs = 1200,
    offlineFallback?: Omit<QueuedSyncOperation, 'enqueuedAt'>
  ): void {
    const safeDelay = Math.max(MIN_AUTO_SAVE_DELAY_MS, delayMs);
    const prevTimer = this.timers.get(key);
    if (prevTimer) clearTimeout(prevTimer);

    this.pendingTasks.set(key, task);
    const offline = isNavigatorOffline();
    if (offline) {
      if (offlineFallback) {
        this.enqueueOfflineOperation(offlineFallback);
      } else {
        this.updateSnapshot({
          status: 'offline',
          pendingCount: this.queue.length + this.pendingTasks.size,
        });
      }
      return;
    }

    this.updateSnapshot({
      status: 'pending',
      pendingCount: this.queue.length + this.pendingTasks.size,
      lastError: null,
    });

    const timer = setTimeout(() => {
      this.timers.delete(key);
      this.pendingTasks.delete(key);
      void this.runConfirmedSave(key, task, offlineFallback);
    }, safeDelay);
    this.timers.set(key, timer);
  }

  async runConfirmedSave(
    _key: string,
    task: () => Promise<void>,
    offlineFallback?: Omit<QueuedSyncOperation, 'enqueuedAt'>
  ): Promise<boolean> {
    if (isNavigatorOffline()) {
      if (offlineFallback) {
        this.enqueueOfflineOperation(offlineFallback);
      }
      this.updateSnapshot({
        status: 'offline',
        pendingCount: this.queue.length + this.pendingTasks.size,
      });
      return false;
    }

    this.inflightCount += 1;
    this.updateSnapshot({
      status: 'saving',
      lastError: null,
    });

    try {
      await task();
      this.inflightCount = Math.max(0, this.inflightCount - 1);
      const remaining = this.queue.length + this.pendingTasks.size + this.inflightCount;
      this.updateSnapshot({
        status: remaining > 0 ? 'pending' : 'saved',
        lastSyncedAt: new Date().toISOString(),
        pendingCount: this.queue.length + this.pendingTasks.size,
        lastError: null,
      });
      return true;
    } catch (err: unknown) {
      this.inflightCount = Math.max(0, this.inflightCount - 1);
      const msg = err instanceof Error ? err.message : String(err);
      const isConflict =
        /\bconflict\b|precondition|version mismatch|already exists|más recientemente/i.test(msg);
      const offlineNow = isNavigatorOffline();
      if (offlineNow && offlineFallback) {
        this.enqueueOfflineOperation(offlineFallback);
      }
      this.updateSnapshot({
        status: offlineNow ? 'offline' : 'error',
        lastError: msg,
        conflictDetected: isConflict,
        pendingCount: this.queue.length + this.pendingTasks.size,
      });
      return false;
    }
  }

  async flushOfflineQueue(): Promise<void> {
    if (this.flushInFlight) {
      return this.flushInFlight;
    }
    const runFlush = async (): Promise<void> => {
      if (isNavigatorOffline()) {
        this.updateSnapshot({
          status: 'offline',
          pendingCount: this.queue.length + this.pendingTasks.size,
        });
        return;
      }

      // Flush scheduled in-memory tasks first
      const dueEntries = Array.from(this.pendingTasks.entries());
      for (const [key, task] of dueEntries) {
        const t = this.timers.get(key);
        if (t) clearTimeout(t);
        this.timers.delete(key);
        this.pendingTasks.delete(key);
        await this.runConfirmedSave(key, task);
      }

      if (!this.executor || this.queue.length === 0) {
        if (this.queue.length === 0 && this.inflightCount === 0 && this.snapshot.status !== 'error') {
          this.updateSnapshot({ status: 'saved', pendingCount: 0 });
        }
        return;
      }

      this.updateSnapshot({ status: 'saving', lastError: null });
      const remaining: QueuedSyncOperation[] = [];
      let conflictDetected = false;
      for (const op of this.queue) {
        try {
          await this.executor(op);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          const isConflict =
            /\bconflict\b|precondition|version mismatch|más recientemente/i.test(msg);
          if (isConflict) conflictDetected = true;
          const nextRetries = (op.retryCount ?? 0) + 1;
          remaining.push({
            ...op,
            retryCount: Math.min(nextRetries, MAX_QUEUE_RETRIES),
            lastAttemptError: msg,
          });
          this.updateSnapshot({
            status: 'error',
            lastError:
              nextRetries >= MAX_QUEUE_RETRIES
                ? `Reintentos agotados (${MAX_QUEUE_RETRIES}) en "${op.label}": ${msg}`
                : msg,
            conflictDetected: conflictDetected || this.snapshot.conflictDetected,
          });
        }
      }
      this.queue = remaining;
      this.persistQueueToStorage();
      this.updateSnapshot({
        status:
          remaining.length === 0
            ? 'saved'
            : isNavigatorOffline()
              ? 'offline'
              : 'error',
        conflictDetected: remaining.length === 0 ? false : conflictDetected,
        lastSyncedAt: remaining.length === 0 ? new Date().toISOString() : this.snapshot.lastSyncedAt,
        pendingCount: remaining.length + this.pendingTasks.size,
      });
    };

    this.flushInFlight = runFlush().finally(() => {
      this.flushInFlight = null;
    });
    return this.flushInFlight;
  }
}

export const persistenceSyncManager = new PersistenceSyncManager();
