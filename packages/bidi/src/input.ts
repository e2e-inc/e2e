/**
 * Trusted input through WebDriver BiDi's `input.performActions`: a mouse and
 * a keyboard per tab. The protocol keeps what is held (a button, a modifier)
 * between calls, as a person's hands do; each class mirrors it so a release
 * is sent for exactly what went down.
 */

import { EngineError, parseKey } from '@e2e-dev/core/engine';
import { cdpSend } from './cdp.ts';
import { checkInputWindow, holdInput } from './input-window.ts';
import { DEVTOOLS_ONLY_KEYS, MAC_EDITING_COMMANDS, VIRTUAL_KEY_CODES } from './mac-editing.ts';
import type { BidiConnection } from './protocol/connection.ts';

/** A mouse button by name. */
export type MouseButton = 'left' | 'middle' | 'right';

const BUTTONS: Readonly<Record<MouseButton, number>> = { left: 0, middle: 1, right: 2 };

/**
 * The keys the keyboard presses by name, as the WebDriver key codes the
 * protocol takes (WebDriver, "Keyboard actions"): the named keys of the
 * contract grammar, the modifiers, and the key names `@e2e-dev/web` takes
 * beside them (Playwright's: `Meta`, the numpad, the left and right
 * modifiers). `Enter` is the main Enter key (`\uE006`, code `Enter`), not the
 * numpad's (`\uE007`, code `NumpadEnter`).
 */
const KEY_CODES: Readonly<Record<string, string>> = {
  Enter: '\uE006',
  NumpadEnter: '\uE007',
  Escape: '\uE00C',
  Tab: '\uE004',
  Backspace: '\uE003',
  Delete: '\uE017',
  Insert: '\uE016',
  Space: ' ',
  ArrowUp: '\uE013',
  ArrowDown: '\uE015',
  ArrowLeft: '\uE012',
  ArrowRight: '\uE014',
  Home: '\uE011',
  End: '\uE010',
  PageUp: '\uE00E',
  PageDown: '\uE00F',
  Pause: '\uE00B',
  Help: '\uE002',
  Cancel: '\uE001',
  F1: '\uE031',
  F2: '\uE032',
  F3: '\uE033',
  F4: '\uE034',
  F5: '\uE035',
  F6: '\uE036',
  F7: '\uE037',
  F8: '\uE038',
  F9: '\uE039',
  F10: '\uE03A',
  F11: '\uE03B',
  F12: '\uE03C',
  Shift: '\uE008',
  ShiftLeft: '\uE008',
  ShiftRight: '\uE050',
  Control: '\uE009',
  ControlLeft: '\uE009',
  ControlRight: '\uE051',
  Alt: '\uE00A',
  AltLeft: '\uE00A',
  AltRight: '\uE052',
  Meta: '\uE03D',
  MetaLeft: '\uE03D',
  MetaRight: '\uE053',
  Numpad0: '\uE01A',
  Numpad1: '\uE01B',
  Numpad2: '\uE01C',
  Numpad3: '\uE01D',
  Numpad4: '\uE01E',
  Numpad5: '\uE01F',
  Numpad6: '\uE020',
  Numpad7: '\uE021',
  Numpad8: '\uE022',
  Numpad9: '\uE023',
  NumpadMultiply: '\uE024',
  NumpadAdd: '\uE025',
  NumpadSubtract: '\uE027',
  NumpadDecimal: '\uE028',
  NumpadDivide: '\uE029',
};

/**
 * The physical keys of a US keyboard named by their code, as the character
 * each types and the character it types with Shift held, as Playwright's
 * layout names them (`KeyA`, `Digit3`, `Backquote`).
 */
const CODE_KEYS: Readonly<Record<string, readonly [string, string]>> = {
  ...Object.fromEntries([...'abcdefghijklmnopqrstuvwxyz'].map((letter) => [`Key${letter.toUpperCase()}`, [letter, letter.toUpperCase()] as const])),
  ...Object.fromEntries([...')!@#$%^&*('].map((shifted, digit) => [`Digit${digit}`, [String(digit), shifted] as const])),
  Backquote: ['`', '~'],
  Minus: ['-', '_'],
  Equal: ['=', '+'],
  BracketLeft: ['[', '{'],
  BracketRight: [']', '}'],
  Backslash: ['\\', '|'],
  Semicolon: [';', ':'],
  Quote: ["'", '"'],
  Comma: [',', '<'],
  Period: ['.', '>'],
  Slash: ['/', '?'],
};

/**
 * The numpad keys as they press with Num Lock off and no Shift, as
 * `@e2e-dev/web`'s keyboard (Playwright's US layout) presses them: `Numpad1`
 * is End, `NumpadDecimal` is Delete. With Shift held they type their digit.
 */
const NUMPAD_NAVIGATION: Readonly<Record<string, string>> = {
  Numpad0: '\uE05C',
  Numpad1: '\uE056',
  Numpad2: '\uE05B',
  Numpad3: '\uE055',
  Numpad4: '\uE058',
  Numpad6: '\uE05A',
  Numpad7: '\uE057',
  Numpad8: '\uE059',
  Numpad9: '\uE054',
  NumpadDecimal: '\uE05D',
};

/** The numpad's operator keys, as the character each types without Shift and with it, as Playwright's US layout names them. */
const NUMPAD_KEYS: Readonly<Record<string, readonly [string, string]>> = {
  NumpadMultiply: ['*', '*'],
  NumpadAdd: ['+', '+'],
  NumpadSubtract: ['-', '-'],
  NumpadDivide: ['/', '/'],
};

/** `NumpadDecimal` with Shift held: the `.` it types. */
const NUMPAD_DECIMAL = '\uE028';

/** The modifiers a chord may hold before its key. */
const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'ControlOrMeta']);

/** The right-hand key of each modifier, by the left-hand key code its plain name sends. */
const RIGHT_MODIFIERS: Readonly<Record<string, string>> = { '\uE008': '\uE050', '\uE009': '\uE051', '\uE00A': '\uE052', '\uE03D': '\uE053' };

/** `ControlOrMeta` as the platform reads it: Meta on macOS, Control elsewhere. */
function platformModifier(name: string): string {
  if (name !== 'ControlOrMeta') return name;
  return process.platform === 'darwin' ? 'Meta' : 'Control';
}

/**
 * Whether the keyboard has a key of this name: a named key, a modifier, a key
 * code, a line break (the Enter key), or a character a US keyboard types, as
 * `@e2e-dev/web`'s keyboard takes them. A key with no WebDriver key code
 * (`CapsLock`, `F13`, a media key) is named too; only Chromium presses it.
 */
export function hasKey(name: string): boolean {
  if (own(KEY_CODES, platformModifier(name)) !== undefined || own(CODE_KEYS, name) !== undefined || DEVTOOLS_ONLY_KEYS.has(name) || name === '\n' || name === '\r') return true;
  // Printable ASCII: a character outside a US keyboard (`ё`, an emoji) is typed with `type`, not pressed.
  return name.length === 1 && name >= ' ' && name <= '~' && parseKey(name)?.key.kind === 'char';
}

/** The message for a key the keyboard has no key for, in `@e2e-dev/web`'s words. */
export function unknownKey(name: string): string {
  return `Unknown key: ${JSON.stringify(name)}: name a key such as "Shift" or "Enter", or a character of a US keyboard`;
}

/** The code of the key that types a character or that a name names, for a macOS editing chord: `b` and `B` are `KeyB`. */
function codeOf(name: string): string {
  if (/^[a-z]$/i.test(name)) return `Key${name.toUpperCase()}`;
  for (const [code, [plain, shifted]] of Object.entries(CODE_KEYS)) if (name === plain || name === shifted) return code;
  return name;
}

/** The value a key action sends for a key name or a character. */
function keyValue(name: string): string {
  // A line break is the Enter key, as a person types it.
  if (name === '\n' || name === '\r') return KEY_CODES.Enter!;
  const resolved = platformModifier(name);
  return own(KEY_CODES, resolved) ?? own(CODE_KEYS, resolved)?.[0] ?? resolved;
}

/** A table's own entry for a name: `constructor` and the other names every object inherits are no key. */
function own<T>(table: Readonly<Record<string, T>>, name: string): T | undefined {
  return Object.hasOwn(table, name) ? table[name] : undefined;
}

/** A control, private-use (WebDriver's key codes), or lone surrogate code point: never a character to press. */
const RAW_CODE_POINT = /[\p{Cc}\p{Co}\p{Cs}]/u;

/**
 * Parses a chord such as `Shift+Tab`, `ControlOrMeta+KeyA`, or `+`: the
 * modifiers held, outermost first, and the key pressed under them. A key
 * named by its code is pressed as the character it types with those
 * modifiers (`Shift+Digit3` types `#`). Undefined for a chord with an
 * unknown modifier or key. With `anyCharacter`, a character a US keyboard
 * has no key for (`ё`, an emoji) is a key too, as a node's `press` and the
 * agent's take it on `@e2e-dev/web`; `context.keyboard` refuses it there.
 */
export function parseChord(chord: string, anyCharacter = false): { readonly key: string; readonly modifiers: readonly string[] } | undefined {
  if (chord === '') return undefined;
  // The `+` key itself, alone (`+`) or after modifiers (`Shift++`).
  const parts = chord === '+' ? ['+'] : chord.endsWith('++') ? [...chord.slice(0, -2).split('+'), '+'] : chord.split('+');
  const last = parts.pop();
  if (last === undefined || last === '') return undefined;
  const modifiers: string[] = [];
  for (const part of parts) {
    if (!MODIFIERS.has(part) || modifiers.includes(part)) return undefined;
    modifiers.push(part);
  }
  if (!hasKey(last) && !(anyCharacter && parseKey(last)?.key.kind === 'char' && !RAW_CODE_POINT.test(last))) return undefined;
  const code = own(CODE_KEYS, last);
  const key = code === undefined ? last : modifiers.includes('Shift') ? code[1] : code[0];
  return { key, modifiers };
}

type KeyAction = { type: 'keyDown' | 'keyUp'; value: string } | { type: 'pause'; duration: number };
type PointerStep =
  | { type: 'pointerMove'; x: number; y: number; origin: 'viewport'; duration?: number; pressure?: number }
  | { type: 'pointerDown'; button: number; pressure?: number }
  | { type: 'pointerUp'; button: number }
  | { type: 'pause'; duration: number };

/** The bit each modifier sets in a DevTools key event's `modifiers`. */
const MODIFIER_BITS: readonly (readonly [name: string, bit: number])[] = [
  ['Alt', 1],
  ['Control', 2],
  ['Meta', 4],
  ['Shift', 8],
];

/** The keyboard of one tab. */
export class Keyboard {
  private readonly held = new Set<string>();
  /** The value each key held by name went down with, so its release matches it whatever Shift did since. */
  private readonly downValues = new Map<string, string>();
  /** Keys held down through the DevTools protocol, by name: their release goes the same way. */
  private readonly devtoolsHeld = new Set<string>();
  /** Set once the browser answered that it has no DevTools passthrough (Firefox): macOS editing chords go as plain keys. */
  private noDevtools = false;

  constructor(
    private readonly connection: BidiConnection,
    private readonly context: () => string,
  ) {}

  /** Whether a key (by name) is held down; a plain modifier name is held when either side of it is. */
  holds(name: string): boolean {
    const value = keyValue(name);
    if (this.held.has(value)) return true;
    const right = MODIFIERS.has(name) ? RIGHT_MODIFIERS[value] : undefined;
    return right !== undefined && this.held.has(right);
  }

  async down(name: string): Promise<void> {
    // Keep one dispatch owner for an already-held key so release always matches its press.
    if (this.devtoolsHeld.has(name)) {
      await this.devtools('rawKeyDown', name, this.editingCommands(name), true);
      return;
    }
    if (!this.downValues.has(name) && (await this.devtoolsKey(name, 'down'))) return;
    // A key already down repeats as it went down, whatever Shift did since: its release has one value to clear.
    const value = this.downValues.get(name) ?? this.valueFor(name);
    await this.send([{ type: 'keyDown', value }]);
    this.held.add(value);
    this.downValues.set(name, value);
  }

  async up(name: string): Promise<void> {
    if (this.devtoolsHeld.has(name)) {
      await this.devtools('keyUp', name);
      this.devtoolsHeld.delete(name);
      return;
    }
    const value = this.downValues.get(name) ?? this.valueFor(name);
    this.downValues.delete(name);
    this.held.delete(value);
    await this.send([{ type: 'keyUp', value }]);
  }

  /** Presses and releases one key. */
  async press(name: string): Promise<void> {
    if (this.devtoolsHeld.has(name)) {
      await this.devtools('rawKeyDown', name, this.editingCommands(name), true);
      // Release cleanup for a key already down runs even if the call's budget expired during keyDown.
      await this.devtools('keyUp', name, undefined, false, false);
      this.devtoolsHeld.delete(name);
      return;
    }
    if (!this.downValues.has(name) && (await this.devtoolsKey(name, 'press'))) return;
    const value = this.downValues.get(name) ?? this.valueFor(name);
    await this.send([
      { type: 'keyDown', value },
      { type: 'keyUp', value },
    ]);
    // The keyUp released it in the protocol even when the test held it down before.
    this.held.delete(value);
    this.downValues.delete(name);
  }
  /** Types `text` as key presses, one per character, in one call. */
  async type(text: string): Promise<void> {
    const values = [...text].map(keyValue);
    if (values.length === 0) return;
    await this.send(values.flatMap((value): KeyAction[] => [{ type: 'keyDown', value }, { type: 'keyUp', value }]));
    // Each keyUp released its key in the protocol, as a press does, even one the test held down before.
    const released = new Set(values);
    for (const value of released) this.held.delete(value);
    for (const [keyName, downValue] of this.downValues) if (released.has(downValue)) this.downValues.delete(keyName);
  }

  /** Forgets what was held: the protocol forgets it too when the tab's document is replaced. */
  reset(): void {
    this.held.clear();
    this.downValues.clear();
    this.devtoolsHeld.clear();
  }

  /** The key value a press of `name` sends now: a numpad key is its navigation key unless Shift is held. */
  private valueFor(name: string): string {
    const shifted = this.holds('Shift');
    if (name === 'NumpadDecimal') return shifted ? NUMPAD_DECIMAL : NUMPAD_NAVIGATION.NumpadDecimal!;
    return (shifted ? undefined : own(NUMPAD_NAVIGATION, name)) ?? keyValue(name);
  }

  /** The `modifiers` of a DevTools input event: the modifiers held now, either side. */
  modifierMask(): number {
    return MODIFIER_BITS.reduce((mask, [modifier, bit]) => (this.holds(modifier) ? mask | bit : mask), 0);
  }

  /**
   * Sends a key the WebDriver protocol cannot: one with no WebDriver key code,
   * or, on macOS, a chord that runs an editing command (`MAC_EDITING_COMMANDS`).
   * True when it went; false when the key is for the protocol's own input.
   */
  private async devtoolsKey(name: string, how: 'down' | 'press'): Promise<boolean> {
    let commands: readonly string[] | undefined;
    if (!DEVTOOLS_ONLY_KEYS.has(name)) {
      commands = this.editingCommands(name);
      if (commands === undefined) return false;
    }
    // Held before the first await so a fallback to WebDriver input below restores `sent` after checking the window.
    const sending = holdInput();
    const repeat = this.devtoolsHeld.has(name);
    try {
      await this.devtools('rawKeyDown', name, commands, repeat);
    } catch (cause) {
      // A browser with no passthrough still gets an editing chord as keys, as it did before; a key only it lacks fails.
      if (commands !== undefined && cause instanceof EngineError && cause.code === 'UNSUPPORTED_CAPABILITY') {
        this.noDevtools = true;
        checkInputWindow();
        sending();
        return false;
      }
      throw cause;
    }
    this.devtoolsHeld.add(name);
    if (how === 'press') {
      // Release cleanup for the key that just went down runs even if the call's budget expired meanwhile.
      await this.devtools('keyUp', name, undefined, false, false);
      this.devtoolsHeld.delete(name);
    }
    return true;
  }

  /** The editing commands macOS runs for `name` under the modifiers held now; undefined off macOS or for no such chord. */
  private editingCommands(name: string): readonly string[] | undefined {
    if (process.platform !== 'darwin' || this.noDevtools) return undefined;
    const modifiers = ['Shift', 'Control', 'Alt', 'Meta'].filter((modifier) => this.holds(modifier));
    if (!modifiers.some((modifier) => modifier !== 'Shift')) return undefined;
    return own(MAC_EDITING_COMMANDS, [...modifiers, codeOf(name)].join('+'));
  }

  /**
   * One key event through Chromium's DevTools protocol, with the modifiers
   * held now. A key named by its code goes as the character it types under
   * them (`KeyA` is `a`, `A` with Shift held), as Playwright's US layout
   * sends it: given its code as its key, Chromium reports an empty key.
   */
  private async devtools(type: 'rawKeyDown' | 'keyUp', name: string, commands?: readonly string[], autoRepeat = false, guard = true): Promise<void> {
    const code = codeOf(name);
    const typed = own(CODE_KEYS, name) ?? own(NUMPAD_KEYS, name);
    const key = typed === undefined ? name : typed[this.holds('Shift') ? 1 : 0];
    // A printable CDP-owned key repeated after its editing modifiers are released needs `keyDown` with `text` so Chromium inserts the character.
    const printable =
      type === 'rawKeyDown' &&
      commands === undefined &&
      !DEVTOOLS_ONLY_KEYS.has(name) &&
      key.length === 1 &&
      !this.holds('Control') &&
      !this.holds('Alt') &&
      !this.holds('Meta');
    await cdpSend(
      this.connection,
      this.context(),
      'Input.dispatchKeyEvent',
      {
        type: printable ? 'keyDown' : type,
        key,
        code,
        windowsVirtualKeyCode: own(VIRTUAL_KEY_CODES, code) ?? 0,
        modifiers: this.modifierMask(),
        ...(printable ? { text: key } : {}),
        ...(type === 'rawKeyDown' && autoRepeat ? { autoRepeat: true } : {}),
        ...(commands === undefined ? {} : { commands: [...commands] }),
      },
      `the key ${JSON.stringify(name)} has no WebDriver key code; only Chromium presses it, through its DevTools protocol`,
      guard,
    );
  }
  private async send(actions: KeyAction[]): Promise<void> {
    await this.connection.send('input.performActions', { context: this.context(), actions: [{ type: 'key', id: 'e2e-keyboard', actions }] });
  }
}

/** The pressure a mouse reports while a button is down. */
const PRESSED = 0.5;

/** The mouse of one tab. */
export class Mouse {
  private x = 0;
  private y = 0;
  private readonly pressed = new Set<number>();

  constructor(
    private readonly connection: BidiConnection,
    private readonly context: () => string,
  ) {}

  /** Where the pointer is, in the tab's viewport: where the last move left it, the top left corner before any. */
  get position(): { readonly x: number; readonly y: number } {
    return { x: this.x, y: this.y };
  }

  /** Records a pointer position updated outside BiDi pointer input (such as a CDP drag). */
  syncPosition(x: number, y: number): void {
    this.x = x;
    this.y = y;
  }
  /** Moves the pointer to a point of the viewport, a fraction of a pixel included, as a node's centre can be. */
  async move(x: number, y: number, durationMs = 0): Promise<void> {
    const to = { x, y };
    // A move with a button down carries the pressure a pressed mouse reports, as browsers give one: 0.5.
    await this.pointer([{ type: 'pointerMove', ...to, origin: 'viewport', ...(durationMs > 0 ? { duration: Math.round(durationMs) } : {}), ...(this.pressed.size > 0 ? { pressure: PRESSED } : {}) }]);
    this.x = to.x;
    this.y = to.y;
  }

  async down(button: MouseButton = 'left'): Promise<void> {
    const code = BUTTONS[button];
    await this.pointer([{ type: 'pointerDown', button: code, pressure: PRESSED }]);
    this.pressed.add(code);
  }

  async up(button: MouseButton = 'left'): Promise<void> {
    const code = BUTTONS[button];
    this.pressed.delete(code);
    await this.pointer([{ type: 'pointerUp', button: code }]);
  }

  /** Moves to the point and clicks `count` times in a row, in one call, so the browser counts them as one multi-click. */
  async click(x: number, y: number, button: MouseButton = 'left', count = 1): Promise<void> {
    const code = BUTTONS[button];
    const to = { x, y };
    const steps: PointerStep[] = [{ type: 'pointerMove', ...to, origin: 'viewport' }];
    for (let index = 0; index < count; index += 1) steps.push({ type: 'pointerDown', button: code, pressure: PRESSED }, { type: 'pointerUp', button: code });
    await this.pointer(steps);
    this.x = to.x;
    this.y = to.y;
  }

  /** Scrolls the wheel by a delta with the pointer at its current point. */
  async wheel(deltaX: number, deltaY: number): Promise<void> {
    await this.connection.send('input.performActions', {
      context: this.context(),
      actions: [{ type: 'wheel', id: 'e2e-wheel', actions: [{ type: 'scroll', x: Math.round(this.x), y: Math.round(this.y), deltaX: Math.round(deltaX), deltaY: Math.round(deltaY), origin: 'viewport' }] }],
    });
  }

  /** Forgets what was held: the protocol forgets it too when the tab's document is replaced. */
  reset(): void {
    this.pressed.clear();
  }

  private async pointer(actions: PointerStep[]): Promise<void> {
    await this.connection.send('input.performActions', {
      context: this.context(),
      actions: [{ type: 'pointer', id: 'e2e-mouse', parameters: { pointerType: 'mouse' }, actions }],
    });
  }
}
