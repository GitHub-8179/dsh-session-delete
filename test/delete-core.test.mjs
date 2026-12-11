/**
 * Tests for dsh-session-delete host core (deleteSessionData etc.).
 * Run: node test/delete-core.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { deleteSessionData, normalizeSessionId, stripSessionFromRegistry, findScheduleReferences } from '../lib/index.js';

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok - ${name}`); }
  catch (e) { console.error(`  FAIL - ${name}\n    ${e.message}`); process.exitCode = 1; }
}

function makeHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sdel-'));
}

const ID = 'session-4d63a4b5-68c4-4b6e-8986-bb15943013fc';
const BARE = ID.replace(/^session-/, '');

function fixture(home, { ws = 'ws1', archived = false, pinned = false } = {}) {
  const logDir = path.join(home, 'sessions', `--F-AI-Documents-ds-x--`, ID);
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, 'session.v4.jsonl.zstd'), 'log');
  const projRoot = path.join(home, 'storages', 'session_projcache', 'sessions');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.writeFileSync(path.join(projRoot, `${ID}.json`), '{}');
  const wsRoot = path.join(home, 'storages');
  const registry = {
    global: {
      workspaceIds: ['w1'],
      archivedSessionIds: archived ? [ID] : [],
      pinnedSessionIds: pinned ? [ID] : [],
    },
    tables: { workspaces: { w1: { path: 'F:/x', sessionIds: [ID, 'other'], title: 'x' } } },
  };
  fs.writeFileSync(path.join(wsRoot, 'workspace.json'), JSON.stringify(registry));
}

console.log('dsh-session-delete core tests');

test('normalizeSessionId accepts prefixed and bare uuids', () => {
  assert.equal(normalizeSessionId('session-4d63a4b5-68c4-4b6e-8986-bb15943013fc'), ID);
  assert.equal(normalizeSessionId(BARE), ID);
  assert.equal(normalizeSessionId('../etc'), null);
  assert.equal(normalizeSessionId(''), null);
  assert.equal(normalizeSessionId(undefined), null);
});

test('deletes logs, projcache and strips registry', () => {
  const home = makeHome();
  fixture(home, { archived: true, pinned: true });
  const r = deleteSessionData(home, ID);
  assert.equal(fs.existsSync(path.join(home, 'sessions', '--F-AI-Documents-ds-x--', ID)), false);
  assert.equal(fs.existsSync(path.join(home, 'storages', 'session_projcache', 'sessions', `${ID}.json`)), false);
  const registry = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'));
  assert.equal(JSON.stringify(registry).includes(ID), false, 'registry must not contain id');
  assert.equal(JSON.stringify(registry).includes('other'), true, 'other sessions must survive');
  assert.equal(r.registryStripped, true);
});

test('cancel-equivalent: no sessionId match changes nothing (missing artifacts tolerated)', () => {
  const home = makeHome();
  fixture(home);
  // different id => nothing removed, no throw
  const other = 'session-11111111-2222-4333-8444-555555555555';
  const r = deleteSessionData(home, other);
  assert.equal(r.removed.length, 0, 'nothing may be removed');
  assert.equal(r.registryStripped, false);
  assert.equal(fs.existsSync(path.join(home, 'sessions', '--F-AI-Documents-ds-x--', ID)), true);
});

test('survives missing artifacts', () => {
  const home = makeHome();
  const r = deleteSessionData(home, ID);
  assert.equal(r.removed.length, 0);
  assert.equal(r.registryStripped, false);
});

test('other sessions in same workspace survive', () => {
  const home = makeHome();
  fixture(home);
  const otherLog = path.join(home, 'sessions', '--F-AI-Documents-ds-x--', 'session-99999999-9999-4999-8999-999999999999');
  fs.mkdirSync(otherLog, { recursive: true });
  deleteSessionData(home, ID);
  assert.equal(fs.existsSync(otherLog), true, 'other session log must survive');
});

test('schedule references detected', () => {
  const home = makeHome();
  const st = path.join(home, 'storages');
  fs.mkdirSync(st, { recursive: true });
  fs.writeFileSync(path.join(st, 'schedule.json'), JSON.stringify({ tasks: [{ title: 'daily', sessionId: ID }] }));
  assert.deepEqual(findScheduleReferences(home, ID), ['daily']);
  assert.deepEqual(findScheduleReferences(home, 'session-00000000-0000-4000-8000-000000000000'), []);
});

test('stripSessionFromRegistry removes bare form too', () => {
  const reg = { global: { sessionIds: [BARE, 'x'] }, tables: { w: { sessionIds: [BARE] } } };
  assert.equal(stripSessionFromRegistry(reg, ID), true);
  assert.equal(JSON.stringify(reg).includes(BARE), false);
});

test('malformed workspace.json throws a clear error', () => {
  const home = makeHome();
  const st = path.join(home, 'storages');
  fs.mkdirSync(st, { recursive: true });
  fs.writeFileSync(path.join(st, 'workspace.json'), '{oops');
  assert.throws(() => deleteSessionData(home, ID), /workspace\.json is not valid JSON/);
});

console.log(process.exitCode ? '\nsome tests FAILED' : `\nall ${passed} tests passed`);
