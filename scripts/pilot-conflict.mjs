import { execFileSync } from 'node:child_process';
import { appendFile, lstat, readFile } from 'node:fs/promises';
import path from 'node:path';

const fixture = 'Pilot Conflict.md';
const sentinel = '# Obsidian Web pilot conflict fixture\n';
const diskEdit = '\nSaved on disk during the conflict drill.\n';
const browserEdit = '\nUnsaved browser draft from the conflict drill.\n';

async function run(vault) {
  if (!vault || process.argv.length !== 3) throw Error('Usage: node scripts/pilot-conflict.mjs <pilot-vault>');
  const cli = path.join(import.meta.dirname, '../vault-ui.mjs');
  const { url, vault: root } = JSON.parse(execFileSync(process.execPath, [
    cli, 'connect', '--vault', vault, '--file', fixture, '--json',
  ], { encoding: 'utf8' }));
  const note = path.join(root, fixture);
  if (!(await lstat(note)).isFile() || await readFile(note, 'utf8') !== sentinel) {
    throw Error('Use a fresh Pilot Conflict.md created by the pilot guide');
  }
  const origin = new URL(url).origin;
  const virtualFile = '/vault/' + path.basename(root) + '/' + fixture;
  async function request(operation, args, expectedRevision) {
    const response = await fetch(origin + '/_local/fs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, 'X-Vault-UI': '1' },
      body: JSON.stringify({ operation, args, expectedRevision }),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw Error('The local file API returned HTTP ' + response.status);
    return response.json();
  }

  const snapshot = await request('readFile', [virtualFile]);
  if (!snapshot.revision || Buffer.from(snapshot.value, 'base64').toString() !== sentinel) {
    throw Error('The local service did not return the expected test note revision');
  }
  await appendFile(note, diskEdit);
  const draft = Buffer.from(sentinel + browserEdit).toString('base64');
  const { error } = await request('writeFile', [virtualFile, draft], snapshot.revision);
  if (error?.code !== 'ESTALE' || await readFile(note, 'utf8') !== sentinel + diskEdit) {
    throw Error('The service did not preserve the newer disk version');
  }
  console.log(error.message);
}

run(process.argv[2]).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
