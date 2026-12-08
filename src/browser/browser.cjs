const { Buffer } = require('buffer');
const path = require('path-browserify');

function sync(route, data) {
  const request = new XMLHttpRequest();
  request.open(data ? 'POST' : 'GET', '/_local/' + route, false);
  if (data) {
    request.setRequestHeader('Content-Type', 'application/json');
    request.setRequestHeader('X-Vault-UI', '1');
  }
  request.send(data && JSON.stringify(data));
  if (request.status !== 200) throw Error('Local vault service returned ' + request.status);
  return JSON.parse(request.responseText);
}

const { vault, version, metadataBatch, readBatch, nativeWatch, pathSwitch } = sync('config');
const { createFileQueue, postFileRequest, moveRevisions } = require('../shared/fs-queue.cjs');
const fs = { constants: { F_OK: 0, R_OK: 4, W_OK: 2 }, promises: {} };
const markdownRevisions = new Map();
const operations = ['exists', 'access', 'realpath', 'stat', 'lstat', 'readdir', 'readFile',
  'writeFile', 'appendFile', 'mkdir', 'rename', 'copyFile', 'unlink', 'rmdir', 'utimes'];
const decorate = item => ({ ...item, isFile: () => item.file, isDirectory: () => item.directory,
  isSymbolicLink: () => false, mtime: new Date(item.mtimeMs), ctime: new Date(item.ctimeMs),
  birthtime: new Date(item.birthtimeMs) });

for (const operation of operations) {
  const requestArgs = args => {
    if (operation === 'writeFile' || operation === 'appendFile') {
      const encoding = typeof args[2] === 'string' ? args[2] : args[2]?.encoding;
      args[1] = Buffer.from(args[1], encoding).toString('base64');
    }
    const expectedRevision = operation === 'writeFile' ? markdownRevisions.get(path.normalize(args[0])) : undefined;
    return { operation, args, expectedRevision };
  };
  const result = ({ value, error, revision }, args) => {
    if (error) throw Object.assign(Error(error.message), { code: error.code });
    if (revision) markdownRevisions.set(path.normalize(args[0]), revision);
    if (operation === 'unlink' || operation === 'appendFile' || operation === 'copyFile') {
      // These operations did not return a revision for the new contents.
      markdownRevisions.delete(path.normalize(operation === 'copyFile' ? args[1] : args[0]));
    }
    if (operation === 'rename') {
      moveRevisions(markdownRevisions, path.resolve(args[0]), path.resolve(args[1]));
    }
    if (operation === 'stat' || operation === 'lstat') return decorate(value);
    if (operation === 'readdir' && args[1]?.withFileTypes) return value.map(decorate);
    if (operation === 'readFile') {
      const encoding = typeof args[1] === 'string' ? args[1] : args[1]?.encoding;
      const buffer = Buffer.from(value, 'base64');
      return encoding ? buffer.toString(encoding) : buffer;
    }
    return value;
  };
  fs[operation + 'Sync'] = (...args) => result(sync('fs', requestArgs(args)), args);
  fs.promises[operation] = async (...args) => {
    const signal = operation === 'readFile' ? args[1]?.signal : undefined;
    return result(await requestFile(requestArgs(args), signal), args);
  };
  fs[operation] = (...args) => {
    const callback = args.pop();
    if (typeof callback !== 'function') throw new TypeError('Expected a filesystem callback');
    fs.promises[operation](...args).then(
      value => operation === 'exists' ? callback(value) : callback(null, value),
      error => operation === 'exists' ? callback(false) : callback(error),
    );
  };
}

const requestFile = createFileQueue(postFileRequest, metadataBatch);

// Consecutive Markdown reads may share one adapter queue entry. Every other
// queued operation closes the group so writes and renames keep their ordering.
const readGroups = new WeakMap();
window.vaultWebEndReadGroup = adapter => readGroups.delete(adapter);
if (readBatch) window.vaultWebRead = (adapter, note) => {
  let group = readGroups.get(adapter);
  if (!group || group.length === 32) {
    group = [];
    const run = adapter.queue(async () => {
      if (readGroups.get(adapter) === group) readGroups.delete(adapter);
      const paths = group.map(item => adapter.getFullPath(item.note));
      const rows = await postFileRequest('read-batch', paths);
      if (rows.length !== paths.length) throw Error('Incomplete vault read');
      await Promise.all(rows.map(async (row, i) => {
        const item = group[i];
        try {
          if (row.error) throw Object.assign(Error(row.error), { code: row.error });
          if (row.single) item.resolve(await fs.promises.readFile(paths[i], 'utf8'));
          else {
            if (row.revision) markdownRevisions.set(path.normalize(paths[i]), row.revision);
            item.resolve(row.text);
          }
        } catch (error) { item.reject(error); }
      }));
    });
    readGroups.set(adapter, group);
    run.catch(error => { for (const item of group) item.reject(error); });
  }
  return new Promise((resolve, reject) => group.push({ note, resolve, reject }));
};

fs.watch = (directory, options, callback = options) => {
  const snapshot = async () => {
    const { value, error } = await requestFile({ operation: 'watchSnapshot', args: [directory, options?.recursive] });
    if (error && error.code !== 'ENOENT') throw Object.assign(Error(error.message), { code: error.code });
    return value ?? {};
  };
  let previous;
  let closed = false;
  let timer;
  let listener = typeof callback === 'function' ? callback : null;
  async function poll() {
    try {
      const current = await snapshot();
      if (!closed && previous) {
        for (const name of new Set([...Object.keys(previous), ...Object.keys(current)])) {
          if (current[name] !== previous[name]) {
            listener?.(Object.hasOwn(current, name) && Object.hasOwn(previous, name) ? 'change' : 'rename', name);
          }
        }
      }
      previous = current;
    } catch {
      // Retry after a transient disconnect or while a directory is being renamed.
    } finally {
      if (!closed) timer = setTimeout(poll, 1000);
    }
  }
  void poll();
  const watcher = {
    close() { closed = true; clearTimeout(timer); },
    on(event, handler) { if (event === 'change') listener = handler; return watcher; },
  };
  return watcher;
};

// Fan out one native event stream to Obsidian's per-directory watchers.
if (nativeWatch) {
  const poll = fs.watch;
  const listeners = new Map();
  let stream;
  let reconnectTimer;
  let retryDelay = 1000;
  let interrupted = false;
  function dispatch(event, file) {
    let directory = path.dirname(file);
    while (directory === vault || directory.startsWith(vault + '/')) {
      for (const watch of listeners.get(directory) ?? []) {
        const relative = path.relative(directory, file);
        if (watch.recursive || !relative.includes('/')) watch.notify(event, relative);
      }
      directory = path.dirname(directory);
    }
  }
  async function reconcileAfterReconnect(currentVault) {
    const { value, error } = await requestFile({ operation: 'watchSnapshot', args: [vault, true] });
    if (error?.code === 'ENOENT') return;
    if (error) throw Error(error.message);
    const loaded = new Map();
    for (const file of currentVault.getAllLoadedFiles()) {
      const relative = file.path ? file.path.replace(/^\/+/, '') : '';
      if (relative) loaded.set(relative, file);
    }
    for (const [relative, signature] of Object.entries(value)) {
      const existing = loaded.get(relative);
      if (existing) {
        loaded.delete(relative);
        if (existing.children) continue;
        const sep = signature.indexOf(':');
        const mtime = Number(signature.slice(0, sep));
        const size = Number(signature.slice(sep + 1));
        if (Math.trunc(mtime) === existing.stat.mtime && size === existing.stat.size) continue;
      }
      dispatch('rename', path.join(vault, relative));
    }
    for (const relative of loaded.keys()) {
      dispatch('rename', path.join(vault, relative));
    }
  }
  function events() {
    if (stream || reconnectTimer) return;
    stream = new EventSource('/_local/events');
    stream.onopen = () => {
      retryDelay = 1000;
      if (interrupted) {
        interrupted = false;
        const currentVault = window.app?.vault;
        if (currentVault) void reconcileAfterReconnect(currentVault).catch(console.error);
      }
    };
    stream.onmessage = ({ data }) => {
      const [event, relative] = JSON.parse(data);
      dispatch(event, path.join(vault, relative));
    };
    stream.onerror = () => {
      stream.close();
      stream = null;
      interrupted = true;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (listeners.size) events();
      }, retryDelay);
      retryDelay = Math.min(30000, retryDelay * 2);
    };
    stream.addEventListener('watch-unavailable', () => {
      stream.close();
      stream = null;
      fs.watch = poll;
      for (const [dir, watches] of listeners) {
        for (const watch of watches) watch.fallback = poll(dir, { recursive: watch.recursive }, watch.notify);
      }
    });
  }
  fs.watch = (directory, options, callback = options) => {
    const dir = path.normalize(directory).replace(/\/$/, '');
    if (!listeners.has(dir)) listeners.set(dir, new Set());
    let handler = typeof callback === 'function' ? callback : null;
    const watch = { recursive: !!options?.recursive, notify: (...args) => handler?.(...args),
      on(event, fn) { if (event === 'change') handler = fn; return watch; },
      close() {
        watch.fallback?.close();
        const watches = listeners.get(dir);
        watches?.delete(watch);
        if (!watches?.size) listeners.delete(dir);
        if (!listeners.size) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
          stream?.close();
          stream = null;
          retryDelay = 1000;
          interrupted = false;
        }
      },
    };
    listeners.get(dir).add(watch);
    events();
    return watch;
  };
}

const clipboard = navigator.clipboard;
const readText = clipboard?.readText.bind(clipboard);
const writeText = clipboard?.writeText.bind(clipboard);
const ignore = () => {};
async function pasteText() {
  if (!readText) return;
  const target = document.activeElement;
  try {
    const text = await readText();
    if (document.activeElement === target) document.execCommand('insertText', false, text);
  } catch {
    // Clipboard permission is controlled by the browser host.
  }
}
const win = { isFullScreen: () => !!document.fullscreenElement, isFocused: () => document.hasFocus(), setBackgroundColor: ignore, setVibrancy: ignore,
  setTitle: ignore, maximize: ignore, setFrameZoomLevel: ignore, setMinimumSize: ignore, show: ignore, hide: ignore, setRepresentedFilename: ignore, setDocumentEdited: ignore, on: ignore };
// The browser host owns minimization. Obsidian can still request focus for the page.
win.isMinimized = () => false;
win.focus = () => window.focus();
const nativeTheme = { removeAllListeners: () => nativeTheme, on: ignore,
  get shouldUseDarkColors() { return matchMedia('(prefers-color-scheme: dark)').matches; } };
const session = { availableSpellCheckerLanguages: [], setSpellCheckerLanguages: ignore,
  setSpellCheckerEnabled: ignore };
const requestListeners = new Map();

async function bridgeRequest(params) {
  const { url, method, headers, contentType, body } = params;
  const bodyBase64 = body == null ? undefined : Buffer.from(body).toString('base64');
  const response = await fetch('/_local/request-url', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Vault-UI': '1' },
    body: JSON.stringify({ url, method, headers, contentType, bodyBase64 }),
  });
  if (!response.ok) throw new Error('Local requestUrl service returned ' + response.status);
  const { value, error } = await response.json();
  if (error) throw new Error(error);
  const bytes = Buffer.from(value.body, 'base64');
  return { status: value.status, headers: value.headers,
    body: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
}

function showVaultSwitcher() {
  if (document.querySelector('dialog[data-vault-switcher]')) return;
  const dialog = document.createElement('dialog');
  dialog.dataset.vaultSwitcher = '';
  dialog.className = 'modal mod-narrow';
  dialog.style.color = 'var(--text-normal)';
  dialog.style.boxShadow = 'var(--shadow-l)';
  dialog.style.fontFamily = 'var(--font-interface)';
  const style = document.createElement('style');
  style.textContent = 'dialog[data-vault-switcher]::backdrop { background: var(--background-modifier-cover); }';
  dialog.append(style);
  dialog.setAttribute('aria-label', 'Switch vault');
  const form = document.createElement('form');
  form.className = 'modal-content';
  const title = document.createElement('div');
  title.className = 'modal-title';
  title.textContent = 'Open another vault';
  const help = document.createElement('p');
  help.style.color = 'var(--text-muted)';
  help.textContent = 'Enter the absolute path to a vault on this computer.';
  const input = document.createElement('input');
  input.type = 'text';
  input.spellcheck = false;
  input.required = true;
  input.style.width = '100%';
  input.placeholder = '/path/to/vault';
  input.setAttribute('aria-label', 'Destination vault path');
  const actions = document.createElement('div');
  actions.className = 'modal-button-container';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = 'Cancel';
  cancel.onclick = () => dialog.close();
  const open = document.createElement('button');
  open.textContent = 'Open vault';
  open.className = 'mod-cta';
  actions.append(cancel, open);
  form.append(title, help, input, actions);
  dialog.append(form);
  document.body.append(dialog);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  input.oninput = () => input.setCustomValidity('');
  form.onsubmit = async event => {
    event.preventDefault();
    const address = input.value.trim();
    let url;
    if (address.startsWith('/')) {
      if (!pathSwitch) {
        help.textContent = 'Restart the local vault service to enable opening folders by path.';
        return;
      }
    } else {
      url = URL.canParse(address) ? new URL(address) : null;
      if (!url || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' ||
          Number(url.port) < 20000 || Number(url.port) >= 50000 ||
          url.username || url.password || url.pathname !== '/') {
        input.setCustomValidity('Enter an absolute vault folder path.');
        input.reportValidity();
        return;
      }
    }
    open.disabled = true;
    try {
      const saves = [];
      window.app?.workspace?.iterateAllLeaves(leaf => {
        if (leaf.view.getViewType() === 'markdown') saves.push(leaf.view.save());
      });
      await Promise.all(saves);
      if (!url) {
        help.textContent = 'Opening the vault… Confirm the folder if prompted.';
        const response = await fetch('/_local/open-vault', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Vault-UI': '1' },
          body: JSON.stringify({ folder: address }),
        });
        if (!response.ok) throw Error('The local vault service could not open this folder.');
        const result = await response.json();
        if (result.error) throw Error(result.error);
        url = new URL(result.url);
      }
      if (dialog.open) location.assign(url.href);
    } catch (error) {
      help.textContent = error.message || 'Could not open the vault.';
      open.disabled = false;
    }
  };
  dialog.showModal();
  input.focus();
}

document.addEventListener('click', event => {
  if (event.target.closest?.('.workspace-drawer-vault-switcher')) {
    event.stopPropagation();
    showVaultSwitcher();
  }
}, true);

const electron = {
  ipcRenderer: {
    on: ignore,
    once(channel, listener) { requestListeners.set(channel, listener); },
    removeListener(channel, listener) {
      if (requestListeners.get(channel) === listener) requestListeners.delete(channel);
    },
    send(channel, reply, params) {
      if (channel !== 'request-url') {
        if (channel === 'context-menu') {
          const listener = requestListeners.get(channel);
          requestListeners.delete(channel);
          listener?.(null, null);
        }
        return;
      }
      const listener = requestListeners.get(reply);
      requestListeners.delete(reply);
      if (listener) void bridgeRequest(params).then(
        value => listener(null, value),
        error => listener(null, { error }),
      );
    },
    invoke: async () => null,
    sendSync(channel, arg) {
      switch (channel) {
        case 'starter': showVaultSwitcher(); return null;
        case 'vault': return { id: 'vault-ui', path: vault };
        case 'vault-list': return { 'vault-ui': { path: vault } };
        case 'version': return version;
        case 'disable-update': return true;
        case 'policy': return { plugins: true, themes: true, snippets: true };
        case 'frame': return 'native';
        case 'file-url': return location.origin + '/_local/resource/';
        case 'terms': return 'I understand and agree that I am not allowed to distribute the Obsidian application, in any form, without explicit approval from the Obsidian team. I also understand that Obsidian is a registered trademark, and I cannot use it without explicit permission granted by the Obsidian team.';
        case 'trash':
          try {
            const folder = path.join(vault, '.trash');
            fs.mkdirSync(folder, { recursive: true });
            fs.renameSync(arg, path.join(folder, Date.now() + '-' + path.basename(arg)));
            return true;
          } catch { return false; }
        default: return null;
      }
    },
  },
  remote: {
    nativeTheme,
    safeStorage: { isEncryptionAvailable: () => false },
    app: { getVersion: () => version, getLocale: () => navigator.language, getPreferredSystemLanguages: () => navigator.languages, getPath: () => vault },
    getCurrentWindow: () => win,
    getCurrentWebContents: () => ({ session, copy: () => document.execCommand('copy'),
      cut: () => document.execCommand('cut'), paste: pasteText, showDefinitionForSelection: ignore }),
  },
  clipboard: { readText: () => readText?.() ?? '', writeText: value => writeText?.(value) },
  shell: { openExternal: url => { if (/^https?:/i.test(url)) window.open(url, '_blank', 'noopener'); } },
};
const modules = {
  util: { deprecate(fn, message) {
    let warned = false;
    return function(...args) {
      if (!warned) { warned = true; console.warn(message); }
      return new.target ? Reflect.construct(fn, args, new.target) : Reflect.apply(fn, this, args);
    };
  } },
  electron, fs, 'fs/promises': fs.promises, 'original-fs': fs, path,
  url: { pathToFileURL: file => new URL('file://' + file.split('/').map(encodeURIComponent).join('/')) },
  tty: { isatty: () => false },
  os: { hostname: () => 'Local browser', version: () => 'Browser', release: () => '', platform: () => 'linux' },
  crypto: { randomBytes: size => Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(size))) },
};
let pluginApi;
window.vaultWebPluginApi = api => {
  if (!pluginApi) {
    const platform = { ...api.Platform, isDesktopApp: false };
    const exports = Object.getOwnPropertyDescriptors(api);
    exports.Platform = { value: platform, enumerable: true };
    pluginApi = Object.create(Object.getPrototypeOf(api), exports);
  }
  return pluginApi;
};
window.Buffer = Buffer;
// Browser console streams have no terminal, but Node logging libraries probe
// their descriptors before choosing formatting and color support.
const consoleStream = (fd, log) => ({
  fd, isTTY: false,
  write(chunk, encoding, callback) {
    log(String(chunk).replace(/\n$/, ''));
    const done = typeof encoding === 'function' ? encoding : callback;
    if (typeof done === 'function') queueMicrotask(done);
    return true;
  },
});
window.process = { stdout: consoleStream(1, console.log.bind(console)), stderr: consoleStream(2, console.error.bind(console)), platform: 'linux', versions: { electron: version, node: '22.0.0' }, env: {}, cwd: () => vault };
window.require = name => modules[name.replace(/^node:/, '')];

const browserOpen = window.open.bind(window);
window.open = (url, target, features) => {
  // Obsidian renders modals inline when the host cannot provide a native child window.
  if (url === 'about:blank' && features?.split(',').includes('popup')) return null;
  return browserOpen(url, target, features);
};

document.addEventListener('versionUpdate', ({ detail }) => {
  const { pluginName, version } = detail ?? {};
  const app = window.app;
  const settings = app?.setting;
  // Obsidian removes the selected plugin settings tab when the plugin is unloaded.
  if (typeof pluginName === 'string' && typeof version === 'string' &&
      settings?.containerEl?.isConnected && !settings.activeTab && settings.lastTabId === pluginName &&
      app.plugins?.plugins?.[pluginName]?.manifest?.version === version) {
    settings.openTabById(pluginName);
  }
});

// In Obsidian 1.14.4, the autosave timer reads getViewData even during IME composition.
// Let it save completed edits while keeping the candidate text out of the file.
document.addEventListener('compositionstart', event => {
  const editor = event.target.closest?.('.cm-content');
  const view = window.app?.workspace?.activeLeaf?.view;
  if (!editor || !view?.contentEl?.contains(editor) || view.getViewType() !== 'markdown') return;

  const file = view.file;
  const getViewData = view.getViewData;
  const previous = getViewData.call(view);
  const readBeforeComposition = () => previous;
  view.getViewData = readBeforeComposition;

  function restore() {
    editor.removeEventListener('compositionend', restore);
    editor.removeEventListener('blur', restore);
    // CodeMirror handles the final input event before we ask Obsidian to save again.
    setTimeout(() => {
      if (view.getViewData !== readBeforeComposition) return;
      view.getViewData = getViewData;
      if (view.file === file && getViewData.call(view) !== previous) view.requestSave();
    }, 0);
  }

  editor.addEventListener('compositionend', restore);
  editor.addEventListener('blur', restore);
}, true);

const note = new URLSearchParams(location.search).get('file');
if (note) {
  const boot = setInterval(() => {
    if (!window.app?.workspace) return;
    clearInterval(boot);
    window.app.workspace.onLayoutReady(() => {
      const file = window.app.vault.getAbstractFileByPath(note);
      if (file?.extension) window.app.workspace.getLeaf().openFile(file);
    });
  }, 50);
  setTimeout(() => clearInterval(boot), 30000);
}
