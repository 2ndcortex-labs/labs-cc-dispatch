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

function formatBytes(n) {
  const v = Number(n || 0);
  if (v >= 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1)} MB`;
  if (v >= 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${v} B`;
}

function renderGalleryHtml({ slug, files, livePort, previewDir }) {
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
        <p><strong>No preview files in <code>${escapeHtml(previewDir)}</code> yet.</strong></p>
        <p class="sub">Ask Claude to save an HTML report, mockup, diagram, screenshot, or PDF into <code>${escapeHtml(previewDir)}</code> — or start a live dev server on port <code>3000</code>, <code>5173</code>, <code>4321</code>, or <code>8000</code>.</p>
      </div>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Preview — ${escapeHtml(slug)}</title>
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
        <h1>🌐 Operator Review Preview <span class="pill">${escapeHtml(slug)}</span></h1>
        <div class="sub">Private Cloudflare Tunnel review space · Files from <code>${escapeHtml(previewDir)}</code></div>
      </div>
      <a class="btn" href="/__files/">↻ Refresh</a>
    </header>
    ${liveBanner}
    <div class="list">${rows}</div>
  </div>
</body>
</html>`;
}

function renderMarkdownDocHtml(relPath, rawMd) {
  const escaped = escapeHtml(rawMd);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(relPath)}</title>
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; padding: 24px 18px 48px; background: #0d1117; color: #e6edf3; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    .wrap { max-width: 860px; margin: 0 auto; }
    .bar { display: flex; justify-content: space-between; align-items: center; gap: 10px; padding-bottom: 12px; margin-bottom: 16px; border-bottom: 1px solid #21262d; }
    .btn { padding: 5px 10px; border-radius: 6px; border: 1px solid #30363d; background: #21262d; color: #e6edf3; text-decoration: none; font-size: 12px; }
    pre { white-space: pre-wrap; word-break: break-word; background: #161b22; border: 1px solid #30363d; border-radius: 9px; padding: 16px 18px; line-height: 1.55; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="bar">
      <strong>📝 ${escapeHtml(relPath)}</strong>
      <div style="display:flex;gap:8px">
        <a class="btn" href="?raw=1">Raw</a>
        <a class="btn" href="?download=1">Download</a>
        <a class="btn" href="/__files/">← All Previews</a>
      </div>
    </div>
    <pre>${escaped}</pre>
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

    // Always serve saved preview files under /__files/ (even when a live dev server is running!)
    if (urlObj.pathname === '/__files' || urlObj.pathname === '/__files/') {
      const summary = await getPreviewSummary({ forceFresh: true });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(renderGalleryHtml({ slug, files: summary.files, livePort: summary.livePort, previewDir: summary.dir }));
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
      return res.end(renderGalleryHtml({ slug, files, livePort: null, previewDir }));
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
