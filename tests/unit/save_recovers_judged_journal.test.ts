import './vscode_mock_setup';

import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { assertJournalRecoverable, type JournalSeen } from '../../src/pagedWritableSave';
import { binary, noRuntime, posixOnly, root } from './helpers/save-lock';

/**
 * The runtime that takes a save's lock, or copies into its file, has SQLite
 * recover from the rollback journal the save judged beside the file and from
 * no other, whatever is at the journal's name when SQLite opens it; and the
 * super-journal that journal names, missing when it was judged, stays missing
 * for SQLite. Each arm changes the names in natives/write-lock.js itself,
 * between its last look and SQLite's first read.
 */

const skip = posixOnly || noRuntime;
const library = binary ? path.join(path.dirname(binary), fs.readdirSync(path.dirname(binary)).find(name => name.startsWith('query-plan.')) ?? 'none') : '';

/** A database at `file` whose one row reads `value`, with 4096-byte pages. */
function makeDatabase(file: string, value: string): void {
    const db = new DatabaseSync(file);
    db.exec(`PRAGMA page_size = 4096; CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, '${value}')`);
    db.close();
}

/** The journal of an unfinished transaction of a database whose row reads `value`: a database SQLite recovers from it reads that. */
function journalOf(directory: string, value: string): Buffer {
    const file = path.join(directory, 'journal-of.db');
    makeDatabase(file, value);
    const db = new DatabaseSync(file);
    db.exec("PRAGMA synchronous = OFF; BEGIN; UPDATE items SET name = 'x'; CREATE TABLE pad (a)");
    const journal = fs.readFileSync(`${file}-journal`);
    db.exec('ROLLBACK');
    db.close();
    fs.rmSync(file);
    return journal;
}

/** The record SQLite ends a journal with that names `name` as its transaction's super-journal. */
function recordNaming(name: string): Buffer {
    const bytes = Buffer.from(name, 'utf8');
    const record = Buffer.alloc(bytes.length + 20);
    record.writeUInt32BE(Math.floor(0x40000000 / 4096) + 1, 0);
    bytes.copy(record, 4);
    record.writeUInt32BE(bytes.length, bytes.length + 4);
    record.writeUInt32BE(bytes.reduce((sum, byte) => (sum + byte) >>> 0, 0), bytes.length + 8);
    Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]).copy(record, bytes.length + 12);
    return record;
}

const valueIn = (file: string): string => {
    // As it stands on the disk, without the journal beside it.
    const alone = `${file}.read`;
    fs.copyFileSync(file, alone);
    const db = new DatabaseSync(alone, { readOnly: true });
    try {
        return (db.prepare('SELECT name FROM items WHERE id = 1').get() as { name: string }).name;
    } finally {
        db.close();
        fs.rmSync(alone);
    }
};

function scene(t: TestContext) {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-explorer-judged-')));
    t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'items.db');
    const source = path.join(directory, 'source.db');
    makeDatabase(file, 'own value');
    makeDatabase(source, 'copied');
    /** A file of its own in the folder, for a rename onto another name. */
    const aside = (bytes: Buffer): string => {
        const at = path.join(directory, `aside-${fs.readdirSync(directory).length}`);
        fs.writeFileSync(at, bytes);
        return at;
    };
    return { directory, file, source, journal: `${file}-journal`, aside };
}

// Where natives/write-lock.js has SQLite read the database first.
const FIRST_READ = {
    lock: "database.exec('PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE');",
    copy: "const copied = copier.prepare('SELECT sqlite_explorer_copy_from(?) AS copied')"
};

/** What the save judges beside `file`, as it gives it to the runtime. */
function judgedAt(file: string): JournalSeen {
    const seen: JournalSeen = {};
    assertJournalRecoverable(file, true, false, seen, true);
    return seen;
}

/** The last answer of natives/write-lock.js but its release, with `renames` made right before SQLite's first read. */
async function answerOf(s: ReturnType<typeof scene>, step: 'lock' | 'copy', renames: [string, string][], judge = (): JournalSeen => judgedAt(s.file)) {
    const text = fs.readFileSync(path.join(root, 'natives', 'write-lock.js'), 'utf8');
    assert.equal(text.split(FIRST_READ[step]).length, 2, 'the first read is where this test takes it to be');
    const script = path.join(s.directory, 'write-lock.js');
    fs.writeFileSync(script, text.replace(FIRST_READ[step], () => `for (const [from, to] of ${JSON.stringify(renames)}) await tjs.rename(from, to);\n    ${FIRST_READ[step]}`));
    const child = childProcess.spawn(binary!, ['run', script], { stdio: ['pipe', 'pipe', 'inherit'] });
    const ended = new Promise<void>(resolve => child.on('close', () => resolve()));
    let pending = '';
    let last: Record<string, unknown> = {};
    child.stdout.on('data', (chunk: Buffer) => {
        pending += chunk;
        for (let end; (end = pending.indexOf('\n')) !== -1;) {
            const answer = JSON.parse(pending.slice(0, end)) as Record<string, unknown>;
            pending = pending.slice(end + 1);
            if (answer.started) {
                child.stdin.write(JSON.stringify({ library, path: s.file, ...(step === 'copy' ? { copy: s.source } : {}) }) + '\n');
            } else if ('opened' in answer) {
                assert.equal(answer.judges, true);
                child.stdin.write(JSON.stringify({ judged: judge() }) + `\n${step}\n`);
            } else {
                if (!answer.released) last = answer;
                if (answer.locked) child.stdin.write('release\n');
                else child.stdin.end();
            }
        }
    });
    await ended;
    return last;
}

const refused = (answer: Record<string, unknown>): void => {
    assert.deepEqual({ besideChanged: answer.besideChanged, locked: answer.locked, copied: answer.copied }, { besideChanged: true, locked: undefined, copied: undefined }, JSON.stringify(answer));
};

for (const step of ['lock', 'copy'] as const) {
    const done = step === 'lock' ? 'locked' : 'copied';
    describe(`a save's ${step} in the runtime recovers from the journal the save judged`, { skip }, () => {
        it('and not from one put at the name where the save found none', async (t) => {
            const s = scene(t);
            const other = journalOf(s.directory, 'other value');
            refused(await answerOf(s, step, [[s.aside(other), s.journal]]));
            assert.equal(valueIn(s.file), 'own value');
            assert.deepEqual(fs.readFileSync(s.journal), other, 'left as it was');
        });

        it('and not from another file of the same size put at its name', async (t) => {
            const s = scene(t);
            const own = journalOf(s.directory, 'earlier value');
            const other = journalOf(s.directory, 'another val.1');
            assert.equal(other.length, own.length);
            fs.writeFileSync(s.journal, own);
            refused(await answerOf(s, step, [[s.aside(other), s.journal]]));
            assert.equal(valueIn(s.file), 'own value');
            assert.deepEqual(fs.readFileSync(s.journal), other, 'left as it was');
        });

        it('and takes the super-journal it names for missing where one is put at that name since', async (t) => {
            const s = scene(t);
            const named = `${s.file}-mjA1B2C3901`;
            // That transaction was committed: its super-journal is gone, and its journal is not played back.
            fs.writeFileSync(s.journal, Buffer.concat([journalOf(s.directory, 'earlier value'), recordNaming(named)]));
            const answer = await answerOf(s, step, [[s.aside(Buffer.from(`${s.journal}\0`)), named]]);
            assert.equal(answer[done], true, JSON.stringify(answer));
            assert.equal(valueIn(s.file), step === 'lock' ? 'own value' : 'copied');
            assert.equal(fs.readFileSync(named, 'utf8'), `${s.journal}\0`, 'left as it was');
        });

        it('and from none whose super-journal was there when the save judged it', async (t) => {
            const s = scene(t);
            const named = `${s.file}-mjA1B2C3901`;
            const own = Buffer.concat([journalOf(s.directory, 'earlier value'), recordNaming(named)]);
            fs.writeFileSync(s.journal, own);
            const judged = judgedAt(s.file);
            fs.writeFileSync(named, '');
            const there = fs.statSync(named, { bigint: true });
            refused(await answerOf(s, step, [], () => ({ ...judged, superJournal: { name: path.basename(named), seen: { id: `${there.dev}:${there.ino}`, size: 0, bytes: [] } } })));
            assert.equal(valueIn(s.file), 'own value');
            assert.deepEqual(fs.readFileSync(s.journal), own, 'left as it was');
        });

        it('where that is the one at its name, and where there is none', async (t) => {
            const s = scene(t);
            const without = await answerOf(s, step, []);
            assert.equal(without[done], true, JSON.stringify(without));
            assert.equal(valueIn(s.file), step === 'lock' ? 'own value' : 'copied');
            fs.writeFileSync(s.journal, journalOf(s.directory, 'earlier value'));
            const answer = await answerOf(s, step, []);
            assert.equal(answer[done], true, JSON.stringify(answer));
            assert.equal(valueIn(s.file), step === 'lock' ? 'earlier value' : 'copied');
            assert.ok(!fs.existsSync(s.journal) || fs.readFileSync(s.journal)[0] !== 0xd9, 'the journal was recovered');
        });
    });
}
