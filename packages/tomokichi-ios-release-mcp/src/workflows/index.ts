import type { DetectedProject } from '@app-dev/git-core';
import { defaultConfig, type AppDevConfig } from '../core/config.js';
import type { StrategyName } from '../strategies/index.js';
import { largeWorkflows } from './large.js';
import { smallWorkflows } from './small.js';
import type { GeneratedFile } from './templates.js';

export * from './templates.js';

const WORKFLOW_SETS: Record<StrategyName, (project: DetectedProject, config: AppDevConfig) => GeneratedFile[]> = {
  small: smallWorkflows,
  large: largeWorkflows,
};

/** The workflow files a repository on `config.strategy` should have. */
export function workflowsFor(project: DetectedProject, config: AppDevConfig): GeneratedFile[] {
  return WORKFLOW_SETS[config.strategy](project, config);
}

/** Workflow paths that belong to a strategy — used to spot leftovers after a migration. */
export function workflowPathsFor(strategy: StrategyName): string[] {
  const stub: DetectedProject = { projectType: 'xcodeproj', projectPath: 'App.xcodeproj', scheme: 'App', generator: null };
  return workflowsFor(stub, defaultConfig(strategy)).map((f) => f.path);
}
