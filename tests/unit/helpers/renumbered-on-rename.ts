import fs from 'node:fs';

type Shown = 'held' | 'named';

// The functions the model is made of, as Node's fs has them before any model is put in its place.
const base: typeof fs = { ...fs };
const routed = ['statSync', 'lstatSync', 'fstatSync', 'openSync', 'closeSync', 'renameSync'] as const;

/**
 * Runs `run` with Node's fs itself showing `model` for the calls the model
 * changes, for code that reads the file system through Node's fs rather than
 * the fs it was given.
 */
export async function seenEverywhere<T>(model: typeof fs, run: () => Promise<T>): Promise<T> {
  const before = routed.map(name => fs[name]);
  const writable = fs as unknown as Record<string, unknown>;
  routed.forEach(name => { writable[name] = model[name]; });
  try {
    return await run();
  } finally {
    routed.forEach((name, index) => { writable[name] = before[index]; });
  }
}

/**
 * Node's fs as Windows shows a FAT or exFAT volume: a rename gives the file
 * another number (measured there for a move into another folder and for a
 * rename to a name of another length in one folder; only a short name
 * renamed to a short name kept it), and from then on a lookup by name and a
 * descriptor held across the rename both show that number. With
 * `elsewhere`, a lookup by name, or a descriptor opened after the rename,
 * shows yet another number, as where another file has the name
 * instead.
 */
export function renumberedOnRename(options: { elsewhere?: boolean } = {}): typeof fs {
  const moved = new Map<string, { held: bigint; named: bigint }>();
  // What each open descriptor is on, and whether it was opened before that file's last move.
  const opened = new Map<number, { key: string; before: boolean }>();
  let next = 7_000_000_000n;
  const key = (stats: { dev: bigint | number; ino: bigint | number }): string => `${BigInt(stats.dev)}:${BigInt(stats.ino)}`;
  const shown = <T extends { dev: bigint | number; ino: bigint | number; isFile(): boolean }>(stats: T, as: Shown): T => {
    const numbers = stats.isFile() ? moved.get(key(stats)) : undefined;
    if (!numbers) return stats;
    const ino = as === 'held' ? numbers.held : numbers.named;
    return Object.assign(Object.create(Object.getPrototypeOf(stats)) as object, stats, {
      ino: typeof stats.ino === 'bigint' ? ino : Number(ino)
    }) as T;
  };
  const note = (descriptor: number): void => {
    opened.set(descriptor, { key: key(base.fstatSync(descriptor, { bigint: true })), before: false });
  };
  const asOpened = (descriptor: number): Shown => (opened.get(descriptor)?.before ? 'held' : 'named');
  const move = (from: fs.PathLike, _to: fs.PathLike): void => {
    const file = base.lstatSync(from, { bigint: true });
    if (!file.isFile()) return;
    const moving = key(file);
    next += 10n;
    moved.set(moving, { held: next, named: options.elsewhere ? next + 1n : next });
    for (const entry of opened.values()) if (entry.key === moving) entry.before = true;
  };
  const handle = (real: fs.promises.FileHandle): fs.promises.FileHandle => new Proxy(real, {
    get(target, property) {
      if (property === 'stat') {
        return async (...args: unknown[]) => shown(await (target.stat as (...given: unknown[]) => Promise<fs.Stats>)(...args), asOpened(target.fd));
      }
      if (property === 'close') {
        return async () => { opened.delete(target.fd); await target.close(); };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? (value as (...given: unknown[]) => unknown).bind(target) : value;
    }
  });
  const promises = new Proxy(fs.promises, {
    get(real, property) {
      const value = Reflect.get(real, property) as unknown;
      if (property === 'stat' || property === 'lstat') {
        return async (name: fs.PathLike, ...rest: unknown[]) =>
          shown(await (value as (...given: unknown[]) => Promise<fs.Stats>).call(real, name, ...rest), 'named');
      }
      if (property === 'open') {
        return async (...args: unknown[]) => {
          const opening = await (value as (...given: unknown[]) => Promise<fs.promises.FileHandle>).apply(real, args);
          note(opening.fd);
          return handle(opening);
        };
      }
      if (property === 'rename') {
        return async (from: fs.PathLike, to: fs.PathLike) => { move(from, to); await real.rename(from, to); };
      }
      return value;
    }
  });
  return new Proxy(base as typeof fs, {
    get(real, property) {
      if (property === 'promises') return promises;
      const value = Reflect.get(real, property) as unknown;
      if (property === 'statSync' || property === 'lstatSync') {
        return (name: fs.PathLike, ...rest: unknown[]) => {
          const found = (value as (...given: unknown[]) => fs.Stats | undefined).call(real, name, ...rest);
          return found === undefined ? found : shown(found, 'named');
        };
      }
      if (property === 'fstatSync') {
        return (descriptor: number, ...rest: unknown[]) =>
          shown((value as (...given: unknown[]) => fs.Stats).call(real, descriptor, ...rest), asOpened(descriptor));
      }
      if (property === 'openSync') {
        return (...args: unknown[]) => {
          const descriptor = (value as (...given: unknown[]) => number).apply(real, args);
          note(descriptor);
          return descriptor;
        };
      }
      if (property === 'closeSync') {
        return (descriptor: number) => { opened.delete(descriptor); real.closeSync(descriptor); };
      }
      if (property === 'renameSync') {
        return (from: fs.PathLike, to: fs.PathLike) => { move(from, to); real.renameSync(from, to); };
      }
      return value;
    }
  });
}
