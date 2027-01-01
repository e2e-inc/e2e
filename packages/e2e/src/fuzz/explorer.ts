import { containerKey, describeTarget } from '@e2e-dev/core/lib/agent/actions';
import { INTERACTIVE_ROLES, maskClocks, type RedactedNode, type SemanticAgentObservation } from '@e2e-dev/core/lib/agent/observation';
import { describePosition, hasTwinsWithoutTestId, isRelocatableDescriptor } from '@e2e-dev/core/lib/cache/relocate';
import { MAX_TRACE_DESCRIPTOR_CHARS, targetLabel, type TraceTargetDescriptor } from '@e2e-dev/core/lib/cache/trace';
import type { GrammarVerb } from '@e2e-dev/core/lib/engine/surface';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { sha256Hex } from '@e2e-dev/core/lib/internal/ids';
import { takesText } from '@e2e-dev/core/lib/internal/roles';
import type { FuzzCandidate, FuzzInputs, FuzzOptions } from './types.ts';

const DESTRUCTIVE = /\b(?:delete|erase|log[ -]?out|sign[ -]?out|pay|buy now|place order|confirm purchase|cancel (?:plan|subscription))\b/i;

export function allowedUrl(url: string, origin: string, allow: FuzzOptions['allow']): boolean {
  const parsed = URL.parse(url, origin);
  if (!parsed || parsed.origin !== origin || !['https:', 'http:'].includes(parsed.protocol)) return false;
  if (parsed.username || parsed.password) return false;
  return allow === undefined || allow.some(({ url: pattern }) =>
    typeof pattern === 'string' ? URL.parse(pattern, origin)?.href === parsed.href : parsed.pathname.search(pattern) >= 0,
  );
}

function unavailable(node: RedactedNode): boolean {
  if (node.framePath?.length || node.inputPurpose === 'password') return true;
  if (node.states?.hidden || node.states?.disabled || node.states?.readonly || node.states?.secure) return true;
  if (node.attributes?.['aria-hidden']?.toLowerCase() === 'true' || node.attributes?.['type']?.toLowerCase() === 'file') return true;
  return node.inputPurpose === 'one-time-code' || node.inputPurpose === 'generic-secret';
}

function avoided(node: RedactedNode, rules: FuzzOptions['avoid']): boolean {
  const label = node.name || node.attributes?.['placeholder'] || node.text || '';
  return rules?.some(({ role, name, testId }) => {
    if (role !== undefined && role !== node.role) return false;
    if (testId !== undefined && testId !== node.testId) return false;
    if (name === undefined) return true;
    return typeof name === 'string' ? label === name : label.search(name) >= 0;
  }) ?? false;
}

function descriptor(node: RedactedNode, { nodes, parents }: SemanticAgentObservation): TraceTargetDescriptor | undefined {
  const described = describeTarget(node);
  if (!described) return undefined;
  const scope = containerKey(node.ref.id, nodes, parents);
  const within = scope && scope.length <= MAX_TRACE_DESCRIPTOR_CHARS ? scope : undefined;
  const position = describePosition(node, within, nodes);
  const target: TraceTargetDescriptor = {
    ...described,
    ...(within === undefined ? {} : { within }),
    ...(position === undefined ? {} : { position }),
    ...(hasTwinsWithoutTestId(node, within, nodes) ? { twinsWithoutTestId: true } : {}),
  };
  return isRelocatableDescriptor(target) ? target : undefined;
}

class SeededInputs implements FuzzInputs {
  private draws = 0;

  constructor(private readonly seed: string) {}

  index(length: number): number {
    const hex = sha256Hex(`${this.seed}\0${this.draws++}`);
    return Math.floor((Number.parseInt(hex.slice(0, 13), 16) / 2 ** 52) * length);
  }

  emailAddress(): string {
    return `fuzz-${this.index(1_000_000)}@example.test`;
  }

  integer({ min, max }: { min: number; max: number }): number {
    if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || max < min || !Number.isSafeInteger(max - min + 1)) {
      throw new ConfigurationError('INVALID_CONFIG', 'fuzz integer needs a safe integer range with min <= max');
    }
    const edge = this.index(8);
    if (edge === 0) return min;
    if (edge === 1) return max;
    if (edge === 2 && min <= 0 && max >= 0) return 0;
    return min + this.index(max - min + 1);
  }

  constantFrom<T extends string | number>(first: T, ...rest: T[]): T {
    return [first, ...rest][this.index(rest.length + 1)]!;
  }
}

const PICKER_VALUES: ReadonlyMap<string, string> = new Map([
  ['date', '2028-02-29'], ['month', '2028-02'], ['week', '2028-W09'], ['time', '23:59'],
  ['datetime-local', '2028-02-29T23:59'], ['color', '#ff0088'],
]);

function fillValue(node: RedactedNode, inputs: FuzzOptions['inputs'], fc: FuzzInputs): string {
  const type = node.attributes?.['type']?.toLowerCase() ?? '';
  for (const key of [node.testId, node.name, node.attributes?.['placeholder'], type]) {
    if (inputs && key && Object.hasOwn(inputs, key)) return String(inputs[key]!(fc));
  }
  const preset = PICKER_VALUES.get(type);
  if (preset !== undefined) return preset;
  if (type === 'number' || node.role === 'spinbutton') return fc.constantFrom('-1', '0', '1', '2', '999', '');
  if (type === 'email') return fc.constantFrom(fc.emailAddress(), '');
  if (type === 'url') return fc.constantFrom('https://example.test/', '');
  if (type === 'tel') return fc.constantFrom('+12025550123', '');
  return fc.constantFrom('', ' ', 'e2e', "O'Reilly", 'żółć', '0', 'x'.repeat(256));
}

export class Explorer {
  private readonly random: SeededInputs;
  private readonly visits = new Map<string, number[]>();
  private current?: { nodes: SemanticAgentObservation['nodes']; counts: number[] };

  constructor(private readonly options: FuzzOptions, seed: string) {
    this.random = new SeededInputs(seed);
  }

  get states(): number {
    return this.visits.size;
  }

  candidates(observation: SemanticAgentObservation, verbs: ReadonlySet<GrammarVerb>, canGoBack: boolean): FuzzCandidate[] {
    const page = URL.parse(observation.location ?? '');
    const { allow, avoid } = this.options;
    if (!page || !allowedUrl(page.href, page.origin, allow)) return [];
    const choices: FuzzCandidate[] = [];
    let up = false;
    let down = false;
    const visit = (node: RedactedNode): void => {
      if (unavailable(node)) return;
      const role = node.role ?? '';
      const interactive = INTERACTIVE_ROLES.has(role) && role !== 'slider';
      if (interactive && avoided(node, avoid)) return;
      const href = node.attributes?.['href'];
      const url = href === undefined ? undefined : URL.parse(href, page);
      if (url === null || (url && (!allowedUrl(url.href, page.origin, allow) || DESTRUCTIVE.test(url.pathname)))) return;
      if (role === 'link' && !url && allow !== undefined) return;
      const rect = node.rect;
      if (rect && rect.y < 0) up = true;
      if (rect && rect.y + rect.height > observation.viewport.height) down = true;
      const select = node.value !== undefined && (role === 'combobox' || role === 'listbox') &&
        node.children?.some(child => child.role === 'option');
      if (interactive && (DESTRUCTIVE.test(node.name ?? node.text ?? '') || DESTRUCTIVE.test(node.testId ?? ''))) return;
      if (!select) {
        for (const child of node.children ?? []) visit(child);
      }
      if (!interactive || (role === 'radio' && node.states?.checked)) return;
      const id = node.ref.id;
      const target = descriptor(node, observation);
      if (target === undefined) return;
      const label = targetLabel(target);
      if (select) {
        if (!verbs.has('select')) return;
        const seen = new Set<string>();
        for (const option of node.children ?? []) {
          const value = option.name ?? option.text;
          if (option.role !== 'option' || !value || seen.has(value)) continue;
          seen.add(value);
          if (unavailable(option) || option.states?.selected || avoided(option, avoid) || DESTRUCTIVE.test(value)) continue;
          choices.push({ action: { kind: 'select', target, value }, id, label: `select ${JSON.stringify(value)} in ${label}` });
        }
        return;
      }
      if (role === 'listbox' || (role === 'option' && node.states?.selected)) return;
      if (node.value !== undefined && (takesText(node) || role === 'spinbutton')) {
        if (verbs.has('type')) choices.push({ action: { kind: 'fill', target, value: '' }, id, label: `fill ${label}` });
        return;
      }
      if (url && verbs.has('navigate') && !href?.includes('…') && url.href !== page.href) {
        choices.push({ action: { kind: 'navigate', url: url.href }, label: `navigate to ${url.pathname}` });
      }
      if (verbs.has('tap')) choices.push({ action: { kind: 'tap', target }, id, label: `tap ${label}` });
    };
    visit(observation.tree);
    if (verbs.has('scroll')) {
      if (up) choices.push({ action: { kind: 'scroll', direction: 'up' }, label: 'scroll up' });
      if (down) choices.push({ action: { kind: 'scroll', direction: 'down' }, label: 'scroll down' });
    }
    if (verbs.has('back') && canGoBack) choices.push({ action: { kind: 'back' }, label: 'go back' });
    const shape = choices.map(({ id, label }) => {
      const node = id === undefined ? undefined : observation.nodes.get(id);
      const states = node?.states;
      return [maskClocks(label).replaceAll(/\d+/g, '#'), states?.checked, states?.pressed, states?.expanded, node?.value === ''];
    });
    const key = sha256Hex(JSON.stringify([page.href, shape]));
    const counts = this.visits.get(key) ?? choices.map(() => 0);
    this.visits.set(key, counts);
    this.current = { nodes: observation.nodes, counts };
    return choices;
  }

  choose(candidates: readonly FuzzCandidate[], index?: number): FuzzCandidate {
    if (!this.current || !candidates.length) throw new Error('No fuzz actions available');
    const { counts, nodes } = this.current;
    const least = Math.min(...counts);
    const pool = counts.flatMap((visits, i) => visits === least ? [i] : []);
    const selected = index ?? pool[this.random.index(pool.length)]!;
    const candidate = candidates[selected];
    if (!candidate) throw new Error('The agent chose an unavailable fuzz action');
    counts[selected] = counts[selected]! + 1;
    const { action, id } = candidate;
    if (action.kind !== 'fill' || id === undefined) return candidate;
    const value = fillValue(nodes.get(id)!, this.options.inputs, this.random);
    return { ...candidate, action: { ...action, value } };
  }
}
