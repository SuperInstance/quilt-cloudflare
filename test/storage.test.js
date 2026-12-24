// D1 refuses `undefined`, and a formula cell has no value of its own.
import { test } from 'node:test';
import assert from 'node:assert';
import { D1Storage, parseSheet } from '../src/worker.ts';

test('saving a sheet with a formula binds no undefined, and reloads it without a value', async () => {
  const rows = [];
  const db = {
    prepare: (sql) => ({
      bind: (...args) => ({
        run: async () => {
          assert.ok(!args.includes(undefined), `undefined bound in: ${sql}`);
          if (sql.includes('INTO cells')) {
            const [, id, kind, value, value_type, t, , , , metadata] = args;
            rows.push({ id, kind, value, value_type, t, metadata });
          }
        },
        all: async () => ({ results: sql.includes('FROM cells') ? rows : [] }),
      }),
    }),
  };
  const sheet = parseSheet('id: t\ncells:\n  - id: a\n    kind: value\n    value: 2\n  - id: b\n    kind: formula\n    expr: "a * 21"\n');
  const storage = new D1Storage(db);
  await storage.save('t', sheet.cells);
  const { cells } = await storage.load('t');
  assert.strictEqual(cells.find((c) => c.id === 'b').value, undefined);
});
