import { existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { branchProblem, candidatesInFlight, listHotfixes } from '../core/branches.js';
import { CONFIG_FILENAME, saveConfig, type AppDevConfig } from '../core/config.js';
import { requireReady, resolveProject, type ProjectContext } from '../core/context.js';
import { isManagedFile, writeManagedFile } from '../core/files.js';
import { blocked, done, formatSteps, type Step, type ToolResult } from '../core/result.js';
import { loadState } from '../core/state.js';
import { STRATEGIES, type StrategyName } from '../strategies/index.js';
import { workflowsFor } from '../workflows/index.js';

export interface MigrateStrategyOptions {
  to: StrategyName;
  /** Defaults to true — a migration always shows its plan before it touches anything. */
  dryRun?: boolean;
  /** Required for the lossy large -> small direction. */
  confirm?: boolean;
}

/** Validates everything first and only then writes, so a refused migration leaves nothing half-switched. */
export async function migrateStrategy(ctx: ProjectContext, { to, dryRun = true, confirm = false }: MigrateStrategyOptions): Promise<ToolResult> {
  const notReady = await requireReady(ctx);
  if (notReady) return notReady;
  const from = ctx.config.strategy;
  if (from === to) return done(`This repository is already on the "${to}" strategy. Nothing to migrate.`);

  const { git } = ctx;
  const config: AppDevConfig = {
    ...ctx.config,
    strategy: to,
    branches: { ...ctx.config.branches, development: STRATEGIES[to].defaultDevelopmentBranch },
  };
  const next = STRATEGIES[to].create(config.branches);
  const oldDevelopment = await git.resolveBranch(ctx.strategy.developmentBranch);
  const newDevelopment = await git.resolveBranch(next.developmentBranch);
  const givesUpCandidates = ctx.strategy.candidatePrefix !== null && next.candidatePrefix === null;

  const blockers: string[] = [];
  if (ctx.configSource !== 'file') blockers.push(`${CONFIG_FILENAME} is not in the working tree — check out a branch that has it`);
  const problem = branchProblem(oldDevelopment);
  if (problem) blockers.push(problem);
  if (newDevelopment.state !== 'missing' && oldDevelopment.tip) {
    const carried = newDevelopment.tip !== null && (await git.isAncestor(oldDevelopment.tip, newDevelopment.tip));
    if (!carried) blockers.push(`"${newDevelopment.branch}" already exists without everything on "${oldDevelopment.branch}" — merge it in first`);
  }
  if (newDevelopment.state === 'missing') {
    const nested = await git.listBranches(`${newDevelopment.branch}/`);
    if (nested.length) blockers.push(`Git cannot create "${newDevelopment.branch}" while these branches exist: ${nested.join(', ')} — delete the finished ones`);
  }
  if (givesUpCandidates) {
    const open = (await candidatesInFlight(ctx)).map((c) => c.branch);
    if (open.length) blockers.push(`release candidate branch(es) still in flight: ${open.join(', ')}`);
    const hotfixes = (await listHotfixes(ctx, await loadState(ctx))).filter((h) => h.stage !== 'shipped').map((h) => h.branch);
    if (hotfixes.length) blockers.push(`hotfix branch(es) still open: ${hotfixes.join(', ')}`);
  }
  if (!dryRun && !(await git.workingTreeStatus()).clean) blockers.push('working tree is dirty');
  if (blockers.length) {
    return blocked(`migrate_strategy(to: "${to}") — blocked.`, '', ...blockers.map((b) => `✗ ${b}`), '', 'Nothing was changed.');
  }
  if (givesUpCandidates && !dryRun && !confirm) {
    return blocked(
      `migrate_strategy(to: "${to}") — confirmation required.`,
      '',
      `This gives up the per-version release candidate branches and moves "${oldDevelopment.branch}" to "${newDevelopment.branch}".`,
      'Ask the user, then re-run with confirm: true and dry_run: false.',
    );
  }

  const steps: Step[] = [];
  if (newDevelopment.state === 'missing') {
    if (!dryRun) await git.createBranch(newDevelopment.branch, oldDevelopment.tip!);
    steps.push({ ok: true, line: `"${newDevelopment.branch}" created from "${oldDevelopment.branch}" (full history carried over)` });
  } else {
    steps.push({ ok: true, line: `"${newDevelopment.branch}" already contains "${oldDevelopment.branch}"` });
  }

  if (!dryRun) saveConfig(ctx.root, config);
  steps.push({ ok: true, line: `${CONFIG_FILENAME}: strategy ${from} -> ${to}, development branch "${newDevelopment.branch}"` });

  const project = await resolveProject(ctx, { allowXcodebuild: true });
  if (!project?.scheme) {
    steps.push({ ok: false, line: 'could not detect the Xcode project — workflows not regenerated' });
  } else {
    // The branch lists change, so managed files have to move; the dry run shows the diff first.
    const files = workflowsFor(project, config);
    for (const file of files) steps.push(writeManagedFile(ctx.root, file.path, file.content, { dryRun, overwrite: true }));
    for (const { path } of workflowsFor(project, ctx.config)) {
      const file = join(ctx.root, path);
      if (files.some((f) => f.path === path) || !existsSync(file)) continue;
      if (!isManagedFile(file)) {
        steps.push({ ok: false, line: `left custom ${path} in place — it belongs to the old strategy` });
        continue;
      }
      if (!dryRun) unlinkSync(file);
      steps.push({ ok: true, line: `${path} removed (belonged to the "${from}" strategy)` });
    }
  }

  steps.push({ ok: true, line: `"${oldDevelopment.branch}" left in place. Delete it yourself once "${newDevelopment.branch}" is confirmed to contain everything.` });
  if (next.candidatePrefix === `${oldDevelopment.branch}/`) {
    steps.push({
      ok: false,
      line: `"${oldDevelopment.branch}" must be deleted before the first release, locally and on origin: Git cannot create "${next.candidatePrefix}X.Y.Z" while it exists.`,
    });
  }

  return done(
    dryRun ? `migrate_strategy(to: "${to}", dry_run: true) — plan only` : `migrate_strategy(to: "${to}")`,
    '',
    ...formatSteps(steps),
    '',
    ...(dryRun
      ? [`No changes were made. Re-run with dry_run: false${givesUpCandidates ? ', confirm: true' : ''} to apply.`]
      : ['Migration applied to the working tree. Commit these files and push the new branch.', `Feature branches now target "${newDevelopment.branch}".`]),
  );
}
