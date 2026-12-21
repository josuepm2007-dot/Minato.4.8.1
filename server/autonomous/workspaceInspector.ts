import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isSensitiveSecretPath } from './executionPolicy.ts';
import type { AutonomousPermissionManager } from './permissionManager.ts';
import type { ExecutionVerifier } from './executionVerifier.ts';
import type { EvidenceItem } from './types.ts';

export interface WorkspaceInspectionFinding {
  id?: string;
  severity: 'info' | 'warning' | 'error';
  title: string;
  path: string;
  line?: number;
  evidence: string;
  explanation?: string;
  impact?: string;
  recommendation?: string;
  sha256?: string;
}

export interface WorkspaceInspectionReadFile {
  relPath: string;
  sizeBytes: number;
  sha256: string;
  truncated: boolean;
  summary: string;
}

export interface WorkspaceInspectionCoverage {
  truncated: boolean;
  scannedDirs: number;
  skippedDirs: string[];
  pendingDirs: number;
  totalEntriesDiscovered: number;
  maxEntries: number;
  maxDepth: number;
  offset: number;
  coveragePercent: number;
  symlinksBlocked: number;
  binariesSkipped: number;
  note: string;
}

export interface WorkspaceInspectionReport {
  root: string;
  structure: string[];
  relevantFiles: string[];
  filesRead: WorkspaceInspectionReadFile[];
  secretsBlocked: string[];
  coverage: WorkspaceInspectionCoverage;
  architecture: {
    hasPackageJson: boolean;
    packageName?: string;
    scripts: string[];
    hasTypeScript: boolean;
    hasTestsDir: boolean;
    hasSrcDir: boolean;
    hasServerDir: boolean;
    hasScriptsDir: boolean;
    hasApiRoutes: boolean;
    hasDatabaseLayer: boolean;
    hasAuthLayer: boolean;
    hasProvidersLayer: boolean;
    hasSecurityLayer: boolean;
    entrypoints: string[];
    configs: string[];
    modulesDetected: string[];
    topLevelDirs: string[];
    topLevelFiles: string[];
    fileCountByExt: Record<string, number>;
  };
  findings: WorkspaceInspectionFinding[];
  reportMarkdown: string;
  evidences: EvidenceItem[];
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '.next',
  '.cache',
  '.minato-audit-baseline',
  'minato-backups',
  'minato-versions',
]);

const SKIP_SUBTREES = new Set(['public/assets/aistudio']);

const PRIORITY_ROOT_DIRS = ['server', 'src', 'tests', 'scripts', 'public'];

const RELEVANT_FILENAMES = new Set([
  'package.json',
  'tsconfig.json',
  'vite.config.ts',
  'vite.config.js',
  'index.html',
  'server.ts',
  'README.md',
  'metadata.json',
  'firebase.json',
  'firestore.rules',
  'eslint.config.mjs',
  'eslint.config.js',
]);

const TEXT_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.md',
  '.html',
  '.css',
  '.yml',
  '.yaml',
  '.rules',
]);

function isBinaryBuffer(buf: Buffer): boolean {
  const len = Math.min(buf.length, 512);
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function isInsideRoot(absTarget: string, absRoot: string): boolean {
  const normRoot = path.resolve(absRoot);
  const normTarget = path.resolve(absTarget);
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}${path.sep}`);
}

/**
 * Executes the full read-only workspace inspection pipeline strictly in memory:
 *  1. Prioritized BFS traversal (`server/`, `src/`, `tests/`, `scripts/` BEFORE `public/`)
 *  2. Symlink loop/escape guard (`lstatSync` + `realpathSync`), binary skip, secret exclusion
 *  3. Pagination via `offset`, configurable limits, and honest `coverage` metrics
 *  4. Deep architecture layer detection + structured findings with explanation/impact/recommendation
 *  5. Zero disk writes — Markdown report returned in memory with SHA-256 evidences
 */
export function runReadOnlyWorkspaceInspection(options: {
  sandboxRoot: string;
  relPath?: string;
  permissions: AutonomousPermissionManager;
  verifier: ExecutionVerifier;
  maxDepth?: number;
  maxEntries?: number;
  maxFilesToRead?: number;
  maxBytesPerFile?: number;
  offset?: number;
}): WorkspaceInspectionReport {
  const rel = options.relPath?.trim() || '.';
  const root = options.permissions.assertPathWithinRoot(rel, options.sandboxRoot);
  const maxDepth = Math.max(1, Math.min(6, options.maxDepth ?? 4));
  const maxEntries = Math.max(10, Math.min(1200, options.maxEntries ?? 600));
  const maxFilesToRead = Math.max(1, Math.min(48, options.maxFilesToRead ?? 24));
  const maxBytesPerFile = Math.max(512, Math.min(64_000, options.maxBytesPerFile ?? 28_000));
  const offset = Math.max(0, options.offset ?? 0);

  const allDiscovered: string[] = [];
  const relevantFiles: string[] = [];
  const secretsBlocked: string[] = [];
  const skippedDirs: string[] = [];
  const topLevelDirs: string[] = [];
  const topLevelFiles: string[] = [];
  const fileCountByExt: Record<string, number> = {};
  const candidateFiles: string[] = [];
  const modulesDetected = new Set<string>();
  const entrypoints: string[] = [];
  const configs: string[] = [];
  let scannedDirs = 0;
  let symlinksBlocked = 0;
  let binariesSkipped = 0;
  let truncated = false;

  let realRoot = root;
  try {
    if (fs.existsSync(root)) realRoot = fs.realpathSync(root);
  } catch {
    // keep root
  }

  const visitedRealDirs = new Set<string>([realRoot]);

  const sortDirents = (entries: fs.Dirent[], isRoot: boolean): fs.Dirent[] => {
    return [...entries].sort((a, b) => {
      if (isRoot && a.isDirectory() !== b.isDirectory()) {
        return a.isDirectory() ? -1 : 1;
      }
      if (isRoot && a.isDirectory() && b.isDirectory()) {
        const ia = PRIORITY_ROOT_DIRS.indexOf(a.name);
        const ib = PRIORITY_ROOT_DIRS.indexOf(b.name);
        if (ia !== -1 || ib !== -1) {
          return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
        }
      }
      return a.name.localeCompare(b.name);
    });
  };

  // Step 1: Prioritized BFS enumeration (prevents alphabetical starvation on large asset folders)
  const queue: Array<{ absDir: string; relPrefix: string; depth: number }> = [];
  if (fs.existsSync(root) && fs.statSync(root).isDirectory()) {
    queue.push({ absDir: root, relPrefix: '', depth: 0 });
  }

  while (queue.length > 0) {
    if (allDiscovered.length >= offset + maxEntries) {
      truncated = true;
      break;
    }
    const current = queue.shift()!;
    scannedDirs += 1;

    let dirents: fs.Dirent[];
    try {
      dirents = sortDirents(
        fs.readdirSync(current.absDir, { withFileTypes: true }),
        current.depth === 0
      );
    } catch {
      continue;
    }

    for (const d of dirents) {
      if (allDiscovered.length >= offset + maxEntries) {
        truncated = true;
        break;
      }
      const childRel = current.relPrefix ? `${current.relPrefix}/${d.name}` : d.name;
      const childAbs = path.join(current.absDir, d.name);

      if (d.isDirectory() && SKIP_DIRS.has(d.name)) {
        skippedDirs.push(childRel);
        continue;
      }
      if (SKIP_SUBTREES.has(childRel)) {
        skippedDirs.push(childRel);
        continue;
      }
      if (d.isFile() && /\.zip$/i.test(d.name)) continue;

      if (current.depth === 0) {
        if (d.isDirectory()) topLevelDirs.push(d.name);
        else topLevelFiles.push(d.name);
      }

      if (isSensitiveSecretPath(childRel)) {
        secretsBlocked.push(childRel);
        allDiscovered.push(`${childRel}${d.isDirectory() ? '/' : ''} [secreto protegido]`);
        continue;
      }

      let lstat: fs.Stats;
      try {
        lstat = fs.lstatSync(childAbs);
      } catch {
        continue;
      }

      if (lstat.isSymbolicLink()) {
        try {
          const targetReal = fs.realpathSync(childAbs);
          if (!isInsideRoot(targetReal, realRoot)) {
            symlinksBlocked += 1;
            allDiscovered.push(`${childRel} [symlink bloqueado fuera del sandbox]`);
            continue;
          }
        } catch {
          symlinksBlocked += 1;
          continue;
        }
      }

      if (lstat.isDirectory()) {
        allDiscovered.push(`${childRel}/`);
        if (current.depth === 1 && (childRel.startsWith('server/') || childRel.startsWith('src/'))) {
          modulesDetected.add(childRel);
        }
        if (current.depth >= maxDepth) {
          skippedDirs.push(childRel);
          truncated = true;
          continue;
        }
        try {
          const realDir = fs.realpathSync(childAbs);
          if (!isInsideRoot(realDir, realRoot)) {
            symlinksBlocked += 1;
            continue;
          }
          if (visitedRealDirs.has(realDir)) {
            symlinksBlocked += 1;
            continue;
          }
          visitedRealDirs.add(realDir);
        } catch {
          continue;
        }
        queue.push({ absDir: childAbs, relPrefix: childRel, depth: current.depth + 1 });
      } else if (lstat.isFile()) {
        allDiscovered.push(childRel);
        const ext = path.extname(d.name).toLowerCase() || '(sin ext)';
        fileCountByExt[ext] = (fileCountByExt[ext] || 0) + 1;

        if (RELEVANT_FILENAMES.has(d.name)) {
          if (d.name === 'server.ts' || d.name === 'index.html' || d.name === 'main.tsx') {
            entrypoints.push(childRel);
          } else {
            configs.push(childRel);
          }
        } else if (childRel === 'src/main.tsx' || childRel === 'src/App.tsx') {
          entrypoints.push(childRel);
        }

        const isPriorityCode =
          TEXT_EXTENSIONS.has(ext) &&
          (childRel.startsWith('server/autonomous/') ||
            childRel.startsWith('server/routes/') ||
            childRel.startsWith('server/capabilities/') ||
            childRel.startsWith('src/components/'));

        if (
          RELEVANT_FILENAMES.has(d.name) ||
          isPriorityCode ||
          (current.depth <= 1 && TEXT_EXTENSIONS.has(ext))
        ) {
          relevantFiles.push(childRel);
        }
        if (TEXT_EXTENSIONS.has(ext)) {
          candidateFiles.push(childRel);
        }
      }
    }
  }

  const pendingDirs = queue.length;
  if (pendingDirs > 0) truncated = true;

  const structure = allDiscovered.slice(offset, offset + maxEntries);

  // Prioritize manifests/entrypoints, autonomous/server/routes, frontend components, then remaining files
  const prioritized = Array.from(
    new Set([
      ...relevantFiles.filter((f) => RELEVANT_FILENAMES.has(path.posix.basename(f))),
      ...relevantFiles.filter((f) => f.startsWith('server/autonomous/') || f.startsWith('server/capabilities/')),
      ...relevantFiles.filter((f) => f.startsWith('server/routes/')),
      ...relevantFiles.filter((f) => f.startsWith('src/')),
      ...relevantFiles,
      ...candidateFiles,
    ])
  ).slice(0, maxFilesToRead);

  // Step 3: Read allowed files safely (path-confined, secret-protected, binary-safe)
  const filesRead: WorkspaceInspectionReadFile[] = [];
  const fileContents = new Map<string, { content: string; sha256: string; sizeBytes: number }>();
  const evidences: EvidenceItem[] = [];
  const findings: WorkspaceInspectionFinding[] = [];

  for (const fileRel of prioritized) {
    if (isSensitiveSecretPath(fileRel)) {
      if (!secretsBlocked.includes(fileRel)) secretsBlocked.push(fileRel);
      continue;
    }
    try {
      const absFile = options.permissions.assertPathWithinRoot(fileRel, options.sandboxRoot);
      if (!fs.existsSync(absFile)) continue;
      const lstat = fs.lstatSync(absFile);
      if (lstat.isSymbolicLink()) {
        const realFile = fs.realpathSync(absFile);
        if (!isInsideRoot(realFile, realRoot)) {
          symlinksBlocked += 1;
          continue;
        }
      }
      if (!fs.statSync(absFile).isFile()) continue;
      const stat = fs.statSync(absFile);
      const raw = fs.readFileSync(absFile);
      if (isBinaryBuffer(raw)) {
        binariesSkipped += 1;
        continue;
      }
      const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
      const fileTruncated = raw.byteLength > maxBytesPerFile;
      const content = raw.subarray(0, maxBytesPerFile).toString('utf-8');
      fileContents.set(fileRel, { content, sha256, sizeBytes: stat.size });
      filesRead.push({
        relPath: fileRel,
        sizeBytes: stat.size,
        sha256,
        truncated: fileTruncated,
        summary: `${stat.size} bytes, SHA-256 ${sha256.slice(0, 12)}${fileTruncated ? ' (fragmento)' : ''}`,
      });
      evidences.push(
        options.verifier.createEvidence({
          type: 'file_verified',
          label: `Lectura solo lectura: ${fileRel}`,
          verified: true,
          path: absFile,
          sha256,
          detail: `Leídos ${Math.min(raw.byteLength, maxBytesPerFile)}/${stat.size} bytes (sin permiso de escritura).`,
        })
      );
    } catch (err) {
      findings.push({
        id: `ws-skip-${findings.length + 1}`,
        severity: 'warning',
        title: 'Archivo omitido durante lectura segura',
        path: fileRel,
        evidence: err instanceof Error ? err.message : String(err),
        explanation: 'El archivo no pudo leerse de forma segura dentro de los límites de confinamiento.',
        impact: 'No se incluyó en el análisis de contenido.',
        recommendation: 'Verifica permisos y ubicación del archivo dentro del workspace.',
      });
    }
  }

  // Step 4 & 5: Analyze architecture & detect demonstrable issues
  let packageName: string | undefined;
  let scripts: string[] = [];
  const pkgEntry = fileContents.get('package.json');
  const hasPackageJson = Boolean(pkgEntry);
  if (pkgEntry) {
    try {
      const parsed = JSON.parse(pkgEntry.content) as {
        name?: string;
        main?: string;
        scripts?: Record<string, string>;
      };
      packageName = typeof parsed.name === 'string' ? parsed.name : undefined;
      scripts = parsed.scripts ? Object.keys(parsed.scripts) : [];
      if (parsed.main) {
        const mainPath = path.resolve(root, parsed.main);
        if (isInsideRoot(mainPath, root) && !fs.existsSync(mainPath)) {
          findings.push({
            id: `ws-main-${findings.length + 1}`,
            severity: 'error',
            title: 'Punto de entrada "main" inexistente',
            path: 'package.json',
            evidence: `main="${parsed.main}" no existe en el workspace.`,
            explanation: 'El campo main apunta a un archivo ausente.',
            impact: 'Posibles fallos al arrancar o importar el paquete.',
            recommendation: 'Actualiza el campo main o crea el punto de entrada esperado.',
            sha256: pkgEntry.sha256,
          });
        }
      }
      if (!parsed.scripts?.test) {
        findings.push({
          id: `ws-notest-${findings.length + 1}`,
          severity: 'info',
          title: 'Sin script "test" declarado en package.json',
          path: 'package.json',
          evidence: `Scripts detectados: ${scripts.join(', ') || 'ninguno'}.`,
          explanation: 'No existe un script automatizado "test" declarado.',
          impact: 'Reduce la facilidad para detectar regresiones automáticamente.',
          recommendation: 'Define un script "test" en package.json.',
          sha256: pkgEntry.sha256,
        });
      }
    } catch (err) {
      findings.push({
        id: `ws-pkgjson-${findings.length + 1}`,
        severity: 'error',
        title: 'JSON inválido en package.json',
        path: 'package.json',
        evidence: err instanceof Error ? err.message : String(err),
        explanation: 'package.json contiene sintaxis JSON inválida.',
        impact: 'Impide instalar dependencias o ejecutar scripts npm.',
        recommendation: 'Corrige la sintaxis JSON de package.json.',
        sha256: pkgEntry.sha256,
      });
    }
  }

  const tsconfigEntry = fileContents.get('tsconfig.json');
  if (tsconfigEntry) {
    try {
      const stripped = tsconfigEntry.content
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      JSON.parse(stripped);
    } catch (err) {
      findings.push({
        id: `ws-tsconfig-${findings.length + 1}`,
        severity: 'warning',
        title: 'Posible error de sintaxis en tsconfig.json',
        path: 'tsconfig.json',
        evidence: err instanceof Error ? err.message : String(err),
        explanation: 'tsconfig.json no superó el parseo relajado de JSONC.',
        impact: 'Puede afectar la verificación de tipos TypeScript.',
        recommendation: 'Ejecuta tsc --noEmit para validar la configuración.',
        sha256: tsconfigEntry.sha256,
      });
    }
  }

  const markerRe = /\b(?:TODO|FIXME|HACK)\b|throw new Error\(['"]Not implemented/i;
  for (const [fileRel, entry] of fileContents.entries()) {
    if (entry.sizeBytes === 0) {
      findings.push({
        id: `ws-empty-${findings.length + 1}`,
        severity: 'warning',
        title: 'Archivo vacío detectado',
        path: fileRel,
        evidence: '0 bytes.',
        explanation: 'El archivo no contiene datos.',
        impact: 'Podría indicar creación incompleta o residuo sin usar.',
        recommendation: 'Completa el módulo o evalúa su eliminación.',
        sha256: entry.sha256,
      });
      continue;
    }
    const ext = path.posix.extname(fileRel).toLowerCase();
    if (ext === '.ts' || ext === '.tsx' || ext === '.js' || ext === '.jsx') {
      const lines = entry.content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        if (markerRe.test(lines[i])) {
          findings.push({
            id: `ws-marker-${findings.length + 1}`,
            severity: 'info',
            title: 'Marcador TODO/FIXME/stub detectado',
            path: fileRel,
            line: i + 1,
            evidence: lines[i].trim().slice(0, 140),
            explanation: 'Se identificó un marcador explícito de trabajo pendiente o stub.',
            impact: 'Puede señalar una mejora o validación pendiente.',
            recommendation: 'Revisa si el comentario sigue vigente.',
            sha256: entry.sha256,
          });
          break;
        }
      }
    }
  }

  if (secretsBlocked.length > 0) {
    findings.push({
      id: `ws-secrets-${findings.length + 1}`,
      severity: 'info',
      title: 'Archivos sensibles omitidos por protección de secretos',
      path: secretsBlocked[0],
      evidence: `${secretsBlocked.length} ruta(s) protegida(s) sin lectura: ${secretsBlocked.slice(0, 6).join(', ')}`,
      explanation: 'La política de seguridad bloquea la lectura de credenciales, llaves y bóvedas.',
      impact: 'Ninguno adverso; garantiza confidencialidad.',
      recommendation: 'Mantener estas rutas excluidas de inspecciones automáticas.',
    });
  }

  const coveragePercent =
    scannedDirs + pendingDirs > 0
      ? Math.round((scannedDirs / (scannedDirs + pendingDirs)) * 100)
      : 100;

  const coverage: WorkspaceInspectionCoverage = {
    truncated,
    scannedDirs,
    skippedDirs: Array.from(new Set(skippedDirs)).slice(0, 40),
    pendingDirs,
    totalEntriesDiscovered: allDiscovered.length,
    maxEntries,
    maxDepth,
    offset,
    coveragePercent,
    symlinksBlocked,
    binariesSkipped,
    note: truncated
      ? `Cobertura parcial (${coveragePercent}% de directorios en cola recorridos, ${allDiscovered.length} entradas, ${pendingDirs} dir(s) pendientes, maxEntries=${maxEntries}, maxDepth=${maxDepth}).`
      : `Cobertura completa dentro de las exclusiones de seguridad (${scannedDirs} dir(s), ${allDiscovered.length} entradas).`,
  };

  const hasApiRoutes = allDiscovered.some((e) => e.startsWith('server/routes/'));
  const hasDatabaseLayer =
    allDiscovered.some((e) => /firestore\.rules|firebase\.json|drizzle|prisma|db\//i.test(e));
  const hasAuthLayer = allDiscovered.some((e) => /auth|session|credential|cryptoVault/i.test(e));
  const hasProvidersLayer = allDiscovered.some((e) => /provider|groq|gemini|openrouter|cohere|nvidia/i.test(e));
  const hasSecurityLayer = allDiscovered.some((e) => /security|policy|permission|sanitizer|cryptoVault/i.test(e));

  const architecture = {
    hasPackageJson,
    packageName,
    scripts,
    hasTypeScript: Boolean(fileContents.has('tsconfig.json') || (fileCountByExt['.ts'] || 0) > 0),
    hasTestsDir: topLevelDirs.includes('tests') || topLevelDirs.includes('__tests__'),
    hasSrcDir: topLevelDirs.includes('src'),
    hasServerDir: topLevelDirs.includes('server') || topLevelFiles.includes('server.ts'),
    hasScriptsDir: topLevelDirs.includes('scripts'),
    hasApiRoutes,
    hasDatabaseLayer,
    hasAuthLayer,
    hasProvidersLayer,
    hasSecurityLayer,
    entrypoints: entrypoints.slice(0, 10),
    configs: configs.slice(0, 12),
    modulesDetected: Array.from(modulesDetected).slice(0, 24),
    topLevelDirs,
    topLevelFiles,
    fileCountByExt,
  };

  // Step 6 & 7: Build honest Markdown report strictly in memory
  const lines: string[] = [
    `## Inspección de Solo Lectura del Workspace (en memoria)`,
    `- **Entradas enumeradas**: ${structure.length}${truncated ? ` (muestra parcial de ${allDiscovered.length} descubiertas; ${pendingDirs} dir(s) pendientes)` : ''}`,
    `- **Cobertura**: ${coverage.note}`,
    `- **Archivos relevantes**: ${relevantFiles.length}`,
    `- **Archivos leídos con SHA-256**: ${filesRead.length}`,
    `- **Secretos protegidos (no leídos)**: ${secretsBlocked.length} · **Symlinks bloqueados**: ${symlinksBlocked} · **Binarios omitidos**: ${binariesSkipped}`,
    `- **Arquitectura**: package=\`${packageName || 'n/d'}\` · TS=${architecture.hasTypeScript ? 'sí' : 'no'} · server=${architecture.hasServerDir ? 'sí' : 'no'} · src=${architecture.hasSrcDir ? 'sí' : 'no'} · tests=${architecture.hasTestsDir ? 'sí' : 'no'} · apiRoutes=${hasApiRoutes ? 'sí' : 'no'} · auth=${hasAuthLayer ? 'sí' : 'no'} · providers=${hasProvidersLayer ? 'sí' : 'no'} · db/rules=${hasDatabaseLayer ? 'sí' : 'no'}`,
  ];
  if (scripts.length > 0) {
    lines.push(`- **Scripts**: ${scripts.slice(0, 12).map((s) => `\`${s}\``).join(', ')}`);
  }
  if (architecture.modulesDetected.length > 0) {
    lines.push(`- **Módulos detectados**: ${architecture.modulesDetected.slice(0, 12).map((m) => `\`${m}\``).join(', ')}`);
  }
  lines.push(``);

  if (structure.length > 0) {
    lines.push(`### Estructura priorizada (primeras ${Math.min(structure.length, 36)} de ${structure.length})`);
    lines.push(...structure.slice(0, 36).map((s) => `- \`${s}\``));
    if (structure.length > 36) {
      lines.push(`- _... y ${structure.length - 36} entrada(s) adicionales._`);
    }
    lines.push(``);
  }

  if (filesRead.length > 0) {
    lines.push(`### Archivos leídos (evidencia SHA-256)`);
    lines.push(...filesRead.map((f) => `- \`${f.relPath}\` — ${f.summary}`));
    lines.push(``);
  }

  if (findings.length > 0) {
    lines.push(`### Hallazgos demostrables (${findings.length})`);
    for (const f of findings) {
      const loc = f.line ? `${f.path}:${f.line}` : f.path;
      const hashNote = f.sha256 ? ` [sha256:${f.sha256.slice(0, 10)}]` : '';
      lines.push(`- **[${f.severity.toUpperCase()}]** ${f.title} — \`${loc}\`${hashNote}: ${f.evidence}`);
    }
  } else {
    lines.push(`### Hallazgos demostrables (0 en el subconjunto inspeccionado)`);
    lines.push(
      truncated
        ? `- No se detectaron problemas en los ${filesRead.length} archivo(s) leídos; cobertura parcial (${coverage.coveragePercent}%), no extrapolable al resto del proyecto.`
        : `- No se detectaron problemas demostrables en los ${filesRead.length} archivo(s) inspeccionados.`
    );
  }
  lines.push(``);
  lines.push(`> Informe generado en memoria en modo solo lectura. No se escribió ningún archivo en disco.`);

  const reportMarkdown = lines.join('\n');
  const summaryEv = options.verifier.createEvidence({
    type: 'report',
    label: 'Inspección priorizada de workspace (solo lectura, en memoria)',
    verified: true,
    path: root,
    detail: `Enumeradas ${structure.length} entradas (${coverage.coveragePercent}% dirs, truncated=${truncated}), leídos ${filesRead.length} archivo(s), ${secretsBlocked.length} secreto(s) protegido(s), ${symlinksBlocked} symlink(s) bloqueado(s), ${findings.length} hallazgo(s).`,
  });
  evidences.unshift(summaryEv);

  return {
    root,
    structure,
    relevantFiles,
    filesRead,
    secretsBlocked,
    coverage,
    architecture,
    findings,
    reportMarkdown,
    evidences,
  };
}
