import { isValidSemver, tagForVersion } from '@app-dev/git-core';
import { branchProblem, syncTargets } from '../core/branches.js';
import { appVersionCheck, versionChecks } from '../core/checks.js';
import { requireReady, type ProjectContext } from '../core/context.js';
import { releaseNotesCheck } from '../core/notes.js';
import { describeMerge, previewSync, publishMerge } from '../core/publish.js';
import { blocked, checksPass, done, formatChecks, short, type Check, type ToolResult } from '../core/result.js';
import { closeOut, findLanding, publishedCommit, type Shipment } from '../core/ship.js';
import { loadState } from '../core/state.js';
import { releasePrTitle } from './createReleasePr.js';

export interface FinishReleaseOptions {
  version: string;
  /** The caller confirms the version is downloadable from the App Store. */
  appStoreLive?: boolean;
  dryRun?: boolean;
  deleteReleaseBranch?: boolean;
}

/**
 * Closes out the Git side after a version went live: tag the commit that
 * shipped, sync production back, retire the temporary branch. The tag is only
 * created here (and in finish_hotfix), so `vX.Y.Z` always means "this shipped".
 */
export async function finishRelease(ctx: ProjectContext, opts: FinishReleaseOptions): Promise<ToolResult> {
  const { version, dryRun = false } = opts;
  const notReady = await requireReady(ctx);
  if (notReady) return notReady;
  if (!isValidSemver(version)) return blocked(`"${version}" is not in the form x.y.z.`);

  const { git, strategy } = ctx;
  const plan = strategy.candidateFor(version);
  const production = await git.resolveBranch(strategy.productionBranch);
  const problem = branchProblem(production);
  if (problem) return blocked(`✗ ${problem}`, '', 'Nothing was changed.');

  const branch = await git.resolveBranch(plan.branch);
  const prepared = (await loadState(ctx)).candidates.find((c) => c.version === version)?.commit ?? null;
  const shipment: Shipment = { version, branch, temporary: plan.temporary, prTitle: releasePrTitle(version), prepared, cutFrom: null };
  const tag = tagForVersion(version);
  const lines: string[] = [];

  // 1. Which production commit shipped?
  let commit = await publishedCommit(ctx, version);
  if (commit) {
    if (!(await git.isAncestor(commit, production.tip!))) {
      return blocked(`✗ "${tag}" is at ${short(commit)}, which is not on "${production.branch}".`, '', 'A published tag is never moved, so a human has to sort this out. Nothing was changed.');
    }
    lines.push(`"${tag}" was already published at ${short(commit)}; finishing whatever is left.`);
  } else {
    const landing = await findLanding(ctx, production.tip!, shipment);
    // While nothing has landed, a merge into production happens here only if there is no PR to go through.
    const mergeHere = !landing.landed && !(ctx.onGitHub && ctx.config.github.requirePullRequestToProduction);
    if (!landing.landed && !mergeHere) {
      return blocked(
        `✗ Release ${version} is not on "${production.branch}" yet.`,
        ...(landing.lookupError ? [`  (merged pull requests could not be checked: ${landing.lookupError})`] : []),
        ...(ctx.github ? [] : [`  (merged pull requests were not checked: ${ctx.githubUnavailable})`]),
        '',
        `Merge its pull request first: create_release_pr(version: "${version}") opens it, or finds it if it exists.`,
        `If it was merged and "${plan.branch}" got new commits since, those are not part of what shipped.`,
        'Nothing was changed.',
      );
    }

    const source = landing.landed ? landing.commit : branch.tip;
    if (!source) return blocked(`✗ ${branchProblem(branch)}`, '', 'Nothing to finish — was prepare_release run?');
    const checks: Check[] = await versionChecks(ctx, version);
    const fallbackBase = landing.landed ? ((await git.revParse(`${landing.commit}^1`)) ?? landing.commit) : production.tip!;
    checks.push(await releaseNotesCheck(ctx, { commit: source, branch: plan.branch, fallbackBase }, version));
    checks.push(await appVersionCheck(ctx, source, version));
    if (!landing.landed && prepared && prepared !== source) {
      checks.push({
        id: 'candidate_unchanged',
        label: `"${plan.branch}" is still at the prepared commit`,
        ok: false,
        // A permanent branch collects the next version's features; a temporary one only takes fixes.
        severity: plan.temporary ? 'warning' : 'error',
        detail: `prepared ${short(prepared)}, now ${short(source)} — ${plan.temporary ? 'make sure the build that shipped has these fixes' : 'merging it would put unreleased work on production; re-run prepare_release if it did ship'}`,
      });
    }
    lines.push(formatChecks(`Finish release ${version} (${strategy.name} strategy)`, checks), '');
    if (!checksPass(checks)) return blocked(...lines, 'Nothing was changed.');

    if (landing.landed) {
      commit = landing.commit;
      lines.push(`✓ "${plan.branch}" landed on "${production.branch}" at ${short(commit)}${landing.pr ? ` (PR #${landing.pr.number})` : ''}`);
    } else if (dryRun) {
      lines.push(`Would merge "${plan.branch}" into "${production.branch}" and tag the merge commit "${tag}".`);
    } else if (opts.appStoreLive) {
      const req = { target: production.branch, source, sourceName: plan.branch };
      const outcome = await publishMerge(ctx, req);
      lines.push(describeMerge(req, outcome));
      if (outcome.kind !== 'merged') return blocked(...lines, '', 'Stopped before tagging — nothing was tagged or synced.');
      commit = outcome.commit;
    }
  }

  if (dryRun) {
    const targets = await syncTargets(ctx);
    if (commit) lines.push(`Would make sure "${tag}" is at ${short(commit)} and pushed.`);
    lines.push(`Would sync "${production.branch}" into:`, ...(await previewSync(ctx, commit ? production.tip! : branch.tip!, targets)));
    if (plan.temporary) lines.push(opts.deleteReleaseBranch ? `Would delete "${plan.branch}".` : `Would keep "${plan.branch}" (delete_release_branch: true deletes it).`);
    return done(...lines, '', 'No changes were made.');
  }
  if (!opts.appStoreLive) {
    return blocked(
      ...lines,
      `Not finished: a "${tag}" tag means "this version is on the App Store".`,
      `Confirm that ${version} is live there, then re-run with app_store_live: true. Nothing was changed.`,
    );
  }

  // 2. Tag, sync, clean up.
  const result = await closeOut(ctx, shipment, {
    commit: commit!,
    kind: 'Release',
    deleteBranch: opts.deleteReleaseBranch ?? false,
    deleteFlag: 'delete_release_branch',
  });
  lines.push(...result.lines, '');
  return result.ok
    ? done(...lines, `Release ${version} is closed out in Git.`)
    : blocked(...lines, `⚠ Release ${version} is NOT fully closed out. Resolve the ✗ items above and re-run finish_release — finished steps are skipped.`);
}
