import { describe, it, afterEach, mock } from 'node:test';
import assert from 'node:assert';
import {
  processProtocolMessage,
  buildMethodProxy,
  connectWorkerPort,
  WorkerPort,
  Transfer,
  InvocationTimeoutError,
  isInvocationTimeoutError,
  rejectPendingInvocations
} from '../../src/core/rpc';
import {
  CellEditPolicyError,
  CELL_EDIT_VALUE_TOO_LARGE_CODE
} from '../../src/core/cell-edit-policy';
import {
  WEBVIEW_PAYLOAD_LIMIT_ERROR_CODE,
  WEBVIEW_TRANSPORT_SURFACES,
  WebviewPayloadLimitError
} from '../../src/core/webview-transport';

describe('RPC', () => {
  describe('processProtocolMessage', () => {
    it('should ignore invalid messages', () => {
      assert.strictEqual(processProtocolMessage(null), false);
      assert.strictEqual(processProtocolMessage({}), false);
      assert.strictEqual(processProtocolMessage({ kind: 'unknown' }), false);
    });

    it('should handle invocations', (context) => {
      const methods: Record<string, (...args: unknown[]) => unknown> = {
        add: (...args: unknown[]) => (args[0] as number) + (args[1] as number)
      };

      let response: any = null;
      const sendResponse = (msg: any) => { response = msg; };

      const handled = processProtocolMessage({
        kind: 'invoke',
        correlationId: '123',
        methodName: 'add',
        parameters: [1, 2]
      }, methods, sendResponse);

      assert.strictEqual(handled, true);

      // Wait for promise resolution (processProtocolMessage handles async invocation)
      setTimeout(() => {
        assert.deepStrictEqual(response, {
          kind: 'result',
          correlationId: '123',
          payload: 3
        });
      }, 0);
    });

    it('should handle log messages with onLog callback', () => {
      let capturedLevel: string | null = null;
      let capturedArgs: unknown[] | null = null;
      const onLog = (level: string, args: unknown[]) => {
        capturedLevel = level;
        capturedArgs = args;
      };

      const handled = processProtocolMessage(
        { kind: 'log', level: 'warn', args: ['test warning', 42] },
        undefined,
        undefined,
        onLog
      );

      assert.strictEqual(handled, true);
      assert.strictEqual(capturedLevel, 'warn');
      assert.deepStrictEqual(capturedArgs, ['test warning', 42]);
    });

    it('should handle log messages without onLog callback (silent drop)', () => {
      // Log messages should still return true (handled) even without a callback
      const handled = processProtocolMessage(
        { kind: 'log', level: 'error', args: ['ignored error'] }
      );

      assert.strictEqual(handled, true);
    });

    it('should handle unknown methods', () => {
      const methods = {};
      let response: any = null;
      const sendResponse = (msg: any) => { response = msg; };

      processProtocolMessage({
        kind: 'invoke',
        correlationId: '123',
        methodName: 'unknown',
        parameters: []
      }, methods, sendResponse);

      assert.deepStrictEqual(response, {
        kind: 'result',
        correlationId: '123',
        errorText: 'Unknown method: unknown'
      });
    });

    it('rejects non-array invocation parameters before dispatch', () => {
      const ping = mock.fn();
      let response: any = null;

      const handled = processProtocolMessage({
        kind: 'invoke',
        correlationId: 'malformed-parameters',
        methodName: 'ping',
        parameters: 'spread-me-as-characters'
      } as any, { ping }, message => { response = message; });

      assert.strictEqual(handled, true);
      assert.strictEqual(ping.mock.callCount(), 0);
      assert.deepStrictEqual(response, {
        kind: 'result',
        correlationId: 'malformed-parameters',
        errorText: 'RPC parameters must be an array'
      });
    });

    it('drops an unsafe invocation correlation ID before dispatch or reflection', async () => {
      const ping = mock.fn();
      const responses: unknown[] = [];

      const handled = processProtocolMessage({
        kind: 'invoke',
        correlationId: { secret: 'must-not-be-reflected' },
        methodName: 'ping',
        parameters: []
      } as any, { ping }, message => { responses.push(message); });
      await new Promise(resolve => setImmediate(resolve));

      assert.strictEqual(handled, true);
      assert.strictEqual(ping.mock.callCount(), 0);
      assert.deepStrictEqual(responses, []);
    });

    it('faults a pending call cleanly when a response error is not text', () => {
      let fault: Error | undefined;
      const pending = new Map<string, any>([[
        'malformed-error',
        {
          onComplete() {},
          onFault(error: Error) { fault = error; },
          expirationTimer: setTimeout(() => undefined, 60_000)
        }
      ]]);

      assert.doesNotThrow(() => processProtocolMessage({
        kind: 'result',
        correlationId: 'malformed-error',
        errorText: { secret: 'not text' }
      } as any, undefined, undefined, undefined, pending));

      assert.match(fault?.message ?? '', /malformed RPC error response/i);
      assert.strictEqual(pending.size, 0);
    });

    it('responds when a method rejects with a value that cannot be stringified', { timeout: 200 }, async () => {
      const hostile = {
        [Symbol.toPrimitive]() {
          throw new Error('coercion trap');
        }
      };

      const response = await new Promise<unknown>(resolve => {
        processProtocolMessage({
          kind: 'invoke',
          correlationId: 'hostile-rejection',
          methodName: 'fail',
          parameters: []
        }, {
          fail() {
            throw hostile;
          }
        }, resolve as any);
      });

      assert.deepStrictEqual(response, {
        kind: 'result',
        correlationId: 'hostile-rejection',
        errorText: 'Unknown remote error'
      });
    });

    it('should handle Transfer wrappers in return value', () => {
      const buffer = new ArrayBuffer(8);
      const methods = {
        getData: () => new Transfer({ data: buffer }, [buffer])
      };

      let response: any = null;
      let transfer: Transferable[] | undefined = undefined;
      const sendResponse = (msg: any, t?: Transferable[]) => {
        response = msg;
        transfer = t;
      };

      processProtocolMessage({
        kind: 'invoke',
        correlationId: '123',
        methodName: 'getData',
        parameters: []
      }, methods, sendResponse);

      setTimeout(() => {
        assert.deepStrictEqual(response, {
          kind: 'result',
          correlationId: '123',
          payload: { data: buffer }
        });
        assert.strictEqual(transfer?.length, 1);
        assert.strictEqual(transfer?.[0], buffer);
      }, 0);
    });
  });

  describe('buildMethodProxy', () => {
    it('rejects and clears every pending invocation when its transport retires', async () => {
      const proxy = buildMethodProxy<{
        first: () => Promise<void>;
        second: () => Promise<void>;
      }>(() => {}, ['first', 'second']);
      const first = proxy.first();
      const second = proxy.second();
      const retired = new Error('RPC transport closed');

      rejectPendingInvocations(proxy.__pendingInvocations, retired);

      assert.strictEqual(proxy.__pendingInvocations.size, 0);
      await assert.rejects(first, error => error === retired);
      await assert.rejects(second, error => error === retired);
    });

    it('should extract transferables from arguments', () => {
      let dispatchedEnvelope: any = null;
      let dispatchedTransfer: Transferable[] | undefined = undefined;

      const dispatcher = (envelope: any, transfer?: Transferable[]) => {
        dispatchedEnvelope = envelope;
        dispatchedTransfer = transfer;
      };

      // Never answered: a short limit, or the call's timer keeps this file's process for a minute.
      const proxy = buildMethodProxy<{ sendData: (data: any) => Promise<void> }>(
        dispatcher,
        ['sendData'],
        1
      );

      const buffer = new ArrayBuffer(8);
      const data = new Transfer({ buf: buffer }, [buffer]);

      // Promise executor runs synchronously so dispatcher should be called immediately
      proxy.sendData(data).catch(() => {}); // Prevent unhandled rejection

      assert.ok(dispatchedEnvelope);
      assert.strictEqual(dispatchedEnvelope.kind, 'invoke');
      assert.strictEqual(dispatchedEnvelope.methodName, 'sendData');
      assert.deepStrictEqual(dispatchedEnvelope.parameters, [{ buf: buffer }]);

      const transfer = dispatchedTransfer as unknown as Transferable[];
      assert.ok(transfer);
      assert.strictEqual(transfer.length, 1);
      assert.strictEqual(transfer[0], buffer);
    });

    it('round-trips nested own prototype-spelled keys without changing prototypes', async () => {
      let invocation: unknown;
      const proxy = buildMethodProxy<{
        echo: (value: unknown) => Promise<unknown>;
      }>(envelope => { invocation = envelope; }, ['echo']);
      const nested = JSON.parse(
        '{"__proto__":{"polluted":"rpc-prototype"},' +
        '"constructor":"constructor-value","prototype":"prototype-value"}'
      );

      const pending = proxy.echo({ nested });
      const response = await new Promise<unknown>(resolve => {
        processProtocolMessage(
          invocation,
          { echo: (value: unknown) => value },
          resolve as any
        );
      });
      processProtocolMessage(
        response,
        undefined,
        undefined,
        undefined,
        proxy.__pendingInvocations
      );
      const roundTripped = await pending as { nested: Record<string, unknown> };

      assert.strictEqual(Object.getPrototypeOf(roundTripped.nested), Object.prototype);
      assert.strictEqual(
        Object.prototype.propertyIsEnumerable.call(roundTripped.nested, '__proto__'),
        true
      );
      assert.deepStrictEqual(Object.keys(roundTripped.nested), [
        '__proto__',
        'constructor',
        'prototype'
      ]);
      assert.deepStrictEqual(roundTripped.nested.__proto__, { polluted: 'rpc-prototype' });
      assert.strictEqual(roundTripped.nested.constructor, 'constructor-value');
      assert.strictEqual(roundTripped.nested.prototype, 'prototype-value');
    });

    it('rejects and removes pending state when a transport dispatcher throws', async () => {
      const boundaryError = new Error('boundary rejected request');
      const proxy = buildMethodProxy<{ sendData: (data: unknown) => Promise<void> }>(
        () => { throw boundaryError; },
        ['sendData']
      );

      await assert.rejects(proxy.sendData('payload'), error => error === boundaryError);
      assert.strictEqual(proxy.__pendingInvocations.size, 0);
    });
  });

  it('preserves invocation-timeout identity across a worker response', async () => {
    let invocation: unknown;
    const proxy = buildMethodProxy<{ revert: () => Promise<void> }>(
      envelope => { invocation = envelope; },
      ['revert']
    );
    const pending = proxy.revert();
    const response = await new Promise<unknown>(resolve => {
      processProtocolMessage(
        invocation,
        {
          revert() {
            throw new InvocationTimeoutError('discardModifications', 'worker history timed out');
          }
        },
        resolve as any
      );
    });

    processProtocolMessage(
      response,
      undefined,
      undefined,
      undefined,
      proxy.__pendingInvocations
    );

    await assert.rejects(pending, error => {
      if (!(error instanceof InvocationTimeoutError)) return false;
      const timeoutError: InvocationTimeoutError = error;
      assert.strictEqual(isInvocationTimeoutError(timeoutError), true);
      assert.strictEqual(timeoutError.methodName, 'discardModifications');
      assert.strictEqual(timeoutError.message, 'worker history timed out');
      return true;
    });
  });

  it('preserves typed cell-edit refusals across a worker response', async () => {
    let invocation: unknown;
    const proxy = buildMethodProxy<{ insertRow: () => Promise<void> }>(
      envelope => { invocation = envelope; },
      ['insertRow']
    );
    const pending = proxy.insertRow();
    const response = await new Promise<unknown>(resolve => {
      processProtocolMessage(
        invocation,
        {
          insertRow() {
            throw new CellEditPolicyError('text', 2049, 2048);
          }
        },
        resolve as any
      );
    });

    processProtocolMessage(
      response,
      undefined,
      undefined,
      undefined,
      proxy.__pendingInvocations
    );

    await assert.rejects(pending, error => {
      if (!(error instanceof CellEditPolicyError)) return false;
      assert.strictEqual(error.code, CELL_EDIT_VALUE_TOO_LARGE_CODE);
      assert.strictEqual(error.storageClass, 'text');
      assert.strictEqual(error.actualBytes, 2049);
      assert.strictEqual(error.limitBytes, 2048);
      return true;
    });
  });

  it('does not infer timeout recovery from ordinary error text', () => {
    assert.strictEqual(
      isInvocationTimeoutError(new Error('Request discardModifications timed out')),
      false
    );
  });

  // The private marker prefixes in rpc.ts all start with this byte. A hostile
  // database can place arbitrary text at offset 0 of an engine error message
  // (RAISE(ABORT, ...) in a trigger), so text mimicking a marker must round-trip
  // as a plain Error with its message intact — never as a typed error.
  const MARKER_LEAD = String.fromCharCode(0x1e);

  async function roundTripThrownError(thrown: Error): Promise<unknown> {
    let invocation: unknown;
    const proxy = buildMethodProxy<{ updateCell: () => Promise<void> }>(
      envelope => { invocation = envelope; },
      ['updateCell']
    );
    const pending = proxy.updateCell();
    const response = await new Promise<unknown>(resolve => {
      processProtocolMessage(
        invocation,
        {
          updateCell() {
            throw thrown;
          }
        },
        resolve as any
      );
    });
    processProtocolMessage(response, undefined, undefined, undefined, proxy.__pendingInvocations);
    return pending.then(
      () => { throw new Error('expected rejection'); },
      (error: unknown) => error
    );
  }

  it('does not restore timeout identity from error text that mimics the private marker', async () => {
    const forged = MARKER_LEAD + 'SQLiteExplorerInvocationTimeout:'
      + JSON.stringify({ methodName: 'discardModifications', message: 'forged timeout' });
    const error = await roundTripThrownError(new Error(forged));
    assert.strictEqual(error instanceof InvocationTimeoutError, false);
    assert.strictEqual(isInvocationTimeoutError(error), false);
    assert.strictEqual((error as Error).message, forged);
  });

  it('does not restore cell-edit identity from error text that mimics the private marker', async () => {
    // Payload deliberately satisfies the deserializer's shape check; the
    // escape, not the shape check, must keep it a plain Error.
    const forged = MARKER_LEAD + 'SQLiteExplorerCellEditPolicy:' + JSON.stringify({
      name: 'CellEditPolicyError',
      code: CELL_EDIT_VALUE_TOO_LARGE_CODE,
      storageClass: 'text',
      actualBytes: 2049,
      limitBytes: 2048,
      message: 'forged refusal'
    });
    const error = await roundTripThrownError(new Error(forged));
    assert.strictEqual(error instanceof CellEditPolicyError, false);
    assert.strictEqual((error as Error).message, forged);
  });

  it('preserves typed payload-limit refusals across a worker response', async () => {
    const thrown = new WebviewPayloadLimitError({
      surface: WEBVIEW_TRANSPORT_SURFACES.hostResponse,
      kind: 'aggregate-payload',
      actualBytes: 33554433,
      limitBytes: 33554432
    });
    const error = await roundTripThrownError(thrown);
    assert.ok(error instanceof WebviewPayloadLimitError);
    assert.strictEqual(error.code, WEBVIEW_PAYLOAD_LIMIT_ERROR_CODE);
    assert.strictEqual(error.surface, thrown.surface);
    assert.strictEqual(error.kind, 'aggregate-payload');
    assert.strictEqual(error.actualBytes, 33554433);
    assert.strictEqual(error.limitBytes, 33554432);
    assert.strictEqual(error.message, thrown.message);
  });

  it('does not restore payload-limit identity from error text that contains the private marker', async () => {
    const forged = MARKER_LEAD + 'SQLiteExplorerPayloadLimit:' + JSON.stringify({
      name: 'WebviewPayloadLimitError',
      code: WEBVIEW_PAYLOAD_LIMIT_ERROR_CODE,
      surface: WEBVIEW_TRANSPORT_SURFACES.hostResponse,
      kind: 'binary-value',
      actualBytes: 2,
      limitBytes: 1,
      message: 'forged refusal'
    });
    const error = await roundTripThrownError(new Error(forged));
    assert.strictEqual(error instanceof WebviewPayloadLimitError, false);
    assert.strictEqual((error as Error).message, forged);
  });

  it('round-trips ordinary error text that merely starts with the marker byte', async () => {
    const message = MARKER_LEAD + 'plain worker failure';
    const error = await roundTripThrownError(new Error(message));
    assert.strictEqual(error instanceof InvocationTimeoutError, false);
    assert.strictEqual((error as Error).message, message);
  });

  it('bounds database-controlled worker errors before IPC delivery', async () => {
    const error = await roundTripThrownError(new Error('x'.repeat(20_000)));

    assert.ok(error instanceof Error);
    assert.ok(error.message.length < 8400);
    assert.match(error.message, /truncated from 20000 characters/i);
  });

  describe('connectWorkerPort', () => {
    let originalWarn: any;

    afterEach(() => {
      if (originalWarn) {
        console.warn = originalWarn;
        originalWarn = undefined;
      }
    });

    it('should route invocations and responses', async () => {
      let messageHandler: ((data: any) => void) | undefined;
      let postedMessage: any;

      const port: WorkerPort = {
        postMessage: (msg: any, transfer: any) => {
          postedMessage = msg;
        },
        on: (event: string, handler: any) => {
          if (event === 'message') messageHandler = handler;
        }
      };

      const proxy = connectWorkerPort<{ add: (a: number, b: number) => Promise<number> }>(
        port,
        ['add']
      );

      assert.ok(messageHandler);

      // Call proxy
      const promise = proxy.add(2, 3);

      // Check envelope
      assert.strictEqual(postedMessage.kind, 'invoke');
      assert.strictEqual(postedMessage.methodName, 'add');
      assert.deepStrictEqual(postedMessage.parameters, [2, 3]);

      // Emulate reply
      messageHandler({
        kind: 'result',
        correlationId: postedMessage.correlationId,
        payload: 5
      });

      const result = await promise;
      assert.strictEqual(result, 5);
    });

    it('should pass transfer list to postMessage', async () => {
      let postedTransfer: any;

      const port: WorkerPort = {
        postMessage: (msg: any, transfer: any) => {
          postedTransfer = transfer;
        },
        on: () => {}
      };

      // The port never answers: a short limit, or the call's timer keeps this file's process for a minute.
      const proxy = connectWorkerPort<{ send: (data: any) => Promise<void> }>(
        port,
        ['send'],
        undefined,
        1
      );

      const buffer = new ArrayBuffer(8);
      proxy.send(new Transfer({ buf: buffer }, [buffer])).catch(() => {});

      assert.strictEqual(postedTransfer?.length, 1);
      assert.strictEqual(postedTransfer?.[0], buffer);
    });

    it('should fallback to copy if transfer throws', async () => {
      let callCount = 0;
      let hadTransfer = false;
      let fallbackMessage = null;

      originalWarn = console.warn;
      let warnCalled = false;
      let warnArgs: any[] = [];
      console.warn = (...args: any[]) => {
        warnCalled = true;
        warnArgs = args;
      };

      const errorToThrow = new Error('Transfer not supported');

      const port: WorkerPort = {
        postMessage: (msg: any, transfer: any) => {
          callCount++;
          if (transfer && transfer.length > 0) {
            hadTransfer = true;
            throw errorToThrow;
          } else {
            fallbackMessage = msg;
          }
        },
        on: () => {}
      };

      // The port never answers: a short limit, or the call's timer keeps this file's process for a minute.
      const proxy = connectWorkerPort<{ send: (data: any) => Promise<void> }>(
        port,
        ['send'],
        undefined,
        1
      );

      const buffer = new ArrayBuffer(8);
      proxy.send(new Transfer({ buf: buffer }, [buffer])).catch(() => {});

      assert.strictEqual(callCount, 2);
      assert.strictEqual(hadTransfer, true);
      assert.ok(fallbackMessage);
      assert.strictEqual(warnCalled, true);
      assert.strictEqual(warnArgs[0], 'Transfer failed, falling back to copy');
      assert.strictEqual(warnArgs[1], errorToThrow);
    });

    it('should route log messages to onLog', () => {
      let messageHandler: ((data: any) => void) | undefined;
      let logLevel: string | null = null;
      let logArgs: any = null;

      const port: WorkerPort = {
        postMessage: () => {},
        on: (event: string, handler: any) => {
          if (event === 'message') messageHandler = handler;
        }
      };

      connectWorkerPort(port, [], (level, args) => {
        logLevel = level;
        logArgs = args;
      });

      assert.ok(messageHandler);

      messageHandler({
        kind: 'log',
        level: 'info',
        args: ['hello world']
      });

      assert.strictEqual(logLevel, 'info');
      assert.deepStrictEqual(logArgs, ['hello world']);
    });
  });
});
