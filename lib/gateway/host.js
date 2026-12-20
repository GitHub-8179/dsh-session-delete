/** Gateway feature: listeners, key management, panel routes, lifecycle. */
import os from 'node:os';
import { DEFAULT_GATEWAY_PORT, generateGatewayKey, rankGatewayLanAddresses, sendGatewayJson, startGatewayLanRelay, startLocalGateway } from './listener.js';
import { createHostGatewayComplete, refreshGatewayModels } from './protocol.js';
import { sameOrigin, sendJson, readJsonBody } from '../shared/http.js';

export function registerGateway(ctx, { settings, logger, configDefaults }) {
  const state = {
    gateway: null,
    relay: null,
    gatewayError: '',
    relayError: '',
    gatewayNotice: '',
    models: [],
    disposed: false,
    syncInFlight: null,
  };

  /**
   * Gateway keys are private credentials. They are loaded through the host
   * credentials service when available, kept in this Host closure for the
   * current process, and never placed in profile configuration or public
   * status. The in-memory copy also lets a profile without the optional
   * credentials service continue to work with newly minted keys.
   */
  const keyState = { local: '', lan: '' };
  const keyRecords = Object.freeze({
    local: 'dsh-my-features/local-gateway-key',
    lan: 'dsh-my-features/lan-gateway-key',
  });
  const credentialService = () => {
    try {
      return typeof ctx.get === 'function' ? ctx.get('credentials') : undefined;
    } catch {
      return undefined;
    }
  };
  const persistKey = async (field, value) => {
    keyState[field] = value;
    const service = credentialService();
    if (service === undefined) return false;
    try {
      await service.modifyRecord(keyRecords[field], () => ({ kind: 'grant', payload: { key: value } }));
      return true;
    } catch (error) {
      logger.warn?.(`[dsh-my-features] could not persist ${field} gateway key: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };
  const ensureKey = async (field, prefix) => {
    if (keyState[field] !== '') return keyState[field];
    const service = credentialService();
    if (service !== undefined) {
      try {
        const record = await service.readRecord(keyRecords[field]);
        const value = typeof record?.payload?.key === 'string' ? record.payload.key.trim() : '';
        if (value !== '') {
          keyState[field] = value;
          return value;
        }
      } catch { /* create below when the record is absent or unreadable */ }
    }
    const minted = generateGatewayKey(prefix);
    const persisted = await persistKey(field, minted);
    if (!persisted) {
      logger.warn?.(`[dsh-my-features] ${field} gateway key is memory-only; it will be regenerated after restart`);
    } else {
      logger.info?.(`[dsh-my-features] generated and persisted the ${field} gateway key`);
    }
    return minted;
  };

  const fingerprint = value => {
    if (typeof value !== 'string' || value === '') return '';
    return `…${value.slice(-6)}`;
  };

  /**
   * The management API is intentionally mounted only on the gateway's own
   * loopback listener. It is same-origin guarded and never registered on the
   * DSH web server, so a browser page cannot use it to read or rotate keys.
   */
  const managementRoutes = Object.freeze({
    status: '/api/dsh-my-features/status',
    rotate: '/api/dsh-my-features/rotate-key',
    refresh: '/api/dsh-my-features/refresh',
  });

  const defaultSelection = () => {
    const provider = String(settings.gatewayProvider ?? '').trim();
    const model = String(settings.gatewayModel ?? '').trim();
    if (provider !== '' && model !== '') return { provider, model };
    const service = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : undefined;
    try {
      const selection = service?.currentSelection?.();
      if (selection && typeof selection.provider === 'string' && typeof selection.model === 'string') return selection;
    } catch { /* optional host service */ }
    return provider !== '' || model !== '' ? { provider, model } : undefined;
  };

  const gatewayConfig = () => ({
    enabled: settings.gatewayEnabled === true,
    host: String(settings.gatewayHost ?? '').trim() || '127.0.0.1',
    port: Number.isFinite(Number(settings.gatewayPort)) ? Math.trunc(Number(settings.gatewayPort)) : 0,
    key: keyState.local,
  });

  const relayConfig = () => ({
    enabled: settings.lanEnabled === true,
    host: String(settings.lanHost ?? '').trim() || '0.0.0.0',
    port: Number.isFinite(Number(settings.lanPort)) ? Math.trunc(Number(settings.lanPort)) : 0,
    lanKey: keyState.lan,
    localKey: keyState.local,
    targetPort: state.gateway?.port ?? 0,
  });

  async function refreshModels() {
    state.models = await refreshGatewayModels(ctx, { defaultSelection });
    return state.models;
  }

  async function closeGateway(value) {
    if (value === null || value === undefined) return;
    try { await value.close(); } catch { /* already closing */ }
  }

  async function syncOnce() {
    if (state.disposed) return;
    // Ensure both keys exist before either listener reads them. This also
    // gives the credentials service a chance to load persisted values before
    // the first authenticated request arrives.
    await Promise.all([ensureKey('local', 'dshmf'), ensureKey('lan', 'dshmf-lan')]);
    const desiredGateway = gatewayConfig();
    const desiredRelay = relayConfig();
    const gatewayWanted = desiredGateway.enabled;
    const relayWanted = desiredRelay.enabled && gatewayWanted;
    const gatewayMatches = state.gateway !== null
      && state.gateway.host === desiredGateway.host
      && state.gateway.requestedPort === desiredGateway.port;

    if (!gatewayWanted && state.gateway === null && !relayWanted && state.relay === null) return;
    if (gatewayMatches && (!relayWanted || (state.relay !== null && state.relay.host === desiredRelay.host && state.relay.port === desiredRelay.port))) return;

    const oldGateway = state.gateway;
    const oldRelay = state.relay;
    state.gateway = null;
    state.relay = null;
    await closeGateway(oldRelay);
    await closeGateway(oldGateway);
    if (state.disposed) return;

    if (!gatewayWanted) {
      state.gatewayError = '';
      state.gatewayNotice = '';
      state.relayError = '';
      return;
    }

    try {
      await refreshModels();
      state.gateway = await startLocalGateway({
        config: gatewayConfig,
        complete: createHostGatewayComplete(ctx, { defaultSelection }),
        modelRows: () => state.models,
        log: message => logger.warn?.(`[dsh-my-features gateway] ${message}`),
        onTrace: event => logger.debug?.(`[dsh-my-features gateway] ${JSON.stringify(event)}`),
        health: () => health(),
        handleRequest: (req, res) => handleGatewayApi(req, res),
      });
      state.gatewayError = '';
      state.gatewayNotice = state.gateway.fellBack
        ? `requested port ${state.gateway.requestedPort} was unavailable; listening on port ${state.gateway.port}`
        : '';
      logger.info?.(`[dsh-my-features] local API gateway listening on http://${desiredGateway.host}:${state.gateway.port}`);
    } catch (error) {
      state.gatewayError = error instanceof Error ? error.message : String(error);
      logger.warn?.(`[dsh-my-features] local API gateway could not start: ${state.gatewayError}`);
      return;
    }

    if (!relayWanted) {
      state.relayError = '';
      return;
    }
    if (desiredRelay.port !== 0 && desiredRelay.port === state.gateway.port) {
      // A specific LAN address can share the gateway port (different bind
      // address), but a wildcard bind cannot coexist with the loopback one.
      const wildcard = desiredRelay.host === '0.0.0.0' || desiredRelay.host === '::';
      if (wildcard || desiredRelay.host === desiredGateway.host) {
        state.relayError = 'the LAN relay needs a port of its own (or set a specific LAN address to reuse the gateway port)';
        logger.warn?.(`[dsh-my-features] ${state.relayError}`);
        return;
      }
    }
    try {
      state.relay = await startGatewayLanRelay({
        config: relayConfig,
        log: message => logger.warn?.(`[dsh-my-features LAN relay] ${message}`),
        onTrace: event => logger.debug?.(`[dsh-my-features LAN relay] ${JSON.stringify(event)}`),
      });
      state.relayError = '';
      logger.info?.(`[dsh-my-features] LAN relay listening on ${desiredRelay.host}:${state.relay.port}`);
    } catch (error) {
      state.relayError = error instanceof Error ? error.message : String(error);
      logger.warn?.(`[dsh-my-features] LAN relay could not start: ${state.relayError}`);
    }
  }

  async function syncGateway() {
    while (state.syncInFlight !== null) await state.syncInFlight.catch(() => {});
    const run = syncOnce();
    state.syncInFlight = run;
    try { await run; } finally { if (state.syncInFlight === run) state.syncInFlight = null; }
  }

  function health() {
    return {
      ok: true,
      service: 'dsh-my-features',
      plugin: 'dsh-my-features',
      gateway: { running: state.gateway !== null, port: state.gateway?.port ?? 0, error: state.gatewayError, notice: state.gatewayNotice },
      lan: { running: state.relay !== null, port: state.relay?.port ?? 0, host: state.relay?.host ?? '', error: state.relayError, addresses: rankGatewayLanAddresses(os.networkInterfaces()) },
      models: state.models.length,
    };
  }

  function publicStatus() {
    return {
      ok: true,
      plugin: 'dsh-my-features',
      deleteEnabled: settings.deleteEnabled !== false,
      // The authoritative settings snapshot. The panel rebuilds its form from
      // this on every status refresh, so displayed values can never drift
      // behind what the host is actually running.
      config: { ...settings },
      gateway: {
        enabled: settings.gatewayEnabled === true,
        host: String(settings.gatewayHost ?? '').trim() || '127.0.0.1',
        port: Number(settings.gatewayPort) || 0,
        running: state.gateway !== null,
        actualPort: state.gateway?.port ?? 0,
        error: state.gatewayError,
        notice: state.gatewayNotice,
        keyFingerprint: fingerprint(keyState.local),
      },
      lan: {
        enabled: settings.lanEnabled === true,
        host: String(settings.lanHost ?? '').trim() || '0.0.0.0',
        port: Number(settings.lanPort) || 0,
        running: state.relay !== null,
        actualPort: state.relay?.port ?? 0,
        error: state.relayError,
        keyFingerprint: fingerprint(keyState.lan),
        addresses: rankGatewayLanAddresses(os.networkInterfaces()),
      },
      models: state.models,
      selection: defaultSelection() ?? null,
    };
  }

  async function handleGatewayApi(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    if (!Object.values(managementRoutes).includes(pathname)) return false;
    if (!sameOrigin(req)) {
      sendGatewayJson(res, 403, { ok: false, error: 'forbidden: origin mismatch' });
      return true;
    }
    if (req.method === 'GET' && pathname === managementRoutes.status) {
      sendGatewayJson(res, 200, publicStatus());
      return true;
    }
    if (req.method === 'POST' && pathname === managementRoutes.rotate) {
      const scope = String((await readSmallJson(req, res)?.scope ?? 'local'));
      if (scope !== 'local' && scope !== 'lan') {
        sendGatewayJson(res, 400, { ok: false, error: 'scope must be local or lan' });
        return true;
      }
      const minted = generateGatewayKey(scope === 'local' ? 'dshmf' : 'dshmf-lan');
      const persisted = await persistKey(scope, minted);
      sendGatewayJson(res, 200, { ok: true, scope, key: minted, fingerprint: fingerprint(minted), persisted });
      return true;
    }
    if (req.method === 'POST' && pathname === managementRoutes.refresh) {
      await syncGateway();
      sendGatewayJson(res, 200, publicStatus());
      return true;
    }
    sendGatewayJson(res, 404, { ok: false, error: `no route for ${req.method} ${pathname}` });
    return true;
  }

  ctx.inject(['webServer'], hostCtx => {
    // Settings-page panel endpoints. The browser can only reach the DSH web
    // server, so the status snapshot and the config write live here (the
    // gateway listener keeps its own OpenAI/Anthropic surface only).
    hostCtx.effect(() => hostCtx.webServer.register({
      kind: 'exact',
      path: '/dsh-my-features/status',
      handler: (request, response) => {
        if (!sameOrigin(request)) {
          sendJson(response, 403, { ok: false, error: 'forbidden: origin mismatch' });
          return;
        }
        sendJson(response, 200, publicStatus());
      },
    }), 'dsh-my-features: status route');

    hostCtx.effect(() => hostCtx.webServer.register({
      kind: 'exact',
      path: '/dsh-my-features/config',
      handler: async (request, response) => {
        if (!sameOrigin(request)) {
          sendJson(response, 403, { ok: false, error: 'forbidden: origin mismatch' });
          return;
        }
        const patch = await readJsonBody(request);
        if (patch === null || typeof patch !== 'object') {
          sendJson(response, 400, { ok: false, error: 'invalid JSON body' });
          return;
        }
        const entry = ctx.fiber && ctx.fiber.entry;
        const editor = typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined;
        if (!entry || !editor) {
          sendJson(response, 500, { ok: false, error: 'config editor unavailable in this profile' });
          return;
        }
        const next = { ...settings };
        for (const key of Object.keys(configDefaults)) {
          if (patch[key] !== undefined) next[key] = patch[key];
        }
        next.gatewayPort = Math.min(65535, Math.max(0, Math.trunc(Number(next.gatewayPort)) || 0));
        next.lanPort = Math.min(65535, Math.max(0, Math.trunc(Number(next.lanPort)) || 0));
        try {
          // Persisting through the config editor restarts the plugin, so the
          // gateway relaunches with the new bind/port/model selection.
          await editor.edit(entry, () => ({ ...next }));
          sendJson(response, 200, { ok: true });
        } catch (err) {
          sendJson(response, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      },
    }), 'dsh-my-features: config route');
  });

  ctx.inject(['webServer'], hostCtx => {
    // Panel helpers modeled on dsh-get-it-for-free's GatewayCard: key
    // inspection, rotation and a loopback self-test, all served from the DSH
    // web server so the browser never needs CORS to the gateway listener.
    hostCtx.effect(() => hostCtx.webServer.register({
      kind: 'exact',
      path: '/dsh-my-features/key',
      handler: async (request, response) => {
        if (!sameOrigin(request)) {
          sendJson(response, 403, { ok: false, error: 'forbidden: origin mismatch' });
          return;
        }
        await ensureKey('local', 'dshmf');
        sendJson(response, 200, { ok: true, key: keyState.local, fingerprint: fingerprint(keyState.local) });
      },
    }), 'dsh-my-features: key route');

    hostCtx.effect(() => hostCtx.webServer.register({
      kind: 'exact',
      path: '/dsh-my-features/rotate-key',
      handler: async (request, response) => {
        if (!sameOrigin(request)) {
          sendJson(response, 403, { ok: false, error: 'forbidden: origin mismatch' });
          return;
        }
        const minted = generateGatewayKey('dshmf');
        const persisted = await persistKey('local', minted);
        // Restart the listeners so the old key stops accepting requests.
        await syncGateway();
        sendJson(response, 200, { ok: true, key: minted, fingerprint: fingerprint(minted), persisted });
      },
    }), 'dsh-my-features: rotate-key route');

    hostCtx.effect(() => hostCtx.webServer.register({
      kind: 'exact',
      path: '/dsh-my-features/self-test',
      handler: async (request, response) => {
        if (!sameOrigin(request)) {
          sendJson(response, 403, { ok: false, error: 'forbidden: origin mismatch' });
          return;
        }
        const port = state.gateway?.port ?? 0;
        if (!(port > 0)) {
          sendJson(response, 200, { ok: true, reachable: false, reason: 'gateway not running' });
          return;
        }
        const base = `http://127.0.0.1:${port}`;
        try {
          const healthRes = await fetch(`${base}/health`);
          const withKey = await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${keyState.local}` } });
          const withoutKey = await fetch(`${base}/v1/models`);
          let modelCount = 0;
          if (withKey.ok) {
            const body = await withKey.json();
            modelCount = Array.isArray(body?.data) ? body.data.length : 0;
          }
          sendJson(response, 200, {
            ok: true,
            reachable: healthRes.ok,
            models: modelCount,
            authStatus: withKey.status,
            authEnforced: withoutKey.status === 401,
          });
        } catch (error) {
          sendJson(response, 200, { ok: true, reachable: false, reason: error instanceof Error ? error.message : String(error) });
        }
      },
    }), 'dsh-my-features: self-test route');
  });

  ctx.effect(() => {
    void syncGateway().catch(error => logger.warn?.(`[dsh-my-features] gateway startup failed: ${error instanceof Error ? error.message : String(error)}`));
    return () => {
      state.disposed = true;
      void closeGateway(state.relay);
      void closeGateway(state.gateway);
    };
  }, 'dsh-my-features: gateway lifecycle');
}

async function readSmallJson(req, res) {
  try {
    return await readJsonBody(req);
  } catch (error) {
    sendGatewayJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}
