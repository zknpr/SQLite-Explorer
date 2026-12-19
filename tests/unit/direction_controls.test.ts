import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    holdsDirectionControl,
    readBackDirectionControls,
    writeOutDirectionControls,
    writeOutTypedDirectionControls
} from '../../core/ui/modules/direction-controls.js';

const CONTROLS = [
    '\u061C', '\u070F', '\u200E', '\u200F',
    '\u202A', '\u202B', '\u202C', '\u202D', '\u202E',
    '\u2066', '\u2067', '\u2068', '\u2069'
];
// The written-out form is made of these, so texts built from them reach every
// case of the reading back: brackets, look-alikes, lower case, near misses.
const ALPHABET = [...CONTROLS, '\u27E6', '\u27E7', 'U', 'u', '+', '2', '0', '6', '1', 'C', 'E', 'F', 'a', ' ', '\n', '-', '/', '*', "'", '"', '[', ']', '\u05D0', '\u202F'];

describe('direction controls written out in the view editor', () => {
    it('reads back every text as it was before it was written out', () => {
        let seed = 0x5eed;
        const next = (n: number) => {
            seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
            return seed % n;
        };
        for (let i = 0; i < 100_000; i++) {
            let text = '';
            for (let length = next(16); length > 0; length--) text += ALPHABET[next(ALPHABET.length)];
            const shown = writeOutDirectionControls(text);
            assert.equal(readBackDirectionControls(shown), text, JSON.stringify(text));
            assert.equal(holdsDirectionControl(shown), false, JSON.stringify(text));
        }
    });

    it('writes each control out with its code point, and the bracket twice', () => {
        for (const control of CONTROLS) {
            const code = control.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0');
            assert.equal(writeOutDirectionControls(`a${control}b`), `a\u27E6U+${code}\u27E7b`);
        }
        assert.equal(writeOutDirectionControls('\u27E6'), '\u27E6\u27E6');
        // Characters outside the set stay as they are.
        assert.equal(writeOutDirectionControls('\u202F\u2060\u05D0[x]'), '\u202F\u2060\u05D0[x]');
    });

    it('starts and ends no comment, string or quoted name that the text does not', () => {
        // Comment and string boundaries are made of - / * ' " ` [ ], and the
        // written-out form holds none of them.
        for (const control of CONTROLS) {
            assert.doesNotMatch(writeOutDirectionControls(control), /[-/*'"`[\]]/);
        }
    });

    it('writes out typed controls and leaves a typed bracket as typed', () => {
        assert.equal(writeOutTypedDirectionControls('\u27E6 \u202E'), '\u27E6 \u27E6U+202E\u27E7');
        // A bracket that starts neither form reads back as typed.
        assert.equal(readBackDirectionControls('\u27E6 \u27E6U+202E\u27E7 \u27E6u+202e\u27E7 \u27E6U+0041\u27E7'), '\u27E6 \u202E \u27E6u+202e\u27E7 \u27E6U+0041\u27E7');
    });
});
