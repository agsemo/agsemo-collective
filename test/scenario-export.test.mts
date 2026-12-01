import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createScenarioManifest } from '../src/scenario-export.mts';
import { runScenario } from '../src/scenario.mts';

test('manifest hashes the actual report and states fixture limitations', async () => {
  const report = await runScenario({ seed: 'export-test', mode: 'recorded' });
  const json = `${JSON.stringify(report, null, 2)}\n`;
  const manifest = createScenarioManifest(report, json, 'abc123', 'v24.21.0', 'node scripts/export-scenario.mts artifacts/demo');
  assert.equal(manifest.files['report.json'].sha256, createHash('sha256').update(json).digest('hex'));
  assert.equal(manifest.files['report.json'].bytes, Buffer.byteLength(json));
  assert.deepEqual(manifest.labels, { data: 'synthetic', execution: 'scripted', operator: 'same-operator', purchase: 'none' });
  assert.equal(manifest.command, 'node scripts/export-scenario.mts artifacts/demo');
});
test('manifest rejects live purchases and machine-specific command paths', async () => {
  const report = await runScenario({ seed: 'export-test', mode: 'recorded' });
  const json = JSON.stringify(report);
  assert.throws(() => createScenarioManifest({ ...report, purchases: [{ rail: 'test' } as never] }, json, null, 'v24', 'node scripts/export-scenario.mts out'));
  assert.throws(() => createScenarioManifest(report, json, null, 'v24', 'node scripts/export-scenario.mts /home/user/out'));
});
