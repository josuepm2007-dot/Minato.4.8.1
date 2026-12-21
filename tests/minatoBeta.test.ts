import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import JSZip from 'jszip';
import { afterAll, describe, expect, it } from 'vitest';
import {
  type ResearchBundle,
  ResearchHub,
  synthesizeResearchFallback,
} from '../server/capabilities/researchHub.ts';
import { resolveResearchTtlMs } from '../server/capabilities/webResearch.ts';
import { ConversationStore } from '../server/conversations.ts';
import { UploadAnalyzerStore } from '../server/fileAnalyzer.ts';
import { ProviderRegistry } from '../server/providers.ts';
import { createChatAndFilesRouter } from '../server/routes/chat.ts';
import { createResearchRouter } from '../server/routes/research.ts';
import { createWorkspaceRouter } from '../server/routes/workspace.ts';
import {
  issueSessionToken,
  requireApiSession,
  resolveOwnerUid,
  setFirebaseIdTokenVerifierForTests,
  verifyFirebaseIdToken,
} from '../server/security.ts';
import { CURRENT_STUDIO_VERSION } from '../server/engineering/extensions/registry.ts';
import { StudioStore } from '../server/studioStore.ts';
import { WorkspaceManager } from '../server/workspace.ts';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterAll(() => {
  setFirebaseIdTokenVerifierForTests(null);
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

describe('MINATO Beta — Auth Isolation, Projects Hub, Persistence & Universal Research', () => {
  it('1. Preserves software version 4.8.0 while exposing MINATO Beta identity across metadata, HTML, and README', () => {
    expect(CURRENT_STUDIO_VERSION).toBe('4.8.0');
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf-8')
    ) as { version?: string };
    expect(pkg.version).toBe('4.8.0');

    const meta = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'metadata.json'), 'utf-8')
    ) as { name?: string; version?: string };
    expect(meta.name).toBe('MINATO Beta');
    expect(meta.version).toBe('4.8.0');

    const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf-8');
    expect(html).toContain('<title>MINATO Beta</title>');
    expect(html).toContain('<meta name="app-version" content="4.8.0" />');

    const readme = fs.readFileSync(path.resolve(process.cwd(), 'README.md'), 'utf-8');
    expect(readme).toContain('MINATO Beta (v4.8.0)');
  });

  it('2. Rejects forged X-Minato-Uid / ownerUid (HTTP 403) and isolates workspaces, conversations, and research across users', async () => {
    const dataDir = makeTempDir('minato-beta-iso-');
    const workspaceRoot = makeTempDir('minato-beta-ws-');
    const workspace = new WorkspaceManager(dataDir, workspaceRoot);
    const studioStore = new StudioStore(dataDir);
    const conversations = new ConversationStore();
    const providers = new ProviderRegistry(undefined, dataDir);
    const uploadStore = new UploadAnalyzerStore();
    const researchHub = new ResearchHub();

    setFirebaseIdTokenVerifierForTests(async (idToken) => {
      if (idToken === 'tok-alice') {
        return { uid: 'alice_uid', email: 'alice@example.com', emailVerified: true, name: 'Alice' };
      }
      if (idToken === 'tok-bob') {
        return { uid: 'bob_uid', email: 'bob@example.com', emailVerified: true, name: 'Bob' };
      }
      throw new Error('Firebase ID Token inválido.');
    });

    const idAlice = await verifyFirebaseIdToken('tok-alice');
    const idBob = await verifyFirebaseIdToken('tok-bob');
    const sessionAlice = issueSessionToken('workspace', idAlice);
    const sessionBob = issueSessionToken('workspace', idBob);
    const sessionLocal = issueSessionToken('workspace');

    const app = express();
    app.use(express.json());
    app.use('/api', requireApiSession);
    app.use('/api', createWorkspaceRouter(workspace, studioStore));
    app.use(
      '/api',
      createChatAndFilesRouter(conversations, providers, workspace, uploadStore, studioStore, undefined, undefined, {
        researchHub,
      })
    );
    app.use('/api/research', createResearchRouter(researchHub, studioStore, workspace));

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}/api`;

    try {
      // Local session cannot spoof a cloud UID
      const localSpoof = await fetch(`${base}/workspace`, {
        headers: {
          'x-minato-session': sessionLocal.token,
          'x-minato-uid': 'alice_uid',
        },
      });
      expect(localSpoof.status).toBe(403);

      // Alice creates a project and conversation
      const createProjAlice = await fetch(`${base}/workspace/projects/create`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-minato-session': sessionAlice.token,
          'x-minato-csrf': sessionAlice.csrfToken,
          'x-minato-uid': 'alice_uid',
        },
        body: JSON.stringify({
          name: 'Proyecto Privado Alice',
          description: 'Solo para Alice',
          projectType: 'web',
        }),
      });
      expect(createProjAlice.status).toBe(200);
      const projAliceJson = (await createProjAlice.json()) as {
        project: { projectId: string; path: string };
      };
      const aliceProjectId = projAliceJson.project.projectId;

      // Alice cannot spoof Bob's UID
      const crossUidAttempt = await fetch(`${base}/conversations`, {
        headers: {
          'x-minato-session': sessionAlice.token,
          'x-minato-uid': 'bob_uid',
        },
      });
      expect(crossUidAttempt.status).toBe(403);

      // Alice creates a project-linked conversation & saves Universal Research
      const convRes = await fetch(`${base}/conversations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-minato-session': sessionAlice.token,
          'x-minato-csrf': sessionAlice.csrfToken,
        },
        body: JSON.stringify({
          title: 'Plan Arquitectura Alice',
          projectId: aliceProjectId,
        }),
      });
      expect(convRes.status).toBe(200);

      const saveResAlice = await fetch(`${base}/research/projects/${aliceProjectId}/research`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-minato-session': sessionAlice.token,
          'x-minato-csrf': sessionAlice.csrfToken,
        },
        body: JSON.stringify({
          query: 'Estado de React 19',
          plan: 'quick_web',
          enginesUsed: ['wikipedia'],
          findingsMarkdown: 'Resumen verificado para Alice.',
          citations: [
            {
              title: 'React Docs',
              url: 'https://react.dev',
              engine: 'docs',
              fetchedAt: new Date().toISOString(),
            },
          ],
        }),
      });
      expect(saveResAlice.status).toBe(200);

      // Bob does NOT see Alice's project, conversation, or project research
      const bobWorkspace = await fetch(`${base}/workspace`, {
        headers: { 'x-minato-session': sessionBob.token },
      });
      const bobWsJson = (await bobWorkspace.json()) as {
        projectRecords: Array<{ projectId: string }>;
      };
      expect(bobWsJson.projectRecords.some((p) => p.projectId === aliceProjectId)).toBe(false);

      const bobConvs = await fetch(`${base}/conversations`, {
        headers: { 'x-minato-session': sessionBob.token },
      });
      const bobConvsJson = (await bobConvs.json()) as {
        conversations: Array<{ title: string }>;
      };
      expect(bobConvsJson.conversations.some((c) => c.title === 'Plan Arquitectura Alice')).toBe(
        false
      );

      const bobResearchSaveOnAliceProj = await fetch(
        `${base}/research/projects/${aliceProjectId}/research`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-minato-session': sessionBob.token,
            'x-minato-csrf': sessionBob.csrfToken,
          },
          body: JSON.stringify({
            query: 'Intento no autorizado',
            plan: 'quick_web',
            findingsMarkdown: 'x',
          }),
        }
      );
      expect(bobResearchSaveOnAliceProj.status).toBe(403);
    } finally {
      server.close();
    }
  });

  it('3. Supports full Project Hub lifecycle: create, archive/trash/restore, ZIP export/import (rejecting zip-slip), diff & pre_rollback snapshots', async () => {
    const dataDir = makeTempDir('minato-beta-proj-data-');
    const workspaceRoot = makeTempDir('minato-beta-proj-root-');
    const workspace = new WorkspaceManager(dataDir, workspaceRoot);
    const owner = 'user_proj_1';

    const created = workspace.createStructuredProject(
      {
        name: 'App Ventas Beta',
        description: 'Dashboard comercial',
        projectType: 'web',
        customInstructions: 'Mantener código modular y tipado.',
      },
      owner
    );
    expect(created.name).toBe('App Ventas Beta');
    expect(created.projectType).toBe('web');

    // v1 baseline already exists; modify a file & create v2 snapshot
    workspace.saveFile('README.md', '# App Ventas Beta\nVersion 2 con cambios', true, created.path, undefined, owner);
    const v2 = workspace.createProjectVersionSnapshot(
      created.projectId,
      { label: 'v2 cambios README', summary: 'Actualización de documentación', actorName: 'Usuario', trigger: 'manual' },
      owner
    );
    const versionsBeforeRollback = workspace.listProjectVersions(created.projectId, owner);
    expect(versionsBeforeRollback.length).toBeGreaterThanOrEqual(2);
    const v1 = versionsBeforeRollback[versionsBeforeRollback.length - 1];

    const diffs = workspace.diffProjectVersions(created.projectId, v1.versionId, v2.versionId, owner);
    expect(diffs.some((d) => d.path === 'README.md' && d.status === 'modified')).toBe(true);

    // Rollback to v1 must create an automatic pre_rollback snapshot preserving v2 state
    const rollbackRes = workspace.rollbackToVersion(created.projectId, v1.versionId, owner);
    expect(rollbackRes.safetySnapshot.trigger).toBe('pre_rollback');
    const readmeAfterRollback = workspace.readFile('README.md', created.path, owner);
    expect(readmeAfterRollback).not.toContain('Version 2 con cambios');

    // Duplicate + Archive + Trash + Restore
    const dup = workspace.duplicateProject(created.projectId, 'App Ventas Copia', owner);
    expect(dup.name).toBe('App Ventas Copia');

    const archived = workspace.updateProjectMetadata(dup.projectId, { archived: true }, owner);
    expect(archived.archived).toBe(true);

    const trashed = workspace.trashProject(dup.projectId, owner);
    expect(trashed.deletedAt).toBeTruthy();

    const restored = workspace.restoreProject(dup.projectId, owner);
    expect(restored.deletedAt).toBeNull();

    // Export ZIP and re-import safely
    const exported = await workspace.exportProjectZip(created.projectId, owner);
    expect(exported.buffer.byteLength).toBeGreaterThan(100);
    const imported = await workspace.importProjectZip(exported.buffer, 'App Importada ZIP', {}, owner);
    expect(imported.name).toBe('App Importada ZIP');
    expect(workspace.readFile('README.md', imported.path, owner)).toContain('App Ventas Beta');

    // Zip-Slip path traversal must be rejected (patch equal-length 15-byte filename inside raw ZIP binary)
    const evilZip = new JSZip();
    evilZip.file('placeholder.txt', 'root:x:0:0');
    const rawZipStr = (await evilZip.generateAsync({ type: 'nodebuffer' })).toString('latin1');
    const evilBuf = Buffer.from(rawZipStr.replaceAll('placeholder.txt', '../../evil1.txt'), 'latin1');
    await expect(
      workspace.importProjectZip(evilBuf, 'Evil Zip', {}, owner)
    ).rejects.toThrow(/inválida|traversal|peligrosa|vacío|seguros|Zip-Slip/i);
  });

  it('4. Persists conversation archive, soft-delete trash/restore, and search across messages', () => {
    const store = new ConversationStore();
    const owner = 'user_conv_1';
    const conv = store.createConversation('Arquitectura Minato Beta', owner, {
      projectId: 'proj-alpha',
      customInstructions: 'Responde con diagramas claros.',
    });
    store.addMessage(conv.id, 'user', 'Analiza el sistema de colas offline.', undefined, undefined, undefined, owner);

    // Search matches message content
    expect(store.listConversations(owner, { q: 'colas offline' }).length).toBe(1);

    // Archive excludes from default listing unless includeArchived
    store.updateConversation(conv.id, { archived: true }, owner);
    expect(store.listConversations(owner).some((c) => c.id === conv.id)).toBe(false);
    expect(
      store.listConversations(owner, { includeArchived: true }).some((c) => c.id === conv.id)
    ).toBe(true);

    // Trash & restore
    store.trashConversation(conv.id, owner);
    expect(
      store.listConversations(owner, { includeArchived: true }).some((c) => c.id === conv.id)
    ).toBe(false);
    store.restoreConversation(conv.id, owner);
    store.updateConversation(conv.id, { archived: false }, owner);
    expect(store.listConversations(owner).some((c) => c.id === conv.id)).toBe(true);
  });

  it('5. Applies topic-aware TTLs and streams provider-independent Universal Research fallback without re-scraping URLs', async () => {
    expect(resolveResearchTtlMs('precio del bitcoin hoy noticias')).toBe(5 * 60_000);
    expect(resolveResearchTtlMs('latest TypeScript release 2026')).toBe(15 * 60_000);
    expect(resolveResearchTtlMs('https://docs.python.org/3/library/')).toBe(60 * 60_000);
    expect(resolveResearchTtlMs('historia de la arquitectura')).toBe(4 * 60 * 60_000);

    const mockBundle: ResearchBundle = {
      plan: 'quick_web',
      query: 'Novedades de TypeScript 5.8 hoy',
      subQuestions: ['Novedades de TypeScript 5.8 hoy'],
      enginesUsed: ['wikipedia', 'duckduckgo'],
      citations: [
        {
          id: 'cit-1',
          title: 'TypeScript Official Blog',
          url: 'https://devblogs.microsoft.com/typescript/',
          engine: 'duckduckgo',
          publishedAt: '2026-02-01',
          fetchedAt: new Date().toISOString(),
          snippet: 'Announcing TypeScript 5.8 with faster checked builds and module updates.',
          authoritative: true,
        },
      ],
      contradictions: [],
      staleWarnings: [],
      findingsMarkdown: '### Evidencia Externa\n- TypeScript 5.8',
      untrustedContextBlock: '[EXTERNAL_UNTRUSTED_DATA] TypeScript 5.8 [/EXTERNAL_UNTRUSTED_DATA]',
      cacheHits: 0,
      durationMs: 42,
    };

    const standaloneSynth = synthesizeResearchFallback(mockBundle, mockBundle.query, 'Quota exhausted');
    expect(standaloneSynth).toContain('Síntesis de Información Universal');
    expect(standaloneSynth).toContain('TypeScript Official Blog');
    expect(standaloneSynth).toContain('https://devblogs.microsoft.com/typescript/');

    // Verify /api/chat/stream runs ResearchHub ONCE and falls back to universal-research SSE without re-scraping
    const dataDir = makeTempDir('minato-beta-chat-data-');
    const workspaceRoot = makeTempDir('minato-beta-chat-ws-');
    const workspace = new WorkspaceManager(dataDir, workspaceRoot);
    const studioStore = new StudioStore(dataDir);
    const conversations = new ConversationStore();
    const providers = new ProviderRegistry(undefined, dataDir);
    for (const p of providers.listPublic('u-fallback')) {
      providers.delete(p.name, 'u-fallback');
    }
    const uploadStore = new UploadAnalyzerStore();
    const researchHub = new ResearchHub();

    let runResearchCalls = 0;
    researchHub.runResearch = async () => {
      runResearchCalls += 1;
      return mockBundle;
    };

    const session = issueSessionToken('workspace', {
      uid: 'u-fallback',
      email: 'fallback@example.com',
      emailVerified: true,
    });

    const app = express();
    app.use(express.json());
    app.use('/api', requireApiSession);
    app.use(
      '/api',
      createChatAndFilesRouter(conversations, providers, workspace, uploadStore, studioStore, undefined, undefined, {
        researchHub,
      })
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const conv = conversations.createConversation('Fallback Research Test', 'u-fallback');
      const res = await fetch(`http://127.0.0.1:${port}/api/chat/stream`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-minato-session': session.token,
          'x-minato-csrf': session.csrfToken,
        },
        body: JSON.stringify({
          conversationId: conv.id,
          message: 'Novedades de TypeScript 5.8 hoy',
          researchMode: 'web',
          bypassCache: true,
        }),
      });
      expect(res.status).toBe(200);
      const bodyText = await res.text();
      expect(runResearchCalls).toBe(1);
      expect(bodyText).toContain('"provider":"universal-research"');
      expect(bodyText).toContain('"model":"resilient-synthesis"');
      expect(bodyText).toContain('TypeScript Official Blog');
      expect(bodyText).toContain('"event":"done"');

      // Ensure resolveOwnerUid respects verified session
      const fakeReq = { minatoSession: { sid: 's', uid: 'u-fallback', role: 'workspace', csrfToken: 'c', exp: Date.now() + 1000, createdAt: Date.now() } } as unknown as express.Request;
      expect(resolveOwnerUid(fakeReq)).toBe('u-fallback');
    } finally {
      server.close();
    }
  });
});
