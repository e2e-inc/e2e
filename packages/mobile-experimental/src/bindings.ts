import type { MobileAppDeclaration } from './app.ts';
import type { MobilePlatform } from './options.ts';

/** The local device one worker slot drives; `{}` leaves the choice to the engine. */
export interface SlotBinding {
  /** The device's name. */
  readonly device?: string | undefined;
  /** The device's id: a simulator or iPhone's UDID, an Android serial, or an `apksim:` instance. */
  readonly deviceId?: string | undefined;
}

/** One device a worker drives. JSON only, since `start` can run in a different process. */
export interface MobileResource {
  /** The device. */
  readonly binding: SlotBinding;
  /** The session's name, made from the run and the slot. */
  readonly session: string;
  /** Shared by replacement workers even if their temporary directories differ. */
  readonly receiptDir?: string | undefined;
}

export interface PoolPrepareInfo {
  readonly runId: string;
  readonly targetName: string;
  readonly slots: number;
  readonly device?: string | undefined;
  readonly reservedDevices?: ReadonlySet<string> | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
}

export function deviceKey(binding: SlotBinding): string | undefined {
  return binding.deviceId ?? binding.device;
}

export function deviceLabel(binding: SlotBinding | undefined): string | undefined {
  return binding?.device ?? binding?.deviceId;
}

const UDID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;
const EMULATOR_SERIAL = /^emulator-\d+$/;
const APKSIM_ID = /^apksim:/;

export function reservationId(platform: MobilePlatform, id: string): string {
  return platform === 'ios' && UDID.test(id) ? id.toUpperCase() : id;
}

export function isEmulatorSerial(id: string): boolean {
  return EMULATOR_SERIAL.test(id);
}

export function isApksimId(id: string): boolean {
  return APKSIM_ID.test(id);
}

export function readsAsDeviceId(device: string): boolean {
  return UDID.test(device) || isEmulatorSerial(device) || isApksimId(device);
}

export function pinnedApp(app: Pick<MobileAppDeclaration, 'bundleId'>, installedApp: string | undefined): string | undefined {
  return app.bundleId ?? installedApp;
}
