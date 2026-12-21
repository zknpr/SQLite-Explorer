import fs from 'node:fs';
import path from 'node:path';
import { it, type TestContext, type TestOptions } from 'node:test';

interface Register {
  (name: string, test: (context: TestContext) => unknown): void;
  (name: string, options: TestOptions, test: (context: TestContext) => unknown): void;
}

/**
 * `it` for the tests of one test file among several that share their setup. The test runner runs files beside each
 * other, so tests that take long go in files of their own: the tests are written in `<name>.body.ts`, and each test
 * file only imports it. A test made with `testsOf(file)` is run by that file alone; the body run by itself runs all.
 */
export function testsOf(file: string): Register {
  // Under the name of a file that is not there, its tests would never run.
  if (!fs.existsSync(path.join(__dirname, '..', file))) throw new Error(`tests/unit/${file} is not there to run its tests`);
  const running = path.basename(process.argv[1] ?? '');
  if (running.endsWith('.test.ts') && running !== file) return () => {};
  return it as unknown as Register;
}
