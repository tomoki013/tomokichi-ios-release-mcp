export type StrategyName = 'small' | 'large';

export interface BranchNames {
  production: string;
  /** Where feature branches land: "release" (small) or "develop" (large). */
  development: string;
  hotfixPrefix: string;
  releasePrefix: string;
  featurePrefix: string;
}

/** Where the release candidate for a version lives. */
export interface CandidateBranch {
  branch: string;
  /** Branch the candidate is cut from. Equal to `branch` when the candidate is a permanent branch. */
  source: string;
  /** True when the branch is created for one version and thrown away after it ships. */
  temporary: boolean;
}

export interface SyncTarget {
  branch: string;
  /** Why this branch needs the merge — shown in tool output. */
  reason: string;
}

/**
 * A strategy answers "which branch?" and nothing else. It is plain data derived
 * from the branch names: it has no access to Git, so every operation and every
 * check has exactly one implementation, shared by all strategies.
 */
export interface Strategy {
  readonly name: StrategyName;
  readonly productionBranch: string;
  readonly developmentBranch: string;
  /** Branches that take changes through pull requests only. May contain a trailing `*`. */
  readonly protectedBranches: string[];
  /** Prefix of per-version candidate branches, or null when the strategy has none. */
  readonly candidatePrefix: string | null;

  candidateFor(version: string): CandidateBranch;
  /** Branches that must receive production after it changes, given the candidates still in flight. */
  syncTargets(inFlightCandidates: string[]): SyncTarget[];
}

export interface StrategyDefinition {
  defaultDevelopmentBranch: string;
  summary: string;
  create(branches: BranchNames): Strategy;
}
