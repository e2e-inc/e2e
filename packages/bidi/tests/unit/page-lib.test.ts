import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { SECURE_FIELD_SELECTOR } from '@e2e-dev/dom';
import { focusedFrame, installPreloadScripts, pageCall, pageRead, type ReadOptions } from '../../src/page-lib.ts';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';

/** What one page library command sent: the function declaration and its arguments. */
interface Sent {
  readonly declaration: string;
  readonly args: readonly { readonly type: string; readonly value: string }[];
}

/** Captures the command the page library sends, and answers with nothing. */
async function sent(call: (connection: BidiConnection) => Promise<unknown>): Promise<Sent> {
  let command: Sent = { declaration: '', args: [] };
  let receive: (message: string) => void = () => undefined;
  const transport: BidiTransport = {
    send: (message) => {
      const parsed = JSON.parse(message) as { id: number; params: { functionDeclaration: string; arguments: Sent['args'] } };
      command = { declaration: parsed.params.functionDeclaration, args: parsed.params.arguments };
      queueMicrotask(() => receive(JSON.stringify({ type: 'success', id: parsed.id, result: { type: 'success', realm: 'r', result: { type: 'undefined' } } })));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  await call(new BidiConnection(transport)).catch(() => undefined);
  return command;
}

describe('page library', () => {
  // The library is sent as source text: plain JavaScript a type checker never sees, so a TypeScript cast there fails only in the page.
  it('sends source the page can parse, for a call and a read', async () => {
    const options: ReadOptions = { testIdAttribute: 'data-testid', secureFieldSelector: SECURE_FIELD_SELECTOR, mode: { kind: 'all', maxNodes: 10, idSeed: 1 } };
    const call = await sent((connection) => pageCall(connection, 'context', 'readyState'));
    const read = await sent((connection) => pageRead(connection, 'context', options, ['#a']));
    for (const { declaration } of [call, read]) {
      // A command that left the declaration out sends undefined, which parses as source too.
      expect(typeof declaration).toBe('string');
      expect(declaration.length).toBeGreaterThan(0);
      expect(() => new Function(`return (${declaration});`)).not.toThrow();
    }
    expect(read.args.map((arg) => arg.value)).toEqual(['read', JSON.stringify([options, ['#a'], false, false, null])]);
  });

  // A page may replace a built-in the library names (`window.Map = 1`); the library reads the copy the preload script took before the page's scripts ran.
  it('runs with the built-ins the preload script kept when the page replaces them', async () => {
    const preloads: string[] = [];
    let receive: (message: string) => void = () => undefined;
    const transport: BidiTransport = {
      send: (message) => {
        const parsed = JSON.parse(message) as { id: number; params: { functionDeclaration: string } };
        preloads.push(parsed.params.functionDeclaration);
        queueMicrotask(() => receive(JSON.stringify({ type: 'success', id: parsed.id, result: { script: 'preload' } })));
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    await installPreloadScripts(new BidiConnection(transport), 'user-context');
    const { declaration } = await sent((connection) => pageCall(connection, 'context', 'readyState'));
    // The closed-shadow preload wraps `Element.prototype.attachShadow`.
    const page = vm.createContext({ document: { readyState: 'complete' }, Element: { prototype: {} } });
    for (const preload of preloads) vm.runInContext(`(${preload})()`, page);
    vm.runInContext('globalThis.JSON = null; globalThis.Map = 1; globalThis.Event = null; globalThis.Symbol = undefined;', page);
    const call = vm.runInContext(`(${declaration})`, page) as (name: string, json: string) => Promise<unknown>;
    await expect(call('readyState', '[]')).resolves.toBe('"complete"');
    // Without the preload's copy, the page's replacements are what the library reads.
    const bare = vm.createContext({ document: { readyState: 'complete' } });
    vm.runInContext('globalThis.JSON = null;', bare);
    await expect((vm.runInContext(`(${declaration})`, bare) as (name: string, json: string) => Promise<unknown>)('readyState', '[]')).rejects.toThrow();
  });

  // A window answers as its browsing context only when the call returns it as it is: as JSON it is `{}`.
  it('answers the focused iframe as its window, not as JSON', async () => {
    const { declaration } = await sent((connection) => focusedFrame(connection, 'context'));
    const frameWindow = { name: 'frame window' };
    /** Stands in for `Document` and `ShadowRoot`, which the library tests a root against. */
    class Root {
      activeElement = { localName: 'iframe', contentWindow: frameWindow, shadowRoot: null };
    }
    const document = new Root();
    const page = vm.createContext({ document, Document: Root, ShadowRoot: Root });
    const call = vm.runInContext(`(${declaration})`, page) as (name: string, json: string) => Promise<unknown>;
    await expect(call('focusedFrame', '[]')).resolves.toBe(frameWindow);
    document.activeElement = { localName: 'input', contentWindow: frameWindow, shadowRoot: null };
    await expect(call('focusedFrame', '[]')).resolves.toBeNull();
  });
});
