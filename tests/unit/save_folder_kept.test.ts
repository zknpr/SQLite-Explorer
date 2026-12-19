import './vscode_mock_setup';
import assert from 'node:assert';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, mock } from 'node:test';
import { Worker } from 'node:worker_threads';

import { writeDatabaseSnapshotAtomically } from '../../src/atomicDatabaseWrite';
import type { PagedWritableOverlaySnapshot } from '../../src/core/paged-writable-overlay';
import { connectWorkerPort, type WorkerPort } from '../../src/core/rpc';
import { assertFolderKept, givesFolderGroup, givesModesAsMade, holdsJudgedFolder, keepsNoPermissions, onSystemKindOfVolume, othersMayChange } from '../../src/folderAccess';
import { writePagedWritableOverlayToFile } from '../../src/pagedWritableSave';
import { accessEntryTools, volumeKinds } from '../../src/posixAccessEntries';
import { freshImage, withScratch } from './helpers/save-lock';

// Not about access-control entries: no program is started for them.
accessEntryTools.use = null;

const WINDOWS = process.platform === 'win32';
const REFUSED = /The folder of 'items\.db' was replaced since it was opened, by one other accounts can change\. Nothing more is read from it or written to it: use Save As to keep the database elsewhere\.$/;

const identity = (at: string) => {
    const stats = fs.statSync(at, { bigint: true });
    return `${stats.dev}:${stats.ino}`;
};

/** A folder made with `mode`, whatever the umask. */
function folderWith(at: string, mode: number): string {
    fs.mkdirSync(at);
    fs.chmodSync(at, mode);
    return at;
}

/**
 * `fs` as it is, except what it says about `at`: `stat` and `lstat` change
 * what statSync and lstatSync report, and `volume` the kind of volume.
 * Stands in for what one account cannot make: another account's folder or
 * link, or a volume of another kind.
 */
function asIf(at: string, change: { stat?: object; lstat?: object; volume?: number }): typeof fs {
    const answer = (name: 'statSync' | 'lstatSync', changed?: object) => (target: fs.PathLike, options?: object) => {
        const stats = (fs[name] as (target: fs.PathLike, options?: object) => fs.BigIntStats)(target, options);
        return changed && path.resolve(String(target)) === at ? Object.assign(Object.create(stats), changed) : stats;
    };
    return {
        ...fs,
        statSync: answer('statSync', change.stat),
        lstatSync: answer('lstatSync', change.lstat),
        statfsSync: (target: fs.PathLike, options?: object) => {
            const stats = fs.statfsSync(target, options as { bigint?: false });
            return change.volume !== undefined && path.resolve(String(target)) === at ? { ...stats, type: change.volume } : stats;
        }
    } as typeof fs;
}

/** A device number as /proc/self/mountinfo writes it: as glibc's gnu_dev_major and gnu_dev_minor take it apart. */
const deviceOf = (dev: bigint) => `${((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn)}:${(dev & 0xffn) | ((dev >> 12n) & ~0xffn)}`;

/** `fs` as it is, except that /proc/self/mountinfo reads as `lines`. */
function withMountInfo(lines: string): typeof fs {
    return {
        ...fs,
        readFileSync: ((file: fs.PathOrFileDescriptor, encoding?: BufferEncoding) => file === '/proc/self/mountinfo'
            ? lines
            : fs.readFileSync(file, encoding as BufferEncoding)) as typeof fs.readFileSync
    } as typeof fs;
}

describe('a folder at the path of the one a database was opened from', { skip: WINDOWS }, () => {
    const me = BigInt(process.geteuid!());

    it('is written to when only this account can change it, and anything is when it is the same folder', async () => {
        await withScratch(async (directory) => {
            const own = folderWith(path.join(directory, 'own'), 0o755);
            assert.strictEqual(othersMayChange(fs, own), false);
            assert.strictEqual(assertFolderKept(fs, own, 'another', 'items.db'), identity(own));
            const open = folderWith(path.join(directory, 'open'), 0o777);
            assert.strictEqual(assertFolderKept(fs, open, identity(open), 'items.db'), identity(open));
        });
    });

    it('is refused when other accounts may add to it, sticky or not', async () => {
        await withScratch(async (directory) => {
            for (const mode of [0o777, 0o703, 0o1777, 0o1775]) {
                const folder = folderWith(path.join(directory, mode.toString(8)), mode);
                assert.strictEqual(othersMayChange(fs, folder), true, mode.toString(8));
                assert.throws(() => assertFolderKept(fs, folder, 'another', 'items.db'), REFUSED);
            }
        });
    });

    it('is refused when its path is a link to a folder other accounts may add to', async () => {
        await withScratch(async (directory) => {
            const shared = folderWith(path.join(directory, 'shared'), 0o1777);
            const link = path.join(directory, 'db');
            fs.symlinkSync(shared, link);
            assert.throws(() => assertFolderKept(fs, link, 'another', 'items.db'), REFUSED);
            // Control: a link to a folder of this account's own.
            fs.chmodSync(shared, 0o755);
            assert.strictEqual(assertFolderKept(fs, link, 'another', 'items.db'), identity(shared));
        });
    });

    it('is refused when it is reached through a link and other accounts may rename in a folder above where it really is', async () => {
        await withScratch(async (directory) => {
            const above = folderWith(path.join(directory, 'above'), 0o777);
            const own = folderWith(path.join(above, 'own'), 0o755);
            const link = path.join(directory, 'db');
            fs.symlinkSync(own, link);
            assert.strictEqual(othersMayChange(fs, link), true);
            assert.throws(() => assertFolderKept(fs, link, 'another', 'items.db'), REFUSED);
            // Control: the same folder under a folder of this account's own.
            fs.chmodSync(above, 0o755);
            assert.strictEqual(assertFolderKept(fs, link, 'another', 'items.db'), identity(own));
        });
    });

    it('is refused when it is this account\'s own but other accounts may rename in a folder above it', async () => {
        await withScratch(async (directory) => {
            const above = folderWith(path.join(directory, 'above'), 0o777);
            const own = folderWith(path.join(above, 'own'), 0o755);
            assert.throws(() => assertFolderKept(fs, own, 'another', 'items.db'), REFUSED);
            // Modelled: a folder above it that another account owns.
            fs.chmodSync(above, 0o755);
            assert.strictEqual(othersMayChange(asIf(above, { stat: { uid: me + 1n } }), own), true);
            // Controls: a sticky folder above it, where others cannot rename what is this account's, and one of its own.
            fs.chmodSync(above, 0o1777);
            assert.strictEqual(assertFolderKept(fs, own, 'another', 'items.db'), identity(own));
            fs.chmodSync(above, 0o755);
            assert.strictEqual(assertFolderKept(fs, own, 'another', 'items.db'), identity(own));
        });
    });

    // Modelled: one account cannot make a folder or a link another account owns.
    it('is refused when it is another account\'s, and when a link on the way to it is', async () => {
        await withScratch(async (directory) => {
            const own = folderWith(path.join(directory, 'own'), 0o755);
            assert.strictEqual(othersMayChange(asIf(own, { stat: { uid: me + 1n } }), own), true);
            assert.strictEqual(othersMayChange(asIf(own, { stat: { uid: me } }), own), false);
            const link = path.join(directory, 'db');
            fs.symlinkSync(own, link);
            assert.strictEqual(othersMayChange(asIf(link, { lstat: { uid: me + 1n } }), link), true);
            assert.strictEqual(othersMayChange(asIf(link, { lstat: { uid: 0n } }), link), false);
            assert.strictEqual(othersMayChange(asIf(own, {}), own), false);
        });
    });

    // Modelled: what the system says of a folder's volume (macOS), and its mount table (Linux).
    it('is written to on the volume it was opened on when that volume keeps no permissions, whatever its mode says', async () => {
        await withScratch(async (directory) => {
            const open = folderWith(path.join(directory, 'open'), 0o777);
            const judged = fs.statSync(open, { bigint: true });
            const sameVolume = `${judged.dev}:0`;
            const kinds = volumeKinds.of;
            try {
                for (const kind of ['exfat', 'msdos']) {
                    // Asked through a descriptor of the folder itself.
                    volumeKinds.of = (fd) => {
                        const at = fs.fstatSync(fd, { bigint: true });
                        assert.deepEqual([at.dev, at.ino], [judged.dev, judged.ino]);
                        return { kind, local: true };
                    };
                    assert.strictEqual(keepsNoPermissions(fs, open, judged, 'darwin'), true, kind);
                    assert.strictEqual(othersMayChange(fs, open, 'darwin', undefined, sameVolume), false, kind);
                }
                if (process.platform === 'darwin') assert.strictEqual(assertFolderKept(fs, open, sameVolume, 'items.db'), identity(open));
                // Controls: a folder now on another volume than the one it was
                // opened on, a descriptor of another folder than the one judged,
                // a volume that keeps them, and no answer.
                assert.strictEqual(othersMayChange(fs, open, 'darwin', undefined, `${judged.dev + 1n}:0`), true);
                if (process.platform === 'darwin') assert.throws(() => assertFolderKept(fs, open, `${judged.dev + 1n}:0`, 'items.db'), REFUSED);
                volumeKinds.of = () => ({ kind: 'exfat', local: true });
                assert.strictEqual(keepsNoPermissions(fs, open, { dev: judged.dev, ino: judged.ino + 1n }, 'darwin'), false);
                volumeKinds.of = () => ({ kind: 'apfs', local: true });
                assert.strictEqual(keepsNoPermissions(fs, open, judged, 'darwin'), false);
                if (process.platform === 'darwin') assert.throws(() => assertFolderKept(fs, open, sameVolume, 'items.db'), REFUSED);
                volumeKinds.of = () => undefined;
                assert.strictEqual(keepsNoPermissions(fs, open, judged, 'darwin'), false);
            } finally {
                volumeKinds.of = kinds;
            }
            const device = deviceOf(judged.dev);
            // The root's volume: a device that is not the folder's, whichever that is.
            const root = `${BigInt(device.split(':')[0]) + 1n}:0`;
            const onLinux = (lines: string) => keepsNoPermissions(withMountInfo(lines), open, judged, 'linux');
            const usb = (type: string, options: string) => `22 1 ${root} / / rw - ext4 /dev/sda1 rw\n36 25 ${device} / /media/usb rw,nosuid - ${type} /dev/sdb1 ${options}\n`;
            assert.strictEqual(onLinux(usb('vfat', 'rw,uid=1000,fmask=0000,dmask=0000')), true);
            assert.strictEqual(onLinux(usb('exfat', 'rw,uid=1000')), true);
            assert.strictEqual(onLinux(usb('fuseblk', 'rw,user_id=0,group_id=0,allow_other,blksize=4096')), true);
            // The same volume at two places.
            assert.strictEqual(onLinux(`${usb('vfat', 'rw')}37 25 ${device} /photos /mnt/photos rw - vfat /dev/sdb1 rw\n`), true);
            if (process.platform === 'linux') assert.strictEqual(assertFolderKept(withMountInfo(usb('vfat', 'rw')), open, sameVolume, 'items.db'), identity(open));
            // Controls: a FUSE mount whose modes the kernel checks, a volume
            // that keeps them, no line for the device, and a line of another shape.
            assert.strictEqual(onLinux(usb('fuseblk', 'rw,user_id=0,group_id=0,default_permissions,allow_other')), false);
            assert.strictEqual(onLinux(usb('ext4', 'rw')), false);
            assert.strictEqual(onLinux(`22 1 ${root} / / rw - ext4 /dev/sda1 rw\n`), false);
            assert.strictEqual(onLinux(`${usb('vfat', 'rw')}38 25 / /mnt rw - tmpfs none rw\n`), false);
        });
    });

    // Modelled: who mounted the folder's volume and whether it ignores owners (macOS).
    it('takes a folder on a volume that ignores owners as one others may change where another account mounted it (macOS)', { skip: process.platform !== 'darwin' }, async () => {
        await withScratch(async (directory) => {
            const open = folderWith(path.join(directory, 'open'), 0o755);
            const judged = fs.statSync(open, { bigint: true });
            const sameVolume = `${judged.dev}:0`;
            const me = Number(process.geteuid!());
            const mounted = volumeKinds.mounted;
            const kinds = volumeKinds.of;
            let asked = 0;
            const answer = (given: ReturnType<typeof volumeKinds.mounted>) => {
                volumeKinds.mounted = (fd) => {
                    asked++;
                    // Asked through a descriptor of the folder itself.
                    const at = fs.fstatSync(fd, { bigint: true });
                    assert.deepEqual([at.dev, at.ino], [judged.dev, judged.ino]);
                    return given;
                };
            };
            try {
                answer({ by: me + 1, ownersIgnored: true });
                assert.strictEqual(othersMayChange(fs, open, 'darwin'), true);
                assert.throws(() => assertFolderKept(fs, open, sameVolume, 'items.db'), REFUSED);
                // Controls: this account's own mount, root's, a volume that
                // keeps owners, and no answer.
                for (const given of [{ by: me, ownersIgnored: true }, { by: 0, ownersIgnored: true }, { by: me + 1, ownersIgnored: false }, undefined]) {
                    answer(given);
                    assert.strictEqual(othersMayChange(fs, open, 'darwin'), false, JSON.stringify(given));
                    assert.strictEqual(assertFolderKept(fs, open, sameVolume, 'items.db'), identity(open));
                }
                // A volume that keeps no permissions is written to on the volume
                // it was opened on, unless another account mounted the volume
                // there: its device number can be one the recorded volume had.
                const wide = folderWith(path.join(directory, 'wide'), 0o777);
                const wideJudged = fs.statSync(wide, { bigint: true });
                volumeKinds.of = () => ({ kind: 'exfat', local: true });
                volumeKinds.mounted = () => ({ by: me, ownersIgnored: true });
                assert.strictEqual(othersMayChange(fs, wide, 'darwin', undefined, `${wideJudged.dev}:0`), false);
                volumeKinds.mounted = () => ({ by: me + 1, ownersIgnored: true });
                assert.strictEqual(othersMayChange(fs, wide, 'darwin', undefined, `${wideJudged.dev}:0`), true);
                // Not asked where the answer is yes already.
                volumeKinds.of = () => ({ kind: 'apfs', local: true });
                asked = 0;
                answer({ by: me, ownersIgnored: true });
                assert.strictEqual(othersMayChange(fs, wide, 'darwin', undefined, `${wideJudged.dev}:0`), true);
                assert.strictEqual(asked, 0);
            } finally {
                volumeKinds.mounted = mounted;
                volumeKinds.of = kinds;
            }
        });
    });

    // Read from the system: a folder on the volume the system started from.
    it('reads who mounted the volume of a folder through its descriptor (macOS)', { skip: process.platform !== 'darwin' }, async () => {
        const fd = fs.openSync(fs.realpathSync(require('node:os').tmpdir()), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
        try {
            assert.deepEqual(volumeKinds.mounted(fd), { by: 0, ownersIgnored: false });
        } finally {
            fs.closeSync(fd);
        }
    });

    // Modelled: the mount table as `mount` prints a volume mounted at a name
    // of unusual characters (macOS), and the kernel's mount table (Linux).
    it('takes the kind of its volume from the system, not from the names of mount points', async () => {
        await withScratch(async (directory) => {
            const open = folderWith(path.join(directory, 'open'), 0o777);
            const at = fs.realpathSync(open);
            const { dev } = fs.statSync(open, { bigint: true });
            const sameVolume = `${dev}:0`;
            // One mount, at a point whose name holds unusual characters.
            const table = `/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)\n`
                + `/dev/disk9s1 on /Users/other/x (exfat, local)\n/dev/disk9s1 on ${at} (exfat, local, nodev, nosuid, noowners, mounted by other)\n`;
            const spawnSync = childProcess.spawnSync;
            const mounts = mock.method(childProcess, 'spawnSync', ((program: string, ...rest: unknown[]) => program === '/sbin/mount'
                ? { stdout: table, status: 0 }
                : (spawnSync as (...args: unknown[]) => unknown)(program, ...rest)) as typeof spawnSync);
            const kinds = volumeKinds.of;
            volumeKinds.of = () => ({ kind: 'apfs', local: true });
            try {
                assert.strictEqual(othersMayChange(fs, open, 'darwin', undefined, sameVolume), true);
                if (process.platform === 'darwin') assert.throws(() => assertFolderKept(fs, open, sameVolume, 'items.db'), REFUSED);
                assert.ok(!mounts.mock.calls.some(call => call.arguments[0] === '/sbin/mount'));
            } finally {
                volumeKinds.of = kinds;
                mounts.mock.restore();
            }
            // Linux writes a space, newline or backslash in a mount point as an
            // escape, as measured: one field of one line, which names another device.
            const device = deviceOf(dev);
            const escaped = `22 1 ${device} / / rw - ext4 /dev/sda1 rw\n`
                + `225 320 0:64 / /home/other/x\\040(exfat)\\012\\0409999\\0401\\040${device}\\040/\\040/x\\040rw\\040-\\040vfat\\040/dev/sdz\\040rw rw,relatime - tmpfs none rw,size=1024k\n`;
            assert.strictEqual(othersMayChange(withMountInfo(escaped), open, 'linux', undefined, sameVolume), true);
            // A table read some other way, with a second line for the folder's
            // device that says otherwise: the line that says it keeps them counts.
            const twoSays = `22 1 ${device} / / rw - ext4 /dev/sda1 rw\n9999 1 ${device} / /x rw - vfat /dev/sdz rw\n`;
            assert.strictEqual(othersMayChange(withMountInfo(twoSays), open, 'linux', undefined, sameVolume), true);
        });
    });

    // Modelled: a volume whose lists of entries are not read here.
    it('is judged by its owner and mode on a volume whose access entries are not read here, which is said once', async () => {
        await withScratch(async (directory) => {
            const lines: string[] = [];
            const note = (line: string) => { lines.push(line); };
            const own = folderWith(path.join(directory, 'own'), 0o755);
            const there = asIf(own, { volume: 0x6969 });
            assert.strictEqual(othersMayChange(there, own, process.platform, note), false);
            assert.strictEqual(assertFolderKept(there, own, 'another', 'items.db', note), identity(own));
            assert.deepEqual(lines, [`The access entries of ${own} are not read on its volume; its owner and mode decide.`]);
            // Refused where its owner or mode shows another account may change it.
            for (const stat of [{ mode: 0o40775n }, { mode: 0o40757n }, { mode: 0o41777n }, { uid: me + 1n }, { uid: 0n }]) {
                assert.throws(() => assertFolderKept(asIf(own, { volume: 0x6969, stat }), own, 'another', 'items.db'), REFUSED, String(Object.values(stat)[0]));
            }
            // And where another account may rename in a folder above it.
            const above = folderWith(path.join(directory, 'above'), 0o777);
            const inner = folderWith(path.join(above, 'inner'), 0o755);
            assert.throws(() => assertFolderKept(asIf(inner, { volume: 0x6969 }), inner, 'another', 'items.db'), REFUSED);
        });
    });
});

/** `from` at `at`, and what was there at `away`. */
function put(at: string, away: string, from: string): void {
    fs.renameSync(at, away);
    fs.renameSync(from, at);
}

/** A paged save's overlay: four bytes over the start of `base`. */
function overlayOf(base: string): PagedWritableOverlaySnapshot {
    const stats = fs.statSync(base, { bigint: true });
    const data = new Uint8Array([9, 8, 7, 6]).buffer;
    return {
        chunkSize: 4, logicalSize: Number(stats.size), baseLimit: Number(stats.size), dirtyBytes: 4,
        baseIdentity: { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs, mode: stats.mode },
        runs: [{ startChunkIndex: 0, data }]
    };
}

/**
 * `fs` with which the folder at `at` changes at each step of a save: `standIn`
 * while it resolves its target, `opened` when the folder check reads it,
 * and `standIn` again after.
 */
function changingAtEachStep(at: string, opened: string, standIn: string): typeof fs {
    let step = 0;
    const lstat = fs.promises.lstat;
    return {
        ...fs,
        promises: {
            ...fs.promises,
            lstat: (async (target: fs.PathLike, options?: object) => {
                const stats = await (lstat as (target: fs.PathLike, options?: object) => Promise<fs.BigIntStats>)(target, options);
                if (step === 0 && path.resolve(String(target)) === at) { step = 1; put(at, standIn, opened); }
                return stats;
            }) as typeof fs.promises.lstat
        },
        statSync: ((target: fs.PathLike, options?: object) => {
            const stats = (fs.statSync as (target: fs.PathLike, options?: object) => fs.BigIntStats)(target, options);
            if (step === 1 && path.resolve(String(target)) === at) { step = 2; put(at, opened, standIn); }
            return stats;
        }) as typeof fs.statSync
    } as typeof fs;
}

describe('a save of the opened file holds to the folder the folder check judged', { skip: WINDOWS }, () => {
    const saves: [string, (files: typeof fs, directory: string, file: string, recorded: string) => Promise<unknown>][] = [
        ['a WebAssembly save', (files, directory, file, recorded) => writeDatabaseSnapshotAtomically(
            files, file, file, async (candidate) => { await fs.promises.writeFile(candidate, freshImage(directory)); },
            undefined, undefined, undefined, undefined, false, { folder: recorded }
        )],
        ['a paged save', (files, _directory, file, recorded) => writePagedWritableOverlayToFile(
            files, file, file, overlayOf(file), undefined, undefined, undefined, undefined, { folder: recorded }
        )]
    ];
    for (const [name, save] of saves) {
        it(`${name} is refused when the folder it resolved is not the one judged`, async () => {
            await withScratch(async (directory) => {
                const at = path.join(directory, 'db');
                const file = path.join(at, 'items.db');
                folderWith(at, 0o755);
                fs.writeFileSync(file, freshImage(directory));
                const recorded = identity(at);
                const opened = path.join(directory, 'opened'), standIn = path.join(directory, 'stand-in');
                // Another folder, others may add to it, with a second name of the file.
                folderWith(standIn, 0o777);
                fs.linkSync(file, path.join(standIn, 'items.db'));
                put(at, opened, standIn);
                const before = fs.readFileSync(file);
                await assert.rejects(save(changingAtEachStep(at, opened, standIn), directory, path.join(at, 'items.db'), recorded), /target changed/);
                assert.deepEqual(fs.readFileSync(path.join(at, 'items.db')), before);
                assert.deepEqual(fs.readFileSync(path.join(opened, 'items.db')), before);
                // Control: the opened folder in place throughout, where the save puts a new file.
                put(at, standIn, opened);
                const { ino } = fs.statSync(path.join(at, 'items.db'));
                await save(fs, directory, path.join(at, 'items.db'), recorded);
                assert.notStrictEqual(fs.statSync(path.join(at, 'items.db')).ino, ino);
            });
        });
    }

    it('holds to the folder a link to the file leads to, and to a folder reached through a link', async () => {
        await withScratch(async (directory) => {
            const own = folderWith(path.join(directory, 'own'), 0o755);
            const elsewhere = folderWith(path.join(directory, 'elsewhere'), 0o755);
            fs.writeFileSync(path.join(elsewhere, 'real.db'), 'x');
            fs.symlinkSync(path.join(elsewhere, 'real.db'), path.join(own, 'items.db'));
            const held = fs.lstatSync(elsewhere, { bigint: true });
            assert.strictEqual(holdsJudgedFolder(fs, path.join(own, 'items.db'), identity(own), held), true);
            // A folder reached through a link: judged as the folder it is.
            const through = path.join(directory, 'through');
            fs.symlinkSync(elsewhere, through);
            assert.strictEqual(holdsJudgedFolder(fs, path.join(through, 'real.db'), identity(through), held), true);
            // Controls: a file of its own in the folder judged, and a link that leads elsewhere now.
            fs.writeFileSync(path.join(own, 'plain.db'), 'x');
            assert.strictEqual(holdsJudgedFolder(fs, path.join(own, 'plain.db'), identity(own), held), false);
            fs.rmSync(path.join(own, 'items.db'));
            fs.symlinkSync(path.join(own, 'plain.db'), path.join(own, 'items.db'));
            assert.strictEqual(holdsJudgedFolder(fs, path.join(own, 'items.db'), identity(own), held), false);
        });
    });
});

/** The value of row 1, read by another connection. */
function nameIn(file: string): string {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
        return (db.prepare('SELECT name FROM items WHERE id = 1').get() as { name: string }).name;
    } finally {
        db.close();
    }
}

describe('a save made in the database worker', { skip: WINDOWS }, () => {
    const workerPath = path.resolve('out/worker.cjs');
    const wasmPath = path.resolve('assets/sqlite3.wasm');

    for (const [mode, refused] of [[0o777, true], [0o755, false]] as const) {
        it(`${refused ? 'refuses the folder at the path of the opened one when other accounts may add to it' : 'replaces the file as before in a folder only this account can change at the path of the opened one'}`, async (t) => {
            if (!fs.existsSync(workerPath) || !fs.existsSync(wasmPath)) return t.skip('worker build artifacts are missing; run node scripts/build.mjs');
            await withScratch(async (directory) => {
                const folder = folderWith(path.join(directory, 'db'), 0o755);
                const file = path.join(folder, 'items.db');
                const seed = new DatabaseSync(file);
                seed.exec("PRAGMA journal_mode = DELETE; CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'value')");
                seed.close();
                const worker = new Worker(workerPath);
                const proxy = connectWorkerPort<{
                    initializeDatabase(name: string, config: object): Promise<unknown>;
                    runQuery(sql: string): Promise<unknown>;
                    writeToFile(file: string, signal?: AbortSignal, runtime?: object, expected?: { folder: string }): Promise<unknown>;
                }>(worker as unknown as WorkerPort, ['initializeDatabase', 'runQuery', 'writeToFile'], undefined, 10000);
                try {
                    await proxy.initializeDatabase('items.db', {
                        content: null, filePath: file, maxSize: 0, wasmBinary: new Uint8Array(fs.readFileSync(wasmPath)),
                        readOnlyMode: false, queryTimeout: 5000
                    });
                    const recorded = identity(folder);
                    await proxy.runQuery("UPDATE items SET name = 'saved' WHERE id = 1");
                    const moved = path.join(directory, 'moved');
                    fs.renameSync(folder, moved);
                    folderWith(folder, mode);
                    fs.linkSync(path.join(moved, 'items.db'), file);
                    if (refused) {
                        await assert.rejects(proxy.writeToFile(file, undefined, undefined, { folder: recorded }), REFUSED);
                        assert.strictEqual(identity(file), identity(path.join(moved, 'items.db')));
                        assert.strictEqual(nameIn(file), 'value');
                    } else {
                        await proxy.writeToFile(file, undefined, undefined, { folder: recorded });
                        assert.strictEqual(nameIn(file), 'saved');
                        assert.strictEqual(nameIn(path.join(moved, 'items.db')), 'value');
                    }
                } finally {
                    await worker.terminate();
                }
            });
        });
    }
});

describe('what a volume gives a new directory, asked of the folder a save goes by', { skip: process.platform === 'win32' && 'POSIX' }, () => {
    const kindOf = process.platform === 'darwin' ? onSystemKindOfVolume : givesModesAsMade;

    it('answers as before for the folder its path leads to', async () => {
        await withScratch(async (directory) => {
            const { dev } = fs.statSync(directory, { bigint: true });
            assert.strictEqual(kindOf(fs, directory, dev), kindOf(fs, directory));
            if (process.platform === 'darwin') assert.strictEqual(givesFolderGroup(fs, directory, dev), onSystemKindOfVolume(fs, directory));
        });
    });

    for (const when of ['before', 'after'] as const) {
        it(`says the target changed where the folder's path and the volume read disagree on the device (${when})`, async () => {
            await withScratch(async (directory) => {
                const { dev } = fs.statSync(directory, { bigint: true });
                // The path, looked up again, leads to a folder on another device at that moment.
                let reads = 0;
                const elsewhere = new Proxy(fs, {
                    get(real, key) {
                        if (key === 'statfsSync') return (...args: unknown[]) => { reads++; return (real.statfsSync as (...given: unknown[]) => unknown)(...args); };
                        if (key === 'statSync') return (name: fs.PathLike, options?: fs.StatSyncOptions) => {
                            const found = real.statSync(name, options as never) as unknown as fs.BigIntStats;
                            const moved = String(name) === directory && (when === 'before' ? reads === 0 : reads > 0);
                            return moved ? Object.assign(Object.create(Object.getPrototypeOf(found)), found, { dev: found.dev + 1n }) : found;
                        };
                        const value = Reflect.get(real, key);
                        return typeof value === 'function' ? value.bind(real) : value;
                    }
                });
                assert.throws(() => kindOf(elsewhere, directory, dev), /target changed during the save/);
                if (process.platform === 'darwin') assert.throws(() => givesFolderGroup(elsewhere, directory, dev), /target changed during the save/);
            });
        });
    }
});
