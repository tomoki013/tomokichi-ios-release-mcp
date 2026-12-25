// The flow the README describes: a repository on GitHub, PRs merged there by a
// human, and local branches that nobody keeps up to date by hand.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { finishHotfix } from '../src/tools/finishHotfix.js';
import { finishRelease } from '../src/tools/finishRelease.js';
import { getAppStatus } from '../src/tools/getAppStatus.js';
import { prepareRelease } from '../src/tools/prepareRelease.js';
import { startHotfix } from '../src/tools/startHotfix.js';
import { cloneOf, createHostedRepo, pushWork, setAppVersion, releasePr } from './fakes.js';
import { branchExists, commitAll, commitOn, git, tags } from './helpers.js';

const live = { appStoreLive: true };

for (const squash of [false, true]) {
  test(`hosted: hotfix from start to finish, ${squash ? 'squash' : 'merge'} button`, async () => {
    const repo = await createHostedRepo('large');
    pushWork(repo, 'develop', '1.1.0');
    assert.ok((await prepareRelease(await repo.ctx(), { version: '1.1.0' })).ok);

    assert.ok((await startHotfix(await repo.ctx(), { name: 'startup crash', version: '1.0.1' })).ok);
    const empty = await finishHotfix(await repo.ctx(), { version: '1.0.1', ...live });
    assert.ok(!empty.ok, 'a hotfix without commits must not be tagged');
    assert.match(empty.text, /commit the fix first/);
    assert.deepEqual(tags(repo.dir), ['v1.0.0']);

    writeFileSync(join(repo.dir, 'Fix.swift'), 'fixed\n');
    setAppVersion(repo.dir, '1.0.1');
    writeFileSync(join(repo.dir, 'CHANGELOG.md'), '## 1.0.1\n- Fixes a crash\n');
    commitAll(repo.dir, 'fix: crash');
    // CI only runs once the PR exists, so its absence must not block opening it.
    repo.github.ci = 'none';
    const opened = await finishHotfix(await repo.ctx(), { name: 'startup crash' });
    assert.ok(opened.ok, opened.text);
    assert.match(opened.text, /Created hotfix PR #1/);
    assert.match((await finishHotfix(await repo.ctx(), {})).text, /already open: #1/);

    const merged = repo.github.merge(1, { squash });
    const waiting = await finishHotfix(await repo.ctx(), { version: '1.0.1' });
    assert.ok(waiting.ok);
    assert.match(waiting.text, /landed on "main"/);
    assert.deepEqual(tags(repo.dir), ['v1.0.0']);

    const result = await finishHotfix(await repo.ctx(), { version: '1.0.1', deleteBranch: true, ...live });
    // The version bump conflicts by nature: develop is already at 1.1.0.
    assert.equal(repo.onOrigin('v1.0.1'), merged);
    assert.ok(!result.ok);
    assert.match(result.text, /CONFLICT merging "main" into "develop"/);
    assert.match(result.text, /project\.pbxproj/);
    assert.equal(git(repo.dir, 'status', '--porcelain'), '');

    // A human resolves both; the same call then completes.
    for (const branch of ['develop', 'release/1.1.0']) {
      const other = cloneOf(repo.origin);
      git(other, 'checkout', '-q', branch);
      git(other, 'merge', '-q', '-X', 'ours', 'origin/main');
      git(other, 'push', '-q', 'origin', branch);
    }
    const resumed = await finishHotfix(await repo.ctx(), { version: '1.0.1', deleteBranch: true, ...live });
    assert.ok(resumed.ok, resumed.text);
    assert.match(resumed.text, /already exists/);
    assert.equal(repo.onOrigin('v1.0.1'), merged);
    assert.ok(!branchExists(repo.dir, 'hotfix/1.0.1'), resumed.text);
    assert.match((await getAppStatus(await repo.ctx())).text, /Hotfix\n {2}none/);
  });
}

test('hosted: start_hotfix warns when production holds a release that is not live', async () => {
  const repo = await createHostedRepo('small');
  pushWork(repo, 'release', '1.1.0');
  repo.github.merge(await releasePr(repo, '1.1.0'));

  const result = await startHotfix(await repo.ctx(), { name: 'x', version: '1.0.1' });

  assert.match(result.text, /⚠ "main" is what users have/);
  assert.match(result.text, /Merge pull request #1/);
});

test('hosted: What\'s New left over from the previous release does not count after a hotfix', async () => {
  const repo = await createHostedRepo('small');
  pushWork(repo, 'release', '1.1.0');
  repo.github.merge(await releasePr(repo, '1.1.0'));
  assert.ok((await finishRelease(await repo.ctx(), { version: '1.1.0', ...live })).ok);
  // 1.1.1 ships with its own text; release keeps the one from 1.1.0.
  const other = cloneOf(repo.origin);
  commitOn(other, 'main', '.appstore/ja/whats_new.txt', 'Hotfix text.\n', 'fix: hotfix (#7)');
  git(other, 'tag', '-a', 'v1.1.1', '-m', 'x');
  git(other, 'push', '-q', 'origin', 'main', 'v1.1.1');

  const result = await prepareRelease(await repo.ctx(), { version: '1.2.0', dryRun: true });

  assert.match(result.text, /✗ App Store "What's New"/);
});
