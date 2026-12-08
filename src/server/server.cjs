const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const { createHash, createHmac } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { createRequestUrl } = require('./request-url.cjs');
const { openVault } = require('./vault-switch.cjs');
const { metadata } = require('../shared/fs-queue.cjs');
const { revision, writeMarkdown } = require('./markdown-write.cjs');
const { createVaultIndex } = require('./vault-index.cjs');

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

const OPEN_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
const CONTENT_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const CONTENT_CACHE_MAX_FILE = 4 * 1024 * 1024;
const contentCache = new Map();
let contentCacheBytes = 0;

function contentEntryBytes(entry) {
  return (entry.text ? Buffer.byteLength(entry.text) : 0) + (entry.base64 ? entry.base64.length : 0) + 128;
}

function contentCacheDelete(relPath) {
  const prev = contentCache.get(relPath);
  if (prev) {
    contentCacheBytes -= prev.bytes;
    contentCache.delete(relPath);
  }
}

function contentCacheGet(relPath, stat, field) {
  const entry = contentCache.get(relPath);
  if (!entry || entry[field] === null) return null;
  if (entry.ino !== stat.ino || entry.mtimeMs !== stat.mtimeMs ||
      entry.ctimeMs !== stat.ctimeMs || entry.size !== stat.size) {
    contentCacheDelete(relPath);
    return null;
  }
  if (!entry.confirmedByLocalWrite && Date.now() - stat.mtimeMs <= 1000) return null;
  contentCache.delete(relPath);
  contentCache.set(relPath, entry);
  return entry;
}

function contentCacheSet(relPath, entry) {
  if (entry.size > CONTENT_CACHE_MAX_FILE) {
    contentCacheDelete(relPath);
    return;
  }
  contentCacheDelete(relPath);
  entry.bytes = contentEntryBytes(entry);
  if (entry.bytes > CONTENT_CACHE_MAX_BYTES) return;
  contentCache.set(relPath, entry);
  contentCacheBytes += entry.bytes;
  while (contentCacheBytes > CONTENT_CACHE_MAX_BYTES && contentCache.size) {
    const oldest = contentCache.keys().next().value;
    contentCacheDelete(oldest);
  }
}

const vaultIndex = createVaultIndex(vault, { onInvalidate: contentCacheDelete });
const staticCache = new Map();
const sseCleanup = new Set();

function inside(root, file) {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

function parseVirtualPath(input) {
  if (typeof input !== 'string' || !(input === virtualRoot || input.startsWith(virtualRoot + '/'))) {
    throw Object.assign(Error('Path must be inside the vault'), { code: 'EACCES' });
  }
  const parts = input.slice(virtualRoot.length).split('/').filter(Boolean);
  if (parts.some(part => part === '.' || part === '..' || part.includes('\\') || part.includes('\0'))) {
    throw Object.assign(Error('Invalid file path'), { code: 'EACCES' });
  }
  return parts;
}

function resolveLocalFile(input) {
  const parts = parseVirtualPath(input);
  let target = vault;
  let rel = '';
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    target = path.join(target, part);
    rel = rel ? rel + '/' + part : part;
    const isLeaf = i === parts.length - 1;
    if (!isLeaf && vaultIndex.isVerifiedDir(rel)) continue;
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throw Object.assign(Error('Symlinks are unavailable'), { code: 'EACCES' });
    if (stat?.isDirectory()) vaultIndex.markVerifiedDir(rel);
    if (isLeaf) return { file: target, relPath: rel, leafStat: stat };
  }
  const rootStat = fs.lstatSync(vault, { throwIfNoEntry: false });
  if (rootStat?.isSymbolicLink()) throw Object.assign(Error('Symlinks are unavailable'), { code: 'EACCES' });
  return { file: vault, relPath: '', leafStat: rootStat };
}

function localFile(input) {
  return resolveLocalFile(input).file;
}

async function openReadNoFollow(file) {
  try {
    return await fs.promises.open(file, OPEN_READ_FLAGS);
  } catch (error) {
    if (error.code === 'ELOOP') throw Object.assign(Error('Symlinks are unavailable'), { code: 'EACCES' });
    throw error;
  }
}

function watchSnapshotDisk(directory, recursive) {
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

function tryIndexSync(operation, args) {
  if (!Array.isArray(args)) throw Error('Expected filesystem arguments');
  let parts;
  try { parts = parseVirtualPath(args[0]); }
  catch (error) { if (operation === 'exists') return { hit: true, value: false }; throw error; }
  if (!vaultIndex.healthy) return { hit: false };
  const relPath = parts.join('/');
  const node = vaultIndex.get(relPath);
  if (!node) return { hit: false };
  switch (operation) {
    case 'exists': return { hit: true, value: true };
    case 'access': return { hit: true, value: null };
    case 'realpath': return { hit: true, value: args[0] };
    case 'stat':
    case 'lstat':
      return {
        hit: true,
        value: {
          size: node.size, mtimeMs: node.mtimeMs, ctimeMs: node.ctimeMs, birthtimeMs: node.birthtimeMs,
          file: node.file, directory: node.dir,
        },
      };
    case 'readdir':
      return { hit: true, value: vaultIndex.readdirFromIndex(relPath, args[1]?.withFileTypes === true) };
    case 'watchSnapshot':
      return { hit: true, value: vaultIndex.snapshotFromIndex(relPath, args[1] === true) };
    default:
      return { hit: false };
  }
}

async function fsCall(operation, args, expectedRevision) {
  if (!Array.isArray(args)) throw Error('Expected filesystem arguments');
  if (operation === 'watchSnapshot' || metadata.has(operation)) {
    const fast = tryIndexSync(operation, args);
    if (fast.hit) return fast.value;
  }
  let resolved;
  try { resolved = resolveLocalFile(args[0]); }
  catch (error) { if (operation === 'exists') return false; throw error; }
  const { file, relPath, leafStat } = resolved;
  switch (operation) {
    case 'exists': return Boolean(leafStat);
    case 'access': await fs.promises.access(file); return null;
    case 'realpath': await fs.promises.access(file); return args[0];
    case 'stat':
    case 'lstat': {
      if (!leafStat) throw Object.assign(Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
      return {
        size: leafStat.size, mtimeMs: leafStat.mtimeMs, ctimeMs: leafStat.ctimeMs, birthtimeMs: leafStat.birthtimeMs,
        file: leafStat.isFile(), directory: leafStat.isDirectory(),
      };
    }
    case 'readdir': {
      const entries = (await fs.promises.readdir(file, { withFileTypes: true })).filter(entry => !entry.isSymbolicLink());
      return args[1]?.withFileTypes
        ? entries.map(entry => ({ name: entry.name, file: entry.isFile(), directory: entry.isDirectory() }))
        : entries.map(entry => entry.name);
    }
    case 'watchSnapshot':
      return watchSnapshotDisk(file, args[1] === true);
    case 'readFile': {
      if (leafStat?.isFile()) {
        const cached = contentCacheGet(relPath, leafStat, 'base64');
        if (cached) return { value: cached.base64, revision: cached.revision };
      }
      let handle;
      try {
        handle = await openReadNoFollow(file);
        const stat = await handle.stat();
        const bytes = await handle.readFile();
        const base64 = bytes.toString('base64');
        const rev = /\.md$/i.test(file) ? revision(bytes) : undefined;
        if (stat.isFile()) {
          contentCacheSet(relPath, {
            ino: stat.ino, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size,
            text: /\.md$/i.test(file) && bytes.length <= 65536 ? bytes.toString('utf8') : null,
            base64, revision: rev, confirmedByLocalWrite: false,
          });
        }
        return { value: base64, revision: rev };
      } finally {
        await handle?.close();
      }
    }
    case 'writeFile': {
      const bytes = Buffer.from(args[1], 'base64');
      if (/\.md$/i.test(file)) {
        const conflicts = path.join(path.dirname(keyFile), 'conflicts');
        let rev;
        try {
          rev = writeMarkdown(file, bytes, expectedRevision, conflicts);
        } catch (error) {
          contentCacheDelete(relPath);
          throw error;
        }
        vaultIndex.refreshPath(relPath);
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (stat?.isFile()) {
          contentCacheSet(relPath, {
            ino: stat.ino, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size,
            text: bytes.length <= 65536 ? bytes.toString('utf8') : null,
            base64: args[1], revision: rev, confirmedByLocalWrite: true,
          });
        }
        return { value: null, revision: rev };
      }
      fs.writeFileSync(file, bytes);
      contentCacheDelete(relPath);
      vaultIndex.refreshPath(relPath);
      return { value: null };
    }
    case 'appendFile':
      fs.appendFileSync(file, Buffer.from(args[1], 'base64'));
      contentCacheDelete(relPath);
      vaultIndex.refreshPath(relPath);
      return null;
    case 'mkdir':
      fs.mkdirSync(file, { recursive: args[1]?.recursive === true });
      vaultIndex.refreshPath(relPath);
      return null;
    case 'rename': {
      const dest = resolveLocalFile(args[1]);
      fs.renameSync(file, dest.file);
      vaultIndex.pruneVerifiedDirs(relPath);
      vaultIndex.pruneVerifiedDirs(dest.relPath);
      vaultIndex.removeSubtree(relPath);
      vaultIndex.refreshPath(dest.relPath, true);
      return null;
    }
    case 'copyFile': {
      const dest = resolveLocalFile(args[1]);
      fs.copyFileSync(file, dest.file);
      contentCacheDelete(dest.relPath);
      vaultIndex.refreshPath(dest.relPath);
      return null;
    }
    case 'unlink':
      fs.unlinkSync(file);
      vaultIndex.pruneVerifiedDirs(relPath);
      vaultIndex.removeSubtree(relPath);
      return null;
    case 'rmdir':
      fs.rmdirSync(file);
      vaultIndex.pruneVerifiedDirs(relPath);
      vaultIndex.removeSubtree(relPath);
      return null;
    case 'utimes':
      fs.utimesSync(file, Number(args[1]), Number(args[2]));
      contentCacheDelete(relPath);
      vaultIndex.refreshPath(relPath);
      return null;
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

function etagMatches(header, etag) {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === '*' || trimmed === etag) return true;
  return trimmed.split(',').some(part => part.trim() === etag);
}

function getStaticAsset(file, stat, media) {
  const existing = staticCache.get(file);
  if (existing && existing.mtimeMs === stat.mtimeMs && existing.size === stat.size) {
    return existing;
  }
  const raw = fs.readFileSync(file);
  const etag = '"' + createHash('sha256').update(raw).digest('hex').slice(0, 32) + '"';
  let gzip = null;
  if (raw.length >= 256) {
    const compressed = zlib.gzipSync(raw, { level: 6 });
    if (compressed.length < raw.length) gzip = compressed;
  }
  const entry = {
    raw, gzip, etag, mtimeMs: stat.mtimeMs, size: stat.size,
    contentType: media || 'application/octet-stream',
  };
  staticCache.set(file, entry);
  return entry;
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
        res.end('stopping', () => {
          for (const cleanup of sseCleanup) cleanup();
          sseCleanup.clear();
          vaultIndex.close();
          server.close();
          server.closeAllConnections();
        });
        return;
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
        if (!vaultIndex.watcherHealthy) {
          res.end('event: watch-unavailable\ndata: {}\n\n');
          return;
        }
        const pending = new Map();
        let flushTimer = null;
        const flush = () => {
          flushTimer = null;
          if (!pending.size || res.destroyed) return;
          let payload = '';
          for (const [relPath, event] of pending) {
            payload += 'data: ' + JSON.stringify([event, relPath]) + '\n\n';
          }
          pending.clear();
          res.write(payload);
        };
        const onEvent = (event, relPath) => {
          if (res.destroyed) return;
          if (pending.get(relPath) !== 'rename') pending.set(relPath, event);
          if (!flushTimer) flushTimer = setTimeout(flush, 16);
        };
        const cleanup = () => {
          if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
          pending.clear();
          unsubscribe();
          sseCleanup.delete(cleanup);
        };
        const onUnavailable = () => {
          cleanup();
          if (!res.destroyed) res.end('event: watch-unavailable\ndata: {}\n\n');
        };
        const unsubscribe = vaultIndex.subscribe(onEvent, onUnavailable);
        sseCleanup.add(cleanup);
        res.on('close', cleanup);
        res.write(': ready\n\n');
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
            const { file, relPath, leafStat } = resolveLocalFile(name);
            if (!leafStat) return { error: 'ENOENT' };
            if (!leafStat.isFile()) return { error: 'EINVAL' };
            if (leafStat.size > 65536) return { single: true };
            const cached = contentCacheGet(relPath, leafStat, 'text');
            if (cached) return { text: cached.text, revision: cached.revision };
            handle = await openReadNoFollow(file);
            const stat = await handle.stat();
            if (!stat.isFile()) return { error: 'EINVAL' };
            if (stat.size > 65536) return { single: true };
            const buffer = Buffer.allocUnsafe(stat.size + 1);
            let length = 0;
            while (length < buffer.length) {
              const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
              if (!bytesRead) break;
              length += bytesRead;
            }
            if (length !== stat.size) return { single: true };
            const bytes = buffer.subarray(0, length);
            const text = bytes.toString('utf8');
            const rev = revision(bytes);
            contentCacheSet(relPath, {
              ino: stat.ino, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size,
              text, base64: null, revision: rev, confirmedByLocalWrite: false,
            });
            return { text, revision: rev };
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
        const results = new Array(batch.length);
        const uncached = [];
        for (let i = 0; i < batch.length; i++) {
          const { operation, args } = batch[i];
          if (!metadata.has(operation)) {
            results[i] = { error: { code: 'EINVAL', message: 'Expected metadata operation' } };
            continue;
          }
          try {
            const fast = tryIndexSync(operation, args);
            if (fast.hit) results[i] = { value: fast.value };
            else uncached.push(i);
          } catch (e) {
            results[i] = { error: { code: e.code, message: e.code || 'Could not read metadata' } };
          }
        }
        if (uncached.length) {
          let cursor = 0;
          const workerCount = Math.min(24, uncached.length);
          await Promise.all(Array.from({ length: workerCount }, async () => {
            while (cursor < uncached.length) {
              const idx = uncached[cursor++];
              const { operation, args } = batch[idx];
              try { results[idx] = { value: await fsCall(operation, args) }; }
              catch (e) { results[idx] = { error: { code: e.code, message: e.code || 'Could not read metadata' } }; }
            }
          }));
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
          if (operation === 'watchSnapshot' && Array.isArray(args) && vaultIndex.healthy) {
            const relPath = parseVirtualPath(args[0]).join('/');
            const cachedBuf = vaultIndex.snapshotJsonFromIndex(relPath, args[1] === true);
            if (cachedBuf) {
              res.setHeader('Content-Type', 'application/json');
              res.end(cachedBuf);
              return;
            }
          }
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
    const stat = (!resource && (!inside(assets, file) || ['main.js', 'starter.js', 'package.json'].includes(path.basename(file))))
      ? null : fs.statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) {
      res.writeHead(404).end(); return;
    }
    const extension = path.extname(file);
    const media = mime[extension];
    if (!resource) {
      const asset = getStaticAsset(file, stat, media);
      res.setHeader('Cache-Control', 'private, no-cache');
      res.setHeader('ETag', asset.etag);
      res.setHeader('Vary', 'Accept-Encoding');
      if (etagMatches(req.headers['if-none-match'], asset.etag)) {
        res.writeHead(304).end();
        return;
      }
      res.setHeader('Content-Type', asset.contentType);
      if (asset.gzip && /\bgzip\b/i.test(req.headers['accept-encoding'] || '')) {
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Content-Length', asset.gzip.length);
        res.end(asset.gzip);
      } else {
        res.setHeader('Content-Length', asset.raw.length);
        res.end(asset.raw);
      }
      return;
    }
    const safeResource = media && (media.startsWith('image/') && extension !== '.svg' || extension === '.pdf');
    res.setHeader('Content-Type', (safeResource && media) || 'application/octet-stream');
    if (!safeResource) res.setHeader('Content-Disposition', 'attachment');
    await pipeline(fs.createReadStream(file), res);
  } catch {
    if (!res.headersSent) res.writeHead(404);
    res.end();
  }
});
server.keepAliveTimeout = 60000;
server.headersTimeout = 65000;
server.listen(port, '127.0.0.1');
