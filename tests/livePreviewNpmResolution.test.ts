import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bundlePreviewModuleWithEsbuild,
  findRemainingBareSpecifiers,
  loadProjectPathAliases,
  resolveCompatibleModuleRoot,
  satisfiesSemverRange,
} from '../server/capabilities/livePreviewValidator.ts';
import {
  createLivePreviewMiddleware,
  createLiveStudioRouter,
} from '../server/routes/liveStudio.ts';
import { WorkspaceManager } from '../server/workspace.ts';

describe('Live Preview npm / Firebase / Vite / React module resolution', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function startPreviewServer(projectDir: string) {
    const ws = new WorkspaceManager();
    ws.authorizeProject(projectDir);
    const app = express();
    app.use(express.json());
    app.use('/api/live-studio', createLiveStudioRouter(ws));
    app.use('/live-preview', createLivePreviewMiddleware(ws));
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    return { server, port, ws };
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('strictly evaluates semver ranges and refuses sharing host node_modules with incompatible versions', () => {
    expect(satisfiesSemverRange('19.3.1', '^19.0.0')).toBe(true);
    expect(satisfiesSemverRange('19.3.1', '^18.2.0')).toBe(false);
    expect(satisfiesSemverRange('13.5.1', '^13.5.0')).toBe(true);
    expect(satisfiesSemverRange('13.5.1', '^11.0.0')).toBe(false);
    expect(satisfiesSemverRange('0.187.0', '^0.187.0')).toBe(true);
    expect(satisfiesSemverRange('0.187.0', '^0.161.0')).toBe(false);
    expect(satisfiesSemverRange('1.2.3', '~1.2.0')).toBe(true);
    expect(satisfiesSemverRange('1.3.0', '~1.2.0')).toBe(false);
    expect(satisfiesSemverRange('1.2.3', 'latest')).toBe(false);

    const compatDir = makeTempDir('minato-compat-');
    fs.mkdirSync(path.join(compatDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(compatDir, 'package.json'),
      JSON.stringify({
        dependencies: {
          react: '^19.0.0',
          'react-dom': '^19.0.0',
          firebase: '^13.5.0',
        },
      })
    );
    fs.writeFileSync(
      path.join(compatDir, 'src', 'main.tsx'),
      `import { initializeApp } from 'firebase/app';\nimport { getAuth } from 'firebase/auth';\nimport { getFirestore } from 'firebase/firestore';\nimport React from 'react';\nimport { createRoot } from 'react-dom/client';\nconsole.log(initializeApp, getAuth, getFirestore, React, createRoot);`
    );
    const okRes = resolveCompatibleModuleRoot(compatDir, path.join(compatDir, 'src', 'main.tsx'));
    expect(okRes.mode).toBe('shared-compatible');
    expect(okRes.moduleRoot).not.toBeNull();

    const incompatDir = makeTempDir('minato-incompat-');
    fs.mkdirSync(path.join(incompatDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(incompatDir, 'package.json'),
      JSON.stringify({
        dependencies: {
          react: '^18.2.0',
          firebase: '^10.0.0',
        },
      })
    );
    fs.writeFileSync(
      path.join(incompatDir, 'src', 'main.tsx'),
      `import { initializeApp } from 'firebase/app';\nimport React from 'react';\nconsole.log(initializeApp, React);`
    );
    const badRes = resolveCompatibleModuleRoot(incompatDir, path.join(incompatDir, 'src', 'main.tsx'));
    expect(badRes.mode).toBe('cdn-importmap');
    expect(badRes.moduleRoot).toBeNull();
    expect(badRes.incompatiblePackages.map((p) => p.name)).toContain('firebase');
    expect(badRes.incompatiblePackages.map((p) => p.name)).toContain('react');
  });

  it('bundles Firebase (app/auth/firestore), React, ReactDOM, npm deps, dynamic imports, TS, Vite aliases, and SVG assets with zero bare specifiers', async () => {
    const dir = makeTempDir('minato-full-npm-');
    fs.mkdirSync(path.join(dir, 'src', 'components'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src', 'assets'), { recursive: true });

    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'full-npm-preview-test',
        type: 'module',
        dependencies: {
          react: '^19.0.0',
          'react-dom': '^19.0.0',
          firebase: '^13.5.0',
          'lucide-react': '^0.475.0',
          three: '^0.187.0',
        },
      })
    );
    fs.writeFileSync(
      path.join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: { '@/*': ['src/*'] },
        },
      })
    );
    fs.writeFileSync(
      path.join(dir, 'vite.config.ts'),
      `import { defineConfig } from 'vite';\nimport path from 'node:path';\nexport default defineConfig({ resolve: { alias: { '@': path.resolve(__dirname, 'src') } } });`
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'assets', 'logo.svg'),
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>`
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'components', 'LazyPanel.tsx'),
      `import { Sparkles } from 'lucide-react';\nimport * as THREE from 'three';\nexport default function LazyPanel() { return <div data-rev={THREE.REVISION}><Sparkles />LazyOk</div>; }`
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'main.tsx'),
      `import React, { Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { initializeApp } from 'firebase/app';
import { getAuth } from 'firebase/auth';
import { getFirestore } from 'firebase/firestore';
import logoUrl from '@/assets/logo.svg';
const LazyPanel = React.lazy(() => import('@/components/LazyPanel'));
const appMeta = { hasInit: typeof initializeApp, hasAuth: typeof getAuth, hasDb: typeof getFirestore, logoUrl };
(window as any).__meta = appMeta;
createRoot(document.getElementById('root')!).render(<Suspense fallback={null}><LazyPanel /></Suspense>);`
    );
    fs.writeFileSync(
      path.join(dir, 'index.html'),
      `<!doctype html><html><head><title>FullNpm</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`
    );

    const aliases = loadProjectPathAliases(dir);
    expect(aliases.some((a) => a.find === '@/')).toBe(true);

    const compat = resolveCompatibleModuleRoot(dir, path.join(dir, 'src', 'main.tsx'));
    expect(compat.mode).toBe('shared-compatible');

    const bundled = await bundlePreviewModuleWithEsbuild(
      path.join(dir, 'src', 'main.tsx'),
      dir,
      false,
      { moduleRoot: compat.moduleRoot, resolveMode: compat.mode, minify: true }
    );
    expect(bundled.remainingBareSpecifiers).toEqual([]);
    expect(findRemainingBareSpecifiers(bundled.code)).toEqual([]);
    expect(bundled.code).toContain('data:image/svg+xml');
    expect(bundled.code).toContain('LazyOk');

    // Serve through real LivePreviewMiddleware: MUST NOT inject CDN importmap (no mixed npm + CDN Firebase!)
    const { server, port } = await startPreviewServer(dir);
    try {
      const tok = (await (
        await fetch(`http://127.0.0.1:${port}/api/live-studio/preview-token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        })
      ).json()) as { previewUrl: string };
      const htmlRes = await fetch(`http://127.0.0.1:${port}${tok.previewUrl}`);
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).not.toContain('<script type="importmap">');
      expect(html).not.toContain('Error compilando módulo de vista previa');
      expect(html).toContain('data-minato-src="src/main.tsx"');
      const csp = htmlRes.headers.get('content-security-policy') || '';
      expect(csp).toContain('https://*.googleapis.com');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 20_000);

  it('generates subpath-aware import maps (firebase/, firebase/app, firebase/auth, firebase/firestore) when falling back to CDN mode and excludes server packages from ?external=', async () => {
    const dirA = makeTempDir('minato-fb-cdn-');
    fs.mkdirSync(path.join(dirA, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dirA, 'package.json'),
      JSON.stringify({
        name: 'older-fb-app',
        dependencies: {
          react: '^18.2.0',
          'react-dom': '^18.2.0',
          firebase: '^11.0.0',
          express: '^4.21.2',
          helmet: '^9.0.0',
          '@types/three': '^0.160.0',
        },
      })
    );
    fs.writeFileSync(
      path.join(dirA, 'src', 'main.tsx'),
      `import {
  initializeApp
} from 'firebase/app';
import { getAuth } from 'firebase/auth';
import { getFirestore } from 'firebase/firestore';
import { getStorage } from 'firebase/storage';
console.log(initializeApp, getAuth, getFirestore, getStorage);`
    );
    fs.writeFileSync(
      path.join(dirA, 'index.html'),
      `<!doctype html><html><head><title>OlderFB</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`
    );

    const dirLegacy = makeTempDir('minato-legacy-html-');
    fs.writeFileSync(
      path.join(dirLegacy, 'index.html'),
      `<!doctype html><html><head><title>LegacyHTML</title></head><body><div id="app">StaticOk</div></body></html>`
    );

    const { server, port, ws } = await startPreviewServer(dirA);
    try {
      const tokA = (await (
        await fetch(`http://127.0.0.1:${port}/api/live-studio/preview-token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        })
      ).json()) as { previewUrl: string };
      const htmlA = await (await fetch(`http://127.0.0.1:${port}${tokA.previewUrl}`)).text();
      const impMatch = htmlA.match(/<script type="importmap">([\s\S]*?)<\/script>/);
      expect(impMatch).not.toBeNull();
      const parsed = JSON.parse(impMatch![1].trim()) as { imports: Record<string, string> };
      expect(parsed.imports.firebase).toBe('https://esm.sh/firebase@11.0.0');
      expect(parsed.imports['firebase/']).toBe('https://esm.sh/firebase@11.0.0/');
      expect(parsed.imports['firebase/app']).toBe('https://esm.sh/firebase@11.0.0/app');
      expect(parsed.imports['firebase/auth']).toBe('https://esm.sh/firebase@11.0.0/auth');
      expect(parsed.imports['firebase/firestore']).toBe('https://esm.sh/firebase@11.0.0/firestore');
      expect(parsed.imports['firebase/storage']).toBe('https://esm.sh/firebase@11.0.0/storage');
      expect(parsed.imports.express).toBeUndefined();
      expect(parsed.imports.helmet).toBeUndefined();
      expect(impMatch![1]).not.toContain('external=express');
      expect(impMatch![1]).not.toContain('@types/three');

      // Switch to plain legacy HTML project -> isolated and clean
      ws.authorizeProject(dirLegacy);
      const tokB = (await (
        await fetch(`http://127.0.0.1:${port}/api/live-studio/preview-token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        })
      ).json()) as { previewUrl: string };
      const htmlB = await (await fetch(`http://127.0.0.1:${port}${tokB.previewUrl}`)).text();
      expect(htmlB).toContain('StaticOk');
      expect(htmlB).not.toContain('firebase/app');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
