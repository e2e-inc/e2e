/**
 * Free ports for app URLs declared with port 0. The runner picks them once,
 * after the config loads and before anything spawns, and hands the
 * assignments (`config.ports`, by target name) to every worker in its
 * bootstrap, so each process resolves the same app URLs from the same file.
 */

import net from 'node:net';
import { assignPorts, type ResolvedConfig, type ResolvedTarget } from '@e2e-dev/core/lib/config/resolve';
import { ConfigurationError, errorMessage } from '@e2e-dev/core/lib/internal/errors';
import { cancelledError, NEVER_ABORTS, withAbort } from '@e2e-dev/core/lib/internal/time';
import { portOf } from '@e2e-dev/core/lib/internal/urls';
import type { PortReservation } from '@e2e-dev/core/lib/run/managed-process';

export interface AllocatedPorts<Config> extends Disposable {
  readonly config: Config;
  readonly reservations: ReadonlyMap<string, PortReservation>;
  /** Releases every port still held by this allocation. */
  release(): void;
}

/**
 * The config with a free port assigned to every target whose URL asked for
 * one and has none yet; the same config when none did. The owning process
 * holds each port until its command spawns or the allocation is released. A
 * loopback host this machine cannot bind is a bad app URL, reported before
 * anything starts.
 */
export async function allocateAppPorts<Config extends ResolvedConfig>(config: Config, signal?: AbortSignal): Promise<AllocatedPorts<Config>> {
  return allocatePorts(config, config.targets, signal);
}

/**
 * A port for one target alone, for a session that opens it and must not
 * fail on another target's URL. Returns the config and the target as it now reads.
 */
export async function allocateTargetPorts<Config extends ResolvedConfig>(config: Config, target: ResolvedTarget, signal?: AbortSignal): Promise<AllocatedPorts<Config> & { target: ResolvedTarget }> {
  const allocated = await allocatePorts(config, [target], signal);
  return { ...allocated, target: allocated.config.targets.find((candidate) => candidate.name === target.name)! };
}

/** Assigns the requested ports and owns their listeners until launch or cancellation. */
async function allocatePorts<Config extends ResolvedConfig>(config: Config, among: readonly ResolvedTarget[], signal?: AbortSignal): Promise<AllocatedPorts<Config>> {
  const pending = among.filter((target) => target.app.portRequest !== undefined && !Object.hasOwn(config.ports, target.name));
  const reservations = new Map<string, PortReservation>();
  /** Closes the listening sockets synchronously and forgets the abort listener. */
  const release = (): void => {
    signal?.removeEventListener('abort', release);
    for (const reservation of reservations.values()) reservation.release();
    reservations.clear();
  };
  const ports: Record<string, number> = { ...config.ports };
  const unavailable = new Set(Object.values(ports));
  // A command can declare a fixed endpoint before it is listening. The OS
  // can hand that port out as ephemeral, so keep it available to the command.
  for (const { app } of among) {
    if (app.command === undefined) continue;
    const basePort = app.base === undefined ? undefined : portOf(app.base);
    if (basePort !== undefined && basePort !== 0) unavailable.add(basePort);
    if (app.readyUrl !== undefined) {
      const ready = new URL(app.readyUrl);
      const port = ready.port === '' ? (ready.protocol === 'https:' ? 443 : 80) : Number(ready.port);
      if (port !== 0) unavailable.add(port);
    }
  }
  if (pending.length > 0) signal?.addEventListener('abort', release, { once: true });
  try {
    for (const { name, app } of pending) {
      if (signal?.aborted) break;
      const host = app.portRequest!.host;
      let reservation: PortReservation;
      try {
        reservation = await reserveAvailable(host, unavailable, signal ?? NEVER_ABORTS);
      } catch (cause) {
        if (signal?.aborted) break;
        throw new ConfigurationError(
          'INVALID_APP_URL',
          `target "${name}" asks for a free port on ${host}, which this machine cannot bind: ${errorMessage(cause)}`,
          { cause },
        );
      }
      if (signal?.aborted) {
        reservation.release();
        break;
      }
      reservations.set(name, reservation);
      ports[name] = reservation.port;
      unavailable.add(reservation.port);
    }
    const assigned = pending.length === 0 || signal?.aborted ? config : assignPorts(config, ports);
    if (signal?.aborted === true) release();
    return { config: assigned, reservations, release, [Symbol.dispose]: release };
  } catch (cause) {
    release();
    throw cause;
  }
}

/** Keeps rejected ports bound during the retry so the OS returns a different port each time. */
async function reserveAvailable(host: string, unavailable: ReadonlySet<number>, signal: AbortSignal): Promise<PortReservation> {
  const rejected: PortReservation[] = [];
  try {
    for (;;) {
      const reservation = await reserve(host, signal);
      if (!unavailable.has(reservation.port)) return reservation;
      rejected.push(reservation);
    }
  } finally {
    for (const reservation of rejected) reservation.release();
  }
}

/** Holds an ephemeral port on `host` and resets incoming connections to avoid TIME_WAIT on release. */
async function reserve(host: string, signal: AbortSignal): Promise<PortReservation> {
  const server = net.createServer((socket) => {
    if (typeof socket.resetAndDestroy === 'function') socket.resetAndDestroy();
    else socket.destroy();
  }).unref();
  try {
    await withAbort(
      () => new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        // A URL spells an IPv6 host in brackets; the socket API wants it bare.
        server.listen({ port: 0, host: host.startsWith('[') ? host.slice(1, -1) : host, exclusive: true }, resolve);
      }),
      signal,
      cancelledError,
    );
  } catch (cause) {
    if (signal.aborted) server.close();
    throw cause;
  }
  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new Error('a listening TCP server has an address with a port');
  }
  return {
    host,
    port: address.port,
    /** Whether the reservation still owns its listening socket. */
    get held() { return server.listening; },
    /** Frees the listening port before spawn, even if a socket is closing. */
    release() {
      if (server.listening) server.close();
    },
  };
}
