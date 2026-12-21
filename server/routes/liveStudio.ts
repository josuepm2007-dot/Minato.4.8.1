import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import express, { Router } from 'express';
import { AgentTools } from '../agent.ts';
import type { ExecutionHistoryStore } from '../executionHistory.ts';
import {
  type AuthenticatedRequest,
  extractValidatedHost,
  hashPayload,
  isHttpsRequest,
  issuePreviewToken,
  PREVIEW_TTL_MS,
  resolveOwnerUid,
  verifyApprovalToken,
  verifyPreviewToken,
} from '../security.ts';
import type { StudioStore } from '../studioStore.ts';
import type { LiveStudioProjectType, WorkspaceFileEntry } from '../types.ts';
import {
  bundlePreviewModuleWithEsbuild,
  compileTailwindV4CssIfAvailable,
  detectProjectRuntime,
  extractBarePackageRoot,
  findImplicitPreviewScriptEntry,
  findRemainingBareSpecifiers,
  normalizeThreeCdnImports,
  resolveCompatibleModuleRoot,
  resolveLocalPreviewFile,
  runLiveStudioWorkspaceValidation,
} from '../capabilities/livePreviewValidator.ts';
import { detectProjectArchitecture } from '../capabilities/previewArchitectureDetector.ts';
import { previewBackendRunner } from '../capabilities/previewBackendRunner.ts';
import {
  liveStudioExecSchema,
  parseWithSchema,
  workspaceAuthorizeSchema,
  workspaceDeleteSchema,
  workspaceFolderCreateSchema,
  workspaceRenameSchema,
} from '../validation.ts';
import type { WorkspaceManager } from '../workspace.ts';
import { getProjectListMaxFiles } from '../zipImportConfig.ts';

function resolveAuthorizedLiveStudioTarget(
  workspace: WorkspaceManager,
  requestedProjectPath?: unknown,
  ownerUid = 'local',
  requestedProjectId?: unknown
): string {
  const rawPath =
    typeof requestedProjectPath === 'string' ? requestedProjectPath.trim() : '';
  const rawId =
    typeof requestedProjectId === 'string' ? requestedProjectId.trim() : '';

  if (!rawPath && !rawId) {
    return workspace.getActivePath(ownerUid);
  }

  const record = rawId
    ? workspace.getProjectRecord(rawId, ownerUid)
    : rawPath
      ? workspace.getProjectRecord(rawPath, ownerUid)
      : undefined;

  if (!record && (rawId || rawPath)) {
    const conflictOwner = workspace.findProjectOwnerConflict(rawId || rawPath, ownerUid);
    if (conflictOwner) {
      throw new Error('Acceso denegado: este proyecto pertenece a otro usuario.');
    }
  }

  const candidate = record && !record.deletedAt ? record.path : rawPath;
  if (!candidate) {
    throw new Error('Proyecto no encontrado para Live Studio.');
  }

  const validated = workspace.validateProjectDir(candidate, ownerUid);
  const isKnownProject = workspace
    .listProjectRecords(ownerUid, { includeArchived: true, includeTrashed: false })
    .some((p) => p.path === validated);
  if (!isKnownProject && workspace.getActivePath(ownerUid) !== validated) {
    throw new Error('Proyecto no autorizado para Live Studio.');
  }
  if (workspace.getActivePath(ownerUid) !== validated) {
    workspace.authorizeProject(validated, ownerUid);
  }
  return validated;
}

function buildStateSnapshot(
  workspace: WorkspaceManager,
  ownerUid = 'local',
  targetProjectPath?: string
) {
  const activePath = targetProjectPath || workspace.getActivePath(ownerUid);
  const activeRec = activePath ? workspace.getProjectRecord(activePath, ownerUid) : undefined;
  const files = activePath ? workspace.listFiles('', activePath, getProjectListMaxFiles(), ownerUid) : [];
  const runtime = detectProjectRuntime(activePath, files);
  return {
    activePath,
    activeProjectId: activeRec?.projectId,
    projectName: activePath ? path.basename(activePath) : '',
    ...runtime,
    projects: workspace.listProjects(ownerUid),
    files,
    attributions: workspace.listAttributions(activePath, ownerUid),
    backups: workspace.listBackups(activePath, false, ownerUid),
    operations: workspace.listOperations(60, ownerUid),
    activityLog: workspace.listActivity(80, ownerUid),
  };
}

function buildPreviewBridgeScript(bridgeNonce: string, tokenPrefix = ''): string {
  const safeNonceJson = JSON.stringify(String(bridgeNonce || ''));
  const safePrefixJson = JSON.stringify(String(tokenPrefix || ''));
  return `
<script>
(function () {
  if (window.__minatoPreviewBridgeLoaded) return;
  window.__minatoPreviewBridgeLoaded = true;
  var MINATO_BRIDGE_NONCE = ${safeNonceJson};
  var MINATO_TOKEN_PREFIX = ${safePrefixJson};
  var capturedErrors = [];
  function classifyCategory(message) {
    var m = String(message || '').toLowerCase();
    if (/apis\\.google\\.com\\/js\\/api\\.js|gapi|__iframefcb/.test(m)) return 'google_api_load_error';
    if (/violates the following content security policy|content-security-policy|csp\\b/.test(m)) return 'csp_error';
    if (/from origin 'null' has been blocked by cors|framing '.*' violates|sandbox.*blocked|opaque origin/.test(m)) return 'sandbox_error';
    if (/webchannelconnection|rpc 'listen'|could not reach cloud firestore backend|didn't respond within 10 seconds|the client is offline|operating in offline mode|please check your firebase configuration/.test(m)) return 'firestore_connection_error';
    if (/auth\\/popup-blocked|auth\\/popup-closed-by-user|auth\\/unauthorized-domain|auth\\/operation-not-allowed|auth\\/network-request-failed/.test(m)) return 'firebase_auth_error';
    if (/auth\\/invalid-api-key|missing apikey|firebase.*config.*inv[áa]lid|projectid.*faltante|firebase-applet-config/.test(m)) return 'firebase_config_error';
    if (/backend.*start|error iniciando backend|el backend termin[óo] con c[óo]digo|eaddrinuse/.test(m)) return 'backend_start_error';
    if (/econnrefused|backend detenido|no se pudo obtener desaf[íi]o de sesi[óo]n|\\/api\\/.*(?:404|502|503)/.test(m)) return 'backend_connection_error';
    if (/error compilando|build failed|transpil/.test(m)) return 'compile_error';
    if (/multiple instances of three\\.js|conflicto de dependencias/.test(m)) return 'dependency_conflict';
    if (/appendchild.*null|can't access property "appendchild"|cannot read propert.*appendchild|root container missing|target container is not a dom element/.test(m)) return 'missing_container';
    if (/createroot|hydrat|mount/.test(m)) return 'mount_error';
    if (/could not resolve|failed to resolve module|cannot find module|bare specifier|module specifier/.test(m)) return 'module_resolution_error';
    if (/package\\.json|json\\.parse|expecting property name|(?:in json|unexpected token.*json)/.test(m)) return 'json_invalid';
    if (/failed to fetch|networkerror|err_connection|err_name_not_resolved|err_timed_out|err_aborted/.test(m)) return 'network_error';
    if (/syntaxerror|unexpected /.test(m)) return 'compile_error';
    return 'runtime_error';
  }
  function send(kind, message, detail, explicitCategory) {
    try {
      var msgStr = String(message || '');
      window.parent.postMessage({
        type: 'minato-preview-event',
        nonce: MINATO_BRIDGE_NONCE,
        kind: kind,
        category: explicitCategory || classifyCategory(msgStr),
        message: msgStr,
        detail: detail ? String(detail) : '',
        timestamp: new Date().toISOString()
      }, '*');
    } catch (_e) {}
  }
  // Route same-origin root-relative /api/... calls through the isolated preview backend proxy ONLY (never external URLs)
  if (MINATO_TOKEN_PREFIX && typeof window.fetch === 'function') {
    var origFetch = window.fetch;
    window.fetch = function (input, init) {
      try {
        var rawUrl = typeof input === 'string' ? input : (input && input.url ? input.url : '');
        if (rawUrl && /^\\/api(?:\\/|$|\\?)/.test(rawUrl)) {
          var proxied = MINATO_TOKEN_PREFIX + '__api' + rawUrl.slice(4);
          return origFetch.call(this, proxied, init);
        }
      } catch (_e) {}
      return origFetch.apply(this, arguments);
    };
  }
  // Fix root-relative <img> src paths inside opaque sandbox so project public/ assets load under token prefix
  if (MINATO_TOKEN_PREFIX && typeof MutationObserver === 'function') {
    try {
      var rewriteImg = function (el) {
        if (!el || el.tagName !== 'IMG') return;
        var s = el.getAttribute('src');
        if (s && s.charAt(0) === '/' && s.charAt(1) !== '/' && s.indexOf('/live-preview/') !== 0) {
          el.setAttribute('src', MINATO_TOKEN_PREFIX + s.slice(1));
        }
      };
      var obs = new MutationObserver(function (muts) {
        for (var i = 0; i < muts.length; i++) {
          var nodes = muts[i].addedNodes || [];
          for (var j = 0; j < nodes.length; j++) {
            var n = nodes[j];
            if (n && n.nodeType === 1) {
              rewriteImg(n);
              if (n.querySelectorAll) {
                var imgs = n.querySelectorAll('img[src^="/"]');
                for (var k = 0; k < imgs.length; k++) rewriteImg(imgs[k]);
              }
            }
          }
        }
      });
      obs.observe(document.documentElement, { childList: true, subtree: true });
    } catch (_e) {}
  }
  function isPageBlank() {
    if (!document.body) return true;
    var hasMediaOrCanvas = document.querySelector('canvas, svg, img, video, iframe');
    if (hasMediaOrCanvas) return false;
    var text = (document.body.innerText || '').trim();
    return text.length === 0;
  }
  function renderErrorOverlay(title, detail) {
    capturedErrors.push({ title: String(title || 'Error'), detail: String(detail || '') });
    var mount = function () {
      if (!document.body) return;
      if (!isPageBlank() && document.getElementById('minato-preview-error-overlay') === null && capturedErrors.length < 2) {
        // Still allow rendering if explicitly fatal and root is empty
        var rootEl = document.getElementById('root') || document.getElementById('app');
        if (rootEl && rootEl.childElementCount > 0) return;
      }
      var existing = document.getElementById('minato-preview-error-overlay');
      if (!existing) {
        existing = document.createElement('div');
        existing.id = 'minato-preview-error-overlay';
        existing.setAttribute('style', [
          'position:fixed',
          'inset:16px',
          'z-index:2147483647',
          'max-width:720px',
          'max-height:calc(100vh - 32px)',
          'margin:auto',
          'overflow:auto',
          'background:#0b1120',
          'color:#e2e8f0',
          'border:1px solid rgba(244,63,94,0.45)',
          'border-radius:12px',
          'padding:16px 18px',
          'font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace',
          'font-size:12px',
          'line-height:1.5',
          'box-shadow:0 20px 50px rgba(0,0,0,0.6)'
        ].join(';'));
        document.body.appendChild(existing);
      }
      while (existing.firstChild) {
        existing.removeChild(existing.firstChild);
      }
      var header = document.createElement('div');
      header.setAttribute('style', 'display:flex;align-items:center;justify-content:space-between;gap:12px');
      var heading = document.createElement('strong');
      heading.setAttribute('style', 'color:#fb7185;font-size:13px');
      heading.textContent = 'Error al iniciar la vista previa';
      var closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.id = 'minato-err-close';
      closeBtn.setAttribute('style', 'background:#1e293b;color:#cbd5e1;border:1px solid #334155;border-radius:6px;padding:4px 10px;cursor:pointer;font-size:11px');
      closeBtn.textContent = 'Ocultar';
      closeBtn.addEventListener('click', function () { existing.remove(); });
      header.appendChild(heading);
      header.appendChild(closeBtn);
      existing.appendChild(header);

      var list = capturedErrors.slice(0, 6);
      for (var i = 0; i < list.length; i += 1) {
        var item = list[i];
        var card = document.createElement('div');
        card.setAttribute('style', 'margin-top:8px;padding:8px 10px;border-radius:8px;background:rgba(244,63,94,0.12);border:1px solid rgba(244,63,94,0.28)');
        var titleEl = document.createElement('div');
        titleEl.setAttribute('style', 'color:#fda4af;font-weight:600;word-break:break-word');
        titleEl.textContent = item.title != null ? String(item.title) : '';
        card.appendChild(titleEl);
        var detailText = item.detail != null ? String(item.detail) : '';
        if (detailText) {
          var detailEl = document.createElement('div');
          detailEl.setAttribute('style', 'color:#cbd5e1;margin-top:4px;word-break:break-word;white-space:pre-wrap');
          detailEl.textContent = detailText;
          card.appendChild(detailEl);
        }
        existing.appendChild(card);
      }
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', mount, { once: true });
    } else {
      mount();
    }
  }
  window.__minatoShowPreviewError = function (title, detail) {
    send('error', title + (detail ? ': ' + detail : ''), 'preview-runtime');
    renderErrorOverlay(title, detail);
  };
  window.addEventListener('error', function (ev) {
    if (ev && ev.target && ev.target !== window) {
      var target = ev.target;
      var src = target.src || target.href || '';
      if (src) {
        var msg = 'No se pudo cargar recurso: ' + src;
        send('error', msg, target.tagName || 'resource');
        if (target.tagName === 'SCRIPT') renderErrorOverlay('Error cargando script', src);
        return;
      }
    }
    var errMsg = ev.message || 'Error en tiempo de ejecución';
    var errLoc = (ev.filename || '') + (ev.lineno ? ':' + ev.lineno : '');
    send('error', errMsg, errLoc);
    renderErrorOverlay(errMsg, errLoc);
  }, true);
  window.addEventListener('unhandledrejection', function (ev) {
    var reason = ev.reason && ev.reason.message ? ev.reason.message : String(ev.reason || 'Promise rechazada');
    send('error', 'Unhandled Rejection: ' + reason, '');
    renderErrorOverlay('Promesa rechazada sin capturar', reason);
  });
  var origErr = console.error;
  console.error = function () {
    try {
      var args = Array.prototype.slice.call(arguments).map(function (a) {
        if (a instanceof Error) return a.message;
        return typeof a === 'object' ? JSON.stringify(a) : String(a);
      }).join(' ');
      send('error', args, 'console.error');
    } catch (_e) {}
    return origErr.apply(console, arguments);
  };
  var origWarn = console.warn;
  console.warn = function () {
    try {
      var args = Array.prototype.slice.call(arguments).map(function (a) {
        return typeof a === 'object' ? JSON.stringify(a) : String(a);
      }).join(' ');
      if (/cdn\\.tailwindcss\\.com\\s+should\\s+not\\s+be\\s+used\\s+in\\s+production/i.test(args)) {
        return;
      }
      send('warn', args, 'console.warn');
    } catch (_e) {}
    return origWarn.apply(console, arguments);
  };
  window.addEventListener('load', function () {
    setTimeout(function () {
      try {
        if (isPageBlank() && capturedErrors.length === 0) {
          send(
            'warn',
            'La vista previa cargó sin contenido visible (#root vacío). Revisa el entrypoint HTML o los errores de consola.',
            'preview-blank'
          );
        }
      } catch (_e) {}
    }, 1500);
  });
})();
</script>
`;
}

const SERVER_OR_BUILD_ONLY_PACKAGES = new Set([
  'express',
  'express-rate-limit',
  'helmet',
  'multer',
  'unpdf',
  'vite',
  'vitest',
  'eslint',
  'typescript',
  'tsx',
  'tailwindcss',
  'postcss',
  'autoprefixer',
  'esbuild',
  'ts-node',
  'nodemon',
  'dotenv',
]);

function isServerOrBuildOnlyPackage(pkgName: string): boolean {
  if (!pkgName) return true;
  if (SERVER_OR_BUILD_ONLY_PACKAGES.has(pkgName)) return true;
  if (
    pkgName.startsWith('@types/') ||
    pkgName.startsWith('@vitejs/') ||
    pkgName.startsWith('@tailwindcss/') ||
    pkgName.startsWith('@eslint/') ||
    pkgName.startsWith('@firebase/eslint') ||
    pkgName.startsWith('@testing-library/')
  ) {
    return true;
  }
  return false;
}

function discoverBareSpecifiersFromCode(codes: string[]): {
  rootPackages: string[];
  subpathSpecifiers: string[];
} {
  const roots = new Set<string>();
  const subpaths = new Set<string>();
  for (const code of codes) {
    if (!code) continue;
    for (const spec of findRemainingBareSpecifiers(code)) {
      const rootPkg = extractBarePackageRoot(spec);
      if (!rootPkg) continue;
      roots.add(rootPkg);
      if (spec !== rootPkg) {
        subpaths.add(spec);
      }
    }
  }
  return {
    rootPackages: Array.from(roots),
    subpathSpecifiers: Array.from(subpaths),
  };
}

function extractInlineModuleScriptCodes(html: string): string[] {
  const codes: string[] = [];
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = scriptRe.exec(html)) !== null) {
    const attrs = m[1] || '';
    if (/\bsrc\s*=/i.test(attrs)) continue;
    if (!/\btype\s*=\s*["']module["']/i.test(attrs)) continue;
    const body = (m[2] || '').trim();
    if (body) codes.push(body);
  }
  return codes;
}

const SINGLETON_EXTERNALS = new Set(['react', 'react-dom', 'three', '@react-three/fiber']);

function buildResolvedImportMapObject(
  activeRoot: string,
  fallbackProjectRoot: string | undefined,
  discoveredCodes: string[]
): Record<string, string> {
  let pkgDeps: Record<string, string> = {};
  for (const candidateRoot of [activeRoot, fallbackProjectRoot].filter(Boolean) as string[]) {
    const pkgPath = path.join(candidateRoot, 'package.json');
    if (!fs.existsSync(pkgPath)) continue;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as {
        dependencies?: Record<string, string>;
      };
      if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
        pkgDeps = { ...pkg.dependencies };
        break;
      }
    } catch {
      // try next root
    }
  }

  const discovered = discoverBareSpecifiersFromCode(discoveredCodes);
  const discoveredRoots = discovered.rootPackages;
  const usesR3f =
    Boolean(pkgDeps['@react-three/fiber'] || pkgDeps['@react-three/drei']) ||
    discoveredRoots.includes('@react-three/fiber') ||
    discoveredRoots.includes('@react-three/drei');

  const defaultVersions: Record<string, string> = {
    react: usesR3f ? '18.3.1' : '19.0.0',
    'react-dom': usesR3f ? '18.3.1' : '19.0.0',
    three: '0.170.0',
    firebase: '13.5.0',
    '@react-three/fiber': '8.17.10',
    '@react-three/drei': '9.117.3',
    'framer-motion': '11.11.17',
    'lucide-react': '0.460.0',
    'react-router-dom': '7.1.0',
  };

  const deps: Record<string, string> = {};
  for (const [name, ver] of Object.entries(pkgDeps)) {
    if (isServerOrBuildOnlyPackage(name) && !discoveredRoots.includes(name)) continue;
    deps[name] = ver;
  }
  for (const pkgName of discoveredRoots) {
    if (!deps[pkgName]) {
      deps[pkgName] = defaultVersions[pkgName] || 'latest';
    }
  }
  if (deps['react-dom'] && !deps['react']) {
    deps['react'] = deps['react-dom'];
  }
  if (deps['react-router-dom'] && !deps['react']) {
    deps['react'] = defaultVersions.react;
  }
  if (deps['react-router-dom'] && !deps['react-dom']) {
    deps['react-dom'] = deps['react'];
  }
  if (deps['@react-three/fiber'] && !deps['three']) {
    deps['three'] = defaultVersions.three;
  }

  if (Object.keys(deps).length === 0) {
    return {};
  }

  const imports: Record<string, string> = {};
  const cleanVer = (raw: string | undefined, fallback: string) =>
    (raw || fallback).replace(/^[\^~>=<\s]+/, '') || fallback;

  const reactVer = deps.react ? cleanVer(deps.react, defaultVersions.react) : '';
  const threeVer = deps.three ? cleanVer(deps.three, defaultVersions.three) : '';

  if (deps.react) {
    imports['react'] = `https://esm.sh/react@${reactVer}`;
    imports['react/'] = `https://esm.sh/react@${reactVer}/`;
    imports['react/jsx-runtime'] = `https://esm.sh/react@${reactVer}/jsx-runtime`;
    imports['react/jsx-dev-runtime'] = `https://esm.sh/react@${reactVer}/jsx-dev-runtime`;
  }
  if (deps['react-dom']) {
    const rdVer = cleanVer(deps['react-dom'], reactVer || defaultVersions['react-dom']);
    const rdExt = deps.react ? '?external=react' : '';
    imports['react-dom'] = `https://esm.sh/react-dom@${rdVer}${rdExt}`;
    imports['react-dom/client'] = `https://esm.sh/react-dom@${rdVer}/client${rdExt}`;
    imports['react-dom/server'] = `https://esm.sh/react-dom@${rdVer}/server${rdExt}`;
  }
  if (deps.three) {
    imports['three'] = `https://esm.sh/three@${threeVer}`;
    imports['three/addons/'] = `https://esm.sh/three@${threeVer}/examples/jsm/`;
    imports['three/examples/jsm/'] = `https://esm.sh/three@${threeVer}/examples/jsm/`;
  }
  if (deps.firebase) {
    const fbVer = cleanVer(deps.firebase, defaultVersions.firebase);
    imports['firebase'] = `https://esm.sh/firebase@${fbVer}`;
    imports['firebase/'] = `https://esm.sh/firebase@${fbVer}/`;
  }

  const sharedExternals = Array.from(SINGLETON_EXTERNALS).filter((s) => Boolean(deps[s]));
  for (const [name, rawVer] of Object.entries(deps)) {
    if (imports[name]) continue;
    if (isServerOrBuildOnlyPackage(name) && !discoveredRoots.includes(name)) continue;
    const ver = cleanVer(rawVer, 'latest');
    const externals = sharedExternals.filter((depName) => depName !== name);
    const useExternals =
      name !== 'firebase' &&
      !name.startsWith('@firebase/') &&
      externals.length > 0;
    const extSuffix = useExternals ? `?external=${externals.join(',')}` : '';
    imports[name] = `https://esm.sh/${name}@${ver}${extSuffix}`;
    if (!imports[`${name}/`]) {
      imports[`${name}/`] = `https://esm.sh/${name}@${ver}/`;
    }
  }

  // Explicitly map every discovered bare subpath specifier (e.g. firebase/app, react/jsx-runtime, @scope/pkg/sub)
  for (const spec of discovered.subpathSpecifiers) {
    if (imports[spec]) continue;
    const rootPkg = extractBarePackageRoot(spec);
    if (!rootPkg || !deps[rootPkg]) continue;
    const ver = cleanVer(deps[rootPkg], defaultVersions[rootPkg] || 'latest');
    const subPath = spec.slice(rootPkg.length); // starts with '/'
    const externals = sharedExternals.filter((depName) => depName !== rootPkg);
    const useExternals =
      rootPkg !== 'firebase' &&
      rootPkg !== 'react' &&
      rootPkg !== 'three' &&
      !rootPkg.startsWith('@firebase/') &&
      externals.length > 0;
    const extSuffix = useExternals ? `?external=${externals.join(',')}` : '';
    imports[spec] = `https://esm.sh/${rootPkg}@${ver}${subPath}${extSuffix}`;
  }

  return imports;
}

function buildImportMapTag(
  activeRoot: string,
  html: string,
  fallbackProjectRoot?: string,
  bundledCodes: string[] = []
): string {
  if (/<script[^>]+type\s*=\s*["']importmap["']/i.test(html)) {
    return '';
  }
  try {
    const imports = buildResolvedImportMapObject(activeRoot, fallbackProjectRoot, bundledCodes);
    if (Object.keys(imports).length === 0) return '';
    return `<script type="importmap">\n${JSON.stringify({ imports }, null, 2)}\n</script>`;
  } catch {
    return '';
  }
}



function buildEmbeddedScriptLoader(
  codeText: string,
  sourceLabel: string,
  isModule: boolean,
  isDeferred: boolean
): string {
  const b64 = Buffer.from(codeText, 'utf-8').toString('base64');
  const safeLabel = String(sourceLabel || '').replace(/"/g, '&quot;');
  const deferMode = isModule || isDeferred;
  return `<script data-minato-src="${safeLabel}">
(function () {
  try {
    var b64 = ${JSON.stringify(b64)};
    var bin = atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    var code = new TextDecoder('utf-8').decode(bytes);
    var executed = false;
    var run = function () {
      if (executed) return;
      executed = true;
      var s = document.createElement('script');
      ${isModule ? "s.type = 'module';" : ''}
      s.setAttribute('data-minato-origin-src', ${JSON.stringify(sourceLabel)});
      s.textContent = code;
      (document.head || document.documentElement).appendChild(s);
    };
    ${
      deferMode
        ? `if (document.readyState === 'loading') {
      document.addEventListener('readystatechange', function onReady() {
        if (document.readyState !== 'loading') {
          document.removeEventListener('readystatechange', onReady);
          run();
        }
      });
      document.addEventListener('DOMContentLoaded', run, { once: true });
    } else {
      run();
    }`
        : 'run();'
    }
  } catch (err) {
    var msg = err && err.message ? err.message : String(err);
    if (window.__minatoShowPreviewError) window.__minatoShowPreviewError('Error cargando script embebido', msg);
    console.error(err);
  }
})();
</script>`;
}

async function rewriteHtmlForPreview(
  workspace: WorkspaceManager,
  rawHtml: string,
  encodedToken: string,
  relDir: string,
  encodedDir: string,
  bridgeNonce: string,
  activeRoot: string,
  isDistEntry: boolean,
  normalizedHtmlRel = '',
  ownerUid = 'local'
): Promise<string> {
  const tokenPrefix = `/live-preview/p/${encodedToken}/`;
  let effectiveProjectRoot = activeRoot;
  if (relDir && relDir !== '.' && relDir !== 'public' && relDir !== 'dist') {
    try {
      const candidateDir = workspace.safePath(relDir, activeRoot, false, ownerUid);
      if (
        fs.existsSync(path.join(candidateDir, 'package.json')) ||
        fs.existsSync(path.join(candidateDir, 'node_modules')) ||
        fs.existsSync(path.join(candidateDir, 'src'))
      ) {
        effectiveProjectRoot = candidateDir;
      }
    } catch {
      // keep activeRoot
    }
  }
  const hasNodeModules = fs.existsSync(path.join(effectiveProjectRoot, 'node_modules'));

  let html = rawHtml.replace(/<base\b[^>]*>/gi, '');

  // Rewrite root-relative src="/..." / href="/..." / poster="/..." so they stay inside the token sandbox
  html = html.replace(
    /(\b(?:src|href|poster)\s*=\s*)(["'])\/(?!\/|live-preview\/)([^"']*)\2/gi,
    (_m, attr, quote, rel) => `${attr}${quote}${tokenPrefix}${rel}${quote}`
  );

  // Strip local modulepreload hints (bundled/embedded directly below, avoids unauthenticated CORS proxy requests)
  html = html.replace(
    /<link\b[^>]*\brel\s*=\s*["']modulepreload["'][^>]*>/gi,
    (tag) => {
      const hrefMatch = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i);
      if (hrefMatch && !/^https?:\/\//i.test(hrefMatch[1])) return '';
      return tag;
    }
  );

  // Inline local CSS <link rel="stylesheet"> tags so opaque-origin sandbox iframes never fail crossorigin auth proxies
  let needsTailwindCdn = false;
  const linkMatches = Array.from(
    html.matchAll(/<link\b([^>]*)\brel\s*=\s*["'][^"']*\bstylesheet\b[^"']*["']([^>]*)>/gi)
  );
  for (const match of linkMatches) {
    const fullTag = match[0];
    const hrefMatch = fullTag.match(/\bhref\s*=\s*["']([^"']+)["']/i);
    if (!hrefMatch) continue;
    const resolved = resolveLocalPreviewFile(
      workspace,
      activeRoot,
      hrefMatch[1],
      relDir,
      encodedToken,
      isDistEntry
    );
    if (!resolved) continue;
    try {
      let cssText = fs
        .readFileSync(resolved.absPath, 'utf-8')
        .replace(/<\/(style)/gi, '\\3c /$1');
      if (/@(?:import\s+["']tailwindcss["']|tailwind\s+(?:base|components|utilities))/i.test(cssText) && !isDistEntry) {
        const twRoot = hasNodeModules
          ? effectiveProjectRoot
          : resolveCompatibleModuleRoot(effectiveProjectRoot).moduleRoot;
        const twRes = await compileTailwindV4CssIfAvailable(
          cssText,
          resolved.absPath,
          effectiveProjectRoot,
          twRoot
        );
        if (twRes.compiled) {
          cssText = twRes.css;
        } else {
          needsTailwindCdn = true;
          cssText = cssText.replace(/@(?:import\s+["']tailwindcss["']|tailwind\s+(?:base|components|utilities))\s*;?/gi, '');
        }
      }
      const safeRel = resolved.relPath.replace(/"/g, '&quot;');
      html = html.replace(fullTag, () => `<style data-minato-href="${safeRel}">${cssText}</style>`);
    } catch {
      // keep original tag
    }
  }

  const bundledCodes: string[] = [];
  let mountedLocalScripts = 0;
  let allScriptsResolvedLocally = true;
  let sawAnyLocalBundle = false;

  // Inline local <script src="..."> tags (with esbuild bundling for local TS/React/CSS/npm modules)
  const scriptMatches = Array.from(
    html.matchAll(/<script\b([^>]*)\bsrc\s*=\s*(["'])([^"']+)\2([^>]*)>\s*<\/script>/gi)
  );
  for (const match of scriptMatches) {
    const fullTag = match[0];
    const attrs = `${match[1] || ''} ${match[4] || ''}`;
    const rawSrc = match[3] || '';
    const isModule = /\btype\s*=\s*["']module["']/i.test(attrs);
    const isDeferred = /\bdefer\b/i.test(attrs);
    const resolved = resolveLocalPreviewFile(
      workspace,
      activeRoot,
      rawSrc,
      relDir,
      encodedToken,
      isDistEntry
    );
    if (!resolved) continue;

    try {
      const scriptExt = path.extname(resolved.absPath).toLowerCase();
      let codeText = fs.readFileSync(resolved.absPath, 'utf-8');
      const hasRelativeImports =
        /(?:^|[;\n}])\s*import\s*(?:[^"'`;]*?\s+from\s+)?["']\.\.?\//m.test(
          codeText
        ) || /\bimport\s*\(\s*["']\.\.?\//.test(codeText);
      const shouldBundleLocal =
        !isDistEntry || scriptExt !== '.js' || hasRelativeImports;
      if (shouldBundleLocal) {
        const compat = resolveCompatibleModuleRoot(effectiveProjectRoot, resolved.absPath);
        let useExternalBare = compat.moduleRoot === null;
        sawAnyLocalBundle = true;
        let bundled;
        try {
          bundled = await bundlePreviewModuleWithEsbuild(
            resolved.absPath,
            effectiveProjectRoot,
            useExternalBare,
            {
              moduleRoot: compat.moduleRoot,
              resolveMode: compat.mode,
              minify: !useExternalBare,
            }
          );
        } catch (firstErr) {
          const firstMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
          if (!useExternalBare && /Could not resolve|Cannot find module/i.test(firstMsg)) {
            useExternalBare = true;
            bundled = await bundlePreviewModuleWithEsbuild(
              resolved.absPath,
              effectiveProjectRoot,
              true,
              {
                moduleRoot: null,
                resolveMode: 'cdn-importmap',
                minify: false,
              }
            );
          } else {
            throw firstErr;
          }
        }
        if (useExternalBare) allScriptsResolvedLocally = false;
        codeText = bundled.code;
        if (bundled.remainingBareSpecifiers.length > 0) {
          allScriptsResolvedLocally = false;
        }
        if (bundled.usesTailwindDirectives && !bundled.compiledTailwindCss) {
          needsTailwindCdn = true;
        }
      }
      if (!isDistEntry) {
        const threeNorm = normalizeThreeCdnImports(codeText);
        if (threeNorm.rewrittenCount > 0) {
          codeText = threeNorm.code;
        }
      }
      bundledCodes.push(codeText);
      mountedLocalScripts += 1;
      const embedded = buildEmbeddedScriptLoader(
        codeText,
        resolved.relPath,
        isModule,
        isDeferred
      );
      html = html.replace(fullTag, () => embedded);
    } catch (err: unknown) {
      mountedLocalScripts += 1;
      const errMsg = err instanceof Error ? err.message : String(err);
      const errFallback = `<script>if(window.__minatoShowPreviewError)window.__minatoShowPreviewError('Error compilando módulo de vista previa',${JSON.stringify(errMsg)});console.error(${JSON.stringify(errMsg)});</script>`;
      html = html.replace(fullTag, () => errFallback);
    }
  }

  // Fallback for HTML shells (e.g. public/index.html with <div id="root"></div> and no <script> tag)
  const hasMountContainer =
    /\bid\s*=\s*["'](?:root|app|__next|main)["']|\bdata-root\b/i.test(html);
  if (mountedLocalScripts === 0 && !isDistEntry && hasMountContainer) {
    const implicitEntry = findImplicitPreviewScriptEntry(
      workspace,
      activeRoot,
      normalizedHtmlRel
    );
    if (implicitEntry) {
      const entryRootCandidate = implicitEntry.relPath.includes('/src/')
        ? path.join(activeRoot, implicitEntry.relPath.split('/src/')[0])
        : effectiveProjectRoot;
      const compat = resolveCompatibleModuleRoot(entryRootCandidate, implicitEntry.absPath);
      const useExternalBare = compat.moduleRoot === null;
      if (useExternalBare) allScriptsResolvedLocally = false;
      sawAnyLocalBundle = true;
      try {
        const bundled = await bundlePreviewModuleWithEsbuild(
          implicitEntry.absPath,
          entryRootCandidate,
          useExternalBare,
          {
            moduleRoot: compat.moduleRoot,
            resolveMode: compat.mode,
            minify: !useExternalBare,
          }
        );
        const threeNorm = normalizeThreeCdnImports(bundled.code);
        const finalCode = threeNorm.rewrittenCount > 0 ? threeNorm.code : bundled.code;
        if (bundled.remainingBareSpecifiers.length > 0) {
          allScriptsResolvedLocally = false;
        }
        bundledCodes.push(finalCode);
        if (bundled.usesTailwindDirectives && !bundled.compiledTailwindCss) {
          needsTailwindCdn = true;
        }
        const embedded = buildEmbeddedScriptLoader(
          finalCode,
          implicitEntry.relPath,
          true,
          true
        );
        if (/<\/body>/i.test(html)) {
          html = html.replace(/<\/body>/i, () => `${embedded}\n</body>`);
        } else {
          html = `${html}\n${embedded}`;
        }
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const errFallback = `<script>if(window.__minatoShowPreviewError)window.__minatoShowPreviewError('Error compilando módulo de vista previa',${JSON.stringify(errMsg)});console.error(${JSON.stringify(errMsg)});</script>`;
        if (/<\/body>/i.test(html)) {
          html = html.replace(/<\/body>/i, () => `${errFallback}\n</body>`);
        } else {
          html = `${html}\n${errFallback}`;
        }
      }
    }
  }

  // Transpile inline <script type="module"> blocks that contain JSX syntax (e.g. root.render(<App />))
  const inlineModuleMatches = [
    ...html.matchAll(
      /<script\b([^>]*\btype\s*=\s*["']module["'][^>]*)>([\s\S]*?)<\/script>/gi
    ),
  ];
  for (const m of inlineModuleMatches) {
    const openAttrs = m[1] || '';
    if (/\bsrc\s*=/i.test(openAttrs)) continue;
    const inlineBody = m[2] || '';
    // Only transform when clear JSX syntax is present to avoid altering normal JS
    const looksLikeJsx =
      /(?:return|render|createElement|\(|=>|,|:|=)\s*<[A-Za-z][A-Za-z0-9._-]*[\s/>]/.test(
        inlineBody
      );
    if (!looksLikeJsx) continue;
    try {
      const esbuild = await import('esbuild');
      const transformed = await esbuild.transform(inlineBody, {
        loader: 'tsx',
        jsx: 'automatic',
        format: 'esm',
        target: 'es2022',
      });
      const replacementTag = `<script${openAttrs}>\n${transformed.code}</script>`;
      html = html.replace(m[0], () => replacementTag);
    } catch {
      // Leave original inline script intact so the browser reports the exact syntax location
    }
  }

  // Collect inline <script type="module"> bare specifiers so they are ALWAYS mapped even without package.json
  const inlineModuleCodes = extractInlineModuleScriptCodes(html);
  const allDiscoveryCodes = [...bundledCodes, ...inlineModuleCodes];
  const discoveredBare = discoverBareSpecifiersFromCode(allDiscoveryCodes);
  const hasAnyRemainingBare =
    discoveredBare.rootPackages.length > 0 || discoveredBare.subpathSpecifiers.length > 0;

  let invalidPkgWarningScript = '';
  for (const candidateRoot of [effectiveProjectRoot, activeRoot].filter(Boolean)) {
    const pkgFile = path.join(candidateRoot, 'package.json');
    if (!fs.existsSync(pkgFile)) continue;
    try {
      JSON.parse(fs.readFileSync(pkgFile, 'utf-8'));
    } catch (err: unknown) {
      const relPkg = path.relative(activeRoot, pkgFile).replace(/\\/g, '/') || 'package.json';
      const detail = err instanceof Error ? err.message : 'JSON inválido';
      invalidPkgWarningScript = `<script>if(window.__minatoShowPreviewError)window.__minatoShowPreviewError(${JSON.stringify(`package.json inválido (${relPkg})`)},${JSON.stringify(detail)});</script>`;
    }
    break;
  }

  let importMapTag = '';
  const hasExistingImportMap = /<script[^>]+type\s*=\s*["']importmap["']/i.test(html);
  if (hasExistingImportMap) {
    // Merge missing discovered specifiers (e.g. react, react-dom/client, react/jsx-runtime) AND pin Three.js addons
    const extraImports = buildResolvedImportMapObject(
      effectiveProjectRoot,
      activeRoot,
      allDiscoveryCodes
    );
    html = html.replace(
      /(<script[^>]+type\s*=\s*["']importmap["'][^>]*>)([\s\S]*?)(<\/script>)/i,
      (full, openTag: string, body: string, closeTag: string) => {
        try {
          const parsed = JSON.parse(body.trim()) as { imports?: Record<string, string> };
          if (parsed && typeof parsed === 'object') {
            parsed.imports = { ...(parsed.imports || {}) };
            for (const [key, val] of Object.entries(extraImports)) {
              if (!parsed.imports[key]) {
                parsed.imports[key] = val;
              }
            }
            if (parsed.imports.three) {
              const threeUrl = parsed.imports.three;
              const addonsBase =
                parsed.imports['three/addons/'] ||
                (threeUrl.includes('/build/three')
                  ? threeUrl.replace(
                      /\/build\/three(?:\.module)?(?:\.min)?\.js.*$/,
                      '/examples/jsm/'
                    )
                  : `${threeUrl.replace(/\/+$/, '')}/examples/jsm/`);
              parsed.imports['three/addons/'] = addonsBase;
              parsed.imports['three/examples/jsm/'] = addonsBase;
            }
            return `${openTag}\n${JSON.stringify(parsed, null, 2)}\n${closeTag}`;
          }
        } catch {
          // keep original importmap if user wrote custom invalid JSON
        }
        return full;
      }
    );
  } else if (
    !isDistEntry &&
    (hasAnyRemainingBare || (!(sawAnyLocalBundle && allScriptsResolvedLocally) && !hasNodeModules))
  ) {
    importMapTag = buildImportMapTag(
      effectiveProjectRoot,
      html,
      activeRoot,
      allDiscoveryCodes
    );
  }

  const baseTag = `<base href="${tokenPrefix}${encodedDir}" />`;
  const bridgeScript = buildPreviewBridgeScript(bridgeNonce, tokenPrefix);
  const tailwindTag =
    needsTailwindCdn && !/cdn\.tailwindcss\.com/i.test(html)
      ? '<script src="https://cdn.tailwindcss.com"></script>'
      : '';
  // Place importmap right after <base> and before any script so Firefox & Chromium always honor it
  const headInjection = [baseTag, importMapTag, bridgeScript, tailwindTag, invalidPkgWarningScript]
    .filter(Boolean)
    .join('\n');

  if (/<head[^>]*>/i.test(html)) {
    html = html.replace(/<head([^>]*)>/i, `<head$1>\n${headInjection}`);
  } else {
    html = `${headInjection}\n${html}`;
  }
  return html;
}


const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.ts': 'application/javascript; charset=utf-8',
  '.tsx': 'application/javascript; charset=utf-8',
  '.jsx': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

export function createLiveStudioRouter(
  workspace: WorkspaceManager,
  _studioStore?: StudioStore,
  executionHistory?: ExecutionHistoryStore
): Router {
  const router = Router();

  router.get('/state', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const qPath = typeof req.query.projectPath === 'string' ? req.query.projectPath : undefined;
      const qId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
      let targetPath = workspace.getActivePath(ownerUid);
      let recoveryNeeded = false;
      let recoveryError: string | undefined;
      if (qPath || qId) {
        try {
          targetPath = resolveAuthorizedLiveStudioTarget(workspace, qPath, ownerUid, qId);
        } catch (targetErr: unknown) {
          const msg = targetErr instanceof Error ? targetErr.message : String(targetErr);
          // Only hard-fail cross-user access; surface explicit recoveryNeeded state when local files are missing
          if (/otro usuario|Acceso denegado/i.test(msg)) {
            res.status(403).json({ error: msg, code: 'PROJECT_OWNER_MISMATCH' });
            return;
          }
          recoveryNeeded = true;
          recoveryError = msg;
          targetPath = '';
        }
      }
      const snapshot = buildStateSnapshot(workspace, ownerUid, targetPath);
      const matchedRecord = !recoveryNeeded
        ? workspace
            .listProjectRecords(ownerUid, { includeArchived: true, includeTrashed: true })
            .find((p) => (qId && p.projectId === qId) || (snapshot.activePath && p.path === snapshot.activePath))
        : undefined;
      res.json({
        ...snapshot,
        activeProjectId: matchedRecord?.projectId || qId || undefined,
        recoveryOutcome: matchedRecord?.recoveryOutcome,
        recoverySourceKind: matchedRecord?.recoverySourceKind,
        recoveryMessage: matchedRecord?.recoveryReport?.message,
        ...(recoveryNeeded
          ? {
              recoveryNeeded: true,
              requestedProjectId: qId || undefined,
              requestedProjectPath: qPath || undefined,
              recoveryError,
            }
          : { recoveryNeeded: false }),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.get('/events', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    const sendEvent = (payload: unknown) => {
      if (res.writableEnded) return;
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    sendEvent({ event: 'ready', activePath: workspace.getActivePath(ownerUid) });

    const unsubscribe = workspace.subscribeActivity((ev) => {
      sendEvent({ event: 'activity', activity: ev });
    }, ownerUid);

    const keepalive = setInterval(() => {
      if (!res.writableEnded) {
        res.write(': keepalive\n\n');
      }
    }, 15_000);

    const cleanup = () => {
      clearInterval(keepalive);
      unsubscribe();
      if (!res.writableEnded) {
        res.end();
      }
    };

    req.on('close', cleanup);
    req.on('aborted', cleanup);
  });

  router.get('/search', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const q = String(req.query.q || '');
      const qPath = typeof req.query.projectPath === 'string' ? req.query.projectPath : undefined;
      const qId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
      const targetPath =
        qPath || qId
          ? resolveAuthorizedLiveStudioTarget(workspace, qPath, ownerUid, qId)
          : undefined;
      const matches = workspace.searchInProject(q, targetPath, 120, ownerUid);
      res.json({ query: q, matches });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.get('/diff', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const relPath = String(req.query.path || '').trim();
      const backupId = String(req.query.backupId || '').trim();
      if (!relPath || !backupId) {
        res.status(400).json({ error: 'Se requieren los parámetros path y backupId.' });
        return;
      }
      const qPath = typeof req.query.projectPath === 'string' ? req.query.projectPath : undefined;
      const qId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
      const targetPath =
        qPath || qId
          ? resolveAuthorizedLiveStudioTarget(workspace, qPath, ownerUid, qId)
          : undefined;
      const backup = workspace.readBackupContent(backupId, targetPath, ownerUid);
      let currentContent = '';
      try {
        currentContent = workspace.readFile(relPath, targetPath, ownerUid);
      } catch {
        currentContent = '';
      }
      const patch = createTwoFilesPatch(
        `backup:${backup.timestamp}/${backup.relative_path}`,
        `actual:${relPath}`,
        backup.content,
        currentContent
      );
      res.json({
        path: relPath,
        backupId,
        backupTimestamp: backup.timestamp,
        backupContent: backup.content,
        currentContent,
        patch,
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/folder/create', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(workspaceFolderCreateSchema, req.body || {});
      const expectedDigest = hashPayload({ path: parsed.path });
      if (
        !verifyApprovalToken(
          parsed.approvalToken,
          'workspace_folder_create',
          expectedDigest
        )
      ) {
        res.status(403).json({
          error: 'Aprobación de servidor inválida o expirada para crear carpeta.',
        });
        return;
      }
      const created = workspace.createFolder(parsed.path, true, undefined, undefined, ownerUid);
      res.json({ ok: true, created, ...buildStateSnapshot(workspace, ownerUid) });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/rename', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(workspaceRenameSchema, req.body || {});
      const expectedDigest = hashPayload({
        oldPath: parsed.oldPath,
        newPath: parsed.newPath,
      });
      if (
        !verifyApprovalToken(
          parsed.approvalToken,
          'workspace_rename',
          expectedDigest
        )
      ) {
        res.status(403).json({
          error: 'Aprobación de servidor inválida o expirada para renombrar.',
        });
        return;
      }
      const renamed = workspace.renameEntry(
        parsed.oldPath,
        parsed.newPath,
        true,
        undefined,
        undefined,
        ownerUid
      );
      res.json({ ok: true, ...renamed, ...buildStateSnapshot(workspace, ownerUid) });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/delete', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(workspaceDeleteSchema, req.body || {});
      const expectedDigest = hashPayload({ path: parsed.path });
      if (
        !verifyApprovalToken(
          parsed.approvalToken,
          'workspace_delete',
          expectedDigest
        )
      ) {
        res.status(403).json({
          error: 'Aprobación de servidor inválida o expirada para eliminar.',
        });
        return;
      }
      const deleted = workspace.deleteEntry(parsed.path, true, undefined, undefined, ownerUid);
      res.json({ ok: true, ...deleted, ...buildStateSnapshot(workspace, ownerUid) });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/exec', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(liveStudioExecSchema, req.body || {});
      const expectedDigest = hashPayload({
        action: parsed.action,
        target: parsed.target || '',
      });
      if (
        !verifyApprovalToken(
          parsed.approvalToken,
          'live_studio_exec',
          expectedDigest
        )
      ) {
        res.status(403).json({
          error: 'Aprobación de servidor inválida o expirada para ejecutar en Live Studio.',
        });
        return;
      }

      const activeRoot = workspace.activeRoot(undefined, ownerUid);
      const startedAt = Date.now();
      const tools = new AgentTools(activeRoot, ownerUid);
      const result = await tools.runControlledAction(
        parsed.action,
        true,
        parsed.target
      );
      const diag =
        parsed.action === 'diagnostics' ? await tools.analyzeCode(workspace, ownerUid) : null;

      const execErrText = result.ok
        ? undefined
        : (result.stderr || result.stdout || `Exit ${result.returncode}`).slice(0, 800);
      executionHistory?.record({
        ownerUid,
        source: 'live_studio',
        agentName: 'Live Studio',
        operation: `live_studio_${parsed.action}`,
        componentOrFile: parsed.target || activeRoot,
        providerName: 'local-toolchain',
        modelId: parsed.action,
        status: result.ok ? 'success' : 'failed',
        durationMs: Date.now() - startedAt,
        originalError: execErrText,
        finalError: execErrText,
      });

      workspace.emitActivity(
        {
          type:
            parsed.action === 'build' || parsed.action === 'typecheck'
              ? 'build'
              : parsed.action === 'tests'
                ? 'tests'
                : 'diagnostics',
          agentName: 'Live Studio',
          status: result.ok ? 'ok' : 'error',
          message: `${parsed.action.toUpperCase()} (${result.ok ? 'OK' : `exit ${result.returncode}`}): ${(result.stderr || result.stdout || '').slice(0, 140)}`,
        },
        ownerUid
      );

      res.json({
        ...result,
        issues: diag?.issues || [],
        snapshot: buildStateSnapshot(workspace, ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/template/web', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(workspaceAuthorizeSchema, req.body || {});
      const name =
        (parsed.sandboxName || '').trim() ||
        `minato-web-${Date.now().toString().slice(-4)}`;
      const projectRoot = workspace.createSandboxProject(name, ownerUid);
      const htmlPath = path.join(projectRoot, 'index.html');
      if (!fs.existsSync(htmlPath)) {
        workspace.createFile(
          'index.html',
          `<!DOCTYPE html>
<html lang="es">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${name} · MINATO Beta Live Studio</title>
    <link rel="stylesheet" href="./styles.css" />
  </head>
  <body>
    <main class="shell">
      <header class="hero">
        <span class="badge">MINATO Beta · LIVE STUDIO SANDBOX</span>
        <h1>${name}</h1>
        <p>Aplicación web interactiva lista para editar y previsualizar en tiempo real.</p>
      </header>

      <section class="grid">
        <article class="card">
          <h2>Estado interactivo</h2>
          <p class="metric" id="counterValue">0</p>
          <div class="actions">
            <button id="decrementBtn" type="button">-1</button>
            <button id="incrementBtn" type="button" class="primary">+1 Incrementar</button>
          </div>
        </article>

        <article class="card">
          <h2>Registro rápido</h2>
          <form id="noteForm" class="form">
            <input id="noteInput" type="text" placeholder="Escribe una tarea o nota..." required />
            <button type="submit" class="primary">Agregar</button>
          </form>
          <ul id="noteList" class="notes"></ul>
        </article>
      </section>
    </main>
    <script src="./app.js"></script>
  </body>
</html>
`,
          true,
          projectRoot,
          { agentId: 'live-studio', agentName: 'Live Studio', summary: 'Plantilla web inicial' },
          ownerUid
        );
        workspace.createFile(
          'styles.css',
          `:root {
  color-scheme: dark;
  --bg: #080b14;
  --surface: #111827;
  --border: rgba(148, 163, 184, 0.18);
  --accent: #38bdf8;
  --text: #f1f5f9;
  --muted: #94a3b8;
}

* { box-sizing: border-box; }
body {
  margin: 0;
  min-height: 100vh;
  font-family: system-ui, -apple-system, sans-serif;
  background: radial-gradient(circle at top, #131b31, var(--bg) 55%);
  color: var(--text);
  padding: 2rem 1.25rem;
}
.shell { max-width: 920px; margin: 0 auto; }
.hero { margin-bottom: 1.5rem; }
.badge {
  display: inline-block;
  padding: 0.25rem 0.6rem;
  border-radius: 999px;
  font-size: 0.72rem;
  font-weight: 600;
  letter-spacing: 0.06em;
  background: rgba(56, 189, 248, 0.12);
  color: var(--accent);
  border: 1px solid rgba(56, 189, 248, 0.3);
}
h1 { margin: 0.65rem 0 0.35rem; font-size: 1.8rem; }
p { color: var(--muted); line-height: 1.5; }
.grid { display: grid; gap: 1rem; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); }
.card {
  background: rgba(17, 24, 39, 0.88);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 1.25rem;
}
.metric { font-size: 2.5rem; font-weight: 700; color: var(--accent); margin: 0.5rem 0 1rem; }
.actions { display: flex; gap: 0.5rem; }
button {
  cursor: pointer;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: #1e293b;
  color: var(--text);
  padding: 0.5rem 0.9rem;
  font-weight: 600;
}
button.primary {
  background: linear-gradient(135deg, #0284c7, #6366f1);
  border-color: transparent;
}
.form { display: flex; gap: 0.5rem; margin-bottom: 0.85rem; }
input {
  flex: 1;
  min-width: 0;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: #090d18;
  color: var(--text);
  padding: 0.5rem 0.7rem;
}
.notes { list-style: none; padding: 0; margin: 0; display: grid; gap: 0.45rem; }
.notes li {
  background: #0c1222;
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 0.45rem 0.7rem;
  font-size: 0.9rem;
}
`,
          true,
          projectRoot,
          { agentId: 'live-studio', agentName: 'Live Studio', summary: 'Estilos base' },
          ownerUid
        );
        workspace.createFile(
          'app.js',
          `let count = 0;
const counterEl = document.getElementById('counterValue');
document.getElementById('incrementBtn')?.addEventListener('click', () => {
  count += 1;
  if (counterEl) counterEl.textContent = String(count);
});
document.getElementById('decrementBtn')?.addEventListener('click', () => {
  count -= 1;
  if (counterEl) counterEl.textContent = String(count);
});

const noteForm = document.getElementById('noteForm');
const noteInput = document.getElementById('noteInput');
const noteList = document.getElementById('noteList');
noteForm?.addEventListener('submit', (ev) => {
  ev.preventDefault();
  if (!noteInput || !noteList) return;
  const text = noteInput.value.trim();
  if (!text) return;
  const li = document.createElement('li');
  li.textContent = text;
  noteList.prepend(li);
  noteInput.value = '';
});
`,
          true,
          projectRoot,
          { agentId: 'live-studio', agentName: 'Live Studio', summary: 'Lógica cliente' },
          ownerUid
        );
      }
      res.json(buildStateSnapshot(workspace, ownerUid));
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/preview-token', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const activeRoot = resolveAuthorizedLiveStudioTarget(
        workspace,
        req.body?.projectPath,
        ownerUid,
        req.body?.projectId
      );
      if (!activeRoot) {
        res.status(404).json({
          error: 'No hay proyecto activo para previsualizar.',
          code: 'PROJECT_NOT_FOUND',
        });
        return;
      }
      const reqEntry =
        typeof req.body?.entry === 'string'
          ? req.body.entry.trim().replace(/^\/+/, '')
          : '';
      const sid = (req as AuthenticatedRequest).minatoSession?.sid || 'session';
      const issued = issuePreviewToken(activeRoot, sid, { ownerUid });
      const activeRec = workspace.getProjectRecord(activeRoot, ownerUid);
      const files = workspace.listFiles('', activeRoot, getProjectListMaxFiles(), ownerUid);
      const runtime = detectProjectRuntime(activeRoot, files);
      const entry = reqEntry || runtime.previewEntry || '';
      const encodedEntry = entry
        ? entry
            .split('/')
            .map((seg: string) => encodeURIComponent(seg))
            .join('/')
        : '';
      const previewOrigin = process.env.MINATO_PREVIEW_ORIGIN?.trim().replace(/\/+$/, '') || '';
      const previewPath = `/live-preview/p/${encodeURIComponent(issued.previewToken)}/${encodedEntry}`;
      const previewUrl = previewOrigin ? `${previewOrigin}${previewPath}` : previewPath;
      res.json({
        previewToken: issued.previewToken,
        bridgeNonce: issued.bridgeNonce,
        expiresAt: issued.expiresAt,
        ttlMs: PREVIEW_TTL_MS,
        previewUrl,
        previewEntry: entry,
        projectPath: activeRoot,
        projectId: activeRec?.projectId,
        isolatedOrigin: previewOrigin || 'opaque-sandbox',
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = /otro usuario|Acceso denegado/i.test(msg) ? 403 : 400;
      res.status(status).json({ error: msg });
    }
  });

  router.get('/architecture', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const qPath = typeof req.query.projectPath === 'string' ? req.query.projectPath : undefined;
      const qId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
      const activeRoot = resolveAuthorizedLiveStudioTarget(workspace, qPath, ownerUid, qId);
      if (!activeRoot) {
        res.status(404).json({ error: 'No hay proyecto activo para analizar.' });
        return;
      }
      const architecture = detectProjectArchitecture(activeRoot);
      const backend = previewBackendRunner.getStatus(ownerUid, activeRoot);
      res.json({ architecture, backend });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/backend/status', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const qPath = typeof req.query.projectPath === 'string' ? req.query.projectPath : undefined;
      const qId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
      const activeRoot = resolveAuthorizedLiveStudioTarget(workspace, qPath, ownerUid, qId);
      if (!activeRoot) {
        res.status(404).json({ error: 'No hay proyecto activo.' });
        return;
      }
      res.json({ backend: previewBackendRunner.getStatus(ownerUid, activeRoot) });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/backend/logs', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const qPath = typeof req.query.projectPath === 'string' ? req.query.projectPath : undefined;
      const qId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
      const activeRoot = resolveAuthorizedLiveStudioTarget(workspace, qPath, ownerUid, qId);
      if (!activeRoot) {
        res.status(404).json({ error: 'No hay proyecto activo.' });
        return;
      }
      const limit = Number(req.query.limit || 80);
      res.json({ logs: previewBackendRunner.getLogs(ownerUid, activeRoot, limit) });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/backend/start', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const activeRoot = resolveAuthorizedLiveStudioTarget(
        workspace,
        req.body?.projectPath,
        ownerUid,
        req.body?.projectId
      );
      if (!activeRoot) {
        res.status(404).json({ error: 'No hay proyecto activo.' });
        return;
      }
      const backend = await previewBackendRunner.start(ownerUid, activeRoot);
      res.status(backend.state === 'error' ? 500 : backend.state === 'blocked' ? 403 : 200).json({
        backend,
      });
    } catch (err: unknown) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/backend/stop', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const activeRoot = resolveAuthorizedLiveStudioTarget(
        workspace,
        req.body?.projectPath,
        ownerUid,
        req.body?.projectId
      );
      if (!activeRoot) {
        res.status(404).json({ error: 'No hay proyecto activo.' });
        return;
      }
      const backend = await previewBackendRunner.stop(ownerUid, activeRoot);
      res.json({ backend });
    } catch (err: unknown) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/backend/restart', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const activeRoot = resolveAuthorizedLiveStudioTarget(
        workspace,
        req.body?.projectPath,
        ownerUid,
        req.body?.projectId
      );
      if (!activeRoot) {
        res.status(404).json({ error: 'No hay proyecto activo.' });
        return;
      }
      const backend = await previewBackendRunner.restart(ownerUid, activeRoot);
      res.status(backend.state === 'error' ? 500 : backend.state === 'blocked' ? 403 : 200).json({
        backend,
      });
    } catch (err: unknown) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/validate', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const activeRoot = resolveAuthorizedLiveStudioTarget(
        workspace,
        req.body?.projectPath,
        ownerUid
      );
      if (!activeRoot) {
        res.status(404).json({ error: 'No hay proyecto activo para validar.' });
        return;
      }
      const startedAt = Date.now();
      const report = await runLiveStudioWorkspaceValidation(workspace, activeRoot);
      const valIssues: string[] = [
        ...report.completenessIssues.map((ci) => `Incompleto: ${ci.file}`),
        ...report.crossModule.issues.map((cm) => `${cm.fromFile}: ${cm.reason}`),
        ...(report.esbuildBundleError ? [`Bundler: ${report.esbuildBundleError}`] : []),
      ];
      const hasErrors = !report.ok || valIssues.length > 0;
      const errSummary = hasErrors
        ? (valIssues.join(' | ') || 'Validación de Live Studio con incidencias.').slice(0, 800)
        : undefined;
      executionHistory?.record({
        ownerUid,
        source: 'live_studio',
        agentName: 'Live Studio Validator',
        operation: 'live_studio_validate',
        componentOrFile: activeRoot,
        providerName: 'local-validator',
        modelId: report.runtime.projectType || 'unknown',
        status: hasErrors ? 'failed' : 'success',
        durationMs: Date.now() - startedAt,
        originalError: errSummary,
        finalError: errSummary,
      });
      res.json({
        ...report,
        projectPath: activeRoot,
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  return router;
}

export function createLivePreviewMiddleware(
  workspace: WorkspaceManager
): express.RequestHandler {
  return async (req, res) => {
    const isApiProxyPath = /^\/p\/[^/]+\/__api(?:\/|$)/.test(String(req.path || ''));
    if (isApiProxyPath && req.method === 'OPTIONS') {
      const reqOrigin = String(req.headers.origin || '');
      res.setHeader('Access-Control-Allow-Origin', reqOrigin === 'null' ? 'null' : '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,Accept');
      res.status(204).end();
      return;
    }
    if (!isApiProxyPath && req.method !== 'GET' && req.method !== 'HEAD') {
      res.status(405).send('Método no permitido en vista previa.');
      return;
    }

    const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    const secFetchMode = String(req.headers['sec-fetch-mode'] || '').toLowerCase();
    const reqOrigin = String(req.headers.origin || '').trim();
    if (
      secFetchSite === 'cross-site' &&
      secFetchMode === 'cors' &&
      reqOrigin !== 'null'
    ) {
      res.status(403).send('Acceso cross-site bloqueado.');
      return;
    }

    const tokenMatch = String(req.path || '').match(/^\/p\/([^/]+)(\/.*)?$/);
    if (!tokenMatch) {
      res
        .status(401)
        .type('text/plain')
        .send('Se requiere un token de vista previa autenticado.');
      return;
    }

    let rawToken = '';
    try {
      rawToken = decodeURIComponent(tokenMatch[1]);
    } catch {
      res.status(403).type('text/plain').send('Token de vista previa malformado.');
      return;
    }
    const tokenPayloadCheck = verifyPreviewToken(rawToken);
    if (!tokenPayloadCheck.valid || !tokenPayloadCheck.bridgeNonce) {
      const isExpired = tokenPayloadCheck.reason === 'expired';
      res.setHeader('X-Minato-Preview-Error', isExpired ? 'expired' : 'invalid');
      res
        .status(isExpired ? 401 : 403)
        .type('text/plain')
        .send(
          isExpired
            ? 'El token de vista previa expiró. Live Studio lo renovará automáticamente.'
            : 'Token de vista previa inválido, expirado o perteneciente a otro proyecto.'
        );
      return;
    }

    const previewOwnerUid = tokenPayloadCheck.ownerUid || 'local';
    // Authorize strictly against the project encoded inside the signed token so switching
    // active projects or restarting the backend does not break an open preview tab.
    const signedProjectPath = tokenPayloadCheck.projectPath || '';
    const authorizedRoot = signedProjectPath
      ? workspace.getAuthorizedProjectPath(signedProjectPath, previewOwnerUid)
      : workspace.getActivePath(previewOwnerUid);
    if (!authorizedRoot) {
      const activeForOwner = workspace.getActivePath(previewOwnerUid);
      if (signedProjectPath && activeForOwner && path.resolve(signedProjectPath) !== path.resolve(activeForOwner)) {
        res.setHeader('X-Minato-Preview-Error', 'cross_project');
        res
          .status(403)
          .type('text/plain')
          .send('Token de vista previa inválido, expirado o perteneciente a otro proyecto.');
        return;
      }
      res.setHeader('X-Minato-Preview-Error', 'project_missing');
      res
        .status(404)
        .type('text/plain')
        .send('El proyecto de esta vista previa no está disponible localmente en este backend.');
      return;
    }

    const tokenCheck = verifyPreviewToken(rawToken, authorizedRoot);
    if (!tokenCheck.valid || !tokenCheck.bridgeNonce) {
      res.setHeader('X-Minato-Preview-Error', tokenCheck.reason || 'invalid');
      res
        .status(403)
        .type('text/plain')
        .send('Token de vista previa inválido, expirado o perteneciente a otro proyecto.');
      return;
    }
    const activeRoot = authorizedRoot;

    const previewSubPath = tokenMatch[2] || '/';
    // Isolated Full-Stack API proxy: forwards ONLY to the owner's loopback preview backend (never port 3000)
    if (previewSubPath === '/__api' || previewSubPath.startsWith('/__api/')) {
      if (reqOrigin === 'null') {
        res.setHeader('Access-Control-Allow-Origin', 'null');
        res.setHeader('Vary', 'Origin');
      }
      const targetPort = previewBackendRunner.getRunningPort(previewOwnerUid, activeRoot);
      if (!targetPort) {
        res.status(503).json({
          error: 'Backend detenido en vista previa.',
          category: 'backend_connection_error',
          suggestion: 'Inicia el backend aislado del proyecto desde Live Studio.',
        });
        return;
      }
      const apiTail = previewSubPath.slice('/__api'.length) || '/';
      const rawQuery = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
      const upstreamPath = `/api${apiTail.startsWith('/') ? apiTail : `/${apiTail}`}${rawQuery}`;
      const fwdHeaders: http.OutgoingHttpHeaders = {};
      for (const [hk, hv] of Object.entries(req.headers)) {
        if (!hv) continue;
        const low = hk.toLowerCase();
        if (low === 'host' || low === 'connection' || low === 'cookie' || low === 'origin' || low === 'referer') {
          continue;
        }
        fwdHeaders[hk] = hv;
      }
      fwdHeaders.host = `127.0.0.1:${targetPort}`;
      const proxyReq = http.request(
        {
          host: '127.0.0.1',
          port: targetPort,
          method: req.method,
          path: upstreamPath,
          headers: fwdHeaders,
          timeout: 15_000,
        },
        (proxyRes) => {
          res.status(proxyRes.statusCode || 502);
          for (const [rk, rv] of Object.entries(proxyRes.headers)) {
            if (!rv) continue;
            const low = rk.toLowerCase();
            if (low === 'set-cookie' || low === 'transfer-encoding') continue;
            res.setHeader(rk, rv);
          }
          if (reqOrigin === 'null') {
            res.setHeader('Access-Control-Allow-Origin', 'null');
          }
          proxyRes.pipe(res);
        }
      );
      proxyReq.on('error', (err) => {
        if (!res.headersSent) {
          res.status(502).json({
            error: `No se pudo conectar con el backend aislado: ${err.message}`,
            category: 'backend_connection_error',
          });
        }
      });
      proxyReq.on('timeout', () => {
        proxyReq.destroy();
        if (!res.headersSent) {
          res.status(504).json({
            error: 'Tiempo de espera agotado conectando con el backend aislado.',
            category: 'backend_connection_error',
          });
        }
      });
      req.pipe(proxyReq);
      return;
    }

    const files = workspace.listFiles('', activeRoot, getProjectListMaxFiles(), previewOwnerUid);
    const runtime = detectProjectRuntime(activeRoot, files);
    const entryOverride =
      typeof req.query.entry === 'string' ? req.query.entry.trim().replace(/^\/+/, '') : '';
    let reqPath = String(previewSubPath || '/').replace(/^\/+/, '');
    if (!reqPath) {
      if (entryOverride) {
        reqPath = entryOverride;
      } else if (runtime.previewEntry) {
        reqPath = runtime.previewEntry;
      } else {
        res.status(404).type('text/plain').send('El proyecto activo no tiene index.html.');
        return;
      }
    } else if (entryOverride && reqPath === 'index.html') {
      reqPath = entryOverride;
    }

    const isExplicitHtmlRequest = /\.html?$/i.test(reqPath);
    const tryPaths = [reqPath];
    if (
      !isExplicitHtmlRequest &&
      runtime.previewEntry &&
      runtime.previewEntry.includes('/')
    ) {
      const entryDir = path.posix.dirname(runtime.previewEntry);
      if (entryDir && entryDir !== '.' && !reqPath.startsWith(`${entryDir}/`)) {
        tryPaths.push(`${entryDir}/${reqPath}`);
      }
    }
    if (
      !isExplicitHtmlRequest &&
      fs.existsSync(path.join(activeRoot, 'dist', 'index.html')) &&
      !reqPath.startsWith('dist/')
    ) {
      tryPaths.push(`dist/${reqPath}`);
    }
    if (!isExplicitHtmlRequest && !reqPath.startsWith('public/')) {
      tryPaths.push(`public/${reqPath}`);
    }
    if (/\.(ts|tsx|jsx|js)$/i.test(reqPath) === false && !path.extname(reqPath)) {
      tryPaths.push(`${reqPath}.tsx`, `${reqPath}.ts`, `${reqPath}.jsx`, `${reqPath}.js`);
    }

    let resolvedTarget: string | null = null;
    let resolvedRelPath = reqPath;
    for (const candidate of tryPaths) {
      try {
        const candidatePath = workspace.safePath(
          candidate,
          activeRoot,
          false,
          previewOwnerUid
        );
        if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
          resolvedTarget = candidatePath;
          resolvedRelPath = candidate;
          break;
        }
      } catch {
        continue;
      }
    }

    if (!resolvedTarget) {
      res.status(404).type('text/plain').send(`Archivo no encontrado en vista previa: ${reqPath}`);
      return;
    }

    const ext = path.extname(resolvedTarget).toLowerCase();
    const mime = MIME_MAP[ext] || 'application/octet-stream';
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const frameAncestorsList = ["'self'"];
    if (process.env.K_SERVICE || process.env.APP_URL?.includes('.run.app')) {
      frameAncestorsList.push(
        'https://aistudio.google.com',
        'https://makersuite.google.com',
        'https://*.corp.google.com',
        'https://*.usercontent.goog',
        'https://*.googleusercontent.com'
      );
    }
    const extraAncestors = process.env.MINATO_FRAME_ANCESTORS?.trim();
    if (extraAncestors) {
      frameAncestorsList.push(extraAncestors);
    }

    const reqHost = extractValidatedHost(
      req.headers['x-forwarded-host'] || req.headers.host
    );
    const appUrlOrigin = (() => {
      const raw = process.env.APP_URL?.trim();
      if (!raw) return '';
      try {
        return new URL(raw).origin;
      } catch {
        return '';
      }
    })();
    const proto =
      isHttpsRequest(req) ||
      (reqHost && appUrlOrigin.startsWith('https://') && appUrlOrigin.includes(reqHost))
        ? 'https'
        : 'http';
    const previewOriginEnv = process.env.MINATO_PREVIEW_ORIGIN?.trim().replace(/\/+$/, '') || '';
    const previewBaseOrigin =
      previewOriginEnv || (reqHost ? `${proto}://${reqHost}` : '');
    const previewScopedSrc = previewBaseOrigin
      ? `${previewBaseOrigin}/live-preview/`
      : '';

    const defaultSources = [
      "'self'",
      previewScopedSrc,
      "'unsafe-inline'",
      "'unsafe-eval'",
      'data:',
      'blob:',
    ].filter(Boolean);
    const scriptSources = [
      "'self'",
      previewScopedSrc,
      "'unsafe-inline'",
      "'unsafe-eval'",
      'data:',
      'blob:',
      'https://cdn.tailwindcss.com',
      'https://unpkg.com',
      'https://cdn.jsdelivr.net',
      'https://esm.sh',
      'https://cdnjs.cloudflare.com',
      'https://apis.google.com',
      'https://www.gstatic.com',
      'https://accounts.google.com',
    ].filter(Boolean);
    const frameSources = [
      "'self'",
      previewScopedSrc,
      'https://*.firebaseapp.com',
      'https://accounts.google.com',
      'https://apis.google.com',
    ].filter(Boolean);
    const styleSources = [
      "'self'",
      previewScopedSrc,
      "'unsafe-inline'",
      'https:',
    ].filter(Boolean);
    const fontSources = ["'self'", previewScopedSrc, 'data:', 'https:'].filter(
      Boolean
    );
    const connectSources = [
      "'self'",
      previewScopedSrc,
      'data:',
      'blob:',
      'https://esm.sh',
      'https://unpkg.com',
      'https://cdn.jsdelivr.net',
      'https://cdnjs.cloudflare.com',
      'https://*.googleapis.com',
      'https://*.firebaseio.com',
      'https://*.gstatic.com',
      'wss://*.firebaseio.com',
      'https://accounts.google.com',
      'https://apis.google.com',
    ].filter(Boolean);
    const baseUriSources = ["'self'", previewScopedSrc].filter(Boolean);

    res.setHeader(
      'Content-Security-Policy',
      `default-src ${defaultSources.join(' ')}; script-src ${scriptSources.join(' ')}; frame-src ${frameSources.join(' ')}; style-src ${styleSources.join(' ')}; img-src * data: blob:; font-src ${fontSources.join(' ')}; connect-src ${connectSources.join(' ')}; frame-ancestors ${frameAncestorsList.join(' ')}; object-src 'none'; base-uri ${baseUriSources.join(' ')}`
    );

    if (previewOriginEnv) {
      res.setHeader('Access-Control-Allow-Origin', previewOriginEnv);
      res.setHeader('Vary', 'Origin');
    } else if (reqOrigin === 'null') {
      res.setHeader('Access-Control-Allow-Origin', 'null');
      res.setHeader('Vary', 'Origin');
    }

    if (ext === '.html' || ext === '.htm') {
      const rawHtml = fs.readFileSync(resolvedTarget, 'utf-8');
      const normalizedRel = resolvedRelPath.split(path.sep).join('/');
      const relDir = path.posix.dirname(normalizedRel);
      const encodedDir =
        relDir && relDir !== '.'
          ? `${relDir
              .split('/')
              .map((seg) => encodeURIComponent(seg))
              .join('/')}/`
          : '';
      const isDistEntry = normalizedRel === 'dist/index.html' || normalizedRel.startsWith('dist/');
      const html = await rewriteHtmlForPreview(
        workspace,
        rawHtml,
        encodeURIComponent(rawToken),
        relDir,
        encodedDir,
        tokenCheck.bridgeNonce,
        activeRoot,
        isDistEntry,
        normalizedRel,
        previewOwnerUid
      );
      res.type('text/html; charset=utf-8').send(html);
      return;
    }

    if (ext === '.css' && req.headers['sec-fetch-dest'] === 'script') {
      const cssText = fs.readFileSync(resolvedTarget, 'utf-8');
      const jsCssModule = `(function(){var s=document.createElement('style');s.setAttribute('data-minato-css',${JSON.stringify(resolvedRelPath)});s.textContent=${JSON.stringify(cssText)};document.head.appendChild(s);})();export default true;\n`;
      res.type('application/javascript; charset=utf-8').send(jsCssModule);
      return;
    }

    if (ext === '.ts' || ext === '.tsx' || ext === '.jsx' || (ext === '.js' && req.query.bundle === '1')) {
      if (req.query.bundle !== '0') {
        const compat = resolveCompatibleModuleRoot(activeRoot, resolvedTarget);
        if (compat.moduleRoot) {
          try {
            const bundled = await bundlePreviewModuleWithEsbuild(
              resolvedTarget,
              activeRoot,
              false,
              { moduleRoot: compat.moduleRoot, resolveMode: compat.mode, minify: true }
            );
            res.type('application/javascript; charset=utf-8').send(bundled.code);
            return;
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            res
              .status(200)
              .type('application/javascript; charset=utf-8')
              .send(
                `if (window.__minatoShowPreviewError) window.__minatoShowPreviewError('Error compilando módulo de vista previa', ${JSON.stringify(msg)}); console.error(${JSON.stringify(msg)});`
              );
            return;
          }
        }
      }

      try {
        const tsModule = await import('typescript');
        const ts = tsModule.default || tsModule;
        const raw = fs.readFileSync(resolvedTarget, 'utf-8');
        let transpiled = ts.transpileModule(raw, {
          compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ESNext,
            jsx: ts.JsxEmit.ReactJSX,
            sourceMap: false,
          },
          reportDiagnostics: true,
          fileName: path.basename(resolvedTarget),
        });
        let firstDiag = transpiled.diagnostics?.[0];
        if (firstDiag && ext === '.jsx') {
          const tsxRetry = ts.transpileModule(raw, {
            compilerOptions: {
              target: ts.ScriptTarget.ES2022,
              module: ts.ModuleKind.ESNext,
              jsx: ts.JsxEmit.ReactJSX,
              sourceMap: false,
            },
            reportDiagnostics: true,
            fileName: path.basename(resolvedTarget).replace(/\.jsx$/i, '.tsx'),
          });
          if (!tsxRetry.diagnostics?.length) {
            transpiled = tsxRetry;
            firstDiag = undefined;
          }
        }
        if (firstDiag) {
          const msg = ts.flattenDiagnosticMessageText(firstDiag.messageText, ' ');
          res
            .status(200)
            .type('application/javascript; charset=utf-8')
            .send(
              `if (window.__minatoShowPreviewError) window.__minatoShowPreviewError(${JSON.stringify(`Error TypeScript en ${resolvedRelPath}`)}, ${JSON.stringify(msg)}); console.error(${JSON.stringify(msg)});`
            );
          return;
        }
        res.type('application/javascript; charset=utf-8').send(transpiled.outputText);
        return;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        res
          .status(200)
          .type('application/javascript; charset=utf-8')
          .send(
            `if (window.__minatoShowPreviewError) window.__minatoShowPreviewError('Error transpilando TypeScript', ${JSON.stringify(msg)}); console.error(${JSON.stringify(msg)});`
          );
        return;
      }
    }

    res.type(mime);
    res.sendFile(resolvedTarget);
  };
}

/**
 * Proxies WebSocket upgrade requests targeting /live-preview/p/<token>/__ws/...
 * strictly to the authenticated owner's running isolated preview backend on 127.0.0.1.
 */
export function attachPreviewBackendWsProxy(
  server: http.Server,
  workspace: WorkspaceManager
): void {
  server.on('upgrade', (req, clientSocket, head) => {
    const rawUrl = String(req.url || '');
    const m = rawUrl.match(/^\/live-preview\/p\/([^/]+)\/__ws(\/.*)?$/);
    if (!m) return;

    let rawToken = '';
    try {
      rawToken = decodeURIComponent(m[1]);
    } catch {
      clientSocket.destroy();
      return;
    }
    const tokenPayloadCheck = verifyPreviewToken(rawToken);
    if (!tokenPayloadCheck.valid) {
      clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    const ownerUid = tokenPayloadCheck.ownerUid || 'local';
    const signedProjectPath = tokenPayloadCheck.projectPath || '';
    const activeRoot = signedProjectPath
      ? workspace.getAuthorizedProjectPath(signedProjectPath, ownerUid)
      : workspace.getActivePath(ownerUid);
    if (!activeRoot || !verifyPreviewToken(rawToken, activeRoot).valid) {
      clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    const targetPort = previewBackendRunner.getRunningPort(ownerUid, activeRoot);
    if (!targetPort) {
      clientSocket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    const upstreamPath = m[2] || '/';
    const upstreamSocket = net.connect(targetPort, '127.0.0.1', () => {
      const headerLines = [`GET ${upstreamPath} HTTP/1.1`, `Host: 127.0.0.1:${targetPort}`];
      for (const [k, v] of Object.entries(req.headers)) {
        const low = k.toLowerCase();
        if (low === 'host' || low === 'cookie' || low === 'origin' || !v) continue;
        headerLines.push(`${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
      }
      upstreamSocket.write(`${headerLines.join('\r\n')}\r\n\r\n`);
      if (head && head.length > 0) upstreamSocket.write(head);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });
    upstreamSocket.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstreamSocket.destroy());
  });
}
