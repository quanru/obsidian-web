// The browser may send requests only to origins approved by the local operator.
const LIFEOS_ORIGINS = [
  'https://service.lifeos.vip',
  'https://1300647093-ju7r3209b1-gz.scf.tencentcs.com',
];

const publicCatalogUrls = new Set(['https://releases.obsidian.md/stats/theme']);
for (const file of ['community-plugins.json', 'community-plugin-deprecation.json',
  'community-plugin-stats.json', 'community-css-themes.json']) {
  const url = 'https://raw.githubusercontent.com/obsidianmd/obsidian-releases/HEAD/' + file;
  publicCatalogUrls.add(url);
  publicCatalogUrls.add('https://releases.obsidian.md/proxy?url=' + url);
}

const restrictedHeaders = new Set([
  'accept-encoding', 'connection', 'content-length', 'cookie', 'host', 'origin',
  'proxy-authorization', 'referer', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const responseLimit = 32 * 1024 * 1024;

function parseTarget(value) {
  if (typeof value !== 'string') throw new Error('Expected an HTTP URL');
  const target = new URL(value);
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
    throw new Error('Expected an HTTP URL without embedded credentials');
  }
  return target;
}

function originSet(configuredOrigins) {
  const allowed = new Set();
  for (const value of configuredOrigins.split(',').map(origin => origin.trim()).filter(Boolean)) {
    const target = parseTarget(value);
    if (target.pathname !== '/' || target.search || target.hash) {
      throw new Error('VAULT_UI_NETWORK_ORIGINS accepts full origins without paths, query or fragments');
    }
    if (target.protocol === 'http:' && !['127.0.0.1', '[::1]', 'localhost'].includes(target.hostname)) {
      throw new Error('VAULT_UI_NETWORK_ORIGINS requires HTTPS except for loopback');
    }
    allowed.add(target.origin);
  }

  return allowed;
}

function createRequestUrl(configuredOrigins = '', readOrigins = '', syncOrigins = '') {
  const allowed = new Set([...LIFEOS_ORIGINS, ...originSet(configuredOrigins)]);
  const readable = originSet(readOrigins);
  const sync = originSet(syncOrigins);
  const readMethods = new Set(['GET', 'HEAD', 'OPTIONS', 'PROPFIND', 'REPORT']);
  return async ({ url, method = 'GET', contentType, headers: sourceHeaders, bodyBase64 }) => {
    let target = parseTarget(url);
    method = method.toUpperCase();
    const publicRead = (method === 'GET' || method === 'HEAD') && publicCatalogUrls.has(target.href);
    if (!publicRead && !allowed.has(target.origin)) {
      if (sync.has(target.origin)) {
        if (!readMethods.has(method) && !['POST', 'PUT', 'PATCH'].includes(method)) {
          throw new Error('This method requires full access to the sync origin');
        }
        if (Object.keys(sourceHeaders ?? {}).some(name => /^(x-http-method|x-http-method-override|x-method-override)$/i.test(name))) {
          throw new Error('Method overrides require full access to the sync origin');
        }
      } else if (!readable.has(target.origin)) throw new Error('Request origin is not configured in VAULT_UI_NETWORK_ORIGINS');
      else if (!readMethods.has(method)) throw new Error('This vault has read-only access to the request origin');
    }
    const headers = new Headers(publicRead ? undefined : sourceHeaders);
    for (const name of Array.from(headers.keys())) {
      if (restrictedHeaders.has(name) || name.startsWith('sec-') || name.startsWith('proxy-')) headers.delete(name);
    }
    if (!publicRead && contentType && !headers.has('content-type')) headers.set('content-type', contentType);
    let body = publicRead || bodyBase64 == null ? undefined : Buffer.from(bodyBase64, 'base64');
    const signal = AbortSignal.timeout(30000);
    let response;
    for (let redirects = 0; ; redirects++) {
      response = await fetch(target, { method, headers, body, signal, redirect: 'manual' });
      const location = response.headers.get('location');
      if (!location || !redirectStatuses.has(response.status)) break;
      await response.body?.cancel();
      if (redirects >= 5) throw new Error('Too many redirects for this request');
      const next = parseTarget(new URL(location, target).href);
      if (publicRead && !publicCatalogUrls.has(next.href)) throw new Error('Unknown catalog redirect');
      if (next.origin !== target.origin) throw new Error('Cross-origin redirects are not available through requestUrl');
      if ((response.status === 303 && method !== 'HEAD') ||
          ((response.status === 301 || response.status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
        headers.delete('content-type');
      }
      target = next;
    }

    const parts = [];
    let size = 0;
    if (response.body) {
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > responseLimit) throw new Error('Response exceeds 32 MiB');
        parts.push(chunk);
      }
    }
    const resultHeaders = Object.fromEntries(response.headers);
    delete resultHeaders['set-cookie'];
    return { status: response.status, headers: resultHeaders, body: Buffer.concat(parts, size).toString('base64') };
  };
}

module.exports = { createRequestUrl };
