import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { detectRuntimeEnvironment, type RuntimeEnvironmentInfo } from './localProviderPolicy.ts';
import { resolveOwnerUid } from './security.ts';

interface BridgeSessionRecord {
  sessionId: string;
  ownerUid: string;
  tokenHash: string;
  label: string;
  targetPort: number;
  createdAt: number;
  expiresAt: number;
  lastSeenAt: number | null;
  lmStudioBaseUrl: string;
  detectedModels: string[];
  revoked: boolean;
}

interface PendingBridgeJob {
  jobId: string;
  sessionId: string;
  ownerUid: string;
  kind: 'models' | 'chat' | 'chat_stream';
  path: '/v1/models' | '/v1/chat/completions';
  method: 'GET' | 'POST';
  body?: unknown;
  useAuthHeader?: boolean;
  apiKey?: string;
  createdAt: number;
  timeoutAt: number;
  dispatched: boolean;
  resolveJson?: (result: { status: number; body: unknown; headers?: Record<string, string> }) => void;
  reject?: (err: Error) => void;
  onStreamChunk?: (chunk: string) => void;
  onStreamEnd?: () => void;
}

interface PollWaiter {
  sessionId: string;
  resolve: (job: PublicBridgeJob | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface PublicBridgeJob {
  jobId: string;
  kind: 'models' | 'chat' | 'chat_stream';
  path: '/v1/models' | '/v1/chat/completions';
  method: 'GET' | 'POST';
  body?: unknown;
  apiKey?: string;
}

export interface PublicBridgeStatus {
  runtime: RuntimeEnvironmentInfo;
  connected: boolean;
  activeSessions: number;
  lastSeenAt: string | null;
  lmStudioBaseUrl: string | null;
  detectedModels: string[];
  targetPort: number;
}

const DEFAULT_BRIDGE_TTL_MS = 24 * 60 * 60 * 1000;
const ONLINE_THRESHOLD_MS = 35_000;

function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf-8').digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

const createSessionSchema = z.object({
  label: z.string().trim().max(80).optional(),
  targetPort: z.coerce.number().int().min(1024).max(65535).optional(),
  ttlHours: z.coerce.number().min(1).max(72).optional(),
});

const agentPollSchema = z.object({
  targetPort: z.coerce.number().int().min(1024).max(65535).optional(),
  lmStudioBaseUrl: z.string().trim().max(200).optional(),
  detectedModels: z.array(z.string().max(160)).max(200).optional(),
  waitMs: z.coerce.number().int().min(0).max(15_000).optional(),
});

const agentRespondSchema = z.object({
  jobId: z.string().trim().min(4).max(120),
  status: z.number().int().min(100).max(599),
  body: z.unknown().optional(),
  error: z.string().max(1000).optional(),
});

const agentStreamChunkSchema = z.object({
  jobId: z.string().trim().min(4).max(120),
  chunk: z.string().max(64_000).optional(),
  done: z.boolean().optional(),
  error: z.string().max(1000).optional(),
});

/**
 * Authenticated reverse-polling relay for connecting a user's local LM Studio
 * instance to MINATO running on Cloud Run / remote servers without exposing
 * LM Studio to the public internet or opening inbound ports on the user's PC.
 *
 * Security invariants:
 * - Plaintext bridge token is returned ONCE on creation; server stores only SHA-256 hash.
 * - Strictly scoped per `ownerUid` (no cross-user job dispatch or status leaks).
 * - Strictly allowlists ONLY `/v1/models` and `/v1/chat/completions`.
 * - Short-lived TTL and immediate revocation support.
 */
export class LocalLmBridgeManager {
  private readonly sessions = new Map<string, BridgeSessionRecord>();
  private readonly jobs = new Map<string, PendingBridgeJob>();
  private readonly waiters = new Map<string, PollWaiter[]>();

  createSession(
    ownerUid: string,
    options?: { label?: string; targetPort?: number; ttlHours?: number }
  ): {
    sessionId: string;
    bridgeToken: string;
    expiresAt: string;
    targetPort: number;
    label: string;
  } {
    const uid = ownerUid || 'local';
    const sessionId = `lmbr-${crypto.randomUUID().slice(0, 12)}`;
    const bridgeToken = `mlmb_${crypto.randomBytes(32).toString('base64url')}`;
    const targetPort = Math.max(1024, Math.min(65535, options?.targetPort || 1234));
    const ttlMs = options?.ttlHours
      ? Math.min(72 * 3600_000, Math.max(3600_000, options.ttlHours * 3600_000))
      : DEFAULT_BRIDGE_TTL_MS;
    const now = Date.now();
    const label = options?.label?.trim() || 'LM Studio PC';

    this.sessions.set(sessionId, {
      sessionId,
      ownerUid: uid,
      tokenHash: sha256Hex(bridgeToken),
      label,
      targetPort,
      createdAt: now,
      expiresAt: now + ttlMs,
      lastSeenAt: null,
      lmStudioBaseUrl: `http://127.0.0.1:${targetPort}/v1`,
      detectedModels: [],
      revoked: false,
    });

    return {
      sessionId,
      bridgeToken,
      expiresAt: new Date(now + ttlMs).toISOString(),
      targetPort,
      label,
    };
  }

  revokeAllForUser(ownerUid: string): number {
    const uid = ownerUid || 'local';
    let count = 0;
    for (const sess of this.sessions.values()) {
      if (sess.ownerUid === uid && !sess.revoked) {
        sess.revoked = true;
        count += 1;
        this.rejectPendingForSession(sess.sessionId, 'Sesión del puente local revocada.');
      }
    }
    return count;
  }

  getActiveSessionForUser(ownerUid: string): BridgeSessionRecord | null {
    const uid = ownerUid || 'local';
    const now = Date.now();
    let best: BridgeSessionRecord | null = null;
    for (const sess of this.sessions.values()) {
      if (sess.ownerUid !== uid || sess.revoked || sess.expiresAt <= now) continue;
      if (sess.lastSeenAt && now - sess.lastSeenAt <= ONLINE_THRESHOLD_MS) {
        if (!best || (sess.lastSeenAt || 0) > (best.lastSeenAt || 0)) {
          best = sess;
        }
      }
    }
    return best;
  }

  isConnectedForUser(ownerUid: string): boolean {
    return this.getActiveSessionForUser(ownerUid) !== null;
  }

  getStatus(ownerUid: string): PublicBridgeStatus {
    const uid = ownerUid || 'local';
    const now = Date.now();
    const userSessions = Array.from(this.sessions.values()).filter(
      (s) => s.ownerUid === uid && !s.revoked && s.expiresAt > now
    );
    const active = this.getActiveSessionForUser(uid);
    const latest = userSessions.sort((a, b) => (b.lastSeenAt || b.createdAt) - (a.lastSeenAt || a.createdAt))[0];
    return {
      runtime: detectRuntimeEnvironment(),
      connected: Boolean(active),
      activeSessions: userSessions.length,
      lastSeenAt: active?.lastSeenAt ? new Date(active.lastSeenAt).toISOString() : latest?.lastSeenAt ? new Date(latest.lastSeenAt).toISOString() : null,
      lmStudioBaseUrl: active?.lmStudioBaseUrl || latest?.lmStudioBaseUrl || null,
      detectedModels: active?.detectedModels || [],
      targetPort: active?.targetPort || latest?.targetPort || 1234,
    };
  }

  authenticateBearerToken(rawAuthHeader: string | undefined): BridgeSessionRecord | null {
    const raw = String(rawAuthHeader || '').trim();
    if (!raw.toLowerCase().startsWith('bearer ')) return null;
    const token = raw.slice(7).trim();
    if (!token.startsWith('mlmb_') || token.length < 24) return null;
    const candidateHash = sha256Hex(token);
    const now = Date.now();
    for (const sess of this.sessions.values()) {
      if (sess.revoked || sess.expiresAt <= now) continue;
      if (safeEqualHex(sess.tokenHash, candidateHash)) {
        return sess;
      }
    }
    return null;
  }

  recordHeartbeat(
    session: BridgeSessionRecord,
    meta: { targetPort?: number; lmStudioBaseUrl?: string; detectedModels?: string[] }
  ): void {
    session.lastSeenAt = Date.now();
    if (meta.targetPort && meta.targetPort >= 1024 && meta.targetPort <= 65535) {
      session.targetPort = meta.targetPort;
    }
    if (meta.lmStudioBaseUrl && /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d{4,5}\/v1$/i.test(meta.lmStudioBaseUrl)) {
      session.lmStudioBaseUrl = meta.lmStudioBaseUrl;
    }
    if (Array.isArray(meta.detectedModels)) {
      session.detectedModels = meta.detectedModels.map((m) => String(m || '').trim()).filter(Boolean).slice(0, 100);
    }
  }

  private toPublicJob(job: PendingBridgeJob): PublicBridgeJob {
    return {
      jobId: job.jobId,
      kind: job.kind,
      path: job.path,
      method: job.method,
      ...(job.body !== undefined ? { body: job.body } : {}),
      ...(job.apiKey ? { apiKey: job.apiKey } : {}),
    };
  }

  private enqueueJob(job: PendingBridgeJob): void {
    this.jobs.set(job.jobId, job);
    const list = this.waiters.get(job.sessionId);
    if (list && list.length > 0) {
      const waiter = list.shift()!;
      clearTimeout(waiter.timer);
      job.dispatched = true;
      waiter.resolve(this.toPublicJob(job));
    }
  }

  private rejectPendingForSession(sessionId: string, reason: string): void {
    const waiters = this.waiters.get(sessionId);
    if (waiters) {
      for (const w of waiters) {
        clearTimeout(w.timer);
        w.resolve(null);
      }
      this.waiters.delete(sessionId);
    }
    for (const [id, job] of this.jobs.entries()) {
      if (job.sessionId === sessionId) {
        job.reject?.(new Error(reason));
        this.jobs.delete(id);
      }
    }
  }

  pollNextJob(sessionId: string, waitMs = 10_000): Promise<PublicBridgeJob | null> {
    const now = Date.now();
    for (const [id, job] of this.jobs.entries()) {
      if (job.timeoutAt <= now) {
        job.reject?.(new Error('Tiempo de espera agotado en el puente local de LM Studio.'));
        this.jobs.delete(id);
        continue;
      }
      if (job.sessionId === sessionId && !job.dispatched) {
        job.dispatched = true;
        return Promise.resolve(this.toPublicJob(job));
      }
    }

    const clampedWait = Math.max(0, Math.min(15_000, waitMs));
    if (clampedWait === 0) return Promise.resolve(null);

    return new Promise((resolve) => {
      const waiter: PollWaiter = {
        sessionId,
        resolve,
        timer: setTimeout(() => {
          const list = this.waiters.get(sessionId);
          if (list) {
            const idx = list.indexOf(waiter);
            if (idx !== -1) list.splice(idx, 1);
          }
          resolve(null);
        }, clampedWait),
      };
      waiter.timer.unref?.();
      const list = this.waiters.get(sessionId) || [];
      list.push(waiter);
      this.waiters.set(sessionId, list);
    });
  }

  submitResponse(
    sessionId: string,
    payload: { jobId: string; status: number; body?: unknown; error?: string }
  ): boolean {
    const job = this.jobs.get(payload.jobId);
    if (!job || job.sessionId !== sessionId) return false;
    this.jobs.delete(payload.jobId);
    if (payload.error) {
      job.reject?.(new Error(payload.error));
      return true;
    }
    job.resolveJson?.({ status: payload.status, body: payload.body });
    return true;
  }

  submitStreamChunk(
    sessionId: string,
    payload: { jobId: string; chunk?: string; done?: boolean; error?: string }
  ): boolean {
    const job = this.jobs.get(payload.jobId);
    if (!job || job.sessionId !== sessionId || job.kind !== 'chat_stream') return false;
    if (payload.error) {
      this.jobs.delete(payload.jobId);
      job.reject?.(new Error(payload.error));
      return true;
    }
    if (payload.chunk) {
      job.onStreamChunk?.(payload.chunk);
    }
    if (payload.done) {
      this.jobs.delete(payload.jobId);
      job.onStreamEnd?.();
    }
    return true;
  }

  async requestModels(ownerUid: string, apiKey?: string, timeoutMs = 20_000): Promise<string[]> {
    const session = this.getActiveSessionForUser(ownerUid);
    if (!session) {
      throw new Error('No hay un puente local autenticado de LM Studio conectado para este usuario.');
    }
    const res = await this.dispatchJsonJob(session, 'models', '/v1/models', 'GET', undefined, apiKey, timeoutMs);
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`LM Studio (vía puente local) devolvió HTTP ${res.status}.`);
    }
    const data = (res.body as { data?: Array<{ id?: string }> })?.data || [];
    const models = data.map((m) => String(m?.id || '').trim()).filter(Boolean);
    session.detectedModels = models.slice(0, 100);
    return models;
  }

  async requestChat(
    ownerUid: string,
    body: Record<string, unknown>,
    apiKey?: string,
    timeoutMs = 60_000,
    signal?: AbortSignal
  ): Promise<{ status: number; body: unknown }> {
    const session = this.getActiveSessionForUser(ownerUid);
    if (!session) {
      throw new Error('No hay un puente local autenticado de LM Studio conectado para este usuario.');
    }
    return this.dispatchJsonJob(session, 'chat', '/v1/chat/completions', 'POST', body, apiKey, timeoutMs, signal);
  }

  async *requestChatStream(
    ownerUid: string,
    body: Record<string, unknown>,
    apiKey?: string,
    timeoutMs = 90_000,
    signal?: AbortSignal
  ): AsyncGenerator<string> {
    const session = this.getActiveSessionForUser(ownerUid);
    if (!session) {
      throw new Error('No hay un puente local autenticado de LM Studio conectado para este usuario.');
    }
    const jobId = `job-${crypto.randomUUID().slice(0, 12)}`;
    const queue: string[] = [];
    let finished = false;
    let streamError: Error | null = null;
    let notify: (() => void) | null = null;
    const wake = () => {
      if (notify) {
        const fn = notify;
        notify = null;
        fn();
      }
    };

    const timer = setTimeout(() => {
      this.jobs.delete(jobId);
      streamError = new Error('Tiempo de espera agotado en streaming vía puente local de LM Studio.');
      finished = true;
      wake();
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      this.jobs.delete(jobId);
      streamError = new Error('Streaming cancelado.');
      streamError.name = 'AbortError';
      finished = true;
      wake();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    this.enqueueJob({
      jobId,
      sessionId: session.sessionId,
      ownerUid: session.ownerUid,
      kind: 'chat_stream',
      path: '/v1/chat/completions',
      method: 'POST',
      body: { ...body, stream: true },
      apiKey,
      createdAt: Date.now(),
      timeoutAt: Date.now() + timeoutMs,
      dispatched: false,
      onStreamChunk: (chunk) => {
        queue.push(chunk);
        wake();
      },
      onStreamEnd: () => {
        finished = true;
        wake();
      },
      reject: (err) => {
        streamError = err;
        finished = true;
        wake();
      },
    });

    try {
      while (!finished || queue.length > 0) {
        if (queue.length > 0) {
          yield queue.shift()!;
          continue;
        }
        await new Promise<void>((res) => {
          notify = res;
        });
      }
      if (streamError) throw streamError;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      this.jobs.delete(jobId);
    }
  }

  private dispatchJsonJob(
    session: BridgeSessionRecord,
    kind: 'models' | 'chat',
    reqPath: '/v1/models' | '/v1/chat/completions',
    method: 'GET' | 'POST',
    body: unknown,
    apiKey: string | undefined,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<{ status: number; body: unknown }> {
    return new Promise((resolve, reject) => {
      const jobId = `job-${crypto.randomUUID().slice(0, 12)}`;
      const timer = setTimeout(() => {
        this.jobs.delete(jobId);
        reject(new Error('Tiempo de espera agotado esperando respuesta del puente local de LM Studio.'));
      }, timeoutMs);
      timer.unref?.();

      const onAbort = () => {
        this.jobs.delete(jobId);
        const err = new Error('Operación cancelada.');
        err.name = 'AbortError';
        reject(err);
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      this.enqueueJob({
        jobId,
        sessionId: session.sessionId,
        ownerUid: session.ownerUid,
        kind,
        path: reqPath,
        method,
        body,
        apiKey,
        createdAt: Date.now(),
        timeoutAt: Date.now() + timeoutMs,
        dispatched: false,
        resolveJson: (result) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolve(result);
        },
        reject: (err) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
      });
    });
  }
}

/**
 * Browser-authenticated management endpoints mounted inside `/api/providers/local-bridge`
 * (protected by MINATO's `requireApiSession` + CSRF + `resolveOwnerUid`).
 */
export function createLocalBridgeUserRouter(bridge: LocalLmBridgeManager): Router {
  const router = Router();

  router.get('/status', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    res.json({ ok: true, ...bridge.getStatus(ownerUid) });
  });

  router.post('/session', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const parsed = createSessionSchema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Parámetros de sesión del puente local inválidos.' });
      return;
    }
    const created = bridge.createSession(ownerUid, parsed.data);
    res.json({
      ok: true,
      ...created,
      runtime: detectRuntimeEnvironment(),
      note: 'Guarda este token de forma segura. Solo se muestra una vez y autentica tu puente local sin exponer LM Studio a Internet.',
    });
  });

  router.delete('/session', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const revokedCount = bridge.revokeAllForUser(ownerUid);
    res.json({ ok: true, revokedCount, ...bridge.getStatus(ownerUid) });
  });

  return router;
}

/**
 * Dedicated bearer-token-authenticated polling endpoints for `scripts/minato-lm-bridge.mjs`.
 * Mounted strictly on `/api/local-bridge/agent` (does NOT bypass `requireApiSession` on any other route).
 */
export function createLocalBridgeAgentRouter(bridge: LocalLmBridgeManager): Router {
  const router = Router();

  router.use((req, res, next) => {
    const session = bridge.authenticateBearerToken(req.headers.authorization);
    if (!session) {
      res.status(401).json({ error: 'Token de puente local inválido, expirado o revocado.' });
      return;
    }
    (req as typeof req & { lmBridgeSession?: BridgeSessionRecord }).lmBridgeSession = session;
    next();
  });

  router.post('/poll', async (req, res) => {
    const session = (req as typeof req & { lmBridgeSession: BridgeSessionRecord }).lmBridgeSession;
    const parsed = agentPollSchema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload de poll inválido.' });
      return;
    }
    bridge.recordHeartbeat(session, parsed.data);
    const job = await bridge.pollNextJob(session.sessionId, parsed.data.waitMs ?? 10_000);
    res.json({ ok: true, job });
  });

  router.post('/respond', (req, res) => {
    const session = (req as typeof req & { lmBridgeSession: BridgeSessionRecord }).lmBridgeSession;
    const parsed = agentRespondSchema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload de respuesta inválido.' });
      return;
    }
    const ok = bridge.submitResponse(session.sessionId, parsed.data);
    res.status(ok ? 200 : 404).json({ ok });
  });

  router.post('/stream', (req, res) => {
    const session = (req as typeof req & { lmBridgeSession: BridgeSessionRecord }).lmBridgeSession;
    const parsed = agentStreamChunkSchema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload de stream inválido.' });
      return;
    }
    const ok = bridge.submitStreamChunk(session.sessionId, parsed.data);
    res.status(ok ? 200 : 404).json({ ok });
  });

  return router;
}
