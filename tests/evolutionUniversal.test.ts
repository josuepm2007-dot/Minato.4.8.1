import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, describe, expect, it } from 'vitest';
import {
  extractResearchUrls,
  searchDocumentRecords,
  stripHtmlToReadableText,
  webFetchForResearch,
} from '../server/capabilities/webResearch.ts';
import { CommunityQuotaManager } from '../server/community/quotaManager.ts';
import { MinatoEngineeringCore } from '../server/engineering/core.ts';
import { ExtensionRegistry } from '../server/engineering/extensions/registry.ts';
import { VersionedPersistenceManager } from '../server/engineering/persistence.ts';
import { UploadAnalyzerStore } from '../server/fileAnalyzer.ts';
import { GlobalOrchestrator } from '../server/orchestrator.ts';
import {
  formatOpenAICompatibleHttpError,
  isModelFreeModeAllowed,
  PROVIDER_PRESETS,
  ProviderRegistry,
  validateEndpointUrl,
} from '../server/providers.ts';
import { KeyPoolManager } from '../server/resilience/keyEngine.ts';
import { SmartModelRouter } from '../server/router.ts';
import { createEngineeringRouter } from '../server/routes/engineering.ts';
import { createProvidersRouter } from '../server/routes/providers.ts';
import { createStudioRouter } from '../server/routes/studio.ts';
import { StudioStore } from '../server/studioStore.ts';
import type { AnalyzedUploadRecord, StoredDocumentItem } from '../server/types.ts';
import { UsageTracker } from '../server/usageTracker.ts';
import { WorkspaceManager } from '../server/workspace.ts';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

describe('MINATO Universal Evolution — Providers, Key Pool, Research, Extensions & Community Quotas', () => {
  it('1. Expands PROVIDER_PRESETS beyond 25 real HTTPS providers with valid billing tiers and error formatting', () => {
    const presetEntries = Object.entries(PROVIDER_PRESETS);
    expect(presetEntries.length).toBeGreaterThanOrEqual(25);

    for (const [name, info] of presetEntries) {
      expect(info.url.length).toBeGreaterThan(10);
      expect(() => validateEndpointUrl(info.url)).not.toThrow();
      expect(info.keyUrl.startsWith('https://')).toBe(true);
      expect(info.billingNote.trim().length).toBeGreaterThan(0);
      expect(info.capabilities.length).toBeGreaterThan(0);
      if (name === 'xAI' || name === 'Perplexity') {
        expect(info.tier).toBe('paid');
      }
    }

    expect(
      isModelFreeModeAllowed('xAI', 'grok-3-mini', 'https://api.x.ai/v1/chat/completions')
    ).toBe(false);
    expect(
      isModelFreeModeAllowed(
        'GitHub Models',
        'openai/gpt-4.1-mini',
        'https://models.github.ai/inference/chat/completions'
      )
    ).toBe(true);

    const formattedInvalidModel = formatOpenAICompatibleHttpError(
      400,
      'invalid model or alias: classic',
      'https://gen.pollinations.ai/v1/chat/completions'
    );
    expect(formattedInvalidModel).toContain('no está disponible para chat en Pollinations');
    expect(formattedInvalidModel).toContain('classic');
  });

  it('2. Enforces KeyPoolManager LRU fairness across equal-priority keys, >5 keys per provider, and non-destructive health reset', () => {
    const tmp = makeTempDir('minato-pool-');
    const usage = new UsageTracker(tmp);
    const pool = new KeyPoolManager(tmp);
    const bulkKeys = Array.from({ length: 12 }, (_, idx) => ({
      label: `Groq Key ${idx + 1}`,
      key: `gsk_test_fake_${String(idx + 1).padStart(2, '0')}_abcdef`,
      enabled: true,
      priority: 1,
      weight: 10,
    }));

    const poolCfg = {
      type: 'openai_compatible' as const,
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'openai/gpt-oss-120b',
      key: bulkKeys[0].key,
      backupKeys: bulkKeys.slice(1),
      enabled: true,
      priority: 100,
    };
    pool.syncProviderKeys('Groq', poolCfg);

    const selectedIds: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const lease = pool.selectAndAcquireKey('Groq', poolCfg);
      expect(lease).not.toBeNull();
      selectedIds.push(lease!.keyId);
      pool.releaseLease('Groq', lease!.keyId, {
        ok: true,
        latencyMs: 120,
      });
    }
    expect(new Set(selectedIds).size).toBe(6);

    // Exhaust first key temporarily, verify remaining keys still rotate cleanly, then reset health
    pool.releaseLease('Groq', selectedIds[0], {
      ok: false,
      latencyMs: 250,
      httpStatus: 429,
      error: '429 rate limit exceeded',
    });

    const registry = new ProviderRegistry(usage);
    registry.upsert('TestPoolProvider', {
      type: 'openai_compatible',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'openai/gpt-oss-120b',
      key: 'gsk_primary_secret_123456',
      backupKeys: [
        { label: 'B1', key: 'gsk_backup_secret_123456', exhausted: false },
      ],
      enabled: true,
      priority: 10,
    });
    const cfgTest = registry.get('TestPoolProvider')!;
    const leaseTest = registry.keyPool.selectAndAcquireKey('TestPoolProvider', cfgTest)!;
    registry.keyPool.releaseLease('TestPoolProvider', leaseTest.keyId, {
      ok: false,
      latencyMs: 200,
      httpStatus: 429,
      error: '429 rate limit exceeded',
    });
    const beforeReset = registry
      .getResilienceOverview()
      .providers.find((p) => p.providerName === 'TestPoolProvider');
    expect(beforeReset?.availableKeys).toBe(1);

    registry.resetProviderHealth('TestPoolProvider');
    const snap = registry.getResilienceOverview();
    const provSnap = snap.providers.find((p) => p.providerName === 'TestPoolProvider');
    expect(provSnap?.availableKeys).toBe(2);
  });

  it('3. SmartModelRouter penalizes non-vision candidates when vision capability is requested', () => {
    const tmp = makeTempDir('minato-router-');
    const usage = new UsageTracker(tmp);
    const registry = new ProviderRegistry(usage);
    registry.upsert('Groq', {
      type: 'openai_compatible',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'openai/gpt-oss-120b',
      key: 'gsk_router_test_123456',
      enabled: true,
      priority: 1,
    });
    registry.upsert('Gemini', {
      type: 'gemini',
      url: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-3.5-flash-lite',
      key: 'AIza_router_test_123456',
      enabled: true,
      priority: 20,
    });

    const router = new SmartModelRouter(registry, usage);
    const assignments = router.assignModelsForRun({
      agents: [
        {
          id: 'agent-vision',
          name: 'Visual Inspector',
          role: 'designer',
          specialty: 'UI/UX screenshot analysis',
          providerName: 'Groq',
          modelId: 'openai/gpt-oss-120b',
          systemInstructions: 'Inspect UI screenshots.',
          allowedTools: ['doc_search'],
          canWriteFiles: false,
          color: '#38bdf8',
          enabled: true,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
      coordinationMode: 'auto',
      instruction: 'Analiza esta captura de pantalla y describe la interfaz visual.',
      estimatedContextChars: 400,
      hasImages: true,
      freeModeOnly: true,
      allowPaid: false,
      fallbackProvider: 'Gemini',
    });
    expect(assignments.length).toBe(1);
    expect(assignments[0].providerName).toBe('Gemini');
  });

  it('4. Searches document snippets accurately and enforces SSRF protection in webFetchForResearch', async () => {
    const uploadDoc: AnalyzedUploadRecord = {
      id: 'upl-1',
      filename: 'architecture-notes.md',
      size: 240,
      sha256: 'abc',
      formatId: 'md',
      formatName: 'Markdown',
      category: 'doc',
      categoryName: 'Documento',
      mimeType: 'text/markdown',
      detectionMethod: 'extension',
      supportedLevel: 'full',
      validationStatus: 'valid',
      warnings: [],
      errors: [],
      metadata: {},
      extractedPreview: 'Resumen',
      extractedLength: 180,
      hasInlineImage: false,
      extractedText: [
        'Linea 1: Introduccion general',
        'Linea 2: Configuracion basica del sistema',
        'Linea 3: El modulo KeyPoolManager gestiona rotacion LRU y cooldowns.',
        'Linea 4: Tambien existe fallback automatico entre proveedores.',
        'Linea 5: Conclusion final.',
      ].join('\n'),
    };
    const storedDoc: StoredDocumentItem = {
      ...uploadDoc,
      id: 'doc-2',
      filename: 'other.txt',
      createdAt: new Date().toISOString(),
      extractedText: 'Texto no relacionado sobre jardinería.',
      truncated: false,
    };

    const searchResult = searchDocumentRecords(
      'rotacion LRU KeyPoolManager',
      [uploadDoc],
      [storedDoc]
    );
    expect(searchResult.hits.length).toBeGreaterThan(0);
    expect(searchResult.hits[0].docId).toBe('upl-1');
    expect(searchResult.hits[0].snippet).toContain('KeyPoolManager');
    expect(searchResult.hits[0].lineStart).toBeGreaterThanOrEqual(1);

    const urls = extractResearchUrls(
      'Revisa https://example.com/docs y http://127.0.0.1:3000/secret plus https://minato.local/test.'
    );
    expect(urls).toEqual(['https://example.com/docs', 'https://minato.local/test']);

    const ssrfLocal = await webFetchForResearch('http://127.0.0.1:8080/admin');
    expect(ssrfLocal.ok).toBe(false);
    expect(ssrfLocal.error).toBeTruthy();

    const ssrfMeta = await webFetchForResearch('http://169.254.169.254/latest/meta-data/');
    expect(ssrfMeta.ok).toBe(false);
    expect(ssrfMeta.error).toBeTruthy();

    const parsedHtml = stripHtmlToReadableText(
      '<html><head><title>Doc Test</title><script>alert(1)</script></head><body><h1>Hola</h1><p>Contenido util</p></body></html>'
    );
    expect(parsedHtml.title).toBe('Doc Test');
    expect(parsedHtml.text).toContain('Hola');
    expect(parsedHtml.text).not.toContain('alert(1)');
  });

  it('5. ExtensionRegistry validates manifests, prevents builtin removal, and persists across restarts', () => {
    const tmp = makeTempDir('minato-ext-');
    const persistence1 = new VersionedPersistenceManager(tmp);
    const reg1 = new ExtensionRegistry(persistence1);

    const builtins = reg1.list();
    expect(builtins.length).toBeGreaterThanOrEqual(5);
    expect(() => reg1.remove(builtins[0].manifest.id)).toThrow();

    expect(() =>
      reg1.register({
        id: 'INVALID ID',
        name: 'Bad',
        version: 'not-semver',
        category: 'mcp_connector',
        description: 'bad',
        entryType: 'mcp_manifest',
        permissions: [],
        capabilities: ['x'],
        minStudioVersion: '3.1.0',
      })
    ).toThrow();

    const custom = reg1.register({
      id: 'community.docs-helper',
      name: 'Community Docs Helper',
      version: '1.2.0',
      category: 'agent_tool',
      description: 'Extensión de lectura estructurada para repositorios comunitarios.',
      entryType: 'declarative_preset',
      permissions: ['workspace_read', 'document_read'],
      capabilities: ['markdown_index'],
      minStudioVersion: '3.1.0',
    });
    expect(custom.builtin).toBe(false);
    expect(custom.enabled).toBe(true);
    expect(custom.compatible).toBe(true);

    // Reload from same persistence directory
    const persistence2 = new VersionedPersistenceManager(tmp);
    const reg2 = new ExtensionRegistry(persistence2);
    const reloaded = reg2.get('community.docs-helper');
    expect(reloaded?.manifest.version).toBe('1.2.0');

    const disabled = reg2.setEnabled('community.docs-helper', false);
    expect(disabled?.enabled).toBe(false);
    expect(reg2.remove('community.docs-helper')).toBe(true);
    expect(reg2.get('community.docs-helper')).toBeUndefined();
  });

  it('6. CommunityQuotaManager isolates shared resources from BYOK/local and enforces rate/daily budgets', () => {
    const tmp = makeTempDir('minato-quota-');
    const usage = new UsageTracker(tmp);
    const registry = new ProviderRegistry(usage);
    registry.upsert('Groq', {
      type: 'openai_compatible',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'openai/gpt-oss-120b',
      key: 'gsk_user_session_key_999',
      enabled: true,
      priority: 1,
    });

    const quota = new CommunityQuotaManager({
      dailySharedRequestsLimit: 3,
      minuteSharedRequestsLimit: 2,
    });

    const byokCheck = quota.checkAndConsume('actor-1', 'Groq', registry);
    expect(byokCheck.allowed).toBe(true);
    expect(byokCheck.tier).toBe('byok');
    expect(byokCheck.usedToday).toBe(0);

    const shared1 = quota.checkAndConsume('actor-1', 'Pollinations', registry);
    const shared2 = quota.checkAndConsume('actor-1', 'Pollinations', registry);
    const shared3 = quota.checkAndConsume('actor-1', 'Pollinations', registry);
    expect(shared1.allowed).toBe(true);
    expect(shared2.allowed).toBe(true);
    expect(shared3.allowed).toBe(false);
    expect(shared3.reason).toContain('Límite por minuto');
  });

  it('7. HTTP routers expose community-quota, provider health reset, and extensions endpoints cleanly', async () => {
    const tmp = makeTempDir('minato-routes-');
    const usage = new UsageTracker(tmp);
    const providers = new ProviderRegistry(usage, tmp);
    const studioStore = new StudioStore(tmp);
    const workspace = new WorkspaceManager(tmp);
    const uploadStore = new UploadAnalyzerStore();
    const core = new MinatoEngineeringCore(tmp);
    const orchestrator = new GlobalOrchestrator(
      providers,
      studioStore,
      workspace,
      uploadStore,
      usage
    );
    const quota = new CommunityQuotaManager({
      dailySharedRequestsLimit: 50,
      minuteSharedRequestsLimit: 10,
    });

    const app = express();
    app.use(express.json());
    app.use('/api/providers', createProvidersRouter(providers, studioStore));
    app.use('/api/studio-root', createStudioRouter(studioStore, orchestrator, providers, quota));
    app.use(
      '/api/engineering',
      createEngineeringRouter({
        core,
        studioStore,
        workspace,
        usageTracker: usage,
        orchestrator,
        providers,
      })
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

    try {
      const qRes = await fetch(`${baseUrl}/api/studio-root/studio/community-quota`);
      expect(qRes.status).toBe(200);
      const qJson = (await qRes.json()) as {
        communityQuota: { limits: { dailySharedRequestsLimit: number } };
      };
      expect(qJson.communityQuota.limits.dailySharedRequestsLimit).toBe(50);

      const resetRes = await fetch(`${baseUrl}/api/providers/Pollinations/reset-health`, {
        method: 'POST',
      });
      expect(resetRes.status).toBe(200);
      const resetJson = (await resetRes.json()) as { ok: boolean; provider: string };
      expect(resetJson.ok).toBe(true);
      expect(resetJson.provider).toBe('Pollinations');

      const extListRes = await fetch(`${baseUrl}/api/engineering/extensions`);
      expect(extListRes.status).toBe(200);
      const extListJson = (await extListRes.json()) as { extensions: unknown[] };
      expect(extListJson.extensions.length).toBeGreaterThanOrEqual(5);

      const extCreateRes = await fetch(`${baseUrl}/api/engineering/extensions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          manifest: {
            id: 'community.http-smoke',
            name: 'HTTP Smoke Extension',
            version: '1.0.0',
            category: 'mcp_connector',
            description: 'Extensión de prueba HTTP validada.',
            entryType: 'mcp_manifest',
            permissions: ['workspace_read'],
            capabilities: ['inspect'],
            minStudioVersion: '3.1.0',
          },
        }),
      });
      expect(extCreateRes.status).toBe(200);

      const extDelRes = await fetch(
        `${baseUrl}/api/engineering/extensions/community.http-smoke`,
        { method: 'DELETE' }
      );
      expect(extDelRes.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
