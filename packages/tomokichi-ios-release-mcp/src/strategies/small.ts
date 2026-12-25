import type { StrategyDefinition } from './types.js';

/**
 * main + a long-lived `release` branch. Features land on `release`, and
 * `release` itself is the candidate — there is no per-version branch.
 */
export const small: StrategyDefinition = {
  defaultDevelopmentBranch: 'release',
  summary: 'main + release. Solo/small app, few parallel features, small migration risk.',
  create: (branches) => ({
    name: 'small',
    productionBranch: branches.production,
    developmentBranch: branches.development,
    protectedBranches: [branches.production, branches.development],
    candidatePrefix: null,
    candidateFor: () => ({ branch: branches.development, source: branches.development, temporary: false }),
    syncTargets: () => [
      { branch: branches.development, reason: `so the next release from "${branches.development}" does not revert it` },
    ],
  }),
};
