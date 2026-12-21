import childProcess, { execFileSync, spawnSync as run } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { accessEntryTools, macStoredListTools, type AccessEntryTools } from '../../../src/posixAccessEntries';
import { adoptRuntimeKnowledge, knowledgeHere, runtimeWriteLock } from '../../../src/runtimeWriteLock';

/**
 * Real access-control entries for tests, set and listed with the system's own programs: `chmod` and
 * `ls` on macOS, `setfacl` and `getfacl` on Linux.
 */
const mac = process.platform === 'darwin';

/** Why tests with real entries cannot run here, or false when they can. */
export const NO_REAL_ENTRIES: string | false = mac || (process.platform === 'linux' && ['/usr/bin/getfacl', '/usr/bin/setfacl'].every((tool) => fs.existsSync(tool)))
  ? false
  : 'needs macOS, or Linux with getfacl and setfacl';

/**
 * Has the saves of a test make their directory beside the file, and their copy there, as where no program makes
 * them with nothing their folder hands down: by mkdtemp and open, with their entries taken off after (macOS).
 */
export function madeAsBefore(t: TestContext): { mock: { restore(): void } } {
  return t.mock.method(macStoredListTools as Required<AccessEntryTools>, 'bare', () => undefined);
}

/**
 * Runs `then` with the name of each directory or file a save makes with nothing its folder hands down, right
 * after it is made in that folder, as a stand-in for mkdtempSync runs it for a directory mkdtemp made (macOS).
 */
export function onMadeBare(t: TestContext, then: (name: string, kind: 'directory' | 'file') => void): { asBefore: boolean } {
  const tools = macStoredListTools as Required<AccessEntryTools>;
  const bare = tools.bare.bind(tools);
  // `asBefore`: as `madeAsBefore`, for as long as it is set (one stand-in, so that none outlives the test).
  const making = { asBefore: false };
  t.mock.method(tools, 'bare', (fd: number, name: string, kind: 'directory' | 'file') => {
    if (making.asBefore) return undefined;
    const answer = bare(fd, name, kind);
    if (typeof answer === 'object') then(name, kind);
    return answer;
  });
  return making;
}

/** An account other than the one the tests run as, by a name or number the system knows. */
export const OTHER_ACCOUNT = mac ? 'nobody' : '65534';

/** Gives `file` an entry of its own that lets that account read it. */
export function shareWithOther(file: string): void {
  if (mac) execFileSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} allow read`, file]);
  else execFileSync('/usr/bin/setfacl', ['-m', `u:${OTHER_ACCOUNT}:r--`, file]);
}

/** Makes `folder` hand an entry for that account down to what is made in it, folders included. */
export function handDownToOther(folder: string): void {
  if (mac) execFileSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} allow read,list,search,file_inherit,directory_inherit`, folder]);
  else execFileSync('/usr/bin/setfacl', ['-d', '-m', `u:${OTHER_ACCOUNT}:r-x`, folder]);
}

/** The entries of `file` that name that account, as the system lists them, without where they came from. */
export function entriesForOther(file: string): string[] {
  const listing = mac
    ? execFileSync('/bin/ls', ['-lde', file], { encoding: 'utf8' }).split('\n').slice(1)
    : execFileSync('/usr/bin/getfacl', ['-c', '-p', '-n', '-E', file], { encoding: 'utf8' }).split('\n');
  return listing.map((line) => line.replace(/^ \d+: /, '').replace(' inherited ', ' ')).filter((line) => line.includes(OTHER_ACCOUNT));
}

/** Every entry of `file`, as `getfacl` lists them on Linux, numbers for names. */
export function allEntries(file: string): string[] {
  return execFileSync('/usr/bin/getfacl', ['-c', '-p', '-n', '-E', file], { encoding: 'utf8' }).split('\n').filter((line) => line !== '');
}

/**
 * Linux: for the rest of the test `t`, this process's saves find the programs a host has where nothing reads a
 * file's entries (BusyBox, no acl package, no runtime for its libc): no getfacl, an ls that is not GNU's, no
 * bundled runtime. The test itself still sets and lists entries with the system's own programs
 * (`execFileSync`, which the saves do not use).
 */
export function nothingReadsEntries(t: TestContext, runtime: 'none' | 'locks and copies' = 'none'): void {
  const tools = accessEntryTools.use;
  const binary = runtimeWriteLock.binary;
  const known = knowledgeHere();
  const startsInBackground = runtimeWriteLock.startsInBackground;
  t.after(() => {
    accessEntryTools.use = tools;
    runtimeWriteLock.binary = binary;
    runtimeWriteLock.startsInBackground = startsInBackground;
    if (known) adoptRuntimeKnowledge(known);
  });
  accessEntryTools.use = undefined;
  // With 'locks and copies', the bundled runtime takes the lock and makes the copy, and only its
  // script for the entries is passed over, as one that started and then gave no answer.
  if (runtime === 'none') runtimeWriteLock.binary = null;
  else if (known) {
    adoptRuntimeKnowledge({ ...known, listsFail: true });
    // Not seen through in the background meanwhile, which would have it read the entries again.
    runtimeWriteLock.startsInBackground = false;
  }
  else throw new Error('No runtime is set for the saves of this test file.');
  const spawnSync = childProcess.spawnSync;
  t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
    const program = String(args[0]);
    if (/\/getfacl$/.test(program)) {
      return { pid: 0, output: [], stdout: '', stderr: '', status: null, signal: null, error: Object.assign(new Error(`spawnSync ${program} ENOENT`), { code: 'ENOENT' }) };
    }
    // BusyBox's ls knows no --version and prints no mark after the mode.
    if (/\/ls$/.test(program)) return { pid: 0, output: [], stdout: '', stderr: 'ls: unrecognized option: version', status: 1, signal: null };
    return (spawnSync as (...given: unknown[]) => unknown)(...args);
  }) as typeof childProcess.spawnSync);
}

/** Removes every entry under `directory` on macOS, where one that refuses could keep a test's folder from being removed. */
export function clearEntries(directory: string): void {
  if (!mac) return;
  try {
    execFileSync('/bin/chmod', ['-R', '-N', directory], { stdio: 'ignore' });
  } catch {
    // On macOS 27.3 `chmod -R` and `chmod -h` open each name before they clear it, which an entry that refuses this
    // account reading or listing it stops. Without them a name is cleared unopened, a folder before it is listed.
    run('/usr/bin/find', [directory, '!', '-type', 'l', '-exec', '/bin/chmod', '-N', '{}', ';'], { stdio: 'ignore' });
  }
}

/**
 * macOS: runs `test` on a new disk image formatted as `kind` (as `hdiutil create -fs` names it), attached out of
 * sight, with its owners kept or ignored where `owners` says, at `at` where that is given (its folders are made
 * first) and otherwise in a folder of its own; detached and removed afterwards. Answers false, without running
 * `test`, where `hdiutil` cannot make or attach one.
 */
export async function onDiskImage(kind: string, owners: boolean | undefined, test: (root: string) => Promise<void>, at?: string): Promise<boolean> {
  const place = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-explorer-volume-')));
  const image = path.join(place, 'volume.dmg');
  const root = at ?? path.join(place, 'volume');
  try {
    try {
      if (at) fs.mkdirSync(at, { recursive: true });
      execFileSync('/usr/bin/hdiutil', ['create', '-quiet', '-size', '40m', '-fs', kind, '-volname', 'sqlx', image], { stdio: 'ignore' });
      execFileSync('/usr/bin/hdiutil', ['attach', '-quiet', '-nobrowse', ...(owners === undefined ? [] : ['-owners', owners ? 'on' : 'off']), '-mountpoint', root, image], { stdio: 'ignore' });
    } catch {
      return false;
    }
    // A failure to detach is said once the test has passed, and never in place of its own.
    let detached: unknown;
    try {
      await test(root);
    } finally {
      try {
        // A volume that keeps no lists says so on the error stream.
        execFileSync('/bin/chmod', ['-R', '-N', root], { stdio: 'ignore' });
      } catch {
        // Entries that stay do not keep the volume from being detached.
      }
      try {
        execFileSync('/usr/bin/hdiutil', ['detach', '-quiet', root], { stdio: 'ignore' });
      } catch {
        // A busy volume (Spotlight, a CI runner's own watchers) can refuse even a forced detach for a moment.
        for (let attempt = 0; attempt < 5; attempt++) {
          try {
            execFileSync('/usr/bin/hdiutil', ['detach', '-quiet', '-force', root], { stdio: 'ignore' });
            detached = undefined;
            break;
          } catch (error) {
            detached = error;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
          }
        }
      }
    }
    if (detached) throw detached;
    return true;
  } finally {
    fs.rmSync(place, { recursive: true, force: true });
  }
}
