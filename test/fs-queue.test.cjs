const test = require('node:test');
const assert = require('node:assert/strict');
const { createFileQueue } = require('../src/shared/fs-queue.cjs');

test('large startup scans stay bounded and deliver each result to its caller', async () => {
  let active = 0, peak = 0, batches = 0;
  const request = createFileQueue(async (route, data) => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    if (route === 'fs') return data.args[0];
    batches++;
    assert.ok(data.length <= 128);
    return data.map(({ operation, args }) => {
      assert.equal(operation, 'lstat');
      return args[0];
    });
  }, true);
  const ids = Array.from({ length: 6000 }, (_, i) => i);
  assert.deepEqual(await Promise.all(ids.map(i => request({
    operation: i % 30 === 0 ? 'readFile' : 'lstat', args: [i],
  }))), ids);
  assert.ok(peak <= 6 && batches > 0);
});

test('a rejected request releases capacity for the rest of the queue', async () => {
  const request = createFileQueue(async (_route, data) => {
    if (data.args[0] < 6) throw Error('unavailable');
    return data.args[0];
  }, false);
  const outcomes = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => request({ operation: 'stat', args: [i] })));
  assert.deepEqual(outcomes.slice(6).map(item => item.value), [6, 7, 8, 9, 10, 11]);
  assert.ok(outcomes.slice(0, 6).every(item => item.status === 'rejected'));
});

test('a lost Markdown write response confirms only the exact contents on disk', async t => {
  const { postFileRequest } = require('../src/shared/fs-queue.cjs');
  let disk;
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const { operation } = JSON.parse(options.body);
    calls.push(operation);
    if (operation !== 'readFile') throw new TypeError('Connection lost');
    return Response.json({ value: disk, revision: 'verified' });
  });
  const save = { operation: 'writeFile', args: ['Note.md', 'YQ=='] };
  disk = 'YQ==';
  assert.deepEqual(await postFileRequest('fs', save), { value: null, revision: 'verified' });
  disk = 'Yg==';
  await assert.rejects(postFileRequest('fs', save), /Connection lost/);
  await assert.rejects(postFileRequest('fs', { ...save, operation: 'appendFile' }), /Connection lost/);
  assert.deepEqual(calls, ['writeFile', 'readFile', 'writeFile', 'readFile', 'appendFile']);
});

test('renaming a folder transfers child revisions and clears replaced entries', () => {
  const { moveRevisions } = require('../src/shared/fs-queue.cjs');
  const versions = new Map([['/A/sub/x.md', 'read'], ['/AA/x.md', 'sibling'], ['/B/gone.md', 'old']]);
  moveRevisions(versions, '/A', '/B');
  assert.deepEqual([...versions], [['/AA/x.md', 'sibling'], ['/B/sub/x.md', 'read']]);
  moveRevisions(versions, '/B/sub/x.md', '/B/sub/y.md');
  moveRevisions(versions, '/B/sub/y.md', '/B/sub/y.md');
  assert.equal(versions.get('/B/sub/y.md'), 'read');
  assert.equal(versions.has('/B/sub/x.md'), false);
});

test('same-batch metadata coalescing deduplicates reads without crossing writes', async () => {
  const sent = [];
  const request = createFileQueue(async (route, data) => {
    sent.push({ route, data });
    if (route === 'fs') return { op: data.operation, arg: data.args[0] };
    return data.map(item => ({ op: item.operation, arg: item.args[0] }));
  }, true);

  const results = await Promise.all([
    request({ operation: 'stat', args: ['/v/a.md'] }),
    request({ operation: 'stat', args: ['/v/b.md'] }),
    request({ operation: 'stat', args: ['/v/a.md'] }),
    request({ operation: 'readdir', args: ['/v', { withFileTypes: true }] }),
    request({ operation: 'readdir', args: ['/v'] }),
    request({ operation: 'writeFile', args: ['/v/a.md', 'YQ=='] }),
    request({ operation: 'stat', args: ['/v/a.md'] }),
  ]);

  assert.deepEqual(results, [
    { op: 'stat', arg: '/v/a.md' },
    { op: 'stat', arg: '/v/b.md' },
    { op: 'stat', arg: '/v/a.md' },
    { op: 'readdir', arg: '/v' },
    { op: 'readdir', arg: '/v' },
    { op: 'writeFile', arg: '/v/a.md' },
    { op: 'stat', arg: '/v/a.md' },
  ]);
  // Batch 1: 4 unique metadata ops (a.md stat coalesced; readdir with/without withFileTypes distinct)
  assert.equal(sent.length, 3);
  assert.equal(sent[0].route, 'metadata');
  assert.equal(sent[0].data.length, 4);
  assert.equal(sent[1].route, 'fs');
  assert.equal(sent[1].data.operation, 'writeFile');
  assert.equal(sent[2].route, 'fs');
  assert.equal(sent[2].data.operation, 'stat');
});
