/**
 * Direct Railway GraphQL API + Cloudflare Tunnel Provisioning & Live Cost Tracking
 * for CC Dispatch (zero-secret, Workers-compatible pure fetch).
 *
 * Capabilities:
 *  1. getFleetRailwayUsage(env)     — Queries Railway GraphQL `usage` + `estimatedUsage`
 *     for all `rw-*` worker projects in the org's workspace and computes live USD spend
 *     & projected full-month cost (5-minute in-memory cache per Worker isolate).
 *  2. provisionCloudflareTunnel(env, slug) — Idempotently creates/configures Cloudflare
 *     Tunnel `rw-<slug>`, ingress -> http://127.0.0.1:8080, proxied CNAME, and returns
 *     CF_TUNNEL_TOKEN.
 *  3. provisionRailwayWorker(env, opts) — Idempotently creates Railway project `rw-<slug>`,
 *     `worker` service, `/workspace` persistent volume, runtime env vars, GHCR container
 *     image source, and triggers `serviceInstanceDeployV2`.
 */

const RAILWAY_GRAPHQL_URL = 'https://backboard.railway.com/graphql/v2';
const CF_API_BASE = 'https://api.cloudflare.com/client/v4';
const USAGE_CACHE_TTL_MS = 5 * 60 * 1000;
const USAGE_MEASUREMENTS = ['MEMORY_USAGE_GB', 'CPU_USAGE', 'NETWORK_TX_GB', 'DISK_USAGE_GB'];

// Standard Railway metered rates (USD per unit returned by GraphQL usage/estimatedUsage)
export const RAILWAY_RATES = {
  MEMORY_USAGE_GB: 0.000231,          // $10 / GB / month (per GB-minute)
  CPU_USAGE: 0.000463,                // $20 / vCPU / month (per vCPU-minute)
  NETWORK_TX_GB: 0.05,                // $0.05 / GB egress
  DISK_USAGE_GB: 0.15 / 43200,        // $0.15 / GB / month (per GB-minute)
};

let usageCache = { key: '', fetchedAtMs: 0, data: null };

export function resetRailwayUsageCache() {
  usageCache = { key: '', fetchedAtMs: 0, data: null };
}

function roundUsd(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

export function cleanToken(raw) {
  return String(raw || '').trim().replace(/^Bearer\s+/i, '');
}

export function defaultWorkerImage(env = {}) {
  const configured = String(env.RAILWAY_WORKER_IMAGE || '').trim();
  if (configured) return configured;
  const org = String(env.ORG_NAME || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');
  return org ? `ghcr.io/${org}/cc-railway-worker:latest` : 'ghcr.io/2ndcortex-labs/cc-railway-worker:latest';
}

export function calculateRailwayCosts(items = [], valueField = 'value') {
  let memoryUsd = 0;
  let cpuUsd = 0;
  let networkUsd = 0;
  let diskUsd = 0;

  for (const row of Array.isArray(items) ? items : []) {
    const m = String(row?.measurement || '');
    const v = Number(row?.[valueField] || 0);
    if (!Number.isFinite(v) || v <= 0) continue;
    if (m === 'MEMORY_USAGE_GB') memoryUsd += v * RAILWAY_RATES.MEMORY_USAGE_GB;
    else if (m === 'CPU_USAGE') cpuUsd += v * RAILWAY_RATES.CPU_USAGE;
    else if (m === 'NETWORK_TX_GB') networkUsd += v * RAILWAY_RATES.NETWORK_TX_GB;
    else if (m === 'DISK_USAGE_GB') diskUsd += v * RAILWAY_RATES.DISK_USAGE_GB;
  }

  const rawTotal = memoryUsd + cpuUsd + networkUsd + diskUsd;
  return {
    rawTotal,
    totalUsd: roundUsd(rawTotal),
    breakdown: {
      memoryUsd: roundUsd(memoryUsd),
      cpuUsd: roundUsd(cpuUsd),
      networkUsd: roundUsd(networkUsd),
      diskUsd: roundUsd(diskUsd),
    },
  };
}

export async function railwayGraphQL(apiToken, query, variables = {}, timeoutMs = 10000) {
  const token = cleanToken(apiToken);
  if (!token) throw new Error('RAILWAY_API_TOKEN is not configured.');

  const res = await fetch(RAILWAY_GRAPHQL_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  if (!res.ok) {
    const msg = data?.errors?.map((e) => e.message).join('; ') || `Railway GraphQL HTTP ${res.status}`;
    throw new Error(msg);
  }
  if (Array.isArray(data?.errors) && data.errors.length) {
    throw new Error(data.errors.map((e) => e.message).join('; '));
  }
  return data?.data || {};
}

const WORKSPACES_QUERY = `
  query ListWorkspacesAndProjects {
    me {
      workspaces {
        id
        name
        projects {
          edges {
            node {
              id
              name
              environments {
                edges {
                  node {
                    id
                    name
                  }
                }
              }
              services {
                edges {
                  node {
                    id
                    name
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`;

const PROJECT_USAGE_QUERY = `
  query ProjectUsage($projectId: String!, $measurements: [MetricMeasurement!]!) {
    usage(projectId: $projectId, measurements: $measurements) {
      measurement
      value
    }
    estimatedUsage(projectId: $projectId, measurements: $measurements) {
      measurement
      estimatedValue
    }
  }
`;

function pickWorkspace(workspaces, env = {}) {
  const list = Array.isArray(workspaces) ? workspaces : [];
  if (!list.length) return null;
  const preferredId = String(env.RAILWAY_WORKSPACE_ID || '').trim();
  if (preferredId) {
    const byId = list.find((w) => w.id === preferredId);
    if (byId) return byId;
  }
  const org = String(env.ORG_NAME || '').trim().toLowerCase();
  if (org) {
    const byName = list.find((w) => String(w.name || '').toLowerCase().includes(org));
    if (byName) return byName;
  }
  return list[0];
}

const RESERVED_BUS_NAMES = new Set(['cc-dispatch', 'cc-orchestrations']);

export function parseBusProjectSlug(name = '') {
  const n = String(name || '').trim();
  if (!n || RESERVED_BUS_NAMES.has(n)) return '';
  if (n.startsWith('cc-')) return n.slice(3);
  if (n.startsWith('rw-')) return n.slice(3);
  return '';
}

export async function getFleetRailwayUsage(env = {}, { forceFresh = false, nowMs = Date.now() } = {}) {
  const token = cleanToken(env.RAILWAY_API_TOKEN);
  if (!token) {
    return { enabled: false, error: '', bySlug: {} };
  }

  const cacheKey = `${env.ORG_NAME || ''}:${env.RAILWAY_WORKSPACE_ID || ''}`;
  if (!forceFresh && usageCache.data && usageCache.key === cacheKey && (nowMs - usageCache.fetchedAtMs) < USAGE_CACHE_TTL_MS) {
    return usageCache.data;
  }

  const wsData = await railwayGraphQL(token, WORKSPACES_QUERY, {}, 8000);
  const ws = pickWorkspace(wsData?.me?.workspaces, env);
  if (!ws) {
    return { enabled: true, workspaceId: '', workspaceName: '', fetchedAt: new Date(nowMs).toISOString(), currentUsd: 0, estimatedUsd: 0, bySlug: {} };
  }

  const projectsBySlug = new Map();
  for (const e of ws.projects?.edges || []) {
    const p = e?.node;
    const slug = parseBusProjectSlug(p?.name);
    if (!slug) continue;
    // Prefer cc-<slug> over legacy rw-<slug> if both exist
    if (!projectsBySlug.has(slug) || p.name.startsWith('cc-')) {
      projectsBySlug.set(slug, p);
    }
  }
  const projects = [...projectsBySlug.values()].slice(0, 25);

  let rawFleetCurrent = 0;
  let rawFleetEstimated = 0;
  let rawMem = 0;
  let rawCpu = 0;
  let rawNet = 0;
  let rawDisk = 0;
  let rawEstMem = 0;
  let rawEstCpu = 0;
  let rawEstNet = 0;
  let rawEstDisk = 0;
  const bySlug = {};

  const results = await Promise.all(projects.map(async (proj) => {
    const slug = parseBusProjectSlug(proj.name);
    try {
      const u = await railwayGraphQL(token, PROJECT_USAGE_QUERY, {
        projectId: proj.id,
        measurements: USAGE_MEASUREMENTS,
      }, 7000);
      const cur = calculateRailwayCosts(u.usage, 'value');
      const est = calculateRailwayCosts(u.estimatedUsage, 'estimatedValue');
      const svc = (proj.services?.edges || []).map((e) => e?.node).find((s) => s && s.name === 'worker')
        || (proj.services?.edges || [])[0]?.node
        || null;
      return {
        slug,
        ok: true,
        projectId: proj.id,
        serviceId: svc?.id || '',
        cur,
        est,
      };
    } catch {
      return { slug, ok: false, projectId: proj.id };
    }
  }));

  for (const r of results) {
    if (!r.ok) continue;
    rawFleetCurrent += r.cur.rawTotal;
    rawFleetEstimated += r.est.rawTotal;
    rawMem += r.cur.breakdown.memoryUsd;
    rawCpu += r.cur.breakdown.cpuUsd;
    rawNet += r.cur.breakdown.networkUsd;
    rawDisk += r.cur.breakdown.diskUsd;
    rawEstMem += r.est.breakdown.memoryUsd;
    rawEstCpu += r.est.breakdown.cpuUsd;
    rawEstNet += r.est.breakdown.networkUsd;
    rawEstDisk += r.est.breakdown.diskUsd;

    bySlug[r.slug] = {
      projectId: r.projectId,
      serviceId: r.serviceId,
      currentUsd: r.cur.totalUsd,
      estimatedUsd: r.est.totalUsd,
      breakdown: r.cur.breakdown,
      estimatedBreakdown: r.est.breakdown,
      dashboardUrl: `https://railway.com/project/${r.projectId}`,
    };
  }

  const summary = {
    enabled: true,
    workspaceId: ws.id,
    workspaceName: ws.name || '',
    workerProjectCount: projects.length,
    fetchedAt: new Date(nowMs).toISOString(),
    currentUsd: roundUsd(rawFleetCurrent),
    estimatedUsd: roundUsd(rawFleetEstimated),
    breakdown: {
      memoryUsd: roundUsd(rawMem),
      cpuUsd: roundUsd(rawCpu),
      networkUsd: roundUsd(rawNet),
      diskUsd: roundUsd(rawDisk),
    },
    estimatedBreakdown: {
      memoryUsd: roundUsd(rawEstMem),
      cpuUsd: roundUsd(rawEstCpu),
      networkUsd: roundUsd(rawEstNet),
      diskUsd: roundUsd(rawEstDisk),
    },
    bySlug,
  };

  usageCache = { key: cacheKey, fetchedAtMs: nowMs, data: summary };
  return summary;
}

async function cfRequest(apiToken, path, method = 'GET', body = undefined, timeoutMs = 10000) {
  const token = cleanToken(apiToken);
  const init = {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${CF_API_BASE}${path}`, init);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok || !data?.success) {
    const errMsg = data?.errors?.map((e) => e.message).join('; ') || `Cloudflare API HTTP ${res.status}`;
    throw new Error(errMsg);
  }
  return data.result;
}

function randomBase64Secret(byteLen = 32) {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

export async function provisionCloudflareTunnel(env, slug) {
  const accountId = String(env.CF_ACCOUNT_ID || '').trim();
  const zoneId = String(env.CF_ZONE_ID || '').trim();
  const apiToken = cleanToken(env.CF_API_TOKEN);
  const domain = String(env.CF_DOMAIN || '').trim().replace(/^\*\./, '');

  if (!accountId || !zoneId || !apiToken || !domain) {
    throw new Error('Cloudflare provisioning requires CF_ACCOUNT_ID, CF_ZONE_ID, CF_API_TOKEN, and CF_DOMAIN.');
  }

  let tunnelName = `cc-${slug}`;
  const legacyTunnelName = `rw-${slug}`;
  const hostname = `${slug}.${domain}`;
  const previewHostname = `${slug}-preview.${domain}`;

  // 1. Reuse existing active cc-<slug> (or legacy rw-<slug>) tunnel, or create new cc-<slug>
  const existingCc = await cfRequest(
    apiToken,
    `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel?name=${encodeURIComponent(tunnelName)}&is_deleted=false`
  );
  let tunnelId = Array.isArray(existingCc) && existingCc[0]?.id ? existingCc[0].id : '';
  if (!tunnelId) {
    const existingLegacy = await cfRequest(
      apiToken,
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel?name=${encodeURIComponent(legacyTunnelName)}&is_deleted=false`
    );
    if (Array.isArray(existingLegacy) && existingLegacy[0]?.id) {
      tunnelId = existingLegacy[0].id;
      tunnelName = legacyTunnelName;
    }
  }
  const existed = Boolean(tunnelId);

  if (!tunnelId) {
    const created = await cfRequest(
      apiToken,
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel`,
      'POST',
      {
        name: tunnelName,
        tunnel_secret: randomBase64Secret(32),
        config_src: 'cloudflare',
      }
    );
    tunnelId = created?.id || '';
    if (!tunnelId) throw new Error('Cloudflare Tunnel creation succeeded without returning a tunnel ID.');
  }

  // 2. Configure dual-hostname ingress: primary gateway (:8080) + isolated preview server (:8081)
  await cfRequest(
    apiToken,
    `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/configurations`,
    'PUT',
    {
      config: {
        ingress: [
          { hostname, service: 'http://127.0.0.1:8080' },
          { hostname: previewHostname, service: 'http://127.0.0.1:8081' },
          { service: 'http_status:404' },
        ],
      },
    }
  );

  // 3. Upsert proxied CNAME records for both primary and preview hostnames
  const upsertCname = async (host) => {
    const existingDns = await cfRequest(
      apiToken,
      `/zones/${encodeURIComponent(zoneId)}/dns_records?type=CNAME&name=${encodeURIComponent(host)}`
    );
    const dnsRecordId = Array.isArray(existingDns) && existingDns[0]?.id ? existingDns[0].id : '';
    const dnsPayload = {
      type: 'CNAME',
      name: host,
      content: `${tunnelId}.cfargotunnel.com`,
      proxied: true,
    };
    if (dnsRecordId) {
      await cfRequest(
        apiToken,
        `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(dnsRecordId)}`,
        'PUT',
        dnsPayload
      );
    } else {
      await cfRequest(
        apiToken,
        `/zones/${encodeURIComponent(zoneId)}/dns_records`,
        'POST',
        dnsPayload
      );
    }
  };
  await upsertCname(hostname);
  await upsertCname(previewHostname);

  // 4. Fetch Tunnel token
  const tunnelToken = await cfRequest(
    apiToken,
    `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/token`
  );
  if (!tunnelToken || typeof tunnelToken !== 'string') {
    throw new Error('Failed to fetch Cloudflare Tunnel token.');
  }

  return { tunnelId, tunnelName, hostname, previewHostname, tunnelToken, existed };
}

const PROJECT_CREATE_MUTATION = `
  mutation ProjectCreate($input: ProjectCreateInput!) {
    projectCreate(input: $input) {
      id
      name
      environments {
        edges {
          node {
            id
            name
          }
        }
      }
    }
  }
`;

const SERVICE_CREATE_MUTATION = `
  mutation ServiceCreate($input: ServiceCreateInput!) {
    serviceCreate(input: $input) {
      id
      name
    }
  }
`;

const VOLUME_CREATE_MUTATION = `
  mutation VolumeCreate($input: VolumeCreateInput!) {
    volumeCreate(input: $input) {
      id
      name
    }
  }
`;

const VAR_UPSERT_MUTATION = `
  mutation VariableCollectionUpsert($input: VariableCollectionUpsertInput!) {
    variableCollectionUpsert(input: $input)
  }
`;

const SERVICE_INSTANCE_UPDATE_MUTATION = `
  mutation ServiceInstanceUpdate($serviceId: String!, $environmentId: String!, $input: ServiceInstanceUpdateInput!) {
    serviceInstanceUpdate(serviceId: $serviceId, environmentId: $environmentId, input: $input)
  }
`;

const SERVICE_DEPLOY_MUTATION = `
  mutation ServiceInstanceDeployV2($serviceId: String!, $environmentId: String!) {
    serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId)
  }
`;

export async function provisionRailwayWorker(env, {
  slug,
  tunnelToken,
  workerToken,
  workerFlavor = 'corhub',
  billingMode = 'interactive',
  apiKey = '',
  model = '',
  image = '',
}) {
  const railwayToken = cleanToken(env.RAILWAY_API_TOKEN);
  if (!railwayToken) {
    throw new Error('RAILWAY_API_TOKEN secret is not configured on CC Dispatch.');
  }

  const targetName = `cc-${slug}`;
  const legacyTargetName = `rw-${slug}`;
  const containerImage = String(image || '').trim() || defaultWorkerImage(env);

  // 1. Discover workspace & check whether cc-<slug> (or legacy rw-<slug>) already exists
  const wsData = await railwayGraphQL(railwayToken, WORKSPACES_QUERY, {}, 10000);
  const ws = pickWorkspace(wsData?.me?.workspaces, env);
  if (!ws?.id) {
    throw new Error('No Railway workspace found for the configured RAILWAY_API_TOKEN.');
  }

  const allProjects = (ws.projects?.edges || []).map((e) => e?.node).filter(Boolean);
  const existingProject = allProjects.find((p) => p.name === targetName)
    || allProjects.find((p) => p.name === legacyTargetName);

  let projectId = existingProject?.id || '';
  let envEdges = existingProject?.environments?.edges || [];
  let svcEdges = existingProject?.services?.edges || [];
  const existed = Boolean(projectId);

  if (!projectId) {
    const created = await railwayGraphQL(railwayToken, PROJECT_CREATE_MUTATION, {
      input: {
        name: targetName,
        workspaceId: ws.id,
        defaultEnvironmentName: 'production',
      },
    }, 12000);
    const proj = created?.projectCreate;
    if (!proj?.id) throw new Error('Railway projectCreate did not return a project ID.');
    projectId = proj.id;
    envEdges = proj.environments?.edges || [];
  }

  const envNode = envEdges.map((e) => e?.node).find((e) => e && e.name === 'production')
    || envEdges[0]?.node;
  if (!envNode?.id) {
    throw new Error(`Could not resolve production environment ID for Railway project '${targetName}'.`);
  }
  const environmentId = envNode.id;

  // 2. Reuse or create `worker` service (without triggering deploy yet)
  let serviceNode = svcEdges.map((e) => e?.node).find((s) => s && s.name === 'worker')
    || svcEdges[0]?.node
    || null;
  let serviceId = serviceNode?.id || '';

  if (!serviceId) {
    const createdSvc = await railwayGraphQL(railwayToken, SERVICE_CREATE_MUTATION, {
      input: {
        projectId,
        environmentId,
        name: 'worker',
      },
    }, 10000);
    serviceId = createdSvc?.serviceCreate?.id || '';
    if (!serviceId) throw new Error('Railway serviceCreate did not return a service ID.');
  }

  // 3. Attach persistent /workspace volume before first deploy (idempotent if already attached)
  let volumeAttached = false;
  try {
    await railwayGraphQL(railwayToken, VOLUME_CREATE_MUTATION, {
      input: {
        projectId,
        environmentId,
        serviceId,
        mountPath: '/workspace',
      },
    }, 10000);
    volumeAttached = true;
  } catch (err) {
    const msg = String(err?.message || '');
    if (!/already|exists|mount/i.test(msg)) {
      throw err;
    }
    volumeAttached = true;
  }

  // 4. Upsert runtime environment variables (skipDeploys: true so image + volume land together)
  const rawFlavor = String(workerFlavor || 'roadwork').trim().toLowerCase();
  const cleanFlavor = (rawFlavor === 'bare' || rawFlavor === 'solo' || rawFlavor === 'express') ? 'bare' : 'corhub';
  const variables = {
    PROJECT_SLUG: slug,
    WORKER_FLAVOR: cleanFlavor,
    MCP_BEARER_TOKEN: workerToken,
    CF_TUNNEL_TOKEN: tunnelToken,
  };
  const rosterName = String(env.ROSTER_NAME || env.ORG_NAME || '').trim();
  const superRuntimeRepo = String(env.SUPER_RUNTIME_REPO || env.CHAUF_RUNTIME_REPO || '').trim();
  const superDocsRepo = String(env.SUPER_DOCS_REPO || env.CHAUF_DOCS_REPO || '').trim();
  if (rosterName) {
    variables.ROSTER_NAME = rosterName;
    variables.ORG_NAME = rosterName;
  }
  if (env.CF_DOMAIN) variables.CF_DOMAIN = String(env.CF_DOMAIN).trim().replace(/^\*\./, '');
  if (env.GCP_PROJECT_ID) variables.GCP_PROJECT_ID = String(env.GCP_PROJECT_ID).trim();
  if (superRuntimeRepo) variables.SUPER_RUNTIME_REPO = superRuntimeRepo;
  if (superDocsRepo) variables.SUPER_DOCS_REPO = superDocsRepo;

  const cleanApiKey = String(apiKey || '').trim();
  const cleanModel = String(model || '').trim();
  if (billingMode === 'anthropic-api') {
    if (!cleanApiKey) throw new Error('Anthropic API Key is required when billingMode is anthropic-api.');
    variables.ANTHROPIC_API_KEY = cleanApiKey;
    if (cleanModel) variables.ANTHROPIC_DEFAULT_SONNET_MODEL = cleanModel;
  } else if (billingMode === 'openrouter') {
    if (!cleanApiKey) throw new Error('OpenRouter API Key is required when billingMode is openrouter.');
    variables.ANTHROPIC_BASE_URL = 'https://openrouter.ai/api';
    variables.ANTHROPIC_AUTH_TOKEN = cleanApiKey;
    variables.ANTHROPIC_API_KEY = '';
    if (cleanModel) variables.ANTHROPIC_DEFAULT_SONNET_MODEL = cleanModel;
  }

  await railwayGraphQL(railwayToken, VAR_UPSERT_MUTATION, {
    input: {
      projectId,
      environmentId,
      serviceId,
      skipDeploys: true,
      variables,
    },
  }, 10000);

  // 5. Point service instance at the pre-built GHCR worker image (with optional registry auth)
  const updateInput = {
    source: { image: containerImage },
    restartPolicyType: 'ON_FAILURE',
    restartPolicyMaxRetries: 10,
  };
  const ghcrToken = cleanToken(env.GHCR_TOKEN);
  if (ghcrToken) {
    updateInput.registryCredentials = {
      username: String(env.GHCR_USERNAME || env.ORG_NAME || 'github').trim(),
      password: ghcrToken,
    };
  }

  await railwayGraphQL(railwayToken, SERVICE_INSTANCE_UPDATE_MUTATION, {
    serviceId,
    environmentId,
    input: updateInput,
  }, 10000);

  // 6. Trigger live deployment immediately
  const deployRes = await railwayGraphQL(railwayToken, SERVICE_DEPLOY_MUTATION, {
    serviceId,
    environmentId,
  }, 10000);

  resetRailwayUsageCache();

  return {
    projectId,
    environmentId,
    serviceId,
    image: containerImage,
    volumeAttached,
    deploymentId: deployRes?.serviceInstanceDeployV2 || '',
    projectUrl: `https://railway.com/project/${projectId}`,
    existed,
  };
}
