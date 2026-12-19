/**
 * Holds the folders on the way to a save's file on a remote volume for the
 * length of the save (`holdRemoteFolders` in src/folderAccess.ts), on
 * Windows, with the runtime library's `sqlite_explorer_hold_folders`: each
 * folder from the share's root down to the file's own, opened without
 * sharing its removal, which a server refuses to rename while it is open.
 *
 * One JSON object per line each way. Answer 0, before the request is read:
 * {"started": true}. The host then writes {"path", "library"}; the answer is
 * {"held": N, "missed": M}, {"held": 0, "missed": 0, "local": true} for a
 * path on a local volume, or {"error"} where the library could not be loaded
 * or did not answer. The folders stay held until the input ends, which is
 * how the host lets them go, or the process is ended.
 */
import * as sqlite from "tjs:sqlite";

const { Database } = sqlite;
const LONGEST_LINE = 65_536;

const input = tjs.stdin.getReader();
const output = tjs.stdout.getWriter();
const decoder = new TextDecoder();
const encoder = new TextEncoder();
let pending = '';

/** The next line of input without its end, or null at the end of input. */
async function readLine() {
  for (;;) {
    const end = pending.indexOf('\n');
    if (end !== -1) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      return line;
    }
    if (pending.length > LONGEST_LINE) return null;
    const { value, done } = await input.read();
    if (done) return null;
    pending += decoder.decode(value, { stream: true });
  }
}

const send = answer => output.write(encoder.encode(JSON.stringify(answer) + '\n'));

async function main() {
  await send({ started: true });
  let request;
  try {
    request = JSON.parse(await readLine() ?? 'null');
  } catch {
    return;
  }
  if (typeof request?.path !== 'string' || typeof request.library !== 'string') return;
  let holder;
  try {
    holder = new Database(':memory:');
    holder.loadExtension(request.library, 'sqlite3_sqliteexplorerfile_init');
    const answer = holder.prepare('SELECT sqlite_explorer_hold_folders(?) AS held').all(request.path)[0]?.held;
    const counts = typeof answer === 'string' ? /^held (\d+) missed (\d+)$/.exec(answer) : null;
    if (answer === null || answer === undefined) await send({ held: 0, missed: 0, local: true });
    else if (counts) await send({ held: Number(counts[1]), missed: Number(counts[2]) });
    else await send({ error: `an answer that cannot be read: ${String(answer).slice(0, 80)}` });
  } catch (error) {
    await send({ error: error && typeof error.message === 'string' ? error.message : String(error) });
    try { holder?.close(); } catch { /* not used */ }
    return;
  }
  // Held until the host closes the input; the process's end lets them go.
  while (await readLine() !== null) { /* nothing else is asked */ }
  try { holder.prepare('SELECT sqlite_explorer_let_folders_go()').all(); } catch { /* ending anyway */ }
  holder.close();
}

await main();
