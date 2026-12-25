import { large } from './large.js';
import { small } from './small.js';
import type { StrategyDefinition, StrategyName } from './types.js';

export * from './types.js';

/** The one place strategies are listed. Adding a third strategy means adding a row here. */
export const STRATEGIES: Record<StrategyName, StrategyDefinition> = { small, large };

export const STRATEGY_NAMES = Object.keys(STRATEGIES) as [StrategyName, ...StrategyName[]];

export function isStrategyName(value: unknown): value is StrategyName {
  return typeof value === 'string' && Object.hasOwn(STRATEGIES, value);
}
