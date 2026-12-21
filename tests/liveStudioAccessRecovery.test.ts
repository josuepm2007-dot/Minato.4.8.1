import express from 'express';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createLivePreviewMiddleware,
  createLiveStudioRouter,
} from '../server/routes/liveStudio.ts';
import { createWorkspaceRouter } from '../server/routes/workspace.ts';
import {
  issuePreviewToken,
  issueSessionToken,
  PREVIEW_TTL_MS,
  verifyPreviewToken,
} from '../server/security.ts';
import { WorkspaceManager } from '../server/workspace.ts';
import { mergeProjectRecords } from '../src/utils/projectSync.ts';

function createAuthedTestApp(workspace: WorkspaceManager) {
  const app = express();
  app.use(express.json());
  // Lightweight session stub mirroring AuthenticatedRequest
  app.use((req, _res, next) => {
    const uid = String(req.headers['x-test-uid'] || 'local');
    const issued = issueSessionToken('workspace');
    (req as express.Request & { minatoSession?: unknown }).minatoSession = {
      sid: issued.sid,
      uid: uid === 'local' ? undefined : uid,
      role: issued.role,
      csrfToken: issued.csrfToken,
      exp: issued.expiresAt,
      createdAt: Date.now(),
    };
    next();
  });
  app.use('/api', createWorkspaceRouter(workspace));
  app.use('/api/live-studio', createLiveStudioRouter(workspace));
  app.use('/live-preview', createLivePreviewMiddleware(workspace));
  return app;
}

async function startServer(app: express.Express): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Invalid server address');
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

describe('Live Studio durable project access & recovery', () => {
  const userA = 'uid_access_recovery_alpha';
  const userB = 'uid_access_recovery_beta';
  let workspace: WorkspaceManager;
  let server: http.Server;
  let baseUrl: string;
  let projectA: { projectId: string; path: string; name: string };
  let projectB: { projectId: string; path: string; name: string };
  let archivedProject: { projectId: string; path: string; name: string };

  beforeAll(async () => {
    workspace = new WorkspaceManager();
    const recA = workspace.createStructuredProject(
      {
        name: 'access-proj-alpha',
        description: 'Proyecto A con HTML',
        projectType: 'web',
        initialFiles: [
          {
            path: 'index.html',
            content: '<!doctype html><html><body><div id="root">ALPHA_OK</div></body></html>',
          },
          { path: 'notes.txt', content: 'archivo-alpha-intacto' },
        ],
      },
      userA
    );
    projectA = { projectId: recA.projectId, path: recA.path, name: recA.name };

    const recB = workspace.createStructuredProject(
      {
        name: 'access-proj-beta',
        description: 'Proyecto B con HTML',
        projectType: 'web',
        initialFiles: [
          {
            path: 'index.html',
            content: '<!doctype html><html><body><div id="root">BETA_OK</div></body></html>',
          },
        ],
      },
      userA
    );
    projectB = { projectId: recB.projectId, path: recB.path, name: recB.name };

    const recOld = workspace.createStructuredProject(
      {
        name: 'access-proj-archived',
        description: 'Proyecto archivado antiguo',
        projectType: 'web',
        initialFiles: [
          {
            path: 'index.html',
            content: '<!doctype html><html><body><div id="root">ARCHIVED_OK</div></body></html>',
          },
        ],
      },
      userA
    );
    workspace.updateProjectMetadata(recOld.projectId, { archived: true }, userA);
    archivedProject = { projectId: recOld.projectId, path: recOld.path, name: recOld.name };

    const started = await startServer(createAuthedTestApp(workspace));
    server = started.server;
    baseUrl = started.baseUrl;
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('uses a durable 2-hour default TTL for preview tokens', () => {
    expect(PREVIEW_TTL_MS).toBe(2 * 60 * 60 * 1000);
  });

  it('returns ownerUid and accurate localExists=true in workspace endpoints', async () => {
    const wsRes = await fetch(`${baseUrl}/api/workspace`, {
      headers: { 'x-test-uid': userA },
    });
    expect(wsRes.status).toBe(200);
    const ws = (await wsRes.json()) as {
      ownerUid: string;
      projectRecords: Array<{ projectId: string; localExists?: boolean }>;
    };
    expect(ws.ownerUid).toBe(userA);
    const recA = ws.projectRecords.find((p) => p.projectId === projectA.projectId);
    expect(recA?.localExists).toBe(true);

    const listRes = await fetch(
      `${baseUrl}/api/workspace/projects?includeArchived=true&includeTrashed=true`,
      { headers: { 'x-test-uid': userA } }
    );
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as {
      ownerUid: string;
      projects: Array<{ projectId: string; localExists?: boolean; archived?: boolean }>;
    };
    expect(list.ownerUid).toBe(userA);
    expect(list.projects.find((p) => p.projectId === archivedProject.projectId)?.localExists).toBe(
      true
    );
  });

  it('keeps Project A preview token working even after switching active project to Project B', async () => {
    const tokResA = await fetch(`${baseUrl}/api/live-studio/preview-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': userA },
      body: JSON.stringify({
        projectPath: projectA.path,
        projectId: projectA.projectId,
        entry: 'index.html',
      }),
    });
    expect(tokResA.status).toBe(200);
    const tokA = (await tokResA.json()) as {
      previewUrl: string;
      expiresAt: number;
      ttlMs: number;
      projectId: string;
    };
    expect(tokA.ttlMs).toBe(PREVIEW_TTL_MS);
    expect(tokA.projectId).toBe(projectA.projectId);
    expect(tokA.expiresAt).toBeGreaterThan(Date.now() + 60 * 60 * 1000);

    // Switch active project to Project B
    const switchRes = await fetch(`${baseUrl}/api/workspace/projects/active`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': userA },
      body: JSON.stringify({ projectId: projectB.projectId, folderPath: projectB.path }),
    });
    expect(switchRes.status).toBe(200);

    // Project A's preview URL must STILL serve Project A (never 403 or bleed Project B!)
    const prevA = await fetch(`${baseUrl}${tokA.previewUrl}`);
    expect(prevA.status).toBe(200);
    const htmlA = await prevA.text();
    expect(htmlA).toContain('ALPHA_OK');
    expect(htmlA).not.toContain('BETA_OK');
  });

  it('distinguishes expired preview tokens (401 + header) and leaves project files intact', async () => {
    const expired = issuePreviewToken(projectA.path, 'sid-exp', {
      ttlMs: -5000,
      ownerUid: userA,
    });
    const verified = verifyPreviewToken(expired.previewToken, projectA.path);
    expect(verified.valid).toBe(false);
    expect(verified.reason).toBe('expired');

    const expRes = await fetch(
      `${baseUrl}/live-preview/p/${encodeURIComponent(expired.previewToken)}/index.html`
    );
    expect(expRes.status).toBe(401);
    expect(expRes.headers.get('x-minato-preview-error')).toBe('expired');

    // Files remain untouched and token renewal succeeds immediately
    expect(workspace.readFile('notes.txt', projectA.path, userA)).toBe('archivo-alpha-intacto');

    const renewRes = await fetch(`${baseUrl}/api/live-studio/preview-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': userA },
      body: JSON.stringify({ projectId: projectA.projectId, entry: 'index.html' }),
    });
    expect(renewRes.status).toBe(200);
    const renewed = (await renewRes.json()) as { previewUrl: string };
    const okRes = await fetch(`${baseUrl}${renewed.previewUrl}`);
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toContain('ALPHA_OK');
  });

  it('allows opening older archived projects in Live Studio via projectId/projectPath', async () => {
    const stateRes = await fetch(
      `${baseUrl}/api/live-studio/state?projectId=${encodeURIComponent(archivedProject.projectId)}`,
      { headers: { 'x-test-uid': userA } }
    );
    expect(stateRes.status).toBe(200);
    const state = (await stateRes.json()) as {
      activePath: string;
      activeProjectId: string;
      hasIndexHtml: boolean;
    };
    expect(state.activePath).toBe(archivedProject.path);
    expect(state.activeProjectId).toBe(archivedProject.projectId);
    expect(state.hasIndexHtml).toBe(true);

    const tokRes = await fetch(`${baseUrl}/api/live-studio/preview-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': userA },
      body: JSON.stringify({ projectId: archivedProject.projectId, entry: 'index.html' }),
    });
    expect(tokRes.status).toBe(200);
    const tok = (await tokRes.json()) as { previewUrl: string };
    const prevRes = await fetch(`${baseUrl}${tok.previewUrl}`);
    expect(prevRes.status).toBe(200);
    expect(await prevRes.text()).toContain('ARCHIVED_OK');
  });

  it('strictly preserves multi-user UID isolation across Live Studio endpoints', async () => {
    const stateRes = await fetch(
      `${baseUrl}/api/live-studio/state?projectId=${encodeURIComponent(projectA.projectId)}`,
      { headers: { 'x-test-uid': userB } }
    );
    expect(stateRes.status).toBe(403);

    const tokRes = await fetch(`${baseUrl}/api/live-studio/preview-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': userB },
      body: JSON.stringify({ projectId: projectA.projectId, projectPath: projectA.path }),
    });
    expect(tokRes.status).toBe(403);

    const forged = issuePreviewToken(projectA.path, 'sid-b', { ownerUid: userB });
    const prevRes = await fetch(
      `${baseUrl}/live-preview/p/${encodeURIComponent(forged.previewToken)}/index.html`
    );
    expect([403, 404]).toContain(prevRes.status);
    expect(['cross_project', 'project_missing']).toContain(prevRes.headers.get('x-minato-preview-error'));
  });

  it('keeps localExists=true when merging synced records and only marks genuinely missing projects remote_only', () => {
    const local = workspace.listProjectRecords(userA, {
      includeArchived: true,
      includeTrashed: false,
    });
    const remote = [
      { ...local[0], syncSource: 'firestore' as const },
      {
        projectId: 'remote-only-cloud-id',
        ownerUid: userA,
        name: 'Cloud Only',
        path: '/nonexistent/cloud-only',
        description: '',
        goal: '',
        projectType: 'web' as const,
        techStack: [],
        customInstructions: '',
        status: 'Nuevo' as const,
        archived: false,
        deletedAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastActivityAt: new Date().toISOString(),
        lastSavedAt: new Date().toISOString(),
        versionCount: 0,
        errorCount: 0,
      },
    ];
    const merged = mergeProjectRecords({
      localRecords: local,
      remoteRecords: remote,
      remoteAvailable: true,
      ownerUid: userA,
    });
    expect(merged.find((p) => p.projectId === local[0].projectId)?.localExists).toBe(true);
    expect(merged.find((p) => p.projectId === local[0].projectId)?.syncSource).toBe('synced');
    expect(merged.find((p) => p.projectId === 'remote-only-cloud-id')?.localExists).toBe(false);
    expect(merged.find((p) => p.projectId === 'remote-only-cloud-id')?.syncStatus).toBe(
      'remote_only'
    );
  });
});
