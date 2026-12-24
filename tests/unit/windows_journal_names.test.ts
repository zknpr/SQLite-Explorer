import './vscode_mock_setup';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import * as vscode from 'vscode';
import { createNativeDatabaseConnection } from '../../src/nativeWorker';
import { unfinishedTransactionJournal, writeDatabase } from './helpers/rollback-journal';
import { binary, noRuntime, root, withScratch } from './helpers/save-lock';

/** `journal` with a record at its end that names the super-journal `name`, as SQLite writes it. */
function naming(journal: Buffer, name: string): Buffer {
    const text = Buffer.from(name, 'utf8');
    const record = Buffer.alloc(16);
    record.writeUInt32BE(text.length, 0);
    record.writeUInt32BE(text.reduce((sum, byte) => (sum + byte) >>> 0, 0), 4);
    Buffer.from('d9d505f920a163d7', 'hex').copy(record, 8);
    return Buffer.concat([journal, text, record]);
}

/**
 * Windows, where the runtime library alone checks what SQLite takes as part
 * of a database that is open: the names in a journal left beside it while the
 * document is open are looked up in the database's folder only.
 */
describe('the names in a rollback journal beside a database open on Windows', { skip: process.platform !== 'win32' ? 'Windows only' : noRuntime }, () => {
    const opened = async (run: (database: string, folder: string, count: () => Promise<unknown>) => Promise<void>): Promise<void> => {
        await withScratch(async (directory) => {
            const folder = path.join(directory, 'open');
            fs.mkdirSync(folder);
            const database = path.join(folder, 'a.db');
            writeDatabase(database);
            const bundle = await createNativeDatabaseConnection(vscode.Uri.file(process.cwd()), undefined, undefined);
            try {
                const { databaseOps } = await bundle.establishConnection(vscode.Uri.file(database), 'a.db', false);
                await run(database, directory, () => databaseOps.executeQuery("UPDATE t SET v = v || '!'"));
            } finally {
                bundle.workerMethods[Symbol.dispose]();
            }
        });
    };
    const values = (database: string): string[] => {
        const db = new DatabaseSync(database, { readOnly: true });
        try {
            return (db.prepare('SELECT v FROM t ORDER BY rowid').all() as Array<{ v: string }>).map(row => row.v);
        } finally {
            db.close();
        }
    };

    it('are not looked up in another folder: the edit is refused with the name, and made once the journal is gone', async () => {
        await opened(async (database, directory, edit) => {
            await edit();
            const superJournal = path.join(directory, 'a.db-mj0123459AB');
            fs.writeFileSync(superJournal, `${database}-journal\0`);
            const journal = naming(unfinishedTransactionJournal(database), superJournal);
            fs.writeFileSync(`${database}-journal`, journal);
            await assert.rejects(edit(), (error: Error) => {
                assert.ok(error.message.includes(`SQLite Explorer does not use '${superJournal}', which SQLite would take as part of the database: a rollback journal beside the database names it, and it is not a file of the database's folder.`), error.message);
                return true;
            });
            assert.deepEqual(fs.readFileSync(`${database}-journal`), journal);
            assert.ok(fs.existsSync(superJournal));
            fs.rmSync(`${database}-journal`);
            await edit();
            assert.deepEqual(values(database), ['one!!', 'two!!', 'three!!']);
        });
    });

    it('are looked up in the database\'s folder: a transaction whose super-journal is there is rolled back, and the edit is made', async () => {
        await opened(async (database, _directory, edit) => {
            await edit();
            const superJournal = `${database}-mj0123459AB`;
            fs.writeFileSync(superJournal, `${database}-journal\0`);
            fs.writeFileSync(`${database}-journal`, naming(unfinishedTransactionJournal(database), superJournal));
            await edit();
            assert.deepEqual(values(database), ['one!!', 'two!!', 'three!!']);
            assert.ok(!fs.existsSync(superJournal));
            assert.ok(!fs.existsSync(`${database}-journal`));
        });
    });

    for (const elsewhere of [true, false]) {
        it(`that a save's lock meets are ${elsewhere ? 'not looked up in another folder: the save is to judge the journal again' : 'looked up in the database\'s folder: the lock is taken'}`, async () => {
            await withScratch(async (directory) => {
                const folder = path.join(directory, 'locked');
                fs.mkdirSync(folder);
                const database = path.join(folder, 'a.db');
                writeDatabase(database);
                const superJournal = path.join(elsewhere ? directory : folder, 'a.db-mj0123459AB');
                const journal = naming(unfinishedTransactionJournal(database), superJournal);
                const child = childProcess.spawn(binary!, ['run', path.join(root, 'natives', 'write-lock.js')], { stdio: ['pipe', 'pipe', 'inherit'] });
                const answers: Array<Record<string, unknown>> = [];
                let pending = '';
                child.stdout.on('data', (chunk: Buffer) => {
                    pending += chunk;
                    for (let end; (end = pending.indexOf('\n')) !== -1;) {
                        const answer = JSON.parse(pending.slice(0, end)) as Record<string, unknown>;
                        pending = pending.slice(end + 1);
                        answers.push(answer);
                        if (answer.started) {
                            child.stdin.write(JSON.stringify({ library: path.join(path.dirname(binary!), 'query-plan.dll'), path: database }) + '\n');
                        } else if ('opened' in answer) {
                            // Put there after the save looked beside the file.
                            fs.writeFileSync(`${database}-journal`, journal);
                            child.stdin.write('lock\n');
                        } else {
                            child.stdin.end();
                        }
                    }
                });
                await new Promise<void>(resolve => child.on('close', () => resolve()));
                const answer = answers.find(each => 'locked' in each || 'error' in each);
                assert.equal(answer?.besideChanged, elsewhere ? true : undefined, JSON.stringify(answers));
                assert.equal(answer?.locked, elsewhere ? undefined : true, JSON.stringify(answers));
                assert.equal(fs.existsSync(`${database}-journal`), elsewhere);
            });
        });
    }
});
