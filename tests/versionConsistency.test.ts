import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  MINATO_BRAND_NAME,
  MINATO_RELEASE_LABEL,
  MINATO_VERSION,
  MINATO_VERSION_TAG,
} from '../shared/version.ts';
import {
  CURRENT_STUDIO_VERSION,
  ExtensionRegistry,
} from '../server/engineering/extensions/registry.ts';
import { VersionedPersistenceManager } from '../server/engineering/persistence.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('MINATO 4.8.0 — Consistencia oficial de versión', () => {
  it('mantiene una fuente única de verdad en 4.8.0 sincronizada con package.json, metadata.json e index.html', () => {
    expect(MINATO_BRAND_NAME).toBe('MINATO Beta');
    expect(MINATO_VERSION).toBe('4.8.0');
    expect(MINATO_VERSION_TAG).toBe('v4.8.0');
    expect(MINATO_RELEASE_LABEL).toBe('MINATO Beta · v4.8.0');

    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf-8')
    ) as { version: string };
    expect(pkg.version).toBe(MINATO_VERSION);

    const metadata = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'metadata.json'), 'utf-8')
    ) as { name: string; version: string };
    expect(metadata.name).toBe(MINATO_BRAND_NAME);
    expect(metadata.version).toBe(MINATO_VERSION);

    const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf-8');
    expect(html).toContain(`<meta name="app-version" content="${MINATO_VERSION}" />`);
  });

  it('sincroniza backend, extensiones integradas y frontend sin referencias activas a 3.1.1', () => {
    expect(CURRENT_STUDIO_VERSION).toBe('4.8.0');
    const registry = new ExtensionRegistry(
      new VersionedPersistenceManager(makeTempDir('minato-ver-'))
    );
    const exts = registry.list();
    expect(exts.length).toBeGreaterThan(0);
    expect(exts.every((ext) => ext.manifest.version === '4.8.0')).toBe(true);
    expect(exts.every((ext) => ext.compatible)).toBe(true);

    const activeSourceFiles = [
      'server.ts',
      'server/engineering/extensions/registry.ts',
      'server/capabilities/webResearch.ts',
      'server/capabilities/repoResearch.ts',
      'server/mcp/client.ts',
      'src/App.tsx',
      'src/components/DashboardTab.tsx',
      'src/components/SettingsTab.tsx',
      'src/components/EngineeringTab.tsx',
      'README.md',
      'security_spec.md',
      'package.json',
      'metadata.json',
      'index.html',
    ];

    for (const relPath of activeSourceFiles) {
      const content = fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf-8');
      expect(content, `${relPath} aún contiene referencia activa a 3.1.1`).not.toContain('3.1.1');
    }

    const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf-8');
    expect(serverSrc).toContain("from './shared/version.ts'");
    expect(serverSrc).toContain('version: MINATO_VERSION');
  });
});
