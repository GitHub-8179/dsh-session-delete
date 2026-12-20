/**
 * Independent local API gateway for dsh-my-features.
 *
 * The implementation is deliberately self-contained: it does not import or
 * otherwise depend on an external free-model plugin. It provides the gateway
 * building blocks — a loopback listener, key authentication, bounded body
 * parsing, route middleware, SSE-safe forwarding, optional LAN relay, retrying
 * bind, and explicit lifecycle cleanup — while leaving request execution to
 * the host plugin.
 *
 * @module lib/gateway
 */

import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';

export const GATEWAY_REQUEST_ID_HEADER = 'x-dsh-my-features-request-id';
export const GATEWAY_RELAY_HOP_HEADER = 'x-dsh-my-features-relay-hop';
export const DEFAULT_GATEWAY_PORT = 18726;
export const DEFAULT_GATEWAY_BODY_LIMIT = 8 * 1024 * 1024;
export const DEFAULT_GATEWAY_HEARTBEAT_MS = 15000;

const GATEWAY_PATHS = new Set([
  '/v1/models',
  '/models',
  '/v1/chat/completions',
  '/chat/completions',
  '/v1/responses',
  '/responses',
  '/v1/messages',
  '/messages',
  '/v1/messages/count_tokens',
  '/messages/count_tokens',
]);

/** Mint a key that is not derived from any user-visible identity. */
export function generateGatewayKey(prefix = 'dshmf') {
  return `${prefix}-${crypto.randomBytes(24).toString('base64url')}`;
}

/** Constant-time credential comparison. */
export function gatewayKeyMatches(presented, expected) {
  if (typeof presented !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.byteLength === b.byteLength && crypto.timingSafeEqual(a, b);
}

function bearerOf(req) {
  const header = String(req.headers.authorization ?? '');
  if (header.toLowerCase().startsWith('bearer ')) return header.slice(7).trim();
  const key = req.headers['x-api-key'];
  return typeof key === 'string' ? key.trim() : '';
}

export function gatewayAuthorized(req, key) {
  return gatewayKeyMatches(bearerOf(req), key);
}

function gatewayHttpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

export async function readGatewayBody(req, maxBytes = DEFAULT_GATEWAY_BODY_LIMIT) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw gatewayHttpError(413, 'request body too large');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw gatewayHttpError(400, 'request body is not valid JSON');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw gatewayHttpError(400, 'request body must be a JSON object');
  }
  return value;
}

export function gatewayCorsHeaders() {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type, x-api-key',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-max-age': '600',
  };
}

export function sendGatewayJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...gatewayCorsHeaders(),
    ...extraHeaders,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

export function sendGatewayOpenAiError(res, status, type, message, code = null) {
  sendGatewayJson(res, status, { error: { message, type, param: null, code } });
}

export function sendGatewayAnthropicError(res, status, type, message) {
  sendGatewayJson(res, status, { type: 'error', error: { type, message: String(message) } });
}

function isLoopbackIp(ip) {
  return ip === '::1' || ip.startsWith('127.');
}

/** Resolve and verify that a host is loopback-only, returning a safe bind IP. */
export async function resolveLoopbackGatewayBind(host) {
  const value = String(host ?? '').trim() || '127.0.0.1';
  const literal = value.replace(/^\[|\]$/g, '');
  if (net.isIP(literal)) {
    if (!isLoopbackIp(literal)) throw new Error(`the gateway binds a loopback address only (got ${value})`);
    return literal;
  }
  let addresses;
  try {
    addresses = await dns.promises.lookup(literal, { all: true, verbatim: true });
  } catch (error) {
    throw new Error(`could not resolve the gateway bind host "${value}" (${error?.message ?? error})`);
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new Error(`the gateway bind host "${value}" resolved to no address`);
  }
  const routable = addresses.find(address => !isLoopbackIp(address.address));
  if (routable !== undefined) {
    throw new Error(`the gateway binds a loopback address only — "${value}" resolves to ${routable.address}`);
  }
  return addresses[0].address;
}

export function classifyGatewayBindError(error) {
  const code = String(error?.code ?? '');
  if (code === 'EACCES' || code === 'EPERM') {
    return {
      kind: 'held',
      code,
      retryable: true,
      hint: 'another process already owns this port; on Windows a 0.0.0.0 listener may surface as EACCES rather than EADDRINUSE',
    };
  }
  if (code === 'EADDRINUSE') return { kind: 'in-use', code, retryable: true, hint: 'another process already owns this port' };
  if (code === 'EADDRNOTAVAIL') return { kind: 'unavailable', code, retryable: false, hint: 'the resolved loopback address is not on this machine' };
  return { kind: 'unknown', code, retryable: false, hint: '' };
}

function gatewayBindFailure(error) {
  const verdict = classifyGatewayBindError(error);
  return {
    code: verdict.code,
    kind: verdict.kind,
    message: String(error?.message ?? error),
    hint: verdict.hint,
  };
}

function listenOnce(server, port, address) {
  return new Promise((resolve, reject) => {
    const onError = error => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(server.address()?.port ?? 0);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, address);
  });
}

const delay = ms => new Promise(resolve => { setTimeout(resolve, ms); });

/** Retry a temporary bind failure and then scan nearby ports or use an ephemeral port. */
export async function bindGatewayPort(server, {
  address,
  port,
  attempts = 4,
  backoffMs = 150,
  scan = 10,
  log = () => {},
} = {}) {
  const requested = Number.isFinite(Number(port)) && Number(port) > 0 ? Math.trunc(Number(port)) : 0;
  if (requested === 0) {
    return { port: await listenOnce(server, 0, address), requested: 0, fellBack: false, bindError: null };
  }
  let last = null;
  for (let attempt = 0; attempt < Math.max(1, attempts); attempt += 1) {
    try {
      return { port: await listenOnce(server, requested, address), requested, fellBack: false, bindError: null };
    } catch (error) {
      last = error;
      const verdict = classifyGatewayBindError(error);
      if (!verdict.retryable) throw error;
      log(`port ${requested} is not available yet (${verdict.code}); retrying`);
      if (attempt < attempts - 1) await delay(backoffMs * 2 ** attempt);
    }
  }
  for (let offset = 1; offset <= Math.max(0, scan) && requested + offset <= 65535; offset += 1) {
    try {
      return { port: await listenOnce(server, requested + offset, address), requested, fellBack: true, bindError: last };
    } catch (error) {
      last = error;
      if (!classifyGatewayBindError(error).retryable) throw error;
    }
  }
  return { port: await listenOnce(server, 0, address), requested, fellBack: true, bindError: last };
}

const NO_TRACE = { step() {}, setOutcome() {} };

function traceGatewayRequest(req, res, hop, onTrace) {
  let pathname;
  try {
    pathname = new URL(req.url ?? '/', 'http://localhost').pathname.replace(/\/+$/, '') || '/';
  } catch {
    return NO_TRACE;
  }
  const started = performance.now();
  const requestId = crypto.randomBytes(16).toString('hex');
  const parent = req.headers[GATEWAY_REQUEST_ID_HEADER];
  const parentId = hop === 'relay'
    && req.headers[GATEWAY_RELAY_HOP_HEADER] === '1'
    && typeof parent === 'string'
    && /^[a-f0-9]{32}$/.test(parent)
    ? parent
    : undefined;
  let ended = false;
  let outcome = 'completed';
  const step = (stage, fields = {}) => {
    if (ended) return;
    try {
      onTrace({
        requestId,
        ...(parentId === undefined ? {} : { parentId }),
        hop,
        method: req.method,
        path: pathname,
        stage,
        at: Date.now(),
        elapsedMs: Math.round((performance.now() - started) * 1000) / 1000,
        ...fields,
      });
    } catch {
      // Diagnostics must never interrupt a request.
    }
  };
  const end = stage => {
    if (ended) return;
    step(stage, {
      status: res.headersSent ? res.statusCode : null,
      outcome: stage === 'aborted' ? 'aborted' : res.statusCode >= 400 ? 'failed' : outcome,
    });
    ended = true;
    req.off('aborted', onAbort);
    res.off('finish', onFinish);
    res.off('close', onClose);
  };
  const onAbort = () => end('aborted');
  const onFinish = () => end('finished');
  const onClose = () => end(res.writableFinished ? 'finished' : 'aborted');
  req.once('aborted', onAbort);
  res.once('finish', onFinish);
  res.once('close', onClose);
  res.setHeader(GATEWAY_REQUEST_ID_HEADER, requestId);
  step('received');
  return { requestId, step, setOutcome: value => { outcome = value; } };
}

export function startGatewayHeartbeat(res, intervalMs = DEFAULT_GATEWAY_HEARTBEAT_MS) {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return () => {};
  const timer = setInterval(() => {
    if (res.writableEnded === true || res.destroyed === true) return;
    res.write(': ping\n\n');
  }, intervalMs);
  timer.unref?.();
  const stop = () => clearInterval(timer);
  res.once('close', stop);
  return stop;
}

function openGatewayStreamHeaders(res, heartbeatMs = DEFAULT_GATEWAY_HEARTBEAT_MS) {
  res.writeHead(200, {
    ...gatewayCorsHeaders(),
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  startGatewayHeartbeat(res, heartbeatMs);
}

/**
 * Start the local gateway.
 *
 * @param {object} options
 * @param {() => {enabled:boolean, host:string, port:number, key:string}} options.config
 * @param {(request:object,onChunk:(chunk:object)=>void)=>Promise<object>} options.complete
 * @param {()=>Array<object>} [options.modelRows]
 * @param {(message:string)=>void} [options.log]
 * @param {(event:object)=>void} [options.onTrace]
 * @param {()=>object} [options.health]
 * @param {(req:object,res:object)=>Promise<boolean>|boolean} [options.handleRequest]
 * @param {number} [options.bodyLimit]
 * @param {number} [options.heartbeatMs]
 */
export async function startLocalGateway({
  config,
  complete,
  modelRows = () => [],
  log = () => {},
  onTrace = () => {},
  health = () => ({ ok: true, service: 'dsh-my-features' }),
  handleRequest,
  bodyLimit = DEFAULT_GATEWAY_BODY_LIMIT,
  heartbeatMs = DEFAULT_GATEWAY_HEARTBEAT_MS,
}) {
  const server = http.createServer((req, res) => {
    const trace = traceGatewayRequest(req, res, 'gateway', onTrace);
    void handleGateway(req, res, trace).catch(error => {
      trace.setOutcome('failed');
      log(`request failed: ${error?.message ?? error}`);
      if (!res.headersSent) {
        const status = Number(error?.statusCode);
        const code = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;
        sendGatewayOpenAiError(res, code, code === 500 ? 'server_error' : 'invalid_request_error', String(error?.message ?? error));
      } else res.end();
    });
  });

  async function handleGateway(req, res, trace) {
    if (handleRequest && await handleRequest(req, res)) return;
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const settings = typeof config === 'function' ? config() : config;
    if (!settings.enabled) {
      sendGatewayOpenAiError(res, 503, 'service_unavailable', 'the local API gateway is switched off');
      return;
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, gatewayCorsHeaders());
      res.end();
      return;
    }
    if (req.method === 'GET' && (pathname === '/' || pathname === '/health')) {
      sendGatewayJson(res, 200, health());
      return;
    }
    if (!gatewayAuthorized(req, settings.key)) {
      sendGatewayOpenAiError(res, 401, 'invalid_request_error', 'missing or invalid API key');
      return;
    }
    if (req.method === 'GET' && (pathname === '/v1/models' || pathname === '/models')) {
      sendGatewayJson(res, 200, { object: 'list', data: modelRows() });
      return;
    }
    if (req.method === 'POST' && GATEWAY_PATHS.has(pathname)) {
      await serveGatewayCompletion(req, res, complete, bodyLimit, heartbeatMs, trace, pathname);
      return;
    }
    sendGatewayOpenAiError(res, 404, 'not_found_error', `no route for ${req.method} ${pathname}`);
  }

  const initial = typeof config === 'function' ? config() : config;
  const bindAddress = await resolveLoopbackGatewayBind(initial.host);
  const requestedPort = Number.isFinite(Number(initial.port)) ? Math.trunc(Number(initial.port)) : 0;
  const bound = await bindGatewayPort(server, {
    address: bindAddress,
    port: requestedPort,
    log: message => log(`bind: ${message}`),
  });
  server.on('error', error => log(`listener error: ${error?.message ?? error}`));
  if (bound.fellBack) {
    const verdict = classifyGatewayBindError(bound.bindError);
    log(`port ${bound.requested} is taken (${verdict.code}); listening on ${bound.port} instead${verdict.hint === '' ? '' : ` — ${verdict.hint}`}`);
  }
  return {
    server,
    port: bound.port,
    requestedPort: bound.requested,
    host: initial.host || '127.0.0.1',
    fellBack: bound.fellBack,
    bindError: bound.fellBack ? gatewayBindFailure(bound.bindError) : null,
    close: () => new Promise(resolve => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

async function serveGatewayCompletion(req, res, complete, bodyLimit, heartbeatMs, trace, pathname) {
  const controller = new AbortController();
  const socket = req.socket;
  const abort = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  req.once('aborted', abort);
  socket?.once('close', abort);
  res.once('close', abort);
  if (req.aborted || req.destroyed || socket?.destroyed) abort();
  try {
    const body = await readGatewayBody(req, bodyLimit);
    trace.step('body_received');
    let sawDelta = false;
    const onChunk = chunk => {
      if (!sawDelta && isGatewayContentChunk(chunk)) {
        sawDelta = true;
        trace.step('first_delta');
      }
    };
    // `complete` owns the wire protocol. The gateway owns the transport
    // details around it: bounded parsing, cancellation, heartbeat, tracing
    // and deterministic response cleanup.
    const result = await complete({
      req,
      res,
      pathname,
      body,
      signal: controller.signal,
      onChunk,
      openStreamHeaders: () => openGatewayStreamHeaders(res, heartbeatMs),
    });
    const outcome = result?.error !== undefined ? 'failed' : result?.truncated === true ? 'truncated' : 'completed';
    trace.setOutcome(outcome);
    trace.step('generation_finished', { outcome });
    return result;
  } finally {
    req.removeListener('aborted', abort);
    socket?.removeListener('close', abort);
    res.removeListener('close', abort);
  }
}

function isGatewayContentChunk(chunk) {
  if (!chunk || typeof chunk !== 'object') return false;
  if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') return typeof chunk.text === 'string' && chunk.text.length > 0;
  if (chunk.type === 'tool-call-delta') return typeof chunk.argumentsDelta === 'string' && chunk.argumentsDelta.length > 0;
  return false;
}

/**
 * Optional LAN relay. It uses a separate key, an explicit path allowlist, and
 * re-authenticates to the loopback gateway with that gateway's own key.
 */
export async function startGatewayLanRelay({ config, log = () => {}, onTrace = () => {} }) {
  const server = http.createServer((req, res) => {
    const trace = traceGatewayRequest(req, res, 'relay', onTrace);
    void relay(req, res, trace).catch(error => {
      trace.setOutcome('failed');
      log(`LAN relay request failed: ${error?.message ?? error}`);
      if (!res.headersSent) sendGatewayOpenAiError(res, 502, 'server_error', String(error?.message ?? error));
      else res.end();
    });
  });

  async function relay(req, res, trace) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    if (req.method === 'OPTIONS') {
      res.writeHead(204, gatewayCorsHeaders());
      res.end();
      return;
    }
    const settings = typeof config === 'function' ? config() : config;
    if (!settings.enabled) {
      sendGatewayOpenAiError(res, 503, 'service_unavailable', 'the LAN relay is switched off');
      return;
    }
    if (!gatewayAuthorized(req, settings.lanKey)) {
      sendGatewayOpenAiError(res, 401, 'invalid_request_error', 'missing or invalid LAN key');
      return;
    }
    if (req.headers[GATEWAY_RELAY_HOP_HEADER] !== undefined) {
      sendGatewayOpenAiError(res, 508, 'server_error', 'the LAN relay would be dialing itself — give it a port of its own');
      return;
    }
    if (!(settings.targetPort > 0)) {
      sendGatewayOpenAiError(res, 503, 'service_unavailable', 'the local gateway is not running');
      return;
    }
    if (!GATEWAY_PATHS.has(pathname)) {
      sendGatewayOpenAiError(res, 404, 'not_found_error', `no route for ${req.method} ${pathname}`);
      return;
    }
    const headers = { ...req.headers };
    delete headers.host;
    delete headers.connection;
    delete headers['x-api-key'];
    delete headers.authorization;
    headers.authorization = `Bearer ${settings.localKey}`;
    headers[GATEWAY_RELAY_HOP_HEADER] = '1';
    delete headers[GATEWAY_REQUEST_ID_HEADER];
    if (trace.requestId !== undefined) headers[GATEWAY_REQUEST_ID_HEADER] = trace.requestId;
    trace.step('relay_dispatch');
    const target = http.request({
      host: '127.0.0.1',
      port: settings.targetPort,
      method: req.method,
      path: `${pathname}${url.search}`,
      headers,
    });
    target.once('socket', socket => {
      if (socket.connecting) socket.once('connect', () => trace.step('relay_connected'));
      else trace.step('relay_connected');
    });
    req.once('end', () => trace.step('body_received'));
    target.on('response', upstream => {
      const relayed = { ...upstream.headers };
      delete relayed.connection;
      delete relayed['keep-alive'];
      delete relayed['transfer-encoding'];
      if (trace.requestId !== undefined) relayed[GATEWAY_REQUEST_ID_HEADER] = trace.requestId;
      res.writeHead(upstream.statusCode ?? 502, relayed);
      upstream.pipe(res);
    });
    target.on('error', error => {
      trace.setOutcome('failed');
      log(`LAN relay upstream failed: ${error?.message ?? error}`);
      if (!res.headersSent) sendGatewayOpenAiError(res, 502, 'server_error', 'the local gateway did not answer');
      else res.end();
    });
    res.once('close', () => {
      if (!res.writableEnded) target.destroy();
    });
    req.pipe(target);
  }

  const desired = typeof config === 'function' ? config() : config;
  const host = String(desired.host ?? '').trim() || '0.0.0.0';
  const wanted = Number(desired.port);
  const port = await new Promise((resolve, reject) => {
    const onError = error => reject(error);
    server.once('error', onError);
    server.listen(Number.isFinite(wanted) && wanted > 0 ? Math.trunc(wanted) : 0, host, () => {
      server.off('error', onError);
      server.on('error', error => log(`LAN relay error: ${error?.message ?? error}`));
      resolve(server.address()?.port ?? 0);
    });
  });
  return {
    server,
    port,
    host,
    close: () => new Promise(resolve => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

const VIRTUAL_IFACE = /(vethernet|hyper-?v|wsl|virtualbox|vmware|docker|br-|veth|tailscale|zerotier|utun|awdl|llw|anpi|^(?:tun|tap|utun)\d|loopback|bluetooth|wi-?fi direct|local area connection\*|virtual|虚拟|环回|蓝牙|隧道)/i;

/** Rank externally reachable IPv4 addresses for an optional LAN relay. */
export function rankGatewayLanAddresses(interfaces) {
  const rows = [];
  const seen = new Set();
  for (const [name, entries] of Object.entries(interfaces ?? {})) {
    for (const entry of entries ?? []) {
      if (entry?.family !== 'IPv4' || entry.internal === true) continue;
      const address = String(entry.address ?? '');
      if (address === '' || address.startsWith('169.254.') || seen.has(address)) continue;
      seen.add(address);
      rows.push({ address, virtual: VIRTUAL_IFACE.test(String(name)) });
    }
  }
  rows.sort((a, b) => Number(a.virtual) - Number(b.virtual));
  return rows.map(row => row.address);
}
