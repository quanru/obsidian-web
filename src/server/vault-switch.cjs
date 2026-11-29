const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);
const cli = path.join(__dirname, '../../bin/obsidian-web.mjs');

async function launch(command, vault) {
  const { stdout } = await exec(process.execPath, [cli, command, '--vault', vault, '--json']);
  return JSON.parse(stdout).url;
}

async function confirmDirectory(vault) {
  // Confirmation belongs to the OS. Code running in the current vault cannot
  // grant itself access to a different folder by posting its path.
  let program, args;
  if (process.platform === 'darwin') {
    program = '/usr/bin/osascript';
    args = ['-e', 'on run argv', '-e',
      'POSIX path of (choose folder with prompt "Open this folder in Obsidian Web" default location (POSIX file (item 1 of argv)))',
      '-e', 'end run', vault];
  } else {
    program = 'zenity';
    args = ['--file-selection', '--directory', '--title=Open this folder in Obsidian Web', '--filename=' + vault + path.sep];
  }
  let selected;
  try { selected = (await exec(program, args)).stdout.replace(/\r?\n$/, ''); }
  catch (error) {
    if (error.code === 'ENOENT') throw Error('Open this folder from a system terminal with obsidian-web.');
    throw Error('Folder selection was cancelled or unavailable.');
  }
  if (await fs.realpath(selected) !== vault) throw Error('Select the same folder as the path you entered.');
}

let choosing = false;
async function openVault(input, current, currentOrigin) {
  if (typeof input !== 'string' || !path.isAbsolute(input) || /[\x00-\x1f]/.test(input)) {
    throw Error('Enter an absolute folder path.');
  }
  const vault = await fs.realpath(input).catch(() => { throw Error('Folder not found. Check the path.'); });
  if (vault === path.parse(vault).root || !(await fs.stat(vault)).isDirectory()) throw Error('Choose a vault folder.');
  if (vault === current) return currentOrigin + '/';
  try { return await launch('connect', vault); }
  catch (error) {
    if (!error.stderr?.startsWith('Obsidian Web is stopped for this vault.')) throw Error('Could not connect to this vault. Check its local service.');
  }
  if (choosing) throw Error('A folder selection is already open.');
  choosing = true;
  try {
    await confirmDirectory(vault);
    return await launch('open', vault).catch(() => { throw Error('Could not start the vault. Try the same path with obsidian-web in a terminal.'); });
  } finally { choosing = false; }
}
module.exports = { openVault };
