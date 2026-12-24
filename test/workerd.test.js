// The worker itself, under `wrangler dev --local`: the workerd runtime and a local D1.
import { test } from 'node:test';
import assert from 'node:assert';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('..', import.meta.url));
const wrangler = join(cwd, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const env = { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' };

const freePort = () => new Promise((resolve) => {
  const server = createServer().listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

test('formulas and routes run on workerd, and programs say why not', { timeout: 180_000 }, async () => {
  const state = mkdtempSync(join(tmpdir(), 'quilt-cloudflare-'));
  const local = ['--local', '--persist-to', state];
  execFileSync(process.execPath, [wrangler, 'd1', 'execute', 'quilt-db', ...local, '--file=./schema.sql'], { cwd, env, stdio: 'pipe' });
  const port = await freePort();
  const dev = spawn(process.execPath, [wrangler, 'dev', ...local, '--ip', '127.0.0.1', '--port', String(port)], { cwd, env });
  let output = '';
  dev.stdout.on('data', (d) => { output += d; });
  dev.stderr.on('data', (d) => { output += d; });
  const exited = new Promise((resolve) => dev.on('exit', resolve));
  try {
    const base = `http://127.0.0.1:${port}`;
    for (let tries = 0; ; tries++) {
      try {
        await fetch(`${base}/sheets`);
        break;
      } catch (err) {
        if (tries > 120 || dev.exitCode !== null) throw new Error(`wrangler dev did not start:\n${output}`, { cause: err });
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    const get = async (id) => (await fetch(`${base}/cell/${id}`)).json();
    await fetch(`${base}/sheet`, {
      method: 'POST',
      body: `cells:
  - id: tank.liters
    kind: value
    value: 120
  - id: hours.left
    kind: formula
    expr: "tank.liters / 18"
  - id: label
    kind: formula
    expr: "[hours.left].map(h => h.toFixed(1)).join() + ' h'"
  - id: advice
    kind: router
    routes:
      - when: "hours.left < 2"
        expr: "'head home'"
      - when: "true"
        expr: "'keep fishing'"
  - id: code
    kind: program
    code: |
      return 1
`,
    });
    assert.strictEqual((await get('label')).data, '6.7 h');
    assert.strictEqual((await get('advice')).data, 'keep fishing');
    await fetch(`${base}/set/tank.liters`, { method: 'POST', body: '{"value":30}' });
    assert.strictEqual((await get('advice')).data, 'head home');
    assert.strictEqual((await get('code')).status, 'error');

    const mcp = await fetch(`${base}/mcp`, {
      method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'label' } }),
    });
    assert.strictEqual((await mcp.json()).result.content[0].text, '"1.7 h"');
  } finally {
    dev.kill();
    await exited;
    rmSync(state, { recursive: true, force: true });
  }
});
