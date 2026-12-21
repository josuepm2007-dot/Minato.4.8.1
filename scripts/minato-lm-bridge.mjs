#!/usr/bin/env node
/**
 * MINATO Authenticated Local LM Studio Bridge (zero external dependencies, Node 18+).
 *
 * Connects your local LM Studio server (default http://127.0.0.1:1234/v1) to a
 * remote MINATO instance (e.g., Cloud Run) using outbound HTTPS reverse polling.
 *
 * Security guarantees:
 * - Zero inbound ports opened on your PC; LM Studio stays strictly on loopback.
 * - Authenticates with a short-lived, revocable `MINATO_BRIDGE_TOKEN`.
 * - Forwards ONLY `/v1/models` and `/v1/chat/completions` with `redirect: 'manual'`.
 *
 * Usage:
 *   MINATO_SERVER_URL="https://<tu-instancia-minato>" \
 *   MINATO_BRIDGE_TOKEN="mlmb_..." \
 *   LM_STUDIO_PORT="1234" \
 *   node scripts/minato-lm-bridge.mjs
 */

const serverUrl = String(process.env.MINATO_SERVER_URL || '').trim().replace(/\/+$/, '');
const bridgeToken = String(process.env.MINATO_BRIDGE_TOKEN || '').trim();
const lmPort = Number(process.env.LM_STUDIO_PORT || '1234');
const lmApiKey = String(process.env.LM_STUDIO_API_KEY || '').trim();

if (!serverUrl || (!serverUrl.startsWith('https://') && !serverUrl.startsWith('http://127.0.0.1:') && !serverUrl.startsWith('http://localhost:'))) {
  console.error('Error: MINATO_SERVER_URL debe ser HTTPS (o http://127.0.0.1 / localhost para pruebas locales).');
  process.exit(1);
}
if (!bridgeToken.startsWith('mlmb_')) {
  console.error('Error: MINATO_BRIDGE_TOKEN inválido o ausente.');
  process.exit(1);
}
if (!Number.isInteger(lmPort) || lmPort < 1024 || lmPort > 65535) {
  console.error('Error: LM_STUDIO_PORT debe estar entre 1024 y 65535.');
  process.exit(1);
}

const lmBase = `http://127.0.0.1:${lmPort}`;
const ALLOWED_PATHS = new Set(['/v1/models', '/v1/chat/completions']);

const authHeaders = {
  'Content-Type': 'application/json',
  Authorization: `Bearer ${bridgeToken}`,
};

async function detectLocalModels() {
  try {
    const headers = { Accept: 'application/json' };
    if (lmApiKey) headers.Authorization = `Bearer ${lmApiKey}`;
    const res = await fetch(`${lmBase}/v1/models`, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data?.data) ? data.data.map((m) => String(m?.id || '')).filter(Boolean).slice(0, 100) : [];
  } catch {
    return [];
  }
}

async function handleJob(job) {
  if (!job || !ALLOWED_PATHS.has(job.path)) {
    await fetch(`${serverUrl}/api/local-bridge/agent/respond`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jobId: job?.jobId || 'unknown', status: 403, error: 'Ruta no permitida por el puente local.' }),
    }).catch(() => {});
    return;
  }

  const localHeaders = { 'Content-Type': 'application/json' };
  const effectiveKey = lmApiKey || (typeof job.apiKey === 'string' ? job.apiKey.trim() : '');
  if (effectiveKey) {
    localHeaders.Authorization = `Bearer ${effectiveKey}`;
  }

  if (job.kind === 'chat_stream') {
    try {
      const res = await fetch(`${lmBase}${job.path}`, {
        method: 'POST',
        headers: { ...localHeaders, Accept: 'text/event-stream' },
        body: JSON.stringify(job.body || {}),
        redirect: 'manual',
      });
      if (res.status >= 300 && res.status < 400) {
        throw new Error('Redirección HTTP bloqueada en LM Studio local.');
      }
      if (!res.ok || !res.body) {
        const text = await res.text().catch(() => '');
        throw new Error(`LM Studio devolvió HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        if (chunk) {
          await fetch(`${serverUrl}/api/local-bridge/agent/stream`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({ jobId: job.jobId, chunk }),
          });
        }
      }
      await fetch(`${serverUrl}/api/local-bridge/agent/stream`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ jobId: job.jobId, done: true }),
      });
    } catch (err) {
      await fetch(`${serverUrl}/api/local-bridge/agent/stream`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ jobId: job.jobId, error: err instanceof Error ? err.message : String(err) }),
      }).catch(() => {});
    }
    return;
  }

  try {
    const res = await fetch(`${lmBase}${job.path}`, {
      method: job.method === 'GET' ? 'GET' : 'POST',
      headers: localHeaders,
      ...(job.method === 'POST' ? { body: JSON.stringify(job.body || {}) } : {}),
      redirect: 'manual',
    });
    if (res.status >= 300 && res.status < 400) {
      throw new Error('Redirección HTTP bloqueada en LM Studio local.');
    }
    const text = await res.text();
    let parsedBody;
    try {
      parsedBody = text ? JSON.parse(text) : {};
    } catch {
      parsedBody = { raw: text.slice(0, 2000) };
    }
    await fetch(`${serverUrl}/api/local-bridge/agent/respond`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jobId: job.jobId, status: res.status, body: parsedBody }),
    });
  } catch (err) {
    await fetch(`${serverUrl}/api/local-bridge/agent/respond`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jobId: job.jobId, status: 502, error: err instanceof Error ? err.message : String(err) }),
    }).catch(() => {});
  }
}

async function main() {
  console.log(`[MINATO Bridge] Conectando ${lmBase}/v1 -> ${serverUrl} (sin abrir puertos entrantes)`);
  while (true) {
    try {
      const detectedModels = await detectLocalModels();
      const pollRes = await fetch(`${serverUrl}/api/local-bridge/agent/poll`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          targetPort: lmPort,
          lmStudioBaseUrl: `${lmBase}/v1`,
          detectedModels,
          waitMs: 10000,
        }),
        signal: AbortSignal.timeout(20000),
      });
      if (pollRes.status === 401) {
        console.error('[MINATO Bridge] Token rechazado, expirado o revocado. Finalizando.');
        process.exit(1);
      }
      if (!pollRes.ok) {
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      const data = await pollRes.json();
      if (data?.job) {
        await handleJob(data.job);
      }
    } catch {
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

main();
