import test from 'node:test';
import assert from 'node:assert/strict';
import { flatAcquisitionMessage, flatProcedurePrompt, parseFlatProcedure } from '../src/flat-procedure.mts';
import { createInventoryFixture, executeProcedure, inventoryRegistry, verifyInventoryResult, type InventoryRow } from '../src/runtime.mts';

const CURSOR_PAGINATION = [
  'SET buffer []',
  'SET cursor null',
  'REPEAT 100',
  'CALL page inventory.list cursor=state.cursor',
  'APPEND buffer results.page.data 1000',
  'SET cursor results.page.next_cursor',
  'UNTIL EQ state.cursor null',
  'CALL selected inventory.filter rows=state.buffer category=input.category',
  'RETURN results.selected',
].join('\n');

const DEFAULT_ITEMS: InventoryRow[] = [
  { id: 'a1', category: 'fire', value: 12 },
  { id: 'b2', category: 'water', value: 7 },
  { id: 'c3', category: 'fire', value: 19 },
  { id: 'd4', category: 'earth', value: 4 },
  { id: 'e5', category: 'fire', value: 15 },
];

async function runProgram(program: string, { items, pageSize, category }: { items: InventoryRow[]; pageSize: number; category: string }) {
  const capsule = parseFlatProcedure(program);
  const out = await executeProcedure({
    capsule,
    input: { category },
    registry: inventoryRegistry(createInventoryFixture({ items, pageSize })),
    limits: { maxToolCalls: 200 },
  });
  const verdict = verifyInventoryResult({ result: { category, records: out.result as unknown[] }, sourceItems: items, category });
  return { verdict, calls: out.trace.calls, result: out.result };
}

test('acquisition message fits the account API limit and carries the task', () => {
  const message = flatAcquisitionMessage();
  assert.ok(message.length <= 2000, `Flat request exceeds account API limit: ${message.length}`);
  assert.ok(message.startsWith(flatProcedurePrompt()));
  assert.match(message, /Task:.*input\.category/);
  assert.match(message, /inventory\.filter/);
});

test('prompt documents every instruction and both connectors without a complete program', () => {
  const prompt = flatProcedurePrompt();
  for (const keyword of ['SET', 'CALL', 'APPEND', 'REPEAT', 'UNTIL', 'RETURN', 'EQ', 'NEQ', 'inventory.list', 'inventory.filter']) {
    assert.match(prompt, new RegExp(`\\b${keyword}\\b`));
  }
  const solutionLines = CURSOR_PAGINATION.split('\n');
  const promptLines = new Set(prompt.split('\n').map(line => line.trim()));
  for (const line of solutionLines) assert.equal(promptLines.has(line), false, `Prompt contains solution line: ${line}`);
  assert.equal(prompt.includes('UNTIL EQ state.cursor'), false);
  assert.equal(prompt.includes('RETURN results.selected'), false);
  // The syntax examples must not feed each other: no example reads a name another example writes.
  const examples = prompt.split('not a program:\n')[1].split('\n\n')[0].split('\n');
  assert.equal(examples.length, 6);
  const written = examples.filter(line => /^(SET|CALL|APPEND) /.test(line)).map(line => line.split(' ')[1]);
  const read = examples.flatMap(line => [...line.matchAll(/\b(?:state|results)\.([A-Za-z0-9_]+)/g)].map(match => match[1]));
  for (const name of written) assert.equal(read.includes(name), false, `Examples are chained through ${name}`);
  assert.throws(() => parseFlatProcedure(examples.join('\n')));
});

test('cursor pagination program compiles and verifies on several datasets', async () => {
  const single = await runProgram(CURSOR_PAGINATION, { items: DEFAULT_ITEMS, pageSize: 2, category: 'fire' });
  assert.equal(single.verdict.passed, true, JSON.stringify(single.verdict));
  assert.equal(single.verdict.expectedCount, 3);
  assert.equal(single.calls, 4, 'three list calls plus the filter call');

  const onePage = await runProgram(CURSOR_PAGINATION, { items: DEFAULT_ITEMS, pageSize: 10, category: 'water' });
  assert.equal(onePage.verdict.passed, true, JSON.stringify(onePage.verdict));
  assert.equal(onePage.calls, 2, 'one list call plus the filter call');

  const pageSizeOne = await runProgram(CURSOR_PAGINATION, { items: DEFAULT_ITEMS, pageSize: 1, category: 'fire' });
  assert.equal(pageSizeOne.verdict.passed, true, JSON.stringify(pageSizeOne.verdict));
  assert.equal(pageSizeOne.calls, 6, 'five list calls plus the filter call');

  const emptyMatch = await runProgram(CURSOR_PAGINATION, { items: DEFAULT_ITEMS, pageSize: 2, category: 'air' });
  assert.equal(emptyMatch.verdict.passed, true, JSON.stringify(emptyMatch.verdict));
  assert.deepEqual(emptyMatch.result, []);

  const emptySource = await runProgram(CURSOR_PAGINATION, { items: [], pageSize: 3, category: 'fire' });
  assert.equal(emptySource.verdict.passed, true, JSON.stringify(emptySource.verdict));
});

test('a single-line program compiles to the expected procedure shape', () => {
  assert.deepEqual(parseFlatProcedure('SET tally 0\nRETURN state.tally'), {
    steps: [
      { op: 'set', name: 'tally', value: { literal: 0 } },
      { op: 'return', value: { ref: ['state', 'tally'] } },
    ],
  });
});

test('CALL without keys compiles to an empty object expression', () => {
  const procedure = parseFlatProcedure('CALL found inventory.list\nRETURN results.found');
  assert.deepEqual(procedure.steps[0], { op: 'call', operation_id: 'inventory.list', params: { object: {} }, save_as: 'found' });
});

test('fences, CRLF, blank lines and surrounding whitespace are accepted', () => {
  const expected = parseFlatProcedure('SET x 1\nRETURN state.x');
  assert.deepEqual(parseFlatProcedure('```\nSET x 1\nRETURN state.x\n```'), expected);
  assert.deepEqual(parseFlatProcedure('```text\r\nSET x 1\r\n\r\nRETURN state.x\r\n```\r\n'), expected);
  assert.deepEqual(parseFlatProcedure('  \n\tSET x 1 \n  RETURN state.x\n\n  '), expected);
  assert.deepEqual(parseFlatProcedure('SET x 1\r\n\r\nRETURN state.x\r\n'), expected);
});

test('rejects unknown opcodes, prose, and token count mistakes with line numbers', () => {
  assert.throws(() => parseFlatProcedure('set x 1\nRETURN state.x'), /Unknown instruction "set" at line 1/);
  assert.throws(() => parseFlatProcedure('Here is the program:\nSET x 1\nRETURN state.x'), /line 1/);
  assert.throws(() => parseFlatProcedure('SET x 1 2\nRETURN state.x'), /SET expects.*line 1/);
  assert.throws(() => parseFlatProcedure('SET x\nRETURN 1'), /SET expects.*line 1/);
  assert.throws(() => parseFlatProcedure('SET x 1\nRETURN 1 2'), /RETURN expects.*line 2/);
  assert.throws(() => parseFlatProcedure('APPEND b [] 5 6\nRETURN 1'), /APPEND expects.*line 1/);
  assert.throws(() => parseFlatProcedure('SET x "a b"\nRETURN 1'), /line 1/);
});

test('rejects duplicate, unknown, and missing CALL keys and unknown operations', () => {
  assert.throws(() => parseFlatProcedure('CALL r inventory.filter rows=state.a rows=state.b category="fire"\nRETURN results.r'), /Duplicate key "rows" at line 1/);
  assert.throws(() => parseFlatProcedure('CALL r inventory.list limit=5\nRETURN results.r'), /Unknown key "limit" for inventory\.list at line 1/);
  assert.throws(() => parseFlatProcedure('CALL r inventory.filter category="fire"\nRETURN results.r'), /Missing key "rows"/);
  assert.throws(() => parseFlatProcedure('CALL r inventory.delete\nRETURN results.r'), /Unknown operation "inventory\.delete" at line 1/);
  assert.throws(() => parseFlatProcedure('CALL r __proto__\nRETURN results.r'), /Unknown operation/);
  assert.throws(() => parseFlatProcedure('CALL r inventory.list cursor\nRETURN results.r'), /Expected KEY=VALUE, got "cursor" at line 1/);
});

test('rejects bad identifiers and reserved names', () => {
  assert.throws(() => parseFlatProcedure('SET 1x 1\nRETURN 1'), /Invalid identifier "1x" at line 1/);
  assert.throws(() => parseFlatProcedure('SET a-b 1\nRETURN 1'), /Invalid identifier/);
  assert.throws(() => parseFlatProcedure('SET ' + 'a'.repeat(65) + ' 1\nRETURN 1'), /Invalid identifier/);
  assert.throws(() => parseFlatProcedure('SET __proto__ 1\nRETURN 1'), /Reserved identifier "__proto__" at line 1/);
  assert.throws(() => parseFlatProcedure('SET constructor 1\nRETURN 1'), /Reserved identifier "constructor"/);
  assert.throws(() => parseFlatProcedure('SET prototype 1\nRETURN 1'), /Reserved identifier "prototype"/);
  assert.throws(() => parseFlatProcedure('SET x state.constructor\nRETURN 1'), /Reserved identifier "constructor" at line 1/);
  assert.throws(() => parseFlatProcedure('RETURN results.__proto__'), /Reserved identifier/);
  assert.throws(() => parseFlatProcedure('SET x state.a.\nRETURN 1'), /Invalid identifier/);
});

test('rejects invalid values and out-of-range integers', () => {
  assert.throws(() => parseFlatProcedure('SET x bare\nRETURN 1'), /Invalid value "bare" at line 1/);
  assert.throws(() => parseFlatProcedure('SET x input\nRETURN 1'), /Invalid value/);
  assert.throws(() => parseFlatProcedure('SET x 007\nRETURN 1'), /Invalid value/);
  assert.throws(() => parseFlatProcedure('SET x 9007199254740993\nRETURN 1'), /Integer 9007199254740993 out of range/);
  assert.throws(() => parseFlatProcedure('SET x "\\q"\nRETURN 1'), /Invalid string literal .* at line 1/);
  assert.throws(() => parseFlatProcedure('REPEAT 0\nSET x 1\nUNTIL EQ null null\nRETURN 1'), /Integer 0 out of range 1\.\.100 at line 1/);
  assert.throws(() => parseFlatProcedure('REPEAT 101\nSET x 1\nUNTIL EQ null null\nRETURN 1'), /out of range 1\.\.100 at line 1/);
  assert.throws(() => parseFlatProcedure('APPEND b [] 0\nRETURN 1'), /out of range 1\.\.1000 at line 1/);
  assert.throws(() => parseFlatProcedure('APPEND b [] 1001\nRETURN 1'), /out of range 1\.\.1000 at line 1/);
});

test('rejects unclosed REPEAT, UNTIL without REPEAT and empty REPEAT bodies', () => {
  assert.throws(() => parseFlatProcedure('REPEAT 2\nSET x 1'), /REPEAT is not closed by UNTIL at line 1/);
  assert.throws(() => parseFlatProcedure('SET x 1\nUNTIL EQ state.x null\nRETURN 1'), /UNTIL without REPEAT at line 2/);
  assert.throws(() => parseFlatProcedure('REPEAT 2\nUNTIL EQ null null\nRETURN 1'), /Empty REPEAT body .*at line 2/);
  assert.throws(() => parseFlatProcedure('REPEAT 2\nSET x 1\nUNTIL MAYBE null null\nRETURN 1'), /Unknown comparison "MAYBE" at line 3/);
  assert.throws(() => parseFlatProcedure('REPEAT 2\nSET x 1\nUNTIL EQ null\nRETURN 1'), /UNTIL expects.*line 3/);
});

test('nested REPEAT blocks close innermost first and are capped at the runner depth', () => {
  const nested = parseFlatProcedure('REPEAT 2\nREPEAT 3\nSET x 1\nUNTIL EQ state.x 1\nUNTIL NEQ state.x null\nRETURN 1');
  assert.equal(nested.steps[0].op, 'repeat_until');
  assert.equal(nested.steps[0].steps![0].op, 'repeat_until');
  assert.equal(nested.steps[0].steps![0].max_iterations, 3);
  const deep = Array(8).fill('REPEAT 1').join('\n') + '\nSET x 1\n' + Array(8).fill('UNTIL EQ null null').join('\n') + '\nRETURN 1';
  assert.equal(parseFlatProcedure(deep).steps[0].op, 'repeat_until');
  const tooDeep = Array(9).fill('REPEAT 1').join('\n') + '\nSET x 1\n' + Array(9).fill('UNTIL EQ null null').join('\n') + '\nRETURN 1';
  assert.throws(() => parseFlatProcedure(tooDeep), /REPEAT nesting exceeds 8 at line 9/);
});

test('rejects content after RETURN, RETURN inside REPEAT and a missing RETURN', () => {
  assert.throws(() => parseFlatProcedure('RETURN 1\nSET x 1'), /Content after RETURN at line 2/);
  assert.throws(() => parseFlatProcedure('RETURN 1\nRETURN 2'), /Content after RETURN at line 2/);
  assert.throws(() => parseFlatProcedure('REPEAT 2\nRETURN 1\nUNTIL EQ null null'), /RETURN inside REPEAT at line 2/);
  assert.throws(() => parseFlatProcedure('SET x 1'), /Missing final RETURN/);
  assert.throws(() => parseFlatProcedure('\n  \n'), /Missing final RETURN/);
});

test('rejects oversized answers, answers over 200 lines and non-text input', () => {
  assert.throws(() => parseFlatProcedure('SET x "' + 'a'.repeat(65_536) + '"\nRETURN 1'), RangeError);
  assert.throws(() => parseFlatProcedure('SET x 1\n'.repeat(200) + 'RETURN 1'), /exceeds 200 lines/);
  for (const bad of [42, null, undefined, {}, ['RETURN 1']]) {
    assert.throws(() => parseFlatProcedure(bad), TypeError);
  }
});

test('rejects malformed code fences and prose around fences', () => {
  assert.throws(() => parseFlatProcedure('```\nSET x 1\n```\nRETURN 1\n```'), /Unexpected code fence at line 2/);
  assert.throws(() => parseFlatProcedure('```\nRETURN 1\n```\nthanks'), /Expected one whole-answer code fence/);
  assert.throws(() => parseFlatProcedure('SET x 1\n```\nRETURN 1'), /Unexpected code fence at line 2/);
  assert.throws(() => parseFlatProcedure('```json5 extra\nRETURN 1\n```'), /Expected one whole-answer code fence/);
  assert.throws(() => parseFlatProcedure('```'), /Expected one whole-answer code fence/);
});

test('a program with the UNTIL comparison inverted compiles but fails verification without repair', async () => {
  const inverted = CURSOR_PAGINATION.replace('UNTIL EQ state.cursor null', 'UNTIL NEQ state.cursor null');
  assert.notEqual(inverted, CURSOR_PAGINATION);
  const procedure = parseFlatProcedure(inverted);
  assert.equal(procedure.steps[2].until && Object.keys(procedure.steps[2].until)[0], 'neq');
  const outcome = await runProgram(inverted, { items: DEFAULT_ITEMS, pageSize: 2, category: 'fire' });
  assert.equal(outcome.calls, 2, 'NEQ stops after the first page: one list call plus the filter call');
  assert.equal(outcome.verdict.passed, false);
  assert.equal(outcome.verdict.expectedCount, 3);
  assert.equal(outcome.verdict.actualCount, 1);
});

test('compilation is deterministic', () => {
  const first = parseFlatProcedure(CURSOR_PAGINATION);
  const second = parseFlatProcedure(CURSOR_PAGINATION);
  assert.deepEqual(second, first);
  assert.deepEqual(parseFlatProcedure(CURSOR_PAGINATION), parseFlatProcedure(`\`\`\`\n${CURSOR_PAGINATION}\n\`\`\``));
});
