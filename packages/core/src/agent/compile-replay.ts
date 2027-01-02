import type { ViewportPoint, ViewportSize } from '../engine/surface.ts';
import { isNodeAction, type NodeActionName } from './action-names.ts';
import type { FillSource, RecordableAction } from './actions.ts';
import type { FoundLocator, Spell } from './locator-code.ts';
import { SAMPLE_PREFIX } from './sample-files.ts';
import { memberOf, paramExpression, quoteText, splitAtWord, type ParamTemplate } from './step-params.ts';

export type Compiled = { readonly code: string } | { readonly why: string };

const MIN_EMBEDDED_PARAM_CHARS = 8;

const NODE_METHODS: Readonly<Record<NodeActionName, string>> = {
  tap: 'tap',
  doubleTap: 'doubleTap',
  longPress: 'longPress',
  secondaryTap: 'secondaryTap',
  hover: 'hover',
  scrollTo: 'scrollIntoView',
};

export function spellWithParams(all: readonly ParamTemplate[], ambiguous: ReadonlySet<ParamTemplate> = new Set()): Spell {
  const templates = all.filter((template) => !ambiguous.has(template));
  return (text) => {
    const whole = templates.find(({ value }) => value === text);
    if (whole !== undefined) return paramExpression(whole.pointer);
    const embedded = templates.filter(({ value }) => value.length >= MIN_EMBEDDED_PARAM_CHARS && splitAtWord(text, value).length > 1).toSorted((one, other) => other.value.length - one.value.length);
    if (embedded.length === 0) return quoteText(text);
    const spelled = (piece: string, [part, ...shorter]: readonly ParamTemplate[]): string =>
      part === undefined
        ? JSON.stringify(piece).slice(1, -1).replaceAll('\\"', '"').replace(/`|\$\{/gu, '\\$&')
        : splitAtWord(piece, part.value).map((rest) => spelled(rest, shorter)).join(`\${${paramExpression(part.pointer)}}`);
    return `\`${spelled(text, embedded)}\``;
  };
}

export function jsonCode(value: unknown, spell: Spell): string {
  if (typeof value === 'string') return spell(value);
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => jsonCode(item, spell)).join(', ')}]`;
  const fields = Object.entries(value).map(([key, item]) => `${/^[A-Za-z$][\w$]*$/u.test(key) ? key : `[${quoteText(key)}]`}: ${jsonCode(item, spell)}`);
  return fields.length === 0 ? '{}' : `{ ${fields.join(', ')} }`;
}

export function compileTool(name: string, input: unknown, spell: Spell): string {
  const passed = jsonCode(input, spell);
  return `await tools${memberOf(name)}(${passed === '{}' ? '' : passed});`;
}

export function compileAction(action: RecordableAction, spell: Spell): Compiled {
  const line = (call: string): Compiled => ({ code: `await ${call};` });
  const on = (locator: FoundLocator | undefined, call: (code: string) => string): Compiled => {
    if (locator === undefined) return { why: 'its control is not in the accessibility tree' };
    return 'reason' in locator ? { why: `no locator finds the control of "${action.name}" again: ${locator.reason}` } : line(call(locator.code));
  };
  if (isNodeAction(action)) {
    const held = action.modifiers === undefined ? '' : `{ modifiers: [${action.modifiers.map(spell).join(', ')}] }`;
    return on(action.locator, (locator) => `${locator}.${NODE_METHODS[action.name]}(${held})`);
  }
  switch (action.name) {
    case 'type':
      return on(action.locator, (locator) => `${locator}.fill(${sourceCode(action.source, spell)})`);
    case 'typeSecret':
      return on(action.locator, (locator) => `${locator}.fill(secrets${memberOf(action.secret)})`);
    case 'press':
      return on(action.locator, (locator) => `${locator}.press(${spell(action.key)})`);
    case 'select':
      return on(action.locator, (locator) => `${locator}.selectOption(${spell(action.value)})`);
    case 'check':
      return on(action.locator, (locator) => `${locator}.${action.checked ? 'check' : 'uncheck'}()`);
    case 'upload': {
      if (action.paths.some((path) => path.startsWith(SAMPLE_PREFIX))) return { why: 'it uploads a sample file, which exists only while the agent runs' };
      const [only, ...others] = action.paths;
      return on(action.locator, (locator) => `${locator}.setInputFiles(${jsonCode(only !== undefined && others.length === 0 ? only : action.paths, spell)})`);
    }
    case 'drag': {
      const { locator: destination } = action.destination;
      if (destination === undefined || 'reason' in destination) return on(destination, String);
      return on(action.locator, (locator) => `${locator}.dragTo(${destination.code})`);
    }
    case 'scroll': {
      const options = `{ direction: ${spell(action.direction)} }`;
      return action.node === undefined ? line(`screen.swipe(${options})`) : on(action.locator, (locator) => `${locator}.swipe(${options})`);
    }
    case 'scrollUntil': {
      const parts = [
        ...(action.direction === 'down' ? [] : [`direction: ${spell(action.direction)}`]),
        ...(action.durationMs !== undefined && action.durationMs > 3_000
          ? [`timeout: ${String(Math.max(120_000, Math.ceil((action.durationMs * 2) / 10_000) * 10_000))}`]
          : []),
      ];
      const options = parts.length === 0 ? '' : `, { ${parts.join(', ')} }`;
      const { node, found } = action;
      if (node === undefined) return on(found, (target) => `screen.scrollUntilVisible(${target}${options})`);
      if (found === undefined || 'reason' in found) return on(found, String);
      return on(action.locator, (list) => `${list}.scrollUntilVisible(${found.code}${options})`);
    }
    case 'navigate':
      return line(`screen.navigate(${spell(action.url)})`);
    case 'back':
      return line('screen.back()');
    case 'resize':
      return line(`screen.resize({ width: ${String(action.size.width)}, height: ${String(action.size.height)} })`);
    case 'switchTab':
    case 'closeTab':
      return line(`screen.${action.name}(${String(action.tab + 1)})`);
    case 'typeText':
      if (action.replace) return { why: 'it replaced the value of the focused field, which no line of code repeats' };
      return line(`screen.keyboard.type(${sourceCode(action.source, spell)})`);
    case 'pressKey':
      return line(`screen.keyboard.press(${spell(action.key)})`);
    case 'dismissKeyboard':
      return line('screen.keyboard.dismiss()');
    case 'tapAt':
      return line(`screen.tapAt(${pointCode(action.point, action.viewport)})`);
    case 'swipeAt':
      return line(`screen.swipe({ from: ${pointCode(action.from.point, action.viewport)}, to: ${pointCode(action.to.point, action.viewport)} })`);
    case 'hoverAt':
      return { why: 'it hovered over a bare point, which no line of code repeats' };
    case 'dragAt':
      return { why: 'it dragged between bare points, which no line of code repeats' };
  }
}

function sourceCode(source: Exclude<FillSource, { readonly kind: 'secret' }>, spell: Spell): string {
  return source.kind === 'param' ? paramExpression(source.pointer) : spell(source.value);
}

function pointCode({ x, y }: ViewportPoint, { width, height }: ViewportSize): string {
  const share = (at: number, of: number): string => `'${String(Math.round((at / of) * 10_000) / 100)}%'`;
  return `{ x: ${share(x, width)}, y: ${share(y, height)} }`;
}
