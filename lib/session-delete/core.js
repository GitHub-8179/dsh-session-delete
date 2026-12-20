import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const DELETE_PATH = '/dsh-my-features/delete';

const SESSION_ID_RX = /^(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function resolveDshHome(env = process.env) {
  return env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

export function normalizeSessionId(input) {
  const id = String(input ?? '').trim();
  if (!SESSION_ID_RX.test(id)) return null;
  return id.startsWith('session-') ? id : `session-${id}`;
}

function exists(p) {
  try { fs.statSync(p); return true; } catch { return false; }
}

/**
 * Recursive removal done with explicit unlink/rmdir steps: some sandboxed
 * environments silently no-op `fs.rmSync` on directories, so we walk the tree
 * ourselves and surface real errors.
 */
function forceRemove(p) {
  const stats = fs.lstatSync(p);
  if (stats.isDirectory()) {
    for (const entry of fs.readdirSync(p)) {
      forceRemove(path.join(p, entry));
    }
    fs.rmdirSync(p);
  } else {
    fs.unlinkSync(p);
  }
}

function removeDirOrFile(p, removed) {
  if (!exists(p)) return;
  forceRemove(p);
  removed.push(p);
}

/** Remove `id` from every array value inside the workspace registry object. */
export function stripSessionFromRegistry(registry, id) {
  const stripped = [];
  const bare = id.replace(/^session-/, '');
  const walk = (node) => {
    if (Array.isArray(node)) {
      const before = node.length;
      const kept = node.filter((v) => v !== id && v !== bare);
      node.length = 0;
      node.push(...kept);
      if (node.length !== before) stripped.push(true);
      return;
    }
    if (node && typeof node === 'object') {
      for (const v of Object.values(node)) walk(v);
    }
  };
  walk(registry);
  return stripped.length > 0;
}

/**
 * Core deletion. Pure with respect to `home` so tests can point it at a
 * fixture directory. Throws only on unexpected I/O failures; a missing
 * artifact is reported as `missing` in the result, not an error.
 */
export function deleteSessionData(home, sessionId) {
  const removed = [];
  const missing = [];

  // 1. Persistent session logs: sessions/<escaped-workspace>/<sessionId>/
  const sessionsRoot = path.join(home, 'sessions');
  if (exists(sessionsRoot)) {
    for (const wsDir of fs.readdirSync(sessionsRoot)) {
      const candidate = path.join(sessionsRoot, wsDir, sessionId);
      if (exists(candidate)) removeDirOrFile(candidate, removed);
    }
  } else {
    missing.push(sessionsRoot);
  }

  // 2. Projection cache files (both prefixed and bare file names).
  const projRoot = path.join(home, 'storages', 'session_projcache', 'sessions');
  const bareId = sessionId.replace(/^session-/, '');
  for (const name of [`${sessionId}.json`, `${bareId}.json`]) {
    const p = path.join(projRoot, name);
    if (exists(p)) removeDirOrFile(p, removed);
    else missing.push(p);
  }

  // 3. Workspace registry references.
  const registryPath = path.join(home, 'storages', 'workspace.json');
  let registryStripped = false;
  if (exists(registryPath)) {
    const raw = fs.readFileSync(registryPath, 'utf8');
    let registry;
    try { registry = JSON.parse(raw); } catch (err) {
      throw new Error(`workspace.json is not valid JSON: ${err.message}`);
    }
    registryStripped = stripSessionFromRegistry(registry, sessionId);
    if (registryStripped) {
      removed.push(registryPath);
      fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2), 'utf8');
    }
  } else {
    missing.push(registryPath);
  }

  return { removed, missing, registryStripped };
}

/** Best-effort references that must be surfaced to the user, not silently ignored. */
export function findScheduleReferences(home, sessionId) {
  const schedulePath = path.join(home, 'storages', 'schedule.json');
  if (!exists(schedulePath)) return [];
  try {
    const text = fs.readFileSync(schedulePath, 'utf8');
    if (!text.includes(sessionId)) return [];
    const titles = [];
    for (const m of text.matchAll(/"title"\s*:\s*"([^"]*)"/g)) titles.push(m[1]);
    return titles;
  } catch {
    return [];
  }
}
