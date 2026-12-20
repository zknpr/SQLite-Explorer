/**
 * Indented JSON for the cell preview and the inspector
 *
 * The cell preview writes its text into an editable field, so its indented
 * text stays within 16 times the text it was parsed from, counted without
 * whitespace (and at least 4M code units, or the length of the text it starts
 * from). Indenting ordinary JSON adds well under that; nesting is what can
 * add far more. The inspector shows one page at a time, so it builds only the
 * page it shows. When the whole value does not fit, both indent the outer
 * levels of the stored text and show deeper containers as stored, which
 * costs one pass over the text and nothing for each level.
 */

const MAX_INDENTED_GROWTH = 16;
const MIN_INDENTED_CODE_UNITS = 4 * 1024 * 1024;

// The line breaks the inspector's pages count (CR LF counts as one). Text
// JSON.stringify writes holds only LF, U+0085, U+2028 and U+2029 of them; text
// shown as stored can hold CR and CR LF in its whitespace.
const LINE_BREAK = /[\n\v\f\r\u0085\u2028\u2029]/g;

/**
 * Text written a piece at a time: lead, then that many spaces, then tail.
 * Subclasses set the pieces in step() and set done after the last one.
 */
class PieceCursor {
    piece(lead, spaces = 0, tail = '') {
        this.lead = lead;
        this.spaces = spaces;
        this.tail = tail;
        this.at = 0;
    }

    /** The next length code units of the text, or fewer at its end. */
    read(length) {
        const parts = [];
        let remaining = length;
        while (remaining > 0) {
            const leadEnd = this.lead.length;
            const spacesEnd = leadEnd + this.spaces;
            if (this.at === spacesEnd + this.tail.length) {
                if (this.done) break;
                this.step();
                continue;
            }
            let part;
            if (this.at < leadEnd) {
                part = this.lead.slice(this.at, this.at + remaining);
            } else if (this.at < spacesEnd) {
                part = ' '.repeat(Math.min(remaining, spacesEnd - this.at));
            } else {
                part = this.tail.slice(this.at - spacesEnd, this.at - spacesEnd + remaining);
            }
            parts.push(part);
            this.at += part.length;
            remaining -= part.length;
        }
        return parts.join('');
    }
}

/**
 * The text JSON.stringify(value, null, 2) writes, walked a piece at a time
 * without being built. Containers nested indentLevels or more levels deep are
 * written as JSON.stringify(value) writes them, without indentation. value
 * must come from JSON.parse: null, booleans, numbers, strings, arrays and
 * plain objects.
 */
class JsonTextCursor extends PieceCursor {
    constructor(value, indentLevels = Infinity) {
        super();
        this.indentLevels = indentLevels;
        // The containers being written, innermost first. A frame is replaced,
        // never changed, so a saved position stays valid after the walk goes on.
        this.open = null;
        this.value = value;
        this.hasValue = true;
        // The piece being written: lead, then that many spaces, then tail. at
        // counts the code units of the piece already passed.
        this.lead = '';
        this.spaces = 0;
        this.tail = '';
        this.at = 0;
        this.done = false;
    }

    /** Moves to the next piece, or sets done after the last one. */
    step() {
        if (this.hasValue) {
            const value = this.value;
            this.hasValue = false;
            this.value = undefined;
            if (value === null || typeof value !== 'object') {
                // Scalars are written as JSON.stringify writes them alone:
                // non-finite numbers as null, lone surrogates escaped.
                this.piece(JSON.stringify(value));
                return;
            }
            const keys = Array.isArray(value) ? null : Object.keys(value);
            const count = keys ? keys.length : value.length;
            if (count === 0) {
                this.piece(keys ? '{}' : '[]');
                return;
            }
            const depth = this.open ? this.open.depth + 1 : 0;
            this.open = { parent: this.open, container: value, keys, count, index: 0, depth };
            this.piece(keys ? '{' : '[');
            return;
        }
        const frame = this.open;
        if (!frame) {
            this.piece('');
            this.done = true;
            return;
        }
        const { container, keys, count, index, depth } = frame;
        const indented = depth < this.indentLevels;
        if (index < count) {
            this.open = { ...frame, index: index + 1 };
            const key = keys ? keys[index] : null;
            this.value = keys ? container[key] : container[index];
            this.hasValue = true;
            const comma = index === 0 ? '' : ',';
            const name = keys ? JSON.stringify(key) + (indented ? ': ' : ':') : '';
            // A line break and an indent of depth + 1 levels before each entry.
            if (indented) this.piece(comma + '\n', 2 * (depth + 1), name);
            else this.piece(comma + name);
            return;
        }
        this.open = frame.parent;
        const close = keys ? '}' : ']';
        // A line break and an indent of depth levels before the close.
        if (indented) this.piece('\n', 2 * depth, close);
        else this.piece(close);
    }

    /** The cursor's position, for restore(). */
    save() {
        const { open, value, hasValue, lead, spaces, tail, at, done } = this;
        return { open, value, hasValue, lead, spaces, tail, at, done };
    }

    restore(position) {
        Object.assign(this, position);
    }
}

// Characters JSON allows between tokens.
const isJsonSpace = unit => unit === 0x20 || unit === 0x0A || unit === 0x0D || unit === 0x09;

function skipJsonSpace(text, position) {
    while (position < text.length && isJsonSpace(text.charCodeAt(position))) position++;
    return position;
}

// The end of the string token that starts at position (its opening quote).
function jsonStringEnd(text, position) {
    for (position++; text.charCodeAt(position) !== 0x22; position++) {
        if (text.charCodeAt(position) === 0x5C) position++;
    }
    return position + 1;
}

// The end of the number, true, false or null that starts at position.
function jsonScalarEnd(text, position) {
    for (; position < text.length; position++) {
        const unit = text.charCodeAt(position);
        if (unit === 0x2C || unit === 0x5D || unit === 0x7D || unit === 0x3A || isJsonSpace(unit)) break;
    }
    return position;
}

// The end of the array or object that starts at position.
function jsonContainerEnd(text, position) {
    let depth = 0;
    for (; ; position++) {
        const unit = text.charCodeAt(position);
        if (unit === 0x22) position = jsonStringEnd(text, position) - 1;
        else if (unit === 0x5B || unit === 0x7B) depth++;
        else if ((unit === 0x5D || unit === 0x7D) && --depth === 0) return position + 1;
    }
}

/**
 * Stored JSON text with the containers less than indentLevels levels deep
 * indented as JSON.stringify(value, null, 2) indents them, their tokens as
 * stored, and every container nested indentLevels or more levels deep shown
 * as stored, whitespace included. The text must be valid JSON. The cursor
 * keeps no more than an offset and a depth, whatever the nesting.
 */
class StoredJsonCursor extends PieceCursor {
    constructor(text, indentLevels) {
        super();
        this.text = text;
        this.indentLevels = indentLevels;
        this.position = 0;
        this.depth = 0;
        this.lead = '';
        this.spaces = 0;
        this.tail = '';
        this.at = 0;
        this.done = false;
    }

    /** Moves to the next piece, or sets done after the last one. */
    step() {
        const text = this.text;
        // Only text outside the containers shown as stored is stepped through,
        // so whitespace here is always between indented tokens.
        const start = skipJsonSpace(text, this.position);
        if (start >= text.length) {
            this.position = start;
            this.piece('');
            this.done = true;
            return;
        }
        const unit = text.charCodeAt(start);
        let end = start + 1;
        if (unit === 0x5B || unit === 0x7B) {
            if (this.depth >= this.indentLevels) {
                end = jsonContainerEnd(text, start);
                this.piece(text.slice(start, end));
            } else {
                const after = skipJsonSpace(text, start + 1);
                const close = unit === 0x5B ? ']' : '}';
                if (text[after] === close) {
                    end = after + 1;
                    this.piece(unit === 0x5B ? '[]' : '{}');
                } else {
                    // A line break and an indent of depth + 1 levels before the first entry.
                    this.depth++;
                    this.piece(text[start] + '\n', 2 * this.depth);
                }
            }
        } else if (unit === 0x5D || unit === 0x7D) {
            // A line break and an indent of depth levels before the close.
            this.depth--;
            this.piece('\n', 2 * this.depth, text[start]);
        } else if (unit === 0x2C) {
            this.piece(',\n', 2 * this.depth);
        } else if (unit === 0x3A) {
            this.piece(': ');
        } else {
            end = unit === 0x22 ? jsonStringEnd(text, start) : jsonScalarEnd(text, start);
            this.piece(text.slice(start, end));
        }
        this.position = end;
    }

    /** The cursor's position, for restore(). */
    save() {
        const { position, depth, lead, spaces, tail, at, done } = this;
        return { position, depth, lead, spaces, tail, at, done };
    }

    restore(position) {
        Object.assign(this, position);
    }
}

/**
 * How many outer levels of stored JSON text StoredJsonCursor can indent
 * within maxCodeUnits (Infinity for every level), or null when even the text
 * shown as stored, without the whitespace outside its containers, is longer.
 * One pass over the text, counting for each depth what indenting its
 * containers adds and what whitespace it drops, into arrays sized before the
 * pass: indenting the containers of depth d adds at least 4d + 4 code units,
 * so no more than about the square root of maxCodeUnits levels can fit.
 */
export function storedJsonIndentLevels(text, maxCodeUnits) {
    return storedJsonIndent(text, maxCodeUnits)?.levels ?? null;
}

/** storedJsonIndentLevels, with the length of the text written that way: { levels, length }. */
function storedJsonIndent(text, maxCodeUnits) {
    const counted = Math.ceil(Math.sqrt(maxCodeUnits / 2)) + 2;
    const entries = new Float64Array(counted);
    const keys = new Float64Array(counted);
    const filled = new Float64Array(counted);
    const spaces = new Float64Array(counted + 1);
    let depth = 0;
    let deepest = 0;
    // The last token opened a container whose first entry has not been seen.
    let opened = false;
    for (let position = 0; position < text.length; position++) {
        const unit = text.charCodeAt(position);
        if (isJsonSpace(unit)) {
            if (depth <= counted) spaces[depth]++;
            continue;
        }
        if (unit === 0x5D || unit === 0x7D) {
            opened = false;
            depth--;
            continue;
        }
        if (unit === 0x2C) {
            if (depth <= counted) entries[depth - 1]++;
            continue;
        }
        if (unit === 0x3A) {
            if (depth <= counted) keys[depth - 1]++;
            continue;
        }
        // The first token of an entry.
        if (opened) {
            if (depth <= counted) {
                filled[depth - 1]++;
                entries[depth - 1]++;
            }
            opened = false;
        }
        if (unit === 0x5B || unit === 0x7B) {
            depth++;
            if (depth > deepest) deepest = depth;
            opened = true;
        } else {
            position = (unit === 0x22 ? jsonStringEnd(text, position) : jsonScalarEnd(text, position)) - 1;
        }
    }
    let length = text.length - spaces[0];
    if (length > maxCodeUnits) return null;
    for (let levels = 0; levels < deepest; levels++) {
        if (levels >= counted) return { levels, length };
        // A line break and an indent of levels + 1 before each entry, a space
        // after each key's colon, and a line break and an indent of levels
        // before each close; the stored whitespace between them goes.
        const next = length + entries[levels] * (2 * levels + 3) + keys[levels] + filled[levels] * (2 * levels + 1) - spaces[levels + 1];
        if (next > maxCodeUnits) return { levels, length };
        length = next;
    }
    return { levels: Infinity, length };
}

/** The length of stored JSON text without its insignificant whitespace. */
function compactStoredLength(text) {
    let whitespace = 0;
    for (let position = 0; position < text.length; position++) {
        const unit = text.charCodeAt(position);
        if (unit === 0x22) position = jsonStringEnd(text, position) - 1;
        else if (isJsonSpace(unit)) whitespace++;
    }
    return text.length - whitespace;
}

/**
 * Stored JSON text with only its insignificant whitespace removed: the text
 * JSON.stringify writes for the value parsed from it, up to how numbers and
 * escapes are spelled. The text must be valid JSON.
 */
export function compactStoredJson(text) {
    const parts = [];
    let from = 0;
    for (let position = 0; position < text.length; position++) {
        const unit = text.charCodeAt(position);
        if (unit === 0x22) {
            position = jsonStringEnd(text, position) - 1;
        } else if (isJsonSpace(unit)) {
            if (position > from) parts.push(text.slice(from, position));
            from = skipJsonSpace(text, position);
            position = from - 1;
        }
    }
    parts.push(text.slice(from));
    return parts.join('');
}

/**
 * JSON.stringify(value, null, 2) for a value JSON.parse read from text, which
 * was written from sourceLength code units of text: kept within 16 times that
 * length or the length of text without its whitespace, whichever is less (and
 * at least 4M code units, or sourceLength itself). When the whole value does
 * not fit, the outer levels of text that fit are indented and deeper
 * containers are shown as stored ({ asStored: true }). Returns
 * { text, levels }, where levels is Infinity when every level is indented, or
 * null when not even the outermost level fits.
 */
export function indentJson(value, sourceLength, text) {
    // Whitespace does not count toward the growth: text that was indented here
    // and then edited is held to the bound of the same value written
    // compactly. Text already that long is always within it, so formatting
    // never has to shorten what the field holds.
    const source = Math.min(sourceLength, compactStoredLength(text));
    const limit = Math.max(sourceLength, MIN_INDENTED_CODE_UNITS, MAX_INDENTED_GROWTH * source);
    // The stored text decides first, in one pass with arrays sized by the
    // limit: only a value whose every level fits is walked, so its nesting is
    // bounded by the limit too.
    const stored = storedJsonIndent(text, limit);
    if (stored === null || stored.levels === 0) return null;
    if (stored.levels === Infinity) return indentMeasured(value, measureJson(value), limit);
    return { text: new StoredJsonCursor(text, stored.levels).read(stored.length), levels: stored.levels, asStored: true };
}

/**
 * JSON.stringify(value) for a value JSON.parse read from text. A value nested
 * deeper than the engine's writer can recurse is written from the text
 * instead, with its whitespace removed: that takes one pass over the text and
 * nothing for each level.
 */
export function compactJson(value, text) {
    try {
        return JSON.stringify(value);
    } catch {
        return compactStoredJson(text);
    }
}

/** indentJson with an explicit limit in code units. */
export function indentJsonWithin(value, maxCodeUnits) {
    return indentMeasured(value, measureJson(value), maxCodeUnits);
}

/**
 * The length of value written without indentation, and for each depth the
 * code units that indenting its containers adds. Counted with a stack of its
 * own rather than by recursion, whatever the nesting.
 */
function measureJson(value) {
    let length = 0;
    const added = [];
    const open = [];
    let next = value;
    for (;;) {
        if (next !== null && typeof next === 'object') {
            const keys = Array.isArray(next) ? null : Object.keys(next);
            const count = keys ? keys.length : next.length;
            const depth = open.length;
            // The brackets and the commas between entries.
            length += count === 0 ? 2 : count + 1;
            if (count > 0) {
                // A line break and an indent of depth + 1 levels before each
                // entry, a space after each key's colon, and a line break and
                // an indent of depth levels before the close.
                added[depth] = (added[depth] ?? 0) + count * (2 * depth + 3) + (keys ? count : 0) + 2 * depth + 1;
                open.push({ container: next, keys, count, index: 0 });
            }
        } else {
            length += JSON.stringify(next).length;
        }

        let frame = open[open.length - 1];
        while (frame && frame.index === frame.count) {
            open.pop();
            frame = open[open.length - 1];
        }
        if (!frame) break;
        const index = frame.index++;
        if (frame.keys) {
            const key = frame.keys[index];
            // The quoted key and a colon.
            length += JSON.stringify(key).length + 1;
            next = frame.container[key];
        } else {
            next = frame.container[index];
        }
    }
    return { length, added };
}

function indentMeasured(value, { length, added }, maxCodeUnits) {
    if (length > maxCodeUnits) return null;
    let levels = 0;
    while (levels < added.length && length + added[levels] <= maxCodeUnits) length += added[levels++];
    if (levels === added.length) {
        // Every level fits: the engine's own writer is faster. It recurses,
        // so nesting deeper than its stack takes the cursor instead.
        try {
            return { text: JSON.stringify(value, null, 2), levels: Infinity };
        } catch {
            levels = Infinity;
        }
    }
    return { text: new JsonTextCursor(value, levels).read(length), levels };
}

/**
 * The pages of JSON.stringify(value, null, 2), cut where the inspector cuts
 * text: at pageCodeUnits code units, one unit earlier rather than between the
 * two halves of a surrogate pair, or right after the pageBreaks-th line break,
 * whichever comes first. With indentLevels, containers nested that many levels
 * deep or more are written on one line. The text is never built whole: the
 * pages are found by one walk that writes nothing, and page(index) writes only
 * that page. Returns null when the text would be longer than maxCodeUnits.
 */
export function indentedJsonPages(value, { pageCodeUnits, pageBreaks, maxCodeUnits, indentLevels = Infinity }) {
    return cursorPages(new JsonTextCursor(value, indentLevels), { pageCodeUnits, pageBreaks, maxCodeUnits });
}

/**
 * The pages of stored JSON text as StoredJsonCursor writes it, cut as
 * indentedJsonPages cuts them: containers less than indentLevels deep
 * indented, deeper ones shown as stored. Returns null past maxCodeUnits.
 */
export function storedJsonPages(text, indentLevels, { pageCodeUnits, pageBreaks, maxCodeUnits }) {
    return cursorPages(new StoredJsonCursor(text, indentLevels), { pageCodeUnits, pageBreaks, maxCodeUnits });
}

function cursorPages(cursor, { pageCodeUnits, pageBreaks, maxCodeUnits }) {
    const starts = [0];
    const positions = [cursor.save()];
    let position = 0;
    let pageStart = 0;
    let end = pageCodeUnits;
    let breaks = 0;
    // The next line break at or after breakFrom in breakText, or -1 for none.
    let breakText = null;
    let breakFrom = 0;
    let breakAt = -1;
    const nextBreak = (text, from) => {
        if (text !== breakText || from < breakFrom || (breakAt !== -1 && breakAt < from)) {
            LINE_BREAK.lastIndex = from;
            breakAt = LINE_BREAK.exec(text)?.index ?? -1;
            breakText = text;
            breakFrom = from;
        }
        return breakAt === -1 ? text.length : breakAt;
    };
    // Passes text from offset start up to the page end, through the next
    // line break, or to its own end, whichever comes first.
    const pass = (text, start) => {
        let stop = Math.min(text.length, start + end - position);
        // Neither a surrogate pair nor CR LF is split between two pages. Each
        // piece ends and starts with an ASCII character, so neither is split
        // between two pieces either.
        if (stop < text.length && end === pageStart + pageCodeUnits) {
            const last = text.charCodeAt(stop - 1);
            const following = text.charCodeAt(stop);
            if ((last >= 0xD800 && last <= 0xDBFF && following >= 0xDC00 && following <= 0xDFFF)
                || (last === 13 && following === 10)) {
                stop--;
                end--;
            }
        }
        const lineBreak = nextBreak(text, start);
        if (lineBreak < stop) {
            const crlf = text.charCodeAt(lineBreak) === 13 && text.charCodeAt(lineBreak + 1) === 10;
            const passed = lineBreak + (crlf ? 2 : 1) - start;
            position += passed;
            cursor.at += passed;
            if (++breaks === pageBreaks) end = position;
            return;
        }
        position += stop - start;
        cursor.at += stop - start;
    };

    for (;;) {
        const leadEnd = cursor.lead.length;
        const spacesEnd = leadEnd + cursor.spaces;
        if (cursor.at === spacesEnd + cursor.tail.length) {
            cursor.step();
            if (cursor.done) break;
            continue;
        }
        if (position === end) {
            starts.push(position);
            positions.push(cursor.save());
            pageStart = position;
            end = position + pageCodeUnits;
            breaks = 0;
        }
        if (cursor.at < leadEnd) {
            pass(cursor.lead, cursor.at);
        } else if (cursor.at < spacesEnd) {
            const passed = Math.min(spacesEnd - cursor.at, end - position);
            position += passed;
            cursor.at += passed;
        } else {
            pass(cursor.tail, cursor.at - spacesEnd);
        }
        if (position > maxCodeUnits) return null;
    }

    const total = position;
    return {
        count: starts.length,
        length: total,
        page(index) {
            cursor.restore(positions[index]);
            return cursor.read((starts[index + 1] ?? total) - starts[index]);
        }
    };
}
