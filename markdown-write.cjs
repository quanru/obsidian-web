const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

function revision(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function writeMarkdown(file, bytes, expectedRevision, conflicts) {
  if (expectedRevision !== undefined) {
    if (typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRevision)) {
      throw new Error('Invalid file revision');
    }

    let current;
    try {
      current = fs.readFileSync(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }

    if (!current || revision(current) !== expectedRevision) {
      fs.mkdirSync(conflicts, { recursive: true, mode: 0o700 });
      const directory = fs.mkdtempSync(path.join(conflicts, 'edit-'));
      const recovery = path.join(directory, path.basename(file));
      fs.writeFileSync(recovery, bytes, { mode: 0o600, flag: 'wx' });
      throw Object.assign(Error('The note changed on disk. Your edit was saved to ' + recovery), { code: 'ESTALE' });
    }
  }

  fs.writeFileSync(file, bytes);
  return revision(bytes);
}

module.exports = { revision, writeMarkdown };
