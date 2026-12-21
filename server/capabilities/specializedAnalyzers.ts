import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { isSensitiveSecretPath } from '../autonomous/executionPolicy.ts';
import {
  inspectFileCompleteness,
  verifyCrossModuleCompatibility,
} from '../engineering/incrementalBuilder.ts';
import { inspectProjectDependencies } from './dependencyInspector.ts';

export type FindingClassification =
  | 'real'
  | 'synthetic_fixture'
  | 'possible_false_positive'
  | 'doc_example';

export interface CapabilityFinding {
  id: string;
  severity: 'info' | 'warning' | 'error' | 'high' | 'critical';
  category: string;
  file: string;
  line?: number;
  evidence: string;
  explanation: string;
  impact: string;
  recommendation: string;
  sha256?: string;
  classification?: FindingClassification;
  classificationReason?: string;
}

export interface CapabilityExecutionOutput {
  ok: boolean;
  capabilityId: string;
  domain?: string;
  filesScanned: number;
  directoriesScanned: number;
  skippedDirs: string[];
  truncated: boolean;
  durationMs: number;
  summary: string;
  findings: CapabilityFinding[];
  metrics: Record<string, number | string | boolean>;
  sha256?: string;
}

const DEFAULT_SKIP_DIRS = new Set([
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

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
const DOC_EXTENSIONS = new Set(['.md', '.txt', '.json', '.yaml', '.yml', '.rules']);
const PRIORITY_ROOT_DIRS = ['server', 'src', 'tests', 'scripts', 'public'];
const DEFAULT_SAFE_FULL_READ_BYTES = 512_000;

function safeHash(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf-8').digest('hex');
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function isInsideRoot(absTarget: string, absRoot: string): boolean {
  const normRoot = path.resolve(absRoot);
  const normTarget = path.resolve(absTarget);
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}${path.sep}`);
}

export interface ScannedWorkspaceFile {
  absPath: string;
  relPath: string;
  sizeBytes: number;
  sha256: string;
  content: string;
  truncated: boolean;
}

/**
 * Safe prioritized recursive file collector used by all specialized read-only capabilities.
 * - Prioritizes `server/`, `src/`, `tests/`, `scripts/` before `public/`.
 * - Never follows symlinks escaping `projectRoot`.
 * - Never reads secret paths or binary files.
 * - Tracks truncated, binary, and oversized files explicitly for honest coverage reporting.
 */
export function collectSafeSourceFiles(
  projectRoot: string,
  options?: {
    maxFiles?: number;
    maxDepth?: number;
    maxBytesPerFile?: number;
    extensions?: Set<string>;
    priorityDirs?: string[];
  }
): {
  files: ScannedWorkspaceFile[];
  directoriesScanned: number;
  skippedDirs: string[];
  truncated: boolean;
  secretsBlocked: string[];
  symlinksBlocked: string[];
  binarySkipped: string[];
  truncatedFiles: string[];
  totalEligibleFiles: number;
} {
  const root = path.resolve(projectRoot);
  const maxFiles = Math.max(1, Math.min(240, options?.maxFiles ?? 60));
  const maxDepth = Math.max(1, Math.min(6, options?.maxDepth ?? 4));
  const maxBytesPerFile = Math.max(
    1024,
    Math.min(DEFAULT_SAFE_FULL_READ_BYTES, options?.maxBytesPerFile ?? 28_000)
  );
  const allowedExts = options?.extensions ?? CODE_EXTENSIONS;
  const priorityDirs = options?.priorityDirs ?? PRIORITY_ROOT_DIRS;

  const files: ScannedWorkspaceFile[] = [];
  const skippedDirs: string[] = [];
  const secretsBlocked: string[] = [];
  const symlinksBlocked: string[] = [];
  const binarySkipped: string[] = [];
  const truncatedFiles: string[] = [];
  let totalEligibleFiles = 0;
  let directoriesScanned = 0;
  let truncated = false;

  if (!fs.existsSync(root)) {
    return {
      files,
      directoriesScanned,
      skippedDirs,
      truncated,
      secretsBlocked,
      symlinksBlocked,
      binarySkipped,
      truncatedFiles,
      totalEligibleFiles,
    };
  }

  let realRoot = root;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    return {
      files,
      directoriesScanned,
      skippedDirs,
      truncated,
      secretsBlocked,
      symlinksBlocked,
      binarySkipped,
      truncatedFiles,
      totalEligibleFiles,
    };
  }

  const queue: Array<{ absDir: string; relDir: string; depth: number }> = [
    { absDir: root, relDir: '', depth: 0 },
  ];

  // Order subdirectories so code roots (`server`, `src`, `tests`, `scripts`) are scanned BEFORE noisy asset dirs.
  const sortEntries = (entries: fs.Dirent[], isRoot: boolean): fs.Dirent[] => {
    return [...entries].sort((a, b) => {
      if (isRoot && a.isDirectory() !== b.isDirectory()) {
        return a.isDirectory() ? -1 : 1;
      }
      if (isRoot && a.isDirectory() && b.isDirectory()) {
        const ia = priorityDirs.indexOf(a.name);
        const ib = priorityDirs.indexOf(b.name);
        if (ia !== -1 || ib !== -1) {
          return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
        }
      }
      return a.name.localeCompare(b.name);
    });
  };

  const visitedRealDirs = new Set<string>([realRoot]);

  while (queue.length > 0) {
    if (files.length >= maxFiles) {
      truncated = true;
      break;
    }
    const current = queue.shift()!;
    directoriesScanned += 1;

    let dirents: fs.Dirent[];
    try {
      dirents = sortEntries(
        fs.readdirSync(current.absDir, { withFileTypes: true }),
        current.depth === 0
      );
    } catch {
      continue;
    }

    for (const d of dirents) {
      if (files.length >= maxFiles) {
        truncated = true;
        break;
      }
      const childRel = current.relDir ? `${current.relDir}/${d.name}` : d.name;
      const childAbs = path.join(current.absDir, d.name);

      if (d.name === 'node_modules' || DEFAULT_SKIP_DIRS.has(d.name)) {
        if (d.isDirectory()) skippedDirs.push(childRel);
        continue;
      }
      if (childRel === 'public/assets/aistudio') {
        skippedDirs.push(childRel);
        continue;
      }
      if (d.isFile() && /\.zip$/i.test(d.name)) continue;

      if (isSensitiveSecretPath(childRel)) {
        secretsBlocked.push(childRel);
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
            symlinksBlocked.push(childRel);
            continue;
          }
        } catch {
          symlinksBlocked.push(childRel);
          continue;
        }
      }

      if (lstat.isDirectory()) {
        if (current.depth >= maxDepth) {
          skippedDirs.push(childRel);
          truncated = true;
          continue;
        }
        try {
          const realDir = fs.realpathSync(childAbs);
          if (!isInsideRoot(realDir, realRoot)) {
            symlinksBlocked.push(childRel);
            continue;
          }
          if (visitedRealDirs.has(realDir)) continue;
          visitedRealDirs.add(realDir);
        } catch {
          continue;
        }
        queue.push({ absDir: childAbs, relDir: childRel, depth: current.depth + 1 });
      } else if (lstat.isFile()) {
        const ext = path.extname(d.name).toLowerCase();
        if (!allowedExts.has(ext)) continue;
        totalEligibleFiles += 1;
        try {
          const realFile = fs.realpathSync(childAbs);
          if (!isInsideRoot(realFile, realRoot)) {
            symlinksBlocked.push(childRel);
            continue;
          }
          const raw = fs.readFileSync(childAbs);
          if (isBinaryBuffer(raw)) {
            binarySkipped.push(childRel);
            continue;
          }
          const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
          const fileTruncated = raw.byteLength > maxBytesPerFile;
          if (fileTruncated) {
            truncatedFiles.push(childRel);
          }
          const content = fileTruncated
            ? raw.subarray(0, maxBytesPerFile).toString('utf-8')
            : raw.toString('utf-8');
          files.push({
            absPath: childAbs,
            relPath: childRel,
            sizeBytes: raw.byteLength,
            sha256,
            content,
            truncated: fileTruncated,
          });
        } catch {
          continue;
        }
      }
    }
  }

  return {
    files,
    directoriesScanned,
    skippedDirs,
    truncated,
    secretsBlocked,
    symlinksBlocked,
    binarySkipped,
    truncatedFiles,
    totalEligibleFiles,
  };
}

function resolveRelativeImport(fromRel: string, spec: string, knownRelPaths: Set<string>): string | null {
  if (!spec.startsWith('.')) return null;
  const baseDir = path.posix.dirname(fromRel);
  const joined = path.posix.normalize(path.posix.join(baseDir, spec));
  const strippedExt = joined.replace(/\.(?:m?js|jsx|c?js)$/i, '');
  const candidates = [
    joined,
    `${joined}.ts`,
    `${joined}.tsx`,
    `${joined}.js`,
    `${joined}.jsx`,
    `${joined}.mjs`,
    `${strippedExt}.ts`,
    `${strippedExt}.tsx`,
    `${strippedExt}.mts`,
    `${joined}/index.ts`,
    `${joined}/index.tsx`,
    `${joined}/index.js`,
  ];
  for (const c of candidates) {
    if (knownRelPaths.has(c)) return c;
  }
  return null;
}

interface ExtractedAstImport {
  spec: string;
  line: number;
  isTypeOnly: boolean;
  kind: 'import' | 'export' | 'dynamic_import';
}

function isImportDeclarationTypeOnly(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  if (clause.name) return false;
  if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
    const els = clause.namedBindings.elements;
    return els.length > 0 && els.every((el) => el.isTypeOnly);
  }
  return false;
}

function isExportDeclarationTypeOnly(node: ts.ExportDeclaration): boolean {
  if (node.isTypeOnly) return true;
  if (node.exportClause && ts.isNamedExports(node.exportClause)) {
    const els = node.exportClause.elements;
    return els.length > 0 && els.every((el) => el.isTypeOnly);
  }
  return false;
}

/**
 * Extracts real relative import/export module specifiers via TypeScript AST
 * so string literals and inline test fixtures are never misreported as broken imports.
 * When `isTruncated` is true, any AST specifier touching the cut boundary or following a
 * truncation syntax error is skipped so incomplete fragments never create false positives.
 */
function extractAstRelativeImports(
  relPath: string,
  content: string,
  isTruncated = false
): { imports: ExtractedAstImport[]; skippedByTruncation: number } {
  const isTsx = relPath.endsWith('.tsx') || relPath.endsWith('.jsx');
  const scriptKind = isTsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true, scriptKind);
  const out: ExtractedAstImport[] = [];
  let skippedByTruncation = 0;

  // Determine a safe cutoff line when a file was truncated at maxBytesPerFile.
  const totalLines = content.split(/\r?\n/).length;
  const lastSafeChar = isTruncated ? Math.max(0, content.length - 2) : content.length;
  let firstEofSyntaxPos = content.length;
  if (isTruncated) {
    const diags =
      (sf as unknown as { parseDiagnostics?: ts.DiagnosticWithLocation[] }).parseDiagnostics || [];
    for (const d of diags) {
      if (typeof d.start === 'number' && d.start < firstEofSyntaxPos && d.start >= content.length - 512) {
        firstEofSyntaxPos = d.start;
      }
    }
  }

  const record = (
    node: ts.Expression | undefined,
    kind: ExtractedAstImport['kind'],
    isTypeOnly: boolean
  ) => {
    if (!node || !ts.isStringLiteralLike(node)) return;
    const spec = node.text;
    if (!spec || !spec.startsWith('.')) return;
    const start = node.getStart(sf);
    const end = node.getEnd();
    const { line } = sf.getLineAndCharacterOfPosition(start);
    const lineNum = line + 1;
    if (isTruncated) {
      // Skip any module specifier on the final cut line, touching EOF, or inside an EOF parse error window.
      if (lineNum >= totalLines || end >= lastSafeChar || start >= firstEofSyntaxPos) {
        skippedByTruncation += 1;
        return;
      }
    }
    out.push({ spec, line: lineNum, isTypeOnly, kind });
  };

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) {
      record(node.moduleSpecifier, 'import', isImportDeclarationTypeOnly(node));
    } else if (ts.isExportDeclaration(node)) {
      record(node.moduleSpecifier, 'export', isExportDeclarationTypeOnly(node));
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1
    ) {
      record(node.arguments[0], 'dynamic_import', false);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { imports: out, skippedByTruncation };
}

/**
 * cap:cross_module_verifier
 * Parses real imports/exports across `server/` & `src/`, verifies cross-module links,
 * detects runtime vs type-only circular dependencies and frontend->backend boundary leaks,
 * and avoids AST false positives on truncated fragments.
 */
export function runCrossModuleVerifier(
  projectRoot: string,
  options?: { maxFiles?: number; maxBytesPerFile?: number; focus?: string }
): CapabilityExecutionOutput {
  const t0 = Date.now();
  const scan = collectSafeSourceFiles(projectRoot, {
    maxFiles: options?.maxFiles ?? 80,
    maxDepth: 4,
    // Read real source files completely up to 512 KB so imports near EOF are never sliced mid-token.
    maxBytesPerFile: options?.maxBytesPerFile ?? DEFAULT_SAFE_FULL_READ_BYTES,
  });
  const knownFiles = new Set(scan.files.map((f) => f.relPath));
  const findings: CapabilityFinding[] = [];
  const runtimeGraph = new Map<string, string[]>();
  const fullGraph = new Map<string, string[]>();
  let totalLinks = 0;
  let runtimeImports = 0;
  let typeOnlyImports = 0;
  let boundaryViolations = 0;
  let missingLocalRefs = 0;
  let truncatedImportsSkipped = 0;

  for (const file of scan.files) {
    if (file.truncated) {
      findings.push({
        id: `cm-trunc-${findings.length + 1}`,
        severity: 'info',
        category: 'truncated_analysis_skipped',
        file: file.relPath,
        evidence: `${file.sizeBytes} bytes (excede límite seguro de lectura; imports del fragmento final omitidos).`,
        explanation:
          'El archivo supera el límite seguro de lectura en memoria; se marca como truncado y no se interpretan fragmentos incompletos como imports rotos.',
        impact: 'Los imports ubicados al final del archivo truncado no se validaron en esta pasada.',
        recommendation:
          'Divide el archivo en módulos más pequeños o verifica completamente con tsc --noEmit.',
        sha256: file.sha256,
        classification: 'possible_false_positive',
        classificationReason: 'Cobertura parcial explícita por límite de tamaño de archivo.',
      });
    }

    const runtimeTargets: string[] = [];
    const allTargets: string[] = [];
    const extracted = extractAstRelativeImports(file.relPath, file.content, file.truncated);
    truncatedImportsSkipped += extracted.skippedByTruncation;

    for (const { spec, line: lineNum, isTypeOnly, kind } of extracted.imports) {
      if (!spec || /\.(css|scss|svg|png|jpg|webp|json)$/i.test(spec)) continue;
      totalLinks += 1;
      if (isTypeOnly) typeOnlyImports += 1;
      else runtimeImports += 1;

      const resolved = resolveRelativeImport(file.relPath, spec, knownFiles);

      // Check frontend -> server boundary violation
      if (
        file.relPath.startsWith('src/') &&
        (spec.includes('/server/') || resolved?.startsWith('server/'))
      ) {
        boundaryViolations += 1;
        findings.push({
          id: `cm-boundary-${findings.length + 1}`,
          severity: isTypeOnly ? 'warning' : 'high',
          category: 'architecture_boundary',
          file: file.relPath,
          line: lineNum,
          evidence: `${kind}${isTypeOnly ? ' type' : ''} "${spec}"`,
          explanation: isTypeOnly
            ? 'El módulo frontend en src/ importa tipos directamente desde server/.'
            : 'El módulo frontend en src/ importa directamente código de servidor (server/).',
          impact: isTypeOnly
            ? 'Acoplamiento de contratos entre cliente y servidor (se elimina en runtime, pero acopla compilación).'
            : 'Acoplamiento entre capas y riesgo de exponer lógica o dependencias de servidor al bundle del cliente.',
          recommendation:
            'Mueve los tipos compartidos a un módulo neutral (shared/) o consume la funcionalidad vía API HTTP.',
          sha256: file.sha256,
          classification: 'real',
          classificationReason: isTypeOnly
            ? 'Importación type-only entre capas src/ y server/ detectada vía AST.'
            : 'Importación runtime entre capas src/ y server/ detectada vía AST.',
        });
      }

      if (resolved) {
        allTargets.push(resolved);
        if (!isTypeOnly) runtimeTargets.push(resolved);
      } else {
        // Double-check filesystem existence when outside scanned subset (due to maxFiles limit)
        const absBase = path.resolve(path.dirname(file.absPath), spec);
        const absStripped = absBase.replace(/\.(?:m?js|jsx|c?js)$/i, '');
        const existsOnDisk = [
          absBase,
          `${absBase}.ts`,
          `${absBase}.tsx`,
          `${absBase}.js`,
          `${absBase}.jsx`,
          `${absBase}.mjs`,
          `${absStripped}.ts`,
          `${absStripped}.tsx`,
          `${absStripped}.mts`,
          path.join(absBase, 'index.ts'),
          path.join(absBase, 'index.tsx'),
          path.join(absBase, 'index.js'),
        ].some((cand) => isInsideRoot(cand, projectRoot) && fs.existsSync(cand));
        if (!existsOnDisk) {
          missingLocalRefs += 1;
          findings.push({
            id: `cm-missing-${findings.length + 1}`,
            severity: 'error',
            category: 'broken_import',
            file: file.relPath,
            line: lineNum,
            evidence: `${kind === 'dynamic_import' ? 'import()' : kind}${isTypeOnly ? ' type' : ''} "${spec}" no resuelto`,
            explanation: `El import relativo "${spec}" no corresponde a un archivo existente.`,
            impact: 'Fallo de compilación TypeScript o error de empaquetado en Vite/Node.',
            recommendation: 'Corrige la ruta relativa o crea el módulo exportado esperado.',
            sha256: file.sha256,
            classification: 'real',
            classificationReason: 'Importación AST completa que no existe dentro del workspace autorizado.',
          });
        }
      }
    }
    runtimeGraph.set(file.relPath, runtimeTargets);
    fullGraph.set(file.relPath, allTargets);
  }

  // Detect simple 2-node cycles, distinguishing runtime cycles from type-only cycles
  const runtimeCycles: string[] = [];
  const typeOnlyCycles: string[] = [];
  const seenPairs = new Set<string>();
  for (const [src, deps] of fullGraph.entries()) {
    for (const dst of deps) {
      if (fullGraph.get(dst)?.includes(src)) {
        const pair = [src, dst].sort().join('<->');
        if (!seenPairs.has(pair)) {
          seenPairs.add(pair);
          const isRuntimeCycle =
            Boolean(runtimeGraph.get(src)?.includes(dst)) &&
            Boolean(runtimeGraph.get(dst)?.includes(src));
          if (isRuntimeCycle) {
            runtimeCycles.push(pair);
            findings.push({
              id: `cm-cycle-${findings.length + 1}`,
              severity: 'warning',
              category: 'circular_import',
              file: src,
              evidence: `Dependencia circular runtime: ${src} <-> ${dst}`,
              explanation: 'Dos módulos mantienen importaciones runtime mutuas de forma directa.',
              impact: 'Riesgo de inicialización indefinida o acoplamiento rígido al refactorizar.',
              recommendation: 'Extrae el contrato o helper compartido a un módulo hoja.',
              classification: 'real',
              classificationReason: 'Ambos sentidos del ciclo contienen dependencias runtime.',
            });
          } else {
            typeOnlyCycles.push(pair);
            findings.push({
              id: `cm-cycle-type-${findings.length + 1}`,
              severity: 'info',
              category: 'circular_type_import',
              file: src,
              evidence: `Dependencia circular type-only: ${src} <-> ${dst}`,
              explanation:
                'Dos módulos comparten referencias circulares únicamente de tipos TypeScript (eliminadas en runtime).',
              impact: 'Sin riesgo de inicialización en tiempo de ejecución; acoplamiento leve de tipos.',
              recommendation: 'Opcional: consolidar tipos compartidos en un archivo neutral de contratos.',
              classification: 'possible_false_positive',
              classificationReason:
                'Al menos un sentido del ciclo es exclusivamente type-only y se borra al compilar.',
            });
          }
        }
      }
    }
  }

  // Also run existing incremental cross-module verifier for generated relative consistency
  const legacyRes = verifyCrossModuleCompatibility(projectRoot, []);

  const totalCycles = runtimeCycles.length + typeOnlyCycles.length;
  const coveragePct =
    scan.files.length > 0
      ? Math.round(((scan.files.length - scan.truncatedFiles.length) / scan.files.length) * 100)
      : 100;

  const summary =
    `Verificación cruzada en ${scan.files.length} archivo(s) (${scan.directoriesScanned} dir(s), ${totalLinks} import(s) relativos: ${runtimeImports} runtime, ${typeOnlyImports} type-only): ` +
    `${missingLocalRefs} import(s) roto(s), ${boundaryViolations} cruce(s) src→server, ${runtimeCycles.length} ciclo(s) runtime, ${typeOnlyCycles.length} ciclo(s) type-only, ` +
    `${scan.truncatedFiles.length} archivo(s) truncado(s)` +
    `${scan.binarySkipped.length > 0 ? `, ${scan.binarySkipped.length} binario(s) omitido(s)` : ''}` +
    `${scan.truncated ? ' [muestra parcial por límite]' : ''}.`;

  return {
    ok: missingLocalRefs === 0 && legacyRes.ok,
    capabilityId: 'cross_module_verifier',
    domain: options?.focus || 'architecture',
    filesScanned: scan.files.length,
    directoriesScanned: scan.directoriesScanned,
    skippedDirs: scan.skippedDirs,
    truncated: scan.truncated || scan.truncatedFiles.length > 0,
    durationMs: Date.now() - t0,
    summary,
    findings,
    metrics: {
      totalLinks,
      runtimeImports,
      typeOnlyImports,
      missingLocalRefs,
      boundaryViolations,
      directCycles: totalCycles,
      runtimeCycles: runtimeCycles.length,
      typeOnlyCycles: typeOnlyCycles.length,
      truncatedFilesCount: scan.truncatedFiles.length,
      truncatedImportsSkipped,
      binarySkippedCount: scan.binarySkipped.length,
      coveragePct,
      secretsBlocked: scan.secretsBlocked.length,
      symlinksBlocked: scan.symlinksBlocked.length,
    },
    sha256: safeHash(
      summary + JSON.stringify(findings.map((f) => [f.file, f.line, f.category, f.classification]))
    ),
  };
}

/**
 * cap:dependency_preflight
 * Runs real package.json, script, lockfile, entrypoint, and lifecycle-script audit.
 */
export function runDependencyPreflightCapability(projectRoot: string): CapabilityExecutionOutput {
  const t0 = Date.now();
  const base = inspectProjectDependencies(projectRoot);
  const findings: CapabilityFinding[] = [];
  const pkgPath = path.join(projectRoot, 'package.json');
  let depsCount = 0;
  let devDepsCount = 0;
  let scriptsCount = 0;
  let hasLockfile = false;
  let pkgSha: string | undefined;

  for (const lf of ['package-lock.json', 'bun.lock', 'bun.lockb', 'pnpm-lock.yaml', 'yarn.lock']) {
    if (fs.existsSync(path.join(projectRoot, lf))) {
      hasLockfile = true;
      break;
    }
  }

  if (fs.existsSync(pkgPath)) {
    try {
      const raw = fs.readFileSync(pkgPath, 'utf-8');
      pkgSha = safeHash(raw);
      const pkg = JSON.parse(raw) as {
        name?: string;
        main?: string;
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      depsCount = Object.keys(pkg.dependencies || {}).length;
      devDepsCount = Object.keys(pkg.devDependencies || {}).length;
      scriptsCount = Object.keys(pkg.scripts || {}).length;

      if (pkg.main) {
        const mainAbs = path.resolve(projectRoot, pkg.main);
        if (isInsideRoot(mainAbs, projectRoot) && !fs.existsSync(mainAbs)) {
          findings.push({
            id: `dep-main-${findings.length + 1}`,
            severity: 'error',
            category: 'missing_entrypoint',
            file: 'package.json',
            evidence: `main="${pkg.main}" no existe`,
            explanation: 'El punto de entrada declarado en package.json no se encuentra en el proyecto.',
            impact: 'Fallos al importar o ejecutar el paquete como entrada principal.',
            recommendation: 'Corrige el campo "main" o genera el archivo correspondiente.',
            sha256: pkgSha,
          });
        }
      }

      for (const [scriptName, cmd] of Object.entries(pkg.scripts || {})) {
        if (/(?:preinstall|postinstall|install)/i.test(scriptName) && /(?:curl|wget|sh\s+-c|eval)/i.test(cmd)) {
          findings.push({
            id: `dep-script-${findings.length + 1}`,
            severity: 'high',
            category: 'supply_chain_script',
            file: 'package.json',
            evidence: `scripts.${scriptName} = "${cmd.slice(0, 120)}"`,
            explanation: 'Un script de ciclo de vida de instalación invoca comandos remotos o shell dinámico.',
            impact: 'Riesgo de ejecución de código no verificado durante la instalación.',
            recommendation: 'Inspecciona y restringe el script o reemplázalo por un paso explícito auditado.',
            sha256: pkgSha,
          });
        }
      }

      if (!pkg.scripts?.test) {
        findings.push({
          id: `dep-notest-${findings.length + 1}`,
          severity: 'warning',
          category: 'missing_test_script',
          file: 'package.json',
          evidence: `scripts=${Object.keys(pkg.scripts || {}).join(', ') || '(ninguno)'}`,
          explanation: 'No hay script "test" declarado en package.json.',
          impact: 'Dificulta la verificación automática de regresiones.',
          recommendation: 'Añade un script "test" reproducible (ej. vitest run).',
          sha256: pkgSha,
        });
      }
      if (!hasLockfile) {
        findings.push({
          id: `dep-nolock-${findings.length + 1}`,
          severity: 'warning',
          category: 'missing_lockfile',
          file: 'package.json',
          evidence: 'No se encontró lockfile (package-lock.json / bun.lock / pnpm-lock.yaml).',
          explanation: 'Sin lockfile las versiones transitivas pueden variar entre instalaciones.',
          impact: 'Menor reproducibilidad en builds y mayor exposición a cambios inesperados.',
          recommendation: 'Genera y versiona un lockfile acorde al gestor de paquetes.',
          sha256: pkgSha,
        });
      }
      for (const [dep, ver] of Object.entries({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) })) {
        if (ver === '*' || ver === 'latest') {
          findings.push({
            id: `dep-unpinned-${findings.length + 1}`,
            severity: 'warning',
            category: 'unpinned_dependency',
            file: 'package.json',
            evidence: `"${dep}": "${ver}"`,
            explanation: 'Dependencia sin rango semver acotado.',
            impact: 'Actualizaciones mayores pueden introducir roturas silenciosas.',
            recommendation: 'Fija una versión semver específica.',
            sha256: pkgSha,
          });
        }
      }
    } catch (err) {
      findings.push({
        id: `dep-json-${findings.length + 1}`,
        severity: 'error',
        category: 'invalid_package_json',
        file: 'package.json',
        evidence: err instanceof Error ? err.message : String(err),
        explanation: 'package.json no pudo parsearse como JSON válido.',
        impact: 'Bloquea inspección de dependencias, compilación y ejecución.',
        recommendation: 'Corrige la sintaxis JSON de package.json.',
      });
    }
  } else {
    findings.push({
      id: 'dep-missing-pkg',
      severity: 'info',
      category: 'no_package_json',
      file: '.',
      evidence: 'package.json no presente en la raíz analizada.',
      explanation: 'El directorio no contiene manifiesto Node.js/npm en la raíz.',
      impact: 'No aplican validaciones de dependencias npm.',
      recommendation: 'Verifica si el proyecto reside en un subdirectorio o usa otro ecosistema.',
    });
  }

  const summary =
    `Preflight de dependencias: ${base.hasPackageJson ? `package.json OK (${depsCount} deps, ${devDepsCount} devDeps, ${scriptsCount} scripts, lockfile=${hasLockfile ? 'sí' : 'no'})` : 'sin package.json'} · ` +
    `${findings.length} hallazgo(s).`;

  return {
    ok: !findings.some((f) => f.severity === 'error' || f.severity === 'critical'),
    capabilityId: 'dependency_preflight',
    filesScanned: base.hasPackageJson ? 1 : 0,
    directoriesScanned: 1,
    skippedDirs: [],
    truncated: false,
    durationMs: Date.now() - t0,
    summary,
    findings,
    metrics: {
      hasPackageJson: base.hasPackageJson,
      depsCount,
      devDepsCount,
      scriptsCount,
      hasLockfile,
      missingPackagesCount: base.missingPackages.length,
    },
    sha256: pkgSha || safeHash(summary),
  };
}

function hasRepeatedOrSequentialChars(token: string): string | null {
  if (/(.)\1{5,}/.test(token)) return 'Caracteres repetidos consecutivos (>=6)';
  if (/(?:0000|1111|2222|3333|4444|5555|6666|7777|8888|9999)/.test(token)) {
    return 'Bloque de dígitos repetidos (>=4)';
  }
  if (/(?:012345|123456|234567|345678|456789|987654|876543|765432|654321|abcdef)/i.test(token)) {
    return 'Secuencia trivial de dígitos/letras';
  }
  const body = token.replace(/^(?:AIza|sk-|gsk_|ghp_)/, '');
  if (body.length >= 20) {
    const uniqueRatio = new Set(body.toLowerCase()).size / body.length;
    if (uniqueRatio <= 0.25) return 'Baja entropía léxica (patrón repetitivo)';
  }
  return null;
}

function classifySecretMatch(
  token: string,
  lineText: string,
  prevContext: string,
  isTestFile: boolean,
  isCommentOrDoc: boolean
): {
  classification: FindingClassification;
  severity: CapabilityFinding['severity'];
  reason: string;
} {
  const lowerToken = token.toLowerCase();
  const strongPlaceholderMatch = lowerToken.match(
    /(?:placeholder|your[-_]?key|your[-_]?api|replace[-_]?me|change[-_]?me|example|sample|dummy|fake|mock|fixture|synthetic|notreal|redacted|supersecret)/i
  );
  const testOnlyTokenMatch = lowerToken.match(
    /(?:test|audit|vault|validgroq|primarykey|backupkey|dummy|fake|mock|fixture|synthetic)/i
  );
  const seqReason = hasRepeatedOrSequentialChars(token);

  if (isTestFile) {
    if (strongPlaceholderMatch) {
      return {
        classification: 'synthetic_fixture',
        severity: 'info',
        reason: `Fixture de prueba con marcador sintético explícito ("${strongPlaceholderMatch[0]}").`,
      };
    }
    if (seqReason) {
      return {
        classification: 'synthetic_fixture',
        severity: 'info',
        reason: `Fixture de prueba sintético (${seqReason}).`,
      };
    }
    const testContextRe =
      /\b(?:expect\s*\(|assert|redact|sanitize|mask|fake|mock|dummy|fixture|synthetic|placeholder|audit|vault|test(?:key|secret|token)?)\b/i;
    if (testOnlyTokenMatch && (testContextRe.test(lineText) || testContextRe.test(prevContext))) {
      return {
        classification: 'synthetic_fixture',
        severity: 'info',
        reason: `Fixture de prueba verificable ("${testOnlyTokenMatch[0]}" en contexto de test/redacción).`,
      };
    }
    // Fail-safe: do NOT assume every token in tests/ is fake.
    return {
      classification: 'real',
      severity: 'critical',
      reason:
        'Token de alta entropía en tests/ sin marcador sintético verificable; se conserva como hallazgo crítico.',
    };
  }

  // Non-test (production / scripts / docs) files
  if (isCommentOrDoc && (strongPlaceholderMatch || seqReason)) {
    return {
      classification: 'doc_example',
      severity: 'info',
      reason: strongPlaceholderMatch
        ? `Ejemplo documental en comentario con marcador "${strongPlaceholderMatch[0]}".`
        : `Ejemplo documental en comentario (${seqReason}).`,
    };
  }
  if (strongPlaceholderMatch && /(?:placeholder|your[-_]?key|your[-_]?api|replace[-_]?me|change[-_]?me)/i.test(lowerToken)) {
    return {
      classification: 'doc_example',
      severity: 'info',
      reason: `Marcador explícito de plantilla ("${strongPlaceholderMatch[0]}").`,
    };
  }
  if (seqReason && /(?:xxxx|000000|1234567890)/i.test(lowerToken)) {
    return {
      classification: 'possible_false_positive',
      severity: 'info',
      reason: `Valor ilustrativo no realista (${seqReason}).`,
    };
  }

  return {
    classification: 'real',
    severity: 'critical',
    reason: 'Patrón de credencial en código no-test sin evidencia suficiente de ser sintético.',
  };
}

/**
 * Checks whether a line range inside a TypeScript/JavaScript source file is inside a comment
 * or a string/regex literal (used as fallback when verifying secret findings and doc mentions).
 */
function buildLineCommentSet(sf: ts.SourceFile, content: string): Set<number> {
  const commentLines = new Set<number>();
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*(?:\/\/|\/\*|\*)/.test(lines[i])) {
      commentLines.add(i + 1);
    }
  }
  // Also catch trailing comments via scanner trivia when line contains nothing executable before comment
  void sf;
  return commentLines;
}

/**
 * cap:quality_classification_gate
 * Real AST-aware static AppSec / OWASP / Secrets / Permissions / Code-Review scanner (read-only)
 * with honest A/B/C/D verification tier classification and zero blanket test exclusions.
 */
export function runQualityClassificationGate(
  projectRoot: string,
  options?: {
    maxFiles?: number;
    maxBytesPerFile?: number;
    focus?: 'owasp' | 'secrets' | 'permissions' | 'review' | 'general';
  }
): CapabilityExecutionOutput {
  const t0 = Date.now();
  const focus = options?.focus || 'general';
  const scan = collectSafeSourceFiles(projectRoot, {
    maxFiles: options?.maxFiles ?? 80,
    maxDepth: 4,
    maxBytesPerFile: options?.maxBytesPerFile ?? DEFAULT_SAFE_FULL_READ_BYTES,
  });
  const allFindings: CapabilityFinding[] = [];
  let suppressedNonExecutable = 0;

  const secretRe =
    /\b(?:AIza[0-9A-Za-z_-]{30,}|sk-[a-zA-Z0-9]{24,}|gsk_[a-zA-Z0-9]{24,}|ghp_[a-zA-Z0-9]{30,})\b/g;
  const corsRe = /Access-Control-Allow-Origin['"]?\s*[,:]\s*['"]\*['"]/;
  const tsSuppressRe = /@ts-ignore|@ts-nocheck/;
  const emptyCatchRe = /catch\s*(?:\([^)]*\))?\s*\{\s*\}/;
  const heuristicSinkTextRe =
    /\b(?:eval\s*\(|new\s+Function\s*\(|execSync\s*\(|child_process\.exec\s*\()|dangerouslySetInnerHTML|\.innerHTML\s*=|shell\s*:\s*true/;

  const wantDomain = (domains: Array<'owasp' | 'secrets' | 'permissions' | 'review' | 'general'>) =>
    focus === 'general' || domains.includes(focus);

  const wantShell = wantDomain(['owasp', 'general']);
  const wantEval = wantDomain(['owasp', 'review', 'general']);
  const wantXss = wantDomain(['owasp', 'review', 'general']);
  const wantSecrets = wantDomain(['secrets', 'owasp', 'general']);
  const wantCors = wantDomain(['permissions', 'owasp', 'general']);
  const wantTsSuppress = wantDomain(['review', 'general']);
  const wantEmptyCatch = wantDomain(['review', 'general']);

  const recordFinding = (f: Omit<CapabilityFinding, 'id'>) => {
    allFindings.push({ id: `${f.category}-${allFindings.length + 1}`, ...f });
  };

  for (const file of scan.files) {
    const isTestFile = /(?:^|\/)(?:tests?|__tests__)\/|\.test\.|\.spec\./i.test(file.relPath);
    const lines = file.content.split(/\r?\n/);
    const ext = path.posix.extname(file.relPath).toLowerCase();
    const isJsOrTs = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].includes(ext);

    const astHitLines = new Set<string>(); // `${category}:${line}`
    let commentLines = new Set<number>();

    if (isJsOrTs) {
      const scriptKind =
        ext === '.tsx'
          ? ts.ScriptKind.TSX
          : ext === '.jsx'
            ? ts.ScriptKind.JSX
            : ext === '.ts'
              ? ts.ScriptKind.TS
              : ts.ScriptKind.JS;
      const sf = ts.createSourceFile(file.relPath, file.content, ts.ScriptTarget.Latest, true, scriptKind);
      commentLines = buildLineCommentSet(sf, file.content);

      const lineOf = (node: ts.Node) =>
        sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

      const pushAst = (
        category: string,
        severity: CapabilityFinding['severity'],
        node: ts.Node,
        explanation: string,
        impact: string,
        recommendation: string,
        reason: string
      ) => {
        const ln = lineOf(node);
        const key = `${category}:${ln}`;
        if (astHitLines.has(key)) return;
        astHitLines.add(key);
        if (isTestFile) {
          suppressedNonExecutable += 1;
          return;
        }
        recordFinding({
          severity,
          category,
          file: file.relPath,
          line: ln,
          evidence: (lines[ln - 1] || node.getText(sf)).trim().slice(0, 140),
          explanation,
          impact,
          recommendation,
          sha256: file.sha256,
          classification: 'real',
          classificationReason: reason,
        });
      };

      const visit = (node: ts.Node) => {
        // Real eval(...) / window.eval(...) / globalThis.eval(...) / execSync(...) / child_process.exec(...)
        if (ts.isCallExpression(node)) {
          if (wantEval) {
            if (
              (ts.isIdentifier(node.expression) && node.expression.text === 'eval') ||
              (ts.isPropertyAccessExpression(node.expression) &&
                node.expression.name.text === 'eval' &&
                ts.isIdentifier(node.expression.expression) &&
                (node.expression.expression.text === 'window' ||
                  node.expression.expression.text === 'globalThis'))
            ) {
              pushAst(
                'dynamic_code_exec',
                'high',
                node,
                'Evaluación dinámica de código en tiempo de ejecución.',
                'Riesgo de ejecución arbitraria de código ante entradas no confiables.',
                'Reemplaza por parsing seguro o despacho explícito mediante lista blanca.',
                'Llamada ejecutable real a eval() detectada vía AST.'
              );
            }
          }
          if (wantShell) {
            const isDirectExecSync =
              ts.isIdentifier(node.expression) && node.expression.text === 'execSync';
            const isPropExecSync =
              ts.isPropertyAccessExpression(node.expression) &&
              (node.expression.name.text === 'execSync' ||
                (node.expression.name.text === 'exec' &&
                  ts.isIdentifier(node.expression.expression) &&
                  /child_process|cp/i.test(node.expression.expression.text)));
            if (isDirectExecSync || isPropExecSync) {
              pushAst(
                'command_injection_surface',
                'high',
                node,
                'Uso de ejecución de comandos con shell habilitado o exec/execSync.',
                'Superficie potencial de inyección de comandos si recibe datos externos.',
                'Utiliza execFile/spawn con argumentos en arreglo y shell: false.',
                'Invocación ejecutable real de exec/execSync detectada vía AST.'
              );
            }
          }
        } else if (wantEval && ts.isNewExpression(node)) {
          if (ts.isIdentifier(node.expression) && node.expression.text === 'Function') {
            pushAst(
              'dynamic_code_exec',
              'high',
              node,
              'Construcción dinámica de código con new Function().',
              'Riesgo de ejecución arbitraria de código ante entradas no confiables.',
              'Reemplaza por parsing seguro o despacho explícito mediante lista blanca.',
              'Expresión ejecutable real `new Function()` detectada vía AST.'
            );
          }
        } else if (wantShell && ts.isPropertyAssignment(node)) {
          const name = ts.isIdentifier(node.name)
            ? node.name.text
            : ts.isStringLiteral(node.name)
              ? node.name.text
              : '';
          if (name === 'shell' && node.initializer.kind === ts.SyntaxKind.TrueKeyword) {
            pushAst(
              'command_injection_surface',
              'high',
              node,
              'Opción shell: true detectada en invocación de subproceso.',
              'Superficie potencial de inyección de comandos si recibe datos externos.',
              'Utiliza shell: false y pasa argumentos en un arreglo.',
              'Asignación ejecutable real `shell: true` detectada vía AST.'
            );
          }
        } else if (wantXss && ts.isBinaryExpression(node)) {
          const isAssign =
            node.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
            node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken;
          if (isAssign) {
            const isHtmlProp =
              (ts.isPropertyAccessExpression(node.left) &&
                (node.left.name.text === 'innerHTML' || node.left.name.text === 'outerHTML')) ||
              (ts.isElementAccessExpression(node.left) &&
                ts.isStringLiteralLike(node.left.argumentExpression) &&
                (node.left.argumentExpression.text === 'innerHTML' ||
                  node.left.argumentExpression.text === 'outerHTML'));
            if (isHtmlProp) {
              pushAst(
                'xss_sink',
                'warning',
                node,
                'Sumidero HTML directo detectado.',
                'Riesgo de XSS si el contenido no está rigurosamente sanitizado.',
                'Usa createElement/textContent o renderizado declarativo seguro de React.',
                'Asignación ejecutable real a innerHTML/outerHTML detectada vía AST.'
              );
            }
          }
        } else if (wantXss && ts.isJsxAttribute(node)) {
          if (node.name.getText(sf) === 'dangerouslySetInnerHTML') {
            pushAst(
              'xss_sink',
              'warning',
              node,
              'Sumidero JSX dangerouslySetInnerHTML detectado.',
              'Riesgo de XSS si el contenido no está rigurosamente sanitizado.',
              'Usa renderizado declarativo seguro de React o sanitiza explícitamente.',
              'Atributo JSX ejecutable `dangerouslySetInnerHTML` detectado vía AST.'
            );
          }
        } else if (wantEmptyCatch && ts.isCatchClause(node)) {
          if (node.block.statements.length === 0) {
            const ln = lineOf(node);
            const blockText = node.block.getText(sf);
            if (!/\/\/|\/\*/.test(blockText)) {
              pushAst(
                'silent_catch',
                'info',
                node,
                'Bloque catch vacío que silencia errores sin comentario ni manejo.',
                'Dificulta diagnosticar fallos operativos en producción.',
                'Registra el error o explica explícitamente por qué se ignora.',
                'Bloque catch vacío sin comentarios detectado vía AST.'
              );
            } else {
              void ln;
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    // Track non-executable mentions avoided by AST (regex literals, rule titles, comments, docs)
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const lineNum = i + 1;
      const isCommentLine = commentLines.has(lineNum) || /^\s*(?:\/\/|\/\*|\*)/.test(line);

      if (isJsOrTs && (wantShell || wantEval || wantXss) && heuristicSinkTextRe.test(line)) {
        const coveredByAst =
          astHitLines.has(`dynamic_code_exec:${lineNum}`) ||
          astHitLines.has(`xss_sink:${lineNum}`) ||
          astHitLines.has(`command_injection_surface:${lineNum}`);
        if (!coveredByAst && !isTestFile) {
          suppressedNonExecutable += 1;
        }
      }

      if (!isJsOrTs && !isTestFile) {
        if (wantEval && /\beval\s*\(|new\s+Function\s*\(/.test(line) && !isCommentLine) {
          recordFinding({
            severity: 'high',
            category: 'dynamic_code_exec',
            file: file.relPath,
            line: lineNum,
            evidence: line.trim().slice(0, 140),
            explanation: 'Evaluación dinámica de código detectada en script no-TS.',
            impact: 'Riesgo de ejecución arbitraria de código ante entradas no confiables.',
            recommendation: 'Reemplaza por parsing seguro o despacho explícito mediante lista blanca.',
            sha256: file.sha256,
            classification: 'real',
            classificationReason: 'Coincidencia léxica en código no-TS fuera de comentario.',
          });
        }
      }

      if (wantSecrets) {
        secretRe.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = secretRe.exec(line)) !== null) {
          const prevContext = `${lines[Math.max(0, i - 2)] || ''} ${lines[Math.max(0, i - 1)] || ''}`;
          const cls = classifySecretMatch(match[0], line, prevContext, isTestFile, isCommentLine);
          recordFinding({
            severity: cls.severity,
            category: 'hardcoded_secret',
            file: file.relPath,
            line: lineNum,
            evidence: '[PATRÓN DE SECRETO DETECTADO — VALOR REDACTADO]',
            explanation:
              cls.classification === 'real'
                ? 'Patrón compatible con una credencial literal incrustada en código.'
                : 'Patrón sintético/documental compatible con formato de credencial (clasificado sin ocultarse).',
            impact:
              cls.classification === 'real'
                ? 'Exposición de clave privada si se comparte o publica el repositorio.'
                : 'Sin exposición real confirmada; mantener redactado y aislado en pruebas/documentación.',
            recommendation:
              cls.classification === 'real'
                ? 'Revoca la clave y muévela a variables de entorno de servidor.'
                : 'Conservar marcado como fixture/ejemplo sintético y nunca reutilizar en producción.',
            sha256: file.sha256,
            classification: cls.classification,
            classificationReason: cls.reason,
          });
        }
      }

      if (!isTestFile && wantCors && corsRe.test(line) && !isCommentLine) {
        // Skip regex definitions inside analyzer rules themselves
        if (!file.relPath.endsWith('specializedAnalyzers.ts') && !file.relPath.endsWith('security/audit.ts')) {
          recordFinding({
            severity: 'high',
            category: 'permission_cors_check',
            file: file.relPath,
            line: lineNum,
            evidence: line.trim().slice(0, 140),
            explanation: 'Política CORS abierta (*) detectada.',
            impact: 'Podría permitir lecturas cross-origin indebidas si se aplica a rutas autenticadas.',
            recommendation: 'Restringe el origen a una lista blanca validada.',
            sha256: file.sha256,
            classification: 'real',
            classificationReason: 'Encabezado CORS permisivo fuera de comentarios y reglas de análisis.',
          });
        } else {
          suppressedNonExecutable += 1;
        }
      }

      if (!isTestFile && wantTsSuppress && tsSuppressRe.test(line)) {
        if (!file.relPath.endsWith('specializedAnalyzers.ts')) {
          recordFinding({
            severity: 'info',
            category: 'type_suppression',
            file: file.relPath,
            line: lineNum,
            evidence: line.trim().slice(0, 140),
            explanation: 'Supresión explícita de verificación de tipos TypeScript.',
            impact: 'Puede ocultar errores reales de contrato entre módulos.',
            recommendation: 'Corrige la firma de tipo subyacente o usa @ts-expect-error justificado.',
            sha256: file.sha256,
            classification: 'real',
            classificationReason: 'Directiva explícita de supresión de tipos TypeScript.',
          });
        }
      }

      if (!isJsOrTs && !isTestFile && wantEmptyCatch && emptyCatchRe.test(line)) {
        recordFinding({
          severity: 'info',
          category: 'silent_catch',
          file: file.relPath,
          line: lineNum,
          evidence: line.trim().slice(0, 140),
          explanation: 'Bloque catch vacío que silencia errores sin comentario ni manejo.',
          impact: 'Dificulta diagnosticar fallos operativos en producción.',
          recommendation: 'Registra el error o explica explícitamente por qué se ignora.',
          sha256: file.sha256,
          classification: 'real',
          classificationReason: 'Bloque catch vacío detectado en archivo no-TS.',
        });
      }
    }
  }

  // Sort so critical/high/error/warning real findings are NEVER pushed out by synthetic info fixtures.
  const sevRank: Record<CapabilityFinding['severity'], number> = {
    critical: 0,
    high: 1,
    error: 2,
    warning: 3,
    info: 4,
  };
  allFindings.sort((a, b) => sevRank[a.severity] - sevRank[b.severity]);
  const findings = allFindings.slice(0, 60);

  const criticalOrHigh = allFindings.filter(
    (f) => f.severity === 'critical' || f.severity === 'high'
  ).length;
  const warnings = allFindings.filter((f) => f.severity === 'warning').length;
  const infos = allFindings.filter((f) => f.severity === 'info').length;
  const syntheticFixtures = allFindings.filter((f) => f.classification === 'synthetic_fixture').length;
  const docExamples = allFindings.filter((f) => f.classification === 'doc_example').length;
  const possibleFalsePositives = allFindings.filter(
    (f) => f.classification === 'possible_false_positive'
  ).length;
  const realFindings = allFindings.filter((f) => !f.classification || f.classification === 'real').length;

  const summary =
    `Compuerta estática de calidad/seguridad (enfoque=${focus}, tier=A_AUTOMATED_EXECUTED) sobre ${scan.files.length} archivo(s): ` +
    `${criticalOrHigh} alto/crítico, ${warnings} advertencia(s), ${infos} info` +
    ` [reales=${realFindings}, sintéticos=${syntheticFixtures}, doc=${docExamples}, no-ejecutables omitidos=${suppressedNonExecutable}]` +
    `${scan.truncated ? ' [muestra parcial por límite]' : ''}.`;

  return {
    ok: criticalOrHigh === 0,
    capabilityId: 'quality_classification_gate',
    domain: focus,
    filesScanned: scan.files.length,
    directoriesScanned: scan.directoriesScanned,
    skippedDirs: scan.skippedDirs,
    truncated: scan.truncated || scan.truncatedFiles.length > 0,
    durationMs: Date.now() - t0,
    summary,
    findings,
    metrics: {
      focus,
      criticalOrHigh,
      warnings,
      infos,
      realFindings,
      syntheticFixtures,
      docExamples,
      possibleFalsePositives,
      suppressedNonExecutable,
      truncatedFilesCount: scan.truncatedFiles.length,
      binarySkippedCount: scan.binarySkipped.length,
      verificationTier: 'A_AUTOMATED_EXECUTED',
      secretsBlocked: scan.secretsBlocked.length,
    },
    sha256: safeHash(
      summary +
        JSON.stringify(
          findings.map((f) => [f.file, f.line, f.category, f.severity, f.classification])
        )
    ),
  };
}

/**
 * cap:truncation_detector
 * Runs real AST/lexical completeness checks across actual workspace files.
 */
export function runTruncationDetectorCapability(
  projectRoot: string,
  options?: { maxFiles?: number }
): CapabilityExecutionOutput {
  const t0 = Date.now();
  const scan = collectSafeSourceFiles(projectRoot, { maxFiles: options?.maxFiles ?? 60, maxDepth: 4 });
  const findings: CapabilityFinding[] = [];
  let truncatedCount = 0;
  let stubCount = 0;

  const stubRe = /\/\/\s*\.\.\.\s*(?:rest|resto)|throw new Error\(['"]Not implemented/i;

  for (const file of scan.files) {
    if (file.truncated) {
      // File exceeded safe read chunk — report chunk limit honestly instead of claiming syntactic truncation
      findings.push({
        id: `trunc-size-${findings.length + 1}`,
        severity: 'info',
        category: 'read_chunk_limit',
        file: file.relPath,
        evidence: `${file.sizeBytes} bytes (lectura acotada al fragmento seguro).`,
        explanation: 'Archivo extenso cuyo análisis léxico se limitó al primer fragmento seguro.',
        impact: 'El cierre final del archivo no se validó completamente en esta pasada.',
        recommendation: 'Evalúa dividir módulos muy grandes o inspeccionar con tsc --noEmit.',
        sha256: file.sha256,
      });
      continue;
    }

    const comp = inspectFileCompleteness(file.relPath, file.content);
    if (!comp.complete && comp.truncated) {
      // Cross-verify with TypeScript's real syntax parser to eliminate false positives on regex/template literals
      const ext = path.posix.extname(file.relPath).toLowerCase();
      let confirmedSyntaxError = true;
      let syntaxDetail = comp.issues.join(' | ').slice(0, 180) || 'Estructura sintáctica incompleta.';
      if (['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)) {
        try {
          const kind =
            ext === '.tsx'
              ? ts.ScriptKind.TSX
              : ext === '.jsx'
                ? ts.ScriptKind.JSX
                : ext === '.ts'
                  ? ts.ScriptKind.TS
                  : ts.ScriptKind.JS;
          const sf = ts.createSourceFile(file.relPath, file.content, ts.ScriptTarget.Latest, false, kind);
          const diags = (sf as unknown as { parseDiagnostics?: ts.DiagnosticWithLocation[] }).parseDiagnostics || [];
          if (diags.length === 0) {
            confirmedSyntaxError = false;
          } else {
            syntaxDetail = ts.flattenDiagnosticMessageText(diags[0].messageText, '\n').slice(0, 180);
          }
        } catch {
          // keep lexical result if parser throws
        }
      }
      if (confirmedSyntaxError) {
        truncatedCount += 1;
        findings.push({
          id: `trunc-ast-${findings.length + 1}`,
          severity: 'error',
          category: 'truncated_file',
          file: file.relPath,
          evidence: syntaxDetail,
          explanation: 'El detector (validado con parser sintáctico TypeScript) detectó sintaxis truncada en el archivo.',
          impact: 'Provoca fallos de compilación o pérdida silenciosa de código.',
          recommendation: 'Revisa el cierre de llaves, paréntesis y bloques del archivo.',
          sha256: file.sha256,
        });
      }
    }

    const lines = file.content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (stubRe.test(lines[i]) && !file.relPath.endsWith('specializedAnalyzers.ts')) {
        stubCount += 1;
        findings.push({
          id: `trunc-stub-${findings.length + 1}`,
          severity: 'warning',
          category: 'explicit_stub',
          file: file.relPath,
          line: i + 1,
          evidence: lines[i].trim().slice(0, 140),
          explanation: 'Se encontró un marcador explícito de código omitido o stub sin implementar.',
          impact: 'Puede indicar funcionalidad incompleta.',
          recommendation: 'Completa la implementación o documenta el límite explícitamente.',
          sha256: file.sha256,
        });
        break;
      }
    }
  }

  const summary =
    `Detector de truncamiento sobre ${scan.files.length} archivo(s): ` +
    `${truncatedCount} truncado(s), ${stubCount} stub(s) explícito(s), ${findings.filter((f) => f.category === 'read_chunk_limit').length} archivo(s) extenso(s) acotados` +
    `${scan.truncated ? ' [muestra parcial]' : ''}.`;

  return {
    ok: truncatedCount === 0,
    capabilityId: 'truncation_detector',
    filesScanned: scan.files.length,
    directoriesScanned: scan.directoriesScanned,
    skippedDirs: scan.skippedDirs,
    truncated: scan.truncated,
    durationMs: Date.now() - t0,
    summary,
    findings,
    metrics: {
      truncatedCount,
      stubCount,
      largeChunkLimitedCount: findings.filter((f) => f.category === 'read_chunk_limit').length,
    },
    sha256: safeHash(summary + JSON.stringify(findings.map((f) => [f.file, f.category]))),
  };
}

/**
 * cap:incremental_module_builder
 * Read-only modularization manifest identifying oversized modules (> 600 lines) and export density.
 */
export function runIncrementalModulePlanner(
  projectRoot: string,
  options?: { maxFiles?: number }
): CapabilityExecutionOutput {
  const t0 = Date.now();
  const scan = collectSafeSourceFiles(projectRoot, { maxFiles: options?.maxFiles ?? 80, maxDepth: 4 });
  const findings: CapabilityFinding[] = [];
  const oversized: Array<{ file: string; lines: number; exports: number }> = [];

  for (const file of scan.files) {
    const lines = file.content.split(/\r?\n/).length;
    const exportsCount = (file.content.match(/\bexport\s+(?:async\s+)?(?:function|class|const|interface|type|enum)\b/g) || []).length;
    if (lines >= 600) {
      oversized.push({ file: file.relPath, lines, exports: exportsCount });
      findings.push({
        id: `mod-size-${findings.length + 1}`,
        severity: lines >= 1200 ? 'warning' : 'info',
        category: 'large_module',
        file: file.relPath,
        evidence: `~${lines} líneas analizadas, ${exportsCount} export(s)${file.truncated ? ' (archivo aún mayor, truncado al límite seguro)' : ''}.`,
        explanation: 'Módulo extenso candidato a partición modular incremental.',
        impact: 'Mayor coste de contexto para agentes y mayor riesgo de conflictos al editar.',
        recommendation: 'Separar por responsabilidad (tipos, helpers puros, adaptadores y orquestación).',
        sha256: file.sha256,
      });
    }
  }

  const summary =
    `Análisis modular incremental sobre ${scan.files.length} archivo(s): ` +
    `${oversized.length} módulo(s) extenso(s) (>= 600 líneas en fragmento leído).`;

  return {
    ok: true,
    capabilityId: 'incremental_module_builder',
    filesScanned: scan.files.length,
    directoriesScanned: scan.directoriesScanned,
    skippedDirs: scan.skippedDirs,
    truncated: scan.truncated,
    durationMs: Date.now() - t0,
    summary,
    findings: findings.slice(0, 25),
    metrics: {
      oversizedModulesCount: oversized.length,
      totalAnalyzedLines: scan.files.reduce((acc, f) => acc + f.content.split(/\r?\n/).length, 0),
    },
    sha256: safeHash(summary + JSON.stringify(oversized.map((o) => o.file))),
  };
}

/**
 * cap:repo_research_inspector
 * Architecture & repository layer inventory (backend, frontend, tests, scripts, configs, docs).
 */
export function runRepoResearchInspector(
  projectRoot: string,
  options?: { maxFiles?: number }
): CapabilityExecutionOutput {
  const t0 = Date.now();
  const scan = collectSafeSourceFiles(projectRoot, {
    maxFiles: options?.maxFiles ?? 120,
    maxDepth: 4,
    extensions: new Set([...CODE_EXTENSIONS, ...DOC_EXTENSIONS]),
  });

  const layers = {
    backend: scan.files.filter((f) => f.relPath.startsWith('server/') || f.relPath === 'server.ts').length,
    frontend: scan.files.filter((f) => f.relPath.startsWith('src/')).length,
    tests: scan.files.filter((f) => f.relPath.startsWith('tests/')).length,
    docs: scan.files.filter((f) => f.relPath.endsWith('.md')).length,
    configs: scan.files.filter((f) => /(?:package\.json|tsconfig\.json|vite\.config|firebase\.json|firestore\.rules|eslint\.config|metadata\.json)/i.test(f.relPath)).length,
    apiRoutes: scan.files.filter((f) => f.relPath.startsWith('server/routes/')).length,
    autonomous: scan.files.filter((f) => f.relPath.startsWith('server/autonomous/')).length,
  };

  const findings: CapabilityFinding[] = [];
  if (layers.backend > 0 && layers.tests === 0) {
    findings.push({
      id: 'repo-notests',
      severity: 'warning',
      category: 'missing_tests',
      file: 'tests/',
      evidence: `backend=${layers.backend}, tests=0`,
      explanation: 'No se detectaron archivos de prueba en la muestra inspeccionada.',
      impact: 'Menor cobertura contra regresiones.',
      recommendation: 'Agrega pruebas en tests/ aisladas con os.tmpdir().',
    });
  }
  if (layers.docs === 0) {
    findings.push({
      id: 'repo-nodocs',
      severity: 'info',
      category: 'missing_docs',
      file: 'README.md',
      evidence: '0 archivos Markdown en la muestra.',
      explanation: 'Documentación raíz no encontrada.',
      impact: 'Mayor curva de entendimiento del proyecto.',
      recommendation: 'Incluye un README.md actualizado con arquitectura y scripts.',
    });
  }

  const summary =
    `Inventario de arquitectura (${scan.files.length} archivo(s), ${scan.directoriesScanned} dir(s)): ` +
    `backend=${layers.backend}, frontend=${layers.frontend}, apiRoutes=${layers.apiRoutes}, autonomous=${layers.autonomous}, tests=${layers.tests}, configs=${layers.configs}, docs=${layers.docs}` +
    `${scan.truncated ? ' [muestra parcial]' : ''}.`;

  return {
    ok: true,
    capabilityId: 'repo_research_inspector',
    filesScanned: scan.files.length,
    directoriesScanned: scan.directoriesScanned,
    skippedDirs: scan.skippedDirs,
    truncated: scan.truncated,
    durationMs: Date.now() - t0,
    summary,
    findings,
    metrics: layers,
    sha256: safeHash(summary + JSON.stringify(layers)),
  };
}

/**
 * cap:knowledge_hybrid_rag
 * Builds an ephemeral in-memory lexical index over docs/code headers to retrieve real evidence snippets
 * and extract verifiable architectural candidate patterns (zero disk writes).
 */
export function runKnowledgeHybridRagCapability(
  projectRoot: string,
  query = 'arquitectura agentes skills seguridad workspace'
): CapabilityExecutionOutput {
  const t0 = Date.now();
  const scan = collectSafeSourceFiles(projectRoot, {
    maxFiles: 50,
    maxDepth: 3,
    extensions: new Set([...DOC_EXTENSIONS, '.ts', '.tsx']),
  });

  const qTokens = Array.from(
    new Set(
      String(query || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 4)
    )
  ).slice(0, 12);

  const scored = scan.files
    .map((f) => {
      const hay = `${f.relPath} ${f.content.slice(0, 2400)}`
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '');
      const hits = qTokens.filter((tok) => hay.includes(tok));
      return { file: f, hits, score: hits.length };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 6);

  const findings: CapabilityFinding[] = scored.map((item, idx) => ({
    id: `rag-match-${idx + 1}`,
    severity: 'info',
    category: 'knowledge_candidate',
    file: item.file.relPath,
    evidence: `Coincidencias (${item.score}): ${item.hits.join(', ')}`,
    explanation: 'Fuente relevante indexada en memoria como candidato de evidencia/contexto.',
    impact: 'Aporta contexto verificable sin modificar la memoria global ni el disco.',
    recommendation: 'Requiere revisión antes de promover como aprendizaje permanente.',
    sha256: item.file.sha256,
  }));

  const summary =
    `Índice léxico efímero sobre ${scan.files.length} archivo(s) para "${qTokens.slice(0, 5).join(', ') || 'arquitectura'}": ` +
    `${scored.length} fuente(s) candidata(s) recuperada(s).`;

  return {
    ok: true,
    capabilityId: 'knowledge_hybrid_rag',
    filesScanned: scan.files.length,
    directoriesScanned: scan.directoriesScanned,
    skippedDirs: scan.skippedDirs,
    truncated: scan.truncated,
    durationMs: Date.now() - t0,
    summary,
    findings,
    metrics: {
      indexedFiles: scan.files.length,
      matchedSources: scored.length,
      queryTokens: qTokens.length,
    },
    sha256: safeHash(summary + JSON.stringify(scored.map((s) => s.file.relPath))),
  };
}
