/** Session-delete feature: the permanent deletion webServer route. */
import { normalizeSessionId, deleteSessionData, findScheduleReferences, resolveDshHome } from './core.js';
import { sameOrigin, sendJson, readJsonBody } from '../shared/http.js';

export const DELETE_PATH = '/dsh-my-features/delete';

export function registerSessionDelete(ctx) {
  ctx.inject(['webServer'], hostCtx => {
    hostCtx.effect(() => hostCtx.webServer.register({
      kind: 'exact',
      path: DELETE_PATH,
      handler: async (request, response) => {
        const body = await readJsonBody(request);
        if (body === null || typeof body.sessionId !== 'string' || body.sessionId === '') {
          sendJson(response, 400, { ok: false, error: 'invalid JSON body or missing sessionId' });
          return;
        }
        const sessionId = normalizeSessionId(body.sessionId);
        if (sessionId === null) {
          sendJson(response, 400, { ok: false, error: 'invalid sessionId' });
          return;
        }
        const home = resolveDshHome();
        const scheduleRefs = findScheduleReferences(home, sessionId);
        try {
          const result = deleteSessionData(home, sessionId);
          try { hostCtx.emit('api-session/removed', sessionId); } catch { /* event bus optional */ }
          sendJson(response, 200, {
            ok: true,
            sessionId,
            removed: result.removed,
            missing: result.missing,
            scheduleReferences: scheduleRefs,
            notes: [
              'attachments/v1/objects 是按内容哈希共享的存储，未删除（可能被其它会话引用）。',
              'cache/attachments 是纯缓存，无会话归属，未按会话清理。',
            ],
          });
        } catch (err) {
          sendJson(response, 500, { ok: false, error: err.message });
        }
      },
    }), 'dsh-my-features: session delete route');
  });
}
