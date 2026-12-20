import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { nativeBinaryPathFor } from '../../src/nativeRuntime';
import { nfs4Lists } from '../../src/posixAccessEntries';
import { runtimeWriteLock } from '../../src/runtimeWriteLock';

// A folder on a Linux NFSv4 mount: SQLITE_EXPLORER_TEST_NFS4_DIR. Without one the test is skipped.
const folder = process.env.SQLITE_EXPLORER_TEST_NFS4_DIR;
const binary = nativeBinaryPathFor(path.resolve(__dirname, '..', '..'), 'save');
const skip = (!folder && 'SQLITE_EXPLORER_TEST_NFS4_DIR is not set')
  || (process.platform !== 'linux' && 'Linux')
  || ((binary === null || !fs.existsSync(binary)) && 'no runtime is bundled for this platform');

// The NFSv4 list the client shows, where nfs4_getfacl is there.
const shown = (file: string): string | undefined => {
  try {
    return execFileSync('nfs4_getfacl', [file], { encoding: 'utf8' }).split('\n').filter((line) => !line.startsWith('#')).join('\n');
  } catch {
    return undefined;
  }
};

describe('the NFSv4 access list of a file on a Linux NFSv4 mount', { skip }, () => {
  it('is given to a new file through the bundled runtime and read back', () => {
    const directory = fs.mkdtempSync(path.join(folder!, 'sqlite-explorer-nfs4-'));
    const before = runtimeWriteLock.binary;
    runtimeWriteLock.binary = binary;
    try {
      const target = path.join(directory, 'old.db');
      const fresh = path.join(directory, 'fresh.db');
      fs.writeFileSync(target, 'old');
      fs.chmodSync(target, 0o640);
      fs.writeFileSync(fresh, 'new');
      fs.chmodSync(fresh, 0o600);
      const listed = shown(target);
      if (listed !== undefined) assert.notStrictEqual(shown(fresh), listed);
      const old = fs.statSync(target, { bigint: true });
      const fd = fs.openSync(fresh, 'r+');
      try {
        assert.strictEqual(nfs4Lists.copied(fs, { path: target, dev: old.dev, ino: old.ino }, { fd, path: fresh }), 'copied');
      } finally {
        fs.closeSync(fd);
      }
      if (listed !== undefined) assert.strictEqual(shown(fresh), listed);
    } finally {
      runtimeWriteLock.binary = before;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
