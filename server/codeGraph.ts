import path from 'node:path';
import type { WorkspaceManager } from './workspace.ts';

export interface DependencyNode {
  path: string;
  imports: string[];
  importedBy: string[];
  symbols: string[];
}

export interface DependencyGraph {
  nodes: Record<string, DependencyNode>;
  edges: Array<{ from: string; to: string }>;
  totalFiles: number;
}

function resolveRelativeModule(
  fromFile: string,
  specifier: string,
  knownFiles: Set<string>
): string | null {
  if (!specifier.startsWith('.')) return null;
  const baseDir = path.posix.dirname(fromFile);
  const joined = path.posix.normalize(path.posix.join(baseDir, specifier));
  const candidates = [
    joined,
    `${joined}.ts`,
    `${joined}.tsx`,
    `${joined}.js`,
    `${joined}.jsx`,
    `${joined}.mjs`,
    `${joined}.py`,
    `${joined}/index.ts`,
    `${joined}/index.tsx`,
    `${joined}/index.js`,
  ];
  for (const c of candidates) {
    if (knownFiles.has(c)) return c;
  }
  return null;
}

function extractImportsAndSymbols(relPath: string, content: string): {
  rawImports: string[];
  symbols: string[];
} {
  const rawImports: string[] = [];
  const symbols: string[] = [];
  const lower = relPath.toLowerCase();

  if (/\.(ts|tsx|js|jsx|mjs)$/.test(lower)) {
    for (const m of content.matchAll(/import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
      if (m[1]) rawImports.push(m[1]);
    }
    for (const m of content.matchAll(/export\s+(?:async\s+)?(?:function|class|const|type|interface|enum)\s+([A-Za-z0-9_]+)/g)) {
      if (m[1]) symbols.push(m[1]);
    }
  } else if (lower.endsWith('.py')) {
    for (const m of content.matchAll(/^\s*(?:from\s+([A-Za-z0-9_.]+)\s+import|import\s+([A-Za-z0-9_.]+))/gm)) {
      const mod = m[1] || m[2];
      if (mod) rawImports.push(`./${mod.replace(/\./g, '/')}`);
    }
    for (const m of content.matchAll(/^\s*(?:def|class)\s+([A-Za-z0-9_]+)/gm)) {
      if (m[1]) symbols.push(m[1]);
    }
  } else if (lower.endsWith('.html')) {
    for (const m of content.matchAll(/(?:src|href)=['"]([^'"]+)['"]/gi)) {
      if (m[1] && !m[1].startsWith('http')) rawImports.push(m[1].startsWith('.') ? m[1] : `./${m[1]}`);
    }
  }

  return {
    rawImports: Array.from(new Set(rawImports)),
    symbols: Array.from(new Set(symbols)).slice(0, 30),
  };
}

export function buildDependencyGraph(
  workspaceManager: WorkspaceManager,
  workspaceRoot: string,
  maxFiles = 200
): DependencyGraph {
  const entries = workspaceManager.listFiles('', workspaceRoot, maxFiles);
  const knownFiles = new Set(entries.map((e) => e.path));
  const nodes: Record<string, DependencyNode> = {};
  const edges: Array<{ from: string; to: string }> = [];

  for (const entry of entries) {
    nodes[entry.path] = {
      path: entry.path,
      imports: [],
      importedBy: [],
      symbols: [],
    };
  }

  for (const entry of entries) {
    if (entry.size > 200_000) continue;
    try {
      const text = workspaceManager.readFile(entry.path, workspaceRoot);
      const { rawImports, symbols } = extractImportsAndSymbols(entry.path, text);
      nodes[entry.path].symbols = symbols;
      for (const spec of rawImports) {
        const resolved = resolveRelativeModule(entry.path, spec, knownFiles);
        if (resolved && resolved !== entry.path) {
          if (!nodes[entry.path].imports.includes(resolved)) {
            nodes[entry.path].imports.push(resolved);
            edges.push({ from: entry.path, to: resolved });
          }
          if (!nodes[resolved].importedBy.includes(entry.path)) {
            nodes[resolved].importedBy.push(entry.path);
          }
        }
      }
    } catch {
      continue;
    }
  }

  return { nodes, edges, totalFiles: entries.length };
}
