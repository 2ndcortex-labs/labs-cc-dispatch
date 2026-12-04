/**
 * Dedicated Private Operator Review & Live App Preview Server (127.0.0.1:8081)
 * Exposed solely through Cloudflare Tunnel at https://<slug>-preview.<domain>
 * behind wildcard Cloudflare Zero Trust Access (zero Railway public ports).
 *
 * Capabilities:
 *  - Serves saved operator-review files from /workspace/preview/ at /__files/<path>
 *    (and at / when no live dev server is running) with a clean dark gallery index.
 *  - Auto-detects an active loopback dev server on ports 3000/5173/4321/8000/4000/8088
 *    (or explicit PREVIEW_APP_PORT) and transparently proxies HTTP + WebSocket HMR at /.
 *  - Strict containment via realpathSync prevents path traversal or symlink escape.
 */

import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

const RESERVED_INTERNAL_PORTS = new Set([8080, 8081, 8001, 8002, 7681]);
const CANDIDATE_DEV_PORTS = [3000, 5173, 4321, 8000, 4000, 8088];
const DEV_PORT_CACHE_MS = 3000;
const MAX_PREVIEW_FILES = 30;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

let livePortCache = { checkedAtMs: 0, port: null };

export function resetPreviewPortCache() {
  livePortCache = { checkedAtMs: 0, port: null };
}

export function getPreviewDir() {
  const workspaceDir = process.env.WORKSPACE_DIR || '/workspace';
  return process.env.PREVIEW_DIR || path.join(workspaceDir, 'preview');
}

export function getRoadworkDir() {
  const workspaceDir = process.env.WORKSPACE_DIR || '/workspace';
  return process.env.ROADWORK_DIR || path.join(workspaceDir, 'corhub', 'nexus', 'roadwork');
}

function escapeHtml(raw = '') {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function encodeRelPath(relPath) {
  return String(relPath || '')
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function probeLoopbackPort(port, timeoutMs = 120) {
  return new Promise((resolve) => {
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || RESERVED_INTERNAL_PORTS.has(port)) {
      resolve(false);
      return;
    }
    const sock = net.createConnection({ host: '127.0.0.1', port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

export async function detectLiveDevPort({ forceFresh = false, nowMs = Date.now() } = {}) {
  if (!forceFresh && (nowMs - livePortCache.checkedAtMs) < DEV_PORT_CACHE_MS) {
    return livePortCache.port;
  }

  const ports = [];
  const explicit = Number.parseInt(String(process.env.PREVIEW_APP_PORT || ''), 10);
  if (Number.isInteger(explicit) && explicit >= 1024 && !RESERVED_INTERNAL_PORTS.has(explicit)) {
    ports.push(explicit);
  }
  for (const p of CANDIDATE_DEV_PORTS) {
    if (!ports.includes(p)) ports.push(p);
  }

  const results = await Promise.all(ports.map(async (p) => ({ port: p, open: await probeLoopbackPort(p) })));
  const found = results.find((r) => r.open);
  const livePort = found ? found.port : null;
  livePortCache = { checkedAtMs: nowMs, port: livePort };
  return livePort;
}

function fileIconFor(ext, isDir) {
  if (isDir) return '📁';
  switch (ext) {
    case '.html':
    case '.htm': return '🌐';
    case '.pdf': return '📕';
    case '.md': return '📝';
    case '.svg':
    case '.png':
    case '.jpg':
    case '.jpeg':
    case '.gif':
    case '.webp': return '🖼️';
    case '.json':
    case '.csv': return '📊';
    default: return '📄';
  }
}

export function listPreviewFiles(previewDir = getPreviewDir()) {
  const items = [];
  try {
    if (!fs.existsSync(previewDir)) return [];
    const rootReal = fs.realpathSync(previewDir);
    const entries = fs.readdirSync(rootReal, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.name || ent.name.startsWith('.')) continue;
      const fullPath = path.join(rootReal, ent.name);
      let stat;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (stat.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        items.push({
          name: ent.name,
          relPath: ent.name,
          isDir: false,
          ext,
          size: stat.size,
          updatedAt: stat.mtime.toISOString(),
          mtimeMs: stat.mtimeMs,
          urlPath: `/__files/${encodeRelPath(ent.name)}`,
        });
      } else if (stat.isDirectory()) {
        const indexHtml = path.join(fullPath, 'index.html');
        if (fs.existsSync(indexHtml)) {
          const idxStat = fs.statSync(indexHtml);
          items.push({
            name: `${ent.name}/`,
            relPath: `${ent.name}/`,
            isDir: true,
            ext: '.html',
            size: idxStat.size,
            updatedAt: idxStat.mtime.toISOString(),
            mtimeMs: idxStat.mtimeMs,
            urlPath: `/__files/${encodeRelPath(ent.name)}/`,
          });
        } else {
          // Include direct files 1 level deep in subfolders
          let subEntries = [];
          try {
            subEntries = fs.readdirSync(fullPath, { withFileTypes: true });
          } catch {
            subEntries = [];
          }
          for (const sub of subEntries) {
            if (!sub.name || sub.name.startsWith('.')) continue;
            const subFull = path.join(fullPath, sub.name);
            let subStat;
            try {
              subStat = fs.statSync(subFull);
            } catch {
              continue;
            }
            if (!subStat.isFile()) continue;
            const rel = `${ent.name}/${sub.name}`;
            items.push({
              name: rel,
              relPath: rel,
              isDir: false,
              ext: path.extname(sub.name).toLowerCase(),
              size: subStat.size,
              updatedAt: subStat.mtime.toISOString(),
              mtimeMs: subStat.mtimeMs,
              urlPath: `/__files/${encodeRelPath(rel)}`,
            });
          }
        }
      }
    }
  } catch {
    return [];
  }

  items.sort((a, b) => (b.mtimeMs - a.mtimeMs) || a.name.localeCompare(b.name));
  return items.slice(0, MAX_PREVIEW_FILES).map(({ mtimeMs, ...rest }) => rest);
}

export async function getPreviewSummary({ forceFresh = false } = {}) {
  const dir = getPreviewDir();
  const [files, livePort] = await Promise.all([
    Promise.resolve(listPreviewFiles(dir)),
    detectLiveDevPort({ forceFresh }),
  ]);
  return {
    dir,
    livePort,
    files,
  };
}

function resolveSafePreviewFile(previewDir, rawRelPath) {
  if (!fs.existsSync(previewDir)) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(String(rawRelPath || ''));
  } catch {
    return null;
  }
  const cleanRel = decoded.replace(/^\/+/, '');
  if (!cleanRel || cleanRel.includes('\0') || cleanRel.includes('\\')) return null;

  const rootReal = fs.realpathSync(previewDir);
  const candidate = path.resolve(rootReal, cleanRel);
  if (candidate !== rootReal && !candidate.startsWith(`${rootReal}${path.sep}`)) {
    return null;
  }
  if (!fs.existsSync(candidate)) return null;
  const realCandidate = fs.realpathSync(candidate);
  if (realCandidate !== rootReal && !realCandidate.startsWith(`${rootReal}${path.sep}`)) {
    return null;
  }
  const stat = fs.statSync(realCandidate);
  return { realPath: realCandidate, stat, rootReal };
}

function resolveSafeRoadworkMd(roadworkDir, rawRelPath) {
  const resolved = resolveSafePreviewFile(roadworkDir, rawRelPath);
  if (!resolved || resolved.stat.isDirectory()) return null;
  if (path.extname(resolved.realPath).toLowerCase() !== '.md') return null;
  return resolved;
}

export function listRoadworkDocs(roadworkDir = getRoadworkDir(), { includeArchive = false } = {}) {
  const items = [];
  try {
    if (!fs.existsSync(roadworkDir)) return [];
    const rootReal = fs.realpathSync(roadworkDir);
    const walk = (dir, baseRel, depth) => {
      if (depth > 5 || items.length >= 120) return;
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (!ent.name || ent.name.startsWith('.')) continue;
        if (!includeArchive && ent.isDirectory() && ent.name === 'archive') continue;
        const full = path.join(dir, ent.name);
        const rel = baseRel ? `${baseRel}/${ent.name}` : ent.name;
        let st;
        try {
          st = fs.statSync(full);
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          walk(full, rel, depth + 1);
        } else if (st.isFile() && ent.name.toLowerCase().endsWith('.md') && ent.name !== 'CLAUDE.md') {
          items.push({
            name: rel,
            relPath: rel,
            isDir: false,
            ext: '.md',
            size: st.size,
            updatedAt: st.mtime.toISOString(),
            mtimeMs: st.mtimeMs,
            urlPath: `/__roadwork/${encodeRelPath(rel)}`,
          });
        }
      }
    };
    walk(rootReal, '', 0);
  } catch {
    return [];
  }
  items.sort((a, b) => (b.mtimeMs - a.mtimeMs) || a.name.localeCompare(b.name));
  return items.slice(0, 80).map(({ mtimeMs, ...rest }) => rest);
}

function formatBytes(n) {
  const v = Number(n || 0);
  if (v >= 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1)} MB`;
  if (v >= 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${v} B`;
}

function renderGalleryHtml({ slug, files, livePort, previewDir, hasRoadwork = false, title = 'Operator Review Preview', subtitle = '', backHref = '', refreshHref = '/__files/' }) {
  const liveBanner = livePort
    ? `<div class="live-banner">
        <div><strong>🚀 Live Dev Server detected on port ${livePort}</strong><div class="sub">Interactive app is running at the root of this preview domain.</div></div>
        <a class="btn primary" href="/">Open Live App →</a>
      </div>`
    : '';

  const rows = files.length
    ? files.map((f) => (
        `<div class="item">
          <div class="item-main">
            <span class="ico">${fileIconFor(f.ext, f.isDir)}</span>
            <a class="item-link" href="${escapeHtml(f.urlPath)}">${escapeHtml(f.name)}</a>
          </div>
          <div class="item-meta">
            <span>${escapeHtml(formatBytes(f.size))}</span>
            <span>${escapeHtml(f.updatedAt.replace('T', ' ').slice(0, 19))} UTC</span>
            <a class="btn sm" href="${escapeHtml(f.urlPath)}">Open</a>
            ${f.isDir ? '' : `<a class="btn sm" href="${escapeHtml(f.urlPath)}?download=1">Download</a>`}
          </div>
        </div>`
      )).join('')
    : `<div class="empty">
        <p><strong>No files in <code>${escapeHtml(previewDir)}</code> yet.</strong></p>
        <p class="sub">Ask Claude to save a draft, HTML report, mockup, diagram, screenshot, or PDF into <code>${escapeHtml(previewDir)}</code> — or start a live dev server on port <code>3000</code>, <code>5173</code>, <code>4321</code>, or <code>8000</code>.</p>
      </div>`;

  const navBtns = [
    hasRoadwork && refreshHref === '/__files/' ? '<a class="btn" href="/__roadwork/">🛣️ Roadwork Docs</a>' : '',
    backHref ? `<a class="btn" href="${escapeHtml(backHref)}">← Previews</a>` : '',
    `<a class="btn" href="${escapeHtml(refreshHref)}">↻ Refresh</a>`,
  ].filter(Boolean).join(' ');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — ${escapeHtml(slug)}</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 28px 18px 48px; background: #0d1117; color: #e6edf3; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    .wrap { max-width: 860px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
    header { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; border-bottom: 1px solid #21262d; padding-bottom: 14px; }
    h1 { margin: 0; font-size: 20px; display: flex; align-items: center; gap: 10px; }
    .pill { font-size: 11.5px; padding: 3px 9px; border-radius: 999px; background: #21262d; border: 1px solid #30363d; color: #c9d1d9; }
    .sub { font-size: 12.5px; color: #8b949e; margin-top: 3px; }
    .live-banner { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; padding: 13px 16px; border-radius: 10px; background: #2386361f; border: 1px solid #2ea043; color: #7ee787; }
    .list { display: flex; flex-direction: column; gap: 8px; }
    .item { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; padding: 11px 14px; border-radius: 9px; background: #161b22; border: 1px solid #30363d; }
    .item:hover { border-color: #58a6ff; }
    .item-main { display: flex; align-items: center; gap: 9px; min-width: 0; }
    .ico { font-size: 16px; }
    .item-link { color: #79c0ff; text-decoration: none; font-weight: 600; font-size: 14px; word-break: break-word; }
    .item-link:hover { text-decoration: underline; }
    .item-meta { display: flex; align-items: center; gap: 10px; font-size: 12px; color: #8b949e; flex-wrap: wrap; }
    .btn { display: inline-flex; align-items: center; justify-content: center; padding: 6px 12px; border-radius: 7px; border: 1px solid #30363d; background: #21262d; color: #e6edf3; text-decoration: none; font-size: 12.5px; font-weight: 500; }
    .btn:hover { background: #30363d; border-color: #8b949e; }
    .btn.primary { background: #238636; border-color: #2ea043; color: #fff; font-weight: 600; }
    .btn.primary:hover { background: #2ea043; }
    .btn.sm { padding: 3px 9px; font-size: 11.5px; }
    .empty { padding: 36px 20px; text-align: center; background: #161b22; border: 1px dashed #30363d; border-radius: 10px; }
    code { background: #21262d; padding: 1px 5px; border-radius: 4px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: #79c0ff; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>🌐 ${escapeHtml(title)} <span class="pill">${escapeHtml(slug)}</span></h1>
        <div class="sub">${subtitle || `Private Cloudflare Tunnel review space · Files from <code>${escapeHtml(previewDir)}</code>`}</div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">${navBtns}</div>
    </header>
    ${liveBanner}
    <div class="list">${rows}</div>
  </div>
</body>
</html>`;
}

function inlineMdToSafeHtml(rawLine) {
  let s = escapeHtml(rawLine);
  // Inline code first (protect content from bold/italic transforms)
  const codeSpans = [];
  s = s.replace(/`([^`]+)`/g, (_m, code) => {
    const idx = codeSpans.length;
    codeSpans.push(`<code>${code}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });
  // Safe http/https links
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, '$1<em>$2</em>');
  s = s.replace(/\u0000CODE(\d+)\u0000/g, (_m, i) => codeSpans[Number(i)] || '');
  return s;
}

export function markdownToSafeHtml(rawMd) {
  const lines = String(rawMd || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let inCode = false;
  let codeLines = [];
  let listTag = '';
  let inTable = false;

  const closeList = () => {
    if (listTag) {
      out.push(`</${listTag}>`);
      listTag = '';
    }
  };
  const closeTable = () => {
    if (inTable) {
      out.push('</tbody></table>');
      inTable = false;
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^```/.test(line.trim())) {
      closeList();
      closeTable();
      if (!inCode) {
        inCode = true;
        codeLines = [];
      } else {
        out.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
        inCode = false;
        codeLines = [];
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) {
      closeList();
      closeTable();
      continue;
    }
    if (/^[-*_]{3,}$/.test(trimmed)) {
      closeList();
      closeTable();
      out.push('<hr />');
      continue;
    }
    const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      closeList();
      closeTable();
      const lvl = hMatch[1].length;
      out.push(`<h${lvl}>${inlineMdToSafeHtml(hMatch[2])}</h${lvl}>`);
      continue;
    }
    // Simple GFM table detection
    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      const nextTrimmed = (lines[i + 1] || '').trim();
      const cells = trimmed.slice(1, -1).split('|').map((c) => c.trim());
      if (!inTable && /^\|[\s:|-]+\|$/.test(nextTrimmed)) {
        closeList();
        out.push(`<table><thead><tr>${cells.map((c) => `<th>${inlineMdToSafeHtml(c)}</th>`).join('')}</tr></thead><tbody>`);
        inTable = true;
        i += 1; // skip separator row
        continue;
      }
      if (inTable) {
        out.push(`<tr>${cells.map((c) => `<td>${inlineMdToSafeHtml(c)}</td>`).join('')}</tr>`);
        continue;
      }
    } else {
      closeTable();
    }
    if (trimmed.startsWith('> ')) {
      closeList();
      out.push(`<blockquote>${inlineMdToSafeHtml(trimmed.slice(2))}</blockquote>`);
      continue;
    }
    const ulMatch = line.match(/^\s*[-*+]\s+(.*)$/);
    if (ulMatch) {
      if (listTag !== 'ul') {
        closeList();
        out.push('<ul>');
        listTag = 'ul';
      }
      let itemText = ulMatch[1];
      if (/^\[[xX]\]\s+/.test(itemText)) {
        itemText = `☑ ${itemText.replace(/^\[[xX]\]\s+/, '')}`;
      } else if (/^\[\s\]\s+/.test(itemText)) {
        itemText = `☐ ${itemText.replace(/^\[\s\]\s+/, '')}`;
      }
      out.push(`<li>${inlineMdToSafeHtml(itemText)}</li>`);
      continue;
    }
    const olMatch = line.match(/^\s*\d+\.\s+(.*)$/);
    if (olMatch) {
      if (listTag !== 'ol') {
        closeList();
        out.push('<ol>');
        listTag = 'ol';
      }
      out.push(`<li>${inlineMdToSafeHtml(olMatch[1])}</li>`);
      continue;
    }
    closeList();
    out.push(`<p>${inlineMdToSafeHtml(trimmed)}</p>`);
  }
  if (inCode) {
    out.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
  }
  closeList();
  closeTable();
  return out.join('\n');
}

function renderMarkdownDocHtml(relPath, rawMd, { backHref = '/__files/', backLabel = '← All Previews', badge = '' } = {}) {
  const rendered = markdownToSafeHtml(rawMd);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(relPath)}</title>
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; padding: 24px 18px 56px; background: #0d1117; color: #e6edf3; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    .wrap { max-width: 880px; margin: 0 auto; }
    .bar { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; padding-bottom: 12px; margin-bottom: 18px; border-bottom: 1px solid #21262d; }
    .pill { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: #1f6feb26; border: 1px solid #388bfd66; color: #79c0ff; margin-left: 8px; }
    .btn { padding: 5px 10px; border-radius: 6px; border: 1px solid #30363d; background: #21262d; color: #e6edf3; text-decoration: none; font-size: 12px; cursor: pointer; }
    .btn:hover { background: #30363d; }
    article.md { background: #161b22; border: 1px solid #30363d; border-radius: 10px; padding: 22px 26px; line-height: 1.6; font-size: 14.5px; }
    article.md h1, article.md h2, article.md h3, article.md h4 { color: #f0f6fc; margin: 1.25em 0 0.55em; line-height: 1.3; }
    article.md h1 { font-size: 1.55em; border-bottom: 1px solid #21262d; padding-bottom: 0.3em; margin-top: 0.2em; }
    article.md h2 { font-size: 1.25em; border-bottom: 1px solid #21262d; padding-bottom: 0.25em; }
    article.md p { margin: 0.65em 0; }
    article.md ul, article.md ol { margin: 0.6em 0; padding-left: 1.5em; }
    article.md li { margin: 0.25em 0; }
    article.md code { background: #21262d; padding: 2px 5px; border-radius: 4px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.88em; color: #79c0ff; }
    article.md pre { background: #0d1117; border: 1px solid #30363d; border-radius: 8px; padding: 13px 15px; overflow-x: auto; line-height: 1.5; }
    article.md pre code { background: none; padding: 0; color: #e6edf3; font-size: 12.5px; }
    article.md blockquote { margin: 0.8em 0; padding: 6px 14px; border-left: 3px solid #388bfd; color: #9ea7b3; background: #0d111766; border-radius: 0 6px 6px 0; }
    article.md table { width: 100%; border-collapse: collapse; margin: 1em 0; font-size: 13px; }
    article.md th, article.md td { border: 1px solid #30363d; padding: 7px 10px; text-align: left; }
    article.md th { background: #0d1117; color: #f0f6fc; }
    article.md hr { border: 0; border-top: 1px solid #30363d; margin: 1.4em 0; }
    article.md a { color: #58a6ff; text-decoration: none; }
    article.md a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="bar">
      <div><strong>📝 ${escapeHtml(relPath)}</strong>${badge ? `<span class="pill">${escapeHtml(badge)}</span>` : ''}</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <a class="btn" href="?raw=1">Raw .md</a>
        <a class="btn" href="?download=1">Download</a>
        <a class="btn" href="${escapeHtml(backHref)}">${escapeHtml(backLabel)}</a>
      </div>
    </div>
    <article class="md">${rendered}</article>
  </div>
</body>
</html>`;
}

function servePreviewFile(req, res, urlObj, previewDir, relPath) {
  const resolved = resolveSafePreviewFile(previewDir, relPath);
  if (!resolved) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end('Preview file not found');
  }

  let filePath = resolved.realPath;
  if (resolved.stat.isDirectory()) {
    if (!urlObj.pathname.endsWith('/')) {
      res.writeHead(302, { Location: `${urlObj.pathname}/${urlObj.search || ''}` });
      return res.end();
    }
    const idx = path.join(filePath, 'index.html');
    if (!fs.existsSync(idx)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('No index.html in directory');
    }
    filePath = fs.realpathSync(idx);
    if (!filePath.startsWith(`${resolved.rootReal}${path.sep}`)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Forbidden');
    }
  }

  const ext = path.extname(filePath).toLowerCase();
  const isDownload = urlObj.searchParams.get('download') === '1';
  const isRaw = urlObj.searchParams.get('raw') === '1';

  if (ext === '.md' && !isDownload && !isRaw) {
    const content = fs.readFileSync(filePath, 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    return res.end(renderMarkdownDocHtml(relPath, content));
  }

  const headers = {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (isDownload) {
    const baseName = path.basename(filePath).replace(/["\r\n]/g, '_');
    headers['Content-Disposition'] = `attachment; filename="${baseName}"`;
  }

  res.writeHead(200, headers);
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
  stream.pipe(res);
}

function proxyToDevServer(req, res, port) {
  const headers = { ...req.headers };
  delete headers['cf-access-jwt-assertion'];
  delete headers['cf-access-client-id'];
  delete headers['cf-access-client-secret'];
  headers.host = `127.0.0.1:${port}`;

  const proxyReq = http.request({
    hostname: '127.0.0.1',
    port,
    path: req.url || '/',
    method: req.method,
    headers,
  }, (proxyRes) => {
    res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
    proxyRes.pipe(res);
  });

  proxyReq.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    res.end(`Live dev server on port ${port} unavailable: ${err.message}`);
  });

  req.pipe(proxyReq);
}

export function createPreviewServer({ isAuthorized } = {}) {
  const checkAuth = (req) => {
    if (process.env.ALLOW_UNAUTHENTICATED_PREVIEW === '1') return true;
    return typeof isAuthorized === 'function' ? isAuthorized(req) : false;
  };

  const previewServer = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', 'http://localhost');
    const previewDir = getPreviewDir();

    if (req.method === 'GET' && urlObj.pathname === '/__preview/health') {
      const summary = await getPreviewSummary();
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({
        ok: true,
        service: 'cc-preview',
        previewDir: summary.dir,
        fileCount: summary.files.length,
        livePort: summary.livePort,
      }));
    }

    if (!checkAuth(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: false, error: 'Unauthorized: Cloudflare Access or Bearer token required' }));
    }

    const slug = process.env.PROJECT_SLUG || 'claude-worker';
    const roadworkDir = getRoadworkDir();
    const hasRoadwork = fs.existsSync(roadworkDir);

    // Read-only rendered Markdown viewer for Roadwork docs (/workspace/corhub/nexus/roadwork/**/*.md)
    // Strictly .md files only (never config.json or non-markdown files) — works even while a dev server runs!
    if (urlObj.pathname === '/__roadwork' || urlObj.pathname === '/__roadwork/') {
      const includeArchive = urlObj.searchParams.get('all') === '1';
      const rwDocs = listRoadworkDocs(roadworkDir, { includeArchive });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(renderGalleryHtml({
        slug,
        files: rwDocs,
        livePort: null,
        previewDir: roadworkDir,
        hasRoadwork,
        title: 'Roadwork Docs (Read-Only)',
        subtitle: `Read-only Markdown viewer for <code>${escapeHtml(roadworkDir)}</code> (zero chat token reprint)`,
        backHref: '/__files/',
        refreshHref: '/__roadwork/',
      }));
    }

    if (urlObj.pathname.startsWith('/__roadwork/')) {
      const rel = urlObj.pathname.slice('/__roadwork/'.length);
      const resolved = resolveSafeRoadworkMd(roadworkDir, rel);
      if (!resolved) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end('Roadwork markdown document not found');
      }
      const isDownload = urlObj.searchParams.get('download') === '1';
      const isRaw = urlObj.searchParams.get('raw') === '1';
      const content = fs.readFileSync(resolved.realPath, 'utf8');
      if (!isDownload && !isRaw) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        return res.end(renderMarkdownDocHtml(rel, content, {
          backHref: '/__roadwork/',
          backLabel: '← Roadwork Docs',
          badge: 'Read-Only',
        }));
      }
      const headers = {
        'Content-Type': MIME_TYPES['.md'],
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      };
      if (isDownload) {
        const baseName = path.basename(resolved.realPath).replace(/["\r\n]/g, '_');
        headers['Content-Disposition'] = `attachment; filename="${baseName}"`;
      }
      res.writeHead(200, headers);
      return res.end(content);
    }

    // Always serve saved preview files under /__files/ (even when a live dev server is running!)
    if (urlObj.pathname === '/__files' || urlObj.pathname === '/__files/') {
      const summary = await getPreviewSummary({ forceFresh: true });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(renderGalleryHtml({ slug, files: summary.files, livePort: summary.livePort, previewDir: summary.dir, hasRoadwork }));
    }

    if (urlObj.pathname.startsWith('/__files/')) {
      const rel = urlObj.pathname.slice('/__files/'.length);
      return servePreviewFile(req, res, urlObj, previewDir, rel);
    }

    // Check whether a live dev server is listening on loopback
    const livePort = await detectLiveDevPort();
    if (livePort) {
      return proxyToDevServer(req, res, livePort);
    }

    // No live dev server: serve gallery at / or direct static file from /workspace/preview/
    if (urlObj.pathname === '/' || urlObj.pathname === '') {
      const files = listPreviewFiles(previewDir);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(renderGalleryHtml({ slug, files, livePort: null, previewDir, hasRoadwork }));
    }

    const directRel = urlObj.pathname.slice(1);
    const resolved = resolveSafePreviewFile(previewDir, directRel);
    if (resolved) {
      return servePreviewFile(req, res, urlObj, previewDir, directRel);
    }

    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(`<!doctype html><body style="background:#0d1117;color:#e6edf3;font-family:sans-serif;padding:28px"><h2>Not found</h2><p>No live dev server is running and <code>${escapeHtml(directRel)}</code> is not in <code>${escapeHtml(previewDir)}</code>.</p><p><a style="color:#58a6ff" href="/__files/">View Preview Gallery →</a></p></body>`);
  });

  previewServer.on('upgrade', async (req, socket, head) => {
    if (!checkAuth(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const livePort = await detectLiveDevPort();
    if (!livePort) {
      socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      socket.destroy();
      return;
    }
    const proxySocket = net.connect(livePort, '127.0.0.1', () => {
      let rawReq = `${req.method} ${req.url || '/'} HTTP/${req.httpVersion}\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i];
        if (/^(cf-access-|host$)/i.test(k)) continue;
        rawReq += `${k}: ${req.rawHeaders[i + 1]}\r\n`;
      }
      rawReq += `Host: 127.0.0.1:${livePort}\r\n\r\n`;
      proxySocket.write(rawReq);
      if (head && head.length) proxySocket.write(head);
      socket.pipe(proxySocket).pipe(socket);
    });
    proxySocket.on('error', () => socket.destroy());
    socket.on('error', () => proxySocket.destroy());
  });

  return previewServer;
}
