import type { CommittedActionName } from './action-names.ts';

export type SettleMode = 'raw' | 'after-change' | 'held-still';

export const HELD_STILL_MS = 1_000;

const FULL_CHANGE_WAIT_MS = 2_000;

const BRIEF_CHANGE_WAIT_MS = 500;

interface SettleAfter {
  readonly changeWaitMs?: number;
  readonly look: SettleMode;
}

export const SETTLE_AFTER: Record<CommittedActionName | 'tool', SettleAfter> = {
  tap: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  doubleTap: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  longPress: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  secondaryTap: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  hover: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  type: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'after-change' },
  typeSecret: { look: 'held-still' },
  press: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  select: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  check: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  drag: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  upload: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  scroll: { changeWaitMs: BRIEF_CHANGE_WAIT_MS, look: 'held-still' },
  scrollTo: { changeWaitMs: BRIEF_CHANGE_WAIT_MS, look: 'held-still' },
  scrollUntil: { changeWaitMs: BRIEF_CHANGE_WAIT_MS, look: 'held-still' },
  navigate: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  back: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  resize: { changeWaitMs: BRIEF_CHANGE_WAIT_MS, look: 'held-still' },
  switchTab: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  closeTab: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  tapAt: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  hoverAt: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  dragAt: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  swipeAt: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  typeText: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'after-change' },
  pressKey: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  dismissKeyboard: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  tool: { changeWaitMs: BRIEF_CHANGE_WAIT_MS, look: 'held-still' },
  focus: { changeWaitMs: BRIEF_CHANGE_WAIT_MS, look: 'held-still' },
  script: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
};

export const ACTION_CHANGE_WAIT_MS = FULL_CHANGE_WAIT_MS;
export const MAX_TARGETED_ACTION_MS = 15_000;
