import { onBun } from '../internal/runtime.ts';
import type { SessionGateway } from '../session-tools/surface.ts';
import { loadDiscoveryEngine, loadEngineConfig, loadProjectConfig, locateProjectConfig } from './config.ts';
import { userEnginesDir } from './default-engine.ts';
import { SessionHost, type SessionHostOptions } from './host.ts';
import type { SessionOutput } from './output.ts';
import { connectHeldTest } from './step-attachment.ts';

export { guardSessionProcess, readProjectTelemetry } from './process-guard.ts';

export interface ProjectSessionHostOptions {
  readonly cwd: string;
  readonly version: string;
  readonly gateway: SessionGateway;
  readonly configPath?: string | undefined;
  readonly defaultTarget?: string | undefined;
  readonly headed: boolean;
  readonly maxSessions?: number | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly idleMs?: number | undefined;
  readonly ttlMs?: number | undefined;
  readonly output?: Pick<SessionOutput, 'trackWork'> | undefined;
  readonly log: SessionHostOptions['log'];
  readonly onSessionEnd?: SessionHostOptions['onSessionEnd'];
  readonly onEmpty?: SessionHostOptions['onEmpty'];
}

export function createProjectSessionHost(options: ProjectSessionHostOptions): SessionHost {
  const { cwd, version, gateway, env, output, log } = options;
  return new SessionHost({
    gateway,
    connectAttachment: (id, sessionId, signal, attachCwd) =>
      connectHeldTest(attachCwd ?? cwd, version, gateway, id, sessionId, signal, (text) => log('info', text)),
    locateConfig: (configPath) => locateProjectConfig({ cwd, configPath: configPath ?? options.configPath, gateway }),
    loadConfig: (configPath, graph) => loadProjectConfig(configPath, env, graph),
    loadEngineConfig: (session) =>
      loadEngineConfig({ cwd, configPath: options.configPath, env, enginesDir: userEnginesDir(), gateway }, session),
    loadEngine: (ref) => loadDiscoveryEngine({ cwd, configPath: options.configPath, enginesDir: userEnginesDir(), gateway }, ref),
    trackWork: output === undefined ? undefined : (work) => output.trackWork(work),
    env,
    headed: options.headed,
    maxSessions: onBun ? 1 : options.maxSessions,
    defaultTarget: options.defaultTarget,
    idleMs: options.idleMs,
    ttlMs: options.ttlMs,
    log,
    onSessionEnd: options.onSessionEnd,
    onEmpty: options.onEmpty,
  });
}
