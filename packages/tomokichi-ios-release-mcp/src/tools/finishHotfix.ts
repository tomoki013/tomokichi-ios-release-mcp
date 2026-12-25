import { isValidSemver, tagForVersion } from '@app-dev/git-core';
import { branchProblem, listHotfixes, syncTargets } from '../core/branches.js';
import { appVersionCheck, ciCheck, versionChecks } from '../core/checks.js';
import { requireReady, type ProjectContext } from '../core/context.js';
import { releaseNotesCheck } from '../core/notes.js';
import { describeMerge, previewSync, publishMerge } from '../core/publish.js';
import { blocked, checksPass, done, formatChecks, short, type Check, type ToolResult } from '../core/result.js';
import { closeOut, findLanding, publishedCommit, type Shipment } from '../core/ship.js';
import { loadState, type HotfixRecord } from '../core/state.js';
import { slugify } from './startHotfix.js';

export interface FinishHotfixOptions {
  name?: string;
  version?: string;
  /** The caller confirms the version is downloadable from the App Store. */
  appStoreLive?: boolean;
  dryRun?: boolean;
  deleteBranch?: boolean;
}

/**
 * Called twice for each hotfix. Before the fix is on production it pushes the
 * branch and opens the PR; once it is merged and live, it tags the version and
 * syncs the fix into every branch that would otherwise revert it.
 */
export async function finishHotfix(ctx: ProjectContext, opts: FinishHotfixOptions): Promise<ToolResult> {
  const { dryRun = false } = opts;
  const notReady = await requireReady(ctx);
  if (notReady) return notReady;

  const { git, strategy } = ctx;
  const prefix = ctx.config.branches.hotfixPrefix;
  const found = await findHotfix(ctx, opts);
  if ('error' in found) return blocked(found.error);
  const { branchName, record } = found;
  const suffix = branchName.slice(prefix.length);
  const version = opts.version ?? record?.version ?? (isValidSemver(suffix) ? suffix : null);
  if (!version) return blocked(`Which version does "${branchName}" ship as? Re-run with version: "x.y.z".`);
  if (!isValidSemver(version)) return blocked(`"${version}" is not in the form x.y.z.`);

  const production = await git.resolveBranch(strategy.productionBranch);
  const problem = branchProblem(production);
  if (problem) return blocked(`✗ ${problem}`, '', 'Nothing was changed.');

  const branch = await git.resolveBranch(branchName);
  const shipment: Shipment = {
    version,
    branch,
    temporary: true,
    prTitle: `Hotfix ${version}`,
    prepared: null,
    cutFrom: record?.base ?? null,
  };
  const tag = tagForVersion(version);
  const rerun = `finish_hotfix(version: "${version}"${suffix === version ? '' : `, name: "${suffix}"`}, app_store_live: true)`;
  const lines: string[] = [];

  let commit = await publishedCommit(ctx, version);
  if (commit) {
    if (!(await git.isAncestor(commit, production.tip!))) {
      return blocked(`✗ "${tag}" is at ${short(commit)}, which is not on "${production.branch}".`, '', 'A published tag is never moved, so a human has to sort this out. Nothing was changed.');
    }
    lines.push(`"${tag}" was already published at ${short(commit)}; finishing whatever is left.`);
  } else {
    const landing = await findLanding(ctx, production.tip!, shipment);
    if (landing.landed) {
      commit = landing.commit;
      const checks = await versionChecks(ctx, version);
      lines.push(`"${branchName}" landed on "${production.branch}" at ${short(commit)}${landing.pr ? ` (PR #${landing.pr.number})` : ''}.`);
      if (!checksPass(checks)) return blocked(...lines, '', formatChecks(`Hotfix ${version}`, checks), 'Nothing was changed.');
    } else {
      const proposal = await propose(ctx, shipment, production.tip!, { dryRun, rerun });
      if (proposal.stop) return proposal.stop;
      lines.push(...proposal.lines);
      commit = proposal.commit;
    }
  }

  if (dryRun) {
    return done(
      ...lines,
      `Would make sure "${tag}" is at ${short(commit)} and pushed (needs app_store_live: true), then sync "${production.branch}" into:`,
      ...(await previewSync(ctx, production.tip!, await syncTargets(ctx))),
      '',
      'No changes were made.',
    );
  }
  if (!opts.appStoreLive) {
    return done(...lines, '', `Next: ship the build. Once ${version} is live on the App Store, run`, `  ${rerun}`, `to tag it and sync the fix into the other branches.`);
  }

  const result = await closeOut(ctx, shipment, { commit, kind: 'Hotfix release', deleteBranch: opts.deleteBranch ?? false, deleteFlag: 'delete_branch' });
  lines.push('', ...result.lines, '');
  return result.ok
    ? done(...lines, `Hotfix ${version} is closed out in Git.`)
    : blocked(
        ...lines,
        '⚠ The fix is on production but did NOT reach every branch above — until it does, the next release would revert it.',
        '  Resolve the ✗ items and re-run finish_hotfix; finished steps are skipped.',
      );
}

/**
 * Phase one: the fix is not on production yet. Normally ends with an open pull
 * request (`stop`); without GitHub it merges and hands back the landed commit.
 */
async function propose(
  ctx: ProjectContext,
  shipment: Shipment,
  production: string,
  opts: { dryRun: boolean; rerun: string },
): Promise<{ stop: ToolResult } | { stop?: undefined; commit: string; lines: string[] }> {
  const { git, strategy } = ctx;
  const { branch, version } = shipment;
  const target = strategy.productionBranch;
  if (!branch.tip) return { stop: blocked(`✗ ${branchProblem(branch)}`, '', 'Nothing was changed.') };

  const { ahead } = await git.aheadBehind(production, branch.tip);
  const checks: Check[] = [
    { id: 'has_fix', label: `"${branch.branch}" has commits to ship`, ok: ahead > 0, severity: 'error', detail: ahead ? undefined : 'commit the fix first' },
    ...(await versionChecks(ctx, version)),
    await releaseNotesCheck(ctx, { commit: branch.tip, branch: branch.branch, fallbackBase: (await git.mergeBase(production, branch.tip)) ?? production }, version),
    await appVersionCheck(ctx, branch.tip, version),
  ];
  // Uncommitted edits while on the hotfix branch are most likely part of the fix.
  if ((await git.currentBranch()) === branch.branch) {
    const tree = await git.workingTreeStatus();
    if (!tree.clean) checks.push({ id: 'fix_committed', label: 'everything is committed', ok: false, severity: 'error', detail: 'there are uncommitted changes on the hotfix branch' });
  }

  const viaPullRequest = ctx.onGitHub && ctx.config.github.requirePullRequestToProduction;
  // With a PR, CI runs because the PR exists; GitHub shows its result and the human merging decides.
  if (!viaPullRequest) checks.push(await ciCheck(ctx, branch.tip, branch.branch));
  const report = formatChecks(`${branch.branch} readiness`, checks);
  if (opts.dryRun) {
    return {
      stop: done(report, '', viaPullRequest ? `Would push "${branch.branch}" and open its pull request into "${target}".` : `Would merge "${branch.branch}" into "${target}".`, 'No changes were made.'),
    };
  }
  if (!checksPass(checks)) return { stop: blocked(report) };

  if (viaPullRequest) {
    if (branch.tip !== branch.remote) await git.pushCommit(branch.tip, branch.branch);
    if (!ctx.github) {
      return { stop: blocked(report, '', `"${branch.branch}" is on origin, but its pull request could not be opened: ${ctx.githubUnavailable}.`, `Open one into "${target}" titled "${shipment.prTitle}".`) };
    }
    const existing = await ctx.github.findOpenPullRequest(branch.branch, target);
    const pr =
      existing ??
      (await ctx.github.createPullRequest({
        head: branch.branch,
        base: target,
        title: shipment.prTitle,
        body: [
          `## ${shipment.prTitle}`,
          '',
          ...(await git.log(`${production}..${branch.tip}`, ['--no-merges'])).map((c) => `- ${c.subject}`),
          '',
          `After the version is live on the App Store, run \`${opts.rerun}\`.`,
        ].join('\n'),
      }));
    return {
      stop: done(
        report,
        '',
        existing ? `Hotfix PR already open: #${pr.number} ${pr.url}` : `Created hotfix PR #${pr.number}: ${pr.url}`,
        '',
        `Merge it once CI is green and ship the build. When ${version} is live on the App Store, run`,
        `  ${opts.rerun}`,
        'to tag it and sync the fix into the other branches.',
      ),
    };
  }

  const req = { target, source: branch.tip, sourceName: branch.branch };
  const outcome = await publishMerge(ctx, req);
  if (outcome.kind !== 'merged') return { stop: blocked(report, '', describeMerge(req, outcome), '', 'Nothing was tagged or synced.') };
  return { commit: outcome.commit, lines: [report, '', describeMerge(req, outcome)] };
}

/** The hotfix meant by a name, a version, a branch name — or none of them, when only one is unfinished. */
async function findHotfix(
  ctx: ProjectContext,
  { name, version }: FinishHotfixOptions,
): Promise<{ branchName: string; record: HotfixRecord | null } | { error: string }> {
  const prefix = ctx.config.branches.hotfixPrefix;
  const state = await loadState(ctx);
  const hotfixes = await listHotfixes(ctx, state);
  const known = new Set([...hotfixes.map((h) => h.branch), ...state.hotfixes.map((h) => h.branch)]);
  const pick = (branchName: string) => ({ branchName, record: state.hotfixes.find((h) => h.branch === branchName) ?? null });

  const recorded = state.hotfixes.find((h) => (version && h.version === version) || (name && h.name === name));
  const guesses = [
    version && `${prefix}${version}`,
    name?.startsWith(prefix) ? name : null,
    name && `${prefix}${slugify(name)}`,
    recorded?.branch,
  ];
  for (const guess of guesses) if (guess && known.has(guess)) return pick(guess);

  const unfinished = hotfixes.filter((h) => h.stage !== 'shipped').map((h) => h.branch);
  if (!name && !version && unfinished.length === 1) return pick(unfinished[0]);
  // The branch may be gone (GitHub deletes merged ones); its version still identifies the PR and the tag.
  if (version) return pick(`${prefix}${version}`);
  return {
    error:
      `No hotfix branch found${name ? ` for "${name}"` : ''}. ` +
      (unfinished.length ? `Unfinished: ${unfinished.join(', ')}.` : 'Run start_hotfix first.'),
  };
}
