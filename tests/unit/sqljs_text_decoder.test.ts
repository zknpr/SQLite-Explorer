import './vscode_mock_setup'; // Must be first

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { startKeepingByteOrderMarks } from '../../src/core/sqljs-text-decoder';

const marked = new Uint8Array([0xEF, 0xBB, 0xBF, 0x78]);

describe('starting sql.js with a decoder that keeps a leading U+FEFF', () => {
    it('gives the start a decoder that keeps it, and the scope its own decoder back', () => {
        const scope = { TextDecoder } as unknown as typeof globalThis;
        const made = startKeepingByteOrderMarks(scope, () => new scope.TextDecoder());
        assert.equal(made.decode(marked), '\uFEFFx');
        assert.equal(scope.TextDecoder, TextDecoder);
        assert.equal(new scope.TextDecoder().decode(marked), 'x');
        // The start's own options stay.
        const fatal = startKeepingByteOrderMarks(scope, () => new scope.TextDecoder('utf-8', { fatal: true }));
        assert.throws(() => fatal.decode(new Uint8Array([0xFF])));
    });

    it('replaces a decoder the scope holds without letting it be written', () => {
        const scope = {} as typeof globalThis;
        Object.defineProperty(scope, 'TextDecoder', { value: TextDecoder, writable: false, configurable: true, enumerable: false });
        const made = startKeepingByteOrderMarks(scope, () => new scope.TextDecoder());
        assert.equal(made.decode(marked), '\uFEFFx');
        assert.deepEqual(Object.getOwnPropertyDescriptor(scope, 'TextDecoder'),
            { value: TextDecoder, writable: false, configurable: true, enumerable: false });
    });

    it('puts the scope\'s decoder back when the start throws', () => {
        const scope = { TextDecoder } as unknown as typeof globalThis;
        assert.throws(() => startKeepingByteOrderMarks(scope, () => { throw new Error('start failed'); }), /start failed/);
        assert.equal(scope.TextDecoder, TextDecoder);
    });

    it('holds for the hosts the engines run in: TextDecoder is a configurable property there', () => {
        assert.equal(Object.getOwnPropertyDescriptor(globalThis, 'TextDecoder')?.configurable, true);
    });
});
