import { branchProblem, syncTargets } from '../core/branches.js';
import { requireReady, type ProjectContext } from '../core/context.js';
import { previewSync, syncProduction } from '../core/publish.js';
import { blocked, done, type ToolResult } from '../core/result.js';

export interface SyncReleaseOptions {
  dryRun?: boolean;
}

/** Merges production back into every branch the strategy says must carry it. */
export async function syncRelease(ctx: ProjectContext, { dryRun = false }: SyncReleaseOptions = {}): Promise<ToolResult> {
  const notReady = await requireReady(ctx);
  if (notReady) return notReady;

  const targets = await syncTargets(ctx);
  if (dryRun) {
    const production = await ctx.git.resolveBranch(ctx.strategy.productionBranch);
    const problem = branchProblem(production);
    if (problem) return blocked(`✗ ${problem}`);
    return done(`Would merge "${production.branch}" into:`, ...(await previewSync(ctx, production.tip!, targets)), '', 'No changes were made.');
  }

  const { ok, lines } = await syncProduction(ctx, targets);
  return ok ? done(...lines) : blocked(...lines, '', '⚠ Not every branch was synced. Resolve the ✗ items above; nothing was force-merged.');
}
