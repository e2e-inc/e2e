/**
 * Reading a window and finding nodes in it: one in-page read of the window's
 * document by the reader the web engines use (`@e2e-dev/dom`), built into the
 * contract's tree by the same projection. `observe` reads the observation
 * projection; `locate` reads every element with the single-node projection,
 * queries the expression's selectors in the same pass, and resolves the
 * expression over that tree with core's resolver.
 */

import {
  expressionSelectors,
  OBSERVED_NAME_LIMIT,
  OBSERVED_TEXT_LIMIT,
  resolveExpression,
  TestError,
  type EngineSnapshot,
  type LocatorExpression,
  type SemanticNode,
} from '@e2e-dev/core/engine';
import { assembleTree, SECURE_FIELD_SELECTOR } from '@e2e-dev/dom';
import type { DevTools, PageRead } from './devtools.ts';
import { stale } from './errors.ts';
import { nodeId, ROOT_ID, type AppWindow } from './windows.ts';

/** The most nodes one observation lists, as the web engines cap it. */
const MAX_OBSERVED_NODES = 3_000;
/** The most elements one locate reads. */
const MAX_LOCATE_NODES = 50_000;

/** `tree` is the observation for a model; `all` is every element as a locator reads it. */
export type ReadMode = 'tree' | 'all';

/** One window's read: its document as the reader answered it, built into the tree. */
export interface WindowRead {
  readonly window: AppWindow;
  /** Which of the page's documents was read. */
  readonly generation: number;
  readonly root: SemanticNode;
  readonly truncated: boolean;
  readonly url: string;
  readonly viewport: { readonly width: number; readonly height: number };
  /** The node ids each selector matched, by selector, in document order. */
  readonly selected: ReadonlyMap<string, readonly string[]>;
}

/** What a read needs beside the window itself. */
export interface ReadContext {
  readonly testIdAttribute: string;
  /** The app's open windows, for the snapshot's tabs. */
  readonly open: readonly AppWindow[];
}

/** Reads the window's document once, and queries `selectors` in the same pass. */
export async function readWindow(devtools: DevTools, window: AppWindow, mode: ReadMode, context: ReadContext, selectors: readonly string[] = []): Promise<WindowRead> {
  const { page } = window;
  const { generation } = page;
  const budget = mode === 'tree' ? MAX_OBSERVED_NODES : MAX_LOCATE_NODES;
  const idSeed = page.reserveIds(budget);
  const answer: PageRead = await inDocument(window, generation, () =>
    devtools.read(
      page,
      {
        testIdAttribute: context.testIdAttribute,
        secureFieldSelector: SECURE_FIELD_SELECTOR,
        mode: mode === 'tree' ? { kind: 'tree', maxNodes: budget, idSeed, nameLimit: OBSERVED_NAME_LIMIT, textLimit: OBSERVED_TEXT_LIMIT } : { kind: 'all', maxNodes: budget, idSeed },
      },
      selectors,
    ),
  );
  const invalid = Object.entries(answer.invalid)[0];
  if (invalid !== undefined) throw new TestError('INVALID_LOCATOR', `${JSON.stringify(invalid[0])} is not a CSS selector: ${invalid[1]}`);
  const { nodes } = answer;
  if (!Array.isArray(answer.ids) || answer.ids.length !== nodes.length || nodes.length === 0) throw stale('the window has no document yet');
  // The document's element is the observation root, under the id every window's root has.
  const rootPageId = answer.ids[0];
  const idOf = (id: string): string => (id === rootPageId ? ROOT_ID : nodeId(window, generation, id));
  const tree = assembleTree(nodes, answer.ids.map(idOf), [], new Map());
  return {
    window,
    generation,
    // The window is known by its title, which the document's element does not carry.
    root: answer.title === '' ? tree : { ...tree, name: answer.title.slice(0, mode === 'tree' ? OBSERVED_NAME_LIMIT : undefined) },
    truncated: answer.truncated,
    url: page.url(),
    viewport: answer.viewport,
    selected: new Map(Object.entries(answer.selected).map(([selector, ids]) => [selector, ids.map(idOf)])),
  };
}

/**
 * Runs a read that belongs to one document of the window, the one of
 * `generation`. A navigation under it makes the read stale whether it then
 * answers, with parts of two documents, or fails, in whatever way the
 * document going away made it fail: the caller reads again.
 */
export async function inDocument<T>(window: AppWindow, generation: number, read: () => Promise<T>): Promise<T> {
  const moved = (): boolean => window.page.generation !== generation;
  let result: T;
  try {
    result = await read();
  } catch (cause) {
    if (moved()) throw stale('the window loaded another document while it was read', cause);
    throw cause;
  }
  if (moved()) throw stale('the window loaded another document while it was read');
  return result;
}

/** A read as the snapshot the harness receives. */
export function snapshotOf(read: WindowRead, context: ReadContext): EngineSnapshot {
  const active = context.open.indexOf(read.window);
  return {
    location: read.url,
    root: read.root,
    viewport: read.viewport,
    ...(read.truncated ? { truncated: true } : {}),
    ...(context.open.length > 1 && active >= 0 ? { tabs: { count: context.open.length, active } } : {}),
  };
}

/**
 * Resolves a locator expression in a window: every element read once, every
 * selector of the expression queried in the same pass, and core's resolver
 * answering over that tree. `read` is the read it resolved in, for the trace.
 */
export async function locateIn(devtools: DevTools, window: AppWindow, expression: LocatorExpression, context: ReadContext): Promise<{ readonly nodes: readonly SemanticNode[]; readonly read: WindowRead }> {
  const read = await readWindow(devtools, window, 'all', context, expressionSelectors(expression));
  const nodes = resolveExpression(expression, [read.root], {
    // The tree carries every element's text, so a text query reads it alone, as web() does.
    textQuery: 'text',
    selector: (selector, candidates) => {
      const order = new Map((read.selected.get(selector) ?? []).map((id, index) => [id, index]));
      return candidates.filter((node) => order.has(node.ref.id)).toSorted((a, b) => order.get(a.ref.id)! - order.get(b.ref.id)!);
    },
  });
  // A read cut at its node cap can leave the one match out: no match is not proof of absence, so the locator reads again until its deadline.
  if (read.truncated && nodes.length === 0) throw stale(`the window was read only in part (more than ${MAX_LOCATE_NODES} elements), so no match does not show the element is absent`);
  return { nodes, read };
}
