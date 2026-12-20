/**
 * Independent gateway unit tests: no DSH profile and no reference plugin are
 * required. Run: node test/gateway.test.mjs
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  generateGatewayKey,
  gatewayKeyMatches,
  resolveLoopbackGatewayBind,
  startLocalGateway,
  startGatewayLanRelay,
} from '../lib/gateway/listener.js';

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok - ${name}`);
  } catch (error) {
    console.error(`  FAIL - ${name}\n    ${error.stack || error.message}`);
    process.exitCode = 1;
  }
}

function request(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

console.log('dsh-my-features gateway tests');

await test('keys are generated and compared in constant time', () => {
  const key = generateGatewayKey();
  assert.match(key, /^dshmf-[A-Za-z0-9_-]+$/);
  assert.equal(gatewayKeyMatches(key, key), true);
  assert.equal(gatewayKeyMatches(`${key}x`, key), false);
  assert.equal(gatewayKeyMatches(undefined, key), false);
});

await test('loopback resolver rejects routable hosts', async () => {
  assert.equal(await resolveLoopbackGatewayBind('127.0.0.1'), '127.0.0.1');
  assert.ok(['127.0.0.1', '::1'].includes(await resolveLoopbackGatewayBind('localhost')));
  await assert.rejects(() => resolveLoopbackGatewayBind('0.0.0.0'), /loopback address only/);
});

await test('gateway enforces health, key and model routes', async () => {
  const key = generateGatewayKey();
  const gateway = await startLocalGateway({
    config: { enabled: true, host: '127.0.0.1', port: 0, key },
    complete: async () => ({ text: 'ok' }),
    modelRows: () => [{ id: 'test-model', object: 'model' }],
  });
  try {
    const health = await request(gateway.port, '/health');
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.text).service, 'dsh-my-features');

    const unauthorized = await request(gateway.port, '/v1/models');
    assert.equal(unauthorized.status, 401);

    const models = await request(gateway.port, '/v1/models', { headers: { authorization: `Bearer ${key}` } });
    assert.equal(models.status, 200);
    assert.equal(JSON.parse(models.text).data[0].id, 'test-model');

    const missing = await request(gateway.port, '/missing', { headers: { 'x-api-key': key } });
    assert.equal(missing.status, 404);
  } finally {
    await gateway.close();
  }
});

await test('LAN relay uses its own key and refuses loops', async () => {
  const localKey = generateGatewayKey();
  const lanKey = generateGatewayKey('dshmf-lan');
  const gateway = await startLocalGateway({
    config: { enabled: true, host: '127.0.0.1', port: 0, key: localKey },
    complete: async () => ({ text: 'ok' }),
    modelRows: () => [],
  });
  const relay = await startGatewayLanRelay({
    config: { enabled: true, host: '127.0.0.1', port: 0, lanKey, localKey, targetPort: gateway.port },
  });
  try {
    const unauthorized = await request(relay.port, '/v1/models');
    assert.equal(unauthorized.status, 401);
    const ok = await request(relay.port, '/v1/models', { headers: { authorization: `Bearer ${lanKey}` } });
    assert.equal(ok.status, 200);
    const loop = await request(relay.port, '/v1/models', { headers: { authorization: `Bearer ${lanKey}`, 'x-dsh-my-features-relay-hop': '1' } });
    assert.equal(loop.status, 508);
  } finally {
    await relay.close();
    await gateway.close();
  }
});

console.log(process.exitCode ? '\nsome gateway tests FAILED' : `\nall ${passed} gateway tests passed`);
