import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { sha256Hex } from '@e2e-dev/core/lib/internal/ids';
import { anonymousProjectId } from '../../src/telemetry/project.ts';
import { initRepo, runGit } from '../helpers/git-repo.ts';

const dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-telemetry-project-'));
const repo = path.join(dir, 'repo');
mkdirSync(repo);
const root = initRepo(repo);
writeFileSync(path.join(repo, 'file.txt'), 'two\n');
runGit(repo, 'commit', '--quiet', '-am', 'two');

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('anonymousProjectId', () => {
  it('hashes the root commit, which every full clone shares, and never sends the commit itself', async () => {
    const project = await anonymousProjectId(repo, {});
    expect(project).toEqual({ id: sha256Hex(`git\n${root}`), source: 'root-commit' });
    expect(project?.id).not.toContain(root);
    mkdirSync(path.join(repo, 'packages', 'app'), { recursive: true });
    expect(await anonymousProjectId(path.join(repo, 'packages', 'app'), {})).toEqual(project);
  });

  it('falls back to a canonicalized, credential-stripped git remote hash in shallow clones and rejects local remotes', async () => {
    const shallow = path.join(dir, 'shallow');
    runGit(dir, 'clone', '--quiet', '--depth', '1', pathToFileURL(repo).href, shallow);
    expect(await anonymousProjectId(shallow, {})).toBeUndefined();

    const expected = { id: sha256Hex('git-remote\ngithub.com/acme/secret-app'), source: 'git-remote' as const };
    const remotes = [
      'https://github.com/acme/secret-app.git',
      'https://x-access-token:ghs_TOPSECRET123@github.com/Acme/Secret-App.git/',
      'https://user:pass@github.com/acme/secret-app.git?token=secret#frag',
      'git@github.com:Acme/Secret-App.git',
      'ssh://git@github.com:22/acme/secret-app',
      'git://github.com/acme/secret-app.git',
    ];
    for (const remote of remotes) {
      runGit(shallow, 'remote', 'set-url', 'origin', remote);
      const project = await anonymousProjectId(shallow, {});
      expect(project, remote).toEqual(expected);
      expect(project?.id).not.toMatch(/acme|secret|ghs_|TOPSECRET/iu);
    }

    runGit(shallow, 'remote', 'set-url', 'origin', 'http://localhost:3000/acme/app.git');
    expect(await anonymousProjectId(shallow, {})).toBeUndefined();

    runGit(shallow, 'remote', 'remove', 'origin');
    runGit(shallow, 'remote', 'add', 'upstream', 'https://gitlab.example.com:8443/Group/Sub/Repo.git');
    expect(await anonymousProjectId(shallow, {})).toEqual({
      id: sha256Hex('git-remote\ngitlab.example.com:8443/group/sub/repo'),
      source: 'git-remote',
    });
  });

  it('falls back to CI repository env vars outside git and matches the git remote hash without leaking secrets', async () => {
    const plain = path.join(dir, 'plain');
    mkdirSync(plain);
    expect(await anonymousProjectId(plain, {})).toBeUndefined();

    const githubExpected = sha256Hex('git-remote\ngithub.com/acme/secret-app');
    const cases: readonly (readonly [env: NodeJS.ProcessEnv, expected: string])[] = [
      [{ GITHUB_REPOSITORY: 'Acme/Secret-App' }, githubExpected],
      [
        { GITHUB_REPOSITORY: 'acme/secret-app', GITHUB_SERVER_URL: 'https://git.corp.example/' },
        sha256Hex('git-remote\ngit.corp.example/acme/secret-app'),
      ],
      [{ CI_PROJECT_PATH: 'Group/Sub/App', CI_SERVER_HOST: 'gitlab.corp.example' }, sha256Hex('git-remote\ngitlab.corp.example/group/sub/app')],
      [
        { CI_REPOSITORY_URL: 'https://gitlab-ci-token:glpat-TOPSECRET@gitlab.com/group/app.git' },
        sha256Hex('git-remote\ngitlab.com/group/app'),
      ],
      [{ CIRCLE_REPOSITORY_URL: 'git@github.com:acme/secret-app.git' }, githubExpected],
      [{ BUILDKITE_REPO: 'https://token:secret@github.com/acme/secret-app.git' }, githubExpected],
      [{ BITBUCKET_REPO_FULL_NAME: 'Acme/App' }, sha256Hex('git-remote\nbitbucket.org/acme/app')],
      [{ BUILD_REPOSITORY_URI: 'https://pat@dev.azure.com/acme/proj/_git/app' }, sha256Hex('git-remote\ndev.azure.com/acme/proj/_git/app')],
      [
        { VERCEL_GIT_PROVIDER: 'github', VERCEL_GIT_REPO_OWNER: 'Acme', VERCEL_GIT_REPO_SLUG: 'Secret-App' },
        githubExpected,
      ],
    ];
    for (const [env, expected] of cases) {
      const project = await anonymousProjectId(plain, env);
      expect(project, JSON.stringify(env)).toEqual({ id: expected, source: 'ci-env' });
      expect(project?.id).not.toMatch(/acme|secret|glpat|TOPSECRET/iu);
    }

    expect(await anonymousProjectId(plain, { GITHUB_REPOSITORY: 'not-a-slug' })).toBeUndefined();
    expect(await anonymousProjectId(plain, { GITHUB_REPOSITORY: 'acme/app', GITHUB_SERVER_URL: 'http://localhost:3000' })).toBeUndefined();
    expect(await anonymousProjectId(plain, { CI_PROJECT_PATH: 'group/app', CI_SERVER_HOST: '127.0.0.1' })).toBeUndefined();
    expect(await anonymousProjectId(plain, { GIT_URL: 'https://github.com/acme/secret-app.git' })).toBeUndefined();
    expect(await anonymousProjectId(plain, { CI: 'true', GIT_URL: 'https://github.com/acme/secret-app.git' })).toEqual({
      id: githubExpected,
      source: 'ci-env',
    });
    expect(await anonymousProjectId(plain, { CI: 'true', GIT_URL: 'file:///Users/alice/repo' })).toBeUndefined();
    expect(await anonymousProjectId(plain, { CI: 'true', GIT_URL: 'C:\\Users\\alice\\repo' })).toBeUndefined();
  });
});
