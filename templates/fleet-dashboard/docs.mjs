/**
 * Read-only GitHub `super-docs` (with `chauf-docs` fallback) Markdown Indexer & Content Fetcher for CC Dispatch.
 *
 * Capabilities:
 *  1. listFleetWorkerDocs(env)           — Lists all `.md` files under `crews/<slug>/` (or legacy `workers/<slug>/`)
 *     across the entire roster in a SINGLE GitHub Git Tree API call (cached 2m).
 *  2. getWorkerDocContent(env, slug, relPath) — Fetches raw markdown content for a single
 *     `.md` file strictly scoped to `crews/<slug>/**` or `workers/<slug>/**` (cached 60s) for read-only hover preview.
 *
 * Uses a minimal read-only Fine-Grained GitHub PAT (`SUPER_DOCS_RO_TOKEN` / `CHAUF_DOCS_RO_TOKEN`,
 * scoped ONLY to `super-docs` with `Contents: Read-only`). Never writes to GitHub.
 */

const GITHUB_API_BASE = 'https://api.github.com';
const TREE_CACHE_TTL_MS = 2 * 60 * 1000;
const CONTENT_CACHE_TTL_MS = 60 * 1000;
const MAX_PREVIEW_BYTES = 128 * 1024;
const VALID_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PRIORITY_DOCS = new Map([
  ['handoff.md', 0],
  ['northstar.md', 1],
  ['playbook_local.md', 2],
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
  const primary = cleanDocsRepo(env.SUPER_DOCS_REPO || env.CHAUF_DOCS_REPO || env.ORCA_DOCS_REPO);
  if (!primary || !primary.includes('/')) return [];
  const candidates = [primary];
  if (/\/super-docs$/i.test(primary)) {
    candidates.push(primary.replace(/\/super-docs$/i, '/chauf-docs'));
  }
  return candidates;
}

function resolveDocsToken(env = {}) {
  return cleanToken(env.SUPER_DOCS_RO_TOKEN || env.CHAUF_DOCS_RO_TOKEN);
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

function formatDocEntry(repo, slug, relPath, rootDir = 'crews') {
  const fullPath = `${rootDir}/${slug}/${relPath}`;
  const encodedFull = encodePathSegments(fullPath);
  const label = relPath.replace(/\.md$/i, '');
  return {
    relPath,
    path: fullPath,
    rootDir,
    label,
    htmlUrl: `https://github.com/${repo}/blob/main/${encodedFull}`,
    editUrl: `https://github.com/${repo}/edit/main/${encodedFull}`,
  };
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
    return { enabled: false, needsToken: false, repo: '', bySlug: {}, error: '' };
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
    // Only fall back to legacy repo name on 404
    if (res.status !== 404) break;
  }

  if (!res || res.status === 401 || res.status === 403 || res.status === 404) {
    const needsToken = !token;
    const summary = {
      enabled: false,
      needsToken,
      repo: primaryRepo,
      bySlug: {},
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

  for (const item of tree) {
    if (!item || item.type !== 'blob' || typeof item.path !== 'string') continue;
    const m = item.path.match(/^(crews|workers)\/([a-z0-9][a-z0-9-]{0,62})\/(.+\.md)$/i);
    if (!m) continue;
    const rootDir = m[1].toLowerCase();
    const slug = m[2];
    const relPath = validateDocRelPath(m[3]);
    if (!relPath) continue;
    if (!bySlugMap[slug]) bySlugMap[slug] = new Map();
    const existing = bySlugMap[slug].get(relPath);
    // Prefer crews/ over legacy workers/ if both exist
    if (!existing || (existing.rootDir !== 'crews' && rootDir === 'crews')) {
      bySlugMap[slug].set(relPath, formatDocEntry(activeRepo, slug, relPath, rootDir));
    }
  }

  const bySlug = {};
  for (const slug of Object.keys(bySlugMap)) {
    bySlug[slug] = Array.from(bySlugMap[slug].values())
      .sort((a, b) => docSortKey(a.relPath).localeCompare(docSortKey(b.relPath)))
      .slice(0, 40);
  }

  const summary = {
    enabled: true,
    needsToken: false,
    repo: activeRepo,
    fetchedAt: new Date(nowMs).toISOString(),
    bySlug,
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

  const attempts = [];
  for (const repo of candidates) {
    attempts.push({ repo, rootDir: 'crews' });
    attempts.push({ repo, rootDir: 'workers' });
  }

  let matched = null;
  let lastStatus = 404;
  for (const attempt of attempts) {
    const fullPath = `${attempt.rootDir}/${cleanSlug}/${relPath}`;
    const encodedFull = encodePathSegments(fullPath);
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
    const err = new Error(token ? `Document not found: crews/${cleanSlug}/${relPath}` : 'SUPER_DOCS_RO_TOKEN is required to preview private super-docs files.');
    err.status = token ? lastStatus : 401;
    throw err;
  }

  let content = await matched.res.text();
  let truncated = false;
  if (content.length > MAX_PREVIEW_BYTES) {
    content = content.slice(0, MAX_PREVIEW_BYTES) + '\n\n...(truncated for preview — open on GitHub to view full file)';
    truncated = true;
  }

  const entry = formatDocEntry(matched.repo, cleanSlug, relPath, matched.rootDir);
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
