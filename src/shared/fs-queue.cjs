// Keep Chromium's pending request queue bounded during the initial vault scan.
const metadata = new Set(['access', 'exists', 'realpath', 'readdir', 'stat', 'lstat']);
function metadataKey(data) {
  const args = data.args;
  if (!Array.isArray(args)) return data.operation;
  if (args.length === 1 && typeof args[0] === 'string') return data.operation + '\0' + args[0];
  return data.operation + '\0' + JSON.stringify(args);
}

function createFileQueue(send, batchMetadata) {
  let pending = [];
  let head = 0;
  let active = 0;
  let scheduled = false;
  function dequeue() {
    const item = pending[head];
    pending[head++] = undefined;
    if (head === pending.length) {
      pending.length = 0;
      head = 0;
    } else if (head >= 1024 && head * 2 >= pending.length) {
      pending = pending.slice(head);
      head = 0;
    }
    return item;
  }
  function schedule() {
    if (!scheduled) {
      scheduled = true;
      queueMicrotask(drain);
    }
  }
  function drain() {
    scheduled = false;
    while (active < 6 && head < pending.length) {
      const first = dequeue();
      const uniqueData = [first.data];
      const uniqueGroups = [[first]];
      if (batchMetadata && metadata.has(first.data.operation)) {
        const dedup = new Map([[metadataKey(first.data), 0]]);
        while (head < pending.length && metadata.has(pending[head].data.operation)) {
          const next = pending[head];
          const key = metadataKey(next.data);
          const existingIdx = dedup.get(key);
          if (existingIdx !== undefined) {
            uniqueGroups[existingIdx].push(dequeue());
          } else if (uniqueData.length < 128) {
            dedup.set(key, uniqueData.length);
            uniqueData.push(next.data);
            uniqueGroups.push([dequeue()]);
          } else {
            break;
          }
        }
      }
      active++;
      void (async () => {
        try {
          if (uniqueData.length === 1) {
            const result = await send('fs', uniqueData[0], uniqueGroups[0].length === 1 ? first.signal : undefined);
            for (const item of uniqueGroups[0]) item.resolve(result);
          } else {
            const results = await send('metadata', uniqueData);
            if (results.length !== uniqueData.length) throw Error('Incomplete filesystem response');
            for (let i = 0; i < uniqueGroups.length; i++) {
              const res = results[i];
              for (const item of uniqueGroups[i]) item.resolve(res);
            }
          }
        } catch (error) {
          for (const group of uniqueGroups) {
            for (const item of group) item.reject(error);
          }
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
