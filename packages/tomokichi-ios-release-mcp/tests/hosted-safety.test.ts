// The flow the README describes: a repository on GitHub, PRs merged there by a
// human, and local branches that nobody keeps up to date by hand.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createReleasePr } from '../src/tools/createReleasePr.js';
import { doctor } from '../src/tools/doctor.js';
import { finishRelease } from '../src/tools/finishRelease.js';
import { getAppStatus } from '../src/tools/getAppStatus.js';
import { prepareRelease } from '../src/tools/prepareRelease.js';
import { setupRepository } from '../src/tools/setupRepository.js';
import { startHotfix } from '../src/tools/startHotfix.js';
import { syncRelease } from '../src/tools/syncRelease.js';
import { cloneOf, createHostedRepo, pushWork, releasePr } from './fakes.js';
import { branchExists, commitOn, currentBranch, git, isMergedInto } from './helpers.js';

const live = { appStoreLive: true };

test('hosted: a rejected push changes nothing locally and is reported as an error', async () => {
  const repo = await createHostedRepo('small');
  const other = cloneOf(repo.origin);
  commitOn(other, 'main', 'Fix.swift', 'x\n', 'fix: something (#5)');
  git(other, 'push', '-q', 'origin', 'main');
  writeFileSync(join(repo.origin, 'hooks', 'pre-receive'), '#!/bin/sh\necho "protected branch" >&2\nexit 1\n', { mode: 0o755 });
  const before = git(repo.dir, 'rev-parse', 'release');

  const result = await syncRelease(await repo.ctx());

  assert.ok(!result.ok);
  assert.match(result.text, /push rejected, nothing was changed/);
  assert.match(result.text, /protected branch/);
  assert.equal(git(repo.dir, 'rev-parse', 'release'), before);
});

test('hosted: syncing works on a dirty tree and never switches branches', async () => {
  const repo = await createHostedRepo('small');
  const other = cloneOf(repo.origin);
  commitOn(other, 'main', 'Fix.swift', 'x\n', 'fix: something (#5)');
  git(other, 'push', '-q', 'origin', 'main');
  git(repo.dir, 'checkout', '-q', '-b', 'feature/wip');
  writeFileSync(join(repo.dir, 'README.md'), 'half-finished\n');

  const result = await syncRelease(await repo.ctx());

  assert.ok(result.ok, result.text);
  assert.equal(currentBranch(repo.dir), 'feature/wip');
  assert.equal(git(repo.dir, 'status', '--porcelain'), 'M README.md');
  assert.ok(isMergedInto(repo.origin, 'main', 'release'));
  assert.equal(git(repo.dir, 'rev-parse', 'release'), repo.onOrigin('release'));
});

test('hosted: nothing happens when origin cannot be reached', async () => {
  const repo = await createHostedRepo('small');
  git(repo.dir, 'remote', 'set-url', 'origin', join(repo.origin, 'gone'));

  for (const result of [
    await prepareRelease(await repo.ctx(), { version: '1.1.0' }),
    await startHotfix(await repo.ctx(), { name: 'x', version: '1.0.1' }),
    await finishRelease(await repo.ctx(), { version: '1.1.0', ...live }),
  ]) {
    assert.ok(!result.ok);
    assert.match(result.text, /Could not fetch origin/);
  }
  const status = await getAppStatus(await repo.ctx());
  assert.ok(status.ok);
  assert.match(status.text, /may be out of date/);
});

test('hosted: unpushed or diverged production is refused, not guessed around', async () => {
  const repo = await createHostedRepo('small');
  commitOn(repo.dir, 'main', 'Oops.swift', 'x\n', 'fix: direct');

  const result = await startHotfix(await repo.ctx(), { name: 'x', version: '1.0.1' });

  assert.ok(!result.ok);
  assert.match(result.text, /1 commit\(s\) that are not on origin/);
  assert.ok(!branchExists(repo.dir, 'hotfix/1.0.1'));
});

test('hosted: CI is asked about the exact commit, and an outage is not a pass', async () => {
  const repo = await createHostedRepo('small');
  const sha = pushWork(repo, 'release', '1.1.0');

  repo.github.ci = 'failure';
  assert.ok(!(await prepareRelease(await repo.ctx(), { version: '1.1.0' })).ok);
  assert.deepEqual(repo.github.ciAskedFor, [sha]);
  repo.github.outage = 'HTTP 502';
  const outage = await prepareRelease(await repo.ctx(), { version: '1.1.0' });
  assert.ok(!outage.ok);
  assert.match(outage.text, /✗ CI passing on "release" — could not be read from GitHub — HTTP 502/);
});

test('hosted: prepare_release refuses when the Xcode project is at another version', async () => {
  const repo = await createHostedRepo('small');
  pushWork(repo, 'release', '1.1.0');

  const result = await prepareRelease(await repo.ctx(), { version: '1.2.0' });

  assert.ok(!result.ok);
  assert.match(result.text, /✗ Xcode project is at version 1\.2\.0 — MARKETING_VERSION is 1\.1\.0/);
});

test('hosted: setup leaves existing branch protection alone', async () => {
  const repo = await createHostedRepo('small');
  repo.github.protectedBranches.set('main', { kind: 'protected', gaps: ['force-pushes are allowed'] });
  let calls: string[] = [];
  repo.github.protectBranch = async (branch) => void calls.push(branch);

  const result = await setupRepository(await repo.ctx());

  assert.deepEqual(calls, ['release']);
  assert.match(result.text, /⚠ "main" has its own protection rules, left as they are, but force-pushes are allowed/);
});

test('hosted: a clone without a local development branch gets the one from origin', async () => {
  const repo = await createHostedRepo('small');
  const tip = pushWork(repo, 'release', '1.1.0');
  git(repo.dir, 'branch', '-D', 'release');

  assert.ok((await prepareRelease(await repo.ctx(), { version: '1.1.0' })).ok, 'a branch only on origin is usable');
  await setupRepository(await repo.ctx(), { configureBranchProtection: false });
  assert.equal(git(repo.dir, 'rev-parse', 'release'), tip, 'it must not be re-created from main');
});

test('hosted: doctor does not mistake a merged release for direct commits', async () => {
  const repo = await createHostedRepo('small');
  pushWork(repo, 'release', '1.1.0');
  repo.github.merge(await releasePr(repo, '1.1.0'), { squash: true });

  const { text } = await doctor(await repo.ctx());

  assert.doesNotMatch(text, /direct_production_commit/);
  assert.match(text, /untagged_production/);
});

for (const strategy of ['small', 'large'] as const) {
  test(`hosted ${strategy}: an open PR under another title is ${strategy === 'large' ? 'reused' : 'questioned'}`, async () => {
    const repo = await createHostedRepo(strategy);
    pushWork(repo, strategy === 'large' ? 'develop' : 'release', '1.1.0');
    await releasePr(repo, '1.1.0');
    repo.github.pulls[0].title = 'Ship it';

    const result = await createReleasePr(await repo.ctx(), { version: '1.1.0' });

    // release/1.1.0 can only be 1.1.0; "release" could be any version.
    assert.equal(result.ok, strategy === 'large', result.text);
    assert.equal(repo.github.pulls.length, 1);
  });
}
