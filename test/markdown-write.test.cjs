const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { revision, writeMarkdown } = require('../src/server/markdown-write.cjs');

test('a stale editor save preserves the disk version and saves a private recovery copy', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-ui-write-'));
  const note = path.join(root, 'note.md');
  const conflicts = path.join(root, 'conflicts');
  const baseline = Buffer.from('Initial content');
  const diskEdit = Buffer.from('Native edit');
  const browserEdit = Buffer.from('Browser edit');

  try {
    const initial = writeMarkdown(note, baseline, undefined, conflicts);
    assert.equal(initial, revision(baseline));
    fs.writeFileSync(note, diskEdit);

    assert.throws(() => writeMarkdown(note, browserEdit, initial, conflicts), { code: 'ESTALE' });
    assert.deepEqual(fs.readFileSync(note), diskEdit);
    const [copy] = fs.readdirSync(conflicts);
    const recovery = path.join(conflicts, copy, 'note.md');
    assert.deepEqual(fs.readFileSync(recovery), browserEdit);
    assert.equal(fs.statSync(recovery).mode & 0o077, 0);

    const current = writeMarkdown(note, browserEdit, revision(diskEdit), conflicts);
    assert.equal(current, revision(browserEdit));
    assert.deepEqual(fs.readFileSync(note), browserEdit);
    assert.equal(fs.readdirSync(conflicts).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
