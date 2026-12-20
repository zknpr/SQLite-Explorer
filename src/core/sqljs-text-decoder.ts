/**
 * The sql.js glue makes its one UTF-8 decoder while it starts, from the
 * TextDecoder of the scope it runs in. A default TextDecoder drops a leading
 * U+FEFF from every text it decodes, so names and values that start with one
 * would read back without it. `startKeepingByteOrderMarks` runs the start
 * with a TextDecoder that keeps it, and puts the scope's own back afterwards.
 *
 * Used by the extension's WebAssembly engine and by the web demo's worker.
 */
export function startKeepingByteOrderMarks<T>(scope: typeof globalThis, start: () => T): T {
  const Decoder = scope.TextDecoder;
  const descriptor = Object.getOwnPropertyDescriptor(scope, 'TextDecoder');
  const Keeping = class extends Decoder {
    constructor(label?: string, options?: TextDecoderOptions) {
      super(label, { ...options, ignoreBOM: true });
    }
  };
  // Every host this runs in (Node, browser workers) holds TextDecoder as a
  // configurable property, which defineProperty replaces whether or not it
  // is writable.
  Object.defineProperty(scope, 'TextDecoder', {
    value: Keeping,
    writable: true,
    configurable: true,
    enumerable: descriptor?.enumerable ?? false
  });
  try {
    return start();
  } finally {
    if (descriptor) Object.defineProperty(scope, 'TextDecoder', descriptor);
    else delete (scope as { TextDecoder?: unknown }).TextDecoder;
  }
}
