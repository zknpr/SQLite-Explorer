import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isViewColumnListWellFormed, viewColumnListToKeep } from '../../src/core/view-utils';

/**
 * A view edit re-emits the stored column list. It keeps the list verbatim
 * only when the slice reads as a column list and nothing else; otherwise it
 * builds the list from the view's column names as SQLite reports them.
 */

const WELL_FORMED = [
    '(a)',
    '(a, b)',
    '("a b", [c], `d`, \'e\')',
    '(a COLLATE NOCASE DESC, b ASC, c COLLATE "rtrim")',
    '(a /* note */, -- line\n b)',
    '(a, a)',
    '(  a\t,\r\nb  )'
];

const MALFORMED = [
    '(a) AS SELECT 1',
    '(a b)',
    '(a, )',
    '()',
    '(a; b)',
    '(a /* open',
    '(a)(b)',
    '(a COLLATE)',
    '(a, (b))',
    '(a = 1)',
    'a, b'
];

describe('view column lists an edit keeps', () => {
    it('reads names, COLLATE, ASC and DESC between commas as a column list', () => {
        for (const list of WELL_FORMED) assert.equal(isViewColumnListWellFormed(list), true, list);
    });

    it('does not read anything else in the slice as a column list', () => {
        for (const list of MALFORMED) assert.equal(isViewColumnListWellFormed(list), false, list);
    });

    it('keeps a column list verbatim without asking SQLite', async () => {
        for (const list of WELL_FORMED) {
            const kept = await viewColumnListToKeep(list, async () => { throw new Error('not asked'); });
            assert.equal(kept, list);
        }
        assert.equal(await viewColumnListToKeep(undefined, async () => { throw new Error('not asked'); }), undefined);
    });

    it('builds the list from the view\'s column names in place of anything else', async () => {
        for (const list of MALFORMED) {
            assert.equal(await viewColumnListToKeep(list, async () => ['x', 'a"b']), '("x", "a""b")', list);
        }
    });
});
