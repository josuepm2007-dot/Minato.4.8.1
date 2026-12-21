import { execFile } from 'node:child_process';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentTools } from '../server/agent.ts';
import { MinatoEngineeringCore } from '../server/engineering/core.ts';
import { UploadAnalyzerStore } from '../server/fileAnalyzer.ts';
import { GlobalOrchestrator, type GlobalChatEvent } from '../server/orchestrator.ts';
import { ProviderRegistry } from '../server/providers.ts';
import { createGlobalChatRouter } from '../server/routes/globalChat.ts';
import {
  createLivePreviewMiddleware,
  createLiveStudioRouter,
} from '../server/routes/liveStudio.ts';
import {
  CSRF_COOKIE_NAME,
  issueSessionToken,
  requireApiSession,
  SESSION_COOKIE_NAME,
} from '../server/security.ts';
import { StudioStore } from '../server/studioStore.ts';
import { UsageTracker } from '../server/usageTracker.ts';
import { SANDBOX_ROOT, WorkspaceManager } from '../server/workspace.ts';

const execFileAsync = promisify(execFile);

function createUniversalHarness() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-e2e-data-'));
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-e2e-ws-'));
  const prevData = process.env.MINATO_DATA_DIR;
  process.env.MINATO_DATA_DIR = dataDir;

  const tracker = new UsageTracker(dataDir);
  const providers = new ProviderRegistry(tracker);
  const studioStore = new StudioStore(dataDir);
  const ws = new WorkspaceManager();
  ws.authorizeProject(wsDir);
  const uploadStore = new UploadAnalyzerStore();
  const engineering = new MinatoEngineeringCore(dataDir);
  const orchestrator = new GlobalOrchestrator(
    providers,
    studioStore,
    ws,
    uploadStore,
    tracker,
    undefined,
    { engineering }
  );

  return {
    dataDir,
    wsDir,
    tracker,
    providers,
    studioStore,
    ws,
    engineering,
    orchestrator,
    cleanup: () => {
      if (prevData === undefined) delete process.env.MINATO_DATA_DIR;
      else process.env.MINATO_DATA_DIR = prevData;
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    },
  };
}

function jsonChatResponse(content: string) {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content } }],
      usage: { prompt_tokens: 40, completion_tokens: 80, total_tokens: 120 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

describe('MINATO UNLIMITED — 3 Universal End-to-End Executions from Chat Global', () => {
  let dnsSpy: ReturnType<typeof vi.spyOn>;
  let origFetch: typeof globalThis.fetch;

  beforeEach(() => {
    dnsSpy = vi
      .spyOn(dns, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    origFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    dnsSpy.mockRestore();
  });

  it('E2E Test A: Enterprise Web App (Frontend + Backend + Persistence + Anti-Truncation + Executed Tests)', async () => {
    const h = createUniversalHarness();
    let continuationCalled = false;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('127.0.0.1') || url.includes('localhost')) {
        return origFetch(input, init);
      }

      const bodyStr = String(init?.body || '');
      let reply = 'Análisis empresarial y verificación de cumplimiento completados.';

      if (bodyStr.includes('Devuelve SOLO JSON válido')) {
        reply = JSON.stringify({
          plan: 'Construir aplicación empresarial de inventario con capa de persistencia en disco, API validada, UI React y tests automatizados.',
          tasks: {},
          dependencies: {},
        });
      } else if (bodyStr.includes('CONTINUACIÓN OBLIGATORIA SIN TRUNCAMIENTO')) {
        continuationCalled = true;
        reply = `\`\`\`minato-actions\n${JSON.stringify({
          files: [
            {
              path: 'server/store.mjs',
              action: 'modify',
              content: `// MINATO_CONTINUATION_APPEND
    const order = {
      id: 'ord-' + (state.orders.length + 1),
      sku,
      qty,
      createdAt: new Date().toISOString(),
    };
    item.stock -= qty;
    state.orders.push(order);
    this.save(state);
    return { order, remainingStock: item.stock };
  }
}
`,
            },
          ],
        })}\n\`\`\``;
      } else if (bodyStr.includes('Backend Developer') && !bodyStr.includes('Full-Stack Developer')) {
        // Note: intentionally omit closing braces on server/store.mjs to prove real anti-truncation continuation
        reply = `Capa de persistencia e infraestructura backend implementadas.\n\`\`\`minato-actions\n${JSON.stringify({
          folders: ['server', 'src', 'tests'],
          files: [
            {
              path: 'package.json',
              action: 'create',
              content: JSON.stringify(
                {
                  name: 'enterprise-inventory-app',
                  type: 'module',
                  scripts: { test: 'node --test tests/' },
                  dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
                },
                null,
                2
              ),
            },
            {
              path: 'server/store.mjs',
              action: 'create',
              content: `import fs from 'node:fs';
import path from 'node:path';

export class InventoryStore {
  constructor(filePath) {
    this.filePath = filePath;
  }

  load() {
    if (!fs.existsSync(this.filePath)) {
      return { items: [{ sku: 'SKU-100', name: 'Servo Industrial', stock: 12 }], orders: [] };
    }
    return JSON.parse(fs.readFileSync(this.filePath, 'utf-8'));
  }

  save(state) {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify(state, null, 2), 'utf-8');
  }

  placeOrder(sku, qty) {
    if (!Number.isInteger(qty) || qty <= 0) {
      throw new Error('Cantidad invalida');
    }
    const state = this.load();
    const item = state.items.find((x) => x.sku === sku);
    if (!item || item.stock < qty) {
      throw new Error('Stock insuficiente');
    }
`,
            },
            {
              path: 'server/routes.mjs',
              action: 'create',
              content: `import { InventoryStore } from './store.mjs';

export function createInventoryHandlers(dataFile) {
  const store = new InventoryStore(dataFile);
  return {
    listInventory() {
      return store.load();
    },
    createOrder(payload) {
      return store.placeOrder(String(payload?.sku || ''), Number(payload?.qty || 0));
    },
  };
}
`,
            },
          ],
        })}\n\`\`\``;
      } else if (bodyStr.includes('Full-Stack Developer')) {
        reply = `Suite automatizada e integración de pruebas implementadas.\n\`\`\`minato-actions\n${JSON.stringify({
          folders: ['tests'],
          files: [
            {
              path: 'tests/enterprise.test.mjs',
              action: 'create',
              content: `import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInventoryHandlers } from '../server/routes.mjs';

test('persists inventory orders on disk and rejects invalid stock quantities', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inv-store-'));
  const dbPath = path.join(tmpDir, 'inventory.json');
  try {
    const api = createInventoryHandlers(dbPath);
    const created = api.createOrder({ sku: 'SKU-100', qty: 4 });
    assert.equal(created.remainingStock, 8);
    assert.equal(fs.existsSync(dbPath), true);

    const reloadedApi = createInventoryHandlers(dbPath);
    const snapshot = reloadedApi.listInventory();
    assert.equal(snapshot.orders.length, 1);
    assert.equal(snapshot.items[0].stock, 8);

    assert.throws(() => reloadedApi.createOrder({ sku: 'SKU-100', qty: 0 }), /Cantidad invalida/);
    assert.throws(() => reloadedApi.createOrder({ sku: 'SKU-100', qty: 99 }), /Stock insuficiente/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
`,
            },
          ],
        })}\n\`\`\``;
      } else if (bodyStr.includes('Frontend Developer')) {
        reply = `Interfaz React empresarial creada.\n\`\`\`minato-actions\n${JSON.stringify({
          files: [
            {
              path: 'index.html',
              action: 'create',
              content: `<!doctype html><html lang="es"><head><meta charset="UTF-8" /><title>Enterprise Inventory</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`,
            },
            {
              path: 'src/App.tsx',
              action: 'create',
              content: `import React, { useState } from 'react';

export function App() {
  const [sku, setSku] = useState('SKU-100');
  const [qty, setQty] = useState(1);
  return (
    <main>
      <h1>Panel Empresarial de Inventario y Órdenes</h1>
      <p>SKU activo: {sku} · Cantidad: {qty}</p>
      <button type="button" onClick={() => setQty((n) => n + 1)}>Incrementar</button>
      <button type="button" onClick={() => setSku('SKU-100')}>Restablecer SKU</button>
    </main>
  );
}
export default App;
`,
            },
            {
              path: 'src/main.tsx',
              action: 'create',
              content: `import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';

const rootEl = document.getElementById('root');
if (rootEl) createRoot(rootEl).render(<App />);
`,
            },
          ],
        })}\n\`\`\``;
      } else if (bodyStr.includes('Testing Specialist') || bodyStr.includes('QA Engineer')) {
        reply = 'Cobertura de persistencia en disco, rechazo de cantidades inválidas y flujo React revisados y listos para ejecución.';
      } else if (bodyStr.includes('MINATO ORQUESTADOR CENTRAL')) {
        reply = 'Aplicación empresarial entregada con frontend React, handlers backend, persistencia JSON en disco y tests aprobados.';
      }

      return jsonChatResponse(reply);
    }) as typeof fetch;

    try {
      const events: GlobalChatEvent[] = [];
      for await (const ev of h.orchestrator.runStream({
        instruction:
          'Construye una aplicación web empresarial de gestión de inventario y órdenes con frontend React, API backend REST, capa de persistencia en disco, auditoría de seguridad y pruebas automatizadas',
        agentIds: [],
        selectionScope: 'catalog',
        mode: 'rounds',
        coordinationMode: 'auto',
        allowWorkspaceWrite: true,
        maxRounds: 1,
        orchestratorProvider: 'Pollinations',
        projectPath: h.wsDir,
      })) {
        events.push(ev);
      }

      const done = events.find((e) => e.event === 'run_done');
      expect(done?.event).toBe('run_done');
      if (done?.event === 'run_done') {
        expect(done.run.status).toBe('completed');
        expect(continuationCalled).toBe(true);
        expect(done.run.touchedFiles).toContain('server/store.mjs');
        expect(done.run.touchedFiles).toContain('server/routes.mjs');
        expect(done.run.touchedFiles).toContain('src/App.tsx');
        expect(done.run.touchedFiles).toContain('tests/enterprise.test.mjs');

        // Verify connected capabilities inside Orchestrator & Registry
        const usedCaps = done.run.engineering?.usedCapabilityIds || [];
        expect(usedCaps).toContain('dependency_preflight');
        expect(usedCaps).toContain('incremental_module_builder');
        expect(usedCaps).toContain('truncation_detector');
        expect(usedCaps).toContain('cross_module_verifier');
        expect(usedCaps).toContain('quality_classification_gate');
        expect((h.engineering.capabilities.get('incremental_module_builder')?.usageCount || 0)).toBeGreaterThan(0);

        // Verify IncrementalBuildTracker manifest & Post-wave validation + executed real tests
        expect(done.run.engineering?.buildManifestSummary?.status).toBe('completed');
        expect(done.run.engineering?.buildManifestSummary?.verifiedCount).toBeGreaterThanOrEqual(5);
        expect(done.run.engineering?.validationSummary).toMatchObject({
          ok: true,
          crossModuleOk: true,
          testsExecuted: true,
          testsPassed: true,
        });

        // Re-run real tests directly via controlled AgentTools
        const tools = new AgentTools(h.wsDir);
        const testResult = await tools.runControlledAction('tests', true);
        expect(testResult.ok).toBe(true);
        expect(testResult.returncode).toBe(0);
      }
    } finally {
      h.cleanup();
    }
  }, 30_000);

  it('E2E Test B: Interactive 3D Experience (Three.js Navigation + Models + Autonomous Repair + Live Studio Preview)', async () => {
    const h = createUniversalHarness();
    let repairTriggered = false;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('127.0.0.1') || url.includes('localhost')) {
        return origFetch(input, init);
      }

      const bodyStr = String(init?.body || '');
      let reply = 'Arquitectura 3D y optimización WebGL revisadas.';

      if (bodyStr.includes('Devuelve SOLO JSON válido')) {
        reply = JSON.stringify({
          plan: 'Generar experiencia 3D interactiva Three.js con modelos procedurales, navegación orbital y controles HUD.',
          tasks: {},
          dependencies: {},
        });
      } else if (bodyStr.includes('REPARACIÓN AUTÓNOMA OBLIGATORIA')) {
        repairTriggered = true;
        reply = `Escena 3D reparada con limpieza de frame loop y WebGL disposal.\n\`\`\`minato-actions\n${JSON.stringify({
          files: [
            {
              path: 'src/scene.ts',
              action: 'modify',
              content: `import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { buildOrbitalStation } from './stationModel';

export function mountOrbitalScene(canvas: HTMLCanvasElement) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setSize(window.innerWidth, window.innerHeight);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.1, 500);
  camera.position.set(0, 4, 12);

  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  const station = buildOrbitalStation();
  scene.add(station);
  scene.add(new THREE.AmbientLight(0xffffff, 0.7));

  let rafId = 0;
  let speed = 1;
  const animate = () => {
    rafId = requestAnimationFrame(animate);
    station.rotation.y += 0.005 * speed;
    controls.update();
    renderer.render(scene, camera);
  };
  canvas.addEventListener('webglcontextlost', (e) => e.preventDefault());
  animate();

  return {
    setSpeed(next: number) { speed = next; },
    dispose() {
      cancelAnimationFrame(rafId);
      controls.dispose();
      renderer.dispose();
    },
  };
}
`,
            },
          ],
        })}\n\`\`\``;
      } else if (bodyStr.includes('Frontend Developer') || bodyStr.includes('UI/UX Designer')) {
        if (bodyStr.includes('Frontend Developer')) {
          // Intentionally emit requestAnimationFrame WITHOUT cancelAnimationFrame on initial write
          // so post-wave WebGL static validator triggers real autonomous repair loop!
          reply = `Escena 3D y modelos procedurales generados.\n\`\`\`minato-actions\n${JSON.stringify({
            folders: ['src'],
            files: [
              {
                path: 'package.json',
                action: 'create',
                content: JSON.stringify(
                  { name: 'orbital-3d-experience', dependencies: { three: '^0.187.0' } },
                  null,
                  2
                ),
              },
              {
                path: 'index.html',
                action: 'create',
                content: `<!doctype html><html lang="es"><head><meta charset="UTF-8" /><title>Orbital Station 3D</title></head><body><canvas id="scene-canvas"></canvas><div id="hud"><button id="speedBtn" type="button">2x Orbit</button></div><script type="module" src="/src/main.ts"></script></body></html>`,
              },
              {
                path: 'src/stationModel.ts',
                action: 'create',
                content: `import * as THREE from 'three';

export function buildOrbitalStation(): THREE.Group {
  const group = new THREE.Group();
  const core = new THREE.Mesh(
    new THREE.CylinderGeometry(1.1, 1.1, 3.6, 24),
    new THREE.MeshStandardMaterial({ color: 0x38bdf8, metalness: 0.6, roughness: 0.3 })
  );
  const ring = new THREE.Mesh(
    new THREE.TorusGeometry(2.6, 0.22, 16, 48),
    new THREE.MeshStandardMaterial({ color: 0xe2e8f0, metalness: 0.4, roughness: 0.4 })
  );
  ring.rotation.x = Math.PI / 2;
  group.add(core, ring);
  return group;
}
`,
              },
              {
                path: 'src/scene.ts',
                action: 'create',
                content: `import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { buildOrbitalStation } from './stationModel';

export function mountOrbitalScene(canvas: HTMLCanvasElement) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, 1.6, 0.1, 500);
  const controls = new OrbitControls(camera, canvas);
  const station = buildOrbitalStation();
  scene.add(station);
  const animate = () => {
    requestAnimationFrame(animate);
    controls.update();
    renderer.render(scene, camera);
  };
  animate();
  return { setSpeed(_next: number) {}, dispose() { renderer.dispose(); } };
}
`,
              },
              {
                path: 'src/main.ts',
                action: 'create',
                content: `import { mountOrbitalScene } from './scene';

const canvas = document.getElementById('scene-canvas') as HTMLCanvasElement | null;
if (canvas) {
  const ctrl = mountOrbitalScene(canvas);
  document.getElementById('speedBtn')?.addEventListener('click', () => ctrl.setSpeed(2));
}
`,
              },
            ],
          })}\n\`\`\``;
        }
      } else if (bodyStr.includes('MINATO ORQUESTADOR CENTRAL')) {
        reply = 'Experiencia 3D interactiva en Three.js construida, reparada automáticamente en validación WebGL y lista en Live Studio.';
      }

      return jsonChatResponse(reply);
    }) as typeof fetch;

    try {
      const events: GlobalChatEvent[] = [];
      for await (const ev of h.orchestrator.runStream({
        instruction:
          'Diseña y construye una experiencia web 3D interactiva en Three.js de una estación orbital con navegación OrbitControls, modelos procedurales y controles HUD en tiempo real',
        agentIds: [],
        selectionScope: 'catalog',
        mode: 'rounds',
        coordinationMode: 'auto',
        allowWorkspaceWrite: true,
        maxRounds: 1,
        orchestratorProvider: 'Pollinations',
        projectPath: h.wsDir,
      })) {
        events.push(ev);
      }

      const done = events.find((e) => e.event === 'run_done');
      expect(done?.event).toBe('run_done');
      if (done?.event === 'run_done') {
        expect(done.run.status).toBe('completed');
        expect(repairTriggered).toBe(true);
        expect(events.some((e) => e.event === 'stage_change' && e.stageId === 'fixing')).toBe(true);
        expect(done.run.engineering?.validationSummary?.repairAttempts).toBeGreaterThanOrEqual(1);
        expect(done.run.engineering?.validationSummary?.ok).toBe(true);
        expect(done.run.engineering?.validationSummary?.webglOk).toBe(true);
        expect(done.run.engineering?.validationSummary?.webglCheckedFiles).toBeGreaterThanOrEqual(2);
        expect(done.run.engineering?.validationSummary?.crossModuleOk).toBe(true);
        expect(done.run.engineering?.validationSummary?.liveStudioReady).toBe(true);
        expect(done.run.engineering?.usedCapabilityIds).toContain('webgl_three_validator');
        expect(h.ws.readFile('src/scene.ts', h.wsDir)).toContain('cancelAnimationFrame');

        // Verify real Live Studio validation + preview HTTP pipeline on the Chat Global output
        const app = express();
        app.use(express.json());
        app.use('/api/live-studio', createLiveStudioRouter(h.ws));
        app.use('/live-preview', createLivePreviewMiddleware(h.ws));
        const server = http.createServer(app);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as { port: number }).port;

        try {
          const valRes = await origFetch(`http://127.0.0.1:${port}/api/live-studio/validate`, {
            method: 'POST',
          });
          expect(valRes.status).toBe(200);
          const valJson = (await valRes.json()) as {
            ok: boolean;
            webgl: { ok: boolean; checkedFiles: number };
            crossModule: { ok: boolean };
            esbuildBundleOk: boolean | null;
          };
          expect(valJson.ok).toBe(true);
          expect(valJson.webgl.ok).toBe(true);
          expect(valJson.crossModule.ok).toBe(true);
          expect(valJson.esbuildBundleOk).toBe(true);

          const tokenRes = await origFetch(`http://127.0.0.1:${port}/api/live-studio/preview-token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          });
          const tokenJson = (await tokenRes.json()) as { previewUrl: string };
          const previewRes = await origFetch(`http://127.0.0.1:${port}${tokenJson.previewUrl}`);
          expect(previewRes.status).toBe(200);
          const html = await previewRes.text();
          const b64Match = html.match(/var b64 = "([^"]+)"/);
          const decodedBundle = b64Match ? Buffer.from(b64Match[1], 'base64').toString('utf-8') : '';
          const isBundledThree = decodedBundle.includes('Three.js') && !html.includes('<script type="importmap">');
          expect(isBundledThree || (html.includes('<script type="importmap">') && html.includes('https://esm.sh/three@0.187.0'))).toBe(true);
          expect(html).toContain('data-minato-src="src/main.ts"');
        } finally {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      }
    } finally {
      h.cleanup();
    }
  }, 30_000);

  it('E2E Test C: Software Tool (Data Processing Logic, Rule Engine & Executed Automated Test Suite)', async () => {
    const h = createUniversalHarness();

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('127.0.0.1') || url.includes('localhost')) {
        return origFetch(input, init);
      }

      const bodyStr = String(init?.body || '');
      let reply = 'Diseño algorítmico y validación de procesamiento verificados.';

      if (bodyStr.includes('Devuelve SOLO JSON válido')) {
        reply = JSON.stringify({
          plan: 'Desarrollar herramienta de software modular para parseo CSV/JSON, motor de reglas y agregación estadística con pruebas automatizadas.',
          tasks: {},
          dependencies: {},
        });
      } else if (bodyStr.includes('Backend Developer') || bodyStr.includes('Full-Stack Developer')) {
        reply = `Motor de procesamiento de datos y agregación implementado.\n\`\`\`minato-actions\n${JSON.stringify({
          folders: ['src', 'tests'],
          files: [
            {
              path: 'package.json',
              action: 'create',
              content: JSON.stringify(
                { name: 'batch-telemetry-tool', type: 'module', scripts: { test: 'node --test tests/' } },
                null,
                2
              ),
            },
            {
              path: 'src/rules.mjs',
              action: 'create',
              content: `export function evaluateRecordQuality(row) {
  const value = Number(row.value);
  if (!row.id || !Number.isFinite(value) || value < 0) {
    return { valid: false, reason: 'invalid_metric' };
  }
  return { valid: true, category: String(row.category || 'default').trim().toLowerCase(), value };
}
`,
            },
            {
              path: 'src/processor.mjs',
              action: 'create',
              content: `import { evaluateRecordQuality } from './rules.mjs';

export function parseCsvRecords(csvText) {
  const lines = String(csvText || '').trim().split(/\\r?\\n/).filter(Boolean);
  if (lines.length <= 1) return [];
  const headers = lines[0].split(',').map((h) => h.trim());
  return lines.slice(1).map((line) => {
    const cols = line.split(',').map((c) => c.trim());
    const obj = {};
    headers.forEach((h, i) => { obj[h] = cols[i] ?? ''; });
    return obj;
  });
}

export function aggregateBatch(records) {
  const byCategory = {};
  let accepted = 0;
  let rejected = 0;
  for (const row of records) {
    const verdict = evaluateRecordQuality(row);
    if (!verdict.valid) {
      rejected += 1;
      continue;
    }
    accepted += 1;
    const bucket = byCategory[verdict.category] || { count: 0, sum: 0, max: -Infinity, min: Infinity };
    bucket.count += 1;
    bucket.sum += verdict.value;
    bucket.max = Math.max(bucket.max, verdict.value);
    bucket.min = Math.min(bucket.min, verdict.value);
    byCategory[verdict.category] = bucket;
  }
  const summary = Object.fromEntries(
    Object.entries(byCategory).map(([k, b]) => [
      k,
      { count: b.count, sum: b.sum, avg: Number((b.sum / b.count).toFixed(2)), min: b.min, max: b.max },
    ])
  );
  return { accepted, rejected, summary };
}
`,
            },
            {
              path: 'tests/processor.test.mjs',
              action: 'create',
              content: `import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateBatch, parseCsvRecords } from '../src/processor.mjs';

test('parses CSV batch, filters invalid rows, and computes category statistics', () => {
  const csv = [
    'id,category,value',
    'r1,Compute,120',
    'r2,compute,80',
    'r3,Storage,45',
    'r4,Storage,-10',
    ',Compute,50',
  ].join('\\n');

  const rows = parseCsvRecords(csv);
  assert.equal(rows.length, 5);

  const report = aggregateBatch(rows);
  assert.equal(report.accepted, 3);
  assert.equal(report.rejected, 2);
  assert.equal(report.summary.compute.avg, 100);
  assert.equal(report.summary.compute.max, 120);
  assert.equal(report.summary.storage.sum, 45);
});
`,
            },
          ],
        })}\n\`\`\``;
      } else if (bodyStr.includes('Testing Specialist') || bodyStr.includes('QA Engineer')) {
        reply = 'Casos de prueba para parseo CSV, validación de filas y percentiles/promedios verificados.';
      } else if (bodyStr.includes('MINATO ORQUESTADOR CENTRAL')) {
        reply = 'Herramienta de software de procesamiento y agregación estadística entregada con suite de pruebas automatizadas aprobada.';
      }

      return jsonChatResponse(reply);
    }) as typeof fetch;

    try {
      const events: GlobalChatEvent[] = [];
      for await (const ev of h.orchestrator.runStream({
        instruction:
          'Desarrolla una herramienta de software CLI en Node para procesamiento de datos CSV, motor de reglas de calidad y agregación estadística con suite de pruebas automatizadas',
        agentIds: [],
        selectionScope: 'catalog',
        mode: 'rounds',
        coordinationMode: 'auto',
        allowWorkspaceWrite: true,
        maxRounds: 1,
        orchestratorProvider: 'Pollinations',
        projectPath: h.wsDir,
      })) {
        events.push(ev);
      }

      const done = events.find((e) => e.event === 'run_done');
      expect(done?.event).toBe('run_done');
      if (done?.event === 'run_done') {
        expect(done.run.status).toBe('completed');
        expect(done.run.structuredPlan?.requestKind).toBe('software_tool');
        expect(done.run.touchedFiles).toContain('src/rules.mjs');
        expect(done.run.touchedFiles).toContain('src/processor.mjs');
        expect(done.run.touchedFiles).toContain('tests/processor.test.mjs');
        expect(done.run.engineering?.buildManifestSummary?.status).toBe('completed');
        expect(done.run.engineering?.validationSummary?.ok).toBe(true);
        expect(done.run.engineering?.validationSummary?.crossModuleOk).toBe(true);
        expect(done.run.engineering?.validationSummary?.testsExecuted).toBe(true);
        expect(done.run.engineering?.validationSummary?.testsPassed).toBe(true);

        const tools = new AgentTools(h.wsDir);
        const testRes = await tools.runControlledAction('tests', true);
        expect(testRes.ok).toBe(true);
        expect(testRes.returncode).toBe(0);
      }
    } finally {
      h.cleanup();
    }
  }, 30_000);
});

async function startRealHttpServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-http-e2e-data-'));
  const prevData = process.env.MINATO_DATA_DIR;
  process.env.MINATO_DATA_DIR = dataDir;

  const tracker = new UsageTracker(dataDir);
  const providers = new ProviderRegistry(tracker);
  const studioStore = new StudioStore(dataDir);
  const ws = new WorkspaceManager();
  // Reset activePath to '' so we authentically test zero-config creation from projectPath: ''
  const initialProjects = ws.listProjects();
  for (const p of initialProjects) {
    ws.removeProject(p.path);
  }
  const uploadStore = new UploadAnalyzerStore();
  const engineering = new MinatoEngineeringCore(dataDir);
  const orchestrator = new GlobalOrchestrator(
    providers,
    studioStore,
    ws,
    uploadStore,
    tracker,
    undefined,
    { engineering }
  );

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/live-preview', createLivePreviewMiddleware(ws));
  app.use('/api', requireApiSession);
  app.use('/api', createGlobalChatRouter(studioStore, providers, orchestrator));
  app.use('/api/live-studio', createLiveStudioRouter(ws));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const session = issueSessionToken('workspace');
  const authHeaders = {
    'Content-Type': 'application/json',
    'X-Requested-With': 'MinatoStudio',
    'X-Minato-Session': session.token,
    'X-Minato-CSRF': session.csrfToken,
    Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(session.token)}; ${CSRF_COOKIE_NAME}=${encodeURIComponent(session.csrfToken)}`,
  };
  const createdSandboxes = new Set<string>();

  return {
    port,
    ws,
    studioStore,
    authHeaders,
    trackSandbox: (p: string) => {
      if (p && p.startsWith(`${SANDBOX_ROOT}${path.sep}`)) {
        createdSandboxes.add(p);
      }
    },
    cleanup: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      for (const s of createdSandboxes) {
        fs.rmSync(s, { recursive: true, force: true });
      }
      if (prevData === undefined) delete process.env.MINATO_DATA_DIR;
      else process.env.MINATO_DATA_DIR = prevData;
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function parseSsePayloads(rawSse: string): GlobalChatEvent[] {
  const out: GlobalChatEvent[] = [];
  for (const chunk of rawSse.split('\n\n')) {
    const dataLine = chunk
      .split('\n')
      .find((line) => line.startsWith('data: '));
    if (!dataLine) continue;
    try {
      out.push(JSON.parse(dataLine.slice(6)) as GlobalChatEvent);
    } catch {
      // ignore non-JSON SSE heartbeat
    }
  }
  return out;
}

describe('MINATO UNLIMITED — Real HTTP/SSE Zero-Config & CLI Subprocess E2E', () => {
  let dnsSpy: ReturnType<typeof vi.spyOn>;
  let origFetch: typeof globalThis.fetch;

  beforeEach(() => {
    dnsSpy = vi
      .spyOn(dns, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    origFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    dnsSpy.mockRestore();
  });

  it('HTTP Prueba A: zero-config POST /api/global-chat/stream creates isolated sandbox and delivers Enterprise App (Frontend + Backend + DB + Auth + Admin + Tests)', async () => {
    const h = await startRealHttpServer();

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('127.0.0.1') || url.includes('localhost')) {
        return origFetch(input, init);
      }
      const bodyStr = String(init?.body || '');
      let reply = 'Arquitectura empresarial verificada.';

      if (bodyStr.includes('Devuelve SOLO JSON válido')) {
        reply = JSON.stringify({
          plan: 'Construir sistema empresarial con auth HMAC, persistencia JSON, panel admin React y pruebas automatizadas.',
          tasks: {},
          dependencies: {},
        });
      } else if (bodyStr.includes('Backend Developer') && !bodyStr.includes('Full-Stack Developer')) {
        reply = `Backend con autenticación y persistencia implementado.\n\`\`\`minato-actions\n${JSON.stringify({
          folders: ['server', 'src', 'tests'],
          files: [
            {
              path: 'package.json',
              action: 'create',
              content: JSON.stringify(
                {
                  name: 'enterprise-suite-e2e',
                  type: 'module',
                  scripts: { test: 'node --test tests/' },
                  dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
                },
                null,
                2
              ),
            },
            {
              path: 'server/auth.mjs',
              action: 'create',
              content: `import crypto from 'node:crypto';

export function hashPassword(password, salt = crypto.randomBytes(8).toString('hex')) {
  const hash = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return \`\${salt}:\${hash}\`;
}

export function verifyPassword(password, stored) {
  const [salt, expected] = String(stored || '').split(':');
  if (!salt || !expected) return false;
  const actual = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));
}
`,
            },
            {
              path: 'server/db.mjs',
              action: 'create',
              content: `import fs from 'node:fs';
import path from 'node:path';
import { hashPassword, verifyPassword } from './auth.mjs';

export class EnterpriseDb {
  constructor(dbPath) {
    this.dbPath = dbPath;
  }

  read() {
    if (!fs.existsSync(this.dbPath)) {
      return {
        users: [{ id: 'u-admin', email: 'admin@empresa.local', role: 'admin', passwordHash: hashPassword('Admin123!') }],
        auditLogs: [],
      };
    }
    return JSON.parse(fs.readFileSync(this.dbPath, 'utf-8'));
  }

  write(data) {
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    fs.writeFileSync(this.dbPath, JSON.stringify(data, null, 2), 'utf-8');
  }

  authenticate(email, password) {
    const db = this.read();
    const user = db.users.find((u) => u.email === email);
    if (!user || !verifyPassword(password, user.passwordHash)) return null;
    db.auditLogs.push({ action: 'login', email, at: new Date().toISOString() });
    this.write(db);
    return { id: user.id, email: user.email, role: user.role };
  }
}
`,
            },
          ],
        })}\n\`\`\``;
      } else if (bodyStr.includes('Full-Stack Developer')) {
        reply = `Pruebas de autenticación, DB y panel admin creadas.\n\`\`\`minato-actions\n${JSON.stringify({
          files: [
            {
              path: 'tests/enterprise-auth.test.mjs',
              action: 'create',
              content: `import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EnterpriseDb } from '../server/db.mjs';

test('authenticates admin user against disk persistence and logs audit trail', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ent-db-'));
  try {
    const db = new EnterpriseDb(path.join(tmp, 'enterprise.json'));
    assert.equal(db.authenticate('admin@empresa.local', 'wrong'), null);
    const admin = db.authenticate('admin@empresa.local', 'Admin123!');
    assert.equal(admin?.role, 'admin');
    assert.equal(db.read().auditLogs.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
`,
            },
          ],
        })}\n\`\`\``;
      } else if (bodyStr.includes('Frontend Developer')) {
        reply = `Panel administrativo React generado.\n\`\`\`minato-actions\n${JSON.stringify({
          files: [
            {
              path: 'index.html',
              action: 'create',
              content: `<!doctype html><html lang="es"><head><meta charset="UTF-8" /><title>Admin Empresarial</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`,
            },
            {
              path: 'src/AdminPanel.tsx',
              action: 'create',
              content: `import React, { useState } from 'react';

export function AdminPanel() {
  const [role] = useState<'admin' | 'viewer'>('admin');
  return <section><h1>Panel Administrativo</h1><p>Rol activo: {role}</p></section>;
}
export default AdminPanel;
`,
            },
            {
              path: 'src/main.tsx',
              action: 'create',
              content: `import React from 'react';
import { createRoot } from 'react-dom/client';
import { AdminPanel } from './AdminPanel';

const root = document.getElementById('root');
if (root) createRoot(root).render(<AdminPanel />);
`,
            },
          ],
        })}\n\`\`\``;
      } else if (bodyStr.includes('MINATO ORQUESTADOR CENTRAL')) {
        reply = 'Aplicación empresarial completa generada y verificada desde Chat Global.';
      }

      return jsonChatResponse(reply);
    }) as typeof fetch;

    try {
      const res = await origFetch(`http://127.0.0.1:${h.port}/api/global-chat/stream`, {
        method: 'POST',
        headers: h.authHeaders,
        body: JSON.stringify({
          instruction:
            'Crea una aplicación empresarial completa con frontend React, backend API, base de datos en disco, autenticación segura, panel administrativo y pruebas automatizadas',
          agentIds: [],
          coordinationMode: 'auto',
          mode: 'rounds',
          maxRounds: 1,
          orchestratorProvider: 'Pollinations',
          projectPath: '',
        }),
      });
      expect(res.status).toBe(200);
      const events = parseSsePayloads(await res.text());
      const wsReady = events.find((e) => e.event === 'workspace_ready');
      expect(wsReady?.event).toBe('workspace_ready');
      if (wsReady?.event === 'workspace_ready') {
        h.trackSandbox(wsReady.projectPath);
        expect(wsReady.projectPath.startsWith(`${SANDBOX_ROOT}${path.sep}`)).toBe(true);
      }

      const done = events.find((e) => e.event === 'run_done');
      expect(done?.event).toBe('run_done');
      if (done?.event === 'run_done') {
        expect(done.run.status).toBe('completed');
        expect(done.run.projectPath).toBeTruthy();
        h.trackSandbox(done.run.projectPath || '');
        expect(done.run.touchedFiles).toContain('server/auth.mjs');
        expect(done.run.touchedFiles).toContain('server/db.mjs');
        expect(done.run.touchedFiles).toContain('src/AdminPanel.tsx');
        expect(done.run.touchedFiles).toContain('tests/enterprise-auth.test.mjs');
        expect(done.run.engineering?.validationSummary).toMatchObject({
          ok: true,
          crossModuleOk: true,
          testsExecuted: true,
          testsPassed: true,
          liveStudioReady: true,
          esbuildOk: true,
        });
      }
    } finally {
      await h.cleanup();
    }
  }, 30_000);

  it('HTTP Prueba B: zero-config POST /api/global-chat/stream builds Three.js 3D app, validates via Live Studio & serves /live-preview HTTP HTML', async () => {
    const h = await startRealHttpServer();

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('127.0.0.1') || url.includes('localhost')) {
        return origFetch(input, init);
      }
      const bodyStr = String(init?.body || '');
      let reply = 'Escena 3D validada.';

      if (bodyStr.includes('Devuelve SOLO JSON válido')) {
        reply = JSON.stringify({
          plan: 'Construir escena Three.js interactiva desde cero con geometría procedural, órbita y esbuild/Live Studio.',
          tasks: {},
          dependencies: {},
        });
      } else if (bodyStr.includes('Frontend Developer')) {
        reply = `Experiencia 3D Three.js generada.\n\`\`\`minato-actions\n${JSON.stringify({
          folders: ['src'],
          files: [
            {
              path: 'package.json',
              action: 'create',
              content: JSON.stringify({ name: 'http-3d-world', dependencies: { three: '^0.187.0' } }, null, 2),
            },
            {
              path: 'index.html',
              action: 'create',
              content: `<!doctype html><html lang="es"><head><meta charset="UTF-8" /><title>Mundo 3D HTTP</title></head><body><canvas id="c3d"></canvas><script type="module" src="/src/main.ts"></script></body></html>`,
            },
            {
              path: 'src/world.ts',
              action: 'create',
              content: `import * as THREE from 'three';

export function mountWorld(canvas: HTMLCanvasElement) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, 1.5, 0.1, 200);
  camera.position.z = 5;
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshStandardMaterial({ color: 0x06b6d4 })
  );
  scene.add(mesh);
  let raf = 0;
  const tick = () => {
    raf = requestAnimationFrame(tick);
    mesh.rotation.y += 0.01;
    renderer.render(scene, camera);
  };
  tick();
  return () => {
    cancelAnimationFrame(raf);
    renderer.dispose();
  };
}
`,
            },
            {
              path: 'src/main.ts',
              action: 'create',
              content: `import { mountWorld } from './world';
const canvas = document.getElementById('c3d') as HTMLCanvasElement | null;
if (canvas) mountWorld(canvas);
`,
            },
          ],
        })}\n\`\`\``;
      } else if (bodyStr.includes('MINATO ORQUESTADOR CENTRAL')) {
        reply = 'Proyecto 3D interactivo creado y listo para vista previa integrada.';
      }

      return jsonChatResponse(reply);
    }) as typeof fetch;

    try {
      const streamRes = await origFetch(`http://127.0.0.1:${h.port}/api/global-chat/stream`, {
        method: 'POST',
        headers: h.authHeaders,
        body: JSON.stringify({
          instruction: 'Crea un videojuego o mundo 3D interactivo en Three.js con cubo orbital animado',
          agentIds: [],
          coordinationMode: 'auto',
          mode: 'rounds',
          maxRounds: 1,
          orchestratorProvider: 'Pollinations',
          projectPath: '',
        }),
      });
      expect(streamRes.status).toBe(200);
      const events = parseSsePayloads(await streamRes.text());
      const done = events.find((e) => e.event === 'run_done');
      expect(done?.event).toBe('run_done');
      if (done?.event === 'run_done') {
        const createdPath = done.run.projectPath || '';
        h.trackSandbox(createdPath);
        expect(createdPath).toBeTruthy();
        expect(done.run.engineering?.validationSummary?.webglOk).toBe(true);
        expect(done.run.engineering?.validationSummary?.esbuildOk).toBe(true);
        expect(done.run.engineering?.validationSummary?.liveStudioReady).toBe(true);

        const valRes = await origFetch(`http://127.0.0.1:${h.port}/api/live-studio/validate`, {
          method: 'POST',
          headers: h.authHeaders,
          body: JSON.stringify({ projectPath: createdPath }),
        });
        expect(valRes.status).toBe(200);
        const valJson = (await valRes.json()) as {
          ok: boolean;
          webgl: { ok: boolean };
          esbuildBundleOk: boolean | null;
        };
        expect(valJson.ok).toBe(true);
        expect(valJson.webgl.ok).toBe(true);
        expect(valJson.esbuildBundleOk).toBe(true);

        const tokRes = await origFetch(`http://127.0.0.1:${h.port}/api/live-studio/preview-token`, {
          method: 'POST',
          headers: h.authHeaders,
          body: JSON.stringify({ projectPath: createdPath }),
        });
        expect(tokRes.status).toBe(200);
        const tokJson = (await tokRes.json()) as { previewUrl: string; bridgeNonce: string };
        expect(tokJson.bridgeNonce).toBeTruthy();

        const previewHtmlRes = await origFetch(`http://127.0.0.1:${h.port}${tokJson.previewUrl}`);
        expect(previewHtmlRes.status).toBe(200);
        const html = await previewHtmlRes.text();
        const b64Match = html.match(/var b64 = "([^"]+)"/);
        const decodedBundle = b64Match ? Buffer.from(b64Match[1], 'base64').toString('utf-8') : '';
        const isBundledThree = decodedBundle.includes('Three.js') && !html.includes('<script type="importmap">');
        expect(isBundledThree || html.includes('https://esm.sh/three@0.187.0')).toBe(true);
        expect(html).toContain('data-minato-src="src/main.ts"');
      }
    } finally {
      await h.cleanup();
    }
  }, 30_000);

  it('HTTP Prueba C: zero-config POST /api/global-chat/stream creates CLI tool, passes tests, and executes real CLI subprocess over sample CSV', async () => {
    const h = await startRealHttpServer();

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('127.0.0.1') || url.includes('localhost')) {
        return origFetch(input, init);
      }
      const bodyStr = String(init?.body || '');
      let reply = 'Herramienta CLI validada.';

      if (bodyStr.includes('Devuelve SOLO JSON válido')) {
        reply = JSON.stringify({
          plan: 'Crear herramienta CLI Node.js ejecutable con procesamiento CSV por lotes y pruebas unitarias.',
          tasks: {},
          dependencies: {},
        });
      } else if (bodyStr.includes('Backend Developer') || bodyStr.includes('Full-Stack Developer')) {
        reply = `Herramienta CLI ejecutable generada.\n\`\`\`minato-actions\n${JSON.stringify({
          folders: ['src', 'tests', 'data'],
          files: [
            {
              path: 'package.json',
              action: 'create',
              content: JSON.stringify(
                {
                  name: 'csv-metrics-cli',
                  type: 'module',
                  bin: { 'csv-metrics': './src/cli.mjs' },
                  scripts: { test: 'node --test tests/' },
                },
                null,
                2
              ),
            },
            {
              path: 'src/aggregator.mjs',
              action: 'create',
              content: `export function summarizeCsv(text) {
  const lines = String(text || '').trim().split(/\\r?\\n/).filter(Boolean);
  if (lines.length <= 1) return { rows: 0, total: 0, groups: {} };
  const groups = {};
  let total = 0;
  let rows = 0;
  for (const line of lines.slice(1)) {
    const [group, rawVal] = line.split(',').map((s) => s.trim());
    const val = Number(rawVal);
    if (!group || !Number.isFinite(val)) continue;
    rows += 1;
    total += val;
    groups[group] = (groups[group] || 0) + val;
  }
  return { rows, total, groups };
}
`,
            },
            {
              path: 'src/cli.mjs',
              action: 'create',
              content: `import fs from 'node:fs';
import { summarizeCsv } from './aggregator.mjs';

const fileArg = process.argv[2];
if (!fileArg) {
  console.error('Uso: node src/cli.mjs <archivo.csv>');
  process.exit(1);
}
const raw = fs.readFileSync(fileArg, 'utf-8');
const summary = summarizeCsv(raw);
process.stdout.write(JSON.stringify(summary) + '\\n');
`,
            },
            {
              path: 'data/sample.csv',
              action: 'create',
              content: `region,amount\nnorte,150\nsur,90\nnorte,50\n`,
            },
            {
              path: 'tests/cli.test.mjs',
              action: 'create',
              content: `import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

test('CLI outputs aggregated JSON totals for sample CSV', () => {
  const out = execFileSync(process.execPath, [path.resolve('src/cli.mjs'), path.resolve('data/sample.csv')], {
    encoding: 'utf-8',
  });
  const parsed = JSON.parse(out);
  assert.equal(parsed.rows, 3);
  assert.equal(parsed.total, 290);
  assert.equal(parsed.groups.norte, 200);
  assert.equal(parsed.groups.sur, 90);
});
`,
            },
          ],
        })}\n\`\`\``;
      } else if (bodyStr.includes('MINATO ORQUESTADOR CENTRAL')) {
        reply = 'Herramienta CLI de procesamiento de datos creada y verificada mediante ejecución real.';
      }

      return jsonChatResponse(reply);
    }) as typeof fetch;

    try {
      const streamRes = await origFetch(`http://127.0.0.1:${h.port}/api/global-chat/stream`, {
        method: 'POST',
        headers: h.authHeaders,
        body: JSON.stringify({
          instruction:
            'Crea una herramienta CLI para procesar grandes cantidades de datos CSV y calcular totales por grupo con pruebas automatizadas',
          agentIds: [],
          coordinationMode: 'auto',
          mode: 'rounds',
          maxRounds: 1,
          orchestratorProvider: 'Pollinations',
          projectPath: '',
        }),
      });
      expect(streamRes.status).toBe(200);
      const events = parseSsePayloads(await streamRes.text());
      const done = events.find((e) => e.event === 'run_done');
      expect(done?.event).toBe('run_done');
      if (done?.event === 'run_done') {
        const createdPath = done.run.projectPath || '';
        h.trackSandbox(createdPath);
        expect(done.run.status).toBe('completed');
        expect(done.run.structuredPlan?.requestKind).toBe('software_tool');
        expect(done.run.engineering?.validationSummary).toMatchObject({
          ok: true,
          crossModuleOk: true,
          testsExecuted: true,
          testsPassed: true,
        });

        // Execute the generated CLI subprocess directly against data/sample.csv inside the sandbox
        const { stdout, stderr } = await execFileAsync(
          process.execPath,
          ['src/cli.mjs', 'data/sample.csv'],
          { cwd: createdPath }
        );
        expect(stderr).toBe('');
        const cliOutput = JSON.parse(stdout) as {
          rows: number;
          total: number;
          groups: Record<string, number>;
        };
        expect(cliOutput).toEqual({
          rows: 3,
          total: 290,
          groups: { norte: 200, sur: 90 },
        });
      }
    } finally {
      await h.cleanup();
    }
  }, 30_000);

  it('HTTP Prueba D: zero-config POST /api/global-chat/stream dynamically architects a custom Dependency Graph & Cycle Analyzer (UI + Engine + Tests)', async () => {
    const h = await startRealHttpServer();

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('127.0.0.1') || url.includes('localhost')) {
        return origFetch(input, init);
      }
      const bodyStr = String(init?.body || '');
      let reply = 'Arquitectura de grafo dirigida validada.';

      if (bodyStr.includes('Devuelve SOLO JSON válido')) {
        reply = JSON.stringify({
          plan: 'Diseñar motor topológico con detección de ciclos Tarjan/DFS, visualizador web interactivo y pruebas unitarias.',
          tasks: {},
          dependencies: {},
        });
      } else if (bodyStr.includes('Backend Developer') || bodyStr.includes('Full-Stack Developer')) {
        reply = `Motor de análisis topológico y suite de pruebas creados.\n\`\`\`minato-actions\n${JSON.stringify({
          folders: ['src', 'tests'],
          files: [
            {
              path: 'package.json',
              action: 'create',
              content: JSON.stringify(
                { name: 'dag-cycle-workbench', type: 'module', scripts: { test: 'node --test tests/' } },
                null,
                2
              ),
            },
            {
              path: 'src/graphEngine.mjs',
              action: 'create',
              content: `export function analyzeDependencyGraph(edges) {
  const adj = new Map();
  const indeg = new Map();
  for (const [from, to] of edges) {
    if (!adj.has(from)) adj.set(from, []);
    if (!adj.has(to)) adj.set(to, []);
    adj.get(from).push(to);
    if (!indeg.has(from)) indeg.set(from, 0);
    indeg.set(to, (indeg.get(to) || 0) + 1);
  }
  const queue = [];
  for (const [node, deg] of indeg.entries()) {
    if (deg === 0) queue.push(node);
  }
  const order = [];
  while (queue.length > 0) {
    const cur = queue.shift();
    order.push(cur);
    for (const nxt of adj.get(cur) || []) {
      const d = (indeg.get(nxt) || 0) - 1;
      indeg.set(nxt, d);
      if (d === 0) queue.push(nxt);
    }
  }
  const cyclicNodes = Array.from(indeg.entries()).filter(([, d]) => d > 0).map(([n]) => n);
  return { hasCycle: cyclicNodes.length > 0, topologicalOrder: order, cyclicNodes };
}
`,
            },
            {
              path: 'tests/graph.test.mjs',
              action: 'create',
              content: `import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeDependencyGraph } from '../src/graphEngine.mjs';

test('computes topological order for DAG and flags cycles cleanly', () => {
  const dag = analyzeDependencyGraph([['core', 'api'], ['api', 'ui']]);
  assert.equal(dag.hasCycle, false);
  assert.deepEqual(dag.topologicalOrder, ['core', 'api', 'ui']);

  const cyclic = analyzeDependencyGraph([['a', 'b'], ['b', 'a']]);
  assert.equal(cyclic.hasCycle, true);
  assert.deepEqual(cyclic.cyclicNodes.sort(), ['a', 'b']);
});
`,
            },
          ],
        })}\n\`\`\``;
      } else if (bodyStr.includes('Frontend Developer')) {
        reply = `Interfaz interactiva del analizador de grafos creada.\n\`\`\`minato-actions\n${JSON.stringify({
          files: [
            {
              path: 'index.html',
              action: 'create',
              content: `<!doctype html><html lang="es"><head><meta charset="UTF-8" /><title>DAG Workbench</title></head><body><main id="app"><h1>Analizador Topológico</h1><textarea id="edges">core->api\napi->ui</textarea><button id="runBtn" type="button">Analizar</button><pre id="out"></pre></main><script type="module" src="/src/main.js"></script></body></html>`,
            },
            {
              path: 'src/main.js',
              action: 'create',
              content: `import { analyzeDependencyGraph } from './graphEngine.mjs';
const btn = document.getElementById('runBtn');
const input = document.getElementById('edges');
const out = document.getElementById('out');
const evaluate = () => {
  const edges = String(input?.value || '').split(/\\n+/).map((l) => l.split('->').map((s) => s.trim())).filter((p) => p.length === 2 && p[0] && p[1]);
  if (out) out.textContent = JSON.stringify(analyzeDependencyGraph(edges), null, 2);
};
btn?.addEventListener('click', evaluate);
evaluate();
`,
            },
          ],
        })}\n\`\`\``;
      } else if (bodyStr.includes('MINATO ORQUESTADOR CENTRAL')) {
        reply = 'Proyecto original de análisis topológico y detección de ciclos construido y verificado.';
      }

      return jsonChatResponse(reply);
    }) as typeof fetch;

    try {
      const streamRes = await origFetch(`http://127.0.0.1:${h.port}/api/global-chat/stream`, {
        method: 'POST',
        headers: h.authHeaders,
        body: JSON.stringify({
          instruction:
            'Diseña e implementa desde cero una aplicación web full-stack con API backend, interfaz interactiva y motor algorítmico para analizar grafos de dependencias, detectar ciclos y mostrar orden topológico con pruebas automatizadas',
          agentIds: [],
          coordinationMode: 'auto',
          mode: 'rounds',
          maxRounds: 1,
          orchestratorProvider: 'Pollinations',
          projectPath: '',
        }),
      });
      expect(streamRes.status).toBe(200);
      const events = parseSsePayloads(await streamRes.text());
      const done = events.find((e) => e.event === 'run_done');
      expect(done?.event).toBe('run_done');
      if (done?.event === 'run_done') {
        const createdPath = done.run.projectPath || '';
        h.trackSandbox(createdPath);
        expect(done.run.status).toBe('completed');
        expect(done.run.touchedFiles).toContain('src/graphEngine.mjs');
        expect(done.run.touchedFiles).toContain('tests/graph.test.mjs');
        expect(done.run.engineering?.validationSummary).toMatchObject({
          ok: true,
          crossModuleOk: true,
          testsExecuted: true,
          testsPassed: true,
          esbuildOk: true,
          liveStudioReady: true,
        });
      }
    } finally {
      await h.cleanup();
    }
  }, 30_000);
});


