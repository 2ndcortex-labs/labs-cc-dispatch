#!/usr/bin/env bash
# Per-slug sparse-checkout manager for the roster-owned <roster>/super-docs repo.
# Isolates each crew slug into its own local working tree so concurrent Supers
# (Antigravity & Codex on the same host) never collide on .git/index.lock.
#
# Usage:
#   ./scripts/super-docs.sh [--roster <roster>] path <slug>
#   ./scripts/super-docs.sh [--roster <roster>] sync <slug> [--autostash]
#   ./scripts/super-docs.sh [--roster <roster>] hydrate <slug> [--no-live] [--autostash]
#   ./scripts/super-docs.sh [--roster <roster>] save <slug> "<commit-summary>"
#   ./scripts/super-docs.sh [--roster <roster>] scaffold <slug> [--no-push]
set -euo pipefail

case "${1:-}" in
  --roster|--fleet|--org)
    export SCL_ORG="${2:?Missing value for $1}"
    shift 2
    ;;
esac

CMD="${1:?Usage: super-docs.sh [--roster <roster>] <path|sync|hydrate|save|scaffold> <slug> ...}"
shift

if [ "${CMD}" = "-h" ] || [ "${CMD}" = "--help" ]; then
  echo "Usage: super-docs.sh [--roster <roster>] <path|sync|hydrate|save|scaffold> <slug> ..."
  exit 0
fi

SLUG="${1:?Missing <slug> argument}"
shift

if ! printf '%s' "${SLUG}" | grep -Eq '^[a-z0-9][a-z0-9-]{0,62}$'; then
  echo "ERROR: Invalid crew slug '${SLUG}' (must match ^[a-z0-9][a-z0-9-]{0,62}$)" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/load-env.sh"

RAW_REPO="${SCL_SUPER_DOCS_REPO:-${SCL_CHAUF_DOCS_REPO:-${SCL_ORCA_DOCS_REPO:-}}}"
if [ -z "${RAW_REPO}" ]; then
  echo "ERROR: SCL_SUPER_DOCS_REPO is not configured (set in GSM 'cce-orchestrator-shared' or env, e.g. 2ndcortex-labs/super-docs)." >&2
  exit 1
fi

normalize_repo_url() {
  local raw="$1"
  raw="$(printf '%s' "${raw}" | tr -d '\r\n ')"
  case "${raw}" in
    http://*|https://*|ssh://*|git@*|file://*|/*|./*|../*)
      printf '%s' "${raw}"
      ;;
    */*)
      raw="${raw%.git}"
      printf 'https://github.com/%s.git' "${raw}"
      ;;
    *)
      printf '%s' "${raw}"
      ;;
  esac
}

REMOTE_URL="$(normalize_repo_url "${RAW_REPO}")"
ORG_KEY="${SCL_ORG:-default}"
CACHE_BASE="${SCL_SUPER_DOCS_CACHE_DIR:-${SCL_CHAUF_DOCS_CACHE_DIR:-${SCL_ORCA_DOCS_CACHE_DIR:-${HOME}/.local/share/cc-super/super-docs}}}"
WORK_DIR="${CACHE_BASE}/${ORG_KEY}/${SLUG}"
CREW_REL="crews/${SLUG}"
LEGACY_REL="workers/${SLUG}"

# Optional zero-disk-config token auth via ephemeral GIT_ASKPASS
SUPER_TOKEN="${SCL_SUPER_DOCS_GITHUB_TOKEN:-${SCL_CHAUF_DOCS_GITHUB_TOKEN:-${SCL_ORCA_DOCS_GITHUB_TOKEN:-}}}"
ASKPASS_SCRIPT=""
cleanup_askpass() {
  if [ -n "${ASKPASS_SCRIPT}" ] && [ -f "${ASKPASS_SCRIPT}" ]; then
    rm -f "${ASKPASS_SCRIPT}"
  fi
}
trap cleanup_askpass EXIT

if [ -n "${SUPER_TOKEN}" ]; then
  export SUPER_TOKEN
  ASKPASS_SCRIPT="$(mktemp)"
  chmod 700 "${ASKPASS_SCRIPT}"
  cat << 'ASKPASS_EOF' > "${ASKPASS_SCRIPT}"
#!/usr/bin/env sh
case "$1" in
  *Username*) printf '%s\n' 'x-access-token' ;;
  *) printf '%s\n' "${SUPER_TOKEN}" ;;
esac
ASKPASS_EOF
  export GIT_ASKPASS="${ASKPASS_SCRIPT}"
  export GIT_TERMINAL_PROMPT=0
fi

resolve_branch() {
  local b=""
  b="$(git -C "${WORK_DIR}" symbolic-ref --short HEAD 2>/dev/null || true)"
  if [ -z "${b}" ]; then
    b="$(git -C "${WORK_DIR}" remote show origin 2>/dev/null | sed -n '/HEAD branch/s/.*: //p' | tr -d '\r\n ' || true)"
  fi
  printf '%s' "${b:-main}"
}

resolve_active_rel() {
  if [ -d "${WORK_DIR}/${CREW_REL}" ]; then
    printf '%s' "${CREW_REL}"
  elif [ -d "${WORK_DIR}/${LEGACY_REL}" ]; then
    printf '%s' "${LEGACY_REL}"
  else
    printf '%s' "${CREW_REL}"
  fi
}

ensure_clone() {
  if [ -d "${WORK_DIR}/.git" ]; then
    git -C "${WORK_DIR}" remote set-url origin "${REMOTE_URL}" >/dev/null 2>&1 || true
    git -C "${WORK_DIR}" sparse-checkout set --cone shared "${CREW_REL}" "${LEGACY_REL}" >/dev/null 2>&1 || true
    return 0
  fi

  mkdir -p "$(dirname "${WORK_DIR}")"
  git clone --no-checkout "${REMOTE_URL}" "${WORK_DIR}" >/dev/null 2>&1
  git -C "${WORK_DIR}" sparse-checkout init --cone >/dev/null 2>&1
  git -C "${WORK_DIR}" sparse-checkout set shared "${CREW_REL}" "${LEGACY_REL}" >/dev/null 2>&1
  local branch=""
  branch="$(git -C "${WORK_DIR}" symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##' || true)"
  branch="${branch:-main}"
  git -C "${WORK_DIR}" checkout "${branch}" >/dev/null 2>&1
}

sync_repo() {
  local autostash="${1:-0}"
  ensure_clone
  local active_rel
  active_rel="$(resolve_active_rel)"
  local dirty=""
  dirty="$(git -C "${WORK_DIR}" status --porcelain -- "${active_rel}" 2>/dev/null || true)"
  if [ -n "${dirty}" ] && [ "${autostash}" != "1" ]; then
    echo "ERROR: Uncommitted local changes exist in ${WORK_DIR}/${active_rel}:" >&2
    printf '%s\n' "${dirty}" >&2
    echo "Report these to the Operator before pulling, or re-run with --autostash / save them first." >&2
    exit 3
  fi
  local branch
  branch="$(resolve_branch)"
  if [ "${autostash}" = "1" ]; then
    git -C "${WORK_DIR}" pull --rebase --autostash origin "${branch}" >/dev/null
  else
    git -C "${WORK_DIR}" pull --ff-only origin "${branch}" >/dev/null
  fi
  git -C "${WORK_DIR}" sparse-checkout set --cone shared "${CREW_REL}" "${LEGACY_REL}" >/dev/null 2>&1 || true
}

push_with_retry() {
  local active_rel="$1"
  local branch
  branch="$(resolve_branch)"
  local attempt=1
  while [ "${attempt}" -le 3 ]; do
    if ! git -C "${WORK_DIR}" pull --rebase origin "${branch}" >/dev/null 2>&1; then
      git -C "${WORK_DIR}" rebase --abort >/dev/null 2>&1 || true
      echo "ERROR: Merge conflict while rebasing ${active_rel} onto origin/${branch}. Alert the Operator; never force-push." >&2
      exit 5
    fi
    if git -C "${WORK_DIR}" push origin "${branch}" >/dev/null 2>&1; then
      return 0
    fi
    attempt=$((attempt + 1))
    sleep 1
  done
  echo "ERROR: Failed to push ${active_rel} to origin/${branch} after 3 attempts." >&2
  exit 1
}

scan_crew_secrets() {
  local active_rel="$1"
  node - "${WORK_DIR}" "${active_rel}" << 'NODE_EOF'
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const [workDir, crewRel] = process.argv.slice(2);
const statusOut = execFileSync('git', ['-C', workDir, 'status', '--porcelain', '-uall', '--', crewRel], { encoding: 'utf8' });
const files = statusOut
  .split('\n')
  .map((l) => l.trimEnd())
  .filter(Boolean)
  .map((l) => {
    const code = l.slice(0, 2);
    if (code.includes('D')) return null;
    let rel = l.slice(3).trim();
    if (rel.includes(' -> ')) rel = rel.split(' -> ').pop().trim();
    if (rel.startsWith('"') && rel.endsWith('"')) rel = rel.slice(1, -1);
    return rel;
  })
  .filter(Boolean);

const rules = [
  { name: 'OpenAI/Anthropic API key (sk-)', re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/ },
  { name: 'GitHub token (ghp_/gho_/github_pat_)', re: /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { name: 'Google API key (AIza)', re: /\bAIza[0-9A-Za-z_-]{20,}\b/ },
  { name: 'Cloudflare Access Secret (cfast_)', re: /\bcfast_[A-Za-z0-9_-]{16,}\b/ },
  { name: 'Private Key Block', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { name: 'Bearer Token', re: /\bBearer\s+[A-Za-z0-9._~+/-]{24,}=*\b/ },
];

const violations = [];
for (const rel of files) {
  const full = path.join(workDir, rel);
  if (!fs.existsSync(full)) continue;
  const st = fs.statSync(full);
  if (!st.isFile()) continue;
  if (st.size > 512 * 1024) {
    violations.push(`${rel}: exceeds 512KB limit (${st.size} bytes) — keep binaries/large artifacts on /workspace/.super-artifacts/`);
    continue;
  }
  const buf = fs.readFileSync(full);
  if (buf.includes(0)) {
    violations.push(`${rel}: appears to be a binary file — keep binaries out of super-docs`);
    continue;
  }
  const text = buf.toString('utf8');
  for (const rule of rules) {
    if (rule.re.test(text)) {
      violations.push(`${rel}: matched secret guard (${rule.name})`);
    }
  }
}

if (violations.length > 0) {
  console.error('ERROR: Secret/binary guard blocked commit in super-docs:');
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(4);
}
NODE_EOF
}

case "${CMD}" in
  path)
    ensure_clone
    ACTIVE_REL="$(resolve_active_rel)"
    printf '%s/%s\n' "${WORK_DIR}" "${ACTIVE_REL}"
    ;;

  sync)
    AUTOSTASH=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --autostash) AUTOSTASH=1; shift ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    sync_repo "${AUTOSTASH}"
    ACTIVE_REL="$(resolve_active_rel)"
    echo "[super-docs] Synced ${WORK_DIR}/${ACTIVE_REL}"
    ;;

  hydrate)
    NO_LIVE=0
    AUTOSTASH=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --no-live)   NO_LIVE=1; shift ;;
        --autostash) AUTOSTASH=1; shift ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    sync_repo "${AUTOSTASH}"
    ACTIVE_REL="$(resolve_active_rel)"

    node - "${WORK_DIR}" "${SLUG}" "${RAW_REPO}" "${ACTIVE_REL}" << 'NODE_EOF'
const fs = require('node:fs');
const path = require('node:path');

const [workDir, slug, rawRepo, activeRel] = process.argv.slice(2);
const crewDir = path.join(workDir, activeRel);
const sharedPlaybook = path.join(workDir, 'shared', 'PLAYBOOK.md');

console.log(`========================================================================`);
console.log(` SUPER HYDRATE: ${slug} (repo: ${rawRepo})`);
console.log(` Local path: ${crewDir}`);
console.log(`========================================================================\n`);

console.log(`--- [1] SHARED ROSTER PLAYBOOK: shared/PLAYBOOK.md ---`);
if (fs.existsSync(sharedPlaybook)) {
  console.log(fs.readFileSync(sharedPlaybook, 'utf8').trimEnd());
} else {
  console.log('(shared/PLAYBOOK.md not found)');
}
console.log('');

if (!fs.existsSync(crewDir)) {
  console.log(`--- [2] CREW FOLDER: ${activeRel}/ (NOT FOUND) ---`);
  console.log(`Run './scripts/super-docs.sh scaffold ${slug}' to create starter stubs from shared/templates/.`);
  process.exit(0);
}

const canonicalOrder = [
  'PLAYBOOK_local.md',
  'northstar.md',
  'manifesto.md',
  'BRIEF.md',
  'HANDOFF.md',
  'DECISIONS.md',
];

function walk(dir, baseRel = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const rel = baseRel ? `${baseRel}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walk(full, rel));
    } else if (entry.isFile()) {
      out.push({ rel, full });
    }
  }
  return out;
}

const allFiles = walk(crewDir);
allFiles.sort((a, b) => {
  const ia = canonicalOrder.indexOf(a.rel);
  const ib = canonicalOrder.indexOf(b.rel);
  if (ia !== -1 && ib !== -1) return ia - ib;
  if (ia !== -1) return -1;
  if (ib !== -1) return 1;
  return a.rel.localeCompare(b.rel);
});

console.log(`--- [2] ENTIRE CREW FOLDER: ${activeRel}/ (${allFiles.length} file(s)) ---`);
for (const f of allFiles) {
  console.log(`\n### FILE: ${activeRel}/${f.rel}`);
  const buf = fs.readFileSync(f.full);
  if (buf.includes(0)) {
    console.log(`(binary file skipped: ${buf.length} bytes)`);
  } else {
    console.log(buf.toString('utf8').trimEnd());
  }
}
console.log('');
NODE_EOF

    if [ "${NO_LIVE}" != "1" ] && [ -n "${SCL_CF_DOMAIN:-}" ]; then
      echo "--- [3] LIVE DISPATCH ORDERBOOK & RECENT PROGRESS (${SLUG}) ---"
      "${SCRIPT_DIR}/dispatch.sh" list "${SLUG}" --limit 10 2>/dev/null || echo "(dispatch orderbook unavailable)"
      echo ""
      "${SCRIPT_DIR}/dispatch.sh" feed "${SLUG}" --limit 5 2>/dev/null || echo "(dispatch progress feed unavailable)"
      echo ""
      echo "--- [4] LIVE CC CREW STATUS (${SLUG}) ---"
      "${SCRIPT_DIR}/wait-for-claude.sh" "${SLUG}" --state 2>/dev/null || echo "(crew status unavailable)"
      echo ""
    fi
    ;;

  save)
    MSG="${1:?Usage: super-docs.sh save <slug> \"<commit-summary>\"}"
    ensure_clone
    ACTIVE_REL="$(resolve_active_rel)"
    if [ ! -d "${WORK_DIR}/${ACTIVE_REL}" ]; then
      echo "ERROR: Crew directory '${WORK_DIR}/${ACTIVE_REL}' does not exist." >&2
      exit 1
    fi
    scan_crew_secrets "${ACTIVE_REL}"
    git -C "${WORK_DIR}" add -A -- "${ACTIVE_REL}"
    if git -C "${WORK_DIR}" diff --cached --quiet -- "${ACTIVE_REL}"; then
      echo "[super-docs] No changes in ${ACTIVE_REL} to commit."
      exit 0
    fi
    git -C "${WORK_DIR}" commit -m "super(${SLUG}): ${MSG}" -- "${ACTIVE_REL}" >/dev/null
    push_with_retry "${ACTIVE_REL}"
    echo "[super-docs] Committed and pushed ${ACTIVE_REL} ('super(${SLUG}): ${MSG}')."
    ;;

  scaffold)
    NO_PUSH=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --no-push) NO_PUSH=1; shift ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    sync_repo 0
    ACTIVE_REL="$(resolve_active_rel)"
    TARGET_DIR="${WORK_DIR}/${ACTIVE_REL}"
    mkdir -p "${TARGET_DIR}/notes"
    [ -f "${TARGET_DIR}/notes/.gitkeep" ] || touch "${TARGET_DIR}/notes/.gitkeep"

    TPL_DIR="${WORK_DIR}/shared/templates"
    if [ ! -d "${TPL_DIR}" ] && [ -d "${REPO_ROOT}/templates/super-docs-skeleton/shared/templates" ]; then
      TPL_DIR="${REPO_ROOT}/templates/super-docs-skeleton/shared/templates"
    fi

    for fname in northstar.md manifesto.md BRIEF.md PLAYBOOK_local.md HANDOFF.md DECISIONS.md; do
      if [ ! -f "${TARGET_DIR}/${fname}" ] && [ -f "${TPL_DIR}/${fname}" ]; then
        sed "s/<slug>/${SLUG}/g" "${TPL_DIR}/${fname}" > "${TARGET_DIR}/${fname}"
      fi
    done

    git -C "${WORK_DIR}" add -A -- "${ACTIVE_REL}"
    if git -C "${WORK_DIR}" diff --cached --quiet -- "${ACTIVE_REL}"; then
      echo "[super-docs] Crew folder '${ACTIVE_REL}' is already scaffolded."
      exit 0
    fi
    git -C "${WORK_DIR}" commit -m "super(${SLUG}): scaffold crew docs from templates" -- "${ACTIVE_REL}" >/dev/null
    if [ "${NO_PUSH}" != "1" ]; then
      push_with_retry "${ACTIVE_REL}"
      echo "[super-docs] Scaffolded and pushed ${ACTIVE_REL}."
    else
      echo "[super-docs] Scaffolded ${ACTIVE_REL} locally (--no-push)."
    fi
    ;;

  *)
    echo "ERROR: Unknown command '${CMD}'. Expected: path, sync, hydrate, save, scaffold" >&2
    exit 2
    ;;
esac
