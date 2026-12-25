// The flow the README describes: a repository on GitHub, PRs merged there by a
// human, and local branches that nobody keeps up to date by hand.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { finishRelease } from '../src/tools/finishRelease.js';
import { getAppStatus } from '../src/tools/getAppStatus.js';
import { syncRelease } from '../src/tools/syncRelease.js';
import { cloneOf, createHostedRepo, pushWork, releasePr } from './fakes.js';
import { branchExists, commitOn, currentBranch, git, isMergedInto, tags } from './helpers.js';

const live = { appStoreLive: true };

test('hosted small: the tag goes on the commit GitHub merged, although local main is stale', async () => {
  const repo = await createHostedRepo('small');
  pushWork(repo, 'release', '1.1.0');
  const merged = repo.github.merge(await releasePr(repo, '1.1.0'));
  const status = (await getAppStatus(await repo.ctx())).text;
  assert.match(status, /finish_release\(version: "1\.1\.0", app_store_live: true\)/);

  const result = await finishRelease(await repo.ctx(), { version: '1.1.0', ...live });

  assert.ok(result.ok, result.text);
  assert.equal(repo.onOrigin('v1.1.0'), merged);
  assert.equal(repo.onOrigin('main'), merged, 'main must not get a second merge');
  assert.ok(isMergedInto(repo.origin, merged, 'release'));
  assert.match(git(repo.dir, 'tag', '-l', '--format=%(contents)', 'v1.1.0'), /Build: 42/);
});

test('hosted small: features pushed after the merge do not ship with the release', async () => {
  const repo = await createHostedRepo('small');
  pushWork(repo, 'release', '1.1.0');
  const merged = repo.github.merge(await releasePr(repo, '1.1.0'));
  const later = pushWork(repo, 'release', '1.2.0', 'Next.swift');

  const result = await finishRelease(await repo.ctx(), { version: '1.1.0', ...live });

  assert.ok(result.ok, result.text);
  assert.equal(repo.onOrigin('v1.1.0'), merged);
  assert.ok(!isMergedInto(repo.origin, later, 'main'), '1.2.0 work must stay off production');
});

test('hosted: the tag names the release even when production has moved on', async () => {
  const repo = await createHostedRepo('small');
  pushWork(repo, 'release', '1.1.0');
  const merged = repo.github.merge(await releasePr(repo, '1.1.0'));
  const other = cloneOf(repo.origin);
  commitOn(other, 'main', 'Later.swift', 'later\n', 'fix: landed after the release (#9)');
  git(other, 'push', '-q', 'origin', 'main');

  for (const useGitHub of [true, false]) {
    if (!useGitHub) repo.github.outage = 'GitHub is down';
    const plan = await finishRelease(await repo.ctx(), { version: '1.1.0', dryRun: true });
    assert.match(plan.text, new RegExp(`"v1\\.1\\.0" is at ${merged.slice(0, 7)}`), `GitHub available: ${useGitHub}`);
  }
  assert.ok((await finishRelease(await repo.ctx(), { version: '1.1.0', ...live })).ok);
  assert.equal(repo.onOrigin('v1.1.0'), merged);
});

test('hosted: finish_release does not bypass the pull request', async () => {
  const repo = await createHostedRepo('small');
  pushWork(repo, 'release', '1.1.0');
  await releasePr(repo, '1.1.0');
  const before = repo.onOrigin('main');

  const result = await finishRelease(await repo.ctx(), { version: '1.1.0', ...live });

  assert.ok(!result.ok);
  assert.match(result.text, /not on "main" yet/);
  assert.equal(repo.onOrigin('main'), before);
  assert.deepEqual(tags(repo.dir), ['v1.0.0']);
});

test('hosted: no tag without confirmation that the version is live', async () => {
  const repo = await createHostedRepo('small');
  pushWork(repo, 'release', '1.1.0');
  repo.github.merge(await releasePr(repo, '1.1.0'));

  const result = await finishRelease(await repo.ctx(), { version: '1.1.0' });

  assert.ok(!result.ok);
  assert.match(result.text, /app_store_live: true/);
  assert.deepEqual(tags(repo.dir), ['v1.0.0']);
});

for (const squash of [false, true]) {
  test(`hosted large: full release, ${squash ? 'squash' : 'merge'} button, branch deleted by GitHub`, async () => {
    const repo = await createHostedRepo('large');
    pushWork(repo, 'develop', '1.1.0');
    const number = await releasePr(repo, '1.1.0');
    assert.equal(currentBranch(repo.dir), 'main');
    const merged = repo.github.merge(number, { squash, deleteBranch: true });

    const result = await finishRelease(await repo.ctx(), { version: '1.1.0', deleteReleaseBranch: true, ...live });

    assert.ok(result.ok, result.text);
    assert.equal(repo.onOrigin('v1.1.0'), merged);
    assert.ok(isMergedInto(repo.origin, merged, 'develop'));
    assert.ok(!branchExists(repo.dir, 'release/1.1.0'), result.text);
    assert.match((await getAppStatus(await repo.ctx())).text, /Nothing pending|prepare_release/);
  });
}

test('hosted large: a fix added to the branch after its merge is not claimed as shipped', async () => {
  const repo = await createHostedRepo('large');
  pushWork(repo, 'develop', '1.1.0');
  repo.github.merge(await releasePr(repo, '1.1.0'));
  commitOn(repo.dir, 'release/1.1.0', 'TooLate.swift', 'x\n', 'fix: too late');
  git(repo.dir, 'push', '-q', 'origin', 'release/1.1.0');

  const result = await finishRelease(await repo.ctx(), { version: '1.1.0', ...live });

  assert.ok(!result.ok);
  assert.match(result.text, /got new commits since/);
  assert.deepEqual(tags(repo.dir), ['v1.0.0']);
});

test('hosted large: a kept release branch does not stay "in flight" once tagged', async () => {
  const repo = await createHostedRepo('large');
  pushWork(repo, 'develop', '1.1.0');
  repo.github.merge(await releasePr(repo, '1.1.0'));
  assert.ok((await finishRelease(await repo.ctx(), { version: '1.1.0', ...live })).ok);
  const frozen = repo.onOrigin('release/1.1.0');

  assert.match((await getAppStatus(await repo.ctx())).text, /Active release branch: none/);
  const other = cloneOf(repo.origin);
  commitOn(other, 'main', 'Fix.swift', 'x\n', 'fix: something (#5)');
  git(other, 'push', '-q', 'origin', 'main');
  assert.ok((await syncRelease(await repo.ctx())).ok);
  assert.equal(repo.onOrigin('release/1.1.0'), frozen, 'a shipped branch takes no more merges');
});

test('hosted: an interrupted finish_release is resumed by calling it again', async () => {
  const repo = await createHostedRepo('small');
  pushWork(repo, 'release', '1.1.0');
  const merged = repo.github.merge(await releasePr(repo, '1.1.0'));
  const hook = join(repo.origin, 'hooks', 'pre-receive');
  writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });

  const failed = await finishRelease(await repo.ctx(), { version: '1.1.0', ...live });
  assert.ok(!failed.ok);
  assert.match(failed.text, /exists only locally/);

  writeFileSync(hook, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const resumed = await finishRelease(await repo.ctx(), { version: '1.1.0', ...live });
  assert.ok(resumed.ok, resumed.text);
  assert.equal(repo.onOrigin('v1.1.0'), merged);
  assert.ok(isMergedInto(repo.origin, merged, 'release'));
});
