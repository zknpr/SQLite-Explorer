/**
 * Who may change a folder on Windows, read from the owner and access list of
 * the folder and of each folder above it: what `othersMayChange` and
 * `othersCanRenameIn` in folderAccess.ts answer on macOS and Linux from
 * owners and modes.
 *
 * The accounts that count as this one are those the runtime library's check
 * of the files beside a database trusts (`trusted_account` in
 * src/runtime/query-plan.c): this account, SYSTEM, Administrators and
 * TrustedInstaller. An entry for any other account or group counts, a group
 * this account is in included; an entry that refuses is not read, so a list
 * counts as letting others in where one of its entries does. An entry that
 * only passes on to what is made inside does not count.
 *
 * A folder counts as one another account may change where that account may
 * take the folder away (delete or rename it: DELETE on it, or
 * FILE_DELETE_CHILD on the folder above) and may make a folder in the folder
 * above (FILE_ADD_SUBDIRECTORY); changing a list or an owner, or owning the
 * folder, lets it do both. A link or junction on the way to a folder counts
 * as one another account may change: its own owner and list are not read.
 *
 * The lists, and this account's id, are read by one PowerShell process
 * (`Get-Acl`) for all the folders at once. A volume without access lists
 * (FAT, exFAT) reports no list; there every account that reaches a folder
 * may change it.
 */

import path from 'path';
import { folderWhereThroughRuntime } from './runtimeWriteLock';

type NodeFs = typeof import('node:fs');

/** A member of a local group: its SID, and whether it is a group itself. */
export interface GroupMember {
  sid: string;
  group: boolean;
}

/** Reads owners and lists on Windows; tests put another in its place (`windowsFolderSecurity.reader`). */
export interface FolderSecurityReader {
  /**
   * This account's id (SID) and each path's security descriptor as SDDL (owner
   * and list), undefined for one that could not be read; undefined when the
   * reading could not be done. With `members`, also the members of each
   * group of this machine (Get-LocalGroupMember) that an entry of the first
   * path's list names, by the group's SID: undefined for one whose members
   * could not be read, absent for a SID that names no group of this machine.
   */
  read(paths: readonly string[], members?: boolean, drive?: string): {
    account: string;
    lists: (string | undefined)[];
    members?: ReadonlyMap<string, readonly GroupMember[] | undefined>;
    /**
     * With `members`, the kind of each SID of a domain, of this machine or of
     * Microsoft Entra ID that the lists after the first name, where this
     * machine's accounts resolve it (Get-LocalUser, Get-LocalGroup); absent
     * for one they do not.
     */
    kinds?: ReadonlyMap<string, 'user' | 'group'>;
    /** With `drive` (a letter), its kind as GetDriveTypeW numbers it; undefined where it could not be read. */
    driveType?: number;
    /**
     * Whether this account is this machine's built-in Administrator (RID
     * 500), whose SID SDDL writes as LA, so that the lists name this account
     * by that alias.
     */
    localAdministrator?: boolean;
  } | undefined;
}

const SYSTEM = 'S-1-5-18';
const ADMINISTRATORS = 'S-1-5-32-544';
const TRUSTED_INSTALLER = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464';
const OWNER_RIGHTS = 'S-1-3-4';
const EVERYONE = 'S-1-1-0';
const ANONYMOUS = 'S-1-5-7';
const NULL_SID = 'S-1-0-0';
const AUTHENTICATED_USERS = 'S-1-5-11';
/**
 * The SDDL short names of the accounts and groups read here; every other short
 * name is a group or account of others whose members are not known. The
 * BUILTIN groups are this machine's, read with Get-LocalGroupMember.
 */
const ALIASES: Record<string, string> = {
  SY: SYSTEM, BA: ADMINISTRATORS, OW: OWNER_RIGHTS, CO: 'S-1-3-0', WD: EVERYONE, AN: ANONYMOUS,
  AU: 'S-1-5-11', NU: 'S-1-5-2', IU: 'S-1-5-4', SU: 'S-1-5-6',
  BU: 'S-1-5-32-545', BG: 'S-1-5-32-546', PU: 'S-1-5-32-547', AO: 'S-1-5-32-548', SO: 'S-1-5-32-549', PO: 'S-1-5-32-550',
  BO: 'S-1-5-32-551', RE: 'S-1-5-32-552', RU: 'S-1-5-32-554', RD: 'S-1-5-32-555', NO: 'S-1-5-32-556', MU: 'S-1-5-32-558',
  LU: 'S-1-5-32-559', IS: 'S-1-5-32-568', CY: 'S-1-5-32-569', ER: 'S-1-5-32-573', CD: 'S-1-5-32-574', RA: 'S-1-5-32-575',
  ES: 'S-1-5-32-576', MS: 'S-1-5-32-577', HA: 'S-1-5-32-578', AA: 'S-1-5-32-579', RM: 'S-1-5-32-580'
};

const DELETE = 0x10000;
const WRITE_DAC = 0x40000;
const WRITE_OWNER = 0x80000;
const GENERIC_ALL = 0x10000000;
const GENERIC_WRITE = 0x40000000;
const ADD_FILE = 0x2;
const ADD_SUBDIRECTORY = 0x4;
const DELETE_CHILD = 0x40;
/** Take a folder away from its name: on the folder itself. */
const TAKE_AWAY = DELETE | WRITE_DAC | WRITE_OWNER | GENERIC_ALL;
/** Take what is in a folder away from its name: on the folder above. */
const TAKE_CHILD_AWAY = DELETE_CHILD | WRITE_DAC | WRITE_OWNER | GENERIC_ALL;
/** Make a folder in a folder. */
const PUT_IN = ADD_SUBDIRECTORY | WRITE_DAC | WRITE_OWNER | GENERIC_ALL | GENERIC_WRITE;
/** Change a file: write or append to it, change its list or owner (`CHANGES_THE_FILE` in src/runtime/query-plan.c). */
const CHANGES_THE_FILE = 0x2 | 0x4 | WRITE_DAC | WRITE_OWNER | GENERIC_ALL | GENERIC_WRITE;
/** Add a file to a folder (`ADDS_A_FILE` there). */
const ADDS_A_FILE = ADD_FILE | WRITE_DAC | WRITE_OWNER | GENERIC_ALL | GENERIC_WRITE;
/** Add, remove or rename what is in a folder. */
const CHANGE_NAMES = ADD_FILE | ADD_SUBDIRECTORY | DELETE_CHILD | WRITE_DAC | WRITE_OWNER | GENERIC_ALL | GENERIC_WRITE;

/** The rights an SDDL entry writes in letters, as numbers. */
const RIGHTS: Record<string, number> = {
  GA: GENERIC_ALL, GR: 0x80000000, GW: GENERIC_WRITE, GX: 0x20000000,
  RC: 0x20000, SD: DELETE, WD: WRITE_DAC, WO: WRITE_OWNER,
  RP: 0x10, WP: 0x20, CC: 0x1, DC: 0x2, LC: 0x4, SW: 0x8, LO: 0x80, DT: 0x40, CR: 0x100,
  FA: 0x1f01ff, FR: 0x120089, FW: 0x120116, FX: 0x1200a0,
  KA: 0xf003f, KR: 0x20019, KW: 0x20006, KX: 0x20019
};

interface Descriptor {
  owner?: string;
  /**
   * Undefined for a descriptor without a list, which lets every account in.
   * `plain`: an entry that allows or refuses with no condition and no object
   * type; `known`: its rights were all read (an unknown right counts as every
   * right).
   */
  entries?: { allows: boolean; plain: boolean; known: boolean; inheritOnly: boolean; rights: number; account: string }[];
}

/** `aliases`: the ones SDDL writes for accounts of this machine (LA), as this reading resolved them. */
function sidOf(name: string, aliases?: Readonly<Record<string, string>>): string {
  return aliases?.[name] ?? ALIASES[name] ?? name;
}

/** Reads SDDL text; undefined for text this does not read, which counts as a list that lets others in. */
export function parseDescriptor(sddl: string, aliases?: Readonly<Record<string, string>>): Descriptor | undefined {
  const text = sddl.trim();
  const owner = /(?:^|[)\]])O:([A-Za-z0-9-]+?)(?=[GDS]:|$)/.exec(text)?.[1];
  const dacl = /D:([A-Z_]*)((?:\([^()]*\))*)(?=S:|$)/.exec(text);
  if (!dacl) return undefined;
  const [, flags, body] = dacl;
  if (flags.includes('NO_ACCESS_CONTROL')) return { owner: owner && sidOf(owner, aliases) };
  const entries: NonNullable<Descriptor['entries']> = [];
  for (const entry of body ? body.slice(1, -1).split(')(') : []) {
    const [type, entryFlags, rightsText, , , account] = entry.split(';');
    if (account === undefined) return undefined;
    let rights: number;
    let known = true;
    if (/^0x[0-9a-fA-F]+$/.test(rightsText)) rights = Number.parseInt(rightsText.slice(2), 16);
    else if (/^(?:[A-Z]{2})*$/.test(rightsText)) {
      rights = 0;
      for (let at = 0; at < rightsText.length; at += 2) {
        const right = RIGHTS[rightsText.slice(at, at + 2)];
        // A right this does not know counts as every right.
        if (right === undefined) known = false;
        rights |= right ?? 0xffffffff;
      }
    } else return undefined;
    entries.push({
      // Plain, object and callback entries that allow; every other kind refuses or audits.
      allows: ['A', 'OA', 'XA', 'ZA'].includes(type),
      plain: type === 'A' || type === 'D',
      known,
      inheritOnly: entryFlags.includes('IO'),
      rights: rights >>> 0,
      account: sidOf(account, aliases)
    });
  }
  return { owner: owner && sidOf(owner, aliases), entries };
}

function trusted(account: string, me: string): boolean {
  return account === me || account === SYSTEM || account === ADMINISTRATORS || account === TRUSTED_INSTALLER;
}

/** Whether another account than `me` and the trusted ones owns the folder or is let any of `rights` on it. */
function lets(descriptor: Descriptor | undefined, rights: number, me: string): boolean {
  if (!descriptor || descriptor.owner === undefined || !trusted(descriptor.owner, me)) return true;
  if (!descriptor.entries) return true;
  return descriptor.entries.some(entry => entry.allows && !entry.inheritOnly && (entry.rights & rights) !== 0
    && !trusted(entry.account, me) && entry.account !== OWNER_RIGHTS);
}

/** The folder and every folder above it to its volume's root, the folder first. */
function foldersUp(folder: string): string[] {
  const chain: string[] = [];
  for (let at = path.win32.resolve(folder); ; at = path.win32.dirname(at)) {
    chain.push(at);
    if (path.win32.dirname(at) === at) return chain;
  }
}

/** Whether a link or junction is on the way to `folder`, written as it is. */
function linkOnTheWay(fs: NodeFs, folder: string): boolean {
  return foldersUp(folder).some(at => {
    try {
      return fs.lstatSync(at).isSymbolicLink();
    } catch {
      return false;
    }
  });
}

/**
 * PowerShell's Get-Acl, in one process for all the paths. The paths go in on
 * its standard input, not on its command line, which other programs on the
 * machine can read: one per line, each UTF-16 unit as four hex digits, so
 * that the console's code page cannot change them. The script keeps to what
 * PowerShell allows in Constrained Language Mode, where AppLocker or App
 * Control puts it: there no method of a .NET type other than its core types
 * may be called (measured on Windows 11), so the account is read from
 * whoami.exe when WindowsIdentity is refused, and the lines are read from
 * $input and decoded with string methods and casts only.
 */
const READ_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "try { $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value } catch { $w = (& \"$env:SystemRoot\\System32\\whoami.exe\" /user /fo csv /nh) -join ''; $me = $w.Substring($w.LastIndexOf(',') + 1).Trim('\"') }",
  "'U ' + $me",
  // SDDL writes the SID of this machine's built-in Administrator (RID 500) as LA:
  // where that is this account, which Get-LocalUser finds only among this
  // machine's accounts, the lists name this account so.
  "if ($me -like 'S-1-5-21-*-500') { try { $null = Get-LocalUser -SID $me; 'A LA' } catch { } }",
  "$members = $false",
  "$drive = $null",
  "$first = $null",
  '$later = @()',
  'foreach ($line in $input) {',
  '  $line = "$line".Trim()',
  "  if ($line -eq '') { continue }",
  "  if ($line -eq 'G') { $members = $true; continue }",
  "  if ($line -match '^V[A-Za-z]$') { $drive = $line.Substring(1, 1); continue }",
  "  $at = ''",
  "  for ($i = 0; $i + 4 -le $line.Length; $i += 4) { $at += [char][int]('0x' + $line.Substring($i, 4)) }",
  "  try { $sddl = (Get-Acl -LiteralPath $at).Sddl; if ($first -eq $null) { $first = $sddl } else { $later += $sddl }; 'L ' + $sddl } catch { if ($first -eq $null) { $first = '' }; 'E' }",
  '}',
  // The kind of the drive the first path is on, as GetDriveTypeW numbers it:
  // DriveInfo, which Constrained Language Mode refuses, and there CIM.
  'if ($drive) {',
  "  $type = '?'",
  "  try { $type = [int]([System.IO.DriveInfo]::new($drive + ':\\').DriveType) } catch {",
  "    try { $disk = @(Get-CimInstance -ClassName Win32_LogicalDisk -Filter (\"DeviceID='\" + $drive + \":'\")); if ($disk.Count -eq 1) { $type = [int]$disk[0].DriveType } } catch { }",
  '  }',
  "  'V ' + $type",
  '}',
  // Whether each SID of a domain, of this machine or of Entra ID that the
  // other lists name is a user or a group of this machine's; one this
  // machine's accounts do not resolve is not said.
  'if ($members -and $later.Count -gt 0) {',
  '  $kinds = @{}',
  "  foreach ($s in $later) { foreach ($m in [regex]::Matches($s, 'S-1-(?:5-21|12-1)(?:-[0-9]+)+')) { $kinds[$m.Value] = $true } }",
  '  foreach ($sid in @($kinds.Keys)) {',
  "    try { $null = Get-LocalUser -SID $sid; 'K ' + $sid + ' user' } catch { try { $null = Get-LocalGroup -SID $sid; 'K ' + $sid + ' group' } catch { } }",
  '  }',
  '}',
  // The groups of this machine an entry of the first list names: BUILTIN ones by
  // their short names, the others by SID (S-1-5-21-...), each asked once.
  'if ($members -and $first) {',
  `  $short = @{ ${Object.entries(ALIASES).filter(([, sid]) => sid.startsWith('S-1-5-32-')).map(([name, sid]) => `${name} = '${sid}'`).join('; ')} }`,
  '  $asked = @{}',
  "  foreach ($entry in ($first -split '\\(')) {",
  "    $fields = $entry.TrimEnd(')') -split ';'",
  '    if ($fields.Count -lt 6) { continue }',
  '    $sid = $fields[5]',
  '    if ($short.ContainsKey($sid)) { $sid = $short[$sid] }',
  "    if (($sid -like 'S-1-5-32-*' -or $sid -like 'S-1-5-21-*') -and -not $asked.ContainsKey($sid)) { $asked[$sid] = $true }",
  '  }',
  '  if ($asked.Count -gt 0) {',
  '    try { $groups = @(Get-LocalGroup) } catch { $groups = $null }',
  '    foreach ($sid in $asked.Keys) {',
  "      if ($groups -eq $null) { 'G ' + $sid + ' ?'; continue }",
  '      $group = $null',
  '      foreach ($g in $groups) { if ($g.SID.Value -eq $sid) { $group = $g } }',
  '      if ($group -eq $null) { continue }',
  "      try { $found = @(Get-LocalGroupMember -Group $group); 'G ' + $sid; foreach ($m in $found) { 'M ' + $sid + ' ' + $m.SID.Value + ' ' + $m.ObjectClass } } catch { 'G ' + $sid + ' ?' }",
  '    }',
  '  }',
  '}'
].join('\n');

/**
 * The environment Windows PowerShell is started with: this process's, without
 * PSModulePath. Windows PowerShell then finds its own modules, Get-Acl's among
 * them. A module path inherited from PowerShell 7, as in an editor started
 * from its terminal, lists that version's modules first, which Windows
 * PowerShell cannot load.
 */
export function powerShellEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.toLowerCase() === 'psmodulepath') delete env[name];
  }
  return env;
}

/** The reader that starts PowerShell; `preamble` goes before its script (tests set a language mode there). */
export function powerShellReader(preamble = ''): FolderSecurityReader {
  // Required here: this module is bundled for VS Code for the Web too, where this is never reached.
  const childProcess = require('child_process') as typeof import('child_process');
  const system = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  // PowerShell's -EncodedCommand takes the script as UTF-16LE in Base64.
  const encoded = Buffer.from(preamble === '' ? READ_SCRIPT : `${preamble}\n${READ_SCRIPT}`, 'utf16le').toString('base64');
  return {
    read(paths, members, drive) {
      const input = (members ? 'G\n' : '') + (drive && /^[A-Za-z]$/.test(drive) ? `V${drive}\n` : '') + paths.map(at => Array.from({ length: at.length }, (_, i) => at.charCodeAt(i).toString(16).padStart(4, '0')).join('')).join('\n') + '\n';
      const answer = childProcess.spawnSync(
        path.win32.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        { input, encoding: 'utf8', windowsHide: true, timeout: 20_000, maxBuffer: 1 << 20, env: powerShellEnvironment() }
      );
      if (answer.status !== 0) return undefined;
      const all = answer.stdout.split(/\r?\n/);
      const lines = all.filter(line => /^(U |L |E$)/.test(line));
      const account = /^U (S-1-[0-9-]+)$/.exec(lines[0] ?? '')?.[1];
      if (account === undefined || lines.length !== paths.length + 1) return undefined;
      const lists = lines.slice(1).map(line => (line === 'E' ? undefined : line.slice(2)));
      const typed = all.map(line => /^V ([0-9]+)$/.exec(line)).find(match => match);
      const driveType = typed ? Number(typed[1]) : undefined;
      const localAdministrator = (all.includes('A LA') && /^S-1-5-21-[0-9-]+-500$/.test(account)) || undefined;
      if (!members) return { account, lists, driveType, localAdministrator };
      const kinds = new Map<string, 'user' | 'group'>();
      for (const line of all) {
        const kind = /^K (S-1-[0-9-]+) (user|group)$/.exec(line);
        if (kind) kinds.set(kind[1]!, kind[2] as 'user' | 'group');
      }
      const found = new Map<string, GroupMember[] | undefined>();
      for (const line of all) {
        const group = /^G (S-1-[0-9-]+)( \?)?$/.exec(line);
        if (group) found.set(group[1]!, group[2] ? undefined : found.get(group[1]!) ?? []);
        if (!/^M /.test(line)) continue;
        const member = /^M (S-1-[0-9-]+) (S-1-[0-9-]+) (\S+)$/.exec(line);
        // A member line of a form not read here leaves its group unknown; one whose group cannot be read, the whole read.
        const of = /^M (S-1-[0-9-]+) /.exec(line)?.[1];
        if (of === undefined) return undefined;
        if (!member || !found.get(of)) found.set(of, undefined);
        else found.get(of)!.push({ sid: member[2]!, group: member[3] !== 'User' });
      }
      return { account, lists, members: found, kinds, driveType, localAdministrator };
    }
  };
}

/** The reader the checks use; tests put another in its place. */
export const windowsFolderSecurity: { reader: FolderSecurityReader | undefined } = { reader: undefined };

function readerOf(): FolderSecurityReader {
  return windowsFolderSecurity.reader ??= powerShellReader();
}

/** The descriptors of `folders` and this account's id, or undefined where they could not be read; with `members`, as `FolderSecurityReader.read`. */
function descriptors(paths: readonly string[], members = false, drive?: string): {
  me: string;
  of: (at: string) => Descriptor | undefined;
  members?: ReadonlyMap<string, readonly GroupMember[] | undefined>;
  kinds?: ReadonlyMap<string, 'user' | 'group'>;
  driveType?: number;
} | undefined {
  const read = drive === undefined ? readerOf().read(paths, members) : readerOf().read(paths, members, drive);
  if (!read) return undefined;
  const aliases = read.localAdministrator ? { LA: read.account } : undefined;
  const parsed = new Map(paths.map((at, index) => [at, read.lists[index] === undefined ? undefined : parseDescriptor(read.lists[index]!, aliases)]));
  return { me: read.account, of: at => parsed.get(at), members: members ? read.members : undefined, kinds: members ? read.kinds : undefined, driveType: read.driveType };
}

/** Whether `descriptor` is of a folder on a volume that keeps no access lists. */
function keepsNoListsHere(descriptor: Descriptor | undefined): boolean {
  return descriptor !== undefined && descriptor.entries === undefined;
}

/** Read a file's data, or change its list or owner to read it. */
const READS_THE_FILE = 0x1 | 0x80000000 | GENERIC_ALL | WRITE_DAC | WRITE_OWNER;

/**
 * Who besides this account and the trusted ones may read the file at `file`,
 * by its owner and list: `others` where another account owns it or an entry
 * lets one read it, `none` where neither, `unlisted` on a volume that keeps
 * no access lists (FAT, exFAT), where every account may; undefined where it
 * could not be read. One PowerShell process.
 */
export function windowsFileReaders(file: string): 'others' | 'none' | 'unlisted' | undefined {
  const read = descriptors([file]);
  const descriptor = read?.of(file);
  if (!read || !descriptor) return undefined;
  if (keepsNoListsHere(descriptor)) return 'unlisted';
  return lets(descriptor, READS_THE_FILE, read.me) ? 'others' : 'none';
}

/** What `judgeWindowsFolder` found. */
export interface WindowsFolderJudgement {
  /**
   * The first folder, from the folder up, that an account other than
   * this one and the trusted ones may take away, where it may also make a
   * folder in the folder above; the folder itself also where another may add, remove or
   * rename what is in it. Undefined where there is none. A folder whose list
   * could not be read counts as one they may change, and so does a link or
   * junction on the way.
   */
  changeable?: string;
  /** Whether the folder is on a volume that keeps no access lists (FAT, exFAT), where every account may change it. */
  keepsNoLists: boolean;
}

/** Who may change the folder at `folder`, by its path as written and by its real path: one PowerShell process. */
export function judgeWindowsFolder(fs: NodeFs, folder: string): WindowsFolderJudgement {
  const written = path.win32.resolve(folder);
  if (linkOnTheWay(fs, written)) return { changeable: written, keepsNoLists: false };
  let real = written;
  try {
    real = fs.realpathSync.native(written);
  } catch {
    // Judged as written.
  }
  const chains = [...new Set([written, real])].map(foldersUp);
  const read = descriptors([...new Set(chains.flat())]);
  if (!read) return { changeable: written, keepsNoLists: false };
  const keepsNoLists = keepsNoListsHere(read.of(written));
  for (const chain of chains) {
    if (lets(read.of(chain[0]), CHANGE_NAMES, read.me)) return { changeable: chain[0], keepsNoLists };
    for (let at = 0; at + 1 < chain.length; at++) {
      const here = read.of(chain[at]), above = read.of(chain[at + 1]);
      const takenAway = lets(here, TAKE_AWAY, read.me) || lets(above, TAKE_CHILD_AWAY, read.me);
      if (takenAway && lets(above, PUT_IN, read.me)) return { changeable: chain[at], keepsNoLists };
    }
  }
  return { keepsNoLists };
}

/** Whether an entry of the list lets an account other than `except`, the trusted ones and OWNER RIGHTS have any of `rights`; a descriptor without a list lets everyone. */
function listLets(descriptor: Descriptor, rights: number, except: string | undefined, me: string): boolean {
  if (!descriptor.entries) return true;
  return descriptor.entries.some(entry => entry.allows && !entry.inheritOnly && (entry.rights & rights) !== 0
    && entry.account !== except && !trusted(entry.account, me) && entry.account !== OWNER_RIGHTS);
}


/** A file beside a database that SQLite would open by name, and whether it also has another name. */
export interface BesideFile {
  path: string;
  secondName: boolean;
}

/**
 * Why each of `beside`, files SQLite would take as part of the database at
 * `databasePath`, may not be used, as the runtime library's VFS rules
 * (`beside_refusal`, `database_lets` and `others_add_files` in
 * src/runtime/query-plan.c): its owner must be an account that may change the
 * database (`mayChangeDatabase`), otherwise `owner`; every account its list
 * lets change it too, otherwise `writers`. A file that also has another name
 * is not used where accounts other than this one and the trusted ones may add
 * files to the database's folder (`second name`). A volume without access
 * lists compares no owners. What could not be read is `unread`. One program
 * start, for all of them; none where `beside` is empty.
 */
export function windowsBesideFileRefusals(databasePath: string, beside: readonly BesideFile[]): { path: string; reason: 'owner' | 'writers' | 'second name' | 'unread' }[] {
  if (beside.length === 0) return [];
  const folder = path.win32.dirname(databasePath);
  const paths = [databasePath, ...beside.map(file => file.path), ...(beside.some(file => file.secondName) ? [folder] : [])];
  const volume = volumeOf(databasePath);
  const read = descriptors(paths, true, 'drive' in volume ? volume.drive : undefined);
  const database = read?.of(databasePath);
  if (!read || !database) return beside.map(file => ({ path: file.path, reason: 'unread' as const }));
  const judge: Judge = { database, me: read.me, remote: onRemoteDrive(volume, read.driveType), members: read.members, kinds: read.kinds };
  const refusals: { path: string; reason: 'owner' | 'writers' | 'second name' | 'unread' }[] = [];
  for (const file of beside) {
    const owner = read.of(file.path)?.owner;
    if (database.entries !== undefined) {
      if (owner === undefined) {
        refusals.push({ path: file.path, reason: 'unread' });
        continue;
      }
      if (!mayChangeDatabase(owner, judge)) {
        refusals.push({ path: file.path, reason: 'owner' });
        continue;
      }
      if (writersOf(read.of(file.path)!, judge) === 'others') {
        refusals.push({ path: file.path, reason: 'writers' });
        continue;
      }
    }
    if (file.secondName) {
      const held = read.of(folder);
      const othersAdd = !held || held.owner === undefined || !trusted(held.owner, read.me) || listLets(held, ADDS_A_FILE, held.owner, read.me);
      if (othersAdd) refusals.push({ path: file.path, reason: 'second name' });
    }
  }
  return refusals;
}

/** What `mayChangeDatabase` judges by: the database's descriptor, this account, whether it is on a remote volume, the members of the groups of this machine its list names. */
interface Judge {
  database: Descriptor;
  me: string;
  remote: boolean;
  members: ReadonlyMap<string, readonly GroupMember[] | undefined> | undefined;
  kinds?: ReadonlyMap<string, 'user' | 'group'>;
}

/** Write or append to a file, change its list or its owner (`MAY_CHANGE` in src/runtime/query-plan.c). */
const MAY_CHANGE = 0x2 | 0x4 | WRITE_DAC | WRITE_OWNER;

/** The rights of MAY_CHANGE that `mask` gives, generic ones mapped as for a file (`changes_in`). */
function changesIn(mask: number): number {
  let rights = mask & MAY_CHANGE;
  if (mask & GENERIC_ALL) rights |= MAY_CHANGE;
  if (mask & GENERIC_WRITE) rights |= 0x2 | 0x4;
  return rights;
}

/**
 * Groups any account can be in by the way it logs on, and the two every
 * signed-in account is in (`logon_kinds`): Authenticated Users, NETWORK,
 * INTERACTIVE, BATCH, SERVICE, REMOTE INTERACTIVE, LOCAL, CONSOLE LOGON. On a
 * remote volume the first two: the server sees every account through a
 * network logon.
 */
const LOGON_KINDS = ['S-1-5-11', 'S-1-5-2', 'S-1-5-4', 'S-1-5-3', 'S-1-5-6', 'S-1-5-14', 'S-1-2-0', 'S-1-2-1'];
const REMOTE_LOGON_KINDS = 2;

/**
 * The ways of signing in that take a right not every user has (`by_a_right`):
 * BATCH, SERVICE, REMOTE INTERACTIVE. For a user or a guest a refusal of one
 * counts, and what it is let do does not.
 */
const BY_A_RIGHT = ['S-1-5-3', 'S-1-5-6', 'S-1-5-14'];

/** LOCAL SERVICE and NETWORK SERVICE (`KIND_SERVICE`). */
const SERVICE_ACCOUNTS = ['S-1-5-19', 'S-1-5-20'];
/**
 * What every session of LOCAL SERVICE and NETWORK SERVICE carries on this
 * machine (`service_carries`): Everyone, Authenticated Users, SERVICE, LOCAL,
 * CONSOLE LOGON and This Organization. No alias: their sessions carried
 * Users also with Authenticated Users out of Users.
 */
const SERVICE_CARRIES = [EVERYONE, AUTHENTICATED_USERS, 'S-1-5-6', 'S-1-2-0', 'S-1-2-1', 'S-1-5-15'];

/** The kinds of account `carried` tells apart (`KIND_*` in src/runtime/query-plan.c). */
type AccountKind = 'user' | 'guest' | 'computer' | 'everyone' | 'authenticated' | 'anonymous' | 'network' | 'logon' | 'service' | 'other';

/**
 * The kind of `account`, as its SID tells it (`static_kind`). A SID of a
 * domain, of this machine or of Microsoft Entra ID is a user only where the
 * reader resolved it as one of this machine's users (`kinds`), or where a
 * group of this machine the database's list names has it as a member that is
 * not a group (`members`); any other such SID, one of a domain the reader
 * cannot resolve among them, is `other`, as a group: the runtime library
 * looks it up, which the extension host cannot.
 */
function accountKind(account: string, judge: Judge): AccountKind {
  if (account === EVERYONE) return 'everyone';
  if (account === AUTHENTICATED_USERS) return 'authenticated';
  if (account === ANONYMOUS || account === NULL_SID) return 'anonymous';
  if (account === LOGON_KINDS[1]) return 'network';
  if (LOGON_KINDS.slice(2).includes(account)) return 'logon';
  if (SERVICE_ACCOUNTS.includes(account)) return 'service';
  if (/^S-1-5-21-[0-9]+-[0-9]+-[0-9]+-501$/.test(account)) return 'guest';
  if (/^S-1-5-21-[0-9]+-[0-9]+-[0-9]+-[0-9]+$/.test(account) || /^S-1-12-1-[0-9]+-[0-9]+-[0-9]+-[0-9]+$/.test(account)) {
    const resolved = judge.kinds?.get(account);
    if (resolved !== undefined) return resolved === 'user' ? 'user' : 'other';
    const listed = [...(judge.members?.values() ?? [])].flatMap(group => group ?? []).filter(member => member.sid === account);
    return listed.length > 0 && listed.every(member => !member.group) ? 'user' : 'other';
  }
  return 'other';
}

/**
 * Whether `sid` is one every member of `account`, of `kind`, carries in a
 * session (`carried` and its table in src/runtime/query-plan.c): itself; for
 * one account, Everyone, Authenticated Users but for a Guest, and the groups
 * of the ways of signing in (on a remote volume NETWORK only; a computer
 * NETWORK only); for Authenticated Users and the group of a way of signing in
 * other than NETWORK, Everyone; for LOCAL SERVICE and NETWORK SERVICE, what
 * every session of theirs carries (`SERVICE_CARRIES`), on a remote volume
 * nothing; nothing else, for any other kind.
 */
function carried(sid: string, account: string, kind: AccountKind, remote: boolean): boolean {
  if (sid === account) return true;
  const logon = LOGON_KINDS.indexOf(sid);
  switch (kind) {
    case 'user':
    case 'guest':
    case 'computer':
      if (sid === EVERYONE) return true;
      if (logon === 0) return kind !== 'guest';
      if (logon < 0 || logon >= (remote ? REMOTE_LOGON_KINDS : LOGON_KINDS.length)) return false;
      return kind !== 'computer' || logon === 1;
    case 'authenticated':
    case 'logon':
      return sid === EVERYONE;
    case 'service':
      return !remote && SERVICE_CARRIES.includes(sid);
    default:
      return false;
  }
}

/**
 * Whether `account`, of `kind`, is in `sid`: `yes` where it carries it, or,
 * for one user or computer (as the runtime library asks Authz only about
 * one), where the group of this machine by that SID has it or a group it
 * carries as a member; `no` where that group's members are all read and are
 * accounts other than it; `unknown` otherwise (a group of a domain, one whose
 * members could not be read, one with a group among them, any account that
 * is not one user or computer). Where an entry `lets` the group in, a user
 * or a guest is not in one of `BY_A_RIGHT`.
 */
function inGroup(sid: string, account: string, kind: AccountKind, judge: Judge, lets: boolean): 'yes' | 'no' | 'unknown' {
  const carries = (each: string): boolean => carried(each, account, kind, judge.remote)
    && !(lets && (kind === 'user' || kind === 'guest') && BY_A_RIGHT.includes(each));
  if (carries(sid)) return 'yes';
  if (kind !== 'user' && kind !== 'computer') return 'unknown';
  const members = judge.members?.get(sid);
  if (!members) return 'unknown';
  if (members.some(member => carries(member.sid))) return 'yes';
  return members.some(member => member.group) ? 'unknown' : 'no';
}

/**
 * Whether `account` may change the database (`database_lets`, `may_change`
 * in src/runtime/query-plan.c): this account and the trusted ones, the
 * database's owner, or an account the database's list, walked in order as
 * Windows walks it, gives any of MAY_CHANGE through the SIDs it carries and
 * the groups of this machine it is in (`inGroup`). An entry that refuses
 * one of them takes away what an earlier entry has not given; one that may
 * or may not apply to it (another group whose members are not known here, a
 * condition, an object type) and could take away what is not yet given
 * leaves it undecided, and so does a database whose list does not let it in
 * that way. Where the runtime library then asks Windows (Authz), the
 * extension host, which cannot, takes it as an account that may not change
 * the database: so a service account that the database's list lets in only
 * through an alias, as Users, may not here.
 */
function mayChangeDatabase(account: string, judge: Judge): boolean {
  const { database } = judge;
  if (trusted(account, judge.me) || account === database.owner) return true;
  if (!database.entries) return true;
  const kind = accountKind(account, judge);
  let granted = 0, refused = 0;
  for (const entry of database.entries) {
    const rights = changesIn(entry.rights);
    if (entry.inheritOnly || rights === 0) continue;
    if (entry.allows) {
      // An entry with a condition or an object type, or rights not all read, gives nothing here.
      if (entry.plain && entry.known && inGroup(entry.account, account, kind, judge, true) === 'yes') granted |= rights & ~refused;
      continue;
    }
    const applies = entry.plain ? inGroup(entry.account, account, kind, judge, false) : 'unknown';
    if (applies === 'yes') refused |= rights & ~granted;
    else if (applies === 'unknown' && (rights & ~granted) !== 0) return false;
  }
  return (granted & MAY_CHANGE) !== 0;
}

/** How a path is made whole: `fs.realpath.native`; tests put another in its place. */
export const windowsVolumes: { realpath: ((at: string) => string) | undefined } = { realpath: undefined };

/**
 * Where the database at `at` is, by its whole path as `fs.realpath.native`
 * gives it (GetFinalPathNameByHandleW, which gives a drive mapped to a share,
 * or a subst of one, as the share's UNC path): `remote` for any path but one
 * on a drive letter, and for a path that cannot be made whole; otherwise the
 * drive's letter, whose kind the reader then reads (`onRemoteDrive`).
 */
function volumeOf(at: string): { remote: true } | { drive: string } {
  // Required here: this module is bundled for VS Code for the Web too, where this is never reached.
  const realpath = windowsVolumes.realpath ?? (require('fs') as NodeFs).realpathSync.native;
  let whole: string;
  try {
    whole = realpath(at);
  } catch {
    return { remote: true };
  }
  const drive = /^(?:\\\\\?\\)?([A-Za-z]):\\/.exec(whole)?.[1];
  return drive === undefined ? { remote: true } : { drive };
}

/** GetDriveTypeW's numbers for a volume of this machine: removable, fixed, CD, RAM disk. */
const LOCAL_DRIVE_TYPES = new Set([2, 3, 5, 6]);

/**
 * Whether a database on a drive letter is on a remote volume: any kind of
 * drive but those of LOCAL_DRIVE_TYPES, and one whose kind could not be read,
 * as the runtime library's `handle_remote` decides by GetDriveTypeW.
 */
function onRemoteDrive(volume: { remote: true } | { drive: string }, driveType: number | undefined): boolean {
  return 'remote' in volume || driveType === undefined || !LOCAL_DRIVE_TYPES.has(driveType);
}

/**
 * Whether an account that may not change the database at `databasePath`
 * (`mayChangeDatabase`) may change the file at `file` beside it: `others`
 * where the file's owner is such an account, or an entry of its list lets
 * one write it, append to it or change its list or owner (a file without a
 * list lets every account), `none` where neither, `unread` where the two
 * could not be read. On a volume without access lists the database's own
 * file lets every account too, so nothing is compared (`none`). One
 * PowerShell process.
 */
export function windowsBesideFileWriters(databasePath: string, file: string): 'others' | 'none' | 'unread' {
  const volume = volumeOf(databasePath);
  const read = descriptors([databasePath, file], true, 'drive' in volume ? volume.drive : undefined);
  const database = read?.of(databasePath), beside = read?.of(file);
  if (!read || !database || !beside) return 'unread';
  if (database.entries === undefined) return 'none';
  return writersOf(beside, { database, me: read.me, remote: onRemoteDrive(volume, read.driveType), members: read.members, kinds: read.kinds });
}

/**
 * Whether an account that may not change the database (`mayChangeDatabase`)
 * may change the file whose descriptor is `beside`: its owner, or an allowed
 * entry of its list that does not only pass on to what is made inside and
 * gives any of CHANGES_THE_FILE, OWNER RIGHTS standing for its owner (the
 * runtime library's `beside_writers_let`). A file without a list lets every
 * account change it, which the database must then let Everyone.
 */
function writersOf(beside: Descriptor, judge: Judge): 'others' | 'none' | 'unread' {
  const owner = beside.owner;
  if (owner === undefined) return 'unread';
  if (!mayChangeDatabase(owner, judge)) return 'others';
  if (beside.entries === undefined) return mayChangeDatabase(EVERYONE, judge) ? 'none' : 'others';
  const writers = beside.entries
    .filter(entry => entry.allows && !entry.inheritOnly && (entry.rights & CHANGES_THE_FILE) !== 0)
    .map(entry => (entry.account === OWNER_RIGHTS ? owner : entry.account));
  return writers.every(account => mayChangeDatabase(account, judge)) ? 'none' : 'others';
}

/**
 * Where the folder recorded as `recorded` (`dev:ino` of Node's bigint stat:
 * the volume's serial number and the file index) is now on Windows, found by
 * its identity through the bundled runtime (`folderWhereThroughRuntime`);
 * `wasAt` is its path when it was recorded and names the volume. Undefined
 * where it is not on that volume any longer, or where the runtime cannot be
 * asked: the caller then goes by the path. The answer is a
 * candidate; `currentFolderPath` keeps it only where a stat there gives
 * `recorded`.
 */
export async function windowsCurrentFolderPath(recorded: string, wasAt: string): Promise<string | undefined> {
  const identity = /^([0-9]+):(-?[0-9]+)$/.exec(recorded);
  if (!identity) return undefined;
  return (await folderWhereThroughRuntime(wasAt, identity[1]!, identity[2]!)) ?? undefined;
}
