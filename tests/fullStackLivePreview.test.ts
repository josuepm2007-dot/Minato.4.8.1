import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildUnifiedPreviewDiagnostic,
  classifyPreviewError,
  type PreviewDiagnosticCategory,
} from '../server/capabilities/livePreviewValidator.ts';
import {
  auditProjectFirebaseConfig,
  detectProjectArchitecture,
} from '../server/capabilities/previewArchitectureDetector.ts';
import {
  buildSafeBackendEnv,
  isPortAllowedForPreview,
  previewBackendRunner,
} from '../server/capabilities/previewBackendRunner.ts';
import {
  attachPreviewBackendWsProxy,
  createLivePreviewMiddleware,
  createLiveStudioRouter,
} from '../server/routes/liveStudio.ts';
import { WorkspaceManager } from '../server/workspace.ts';

function getAuthHeaders(uid = 'owner-a'): Record<string, string> {
  return { 'x-test-uid': uid };
}

describe('Full-Stack Live Preview Evolution', () => {
  const tempDirs: string[] = [];
  const servers: http.Server[] = [];
  const startedBackends: Array<{ ownerUid: string; projectPath: string }> = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function startTestHost(projectDir: string, defaultUid = 'owner-a') {
    const ws = new WorkspaceManager();
    ws.authorizeProject(projectDir);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const uid =
        typeof req.headers['x-test-uid'] === 'string'
          ? req.headers['x-test-uid']
          : defaultUid;
      (req as express.Request & { authUser?: { uid: string } }).authUser = { uid };
      next();
    });
    app.use('/api/live-studio', createLiveStudioRouter(ws));
    app.use('/live-preview', createLivePreviewMiddleware(ws));
    const server = http.createServer(app);
    attachPreviewBackendWsProxy(server, ws);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    return { server, port, ws };
  }

  async function isTcpOpen(port: number): Promise<boolean> {
    return await new Promise<boolean>((resolve) => {
      const sock = net.connect({ host: '127.0.0.1', port });
      const done = (ok: boolean) => {
        sock.destroy();
        resolve(ok);
      };
      sock.setTimeout(300);
      sock.on('connect', () => done(true));
      sock.on('error', () => done(false));
      sock.on('timeout', () => done(false));
    });
  }

  afterEach(async () => {
    while (startedBackends.length > 0) {
      const b = startedBackends.pop()!;
      await previewBackendRunner.stop(b.ownerUid, b.projectPath).catch(() => {});
    }
    while (servers.length > 0) {
      const s = servers.pop()!;
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    while (tempDirs.length > 0) {
      const d = tempDirs.pop()!;
      if (fs.existsSync(d)) {
        fs.rmSync(d, { recursive: true, force: true });
      }
    }
  });

  it('detects frontend, backend, fullstack architectures and audits Firebase config accurately', () => {
    // 1. Simple Frontend HTML/JS
    const feDir = makeTempDir('minato-arch-fe-');
    fs.writeFileSync(path.join(feDir, 'index.html'), '<html><body><div id="root"></div></body></html>');
    const feReport = detectProjectArchitecture(feDir);
    expect(feReport.kind).toBe('frontend');
    expect(feReport.hasFrontendEntry).toBe(true);
    expect(feReport.hasBackendEntry).toBe(false);
    expect(feReport.firebase.status).toBe('not-used');

    // 2. Express/Node Backend
    const beDir = makeTempDir('minato-arch-be-');
    fs.writeFileSync(
      path.join(beDir, 'package.json'),
      JSON.stringify({ name: 'demo-api', type: 'module', dependencies: { express: '^4.21.0' } })
    );
    fs.writeFileSync(
      path.join(beDir, 'server.js'),
      `import express from 'express'; const app = express(); app.get('/api/ping', (req,res)=>res.json({ok:true})); app.listen(process.env.PORT || 4000);`
    );
    const beReport = detectProjectArchitecture(beDir);
    expect(beReport.kind).toBe('backend');
    expect(beReport.hasBackendEntry).toBe(true);
    expect(beReport.stack).toContain('express');
    expect(beReport.apiRoutesDetected.some((r) => r.includes('/api/ping'))).toBe(true);

    // 3. Fullstack React + Vite + Express + WebSocket + Firebase (with duplicate init & misleading offline log)
    const fsDir = makeTempDir('minato-arch-fs-');
    fs.mkdirSync(path.join(fsDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(fsDir, 'package.json'),
      JSON.stringify({
        name: 'demo-fullstack',
        type: 'module',
        dependencies: {
          react: '^19.0.0',
          express: '^4.21.0',
          firebase: '^13.5.0',
          ws: '^8.18.0',
        },
        devDependencies: { vite: '^6.0.0' },
      })
    );
    fs.writeFileSync(path.join(fsDir, 'index.html'), '<html><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>');
    fs.writeFileSync(
      path.join(fsDir, 'firebase-applet-config.json'),
      JSON.stringify({
        projectId: 'demo-proj',
        authDomain: 'demo-proj.firebaseapp.com',
        firestoreDatabaseId: 'demo-db',
        apiKey: 'AIzaSyFakePlaceholderForUnitTestOnly0000',
        appId: '1:123:web:abc',
        messagingSenderId: '123',
      })
    );
    fs.writeFileSync(
      path.join(fsDir, 'src', 'firebase.ts'),
      `import { initializeApp } from 'firebase/app'; import { getFirestore } from 'firebase/firestore'; const a = initializeApp({}); const b = initializeApp({}, 'second'); const db = getFirestore(a); if (String(err).includes('the client is offline')) console.error('Please check your Firebase configuration.');`
    );
    fs.writeFileSync(
      path.join(fsDir, 'server.js'),
      `import http from 'node:http'; import { WebSocketServer } from 'ws'; const s = http.createServer(); new WebSocketServer({ server: s }); s.listen(process.env.PORT || 4001);`
    );

    const fsReport = detectProjectArchitecture(fsDir);
    expect(fsReport.kind).toBe('fullstack');
    expect(fsReport.stack).toContain('react');
    expect(fsReport.stack).toContain('firebase');
    expect(fsReport.stack).toContain('websocket');
    expect(fsReport.firebase.status).toBe('duplicate-init');
    expect(fsReport.firebase.missingFirestoreDbId).toBe(true);
    expect(fsReport.firebase.hasMisleadingOfflineLog).toBe(true);

    const fbAudit = auditProjectFirebaseConfig(fsDir);
    expect(fbAudit.projectId).toBe('demo-proj');
    expect(fbAudit.initializeAppCount).toBe(2);
  });

  it('classifies all 17 unified diagnostic categories accurately', () => {
    const cases: Array<[string, PreviewDiagnosticCategory]> = [
      ['Unexpected token } in JSON at position 12', 'json_invalid'],
      ['La dependencia "some-missing-pkg" no está instalada en el proyecto', 'missing_dependency'],
      ['Expected ";" but found "const" in transform', 'compile_error'],
      ['TypeError: El especificador "firebase/app" era un especificador básico, pero no se reasignó a nada.', 'module_resolution_error'],
      ['Cannot read properties of undefined (reading "appendChild")', 'missing_container'],
      ['Error al montar el componente raíz React createRoot', 'mount_error'],
      ['Multiple instances of Three.js being imported.', 'dependency_conflict'],
      ['Backend exited before becoming ready (code 1)', 'backend_start_error'],
      ['ECONNREFUSED 127.0.0.1:41234', 'backend_connection_error'],
      ['FirebaseError: auth/invalid-api-key', 'firebase_config_error'],
      ['FirebaseError: auth/unauthorized-domain', 'firebase_auth_error'],
      ['@firebase/firestore: WebChannelConnection RPC Listen stream transport errored.', 'firestore_connection_error'],
      ['@firebase/firestore: Could not reach Cloud Firestore backend. Backend didn\'t respond within 10 seconds.', 'firestore_connection_error'],
      ['Please check your Firebase configuration.', 'firestore_connection_error'],
      ['No se pudo cargar recurso: https://apis.google.com/js/api.js?onload=__iframefcb354157 (SCRIPT)', 'google_api_load_error'],
      ['Failed to fetch resource due to CORS policy', 'network_error'],
      ['Refused to load the script because it violates Content Security Policy directive', 'csp_error'],
      ['SecurityError: Blocked a frame with origin "null" from accessing a cross-origin frame', 'sandbox_error'],
      ['ReferenceError: fooBar is not defined', 'runtime_error'],
    ];

    for (const [message, expected] of cases) {
      expect(classifyPreviewError(message)).toBe(expected);
      const diag = buildUnifiedPreviewDiagnostic(message, { component: 'test-suite' });
      expect(diag.category).toBe(expected);
      expect(diag.component).toBe('test-suite');
      expect(diag.probableCause.length).toBeGreaterThan(5);
      expect(diag.suggestion.length).toBeGreaterThan(5);
      expect(diag.severity).toMatch(/^(critical|error|warning|info)$/);
      expect(diag.status).toMatch(/^(open|external-blocked|resolved)$/);
    }
  });

  it('enforces backend runner security: scrubs secrets, blocks reserved ports, refuses engine root, redacts logs', async () => {
    expect(isPortAllowedForPreview(3000)).toBe(false);
    expect(isPortAllowedForPreview(3001)).toBe(false);
    expect(isPortAllowedForPreview(5173)).toBe(false);
    expect(isPortAllowedForPreview(80)).toBe(false);
    expect(isPortAllowedForPreview(41234)).toBe(true);

    const prevGemini = process.env.GEMINI_API_KEY;
    const prevVault = process.env.MINATO_VAULT_SECRET;
    process.env.GEMINI_API_KEY = 'AIzaSyTESTSECRETKEY123456789012345678';
    process.env.MINATO_VAULT_SECRET = 'super-secret-vault-value';
    try {
      const safeEnv = buildSafeBackendEnv(42123, '/tmp/fake-sandbox');
      expect(safeEnv.GEMINI_API_KEY).toBeUndefined();
      expect(safeEnv.MINATO_VAULT_SECRET).toBeUndefined();
      expect(safeEnv.HOST).toBe('127.0.0.1');
      expect(safeEnv.PORT).toBe('42123');
      expect(safeEnv.MINATO_PREVIEW_SANDBOX).toBe('1');
      expect(safeEnv.HOME).toBe('/tmp/fake-sandbox');
    } finally {
      if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGemini;
      if (prevVault === undefined) delete process.env.MINATO_VAULT_SECRET;
      else process.env.MINATO_VAULT_SECRET = prevVault;
    }

    // Refuse running host engine root itself
    const rootAttempt = await previewBackendRunner.start('owner-a', process.cwd());
    expect(rootAttempt.state).toBe('blocked');

    // Start a backend that logs fake secrets and verify redaction
    const dir = makeTempDir('minato-redact-be-');
    fs.writeFileSync(
      path.join(dir, 'server.js'),
      `
import http from 'node:http';
console.log('leak1=' + 'AIzaSyFakeKeyValue12345678901234567890');
console.log('leak2=' + 'sk-fakeSecretOpenAiKey1234567890');
console.log('envCheck=' + String(process.env.MINATO_VAULT_SECRET || 'EMPTY'));
const srv = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, vaultEnv: process.env.MINATO_VAULT_SECRET || null }));
});
srv.listen(Number(process.env.PORT), '127.0.0.1', () => console.log('ready'));
`
    );
    startedBackends.push({ ownerUid: 'owner-a', projectPath: dir });
    const started = await previewBackendRunner.start('owner-a', dir);
    expect(started.state).toBe('running');
    expect(started.port).toBeDefined();
    expect(isPortAllowedForPreview(started.port!)).toBe(true);

    const logs = previewBackendRunner.getLogs('owner-a', dir, 50).map((l) => l.text).join('\n');
    expect(logs).not.toContain('AIzaSyFakeKeyValue12345678901234567890');
    expect(logs).not.toContain('sk-fakeSecretOpenAiKey1234567890');
    expect(logs).toContain('[REDACTED]');
    expect(logs).toContain('envCheck=EMPTY');
  });

  it('runs a full-stack project with isolated HTTP proxy, WebSocket proxy, CSP headers, 503 when stopped, and owner isolation', async () => {
    const dir = makeTempDir('minato-fullstack-e2e-');
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'fullstack-e2e',
        type: 'module',
        dependencies: {},
      })
    );
    fs.writeFileSync(
      path.join(dir, 'index.html'),
      `<!doctype html><html><head><title>FS</title></head><body><div id="root">OK</div></body></html>`
    );
    // Pure Node HTTP + RFC 6455 WebSocket echo backend (no extra deps needed)
    fs.writeFileSync(
      path.join(dir, 'server.js'),
      `
import http from 'node:http';
import crypto from 'node:crypto';
const server = http.createServer((req, res) => {
  if (req.url?.startsWith('/api/hello')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'hola-desde-backend-aislado', path: req.url }));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'not-found' }));
});
server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) return socket.destroy();
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\\r\\n' +
    'Upgrade: websocket\\r\\n' +
    'Connection: Upgrade\\r\\n' +
    'Sec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n'
  );
  socket.write('WS-PROXY-OK');
  socket.end();
});
server.listen(Number(process.env.PORT), '127.0.0.1', () => console.log('listening'));
`
    );

    const { port } = await startTestHost(dir, 'owner-a');
    startedBackends.push({ ownerUid: 'owner-a', projectPath: dir });

    // 1. Obtain preview token & check CSP headers
    const tokRes = await fetch(`http://127.0.0.1:${port}/api/live-studio/preview-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders('owner-a') },
      body: JSON.stringify({ entry: 'index.html' }),
    });
    expect(tokRes.status).toBe(200);
    const tokData = (await tokRes.json()) as { previewUrl: string; bridgeNonce: string };
    const tokenPrefix = tokData.previewUrl.replace(/index\.html.*$/, '');

    const htmlRes = await fetch(`http://127.0.0.1:${port}${tokData.previewUrl}`);
    expect(htmlRes.status).toBe(200);
    const csp = htmlRes.headers.get('content-security-policy') || '';
    expect(csp).toContain("script-src");
    expect(csp).toContain("https://apis.google.com");
    expect(csp).toContain("https://www.gstatic.com");
    expect(csp).toContain("https://accounts.google.com");
    expect(csp).toContain("frame-src");
    expect(csp).toContain("https://*.firebaseapp.com");
    expect(csp).toContain("connect-src");
    expect(csp).toContain("https://*.googleapis.com");

    // 2. When backend is stopped, /__api proxy returns structured 503 backend_connection_error
    const stoppedRes = await fetch(`http://127.0.0.1:${port}${tokenPrefix}__api/hello`);
    expect(stoppedRes.status).toBe(503);
    const stoppedJson = (await stoppedRes.json()) as { category?: string };
    expect(stoppedJson.category).toBe('backend_connection_error');

    // 3. Start backend via API
    const startRes = await fetch(`http://127.0.0.1:${port}/api/live-studio/backend/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders('owner-a') },
      body: JSON.stringify({}),
    });
    expect(startRes.status).toBe(200);
    const startJson = (await startRes.json()) as { backend: { state: string; port: number } };
    expect(startJson.backend.state).toBe('running');
    const backendPort = startJson.backend.port;
    expect(backendPort).not.toBe(port);
    expect(backendPort).not.toBe(3000);

    // 4. Proxy HTTP request to isolated backend
    const apiRes = await fetch(`http://127.0.0.1:${port}${tokenPrefix}__api/hello?test=1`);
    expect(apiRes.status).toBe(200);
    const apiJson = (await apiRes.json()) as { message: string; path: string };
    expect(apiJson.message).toBe('hola-desde-backend-aislado');
    expect(apiJson.path).toBe('/api/hello?test=1');

    // 5. Proxy WebSocket upgrade through attachPreviewBackendWsProxy
    const wsPayload = await new Promise<string>((resolve, reject) => {
      const sock = net.connect({ host: '127.0.0.1', port }, () => {
        sock.write(
          `GET ${tokenPrefix}__ws/live HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${port}\r\n` +
            `Upgrade: websocket\r\n` +
            `Connection: Upgrade\r\n` +
            `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
            `Sec-WebSocket-Version: 13\r\n\r\n`
        );
      });
      let acc = '';
      sock.on('data', (buf) => {
        acc += buf.toString('utf8');
        if (acc.includes('WS-PROXY-OK')) {
          sock.destroy();
          resolve(acc);
        }
      });
      sock.setTimeout(3000, () => {
        sock.destroy();
        reject(new Error(`WS timeout; got: ${acc}`));
      });
      sock.on('error', reject);
    });
    expect(wsPayload).toContain('101 Switching Protocols');
    expect(wsPayload).toContain('WS-PROXY-OK');

    // 6. Stop backend and verify port is actually closed
    const stopRes = await fetch(`http://127.0.0.1:${port}/api/live-studio/backend/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders('owner-a') },
      body: JSON.stringify({}),
    });
    expect(stopRes.status).toBe(200);
    expect(await isTcpOpen(backendPort)).toBe(false);

    // 7. Backend that crashes immediately reports backend_start_error state='error' with exitCode 2
    const badDir = makeTempDir('minato-bad-be-');
    fs.writeFileSync(
      path.join(badDir, 'package.json'),
      JSON.stringify({ name: 'bad-be', type: 'module', dependencies: {} })
    );
    fs.writeFileSync(
      path.join(badDir, 'server.js'),
      `import http from 'node:http'; http.createServer(()=>{}); console.error('boom-init'); process.exit(2);`
    );
    startedBackends.push({ ownerUid: 'owner-a', projectPath: badDir });
    const badRes = await previewBackendRunner.start('owner-a', badDir);
    expect(badRes.state).toBe('error');
    expect(badRes.exitCode).toBe(2);
  });
});
