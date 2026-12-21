import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  LocalLmBridgeManager,
} from '../server/localBridge.ts';
import {
  canProviderUseLoopback,
  detectRuntimeEnvironment,
  normalizeLmStudioEndpoint,
  validateLocalProviderUrl,
} from '../server/localProviderPolicy.ts';
import { safeFetch } from '../server/netGuard.ts';
import { ProviderRegistry } from '../server/providers.ts';

function startMockLmStudioServer(options?: {
  requireApiKey?: string;
  redirectTo?: string;
}): Promise<{
  server: http.Server;
  port: number;
  baseUrl: string;
  lastAuthHeader: () => string | undefined;
}> {
  let lastAuth: string | undefined;
  const server = http.createServer((req, res) => {
    lastAuth = req.headers.authorization;
    if (options?.redirectTo) {
      res.writeHead(302, { Location: options.redirectTo });
      res.end();
      return;
    }
    if (options?.requireApiKey && req.headers.authorization !== `Bearer ${options.requireApiKey}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid local API key' } }));
      return;
    }
    if (req.url === '/v1/models' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'qwen2.5-coder-7b-instruct', object: 'model' },
            { id: 'llama-3.2-3b-instruct', object: 'model' },
          ],
        })
      );
      return;
    }
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}') as { model?: string; stream?: boolean };
        if (parsed.stream) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hola ' } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `desde ${parsed.model}` } }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-local-1',
            model: parsed.model || 'local-model',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: `OK [${parsed.model}]` },
              },
            ],
          })
        );
      });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        server,
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        lastAuthHeader: () => lastAuth,
      });
    });
  });
}

describe('LM Studio local provider integration & SSRF-safe policy', () => {
  const prevEnv = process.env.MINATO_RUNTIME_ENV;
  let tmpDir: string;
  let openServers: http.Server[] = [];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-lmstudio-test-'));
    process.env.MINATO_RUNTIME_ENV = 'local_machine';
  });

  afterEach(async () => {
    if (prevEnv === undefined) delete process.env.MINATO_RUNTIME_ENV;
    else process.env.MINATO_RUNTIME_ENV = prevEnv;
    for (const s of openServers) {
      await new Promise<void>((r) => s.close(() => r()));
    }
    openServers = [];
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('validates allowed LM Studio local URLs and rejects malicious, internal, or remote-spoofed URLs', () => {
    expect(validateLocalProviderUrl('http://127.0.0.1:1234/v1', 'lm_studio')).toBe('http://127.0.0.1:1234/v1');
    expect(validateLocalProviderUrl('http://localhost:1234/v1', 'lm_studio')).toBe('http://localhost:1234/v1');
    expect(validateLocalProviderUrl('http://127.0.0.1:5678/v1/chat/completions', 'lm_studio')).toBe(
      'http://127.0.0.1:5678/v1/chat/completions'
    );
    expect(normalizeLmStudioEndpoint('http://127.0.0.1:1234/v1', 'models')).toBe(
      'http://127.0.0.1:1234/v1/models'
    );
    expect(normalizeLmStudioEndpoint('http://localhost:1234/v1', 'chat')).toBe(
      'http://localhost:1234/v1/chat/completions'
    );

    // Reject non-loopback, metadata, internal service ports, bad paths, creds, query, traversal, https
    expect(() => validateLocalProviderUrl('http://169.254.169.254/v1', 'lm_studio')).toThrow();
    expect(() => validateLocalProviderUrl('http://192.168.1.25:1234/v1', 'lm_studio')).toThrow();
    expect(() => validateLocalProviderUrl('http://10.0.0.5:1234/v1', 'lm_studio')).toThrow();
    expect(() => validateLocalProviderUrl('http://0.0.0.0:1234/v1', 'lm_studio')).toThrow();
    expect(() => validateLocalProviderUrl('http://127.0.0.1:6379/v1', 'lm_studio')).toThrow();
    expect(() => validateLocalProviderUrl('http://127.0.0.1:5432/v1', 'lm_studio')).toThrow();
    expect(() => validateLocalProviderUrl('http://127.0.0.1:3000/v1', 'lm_studio')).toThrow();
    expect(() => validateLocalProviderUrl('http://127.0.0.1:1234/admin', 'lm_studio')).toThrow();
    expect(() => validateLocalProviderUrl('http://user:pass@127.0.0.1:1234/v1', 'lm_studio')).toThrow();
    expect(() => validateLocalProviderUrl('http://127.0.0.1:1234/v1/models?x=1', 'lm_studio')).toThrow();
    expect(() => validateLocalProviderUrl('http://127.0.0.1:1234/v1/../admin', 'lm_studio')).toThrow();
    expect(() => validateLocalProviderUrl('https://127.0.0.1:1234/v1', 'lm_studio')).toThrow();

    // Remote providers MUST NEVER inherit loopback exception
    expect(canProviderUseLoopback('Groq', 'openai_compatible', 'http://127.0.0.1:1234/v1/chat/completions')).toBe(false);
    expect(canProviderUseLoopback('OpenRouter', 'lm_studio', 'http://127.0.0.1:1234/v1/chat/completions')).toBe(false);
    expect(canProviderUseLoopback('Custom Remote', 'openai_compatible', 'http://127.0.0.1:9999/v1/chat/completions')).toBe(false);
    expect(canProviderUseLoopback('LM Studio', 'lm_studio', 'http://127.0.0.1:1234/v1')).toBe(true);
  });

  it('keeps safeFetch fail-closed by default for loopback URLs', async () => {
    await expect(safeFetch('http://127.0.0.1:1234/v1/models')).rejects.toThrow(/loopback/i);
  });

  it('connects to local LM Studio (models, selection, testConnection, chat, SSE stream, and optional auth)', async () => {
    const mock = await startMockLmStudioServer();
    openServers.push(mock.server);

    const registry = new ProviderRegistry(undefined, tmpDir);
    registry.upsert(
      'LM Studio',
      {
        type: 'lm_studio',
        url: `${mock.baseUrl}/v1`,
        model: 'qwen2.5-coder-7b-instruct',
        key: '',
        enabled: true,
        priority: 5,
      },
      'local-user'
    );

    // Block remote provider attempting to register loopback
    expect(() =>
      registry.upsert(
        'Groq',
        {
          type: 'openai_compatible',
          url: `${mock.baseUrl}/v1/chat/completions`,
          model: 'openai/gpt-oss-120b',
          key: 'gsk_fake',
          enabled: true,
          priority: 10,
        },
        'local-user'
      )
    ).toThrow(/loopback/i);

    const pub = registry.listPublic('local-user').find((p) => p.name === 'LM Studio');
    expect(pub?.isLocal).toBe(true);
    expect(pub?.localConnectionMode).toBe('direct_loopback');
    expect(registry.availableProviders('local-user')).toContain('LM Studio');

    // Discover real models
    const models = await registry.listAvailableModels('LM Studio', {
      type: 'lm_studio',
      url: `${mock.baseUrl}/v1`,
      ownerUid: 'local-user',
    });
    expect([...models].sort()).toEqual([
      'llama-3.2-3b-instruct',
      'qwen2.5-coder-7b-instruct',
    ]);

    // Test connection
    const testRes = await registry.testConnection('LM Studio', {
      type: 'lm_studio',
      url: `${mock.baseUrl}/v1`,
      model: 'qwen2.5-coder-7b-instruct',
      ownerUid: 'local-user',
    });
    expect(testRes.response).toContain('OK [qwen2.5-coder-7b-instruct]');

    // Non-streaming chat via ProviderRegistry.ask (used by Chat Global & Multi-Agent)
    const askRes = await registry.ask(
      [{ role: 'user', content: 'Hola' }],
      'LM Studio',
      { ownerUid: 'local-user', allowProviderFallback: false }
    );
    expect(askRes.provider).toBe('LM Studio');
    expect(askRes.response).toContain('OK [qwen2.5-coder-7b-instruct]');

    // Streaming SSE
    const chunks: string[] = [];
    for await (const ev of registry.askStream(
      [{ role: 'user', content: 'Hola stream' }],
      'LM Studio',
      { ownerUid: 'local-user', allowProviderFallback: false }
    )) {
      if (ev.event === 'chunk' && ev.delta) chunks.push(ev.delta);
    }
    expect(chunks.join('')).toBe('Hola desde qwen2.5-coder-7b-instruct');

    // Optional API key forwarded cleanly when LM Studio auth is enabled
    const authMock = await startMockLmStudioServer({ requireApiKey: 'lm-local-secret-123' });
    openServers.push(authMock.server);
    const authRes = await registry.testConnection('LM Studio', {
      type: 'lm_studio',
      url: `${authMock.baseUrl}/v1`,
      model: 'llama-3.2-3b-instruct',
      key: 'lm-local-secret-123',
      ownerUid: 'local-user',
    });
    expect(authRes.response).toContain('OK [llama-3.2-3b-instruct]');
    expect(authMock.lastAuthHeader()).toBe('Bearer lm-local-secret-123');
  });

  it('rejects HTTP redirects from a local endpoint attempting SSRF to metadata IP', async () => {
    const redirMock = await startMockLmStudioServer({
      redirectTo: 'http://169.254.169.254/latest/meta-data/',
    });
    openServers.push(redirMock.server);
    const registry = new ProviderRegistry(undefined, tmpDir);

    await expect(
      registry.testConnection('LM Studio', {
        type: 'lm_studio',
        url: `${redirMock.baseUrl}/v1`,
        model: 'local-model',
        ownerUid: 'redir-user',
      })
    ).rejects.toThrow(/redirección|bloqueada/i);
  });

  it('detects Cloud Run runtime honestly and supports full authenticated local bridge roundtrip', async () => {
    process.env.MINATO_RUNTIME_ENV = 'cloud_run';
    expect(detectRuntimeEnvironment().isRemoteCloud).toBe(true);

    const bridge = new LocalLmBridgeManager();
    const registry = new ProviderRegistry(undefined, tmpDir);
    registry.setLocalBridge(bridge);

    registry.upsert(
      'LM Studio',
      {
        type: 'lm_studio',
        url: 'http://127.0.0.1:1234/v1',
        model: 'qwen2.5-coder-7b-instruct',
        key: '',
        enabled: true,
        priority: 5,
      },
      'cloud-user'
    );

    // Without bridge: MUST honestly report bridge_required and NOT appear available
    expect(registry.availableProviders('cloud-user')).not.toContain('LM Studio');
    const pubDisconnected = registry.listPublic('cloud-user').find((p) => p.name === 'LM Studio');
    expect(pubDisconnected?.localConnectionMode).toBe('bridge_required');
    expect(pubDisconnected?.configured).toBe(false);
    await expect(
      registry.testConnection('LM Studio', {
        type: 'lm_studio',
        url: 'http://127.0.0.1:1234/v1',
        model: 'qwen2.5-coder-7b-instruct',
        ownerUid: 'cloud-user',
      })
    ).rejects.toThrow(/Cloud Run/i);

    // Create authenticated bridge session (plaintext token returned once, not exposed in status)
    const sess = bridge.createSession('cloud-user', { label: 'Mi PC', targetPort: 1234 });
    expect(sess.bridgeToken.startsWith('mlmb_')).toBe(true);
    expect(JSON.stringify(bridge.getStatus('cloud-user'))).not.toContain(sess.bridgeToken);
    expect(bridge.authenticateBearerToken('Bearer invalid_token')).toBeNull();

    const authSess = bridge.authenticateBearerToken(`Bearer ${sess.bridgeToken}`);
    expect(authSess?.ownerUid).toBe('cloud-user');
    bridge.recordHeartbeat(authSess!, {
      targetPort: 1234,
      lmStudioBaseUrl: 'http://127.0.0.1:1234/v1',
      detectedModels: ['qwen2.5-coder-7b-instruct'],
    });

    // Now LM Studio IS connected & available exclusively for cloud-user (isolated from other users!)
    expect(registry.availableProviders('cloud-user')).toContain('LM Studio');
    expect(registry.availableProviders('other-user')).not.toContain('LM Studio');

    // Models via bridge
    const modelsPromise = registry.listAvailableModels('LM Studio', {
      type: 'lm_studio',
      url: 'http://127.0.0.1:1234/v1',
      ownerUid: 'cloud-user',
    });
    const modelJob = await bridge.pollNextJob(sess.sessionId, 500);
    expect(modelJob?.path).toBe('/v1/models');
    bridge.submitResponse(sess.sessionId, {
      jobId: modelJob!.jobId,
      status: 200,
      body: { data: [{ id: 'qwen2.5-coder-7b-instruct' }] },
    });
    expect(await modelsPromise).toEqual(['qwen2.5-coder-7b-instruct']);

    // Non-streaming chat via bridge
    const askPromise = registry.ask(
      [{ role: 'user', content: 'Hola nube' }],
      'LM Studio',
      { ownerUid: 'cloud-user', allowProviderFallback: false }
    );
    const chatJob = await bridge.pollNextJob(sess.sessionId, 500);
    expect(chatJob?.path).toBe('/v1/chat/completions');
    bridge.submitResponse(sess.sessionId, {
      jobId: chatJob!.jobId,
      status: 200,
      body: { choices: [{ message: { content: 'Respuesta real vía puente' } }] },
    });
    const askOut = await askPromise;
    expect(askOut.response).toBe('Respuesta real vía puente');

    // SSE streaming via bridge
    const streamChunks: string[] = [];
    const streamTask = (async () => {
      for await (const ev of registry.askStream(
        [{ role: 'user', content: 'Stream' }],
        'LM Studio',
        { ownerUid: 'cloud-user', allowProviderFallback: false }
      )) {
        if (ev.event === 'chunk' && ev.delta) streamChunks.push(ev.delta);
      }
    })();
    const streamJob = await bridge.pollNextJob(sess.sessionId, 500);
    expect(streamJob?.kind).toBe('chat_stream');
    bridge.submitStreamChunk(sess.sessionId, {
      jobId: streamJob!.jobId,
      chunk: `data: ${JSON.stringify({ choices: [{ delta: { content: 'A' } }] })}\n\n`,
    });
    bridge.submitStreamChunk(sess.sessionId, {
      jobId: streamJob!.jobId,
      chunk: `data: ${JSON.stringify({ choices: [{ delta: { content: 'B' } }] })}\n\ndata: [DONE]\n\n`,
      done: true,
    });
    await streamTask;
    expect(streamChunks.join('')).toBe('AB');

    // Revocation disconnects immediately
    expect(bridge.revokeAllForUser('cloud-user')).toBe(1);
    expect(bridge.authenticateBearerToken(`Bearer ${sess.bridgeToken}`)).toBeNull();
    expect(registry.availableProviders('cloud-user')).not.toContain('LM Studio');
  });
});
