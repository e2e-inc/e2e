import { describe, expect, it } from 'vitest';
import { DialogRouter } from '../../src/dialogs.ts';

const dialog = (message: string, answers: boolean[]) => ({ type: 'confirm' as const, message, answer: (accept: boolean) => Promise.resolve(void answers.push(accept)) });

describe('DialogRouter', () => {
  it('reports a rejected automatic answer and dismisses the blocked dialog', async () => {
    const errors: Error[] = [];
    const router = new DialogRouter((error) => errors.push(error));
    const answers: boolean[] = [];
    router.add('accept');
    router.dispatch({
      type: 'alert',
      message: 'Heads up',
      async answer(accept) {
        if (accept) throw new Error('Not attached to an active page');
        answers.push(accept);
      },
    });
    await router.settled();

    expect(errors).toMatchObject([{ code: 'ENGINE_FAILURE', message: expect.stringContaining('Not attached to an active page') }]);
    expect(answers).toEqual([false]);
  });

  it('reports a handler that failed, answering the dialog all the same, and survives a listener that throws', async () => {
    const answers: boolean[] = [];
    const router = new DialogRouter(() => {
      throw new Error('listener broke');
    });
    router.add(() => {
      throw new Error('handler broke');
    });
    expect(() => router.dispatch(dialog('Delete?', answers))).not.toThrow();
    await expect(router.settled()).resolves.toBeUndefined();
    expect(answers).toEqual([false]);
  });
});
