/**
 * The reason an agentic test added without a keyed run stays skipped. CI
 * replays committed recordings with --no-model. Remove the skip, run
 * the scenario with a keyed `test:agent` run and commit its recordings
 * in the same pull request. Tag tests needing a live judgment with LIVE.
 */
export const UNRECORDED =
  'not run with a model yet: remove this skip, pass it in a keyed test:agent run, and commit the recordings of its act steps, if it has any';

/**
 * Mark judgments, gaps and intentional failures that need a live model.
 * CI runs everything else first with --no-model, then these tests alone.
 */
export const LIVE = 'live';
