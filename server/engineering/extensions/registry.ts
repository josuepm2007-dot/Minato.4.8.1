import { z } from 'zod';
import { MINATO_VERSION } from '../../../shared/version.ts';
import type { VersionedPersistenceManager } from '../persistence.ts';
import type {
  ExtensionCategory,
  ExtensionManifest,
  ExtensionPermission,
  ExtensionRecord,
} from '../types.ts';

export const CURRENT_STUDIO_VERSION = MINATO_VERSION;

export const EXTENSION_CATEGORIES: ExtensionCategory[] = [
  'provider_preset',
  'agent_tool',
  'agent_profile',
  'skill_pack',
  'mcp_connector',
  'workflow_hook',
];

export const EXTENSION_PERMISSIONS: ExtensionPermission[] = [
  'provider_network',
  'workspace_read',
  'workspace_write_approved',
  'memory_read',
  'document_read',
  'telemetry_read',
  'agent_hook',
];

export const extensionManifestSchema = z.object({
  id: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9_.-]{1,62}$/, 'ID debe ser slug alfanumérico en minúsculas (2-63 chars).'),
  name: z.string().trim().min(2).max(120),
  version: z.string().trim().regex(/^\d+\.\d+\.\d+$/, 'Versión semver inválida (ej. 1.0.0).'),
  category: z.enum([
    'provider_preset',
    'agent_tool',
    'agent_profile',
    'skill_pack',
    'mcp_connector',
    'workflow_hook',
  ]),
  description: z.string().trim().min(6).max(500),
  author: z.string().trim().max(100).optional(),
  entryType: z.enum([
    'builtin_module',
    'declarative_preset',
    'mcp_manifest',
    'workflow_hook',
  ]),
  permissions: z
    .array(
      z.enum([
        'provider_network',
        'workspace_read',
        'workspace_write_approved',
        'memory_read',
        'document_read',
        'telemetry_read',
        'agent_hook',
      ])
    )
    .max(7)
    .default([]),
  capabilities: z.array(z.string().trim().min(1).max(80)).min(1).max(20),
  minStudioVersion: z
    .string()
    .trim()
    .regex(/^\d+\.\d+\.\d+$/)
    .default(CURRENT_STUDIO_VERSION),
  homepage: z
    .string()
    .trim()
    .max(300)
    .refine((val) => !val || /^https:\/\/.+/i.test(val), 'homepage debe usar HTTPS.')
    .optional(),
  configSchemaKeys: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
});

function parseSemverTuple(v: string): [number, number, number] {
  const [maj, min, pat] = v.split('.').map((n) => Number(n) || 0);
  return [maj, min, pat];
}

export function isVersionCompatible(
  minStudioVersion: string,
  studioVersion = CURRENT_STUDIO_VERSION
): { compatible: boolean; note: string } {
  const [reqMaj, reqMin, reqPat] = parseSemverTuple(minStudioVersion);
  const [curMaj, curMin, curPat] = parseSemverTuple(studioVersion);
  if (
    curMaj > reqMaj ||
    (curMaj === reqMaj && (curMin > reqMin || (curMin === reqMin && curPat >= reqPat)))
  ) {
    return {
      compatible: true,
      note: `Compatible con MINATO ${studioVersion} (requiere >= ${minStudioVersion}).`,
    };
  }
  return {
    compatible: false,
    note: `Incompatible: requiere MINATO >= ${minStudioVersion} (actual ${studioVersion}).`,
  };
}

const BUILTIN_EXTENSION_MANIFESTS: ExtensionManifest[] = [
  {
    id: 'minato.providers.openai-universal',
    name: 'OpenAI-Compatible Universal Adapter Pack',
    version: MINATO_VERSION,
    category: 'provider_preset',
    description:
      'Adaptador universal HTTPS + SSE para 25+ proveedores OpenAI-compatible (Groq, OpenRouter, Together, Fireworks, DeepInfra, GitHub Models, xAI, Qwen, Kimi, etc.).',
    author: 'MINATO Core Team',
    entryType: 'builtin_module',
    permissions: ['provider_network'],
    capabilities: ['chat', 'streaming', 'reasoning', 'code', 'model_discovery'],
    minStudioVersion: '3.1.0',
  },
  {
    id: 'minato.providers.gemini-sdk',
    name: 'Google Gemini Official SDK, Interactions API & Embeddings',
    version: MINATO_VERSION,
    category: 'provider_preset',
    description:
      'Integración nativa con Gemini Interactions API, herramientas integradas (google_search, url_context, code_execution), function calling multi-turno y embeddings gemini-embedding-2.',
    author: 'MINATO Core Team',
    entryType: 'builtin_module',
    permissions: ['provider_network', 'document_read'],
    capabilities: ['chat', 'streaming', 'reasoning', 'code', 'vision', 'image_generation', 'interactions_api'],
    minStudioVersion: '3.1.0',
  },
  {
    id: 'minato.resilience.key-pool',
    name: 'Multi-Key Resilience & LRU Rotation Engine',
    version: MINATO_VERSION,
    category: 'workflow_hook',
    description:
      'Pool resiliente de hasta 100 claves por proveedor con rotación LRU, circuit breakers, clasificación HTTP (401/402/403/429/5xx) y fallback cross-provider.',
    author: 'MINATO Core Team',
    entryType: 'builtin_module',
    permissions: ['telemetry_read', 'agent_hook'],
    capabilities: ['lru_rotation', 'circuit_breaker', 'retry_after', 'cross_provider_fallback'],
    minStudioVersion: '3.1.0',
  },
  {
    id: 'minato.tools.research-ssrf',
    name: 'Multi-Engine Web, Repo Research & Knowledge RAG',
    version: MINATO_VERSION,
    category: 'agent_tool',
    description:
      'Investigación proporcional multi-motor, inspección de GitHub/GitLab/Sourcegraph/npm/PyPI/OSV, detección de obsolescencia/contradicciones y RAG híbrido con protección SSRF.',
    author: 'MINATO Core Team',
    entryType: 'builtin_module',
    permissions: ['document_read', 'provider_network'],
    capabilities: ['doc_search', 'web_fetch_ssrf_safe', 'evidence_citations', 'repo_research', 'knowledge_rag'],
    minStudioVersion: '3.1.0',
  },
  {
    id: 'minato.engineering.quality-security',
    name: 'Engineering Core Quality Gates & AppSec Auditor',
    version: MINATO_VERSION,
    category: 'skill_pack',
    description:
      'Pipeline de 15 workflows, 24 categorías de skills, 10 Quality Gates y auditoría estática AppSec con aislamiento Git Worktree.',
    author: 'MINATO Core Team',
    entryType: 'builtin_module',
    permissions: ['workspace_read', 'workspace_write_approved', 'telemetry_read'],
    capabilities: ['quality_gates', 'security_audit', 'git_worktree', 'continuous_learning'],
    minStudioVersion: '3.1.0',
  },
  {
    id: 'minato.connectors.mcp-blueprint',
    name: 'MCP JSON-RPC 2.0 Client & Connector Blueprint',
    version: MINATO_VERSION,
    category: 'mcp_connector',
    description:
      'Cliente MCP real sobre HTTP/SSE con credenciales cifradas, initialize/tools/resources, aislamiento estricto por UID y aprobación explícita para mutaciones.',
    author: 'MINATO Core Team',
    entryType: 'mcp_manifest',
    permissions: ['workspace_read', 'agent_hook', 'provider_network'],
    capabilities: ['mcp_jsonrpc_client', 'mcp_schema_validation', 'scoped_permissions', 'approval_gated_tools'],
    minStudioVersion: '3.1.0',
    configSchemaKeys: ['endpointUrl', 'bearerToken', 'allowedTools'],
  },
];

interface PersistedExtensionsState {
  records: ExtensionRecord[];
}

export class ExtensionRegistry {
  private readonly storeName = 'extensions';
  private readonly persistence: VersionedPersistenceManager;
  private records: ExtensionRecord[] = [];

  constructor(persistence: VersionedPersistenceManager) {
    this.persistence = persistence;
    this.load();
  }

  private load(): void {
    const now = new Date().toISOString();
    const initial: ExtensionRecord[] = BUILTIN_EXTENSION_MANIFESTS.map((manifest) => {
      const compat = isVersionCompatible(manifest.minStudioVersion);
      return {
        manifest,
        builtin: true,
        enabled: true,
        compatible: compat.compatible,
        compatibilityNote: compat.note,
        registeredAt: now,
        updatedAt: now,
      };
    });

    const loaded = this.persistence.loadStore<PersistedExtensionsState>(
      this.storeName,
      { records: initial },
      {
        validate: (d): d is PersistedExtensionsState =>
          Boolean(d && typeof d === 'object' && Array.isArray((d as PersistedExtensionsState).records)),
      }
    );

    const byId = new Map<string, ExtensionRecord>();
    for (const rec of loaded.data.records) {
      if (rec?.manifest?.id) {
        const compat = isVersionCompatible(rec.manifest.minStudioVersion || CURRENT_STUDIO_VERSION);
        byId.set(rec.manifest.id, {
          ...rec,
          compatible: compat.compatible,
          compatibilityNote: compat.note,
        });
      }
    }

    let mutated = false;
    for (const builtin of BUILTIN_EXTENSION_MANIFESTS) {
      const existing = byId.get(builtin.id);
      const compat = isVersionCompatible(builtin.minStudioVersion);
      if (!existing) {
        byId.set(builtin.id, {
          manifest: builtin,
          builtin: true,
          enabled: true,
          compatible: compat.compatible,
          compatibilityNote: compat.note,
          registeredAt: now,
          updatedAt: now,
        });
        mutated = true;
      } else if (existing.manifest.version !== builtin.version) {
        byId.set(builtin.id, {
          ...existing,
          manifest: builtin,
          builtin: true,
          compatible: compat.compatible,
          compatibilityNote: compat.note,
          updatedAt: now,
        });
        mutated = true;
      }
    }

    this.records = Array.from(byId.values());
    if (mutated) {
      this.save();
    }
  }

  private save(): void {
    this.persistence.saveStore<PersistedExtensionsState>(this.storeName, {
      records: this.records,
    });
  }

  list(): ExtensionRecord[] {
    return [...this.records].sort(
      (a, b) =>
        Number(b.builtin) - Number(a.builtin) ||
        a.manifest.category.localeCompare(b.manifest.category) ||
        a.manifest.name.localeCompare(b.manifest.name)
    );
  }

  get(id: string): ExtensionRecord | undefined {
    return this.records.find((r) => r.manifest.id === id);
  }

  register(rawManifest: unknown): ExtensionRecord {
    const parsed = extensionManifestSchema.safeParse(rawManifest);
    if (!parsed.success) {
      const msg = parsed.error.issues.map((i) => `${i.path.join('.') || 'manifest'}: ${i.message}`).join(' | ');
      throw new Error(`Manifiesto de extensión inválido: ${msg}`);
    }
    const manifest: ExtensionManifest = parsed.data;
    if (manifest.entryType === 'builtin_module') {
      throw new Error('Las extensiones personalizadas no pueden declararse como builtin_module.');
    }
    const existing = this.records.find((r) => r.manifest.id === manifest.id);
    if (existing?.builtin) {
      throw new Error(`No se puede sobrescribir la extensión integrada "${manifest.id}".`);
    }

    const compat = isVersionCompatible(manifest.minStudioVersion);
    const now = new Date().toISOString();
    const record: ExtensionRecord = {
      manifest,
      builtin: false,
      enabled: compat.compatible ? (existing?.enabled ?? true) : false,
      compatible: compat.compatible,
      compatibilityNote: compat.note,
      registeredAt: existing?.registeredAt || now,
      updatedAt: now,
    };

    this.records = [...this.records.filter((r) => r.manifest.id !== manifest.id), record];
    this.save();
    return record;
  }

  setEnabled(id: string, enabled: boolean): ExtensionRecord | null {
    const idx = this.records.findIndex((r) => r.manifest.id === id);
    if (idx === -1) return null;
    const current = this.records[idx];
    if (enabled && !current.compatible) {
      throw new Error(
        `No se puede habilitar "${id}": ${current.compatibilityNote}`
      );
    }
    const updated: ExtensionRecord = {
      ...current,
      enabled: Boolean(enabled),
      updatedAt: new Date().toISOString(),
    };
    this.records[idx] = updated;
    this.save();
    return updated;
  }

  remove(id: string): boolean {
    const target = this.records.find((r) => r.manifest.id === id);
    if (!target) return false;
    if (target.builtin) {
      throw new Error(
        `La extensión integrada "${id}" no puede eliminarse; puedes deshabilitarla temporalmente si lo necesitas.`
      );
    }
    this.records = this.records.filter((r) => r.manifest.id !== id);
    this.save();
    return true;
  }

  exportJson(): { exportedAt: string; studioVersion: string; extensions: ExtensionRecord[] } {
    return {
      exportedAt: new Date().toISOString(),
      studioVersion: CURRENT_STUDIO_VERSION,
      extensions: this.list(),
    };
  }
}
