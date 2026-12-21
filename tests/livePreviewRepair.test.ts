import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { inspectProjectDependencies } from '../server/capabilities/dependencyInspector.ts';
import {
  classifyPreviewError,
  normalizeThreeCdnImports,
  runLiveStudioWorkspaceValidation,
} from '../server/capabilities/livePreviewValidator.ts';
import {
  createLivePreviewMiddleware,
  createLiveStudioRouter,
} from '../server/routes/liveStudio.ts';
import { WorkspaceManager } from '../server/workspace.ts';

describe('Live Preview Integral Repair — regression suite', () => {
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

  it('validates valid package.json and flags corrupt/truncated package.json as json_invalid', async () => {
    const goodDir = makeTempDir('minato-pkg-good-');
    fs.writeFileSync(
      path.join(goodDir, 'package.json'),
      JSON.stringify({ name: 'good-app', version: '1.0.0', dependencies: { three: '^0.160.0' } })
    );
    fs.writeFileSync(path.join(goodDir, 'index.html'), '<!doctype html><html><body><div id="canvas-container"></div></body></html>');
    const goodDep = inspectProjectDependencies(goodDir);
    expect(goodDep.packageJsonValid).toBe(true);
    expect(goodDep.packageJsonError).toBeUndefined();

    const badDir = makeTempDir('minato-pkg-bad-');
    fs.writeFileSync(path.join(badDir, 'package.json'), '{\n  "name": "broken",\n  "version": "1.0.0",\n  ...');
    fs.writeFileSync(path.join(badDir, 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>');
    const badDep = inspectProjectDependencies(badDir);
    expect(badDep.packageJsonValid).toBe(false);
    expect(badDep.packageJsonError).toBeTruthy();

    const ws = new WorkspaceManager();
    ws.authorizeProject(badDir);
    const report = await runLiveStudioWorkspaceValidation(ws, badDir);
    expect(report.ok).toBe(false);
    const pkgStage = report.stages.find((s) => s.stage === 'package_json');
    expect(pkgStage?.status).toBe('FAIL');
    expect(pkgStage?.category).toBe('json_invalid');
  });

  it('detects missing dependencies and Three.js version conflicts across package.json and CDN imports', async () => {
    const dir = makeTempDir('minato-three-conflict-');
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'conflict-app', dependencies: { three: '^0.146.0' } })
    );
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><body><div id="canvas-container"></div></body></html>');
    fs.writeFileSync(
      path.join(dir, 'app.js'),
      `import * as THREE from 'https://unpkg.com/three@0.165.0/build/three.module.js';\nimport 'some-missing-pkg';\nconsole.log(THREE);`
    );

    const ws = new WorkspaceManager();
    ws.authorizeProject(dir);
    const report = await runLiveStudioWorkspaceValidation(ws, dir);
    expect(report.threeVersions).toContain('0.146.0');
    expect(report.threeVersions).toContain('0.165.0');
    const depStage = report.stages.find((s) => s.stage === 'dependencies');
    expect(depStage?.status).toBe('FAIL');
    expect(depStage?.category).toBe('dependency_conflict');
  });

  it('normalizes direct CDN Three.js & addon URLs to canonical bare specifiers for single-instance resolution', () => {
    const input = [
      `import * as THREE from 'https://unpkg.com/three@0.165.0/build/three.module.js';`,
      `import { OrbitControls } from 'https://unpkg.com/three@0.165.0/examples/jsm/controls/OrbitControls.js';`,
      `import { RoomEnvironment } from 'https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/environments/RoomEnvironment.js';`,
    ].join('\n');
    const res = normalizeThreeCdnImports(input);
    expect(res.rewrittenCount).toBe(3);
    expect(res.code).toContain(`from 'three'`);
    expect(res.code).toContain(`from 'three/addons/controls/OrbitControls.js'`);
    expect(res.code).toContain(`from 'three/addons/environments/RoomEnvironment.js'`);
    expect(res.detectedVersions.sort()).toEqual(['0.160.0', '0.165.0']);
  });

  it('classifies missing container, mount errors, dependency conflicts, compile errors, and invalid JSON', () => {
    expect(classifyPreviewError('TypeError: can\'t access property "appendChild", container is null')).toBe('missing_container');
    expect(classifyPreviewError("TypeError: Cannot read properties of null (reading 'appendChild')")).toBe('missing_container');
    expect(classifyPreviewError('WARNING: Multiple instances of Three.js being imported.')).toBe('dependency_conflict');
    expect(classifyPreviewError('Expecting property name enclosed in double quotes in package.json')).toBe('json_invalid');
    expect(classifyPreviewError('Could not resolve "three/addons/foo.js"')).toBe('module_resolution_error');
    expect(classifyPreviewError('Error compilando módulo de vista previa: Unexpected token')).toBe('compile_error');
    expect(classifyPreviewError('createRoot(...): failed to mount')).toBe('mount_error');
  });

  it('rewrites mixed Three.js CDN imports + importmap to one instance, updates after edits, switches projects, and recovers from compile errors', async () => {
    const dirA = makeTempDir('minato-lp-a-');
    fs.writeFileSync(
      path.join(dirA, 'package.json'),
      JSON.stringify({ name: 'app-a', dependencies: { three: '^0.160.0' } })
    );
    fs.writeFileSync(
      path.join(dirA, 'index.html'),
      `<!doctype html><html><head><title>App A</title></head><body><div id="canvas-container"></div><script type="importmap">{"imports":{"three":"https://unpkg.com/three@0.160.0/build/three.module.js","three/addons/":"https://unpkg.com/three@0.160.0/examples/jsm/"}}</script><script type="module" src="./app.js"></script></body></html>`
    );
    fs.writeFileSync(
      path.join(dirA, 'app.js'),
      `import * as THREE from 'https://unpkg.com/three@0.165.0/build/three.module.js';\nimport { OrbitControls } from 'https://unpkg.com/three@0.165.0/examples/jsm/controls/OrbitControls.js';\nwindow.__ok = [Boolean(THREE), Boolean(OrbitControls), 'v1'];`
    );

    const dirB = makeTempDir('minato-lp-b-');
    fs.writeFileSync(
      path.join(dirB, 'index.html'),
      `<!doctype html><html><head><title>App B</title></head><body><div id="root">Project B Ready</div></body></html>`
    );

    const { server, port, ws } = await startPreviewServer(dirA);
    try {
      const tokA = await (
        await fetch(`http://127.0.0.1:${port}/api/live-studio/preview-token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        })
      ).json() as { previewUrl: string };

      const htmlA = await (await fetch(`http://127.0.0.1:${port}${tokA.previewUrl}`)).text();
      expect(htmlA).toContain('"three/examples/jsm/"');
      // Extract embedded base64 script and verify direct 0.165.0 CDN import was rewritten to bare 'three'
      const b64Match = htmlA.match(/var b64 = "([^"]+)"/);
      expect(b64Match).toBeTruthy();
      const decoded = Buffer.from(b64Match![1], 'base64').toString('utf-8');
      expect(decoded).not.toContain('unpkg.com/three@0.165.0');
      expect(decoded).toContain('three');
      expect(decoded).toContain('v1');

      // Update code -> verify preview reflects new version
      fs.writeFileSync(
        path.join(dirA, 'app.js'),
        `import * as THREE from 'three';\nwindow.__ok = [Boolean(THREE), 'v2'];`
      );
      const htmlA2 = await (await fetch(`http://127.0.0.1:${port}${tokA.previewUrl}`)).text();
      const b64Match2 = htmlA2.match(/var b64 = "([^"]+)"/);
      expect(Buffer.from(b64Match2![1], 'base64').toString('utf-8')).toContain('v2');

      // Introduce compile error -> verify structured error fallback without crashing server
      fs.writeFileSync(path.join(dirA, 'app.js'), `export const broken = (`);
      const htmlErr = await (await fetch(`http://127.0.0.1:${port}${tokA.previewUrl}`)).text();
      expect(htmlErr).toContain('Error compilando módulo de vista previa');

      // Recover after compile error
      fs.writeFileSync(path.join(dirA, 'app.js'), `window.__recovered = true;`);
      const htmlRec = await (await fetch(`http://127.0.0.1:${port}${tokA.previewUrl}`)).text();
      const b64Rec = htmlRec.match(/var b64 = "([^"]+)"/);
      expect(Buffer.from(b64Rec![1], 'base64').toString('utf-8')).toContain('__recovered');

      // Switch project to B -> preview serves Project B cleanly
      ws.authorizeProject(dirB);
      const tokB = await (
        await fetch(`http://127.0.0.1:${port}/api/live-studio/preview-token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        })
      ).json() as { previewUrl: string };
      const htmlB = await (await fetch(`http://127.0.0.1:${port}${tokB.previewUrl}`)).text();
      expect(htmlB).toContain('Project B Ready');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('compiles .jsx files containing TypeScript annotations without Expected ";" but found ":" errors', async () => {
    const dir = makeTempDir('minato-jsx-ts-fallback-');
    fs.mkdirSync(path.join(dir, 'src', 'components'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'index.html'),
      `<!doctype html><html><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>`
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'main.jsx'),
      `import React from 'react';\nimport { createRoot } from 'react-dom/client';\nimport SpaceExplorer from './components/SpaceExplorer.jsx';\ncreateRoot(document.getElementById('root')).render(<SpaceExplorer />);`
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'components', 'SpaceExplorer.jsx'),
      `import { useEffect, useRef } from 'react';\nconst SpaceExplorer = () => {\n  const containerRef = useRef<HTMLDivElement>(null);\n  useEffect(() => {\n    let animationId: number;\n    const onEvent = (e: Event) => { e.preventDefault(); };\n    animationId = requestAnimationFrame(() => {});\n    window.addEventListener('resize', onEvent);\n    return () => { cancelAnimationFrame(animationId); window.removeEventListener('resize', onEvent); };\n  }, []);\n  return <div ref={containerRef} />;\n};\nexport default SpaceExplorer;`
    );

    const { server, port } = await startPreviewServer(dir);
    try {
      const tok = (await (
        await fetch(`http://127.0.0.1:${port}/api/live-studio/preview-token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        })
      ).json()) as { previewUrl: string };

      const html = await (await fetch(`http://127.0.0.1:${port}${tok.previewUrl}`)).text();
      expect(html).not.toContain('Error compilando módulo de vista previa');
      expect(html).not.toContain('Expected ";" but found ":"');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
