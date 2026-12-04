/**
 * Which CI job ran the tests, for the report and `run-started`, read from the
 * variables each provider sets. The jobs of one CI run share `runId`, so a
 * reader can group a matrix's shards before `e2e merge-reports` runs. A
 * rerun of only the failed jobs raises `attempt` on those alone, so a reader
 * takes the newest attempt of each shard. Best-effort: a provider this does
 * not know, or a job missing its run id, is no CI job, never an error.
 */

import { githubPullRequestPayload } from './github-event.ts';

export interface CiJob {
  /** The CI service: `github-actions`, `gitlab`, `circleci`, or `buildkite`. */
  readonly provider: CiProvider;
  /** The CI run the jobs of one pipeline share: a workflow run, pipeline, workflow, or build id. A CircleCI rerun starts a new workflow. */
  readonly runId: string;
  /** Which attempt of the run this is, from 1, on GitHub Actions. A rerun of failed jobs raises it on those jobs only. */
  readonly attempt?: number;
  /** The job's name in the pipeline. */
  readonly job?: string;
  /** The CI page of the run. */
  readonly url?: string;
  /** The pull or merge request the run is for. */
  readonly pullRequest?: number;
}

type CiProvider = 'github-actions' | 'gitlab' | 'circleci' | 'buildkite';

/** The CI job of this process, or undefined outside a provider it knows. */
export async function detectCiJob(env: NodeJS.ProcessEnv): Promise<CiJob | undefined> {
  const value = (name: string): string | undefined => {
    const raw = env[name]?.trim();
    return raw === undefined || raw === '' ? undefined : raw;
  };
  if (value('GITHUB_ACTIONS') === 'true') return githubActions(value, env);
  if (value('GITLAB_CI') === 'true') {
    return ciJob('gitlab', value('CI_PIPELINE_ID'), {
      job: value('CI_JOB_NAME'),
      url: value('CI_PIPELINE_URL'),
      pullRequest: positiveInt(value('CI_MERGE_REQUEST_IID')),
    });
  }
  if (value('CIRCLECI') === 'true') {
    const workflow = value('CIRCLE_WORKFLOW_ID');
    return ciJob('circleci', workflow, {
      job: value('CIRCLE_JOB'),
      url: workflow === undefined ? undefined : `https://app.circleci.com/pipelines/workflows/${workflow}`,
      pullRequest: pullFromUrl(value('CIRCLE_PULL_REQUEST')),
    });
  }
  if (value('BUILDKITE') === 'true') {
    return ciJob('buildkite', value('BUILDKITE_BUILD_ID'), {
      job: value('BUILDKITE_LABEL') ?? value('BUILDKITE_STEP_KEY'),
      url: value('BUILDKITE_BUILD_URL'),
      pullRequest: positiveInt(value('BUILDKITE_PULL_REQUEST')),
    });
  }
  return undefined;
}

type Read = (name: string) => string | undefined;

async function githubActions(value: Read, env: NodeJS.ProcessEnv): Promise<CiJob | undefined> {
  const runId = value('GITHUB_RUN_ID');
  const repository = value('GITHUB_REPOSITORY');
  const server = (value('GITHUB_SERVER_URL') ?? 'https://github.com').replace(/\/+$/, '');
  return ciJob('github-actions', runId, {
    attempt: positiveInt(value('GITHUB_RUN_ATTEMPT')),
    job: value('GITHUB_JOB'),
    url: runId === undefined || repository === undefined ? undefined : `${server}/${repository}/actions/runs/${runId}`,
    pullRequest: pullNumber((await githubPullRequestPayload(env))?.['number']) ?? pullFromRef(value('GITHUB_REF')),
  });
}

/** Fields a provider may not set; each is left out of the job when undefined. */
type OptionalFields = { readonly [Key in Exclude<keyof CiJob, 'provider' | 'runId'>]?: CiJob[Key] | undefined };

function ciJob(provider: CiProvider, runId: string | undefined, fields: OptionalFields): CiJob | undefined {
  if (runId === undefined) return undefined;
  const { attempt, job: name, url, pullRequest } = fields;
  return {
    provider,
    runId,
    ...(attempt === undefined ? {} : { attempt }),
    ...(name === undefined ? {} : { job: name }),
    ...(url === undefined ? {} : { url }),
    ...(pullRequest === undefined ? {} : { pullRequest }),
  };
}

function positiveInt(text: string | undefined): number | undefined {
  if (text === undefined || !/^\d+$/.test(text)) return undefined;
  const number = Number(text);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

/** The number at the end of a pull request URL: GitHub's `.../pull/123` or Bitbucket's `.../pull-requests/123`. */
function pullFromUrl(url: string | undefined): number | undefined {
  const match = url === undefined ? null : /\/pull(?:-requests)?\/(\d+)\/?$/.exec(url);
  return positiveInt(match?.[1]);
}

/** The number in `refs/pull/N/merge` or `refs/pull/N/head`. */
function pullFromRef(ref: string | undefined): number | undefined {
  const match = ref === undefined ? null : /^refs\/pull\/(\d+)\//.exec(ref);
  return positiveInt(match?.[1]);
}

function pullNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
