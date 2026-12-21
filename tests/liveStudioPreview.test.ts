import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createLivePreviewMiddleware,
  createLiveStudioRouter,
} from '../server/routes/liveStudio.ts';
import { WorkspaceManager } from '../server/workspace.ts';

describe('Live Studio preview pipeline', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function startServerForProject(projectDir: string) {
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

  it('rewrites root-relative asset/module URLs, respects explicit /index.html vs /dist/index.html, and resolves public/ & dist/ fallbacks', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-prev-vite-'));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'dist', 'assets'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'public', 'models'), { recursive: true });

    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'three-test-app',
        dependencies: {
          react: '^19.0.0',
          'react-dom': '^19.0.0',
          three: '^0.172.0',
        },
      }),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'index.html'),
      `<!doctype html><html><head><title>Source Entry</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'main.tsx'),
      `import './index.css'; import * as THREE from 'three'; console.log(Boolean(THREE));`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'index.css'),
      `body { background: #050811; }`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'dist', 'index.html'),
      `<!doctype html><html><head><title>Built Entry</title><link rel="stylesheet" crossorigin href="/assets/app.css"></head><body><div id="root">Built</div><img src="/models/thumb.png" /><script type="module" crossorigin src="/assets/app.js"></script></body></html>`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'dist', 'assets', 'app.js'),
      `console.log('built-dist-ok');`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'dist', 'assets', 'app.css'),
      `body { color: #fff; }`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'public', 'models', 'probe.json'),
      `{"ok":true}`,
      'utf-8'
    );

    const { server, port } = await startServerForProject(dir);
    try {
      // 1. Default token uses dist/index.html
      const tokenRes = await fetch(
        `http://127.0.0.1:${port}/api/live-studio/preview-token`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        }
      );
      expect(tokenRes.status).toBe(200);
      const tokenData = (await tokenRes.json()) as {
        previewToken: string;
        previewUrl: string;
      };
      expect(tokenData.previewUrl).toContain('dist/index.html');

      const distHtmlRes = await fetch(`http://127.0.0.1:${port}${tokenData.previewUrl}`);
      expect(distHtmlRes.status).toBe(200);
      const distHtml = await distHtmlRes.text();
      const encodedToken = encodeURIComponent(tokenData.previewToken);
      expect(distHtml).toContain('<title>Built Entry</title>');
      // Root-relative media URLs stay inside token sandbox
      expect(distHtml).toContain(
        `src="/live-preview/p/${encodedToken}/models/thumb.png"`
      );
      // Local CSS and JS are hydrated inline to avoid unauthenticated CORS proxy failures in opaque sandbox
      expect(distHtml).toContain('data-minato-href="dist/assets/app.css"');
      expect(distHtml).toContain('body { color: #fff; }');
      expect(distHtml).toContain('data-minato-src="dist/assets/app.js"');
      expect(distHtml).toContain(
        Buffer.from(`console.log('built-dist-ok');`, 'utf-8').toString('base64')
      );

      // CSP permits WebGL/ESM CDN & scoped preview connect-src instead of 'none'
      const csp = distHtmlRes.headers.get('content-security-policy') || '';
      expect(csp).not.toContain("connect-src 'none'");
      expect(csp).toContain('https://esm.sh');
      expect(csp).toContain(`http://127.0.0.1:${port}/live-preview/`);

      // Rewritten /assets/app.js endpoint still resolves cleanly to dist/assets/app.js
      const distJsRes = await fetch(
        `http://127.0.0.1:${port}/live-preview/p/${encodedToken}/assets/app.js`
      );
      expect(distJsRes.status).toBe(200);
      expect(await distJsRes.text()).toContain('built-dist-ok');

      // Rewritten /models/probe.json resolves cleanly to public/models/probe.json
      const pubRes = await fetch(
        `http://127.0.0.1:${port}/live-preview/p/${encodedToken}/models/probe.json`
      );
      expect(pubRes.status).toBe(200);
      expect(await pubRes.text()).toContain('"ok":true');

      // 2. Explicit selection of /index.html MUST serve source index.html (not hijack to dist/index.html)
      const srcTokenRes = await fetch(
        `http://127.0.0.1:${port}/api/live-studio/preview-token`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ entry: 'index.html' }),
        }
      );
      const srcTokenData = (await srcTokenRes.json()) as {
        previewToken: string;
        previewUrl: string;
      };
      const srcHtmlRes = await fetch(
        `http://127.0.0.1:${port}${srcTokenData.previewUrl}`
      );
      expect(srcHtmlRes.status).toBe(200);
      const srcHtml = await srcHtmlRes.text();
      expect(srcHtml).toContain('<title>Source Entry</title>');
      expect(srcHtml).toContain('data-minato-src="src/main.tsx"');
      // Since no node_modules in this temp dir, importmap for three/react is injected
      expect(srcHtml).toContain('<script type="importmap">');
      expect(srcHtml).toContain('https://esm.sh/three@0.172.0');

      // CSS requested with Sec-Fetch-Dest: script converts to JS stylesheet injector
      const cssAsModRes = await fetch(
        `http://127.0.0.1:${port}/live-preview/p/${encodeURIComponent(srcTokenData.previewToken)}/src/index.css`,
        { headers: { 'Sec-Fetch-Dest': 'script' } }
      );
      expect(cssAsModRes.status).toBe(200);
      expect(cssAsModRes.headers.get('content-type')).toContain('javascript');
      expect(await cssAsModRes.text()).toContain('createElement');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('hydrates nested subfolder Vite projects without node_modules or dist (importmap + esbuild + tailwind CDN)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-prev-nested-'));
    tempDirs.push(dir);
    const subDir = path.join(dir, 'proyecto-nested');
    fs.mkdirSync(path.join(subDir, 'src'), { recursive: true });

    fs.writeFileSync(
      path.join(subDir, 'package.json'),
      JSON.stringify({
        name: 'nested-app',
        dependencies: {
          react: '^18.2.0',
          'react-dom': '^18.2.0',
          'lucide-react': '^0.344.0',
        },
      }),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(subDir, 'index.html'),
      `<!doctype html><html><head><title>Nested</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(subDir, 'src', 'index.css'),
      `@tailwind base;\nbody { color: #00f0ff; }`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(subDir, 'src', 'App.tsx'),
      `export default function App() { return <div>NestedOk</div>; }`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(subDir, 'src', 'main.tsx'),
      `import React from 'react'; import './index.css'; import App from './App'; console.log(Boolean(React), Boolean(App));`,
      'utf-8'
    );

    const { server, port } = await startServerForProject(dir);
    try {
      const tokenRes = await fetch(
        `http://127.0.0.1:${port}/api/live-studio/preview-token`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        }
      );
      expect(tokenRes.status).toBe(200);
      const tokenData = (await tokenRes.json()) as {
        previewToken: string;
        previewUrl: string;
      };
      expect(tokenData.previewUrl).toContain('proyecto-nested/index.html');

      const htmlRes = await fetch(`http://127.0.0.1:${port}${tokenData.previewUrl}`);
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      // Should NOT leave external <script src="/live-preview/.../src/main.tsx">
      expect(html).not.toMatch(/<script\b[^>]*\ssrc\s*=\s*["'][^"']*\/src\/main\.tsx/i);
      expect(html).toContain('data-minato-src="proyecto-nested/src/main.tsx"');
      expect(html).toContain('<script type="importmap">');
      expect(html).toContain('https://esm.sh/react@18.2.0');
      expect(html).toContain('https://cdn.tailwindcss.com');
      expect(html).toContain('should\\s+not\\s+be\\s+used\\s+in\\s+production');

      const b64Match = html.match(/var b64 = "([^"]+)";/);
      expect(b64Match).not.toBeNull();
      const decoded = Buffer.from(b64Match![1], 'base64').toString('utf-8');
      expect(decoded).toContain('NestedOk');
      expect(decoded).toContain('color: #00f0ff');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('recovers default/named export mismatches during preview bundling while flagging missing default exports in static compatibility checks', async () => {
    const { bundlePreviewModuleWithEsbuild } = await import(
      '../server/capabilities/livePreviewValidator.ts'
    );
    const { verifyCrossModuleCompatibility } = await import(
      '../server/engineering/incrementalBuilder.ts'
    );

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-prev-export-shim-'));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'src', 'components'), { recursive: true });

    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'export-shim-test',
        dependencies: {
          react: '^18.2.0',
          'react-dom': '^18.2.0',
          three: '^0.161.0',
          '@react-three/fiber': '^8.15.5',
          '@react-three/drei': '^9.93.0',
        },
      }),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'index.html'),
      `<!doctype html><html><head><title>Shim</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'components', 'InfoPanel.tsx'),
      `export const InfoPanel = () => <div>PanelOk</div>;`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'components', 'Badge.tsx'),
      `export default function Badge() { return <span>BadgeOk</span>; }`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'App.tsx'),
      `import InfoPanel from './components/InfoPanel';\nimport { Badge } from './components/Badge';\nexport default function App() { return <div><InfoPanel /><Badge /></div>; }`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'main.tsx'),
      `import App from './App'; console.log(App);`,
      'utf-8'
    );

    const compat = verifyCrossModuleCompatibility(dir, [
      'src/main.tsx',
      'src/App.tsx',
      'src/components/InfoPanel.tsx',
      'src/components/Badge.tsx',
    ]);
    expect(compat.ok).toBe(false);
    expect(compat.issues.some((i) => i.reason.includes('export default') && i.importSpecifier === './components/InfoPanel')).toBe(true);

    const bundled = await bundlePreviewModuleWithEsbuild(
      path.join(dir, 'src', 'main.tsx'),
      dir,
      true
    );
    expect(bundled.code).toContain('PanelOk');
    expect(bundled.code).toContain('BadgeOk');

    const { server, port } = await startServerForProject(dir);
    try {
      const tokenRes = await fetch(
        `http://127.0.0.1:${port}/api/live-studio/preview-token`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        }
      );
      expect(tokenRes.status).toBe(200);
      const tokenData = (await tokenRes.json()) as { previewUrl: string };
      const html = await (await fetch(`http://127.0.0.1:${port}${tokenData.previewUrl}`)).text();
      expect(html).not.toContain('Error compilando módulo de vista previa');
      expect(html).toContain('data-minato-src="src/main.tsx"');
      expect(html).toContain('https://esm.sh/react-dom@18.2.0?external=react');
      expect(html).toContain('https://esm.sh/@react-three/drei@9.93.0?external=react,react-dom,three,@react-three/fiber');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('auto-mounts implicit src/main.tsx on scriptless public/index.html without package.json and resolves nested src/ fallbacks', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-prev-implicit-'));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'public'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'nested-3d', 'src'), { recursive: true });

    // 1. Bare public/index.html shell with NO <script> tag and NO package.json
    fs.writeFileSync(
      path.join(dir, 'public', 'index.html'),
      `<!doctype html><html><head><title>Scriptless Shell</title></head><body><div id="root"></div></body></html>`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'App.tsx'),
      `import * as THREE from 'three';\nexport function App() { return <div>SolarOk:{THREE.REVISION}</div>; }`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'main.tsx'),
      `import React from 'react';\nimport { createRoot } from 'react-dom/client';\nimport { App } from './App';\ncreateRoot(document.getElementById('root')!).render(<App />);`,
      'utf-8'
    );

    // 2. Nested HTML referencing src="main.ts" when actual file is nested-3d/src/main.tsx
    fs.writeFileSync(
      path.join(dir, 'nested-3d', 'index.html'),
      `<!doctype html><html><head><title>Nested3D</title></head><body><script type="module" src="main.ts"></script></body></html>`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'nested-3d', 'src', 'main.tsx'),
      `import * as THREE from 'three'; console.log('NestedSolar3DOk', Boolean(THREE));`,
      'utf-8'
    );

    const { server, port } = await startServerForProject(dir);
    try {
      const valRes = await fetch(`http://127.0.0.1:${port}/api/live-studio/validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(valRes.status).toBe(200);
      const valData = (await valRes.json()) as {
        esbuildBundleOk: boolean | null;
        runtime: { previewEntry: string };
      };
      expect(valData.runtime.previewEntry).toBe('public/index.html');
      expect(valData.esbuildBundleOk).toBe(true);

      // Fetch default preview (public/index.html) -> should auto-mount src/main.tsx + importmap + blank detector
      const tokRes = await fetch(`http://127.0.0.1:${port}/api/live-studio/preview-token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const tokData = (await tokRes.json()) as { previewUrl: string };
      const html = await (await fetch(`http://127.0.0.1:${port}${tokData.previewUrl}`)).text();
      expect(html).toContain('data-minato-src="src/main.tsx"');
      expect(html).toContain('<script type="importmap">');
      expect(html).toContain('https://esm.sh/react@');
      expect(html).toContain('https://esm.sh/three@');
      expect(html).toContain('preview-blank');

      const b64Match = html.match(/var b64 = "([^"]+)";/);
      expect(b64Match).not.toBeNull();
      const decoded = Buffer.from(b64Match![1], 'base64').toString('utf-8');
      expect(decoded).toContain('SolarOk:');

      // Fetch nested-3d/index.html -> main.ts resolves to nested-3d/src/main.tsx
      const tok2 = (await (
        await fetch(`http://127.0.0.1:${port}/api/live-studio/preview-token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ entry: 'nested-3d/index.html' }),
        })
      ).json()) as { previewUrl: string };
      const html2 = await (await fetch(`http://127.0.0.1:${port}${tok2.previewUrl}`)).text();
      expect(html2).toContain('data-minato-src="nested-3d/src/main.tsx"');
      expect(html2).toContain('https://esm.sh/three@');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
