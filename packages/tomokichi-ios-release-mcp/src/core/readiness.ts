import type { BranchRef } from '@app-dev/git-core';
import type { CandidateBranch } from '../strategies/index.js';
import { branchProblem, candidatesInFlight, listHotfixes } from './branches.js';
import { appVersionCheck, secretsCheck, versionChecks } from './checks.js';
import type { ProjectContext } from './context.js';
import { releaseNotesCheck } from './notes.js';
import type { Check } from './result.js';
import { loadState } from './state.js';

export interface Readiness {
  checks: Check[];
  /** The candidate branch, whether or not it exists yet. */
  candidate: BranchRef;
  production: BranchRef;
  /** Commit that would ship; null when it can't be determined. */
  commit: string | null;
  /** Branch `commit` was read from: the candidate, or its source before it is cut. */
  from: string;
}

/**
 * Everything that must hold for `version` to be a release candidate, for any
 * strategy. Working-tree and CI checks are added by the caller, because they
 * matter at different moments.
 */
export async function candidateReadiness(ctx: ProjectContext, version: string, plan: CandidateBranch): Promise<Readiness> {
  const production = await ctx.git.resolveBranch(ctx.strategy.productionBranch);
  const candidate = await ctx.git.resolveBranch(plan.branch);
  const exists = candidate.state !== 'missing';
  const from = exists ? candidate : await ctx.git.resolveBranch(plan.source);

  const checks: Check[] = [];
  for (const ref of [production, from]) {
    // A temporary candidate may be ahead: this MCP publishes it itself.
    const problem = plan.temporary && ref === candidate && ref.state === 'ahead' ? null : branchProblem(ref);
    checks.push({ id: 'branch_usable', label: `"${ref.branch}" is up to date with origin`, ok: !problem, severity: 'error', detail: problem ?? undefined });
  }
  checks.push(...(await versionChecks(ctx, version)));

  const commit = from.tip;
  if (production.tip && commit) {
    const { ahead, behind } = await ctx.git.aheadBehind(production.tip, commit);
    checks.push({
      id: 'has_changes',
      label: `"${from.branch}" has changes to release`,
      ok: ahead > 0,
      severity: 'error',
      detail: `${ahead} commit(s) ahead of "${production.branch}"`,
    });
    checks.push({
      id: 'production_merged_in',
      label: `latest "${production.branch}" is included in "${from.branch}"`,
      ok: behind === 0,
      severity: 'error',
      detail: behind ? `missing ${behind} commit(s) — run sync_release, or this release would drop them` : undefined,
    });
    checks.push(await secretsCheck(ctx, `${production.tip}...${commit}`));
    checks.push(await releaseNotesCheck(ctx, { commit, branch: from.branch, fallbackBase: production.tip }, version));
    checks.push(await appVersionCheck(ctx, commit, version));
  }

  if (plan.temporary && !exists) {
    // Git can't hold both "release" and "release/1.4.0": a "release" branch left
    // over from the small strategy makes every candidate impossible to create.
    const blocker = plan.branch.slice(0, plan.branch.lastIndexOf('/'));
    if (blocker) {
      const blocking = (await ctx.git.resolveBranch(blocker)).state !== 'missing';
      checks.push({
        id: 'no_ref_conflict',
        label: `no "${blocker}" branch blocking "${blocker}/*" refs`,
        ok: !blocking,
        severity: 'error',
        detail: blocking ? `Git cannot create "${plan.branch}" while it exists — delete it (also on origin) once "${plan.source}" contains its work` : undefined,
      });
    }
  }

  const others = (await candidatesInFlight(ctx)).filter((c) => c.branch !== plan.branch);
  if (others.length) {
    checks.push({ id: 'no_other_candidate', label: 'no other release candidate in flight', ok: false, severity: 'warning', detail: `also active: ${others.map((c) => c.branch).join(', ')}` });
  }
  const hotfixes = (await listHotfixes(ctx, await loadState(ctx))).filter((h) => h.stage !== 'shipped');
  if (hotfixes.length) {
    checks.push({ id: 'no_active_hotfix', label: 'no hotfix in progress', ok: false, severity: 'warning', detail: `${hotfixes.map((h) => h.branch).join(', ')} — finish it first if this release must include it` });
  }
  return { checks, candidate, production, commit, from: from.branch };
}
