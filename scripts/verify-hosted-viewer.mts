import { createHash } from 'node:crypto';

const [originArg, expectedRevision] = process.argv.slice(2);
if (process.argv.length !== 4 || !originArg || !expectedRevision) {
  throw new Error('Usage: node scripts/verify-hosted-viewer.mts HTTPS_ORIGIN EXPECTED_REVISION');
}
if (!/^[0-9a-f]{40}$/.test(expectedRevision)) throw new Error('Expected revision must be a full Git commit SHA');

const origin = new URL(originArg);
if (origin.protocol !== 'https:' || origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/') {
  throw new Error('Hosted viewer origin must be a clean HTTPS origin');
}
const delay = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));
async function get(path: string): Promise<Response> {
  const response = await fetch(new URL(path, origin), { signal: AbortSignal.timeout(10_000), redirect: 'manual' });
  if (new URL(response.url).origin !== origin.origin) throw new Error(`Unexpected response origin for ${path}`);
  return response;
}

let manifest: unknown;
let matchedRevision = false;
for (let attempt = 1; attempt <= 12; attempt++) {
  const response = await get('/deployment.json');
  if (response.status === 200) {
    const parsed: unknown = await response.json();
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('deployment.json must contain an object');
    const candidate = parsed as { revision?: unknown };
    if (candidate.revision === expectedRevision) {
      manifest = parsed;
      matchedRevision = true;
      break;
    }
  } else if (response.status !== 404) {
    throw new Error(`deployment.json returned HTTP ${response.status}`);
  }
  if (attempt < 12) await delay(5_000);
}
if (!matchedRevision || typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
  throw new Error(`Hosted viewer did not publish revision ${expectedRevision} within 60 seconds`);
}

const files = (manifest as { files?: unknown }).files;
if (typeof files !== 'object' || files === null || Array.isArray(files)) throw new Error('deployment.json files must be an object');
const entries = Object.entries(files as Record<string, unknown>);
const expectedFiles = new Set(['app.js', 'fixture.js', 'index.html', 'mode.js', 'report.js', 'social-preview.png', 'style.css']);
if ((manifest as { mode?: unknown }).mode !== 'viewer') throw new Error('Hosted deployment is not in viewer mode');
if (entries.length !== expectedFiles.size || entries.some(([name]) => !expectedFiles.has(name))) {
  throw new Error('deployment.json does not contain the exact viewer asset allowlist');
}

for (const [name, rawRecord] of entries) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name === '.' || name === '..') {
    throw new Error(`Unsafe relative asset path in deployment manifest: ${name}`);
  }
  if (typeof rawRecord !== 'object' || rawRecord === null || Array.isArray(rawRecord)) throw new Error(`Invalid manifest record for ${name}`);
  const record = rawRecord as { sha256?: unknown; bytes?: unknown };
  if (typeof record.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(record.sha256) ||
      typeof record.bytes !== 'number' || !Number.isSafeInteger(record.bytes) || record.bytes < 0) {
    throw new Error(`Invalid SHA-256 or byte count for ${name}`);
  }
  const response = await get(`/${encodeURIComponent(name)}`);
  if (response.status !== 200) throw new Error(`Asset ${name} returned HTTP ${response.status}`);
  const content = Buffer.from(await response.arrayBuffer());
  const sha256 = createHash('sha256').update(content).digest('hex');
  if (content.byteLength !== record.bytes || sha256 !== record.sha256) {
    throw new Error(`Hosted asset does not match manifest: ${name}`);
  }
  if (name === 'social-preview.png') {
    if (!response.headers.get('content-type')?.toLowerCase().startsWith('image/png')) throw new Error('social-preview.png did not have an image/png content type');
    if (response.headers.get('x-content-type-options')?.toLowerCase() !== 'nosniff') throw new Error('social-preview.png is missing X-Content-Type-Options: nosniff');
  }
}

console.log(JSON.stringify({ verified: true, revision: expectedRevision, assets: entries.length }));
