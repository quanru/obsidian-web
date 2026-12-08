const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { createHmac, randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const { test } = require('node:test');

const SERVER_PATH = path.join(__dirname, '../src/server/server.cjs');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

function httpRequest(port, reqPath, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: { host: `127.0.0.1:${port}`, ...headers },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function postJson(port, reqPath, data) {
  const payload = JSON.stringify(data);
  const res = await httpRequest(port, reqPath, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-vault-ui': '1',
      'content-length': Buffer.byteLength(payload),
    },
    body: payload,
  });
  return { status: res.status, headers: res.headers, json: res.body.length ? JSON.parse(res.body.toString('utf8')) : null };
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

async function withServer(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidian-web-sec-'));
  const vault = path.join(root, 'vault');
  const outside = path.join(root, 'outside');
  const assets = path.join(root, 'assets');
  const session = path.join(root, 'session');
  fs.mkdirSync(vault, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(assets, { recursive: true });
  fs.mkdirSync(session, { recursive: true });

  const keyFile = path.join(session, 'key');
  const key = randomBytes(32);
  fs.writeFileSync(keyFile, key, { mode: 0o600 });
  const sign = v => createHmac('sha256', key).update(v).digest('hex');

  fs.writeFileSync(path.join(assets, 'package.json'), JSON.stringify({ version: '1.14.4' }));
  fs.writeFileSync(path.join(assets, 'main.js'), 'secret main');
  fs.writeFileSync(path.join(assets, 'starter.js'), 'secret starter');
  fs.writeFileSync(path.join(assets, 'index.html'), '<!doctype html><html><head></head><body class="theme-dark"></body></html>');
  fs.writeFileSync(path.join(assets, 'vault-ui.js'), 'console.log("vault-ui");');
  fs.writeFileSync(path.join(assets, 'app.js'), 'function app(){return 1;}\n'.repeat(200));

  fs.writeFileSync(path.join(outside, 'secret.md'), 'TOP SECRET');
  fs.mkdirSync(path.join(vault, 'dir'), { recursive: true });
  fs.mkdirSync(path.join(vault, 'dir2'), { recursive: true });
  fs.writeFileSync(path.join(vault, 'dir', 'note.md'), 'hello note');
  fs.writeFileSync(path.join(vault, 'dir2', 'note.md'), 'hello dir2');
  fs.writeFileSync(path.join(vault, 'big.md'), 'x'.repeat(70000));
  fs.symlinkSync(path.join(outside, 'secret.md'), path.join(vault, 'link.md'));
  fs.symlinkSync(outside, path.join(vault, 'linkdir'));

  const port = await getFreePort();
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: {
      ...process.env,
      VAULT_UI_VAULT: vault,
      VAULT_UI_ASSETS: assets,
      VAULT_UI_KEY: keyFile,
      PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d.toString(); });

  try {
    await waitFor(async () => {
      try {
        const res = await httpRequest(port, '/_local/ready', { headers: { authorization: sign('ready') } });
        return res.status === 204;
      } catch {
        return false;
      }
    }, 5000);

    const virtualRoot = '/vault/' + path.basename(vault);
    await fn({ port, root, vault, outside, assets, session, virtualRoot, sign });
  } catch (err) {
    if (stderr) err.message += '\nServer stderr:\n' + stderr;
    throw err;
  } finally {
    try {
      await httpRequest(port, '/_local/stop', { method: 'POST', headers: { authorization: sign('stop') } });
    } catch {}
    child.kill('SIGTERM');
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('symlinks are excluded from watchSnapshot/readdir and post-warmup swaps fail with EACCES', async () => {
  await withServer(async ({ port, vault, outside, virtualRoot }) => {
    // 1. Symlinks excluded from watchSnapshot and readdir
    const snap = (await postJson(port, '/_local/fs', {
      operation: 'watchSnapshot',
      args: [virtualRoot, true],
    })).json.value;
    assert.equal(Object.hasOwn(snap, 'link.md'), false);
    assert.equal(Object.hasOwn(snap, 'linkdir'), false);
    assert.equal(Object.hasOwn(snap, 'linkdir/secret.md'), false);
    assert.equal(Object.hasOwn(snap, 'dir/note.md'), true);

    const entries = (await postJson(port, '/_local/fs', {
      operation: 'readdir',
      args: [virtualRoot],
    })).json.value;
    assert.equal(entries.includes('link.md'), false);
    assert.equal(entries.includes('linkdir'), false);
    assert.equal(entries.includes('dir'), true);

    // Direct access to symlink fails with EACCES (and exists returns false)
    assert.equal((await postJson(port, '/_local/fs', { operation: 'exists', args: [`${virtualRoot}/link.md`] })).json.value, false);
    assert.equal((await postJson(port, '/_local/fs', { operation: 'stat', args: [`${virtualRoot}/link.md`] })).json.error.code, 'EACCES');

    // 2. Warm up caches for dir/note.md and dir2/note.md
    assert.equal((await postJson(port, '/_local/fs', { operation: 'stat', args: [`${virtualRoot}/dir/note.md`] })).json.value.file, true);
    const readRes = (await postJson(port, '/_local/fs', { operation: 'readFile', args: [`${virtualRoot}/dir/note.md`] })).json;
    assert.equal(Buffer.from(readRes.value, 'base64').toString('utf8'), 'hello note');
    const batchRes = (await postJson(port, '/_local/read-batch', [`${virtualRoot}/dir/note.md`])).json;
    assert.equal(batchRes[0].text, 'hello note');

    // Swap leaf dir/note.md to symlink: readFile & read-batch MUST reject immediately with EACCES
    fs.unlinkSync(path.join(vault, 'dir', 'note.md'));
    fs.symlinkSync(path.join(outside, 'secret.md'), path.join(vault, 'dir', 'note.md'));

    assert.equal((await postJson(port, '/_local/fs', { operation: 'readFile', args: [`${virtualRoot}/dir/note.md`] })).json.error.code, 'EACCES');
    assert.equal((await postJson(port, '/_local/read-batch', [`${virtualRoot}/dir/note.md`])).json[0].error, 'EACCES');

    // Wait for watcher to invalidate index; stat must return EACCES and exists must return false
    await waitFor(async () => {
      const st = (await postJson(port, '/_local/fs', { operation: 'stat', args: [`${virtualRoot}/dir/note.md`] })).json;
      return st.error?.code === 'EACCES';
    });
    assert.equal((await postJson(port, '/_local/fs', { operation: 'exists', args: [`${virtualRoot}/dir/note.md`] })).json.value, false);

    // 3. Warm up dir2/note.md, then swap ancestor directory dir2 to symlink
    assert.equal((await postJson(port, '/_local/fs', { operation: 'stat', args: [`${virtualRoot}/dir2/note.md`] })).json.value.file, true);
    fs.rmSync(path.join(vault, 'dir2'), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(vault, 'dir2'));

    await waitFor(async () => {
      const r = (await postJson(port, '/_local/fs', { operation: 'readFile', args: [`${virtualRoot}/dir2/secret.md`] })).json;
      return r.error?.code === 'EACCES';
    });
    assert.equal((await postJson(port, '/_local/read-batch', [`${virtualRoot}/dir2/secret.md`])).json[0].error, 'EACCES');
    assert.equal((await postJson(port, '/_local/fs', { operation: 'exists', args: [`${virtualRoot}/dir2/secret.md`] })).json.value, false);
  });
});

test('racy-clean writeMarkdown conflict check remains 100% disk-authoritative (ESTALE)', async () => {
  await withServer(async ({ port, vault, session, virtualRoot }) => {
    const noteVirt = `${virtualRoot}/racy.md`;
    const noteDisk = path.join(vault, 'racy.md');

    const initialBytes = Buffer.from('AAAA-1111');
    const first = (await postJson(port, '/_local/fs', {
      operation: 'writeFile',
      args: [noteVirt, initialBytes.toString('base64')],
    })).json;
    assert.equal(typeof first.revision, 'string');
    const st = fs.statSync(noteDisk);

    // Overwrite on disk with same byte length and identical mtime/atime (racy-clean!)
    const diskBytes = Buffer.from('BBBB-2222');
    fs.writeFileSync(noteDisk, diskBytes);
    fs.utimesSync(noteDisk, st.atime, st.mtime);

    // Attempt stale write with old revision -> MUST fail with ESTALE and preserve disk content
    const browserBytes = Buffer.from('CCCC-3333');
    const conflict = (await postJson(port, '/_local/fs', {
      operation: 'writeFile',
      args: [noteVirt, browserBytes.toString('base64')],
      expectedRevision: first.revision,
    })).json;
    assert.equal(conflict.error?.code, 'ESTALE');
    assert.deepEqual(fs.readFileSync(noteDisk), diskBytes);

    const conflictsDir = path.join(session, 'conflicts');
    assert.equal(fs.statSync(conflictsDir).mode & 0o077, 0);
    const [editDir] = fs.readdirSync(conflictsDir);
    const recovery = path.join(conflictsDir, editDir, 'racy.md');
    assert.deepEqual(fs.readFileSync(recovery), browserBytes);
    assert.equal(fs.statSync(recovery).mode & 0o077, 0);
  });
});

test('static assets support ETag, 304, gzip, blocklist, while / and /_local/* keep no-store', async () => {
  await withServer(async ({ port, assets, virtualRoot }) => {
    // Static asset gzip + ETag + Cache-Control: private, no-cache
    const res1 = await httpRequest(port, '/app.js', { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(res1.status, 200);
    assert.equal(res1.headers['cache-control'], 'private, no-cache');
    assert.equal(res1.headers['x-content-type-options'], 'nosniff');
    assert.equal(res1.headers['referrer-policy'], 'no-referrer');
    assert.equal(res1.headers['content-encoding'], 'gzip');
    assert.match(res1.headers['vary'] || '', /Accept-Encoding/i);
    assert.ok(res1.headers['etag']);
    assert.equal(zlib.gunzipSync(res1.body).toString('utf8'), fs.readFileSync(path.join(assets, 'app.js'), 'utf8'));

    // 304 Not Modified on matching If-None-Match
    const res304 = await httpRequest(port, '/app.js', {
      headers: { 'accept-encoding': 'gzip', 'if-none-match': res1.headers['etag'] },
    });
    assert.equal(res304.status, 304);
    assert.equal(res304.body.length, 0);

    // Updating asset on disk invalidates cache & ETag
    fs.writeFileSync(path.join(assets, 'app.js'), 'function app(){return 2;}\n'.repeat(210));
    const res2 = await httpRequest(port, '/app.js', {
      headers: { 'accept-encoding': 'gzip', 'if-none-match': res1.headers['etag'] },
    });
    assert.equal(res2.status, 200);
    assert.notEqual(res2.headers['etag'], res1.headers['etag']);

    // Blocklisted static files return 404
    for (const blocked of ['/main.js', '/starter.js', '/package.json']) {
      assert.equal((await httpRequest(port, blocked)).status, 404);
    }

    // /, /_local/config, /_local/resource/* MUST preserve Cache-Control: no-store
    const rootRes = await httpRequest(port, '/');
    assert.equal(rootRes.status, 200);
    assert.equal(rootRes.headers['cache-control'], 'no-store');

    const cfgRes = await httpRequest(port, '/_local/config');
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.headers['cache-control'], 'no-store');

    const resrc = await httpRequest(port, `/_local/resource${virtualRoot}/dir/note.md`);
    assert.equal(resrc.status, 200);
    assert.equal(resrc.headers['cache-control'], 'no-store');

    // Batch caps & read-batch > 65536 single fallback
    const overMeta = await postJson(port, '/_local/metadata', Array.from({ length: 129 }, () => ({ operation: 'exists', args: [virtualRoot] })));
    assert.equal(overMeta.status, 400);

    const disallowMeta = await postJson(port, '/_local/metadata', [{ operation: 'unlink', args: [`${virtualRoot}/dir/note.md`] }]);
    assert.equal(disallowMeta.status, 200);
    assert.equal(disallowMeta.json[0].error.code, 'EINVAL');

    const overRead = await postJson(port, '/_local/read-batch', Array.from({ length: 33 }, () => `${virtualRoot}/dir/note.md`));
    assert.equal(overRead.status, 400);

    const bigRead = await postJson(port, '/_local/read-batch', [`${virtualRoot}/big.md`]);
    assert.deepEqual(bigRead.json, [{ single: true }]);
  });
});
