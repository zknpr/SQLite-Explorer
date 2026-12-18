/**
 * What the extension host needs to start the bundled runtime (`natives/`)
 * for the native engine and for a save's lock: the environment a child of it
 * gets, and how a file the runtime library recorded is compared with one Node
 * looked at.
 */

import * as path from 'path';

/**
 * Where the bundled runtime's binary is for this platform, or null where none
 * is bundled. Whether the file is there is not looked at. `use` says what it
 * is started for: the native engine, or a save's lock and copy. Windows on Arm
 * has the x86_64 runtime for a save only, which runs there under the system's
 * x64 emulation; the native engine is not started there.
 */
export function nativeBinaryPathFor(
  extensionPath: string,
  use: 'engine' | 'save' = 'engine',
  platform: string = process.platform,
  arch: string = process.arch
): string | null {
  // Map Node.js platform/arch to txiki-js binary directories
  let platformDir: string;
  switch (platform) {
    case 'linux':
      platformDir = arch === 'arm64' ? 'aarch64-linux-gnu' : 'x86_64-linux-gnu';
      break;
    case 'darwin':
      platformDir = arch === 'arm64' ? 'aarch64-macos' : 'x86_64-macos';
      break;
    case 'win32':
      if (arch !== 'x64' && use === 'engine') return null;
      platformDir = 'x86_64-windows';
      break;
    default:
      return null;
  }
  return path.join(extensionPath, 'natives', platformDir, platform === 'win32' ? 'tjs.exe' : 'tjs');
}

/**
 * Build a minimal env block for the txiki-js child process.
 *
 * Goals:
 *   1. Drop secrets that may be present in the parent's env (AWS_*, GH_TOKEN,
 *      shell history paths, etc.) — the txiki-js worker has no need for them.
 *   2. Keep the variables the OS itself needs to spawn and run the binary,
 *      otherwise the worker fails to start in production environments.
 *
 * Windows: SystemRoot is required for kernel/DLL resolution; TEMP/TMP for
 * tmpfile() and any temporary export paths; PATH for any spawned subprocess
 * the runtime might invoke. Stripping SystemRoot is a documented cause of
 * "DLL initialization failed" on win32 child processes.
 *
 * POSIX: HOME for any tilde expansion the runtime does internally; TMPDIR
 * for tmpfile()/VACUUM INTO export paths (e.g., /tmp on Linux/macOS by
 * default — not present on minimal containers); TZ + LANG/LC_ALL for ICU
 * collation when the worker runs SQLite collations sensitive to locale.
 */
export function buildSpawnEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const allowList = process.platform === 'win32'
    ? ['SystemRoot', 'TEMP', 'TMP', 'PATH', 'PATHEXT']
    : ['HOME', 'TMPDIR', 'TZ', 'LANG', 'LC_ALL', 'LC_CTYPE'];

  for (const key of allowList) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/**
 * Whether the worker's "device:inode" for the handle SQLite opened (on Windows
 * "serial:index") names this file. The runtime writes both unsigned; Node can
 * read either as negative (a macOS dev_t, an NTFS file ID with its top bit set).
 * On Windows a volume that does not report its serial number reads as 0, to
 * Node's stat (libuv) and to the runtime, and the file index then decides.
 */
export function nativeOpenedFileIs(file: unknown, identity: { dev: bigint; ino: bigint }): boolean {
  const match = typeof file === 'string' ? /^(\d{1,20}):(\d{1,20})$/.exec(file) : null;
  if (match === null || BigInt(match[2]) !== BigInt.asUintN(64, identity.ino)) return false;
  const device = BigInt(match[1]);
  return device === BigInt.asUintN(64, identity.dev)
    || (process.platform === 'win32' && (device === 0n || identity.dev === 0n));
}
