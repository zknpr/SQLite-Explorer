import './vscode_mock_setup';

import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { binary, noRuntime, posixOnly } from './helpers/save-lock';

/**
 * The log and log index SQLite makes beside a database open through the
 * runtime library's VFS have the mode of that database, as its descriptor
 * says it, whatever file has the database's name when they are made.
 */

const skip = posixOnly || noRuntime;
const library = binary ? path.join(path.dirname(binary), fs.readdirSync(path.dirname(binary)).find(name => name.startsWith('query-plan.')) ?? 'none') : '';

for (const [mode, atItsName] of [[0o600, 0o644], [0o644, 0o600], [0o600, undefined], [0o644, undefined]] as const) {
    const octal = (value: number): string => value.toString(8).padStart(4, '0');
    it(`gives the log beside a database of mode ${octal(mode)} that mode${atItsName === undefined ? '' : ` where a file of mode ${octal(atItsName)} has the database's name as it is made`}`, { skip }, (t) => {
        const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-explorer-mode-')));
        t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
        const file = path.join(directory, 'items.db');
        const db = new DatabaseSync(file);
        db.exec('PRAGMA journal_mode = WAL; CREATE TABLE items (v); INSERT INTO items VALUES (1)');
        db.close();
        fs.chmodSync(file, mode);
        assert.equal(fs.existsSync(`${file}-wal`), false);
        fs.writeFileSync(path.join(directory, 'substitute'), '');
        fs.chmodSync(path.join(directory, 'substitute'), atItsName ?? mode);
        const script = path.join(directory, 'open.js');
        fs.writeFileSync(script, [
            "import * as sqlite from 'tjs:sqlite';",
            "const reader = new sqlite.Database(':memory:');",
            `reader.loadExtension(${JSON.stringify(library)}, 'sqlite3_sqliteexplorerfile_init');`,
            `tjs.chdir(${JSON.stringify(directory)});`,
            "const database = new sqlite.Database('items.db', { readOnly: false });",
            ...(atItsName === undefined ? [] : ["await tjs.rename('items.db', 'aside'); await tjs.rename('substitute', 'items.db');"]),
            "database.prepare('SELECT v FROM items').all();",
            ...(atItsName === undefined ? [] : ["await tjs.rename('items.db', 'substitute'); await tjs.rename('aside', 'items.db');"]),
            "database.exec('INSERT INTO items VALUES (2)');",
            "const modes = [];",
            "for (const suffix of ['-wal', '-shm']) modes.push((await tjs.stat('items.db' + suffix)).mode & 0o777);",
            "console.log(JSON.stringify({ modes, rows: database.prepare('SELECT count(*) AS n FROM items').all()[0].n }));",
            'database.close();'
        ].join('\n'));
        const said = JSON.parse(childProcess.execFileSync(binary!, ['run', script], { encoding: 'utf8' }).trim()) as { modes: number[]; rows: number };
        assert.deepEqual(said.modes.map(octal), [octal(mode), octal(mode)]);
        assert.equal(Number(said.rows), 2);
    });
}
