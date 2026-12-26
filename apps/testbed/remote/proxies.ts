import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';

/** A TCP relay in front of the host that can drop the network between runner and host. */
export interface Relay {
  /** Reset every open connection and every new one for `ms`. Resolves to how many were open. */
  cut(ms: number): number;
  close(): void;
}

/** Relay `port` to `target` on loopback, byte for byte. */
export async function relay(port: number, target: number): Promise<Relay> {
  const sockets = new Set<net.Socket>();
  let down = false;
  const server = net.createServer({ noDelay: true }, (client) => {
    if (down) {
      client.resetAndDestroy();
      return;
    }
    const upstream = net.connect({ port: target, host: '127.0.0.1', noDelay: true });
    for (const [from, to] of [
      [client, upstream],
      [upstream, client],
    ] as const) {
      sockets.add(from);
      from.on('error', () => {});
      from.pipe(to);
      from.on('close', () => {
        sockets.delete(from);
        to.destroy();
      });
    }
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return {
    cut(ms) {
      const open = sockets.size;
      down = true;
      for (const socket of sockets) socket.resetAndDestroy();
      setTimeout(() => {
        down = false;
      }, ms).unref();
      return open;
    },
    close() {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

/** An HTTP proxy in front of the host that adds latency and counts what crosses it. */
export interface SlowProxy {
  /** Requests the runner has sent so far. */
  requests(): number;
  close(): void;
}

/** Proxy `port` to `target` on loopback, holding every request and response chunk for half of `roundTripMs`. */
export async function slowProxy(port: number, target: number, roundTripMs: number): Promise<SlowProxy> {
  const half = roundTripMs / 2;
  let count = 0;
  // Timers of one duration fire in the order they were set, so delayed chunks keep their order.
  const later = (send: () => void) => setTimeout(send, half);
  const server = http.createServer((req, res) => {
    count += 1;
    const upstream = http.request(
      { host: '127.0.0.1', port: target, path: req.url, method: req.method, headers: req.headers },
      (answer) => {
        later(() => {
          res.writeHead(answer.statusCode ?? 502, answer.headers);
          res.flushHeaders();
        });
        answer.on('data', (chunk: Buffer) => later(() => res.write(chunk)));
        answer.on('end', () => later(() => res.end()));
        answer.on('error', () => res.destroy());
      },
    );
    upstream.setNoDelay(true);
    upstream.on('error', () => res.destroy());
    res.on('close', () => upstream.destroy());
    req.on('data', (chunk: Buffer) => later(() => upstream.write(chunk)));
    req.on('end', () => later(() => upstream.end()));
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return {
    requests: () => count,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
