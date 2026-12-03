/**
 * Read-only GitHub `super-docs` Markdown Indexer & Content Fetcher for CC Dispatch.
 *
 * Capabilities:
 *  1. listFleetWorkerDocs(env)           — Lists all `.md` files across:
 *       - 2-tier Projects: `projects/<project>/crews/<slug>/**` + parent `projects/<project>/*.md`
 *       - Standalone Crews: `crews/<slug>/**` (and legacy `workers/<slug>/**`)
 *     in a SINGLE GitHub Git Tree API call (cached 2m).
 *  2. getWorkerDocContent(env, slug, relPath) — Fetches raw markdown content for a single
 *     `.md` file strictly scoped to that crew (or its parent project `@project/<file>.md`)
 *     (cached 60s) for read-only hover preview.
 *
 * Uses a minimal read-only Fine-Grained GitHub PAT (`SUPER_DOCS_RO_TOKEN`,
 * scoped ONLY to `super-docs` with `Contents: Read-only`). Never writes to GitHub.
 */

const GITHUB_API_BASE = 'https://api.github.com';
const TREE_CACHE_TTL_MS = 2 * 60 * 1000;
const CONTENT_CACHE_TTL_MS = 60 * 1000;
const MAX_PREVIEW_BYTES = 128 * 1024;
const VALID_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PRIORITY_DOCS = new Map([
  ['handoff.md', 0],
  ['charter.md', 1],
  ['@project/northstar.md', 2],
  ['northstar.md', 2],
  ['@project/manifesto.md', 3],
  ['@project/geometry.md', 4],
  ['playbook_local.md', 5],
  ['brief.md', 6],
]);

let treeCache = { key: '', fetchedAtMs: 0, data: null };
const contentCache = new Map();

export function resetDocsCache() {
  treeCache = { key: '', fetchedAtMs: 0, data: null };
  contentCache.clear();
}

export function cleanDocsRepo(raw) {
  return String(raw || '')
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
}

function cleanToken(raw) {
  return String(raw || '').trim().replace(/^Bearer\s+/i, '');
}

function resolveDocsRepoCandidates(env = {}) {
  const primary = cleanDocsRepo(env.SUPER_DOCS_REPO);
  if (!primary || !primary.includes('/')) return [];
  return [primary];
}

function resolveDocsToken(env = {}) {
  return cleanToken(env.SUPER_DOCS_RO_TOKEN);
}

function encodePathSegments(relPath) {
  return String(relPath || '')
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

export function validateDocRelPath(raw) {
  const cleaned = String(raw || '').trim().replace(/^\/+/, '');
  if (!cleaned || cleaned.length > 240) return '';
  if (cleaned.includes('..') || cleaned.includes('\\') || cleaned.includes('//')) return '';
  if (cleaned.startsWith('@project/')) {
    return /^@project\/[A-Za-z0-9._-]+\.md$/i.test(cleaned) ? cleaned : '';
  }
  if (!/^[A-Za-z0-9._/-]+\.md$/i.test(cleaned)) return '';
  return cleaned;
}

function docSortKey(relPath) {
  const lower = relPath.toLowerCase();
  if (PRIORITY_DOCS.has(lower)) {
    return `0_${PRIORITY_DOCS.get(lower)}_${lower}`;
  }
  const isNested = lower.includes('/');
  return `${isNested ? '2' : '1'}_${lower}`;
}

function formatDocEntry(repo, slug, relPath, rootDir = 'crews', { project = '', scope = 'crew', fullPathOverride = '' } = {}) {
  const fullPath = fullPathOverride || `${rootDir}/${slug}/${relPath}`;
  const encodedFull = encodePathSegments(fullPath);
  const label = scope === 'project'
    ? `${project}/${relPath.replace(/^@project\//, '').replace(/\.md$/i, '')}`
    : relPath.replace(/\.md$/i, '');
  const entry = {
    relPath,
    path: fullPath,
    rootDir,
    scope,
    label,
    htmlUrl: `https://github.com/${repo}/blob/main/${encodedFull}`,
    editUrl: `https://github.com/${repo}/edit/main/${encodedFull}`,
  };
  if (project) entry.project = project;
  return entry;
}

function githubHeaders(token, accept = 'application/vnd.github+json') {
  const headers = {
    Accept: accept,
    'User-Agent': 'cc-dispatch-worker',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

export async function listFleetWorkerDocs(env = {}, { forceFresh = false, nowMs = Date.now() } = {}) {
  const candidates = resolveDocsRepoCandidates(env);
  if (candidates.length === 0) {
    return { enabled: false, needsToken: false, repo: '', bySlug: {}, projects: {}, error: '' };
  }

  const primaryRepo = candidates[0];
  const token = resolveDocsToken(env);
  const cacheKey = `${primaryRepo}:${token ? 'auth' : 'anon'}`;
  if (!forceFresh && treeCache.data && treeCache.key === cacheKey && (nowMs - treeCache.fetchedAtMs) < TREE_CACHE_TTL_MS) {
    return treeCache.data;
  }

  let activeRepo = primaryRepo;
  let res = null;
  for (let i = 0; i < candidates.length; i += 1) {
    activeRepo = candidates[i];
    const url = `${GITHUB_API_BASE}/repos/${activeRepo}/git/trees/main?recursive=1`;
    res = await fetch(url, {
      headers: githubHeaders(token),
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) break;
    if (res.status !== 404) break;
  }

  if (!res || res.status === 401 || res.status === 403 || res.status === 404) {
    const needsToken = !token;
    const summary = {
      enabled: false,
      needsToken,
      repo: primaryRepo,
      bySlug: {},
      projects: {},
      error: needsToken
        ? 'Private super-docs repo requires SUPER_DOCS_RO_TOKEN (read-only GitHub PAT) to list & preview all .md files.'
        : `GitHub API returned HTTP ${res ? res.status : 'error'} for ${primaryRepo}.`,
    };
    if (needsToken) {
      treeCache = { key: cacheKey, fetchedAtMs: nowMs, data: summary };
    }
    return summary;
  }

  if (!res.ok) {
    throw new Error(`GitHub tree API returned HTTP ${res.status} for ${activeRepo}`);
  }

  const data = await res.json();
  const tree = Array.isArray(data?.tree) ? data.tree : [];
  const bySlugMap = {};
  const slugProject = {};
  const projectTopDocs = {};
  const projectCrews = {};

  for (const item of tree) {
    if (!item || item.type !== 'blob' || typeof item.path !== 'string') continue;

    // 1. Project-level constitutional/geometry docs: projects/<project>/<file>.md
    const projTopMatch = item.path.match(/^projects\/([a-z0-9][a-z0-9-]{0,62})\/([^/]+\.md)$/i);
    if (projTopMatch) {
      const project = projTopMatch[1].toLowerCase();
      const fileName = projTopMatch[2];
      const virtualRel = validateDocRelPath(`@project/${fileName}`);
      if (!virtualRel) continue;
      if (!projectTopDocs[project]) projectTopDocs[project] = new Map();
      projectTopDocs[project].set(virtualRel, {
        fileName,
        virtualRel,
        fullPath: `projects/${project}/${fileName}`,
      });
      continue;
    }

    // 2. 2-tier nested crew docs: projects/<project>/crews/<slug>/<relPath>
    const nestedCrewMatch = item.path.match(/^projects\/([a-z0-9][a-z0-9-]{0,62})\/crews\/([a-z0-9][a-z0-9-]{0,62})\/(.+\.md)$/i);
    if (nestedCrewMatch) {
      const project = nestedCrewMatch[1].toLowerCase();
      const slug = nestedCrewMatch[2].toLowerCase();
      const relPath = validateDocRelPath(nestedCrewMatch[3]);
      if (!relPath) continue;
      if (!bySlugMap[slug]) bySlugMap[slug] = new Map();
      slugProject[slug] = project;
      if (!projectCrews[project]) projectCrews[project] = new Set();
      projectCrews[project].add(slug);
      bySlugMap[slug].set(
        relPath,
        formatDocEntry(activeRepo, slug, relPath, `projects/${project}/crews`, { project, scope: 'crew' })
      );
      continue;
    }

    // 3. Standalone flat crews/<slug>/... or legacy workers/<slug>/...
    const flatMatch = item.path.match(/^(crews|workers)\/([a-z0-9][a-z0-9-]{0,62})\/(.+\.md)$/i);
    if (!flatMatch) continue;
    const rootDir = flatMatch[1].toLowerCase();
    const slug = flatMatch[2].toLowerCase();
    const relPath = validateDocRelPath(flatMatch[3]);
    if (!relPath) continue;
    if (!bySlugMap[slug]) bySlugMap[slug] = new Map();
    const existing = bySlugMap[slug].get(relPath);
    // Prefer projects/<p>/crews/ > crews/ > legacy workers/
    const rank = (e) => (!e ? 0 : e.project ? 3 : e.rootDir === 'crews' ? 2 : 1);
    const nextRank = rootDir === 'crews' ? 2 : 1;
    if (nextRank > rank(existing)) {
      bySlugMap[slug].set(relPath, formatDocEntry(activeRepo, slug, relPath, rootDir, { scope: 'crew' }));
    }
  }

  // Attach parent project's northstar/manifesto/geometry docs to each nested crew's chip list
  for (const [slug, project] of Object.entries(slugProject)) {
    const topMap = projectTopDocs[project];
    if (!topMap) continue;
    for (const info of topMap.values()) {
      bySlugMap[slug].set(
        info.virtualRel,
        formatDocEntry(activeRepo, slug, info.virtualRel, `projects/${project}`, {
          project,
          scope: 'project',
          fullPathOverride: info.fullPath,
        })
      );
    }
  }

  const bySlug = {};
  for (const slug of Object.keys(bySlugMap)) {
    bySlug[slug] = Array.from(bySlugMap[slug].values())
      .sort((a, b) => docSortKey(a.relPath).localeCompare(docSortKey(b.relPath)))
      .slice(0, 40);
  }

  const projects = {};
  for (const project of new Set([...Object.keys(projectTopDocs), ...Object.keys(projectCrews)])) {
    projects[project] = {
      crews: Array.from(projectCrews[project] || []).sort(),
      docs: Array.from((projectTopDocs[project] || new Map()).values()).map((d) => ({
        relPath: d.fileName,
        path: d.fullPath,
        htmlUrl: `https://github.com/${activeRepo}/blob/main/${encodePathSegments(d.fullPath)}`,
      })),
    };
  }

  const summary = {
    enabled: true,
    needsToken: false,
    repo: activeRepo,
    fetchedAt: new Date(nowMs).toISOString(),
    bySlug,
    projects,
    error: '',
  };
  treeCache = { key: cacheKey, fetchedAtMs: nowMs, data: summary };
  return summary;
}

export async function getWorkerDocContent(env = {}, slug = '', rawRelPath = '', { forceFresh = false, nowMs = Date.now() } = {}) {
  const cleanSlug = String(slug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(cleanSlug)) {
    throw new Error('Invalid crew slug.');
  }
  const relPath = validateDocRelPath(rawRelPath);
  if (!relPath) {
    throw new Error('Invalid markdown document path.');
  }
  const candidates = resolveDocsRepoCandidates(env);
  if (candidates.length === 0) {
    throw new Error('SUPER_DOCS_REPO is not configured.');
  }

  const primaryRepo = candidates[0];
  const token = resolveDocsToken(env);
  const cacheKey = `${primaryRepo}:${cleanSlug}:${relPath}`;
  const cached = contentCache.get(cacheKey);
  if (!forceFresh && cached && (nowMs - cached.fetchedAtMs) < CONTENT_CACHE_TTL_MS) {
    return cached.data;
  }

  // First try resolving exact path via indexed tree (handles nested projects/<project>/crews/<slug> and @project/*)
  let indexedEntry = null;
  try {
    const index = await listFleetWorkerDocs(env, { forceFresh: false, nowMs });
    if (index?.enabled && Array.isArray(index.bySlug?.[cleanSlug])) {
      indexedEntry = index.bySlug[cleanSlug].find((d) => d.relPath === relPath) || null;
    }
  } catch {
    indexedEntry = null;
  }

  const attempts = [];
  if (indexedEntry) {
    attempts.push({
      repo: primaryRepo,
      rootDir: indexedEntry.rootDir,
      fullPath: indexedEntry.path,
      entry: indexedEntry,
    });
  } else if (!relPath.startsWith('@project/')) {
    for (const repo of candidates) {
      attempts.push({ repo, rootDir: 'crews', fullPath: `crews/${cleanSlug}/${relPath}`, entry: null });
      attempts.push({ repo, rootDir: 'workers', fullPath: `workers/${cleanSlug}/${relPath}`, entry: null });
    }
  }

  let matched = null;
  let lastStatus = 404;
  for (const attempt of attempts) {
    const encodedFull = encodePathSegments(attempt.fullPath);
    const url = `${GITHUB_API_BASE}/repos/${attempt.repo}/contents/${encodedFull}?ref=main`;
    const res = await fetch(url, {
      headers: githubHeaders(token, 'application/vnd.github.raw+json'),
      signal: AbortSignal.timeout(8000),
    });
    lastStatus = res.status;
    if (res.ok) {
      matched = { ...attempt, res };
      break;
    }
    if (res.status !== 404) {
      const err = new Error(`GitHub contents API returned HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
  }

  if (!matched) {
    const err = new Error(token ? `Document not found: ${cleanSlug}/${relPath}` : 'SUPER_DOCS_RO_TOKEN is required to preview private super-docs files.');
    err.status = token ? lastStatus : 401;
    throw err;
  }

  let content = await matched.res.text();
  let truncated = false;
  if (content.length > MAX_PREVIEW_BYTES) {
    content = content.slice(0, MAX_PREVIEW_BYTES) + '\n\n...(truncated for preview — open on GitHub to view full file)';
    truncated = true;
  }

  const entry = matched.entry || formatDocEntry(matched.repo, cleanSlug, relPath, matched.rootDir);
  const result = {
    ok: true,
    slug: cleanSlug,
    ...entry,
    content,
    truncated,
  };

  if (contentCache.size > 100) {
    const firstKey = contentCache.keys().next().value;
    if (firstKey) contentCache.delete(firstKey);
  }
  contentCache.set(cacheKey, { fetchedAtMs: nowMs, data: result });
  return result;
}
