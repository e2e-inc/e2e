import { createServer, type Server } from 'node:net';

const FIRST_PORT = 20_000;
const FIRST_EPHEMERAL_PORT = 32_768;
const BLOCK_SIZE = 200;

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

async function reserveBlock(): Promise<number> {
  for (let start = FIRST_PORT; start + BLOCK_SIZE <= FIRST_EPHEMERAL_PORT; start += BLOCK_SIZE) {
    const reservation = await listenIfFree(start);

    if (reservation !== null) {
      reservation.unref();

      return start;
    }
  }

  throw new Error('every block of test ports is reserved by another process');
}

const blockStart = await reserveBlock();

let nextPort = blockStart + 1;

export async function freePort(): Promise<number> {
  while (nextPort < blockStart + BLOCK_SIZE) {
    const port = nextPort;

    nextPort += 1;

    const server = await listenIfFree(port);

    if (server !== null) {
      await new Promise((resolve) => server.close(resolve));

      return port;
    }
  }

  throw new Error(`no free port left from ${blockStart} to ${blockStart + BLOCK_SIZE - 1}`);
}
