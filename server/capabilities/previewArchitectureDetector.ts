import fs from 'node:fs';
import path from 'node:path';

export type ProjectArchitectureKind = 'frontend' | 'backend' | 'fullstack' | 'unknown';

export type PreviewStackTag =
  | 'html'
  | 'react'
  | 'vite'
  | 'nextjs'
  | 'express'
  | 'node'
  | 'websocket'
  | 'firebase'
  | 'firestore'
  | 'firebase-auth'
  | 'database'
  | 'tailwind'
  | 'three'
  | 'typescript'
  | 'rest-api';

export interface FirebaseConfigAudit {
  status: 'not-used' | 'configured' | 'incomplete' | 'duplicate-init';
  hasConfigFile: boolean;
  configFile?: string;
  projectId?: string;
  authDomain?: string;
  firestoreDatabaseId?: string;
  hasApiKey: boolean;
  hasAppId: boolean;
  hasMessagingSenderId: boolean;
  hasStorageBucket: boolean;
  usesAuth: boolean;
  usesFirestore: boolean;
  usesStorage: boolean;
  usesFunctions: boolean;
  usesAnalytics: boolean;
  usesGooglePopup: boolean;
  initializeAppCount: number;
  initializeAppFiles: string[];
  missingFirestoreDbId: boolean;
  hasMisleadingOfflineLog: boolean;
  warnings: string[];
}

export interface DetectedBackendCandidate {
  entryFile: string;
  scriptName?: string;
  command: string;
  args: string[];
  runtime: 'node' | 'tsx';
  usesViteMiddleware: boolean;
  usesWebSocket: boolean;
  requiresSecrets: boolean;
  missingSecretHints: string[];
  safeToSpawn: boolean;
  reason?: string;
}

export interface ProjectArchitectureReport {
  kind: ProjectArchitectureKind;
  stack: PreviewStackTag[];
  hasFrontendEntry: boolean;
  frontendEntry?: string;
  hasBackendEntry: boolean;
  backendCandidate?: DetectedBackendCandidate;
  hasPackageJson: boolean;
  packageName?: string;
  scripts: Record<string, string>;
  declaredPort?: number;
  apiRoutesDetected: string[];
  envVarsReferenced: string[];
  firebase: FirebaseConfigAudit;
  hasOwnNodeModules: boolean;
  hasDistBuild: boolean;
}

const SECRET_ENV_RE = /(?:SECRET|TOKEN|API_KEY|PASSWORD|PRIVATE_KEY|CREDENTIAL|OAUTH_CLIENT_SECRET|GEMINI_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY)/i;

function safeReadText(filePath: string, maxBytes = 256_000): string {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > maxBytes) return '';
    return fs.readFileSync(filePath, 'utf-8');
  } catch {
    return '';
  }
}

function collectProjectFilesShallow(projectRoot: string, maxDepth = 3, maxFiles = 250): string[] {
  const out: string[] = [];
  const skip = new Set(['node_modules', 'dist', '.git', '.aistudio', '.next', 'coverage', 'build']);
  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth || out.length >= maxFiles || !fs.existsSync(dir)) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (out.length >= maxFiles) return;
      if (skip.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else {
        out.push(path.relative(projectRoot, full).split(path.sep).join('/'));
      }
    }
  };
  walk(projectRoot, 0);
  return out;
}

export function auditProjectFirebaseConfig(
  projectRoot: string,
  relFiles?: string[]
): FirebaseConfigAudit {
  const files = relFiles || collectProjectFilesShallow(projectRoot);
  const warnings: string[] = [];

  const configCandidates = [
    'firebase-applet-config.json',
    'src/firebase-applet-config.json',
    'firebase-config.json',
    'src/firebase-config.json',
  ];
  let configFile: string | undefined;
  let parsedConfig: Record<string, unknown> = {};
  for (const rel of configCandidates) {
    const full = path.join(projectRoot, rel);
    if (!fs.existsSync(full)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(full, 'utf-8')) as Record<string, unknown>;
      if (raw && typeof raw === 'object') {
        configFile = rel;
        parsedConfig = raw;
        break;
      }
    } catch {
      warnings.push(`${rel} contiene JSON inválido.`);
    }
  }

  let usesFirebaseImport = false;
  let usesAuth = false;
  let usesFirestore = false;
  let usesStorage = false;
  let usesFunctions = false;
  let usesAnalytics = false;
  let usesGooglePopup = false;
  let initializeAppCount = 0;
  const initializeAppFiles: string[] = [];
  let missingFirestoreDbId = false;
  let hasMisleadingOfflineLog = false;

  for (const rel of files) {
    if (!/\.(?:tsx?|jsx?|mjs|cjs)$/i.test(rel)) continue;
    if (/^(?:tests|__tests__|scripts)\//i.test(rel) || /\.(?:test|spec)\.[jt]sx?$/i.test(rel)) {
      continue;
    }
    const text = safeReadText(path.join(projectRoot, rel));
    if (!text) continue;
    if (/from\s+["']firebase\//.test(text)) usesFirebaseImport = true;
    if (/from\s+["']firebase\/auth["']/.test(text)) usesAuth = true;
    if (/from\s+["']firebase\/firestore["']/.test(text)) usesFirestore = true;
    if (/from\s+["']firebase\/storage["']/.test(text)) usesStorage = true;
    if (/from\s+["']firebase\/functions["']/.test(text)) usesFunctions = true;
    if (/from\s+["']firebase\/analytics["']/.test(text)) usesAnalytics = true;
    if (/signInWithPopup|GoogleAuthProvider/.test(text)) usesGooglePopup = true;

    const initMatches = text.match(/\binitializeApp\s*\(/g);
    if (initMatches && initMatches.length > 0 && !/import\s*\{[^}]*initializeApp/.test(initMatches[0])) {
      initializeAppCount += initMatches.length;
      initializeAppFiles.push(rel);
    }

    if (/getFirestore\s*\(\s*[A-Za-z_$][\w$]*\s*\)/.test(text) && !/getFirestore\s*\(\s*[^,]+,/.test(text)) {
      if (parsedConfig.firestoreDatabaseId && parsedConfig.firestoreDatabaseId !== '(default)') {
        missingFirestoreDbId = true;
      }
    }
    if (/Please check your Firebase configuration/i.test(text) && /the client is offline/i.test(text)) {
      hasMisleadingOfflineLog = true;
    }
  }

  const hasApiKey = Boolean(typeof parsedConfig.apiKey === 'string' && parsedConfig.apiKey.trim());
  const hasAppId = Boolean(typeof parsedConfig.appId === 'string' && parsedConfig.appId.trim());
  const hasMessagingSenderId = Boolean(
    typeof parsedConfig.messagingSenderId === 'string' && parsedConfig.messagingSenderId.trim()
  );
  const hasStorageBucket = Boolean(
    typeof parsedConfig.storageBucket === 'string' && parsedConfig.storageBucket.trim()
  );
  const projectId =
    typeof parsedConfig.projectId === 'string' ? parsedConfig.projectId.trim() : undefined;
  const authDomain =
    typeof parsedConfig.authDomain === 'string' ? parsedConfig.authDomain.trim() : undefined;
  const firestoreDatabaseId =
    typeof parsedConfig.firestoreDatabaseId === 'string'
      ? parsedConfig.firestoreDatabaseId.trim()
      : undefined;

  if (!usesFirebaseImport && !configFile) {
    return {
      status: 'not-used',
      hasConfigFile: false,
      hasApiKey: false,
      hasAppId: false,
      hasMessagingSenderId: false,
      hasStorageBucket: false,
      usesAuth: false,
      usesFirestore: false,
      usesStorage: false,
      usesFunctions: false,
      usesAnalytics: false,
      usesGooglePopup: false,
      initializeAppCount: 0,
      initializeAppFiles: [],
      missingFirestoreDbId: false,
      hasMisleadingOfflineLog: false,
      warnings,
    };
  }

  if (initializeAppCount > 1) {
    warnings.push(
      `Se detectaron ${initializeAppCount} llamadas a initializeApp() (${initializeAppFiles.join(', ')}).`
    );
  }
  if (missingFirestoreDbId) {
    warnings.push(
      'getFirestore(app) se invoca sin firestoreDatabaseId explícito.'
    );
  }
  if (hasMisleadingOfflineLog) {
    warnings.push(
      'testConnection() registra "Please check your Firebase configuration." ante errores "client is offline" (que suelen ser timeouts de red/WebChannel, no credenciales inválidas).'
    );
  }

  const configComplete = Boolean(configFile && projectId && hasApiKey && hasAppId);
  let status: FirebaseConfigAudit['status'] = 'configured';
  if (!configComplete) {
    status = 'incomplete';
    warnings.push(
      'Faltan campos esenciales en la configuración de Firebase (projectId/apiKey/appId).'
    );
  } else if (initializeAppCount > 1) {
    status = 'duplicate-init';
  }

  return {
    status,
    hasConfigFile: Boolean(configFile),
    configFile,
    projectId,
    authDomain,
    firestoreDatabaseId,
    hasApiKey,
    hasAppId,
    hasMessagingSenderId,
    hasStorageBucket,
    usesAuth,
    usesFirestore,
    usesStorage,
    usesFunctions,
    usesAnalytics,
    usesGooglePopup,
    initializeAppCount,
    initializeAppFiles,
    missingFirestoreDbId,
    hasMisleadingOfflineLog,
    warnings,
  };
}

export function detectProjectArchitecture(projectRoot: string): ProjectArchitectureReport {
  if (!projectRoot || !fs.existsSync(projectRoot)) {
    return {
      kind: 'unknown',
      stack: [],
      hasFrontendEntry: false,
      hasBackendEntry: false,
      hasPackageJson: false,
      scripts: {},
      apiRoutesDetected: [],
      envVarsReferenced: [],
      firebase: auditProjectFirebaseConfig('', []),
      hasOwnNodeModules: false,
      hasDistBuild: false,
    };
  }

  const files = collectProjectFilesShallow(projectRoot);
  const stack = new Set<PreviewStackTag>();
  const hasOwnNodeModules = fs.existsSync(path.join(projectRoot, 'node_modules'));
  const hasDistBuild = fs.existsSync(path.join(projectRoot, 'dist', 'index.html'));

  let pkg: {
    name?: string;
    scripts?: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  } = {};
  const pkgPath = path.join(projectRoot, 'package.json');
  const hasPackageJson = fs.existsSync(pkgPath);
  if (hasPackageJson) {
    try {
      pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as typeof pkg;
    } catch {
      pkg = {};
    }
  }
  const scripts = pkg.scripts || {};
  const allDeps = { ...(pkg.devDependencies || {}), ...(pkg.dependencies || {}) };

  const frontendCandidates = ['dist/index.html', 'index.html', 'public/index.html'];
  const frontendEntry = frontendCandidates.find((c) => fs.existsSync(path.join(projectRoot, c)));
  const hasFrontendEntry = Boolean(frontendEntry);
  if (hasFrontendEntry) stack.add('html');

  if (allDeps.react || allDeps['react-dom']) stack.add('react');
  if (allDeps.vite || files.some((f) => /^vite\.config\./.test(f))) stack.add('vite');
  if (allDeps.next || files.some((f) => /^next\.config\./.test(f))) stack.add('nextjs');
  if (allDeps.express || allDeps.fastify || allDeps.koa || allDeps.hono) stack.add('express');
  if (allDeps.tailwindcss || allDeps['@tailwindcss/vite']) stack.add('tailwind');
  if (allDeps.three || allDeps['@react-three/fiber']) stack.add('three');
  if (allDeps.typescript || files.some((f) => f === 'tsconfig.json')) stack.add('typescript');
  if (allDeps.ws || allDeps['socket.io']) stack.add('websocket');
  if (allDeps.pg || allDeps.mysql2 || allDeps.sqlite3 || allDeps['better-sqlite3'] || allDeps.prisma || allDeps.drizzle) {
    stack.add('database');
  }

  const firebase = auditProjectFirebaseConfig(projectRoot, files);
  if (firebase.status !== 'not-used') stack.add('firebase');
  if (firebase.usesFirestore) {
    stack.add('firestore');
    stack.add('database');
  }
  if (firebase.usesAuth) stack.add('firebase-auth');

  // Detect backend entry files
  const backendEntryCandidates = [
    'server.ts',
    'server.mjs',
    'server.js',
    'server/index.ts',
    'server/index.js',
    'src/server.ts',
    'src/server.js',
    'app.js',
    'index.ts',
    'index.js',
  ];
  let detectedBackendEntry: string | undefined;
  let detectedBackendText = '';
  for (const rel of backendEntryCandidates) {
    const full = path.join(projectRoot, rel);
    if (!fs.existsSync(full)) continue;
    const text = safeReadText(full);
    if (!text) continue;
    const looksLikeServer =
      /\bexpress\s*\(|\bhttp\.createServer\b|\bcreateServer\s*\(|\bapp\.listen\s*\(|\bserver\.listen\s*\(|\bFastify\s*\(|\bnew\s+WebSocketServer\b|\bnew\s+Hono\b/.test(
        text
      );
    if (looksLikeServer) {
      detectedBackendEntry = rel;
      detectedBackendText = text;
      stack.add('node');
      if (/\bexpress\s*\(/.test(text)) stack.add('express');
      if (/WebSocketServer|socket\.io/.test(text)) stack.add('websocket');
      if (/\b(?:app|router)\.(?:get|post|put|patch|delete)\s*\(/.test(text)) stack.add('rest-api');
      break;
    }
  }

  // Scan routes & env vars across server files
  const apiRoutesSet = new Set<string>();
  const envVarsSet = new Set<string>();
  let declaredPort: number | undefined;
  for (const rel of files) {
    if (!/\.(?:ts|tsx|js|jsx|mjs|cjs)$/i.test(rel)) continue;
    if (/^(?:tests|__tests__)\//i.test(rel)) continue;
    const isServerSide = rel === detectedBackendEntry || /^(?:server|api|backend)\//i.test(rel);
    if (!isServerSide) continue;
    const text = safeReadText(path.join(projectRoot, rel));
    if (!text) continue;
    for (const m of text.matchAll(/\b(?:app|router)\.(?:get|post|put|patch|delete)\s*\(\s*["']([^"']+)["']/g)) {
      if (m[1].startsWith('/')) apiRoutesSet.add(m[1]);
    }
    for (const m of text.matchAll(/process\.env\.([A-Z0-9_]+)/g)) {
      envVarsSet.add(m[1]);
    }
    if (!declaredPort) {
      const pm = text.match(/process\.env\.PORT\s*\|\|\s*['"]?(\d{2,5})/);
      if (pm) declaredPort = Number(pm[1]);
    }
  }
  if (apiRoutesSet.size > 0) stack.add('rest-api');

  let backendCandidate: DetectedBackendCandidate | undefined;
  if (detectedBackendEntry) {
    const ext = path.extname(detectedBackendEntry).toLowerCase();
    const isTs = ext === '.ts' || ext === '.mts';
    const scriptName = Object.entries(scripts).find(
      ([k, cmd]) => (k === 'start' || k === 'dev' || k === 'server') && cmd.includes(detectedBackendEntry!)
    )?.[0];
    const usesViteMiddleware = /createViteServer|vite\.middlewares/.test(detectedBackendText);
    const usesWebSocket = /WebSocketServer|socket\.io/.test(detectedBackendText) || stack.has('websocket');
    const missingSecretHints = Array.from(envVarsSet).filter(
      (k) => SECRET_ENV_RE.test(k) && k !== 'MINATO_PREVIEW_SANDBOX'
    );

    const isEngineSelf = path.resolve(projectRoot) === path.resolve(process.cwd());
    backendCandidate = {
      entryFile: detectedBackendEntry,
      scriptName,
      command: isTs ? 'tsx' : 'node',
      args: [detectedBackendEntry],
      runtime: isTs ? 'tsx' : 'node',
      usesViteMiddleware,
      usesWebSocket,
      requiresSecrets: missingSecretHints.length > 0,
      missingSecretHints: missingSecretHints.slice(0, 12),
      safeToSpawn: !isEngineSelf,
      reason: isEngineSelf
        ? 'No se permite lanzar el propio directorio raíz del motor como proceso hijo.'
        : undefined,
    };
  }

  let kind: ProjectArchitectureKind = 'unknown';
  if (hasFrontendEntry && backendCandidate) {
    kind = 'fullstack';
  } else if (backendCandidate) {
    kind = 'backend';
  } else if (hasFrontendEntry) {
    kind = 'frontend';
  }

  return {
    kind,
    stack: Array.from(stack),
    hasFrontendEntry,
    frontendEntry,
    hasBackendEntry: Boolean(backendCandidate),
    backendCandidate,
    hasPackageJson,
    packageName: pkg.name,
    scripts,
    declaredPort,
    apiRoutesDetected: Array.from(apiRoutesSet).slice(0, 30),
    envVarsReferenced: Array.from(envVarsSet).slice(0, 40),
    firebase,
    hasOwnNodeModules,
    hasDistBuild,
  };
}
