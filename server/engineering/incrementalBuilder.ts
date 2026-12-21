import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

export type ModuleBuildStatus =
  | 'pending'
  | 'generating'
  | 'incomplete'
  | 'verified'
  | 'failed';

export interface BuildModuleSpec {
  id: string;
  path: string;
  responsibility: string;
  dependsOnModules: string[];
  expectedExports: string[];
  status: ModuleBuildStatus;
  lineCount: number;
  checksum?: string;
  continuationCount: number;
  issues: string[];
  updatedAt: string;
}

export interface ProjectBuildManifest {
  id: string;
  runId: string;
  projectPath: string;
  projectName: string;
  createdAt: string;
  updatedAt: string;
  modules: BuildModuleSpec[];
  totalLines: number;
  verifiedCount: number;
  incompleteCount: number;
  failedCount: number;
  status: 'in_progress' | 'completed' | 'incomplete';
}

export interface FileCompletenessReport {
  filePath: string;
  complete: boolean;
  truncated: boolean;
  lineCount: number;
  charCount: number;
  issues: string[];
  syntaxErrors: Array<{ line: number; message: string }>;
  missingExports: string[];
  discoveredExports: string[];
  unbalancedDelimiters: {
    braces: number;
    parens: number;
    brackets: number;
  };
  tailSnippet: string;
}

const TRUNCATION_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\/\/\s*\.\.\.\s*(?:rest(?:o)?|existing|more|remaining|truncated|omitted|implement)/i, reason: 'Marcador de truncamiento tipo "// ... resto/existing"' },
  { re: /\/\*\s*\.\.\.\s*(?:rest(?:o)?|existing|more|truncated|omitted)[\s\S]*?\*\//i, reason: 'Bloque de comentario indicando código omitido' },
  { re: /<!--\s*\.\.\.\s*(?:rest|more|truncated)/i, reason: 'Comentario HTML indicando contenido omitido' },
  { re: /\bTODO:\s*(?:implement|complete|finish|add remaining)\b/i, reason: 'Marcador TODO de implementación incompleta' },
  { re: /throw new Error\(\s*['"](?:Not implemented|TODO)['"]\s*\)/i, reason: 'Stub "Not implemented" detectado' },
];

export function countDelimiterBalance(code: string, ext: string): {
  braces: number;
  parens: number;
  brackets: number;
  unclosedString: boolean;
} {
  let braces = 0;
  let parens = 0;
  let brackets = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  const isCodeLike = /\.(ts|tsx|js|jsx|mjs|cjs|css|scss|json|glsl)$/i.test(ext);
  if (!isCodeLike) {
    return { braces: 0, parens: 0, brackets: 0, unclosedString: false };
  }

  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    const next = code[i + 1] || '';

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if ((inSingle || inDouble || inTemplate) && ch === '\\') {
      escaped = true;
      continue;
    }
    if (inSingle) {
      if (ch === "'" || ch === '\n') inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"' || ch === '\n') inDouble = false;
      continue;
    }
    if (inTemplate) {
      if (ch === '`') inTemplate = false;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '`') {
      inTemplate = true;
      continue;
    }

    if (ch === '{') braces += 1;
    else if (ch === '}') braces -= 1;
    else if (ch === '(') parens += 1;
    else if (ch === ')') parens -= 1;
    else if (ch === '[') brackets += 1;
    else if (ch === ']') brackets -= 1;
  }

  return {
    braces,
    parens,
    brackets,
    unclosedString: inTemplate || inBlockComment,
  };
}

export function extractExportedSymbols(code: string): string[] {
  const exportsSet = new Set<string>();
  const declRe =
    /export\s+(?:async\s+)?(?:function\*?|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g;
  for (const m of code.matchAll(declRe)) {
    if (m[1]) exportsSet.add(m[1]);
  }
  const namedRe = /export\s*\{([^}]+)\}/g;
  for (const m of code.matchAll(namedRe)) {
    const items = (m[1] || '').split(',');
    for (const item of items) {
      const clean = item.trim().split(/\s+as\s+/i).pop()?.trim();
      if (clean) exportsSet.add(clean);
    }
  }
  if (/export\s+default\b/.test(code)) {
    exportsSet.add('default');
  }
  return Array.from(exportsSet);
}

export function checkTypeScriptSyntax(
  filePath: string,
  content: string
): Array<{ line: number; message: string }> {
  const ext = path.extname(filePath).toLowerCase();
  if (!['.ts', '.tsx', '.js', '.jsx', '.mjs'].includes(ext)) {
    return [];
  }
  const scriptKind =
    ext === '.tsx'
      ? ts.ScriptKind.TSX
      : ext === '.jsx'
        ? ts.ScriptKind.JSX
        : ext === '.js' || ext === '.mjs'
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.ES2022,
    true,
    scriptKind
  );
  const parseDiags =
    (sf as ts.SourceFile & { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics || [];
  return parseDiags.slice(0, 12).map((d) => {
    const line =
      typeof d.start === 'number'
        ? sf.getLineAndCharacterOfPosition(d.start).line + 1
        : 1;
    return {
      line,
      message: ts.flattenDiagnosticMessageText(d.messageText, ' '),
    };
  });
}

export function inspectFileCompleteness(
  filePath: string,
  content: string,
  expectedExports: string[] = []
): FileCompletenessReport {
  const normalized = String(content || '');
  const trimmed = normalized.trim();
  const lines = normalized.split(/\r?\n/);
  const ext = path.extname(filePath).toLowerCase();
  const issues: string[] = [];
  let truncated = false;

  if (!trimmed) {
    issues.push('Archivo vacío sin contenido.');
    truncated = true;
  }

  for (const pat of TRUNCATION_PATTERNS) {
    if (pat.re.test(normalized)) {
      issues.push(pat.reason);
      truncated = true;
    }
  }

  if (/\.html?$/i.test(ext)) {
    if (!/<\/html>\s*$/i.test(trimmed)) {
      issues.push('Documento HTML sin etiqueta de cierre </html>.');
      truncated = true;
    }
    const openScripts = (normalized.match(/<script\b/gi) || []).length;
    const closeScripts = (normalized.match(/<\/script>/gi) || []).length;
    if (openScripts > closeScripts) {
      issues.push(`Etiqueta <script> sin cerrar (${openScripts} abiertas vs ${closeScripts} cerradas).`);
      truncated = true;
    }
  }

  if (ext === '.json') {
    try {
      JSON.parse(normalized);
    } catch (err: unknown) {
      issues.push(`JSON inválido o truncado: ${err instanceof Error ? err.message : String(err)}`);
      truncated = true;
    }
  }

  const balance = countDelimiterBalance(normalized, ext);
  if (balance.braces !== 0) {
    issues.push(`Llaves desbalanceadas (diferencia { vs }: ${balance.braces}).`);
    truncated = true;
  }
  if (balance.parens !== 0) {
    issues.push(`Paréntesis desbalanceados (diferencia ( vs ): ${balance.parens}).`);
    truncated = true;
  }
  if (balance.brackets !== 0) {
    issues.push(`Corchetes desbalanceados (diferencia [ vs ]: ${balance.brackets}).`);
    truncated = true;
  }
  if (balance.unclosedString) {
    issues.push('Template literal o comentario multilínea sin cerrar.');
    truncated = true;
  }

  const syntaxErrors = checkTypeScriptSyntax(filePath, normalized);
  if (syntaxErrors.length > 0) {
    for (const se of syntaxErrors.slice(0, 4)) {
      issues.push(`Sintaxis L${se.line}: ${se.message}`);
    }
    if (
      syntaxErrors.some((s) =>
        /expected|unterminated|end of file|closing/i.test(s.message)
      )
    ) {
      truncated = true;
    }
  }

  const discoveredExports = extractExportedSymbols(normalized);
  const missingExports = expectedExports.filter(
    (exp) => !discoveredExports.includes(exp)
  );
  if (missingExports.length > 0) {
    issues.push(`Faltan exportaciones esperadas: ${missingExports.join(', ')}.`);
  }

  return {
    filePath,
    complete: issues.length === 0,
    truncated,
    lineCount: lines.length,
    charCount: normalized.length,
    issues,
    syntaxErrors,
    missingExports,
    discoveredExports,
    unbalancedDelimiters: {
      braces: balance.braces,
      parens: balance.parens,
      brackets: balance.brackets,
    },
    tailSnippet: lines.slice(-18).join('\n'),
  };
}

export function buildContinuationPrompt(
  report: FileCompletenessReport,
  moduleSpec?: BuildModuleSpec
): string {
  const expectedLine =
    moduleSpec && moduleSpec.expectedExports.length > 0
      ? `\nExportaciones requeridas: ${moduleSpec.expectedExports.join(', ')}.`
      : '';
  return [
    `CONTINUACIÓN OBLIGATORIA SIN TRUNCAMIENTO para "${report.filePath}".`,
    `El archivo actual quedó incompleto (${report.lineCount} líneas). Problemas detectados:`,
    ...report.issues.map((i) => `- ${i}`),
    expectedLine,
    `\nÚltimas líneas ya escritas en "${report.filePath}":\n\`\`\`\n${report.tailSnippet}\n\`\`\``,
    `\nINSTRUCCIÓN: Devuelve el archivo COMPLETO y sintácticamente cerrado dentro de \`\`\`minato-actions (o únicamente la continuación limpia marcada con "// MINATO_CONTINUATION_APPEND" si solo falta el cierre final), sin "..." ni placeholders ni TODOs.`,
  ]
    .filter(Boolean)
    .join('\n');
}

export function mergeContinuedContent(
  existingContent: string,
  incomingContent: string
): string {
  const marker = '// MINATO_CONTINUATION_APPEND';
  const idx = incomingContent.indexOf(marker);
  if (idx >= 0) {
    const appendPart = incomingContent.slice(idx + marker.length).replace(/^\r?\n/, '');
    return `${existingContent.replace(/\s+$/, '')}\n${appendPart}`;
  }
  return incomingContent;
}

export interface CrossModuleLinkIssue {
  fromFile: string;
  importSpecifier: string;
  reason: string;
}

export function verifyCrossModuleCompatibility(
  projectPath: string,
  filePaths: string[]
): {
  ok: boolean;
  checkedLinks: number;
  issues: CrossModuleLinkIssue[];
  missingDependencies: Array<{ fromFile: string; packageName: string }>;
} {
  const issues: CrossModuleLinkIssue[] = [];
  const missingDependencies: Array<{ fromFile: string; packageName: string }> = [];
  let checkedLinks = 0;
  const exportCache = new Map<string, Set<string>>();
  const dirEntriesCache = new Map<string, Set<string>>();

  // Optional package.json declared dependency set for bare-import validation
  let declaredPkgDeps: Set<string> | null = null;
  try {
    const pkgPath = path.join(projectPath, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
      };
      declaredPkgDeps = new Set([
        ...Object.keys(pkg.dependencies || {}),
        ...Object.keys(pkg.devDependencies || {}),
        ...Object.keys(pkg.peerDependencies || {}),
        ...Object.keys(pkg.optionalDependencies || {}),
      ]);
    }
  } catch {
    declaredPkgDeps = null;
  }

  const NODE_BUILTINS = new Set([
    'fs', 'path', 'http', 'https', 'crypto', 'os', 'url', 'util', 'events',
    'stream', 'buffer', 'child_process', 'net', 'tls', 'dns', 'zlib', 'assert',
    'readline', 'querystring', 'perf_hooks', 'worker_threads', 'tty', 'vm',
  ]);

  const getDirEntries = (absDir: string): Set<string> => {
    const cached = dirEntriesCache.get(absDir);
    if (cached) return cached;
    try {
      const entries = new Set(fs.readdirSync(absDir));
      dirEntriesCache.set(absDir, entries);
      return entries;
    } catch {
      return new Set<string>();
    }
  };

  const hasExactCasing = (relPath: string): { exact: boolean; actualPath?: string } => {
    const parts = relPath.split('/').filter(Boolean);
    let currentAbs = projectPath;
    const actualParts: string[] = [];
    for (const part of parts) {
      const entries = getDirEntries(currentAbs);
      if (entries.has(part)) {
        actualParts.push(part);
        currentAbs = path.join(currentAbs, part);
        continue;
      }
      const lower = part.toLowerCase();
      const ciMatch = Array.from(entries).find((e) => e.toLowerCase() === lower);
      if (ciMatch) {
        actualParts.push(ciMatch);
        return { exact: false, actualPath: [...actualParts, ...parts.slice(actualParts.length)].join('/') };
      }
      return { exact: false };
    }
    return { exact: true, actualPath: actualParts.join('/') };
  };

  const resolveRelativeTarget = (
    fromRel: string,
    spec: string
  ): { resolved: string | null; casingMismatch?: string } => {
    const baseDir = path.posix.dirname(fromRel.replace(/\\/g, '/'));
    const joined = path.posix.normalize(
      baseDir === '.' ? spec : `${baseDir}/${spec}`
    );
    const candidates = path.posix.extname(joined)
      ? [joined]
      : [
          joined,
          `${joined}.ts`,
          `${joined}.tsx`,
          `${joined}.js`,
          `${joined}.jsx`,
          `${joined}.mjs`,
          `${joined}/index.ts`,
          `${joined}/index.tsx`,
          `${joined}/index.js`,
          `${joined}/index.jsx`,
        ];
    for (const c of candidates) {
      const abs = path.join(projectPath, c);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        const casing = hasExactCasing(c);
        if (!casing.exact && casing.actualPath) {
          return { resolved: casing.actualPath, casingMismatch: casing.actualPath };
        }
        return { resolved: c };
      }
    }
    return { resolved: null };
  };

  const getExportsFor = (relTarget: string): Set<string> => {
    const cached = exportCache.get(relTarget);
    if (cached) return cached;
    try {
      const content = fs.readFileSync(path.join(projectPath, relTarget), 'utf-8');
      const set = new Set(extractExportedSymbols(content));
      exportCache.set(relTarget, set);
      return set;
    } catch {
      return new Set<string>();
    }
  };

  const namedImportRe =
    /import\s+(?:type\s+)?(?:\{([^}]+)\}|([A-Za-z_$][\w$]*))\s+from\s+["']([^"']+)["']/g;

  for (const rel of filePaths) {
    if (!/\.(ts|tsx|js|jsx|mjs)$/i.test(rel)) continue;
    let content = '';
    try {
      content = fs.readFileSync(path.join(projectPath, rel), 'utf-8');
    } catch {
      continue;
    }
    for (const m of content.matchAll(namedImportRe)) {
      const namedGroup = m[1] || '';
      const defaultName = m[2] || '';
      const spec = m[3];
      if (!spec || /\.(css|scss|json|svg|png|jpg|jpeg|webp|gif|woff2?)$/i.test(spec)) continue;

      if (!spec.startsWith('./') && !spec.startsWith('../')) {
        // Bare npm package specifier check
        if (declaredPkgDeps && !spec.startsWith('node:') && !spec.startsWith('@/')) {
          const pkgName = spec.startsWith('@')
            ? spec.split('/').slice(0, 2).join('/')
            : spec.split('/')[0];
          if (pkgName && !NODE_BUILTINS.has(pkgName) && !declaredPkgDeps.has(pkgName)) {
            missingDependencies.push({ fromFile: rel, packageName: pkgName });
            issues.push({
              fromFile: rel,
              importSpecifier: spec,
              reason: `Dependencia externa "${pkgName}" importada en ${rel} no está declarada en package.json.`,
            });
          }
        }
        continue;
      }

      checkedLinks += 1;
      const { resolved: targetRel, casingMismatch } = resolveRelativeTarget(rel, spec);
      if (!targetRel) {
        issues.push({
          fromFile: rel,
          importSpecifier: spec,
          reason: `Módulo destino no encontrado: "${spec}"`,
        });
        continue;
      }
      if (casingMismatch) {
        issues.push({
          fromFile: rel,
          importSpecifier: spec,
          reason: `Mayúsculas/minúsculas no coinciden para "${spec}" (archivo real: "${casingMismatch}").`,
        });
      }
      const targetExports = getExportsFor(targetRel);
      if (defaultName && !targetExports.has('default')) {
        issues.push({
          fromFile: rel,
          importSpecifier: spec,
          reason: `Importación por defecto "${defaultName}" no exportada (falta "export default") en ${targetRel}.`,
        });
      }
      if (namedGroup) {
        for (const rawSym of namedGroup.split(',')) {
          const sym = rawSym
            .trim()
            .replace(/^type\s+/, '')
            .split(/\s+as\s+/i)[0]
            ?.trim();
          if (!sym) continue;
          if (!targetExports.has(sym)) {
            issues.push({
              fromFile: rel,
              importSpecifier: `${spec} -> ${sym}`,
              reason: `Símbolo "${sym}" importado en ${rel} no está exportado por ${targetRel}.`,
            });
          }
        }
      }
    }
  }

  return { ok: issues.length === 0, checkedLinks, issues, missingDependencies };
}

export class IncrementalBuildTracker {
  createManifest(params: {
    runId: string;
    projectPath: string;
    modules: Array<{
      path: string;
      responsibility: string;
      dependsOnModules?: string[];
      expectedExports?: string[];
    }>;
  }): ProjectBuildManifest {
    const now = new Date().toISOString();
    const modules: BuildModuleSpec[] = params.modules.map((m, idx) => ({
      id: `mod-${idx + 1}-${crypto.createHash('sha1').update(m.path).digest('hex').slice(0, 6)}`,
      path: m.path.replace(/^\.\//, ''),
      responsibility: m.responsibility,
      dependsOnModules: m.dependsOnModules || [],
      expectedExports: m.expectedExports || [],
      status: 'pending',
      lineCount: 0,
      continuationCount: 0,
      issues: [],
      updatedAt: now,
    }));

    return {
      id: `manifest-${crypto.randomUUID().slice(0, 10)}`,
      runId: params.runId,
      projectPath: params.projectPath,
      projectName: path.basename(params.projectPath || 'workspace'),
      createdAt: now,
      updatedAt: now,
      modules,
      totalLines: 0,
      verifiedCount: 0,
      incompleteCount: 0,
      failedCount: 0,
      status: 'in_progress',
    };
  }

  recordModuleResult(
    manifest: ProjectBuildManifest,
    modulePath: string,
    content: string
  ): { manifest: ProjectBuildManifest; report: FileCompletenessReport } {
    const cleanPath = modulePath.replace(/^\.\//, '');
    let mod = manifest.modules.find((m) => m.path === cleanPath);
    if (!mod) {
      mod = {
        id: `mod-${manifest.modules.length + 1}-${crypto.createHash('sha1').update(cleanPath).digest('hex').slice(0, 6)}`,
        path: cleanPath,
        responsibility: 'Módulo generado incrementalmente',
        dependsOnModules: [],
        expectedExports: [],
        status: 'pending',
        lineCount: 0,
        continuationCount: 0,
        issues: [],
        updatedAt: new Date().toISOString(),
      };
      manifest.modules.push(mod);
    }

    const report = inspectFileCompleteness(cleanPath, content, mod.expectedExports);
    mod.lineCount = report.lineCount;
    mod.checksum = crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
    mod.issues = report.issues;
    mod.status = report.complete ? 'verified' : report.truncated ? 'incomplete' : 'failed';
    if (!report.complete) mod.continuationCount += 1;
    mod.updatedAt = new Date().toISOString();

    manifest.totalLines = manifest.modules.reduce((acc, m) => acc + m.lineCount, 0);
    manifest.verifiedCount = manifest.modules.filter((m) => m.status === 'verified').length;
    manifest.incompleteCount = manifest.modules.filter((m) => m.status === 'incomplete').length;
    manifest.failedCount = manifest.modules.filter((m) => m.status === 'failed').length;
    manifest.updatedAt = new Date().toISOString();
    manifest.status =
      manifest.modules.length > 0 &&
      manifest.modules.every((m) => m.status === 'verified')
        ? 'completed'
        : 'incomplete';

    return { manifest, report };
  }
}
