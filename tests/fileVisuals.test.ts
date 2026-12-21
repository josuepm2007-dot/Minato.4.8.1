import { describe, expect, it } from 'vitest';
import {
  resolveFileVisual,
  resolveFolderVisual,
} from '../src/components/file-explorer/fileVisuals';

describe('fileVisuals resolver', () => {
  it('prioritizes special filenames over generic extensions', () => {
    expect(resolveFileVisual('package.json').id).toBe('package-json');
    expect(resolveFileVisual('package.json').tech).toBe('Node.js');
    expect(resolveFileVisual('tsconfig.json').id).toBe('tsconfig');
    expect(resolveFileVisual('vite.config.ts').id).toBe('vite');
    expect(resolveFileVisual('tailwind.config.js').id).toBe('tailwind');
    expect(resolveFileVisual('next.config.mjs').id).toBe('nextjs');
    expect(resolveFileVisual('firebase.json').id).toBe('firebase');
    expect(resolveFileVisual('firestore.rules').id).toBe('firebase');
    expect(resolveFileVisual('Dockerfile').id).toBe('docker');
    expect(resolveFileVisual('docker-compose.yml').id).toBe('docker');
    expect(resolveFileVisual('.gitignore').id).toBe('git');
    expect(resolveFileVisual('.github/workflows/ci.yml').id).toBe('github');
    expect(resolveFileVisual('schema.prisma').id).toBe('prisma');
    expect(resolveFileVisual('.env.example').id).toBe('env');
    expect(resolveFileVisual('requirements.txt').id).toBe('python-cfg');
    expect(resolveFileVisual('Cargo.toml').id).toBe('rust-cfg');
    expect(resolveFileVisual('go.mod').id).toBe('go-cfg');
  });

  it('recognizes web, backend, data, shell, and framework extensions', () => {
    expect(resolveFileVisual('index.html').id).toBe('html');
    expect(resolveFileVisual('styles.css').id).toBe('css');
    expect(resolveFileVisual('theme.scss').id).toBe('scss');
    expect(resolveFileVisual('app.js').id).toBe('js');
    expect(resolveFileVisual('server.ts').id).toBe('ts');
    expect(resolveFileVisual('Hero.jsx').id).toBe('jsx');
    expect(resolveFileVisual('App.tsx').id).toBe('tsx');
    expect(resolveFileVisual('main.py').id).toBe('python');
    expect(resolveFileVisual('Main.java').id).toBe('java');
    expect(resolveFileVisual('core.c').id).toBe('c');
    expect(resolveFileVisual('engine.cpp').id).toBe('cpp');
    expect(resolveFileVisual('Program.cs').id).toBe('csharp');
    expect(resolveFileVisual('index.php').id).toBe('php');
    expect(resolveFileVisual('app.rb').id).toBe('ruby');
    expect(resolveFileVisual('main.go').id).toBe('go');
    expect(resolveFileVisual('lib.rs').id).toBe('rust');
    expect(resolveFileVisual('App.kt').id).toBe('kotlin');
    expect(resolveFileVisual('View.swift').id).toBe('swift');
    expect(resolveFileVisual('main.dart').id).toBe('dart');
    expect(resolveFileVisual('data.json').id).toBe('json');
    expect(resolveFileVisual('ci.yaml').id).toBe('yaml');
    expect(resolveFileVisual('feed.xml').id).toBe('xml');
    expect(resolveFileVisual('README.md').id).toBe('readme');
    expect(resolveFileVisual('notes.md').id).toBe('markdown');
    expect(resolveFileVisual('init.sql').id).toBe('sql');
    expect(resolveFileVisual('deploy.sh').id).toBe('shell');
    expect(resolveFileVisual('setup.ps1').id).toBe('powershell');
    expect(resolveFileVisual('schema.graphql').id).toBe('graphql');
    expect(resolveFileVisual('Home.vue').id).toBe('vue');
    expect(resolveFileVisual('Card.svelte').id).toBe('svelte');
    expect(resolveFileVisual('Index.astro').id).toBe('astro');
  });

  it('recognizes all semantic project folders and falls back safely', () => {
    const folders = [
      'src',
      'components',
      'pages',
      'hooks',
      'utils',
      'services',
      'assets',
      'public',
      'styles',
      'api',
      'server',
      'client',
      'database',
      'models',
      'controllers',
      'routes',
      'middleware',
      'tests',
      'docs',
      'config',
      'scripts',
      'integrations',
      'plugins',
      'agents',
      'skills',
      'workspace',
    ];
    for (const f of folders) {
      const visual = resolveFolderVisual(f);
      expect(visual.id).toBe(f);
      expect(visual.color).toMatch(/^#/);
      expect(visual.openColor).toMatch(/^#/);
    }
    expect(resolveFolderVisual('random_unlisted_dir').id).toBe('default');
  });

  it('provides a safe fallback for unknown files', () => {
    const unknown = resolveFileVisual('archivo_sin_extension');
    expect(unknown.id).toBe('unknown');
    expect(unknown.shape).toBe('icon');
    const weird = resolveFileVisual('blob.xyz123');
    expect(weird.id).toBe('unknown');
  });
});
