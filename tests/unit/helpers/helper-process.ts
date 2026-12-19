import childProcess from 'node:child_process';
import { helperProcess } from '../../../src/insideDirectory';

// A save starts its helper process (src/insideDirectory.ts) and waits for it
// without holding its thread (`helperProcess.start`). A test that stands in
// for that process, or counts its starts, through a mock of
// `child_process.spawnSync` has it run through `spawnSync` while such a mock
// is in place, with the options a save gave it; every other test runs it as
// the extension does. Loaded with helpers/lock-runtime.ts.
const ownSpawnSync = childProcess.spawnSync;
const withoutHolding = helperProcess.start;
helperProcess.start = (file, args, options) => {
    const now = (require('child_process') as typeof import('child_process')).spawnSync;
    if (now === ownSpawnSync) return withoutHolding(file, args, options);
    return Promise.resolve(now(file, args, {
        env: options.env, encoding: 'utf8', input: options.input, stdio: ['pipe', 'pipe', 'pipe'], timeout: options.timeout
    }));
};

/** The helper process as the extension runs it, for the rest of the test, whatever is mocked. */
export function helperAsInTheExtension(t: { after: (done: () => void) => void }): typeof helperProcess.start {
    const was = helperProcess.start;
    helperProcess.start = withoutHolding;
    t.after(() => { helperProcess.start = was; });
    return withoutHolding;
}
