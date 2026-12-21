import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MINATO_VERSION } from '../../shared/version.ts';
import { decryptSecret, encryptSecret, redactSecrets } from '../cryptoVault.ts';
import { assertSafeOutboundUrl, safeFetch } from '../netGuard.ts';

export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
  };
  readOnly: boolean;
}

export interface McpResourceDescriptor {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpServerRecordInternal {
  id: string;
  ownerUid: string;
  name: string;
  endpointUrl: string;
  transport: 'streamable_http' | 'sse_http';
  encryptedBearerToken?: string;
  encryptedCustomHeaders?: string;
  enabled: boolean;
  status: 'disconnected' | 'connected' | 'error';
  lastError?: string;
  protocolVersion?: string;
  serverInfo?: { name?: string; version?: string };
  tools: McpToolDescriptor[];
  resources: McpResourceDescriptor[];
  lastConnectedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface McpServerPublic {
  id: string;
  ownerUid: string;
  name: string;
  endpointUrl: string;
  transport: 'streamable_http' | 'sse_http';
  hasAuth: boolean;
  enabled: boolean;
  status: 'disconnected' | 'connected' | 'error';
  lastError?: string;
  protocolVersion?: string;
  serverInfo?: { name?: string; version?: string };
  tools: McpToolDescriptor[];
  resources: McpResourceDescriptor[];
  lastConnectedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface McpActivityLogEntry {
  id: string;
  ownerUid: string;
  serverId: string;
  serverName: string;
  action: 'connect' | 'disconnect' | 'tools_list' | 'resources_list' | 'resource_read' | 'tool_call';
  detail: string;
  ok: boolean;
  durationMs: number;
  timestamp: string;
}

type RpcTransportFn = (
  url: string,
  init: RequestInit
) => Promise<Response>;

const READ_ONLY_TOOL_PREFIX_RE =
  /^(get|list|read|search|find|fetch|inspect|query|describe|show|check|lookup|resolve)_?/i;
const MUTATING_TOOL_RE =
  /\b(write|create|update|delete|remove|drop|exec|run|shell|command|mutate|post|put|patch|deploy|send|publish|merge|commit)\b/i;

export function classifyMcpToolReadOnly(rawTool: {
  name: string;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}): boolean {
  if (rawTool.annotations?.destructiveHint === true) return false;
  if (rawTool.annotations?.readOnlyHint === true) return true;
  if (rawTool.annotations?.readOnlyHint === false) return false;
  if (MUTATING_TOOL_RE.test(rawTool.name)) return false;
  return READ_ONLY_TOOL_PREFIX_RE.test(rawTool.name);
}

export function validateMcpEndpointUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('URL de servidor MCP inválida.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Los conectores MCP HTTP deben usar HTTPS (o HTTP solo en desarrollo seguro).');
  }
  if (parsed.username || parsed.password) {
    throw new Error('No incluyas credenciales incrustadas en la URL del servidor MCP.');
  }
  return parsed.toString();
}

export class McpClientManager {
  private servers = new Map<string, McpServerRecordInternal>();
  private activity: McpActivityLogEntry[] = [];
  private sessionIds = new Map<string, string>();
  private persistPath?: string;
  private customFetch?: RpcTransportFn;

  constructor(options?: { dataDir?: string; customFetch?: RpcTransportFn }) {
    if (options?.dataDir) {
      this.persistPath = path.join(options.dataDir, 'mcp-servers.json');
      this.loadFromDisk();
    }
    this.customFetch = options?.customFetch;
  }

  private loadFromDisk(): void {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.persistPath, 'utf-8')) as {
        servers?: McpServerRecordInternal[];
        activity?: McpActivityLogEntry[];
      };
      for (const s of raw.servers || []) {
        if (s?.id) {
          this.servers.set(s.id, {
            ...s,
            ownerUid: s.ownerUid || 'local',
            status: 'disconnected',
          });
        }
      }
      if (Array.isArray(raw.activity)) {
        this.activity = raw.activity.slice(-150);
      }
    } catch {
      // ignore corrupted mcp file
    }
  }

  private saveToDisk(): void {
    if (!this.persistPath) return;
    try {
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      const payload = {
        servers: Array.from(this.servers.values()),
        activity: this.activity.slice(-150),
      };
      const tmp = `${this.persistPath}.${crypto.randomUUID().slice(0, 6)}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf-8');
      fs.renameSync(tmp, this.persistPath);
    } catch {
      // non-fatal persist error
    }
  }

  private recordActivity(entry: Omit<McpActivityLogEntry, 'id' | 'timestamp'>): void {
    this.activity.push({
      ...entry,
      id: `mcp-log-${crypto.randomUUID().slice(0, 8)}`,
      timestamp: new Date().toISOString(),
    });
    if (this.activity.length > 200) {
      this.activity = this.activity.slice(-150);
    }
    this.saveToDisk();
  }

  private toPublic(rec: McpServerRecordInternal): McpServerPublic {
    return {
      id: rec.id,
      ownerUid: rec.ownerUid,
      name: rec.name,
      endpointUrl: rec.endpointUrl,
      transport: rec.transport,
      hasAuth: Boolean(rec.encryptedBearerToken || rec.encryptedCustomHeaders),
      enabled: rec.enabled,
      status: rec.status,
      lastError: rec.lastError,
      protocolVersion: rec.protocolVersion,
      serverInfo: rec.serverInfo,
      tools: rec.tools,
      resources: rec.resources,
      lastConnectedAt: rec.lastConnectedAt,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
    };
  }

  listServers(ownerUid = 'local'): McpServerPublic[] {
    return Array.from(this.servers.values())
      .filter((s) => s.ownerUid === ownerUid)
      .map((s) => this.toPublic(s));
  }

  getServer(id: string, ownerUid = 'local'): McpServerPublic | null {
    const rec = this.servers.get(id);
    if (!rec || rec.ownerUid !== ownerUid) return null;
    return this.toPublic(rec);
  }

  listActivity(ownerUid = 'local', limit = 50): McpActivityLogEntry[] {
    return this.activity
      .filter((a) => a.ownerUid === ownerUid)
      .slice(-Math.max(1, Math.min(100, limit)))
      .reverse();
  }

  async addOrUpdateServer(params: {
    id?: string;
    ownerUid?: string;
    name: string;
    endpointUrl: string;
    transport?: 'streamable_http' | 'sse_http';
    bearerToken?: string;
    customHeaders?: Record<string, string>;
    enabled?: boolean;
  }): Promise<McpServerPublic> {
    const ownerUid = params.ownerUid?.trim() || 'local';
    const cleanUrl = validateMcpEndpointUrl(params.endpointUrl);
    await assertSafeOutboundUrl(cleanUrl, false);

    const existing = params.id ? this.servers.get(params.id) : undefined;
    if (existing && existing.ownerUid !== ownerUid) {
      throw new Error('No autorizado para modificar este servidor MCP.');
    }

    const now = new Date().toISOString();
    const id = existing?.id || params.id?.trim() || `mcp-${crypto.randomUUID().slice(0, 8)}`;

    let encryptedBearerToken = existing?.encryptedBearerToken;
    if (params.bearerToken !== undefined) {
      encryptedBearerToken = params.bearerToken.trim()
        ? encryptSecret(params.bearerToken.trim())
        : undefined;
    }

    let encryptedCustomHeaders = existing?.encryptedCustomHeaders;
    if (params.customHeaders !== undefined) {
      const cleaned: Record<string, string> = {};
      for (const [k, v] of Object.entries(params.customHeaders)) {
        if (k.trim() && v.trim()) cleaned[k.trim()] = v.trim();
      }
      encryptedCustomHeaders =
        Object.keys(cleaned).length > 0
          ? encryptSecret(JSON.stringify(cleaned))
          : undefined;
    }

    const record: McpServerRecordInternal = {
      id,
      ownerUid,
      name: params.name.trim().slice(0, 100),
      endpointUrl: cleanUrl,
      transport: params.transport || existing?.transport || 'streamable_http',
      encryptedBearerToken,
      encryptedCustomHeaders,
      enabled: params.enabled ?? existing?.enabled ?? true,
      status: existing?.status || 'disconnected',
      lastError: existing?.lastError,
      protocolVersion: existing?.protocolVersion,
      serverInfo: existing?.serverInfo,
      tools: existing?.tools || [],
      resources: existing?.resources || [],
      lastConnectedAt: existing?.lastConnectedAt,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };

    this.servers.set(id, record);
    this.saveToDisk();
    return this.toPublic(record);
  }

  deleteServer(id: string, ownerUid = 'local'): boolean {
    const rec = this.servers.get(id);
    if (!rec || rec.ownerUid !== ownerUid) return false;
    this.servers.delete(id);
    this.sessionIds.delete(id);
    this.saveToDisk();
    return true;
  }

  private buildAuthHeaders(rec: McpServerRecordInternal): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      'User-Agent': `Minato-AI-Studio-MCP/${MINATO_VERSION}`,
    };
    const sid = this.sessionIds.get(rec.id);
    if (sid) {
      headers['Mcp-Session-Id'] = sid;
    }
    if (rec.encryptedBearerToken) {
      const token = decryptSecret(rec.encryptedBearerToken);
      if (token) headers.Authorization = `Bearer ${token}`;
    }
    if (rec.encryptedCustomHeaders) {
      try {
        const parsed = JSON.parse(decryptSecret(rec.encryptedCustomHeaders)) as Record<
          string,
          string
        >;
        for (const [k, v] of Object.entries(parsed)) {
          if (k.toLowerCase() === 'host' || k.toLowerCase() === 'content-length') continue;
          headers[k] = v;
        }
      } catch {
        // ignore invalid encrypted header map
      }
    }
    return headers;
  }

  private async sendRpc<T = unknown>(
    rec: McpServerRecordInternal,
    method: string,
    rpcParams?: Record<string, unknown>,
    options?: { notification?: boolean; timeoutMs?: number; signal?: AbortSignal }
  ): Promise<T> {
    await assertSafeOutboundUrl(rec.endpointUrl, false);
    const id = options?.notification ? undefined : crypto.randomUUID();
    const rpcBody = options?.notification
      ? { jsonrpc: '2.0', method, ...(rpcParams ? { params: rpcParams } : {}) }
      : { jsonrpc: '2.0', id, method, params: rpcParams || {} };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options?.timeoutMs ?? 12_000);
    const onAbort = () => controller.abort();
    options?.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const init: RequestInit = {
        method: 'POST',
        headers: this.buildAuthHeaders(rec),
        body: JSON.stringify(rpcBody),
        signal: controller.signal,
      };
      const res = this.customFetch
        ? await this.customFetch(rec.endpointUrl, init)
        : await safeFetch(rec.endpointUrl, init, {
            allowLocal: false,
            allowRedirects: false,
          });

      const sessionHeader = res.headers.get('mcp-session-id');
      if (sessionHeader) {
        this.sessionIds.set(rec.id, sessionHeader.trim());
      }

      if (!res.ok) {
        const errBody = (await res.text()).slice(0, 400);
        throw new Error(`MCP HTTP ${res.status}: ${redactSecrets(errBody)}`);
      }

      if (options?.notification) {
        return undefined as T;
      }

      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      const rawText = await res.text();
      type JsonRpcResponsePayload = {
        result?: T;
        error?: { code?: number; message?: string; data?: unknown };
      };
      let rpcPayload: JsonRpcResponsePayload | null = null;

      if (contentType.includes('text/event-stream')) {
        const dataLines = rawText
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim())
          .filter((l) => l && l !== '[DONE]');
        for (let i = dataLines.length - 1; i >= 0; i -= 1) {
          try {
            const candidate = JSON.parse(dataLines[i]) as JsonRpcResponsePayload;
            if (candidate && ('result' in candidate || 'error' in candidate)) {
              rpcPayload = candidate;
              break;
            }
          } catch {
            continue;
          }
        }
      } else if (rawText.trim()) {
        rpcPayload = JSON.parse(rawText) as JsonRpcResponsePayload;
      }

      if (!rpcPayload) {
        throw new Error(`Respuesta JSON-RPC vacía o inválida para ${method}.`);
      }
      if (rpcPayload.error) {
        throw new Error(
          `Error MCP (${rpcPayload.error.code ?? -32000}): ${redactSecrets(
            rpcPayload.error.message || 'Fallo JSON-RPC'
          )}`
        );
      }
      return rpcPayload.result as T;
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onAbort);
    }
  }

  async connect(
    id: string,
    ownerUid = 'local',
    signal?: AbortSignal
  ): Promise<McpServerPublic> {
    const rec = this.servers.get(id);
    if (!rec || rec.ownerUid !== ownerUid) {
      throw new Error('Servidor MCP no encontrado.');
    }
    const startMs = Date.now();
    try {
      const initResult = await this.sendRpc<{
        protocolVersion?: string;
        serverInfo?: { name?: string; version?: string };
      }>(
        rec,
        'initialize',
        {
          protocolVersion: '2025-03-26',
          capabilities: { roots: { listChanged: false } },
          clientInfo: { name: 'Minato-AI-Studio', version: MINATO_VERSION },
        },
        { signal }
      );

      await this.sendRpc(rec, 'notifications/initialized', undefined, {
        notification: true,
        signal,
      }).catch(() => {});

      const [toolsRes, resourcesRes] = await Promise.all([
        this.sendRpc<{
          tools?: Array<{
            name: string;
            description?: string;
            inputSchema?: Record<string, unknown>;
            annotations?: McpToolDescriptor['annotations'];
          }>;
        }>(rec, 'tools/list', {}, { signal }).catch(() => ({ tools: [] })),
        this.sendRpc<{ resources?: McpResourceDescriptor[] }>(
          rec,
          'resources/list',
          {},
          { signal }
        ).catch(() => ({ resources: [] })),
      ]);

      rec.protocolVersion = initResult?.protocolVersion || '2025-03-26';
      rec.serverInfo = initResult?.serverInfo;
      rec.tools = (toolsRes?.tools || []).map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        annotations: t.annotations,
        readOnly: classifyMcpToolReadOnly(t),
      }));
      rec.resources = (resourcesRes?.resources || []).map((r) => ({
        uri: r.uri,
        name: r.name,
        description: r.description,
        mimeType: r.mimeType,
      }));
      rec.status = 'connected';
      rec.lastError = undefined;
      rec.lastConnectedAt = new Date().toISOString();
      rec.updatedAt = rec.lastConnectedAt;

      this.recordActivity({
        ownerUid,
        serverId: rec.id,
        serverName: rec.name,
        action: 'connect',
        detail: `Conectado (${rec.tools.length} tools, ${rec.resources.length} recursos)`,
        ok: true,
        durationMs: Date.now() - startMs,
      });
      return this.toPublic(rec);
    } catch (err: unknown) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      rec.status = 'error';
      rec.lastError = msg;
      rec.updatedAt = new Date().toISOString();
      this.recordActivity({
        ownerUid,
        serverId: rec.id,
        serverName: rec.name,
        action: 'connect',
        detail: msg,
        ok: false,
        durationMs: Date.now() - startMs,
      });
      throw new Error(msg);
    }
  }

  disconnect(id: string, ownerUid = 'local'): McpServerPublic {
    const rec = this.servers.get(id);
    if (!rec || rec.ownerUid !== ownerUid) {
      throw new Error('Servidor MCP no encontrado.');
    }
    rec.status = 'disconnected';
    rec.updatedAt = new Date().toISOString();
    this.sessionIds.delete(id);
    this.recordActivity({
      ownerUid,
      serverId: rec.id,
      serverName: rec.name,
      action: 'disconnect',
      detail: 'Desconexión segura ejecutada.',
      ok: true,
      durationMs: 0,
    });
    return this.toPublic(rec);
  }

  async refreshTools(
    id: string,
    ownerUid = 'local',
    signal?: AbortSignal
  ): Promise<McpToolDescriptor[]> {
    const rec = this.servers.get(id);
    if (!rec || rec.ownerUid !== ownerUid) throw new Error('Servidor MCP no encontrado.');
    const startMs = Date.now();
    const res = await this.sendRpc<{
      tools?: Array<{
        name: string;
        description?: string;
        inputSchema?: Record<string, unknown>;
        annotations?: McpToolDescriptor['annotations'];
      }>;
    }>(rec, 'tools/list', {}, { signal });
    rec.tools = (res?.tools || []).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: t.annotations,
      readOnly: classifyMcpToolReadOnly(t),
    }));
    rec.updatedAt = new Date().toISOString();
    this.recordActivity({
      ownerUid,
      serverId: rec.id,
      serverName: rec.name,
      action: 'tools_list',
      detail: `${rec.tools.length} herramientas listadas`,
      ok: true,
      durationMs: Date.now() - startMs,
    });
    return rec.tools;
  }

  async refreshResources(
    id: string,
    ownerUid = 'local',
    signal?: AbortSignal
  ): Promise<McpResourceDescriptor[]> {
    const rec = this.servers.get(id);
    if (!rec || rec.ownerUid !== ownerUid) throw new Error('Servidor MCP no encontrado.');
    const startMs = Date.now();
    const res = await this.sendRpc<{ resources?: McpResourceDescriptor[] }>(
      rec,
      'resources/list',
      {},
      { signal }
    );
    rec.resources = res?.resources || [];
    rec.updatedAt = new Date().toISOString();
    this.recordActivity({
      ownerUid,
      serverId: rec.id,
      serverName: rec.name,
      action: 'resources_list',
      detail: `${rec.resources.length} recursos listados`,
      ok: true,
      durationMs: Date.now() - startMs,
    });
    return rec.resources;
  }

  async readResource(
    id: string,
    uri: string,
    ownerUid = 'local',
    signal?: AbortSignal
  ): Promise<{ contents: Array<{ uri: string; mimeType?: string; text?: string }> }> {
    const rec = this.servers.get(id);
    if (!rec || rec.ownerUid !== ownerUid) throw new Error('Servidor MCP no encontrado.');
    const startMs = Date.now();
    try {
      const result = await this.sendRpc<{
        contents?: Array<{ uri: string; mimeType?: string; text?: string }>;
      }>(rec, 'resources/read', { uri }, { signal });
      this.recordActivity({
        ownerUid,
        serverId: rec.id,
        serverName: rec.name,
        action: 'resource_read',
        detail: uri,
        ok: true,
        durationMs: Date.now() - startMs,
      });
      return { contents: result?.contents || [] };
    } catch (err: unknown) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.recordActivity({
        ownerUid,
        serverId: rec.id,
        serverName: rec.name,
        action: 'resource_read',
        detail: `${uri}: ${msg}`,
        ok: false,
        durationMs: Date.now() - startMs,
      });
      throw new Error(msg);
    }
  }

  isToolMutating(id: string, toolName: string, ownerUid = 'local'): boolean {
    const rec = this.servers.get(id);
    const listed = rec && rec.ownerUid === ownerUid
      ? rec.tools.find((t) => t.name === toolName)
      : undefined;
    if (listed) return !listed.readOnly;
    return !classifyMcpToolReadOnly({ name: toolName });
  }

  async callTool(
    id: string,
    toolName: string,
    args: Record<string, unknown> = {},
    options?: { ownerUid?: string; approvedMutating?: boolean; signal?: AbortSignal }
  ): Promise<{ isError?: boolean; content: Array<{ type: string; text?: string }> }> {
    const ownerUid = options?.ownerUid?.trim() || 'local';
    const rec = this.servers.get(id);
    if (!rec || rec.ownerUid !== ownerUid) throw new Error('Servidor MCP no encontrado.');
    if (!rec.enabled) throw new Error(`El servidor MCP "${rec.name}" está deshabilitado.`);

    const mutating = this.isToolMutating(id, toolName, ownerUid);
    if (mutating && !options?.approvedMutating) {
      throw new Error(
        `La herramienta MCP "${toolName}" es sensible o mutante y requiere aprobación explícita del usuario.`
      );
    }

    const startMs = Date.now();
    try {
      const result = await this.sendRpc<{
        isError?: boolean;
        content?: Array<{ type: string; text?: string }>;
      }>(
        rec,
        'tools/call',
        { name: toolName, arguments: args },
        { signal: options?.signal }
      );
      this.recordActivity({
        ownerUid,
        serverId: rec.id,
        serverName: rec.name,
        action: 'tool_call',
        detail: `${toolName}(${Object.keys(args).join(', ')})`,
        ok: !result?.isError,
        durationMs: Date.now() - startMs,
      });
      return {
        isError: result?.isError,
        content: result?.content || [],
      };
    } catch (err: unknown) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.recordActivity({
        ownerUid,
        serverId: rec.id,
        serverName: rec.name,
        action: 'tool_call',
        detail: `${toolName}: ${msg}`,
        ok: false,
        durationMs: Date.now() - startMs,
      });
      throw new Error(msg);
    }
  }

  getHealthSummary(ownerUid = 'local'): {
    total: number;
    connected: number;
    disconnected: number;
    error: number;
    toolsDiscovered: number;
    resourcesDiscovered: number;
  } {
    const mine = this.listServers(ownerUid);
    return {
      total: mine.length,
      connected: mine.filter((s) => s.status === 'connected').length,
      disconnected: mine.filter((s) => s.status === 'disconnected').length,
      error: mine.filter((s) => s.status === 'error').length,
      toolsDiscovered: mine.reduce((acc, s) => acc + s.tools.length, 0),
      resourcesDiscovered: mine.reduce((acc, s) => acc + s.resources.length, 0),
    };
  }

  validateToolArgs(
    id: string,
    toolName: string,
    args: Record<string, unknown> = {},
    ownerUid = 'local'
  ): { valid: boolean; missingRequired: string[]; warnings: string[] } {
    const rec = this.servers.get(id);
    if (!rec || rec.ownerUid !== ownerUid) {
      return { valid: false, missingRequired: [], warnings: ['Servidor MCP no encontrado.'] };
    }
    const tool = rec.tools.find((t) => t.name === toolName);
    if (!tool || !tool.inputSchema || typeof tool.inputSchema !== 'object') {
      return { valid: true, missingRequired: [], warnings: [] };
    }
    const schema = tool.inputSchema as { required?: unknown; properties?: Record<string, { type?: string }> };
    const required = Array.isArray(schema.required) ? schema.required.map(String) : [];
    const missingRequired = required.filter((key) => args[key] === undefined || args[key] === null);
    const warnings: string[] = [];
    if (schema.properties && typeof schema.properties === 'object') {
      for (const [k, v] of Object.entries(args)) {
        const expectedType = schema.properties[k]?.type;
        if (!expectedType) continue;
        const actualType = Array.isArray(v) ? 'array' : typeof v;
        if (expectedType === 'integer' && (typeof v !== 'number' || !Number.isInteger(v))) {
          warnings.push(`El parámetro "${k}" espera un entero.`);
        } else if (expectedType !== 'integer' && expectedType !== actualType) {
          warnings.push(`El parámetro "${k}" espera "${expectedType}" y recibió "${actualType}".`);
        }
      }
    }
    return {
      valid: missingRequired.length === 0 && warnings.length === 0,
      missingRequired,
      warnings,
    };
  }
}
