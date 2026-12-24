// Formulas, routes and conditions, on a runtime that makes no code from text.
import { test, mock } from 'node:test';
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { QuiltEngine, parseSheet } from '../src/worker.ts';

// As on Workers. Program cells are the only ones that ask for it.
globalThis.Function = function () { throw new EvalError('Code generation from strings disallowed'); };

const storage = { save: async () => {}, setValue: async () => {} };
async function load(cells) {
  const engine = new QuiltEngine({ storage });
  await engine.load(parseSheet(`id: t\ncells:\n${cells}`));
  return engine;
}
const value = (id, v) => `  - id: ${id}\n    kind: value\n    value: ${v}\n`;
const formula = (id, expr) => `  - id: ${id}\n    kind: formula\n    expr: ${expr}\n`;
const read = async (engine, id) => {
  const { data, error } = await engine.get(id);
  return error ? error.message : data;
};

test('src/expression.ts is the file that quilt has', () => {
  // To update: copy packages/core/src/expression.ts from SuperInstance/quilt, and put its hash here.
  const hash = createHash('sha256').update(readFileSync(new URL('../src/expression.ts', import.meta.url))).digest('hex');
  assert.strictEqual(hash, 'a55e87c5d04384366d499fdeac71c3bef7e1d5dc6607ab0d224318ad44f577de');
});

test('a formula reads cells by id, and in any order in the sheet', async () => {
  const engine = await load(
    formula('label', `"'hours.left: ' + hours.left.toFixed(1)"`) + formula('hours.left', '=tank.liters / burn') +
    formula('most', 'Math.max(tank.liters, burn)') + value('tank.liters', 120) + value('burn', 18));
  assert.strictEqual(await read(engine, 'label'), 'hours.left: 6.7');
  assert.strictEqual(await read(engine, 'most'), 120);
});

test('quotes around an expression are not part of it, quotes in it are', async () => {
  const engine = await load(value('boat', 'Ada') + formula('a', "boat + '!'") +
    formula('b', '"\\"The \\" + boat"') + formula('c', "'boat + ''?'''"));
  assert.deepStrictEqual([await read(engine, 'a'), await read(engine, 'b'), await read(engine, 'c')], ['Ada!', 'The Ada', 'Ada?']);
});

test('a change reaches everything downstream, each cell after the ones it reads', async () => {
  const engine = await load(
    value('a', 1) + formula('sum', 'a + z') + formula('y', 'a * 10') + formula('z', 'y * 10'));
  assert.strictEqual(await read(engine, 'sum'), 101);
  await engine.set('a', 2);
  assert.strictEqual(await read(engine, 'sum'), 202);
});

test('a formula that cannot run is an error that says why', async () => {
  const engine = await load(
    value('a', 1) + formula('b', 'a = 2') + formula('c', 'nothing + 1') +
    formula('p', 'q + 1') + formula('q', 'p + 1') + formula('r', 'p + 1') +
    '  - id: code\n    kind: program\n    code: |\n      return 1\n');
  assert.strictEqual(await read(engine, 'b'), 'a formula cannot use assignment (`=`)');
  assert.strictEqual(await read(engine, 'c'), 'nothing is not defined');
  assert.match(await read(engine, 'p'), /^circular reference: /);
  assert.match(await read(engine, 'r'), /^circular reference: /);
  assert.strictEqual((await engine.get('b')).status, 'error');
  assert.strictEqual(await read(engine, 'code'), 'Code generation from strings disallowed');
});

test('a router takes the first route whose condition holds', async () => {
  const routes = '  - id: r\n    kind: router\n    routes:\n' +
    "      - when: \"caller.role === 'admin'\"\n        expr: \"'all'\"\n" +
    '      - when: "tank.level < 10"\n        expr: "\'head home, \' + tank.level"\n' +
    '      - when: "true"\n        expr: "\'fish\'"\n';
  const engine = await load(routes + value('tank.level', 50));
  assert.strictEqual(await read(engine, 'r'), 'fish');
  await engine.set('tank.level', 5);
  assert.strictEqual(await read(engine, 'r'), 'head home, 5');
});

test("a listener's condition decides if its action is logged", async () => {
  const log = mock.method(console, 'log', () => {});
  const engine = await load(value('a', 1) + formula('b.c', 'a * 10') +
    '  - id: l\n    kind: listener\n    watch: b.c\n    condition: "b.c > 15"\n    action: "too much"\n');
  await engine.get('b.c');
  assert.strictEqual(log.mock.callCount(), 0);
  await engine.set('a', 2);
  assert.deepStrictEqual(log.mock.calls.map((c) => c.arguments[0]), ['[listener:l] too much']);
  log.mock.restore();
});

test('the weather example: sensors start at their default', async () => {
  const sheet = parseSheet(readFileSync(new URL('../examples/weather-ai.yaml', import.meta.url), 'utf8'));
  const engine = new QuiltEngine({ storage });
  await engine.load(sheet);
  assert.strictEqual(await read(engine, 'heat_index'), 22);
  assert.strictEqual(await read(engine, 'fahrenheit'), 71.6);
});
