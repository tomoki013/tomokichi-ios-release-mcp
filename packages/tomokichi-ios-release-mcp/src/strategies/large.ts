import type { StrategyDefinition } from './types.js';

/**
 * main + develop + a throwaway `release/X.Y.Z` per version. The candidate is
 * frozen for features once cut, which buys a stable build to verify
 * migrations and backward compatibility against.
 */
export const large: StrategyDefinition = {
  defaultDevelopmentBranch: 'develop',
  summary:
    'main + develop + release/X.Y.Z. Backend, shared data, DB migrations, paid tiers, parallel feature work, a candidate that needs a verification period.',
  create: (branches) => ({
    name: 'large',
    productionBranch: branches.production,
    developmentBranch: branches.development,
    protectedBranches: [branches.production, branches.development, `${branches.releasePrefix}*`],
    candidatePrefix: branches.releasePrefix,
    candidateFor: (version) => ({
      branch: `${branches.releasePrefix}${version}`,
      source: branches.development,
      temporary: true,
    }),
    syncTargets: (inFlightCandidates) => [
      { branch: branches.development, reason: `so the next release from "${branches.development}" does not revert it` },
      ...inFlightCandidates.map((branch) => ({ branch, reason: 'in-flight candidate that would otherwise ship without it' })),
    ],
  }),
};
