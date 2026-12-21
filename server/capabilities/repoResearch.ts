import { MINATO_VERSION } from '../../shared/version.ts';
import { assertSafeOutboundUrl, safeFetch } from '../netGuard.ts';
import type { WorkspaceManager } from '../workspace.ts';
import { wrapUntrustedExternalContent } from './webResearch.ts';

export type RepoPlatform = 'github' | 'gitlab' | 'sourcegraph' | 'npm' | 'pypi';

export interface RepoSearchResult {
  platform: RepoPlatform;
  fullName: string;
  description: string;
  url: string;
  stars?: number;
  language?: string;
  license?: string;
  updatedAt?: string;
  latestVersion?: string;
  archived?: boolean;
}

export interface RepoReleaseInfo {
  tag: string;
  name: string;
  publishedAt?: string;
  prerelease?: boolean;
  url?: string;
  notesExcerpt?: string;
}

export interface RepoCommitInfo {
  sha: string;
  message: string;
  author?: string;
  date?: string;
  url?: string;
}

export interface RepoIssueOrPrInfo {
  number: number;
  title: string;
  state: string;
  isPullRequest: boolean;
  updatedAt?: string;
  url?: string;
}

export interface RepoVulnerabilityInfo {
  id: string;
  summary: string;
  severity?: string;
  aliases?: string[];
  fixedIn?: string;
}

export interface RepoInspectionReport {
  platform: RepoPlatform;
  fullName: string;
  url: string;
  defaultBranch?: string;
  description?: string;
  stars?: number;
  forks?: number;
  openIssuesCount?: number;
  language?: string;
  license?: string;
  topics?: string[];
  archived?: boolean;
  updatedAt?: string;
  pushedAt?: string;
  readmeExcerpt?: string;
  changelogExcerpt?: string;
  configFilesFound?: string[];
  treeEntries?: Array<{ path: string; type: 'blob' | 'tree' }>;
  releases?: RepoReleaseInfo[];
  tags?: string[];
  commits?: RepoCommitInfo[];
  issues?: RepoIssueOrPrInfo[];
  pullRequests?: RepoIssueOrPrInfo[];
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  vulnerabilities?: RepoVulnerabilityInfo[];
  fetchedAt: string;
  untrustedPromptBlock?: string;
}

export interface PackageRegistryReport {
  registry: 'npm' | 'pypi';
  name: string;
  latestVersion: string;
  description?: string;
  license?: string;
  homepage?: string;
  repositoryUrl?: string;
  publishedAt?: string;
  dependencies?: Record<string, string>;
  vulnerabilities?: RepoVulnerabilityInfo[];
  fetchedAt: string;
}

export interface OpenSourceEvaluationReport {
  target: string;
  platform: RepoPlatform;
  latestVersion?: string;
  license?: string;
  maintenanceStatus: 'active' | 'moderate' | 'stale' | 'archived' | 'unknown';
  securityStatus: 'clean' | 'vulnerabilities_found' | 'unchecked';
  vulnerabilities: RepoVulnerabilityInfo[];
  projectCompatibility?: {
    hasActivePackageJson: boolean;
    alreadyInstalledVersion?: string;
    notes: string[];
  };
  summaryMarkdown: string;
  fetchedAt: string;
}

export interface RepoAuthContext {
  /** Optional short-lived bearer token explicitly provided by user for private repo access (never stored/logged). */
  token?: string;
}

function buildHeaders(accept: string, authToken?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: accept,
    'User-Agent': `Minato-AI-Studio-RepoResearch/${MINATO_VERSION} (+read-only)`,
  };
  if (authToken && authToken.trim()) {
    headers.Authorization = `Bearer ${authToken.trim()}`;
  }
  return headers;
}

async function fetchJsonSafe<T>(
  rawUrl: string,
  options?: {
    accept?: string;
    method?: 'GET' | 'POST';
    body?: string;
    contentType?: string;
    authToken?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }
): Promise<{ ok: boolean; status: number; data?: T; text?: string; error?: string }> {
  try {
    await assertSafeOutboundUrl(rawUrl, false);
  } catch (err: unknown) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options?.timeoutMs ?? 9_000);
  const onAbort = () => controller.abort();
  options?.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const headers = buildHeaders(
      options?.accept || 'application/json',
      options?.authToken
    );
    if (options?.contentType) {
      headers['Content-Type'] = options.contentType;
    }
    const res = await safeFetch(
      rawUrl,
      {
        method: options?.method || 'GET',
        headers,
        body: options?.body,
        signal: controller.signal,
      },
      { allowLocal: false, allowRedirects: true, maxRedirects: 3 }
    );
    const raw = await res.text();
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        text: raw.slice(0, 600),
        error: `HTTP ${res.status} (${rawUrl.split('?')[0]})`,
      };
    }
    try {
      return { ok: true, status: res.status, data: JSON.parse(raw) as T, text: raw };
    } catch {
      return { ok: true, status: res.status, text: raw };
    }
  } catch (err: unknown) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener('abort', onAbort);
  }
}

export function parseRepoReference(
  input: string
): { platform: 'github' | 'gitlab'; host: string; fullName: string } | null {
  const trimmed = String(input || '').trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'https:') return null;
      const host = parsed.hostname.toLowerCase();
      const parts = parsed.pathname
        .replace(/\.git$/i, '')
        .split('/')
        .filter(Boolean);
      if (parts.length < 2) return null;
      if (host === 'github.com' || host === 'www.github.com') {
        return { platform: 'github', host: 'github.com', fullName: `${parts[0]}/${parts[1]}` };
      }
      if (host === 'gitlab.com' || host.includes('gitlab')) {
        const stopIdx = parts.findIndex((p) => p === '-');
        const repoParts = stopIdx > 1 ? parts.slice(0, stopIdx) : parts;
        return { platform: 'gitlab', host, fullName: repoParts.join('/') };
      }
    } catch {
      return null;
    }
  }
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) {
    return { platform: 'github', host: 'github.com', fullName: trimmed };
  }
  return null;
}

export async function searchGitHubRepos(
  query: string,
  options?: { maxResults?: number; auth?: RepoAuthContext; signal?: AbortSignal }
): Promise<RepoSearchResult[]> {
  const maxResults = Math.max(1, Math.min(12, options?.maxResults ?? 6));
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(
    query
  )}&sort=stars&order=desc&per_page=${maxResults}`;
  const res = await fetchJsonSafe<{
    items?: Array<{
      full_name: string;
      description?: string;
      html_url: string;
      stargazers_count?: number;
      language?: string;
      license?: { spdx_id?: string };
      updated_at?: string;
      archived?: boolean;
    }>;
  }>(url, {
    accept: 'application/vnd.github+json',
    authToken: options?.auth?.token,
    signal: options?.signal,
  });
  if (!res.ok || !res.data?.items) return [];
  return res.data.items.slice(0, maxResults).map((r) => ({
    platform: 'github',
    fullName: r.full_name,
    description: (r.description || '').slice(0, 320),
    url: r.html_url,
    stars: r.stargazers_count,
    language: r.language || undefined,
    license: r.license?.spdx_id || undefined,
    updatedAt: r.updated_at,
    archived: r.archived,
  }));
}

export async function searchGitLabProjects(
  query: string,
  options?: { maxResults?: number; host?: string; auth?: RepoAuthContext; signal?: AbortSignal }
): Promise<RepoSearchResult[]> {
  const host = (options?.host || 'gitlab.com').replace(/[^a-z0-9.-]/gi, '');
  const maxResults = Math.max(1, Math.min(10, options?.maxResults ?? 5));
  const url = `https://${host}/api/v4/projects?search=${encodeURIComponent(
    query
  )}&order_by=star_count&sort=desc&per_page=${maxResults}`;
  const res = await fetchJsonSafe<
    Array<{
      path_with_namespace: string;
      description?: string;
      web_url: string;
      star_count?: number;
      last_activity_at?: string;
      archived?: boolean;
    }>
  >(url, {
    authToken: options?.auth?.token,
    signal: options?.signal,
  });
  if (!res.ok || !Array.isArray(res.data)) return [];
  return res.data.slice(0, maxResults).map((p) => ({
    platform: 'gitlab',
    fullName: p.path_with_namespace,
    description: (p.description || '').slice(0, 320),
    url: p.web_url,
    stars: p.star_count,
    updatedAt: p.last_activity_at,
    archived: p.archived,
  }));
}

export async function searchSourcegraphCode(
  query: string,
  options?: { maxResults?: number; signal?: AbortSignal }
): Promise<Array<{ repository: string; filePath: string; url: string; preview: string }>> {
  const maxResults = Math.max(1, Math.min(10, options?.maxResults ?? 6));
  const gql = `query SearchCode($query: String!) {
    search(query: $query, version: V2, patternType: standard) {
      results {
        results {
          __typename
          ... on FileMatch {
            repository { name url }
            file { path url }
            lineMatches { lineNumber preview }
          }
        }
      }
    }
  }`;
  const res = await fetchJsonSafe<{
    data?: {
      search?: {
        results?: {
          results?: Array<{
            __typename?: string;
            repository?: { name: string; url: string };
            file?: { path: string; url: string };
            lineMatches?: Array<{ lineNumber: number; preview: string }>;
          }>;
        };
      };
    };
  }>('https://sourcegraph.com/.api/graphql', {
    method: 'POST',
    contentType: 'application/json',
    body: JSON.stringify({ query: gql, variables: { query: `${query} count:${maxResults}` } }),
    signal: options?.signal,
  });
  if (!res.ok || !res.data?.data?.search?.results?.results) return [];
  const matches = res.data.data.search.results.results
    .filter((r) => r.__typename === 'FileMatch' && r.repository && r.file)
    .slice(0, maxResults);
  return matches.map((m) => ({
    repository: m.repository!.name,
    filePath: m.file!.path,
    url: `https://sourcegraph.com${m.file!.url}`,
    preview: (m.lineMatches || [])
      .slice(0, 3)
      .map((l) => `L${l.lineNumber}: ${l.preview.trim()}`)
      .join('\n'),
  }));
}

export async function readGitHubFile(
  fullName: string,
  filePath: string,
  options?: { ref?: string; maxChars?: number; auth?: RepoAuthContext; signal?: AbortSignal }
): Promise<{ ok: boolean; path: string; content: string; truncated: boolean; error?: string }> {
  const cleanFile = String(filePath || '').replace(/^\/+/, '');
  const maxChars = Math.max(500, Math.min(40_000, options?.maxChars ?? 14_000));
  const encodedPath = cleanFile
    .split('/')
    .map((s) => encodeURIComponent(s))
    .join('/');
  const refQuery = options?.ref ? `?ref=${encodeURIComponent(options.ref)}` : '';
  const apiUrl = `https://api.github.com/repos/${fullName}/contents/${encodedPath}${refQuery}`;
  const res = await fetchJsonSafe<{ content?: string; encoding?: string } | string>(apiUrl, {
    accept: 'application/vnd.github+json',
    authToken: options?.auth?.token,
    signal: options?.signal,
  });
  if (!res.ok) {
    return {
      ok: false,
      path: cleanFile,
      content: '',
      truncated: false,
      error: res.error || `No se pudo leer ${cleanFile}`,
    };
  }
  let decoded = '';
  if (typeof res.data === 'object' && res.data && typeof res.data.content === 'string') {
    decoded =
      res.data.encoding === 'base64'
        ? Buffer.from(res.data.content.replace(/\n/g, ''), 'base64').toString('utf-8')
        : res.data.content;
  } else if (typeof res.text === 'string') {
    decoded = res.text;
  }
  return {
    ok: true,
    path: cleanFile,
    content: decoded.slice(0, maxChars),
    truncated: decoded.length > maxChars,
  };
}

export async function readGitLabFile(
  projectPathOrId: string,
  filePath: string,
  options?: { host?: string; ref?: string; maxChars?: number; auth?: RepoAuthContext; signal?: AbortSignal }
): Promise<{ ok: boolean; path: string; content: string; truncated: boolean; error?: string }> {
  const host = (options?.host || 'gitlab.com').replace(/[^a-z0-9.-]/gi, '');
  const ref = options?.ref || 'HEAD';
  const maxChars = Math.max(500, Math.min(40_000, options?.maxChars ?? 14_000));
  const cleanFile = String(filePath || '').replace(/^\/+/, '');
  const rawUrl = `https://${host}/api/v4/projects/${encodeURIComponent(
    projectPathOrId
  )}/repository/files/${encodeURIComponent(cleanFile)}/raw?ref=${encodeURIComponent(ref)}`;
  const res = await fetchJsonSafe<string>(rawUrl, {
    accept: 'text/plain',
    authToken: options?.auth?.token,
    signal: options?.signal,
  });
  if (!res.ok) {
    return {
      ok: false,
      path: cleanFile,
      content: '',
      truncated: false,
      error: res.error || `No se pudo leer ${cleanFile}`,
    };
  }
  const body = res.text || '';
  return {
    ok: true,
    path: cleanFile,
    content: body.slice(0, maxChars),
    truncated: body.length > maxChars,
  };
}

export async function queryOsvVulnerabilities(
  ecosystem: 'npm' | 'PyPI',
  packageName: string,
  version?: string,
  signal?: AbortSignal
): Promise<RepoVulnerabilityInfo[]> {
  const payload: Record<string, unknown> = {
    package: { name: packageName, ecosystem },
  };
  if (version && version !== 'unknown') {
    payload.version = version.replace(/^[^0-9]*/, '');
  }
  const res = await fetchJsonSafe<{
    vulns?: Array<{
      id: string;
      summary?: string;
      details?: string;
      aliases?: string[];
      severity?: Array<{ score?: string; type?: string }>;
      affected?: Array<{
        ranges?: Array<{ events?: Array<{ fixed?: string }> }>;
      }>;
    }>;
  }>('https://api.osv.dev/v1/query', {
    method: 'POST',
    contentType: 'application/json',
    body: JSON.stringify(payload),
    signal,
    timeoutMs: 6_500,
  });
  if (!res.ok || !res.data?.vulns) return [];
  return res.data.vulns.slice(0, 8).map((v) => {
    const fixed = v.affected?.[0]?.ranges?.[0]?.events?.find((e) => e.fixed)?.fixed;
    return {
      id: v.id,
      summary: (v.summary || v.details || 'Vulnerabilidad reportada en OSV').slice(0, 240),
      severity: v.severity?.[0]?.score || v.severity?.[0]?.type,
      aliases: v.aliases?.slice(0, 4),
      fixedIn: fixed,
    };
  });
}

export async function inspectNpmPackage(
  packageName: string,
  options?: { includeVulns?: boolean; signal?: AbortSignal }
): Promise<PackageRegistryReport | null> {
  const url = `https://registry.npmjs.org/${encodeURIComponent(packageName)}`;
  const res = await fetchJsonSafe<{
    name?: string;
    description?: string;
    license?: string | { type?: string };
    homepage?: string;
    repository?: { url?: string } | string;
    'dist-tags'?: { latest?: string };
    time?: Record<string, string>;
    versions?: Record<
      string,
      {
        version?: string;
        dependencies?: Record<string, string>;
        license?: string | { type?: string };
      }
    >;
  }>(url, { signal: options?.signal });
  if (!res.ok || !res.data?.name) return null;

  const latest = res.data['dist-tags']?.latest || 'unknown';
  const verObj = res.data.versions?.[latest];
  const rawLicense = verObj?.license || res.data.license;
  const license =
    typeof rawLicense === 'string' ? rawLicense : rawLicense?.type || undefined;
  const rawRepo =
    typeof res.data.repository === 'string'
      ? res.data.repository
      : res.data.repository?.url;
  const vulnerabilities =
    options?.includeVulns !== false
      ? await queryOsvVulnerabilities('npm', res.data.name, latest, options?.signal)
      : [];

  return {
    registry: 'npm',
    name: res.data.name,
    latestVersion: latest,
    description: res.data.description?.slice(0, 360),
    license,
    homepage: res.data.homepage,
    repositoryUrl: rawRepo?.replace(/^git\+/, '').replace(/\.git$/, ''),
    publishedAt: res.data.time?.[latest] || res.data.time?.modified,
    dependencies: verObj?.dependencies,
    vulnerabilities,
    fetchedAt: new Date().toISOString(),
  };
}

export async function inspectPyPiPackage(
  packageName: string,
  options?: { includeVulns?: boolean; signal?: AbortSignal }
): Promise<PackageRegistryReport | null> {
  const url = `https://pypi.org/pypi/${encodeURIComponent(packageName)}/json`;
  const res = await fetchJsonSafe<{
    info?: {
      name?: string;
      version?: string;
      summary?: string;
      license?: string;
      home_page?: string;
      project_urls?: Record<string, string>;
      requires_dist?: string[];
    };
    releases?: Record<string, Array<{ upload_time_iso_8601?: string }>>;
  }>(url, { signal: options?.signal });
  if (!res.ok || !res.data?.info?.name) return null;

  const info = res.data.info;
  const pkgName = String(info.name || name).trim();
  const latest = info.version || 'unknown';
  const releaseFiles = res.data.releases?.[latest] || [];
  const deps: Record<string, string> = {};
  for (const dep of (info.requires_dist || []).slice(0, 25)) {
    const clean = dep.split(';')[0].trim();
    const parts = clean.split(/[\s(>=<!~]+/);
    if (parts[0]) deps[parts[0]] = clean.slice(parts[0].length).trim() || '*';
  }
  const vulnerabilities =
    options?.includeVulns !== false
      ? await queryOsvVulnerabilities('PyPI', pkgName, latest, options?.signal)
      : [];

  return {
    registry: 'pypi',
    name: pkgName,
    latestVersion: latest,
    description: info.summary?.slice(0, 360),
    license: info.license || undefined,
    homepage: info.home_page || info.project_urls?.Homepage || info.project_urls?.Source,
    repositoryUrl: info.project_urls?.Source || info.project_urls?.Repository,
    publishedAt: releaseFiles[0]?.upload_time_iso_8601,
    dependencies: deps,
    vulnerabilities,
    fetchedAt: new Date().toISOString(),
  };
}

export async function inspectGitHubRepo(
  fullName: string,
  options?: { auth?: RepoAuthContext; signal?: AbortSignal }
): Promise<RepoInspectionReport | null> {
  const fetchedAt = new Date().toISOString();
  const baseUrl = `https://api.github.com/repos/${fullName}`;
  const metaRes = await fetchJsonSafe<{
    full_name: string;
    html_url: string;
    default_branch?: string;
    description?: string;
    stargazers_count?: number;
    forks_count?: number;
    open_issues_count?: number;
    language?: string;
    license?: { spdx_id?: string; name?: string };
    topics?: string[];
    archived?: boolean;
    updated_at?: string;
    pushed_at?: string;
  }>(baseUrl, {
    accept: 'application/vnd.github+json',
    authToken: options?.auth?.token,
    signal: options?.signal,
  });

  if (!metaRes.ok || !metaRes.data) return null;
  const meta = metaRes.data;
  const branch = meta.default_branch || 'main';

  const [releasesRes, tagsRes, commitsRes, issuesRes, treeRes, readmeRes, pkgRes, changelogRes] =
    await Promise.all([
      fetchJsonSafe<
        Array<{
          tag_name: string;
          name?: string;
          published_at?: string;
          prerelease?: boolean;
          html_url?: string;
          body?: string;
        }>
      >(`${baseUrl}/releases?per_page=5`, {
        accept: 'application/vnd.github+json',
        authToken: options?.auth?.token,
        signal: options?.signal,
      }),
      fetchJsonSafe<Array<{ name: string }>>(`${baseUrl}/tags?per_page=8`, {
        accept: 'application/vnd.github+json',
        authToken: options?.auth?.token,
        signal: options?.signal,
      }),
      fetchJsonSafe<
        Array<{
          sha: string;
          html_url?: string;
          commit?: { message?: string; author?: { name?: string; date?: string } };
        }>
      >(`${baseUrl}/commits?per_page=8`, {
        accept: 'application/vnd.github+json',
        authToken: options?.auth?.token,
        signal: options?.signal,
      }),
      fetchJsonSafe<
        Array<{
          number: number;
          title: string;
          state: string;
          updated_at?: string;
          html_url?: string;
          pull_request?: unknown;
        }>
      >(`${baseUrl}/issues?state=open&per_page=10`, {
        accept: 'application/vnd.github+json',
        authToken: options?.auth?.token,
        signal: options?.signal,
      }),
      fetchJsonSafe<{
        tree?: Array<{ path: string; type: 'blob' | 'tree' }>;
      }>(`${baseUrl}/git/trees/${encodeURIComponent(branch)}?recursive=1`, {
        accept: 'application/vnd.github+json',
        authToken: options?.auth?.token,
        signal: options?.signal,
      }),
      readGitHubFile(meta.full_name, 'README.md', {
        ref: branch,
        maxChars: 5_000,
        auth: options?.auth,
        signal: options?.signal,
      }),
      readGitHubFile(meta.full_name, 'package.json', {
        ref: branch,
        maxChars: 8_000,
        auth: options?.auth,
        signal: options?.signal,
      }),
      readGitHubFile(meta.full_name, 'CHANGELOG.md', {
        ref: branch,
        maxChars: 3_000,
        auth: options?.auth,
        signal: options?.signal,
      }),
    ]);

  let dependencies: Record<string, string> | undefined;
  let devDependencies: Record<string, string> | undefined;
  let npmPackageName = '';
  if (pkgRes.ok && pkgRes.content) {
    try {
      const pkg = JSON.parse(pkgRes.content) as {
        name?: string;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      npmPackageName = pkg.name || '';
      dependencies = pkg.dependencies;
      devDependencies = pkg.devDependencies;
    } catch {
      // ignore invalid package.json
    }
  }

  const vulnerabilities = npmPackageName
    ? await queryOsvVulnerabilities('npm', npmPackageName, undefined, options?.signal)
    : [];

  const treeEntries = (treeRes.data?.tree || []).slice(0, 140);
  const configFilesFound = treeEntries
    .filter((e) =>
      /(package\.json|tsconfig\.json|pyproject\.toml|cargo\.toml|go\.mod|dockerfile|docker-compose|vite\.config|next\.config)/i.test(
        e.path
      )
    )
    .map((e) => e.path)
    .slice(0, 20);

  const openItems = issuesRes.data || [];
  const issues: RepoIssueOrPrInfo[] = [];
  const pullRequests: RepoIssueOrPrInfo[] = [];
  for (const item of openItems) {
    const formatted: RepoIssueOrPrInfo = {
      number: item.number,
      title: item.title.slice(0, 180),
      state: item.state,
      isPullRequest: Boolean(item.pull_request),
      updatedAt: item.updated_at,
      url: item.html_url,
    };
    if (formatted.isPullRequest) pullRequests.push(formatted);
    else issues.push(formatted);
  }

  const releases: RepoReleaseInfo[] = (releasesRes.data || []).map((r) => ({
    tag: r.tag_name,
    name: r.name || r.tag_name,
    publishedAt: r.published_at,
    prerelease: r.prerelease,
    url: r.html_url,
    notesExcerpt: (r.body || '').slice(0, 500),
  }));

  const summaryLines = [
    `Repositorio GitHub: ${meta.full_name} (${meta.html_url})`,
    `Rama: ${branch} · Estrellas: ${meta.stargazers_count ?? 0} · Licencia: ${
      meta.license?.spdx_id || 'no especificada'
    } · Archivado: ${meta.archived ? 'sí' : 'no'}`,
    meta.description ? `Descripción: ${meta.description}` : '',
    releases[0]
      ? `Último release: ${releases[0].tag} (${releases[0].publishedAt || 'sin fecha'})`
      : tagsRes.data?.[0]
        ? `Último tag: ${tagsRes.data[0].name}`
        : '',
    readmeRes.ok ? `README:\n${readmeRes.content.slice(0, 2600)}` : '',
    changelogRes.ok ? `CHANGELOG:\n${changelogRes.content.slice(0, 1400)}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  return {
    platform: 'github',
    fullName: meta.full_name,
    url: meta.html_url,
    defaultBranch: branch,
    description: meta.description || undefined,
    stars: meta.stargazers_count,
    forks: meta.forks_count,
    openIssuesCount: meta.open_issues_count,
    language: meta.language || undefined,
    license: meta.license?.spdx_id || meta.license?.name || undefined,
    topics: meta.topics || [],
    archived: meta.archived,
    updatedAt: meta.updated_at,
    pushedAt: meta.pushed_at,
    readmeExcerpt: readmeRes.ok ? readmeRes.content : undefined,
    changelogExcerpt: changelogRes.ok ? changelogRes.content : undefined,
    configFilesFound,
    treeEntries,
    releases,
    tags: (tagsRes.data || []).map((t) => t.name),
    commits: (commitsRes.data || []).map((c) => ({
      sha: c.sha.slice(0, 8),
      message: (c.commit?.message || '').split('\n')[0].slice(0, 160),
      author: c.commit?.author?.name,
      date: c.commit?.author?.date,
      url: c.html_url,
    })),
    issues,
    pullRequests,
    dependencies,
    devDependencies,
    vulnerabilities,
    fetchedAt,
    untrustedPromptBlock: wrapUntrustedExternalContent({
      sourceLabel: `GitHub:${meta.full_name}`,
      urlOrPath: meta.html_url,
      content: summaryLines,
      fetchedAt,
      publishedAt: releases[0]?.publishedAt || meta.pushed_at,
    }),
  };
}

export async function inspectGitLabProject(
  projectPath: string,
  options?: { host?: string; auth?: RepoAuthContext; signal?: AbortSignal }
): Promise<RepoInspectionReport | null> {
  const host = (options?.host || 'gitlab.com').replace(/[^a-z0-9.-]/gi, '');
  const encodedId = encodeURIComponent(projectPath);
  const baseUrl = `https://${host}/api/v4/projects/${encodedId}`;
  const fetchedAt = new Date().toISOString();

  const metaRes = await fetchJsonSafe<{
    path_with_namespace: string;
    web_url: string;
    default_branch?: string;
    description?: string;
    star_count?: number;
    forks_count?: number;
    open_issues_count?: number;
    topics?: string[];
    archived?: boolean;
    last_activity_at?: string;
  }>(baseUrl, { authToken: options?.auth?.token, signal: options?.signal });

  if (!metaRes.ok || !metaRes.data) return null;
  const meta = metaRes.data;
  const branch = meta.default_branch || 'main';

  const [releasesRes, commitsRes, issuesRes, treeRes, readmeRes] = await Promise.all([
    fetchJsonSafe<
      Array<{ tag_name: string; name?: string; released_at?: string; description?: string }>
    >(`${baseUrl}/releases?per_page=5`, {
      authToken: options?.auth?.token,
      signal: options?.signal,
    }),
    fetchJsonSafe<
      Array<{ short_id: string; title: string; author_name?: string; created_at?: string; web_url?: string }>
    >(`${baseUrl}/repository/commits?per_page=8`, {
      authToken: options?.auth?.token,
      signal: options?.signal,
    }),
    fetchJsonSafe<
      Array<{ iid: number; title: string; state: string; updated_at?: string; web_url?: string }>
    >(`${baseUrl}/issues?state=opened&per_page=8`, {
      authToken: options?.auth?.token,
      signal: options?.signal,
    }),
    fetchJsonSafe<Array<{ path: string; type: 'blob' | 'tree' }>>(
      `${baseUrl}/repository/tree?per_page=100&recursive=true`,
      { authToken: options?.auth?.token, signal: options?.signal }
    ),
    readGitLabFile(projectPath, 'README.md', {
      host,
      ref: branch,
      maxChars: 4_000,
      auth: options?.auth,
      signal: options?.signal,
    }),
  ]);

  const releases: RepoReleaseInfo[] = (releasesRes.data || []).map((r) => ({
    tag: r.tag_name,
    name: r.name || r.tag_name,
    publishedAt: r.released_at,
    notesExcerpt: (r.description || '').slice(0, 400),
  }));

  return {
    platform: 'gitlab',
    fullName: meta.path_with_namespace,
    url: meta.web_url,
    defaultBranch: branch,
    description: meta.description || undefined,
    stars: meta.star_count,
    forks: meta.forks_count,
    openIssuesCount: meta.open_issues_count,
    topics: meta.topics || [],
    archived: meta.archived,
    updatedAt: meta.last_activity_at,
    readmeExcerpt: readmeRes.ok ? readmeRes.content : undefined,
    treeEntries: (treeRes.data || []).slice(0, 120),
    releases,
    commits: (commitsRes.data || []).map((c) => ({
      sha: c.short_id,
      message: c.title.slice(0, 160),
      author: c.author_name,
      date: c.created_at,
      url: c.web_url,
    })),
    issues: (issuesRes.data || []).map((i) => ({
      number: i.iid,
      title: i.title.slice(0, 180),
      state: i.state,
      isPullRequest: false,
      updatedAt: i.updated_at,
      url: i.web_url,
    })),
    fetchedAt,
    untrustedPromptBlock: wrapUntrustedExternalContent({
      sourceLabel: `GitLab:${meta.path_with_namespace}`,
      urlOrPath: meta.web_url,
      content: `GitLab ${meta.path_with_namespace}: ${meta.description || ''}\n${
        readmeRes.ok ? readmeRes.content.slice(0, 2200) : ''
      }`,
      fetchedAt,
      publishedAt: releases[0]?.publishedAt || meta.last_activity_at,
    }),
  };
}

export async function evaluateOpenSourceLibrary(
  target: string,
  options?: {
    workspace?: WorkspaceManager;
    projectPath?: string;
    auth?: RepoAuthContext;
    signal?: AbortSignal;
  }
): Promise<OpenSourceEvaluationReport> {
  const cleanTarget = String(target || '').trim();
  const parsedRepo = parseRepoReference(cleanTarget);
  const fetchedAt = new Date().toISOString();

  let platform: RepoPlatform = parsedRepo ? parsedRepo.platform : 'npm';
  let latestVersion: string | undefined;
  let license: string | undefined;
  let updatedAt: string | undefined;
  let archived = false;
  let vulnerabilities: RepoVulnerabilityInfo[] = [];
  let description = '';

  if (parsedRepo?.platform === 'github') {
    const repo = await inspectGitHubRepo(parsedRepo.fullName, options);
    if (repo) {
      latestVersion = repo.releases?.[0]?.tag || repo.tags?.[0];
      license = repo.license;
      updatedAt = repo.pushedAt || repo.updatedAt;
      archived = Boolean(repo.archived);
      vulnerabilities = repo.vulnerabilities || [];
      description = repo.description || '';
    }
  } else if (parsedRepo?.platform === 'gitlab') {
    const repo = await inspectGitLabProject(parsedRepo.fullName, options);
    if (repo) {
      latestVersion = repo.releases?.[0]?.tag;
      updatedAt = repo.updatedAt;
      archived = Boolean(repo.archived);
      description = repo.description || '';
    }
  } else {
    const npm = await inspectNpmPackage(cleanTarget, { signal: options?.signal });
    if (npm) {
      platform = 'npm';
      latestVersion = npm.latestVersion;
      license = npm.license;
      updatedAt = npm.publishedAt;
      vulnerabilities = npm.vulnerabilities || [];
      description = npm.description || '';
    } else {
      const pypi = await inspectPyPiPackage(cleanTarget, { signal: options?.signal });
      if (pypi) {
        platform = 'pypi';
        latestVersion = pypi.latestVersion;
        license = pypi.license;
        updatedAt = pypi.publishedAt;
        vulnerabilities = pypi.vulnerabilities || [];
        description = pypi.description || '';
      }
    }
  }

  let maintenanceStatus: OpenSourceEvaluationReport['maintenanceStatus'] = 'unknown';
  if (archived) {
    maintenanceStatus = 'archived';
  } else if (updatedAt) {
    const ageDays = Math.floor((Date.now() - Date.parse(updatedAt)) / 86_400_000);
    maintenanceStatus = ageDays <= 180 ? 'active' : ageDays <= 540 ? 'moderate' : 'stale';
  }

  const securityStatus: OpenSourceEvaluationReport['securityStatus'] =
    vulnerabilities.length > 0 ? 'vulnerabilities_found' : latestVersion ? 'clean' : 'unchecked';

  let projectCompatibility: OpenSourceEvaluationReport['projectCompatibility'];
  const activePath = options?.projectPath || options?.workspace?.getActivePath();
  if (options?.workspace && activePath) {
    try {
      const pkgText = options.workspace.readFile('package.json', activePath);
      const pkg = JSON.parse(pkgText) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const installed =
        pkg.dependencies?.[cleanTarget] || pkg.devDependencies?.[cleanTarget];
      const notes: string[] = [];
      if (installed) {
        notes.push(`Ya presente en package.json (${installed}) vs última versión ${latestVersion || 'N/D'}.`);
      } else {
        notes.push('No instalado actualmente en package.json del proyecto activo.');
      }
      if (license && /gpl|agpl/i.test(license) && !/lgpl/i.test(license)) {
        notes.push(`Atención: licencia copyleft detectada (${license}).`);
      } else if (license) {
        notes.push(`Licencia compatible estándar (${license}).`);
      }
      projectCompatibility = {
        hasActivePackageJson: true,
        alreadyInstalledVersion: installed,
        notes,
      };
    } catch {
      projectCompatibility = {
        hasActivePackageJson: false,
        notes: ['No se encontró package.json legible en el proyecto activo.'],
      };
    }
  }

  const summaryMarkdown = [
    `### Evaluación Open Source: \`${cleanTarget}\``,
    `- **Plataforma**: ${platform} · **Última versión**: ${latestVersion || 'No determinada'} · **Licencia**: ${
      license || 'No especificada'
    }`,
    `- **Mantenimiento**: ${maintenanceStatus}${updatedAt ? ` (actividad: ${updatedAt.slice(0, 10)})` : ''}`,
    `- **Seguridad (OSV)**: ${
      vulnerabilities.length > 0
        ? `${vulnerabilities.length} vulnerabilidad(es) conocida(s): ${vulnerabilities
            .map((v) => v.id)
            .join(', ')}`
        : securityStatus === 'clean'
          ? 'Sin vulnerabilidades conocidas en OSV para la versión inspeccionada.'
          : 'No verificado.'
    }`,
    description ? `- **Resumen**: ${description}` : '',
    projectCompatibility?.notes.length
      ? `- **Compatibilidad con proyecto activo**: ${projectCompatibility.notes.join(' ')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  return {
    target: cleanTarget,
    platform,
    latestVersion,
    license,
    maintenanceStatus,
    securityStatus,
    vulnerabilities,
    projectCompatibility,
    summaryMarkdown,
    fetchedAt,
  };
}
