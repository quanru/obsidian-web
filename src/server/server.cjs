const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { createHmac } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { createRequestUrl } = require('./request-url.cjs');
const { openVault } = require('./vault-switch.cjs');
const { metadata } = require('../shared/fs-queue.cjs');
const { revision, writeMarkdown } = require('./markdown-write.cjs');

const { VAULT_UI_VAULT: vault, VAULT_UI_ASSETS: assets, VAULT_UI_KEY: keyFile } = process.env;
const port = Number(process.env.PORT);
const host = '127.0.0.1:' + port;
const origin = 'http://' + host;
const key = fs.readFileSync(keyFile);
const sign = value => createHmac('sha256', key).update(value).digest('hex');
// This file belongs to the local operator, outside the browser-accessible vault.
function vaultOrigins(filename) {
  const file = path.join(path.dirname(keyFile), filename);
  const origins = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  if (!Array.isArray(origins) || !origins.every(s => typeof s === 'string' && !s.includes(','))) {
    throw Error('Expected an array of exact origins in ' + filename);
  }
  return origins.join(',');
}
const requestUrl = createRequestUrl(
  [process.env.VAULT_UI_NETWORK_ORIGINS, vaultOrigins('full-origins.json')].filter(Boolean).join(','),
  vaultOrigins('read-origins.json'), vaultOrigins('sync-origins.json'));
const version = require(path.join(assets, 'package.json')).version;
const index = fs.readFileSync(path.join(assets, 'index.html'), 'utf8')
  .replace('</head>', '<link rel="icon" type="image/png" sizes="512x512" href="/icon.png"></head>')
  .replace('<body class="theme-dark">', '<body class="theme-dark"><script src="/vault-ui.js"></script>');
const virtualRoot = '/vault/' + path.basename(vault);
const mime = { '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json',
  '.html': 'text/html', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.pdf': 'application/pdf', '.webp': 'image/webp' };

function inside(root, file) {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

function localFile(input) {
  if (typeof input !== 'string' || !(input === virtualRoot || input.startsWith(virtualRoot + '/'))) {
    throw Object.assign(Error('Path must be inside the vault'), { code: 'EACCES' });
  }
  const parts = input.slice(virtualRoot.length).split('/').filter(Boolean);
  if (parts.some(part => part === '.' || part === '..' || part.includes('\\') || part.includes('\0'))) {
    throw Object.assign(Error('Invalid file path'), { code: 'EACCES' });
  }
  let target = vault;
  for (const part of parts) {
    target = path.join(target, part);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throw Object.assign(Error('Symlinks are unavailable'), { code: 'EACCES' });
  }
  return target;
}

function watchSnapshot(directory, recursive) {
  const entries = fs.readdirSync(directory, { withFileTypes: true, recursive });
  const snapshot = Object.create(null);
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const target = path.join(entry.parentPath, entry.name);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) continue;
    const relative = path.relative(directory, target).split(path.sep).join('/');
    snapshot[relative] = stat.mtimeMs + ':' + stat.size;
  }
  return snapshot;
}

async function fsCall(operation, args, expectedRevision) {
  if (!Array.isArray(args)) throw Error('Expected filesystem arguments');
  let file;
  try { file = localFile(args[0]); }
  catch (error) { if (operation === 'exists') return false; throw error; }
  switch (operation) {
    case 'exists': return fs.existsSync(file);
    case 'access': await fs.promises.access(file); return null;
    case 'realpath': await fs.promises.access(file); return args[0];
    case 'stat':
    case 'lstat': {
      const stat = await fs.promises.stat(file);
      return { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, birthtimeMs: stat.birthtimeMs,
        file: stat.isFile(), directory: stat.isDirectory() };
    }
    case 'readdir': {
      const entries = (await fs.promises.readdir(file, { withFileTypes: true })).filter(entry => !entry.isSymbolicLink());
      return args[1]?.withFileTypes
        ? entries.map(entry => ({ name: entry.name, file: entry.isFile(), directory: entry.isDirectory() }))
        : entries.map(entry => entry.name);
    }
    case 'watchSnapshot':
      return watchSnapshot(file, args[1] === true);
    case 'readFile': {
      const bytes = await fs.promises.readFile(file);
      return { value: bytes.toString('base64'), revision: /\.md$/i.test(file) ? revision(bytes) : undefined };
    }
    case 'writeFile': {
      const bytes = Buffer.from(args[1], 'base64');
      if (/\.md$/i.test(file)) {
        const conflicts = path.join(path.dirname(keyFile), 'conflicts');
        return { value: null, revision: writeMarkdown(file, bytes, expectedRevision, conflicts) };
      }
      fs.writeFileSync(file, bytes);
      return { value: null };
    }
    case 'appendFile': fs.appendFileSync(file, Buffer.from(args[1], 'base64')); return null;
    case 'mkdir': fs.mkdirSync(file, { recursive: args[1]?.recursive === true }); return null;
    case 'rename': fs.renameSync(file, localFile(args[1])); return null;
    case 'copyFile': fs.copyFileSync(file, localFile(args[1])); return null;
    case 'unlink': fs.unlinkSync(file); return null;
    case 'rmdir': fs.rmdirSync(file); return null;
    case 'utimes': fs.utimesSync(file, Number(args[1]), Number(args[2])); return null;
    default: throw Object.assign(Error('Unsupported filesystem operation ' + operation), { code: 'ENOSYS' });
  }
}

async function jsonBody(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 32 * 1024 * 1024) throw Error('Request too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

function json(res, payload) {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(payload));
}

function checkReadable(file) {
  if (!fs.statSync(file).isFile()) throw Error('Expected a file');
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, Buffer.alloc(1), 0, 1, 0); }
  finally { fs.closeSync(fd); }
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin) ||
      (req.headers['sec-fetch-site'] === 'cross-site' && req.headers['sec-fetch-mode'] !== 'navigate')) {
    res.writeHead(403).end();
    return;
  }
  try {
    const url = new URL(req.url, origin);
    switch (url.pathname) {
      case '/_local/identity':
        res.end(sign('identify:' + url.searchParams.get('challenge'))); return;
      case '/_local/stop':
        if (req.method !== 'POST' || req.headers.authorization !== sign('stop')) {
          res.writeHead(403).end(); return;
        }
        res.setHeader('Connection', 'close');
        res.end('stopping', () => { server.close(); server.closeAllConnections(); }); return;
      case '/_local/config':
        json(res, { version, vault: virtualRoot, markdownRevisions: true, readinessCheck: true, metadataBatch: true, readBatch: true, nativeWatch: true, pathSwitch: true }); return;
      case '/_local/ready': {
        if (req.method !== 'GET' || req.headers.authorization !== sign('ready')) {
          res.writeHead(403).end(); return;
        }
        try {
          checkReadable(path.join(assets, 'vault-ui.js'));
          checkReadable(path.join(assets, 'app.js'));
          fs.readdirSync(vault);
          const file = url.searchParams.get('file');
          if (file !== null) checkReadable(localFile(virtualRoot + '/' + file));
          res.writeHead(204).end();
        } catch {
          res.writeHead(503).end();
        }
        return;
      }
      case '/_local/request-url': {
        if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['x-vault-ui'] !== '1') {
          res.writeHead(403).end(); return;
        }
        try { json(res, { value: await requestUrl(await jsonBody(req)) }); }
        catch (error) { json(res, { error: error.message }); }
        return;
      }
      case '/_local/open-vault': {
        if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['x-vault-ui'] !== '1') {
          res.writeHead(403).end(); return;
        }
        const { folder } = await jsonBody(req);
        try { json(res, { url: await openVault(folder, vault, origin) }); }
        catch (error) { json(res, { error: error.message }); }
        return;
      }
      case '/_local/events': {
        if (req.method !== 'GET' || req.headers.accept !== 'text/event-stream') {
          res.writeHead(403).end(); return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const unavailable = () => res.end('event: watch-unavailable\ndata: {}\n\n');
        try {
          const watcher = fs.watch(vault, { recursive: true }, (event, file) => {
            if (file && !res.destroyed) res.write('data: ' + JSON.stringify([event, file.split(path.sep).join('/')]) + '\n\n');
          });
          watcher.once('error', unavailable);
          res.on('close', () => watcher.close());
          res.write(': ready\n\n');
        } catch {
          unavailable();
        }
        return;
      }
      case '/_local/read-batch': {
        if (req.method !== 'POST' || req.headers['x-vault-ui'] !== '1') {
          res.writeHead(403).end(); return;
        }
        const paths = await jsonBody(req);
        if (!Array.isArray(paths) || paths.length > 32) { res.writeHead(400).end(); return; }
        json(res, await Promise.all(paths.map(async name => {
          let handle;
          try {
            if (typeof name !== 'string' || !/\.md$/i.test(name)) return { error: 'EINVAL' };
            handle = await fs.promises.open(localFile(name), 'r');
            const stat = await handle.stat();
            if (!stat.isFile()) return { error: 'EINVAL' };
            if (stat.size > 65536) return { single: true };
            const buffer = Buffer.alloc(stat.size + 1);
            let length = 0;
            while (length < buffer.length) {
              const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
              if (!bytesRead) break;
              length += bytesRead;
            }
            if (length !== stat.size) return { single: true };
            const bytes = buffer.subarray(0, length);
            return { text: bytes.toString('utf8'), revision: revision(bytes) };
          } catch (error) { return { error: error.code || 'EIO' }; }
          finally { await handle?.close(); }
        })));
        return;
      }
      case '/_local/metadata': {
        if (req.method !== 'POST' || req.headers['x-vault-ui'] !== '1') {
          res.writeHead(403).end(); return;
        }
        const batch = await jsonBody(req);
        if (!Array.isArray(batch) || batch.length > 128) { res.writeHead(400).end(); return; }
        const results = [];
        for (let i = 0; i < batch.length; i += 8) {
          results.push(...await Promise.all(batch.slice(i, i + 8).map(async ({ operation, args }) => {
            if (!metadata.has(operation)) return { error: { code: 'EINVAL', message: 'Expected metadata operation' } };
            try { return { value: await fsCall(operation, args) }; }
            catch (e) { return { error: { code: e.code, message: e.code || 'Could not read metadata' } }; }
          })));
        }
        json(res, results);
        return;
      }
      case '/_local/fs': {
        if (req.method !== 'POST' || req.headers['x-vault-ui'] !== '1') {
          res.writeHead(403).end(); return;
        }
        const { operation, args, expectedRevision } = await jsonBody(req);
        try {
          const result = await fsCall(operation, args, expectedRevision);
          json(res, operation === 'readFile' || operation === 'writeFile' ? result : { value: result });
        } catch (error) {
          json(res, { error: { code: error.code, message: error.code === 'ESTALE' ? error.message : error.code ?? error.message } });
        }
        return;
      }
      case '/':
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Content-Security-Policy', "frame-ancestors 'self'; object-src 'none'; base-uri 'self'");
        res.end(index); return;
    }
    const resource = url.pathname.startsWith('/_local/resource/');
    const file = resource ? localFile('/' + decodeURIComponent(url.pathname.slice('/_local/resource/'.length)))
      : path.resolve(assets, '.' + decodeURIComponent(url.pathname));
    if ((!resource && (!inside(assets, file) || ['main.js', 'starter.js', 'package.json'].includes(path.basename(file)))) ||
        !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      res.writeHead(404).end(); return;
    }
    const extension = path.extname(file);
    const media = mime[extension];
    const safeResource = resource && media && (media.startsWith('image/') && extension !== '.svg' || extension === '.pdf');
    res.setHeader('Content-Type', (resource ? (safeResource && media) : media) || 'application/octet-stream');
    if (resource && !safeResource) res.setHeader('Content-Disposition', 'attachment');
    await pipeline(fs.createReadStream(file), res);
  } catch {
    if (!res.headersSent) res.writeHead(404);
    res.end();
  }
});
server.listen(port, '127.0.0.1');
