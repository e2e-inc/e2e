import { randomUUID } from 'node:crypto';
import { setImmediate as tick } from 'node:timers/promises';
import { cancelledError, withAbort, withTimeout } from '../internal/time.ts';
import { TestError } from '../internal/errors.ts';
import { realmSlot } from '../internal/realm-slot.ts';
import type { AgentTool, JsonValue, Secret } from '../types.ts';
import { didYouMean } from '../internal/suggest.ts';
import { recordPolicyEvent } from './phases.ts';
import { AgentError } from './error.ts';
import type { ExecutorCode } from './executor.ts';
import type { AgentContext, CodeSurface } from './invocation.ts';
import { lazily } from '../run/screen-lifecycle.ts';
import { CodeFence, type CodeAccess, type CodeBlock, type FenceHost } from './code-fence.ts';
import type { CodeScope } from './code-source.ts';
import type { ReplayMachine } from './replay-machine.ts';
import { authorizeSecretFill } from './secrets.ts';
import { codeParams } from './step-params.ts';
import { parseToolInput } from './tool.ts';
import { authorizeUploadPaths } from './upload-paths.ts';

type ExpectCall = (...args: never[]) => object;

type RunInAttempt = <T>(run: () => T) => T;

export interface StepExpect {
  readonly expect: ExpectCall & { readonly poll: ExpectCall; readonly soft: ExpectCall };
  run<T>(body: (inAttempt: RunInAttempt) => Promise<T>): Promise<T>;
}

export const stepExpect = realmSlot<StepExpect>('e2e.step-expect.v1');

export interface CodeTimeouts {
  readonly action: number;
  readonly assertion: number;
}

export interface CodeRun {
  readonly block: CodeBlock;
  readonly value: unknown;
  readonly thrown: { readonly cause: unknown } | undefined;
}

interface CodeRunnerOptions {
  readonly runtime: AgentContext;
  readonly host: Omit<FenceHost, 'unseal'>;
  readonly machine: ReplayMachine;
  readonly params: Readonly<Record<string, JsonValue>> | undefined;
  readonly secrets: ReadonlyMap<string, Secret>;
  readonly tools: Readonly<Record<string, AgentTool>>;
  readonly runTool: (name: string, tool: AgentTool, input: unknown) => Promise<unknown>;
}

const DRAIN_MS = 1_000;

export function showsOutcome({ outcome }: CodeBlock): boolean {
  return outcome.checks > 0 && outcome.looks > 0;
}

function counting(target: object, passed: () => void): object {
  return new Proxy({}, {
    get(_, key) {
      const member: unknown = Reflect.get(target, key, target);
      if (typeof member === 'object' && member !== null) return counting(member, passed);
      if (typeof member !== 'function') return member;
      return (...args: unknown[]): unknown => {
        const result: unknown = Reflect.apply(member, target, args);
        if (!(result instanceof Promise)) {
          passed();
          return result;
        }
        return result.then((value: unknown) => {
          passed();
          return value;
        });
      };
    },
  });
}

function countingExpect(expect: StepExpect['expect'], passed: () => void): unknown {
  const counted = (call: ExpectCall) => (...args: unknown[]): object => counting(Reflect.apply(call, undefined, args) as object, passed);
  return Object.assign(counted(expect), expect, { poll: counted(expect.poll), soft: counted(expect.soft) });
}

export class CodeRunner {
  private readonly fence: CodeFence;
  private readonly surface: () => CodeSurface;
  private readonly scope: () => CodeScope;
  private inAttempt: RunInAttempt = (run) => run();

  constructor(private readonly options: CodeRunnerOptions) {
    const { runtime, machine, host } = options;
    const policy = { recordPolicy: (name: string, decision: 'allowed' | 'denied', code?: string) => recordPolicyEvent(runtime.steps, name, decision, code) };
    const sealed = new Map<string, Secret>();
    const unseal: FenceHost['unseal'] = async (seal, node) => {
      const secret = sealed.get(seal);
      if (secret === undefined || node === undefined) throw new AgentError('POLICY_DENIED', 'a secret can only be filled into a field with locator.fill');
      return authorizeSecretFill(policy, runtime, options.secrets, secret, node);
    };
    this.fence = new CodeFence(runtime, { ...host, unseal }, machine);
    this.surface = lazily(() => runtime.openCode({
      session: this.fence.session,
      steps: this.fence.steps,
      reading: (read) => this.fence.read(read),
      budget: this.fence.budget,
      guard: (build) => this.fence.stepFactory(build),
      secrets: {
        resolve: (secret) => {
          const seal = `sealed:${randomUUID()}`;
          sealed.set(seal, secret);
          return Promise.resolve(seal);
        },
      },
      authorizeFiles: (paths) => authorizeUploadPaths(policy, paths, runtime.config.projectRoot).resolved,
    }));
    this.scope = lazily(() => {
      const expect = stepExpect.get(globalThis)?.expect;
      const { screen, app, context, services } = this.surface();
      return {
        screen,
        app,
        context,
        services: noticing(services, () => this.fence.servicesUsed()),
        expect: expect === undefined ? noExpect : countingExpect(expect, () => this.fence.checked()),
        params: codeParams(options.params, options.secrets),
        secrets: named(Object.fromEntries(options.secrets), (name) => new AgentError('POLICY_DENIED', `secret ${JSON.stringify(name)} was not declared in this step's params, which declare ${listed(options.secrets.keys())}`)),
        tools: named(this.callableTools(), (name) => new TestError('INVALID_ARGUMENT', `no tool is named ${JSON.stringify(name)}; tools has ${listed(Object.keys(options.tools))}${didYouMean(name, Object.keys(options.tools))}`)),
      };
    });
  }

  get members(): ExecutorCode['members'] {
    const { screen, app, context, services } = this.surface();
    const names = (of: object): string[] => Object.keys(Object.getOwnPropertyDescriptors(of));
    return { screen: names(screen), app: names(app), context: names(context), services: names(services), tools: Object.keys(this.options.tools) };
  }

  async tool<T>(name: string, body: () => Promise<T>, capMs: number): Promise<CodeRun> {
    return this.within('act', undefined, capMs, () => this.fence.tool(name, true, body, `ran ${name}`));
  }

  async run(code: (scope: CodeScope, block: CodeBlock) => Promise<unknown>, access: CodeAccess, timeouts: CodeTimeouts, capMs: number): Promise<CodeRun> {
    const apart = stepExpect.get(globalThis);
    return this.within(access, timeouts, capMs, (block) => {
      if (apart === undefined) return code(this.scope(), block);
      return apart.run((inAttempt) => {
        this.inAttempt = inAttempt;
        return code(this.scope(), block);
      });
    });
  }

  private async within(access: CodeAccess, timeouts: CodeTimeouts | undefined, capMs: number, code: (block: CodeBlock) => Promise<unknown>): Promise<CodeRun> {
    const { block, abort } = this.fence.open(access, capMs);
    const late = new TestError('ACTION_FAILED', `the code did not finish within ${String(capMs)} ms`);
    const timer = setTimeout(() => abort.abort(late), capMs);
    const restore = timeouts === undefined ? undefined : this.surface().engine.setDefaultTimeouts(timeouts);
    let value: unknown;
    let thrown: CodeRun['thrown'];
    try {
      value = await withAbort(() => this.fence.within(block, () => code(block)), block.signal, cancelledError);
      await tick();
      const unawaited = await withAbort(() => this.fence.drain(block), block.signal, cancelledError);
      if (unawaited > 0) throw new TestError('INVALID_ARGUMENT', `${String(unawaited)} call(s) were not awaited when the code ended; await every call so they run in order`);
    } catch (cause) {
      thrown = { cause };
      abort.abort(cause);
      await withTimeout(this.fence.drain(block), DRAIN_MS, () => late).catch(() => undefined);
    } finally {
      clearTimeout(timer);
      restore?.();
      this.fence.close(block);
    }
    return { block, value, thrown };
  }

  private callableTools(): Record<string, (input?: unknown) => Promise<unknown>> {
    return Object.fromEntries(Object.entries(this.options.tools).map(([name, tool]) => [
      name,
      async (input?: unknown): Promise<unknown> => {
        const parsed = await parseToolInput(name, tool, input ?? {});
        return this.fence.tool(name, tool.annotations.mutates, () => this.inAttempt(() => this.options.runTool(name, tool, parsed)));
      },
    ]));
  }
}

function noticing(members: object, used: () => void): object {
  return new Proxy(members, {
    get(target, key) {
      used();
      return Reflect.get(target, key, target) as unknown;
    },
  });
}

function noExpect(): never {
  throw new TestError('UNSUPPORTED_CAPABILITY', 'expect needs the e2e package; without it, use await locator.waitFor() or throw an Error');
}

function listed(names: Iterable<string>): string {
  const quoted = [...names].map((name) => JSON.stringify(name));
  return quoted.length === 0 ? 'none' : quoted.join(', ');
}

function named<T extends object>(members: T, missing: (name: string) => Error): T {
  return new Proxy(Object.freeze({ ...members }), {
    get(target, key) {
      if (typeof key !== 'string' || Object.hasOwn(target, key)) return Reflect.get(target, key) as unknown;
      if (key === 'then' || key === 'toJSON') return undefined;
      throw missing(key);
    },
  });
}
