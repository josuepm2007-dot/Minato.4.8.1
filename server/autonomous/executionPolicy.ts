import path from 'node:path';
import type {
  ExecutionEffectLevel,
  ExecutionPolicy,
  ExecutionPolicyMode,
  PermissionCategory,
  PermissionRiskLevel,
  UniversalToolDescriptor,
} from './types.ts';

export const READ_ONLY_ALLOWED_PERMISSIONS = new Set<PermissionCategory>([
  'READ',
  'file_read',
  'web_read',
  'browser_navigate',
  'screen_capture',
  'mcp_tool_read',
]);

export const READ_ONLY_ALLOWED_TOOL_IDS = new Set<string>([
  'native:workspace.inspect',
  'native:workspace.list',
  'native:workspace.read',
  'native:workspace.git_status',
  'native:workspace.git_diff',
  'native:workflow.status',
  'native:browser.extract',
  'native:computer_use.probe',
]);

export const READ_ONLY_BLOCKED_TOOL_IDS = new Set<string>([
  'native:workspace.write',
  'native:workspace.mkdir',
  'native:workspace.delete',
  'native:workspace.sandbox',
  'native:workspace.test_runner',
  'native:workflow.engine',
  'native:workflow.run',
  'native:workflow.organize_propose',
  'native:browser.interact',
  'native:browser.research',
  'native:computer_use.interact',
  'native:computer_use.linux_worker',
]);

const SECRET_FILE_BASENAME_PATTERNS: RegExp[] = [
  /^\.env(?:\.(?!example$|sample$|template$).+)?$/i,
  /^\.minato-signing-key$/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^\.pypirc$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore)$/i,
  /^credentials\.json$/i,
  /^secrets?\.json$/i,
  /^key-pool-state\.json$/i,
  /^autonomous-permissions\.json$/i,
  /service[-_]?account.*\.json$/i,
  /vault.*\.(?:enc|json|bin)$/i,
];

const SECRET_DIR_SEGMENTS = new Set(['.ssh', '.gnupg', '.aws', '.minato', '.kube']);

/**
 * Detects paths that hold real credentials, signing keys, vaults, or secrets.
 * Intentionally does NOT flag `.env.example` or source code modules such as `credentialService.ts`.
 */
export function isSensitiveSecretPath(relOrAbsPath: string): boolean {
  const normalized = String(relOrAbsPath || '').replace(/\\/g, '/').trim();
  if (!normalized) return false;
  const segments = normalized.split('/').filter(Boolean);
  for (const seg of segments) {
    if (SECRET_DIR_SEGMENTS.has(seg.toLowerCase())) return true;
  }
  const base = path.posix.basename(normalized);
  if (!base || base === '.' || base === '..') return false;
  return SECRET_FILE_BASENAME_PATTERNS.some((re) => re.test(base));
}

/**
 * Classifies real operational effect into READ | CONTROLLED | WRITE | SENSITIVE
 * while keeping PermissionRiskLevel ('LOW' | 'CONTROLLED' | 'SENSITIVE') compatible.
 */
export function classifyEffectLevel(input: {
  mode?: ExecutionPolicyMode;
  isReadOnly?: boolean;
  riskLevel?: PermissionRiskLevel;
  permissionCategory?: PermissionCategory;
}): ExecutionEffectLevel {
  if (
    input.isReadOnly === true ||
    input.mode === 'READ' ||
    input.permissionCategory === 'READ' ||
    input.permissionCategory === 'file_read' ||
    input.permissionCategory === 'web_read' ||
    input.permissionCategory === 'mcp_tool_read' ||
    input.permissionCategory === 'screen_capture' ||
    input.permissionCategory === 'browser_navigate'
  ) {
    return 'READ';
  }
  if (
    input.riskLevel === 'SENSITIVE' ||
    input.mode === 'SENSITIVE' ||
    input.permissionCategory === 'security_config' ||
    input.permissionCategory === 'file_delete' ||
    input.permissionCategory === 'external_send'
  ) {
    return 'SENSITIVE';
  }
  if (
    input.permissionCategory === 'file_write' ||
    input.permissionCategory === 'mcp_tool_mutate' ||
    input.mode === 'MUTATION'
  ) {
    return 'WRITE';
  }
  return 'CONTROLLED';
}

export function createExecutionPolicy(input: {
  mode: ExecutionPolicyMode;
  isReadOnly?: boolean;
  riskLevel?: PermissionRiskLevel;
  effectLevel?: ExecutionEffectLevel;
  permissionCategory?: PermissionCategory;
  explicitWriteForbidden?: boolean;
  inheritedFromTaskId?: string;
}): Readonly<ExecutionPolicy> {
  if (input.mode === 'READ' || input.isReadOnly === true) {
    return Object.freeze({
      mode: 'READ' as const,
      isReadOnly: true,
      riskLevel: 'LOW' as const,
      effectLevel: 'READ' as const,
      permissionCategory: 'READ' as const,
      explicitWriteForbidden: Boolean(input.explicitWriteForbidden),
      ...(input.inheritedFromTaskId ? { inheritedFromTaskId: input.inheritedFromTaskId } : {}),
    });
  }
  const riskLevel: PermissionRiskLevel =
    input.mode === 'SENSITIVE'
      ? 'SENSITIVE'
      : input.riskLevel || (input.mode === 'MUTATION' ? 'CONTROLLED' : 'LOW');
  const permissionCategory: PermissionCategory =
    input.permissionCategory ||
    (riskLevel === 'SENSITIVE' ? 'security_config' : input.mode === 'MUTATION' ? 'file_write' : 'READ');
  const effectLevel =
    input.effectLevel ||
    classifyEffectLevel({
      mode: input.mode,
      isReadOnly: false,
      riskLevel,
      permissionCategory,
    });
  return Object.freeze({
    mode: input.mode,
    isReadOnly: false,
    riskLevel,
    effectLevel,
    permissionCategory,
    explicitWriteForbidden: Boolean(input.explicitWriteForbidden),
    ...(input.inheritedFromTaskId ? { inheritedFromTaskId: input.inheritedFromTaskId } : {}),
  });
}

/**
 * Resolves a child task's immutable execution policy from its parent's policy.
 * HARD INVARIANT: A child task can NEVER weaken or drop a parent's READ restriction
 * or explicitWriteForbidden constraint.
 */
export function resolveChildExecutionPolicy(
  parentPolicy: Readonly<ExecutionPolicy> | undefined,
  parentTaskId: string | undefined,
  requested: {
    mode?: ExecutionPolicyMode;
    isReadOnly?: boolean;
    riskLevel?: PermissionRiskLevel;
    effectLevel?: ExecutionEffectLevel;
    permissionCategory?: PermissionCategory;
    explicitWriteForbidden?: boolean;
  }
): Readonly<ExecutionPolicy> {
  if (parentPolicy?.isReadOnly === true || parentPolicy?.mode === 'READ') {
    return Object.freeze({
      mode: 'READ' as const,
      isReadOnly: true,
      riskLevel: 'LOW' as const,
      effectLevel: 'READ' as const,
      permissionCategory: 'READ' as const,
      explicitWriteForbidden: Boolean(parentPolicy.explicitWriteForbidden || requested.explicitWriteForbidden),
      inheritedFromTaskId: parentPolicy.inheritedFromTaskId || parentTaskId,
    });
  }
  const mode: ExecutionPolicyMode =
    requested.mode || (requested.isReadOnly ? 'READ' : requested.riskLevel === 'SENSITIVE' ? 'SENSITIVE' : 'CONVERSATIONAL');
  return createExecutionPolicy({
    mode,
    isReadOnly: requested.isReadOnly,
    riskLevel: requested.riskLevel,
    effectLevel: requested.effectLevel,
    permissionCategory: requested.permissionCategory,
    explicitWriteForbidden: Boolean(parentPolicy?.explicitWriteForbidden || requested.explicitWriteForbidden),
    inheritedFromTaskId: parentPolicy?.inheritedFromTaskId || parentTaskId,
  });
}

/**
 * Single authoritative check for whether a tool is permitted under an immutable READ policy.
 * Uses an explicit allowlist for native tools and strict permission + risk checks for MCP/cap tools.
 */
export function getReadOnlyBlockReason(
  tool: Pick<UniversalToolDescriptor, 'id' | 'permissions' | 'riskLevel'>
): string | null {
  if (READ_ONLY_BLOCKED_TOOL_IDS.has(tool.id)) {
    const perms = tool.permissions.length > 0 ? tool.permissions.join(', ') : tool.riskLevel;
    return `Herramienta bloqueada en modo solo lectura (${perms}): puede producir modificaciones o efectos secundarios.`;
  }

  const disallowed = tool.permissions.filter((p) => !READ_ONLY_ALLOWED_PERMISSIONS.has(p));
  if (disallowed.length > 0) {
    return `Herramienta bloqueada en modo solo lectura: requiere permiso(s) no permitidos (${disallowed.join(', ')}).`;
  }
  if (tool.riskLevel !== 'LOW') {
    return `Herramienta bloqueada en modo solo lectura: nivel de riesgo ${tool.riskLevel}.`;
  }

  if (tool.id.startsWith('native:')) {
    if (!READ_ONLY_ALLOWED_TOOL_IDS.has(tool.id)) {
      return `Herramienta nativa "${tool.id}" no figura en la lista blanca de solo lectura.`;
    }
    return null;
  }

  if (tool.id.startsWith('mcp:')) {
    if (tool.permissions.length === 0 || tool.permissions.some((p) => p !== 'mcp_tool_read')) {
      return `Herramienta MCP "${tool.id}" no está verificada como solo lectura.`;
    }
    return null;
  }

  if (tool.id.startsWith('cap:')) {
    if (tool.permissions.some((p) => p !== 'file_read' && p !== 'READ')) {
      return `Capacidad "${tool.id}" requiere permisos fuera de solo lectura.`;
    }
    return null;
  }

  return `Herramienta "${tool.id}" bloqueada en modo solo lectura: origen no verificado en lista blanca.`;
}

export function isToolReadOnlySafe(
  tool: Pick<UniversalToolDescriptor, 'id' | 'permissions' | 'riskLevel'>
): boolean {
  return getReadOnlyBlockReason(tool) === null;
}

export function isPolicyMutationBlocked(policy: Readonly<ExecutionPolicy> | undefined | null): boolean {
  return Boolean(policy && (policy.isReadOnly === true || policy.mode === 'READ'));
}
