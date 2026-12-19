import './vscode_mock_setup';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { getUriParts, doTry, themeToCss, uiKindToString, generateDatabaseDocumentKey } from '../../src/helpers';
import * as vsc from 'vscode';

describe('getUriParts', () => {
  it('should parse simple file path string', () => {
    const parts = getUriParts('/home/user/test.txt');
    assert.strictEqual(parts.dirname, '/home/user/');
    assert.strictEqual(parts.filename, 'test.txt');
    assert.strictEqual(parts.basename, 'test');
    assert.strictEqual(parts.extname, '.txt');
  });

  it('should parse simple file path URI', () => {
    const uri = vsc.Uri.file('/home/user/test.txt');
    const parts = getUriParts(uri);
    assert.strictEqual(parts.dirname, 'file:///home/user/'); // Regex matches from uri.toString() which returns file://...
    assert.strictEqual(parts.filename, 'test.txt');
    assert.strictEqual(parts.basename, 'test');
    assert.strictEqual(parts.extname, '.txt');
  });

  it('should parse file without extension', () => {
    const parts = getUriParts('/home/user/makefile');
    assert.strictEqual(parts.dirname, '/home/user/');
    assert.strictEqual(parts.filename, 'makefile');
    assert.strictEqual(parts.basename, 'makefile');
    assert.strictEqual(parts.extname, '');
  });

  it('should parse file in root', () => {
    const parts = getUriParts('/config.json');
    assert.strictEqual(parts.dirname, '/');
    assert.strictEqual(parts.filename, 'config.json');
    assert.strictEqual(parts.basename, 'config');
    assert.strictEqual(parts.extname, '.json');
  });

  it('should parse just filename', () => {
      const parts = getUriParts('notes.md');
      assert.strictEqual(parts.dirname, '');
      assert.strictEqual(parts.filename, 'notes.md');
      assert.strictEqual(parts.basename, 'notes');
      assert.strictEqual(parts.extname, '.md');
  });

  it('should handle special characters and decoding', () => {
    // We use string input to test decodeURIComponent logic independently of vsc.Uri mock
    const parts = getUriParts('/path/to/file%20name.txt');
    assert.strictEqual(parts.dirname, '/path/to/');
    assert.strictEqual(parts.filename, 'file name.txt');
    assert.strictEqual(parts.basename, 'file name');
    assert.strictEqual(parts.extname, '.txt');
  });

  it('should parse empty string', () => {
    const parts = getUriParts('');
    assert.strictEqual(parts.dirname, '');
    assert.strictEqual(parts.filename, '');
    assert.strictEqual(parts.basename, '');
    assert.strictEqual(parts.extname, '');
  });

  it('should parse file with multiple extensions', () => {
    const parts = getUriParts('archive.tar.gz');
    assert.strictEqual(parts.dirname, '');
    assert.strictEqual(parts.filename, 'archive.tar.gz');
    assert.strictEqual(parts.basename, 'archive.tar');
    assert.strictEqual(parts.extname, '.gz');
  });

  it('should parse dotfile', () => {
    const parts = getUriParts('.gitignore');
    assert.strictEqual(parts.dirname, '');
    assert.strictEqual(parts.filename, '.gitignore');
    assert.strictEqual(parts.basename, '');
    assert.strictEqual(parts.extname, '.gitignore');
  });

  it('should parse directory path without file', () => {
    const parts = getUriParts('dirname/');
    assert.strictEqual(parts.dirname, 'dirname/');
    assert.strictEqual(parts.filename, '');
    assert.strictEqual(parts.basename, '');
    assert.strictEqual(parts.extname, '');
  });

  it('should parse path with dots in directory name', () => {
    const parts = getUriParts('dir.with.dots/file.txt');
    assert.strictEqual(parts.dirname, 'dir.with.dots/');
    assert.strictEqual(parts.filename, 'file.txt');
    assert.strictEqual(parts.basename, 'file');
    assert.strictEqual(parts.extname, '.txt');
  });
});

describe('themeToCss', () => {
  it('should return "dark" for Dark theme', () => {
    const theme = { kind: vsc.ColorThemeKind.Dark } as vsc.ColorTheme;
    assert.strictEqual(themeToCss(theme), 'dark');
  });

  it('should return "dark" for HighContrast theme', () => {
    const theme = { kind: vsc.ColorThemeKind.HighContrast } as vsc.ColorTheme;
    assert.strictEqual(themeToCss(theme), 'dark');
  });

  it('should return "light" for Light theme', () => {
    const theme = { kind: vsc.ColorThemeKind.Light } as vsc.ColorTheme;
    assert.strictEqual(themeToCss(theme), 'light');
  });

  it('should return "light" for HighContrastLight theme', () => {
    const theme = { kind: vsc.ColorThemeKind.HighContrastLight } as vsc.ColorTheme;
    assert.strictEqual(themeToCss(theme), 'light');
  });

  it('should return undefined for an unknown theme kind', () => {
    const theme = { kind: 999 } as unknown as vsc.ColorTheme;
    assert.strictEqual(themeToCss(theme), undefined);
  });
});

describe('doTry', () => {
  let originalConsoleWarn: typeof console.warn;
  let warnMessages: unknown[][] = [];

  beforeEach(() => {
    originalConsoleWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnMessages.push(args);
    };
    warnMessages = [];
  });

  afterEach(() => {
    console.warn = originalConsoleWarn;
  });

  it('should return result on success', () => {
    assert.strictEqual(doTry(() => 42), 42);
    assert.strictEqual(warnMessages.length, 0);
  });

  it('should return result on success even if it is falsy', () => {
    assert.strictEqual(doTry(() => 0), 0);
    assert.strictEqual(doTry(() => ''), '');
    assert.strictEqual(doTry(() => false), false);
    assert.strictEqual(warnMessages.length, 0);
  });

  it('should return undefined and log warning on error', () => {
    const result = doTry(() => { throw new Error('test error'); });
    assert.strictEqual(result, undefined);
    assert.strictEqual(warnMessages.length, 1);
    assert.deepStrictEqual(warnMessages[0], ['[SQLite Explorer]', 'test error']);
  });

  it('should return undefined and log warning with context if onError is a string', () => {
    const result = doTry(() => { throw new Error('test error'); }, 'Context message');
    assert.strictEqual(result, undefined);
    assert.strictEqual(warnMessages.length, 1);
    assert.deepStrictEqual(warnMessages[0], ['[SQLite Explorer]', 'Context message: test error']);
  });

  it('should return undefined and use custom handler if onError is a function', () => {
    let handledError: unknown;
    const result = doTry(() => { throw new Error('test error'); }, (err) => { handledError = err; });
    assert.strictEqual(result, undefined);
    assert.strictEqual(warnMessages.length, 0);
    assert.ok(handledError instanceof Error);
    assert.strictEqual(handledError.message, 'test error');
  });

  it('should return undefined and log warning on string error', () => {
    const result = doTry(() => { throw 'string error'; });
    assert.strictEqual(result, undefined);
    assert.strictEqual(warnMessages.length, 1);
    assert.deepStrictEqual(warnMessages[0], ['[SQLite Explorer]', 'string error']);
  });

  it('should return undefined and log warning on null error', () => {
    const result = doTry(() => { throw null; });
    assert.strictEqual(result, undefined);
    assert.strictEqual(warnMessages.length, 1);
    assert.deepStrictEqual(warnMessages[0], ['[SQLite Explorer]', 'null']);
  });

  it('should return undefined and log warning on non-error object', () => {
    const result = doTry(() => { throw { toString: () => 'custom object error' }; });
    assert.strictEqual(result, undefined);
    assert.strictEqual(warnMessages.length, 1);
    assert.deepStrictEqual(warnMessages[0], ['[SQLite Explorer]', 'custom object error']);
  });
});

describe('uiKindToString', () => {
  it('should return "web" for Web UIKind', () => {
    assert.strictEqual(uiKindToString(vsc.UIKind.Web), 'web');
  });

  it('should return "desktop" for Desktop UIKind', () => {
    assert.strictEqual(uiKindToString(vsc.UIKind.Desktop), 'desktop');
  });
});

describe('maskCredentials', () => {
  const { maskCredentials } = require('../../src/helpers');

  it('leaves the credentials of a URI or a request out of error text', () => {
    assert.strictEqual(
      maskCredentials('GET https://user:pass@host.example/a/b.db?sig=abc&x=1 failed'),
      'GET https://***@host.example/a/b.db?*** failed'
    );
    assert.strictEqual(maskCredentials('Authorization: Bearer abcdef0123456789'), 'Authorization: Bearer ***');
    assert.strictEqual(maskCredentials('refused (api_key=s3cr3t, password=hunter2)'), 'refused (api_key=***, password=***)');
    assert.strictEqual(maskCredentials('jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2ln end'), 'jwt *** end');
    assert.strictEqual(maskCredentials('with ghp_abcdefghijklmnopqrstuvwxyz0123 here'), 'with *** here');
  });

  it('keeps ordinary error text as it is', () => {
    for (const text of [
      "EACCES: permission denied, open '/Users/someone/data/test.db'",
      'Unable to write file \'vscode-vfs://github/user/repo/test.db\' (NoPermissions (FileSystemError): token validation failed)',
      'ENOSPC: no space left on device, write 1048576 bytes at 4096',
      'The basic file 2024-11-05.db could not be read: database disk image is malformed',
      'A complete copy was kept as /Users/someone/Library/workspace-save-copies/3f2a9c0e.1733900000000.0b7d.tmp'
    ]) {
      assert.strictEqual(maskCredentials(text), text);
    }
  });
});

describe('maskSensitiveData', () => {
  const { maskSensitiveData } = require('../../src/helpers');

  it('should mask different formats of credit card numbers', () => {
    assert.strictEqual(maskSensitiveData("My CC is 1234-5678-9012-3456"), "My CC is ****-****-****-****");
    assert.strictEqual(maskSensitiveData("My CC is 1234567890123456"), "My CC is ****-****-****-****");
    assert.strictEqual(maskSensitiveData("My CC is 1234 5678 9012 3456"), "My CC is ****-****-****-****");
    assert.strictEqual(maskSensitiveData("Amex: 378282246310005"), "Amex: ****-****-****-****");
  });

  it('should mask different formats of SSN', () => {
    assert.strictEqual(maskSensitiveData("My SSN is 123-45-6789"), "My SSN is ***-**-****");
    assert.strictEqual(maskSensitiveData("My SSN is 123 45 6789"), "My SSN is ***-**-****");
    assert.strictEqual(maskSensitiveData("My SSN is 123456789"), "My SSN is ***-**-****");
  });
});

describe('generateDatabaseDocumentKey', () => {
  it('should generate a unique key for a document URI', async () => {
    const uri = vsc.Uri.file('/path/to/database.sqlite');
    const key = await generateDatabaseDocumentKey(uri);
    assert.match(key, /^database\.sqlite <[a-zA-Z0-9_-]+>$/);
  });

  it('should generate the same key for the same URI', async () => {
    const uri = vsc.Uri.file('/path/to/database.sqlite');
    const key1 = await generateDatabaseDocumentKey(uri);
    const key2 = await generateDatabaseDocumentKey(uri);
    assert.strictEqual(key1, key2);
  });

  it('preserves the legacy key for ordinary local file URIs', async () => {
    const uri = vsc.Uri.file('/path/to/database.sqlite');
    assert.strictEqual(
      await generateDatabaseDocumentKey(uri),
      'database.sqlite <k-mRCjwv>'
    );
  });

  it('should generate different keys for different URIs with the same filename', async () => {
    const uri1 = vsc.Uri.file('/path/to/database.sqlite');
    const uri2 = vsc.Uri.file('/another/path/database.sqlite');
    const key1 = await generateDatabaseDocumentKey(uri1);
    const key2 = await generateDatabaseDocumentKey(uri2);
    assert.notStrictEqual(key1, key2);
  });

  it('includes URI scheme and authority in the document identity', async () => {
    const makeUri = (scheme: string, authority: string) => ({
      scheme,
      authority,
      path: '/path/to/database.sqlite',
      query: '',
      fragment: '',
      fsPath: '/path/to/database.sqlite',
      toString: () => `${scheme}://${authority}/path/to/database.sqlite`
    }) as vsc.Uri;
    const local = makeUri('file', '');
    const remoteOne = makeUri('vscode-remote', 'ssh-remote+one');
    const remoteTwo = makeUri('vscode-remote', 'ssh-remote+two');

    const [localKey, remoteOneKey, remoteTwoKey] = await Promise.all([
      generateDatabaseDocumentKey(local),
      generateDatabaseDocumentKey(remoteOne),
      generateDatabaseDocumentKey(remoteTwo)
    ]);

    assert.notStrictEqual(localKey, remoteOneKey, 'scheme must affect the key');
    assert.notStrictEqual(remoteOneKey, remoteTwoKey, 'authority must affect the key');
  });

  it('includes query and fragment in non-file document identity', async () => {
    const makeUri = (query: string, fragment: string) => ({
      scheme: 'memfs',
      authority: 'host',
      path: '/path/to/database.sqlite',
      query,
      fragment,
      fsPath: '/path/to/database.sqlite',
      toString: () => `memfs://host/path/to/database.sqlite?${query}#${fragment}`
    }) as vsc.Uri;

    const resourceHash = async (uri: vsc.Uri) => (
      (await generateDatabaseDocumentKey(uri)).match(/<([^>]+)>$/)?.[1]
    );
    const base = await resourceHash(makeUri('rev=a', 'snapshot-a'));
    const differentQuery = await resourceHash(makeUri('rev=b', 'snapshot-a'));
    const differentFragment = await resourceHash(makeUri('rev=a', 'snapshot-b'));

    assert.notStrictEqual(base, differentQuery, 'query must affect non-file identity');
    assert.notStrictEqual(base, differentFragment, 'fragment must affect non-file identity');
  });

  it('should handle URIs without an extension', async () => {
    const uri = vsc.Uri.file('/path/to/database');
    const key = await generateDatabaseDocumentKey(uri);
    assert.match(key, /^database <[a-zA-Z0-9_-]+>$/);
  });
});
