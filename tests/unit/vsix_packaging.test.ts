import { describe, it } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';

async function loadTargets(): Promise<any> {
  try {
    const modulePath = '../../scripts/vsix-targets.mjs';
    return await import(modulePath);
  } catch (error) {
    assert.fail(`VSIX target module must load: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function loadPackager(): Promise<any> {
  try {
    const modulePath = '../../scripts/package-vsix.mjs';
    return await import(modulePath);
  } catch (error) {
    assert.fail(`VSIX packaging module must load: ${error instanceof Error ? error.message : String(error)}`);
  }
}

describe('VSIX platform definitions', () => {
  it('defines the complete native triple to VSCE target mapping once', async () => {
    const { NATIVE_VARIANTS } = await loadTargets();

    assert.deepStrictEqual(
      NATIVE_VARIANTS.map((variant: any) => ({
        target: variant.target,
        triple: variant.triple,
        binary: variant.binary
      })),
      [
        { target: 'darwin-x64', triple: 'x86_64-macos', binary: 'tjs' },
        { target: 'darwin-arm64', triple: 'aarch64-macos', binary: 'tjs' },
        { target: 'linux-x64', triple: 'x86_64-linux-gnu', binary: 'tjs' },
        { target: 'linux-arm64', triple: 'aarch64-linux-gnu', binary: 'tjs' },
        { target: 'win32-x64', triple: 'x86_64-windows', binary: 'tjs.exe' },
        { target: 'win32-arm64', triple: 'x86_64-windows', binary: 'tjs.exe' }
      ]
    );
  });

  it('selects native packages only for supported host and libc combinations', async () => {
    const { detectLocalTarget } = await loadTargets();

    assert.strictEqual(detectLocalTarget({ platform: 'darwin', arch: 'x64' }), 'darwin-x64');
    assert.strictEqual(detectLocalTarget({ platform: 'darwin', arch: 'arm64' }), 'darwin-arm64');
    assert.strictEqual(
      detectLocalTarget({ platform: 'linux', arch: 'x64', glibcVersionRuntime: '2.39' }),
      'linux-x64'
    );
    assert.strictEqual(
      detectLocalTarget({ platform: 'linux', arch: 'arm64', glibcVersionRuntime: '2.39' }),
      'linux-arm64'
    );
    assert.strictEqual(detectLocalTarget({ platform: 'win32', arch: 'x64' }), 'win32-x64');
    assert.strictEqual(detectLocalTarget({ platform: 'win32', arch: 'arm64' }), 'win32-arm64');
    assert.strictEqual(detectLocalTarget({ platform: 'linux', arch: 'x64' }), null);
    assert.strictEqual(detectLocalTarget({ platform: 'freebsd', arch: 'x64' }), null);
  });

  it('derives VSCE default package names for target and universal variants', async () => {
    const { getVsixFileName } = await loadTargets();

    assert.strictEqual(
      getVsixFileName('sqlite-explorer', '1.6.0', 'darwin-arm64'),
      'sqlite-explorer-darwin-arm64-1.6.0.vsix'
    );
    assert.strictEqual(
      getVsixFileName('sqlite-explorer', '1.6.0', null),
      'sqlite-explorer-1.6.0.vsix'
    );
  });
});

describe('VSIX content gate', () => {
  const commonEntries = [
    '[Content_Types].xml',
    'extension.vsixmanifest',
    'extension/package.json',
    'extension/out/extension.js',
    'extension/out/extension-browser.js',
    'extension/core/ui/viewer.html',
    'extension/assets/sqlite3.wasm'
  ];

  it('normalizes Windows separators to VSCE POSIX paths before comparison', async () => {
    const { assertSafeRelativeFile } = await loadPackager();

    assert.strictEqual(
      assertSafeRelativeFile('out\\extension-browser.js'),
      'out/extension-browser.js'
    );
  });

  it('allows only the selected native binary, plan reader and shared native scripts', async () => {
    const { NATIVE_VARIANTS } = await loadTargets();
    const { getNativeStageFiles, validatePackageEntries } = await loadPackager();
    const variant = NATIVE_VARIANTS.find((candidate: any) => candidate.target === 'darwin-arm64');

    assert.deepStrictEqual(getNativeStageFiles(variant), [
      'natives/native-worker.js',
      'natives/write-lock.js',
      'natives/access-entries.js',
      'natives/aarch64-macos/tjs',
      'natives/aarch64-macos/query-plan.dylib'
    ]);
    // The access-list script is in macOS and Linux packages, not in Windows ones.
    assert.ok(getNativeStageFiles(NATIVE_VARIANTS.find((candidate: any) => candidate.target === 'linux-x64')).includes('natives/access-entries.js'));
    assert.ok(getNativeStageFiles(NATIVE_VARIANTS.find((candidate: any) => candidate.target === 'linux-arm64')).includes('natives/access-entries.js'));
    assert.ok(!getNativeStageFiles(NATIVE_VARIANTS.find((candidate: any) => candidate.target === 'win32-x64')).includes('natives/access-entries.js'));
    // The folders' hold script is in both Windows packages, and only there.
    for (const target of ['win32-x64', 'win32-arm64']) {
      assert.ok(getNativeStageFiles(NATIVE_VARIANTS.find((candidate: any) => candidate.target === target)).includes('natives/hold-folders.js'), target);
    }
    for (const target of ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64']) {
      assert.ok(!getNativeStageFiles(NATIVE_VARIANTS.find((candidate: any) => candidate.target === target)).includes('natives/hold-folders.js'), target);
    }
    // Windows on Arm carries the x86_64 runtime, for a save's lock and copy.
    assert.deepStrictEqual(
      getNativeStageFiles(NATIVE_VARIANTS.find((candidate: any) => candidate.target === 'win32-arm64')),
      getNativeStageFiles(NATIVE_VARIANTS.find((candidate: any) => candidate.target === 'win32-x64'))
    );
    assert.doesNotThrow(() => validatePackageEntries([
      ...commonEntries,
      'extension/natives/native-worker.js',
      'extension/natives/write-lock.js',
      'extension/natives/access-entries.js',
      'extension/natives/aarch64-macos/tjs',
      'extension/natives/aarch64-macos/query-plan.dylib'
    ], variant));
  });

  it('rejects a foreign native from a target package', async () => {
    const { NATIVE_VARIANTS } = await loadTargets();
    const { validatePackageEntries } = await loadPackager();
    const variant = NATIVE_VARIANTS.find((candidate: any) => candidate.target === 'darwin-arm64');

    assert.throws(
      () => validatePackageEntries([
        ...commonEntries,
        'extension/natives/native-worker.js',
        'extension/natives/write-lock.js',
        'extension/natives/access-entries.js',
        'extension/natives/aarch64-macos/tjs',
        'extension/natives/aarch64-macos/query-plan.dylib',
        'extension/natives/x86_64-linux-gnu/tjs'
      ], variant),
      /foreign or unexpected native/
    );
  });

  it('rejects every native path from the universal package', async () => {
    const { UNIVERSAL_VARIANT } = await loadTargets();
    const { getNativeStageFiles, validatePackageEntries } = await loadPackager();

    assert.deepStrictEqual(getNativeStageFiles(UNIVERSAL_VARIANT), []);
    assert.throws(
      () => validatePackageEntries([
        ...commonEntries,
        'extension/natives/native-worker.js'
      ], UNIVERSAL_VARIANT),
      /universal package contains native content/
    );
  });

  it('rejects a package that drops the browser entry point', async () => {
    const { UNIVERSAL_VARIANT } = await loadTargets();
    const { validatePackageEntries } = await loadPackager();

    assert.throws(
      () => validatePackageEntries(
        commonEntries.filter((entry) => entry !== 'extension/out/extension-browser.js'),
        UNIVERSAL_VARIANT
      ),
      /browser entry point/
    );
  });

  it('requires the bundled viewer and excludes its redundant source modules', async () => {
    const { UNIVERSAL_VARIANT } = await loadTargets();
    const { validatePackageEntries } = await loadPackager();
    assert.throws(
      () => validatePackageEntries(
        commonEntries.filter(entry => entry !== 'extension/core/ui/viewer.html'),
        UNIVERSAL_VARIANT
      ),
      /bundled viewer/
    );
    assert.throws(
      () => validatePackageEntries([
        ...commonEntries, 'extension/core/ui/modules/grid-data.js'
      ], UNIVERSAL_VARIANT),
      /redundant core source/
    );
  });

  it('pins the VSIX manifest target and leaves universal untargeted', async () => {
    const { NATIVE_VARIANTS, UNIVERSAL_VARIANT } = await loadTargets();
    const { validateVsixTargetManifest } = await loadPackager();
    const variant = NATIVE_VARIANTS.find((candidate: any) => candidate.target === 'linux-x64');

    assert.doesNotThrow(() => validateVsixTargetManifest(
      '<Identity Id="sqlite-explorer" TargetPlatform="linux-x64"/>',
      variant
    ));
    assert.throws(
      () => validateVsixTargetManifest(
        '<Identity Id="sqlite-explorer" TargetPlatform="linux-arm64"/>',
        variant
      ),
      /target platform/
    );
    assert.doesNotThrow(() => validateVsixTargetManifest(
      '<Identity Id="sqlite-explorer"/>',
      UNIVERSAL_VARIANT
    ));
    assert.throws(
      () => validateVsixTargetManifest(
        '<Identity Id="sqlite-explorer" TargetPlatform="web"/>',
        UNIVERSAL_VARIANT
      ),
      /must not declare a target platform/
    );
  });

  it('rejects a release tag version mismatch before packaging starts', async () => {
    const { run } = await loadPackager();

    await assert.rejects(
      () => run(['--expected-version', '0.0.0-release-mismatch']),
      (error: Error) => {
        assert.match(error.message, /release tag version .* does not match package\.json version/i);
        return true;
      }
    );
  });
});

describe('the bundled runtime a platform starts', () => {
  it('starts the x86_64 runtime on Windows on Arm for a save only, and for both on x64 Windows', async () => {
    const { nativeBinaryPathFor } = await import('../../src/nativeRuntime');
    const runtime = path.join('ext', 'natives', 'x86_64-windows', 'tjs.exe');
    assert.strictEqual(nativeBinaryPathFor('ext', 'save', 'win32', 'arm64'), runtime);
    assert.strictEqual(nativeBinaryPathFor('ext', 'engine', 'win32', 'arm64'), null);
    // Control: x64 Windows, and another platform on Arm, as before.
    assert.strictEqual(nativeBinaryPathFor('ext', 'engine', 'win32', 'x64'), runtime);
    assert.strictEqual(nativeBinaryPathFor('ext', 'save', 'win32', 'x64'), runtime);
    assert.strictEqual(nativeBinaryPathFor('ext', 'engine', 'linux', 'arm64'), path.join('ext', 'natives', 'aarch64-linux-gnu', 'tjs'));
  });
});
