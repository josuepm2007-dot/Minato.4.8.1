import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { getZipImportLimits } from './zipImportConfig.ts';
import { assertSafeOutboundUrl, safeFetch } from './netGuard.ts';
import type { StudioStore } from './studioStore.ts';
import type { RepoSource, TaskRecord } from './types.ts';
import {
  IGNORED_DIRS,
  isSensitiveFilename,
  SANDBOX_ROOT,
  type WorkspaceManager,
} from './workspace.ts';

export function parseGitHubRepoUrl(rawUrl: string): {
  owner: string;
  repo: string;
  canonicalUrl: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('La URL del repositorio es inválida.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Solo se permiten repositorios mediante HTTPS.');
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'www.github.com') {
    throw new Error(
      'Por seguridad, la importación directa está limitada a repositorios públicos de github.com.'
    );
  }
  const segments = parsed.pathname
    .replace(/\.git$/i, '')
    .split('/')
    .filter(Boolean);
  if (segments.length < 2) {
    throw new Error('Formato esperado: https://github.com/usuario/repositorio');
  }
  const owner = segments[0];
  const repo = segments[1];
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error('El propietario o nombre del repositorio contiene caracteres no válidos.');
  }
  return {
    owner,
    repo,
    canonicalUrl: `https://github.com/${owner}/${repo}`,
  };
}

export async function importGitHubRepository(
  options: { url: string; branch?: string; name?: string; ownerUid?: string },
  studioStore: StudioStore,
  workspace: WorkspaceManager
): Promise<{ repo: RepoSource; task: TaskRecord }> {
  const ownerUid = options.ownerUid?.trim() || 'local';
  const { owner, repo, canonicalUrl } = parseGitHubRepoUrl(options.url);
  const taskId = `task-${crypto.randomUUID().slice(0, 8)}`;
  const startedAt = new Date().toISOString();
  const task: TaskRecord = {
    id: taskId,
    ownerUid,
    type: 'repo_import',
    title: `Importar repositorio: ${owner}/${repo}`,
    status: 'running',
    progress: 15,
    agentIds: [],
    dependsOn: [],
    startedAt,
    meta: { url: canonicalUrl },
  };
  studioStore.upsertTask(task);

  try {
    let targetBranch = options.branch?.trim() || '';
    if (!targetBranch) {
      const apiMetaUrl = await assertSafeOutboundUrl(
        `https://api.github.com/repos/${owner}/${repo}`,
        false
      );
      const metaRes = await safeFetch(
        apiMetaUrl,
        {
          headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': 'Minato-AI-Studio-3',
          },
        },
        { allowLocal: false, allowRedirects: true, maxRedirects: 2 }
      );
      if (metaRes.ok) {
        const metaJson = (await metaRes.json()) as { default_branch?: string };
        targetBranch = metaJson.default_branch || 'main';
      } else {
        targetBranch = 'main';
      }
    }

    const zipUrl = await assertSafeOutboundUrl(
      `https://codeload.github.com/${owner}/${repo}/zip/refs/heads/${encodeURIComponent(
        targetBranch
      )}`,
      false
    );
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45_000);
    let zipRes: Response;
    try {
      zipRes = await safeFetch(
        zipUrl,
        {
          headers: { 'User-Agent': 'Minato-AI-Studio-3' },
          signal: controller.signal,
        },
        { allowLocal: false, allowRedirects: true, maxRedirects: 3 }
      );
    } finally {
      clearTimeout(timer);
    }

    if (!zipRes.ok) {
      throw new Error(
        `No se pudo descargar el repositorio (${owner}/${repo} rama "${targetBranch}", HTTP ${zipRes.status}). Verifica que sea público y la rama exista.`
      );
    }

    const limits = getZipImportLimits();
    const buf = Buffer.from(await zipRes.arrayBuffer());
    if (limits.maxUploadBytes > 0 && buf.length > limits.maxUploadBytes) {
      throw new Error(
        `El archivo comprimido del repositorio supera el límite configurado de ${limits.maxUploadMb} MB.`
      );
    }

    const zip = await JSZip.loadAsync(buf, { checkCRC32: true });
    const entries = Object.values(zip.files).filter((f) => !f.dir);
    if (entries.length === 0) {
      throw new Error('El repositorio descargado no contiene archivos.');
    }
    if (limits.maxFiles > 0 && entries.length > limits.maxFiles) {
      throw new Error(
        `El repositorio contiene ${entries.length} archivos (límite configurado: ${limits.maxFiles}; ajustable con MINATO_ZIP_MAX_FILES=0).`
      );
    }

    const cleanSlug = (options.name?.trim() || `${owner}-${repo}`)
      .replace(/[^A-Za-z0-9._-]/g, '-')
      .slice(0, 80);
    const sandboxBase = workspace.getSandboxRoot
      ? workspace.getSandboxRoot(ownerUid)
      : SANDBOX_ROOT;
    const destRoot = path.join(sandboxBase, cleanSlug);
    fs.mkdirSync(destRoot, { recursive: true });

    let extractedBytes = 0;
    let writtenCount = 0;
    const maxExtractedBytes = limits.maxUncompressedBytes;

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      const normalized = entry.name.replace(/\\/g, '/');
      if (normalized.includes('\0') || /^([A-Za-z]:|[\\/])/.test(normalized)) {
        continue;
      }
      const parts = normalized.split('/').filter(Boolean);
      // Strip GitHub's outer "<repo>-<branch>/" prefix if present
      const relParts = parts.length > 1 ? parts.slice(1) : parts;
      if (relParts.length === 0) continue;
      if (
        relParts.some(
          (p) => p === '..' || p === '.git' || IGNORED_DIRS.has(p)
        )
      ) {
        continue;
      }
      const base = relParts[relParts.length - 1];
      if (isSensitiveFilename(base)) continue;

      let contentBuf: Buffer;
      try {
        contentBuf = await entry.async('nodebuffer');
      } catch {
        continue;
      }
      if (limits.maxSingleFileBytes > 0 && contentBuf.length > limits.maxSingleFileBytes) {
        continue;
      }
      extractedBytes += contentBuf.length;
      if (maxExtractedBytes > 0 && extractedBytes > maxExtractedBytes) {
        throw new Error(
          `El tamaño descomprimido del repositorio excede el límite configurado de ${limits.maxUncompressedMb} MB.`
        );
      }

      const relPath = relParts.join('/');
      const outPath = workspace.safePath(relPath, destRoot, false, ownerUid);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, contentBuf);
      writtenCount += 1;

      if ((i + 1) % limits.batchSize === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }

    const authorizedPath = workspace.authorizeProject(destRoot, ownerUid);
    workspace.recordOperation(
      'repo_import',
      cleanSlug,
      `Importado desde ${canonicalUrl} (${targetBranch}) · ${writtenCount} archivos`,
      'ok',
      authorizedPath,
      ownerUid
    );

    const repoRecord: RepoSource = {
      id: `repo-${crypto.randomUUID().slice(0, 8)}`,
      ownerUid,
      name: cleanSlug,
      sourceType: 'github_https',
      remoteUrl: canonicalUrl,
      branch: targetBranch,
      localPath: authorizedPath,
      lastSyncedAt: new Date().toISOString(),
      fileCount: writtenCount,
      summary: `Importado de ${owner}/${repo} (rama ${targetBranch}) sin ejecución automática de scripts.`,
    };
    studioStore.upsertRepo(repoRecord);

    const completedTask = studioStore.upsertTask({
      ...task,
      status: 'completed',
      progress: 100,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - Date.parse(startedAt),
      resultSummary: `${writtenCount} archivos importados en ${cleanSlug}.`,
    });

    return { repo: repoRecord, task: completedTask };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    studioStore.upsertTask({
      ...task,
      status: 'failed',
      progress: 100,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - Date.parse(startedAt),
      error: msg,
    });
    throw err;
  }
}
