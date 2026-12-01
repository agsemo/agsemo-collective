import test from 'node:test';
import assert from 'node:assert/strict';
import {createApp} from '../src/server.mts';
import {parseConsoleReport} from '../web/report.ts';

test('POST /api/scenario returns a console report and rejects cross-origin writes', async () => {
  const server = createApp();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/api/scenario`;
  try {
    const response = await fetch(url, {method: 'POST', headers: {'content-type': 'application/json'}, body: '{}'});
    assert.equal(response.status, 200);
    const report = parseConsoleReport(await response.json());
    assert.equal(report.labels.data, 'synthetic');
    assert.ok(report.operations?.gates?.length);
    assert.ok(report.operations.gates.every(gate => gate.status === 'passed'));
    assert.equal(report.operations.benchmark?.metrics.length, 5);
    assert.ok(report.operations.benchmark.sample_size > 0);
    const foreign = await fetch(url, {method: 'POST', headers: {origin: 'https://example.com', 'content-type': 'application/json'}, body: '{}'});
    assert.equal(foreign.status, 403);
    assert.equal((await fetch(url, {method: 'POST', body: '{}'})).status, 415);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
