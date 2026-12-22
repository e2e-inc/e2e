import { asEngineError, isE2EError } from '../internal/errors.ts';
import { FIRST_SCREEN, type EngineCall, type NodeRef } from './contract.ts';
import type { EngineScreen, EngineScreenList } from './index.ts';
import type { SessionCall } from './surface.ts';

const identities = new WeakMap<EngineScreen, object>();

function sessionWindow({ id, title, location }: EngineScreen, identity: object): EngineScreen {
  const listed = location === undefined ? { id, title } : { id, title, location };
  identities.set(listed, identity);
  return listed;
}

export function windowIdentity(listed: EngineScreen): object {
  return identities.get(listed) ?? listed;
}

const ACTIVE_SCREEN = Symbol('active screen');
type ScreenKey = string | typeof ACTIVE_SCREEN;

interface ScreenMemory {
  identity: object;
  readonly firstListing: number;
  confirmed: number;
  root: NodeRef | undefined;
  readonly located: Map<string, string>;
}

type ReadScreens = (operation: SessionCall) => Promise<EngineScreenList>;

export class WindowStore {
  private readonly readScreens: ReadScreens;
  private readonly listForCleanup: ReadScreens;
  private readonly checkScreen: (screen: EngineScreen) => EngineScreen;
  private readonly memories = new Map<ScreenKey, ScreenMemory>();
  private readonly byId = new Map<string, WeakRef<object>>();
  private readonly collected = new FinalizationRegistry<string>((id) => {
    if (this.byId.get(id)?.deref() === undefined) this.byId.delete(id);
  });
  private readonly outstanding = new WeakMap<NodeRef, Map<string, string>>();
  private readonly omitted = new Map<string, WeakRef<Map<string, string>>>();
  private readonly released = new FinalizationRegistry<string>((id) => {
    if (this.omitted.get(id)?.deref() === undefined) this.omitted.delete(id);
  });
  private readonly pending = new Set<Set<string>>();
  private issued = 0;
  private latest = 0;
  private observedThrough = 0;
  private closedThrough = 0;
  private readonly unconfirmed = new Set<string>();
  private opening = 0;
  private completedOpens = 0;
  private primary: string | undefined;
  private refresh: AbortController | undefined;

  constructor(readScreens: ReadScreens, listForCleanup: ReadScreens, checkScreen: (screen: EngineScreen) => EngineScreen) {
    this.readScreens = readScreens;
    this.listForCleanup = listForCleanup;
    this.checkScreen = checkScreen;
  }

  memory(operation: EngineCall): ScreenMemory {
    return this.remember(operation.screenId ?? ACTIVE_SCREEN);
  }

  root(operation: EngineCall): NodeRef | undefined {
    return this.memories.get(operation.screenId ?? ACTIVE_SCREEN)?.root;
  }

  record(located: Map<string, string>, ref: NodeRef): void {
    this.outstanding.set(ref, located);
    located.delete(ref.id);
    located.set(ref.id, ref.revision);
  }

  revision(operation: EngineCall, nodeId: string): string | undefined {
    const id = operation.screenId ?? ACTIVE_SCREEN;
    const located = this.memories.get(id)?.located ?? (id === ACTIVE_SCREEN ? undefined : this.omitted.get(id)?.deref());
    return located?.get(nodeId);
  }

  private identity(id: string, memory?: ScreenMemory): object {
    let identity = this.byId.get(id)?.deref();
    if (identity === undefined) {
      identity = memory?.identity ?? {};
      this.byId.set(id, new WeakRef(identity));
      this.collected.register(identity, id);
    }
    if (memory !== undefined) memory.identity = identity;
    return identity;
  }

  private remember(id: ScreenKey): ScreenMemory {
    let held = this.memories.get(id);
    if (held === undefined) {
      const located = id === ACTIVE_SCREEN ? undefined : this.omitted.get(id)?.deref();
      held = { identity: {}, firstListing: this.issued + 1, confirmed: 0, root: undefined, located: located ?? new Map<string, string>() };
      this.memories.set(id, held);
    }
    return held;
  }

  async close(id: string, operation: EngineCall, by: 'id' | 'index', run: () => Promise<void>): Promise<void> {
    const primary = this.primary;
    const startedMs = Date.now();
    try {
      await run();
    } catch (error) {
      if (by === 'index') this.checkAfterFailure(operation, startedMs);
      throw error;
    }
    this.forget(id);
    if (id !== FIRST_SCREEN) return;
    if (primary !== undefined && primary === this.primary) this.forget(primary);
    else this.reconcile(operation, startedMs);
  }

  private forget(id: string, reason: 'closed' | 'missing' = 'closed'): void {
    const located = this.memories.get(id)?.located;
    if (reason === 'closed') {
      this.omitted.delete(id);
      for (const closed of this.pending) closed.add(id);
    } else {
      this.observedThrough = this.issued;
      if (located?.size && this.omitted.get(id)?.deref() !== located) {
        this.omitted.set(id, new WeakRef(located));
        this.released.register(located, id);
      }
    }
    this.unconfirmed.delete(id);
    this.memories.delete(id);
    if (this.primary === id) this.primary = undefined;
  }

  private retire(ids: Iterable<ScreenKey>): void {
    this.latest = this.issued;
    this.observedThrough = this.issued;
    this.refresh?.abort();
    for (const id of ids) {
      if (id !== ACTIVE_SCREEN && id !== FIRST_SCREEN) this.forget(id);
    }
  }

  clear(): void {
    this.closedThrough = this.issued;
    this.omitted.clear();
    this.retire(this.memories.keys());
  }

  private finishOpen(refused: boolean): void {
    this.opening--;
    if (refused) {
      if (this.opening > 0) return;
      for (const id of this.unconfirmed) this.forget(id);
    } else {
      this.closedThrough = 0;
      this.completedOpens++;
      this.unconfirmed.clear();
    }
  }

  async changeApp(operation: EngineCall, change: 'open' | 'launch' | 'restart' | 'close', run: () => Promise<void>): Promise<void> {
    const completed = this.completedOpens;
    const previous = change === 'open' ? [] : [...this.memories.keys()];
    const known = this.unconfirmed.size > 0 || previous.some((id) => id !== ACTIVE_SCREEN && id !== FIRST_SCREEN);
    if (change !== 'close') this.opening++;
    let refused = false;
    const inFlight = this.pending.size !== 0;
    const before = this.issued;
    const startedMs = Date.now();
    try {
      await run();
      if (change === 'open' && this.unconfirmed.size > 0) this.reconcile(operation, startedMs);
    } catch (error) {
      refused = (isE2EError(error) ? error.code : asEngineError(error)?.code) === 'UNSUPPORTED_CAPABILITY';
      if (change === 'restart' || change === 'launch') refused = false;
      if (refused) throw error;
      if (inFlight || before !== this.issued || known) {
        this.checkAfterFailure(operation, startedMs);
      }
      throw error;
    } finally {
      if (change !== 'close') this.finishOpen(refused);
    }
    if (change === 'open') return;
    if (change === 'launch') {
      this.observedThrough = this.issued;
      if (known || inFlight || before !== this.issued) this.reconcile(operation, startedMs);
      return;
    }
    if (change === 'close' && this.opening === 0 && this.completedOpens === completed) return this.clear();
    if (change === 'close' && this.completedOpens === completed) this.closedThrough = this.issued;
    if (change === 'restart') this.primary = undefined;
    this.retire(change === 'close' ? previous : []);
    if (inFlight || before !== this.issued || (change === 'restart' && known)) this.reconcile(operation, startedMs);
  }

  private identify(screen: EngineScreen, closed: Set<string>, sequence: number): EngineScreen {
    const { id } = this.checkScreen(screen);
    const live = sequence > this.closedThrough && !closed.has(id);
    if (live) {
      this.unconfirmed.delete(id);
    } else if (this.opening > 0 && !closed.has(id)) {
      if (!this.memories.has(id)) this.unconfirmed.add(id);
    } else {
      return sessionWindow(screen, this.identity(id));
    }
    const memory = this.remember(id);
    if (live) memory.confirmed = Math.max(memory.confirmed, sequence);
    return sessionWindow(screen, this.identity(id, memory));
  }

  async open(operation: EngineCall, create: () => Promise<EngineScreen>): Promise<EngineScreen> {
    const inFlight = this.pending.size !== 0;
    const sequence = ++this.issued;
    const closed = new Set<string>();
    this.pending.add(closed);
    const startedMs = Date.now();
    try {
      const opened = this.identify(await create(), closed, sequence);
      if (sequence <= this.observedThrough && sequence > this.closedThrough && !closed.has(opened.id)) this.reconcile(operation, startedMs);
      return opened;
    } catch (error) {
      if (inFlight || sequence !== this.issued) this.checkAfterFailure(operation, startedMs);
      throw error;
    } finally {
      this.pending.delete(closed);
    }
  }

  private retireMissing(sequence: number, screens: readonly EngineScreen[]): boolean {
    const present = new Set(screens.map((screen) => screen.id));
    let uncertain = false;
    for (const [key, remembered] of this.memories) {
      if (key === ACTIVE_SCREEN || key === FIRST_SCREEN || present.has(key)) continue;
      if (remembered.firstListing > sequence) uncertain = true;
      else if (remembered.confirmed < sequence) this.forget(key, 'missing');
    }
    return uncertain;
  }

  async list(operation: SessionCall, order: 'engine' | 'primary'): Promise<EngineScreenList> {
    const sequence = ++this.issued;
    const closed = new Set<string>();
    this.pending.add(closed);
    const startedMs = Date.now();
    try {
      const { screens, primaryId, activeId } = await this.readScreens(operation);
      const overlapping = sequence <= this.observedThrough;
      const discovered = overlapping && screens.some(({ id }) => !closed.has(id) && !this.memories.has(id));
      const listed = screens.map((screen) => this.identify(screen, closed, sequence));
      if (sequence > this.latest) {
        this.latest = sequence;
        this.primary = primaryId !== undefined && !closed.has(primaryId) ? primaryId : undefined;
        if (this.primary === undefined || !listed.some((screen) => screen.id === this.primary)) {
          const pinned = this.memories.get(FIRST_SCREEN);
          if (pinned !== undefined) pinned.root = undefined;
        }
      }
      if (sequence > this.closedThrough) {
        this.observedThrough = this.issued;
        if (this.retireMissing(sequence, listed) || discovered) this.reconcile(operation, startedMs);
      }
      const first = order === 'primary' ? listed.findIndex((screen) => screen.id === primaryId) : -1;
      if (first > 0) listed.unshift(...listed.splice(first, 1));
      return { screens: listed, primaryId, activeId };
    } finally {
      this.pending.delete(closed);
    }
  }

  private checkAfterFailure(operation: EngineCall, startedMs: number): void {
    this.observedThrough = this.issued;
    this.reconcile(operation, startedMs);
  }

  private reconcile(operation: EngineCall, startedMs: number): void {
    const timeoutMs = operation.timeoutMs - (Date.now() - startedMs);
    if (timeoutMs <= 0 || operation.signal.aborted) return;
    this.refresh?.abort();
    this.refresh = new AbortController();
    const signal = AbortSignal.any([operation.signal, this.refresh.signal]);
    const sequence = ++this.issued;
    const { screenId: _screen, ...unbound } = operation;
    void this.listForCleanup({ ...unbound, signal, timeoutMs, diagnostic: true }).then(({ screens }) => {
      if (!signal.aborted && sequence > this.latest) this.retireMissing(sequence, screens);
    }).catch(() => undefined);
  }
}
