import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test as base } from 'e2e';

type NativeCheck = (title: string, script: string, ...args: string[]) => Promise<void>;

const test = base.extend<{ native: NativeCheck }>({
  native: async ({}, use) => {
    const controller = new AbortController();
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
          const [code, signal] = await once(child, 'close');
          if (code !== 0) throw new Error(`${script} failed (${signal ?? code})`);
        }),
      );
    } finally {
      controller.abort();
    }
  },
});

test('phone and watch exchange messages after restart', { targets: ['wear'] }, async ({ native }) => {
  await native('Run phone and watch instrumentation', 'scripts/wear.mjs');
});

test('release screenshots pass the native checks', { targets: ['xcode'] }, async ({ native }) => {
  const bundle = process.env.XCRESULT_PATH;
  if (!bundle) throw new Error('Set XCRESULT_PATH to the Xcode result bundle');
  const script = 'scripts/screenshots.mjs';
  await native('Check XCTest identifiers and results', script, 'verify', '--xcresult', bundle);
  await native('Check capture attempts and device families', script, 'collect', '--xcresult', bundle);
});
