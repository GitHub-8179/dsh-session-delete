/**
 * Integration test: the host route handler end-to-end (no HTTP server).
 * The route is registered via webServer.register with a Node-style
 * (req, res) handler, matching dshmarket's proven shape.
 * Run: node test/route.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { apply, resolveDshHome } from '../lib/index.js';

const ID = 'session-4d63a4b5-68c4-4b6e-8986-bb15943013fc';

function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-route-'));
  const logDir = path.join(home, 'sessions', '--ws--', ID);
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, 'session.v4.jsonl.zstd'), 'log');
  const projRoot = path.join(home, 'storages', 'session_projcache', 'sessions');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.writeFileSync(path.join(projRoot, `${ID}.json`), '{}');
  fs.writeFileSync(path.join(home, 'storages', 'workspace.json'),
    JSON.stringify({ global: { sessionIds: [ID, 'other'] }, tables: {} }));
  return home;
}

// Minimal fake Node response capturing writeHead/end.
function makeRes() {
  const res = {
    statusCode: null, headers: null, body: '', ended: false,
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; },
    end(chunk) { if (chunk) this.body += chunk; this.ended = true; },
  };
  return res;
}

// Fake plugin context capturing the registered routes (webServer shape).
const routeHolder = [];
const emitted = [];
const ctx = {
  logger: { info() {}, warn() {}, debug() {} },
  get() { return undefined; },
  webServer: { register(route) { routeHolder.push(route); } },
  inject(deps, cb) { cb(this); },
  // The gateway lifecycle is covered by its own unit test. Keep this route
  // integration test from opening a real listener while exercising deletion.
  // Resource setup is invoked for route capture; the separate gateway lifecycle
  // effect is identified by its label and skipped here. The real listener is
  // exercised by gateway.test.mjs.
  effect(setup, label) {
    if (label === 'dsh-my-features: gateway lifecycle') return () => {};
    setup();
    return () => {};
  },
  emit: (...args) => emitted.push(args),
};
apply(ctx);
// The plugin registers delete + status + config routes; this test exercises
// the delete handler only.
const route = routeHolder.find((r) => r.path === '/dsh-my-features/delete');
assert.equal(route.kind, 'exact');
assert.equal(route.path, '/dsh-my-features/delete');
assert.equal(typeof route.handler, 'function');

const home = makeHome();
const savedEnv = process.env.DSH_HOME;
process.env.DSH_HOME = home;

function makeReq(body) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    [Symbol.asyncIterator]() {
      const chunks = payload ? [Buffer.from(payload)] : [];
      let i = 0;
      return { next: () => (i < chunks.length ? Promise.resolve({ value: chunks[i++], done: false }) : Promise.resolve({ done: true })) };
    },
  };
}

async function post(body) {
  const res = makeRes();
  await route.handler(makeReq(body), res);
  return { status: res.statusCode, body: JSON.parse(res.body) };
}

let passed = 0;
const asyncTest = (name, fn) => fn()
  .then(() => { passed++; console.log(`  ok - ${name}`); })
  .catch((e) => { console.error(`  FAIL - ${name}\n    ${e.stack || e.message}`); process.exitCode = 1; });

await asyncTest('registers route with kind exact and known path', async () => {
  // asserted above before env setup; kept as a named check
  assert.ok(route);
});

await asyncTest('rejects invalid sessionId with 400', async () => {
  const r = await post({ sessionId: '../etc/passwd' });
  assert.equal(r.status, 400);
  const r2 = await post('not json');
  assert.equal(r2.status, 400);
  const r3 = await post({});
  assert.equal(r3.status, 400);
});

await asyncTest('valid delete returns ok, cleans data and emits removal', async () => {
  const r = await post({ sessionId: ID });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(fs.existsSync(path.join(home, 'sessions', '--ws--', ID)), false, 'log dir gone');
  assert.equal(fs.existsSync(path.join(home, 'storages', 'session_projcache', 'sessions', `${ID}.json`)), false, 'projcache gone');
  const registry = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'));
  assert.equal(JSON.stringify(registry).includes(ID), false, 'registry stripped');
  assert.equal(JSON.stringify(registry).includes('other'), true, 'other ids kept');
  assert.deepEqual(emitted, [['api-session/removed', ID]]);
});

await asyncTest('unknown but well-formed id reports missing artifacts, no crash', async () => {
  const r = await post({ sessionId: 'session-11111111-2222-4333-8444-555555555555' });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.removed.length, 0);
});

process.env.DSH_HOME = savedEnv;
console.log(process.exitCode ? '\nsome tests FAILED' : `\nall route tests passed (${passed})`);
