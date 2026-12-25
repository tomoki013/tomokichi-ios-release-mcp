import type { SyncTarget } from '../strategies/index.js';
import { branchProblem, reportedTip } from './branches.js';
import type { ProjectContext } from './context.js';
import { WHATS_NEW_PATH_RE } from './notes.js';

export type MergeOutcome =
  | { kind: 'up-to-date' }
  | { kind: 'merged'; commit: string; pushed: boolean; kept: string[]; localNote?: string }
  | { kind: 'conflict'; files: string[] }
  | { kind: 'failed'; error: string };

export interface MergeRequest {
  target: string;
  /** Commit to merge, and the name to call it in messages. */
  source: string;
  sourceName: string;
  /** Conflicts limited to these paths keep the target's version. */
  keepTargetVersionOf?: RegExp;
}

/**
 * The only way this server merges anything. The merge commit is built without
 * touching a branch, pushed, and only then reflected locally — so the outcome
 * is either "published" or "nothing happened", and the user's checkout is never
 * switched. The push is a plain one: origin rejects it if someone got there first.
 */
export async function publishMerge(ctx: ProjectContext, req: MergeRequest): Promise<MergeOutcome> {
  const { git } = ctx;
  const target = await git.resolveBranch(req.target);
  const problem = branchProblem(target);
  if (problem) return { kind: 'failed', error: problem };
  const base = target.tip!;

  if (await git.isAncestor(req.source, base)) {
    if (target.state === 'behind') await git.advanceLocalBranch(req.target, base);
    return { kind: 'up-to-date' };
  }

  const merge = await git.mergeTree(base, req.source, req.keepTargetVersionOf);
  if (merge.kind !== 'clean') return merge;
  const commit = await git.commitMerge(merge.tree, base, req.source, `Merge ${req.sourceName} into ${req.target}`);

  const pushed = await git.hasRemote();
  if (pushed) {
    try {
      await git.pushCommit(commit, req.target);
    } catch (err: any) {
      return { kind: 'failed', error: `push rejected, nothing was changed: ${err.message}` };
    }
  }
  const local = await git.advanceLocalBranch(req.target, commit);
  if (!local.ok && !pushed) return { kind: 'failed', error: `could not update the local branch: ${local.reason}` };
  return {
    kind: 'merged',
    commit,
    pushed,
    kept: merge.kept,
    localNote: local.ok ? undefined : `your local "${req.target}" was not updated: ${local.reason}`,
  };
}

export function succeeded(outcome: MergeOutcome): boolean {
  return outcome.kind === 'merged' || outcome.kind === 'up-to-date';
}

export function describeMerge(req: Pick<MergeRequest, 'target' | 'sourceName'>, outcome: MergeOutcome, reason?: string): string {
  const { target, sourceName: source } = req;
  const suffix = reason ? ` (${reason})` : '';
  switch (outcome.kind) {
    case 'up-to-date':
      return `✓ "${target}" already contains "${source}"`;
    case 'merged':
      return [
        `✓ merged "${source}" into "${target}" ${outcome.pushed ? 'and pushed' : 'locally — no remote'}${suffix}`,
        ...(outcome.kept.length ? [`    kept "${target}"'s own ${outcome.kept.join(', ')} — each version ships its own What's New`] : []),
        ...(outcome.localNote ? [`    note: ${outcome.localNote}`] : []),
      ].join('\n');
    case 'conflict':
      return [
        `✗ CONFLICT merging "${source}" into "${target}" — nothing was merged`,
        `    conflicting file(s): ${outcome.files.join(', ')}`,
        `    resolve it on a branch: git switch -c sync/${source}-into-${target.replace(/\//g, '-')} ${target} && git merge ${source}`,
        `    then open a pull request into "${target}" and merge it with a merge commit (not squash)`,
      ].join('\n');
    case 'failed':
      return `✗ could not merge "${source}" into "${target}" — ${outcome.error}`;
  }
}

/** Merges production into every target. One failing target doesn't stop the others; `ok` says whether all succeeded. */
export async function syncProduction(ctx: ProjectContext, targets: SyncTarget[]): Promise<{ ok: boolean; lines: string[] }> {
  const productionBranch = ctx.strategy.productionBranch;
  const production = await ctx.git.resolveBranch(productionBranch);
  const problem = branchProblem(production);
  if (problem) return { ok: false, lines: [`✗ nothing was synced — ${problem}`] };

  const lines: string[] = [];
  let ok = true;
  for (const target of targets) {
    const req = { target: target.branch, source: production.tip!, sourceName: productionBranch, keepTargetVersionOf: WHATS_NEW_PATH_RE };
    const outcome = await publishMerge(ctx, req);
    ok &&= succeeded(outcome);
    lines.push(describeMerge(req, outcome, target.reason));
  }
  const reminder = await featureBranchReminder(ctx, production.tip!);
  if (reminder) lines.push('', reminder);
  return { ok, lines };
}

/** What syncProduction would do, computed without publishing anything. */
export async function previewSync(ctx: ProjectContext, source: string, targets: SyncTarget[]): Promise<string[]> {
  const lines: string[] = [];
  for (const target of targets) {
    const ref = await ctx.git.resolveBranch(target.branch);
    const problem = branchProblem(ref);
    let state: string;
    if (problem) state = `blocked — ${problem}`;
    else if (await ctx.git.isAncestor(source, ref.tip!)) state = 'up-to-date';
    else {
      const merge = await ctx.git.mergeTree(ref.tip!, source, WHATS_NEW_PATH_RE);
      state = merge.kind === 'clean' ? 'clean merge' : merge.kind === 'conflict' ? `CONFLICT in ${merge.files.join(', ')}` : merge.error;
    }
    lines.push(`  ${target.branch}: ${state} (${target.reason})`);
  }
  return lines;
}

/**
 * Merging into someone's in-progress work is not this MCP's call, but after a
 * hotfix lands feature branches are the one place still missing it.
 */
async function featureBranchReminder(ctx: ProjectContext, production: string): Promise<string | null> {
  const prefix = ctx.config.branches.featurePrefix;
  const development = ctx.strategy.developmentBranch;
  const developmentTip = reportedTip(await ctx.git.resolveBranch(development));
  const stale: string[] = [];
  for (const branch of await ctx.git.listBranches(prefix)) {
    const tip = reportedTip(await ctx.git.resolveBranch(branch));
    if (!tip || (await ctx.git.isAncestor(production, tip))) continue;
    // Merged branches people forgot to delete don't need the fix.
    if (developmentTip && (await ctx.git.isAncestor(tip, developmentTip))) continue;
    stale.push(branch);
  }
  if (stale.length === 0) return null;
  return [
    `ℹ ${prefix}* branches are not synced automatically. Bring "${development}" into these yourself`,
    `  (git merge ${development}, or rebase) before opening their PRs: ${stale.join(', ')}`,
  ].join('\n');
}
