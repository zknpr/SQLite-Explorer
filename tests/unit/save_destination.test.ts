import './vscode_mock_setup';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { writeDatabaseSnapshotAtomically } from '../../src/atomicDatabaseWrite';
import type { PagedWritableOverlaySnapshot } from '../../src/core/paged-writable-overlay';
import { writePagedWritableOverlayToFile } from '../../src/pagedWritableSave';
import { accessEntryTools } from '../../src/posixAccessEntries';
import { freshImage, withScratch } from './helpers/save-lock';
import { NO_FILE_SYMLINKS } from './helpers/symlinks';

// Not about access-control entries: no program is started for them.
accessEntryTools.use = null;

const CONFIRMED_ELSEWHERE = /destination changed after it was confirmed; retry/;

/** Device and number of the folder a path is in, as a save is told it. */
const folderOf = (file: string) => {
    const stats = fs.statSync(path.dirname(file), { bigint: true });
    return `${stats.dev}:${stats.ino}`;
};

/** A paged save's overlay: four bytes over the start of `base`. */
function overlayOf(base: string): PagedWritableOverlaySnapshot {
    const stats = fs.statSync(base, { bigint: true });
    const data = new Uint8Array([9, 8, 7, 6]).buffer;
    return {
        chunkSize: 4,
        logicalSize: Number(stats.size),
        baseLimit: Number(stats.size),
        dirtyBytes: 4,
        baseIdentity: { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs, mode: stats.mode },
        runs: [{ startChunkIndex: 0, data }]
    };
}

type SaveAs = (directory: string, target: string, expected: { path: string; folder: string }) => Promise<unknown>;
const writers: [string, SaveAs][] = [
    ['a WebAssembly Save As', (directory, target, expected) => writeDatabaseSnapshotAtomically(
        fs, undefined, target, async (candidate) => { await fs.promises.writeFile(candidate, freshImage(directory)); },
        undefined, undefined, undefined, undefined, false, expected
    )],
    ['a paged Save As', (directory, target, expected) => {
        const base = path.join(directory, 'base.db');
        if (!fs.existsSync(base)) fs.writeFileSync(base, 'base bytes');
        return writePagedWritableOverlayToFile(fs, base, target, overlayOf(base), undefined, undefined, undefined, undefined, expected);
    }]
];

describe('a Save As is written only to the destination it confirmed', () => {
    for (const [name, saveAs] of writers) {
        it(`${name} refuses a destination whose folder is another one than when it was confirmed`, async () => {
            await withScratch(async (directory) => {
                const folder = path.join(directory, 'folder'), moved = path.join(directory, 'moved');
                const target = path.join(folder, 'x.db');
                fs.mkdirSync(folder);
                fs.writeFileSync(target, 'confirmed');
                const confirmed = { path: target, folder: folderOf(target) };
                // Another folder in its place, holding a file of the same name.
                fs.renameSync(folder, moved);
                fs.mkdirSync(folder);
                fs.writeFileSync(target, 'other');
                await assert.rejects(saveAs(directory, target, confirmed), CONFIRMED_ELSEWHERE);
                assert.strictEqual(fs.readFileSync(target, 'utf8'), 'other');
                assert.strictEqual(fs.readFileSync(path.join(moved, 'x.db'), 'utf8'), 'confirmed');
                // Control: confirmed for the folder now there, it is written.
                await saveAs(directory, target, { path: target, folder: folderOf(target) });
                assert.notStrictEqual(fs.readFileSync(target, 'utf8'), 'other');
            });
        });

        it(`${name} refuses a destination name that leads to another file than when it was confirmed`, { skip: NO_FILE_SYMLINKS }, async () => {
            await withScratch(async (directory) => {
                const chosen = path.join(directory, 'chosen.db'), other = path.join(directory, 'other.db');
                fs.writeFileSync(chosen, 'confirmed');
                fs.writeFileSync(other, 'other');
                const confirmed = { path: chosen, folder: folderOf(chosen) };
                fs.unlinkSync(chosen);
                fs.symlinkSync(other, chosen);
                await assert.rejects(saveAs(directory, chosen, confirmed), CONFIRMED_ELSEWHERE);
                assert.strictEqual(fs.readFileSync(other, 'utf8'), 'other');
                // Control: confirmed for the file the name leads to now, it is written there.
                await saveAs(directory, chosen, { path: other, folder: folderOf(other) });
                assert.notStrictEqual(fs.readFileSync(other, 'utf8'), 'other');
            });
        });
    }
});
