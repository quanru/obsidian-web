const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { test } = require('node:test');
const { createRequestUrl } = require('../src/server/request-url.cjs');

test('requestUrl forwards approved requests and rejects cross-origin redirects', async () => {
  const server = createServer(async (req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(307, { location: '/echo' }).end();
      return;
    }
    if (req.url === '/blocked') {
      res.writeHead(302, { location: 'http://127.0.0.1:1/' }).end();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    res.setHeader('Set-Cookie', 'fixture=1');
    res.writeHead(207, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      method: req.method, authorization: req.headers.authorization, cookie: req.headers.cookie, body,
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    const sync = createRequestUrl('', '', origin);
    assert.equal((await sync({ url: origin, method: 'PUT' })).status, 207);
    await assert.rejects(sync({ url: origin, method: 'DELETE' }), /full access/);
    await assert.rejects(sync({ url: origin, method: 'POST', headers: { 'X-HTTP-Method-Override': 'DELETE' } }), /overrides/);
    const reader = createRequestUrl('', origin);
    assert.equal((await reader({ url: origin, method: 'REPORT' })).status, 207);
    for (const method of ['PUT', 'DELETE', 'POST', 'PROPPATCH', 'MKCALENDAR']) {
      await assert.rejects(reader({ url: origin, method }), /read-only/);
    }
    const request = createRequestUrl(origin);
    const response = await request({
      url: origin + '/redirect',
      method: 'PROPFIND',
      headers: { Authorization: 'Basic fixture', Cookie: 'test=1' },
      bodyBase64: Buffer.from('<probe/>').toString('base64'),
    });
    assert.equal(response.status, 207);
    assert.equal(response.headers['set-cookie'], undefined);
    assert.deepEqual(JSON.parse(Buffer.from(response.body, 'base64')), {
      method: 'PROPFIND', authorization: 'Basic fixture', body: '<probe/>',
    });
    await assert.rejects(request({ url: origin + '/blocked' }), /Cross-origin redirects/);
    await assert.rejects(request({ url: 'http://127.0.0.1:1/' }), /not configured/);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('additional origins have no path or credentials and require HTTPS outside loopback', () => {
  assert.throws(() => createRequestUrl('https://example.test/path'), /without paths/);
  assert.throws(() => createRequestUrl('https://user@example.test'), /without embedded credentials/);
  assert.throws(() => createRequestUrl('http://example.test'), /requires HTTPS/);
});

test('public catalog access is anonymous and limited to fixed metadata URLs', async t => {
  const url = 'https://raw.githubusercontent.com/obsidianmd/obsidian-releases/HEAD/community-plugins.json';
  const request = createRequestUrl();
  const network = t.mock.method(globalThis, 'fetch', async (target, options) => {
    assert.equal(Array.from(options.headers).length, 0);
    assert.equal(options.body, undefined);
    return new Response('[]');
  });
  for (const target of [url, 'https://releases.obsidian.md/proxy?url=' + url]) {
    assert.equal((await request({ url: target, headers: { Authorization: 'fixture' } })).status, 200);
  }
  await assert.rejects(request({ url, method: 'PUT' }), /not configured/);
  await assert.rejects(request({ url: url + '?other=1' }), /not configured/);
  network.mock.mockImplementation(async () => Response.redirect(url + '.other'));
  await assert.rejects(request({ url }), /catalog redirect/);
});
