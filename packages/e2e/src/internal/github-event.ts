/**
 * The pull request a GitHub Actions run is for, read from its event payload.
 * Only `pull_request` and `pull_request_target` runs check out the pull
 * request's code; an `issue_comment` on one runs on the default branch, so
 * it names none.
 */

import { readFile, stat } from 'node:fs/promises';
import { isRecord } from '@e2e-dev/core/lib/config/command';

/** The GitHub events whose payload carries the pull request the run is for. */
const PULL_REQUEST_EVENTS: ReadonlySet<string> = new Set(['pull_request', 'pull_request_target']);

/** An event payload larger than this is not read: GitHub's run to a few hundred kilobytes. */
const MAX_EVENT_BYTES = 8 * 1024 * 1024;

/**
 * The payload's `pull_request` object, or undefined outside a pull request
 * run. Never throws: a payload that is missing, too large, or not the shape
 * GitHub writes names none, and so does one `signal` cut short.
 */
export async function githubPullRequestPayload(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<Record<string, unknown> | undefined> {
  const eventPath = env['GITHUB_EVENT_PATH'];
  if (!PULL_REQUEST_EVENTS.has(env['GITHUB_EVENT_NAME'] ?? '') || eventPath === undefined || eventPath === '') return undefined;
  let payload: unknown;
  try {
    if ((await stat(eventPath)).size > MAX_EVENT_BYTES) return undefined;
    payload = JSON.parse(await readFile(eventPath, { encoding: 'utf8', ...(signal === undefined ? {} : { signal }) }));
  } catch {
    return undefined;
  }
  const pullRequest = isRecord(payload) ? payload['pull_request'] : undefined;
  return isRecord(pullRequest) ? pullRequest : undefined;
}
