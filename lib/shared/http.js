/** Shared HTTP helpers for the plugin's webServer routes. */

export function sameOrigin(req) {
  const origin = String(req.headers.origin ?? '').trim();
  if (origin === '') return true;
  try {
    const host = String(req.headers.host ?? '').trim();
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

/** Collect and parse the JSON request body; empty body -> {}, bad JSON -> null. */
export async function readJsonBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null;
  }
}
