#!/usr/bin/env bash
# Per-slug / per-project sparse-checkout manager for the roster-owned <roster>/super-docs repo.
# Supports both:
#   - 2-tier multi-crew Projects: projects/<project>/{northstar,manifesto,geometry}.md
#                                 projects/<project>/crews/<crew>/{charter,BRIEF,PLAYBOOK_local,HANDOFF,DECISIONS}.md
#   - Standalone flat Crews:      crews/<slug>/{northstar,manifesto,charter,BRIEF,PLAYBOOK_local,HANDOFF,DECISIONS}.md
#   - Legacy fallback:            workers/<slug>/...
#
# Isolates each crew slug (and project) into its own local working tree so concurrent Supers
# (Antigravity & Codex on the same host) never collide on .git/index.lock.
#
# Usage:
#   # Project-level (northstar.md, manifesto.md, geometry.md)
#   ./scripts/super-docs.sh [--roster <roster>] project-path <project>
#   ./scripts/super-docs.sh [--roster <roster>] project-sync <project> [--autostash]
#   ./scripts/super-docs.sh [--roster <roster>] project-hydrate <project> [--autostash]
#   ./scripts/super-docs.sh [--roster <roster>] project-save <project> "<commit-summary>"
#   ./scripts/super-docs.sh [--roster <roster>] project-scaffold <project> [--no-push]
#
#   # Crew-level (auto-detects projects/<project>/crews/<slug> or uses --project <project>, falls back to crews/<slug>)
#   ./scripts/super-docs.sh [--roster <roster>] [--project <project>] path <slug>
#   ./scripts/super-docs.sh [--roster <roster>] [--project <project>] sync <slug> [--autostash]
#   ./scripts/super-docs.sh [--roster <roster>] [--project <project>] hydrate <slug> [--no-live] [--autostash]
#   ./scripts/super-docs.sh [--roster <roster>] [--project <project>] save <slug> "<commit-summary>"
#   ./scripts/super-docs.sh [--roster <roster>] [--project <project>] scaffold <slug> [--no-push]
set -euo pipefail

PROJECT_SLUG="${SCL_PROJECT:-}"

while [ $# -gt 0 ]; do
  case "${1:-}" in
    --roster|--fleet|--org)
      export SCL_ORG="${2:?Missing value for $1}"
      shift 2
      ;;
    --project)
      PROJECT_SLUG="${2:?Missing value for --project}"
      shift 2
      ;;
    *)
      break
      ;;
  esac
done

CMD="${1:?Usage: super-docs.sh [--roster <roster>] [--project <project>] <path|sync|hydrate|save|scaffold|project-path|project-sync|project-hydrate|project-save|project-scaffold> <slug> ...}"
shift

if [ "${CMD}" = "-h" ] || [ "${CMD}" = "--help" ]; then
  echo "Usage: super-docs.sh [--roster <roster>] [--project <project>] <path|sync|hydrate|save|scaffold|project-path|project-sync|project-hydrate|project-save|project-scaffold> <slug> ..."
  exit 0
fi

# Allow --project immediately after CMD as well
while [ $# -gt 0 ]; do
  case "${1:-}" in
    --project)
      PROJECT_SLUG="${2:?Missing value for --project}"
      shift 2
      ;;
    *)
      break
      ;;
  esac
done

SLUG="${1:?Missing <slug> argument}"
shift

validate_slug() {
  local label="$1"
  local val="$2"
  if ! printf '%s' "${val}" | grep -Eq '^[a-z0-9][a-z0-9-]{0,62}$'; then
    echo "ERROR: Invalid ${label} '${val}' (must match ^[a-z0-9][a-z0-9-]{0,62}$)" >&2
    exit 2
  fi
}

IS_PROJECT_CMD=0
case "${CMD}" in
  project-path|project-sync|project-hydrate|project-save|project-scaffold)
    IS_PROJECT_CMD=1
    PROJECT_SLUG="${SLUG}"
    validate_slug "project slug" "${PROJECT_SLUG}"
    ;;
  *)
    validate_slug "crew slug" "${SLUG}"
    if [ -n "${PROJECT_SLUG}" ]; then
      validate_slug "project slug" "${PROJECT_SLUG}"
    fi
    ;;
esac

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/load-env.sh"

RAW_REPO="${SCL_SUPER_DOCS_REPO:-}"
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
CACHE_BASE="${SCL_SUPER_DOCS_CACHE_DIR:-${HOME}/.local/share/cc-super/super-docs}"
if [ "${IS_PROJECT_CMD}" = "1" ]; then
  WORK_DIR="${CACHE_BASE}/${ORG_KEY}/project--${PROJECT_SLUG}"
else
  WORK_DIR="${CACHE_BASE}/${ORG_KEY}/${SLUG}"
fi
CREW_REL="crews/${SLUG}"
LEGACY_REL="workers/${SLUG}"

# Optional zero-disk-config token auth via ephemeral GIT_ASKPASS
SUPER_TOKEN="${SCL_SUPER_DOCS_GITHUB_TOKEN:-}"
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

detect_project_for_crew() {
  if [ -n "${PROJECT_SLUG}" ]; then
    printf '%s' "${PROJECT_SLUG}"
    return 0
  fi
  if [ -d "${WORK_DIR}/.git" ]; then
    local found=""
    found="$(git -C "${WORK_DIR}" ls-tree -r --name-only HEAD -- projects 2>/dev/null \
      | awk -F/ -v s="${SLUG}" '$1=="projects" && $3=="crews" && $4==s { print $2; exit }' || true)"
    if [ -n "${found}" ]; then
      printf '%s' "${found}"
      return 0
    fi
  fi
  # Also check untracked/local project crew dir if scaffolded locally
  if [ -d "${WORK_DIR}/projects" ]; then
    local d=""
    for d in "${WORK_DIR}/projects"/*/crews/"${SLUG}"; do
      if [ -d "${d}" ]; then
        basename "$(dirname "$(dirname "${d}")")"
        return 0
      fi
    done
  fi
  return 0
}

apply_sparse_set() {
  if [ "${IS_PROJECT_CMD}" = "1" ]; then
    git -C "${WORK_DIR}" sparse-checkout set --cone shared "projects/${PROJECT_SLUG}" >/dev/null 2>&1 || true
    return 0
  fi
  local proj
  proj="$(detect_project_for_crew)"
  if [ -n "${proj}" ]; then
    # In --cone mode, adding projects/<proj>/crews/<slug> automatically includes top-level files
    # in projects/<proj>/ (northstar.md, manifesto.md, geometry.md) WITHOUT sibling crews!
    git -C "${WORK_DIR}" sparse-checkout set --cone shared "projects/${proj}/crews/${SLUG}" "${CREW_REL}" "${LEGACY_REL}" >/dev/null 2>&1 || true
  else
    git -C "${WORK_DIR}" sparse-checkout set --cone shared "${CREW_REL}" "${LEGACY_REL}" >/dev/null 2>&1 || true
  fi
}

resolve_active_rel() {
  if [ "${IS_PROJECT_CMD}" = "1" ]; then
    printf 'projects/%s' "${PROJECT_SLUG}"
    return 0
  fi
  local proj
  proj="$(detect_project_for_crew)"
  if [ -n "${proj}" ]; then
    printf 'projects/%s/crews/%s' "${proj}" "${SLUG}"
  elif [ -d "${WORK_DIR}/${CREW_REL}" ]; then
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
    apply_sparse_set
    return 0
  fi

  mkdir -p "$(dirname "${WORK_DIR}")"
  git clone --no-checkout "${REMOTE_URL}" "${WORK_DIR}" >/dev/null 2>&1
  git -C "${WORK_DIR}" sparse-checkout init --cone >/dev/null 2>&1
  local branch=""
  branch="$(git -C "${WORK_DIR}" symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##' || true)"
  branch="${branch:-main}"
  git -C "${WORK_DIR}" checkout "${branch}" >/dev/null 2>&1
  apply_sparse_set
}

sync_repo() {
  local autostash="${1:-0}"
  ensure_clone
  local active_rel
  active_rel="$(resolve_active_rel)"
  local dirty=""
  if [ "${IS_PROJECT_CMD}" = "1" ]; then
    dirty="$(git -C "${WORK_DIR}" status --porcelain -- "${active_rel}" ":(exclude)${active_rel}/crews" 2>/dev/null || true)"
  else
    dirty="$(git -C "${WORK_DIR}" status --porcelain -- "${active_rel}" 2>/dev/null || true)"
  fi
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
  apply_sparse_set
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

scan_docs_secrets() {
  local active_rel="$1"
  local exclude_sub="${2:-}"
  node - "${WORK_DIR}" "${active_rel}" "${exclude_sub}" << 'NODE_EOF'
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const [workDir, targetRel, excludeSub] = process.argv.slice(2);
const gitArgs = ['-C', workDir, 'status', '--porcelain', '-uall', '--', targetRel];
if (excludeSub) gitArgs.push(`:(exclude)${excludeSub}`);
const statusOut = execFileSync('git', gitArgs, { encoding: 'utf8' });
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

resolve_template_dir() {
  local tpl="${WORK_DIR}/shared/templates"
  if [ ! -d "${tpl}" ] && [ -d "${REPO_ROOT}/templates/super-docs-skeleton/shared/templates" ]; then
    tpl="${REPO_ROOT}/templates/super-docs-skeleton/shared/templates"
  fi
  printf '%s' "${tpl}"
}

scaffold_project_files() {
  local proj="$1"
  local proj_dir="${WORK_DIR}/projects/${proj}"
  local tpl_dir
  tpl_dir="$(resolve_template_dir)"
  mkdir -p "${proj_dir}/crews"
  [ -f "${proj_dir}/crews/.gitkeep" ] || touch "${proj_dir}/crews/.gitkeep"
  for fname in northstar.md manifesto.md geometry.md; do
    if [ ! -f "${proj_dir}/${fname}" ]; then
      if [ -f "${tpl_dir}/${fname}" ]; then
        sed -e "s/<project>/${proj}/g" -e "s/<slug>/${proj}/g" "${tpl_dir}/${fname}" > "${proj_dir}/${fname}"
      elif [ -f "${REPO_ROOT}/templates/super-docs-skeleton/shared/templates/${fname}" ]; then
        sed -e "s/<project>/${proj}/g" -e "s/<slug>/${proj}/g" "${REPO_ROOT}/templates/super-docs-skeleton/shared/templates/${fname}" > "${proj_dir}/${fname}"
      fi
    fi
  done
}

case "${CMD}" in
  project-path)
    ensure_clone
    printf '%s/projects/%s\n' "${WORK_DIR}" "${PROJECT_SLUG}"
    ;;

  project-sync)
    AUTOSTASH=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --autostash) AUTOSTASH=1; shift ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    sync_repo "${AUTOSTASH}"
    echo "[super-docs] Synced ${WORK_DIR}/projects/${PROJECT_SLUG}"
    ;;

  project-hydrate)
    AUTOSTASH=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --autostash) AUTOSTASH=1; shift ;;
        --no-live)   shift ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    sync_repo "${AUTOSTASH}"

    node - "${WORK_DIR}" "${PROJECT_SLUG}" "${RAW_REPO}" << 'NODE_EOF'
const fs = require('node:fs');
const path = require('node:path');

const [workDir, projSlug, rawRepo] = process.argv.slice(2);
const projDir = path.join(workDir, 'projects', projSlug);
const sharedPlaybook = path.join(workDir, 'shared', 'PLAYBOOK.md');

console.log(`========================================================================`);
console.log(` PROJECT HYDRATE: ${projSlug} (repo: ${rawRepo})`);
console.log(` Local path: ${projDir}`);
console.log(`========================================================================\n`);

console.log(`--- [1] SHARED ROSTER PLAYBOOK: shared/PLAYBOOK.md ---`);
if (fs.existsSync(sharedPlaybook)) {
  console.log(fs.readFileSync(sharedPlaybook, 'utf8').trimEnd());
} else {
  console.log('(shared/PLAYBOOK.md not found)');
}
console.log('');

if (!fs.existsSync(projDir)) {
  console.log(`--- [2] PROJECT FOLDER: projects/${projSlug}/ (NOT FOUND) ---`);
  console.log(`Run './scripts/super-docs.sh project-scaffold ${projSlug}' to create starter stubs.`);
  process.exit(0);
}

const canonicalOrder = ['northstar.md', 'manifesto.md', 'geometry.md'];
const entries = fs.readdirSync(projDir, { withFileTypes: true });
const topFiles = entries
  .filter((e) => e.isFile() && !e.name.startsWith('.'))
  .map((e) => ({ rel: e.name, full: path.join(projDir, e.name) }))
  .sort((a, b) => {
    const ia = canonicalOrder.indexOf(a.rel);
    const ib = canonicalOrder.indexOf(b.rel);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.rel.localeCompare(b.rel);
  });

console.log(`--- [2] PROJECT DOCS: projects/${projSlug}/ (${topFiles.length} file(s)) ---`);
for (const f of topFiles) {
  console.log(`\n### FILE: projects/${projSlug}/${f.rel}`);
  const buf = fs.readFileSync(f.full);
  console.log(buf.includes(0) ? `(binary file skipped: ${buf.length} bytes)` : buf.toString('utf8').trimEnd());
}
console.log('');

const crewsRoot = path.join(projDir, 'crews');
const crewSlugs = fs.existsSync(crewsRoot)
  ? fs.readdirSync(crewsRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort()
  : [];

console.log(`--- [3] PROJECT CREWS: projects/${projSlug}/crews/ (${crewSlugs.length} crew(s)) ---`);
if (crewSlugs.length === 0) {
  console.log('(no crews scaffolded yet — run ./scripts/super-docs.sh --project <project> scaffold <crew-slug>)');
} else {
  for (const c of crewSlugs) {
    const cDir = path.join(crewsRoot, c);
    const docs = fs.readdirSync(cDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.md'))
      .map((e) => e.name)
      .sort();
    console.log(`- ${c}: ${docs.join(', ') || '(empty)'}`);
  }
}
console.log('');
NODE_EOF
    ;;

  project-save)
    MSG="${1:?Usage: super-docs.sh project-save <project> \"<commit-summary>\"}"
    ensure_clone
    PROJ_REL="projects/${PROJECT_SLUG}"
    if [ ! -d "${WORK_DIR}/${PROJ_REL}" ]; then
      echo "ERROR: Project directory '${WORK_DIR}/${PROJ_REL}' does not exist." >&2
      exit 1
    fi
    scan_docs_secrets "${PROJ_REL}" "${PROJ_REL}/crews"
    git -C "${WORK_DIR}" add -A -- "${PROJ_REL}" ":(exclude)${PROJ_REL}/crews"
    if git -C "${WORK_DIR}" diff --cached --quiet -- "${PROJ_REL}" ":(exclude)${PROJ_REL}/crews"; then
      echo "[super-docs] No project-level changes in ${PROJ_REL} to commit."
      exit 0
    fi
    git -C "${WORK_DIR}" commit -m "super(project/${PROJECT_SLUG}): ${MSG}" -- "${PROJ_REL}" ":(exclude)${PROJ_REL}/crews" >/dev/null
    push_with_retry "${PROJ_REL}"
    echo "[super-docs] Committed and pushed ${PROJ_REL} ('super(project/${PROJECT_SLUG}): ${MSG}')."
    ;;

  project-scaffold)
    NO_PUSH=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --no-push) NO_PUSH=1; shift ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    sync_repo 0
    PROJ_REL="projects/${PROJECT_SLUG}"
    scaffold_project_files "${PROJECT_SLUG}"
    git -C "${WORK_DIR}" add -A -- "${PROJ_REL}"
    if git -C "${WORK_DIR}" diff --cached --quiet -- "${PROJ_REL}"; then
      echo "[super-docs] Project folder '${PROJ_REL}' is already scaffolded."
      exit 0
    fi
    git -C "${WORK_DIR}" commit -m "super(project/${PROJECT_SLUG}): scaffold project docs from templates" -- "${PROJ_REL}" >/dev/null
    if [ "${NO_PUSH}" != "1" ]; then
      push_with_retry "${PROJ_REL}"
      echo "[super-docs] Scaffolded and pushed ${PROJ_REL}."
    else
      echo "[super-docs] Scaffolded ${PROJ_REL} locally (--no-push)."
    fi
    ;;

  path)
    while [ $# -gt 0 ]; do
      case "$1" in
        --project) PROJECT_SLUG="${2:?Missing value for --project}"; validate_slug "project slug" "${PROJECT_SLUG}"; shift 2 ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    ensure_clone
    ACTIVE_REL="$(resolve_active_rel)"
    printf '%s/%s\n' "${WORK_DIR}" "${ACTIVE_REL}"
    ;;

  sync)
    AUTOSTASH=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --autostash) AUTOSTASH=1; shift ;;
        --project)   PROJECT_SLUG="${2:?Missing value for --project}"; validate_slug "project slug" "${PROJECT_SLUG}"; shift 2 ;;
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
        --project)   PROJECT_SLUG="${2:?Missing value for --project}"; validate_slug "project slug" "${PROJECT_SLUG}"; shift 2 ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    sync_repo "${AUTOSTASH}"
    ACTIVE_REL="$(resolve_active_rel)"
    DETECTED_PROJ="$(detect_project_for_crew)"

    node - "${WORK_DIR}" "${SLUG}" "${RAW_REPO}" "${ACTIVE_REL}" "${DETECTED_PROJ}" << 'NODE_EOF'
const fs = require('node:fs');
const path = require('node:path');

const [workDir, slug, rawRepo, activeRel, projectSlug] = process.argv.slice(2);
const crewDir = path.join(workDir, activeRel);
const sharedPlaybook = path.join(workDir, 'shared', 'PLAYBOOK.md');

console.log(`========================================================================`);
console.log(` SUPER HYDRATE: ${slug}${projectSlug ? ` (project: ${projectSlug})` : ''} (repo: ${rawRepo})`);
console.log(` Local path: ${crewDir}`);
console.log(`========================================================================\n`);

console.log(`--- [1] SHARED ROSTER PLAYBOOK: shared/PLAYBOOK.md ---`);
if (fs.existsSync(sharedPlaybook)) {
  console.log(fs.readFileSync(sharedPlaybook, 'utf8').trimEnd());
} else {
  console.log('(shared/PLAYBOOK.md not found)');
}
console.log('');

let sectionIdx = 2;
if (projectSlug) {
  const projDir = path.join(workDir, 'projects', projectSlug);
  const projOrder = ['northstar.md', 'manifesto.md', 'geometry.md'];
  const projFiles = fs.existsSync(projDir)
    ? fs.readdirSync(projDir, { withFileTypes: true })
        .filter((e) => e.isFile() && !e.name.startsWith('.'))
        .map((e) => ({ rel: e.name, full: path.join(projDir, e.name) }))
        .sort((a, b) => {
          const ia = projOrder.indexOf(a.rel);
          const ib = projOrder.indexOf(b.rel);
          if (ia !== -1 && ib !== -1) return ia - ib;
          if (ia !== -1) return -1;
          if (ib !== -1) return 1;
          return a.rel.localeCompare(b.rel);
        })
    : [];
  console.log(`--- [${sectionIdx}] PROJECT CONSTITUTION & GEOMETRY: projects/${projectSlug}/ (${projFiles.length} file(s)) ---`);
  for (const f of projFiles) {
    console.log(`\n### FILE: projects/${projectSlug}/${f.rel}`);
    const buf = fs.readFileSync(f.full);
    console.log(buf.includes(0) ? `(binary file skipped: ${buf.length} bytes)` : buf.toString('utf8').trimEnd());
  }
  console.log('');
  sectionIdx += 1;
}

if (!fs.existsSync(crewDir)) {
  console.log(`--- [${sectionIdx}] CREW FOLDER: ${activeRel}/ (NOT FOUND) ---`);
  console.log(`Run './scripts/super-docs.sh${projectSlug ? ` --project ${projectSlug}` : ''} scaffold ${slug}' to create starter stubs from shared/templates/.`);
  process.exit(0);
}

const canonicalOrder = [
  'charter.md',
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

console.log(`--- [${sectionIdx}] ENTIRE CREW FOLDER: ${activeRel}/ (${allFiles.length} file(s)) ---`);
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
      echo "--- [LIVE] DISPATCH ORDERBOOK & RECENT PROGRESS (${SLUG}) ---"
      "${SCRIPT_DIR}/dispatch.sh" list "${SLUG}" --limit 10 2>/dev/null || echo "(dispatch orderbook unavailable)"
      echo ""
      "${SCRIPT_DIR}/dispatch.sh" feed "${SLUG}" --limit 5 2>/dev/null || echo "(dispatch progress feed unavailable)"
      echo ""
      echo "--- [LIVE] CC CREW STATUS (${SLUG}) ---"
      "${SCRIPT_DIR}/wait-for-claude.sh" "${SLUG}" --state 2>/dev/null || echo "(crew status unavailable)"
      echo ""
    fi
    ;;

  save)
    MSG=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --project) PROJECT_SLUG="${2:?Missing value for --project}"; validate_slug "project slug" "${PROJECT_SLUG}"; shift 2 ;;
        *)
          if [ -z "${MSG}" ]; then
            MSG="$1"; shift
          else
            echo "ERROR: Unexpected argument: $1" >&2; exit 2
          fi
          ;;
      esac
    done
    if [ -z "${MSG}" ]; then
      echo 'Usage: super-docs.sh [--project <project>] save <slug> "<commit-summary>"' >&2
      exit 2
    fi
    ensure_clone
    ACTIVE_REL="$(resolve_active_rel)"
    if [ ! -d "${WORK_DIR}/${ACTIVE_REL}" ]; then
      echo "ERROR: Crew directory '${WORK_DIR}/${ACTIVE_REL}' does not exist." >&2
      exit 1
    fi
    scan_docs_secrets "${ACTIVE_REL}"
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
        --project) PROJECT_SLUG="${2:?Missing value for --project}"; validate_slug "project slug" "${PROJECT_SLUG}"; shift 2 ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    sync_repo 0
    DETECTED_PROJ="$(detect_project_for_crew)"
    ACTIVE_REL="$(resolve_active_rel)"
    TARGET_DIR="${WORK_DIR}/${ACTIVE_REL}"
    mkdir -p "${TARGET_DIR}/notes"
    [ -f "${TARGET_DIR}/notes/.gitkeep" ] || touch "${TARGET_DIR}/notes/.gitkeep"

    TPL_DIR="$(resolve_template_dir)"
    FALLBACK_TPL="${REPO_ROOT}/templates/super-docs-skeleton/shared/templates"

    if [ -n "${DETECTED_PROJ}" ]; then
      scaffold_project_files "${DETECTED_PROJ}"
      CREW_TEMPLATES=(charter.md BRIEF.md PLAYBOOK_local.md HANDOFF.md DECISIONS.md)
    else
      CREW_TEMPLATES=(northstar.md manifesto.md charter.md BRIEF.md PLAYBOOK_local.md HANDOFF.md DECISIONS.md)
    fi

    for fname in "${CREW_TEMPLATES[@]}"; do
      if [ ! -f "${TARGET_DIR}/${fname}" ]; then
        if [ -f "${TPL_DIR}/${fname}" ]; then
          sed "s/<slug>/${SLUG}/g" "${TPL_DIR}/${fname}" > "${TARGET_DIR}/${fname}"
        elif [ -f "${FALLBACK_TPL}/${fname}" ]; then
          sed "s/<slug>/${SLUG}/g" "${FALLBACK_TPL}/${fname}" > "${TARGET_DIR}/${fname}"
        fi
      fi
    done

    if [ -n "${DETECTED_PROJ}" ]; then
      for pfile in northstar.md manifesto.md geometry.md crews/.gitkeep; do
        if [ -f "${WORK_DIR}/projects/${DETECTED_PROJ}/${pfile}" ]; then
          git -C "${WORK_DIR}" add -- "projects/${DETECTED_PROJ}/${pfile}" >/dev/null 2>&1 || true
        fi
      done
      git -C "${WORK_DIR}" add -A -- "${ACTIVE_REL}"
      if git -C "${WORK_DIR}" diff --cached --quiet; then
        echo "[super-docs] Crew folder '${ACTIVE_REL}' is already scaffolded."
        exit 0
      fi
      git -C "${WORK_DIR}" commit -m "super(${SLUG}): scaffold crew docs under project/${DETECTED_PROJ}" >/dev/null
    else
      git -C "${WORK_DIR}" add -A -- "${ACTIVE_REL}"
      if git -C "${WORK_DIR}" diff --cached --quiet -- "${ACTIVE_REL}"; then
        echo "[super-docs] Crew folder '${ACTIVE_REL}' is already scaffolded."
        exit 0
      fi
      git -C "${WORK_DIR}" commit -m "super(${SLUG}): scaffold crew docs from templates" -- "${ACTIVE_REL}" >/dev/null
    fi

    if [ "${NO_PUSH}" != "1" ]; then
      push_with_retry "${ACTIVE_REL}"
      echo "[super-docs] Scaffolded and pushed ${ACTIVE_REL}."
    else
      echo "[super-docs] Scaffolded ${ACTIVE_REL} locally (--no-push)."
    fi
    ;;

  *)
    echo "ERROR: Unknown command '${CMD}'. Expected: path, sync, hydrate, save, scaffold, project-path, project-sync, project-hydrate, project-save, project-scaffold" >&2
    exit 2
    ;;
esac
