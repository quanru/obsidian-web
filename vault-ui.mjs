#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

function shellQuote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log('Usage: obsidian-web <absolute-vault-directory> [--file <note>] [--json]\n       obsidian-web setup [archive]\n       obsidian-web open|connect|serve|stop --vault <directory> [--file <note>] [--json]');
    return;
  }
  if (args.length === 1 && args[0] === '--version') {
    console.log(JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url))).version);
    return;
  }
  if (args[0] === 'setup') {
    const child = spawn(process.execPath, [path.join(import.meta.dirname, 'install.mjs'), ...args.slice(1)], { stdio: 'inherit' });
    process.exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', code => resolve(code ?? 1));
    });
    return;
  }
  const { positionals: [command, ...extra], values } = parseArgs({
    allowPositionals: true,
    options: { vault: { type: 'string' }, file: { type: 'string' }, json: { type: 'boolean' } },
  });
  const direct = typeof command === 'string' && path.isAbsolute(command);
  const action = direct ? 'open' : command;
  const positionalVault = direct ? command : extra[0];
  if (!['open', 'connect', 'serve', 'stop'].includes(action) || extra.length > (direct ? 0 : 1) ||
      (positionalVault && (values.vault || !path.isAbsolute(positionalVault))) || !(values.vault || positionalVault)) {
    throw Error('Choose a vault with obsidian-web <absolute-directory> or use open --vault <directory>.');
  }
  const vault = fs.realpathSync(values.vault || positionalVault);
  if (!fs.statSync(vault).isDirectory() || vault === path.parse(vault).root) throw Error('Choose a vault directory');
  const home = path.resolve(process.env.VAULT_UI_HOME || path.join(os.homedir(), '.local/share/vault-ui'));
  const assets = path.join(home, 'obsidian-1.14.4');
  const entry = path.join(import.meta.dirname, 'server.cjs');
  if (['open', 'serve'].includes(action) && !fs.existsSync(path.join(assets, 'vault-ui.js'))) {
    throw Error('Run obsidian-web setup to install the local runtime first');
  }
  const hash = createHash('sha256').update('browser-v1:' + vault).digest();
  const dir = path.join(home, 'sessions', hash.toString('hex'));
  const port = 20000 + hash.readUInt32BE() % 30000;
  const base = 'http://127.0.0.1:' + port;
  const url = new URL(base);
  let file;
  if (values.file) {
    if (path.isAbsolute(values.file)) throw Error('--file requires a relative path');
    const target = fs.realpathSync(path.resolve(vault, values.file));
    file = path.relative(vault, target);
    if (file.startsWith('..' + path.sep) || !/\.md$/i.test(file) || !fs.statSync(target).isFile()) {
      throw Error('Choose an existing Markdown note inside the vault');
    }
    file = file.split(path.sep).join('/');
    url.searchParams.set('file', file);
  }
  function startInTerminal() {
    const args = file ? ' --file ' + shellQuote(file) : '';
    return Error('Obsidian Web is stopped for this vault. Run the following command in your system terminal.\n' +
      '"$HOME/.local/bin/obsidian-web" open --vault ' + shellQuote(vault) + args + ' --json');
  }
  const keyPath = path.join(dir, 'key');
  if (action !== 'connect') {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.writeFileSync(keyPath, randomBytes(32), { mode: 0o600, flag: 'wx' }); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  let key;
  try { key = fs.readFileSync(keyPath); }
  catch (error) {
    if (action === 'connect' && error.code === 'ENOENT') throw startInTerminal();
    throw error;
  }
  if (key.length !== 32) throw Error('The service key is still being created. Try again.');
  const sign = value => createHmac('sha256', key).update(value).digest('hex');
  async function running() {
    const challenge = randomBytes(16).toString('hex');
    let identity;
    try {
      const response = await fetch(base + '/_local/identity?challenge=' + challenge, {
        signal: AbortSignal.timeout(10000), redirect: 'error', headers: { connection: 'close' },
      });
      identity = await response.text();
    } catch (e) { if (e.cause?.code === 'ECONNREFUSED') return false;
      throw e; }
    if (identity !== sign('identify:' + challenge)) throw Error('The port is already in use by another service');
    return true;
  }
  const environment = { VAULT_UI_VAULT: vault, VAULT_UI_ASSETS: assets, PORT: String(port), VAULT_UI_KEY: keyPath };
  if (action === 'serve') {
    Object.assign(process.env, environment);
    await import(entry);
    return;
  }
  const reused = await running();
  if (action === 'stop') {
    if (reused) {
      const res = await fetch(base + '/_local/stop', {
        method: 'POST', headers: { authorization: sign('stop'), connection: 'close' },
        redirect: 'error', signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw Error('Could not stop the service');
      for (let i = 0; i < 100; i++) {
        try {
          if (!await running()) return { stopped: true, vault };
        } catch (error) {
          // A probe can connect just before the server finishes closing its sockets.
          if (!['ECONNRESET', 'UND_ERR_SOCKET'].includes(error.cause?.code)) throw error;
        }
        await delay(100);
      }
      throw Error('The service is still shutting down');
    }
    return { stopped: true, vault };
  }
  if (!reused) {
    if (action === 'connect') throw startInTerminal();
    const gate = path.join(os.homedir(), '.local/bin/dev-gate');
    const remoteGate = path.join(os.homedir(), '.local/share/omarchy-node/gate.py');
    let executable = process.execPath;
    let args = [entry];
    if (fs.existsSync(gate)) {
      executable = gate;
      args = ['run', '--kind', 'service', '--label', 'vault-ui', '--port', String(port), '--', process.execPath, entry];
    } else if (process.platform === 'linux' && fs.existsSync(remoteGate)) {
      executable = 'python3';
      args = [remoteGate, 'run', '--kind', 'service', '--label', 'vault-ui', '--', process.execPath, entry];
    }
    const log = path.join(dir, 'server.log');
    const fd = fs.openSync(log, 'a', 0o600);
    const child = spawn(executable, args, {
      detached: true, stdio: ['ignore', fd, fd],
      env: { ...process.env, ...environment },
    });
    fs.closeSync(fd);
    let failure;
    child.on('error', error => { failure = error; });
    child.unref();
    for (let i = 0; i < 650; i++) {
      if (await running()) break;
      if (failure || child.exitCode !== null || child.signalCode) throw Error('The service failed to start. Check ' + log);
      await delay(200);
    }
    if (!await running()) throw Error('The service is still starting. Check ' + log);
  }
  const response = await fetch(base + '/_local/config', { signal: AbortSignal.timeout(10000), redirect: 'error' });
  const config = response.ok && await response.json();
  if (!config || config.markdownRevisions !== true || config.readinessCheck !== true) {
    throw Error('The vault is running an older version. Save your notes, run obsidian-web stop for this vault, then reopen it.');
  }
  const readyUrl = new URL('/_local/ready', base);
  if (file) readyUrl.searchParams.set('file', file);
  const ready = await fetch(readyUrl, {
    headers: { authorization: sign('ready') }, signal: AbortSignal.timeout(10000), redirect: 'error',
  });
  if (!ready.ok) {
    throw Error('The local service could not read the Obsidian runtime or note. If you started it from WorkBuddy, stop and reopen the vault from your system terminal.');
  }
  if (direct && !values.json) {
    const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
    const browser = spawn(opener, [url.href], { stdio: 'ignore' });
    await new Promise((resolve, reject) => {
      browser.once('error', reject);
      browser.once('exit', code => code === 0 ? resolve() : reject(Error('Could not open the browser: ' + url.href)));
    });
    console.log(vault);
    return;
  }
  return { url: url.href, vault, file, reused };
}
main().then(result => { if (result) console.log(JSON.stringify(result)); }).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
