import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineEngine, type Engine, type EngineDoctorCheck, type EngineExtension, type EngineService } from '@e2e-dev/core/engine';
import { Client, Link, Transport, Unavailable } from './client.ts';
import { appPathOf, packOptions } from './options.ts';
import { check, hello, type Ticket } from './wire.ts';

export { serveEngine, type ServeEngineOptions, type EngineHost } from './host.ts';

const runVariable = 'E2E_REMOTE_RUN';
const runShape = /^[\w-]{8,128}$/;

function sharedRun(adopted?: string): string {
  if (adopted !== undefined && runShape.test(adopted)) process.env[runVariable] = adopted;
  const current = process.env[runVariable];
  if (current !== undefined && runShape.test(current)) return current;
  const made = randomUUID();
  process.env[runVariable] = made;
  return made;
}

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
  E extends Engine<unknown, infer P, infer X extends EngineExtension, infer O>
    ? Engine<unknown, P, X, O> & Pick<E, Extract<keyof E, keyof EngineService<string>>>
    : never;

/**
 * The engine `factory(options)` creates, with its live operations routed to a
 * host, which creates its own from the same options. This one supplies what
 * is read where the config loads: identity, validation, and types.
 */
export function remote<const O, E extends Engine>({ engine: factory, options, endpoint, token, uploadApp = false }: RemoteOptions<O, E>): RemoteEngine<E> {
  const engine = factory(options as O);
  const sent = options === undefined ? undefined : packOptions(options);
  const build = uploadApp ? appPathOf(options) : undefined;
  const http = new Transport(endpoint, token);
  const link = new Link();
  const result = defineEngine<Ticket>({
    name: engine.name,
    version: engine.version,
    platform: engine.platform,
    appIdentity: engine.appIdentity.bind(engine),
    ...(engine.service !== undefined && { service: engine.service }),
    ...(engine.redactions && { redactions: engine.redactions.bind(engine) }),
    ...(engine.validateOverrides && { validateOverrides: engine.validateOverrides.bind(engine) }),
    ...(engine.replayProfile && { replayProfile: engine.replayProfile.bind(engine) }),
    async doctor({ signal, headed, onEvent, projectRoot }) {
      const here: EngineDoctorCheck[] = [];
      if (build !== undefined) {
        const found = existsSync(resolve(projectRoot, build));
        const message = `app.appPath ${build} is not on this machine, and uploadApp sends it to the host`;
        here.push(found ? { id: 'remote-app', status: 'pass' } : { id: 'remote-app', status: 'fail', message });
      }
      try {
        const id = randomUUID();
        const reply = await http.ask<{
          host: ReturnType<typeof hello>;
          checks: EngineDoctorCheck[];
          notices: string[];
        }>('/doctor', { ...hello(engine), id, headed, options: sent, sendsBuild: build !== undefined }, { id, route: id }, { signal, again: (cause, failures) => cause instanceof Unavailable && failures < 5 });
        check(engine, reply.host, true);
        for (const message of reply.notices) onEvent({ type: 'notice', message });
        return [{ id: 'remote', status: 'pass' }, ...here, ...reply.checks];
      } catch (error) {
        return [{ id: 'remote', status: 'fail', message: (error as Error).message }];
      }
    },
    async provision(input) {
      const client = new Client(http, engine, build, link);
      const run = sharedRun();
      await client.open(input.signal, { runId: run, options: sent });
      try {
        const resources = await client.provision(input);
        return {
          ...resources,
          resources: resources.resources.map((ticket) => ({ ...ticket, run })),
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
      const client = new Client(http, engine, build, link);
      const ticket = input.resource;
      await client.open(input.signal, { runId: sharedRun(ticket?.run), owner: ticket?.owner, route: ticket?.route, options: sent });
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
