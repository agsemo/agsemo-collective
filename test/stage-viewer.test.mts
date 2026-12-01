import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readReviewedPurchase, stageViewer, validateRecordedPurchase } from '../scripts/stage-viewer.mts';
import { runScenario } from '../src/scenario.mts';

const inputs = [
  ['web/index.html', '<!doctype html><html><head></head><body><a href="/">Home</a><link rel="stylesheet" href="/style.css"><script src="/app.js" type="module"></script></body></html>'],
  ['web/style.css', 'body { color: black }'],
  ['web/social-preview.png', Buffer.from([137,80,78,71,13,10,26,10])],
  ['dist/web/app.js', "import { x } from './report.js';\nconsole.log(x);"],
  ['dist/web/report.js', "export const x = './fixture.js';"],
  ['dist/web/fixture.js', 'export const x = 1;'],
  ['dist/web/mode.js', "export const mode = 'viewer';"],
] as const;
async function fixtureRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'collective-stage-source-'));
  for (const [path, content] of inputs) {
    const target = join(root, path);
    await mkdir(target.slice(0, target.lastIndexOf('/')), { recursive: true });
    await writeFile(target, content);
  }
  return root;
}

test('stages only the allowlisted browser files with viewer mode and content manifest', async () => {
  const root = await fixtureRoot();
  const parent = await mkdtemp(join(tmpdir(), 'collective-stage-output-'));
  const out = join(parent, 'viewer-dist');
  try {
    const recorded = await runScenario({ seed: 'viewer-stage-test', mode: 'recorded' });
    const manifest = await stageViewer(root, out, 'abc123', 'v1.0.0-alpha.0', recorded);
    const names = (await readdir(out)).sort();
    assert.deepEqual(names, ['app.js', 'deployment.json', 'fixture.js', 'index.html', 'mode.js', 'report.js', 'style.css', 'social-preview.png'].sort());
    const html = await readFile(join(out, 'index.html'), 'utf8');
    assert.match(html, /<meta name="collective-mode" content="viewer">/);
    assert.match(html, /href="\.\/style\.css"/);
    assert.match(html, /src="\.\/app\.js"/);
    assert.match(html, /href="\.\/"/);
    assert.match(html, /http-equiv="Content-Security-Policy"/);
    assert.match(html, /connect-src 'none'/);
    assert.match(html, /name="referrer" content="no-referrer"/);
    assert.ok(html.indexOf('http-equiv="Content-Security-Policy"')<html.indexOf('rel="stylesheet"'));
    assert.equal(manifest.revision, 'abc123');
    assert.equal(manifest.release_tag, 'v1.0.0-alpha.0');
    assert.match(html, /name="collective-release" content="1.0.0-alpha.0"/);
    assert.match(html, /name="collective-revision" content="abc123"/);
    const embedded = html.match(/<script type="application\/json" id="recorded-scenario-report">([\s\S]*?)<\/script>/);
    assert.ok(embedded, 'recorded scenario is embedded as inert JSON');
    assert.deepEqual(JSON.parse(embedded[1]), { source_report: JSON.parse(JSON.stringify(recorded)), purchase_evidence: null, source_hashes: null });
    assert.doesNotMatch(embedded[1], /[<&]/, 'embedded JSON cannot terminate its element or begin markup');
    assert.deepEqual(manifest.report, { run_id: recorded.run_id, data: 'synthetic', network: 'none', mode: 'recorded' });
    await assert.rejects(() => stageViewer(root, join(parent, 'bad-tag'), 'abc123', 'unsafe"tag', recorded), /Invalid viewer release tag/);
    const deployment = JSON.parse(await readFile(join(out, 'deployment.json'), 'utf8'));
    for (const name of names.filter((name) => name !== 'deployment.json')) {
      const content = await readFile(join(out, name));
      assert.equal(deployment.files[name].sha256, createHash('sha256').update(content).digest('hex'));
      assert.equal(deployment.files[name].bytes, content.byteLength);
    }
    await assert.rejects(() => stageViewer(root, out, null, null, recorded), /EEXIST/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(parent, { recursive: true, force: true });
  }
});

test('rejects unapproved browser imports and symlinked inputs', async () => {
  const root = await fixtureRoot();
  const parent = await mkdtemp(join(tmpdir(), 'collective-stage-output-'));
  try {
    await writeFile(join(root, 'dist/web/app.js'), "import '../private.js';");
    await assert.rejects(() => stageViewer(root, join(parent, 'bad-import')), /Unexpected browser import/);
    await writeFile(join(root, 'dist/web/app.js'), 'export const ok = true;');
    await rm(join(root, 'web/style.css'));
    await symlink(join(root, 'dist/web/fixture.js'), join(root, 'web/style.css'));
    await assert.rejects(() => stageViewer(root, join(parent, 'bad-symlink')), /Refusing symlink/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(parent, { recursive: true, force: true });
  }
});

test('rejects external page assets instead of copying their targets', async () => {
  const root = await fixtureRoot();
  const parent = await mkdtemp(join(tmpdir(), 'collective-stage-output-'));
  try {
    await writeFile(join(root, 'web/index.html'), '<html><head></head><script src="https://example.test/a.js"></script><link href="/style.css"></html>');
    await assert.rejects(() => stageViewer(root, join(parent, 'bad-html')), /Unexpected external or parent asset reference/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(parent, { recursive: true, force: true });
  }
});

test('binds the reviewed purchase export to the raw run and executed capsule before staging', async () => {
  const root = process.cwd();
  const reviewed = await readReviewedPurchase(root);
  const run = JSON.parse(await readFile(join(root, 'examples/telegraph-purchased-run.json'), 'utf8')) as Record<string, unknown>;
  const purchase = JSON.parse(await readFile(join(root, 'examples/telegraph-purchase.json'), 'utf8')) as Record<string, unknown>;
  assert.equal(reviewed.report.labels.data, 'synthetic');
  assert.equal(reviewed.report.labels.network, 'testnet');
  assert.equal(reviewed.report.labels.mode, 'recorded');
  assert.equal(reviewed.report.purchases?.[0]?.actual_cost, undefined);
  assert.equal(reviewed.report.purchases?.[0]?.accounting_evidence, 'none');

  assert.throws(() => validateRecordedPurchase(run, { ...purchase, answer: `${String(purchase.answer)}\n` }), /hash mismatch/);
  assert.throws(() => validateRecordedPurchase(run, { ...purchase, job_id: 'changed-job' }), /job mismatch/);
  const wrongProcedure = structuredClone(run);
  (((wrongProcedure.transfer as Record<string, unknown>).capsule as Record<string, unknown>).procedure as { steps: Array<Record<string, unknown>> }).steps[0].name = 'tampered';
  assert.throws(() => validateRecordedPurchase(wrongProcedure, purchase), /does not match the executed capsule/);

  const tempRoot = await fixtureRoot();
  const parent = await mkdtemp(join(tmpdir(), 'collective-purchase-stage-'));
  const out = join(parent, 'viewer-dist');
  try {
    const manifest = await stageViewer(tempRoot, out, 'abc123', 'v1.0.0-alpha.1', reviewed.report, reviewed.source, reviewed.purchase, reviewed.hashes);
    const html = await readFile(join(out, 'index.html'), 'utf8');
    const embedded = html.match(/<script type="application\/json" id="recorded-scenario-report">([\s\S]*?)<\/script>/);
    assert.ok(embedded);
    const payload = JSON.parse(embedded[1]);
    assert.deepEqual(payload.source_report, reviewed.source);
    assert.deepEqual(payload.purchase_evidence, reviewed.purchase);
    assert.deepEqual(payload.source_hashes, reviewed.hashes);
    assert.deepEqual(manifest.recorded_evidence, reviewed.hashes);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
    await rm(parent, { recursive: true, force: true });
  }
});
