import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Every file in `directory` with its bytes, by name. */
export function folderContents(directory: string): Record<string, Buffer> {
    return Object.fromEntries(fs.readdirSync(directory).sort().map(name => [name, fs.readFileSync(path.join(directory, name))]));
}

/** A database with one table, `t(v)`, of three rows. */
export function writeDatabase(databasePath: string): void {
    const seed = new DatabaseSync(databasePath);
    try {
        seed.exec("CREATE TABLE t (v); INSERT INTO t VALUES ('one'), ('two'), ('three')");
    } finally {
        seed.close();
    }
}

/**
 * The journal of a transaction that did not finish, one SQLite recovers:
 * copied from beside `databasePath` (made by `writeDatabase`) while a write
 * transaction is open there. Closing the connection rolls the transaction
 * back and removes it. With synchronous off the header gets its magic at once;
 * otherwise only when the journal is synced, and a copy taken before that
 * starts with zeros and is not recovered.
 */
export function unfinishedTransactionJournal(databasePath: string): Buffer {
    const writer = new DatabaseSync(databasePath);
    try {
        writer.exec('PRAGMA synchronous = OFF; BEGIN; UPDATE t SET v = v || v');
        return fs.readFileSync(`${databasePath}-journal`);
    } finally {
        writer.close();
    }
}
