#!/usr/bin/env node
import { lstatSync, mkdirSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const source = path.dirname(fileURLToPath(import.meta.url));
const binDirectory = process.env.VAULT_UI_BIN_DIR || path.join(homedir(), '.local/bin');
const skillDirectory = process.env.VAULT_UI_WORKBUDDY_SKILL_DIR || path.join(homedir(), '.workbuddy/skills');
const links = [
  [binDirectory, 'obsidian-web', 'vault-ui.mjs'],
  [binDirectory, 'vault-ui', 'vault-ui.mjs'],
  [skillDirectory, 'obsidian-web', 'skill/obsidian-web'],
];

function needsLink(destination, target) {
  const stat = lstatSync(destination, { throwIfNoEntry: false });
  if (!stat) return true;
  if (stat.isSymbolicLink() &&
      path.resolve(path.dirname(destination), readlinkSync(destination)) === target) return false;
  throw new Error('Check the existing file at the installation path ' + destination);
}

function install(archive) {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 16)) throw new Error('Node.js 22.16 or later is required');
  const targets = links.map(([directory, filename, relative]) => ({
    directory: path.resolve(directory),
    destination: path.resolve(directory, filename),
    target: path.join(source, relative),
  }));
  for (const { destination, target } of targets) needsLink(destination, target);

  const prep = spawnSync('sh', [path.join(source, 'prepare.sh'), ...(archive ? [archive] : [])], { stdio: 'inherit' });
  if (prep.error) throw prep.error;
  if (prep.status !== 0) throw new Error('Could not prepare the Obsidian runtime. Check the error above and rerun the installer.');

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
  const legacySkill = path.resolve(skillDirectory, 'vault-ui');
  if (lstatSync(legacySkill, { throwIfNoEntry: false })?.isSymbolicLink() &&
      path.resolve(skillDirectory, readlinkSync(legacySkill)) === path.join(source, 'skill/vault-ui')) {
    unlinkSync(legacySkill);
  }
  for (const { destination } of targets) console.log(destination);
}

const args = process.argv.slice(2);
if (args.includes('--help') || args.length > 1 || args.some(argument => argument.startsWith('-'))) {
  console.log('Usage: ./install.mjs [path to an Obsidian 1.14.4 .asar or official .asar.gz]');
  if (!args.includes('--help')) process.exitCode = 1;
} else {
  try { install(args[0]); }
  catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
