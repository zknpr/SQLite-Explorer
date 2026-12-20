import './vscode_mock_setup';

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';

import { replacedFileElsewhere } from '../../src/fileReplacementConfirmation';

/**
 * The replacement prompt names the file a write replaces when it is not the
 * chosen name's own file. The path the write replaces is the chosen name as
 * resolved before the prompt.
 */
describe('the file a replacement prompt names', () => {
    // Resolved as the callers resolve a name (fs.promises.realpath, the system's own): on Windows the
    // temporary folder's path can differ from what is on disk in the case of its letters.
    function folder(): string {
        return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'replaced-elsewhere-')));
    }

    /** Makes a symbolic link, or skips the test where Windows refuses one to an account without the privilege. */
    function linked(context: { skip(message?: string): void }, target: string, at: string): boolean {
        try {
            fs.symlinkSync(target, at);
            return true;
        } catch (error) {
            if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
            context.skip('Windows makes no symbolic link without the privilege to make one');
            return false;
        }
    }

    it('names the sibling a chosen name resolved to when the name is now another file', async context => {
        const dir = folder();
        try {
            const sibling = path.join(dir, 'sibling.db');
            const chosen = path.join(dir, 'chosen.db');
            fs.writeFileSync(sibling, 'sibling');
            if (!linked(context, 'sibling.db', chosen)) return;
            const resolved = fs.realpathSync.native(chosen);
            assert.equal(resolved, sibling);
            // The link is replaced by a plain file.
            fs.unlinkSync(chosen);
            fs.writeFileSync(chosen, 'plain');
            assert.equal(await replacedFileElsewhere(fs.promises, chosen, resolved), sibling);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('names the sibling when the chosen name is now another name for the same file', async context => {
        const dir = folder();
        try {
            const sibling = path.join(dir, 'sibling.db');
            const chosen = path.join(dir, 'chosen.db');
            fs.writeFileSync(sibling, 'sibling');
            if (!linked(context, 'sibling.db', chosen)) return;
            const resolved = await fs.promises.realpath(chosen);
            // The link becomes a hard link to the same file; the write still
            // replaces the name it resolved to.
            fs.unlinkSync(chosen);
            fs.linkSync(sibling, chosen);
            assert.equal(await replacedFileElsewhere(fs.promises, chosen, resolved), sibling);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('names nothing for a plain file, and names a link as before', async context => {
        const dir = folder();
        try {
            const plain = path.join(dir, 'plain.db');
            fs.writeFileSync(plain, 'plain');
            assert.equal(await replacedFileElsewhere(fs.promises, plain, fs.realpathSync.native(plain)), undefined);
            const sibling = path.join(dir, 'sibling.db');
            const link = path.join(dir, 'link.db');
            fs.writeFileSync(sibling, 'sibling');
            if (!linked(context, 'sibling.db', link)) return;
            assert.equal(await replacedFileElsewhere(fs.promises, link, fs.realpathSync.native(link)), sibling);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('names nothing for another spelling of the chosen file', async context => {
        const dir = folder();
        try {
            const stored = path.join(dir, 'data.db');
            const spelled = path.join(dir, 'Data.db');
            fs.writeFileSync(stored, 'data');
            if (!fs.existsSync(spelled)) {
                context.skip('case-sensitive file system');
                return;
            }
            // The callers resolve the chosen name with fs.promises.realpath.
            const resolved = await fs.promises.realpath(spelled);
            assert.equal(path.basename(resolved), 'data.db');
            assert.equal(await replacedFileElsewhere(fs.promises, spelled, resolved), undefined);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
