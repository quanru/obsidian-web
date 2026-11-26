import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, rename } from 'node:fs/promises';
import { promisify } from 'node:util';

const [official, destination, expectedHash] = process.argv.slice(2);
const urls = [official, 'https://ghfast.top/' + official, 'https://gh-proxy.com/' + official];
const controller = new AbortController();
const curl = promisify(execFile);

async function download(url, index) {
  const file = destination + '.' + index;
  const host = new URL(url).host;
  await curl('curl', [
    '--fail', '--location', '--silent', '--show-error', '--proto', '=https', '--proto-redir', '=https',
    '--connect-timeout', '15', '--max-time', '600', '--speed-limit', '1024', '--speed-time', '45',
    '--max-filesize', '16777216', '--output', file, url,
  ], { signal: controller.signal });
  if (createHash('sha256').update(await readFile(file)).digest('hex') !== expectedHash) {
    throw Error(host + ': SHA-256 mismatch');
  }
  return { file, host };
}

try {
  const winner = await Promise.any(urls.map(download));
  controller.abort();
  await rename(winner.file, destination);
  console.error('Verified runtime downloaded from ' + winner.host);
} catch (error) {
  console.error((error.errors ?? [error]).map(cause => cause.message).join('\n'));
  process.exitCode = 1;
}
