import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { branchProblem, candidatesInFlight, latestProductionTag, listHotfixes, reportedTip, syncTargets } from '../core/branches.js';
import { CONFIG_FILENAME } from '../core/config.js';
import { resolveProject, type ProjectContext } from '../core/context.js';
import { releaseNotesCheck } from '../core/notes.js';
import { blocked, done, short, truncated, type ToolResult } from '../core/result.js';
import { loadState } from '../core/state.js';
import { STRATEGIES, STRATEGY_NAMES } from '../strategies/index.js';
import { parseManagedHeader, TEMPLATE_VERSION, workflowPathsFor, workflowsFor } from '../workflows/index.js';
import { branchesWithoutPullRequestCi } from '../workflows/triggers.js';

interface Finding {
  severity: 'error' | 'warning' | 'info';
  id: string;
  message: string;
  fix: string;
}

type Examination = (ctx: ProjectContext) => Promise<Finding[]>;

/** Diagnosis only: a repair that guesses is exactly how a shipped app's history gets damaged. */
export async function doctor(ctx: ProjectContext): Promise<ToolResult> {
  if (!ctx.isRepo) return blocked('This directory is not a Git repository.');

  const findings: Finding[] = [];
  if (await ctx.git.hasRemote()) {
    await ctx.git.fetch().catch((err: any) =>
      findings.push({ severity: 'warning', id: 'origin_unreachable', message: `origin could not be fetched, so this diagnosis may be out of date — ${err.message}`, fix: 'check the network and your Git credentials' }),
    );
  }
  for (const examine of [config, branches, production, hotfixes, candidates, workflows, branchProtection]) findings.push(...(await examine(ctx)));

  const header = [`doctor  [strategy: ${ctx.strategy.name}, lifecycle: ${ctx.config.lifecycle}]`, ''];
  if (findings.length === 0) return done(...header, '✓ No policy violations found.');

  const MARK = { error: '✗', warning: '⚠', info: 'ℹ' };
  const of = (severity: Finding['severity']) => findings.filter((f) => f.severity === severity);
  return done(
    ...header,
    ...[...of('error'), ...of('warning'), ...of('info')].map((f) => `${MARK[f.severity]} [${f.id}] ${f.message}\n    fix: ${f.fix}`),
    '',
    `${of('error').length} error(s), ${of('warning').length} warning(s). Nothing was changed — run the suggested tools yourself.`,
  );
}

const config: Examination = async (ctx) => {
  const findings: Finding[] = ctx.configErrors.map((message) => ({ severity: 'error', id: 'config_invalid', message, fix: `fix ${CONFIG_FILENAME} by hand — every tool that changes something refuses to run until then` }));
  if (ctx.configSource === 'none') {
    findings.push({ severity: 'error', id: 'config_missing', message: `No ${CONFIG_FILENAME} — this repository is unmanaged, so the Git strategy is not pinned.`, fix: 'setup_repository(strategy: "small" | "large")' });
  } else if (ctx.configSource === 'legacy') {
    findings.push({ severity: 'warning', id: 'config_legacy', message: 'Only a legacy .appdev.yml is present.', fix: `setup_repository(strategy: "small") to migrate it to ${CONFIG_FILENAME}` });
  }
  return findings;
};

const branches: Examination = async ({ git, strategy, config }) => {
  const findings: Finding[] = [];
  const productionRef = await git.resolveBranch(strategy.productionBranch);
  const developmentRef = await git.resolveBranch(strategy.developmentBranch);
  for (const ref of [productionRef, developmentRef]) {
    const problem = branchProblem(ref);
    if (ref.state === 'missing') findings.push({ severity: 'error', id: 'branch_missing', message: `Permanent branch "${ref.branch}" is missing.`, fix: 'setup_repository()' });
    else if (problem) findings.push({ severity: 'error', id: 'branch_out_of_sync', message: `${problem}.`, fix: 'reconcile it with origin by hand; release tools refuse to use it until then' });
  }

  const productionTip = reportedTip(productionRef);
  const developmentTip = reportedTip(developmentRef);
  if (productionTip && developmentTip) {
    const { behind } = await git.aheadBehind(productionTip, developmentTip);
    if (behind > 0) {
      findings.push({ severity: 'error', id: 'development_behind', message: `"${developmentRef.branch}" is missing ${behind} commit(s) from "${productionRef.branch}" — the next release would revert them.`, fix: 'sync_release()' });
    }
  }

  // A branch belonging to another strategy usually means a half-done migration.
  for (const name of STRATEGY_NAMES.filter((n) => n !== strategy.name)) {
    const other = STRATEGIES[name].defaultDevelopmentBranch;
    if (other === developmentRef.branch || (await git.resolveBranch(other)).state === 'missing') continue;
    const blocksCandidates = strategy.candidatePrefix === `${other}/`;
    findings.push({
      severity: 'warning',
      id: 'strategy_mismatch',
      message:
        `Strategy is "${config.strategy}" but a "${other}" branch exists (the "${name}" strategy's development branch).` +
        (blocksCandidates ? ` It also blocks every "${strategy.candidatePrefix}X.Y.Z" ref — Git cannot have both.` : ''),
      fix: `delete it, or migrate_strategy(to: "${name}") if that is what you actually want`,
    });
  }
  return findings;
};

const production: Examination = async (ctx) => {
  const { git, strategy } = ctx;
  const tag = await latestProductionTag(ctx);
  if (!tag) {
    if (ctx.config.lifecycle !== 'released') return [];
    return [{ severity: 'error', id: 'tag_missing', message: 'No vX.Y.Z tag — the published App Store version is not recorded in Git.', fix: 'tag the published commit, then use finish_release for every future version' }];
  }
  const tip = reportedTip(await git.resolveBranch(strategy.productionBranch));
  if (!tip) return [];
  if (!(await git.isAncestor(tag, tip))) {
    return [{ severity: 'error', id: 'tag_off_production', message: `"${tag}" is not on "${strategy.productionBranch}" — the tagged commit is not what production contains.`, fix: 'find out which commit shipped; a human has to decide how to correct a published tag' }];
  }

  // Only the first-parent chain: commits that arrived through a merge were not made here.
  // GitHub ends the subject of a squash-merged PR with its number.
  const landed = await git.log(`${tag}..${tip}`, ['--first-parent']);
  const direct = (await git.log(`${tag}..${tip}`, ['--first-parent', '--no-merges'])).filter((c) => !/\(#\d+\)$/.test(c.subject));
  if (direct.length > 0) {
    return [
      {
        severity: 'warning',
        id: 'direct_production_commit',
        message:
          `"${strategy.productionBranch}" has ${direct.length} commit(s) since ${tag} that did not come from a pull request:\n` +
          truncated(direct.map((c) => `      ${short(c.hash)} ${c.subject}`), 10, '      ').join('\n'),
        fix: 'land changes through a release or hotfix PR; enable branch protection via setup_repository',
      },
    ];
  }
  if (landed.length > 0) {
    return [{ severity: 'info', id: 'untagged_production', message: `"${strategy.productionBranch}" is ${landed.length} merge(s) ahead of ${tag} — a release may not have been finished.`, fix: 'finish_release(version: "x.y.z", app_store_live: true) once that version is live' }];
  }
  return [];
};

const hotfixes: Examination = async (ctx) => {
  const { git } = ctx;
  const findings: Finding[] = [];
  const targets = await syncTargets(ctx);
  for (const hotfix of await listHotfixes(ctx, await loadState(ctx))) {
    if (hotfix.stage === 'open' || hotfix.stage === 'empty') {
      findings.push({ severity: 'info', id: 'hotfix_open', message: `Hotfix "${hotfix.branch}" is not merged into "${ctx.strategy.productionBranch}".`, fix: `finish_hotfix(${hotfix.version ? `version: "${hotfix.version}"` : `name: "${hotfix.branch}", version: "x.y.z"`})` });
      continue;
    }
    if (hotfix.stage === 'landed') {
      findings.push({ severity: 'info', id: 'hotfix_untagged', message: `Hotfix "${hotfix.branch}" is on "${ctx.strategy.productionBranch}" but has no production tag.`, fix: `finish_hotfix(version: "${hotfix.version ?? 'x.y.z'}", app_store_live: true) once it is live` });
    }
    for (const { branch } of targets) {
      const tip = reportedTip(await git.resolveBranch(branch));
      if (!tip || !hotfix.tip || (await git.isAncestor(hotfix.tip, tip))) continue;
      // After a squash merge the original commits never reach the target; production does.
      const productionTip = reportedTip(await git.resolveBranch(ctx.strategy.productionBranch));
      if (productionTip && (await git.isAncestor(productionTip, tip))) continue;
      findings.push({ severity: 'error', id: 'hotfix_unsynced', message: `Hotfix "${hotfix.branch}" is on "${ctx.strategy.productionBranch}" but not in "${branch}" — it would be reverted by the next release.`, fix: 'sync_release()' });
    }
  }
  return findings;
};

const candidates: Examination = async (ctx) => {
  const { git, strategy } = ctx;
  const findings: Finding[] = [];
  const active = await candidatesInFlight(ctx);
  if (active.length > 1) {
    findings.push({ severity: 'warning', id: 'multiple_release_candidates', message: `More than one release candidate in flight: ${active.map((c) => c.branch).join(', ')}.`, fix: 'ship or abandon the older candidate before cutting another' });
  }
  if (strategy.candidatePrefix !== null) {
    const activeBranches = new Set(active.map((c) => c.branch));
    const tags = new Set(await git.listTags());
    const finished = (await git.listBranches(strategy.candidatePrefix)).filter(
      (b) => !activeBranches.has(b) && tags.has(`v${b.slice(strategy.candidatePrefix!.length)}`),
    );
    for (const branch of finished) {
      findings.push({ severity: 'info', id: 'release_branch_left_over', message: `"${branch}" has shipped but still exists.`, fix: `finish_release(version: "${branch.slice(strategy.candidatePrefix.length)}", app_store_live: true, delete_release_branch: true)` });
    }
  }

  const productionTip = reportedTip(await git.resolveBranch(strategy.productionBranch));
  for (const record of (await loadState(ctx)).candidates) {
    const tip = reportedTip(await git.resolveBranch(record.releaseBranch));
    if (productionTip && (await git.isAncestor(record.commit, productionTip))) continue; // merged: nothing left to correct
    if (!tip || !productionTip) {
      findings.push({ severity: 'warning', id: 'candidate_branch_gone', message: `Recorded candidate ${record.version} points at "${record.releaseBranch}", which no longer exists.`, fix: `finish_release(version: "${record.version}", app_store_live: true) if it shipped, or ignore it if it was abandoned` });
      continue;
    }
    const notes = await releaseNotesCheck(ctx, { commit: tip, branch: record.releaseBranch, fallbackBase: productionTip }, record.version);
    if (!notes.ok) {
      findings.push({ severity: 'warning', id: 'release_notes_missing', message: `Candidate ${record.version} on "${record.releaseBranch}" has no App Store "What's New" yet — ${notes.detail}`, fix: `write .appstore/<locale>/whats_new.txt on "${record.releaseBranch}"; the release cannot proceed without it` });
    }
    // Whether a commit is a fix is a human call; show them what landed since the freeze.
    if ((await git.revParse(record.commit)) === null) continue;
    const since = await git.log(`${record.commit}..${tip}`);
    if (since.length > 0) {
      findings.push({
        severity: 'info',
        id: 'release_branch_commits',
        message:
          `"${record.releaseBranch}" has ${since.length} commit(s) since candidate ${record.version} was prepared at ${short(record.commit)} — each one should be a fix, not a feature:\n` +
          truncated(since.map((c) => `      ${short(c.hash)} ${c.subject}`), 10, '      ').join('\n'),
        fix: `move anything that is not a fix to a ${ctx.config.branches.featurePrefix}* branch; re-run prepare_release(version: "${record.version}") to re-record the candidate`,
      });
    }
  }
  return findings;
};

const workflows: Examination = async (ctx) => {
  const { root, strategy } = ctx;
  const findings: Finding[] = [];
  const project = await resolveProject(ctx, { allowXcodebuild: true });
  if (!project?.scheme) {
    findings.push({ severity: 'warning', id: 'project_undetected', message: 'No Xcode project/scheme could be detected, so generated workflows cannot be verified.', fix: `set "project.path" / "project.scheme" in ${CONFIG_FILENAME}` });
  } else {
    for (const file of workflowsFor(project, ctx.config)) {
      const path = join(root, file.path);
      if (!existsSync(path)) {
        findings.push({ severity: 'warning', id: 'workflow_missing', message: `${file.path} is missing for the "${strategy.name}" strategy.`, fix: 'setup_repository()' });
        continue;
      }
      const current = readFileSync(path, 'utf-8');
      const header = parseManagedHeader(current);
      if (!header.managed || header.customized || current === file.content) continue;
      if (header.templateVersion === null || header.templateVersion < TEMPLATE_VERSION) {
        findings.push({
          severity: 'info',
          id: 'workflow_outdated',
          message: `${file.path} was generated from template v${header.templateVersion ?? '?'}; the current template is v${TEMPLATE_VERSION}.`,
          fix: 'setup_repository(dry_run: true) to see the diff, then setup_repository(overwrite_workflows: true) — this discards hand edits, so mark the first line "(customized)" instead to keep them',
        });
      } else {
        findings.push({
          severity: 'info',
          id: 'workflow_edited',
          message: `${file.path} has been edited by hand since it was generated (template v${TEMPLATE_VERSION}).`,
          fix: 'change its first line to "# managed-by: tomokichi-ios-release-mcp (customized)" to keep the edits for good, or setup_repository(overwrite_workflows: true) to discard them',
        });
      }
    }
  }

  const uncovered = branchesWithoutPullRequestCi(root, strategy.protectedBranches);
  if (uncovered?.length) {
    findings.push({
      severity: 'warning',
      id: 'ci_pr_trigger_missing',
      message: `No workflow runs on pull requests into ${uncovered.map((b) => `"${b}"`).join(', ')} — those PRs merge unchecked.`,
      fix: 'add them to pull_request.branches in your CI workflow (the managed ci.yml covers all of them: setup_repository)',
    });
  }

  const own = new Set(workflowPathsFor(strategy.name));
  for (const other of STRATEGY_NAMES.filter((n) => n !== strategy.name)) {
    for (const path of workflowPathsFor(other)) {
      const file = join(root, path);
      if (own.has(path) || !existsSync(file) || !parseManagedHeader(readFileSync(file, 'utf-8')).managed) continue;
      findings.push({ severity: 'warning', id: 'workflow_stale', message: `${path} belongs to the "${other}" strategy but this repository is "${strategy.name}".`, fix: 'remove it, or migrate_strategy if the strategy is wrong' });
    }
  }
  return findings;
};

const branchProtection: Examination = async (ctx) => {
  if (!ctx.github) return [{ severity: 'info', id: 'github_unavailable', message: `CI and branch protection were not checked: ${ctx.githubUnavailable}.`, fix: 'connect GitHub if this repository is hosted there' }];
  const findings: Finding[] = [];
  for (const branch of ctx.strategy.protectedBranches.filter((b) => !b.endsWith('*'))) {
    try {
      const current = await ctx.github.branchProtection(branch);
      if (current.kind === 'unprotected') {
        findings.push({ severity: 'warning', id: 'branch_protection_missing', message: `"${branch}" is not protected on GitHub — direct pushes and force-pushes are possible.`, fix: 'setup_repository(configure_branch_protection: true)' });
      } else if (current.kind === 'protected' && current.gaps.length) {
        findings.push({ severity: 'warning', id: 'branch_protection_weak', message: `"${branch}" is protected on GitHub, but ${current.gaps.join(' and ')}.`, fix: 'tighten the rule in the GitHub repository settings' });
      }
    } catch (err: any) {
      findings.push({ severity: 'info', id: 'branch_protection_unknown', message: `Protection of "${branch}" could not be read — ${err.message}`, fix: 'check the token permissions, or the GitHub plan for private repositories' });
    }
  }
  return findings;
};
