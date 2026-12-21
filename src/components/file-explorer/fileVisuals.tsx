import React from 'react';
import {
  Blocks,
  Bot,
  Boxes,
  Compass,
  Cpu,
  Database,
  File,
  FileArchive,
  FileAudio,
  FileCog,
  FileImage,
  FileLock2,
  FileSpreadsheet,
  FileText,
  FileType,
  FileVideo,
  FolderClosed,
  FolderGit2,
  FolderOpen,
  Globe,
  HardDrive,
  Image as ImageIcon,
  Layers,
  LayoutGrid,
  Palette,
  Plug,
  Puzzle,
  Route,
  Server,
  Settings,
  Shield,
  Sparkles,
  Terminal,
  TestTube2,
  Wrench,
  BookOpen,
  FolderCode,
  Monitor,
  Webhook,
  Anchor,
  Network,
} from 'lucide-react';

export type FileCategory =
  | 'markup'
  | 'style'
  | 'script'
  | 'component'
  | 'backend'
  | 'data'
  | 'config'
  | 'docs'
  | 'shell'
  | 'devops'
  | 'schema'
  | 'asset'
  | 'framework'
  | 'integration'
  | 'unknown';

export interface FileVisualSpec {
  id: string;
  label: string;
  glyph: string;
  color: string;
  bgTint: string;
  ringColor: string;
  category: FileCategory;
  tech?: string;
  shape?: 'glyph' | 'badge' | 'icon';
  iconKey?:
    | 'image'
    | 'audio'
    | 'video'
    | 'archive'
    | 'font'
    | 'sheet'
    | 'pdf'
    | 'lock'
    | 'config'
    | 'env'
    | 'db'
    | 'doc'
    | 'git'
    | 'github'
    | 'docker'
    | 'firebase'
    | 'supabase'
    | 'react'
    | 'nextjs'
    | 'vue'
    | 'angular'
    | 'svelte'
    | 'astro'
    | 'vite'
    | 'node'
    | 'tailwind'
    | 'prisma'
    | 'graphql'
    | 'shell'
    | 'test'
    | 'unknown';
}

export interface FolderVisualSpec {
  id: string;
  label: string;
  color: string;
  openColor: string;
  badgeColor: string;
  glyphKey:
    | 'src'
    | 'components'
    | 'pages'
    | 'hooks'
    | 'utils'
    | 'services'
    | 'assets'
    | 'public'
    | 'styles'
    | 'api'
    | 'server'
    | 'client'
    | 'database'
    | 'models'
    | 'controllers'
    | 'routes'
    | 'middleware'
    | 'tests'
    | 'docs'
    | 'config'
    | 'scripts'
    | 'integrations'
    | 'plugins'
    | 'agents'
    | 'skills'
    | 'workspace'
    | 'github'
    | 'git'
    | 'docker'
    | 'firebase'
    | 'supabase'
    | 'default';
}

function normalizePath(rawPath: string): {
  full: string;
  lower: string;
  base: string;
  baseLower: string;
  segments: string[];
} {
  const full = String(rawPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const lower = full.toLowerCase();
  const segments = lower.split('/').filter(Boolean);
  const base = full.split('/').filter(Boolean).pop() || full;
  return {
    full,
    lower,
    base,
    baseLower: base.toLowerCase(),
    segments,
  };
}

function spec(
  id: string,
  label: string,
  glyph: string,
  color: string,
  bgTint: string,
  category: FileCategory,
  extras?: Partial<Pick<FileVisualSpec, 'tech' | 'shape' | 'iconKey' | 'ringColor'>>
): FileVisualSpec {
  return {
    id,
    label,
    glyph,
    color,
    bgTint,
    ringColor: extras?.ringColor || `${color}3d`,
    category,
    tech: extras?.tech,
    shape: extras?.shape || 'badge',
    iconKey: extras?.iconKey,
  };
}

const UNKNOWN_FILE_VISUAL: FileVisualSpec = spec(
  'unknown',
  'Archivo',
  '·',
  '#94a3b8',
  'rgba(148, 163, 184, 0.10)',
  'unknown',
  { shape: 'icon', iconKey: 'unknown', ringColor: 'rgba(148,163,184,0.22)' }
);

const EXTENSION_VISUALS: Record<string, FileVisualSpec> = {
  // Web Markup & Styles
  html: spec('html', 'HTML', '5', '#f97316', 'rgba(249,115,22,0.14)', 'markup', { tech: 'HTML5' }),
  htm: spec('html', 'HTML', '5', '#f97316', 'rgba(249,115,22,0.14)', 'markup', { tech: 'HTML5' }),
  xhtml: spec('html', 'XHTML', 'X', '#fb923c', 'rgba(251,146,60,0.14)', 'markup'),
  css: spec('css', 'CSS', '#', '#38bdf8', 'rgba(56,189,248,0.14)', 'style', { tech: 'CSS3' }),
  scss: spec('scss', 'SCSS', 'S', '#f472b6', 'rgba(244,114,182,0.14)', 'style', { tech: 'Sass/SCSS' }),
  sass: spec('sass', 'SASS', 'S', '#f472b6', 'rgba(244,114,182,0.14)', 'style', { tech: 'Sass' }),
  less: spec('less', 'LESS', 'L', '#818cf8', 'rgba(129,140,248,0.14)', 'style'),

  // JS / TS / React
  js: spec('js', 'JavaScript', 'JS', '#facc15', 'rgba(250,204,21,0.14)', 'script', { tech: 'JavaScript' }),
  mjs: spec('js', 'ESM JavaScript', 'JS', '#facc15', 'rgba(250,204,21,0.14)', 'script', { tech: 'Node.js' }),
  cjs: spec('js', 'CommonJS', 'JS', '#eab308', 'rgba(234,179,8,0.14)', 'script', { tech: 'Node.js' }),
  ts: spec('ts', 'TypeScript', 'TS', '#3b82f6', 'rgba(59,130,246,0.16)', 'script', { tech: 'TypeScript' }),
  mts: spec('ts', 'ESM TypeScript', 'TS', '#3b82f6', 'rgba(59,130,246,0.16)', 'script', { tech: 'TypeScript' }),
  cts: spec('ts', 'CJS TypeScript', 'TS', '#60a5fa', 'rgba(96,165,250,0.15)', 'script', { tech: 'TypeScript' }),
  jsx: spec('jsx', 'React JSX', 'RX', '#22d3ee', 'rgba(34,211,238,0.14)', 'component', {
    tech: 'React',
    shape: 'icon',
    iconKey: 'react',
  }),
  tsx: spec('tsx', 'React TSX', 'TX', '#38bdf8', 'rgba(56,189,248,0.15)', 'component', {
    tech: 'React',
    shape: 'icon',
    iconKey: 'react',
  }),

  // Component Frameworks
  vue: spec('vue', 'Vue', 'V', '#42b883', 'rgba(66,184,131,0.15)', 'framework', {
    tech: 'Vue',
    shape: 'icon',
    iconKey: 'vue',
  }),
  svelte: spec('svelte', 'Svelte', 'SV', '#ff3e00', 'rgba(255,62,0,0.14)', 'framework', {
    tech: 'Svelte',
    shape: 'icon',
    iconKey: 'svelte',
  }),
  astro: spec('astro', 'Astro', 'A', '#c084fc', 'rgba(192,132,252,0.15)', 'framework', {
    tech: 'Astro',
    shape: 'icon',
    iconKey: 'astro',
  }),

  // Backend & Systems Languages
  py: spec('python', 'Python', 'PY', '#3b82f6', 'rgba(59,130,246,0.15)', 'backend', { tech: 'Python' }),
  pyw: spec('python', 'Python', 'PY', '#3b82f6', 'rgba(59,130,246,0.15)', 'backend', { tech: 'Python' }),
  java: spec('java', 'Java', 'JV', '#f97316', 'rgba(249,115,22,0.14)', 'backend', { tech: 'Java' }),
  jar: spec('java', 'Java Archive', 'JV', '#ea580c', 'rgba(234,88,12,0.14)', 'backend', { tech: 'Java' }),
  c: spec('c', 'C', 'C', '#60a5fa', 'rgba(96,165,250,0.14)', 'backend', { tech: 'C' }),
  h: spec('c-header', 'C Header', 'H', '#818cf8', 'rgba(129,140,248,0.14)', 'backend', { tech: 'C' }),
  cpp: spec('cpp', 'C++', 'C+', '#38bdf8', 'rgba(56,189,248,0.15)', 'backend', { tech: 'C++' }),
  cc: spec('cpp', 'C++', 'C+', '#38bdf8', 'rgba(56,189,248,0.15)', 'backend', { tech: 'C++' }),
  cxx: spec('cpp', 'C++', 'C+', '#38bdf8', 'rgba(56,189,248,0.15)', 'backend', { tech: 'C++' }),
  hpp: spec('cpp-header', 'C++ Header', 'H+', '#a78bfa', 'rgba(167,139,250,0.14)', 'backend', { tech: 'C++' }),
  cs: spec('csharp', 'C#', 'C#', '#a855f7', 'rgba(168,85,247,0.15)', 'backend', { tech: 'C#' }),
  php: spec('php', 'PHP', 'PH', '#8b5cf6', 'rgba(139,92,246,0.16)', 'backend', { tech: 'PHP' }),
  rb: spec('ruby', 'Ruby', 'RB', '#f43f5e', 'rgba(244,63,94,0.15)', 'backend', { tech: 'Ruby' }),
  go: spec('go', 'Go', 'GO', '#22d3ee', 'rgba(34,211,238,0.15)', 'backend', { tech: 'Go' }),
  rs: spec('rust', 'Rust', 'RS', '#fb923c', 'rgba(251,146,60,0.15)', 'backend', { tech: 'Rust' }),
  kt: spec('kotlin', 'Kotlin', 'KT', '#c084fc', 'rgba(192,132,252,0.15)', 'backend', { tech: 'Kotlin' }),
  kts: spec('kotlin', 'Kotlin Script', 'KT', '#c084fc', 'rgba(192,132,252,0.15)', 'backend', { tech: 'Kotlin' }),
  swift: spec('swift', 'Swift', 'SW', '#fb7185', 'rgba(251,113,133,0.15)', 'backend', { tech: 'Swift' }),
  dart: spec('dart', 'Dart', 'DT', '#2dd4bf', 'rgba(45,212,191,0.15)', 'backend', { tech: 'Dart' }),

  // Data, Schema & Queries
  json: spec('json', 'JSON', '{}', '#fbbf24', 'rgba(251,191,36,0.13)', 'data'),
  jsonc: spec('jsonc', 'JSONC', '{}', '#fbbf24', 'rgba(251,191,36,0.13)', 'data'),
  yaml: spec('yaml', 'YAML', 'YM', '#fb7185', 'rgba(251,113,133,0.13)', 'config'),
  yml: spec('yaml', 'YAML', 'YM', '#fb7185', 'rgba(251,113,133,0.13)', 'config'),
  xml: spec('xml', 'XML', '<>', '#fb923c', 'rgba(251,146,60,0.13)', 'data'),
  toml: spec('toml', 'TOML', 'TM', '#a3e635', 'rgba(163,230,53,0.12)', 'config'),
  ini: spec('ini', 'INI', 'IN', '#94a3b8', 'rgba(148,163,184,0.14)', 'config', { shape: 'icon', iconKey: 'config' }),
  conf: spec('conf', 'Config', 'CF', '#94a3b8', 'rgba(148,163,184,0.14)', 'config', { shape: 'icon', iconKey: 'config' }),
  cfg: spec('cfg', 'Config', 'CF', '#94a3b8', 'rgba(148,163,184,0.14)', 'config', { shape: 'icon', iconKey: 'config' }),
  csv: spec('csv', 'CSV', 'CS', '#34d399', 'rgba(52,211,153,0.13)', 'data', { shape: 'icon', iconKey: 'sheet' }),
  tsv: spec('tsv', 'TSV', 'TS', '#34d399', 'rgba(52,211,153,0.13)', 'data', { shape: 'icon', iconKey: 'sheet' }),
  sql: spec('sql', 'SQL', 'SQL', '#38bdf8', 'rgba(56,189,248,0.14)', 'schema', {
    tech: 'PostgreSQL / SQL',
    shape: 'icon',
    iconKey: 'db',
  }),
  sqlite: spec('sqlite', 'SQLite', 'DB', '#2dd4bf', 'rgba(45,212,191,0.14)', 'schema', {
    tech: 'SQLite',
    shape: 'icon',
    iconKey: 'db',
  }),
  db: spec('db', 'Database', 'DB', '#2dd4bf', 'rgba(45,212,191,0.14)', 'schema', {
    shape: 'icon',
    iconKey: 'db',
  }),
  prisma: spec('prisma', 'Prisma', 'PR', '#a78bfa', 'rgba(167,139,250,0.15)', 'schema', {
    tech: 'Prisma',
    shape: 'icon',
    iconKey: 'prisma',
  }),
  graphql: spec('graphql', 'GraphQL', 'GQ', '#e879f9', 'rgba(232,121,249,0.14)', 'schema', {
    tech: 'GraphQL',
    shape: 'icon',
    iconKey: 'graphql',
  }),
  gql: spec('graphql', 'GraphQL', 'GQ', '#e879f9', 'rgba(232,121,249,0.14)', 'schema', {
    tech: 'GraphQL',
    shape: 'icon',
    iconKey: 'graphql',
  }),
  rules: spec('rules', 'Security Rules', 'RL', '#fbbf24', 'rgba(251,191,36,0.15)', 'integration', {
    tech: 'Firebase',
    shape: 'icon',
    iconKey: 'firebase',
  }),

  // Docs & Text
  md: spec('markdown', 'Markdown', 'MD', '#60a5fa', 'rgba(96,165,250,0.13)', 'docs', {
    shape: 'icon',
    iconKey: 'doc',
  }),
  mdx: spec('mdx', 'MDX', 'MX', '#818cf8', 'rgba(129,140,248,0.14)', 'docs'),
  txt: spec('text', 'Texto', 'TX', '#cbd5e1', 'rgba(203,213,225,0.11)', 'docs', {
    shape: 'icon',
    iconKey: 'doc',
  }),
  pdf: spec('pdf', 'PDF', 'PD', '#fb7185', 'rgba(251,113,133,0.13)', 'docs', {
    shape: 'icon',
    iconKey: 'pdf',
  }),

  // Shell & Scripts
  sh: spec('shell', 'Shell / Bash', 'SH', '#34d399', 'rgba(52,211,153,0.14)', 'shell', {
    shape: 'icon',
    iconKey: 'shell',
  }),
  bash: spec('shell', 'Bash', 'SH', '#34d399', 'rgba(52,211,153,0.14)', 'shell', {
    shape: 'icon',
    iconKey: 'shell',
  }),
  zsh: spec('shell', 'Zsh', 'SH', '#34d399', 'rgba(52,211,153,0.14)', 'shell', {
    shape: 'icon',
    iconKey: 'shell',
  }),
  ps1: spec('powershell', 'PowerShell', 'PS', '#60a5fa', 'rgba(96,165,250,0.14)', 'shell', {
    tech: 'PowerShell',
  }),
  psm1: spec('powershell', 'PowerShell', 'PS', '#60a5fa', 'rgba(96,165,250,0.14)', 'shell'),
  bat: spec('batch', 'Batch', 'BT', '#a3e635', 'rgba(163,230,53,0.12)', 'shell'),
  cmd: spec('batch', 'CMD', 'CM', '#a3e635', 'rgba(163,230,53,0.12)', 'shell'),

  // Assets & Media
  svg: spec('svg', 'SVG', 'SV', '#fbbf24', 'rgba(251,191,36,0.14)', 'asset', { shape: 'icon', iconKey: 'image' }),
  png: spec('image', 'Imagen PNG', 'IM', '#2dd4bf', 'rgba(45,212,191,0.13)', 'asset', { shape: 'icon', iconKey: 'image' }),
  jpg: spec('image', 'Imagen JPG', 'IM', '#2dd4bf', 'rgba(45,212,191,0.13)', 'asset', { shape: 'icon', iconKey: 'image' }),
  jpeg: spec('image', 'Imagen JPEG', 'IM', '#2dd4bf', 'rgba(45,212,191,0.13)', 'asset', { shape: 'icon', iconKey: 'image' }),
  webp: spec('image', 'Imagen WebP', 'IM', '#2dd4bf', 'rgba(45,212,191,0.13)', 'asset', { shape: 'icon', iconKey: 'image' }),
  gif: spec('image', 'GIF', 'GF', '#c084fc', 'rgba(192,132,252,0.13)', 'asset', { shape: 'icon', iconKey: 'image' }),
  ico: spec('image', 'Icono ICO', 'IC', '#facc15', 'rgba(250,204,21,0.13)', 'asset', { shape: 'icon', iconKey: 'image' }),
  mp3: spec('audio', 'Audio', 'AU', '#f472b6', 'rgba(244,114,182,0.13)', 'asset', { shape: 'icon', iconKey: 'audio' }),
  wav: spec('audio', 'Audio', 'AU', '#f472b6', 'rgba(244,114,182,0.13)', 'asset', { shape: 'icon', iconKey: 'audio' }),
  ogg: spec('audio', 'Audio', 'AU', '#f472b6', 'rgba(244,114,182,0.13)', 'asset', { shape: 'icon', iconKey: 'audio' }),
  mp4: spec('video', 'Video', 'VD', '#c084fc', 'rgba(192,132,252,0.13)', 'asset', { shape: 'icon', iconKey: 'video' }),
  webm: spec('video', 'Video', 'VD', '#c084fc', 'rgba(192,132,252,0.13)', 'asset', { shape: 'icon', iconKey: 'video' }),
  woff: spec('font', 'Fuente', 'Aa', '#fb923c', 'rgba(251,146,60,0.13)', 'asset', { shape: 'icon', iconKey: 'font' }),
  woff2: spec('font', 'Fuente', 'Aa', '#fb923c', 'rgba(251,146,60,0.13)', 'asset', { shape: 'icon', iconKey: 'font' }),
  ttf: spec('font', 'Fuente', 'Aa', '#fb923c', 'rgba(251,146,60,0.13)', 'asset', { shape: 'icon', iconKey: 'font' }),
  otf: spec('font', 'Fuente', 'Aa', '#fb923c', 'rgba(251,146,60,0.13)', 'asset', { shape: 'icon', iconKey: 'font' }),
  zip: spec('archive', 'ZIP', 'ZP', '#fbbf24', 'rgba(251,191,36,0.13)', 'asset', { shape: 'icon', iconKey: 'archive' }),
  tar: spec('archive', 'TAR', 'TR', '#fbbf24', 'rgba(251,191,36,0.13)', 'asset', { shape: 'icon', iconKey: 'archive' }),
  gz: spec('archive', 'GZIP', 'GZ', '#fbbf24', 'rgba(251,191,36,0.13)', 'asset', { shape: 'icon', iconKey: 'archive' }),
  lock: spec('lock', 'Lockfile', 'LK', '#94a3b8', 'rgba(148,163,184,0.14)', 'config', { shape: 'icon', iconKey: 'lock' }),
};

const FOLDER_VISUALS: Record<string, FolderVisualSpec> = {
  src: { id: 'src', label: 'Código fuente', color: '#38bdf8', openColor: '#7dd3fc', badgeColor: '#38bdf8', glyphKey: 'src' },
  components: { id: 'components', label: 'Componentes', color: '#22d3ee', openColor: '#67e8f9', badgeColor: '#22d3ee', glyphKey: 'components' },
  pages: { id: 'pages', label: 'Páginas', color: '#a78bfa', openColor: '#c4b5fd', badgeColor: '#a78bfa', glyphKey: 'pages' },
  views: { id: 'views', label: 'Vistas', color: '#a78bfa', openColor: '#c4b5fd', badgeColor: '#a78bfa', glyphKey: 'pages' },
  layouts: { id: 'layouts', label: 'Layouts', color: '#a78bfa', openColor: '#c4b5fd', badgeColor: '#a78bfa', glyphKey: 'pages' },
  hooks: { id: 'hooks', label: 'Hooks', color: '#2dd4bf', openColor: '#5eead4', badgeColor: '#2dd4bf', glyphKey: 'hooks' },
  utils: { id: 'utils', label: 'Utilidades', color: '#fbbf24', openColor: '#fcd34d', badgeColor: '#fbbf24', glyphKey: 'utils' },
  lib: { id: 'lib', label: 'Librerías', color: '#fbbf24', openColor: '#fcd34d', badgeColor: '#fbbf24', glyphKey: 'utils' },
  helpers: { id: 'helpers', label: 'Helpers', color: '#fbbf24', openColor: '#fcd34d', badgeColor: '#fbbf24', glyphKey: 'utils' },
  services: { id: 'services', label: 'Servicios', color: '#60a5fa', openColor: '#93c5fd', badgeColor: '#60a5fa', glyphKey: 'services' },
  assets: { id: 'assets', label: 'Assets', color: '#f472b6', openColor: '#f9a8d4', badgeColor: '#f472b6', glyphKey: 'assets' },
  images: { id: 'assets', label: 'Imágenes', color: '#f472b6', openColor: '#f9a8d4', badgeColor: '#f472b6', glyphKey: 'assets' },
  public: { id: 'public', label: 'Público', color: '#34d399', openColor: '#6ee7b7', badgeColor: '#34d399', glyphKey: 'public' },
  static: { id: 'public', label: 'Estáticos', color: '#34d399', openColor: '#6ee7b7', badgeColor: '#34d399', glyphKey: 'public' },
  styles: { id: 'styles', label: 'Estilos', color: '#ec4899', openColor: '#f472b6', badgeColor: '#ec4899', glyphKey: 'styles' },
  css: { id: 'styles', label: 'Estilos', color: '#ec4899', openColor: '#f472b6', badgeColor: '#ec4899', glyphKey: 'styles' },
  api: { id: 'api', label: 'API', color: '#4ade80', openColor: '#86efac', badgeColor: '#4ade80', glyphKey: 'api' },
  server: { id: 'server', label: 'Servidor', color: '#818cf8', openColor: '#a5b4fc', badgeColor: '#818cf8', glyphKey: 'server' },
  backend: { id: 'server', label: 'Backend', color: '#818cf8', openColor: '#a5b4fc', badgeColor: '#818cf8', glyphKey: 'server' },
  client: { id: 'client', label: 'Cliente', color: '#38bdf8', openColor: '#7dd3fc', badgeColor: '#38bdf8', glyphKey: 'client' },
  frontend: { id: 'client', label: 'Frontend', color: '#38bdf8', openColor: '#7dd3fc', badgeColor: '#38bdf8', glyphKey: 'client' },
  database: { id: 'database', label: 'Base de datos', color: '#2dd4bf', openColor: '#5eead4', badgeColor: '#2dd4bf', glyphKey: 'database' },
  db: { id: 'database', label: 'Base de datos', color: '#2dd4bf', openColor: '#5eead4', badgeColor: '#2dd4bf', glyphKey: 'database' },
  prisma: { id: 'database', label: 'Prisma', color: '#a78bfa', openColor: '#c4b5fd', badgeColor: '#a78bfa', glyphKey: 'database' },
  migrations: { id: 'database', label: 'Migraciones', color: '#2dd4bf', openColor: '#5eead4', badgeColor: '#2dd4bf', glyphKey: 'database' },
  models: { id: 'models', label: 'Modelos', color: '#c084fc', openColor: '#d8b4fe', badgeColor: '#c084fc', glyphKey: 'models' },
  controllers: { id: 'controllers', label: 'Controladores', color: '#fb923c', openColor: '#fdba74', badgeColor: '#fb923c', glyphKey: 'controllers' },
  routes: { id: 'routes', label: 'Rutas', color: '#34d399', openColor: '#6ee7b7', badgeColor: '#34d399', glyphKey: 'routes' },
  middleware: { id: 'middleware', label: 'Middleware', color: '#f59e0b', openColor: '#fcd34d', badgeColor: '#f59e0b', glyphKey: 'middleware' },
  security: { id: 'middleware', label: 'Seguridad', color: '#fb7185', openColor: '#fda4af', badgeColor: '#fb7185', glyphKey: 'middleware' },
  tests: { id: 'tests', label: 'Pruebas', color: '#a3e635', openColor: '#bef264', badgeColor: '#a3e635', glyphKey: 'tests' },
  test: { id: 'tests', label: 'Pruebas', color: '#a3e635', openColor: '#bef264', badgeColor: '#a3e635', glyphKey: 'tests' },
  __tests__: { id: 'tests', label: 'Pruebas', color: '#a3e635', openColor: '#bef264', badgeColor: '#a3e635', glyphKey: 'tests' },
  docs: { id: 'docs', label: 'Documentación', color: '#93c5fd', openColor: '#bfdbfe', badgeColor: '#93c5fd', glyphKey: 'docs' },
  config: { id: 'config', label: 'Configuración', color: '#cbd5e1', openColor: '#e2e8f0', badgeColor: '#cbd5e1', glyphKey: 'config' },
  settings: { id: 'config', label: 'Configuración', color: '#cbd5e1', openColor: '#e2e8f0', badgeColor: '#cbd5e1', glyphKey: 'config' },
  scripts: { id: 'scripts', label: 'Scripts', color: '#4ade80', openColor: '#86efac', badgeColor: '#4ade80', glyphKey: 'scripts' },
  integrations: { id: 'integrations', label: 'Integraciones', color: '#38bdf8', openColor: '#7dd3fc', badgeColor: '#38bdf8', glyphKey: 'integrations' },
  plugins: { id: 'plugins', label: 'Plugins', color: '#e879f9', openColor: '#f0abfc', badgeColor: '#e879f9', glyphKey: 'plugins' },
  extensions: { id: 'plugins', label: 'Extensiones', color: '#e879f9', openColor: '#f0abfc', badgeColor: '#e879f9', glyphKey: 'plugins' },
  agents: { id: 'agents', label: 'Agentes', color: '#22d3ee', openColor: '#67e8f9', badgeColor: '#22d3ee', glyphKey: 'agents' },
  skills: { id: 'skills', label: 'Skills', color: '#c084fc', openColor: '#d8b4fe', badgeColor: '#c084fc', glyphKey: 'skills' },
  workspace: { id: 'workspace', label: 'Workspace', color: '#818cf8', openColor: '#a5b4fc', badgeColor: '#818cf8', glyphKey: 'workspace' },
  '.github': { id: '.github', label: 'GitHub', color: '#cbd5e1', openColor: '#f1f5f9', badgeColor: '#94a3b8', glyphKey: 'github' },
  '.git': { id: '.git', label: 'Git', color: '#fb7185', openColor: '#fda4af', badgeColor: '#f43f5e', glyphKey: 'git' },
  docker: { id: 'docker', label: 'Docker', color: '#38bdf8', openColor: '#7dd3fc', badgeColor: '#0ea5e9', glyphKey: 'docker' },
  firebase: { id: 'firebase', label: 'Firebase', color: '#fbbf24', openColor: '#fcd34d', badgeColor: '#f59e0b', glyphKey: 'firebase' },
  supabase: { id: 'supabase', label: 'Supabase', color: '#34d399', openColor: '#6ee7b7', badgeColor: '#10b981', glyphKey: 'supabase' },
};

const DEFAULT_FOLDER_VISUAL: FolderVisualSpec = {
  id: 'default',
  label: 'Carpeta',
  color: '#60a5fa',
  openColor: '#93c5fd',
  badgeColor: '#60a5fa',
  glyphKey: 'default',
};

/**
 * Resolves a file's visual identity using strict priority:
 * 1) Exact special filenames & integration paths (Dockerfile, package.json, firebase.json, .github/*, etc.)
 * 2) Multi-part config / framework patterns (*.config.ts, *.test.ts, *.spec.tsx, etc.)
 * 3) Language/format extension
 * 4) Safe neutral fallback
 */
export function resolveFileVisual(filePath: string): FileVisualSpec {
  const { lower, baseLower, segments } = normalizePath(filePath);

  // 1. Integration path hints
  if (lower.startsWith('.github/') || lower.includes('/.github/')) {
    return spec('github', 'GitHub', 'GH', '#e2e8f0', 'rgba(226,232,240,0.12)', 'integration', {
      tech: 'GitHub',
      shape: 'icon',
      iconKey: 'github',
    });
  }
  if (segments.includes('supabase') && (baseLower.endsWith('.toml') || baseLower.endsWith('.sql'))) {
    return spec('supabase', 'Supabase', 'SB', '#34d399', 'rgba(52,211,153,0.15)', 'integration', {
      tech: 'Supabase',
      shape: 'icon',
      iconKey: 'supabase',
    });
  }

  // 2. Exact special filenames & tech configs
  if (baseLower === 'package.json') {
    return spec('package-json', 'Node.js package.json', 'NJ', '#4ade80', 'rgba(74,222,128,0.15)', 'config', {
      tech: 'Node.js',
      shape: 'icon',
      iconKey: 'node',
    });
  }
  if (
    baseLower === 'package-lock.json' ||
    baseLower === 'yarn.lock' ||
    baseLower === 'pnpm-lock.yaml' ||
    baseLower === 'bun.lock' ||
    baseLower === 'bun.lockb' ||
    baseLower === 'cargo.lock' ||
    baseLower === 'poetry.lock'
  ) {
    return spec('lockfile', 'Lockfile', 'LK', '#94a3b8', 'rgba(148,163,184,0.13)', 'config', {
      shape: 'icon',
      iconKey: 'lock',
    });
  }
  if (
    baseLower === 'tsconfig.json' ||
    baseLower.startsWith('tsconfig.') ||
    baseLower === 'jsconfig.json'
  ) {
    return spec('tsconfig', 'TypeScript Config', 'TS', '#3b82f6', 'rgba(59,130,246,0.16)', 'config', {
      tech: 'TypeScript',
    });
  }
  if (
    baseLower === 'dockerfile' ||
    baseLower.startsWith('dockerfile.') ||
    baseLower === '.dockerignore' ||
    /^docker-compose(\.[a-z0-9_-]+)?\.(ya?ml)$/.test(baseLower) ||
    /^compose(\.[a-z0-9_-]+)?\.(ya?ml)$/.test(baseLower)
  ) {
    return spec('docker', 'Docker', 'DK', '#38bdf8', 'rgba(56,189,248,0.15)', 'devops', {
      tech: 'Docker',
      shape: 'icon',
      iconKey: 'docker',
    });
  }
  if (
    baseLower === '.gitignore' ||
    baseLower === '.gitattributes' ||
    baseLower === '.gitmodules' ||
    baseLower === '.gitkeep'
  ) {
    return spec('git', 'Git', 'GT', '#fb7185', 'rgba(251,113,133,0.15)', 'devops', {
      tech: 'Git',
      shape: 'icon',
      iconKey: 'git',
    });
  }
  if (
    baseLower === 'firebase.json' ||
    baseLower === '.firebaserc' ||
    baseLower === 'firestore.rules' ||
    baseLower === 'firestore.indexes.json' ||
    baseLower === 'storage.rules' ||
    baseLower === 'firebase-blueprint.json' ||
    baseLower === 'firebase-applet-config.json'
  ) {
    return spec('firebase', 'Firebase', 'FB', '#fbbf24', 'rgba(251,191,36,0.16)', 'integration', {
      tech: 'Firebase',
      shape: 'icon',
      iconKey: 'firebase',
    });
  }
  if (baseLower === '.env' || baseLower.startsWith('.env.')) {
    return spec('env', 'Variables de entorno', 'EV', '#facc15', 'rgba(250,204,21,0.14)', 'config', {
      shape: 'icon',
      iconKey: 'env',
    });
  }
  if (baseLower.startsWith('vite.config.')) {
    return spec('vite', 'Vite Config', 'VT', '#c084fc', 'rgba(192,132,252,0.16)', 'framework', {
      tech: 'Vite',
      shape: 'icon',
      iconKey: 'vite',
    });
  }
  if (baseLower.startsWith('next.config.')) {
    return spec('nextjs', 'Next.js Config', 'NX', '#e2e8f0', 'rgba(226,232,240,0.14)', 'framework', {
      tech: 'Next.js',
      shape: 'icon',
      iconKey: 'nextjs',
    });
  }
  if (baseLower.startsWith('nuxt.config.')) {
    return spec('vue', 'Nuxt / Vue Config', 'V', '#42b883', 'rgba(66,184,131,0.16)', 'framework', {
      tech: 'Vue',
      shape: 'icon',
      iconKey: 'vue',
    });
  }
  if (baseLower.startsWith('astro.config.')) {
    return spec('astro', 'Astro Config', 'A', '#c084fc', 'rgba(192,132,252,0.16)', 'framework', {
      tech: 'Astro',
      shape: 'icon',
      iconKey: 'astro',
    });
  }
  if (baseLower.startsWith('svelte.config.')) {
    return spec('svelte', 'Svelte Config', 'SV', '#ff3e00', 'rgba(255,62,0,0.15)', 'framework', {
      tech: 'Svelte',
      shape: 'icon',
      iconKey: 'svelte',
    });
  }
  if (baseLower === 'angular.json') {
    return spec('angular', 'Angular Config', 'NG', '#f43f5e', 'rgba(244,63,94,0.16)', 'framework', {
      tech: 'Angular',
      shape: 'icon',
      iconKey: 'angular',
    });
  }
  if (baseLower.startsWith('tailwind.config.') || baseLower.startsWith('postcss.config.')) {
    return spec('tailwind', 'Tailwind CSS', 'TW', '#22d3ee', 'rgba(34,211,238,0.15)', 'style', {
      tech: 'Tailwind CSS',
      shape: 'icon',
      iconKey: 'tailwind',
    });
  }
  if (
    baseLower === 'eslint.config.mjs' ||
    baseLower === 'eslint.config.js' ||
    baseLower === 'eslint.config.ts' ||
    baseLower.startsWith('.eslintrc')
  ) {
    return spec('eslint', 'ESLint', 'EL', '#818cf8', 'rgba(129,140,248,0.15)', 'config', {
      shape: 'icon',
      iconKey: 'config',
    });
  }
  if (baseLower.startsWith('.prettierrc') || baseLower.startsWith('prettier.config.')) {
    return spec('prettier', 'Prettier', 'PT', '#f472b6', 'rgba(244,114,182,0.14)', 'config', {
      shape: 'icon',
      iconKey: 'config',
    });
  }
  if (
    baseLower === 'requirements.txt' ||
    baseLower === 'pyproject.toml' ||
    baseLower === 'pipfile' ||
    baseLower === 'manage.py' ||
    baseLower === 'wsgi.py' ||
    baseLower === 'asgi.py'
  ) {
    return spec('python-cfg', 'Python Config', 'PY', '#3b82f6', 'rgba(59,130,246,0.16)', 'backend', {
      tech: baseLower === 'manage.py' ? 'Django' : 'Python',
    });
  }
  if (baseLower === 'cargo.toml') {
    return spec('rust-cfg', 'Rust Cargo', 'RS', '#fb923c', 'rgba(251,146,60,0.16)', 'backend', {
      tech: 'Rust',
    });
  }
  if (baseLower === 'go.mod' || baseLower === 'go.sum') {
    return spec('go-cfg', 'Go Module', 'GO', '#22d3ee', 'rgba(34,211,238,0.16)', 'backend', {
      tech: 'Go',
    });
  }
  if (baseLower === 'schema.prisma') {
    return spec('prisma', 'Prisma Schema', 'PR', '#a78bfa', 'rgba(167,139,250,0.16)', 'schema', {
      tech: 'Prisma',
      shape: 'icon',
      iconKey: 'prisma',
    });
  }
  if (
    baseLower === 'readme.md' ||
    baseLower === 'changelog.md' ||
    baseLower === 'contributing.md' ||
    baseLower === 'security_spec.md' ||
    baseLower === 'license' ||
    baseLower === 'license.md'
  ) {
    return spec('readme', 'Documentación', 'MD', '#38bdf8', 'rgba(56,189,248,0.14)', 'docs', {
      shape: 'icon',
      iconKey: 'doc',
    });
  }
  if (baseLower === 'makefile') {
    return spec('makefile', 'Makefile', 'MK', '#fbbf24', 'rgba(251,191,36,0.14)', 'shell', {
      shape: 'icon',
      iconKey: 'shell',
    });
  }
  if (baseLower.startsWith('cloudrun.') || baseLower === 'vercel.json' || baseLower === 'netlify.toml') {
    return spec('cloud-cfg', 'Deploy Config', 'CF', '#60a5fa', 'rgba(96,165,250,0.15)', 'devops', {
      shape: 'icon',
      iconKey: 'config',
    });
  }

  // 3. Test file pattern recognition (*.test.*, *.spec.*)
  if (/\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs|py)$/.test(baseLower)) {
    return spec('test', 'Pruebas', 'TS', '#a3e635', 'rgba(163,230,53,0.14)', 'script', {
      shape: 'icon',
      iconKey: 'test',
    });
  }

  // 4. Generic *.config.* fallback
  if (/\.config\.(ts|js|mjs|cjs|json)$/.test(baseLower)) {
    return spec('config', 'Configuración', 'CF', '#94a3b8', 'rgba(148,163,184,0.15)', 'config', {
      shape: 'icon',
      iconKey: 'config',
    });
  }

  // 5. Extension lookup
  const dotIdx = baseLower.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < baseLower.length - 1) {
    const ext = baseLower.slice(dotIdx + 1);
    if (EXTENSION_VISUALS[ext]) {
      return EXTENSION_VISUALS[ext];
    }
  }

  // 6. Unknown safe fallback
  return UNKNOWN_FILE_VISUAL;
}

export function resolveFolderVisual(
  folderName: string,
  folderPath?: string
): FolderVisualSpec {
  const nameLower = String(folderName || '').trim().toLowerCase();
  if (FOLDER_VISUALS[nameLower]) return FOLDER_VISUALS[nameLower];
  if (folderPath) {
    const lastSeg = folderPath.replace(/\\/g, '/').split('/').filter(Boolean).pop()?.toLowerCase();
    if (lastSeg && FOLDER_VISUALS[lastSeg]) return FOLDER_VISUALS[lastSeg];
  }
  return DEFAULT_FOLDER_VISUAL;
}

function renderCustomBrandIcon(
  iconKey: NonNullable<FileVisualSpec['iconKey']>,
  color: string,
  size: number
): React.ReactNode {
  switch (iconKey) {
    case 'react':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="2.2" fill={color} />
          <ellipse cx="12" cy="12" rx="10" ry="4.1" stroke={color} strokeWidth="1.6" />
          <ellipse
            cx="12"
            cy="12"
            rx="10"
            ry="4.1"
            stroke={color}
            strokeWidth="1.6"
            transform="rotate(60 12 12)"
          />
          <ellipse
            cx="12"
            cy="12"
            rx="10"
            ry="4.1"
            stroke={color}
            strokeWidth="1.6"
            transform="rotate(120 12 12)"
          />
        </svg>
      );
    case 'vue':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M2.5 4h4.2L12 13.4 17.3 4h4.2L12 20.5 2.5 4z" fill={color} />
          <path d="M7.2 4h3L12 7.3 13.8 4h3L12 12.6 7.2 4z" fill="#35495e" />
        </svg>
      );
    case 'angular':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 2L3 5.2l1.4 11.7L12 22l7.6-5.1L21 5.2 12 2z" stroke={color} strokeWidth="1.8" fill={`${color}26`} />
          <path d="M12 6.5l-4.2 9.5h1.9l.8-2h3l.8 2h1.9L12 6.5zm-0.9 5.9L12 10l.9 2.4h-1.8z" fill={color} />
        </svg>
      );
    case 'svelte':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M17.5 4.8c-1.8-2.3-5-2.9-7.4-1.3L6.4 5.9c-2 1.3-2.9 3.8-2.1 6.1.3.8.8 1.5 1.4 2-.5.8-.7 1.8-.5 2.8.6 3.1 3.6 5.1 6.7 4.5.7-.1 1.4-.4 2-.8l3.7-2.4c2-1.3 2.9-3.8 2.1-6.1-.3-.8-.8-1.5-1.4-2 .5-.8.7-1.8.5-2.8-.2-.9-.6-1.7-1.3-2.4z"
            stroke={color}
            strokeWidth="1.8"
            fill={`${color}24`}
          />
        </svg>
      );
    case 'astro':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 3l6.2 14.5-3.6-1.6-2.6 5.1-2.6-5.1-3.6 1.6L12 3z" stroke={color} strokeWidth="1.6" fill={`${color}24`} />
        </svg>
      );
    case 'nextjs':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="9.5" stroke={color} strokeWidth="1.7" fill={`${color}18`} />
          <path d="M8.5 16V8l7.5 10" stroke={color} strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M15.5 8v5" stroke={color} strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      );
    case 'vite':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M13.5 2L5 13h6l-1.5 9L19 10h-6l.5-8z" fill={color} fillOpacity="0.9" />
        </svg>
      );
    case 'tailwind':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M12 6.5c-2.6 0-4.2 1.3-4.9 3.9 1-1.3 2.1-1.8 3.5-1.4.8.2 1.3.7 1.9 1.3.9 1 2 2.1 4.4 2.1 2.6 0 4.2-1.3 4.9-3.9-1 1.3-2.1 1.8-3.5 1.4-.8-.2-1.3-.7-1.9-1.3-.9-1-2-2.1-4.4-2.1zM7.1 12.6c-2.6 0-4.2 1.3-4.9 3.9 1-1.3 2.1-1.8 3.5-1.4.8.2 1.3.7 1.9 1.3.9 1 2 2.1 4.4 2.1 2.6 0 4.2-1.3 4.9-3.9-1 1.3-2.1 1.8-3.5 1.4-.8-.2-1.3-.7-1.9-1.3-.9-1-2-2.1-4.4-2.1z"
            fill={color}
          />
        </svg>
      );
    case 'node':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 2.5l8.2 4.7v9.6L12 21.5l-8.2-4.7V7.2L12 2.5z" stroke={color} strokeWidth="1.7" fill={`${color}22`} />
          <path d="M9.5 15V9l5 6V9" stroke={color} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case 'docker':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="4" y="9" width="3.2" height="3" rx="0.5" fill={color} />
          <rect x="8.1" y="9" width="3.2" height="3" rx="0.5" fill={color} />
          <rect x="12.2" y="9" width="3.2" height="3" rx="0.5" fill={color} />
          <rect x="8.1" y="5.2" width="3.2" height="3" rx="0.5" fill={color} />
          <rect x="12.2" y="5.2" width="3.2" height="3" rx="0.5" fill={color} />
          <path d="M2.5 13h16.2c1 0 1.8-.3 2.5-1 .6.9.4 2.4-.6 3.9-1.3 2-3.5 3.1-6.9 3.1H9.5c-4.2 0-6.8-2.2-7-6z" fill={color} fillOpacity="0.88" />
        </svg>
      );
    case 'firebase':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M5.5 17.5L8.2 4.3c.2-.9 1.4-1.1 1.8-.2L12.5 9l3.1-3.1c.6-.6 1.7-.3 1.9.6l1.9 11L12 21.5l-6.5-4z" stroke={color} strokeWidth="1.5" fill={`${color}2c`} strokeLinejoin="round" />
        </svg>
      );
    case 'supabase':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M13.2 2.5L4.8 13.4h7.1l-1.1 8.1 8.4-10.9h-7.1l1.1-8.1z" fill={color} />
        </svg>
      );
    case 'git':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="12" y="2.8" width="13" height="13" rx="2.2" transform="rotate(45 12 2.8)" stroke={color} strokeWidth="1.6" fill={`${color}22`} />
          <circle cx="12" cy="9" r="1.5" fill={color} />
          <circle cx="12" cy="15" r="1.5" fill={color} />
          <circle cx="15.2" cy="12" r="1.5" fill={color} />
          <path d="M12 10.5v3M12 10.5l2.2 1.2" stroke={color} strokeWidth="1.4" />
        </svg>
      );
    case 'github':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M12 2.6a9.4 9.4 0 00-2.97 18.32c.47.09.64-.2.64-.45v-1.6c-2.61.57-3.16-1.11-3.16-1.11-.43-1.08-1.04-1.37-1.04-1.37-.85-.58.06-.57.06-.57.94.07 1.44.97 1.44.97.84 1.43 2.2 1.02 2.74.78.08-.6.33-1.02.59-1.25-2.08-.24-4.27-1.04-4.27-4.63 0-1.02.37-1.86.96-2.51-.1-.24-.42-1.19.09-2.48 0 0 .79-.25 2.58.96a9 9 0 014.7 0c1.79-1.21 2.58-.96 2.58-.96.51 1.29.19 2.24.09 2.48.6.65.96 1.49.96 2.51 0 3.6-2.19 4.39-4.28 4.62.34.29.63.86.63 1.74v2.58c0 .25.17.54.65.45A9.4 9.4 0 0012 2.6z"
            fill={color}
          />
        </svg>
      );
    case 'graphql':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <polygon points="12,3 20,7.5 20,16.5 12,21 4,16.5 4,7.5" stroke={color} strokeWidth="1.6" fill={`${color}1a`} />
          <polygon points="12,3 20,16.5 4,16.5" stroke={color} strokeWidth="1.2" fill="none" />
          <circle cx="12" cy="3" r="1.4" fill={color} />
          <circle cx="20" cy="7.5" r="1.4" fill={color} />
          <circle cx="20" cy="16.5" r="1.4" fill={color} />
          <circle cx="12" cy="21" r="1.4" fill={color} />
          <circle cx="4" cy="16.5" r="1.4" fill={color} />
          <circle cx="4" cy="7.5" r="1.4" fill={color} />
        </svg>
      );
    case 'prisma':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M5.5 17.8L11.2 3.4c.3-.8 1.4-.8 1.8 0l5.6 14.3-6.6 3.8-6.5-3.7z" stroke={color} strokeWidth="1.6" fill={`${color}24`} strokeLinejoin="round" />
          <path d="M12.2 4.2l-.3 16.5" stroke={color} strokeWidth="1.2" strokeOpacity="0.75" />
        </svg>
      );
    case 'db':
      return <Database size={size - 1} style={{ color }} />;
    case 'shell':
      return <Terminal size={size - 1} style={{ color }} />;
    case 'test':
      return <TestTube2 size={size - 1} style={{ color }} />;
    case 'config':
      return <FileCog size={size - 1} style={{ color }} />;
    case 'env':
      return <Settings size={size - 1} style={{ color }} />;
    case 'lock':
      return <FileLock2 size={size - 1} style={{ color }} />;
    case 'doc':
      return <FileText size={size - 1} style={{ color }} />;
    case 'pdf':
      return <FileText size={size - 1} style={{ color }} />;
    case 'image':
      return <FileImage size={size - 1} style={{ color }} />;
    case 'audio':
      return <FileAudio size={size - 1} style={{ color }} />;
    case 'video':
      return <FileVideo size={size - 1} style={{ color }} />;
    case 'archive':
      return <FileArchive size={size - 1} style={{ color }} />;
    case 'font':
      return <FileType size={size - 1} style={{ color }} />;
    case 'sheet':
      return <FileSpreadsheet size={size - 1} style={{ color }} />;
    case 'unknown':
    default:
      return <File size={size - 1} style={{ color }} />;
  }
}

export interface FileTypeIconProps {
  path: string;
  size?: number;
  className?: string;
  showTitle?: boolean;
}

export const FileTypeIcon: React.FC<FileTypeIconProps> = ({
  path,
  size = 15,
  className = '',
  showTitle = true,
}) => {
  const visual = resolveFileVisual(path);
  const title = showTitle
    ? visual.tech
      ? `${visual.label} (${visual.tech})`
      : visual.label
    : undefined;

  if (visual.shape === 'icon' && visual.iconKey) {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center ${className}`}
        style={{ width: size + 1, height: size + 1 }}
        title={title}
        data-file-visual={visual.id}
        data-file-tech={visual.tech || undefined}
      >
        {renderCustomBrandIcon(visual.iconKey, visual.color, size)}
      </span>
    );
  }

  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center rounded-[4px] font-mono font-bold tracking-tighter select-none ${className}`}
      style={{
        width: size + 2,
        height: size,
        fontSize: visual.glyph.length >= 3 ? '6.5px' : visual.glyph.length === 2 ? '7.5px' : '9px',
        lineHeight: 1,
        color: visual.color,
        backgroundColor: visual.bgTint,
        boxShadow: `inset 0 0 0 1px ${visual.ringColor}`,
      }}
      title={title}
      data-file-visual={visual.id}
      data-file-tech={visual.tech || undefined}
    >
      {visual.glyph}
    </span>
  );
};

function renderFolderAccent(
  glyphKey: FolderVisualSpec['glyphKey'],
  color: string,
  size: number
): React.ReactNode {
  const iconSize = Math.max(7, Math.round(size * 0.52));
  const props = { size: iconSize, strokeWidth: 2.3, style: { color } };
  switch (glyphKey) {
    case 'src':
      return <FolderCode {...props} />;
    case 'components':
      return <Blocks {...props} />;
    case 'pages':
      return <LayoutGrid {...props} />;
    case 'hooks':
      return <Anchor {...props} />;
    case 'utils':
      return <Wrench {...props} />;
    case 'services':
      return <Cpu {...props} />;
    case 'assets':
      return <ImageIcon {...props} />;
    case 'public':
      return <Globe {...props} />;
    case 'styles':
      return <Palette {...props} />;
    case 'api':
      return <Webhook {...props} />;
    case 'server':
      return <Server {...props} />;
    case 'client':
      return <Monitor {...props} />;
    case 'database':
      return <Database {...props} />;
    case 'models':
      return <Boxes {...props} />;
    case 'controllers':
      return <Compass {...props} />;
    case 'routes':
      return <Route {...props} />;
    case 'middleware':
      return <Shield {...props} />;
    case 'tests':
      return <TestTube2 {...props} />;
    case 'docs':
      return <BookOpen {...props} />;
    case 'config':
      return <Settings {...props} />;
    case 'scripts':
      return <Terminal {...props} />;
    case 'integrations':
      return <Plug {...props} />;
    case 'plugins':
      return <Puzzle {...props} />;
    case 'agents':
      return <Bot {...props} />;
    case 'skills':
      return <Sparkles {...props} />;
    case 'workspace':
      return <Layers {...props} />;
    case 'github':
    case 'git':
      return <FolderGit2 {...props} />;
    case 'docker':
      return <HardDrive {...props} />;
    case 'firebase':
      return <Network {...props} />;
    case 'supabase':
      return <Database {...props} />;
    default:
      return null;
  }
}

export interface FolderTypeIconProps {
  name: string;
  path?: string;
  expanded?: boolean;
  size?: number;
  className?: string;
}

export const FolderTypeIcon: React.FC<FolderTypeIconProps> = ({
  name,
  path,
  expanded = false,
  size = 15,
  className = '',
}) => {
  const visual = resolveFolderVisual(name, path);
  const activeColor = expanded ? visual.openColor : visual.color;
  const accent = renderFolderAccent(visual.glyphKey, activeColor, size);

  if (visual.glyphKey === 'git' || visual.glyphKey === 'github') {
    return (
      <span
        className={`relative inline-flex shrink-0 items-center justify-center ${className}`}
        title={visual.label}
        data-folder-visual={visual.id}
      >
        <FolderGit2
          size={size}
          style={{
            color: activeColor,
            fill: expanded ? `${activeColor}26` : `${activeColor}14`,
          }}
        />
      </span>
    );
  }

  return (
    <span
      className={`relative inline-flex shrink-0 items-center justify-center ${className}`}
      style={{ width: size + 2, height: size + 1 }}
      title={visual.label}
      data-folder-visual={visual.id}
    >
      {expanded ? (
        <FolderOpen
          size={size}
          style={{
            color: activeColor,
            fill: `${activeColor}22`,
          }}
        />
      ) : (
        <FolderClosed
          size={size}
          style={{
            color: activeColor,
            fill: `${activeColor}18`,
          }}
        />
      )}
      {accent && (
        <span
          className="pointer-events-none absolute -right-0.5 -bottom-0.5 flex items-center justify-center rounded-full bg-[#090d16] p-[1px]"
          style={{ boxShadow: `0 0 0 1px ${activeColor}45` }}
        >
          {accent}
        </span>
      )}
    </span>
  );
};

export const ExplorerStatusBadge: React.FC<{
  status?: 'created' | 'modified' | 'restored' | 'deleted';
  dirty?: boolean;
  errorCount?: number;
  warningCount?: number;
  agentTitle?: string;
}> = ({ status, dirty, errorCount = 0, warningCount = 0, agentTitle }) => {
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      {errorCount > 0 && (
        <span
          title={`${errorCount} error(es)`}
          className="inline-flex h-3.5 min-w-[14px] items-center justify-center rounded bg-rose-500/20 px-1 font-mono text-[9px] font-bold text-rose-300 ring-1 ring-rose-400/35"
        >
          {errorCount > 9 ? '9+' : errorCount}
        </span>
      )}
      {errorCount === 0 && warningCount > 0 && (
        <span
          title={`${warningCount} advertencia(s)`}
          className="inline-flex h-3.5 min-w-[14px] items-center justify-center rounded bg-amber-500/20 px-1 font-mono text-[9px] font-bold text-amber-300 ring-1 ring-amber-400/30"
        >
          {warningCount > 9 ? '9+' : warningCount}
        </span>
      )}
      {dirty && (
        <span
          title="Cambios sin guardar"
          className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400 shadow-[0_0_6px_rgba(251,191,36,0.75)]"
        />
      )}
      {status && (
        <span
          title={agentTitle}
          className={`rounded px-1 font-mono text-[9.5px] font-bold ${
            status === 'created'
              ? 'bg-emerald-500/18 text-emerald-300 ring-1 ring-emerald-400/30'
              : status === 'restored'
                ? 'bg-purple-500/18 text-purple-300 ring-1 ring-purple-400/30'
                : status === 'deleted'
                  ? 'bg-rose-500/18 text-rose-300 ring-1 ring-rose-400/30'
                  : 'bg-sky-500/18 text-sky-300 ring-1 ring-sky-400/30'
          }`}
        >
          {status === 'created'
            ? 'N'
            : status === 'restored'
              ? 'R'
              : status === 'deleted'
                ? 'D'
                : 'M'}
        </span>
      )}
    </span>
  );
};
