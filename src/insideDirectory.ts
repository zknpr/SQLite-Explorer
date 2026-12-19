/**
 * Making a file inside a directory, and renaming it out of there, without
 * going through the directory's name: through a descriptor of the directory
 * where the system has a path for one, and by a helper process that works
 * from inside the directory where it has none.
 */
import path from 'path';

type NodeFs = typeof import('node:fs');

/**
 * On Linux, where `othersCanRenameIn` answers for the destination's folder,
 * a snapshot is made, looked at, renamed and removed through a descriptor
 * of its directory (`/proc/self/fd/<n>/<name>`). A switch, so that tests
 * can run the route every other platform takes on Linux as well.
 */
export const stagedSnapshotAccess = { throughDescriptor: true };

/**
 * Whether a path through `/proc/self/fd/<n>` leads to what the descriptor is
 * open on: Linux with `/proc` mounted. Asked with a descriptor of the root
 * folder, before a save chooses its route.
 */
export function descriptorsReach(fs: NodeFs): boolean {
  if (process.platform !== 'linux' || !stagedSnapshotAccess.throughDescriptor) return false;
  let root: number | undefined;
  try {
    root = fs.openSync('/', fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    const opened = fs.fstatSync(root, { bigint: true });
    const entry = fs.statSync(`/proc/self/fd/${root}`, { bigint: true });
    return entry.dev === opened.dev && entry.ino === opened.ino;
  } catch {
    return false;
  } finally {
    if (root !== undefined) {
      try {
        fs.closeSync(root);
      } catch {
        // Nothing depends on it.
      }
    }
  }
}

// Refusals to make a process that can pass, as `runtimeWriteLock.ts` counts them.
const REFUSED_FOR_NOW = new Set(['EAGAIN', 'EMFILE', 'ENFILE', 'ENOMEM', 'EPERM', 'EBUSY', 'ETXTBSY', 'EINTR']);

/** Waits, in milliseconds, before a helper process the system refused to make is asked again. */
export const helperStartWaits: number[] = [10, 40];

/** What a helper process did, as `spawnSync` reports it. */
export interface HelperResult {
  pid?: number;
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: Error;
  /** Every start was refused with EPERM, a rule's refusal (`runHelper`). */
  ruled?: boolean;
}

/**
 * How a helper process is run: `file` with `args`, `input` on its input,
 * ended once it has run for `timeout` and resolved once it has ended. By
 * default it is started and waited for without holding this thread
 * (`startWithoutHolding`); test files that watch the helper through
 * `spawnSync` run it that way.
 */
export const helperProcess: {
  start(file: string, args: string[], options: { env: NodeJS.ProcessEnv; input: string; timeout: number }): Promise<HelperResult>;
} = { start: (file, args, options) => startWithoutHolding(file, args, options) };

/**
 * Starts `file` at once, in this step, and resolves what it did once it has
 * ended: also one ended at its time, so that nothing it does comes after the
 * save has gone on. A process the system did not make resolves with its error.
 */
function startWithoutHolding(file: string, args: string[], options: { env: NodeJS.ProcessEnv; input: string; timeout: number }): Promise<HelperResult> {
  const { spawn } = require('child_process') as typeof import('child_process');
  return new Promise(resolve => {
    let child: import('child_process').ChildProcess | undefined;
    let stdout = '';
    let stderr = '';
    let error: Error | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let over = false;
    const end = (status: number | null, signal: NodeJS.Signals | null): void => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      resolve({ pid: child?.pid, status, signal, stdout, stderr, error });
    };
    try {
      child = spawn(file, args, { env: options.env, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (thrown) {
      error = thrown as Error;
      end(null, null);
      return;
    }
    // Listened for first: a process the system did not make (EMFILE, for
    // one) has no streams, and its error comes on the next tick. A kill that
    // fails is one more error, for a process that was made.
    child.on('error', (thrown) => {
      error ??= thrown;
      // Never made: nothing else comes.
      if (child?.pid === undefined) end(null, null);
    });
    child.once('close', (status, signal) => end(status, signal));
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
    child.stdin?.on('error', () => { /* an ended process; its status says why */ });
    child.stdin?.end(options.input);
    timer = setTimeout(() => {
      // As spawnSync's timeout: the error says so, and the process is ended and waited for.
      error = Object.assign(new Error(`spawn ${file} ETIMEDOUT`), { code: 'ETIMEDOUT', syscall: `spawn ${file}`, path: file });
      child?.kill('SIGTERM');
      setTimeout(() => child?.kill('SIGKILL'), 1_000).unref?.();
    }, options.timeout);
  });
}

/**
 * Runs `script` in a child of this runtime, told to run as plain Node, the
 * way extensions start Node programs. Its values (paths, names, identities)
 * go on its input as JSON, never among its arguments. The child is started
 * in the step that calls this, and waited for without holding this thread.
 * Where the system refuses to make the process for now (`REFUSED_FOR_NOW`),
 * it is asked again after each of `helperStartWaits`: a process that was
 * never made has done nothing. `again` runs right before each of those
 * starts, so that the checks the caller made right before the first are
 * made again right before it; what it throws is passed on as it is.
 */
async function runHelper(script: string, values: string[], again?: () => void): Promise<HelperResult> {
  // The editor's own program runs as plain Node when told to, as it does for its extension host.
  const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  delete env.NODE_OPTIONS;
  let ruled = true;
  for (let attempt = 0; ; attempt++) {
    const result = await helperProcess.start(process.execPath, ['-e', script], { env, input: JSON.stringify(values), timeout: 20_000 });
    ruled &&= notMade(result) && startRefusal(result) === 'EPERM';
    if (!(notMade(result) && refusedForNow(result)) || attempt >= helperStartWaits.length) return ruled ? { ...result, ruled } : result;
    await new Promise(resolve => setTimeout(resolve, helperStartWaits[attempt]));
    again?.();
  }
}

/** Not made at all: an error and no process id. One that ran past its time has an id. */
function notMade(result: HelperResult): boolean {
  return result.error !== undefined && !result.pid;
}

const startRefusal = (result: HelperResult): string => String((result.error as NodeJS.ErrnoException | undefined)?.code);

function refusedForNow(result: HelperResult): boolean {
  return REFUSED_FOR_NOW.has(startRefusal(result));
}

/**
 * What a failed helper's message adds: a retry, where the helper ran and
 * failed or the system refused to make it for now. A process that could not
 * be made for another reason (its program is not there, or may not be run)
 * would be refused again, and so would one the system refused with EPERM,
 * a rule's refusal, at every start.
 */
function retryAdvice(result: HelperResult): string {
  return !notMade(result) || (refusedForNow(result) && !result.ruled) ? ' Retry the save.' : '';
}

/**
 * Whether a helper process below was never made, also after the waits for
 * one the system refused to make for now: it then looked at nothing. One
 * that was made, and then failed or ran past its time, has looked at the
 * folders on the way to the directory.
 */
export const helperNotStarted = (error: unknown): boolean => (error as { notMade?: unknown } | undefined)?.notMade === true;

/** Why a helper process failed, for its message. */
function helperFailure(result: HelperResult): string {
  return result.error?.message
    ?? (result.stderr?.trim() || (result.signal ? `it was stopped by ${result.signal}` : `it ended with code ${result.status}`));
}

// What the helper process runs. A process's working directory is the
// directory itself, not a name for it. Once inside, the helper checks that
// the directory is the one the save made (device, number, owner) and makes
// the file by a name relative to it. Its values, a JSON list on its input,
// are the directory, the three numbers and the file's name; where a file
// must be in the directory too, they are followed by `+`, that file's name,
// device and number (the second of the five, a number, is never `+`); where
// the directory must be in a given folder, `..` and that folder's device and
// number as one value come last (the second to last is otherwise a number,
// never `..`). It
// ends with 3 when the directory is not the one made, that file is not under
// its name in it, or it is not in that folder, with 6 when the file cannot be
// made there, and prints the new file's device, number and change time.
// The web build starts no process and leaves the script out of its bundle.
const MAKE_FILE_INSIDE = import.meta.env?.VSCODE_BROWSER_EXT ? '' : [
  "const fs=require('fs');const u=JSON.parse(fs.readFileSync(0,'utf8')),p=u[u.length-2]==='..',v=p?u.slice(0,-2):u,b=v[v.length-4]==='+',a=v.slice(b?-9:-5);",
  // Not the directory made, or none under that name: 3.
  "try{process.chdir(a[0]);const d=fs.statSync('.',{bigint:true});",
  "if(!d.isDirectory()||String(d.dev)!==a[1]||String(d.ino)!==a[2]||String(d.uid)!==a[3])process.exit(3);",
  // The file asked for not under its name in here, not followed: 3.
  "if(b){const e=fs.lstatSync(a[6],{bigint:true});if(String(e.dev)!==a[7]||String(e.ino)!==a[8])process.exit(3);}",
  // Not in the folder asked for, looked at from inside: 3.
  "if(p){const o=fs.lstatSync('..',{bigint:true});if(o.dev+':'+o.ino!==u[u.length-1])process.exit(3);}}",
  // Any other error in getting there is said as it is: 4.
  "catch(e){if(e&&['ENOENT','ENOTDIR','EACCES','ELOOP','ENAMETOOLONG'].includes(e.code))process.exit(3);process.stderr.write(String(e&&e.message||e));process.exit(4);}",
  // In it. A removed directory has no room for a new name: 3. Any other
  // refusal is said as JSON, its code and its message: 6.
  "try{const c=fs.constants;const f=fs.fstatSync(fs.openSync(a[4],c.O_RDWR|c.O_CREAT|c.O_EXCL|c.O_NOFOLLOW,0o600),{bigint:true});",
  "process.stdout.write(f.dev+':'+f.ino+':'+f.ctimeNs);}",
  "catch(e){process.stderr.write(JSON.stringify([e&&e.code,String(e&&e.message||e)]));process.exit(e&&e.code==='ENOENT'?3:6);}"
].join('');

/**
 * Where no path through a descriptor is to be had (macOS, Linux without
 * `/proc`): has a child of this runtime make an empty owner-only file named
 * `name` inside `directory`, from inside it. Answers the file's device and
 * number, by which the save then tells the file it opens by name, and its
 * change time right after it was made, or
 * `undefined` when the directory under that name is not the one made, or
 * `beside` is given and that very file is not under its name in it, or
 * `within` is given and the directory is not in that folder.
 */
export async function makeFileInside(
  directory: string,
  made: { dev: bigint; ino: bigint; uid: bigint },
  name: string,
  beside?: { name: string; dev: bigint; ino: bigint },
  within?: { dev: bigint; ino: bigint }
): Promise<{ dev: bigint; ino: bigint; ctimeNs?: bigint } | undefined> {
  const result = await runHelper(MAKE_FILE_INSIDE, [
    directory, String(made.dev), String(made.ino), String(made.uid), name,
    ...(beside === undefined ? [] : ['+', beside.name, String(beside.dev), String(beside.ino)]),
    ...(within === undefined ? [] : ['..', `${within.dev}:${within.ino}`])
  ]);
  if (!result.error && result.status === 3) return undefined;
  const answer = /^(-?\d+):(-?\d+)(?::(\d+))?$/.exec(result.stdout ?? '');
  if (result.error || result.status !== 0 || !answer) {
    // 6: the create's own refusal, in the directory made, carried as `inside`.
    let told: unknown;
    try {
      if (!result.error && result.status === 6) told = JSON.parse(result.stderr ?? '');
    } catch {
      // Said as it is below.
    }
    const inside = Array.isArray(told) && typeof told[1] === 'string'
      ? Object.assign(new Error(told[1]), typeof told[0] === 'string' ? { code: told[0] } : {})
      : undefined;
    // A failure of the helper itself can pass; a refused create is said as it is.
    throw Object.assign(
      new Error(`The save could not make its file beside the destination: the helper process failed (${inside?.message ?? helperFailure(result)}). The file was not changed.${inside ? '' : retryAdvice(result)}`, { cause: result.error }),
      inside ? { inside } : { notMade: notMade(result) }
    );
  }
  return { dev: BigInt(answer[1]), ino: BigInt(answer[2]), ctimeNs: answer[3] === undefined ? undefined : BigInt(answer[3]) };
}

/** What identifies a file for a save: the fields its checks compare. */
interface FileIdentity {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  mode: bigint;
  uid: bigint;
  gid: bigint;
}

// The text the helper below makes of a file's identity, in the same order.
const identityText = (file: FileIdentity): string =>
  [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs, file.mode, file.uid, file.gid].join(':');

// What the helper process runs to rename the save's file onto its
// destination. Like the one above it works from inside the directory: it
// checks that the directory it is now in is the one the save made (device,
// number, owner) and that the file under the name in it is the save's file,
// then checks the destination's folder and the destination as the save
// resolved them, and renames the name, relative to the directory, onto the
// destination. Its nine values, on its input, are the directory, its three numbers,
// the file's name, the file's identity, the destination, its folder's device
// and number, and the destination's identity (`-` when there is none). It
// ends with 3 when the directory or the file is not the one made, with 5 when
// the destination is not as resolved, and with 6, saying why as JSON, when
// the rename fails. It prints `renamed` once it has renamed.
const RENAME_FROM_INSIDE = import.meta.env?.VSCODE_BROWSER_EXT ? '' : [
  "const fs=require('fs'),p=require('path');const a=JSON.parse(fs.readFileSync(0,'utf8'));",
  "const id=s=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs,s.mode,s.uid,s.gid].join(':');",
  // Not the directory made, or not the file made in it: 3.
  "try{process.chdir(a[0]);const d=fs.statSync('.',{bigint:true});",
  "if(!d.isDirectory()||String(d.dev)!==a[1]||String(d.ino)!==a[2]||String(d.uid)!==a[3])process.exit(3);",
  "const f=fs.lstatSync(a[4],{bigint:true});if(!f.isFile()||id(f)!==a[5])process.exit(3);}",
  // Any other error in getting there is said as it is: 4.
  "catch(e){if(e&&['ENOENT','ENOTDIR','EACCES','ELOOP','ENAMETOOLONG'].includes(e.code))process.exit(3);process.stderr.write(String(e&&e.message||e));process.exit(4);}",
  // The destination's folder, and what is under the destination's name, as resolved: or 5.
  "try{const o=fs.lstatSync(p.dirname(a[6]),{bigint:true});if(o.dev+':'+o.ino!==a[7])process.exit(5);",
  "let t='-';try{t=id(fs.lstatSync(a[6],{bigint:true}));}catch(e){if(!e||e.code!=='ENOENT')throw e;}",
  "if(t!==a[8])process.exit(5);}catch(e){process.exit(5);}",
  "let r=null;try{fs.renameSync(a[4],a[6]);}catch(e){r=[e&&e.code,String(e&&e.message||e)];}",
  "if(r){process.stderr.write(JSON.stringify(r));process.exitCode=6;}else process.stdout.write('renamed');"
].join('');

/**
 * Where the save's file was made by `makeFileInside`: has a child of this
 * runtime rename the file `name` inside `directory` onto `destination`, from
 * inside the directory (a relative `destination` is looked up from there too),
 * after it has checked there that the directory is the one made, that the
 * file is `file`, and that the destination's folder and
 * the destination are `folder` and `found` (`undefined`: nothing under the
 * name). Answers `'renamed'`, `'not made here'` when the directory or the
 * file is not the one made, or `'destination changed'`; nothing is renamed
 * but in the first case. A failed rename throws with the error's code.
 * The helper is started before this returns its promise; `again` makes the
 * caller's checks again before a start that follows one the system refused
 * for now (`runHelper`).
 */
export async function renameFromInside(
  directory: string,
  made: { dev: bigint; ino: bigint; uid: bigint },
  name: string,
  file: FileIdentity,
  destination: string,
  folder: { dev: bigint; ino: bigint },
  found: FileIdentity | undefined,
  again?: () => void
): Promise<'renamed' | 'not made here' | 'destination changed'> {
  const result = await runHelper(RENAME_FROM_INSIDE, [directory, String(made.dev), String(made.ino), String(made.uid), name, identityText(file),
    // The helper's working directory is not the save's; a relative name is one from the directory.
    path.isAbsolute(destination) ? path.resolve(destination) : destination,
    `${folder.dev}:${folder.ino}`, found === undefined ? '-' : identityText(found)], again);
  if (!result.error && result.status === 0 && result.stdout === 'renamed') return 'renamed';
  if (!result.error && result.status === 3) return 'not made here';
  if (!result.error && result.status === 5) return 'destination changed';
  if (!result.error && result.status === 6) {
    let told: unknown;
    try {
      told = JSON.parse(result.stderr ?? '');
    } catch {
      // Said as it is below.
    }
    if (Array.isArray(told) && typeof told[1] === 'string') {
      throw Object.assign(new Error(told[1]), typeof told[0] === 'string' ? { code: told[0] } : {});
    }
  }
  // One that ended without its answer (stopped, past its time) once it had
  // renamed: the destination is the file it was given, under that name only.
  if (!notMade(result)) {
    const { lstatSync } = require('fs') as typeof import('fs');
    const at = (relative: string): boolean => {
      try {
        const found = lstatSync(path.resolve(directory, relative), { bigint: true });
        return found.isFile() && found.dev === file.dev && found.ino === file.ino;
      } catch {
        return false;
      }
    };
    if (at(destination) && !at(name)) return 'renamed';
  }
  throw Object.assign(new Error(`The save could not put its file in place: the helper process failed (${helperFailure(result)}).${retryAdvice(result)}`, { cause: result.error }), { notMade: notMade(result) });
}

// What the helper process runs to remove a file the save made inside the
// directory: the same five values and the same check of the
// directory it is in as the helper that makes the file, then the file is
// removed by a name relative to it. A file that is
// not there is not an error. It ends with 3 when the directory is not the one
// made, having removed nothing.
const REMOVE_FILE_INSIDE = import.meta.env?.VSCODE_BROWSER_EXT ? '' : [
  "const fs=require('fs');const a=JSON.parse(fs.readFileSync(0,'utf8'));",
  "try{process.chdir(a[0]);const d=fs.statSync('.',{bigint:true});",
  "if(!d.isDirectory()||String(d.dev)!==a[1]||String(d.ino)!==a[2]||String(d.uid)!==a[3])process.exit(3);}",
  "catch(e){process.exit(e&&['ENOENT','ENOTDIR','EACCES','ELOOP'].includes(e.code)?3:4);}",
  "try{fs.unlinkSync(a[4]);}",
  "catch(e){if(!e||e.code!=='ENOENT'){process.stderr.write(String(e&&e.message||e));process.exit(4);}}"
].join('');

/**
 * Has a child of this runtime remove the file `name` from inside
 * `directory`, as `makeFileInside` makes one there. Answers true when no
 * file of that name is left in the directory made, and false when the
 * directory under that name is not the one made: then nothing was removed.
 */
export async function removeFileInside(directory: string, made: { dev: bigint; ino: bigint; uid: bigint }, name: string): Promise<boolean> {
  const result = await runHelper(REMOVE_FILE_INSIDE, [directory, String(made.dev), String(made.ino), String(made.uid), name]);
  if (!result.error && result.status === 3) return false;
  if (result.error || result.status !== 0) {
    throw new Error(`The save could not remove its file beside the destination: the helper process failed (${helperFailure(result)}).`, { cause: result.error });
  }
  return true;
}
