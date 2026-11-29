const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('only a complete verified archive can win the download race', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidian-mirror-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'curl'), `#!/usr/bin/env node
const fs = require('node:fs');
const host = new URL(process.argv.at(-1)).host;
const out = process.argv[process.argv.indexOf('--output') + 1];
if (host === 'ghfast.top') process.exit(22);
if (host === 'github.com') fs.writeFileSync(out, 'invalid');
else setTimeout(() => fs.writeFileSync(out, process.env.ARCHIVE), 100);
`, { mode: 0o700 });
  const digest = createHash('sha256').update('valid').digest('hex');
  for (const valid of [true, false]) {
    const file = path.join(dir, valid ? 'successful.gz' : 'failed.gz');
    const result = spawnSync(process.execPath, [path.join(__dirname, '../src/runtime/download-archive.mjs'),
      'https://github.com/example/archive', file, digest], {
      env: { ...process.env, PATH: dir + path.delimiter + process.env.PATH, ARCHIVE: valid ? 'valid' : 'invalid' },
      encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.status, valid ? 0 : 1, result.stderr);
    assert.equal(fs.existsSync(file), valid);
    if (valid) assert.equal(fs.readFileSync(file, 'utf8'), 'valid');
  }
});
