import './vscode_mock_setup';

import { afterEach, it } from 'node:test';
import assert from 'node:assert';

const stateModulePath = '../../core/ui/modules/state.js';
const clipboardModulePath = '../../core/ui/modules/clipboard.js';

let navigatorDescriptor: PropertyDescriptor | undefined;

afterEach(async () => {
    if (navigatorDescriptor) {
        Object.defineProperty(globalThis, 'navigator', navigatorDescriptor);
    } else {
        delete (globalThis as any).navigator;
    }
    navigatorDescriptor = undefined;
    delete (globalThis as any).document;

    const { state } = await import(stateModulePath);
    state.selectedTableType = null;
    state.tableColumns = [];
    state.gridData = [];
    state.gridExactIntegerTexts = {};
    state.gridOversizedCells = {};
    state.selectedCells = [];
    state.selectedRowIds.clear();
    state.pinnedColumns.clear();
    state.pinnedRowIds.clear();
});

/** Loads a table into the grid state and returns copy helpers that record what is written. */
async function grid(columns: string[], rows: unknown[][]) {
    const writes: string[] = [];
    navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { clipboard: { writeText: async (text: string) => writes.push(text) } }
    });
    (globalThis as any).document = { getElementById() { return null; } };

    const { state } = await import(stateModulePath);
    const clipboard = await import(clipboardModulePath);
    state.selectedTableType = 'table';
    state.tableColumns = columns.map(name => ({ name, type: 'TEXT' }));
    state.gridData = rows;
    const cells = rows.flatMap((row, rowIdx) => columns.map((_name, colIdx) => ({
        rowIdx, colIdx, rowId: row[0], value: row[colIdx + 1]
    })));
    const take = () => writes.splice(0);
    return {
        async rows() {
            state.selectedCells = [];
            state.selectedRowIds = new Set(rows.map(row => row[0]));
            await clipboard.copySelectedRowsToClipboard();
            return take();
        },
        async range(rowIdxs = rows.map((_row, index) => index)) {
            state.selectedRowIds.clear();
            state.selectedCells = cells.filter(cell => rowIdxs.includes(cell.rowIdx));
            await clipboard.copyCellsToClipboard();
            return take();
        },
        async cell(rowIdx: number, colIdx: number) {
            state.selectedRowIds.clear();
            state.selectedCells = cells.filter(cell => cell.rowIdx === rowIdx && cell.colIdx === colIdx);
            await clipboard.copyCellsToClipboard();
            return take();
        },
        async forSpreadsheet(kind: 'rows' | 'range') {
            state.selectedCells = kind === 'range' ? cells : [];
            state.selectedRowIds = kind === 'rows' ? new Set(rows.map(row => row[0])) : new Set();
            await clipboard.copySelectionForSpreadsheet();
            return take();
        }
    };
}

it('writes a text field with a tab, a line break or a leading double quote in double quotes', async () => {
    const copy = await grid(['Address', 'Name'], [
        [1, 'Coventry House\nMiner Rd.', '"40"'],
        [2, 'Line one\r\nLine two', 'col1\tcol2'],
        [3, 'one\rtwo', ' "quoted" after a space']
    ]);
    const rowCopy = [
        'Address\tName',
        '"Coventry House\nMiner Rd."\t"""40"""',
        '"Line one\nLine two"\t"col1\tcol2"',
        '"one\ntwo"\t" ""quoted"" after a space"'
    ].join('\n');
    assert.deepStrictEqual(await copy.rows(), [rowCopy]);
    assert.deepStrictEqual(await copy.range(), [rowCopy.slice(rowCopy.indexOf('\n') + 1)]);
    // One row whose CR becomes LF is several lines, as the other copies.
    assert.deepStrictEqual(await copy.range([2]), ['"one\ntwo"\t" ""quoted"" after a space"']);
});

it('puts an apostrophe before a text field or column name that starts with an equals sign', async () => {
    const copy = await grid(['=total', 'b'], [
        [1, '=SUM(A1:A3)', '\u0000=1+1'],
        [2, ' =1', '＝1'],
        [3, '=a\nb', 'a=b']
    ]);
    assert.deepStrictEqual(await copy.rows(), [[
        "'=total\tb",
        "'=SUM(A1:A3)\t'\u0000=1+1",
        // A space before = is also a possible separator, so that field is quoted too.
        '"\' =1"\t\'＝1',
        '"\'=a\nb"\ta=b'
    ].join('\n')]);
    assert.deepStrictEqual(await copy.range([0]), ["'=SUM(A1:A3)\t'\u0000=1+1"]);
});

it('quotes a field holding a possible separator followed by an equals sign in a copy of several lines', async () => {
    const copy = await grid(['c;d', 'expression'], [
        [1, 'x;=1+1', 'x =1'],
        [2, 'y, ""=2', 'a/\u0000=b'],
        [3, 'n /= 2', 'x = =1'],
        [4, 'WHERE id = 1', 'total ='],
        [5, 'x ""= 1', 'y \u0000= 1']
    ]);
    assert.deepStrictEqual(await copy.rows(), [[
        'c;d\texpression',
        '"x;=1+1"\t"x =1"',
        '"y, """"=2"\t"a/\u0000=b"',
        '"n /= 2"\t"x = =1"',
        // A lone = between spaces, or after a space at the end, stays as it is.
        'WHERE id = 1\ttotal =',
        // Anything but spaces between the last space and = quotes the field.
        '"x """"= 1"\t"y \u0000= 1"'
    ].join('\n')]);
    // A copy of one line keeps such fields as they are.
    assert.deepStrictEqual(await copy.range([0]), ['x;=1+1\tx =1']);
});

it('counts a copy of one row with a line break in a value as several lines', async () => {
    const copy = await grid(['a', 'b'], [[1, 'a\nb', 'x;=1+1']]);
    assert.deepStrictEqual(await copy.range(), ['"a\nb"\t"x;=1+1"']);
    // Without the line break the row is one line.
    const plain = await grid(['a', 'b'], [[1, 'a b', 'x;=1+1']]);
    assert.deepStrictEqual(await plain.range(), ['a b\tx;=1+1']);
});

it('leaves an equals sign after a space as it is when only = < > ! ~ follow it up to the next space', async () => {
    const copy = await grid(['a', 'b'], [
        [1, 'a == b', 'old => new'],
        [2, 'if (a === b) x != y', '[ "$a" = "$b" ]'],
        [3, 'p =<> q', 'a ==ROW()'],
        [4, 'p =~A1', 'x =>b'],
        [5, 'k "=> v', 'a "b" =1']
    ]);
    assert.deepStrictEqual(await copy.rows(), [[
        'a\tb',
        'a == b\told => new',
        'if (a === b) x != y\t[ "$a" = "$b" ]',
        // Any other character after the = up to the next space quotes the field.
        'p =<> q\t"a ==ROW()"',
        '"p =~A1"\t"x =>b"',
        // So does anything but spaces between the last space and the =.
        '"k ""=> v"\t"a ""b"" =1"'
    ].join('\n')]);
});

it('quotes a field with an odd number of double quotes in a copy of several lines', async () => {
    const copy = await grid(['a', 'b', 'c'], [
        [1, 'p"', 'x;=1+1;y', 'q"'],
        [2, '5" screen', 'note, =1+1, end', '12" x 5"']
    ]);
    assert.deepStrictEqual(await copy.range(), [[
        '"p"""\t"x;=1+1;y"\t"q"""',
        // An even number of double quotes stays as it is.
        '"5"" screen"\t"note, =1+1, end"\t12" x 5"'
    ].join('\n')]);
    // A copy of one line keeps them as they are.
    assert.deepStrictEqual(await copy.range([1]), ['5" screen\tnote, =1+1, end\t12" x 5"']);
});

it('quotes a field with an inner double quote its own text does not close when a quoted field holds an equals sign', async () => {
    const values = [
        ['x;"a"b', 'p\nq;=1;z'],
        ['{"a":1,"b":2}', 'x "a"/b'],
        ['x, "a" b', 'y"x;"a""'],
        ['x;\u0000"a"b', 'William "Mickey" Stevenson'],
        ['He said "hi"', 'x;"a"']
    ];
    const copy = await grid(['a', 'b'], values.map((row, index) => [index + 1, ...row]));
    assert.deepStrictEqual(await copy.range(), [[
        '"x;""a""b"\t"p\nq;=1;z"',
        '"{""a"":1,""b"":2}"\t"x ""a""/b"',
        '"x, ""a"" b"\t"y""x;""a"""""',
        '"x;\u0000""a""b"\tWilliam "Mickey" Stevenson',
        // Closed within the field.
        'He said "hi"\tx;"a"'
    ].join('\n')]);

    // Without a quoted field that holds an = they stay as they are.
    // An = in a field that is not quoted does not count.
    values[0][1] = 'p\nq;z';
    values[4][0] = 'k=1';
    const plain = await grid(['a', 'b'], values.map((row, index) => [index + 1, ...row]));
    assert.deepStrictEqual(await plain.range(), [[
        'x;"a"b\t"p\nq;z"',
        '{"a":1,"b":2}\tx "a"/b',
        'x, "a" b\ty"x;"a""',
        'x;\u0000"a"b\tWilliam "Mickey" Stevenson',
        'k=1\tx;"a"'
    ].join('\n')]);
});

it('puts an apostrophe before a line read as a separator declaration', async () => {
    const first = await grid(['sep=;'], [[1, 'x;y'], [2, 'z']]);
    assert.deepStrictEqual(await first.rows(), ["'sep=;\nx;y\nz"]);

    const quotedFirst = await grid(['h'], [[1, '"sep=,"'], [2, 'z']]);
    assert.deepStrictEqual(await quotedFirst.range(), ['"""sep=,"""\nz']);

    // A declaration in double quotes gets the apostrophe inside them.
    const quotedTab = await grid(['sep=\t'], [[1, 'x'], [2, 'y']]);
    assert.deepStrictEqual(await quotedTab.rows(), ['"\'sep=\t"\nx\ny']);

    const inner = await grid(['x\nSEP=a\ny', 'q'], [[1, 'xa', 'z']]);
    assert.deepStrictEqual(await inner.rows(), ['"x\n\'SEP=a\ny"\tq\nxa\tz']);

    // A line that ends inside a double quote leads on to the next line, and
    // so does a line that no longer reads as a declaration.
    const afterQuote = await grid(['h'], [[1, 'x\nsep=\u0000a\nsep=b\nsep=c'], [2, 'sep=d']]);
    assert.deepStrictEqual(await afterQuote.range(), ['"x\n\'sep=\u0000a\n\'sep=b\nsep=c"\nsep=d']);
    const closed = await grid(['h'], [[1, 'plain'], [2, 'sep=b']]);
    assert.deepStrictEqual(await closed.range(), ['plain\nsep=b']);
    const balanced = await grid(['h'], [[1, '5" x"'], [2, 'sep=b']]);
    assert.deepStrictEqual(await balanced.range(), ['5" x"\nsep=b']);
});

it('leaves one U+FEFF at the start of a copy out when it looks for a separator declaration', async () => {
    const named = await grid(['\uFEFFsep=a'], [[1, 'xa=1+1'], [2, 'ya=2*3']]);
    assert.deepStrictEqual(await named.rows(), ["'\uFEFFsep=a\nxa=1+1\nya=2*3"]);

    const alone = await grid(['h'], [[1, '\uFEFF'], [2, 'sep=a'], [3, 'xa=1+1']]);
    assert.deepStrictEqual(await alone.range(), ["\uFEFF\n'sep=a\nxa=1+1"]);

    // Only one U+FEFF, and only at the start of the copy.
    const quoted = await grid(['\uFEFFsep=\t'], [[1, 'x'], [2, 'y']]);
    assert.deepStrictEqual(await quoted.rows(), ['"\uFEFFsep=\t"\nx\ny']);
    const twice = await grid(['\uFEFF\uFEFFsep=a'], [[1, 'xa=1+1']]);
    assert.deepStrictEqual(await twice.rows(), ['\uFEFF\uFEFFsep=a\nxa=1+1']);
    const later = await grid(['h'], [[1, 'x\n\uFEFFsep=b\ny'], [2, 'z']]);
    assert.deepStrictEqual(await later.range(), ['"x\n\uFEFFsep=b\ny"\nz']);
});

it('quotes a field that starts with U+FFFE', async () => {
    const copy = await grid(['\uFFFEname', 'b'], [[1, '\uFFFEvalue', 'p']]);
    assert.deepStrictEqual(await copy.rows(), ['"\uFFFEname"\tb\n"\uFFFEvalue"\tp']);
    assert.deepStrictEqual(await copy.range(), ['"\uFFFEvalue"\tp']);
});

it('copies one cell as stored', async () => {
    const values = ['Coventry House\nMiner Rd.', '=SUM(A1:A3)', 'x\t=1', '"40"', '\uFFFE\u0900', 'sep=;', 'a\r=b'];
    const copy = await grid(['v'], values.map((value, index) => [index + 1, value]));
    for (let index = 0; index < values.length; index++) {
        assert.deepStrictEqual(await copy.cell(index, 0), [values[index]]);
    }
});

it('leaves fields without those characters as they were', async () => {
    const copy = await grid(['Phone', 'Composer', 'Note', 'n', 'blob'], [
        [1, '+55 (12) 3923-5555', 'William "Mickey" Stevenson', '{"a":1}', -5, new Uint8Array([1])],
        [2, '@handle', '12" x 5"', 'https://example.com/?a=1&b=2', null, null],
        [3, '- eggs', 'key=value; k2=v2', 'Plain text, with a comma', 1.5, null]
    ]);
    const lines = [
        '+55 (12) 3923-5555\tWilliam "Mickey" Stevenson\t{"a":1}\t-5\t[BLOB]',
        '@handle\t12" x 5"\thttps://example.com/?a=1&b=2\t\t',
        '- eggs\tkey=value; k2=v2\tPlain text, with a comma\t1.5\t'
    ];
    assert.deepStrictEqual(await copy.rows(), [['Phone\tComposer\tNote\tn\tblob', ...lines].join('\n')]);
    assert.deepStrictEqual(await copy.range(), [lines.join('\n')]);
});

it('leaves Copy for Spreadsheet as it was', async () => {
    const copy = await grid(['=h', 'Address'], [
        [1, '=1+1', 'Coventry House\nMiner Rd.'],
        [2, '"40"', 'x;=1']
    ]);
    assert.deepStrictEqual(await copy.forSpreadsheet('rows'), [
        "'=h\tAddress\n'=1+1\t\"Coventry House Miner Rd.\"\n\"\"\"40\"\"\"\t\"x;=1\""
    ]);
    assert.deepStrictEqual(await copy.forSpreadsheet('range'), [
        "'=1+1\t\"Coventry House Miner Rd.\"\n\"\"\"40\"\"\"\t\"x;=1\""
    ]);
});
