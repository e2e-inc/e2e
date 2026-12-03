import { EngineError } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import { translate } from '../../src/errors.ts';
import { BidiError } from '../../src/protocol/connection.ts';

describe('translate', () => {
  it("reads Firefox's failure on a call whose document was replaced as a stale node", () => {
    const cause = new BidiError('script.callFunction', 'unknown error', "TypeError: right-hand side of 'in' should be an object, got null");
    const error = translate(cause, 'locate', false);
    expect(error).toBeInstanceOf(EngineError);
    expect((error as EngineError).code).toBe('NODE_STALE');
    expect((error as EngineError).retryable).toBe(true);
  });

  it('says input may have reached the app when the document went while it was sent', () => {
    const cause = new BidiError('script.callFunction', 'unknown error', "TypeError: right-hand side of 'in' should be an object, got null");
    expect((translate(cause, 'tap', true) as EngineError).code).toBe('ACTION_MAY_HAVE_COMMITTED');
  });

  it('keeps any other unknown error an engine failure', () => {
    const cause = new BidiError('script.callFunction', 'unknown error', 'TypeError: x is not a function');
    expect((translate(cause, 'locate', false) as EngineError).code).toBe('ENGINE_FAILURE');
  });
});
