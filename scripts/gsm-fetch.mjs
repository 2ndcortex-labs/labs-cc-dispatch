#!/usr/bin/env node
/**
 * Zero-dependency Google Cloud Secret Manager REST fetcher for Node.js >=22.
 * Allows Codex Cloud containers (or any host without `gcloud` installed) to
 * fetch grouped dotenv secrets directly from Secret Manager using a GCP
 * Service Account key in SCL_GCP_SA_KEY_JSON, SCL_GCP_SA_KEY_B64, or
 * GOOGLE_APPLICATION_CREDENTIALS.
 *
 * Usage:
 *   node scripts/gsm-fetch.mjs <gcp-project|-> <secret-1> [secret-2 ...]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function loadServiceAccount(env = process.env) {
  let raw = '';
  if (env.SCL_GCP_SA_KEY_JSON) {
    raw = env.SCL_GCP_SA_KEY_JSON;
  } else if (env.SCL_GCP_SA_KEY_B64) {
    raw = Buffer.from(env.SCL_GCP_SA_KEY_B64.trim(), 'base64').toString('utf8');
  } else if (env.GOOGLE_APPLICATION_CREDENTIALS) {
    raw = fs.readFileSync(env.GOOGLE_APPLICATION_CREDENTIALS, 'utf8');
  } else {
    throw new Error(
      'Set SCL_GCP_SA_KEY_JSON, SCL_GCP_SA_KEY_B64, or GOOGLE_APPLICATION_CREDENTIALS to fetch from Secret Manager without gcloud'
    );
  }

  const sa = JSON.parse(raw);
  if (!sa.client_email || !sa.private_key) {
    throw new Error('Invalid GCP service account JSON: missing client_email or private_key');
  }
  return sa;
}

export function createSignedJwt(sa, nowSec = Math.floor(Date.now() / 1000)) {
  const tokenUri = sa.token_uri || 'https://oauth2.googleapis.com/token';
  const header = { alg: 'RS256', typ: 'JWT' };
  const claimSet = {
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/cloud-platform',
    aud: tokenUri,
    iat: nowSec,
    exp: nowSec + 3600,
  };

  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(claimSet))}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(sa.private_key);
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

export function decodeSecretPayload(apiResponse) {
  const data = apiResponse?.payload?.data;
  if (typeof data !== 'string') {
    throw new Error('Secret Manager response missing payload.data');
  }
  return Buffer.from(data, 'base64').toString('utf8');
}

async function exchangeJwtForToken(sa) {
  const tokenUri = sa.token_uri || 'https://oauth2.googleapis.com/token';
  const assertion = createSignedJwt(sa);
  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  });

  const res = await fetch(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!res.ok) {
    throw new Error(`OAuth2 token exchange failed (${res.status}): ${await res.text()}`);
  }
  const json = await res.json();
  if (!json.access_token) {
    throw new Error('OAuth2 response missing access_token');
  }
  return json.access_token;
}

async function fetchSecretVersion(project, secretName, accessToken) {
  const url = `https://secretmanager.googleapis.com/v1/projects/${encodeURIComponent(project)}/secrets/${encodeURIComponent(secretName)}/versions/latest:access`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (res.status === 403 || res.status === 404) {
    return null;
  }
  if (!res.ok) {
    throw new Error(`Secret Manager access failed for '${secretName}' (${res.status}): ${await res.text()}`);
  }
  return decodeSecretPayload(await res.json());
}

async function main() {
  const [projectArg, ...secretNames] = process.argv.slice(2);
  if (!projectArg || secretNames.length === 0) {
    console.error('Usage: gsm-fetch.mjs <gcp-project|-> <secret-1> [secret-2 ...]');
    process.exit(2);
  }

  const sa = loadServiceAccount(process.env);
  const project = projectArg === '-' ? sa.project_id : projectArg;
  if (!project) {
    throw new Error('GCP project ID required (pass <gcp-project>, set SCL_GCP_PROJECT, or include project_id in service account JSON)');
  }

  const accessToken = await exchangeJwtForToken(sa);
  const outputs = [];
  for (const name of secretNames) {
    if (!name) continue;
    const payload = await fetchSecretVersion(project, name, accessToken);
    if (payload !== null) {
      outputs.push(payload.endsWith('\n') ? payload : `${payload}\n`);
    }
  }

  if (outputs.length === 0) {
    process.exit(1);
  }
  process.stdout.write(outputs.join(''));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`[gsm-fetch] ERROR: ${err.message || err}`);
    process.exit(1);
  });
}
