import { isValidSemver } from '@app-dev/git-core';
import { branchProblem, latestProductionTag } from '../core/branches.js';
import { cleanWorktreeCheck, versionChecks } from '../core/checks.js';
import { requireReady, type ProjectContext } from '../core/context.js';
import { blocked, checksPass, done, formatChecks, short, truncated, type Check, type ToolResult } from '../core/result.js';
import { recordHotfix } from '../core/state.js';

export interface StartHotfixOptions {
  name: string;
  version?: string;
  dryRun?: boolean;
}

/** "startup crash" -> "startup-crash" */
export function slugify(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[-.]+|[-.]+$/g, '');
}

/** Hotfixes always branch from production — never from a development branch, whatever is checked out. */
export async function startHotfix(ctx: ProjectContext, { name, version, dryRun = false }: StartHotfixOptions): Promise<ToolResult> {
  const notReady = await requireReady(ctx);
  if (notReady) return notReady;

  const { git } = ctx;
  if (version && !isValidSemver(version)) return blocked(`"${version}" is not a valid version (expected x.y.z).`);
  const suffix = version ?? slugify(name);
  const branch = `${ctx.config.branches.hotfixPrefix}${suffix}`;
  if (!suffix || !(await git.isValidBranchName(branch))) {
    return blocked(`Could not derive a branch name from "${name}". Use letters, digits, spaces or hyphens (e.g. "startup crash"), or pass a version.`);
  }

  const production = await git.resolveBranch(ctx.strategy.productionBranch);
  const problem = branchProblem(production);
  const checks: Check[] = [
    await cleanWorktreeCheck(ctx),
    { id: 'production_usable', label: `"${production.branch}" is up to date with origin`, ok: !problem, severity: 'error', detail: problem ?? undefined },
  ];
  if (version) checks.push(...(await versionChecks(ctx, version)));

  // The fix ships together with everything on production, including releases that aren't live yet.
  const lastTag = await latestProductionTag(ctx);
  const unreleased = lastTag && production.tip ? await git.log(`${lastTag}..${production.tip}`, ['--first-parent']) : [];
  if (unreleased.length) {
    checks.push({
      id: 'production_is_published',
      label: `"${production.branch}" is what users have`,
      ok: false,
      severity: 'warning',
      detail:
        `it is ${unreleased.length} commit(s) ahead of ${lastTag}, and this hotfix will ship them too:\n` +
        truncated(unreleased.map((c) => `      ${short(c.hash)} ${c.subject}`), 10, '      ').join('\n'),
    });
  }
  const report = formatChecks(`Hotfix "${name}"`, checks);
  if (!checksPass(checks)) return dryRun ? done(report, '', 'No changes were made.') : blocked(report);

  const existing = await git.resolveBranch(branch);
  if (dryRun) {
    return done(
      report,
      '',
      existing.state === 'missing' ? `Would create "${branch}" from "${production.branch}" and check it out.` : `"${branch}" already exists; would check it out.`,
      'No changes were made.',
    );
  }
  if (existing.state !== 'missing') {
    if (!existing.local) await git.createBranch(branch, existing.remote!);
    await git.checkout(branch);
    return done(`Branch "${branch}" already exists. Checked it out — continue your fix there.`);
  }

  if (production.state === 'behind') await git.advanceLocalBranch(production.branch, production.tip!);
  await git.createBranch(branch, production.tip!);
  await recordHotfix(ctx, { branch, name, version: version ?? null, base: production.tip! });
  await git.checkout(branch);
  return done(
    report,
    '',
    `Created "${branch}" from "${production.branch}" at ${short(production.tip!)} and checked it out.`,
    '',
    'Commit the fix, the bumped version number and the App Store "What\'s New" on this branch, then run',
    `  finish_hotfix(version: "${version ?? 'x.y.z'}"${version ? '' : `, name: "${name}"`})`,
    'to push it and open its pull request.',
  );
}
