import { basename } from 'node:path';
import { highestVersionTag, readAppVersion, versionFromTag, type BranchRef } from '@app-dev/git-core';
import { branchProblem, candidatesInFlight, listHotfixes, reportedTip, type Candidate, type Hotfix } from '../core/branches.js';
import { CONFIG_FILENAME } from '../core/config.js';
import { resolveProject, type ProjectContext } from '../core/context.js';
import { blocked, done, short, type ToolResult } from '../core/result.js';
import { loadState } from '../core/state.js';

/** Read-only, and it always answers: whatever can't be determined is reported as such. */
export async function getAppStatus(ctx: ProjectContext): Promise<ToolResult> {
  if (!ctx.isRepo) return blocked('This directory is not a Git repository.', '', 'Next action: open the app repository, or run `git init`.');

  const { git, strategy, config } = ctx;
  const issues: string[] = [];
  let fetchError: string | null = null;
  if (await git.hasRemote()) {
    await git.fetch().catch((err: any) => (fetchError = err.message));
    if (fetchError) issues.push(`origin could not be fetched, so everything below may be out of date — ${fetchError}`);
  }

  const [production, development, tree, currentBranch, tags, state, project] = await Promise.all([
    git.resolveBranch(strategy.productionBranch),
    git.resolveBranch(strategy.developmentBranch),
    git.workingTreeStatus(),
    git.currentBranch(),
    git.listTags(),
    loadState(ctx),
    resolveProject(ctx),
  ]);
  const candidates = await candidatesInFlight(ctx);
  const hotfixes = (await listHotfixes(ctx, state)).filter((h) => h.stage !== 'shipped');
  const activeBranches = [...candidates];
  const productionTag = highestVersionTag(tags);
  const productionTip = reportedTip(production);
  const developmentTip = reportedTip(development);
  const divergence = productionTip && developmentTip ? await git.aheadBehind(productionTip, developmentTip) : null;

  // --- issues -------------------------------------------------------------
  if (!ctx.managed) {
    issues.push(ctx.configSource === 'legacy' ? `Legacy .appdev.yml only — no ${CONFIG_FILENAME}, so the strategy is not pinned.` : `No ${CONFIG_FILENAME} — this is an unmanaged repository.`);
  }
  issues.push(...ctx.configErrors);
  // Without a config the development branch is only an assumption; its absence means nothing.
  for (const ref of ctx.managed ? [production, development] : [production]) {
    const problem = branchProblem(ref);
    if (problem) issues.push(problem);
  }
  if (divergence?.behind) issues.push(`"${development.branch}" is missing ${divergence.behind} commit(s) from "${production.branch}" — run sync_release.`);
  if (config.lifecycle === 'released' && !productionTag) issues.push('No vX.Y.Z production tag — the published App Store version is not tracked in Git yet.');
  if (!tree.clean) issues.push('Working tree is dirty — prepare_release and start_hotfix need a clean tree.');

  // --- report -------------------------------------------------------------
  const changed = new Set([...tree.staged, ...tree.modified, ...tree.untracked, ...tree.conflicted]).size;
  const focus = candidates[0]?.branch ?? development.branch;
  const focusTip = candidates[0]?.tip ?? developmentTip;
  const { ci, pullRequest } = await gitHubStatus(ctx, focus, focusTip);
  const appVersion = focusTip ? await readAppVersion(git, focusTip) : null;
  // With a permanent candidate branch, the record of prepare_release is what tells a release is under way.
  if (candidates.length === 0) {
    const record = state.candidates.filter((c) => c.releaseBranch === development.branch).at(-1);
    if (record) {
      const landed = productionTip !== null && (await git.isAncestor(record.commit, productionTip));
      candidates.push({ branch: record.releaseBranch, version: record.version, tip: record.commit, landed });
    }
  }

  const sections: Array<[string, string[]]> = [
    [
      ctx.github?.slug ?? basename(ctx.root),
      [
        `Managed:   ${ctx.managed ? `yes (${CONFIG_FILENAME}${ctx.configSource === 'production-branch' ? `, read from "${production.branch}"` : ''})` : 'NO — unmanaged repository'}`,
        `Lifecycle: ${ctx.managed ? config.lifecycle : 'unknown'}`,
        `Strategy:  ${ctx.managed && ctx.configErrors.length === 0 ? strategy.name : 'unknown'}`,
      ],
    ],
    [
      'Project',
      project
        ? [
            project.projectPath,
            `Scheme: ${project.scheme ?? 'not detected'}`,
            `Version on "${focus}": ${appVersion?.versions.join(', ') || 'not detected'}${appVersion?.builds.length ? ` (build ${appVersion.builds.join(', ')})` : ''}`,
          ]
        : ['No Xcode project detected.'],
    ],
    ['Git', [`Current branch: ${currentBranch || '(detached HEAD)'}`, `Working tree:   ${tree.clean ? 'clean' : `dirty (${changed} changed file(s))`}`]],
    [
      'Branches',
      [
        `${production.branch}: production — ${describeRef(production)}`,
        `${development.branch}: ${divergence ? `${divergence.ahead} ahead / ${divergence.behind} behind "${production.branch}" — ` : ''}${describeRef(development)}`,
      ],
    ],
    ['Production', [`Tag:     ${productionTag ?? 'none'}`, `Version: ${productionTag ? versionFromTag(productionTag) : 'unknown'}`]],
    [
      'Release',
      [
        `Active release branch: ${activeBranches.map((c) => `${c.branch}${c.landed ? ' (merged, not tagged)' : ''}`).join(', ') || 'none'}`,
        ...state.candidates.map((c) => `Prepared candidate: ${c.version} at ${short(c.commit)} on ${c.releaseBranch}`),
        `Open release PR: ${pullRequest}`,
      ],
    ],
    ['Hotfix', hotfixes.length ? hotfixes.map((h) => `${h.branch} (${h.stage})`) : ['none']],
    ['CI', [ci]],
    ['Blocking issues', issues.length ? issues.map((i) => `✗ ${i}`) : ['none']],
    ['Next action', [nextAction({ ctx, production, development, divergence, hotfixes, candidates })]],
  ];
  if (config.lifecycle === 'released') {
    sections.push([
      'Policy',
      [
        'This app is released. Use this MCP for every release, hotfix, production merge and tag.',
        'Do not run git branch/merge/tag/push by hand on the production, release or hotfix lineage.',
      ],
    ]);
  }
  return done(sections.map(([title, lines]) => [title, ...lines.map((l) => `  ${l}`)].join('\n')).join('\n\n'));
}

function describeRef(ref: BranchRef): string {
  switch (ref.state) {
    case 'missing':
      return 'NOT FOUND';
    case 'in-sync':
      return 'in sync with origin';
    case 'local-only':
      return 'local only';
    case 'remote-only':
      return 'on origin only';
    case 'ahead':
      return `${ref.ahead} unpushed commit(s)`;
    case 'behind':
      return `local is ${ref.behind} commit(s) behind origin (harmless)`;
    case 'diverged':
      return `DIVERGED from origin (${ref.ahead} local / ${ref.behind} remote)`;
  }
}

async function gitHubStatus(ctx: ProjectContext, branch: string, tip: string | null): Promise<{ ci: string; pullRequest: string }> {
  if (!ctx.github || !tip) return { ci: `unavailable — ${ctx.githubUnavailable ?? 'no commit to check'}`, pullRequest: 'unknown' };
  try {
    const [status, pr] = await Promise.all([ctx.github.ciStatus(tip), ctx.github.findOpenPullRequest(branch, ctx.strategy.productionBranch)]);
    return {
      ci: `${branch} at ${short(tip)}: ${status.state === 'none' ? 'no checks found' : status.state}`,
      pullRequest: pr ? `#${pr.number} ${pr.url}` : 'none',
    };
  } catch (err: any) {
    return { ci: `unavailable — ${err.message}`, pullRequest: 'unknown' };
  }
}

function nextAction(s: {
  ctx: ProjectContext;
  production: BranchRef;
  development: BranchRef;
  divergence: { ahead: number; behind: number } | null;
  hotfixes: Hotfix[];
  candidates: Candidate[];
}): string {
  if (s.ctx.configErrors.length) return `Fix ${CONFIG_FILENAME} — every tool that changes something refuses to run until it is valid.`;
  if (!s.ctx.managed) return 'Run setup_repository to register this released app with the MCP.';
  const missing = [s.production, s.development].find((b) => b.state === 'missing');
  if (missing) return `Run setup_repository — "${missing.branch}" is missing.`;

  const landedHotfix = s.hotfixes.find((h) => h.stage === 'landed');
  const hotfix = landedHotfix ?? s.hotfixes[0];
  if (hotfix) {
    const args = hotfix.version ? `version: "${hotfix.version}"` : `name: "${hotfix.branch.slice(s.ctx.config.branches.hotfixPrefix.length)}", version: "x.y.z"`;
    return landedHotfix
      ? `"${hotfix.branch}" is on production. Once it is live on the App Store: finish_hotfix(${args}, app_store_live: true)`
      : `Finish the hotfix in progress: commit the fix on "${hotfix.branch}", then finish_hotfix(${args})`;
  }
  const landed = s.candidates.find((c) => c.landed);
  if (landed) return `${landed.version} is on production. Once it is live on the App Store: finish_release(version: "${landed.version}", app_store_live: true)`;
  if (s.divergence?.behind) return `Run sync_release — "${s.development.branch}" is behind production.`;
  const version = s.candidates[0]?.version;
  if (version) return `Release candidate ${version} is in flight: create_release_pr(version: "${version}"), then finish_release once it is live on the App Store.`;
  if (s.divergence?.ahead) return 'Run prepare_release(version) when you are ready to ship.';
  return `Nothing pending — develop on ${s.ctx.config.branches.featurePrefix}* branches into "${s.development.branch}".`;
}
