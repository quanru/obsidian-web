const fs = require('node:fs');
const path = require('node:path');

function makeNode(stat, children) {
  return {
    file: stat.isFile(),
    dir: stat.isDirectory(),
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    birthtimeMs: stat.birthtimeMs,
    ino: stat.ino,
    children,
  };
}

function parentRel(relPath) {
  const idx = relPath.lastIndexOf('/');
  return idx === -1 ? '' : relPath.slice(0, idx);
}

function baseName(relPath) {
  const idx = relPath.lastIndexOf('/');
  return idx === -1 ? relPath : relPath.slice(idx + 1);
}

function createVaultIndex(vault, options = {}) {
  const root = path.resolve(vault);
  const nodes = new Map();
  const verifiedDirs = new Set();
  const snapshotJsonCache = new Map();
  const listeners = new Set();
  const unavailableListeners = new Set();
  const onInvalidate = options.onInvalidate || null;
  let watcher = null;
  let healthy = false;
  let watcherHealthy = false;
  let closed = false;

  function markUnhealthy() {
    healthy = false;
    watcherHealthy = false;
    nodes.clear();
    verifiedDirs.clear();
    if (watcher) {
      try { watcher.close(); } catch {}
      watcher = null;
    }
    for (const cb of unavailableListeners) {
      try { cb(); } catch {}
    }
    unavailableListeners.clear();
  }

  function pruneVerifiedDirs(relPath) {
    if (!relPath) {
      verifiedDirs.clear();
      return;
    }
    verifiedDirs.delete(relPath);
    const prefix = relPath + '/';
    for (const dir of verifiedDirs) {
      if (dir.startsWith(prefix)) verifiedDirs.delete(dir);
    }
  }

  function removeSubtree(relPath) {
    snapshotJsonCache.clear();
    if (!relPath) {
      nodes.clear();
      verifiedDirs.clear();
      snapshotJsonCache.clear();
      return;
    }
    const existing = nodes.get(relPath);
    const parent = nodes.get(parentRel(relPath));
    if (parent?.children) parent.children.delete(baseName(relPath));
    pruneVerifiedDirs(relPath);
    if (!existing) {
      onInvalidate?.(relPath);
      return;
    }
    const stack = [relPath];
    while (stack.length) {
      const current = stack.pop();
      const node = nodes.get(current);
      if (!node) continue;
      nodes.delete(current);
      verifiedDirs.delete(current);
      onInvalidate?.(current);
      if (node.children) {
        for (const childName of node.children) {
          stack.push(current ? current + '/' + childName : childName);
        }
      }
    }
  }

  function scanDir(absDir, relDir) {
    const dirStat = fs.lstatSync(absDir, { throwIfNoEntry: false });
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      removeSubtree(relDir);
      return false;
    }
    const oldNode = nodes.get(relDir);
    const oldChildren = oldNode?.children ? new Set(oldNode.children) : null;
    const children = new Set();
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      removeSubtree(relDir);
      return false;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const childAbs = path.join(absDir, entry.name);
      const childStat = fs.lstatSync(childAbs, { throwIfNoEntry: false });
      if (!childStat || childStat.isSymbolicLink()) continue;
      const childRel = relDir ? relDir + '/' + entry.name : entry.name;
      children.add(entry.name);
      if (oldChildren) oldChildren.delete(entry.name);
      if (childStat.isDirectory()) {
        scanDir(childAbs, childRel);
      } else {
        const prev = nodes.get(childRel);
        if (prev?.dir) removeSubtree(childRel);
        nodes.set(childRel, makeNode(childStat, null));
      }
    }
    if (oldChildren) {
      for (const gone of oldChildren) {
        removeSubtree(relDir ? relDir + '/' + gone : gone);
      }
    }
    nodes.set(relDir, makeNode(dirStat, children));
    verifiedDirs.add(relDir);
    return true;
  }

  function ensureAncestors(relPath) {
    const parts = relPath.split('/');
    let curRel = '';
    let curAbs = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      const nextRel = curRel ? curRel + '/' + part : part;
      const nextAbs = path.join(curAbs, part);
      const stat = fs.lstatSync(nextAbs, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
        removeSubtree(nextRel);
        return false;
      }
      let parentNode = nodes.get(curRel);
      if (!parentNode || !parentNode.dir) {
        const pStat = fs.lstatSync(curAbs, { throwIfNoEntry: false });
        if (!pStat || pStat.isSymbolicLink() || !pStat.isDirectory()) return false;
        parentNode = makeNode(pStat, new Set());
        nodes.set(curRel, parentNode);
      }
      parentNode.children.add(part);
      let node = nodes.get(nextRel);
      if (!node || !node.dir) {
        node = makeNode(stat, new Set());
        nodes.set(nextRel, node);
      } else {
        node.size = stat.size;
        node.mtimeMs = stat.mtimeMs;
        node.ctimeMs = stat.ctimeMs;
        node.birthtimeMs = stat.birthtimeMs;
        node.ino = stat.ino;
      }
      verifiedDirs.add(nextRel);
      curRel = nextRel;
      curAbs = nextAbs;
    }
    return true;
  }

  function refreshPath(relPath, isRename = false) {
    snapshotJsonCache.clear();
    onInvalidate?.(relPath);
    if (!healthy) return;
    if (!relPath) {
      pruneVerifiedDirs('');
      scanDir(root, '');
      return;
    }
    if (isRename) pruneVerifiedDirs(relPath);
    const absPath = path.join(root, relPath);
    const stat = fs.lstatSync(absPath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) {
      removeSubtree(relPath);
      return;
    }
    if (!ensureAncestors(relPath)) return;
    const pRel = parentRel(relPath);
    const name = baseName(relPath);
    const parentNode = nodes.get(pRel);
    if (parentNode?.children) parentNode.children.add(name);

    const prev = nodes.get(relPath);
    if (stat.isDirectory()) {
      if (!prev || !prev.dir || isRename) {
        scanDir(absPath, relPath);
      } else {
        prev.size = stat.size;
        prev.mtimeMs = stat.mtimeMs;
        prev.ctimeMs = stat.ctimeMs;
        prev.birthtimeMs = stat.birthtimeMs;
        prev.ino = stat.ino;
      }
    } else {
      if (prev?.dir) {
        removeSubtree(relPath);
        if (parentNode?.children) parentNode.children.add(name);
      }
      nodes.set(relPath, makeNode(stat, null));
    }
  }

  function handleFsEvent(event, rawFilename) {
    if (closed || !healthy) return;
    const relPath = rawFilename
      ? String(rawFilename).split(path.sep).join('/').replace(/^\/+|\/+$/g, '')
      : '';
    if (event === 'rename') pruneVerifiedDirs(relPath);
    refreshPath(relPath, event === 'rename');
    if (relPath) {
      for (const cb of listeners) {
        try { cb(event, relPath); } catch {}
      }
    }
  }

  if (options.watch !== false) {
    try {
      watcher = fs.watch(root, { recursive: true }, handleFsEvent);
      watcher.once('error', markUnhealthy);
      watcherHealthy = true;
      if (scanDir(root, '')) {
        healthy = true;
      } else {
        markUnhealthy();
      }
    } catch {
      markUnhealthy();
    }
  }

  function snapshotFromIndex(dirRel, recursive) {
    const dirNode = nodes.get(dirRel);
    if (!dirNode) return null;
    if (!dirNode.dir) throw Object.assign(Error('Not a directory'), { code: 'ENOTDIR' });
    const snapshot = Object.create(null);
    if (!recursive) {
      for (const name of dirNode.children) {
        const childRel = dirRel ? dirRel + '/' + name : name;
        const child = nodes.get(childRel);
        if (child) snapshot[name] = child.mtimeMs + ':' + child.size;
      }
      return snapshot;
    }
    const prefix = dirRel ? dirRel + '/' : '';
    const stack = [[dirRel, dirNode]];
    while (stack.length) {
      const [curRel, curNode] = stack.pop();
      for (const name of curNode.children) {
        const childRel = curRel ? curRel + '/' + name : name;
        const child = nodes.get(childRel);
        if (!child) continue;
        const relKey = prefix ? childRel.slice(prefix.length) : childRel;
        snapshot[relKey] = child.mtimeMs + ':' + child.size;
        if (child.dir && child.children) stack.push([childRel, child]);
      }
    }
    return snapshot;
  }

  function readdirFromIndex(dirRel, withFileTypes) {
    const dirNode = nodes.get(dirRel);
    if (!dirNode) return null;
    if (!dirNode.dir) throw Object.assign(Error('Not a directory'), { code: 'ENOTDIR' });
    const out = [];
    for (const name of dirNode.children) {
      const childRel = dirRel ? dirRel + '/' + name : name;
      const child = nodes.get(childRel);
      if (!child) continue;
      if (withFileTypes) out.push({ name, file: child.file, directory: child.dir });
      else out.push(name);
    }
    return out;
  }

  return {
    get healthy() { return healthy; },
    get watcherHealthy() { return watcherHealthy; },
    get(relPath) { return healthy ? nodes.get(relPath) : undefined; },
    isVerifiedDir(relPath) { return healthy && verifiedDirs.has(relPath); },
    markVerifiedDir(relPath) { if (healthy) verifiedDirs.add(relPath); },
    pruneVerifiedDirs,
    refreshPath,
    removeSubtree,
    snapshotFromIndex(dirRel, recursive) {
      if (!healthy) return null;
      return snapshotFromIndex(dirRel, recursive);
    },
    snapshotJsonFromIndex(dirRel, recursive) {
      if (!healthy) return null;
      const key = dirRel + '\0' + (recursive ? '1' : '0');
      let buf = snapshotJsonCache.get(key);
      if (!buf) {
        const snap = snapshotFromIndex(dirRel, recursive);
        if (!snap) return null;
        buf = Buffer.from(JSON.stringify({ value: snap }));
        if (snapshotJsonCache.size >= 32) snapshotJsonCache.clear();
        snapshotJsonCache.set(key, buf);
      }
      return buf;
    },
    readdirFromIndex(dirRel, withFileTypes) {
      if (!healthy) return null;
      return readdirFromIndex(dirRel, withFileTypes);
    },
    subscribe(onEvent, onUnavailable) {
      if (!watcherHealthy) {
        onUnavailable?.();
        return () => {};
      }
      listeners.add(onEvent);
      if (onUnavailable) unavailableListeners.add(onUnavailable);
      return () => {
        listeners.delete(onEvent);
        if (onUnavailable) unavailableListeners.delete(onUnavailable);
      };
    },
    close() {
      closed = true;
      healthy = false;
      watcherHealthy = false;
      nodes.clear();
      verifiedDirs.clear();
      snapshotJsonCache.clear();
      listeners.clear();
      unavailableListeners.clear();
      if (watcher) {
        try { watcher.close(); } catch {}
        watcher = null;
      }
    },
  };
}

module.exports = { createVaultIndex };
