import { Octokit } from '@octokit/rest';
import type { BranchProtection, CheckSummary, CiStatus, PullRequestRef } from './types.js';

/**
 * What the release workflow needs from GitHub. Tools depend on this interface,
 * not on Octokit, so the PR-based flow can be tested without a network.
 */
export interface GitHubPort {
  readonly slug: string;
  /** CI result for one exact commit. */
  ciStatus(sha: string): Promise<CiStatus>;
  findOpenPullRequest(head: string, base: string): Promise<PullRequestRef | null>;
  /** Merged PRs from `head` into `base`, most recently merged first. */
  listMergedPullRequests(head: string, base: string): Promise<PullRequestRef[]>;
  createPullRequest(params: { head: string; base: string; title: string; body: string }): Promise<PullRequestRef>;
  branchProtection(branch: string): Promise<BranchProtection>;
  /** Protects a branch that has no protection yet. Callers must not use it to replace existing rules. */
  protectBranch(branch: string): Promise<void>;
}

const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale']);

export class GitHubClient implements GitHubPort {
  private readonly octokit: Octokit;
  private readonly repoParams: { owner: string; repo: string };

  constructor(params: { owner: string; repo: string; token: string }) {
    this.octokit = new Octokit({
      auth: params.token,
      request: { timeout: 30_000 },
      // A 404 is an ordinary answer here ("not protected"), not something to log.
      log: { debug() {}, info() {}, warn() {}, error() {} },
    });
    this.repoParams = { owner: params.owner, repo: params.repo };
  }

  get slug(): string {
    return `${this.repoParams.owner}/${this.repoParams.repo}`;
  }

  async ciStatus(sha: string): Promise<CiStatus> {
    const runs = await this.octokit.paginate(this.octokit.checks.listForRef, { ...this.repoParams, ref: sha, per_page: 100 });
    const checks: CheckSummary[] = runs.map((run) => ({
      name: run.name,
      state: run.status !== 'completed' ? 'pending' : FAILED_CONCLUSIONS.has(run.conclusion ?? '') ? 'failure' : 'success',
    }));
    // CI services that predate check runs (Bitrise, CircleCI, ...) report commit statuses.
    try {
      const { data } = await this.octokit.repos.getCombinedStatusForRef({ ...this.repoParams, ref: sha, per_page: 100 });
      for (const status of data.statuses) {
        checks.push({
          name: status.context,
          state: status.state === 'success' ? 'success' : status.state === 'pending' ? 'pending' : 'failure',
        });
      }
    } catch (err: any) {
      // A fine-grained token may lack the "commit statuses" permission.
      if (err.status !== 403) throw err;
    }
    return summarizeChecks(checks);
  }

  async findOpenPullRequest(head: string, base: string): Promise<PullRequestRef | null> {
    const { data } = await this.octokit.pulls.list({
      ...this.repoParams,
      state: 'open',
      head: `${this.repoParams.owner}:${head}`,
      base,
    });
    return data[0] ? toPullRequestRef(data[0]) : null;
  }

  async listMergedPullRequests(head: string, base: string): Promise<PullRequestRef[]> {
    const { data } = await this.octokit.pulls.list({
      ...this.repoParams,
      state: 'closed',
      head: `${this.repoParams.owner}:${head}`,
      base,
      sort: 'updated',
      direction: 'desc',
      per_page: 100,
    });
    return data
      .filter((pr) => pr.merged_at)
      .sort((a, b) => b.merged_at!.localeCompare(a.merged_at!))
      .map(toPullRequestRef);
  }

  async createPullRequest(params: { head: string; base: string; title: string; body: string }): Promise<PullRequestRef> {
    const { data } = await this.octokit.pulls.create({ ...this.repoParams, ...params });
    return toPullRequestRef(data);
  }

  async branchProtection(branch: string): Promise<BranchProtection> {
    try {
      const { data } = await this.octokit.repos.getBranchProtection({ ...this.repoParams, branch });
      const gaps: string[] = [];
      if (!data.required_pull_request_reviews) gaps.push('pull requests are not required');
      if (data.allow_force_pushes?.enabled) gaps.push('force-pushes are allowed');
      if (data.allow_deletions?.enabled) gaps.push('deletion is allowed');
      return { kind: 'protected', gaps };
    } catch (err: any) {
      if (err.status !== 404) throw err;
      return { kind: /branch not found/i.test(err.message) ? 'branch-missing' : 'unprotected' };
    }
  }

  /** Requires a PR but nobody's approval: a solo developer has no second reviewer. */
  async protectBranch(branch: string): Promise<void> {
    await this.octokit.repos.updateBranchProtection({
      ...this.repoParams,
      branch,
      required_status_checks: null,
      enforce_admins: false,
      required_pull_request_reviews: { required_approving_review_count: 0 },
      restrictions: null,
      allow_force_pushes: false,
      allow_deletions: false,
    });
  }
}

export function summarizeChecks(checks: CheckSummary[]): CiStatus {
  const state = checks.length === 0
    ? 'none'
    : checks.some((c) => c.state === 'failure')
      ? 'failure'
      : checks.some((c) => c.state === 'pending')
        ? 'pending'
        : 'success';
  return { state, checks };
}

function toPullRequestRef(pr: {
  number: number;
  html_url: string;
  title: string;
  merge_commit_sha: string | null;
  head: { sha: string };
}): PullRequestRef {
  return { number: pr.number, url: pr.html_url, title: pr.title, headSha: pr.head.sha, mergeCommit: pr.merge_commit_sha };
}
