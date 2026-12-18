/**
 * The view editor is a textarea, which draws bidirectional controls and
 * direction marks as nothing and applies them: a line can be drawn in another
 * order than SQLite reads it. The editor's text holds each of these
 * characters written out as ⟦U+XXXX⟧ instead (those VS Code's editor writes
 * out as [U+XXXX], and U+070F, which is drawn as nothing as well), and the
 * text read back from the editor has the characters again.
 *
 * ⟦ is written twice, so readBackDirectionControls(writeOutDirectionControls(t))
 * is t for every text. ⟦, ⟧, U, + and hex digits start or end no comment,
 * string or quoted name, so the written-out text has the same ones as the text.
 * A ⟦ typed into the editor that starts neither form is read back as typed.
 */

const OPEN = '\u27E6';
const CLOSE = '\u27E7';
const CONTROLS = '\u061C\u070F\u200E\u200F\u202A-\u202E\u2066-\u2069';
const CONTROL = new RegExp(`[${CONTROLS}]`, 'g');
const CONTROL_OR_OPEN = new RegExp(`[${CONTROLS}${OPEN}]`, 'g');
const HAS_CONTROL = new RegExp(`[${CONTROLS}]`);
const WRITTEN = new RegExp(`${OPEN}(?:(${OPEN})|U\\+(061C|070F|200E|200F|202[A-E]|206[6-9])${CLOSE})`, 'g');

function writtenOut(character) {
    return `${OPEN}U+${character.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}${CLOSE}`;
}

/** The text as the editor shows it. */
export function writeOutDirectionControls(text) {
    return text.replace(CONTROL_OR_OPEN, character => character === OPEN ? OPEN + OPEN : writtenOut(character));
}

/** Whether text holds a character the editor writes out. */
export function holdsDirectionControl(text) {
    return HAS_CONTROL.test(text);
}

/**
 * Text typed or pasted into the editor, with each such character written
 * out; a ⟦ typed there stays as typed.
 */
export function writeOutTypedDirectionControls(text) {
    return text.replace(CONTROL, writtenOut);
}

/** The text the editor shows, as it is stored. */
export function readBackDirectionControls(text) {
    return text.replace(WRITTEN, (_written, open, code) => open ?? String.fromCharCode(parseInt(code, 16)));
}
