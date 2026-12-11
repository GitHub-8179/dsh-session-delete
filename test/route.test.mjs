/**
 * Integration test: the host route handler end-to-end (no HTTP server).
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

// Fake plugin context capturing the registered route.
const routeHolder = {};
const emitted = [];
const ctx = {
  connection: { fetch: { register(route) { routeHolder.route = route; } } },
  inject(deps, cb) { cb(this); },
  emit: (...args) => emitted.push(args),
};
apply(ctx);
const route = routeHolder.route;
assert.equal(route.path, '/api/session.delete');
assert.deepEqual(route.methods, ['POST']);

const home = makeHome();
const savedEnv = process.env.DSH_HOME;
process.env.DSH_HOME = home;

function post(body) {
  const req = new Request('http://localhost/api/session.delete', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return route.fetch(req).then(async (res) => ({ status: res.status, body: await res.json() }));
}

let passed = 0;
function test(name, fn) {
  fn(); passed++; console.log(`  ok - ${name}`);
}

const asyncTest = (name, fn) => fn()
  .then(() => { passed++; console.log(`  ok - ${name}`); })
  .catch((e) => { console.error(`  FAIL - ${name}\n    ${e.stack || e.message}`); process.exitCode = 1; });

await asyncTest('rejects invalid sessionId with 400', async () => {
  const r = await post({ sessionId: '../etc/passwd' });
  assert.equal(r.status, 400);
  const r2 = await post('not json');
  assert.equal(r2.status, 400);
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
console.log(process.exitCode ? '\nsome tests FAILED' : `\nall route tests passed (${passed} + 2 async checks above)`);
