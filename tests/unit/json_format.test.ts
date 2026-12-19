import './vscode_mock_setup';

import assert from 'node:assert';
import { describe, it } from 'node:test';

const jsonFormatModulePath = '../../core/ui/modules/json-format.js';

type Indented = { text: string; levels: number; asStored?: boolean } | null;
type Pages = { count: number; length: number; page(index: number): string } | null;
type PageOptions = { pageCodeUnits: number; pageBreaks: number; maxCodeUnits: number };
interface JsonFormat {
    compactJson(value: unknown, text: string): string;
    compactStoredJson(text: string): string;
    indentJson(value: unknown, sourceLength: number, text: string): Indented;
    indentJsonWithin(value: unknown, maxCodeUnits: number): Indented;
    indentedJsonPages(value: unknown, options: PageOptions & { indentLevels?: number }): Pages;
    storedJsonIndentLevels(text: string, maxCodeUnits: number): number | null;
    storedJsonPages(text: string, indentLevels: number, options: PageOptions): Pages;
}

// The text without whitespace; for JSON whose strings hold no whitespace.
const compactOf = (text: string) => text.replace(/[ \t\r\n]/g, '');

async function loadJsonFormat(): Promise<JsonFormat> {
    return await import(jsonFormatModulePath);
}

// The inspector's rule for cutting text into pages (blob-inspector.js).
function pageStarts(text: string, pageCodeUnits: number, pageBreaks: number): number[] {
    const starts = [];
    for (let start = 0; start < text.length;) {
        starts.push(start);
        let end = Math.min(start + pageCodeUnits, text.length);
        const last = text.charCodeAt(end - 1), next = text.charCodeAt(end);
        if ((last >= 0xD800 && last <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF)
            || (last === 13 && next === 10)) end--;
        let breaks = 0;
        for (let position = start; position < end; position++) {
            const unit = text.charCodeAt(position);
            if ((unit < 10 || unit > 13) && unit !== 0x85 && unit !== 0x2028 && unit !== 0x2029) continue;
            if (unit === 13 && text.charCodeAt(position + 1) === 10) position++;
            if (++breaks === pageBreaks) {
                end = position + 1;
                break;
            }
        }
        start = end;
    }
    return starts;
}

function assertPagesOf(pages: Pages, text: string, pageCodeUnits: number, pageBreaks: number, label: string): void {
    assert.ok(pages, label);
    const starts = pageStarts(text, pageCodeUnits, pageBreaks);
    assert.strictEqual(pages.count, starts.length, label);
    assert.strictEqual(pages.length, text.length, label);
    // Pages are read in order, backwards, and out of order.
    const order = [...starts.keys(), ...[...starts.keys()].reverse(), ...starts.keys()].filter((_, i) => i % 3 !== 1);
    for (const index of order) {
        assert.ok(pages.page(index) === text.slice(starts[index], starts[index + 1]), `${label}: page ${index}`);
    }
}

// Values as JSON.parse returns them, with keys and strings that hold line
// breaks, surrogate pairs, lone surrogates and characters JSON.stringify escapes.
function randomValues(count: number): unknown[] {
    let seed = 20261209;
    const random = () => {
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        return seed / 4294967296;
    };
    const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)];
    const units = ['a', ' ', '\u2028', '\u2029', '\u0085', '\n', '\r', '"', '\\', '\ud83d\ude00', '\ud800', '\udc00', 'é', '\u0001'];
    const text = () => {
        let value = '';
        const length = Math.floor(random() * (random() < 0.1 ? 2000 : 10));
        for (let i = 0; i < length; i++) value += pick(units);
        return value;
    };
    const values = [];
    for (let i = 0; i < count; i++) {
        let budget = random() < 0.2 ? 5000 : 200;
        const make = (depth: number): unknown => {
            const kind = random();
            if (--budget < 0 || depth > 50 || kind < 0.35) {
                return pick([null, true, false, 0, -0, 1e20, 1e21, 5e-7, 3.25, -12, Infinity, text(), text()]);
            }
            if (kind < 0.65) {
                const length = Math.floor(random() * (random() < 0.05 ? 300 : random() < 0.3 ? 1 : 5));
                return Array.from({ length }, () => make(depth + 1));
            }
            const object: Record<string, unknown> = {};
            const length = Math.floor(random() * 5);
            for (let k = 0; k < length; k++) object[pick(['a', 'b', '__proto__', '1', '0', '10', 'x\u2028y', text()])] = make(depth + 1);
            return object;
        };
        values.push(JSON.parse(JSON.stringify(make(0))));
    }
    return values;
}

// How many containers deep value is nested: 0 for a scalar.
function depthOf(value: unknown): number {
    if (value === null || typeof value !== 'object') return 0;
    const entries = Array.isArray(value) ? value : Object.values(value as object);
    return 1 + Math.max(0, ...entries.map(depthOf));
}

/**
 * value stored as JSON text with whitespace between its tokens, and that text
 * shown with the containers less than levels deep indented as
 * JSON.stringify(value, null, 2) indents them and deeper ones as stored. The
 * whitespace depends only on seed, so every level count sees the same text.
 */
function storedForms(value: unknown, levels: number, seed: number): { stored: string; expected: string } {
    let state = (seed * 2654435761) >>> 0 || 1;
    const space = () => {
        state = (Math.imul(state, 1103515245) + 12345) >>> 0;
        return ['', '', ' ', '\n', '\t', '\r\n', '  \n  '][state % 7];
    };
    const pad = (depth: number) => ' '.repeat(2 * depth);
    const write = (item: unknown, depth: number): [string, string] => {
        if (item === null || typeof item !== 'object') {
            const text = JSON.stringify(item);
            return [text, text];
        }
        const array = Array.isArray(item);
        const entries = array ? (item as unknown[]).map(entry => [null, entry] as const) : Object.entries(item as object);
        const [open, close] = array ? ['[', ']'] : ['{', '}'];
        if (entries.length === 0) {
            const stored = open + space() + close;
            return [stored, depth < levels ? open + close : stored];
        }
        const stored: string[] = [];
        const shown: string[] = [];
        for (const [key, entry] of entries) {
            const before = space();
            const name = key === null ? ['', ''] : [JSON.stringify(key) + space() + ':' + space(), JSON.stringify(key) + ': '];
            const [entryStored, entryShown] = write(entry, depth + 1);
            stored.push(before + name[0] + entryStored + space());
            shown.push(name[1] + entryShown);
        }
        const storedText = open + stored.join(',') + close;
        if (depth >= levels) return [storedText, storedText];
        return [storedText, open + '\n' + pad(depth + 1) + shown.join(',\n' + pad(depth + 1)) + '\n' + pad(depth) + close];
    };
    const before = space();
    const [stored, expected] = write(value, 0);
    return { stored: before + stored + space(), expected };
}

describe('indented JSON', () => {
    it('writes the pages of the text JSON.stringify indents, cut as the inspector cuts text', async () => {
        const { indentedJsonPages } = await loadJsonFormat();
        const values = randomValues(300);
        for (const [index, value] of values.entries()) {
            const text = JSON.stringify(value, null, 2);
            for (const [pageCodeUnits, pageBreaks] of [[65536, 1024], [64, 4], [7, 3], [2, 1], [5, 1000]]) {
                const pages = indentedJsonPages(value, { pageCodeUnits, pageBreaks, maxCodeUnits: Number.MAX_SAFE_INTEGER });
                assertPagesOf(pages, text, pageCodeUnits, pageBreaks, `value ${index} at ${pageCodeUnits}/${pageBreaks}`);
            }
        }
    });

    it('cuts a page before a surrogate pair, inside an indent, and after its last line break', async () => {
        const { indentedJsonPages } = await loadJsonFormat();
        const options = { pageCodeUnits: 65536, pageBreaks: 1024, maxCodeUnits: Number.MAX_SAFE_INTEGER };
        // A surrogate pair across the page's last code unit: the page ends one unit early.
        const pair = ['x'.repeat(65536 - 6) + '😀' + 'y'];
        const pairText = JSON.stringify(pair, null, 2);
        assert.strictEqual(pairText.charCodeAt(65535), 0xD83D);
        const pairPages = indentedJsonPages(pair, options);
        assertPagesOf(pairPages, pairText, 65536, 1024, 'pair');
        assert.strictEqual(pairPages!.page(0).length, 65535);
        // Nesting deep enough that one indent runs across pages of 100 code units.
        let deep: unknown = 1;
        for (let depth = 0; depth < 300; depth++) deep = [deep];
        const deepText = JSON.stringify(deep, null, 2);
        const deepOptions = { ...options, pageCodeUnits: 100 };
        const deepPages = indentedJsonPages(deep, deepOptions);
        assertPagesOf(deepPages, deepText, 100, 1024, 'deep');
        assert.ok(Array.from({ length: deepPages!.count }, (_, i) => deepPages!.page(i)).some(page => page === ' '.repeat(100)),
            'a page inside an indent');
        // Raw U+2028 in a string counts as a line break.
        const breaks = Array.from({ length: 3000 }, (_, i) => i % 2 ? '\u2028' : 'a\u2029b');
        const breaksPages = indentedJsonPages(breaks, options);
        assertPagesOf(breaksPages, JSON.stringify(breaks, null, 2), 65536, 1024, 'breaks');
        assert.ok(breaksPages!.count > 3);
    });

    it('stops past its limit without building the text', async () => {
        const { indentedJsonPages } = await loadJsonFormat();
        // Nested arrays of ones, past the smaller limit when indented.
        const nested = JSON.parse('['.repeat(60) + Array(200000).fill(1).join(',') + ']'.repeat(60));
        const chain = JSON.parse('['.repeat(1000000) + ']'.repeat(1000000));
        const originalStringify = JSON.stringify;
        const indents: unknown[] = [];
        JSON.stringify = ((value: unknown, replacer?: any, space?: string | number) => {
            if (space !== undefined) indents.push(space);
            return originalStringify(value, replacer, space);
        }) as typeof JSON.stringify;
        let results: Pages[];
        let nestedPages: Pages;
        try {
            const options = { pageCodeUnits: 65536, pageBreaks: 1024, maxCodeUnits: 4194304 };
            results = [indentedJsonPages(nested, options), indentedJsonPages(chain, options)];
            nestedPages = indentedJsonPages(nested, { ...options, maxCodeUnits: 2 ** 29 - 24 });
        } finally {
            JSON.stringify = originalStringify;
        }
        assert.deepStrictEqual(results, [null, null]);
        assert.ok(nestedPages! && nestedPages.length > 4194304, 'formatted past the smaller limit');
        assert.ok(nestedPages.page(nestedPages.count - 1).endsWith(']'));
        assert.deepStrictEqual(indents, []);
    });

    it('indents every level that fits within the limit, and keeps deeper levels on one line', async () => {
        const { indentJson, indentJsonWithin, indentedJsonPages } = await loadJsonFormat();
        for (const value of randomValues(300)) {
            const full = JSON.stringify(value, null, 2);
            const compact = JSON.stringify(value);
            assert.deepStrictEqual(indentJsonWithin(value, full.length), { text: full, levels: Infinity });
            assert.strictEqual(indentJsonWithin(value, compact.length - 1), null);
            for (const limit of [compact.length, Math.floor((compact.length + full.length) / 2), full.length - 1]) {
                if (limit < compact.length || limit >= full.length) continue;
                const indented = indentJsonWithin(value, limit)!;
                assert.ok(indented.text.length <= limit);
                assert.ok(indented.levels >= 0 && indented.levels < Infinity);
                assert.ok(JSON.stringify(JSON.parse(indented.text)) === compact);
                // Pages of the same text.
                for (const [pageCodeUnits, pageBreaks] of [[65536, 1024], [7, 3]]) {
                    const pages = indentedJsonPages(value, { pageCodeUnits, pageBreaks, maxCodeUnits: limit, indentLevels: indented.levels });
                    assertPagesOf(pages, indented.text, pageCodeUnits, pageBreaks, `${limit} code units`);
                }
                // One more level would not fit.
                const more = indentJsonWithin(value, Number.MAX_SAFE_INTEGER)!;
                assert.strictEqual(more.levels, Infinity);
            }
        }
        // The limit: 16 times the source, and at least 4M code units. Past it
        // not even the outermost level fits, so nothing is formatted.
        const sized = (length: number) => ['x'.repeat(length - JSON.stringify(['', 1], null, 2).length), 1];
        for (const [sourceLength, limit] of [[10, 4 * 1024 * 1024], [262144, 4 * 1024 * 1024], [1000000, 16000000]]) {
            const fits = sized(limit);
            assert.deepStrictEqual(indentJson(fits, sourceLength, JSON.stringify(fits)), { text: JSON.stringify(fits, null, 2), levels: Infinity });
            const over = sized(limit + 1);
            assert.strictEqual(indentJson(over, sourceLength, JSON.stringify(over)), null);
        }
        // Every level fits: JSON.stringify writes it, or the cursor when the
        // nesting is deeper than JSON.stringify's stack.
        const originalStringify = JSON.stringify;
        const indents: unknown[] = [];
        JSON.stringify = ((value: unknown, replacer?: any, space?: string | number) => {
            if (space !== undefined) indents.push(space);
            return originalStringify(value, replacer, space);
        }) as typeof JSON.stringify;
        let records: { text: string; levels: number } | null;
        try {
            records = indentJsonWithin([{ a: 1 }, { b: [2] }], 1000);
        } finally {
            JSON.stringify = originalStringify;
        }
        assert.deepStrictEqual(records, { text: JSON.stringify([{ a: 1 }, { b: [2] }], null, 2), levels: Infinity });
        assert.deepStrictEqual(indents, [2]);
        const chain = JSON.parse('['.repeat(15000) + '1' + ']'.repeat(15000));
        assert.throws(() => JSON.stringify(chain, null, 2), RangeError);
        const chainText = indentJsonWithin(chain, 2 ** 29 - 24)!;
        assert.strictEqual(chainText.levels, Infinity);
        const chainPages = indentedJsonPages(chain, { pageCodeUnits: 65536, pageBreaks: 1024, maxCodeUnits: 2 ** 29 - 24 })!;
        assert.strictEqual(chainText.text.length, chainPages.length);
        let offset = 0;
        for (let index = 0; index < chainPages.count; index++) {
            const page = chainPages.page(index);
            assert.ok(chainText.text.startsWith(page, offset), `page ${index}`);
            offset += page.length;
        }

        // Outer levels indented as JSON.stringify indents them; the rest as
        // stored, here without whitespace.
        const nestedText = '{"a":[' + '['.repeat(500) + Array(30000).fill(1).join(',') + ']'.repeat(500) + ']}';
        const nested = JSON.parse(nestedText);
        const indented = indentJson(nested, nestedText.length, nestedText)!;
        assert.ok(indented.text.length <= 4 * 1024 * 1024);
        // The array of ones, 501 levels deep, is the one level left as stored.
        assert.strictEqual(indented.levels, 501);
        assert.strictEqual(indented.asStored, true);
        assert.ok(indented.text.startsWith('{\n  "a": [\n    [\n      ['));
        assert.ok(indented.text.includes('[1,1,1'));
        assert.ok(JSON.stringify(JSON.parse(indented.text)) === JSON.stringify(nested));
    });

    it('keeps Format within 16 times the stored text, and formats ordinary documents fully', async () => {
        const { indentJson } = await loadJsonFormat();
        // Deep nesting: what indenting adds grows with the depth, so only the
        // outer levels fit and the deeper containers are shown as stored.
        for (const depth of [100000, 400000]) {
            const text = '['.repeat(depth) + ']'.repeat(depth);
            const indented = indentJson(JSON.parse(text), text.length, text)!;
            assert.ok(indented.text.length <= Math.max(4 * 1024 * 1024, 16 * text.length), `${indented.text.length} code units from ${text.length}`);
            assert.strictEqual(indented.asStored, true);
            assert.ok(indented.levels > 0 && indented.levels < depth);
            assert.ok(indented.text.startsWith('[\n  [\n    ['));
            // The containers from that depth on, as stored.
            assert.ok(indented.text.includes('['.repeat(depth - indented.levels) + ']'.repeat(depth - indented.levels)));
            assert.ok(compactOf(indented.text) === text);
        }
        // Stored with whitespace: the deeper containers keep it.
        const spaced = '[ '.repeat(300000) + ' ]'.repeat(300000);
        const spacedIndented = indentJson(JSON.parse(spaced), spaced.length, spaced)!;
        assert.strictEqual(spacedIndented.asStored, true);
        assert.ok(spacedIndented.text.length <= 16 * compactOf(spaced).length);
        assert.ok(spacedIndented.text.includes('[ [ [ '));

        // Control: ordinary documents, also past the 4M floor, come back as
        // JSON.stringify(value, null, 2) writes them, whatever their spelling.
        let seed = 11;
        const random = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32;
        const tensor = (dims: number[], leaf: () => unknown): unknown => dims.length === 0 ? leaf() : Array.from({ length: dims[0] }, () => tensor(dims.slice(1), leaf));
        const point = () => [+(random() * 360 - 180).toFixed(6), +(random() * 180 - 90).toFixed(6)];
        const documents: unknown[] = [
            tensor([9, 9, 9, 9, 9, 9], () => random() < 0.5 ? 0 : 1),
            tensor([40, 40, 40], () => Math.floor(random() * 10)),
            { type: 'FeatureCollection', features: Array.from({ length: 300 }, (_, id) => ({ type: 'Feature', id,
                properties: { name: `region ${id}`, population: Math.floor(random() * 1e7) },
                geometry: { type: 'MultiPolygon', coordinates: [[Array.from({ length: 200 }, point)]] } })) },
            Array.from({ length: 5000 }, (_, id) => ({ id, login: `user${id}`, site_admin: false, labels: [{ id, name: 'bug', color: 'd73a4a' }],
                reactions: { total_count: id % 7, '+1': id % 3 }, created_at: '2026-12-11T10:00:00Z', body: null }))
        ];
        for (const [index, value] of documents.entries()) {
            const expected = JSON.stringify(value, null, 2);
            for (const text of [JSON.stringify(value), JSON.stringify(value, null, '\t')]) {
                const indented = indentJson(JSON.parse(text), text.length, text)!;
                assert.ok(indented.text === expected, `document ${index}`);
                assert.strictEqual(indented.levels, Infinity);
            }
        }
        assert.ok(JSON.stringify(documents[0], null, 2).length > 4 * 1024 * 1024);
    });

    it('writes JSON without indentation as JSON.stringify does, at any depth', async () => {
        const { compactJson, compactStoredJson } = await loadJsonFormat();
        for (const [index, value] of randomValues(300).entries()) {
            const { stored } = storedForms(value, 0, index);
            assert.ok(compactJson(value, stored) === JSON.stringify(value));
            // The stored text without its whitespace is the same text.
            assert.ok(compactStoredJson(stored) === JSON.stringify(value), `value ${index}`);
        }
        const chains = ['['.repeat(15000) + '1' + ']'.repeat(15000), '{"k":'.repeat(15000) + '[]' + '}'.repeat(15000)];
        for (const deep of chains) {
            const value = JSON.parse(deep);
            assert.throws(() => JSON.stringify(value), RangeError);
            assert.ok(compactJson(value, deep) === deep, deep.slice(0, 10));
            const spaced = deep.replace(/[[{,:]/g, '$&\n ');
            assert.ok(compactJson(JSON.parse(spaced), spaced) === deep, spaced.slice(0, 10));
        }
    });

    it('indents the outer levels of stored JSON and shows deeper containers as stored', async () => {
        const { indentedJsonPages, storedJsonIndentLevels, storedJsonPages } = await loadJsonFormat();
        const unbounded = { pageCodeUnits: 65536, pageBreaks: 1024, maxCodeUnits: Number.MAX_SAFE_INTEGER };
        const whole = (pages: Pages) => Array.from({ length: pages!.count }, (_, index) => pages!.page(index)).join('');
        for (const [index, value] of randomValues(300).entries()) {
            const depth = depthOf(value);
            const compact = JSON.stringify(value);
            const lengths: number[] = [];
            for (let levels = 0; levels <= depth + 1; levels++) {
                const shown = levels > depth ? Infinity : levels;
                // Stored compactly, the text is the value's own one-line form
                // below the indented levels.
                const pages = storedJsonPages(compact, shown, unbounded);
                assert.ok(whole(pages) === whole(indentedJsonPages(value, { ...unbounded, indentLevels: shown })), `value ${index}, ${levels} levels`);
                // Stored with whitespace, the indented levels lose it and the
                // containers shown as stored keep it.
                const { stored, expected } = storedForms(value, shown, index);
                for (const [pageCodeUnits, pageBreaks] of [[65536, 1024], [7, 3]]) {
                    assertPagesOf(storedJsonPages(stored, shown, { pageCodeUnits, pageBreaks, maxCodeUnits: Number.MAX_SAFE_INTEGER }), expected, pageCodeUnits, pageBreaks, `value ${index}, ${levels} levels`);
                }
                lengths.push(expected.length);
            }
            // The levels that fit a limit: each level while the text fits.
            const { stored } = storedForms(value, 0, index);
            for (const limit of new Set([lengths[0] - 1, ...lengths, ...lengths.map(length => length + 1)])) {
                let levels: number | null = lengths[0] > limit ? null : 0;
                while (levels !== null && levels <= depth && lengths[levels + 1] <= limit) levels++;
                if (levels !== null && levels > depth) levels = Infinity;
                assert.strictEqual(storedJsonIndentLevels(stored, limit), levels, `value ${index}, limit ${limit}`);
                const fits = levels === null ? null : storedJsonPages(stored, levels, { ...unbounded, maxCodeUnits: limit });
                if (levels !== null) assert.ok(fits && fits.length <= limit);
            }
        }
        // Deep stored nesting: the levels that fit are indented, the rest stays
        // as stored, and only the levels that fit are counted.
        const deep = '['.repeat(100000) + ' 1 ' + ']'.repeat(100000);
        // Indenting the containers of depth d adds 4d + 4 code units here.
        const fitting = (limit: number) => {
            let fit = 0;
            while (deep.length + 2 * (fit + 1) * (fit + 2) <= limit) fit++;
            return fit;
        };
        for (const limit of [10_000_000, 2 ** 29 - 24]) {
            assert.strictEqual(storedJsonIndentLevels(deep, limit), fitting(limit), String(limit));
        }
        const levels = fitting(10_000_000);
        const pages = storedJsonPages(deep, levels, { pageCodeUnits: 65536, pageBreaks: 1024, maxCodeUnits: 10_000_000 })!;
        const shown = whole(pages);
        assert.strictEqual(shown.length, deep.length + 2 * levels * (levels + 1));
        const indent = (depth: number) => ' '.repeat(2 * depth);
        const opening = Array.from({ length: levels }, (_, depth) => '[\n' + indent(depth + 1)).join('');
        const closing = Array.from({ length: levels }, (_, depth) => '\n' + indent(levels - 1 - depth) + ']').join('');
        assert.ok(shown === opening + '['.repeat(100000 - levels) + ' 1 ' + ']'.repeat(100000 - levels) + closing);
    });
});
