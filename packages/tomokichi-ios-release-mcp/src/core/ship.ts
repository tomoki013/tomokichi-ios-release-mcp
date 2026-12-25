import { readAppVersion, tagForVersion, type BranchRef, type PullRequestRef } from '@app-dev/git-core';
import { latestProductionTag, syncTargets, unaccountedCommits } from './branches.js';
import type { ProjectContext } from './context.js';
import { syncProduction } from './publish.js';
import { short } from './result.js';
import { forgetShipped } from './state.js';

export interface Shipment {
  version: string;
  branch: BranchRef;
  /** True for release/X.Y.Z and hotfix/*, false when the candidate is a permanent branch. */
  temporary: boolean;
  /** Title of the PR that ships it. Identifies the version when the branch is permanent. */
  prTitle: string;
  /** Commit recorded when the candidate was prepared, if known on this machine. */
  prepared: string | null;
  /** Production commit the branch was cut from, if known: reaching it is not evidence of a merge. */
  cutFrom: string | null;
}

export type Landing =
  /** `commit` is where the shipment entered production. */
  | { landed: true; commit: string; pr: PullRequestRef | null }
  | { landed: false; lookupError: string | null };

/**
 * Finds the exact production commit that brought a shipment in. Not "the tip of
 * main": other work may have landed between the merge and the day the version
 * goes live, and the tag has to name what shipped.
 *
 * The merged PR is the best evidence (it also covers squash merges and deleted
 * branches); ancestry is the fallback when GitHub isn't available.
 */
export async function findLanding(ctx: ProjectContext, production: string, shipment: Shipment): Promise<Landing> {
  const { git } = ctx;
  const { branch, temporary, prepared, cutFrom } = shipment;
  const lastTag = await latestProductionTag(ctx);
  const alreadyShipped = async (sha: string) => lastTag !== null && (await git.isAncestor(sha, lastTag));

  let lookupError: string | null = null;
  try {
    const pr = await mergedPullRequest(ctx, shipment);
    if (pr?.mergeCommit && (await git.isAncestor(pr.mergeCommit, production)) && !(await alreadyShipped(pr.mergeCommit))) {
      // Commits added to the branch after its PR was merged are not on production yet.
      const complete = !temporary || !branch.tip || (await unaccountedCommits(ctx, branch.tip, [pr.headSha, pr.mergeCommit])) === 0;
      if (complete) return { landed: true, commit: pr.mergeCommit, pr };
    }
  } catch (err: any) {
    lookupError = err.message;
  }

  let evidence: string | null = null;
  if (branch.tip && branch.tip !== cutFrom && (await git.isAncestor(branch.tip, production))) evidence = branch.tip;
  // A permanent branch moves on after its PR is merged; what was prepared is still what shipped.
  // A deleted one leaves only the record.
  else if (prepared && (!temporary || !branch.tip) && (await git.isAncestor(prepared, production))) evidence = prepared;

  if (evidence && !(await alreadyShipped(evidence))) {
    const commit = await git.landingCommit(evidence, production);
    if (commit) return { landed: true, commit, pr: null };
  }
  return { landed: false, lookupError };
}

async function mergedPullRequest(ctx: ProjectContext, shipment: Shipment): Promise<PullRequestRef | null> {
  if (!ctx.github) return null;
  const merged = await ctx.github.listMergedPullRequests(shipment.branch.branch, ctx.strategy.productionBranch);
  return merged.find((pr) => pr.title.trim() === shipment.prTitle) ?? (shipment.temporary ? (merged[0] ?? null) : null);
}

/** Commit the version's tag points at, locally or on origin. Throws when the two disagree. */
export async function publishedCommit(ctx: ProjectContext, version: string): Promise<string | null> {
  const tag = tagForVersion(version);
  const local = await ctx.git.localTagCommit(tag);
  const remote = (await ctx.git.hasRemote()) ? await ctx.git.remoteTagCommit(tag) : null;
  if (local && remote && local !== remote) {
    throw new Error(`tag "${tag}" is at ${short(local)} locally but at ${short(remote)} on origin — a human has to decide which one shipped`);
  }
  if (remote && !local) await ctx.git.fetchTag(tag);
  return remote ?? local;
}

/**
 * Closes a version out: tag, sync back, clean up. Every step first checks
 * whether it is already done, so after a failure the same call simply resumes.
 */
export async function closeOut(
  ctx: ProjectContext,
  shipment: Shipment,
  opts: { commit: string; kind: 'Release' | 'Hotfix release'; deleteBranch: boolean; deleteFlag: string },
): Promise<{ ok: boolean; lines: string[] }> {
  const { git, strategy } = ctx;
  const { version, branch } = shipment;
  const tag = tagForVersion(version);
  const lines: string[] = [];
  let ok = true;

  // 1. tag
  if (await publishedCommit(ctx, version)) {
    lines.push(`✓ "${tag}" already exists at ${short(opts.commit)} — left as is`);
  } else {
    const { builds } = await readAppVersion(git, opts.commit);
    const build = builds.length === 1 ? builds[0] : 'unknown';
    const message = [
      `${opts.kind} ${version}`,
      '',
      `Build: ${build}`,
      `Strategy: ${strategy.name}`,
      `Source: ${branch.branch}`,
      `Commit: ${opts.commit}`,
    ].join('\n');
    await git.createTag(tag, message, opts.commit);
    lines.push(`✓ tagged "${tag}" at ${short(opts.commit)} (build ${build})`);
  }
  if ((await git.hasRemote()) && !(await git.remoteTagCommit(tag))) {
    try {
      await git.pushTag(tag);
      lines.push(`✓ pushed "${tag}"`);
    } catch (err: any) {
      ok = false;
      lines.push(`✗ "${tag}" exists only locally — ${err.message}`);
    }
  }

  // 2. sync
  const sync = await syncProduction(ctx, await syncTargets(ctx));
  ok &&= sync.ok;
  lines.push(...sync.lines);

  // 3. clean up
  if (shipment.temporary) lines.push(await cleanupBranch(ctx, shipment, opts.deleteBranch, opts.deleteFlag));
  if (ok) await forgetShipped(ctx, version, branch.branch);
  return { ok, lines };
}

/** Deletes a finished branch when asked to, and only after showing that production has everything on it. */
async function cleanupBranch(ctx: ProjectContext, shipment: Shipment, requested: boolean, flag: string): Promise<string> {
  const { git, strategy } = ctx;
  const { branch, local, remote } = await git.resolveBranch(shipment.branch.branch);
  if (!local && !remote) return `— "${branch}" is already gone`;

  const production = await git.resolveBranch(strategy.productionBranch);
  const pr = await mergedPullRequest(ctx, shipment).catch(() => null);
  for (const tip of [local, remote]) {
    if (tip && (await unaccountedCommits(ctx, tip, [production.tip, pr?.headSha])) > 0) {
      return `⚠ "${branch}" has commits that are not in "${strategy.productionBranch}" — left in place`;
    }
  }
  if (!requested) return `— "${branch}" is fully merged and can be deleted: re-run with ${flag}: true`;

  const where: string[] = [];
  try {
    if (remote) {
      await git.deleteRemoteBranch(branch, remote);
      where.push('origin');
    }
    if (local) {
      if ((await git.currentBranch()) === branch) await git.checkout(strategy.productionBranch);
      const worktree = await git.worktreeFor(branch);
      if (worktree) return `⚠ "${branch}" deleted on ${where.join(', ') || 'no remote'}, but kept locally: it is checked out in ${worktree}`;
      await git.deleteLocalBranch(branch, local);
      where.unshift('local');
    }
    return `✓ deleted "${branch}" (${where.join(' and ')})`;
  } catch (err: any) {
    return `⚠ could not delete "${branch}"${where.length ? ` everywhere (done: ${where.join(', ')})` : ''} — ${err.message}`;
  }
}
