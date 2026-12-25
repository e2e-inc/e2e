import type { SlotBinding } from './bindings.ts';
import { withEveryOperation, type DriverCall, type MobileDriver, type MobileDriverAdapter, type OpenMobileDriver } from './driver.ts';
import { answered, runCommand } from './errors.ts';
import { obj } from './objects.ts';
import type { MobileOptions } from './options.ts';
import { invalidState } from './support.ts';

export interface DeviceAccess {
  readonly options: MobileOptions;
  readonly driver: MobileDriver;
}

const CLOSE_MS = 10_000;

export const OPEN_DEVICE_MS = 300_000;

export async function closeDevice(driver: Pick<MobileDriverAdapter, 'close'>): Promise<void> {
  const signal = AbortSignal.timeout(CLOSE_MS);
  await runCommand('close the device session', async () => answered(await driver.close({ timeoutMs: CLOSE_MS, signal })), signal);
}

export async function withDevice<T>(access: DeviceAccess, binding: SlotBinding, signal: AbortSignal, work: (driver: OpenMobileDriver, call: DriverCall) => Promise<T>): Promise<T> {
  const call = { signal, timeoutMs: OPEN_DEVICE_MS };
  const driver = await openDevice(access, binding, call);
  let result: T;
  try {
    result = await work(driver, call);
  } catch (cause) {
    await closeDevice(driver).catch(() => undefined);
    throw cause;
  }
  await closeDevice(driver);
  return result;
}

export async function openDevice({ options, driver }: DeviceAccess, { deviceId }: SlotBinding, call: DriverCall): Promise<OpenMobileDriver> {
  if (deviceId === undefined) throw invalidState('no device was chosen to open');
  const coordinates = options.platform === 'android' ? (options.coordinates ?? 'dp') : undefined;
  const opening = driver.openSession(obj({ platform: options.platform, deviceId, coordinates }), call).then(answered);
  try {
    return withEveryOperation(await runCommand('open the device', () => opening, call.signal));
  } catch (cause) {
    if (call.signal.aborted) void opening.then(closeDevice).catch(() => undefined);
    throw cause;
  }
}
