import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GitClient } from '@app-dev/git-core';
import yaml from 'js-yaml';
import { z } from 'zod';
import { STRATEGIES, STRATEGY_NAMES, isStrategyName, type BranchNames, type StrategyName } from '../strategies/index.js';

export const CONFIG_FILENAME = '.app-dev-mcp.json';
export const LEGACY_CONFIG_FILENAME = '.appdev.yml';

export type Lifecycle = 'development' | 'released';

export interface AppDevConfig {
  schemaVersion: 1;
  /** "released" = published to the App Store at least once; this MCP is then mandatory for release Git. */
  lifecycle: Lifecycle;
  strategy: StrategyName;
  platform: 'ios';
  /** Optional — detected from the repository when omitted. */
  project: { path?: string; scheme?: string };
  branches: BranchNames;
  release: {
    requireCleanWorktree: boolean;
    requireCi: boolean;
    /** Block a release/hotfix until the App Store "What's New" was written for it. */
    requireReleaseNotes: boolean;
  };
  github: {
    /** Production only changes through a pull request when the repository is on GitHub. */
    requirePullRequestToProduction: boolean;
  };
}

const branchName = z.string().regex(/^[^\s\-~^:?*[\\][^\s~^:?*[\\]*$/, 'is not a valid branch name');

// Unknown keys are allowed: files written by older versions carry settings that
// no longer exist, and they must keep loading.
const ConfigFile = z.object({
  schemaVersion: z.literal(1).optional(),
  lifecycle: z.enum(['development', 'released'], { message: 'must be "development" or "released"' }),
  strategy: z.enum(STRATEGY_NAMES, { message: `must be ${STRATEGY_NAMES.map((n) => `"${n}"`).join(' or ')}` }),
  project: z.object({ path: z.string().optional(), scheme: z.string().optional() }).optional(),
  branches: z
    .object({
      production: branchName,
      development: branchName,
      hotfixPrefix: branchName,
      releasePrefix: branchName,
      featurePrefix: branchName,
    })
    .partial()
    .optional(),
  release: z
    .object({ requireCleanWorktree: z.boolean(), requireCi: z.boolean(), requireReleaseNotes: z.boolean() })
    .partial()
    .optional(),
  github: z.object({ requirePullRequestToProduction: z.boolean() }).partial().optional(),
});

export function defaultConfig(strategy: StrategyName, lifecycle: Lifecycle = 'released'): AppDevConfig {
  return {
    schemaVersion: 1,
    lifecycle,
    strategy,
    platform: 'ios',
    project: {},
    branches: {
      production: 'main',
      development: STRATEGIES[strategy].defaultDevelopmentBranch,
      hotfixPrefix: 'hotfix/',
      releasePrefix: 'release/',
      featurePrefix: 'feature/',
    },
    release: { requireCleanWorktree: true, requireCi: true, requireReleaseNotes: true },
    github: { requirePullRequestToProduction: true },
  };
}

export interface LoadedConfig {
  config: AppDevConfig;
  source: 'file' | 'production-branch' | 'legacy' | 'none';
  /**
   * Why the file can't be trusted. When non-empty, `config` holds placeholders
   * good enough for a diagnosis; nothing may be changed based on it.
   */
  errors: string[];
}

/**
 * Reads the config from the working tree, else from the production branch: on
 * a feature branch cut before setup_repository ran, the file isn't checked out
 * but the repository is still managed.
 */
export async function loadConfig(root: string, git: GitClient): Promise<LoadedConfig> {
  const path = join(root, CONFIG_FILENAME);
  if (existsSync(path)) return parseConfig(readFileSync(path, 'utf-8'), 'file');

  for (const ref of [`refs/remotes/${git.remote}/HEAD`, `refs/remotes/${git.remote}/main`, 'refs/heads/main']) {
    const content = await git.readFile(ref, CONFIG_FILENAME);
    if (content !== null) return parseConfig(content, 'production-branch');
  }

  const legacyPath = join(root, LEGACY_CONFIG_FILENAME);
  if (existsSync(legacyPath)) return parseLegacyConfig(readFileSync(legacyPath, 'utf-8'));
  return { config: defaultConfig('small'), source: 'none', errors: [] };
}

export function saveConfig(root: string, config: AppDevConfig): void {
  writeFileSync(join(root, CONFIG_FILENAME), `${JSON.stringify(config, null, 2)}\n`, 'utf-8');
}

function parseConfig(content: string, source: LoadedConfig['source']): LoadedConfig {
  let raw: any;
  try {
    raw = JSON.parse(content);
  } catch (err: any) {
    return { config: defaultConfig('small'), source, errors: [`${CONFIG_FILENAME} is not valid JSON — ${err.message}`] };
  }

  const parsed = ConfigFile.safeParse(raw);
  if (!parsed.success) {
    return {
      config: defaultConfig(isStrategyName(raw?.strategy) ? raw.strategy : 'small'),
      source,
      errors: parsed.error.issues.map((issue) => `${CONFIG_FILENAME}: "${issue.path.join('.') || '(root)'}" ${issue.message}`),
    };
  }

  const file = parsed.data;
  const base = defaultConfig(file.strategy, file.lifecycle);
  const config: AppDevConfig = {
    ...base,
    project: { ...file.project },
    branches: { ...base.branches, ...file.branches },
    release: { ...base.release, ...file.release },
    github: { ...base.github, ...file.github },
  };
  const errors =
    config.branches.production === config.branches.development
      ? [`${CONFIG_FILENAME}: "branches.production" and "branches.development" must differ`]
      : [];
  return { config, source, errors };
}

/**
 * Reads a v1 `.appdev.yml` from the small-only era, so get_app_status still
 * works before setup_repository writes the new file.
 */
function parseLegacyConfig(content: string): LoadedConfig {
  const config = defaultConfig('small');
  try {
    const legacy = (yaml.load(content) ?? {}) as any;
    if (legacy.project?.path) config.project.path = legacy.project.path;
    if (legacy.project?.scheme) config.project.scheme = legacy.project.scheme;
    if (legacy.workflow?.production_branch) config.branches.production = legacy.workflow.production_branch;
    if (legacy.workflow?.development_branch) config.branches.development = legacy.workflow.development_branch;
    if (legacy.workflow?.hotfix_prefix) config.branches.hotfixPrefix = legacy.workflow.hotfix_prefix;
    const require = legacy.release?.require;
    if (typeof require?.clean_worktree === 'boolean') config.release.requireCleanWorktree = require.clean_worktree;
    if (typeof require?.ci === 'boolean') config.release.requireCi = require.ci;
    return { config, source: 'legacy', errors: [] };
  } catch (err: any) {
    return { config, source: 'legacy', errors: [`${LEGACY_CONFIG_FILENAME} could not be parsed — ${err.message}`] };
  }
}
