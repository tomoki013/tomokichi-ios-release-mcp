import { readAppVersion } from '@app-dev/git-core';
import { ciCheck, cleanWorktreeCheck } from '../core/checks.js';
import { requireReady, type ProjectContext } from '../core/context.js';
import { candidateReadiness } from '../core/readiness.js';
import { blocked, checksPass, done, formatChecks, short, truncated, type ToolResult } from '../core/result.js';
import { recordCandidate } from '../core/state.js';

export interface PrepareReleaseOptions {
  version: string;
  dryRun?: boolean;
}

export async function prepareRelease(ctx: ProjectContext, { version, dryRun = false }: PrepareReleaseOptions): Promise<ToolResult> {
  const notReady = await requireReady(ctx);
  if (notReady) return notReady;

  const { git, strategy } = ctx;
  const plan = strategy.candidateFor(version);
  const { checks, candidate, commit, from } = await candidateReadiness(ctx, version, plan);
  if (ctx.config.release.requireCleanWorktree) checks.unshift(await cleanWorktreeCheck(ctx));

  // Fixes committed on a temporary candidate only get a CI run once they are on origin.
  if (candidate.state === 'ahead' && plan.temporary && !dryRun && checksPass(checks)) {
    await git.pushCommit(candidate.tip!, plan.branch);
    return blocked(
      `Pushed ${candidate.ahead} new commit(s) on "${plan.branch}" so CI can run on them.`,
      '',
      `Re-run prepare_release(version: "${version}") once CI has finished.`,
    );
  }
  if (commit) checks.push(await ciCheck(ctx, commit, from));

  const exists = candidate.state !== 'missing';
  const lines = [formatChecks(`Release ${version} readiness (${strategy.name} strategy)`, checks), ''];
  if (dryRun) {
    lines.push(
      exists
        ? `Release candidate branch: "${plan.branch}" (already exists)`
        : `Would create release candidate branch "${plan.branch}" from "${plan.source}" and push it`,
      '',
      ...(await uncommittedChanges(ctx, plan.source)),
      'No changes were made.',
    );
    return done(...lines);
  }
  if (!checksPass(checks) || !commit) return blocked(lines[0]);

  if (!exists) {
    // Published first: if the push fails there is no half-created candidate to clean up.
    const hasRemote = await git.hasRemote();
    if (hasRemote) await git.pushCommit(commit, plan.branch);
    await git.createBranch(plan.branch, commit);
    lines.push(
      `Created release candidate branch "${plan.branch}" from "${plan.source}"${hasRemote ? ' and pushed it' : ''}.`,
      `Until this release ships, "${plan.branch}" takes fixes only — new features go to "${plan.source}".`,
      '',
    );
  }

  const { builds } = await readAppVersion(git, commit);
  const build = builds.length === 1 ? builds[0] : null;
  await recordCandidate(ctx, { version, commit, build, releaseBranch: plan.branch, createdAt: new Date().toISOString() });
  lines.push(
    'Release candidate recorded:',
    `  Version: ${version}`,
    `  Build:   ${build ?? 'unknown'}`,
    `  Commit:  ${short(commit)}`,
    `  Branch:  ${plan.branch}`,
    '',
    `Next: create_release_pr(version: "${version}"), then submit the build via App Store Connect.`,
    'Once the version is live on the App Store, run finish_release to tag and sync.',
  );
  return done(...lines);
}

/** Whether uncommitted work belongs in this release is a human call; listing the files makes it a quick one. */
async function uncommittedChanges(ctx: ProjectContext, source: string): Promise<string[]> {
  const tree = await ctx.git.workingTreeStatus();
  if (tree.clean) return [];
  const entries = [
    ...tree.conflicted.map((f) => `  conflicted ${f}`),
    ...tree.staged.map((f) => `  staged     ${f}`),
    ...tree.modified.filter((f) => !tree.staged.includes(f)).map((f) => `  modified   ${f}`),
    ...tree.untracked.map((f) => `  untracked  ${f}`),
  ];
  return [
    `Uncommitted changes (${entries.length}) — decide first: land them on "${source}" to ship them in this release,`,
    `or move them to a ${ctx.config.branches.featurePrefix}* branch to keep them out of it.`,
    ...truncated(entries, 30, '  '),
    '',
  ];
}
