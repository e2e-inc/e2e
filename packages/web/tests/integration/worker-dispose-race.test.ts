import { expect, it } from 'vitest';
import { openHandle, startWorker } from '../helpers/harness.ts';

it('fails an open that a dispose overtook instead of returning a handle on a closed browser', async () => {
  const { worker } = await startWorker();
  const opening = openHandle(worker).then(
    () => 'opened',
    (error: unknown) => error,
  );
  await worker.dispose({ signal: AbortSignal.timeout(30_000) });
  expect(await opening).toMatchObject({ name: 'EngineError' });
  await expect(openHandle(worker)).rejects.toMatchObject({ code: 'INVALID_STATE' });
}, 60_000);
