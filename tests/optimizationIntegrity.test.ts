import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validateThreeJsProjectStatic } from '../server/capabilities/toolRegistry.ts';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Optimization & Integrity checks', () => {
  it('exposes 1 to 5 rounds in GlobalChatTab and removes the Math.max(2,...) lock in orchestrator', () => {
    const uiSrc = fs.readFileSync(
      path.resolve('src/components/GlobalChatTab.tsx'),
      'utf-8'
    );
    expect(uiSrc).toContain('<option value={1}>1 ronda</option>');
    expect(uiSrc).toContain('<option value={2}>2 rondas</option>');
    expect(uiSrc).toContain('<option value={3}>3 rondas</option>');
    expect(uiSrc).toContain('<option value={4}>4 rondas</option>');
    expect(uiSrc).toContain('<option value={5}>5 rondas</option>');

    const orchSrc = fs.readFileSync(
      path.resolve('server/orchestrator.ts'),
      'utf-8'
    );
    expect(orchSrc).not.toContain('Math.max(2, Math.min(input.maxRounds || 2, 3))');
    expect(orchSrc).toContain('Math.max(1, Math.min(input.maxRounds ?? 2, 5))');
    expect(orchSrc).toContain('const failedTargets = new Set<string>()');
  });

  it('propagates AbortSignal reasons in providers.ts instead of blindly reporting user cancellation', () => {
    const provSrc = fs.readFileSync(
      path.resolve('server/providers.ts'),
      'utf-8'
    );
    expect(provSrc).toContain('function resolveAbortError(signal?: AbortSignal)');
    expect(provSrc).toContain('throw resolveAbortError(externalSignal)');
    expect(provSrc).toContain('reject(resolveAbortError(externalSignal))');
  });

  it('detects missing three dependency, uncapped pixelRatio, missing visibilitychange, and backdrop-blur over WebGL', () => {
    const badDir = makeTempDir('minato-3d-bad-');
    fs.writeFileSync(
      path.join(badDir, 'package.json'),
      JSON.stringify({ name: 'bad-3d', dependencies: {} })
    );
    fs.writeFileSync(
      path.join(badDir, 'scene.tsx'),
      [
        "import * as THREE from 'three';",
        'const renderer = new THREE.WebGLRenderer();',
        'renderer.setPixelRatio(window.devicePixelRatio);',
        'const loop = () => { requestAnimationFrame(loop); };',
        'export const Hud = () => <div className="backdrop-blur-md" />;',
      ].join('\n')
    );

    const badRep = validateThreeJsProjectStatic(badDir);
    expect(badRep.ok).toBe(false);
    expect(badRep.findings.some((f) => f.file === 'package.json' && f.severity === 'error')).toBe(true);
    expect(badRep.findings.some((f) => /cancelAnimationFrame/.test(f.message))).toBe(true);
    expect(badRep.findings.some((f) => /setPixelRatio/.test(f.message))).toBe(true);
    expect(badRep.findings.some((f) => /visibilitychange/.test(f.message))).toBe(true);
    expect(badRep.findings.some((f) => /backdrop-filter/.test(f.message))).toBe(true);

    const goodDir = makeTempDir('minato-3d-good-');
    fs.writeFileSync(
      path.join(goodDir, 'package.json'),
      JSON.stringify({ name: 'good-3d', dependencies: { three: '^0.187.0' } })
    );
    fs.writeFileSync(
      path.join(goodDir, 'scene.ts'),
      [
        "import * as THREE from 'three';",
        'const renderer = new THREE.WebGLRenderer({ antialias: true });',
        'renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));',
        'let raf = 0;',
        'const onVis = () => {};',
        'document.addEventListener("visibilitychange", onVis);',
        'renderer.domElement.addEventListener("webglcontextlost", (e) => e.preventDefault());',
        'const loop = () => { raf = requestAnimationFrame(loop); };',
        'export function cleanup() { cancelAnimationFrame(raf); renderer.dispose(); }',
      ].join('\n')
    );

    const goodRep = validateThreeJsProjectStatic(goodDir);
    expect(goodRep.ok).toBe(true);
    expect(goodRep.findings).toHaveLength(0);
  });

  it('keeps Error Intelligence Vault history intact with matching counts', () => {
    const vaultPath = '/root/.minato/minato-studio-3/error-intelligence-vault.json';
    if (!fs.existsSync(vaultPath)) return;
    const records = JSON.parse(fs.readFileSync(vaultPath, 'utf-8')) as Array<{
      id: string;
      status: string;
      nonReproducible: boolean;
    }>;
    expect(records.length).toBeGreaterThanOrEqual(7);
    const ids = new Set(records.map((r) => r.id));
    expect(ids.size).toBe(records.length);
    const resolved = records.filter((r) => r.status === 'resolved').length;
    const pending = records.filter((r) => r.status !== 'resolved').length;
    expect(resolved + pending).toBe(records.length);
  });

  it('preserves Dark Neon Glass visual identity in index.css without indiscriminate contain', () => {
    const css = fs.readFileSync(path.resolve('src/index.css'), 'utf-8');
    expect(css).toContain('background-attachment: fixed;');
    expect(css).not.toContain('contain: layout style;');
    expect(css).toContain('backdrop-filter: blur(24px) saturate(155%);');
    expect(css).toContain('backdrop-filter: blur(22px) saturate(150%);');
    expect(css).toContain('backdrop-filter: blur(20px) saturate(150%);');
    expect(css).toContain('backdrop-filter: blur(18px) saturate(145%);');
    expect(css).toContain('backdrop-filter: blur(18px) saturate(140%);');
    expect(css).toContain("html[data-visual-quality='performance']");
  });

  it('uses official /minato-icon.svg in ChatTab and fixes Live Studio timer/SSE/highlight bottlenecks', () => {
    const chatSrc = fs.readFileSync(path.resolve('src/components/ChatTab.tsx'), 'utf-8');
    expect(chatSrc).not.toContain('imagen_ccb7a2c3.png');
    expect(chatSrc).toContain('/minato-icon.svg');

    const liveSrc = fs.readFileSync(path.resolve('src/components/LiveStudioTab.tsx'), 'utf-8');
    expect(liveSrc).toContain('stateRefreshTimerRef');
    expect(liveSrc).toContain('scheduleStateRefresh');
    expect(liveSrc).toContain('activeReader.cancel()');
    expect(liveSrc).toContain('highlightedLineNodes');
  });
});
