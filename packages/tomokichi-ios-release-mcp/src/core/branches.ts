import { highestVersionTag, isValidSemver, tagForVersion, type BranchRef } from '@app-dev/git-core';
import type { SyncTarget } from '../strategies/index.js';
import type { ProjectContext } from './context.js';
import type { LocalState } from './state.js';

/** Why `ref` can't be used as a base, or null when its tip is unambiguous and published. */
export function branchProblem(ref: BranchRef): string | null {
  switch (ref.state) {
    case 'missing':
      return `branch "${ref.branch}" does not exist`;
    case 'ahead':
      return `local "${ref.branch}" has ${ref.ahead} commit(s) that are not on origin — land them through a pull request, or push them, first`;
    case 'diverged':
      return `local "${ref.branch}" and origin have diverged (${ref.ahead} local, ${ref.behind} remote commit(s)) — reconcile them first`;
    default:
      return null;
  }
}

/** Best available tip for read-only reporting, where a diverged branch should not hide everything else. */
export function reportedTip(ref: BranchRef): string | null {
  return ref.tip ?? ref.remote ?? ref.local;
}

/** Commits of `tip` found in none of `lines`, ignoring merge commits. 0 = everything is accounted for. */
export async function unaccountedCommits(ctx: ProjectContext, tip: string, lines: Array<string | null | undefined>): Promise<number> {
  const known: string[] = [];
  for (const line of lines) {
    const sha = line ? await ctx.git.revParse(line) : null;
    if (sha) known.push(`^${sha}`);
  }
  const out = await ctx.git.run(['rev-list', '--count', '--no-merges', tip, ...known]);
  return Number(out.trim());
}

export async function latestProductionTag(ctx: ProjectContext): Promise<string | null> {
  return highestVersionTag(await ctx.git.listTags());
}

export interface Candidate {
  branch: string;
  version: string;
  tip: string | null;
  /** On production already; only the tag is missing. */
  landed: boolean;
}

/**
 * Per-version candidate branches that haven't shipped. Only `<prefix>X.Y.Z`
 * qualifies (a stray `release/ipad` is not a candidate), and a version that
 * already has its tag is finished even if its branch was kept.
 */
export async function candidatesInFlight(ctx: ProjectContext): Promise<Candidate[]> {
  const prefix = ctx.strategy.candidatePrefix;
  if (prefix === null) return [];
  const tags = new Set(await ctx.git.listTags());
  const lastTag = highestVersionTag([...tags]);
  const production = reportedTip(await ctx.git.resolveBranch(ctx.strategy.productionBranch));
  const candidates: Candidate[] = [];
  for (const branch of await ctx.git.listBranches(prefix)) {
    const version = branch.slice(prefix.length);
    if (!isValidSemver(version) || tags.has(tagForVersion(version))) continue;
    const tip = reportedTip(await ctx.git.resolveBranch(branch));
    // A candidate without commits of its own is "contained" in production too, but nothing has landed.
    const isEmpty = tip !== null && lastTag !== null && (await ctx.git.isAncestor(tip, lastTag));
    const landed = !isEmpty && tip !== null && production !== null && (await ctx.git.isAncestor(tip, production));
    candidates.push({ branch, version, tip, landed });
  }
  return candidates;
}

/** Everything production must be merged into. A landed candidate already is production, so it is left alone. */
export async function syncTargets(ctx: ProjectContext): Promise<SyncTarget[]> {
  const open = (await candidatesInFlight(ctx)).filter((c) => !c.landed);
  return ctx.strategy.syncTargets(open.map((c) => c.branch));
}

export interface Hotfix {
  branch: string;
  version: string | null;
  tip: string | null;
  /** empty = nothing committed yet, open = being fixed, landed = on production but untagged, shipped = tagged. */
  stage: 'empty' | 'open' | 'landed' | 'shipped';
}

export async function listHotfixes(ctx: ProjectContext, state: LocalState): Promise<Hotfix[]> {
  const prefix = ctx.config.branches.hotfixPrefix;
  const tags = await ctx.git.listTags();
  const lastTag = highestVersionTag(tags);
  const production = reportedTip(await ctx.git.resolveBranch(ctx.strategy.productionBranch));
  const hotfixes: Hotfix[] = [];
  for (const branch of await ctx.git.listBranches(prefix)) {
    const record = state.hotfixes.find((h) => h.branch === branch);
    const suffix = branch.slice(prefix.length);
    const version = isValidSemver(suffix) ? suffix : (record?.version ?? null);
    const tip = reportedTip(await ctx.git.resolveBranch(branch));
    const stage = await (async (): Promise<Hotfix['stage']> => {
      if (version && tags.includes(tagForVersion(version))) return 'shipped';
      if (!tip || !production || !(await ctx.git.isAncestor(tip, production))) return 'open';
      if (record?.base === tip) return 'empty';
      if (lastTag && (await ctx.git.isAncestor(tip, lastTag))) return version ? 'empty' : 'shipped';
      return 'landed';
    })();
    hotfixes.push({ branch, version, tip, stage });
  }
  return hotfixes;
}
