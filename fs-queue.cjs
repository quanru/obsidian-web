// Keep Chromium's pending request queue bounded during the initial vault scan.
const metadata = new Set(['access', 'exists', 'realpath', 'readdir', 'stat', 'lstat']);
function createFileQueue(send, batchMetadata) {
  const pending = [];
  let active = 0;
  let scheduled = false;
  function schedule() {
    if (!scheduled) {
      scheduled = true;
      queueMicrotask(drain);
    }
  }
  function drain() {
    scheduled = false;
    while (active < 6 && pending.length) {
      const first = pending.shift();
      const group = [first];
      if (batchMetadata && metadata.has(first.data.operation)) {
        while (group.length < 128 && pending.length && metadata.has(pending[0].data.operation)) {
          group.push(pending.shift());
        }
      }
      active++;
      void (async () => {
        try {
          if (group.length === 1) first.resolve(await send('fs', first.data, first.signal));
          else {
            const results = await send('metadata', group.map(item => item.data));
            if (results.length !== group.length) throw Error('Incomplete filesystem response');
            group.forEach((item, i) => item.resolve(results[i]));
          }
        } catch (error) {
          group.forEach(item => item.reject(error));
        } finally {
          active--;
          schedule();
        }
      })();
    }
  }
  return (data, signal) => new Promise((resolve, reject) => {
    pending.push({ data, signal, resolve, reject });
    schedule();
  });
}
module.exports = { createFileQueue, metadata };
