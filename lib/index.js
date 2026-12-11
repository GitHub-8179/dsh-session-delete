/**
 * dsh-session-delete — Host half.
 *
 * Registers an authenticated POST route `api/session.delete` that permanently
 * removes a session's local data:
 *   - sessions/<workspace-escaped>/<sessionId>/       (persistent JSONL log)
 *   - storages/session_projcache/sessions/<id>.json   (projection cache)
 *   - the session id from storages/workspace.json
 *     (sessionIds, archivedSessionIds, pinnedSessionIds)
 *
 * Data that is deliberately NOT touched (shared / not attributable):
 *   - attachments/v1/objects  (content-addressed, possibly shared)
 *   - cache/attachments       (pure cache, no per-session ownership)
 *
 * After deletion the plugin emits `api-session/removed` so live clients drop
 * the row without a restart.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const name = 'dsh-session-delete';

/** Host-side service gate: `apply` needs the authenticated connection registry. */
export const inject = ['connection'];export const DELETE_PATH = '/api/session.delete';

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
 * artifact is reported as `already gone` in the result, not an error.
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

export function apply(ctx) {
  // Follow the dshmarket pattern: acquire services through ctx.inject so the
  // host runner sees an explicit declaration for `connection`.
  ctx.inject(['connection'], (hostCtx) => {
    registerRoute(hostCtx);
  });
}

function registerRoute(ctx) {
  ctx.connection.fetch.register({
    path: DELETE_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      let body;
      try {
        body = await request.json();
      } catch {
        return Response.json({ error: 'invalid JSON body' }, { status: 400, headers: { 'cache-control': 'no-store' } });
      }
      const sessionId = normalizeSessionId(body?.sessionId);
      if (sessionId === null) {
        return Response.json({ error: 'invalid sessionId' }, { status: 400, headers: { 'cache-control': 'no-store' } });
      }

      const home = resolveDshHome();
      const scheduleRefs = findScheduleReferences(home, sessionId);
      try {
        const result = deleteSessionData(home, sessionId);
        // Ask live clients to drop the row immediately.
        try { ctx.emit('api-session/removed', sessionId); } catch { /* event bus optional */ }
        return Response.json({
          ok: true,
          sessionId,
          removed: result.removed,
          missing: result.missing,
          scheduleReferences: scheduleRefs,
          notes: [
            'attachments/v1/objects 是按内容哈希共享的存储，未删除（可能被其它会话引用）。',
            'cache/attachments 是纯缓存，无会话归属，未按会话清理。',
          ],
        }, { headers: { 'cache-control': 'no-store' } });
      } catch (err) {
        return Response.json({ error: err.message }, { status: 500, headers: { 'cache-control': 'no-store' } });
      }
    },
  });
}
