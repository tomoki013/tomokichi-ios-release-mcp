import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BranchProtection, CiStatus, GitHubPort, PullRequestRef } from '@app-dev/git-core';
import { buildContext, type ProjectContext } from '../src/core/context.js';
import type { StrategyName } from '../src/strategies/index.js';
import { commitAll, createTestRepo, git } from './helpers.js';
import { createReleasePr } from '../src/tools/createReleasePr.js';
import { prepareRelease } from '../src/tools/prepareRelease.js';
import { setupRepository } from './tools.js';

interface FakePullRequest extends PullRequestRef {
  head: string;
  base: string;
  merged: boolean;
}

/** GitHub as far as the tools can tell: PRs over a real bare repository, merged the way GitHub merges them. */
export class FakeGitHub implements GitHubPort {
  readonly slug = 'tester/app';
  readonly pulls: FakePullRequest[] = [];
  readonly protectedBranches = new Map<string, BranchProtection>();
  ci: CiStatus['state'] = 'success';
  ciAskedFor: string[] = [];
  /** Set to make every query fail, as in an outage. */
  outage: string | null = null;

  constructor(readonly origin: string) {}

  private available(): void {
    if (this.outage) throw new Error(this.outage);
  }

  async ciStatus(sha: string): Promise<CiStatus> {
    this.available();
    this.ciAskedFor.push(sha);
    return { state: this.ci, checks: this.ci === 'none' ? [] : [{ name: 'build', state: this.ci }] };
  }

  async findOpenPullRequest(head: string, base: string): Promise<PullRequestRef | null> {
    this.available();
    return this.pulls.find((p) => !p.merged && p.head === head && p.base === base) ?? null;
  }

  async listMergedPullRequests(head: string, base: string): Promise<PullRequestRef[]> {
    this.available();
    return this.pulls.filter((p) => p.merged && p.head === head && p.base === base).reverse();
  }

  async createPullRequest(params: { head: string; base: string; title: string; body: string }): Promise<PullRequestRef> {
    this.available();
    // Like GitHub, this fails when the branch was never pushed.
    const headSha = git(this.origin, 'rev-parse', '--verify', `refs/heads/${params.head}`);
    const number = this.pulls.length + 1;
    const pr = { number, url: `https://github.test/pull/${number}`, title: params.title, headSha, mergeCommit: null, head: params.head, base: params.base, merged: false };
    this.pulls.push(pr);
    return pr;
  }

  async branchProtection(branch: string): Promise<BranchProtection> {
    this.available();
    return this.protectedBranches.get(branch) ?? { kind: 'unprotected' };
  }

  async protectBranch(branch: string): Promise<void> {
    this.protectedBranches.set(branch, { kind: 'protected', gaps: [] });
  }

  /** Presses the merge button. Returns the commit it created on the base branch. */
  merge(number: number, opts: { squash?: boolean; deleteBranch?: boolean } = {}): string {
    const pr = this.pulls[number - 1];
    const clone = cloneOf(this.origin);
    pr.headSha = git(clone, 'rev-parse', `origin/${pr.head}`);
    git(clone, 'checkout', '-q', pr.base);
    if (opts.squash) {
      git(clone, 'merge', '-q', '--squash', `origin/${pr.head}`);
      git(clone, 'commit', '-q', '-m', `${pr.title} (#${number})`);
    } else {
      git(clone, 'merge', '-q', '--no-ff', '-m', `Merge pull request #${number}`, `origin/${pr.head}`);
    }
    git(clone, 'push', '-q', 'origin', pr.base);
    if (opts.deleteBranch) git(clone, 'push', '-q', 'origin', '--delete', pr.head);
    pr.merged = true;
    pr.mergeCommit = git(clone, 'rev-parse', 'HEAD');
    return pr.mergeCommit;
  }
}

/** Another developer's machine. */
export function cloneOf(origin: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'ios-release-clone-'));
  execFileSync('git', ['clone', '-q', origin, dir], { stdio: 'ignore' });
  git(dir, 'config', 'user.email', 'other@example.com');
  git(dir, 'config', 'user.name', 'Other');
  git(dir, 'config', 'commit.gpgsign', 'false');
  return dir;
}

export interface HostedRepo {
  dir: string;
  origin: string;
  github: FakeGitHub;
  ctx: () => Promise<ProjectContext>;
  onOrigin: (rev: string) => string;
}

/** A registered app at v1.0.0, with a real `origin` and a fake GitHub in front of it. */
export async function createHostedRepo(strategy: StrategyName): Promise<HostedRepo> {
  const dir = createTestRepo({ strategy, withProject: true });
  const origin = mkdtempSync(join(tmpdir(), 'ios-release-origin-'));
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  const github = new FakeGitHub(origin);
  const ctx = () => buildContext(dir, { github });

  await setupRepository(await buildContext(dir, { github: null }), { configureBranchProtection: false });
  setAppVersion(dir, '1.0.0');
  commitAll(dir, 'chore: set up');
  const development = strategy === 'large' ? 'develop' : 'release';
  git(dir, 'branch', '-f', development, 'main');
  git(dir, 'tag', '-a', 'v1.0.0', '-m', 'Release 1.0.0');
  git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'push', '-q', '-u', 'origin', 'main', development, 'v1.0.0');
  return { dir, origin, github, ctx, onOrigin: (rev) => git(origin, 'rev-parse', `${rev}^{commit}`) };
}

export function setAppVersion(dir: string, version: string): void {
  writeFileSync(
    join(dir, 'App.xcodeproj', 'project.pbxproj'),
    `buildSettings = {\n\tCURRENT_PROJECT_VERSION = 42;\n\tMARKETING_VERSION = ${version};\n};\n`,
  );
}

/** Commits work for `version` (code, version bump, What's New) on `branch` and pushes it. Leaves main checked out. */
export function pushWork(repo: HostedRepo, branch: string, version: string, file = 'Feature.swift'): string {
  const { dir } = repo;
  git(dir, 'checkout', '-q', branch);
  setAppVersion(dir, version);
  writeFileSync(join(dir, file), `// ${version}\n`);
  execFileSync('mkdir', ['-p', join(dir, '.appstore/ja')]);
  writeFileSync(join(dir, '.appstore/ja/whats_new.txt'), `New in ${version}.\n`);
  commitAll(dir, `feat: ${file} for ${version}`);
  git(dir, 'push', '-q', 'origin', branch);
  const sha = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', 'main');
  return sha;
}

/** prepare_release + create_release_pr. Returns the PR number. */
export async function releasePr(repo: HostedRepo, version: string): Promise<number> {
  const prepared = await prepareRelease(await repo.ctx(), { version });
  assert.ok(prepared.ok, prepared.text);
  const pr = await createReleasePr(await repo.ctx(), { version });
  assert.ok(pr.ok, pr.text);
  return repo.github.pulls.length;
}
