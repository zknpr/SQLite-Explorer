import './vscode_mock_setup';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import { journalNameNotAFile, type JournalNameFs } from '../../src/core/journal-name';

/** An fs that answers lstat for one name with the given kind of file. */
function named(kind: string, extra: { rdev?: number; linkText?: string } = {}): JournalNameFs {
    const stats = {
        isSymbolicLink: () => kind === 'link',
        isFIFO: () => kind === 'fifo',
        isSocket: () => kind === 'socket',
        isCharacterDevice: () => kind === 'char',
        isBlockDevice: () => kind === 'block',
        isFile: () => kind === 'file',
        isDirectory: () => kind === 'directory',
        rdev: extra.rdev ?? 0
    };
    return {
        lstatSync: ((at: string) => {
            if (kind === 'none') throw Object.assign(new Error(`ENOENT: ${at}`), { code: 'ENOENT' });
            return stats;
        }) as unknown as typeof fs.lstatSync,
        statSync: ((at: string) => {
            if (at === '/dev/null') return { rdev: fs.statSync('/dev/null').rdev };
            throw new Error(`unexpected stat of ${at}`);
        }) as unknown as typeof fs.statSync,
        realpathSync: fs.realpathSync,
        readlinkSync: (() => extra.linkText ?? '/somewhere/else') as unknown as typeof fs.readlinkSync
    };
}

describe('what is at the name of a rollback journal', { skip: process.platform === 'win32' ? 'POSIX file kinds' : false }, () => {
    it('names a link, a pipe, a socket and a device, without opening them', () => {
        assert.equal(journalNameNotAFile(named('link'), '/d/a.db-journal'), 'a symbolic link');
        assert.equal(journalNameNotAFile(named('fifo'), '/d/a.db-journal'), 'a pipe');
        assert.equal(journalNameNotAFile(named('socket'), '/d/a.db-journal'), 'a socket');
        assert.equal(journalNameNotAFile(named('char', { rdev: fs.statSync('/dev/null').rdev + 1 }), '/d/a.db-journal'), 'a device');
        assert.equal(journalNameNotAFile(named('block'), '/d/a.db-journal'), 'a device');
    });

    it('takes a file, a directory, no file, the null device and a link whose text is /dev/null as before', () => {
        assert.equal(journalNameNotAFile(named('file'), '/d/a.db-journal'), undefined);
        assert.equal(journalNameNotAFile(named('directory'), '/d/a.db-journal'), undefined);
        assert.equal(journalNameNotAFile(named('none'), '/d/a.db-journal'), undefined);
        assert.equal(journalNameNotAFile(named('char', { rdev: fs.statSync('/dev/null').rdev }), '/d/a.db-journal'), undefined);
        assert.equal(journalNameNotAFile(named('link', { linkText: '/dev/null' }), '/d/a.db-journal'), undefined);
    });
});
