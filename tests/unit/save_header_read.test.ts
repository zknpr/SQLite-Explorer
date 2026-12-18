import './vscode_mock_setup';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { writePagedWritableOverlayToFile } from '../../src/pagedWritableSave';
import { writeDatabaseSnapshotAtomically } from '../../src/atomicDatabaseWrite';
import { writeDatabase } from './helpers/rollback-journal';
import { freshImage, tablesOf, withScratch } from './helpers/save-lock';

/**
 * A save reads the first bytes of an existing target through an open that
 * does not wait. Linux refuses such an open (EAGAIN) while another program
 * holds a lease on the file; the open is then tried again.
 */

/** `fs`, whose no-wait opens of `file` fail with `code` the first `times` times. */
function refusing(file: string, code: string, times: number): { files: typeof fs; opens(): number } {
    let opens = 0;
    const open = (async (name: fs.PathLike, flags?: number | string, mode?: fs.Mode) => {
        if (String(name) === file && typeof flags === 'number' && (flags & (fs.constants.O_NONBLOCK ?? 0)) !== 0 && ++opens <= times) {
            throw Object.assign(new Error(`${code}: refused, open '${file}'`), { code });
        }
        return fs.promises.open(name, flags, mode);
    }) as typeof fs.promises.open;
    return { files: { ...fs, promises: { ...fs.promises, open } } as typeof fs, opens: () => opens };
}

function pagedSave(files: typeof fs, base: string, target: string, signal?: AbortSignal) {
    const stats = fs.statSync(base, { bigint: true });
    return writePagedWritableOverlayToFile(files, base, target, {
        chunkSize: 4096,
        logicalSize: Number(stats.size),
        baseLimit: Number(stats.size),
        dirtyBytes: 0,
        runs: [],
        baseIdentity: { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs, mode: stats.mode }
    }, undefined, undefined, signal);
}

const save = (files: typeof fs, target: string, image: Buffer, signal?: AbortSignal) =>
    writeDatabaseSnapshotAtomically(files, undefined, target, async (candidate) => { await fs.promises.writeFile(candidate, image); }, signal);

// Windows has no open that does not wait (O_NONBLOCK), so no such refusal to try again.
describe('a save\'s read of its target\'s first bytes', { skip: fs.constants.O_NONBLOCK === undefined && 'no open that does not wait here' }, () => {
    it('is tried again while the open is refused for waiting', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const refused = refusing(target, 'EAGAIN', 3);
            await save(refused.files, target, freshImage(directory));
            assert.equal(tablesOf(target), 'fresh');
            assert.equal(refused.opens() > 3, true);
        });
    });

    it('is tried again as a paged save\'s', async () => {
        await withScratch(async (directory) => {
            const base = path.join(directory, 'base.db');
            const target = path.join(directory, 'b.db');
            writeDatabase(base);
            writeDatabase(target);
            fs.writeFileSync(target, freshImage(directory));
            const refused = refusing(target, 'EAGAIN', 3);
            await pagedSave(refused.files, base, target);
            assert.deepEqual(fs.readFileSync(target), fs.readFileSync(base));
            assert.equal(refused.opens() > 3, true);
        });
    });

    // Refused throughout, the open is tried for 50 s and then fails with its
    // own message; a cancelled save stops before its next try.
    for (const kind of ['atomic', 'paged'] as const) {
        it(`stops being tried again once the save is cancelled (${kind} save)`, async () => {
            await withScratch(async (directory) => {
                const base = path.join(directory, 'base.db');
                const target = path.join(directory, 'a.db');
                writeDatabase(base);
                writeDatabase(target);
                const before = fs.readFileSync(target);
                const refused = refusing(target, 'EAGAIN', Infinity);
                const cancel = new AbortController();
                // Cancelled once the open has been refused and tried again, however long the save took to reach it:
                // a fixed 50 ms also counted freshImage's synchronous writes below.
                let atCancel = -1;
                const cancelled = setInterval(() => {
                    if (atCancel < 0 && refused.opens() > 1) {
                        atCancel = refused.opens();
                        cancel.abort();
                    }
                }, 5);
                try {
                    const failure = await (kind === 'atomic'
                        ? save(refused.files, target, freshImage(directory), cancel.signal)
                        : pagedSave(refused.files, base, target, cancel.signal)).then(() => undefined, (error: unknown) => error as Error);
                    assert.equal(failure?.name, 'AbortError', String(failure));
                } finally {
                    clearInterval(cancelled);
                }
                assert.ok(atCancel > 1);
                // At most the open under way when it was cancelled.
                assert.ok(refused.opens() <= atCancel + 1, `${refused.opens()} opens, ${atCancel} at the cancel`);
                assert.deepEqual(fs.readFileSync(target), before);
            });
        });
    }

    it('fails at once when the open is refused for another reason', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const before = fs.readFileSync(target);
            const refused = refusing(target, 'EACCES', 1);
            await assert.rejects(save(refused.files, target, freshImage(directory)), /EACCES/);
            assert.equal(refused.opens(), 1);
            assert.deepEqual(fs.readFileSync(target), before);
        });
    });
});
