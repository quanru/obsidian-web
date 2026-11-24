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
  const { positionals: [command, ...extra], values } = parseArgs({
    allowPositionals: true,
    options: { vault: { type: 'string' }, file: { type: 'string' }, json: { type: 'boolean' } },
  });
  if (!['open', 'connect', 'serve', 'stop'].includes(command) || !values.vault || extra.length) {
    throw Error('用法: vault-ui open|connect|serve|stop --vault <目录> [--file <相对笔记路径>] [--json]');
  }
  const vault = fs.realpathSync(values.vault);
  if (!fs.statSync(vault).isDirectory() || vault === path.parse(vault).root) throw Error('请选择笔记库目录');
  const home = path.resolve(process.env.VAULT_UI_HOME || path.join(os.homedir(), '.local/share/vault-ui'));
  const assets = path.join(home, 'obsidian-1.14.4');
  const entry = path.join(import.meta.dirname, 'server.cjs');
  if (['open', 'serve'].includes(command) && !fs.existsSync(path.join(assets, 'vault-ui.js'))) {
    throw Error('请先运行 prepare.sh 安装本地运行时');
  }
  const hash = createHash('sha256').update('browser-v1:' + vault).digest();
  const dir = path.join(home, 'sessions', hash.toString('hex'));
  const port = 20000 + hash.readUInt32BE() % 30000;
  const base = 'http://127.0.0.1:' + port;
  const url = new URL(base);
  let file;
  if (values.file) {
    if (path.isAbsolute(values.file)) throw Error('--file 需要相对路径');
    const target = fs.realpathSync(path.resolve(vault, values.file));
    file = path.relative(vault, target);
    if (file.startsWith('..' + path.sep) || !/\.md$/i.test(file) || !fs.statSync(target).isFile()) {
      throw Error('请选择库内已有的 Markdown 笔记');
    }
    file = file.split(path.sep).join('/');
    url.searchParams.set('file', file);
  }
  function startInTerminal() {
    const args = file ? ' --file ' + shellQuote(file) : '';
    return Error('这个笔记库的 Obsidian Web 服务尚未启动。请在系统终端运行：\n' +
      '"$HOME/.local/bin/vault-ui" open --vault ' + shellQuote(vault) + args + ' --json');
  }
  const keyPath = path.join(dir, 'key');
  if (command !== 'connect') {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.writeFileSync(keyPath, randomBytes(32), { mode: 0o600, flag: 'wx' }); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  let key;
  try { key = fs.readFileSync(keyPath); }
  catch (error) {
    if (command === 'connect' && error.code === 'ENOENT') throw startInTerminal();
    throw error;
  }
  if (key.length !== 32) throw Error('服务密钥尚未就绪，请重试');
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
    if (identity !== sign('identify:' + challenge)) throw Error('端口已被其他服务占用');
    return true;
  }
  const environment = { VAULT_UI_VAULT: vault, VAULT_UI_ASSETS: assets, PORT: String(port), VAULT_UI_KEY: keyPath };
  if (command === 'serve') {
    Object.assign(process.env, environment);
    await import(entry);
    return;
  }
  const reused = await running();
  if (command === 'stop') {
    if (reused) {
      const res = await fetch(base + '/_local/stop', {
        method: 'POST', headers: { authorization: sign('stop'), connection: 'close' },
        redirect: 'error', signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw Error('停止失败');
      for (let i = 0; i < 100; i++) {
        try {
          if (!await running()) return { stopped: true, vault };
        } catch (error) {
          // A probe can connect just before the server finishes closing its sockets.
          if (!['ECONNRESET', 'UND_ERR_SOCKET'].includes(error.cause?.code)) throw error;
        }
        await delay(100);
      }
      throw Error('服务仍在退出中');
    }
    return { stopped: true, vault };
  }
  if (!reused) {
    if (command === 'connect') throw startInTerminal();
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
      if (failure || child.exitCode !== null || child.signalCode) throw Error('服务启动失败，请检查 ' + log);
      await delay(200);
    }
    if (!await running()) throw Error('服务尚未就绪，请检查 ' + log);
  }
  const response = await fetch(base + '/_local/config', { signal: AbortSignal.timeout(10000), redirect: 'error' });
  const config = response.ok && await response.json();
  if (!config || config.markdownRevisions !== true || config.readinessCheck !== true) {
    throw Error('正在运行的服务版本较旧。请先保存笔记，再用 vault-ui stop 关闭服务后重新打开。');
  }
  const readyUrl = new URL('/_local/ready', base);
  if (file) readyUrl.searchParams.set('file', file);
  const ready = await fetch(readyUrl, {
    headers: { authorization: sign('ready') }, signal: AbortSignal.timeout(10000), redirect: 'error',
  });
  if (!ready.ok) {
    throw Error('本机服务暂时无法读取 Obsidian 运行时或笔记。若从 WorkBuddy 启动，请在系统终端停止该库的服务后重新打开。');
  }
  return { url: url.href, vault, file, reused };
}
main().then(result => { if (result) console.log(JSON.stringify(result)); }).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
