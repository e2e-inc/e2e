import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test as base } from 'e2e';

type NativeCheck = (title: string, script: string, ...args: string[]) => Promise<void>;

const test = base.extend<{ native: NativeCheck }>({
  native: async ({}, use) => {
    const controller = new AbortController();
    let closed: Promise<void> | undefined;
    const { PATH, HOME, ANDROID_HOME, JAVA_HOME, DEVELOPER_DIR } = process.env;
    try {
      await use((title, script, ...args) =>
        base.step(title, async () => {
          controller.signal.throwIfAborted();
          const child = spawn(process.execPath, [script, ...args], {
            env: { PATH, HOME, ANDROID_HOME, JAVA_HOME, DEVELOPER_DIR },
            stdio: 'ignore',
            signal: controller.signal,
          });
          // Aborting rejects once() before the script finishes cleaning up.
          closed = new Promise<void>((resolve) => {
            child.once('close', () => resolve());
          });
          const [code, signal] = await once(child, 'close');
          if (code !== 0) throw new Error(`${script} failed (${signal ?? code})`);
        }),
      );
    } finally {
      controller.abort();
      await closed;
    }
  },
});

test('Android instrumentation passes', { targets: ['android'] }, async ({ native }) => {
  await native('Run Android instrumentation', 'scripts/instrumentation.mjs');
});

test('XCTest results include the required screenshots', { targets: ['xcode'] }, async ({ native }) => {
  const bundle = process.env.XCRESULT_PATH;
  if (!bundle) throw new Error('Set XCRESULT_PATH to the Xcode result bundle');
  const script = 'scripts/screenshots.mjs';
  await native('Check XCTest identifiers and results', script, 'verify', '--xcresult', bundle);
  await native('Collect required screenshots', script, 'collect', '--xcresult', bundle);
});
