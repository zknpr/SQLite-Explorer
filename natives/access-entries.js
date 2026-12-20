/**
 * Reads and sets the stored access-control lists of files and directories a
 * save hands this script as descriptors, for src/posixAccessEntries.ts on
 * macOS, and reads on Linux the entries a directory hands down and those it
 * has for itself, with the runtime library's calls (sqlite_explorer_entries
 * and sqlite_explorer_handed_down in src/runtime/query-plan.c). On macOS its
 * words are those of the system Ruby script there, so both are read the same
 * way.
 *
 * Arguments: the runtime library's path, then one of
 * - `read N`: one line for each of descriptors 3 to 2 + N: `-` for no list,
 *   or the list's own flags as `flags:` and eight hex digits when it has any,
 *   then each entry as its 24 stored bytes in hex, separated by spaces;
 * - `write`: sets descriptor 3's list to the one on the input, one word per
 *   line as `read` prints them; no words removes every entry. On Linux the
 *   words are the file's own entries as `entries` prints them, in any order
 *   (sqlite_explorer_set_entries), with the mask `setfacl` gives where named
 *   entries come without one;
 * - `nfs4copy`: gives descriptor 4 the NFSv4 access list of descriptor 3,
 *   through their descriptors, and prints `copied` where it reads back with
 *   the same bytes, `none` where descriptor 3 has no such list and nothing
 *   was changed (sqlite_explorer_nfs4_copy, Linux); it ends with status 3
 *   where the system refuses to read or set the list, or it reads back
 *   otherwise;
 * - `clear`: removes every entry from descriptor 3, then prints its list as
 *   `read 1` does. Where the system refuses this account either step, it
 *   ends with status 3, but with status 4 where it refuses the removal
 *   because the volume keeps no lists and the file has none;
 * - `ids GID UID`: the ids entries name that group and that account by, one
 *   per line, as 32 hex digits;
 * - `kind`: the kind of the volume descriptor 3 is on, as the system names
 *   it, then 1 where the system marks that volume local and 0 where it does
 *   not, as one line (sqlite_explorer_volume_kind);
 * - `empty`: `1` where the directory open at descriptor 3 has no entry but
 *   `.` and `..`, `0` where it has one, read through that descriptor and
 *   never by name (sqlite_explorer_directory_empty); a descriptor that only
 *   names the directory (Linux O_PATH) gives no answer;
 * - `bare KIND NAME` (macOS): makes NAME in the folder open at descriptor
 *   3 with nothing that folder hands down, as a directory of mode 0700 for
 *   KIND `directory` or an empty file of mode 0600 for KIND `file`
 *   (sqlite_explorer_make_bare), and prints what is then at the name as
 *   `DEVICE NUMBER OWNER` in decimal and then its list as `read 1` prints
 *   it, or `exists` where something was at the name already; it ends with
 *   status 3 where the system refuses this account the name there;
 * - `mounted`: the id of the account that mounted the volume descriptor 3
 *   is on, then 1 where that volume ignores owners and 0 where it does not,
 *   as one line (sqlite_explorer_volume_owner, macOS);
 * - `at NAME DEVICE NUMBER` (macOS): the stored list of the file NAME in the
 *   folder open at descriptor 3, for a file this account cannot open, read
 *   without following a link (sqlite_explorer_entries_at): `changed` where
 *   that is not a regular file with that device and number (decimal, as lstat
 *   gives them), else its owner, group and mode as one line of decimal
 *   numbers, then its list as `read 1` prints it;
 * - `defaults N` (Linux): one line for each of descriptors 3 to 2 + N: `-`
 *   where the directory hands down no entries, or its `default:` entries
 *   as `getfacl -c -p -n -E` prints them, in the kernel's order, separated
 *   by spaces;
 * - `entries N` (Linux): as `defaults N`, with the entries the directory
 *   has for itself first, as `getfacl -c -p -n -E` prints those where it
 *   has some past its mode; `-` where it has neither;
 * - `nfs4 N` (Linux): one line for each of descriptors 3 to 2 + N: `+`
 *   where the directory has an NFSv4 access list (system.nfs4_acl), `-`
 *   where it has none;
 * - `changes N` (Linux): one line for each of descriptors 3 to 2 + N: whom
 *   the directory's NFSv4 access list lets change it besides its owner, as
 *   the library's own check of a folder reads it (nfs4_changes_folder): `+`
 *   another principal, also for a list not in its form, `g` only the
 *   directory's group, `-` no one, also where it has no list or its volume
 *   keeps none, `?` where the system did not give the list.
 * Anything else, and any other failure, ends with status 1 and prints
 * nothing more.
 *
 * Its first line, written before the library is loaded or a descriptor is
 * used, is `started`: a start that says nothing at all is told from one that
 * started and then gave no answer (src/posixAccessEntries.ts).
 */

import * as sqlite from "tjs:sqlite";

const MAGIC = 0x012cc16d;
const HEAD = 44;
const ENTRY = 24;

// The library's own words for a list the system refused to set or to show.
const refusal = (error, status) => (/^The access list could not be (set|read)\.$/.test(String(error?.message ?? error)) ? status : 1);

// The volume keeps no lists: its change is refused, and nothing is on it.
const keepsNone = error => String(error?.message ?? error) === 'This volume keeps no access lists.';

const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');

const out = tjs.stdout.getWriter();

/** A list in its external form as `read` prints it; undefined where it is not in that form. */
function listLine(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = bytes.length >= HEAD ? view.getUint32(36, true) : -1;
  // The layout this reads: a tag, two unused ids, the count, the list's flags, the entries.
  if (count < 0 || view.getUint32(0, true) !== MAGIC || bytes.length !== HEAD + ENTRY * count || bytes.subarray(4, 36).some(byte => byte !== 0)) return undefined;
  const flags = view.getUint32(40, true);
  const words = flags === 0 ? [] : ['flags:' + flags.toString(16).padStart(8, '0')];
  for (let at = HEAD; at < bytes.length; at += ENTRY) words.push(hex(bytes.subarray(at, at + ENTRY)));
  return words.length === 0 ? '-' : words.join(' ');
}

const TAGS = { 1: 'user', 2: 'user', 4: 'group', 8: 'group', 16: 'mask', 32: 'other' };

/**
 * Entries in the kernel's form (version 2, then entries of a tag, rights and
 * an id) as `getfacl -c -p -n -E` prints them, each after `prefix`; none
 * for NULL, undefined where they are not in that form.
 */
function kernelEntries(raw, prefix) {
  if (raw === null || raw === undefined) return [];
  const bytes = new Uint8Array(raw);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 4 || (bytes.length - 4) % 8 !== 0 || view.getUint32(0, true) !== 2) return undefined;
  const words = [];
  for (let at = 4; at < bytes.length; at += 8) {
    const tag = view.getUint16(at, true);
    const rights = view.getUint16(at + 2, true);
    if (!TAGS[tag] || rights > 7) return undefined;
    // Only a named account or group has an id of its own.
    const id = tag === 2 || tag === 8 ? String(view.getUint32(at + 4, true)) : '';
    words.push(`${prefix}${TAGS[tag]}:${id}:${rights & 4 ? 'r' : '-'}${rights & 2 ? 'w' : '-'}${rights & 1 ? 'x' : '-'}`);
  }
  return words;
}

/**
 * Linux: entries as `getfacl -c -p -n -E` prints them, in the kernel's form
 * and order (by tag, named ones by id). Where named entries come without a
 * mask, the mask `setfacl` makes: what the group's entry and every named one
 * allow together. Undefined for a word not of that form.
 */
function kernelForm(lines) {
  const entries = [];
  for (const line of lines) {
    const words = /^(user|group|mask|other):(\d{0,10}):([r-])([w-])([x-])$/.exec(line);
    if (!words) return undefined;
    const named = words[2] !== '';
    const id = named ? Number(words[2]) : 0xffffffff;
    if (named && (words[1] === 'mask' || words[1] === 'other' || id >= 0xffffffff)) return undefined;
    const tag = { user: named ? 2 : 1, group: named ? 8 : 4, mask: 16, other: 32 }[words[1]];
    entries.push({ tag, id, rights: (words[3] === 'r' ? 4 : 0) | (words[4] === 'w' ? 2 : 0) | (words[5] === 'x' ? 1 : 0) });
  }
  if (entries.some(entry => entry.tag === 2 || entry.tag === 8) && !entries.some(entry => entry.tag === 16)) {
    const rights = entries.filter(entry => entry.tag === 2 || entry.tag === 4 || entry.tag === 8).reduce((all, entry) => all | entry.rights, 0);
    entries.push({ tag: 16, id: 0xffffffff, rights });
  }
  entries.sort((left, right) => left.tag - right.tag || left.id - right.id);
  const bytes = new Uint8Array(4 + 8 * entries.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 2, true);
  entries.forEach((entry, index) => {
    view.setUint16(4 + 8 * index, entry.tag, true);
    view.setUint16(6 + 8 * index, entry.rights, true);
    view.setUint32(8 + 8 * index, entry.id, true);
  });
  return bytes;
}

async function main() {
  const [library, mode, ...rest] = tjs.args.slice(3);
  const db = new sqlite.Database(':memory:');
  db.loadExtension(library, 'sqlite3_sqliteexplorerentries_init');
  // The values go as one array: a single one would be taken for named values.
  const one = (sql, ...values) => db.prepare(sql).all(values)[0]?.value;
  const lines = [];
  let count = rest[0];
  let refused = 1;
  // 3: the removal was refused; 4: refused on a volume that keeps no lists.
  let kept = 0;
  if (mode === 'clear' && rest.length === 0) {
    count = '1';
    refused = 3;
    try {
      one('SELECT sqlite_explorer_set_entries(3, NULL) AS value');
    } catch (error) {
      kept = keepsNone(error) ? 4 : refusal(error, 3);
      if (kept === 1) return 1;
    }
  }
  if ((mode === 'read' || refused === 3) && /^[1-9]$/.test(count ?? '')) {
    for (let fd = 3; fd < 3 + Number(count); fd++) {
      let raw;
      try {
        raw = one('SELECT sqlite_explorer_entries(?) AS value', fd);
      } catch (error) {
        return refusal(error, refused);
      }
      if (raw === null || raw === undefined) {
        lines.push('-');
        continue;
      }
      if (kept) return 3;
      const line = listLine(new Uint8Array(raw));
      if (line === undefined) return 1;
      lines.push(line);
    }
  } else if (mode === 'write' && rest.length === 0) {
    let text = '';
    const input = tjs.stdin.getReader();
    const decoder = new TextDecoder();
    for (let next; !(next = await input.read()).done;) text += decoder.decode(next.value, { stream: true });
    let flags = 0;
    const entries = [];
    const own = [];
    for (const line of text.split('\n')) {
      if (line === '') continue;
      const words = /^flags:([0-9a-f]{8})$/.exec(line);
      if (words) flags = parseInt(words[1], 16);
      else if (/^[0-9a-f]{48}$/.test(line)) entries.push(line);
      else if (/^(user|group|mask|other):/.test(line)) own.push(line);
      else return 1;
    }
    let list = null;
    if (own.length > 0) {
      // Linux: a file's own entries, never beside a stored list's words.
      if (entries.length > 0 || flags !== 0) return 1;
      list = kernelForm(own);
      if (!list) return 1;
    } else if (entries.length > 0 || flags !== 0) {
      // A list with nothing in it reads back as no list.
      list = new Uint8Array(HEAD + ENTRY * entries.length);
      const view = new DataView(list.buffer);
      view.setUint32(0, MAGIC, true);
      view.setUint32(36, entries.length, true);
      view.setUint32(40, flags, true);
      entries.forEach((entry, index) => {
        for (let at = 0; at < ENTRY; at++) list[HEAD + ENTRY * index + at] = parseInt(entry.slice(2 * at, 2 * at + 2), 16);
      });
    }
    one('SELECT sqlite_explorer_set_entries(3, ?) AS value', list);
  } else if (mode === 'ids' && rest.length === 2 && rest.every(id => /^\d{1,10}$/.test(id))) {
    const ids = new Uint8Array(one('SELECT sqlite_explorer_member_ids(?, ?) AS value', Number(rest[0]), Number(rest[1])));
    if (ids.length !== 32) return 1;
    lines.push(hex(ids.subarray(0, 16)), hex(ids.subarray(16)));
  } else if ((mode === 'defaults' || mode === 'entries') && rest.length === 1 && /^[1-9]$/.test(count)) {
    for (let fd = 3; fd < 3 + Number(count); fd++) {
      const words = [];
      // `entries`: also those the directory has for itself, first, as `getfacl` prints them.
      for (const [sql, prefix] of [
        ...(mode === 'entries' ? [["SELECT sqlite_explorer_handed_down(?, 'access') AS value", '']] : []),
        ['SELECT sqlite_explorer_handed_down(?) AS value', 'default:']
      ]) {
        const read = kernelEntries(one(sql, fd), prefix);
        if (read === undefined) return 1;
        words.push(...read);
      }
      lines.push(words.length === 0 ? '-' : words.join(' '));
    }
  } else if (mode === 'nfs4' && rest.length === 1 && /^[1-9]$/.test(count)) {
    for (let fd = 3; fd < 3 + Number(count); fd++) {
      lines.push(one("SELECT sqlite_explorer_handed_down(?, 'nfs4') IS NOT NULL AS value", fd) ? '+' : '-');
    }
  } else if (mode === 'changes' && rest.length === 1 && /^[1-9]$/.test(count)) {
    for (let fd = 3; fd < 3 + Number(count); fd++) {
      let value;
      try {
        value = one("SELECT sqlite_explorer_handed_down(?, 'nfs4 adds') AS value", fd);
      } catch (error) {
        if (refusal(error, 2) !== 2) return 1;
        lines.push('?');
        continue;
      }
      const line = value === null || value === undefined ? '-' : ['-', 'g', '+'][Number(value)];
      if (!line) return 1;
      lines.push(line);
    }
  } else if (mode === 'at' && rest.length === 3 && /^[^/]{1,255}$/.test(rest[0]) && rest[0] !== '.' && rest[0] !== '..'
    && /^\d{1,20}$/.test(rest[1]) && /^\d{1,20}$/.test(rest[2])) {
    const raw = one('SELECT sqlite_explorer_entries_at(3, ?, ?, ?) AS value', rest[0], rest[1], rest[2]);
    if (raw === 'changed') {
      lines.push('changed');
    } else {
      if (raw === null || raw === undefined || typeof raw === 'string') return 1;
      const bytes = new Uint8Array(raw);
      if (bytes.length < 12) return 1;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      lines.push(`${view.getUint32(0, true)} ${view.getUint32(4, true)} ${view.getUint32(8, true)}`);
      const list = bytes.subarray(12);
      if (list.length === 0) {
        lines.push('-');
      } else {
        const listView = new DataView(list.buffer, list.byteOffset, list.byteLength);
        const count = list.length >= HEAD ? listView.getUint32(36, true) : -1;
        if (count < 0 || listView.getUint32(0, true) !== MAGIC || list.length !== HEAD + ENTRY * count || list.subarray(4, 36).some(byte => byte !== 0)) return 1;
        const flags = listView.getUint32(40, true);
        const words = flags === 0 ? [] : ['flags:' + flags.toString(16).padStart(8, '0')];
        for (let at = HEAD; at < list.length; at += ENTRY) words.push(hex(list.subarray(at, at + ENTRY)));
        lines.push(words.length === 0 ? '-' : words.join(' '));
      }
    }
  } else if (mode === 'nfs4copy' && rest.length === 0) {
    let copied;
    try {
      copied = one('SELECT sqlite_explorer_nfs4_copy(3, 4) AS value');
    } catch (error) {
      return String(error?.message ?? error) === 'The access list was not kept.' ? 3 : refusal(error, 3);
    }
    if (copied !== 0 && copied !== 1) return 1;
    lines.push(copied === 1 ? 'copied' : 'none');
  } else if (mode === 'empty' && rest.length === 0) {
    const empty = one('SELECT sqlite_explorer_directory_empty(3) AS value');
    if (empty !== 0 && empty !== 1) return 1;
    lines.push(String(empty));
  } else if (mode === 'bare' && rest.length === 2 && (rest[0] === 'directory' || rest[0] === 'file')
    && /^[^/]{1,255}$/.test(rest[1]) && rest[1] !== '.' && rest[1] !== '..') {
    let made;
    try {
      made = one('SELECT sqlite_explorer_make_bare(3, ?, ?) AS value', rest[1], rest[0]);
    } catch (error) {
      return String(error?.message ?? error) === 'The system refused it.' ? 3 : 1;
    }
    if (made === 'exists') {
      lines.push('exists');
    } else {
      // Its device, number and owner, low byte first, then its list, or nothing where it has none.
      const bytes = made instanceof ArrayBuffer || ArrayBuffer.isView(made) ? new Uint8Array(made.buffer ?? made, made.byteOffset ?? 0, made.byteLength) : undefined;
      if (!bytes || bytes.length < 20) return 1;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const line = bytes.length === 20 ? '-' : listLine(bytes.subarray(20));
      if (line === undefined) return 1;
      lines.push(`${view.getBigUint64(0, true)} ${view.getBigUint64(8, true)} ${view.getUint32(16, true)}`, line);
    }
  } else if (mode === 'kind' && rest.length === 0) {
    const kind = one('SELECT sqlite_explorer_volume_kind(3) AS value');
    if (typeof kind !== 'string' || !/^[a-z0-9_]{1,15} [01]$/.test(kind)) return 1;
    lines.push(kind);
  } else if (mode === 'mounted' && rest.length === 0) {
    const mounted = one('SELECT sqlite_explorer_volume_owner(3) AS value');
    if (typeof mounted !== 'string' || !/^[0-9]{1,10} [01]$/.test(mounted)) return 1;
    lines.push(mounted);
  } else {
    return 1;
  }
  if (lines.length > 0) await out.write(new TextEncoder().encode(lines.join('\n') + '\n'));
  return kept;
}

let status = 1;
try {
  await out.write(new TextEncoder().encode('started\n'));
  status = await main();
} catch {
  // No answer.
}
tjs.exit(status);
