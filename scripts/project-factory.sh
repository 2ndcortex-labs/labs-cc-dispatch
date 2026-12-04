#!/usr/bin/env bash
# Project Crew Factory: reads <roster>/super-docs/projects/<project>/geometry.md and
# plans, scaffolds, or batch-provisions every Plane (= Crew) with its exact Crew Type
# (Roadwork vs Utility) via CC Dispatch's POST /api/workers/provision.
#
# Admin/Operator script (lives in labs-cc-dispatch; NOT synced to cc-super).
#
# Usage:
#   ./scripts/project-factory.sh [--roster <roster>] plan <project> [--json] [--geometry <file>] [--no-live]
#   ./scripts/project-factory.sh [--roster <roster>] scaffold <project> [--no-push] [--only <slug1,slug2>] [--geometry <file>]
#   ./scripts/project-factory.sh [--roster <roster>] provision <project> [--billing interactive|anthropic-api|openrouter] [--only <slug1,slug2>] [--dry-run] [--no-scaffold] [--geometry <file>]
set -euo pipefail

while [ $# -gt 0 ]; do
  case "${1:-}" in
    --roster|--fleet|--org)
      export SCL_ORG="${2:?Missing value for $1}"
      shift 2
      ;;
    *)
      break
      ;;
  esac
done

CMD="${1:?Usage: project-factory.sh [--roster <roster>] <plan|scaffold|provision> <project> ...}"
shift

if [ "${CMD}" = "-h" ] || [ "${CMD}" = "--help" ]; then
  echo "Usage: project-factory.sh [--roster <roster>] <plan|scaffold|provision> <project> [--json] [--only slug1,slug2] [--billing interactive|anthropic-api|openrouter] [--dry-run] [--no-push] [--no-scaffold] [--geometry <file>] [--no-live]"
  exit 0
fi

PROJECT_SLUG="${1:?Missing <project> argument}"
shift

if ! printf '%s' "${PROJECT_SLUG}" | grep -Eq '^[a-z0-9][a-z0-9-]{0,62}$'; then
  echo "ERROR: Invalid project slug '${PROJECT_SLUG}' (must match ^[a-z0-9][a-z0-9-]{0,62}$)" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/load-env.sh"

DISPATCH_URL="${SCL_DISPATCH_URL:-}"
if [ -z "${DISPATCH_URL}" ] && [ -n "${SCL_CF_DOMAIN:-}" ]; then
  CLEAN_DOMAIN="$(printf '%s' "${SCL_CF_DOMAIN}" | tr -d '\r\n ' | sed -E 's/^\*\.//')"
  DISPATCH_URL="https://cc-dispatch.${CLEAN_DOMAIN}"
fi

export PF_CMD="${CMD}"
export PF_PROJECT="${PROJECT_SLUG}"
export PF_SCRIPT_DIR="${SCRIPT_DIR}"
export PF_DISPATCH_URL="${DISPATCH_URL}"

IFS= read -r -d '' NODE_SCRIPT << 'NODE_EOF' || true
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const cmd = process.env.PF_CMD;
const projectSlug = process.env.PF_PROJECT;
const scriptDir = process.env.PF_SCRIPT_DIR;
const dispatchUrl = (process.env.PF_DISPATCH_URL || '').replace(/\/+$/, '');
const args = process.argv.slice(2);

const VALID_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

function parseOptions(argv) {
  const opt = {
    json: false,
    dryRun: false,
    noPush: false,
    noScaffold: false,
    noLive: false,
    billing: 'interactive',
    only: [],
    geometryFile: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') opt.json = true;
    else if (a === '--dry-run') opt.dryRun = true;
    else if (a === '--no-push') opt.noPush = true;
    else if (a === '--no-scaffold') opt.noScaffold = true;
    else if (a === '--no-live') opt.noLive = true;
    else if (a === '--billing') {
      opt.billing = String(argv[++i] || '').trim().toLowerCase();
      if (!['interactive', 'anthropic-api', 'openrouter'].includes(opt.billing)) {
        throw new Error(`Invalid --billing '${opt.billing}' (expected interactive, anthropic-api, or openrouter)`);
      }
    } else if (a === '--only') {
      const raw = String(argv[++i] || '');
      opt.only = raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
      if (opt.only.length === 0) throw new Error('Missing slug list for --only');
    } else if (a === '--geometry') {
      opt.geometryFile = String(argv[++i] || '').trim();
      if (!opt.geometryFile) throw new Error('Missing file path for --geometry');
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  return opt;
}

function parseCrewType(rawLine) {
  const cleaned = String(rawLine || '')
    .replace(/`+/g, '')
    .replace(/\*+/g, '')
    .trim();
  // Strip rationale after em-dash, en-dash, or " - "
  const head = cleaned.split(/\s+[—–-]\s+/)[0].trim().toLowerCase();
  const hasRoadwork = /\b(roadwork|corhub)\b/.test(head);
  const hasUtility = /\b(utility|bare)\b/.test(head);
  if (hasRoadwork && hasUtility) {
    return { ok: false, error: `Ambiguous Crew Type '${cleaned}' — choose exactly Roadwork or Utility` };
  }
  if (hasRoadwork) return { ok: true, crewType: 'roadwork' };
  if (hasUtility) return { ok: true, crewType: 'utility' };
  return { ok: false, error: `Unrecognized Crew Type '${cleaned || '(empty)'}' — must be Roadwork or Utility` };
}

function parseGeometryMarkdown(markdown) {
  const lines = String(markdown || '').split(/\r?\n/);
  const planes = [];
  let current = null;

  const flush = () => {
    if (!current) return;
    planes.push(current);
    current = null;
  };

  for (const rawLine of lines) {
    const headingMatch = rawLine.match(/^##\s+Plane:\s*`?([a-z0-9][a-z0-9-]{0,62})`?\s*$/i);
    if (headingMatch) {
      flush();
      const slug = headingMatch[1].toLowerCase();
      if (!VALID_SLUG_RE.test(slug)) {
        throw new Error(`Invalid plane slug '${slug}' in geometry.md`);
      }
      current = {
        slug,
        crewType: '',
        crewTypeRaw: '',
        responsibility: '',
        techStackLines: [],
        inTechStack: false,
      };
      continue;
    }
    if (/^##\s+/.test(rawLine)) {
      flush();
      continue;
    }
    if (!current) continue;

    const ctMatch = rawLine.match(/^\s*-\s*\*\*Crew Type:\*\*\s*(.+)$/i);
    if (ctMatch) {
      current.crewTypeRaw = ctMatch[1].trim();
      current.inTechStack = false;
      continue;
    }
    const respMatch = rawLine.match(/^\s*-\s*\*\*Owned Responsibility:\*\*\s*(.+)$/i);
    if (respMatch) {
      current.responsibility = respMatch[1].trim();
      current.inTechStack = false;
      continue;
    }
    if (/^\s*-\s*\*\*Tech Stack:\*\*/i.test(rawLine)) {
      current.inTechStack = true;
      continue;
    }
    if (current.inTechStack) {
      if (/^\s{2,}-\s+/.test(rawLine)) {
        current.techStackLines.push(rawLine.trim().replace(/^-\s*/, ''));
      } else if (/^\s*-\s*\*\*/.test(rawLine)) {
        current.inTechStack = false;
      }
    }
  }
  flush();

  if (planes.length === 0) {
    throw new Error('No `## Plane: <crew-slug>` sections found in geometry.md.');
  }

  const seen = new Set();
  for (const p of planes) {
    if (seen.has(p.slug)) {
      throw new Error(`Duplicate plane slug '${p.slug}' in geometry.md.`);
    }
    seen.add(p.slug);
    const parsedType = parseCrewType(p.crewTypeRaw);
    if (!parsedType.ok) {
      throw new Error(`Plane '${p.slug}': ${parsedType.error}`);
    }
    p.crewType = parsedType.crewType;
  }

  return planes;
}

function resolveProjectDirAndGeometry(opt) {
  if (opt.geometryFile) {
    const full = path.resolve(opt.geometryFile);
    if (!fs.existsSync(full)) throw new Error(`Geometry file not found: ${full}`);
    return {
      projDir: path.dirname(full),
      geometryPath: full,
    };
  }
  const syncRes = spawnSync(path.join(scriptDir, 'super-docs.sh'), ['project-sync', projectSlug], { encoding: 'utf8' });
  if (syncRes.status !== 0) {
    throw new Error(`super-docs.sh project-sync failed: ${(syncRes.stderr || syncRes.stdout || '').trim()}`);
  }
  const pathRes = spawnSync(path.join(scriptDir, 'super-docs.sh'), ['project-path', projectSlug], { encoding: 'utf8' });
  if (pathRes.status !== 0) {
    throw new Error(`super-docs.sh project-path failed: ${(pathRes.stderr || pathRes.stdout || '').trim()}`);
  }
  const projDir = pathRes.stdout.trim();
  const geometryPath = path.join(projDir, 'geometry.md');
  if (!fs.existsSync(geometryPath)) {
    throw new Error(`Missing geometry.md at ${geometryPath}. Author it first with cc-super-geometry.`);
  }
  return { projDir, geometryPath };
}

function dispatchAuthHeaders() {
  const h = { 'Content-Type': 'application/json' };
  if (process.env.SCL_CF_ACCESS_CLIENT_ID) h['CF-Access-Client-Id'] = process.env.SCL_CF_ACCESS_CLIENT_ID;
  if (process.env.SCL_CF_ACCESS_CLIENT_SECRET) h['CF-Access-Client-Secret'] = process.env.SCL_CF_ACCESS_CLIENT_SECRET;
  let adminToken = (process.env.SCL_ORDERBOOK_ADMIN_TOKEN || process.env.SCL_ORDERBOOK_INGEST_TOKEN || '').trim();
  if (!adminToken && process.env.SCL_MCP_BASE_SECRET) {
    const dt = spawnSync(path.join(scriptDir, 'derive-token.sh'), ['orderbook-admin'], { encoding: 'utf8' });
    if (dt.status === 0) adminToken = (dt.stdout || '').trim();
  }
  if (adminToken) h.Authorization = `Bearer ${adminToken}`;
  return h;
}

async function fetchLiveCrewSlugs() {
  if (!dispatchUrl) return { available: false, slugs: new Set() };
  try {
    const res = await fetch(`${dispatchUrl}/api/fleet`, {
      headers: dispatchAuthHeaders(),
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) return { available: false, slugs: new Set(), error: `HTTP ${res.status}` };
    const data = await res.json().catch(() => null);
    const workers = Array.isArray(data?.workers) ? data.workers : [];
    return {
      available: true,
      slugs: new Set(workers.map((w) => String(w.slug || '').toLowerCase()).filter(Boolean)),
    };
  } catch (err) {
    return { available: false, slugs: new Set(), error: err?.message || String(err) };
  }
}

async function provisionOneCrew(plane, billingMode) {
  if (!dispatchUrl) {
    throw new Error('SCL_CF_DOMAIN (or SCL_DISPATCH_URL) is required to provision crews via Dispatch.');
  }
  const body = {
    slug: plane.slug,
    crewType: plane.crewType,
    billingMode,
  };
  if (billingMode === 'anthropic-api') {
    const k = (process.env.SCL_ANTHROPIC_API_KEY || '').trim();
    if (!k) throw new Error('SCL_ANTHROPIC_API_KEY is required for --billing anthropic-api');
    body.apiKey = k;
  } else if (billingMode === 'openrouter') {
    const k = (process.env.SCL_OPENROUTER_API_KEY || '').trim();
    if (!k) throw new Error('SCL_OPENROUTER_API_KEY is required for --billing openrouter');
    body.apiKey = k;
  }
  const res = await fetch(`${dispatchUrl}/api/workers/provision`, {
    method: 'POST',
    headers: dispatchAuthHeaders(),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok) {
    throw new Error(`Provision failed for '${plane.slug}' (HTTP ${res.status}): ${data?.error || 'unknown error'}`);
  }
  return data;
}

function scaffoldOneCrew(slug, noPush) {
  const cliArgs = ['--project', projectSlug, 'scaffold', slug];
  if (noPush) cliArgs.push('--no-push');
  const res = spawnSync(path.join(scriptDir, 'super-docs.sh'), cliArgs, { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`super-docs.sh scaffold failed for '${slug}': ${(res.stderr || res.stdout || '').trim()}`);
  }
  return (res.stdout || '').trim();
}

(async () => {
  try {
    const opt = parseOptions(args);
    const { projDir, geometryPath } = resolveProjectDirAndGeometry(opt);
    const allPlanes = parseGeometryMarkdown(fs.readFileSync(geometryPath, 'utf8'));
    const planes = opt.only.length > 0
      ? allPlanes.filter((p) => opt.only.includes(p.slug))
      : allPlanes;

    if (opt.only.length > 0) {
      const found = new Set(planes.map((p) => p.slug));
      const missing = opt.only.filter((s) => !found.has(s));
      if (missing.length > 0) {
        throw new Error(`Unknown plane(s) in --only: ${missing.join(', ')} (available: ${allPlanes.map((p) => p.slug).join(', ')})`);
      }
    }

    const liveInfo = opt.noLive ? { available: false, slugs: new Set() } : await fetchLiveCrewSlugs();
    const enriched = planes.map((p) => ({
      slug: p.slug,
      crewType: p.crewType,
      responsibility: p.responsibility,
      techStackCount: p.techStackLines.length,
      docsScaffolded: fs.existsSync(path.join(projDir, 'crews', p.slug, 'charter.md')),
      liveProvisioned: liveInfo.available ? liveInfo.slugs.has(p.slug) : null,
    }));

    if (cmd === 'plan') {
      if (opt.json) {
        console.log(JSON.stringify({
          ok: true,
          project: projectSlug,
          geometryPath,
          dispatchChecked: liveInfo.available,
          planes: enriched,
        }, null, 2));
        return;
      }
      console.log(`Project Factory Plan: ${projectSlug} (${enriched.length} plane(s))`);
      console.log(`Geometry: ${geometryPath}`);
      console.log('');
      console.log('CREW SLUG            TYPE       DOCS        LIVE');
      console.log('-------------------- ---------- ----------- -----------');
      for (const p of enriched) {
        const docsStr = p.docsScaffolded ? 'ready' : 'missing';
        const liveStr = p.liveProvisioned === null ? 'unchecked' : (p.liveProvisioned ? 'provisioned' : 'missing');
        console.log(`${p.slug.padEnd(20)} ${p.crewType.padEnd(10)} ${docsStr.padEnd(11)} ${liveStr}`);
      }
      return;
    }

    if (cmd === 'scaffold') {
      const results = [];
      for (const p of enriched) {
        const msg = opt.dryRun ? `(dry-run) would scaffold projects/${projectSlug}/crews/${p.slug}` : scaffoldOneCrew(p.slug, opt.noPush);
        results.push({ slug: p.slug, crewType: p.crewType, status: opt.dryRun ? 'dry-run' : 'scaffolded', detail: msg });
      }
      console.log(JSON.stringify({ ok: true, action: 'scaffold', project: projectSlug, results }, null, 2));
      return;
    }

    if (cmd === 'provision') {
      const results = [];
      for (const p of enriched) {
        const item = { slug: p.slug, crewType: p.crewType, docsAction: 'skipped', provisionAction: 'skipped' };
        if (!opt.noScaffold && !p.docsScaffolded) {
          if (opt.dryRun) {
            item.docsAction = 'would-scaffold';
          } else {
            scaffoldOneCrew(p.slug, opt.noPush);
            item.docsAction = 'scaffolded';
          }
        }
        if (p.liveProvisioned === true) {
          item.provisionAction = 'already-live';
        } else if (opt.dryRun) {
          item.provisionAction = `would-provision (${p.crewType}, ${opt.billing})`;
        } else {
          const prov = await provisionOneCrew(p, opt.billing);
          item.provisionAction = 'provisioned';
          item.urls = prov.urls || null;
        }
        results.push(item);
      }
      console.log(JSON.stringify({ ok: true, action: 'provision', project: projectSlug, billingMode: opt.billing, dryRun: opt.dryRun, results }, null, 2));
      return;
    }

    throw new Error(`Unknown command '${cmd}'. Expected: plan, scaffold, provision`);
  } catch (err) {
    console.error(`[project-factory] ERROR: ${err?.message || err}`);
    process.exit(1);
  }
})();
NODE_EOF
exec node -e "${NODE_SCRIPT}" -- project-factory "$@"
