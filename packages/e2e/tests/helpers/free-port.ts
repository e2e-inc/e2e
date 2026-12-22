import { connect, createServer, type Server } from 'node:net';

const FIRST_PORT = 20_000;
const FIRST_EPHEMERAL_PORT = 32_768;
const BLOCK_SIZE = 200;

async function accepts(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, host);

    socket.once('error', () => resolve(false));

    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
  });
}

async function listenIfFree(port: number): Promise<Server | null> {
  const server = createServer();

  return new Promise((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE' || error.code === 'EACCES') {
        resolve(null);
      } else {
        reject(error);
      }
    });

    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

async function* freePorts(): AsyncGenerator<number, void> {
  for (let start = FIRST_PORT; start + BLOCK_SIZE <= FIRST_EPHEMERAL_PORT; start += BLOCK_SIZE) {
    const reservation = await listenIfFree(start);

    if (reservation === null) {
      continue;
    }

    reservation.unref();

    for (let port = start + 1; port < start + BLOCK_SIZE; port += 1) {
      if (await accepts(port, '127.0.0.1') || await accepts(port, '::1')) {
        continue;
      }

      const server = await listenIfFree(port);

      if (server !== null) {
        await new Promise((resolve) => server.close(resolve));

        yield port;
      }
    }
  }
}

const ports = freePorts();

export async function freePort(): Promise<number> {
  const next = await ports.next();

  if (next.done) {
    throw new Error(`no free test port left below ${FIRST_EPHEMERAL_PORT}`);
  }

  return next.value;
}
