const test = require('node:test');
const assert = require('node:assert/strict');
const { createFileQueue } = require('./fs-queue.cjs');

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
