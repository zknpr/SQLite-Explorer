import './vscode_mock_setup';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import realFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { assertSidecarsUsableHere } from '../../src/pagedWritableSave';
import { runtimeWriteLock } from '../../src/runtimeWriteLock';
import { noRuntime, posixOnly, standIn, withRuntime } from './helpers/save-lock';

import { judgeWindowsFolder, parseDescriptor, powerShellEnvironment, powerShellReader, windowsBesideFileRefusals, windowsCurrentFolderPath, windowsFileReaders, windowsFolderSecurity, windowsVolumes, type GroupMember } from '../../src/windowsFolderAccess';

/** Who may change a folder on Windows, from the owners and lists of the folders on the way (lists as Get-Acl writes them). */

const ME = 'S-1-5-21-1111-2222-3333-1001';
const OTHER = 'S-1-5-21-1111-2222-3333-1002';
const TI = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464';

// As on a fresh Windows 11: the system volume's root, Users, and a profile.
const ROOT = `O:${TI}G:${TI}D:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;0x1200a9;;;BU)(A;OICIIO;SDGXGWGR;;;AU)(A;;LC;;;AU)`;
const USERS = 'O:SYG:SYD:PAI(A;OICIIO;GA;;;SY)(A;;FA;;;SY)(A;OICIIO;GA;;;BA)(A;;FA;;;BA)(A;;0x1200a9;;;BU)(A;OICIIO;GXGR;;;BU)(A;;0x1200a9;;;WD)(A;OICIIO;GXGR;;;WD)';
const PROFILE = `O:${ME}G:SYD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${ME})`;
const OWN = `O:${ME}G:SYD:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${ME})`;

function world(lists: Record<string, string | undefined>, links: string[] = [], real: Record<string, string> = {}, account: string | null = ME) {
  const asked: string[][] = [];
  windowsFolderSecurity.reader = {
    read: paths => { asked.push([...paths]); return account === null ? undefined : { account, lists: paths.map(at => lists[at]) }; }
  };
  const fs = {
    lstatSync: (at: string) => ({ isSymbolicLink: () => links.includes(at) }),
    realpathSync: { native: (at: string) => real[at] ?? at },
    statSync: (_at: string) => ({ dev: 7n, ino: 1n })
  } as unknown as typeof import('node:fs');
  return { fs, asked };
}

const ownChain = { 'C:\\': ROOT, 'C:\\Users': USERS, 'C:\\Users\\me': PROFILE, 'C:\\Users\\me\\proj': OWN };

describe('who may change a folder on Windows', () => {
  afterEach(() => { windowsFolderSecurity.reader = undefined; });

  it('finds no other account that may change a folder in this account\'s profile, with one read for every folder', () => {
    const { fs, asked } = world(ownChain);
    assert.deepEqual(judgeWindowsFolder(fs, 'C:\\Users\\me\\proj'), { keepsNoLists: false });
    assert.deepEqual(asked, [['C:\\Users\\me\\proj', 'C:\\Users\\me', 'C:\\Users', 'C:\\']]);
  });

  it('finds a folder others may add to: one that lets Users write in it, as ProgramData hands down', () => {
    const shared = 'O:BAG:SYD:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIIOID;GA;;;CO)(A;OICIID;0x1200a9;;;BU)(A;CIID;DCLCRPCR;;;BU)';
    const { fs } = world({ ...ownChain, 'C:\\ProgramData': USERS, 'C:\\ProgramData\\shared': shared });
    assert.equal(judgeWindowsFolder(fs, 'C:\\ProgramData\\shared').changeable, 'C:\\ProgramData\\shared');
  });

  it('finds a folder another account owns, or one whose list lets another change it', () => {
    let { fs } = world({ ...ownChain, 'C:\\Users\\me\\proj': OWN.replace(`O:${ME}`, `O:${OTHER}`) });
    assert.equal(judgeWindowsFolder(fs, 'C:\\Users\\me\\proj').changeable, 'C:\\Users\\me\\proj');
    ({ fs } = world({ ...ownChain, 'C:\\Users\\me\\proj': `${OWN}(A;;0x1301bf;;;${OTHER})` }));
    assert.equal(judgeWindowsFolder(fs, 'C:\\Users\\me\\proj').changeable, 'C:\\Users\\me\\proj');
  });

  it('finds a folder another account may remove or rename through the folder above', () => {
    // The profile lets another delete what is in it and make folders: proj can be replaced.
    const { fs } = world({ ...ownChain, 'C:\\Users\\me': `${PROFILE}(A;;DTLC;;;${OTHER})` });
    assert.equal(judgeWindowsFolder(fs, 'C:\\Users\\me\\proj').changeable, 'C:\\Users\\me\\proj');
    // Control: making folders alone takes nothing away (as at the volume's root, which lets everyone make one).
    const { fs: makesOnly } = world({ ...ownChain, 'C:\\Users\\me': `${PROFILE}(A;;LC;;;${OTHER})` });
    assert.equal(judgeWindowsFolder(makesOnly, 'C:\\Users\\me\\proj\\..\\proj').changeable, undefined);
  });

  it('does not count entries that refuse, that pass on only, or that are for the owner\'s rights', () => {
    const { fs } = world({ ...ownChain, 'C:\\Users\\me\\proj': `${OWN}(D;;FA;;;${OTHER})(A;OICIIO;FA;;;${OTHER})(A;;FA;;;OW)` });
    assert.equal(judgeWindowsFolder(fs, 'C:\\Users\\me\\proj').changeable, undefined);
  });

  it('counts a link on the way, a list that could not be read and an account that could not be read as others\'', () => {
    let { fs, asked } = world(ownChain, ['C:\\Users\\me']);
    assert.equal(judgeWindowsFolder(fs, 'C:\\Users\\me\\proj').changeable, 'C:\\Users\\me\\proj');
    assert.deepEqual(asked, []);
    ({ fs } = world({ ...ownChain, 'C:\\Users': undefined }));
    assert.equal(judgeWindowsFolder(fs, 'C:\\Users\\me\\proj').changeable, 'C:\\Users\\me');
    ({ fs } = world(ownChain, [], {}, null));
    assert.equal(judgeWindowsFolder(fs, 'C:\\Users\\me\\proj').changeable, 'C:\\Users\\me\\proj');
  });

  it('reads the folders on the real path as well', () => {
    const { fs, asked } = world({ ...ownChain, 'D:\\': ROOT.replace('(A;;LC;;;AU)', '(A;;LC;;;AU)(A;OICI;0x1301bf;;;AU)'), 'D:\\proj': `${OWN}(A;OICIID;0x1301bf;;;AU)` },
      [], { 'C:\\Users\\me\\proj': 'D:\\proj' });
    assert.equal(judgeWindowsFolder(fs, 'C:\\Users\\me\\proj').changeable, 'D:\\proj');
    assert.deepEqual(asked[0].slice(-2), ['D:\\proj', 'D:\\']);
  });

  it('says a volume keeps no lists, where no account is kept out', () => {
    const fat = 'O:WDG:WDD:NO_ACCESS_CONTROL';
    const { fs } = world({ 'E:\\': fat, 'E:\\db': fat });
    assert.deepEqual(judgeWindowsFolder(fs, 'E:\\db'), { changeable: 'E:\\db', keepsNoLists: true });
  });

  it('reads the rights an entry writes in letters or as a number, and an unknown right as every right', () => {
    assert.deepEqual(parseDescriptor(`O:${ME}D:(A;;0x1301bf;;;BU)(A;IO;FA;;;WD)(D;;SD;;;AU)(A;;ZZ;;;AN)(OA;;FA;;;PS)(OD;;FA;;;S-1-5-2)`), {
      owner: ME,
      entries: [
        { allows: true, plain: true, known: true, inheritOnly: false, rights: 0x1301bf, account: 'S-1-5-32-545' },
        { allows: true, plain: true, known: true, inheritOnly: true, rights: 0x1f01ff, account: 'S-1-1-0' },
        { allows: false, plain: true, known: true, inheritOnly: false, rights: 0x10000, account: 'S-1-5-11' },
        { allows: true, plain: true, known: false, inheritOnly: false, rights: 0xffffffff, account: 'S-1-5-7' },
        { allows: true, plain: false, known: true, inheritOnly: false, rights: 0x1f01ff, account: 'PS' },
        { allows: false, plain: false, known: true, inheritOnly: false, rights: 0x1f01ff, account: 'S-1-5-2' }
      ]
    });
    assert.equal(parseDescriptor('O:SYG:SY'), undefined);
    assert.equal(parseDescriptor('O:SYD:(A;;FA;;)'), undefined);
  });
});

describe('which files beside a database its own SQLite may use on Windows', () => {
  // Paths made whole as on Windows: a drive letter of a local volume stays, a share is its UNC path.
  const MAPPED: Record<string, string> = { 'Z:\\proj\\a.db': '\\\\server\\share\\proj\\a.db' };
  beforeEach(() => {
    windowsVolumes.realpath = at => {
      if (at.startsWith('Y:')) throw Object.assign(new Error('not found'), { code: 'ENOENT' });
      return MAPPED[at] ?? at;
    };
  });
  afterEach(() => { windowsFolderSecurity.reader = undefined; windowsVolumes.realpath = undefined; });

  const DB = 'C:\\Users\\me\\proj\\a.db';
  const OWN_DB = `O:${ME}G:SYD:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${ME})`;
  const fileOf = (owner: string) => `O:${owner}G:SYD:AI(A;ID;FA;;;SY)(A;ID;FA;;;${owner})`;
  const besideOf = (owner: string, secondName = false) => [{ path: DB + '-wal', secondName }];

  /**
   * Lists as Get-Acl writes them, the members of groups of this machine as Get-LocalGroupMember gives them, the
   * kinds of SIDs this machine's accounts resolve, and the kind of the drive asked about (a fixed one unless given).
   */
  function lists(map: Record<string, string | undefined>, members: Record<string, GroupMember[] | undefined> = {},
    found: { kinds?: Record<string, 'user' | 'group'>; driveType?: number | null } = { kinds: USERS_HERE }) {
    const asked: string[][] = [];
    windowsFolderSecurity.reader = {
      read: (paths, withMembers, drive) => {
        asked.push([...paths]);
        const driveType = drive === undefined || found.driveType === null ? undefined : found.driveType ?? 3;
        return withMembers
          ? { account: ME, lists: paths.map(at => map[at]), members: new Map(Object.entries(members)), kinds: new Map(Object.entries(found.kinds ?? {})), driveType }
          : { account: ME, lists: paths.map(at => map[at]), driveType };
      }
    };
    return asked;
  }
  // An account of a domain this machine's accounts do not resolve.
  const A_DOMAINS = 'S-1-5-21-9999-8888-7777-1102';
  // The users of this machine the tests name, as Get-LocalUser resolves them.
  const USERS_HERE: Record<string, 'user' | 'group'> = Object.fromEntries(['1002', '1003', '1004', '1005', '502'].map(rid => [`S-1-5-21-1111-2222-3333-${rid}`, 'user' as const]));
  // As on a fresh Windows 11: Users holds INTERACTIVE, Authenticated Users and the accounts made on it.
  const USERS_MEMBERS = { 'S-1-5-32-545': [{ sid: 'S-1-5-4', group: true }, { sid: 'S-1-5-11', group: true }, { sid: ME, group: false }] };

  it('uses a file of this account, of SYSTEM or Administrators, or of the database\'s owner, in one read with the database', () => {
    for (const owner of [ME, 'SY', 'BA', TI]) {
      const asked = lists({ [DB]: OWN_DB, [DB + '-wal']: fileOf(owner) });
      assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(owner)), [], owner);
      assert.deepEqual(asked, [[DB, DB + '-wal']]);
    }
    lists({ [DB]: OWN_DB.replace(`O:${ME}`, `O:${OTHER}`), [DB + '-wal']: fileOf(OTHER) });
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(OTHER)), []);
  });

  it('refuses a file of an account the database does not let change it, and uses it where the database\'s list lets every account in a group it is in change it', () => {
    const asked = lists({ [DB]: OWN_DB, [DB + '-wal']: fileOf(OTHER) });
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(OTHER)), [{ path: DB + '-wal', reason: 'owner' }]);
    assert.deepEqual(asked, [[DB, DB + '-wal']]);
    // Users may write the database (a shared database), and every account that signs in is in Users through INTERACTIVE and Authenticated Users.
    lists({ [DB]: `${OWN_DB}(A;;0x1301bf;;;BU)`, [DB + '-wal']: fileOf(OTHER) }, USERS_MEMBERS);
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(OTHER)), []);
    // As Everyone, Authenticated Users and each way of signing in any user has may: no members are read for those.
    for (const group of ['WD', 'AU', 'IU', 'NU', 'S-1-2-0', 'S-1-2-1']) {
      lists({ [DB]: `${OWN_DB}(A;;0x1301bf;;;${group})`, [DB + '-wal']: fileOf(OTHER) });
      assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(OTHER)), [], group);
    }
    // Users' members not read: not decided, so refused.
    lists({ [DB]: `${OWN_DB}(A;;0x1301bf;;;BU)`, [DB + '-wal']: fileOf(OTHER) }, { 'S-1-5-32-545': undefined });
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(OTHER)), [{ path: DB + '-wal', reason: 'owner' }]);
    // Reading it is not writing it.
    lists({ [DB]: `${OWN_DB}(A;;0x1200a9;;;BU)`, [DB + '-wal']: fileOf(OTHER) }, USERS_MEMBERS);
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(OTHER)), [{ path: DB + '-wal', reason: 'owner' }]);
    // Unless the list refuses that owner, first.
    lists({ [DB]: `${OWN_DB}(D;;FW;;;${OTHER})(A;;0x1301bf;;;BU)`, [DB + '-wal']: fileOf(OTHER) }, USERS_MEMBERS);
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(OTHER)), [{ path: DB + '-wal', reason: 'owner' }]);
    // A refusal after what an earlier entry gave takes nothing away, as Windows reads a list.
    lists({ [DB]: `${OWN_DB}(A;;0x1301bf;;;BU)(D;;FW;;;${OTHER})`, [DB + '-wal']: fileOf(OTHER) }, USERS_MEMBERS);
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(OTHER)), []);
  });

  it('counts signing in as a batch job, as a service or through Remote Desktop, which takes a right not every user has, only where the database\'s list refuses it', () => {
    const GUEST = 'S-1-5-21-1111-2222-3333-501';
    for (const way of ['S-1-5-3', 'SU', 'S-1-5-14']) {
      for (const account of [OTHER, GUEST]) {
        lists({ [DB]: `${OWN_DB}(A;;0x1301bf;;;${way})`, [DB + '-wal']: fileOf(account) });
        assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(account)), [{ path: DB + '-wal', reason: 'owner' }], `${account} beside a database ${way} may change`);
        // Nor through a group of this machine that holds it.
        const GROUP = 'S-1-5-21-1111-2222-3333-1100';
        const sid = way === 'SU' ? 'S-1-5-6' : way;
        lists({ [DB]: `${OWN_DB}(A;;0x1301bf;;;${GROUP})`, [DB + '-wal']: fileOf(account) }, { [GROUP]: [{ sid, group: true }] });
        assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(account)), [{ path: DB + '-wal', reason: 'owner' }], `${account} beside a database a group with ${way} may change`);
      }
      // A refusal of it comes before what every signed-in account is let do.
      lists({ [DB]: `${OWN_DB}(D;;FW;;;${way})(A;;FW;;;AU)`, [DB + '-wal']: fileOf(OTHER) });
      assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(OTHER)), [{ path: DB + '-wal', reason: 'owner' }], `a refusal of ${way}`);
      // The group itself, and SERVICE for the accounts whose every session has it.
      const own = `O:${ME}G:SYD:AI(A;ID;FA;;;SY)(A;ID;FA;;;${ME})`;
      lists({ [DB]: `${OWN_DB}(A;;0x1301bf;;;${way})`, [DB + '-wal']: `${own}(A;ID;0x1301bf;;;${way})` });
      assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(ME)), [], way);
    }
    for (const service of ['S-1-5-19', 'S-1-5-20']) {
      lists({ [DB]: `${OWN_DB}(A;;0x1301bf;;;SU)`, [DB + '-wal']: fileOf(service) });
      assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(service)), [], service);
    }
  });

  it('uses a file of an account in a group of this machine the database\'s list lets change it, and refuses one of an account not in it', () => {
    const GROUP = 'S-1-5-21-1111-2222-3333-1100', CAROL = 'S-1-5-21-1111-2222-3333-1003';
    const groupDb = `${OWN_DB}(A;;0x1301bf;;;${GROUP})`;
    const members = { [GROUP]: [{ sid: CAROL, group: false }] };
    lists({ [DB]: groupDb, [DB + '-wal']: fileOf(OTHER) }, members);
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(OTHER)), [{ path: DB + '-wal', reason: 'owner' }]);
    lists({ [DB]: groupDb, [DB + '-wal']: fileOf(CAROL) }, members);
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(CAROL)), []);
    // A file of this account's whose list lets the account outside the group change it: refused; the member, or the group: used.
    const own = `O:${ME}G:SYD:AI(A;ID;FA;;;SY)(A;ID;FA;;;${ME})`;
    lists({ [DB]: groupDb, [DB + '-wal']: `${own}(A;ID;0x1301bf;;;${OTHER})` }, members);
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(ME)), [{ path: DB + '-wal', reason: 'writers' }]);
    for (const writer of [CAROL, GROUP]) {
      lists({ [DB]: groupDb, [DB + '-wal']: `${own}(A;ID;0x1301bf;;;${writer})` }, members);
      assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(ME)), [], writer);
    }
    // A journal a group may change, beside a database that refuses one of its members before letting the group in: refused.
    lists({ [DB]: `${OWN_DB.replace('D:AI', 'D:AI(D;;FW;;;' + CAROL + ')')}(A;;0x1301bf;;;${GROUP})`, [DB + '-wal']: `${own}(A;ID;0x1301bf;;;${GROUP})` }, members);
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(ME)), [{ path: DB + '-wal', reason: 'writers' }]);
    // A group with a group among its members, or one not of this machine (a domain's): not decided here, so refused, the member too.
    lists({ [DB]: groupDb, [DB + '-wal']: fileOf(CAROL) }, { [GROUP]: [{ sid: CAROL, group: false }, { sid: 'S-1-5-21-9-9-9-513', group: true }] });
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(OTHER)), []);
    lists({ [DB]: groupDb, [DB + '-wal']: fileOf(OTHER) }, { [GROUP]: [{ sid: CAROL, group: false }, { sid: 'S-1-5-21-9-9-9-513', group: true }] });
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(OTHER)), [{ path: DB + '-wal', reason: 'owner' }]);
    lists({ [DB]: groupDb, [DB + '-wal']: fileOf(CAROL) });
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(CAROL)), [{ path: DB + '-wal', reason: 'owner' }]);
    // A refusal of the group before an entry for every signed-in account: refuses the member, not the account outside it.
    const refusesGroup = `${OWN_DB}(D;;FW;;;${GROUP})(A;;FW;;;AU)`;
    lists({ [DB]: refusesGroup, [DB + '-wal']: fileOf(CAROL) }, members);
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(CAROL)), [{ path: DB + '-wal', reason: 'owner' }]);
    lists({ [DB]: refusesGroup, [DB + '-wal']: fileOf(OTHER) }, members);
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(OTHER)), []);
    // Where whether it applies cannot be told (members not known, an object type), refused.
    lists({ [DB]: refusesGroup, [DB + '-wal']: fileOf(OTHER) });
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(OTHER)), [{ path: DB + '-wal', reason: 'owner' }]);
    lists({ [DB]: `${OWN_DB}(OD;;FW;;;AU)(A;;FW;;;AU)`, [DB + '-wal']: fileOf(OTHER) }, members);
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(OTHER)), [{ path: DB + '-wal', reason: 'owner' }]);
    // An entry with an object type gives nothing.
    lists({ [DB]: `${OWN_DB}(OA;;FW;;;AU)`, [DB + '-wal']: fileOf(OTHER) }, members);
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(OTHER)), [{ path: DB + '-wal', reason: 'owner' }]);
  });

  it('takes Everyone as more than every account that signed in, and on a share only Authenticated Users and NETWORK as groups every account is in', () => {
    const own = `O:${ME}G:SYD:AI(A;ID;FA;;;SY)(A;ID;FA;;;${ME})`;
    lists({ [DB]: `${OWN_DB}(A;;0x1301bf;;;AU)`, [DB + '-wal']: `${own}(A;ID;0x1301bf;;;WD)` });
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(ME)), [{ path: DB + '-wal', reason: 'writers' }]);
    lists({ [DB]: `${OWN_DB}(A;;0x1301bf;;;WD)`, [DB + '-wal']: `${own}(A;ID;0x1301bf;;;WD)` });
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(ME)), []);
    // A file without a list: as Everyone.
    lists({ [DB]: `${OWN_DB}(A;;0x1301bf;;;WD)`, [DB + '-wal']: `O:${ME}G:SYD:NO_ACCESS_CONTROL` });
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(ME)), []);
    // On a share, by its UNC path, by a drive mapped to it, or where the path cannot be made whole (taken as a share).
    for (const shared of ['\\\\server\\share\\proj\\a.db', 'Z:\\proj\\a.db', 'Y:\\proj\\a.db']) {
      for (const [group, refused] of [['IU', true], ['SU', true], ['S-1-5-3', true], ['AU', false], ['NU', false]] as const) {
        lists({ [shared]: `${OWN_DB}(A;;0x1301bf;;;${group})`, [shared + '-wal']: fileOf(OTHER) });
        assert.deepEqual(windowsBesideFileRefusals(shared, [{ path: shared + '-wal', secondName: false }]), refused ? [{ path: shared + '-wal', reason: 'owner' }] : [], `${shared} ${group}`);
      }
    }
    // A drive of this machine's: the ways of signing in count.
    lists({ [DB]: `${OWN_DB}(A;;0x1301bf;;;IU)`, [DB + '-wal']: fileOf(OTHER) });
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(OTHER)), []);
  });

  it('takes no guest, the Guests alias, ANONYMOUS LOGON or the NULL SID as one that signed in, and ANONYMOUS LOGON as in Everyone', () => {
    const own = `O:${ME}G:SYD:AI(A;ID;FA;;;SY)(A;ID;FA;;;${ME})`;
    const signedIn = `${OWN_DB}(A;;0x1301bf;;;AU)`;
    // Users, INTERACTIVE and LOCAL: a guest signed in at this machine carries them, not Authenticated Users.
    for (const guest of ['S-1-5-21-1111-2222-3333-501', 'S-1-5-21-1111-2222-3333-514', 'BG', 'AN', 'S-1-0-0', 'BU', 'IU', 'S-1-2-0']) {
      lists({ [DB]: signedIn, [DB + '-wal']: `${own}(A;ID;0x1301bf;;;${guest})` });
      assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(ME)), [{ path: DB + '-wal', reason: 'writers' }], guest);
    }
    // Control: the file of another account, which signs in.
    lists({ [DB]: signedIn, [DB + '-wal']: fileOf('S-1-5-21-1111-2222-3333-502') });
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf('S-1-5-21-1111-2222-3333-502')), []);
    // A SID of a domain this machine's accounts do not resolve, in no group of this machine the database's list
    // names: the extension host cannot tell a user from a group, and takes it as neither.
    lists({ [DB]: signedIn, [DB + '-wal']: `${own}(A;ID;0x1301bf;;;${A_DOMAINS})` });
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(ME)), [{ path: DB + '-wal', reason: 'writers' }]);
    // A guest signing in at the console carries INTERACTIVE.
    lists({ [DB]: `${OWN_DB}(A;;0x1301bf;;;IU)`, [DB + '-wal']: `${own}(A;ID;0x1301bf;;;S-1-5-21-1111-2222-3333-501)` });
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(ME)), []);
    // Everyone: a guest is in it, ANONYMOUS LOGON is not.
    for (const [account, refused] of [['S-1-5-21-1111-2222-3333-501', false], ['AN', true]] as const) {
      lists({ [DB]: `${OWN_DB}(A;;0x1301bf;;;WD)`, [DB + '-wal']: `${own}(A;ID;0x1301bf;;;${account})` });
      assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(ME)), refused ? [{ path: DB + '-wal', reason: 'writers' }] : [], account);
    }
  });

  it('judges the owner of a file of each kind of account as the table of the runtime library\'s carried gives it', () => {
    // Columns: what the database's list lets change it. A user's cell for Users goes by the members of Users.
    const columns = [undefined, 'WD', 'AU', 'NU', 'IU', 'BU'];
    const rows: [string, string][] = [
      ['S-1-5-21-1111-2222-3333-1005', 'yyyyyy'], // a user, as the owner of a file is taken here
      ['S-1-5-21-1111-2222-3333-501', 'yynyyn'], // a Guest
      ['WD', 'yynnnn'], ['AU', 'yyynnn'], ['AN', 'ynnnnn'], ['S-1-0-0', 'ynnnnn'], ['NU', 'ynnynn'], ['IU', 'yynnyn'],
      ['S-1-5-3', 'yynnnn'], ['SU', 'yynnnn'], ['S-1-5-14', 'yynnnn'], ['S-1-2-0', 'yynnnn'], ['S-1-2-1', 'yynnnn'],
      ['BU', 'ynnnny'], ['BG', 'ynnnnn'], ['S-1-5-80-1000-1000-1000-1000-1000', 'ynnnnn'],
      // LOCAL SERVICE and NETWORK SERVICE: Users only through Authz, which the extension host does not ask.
      ['S-1-5-19', 'yyynnn'], ['S-1-5-20', 'yyynnn']
    ];
    for (const [row, cells] of rows) {
      for (let c = 0; c < columns.length; c++) {
        const column = columns[c] ?? row;
        lists({ [DB]: `${OWN_DB}(A;;0x1301bf;;;${column})`, [DB + '-wal']: fileOf(row) }, USERS_MEMBERS);
        assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(row)), cells[c] === 'y' ? [] : [{ path: DB + '-wal', reason: 'owner' }], `${row} beside ${column}`);
      }
    }
    // On a share: one account carries Authenticated Users (not a Guest) and NETWORK, and no other way of signing in.
    const shared = '\\\\server\\share\\a.db';
    for (const [row, cells] of [['S-1-5-21-1111-2222-3333-1005', 'yyyyn'], ['S-1-5-21-1111-2222-3333-501', 'yynyn']] as const) {
      for (let c = 0; c < 5; c++) {
        const column = columns[c] ?? row;
        lists({ [shared]: `${OWN_DB}(A;;0x1301bf;;;${column})`, [shared + '-wal']: fileOf(row) });
        assert.deepEqual(windowsBesideFileRefusals(shared, [{ path: shared + '-wal', secondName: false }]),
          cells[c] === 'y' ? [] : [{ path: shared + '-wal', reason: 'owner' }], `${row} beside ${column} on a share`);
      }
    }
  });

  it('judges the files of LOCAL SERVICE and NETWORK SERVICE by what every session of theirs carries, on this machine only, and no alias', () => {
    for (const service of ['S-1-5-19', 'S-1-5-20']) {
      const other = service === 'S-1-5-19' ? 'S-1-5-20' : 'S-1-5-19';
      // Carried: SERVICE, LOCAL, CONSOLE LOGON and This Organization; not another way of signing in, an alias or the other service account.
      for (const [column, used] of [['SU', true], ['S-1-2-0', true], ['S-1-2-1', true], ['S-1-5-15', true],
        ['S-1-5-3', false], ['S-1-5-14', false], ['BG', false], ['BU', false], ['S-1-5-113', false], [other, false]] as const) {
        lists({ [DB]: `${OWN_DB}(A;;0x1301bf;;;${column})`, [DB + '-wal']: fileOf(service) }, USERS_MEMBERS);
        assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(service)), used ? [] : [{ path: DB + '-wal', reason: 'owner' }], `${service} beside ${column}`);
      }
      // A refusal of a SID they do not carry, before what lets Authenticated Users write: no. One of a SID they carry applies.
      for (const refused of ['BG', 'BU', 'IU', 'S-1-5-15']) {
        lists({ [DB]: `O:${ME}G:SYD:P(D;;FW;;;${refused})(A;;FA;;;SY)(A;;FA;;;${ME})(A;;0x1301bf;;;AU)`, [DB + '-wal']: fileOf(service) }, USERS_MEMBERS);
        assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(service)), [{ path: DB + '-wal', reason: 'owner' }], `${service} beside a refusal of ${refused}`);
      }
      // Control: the same list without the refusal.
      lists({ [DB]: `O:${ME}G:SYD:P(A;;FA;;;SY)(A;;FA;;;${ME})(A;;0x1301bf;;;AU)`, [DB + '-wal']: fileOf(service) }, USERS_MEMBERS);
      assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(service)), []);
      // On a share: itself only.
      const shared = '\\\\server\\share\\a.db';
      for (const [column, used] of [[service, true], ['WD', false], ['AU', false], ['SU', false], ['S-1-5-15', false]] as const) {
        lists({ [shared]: `${OWN_DB}(A;;0x1301bf;;;${column})`, [shared + '-wal']: fileOf(service) });
        assert.deepEqual(windowsBesideFileRefusals(shared, [{ path: shared + '-wal', secondName: false }]),
          used ? [] : [{ path: shared + '-wal', reason: 'owner' }], `${service} beside ${column} on a share`);
      }
    }
  });

  it('takes the owner of a file as a user only where this machine resolves it as one', () => {
    const signedIn = `${OWN_DB}(A;;0x1301bf;;;AU)`;
    // Resolved as a user of this machine: one that signs in.
    lists({ [DB]: signedIn, [DB + '-wal']: fileOf(OTHER) });
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(OTHER)), []);
    // Resolved as a group, or not resolved (an account of a domain, offline or not): judged as a group, itself only.
    const variants: { kinds: Record<string, 'user' | 'group'> }[] = [{ kinds: { [OTHER]: 'group' } }, { kinds: {} }];
    for (const found of variants) {
      lists({ [DB]: signedIn, [DB + '-wal']: fileOf(OTHER) }, {}, found);
      assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(OTHER)), [{ path: DB + '-wal', reason: 'owner' }], JSON.stringify(found));
    }
    lists({ [DB]: signedIn, [DB + '-wal']: fileOf(A_DOMAINS) });
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(A_DOMAINS)), [{ path: DB + '-wal', reason: 'owner' }]);
    // Unless the database's list names it.
    lists({ [DB]: `${OWN_DB}(A;;0x1301bf;;;${A_DOMAINS})`, [DB + '-wal']: fileOf(A_DOMAINS) });
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(A_DOMAINS)), []);
  });

  it('takes a database on a drive of a kind other than fixed, removable, a CD or a RAM disk, or of a kind not read, as on a remote volume', () => {
    // INTERACTIVE may write the database: a way of signing in that counts only on this machine.
    const interactive = `${OWN_DB}(A;;0x1301bf;;;IU)`;
    for (const [driveType, remote] of [[3, false], [2, false], [5, false], [6, false], [4, true], [0, true], [1, true], [null, true]] as const) {
      const asked: string[] = [];
      windowsFolderSecurity.reader = undefined;
      lists({ [DB]: interactive, [DB + '-wal']: fileOf(OTHER) }, {}, { kinds: USERS_HERE, driveType });
      const reader = windowsFolderSecurity.reader!;
      windowsFolderSecurity.reader = { read: (paths, members, drive) => { asked.push(String(drive)); return reader.read(paths, members, drive); } };
      assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(OTHER)), remote ? [{ path: DB + '-wal', reason: 'owner' }] : [], String(driveType));
      assert.deepEqual(asked, ['C']);
    }
    // A share by its UNC path: no drive is asked about.
    const shared = '\\\\server\\share\\a.db';
    const asked: string[] = [];
    lists({ [shared]: interactive, [shared + '-wal']: fileOf(OTHER) });
    const reader = windowsFolderSecurity.reader!;
    windowsFolderSecurity.reader = { read: (paths, members, drive) => { asked.push(String(drive)); return reader.read(paths, members, drive); } };
    assert.deepEqual(windowsBesideFileRefusals(shared, [{ path: shared + '-wal', secondName: false }]), [{ path: shared + '-wal', reason: 'owner' }]);
    assert.deepEqual(asked, ['undefined']);
  });

  it('compares no owners on a volume without lists, and refuses what it could not read', () => {
    lists({ [DB]: 'O:WDG:WDD:NO_ACCESS_CONTROL', [DB + '-wal']: 'O:WDG:WDD:NO_ACCESS_CONTROL' });
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf('WD')), []);
    lists({ [DB]: OWN_DB, [DB + '-wal']: undefined });
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(ME)), [{ path: DB + '-wal', reason: 'unread' }]);
    windowsFolderSecurity.reader = { read: () => undefined };
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(ME)), [{ path: DB + '-wal', reason: 'unread' }]);
    // Nothing beside the database: no program.
    let reads = 0;
    windowsFolderSecurity.reader = { read: () => { reads++; return undefined; } };
    assert.deepEqual(windowsBesideFileRefusals(DB, []), []);
    assert.equal(reads, 0);
  });

  it('refuses a file whose list lets an account change it that may not change the database, as the runtime library does, and uses one whose list lets in only the database\'s accounts', () => {
    const own = `O:${ME}G:SYD:AI(A;ID;FA;;;SY)(A;ID;FA;;;${ME})`;
    // Another account may write this account's file: refused.
    lists({ [DB]: OWN_DB, [DB + '-wal']: `${own}(A;ID;0x1301bf;;;${OTHER})` });
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(ME)), [{ path: DB + '-wal', reason: 'writers' }]);
    // Only the database's accounts, this account as OWNER RIGHTS: used.
    lists({ [DB]: OWN_DB, [DB + '-wal']: fileOf(ME) });
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(ME)), []);
    lists({ [DB]: OWN_DB, [DB + '-wal']: `O:${ME}G:SYD:P(A;;FA;;;SY)(A;;FA;;;OW)` });
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(ME)), []);
    // An entry that only passes on to what is made inside, or that lets another account only read, lets nobody change it.
    lists({ [DB]: OWN_DB, [DB + '-wal']: `${own}(A;OICIIO;FA;;;${OTHER})(A;;0x1200a9;;;${OTHER})` });
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(ME)), []);
    // Beside a database every account in Users may change, the file of another account is used, as for any owner;
    lists({ [DB]: `${OWN_DB}(A;;0x1301bf;;;BU)`, [DB + '-wal']: fileOf(OTHER) }, USERS_MEMBERS);
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(OTHER)), []);
    // not where the database's list refuses that account.
    lists({ [DB]: `${OWN_DB}(D;;FW;;;${OTHER})(A;;0x1301bf;;;BU)`, [DB + '-wal']: fileOf(OTHER) }, USERS_MEMBERS);
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(OTHER)), [{ path: DB + '-wal', reason: 'owner' }]);
    // A SID of a domain this machine's accounts do not resolve, in no group of this machine the database's list
    // names: the extension host cannot tell it from a group, so the file is refused; one Get-LocalUser resolves is used.
    lists({ [DB]: `${OWN_DB}(A;;0x1301bf;;;BU)`, [DB + '-wal']: `${own}(A;ID;0x1301bf;;;${A_DOMAINS})` }, USERS_MEMBERS);
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(ME)), [{ path: DB + '-wal', reason: 'writers' }]);
    lists({ [DB]: `${OWN_DB}(A;;0x1301bf;;;BU)`, [DB + '-wal']: `${own}(A;ID;0x1301bf;;;${OTHER})` }, USERS_MEMBERS);
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(ME)), []);
    lists({ [DB]: `${OWN_DB}(D;;FW;;;${OTHER})(A;;0x1301bf;;;BU)`, [DB + '-wal']: `${own}(A;ID;0x1301bf;;;${OTHER})` }, USERS_MEMBERS);
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(ME)), [{ path: DB + '-wal', reason: 'writers' }]);
    // Nor beside a database only another account may change.
    lists({ [DB]: `${OWN_DB}(A;;0x1301bf;;;S-1-5-21-1111-2222-3333-1004)`, [DB + '-wal']: `${own}(A;ID;0x1301bf;;;${OTHER})` }, USERS_MEMBERS);
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(ME)), [{ path: DB + '-wal', reason: 'writers' }]);
    // A file without a list lets every account change it.
    lists({ [DB]: OWN_DB, [DB + '-wal']: `O:${ME}G:SYD:NO_ACCESS_CONTROL` });
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(ME)), [{ path: DB + '-wal', reason: 'writers' }]);
  });

  it('refuses a file of this account that also has another name where others may add files to the folder, and uses it in a folder of this account\'s', () => {
    const asked = lists({ [DB]: OWN_DB, [DB + '-wal']: fileOf(ME), 'C:\\Users\\me\\proj': `${OWN}(A;;0x1301bf;;;AU)` });
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(ME, true)), [{ path: DB + '-wal', reason: 'second name' }]);
    assert.deepEqual(asked, [[DB, DB + '-wal', 'C:\\Users\\me\\proj']]);
    lists({ [DB]: OWN_DB, [DB + '-wal']: fileOf(ME), 'C:\\Users\\me\\proj': OWN });
    assert.deepEqual(windowsBesideFileRefusals(DB, besideOf(ME, true)), []);
  });
});

describe('what the reader of lists makes of PowerShell\'s answer', () => {
  const answer = (lines: string[]) => mock.method(childProcess, 'spawnSync', (() => ({ status: 0, stdout: lines.join('\r\n'), stderr: '' })) as unknown as typeof childProcess.spawnSync);
  const WAL_LIST = `O:${OTHER}G:SYD:AI(A;ID;FA;;;${OTHER})`;

  it('reads the kind of the drive asked about and the kinds of SIDs', () => {
    const stub = answer(['U ' + ME, 'L O:' + ME + 'G:SYD:(A;;FA;;;BU)', 'L ' + WAL_LIST, 'V 4', 'G S-1-5-32-546', 'M S-1-5-32-546 S-1-5-21-1111-2222-3333-501 User',
      'K ' + OTHER + ' user', 'K S-1-5-21-1111-2222-3333-1003 group', '']);
    try {
      const read = powerShellReader().read(['C:\\p\\a.db', 'C:\\p\\a.db-wal'], true, 'C');
      assert.equal(read?.driveType, 4);
      assert.deepEqual(read?.members?.get('S-1-5-32-546'), [{ sid: 'S-1-5-21-1111-2222-3333-501', group: false }]);
      assert.deepEqual([...(read?.kinds ?? [])], [[OTHER, 'user'], ['S-1-5-21-1111-2222-3333-1003', 'group']]);
      assert.match(String((stub.mock.calls[0]!.arguments[2] as { input: string }).input), /^G\nVC\n/);
    } finally {
      stub.mock.restore();
    }
  });

  it('starts Windows PowerShell without the module path of a PowerShell 7 that started this process', () => {
    const was = process.env.PSModulePath;
    process.env.PSModulePath = 'C:\\Program Files\\PowerShell\\7\\Modules;C:\\Windows\\system32\\WindowsPowerShell\\v1.0\\Modules';
    const stub = answer(['U ' + ME, 'L O:' + ME + 'G:SYD:(A;;FA;;;BU)', '']);
    try {
      assert.ok(powerShellReader().read(['C:\\p\\a.db']));
      const env = (stub.mock.calls[0]!.arguments[2] as { env?: NodeJS.ProcessEnv }).env;
      assert.ok(env, 'PowerShell is given an environment of its own');
      assert.deepEqual(Object.keys(env).filter(name => name.toLowerCase() === 'psmodulepath'), []);
      assert.equal(env.PATH ?? env.Path, process.env.PATH ?? process.env.Path);
      assert.deepEqual(Object.keys(powerShellEnvironment()).filter(name => name.toLowerCase() === 'psmodulepath'), []);
    } finally {
      stub.mock.restore();
      if (was === undefined) delete process.env.PSModulePath;
      else process.env.PSModulePath = was;
    }
  });

  it('reads LA as this account where this account is the built-in Administrator of this machine, and as another account otherwise', () => {
    // Windows writes the SID of this machine's built-in Administrator (RID 500) as LA, as in the
    // list of a file that account makes in its temporary folder: GitHub's Windows runners run as it.
    const ADMINISTRATOR = 'S-1-5-21-1111-2222-3333-500';
    const made = 'O:BAG:S-1-5-21-1111-2222-3333-513D:(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;LA)';
    for (const [said, readers] of [[true, 'none'], [false, 'others']] as const) {
      const stub = answer(['U ' + ADMINISTRATOR, ...(said ? ['A LA'] : []), 'L ' + made, '']);
      windowsFolderSecurity.reader = powerShellReader();
      try {
        assert.equal(windowsFileReaders('C:\\p\\copy.tmp'), readers, said ? 'LA is this account' : 'LA not said to be this account');
        const script = Buffer.from(String((stub.mock.calls[0]!.arguments[1] as string[]).at(-1)), 'base64').toString('utf16le');
        assert.match(script, /-like 'S-1-5-21-\*-500'/, 'the script asks about LA only for an account of RID 500');
      } finally {
        stub.mock.restore();
        windowsFolderSecurity.reader = undefined;
      }
    }
  });

  it('gives no drive kind where PowerShell could not read it', () => {
    const unread = answer(['U ' + ME, 'L O:' + ME + 'G:SYD:(A;;FA;;;BU)', 'V ?', '']);
    try {
      const read = powerShellReader().read(['C:\\p\\a.db'], false, 'C');
      assert.ok(read);
      assert.equal(read.driveType, undefined);
    } finally {
      unread.mock.restore();
    }
  });

  it('leaves a group unknown where a member line of it is not read, and gives no answer where a member line names no group', () => {
    // An Entra ID member, or one whose name could not be resolved, gives a line the reader does not take.
    const unread = answer(['U ' + ME, 'L O:' + ME + 'G:SYD:(A;;FA;;;BU)', 'L ' + WAL_LIST, 'G S-1-5-32-545', 'M S-1-5-32-545 S-1-5-4 Group',
      'M S-1-5-32-545  User', 'G S-1-5-32-546', 'M S-1-5-32-546 S-1-5-21-1111-2222-3333-501 User', '']);
    try {
      const read = powerShellReader().read(['C:\\p\\a.db', 'C:\\p\\a.db-wal'], true);
      assert.ok(read?.members?.has('S-1-5-32-545'));
      assert.equal(read?.members?.get('S-1-5-32-545'), undefined);
      assert.deepEqual(read?.members?.get('S-1-5-32-546'), [{ sid: 'S-1-5-21-1111-2222-3333-501', group: false }]);
      assert.equal(read?.members?.has(''), false);
    } finally {
      unread.mock.restore();
    }
    const nameless = answer(['U ' + ME, 'L O:' + ME + 'G:SYD:(A;;FA;;;BU)', 'L ' + WAL_LIST, 'G S-1-5-32-545', 'M ? User', '']);
    try {
      assert.equal(powerShellReader().read(['C:\\p\\a.db', 'C:\\p\\a.db-wal'], true), undefined);
    } finally {
      nameless.mock.restore();
    }
  });
});

describe('a file beside a database, read on Windows', { skip: process.platform === 'win32' ? false : 'Windows only' }, () => {
  afterEach(() => { windowsFolderSecurity.reader = undefined; });

  it('reads the owner and list of paths with quotes and letters past ASCII, given on the program\'s input', () => {
    const base = realFs.realpathSync.native(realFs.mkdtempSync(path.join(os.tmpdir(), "sqlite-explorer-it's-ä€-")));
    try {
      const db = path.join(base, "o'k ü.db");
      realFs.writeFileSync(db, 'x');
      realFs.writeFileSync(db + '-wal', 'frames');
      // Read, and of this account: no refusal, 'unread' included.
      const started = Date.now();
      assert.deepEqual(windowsBesideFileRefusals(db, [{ path: db + '-wal', secondName: false }]), []);
      console.log(`one read: ${Date.now() - started} ms`);
      assertSidecarsUsableHere(db);
      // Read once while the files stay as they were.
      let reads = 0;
      windowsFolderSecurity.reader = { read: () => { reads++; return undefined; } };
      assertSidecarsUsableHere(db);
      assert.equal(reads, 0);
    } finally {
      realFs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('reads the members of the groups of this machine a list names, in Constrained Language Mode as well', () => {
    const base = realFs.realpathSync.native(realFs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-explorer-members-')));
    try {
      const db = path.join(base, 'a.db');
      realFs.writeFileSync(db, 'x');
      // Users (S-1-5-32-545) may read it; Users holds INTERACTIVE and Authenticated Users on every Windows.
      const granted = spawnSync('icacls', [db, '/grant', '*S-1-5-32-545:(R)'], { encoding: 'utf8' });
      assert.equal(granted.status, 0, granted.stdout + granted.stderr);
      const started = Date.now();
      const full = powerShellReader().read([db], true);
      console.log(`one read with members: ${Date.now() - started} ms`);
      const constrained = powerShellReader("$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'").read([db], true);
      const users = full?.members?.get('S-1-5-32-545');
      assert.ok(users && users.some(member => member.group && (member.sid === 'S-1-5-11' || member.sid === 'S-1-5-4')), JSON.stringify([...(full?.members ?? [])]));
      assert.deepEqual(constrained, full);
      // Without members asked, none are read.
      assert.equal(powerShellReader().read([db])?.members, undefined);
    } finally {
      realFs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('reads the same owners and lists where PowerShell runs in Constrained Language Mode', () => {
    const base = realFs.realpathSync.native(realFs.mkdtempSync(path.join(os.tmpdir(), "sqlite-explorer-it's-ä€😀-")));
    try {
      const paths = [base, path.join(base, 'missing')];
      const full = powerShellReader().read(paths);
      const constrained = powerShellReader("$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'").read(paths);
      assert.ok(full && full.lists[0] !== undefined && full.lists[1] === undefined, JSON.stringify(full));
      assert.deepEqual(constrained, full);
    } finally {
      realFs.rmSync(base, { recursive: true, force: true });
    }
  });
});

/** A stand-in runtime that records what it was given and answers a folder's place with `answer` (a JSON line, or nothing). */
function placeAnswering(directory: string, answer: string | null): { binary: string; seen: () => { argv: string[]; input: string } | undefined } {
  const record = path.join(directory, 'seen.json');
  const script = path.join(directory, 'answer.js');
  realFs.writeFileSync(script, `
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  require('fs').writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), input }));
  ${answer === null ? '' : `process.stdout.write('{"started":true}\\n' + ${JSON.stringify(answer)} + '\\n');`}
});
`);
  const binary = standIn(directory, `exec '${process.execPath}' '${script}' "$@"`);
  return { binary, seen: () => (realFs.existsSync(record) ? JSON.parse(realFs.readFileSync(record, 'utf8')) : undefined) };
}

describe('where a folder is now on Windows, asked of the runtime by its identity', { skip: posixOnly || noRuntime }, () => {
  const scratch = (): string => realFs.realpathSync(realFs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-explorer-place-')));

  it('gives the path the runtime finds, with the identity and the old path on its input and none on its command line', async () => {
    const directory = scratch();
    try {
      const { binary, seen } = placeAnswering(directory, '{"where":"C:\\\\Users\\\\me\\\\moved"}');
      const found = await withRuntime(() => windowsCurrentFolderPath('613874597:-4222124651023030', 'C:\\Users\\me\\was'), binary);
      assert.equal(found, 'C:\\Users\\me\\moved');
      const given = seen()!;
      assert.equal(given.argv.length, 2);
      assert.equal(given.argv[0], 'run');
      assert.match(given.argv[1]!, /write-lock\.js$/);
      const request = JSON.parse(given.input.trim()) as { where: unknown; library: string };
      assert.deepEqual(request.where, { at: 'C:\\Users\\me\\was', serial: '613874597', index: '-4222124651023030' });
      assert.match(request.library, /query-plan\.(dll|so)$/);
    } finally {
      realFs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('gives nothing where the runtime finds no such folder, cannot be asked, or does not answer', async () => {
    const directory = scratch();
    const wait = runtimeWriteLock.answerWaitMs;
    try {
      for (const name of ['none', 'unloaded', 'malformed', 'silent']) realFs.mkdirSync(path.join(directory, name));
      const none = placeAnswering(path.join(directory, 'none'), '{"where":null}');
      assert.equal(await withRuntime(() => windowsCurrentFolderPath('1:2', 'C:\\x'), none.binary), undefined);
      assert.ok(none.seen());
      const unloaded = placeAnswering(path.join(directory, 'unloaded'), '{"recorded":false}');
      assert.equal(await withRuntime(() => windowsCurrentFolderPath('1:2', 'C:\\x'), unloaded.binary), undefined);
      // A malformed identity starts nothing.
      const malformed = placeAnswering(path.join(directory, 'malformed'), '{"where":"C:\\\\y"}');
      assert.equal(await withRuntime(() => windowsCurrentFolderPath('1:2:3', 'C:\\x'), malformed.binary), undefined);
      assert.equal(malformed.seen(), undefined);
      // No runtime: nothing is started, and the caller goes by the path.
      assert.equal(await withRuntime(() => windowsCurrentFolderPath('1:2', 'C:\\x'), null), undefined);
      runtimeWriteLock.answerWaitMs = 300;
      const silent = placeAnswering(path.join(directory, 'silent'), null);
      const started = Date.now();
      assert.equal(await withRuntime(() => windowsCurrentFolderPath('1:2', 'C:\\x'), silent.binary), undefined);
      assert.ok(Date.now() - started < 5_000);
    } finally {
      runtimeWriteLock.answerWaitMs = wait;
      realFs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('where a folder is now, found by its identity on Windows', { skip: process.platform === 'win32' ? noRuntime : 'Windows only' }, () => {
  it('finds a folder whose parent was renamed and one moved to another parent, and nothing for one removed', async () => {
    const base = realFs.realpathSync.native(realFs.mkdtempSync(path.join(os.tmpdir(), "sqlite-explorer-place-ä'-")));
    try {
      const inner = path.join(base, 'a', 'inner');
      realFs.mkdirSync(inner, { recursive: true });
      const stats = realFs.statSync(inner, { bigint: true });
      const recorded = `${stats.dev}:${stats.ino}`;
      realFs.renameSync(path.join(base, 'a'), path.join(base, 'b'));
      const renamed = await withRuntime(() => windowsCurrentFolderPath(recorded, inner));
      assert.equal(renamed, path.join(base, 'b', 'inner'));
      realFs.mkdirSync(path.join(base, 'c'));
      realFs.renameSync(path.join(base, 'b', 'inner'), path.join(base, 'c', 'moved'));
      assert.equal(await withRuntime(() => windowsCurrentFolderPath(recorded, inner)), path.join(base, 'c', 'moved'));
      // The folder is not held open: it can be renamed again at once.
      realFs.renameSync(path.join(base, 'c'), path.join(base, 'd'));
      realFs.rmSync(path.join(base, 'd', 'moved'), { recursive: true });
      assert.equal(await withRuntime(() => windowsCurrentFolderPath(recorded, inner)), undefined);
    } finally {
      realFs.rmSync(base, { recursive: true, force: true });
    }
  });
});
