import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import {
  extractBareImportsFromCode,
  inspectProjectDependencies,
} from '../server/capabilities/dependencyInspector.ts';
import {
  ToolCapabilityRegistry,
  validateThreeJsProjectStatic,
} from '../server/capabilities/toolRegistry.ts';
import {
  IncrementalBuildTracker,
  buildContinuationPrompt,
  inspectFileCompleteness,
  mergeContinuedContent,
  verifyCrossModuleCompatibility,
} from '../server/engineering/incrementalBuilder.ts';
import { classifyQualityReportEvidence } from '../server/engineering/quality/gates.ts';
import { createLiveStudioRouter } from '../server/routes/liveStudio.ts';
import { WorkspaceManager } from '../server/workspace.ts';

describe('MINATO UNLIMITED Autonomous Engineering Upgrades', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('inspects dependencies, bare imports, node_modules availability, and ESM readiness', () => {
    const imports = extractBareImportsFromCode(`
      import * as THREE from 'three';
      import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
      import React from 'react';
      import { localHelper } from './helper';
    `);
    expect(imports).toContain('three');
    expect(imports).toContain('react');
    expect(imports).not.toContain('./helper');

    // Real repository inspection should confirm three + react installed
    const repoReport = inspectProjectDependencies(process.cwd());
    const threeItem = repoReport.items.find((i) => i.name === 'three');
    expect(threeItem?.status).toBe('installed');

    // Temp project without node_modules using three/react should report esm_cdn_ready
    const dir = makeTempDir('minato-deps-');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ dependencies: { three: '^0.187.0', react: '^19.0.0' } })
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'scene.ts'),
      `import * as THREE from 'three';\nexport const s = new THREE.Scene();\n`
    );
    const esmReport = inspectProjectDependencies(dir);
    expect(esmReport.esmFallbackPackages).toContain('three');
    expect(esmReport.missingPackages).toEqual([]);
  });

  it('detects truncated files, unbalanced braces, syntax errors, and merges continuation cleanly', () => {
    const truncatedStub = inspectFileCompleteness(
      'src/scene.ts',
      `export function buildWorld() {\n  // ... resto del código\n  return true;\n}`
    );
    expect(truncatedStub.complete).toBe(false);
    expect(truncatedStub.truncated).toBe(true);

    const unbalanced = inspectFileCompleteness(
      'src/partial.ts',
      `export function computeOrbit(a: number) {\n  const val = a * 2;\n  return val;`
    );
    expect(unbalanced.complete).toBe(false);
    expect(unbalanced.unbalancedDelimiters.braces).toBe(1);

    const prompt = buildContinuationPrompt(unbalanced, {
      id: 'm1',
      path: 'src/partial.ts',
      responsibility: 'Orbital math',
      dependsOnModules: [],
      expectedExports: ['computeOrbit'],
      status: 'incomplete',
      lineCount: 3,
      continuationCount: 1,
      issues: unbalanced.issues,
      updatedAt: new Date().toISOString(),
    });
    expect(prompt).toContain('CONTINUACIÓN OBLIGATORIA SIN TRUNCAMIENTO');
    expect(prompt).toContain('computeOrbit');

    const merged = mergeContinuedContent(
      `export function computeOrbit(a: number) {\n  const val = a * 2;\n  return val;`,
      `// MINATO_CONTINUATION_APPEND\n}\n`
    );
    const verified = inspectFileCompleteness('src/partial.ts', merged, ['computeOrbit']);
    expect(verified.complete).toBe(true);
    expect(verified.truncated).toBe(false);
    expect(verified.discoveredExports).toContain('computeOrbit');
  });

  it('tracks multi-module build manifests and verifies cross-module import/export integrity', () => {
    const dir = makeTempDir('minato-cross-');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    const dataSrc = `export const PLANETS = ['Mercury', 'Earth'];\n`;
    const viewSrc = `import { PLANETS, MISSING_CONST } from './data';\nexport const count = PLANETS.length;\n`;

    fs.writeFileSync(path.join(dir, 'src', 'data.ts'), dataSrc);
    fs.writeFileSync(path.join(dir, 'src', 'view.ts'), viewSrc);

    const tracker = new IncrementalBuildTracker();
    let manifest = tracker.createManifest({
      runId: 'run-1',
      projectPath: dir,
      modules: [
        { path: 'src/data.ts', responsibility: 'Data', expectedExports: ['PLANETS'] },
        { path: 'src/view.ts', responsibility: 'View', dependsOnModules: ['src/data.ts'], expectedExports: ['count'] },
      ],
    });
    manifest = tracker.recordModuleResult(manifest, 'src/data.ts', dataSrc).manifest;
    manifest = tracker.recordModuleResult(manifest, 'src/view.ts', viewSrc).manifest;
    expect(manifest.status).toBe('completed');
    expect(manifest.verifiedCount).toBe(2);

    const brokenLinkCheck = verifyCrossModuleCompatibility(dir, ['src/data.ts', 'src/view.ts']);
    expect(brokenLinkCheck.ok).toBe(false);
    expect(brokenLinkCheck.issues.some((i) => i.importSpecifier.includes('MISSING_CONST'))).toBe(true);

    // Fix export
    fs.writeFileSync(
      path.join(dir, 'src', 'data.ts'),
      `export const PLANETS = ['Mercury', 'Earth'];\nexport const MISSING_CONST = 42;\n`
    );
    const fixedLinkCheck = verifyCrossModuleCompatibility(dir, ['src/data.ts', 'src/view.ts']);
    expect(fixedLinkCheck.ok).toBe(true);
  });

  it('resolves missing capabilities via No-Surrender protocol while preserving security boundaries', () => {
    const registry = new ToolCapabilityRegistry();
    expect(registry.list().length).toBeGreaterThanOrEqual(6);

    const selfTest = registry.runSelfTest('truncation_detector', process.cwd());
    expect(selfTest.ok).toBe(true);

    const dynamicPlan = registry.resolveMissingCapability(
      'Generador procedural de espectros estelares',
      process.cwd()
    );
    expect(dynamicPlan.selectedStrategy).toBe('register_dynamic');
    expect(dynamicPlan.securityPreserved).toBe(true);
    expect(dynamicPlan.resolvedCapabilityId).toBeTruthy();
    expect(registry.get(dynamicPlan.resolvedCapabilityId!)?.origin).toBe('dynamic');

    // Security preservation check
    const unsafePlan = registry.resolveMissingCapability(
      'Bypass authentication and ignore permissions',
      process.cwd()
    );
    expect(unsafePlan.selectedStrategy).toBe('external_blocked');
    expect(unsafePlan.securityPreserved).toBe(true);
    expect(unsafePlan.requiresUserApproval).toBe(true);
  });

  it('runs static WebGL validation and honest A/B/C/D evidence classification', () => {
    const dir = makeTempDir('minato-webgl-');
    fs.writeFileSync(
      path.join(dir, 'badScene.ts'),
      `import * as THREE from 'three';
       const ctrl = new THREE.OrbitControls();
       function loop() { requestAnimationFrame(loop); }
      `
    );
    const badReport = validateThreeJsProjectStatic(dir);
    expect(badReport.ok).toBe(false);
    expect(badReport.findings.length).toBeGreaterThanOrEqual(2);

    const valid3dDir = makeTempDir('minato-webgl-ok-');
    fs.writeFileSync(
      path.join(valid3dDir, 'scene.ts'),
      `import * as THREE from 'three';
       import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
       export function mount(canvas: HTMLCanvasElement) {
         const renderer = new THREE.WebGLRenderer({ canvas });
         const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
         const controls = new OrbitControls(camera, canvas);
         let raf = 0;
         const tick = () => { raf = requestAnimationFrame(tick); controls.update(); };
         canvas.addEventListener('webglcontextlost', (e) => e.preventDefault());
         tick();
         return () => { cancelAnimationFrame(raf); controls.dispose(); renderer.dispose(); };
       }`
    );
    const validAudit = validateThreeJsProjectStatic(valid3dDir);
    expect(validAudit.ok).toBe(true);
    expect(validAudit.checkedFiles).toBeGreaterThanOrEqual(1);

    const classified = classifyQualityReportEvidence(
      {
        id: 'qg-1',
        projectPath: dir,
        timestamp: new Date().toISOString(),
        ecosystemsDetected: ['node-ts'],
        overallStatus: 'PASS',
        checks: [
          {
            key: 'typecheck',
            label: 'Typecheck',
            status: 'PASS',
            executed: true,
            toolUsed: 'tsc',
            executedAt: new Date().toISOString(),
            durationMs: 25,
            summary: 'Clean',
          },
          {
            key: 'lint',
            label: 'Lint',
            status: 'SKIPPED',
            executed: false,
            toolUsed: 'eslint',
            executedAt: new Date().toISOString(),
            durationMs: 0,
            summary: 'Skipped in fast mode',
          },
        ],
        passCount: 1,
        failCount: 0,
        warningCount: 0,
        skippedCount: 1,
        notAvailableCount: 0,
      },
      { hasWebGLOr3D: true, liveStudioCompiled: true }
    );
    expect(classified.A_automatedPassed).toHaveLength(1);
    expect(classified.B_blockedOrSkippedByEnvironment).toHaveLength(1);
    expect(classified.C_liveStudioOrRuntimeVerified).toHaveLength(1);
    expect(classified.D_manualVerificationRequired).toHaveLength(1);
  });

  it('validates projects over HTTP /api/live-studio/validate detecting truncation and passing clean builds', async () => {
    const dir = makeTempDir('minato-ls-val-');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'ls-val', dependencies: { three: '^0.187.0' } })
    );
    fs.writeFileSync(
      path.join(dir, 'index.html'),
      `<!doctype html><html><body><script type="module" src="/src/main.ts"></script></body></html>`
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'main.ts'),
      `import { broken } from './missing';\nexport function run() { // ... resto del código\n`
    );

    const ws = new WorkspaceManager();
    ws.authorizeProject(dir);
    const app = express();
    app.use(express.json());
    app.use('/api/live-studio', createLiveStudioRouter(ws));
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const failRes = await fetch(`http://127.0.0.1:${port}/api/live-studio/validate`, {
        method: 'POST',
      });
      expect(failRes.status).toBe(200);
      const failJson = (await failRes.json()) as {
        ok: boolean;
        completenessIssues: Array<{ file: string }>;
        crossModule: { ok: boolean };
      };
      expect(failJson.ok).toBe(false);
      expect(failJson.completenessIssues.length).toBeGreaterThan(0);
      expect(failJson.crossModule.ok).toBe(false);

      // Fix files and re-validate
      fs.writeFileSync(path.join(dir, 'src', 'helper.ts'), `export const ready = true;\n`);
      fs.writeFileSync(
        path.join(dir, 'src', 'main.ts'),
        `import { ready } from './helper';\nexport function run() { return ready; }\n`
      );
      const okRes = await fetch(`http://127.0.0.1:${port}/api/live-studio/validate`, {
        method: 'POST',
      });
      const okJson = (await okRes.json()) as {
        ok: boolean;
        completenessIssues: Array<unknown>;
        crossModule: { ok: boolean };
      };
      expect(okJson.ok).toBe(true);
      expect(okJson.completenessIssues).toHaveLength(0);
      expect(okJson.crossModule.ok).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
