/**
 * One tab of an attempt: a top-level browsing context with its keyboard and
 * mouse, and the node ids reads minted in it and in its frames. Ids live in
 * the page (`read-semantics.ts` stamps each element and keeps it in a
 * registry); the tab only remembers which browsing context, the tab's own
 * document or a frame's, holds each one.
 */

import { stale } from './errors.ts';
import { Keyboard, Mouse } from './input.ts';
import type { NodeOps } from './in-page/node-ops.ts';
import { pageCall, type PageLibrary } from './page-lib.ts';
import type { BidiConnection } from './protocol/connection.ts';

/** The id of every observation's root: the tab's document element, stable across reads and navigations. */
export const ROOT_ID = 'root';

/** Where one node lives: the browsing context whose document holds it, and its id in that document's registry. */
export interface NodeHome {
  readonly tab: Tab;
  readonly context: string;
  readonly pageId: string;
}

/** A frame's browsing context: the context its iframe element is in, and the selector that finds the element there. */
interface FrameLink {
  readonly parent: string;
  readonly selector: string;
}

export class Tab {
  readonly keyboard: Keyboard;
  readonly mouse: Mouse;
  /** Set once the browser says the tab closed. */
  closed = false;
  /** The page id of the document element the root id stands for, from the newest read. */
  rootPageId: string | undefined;
  private readonly homes = new Map<string, string>();
  private readonly frames = new Map<string, FrameLink>();
  private turn: Promise<unknown> = Promise.resolve();

  constructor(
    readonly connection: BidiConnection,
    readonly context: string,
  ) {
    this.keyboard = new Keyboard(connection, () => this.context);
    this.mouse = new Mouse(connection, () => this.context);
  }

  /** Runs `work` after every earlier piece of work on this tab: one gesture at a time. */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.turn.then(work, work);
    this.turn = run.catch(() => undefined);
    return run;
  }

  /** Runs one library entry in this tab's document. */
  call<K extends Exclude<keyof PageLibrary, 'read'>>(name: K, ...args: Parameters<PageLibrary[K]>): Promise<ReturnType<PageLibrary[K]>> {
    return pageCall(this.connection, this.context, name, ...args);
  }

  /** Records the browsing context a read found each id in. */
  remember(context: string, ids: readonly string[]): void {
    for (const id of ids) this.homes.set(id, context);
  }

  /** Records a frame's browsing context and how its iframe is found again. */
  linkFrame(child: string, parent: string, selector: string): void {
    this.frames.set(child, { parent, selector });
  }

  /** Whether an id was minted in this tab. */
  owns(id: string): boolean {
    return id === ROOT_ID || this.homes.has(id);
  }

  /** Where a node of this tab lives; stale when no read of this tab listed it. */
  home(id: string): NodeHome {
    if (id === ROOT_ID) {
      if (this.rootPageId === undefined) throw stale('the page has not been read yet');
      return { tab: this, context: this.context, pageId: this.rootPageId };
    }
    const context = this.homes.get(id);
    if (context === undefined) throw stale(`node ${id} is not in this tab`);
    return { tab: this, context, pageId: id };
  }

  /** Runs one node operation on a node of this tab. */
  op<K extends keyof NodeOps>(home: NodeHome, name: K, ...args: Parameters<NodeOps[K]>): Promise<ReturnType<NodeOps[K]>> {
    return pageCall(this.connection, home.context, 'op', home.pageId, name, args) as Promise<ReturnType<NodeOps[K]>>;
  }

  /**
   * Where a browsing context's viewport sits in the tab's: the sum of the
   * content boxes of the iframes between them, measured now. With `point`
   * (in the context's own viewport), `hit` says whether a click there reaches
   * every iframe on the way: each shown and uncovered. Undefined when a frame
   * on the way is gone.
   */
  async offsetOf(context: string, point?: { readonly x: number; readonly y: number }): Promise<{ x: number; y: number; hit: boolean } | undefined> {
    let x = 0;
    let y = 0;
    let hit = true;
    for (let at = context; at !== this.context; ) {
      const link = this.frames.get(at);
      if (link === undefined) return undefined;
      const box = await pageCall(this.connection, link.parent, 'frameBox', link.selector, ...(point === undefined ? [] : [point.x + x, point.y + y]));
      if (box === null) return undefined;
      hit &&= box.hit;
      x += box.x;
      y += box.y;
      at = link.parent;
    }
    return { x, y, hit };
  }

  /** Forgets every id: the tab's documents were replaced, or the tab closed. */
  forget(): void {
    this.homes.clear();
    this.frames.clear();
    this.rootPageId = undefined;
  }
}
