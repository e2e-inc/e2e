import path from 'node:path';
import type { ToolSet } from 'ai';
import { z } from 'zod';
import type { ExecutorNode, ExecutorObservation, ExecutorObserveOptions, PointHit, ActionContext } from '@e2e-dev/core/lib/agent/executor';
import { isFailedResult } from '@e2e-dev/core/lib/agent/loop-guards';
import { typedThroughKeyboard } from '@e2e-dev/core/lib/agent/primitives';
import { CLI_SKILL_GUIDE, type SessionGateway } from './surface.ts';
import { SAMPLE_PREFIX } from '@e2e-dev/core/lib/agent/sample-files';
import type { ScreenOutput } from '@e2e-dev/core/lib/agent/screen-update';
import type { LocatorExpression, SemanticNode, ViewportPoint } from '@e2e-dev/core/lib/engine/surface';
import { codedMessage, InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { findFrameLocator, findLocator, liveProber, seenTarget, type FoundLocator, type SeenTarget } from '@e2e-dev/core/lib/agent/locator-code';
import type { RedactedNode } from '@e2e-dev/core/lib/agent/observation';
import { findAgain, type SeenScreen } from '@e2e-dev/core/lib/agent/find-again';
import { BUILT_IN_NAMES } from '../collect/built-ins.ts';
import { oxcParser, oxcTransform } from '../config/typescript.ts';

const MAX_EARLIER_SCREENS = 7;

export interface TestLineOptions {
  readonly resolve: (expression: LocatorExpression) => Promise<readonly SemanticNode[]>;
  readonly isPrimary?: () => Promise<boolean | undefined>;
  readonly redact: (text: string) => string;
  readonly pointOf?: ((x: number, y: number) => ViewportPoint | undefined) | undefined;
  readonly appBase?: { readonly href: string; readonly origin: string } | undefined;
  readonly fills?: TestLineFills | undefined;
  readonly testRan?: string | undefined;
  readonly attached?: boolean | undefined;
  readonly hasAgent?: boolean | undefined;
  readonly gateway?: SessionGateway | undefined;
}

export interface TestLineFills {
  readonly credentials: readonly { readonly name: string; readonly username: string; readonly password: string }[];
  readonly secrets: readonly string[];
}

type LinePlan = { readonly line: string } | { readonly reason: string };

type ReplayInput = 'a credential username' | 'a secret' | 'an upload';

type Plan = LinePlan | undefined;

const LINE_TOOLS: ReadonlySet<string> = new Set([
  'tap', 'double_tap', 'long_press', 'right_click', 'hover', 'type', 'type_secret', 'press', 'select', 'check',
  'drag', 'upload', 'scroll', 'scroll_to', 'navigate', 'back', 'resize_viewport', 'switch_tab', 'close_tab', 'dismiss_keyboard',
  'tap_at', 'hover_at', 'drag_at', 'swipe_at', 'type_at', 'press_at', 'select_at',
]);

const TYPING_TOOLS: ReadonlySet<string> = new Set(['type', 'type_at']);

const NODE_METHODS: Readonly<Record<string, string>> = {
  tap: 'tap',
  double_tap: 'doubleTap',
  long_press: 'longPress',
  right_click: 'secondaryTap',
  hover: 'hover',
};

type Entry = { readonly tool: string } & LinePlan;

export class SessionTestLines {
  private screen: SeenScreen | undefined;
  private readonly earlier: SeenScreen[] = [];
  private readonly entries: Entry[] = [];
  private tab: number | undefined;
  private context: ActionContext | undefined;

  constructor(private readonly options: TestLineOptions) {}

  watch<C extends ActionContext>(context: C): C {
    this.context = context;
    const observe = async (options: ExecutorObserveOptions = {}): Promise<ExecutorObservation> => {
      const observation = await context.observe({ ...options, tree: true });
      this.keep(observation);
      if (options.tree === true) return observation;
      const { tree: _tree, ...rest } = observation;
      return rest;
    };
    return new Proxy(context, {
      get: (target, key) => (key === 'observe' ? observe : Reflect.get(target, key, target)),
    });
  }

  opened(url?: string): void {
    const line = url === undefined ? 'await app.open();' : navigationLine(url, this.options.appBase);
    this.entries.push({ tool: 'open_session', line });
  }

  ran(lines: readonly (string | { readonly reason: string })[]): void {
    for (const line of lines) this.entries.push(typeof line === 'string' ? { tool: 'run_code', line } : { tool: 'run_code', ...line });
  }

  wrap(tools: ToolSet): ToolSet {
    return Object.fromEntries(
      Object.entries(tools).map(([name, tool]) => [name, LINE_TOOLS.has(name) && tool.execute !== undefined ? this.wrapped(name, tool) : tool]),
    );
  }

  private get guide(): string {
    return this.options.gateway === 'cli' ? CLI_SKILL_GUIDE : 'e2e://guide';
  }

  private guidance(): string {
    if (this.options.testRan !== undefined) return "Use these lines to continue the existing test where it stopped. Keep the test's outcome checks together at the end.";
    if (this.options.attached === true) return "Use these lines at the pause point of the held test. Keep the test's outcome checks together at the end.";
    return 'Split the draft into tests, one behavior each. Arrange the starting state, act, then check the outcome at the end. A check of a screen the flow later leaves belongs to its own test. Name a locator a test repeats.';
  }

  tool(): ToolSet[string] {
    return {
      description:
        "The test lines this session's actions printed so far, in order, as a draft test body. They are the screen.* and app.* calls that repeat each action, with a comment where an action has none, and the lines run_code passed, with a comment where it read a stream in chunks. " +
        this.guidance() +
        ` See ${this.guide}.`,
      inputSchema: z.object({}).strict(),
      execute: async () => this.draft(),
    };
  }

  draft(): string {
    if (this.entries.length === 0) {
      return 'No test lines yet. Each action (tap, type, select, check, and the rest) prints the line that repeats it in a test, run_code adds the lines that pass, and this tool returns them in order.';
    }
    const body = this.entries.map((entry) => ('line' in entry ? entry.line : `// ${entry.tool}: no test line: ${entry.reason}`));
    const imports = ['credentials', 'secrets'].filter((name) => body.some((line) => line.includes(`${name}.`)));
    const frameImport = this.entries.some((entry) => 'line' in entry && entry.line.includes('.frameLocator('))
      ? ' For screen.frameLocator(), import test from your web engine package.'
      : '';
    const count = `in order (${String(this.entries.filter((entry) => 'line' in entry).length)} lines)`;
    const { lead, place } = this.placement(count, body);
    return [
      lead,
      '',
      ...body,
      '',
      `${place}${frameImport}${imports.length === 0 ? '' : ` Import ${imports.join(' and ')} from 'e2e'.`}`,
    ].join('\n');
  }

  private placement(count: string, body: readonly string[]): { lead: string; place: string } {
    const { testRan, attached, hasAgent } = this.options;
    if (testRan !== undefined) {
      return {
        lead: `Test lines from this session's actions after test ${testRan} stopped, ${count}:`,
        place: `Put them in that test where it stopped, in place of the line that failed or after its last step. Keep the test's checks together at its end, with one that checks its outcome. See ${this.guide}.`,
      };
    }
    if (attached === true) {
      return {
        lead: `Test lines from this session's actions while the test was held, ${count}:`,
        place: `Put them in the held test at the pause point. Keep the test's checks together at its end, with one that checks its outcome. See ${this.guide}.`,
      };
    }
    const agentGuidance =
      hasAgent === true
        ? ' Prefer agent.act for user flows, with agent among the test fixtures (keep screen lines for low-level mechanics under test or a sign-in setup). Give the agent the steps for one test goal, and split into calls when a later step needs a known screen state, risks maxSteps or maxModelCalls budgets, or needs a middle step boundary. Wait for the intermediate screen state before continuing.'
        : '';
    return {
      lead: `Draft test body from this session's actions, ${count}:`,
      place: `Split these lines into tests, one behavior each: its arrange lines, the act under test, then its checks together at the end. Each test body is async ({ ${fixturesIn(body).join(', ')} }) => { ... }. Every test needs a check of its outcome; add one where none is here. A check of a screen the flow later leaves belongs to its own test. Name a locator a test uses twice.${agentGuidance} See ${this.guide}.`,
    };
  }

  private keep(observation: ExecutorObservation): void {
    this.tab = observation.tabs?.active;
    if (observation.tree === undefined) {
      this.screen = undefined;
      this.earlier.length = 0;
      return;
    }
    if (this.screen !== undefined) this.earlier.push(this.screen);
    if (this.earlier.length > MAX_EARLIER_SCREENS) this.earlier.shift();
    this.screen = indexScreen(observation.tree);
  }

  private listed(id: string): SeenTarget | undefined {
    const { screen } = this;
    if (screen === undefined) return undefined;
    const key = id.replace(/^#/, '');
    return seenTarget(key, screen) ?? this.refound(key, screen);
  }

  private refound(id: string, screen: SeenScreen): SeenTarget | undefined {
    for (const observation of this.earlier.toReversed()) {
      const node = observation.nodes.get(id);
      if (node === undefined) continue;
      const found = findAgain([{ node, observation }], screen);
      return found && seenTarget(found.ref.id, screen);
    }
    return undefined;
  }

  private wrapped(name: string, tool: ToolSet[string]): ToolSet[string] {
    const execute = tool.execute!;
    return {
      ...tool,
      execute: async (input: unknown, options: Parameters<typeof execute>[1]) => {
        const planned = await this.plan(name, isRecord(input) ? input : {}).catch(
          (cause: unknown): Plan => ({ reason: `trying its locator failed: ${codedMessage(cause)}` }),
        );
        const plan = await this.forActiveScreen(planned);
        if (options.abortSignal?.aborted === true) throw new InfrastructureError('CANCELLED', 'the tool call was cancelled');
        const output = (await execute(input, options)) as ScreenOutput;
        return this.annotate(name, output, plan);
      },
    } as ToolSet[string];
  }

  private async forActiveScreen(planned: Plan): Promise<Plan> {
    if (planned === undefined || 'reason' in planned) return planned;
    const tab = this.tab;
    try {
      const primary = await this.options.isPrimary?.();
      if (primary ?? (tab ?? 1) === 1) return planned;
    } catch {
      return { reason: 'could not confirm which screen was active; check context.screens()' };
    }
    if (tab === undefined) return { reason: "it ran on another screen, not the test's pinned screen. Find the screen with context.screens()" };
    if (tab === 1) return { reason: "it ran on tab 1, which may not be the test's pinned screen. Find the tab with context.screens()" };
    return { reason: `it ran on tab ${String(tab)}, and a test's screen and app stay on the first tab; take that tab from context.screens() and call it on that screen` };
  }

  private annotate(name: string, output: ScreenOutput, plan: Plan): ScreenOutput {
    const text = typeof output === 'string' ? output : output.text;
    if (plan === undefined || isFailedResult(name, text)) return output;
    const entry: Entry =
      TYPING_TOOLS.has(name) && typedThroughKeyboard(text)
        ? { tool: name, reason: 'the node is not an input and took the value through the keyboard, which no locator line repeats' }
        : { tool: name, ...plan };
    this.entries.push(entry);
    const note = 'line' in entry ? `Test line: ${entry.line}` : `No test line: ${entry.reason}.`;
    const cut = text.indexOf('\n');
    const annotated = cut === -1 ? `${text}\n${note}` : `${text.slice(0, cut)}\n${note}${text.slice(cut)}`;
    return typeof output === 'string' ? annotated : { ...output, text: annotated };
  }

  private async plan(name: string, input: Readonly<Record<string, unknown>>): Promise<Plan> {
    const target = stringField(input, 'target');
    const method = NODE_METHODS[name];
    if (method !== undefined) {
      const modifiers = Array.isArray(input['modifiers']) && input['modifiers'].length > 0 ? `{ modifiers: ${JSON.stringify(input['modifiers'])} }` : '';
      return this.onTarget(target, (locator) => `${locator}.${method}(${modifiers})`);
    }
    switch (name) {
      case 'type': {
        if (target === undefined) return { reason: 'the value went to the focused field; type into a listed node by id for a line' };
        return this.typed(target, input);
      }
      case 'type_secret': {
        const secret = this.secretExpression(stringField(input, 'name') ?? '');
        if (secret === undefined) return { reason: 'the secret is neither a credential password nor a config secret' };
        return this.onTarget(target, (locator) => `${locator}.fill(${secret})`, 'a secret');
      }
      case 'press': {
        if (target === undefined) return { reason: 'the key went to whatever had focus; press it on a listed node by id for a line' };
        if (typeof input['times'] === 'number' && input['times'] > 1) return { reason: 'a key pressed several times in one call has no one-line equivalent; press it once per call for lines' };
        return this.onTarget(target, (locator) => `${locator}.press(${JSON.stringify(stringField(input, 'key') ?? '')})`);
      }
      case 'select':
        return this.onTarget(target, (locator) => `${locator}.selectOption(${JSON.stringify(stringField(input, 'value') ?? '')})`);
      case 'check':
        return this.onTarget(target, (locator) => `${locator}.${input['checked'] === false ? 'uncheck' : 'check'}()`);
      case 'upload': {
        const files = Array.isArray(input['files']) ? input['files'].filter((file): file is string => typeof file === 'string') : [];
        if (files.some((file) => file.startsWith(SAMPLE_PREFIX))) return { reason: 'a sample file exists only for the agent; save a file in the project and upload its path for a line' };
        return this.onTarget(target, (locator) => `${locator}.setInputFiles(${JSON.stringify(files.length === 1 ? files[0] : files)})`, 'an upload');
      }
      case 'drag':
        return this.drag(target, stringField(input, 'to'));
      case 'scroll_to':
        if (target !== undefined && stringField(input, 'text') === undefined) return this.onTarget(target, (locator) => `${locator}.scrollIntoView()`);
        return { reason: 'scrolling to a text has none; a test action brings its node into view, and a row deep in a windowed list takes screen.scrollUntilVisible(locator)' };
      case 'scroll':
        return { reason: 'a test action brings its node into view itself, and a row deep in a windowed list takes screen.scrollUntilVisible(locator)' };
      case 'dismiss_keyboard':
        return { reason: 'a test hides the keyboard only when it covers the next control' };
      case 'navigate':
        return { line: navigationLine(stringField(input, 'url') ?? '', this.options.appBase) };
      case 'back':
        if (!this.context?.target.verbs.has('back')) return { reason: 'this engine does not support screen.back() in a test' };
        return { line: 'await screen.back();' };
      case 'resize_viewport':
        return { reason: `set ${String(input['width'])}x${String(input['height'])} with the context's viewport method` };
      case 'switch_tab':
        return { reason: `a test's screen stays on the first tab; take tab ${String(input['tab'])} from context.screens() and act on that screen` };
      case 'close_tab':
        return { reason: `take tab ${String(input['tab'])} from context.screens() and close() it` };
      case 'tap_at':
      case 'hover_at':
        return this.pointVerb(name, input);
      case 'drag_at':
        return this.pointDrag(input);
      case 'swipe_at':
        return this.pointSwipe(input);
      case 'type_at':
      case 'press_at':
      case 'select_at':
        return this.pointControl(name, input);
      default:
        return { reason: `${name} has no test line` };
    }
  }

  private async pointVerb(name: 'tap_at' | 'hover_at', input: Readonly<Record<string, unknown>>): Promise<Plan> {
    const hit = await this.hitAt(input, 'x', 'y');
    if (hit === undefined || 'reason' in hit) return hit;
    const tap = name === 'tap_at';
    if (this.context?.target.verbs.has(tap ? 'tapAt' : 'hoverAt') === true) {
      if (!tap) return { reason: 'a hover at a bare point has no screen call; hover a listed node by id for a line' };
      return { line: `await screen.tapAt(${pointCode(hit.point)}); // a bare point holds only while the layout does; tap a listed node by id for a locator line` };
    }
    if (hit.control === undefined) return { reason: 'no listed control is at the point' };
    return this.onTarget(hit.control.id, (locator) => `${locator}.${tap ? 'tap' : 'hover'}()`);
  }

  private async pointDrag(input: Readonly<Record<string, unknown>>): Promise<Plan> {
    const from = await this.hitAt(input, 'x', 'y');
    if (from === undefined || 'reason' in from) return from;
    const to = await this.hitAt(input, 'to_x', 'to_y');
    if (to === undefined || 'reason' in to) return to;
    if (this.context?.target.verbs.has('dragAt') === true) return { reason: 'a drag between bare points has no screen call; drag a listed node onto another by id for a line' };
    if (from.control === undefined || to.control === undefined || from.control.id === to.control.id) return { reason: 'the points are not on two different listed controls' };
    return this.drag(from.control.id, to.control.id);
  }

  private async pointSwipe(input: Readonly<Record<string, unknown>>): Promise<Plan> {
    const from = await this.hitAt(input, 'x', 'y');
    if (from === undefined || 'reason' in from) return from;
    const to = await this.hitAt(input, 'to_x', 'to_y');
    if (to === undefined || 'reason' in to) return to;
    return { line: `await screen.swipe({ from: ${pointCode(from.point)}, to: ${pointCode(to.point)} }); // bare points hold only while the layout does` };
  }

  private async pointControl(name: 'type_at' | 'press_at' | 'select_at', input: Readonly<Record<string, unknown>>): Promise<Plan> {
    const hit = await this.hitAt(input, 'x', 'y');
    if (hit === undefined || 'reason' in hit) return hit;
    if (hit.control === undefined) {
      return { reason: name === 'select_at' ? 'no listed control is at the point' : 'no listed control is at the point: it was tapped to focus what is there and the keys went through the keyboard, which no locator line repeats' };
    }
    if (name === 'type_at') return this.typed(hit.control.id, input);
    const value = stringField(input, 'value') ?? '';
    if (name === 'select_at') return this.onTarget(hit.control.id, (locator) => `${locator}.selectOption(${JSON.stringify(value)})`);
    return this.onTarget(hit.control.id, (locator) => `${locator}.press(${JSON.stringify(stringField(input, 'key') ?? '')})`);
  }

  private async hitAt(input: Readonly<Record<string, unknown>>, xKey: string, yKey: string): Promise<PointHit | { readonly reason: string } | undefined> {
    const x = input[xKey];
    const y = input[yKey];
    if (typeof x !== 'number' || typeof y !== 'number') return { reason: 'the point is not two numbers' };
    if (this.options.pointOf === undefined || this.context === undefined) return { reason: 'this session does not place points' };
    const point = this.options.pointOf(x, y);
    if (point === undefined) return undefined;
    return await this.context.actions.hitTest(point);
  }

  private async onTarget(id: string | undefined, act: (locator: string) => string, input?: ReplayInput): Promise<LinePlan> {
    const found = await this.locator(id, input);
    if ('reason' in found) return found;
    return { line: `await ${act(found.code)};${found.comment === undefined ? '' : ` // ${found.comment}`}` };
  }

  private async drag(source: string | undefined, destination: string | undefined): Promise<LinePlan> {
    const from = await this.locator(source);
    if ('reason' in from) return from;
    const to = await this.locator(destination);
    if ('reason' in to) return { reason: `the drop target: ${to.reason}` };
    const comments = [from.comment, to.comment].filter((comment) => comment !== undefined);
    return { line: `await ${from.code}.dragTo(${to.code});${comments.length === 0 ? '' : ` // ${comments.join('; ')}`}` };
  }

  private typed(id: string, input: Readonly<Record<string, unknown>>): Promise<LinePlan> {
    const value = stringField(input, 'value') ?? '';
    const credential = this.options.fills?.credentials.find((candidate) => candidate.username === value);
    const expr = credential === undefined ? JSON.stringify(value) : `credentials.user(${JSON.stringify(credential.name)}).username`;
    const act =
      input['replace'] === false
        ? (locator: string) => `${locator}.tap(); await screen.keyboard.type(${expr})`
        : (locator: string) => `${locator}.fill(${expr})`;
    return this.onTarget(id, act, credential === undefined ? undefined : 'a credential username');
  }

  private secretExpression(name: string): string | undefined {
    const credential = this.options.fills?.credentials.find((candidate) => candidate.password === name);
    if (credential !== undefined) return `credentials.user(${JSON.stringify(credential.name)}).password`;
    return this.options.fills?.secrets.includes(name) === true ? `secrets.get(${JSON.stringify(name)})` : undefined;
  }

  private async locator(id: string | undefined, input?: ReplayInput): Promise<FoundLocator> {
    if (id === undefined) return { reason: 'the action names no node' };
    const listed = this.listed(id);
    if (listed === undefined) return { reason: `#${id.replace(/^#/, '')} is not on the newest screen` };
    const { resolve, redact } = this.options;
    const search = { probe: liveProber(resolve, redact), redact, positional: true };
    if ((listed.node.framePath?.length ?? 0) === 0) return findLocator(listed, search);
    if (input !== undefined) return { reason: `replay cannot verify the destination of ${input} inside a frame` };
    return findFrameLocator(listed, search, resolve);
  }
}

export function navigationLine(url: string, base: { readonly href: string; readonly origin: string } | undefined): string {
  const line = (target: string): string => `await screen.navigate(${JSON.stringify(target)});`;
  if (base === undefined || !URL.canParse(url, base.href)) return line(url);
  const resolved = new URL(url, base.href);
  const rest = `${resolved.search}${resolved.hash}`;
  const app = new URL(base.href);
  if (app.protocol === 'file:') {
    if (resolved.protocol !== 'file:' || resolved.host !== app.host) return line(url);
    const relative = path.posix.relative(path.posix.dirname(app.pathname), resolved.pathname);
    return relative === '' || relative === '..' || relative.startsWith('../') ? line(url) : line(`./${relative}${rest}`);
  }
  if (resolved.origin === base.origin && !resolved.pathname.startsWith('//')) return line(`${resolved.pathname}${rest}`);
  return line(url);
}

function pointCode(point: ViewportPoint): string {
  const coordinate = (value: number): string => String(Math.round(value * 100) / 100);
  return `{ x: ${coordinate(point.x)}, y: ${coordinate(point.y)} }`;
}

function indexScreen(root: ExecutorNode): SeenScreen {
  const nodes = new Map<string, RedactedNode>();
  const parents = new Map<string, string>();
  const walk = (node: ExecutorNode): RedactedNode => {
    const children = node.children?.map((child) => {
      parents.set(child.id, node.id);
      return walk(child);
    });
    const again = asRedacted(node, children);
    nodes.set(node.id, again);
    return again;
  };
  walk(root);
  return { nodes, parents };
}

function asRedacted(node: ExecutorNode, children: readonly RedactedNode[] | undefined): RedactedNode {
  // oxlint-disable-next-line e2e/no-chained-type-assertions -- mints the phantom REDACTED brand for a node the listing already redacted, as `redactNode` does
  return { ...node, ref: { id: node.id, revision: '' }, ...(children === undefined ? {} : { children }) } as unknown as RedactedNode;
}

function stringField(input: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = input[key];
  return typeof value === 'string' ? value : undefined;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null;
}

const FIXTURE_INJECT_MODULE = '\0e2e-fixtures';
const fixtureImports = Object.fromEntries(BUILT_IN_NAMES.map((name) => [name, FIXTURE_INJECT_MODULE]));

const NON_REFERENCE_TEXT = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|\.\s*[\w$]+/g;

function fixturesIn(body: readonly string[]): readonly string[] {
  const source = body.join('\n');
  const { code, errors } = oxcTransform().transformSync('draft.ts', `void (async () => {\n${source}\n});`, { inject: fixtureImports });
  if (errors.some((error: { readonly severity: string }) => error.severity === 'Error')) {
    const words = source.replace(NON_REFERENCE_TEXT, ' ').match(/[\w$]+/g) ?? [];
    return [...new Set(['screen', ...words.filter((name) => BUILT_IN_NAMES.includes(name))])];
  }
  const { parseSync, Visitor } = oxcParser();
  const parsed = parseSync('draft.js', code);
  const remaining = new Set(
    parsed.module.staticImports
      .filter((entry) => entry.moduleRequest.value === FIXTURE_INJECT_MODULE)
      .flatMap((entry) => entry.entries.map(({ localName }) => localName.value)),
  );
  remaining.delete('screen');
  if (remaining.size < 2) return ['screen', ...remaining];

  const ordered = ['screen'];
  const keys = new Set<number>();
  const { program } = parsed;
  new Visitor({
    MemberExpression(node) {
      if (!node.computed) keys.add(node.property.start);
    },
    Property(node) {
      if (!node.computed && !node.shorthand) keys.add(node.key.start);
    },
    Identifier(node) {
      if (!keys.has(node.start) && remaining.delete(node.name)) ordered.push(node.name);
    },
  }).visit({ ...program, body: program.body.filter((statement) => statement.type !== 'ImportDeclaration') });
  return [...ordered, ...remaining];
}
