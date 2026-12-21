import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bundlePreviewModuleWithEsbuild,
  classifyPreviewError,
  findRemainingBareSpecifiers,
  resolveCompatibleModuleRoot,
  validatePreviewBundleInWorkspace,
} from '../server/capabilities/livePreviewValidator.ts';
import { previewBackendRunner } from '../server/capabilities/previewBackendRunner.ts';
import {
  attachPreviewBackendWsProxy,
  createLivePreviewMiddleware,
  createLiveStudioRouter,
} from '../server/routes/liveStudio.ts';
import { WorkspaceManager } from '../server/workspace.ts';

function extractImportMap(html: string): Record<string, string> {
  const m = html.match(/<script[^>]+type=["']importmap["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!m) return {};
  return (JSON.parse(m[1].trim()) as { imports?: Record<string, string> }).imports || {};
}

function extractDecodedEmbeddedScripts(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/var b64 = "([^"]+)";/g)) {
    out.push(Buffer.from(m[1], 'base64').toString('utf-8'));
  }
  return out;
}

function extractInlineModuleScripts(html: string): string[] {
  const out: string[] = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    if (/\bsrc\s*=/i.test(m[1])) continue;
    if (!/\btype\s*=\s*["']module["']/i.test(m[1])) continue;
    out.push(m[2]);
  }
  return out;
}

function assertAllBareSpecifiersMapped(html: string): { bare: string[]; imports: Record<string, string> } {
  const imports = extractImportMap(html);
  const allJs = [...extractDecodedEmbeddedScripts(html), ...extractInlineModuleScripts(html)].join('\n');
  const bare = findRemainingBareSpecifiers(allJs);
  const unmapped = bare.filter(
    (s) => !imports[s] && !Object.keys(imports).some((k) => k.endsWith('/') && s.startsWith(k))
  );
  expect(unmapped).toEqual([]);
  // When an importmap is present, ensure it precedes any <script type="module"> tag
  const importMapIdx = html.search(/<script[^>]+type=["']importmap["']/i);
  const firstModuleIdx = html.search(/<script[^>]+type=["']module["']/i);
  if (importMapIdx >= 0 && firstModuleIdx >= 0) {
    expect(importMapIdx).toBeLessThan(firstModuleIdx);
  }
  return { bare, imports };
}

describe('MINATO Beta 4.1.1 — React & Live Preview Module Resolution Fix', () => {
  const tempDirs: string[] = [];
  const servers: http.Server[] = [];
  const startedBackends: Array<{ ownerUid: string; projectPath: string }> = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function startPreviewHost(projectDir: string) {
    const ws = new WorkspaceManager();
    ws.authorizeProject(projectDir);
    const app = express();
    app.use(express.json());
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

  async function fetchPreviewHtml(port: number, entry = 'index.html') {
    const tokRes = await fetch(`http://127.0.0.1:${port}/api/live-studio/preview-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entry }),
    });
    expect(tokRes.status).toBe(200);
    const tok = (await tokRes.json()) as { previewUrl: string; bridgeNonce: string };
    const htmlRes = await fetch(`http://127.0.0.1:${port}${tok.previewUrl}`);
    expect(htmlRes.status).toBe(200);
    return {
      html: await htmlRes.text(),
      previewUrl: tok.previewUrl,
      tokenPrefix: tok.previewUrl.replace(/[^/]*$/, ''),
    };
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
      if (fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('PRUEBA 1 — HTML/CSS/JS sencillo executes cleanly with zero importmap pollution', async () => {
    const dir = makeTempDir('minato-p1-html-');
    fs.writeFileSync(path.join(dir, 'style.css'), 'body{background:#090d16;color:#e2e8f0;}');
    fs.writeFileSync(path.join(dir, 'app.js'), 'document.getElementById("msg").textContent = "HTML_OK";');
    fs.writeFileSync(
      path.join(dir, 'index.html'),
      '<!doctype html><html><head><link rel="stylesheet" href="./style.css"></head><body><div id="msg"></div><script src="./app.js"></script></body></html>'
    );
    const { port } = await startPreviewHost(dir);
    const { html } = await fetchPreviewHtml(port);
    expect(extractDecodedEmbeddedScripts(html).join('\n')).toContain('HTML_OK');
    expect(html).toContain('background:#090d16');
    expect(html).not.toContain('type="importmap"');
    assertAllBareSpecifiersMapped(html);
  });

  it('PRUEBA 2 — React + hooks across ALL failure modes (compatible bundle, inline module no pkg, partial node_modules, partial importmap, no pkg)', async () => {
    // 2A: Compatible React 19 + hooks bundled locally -> ZERO bare specifiers
    const dirA = makeTempDir('minato-p2a-react-');
    fs.mkdirSync(path.join(dirA, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dirA, 'package.json'),
      JSON.stringify({ name: 'react-hooks', dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' } })
    );
    fs.writeFileSync(
      path.join(dirA, 'index.html'),
      '<!doctype html><html><head></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>'
    );
    fs.writeFileSync(
      path.join(dirA, 'src', 'main.jsx'),
      `import React, { useState, useEffect } from "react";
import { createRoot } from "react-dom/client";
function App() { const [n, setN] = useState(0); useEffect(() => { setN(42); }, []); return <div id="ok">REACT_OK:{n}</div>; }
createRoot(document.getElementById("root")).render(<App />);`
    );
    const hostA = await startPreviewHost(dirA);
    const resA = await fetchPreviewHtml(hostA.port);
    const checkA = assertAllBareSpecifiersMapped(resA.html);
    expect(checkA.bare).toEqual([]);
    expect(resA.html).not.toContain('Error compilando módulo');

    // 2B: Inline <script type="module"> importing React without package.json
    const dirB = makeTempDir('minato-p2b-inline-');
    fs.writeFileSync(
      path.join(dirB, 'index.html'),
      `<!doctype html><html><head></head><body><div id="root"></div><script type="module">import React from "react"; import { createRoot } from "react-dom/client"; createRoot(document.getElementById("root")).render(React.createElement("h1", null, "INLINE_OK"));</script></body></html>`
    );
    const hostB = await startPreviewHost(dirB);
    const resB = await fetchPreviewHtml(hostB.port);
    const checkB = assertAllBareSpecifiersMapped(resB.html);
    expect(checkB.imports.react).toBeDefined();
    expect(checkB.imports['react/jsx-runtime']).toBeDefined();
    expect(checkB.imports['react/jsx-dev-runtime']).toBeDefined();
    expect(checkB.imports['react-dom']).toBeDefined();
    expect(checkB.imports['react-dom/client']).toBeDefined();

    // 2C: Partial node_modules (missing react) falls back cleanly instead of throwing
    const dirC = makeTempDir('minato-p2c-partial-nm-');
    fs.mkdirSync(path.join(dirC, 'node_modules', 'unrelated-pkg'), { recursive: true });
    fs.mkdirSync(path.join(dirC, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dirC, 'package.json'),
      JSON.stringify({ name: 'partial-nm', dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' } })
    );
    fs.writeFileSync(
      path.join(dirC, 'index.html'),
      '<!doctype html><html><head></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>'
    );
    fs.writeFileSync(
      path.join(dirC, 'src', 'main.tsx'),
      `import React from "react"; import { createRoot } from "react-dom/client"; createRoot(document.getElementById("root")!).render(<div>PARTIAL_NM_OK</div>);`
    );
    const compatC = resolveCompatibleModuleRoot(dirC, path.join(dirC, 'src', 'main.tsx'));
    expect(compatC.mode).toBe('shared-compatible');
    const hostC = await startPreviewHost(dirC);
    const resC = await fetchPreviewHtml(hostC.port);
    expect(resC.html).not.toContain('Error compilando módulo');
    expect(assertAllBareSpecifiersMapped(resC.html).bare).toEqual([]);

    // 2D: Existing partial importmap (only three) merges react + react-dom/client + react/jsx-runtime
    const dirD = makeTempDir('minato-p2d-partial-map-');
    fs.mkdirSync(path.join(dirD, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dirD, 'index.html'),
      `<!doctype html><html><head><script type="importmap">{"imports":{"three":"https://esm.sh/three@0.170.0"}}</script></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`
    );
    fs.writeFileSync(
      path.join(dirD, 'src', 'main.tsx'),
      `import React from "react"; import { createRoot } from "react-dom/client"; createRoot(document.getElementById("root")!).render(<h1>MERGED_OK</h1>);`
    );
    const hostD = await startPreviewHost(dirD);
    const resD = await fetchPreviewHtml(hostD.port);
    const checkD = assertAllBareSpecifiersMapped(resD.html);
    expect(checkD.imports.three).toBe('https://esm.sh/three@0.170.0');
    expect(checkD.imports['react/jsx-runtime']).toBeDefined();
    expect(checkD.imports['react-dom/client']).toBeDefined();
    // Strictly ONE importmap tag
    expect((resD.html.match(/<script[^>]+type=["']importmap["']/gi) || []).length).toBe(1);

    // 2E: JSX-only TSX with no explicit `import React` and no package.json
    const dirE = makeTempDir('minato-p2e-jsx-only-');
    fs.mkdirSync(path.join(dirE, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dirE, 'index.html'),
      '<!doctype html><html><head></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>'
    );
    fs.writeFileSync(
      path.join(dirE, 'src', 'main.tsx'),
      `import { createRoot } from "react-dom/client"; import { App } from "./App"; createRoot(document.getElementById("root")!).render(<App />);`
    );
    fs.writeFileSync(path.join(dirE, 'src', 'App.tsx'), `export function App() { return <h1>JSX_ONLY_OK</h1>; }`);
    const hostE = await startPreviewHost(dirE);
    const resE = await fetchPreviewHtml(hostE.port);
    const checkE = assertAllBareSpecifiersMapped(resE.html);
    expect(checkE.imports['react/jsx-runtime']).toBeDefined();
    expect(checkE.imports['react-dom/client']).toBeDefined();
  });

  it('PRUEBA 3 — React Router maps react, react-dom, and react-router-dom to single pinned React instance', async () => {
    const dir = makeTempDir('minato-p3-router-');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'router-app',
        dependencies: {
          react: '^18.2.0',
          'react-dom': '^18.2.0',
          'react-router-dom': '^6.28.0',
          tailwindcss: '^4.0.0',
        },
      })
    );
    fs.writeFileSync(
      path.join(dir, 'index.html'),
      '<!doctype html><html><head></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'main.tsx'),
      `import React from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Routes, Route, Link } from "react-router-dom";
createRoot(document.getElementById("root")!).render(
  <BrowserRouter>
    <Link to="/about">About</Link>
    <Routes><Route path="/" element={<div>Home</div>} /><Route path="/about" element={<div>About</div>} /></Routes>
  </BrowserRouter>
);`
    );
    const { port } = await startPreviewHost(dir);
    const { html } = await fetchPreviewHtml(port);
    const { imports } = assertAllBareSpecifiersMapped(html);
    expect(imports.react).toBe('https://esm.sh/react@18.2.0');
    expect(imports['react-dom/client']).toBe('https://esm.sh/react-dom@18.2.0/client?external=react');
    expect(imports['react-router-dom']).toBe('https://esm.sh/react-router-dom@6.28.0?external=react,react-dom');
    // Must NOT pollute ?external= with tailwindcss
    expect(imports['react-router-dom']).not.toContain('tailwindcss');
  });

  it('PRUEBA 4 & 5 — TypeScript + React + Tailwind v4 compiles with zero bare specifiers', async () => {
    const dir = makeTempDir('minato-p4-p5-ts-tw-');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'ts-tw-app',
        dependencies: {
          react: '^19.0.0',
          'react-dom': '^19.0.0',
          tailwindcss: '^4.0.9',
        },
      })
    );
    fs.writeFileSync(path.join(dir, 'src', 'index.css'), '@import "tailwindcss";\n.custom{color:#38bdf8;}');
    fs.writeFileSync(
      path.join(dir, 'index.html'),
      '<!doctype html><html><head><link rel="stylesheet" href="/src/index.css"></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'main.tsx'),
      `import React, { useState } from "react";
import { createRoot } from "react-dom/client";
interface Item { id: number; label: string; }
function App() { const [item] = useState<Item>({ id: 1, label: "TS_TW_OK" }); return <div className="flex bg-slate-950 text-sky-400 custom">{item.label}</div>; }
createRoot(document.getElementById("root")!).render(<App />);`
    );
    const { port, ws } = await startPreviewHost(dir);
    const val = await validatePreviewBundleInWorkspace(ws, dir);
    expect(val.esbuildBundleOk).toBe(true);
    expect(val.remainingBareSpecifiers).toEqual([]);
    const { html } = await fetchPreviewHtml(port);
    expect(assertAllBareSpecifiersMapped(html).bare).toEqual([]);
    expect(html).toContain('display: flex');
  });

  it('PRUEBA 6 — Three.js scene resolves cleanly with single instance', async () => {
    const dir = makeTempDir('minato-p6-three-');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'three-scene', type: 'module', dependencies: { three: '^0.187.0' } })
    );
    fs.writeFileSync(
      path.join(dir, 'index.html'),
      '<!doctype html><html><head></head><body><div id="c"></div><script type="module" src="/src/main.js"></script></body></html>'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'main.js'),
      `import * as THREE from "three"; const s = new THREE.Scene(); s.add(new THREE.AmbientLight(0xffffff)); document.getElementById("c").textContent = "THREE_" + THREE.REVISION;`
    );
    const compat = resolveCompatibleModuleRoot(dir, path.join(dir, 'src', 'main.js'));
    expect(compat.mode).toBe('shared-compatible');
    const bundled = await bundlePreviewModuleWithEsbuild(path.join(dir, 'src', 'main.js'), dir, false, {
      moduleRoot: compat.moduleRoot,
      resolveMode: compat.mode,
      minify: true,
    });
    expect(bundled.remainingBareSpecifiers).toEqual([]);
    const { port } = await startPreviewHost(dir);
    const { html } = await fetchPreviewHtml(port);
    expect(assertAllBareSpecifiersMapped(html).bare).toEqual([]);
  });

  it('PRUEBA 7 — Full Stack React frontend + isolated Node backend via /__api proxy with clean stop', async () => {
    const dir = makeTempDir('minato-p7-fullstack-');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'fs-react-app',
        type: 'module',
        dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
      })
    );
    fs.writeFileSync(
      path.join(dir, 'server.js'),
      `import http from "node:http"; http.createServer((req,res)=>{ if(req.url?.startsWith("/api/status")){ res.writeHead(200,{"Content-Type":"application/json"}); res.end(JSON.stringify({ok:true,service:"isolated-node"})); return;} res.writeHead(404); res.end(); }).listen(Number(process.env.PORT),"127.0.0.1");`
    );
    fs.writeFileSync(
      path.join(dir, 'index.html'),
      '<!doctype html><html><head></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'main.tsx'),
      `import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
function App() { const [s, setS] = useState("..."); useEffect(() => { fetch("/api/status").then(r=>r.json()).then(d=>setS(d.service)); }, []); return <div>{s}</div>; }
createRoot(document.getElementById("root")!).render(<App />);`
    );
    const { port } = await startPreviewHost(dir);
    startedBackends.push({ ownerUid: 'local', projectPath: dir });
    const startRes = (await fetch(`http://127.0.0.1:${port}/api/live-studio/backend/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }).then((r) => r.json())) as { backend: { state: string; port: number } };
    expect(startRes.backend.state).toBe('running');
    const backendPort = startRes.backend.port;
    const { html, tokenPrefix } = await fetchPreviewHtml(port);
    expect(assertAllBareSpecifiersMapped(html).bare).toEqual([]);
    const apiRes = (await fetch(`http://127.0.0.1:${port}${tokenPrefix}__api/status`).then((r) =>
      r.json()
    )) as { ok: boolean; service: string };
    expect(apiRes).toEqual({ ok: true, service: 'isolated-node' });

    await fetch(`http://127.0.0.1:${port}/api/live-studio/backend/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const isOpen = await new Promise<boolean>((resolve) => {
      const sock = net.connect({ host: '127.0.0.1', port: backendPort });
      sock.setTimeout(300);
      sock.on('connect', () => { sock.destroy(); resolve(true); });
      sock.on('error', () => { sock.destroy(); resolve(false); });
      sock.on('timeout', () => { sock.destroy(); resolve(false); });
    });
    expect(isOpen).toBe(false);
  });

  it('PRUEBA 8 — Dynamic imports, transitive deps, and Vite/TS aliases resolve with zero bare specifiers', async () => {
    const dir = makeTempDir('minato-p8-dynamic-');
    fs.mkdirSync(path.join(dir, 'src', 'utils'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'dyn-app',
        dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0', 'lucide-react': '^0.475.0' },
      })
    );
    fs.writeFileSync(
      path.join(dir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } })
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'utils', 'iconHelper.tsx'),
      `import { Sparkles } from "lucide-react"; export const Badge = () => <span data-ok="1"><Sparkles />DYN_OK</span>;`
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'lazyPage.tsx'),
      `import { Badge } from "@/utils/iconHelper"; export default function LazyPage() { return <Badge />; }`
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'main.tsx'),
      `import React, { Suspense } from "react"; import { createRoot } from "react-dom/client"; const P = React.lazy(() => import("@/lazyPage")); createRoot(document.getElementById("root")!).render(<Suspense fallback={null}><P /></Suspense>);`
    );
    fs.writeFileSync(
      path.join(dir, 'index.html'),
      '<!doctype html><html><head></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>'
    );
    const { port } = await startPreviewHost(dir);
    const { html } = await fetchPreviewHtml(port);
    expect(assertAllBareSpecifiersMapped(html).bare).toEqual([]);
    const decoded = extractDecodedEmbeddedScripts(html).join('\n');
    expect(decoded).toContain('DYN_OK');

    // Exact Spanish Firefox bare specifier error classifies as module_resolution_error
    expect(
      classifyPreviewError(
        'TypeError: El especificador "react" era un especificador básico, pero no se reasignó a nada.'
      )
    ).toBe('module_resolution_error');
  });
});
