import { Router } from 'express';
import { AgentTools } from '../agent.ts';
import {
  evaluateOpenSourceLibrary,
  inspectGitHubRepo,
  inspectGitLabProject,
  inspectNpmPackage,
  inspectPyPiPackage,
  parseRepoReference,
  readGitHubFile,
  readGitLabFile,
  searchGitHubRepos,
  searchGitLabProjects,
  searchSourcegraphCode,
} from '../capabilities/repoResearch.ts';
import { redactSecrets } from '../cryptoVault.ts';
import { importGitHubRepository } from '../repos.ts';
import { hashPayload, resolveOwnerUid, verifyApprovalToken } from '../security.ts';
import type { StudioStore } from '../studioStore.ts';
import type { RepoSource } from '../types.ts';
import { parseWithSchema, repoImportSchema } from '../validation.ts';
import type { WorkspaceManager } from '../workspace.ts';

export function createReposRouter(
  studioStore: StudioStore,
  workspace: WorkspaceManager
): Router {
  const router = Router();

  router.get('/', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const stored = studioStore.listRepos(ownerUid);
    const byPath = new Map(stored.map((r) => [r.localPath, r]));
    const projects = workspace.listProjects(ownerUid);
    const combined: RepoSource[] = [...stored];

    for (const proj of projects) {
      if (!byPath.has(proj.path)) {
        let count = 0;
        try {
          count = workspace.listFiles('', proj.path, 500, ownerUid).length;
        } catch {
          count = 0;
        }
        combined.push({
          id: `local-${Buffer.from(proj.path).toString('base64url').slice(0, 12)}`,
          name: proj.name,
          sourceType: 'local',
          localPath: proj.path,
          lastSyncedAt: new Date().toISOString(),
          fileCount: count,
          summary: 'Proyecto local en sandbox autorizado.',
        });
      }
    }

    res.json({
      repos: combined,
      activeProjectPath: workspace.getActivePath(ownerUid),
    });
  });

  router.post('/search', async (req, res) => {
    try {
      const body = (req.body || {}) as {
        query?: string;
        platform?: 'all' | 'github' | 'gitlab' | 'sourcegraph' | 'npm' | 'pypi';
        authToken?: string;
      };
      const query = String(body.query || '').trim();
      if (!query) {
        res.status(400).json({ error: 'Ingresa un término de búsqueda.' });
        return;
      }
      const platform = body.platform || 'all';
      const auth = body.authToken?.trim() ? { token: body.authToken.trim() } : undefined;

      const [github, gitlab, sourcegraph, npmPkg, pypiPkg] = await Promise.all([
        platform === 'all' || platform === 'github'
          ? searchGitHubRepos(query, { maxResults: 6, auth })
          : Promise.resolve([]),
        platform === 'all' || platform === 'gitlab'
          ? searchGitLabProjects(query, { maxResults: 5, auth })
          : Promise.resolve([]),
        platform === 'all' || platform === 'sourcegraph'
          ? searchSourcegraphCode(query, { maxResults: 5 })
          : Promise.resolve([]),
        platform === 'all' || platform === 'npm'
          ? inspectNpmPackage(query)
          : Promise.resolve(null),
        platform === 'all' || platform === 'pypi'
          ? inspectPyPiPackage(query)
          : Promise.resolve(null),
      ]);

      res.json({
        ok: true,
        query,
        results: [...github, ...gitlab],
        codeMatches: sourcegraph,
        packages: [npmPkg, pypiPkg].filter(Boolean),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.post('/inspect', async (req, res) => {
    try {
      const body = (req.body || {}) as {
        target?: string;
        platform?: 'github' | 'gitlab' | 'npm' | 'pypi';
        authToken?: string;
      };
      const target = String(body.target || '').trim();
      if (!target) {
        res.status(400).json({ error: 'Indica un repositorio o paquete a inspeccionar.' });
        return;
      }
      const auth = body.authToken?.trim() ? { token: body.authToken.trim() } : undefined;
      const parsed = parseRepoReference(target);

      if (body.platform === 'npm') {
        const pkg = await inspectNpmPackage(target);
        if (!pkg) {
          res.status(404).json({ error: `Paquete npm "${target}" no encontrado.` });
          return;
        }
        res.json({ ok: true, kind: 'package', package: pkg });
        return;
      }
      if (body.platform === 'pypi') {
        const pkg = await inspectPyPiPackage(target);
        if (!pkg) {
          res.status(404).json({ error: `Paquete PyPI "${target}" no encontrado.` });
          return;
        }
        res.json({ ok: true, kind: 'package', package: pkg });
        return;
      }

      if (body.platform === 'gitlab' || parsed?.platform === 'gitlab') {
        const report = await inspectGitLabProject(parsed?.fullName || target, {
          host: parsed?.host,
          auth,
        });
        if (!report) {
          res.status(404).json({ error: `Proyecto GitLab "${target}" no accesible.` });
          return;
        }
        res.json({ ok: true, kind: 'repo', report });
        return;
      }

      const ghReport = await inspectGitHubRepo(parsed?.fullName || target, { auth });
      if (!ghReport) {
        res.status(404).json({ error: `Repositorio GitHub "${target}" no encontrado o requiere autorización.` });
        return;
      }
      res.json({ ok: true, kind: 'repo', report: ghReport });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.post('/file', async (req, res) => {
    try {
      const body = (req.body || {}) as {
        target?: string;
        filePath?: string;
        ref?: string;
        platform?: 'github' | 'gitlab';
        authToken?: string;
      };
      const target = String(body.target || '').trim();
      const filePath = String(body.filePath || '').trim();
      if (!target || !filePath) {
        res.status(400).json({ error: 'target y filePath son obligatorios.' });
        return;
      }
      const auth = body.authToken?.trim() ? { token: body.authToken.trim() } : undefined;
      const parsed = parseRepoReference(target);

      const fileRes =
        body.platform === 'gitlab' || parsed?.platform === 'gitlab'
          ? await readGitLabFile(parsed?.fullName || target, filePath, {
              host: parsed?.host,
              ref: body.ref,
              auth,
            })
          : await readGitHubFile(parsed?.fullName || target, filePath, {
              ref: body.ref,
              auth,
            });
      if (!fileRes.ok) {
        res.status(404).json({ error: fileRes.error || 'Archivo no encontrado.' });
        return;
      }
      res.json({ ...fileRes, ok: true });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.post('/evaluate', async (req, res) => {
    try {
      const body = (req.body || {}) as {
        target?: string;
        projectPath?: string;
        authToken?: string;
      };
      const target = String(body.target || '').trim();
      if (!target) {
        res.status(400).json({ error: 'Especifica un paquete o repositorio a evaluar.' });
        return;
      }
      const ownerUid = resolveOwnerUid(req);
      const evaluation = await evaluateOpenSourceLibrary(target, {
        workspace,
        projectPath:
          body.projectPath?.trim() || workspace.getActivePath(ownerUid) || undefined,
        auth: body.authToken?.trim() ? { token: body.authToken.trim() } : undefined,
      });
      res.json({ ok: true, evaluation });
    } catch (err: unknown) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  router.post('/import', async (req, res) => {
    try {
      const parsed = parseWithSchema(repoImportSchema, req.body || {});
      const valid = verifyApprovalToken(
        parsed.approvalToken,
        'repo_import',
        hashPayload({ url: parsed.url, branch: parsed.branch || '' })
      );
      if (!valid) {
        res.status(403).json({
          error: 'Aprobación de servidor inválida o expirada para importar repositorio.',
        });
        return;
      }
      const ownerUid = resolveOwnerUid(req);
      const result = await importGitHubRepository(
        {
          url: parsed.url,
          branch: parsed.branch,
          name: parsed.name,
          ownerUid,
        },
        studioStore,
        workspace
      );
      if (result.repo) {
        studioStore.upsertRepo({ ...result.repo, ownerUid });
      }
      res.json({
        ...result,
        projects: workspace.listProjects(ownerUid),
        activeProject: workspace.getActivePath(ownerUid),
        files: workspace.listFiles('', undefined, 400, ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/activate', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const folderPath = String(req.body?.localPath || '').trim();
      const active = workspace.switchProject(folderPath, ownerUid);
      res.json({
        activeProject: active,
        projects: workspace.listProjects(ownerUid),
        files: workspace.listFiles('', undefined, 400, ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/diagnose', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const targetPath = String(
        req.body?.localPath || workspace.getActivePath(ownerUid) || ''
      ).trim();
      const validated = workspace.validateProjectDir(targetPath, ownerUid);
      const tools = new AgentTools(validated, ownerUid);
      const report = await tools.analyzeCode(workspace, ownerUid);
      const files = workspace.listFiles('', validated, 300, ownerUid);
      res.json({
        localPath: validated,
        fileCount: files.length,
        report,
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.delete('/:id', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const ok = studioStore.deleteRepo(req.params.id, ownerUid);
    res.json({ ok });
  });

  return router;
}
