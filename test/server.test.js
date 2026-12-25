import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 39871;
const TOKEN = 'test-token-0123456789abcdef';
const base = `http://127.0.0.1:${PORT}`;
let proc, dataDir;

const call = (path, { method = 'GET', token = TOKEN, body, headers = {} } = {}) =>
  fetch(base + path, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'markbridge-test-'));
  proc = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(PORT), MARKBRIDGE_TOKEN: TOKEN, MARKBRIDGE_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (let i = 0; i < 50; i++) {
    try { const r = await call('/api/health'); if (r.ok) return; } catch { /* not up */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});

after(() => { proc?.kill('SIGTERM'); if (dataDir) rmSync(dataDir, { recursive: true, force: true }); });

test('auth required on /api/*', async () => {
  assert.equal((await call('/api/health', { token: null })).status, 401);
  assert.equal((await call('/api/profiles', { token: 'wrong' })).status, 401);
  assert.equal((await call('/api/health')).status, 200);
});

test('host and CORS rejection', async () => {
  const badHostStatus = await new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port: PORT, path: '/api/health',
      headers: { Authorization: `Bearer ${TOKEN}`, Host: 'evil.example' } },
      res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    r.on('error', reject); r.end();
  });
  assert.equal(badHostStatus, 403);
  const evilOrigin = await call('/api/profiles', { headers: { Origin: 'https://evil.example' } });
  assert.equal(evilOrigin.status, 403);
  assert.notEqual(evilOrigin.headers.get('access-control-allow-origin'), '*');
  const extOrigin = await call('/api/profiles', { headers: { Origin: 'chrome-extension://abcdefghijklmnop' } });
  assert.equal(extOrigin.headers.get('access-control-allow-origin'), 'chrome-extension://abcdefghijklmnop');
});

test('mutations require JSON content-type', async () => {
  const r = await fetch(base + '/api/profiles', {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'text/plain' },
    body: '{"name":"x"}',
  });
  assert.equal(r.status, 415);
});

test('push/pull, empty rejection, version conflict, unsafe URL dropped', async () => {
  const created = await (await call('/api/profiles', {
    method: 'POST', body: { name: 'Chrome Test', type: 'browser', browserKind: 'chrome' },
  })).json();
  const id = created.profile?.id || created.id;
  assert.ok(id, JSON.stringify(created));

  const tree = {
    bar: [
      { title: 'Example', url: 'https://example.com/' },
      { title: 'Evil', url: 'javascript:alert(1)' },
    ],
    other: [], mobile: [], menu: [{ title: 'Menu', url: 'https://menu.example/' }],
  };
  const push = await call(`/api/profiles/${id}/sync/push`, { method: 'POST', body: { tree } });
  assert.equal(push.status, 200, await push.clone().text());

  const pull = await (await call(`/api/profiles/${id}/sync/pull`)).json();
  const urls = JSON.stringify(pull.tree);
  assert.ok(urls.includes('https://example.com/'));
  assert.ok(!urls.includes('javascript:'));
  assert.equal(pull.servedProfileId, id);
  assert.equal(typeof pull.version, 'number');

  const empty = await call(`/api/profiles/${id}/sync/push`, {
    method: 'POST', body: { tree: { bar: [], other: [], mobile: [], menu: [] } },
  });
  assert.equal(empty.status, 422);
  assert.equal((await empty.json()).code, 'EMPTY_TREE');

  const conflict = await call(`/api/profiles/${id}/tree`, {
    method: 'PUT', body: { tree, expectedVersion: pull.version + 99 },
  });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).code, 'VERSION_CONFLICT');
});

test('MARKBRIDGE_ALLOWED_HOSTS extends Host + CORS allowlists', async () => {
  const port2 = 39872;
  const dir2 = mkdtempSync(join(tmpdir(), 'markbridge-test-hosts-'));
  const proc2 = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port2),
      HOST: '0.0.0.0',
      MARKBRIDGE_TOKEN: TOKEN,
      MARKBRIDGE_DATA_DIR: dir2,
      // Scheme/port/bracket forms must normalize; junk and wildcards ignored.
      MARKBRIDGE_ALLOWED_HOSTS: 'http://myserver.tail1234.ts.net:3847, 192.168.1.50, [fd7a::1], *, bad host!',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const rawCall = ({ host, origin } = {}) => new Promise((resolve, reject) => {
    const headers = { Authorization: `Bearer ${TOKEN}` };
    if (host) headers.Host = host;
    if (origin) headers.Origin = origin;
    const r = request({ host: '127.0.0.1', port: port2, path: '/api/health', headers },
      res => {
        res.resume();
        res.on('end', () => resolve({
          status: res.statusCode,
          acao: res.headers['access-control-allow-origin'] || null,
        }));
      });
    r.on('error', reject); r.end();
  });
  try {
    for (let i = 0; i < 50; i++) {
      try { if ((await rawCall({ host: 'localhost' })).status === 200) break; } catch { /* not up */ }
      await new Promise(r => setTimeout(r, 100));
    }
    // Allowlisted LAN/Tailscale hosts pass, with or without port.
    assert.equal((await rawCall({ host: 'myserver.tail1234.ts.net:3847' })).status, 200);
    assert.equal((await rawCall({ host: '192.168.1.50:3847' })).status, 200);
    assert.equal((await rawCall({ host: '[fd7a::1]:3847' })).status, 200);
    // Non-allowlisted hosts still 403 (wildcard entry must not widen).
    assert.equal((await rawCall({ host: 'evil.example' })).status, 403);
    assert.equal((await rawCall({ host: 'other.tail1234.ts.net' })).status, 403);
    // CORS reflects http/https origins on allowlisted hosts only.
    const lan = await rawCall({ host: '192.168.1.50', origin: 'http://192.168.1.50:3847' });
    assert.equal(lan.acao, 'http://192.168.1.50:3847');
    const ts = await rawCall({ host: 'myserver.tail1234.ts.net', origin: 'https://myserver.tail1234.ts.net' });
    assert.equal(ts.acao, 'https://myserver.tail1234.ts.net');
    const evil = await rawCall({ host: '192.168.1.50', origin: 'http://evil.example' });
    assert.equal(evil.status, 403);
    assert.equal(evil.acao, null);
  } finally {
    proc2.kill('SIGTERM');
    rmSync(dir2, { recursive: true, force: true });
  }
});

test('security headers present, no sourcePath in list', async () => {
  const r = await call('/api/profiles');
  assert.match(r.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  const list = await r.json();
  assert.ok(!JSON.stringify(list).includes('sourcePath'));
});
