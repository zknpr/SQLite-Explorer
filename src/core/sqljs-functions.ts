/**
 * The SQL functions of a WebAssembly connection beside SQLite's own.
 *
 * sql.js can register a contributed set of functions on each connection. That
 * set stays off, so the scalar functions are SQLite's, as on the native
 * engine. median() and stdev() are defined here instead.
 */

/** Every load of the sql.js glue takes these settings. */
export const SQLJS_SETTINGS = { useOldExtensionFunctions: false } as const;

/** The values one median() holds: 128 MiB of them. */
const MEDIAN_MAX_VALUES = 2 ** 24;

interface AggregateFunction<State> {
  init: () => State;
  // sql.js takes the function's argument count from the length of `step`.
  step: (state: State, value: unknown) => State;
  finalize: (state: State) => number | null;
}

export interface AggregateHost {
  create_aggregate?<State>(name: string, definition: AggregateFunction<State>): unknown;
}

/** The number SQLite reads in a value: a text's leading number, else 0. */
function numberIn(value: unknown): number {
  if (typeof value === 'number') return value;
  return typeof value === 'string' ? Number.parseFloat(value) || 0 : 0;
}

/** Defines median(X) and stdev(X), the sample standard deviation, on a connection. NULLs are left out. */
export function defineStatistics(db: AggregateHost): void {
  db.create_aggregate?.<number[]>('median', {
    init: () => [],
    step: (values, value) => {
      if (value === null) return values;
      if (values.length >= MEDIAN_MAX_VALUES) throw new Error(`median() takes at most ${MEDIAN_MAX_VALUES} values`);
      values.push(numberIn(value));
      return values;
    },
    finalize: values => {
      const sorted = Float64Array.from(values).sort();
      const middle = sorted.length >> 1;
      if (sorted.length === 0) return null;
      if (sorted.length % 2 === 1) return sorted[middle];
      const sum = sorted[middle - 1] + sorted[middle];
      // Halved first where the sum is past the largest number; elsewhere that would lose the smallest ones.
      return Number.isFinite(sum) ? sum / 2 : sorted[middle - 1] / 2 + sorted[middle] / 2;
    }
  });
  db.create_aggregate?.<{ count: number; mean: number; squares: number }>('stdev', {
    init: () => ({ count: 0, mean: 0, squares: 0 }),
    step: (state, value) => {
      if (value === null) return state;
      const number = numberIn(value);
      const delta = number - state.mean;
      state.mean += delta / ++state.count;
      state.squares += delta * (number - state.mean);
      return state;
    },
    finalize: ({ count, squares }) => count > 1 ? Math.sqrt(squares / (count - 1)) : 0
  });
}
