import type { ScrollDirection, SemanticNode, ViewportSize } from '@e2e-dev/core/engine';
import { centreOf, contains, sameRect, type Drag, type ScrollBox } from './support.ts';
import type { Point, RawNode, Rect } from './wire.ts';

export interface ProjectedNode {
  readonly id: string;
  readonly pos: number;
  readonly subtreeEnd: number;
  readonly kind: string;
  readonly app: string | undefined;
  readonly raw: RawNode;
  readonly appName: string | undefined;
  readonly node: SemanticNode;
  readonly parent: ProjectedNode | undefined;
  readonly onKeyboard: boolean;
  readonly behindKeyboard: boolean;
  readonly content: string[] | undefined;
}

export interface ProjectedSnapshot {
  readonly roots: readonly SemanticNode[];
  readonly index: readonly ProjectedNode[];
  readonly viewport: ViewportSize;
}

const ROLE_MAP: Readonly<Record<string, string>> = {
  'pop-up-button': 'button',
  'combo-box': 'combobox',
  'disclosure-triangle': 'button',
  'text-field': 'textbox',
  'search-field': 'textbox',
  'text-view': 'textbox',
  'secure-text-field': 'textbox',
  toggle: 'switch',
  'check-box': 'checkbox',
  'static-text': 'text',
  cell: 'listitem',
  'tab-bar': 'tablist',
  'tab-group': 'tablist',
  'segmented-control': 'tablist',
  'menu-bar': 'menubar',
  'menu-item': 'menuitem',
  'menu-bar-item': 'menuitem',
  'menu-button': 'menuitem',
  'radio-group': 'radiogroup',
  'radio-button': 'radio',
  stepper: 'spinbutton',
  'table-row': 'row',
  sheet: 'dialog',
  'navigation-bar': 'navigation',
  'activity-indicator': 'status',
  'progress-indicator': 'progressbar',
};

const SECURE_KIND = 'secure-text-field';
const TEXT_INPUT_ROLES = new Set(['textbox', 'searchbox', 'combobox']);

export function mayTakeText(node: SemanticNode): boolean {
  if (node.role === undefined) return false;
  if (TEXT_INPUT_ROLES.has(node.role)) return true;
  if (node.role !== 'other') return false;
  if (node.value !== undefined) return true;
  const children = node.children ?? [];
  return children.length > 0 && children.every((child) => child.role === 'text' && child.children === undefined);
}

export function isPicker({ kind, node: { role, states } }: ProjectedNode): boolean {
  if (role !== 'combobox' || states?.readonly === false) return false;
  return states?.disabled !== true || ANDROID_ROLE_MAP[kind] !== 'textbox';
}

const FIELD_ROLES: ReadonlySet<string> = new Set(['textbox', 'searchbox']);

export function withEmptyState(node: SemanticNode): SemanticNode {
  if (node.states?.secure === true) return node;
  return { ...node, states: { ...node.states, empty: !holdsContent(node) } };
}

function holdsContent(node: SemanticNode): boolean {
  if (node.states?.secure === true) return false;
  if (node.role !== undefined && FIELD_ROLES.has(node.role)) return (node.value ?? '') !== '';
  return (node.text ?? '').trim() !== '' || (node.value ?? '').trim() !== '' || (node.children ?? []).some(holdsContent);
}

const CHECKABLE_ROLES = new Set(['switch', 'checkbox']);
const CHECKED_VALUES = new Set(['1', 'on', 'true', 'checked', 'selected']);
const UNCHECKED_VALUES = new Set(['0', 'off', 'false', 'unchecked']);

export function rectOf({ rect }: Pick<RawNode, 'rect'>): Rect | undefined {
  return rect.x === 0 && rect.y === 0 && rect.width === 0 && rect.height === 0 ? undefined : rect;
}

function drawnKeyboard(nodes: readonly RawNode[], screen: ViewportSize): Rect[] {
  return nodes.flatMap(({ onKeyboard, invisible, rect }) => {
    if (!onKeyboard || invisible || rect.width <= 0 || rect.height <= 0) return [];
    return rect.x < screen.width && rect.x + rect.width > 0 && rect.y < screen.height && rect.y + rect.height > 0 ? [rect] : [];
  });
}

export function keyboardOnScreen(nodes: readonly RawNode[], screen: ViewportSize): boolean {
  return drawnKeyboard(nodes, screen).length > 0;
}

export function keyboardBand(nodes: readonly RawNode[], screen: ViewportSize): Rect | undefined {
  const drawn = drawnKeyboard(nodes, screen);
  if (drawn.length === 0) return undefined;
  const x = Math.min(...drawn.map((rect) => rect.x));
  const y = Math.min(...drawn.map((rect) => rect.y));
  const right = Math.max(...drawn.map((rect) => rect.x + rect.width));
  const bottom = Math.max(screen.height, ...drawn.map((rect) => rect.y + rect.height));
  return { x, y, width: right - x, height: bottom - y };
}

const REACT_NATIVE_ROLE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  alert: 'alert',
  'alert dialog': 'alertdialog',
  article: 'article',
  banner: 'banner',
  checkbox: 'checkbox',
  'combo box': 'combobox',
  complementary: 'complementary',
  'content information': 'contentinfo',
  'disclosure triangle': 'button',
  form: 'form',
  main: 'main',
  menu: 'menu',
  'menu bar': 'menubar',
  'menu item': 'menuitem',
  navigation: 'navigation',
  'progress bar': 'progressbar',
  'radio button': 'radio',
  'radio group': 'radiogroup',
  region: 'region',
  'scroll bar': 'scrollbar',
  'spin button': 'spinbutton',
  status: 'status',
  switch: 'switch',
  tab: 'tab',
  'tab list': 'tablist',
  'tab panel': 'tabpanel',
  timer: 'timer',
  'tool bar': 'toolbar',
  toolbar: 'toolbar',
  'tree item': 'treeitem',
};

const REACT_NATIVE_STATE_WORDS: ReadonlySet<string> = new Set(['checked', 'unchecked', 'expanded', 'collapsed']);

const REACT_NATIVE_LOOSE_STATE_WORDS: ReadonlySet<string> = new Set(['mixed', 'busy']);

function reactNativeValue({ roleDescription, value }: RawNode): { readonly expanded: boolean | undefined; readonly value: string | undefined } | undefined {
  if (value === undefined) return undefined;
  const described = roleDescription !== undefined;
  const words = value.split(', ').slice(described ? 1 : 0);
  let expanded: boolean | undefined;
  const kept: string[] = [];
  for (let word = words[0]; word !== undefined; word = words[0]) {
    const state = described ? word.toLowerCase() : word;
    if (REACT_NATIVE_LOOSE_STATE_WORDS.has(state)) kept.push(word);
    else if (!REACT_NATIVE_STATE_WORDS.has(state)) break;
    else if (state === 'expanded' || state === 'collapsed') expanded = state === 'expanded';
    words.shift();
  }
  const rest = [...kept, ...words];
  return { expanded, value: rest.length === 0 ? undefined : rest.join(', ') };
}

const ANDROID_ROLE_MAP: Readonly<Record<string, string>> = {
  'text-view': 'text',
  'edit-text': 'textbox',
  'auto-complete-text-view': 'textbox',
  'text-input-edit-text': 'textbox',
  'search-view': 'textbox',
  button: 'button',
  'image-button': 'button',
  'material-button': 'button',
  'image-view': 'image',
  switch: 'switch',
  'switch-compat': 'switch',
  'switch-material': 'switch',
  'toggle-button': 'switch',
  'check-box': 'checkbox',
  'material-check-box': 'checkbox',
  'compound-button': 'checkbox',
  'radio-button': 'radio',
  'seek-bar': 'slider',
  'rating-bar': 'slider',
  slider: 'slider',
  spinner: 'combobox',
  'progress-bar': 'progressbar',
  'radio-group': 'radiogroup',
  'number-picker': 'spinbutton',
  toolbar: 'toolbar',
  'alert-dialog': 'dialog',
  'tab-layout': 'tablist',
  'tab-widget': 'tablist',
  'bottom-navigation-view': 'tablist',
  'tab-layout$tab-view': 'tab',
  'bottom-navigation-item-view': 'tab',
  'web-view': 'document',
  'recycler-view': 'list',
  'list-view': 'list',
  'abs-list-view': 'list',
  'grid-view': 'list',
  'scroll-view': 'group',
  'view-group': 'group',
  'linear-layout-compat': 'group',
  view: 'group',
  'compose-view': 'group',
  'view-factory-holder': 'group',
  'card-view': 'group',
};

const NAMED_BY_CONTENT: ReadonlySet<string | undefined> = new Set([
  'button',
  'checkbox',
  'combobox',
  'link',
  'menuitem',
  'radio',
  'switch',
  'tab',
]);

const NAMES_NO_OWNER: ReadonlySet<string | undefined> = new Set([...NAMED_BY_CONTENT, ...TEXT_INPUT_ROLES, 'slider', 'spinbutton']);

const ANDROID_TITLE_IDS = [':id/collapsing_toolbar', ':id/action_bar', ':id/toolbar'];

function kindOf(raw: RawNode): string {
  return normalizeKind(raw.role);
}

function isAndroidClass(role: string): boolean {
  return role.includes('.');
}

const KIND_CACHE_LIMIT = 1024;
const normalizedKinds = new Map<string, string>();

function normalizeKind(type: string): string {
  const kept = normalizedKinds.get(type);
  if (kept !== undefined) return kept;
  const kind = type.slice(type.lastIndexOf('.') + 1)
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replaceAll(/[\s_]+/g, '-')
    .toLowerCase();
  if (normalizedKinds.size < KIND_CACHE_LIMIT) normalizedKinds.set(type, kind);
  return kind;
}

const TAB_CONTAINER_KINDS = new Set(['tab-bar', 'segmented-control']);

export const FLOATING_TAB = '_UIFloatingTabBarItemCell';

export const FLOATING_TAB_BAR = '_UIFloatingTabBar';

function roleOf(kind: string, android: boolean, subrole: string | undefined, parentKind: string | undefined): string | undefined {
  if (kind === '') return undefined;
  if (android) return ANDROID_ROLE_MAP[kind] ?? (kind.endsWith('layout') ? 'group' : kind);
  if (subrole === FLOATING_TAB) return 'tab';
  if (subrole === FLOATING_TAB_BAR) return 'tablist';
  if (kind === 'button' && parentKind !== undefined && TAB_CONTAINER_KINDS.has(parentKind)) return 'tab';
  return ROLE_MAP[kind] ?? kind;
}

function pressedRole(source: RawNode, kind: string, android: boolean, role: string | undefined): string | undefined {
  if (android && kind === 'image-view' && source.touchable === true) return 'button';
  if (android && kind === 'view' && source.roleDescription?.toLowerCase() === 'menu pop up button') return 'combobox';
  return role;
}

function containerKind(parent: ProjectedNode | undefined): string | undefined {
  let node = parent;
  while (node?.kind === 'other') node = node.parent;
  return node?.kind;
}

const HEADING_DESCRIPTION = /^heading(?: [1-6])?$/;

function describedRole(source: RawNode, echoesLink: boolean): string | undefined {
  if (source.heading) return 'heading';
  if (source.roleDescription === undefined) return undefined;
  if (describesLink(source)) return echoesLink ? undefined : 'link';
  const lower = source.roleDescription.toLowerCase();
  if (HEADING_DESCRIPTION.test(lower)) return 'heading';
  return REACT_NATIVE_ROLE_DESCRIPTIONS[lower];
}

function describesLink(node: RawNode): boolean {
  const described = node.roleDescription?.toLowerCase();
  return described === 'link' || described === 'link visited';
}

function echoedLinks(raw: readonly RawNode[], parents: readonly (number | undefined)[]): ReadonlyMap<number, number> {
  const echoes = new Map<number, number>();
  raw.forEach((node, position) => {
    const parent = parents[position];
    if (parent === undefined || !describesLink(node) || kindOf(node) !== 'button') return;
    const text = raw[parent] as RawNode;
    const name = rawName(node);
    if (name !== undefined && describesLink(text) && nonEmpty(text.label) === name) echoes.set(position, parent);
  });
  return echoes;
}

function rawName(node: RawNode): string | undefined {
  return nonEmpty(node.contentDescription) ?? nonEmpty(node.label);
}

function isMenuTrigger(node: RawNode, parent: ProjectedNode | undefined): boolean {
  return parent?.kind === 'pop-up-button' && kindOf(node) === 'button' && rawName(node) === undefined && nonEmpty(node.identifier) === undefined;
}

export function menuTriggerOf(entry: ProjectedNode, index: readonly ProjectedNode[]): ProjectedNode | undefined {
  if (entry.kind !== 'pop-up-button') return undefined;
  const end = Math.min(entry.subtreeEnd, index.length);
  for (let at = entry.pos + 1; at < end; at += 1) {
    const candidate = index[at]!;
    if (candidate.parent !== entry || candidate.raw.invisible) continue;
    if (isMenuTrigger(candidate.raw, entry) && candidate.raw.rect.width > 0 && candidate.raw.rect.height > 0) return candidate;
  }
  return undefined;
}

const HEADING_LINK_DESCRIPTION = /^heading(?: [1-6])? link(?: visited)?$/;

function isHeadingLinkDescription(description: string | undefined): boolean {
  return description !== undefined && HEADING_LINK_DESCRIPTION.test(description.toLowerCase());
}

function webHeadingLinkRole(source: RawNode, parent: ProjectedNode | undefined): string | undefined {
  if (!isHeadingLinkDescription(source.roleDescription)) return undefined;
  return isHeadingLinkDescription(parent?.raw.roleDescription) ? 'link' : 'heading';
}

function resolveProjectedRole(
  source: RawNode,
  parent: ProjectedNode | undefined,
  kind: string,
  android: boolean,
  echoesLink: boolean,
  nativeRole: string | undefined,
): string | undefined {
  return editableRole(
    webHeadingLinkRole(source, parent) ?? describedRole(source, echoesLink) ?? pressedRole(source, kind, android, nativeRole),
    source.editable,
  );
}

function foldedPlaceholder(
  source: RawNode,
  kids: readonly number[],
  raw: readonly RawNode[],
  children: ReadonlyMap<number, readonly number[]>,
): { label: string; placeholder: string; child: number } | undefined {
  if (kids.length !== 1) return undefined;
  const child = kids[0] as number;
  const text = raw[child] as RawNode;
  if (children.has(child)) return undefined;
  const placeholder = nonEmpty(text.label);
  const label = source.label;
  if (kindOf(text) !== 'static-text' || placeholder === undefined || label === undefined) return undefined;
  if (!label.endsWith(`, ${placeholder}`) || label.length === placeholder.length + 2) return undefined;
  return { label: label.slice(0, -(placeholder.length + 2)), placeholder, child };
}

function hintName(source: RawNode, android: boolean, editable: boolean, placeholder: string | undefined): string | undefined {
  if (!android || !editable) return undefined;
  const labelIsOwnText = source.hintShowing === true || nonEmpty(source.label) === nonEmpty(source.value);
  return labelIsOwnText ? placeholder : undefined;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value;
}

function nodeAttributes(
  source: RawNode,
  android: boolean,
  projected: { readonly identifier: string | undefined; readonly placeholder: string | undefined },
): Record<string, string> | undefined {
  const contentDescription = android ? nonEmpty(source.contentDescription) : undefined;
  const ownText = source.hintShowing ? undefined : nonEmpty(source.label);
  const label = android ? (contentDescription ?? ownText) : nonEmpty(source.label);
  const type = nonEmpty(source.role);
  const attributes: Record<string, string> = {};
  if (label !== undefined) attributes.label = label;
  if (projected.identifier !== undefined) attributes['resource-id'] = projected.identifier;
  if (type !== undefined) attributes.class = type;
  if (contentDescription !== undefined) attributes['content-desc'] = contentDescription;
  if (projected.placeholder !== undefined) attributes.placeholder = projected.placeholder;
  return Object.keys(attributes).length === 0 ? undefined : attributes;
}

function editableRole(role: string | undefined, editable: boolean | undefined): string | undefined {
  if (editable !== true) return role;
  return role !== undefined && TEXT_INPUT_ROLES.has(role) ? role : 'textbox';
}

function readOnlyState(role: string | undefined, editable: boolean | undefined): boolean | undefined {
  if (editable === undefined) return undefined;
  if (role === 'combobox') return editable ? false : undefined;
  if (role !== 'textbox' && role !== 'searchbox') return undefined;
  return !editable;
}

function checkedOf(role: string | undefined, value: string | undefined): boolean | undefined {
  if (role === undefined || !CHECKABLE_ROLES.has(role) || value === undefined) return undefined;
  const lowered = value.trim().toLowerCase();
  if (CHECKED_VALUES.has(lowered)) return true;
  if (UNCHECKED_VALUES.has(lowered)) return false;
  return undefined;
}

function parentPositions(raw: readonly RawNode[]): (number | undefined)[] {
  const open: number[] = [];
  return raw.map(({ depth }, position) => {
    while (open.length > 0 && (raw[open.at(-1) as number] as RawNode).depth >= depth) open.pop();
    const parent = open.at(-1);
    open.push(position);
    return parent;
  });
}

const SYSTEM_UI_PACKAGE = 'com.android.systemui';
const SYSTEM_BAR_MAX_SHARE = 0.25;
const SYSTEM_BAR_MIN_SPAN_SHARE = 0.9;
const STATUS_ICON_BAND_SHARE = 0.08;
const STATUS_ICON_MAX_WIDTH_SHARE = 0.5;
const STATUS_ICON_KINDS: ReadonlySet<string> = new Set(['text-view', 'image-view', 'frame-layout', 'linear-layout', 'view', 'view-group']);
const LAUNCHER_PACKAGES: ReadonlySet<string> = new Set(['com.google.android.apps.nexuslauncher', 'com.android.launcher3']);
const NAV_BAR_TITLES: ReadonlySet<string> = new Set(['Navigation bar', 'Taskbar']);
const NAV_BAR_IDS = [':id/navbuttons_view', ':id/navigation_bar_frame', ':id/recent_apps'] as const;

function isEdgeBarStrip(rect: Rect, screen: ViewportSize): boolean {
  const { x, y, width, height } = rect;
  const horizontal = height < screen.height * SYSTEM_BAR_MAX_SHARE && width >= screen.width * SYSTEM_BAR_MIN_SPAN_SHARE;
  if (horizontal && (y <= 0 || y + height >= screen.height - 1e-6)) return true;
  const vertical = width < screen.width * SYSTEM_BAR_MAX_SHARE && height >= screen.height * SYSTEM_BAR_MIN_SPAN_SHARE;
  return vertical && (x <= 0 || x + width >= screen.width - 1e-6);
}

function isSystemBar(
  node: RawNode,
  screen: ViewportSize,
  appBundleId: string | undefined,
  displayOnly: () => boolean,
  hasNavChrome: () => boolean,
): boolean {
  const rect = rectOf(node);
  if (rect === undefined) return false;
  if (node.bundleId === SYSTEM_UI_PACKAGE) {
    const { y, width, height } = rect;
    const band = screen.height * STATUS_ICON_BAND_SHARE;
    const inEdgeBand = y + height <= band || y >= screen.height - band;
    if (inEdgeBand && width < screen.width * STATUS_ICON_MAX_WIDTH_SHARE && displayOnly()) return true;
    return isEdgeBarStrip(rect, screen);
  }
  if (!isEdgeBarStrip(rect, screen)) return false;
  const owner = node.bundleId ?? appBundleId;
  const isForeign = owner !== appBundleId;
  if (isForeign && NAV_BAR_TITLES.has(node.windowTitle ?? '')) return true;
  return (isForeign || (owner !== undefined && LAUNCHER_PACKAGES.has(owner))) && hasNavChrome();
}

function isBehind(keyboard: Rect | undefined, rect: Rect | undefined, screen: ViewportSize, android: boolean): boolean {
  if (keyboard === undefined || rect === undefined) return false;
  if (android) return contains(keyboard, centreOf(rect));
  const start = { x: Math.max(rect.x, 0), y: Math.max(rect.y, 0) };
  const end = { x: Math.min(rect.x + rect.width, screen.width), y: Math.min(rect.y + rect.height, screen.height) };
  return start.x < end.x && start.y < end.y && contains(keyboard, start) && contains(keyboard, end);
}

type MutableNode = { -readonly [Key in keyof SemanticNode]: SemanticNode[Key] };
type NodeStates = NonNullable<SemanticNode['states']>;
type MutableStates = { -readonly [Key in keyof NodeStates]: NodeStates[Key] };

function isWebToggle(source: RawNode, parent: ProjectedNode | undefined): boolean {
  if (source.role !== 'Button' || source.checked === undefined) return false;
  for (let ancestor = parent; ancestor !== undefined; ancestor = ancestor.parent) {
    if (ancestor.kind === 'web-view') return true;
  }
  return false;
}

function applyToggleState(states: MutableStates, checked: boolean | undefined, webToggle: boolean): void {
  if (checked === undefined) return;
  if (webToggle) states.pressed = checked;
  else states.checked = checked;
}

function headingLevel({ heading, roleDescription }: RawNode): number | undefined {
  const level = heading ? /^heading level (\d+)$/.exec(roleDescription ?? '')?.[1] : undefined;
  return level === undefined ? undefined : Number(level);
}

export function projectSnapshot(
  raw: readonly RawNode[],
  options: {
    readonly mintId: () => string;
    readonly viewport: ViewportSize;
    readonly keyboard?: Rect | undefined;
    readonly app?: string | undefined;
    readonly appName?: string | undefined;
  },
): ProjectedSnapshot {
  const { viewport } = options;
  const parents = parentPositions(raw);
  const echoes = echoedLinks(raw, parents);
  const echoedTexts = new Set(echoes.values());
  const children = new Map<number, number[]>();
  const roots: number[] = [];
  parents.forEach((parent, position) => {
    if (parent === undefined) {
      roots.push(position);
      return;
    }
    const siblings = children.get(parent);
    if (siblings === undefined) children.set(parent, [position]);
    else siblings.push(position);
  });

  const index: ProjectedNode[] = [];
  const placed = new Map<number, ProjectedNode>();
  const contentNames = (position: number): string[] =>
    (children.get(position) ?? []).flatMap((child) => {
      const { raw: { invisible }, node } = placed.get(child) as ProjectedNode;
      if (invisible || NAMES_NO_OWNER.has(node.role)) return [];
      return node.name === undefined ? contentNames(child) : [node.name];
    });
  const contentOf = (position: number): string[] =>
    (children.get(position) ?? []).flatMap((child) => {
      const part = raw[child] as RawNode;
      if (part.invisible) return [];
      const text = part.secure || part.editable === true ? undefined : rawName(part);
      return [...(text === undefined ? [] : [text]), ...contentOf(child)];
    });
  const build = (position: number, parent: ProjectedNode | undefined, parentOnKeyboard: boolean): SemanticNode => {
    const source = raw[position] as RawNode;
    const id = options.mintId();
    const kind = kindOf(source);
    const onKeyboard = parentOnKeyboard || source.onKeyboard;
    const rect = rectOf(source);
    const android = isAndroidClass(source.role);
    const spelled = android || (kind !== 'other' && kind !== 'button') ? undefined : reactNativeValue(source);
    const nativeRole = isMenuTrigger(source, parent) ? 'group' : roleOf(kind, android, source.subrole, containerKind(parent));
    const role = resolveProjectedRole(source, parent, kind, android, echoedTexts.has(position), nativeRole);
    const editable = source.editable === true || (role !== undefined && TEXT_INPUT_ROLES.has(role));
    const fieldValue = spelled === undefined ? source.value : spelled.value;
    const value = source.hintShowing ? '' : fieldValue;
    const secure = kind === SECURE_KIND || source.secure;
    const checked = source.checked === 'mixed' ? undefined : source.checked ?? checkedOf(role, value);
    const identifier = nonEmpty(source.identifier);
    const kids = children.get(position) ?? [];
    const blank = editable && !secure && (value === undefined || value === '') && nonEmpty(source.placeholder) === undefined;
    const folded = !android && blank ? foldedPlaceholder(source, kids, raw, children) : undefined;
    const label = folded === undefined ? nonEmpty(source.label) : folded.label;
    const placeholder = folded?.placeholder ?? nonEmpty(source.placeholder);
    const attributes = nodeAttributes(source, android, { identifier, placeholder });
    const ownName = nonEmpty(source.contentDescription) ?? hintName(source, android, editable, placeholder) ?? label;
    const namedByContent = android && ownName === undefined && NAMED_BY_CONTENT.has(role);
    const pos = index.length;
    const projected: { node: SemanticNode | undefined; behindKeyboard: boolean; subtreeEnd: number } = {
      node: undefined,
      behindKeyboard: false,
      subtreeEnd: pos + 1,
    };
    const entry: ProjectedNode = {
      id,
      pos,
      get subtreeEnd(): number {
        return projected.subtreeEnd;
      },
      kind,
      app: source.bundleId ?? options.app,
      raw: source,
      appName: source.bundleId === undefined && !onKeyboard ? options.appName : undefined,
      parent,
      onKeyboard,
      content: namedByContent ? contentOf(position) : undefined,
      get node(): SemanticNode {
        return projected.node as SemanticNode;
      },
      get behindKeyboard(): boolean {
        return projected.behindKeyboard;
      },
    };
    index.push(entry);
    placed.set(position, entry);
    const childNodes = kids.filter((child) => child !== folded?.child).map((child) => build(child, entry, onKeyboard));
    projected.subtreeEnd = index.length;
    const name = namedByContent ? nonEmpty(contentNames(position).join(', ')) : ownName;
    projected.behindKeyboard = !onKeyboard && !source.focused && isBehind(options.keyboard, rect, viewport, android) && childNodes.every((child) => child.states?.hidden === true);
    const echoedText = echoes.get(position);
    const disabled = !source.enabled || (echoedText !== undefined && !(raw[echoedText] as RawNode).enabled);
    const states: MutableStates = {};
    if (disabled) states.disabled = true;
    if (source.selected) states.selected = true;
    if (source.focused) states.focused = true;
    if (source.invisible || projected.behindKeyboard) states.hidden = true;
    if (secure) states.secure = true;
    applyToggleState(states, checked, isWebToggle(source, parent));
    const expanded = source.expanded ?? spelled?.expanded;
    if (expanded !== undefined) states.expanded = expanded;
    const readonly = readOnlyState(role, source.editable);
    if (readonly !== undefined) states.readonly = readonly;
    const node: MutableNode = { ref: { id, revision: '' } };
    if (role !== undefined) node.role = role;
    if (name !== undefined) node.name = name;
    if (label !== undefined) node.text = label;
    const echoesLabel = android && !editable && value === source.label;
    if (!secure && value !== undefined && value !== '' && !echoesLabel) node.value = value;
    if (secure) node.inputPurpose = 'password';
    if (Object.keys(states).length > 0) node.states = states;
    if (attributes !== undefined) node.attributes = attributes;
    const level = headingLevel(source);
    if (level !== undefined) node.level = level;
    if (identifier !== undefined) node.testId = identifier;
    if (rect !== undefined) node.rect = { ...rect };
    if (identifier !== undefined) node.selector = `id=${quoteTerm(identifier)}`;
    if (childNodes.length > 0) node.children = childNodes;
    projected.node = node;
    return node;
  };
  const displayOnly = (position: number): boolean => {
    const node = raw[position] as RawNode;
    if (node.editable === true || !STATUS_ICON_KINDS.has(kindOf(node))) return false;
    return (children.get(position) ?? []).every(displayOnly);
  };
  const hasNavChrome = (position: number): boolean => {
    const id = (raw[position] as RawNode).identifier;
    if (id !== undefined && NAV_BAR_IDS.some((suffix) => id.endsWith(suffix))) return true;
    return (children.get(position) ?? []).some(hasNavChrome);
  };
  const rootNodes = roots
    .filter((position) => !isSystemBar(raw[position] as RawNode, viewport, options.app, () => displayOnly(position), () => hasNavChrome(position)))
    .map((position) => build(position, undefined, false));
  return { roots: rootNodes, index, viewport };
}

function quoteTerm(value: string): string {
  return /[\s"'|\\]/.test(value) ? JSON.stringify(value) : value;
}

export const ROOT_ID = 'root';

export function screenRoot(roots: readonly SemanticNode[], viewport: ViewportSize): SemanticNode {
  return {
    ref: { id: ROOT_ID, revision: '' },
    role: 'screen',
    rect: { x: 0, y: 0, width: viewport.width, height: viewport.height },
    ...(roots.length === 0 ? {} : { children: roots }),
  };
}

export function screenTitle({ index }: Pick<ProjectedSnapshot, 'index'>): string | undefined {
  const textOf = (value: string | undefined): string | undefined => (value === undefined || value.trim() === '' ? undefined : value);
  const front = index.filter((entry) => entry.raw.behind !== true);
  const bar =
    front.find((entry) => entry.kind === 'navigation-bar') ??
    front.find((entry) => ANDROID_TITLE_IDS.some((suffix) => entry.raw.identifier?.endsWith(suffix) === true));
  if (bar === undefined) return undefined;
  if (bar.kind === 'navigation-bar') {
    const identifier = textOf(bar.raw.identifier);
    const shown =
      identifier !== undefined &&
      index.some((entry) => (entry.node.role === 'text' || entry.node.role === 'heading') && entry.raw.label === identifier && isWithin(entry, bar));
    return shown ? identifier : undefined;
  }
  const label = textOf(bar.raw.label);
  if (label !== undefined) return label;
  const text = index.find((entry) => (entry.node.role === 'text' || entry.node.role === 'heading') && textOf(entry.raw.label) !== undefined && isWithin(entry, bar));
  return text?.raw.label;
}

export function isWithin(entry: ProjectedNode, ancestor: ProjectedNode): boolean {
  if (entry.pos <= ancestor.pos || entry.pos >= ancestor.subtreeEnd) return false;
  for (let current = entry.parent; current !== undefined; current = current.parent) {
    if (current === ancestor) return true;
  }
  return false;
}

interface Scroller extends ScrollBox {
  readonly entry: ProjectedNode;
  readonly hittable: boolean;
}

function overlaps(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

function showsAllItHolds({ raw }: ProjectedNode): boolean {
  return !isAndroidClass(raw.role) && !raw.hiddenAbove && !raw.hiddenBelow;
}

export function scrollBoxOf(found: ProjectedNode, viewportSize: number, keyboard: Rect | undefined, beside?: Point): Scroller | undefined {
  const axis = beside === undefined ? 'y' : 'x';
  const size = beside === undefined ? 'height' : 'width';
  const { rect } = found.raw;
  const start = rect[axis];
  const end = start + rect[size];
  const reachable = !found.raw.enabled || found.raw.hittable;
  const onScreen = !found.raw.invisible && start >= 0 && end <= viewportSize;
  const clearOfKeys = keyboard === undefined || !overlaps(rect, keyboard);
  const fullyShown = reachable && onScreen && clearOfKeys;
  let fallback: Scroller | undefined;
  let still: Scroller | undefined;
  for (let current = found.parent; current !== undefined; current = current.parent) {
    if (beside === undefined ? current.kind === HORIZONTAL_SCROLL_KIND : !scrollsSideways(current)) continue;
    const box = scrollBox(current);
    if (box === undefined) continue;
    if (beside !== undefined && (beside.y < box.y || beside.y > box.y + box.height)) continue;
    const hangsOutside = start < box[axis] || end > box[axis] + box[size];
    if (current.raw.overflows && hangsOutside) {
      if (!fullyShown) fallback ??= box;
      continue;
    }
    if (beside === undefined && !fullyShown && !hangsOutside && showsAllItHolds(current)) {
      still ??= box;
      continue;
    }
    if (beside === undefined || fallback !== undefined || !contains(box, beside)) return box;
  }
  return fallback ?? still;
}

export function scrollerBeside(point: Point, found: ProjectedNode, viewportWidth: number, keyboard: Rect | undefined): ProjectedNode | undefined {
  return scrollBoxOf(found, viewportWidth, keyboard, point)?.entry;
}

export function isScrolledAway(point: Point, { parent }: ProjectedNode): boolean {
  for (let current = parent; current !== undefined; current = current.parent) {
    const box = scrollBox(current);
    if (box !== undefined && !contains(box, point)) return true;
  }
  return false;
}

export function isScrolledOut({ raw: { rect, hittable }, parent }: ProjectedNode): boolean {
  if (hittable) return false;
  for (let current = parent; current !== undefined; current = current.parent) {
    const box = scrollBox(current);
    if (box === undefined || !isAndroidClass(current.raw.role)) continue;
    if ((box.hiddenBelow && rect.y >= box.y + box.height - 1e-6) || (box.hiddenAbove && rect.y + rect.height <= box.y + 1e-6)) return true;
  }
  return false;
}

const HORIZONTAL_SCROLL_KIND = 'horizontal-scroll-view';

const SCROLL_KINDS: ReadonlySet<string> = new Set([
  'scroll-view',
  'horizontal-scroll-view',
  'nested-scroll-view',
  'table',
  'collection-view',
  'recycler-view',
  'list-view',
  'abs-list-view',
  'grid-view',
]);

const VERTICAL_SCROLL_KINDS: ReadonlySet<string> = new Set(['nested-scroll-view', 'table', 'list-view', 'abs-list-view', 'grid-view']);

function scrollsSideways({ kind, raw }: ProjectedNode): boolean {
  if (kind === HORIZONTAL_SCROLL_KIND) return true;
  if (VERTICAL_SCROLL_KINDS.has(kind)) return false;
  return !isAndroidClass(raw.role) || (kind !== 'scroll-view' && !raw.hiddenAbove && !raw.hiddenBelow);
}

function scrolls({ kind, raw }: ProjectedNode): boolean {
  return SCROLL_KINDS.has(kind) || raw.scrollable;
}

function scrollBox(entry: ProjectedNode): Scroller | undefined {
  const rect = entry.node.rect;
  if (!scrolls(entry) || entry.node.states?.hidden === true) return undefined;
  if (rect === undefined || rect.width <= 0 || rect.height <= 0) return undefined;
  return { ...rect, hiddenAbove: entry.raw.hiddenAbove, hiddenBelow: entry.raw.hiddenBelow, entry, hittable: entry.raw.hittable };
}

function isVerticalAndroidScroller({ kind, raw }: ProjectedNode): boolean {
  return isAndroidClass(raw.role) && (kind === 'scroll-view' || VERTICAL_SCROLL_KINDS.has(kind));
}

function keepsOuterScroller(found: Scroller, candidate: Scroller, vertical: boolean): boolean {
  if (!vertical || !sameRect(found, candidate)) return false;
  if (!isVerticalAndroidScroller(found.entry) || !isWithin(candidate.entry, found.entry)) return false;
  return found.hiddenAbove || found.hiddenBelow;
}

export function scrollBoxAt(index: readonly ProjectedNode[], point: Point, direction: ScrollDirection): Scroller | undefined {
  const vertical = direction === 'up' || direction === 'down';
  let found: Scroller | undefined;
  for (const entry of index) {
    const box = vertical && entry.kind === HORIZONTAL_SCROLL_KIND ? undefined : scrollBox(entry);
    if (box === undefined || !contains(box, point)) continue;
    if (found === undefined) {
      found = box;
      continue;
    }
    const area = box.width * box.height;
    const foundArea = found.width * found.height;
    if (area < foundArea || (area === foundArea && !keepsOuterScroller(found, box, vertical))) found = box;
  }
  return found;
}

const BAR_KINDS: ReadonlySet<string> = new Set(['navigation-bar', 'toolbar', 'tab-bar']);
const TOUCH_THROUGH_KINDS: ReadonlySet<string> = new Set(['static-text', 'image']);
const DRAG_CLEARANCE = 8;

function takesTouches({ kind, raw }: ProjectedNode): boolean {
  return BAR_KINDS.has(kind) || (raw.touchable ?? !TOUCH_THROUGH_KINDS.has(kind));
}

function isOwnContent(entry: ProjectedNode, scroller: ProjectedNode): boolean {
  for (let current = entry.parent; current !== undefined; current = current.parent) {
    if (current === scroller) return true;
    if (scrolls(current)) return false;
  }
  return false;
}

function movesSideways(entry: ProjectedNode, inside: readonly ProjectedNode[]): boolean {
  if (scrollBox(entry) === undefined || !scrollsSideways(entry)) return false;
  if (entry.kind === HORIZONTAL_SCROLL_KIND || isAndroidClass(entry.raw.role)) return true;
  if (entry.raw.hiddenAbove || entry.raw.hiddenBelow) return false;
  const { x, width } = entry.raw.rect;
  return inside.some((content) => {
    const { rect } = content.raw;
    return rect.width > 0 && rect.height > 0 && (rect.x < x - 1 || rect.x + rect.width > x + width + 1) && isOwnContent(content, entry);
  });
}

function besideNested(drag: Drag, region: Rect, scroller: ProjectedNode, inside: readonly ProjectedNode[]): Drag {
  const bottom = region.y + region.height;
  const sideways = inside.filter((entry) => movesSideways(entry, inside) && drag.x >= entry.raw.rect.x && drag.x <= entry.raw.rect.x + entry.raw.rect.width);
  const spans = sideways.map(({ raw: { rect } }) => ({ top: Math.max(rect.y, region.y), end: Math.min(rect.y + rect.height, bottom) }));
  const fills = ({ top, end }: { readonly top: number; readonly end: number }): boolean => top <= region.y + 1 && end >= bottom - 1;
  if (!movesSideways(scroller, inside) && !spans.some(fills)) return drag;
  const covers = spans.filter((span) => span.end > span.top && !fills(span)).toSorted((a, b) => a.top - b.top);
  if (!covers.some(({ top, end }) => drag.y >= top && drag.y <= end)) return drag;
  let free: { readonly top: number; readonly height: number } | undefined;
  let top = region.y;
  for (const cover of [...covers, { top: bottom, end: bottom }]) {
    const height = cover.top - top;
    if (height > (free?.height ?? 2 * DRAG_CLEARANCE)) free = { top, height };
    top = Math.max(top, cover.end);
  }
  return free === undefined ? drag : { ...drag, y: free.top + free.height / 2 };
}

export function startClear(drag: Drag, region: Rect, scroller: ProjectedNode, index: readonly ProjectedNode[]): Drag[] {
  const start = index[scroller.pos] === scroller ? scroller.pos : index.indexOf(scroller);
  if (start < 0) return [drag];
  const end = index[scroller.pos] === scroller ? scroller.subtreeEnd : (() => {
    let at = start + 1;
    while (at < index.length && isWithin(index[at] as ProjectedNode, scroller)) at += 1;
    return at;
  })();
  if (drag.dy === 0) return [besideNested(drag, region, scroller, index.slice(start + 1, end))];
  const isPart = ({ raw }: ProjectedNode): boolean => raw.rect.height < region.height / 2;
  const inFront = index.filter((entry, at) =>
    isPart(entry) && entry.raw.hittable && takesTouches(entry) && (at >= end || (BAR_KINDS.has(entry.kind) && !isWithin(entry, scroller))));
  const nested = index.slice(start + 1, end).filter((entry) => isPart(entry) && entry.kind !== HORIZONTAL_SCROLL_KIND && scrollBox(entry) !== undefined);
  let { y } = drag;
  for (;;) {
    const passed = y === drag.y ? inFront : [...inFront, ...nested];
    const cover = passed.find(({ raw }) => contains(raw.rect, { x: drag.x, y }))?.raw.rect;
    if (cover === undefined) break;
    y = drag.dy > 0 ? cover.y + cover.height + DRAG_CLEARANCE : cover.y - DRAG_CLEARANCE;
  }
  if (y === drag.y) return [drag];
  const room = drag.dy > 0 ? region.y + region.height - DRAG_CLEARANCE - y : y - region.y - DRAG_CLEARANCE;
  const moved = { ...drag, y };
  if (room >= Math.abs(drag.dy)) return [moved];
  const half = { ...moved, dy: drag.dy / 2 };
  return room >= Math.abs(half.dy) ? [half, half] : [drag];
}
