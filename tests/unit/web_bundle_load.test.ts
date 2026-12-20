import './vscode_mock_setup';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, it } from 'node:test';

/**
 * VS Code for the Web runs the extension in a page that is not cross-origin
 * isolated, where SharedArrayBuffer is not defined. The browser bundle, and
 * every module it takes in, must load without it and without Atomics, and the
 * extension must activate there. A module may use them only in code that runs
 * in Node or where it has checked that they are there.
 */

const root = path.resolve(__dirname, '..', '..');
const bundlePath = path.join(root, 'out', 'extension-browser.js');
const rebuild = `run this to build it: cd '${root}' && node scripts/build.mjs`;
const unbuilt = fs.existsSync(bundlePath) ? false : `out/extension-browser.js is not built; ${rebuild}`;

/** The newest TypeScript file under `directory`. */
function newestSource(directory: string): { file: string; mtimeMs: number } {
    let newest = { file: directory, mtimeMs: 0 };
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        const candidate = entry.isDirectory()
            ? newestSource(full)
            : entry.name.endsWith('.ts') ? { file: full, mtimeMs: fs.statSync(full).mtimeMs } : newest;
        if (candidate.mtimeMs > newest.mtimeMs) newest = candidate;
    }
    return newest;
}
const newest = newestSource(path.join(root, 'src'));
const stale = unbuilt === false && fs.statSync(bundlePath).mtimeMs < newest.mtimeMs
    ? `out/extension-browser.js is older than ${path.relative(root, newest.file)}; ${rebuild}`
    : false;

/** What anything below gives for `key`: not a promise, an empty string as a primitive, otherwise the same again. */
const member = (key: string | symbol): unknown => (key === 'then' ? undefined : key === Symbol.toPrimitive ? () => '' : anything());
/** The prototype of anything: the bundle copies a module's own names and reaches the rest through it. */
const inherited = new Proxy({}, { get: (_target, key) => member(key) });
/** Anything VS Code's API or an extension's context is asked for: callable, constructible, and made of the same. */
function anything(): unknown {
    return new Proxy(function () { /* stands in for any API */ }, {
        get: (_target, key) => member(key),
        apply: () => anything(),
        construct: () => anything() as object,
        getPrototypeOf: () => inherited
    });
}

/** A context with what a web worker has, and neither SharedArrayBuffer nor Atomics. */
function webContext(): vm.Context {
    const given: Record<string, unknown> = {};
    for (const name of ['console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'TextEncoder', 'TextDecoder',
        'URL', 'URLSearchParams', 'crypto', 'performance', 'atob', 'btoa', 'structuredClone', 'AbortController', 'AbortSignal', 'Event',
        'EventTarget', 'MessageChannel', 'Blob', 'navigator', 'fetch', 'Request', 'Response', 'Headers']) {
        given[name] = (globalThis as Record<string, unknown>)[name];
    }
    const context = vm.createContext(given);
    vm.runInContext('globalThis.self = globalThis; delete globalThis.SharedArrayBuffer; delete globalThis.Atomics;', context);
    assert.equal(vm.runInContext('typeof SharedArrayBuffer + typeof Atomics', context), 'undefinedundefined');
    return context;
}

const sharedMemory = /SharedArrayBuffer|Atomics/;

describe('the browser bundle where SharedArrayBuffer is not defined', { skip: process.env.CI ? false : unbuilt }, () => {
    it('is tested against a built bundle no older than the sources it may take in', () => {
        assert.equal(unbuilt, false);
        assert.equal(stale, false);
    });

    it('loads, and activates without touching SharedArrayBuffer or Atomics', async () => {
        const context = webContext();
        const wrapped = vm.runInContext(`(function (exports, require, module, __filename, __dirname) {${fs.readFileSync(bundlePath, 'utf8')}\n})`, context, { filename: bundlePath }) as
            (exports: object, require: (id: string) => unknown, module: { exports: Record<string, unknown> }, filename: string, dirname: string) => void;
        const vscode = anything();
        const required: string[] = [];
        const module = { exports: {} as Record<string, unknown> };
        wrapped(module.exports, (id: string) => {
            required.push(id);
            if (id === 'vscode') return vscode;
            throw new Error(`${id} is not there in the browser`);
        }, module, bundlePath, path.dirname(bundlePath));
        assert.equal(typeof module.exports.activate, 'function');
        const activated = await Promise.resolve().then(() => (module.exports.activate as (context: unknown) => unknown)(anything())).then(() => undefined, (error: unknown) => error);
        assert.doesNotMatch(String((activated as Error | undefined)?.stack ?? activated ?? ''), sharedMemory);
        assert.equal(activated, undefined, String((activated as Error | undefined)?.stack ?? activated));
    });
});

describe('heldLocks where SharedArrayBuffer and Atomics are not defined', () => {
    it('loads, and takes no table from what it cannot check is one', () => {
        const names = ['SharedArrayBuffer', 'Atomics'] as const;
        const saved = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)!] as const);
        const modulePath = require.resolve('../../src/heldLocks');
        const cached = require.cache[modulePath];
        delete require.cache[modulePath];
        for (const name of names) delete (globalThis as Record<string, unknown>)[name];
        try {
            const fresh = require('../../src/heldLocks') as typeof import('../../src/heldLocks');
            fresh.adoptLockTable({ buffer: new ArrayBuffer(8), part: 1 });
            assert.equal(fresh.keptOpen(), 0);
        } finally {
            for (const [name, descriptor] of saved) Object.defineProperty(globalThis, name, descriptor);
            if (cached) require.cache[modulePath] = cached;
            else delete require.cache[modulePath];
        }
    });
});
