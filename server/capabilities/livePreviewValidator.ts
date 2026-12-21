import fs from 'node:fs';
import path from 'node:path';
import type { LiveStudioProjectType, WorkspaceFileEntry } from '../types.ts';
import type { WorkspaceManager } from '../workspace.ts';
import {
  inspectFileCompleteness,
  verifyCrossModuleCompatibility,
} from '../engineering/incrementalBuilder.ts';
import { inspectProjectDependencies } from './dependencyInspector.ts';
import { validateThreeJsProjectStatic } from './toolRegistry.ts';

export type PreviewDiagnosticCategory =
  | 'json_invalid'
  | 'missing_dependency'
  | 'compile_error'
  | 'module_resolution_error'
  | 'runtime_error'
  | 'missing_container'
  | 'mount_error'
  | 'dependency_conflict'
  | 'backend_start_error'
  | 'backend_connection_error'
  | 'firebase_config_error'
  | 'firebase_auth_error'
  | 'firestore_connection_error'
  | 'google_api_load_error'
  | 'network_error'
  | 'csp_error'
  | 'sandbox_error';

export type PreviewDiagnosticSeverity = 'info' | 'warning' | 'error' | 'critical';

export interface UnifiedPreviewDiagnostic {
  category: PreviewDiagnosticCategory;
  component: string;
  message: string;
  probableCause: string;
  evidence: string;
  severity: PreviewDiagnosticSeverity;
  suggestion: string;
  status: 'open' | 'external-blocked' | 'resolved';
}

export function classifyPreviewError(message: string): PreviewDiagnosticCategory {
  const m = String(message || '').toLowerCase();
  if (/apis\.google\.com\/js\/api\.js|gapi|__iframefcb/.test(m)) {
    return 'google_api_load_error';
  }
  if (/violates (?:the following )?content security policy|content-security-policy|csp\b/.test(m)) {
    return 'csp_error';
  }
  if (
    /from origin ['"]null['"] has been blocked|blocked a frame with origin ['"]null['"]|framing '.*' violates|sandbox.*blocked|opaque origin/.test(
      m
    )
  ) {
    return 'sandbox_error';
  }
  if (
    /webchannelconnection|rpc 'listen'|could not reach cloud firestore backend|didn't respond within 10 seconds|the client is offline|operating in offline mode|please check your firebase configuration/.test(
      m
    )
  ) {
    return 'firestore_connection_error';
  }
  if (
    /auth\/popup-blocked|auth\/popup-closed-by-user|auth\/unauthorized-domain|auth\/operation-not-allowed|auth\/network-request-failed/.test(
      m
    )
  ) {
    return 'firebase_auth_error';
  }
  if (
    /auth\/invalid-api-key|missing apikey|firebase.*config.*inv[áa]lid|projectid.*faltante|firebase-applet-config/.test(
      m
    )
  ) {
    return 'firebase_config_error';
  }
  if (/backend.*start|backend exited|error iniciando backend|el backend termin[óo] con c[óo]digo|eaddrinuse/.test(m)) {
    return 'backend_start_error';
  }
  if (
    /econnrefused|backend detenido|no se pudo obtener desaf[íi]o de sesi[óo]n|\/api\/.*(?:404|502|503)/.test(
      m
    )
  ) {
    return 'backend_connection_error';
  }
  if (/error compilando|build failed|transpil/.test(m)) {
    return 'compile_error';
  }
  if (/package\.json|json\.parse|json inv[áa]lido|expecting property name|(?:in json|unexpected token.*json)/.test(m)) {
    return 'json_invalid';
  }
  if (/multiple instances of three\.js|conflicto de dependencias|versi[óo]n.*three/.test(m)) {
    return 'dependency_conflict';
  }
  if (
    /appendchild.*null|cannot read propert.*appendchild|can't access property "appendchild"|contenedor.*no existe|root container missing|target container is not a dom element/.test(
      m
    )
  ) {
    return 'missing_container';
  }
  if (/createroot|hydrat|error de montaje|mount/.test(m)) {
    return 'mount_error';
  }
  if (/could not resolve|failed to resolve module|cannot find module|module not found|bare specifier|especificador b[áa]sico/.test(m)) {
    return 'module_resolution_error';
  }
  if (/no est[áa] instalada|missing depend|dependencia.*ausente|paquete\(s\) no instalados/.test(m)) {
    return 'missing_dependency';
  }
  if (/failed to fetch|networkerror|err_connection|err_name_not_resolved|err_timed_out|err_aborted/.test(m)) {
    return 'network_error';
  }
  if (/syntaxerror|expected |unexpected |build failed|transpil/.test(m)) {
    return 'compile_error';
  }
  return 'runtime_error';
}

export function buildUnifiedPreviewDiagnostic(
  message: string,
  options: { component?: string; evidence?: string; category?: PreviewDiagnosticCategory } = {}
): UnifiedPreviewDiagnostic {
  const category = options.category || classifyPreviewError(message);
  const component = options.component || 'live-preview';
  const evidence = options.evidence || message.slice(0, 240);

  const meta: Record<
    PreviewDiagnosticCategory,
    { probableCause: string; severity: PreviewDiagnosticSeverity; suggestion: string; status: UnifiedPreviewDiagnostic['status'] }
  > = {
    google_api_load_error: {
      probableCause: 'El script dinámico de Google APIs (apis.google.com/js/api.js) fue bloqueado por CSP, iframe sandbox o conectividad externa.',
      severity: 'warning',
      suggestion: 'Permitir https://apis.google.com en script-src y https://*.firebaseapp.com / https://accounts.google.com en frame-src del Live Preview.',
      status: 'external-blocked',
    },
    firestore_connection_error: {
      probableCause: 'Fallo de transporte o timeout WebChannel hacia firestore.googleapis.com (NO implica credenciales inválidas automáticamente).',
      severity: 'warning',
      suggestion: 'Comprobar CSP connect-src, red/firewall para streaming HTTPS hacia firestore.googleapis.com y origen del iframe. Nota: testConnection() imprime "Please check your Firebase configuration." incluso ante timeouts.',
      status: 'external-blocked',
    },
    firebase_config_error: {
      probableCause: 'Configuración de Firebase incompleta o inválida en el proyecto.',
      severity: 'error',
      suggestion: 'Verificar que firebase-applet-config.json incluya projectId, apiKey, appId y firestoreDatabaseId.',
      status: 'open',
    },
    firebase_auth_error: {
      probableCause: 'Restricción de dominio autorizado, popup bloqueado o red en Firebase Authentication.',
      severity: 'warning',
      suggestion: 'En iframe sandbox los popups de Google pueden requerir abrir la vista previa en dominio autorizado o fuera del sandbox.',
      status: 'external-blocked',
    },
    csp_error: {
      probableCause: 'La política Content-Security-Policy del preview bloqueó un recurso o conexión.',
      severity: 'error',
      suggestion: 'Revisar la directiva CSP reportada y añadir únicamente el origen legítimo requerido.',
      status: 'open',
    },
    sandbox_error: {
      probableCause: 'Restricción de origen opaco (null) o CORS del iframe sandbox.',
      severity: 'warning',
      suggestion: 'Enrutar peticiones /api/ a través del proxy del Live Preview (/live-preview/p/<token>/__api/).',
      status: 'open',
    },
    backend_start_error: {
      probableCause: 'El proceso backend aislado falló al iniciar o salió con error.',
      severity: 'critical',
      suggestion: 'Revisar los logs del backend aislado en Live Studio y verificar dependencias/puerto.',
      status: 'open',
    },
    backend_connection_error: {
      probableCause: 'El frontend intentó comunicarse con un backend /api/ que no está iniciado o no responde en el entorno Preview.',
      severity: 'warning',
      suggestion: 'Iniciar el backend aislado del proyecto desde la barra de Live Preview (no confundir con errores de Firebase).',
      status: 'open',
    },
    json_invalid: {
      probableCause: 'Archivo JSON corrupto o mal formado (p. ej. package.json).',
      severity: 'critical',
      suggestion: 'Validar y corregir la sintaxis JSON del archivo afectado.',
      status: 'open',
    },
    missing_dependency: {
      probableCause: 'Paquete npm importado pero ausente en package.json o node_modules.',
      severity: 'error',
      suggestion: 'Declarar o instalar la dependencia faltante en el proyecto.',
      status: 'open',
    },
    compile_error: {
      probableCause: 'Error de sintaxis o transpilación al compilar el módulo.',
      severity: 'critical',
      suggestion: 'Corregir el error de sintaxis reportado por esbuild/TypeScript.',
      status: 'open',
    },
    module_resolution_error: {
      probableCause: 'Un especificador de módulo (bare o relativo) no pudo resolverse.',
      severity: 'critical',
      suggestion: 'Verificar imports, alias de Vite/tsconfig y compatibilidad de dependencias npm.',
      status: 'open',
    },
    dependency_conflict: {
      probableCause: 'Conflicto de múltiples versiones o instancias de una dependencia singleton (p. ej. Three.js).',
      severity: 'error',
      suggestion: 'Unificar versiones y deduplicar mediante importmap o bundler.',
      status: 'open',
    },
    missing_container: {
      probableCause: 'El contenedor DOM esperado por la app o renderer WebGL no existe o es null.',
      severity: 'critical',
      suggestion: 'Verificar que el id consultado en JS coincida con el HTML.',
      status: 'open',
    },
    mount_error: {
      probableCause: 'Fallo durante createRoot/hidratación o montaje del árbol React.',
      severity: 'critical',
      suggestion: 'Revisar el nodo raíz y las excepciones lanzadas en el primer render.',
      status: 'open',
    },
    network_error: {
      probableCause: 'Error de red, CORS o solicitud abortada.',
      severity: 'warning',
      suggestion: 'Verificar conectividad de red y que la URL solicitada esté disponible.',
      status: 'external-blocked',
    },
    runtime_error: {
      probableCause: 'Excepción en tiempo de ejecución en el frontend.',
      severity: 'error',
      suggestion: 'Inspeccionar el stack trace y el archivo señalado en consola.',
      status: 'open',
    },
  };

  return {
    category,
    component,
    message,
    evidence,
    ...meta[category],
  };
}

const THREE_CDN_CORE_RE =
  /https?:\/\/(?:unpkg\.com|cdn\.jsdelivr\.net\/npm|esm\.sh|cdnjs\.cloudflare\.com\/ajax\/libs)\/three(?:@([^/"'\s?#]+)|\/([^/"'\s?#]+))?\/(?:build\/)?three(?:\.module)?(?:\.min)?\.js(?:\?[^"'\s]*)?/gi;

const THREE_CDN_ADDON_RE =
  /https?:\/\/(?:unpkg\.com|cdn\.jsdelivr\.net\/npm|esm\.sh)\/three(?:@([^/"'\s?#]+))?\/examples\/jsm\/([^"'\s?#]+)(?:\?[^"'\s]*)?/gi;

const THREE_CDN_ROOT_RE =
  /https?:\/\/esm\.sh\/three(?:@([^/"'\s?#]+))?(?:\?[^"'\s]*)?(?=["'])/gi;

export function normalizeThreeCdnImports(code: string): {
  code: string;
  detectedVersions: string[];
  rewrittenCount: number;
} {
  const versions = new Set<string>();
  let rewrittenCount = 0;
  let out = String(code || '');

  const recordVersion = (raw: string | undefined) => {
    const v = (raw || '').trim().replace(/^[\^~>=<\s]+/, '');
    if (!v || v === 'build' || v.includes('${') || !/^\d/.test(v)) return;
    versions.add(v);
  };

  out = out.replace(THREE_CDN_CORE_RE, (_m, atVer?: string, slashVer?: string) => {
    recordVersion(atVer || slashVer);
    rewrittenCount += 1;
    return 'three';
  });
  out = out.replace(THREE_CDN_ADDON_RE, (_m, atVer: string | undefined, addonPath: string) => {
    recordVersion(atVer);
    rewrittenCount += 1;
    return `three/addons/${addonPath}`;
  });
  out = out.replace(THREE_CDN_ROOT_RE, (_m, atVer?: string) => {
    recordVersion(atVer);
    rewrittenCount += 1;
    return 'three';
  });

  return {
    code: out,
    detectedVersions: Array.from(versions),
    rewrittenCount,
  };
}

export interface ProjectRuntimeDetection {
  projectType: LiveStudioProjectType;
  hasIndexHtml: boolean;
  hasDistIndex: boolean;
  previewEntry: string;
  htmlEntries: string[];
}

export type PreviewModuleResolutionMode =
  | 'project'
  | 'shared-compatible'
  | 'cdn-importmap';

export interface CompatibleModuleRootResult {
  moduleRoot: string | null;
  mode: PreviewModuleResolutionMode;
  resolvedVersions: Record<string, string>;
  incompatiblePackages: Array<{
    name: string;
    requiredRange: string;
    installedVersion?: string;
    reason: string;
  }>;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
}

function parseSemver(raw: string): ParsedSemver | null {
  const clean = String(raw || '')
    .trim()
    .replace(/^v/i, '')
    .split('-')[0]
    .split('+')[0];
  const m = clean.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: m[2] !== undefined ? Number(m[2]) : 0,
    patch: m[3] !== undefined ? Number(m[3]) : 0,
  };
}

function cmpSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

export function satisfiesSemverRange(installedRaw: string, rangeRaw: string): boolean {
  const installed = parseSemver(installedRaw);
  if (!installed) return false;
  const range = String(rangeRaw || '').trim();
  if (!range || range === 'latest' || range === 'workspace:*') return false;
  if (range === '*') return true;

  const orBranches = range.split('||').map((s) => s.trim()).filter(Boolean);
  for (const branch of orBranches) {
    const tokens = branch.split(/\s+/).filter(Boolean);
    let allOk = tokens.length > 0;
    for (const token of tokens) {
      if (token.startsWith('^')) {
        const base = parseSemver(token.slice(1));
        if (!base) {
          allOk = false;
          break;
        }
        const upper: ParsedSemver =
          base.major > 0
            ? { major: base.major + 1, minor: 0, patch: 0 }
            : base.minor > 0
              ? { major: 0, minor: base.minor + 1, patch: 0 }
              : { major: 0, minor: 0, patch: base.patch + 1 };
        if (cmpSemver(installed, base) < 0 || cmpSemver(installed, upper) >= 0) {
          allOk = false;
          break;
        }
      } else if (token.startsWith('~')) {
        const base = parseSemver(token.slice(1));
        if (!base) {
          allOk = false;
          break;
        }
        const upper: ParsedSemver = { major: base.major, minor: base.minor + 1, patch: 0 };
        if (cmpSemver(installed, base) < 0 || cmpSemver(installed, upper) >= 0) {
          allOk = false;
          break;
        }
      } else if (token.startsWith('>=')) {
        const base = parseSemver(token.slice(2));
        if (!base || cmpSemver(installed, base) < 0) {
          allOk = false;
          break;
        }
      } else if (token.startsWith('<=')) {
        const base = parseSemver(token.slice(2));
        if (!base || cmpSemver(installed, base) > 0) {
          allOk = false;
          break;
        }
      } else if (token.startsWith('>')) {
        const base = parseSemver(token.slice(1));
        if (!base || cmpSemver(installed, base) <= 0) {
          allOk = false;
          break;
        }
      } else if (token.startsWith('<')) {
        const base = parseSemver(token.slice(1));
        if (!base || cmpSemver(installed, base) >= 0) {
          allOk = false;
          break;
        }
      } else if (token.startsWith('=')) {
        const base = parseSemver(token.slice(1));
        if (!base || cmpSemver(installed, base) !== 0) {
          allOk = false;
          break;
        }
      } else {
        const base = parseSemver(token);
        if (!base || cmpSemver(installed, base) !== 0) {
          allOk = false;
          break;
        }
      }
    }
    if (allOk) return true;
  }
  return false;
}

export function extractBarePackageRoot(specifier: string): string {
  const clean = String(specifier || '').trim();
  if (
    !clean ||
    clean.startsWith('.') ||
    clean.startsWith('/') ||
    clean.startsWith('#') ||
    /^(?:https?:|data:|blob:|node:|virtual:)/i.test(clean)
  ) {
    return '';
  }
  if (clean.startsWith('@')) {
    const parts = clean.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : clean;
  }
  return clean.split('/')[0] || '';
}

function readInstalledPackageVersion(moduleRoot: string, pkgName: string): string | null {
  try {
    const pkgJsonPath = path.join(moduleRoot, 'node_modules', pkgName, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf-8')) as { version?: string };
    return typeof parsed.version === 'string' ? parsed.version : null;
  } catch {
    return null;
  }
}

export function findRemainingBareSpecifiers(code: string): string[] {
  const found = new Set<string>();
  const text = String(code || '');
  // Match ES static/dynamic imports and exports across single, multi-line, or minified boundaries
  const importRe =
    /(?:^|[;\n})\]]|\*\/)\s*(?:import|export)\s*(?:[^"'`;]*?\s+from\s+)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/gm;
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(text)) !== null) {
    const spec = (m[1] || m[2] || '').trim();
    if (
      !spec ||
      spec.startsWith('.') ||
      spec.startsWith('/') ||
      /^(?:https?:|data:|blob:|node:)/i.test(spec)
    ) {
      continue;
    }
    found.add(spec);
  }
  return Array.from(found);
}

interface PathAliasRule {
  find: string;
  isPrefix: boolean;
  replacementDir: string;
}

function stripJsonComments(raw: string): string {
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/,\s*([}\]])/g, '$1');
}

export function loadProjectPathAliases(projectRoot: string): PathAliasRule[] {
  const rules: PathAliasRule[] = [];
  const resolvedRoot = path.resolve(projectRoot);
  const addRule = (find: string, targetPath: string) => {
    const absTarget = path.resolve(resolvedRoot, targetPath);
    if (absTarget !== resolvedRoot && !absTarget.startsWith(`${resolvedRoot}${path.sep}`)) {
      return;
    }
    const cleanFind = find.trim();
    if (!cleanFind) return;
    if (cleanFind.endsWith('/*')) {
      rules.push({
        find: cleanFind.slice(0, -1),
        isPrefix: true,
        replacementDir: absTarget,
      });
    } else if (cleanFind.endsWith('/')) {
      rules.push({
        find: cleanFind,
        isPrefix: true,
        replacementDir: absTarget,
      });
    } else {
      rules.push({
        find: cleanFind,
        isPrefix: false,
        replacementDir: absTarget,
      });
    }
  };

  // 1. Parse tsconfig.json compilerOptions.paths + baseUrl (safe static JSON parse)
  const tsconfigPath = path.join(projectRoot, 'tsconfig.json');
  if (fs.existsSync(tsconfigPath)) {
    try {
      const raw = fs.readFileSync(tsconfigPath, 'utf-8');
      const parsed = JSON.parse(stripJsonComments(raw)) as {
        compilerOptions?: {
          baseUrl?: string;
          paths?: Record<string, string[]>;
        };
      };
      const baseUrl = parsed.compilerOptions?.baseUrl || '.';
      const pathsMap = parsed.compilerOptions?.paths || {};
      for (const [aliasKey, targets] of Object.entries(pathsMap)) {
        const firstTarget = Array.isArray(targets) ? targets[0] : undefined;
        if (!firstTarget) continue;
        const cleanTarget = firstTarget.replace(/\/\*$/, '');
        addRule(aliasKey, path.join(baseUrl, cleanTarget));
      }
    } catch {
      // ignore malformed tsconfig.json
    }
  }

  // 2. Statically parse vite.config.{ts,js,mjs,cjs} resolve.alias entries (never execute uploaded code)
  for (const cfgName of ['vite.config.ts', 'vite.config.mts', 'vite.config.js', 'vite.config.mjs', 'vite.config.cjs']) {
    const cfgPath = path.join(projectRoot, cfgName);
    if (!fs.existsSync(cfgPath)) continue;
    try {
      const raw = fs.readFileSync(cfgPath, 'utf-8');
      const aliasBlockMatch = raw.match(/alias\s*:\s*\{([\s\S]*?)\}/);
      if (aliasBlockMatch) {
        const body = aliasBlockMatch[1];
        const entryRe =
          /["']([^"']+)["']\s*:\s*(?:path\.resolve\s*\(\s*__dirname\s*,\s*["']([^"']+)["']\s*\)|fileURLToPath\s*\(\s*new\s+URL\s*\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)\s*\)|["']([^"']+)["'])/g;
        let m: RegExpExecArray | null;
        while ((m = entryRe.exec(body)) !== null) {
          const key = m[1];
          const target = m[2] || m[3] || m[4];
          if (key && target && !target.startsWith('http')) {
            const cleanKey = key.endsWith('/') ? key : `${key}/`;
            addRule(cleanKey, target);
            addRule(key, target);
          }
        }
      }
    } catch {
      // ignore unreadable config
    }
    break;
  }

  return rules;
}

const LOCAL_RESOLVE_EXTS = ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.cjs', '.json', '.css'];

function resolveLocalFileWithExtensions(basePath: string): string | null {
  try {
    if (fs.existsSync(basePath) && fs.statSync(basePath).isFile()) return basePath;
    for (const ext of LOCAL_RESOLVE_EXTS) {
      const candidate = `${basePath}${ext}`;
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
    if (fs.existsSync(basePath) && fs.statSync(basePath).isDirectory()) {
      for (const ext of LOCAL_RESOLVE_EXTS) {
        const idx = path.join(basePath, `index${ext}`);
        if (fs.existsSync(idx) && fs.statSync(idx).isFile()) return idx;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function collectProjectBrowserPackages(
  entryAbsPath: string,
  projectRoot: string
): { packages: string[]; usesTailwind: boolean } {
  const packages = new Set<string>();
  let usesTailwind = false;
  const aliases = loadProjectPathAliases(projectRoot);
  const visited = new Set<string>();
  const queue: string[] = [path.resolve(entryAbsPath)];
  const resolvedRoot = path.resolve(projectRoot);

  const importRe =
    /(?:^|[;\n}])\s*(?:import|export)\s*(?:[^"'`;]*?\s+from\s+)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/gm;

  while (queue.length > 0 && visited.size < 400) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    if (!fs.existsSync(current)) continue;

    let text = '';
    try {
      text = fs.readFileSync(current, 'utf-8');
    } catch {
      continue;
    }

    if (/\.css$/i.test(current)) {
      if (/@(?:import\s+["']tailwindcss["']|tailwind\s+(?:base|components|utilities))/i.test(text)) {
        usesTailwind = true;
        packages.add('tailwindcss');
      }
      continue;
    }

    // Automatic JSX runtime emits implicit `react/jsx-runtime` imports even without explicit `import React`
    if (/\.(?:tsx|jsx)$/i.test(current) && /<[A-Za-z][A-Za-z0-9._-]*[\s/>]|<>/.test(text)) {
      packages.add('react');
    }

    const dir = path.dirname(current);
    importRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = importRe.exec(text)) !== null) {
      const spec = (m[1] || m[2] || '').trim();
      if (!spec) continue;
      if (spec.startsWith('.')) {
        const target = resolveLocalFileWithExtensions(path.resolve(dir, spec));
        if (target && target.startsWith(`${resolvedRoot}${path.sep}`)) {
          queue.push(target);
        }
        continue;
      }
      if (spec.startsWith('/')) continue;

      let matchedAlias = false;
      for (const rule of aliases) {
        if (rule.isPrefix && spec.startsWith(rule.find)) {
          const rest = spec.slice(rule.find.length);
          const target = resolveLocalFileWithExtensions(path.join(rule.replacementDir, rest));
          if (target) queue.push(target);
          matchedAlias = true;
          break;
        }
        if (!rule.isPrefix && spec === rule.find) {
          const target = resolveLocalFileWithExtensions(rule.replacementDir);
          if (target) queue.push(target);
          matchedAlias = true;
          break;
        }
      }
      if (matchedAlias) continue;

      const rootPkg = extractBarePackageRoot(spec);
      if (rootPkg) {
        packages.add(rootPkg);
      }
    }
  }

  return { packages: Array.from(packages), usesTailwind };
}

export function resolveCompatibleModuleRoot(
  projectRoot: string,
  entryAbsPath?: string
): CompatibleModuleRootResult {
  const projectNm = path.join(projectRoot, 'node_modules');
  const pkgJsonPath = path.join(projectRoot, 'package.json');
  let declaredDeps: Record<string, string> = {};
  if (fs.existsSync(pkgJsonPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf-8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      declaredDeps = { ...(parsed.devDependencies || {}), ...(parsed.dependencies || {}) };
    } catch {
      declaredDeps = {};
    }
  }

  const requiredPackages = entryAbsPath
    ? collectProjectBrowserPackages(entryAbsPath, projectRoot).packages
    : Object.keys(declaredDeps);

  // Priority 1: project's own isolated node_modules — ONLY if all required browser packages are actually installed
  if (fs.existsSync(projectNm) && fs.statSync(projectNm).isDirectory()) {
    const resolvedVersions: Record<string, string> = {};
    const missingInProjectNm: string[] = [];
    for (const pkg of requiredPackages) {
      const ver = readInstalledPackageVersion(projectRoot, pkg);
      if (ver) {
        resolvedVersions[pkg] = ver;
      } else if (pkg !== 'tailwindcss') {
        missingInProjectNm.push(pkg);
      }
    }
    if (missingInProjectNm.length === 0) {
      return {
        moduleRoot: projectRoot,
        mode: 'project',
        resolvedVersions,
        incompatiblePackages: [],
      };
    }
    // Partial/incomplete node_modules: fall through to compatibility check / importmap fallback
  }

  // Priority 2: host engine node_modules ONLY when every required browser package exists AND satisfies semver range strictly
  const hostRoot = path.resolve(process.cwd());
  const hostNm = path.join(hostRoot, 'node_modules');
  if (
    requiredPackages.length > 0 &&
    fs.existsSync(hostNm) &&
    path.resolve(projectRoot) !== hostRoot
  ) {
    const resolvedVersions: Record<string, string> = {};
    const incompatiblePackages: CompatibleModuleRootResult['incompatiblePackages'] = [];
    for (const pkg of requiredPackages) {
      const requiredRange = declaredDeps[pkg];
      const installedVersion = readInstalledPackageVersion(hostRoot, pkg);
      if (!requiredRange) {
        incompatiblePackages.push({
          name: pkg,
          requiredRange: '(no declarado en package.json)',
          installedVersion: installedVersion || undefined,
          reason: 'Paquete no declarado en package.json del proyecto.',
        });
        continue;
      }
      if (!installedVersion) {
        incompatiblePackages.push({
          name: pkg,
          requiredRange,
          reason: 'No está instalado en el entorno local.',
        });
        continue;
      }
      if (!satisfiesSemverRange(installedVersion, requiredRange)) {
        incompatiblePackages.push({
          name: pkg,
          requiredRange,
          installedVersion,
          reason: `Versión instalada ${installedVersion} incompatible con ${requiredRange}.`,
        });
        continue;
      }
      resolvedVersions[pkg] = installedVersion;
    }

    if (incompatiblePackages.length === 0) {
      return {
        moduleRoot: hostRoot,
        mode: 'shared-compatible',
        resolvedVersions,
        incompatiblePackages: [],
      };
    }

    return {
      moduleRoot: null,
      mode: 'cdn-importmap',
      resolvedVersions: {},
      incompatiblePackages,
    };
  }

  return {
    moduleRoot: null,
    mode: 'cdn-importmap',
    resolvedVersions: {},
    incompatiblePackages: [],
  };
}

export async function compileTailwindV4CssIfAvailable(
  cssText: string,
  cssAbsPath: string,
  projectRoot: string,
  moduleRoot: string | null
): Promise<{ compiled: boolean; css: string }> {
  if (!moduleRoot) return { compiled: false, css: cssText };
  const twPkgPath = path.join(moduleRoot, 'node_modules', 'tailwindcss', 'package.json');
  if (!fs.existsSync(twPkgPath)) return { compiled: false, css: cssText };

  try {
    const twPkg = JSON.parse(fs.readFileSync(twPkgPath, 'utf-8')) as { version?: string };
    const parsedTw = parseSemver(twPkg.version || '');
    if (!parsedTw || parsedTw.major < 4) return { compiled: false, css: cssText };

    const tw = await import('tailwindcss');
    if (typeof tw.compile !== 'function') return { compiled: false, css: cssText };

    const compiled = await tw.compile(cssText, {
      loadStylesheet: async (id: string, base: string) => {
        if (id === 'tailwindcss' || id.startsWith('tailwindcss/')) {
          const sub = id === 'tailwindcss' ? 'index.css' : id.slice('tailwindcss/'.length);
          const resolvedTw = path.join(moduleRoot, 'node_modules', 'tailwindcss', sub);
          return {
            path: resolvedTw,
            base: path.dirname(resolvedTw),
            content: fs.readFileSync(resolvedTw, 'utf-8'),
          };
        }
        const resolved = path.resolve(base || path.dirname(cssAbsPath), id);
        return {
          path: resolved,
          base: path.dirname(resolved),
          content: fs.readFileSync(resolved, 'utf-8'),
        };
      },
    });

    const tokens = new Set<string>();
    const scanDir = (dir: string, depth: number) => {
      if (depth > 6 || !fs.existsSync(dir)) return;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === 'node_modules' || ent.name === 'dist' || ent.name === '.git' || ent.name === '.aistudio') {
          continue;
        }
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          scanDir(full, depth + 1);
        } else if (/\.(?:tsx?|jsx?|html?)$/i.test(ent.name)) {
          try {
            const content = fs.readFileSync(full, 'utf-8');
            for (const m of content.matchAll(/[A-Za-z0-9_:\-/[\].%#()]+/g)) {
              if (m[0].length <= 96) tokens.add(m[0]);
            }
          } catch {
            // ignore unreadable
          }
        }
      }
    };
    scanDir(projectRoot, 0);
    const outCss = compiled.build(Array.from(tokens));
    return { compiled: outCss.length > 0, css: outCss };
  } catch {
    return { compiled: false, css: cssText };
  }
}

export function detectProjectRuntime(
  activeRoot: string,
  files: WorkspaceFileEntry[]
): ProjectRuntimeDetection {
  if (!activeRoot) {
    return {
      projectType: 'empty',
      hasIndexHtml: false,
      hasDistIndex: false,
      previewEntry: '',
      htmlEntries: [],
    };
  }
  const hasDistIndex = fs.existsSync(path.join(activeRoot, 'dist', 'index.html'));
  const hasRootIndex = fs.existsSync(path.join(activeRoot, 'index.html'));
  const hasPublicIndex = fs.existsSync(path.join(activeRoot, 'public', 'index.html'));

  const htmlEntries = files
    .map((f) => f.path)
    .filter((p) => /\.html?$/i.test(p))
    .sort((a, b) => {
      const aIdx = /(?:^|\/)index\.html?$/i.test(a) ? 0 : 1;
      const bIdx = /(?:^|\/)index\.html?$/i.test(b) ? 0 : 1;
      if (aIdx !== bIdx) return aIdx - bIdx;
      const aDepth = a.split('/').length;
      const bDepth = b.split('/').length;
      if (aDepth !== bDepth) return aDepth - bDepth;
      try {
        const aMtime = fs.statSync(path.join(activeRoot, a)).mtimeMs;
        const bMtime = fs.statSync(path.join(activeRoot, b)).mtimeMs;
        if (bMtime !== aMtime) return bMtime - aMtime;
      } catch {
        // ignore stat errors
      }
      return a.localeCompare(b);
    });

  let previewEntry = hasDistIndex
    ? 'dist/index.html'
    : hasRootIndex
      ? 'index.html'
      : hasPublicIndex
        ? 'public/index.html'
        : '';

  if (!previewEntry && htmlEntries.length > 0) {
    const indexCandidates = htmlEntries.filter((p) =>
      /(?:^|\/)index\.html?$/i.test(p)
    );
    const pool = indexCandidates.length > 0 ? indexCandidates : htmlEntries;
    let best = pool[0];
    let bestMtime = 0;
    for (const candidate of pool) {
      try {
        const mtime = fs.statSync(path.join(activeRoot, candidate)).mtimeMs;
        if (mtime > bestMtime) {
          bestMtime = mtime;
          best = candidate;
        }
      } catch {
        // ignore
      }
    }
    previewEntry = best;
  }

  const hasIndexHtml = Boolean(previewEntry);

  if (hasDistIndex) {
    return {
      projectType: 'web-dist',
      hasIndexHtml,
      hasDistIndex,
      previewEntry,
      htmlEntries,
    };
  }

  const hasPkgJson = files.some((f) => f.path === 'package.json');
  const hasTsOrJsx = files.some((f) => /\.(tsx|jsx|ts)$/i.test(f.path));
  if (hasRootIndex && (hasPkgJson || hasTsOrJsx)) {
    return {
      projectType: 'web-vite-ts',
      hasIndexHtml,
      hasDistIndex,
      previewEntry,
      htmlEntries,
    };
  }
  if (hasIndexHtml) {
    return {
      projectType: 'web-static',
      hasIndexHtml,
      hasDistIndex,
      previewEntry,
      htmlEntries,
    };
  }
  if (files.some((f) => f.path.endsWith('.py'))) {
    return {
      projectType: 'python',
      hasIndexHtml: false,
      hasDistIndex: false,
      previewEntry: '',
      htmlEntries: [],
    };
  }
  if (hasPkgJson || files.some((f) => /\.(ts|tsx|js|mjs|cjs)$/i.test(f.path))) {
    return {
      projectType: 'node',
      hasIndexHtml: false,
      hasDistIndex: false,
      previewEntry: '',
      htmlEntries: [],
    };
  }
  return {
    projectType: 'empty',
    hasIndexHtml: false,
    hasDistIndex: false,
    previewEntry: '',
    htmlEntries: [],
  };
}

export function resolveLocalPreviewFile(
  workspace: WorkspaceManager,
  activeRoot: string,
  rawUrl: string,
  htmlRelDir: string,
  encodedToken: string,
  isDistEntry: boolean
): { absPath: string; relPath: string } | null {
  const cleaned = String(rawUrl || '').trim().split('#')[0].split('?')[0].trim();
  if (
    !cleaned ||
    /^(?:https?:|data:|blob:|mailto:|tel:|javascript:)/i.test(cleaned) ||
    cleaned.startsWith('//')
  ) {
    return null;
  }

  const tokenPrefix = `/live-preview/p/${encodedToken}/`;
  let relCandidate = cleaned;
  let hadRootSlash = false;

  if (relCandidate.startsWith(tokenPrefix)) {
    relCandidate = relCandidate.slice(tokenPrefix.length);
    hadRootSlash = true;
  } else if (relCandidate.startsWith('/live-preview/p/')) {
    const rest = relCandidate.slice('/live-preview/p/'.length);
    const slashIdx = rest.indexOf('/');
    relCandidate = slashIdx >= 0 ? rest.slice(slashIdx + 1) : '';
    hadRootSlash = true;
  } else if (relCandidate.startsWith('/')) {
    relCandidate = relCandidate.replace(/^\/+/, '');
    hadRootSlash = true;
  }

  try {
    relCandidate = decodeURIComponent(relCandidate);
  } catch {
    // keep raw
  }

  const normalizedDir =
    htmlRelDir && htmlRelDir !== '.'
      ? htmlRelDir.split(path.sep).join('/').replace(/^\/+|\/+$/g, '')
      : '';

  const tryPaths: string[] = [];
  if (!hadRootSlash && normalizedDir) {
    tryPaths.push(path.posix.normalize(`${normalizedDir}/${relCandidate}`));
  }
  const normalizedRaw = path.posix.normalize(relCandidate).replace(/^\.\//, '');
  if (normalizedRaw && !tryPaths.includes(normalizedRaw)) {
    tryPaths.push(normalizedRaw);
  }
  if (hadRootSlash && normalizedDir && normalizedRaw) {
    const nestedCandidate = path.posix.normalize(`${normalizedDir}/${normalizedRaw}`);
    if (!tryPaths.includes(nestedCandidate)) {
      tryPaths.push(nestedCandidate);
    }
  }
  if (
    (isDistEntry || fs.existsSync(path.join(activeRoot, 'dist', 'index.html'))) &&
    normalizedRaw &&
    !normalizedRaw.startsWith('dist/')
  ) {
    tryPaths.push(`dist/${normalizedRaw}`);
  }
  if (normalizedDir && normalizedRaw && !normalizedRaw.startsWith('dist/')) {
    tryPaths.push(`${normalizedDir}/dist/${normalizedRaw}`);
  }
  if (normalizedRaw && !normalizedRaw.startsWith('public/')) {
    tryPaths.push(`public/${normalizedRaw}`);
  }
  if (normalizedDir && normalizedRaw && !normalizedRaw.startsWith('public/')) {
    tryPaths.push(`${normalizedDir}/public/${normalizedRaw}`);
  }
  if (normalizedRaw && !path.extname(normalizedRaw)) {
    tryPaths.push(
      `${normalizedRaw}.tsx`,
      `${normalizedRaw}.ts`,
      `${normalizedRaw}.jsx`,
      `${normalizedRaw}.js`,
      `${normalizedRaw}/index.tsx`,
      `${normalizedRaw}/index.ts`,
      `${normalizedRaw}/index.jsx`,
      `${normalizedRaw}/index.js`
    );
    if (normalizedDir) {
      tryPaths.push(
        `${normalizedDir}/${normalizedRaw}.tsx`,
        `${normalizedDir}/${normalizedRaw}.ts`,
        `${normalizedDir}/${normalizedRaw}.jsx`,
        `${normalizedDir}/${normalizedRaw}.js`,
        `${normalizedDir}/${normalizedRaw}/index.tsx`,
        `${normalizedDir}/${normalizedRaw}/index.ts`
      );
    }
  }

  if (
    !hadRootSlash &&
    !normalizedRaw.includes('/') &&
    /^(?:main|index|app)\.(?:js|ts|jsx|tsx)$/i.test(normalizedRaw)
  ) {
    const stem = normalizedRaw.replace(/\.[^.]+$/, '');
    const srcBases = normalizedDir ? [`${normalizedDir}/src`, 'src'] : ['src'];
    for (const baseDir of srcBases) {
      tryPaths.push(
        `${baseDir}/${stem}.tsx`,
        `${baseDir}/${stem}.ts`,
        `${baseDir}/${stem}.jsx`,
        `${baseDir}/${stem}.js`
      );
    }
  }

  for (const candidate of tryPaths) {
    if (!candidate || candidate.startsWith('..')) continue;
    try {
      const candidatePath = workspace.safePath(candidate, activeRoot, false);
      if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
        return { absPath: candidatePath, relPath: candidate };
      }
    } catch {
      continue;
    }
  }
  return null;
}

export function findImplicitPreviewScriptEntry(
  workspace: WorkspaceManager,
  activeRoot: string,
  htmlRelPath: string
): { absPath: string; relPath: string } | null {
  if (!activeRoot) return null;
  const normalizedHtml = String(htmlRelPath || '')
    .split(path.sep)
    .join('/')
    .replace(/^\/+/, '');
  const htmlDir = path.posix.dirname(normalizedHtml);
  const dirsToCheck: string[] = [];
  if (htmlDir && htmlDir !== '.' && htmlDir !== 'public' && htmlDir !== 'dist') {
    // Only look inside the subfolder itself — never bleed the root project's src/main.tsx
    // into an unrelated sub-project HTML file (e.g. suicidio-3d/index.html).
    dirsToCheck.push(htmlDir);
  } else {
    dirsToCheck.push('');
  }

  const entryCandidates = [
    'src/main.tsx',
    'src/main.ts',
    'src/main.jsx',
    'src/main.js',
    'src/index.tsx',
    'src/index.ts',
    'src/index.jsx',
    'src/index.js',
    'main.tsx',
    'main.ts',
    'main.jsx',
    'main.js',
    'app.js',
  ];

  for (const baseDir of dirsToCheck) {
    for (const rel of entryCandidates) {
      const candidate = baseDir ? `${baseDir}/${rel}` : rel;
      try {
        const candidatePath = workspace.safePath(candidate, activeRoot, false);
        if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
          return { absPath: candidatePath, relPath: candidate };
        }
      } catch {
        continue;
      }
    }
  }
  return null;
}

export interface BundlePreviewOptions {
  moduleRoot?: string | null;
  minify?: boolean;
  resolveMode?: PreviewModuleResolutionMode;
}

export async function bundlePreviewModuleWithEsbuild(
  entryAbsPath: string,
  projectRoot: string,
  externalBarePackages = false,
  options: BundlePreviewOptions = {}
): Promise<{
  code: string;
  usesTailwindDirectives: boolean;
  compiledTailwindCss: boolean;
  remainingBareSpecifiers: string[];
  resolveMode: PreviewModuleResolutionMode;
}> {
  const esbuild = await import('esbuild');
  const { extractExportedSymbols } = await import('../engineering/incrementalBuilder.ts');
  let usesTailwindDirectives = false;
  let compiledTailwindCss = false;

  const effectiveModuleRoot =
    externalBarePackages
      ? null
      : options.moduleRoot !== undefined
        ? options.moduleRoot
        : fs.existsSync(path.join(projectRoot, 'node_modules'))
          ? projectRoot
          : null;
  const resolveMode: PreviewModuleResolutionMode =
    options.resolveMode ||
    (effectiveModuleRoot
      ? path.resolve(effectiveModuleRoot) === path.resolve(projectRoot)
        ? 'project'
        : 'shared-compatible'
      : 'cdn-importmap');
  const effectiveExternalBare = externalBarePackages || !effectiveModuleRoot;
  const pathAliases = loadProjectPathAliases(projectRoot);
  const shimmedSources = new Map<string, string>();
  const tsxFallbackFiles = new Set<string>();

  const buildPlugins = (): import('esbuild').Plugin[] => {
    const plugins: import('esbuild').Plugin[] = [];

    // Resolve Vite/tsconfig path aliases strictly inside projectRoot (never externalize local aliases)
    if (pathAliases.length > 0) {
      plugins.push({
        name: 'minato-path-aliases',
        setup(build) {
          build.onResolve({ filter: /.*/ }, (args) => {
            if (args.pluginData?.aliasResolved) return undefined;
            for (const rule of pathAliases) {
              let candidateBase: string | null = null;
              if (rule.isPrefix && args.path.startsWith(rule.find)) {
                candidateBase = path.join(rule.replacementDir, args.path.slice(rule.find.length));
              } else if (!rule.isPrefix && args.path === rule.find) {
                candidateBase = rule.replacementDir;
              }
              if (candidateBase) {
                const resolved = resolveLocalFileWithExtensions(candidateBase);
                if (resolved) {
                  return { path: resolved, pluginData: { aliasResolved: true } };
                }
              }
            }
            return undefined;
          });
        },
      });
    }

    if (effectiveExternalBare) {
      plugins.push({
        name: 'minato-external-bare-packages',
        setup(build) {
          build.onResolve({ filter: /^[^./]/ }, (args) => {
            if (path.isAbsolute(args.path)) return undefined;
            if (/^https?:\/\//i.test(args.path)) {
              const norm = normalizeThreeCdnImports(args.path);
              if (norm.rewrittenCount > 0) {
                return { path: norm.code, external: true };
              }
            }
            return { path: args.path, external: true };
          });
        },
      });
    } else if (effectiveModuleRoot) {
      // Dedupe singleton packages (three, react, react-dom, firebase) to the single effectiveModuleRoot/node_modules copy
      plugins.push({
        name: 'minato-dedupe-singletons',
        setup(build) {
          const singletons = [
            'three',
            'react',
            'react-dom',
            'firebase',
            '@firebase/app',
            '@firebase/auth',
            '@firebase/firestore',
            '@firebase/storage',
            '@firebase/functions',
            '@firebase/analytics',
            '@firebase/util',
          ];
          build.onResolve(
            { filter: /^(?:three|react|react-dom|firebase|@firebase\/(?:app|auth|firestore|storage|functions|analytics|util))(?:\/.*)?$/ },
            (args) => {
              if (args.pluginData?.deduped) return undefined;
              const rootPkg = singletons.find(
                (s) => args.path === s || args.path.startsWith(`${s}/`)
              );
              if (!rootPkg) return undefined;
              const rootNmPkg = path.join(effectiveModuleRoot, 'node_modules', rootPkg);
              if (!fs.existsSync(rootNmPkg)) return undefined;
              return build.resolve(args.path, {
                resolveDir: effectiveModuleRoot,
                kind: args.kind,
                pluginData: { deduped: true },
              });
            }
          );
        },
      });
    }

    plugins.push({
      name: 'minato-inline-css',
      setup(build) {
        build.onLoad({ filter: /\.css$/ }, async (args) => {
          let css = fs.readFileSync(args.path, 'utf-8');
          if (/@(?:import\s+["']tailwindcss["']|tailwind\s+(?:base|components|utilities))/i.test(css)) {
            let loadedBuiltCss = false;
            const distAssetsDir = path.join(projectRoot, 'dist', 'assets');
            if (fs.existsSync(distAssetsDir)) {
              const builtCssFiles = fs
                .readdirSync(distAssetsDir)
                .filter((f) => f.endsWith('.css'));
              if (builtCssFiles.length > 0) {
                css = builtCssFiles
                  .map((f) =>
                    fs.readFileSync(path.join(distAssetsDir, f), 'utf-8')
                  )
                  .join('\n');
                loadedBuiltCss = true;
              }
            }
            if (!loadedBuiltCss && effectiveModuleRoot) {
              const twResult = await compileTailwindV4CssIfAvailable(
                css,
                args.path,
                projectRoot,
                effectiveModuleRoot
              );
              if (twResult.compiled) {
                css = twResult.css;
                loadedBuiltCss = true;
                compiledTailwindCss = true;
              }
            }
            if (!loadedBuiltCss) {
              usesTailwindDirectives = true;
              css = css.replace(/@(?:import\s+["']tailwindcss["']|tailwind\s+(?:base|components|utilities))\s*;?/gi, '');
            }
          }
          return {
            contents: `const s=document.createElement('style');s.setAttribute('data-minato-css',${JSON.stringify(path.basename(args.path))});s.textContent=${JSON.stringify(css)};document.head.appendChild(s);export default s;`,
            loader: 'js',
          };
        });
      },
    });

    if (shimmedSources.size > 0 || tsxFallbackFiles.size > 0) {
      plugins.push({
        name: 'minato-export-compat-shim',
        setup(build) {
          build.onLoad({ filter: /\.(?:tsx?|jsx?|mjs)$/ }, (args) => {
            const normalized = path.resolve(args.path);
            const override = shimmedSources.get(normalized);
            const forceTsx = tsxFallbackFiles.has(normalized);
            if (!override && !forceTsx) return undefined;
            const contents = override ?? fs.readFileSync(normalized, 'utf-8');
            const ext = path.extname(normalized).slice(1).toLowerCase();
            const loader = (forceTsx ? 'tsx' : ext === 'mjs' ? 'js' : ext) as import('esbuild').Loader;
            return { contents, loader };
          });
        },
      });
    }
    return plugins;
  };

  const applyExportShimForMessage = (msg: string): boolean => {
    const matches = Array.from(
      msg.matchAll(/No matching export in "([^"]+)" for import "([^"]+)"/g)
    );
    if (matches.length === 0) return false;
    let addedAny = false;
    const resolvedRoot = path.resolve(projectRoot);
    for (const m of matches) {
      const relTarget = m[1];
      const missingExport = m[2];
      const absTarget = path.resolve(resolvedRoot, relTarget);
      if (
        !absTarget.startsWith(`${resolvedRoot}${path.sep}`) ||
        !fs.existsSync(absTarget)
      ) {
        continue;
      }
      const currentCode = shimmedSources.get(absTarget) ?? fs.readFileSync(absTarget, 'utf-8');
      const exported = extractExportedSymbols(currentCode);
      if (missingExport === 'default' && !exported.includes('default')) {
        const stem = path.basename(absTarget, path.extname(absTarget));
        const valueExports = Array.from(
          currentCode.matchAll(
            /export\s+(?:async\s+)?(?:function\*?|const|let|var|class)\s+([A-Za-z_$][\w$]*)/g
          )
        ).map((x) => x[1]);
        const chosen =
          valueExports.find((v) => v === stem) ||
          valueExports.find((v) => v.toLowerCase() === stem.toLowerCase()) ||
          valueExports.find((v) => /^[A-Z]/.test(v)) ||
          valueExports[0];
        if (chosen) {
          shimmedSources.set(absTarget, `${currentCode}\nexport default ${chosen};\n`);
          addedAny = true;
        }
      } else if (missingExport !== 'default' && !exported.includes(missingExport)) {
        const defMatch = currentCode.match(
          /export\s+default\s+(?:(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)|class\s+([A-Za-z_$][\w$]*)|([A-Za-z_$][\w$]*)\s*(?:;|\r?\n|$))/
        );
        const defSym = defMatch?.[1] || defMatch?.[2] || defMatch?.[3];
        if (defSym) {
          shimmedSources.set(
            absTarget,
            `${currentCode}\nexport { ${defSym} as ${missingExport} };\n`
          );
          addedAny = true;
        }
      }
    }
    return addedAny;
  };

  const applyTsxFallbackForError = (err: unknown, msg: string): boolean => {
    const looksLikeTsSyntaxInJs =
      /Expected\s+"[;){},>]"\s+but\s+found\s+"[:?]"|Expected\s+">"\s+but\s+found|Unexpected\s+"(?:as|implements|interface|type|readonly|private|protected|public|:)"|Type\s+annotations\s+can\s+only\s+be\s+used|Expected\s+";"\s+but\s+found\s+":"|Expected\s+"\)"\s+but\s+found\s+":"/i.test(
        msg
      );
    const resolvedRoot = path.resolve(projectRoot);
    const candidateFiles = new Set<string>();

    const errorsArr = (err as { errors?: Array<{ text?: string; location?: { file?: string } | null }> })?.errors;
    if (Array.isArray(errorsArr)) {
      for (const e of errorsArr) {
        const text = e?.text || '';
        const file = e?.location?.file;
        if (!file) continue;
        if (
          looksLikeTsSyntaxInJs ||
          /Expected\s+"[;){},>]"\s+but\s+found\s+"[:?]"|Expected\s+">"\s+but\s+found|Unexpected\s+"(?:as|implements|interface|type|readonly|private|protected|public|:)"|Type\s+annotations/i.test(
            text
          )
        ) {
          candidateFiles.add(file);
        }
      }
    }

    if (looksLikeTsSyntaxInJs) {
      for (const m of msg.matchAll(/([^:\s"']+\.(?:jsx|js|mjs)):\d+:\d+:\s*ERROR:/gi)) {
        candidateFiles.add(m[1]);
      }
    }

    let added = false;
    for (const relOrAbs of candidateFiles) {
      const absTarget = path.isAbsolute(relOrAbs)
        ? path.resolve(relOrAbs)
        : path.resolve(resolvedRoot, relOrAbs);
      if (
        !absTarget.startsWith(`${resolvedRoot}${path.sep}`) ||
        !/\.(?:jsx|js|mjs)$/i.test(absTarget) ||
        tsxFallbackFiles.has(absTarget) ||
        !fs.existsSync(absTarget)
      ) {
        continue;
      }
      tsxFallbackFiles.add(absTarget);
      added = true;
    }
    return added;
  };

  for (let pass = 0; pass < 12; pass += 1) {
    usesTailwindDirectives = false;
    compiledTailwindCss = false;
    try {
      const nodePaths = effectiveModuleRoot
        ? [path.join(effectiveModuleRoot, 'node_modules')]
        : [];
      const result = await esbuild.build({
        entryPoints: [entryAbsPath],
        absWorkingDir: projectRoot,
        nodePaths,
        bundle: true,
        minify: Boolean(options.minify),
        write: false,
        format: 'esm',
        platform: 'browser',
        target: 'es2022',
        jsx: 'automatic',
        logLevel: 'silent',
        loader: {
          '.svg': 'dataurl',
          '.png': 'dataurl',
          '.jpg': 'dataurl',
          '.jpeg': 'dataurl',
          '.webp': 'dataurl',
          '.gif': 'dataurl',
          '.ico': 'dataurl',
          '.woff': 'dataurl',
          '.woff2': 'dataurl',
          '.ttf': 'dataurl',
        },
        define: {
          'process.env.NODE_ENV': '"production"',
          'import.meta.env.DEV': 'false',
          'import.meta.env.PROD': 'true',
          'import.meta.env.MODE': '"production"',
          'import.meta.env.SSR': 'false',
          'import.meta.env.BASE_URL': '"./"',
        },
        plugins: buildPlugins(),
      });
      const code = result.outputFiles?.[0]?.text || '';
      const remainingBareSpecifiers = findRemainingBareSpecifiers(code);
      return {
        code,
        usesTailwindDirectives,
        compiledTailwindCss,
        remainingBareSpecifiers,
        resolveMode,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (pass < 11 && (applyExportShimForMessage(msg) || applyTsxFallbackForError(err, msg))) {
        continue;
      }
      throw err;
    }
  }
  throw new Error('No se pudo compilar el módulo de vista previa.');
}

export async function validatePreviewBundleInWorkspace(
  workspace: WorkspaceManager,
  activeRoot: string,
  files?: WorkspaceFileEntry[]
): Promise<{
  runtime: ProjectRuntimeDetection;
  esbuildBundleOk: boolean | null;
  esbuildBundleError?: string;
  scriptEntryRel?: string;
  moduleResolutionMode?: PreviewModuleResolutionMode;
  remainingBareSpecifiers?: string[];
}> {
  const fileList = files || workspace.listFiles('', activeRoot, 300);
  const runtime = detectProjectRuntime(activeRoot, fileList);
  let esbuildBundleOk: boolean | null = null;
  let esbuildBundleError: string | undefined;
  let scriptEntryRel: string | undefined;
  let moduleResolutionMode: PreviewModuleResolutionMode | undefined;
  let remainingBareSpecifiers: string[] | undefined;

  if (runtime.previewEntry) {
    try {
      const entryHtml = workspace.readFile(runtime.previewEntry, activeRoot);
      const scriptMatches = Array.from(
        entryHtml.matchAll(/<script\b([^>]*)\bsrc\s*=\s*["']([^"']+)["']([^>]*)>/gi)
      );
      let bundledCount = 0;
      for (const m of scriptMatches) {
        const src = m[2];
        if (!src || /^https?:\/\//i.test(src)) continue;
        const relDir = path.posix.dirname(runtime.previewEntry);
        const resolvedScript = resolveLocalPreviewFile(
          workspace,
          activeRoot,
          src,
          relDir,
          '',
          runtime.projectType === 'web-dist'
        );
        if (resolvedScript) {
          scriptEntryRel = resolvedScript.relPath;
          const compat = resolveCompatibleModuleRoot(activeRoot, resolvedScript.absPath);
          moduleResolutionMode = compat.mode;
          const res = await bundlePreviewModuleWithEsbuild(
            resolvedScript.absPath,
            activeRoot,
            compat.moduleRoot === null,
            { moduleRoot: compat.moduleRoot, resolveMode: compat.mode }
          );
          remainingBareSpecifiers = res.remainingBareSpecifiers;
          esbuildBundleOk = true;
          bundledCount += 1;
        }
      }
      if (bundledCount === 0 && runtime.projectType !== 'web-dist') {
        const implicit = findImplicitPreviewScriptEntry(
          workspace,
          activeRoot,
          runtime.previewEntry
        );
        if (implicit) {
          scriptEntryRel = implicit.relPath;
          const compat = resolveCompatibleModuleRoot(activeRoot, implicit.absPath);
          moduleResolutionMode = compat.mode;
          const res = await bundlePreviewModuleWithEsbuild(
            implicit.absPath,
            activeRoot,
            compat.moduleRoot === null,
            { moduleRoot: compat.moduleRoot, resolveMode: compat.mode }
          );
          remainingBareSpecifiers = res.remainingBareSpecifiers;
          esbuildBundleOk = true;
        }
      }
    } catch (err: unknown) {
      esbuildBundleOk = false;
      esbuildBundleError = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    runtime,
    esbuildBundleOk,
    esbuildBundleError,
    scriptEntryRel,
    moduleResolutionMode,
    remainingBareSpecifiers,
  };
}

export async function runLiveStudioWorkspaceValidation(
  workspace: WorkspaceManager,
  activeRoot: string
) {
  const files = workspace.listFiles('', activeRoot, 300);
  const completenessIssues: Array<{ file: string; issues: string[] }> = [];
  for (const f of files) {
    if (!/\.(ts|tsx|js|jsx|html|css|json)$/i.test(f.path)) continue;
    try {
      const content = workspace.readFile(f.path, activeRoot);
      const rep = inspectFileCompleteness(f.path, content);
      if (!rep.complete) {
        completenessIssues.push({ file: f.path, issues: rep.issues });
      }
    } catch {
      // ignore binary/unreadable
    }
  }

  const crossModule = verifyCrossModuleCompatibility(
    activeRoot,
    files.map((f) => f.path)
  );
  const deps = inspectProjectDependencies(activeRoot);
  const webgl = validateThreeJsProjectStatic(activeRoot);
  const bundleCheck = await validatePreviewBundleInWorkspace(
    workspace,
    activeRoot,
    files
  );

  const threeVersionSet = new Set<string>();
  const allPkgJsonPaths: string[] = [];
  for (const f of files) {
    if (f.path === 'package.json' || f.path.endsWith('/package.json')) {
      allPkgJsonPaths.push(f.path);
    }
  }
  const invalidPkgJsonFiles: Array<{ file: string; error: string }> = [];
  for (const pkgRel of allPkgJsonPaths) {
    try {
      const parsed = JSON.parse(workspace.readFile(pkgRel, activeRoot)) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const tv = parsed.dependencies?.three || parsed.devDependencies?.three;
      if (tv) threeVersionSet.add(tv.replace(/^[\^~>=<\s]+/, ''));
    } catch (err: unknown) {
      invalidPkgJsonFiles.push({
        file: pkgRel,
        error: err instanceof Error ? err.message : 'JSON inválido',
      });
    }
  }
  for (const f of files) {
    if (!/\.(js|jsx|ts|tsx|mjs|html)$/i.test(f.path)) continue;
    if (/^(?:tests|__tests__|server|scripts)\//i.test(f.path) || /\.(?:test|spec)\.[jt]sx?$/i.test(f.path)) {
      continue;
    }
    try {
      const content = workspace.readFile(f.path, activeRoot);
      const norm = normalizeThreeCdnImports(content);
      for (const v of norm.detectedVersions) threeVersionSet.add(v);
    } catch {
      // ignore binary/unreadable
    }
  }
  const threeVersions = Array.from(threeVersionSet).filter(Boolean);
  const hasThreeConflict = threeVersions.length > 1;

  const stages = [
    {
      stage: 'package_json',
      category: invalidPkgJsonFiles.length > 0 ? ('json_invalid' as const) : undefined,
      status: invalidPkgJsonFiles.length === 0 ? 'PASS' : 'FAIL',
      summary:
        invalidPkgJsonFiles.length === 0
          ? allPkgJsonPaths.length > 0
            ? `${allPkgJsonPaths.length} package.json válido(s).`
            : 'Sin package.json (proyecto estático).'
          : `package.json corrupto/inválido en ${invalidPkgJsonFiles.map((p) => `${p.file} (${p.error})`).join('; ')}`,
    },
    {
      stage: 'integrity',
      category: completenessIssues.length > 0 ? ('compile_error' as const) : undefined,
      status: completenessIssues.length === 0 ? 'PASS' : 'FAIL',
      summary:
        completenessIssues.length === 0
          ? 'Archivos completos y sintácticamente cerrados.'
          : `${completenessIssues.length} archivo(s) con problemas de integridad o sintaxis.`,
    },
    {
      stage: 'contracts',
      category: crossModule.ok ? undefined : ('module_resolution_error' as const),
      status: crossModule.ok ? 'PASS' : 'FAIL',
      summary: crossModule.ok
        ? `${crossModule.checkedLinks} enlace(s) de importación/exportación verificados.`
        : `${crossModule.issues.length} incompatibilidad(es) de contrato, ruta, casing o dependencia.`,
    },
    {
      stage: 'dependencies',
      category:
        hasThreeConflict
          ? ('dependency_conflict' as const)
          : crossModule.missingDependencies.length > 0
            ? ('missing_dependency' as const)
            : undefined,
      status:
        hasThreeConflict
          ? 'FAIL'
          : crossModule.missingDependencies.length === 0
            ? 'PASS'
            : 'WARNING',
      summary: hasThreeConflict
        ? `Conflicto de versiones de Three.js detectado: ${threeVersions.join(', ')}. Unifica a una sola versión.`
        : crossModule.missingDependencies.length === 0
          ? 'Dependencias de imports verificadas.'
          : `${crossModule.missingDependencies.length} import(s) externo(s) ausente(s) en package.json.`,
    },
    {
      stage: 'webgl',
      category: webgl.ok ? undefined : ('runtime_error' as const),
      status: webgl.ok ? 'PASS' : 'FAIL',
      summary: webgl.ok
        ? 'Validación WebGL/Three.js superada.'
        : 'Problemas detectados en validación estática WebGL/Three.js.',
    },
    {
      stage: 'preview',
      category:
        bundleCheck.esbuildBundleOk === false
          ? classifyPreviewError(bundleCheck.esbuildBundleError || '')
          : undefined,
      status:
        bundleCheck.esbuildBundleOk === true
          ? 'PASS'
          : bundleCheck.esbuildBundleOk === false
            ? 'FAIL'
            : 'SKIPPED',
      summary:
        bundleCheck.esbuildBundleOk === true
          ? 'Empaquetado de vista previa correcto.'
          : bundleCheck.esbuildBundleOk === false
            ? `Fallo en vista previa: ${bundleCheck.esbuildBundleError || 'error de bundling'}`
            : 'Sin entrada JS/TS de vista previa para empaquetar.',
    },
  ];

  const ok =
    invalidPkgJsonFiles.length === 0 &&
    !hasThreeConflict &&
    completenessIssues.length === 0 &&
    crossModule.ok &&
    webgl.ok &&
    bundleCheck.esbuildBundleOk !== false;

  return {
    ok,
    runtime: bundleCheck.runtime,
    completenessIssues,
    invalidPkgJsonFiles,
    threeVersions,
    crossModule,
    dependencies: deps,
    webgl,
    esbuildBundleOk: bundleCheck.esbuildBundleOk,
    esbuildBundleError: bundleCheck.esbuildBundleError,
    moduleResolutionMode: bundleCheck.moduleResolutionMode,
    remainingBareSpecifiers: bundleCheck.remainingBareSpecifiers,
    stages,
  };
}
