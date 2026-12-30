import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isEnoent } from './codec.ts';
import { iosSimulatorDataRoot } from './ios-keychain.ts';

const COOKIE_FILE_MAGIC = Buffer.from('cook', 'ascii');

function simulatorWebViewCookiesPath(containerPath: string | undefined, udid: string): string {
  return path.join(iosSimulatorDataRoot(containerPath, udid), 'Library', 'Cookies', 'Cookies.binarycookies');
}

export function isValidCookieFile(data: Buffer): boolean {
  return data.subarray(0, COOKIE_FILE_MAGIC.length).equals(COOKIE_FILE_MAGIC);
}

export function captureIosWebViewCookies(udid: string, containerPath: string): Buffer | undefined {
  try {
    const cookies = readFileSync(simulatorWebViewCookiesPath(containerPath, udid));
    return isValidCookieFile(cookies) ? cookies : undefined;
  } catch (cause) {
    if (isEnoent(cause)) return undefined;
    throw cause;
  }
}

export function restoreIosWebViewCookies(udid: string, containerPath: string, cookies: Buffer | undefined): void {
  if (cookies === undefined) {
    clearIosWebViewCookies(udid, containerPath);
    return;
  }
  const cookiesPath = simulatorWebViewCookiesPath(containerPath, udid);
  const stagingPath = `${cookiesPath}.e2e-${randomBytes(6).toString('hex')}`;
  mkdirSync(path.dirname(cookiesPath), { recursive: true });
  try {
    writeFileSync(stagingPath, cookies, { mode: 0o600 });
    renameSync(stagingPath, cookiesPath);
  } catch (cause) {
    rmSync(stagingPath, { force: true });
    throw cause;
  }
}

export function clearIosWebViewCookies(udid: string, containerPath: string | undefined): void {
  rmSync(simulatorWebViewCookiesPath(containerPath, udid), { force: true });
}
