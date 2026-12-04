import { describe, expect, it } from 'vitest';
import { pageCall, pageRead } from '../../src/page-lib.ts';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';

/** Captures the function declaration the page library sends, and answers with nothing. */
async function sentDeclaration(call: (connection: BidiConnection) => Promise<unknown>): Promise<string> {
  let declaration = '';
  let receive: (message: string) => void = () => undefined;
  const transport: BidiTransport = {
    send: (message) => {
      const command = JSON.parse(message) as { id: number; params: { functionDeclaration: string } };
      declaration = command.params.functionDeclaration;
      queueMicrotask(() => receive(JSON.stringify({ type: 'success', id: command.id, result: { type: 'success', realm: 'r', result: { type: 'undefined' } } })));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  await call(new BidiConnection(transport)).catch(() => undefined);
  return declaration;
}

describe('page library', () => {
  // The library is sent as source text: plain JavaScript a type checker never sees, so a TypeScript cast there fails only in the page.
  it('sends source the page can parse, for a call and a read', async () => {
    const call = await sentDeclaration((connection) => pageCall(connection, 'context', 'readyState'));
    const read = await sentDeclaration((connection) => pageRead(connection, 'context', { mode: 'agent', maxNodes: 10, testIdAttribute: 'data-testid' } as never, []));
    for (const declaration of [call, read]) {
      // A command that left the declaration out sends undefined, which parses as source too.
      expect(typeof declaration).toBe('string');
      expect(declaration.length).toBeGreaterThan(0);
      expect(() => new Function(`return (${declaration});`)).not.toThrow();
    }
  });
});
