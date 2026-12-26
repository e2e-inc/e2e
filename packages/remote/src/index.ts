import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineEngine, type Engine, type EngineDoctorCheck, type EngineExtension } from '@e2e-dev/core/engine';
import { Client, Link, Transport } from './client.ts';
import { packOptions } from './options.ts';
import { check, hello, type Ticket } from './wire.ts';

export { serveEngine, type ServeEngineOptions, type EngineHost } from './host.ts';

/**
 * Tells this process's run from another's on a host. Core's run id alone
 * cannot: every interactive session has the same one.
 */
const instance = randomUUID();

export interface RemoteOptions<O, E extends Engine> {
  endpoint: string;
  token: string;
  /** The engine's factory, uncalled: `web`, `mobile`. The host is given the same one. */
  engine: (options: O) => E;
  /** What the factory is called with, here and on the host. */
  options?: O;
  /**
   * Sends the build at the target's `app.appPath` to the host, which must
   * set `allowUploads`. Off by default: `app.appPath` then names an app that
   * is already on the host, relative to the host's project.
   */
  uploadApp?: boolean;
}

export type RemoteEngine<E extends Engine> =
  E extends Engine<unknown, infer P, infer X extends EngineExtension, infer O> ? Engine<unknown, P, X, O> : never;

/**
 * The engine `factory(options)` creates, with its live operations routed to a
 * host, which creates its own from the same options. This one supplies what
 * is read where the config loads: identity, validation, and types.
 */
export function remote<const O, E extends Engine>({ engine: factory, options, endpoint, token, uploadApp = false }: RemoteOptions<O, E>): RemoteEngine<E> {
  const engine = factory(options as O);
  const sent = options === undefined ? undefined : packOptions(options);
  const http = new Transport(endpoint, token);
  const link = new Link();
  const workers = new Set<Client>();
  const result = defineEngine<Ticket>({
    name: engine.name,
    version: engine.version,
    platform: engine.platform,
    ...(engine.validate && { validate: engine.validate.bind(engine) }),
    ...(engine.replayProfile && { replayProfile: engine.replayProfile.bind(engine) }),
    async doctor({ signal, app: declared, headed, onEvent, projectRoot }) {
      // The host cannot check a build that is still here: it is sent when the run starts.
      const { appPath, ...rest } = declared.declared;
      const local = uploadApp && typeof appPath === 'string';
      const app = local ? { ...declared, declared: rest } : declared;
      const build: EngineDoctorCheck[] = [];
      if (local) {
        const found = existsSync(resolve(projectRoot, appPath));
        const message = `app.appPath ${appPath} is not on this machine, and uploadApp sends it to the host`;
        build.push(found ? { id: 'remote-app', status: 'pass' } : { id: 'remote-app', status: 'fail', message });
      }
      try {
        const id = randomUUID();
        const reply = await http.ask<{
          host: ReturnType<typeof hello>;
          checks: EngineDoctorCheck[];
          notices: string[];
        }>('/doctor', { ...hello(engine), app, headed, options: sent }, { id, route: id }, { signal });
        check(engine, reply.host, true);
        for (const message of reply.notices) onEvent({ type: 'notice', message });
        return [{ id: 'remote', status: 'pass' }, ...build, ...reply.checks];
      } catch (error) {
        return [{ id: 'remote', status: 'fail', message: (error as Error).message }];
      }
    },
    async provision(input) {
      const client = new Client(http, engine, uploadApp, link);
      // Dedicated launches get a new core runId even inside an existing worker.
      const parent = input.overrides !== undefined ? workers.values().next().value?.lease : undefined;
      await client.open(input.signal, { runId: input.runId + '.' + instance, parent: parent?.id, route: parent?.route, options: sent });
      try {
        const resources = await client.provision(input);
        return {
          ...resources,
          async dispose(cleanup) {
            await client.release(cleanup);
          },
        };
      } catch (error) {
        client.stop();
        throw error;
      }
    },
    async start(input) {
      const client = new Client(http, engine, uploadApp, link);
      const ticket = input.resource;
      await client.open(input.signal, { owner: ticket?.owner, route: ticket?.route, options: sent });
      if (ticket) {
        workers.add(client);
        client.closed.addEventListener('abort', () => workers.delete(client), { once: true });
      }
      try {
        return await client.start(input, ticket?.index);
      } catch (error) {
        client.stop();
        throw error;
      }
    },
  });
  return result as RemoteEngine<E>;
}
