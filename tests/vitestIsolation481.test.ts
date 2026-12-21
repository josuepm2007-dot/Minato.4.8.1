import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { STUDIO_DATA_ROOT } from '../server/studioStore.ts';
import {
  BACKUPS_ROOT,
  EXPORTS_ROOT,
  SANDBOX_ROOT,
  VERSIONS_ROOT,
  WorkspaceManager,
} from '../server/workspace.ts';

describe('MINATO 4.8.1 — Vitest Isolation from real ~/.minato', () => {
  const realHomeMinato = path.resolve(os.homedir(), '.minato');
  const tmpRoot = path.resolve(os.tmpdir());

  it('points MINATO_DATA_DIR and all persistence roots strictly into os.tmpdir()', () => {
    const dataDir = path.resolve(process.env.MINATO_DATA_DIR || '');
    expect(dataDir).not.toBe('');
    expect(dataDir.startsWith(tmpRoot + path.sep)).toBe(true);
    expect(dataDir === realHomeMinato || dataDir.startsWith(realHomeMinato + path.sep)).toBe(false);

    for (const root of [SANDBOX_ROOT, BACKUPS_ROOT, VERSIONS_ROOT, EXPORTS_ROOT, STUDIO_DATA_ROOT]) {
      const resolved = path.resolve(root);
      expect(resolved === dataDir || resolved.startsWith(dataDir + path.sep)).toBe(true);
      expect(resolved === realHomeMinato || resolved.startsWith(realHomeMinato + path.sep)).toBe(false);
    }
  });

  it('writes workspace files, versions, and backups strictly inside the isolated temp root', () => {
    const wm = new WorkspaceManager();
    const uid = 'iso-check-user';
    const createdPath = wm.createSandboxProject('isolation-smoke', uid);
    expect(path.resolve(createdPath).startsWith(SANDBOX_ROOT + path.sep)).toBe(true);
    expect(path.resolve(createdPath).startsWith(realHomeMinato + path.sep)).toBe(false);

    wm.createFile('notes.txt', 'isolated content 481', true, createdPath, undefined, uid);
    const saved = path.join(createdPath, 'notes.txt');
    expect(fs.existsSync(saved)).toBe(true);
    expect(fs.readFileSync(saved, 'utf-8')).toBe('isolated content 481');

    // Overwrite to trigger a real backup inside BACKUPS_ROOT (must stay in temp dir!)
    wm.saveFile('notes.txt', 'isolated updated 481', true, createdPath, undefined, uid);
    expect(fs.readFileSync(saved, 'utf-8')).toBe('isolated updated 481');
    expect(fs.readdirSync(BACKUPS_ROOT).length).toBeGreaterThanOrEqual(1);
    expect(path.resolve(BACKUPS_ROOT).startsWith(realHomeMinato + path.sep)).toBe(false);
  });
});
