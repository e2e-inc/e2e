/**
 * Differential check of the BiDi engine's semantic tree against Chrome's own
 * accessibility tree, on the engine's pinned Chromium. Every node the engine
 * reports is tagged in the DOM, then looked up in Chrome's tree, which the
 * check reads over chromium-bidi's CDP passthrough (`goog:cdp.*`); every
 * interactive node Chrome exposes that the engine left out is reported too.
 *
 * The web engine's check (`packages/web/tests/crosscheck/`) also asks
 * Playwright's `getByRole`; this one has no Playwright, so Chrome is its only
 * oracle. The policies below are the web check's, which reads the same
 * in-page reader (`@e2e-dev/dom`), minus the Playwright-only ones.
 *
 * The result is a list of disagreements keyed without node ids, so a list
 * can be committed as the expected state of a page and diffed on the next
 * run (`expectations.ts`).
 */

import type { SemanticNode } from '@e2e-dev/core/engine';
import { CLOSED_SHADOW_ROOTS_KEY, REGISTRY_KEY } from '@e2e-dev/dom';
import type { BidiConnection } from '../../src/protocol/connection.ts';
import { observeTab } from '../../src/read.ts';
import type { Tab } from '../../src/tab.ts';

/** One field on which the engine and Chrome read a node differently. */
export interface Disagreement {
  readonly oracle: 'chrome';
  /** `role`, `name`, a state name, `level`, `missing` (Chrome has the node, the engine does not), or `unknown` (the other way). */
  readonly field: string;
  readonly ours: string;
  readonly theirs: string;
  /** `role "name"` as the engine reads it, or as Chrome does for a node the engine left out. */
  readonly node: string;
}

export interface CrossCheckResult {
  /** Engine nodes compared against Chrome; zero means the page checked nothing. */
  readonly compared: number;
  readonly disagreements: readonly Disagreement[];
}

/** Engine roles never compared: structure and text the tree keeps for the model, with no ARIA counterpart. */
const STRUCTURAL_ROLES = new Set(['document', 'text', 'generic', 'none', 'presentation']);

/*
 * Deliberate differences, the web check's (see its file for each reason in
 * full), kept here so `expected.txt` lists only what nobody has decided yet.
 */

/** Roles the tree names from content where Chrome leaves them unnamed (`NAME_FROM_CONTENT_ROLES` in `@e2e-dev/dom`). */
const ENGINE_NAMED_ROLES = new Set(['listitem', 'status', 'alert']);

/** Roles accname names (a row from content, a figure by its figcaption) where Chrome's tree leaves the name empty. */
const CHROME_UNNAMED_ROLES = new Set(['row', 'figure']);

/** Chrome's own role names where the vocabulary uses ARIA's, or where ARIA has none. */
const CHROME_ROLES: Readonly<Record<string, readonly string[]>> = {
  image: ['image'],
  iframe: ['Iframe'],
  textbox: ['textbox', 'Date', 'DateTime', 'InputTime', 'ColorWell'],
};

/** Engine roles Chrome may ignore: a row group keeps a table's controls in their section. */
const CHROME_IGNORES = new Set(['rowgroup']);

/** Engine roles with no Chrome counterpart: `box` is a visible empty element the tree lists so a drag or a click has something to aim at. */
const ENGINE_ONLY_ROLES = new Set(['box']);

/** An unnamed inline svg, which Chrome's tree ignores or leaves out and the tree lists, as Playwright's aria snapshot does. */
function isUnnamedSvg(node: SemanticNode, facts: ElementFacts): boolean {
  return facts.svgRoot && node.role === 'image' && (node.name ?? '') === '';
}

/** Chrome roles the engine is expected to report whenever Chrome exposes them. */
const INTERACTIVE_CHROME_ROLES = new Set([
  'button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'switch', 'combobox', 'listbox', 'option',
  'slider', 'spinbutton', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem',
]);

/** Icon-font glyphs, private-use code points, which the tree drops from a name; removed from Chrome's name before it is compared. */
const ICON_GLYPHS = /\p{Co}/gu;

/** The ARIA states compared, as Chrome's AX property names. */
const STATES = ['checked', 'disabled', 'expanded', 'selected', 'pressed'] as const;

/** The attribute each read element carries its node id in. */
const MARKER = 'data-e2e-crosscheck';

/** Monotonic id floor across repeated checks so a second check on the same tab never reuses an id. */
let nextCheckId = 1;

/** Where an element sits, for the policies above and the oracle's reach. */
interface ElementFacts {
  /** Chrome's tree of the top page does not reach into a child frame's document from here. */
  readonly inChildFrame: boolean;
  /** An editor's host, which the tree reads as the `textbox` it is. Chrome calls it `generic`. */
  readonly editingHost: boolean;
  /** An inline `<svg>`, which Chrome ignores unless something names it. */
  readonly svgRoot: boolean;
}

/** The fields of CDP's `Accessibility.AXNode` the check reads. */
interface AXNode {
  readonly ignored: boolean;
  readonly role?: { readonly value?: unknown };
  readonly name?: { readonly value?: unknown };
  readonly properties?: readonly { readonly name: string; readonly value: { readonly value?: unknown } }[];
  readonly backendDOMNodeId?: number;
}

function flatten(node: SemanticNode, out: SemanticNode[] = []): SemanticNode[] {
  out.push(node);
  for (const child of node.children ?? []) flatten(child, out);
  return out;
}

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function describe(role: string, name: string): string {
  return `${role} ${JSON.stringify(name)}`;
}

/** The connection's `send` for the `goog:cdp.*` commands chromium-bidi adds, which the BiDi protocol types do not list. */
function sendRaw(connection: BidiConnection): (method: string, params: object) => Promise<Record<string, unknown>> {
  return connection.send.bind(connection) as unknown as (method: string, params: object) => Promise<Record<string, unknown>>;
}

/** Sends one CDP command to the tab's target through chromium-bidi and resolves with CDP's result. */
async function cdp(connection: BidiConnection, session: string, method: string, params: object = {}): Promise<Record<string, unknown>> {
  const answer = await sendRaw(connection)('goog:cdp.sendCommand', { method, params, session });
  return (answer['result'] ?? {}) as Record<string, unknown>;
}

/** Reads the tab through the engine's own reader and tags every element it listed in the tab's document with its node id. */
async function captureTagged(tab: Tab): Promise<{ nodes: SemanticNode[]; facts: Map<string, ElementFacts> }> {
  const prepared = await tab.connection.send('script.callFunction', {
    functionDeclaration: `() => {
      const marker = ${JSON.stringify(MARKER)};
      const closed = globalThis[Symbol.for(${JSON.stringify(CLOSED_SHADOW_ROOTS_KEY)})];
      const clear = (root) => {
        if (root === null || root === undefined) return;
        for (const el of root.querySelectorAll('*')) {
          if (el.hasAttribute(marker)) el.removeAttribute(marker);
          if (el.shadowRoot !== null) clear(el.shadowRoot);
          const closedRoot = closed?.get(el);
          if (closedRoot !== undefined) clear(closedRoot);
        }
      };
      clear(document);
      const registry = globalThis[Symbol.for(${JSON.stringify(REGISTRY_KEY)})];
      let max = 0;
      if (registry !== undefined) {
        for (const id of registry.keys()) {
          if (id.startsWith('n')) {
            const n = Number(id.slice(1));
            if (Number.isSafeInteger(n) && n > max) max = n;
          }
        }
      }
      return max + 1;
    }`,
    target: { context: tab.context },
    awaitPromise: false,
    resultOwnership: 'none',
  });
  if (prepared.type === 'success' && prepared.result.type === 'number' && typeof prepared.result.value === 'number' && prepared.result.value > nextCheckId) {
    nextCheckId = prepared.result.value;
  }
  const snapshot = await observeTab(
    tab,
    {
      testIdAttribute: 'data-testid',
      site: undefined,
      reserveIds: (count) => {
        const first = nextCheckId;
        nextCheckId += count;
        return first;
      },
    },
    Date.now() + 30_000,
  );
  const nodes = flatten(snapshot.root);
  const facts = new Map<string, ElementFacts>();
  const own: [string, string][] = [];
  for (const node of nodes) {
    const home = tab.home(node.ref.id);
    if (home.context === tab.context) own.push([node.ref.id, home.pageId]);
    else facts.set(node.ref.id, { inChildFrame: true, editingHost: false, svgRoot: false });
  }
  const answer = await tab.connection.send('script.callFunction', {
    functionDeclaration: `(json) => {
      const registry = globalThis[Symbol.for(${JSON.stringify(REGISTRY_KEY)})];
      const facts = {};
      for (const [id, pageId] of JSON.parse(json)) {
        const el = registry?.get(pageId)?.deref();
        if (el === undefined) continue;
        el.setAttribute(${JSON.stringify(MARKER)}, id);
        facts[id] = { inChildFrame: false, editingHost: el instanceof HTMLElement && el.isContentEditable, svgRoot: el instanceof SVGSVGElement };
      }
      return JSON.stringify(facts);
    }`,
    arguments: [{ type: 'string', value: JSON.stringify(own) }],
    target: { context: tab.context },
    awaitPromise: false,
    resultOwnership: 'none',
  });
  if (answer.type !== 'success' || answer.result.type !== 'string') throw new Error(`tagging the read elements failed: ${JSON.stringify(answer)}`);
  for (const [id, fact] of Object.entries(JSON.parse(answer.result.value) as Record<string, ElementFacts>)) facts.set(id, fact);
  return { nodes, facts };
}

/** Chrome's AX node for every tagged element, and the AX nodes whose element carries no tag. */
async function chromeTree(tab: Tab): Promise<{ byId: Map<string, AXNode>; untagged: AXNode[] }> {
  const { session } = await sendRaw(tab.connection)('goog:cdp.getSession', { context: tab.context });
  if (typeof session !== 'string') throw new Error('chromium-bidi gave the tab no CDP session');
  await cdp(tab.connection, session, 'DOM.enable');
  await cdp(tab.connection, session, 'Accessibility.enable');
  const { nodes } = (await cdp(tab.connection, session, 'Accessibility.getFullAXTree')) as { nodes: readonly AXNode[] };
  const byId = new Map<string, AXNode>();
  const untagged: AXNode[] = [];
  for (const node of nodes) {
    if (node.backendDOMNodeId === undefined) continue;
    const { object } = (await cdp(tab.connection, session, 'DOM.resolveNode', { backendNodeId: node.backendDOMNodeId })) as { object: { objectId?: string } };
    if (object.objectId === undefined) continue;
    const { result } = (await cdp(tab.connection, session, 'Runtime.callFunctionOn', {
      objectId: object.objectId,
      // A node inside a form control's own shadow tree (a date input's day
      // field) is the browser's, not the page's: reported as tagged with no
      // id so it never counts as missing.
      functionDeclaration: `function () {
        let node = this;
        while (node !== null && !(node instanceof ShadowRoot)) node = node.parentNode;
        if (node !== null && node.host.matches('input, select, textarea, video, audio')) return '';
        return this.nodeType === 1 ? this.getAttribute(${JSON.stringify(MARKER)}) : null;
      }`,
      returnByValue: true,
    })) as { result: { value?: unknown } };
    if (typeof result.value !== 'string') untagged.push(node);
    else if (result.value !== '') byId.set(result.value, node);
  }
  return { byId, untagged };
}

function property(node: AXNode, name: string): unknown {
  return node.properties?.find((entry) => entry.name === name)?.value.value;
}

/** A state as a comparable string: Chrome reports `true`, `false`, `mixed`, or leaves it out for `false`. */
function chromeState(node: AXNode, state: (typeof STATES)[number]): string {
  const value = property(node, state);
  return value === undefined ? 'false' : String(value);
}

function compareWithChrome(node: SemanticNode, ax: AXNode, facts: ElementFacts, into: Disagreement[]): void {
  const role = node.role!;
  const ours = node.name ?? '';
  const label = describe(role, ours);
  const chromeRole = String(ax.role?.value ?? '');
  if (ENGINE_ONLY_ROLES.has(role) || (role === 'textbox' && facts.editingHost)) return;
  if (ax.ignored) {
    if (!CHROME_IGNORES.has(role)) into.push({ oracle: 'chrome', field: 'role', ours: role, theirs: `ignored (${chromeRole})`, node: label });
    return;
  }
  const accepted = CHROME_ROLES[role] ?? [role];
  if (!accepted.includes(chromeRole)) into.push({ oracle: 'chrome', field: 'role', ours: role, theirs: chromeRole, node: label });
  const theirs = normalize(String(ax.name?.value ?? '').replace(ICON_GLYPHS, ' '));
  const cut = ours.length >= 250 && theirs.startsWith(ours.slice(0, 200));
  const unnamedByChrome = theirs === '' && (ENGINE_NAMED_ROLES.has(role) || CHROME_UNNAMED_ROLES.has(role));
  if (normalize(ours) !== theirs && !cut && !unnamedByChrome) into.push({ oracle: 'chrome', field: 'name', ours, theirs, node: label });
  for (const state of STATES) {
    const chrome = chromeState(ax, state);
    const engine = String(node.states?.[state] === true);
    // The engine has no `mixed`; a mixed control reads as not checked.
    if ((chrome === 'mixed' ? 'false' : chrome) !== engine) into.push({ oracle: 'chrome', field: state, ours: engine, theirs: chrome, node: label });
  }
  const level = property(ax, 'level');
  if (role === 'heading' && level !== undefined && Number(level) !== node.level) {
    into.push({ oracle: 'chrome', field: 'level', ours: String(node.level), theirs: String(level), node: label });
  }
}

/** Cross-checks the tab's page as it is now; the page keeps the marker attributes afterwards. */
export async function crossCheck(tab: Tab): Promise<CrossCheckResult> {
  const { nodes, facts } = await captureTagged(tab);
  const chrome = await chromeTree(tab);
  const disagreements: Disagreement[] = [];
  let compared = 0;
  for (const node of nodes) {
    const fact = facts.get(node.ref.id);
    if (node.role === undefined || STRUCTURAL_ROLES.has(node.role) || fact === undefined || fact.inChildFrame) continue;
    if (isUnnamedSvg(node, fact)) continue;
    compared += 1;
    const ax = chrome.byId.get(node.ref.id);
    if (ax === undefined) disagreements.push({ oracle: 'chrome', field: 'unknown', ours: node.role, theirs: 'no AX node', node: describe(node.role, node.name ?? '') });
    else compareWithChrome(node, ax, fact, disagreements);
  }
  for (const ax of chrome.untagged) {
    const role = String(ax.role?.value ?? '');
    if (ax.ignored || !INTERACTIVE_CHROME_ROLES.has(role)) continue;
    disagreements.push({ oracle: 'chrome', field: 'missing', ours: 'no node', theirs: role, node: describe(role, normalize(String(ax.name?.value ?? ''))) });
  }
  return { compared, disagreements };
}
