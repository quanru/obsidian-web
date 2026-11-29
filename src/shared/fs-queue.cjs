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
async function postFileRequest(route, data, signal) {
  const retryable = route === 'read-batch' || route === 'metadata' ||
    metadata.has(data.operation) || data.operation === 'readFile' || data.operation === 'watchSnapshot';
  const body = JSON.stringify(data);
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      const response = await fetch('/_local/' + route, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Vault-UI': '1' },
        body, signal,
      });
      if (!response.ok) throw Error('Local vault service returned ' + response.status);
      return await response.json();
    } catch (error) {
      if (error instanceof TypeError && data.operation === 'writeFile' && /\.md$/i.test(data.args[0])) {
        // A lost response can follow a completed save. Check the exact bytes
        // without replaying the write or changing a newer disk version.
        const saved = await postFileRequest('fs', { operation: 'readFile', args: [data.args[0]] });
        if (!saved.error && saved.revision && saved.value === data.args[1]) {
          return { value: null, revision: saved.revision };
        }
        throw error;
      }
      if (!retryable || !(error instanceof TypeError) || signal?.aborted || attempt >= 3) throw error;
      await new Promise(resolve => setTimeout(resolve, 250 * 3 ** attempt));
    }
  }
}

// Remap known revisions only after the filesystem confirms the move.
function moveRevisions(revisions, source, destination) {
  if (source === destination) return;
  const moved = [];
  for (const [file, version] of revisions) {
    if (file === source || file.startsWith(source + '/')) {
      moved.push([destination + file.slice(source.length), version]);
      revisions.delete(file);
    } else if (file === destination || file.startsWith(destination + '/')) {
      revisions.delete(file);
    }
  }
  for (const [file, version] of moved) revisions.set(file, version);
}

module.exports = { createFileQueue, metadata, postFileRequest, moveRevisions };
