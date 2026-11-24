#!/usr/bin/env node
import { lstatSync, mkdirSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const source = path.dirname(fileURLToPath(import.meta.url));
const links = [
  [process.env.VAULT_UI_BIN_DIR || path.join(homedir(), '.local/bin'), 'vault-ui', 'vault-ui.mjs'],
  [process.env.VAULT_UI_WORKBUDDY_SKILL_DIR || path.join(homedir(), '.workbuddy/skills'), 'vault-ui', 'skill/vault-ui'],
];

function needsLink(destination, target) {
  const stat = lstatSync(destination, { throwIfNoEntry: false });
  if (!stat) return true;
  if (stat.isSymbolicLink() &&
      path.resolve(path.dirname(destination), readlinkSync(destination)) === target) return false;
  throw new Error('安装位置已被占用，请先核对现有文件：' + destination);
}

function install(archive) {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 16)) throw new Error('需要 Node.js 22.16 或更新版本');
  const targets = links.map(([directory, filename, relative]) => ({
    directory: path.resolve(directory),
    destination: path.resolve(directory, filename),
    target: path.join(source, relative),
  }));
  for (const { destination, target } of targets) needsLink(destination, target);

  const prep = spawnSync(path.join(source, 'prepare.sh'), archive ? [archive] : [], { stdio: 'inherit' });
  if (prep.error) throw prep.error;
  if (prep.status !== 0) throw new Error('Obsidian 运行时准备失败，安装入口尚未创建');

  const created = [];
  try {
    for (const { directory, destination, target } of targets) {
      if (!needsLink(destination, target)) continue;
      mkdirSync(directory, { recursive: true });
      symlinkSync(target, destination);
      created.push({ destination, target });
    }
  } catch (error) {
    for (const { destination, target } of created.reverse()) {
      try {
        if (readlinkSync(destination) === target) unlinkSync(destination);
      } catch {
        // The incomplete link was already removed or replaced.
      }
    }
    throw error;
  }
  for (const { destination } of targets) console.log(destination);
}

const args = process.argv.slice(2);
if (args.includes('--help') || args.length > 1 || args.some(argument => argument.startsWith('-'))) {
  console.log('用法：./install.mjs [Obsidian 1.14.4 的本机 ASAR 路径]');
  if (!args.includes('--help')) process.exitCode = 1;
} else {
  try { install(args[0]); }
  catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
