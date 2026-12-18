import './vscode_mock_setup';

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sqlCommentRanges } from '../../src/core/view-utils';

// The comments a text holds, as SQLite's tokenizer (sqlite3GetToken) reads them.
const comments = (sql: string) => sqlCommentRanges(sql).map(([start, end]) => sql.slice(start, end));

describe('SQL comment ranges', () => {
    it('reads line and block comments where SQLite reads them', () => {
        assert.deepEqual(comments('SELECT 1 -- note\nFROM t'), ['-- note']);
        // Only a line feed ends a line comment.
        assert.deepEqual(comments('SELECT 1 -- a\rWHERE x\n, 2'), ['-- a\rWHERE x']);
        assert.deepEqual(comments('SELECT 1 -- a'), ['-- a']);
        assert.deepEqual(comments('SELECT /* a */ 1 /**/ 2'), ['/* a */', '/**/']);
        // Not closed: to the end of the text. A '/*/' does not close itself.
        assert.deepEqual(comments('SELECT 1 /* a\nFROM t'), ['/* a\nFROM t']);
        assert.deepEqual(comments('SELECT 1 /*/ 2'), ['/*/ 2']);
        // '/*' that ends the text is a slash and a star.
        assert.deepEqual(comments('SELECT 1 /*'), []);
        assert.deepEqual(comments('SELECT 1 /**'), ['/**']);
        assert.deepEqual(comments('SELECT 1 - - 2 / * 3 -/'), []);
        assert.deepEqual(comments('-- a\n-- b\n/* c */-- d'), ['-- a', '-- b', '/* c */', '-- d']);
    });

    it('reads no comment inside quotes, brackets or a parameter name', () => {
        assert.deepEqual(comments("SELECT '--', \"/*\", `--`, [/*] -- c"), ['-- c']);
        // A doubled quote stays inside the text.
        assert.deepEqual(comments("SELECT 'a''--b' -- c"), ['-- c']);
        assert.deepEqual(comments('SELECT "a""/*b" /* c */'), ['/* c */']);
        // A bracket closes at its first ']'.
        assert.deepEqual(comments('SELECT [a]]--b'), ['--b']);
        assert.deepEqual(comments("SELECT x'00'--c"), ['--c']);
        // Left open: quoted to the end.
        assert.deepEqual(comments("SELECT 'a -- b"), []);
        assert.deepEqual(comments('SELECT [a -- b'), []);
        // A name of '$', '@', ':' or '#' may end in a parenthesized part with
        // no space, which holds what it holds.
        assert.deepEqual(comments('SELECT $a(--) -- c'), ['-- c']);
        assert.deepEqual(comments('SELECT @a::b(/*) /* c */'), ['/* c */']);
        // A space ends that part first: the name takes what came before it.
        assert.deepEqual(comments('SELECT :a(-- b'), []);
        assert.deepEqual(comments('SELECT #a(--\tb) -- c'), ['-- c']);
        // Without a name first, the parenthesis is not part of it.
        assert.deepEqual(comments('SELECT $(--)'), ['--)']);
        // A '$' inside a name, keyword or number is part of it.
        assert.deepEqual(comments('SELECT a$b(--)'), ['--)']);
        assert.deepEqual(comments('SELECT \u00e9$b(--)'), ['--)']);
        assert.deepEqual(comments('SELECT 1$b(--)'), ['--)']);
        assert.deepEqual(comments('SELECT a@b(--)'), []);
        assert.deepEqual(comments('SELECT 1e--5'), ['--5']);
    });
});
